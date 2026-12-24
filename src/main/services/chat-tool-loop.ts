import { getLocale, t } from '../../shared/i18n'
import type { TaskChatProgressEvent, TaskChatToolStep } from '../../shared/types'
import {
  executeCalCodeTool,
  formatToolDisplayLabel,
  type ToolExecutionContext
} from './calcode-tools'
import { stripInternalMessageFields } from './context-pruner'
import {
  callChatCompletion,
  extractChoiceText,
  parseToolBatch,
  type OpenAiChatCompletionResponse,
  type OpenAiChatMessage,
  type OpenAiToolCall,
  type OpenAiToolDefinition
} from './openai-client'

const MAX_TOOL_ROUNDS = 10
const API_REQUEST_TIMEOUT_MS = 60_000

export interface BufferedTranscriptEntry {
  role: 'user' | 'assistant' | 'tool'
  content: string | null
  toolCalls?: OpenAiToolCall[]
  toolCallId?: string | null
  toolName?: string | null
  createdAt: number
}

export interface ToolLoopResult {
  finalReply: string
  toolTrace: TaskChatToolStep[]
  latestPromptTokens: number
  memoryWrites: number
  transcriptEntries: BufferedTranscriptEntry[]
}

export async function runCalCodeToolLoop(params: {
  creds?: { baseUrl: string; model: string; apiKey: string }
  callCompletion?: (input: {
    messages: OpenAiChatMessage[]
    tools: ReadonlyArray<OpenAiToolDefinition>
    toolChoice: 'auto' | 'none'
    round: number
    signal: AbortSignal
    onTextDelta?: (delta: string) => void
  }) => Promise<OpenAiChatCompletionResponse>
  sessionHeaderId: string
  tools: ReadonlyArray<OpenAiToolDefinition>
  messages: OpenAiChatMessage[]
  ctx: ToolExecutionContext
  abortSignal: AbortSignal
  prepareWire: (
    messages: OpenAiChatMessage[]
  ) => Promise<{ messages: OpenAiChatMessage[]; estimatedTokens: number; fits: boolean }>
  now: () => number
  fetchFn?: typeof fetch
  onProgress?: (event: TaskChatProgressEvent) => void
  includeWorkTaskReceipts?: boolean
}): Promise<ToolLoopResult> {
  const { ctx, abortSignal, now } = params
  const toolTrace: TaskChatToolStep[] = []
  const transcriptEntries: BufferedTranscriptEntry[] = []
  let finalReply = ''
  let latestPromptTokens = 0
  let memoryWrites = 0

  // Follow EventKit ID changes until the turn commits. A turn can touch the same
  // event several times, or push multiple drafts out of order.
  const migratedIds = new Map<string, string>()
  const stopTrackingIds = ctx.cache.onCalendarEventIdChanged((from, saved) => {
    const { eventId, baseEventId, occurrenceAt } = saved
    for (const action of ctx.calendarActions) {
      if (action.eventId === from) action.eventId = eventId
    }
    for (const undo of ctx.undoEntries) {
      if (undo.eventId === from) Object.assign(undo, { eventId, baseEventId, occurrenceAt })
    }
    ctx.createdCalendarEventIds = ctx.createdCalendarEventIds?.map(id => id === from ? eventId : id)
    for (const [original, current] of migratedIds) {
      if (current === from) migratedIds.set(original, eventId)
    }
    migratedIds.set(from, eventId)
  })

  try {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      if (abortSignal.aborted) {
        throw new Error(t('已手动停止本次对话'))
      }

      const wire = await params.prepareWire(params.messages)
      if (!wire.fits) {
        throw new Error(t('本轮内容超出上下文预算，请缩短输入或用 /new 开启新段。历史记录仍可检索。'))
      }
      abortSignal.throwIfAborted()

      const wireMessages = stripInternalMessageFields(wire.messages)
      const toolChoice = round === MAX_TOOL_ROUNDS - 1 ? 'none' : 'auto'
      let roundStreamedText = false
      const handleDelta = params.onProgress
        ? (delta: string) => {
            if (delta) {
              roundStreamedText = true
              params.onProgress?.({ kind: 'stream_delta', delta })
            }
          }
        : undefined
      const payload = params.callCompletion
        ? await params.callCompletion({
            messages: wireMessages,
            tools: params.tools,
            toolChoice,
            round,
            signal: abortSignal,
            onTextDelta: handleDelta
          })
        : await callChatCompletion({
            baseUrl: params.creds!.baseUrl,
            model: params.creds!.model,
            apiKey: params.creds!.apiKey,
            sessionId: params.sessionHeaderId,
            messages: wireMessages,
            tools: params.tools,
            toolChoice,
            temperature: 0.2,
            timeoutMs: API_REQUEST_TIMEOUT_MS,
            signal: abortSignal,
            fetchFn: params.fetchFn,
            onTextDelta: handleDelta
          })

      if (payload.usage?.prompt_tokens && payload.usage.prompt_tokens > 0) {
        latestPromptTokens = payload.usage.prompt_tokens
      } else {
        latestPromptTokens = wire.estimatedTokens
      }

      abortSignal.throwIfAborted()
      const choice = payload.choices?.[0]
      const assistantMsg = choice?.message
      const contentText = extractChoiceText(payload)
      if (
        !assistantMsg ||
        (assistantMsg.content != null &&
          typeof assistantMsg.content !== 'string' &&
          !Array.isArray(assistantMsg.content))
      ) {
        throw new Error(t('大模型返回格式异常（缺少回复）'))
      }
      if (choice.finish_reason === 'length' && !assistantMsg.tool_calls?.length && contentText) {
        finalReply = t('{0}\n\n（回复达到长度上限，内容可能不完整。）', contentText)
        break
      }
      const batch = parseToolBatch(choice, round)
      if (batch.length === 0) {
        finalReply = contentText
        break
      }
      if (round === MAX_TOOL_ROUNDS - 1) {
        throw new Error(t('已达到本轮工具调用上限，未执行额外操作'))
      }

      // Reset any intermediate pre-tool streamed preamble before running local tools
      if (roundStreamedText) {
        params.onProgress?.({ kind: 'stream_reset' })
      }

      params.messages.push({
        role: 'assistant',
        content: contentText || null,
        tool_calls: batch.map(item => item.call)
      })
      const completedCalls: OpenAiToolCall[] = []
      const requestedAt = now()

      for (const { call: tc, args } of batch) {
        if (abortSignal.aborted) {
          throw new Error(t('已手动停止本次对话'))
        }
        const callId = tc.id
        const toolName = tc.function.name
        if ((toolName === 'update_calendar_event' || toolName === 'delete_calendar_event') && typeof args.eventId === 'string') {
          args.eventId = migratedIds.get(args.eventId.trim()) ?? args.eventId
        }
        const label = formatToolDisplayLabel(toolName, args)

        params.onProgress?.({ kind: 'tool_start', toolName, label })
        const outcome = await executeCalCodeTool(toolName, args, ctx)
        if (toolName === 'memory_write' && outcome.ok && (outcome.result as { changed?: boolean }).changed) {
          memoryWrites++
        }
        toolTrace.push({ name: toolName, label, ok: outcome.ok })
        params.onProgress?.({ kind: 'tool_done', toolName, label, ok: outcome.ok })

        const serializedResult = JSON.stringify(outcome.result)
        if (completedCalls.length === 0) {
          transcriptEntries.push({
            role: 'assistant',
            content: extractChoiceText(payload) || null,
            toolCalls: completedCalls,
            createdAt: requestedAt
          })
        }
        completedCalls.push(tc)
        params.messages.push({
          role: 'tool',
          tool_call_id: callId,
          content: serializedResult,
          _toolName: toolName
        })
        transcriptEntries.push({
          role: 'tool',
          content: serializedResult,
          toolCallId: callId,
          toolName,
          createdAt: now()
        })
      }
    }
  } catch (err) {
    const stopped = abortSignal.aborted
    const receipts: string[] = []
    if (ctx.undoEntries.length) receipts.push(t('已保存 {0} 项日历更改，可在下方撤销', ctx.undoEntries.length))
    if (memoryWrites) receipts.push(t('已保存 {0} 项记忆更改', memoryWrites))
    if (params.includeWorkTaskReceipts && ctx.createdCalendarEventIds?.length && receipts.length === 0) {
    receipts.push(t('已保存任务更改'))
  }
    if (!receipts.length) {
      if (stopped) throw new Error(t('已手动停止本次对话'))
      throw err
    }
    const reason = stopped ? t('已停止生成') : t('模型请求中断')
    const separator = getLocale() === 'en' ? '. ' : '。'
    finalReply = [reason, ...receipts].join(separator) + separator.trim()
  } finally {
    stopTrackingIds()
    params.onProgress?.({ kind: 'done' })
  }

  if (!finalReply) {
    finalReply =
      ctx.calendarActions.length > 0
        ? t('已完成 {0} 项日历操作。', ctx.calendarActions.length)
        : t('已完成查询，但模型未返回文本总结，请重试。')
  }

  return {
    finalReply,
    toolTrace,
    latestPromptTokens,
    memoryWrites,
    transcriptEntries
  }
}
