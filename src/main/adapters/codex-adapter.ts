import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isWindowsAbsolutePath } from '../../shared/platform'
import type { SessionIndexItem, SessionRuntimeState, SessionTokenSample, SessionTokenUsage } from '../../shared/types'
import { appendTokenSample, buildTokenUsage, finalizeTokenSamples } from '../services/token-pricing'
import { analyzeSessionTurns, type RawMessageEvent } from '../services/turn-analyzer'
import { BoundedLruCache, streamJsonlFromOffset } from './jsonl-stream-reader'
import type { AgentAdapter, ListSessionsOptions, ListSessionsResult } from './types'
import { firstNonEmpty, toTimestampMs } from './utils'

const DEFAULT_LIMIT = 200
const DUPLICATE_WINDOW_MS = 5_000
const SYNTHETIC_USER_PREFIXES = [
  '# AGENTS.md instructions',
  '<environment_context>',
  '<permissions instructions>'
]

function isSyntheticUserText(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) {
    return true
  }
  return SYNTHETIC_USER_PREFIXES.some((prefix) => trimmed.startsWith(prefix))
}

interface CodexThreadRow {
  id: string
  rollout_path?: string | null
  created_at?: number | null
  updated_at?: number | null
  created_at_ms?: number | null
  updated_at_ms?: number | null
  cwd?: string | null
  title?: string | null
  name?: string | null
  first_user_message?: string | null
  preview?: string | null
  archived?: number | null
  archived_at?: number | null
  source?: string | null
}

interface ParsedCodexEvent {
  event: RawMessageEvent
  source: 'response_item' | 'event_msg'
}

function extractCodexContentText(content: unknown, skipSynthetic = false): string {
  if (typeof content === 'string') {
    const trimmed = content.trim()
    if (skipSynthetic && isSyntheticUserText(trimmed)) {
      return ''
    }
    return trimmed
  }
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed && (!skipSynthetic || !isSyntheticUserText(trimmed))) {
        parts.push(trimmed)
      }
      continue
    }
    if (!item || typeof item !== 'object') {
      continue
    }
    const record = item as Record<string, unknown>
    const type = typeof record.type === 'string' ? record.type : ''
    if (
      type === '' ||
      type === 'output_text' ||
      type === 'text' ||
      type === 'input_text'
    ) {
      if (typeof record.text === 'string' && record.text.trim()) {
        const trimmed = record.text.trim()
        if (!skipSynthetic || !isSyntheticUserText(trimmed)) {
          parts.push(trimmed)
        }
      }
    }
  }
  return parts.join('\n').trim()
}

