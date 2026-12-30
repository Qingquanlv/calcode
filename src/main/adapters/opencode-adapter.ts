import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SessionIndexItem, SessionRuntimeState, SessionTokenSample, SessionTokenUsage } from '../../shared/types'
import { appendTokenSample, buildTokenUsage, finalizeTokenSamples, normalizeModelName } from '../services/token-pricing'
import { analyzeSessionTurns, type RawMessageEvent } from '../services/turn-analyzer'
import type { AgentAdapter, ListSessionsOptions, ListSessionsResult } from './types'
import { extractQuestionsPrompt, firstNonEmpty, isAskQuestionToolName, toTimestampMs } from './utils'

const DEFAULT_LIMIT = 200
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'error', 'cancelled', 'aborted'])
const WAITING_TOOL_STATUSES = new Set([
  'waiting',
  'waiting_approval',
  'waiting_for_approval',
  'awaiting_approval'
])

interface OpenCodeSessionRow {
  id: string
  parent_id: string | null
  title: string | null
  directory: string | null
  time_created: number | null
  time_updated: number | null
  time_archived?: number | null
  time_busy?: number | null
  time_idle?: number | null
  idle_outcome?: string | null
}

interface OpenCodeMessageRow {
  id: string
  type?: string
  time_created: number | null
  time_updated: number | null
  data: string
}

interface OpenCodePartRow {
  message_id: string
  data: string
}

export function resolveOpenCodeDbPath(
  dbPathOrDir?: string,
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string; pathExists?: (path: string) => boolean }
): string {
  if (dbPathOrDir) {
    if (dbPathOrDir.endsWith('.db') || dbPathOrDir.endsWith('.sqlite')) {
      return dbPathOrDir
    }
    return join(dbPathOrDir, 'opencode.db')
  }

  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const home = options?.home ?? homedir()
  const pathExists = options?.pathExists ?? existsSync

  const candidates: string[] = []
  if (env.XDG_DATA_HOME?.trim()) {
    candidates.push(join(env.XDG_DATA_HOME.trim(), 'opencode', 'opencode.db'))
  }
  candidates.push(join(home, '.local', 'share', 'opencode', 'opencode.db'))
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    const appData = env.APPDATA?.trim() || join(home, 'AppData', 'Roaming')
    candidates.push(join(localAppData, 'opencode', 'opencode.db'))
    candidates.push(join(appData, 'opencode', 'opencode.db'))
  }

  for (const candidate of candidates) {
    if (pathExists(candidate)) return candidate
  }
  return candidates[0]
}

function sessionTables(db: DatabaseSync) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session','session_v2')").all()
  return { legacy: names.some(r => r.name === 'session'), v2: names.some(r => r.name === 'session_v2') }
}

function parseJsonRecord(raw: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    // Ignore malformed JSON blobs
  }
  return null
}

function extractOpenCodeError(rawError: unknown): { name: string; message: string } | null {
  if (!rawError) {
    return null
  }
  if (typeof rawError === 'string') {
    const trimmed = rawError.trim()
    return trimmed ? { name: trimmed, message: trimmed } : null
  }
  if (typeof rawError !== 'object') {
    return null
  }
  const errObj = rawError as Record<string, unknown>
  const nestedData =
    errObj.data && typeof errObj.data === 'object'
      ? (errObj.data as Record<string, unknown>)
      : null
  const name = typeof errObj.name === 'string' ? errObj.name.trim() : ''
  const message = firstNonEmpty(
    typeof errObj.message === 'string' ? errObj.message : undefined,
    typeof nestedData?.message === 'string' ? nestedData.message : undefined,
    name
  )
  return { name, message }
}

