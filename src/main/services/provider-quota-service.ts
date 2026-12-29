import { TOOL_ORDER, type ToolType } from '../../shared/agents'
import { currentQuota } from '../../shared/quota'
import type { QuotaItem, QuotaReason, QuotaSnapshot } from '../../shared/types'
import type { AntigravityQuotaReadResult } from '../adapters/antigravity-quota'
import { CodexQuotaReader } from '../adapters/codex-quota'
import type { AgentAdapter } from '../adapters/types'
import type { ApiQuotaResult } from './api-quota-reader'
import type { SettingsStore } from './settings-store'

export interface ProviderQuotaServiceOptions {
  timeoutMs?: number
  cliTimeoutMs?: number
  readAntigravityQuota?: (signal: AbortSignal, nowMs: number) => Promise<AntigravityQuotaReadResult>
  readApiQuota?: (providerId: string, signal: AbortSignal, nowMs: number) => Promise<ApiQuotaResult>
  getProviderMeta?: (providerId: string) => { name: string; presetId: string } | null
}

const bucket = 300_000
type Sources = ReturnType<SettingsStore['getQuotaSources']>
type Samples = Map<string, { updated: number; values: { timestamp: number; count: number }[] }>

function empty(kind: QuotaItem['kind'], key: string, unavailableReason: QuotaReason): QuotaItem {
  return { kind, id: kind + ':' + key, status: 'unavailable', unavailableReason,
    usedPct: null, resetAt: null, observedAt: null, window5h: null, windowWeek: null, localUsage: null }
}

