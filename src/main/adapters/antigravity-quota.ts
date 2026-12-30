import { spawn } from 'node:child_process'
import type { QuotaGroup, QuotaReason, QuotaWindow } from '../../shared/types'
import {
  buildCliEnv,
  buildSpawnInvocation,
  killChildProcessTree,
  resolveExecutable
} from '../services/cli-runtime'

export interface AntigravityQuotaProjection {
  groups: QuotaGroup[]
  window5h: QuotaWindow | null
  windowWeek: QuotaWindow | null
  usedPct: number | null
  resetAt: number | null
}

export type AntigravityQuotaReadResult =
  | { kind: 'ok'; observedAt: number; quota: AntigravityQuotaProjection }
  | { kind: 'reason'; reason: QuotaReason }
  | null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeGroupMeta(rawName: string, buckets: unknown[]): { id: string; label: string } {
  const lower = rawName.toLowerCase()
  const hasGeminiBucket = buckets.some(
    (b) => isRecord(b) && typeof b.id === 'string' && /^gemini(?:-|$)/i.test(b.id)
  )
  if (hasGeminiBucket || /\bgemini\b/i.test(lower)) {
    return { id: 'gemini', label: 'Gemini' }
  }
  if (/\bclaude\b/i.test(lower) && /\bgpt\b/i.test(lower)) {
    return { id: 'claude-gpt', label: 'Claude/GPT' }
  }
  const clean = rawName.replace(/\s+models?$/i, '').trim()
  const id = clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'group'
  return { id, label: clean || rawName }
}

function parseBucketWindow(bucket: Record<string, unknown>, nowMs: number): { kind: '5h' | 'weekly'; window: QuotaWindow } | null {
  const rawWindow = typeof bucket.window === 'string' ? bucket.window.toLowerCase() : ''
  const kind = rawWindow === '5h' ? '5h' : rawWindow === 'weekly' ? 'weekly' : null
  if (!kind || bucket.disabled === true) return null
  const remaining = bucket.remaining_fraction
  if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) return null
  const usedPct = Math.round(Math.min(100, Math.max(0, (1 - remaining) * 100)) * 10) / 10
  let resetAt: number | null = null
  if (typeof bucket.reset_time === 'string' && bucket.reset_time.trim()) {
    const parsed = Date.parse(bucket.reset_time)
    if (Number.isFinite(parsed) && parsed > nowMs) {
      resetAt = parsed
    } else if (Number.isFinite(parsed) && parsed <= nowMs) {
      // Expired window sample: drop it instead of showing stale usage.
      return null
    }
  }
  return { kind, window: { usedPct, resetAt } }
}

/**
 * Pure parser for official `agy usage --output-format json` stdout.
 * Projects only allowlisted quota percentages and reset timestamps.
 */
export function parseAntigravityUsageJson(rawStdout: string, nowMs: number): AntigravityQuotaProjection | null {
  const trimmed = rawStdout.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    // Handle CLI output that might prefix non-JSON status lines before the final JSON payload.
    const lastLine = trimmed.split(/\r?\n/).reverse().find((line) => line.trim().startsWith('{'))
    if (!lastLine) return null
    try {
      parsed = JSON.parse(lastLine)
    } catch {
      return null
    }
  }
  if (!isRecord(parsed)) return null
  if (typeof parsed.status === 'string' && parsed.status.toUpperCase() !== 'SUCCESS') return null
  const command = isRecord(parsed.command) ? parsed.command : null
  const data = isRecord(command?.data) ? command.data : isRecord(parsed.data) ? parsed.data : null
  const rawGroups = Array.isArray(data?.groups) ? data.groups : null
  if (!rawGroups || rawGroups.length === 0) return null

  const groups: QuotaGroup[] = []
  for (const rawGroup of rawGroups) {
    if (!isRecord(rawGroup) || !Array.isArray(rawGroup.buckets)) continue
    const rawName = typeof rawGroup.name === 'string' ? rawGroup.name.trim() : ''
    const meta = normalizeGroupMeta(rawName, rawGroup.buckets)
    let window5h: QuotaWindow | null = null
    let windowWeek: QuotaWindow | null = null
    for (const rawBucket of rawGroup.buckets) {
      if (!isRecord(rawBucket)) continue
      const parsedBucket = parseBucketWindow(rawBucket, nowMs)
      if (!parsedBucket) continue
      if (parsedBucket.kind === '5h') {
        if (!window5h || parsedBucket.window.usedPct > window5h.usedPct) window5h = parsedBucket.window
      } else {
        if (!windowWeek || parsedBucket.window.usedPct > windowWeek.usedPct) windowWeek = parsedBucket.window
      }
    }
    if (window5h || windowWeek) {
      groups.push({ id: meta.id, label: meta.label, window5h, windowWeek })
    }
  }

  if (groups.length === 0) return null
  // Keep Gemini first when present (matches Antigravity's primary bucket order).
  groups.sort((a, b) => (a.id === 'gemini' ? -1 : b.id === 'gemini' ? 1 : 0))
  const primary = groups[0]
  const summary = primary.window5h && (!primary.windowWeek || primary.window5h.usedPct >= primary.windowWeek.usedPct)
    ? primary.window5h
    : primary.windowWeek
  return {
    groups,
    window5h: primary.window5h,
    windowWeek: primary.windowWeek,
    usedPct: summary?.usedPct ?? null,
    resetAt: summary?.resetAt ?? null
  }
}

function looksUnauthenticated(text: string): boolean {
  return /sign\s*in|not\s+logged\s+in|unauthenticated|login\s+required|oauth|credentials?\s+(?:not\s+found|missing)/i.test(text)
}

export async function readAntigravityQuota(options: {
  command?: string
  signal?: AbortSignal
  nowMs?: number
}): Promise<AntigravityQuotaReadResult> {
  if (options.signal?.aborted) return null
  const configured = options.command?.trim() || 'agy'
  const executable = resolveExecutable(configured)
  if (!executable) return null

  return new Promise<AntigravityQuotaReadResult>((resolve) => {
    const MAX_BYTES = 512 * 1024
    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (result: AntigravityQuotaReadResult) => {
      if (settled) return
      settled = true
      options.signal?.removeEventListener('abort', onAbort)
      resolve(result)
    }

    const invocation = buildSpawnInvocation(executable, ['usage', '--output-format', 'json'])
    const child = spawn(invocation.command, invocation.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      env: buildCliEnv({
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
      })
    })

    const onAbort = () => {
      killChildProcessTree(child, 'SIGTERM')
      finish(null)
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < MAX_BYTES) stdout += chunk.slice(0, MAX_BYTES - stdout.length)
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < MAX_BYTES) stderr += chunk.slice(0, MAX_BYTES - stderr.length)
    })

    child.on('error', () => finish(null))

    child.on('close', () => {
      if (options.signal?.aborted) {
        finish(null)
        return
      }
      const now = options.nowMs ?? Date.now()
      const quota = parseAntigravityUsageJson(stdout, now)
      if (quota) {
        finish({ kind: 'ok', observedAt: now, quota })
        return
      }
      const combined = `${stdout}\n${stderr}`
      if (looksUnauthenticated(combined)) {
        finish({ kind: 'reason', reason: 'not_signed_in' })
        return
      }
      finish(null)
    })
  })
}