function inspectAssistantParts(parts: Array<Record<string, unknown>>): {
  text: string
  hasWaitingTool: boolean
  hasRunningTool: boolean
  waitingPrompt: string
} {
  const textChunks: string[] = []
  let hasWaitingTool = false
  let hasRunningTool = false
  let waitingPrompt = ''

  for (const partData of parts) {
    const partType = typeof partData.type === 'string' ? partData.type : ''
    if (partType === 'text') {
      if (typeof partData.text === 'string' && partData.text.trim()) {
        textChunks.push(partData.text.trim())
      }
      continue
    }

    if (partType === 'tool') {
      const tool = partData.tool ?? partData.name
      const toolName = typeof tool === 'string' ? tool : ''
      const state =
        partData.state && typeof partData.state === 'object'
          ? (partData.state as Record<string, unknown>)
          : null
      const status = typeof state?.status === 'string' ? state.status.trim().toLowerCase() : ''

      const isWaitingStatus = WAITING_TOOL_STATUSES.has(status)
      const isPendingAskTool = isAskQuestionToolName(toolName) && !TERMINAL_TOOL_STATUSES.has(status)

      if (isWaitingStatus || isPendingAskTool) {
        hasWaitingTool = true
        if (!waitingPrompt) {
          waitingPrompt = extractQuestionsPrompt(state?.input)
        }
      } else if (status === 'running' || status === 'pending') {
        hasRunningTool = true
      }
    }
  }

  return {
    text: textChunks.join('\n').trim(),
    hasWaitingTool,
    hasRunningTool,
    waitingPrompt
  }
}

/**
 * Adapter for OpenCode desktop & CLI sessions stored in `~/.local/share/opencode/opencode.db`.
 * Strictly opens SQLite read-only and uses indexed `session_id` lookups so large DBs never full-scan.
 */
