import type { SessionStatus, SessionTurn } from '../../shared/types'

export type RawEventKind =
  | 'user'
  | 'assistant'
  | 'thinking'
  | 'tool_call'
  | 'tool_result'
  | 'waiting_approval'
  | 'cancelled'
  | 'error'

export interface RawMessageEvent {
  kind: RawEventKind
  timestamp: number
  text?: string
  waitingPrompt?: string
}

export interface AnalyzeSessionTurnsOptions {
  now: number
  isRunningHint?: boolean
  terminalStatusHint?: 'cancelled' | 'error'
  fileMtimeMs?: number
}

export interface AnalyzedSessionTurns {
  turns: SessionTurn[]
  status: SessionStatus
  startedAt: number | null
  endedAt: number | null
  lastMessageTs: number
}

const MAX_INTER_TURN_GAP_MS = 60 * 60_000
const MAX_TAIL_BLUE_MS = 30 * 60_000
const RECENT_MTIME_THRESHOLD_MS = 15_000
const PREVIEW_MAX_LENGTH = 120

const WORK_EVENT_KINDS = new Set<RawEventKind>(['thinking', 'tool_call', 'tool_result'])
const ZH_PROMPT_REGEX = /请确认|请选择|你更?倾向|请告诉我|请提供|请说明/
const EN_PROMPT_REGEX =
  /\b(?:which option|would you like me to proceed|please confirm|please choose|please provide|please let me know|could you clarify|should i proceed)\b/i
const BLOCKING_CLARIFICATION_REGEX =
  /请提供|请告诉我|请说明|请先确认|请确认|请选择|你更?倾向|哪一种|哪个方案|方案\s*[A1]|\b(?:which option|please provide|please confirm|please choose|could you clarify)\b/i
const EXPLICIT_CONFIRMATION_SECTION_REGEX =
  /(?:需(?:要)?(?:人工|你|您)?确认|待(?:人工|你|您)?确认|请(?:先)?确认(?:以下|下列)?|请(?:先)?(?:提供|告知|回复|拍板|决策)|以下\s*\d*\s*(?:项|点|个问题)[^。\n]{0,16}确认|确认(?:以下|下列)[^。\n]{0,20}(?:后再|再进行|再继续)|\b(?:decisions?\s+needed|pending\s+confirmation|needs?\s+(?:human\s+|your\s+)?confirmation|please\s+confirm\s+(?:the\s+following|before)|open\s+questions?\s*(?:for\s+confirmation)?|before\s+(?:proceeding|deploying|deploy),?\s+please\s+(?:confirm|provide|clarify))\b)/i
const SECTION_HEADING_LINE_REGEX =
  /^(?:#{1,6}\s+|[一二三四五六七八九十]+[、.．]\s*|\*\*[^*\n]{2,48}\*\*\s*$)/
const MAX_TRAILING_SECTION_CHARS = 2400
const POLITE_FOLLOWUP_OFFER_REGEX =
  /(?:如果你希望|如果需要|如需要|如有需要|需要我(?:立即|现在|直接|帮|继续|进一步|顺便|再)?|是否需要(?:我|直接|立即|在当前|继续|开始|帮)?|要不要(?:我|直接|先|顺便)?|随时告诉我|欢迎告诉我|我可以(?:直接|继续|帮你|进一步|先)|\b(?:if you(?:'d| would)? like|let me know if you(?:'d| would)? like|feel free to|happy to help)\b)/i

interface RawTurnBucket {
  userEvent: RawMessageEvent
  events: RawMessageEvent[]
}

function makePreview(text: string): string {
  const collapsed = text.trim().replace(/\s+/g, ' ')
  if (!collapsed) {
    return ''
  }
  if (collapsed.length <= PREVIEW_MAX_LENGTH) {
    return collapsed
  }
  return `${collapsed.slice(0, PREVIEW_MAX_LENGTH - 1)}…`
}

function extractTrailingSection(stripped: string, paragraphs: string[]): string {
  const lines = stripped.split(/\r?\n/)
  let lastHeadingLineIdx = -1
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (SECTION_HEADING_LINE_REGEX.test(lines[i].trim())) {
      lastHeadingLineIdx = i
      break
    }
  }
  if (lastHeadingLineIdx >= 0) {
    const sectionText = lines.slice(lastHeadingLineIdx).join('\n').trim()
    if (sectionText.length > 0 && sectionText.length <= MAX_TRAILING_SECTION_CHARS) {
      return sectionText
    }
  }
  return paragraphs.slice(-3).join('\n\n')
}

/**
 * Detects whether an assistant reply ends by asking the user for input or confirmation.
 * Strips Markdown fenced code blocks and inline code before inspecting the trailing paragraphs/section.
 */
