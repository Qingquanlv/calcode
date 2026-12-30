import { existsSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { SessionIndexItem, SessionRuntimeState, SessionTokenSample, SessionTokenUsage } from '../../shared/types'
import { appendTokenSample, buildTokenUsage, finalizeTokenSamples, normalizeModelName } from '../services/token-pricing'
import { analyzeSessionTurns, type RawMessageEvent } from '../services/turn-analyzer'
import { BoundedLruCache, streamJsonlFromOffset } from './jsonl-stream-reader'
import type { AgentAdapter, ListSessionsOptions, ListSessionsResult } from './types'
import {
  extractQuestionsPrompt,
  firstNonEmpty,
  isAskQuestionToolName,
  toTimestampMs,
  truncateTitle
} from './utils'

const DEFAULT_LIMIT = 200
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface ClaudeCandidateFile {
  path: string
  fallbackSessionId: string
  mtimeMs: number
  size: number
  birthtimeMs: number
}

interface ParsedClaudeMetadata {
  sessionId: string
  title: string
  cwd?: string
  sessionMode?: 'chat' | 'cli'
  createdAt: number
}

function extractClaudeUserContent(content: unknown): {
  text: string
  hasToolResult: boolean
} {
  if (typeof content === 'string') {
    return { text: content.trim(), hasToolResult: false }
  }
  if (!Array.isArray(content)) {
    return { text: '', hasToolResult: false }
  }

  const textParts: string[] = []
  let hasToolResult = false

  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim()) {
        textParts.push(block.trim())
      }
      continue
    }
    if (!block || typeof block !== 'object') {
      continue
    }
    const rec = block as Record<string, unknown>
    const blockType = typeof rec.type === 'string' ? rec.type : ''
    if (blockType === 'tool_result') {
      hasToolResult = true
    } else if ((blockType === 'text' || blockType === '') && typeof rec.text === 'string') {
      if (rec.text.trim()) {
        textParts.push(rec.text.trim())
      }
    }
  }

  return {
    text: textParts.join('\n').trim(),
    hasToolResult
  }
}

async function extractClaudeMetadata(file: ClaudeCandidateFile): Promise<ParsedClaudeMetadata> {
  let sessionId = ''
  let cwd = ''
  let sessionMode: 'chat' | 'cli' | undefined
  let customTitle = ''
  let summary = ''
  let firstUserTitle = ''
  let earliestTs: number | null = null

  try {
    await streamJsonlFromOffset(file.path, 0, (line) => {
      let entry: Record<string, unknown>
      try {
        entry = JSON.parse(line) as Record<string, unknown>
        if (!entry || typeof entry !== 'object') return
      } catch {
        return
      }

      if (typeof entry.sessionId === 'string' && entry.sessionId.trim()) {
        sessionId = entry.sessionId.trim()
      }
      if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
        cwd = entry.cwd.trim()
      }
      if (typeof entry.entrypoint === 'string' && entry.entrypoint.trim()) {
        const ep = entry.entrypoint.trim().toLowerCase()
        if (ep === 'cli' || ep.endsWith('-cli') || ep.startsWith('cli-')) {
          sessionMode = 'cli'
        } else if (ep.includes('desktop')) {
          sessionMode = 'chat'
        }
      }

      const ts = toTimestampMs(entry.timestamp) ?? toTimestampMs(entry.createdAt)
      if (ts !== null && (earliestTs === null || ts < earliestTs)) {
        earliestTs = ts
      }

      if (typeof entry.customTitle === 'string' && entry.customTitle.trim()) {
        customTitle = entry.customTitle.trim()
      }
      if (typeof entry.summary === 'string' && entry.summary.trim()) {
        summary = entry.summary.trim()
      }

      if (!firstUserTitle && entry.type === 'user' && entry.isMeta !== true) {
        const message =
          entry.message && typeof entry.message === 'object'
            ? (entry.message as Record<string, unknown>)
            : null
        const extracted = extractClaudeUserContent(message?.content ?? entry.content)
        if (extracted.text) {
          const truncated = truncateTitle(extracted.text)
          if (truncated) {
            firstUserTitle = truncated
          }
        }
      }
    })
  } catch {
    // Fallback to stat-derived defaults if reading fails
  }

  // Claude Code persists real sessions as `<cliSessionId>.jsonl`. Retargeted desktop forks
  // copy the parent transcript verbatim, so early (or all) lines still carry the parent's
  // `sessionId`; prefer the canonical UUID filename to avoid colliding onto the parent session.
  const resolvedId = UUID_RE.test(file.fallbackSessionId)
    ? file.fallbackSessionId
    : sessionId || file.fallbackSessionId
  return {
    sessionId: resolvedId,
    title: firstNonEmpty(customTitle, summary, firstUserTitle, resolvedId),
    cwd: cwd || undefined,
    sessionMode,
    createdAt: earliestTs ?? file.birthtimeMs
  }
}

