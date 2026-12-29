import type { QuotaBalanceEntry, QuotaPrepaidBalance, QuotaReason, QuotaWindow } from '../../shared/types'

export type ApiQuotaResult =
  | { kind: 'balance'; observedAt: number; prepaidBalance: QuotaPrepaidBalance }
  | {
      kind: 'windows'
      observedAt: number
      window5h: QuotaWindow | null
      windowWeek: QuotaWindow | null
      usedPct: number | null
      resetAt: number | null
    }
  | { kind: 'reason'; reason: QuotaReason }
  | null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parses official DeepSeek `GET https://api.deepseek.com/user/balance` response.
 */
export function parseDeepSeekBalance(payload: unknown): QuotaPrepaidBalance | null {
  if (!isRecord(payload) || typeof payload.is_available !== 'boolean' || !Array.isArray(payload.balance_infos)) {
    return null
  }
  const seen = new Set<string>()
  const entries: QuotaBalanceEntry[] = []
  for (const raw of payload.balance_infos.slice(0, 8)) {
    if (!isRecord(raw) || typeof raw.currency !== 'string') return null
    const currency = raw.currency.trim().toUpperCase()
    if (!/^[A-Z]{3}$/.test(currency) || seen.has(currency)) return null
    const total = Number(raw.total_balance)
    const granted = Number(raw.granted_balance)
    const toppedUp = Number(raw.topped_up_balance)
    if (!Number.isFinite(total) || !Number.isFinite(granted) || !Number.isFinite(toppedUp)) return null
    seen.add(currency)
    entries.push({ currency, total, granted, toppedUp })
  }
  if (payload.is_available && entries.length === 0) return null
  const rank = (code: string) => (code === 'CNY' ? 0 : code === 'USD' ? 1 : 2)
  entries.sort((a, b) => rank(a.currency) - rank(b.currency) || a.currency.localeCompare(b.currency))
  return { available: payload.is_available, entries }
}

function parseOpenCodeMeter(raw: unknown, nowMs: number): QuotaWindow | null {
  if (!isRecord(raw)) return null
  const rawPct =
    typeof raw.usedPercent === 'number'
      ? raw.usedPercent
      : typeof raw.used_percent === 'number'
        ? raw.used_percent
        : typeof raw.utilization === 'number'
          ? raw.utilization
          : typeof raw.percent === 'number'
            ? raw.percent
            : null
  if (rawPct === null || !Number.isFinite(rawPct) || rawPct < 0 || rawPct > 100) return null
  let resetAt: number | null = null
  const rawReset = raw.resetsAt ?? raw.resets_at ?? raw.resetAt ?? raw.reset_at ?? raw.resetTime
  if (typeof rawReset === 'number' && Number.isFinite(rawReset)) {
    const ms = rawReset < 1e11 ? rawReset * 1000 : rawReset
    if (ms > nowMs) resetAt = ms
  } else if (typeof rawReset === 'string' && rawReset.trim()) {
    const ms = Date.parse(rawReset)
    if (Number.isFinite(ms) && ms > nowMs) resetAt = ms
  }
  return { usedPct: Math.round(rawPct * 10) / 10, resetAt }
}

/**
 * Parses official OpenCode Go `GET https://opencode.ai/zen/go/v1/usage` response.
 */
export function parseOpenCodeGoUsage(payload: unknown, nowMs: number) {
  if (!isRecord(payload) || !isRecord(payload.access) || !isRecord(payload.access.meters)) return null
  const meters = payload.access.meters
  const window5h = parseOpenCodeMeter(meters.fiveHour, nowMs)
  const windowWeek = parseOpenCodeMeter(meters.week, nowMs)
  const summary = window5h && (!windowWeek || window5h.usedPct >= windowWeek.usedPct) ? window5h : windowWeek
  if (!summary) return null
  return {
    window5h,
    windowWeek,
    usedPct: summary.usedPct,
    resetAt: summary.resetAt
  }
}

async function fetchAuthedJson(
  url: string,
  apiKey: string,
  fetchFn: typeof fetch,
  signal?: AbortSignal
): Promise<{ ok: true; body: unknown } | { ok: false; reason: QuotaReason }> {
  const res = await fetchFn(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
    signal
  })
  if (res.status === 401 || res.status === 403) return { ok: false, reason: 'not_signed_in' }
  if (!res.ok) return { ok: false, reason: 'read_failed' }
  return { ok: true, body: await res.json().catch(() => null) }
}

export async function readApiProviderQuota(options: {
  presetId: string
  apiKey: string
  signal?: AbortSignal
  nowMs?: number
  fetchImpl?: typeof fetch
}): Promise<ApiQuotaResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const now = options.nowMs ?? Date.now()
  if (options.presetId === 'deepseek') {
    const res = await fetchAuthedJson('https://api.deepseek.com/user/balance', options.apiKey, fetchFn, options.signal)
    if (!res.ok) return { kind: 'reason', reason: res.reason }
    const prepaidBalance = parseDeepSeekBalance(res.body)
    return prepaidBalance
      ? { kind: 'balance', observedAt: now, prepaidBalance }
      : { kind: 'reason', reason: 'invalid_data' }
  }
  if (options.presetId === 'opencode-go') {
    const res = await fetchAuthedJson('https://opencode.ai/zen/go/v1/usage', options.apiKey, fetchFn, options.signal)
    if (!res.ok) return { kind: 'reason', reason: res.reason }
    const parsed = parseOpenCodeGoUsage(res.body, now)
    return parsed
      ? { kind: 'windows', observedAt: now, ...parsed }
      : { kind: 'reason', reason: 'invalid_data' }
  }
  return null
}
