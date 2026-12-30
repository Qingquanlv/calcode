import { t } from '../../shared/i18n'
import {
  DEFAULT_CLI_BY_TOOL,
  formatCliToolLabel,
  TOOL_LABELS,
  type AgentLauncherTool
} from '../../shared/agents'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { AgentEffortLevel, TaskChatImageMimeType } from '../../shared/types'
import {
  getDefaultAgentRegistry,
  type AgentProviderRegistry
} from '../providers/agent-registry'
import { buildCliEnv, buildSpawnInvocation, killChildProcessTree, resolveExecutable } from './cli-runtime'
import {
  extractOpenAiMessageText,
  type OpenAiChatCompletionResponse,
  type OpenAiChatMessage,
  type OpenAiToolCall,
  type OpenAiToolDefinition
} from './openai-client'
import { redactSecrets } from './secret-redaction'
import type { SettingsStore } from './settings-store'

const CLI_CHAT_TIMEOUT_MS = 180_000
const MAX_STDERR_BYTES = 2048
const MAX_STDOUT_BYTES = 4 * 1024 * 1024
const TOOL_CALLS_OPEN = '<calcode_tool_calls>'
const TOOL_CALLS_CLOSE = '</calcode_tool_calls>'

export interface CliChatCommandSpec {
  args: string[]
  stdinPayload: string
}

export interface CliChatImageInput {
  path: string
  name: string
  mimeType: TaskChatImageMimeType
  base64?: string
}

export async function hydrateCliChatImagesBase64(
  images: ReadonlyArray<CliChatImageInput>
): Promise<CliChatImageInput[]> {
  return Promise.all(
    images.map(async (img) => {
      if (img.base64) return img
      try {
        return { ...img, base64: (await readFile(img.path)).toString('base64') }
      } catch {
        throw new Error(t('附带的图片文件已丢失或无效，请移除后重试'))
      }
    })
  )
}

/**
 * Builds non-interactive, session-isolated CLI arguments so Main Chat turns
 * never pollute the user's normal coding sessions on the Gantt board.
 */
export function buildCliChatCommand(
  tool: AgentLauncherTool,
  model: string | undefined,
  prompt: string,
  images?: ReadonlyArray<CliChatImageInput>,
  registry: AgentProviderRegistry = getDefaultAgentRegistry(),
  effort?: AgentEffortLevel | null
): CliChatCommandSpec {
  const provider = registry.require(tool)
  if (!provider.buildChatCommand) {
    throw new Error(`AgentProvider "${tool}" does not support CLI chat`)
  }
  return provider.buildChatCommand({ model, effort, prompt, images })
}

interface JsonSchemaNode {
  type?: string
  enum?: unknown[]
  description?: string
  properties?: Record<string, JsonSchemaNode>
  required?: string[]
  items?: JsonSchemaNode
}

function summarizeSchemaType(spec: JsonSchemaNode, depth = 0): string {
  if (Array.isArray(spec.enum)) {
    return spec.enum.map(String).join('|')
  }
  if (spec.type === 'array' && spec.items) {
    return `array<${summarizeSchemaType(spec.items, depth + 1)}>`
  }
  if (spec.type === 'object' && spec.properties && depth < 2) {
    const req = new Set(spec.required ?? [])
    const fields = Object.entries(spec.properties).map(([k, child]) => {
      const childType = summarizeSchemaType(child, depth + 1)
      return `${k}${req.has(k) ? '*' : ''}:${childType}`
    })
    return `{${fields.join(', ')}}`
  }
  return spec.type ?? 'any'
}

function summarizeToolSchema(tool: OpenAiToolDefinition): string {
  const params = tool.function.parameters as JsonSchemaNode
  const required = new Set(params.required ?? [])
  const propList = Object.entries(params.properties ?? {}).map(([key, spec]) => {
    const typeHint = summarizeSchemaType(spec, 0)
    const desc = spec.description?.trim()
    const descHint = desc ? `(${desc.slice(0, 60)})` : ''
    return `${key}${required.has(key) ? '*' : ''}:${typeHint}${descHint}`
  })
  return `- ${tool.function.name}(${propList.join(', ')}): ${tool.function.description}`
}