function inspectClaudeAssistantContent(content: unknown): {
  text: string
  hasThinking: boolean
  hasToolUse: boolean
  askPrompt: string
  hasAskTool: boolean
} {
  if (typeof content === 'string') {
    return {
      text: content.trim(),
      hasThinking: false,
      hasToolUse: false,
      askPrompt: '',
      hasAskTool: false
    }
  }
  if (!Array.isArray(content)) {
    return {
      text: '',
      hasThinking: false,
      hasToolUse: false,
      askPrompt: '',
      hasAskTool: false
    }
  }

  const textParts: string[] = []
  let hasThinking = false
  let hasToolUse = false
  let hasAskTool = false
  let askPrompt = ''

  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim()) {
        textParts.push(block.trim())
      }
      continue
    }
    if (!block || typeof block !== 'object') {
      continue
    }
    const rec = block as Record<string, unknown>
    const blockType = typeof rec.type === 'string' ? rec.type : ''

    if (blockType === 'text' || blockType === '') {
      if (typeof rec.text === 'string' && rec.text.trim()) {
        textParts.push(rec.text.trim())
      }
    } else if (blockType === 'thinking' || blockType === 'reasoning') {
      hasThinking = true
    } else if (blockType === 'tool_use') {
      const toolName = typeof rec.name === 'string' ? rec.name : ''
      if (isAskQuestionToolName(toolName)) {
        hasAskTool = true
        if (!askPrompt) {
          askPrompt = extractQuestionsPrompt(rec.input)
        }
      } else {
        hasToolUse = true
      }
    }
  }

  return {
    text: textParts.join('\n').trim(),
    hasThinking,
    hasToolUse,
    askPrompt,
    hasAskTool
  }
}

/**
 * Adapter for Claude Code CLI JSONL sessions stored under `~/.claude/projects/<project-dir>/<session-id>.jsonl`.
 */
export function resolveClaudeProjectsDir(
  baseDir?: string,
  options?: { env?: NodeJS.ProcessEnv; home?: string }
): string {
  if (baseDir) return baseDir
  const env = options?.env ?? process.env
  if (env.CLAUDE_CONFIG_DIR?.trim()) {
    return join(env.CLAUDE_CONFIG_DIR.trim(), 'projects')
  }
  return join(options?.home ?? homedir(), '.claude', 'projects')
}

