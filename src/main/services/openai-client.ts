import { t } from '../../shared/i18n'
import { redactSecrets } from './secret-redaction'

const APP_USER_AGENT = 'calcode/1.0.0'

export interface OpenAiToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    arguments: string
  }
}

export type OpenAiContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }

export interface OpenAiChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string | OpenAiContentPart[] | null
  tool_call_id?: string
  tool_calls?: OpenAiToolCall[]
  /** Internal metadata stripped before sending to LLM API */
  _toolName?: string
}

export function extractOpenAiMessageText(content: OpenAiChatMessage['content']): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && part.type === 'text' && typeof part.text === 'string' ? part.text : ''))
      .join('')
  }
  return ''
}

function serializeRedactedBody(body: Record<string, unknown> | undefined): string {
  // Keep image_url.url untouched so secret patterns cannot corrupt base64 image payloads.
  return JSON.stringify(body, (key, value) =>
    typeof value === 'string' && (key === 'content' || key === 'arguments' || key === 'text')
      ? redactSecrets(value)
      : value
  )
}

function requestHasImageContent(body: Record<string, unknown> | undefined): boolean {
  const messages = body?.messages
  if (!Array.isArray(messages)) return false
  return messages.some((msg) => {
    if (!msg || typeof msg !== 'object') return false
    const content = (msg as { content?: unknown }).content
    if (!Array.isArray(content)) return false
    return content.some(
      (part) => part && typeof part === 'object' && (part as { type?: unknown }).type === 'image_url'
    )
  })
}

function buildModelHttpError(status: number, hasImages: boolean): Error {
  const hint =
    status === 401 || status === 403
      ? t('请检查 API Key 和模型访问权限')
      : status === 429
        ? t('请检查请求限额，稍后再试')
        : status >= 500
          ? t('模型服务暂时不可用，请稍后重试')
          : (status === 400 || status === 422) && hasImages
            ? t('请检查模型名称和接口地址；若该模型不支持图片输入（Vision），请切换至支持视觉的模型或移除图片后重试')
            : t('请检查模型名称和接口地址')
  return new Error(`HTTP ${status} · ${hint}`)
}

export interface OpenAiToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

export interface OpenAiChatCompletionChoice {
  finish_reason?: string | null
  message?: {
    role?: string
    content?: string | Array<{ type?: string; text?: string }> | null
    tool_calls?: Array<{
      id?: string
      type?: string
      function?: {
        name?: string
        arguments?: string
      }
    }>
  }
}

export interface OpenAiChatCompletionResponse {
  usage?: {
    prompt_tokens?: number
    completion_tokens?: number
    total_tokens?: number
  }
  choices?: OpenAiChatCompletionChoice[]
}

// Provider bodies, status text and parser errors can echo credentials or private prompts.
export async function fetchModelJson<T>(
  fetchFn: typeof fetch,
  endpoint: string,
  init: Omit<RequestInit, 'body'> & { body?: Record<string, unknown> }
): Promise<T> {
  let response: Response
  const hasImages = requestHasImageContent(init.body)
  try {
    // A 307/308 can forward the conversation even if Authorization is stripped.
    const { body, ...options } = init
    response = await fetchFn(endpoint, {
      ...options,
      redirect: 'error',
      body: serializeRedactedBody(body)
    })
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error(t('LLM 请求超时，请检查接口地址或网络状态'))
    }
    throw new Error(t('无法连接模型服务，请检查接口地址和网络状态'))
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw buildModelHttpError(response.status, hasImages)
  }
  try {
    const payload = await response.json()
    if (payload && typeof payload === 'object') return payload as T
  } catch {
    if (init.signal?.aborted) throw new Error(t('LLM 请求超时，请检查接口地址或网络状态'))
  }
  throw new Error(t('模型服务未返回有效 JSON，请检查接口地址'))
}

/**
 * Detects OpenCode inference / Console Go / Zen endpoints (e.g. https://opencode.ai/zen/go/v1)
 * which require a stable `x-opencode-session` header per conversation for routing & prompt caching.
 */
function isOpenCodeEndpoint(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase()
    return hostname === 'opencode.ai' || hostname.endsWith('.opencode.ai')
  } catch {
    return false
  }
}

