import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { SessionIndexItem, SessionRuntimeState, SessionTokenSample, SessionTokenUsage } from '../../shared/types'
import { appendTokenSample, buildTokenUsage, finalizeTokenSamples, normalizeModelName } from '../services/token-pricing'
import { analyzeSessionTurns, type RawMessageEvent } from '../services/turn-analyzer'
import { BoundedLruCache, streamJsonlFromOffset } from './jsonl-stream-reader'
import type { AgentAdapter, ListSessionsOptions, ListSessionsResult } from './types'
import { extractQuestionsPrompt, isAskQuestionToolName, toTimestampMs } from './utils'

export const ANTIGRAVITY_SESSION_LIMIT = 200
const FALLBACK_TITLE_MAX_LEN = 120
// Antigravity's stream idle timeout is 5m0s plus retry backoff; keep transient `(attempt N)` errors
// in `answering` long enough for a single long-thinking retry stream to finish or log the next attempt.
const TRANSIENT_RETRY_WINDOW_MS = 6 * 60_000
// Active streaming updates `conversations/<sessionId>.db` / `.db-wal` before `transcript.jsonl` appends.
const CONVERSATION_DB_LIVENESS_MS = 60_000

interface ParsedPbtxt {
  title?: string
  lastUserViewTimeMs?: number
  archived?: boolean
  archivedAtMs?: number
}

function unescapePbtxtString(raw: string): string {
  return raw.replace(/\\(["\\ntr])/g, (_match, ch: string) => {
    switch (ch) {
      case '"':
        return '"'
      case '\\':
        return '\\'
      case 'n':
        return '\n'
      case 't':
        return '\t'
      case 'r':
        return '\r'
      default:
        return ch
    }
  })
}

function parsePbtxtAnnotation(content: string): ParsedPbtxt {
  const result: ParsedPbtxt = {}

  const titleMatch = content.match(/\btitle\s*:\s*"((?:\\.|[^"\\])*)"/)
  if (titleMatch) {
    const title = unescapePbtxtString(titleMatch[1]).trim()
    if (title.length > 0) {
      result.title = title
    }
  }

  const timeMatch = content.match(
    /\blast_user_view_time\s*:\s*\{[^}]*\bseconds\s*:\s*(\d+)(?:[^}]*\bnanos\s*:\s*(\d+))?[^}]*\}/
  )
  if (timeMatch) {
    const seconds = Number(timeMatch[1])
    const nanos = timeMatch[2] ? Number(timeMatch[2]) : 0
    if (Number.isFinite(seconds)) {
      result.lastUserViewTimeMs = seconds * 1000 + Math.floor(nanos / 1e6)
    }
  }

  if (/\barchived\s*:\s*true\b/i.test(content)) {
    result.archived = true
  }

  const archivedTimeMatch = content.match(
    /\barchival_status_timestamp\s*:\s*\{[^}]*\bseconds\s*:\s*(\d+)(?:[^}]*\bnanos\s*:\s*(\d+))?[^}]*\}/
  )
  if (archivedTimeMatch) {
    const seconds = Number(archivedTimeMatch[1])
    const nanos = archivedTimeMatch[2] ? Number(archivedTimeMatch[2]) : 0
    if (Number.isFinite(seconds)) {
      result.archivedAtMs = seconds * 1000 + Math.floor(nanos / 1e6)
    }
  }

  return result
}

function extractEntryText(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim()
  }
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      const text = extractEntryText(item)
      if (text) {
        parts.push(text)
      }
    }
    return parts.join('\n').trim()
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    if (typeof rec.text === 'string' && rec.text.trim()) {
      return rec.text.trim()
    }
    if (typeof rec.content === 'string' && rec.content.trim()) {
      return rec.content.trim()
    }
  }
  return ''
}

function findAskQuestionToolCall(toolCalls: unknown[]): Record<string, unknown> | null {
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') {
      continue
    }
    const rec = tc as Record<string, unknown>
    const fnObj =
      rec.function && typeof rec.function === 'object'
        ? (rec.function as Record<string, unknown>)
        : null
    const name =
      typeof rec.name === 'string'
        ? rec.name
        : typeof fnObj?.name === 'string'
          ? fnObj.name
          : ''
    if (isAskQuestionToolName(name)) {
      return rec
    }
  }
  return null
}