/**
 * Formats conversation history and CalCode local tools into a single clean prompt
 * that works identically across all local CLI agents (Codex / Claude / AGY CLI / OpenCode / DSH).
 */
export function formatCliChatPrompt(params: {
  messages: ReadonlyArray<OpenAiChatMessage>
  tools: ReadonlyArray<OpenAiToolDefinition>
  toolChoice: 'auto' | 'none'
}): string {
  const sections: string[] = []
  const systemMsgs = params.messages
    .filter((m) => m.role === 'system')
    .map((m) => extractOpenAiMessageText(m.content))
    .filter((text) => text.length > 0)
  if (systemMsgs.length > 0) {
    sections.push(
      '<system_instructions>',
      systemMsgs.map((text) => redactSecrets(text)).join('\n\n'),
      '</system_instructions>'
    )
  }

  if (params.tools.length > 0 && params.toolChoice !== 'none') {
    sections.push(
      '',
      '<calcode_tools>',
      '你可以通过输出以下 XML 标签来调用 CalCode 本地工具（不需要使用本地 shell 或文件工具）：',
      `${TOOL_CALLS_OPEN}`,
      '[{"name":"工具名","arguments":{...}}]',
      `${TOOL_CALLS_CLOSE}`,
      '规则：',
      '1. 如需调用一个或多个工具，整条回复只输出上述标签和合法 JSON 数组，不要夹杂解释文字。',
      '2. 收到 <tool_result> 后可继续调用工具，或直接用自然语言回复用户（不要再输出该标签）。',
      '3. 带 * 的参数为必填项。可用工具列表：',
      ...params.tools.map(summarizeToolSchema),
      '</calcode_tools>'
    )
  } else {
    sections.push(
      '',
      '请直接用自然语言 Markdown 回复用户，不要输出任何工具调用标签。'
    )
  }

  sections.push('', '<conversation>')
  for (const msg of params.messages) {
    if (msg.role === 'system') continue
    if (msg.role === 'user') {
      sections.push(`[USER]\n${redactSecrets(extractOpenAiMessageText(msg.content))}`)
    } else if (msg.role === 'assistant') {
      const parts: string[] = []
      const assistantText = extractOpenAiMessageText(msg.content)
      if (assistantText) parts.push(redactSecrets(assistantText))
      if (msg.tool_calls && msg.tool_calls.length > 0) {
        const serialized = msg.tool_calls.map((tc) => {
          let parsedArgs: unknown = {}
          try {
            parsedArgs = JSON.parse(tc.function.arguments || '{}')
          } catch {
            parsedArgs = {}
          }
          return { name: tc.function.name, arguments: parsedArgs }
        })
        parts.push(`${TOOL_CALLS_OPEN}\n${JSON.stringify(serialized)}\n${TOOL_CALLS_CLOSE}`)
      }
      sections.push(`[ASSISTANT]\n${parts.join('\n')}`)
    } else if (msg.role === 'tool') {
      sections.push(
        `<tool_result name="${msg._toolName ?? ''}" call_id="${msg.tool_call_id ?? ''}">\n${redactSecrets(extractOpenAiMessageText(msg.content))}\n</tool_result>`
      )
    }
  }
  sections.push('</conversation>', '', '请基于以上上下文继续回复：')

  return sections.join('\n')
}

/** Parses stdout from each CLI's structured JSON / text output into plain assistant text. */
export function parseCliStdout(
  tool: AgentLauncherTool,
  stdout: string,
  options?: { claudeStreamJson?: boolean },
  registry: AgentProviderRegistry = getDefaultAgentRegistry()
): { text: string; promptTokens?: number; errorText?: string } {
  const provider = registry.require(tool)
  if (!provider.parseStdout) {
    return { text: stdout.trim() }
  }
  return provider.parseStdout(stdout, options)
}