function parseCodexLine(obj: Record<string, unknown>): ParsedCodexEvent | null {
  const timestamp = toTimestampMs(obj.timestamp)
  if (timestamp === null) {
    return null
  }

  const type = typeof obj.type === 'string' ? obj.type : ''
  const payload =
    obj.payload && typeof obj.payload === 'object'
      ? (obj.payload as Record<string, unknown>)
      : null
  if (!payload) {
    return null
  }

  if (type === 'response_item') {
    const role = typeof payload.role === 'string' ? payload.role : ''
    const payloadType = typeof payload.type === 'string' ? payload.type : ''

    if (role === 'developer' || role === 'system') {
      return null
    }
    if (role === 'user') {
      const text = extractCodexContentText(payload.content, true)
      if (!text) {
        return null
      }
      return {
        source: 'response_item',
        event: {
          kind: 'user',
          timestamp,
          text
        }
      }
    }
    if (role === 'assistant') {
      return {
        source: 'response_item',
        event: {
          kind: 'assistant',
          timestamp,
          text: extractCodexContentText(payload.content)
        }
      }
    }
    if (payloadType === 'reasoning') {
      return {
        source: 'response_item',
        event: { kind: 'thinking', timestamp }
      }
    }
    if (payloadType === 'function_call' || payloadType === 'custom_tool_call') {
      return {
        source: 'response_item',
        event: { kind: 'tool_call', timestamp }
      }
    }
    if (payloadType === 'function_call_output' || payloadType === 'custom_tool_call_output') {
      return {
        source: 'response_item',
        event: { kind: 'tool_result', timestamp }
      }
    }
    return null
  }

  if (type === 'event_msg') {
    const payloadType = typeof payload.type === 'string' ? payload.type : ''
    if (payloadType === 'user_message') {
      const text = firstNonEmpty(
        typeof payload.message === 'string' ? payload.message : undefined,
        typeof payload.text === 'string' ? payload.text : undefined
      )
      if (!text || isSyntheticUserText(text)) {
        return null
      }
      return {
        source: 'event_msg',
        event: { kind: 'user', timestamp, text }
      }
    }
    if (payloadType === 'turn_aborted') {
      return {
        source: 'event_msg',
        event: {
          kind: 'cancelled',
          timestamp
        }
      }
    }
    if (payloadType === 'error' || payloadType === 'task_failed') {
      const text = firstNonEmpty(
        typeof payload.message === 'string' ? payload.message : undefined,
        typeof payload.error === 'string' ? payload.error : undefined
      )
      return {
        source: 'event_msg',
        event: {
          kind: 'error',
          timestamp,
          text
        }
      }
    }
    if (payloadType === 'agent_message') {
      const text = firstNonEmpty(
        typeof payload.message === 'string' ? payload.message : undefined,
        typeof payload.text === 'string' ? payload.text : undefined
      )
      return {
        source: 'event_msg',
        event: { kind: 'assistant', timestamp, text }
      }
    }
    if (payloadType === 'agent_reasoning') {
      return {
        source: 'event_msg',
        event: { kind: 'thinking', timestamp }
      }
    }
    if (
      payloadType === 'exec_approval_request' ||
      payloadType === 'apply_patch_approval_request'
    ) {
      const text = firstNonEmpty(
        typeof payload.reason === 'string' ? payload.reason : undefined,
        typeof payload.command === 'string' ? payload.command : undefined,
        typeof payload.message === 'string' ? payload.message : undefined
      )
      return {
        source: 'event_msg',
        event: { kind: 'waiting_approval', timestamp, text }
      }
    }
  }

  return null
}

function deduplicateCodexEvents(parsed: ParsedCodexEvent[]): RawMessageEvent[] {
  const responseTimestampsByKey = new Map<string, number[]>()
  for (const entry of parsed) {
    if (
      entry.source === 'response_item' &&
      (entry.event.kind === 'user' || entry.event.kind === 'assistant')
    ) {
      const key = `${entry.event.kind}:${(entry.event.text ?? '').trim()}`
      const list = responseTimestampsByKey.get(key)
      if (list) {
        list.push(entry.event.timestamp)
      } else {
        responseTimestampsByKey.set(key, [entry.event.timestamp])
      }
    }
  }

  const result: RawMessageEvent[] = []
  for (const entry of parsed) {
    if (
      entry.source === 'event_msg' &&
      (entry.event.kind === 'user' || entry.event.kind === 'assistant')
    ) {
      const key = `${entry.event.kind}:${(entry.event.text ?? '').trim()}`
      const timestamps = responseTimestampsByKey.get(key)
      if (
        timestamps &&
        timestamps.some((ts) => Math.abs(ts - entry.event.timestamp) <= DUPLICATE_WINDOW_MS)
      ) {
        continue
      }
    }
    result.push(entry.event)
  }

  return result
}

interface CodexRolloutCacheEntry {
  ino: number
  mtimeMs: number
  size: number
  committedByteOffset: number
  committedEvents: ParsedCodexEvent[]
  trailingEvents: ParsedCodexEvent[]
  hasTruncatedTrailingLine: boolean
  tokenUsage?: SessionTokenUsage
  lastCumulativeTokens?: { inTok: number; outTok: number; cachedTok: number; totalTok: number }
  lastModel?: string
  tokenSamples?: SessionTokenSample[]
}

function normalizeRolloutPath(baseDir: string, rawPath: string | null | undefined): string | undefined {
  if (!rawPath || !rawPath.trim()) {
    return undefined
  }
  const trimmed = rawPath.trim()
  return isAbsolute(trimmed) || isWindowsAbsolutePath(trimmed) ? trimmed : resolve(baseDir, trimmed)
}

