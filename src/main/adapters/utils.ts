const DEFAULT_MAX_TITLE_LEN = 120

const ASK_QUESTION_TOOL_NAMES = new Set([
  'askquestion',
  'ask_question',
  'askuserquestion',
  'ask_user_question',
  'request_user_input',
  'question'
])

/** Returns the first non-empty trimmed string among candidates, or empty string. */
export function firstNonEmpty(...values: Array<string | null | undefined>): string {
  for (const val of values) {
    if (typeof val === 'string') {
      const trimmed = val.trim()
      if (trimmed.length > 0) {
        return trimmed
      }
    }
  }
  return ''
}

/** Normalizes seconds/milliseconds numbers or ISO/numeric strings into epoch milliseconds. */
export function toTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) {
      return parsed
    }
    const asNum = Number(value)
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum)
    }
  }
  return null
}

/** Collapses whitespace and truncates a fallback session title cleanly. */
export function truncateTitle(text: string, maxLen = DEFAULT_MAX_TITLE_LEN): string {
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) {
    return ''
  }
  if (collapsed.length <= maxLen) {
    return collapsed
  }
  return `${collapsed.slice(0, maxLen - 1)}…`
}

/** Checks whether a tool name represents an interactive user-question / approval prompt. */
export function isAskQuestionToolName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') {
    return false
  }
  return ASK_QUESTION_TOOL_NAMES.has(name.trim().toLowerCase())
}

/** Extracts user-facing prompt text from ask-question tool arguments/input payloads. */
export function extractQuestionsPrompt(rawInput: unknown): string {
  let input = rawInput
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (!trimmed) {
      return ''
    }
    try {
      input = JSON.parse(trimmed)
    } catch {
      return ''
    }
  }

  if (!input || typeof input !== 'object') {
    return ''
  }

  const record = input as Record<string, unknown>
  if (Array.isArray(record.questions)) {
    const prompts: string[] = []
    for (const q of record.questions) {
      if (!q || typeof q !== 'object') {
        continue
      }
      const qRec = q as Record<string, unknown>
      const p = firstNonEmpty(
        typeof qRec.prompt === 'string' ? qRec.prompt : undefined,
        typeof qRec.question === 'string' ? qRec.question : undefined,
        typeof qRec.header === 'string' ? qRec.header : undefined
      )
      if (p) {
        prompts.push(p)
      }
    }
    if (prompts.length > 0) {
      return prompts.join('\n').trim()
    }
  }

  return firstNonEmpty(
    typeof record.question === 'string' ? record.question : undefined,
    typeof record.prompt === 'string' ? record.prompt : undefined
  )
}
