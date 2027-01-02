import { redactSecrets } from './secret-redaction'
import type { OpenAiChatMessage, OpenAiToolCall } from './openai-client'

export type { OpenAiChatMessage, OpenAiToolCall }

export interface PruneOptions {
  /** Available message budget after reserving space for tools and the reply. */
  contextBudgetTokens?: number
}

const PROTECT_RECENT_USER_TURNS = 3
const SOFT_TRIM_THRESHOLD_CHARS = 1200
const SOFT_TRIM_HEAD_CHARS = 450
const SOFT_TRIM_TAIL_CHARS = 300
const HARD_CLEAR_TRIGGER_RATIO = 0.52

export const IMAGE_PART_ESTIMATED_TOKENS = 1000

/**
 * CJK-aware lightweight token estimator (~1.5 chars/token for CJK, ~4 chars/token for ASCII).
 */
export function estimateTextTokens(text: string | null | undefined): number {
  if (!text) return 0
  let cjkCount = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjkCount += 1
    }
  }
  const nonCjk = text.length - cjkCount
  return Math.ceil(cjkCount / 1.5 + nonCjk / 4)
}

function estimateContentTokens(content: OpenAiChatMessage['content']): number {
  if (!content) return 0
  if (typeof content === 'string') return estimateTextTokens(content)
  if (Array.isArray(content)) {
    let total = 0
    for (const part of content) {
      if (!part || typeof part !== 'object') continue
      if (part.type === 'text') {
        total += estimateTextTokens(part.text)
      } else if (part.type === 'image_url') {
        total += IMAGE_PART_ESTIMATED_TOKENS
      }
    }
    return total
  }
  return 0
}

export function estimateMessagesTokens(
  messages: ReadonlyArray<OpenAiChatMessage>,
  toolSizes?: Map<OpenAiChatMessage, number>
): number {
  let total = 0
  for (const msg of messages) {
    total += 6 // per-message framing overhead
    const size = estimateContentTokens(msg.content)
    if (msg.role === 'tool') toolSizes?.set(msg, size)
    total += size
    total += estimateTextTokens(msg.tool_call_id)
    if (msg.tool_calls && msg.tool_calls.length > 0) {
      for (const tc of msg.tool_calls) {
        total += 12 + estimateTextTokens(tc.id) + estimateTextTokens(tc.function.name) + estimateTextTokens(tc.function.arguments)
      }
    }
  }
  return total
}

/**
 * Strips internal helper fields (like `_toolName`) before serializing to OpenAI-compatible APIs.
 */
export function stripInternalMessageFields(
  messages: ReadonlyArray<OpenAiChatMessage>
): Array<Omit<OpenAiChatMessage, '_toolName'>> {
  return messages.map((m) => {
    const clean: Omit<OpenAiChatMessage, '_toolName'> = {
      role: m.role
    }
    if (m.content !== undefined) clean.content = m.content
    if (m.tool_call_id !== undefined) clean.tool_call_id = m.tool_call_id
    if (m.tool_calls !== undefined) clean.tool_calls = m.tool_calls
    return clean
  })
}

/**
 * Hermes-inspired strict tool_call / tool_result pair sanitizer.
 *
 * Guarantees OpenAI / Claude / DeepSeek / OpenCode API protocol invariants:
 * 1. Any `tool` message whose `tool_call_id` does not match the immediately preceding
 *    `assistant.tool_calls` group is dropped (prevents 400 orphan tool_result errors).
 * 2. Any `assistant` message with `tool_calls` that is missing one or more `tool` results
 *    (e.g. after a compaction boundary or interrupted request) receives a synthetic placeholder
 *    `tool` message immediately after it.
 */