export function buildOpenAiHeaders(params: {
  baseUrl: string
  apiKey: string
  sessionId?: string
}): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${params.apiKey}`,
    'User-Agent': APP_USER_AGENT
  }

  if (isOpenCodeEndpoint(params.baseUrl)) {
    headers['x-opencode-session'] = params.sessionId?.trim() || 'calcode-main-session'
  }

  return headers
}

async function parseSseChatCompletionStream(
  response: Response,
  signal?: AbortSignal,
  onTextDelta?: (delta: string) => void
): Promise<OpenAiChatCompletionResponse> {
  if (!response.body) {
    throw new Error(t('模型服务未返回有效 JSON，请检查接口地址'))
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let fullContent = ''
  let finishReason: string | null = null
  let usage: OpenAiChatCompletionResponse['usage']
  let sawValidChunk = false
  let sawDone = false
  let sawStreamError = false
  const toolCallsMap = new Map<
    number,
    { id: string; type: string; function: { name: string; arguments: string } }
  >()

  const extractDeltaText = (raw: unknown): string => {
    if (typeof raw === 'string') return raw
    if (Array.isArray(raw)) {
      return raw
        .map((part) =>
          part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
            ? (part as { text: string }).text
            : ''
        )
        .join('')
    }
    return ''
  }

  const processLine = (rawLine: string): boolean => {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('data:')) return false
    const dataStr = trimmed.slice(5).trim()
    if (!dataStr) return false
    if (dataStr === '[DONE]') {
      sawDone = true
      return true
    }

    let chunk: Record<string, unknown>
    try {
      const parsed = JSON.parse(dataStr)
      if (!parsed || typeof parsed !== 'object') return false
      chunk = parsed as Record<string, unknown>
    } catch {
      return false
    }

    if (chunk.error) {
      sawStreamError = true
      return true
    }

    sawValidChunk = true
    if (chunk.usage && typeof chunk.usage === 'object') {
      usage = chunk.usage as OpenAiChatCompletionResponse['usage']
    }
    const choices = Array.isArray(chunk.choices) ? chunk.choices : []
    const choice = choices[0] as Record<string, unknown> | undefined
    if (!choice) return false

    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      finishReason = choice.finish_reason
    }
    const delta = (choice.delta ?? choice.message) as Record<string, unknown> | undefined
    if (!delta || typeof delta !== 'object') return false

    const textPiece = extractDeltaText(delta.content)
    if (textPiece) {
      fullContent += textPiece
      onTextDelta?.(textPiece)
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const rawTc of delta.tool_calls) {
        if (!rawTc || typeof rawTc !== 'object') continue
        const tc = rawTc as {
          index?: number
          id?: string
          type?: string
          function?: { name?: string; arguments?: string }
        }
        const idx = typeof tc.index === 'number' ? tc.index : 0
        const existing = toolCallsMap.get(idx) ?? {
          id: '',
          type: 'function',
          function: { name: '', arguments: '' }
        }
        if (typeof tc.id === 'string' && tc.id) existing.id = tc.id
        if (typeof tc.type === 'string' && tc.type) existing.type = tc.type
        if (typeof tc.function?.name === 'string' && tc.function.name) {
          existing.function.name += tc.function.name
        }
        if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
          existing.function.arguments += tc.function.arguments
        }
        toolCallsMap.set(idx, existing)
      }
    }
    return false
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nlIdx = buffer.indexOf('\n')
      while (nlIdx >= 0) {
        const line = buffer.slice(0, nlIdx)
        buffer = buffer.slice(nlIdx + 1)
        if (processLine(line)) {
          await reader.cancel().catch(() => {})
          nlIdx = -1
          buffer = ''
          break
        }
        nlIdx = buffer.indexOf('\n')
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      for (const rem of buffer.split('\n')) {
        if (processLine(rem)) break
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {})
    if (signal?.aborted || (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError'))) {
      throw new Error(t('LLM 请求超时，请检查接口地址或网络状态'))
    }
    throw err
  }

  if (sawStreamError) {
    throw new Error(t('模型服务返回错误，请稍后重试'))
  }

  if (!sawValidChunk) {
    throw new Error(t('模型服务未返回有效 JSON，请检查接口地址'))
  }

  if (!sawDone && !finishReason) {
    throw new Error(t('模型回复连接中断，请重试'))
  }

  const assembledToolCalls =
    toolCallsMap.size > 0
      ? [...toolCallsMap.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, v]) => v)
      : undefined

  return {
    ...(usage ? { usage } : {}),
    choices: [
      {
        finish_reason: finishReason ?? (assembledToolCalls ? 'tool_calls' : 'stop'),
        message: {
          role: 'assistant',
          content: fullContent || (assembledToolCalls ? null : ''),
          ...(assembledToolCalls ? { tool_calls: assembledToolCalls } : {})
        }
      }
    ]
  }
}

export type OpenAiToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | {
      type: 'function'
      function: {
        name: string
      }
    }

/**
 * Resolves the default `fetch` implementation for LLM requests.
 * Inside a ready Electron main process, `electron.net.fetch` automatically honors
 * OS system proxy settings (Windows WinINET / PAC / registry and macOS system proxy).
 */
export function resolveDefaultFetch(): typeof fetch | undefined {
  if (process.versions?.electron && typeof require === 'function') {
    try {
      const electronMod = require('electron') as {
        app?: { isReady?: () => boolean }
        net?: { fetch?: typeof fetch }
      }
      if (electronMod?.app?.isReady?.() && typeof electronMod?.net?.fetch === 'function') {
        return electronMod.net.fetch.bind(electronMod.net)
      }
    } catch {
      // Fall back to Node global fetch outside Electron runtime
    }
  }
  return globalThis.fetch
}

export async function callChatCompletion(params: {
  baseUrl: string
  model: string
  apiKey: string
  messages: ReadonlyArray<Omit<OpenAiChatMessage, '_toolName'>>
  tools?: ReadonlyArray<OpenAiToolDefinition>
  toolChoice?: OpenAiToolChoice
  temperature?: number
  maxTokens?: number
  sessionId?: string
  timeoutMs?: number
  signal?: AbortSignal
  fetchFn?: typeof fetch
  onTextDelta?: (delta: string) => void
}): Promise<OpenAiChatCompletionResponse> {
  const fetchFn = params.fetchFn ?? resolveDefaultFetch()
  if (typeof fetchFn !== 'function') {
    throw new Error(t('当前运行环境不支持 fetch 请求'))
  }

  const normalizedBase = params.baseUrl.trim().replace(/\/+$/, '') || 'https://api.openai.com/v1'
  const timeoutSignal = params.timeoutMs ? AbortSignal.timeout(params.timeoutMs) : undefined
  const combinedSignal = params.signal && timeoutSignal
    ? AbortSignal.any([params.signal, timeoutSignal])
    : (params.signal ?? timeoutSignal)

  const wireMessages = params.messages.map((msg) => {
    if (!('_toolName' in msg)) return msg
    const { _toolName: _ignored, ...rest } = msg as OpenAiChatMessage
    return rest
  })
  const body: Record<string, unknown> = {
    model: params.model,
    messages: wireMessages
  }
  if (params.tools) body.tools = params.tools
  if (params.toolChoice !== undefined) body.tool_choice = params.toolChoice
  if (params.temperature !== undefined) body.temperature = params.temperature
  if (params.maxTokens !== undefined) body.max_tokens = params.maxTokens
  if (params.onTextDelta) body.stream = true

  const endpoint = `${normalizedBase}/chat/completions`
  const headers = buildOpenAiHeaders({
    baseUrl: normalizedBase,
    apiKey: params.apiKey,
    sessionId: params.sessionId
  })

  if (!params.onTextDelta) {
    return fetchModelJson<OpenAiChatCompletionResponse>(fetchFn, endpoint, {
      method: 'POST',
      headers,
      body,
      signal: combinedSignal
    })
  }

  let response: Response
  const hasImages = requestHasImageContent(body)
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers,
      signal: combinedSignal,
      redirect: 'error',
      body: serializeRedactedBody(body)
    })
  } catch (err) {
    if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
      throw new Error(t('LLM 请求超时，请检查接口地址或网络状态'))
    }
    throw new Error(t('无法连接模型服务，请检查接口地址和网络状态'))
  }

  if (!response.ok) {
    void response.body?.cancel().catch(() => {})
    throw buildModelHttpError(response.status, hasImages)
  }

  const contentType = (response.headers?.get?.('content-type') ?? '').toLowerCase()
  if (contentType.includes('text/event-stream')) {
    return parseSseChatCompletionStream(response, combinedSignal, params.onTextDelta)
  }

  try {
    const payload = (await response.json()) as OpenAiChatCompletionResponse
    if (payload && typeof payload === 'object') {
      return payload
    }
  } catch {
    if (combinedSignal?.aborted) throw new Error(t('LLM 请求超时，请检查接口地址或网络状态'))
  }
  throw new Error(t('模型服务未返回有效 JSON，请检查接口地址'))
}

export function extractChoiceText(payload: OpenAiChatCompletionResponse): string {
  const raw = payload.choices?.[0]?.message?.content
  if (typeof raw === 'string') return raw.trim()
  if (Array.isArray(raw)) {
    return raw
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join('')
      .trim()
  }
  return ''
}

export function parseJsonFromModel(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace === -1 || lastBrace <= firstBrace) return null
  try {
    const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

// Validate the entire response before running even the first side effect.
// A truncated second call must not make the first write look safe to retry.
export function parseToolBatch(
  choice: OpenAiChatCompletionChoice,
  round: number
): Array<{ call: OpenAiToolCall; args: Record<string, unknown> }> {
  if (choice.finish_reason && !['tool_calls', 'stop'].includes(choice.finish_reason)) {
    throw new Error(t('模型回复未完整返回，请缩小请求范围'))
  }
  const calls = choice.message?.tool_calls ?? []
  if (!Array.isArray(calls)) throw new Error(t('模型返回的工具列表格式无效'))
  const ids = new Set<string>()
  return calls.map((item, index) => {
    const name = item?.function?.name
    const raw = item?.function?.arguments
    if (typeof name !== 'string' || !name.trim() || (item.type && item.type !== 'function')) {
      throw new Error(t('模型返回的工具名称或类型无效，本批操作未执行'))
    }
    const id = item.id?.trim() || `call_${round}_${index}`
    if (ids.has(id)) throw new Error(t('模型返回重复的工具调用 ID，本批操作未执行'))
    ids.add(id)
    if (typeof raw !== 'string') throw new Error(t('工具参数必须为完整的 JSON 字符串，本批操作未执行'))
    let args: unknown
    try {
      args = JSON.parse(raw)
    } catch {
      throw new Error(t('工具参数不是完整的 JSON，本批操作未执行'))
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      throw new Error(t('工具参数必须为对象，本批操作未执行'))
    }
    return {
      call: { id, type: 'function', function: { name, arguments: raw } },
      args: args as Record<string, unknown>
    }
  })
}
