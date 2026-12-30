import type { QuotaWindow } from '../../shared/types'
import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Project a single token_count payload's rate_limits. Never merge different snapshots.
export function parseCodexQuota(limits: unknown, nowMs: number) {
  if (!isRecord(limits) || limits.limit_id !== 'codex') return null

  const windows = [limits.primary, limits.secondary].filter(isRecord)
  function readWindow(minutes: number): QuotaWindow | null {
    const matches = windows.filter(window => window.window_minutes === minutes)
    if (matches.length !== 1) return null
    const { used_percent: usedPct, resets_at: seconds } = matches[0]
    if (typeof usedPct !== 'number' || !Number.isFinite(usedPct) || usedPct < 0 || usedPct > 100) return null
    if (seconds == null) return { usedPct, resetAt: null }
    // Reject millisecond timestamps accidentally supplied as seconds.
    if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds >= 1e11) return null
    const resetAt = seconds * 1000
    return resetAt > nowMs ? { usedPct, resetAt } : null
  }

  const window5h = readWindow(300)
  const windowWeek = readWindow(10080)
  const summary = window5h && (!windowWeek || window5h.usedPct >= windowWeek.usedPct)
    ? window5h : windowWeek
  if (!summary) return null
  return { window5h, windowWeek, usedPct: summary.usedPct, resetAt: summary.resetAt }
}

type Observation = { observedAt: number; quota: ReturnType<typeof parseCodexQuota> }
type Cursor = { ino: number; size: number; mtimeMs: number; offset: number; latest: Observation | null }

function observe(line: string, previous: Observation | null, now: number) {
  if (!line.includes('"rate_limits"')) return previous
  try {
    const event = JSON.parse(line)
    const limits = event?.payload?.rate_limits
    if (event?.type !== 'event_msg' || event.payload?.type !== 'token_count' ||
        limits?.limit_id !== 'codex' || typeof event.timestamp !== 'string') return previous
    const observedAt = Date.parse(event.timestamp)
    if (!Number.isFinite(observedAt) || observedAt > now || (previous && previous.observedAt > observedAt)) return previous
    return { observedAt, quota: parseCodexQuota(limits, 0) }
  } catch {
    return previous
  }
}

function defaultCodexSessionsDir(): string {
  const codexHome = process.env.CODEX_HOME?.trim()
  return join(codexHome || join(homedir(), '.codex'), 'sessions')
}

// Bound historical reads per rollout. Never retain message text or account metadata.
export class CodexQuotaReader {
  private cursors = new Map<string, Cursor>()
  constructor(private root = defaultCodexSessionsDir()) {}

  async read(signal: AbortSignal, now: number): Promise<Observation | null> {
    let entries
    try {
      entries = await readdir(this.root, { recursive: true, withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      this.cursors.clear()
      return null
    }
    const files: { path: string; ino: number; size: number; mtimeMs: number }[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      signal.throwIfAborted()
      const path = join(entry.parentPath, entry.name)
      try {
        const { ino, size, mtimeMs } = await stat(path)
        files.push({ path, ino, size, mtimeMs })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const next = new Map<string, Cursor>()
    let best: Observation | null = null
    let bestFileMtimeMs = -Infinity
    for (const { path, ino, size, mtimeMs } of files) {
      signal.throwIfAborted()
      const prior = this.cursors.get(path)
      if (best && mtimeMs < bestFileMtimeMs - 86_400_000) {
        if (prior) {
          next.set(path, prior)
          if (prior.latest && best.observedAt < prior.latest.observedAt) {
            best = prior.latest
            bestFileMtimeMs = Math.max(bestFileMtimeMs, prior.mtimeMs)
          }
        }
        continue
      }
      let cursor = prior
      if (!prior || prior.ino !== ino || prior.size !== size || prior.mtimeMs !== mtimeMs) {
        const append = prior && prior.ino === ino && size > prior.size ? prior : null
        const start = Math.max(append?.offset ?? 0, size - 256 * 1024)
        const file = await open(path, 'r')
        try {
          const { buffer, bytesRead } = await file.read(Buffer.alloc(size - start), 0, size - start, start)
          const end = buffer.subarray(0, bytesRead).lastIndexOf(10) + 1
          const lines = buffer.toString('utf8', 0, end).split('\n')
          if (start > (append?.offset ?? 0)) lines.shift()
          let latest = append?.latest ?? null
          for (const line of lines) latest = observe(line, latest, now)
          cursor = { ino, size, mtimeMs, offset: start + end, latest }
        } finally {
          await file.close()
        }
      }
      if (!cursor) continue
      next.set(path, cursor)
      if (cursor.latest && (!best || best.observedAt < cursor.latest.observedAt)) {
        best = cursor.latest
        bestFileMtimeMs = mtimeMs
      }
    }
    signal.throwIfAborted()
    this.cursors = next
    return best
  }
}
