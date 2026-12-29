import { TOOL_ORDER, type ToolType } from '../../shared/agents'
import { currentQuota } from '../../shared/quota'
import type { QuotaItem, QuotaReason, QuotaSnapshot } from '../../shared/types'
import { CodexQuotaReader } from '../adapters/codex-quota'
import type { AgentAdapter } from '../adapters/types'
import type { SettingsStore } from './settings-store'

const bucket = 300_000
type Sources = ReturnType<SettingsStore['getQuotaSources']>
type Samples = Map<string, { updated: number; values: { timestamp: number; count: number }[] }>

function empty(kind: QuotaItem['kind'], key: string, unavailableReason: QuotaReason): QuotaItem {
  return { kind, id: kind + ':' + key, status: 'unavailable', unavailableReason,
    usedPct: null, resetAt: null, observedAt: null, window5h: null, windowWeek: null, localUsage: null }
}

async function localUsage(adapter: AgentAdapter, cache: Samples, signal: AbortSignal, now: number) {
  const start = Math.floor(now / bucket) * bucket
  const sinceMs = start - 2015 * bucket
  const { items, warning } = await adapter.listSessions({ sinceMs, limit: Number.MAX_SAFE_INTEGER })
  if (warning === 'unreadable') throw new Error()
  const seen = new Set<string>()
  let partial = false
  let tokens5h: number | null = null
  let tokens7d: number | null = null
  let lastYield = Date.now()
  for (const item of items) {
    signal.throwIfAborted()
    if (item.tool !== adapter.tool || seen.has(item.sessionId)) continue
    seen.add(item.sessionId)
    let record = cache.get(item.sessionId)
    if (!record || record.updated !== item.updatedAt || item.updatedAt >= start) {
      // Keep completed sessions across scans so large histories converge without blocking the UI.
      if (Date.now() - now > 2500) {
        partial = true
        continue
      }
      // SQLite-backed adapters may resolve immediately. Let timers and IPC run between batches.
      if (Date.now() - lastYield >= 16) {
        await new Promise<void>(resolve => setImmediate(resolve))
        signal.throwIfAborted()
        lastYield = Date.now()
      }
      const state = await adapter.loadSessionState(item, now).catch(() => null)
      signal.throwIfAborted()
      if (!state || state.tool !== item.tool || state.sessionId !== item.sessionId || state.tokenUsage?.isEstimated) {
        partial = true
        continue
      }
      record = { updated: item.updatedAt, values: (state.tokenSamples ?? []).map(
        ({ timestamp, totalTokens, inputTokens, outputTokens }) =>
          ({ timestamp, count: totalTokens ?? inputTokens + outputTokens })
      ) }
      cache.set(item.sessionId, record)
    }
    for (const sample of record.values) {
      const ts = sample.timestamp
      const count = sample.count
      if (!Number.isFinite(ts) || ts <= 0 || ts > now || ts < sinceMs || !Number.isSafeInteger(count) || count < 0) continue
      tokens7d = (tokens7d ?? 0) + count
      if (ts >= start - 59 * bucket) tokens5h = (tokens5h ?? 0) + count
    }
  }
  signal.throwIfAborted()
  for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key)
  return { tokens5h, tokens7d, partial }
}

async function bounded<T>(read: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([read(controller.signal), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject('timeout')
      }, 3000)
    })])
  } finally {
    clearTimeout(timer)
  }
}

function failed(item: QuotaItem, error: unknown): QuotaItem {
  const code = (error as NodeJS.ErrnoException | null)?.code
  const unavailableReason = error === 'timeout' ? 'timeout'
    : code === 'EACCES' || code === 'EPERM' ? 'permission_denied' : 'read_failed'
  return { ...item, status: item.usedPct !== null || item.localUsage?.tokens7d != null ? 'stale' : 'error',
    unavailableReason }
}

export class ProviderQuotaService {
  private version = ''
  private cached?: QuotaSnapshot
  private pending?: Promise<QuotaSnapshot>
  private manualAt = -Infinity
  private samples = new Map<ToolType, Samples>()
  private reader: CodexQuotaReader

  constructor(private settings: Pick<SettingsStore, 'getQuotaSources'>,
    private adapters: Record<ToolType, AgentAdapter>, private root?: string) {
    this.reader = new CodexQuotaReader(root)
  }

  snapshot(force = false): Promise<QuotaSnapshot> {
    const sources = this.settings.getQuotaSources()
    const version = JSON.stringify(sources)
    if (version !== this.version) {
      this.version = version
      this.cached = this.pending = undefined
      this.manualAt = -Infinity
      this.samples.clear()
      this.reader = new CodexQuotaReader(this.root)
    }
    if (this.pending) return this.pending
    const now = Date.now()
    if (this.cached && (force ? now - this.manualAt < 5000 : now - this.cached.checkedAt < 60_000)) {
      return Promise.resolve({ ...this.cached, items: this.cached.items.map(item => currentQuota(item, now)) })
    }
    if (force) this.manualAt = now
    const pending = this.collect(sources).then(result => {
      if (this.pending !== pending || JSON.stringify(this.settings.getQuotaSources()) !== version) return this.snapshot()
      this.cached = result
      return result
    }).finally(() => {
      if (this.pending === pending) this.pending = undefined
    })
    return this.pending = pending
  }

  private async collect({ enabledAgents, providers }: Sources): Promise<QuotaSnapshot> {
    const tools = TOOL_ORDER.filter(tool => enabledAgents[tool])
    const reader = this.reader
    const previousItems = this.cached?.items
    const items = tools.map(tool => empty('agent', tool, tool === 'codex' ? 'no_sample' : 'unsupported'))
    const jobs: (() => Promise<void>)[] = []
    if (enabledAgents.codex) jobs.push(async () => {
      const item = items[tools.indexOf('codex')]
      try {
        const event = await bounded(signal => reader.read(signal, Date.now()))
        if (event) Object.assign(item, event.quota, { observedAt: event.observedAt,
          unavailableReason: event.quota ? null : 'invalid_data' })
      } catch (error) {
        const prior = previousItems?.find(row => row.id === item.id)
        const fallback = failed(prior ? currentQuota(prior, Date.now()) : item, error)
        Object.assign(item, fallback, { localUsage: item.localUsage })
      }
    })
    tools.forEach((tool, index) => {
      const cache = this.samples.get(tool) ?? new Map()
      this.samples.set(tool, cache)
      jobs.push(async () => {
        const item = items[index]
        try {
          item.localUsage = await bounded(signal => localUsage(this.adapters[tool], cache, signal, Date.now()))
        } catch (error) {
          const previous = previousItems?.find(row => row.id === item.id)?.localUsage
          item.localUsage = { tokens5h: null, tokens7d: null, ...previous, partial: true }
          if (tool !== 'codex') Object.assign(item, failed(item, error))
        }
      })
    })
    async function worker() {
      while (jobs.length) await jobs.shift()!()
    }
    await Promise.all([worker(), worker()])
    for (const p of providers) items.push(empty('api', p.id, p.missingKey ? 'missing_key' : 'unsupported'))
    const checkedAt = Date.now()
    return { checkedAt, items: items.map(item => currentQuota(item, checkedAt)) }
  }
}