export function sanitizeToolPairs(messages: ReadonlyArray<OpenAiChatMessage>): OpenAiChatMessage[] {
  const out: OpenAiChatMessage[] = []
  let i = 0

  while (i < messages.length) {
    const msg = messages[i]

    // Drop orphan tool messages that aren't immediately attached to an assistant tool_call group
    if (msg.role === 'tool') {
      i += 1
      continue
    }

    if (msg.role === 'assistant' && msg.tool_calls) {
      // Persisted tool calls can predate validation. Keep one unambiguous pair per ID
      // within this batch; different batches may legitimately reuse an ID.
      const expected = new Map<string, OpenAiToolCall>()
      for (const call of msg.tool_calls) {
        if (typeof call?.id !== 'string' || !call.id.trim() || expected.has(call.id)) continue
        if (
          call.type !== 'function' || typeof call.function?.name !== 'string' ||
          !call.function.name.trim() || typeof call.function.arguments !== 'string'
        ) continue
        expected.set(call.id, call)
      }
      const collectedById = new Map<string, OpenAiChatMessage>()

      let j = i + 1
      while (j < messages.length && messages[j].role === 'tool') {
        const toolMsg = messages[j]
        if (
          toolMsg.tool_call_id && expected.has(toolMsg.tool_call_id) &&
          !collectedById.has(toolMsg.tool_call_id) && typeof toolMsg.content === 'string'
        ) {
          collectedById.set(toolMsg.tool_call_id, toolMsg)
        }
        j += 1
      }

      const hasContent =
        typeof msg.content === 'string'
          ? msg.content.length > 0
          : Array.isArray(msg.content) && msg.content.length > 0
      if (expected.size) out.push({ ...msg, tool_calls: [...expected.values()] })
      else if (hasContent) out.push({ role: 'assistant', content: msg.content })
      for (const callId of expected.keys()) {
        const found = collectedById.get(callId)
        if (found) {
          out.push(found)
        } else {
          out.push({
            role: 'tool',
            tool_call_id: callId,
            content: JSON.stringify({ note: '该次工具调用结果已归档或被中断，如需细节请重新查询' })
          })
        }
      }
      i = j
      continue
    }

    out.push(msg)
    i += 1
  }

  return out
}

function headTail(text: string, head: number, tail: number, marker: string): string {
  // Avoid splitting surrogate pairs at either cut.
  return text.slice(0, head).replace(/[\uD800-\uDBFF]$/, '') + marker +
    text.slice(text.length - tail).replace(/^[\uDC00-\uDFFF]/, '')
}

