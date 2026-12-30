import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import type { SessionIndexItem, SessionRuntimeState, SessionTokenSample, SessionTokenUsage } from '../../shared/types'
import { appendTokenSample, buildTokenUsage, finalizeTokenSamples, normalizeModelName } from '../services/token-pricing'
import { analyzeSessionTurns, type RawMessageEvent } from '../services/turn-analyzer'
import { BoundedLruCache } from './jsonl-stream-reader'
import type { AgentAdapter, ListSessionsOptions, ListSessionsResult } from './types'
import {
  extractQuestionsPrompt,
  firstNonEmpty,
  isAskQuestionToolName,
  toTimestampMs,
  truncateTitle
} from './utils'

const DEFAULT_LIMIT = 200
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

interface DshProjCacheEntry {
  identity?: {
    createdAt?: unknown
    cwd?: unknown
  }
  rows?: {
    title?: {
      val?: unknown
    }
  }
}

interface DshCandidate {
  sessionId: string
  rolloutPath: string
  mtimeMs: number
  birthtimeMs: number
}

function collectZstdOffsets(buf: Buffer): number[] {
  const offsets: number[] = []
  let pos = 0
  while (pos < buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC, pos)
    if (idx === -1) {
      break
    }
    offsets.push(idx)
    pos = idx + ZSTD_MAGIC.length
  }
  return offsets
}

/**
 * Decompresses a multi-frame concatenated ZSTD session log by splitting at ZSTD magic headers.
 * Tolerates a truncated trailing frame (indicating an active/in-progress write) and false-positive
 * magic bytes occurring inside an earlier frame payload.
 */
function decompressMultiFrameZstd(
  buf: Buffer,
  maxFrames?: number
): { text: string; hasTruncatedTrailingFrame: boolean } {
  const offsets = collectZstdOffsets(buf)
  if (offsets.length === 0) {
    return {
      text: '',
      hasTruncatedTrailingFrame: buf.length > 0
    }
  }

  const chunks: string[] = []
  let hasTruncatedTrailingFrame = false
  let i = 0
  let framesDecoded = 0

  while (i < offsets.length) {
    if (maxFrames !== undefined && framesDecoded >= maxFrames) {
      break
    }

    const start = offsets[i]
    let decoded = false

    // Usually each frame ends right at offsets[i + 1]; retry later offsets only if magic appeared inside payload
    const maxLookahead = Math.min(offsets.length, i + 6)
    for (let nextIdx = i + 1; nextIdx <= maxLookahead; nextIdx += 1) {
      const end = nextIdx < offsets.length ? offsets[nextIdx] : buf.length
      try {
        chunks.push(zstdDecompressSync(buf.subarray(start, end)).toString('utf8'))
        i = nextIdx
        framesDecoded += 1
        decoded = true
        break
      } catch {
        // Try extending frame end if magic bytes occurred inside frame payload, else fall through
      }
    }

    if (!decoded) {
      // Only treat trailing failure as an in-progress truncated write
      if (i >= offsets.length - 1) {
        hasTruncatedTrailingFrame = true
        break
      }
      i += 1
    }
  }

  return {
    text: chunks.join(''),
    hasTruncatedTrailingFrame
  }
}

function extractTextArrayContent(content: unknown): string {
  if (typeof content === 'string') {
    return content.trim()
  }
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim()) {
        parts.push(block.trim())
      }
      continue
    }
    if (!block || typeof block !== 'object') {
      continue
    }
    const rec = block as Record<string, unknown>
    const blockType = typeof rec.type === 'string' ? rec.type : ''
    if ((blockType === 'text' || blockType === '') && typeof rec.text === 'string') {
      if (rec.text.trim()) {
        parts.push(rec.text.trim())
      }
    }
  }
  return parts.join('\n').trim()
}

function readProjCacheSessions(projCachePath: string): Record<string, DshProjCacheEntry> {
  if (!existsSync(projCachePath)) {
    return {}
  }
  try {
    const parsed = JSON.parse(readFileSync(projCachePath, 'utf8')) as {
      tables?: { sessions?: Record<string, DshProjCacheEntry> }
    }
    if (parsed?.tables?.sessions && typeof parsed.tables.sessions === 'object') {
      return parsed.tables.sessions
    }
  } catch {
    // Ignore malformed projcache and fall back to zstd session headers
  }
  return {}
}