function stripAntigravityUserWrappers(raw: string): string {
  return raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '')
    .replace(/<\/?USER_REQUEST>/g, '')
    .trim()
}

function extractFirstUserMessage(transcriptPath: string): {
  title?: string
  firstTimestamp?: number
} {
  try {
    let raw: string
    const st = statSync(transcriptPath)
    if (st.size > 65_536) {
      const fd = openSync(transcriptPath, 'r')
      try {
        const buf = Buffer.allocUnsafe(65_536)
        const bytesRead = readSync(fd, buf, 0, buf.length, 0)
        raw = buf.toString('utf8', 0, bytesRead)
      } finally {
        closeSync(fd)
      }
    } else {
      raw = readFileSync(transcriptPath, 'utf8')
    }
    const lines = raw.split(/\r?\n/)
    let firstTimestamp: number | undefined
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) {
        continue
      }
      try {
        const entry = JSON.parse(trimmed) as Record<string, unknown>
        const ts = toTimestampMs(entry.created_at)
        if (firstTimestamp === undefined && ts !== null) {
          firstTimestamp = ts
        }
        const type = typeof entry.type === 'string' ? entry.type : ''
        const source = typeof entry.source === 'string' ? entry.source : ''
        if (type === 'USER_INPUT' || source === 'USER') {
          const cleaned = stripAntigravityUserWrappers(extractEntryText(entry.content))
          const firstLine = cleaned
            .split(/\r?\n/)
            .map((part) => part.replace(/\s+/g, ' ').trim())
            .find(Boolean)
          if (firstLine) {
            const title =
              firstLine.length <= FALLBACK_TITLE_MAX_LEN
                ? firstLine
                : `${firstLine.slice(0, FALLBACK_TITLE_MAX_LEN - 1)}…`
            return { title, firstTimestamp }
          }
        }
      } catch {
        // skip corrupted/truncated lines
      }
    }
    return { firstTimestamp }
  } catch {
    return {}
  }
}

interface PendingToolCallMeta {
  name: string
  command: string
  isDaemon: boolean
}

const LIKELY_LOCAL_SERVER_CMD_REGEX =
  /\b(?:vite|next\s+dev|nuxt\s+dev|astro\s+dev|webpack\s+serve|uvicorn|gunicorn|flask\s+run|manage\.py\s+runserver|http\.server|nodemon|tsx\s+watch|ngrok|cloudflared|storybook|live-server|electron-vite\s+dev)\b|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start:dev|serve|preview)\b/i

function unwrapQuotedArg(val: unknown): string {
  if (typeof val !== 'string') return ''
  const trimmed = val.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed === 'string') return parsed
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function isTruthyDaemonFlag(val: unknown): boolean {
  if (val === true) return true
  if (typeof val === 'string') {
    const cleaned = unwrapQuotedArg(val).toLowerCase()
    return cleaned === 'true' || cleaned === '1'
  }
  return false
}

function extractAsyncToolCallMetas(toolCalls: unknown[]): PendingToolCallMeta[] {
  const metas: PendingToolCallMeta[] = []
  for (const tc of toolCalls) {
    if (!tc || typeof tc !== 'object') continue
    const rec = tc as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name : ''
    if (name !== 'run_command' && name !== 'schedule') continue
    const args = rec.args && typeof rec.args === 'object' ? (rec.args as Record<string, unknown>) : {}
    const command = unwrapQuotedArg(args.CommandLine)
    const explicitDaemon = isTruthyDaemonFlag(args.IsDaemon)
    const hasNotifTimeout =
      args.NotificationTimeoutSeconds !== undefined &&
      args.NotificationTimeoutSeconds !== null &&
      String(args.NotificationTimeoutSeconds).trim() !== ''
    const likelyServer =
      name === 'run_command' &&
      !hasNotifTimeout &&
      command.length > 0 &&
      LIKELY_LOCAL_SERVER_CMD_REGEX.test(command)
    metas.push({
      name,
      command,
      isDaemon: explicitDaemon || likelyServer
    })
  }
  return metas
}