async function localUsage(adapter: AgentAdapter, cache: Samples, signal: AbortSignal, now: number) {
  const scanStart = Date.now()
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
      if (Date.now() - scanStart > 1500) {
        partial = true
        continue
      }
      // SQLite-backed adapters may resolve immediately. Let timers and IPC run between batches.
      if (Date.now() - lastYield >= 8) {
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

async function bounded<T>(read: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal, timeoutMs = 3000): Promise<T> {
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (parent?.aborted) controller.abort()
  else parent?.addEventListener('abort', onAbort, { once: true })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([read(controller.signal), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort()
        reject('timeout')
      }, timeoutMs)
    })])
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', onAbort)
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
  private collectController?: AbortController
  private manualAt = -Infinity
  private samples = new Map<ToolType, Samples>()
  private reader: CodexQuotaReader

  private timeoutMs: number
  private cliTimeoutMs: number
  private readAntigravityQuota?: ProviderQuotaServiceOptions['readAntigravityQuota']
  private readApiQuota?: ProviderQuotaServiceOptions['readApiQuota']
  private getProviderMeta?: ProviderQuotaServiceOptions['getProviderMeta']

  constructor(private settings: Pick<SettingsStore, 'getQuotaSources'>,
    private adapters: Record<ToolType, AgentAdapter>, private root?: string,
    options?: number | ProviderQuotaServiceOptions) {
    this.reader = new CodexQuotaReader(root)
    if (typeof options === 'number') {
      this.timeoutMs = options
      this.cliTimeoutMs = options
    } else {
      this.timeoutMs = options?.timeoutMs ?? 3000
      this.cliTimeoutMs = options?.cliTimeoutMs ?? this.timeoutMs
      this.readAntigravityQuota = options?.readAntigravityQuota
      this.readApiQuota = options?.readApiQuota
      this.getProviderMeta = options?.getProviderMeta
    }
  }

  snapshot(force = false): Promise<QuotaSnapshot> {
    const sources = this.settings.getQuotaSources()
    const version = JSON.stringify(sources)
    if (version !== this.version) {
      this.version = version
      this.collectController?.abort()
      this.cached = this.pending = undefined
      this.manualAt = -Infinity
      for (const tool of Array.from(this.samples.keys())) {
        if (!sources.enabledAgents[tool]) this.samples.delete(tool)
      }
      if (!sources.enabledAgents.codex) this.reader = new CodexQuotaReader(this.root)
    }
    if (this.pending) return this.pending
    const now = Date.now()
    if (this.cached && (force ? now - this.manualAt < 5000 : now - this.cached.checkedAt < 60_000)) {
      return Promise.resolve({ ...this.cached, items: this.cached.items.map(item => currentQuota(item, now)) })
    }
    if (force) this.manualAt = now
    const controller = new AbortController()
    this.collectController = controller
    const pending = this.collect(sources, controller.signal).then(result => {
      if (this.pending !== pending || JSON.stringify(this.settings.getQuotaSources()) !== version) return this.snapshot()
      this.cached = result
      return result
    }).finally(() => {
      if (this.pending === pending) this.pending = undefined
      if (this.collectController === controller) this.collectController = undefined
    })
    return this.pending = pending
  }

  private async collect({ enabledAgents, providers }: Sources, parentSignal: AbortSignal): Promise<QuotaSnapshot> {
    const tools = TOOL_ORDER.filter(tool => enabledAgents[tool])
    const reader = this.reader
    const previousItems = this.cached?.items
    const items = tools.map(tool => empty('agent', tool, tool === 'codex' ? 'no_sample' : 'unsupported'))
    const codexQuotaJob = enabledAgents.codex ? async () => {
      if (parentSignal.aborted) return
      const item = items[tools.indexOf('codex')]
      try {
        const event = await bounded(signal => reader.read(signal, Date.now()), parentSignal, this.timeoutMs)
        if (event) Object.assign(item, event.quota, { observedAt: event.observedAt,
          unavailableReason: event.quota ? null : 'invalid_data' })
      } catch (error) {
        if (parentSignal.aborted) return
        const prior = previousItems?.find(row => row.id === item.id)
        const fallback = failed(prior ? currentQuota(prior, Date.now()) : item, error)
        Object.assign(item, fallback, { localUsage: item.localUsage })
      }
    } : null
    const agyTargets = tools
      .map((tool, index) => (tool === 'antigravity' || tool === 'agy' ? index : -1))
      .filter(index => index >= 0)
    const antigravityQuotaJob = agyTargets.length > 0 && this.readAntigravityQuota ? async () => {
      if (parentSignal.aborted) return
      const readAgy = this.readAntigravityQuota!
      try {
        const result = await bounded(signal => readAgy(signal, Date.now()), parentSignal, this.cliTimeoutMs)
        if (!result) return
        for (const index of agyTargets) {
          const item = items[index]
          if (result.kind === 'ok') {
            Object.assign(item, result.quota, {
              observedAt: result.observedAt,
              status: 'ok',
              unavailableReason: null
            })
          } else if (result.kind === 'reason') {
            item.unavailableReason = result.reason
          }
        }
      } catch (error) {
        if (parentSignal.aborted) return
        for (const index of agyTargets) {
          const item = items[index]
          const prior = previousItems?.find(row => row.id === item.id)
          if (prior && (prior.usedPct !== null || (prior.groups && prior.groups.length > 0))) {
            const fallback = failed(currentQuota(prior, Date.now()), error)
            Object.assign(item, fallback, { localUsage: item.localUsage })
          }
        }
      }
    } : null
    const apiItems = providers.map(p => {
      const meta = this.getProviderMeta?.(p.id)
      const base = empty('api', p.id, p.missingKey ? 'missing_key' : 'unsupported')
      return meta ? { ...base, label: meta.name, presetId: meta.presetId } : base
    })
    const apiQuotaJobs = this.readApiQuota ? providers.map((p, index) => async () => {
      if (parentSignal.aborted || p.missingKey) return
      const item = apiItems[index]
      const readApi = this.readApiQuota!
      try {
        const result = await bounded(signal => readApi(p.id, signal, Date.now()), parentSignal, this.timeoutMs)
        if (!result) return
        if (result.kind === 'balance') {
          Object.assign(item, {
            prepaidBalance: result.prepaidBalance,
            observedAt: result.observedAt,
            status: 'ok',
            unavailableReason: null
          })
        } else if (result.kind === 'windows') {
          Object.assign(item, {
            window5h: result.window5h,
            windowWeek: result.windowWeek,
            usedPct: result.usedPct,
            resetAt: result.resetAt,
            observedAt: result.observedAt,
            status: 'ok',
            unavailableReason: null
          })
        } else if (result.kind === 'reason') {
          item.unavailableReason = result.reason
          item.status = result.reason === 'not_signed_in' ? 'unavailable' : 'error'
        }
      } catch (error) {
        if (parentSignal.aborted) return
        const prior = previousItems?.find(row => row.id === item.id)
        if (prior && (prior.prepaidBalance || prior.usedPct !== null)) {
          Object.assign(item, failed(currentQuota(prior, Date.now()), error))
        } else {
          Object.assign(item, failed(item, error))
        }
      }
    }) : []
    // Run local session scans sequentially (1 at a time) so synchronous FS/SQLite adapters never starve each other's timer.
    const localUsageJobs = tools.map((tool, index) => async () => {
      if (parentSignal.aborted) return
      const cache = this.samples.get(tool) ?? new Map()
      this.samples.set(tool, cache)
      const item = items[index]
      try {
        item.localUsage = await bounded(signal => localUsage(this.adapters[tool], cache, signal, Date.now()), parentSignal, this.timeoutMs)
      } catch (error) {
        if (parentSignal.aborted) return
        const previous = previousItems?.find(row => row.id === item.id)?.localUsage
        item.localUsage = { tokens5h: null, tokens7d: null, ...previous, partial: true }
        if (tool !== 'codex' && item.usedPct === null && !item.groups?.length) Object.assign(item, failed(item, error))
      }
    })
    await Promise.all([
      codexQuotaJob ? codexQuotaJob() : Promise.resolve(),
      antigravityQuotaJob ? antigravityQuotaJob() : Promise.resolve(),
      ...apiQuotaJobs.map(job => job()),
      (async () => {
        let lastJobYield = Date.now()
        for (const job of localUsageJobs) {
          if (parentSignal.aborted) break
          if (Date.now() - lastJobYield >= 8) {
            await new Promise<void>(resolve => setImmediate(resolve))
            lastJobYield = Date.now()
          }
          await job()
        }
      })()
    ])
    for (const apiItem of apiItems) items.push(apiItem)
    const checkedAt = Date.now()
    return { checkedAt, items: items.map(item => currentQuota(item, checkedAt)) }
  }
}