export function detectQuestioningBack(assistantText: string): boolean {
  if (!assistantText.trim()) {
    return false
  }

  const stripped = assistantText
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/~~~[\s\S]*?~~~/g, '\n')
    .replace(/`[^`\n]*`/g, '')
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '')

  const paragraphs = stripped
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0)

  if (paragraphs.length === 0) {
    return false
  }

  const lastParagraph = paragraphs[paragraphs.length - 1]
  const tail =
    paragraphs.length >= 2 && lastParagraph.length < 40
      ? paragraphs.slice(-2).join('\n')
      : lastParagraph
  const trailingSection = extractTrailingSection(stripped, paragraphs)
  const hasExplicitConfirmationSection = EXPLICIT_CONFIRMATION_SECTION_REGEX.test(trailingSection)

  // Ignore polite optional next-step offers tacked onto the end of an already-completed answer
  // (e.g. "需要我立即执行 git merge 吗？", "是否需要直接开始修复？", "如果你希望，我可以...").
  const isSubstantiveAnswer = paragraphs.length >= 2 || stripped.trim().length >= 120
  if (
    isSubstantiveAnswer &&
    !hasExplicitConfirmationSection &&
    POLITE_FOLLOWUP_OFFER_REGEX.test(tail) &&
    !BLOCKING_CLARIFICATION_REGEX.test(tail)
  ) {
    return false
  }

  if (hasExplicitConfirmationSection) {
    return true
  }

  return /[?？]/.test(tail) || ZH_PROMPT_REGEX.test(tail) || EN_PROMPT_REGEX.test(tail)
}

function groupEventsIntoTurns(sortedEvents: RawMessageEvent[]): RawTurnBucket[] {
  const buckets: RawTurnBucket[] = []
  let current: RawTurnBucket | null = null

  for (const event of sortedEvents) {
    if (event.kind === 'user') {
      current = { userEvent: event, events: [] }
      buckets.push(current)
    } else if (current) {
      current.events.push(event)
    }
  }

  return buckets
}

function resolveTurnReply(
  bucket: RawTurnBucket,
  isLastTurn: boolean,
  isRunningHint: boolean
): {
  assistantReplyAt: number | null
  assistantText: string
  waitingPrompt?: string
  isQuestioningBack: boolean
  terminalKind: 'cancelled' | 'error' | null
} {
  const assistantTexts: string[] = []
  let lastAssistantIdx = -1
  let lastWorkIdx = -1
  let lastWaitingIdx = -1
  let lastTerminalIdx = -1
  let lastTerminalKind: 'cancelled' | 'error' | null = null

  for (let i = 0; i < bucket.events.length; i += 1) {
    const event = bucket.events[i]
    if (event.kind === 'assistant') {
      lastAssistantIdx = i
      if (event.text && event.text.trim().length > 0) {
        assistantTexts.push(event.text.trim())
      }
    } else if (WORK_EVENT_KINDS.has(event.kind)) {
      lastWorkIdx = i
    } else if (event.kind === 'waiting_approval') {
      lastWaitingIdx = i
    } else if (event.kind === 'cancelled' || event.kind === 'error') {
      lastTerminalIdx = i
      lastTerminalKind = event.kind
      if (event.text && event.text.trim().length > 0) {
        assistantTexts.push(event.text.trim())
      }
    }
  }

  const joinedAssistantText = assistantTexts.join('\n\n')
  const waiting = bucket.events[lastWaitingIdx]
  const waitingText = waiting?.text?.trim() ?? ''
  const assistantText = joinedAssistantText || waitingText || waiting?.waitingPrompt || ''

  if (isLastTurn && isRunningHint) {
    return {
      assistantReplyAt: null,
      assistantText,
      isQuestioningBack: false,
      terminalKind: null
    }
  }

  if (
    lastTerminalIdx !== -1 &&
    lastTerminalIdx > lastAssistantIdx &&
    lastTerminalIdx > lastWorkIdx &&
    lastTerminalIdx > lastWaitingIdx
  ) {
    return {
      assistantReplyAt: bucket.events[lastTerminalIdx].timestamp,
      assistantText: joinedAssistantText,
      isQuestioningBack: false,
      terminalKind: lastTerminalKind
    }
  }

  if (lastWaitingIdx > lastAssistantIdx && lastWaitingIdx > lastWorkIdx) {
    const prompt = waiting.waitingPrompt?.trim()
    if (prompt) {
      if (waitingText) assistantTexts.push(waitingText)
      if (!assistantTexts.some(text => text.includes(prompt))) assistantTexts.push(prompt)
    }
    return {
      assistantReplyAt: waiting.timestamp,
      assistantText: prompt ? assistantTexts.join('\n\n') : assistantText,
      waitingPrompt: prompt,
      isQuestioningBack: true,
      terminalKind: null
    }
  }

  if (lastAssistantIdx !== -1 && (lastAssistantIdx > lastWorkIdx || !isLastTurn)) {
    return {
      assistantReplyAt: bucket.events[lastAssistantIdx].timestamp,
      assistantText: joinedAssistantText,
      isQuestioningBack: detectQuestioningBack(joinedAssistantText),
      terminalKind: null
    }
  }

  return {
    assistantReplyAt: null,
    assistantText,
    isQuestioningBack: false,
    terminalKind: null
  }
}

function computeBlueEndAt(
  assistantReplyAt: number | null,
  nextUserSentAt: number | null,
  now: number
): number | null {
  if (assistantReplyAt === null) {
    return null
  }
  if (nextUserSentAt !== null && nextUserSentAt - assistantReplyAt <= MAX_INTER_TURN_GAP_MS) {
    return Math.max(assistantReplyAt, nextUserSentAt)
  }
  if (now < assistantReplyAt) {
    return assistantReplyAt
  }
  return Math.min(now, assistantReplyAt + MAX_TAIL_BLUE_MS)
}

function hasRecentFileWrite(now: number, fileMtimeMs?: number): boolean {
  return (
    fileMtimeMs !== undefined &&
    now >= fileMtimeMs &&
    now - fileMtimeMs <= RECENT_MTIME_THRESHOLD_MS
  )
}

function resolveStatusWithoutTurns(
  sortedEvents: RawMessageEvent[],
  opts: AnalyzeSessionTurnsOptions
): SessionStatus {
  if (opts.isRunningHint) {
    return 'answering'
  }
  if (opts.terminalStatusHint) {
    return opts.terminalStatusHint
  }
  if (sortedEvents.length === 0) {
    return 'answered'
  }

  const lastEvent = sortedEvents[sortedEvents.length - 1]
  if (lastEvent.kind === 'cancelled' || lastEvent.kind === 'error') {
    return lastEvent.kind
  }
  if (lastEvent.kind === 'waiting_approval') {
    return 'questioning'
  }
  if (lastEvent.kind === 'assistant') {
    return detectQuestioningBack(lastEvent.text ?? '') ? 'questioning' : 'answered'
  }
  if (WORK_EVENT_KINDS.has(lastEvent.kind) || hasRecentFileWrite(opts.now, opts.fileMtimeMs)) {
    return 'answering'
  }
  return 'answered'
}

/**
 * Segments raw session events into chronological user/assistant turns,
 * computes Gantt grey/blue bar endpoints, and classifies live session status.
 */
export function analyzeSessionTurns(
  events: RawMessageEvent[],
  opts: AnalyzeSessionTurnsOptions
): AnalyzedSessionTurns {
  if (events.length === 0) {
    return {
      turns: [],
      status: opts.isRunningHint ? 'answering' : (opts.terminalStatusHint ?? 'answered'),
      startedAt: null,
      endedAt: null,
      lastMessageTs: 0
    }
  }

  const sortedEvents = [...events].sort((a, b) => a.timestamp - b.timestamp)
  const lastMessageTs = sortedEvents[sortedEvents.length - 1].timestamp
  const buckets = groupEventsIntoTurns(sortedEvents)

  if (buckets.length === 0) {
    return {
      turns: [],
      status: resolveStatusWithoutTurns(sortedEvents, opts),
      startedAt: null,
      endedAt: null,
      lastMessageTs
    }
  }

  const isRunningHint = Boolean(opts.isRunningHint)
  const resolvedReplies = buckets.map((bucket, idx) =>
    resolveTurnReply(bucket, idx === buckets.length - 1, isRunningHint)
  )

  const turns: SessionTurn[] = buckets.map((bucket, idx) => {
    const userText = bucket.userEvent.text ?? ''
    const reply = resolvedReplies[idx]
    const nextUserSentAt = idx + 1 < buckets.length ? buckets[idx + 1].userEvent.timestamp : null

    return {
      turnIndex: idx,
      userSentAt: bucket.userEvent.timestamp,
      assistantReplyAt: reply.assistantReplyAt,
      blueEndAt: computeBlueEndAt(reply.assistantReplyAt, nextUserSentAt, opts.now),
      userPreview: makePreview(userText),
      assistantPreview: makePreview(reply.waitingPrompt || reply.assistantText),
      userText,
      assistantText: reply.assistantText,
      ...(reply.waitingPrompt && { waitingPrompt: reply.waitingPrompt }),
      isQuestioningBack: reply.isQuestioningBack
    }
  })

  const lastTurn = turns[turns.length - 1]
  const lastReply = resolvedReplies[resolvedReplies.length - 1]
  let status: SessionStatus
  if (isRunningHint) {
    status = 'answering'
  } else if (lastReply.terminalKind) {
    status = lastReply.terminalKind
  } else if (opts.terminalStatusHint) {
    status = opts.terminalStatusHint
  } else if (lastTurn.assistantReplyAt === null) {
    status = 'answering'
  } else if (lastTurn.isQuestioningBack) {
    status = 'questioning'
  } else {
    status = 'answered'
  }

  return {
    turns,
    status,
    startedAt: turns[0].userSentAt,
    endedAt: lastTurn.assistantReplyAt,
    lastMessageTs
  }
}

export { computeActiveMsInWindow } from '../../shared/active-time'