function extractMetadataFromZstd(rolloutPath: string): {
  title?: string
  cwd?: string
  createdAt?: number
} {
  try {
    const buf = readFileSync(rolloutPath)
    const { text } = decompressMultiFrameZstd(buf, 12)
    let title: string | undefined
    let cwd: string | undefined
    let createdAt: number | undefined

    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      let entry: Record<string, unknown>
      try {
        entry = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }

      if (entry.type === 'session') {
        if (!cwd && typeof entry.cwd === 'string' && entry.cwd.trim()) {
          cwd = entry.cwd.trim()
        }
        if (createdAt === undefined) {
          createdAt = toTimestampMs(entry.createdAt) ?? undefined
        }
      } else if (entry.type === 'session/title') {
        const data =
          entry.data && typeof entry.data === 'object'
            ? (entry.data as Record<string, unknown>)
            : null
        if (typeof data?.title === 'string' && data.title.trim()) {
          title = data.title.trim()
        }
      } else if (!title && entry.type === 'user/message') {
        const data =
          entry.data && typeof entry.data === 'object'
            ? (entry.data as Record<string, unknown>)
            : null
        const source =
          data?.source && typeof data.source === 'object'
            ? (data.source as Record<string, unknown>)
            : null
        if (source?.kind === 'user') {
          const textVal = extractTextArrayContent(data?.content)
          if (textVal) {
            title = truncateTitle(textVal)
          }
        }
      }
    }

    return { title, cwd, createdAt }
  } catch {
    return {}
  }
}

/**
 * Adapter for DeepSeek Harness (`dsh`) sessions under `~/.dsh/storages/session_projcache.json`
 * and `~/.dsh/sessions/<slug>/<sessionId>/session[.v4].jsonl.zstd`.
 */
export function resolveDeepSeekHarnessRootDir(
  baseDir?: string,
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string; pathExists?: (path: string) => boolean }
): string {
  if (baseDir) return baseDir
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const home = options?.home ?? homedir()
  const pathExists = options?.pathExists ?? existsSync
  if (env.DSH_HOME?.trim()) return env.DSH_HOME.trim()
  const primary = join(home, '.dsh')
  if (platform === 'win32' && !pathExists(primary)) {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local')
    const winFallback = join(localAppData, 'dsh')
    if (pathExists(winFallback)) return winFallback
  }
  return primary
}