function isBackgroundTaskDaemon(genericText: string, recentAsyncCalls: PendingToolCallMeta[]): boolean {
  if (recentAsyncCalls.length === 0) return false
  const descMatch = genericText.match(/Task Description:\s*([^\n]+)/)
  const desc = descMatch?.[1]?.trim() ?? ''
  if (desc) {
    const matched = recentAsyncCalls.find(
      (call) =>
        call.command &&
        (call.command.startsWith(desc.slice(0, 60)) || desc.startsWith(call.command.slice(0, 60)))
    )
    if (matched) return matched.isDaemon
  }
  return recentAsyncCalls.every((call) => call.isDaemon)
}

function createAntigravityFamilyAdapter(
  tool: 'antigravity' | 'agy',
  defaultRootDir: string,
  defaultSessionMode: 'chat' | 'cli',
  baseDir?: string | string[]
): AgentAdapter {
  const rootDirs = Array.isArray(baseDir)
    ? baseDir
    : baseDir
      ? [baseDir]
      : [defaultRootDir]
  const transcriptCache = new BoundedLruCache<
    string,
    {
      mtimeMs: number
      size: number
      events: RawMessageEvent[]
      hasTruncatedTrailingLine: boolean
      lastEntryRunning: boolean
      pendingAsyncCount: number
      lastSignificantEntry: {
        type: string
        status: string
        timestamp: number
        errorText: string
      } | null
      tokenUsage?: SessionTokenUsage
      tokenSamples?: SessionTokenSample[]
    }
  >(64)

  function getTranscriptPathInRoot(rootDir: string, sessionId: string): string {
    return join(rootDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl')
  }

  function getTranscriptPath(sessionId: string): string {
    for (const dir of rootDirs) {
      const candidate = getTranscriptPathInRoot(dir, sessionId)
      if (existsSync(candidate)) {
        return candidate
      }
    }
    return getTranscriptPathInRoot(rootDirs[0] ?? defaultRootDir, sessionId)
  }

  function getLiveConversationDbMtimeMs(sessionId: string): number {
    let latest = 0
    for (const dir of rootDirs) {
      for (const suffix of ['.db', '.db-wal']) {
        const candidate = join(dir, 'conversations', `${sessionId}${suffix}`)
        if (!existsSync(candidate)) continue
        try {
          const st = statSync(candidate)
          if (suffix === '.db-wal' && st.size === 0) continue
          if (st.mtimeMs > latest) latest = st.mtimeMs
        } catch {
          // ignore transient stat errors
        }
      }
    }
    return latest
  }

  return {
    tool,

    async listSessions(opts?: ListSessionsOptions): Promise<ListSessionsResult> {
      const existingRoots = rootDirs.filter(
        (dir) => existsSync(join(dir, 'brain')) || existsSync(join(dir, 'annotations'))
      )
      if (existingRoots.length === 0) {
        return { items: [], warning: 'missing' }
      }

      try {
        const itemsById = new Map<string, SessionIndexItem>()
        for (const rootDir of existingRoots) {
          const annotationsDir = join(rootDir, 'annotations')
          const brainDir = join(rootDir, 'brain')
          const hasBrain = existsSync(brainDir)
          const hasAnnotations = existsSync(annotationsDir)
          const sessionIds = new Set<string>()

          if (hasBrain) {
            for (const entry of readdirSync(brainDir, { withFileTypes: true })) {
              if (!entry.isDirectory()) {
                continue
              }
              if (existsSync(getTranscriptPathInRoot(rootDir, entry.name))) {
                sessionIds.add(entry.name)
              }
            }
          }

          if (hasAnnotations) {
            for (const entry of readdirSync(annotationsDir, { withFileTypes: true })) {
              if (entry.isFile() && entry.name.endsWith('.pbtxt')) {
                const id = entry.name.slice(0, -'.pbtxt'.length)
                if (id) {
                  sessionIds.add(id)
                }
              }
            }
          }

          for (const sessionId of sessionIds) {
            const pbtxtPath = join(annotationsDir, `${sessionId}.pbtxt`)
            const transcriptPath = getTranscriptPathInRoot(rootDir, sessionId)
            const hasTranscript = existsSync(transcriptPath)
            const hasPbtxt = existsSync(pbtxtPath)

            let parsedPbtxt: ParsedPbtxt = {}
            let pbtxtMtimeMs = 0
            if (hasPbtxt) {
              try {
                pbtxtMtimeMs = statSync(pbtxtPath).mtimeMs
                parsedPbtxt = parsePbtxtAnnotation(readFileSync(pbtxtPath, 'utf8'))
              } catch {
                // ignore malformed pbtxt
              }
            }

            let transcriptMtimeMs = 0
            let transcriptBirthtimeMs = 0
            if (hasTranscript) {
              try {
                const stat = statSync(transcriptPath)
                transcriptMtimeMs = stat.mtimeMs
                transcriptBirthtimeMs = stat.birthtimeMs || stat.mtimeMs
              } catch {
                // ignore stat failure
              }
            }

            const updatedAt = Math.max(
              parsedPbtxt.lastUserViewTimeMs ?? 0,
              transcriptMtimeMs,
              pbtxtMtimeMs
            )

            if (opts?.sinceMs !== undefined && updatedAt < opts.sinceMs) {
              continue
            }

            let title = parsedPbtxt.title
            let createdAt = transcriptBirthtimeMs
            if (!title && hasTranscript) {
              const extracted = extractFirstUserMessage(transcriptPath)
              title = extracted.title
              if (extracted.firstTimestamp !== undefined) {
                createdAt = extracted.firstTimestamp
              }
            }
            if (!createdAt) {
              createdAt = updatedAt
            }

            const candidate: SessionIndexItem = {
              tool,
              sessionId,
              title: title || sessionId,
              rolloutPath: hasTranscript ? transcriptPath : undefined,
              sessionMode: defaultSessionMode,
              archived: Boolean(parsedPbtxt.archived),
              archivedAt: parsedPbtxt.archivedAtMs,
              createdAt,
              updatedAt
            }
            const existing = itemsById.get(sessionId)
            if (!existing) {
              itemsById.set(sessionId, candidate)
            } else {
              const preferCandidate =
                (!existing.rolloutPath && Boolean(candidate.rolloutPath)) ||
                (Boolean(existing.rolloutPath) === Boolean(candidate.rolloutPath) &&
                  candidate.updatedAt > existing.updatedAt)
              itemsById.set(sessionId, {
                ...(preferCandidate ? candidate : existing),
                title:
                  (preferCandidate ? candidate.title : existing.title) !== sessionId
                    ? preferCandidate
                      ? candidate.title
                      : existing.title
                    : preferCandidate
                      ? existing.title
                      : candidate.title,
                rolloutPath: preferCandidate
                  ? candidate.rolloutPath ?? existing.rolloutPath
                  : existing.rolloutPath ?? candidate.rolloutPath,
                archived: Boolean(existing.archived || candidate.archived),
                archivedAt: candidate.archivedAt ?? existing.archivedAt,
                createdAt: Math.min(existing.createdAt || candidate.createdAt, candidate.createdAt || existing.createdAt),
                updatedAt: Math.max(existing.updatedAt, candidate.updatedAt)
              })
            }
          }
        }

        const items = Array.from(itemsById.values())
        items.sort((a, b) => b.updatedAt - a.updatedAt)
        const limit = opts?.limit ?? ANTIGRAVITY_SESSION_LIMIT
        return { items: items.slice(0, limit) }
      } catch {
        return { items: [], warning: 'unreadable' }
      }
    },

    async loadSessionState(
      item: SessionIndexItem,
      now: number = Date.now()
    ): Promise<SessionRuntimeState | null> {
      const transcriptPath = item.rolloutPath ?? getTranscriptPath(item.sessionId)
      if (!existsSync(transcriptPath)) {
        return null
      }

      try {
        const stat = statSync(transcriptPath)
        const cached = transcriptCache.get(transcriptPath)

        let baseEvents: RawMessageEvent[]
        let hasTruncatedTrailingLine = false
        let lastEntryRunning = false
        let pendingAsyncCount = 0
        let lastSignificantEntry: {
          type: string
          status: string
          timestamp: number
          errorText: string
        } | null = null
        let tokenUsage: SessionTokenUsage | undefined
        let tokenSamples: SessionTokenSample[] | undefined

        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          baseEvents = cached.events
          hasTruncatedTrailingLine = cached.hasTruncatedTrailingLine
          lastEntryRunning = cached.lastEntryRunning
          pendingAsyncCount = cached.pendingAsyncCount
          lastSignificantEntry = cached.lastSignificantEntry
          tokenUsage = cached.tokenUsage
          tokenSamples = cached.tokenSamples
        } else {
          const parsedEvents: RawMessageEvent[] = []
          const pendingAsyncIds = new Set<string>()
          const knownSubagentIds = new Set<string>()
          let recentAsyncCalls: PendingToolCallMeta[] = []
          let sumInput = 0
          let sumOutput = 0
          let sumCached = 0
          let lastModel: string | undefined
          const tokenBuckets = new Map<string, SessionTokenSample>()

          await streamJsonlFromOffset(transcriptPath, 0, (line, isTrailing) => {
            let entry: Record<string, unknown>
            try {
              entry = JSON.parse(line) as Record<string, unknown>
            } catch {
              if (isTrailing) {
                hasTruncatedTrailingLine = true
              }
              return
            }

            const timestamp = toTimestampMs(entry.created_at)
            if (timestamp === null) {
              return
            }

            const type = typeof entry.type === 'string' ? entry.type : ''
            const source = typeof entry.source === 'string' ? entry.source : ''
            const status = typeof entry.status === 'string' ? entry.status : ''

            if (type === 'ERROR_MESSAGE') {
              lastEntryRunning = false
              const errorText =
                (typeof entry.error === 'string' && entry.error.trim()) ||
                extractEntryText(entry.content) ||
                ''
              lastSignificantEntry = { type, status, timestamp, errorText }
              return
            }

            if (type === 'SYSTEM_MESSAGE' || source === 'SYSTEM') {
              const sysText = extractEntryText(entry.content)
              if (
                /All your (?:subagents and )?background tasks have been stopped/i.test(sysText)
              ) {
                pendingAsyncIds.clear()
              } else {
                for (const match of sysText.matchAll(/\bsender=([^\s\]]+)/g)) {
                  pendingAsyncIds.delete(match[1])
                }
              }
              return
            }

            lastEntryRunning = status === 'RUNNING' || status === 'IN_PROGRESS'
            const entryErrorText =
              status === 'ERROR'
                ? (typeof entry.error === 'string' && entry.error.trim()) || ''
                : ''
            lastSignificantEntry = { type, status, timestamp, errorText: entryErrorText }

            if (type === 'USER_INPUT' || source === 'USER') {
              pendingAsyncIds.clear()
              recentAsyncCalls = []
              const cleanedUserText = stripAntigravityUserWrappers(extractEntryText(entry.content))
              parsedEvents.push({
                kind: 'user',
                timestamp,
                text: cleanedUserText
              })
              return
            }

            if (type === 'PLANNER_RESPONSE') {
              const entryModel = normalizeModelName(entry.model)
              if (entryModel) lastModel = entryModel
              const rawIn = typeof entry.input_tokens === 'number' ? entry.input_tokens : 0
              const rawOut = typeof entry.output_tokens === 'number' ? entry.output_tokens : 0
              const cacheRead = typeof entry.cache_read_tokens === 'number' ? entry.cache_read_tokens : 0
              if (rawIn > 0 || rawOut > 0 || cacheRead > 0) {
                // Antigravity logs uncached input_tokens and cache_read_tokens separately.
                const totalIn = rawIn + cacheRead
                sumInput += totalIn
                sumOutput += rawOut
                sumCached += cacheRead
                appendTokenSample(tokenBuckets, timestamp, totalIn, rawOut, cacheRead, undefined, entryModel ?? lastModel)
              }
              const responseText =
                extractEntryText(entry.content) || extractEntryText(entry.response)
              const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : []
              recentAsyncCalls = extractAsyncToolCallMetas(toolCalls)
              const askCall = findAskQuestionToolCall(toolCalls)

              if (askCall) {
                const args =
                  askCall.args && typeof askCall.args === 'object'
                    ? (askCall.args as Record<string, unknown>)
                    : null
                const askText =
                  responseText || extractQuestionsPrompt(args) || extractEntryText(args?.questions)
                parsedEvents.push({
                  kind: 'waiting_approval',
                  timestamp,
                  text: askText
                })
                return
              }

              if (toolCalls.length > 0) {
                if (responseText) {
                  parsedEvents.push({
                    kind: 'assistant',
                    timestamp,
                    text: responseText
                  })
                }
                parsedEvents.push({ kind: 'tool_call', timestamp })
                return
              }

              if (lastEntryRunning) {
                parsedEvents.push({ kind: 'thinking', timestamp })
                return
              }

              if (responseText) {
                parsedEvents.push({
                  kind: 'assistant',
                  timestamp,
                  text: responseText
                })
                return
              }

              if (extractEntryText(entry.thinking)) {
                parsedEvents.push({ kind: 'thinking', timestamp })
              }
              return
            }

            if (type === 'GENERIC') {
              const genericText = extractEntryText(entry.content)
              const subagentCreated = genericText.match(
                /^(?:Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?)?Created the following subagent:\s*\{[\s\S]*?"conversationId"\s*:\s*"([^"]+)"/
              )
              if (subagentCreated?.[1]) {
                knownSubagentIds.add(subagentCreated[1])
                pendingAsyncIds.add(subagentCreated[1])
              }
              const subagentMessaged = genericText.match(
                /^(?:Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?)?Message sent to "([^"]+)"/
              )
              if (subagentMessaged?.[1] && knownSubagentIds.has(subagentMessaged[1])) {
                pendingAsyncIds.add(subagentMessaged[1])
              }
              const bgTaskStarted = genericText.match(
                /^(?:Created At:[^\n]*\n(?:Completed At:[^\n]*\n)?)?Tool is running as a background task with task id:\s*([^\s]+)/
              )
              if (bgTaskStarted?.[1] && !isBackgroundTaskDaemon(genericText, recentAsyncCalls)) {
                pendingAsyncIds.add(bgTaskStarted[1])
              }
              for (const match of genericText.matchAll(
                /Task\s+"([^"]+)"\s+(?:cancelled|canceled|killed|is not running)/gi
              )) {
                pendingAsyncIds.delete(match[1])
              }
              parsedEvents.push({
                kind: lastEntryRunning ? 'tool_call' : 'tool_result',
                timestamp
              })
              return
            }

            if (type === 'TOOL_RESULT' || type === 'TOOL_OUTPUT' || source === 'TOOL') {
              parsedEvents.push({ kind: 'tool_result', timestamp })
            }
          })

          if (sumInput > 0 || sumOutput > 0) {
            tokenUsage = buildTokenUsage(tool, sumInput, sumOutput, sumCached, {
              isEstimated: false,
              model: lastModel
            })
            tokenSamples = finalizeTokenSamples(tokenBuckets)
          }

          baseEvents = parsedEvents
          pendingAsyncCount = pendingAsyncIds.size
          transcriptCache.set(transcriptPath, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            events: baseEvents,
            hasTruncatedTrailingLine,
            lastEntryRunning,
            pendingAsyncCount,
            lastSignificantEntry,
            tokenUsage,
            tokenSamples
          })
        }

        const events = [...baseEvents]
        let isTransientRetry = false
        if (lastSignificantEntry) {
          if (lastSignificantEntry.status === 'CANCELED') {
            events.push({
              kind: 'cancelled',
              timestamp: lastSignificantEntry.timestamp
            })
          } else if (
            lastSignificantEntry.type === 'ERROR_MESSAGE' ||
            lastSignificantEntry.status === 'ERROR'
          ) {
            const isRetryAttempt = /\(attempt\s+\d+\)/i.test(lastSignificantEntry.errorText)
            const ageMs = now - lastSignificantEntry.timestamp
            const liveConvMtimeMs = isRetryAttempt ? getLiveConversationDbMtimeMs(item.sessionId) : 0
            const hasRecentConvDbActivity =
              liveConvMtimeMs > lastSignificantEntry.timestamp &&
              now - liveConvMtimeMs >= 0 &&
              now - liveConvMtimeMs <= CONVERSATION_DB_LIVENESS_MS
            if (
              isRetryAttempt &&
              ((ageMs >= 0 && ageMs <= TRANSIENT_RETRY_WINDOW_MS) || hasRecentConvDbActivity)
            ) {
              // Antigravity logs transient API retries (`attempt 1`, `attempt 2`, ...) before continuing.
              isTransientRetry = true
              events.push({
                kind: 'thinking',
                timestamp: lastSignificantEntry.timestamp
              })
            } else {
              events.push({
                kind: 'error',
                timestamp: lastSignificantEntry.timestamp,
                text: lastSignificantEntry.errorText
              })
            }
          }
        }

        // Guard against orphaned pendingAsyncIds when a completed PLANNER_RESPONSE was already
        // written and the transcript has been completely idle for > 30 minutes.
        const hasPendingAsync =
          pendingAsyncCount > 0 &&
          !(
            lastSignificantEntry?.type === 'PLANNER_RESPONSE' &&
            lastSignificantEntry.status === 'DONE' &&
            now - stat.mtimeMs > 30 * 60_000
          )

        const analyzed = analyzeSessionTurns(events, {
          now,
          isRunningHint:
            hasTruncatedTrailingLine ||
            lastEntryRunning ||
            hasPendingAsync ||
            isTransientRetry,
          fileMtimeMs: stat.mtimeMs
        })

        let hasLivePbtxt = false
        let liveArchived = false
        let archivedAtMs: number | undefined
        for (const rootDir of rootDirs) {
          const pbtxtPath = join(rootDir, 'annotations', `${item.sessionId}.pbtxt`)
          if (existsSync(pbtxtPath)) {
            try {
              const livePbtxt = parsePbtxtAnnotation(readFileSync(pbtxtPath, 'utf8'))
              hasLivePbtxt = true
              if (livePbtxt.archived) {
                liveArchived = true
                if (livePbtxt.archivedAtMs !== undefined) {
                  archivedAtMs = livePbtxt.archivedAtMs
                }
              }
            } catch {
              // keep item.archived fallback
            }
          }
        }
        const isArchived = hasLivePbtxt ? liveArchived : Boolean(item.archived)

        const lastMessageTs = analyzed.lastMessageTs || item.updatedAt
        const archivedEndedAt = archivedAtMs ?? analyzed.endedAt ?? (lastMessageTs || null)
        return {
          tool,
          sessionId: item.sessionId,
          title: item.title,
          status: isArchived ? 'completed' : analyzed.status,
          archived: isArchived || undefined,
          startedAt: analyzed.startedAt,
          endedAt: isArchived ? archivedEndedAt : analyzed.endedAt,
          lastMessageTs,
          turns: analyzed.turns,
          cwd: item.cwd,
          ...(tokenUsage ? { tokenUsage } : {}),
          ...(tokenSamples ? { tokenSamples } : {})
        }
      } catch {
        return null
      }
    },

    getWatchTarget(item: SessionIndexItem): string | null {
      return item.rolloutPath ?? getTranscriptPath(item.sessionId)
    }
  }
}

/** Desktop-only AGY Client adapter (`~/.gemini/antigravity`). */
export function createAntigravityAdapter(baseDir?: string | string[]): AgentAdapter {
  return createAntigravityFamilyAdapter(
    'antigravity',
    join(homedir(), '.gemini', 'antigravity'),
    'chat',
    baseDir
  )
}

/** CLI-only AGY CLI adapter (`~/.gemini/antigravity-cli`). */
export function createAgyAdapter(baseDir?: string | string[]): AgentAdapter {
  return createAntigravityFamilyAdapter(
    'agy',
    join(homedir(), '.gemini', 'antigravity-cli'),
    'cli',
    baseDir
  )
}