/** Extracts valid CalCode tool calls if the CLI replied with `<calcode_tool_calls>[...]</calcode_tool_calls>`. */
export function parseCalCodeToolCallsFromText(
  text: string,
  allowedToolNames: ReadonlySet<string>,
  round: number
): OpenAiToolCall[] | null {
  // Require the tool-call envelope to close the reply (ignoring trailing whitespace) and start at
  // the start of a line so quoted `<calcode_tool_calls>` examples embedded inline in prose never hijack parsing.
  const trimmed = text.trim()
  if (!trimmed.endsWith(TOOL_CALLS_CLOSE)) return null
  const openIdx = trimmed.lastIndexOf(TOOL_CALLS_OPEN)
  if (openIdx < 0) return null
  if (openIdx > 0 && trimmed[openIdx - 1] !== '\n') return null
  const jsonBody = trimmed
    .slice(openIdx + TOOL_CALLS_OPEN.length, trimmed.length - TOOL_CALLS_CLOSE.length)
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  if (!jsonBody) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonBody)
  } catch {
    return null
  }
  const list = Array.isArray(parsed) ? parsed : [parsed]
  const calls: OpenAiToolCall[] = []
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i]
    if (!entry || typeof entry !== 'object') continue
    const rec = entry as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    if (!name || !allowedToolNames.has(name)) continue
    const rawArgs = rec.arguments
    const argsObj =
      rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? rawArgs
        : {}
    calls.push({
      id: `cli-call-${round}-${i}`,
      type: 'function',
      function: {
        name,
        arguments: JSON.stringify(argsObj)
      }
    })
  }
  return calls.length > 0 ? calls : null
}

/**
 * Buffers a small lookahead window while streaming CLI text so `<calcode_tool_calls>`
 * XML envelopes never flash raw tool JSON in the user's live chat stream.
 */
export function createCliStreamGate(onTextDelta?: (delta: string) => void) {
  let pending = ''
  let blocked = false
  const holdLen = TOOL_CALLS_OPEN.length

  return {
    push(piece: string) {
      if (!onTextDelta || !piece || blocked) return
      pending += piece
      const openIdx = pending.indexOf(TOOL_CALLS_OPEN)
      if (openIdx >= 0) {
        const before = pending.slice(0, openIdx)
        if (before) onTextDelta(before)
        pending = ''
        blocked = true
        return
      }
      if (pending.length > holdLen) {
        const safe = pending.slice(0, pending.length - holdLen)
        pending = pending.slice(pending.length - holdLen)
        onTextDelta(safe)
      }
    },
    flush() {
      if (!onTextDelta || blocked || !pending) return
      if (!pending.includes(TOOL_CALLS_OPEN)) {
        onTextDelta(pending)
      }
      pending = ''
    }
  }
}

function extractCliLineStreamDelta(
  tool: AgentLauncherTool,
  rawLine: string,
  registry: AgentProviderRegistry = getDefaultAgentRegistry()
): string {
  return registry.require(tool).extractStreamDelta?.(rawLine) ?? ''
}

const MAX_AGY_ERROR_DETAIL_CHARS = 180

function extractAgyErrorDetail(raw?: string): string {
  if (!raw) return ''
  const stripped = raw.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
  const candidates = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^warning:/i.test(line))
  if (candidates.length === 0) return ''
  const picked = candidates.find((line) => /^error:/i.test(line)) ?? candidates[0]
  const clean = redactSecrets(picked).replace(/\s+/g, ' ').trim()
  if (clean.length <= MAX_AGY_ERROR_DETAIL_CHARS) return clean
  return `${clean.slice(0, MAX_AGY_ERROR_DETAIL_CHARS - 1).trimEnd()}…`
}

/** AGY CLI deltas are provisional. Both the final result and the process exit can signal failure. */
export function agyChatError(
  exitCode: number | null,
  resultFailed: boolean,
  detail?: string
): string | undefined {
  if (exitCode === 0 && !resultFailed) return
  const cleanDetail = extractAgyErrorDetail(detail)
  if (cleanDetail) {
    return exitCode
      ? t('AGY CLI 回复已中断（exit {0}）：{1}', exitCode, cleanDetail)
      : t('AGY CLI 回复已中断：{0}', cleanDetail)
  }
  return exitCode
    ? t('AGY CLI 回复已中断（exit {0}），请重试', exitCode)
    : t('AGY CLI 回复已中断，请重试')
}