// Shorten verbose fields before cutting across JSON boundaries. Keep identifiers,
// statuses and other short fields even when they occur in the middle of the result.
function compactToolJson(text: string, available: number): string | null {
  if (available < 64 || !/^[{[]/.test(text)) return null
  try {
    const data = JSON.parse(text)
    const cap = Math.min(2400, Math.max(128, Math.floor(available * 0.6)))
    const clipped = JSON.stringify(data, (_key, value) =>
      typeof value === 'string' && value.length > cap
        ? headTail(value, Math.ceil(cap * 0.6), Math.floor(cap * 0.4), '…[已裁剪]…')
        : value)
    if (estimateTextTokens(clipped) <= available) return clipped
    // When the list itself is too large, keep the compact task records first.
    const summary = JSON.stringify(data, (key, value) => {
      if (Array.isArray(value)) return value
      if (typeof value === 'object' && value) return value
      if (/^(?:\w*Id|taskKey|title|taskTitle|status|runState|agentTool|error|ok|total|startAt|endAt)$/i.test(key)) {
        return typeof value === 'string' && value.length > 100 ? headTail(value, 70, 30, '…') : value
      }
      return undefined
    })
    if (summary && /"\w*Id":/i.test(summary)) {
      const marked = `{"truncated":true,"data":${summary}}`
      if (estimateTextTokens(marked) <= available) return marked
    }
  } catch {
    // Older transcripts may contain plain text or incomplete tool results.
  }
  return null
}

/**
 * Project the transcript for one outbound request. Only tool result text may be
 * shortened. The caller must handle a prompt that is too large even on its own.
 */
export function pruneToolResultsInMemory(
  inputMessages: ReadonlyArray<OpenAiChatMessage>,
  opts: PruneOptions = {}
) {
  const budget = Math.max(0, Math.floor(opts.contextBudgetTokens ?? 48_000))
  const target = Math.min(budget, Math.floor(budget * HARD_CLEAR_TRIGGER_RATIO))
  // Mask before head/tail cuts. A partial token may no longer be recognizable at send time.
  const messages = sanitizeToolPairs(inputMessages).map(message =>
    message.role === 'tool' && typeof message.content === 'string' && message.content
      ? { ...message, content: redactSecrets(message.content) }
      : message)
  const sizes = new Map<OpenAiChatMessage, number>()
  let tokens = estimateMessagesTokens(messages, sizes)
  let softTrimmedCount = 0
  let hardClearedCount = 0
  if (tokens <= target) return { messages, tokens, softTrimmedCount, hardClearedCount }

  const users = messages.flatMap((m, i) => m.role === 'user' ? [i] : [])
  const protectFrom = users.at(-PROTECT_RECENT_USER_TURNS) ?? 0
  const tools: Array<{ index: number; name: string; length: number }> = []
  const names = new Map<string, string>()
  for (const [index, m] of messages.entries()) {
    for (const call of m.tool_calls ?? []) names.set(call.id, call.function.name)
    if (m.role === 'tool' && typeof m.content === 'string' && m.content && m.tool_call_id) {
      const name = m._toolName || names.get(m.tool_call_id) || 'tool'
      tools.push({ index, name, length: m.content.length })
    }
  }

  // Account for each edit once, without rescanning the entire history per tool.
  function replace(index: number, content: string): boolean {
    const msg = messages[index]
    const size = estimateTextTokens(content)
    const saved = sizes.get(msg)! - size
    if (saved <= 0) return false
    messages[index] = { ...msg, content }
    sizes.set(messages[index], size)
    tokens -= saved
    return true
  }

  const head = SOFT_TRIM_HEAD_CHARS
  const tail = SOFT_TRIM_TAIL_CHARS
  const threshold = Math.max(SOFT_TRIM_THRESHOLD_CHARS, head + tail)

  // Prefer older reads. Stop as soon as the pressure is relieved.
  for (const { index, name, length } of tools) {
    if (tokens <= target || index >= protectFrom) break
    if (length <= threshold) continue
    const text = messages[index].content
    if (typeof text !== 'string') continue
    const marker = `\n...[已裁剪旧工具 ${name} 输出 ${length - head - tail} 字符，检索原文用 search_chat_history(query="关键词", includeTools=true)]...\n`
    if (replace(index, headTail(text, head, tail, marker))) softTrimmedCount++
  }

  for (const { index, name, length } of tools) {
    if (tokens <= target || index >= protectFrom) break
    if (length <= 160 || name === 'memory_write') continue
    if (replace(index, `[旧工具输出已清空: ${name} (${length} 字符)，检索原文用 search_chat_history(query="关键词", includeTools=true)]`)) {
      hardClearedCount++
    }
  }

  // A single result in the current turn can dwarf the whole window. Preserve
  // smaller receipts and as much of the large result's head and tail as fits.
  if (tokens > budget) {
    const marker = '\n...[工具输出超出上下文预算，已裁剪]...\n'
    const markerTokens = estimateTextTokens(marker)
    const largestFirst = tools
      .map(({ index }) => ({ index, size: sizes.get(messages[index])! }))
      .sort((a, b) => b.size - a.size)
    for (const { index, size } of largestFirst) {
      if (tokens <= budget) break
      const text = messages[index].content
      if (typeof text !== 'string') continue
      const available = budget - tokens + size
      const compact = compactToolJson(text, available)
      if (compact && replace(index, compact)) {
        softTrimmedCount++
        continue
      }
      const room = available - markerTokens
      if (room <= 0) {
        if (replace(index, '[工具输出已裁剪]')) hardClearedCount++
        continue
      }
      // Estimate from this result's density. If its edges are more CJK-heavy
      // than its middle, the estimator's conservative 1.5 chars/token still fits.
      const trim = (chars: number) => headTail(text, Math.ceil(chars * 0.6), Math.floor(chars * 0.4), marker)
      let next = trim(Math.floor(room * text.length / size))
      if (estimateTextTokens(next) > available) next = trim(Math.floor(room * 1.5))
      if (replace(index, next)) softTrimmedCount++
    }
  }

  return { messages, tokens, softTrimmedCount, hardClearedCount }
}