export function createClaudeCodeAdapter(baseDir?: string): AgentAdapter {
  const rootDir = resolveClaudeProjectsDir(baseDir)
  // The fallback scan can run every 10 s. Retain only small index entries,
  // independent of the much smaller cache for full conversations.
  const metadataCache = new BoundedLruCache<string, { size: number; item: SessionIndexItem }>(500)
  const rolloutCache = new BoundedLruCache<
    string,
    {
      mtimeMs: number
      size: number
      events: RawMessageEvent[]
      hasTruncatedTrailingLine: boolean
      discoveredCwd?: string
      customTitle: string
      summaryTitle: string
      tokenUsage?: SessionTokenUsage
      tokenSamples?: SessionTokenSample[]
    }
  >(64)

  return {
    tool: 'claude-code',

    async listSessions(opts?: ListSessionsOptions): Promise<ListSessionsResult> {
      if (!existsSync(rootDir)) {
        return { items: [], warning: 'missing' }
      }

      try {
        const candidates: ClaudeCandidateFile[] = []
        const projectDirs = readdirSync(rootDir, { withFileTypes: true })

        for (const projEntry of projectDirs) {
          if (!projEntry.isDirectory() || projEntry.name === 'subagents') {
            continue
          }
          const projPath = join(rootDir, projEntry.name)
          let files: Dirent[]
          try {
            files = readdirSync(projPath, { withFileTypes: true })
          } catch {
            continue
          }

          for (const fileEntry of files) {
            if (!fileEntry.isFile() || !fileEntry.name.endsWith('.jsonl')) {
              continue
            }
            const filePath = join(projPath, fileEntry.name)
            try {
              const stat = statSync(filePath)
              if (opts?.sinceMs !== undefined && stat.mtimeMs < opts.sinceMs) {
                continue
              }
              candidates.push({
                path: filePath,
                fallbackSessionId: basename(fileEntry.name, '.jsonl'),
                mtimeMs: stat.mtimeMs,
                size: stat.size,
                birthtimeMs: stat.birthtimeMs || stat.mtimeMs
              })
            } catch {
              // skip unreadable files
            }
          }
        }

        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
        const limit = opts?.limit ?? DEFAULT_LIMIT
        const selected = candidates.slice(0, limit)

        const items: SessionIndexItem[] = []
        for (const file of selected) {
          const cached = metadataCache.get(file.path)
          if (cached && cached.item.updatedAt === file.mtimeMs && cached.size === file.size) {
            items.push(cached.item)
            continue
          }
          const meta = await extractClaudeMetadata(file)
          const item: SessionIndexItem = {
            tool: 'claude-code',
            sessionId: meta.sessionId,
            title: meta.title,
            cwd: meta.cwd,
            rolloutPath: file.path,
            sessionMode: meta.sessionMode,
            createdAt: meta.createdAt,
            updatedAt: file.mtimeMs
          }
          items.push(item)
          metadataCache.set(file.path, { size: file.size, item })
        }

        return { items }
      } catch {
        return { items: [], warning: 'unreadable' }
      }
    },

    async loadSessionState(
      item: SessionIndexItem,
      now: number = Date.now()
    ): Promise<SessionRuntimeState | null> {
      const rolloutPath = item.rolloutPath
      if (!rolloutPath || !existsSync(rolloutPath)) {
        return null
      }

      try {
        const stat = statSync(rolloutPath)
        const cached = rolloutCache.get(rolloutPath)

        let events: RawMessageEvent[]
        let hasTruncatedTrailingLine = false
        let discoveredCwd = item.cwd
        let customTitle = ''
        let summaryTitle = ''
        let tokenUsage: SessionTokenUsage | undefined
        let tokenSamples: SessionTokenSample[] | undefined

        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          events = cached.events
          hasTruncatedTrailingLine = cached.hasTruncatedTrailingLine
          discoveredCwd = cached.discoveredCwd
          customTitle = cached.customTitle
          summaryTitle = cached.summaryTitle
          tokenUsage = cached.tokenUsage
          tokenSamples = cached.tokenSamples
        } else {
          events = []
          let lastTs = item.createdAt > 0 ? item.createdAt : stat.mtimeMs
          let sumInput = 0
          let sumOutput = 0
          let sumCached = 0
          let lastModel: string | undefined
          const tokenBuckets = new Map<string, SessionTokenSample>()
          const seenMsgUsage = new Map<string, { inTok: number; outTok: number; cacheTok: number; timestamp: number; model?: string }>()

          await streamJsonlFromOffset(rolloutPath, 0, (line, isTrailing) => {
            let entry: Record<string, unknown>
            try {
              entry = JSON.parse(line) as Record<string, unknown>
            } catch {
              if (isTrailing) {
                hasTruncatedTrailingLine = true
              }
              return
            }

            if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
              discoveredCwd = entry.cwd.trim()
            }
            if (typeof entry.customTitle === 'string' && entry.customTitle.trim()) {
              customTitle = entry.customTitle.trim()
            }
            if (typeof entry.summary === 'string' && entry.summary.trim()) {
              summaryTitle = entry.summary.trim()
            }

            const entryType = typeof entry.type === 'string' ? entry.type : ''
            const directTs = toTimestampMs(entry.timestamp) ?? toTimestampMs(entry.createdAt)
            const resolveTs = (): number => {
              const ts = directTs ?? lastTs + 1
              lastTs = Math.max(lastTs, ts)
              return ts
            }

            if (entryType === 'user') {
              if (entry.isMeta === true) {
                return
              }
              const message =
                entry.message && typeof entry.message === 'object'
                  ? (entry.message as Record<string, unknown>)
                  : null
              const extracted = extractClaudeUserContent(message?.content ?? entry.content)
              // When Claude Code attaches a tool_result alongside synthetic reminder text inside
              // a `type: "user"` entry, classify it as tool_result rather than splitting a new human turn.
              if (extracted.hasToolResult) {
                events.push({ kind: 'tool_result', timestamp: resolveTs() })
              } else if (extracted.text) {
                events.push({ kind: 'user', timestamp: resolveTs(), text: extracted.text })
              }
              return
            }

            if (entryType === 'assistant') {
              const timestamp = resolveTs()
              const message =
                entry.message && typeof entry.message === 'object'
                  ? (entry.message as Record<string, unknown>)
                  : null
              const usage =
                message?.usage && typeof message.usage === 'object'
                  ? (message.usage as Record<string, unknown>)
                  : null
              const msgModel = normalizeModelName(message?.model)
              if (msgModel) lastModel = msgModel
              if (usage) {
                const rawIn = typeof usage.input_tokens === 'number' ? usage.input_tokens : 0
                const cacheCreate =
                  typeof usage.cache_creation_input_tokens === 'number'
                    ? usage.cache_creation_input_tokens
                    : 0
                const cacheRead =
                  typeof usage.cache_read_input_tokens === 'number'
                    ? usage.cache_read_input_tokens
                    : 0
                const outTok = typeof usage.output_tokens === 'number' ? usage.output_tokens : 0
                const totalIn = rawIn + cacheCreate + cacheRead
                const msgId = typeof message?.id === 'string' ? message.id : ''
                if (msgId) {
                  const prev = seenMsgUsage.get(msgId)
                  if (!prev || totalIn + outTok >= prev.inTok + prev.outTok) {
                    seenMsgUsage.set(msgId, { inTok: totalIn, outTok, cacheTok: cacheRead, timestamp: directTs ?? 0, model: msgModel ?? prev?.model })
                  }
                } else if (totalIn > 0 || outTok > 0) {
                  sumInput += totalIn
                  sumOutput += outTok
                  sumCached += cacheRead
                  appendTokenSample(tokenBuckets, directTs ?? 0, totalIn, outTok, cacheRead, undefined, msgModel ?? lastModel)
                }
              }
              const inspected = inspectClaudeAssistantContent(message?.content ?? entry.content)
              const stopReason =
                typeof message?.stop_reason === 'string' ? message.stop_reason.trim() : ''

              const rawError = entry.error
              if (entry.isApiErrorMessage === true || rawError) {
                const errStr =
                  typeof rawError === 'string'
                    ? rawError
                    : rawError && typeof rawError === 'object'
                      ? firstNonEmpty(
                          typeof (rawError as Record<string, unknown>).message === 'string'
                            ? ((rawError as Record<string, unknown>).message as string)
                            : undefined,
                          typeof (rawError as Record<string, unknown>).name === 'string'
                            ? ((rawError as Record<string, unknown>).name as string)
                            : undefined
                        )
                      : ''
                if (/abort|cancel/i.test(errStr)) {
                  events.push({ kind: 'cancelled', timestamp })
                } else {
                  events.push({
                    kind: 'error',
                    timestamp,
                    text: firstNonEmpty(inspected.text, errStr)
                  })
                }
                return
              }

              if (inspected.hasAskTool) {
                events.push({
                  kind: 'waiting_approval',
                  timestamp,
                  text: inspected.text || inspected.askPrompt
                })
                return
              }

              if (inspected.hasToolUse || stopReason === 'tool_use') {
                if (inspected.text) {
                  events.push({
                    kind: 'assistant',
                    timestamp,
                    text: inspected.text
                  })
                }
                events.push({ kind: 'tool_call', timestamp })
                return
              }

              if (inspected.text) {
                events.push({
                  kind: 'assistant',
                  timestamp,
                  text: inspected.text
                })
                return
              }

              if (inspected.hasThinking) {
                events.push({ kind: 'thinking', timestamp })
                return
              }

              if (stopReason === 'end_turn' || stopReason === 'stop_sequence') {
                events.push({ kind: 'assistant', timestamp, text: '' })
              }
              return
            }

            if (entryType === 'turn_aborted') {
              events.push({ kind: 'cancelled', timestamp: resolveTs() })
              return
            }

            if (entryType === 'error') {
              const errText = firstNonEmpty(
                typeof entry.message === 'string' ? entry.message : undefined,
                typeof entry.error === 'string' ? entry.error : undefined
              )
              events.push({ kind: 'error', timestamp: resolveTs(), text: errText })
              return
            }

            if (entryType === 'system') {
              const subtype = typeof entry.subtype === 'string' ? entry.subtype.toLowerCase() : ''
              if (subtype === 'turn_aborted' || subtype === 'aborted' || subtype === 'cancelled') {
                events.push({ kind: 'cancelled', timestamp: resolveTs() })
              } else if (subtype === 'api_error' || subtype === 'error') {
                const errText = firstNonEmpty(
                  typeof entry.message === 'string' ? entry.message : undefined,
                  typeof entry.error === 'string' ? entry.error : undefined
                )
                events.push({ kind: 'error', timestamp: resolveTs(), text: errText })
              }
            }
          })

          for (const u of seenMsgUsage.values()) {
            sumInput += u.inTok
            sumOutput += u.outTok
            sumCached += u.cacheTok
            appendTokenSample(tokenBuckets, u.timestamp, u.inTok, u.outTok, u.cacheTok, undefined, u.model ?? lastModel)
          }
          if (sumInput > 0 || sumOutput > 0) {
            tokenUsage = buildTokenUsage('claude-code', sumInput, sumOutput, sumCached, {
              isEstimated: false,
              model: lastModel
            })
            tokenSamples = finalizeTokenSamples(tokenBuckets)
          }

          rolloutCache.set(rolloutPath, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            events,
            hasTruncatedTrailingLine,
            discoveredCwd,
            customTitle,
            summaryTitle,
            tokenUsage,
            tokenSamples
          })
        }

        const analyzed = analyzeSessionTurns(events, {
          now,
          isRunningHint: hasTruncatedTrailingLine,
          fileMtimeMs: stat.mtimeMs
        })

        return {
          tool: 'claude-code',
          sessionId: item.sessionId,
          title: firstNonEmpty(customTitle, summaryTitle, item.title, item.sessionId),
          status: analyzed.status,
          startedAt: analyzed.startedAt,
          endedAt: analyzed.endedAt,
          lastMessageTs: analyzed.lastMessageTs || item.updatedAt,
          turns: analyzed.turns,
          cwd: discoveredCwd,
          ...(tokenUsage ? { tokenUsage } : {}),
          ...(tokenSamples ? { tokenSamples } : {})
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