export async function callCliChatCompletion(params: {
  tool: AgentLauncherTool
  model?: string
  effort?: AgentEffortLevel | null
  settingsStore: SettingsStore
  messages: ReadonlyArray<OpenAiChatMessage>
  tools: ReadonlyArray<OpenAiToolDefinition>
  toolChoice: 'auto' | 'none'
  round: number
  signal: AbortSignal
  timeoutMs?: number
  images?: ReadonlyArray<CliChatImageInput>
  onTextDelta?: (delta: string) => void
}): Promise<OpenAiChatCompletionResponse> {
  const { tool, model, effort, settingsStore, messages, tools, toolChoice, round, signal, images } = params
  if (signal.aborted) {
    throw new Error(t('已手动停止本次对话'))
  }

  const agentSettings = settingsStore.getAgentSettings()
  if (agentSettings.enabledAgents[tool] === false) {
    throw new Error(t('{0} 已在「应用设置 → 智能体」中停用', TOOL_LABELS[tool]))
  }
  const cmdName = agentSettings.agentCommands[tool] || DEFAULT_CLI_BY_TOOL[tool]
  const executable = resolveExecutable(cmdName)
  if (!executable) {
    throw new Error(t('未检测到 {0}，请在「设置 → 智能体」检查路径配置', formatCliToolLabel(tool)))
  }

  const effectiveImages =
    tool === 'claude-code' && images && images.length > 0 && images.some((img) => !img.base64)
      ? await hydrateCliChatImagesBase64(images)
      : images
  const prompt = formatCliChatPrompt({ messages, tools, toolChoice })
  const spec = buildCliChatCommand(tool, model, prompt, effectiveImages, undefined, effort)
  const isClaudeStreamJson = tool === 'claude-code' && Boolean(effectiveImages && effectiveImages.length > 0)

  const { stdout, stdoutTruncated, stderr, exitCode, timedOut, aborted } = await new Promise<{
    stdout: string
    stdoutTruncated: boolean
    stderr: string
    exitCode: number | null
    timedOut: boolean
    aborted: boolean
  }>((resolve, reject) => {
    const invocation = buildSpawnInvocation(executable, spec.args)
    const child = spawn(invocation.command, invocation.args, {
      cwd: homedir(),
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      env: buildCliEnv(),
      stdio: ['pipe', 'pipe', 'pipe']
    })

    let stdoutBuf = ''
    let stdoutTruncated = false
    let stderrBuf = ''
    let settled = false
    let wasTimedOut = false
    let wasAborted = false

    let killTimer: ReturnType<typeof setTimeout> | null = null
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    const idleTimeoutMs = params.timeoutMs ?? CLI_CHAT_TIMEOUT_MS

    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
    }

    const cleanup = () => {
      clearIdleTimer()
      if (killTimer) clearTimeout(killTimer)
      signal.removeEventListener('abort', onAbort)
    }

    const killChild = () => {
      killChildProcessTree(child, 'SIGTERM')
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (child.exitCode === null && !child.killed) {
            killChildProcessTree(child, 'SIGKILL')
          }
        }, 2000)
      }
    }

    const armIdleTimer = () => {
      clearIdleTimer()
      idleTimer = setTimeout(() => {
        wasTimedOut = true
        killChild()
      }, idleTimeoutMs)
      idleTimer.unref?.()
    }

    const onAbort = () => {
      wasAborted = true
      killChild()
    }
    signal.addEventListener('abort', onAbort, { once: true })

    armIdleTimer()

    const streamGate = createCliStreamGate(params.onTextDelta)
    let lineRemainder = ''
    let sawClaudeDelta = false

    const emitStreamLine = (rawLine: string) => {
      if (isClaudeStreamJson) {
        const trimmed = rawLine.trim()
        if (!trimmed.startsWith('{')) return
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>
          if (obj.type === 'assistant' && sawClaudeDelta) return
          const piece = extractCliLineStreamDelta('claude-code', rawLine)
          if (piece) {
            if (obj.type === 'content_block_delta') sawClaudeDelta = true
            streamGate.push(piece)
          }
        } catch {
          // Ignore partial/non-JSON line
        }
        return
      }
      const piece = extractCliLineStreamDelta(tool, rawLine)
      if (piece) streamGate.push(piece)
    }

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (chunk) armIdleTimer()
      if (stdoutBuf.length + chunk.length > MAX_STDOUT_BYTES) stdoutTruncated = true
      if (stdoutBuf.length < MAX_STDOUT_BYTES) {
        stdoutBuf += chunk.slice(0, MAX_STDOUT_BYTES - stdoutBuf.length)
      }
      if (params.onTextDelta) {
        if (tool === 'claude-code' && !isClaudeStreamJson) {
          streamGate.push(chunk)
        } else {
          lineRemainder += chunk
          let nl = lineRemainder.indexOf('\n')
          while (nl >= 0) {
            const oneLine = lineRemainder.slice(0, nl)
            lineRemainder = lineRemainder.slice(nl + 1)
            emitStreamLine(oneLine)
            nl = lineRemainder.indexOf('\n')
          }
        }
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (chunk) armIdleTimer()
      if (stderrBuf.length < MAX_STDERR_BYTES) {
        stderrBuf += chunk.slice(0, MAX_STDERR_BYTES - stderrBuf.length)
      }
    })
    child.on('error', () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(t('无法启动 {0}，请检查 CLI 路径和执行权限', TOOL_LABELS[tool])))
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (params.onTextDelta && (tool !== 'claude-code' || isClaudeStreamJson) && lineRemainder.trim()) {
        emitStreamLine(lineRemainder)
      }
      streamGate.flush()
      resolve({
        stdout: stdoutBuf,
        stdoutTruncated,
        stderr: stderrBuf,
        exitCode: code,
        timedOut: wasTimedOut,
        aborted: wasAborted
      })
    })
    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits early
    })
    child.stdin.end(spec.stdinPayload)
  })

  if (aborted || signal.aborted) {
    throw new Error(t('已手动停止本次对话'))
  }
  if (timedOut) {
    throw new Error(t('{0} 响应超时，请稍后重试', TOOL_LABELS[tool]))
  }
  // A truncated stream can lose the final result, including an ERROR with exit 0.
  if (stdoutTruncated) {
    if (tool === 'agy') {
      throw new Error(t('AGY CLI 输出过长，回复已中断，请缩小请求范围后重试'))
    }
    throw new Error(t('{0} 输出过长，回复已中断，请缩小请求范围后重试', TOOL_LABELS[tool]))
  }

  const parsed = parseCliStdout(tool, stdout, { claudeStreamJson: isClaudeStreamJson })
  if (tool === 'agy') {
    const rawReason = parsed.errorText || stderr
    const error = agyChatError(exitCode, Boolean(parsed.errorText), rawReason)
    if (error) {
      const diag = extractAgyErrorDetail(rawReason)
      console.warn(
        `[calcode] AGY CLI chat failed (exit=${exitCode ?? 'null'}${diag ? `): ${diag}` : ')'}`
      )
      throw new Error(error)
    }
  } else if (exitCode !== 0 || parsed.errorText) {
    const rawReason = parsed.errorText || stderr
    if (
      tool === 'claude-code' &&
      /authentication_failed|oauth.*expired|failed to authenticate|\b401\b/i.test(rawReason)
    ) {
      throw new Error(t('Claude Code 登录态已过期，请在终端执行 claude auth login 重新登录后重试'))
    }
    if (exitCode === 0) {
      throw new Error(t('{0} 执行失败，请检查原客户端登录状态', TOOL_LABELS[tool]))
    }
    throw new Error(
      t('{0} 执行失败 (exit {1})，请检查原客户端登录状态', TOOL_LABELS[tool], exitCode ?? '—')
    )
  }

  if (!parsed.text) {
    throw new Error(t('{0} 未返回回复内容，请重试', TOOL_LABELS[tool]))
  }

  const allowedNames = new Set(tools.map((toolDef) => toolDef.function.name))
  const toolCalls =
    toolChoice !== 'none'
      ? parseCalCodeToolCallsFromText(parsed.text, allowedNames, round)
      : null

  return {
    usage: parsed.promptTokens ? { prompt_tokens: parsed.promptTokens } : undefined,
    choices: [
      {
        finish_reason: toolCalls ? 'tool_calls' : 'stop',
        message: toolCalls
          ? { role: 'assistant', content: null, tool_calls: toolCalls }
          : { role: 'assistant', content: parsed.text }
      }
    ]
  }
}