export function resolveCodexHomeDir(
  baseDir?: string,
  options?: { env?: NodeJS.ProcessEnv; home?: string }
): string {
  if (baseDir) return baseDir
  const env = options?.env ?? process.env
  if (env.CODEX_HOME?.trim()) return env.CODEX_HOME.trim()
  return join(options?.home ?? homedir(), '.codex')
}

export function createCodexAdapter(baseDir?: string): AgentAdapter {
  const rootDir = resolveCodexHomeDir(baseDir)
  const dbPath = join(rootDir, 'state_5.sqlite')
  const rolloutCache = new BoundedLruCache<string, CodexRolloutCacheEntry>(64)

  return {
    tool: 'codex',

    async listSessions(opts?: ListSessionsOptions): Promise<ListSessionsResult> {
      if (!existsSync(dbPath)) {
        return { items: [], warning: 'missing' }
      }

      let db: DatabaseSync | null = null
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        db.exec('PRAGMA busy_timeout = 1500;')

        const tableInfo = db
          .prepare('PRAGMA table_info(threads)')
          .all() as Array<{ name: string }>
        const existingCols = new Set(tableInfo.map((col) => col.name))

        const selectCol = (name: string): string =>
          existingCols.has(name) ? name : `NULL AS ${name}`

        const updatedExpr = existingCols.has('updated_at_ms')
          ? existingCols.has('updated_at')
            ? 'COALESCE(updated_at_ms, updated_at * 1000)'
            : 'updated_at_ms'
          : existingCols.has('updated_at')
            ? 'updated_at * 1000'
            : '0'
        const createdExpr = existingCols.has('created_at_ms')
          ? existingCols.has('created_at')
            ? 'COALESCE(created_at_ms, created_at * 1000)'
            : 'created_at_ms'
          : existingCols.has('created_at')
            ? 'created_at * 1000'
            : '0'

        const whereParts: string[] = []
        const params: Array<string | number> = []

        if (opts?.sessionId !== undefined) {
          whereParts.push('id = ?')
          params.push(opts.sessionId)
        }
        if (opts?.sinceMs !== undefined) {
          whereParts.push(`${updatedExpr} >= ?`)
          params.push(opts.sinceMs)
        }

        const whereClause = whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : ''
        const limit = opts?.limit ?? DEFAULT_LIMIT
        params.push(limit)

        const sql = `
          SELECT
            id,
            ${selectCol('rollout_path')},
            ${createdExpr} AS created_at_ms,
            ${updatedExpr} AS updated_at_ms,
            ${selectCol('cwd')},
            ${selectCol('title')},
            ${selectCol('name')},
            ${selectCol('first_user_message')},
            ${selectCol('preview')},
            ${selectCol('archived')},
            ${selectCol('archived_at')},
            ${selectCol('source')}
          FROM threads
          ${whereClause}
          ORDER BY updated_at_ms DESC
          LIMIT ?
        `

        const rows = db.prepare(sql).all(...params) as unknown as CodexThreadRow[]
        const items: SessionIndexItem[] = rows.map((row) => {
          const rawSource = typeof row.source === 'string' ? row.source.trim().toLowerCase() : ''
          const sessionMode =
            rawSource === 'cli' || rawSource === 'exec'
              ? ('cli' as const)
              : rawSource === 'vscode' || rawSource === 'desktop' || rawSource === 'app'
                ? ('chat' as const)
                : undefined
          return {
            tool: 'codex',
            sessionId: row.id,
            title: firstNonEmpty(
              row.name,
              row.title,
              row.first_user_message,
              row.preview,
              row.id
            ),
            cwd: firstNonEmpty(row.cwd) || undefined,
            rolloutPath: normalizeRolloutPath(rootDir, row.rollout_path),
            sessionMode,
            archived: Boolean(row.archived),
            archivedAt: toTimestampMs(row.archived_at) ?? undefined,
            createdAt: Number(row.created_at_ms ?? 0),
            updatedAt: Number(row.updated_at_ms ?? 0)
          }
        })

        return { items }
      } catch {
        return { items: [], warning: 'unreadable' }
      } finally {
        try {
          db?.close()
        } catch {
          // ignore close error
        }
      }
    },

    async loadSessionState(
      item: SessionIndexItem,
      now: number = Date.now()
    ): Promise<SessionRuntimeState | null> {
      try {
        // Archive/unarchive moves the rollout. A watcher or open drawer may
        // still hold its previous path until the next full index refresh.
        if (!item.rolloutPath || !existsSync(item.rolloutPath)) {
          const db = new DatabaseSync(dbPath, { readOnly: true })
          try {
            const current = db.prepare('SELECT * FROM threads WHERE id = ?').get(item.sessionId)
            if (!current || typeof current.rollout_path !== 'string') return null
            item = {
              ...item,
              rolloutPath: normalizeRolloutPath(rootDir, current.rollout_path),
              archived: Boolean(current.archived),
              archivedAt: toTimestampMs(current.archived_at) ?? undefined
            }
          } finally {
            db.close()
          }
        }
        const rolloutPath = item.rolloutPath
        if (!rolloutPath) return null
        const stat = statSync(rolloutPath)
        const cached = rolloutCache.get(rolloutPath)

        let entry: CodexRolloutCacheEntry
        if (cached?.ino === stat.ino && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          entry = cached
        } else {
          const previous = cached?.ino === stat.ino && stat.size > cached.size ? cached : undefined
          const startOffset = previous?.committedByteOffset ?? 0
          // Dashboard, detail and watcher reads can overlap. Publish only after a
          // successful read and never append into another reader's cached array.
          const committedEvents = previous?.committedEvents.slice() ?? []
          const trailingEvents: ParsedCodexEvent[] = []
          let hasTruncatedTrailingLine = false
          let latestTokenUsage = previous?.tokenUsage
          let lastModel = previous?.lastModel
          let lastCumulativeTokens = previous?.lastCumulativeTokens
            ? { ...previous.lastCumulativeTokens }
            : undefined
          const tokenBuckets = new Map<string, SessionTokenSample>(
            previous?.tokenSamples?.map((sample) => [`${sample.timestamp}|${sample.model ?? ''}`, { ...sample }]) ?? []
          )

          const streamRes = await streamJsonlFromOffset(
            rolloutPath,
            startOffset,
            (line, isTrailing) => {
              try {
                const obj = JSON.parse(line) as Record<string, unknown>
                if (obj.type === 'turn_context' && obj.payload && typeof obj.payload === 'object') {
                  const payload = obj.payload as Record<string, unknown>
                  if (typeof payload.model === 'string' && payload.model.trim()) {
                    lastModel = payload.model.trim()
                  }
                }
                if (obj.type === 'event_msg' && obj.payload && typeof obj.payload === 'object') {
                  const payload = obj.payload as Record<string, unknown>
                  if (payload.type === 'token_count' && payload.info && typeof payload.info === 'object') {
                    const info = payload.info as Record<string, unknown>
                    const total =
                      info.total_token_usage && typeof info.total_token_usage === 'object'
                        ? (info.total_token_usage as Record<string, unknown>)
                        : null
                    if (total) {
                      const inTok = typeof total.input_tokens === 'number' ? total.input_tokens : 0
                      const rawOut = typeof total.output_tokens === 'number' ? total.output_tokens : 0
                      const reasoningOut =
                        typeof total.reasoning_output_tokens === 'number'
                          ? total.reasoning_output_tokens
                          : 0
                      // OpenAI/Codex output_tokens already includes reasoning_output_tokens as a breakdown subset.
                      const outTok = Math.max(rawOut, reasoningOut)
                      const cachedTok =
                        typeof total.cached_input_tokens === 'number' ? total.cached_input_tokens : 0
                      const totalTok =
                        typeof total.total_tokens === 'number' ? total.total_tokens : inTok + outTok
                      if (totalTok > 0 || inTok > 0 || outTok > 0) {
                        latestTokenUsage = buildTokenUsage('codex', inTok, outTok, cachedTok, {
                          totalTokens: totalTok,
                          isEstimated: false,
                          model: lastModel
                        })
                        const evTs = toTimestampMs(obj.timestamp)
                        if (evTs !== null && !isTrailing) {
                          let dIn = 0
                          let dOut = 0
                          let dCached = 0
                          let dTotal = 0
                          if (!lastCumulativeTokens) {
                            dIn = inTok
                            dOut = outTok
                            dCached = cachedTok
                            dTotal = totalTok
                          } else if (
                            totalTok >= lastCumulativeTokens.totalTok &&
                            inTok >= lastCumulativeTokens.inTok
                          ) {
                            dIn = inTok - lastCumulativeTokens.inTok
                            dOut = Math.max(0, outTok - lastCumulativeTokens.outTok)
                            dCached = Math.max(0, cachedTok - lastCumulativeTokens.cachedTok)
                            dTotal = Math.max(dIn + dOut, totalTok - lastCumulativeTokens.totalTok)
                          } else if (info.last_token_usage && typeof info.last_token_usage === 'object') {
                            const last = info.last_token_usage as Record<string, unknown>
                            dIn = typeof last.input_tokens === 'number' ? last.input_tokens : 0
                            const lastOut =
                              typeof last.output_tokens === 'number' ? last.output_tokens : 0
                            const lastReasoning =
                              typeof last.reasoning_output_tokens === 'number'
                                ? last.reasoning_output_tokens
                                : 0
                            dOut = Math.max(lastOut, lastReasoning)
                            dCached =
                              typeof last.cached_input_tokens === 'number'
                                ? last.cached_input_tokens
                                : 0
                            dTotal =
                              typeof last.total_tokens === 'number' ? last.total_tokens : dIn + dOut
                          }
                          appendTokenSample(tokenBuckets, evTs, dIn, dOut, dCached, dTotal, lastModel)
                          lastCumulativeTokens = { inTok, outTok, cachedTok, totalTok }
                        }
                      }
                    }
                  }
                }
                const parsed = parseCodexLine(obj)
                if (parsed) {
                  if (isTrailing) {
                    trailingEvents.push(parsed)
                  } else {
                    committedEvents.push(parsed)
                  }
                }
              } catch {
                if (isTrailing) {
                  hasTruncatedTrailingLine = true
                }
              }
            }
          )

          entry = {
            ino: stat.ino,
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            committedByteOffset: streamRes.committedByteOffset,
            committedEvents,
            trailingEvents,
            hasTruncatedTrailingLine,
            tokenUsage: latestTokenUsage,
            lastCumulativeTokens,
            lastModel,
            tokenSamples: finalizeTokenSamples(tokenBuckets)
          }
          rolloutCache.set(rolloutPath, entry)
        }

        const allParsed =
          entry.trailingEvents.length > 0
            ? [...entry.committedEvents, ...entry.trailingEvents]
            : entry.committedEvents
        const events = deduplicateCodexEvents(allParsed)
        const analyzed = analyzeSessionTurns(events, {
          now,
          isRunningHint: entry.hasTruncatedTrailingLine,
          fileMtimeMs: stat.mtimeMs
        })

        const isArchived = Boolean(item.archived)
        const lastMessageTs = analyzed.lastMessageTs || item.updatedAt
        const archivedEndedAt = item.archivedAt ?? analyzed.endedAt ?? (lastMessageTs || null)
        return {
          tool: 'codex',
          sessionId: item.sessionId,
          title: item.title,
          status: isArchived ? 'completed' : analyzed.status,
          archived: isArchived || undefined,
          startedAt: analyzed.startedAt,
          endedAt: isArchived ? archivedEndedAt : analyzed.endedAt,
          lastMessageTs,
          turns: analyzed.turns,
          cwd: item.cwd,
          ...(entry.tokenUsage ? { tokenUsage: entry.tokenUsage } : {}),
          ...(entry.tokenSamples ? { tokenSamples: entry.tokenSamples } : {})
        }
      } catch {
        return null
      }
    },

    getWatchTarget(item: SessionIndexItem): string | null {
      return item.rolloutPath ?? null
    }
  }
}