export function createOpenCodeAdapter(dbPathOrDir?: string): AgentAdapter {
  const dbPath = resolveOpenCodeDbPath(dbPathOrDir)

  return {
    tool: 'opencode',

    async listSessions(opts?: ListSessionsOptions): Promise<ListSessionsResult> {
      if (!existsSync(dbPath)) {
        return { items: [], warning: 'missing' }
      }

      let db: DatabaseSync | null = null
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        db.exec('PRAGMA busy_timeout = 1500;')

        const whereParts = ['parent_id IS NULL']
        const params: Array<string | number> = []
        if (opts?.sessionId !== undefined) {
          whereParts.push('id = ?')
          params.push(opts.sessionId)
        }
        if (opts?.sinceMs !== undefined) {
          whereParts.push('time_updated >= ?')
          params.push(opts.sinceMs)
        }
        const limit = opts?.limit ?? DEFAULT_LIMIT
        params.push(limit)

        // A migrated installation can contain both layouts. Prefer v2 for
        // each exact ID, even if the legacy copy has a more recent timestamp.
        const { legacy, v2 } = sessionTables(db)
        const fields = 'id, title, directory, time_created, time_updated, time_archived, parent_id'
        const sources = []
        if (v2) sources.push(`SELECT ${fields} FROM session_v2`)
        if (legacy) sources.push(`SELECT ${fields} FROM session` +
          (v2 ? ' WHERE NOT EXISTS (SELECT 1 FROM session_v2 WHERE session_v2.id = session.id)' : ''))
        if (!sources.length) return { items: [], warning: 'unreadable' }
        const sql = `
          SELECT * FROM (${sources.join(' UNION ALL ')}) WHERE ${whereParts.join(' AND ')}
          ORDER BY time_updated DESC
          LIMIT ?
        `

        const rows = db.prepare(sql).all(...params) as unknown as OpenCodeSessionRow[]
        const items: SessionIndexItem[] = rows.map((row) => {
          const createdAt = toTimestampMs(row.time_created) ?? 0
          const updatedAt = toTimestampMs(row.time_updated) ?? createdAt
          return {
            tool: 'opencode',
            sessionId: row.id,
            title: firstNonEmpty(row.title, row.id),
            cwd: firstNonEmpty(row.directory) || undefined,
            archived: row.time_archived !== null && row.time_archived !== undefined,
            archivedAt: toTimestampMs(row.time_archived) ?? undefined,
            createdAt,
            updatedAt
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
      if (!existsSync(dbPath)) {
        return null
      }

      let db: DatabaseSync | null = null
      try {
        db = new DatabaseSync(dbPath, { readOnly: true })
        db.exec('PRAGMA busy_timeout = 1500;')

        const tables = sessionTables(db)
        const modern = tables.v2 ? db.prepare('SELECT * FROM session_v2 WHERE id = ?').get(item.sessionId) : undefined
        const sessionRow = (modern ?? (tables.legacy
          ? db.prepare('SELECT * FROM session WHERE id = ?').get(item.sessionId)
          : undefined)) as unknown as OpenCodeSessionRow | undefined
        if (!sessionRow || sessionRow.parent_id != null) {
          return null
        }

        const msgRows = db
          .prepare(modern
            ? 'SELECT id, type, time_created, time_updated, data FROM session_message WHERE session_id = ? ORDER BY seq'
            : 'SELECT id, time_created, time_updated, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC')
          .all(item.sessionId) as unknown as OpenCodeMessageRow[]

        const partRows = db
          .prepare(modern
            ? 'SELECT message_id, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal'
            : 'SELECT message_id, data FROM part WHERE session_id = ? ORDER BY time_created ASC, id ASC')
          .all(item.sessionId) as unknown as OpenCodePartRow[]

        const partsByMessageId = new Map<string, Array<Record<string, unknown>>>()
        for (const partRow of partRows) {
          const parsedPart = parseJsonRecord(partRow.data)
          if (!parsedPart) {
            continue
          }
          const list = partsByMessageId.get(partRow.message_id) ?? []
          list.push(parsedPart)
          partsByMessageId.set(partRow.message_id, list)
        }

        const events: RawMessageEvent[] = []
        let lastTs = toTimestampMs(sessionRow.time_created) ?? (item.createdAt > 0 ? item.createdAt : now)
        let sumInput = 0
        let sumOutput = 0
        let sumCached = 0
        let sumCost = 0
        let lastModel: string | undefined
        const tokenBuckets = new Map<string, SessionTokenSample>()

        for (const msgRow of msgRows) {
          const msgData = parseJsonRecord(msgRow.data)
          if (!msgData) {
            continue
          }

          const msgTime =
            msgData.time && typeof msgData.time === 'object'
              ? (msgData.time as Record<string, unknown>)
              : null

          const created = toTimestampMs(msgRow.time_created) ?? toTimestampMs(msgTime?.created)
          const msgCreatedTs = created ?? lastTs + 1
          const updated = toTimestampMs(msgRow.time_updated) ?? toTimestampMs(msgTime?.completed)
          const msgUpdatedTs = updated ?? msgCreatedTs
          lastTs = Math.max(lastTs, msgUpdatedTs, msgCreatedTs)

          const role = msgRow.type ?? msgData.role
          const parts = partsByMessageId.get(msgRow.id) ?? (modern && Array.isArray(msgData.content)
            ? msgData.content.filter(p => p && typeof p === 'object') : [])

          if (role === 'user') {
            const textParts: string[] = modern && typeof msgData.text === 'string' ? [msgData.text] : []
            for (const partData of parts) {
              if (partData.type === 'text' && typeof partData.text === 'string' && partData.text.trim()) {
                textParts.push(partData.text.trim())
              }
            }
            events.push({
              kind: 'user',
              timestamp: msgCreatedTs,
              text: textParts.join('\n').trim()
            })
            continue
          }

          if (role === 'assistant') {
            const nestedModel =
              msgData.model && typeof msgData.model === 'object'
                ? (msgData.model as Record<string, unknown>).modelID
                : msgData.model
            const msgModel = normalizeModelName(msgData.modelID ?? nestedModel)
            if (msgModel) lastModel = msgModel
            const tokObj =
              msgData.tokens && typeof msgData.tokens === 'object'
                ? (msgData.tokens as Record<string, unknown>)
                : null
            const msgCost =
              typeof msgData.cost === 'number' && Number.isFinite(msgData.cost) && msgData.cost > 0
                ? msgData.cost
                : 0
            if (msgCost > 0) {
              sumCost += msgCost
            }
            if (tokObj) {
              const cacheObj =
                tokObj.cache && typeof tokObj.cache === 'object'
                  ? (tokObj.cache as Record<string, unknown>)
                  : null
              const rawIn = typeof tokObj.input === 'number' ? tokObj.input : 0
              const cacheRead = typeof cacheObj?.read === 'number' ? cacheObj.read : 0
              const cacheWrite = typeof cacheObj?.write === 'number' ? cacheObj.write : 0
              const rawOut =
                (typeof tokObj.output === 'number' ? tokObj.output : 0) +
                (typeof tokObj.reasoning === 'number' ? tokObj.reasoning : 0)
              const msgIn = rawIn + cacheRead + cacheWrite
              sumInput += msgIn
              sumCached += cacheRead
              sumOutput += rawOut
              appendTokenSample(
                tokenBuckets,
                updated ?? created ?? 0,
                msgIn,
                rawOut,
                cacheRead,
                undefined,
                msgModel ?? lastModel,
                msgCost > 0 ? msgCost : undefined
              )
            }
            const summary = inspectAssistantParts(parts)
            const errorInfo = extractOpenCodeError(msgData.error)
            const finish = typeof msgData.finish === 'string' ? msgData.finish.trim() : ''

            if (errorInfo) {
              if (/abort|cancel/i.test(errorInfo.name)) {
                events.push({ kind: 'cancelled', timestamp: msgUpdatedTs })
              } else {
                events.push({
                  kind: 'error',
                  timestamp: msgUpdatedTs,
                  text: errorInfo.message
                })
              }
              continue
            }

            if (summary.hasWaitingTool) {
              events.push({
                kind: 'waiting_approval',
                timestamp: msgUpdatedTs,
                text: summary.text,
                waitingPrompt: summary.waitingPrompt
              })
              continue
            }

            if (finish === 'tool-calls' || summary.hasRunningTool) {
              if (summary.text) {
                events.push({
                  kind: 'assistant',
                  timestamp: msgCreatedTs,
                  text: summary.text
                })
              }
              events.push({ kind: 'tool_call', timestamp: msgUpdatedTs })
              continue
            }

            if (finish === 'stop' || finish.length > 0) {
              events.push({
                kind: 'assistant',
                timestamp: msgUpdatedTs,
                text: summary.text
              })
              continue
            }

            // No finish and no error -> assistant response is currently in progress
            if (summary.text) {
              events.push({
                kind: 'assistant',
                timestamp: msgCreatedTs,
                text: summary.text
              })
            }
            events.push({ kind: 'thinking', timestamp: msgUpdatedTs })
          }
        }

        const analyzed = analyzeSessionTurns(events, {
          now,
          isRunningHint: (sessionRow.time_busy ?? 0) > (sessionRow.time_idle ?? 0),
          terminalStatusHint: sessionRow.idle_outcome === 'failed' ? 'error'
            : sessionRow.idle_outcome === 'interrupted' ? 'cancelled' : undefined
        })

        // The cached index may still say "archived" after a native restore.
        const isArchived = sessionRow.time_archived != null
        const archivedAtMs = toTimestampMs(sessionRow.time_archived)
        const lastMessageTs = analyzed.lastMessageTs || item.updatedAt
        const archivedEndedAt = archivedAtMs ?? analyzed.endedAt ?? (lastMessageTs || null)

        const tokenUsage: SessionTokenUsage | undefined =
          sumInput > 0 || sumOutput > 0
            ? buildTokenUsage('opencode', sumInput, sumOutput, sumCached, {
                explicitCostUsd: sumCost > 0 ? sumCost : undefined,
                isEstimated: false,
                model: lastModel
              })
            : undefined

        const tokenSamples = finalizeTokenSamples(tokenBuckets)

        return {
          tool: 'opencode',
          sessionId: item.sessionId,
          title: firstNonEmpty(sessionRow.title, item.title, item.sessionId),
          status: isArchived ? 'completed' : analyzed.status,
          archived: isArchived || undefined,
          startedAt: analyzed.startedAt,
          endedAt: isArchived ? archivedEndedAt : analyzed.endedAt,
          lastMessageTs,
          turns: analyzed.turns,
          cwd: firstNonEmpty(sessionRow.directory) || undefined,
          ...(tokenUsage ? { tokenUsage } : {}),
          ...(tokenSamples ? { tokenSamples } : {})
        }
      } catch {
        return null
      } finally {
        try {
          db?.close()
        } catch {
          // ignore close error
        }
      }
    },

    getWatchTarget(): string | null {
      return dbPath
    }
  }
}