export function createDeepSeekHarnessAdapter(baseDir?: string): AgentAdapter {
  const rootDir = resolveDeepSeekHarnessRootDir(baseDir)
  const sessionsDir = join(rootDir, 'sessions')
  const projCachePath = join(rootDir, 'storages', 'session_projcache.json')
  const rolloutCache = new BoundedLruCache<
    string,
    {
      mtimeMs: number
      size: number
      events: RawMessageEvent[]
      hasTruncatedTrailingFrame: boolean
      hasTruncatedTrailingLine: boolean
      discoveredCwd?: string
      tokenUsage?: SessionTokenUsage
      tokenSamples?: SessionTokenSample[]
    }
  >(64)

  return {
    tool: 'deepseek-harness',

    async listSessions(opts?: ListSessionsOptions): Promise<ListSessionsResult> {
      const hasSessionsDir = existsSync(sessionsDir)
      const hasProjCache = existsSync(projCachePath)
      if (!hasSessionsDir && !hasProjCache) {
        return { items: [], warning: 'missing' }
      }

      try {
        const cachedSessions = readProjCacheSessions(projCachePath)
        const candidates: DshCandidate[] = []

        if (hasSessionsDir) {
          for (const slugEntry of readdirSync(sessionsDir, { withFileTypes: true })) {
            if (!slugEntry.isDirectory()) {
              continue
            }
            const slugPath = join(sessionsDir, slugEntry.name)
            let sessionDirs: Dirent[]
            try {
              sessionDirs = readdirSync(slugPath, { withFileTypes: true })
            } catch {
              continue
            }

            for (const sessEntry of sessionDirs) {
              if (!sessEntry.isDirectory() || sessEntry.name.startsWith('worker-')) {
                continue
              }
              const sessPath = join(slugPath, sessEntry.name)
              const v4Path = join(sessPath, 'session.v4.jsonl.zstd')
              const v1Path = join(sessPath, 'session.jsonl.zstd')
              const rolloutPath = existsSync(v4Path) ? v4Path : existsSync(v1Path) ? v1Path : null
              if (!rolloutPath) {
                continue
              }

              try {
                const stat = statSync(rolloutPath)
                if (opts?.sinceMs !== undefined && stat.mtimeMs < opts.sinceMs) {
                  continue
                }
                candidates.push({
                  sessionId: sessEntry.name,
                  rolloutPath,
                  mtimeMs: stat.mtimeMs,
                  birthtimeMs: stat.birthtimeMs || stat.mtimeMs
                })
              } catch {
                // skip unreadable session logs
              }
            }
          }
        }

        candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
        const limit = opts?.limit ?? DEFAULT_LIMIT
        const selected = candidates.slice(0, limit)

        const items: SessionIndexItem[] = selected.map((candidate) => {
          const cacheEntry = cachedSessions[candidate.sessionId]
          let title =
            typeof cacheEntry?.rows?.title?.val === 'string'
              ? cacheEntry.rows.title.val.trim()
              : ''
          let cwd =
            typeof cacheEntry?.identity?.cwd === 'string' ? cacheEntry.identity.cwd.trim() : ''
          let createdAt = toTimestampMs(cacheEntry?.identity?.createdAt) ?? 0

          if (!title || !cwd || !createdAt) {
            const zstdMeta = extractMetadataFromZstd(candidate.rolloutPath)
            if (!title && zstdMeta.title) title = zstdMeta.title
            if (!cwd && zstdMeta.cwd) cwd = zstdMeta.cwd
            if (!createdAt && zstdMeta.createdAt) createdAt = zstdMeta.createdAt
          }

          return {
            tool: 'deepseek-harness',
            sessionId: candidate.sessionId,
            title: firstNonEmpty(title, candidate.sessionId),
            cwd: cwd || undefined,
            rolloutPath: candidate.rolloutPath,
            createdAt: createdAt || candidate.birthtimeMs,
            updatedAt: candidate.mtimeMs
          }
        })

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
        let hasTruncatedTrailingFrame = false
        let hasTruncatedTrailingLine = false
        let discoveredCwd = item.cwd
        let tokenUsage: SessionTokenUsage | undefined
        let tokenSamples: SessionTokenSample[] | undefined

        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          events = cached.events
          hasTruncatedTrailingFrame = cached.hasTruncatedTrailingFrame
          hasTruncatedTrailingLine = cached.hasTruncatedTrailingLine
          discoveredCwd = cached.discoveredCwd
          tokenUsage = cached.tokenUsage
          tokenSamples = cached.tokenSamples
        } else {
          const buf = readFileSync(rolloutPath)
          const decompressed = decompressMultiFrameZstd(buf)
          hasTruncatedTrailingFrame = decompressed.hasTruncatedTrailingFrame

          const nonEmptyLines = decompressed.text
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)

          events = []
          let lastTs = item.createdAt > 0 ? item.createdAt : stat.mtimeMs
          let sumInput = 0
          let sumOutput = 0
          let sumCached = 0
          let lastModel: string | undefined
          const tokenBuckets = new Map<string, SessionTokenSample>()

          for (let i = 0; i < nonEmptyLines.length; i += 1) {
          let entry: Record<string, unknown>
          try {
            entry = JSON.parse(nonEmptyLines[i]) as Record<string, unknown>
          } catch {
            if (i === nonEmptyLines.length - 1) {
              hasTruncatedTrailingLine = true
            }
            continue
          }

          const entryType = typeof entry.type === 'string' ? entry.type : ''
          if (entryType === 'session') {
            if (!discoveredCwd && typeof entry.cwd === 'string' && entry.cwd.trim()) {
              discoveredCwd = entry.cwd.trim()
            }
            const createdTs = toTimestampMs(entry.createdAt)
            if (createdTs !== null) {
              lastTs = Math.max(lastTs, createdTs)
            }
            continue
          }

          const directTs =
            toTimestampMs(entry.time) ??
            toTimestampMs(entry.timestamp) ??
            toTimestampMs(entry.createdAt)
          const resolveTs = (): number => {
            const ts = directTs ?? lastTs + 1
            lastTs = Math.max(lastTs, ts)
            return ts
          }

          const data =
            entry.data && typeof entry.data === 'object'
              ? (entry.data as Record<string, unknown>)
              : null
          if (!data) {
            continue
          }

          if (entryType === 'user/message') {
            const source =
              data.source && typeof data.source === 'object'
                ? (data.source as Record<string, unknown>)
                : null
            if (source?.kind !== 'user') {
              continue
            }
            const promptText = extractTextArrayContent(data.content)
            events.push({
              kind: 'user',
              timestamp: resolveTs(),
              text: promptText
            })
            continue
          }

          if (entryType === 'assistant/message') {
            const timestamp = resolveTs()
            const msgModel = normalizeModelName(data.model ?? entry.model)
            if (msgModel) lastModel = msgModel
            const usageObj =
              data.usage && typeof data.usage === 'object'
                ? (data.usage as Record<string, unknown>)
                : null
            if (usageObj) {
              const inTok = typeof usageObj.inputTokens === 'number' ? usageObj.inputTokens : 0
              const outTok =
                (typeof usageObj.outputTokens === 'number' ? usageObj.outputTokens : 0) +
                (typeof usageObj.reasoningTokens === 'number' ? usageObj.reasoningTokens : 0)
              const cacheRead =
                typeof usageObj.cacheReadTokens === 'number' ? usageObj.cacheReadTokens : 0
              sumInput += inTok
              sumOutput += outTok
              sumCached += cacheRead
              appendTokenSample(tokenBuckets, directTs ?? 0, inTok, outTok, cacheRead, undefined, msgModel ?? lastModel)
            }
            const message =
              data.message && typeof data.message === 'object'
                ? (data.message as Record<string, unknown>)
                : null
            const content = message?.content ?? data.content

            const textParts: string[] = []
            let hasReasoning = false
            let hasToolCallBlock = false
            let askPrompt = ''
            let hasAskToolBlock = false

            if (typeof content === 'string') {
              if (content.trim()) {
                textParts.push(content.trim())
              }
            } else if (Array.isArray(content)) {
              for (const block of content) {
                if (typeof block === 'string') {
                  if (block.trim()) textParts.push(block.trim())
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
                } else if (blockType === 'reasoning' || blockType === 'thinking') {
                  hasReasoning = true
                } else if (blockType === 'tool-call' || blockType === 'tool_call') {
                  const toolName = typeof rec.name === 'string' ? rec.name : ''
                  if (isAskQuestionToolName(toolName)) {
                    hasAskToolBlock = true
                    if (!askPrompt) {
                      askPrompt = extractQuestionsPrompt(rec.arguments ?? rec.input)
                    }
                  } else {
                    hasToolCallBlock = true
                  }
                }
              }
            }

            const assistantText = textParts.join('\n').trim()
            if (assistantText) {
              events.push({ kind: 'assistant', timestamp, text: assistantText })
            }
            if (hasAskToolBlock) {
              events.push({
                kind: 'waiting_approval',
                timestamp,
                text: assistantText || askPrompt
              })
            } else if (hasToolCallBlock) {
              events.push({ kind: 'tool_call', timestamp })
            } else if (!assistantText && hasReasoning) {
              events.push({ kind: 'thinking', timestamp })
            }
            continue
          }

          if (entryType === 'tool/call') {
            const timestamp = resolveTs()
            const toolName = typeof data.name === 'string' ? data.name : ''
            if (isAskQuestionToolName(toolName)) {
              const prompt = extractQuestionsPrompt(data.arguments ?? data.input)
              events.push({ kind: 'waiting_approval', timestamp, text: prompt })
            } else {
              events.push({ kind: 'tool_call', timestamp })
            }
            continue
          }

          if (entryType === 'tool/result') {
            events.push({ kind: 'tool_result', timestamp: resolveTs() })
            continue
          }

          if (entryType === 'turn/end') {
            const timestamp = resolveTs()
            const reasonObj =
              data.reason && typeof data.reason === 'object'
                ? (data.reason as Record<string, unknown>)
                : null
            const reasonStr = firstNonEmpty(
              typeof data.reason === 'string' ? data.reason : undefined,
              typeof reasonObj?.kind === 'string' ? reasonObj.kind : undefined,
              typeof data.status === 'string' ? data.status : undefined
            )

            if (/abort|cancel/i.test(reasonStr)) {
              events.push({ kind: 'cancelled', timestamp })
            } else if (/error|fail/i.test(reasonStr)) {
              const nestedErr =
                reasonObj?.error && typeof reasonObj.error === 'object'
                  ? (reasonObj.error as Record<string, unknown>)
                  : data.error && typeof data.error === 'object'
                    ? (data.error as Record<string, unknown>)
                    : null
              const errorText = firstNonEmpty(
                typeof nestedErr?.message === 'string' ? nestedErr.message : undefined,
                typeof data.error === 'string' ? data.error : undefined,
                typeof data.message === 'string' ? data.message : undefined
              )
              events.push({ kind: 'error', timestamp, text: errorText })
            } else if (/complete|done|stop/i.test(reasonStr)) {
              const prevEvent = events[events.length - 1]
              if (
                prevEvent &&
                (prevEvent.kind === 'thinking' ||
                  prevEvent.kind === 'tool_call' ||
                  prevEvent.kind === 'tool_result')
              ) {
                events.push({ kind: 'assistant', timestamp, text: '' })
              }
            }
          }
          }

          if (sumInput > 0 || sumOutput > 0) {
            tokenUsage = buildTokenUsage('deepseek-harness', sumInput, sumOutput, sumCached, {
              isEstimated: false,
              model: lastModel
            })
            tokenSamples = finalizeTokenSamples(tokenBuckets)
          }

          rolloutCache.set(rolloutPath, {
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            events,
            hasTruncatedTrailingFrame,
            hasTruncatedTrailingLine,
            discoveredCwd,
            tokenUsage,
            tokenSamples
          })
        }

        const analyzed = analyzeSessionTurns(events, {
          now,
          isRunningHint: hasTruncatedTrailingFrame || hasTruncatedTrailingLine,
          fileMtimeMs: stat.mtimeMs
        })

        return {
          tool: 'deepseek-harness',
          sessionId: item.sessionId,
          title: item.title,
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
