import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  AGENT_DEFAULT_MODEL_ID,
  DEFAULT_CLI_BY_TOOL,
  TOOL_LABELS,
  TOOL_ORDER,
  type ToolType
} from '../../shared/agents'
import { t } from '../../shared/i18n'
import type { RuntimePlatform } from '../../shared/platform'
import { buildSessionCommand, stripControlChars } from '../../shared/session-command'
import type { AgentEffortLevel, OpenNativeAppRequest } from '../../shared/types'
import { createAgyAdapter, createAntigravityAdapter } from '../adapters/antigravity-adapter'
import { createClaudeCodeAdapter } from '../adapters/claude-code-adapter'
import { createCodexAdapter } from '../adapters/codex-adapter'
import { createDeepSeekHarnessAdapter } from '../adapters/deepseek-harness-adapter'
import { createOpenCodeAdapter } from '../adapters/opencode-adapter'
import type { AgentAdapter } from '../adapters/types'
import type {
  AgentChatImageInput,
  AgentLaunchPlan,
  AgentProvider,
  AgentStdoutParseResult
} from './agent-provider'

const MAX_SESSION_TITLE = 80

const ANTIGRAVITY_EFFORTS: AgentEffortLevel[] = ['default', 'low', 'medium', 'high', 'xhigh']
const ANTIGRAVITY_STD_EFFORTS: AgentEffortLevel[] = ['default', 'low', 'medium', 'high']
const ANTIGRAVITY_NO_EFFORT: AgentEffortLevel[] = ['default']

export const AGY_MODEL_EFFORT_LEVELS: Record<string, AgentEffortLevel[]> = {
  'gemini-4-neon': ANTIGRAVITY_EFFORTS,
  'gemini-4-carbon': ANTIGRAVITY_STD_EFFORTS,
  'gemini-helium': ANTIGRAVITY_EFFORTS,
  'gemini-4-hydrogen': ANTIGRAVITY_EFFORTS,
  'claude-opus-5-5': ANTIGRAVITY_STD_EFFORTS,
  'claude-sonnet-5-5': ANTIGRAVITY_STD_EFFORTS,
  'gemini-pro-orchestrator-neon': ANTIGRAVITY_NO_EFFORT,
  'gemini-pro-orchestrator': ANTIGRAVITY_NO_EFFORT
}

const AGY_EFFORT_ORDER: AgentEffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max']
export const AGY_EFFORT_SUFFIX_RE = /^(.+)-(none|low|medium|high|xhigh|max)$/i

const CLAUDE_STREAM_EVENT_TYPES = new Set([
  'system',
  'assistant',
  'content_block_delta',
  'result',
  'user'
])

export function compactLabel(value: string, limit: number): string {
  const clean = value.trim().replace(/\s+/g, ' ')
  if (clean.length <= limit) return clean
  return clean.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…'
}

function clampAgyEffort(
  effort: AgentEffortLevel,
  supported: readonly AgentEffortLevel[]
): AgentEffortLevel | null {
  const concrete: AgentEffortLevel[] = supported.filter((lvl) => lvl !== 'default')
  if (concrete.length === 0) return null
  if (concrete.includes(effort)) return effort
  const idx = AGY_EFFORT_ORDER.indexOf(effort)
  if (idx >= 0) {
    for (let i = idx - 1; i >= 0; i--) {
      if (concrete.includes(AGY_EFFORT_ORDER[i])) return AGY_EFFORT_ORDER[i]
    }
  }
  return concrete[concrete.length - 1]
}

export function resolveAgyModelAndEffort(
  rawModel: string | null | undefined,
  rawEffort: AgentEffortLevel | null | undefined
): { model: string | null; effort: AgentEffortLevel | null } {
  const cleanModel = (rawModel ?? '').trim()
  const cleanEffort = rawEffort && rawEffort !== 'default' ? rawEffort : null

  if (!cleanModel) {
    return {
      model: null,
      effort: cleanEffort ? clampAgyEffort(cleanEffort, ANTIGRAVITY_EFFORTS) : null
    }
  }

  if (/\borchestrator\b/i.test(cleanModel)) {
    return { model: cleanModel, effort: null }
  }

  const suffixMatch = AGY_EFFORT_SUFFIX_RE.exec(cleanModel)
  if (suffixMatch) {
    if (!cleanEffort) {
      return { model: cleanModel, effort: null }
    }
    const base = suffixMatch[1]
    const supported = AGY_MODEL_EFFORT_LEVELS[base.toLowerCase()] ?? ANTIGRAVITY_EFFORTS
    return {
      model: base,
      effort: clampAgyEffort(cleanEffort, supported)
    }
  }

  if (!cleanEffort) {
    return { model: cleanModel, effort: null }
  }

  const supported = AGY_MODEL_EFFORT_LEVELS[cleanModel.toLowerCase()] ?? ANTIGRAVITY_EFFORTS
  return {
    model: cleanModel,
    effort: clampAgyEffort(cleanEffort, supported)
  }
}

export function resolveGitWorktreeMainRepo(cwd?: string | null): string | null {
  if (!cwd) return null
  const gitPath = join(cwd, '.git')
  try {
    if (!existsSync(gitPath) || !statSync(gitPath).isFile()) return null
    const raw = readFileSync(gitPath, 'utf8')
    const match = /^gitdir:\s*(.+)$/im.exec(raw)
    if (!match?.[1]) return null
    const gitDir = resolve(cwd, match[1].trim())
    const normalized = gitDir.replace(/\\/g, '/')
    const markerIdx = normalized.lastIndexOf('/.git/worktrees/')
    if (markerIdx <= 0) return null
    const repoRoot = dirname(dirname(dirname(gitDir)))
    return existsSync(repoRoot) ? repoRoot : null
  } catch {
    return null
  }
}

function appendPathAnnotatedImages(
  text: string,
  images?: ReadonlyArray<AgentChatImageInput>
): string {
  if (!images || images.length === 0) return text
  const notes = images.map((img) => `[用户附带本地图片文件: ${img.path} (${img.name})]`)
  return `${text}\n\n${notes.join('\n')}`
}

function readCliImageBase64Sync(img: AgentChatImageInput): string {
  if (img.base64) return img.base64
  try {
    return readFileSync(img.path).toString('base64')
  } catch {
    throw new Error(t('附带的图片文件已丢失或无效，请移除后重试'))
  }
}

function extractClaudeAssistantMessageText(obj: Record<string, unknown>): string {
  const message = obj.message as Record<string, unknown> | undefined
  if (!Array.isArray(message?.content)) return ''
  return message.content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      const rec = block as Record<string, unknown>
      return rec.type === 'text' && typeof rec.text === 'string' ? rec.text : ''
    })
    .join('')
}

function extractClaudeContentBlockDeltaText(obj: Record<string, unknown>): string {
  if (obj.type !== 'content_block_delta' || !obj.delta || typeof obj.delta !== 'object') {
    return ''
  }
  const delta = obj.delta as Record<string, unknown>
  return delta.type === 'text_delta' && typeof delta.text === 'string' ? delta.text : ''
}

function parseJsonLineObject(rawLine: string): Record<string, unknown> | null {
  const line = rawLine.trim()
  if (!line.startsWith('{')) return null
  try {
    const obj = JSON.parse(line) as Record<string, unknown>
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
    return obj
  } catch {
    return null
  }
}

function pickNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function nonJsonFallback(stdout: string): string {
  return stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => Boolean(l) && !l.startsWith('{'))
    .join('\n')
    .trim()
}

function cleanEffectiveModel(model?: string): string {
  const trimmed = (model ?? '').trim()
  return trimmed && trimmed !== AGENT_DEFAULT_MODEL_ID ? trimmed : ''
}

function buildTerminalLaunchPlan(
  req: OpenNativeAppRequest,
  customCommand?: string,
  platformOverride?: RuntimePlatform
): AgentLaunchPlan {
  return {
    kind: req.mode === 'iterm' ? 'iterm' : 'terminal',
    command: buildSessionCommand(req.tool, req.sessionId, req.cwd, customCommand, platformOverride),
    copyTitle: false
  }
}

function uniqueDirs(
  ...groups: ReadonlyArray<string | null | undefined | ReadonlyArray<string | null | undefined>>
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const group of groups) {
    const items = Array.isArray(group) ? group : [group]
    for (const raw of items) {
      if (typeof raw !== 'string') continue
      const clean = raw.trim()
      if (!clean || seen.has(clean)) continue
      seen.add(clean)
      result.push(clean)
    }
  }
  return result
}

const CODEX_PROVIDER: AgentProvider = {
  tool: 'codex',
  label: TOOL_LABELS.codex,
  defaultCliCommand: DEFAULT_CLI_BY_TOOL.codex,
  supportsCliLaunch: true,
  supportsDesktopApp: true,
  desktopAppSpec: {
    appNames: ['Codex'],
    aliasAppNames: ['ChatGPT'],
    bundleIds: ['com.openai.codex'],
    urlSchemes: ['codex']
  },
  createAdapter: () => createCodexAdapter(),
  buildLaunchCommand: (input) => {
    const cleanModel = cleanEffectiveModel(input.model ?? undefined)
    const cleanEffort = input.effort && input.effort !== 'default' ? input.effort : null
    const args = ['exec', '--skip-git-repo-check', '--json', '-s', 'workspace-write']
    if (input.cwd) args.push('-C', input.cwd)
    for (const dir of uniqueDirs(input.extraWritableDirs)) {
      args.push('--add-dir', dir)
    }
    if (cleanModel) args.push('-m', cleanModel)
    if (cleanEffort) args.push('-c', `model_reasoning_effort=${cleanEffort}`)
    args.push('-')
    return { args, stdinPayload: input.prompt }
  },
  buildResumeCommand: ({ sessionId, text, images }) => {
    const args = ['exec', 'resume', '--skip-git-repo-check']
    for (const img of images ?? []) {
      args.push('-i', img.path)
    }
    args.push(sessionId, '-')
    return {
      args,
      stdinPayload: text
    }
  },
  buildChatCommand: ({ model, effort, prompt, images }) => {
    const effectiveModel = cleanEffectiveModel(model)
    const cleanEffort = effort && effort !== 'default' ? effort : null
    const args = ['exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '--json']
    if (effectiveModel) args.push('-m', effectiveModel)
    if (cleanEffort) args.push('-c', `model_reasoning_effort=${cleanEffort}`)
    for (const img of images ?? []) {
      args.push('-i', img.path)
    }
    args.push('-')
    return { args, stdinPayload: prompt }
  },
  parseSessionIdFromLine: (rawLine) => {
    const obj = parseJsonLineObject(rawLine)
    if (!obj || obj.type === 'error' || obj.is_error === true || obj.error) return null
    return obj.type === 'thread.started' ? pickNonEmptyString(obj.thread_id) : null
  },
  parseStdout: (stdout): AgentStdoutParseResult => {
    const texts: string[] = []
    let finalAnswerText = ''
    let promptTokens: number | undefined
    let errorText = ''
    for (const rawLine of stdout.split('\n')) {
      const obj = parseJsonLineObject(rawLine)
      if (!obj) continue
      if (obj.type === 'item.completed' && obj.item && typeof obj.item === 'object') {
        const item = obj.item as Record<string, unknown>
        if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
          texts.push(item.text)
          if (item.phase === 'final_answer') finalAnswerText = item.text
        }
      } else if (obj.type === 'turn.completed') {
        errorText = ''
        if (obj.usage && typeof obj.usage === 'object') {
          const usage = obj.usage as Record<string, unknown>
          if (typeof usage.input_tokens === 'number' && usage.input_tokens > 0) {
            promptTokens = usage.input_tokens
          }
        }
      } else if (obj.type === 'error' || obj.type === 'turn.failed') {
        const msg =
          typeof obj.message === 'string'
            ? obj.message
            : obj.error &&
                typeof obj.error === 'object' &&
                typeof (obj.error as Record<string, unknown>).message === 'string'
              ? String((obj.error as Record<string, unknown>).message)
              : ''
        if (msg) errorText = msg
      }
    }
    const combined = (finalAnswerText || texts.join('\n\n')).trim()
    return {
      text: combined || nonJsonFallback(stdout),
      promptTokens,
      errorText: errorText || undefined
    }
  },
  extractStreamDelta: (rawLine) => {
    const obj = parseJsonLineObject(rawLine)
    if (obj?.type === 'item.completed' && obj.item && typeof obj.item === 'object') {
      const item = obj.item as Record<string, unknown>
      if (item.type === 'agent_message' && typeof item.text === 'string') return item.text
    }
    return ''
  },
  buildNativeLaunchPlan: (req, customCommand, platformOverride) => {
    if (req.mode === 'terminal' || req.mode === 'iterm') {
      return buildTerminalLaunchPlan(req, customCommand, platformOverride)
    }
    const id = encodeURIComponent(stripControlChars(req.sessionId))
    return { kind: 'url', url: 'codex://threads/' + id, fallbackApp: TOOL_LABELS.codex, copyTitle: false }
  }
}

const parseAgyFamilySessionIdFromLine = (rawLine: string): string | null => {
  const obj = parseJsonLineObject(rawLine)
  if (!obj || obj.type === 'error' || obj.is_error === true || obj.error) return null
  return obj.event === 'init' ? pickNonEmptyString(obj.conversation_id) : null
}

const parseAgyFamilyStdout = (stdout: string): AgentStdoutParseResult => {
  const texts: string[] = []
  let errorText = ''
  for (const rawLine of stdout.split('\n')) {
    const obj = parseJsonLineObject(rawLine)
    if (!obj) continue
    const stepUpdate = obj.step_update as Record<string, unknown> | undefined
    if (
      obj.event === 'step_update' &&
      stepUpdate?.step_type === 'agent_response' &&
      typeof stepUpdate.text_delta === 'string'
    ) {
      texts.push(stepUpdate.text_delta)
      continue
    }
    const result = obj.result as Record<string, unknown> | undefined
    if (obj.event === 'result' && result) {
      const error = typeof result.error === 'string' ? result.error.trim() : ''
      if (result.status === 'ERROR' || error) {
        errorText = error || 'AGY error'
      } else if (texts.length === 0 && typeof result.response === 'string' && result.response.trim()) {
        texts.push(result.response)
      }
    }
  }
  const combined = texts.join('').trim()
  return {
    text: combined || nonJsonFallback(stdout),
    promptTokens: undefined,
    errorText: errorText || undefined
  }
}

const extractAgyFamilyStreamDelta = (rawLine: string): string => {
  const obj = parseJsonLineObject(rawLine)
  const stepUpdate = obj?.step_update as Record<string, unknown> | undefined
  if (
    obj?.event === 'step_update' &&
    stepUpdate?.step_type === 'agent_response' &&
    typeof stepUpdate.text_delta === 'string'
  ) {
    return stepUpdate.text_delta
  }
  return ''
}

const ANTIGRAVITY_PROVIDER: AgentProvider = {
  tool: 'antigravity',
  label: TOOL_LABELS.antigravity,
  defaultCliCommand: DEFAULT_CLI_BY_TOOL.antigravity,
  supportsCliLaunch: false,
  supportsTaskLaunch: true,
  supportsDesktopApp: true,
  desktopAppSpec: {
    appNames: ['Antigravity'],
    bundleIds: ['com.google.antigravity'],
    urlSchemes: ['antigravity']
  },
  createAdapter: () => createAntigravityAdapter(),
  buildLaunchCommand: (input) => {
    const cleanModel = cleanEffectiveModel(input.model ?? undefined)
    const cleanEffort = input.effort && input.effort !== 'default' ? input.effort : null
    const args = ['launch']
    if (input.title.trim()) args.push('--title', compactLabel(input.title, MAX_SESSION_TITLE))
    const worktreeMainRepo = resolveGitWorktreeMainRepo(input.cwd)
    for (const dir of uniqueDirs(worktreeMainRepo, input.extraWritableDirs)) {
      args.push('--add-dir', dir)
    }
    const resolvedAgy = resolveAgyModelAndEffort(cleanModel, cleanEffort)
    if (resolvedAgy.model) args.push('--model', resolvedAgy.model)
    if (resolvedAgy.effort) args.push('--effort', resolvedAgy.effort)
    return {
      args,
      stdinPayload: `${JSON.stringify({ event: 'user', message: { content: input.prompt } })}\n`
    }
  },
  buildResumeCommand: ({ sessionId, text, cwd, extraWritableDirs, images }) => {
    const args = ['resume', '--conversation', sessionId]
    const worktreeMainRepo = resolveGitWorktreeMainRepo(cwd)
    for (const dir of uniqueDirs(worktreeMainRepo, extraWritableDirs)) {
      args.push('--add-dir', dir)
    }
    return {
      args,
      stdinPayload: `${JSON.stringify({ event: 'user', message: { content: appendPathAnnotatedImages(text, images) } })}\n`
    }
  },
  parseSessionIdFromLine: parseAgyFamilySessionIdFromLine,
  parseStdout: parseAgyFamilyStdout,
  extractStreamDelta: extractAgyFamilyStreamDelta,
  buildNativeLaunchPlan: (req) => {
    const id = encodeURIComponent(stripControlChars(req.sessionId))
    return {
      kind: 'url',
      url: 'antigravity://conversation/' + id,
      fallbackApp: 'Antigravity',
      copyTitle: true,
      toastMessage: t('已复制会话标题，若未自动定位请在 AGY Client 中搜索')
    }
  }
}

const AGY_PROVIDER: AgentProvider = {
  tool: 'agy',
  label: TOOL_LABELS.agy,
  defaultCliCommand: DEFAULT_CLI_BY_TOOL.agy,
  supportsCliLaunch: true,
  supportsDesktopApp: false,
  createAdapter: () => createAgyAdapter(),
  buildLaunchCommand: (input) => {
    const cleanModel = cleanEffectiveModel(input.model ?? undefined)
    const cleanEffort = input.effort && input.effort !== 'default' ? input.effort : null
    const args = ['--mode', 'auto', '--input-format', 'stream-json', '--output-format', 'stream-json']
    const worktreeMainRepo = resolveGitWorktreeMainRepo(input.cwd)
    for (const dir of uniqueDirs(worktreeMainRepo, input.extraWritableDirs)) {
      args.push('--add-dir', dir)
    }
    const resolvedAgy = resolveAgyModelAndEffort(cleanModel, cleanEffort)
    if (resolvedAgy.model) args.push('--model', resolvedAgy.model)
    if (resolvedAgy.effort) args.push('--effort', resolvedAgy.effort)
    return {
      args,
      stdinPayload: `${JSON.stringify({ event: 'user', message: { content: input.prompt } })}\n`
    }
  },
  buildResumeCommand: ({ sessionId, text, cwd, extraWritableDirs, images }) => {
    const args = [
      '--conversation',
      sessionId,
      '--mode',
      'auto',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json'
    ]
    const worktreeMainRepo = resolveGitWorktreeMainRepo(cwd)
    for (const dir of uniqueDirs(worktreeMainRepo, extraWritableDirs)) {
      args.push('--add-dir', dir)
    }
    return {
      args,
      stdinPayload: `${JSON.stringify({ event: 'user', message: { content: appendPathAnnotatedImages(text, images) } })}\n`
    }
  },
  buildChatCommand: ({ model, effort, prompt }) => {
    const effectiveModel = cleanEffectiveModel(model)
    const cleanEffort = effort && effort !== 'default' ? effort : null
    // Note: `--input-format stream-json` already runs AGY CLI in headless print mode.
    // Do NOT pass `--print` here: in AGY CLI `--print` takes a string prompt value,
    // so placing it before `--disable-slash-commands` consumes the next flag as the prompt and exits 2.
    const args = [
      '--disable-slash-commands',
      '--mode',
      'plan',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json'
    ]
    const resolvedAgy = resolveAgyModelAndEffort(effectiveModel ?? '', cleanEffort)
    if (resolvedAgy.model) args.push('--model', resolvedAgy.model)
    if (resolvedAgy.effort) args.push('--effort', resolvedAgy.effort)
    return {
      args,
      stdinPayload: `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`
    }
  },
  parseSessionIdFromLine: (rawLine) => {
    const obj = parseJsonLineObject(rawLine)
    if (!obj || obj.type === 'error' || obj.is_error === true || obj.error) return null
    return obj.event === 'init' ? pickNonEmptyString(obj.conversation_id) : null
  },
  parseStdout: (stdout): AgentStdoutParseResult => {
    const texts: string[] = []
    let errorText = ''
    for (const rawLine of stdout.split('\n')) {
      const obj = parseJsonLineObject(rawLine)
      if (!obj) continue
      const stepUpdate = obj.step_update as Record<string, unknown> | undefined
      if (
        obj.event === 'step_update' &&
        stepUpdate?.step_type === 'agent_response' &&
        typeof stepUpdate.text_delta === 'string'
      ) {
        texts.push(stepUpdate.text_delta)
        continue
      }
      const result = obj.result as Record<string, unknown> | undefined
      if (obj.event === 'result' && result) {
        const error = typeof result.error === 'string' ? result.error.trim() : ''
        if (result.status === 'ERROR' || error) {
          errorText = error || 'AGY CLI error'
        } else if (texts.length === 0 && typeof result.response === 'string' && result.response.trim()) {
          texts.push(result.response)
        }
      }
    }
    const combined = texts.join('').trim()
    return {
      text: combined || nonJsonFallback(stdout),
      promptTokens: undefined,
      errorText: errorText || undefined
    }
  },
  extractStreamDelta: (rawLine) => {
    const obj = parseJsonLineObject(rawLine)
    const stepUpdate = obj?.step_update as Record<string, unknown> | undefined
    if (
      obj?.event === 'step_update' &&
      stepUpdate?.step_type === 'agent_response' &&
      typeof stepUpdate.text_delta === 'string'
    ) {
      return stepUpdate.text_delta
    }
    return ''
  },
  buildNativeLaunchPlan: (req, customCommand, platformOverride) =>
    buildTerminalLaunchPlan(req, customCommand, platformOverride)
}

const OPENCODE_PROVIDER: AgentProvider = {
  tool: 'opencode',
  label: TOOL_LABELS.opencode,
  defaultCliCommand: DEFAULT_CLI_BY_TOOL.opencode,
  supportsCliLaunch: true,
  supportsDesktopApp: true,
  desktopAppSpec: {
    appNames: ['OpenCode'],
    bundleIds: ['ai.opencode.desktop'],
    urlSchemes: ['opencode']
  },
  createAdapter: () => createOpenCodeAdapter(),
  buildLaunchCommand: (input) => {
    const cleanModel = (input.model ?? '').trim()
    const cleanTitle = compactLabel(input.title, MAX_SESSION_TITLE) || t('日历定时任务')
    const args = ['run', '--title', cleanTitle, '--auto', '--format', 'json']
    if (cleanModel) args.push('-m', cleanModel)
    return { args, stdinPayload: input.prompt }
  },
  buildResumeCommand: ({ sessionId, text, images }) => {
    const args = ['run', '--session', sessionId]
    for (const img of images ?? []) {
      args.push('-f', img.path)
    }
    return {
      args,
      stdinPayload: text
    }
  },
  buildChatCommand: ({ model, prompt, images }) => {
    const effectiveModel = cleanEffectiveModel(model)
    const args = ['run', '--archived', '--format', 'json']
    if (effectiveModel) args.push('-m', effectiveModel)
    for (const img of images ?? []) {
      args.push('-f', img.path)
    }
    return { args, stdinPayload: prompt }
  },
  parseSessionIdFromLine: (rawLine) => {
    const obj = parseJsonLineObject(rawLine)
    if (!obj || obj.type === 'error' || obj.is_error === true || obj.error) return null
    if (obj.type !== 'step_start' && obj.type !== 'text' && obj.type !== 'step_finish') return null
    if (obj.parentID != null || obj.sessionId != null || obj.session_id != null) return null
    const part = obj.part as Record<string, unknown> | undefined
    if (part?.type !== obj.type.replace('_', '-') || part.sessionID !== obj.sessionID) return null
    return pickNonEmptyString(obj.sessionID)
  },
  parseStdout: (stdout): AgentStdoutParseResult => {
    const texts: string[] = []
    let errorText = ''
    for (const rawLine of stdout.split('\n')) {
      const obj = parseJsonLineObject(rawLine)
      if (!obj) continue
      const part = obj.part as Record<string, unknown> | undefined
      if (obj.type === 'text' && part && typeof part.text === 'string') {
        texts.push(part.text)
      } else if (obj.type === 'error' && typeof obj.error === 'string') {
        errorText = obj.error
      }
    }
    const combined = texts.join('').trim()
    return {
      text: combined || nonJsonFallback(stdout),
      promptTokens: undefined,
      errorText: errorText || undefined
    }
  },
  extractStreamDelta: (rawLine) => {
    const obj = parseJsonLineObject(rawLine)
    const part = obj?.part as Record<string, unknown> | undefined
    if (obj?.type === 'text' && part && typeof part.text === 'string') {
      return part.text
    }
    return ''
  },
  buildNativeLaunchPlan: (req, customCommand, platformOverride) => {
    if (req.mode === 'terminal' || req.mode === 'iterm') {
      return buildTerminalLaunchPlan(req, customCommand, platformOverride)
    }
    const appName = TOOL_LABELS.opencode
    return {
      kind: 'app',
      appName,
      copyTitle: true,
      toastMessage: t('已复制会话标题，请在 {0} 中搜索定位', appName)
    }
  }
}

const CLAUDE_CODE_PROVIDER: AgentProvider = {
  tool: 'claude-code',
  label: TOOL_LABELS['claude-code'],
  defaultCliCommand: DEFAULT_CLI_BY_TOOL['claude-code'],
  supportsCliLaunch: true,
  supportsDesktopApp: true,
  desktopAppSpec: {
    appNames: ['Claude'],
    bundleIds: ['com.anthropic.claudefordesktop'],
    urlSchemes: ['claude']
  },
  createAdapter: () => createClaudeCodeAdapter(),
  buildLaunchCommand: (input) => {
    const cleanModel = (input.model ?? '').trim()
    const cleanEffort = input.effort && input.effort !== 'default' ? input.effort : null
    const cleanTitle = compactLabel(input.title, MAX_SESSION_TITLE) || t('日历定时任务')
    const uuid = input.predefinedUuid || randomUUID()
    const args = [
      '-p',
      '--session-id',
      uuid,
      '--name',
      cleanTitle,
      '--permission-mode',
      'acceptEdits',
      '--output-format',
      'stream-json',
      '--verbose'
    ]
    if (cleanModel) args.push('--model', cleanModel)
    if (cleanEffort) args.push('--effort', cleanEffort)
    for (const dir of uniqueDirs(input.extraWritableDirs)) {
      args.push('--add-dir', dir)
    }
    if (input.systemPrompt?.trim()) args.push('--append-system-prompt', input.systemPrompt.trim())
    return { args, stdinPayload: input.prompt }
  },
  buildResumeCommand: ({ sessionId, text, extraWritableDirs, images }) => {
    const imageList = images ?? []
    if (imageList.length > 0) {
      const args = [
        '-p',
        '--resume',
        sessionId,
        '--permission-mode',
        'acceptEdits',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose'
      ]
      for (const dir of uniqueDirs(extraWritableDirs)) {
        args.push('--add-dir', dir)
      }
      const content = [
        { type: 'text' as const, text },
        ...imageList.map((img) => ({
          type: 'image' as const,
          source: {
            type: 'base64' as const,
            media_type: img.mimeType,
            data: readCliImageBase64Sync(img)
          }
        }))
      ]
      return {
        args,
        stdinPayload: `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`
      }
    }
    const args = ['-p', '--resume', sessionId, '--permission-mode', 'acceptEdits', '--output-format', 'text']
    for (const dir of uniqueDirs(extraWritableDirs)) {
      args.push('--add-dir', dir)
    }
    return {
      args,
      stdinPayload: text
    }
  },
  buildChatCommand: ({ model, effort, prompt, images }) => {
    const effectiveModel = cleanEffectiveModel(model)
    const cleanEffort = effort && effort !== 'default' ? effort : null
    const imageList = images ?? []
    if (imageList.length > 0) {
      const args = [
        '-p',
        '--no-session-persistence',
        '--tools',
        '',
        '--disable-slash-commands',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose'
      ]
      if (effectiveModel) args.push('--model', effectiveModel)
      if (cleanEffort) args.push('--effort', cleanEffort)
      const content = [
        { type: 'text' as const, text: prompt },
        ...imageList.map((img) => ({
          type: 'image' as const,
          source: {
            type: 'base64' as const,
            media_type: img.mimeType,
            data: readCliImageBase64Sync(img)
          }
        }))
      ]
      return {
        args,
        stdinPayload: `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`
      }
    }
    const args = [
      '-p',
      '--no-session-persistence',
      '--tools',
      '',
      '--disable-slash-commands',
      '--output-format',
      'text'
    ]
    if (effectiveModel) args.push('--model', effectiveModel)
    if (cleanEffort) args.push('--effort', cleanEffort)
    return { args, stdinPayload: prompt }
  },
  parseSessionIdFromLine: (rawLine) => {
    const obj = parseJsonLineObject(rawLine)
    if (!obj || obj.type === 'error' || obj.is_error === true || obj.error) return null
    return pickNonEmptyString(obj.session_id) || pickNonEmptyString(obj.sessionId)
  },
  parseStdout: (stdout, options): AgentStdoutParseResult => {
    if (options?.claudeStreamJson === false) {
      return { text: stdout.trim() }
    }
    const assistantTexts: string[] = []
    const deltaTexts: string[] = []
    let resultText = ''
    let errorText = ''
    let sawClaudeEvent = false
    let hasNonJsonLine = false

    for (const rawLine of stdout.split('\n')) {
      const line = rawLine.trim()
      if (!line) continue
      if (!line.startsWith('{')) {
        hasNonJsonLine = true
        continue
      }
      try {
        const obj = JSON.parse(line) as Record<string, unknown>
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
          hasNonJsonLine = true
          continue
        }
        if (typeof obj.type !== 'string' || !CLAUDE_STREAM_EVENT_TYPES.has(obj.type)) continue
        sawClaudeEvent = true
        if (obj.type === 'assistant') {
          const blockText = extractClaudeAssistantMessageText(obj)
          if (blockText.trim()) assistantTexts.push(blockText)
        } else if (obj.type === 'content_block_delta') {
          const deltaText = extractClaudeContentBlockDeltaText(obj)
          if (deltaText) deltaTexts.push(deltaText)
        } else if (obj.type === 'result') {
          if (obj.is_error === true) {
            errorText =
              typeof obj.result === 'string' && obj.result.trim()
                ? obj.result.trim()
                : typeof obj.error === 'string' && obj.error.trim()
                  ? obj.error.trim()
                  : 'Claude Code CLI error'
          } else if (typeof obj.result === 'string' && obj.result.trim()) {
            resultText = obj.result
          }
        }
      } catch {
        hasNonJsonLine = true
      }
    }

    if (!sawClaudeEvent || (options?.claudeStreamJson === undefined && hasNonJsonLine)) {
      return { text: stdout.trim() }
    }
    if (errorText) {
      return { text: '', promptTokens: undefined, errorText }
    }
    const combined = (
      assistantTexts.length > 0
        ? assistantTexts.join('\n\n')
        : deltaTexts.length > 0
          ? deltaTexts.join('')
          : resultText
    ).trim()
    return { text: combined, promptTokens: undefined, errorText: undefined }
  },
  extractStreamDelta: (rawLine) => {
    const obj = parseJsonLineObject(rawLine)
    if (!obj) return ''
    if (obj.type === 'content_block_delta') return extractClaudeContentBlockDeltaText(obj)
    if (obj.type === 'assistant') return extractClaudeAssistantMessageText(obj)
    return ''
  },
  buildNativeLaunchPlan: (req, customCommand, platformOverride) => {
    if (req.mode === 'terminal' || req.mode === 'iterm') {
      return buildTerminalLaunchPlan(req, customCommand, platformOverride)
    }
    const id = encodeURIComponent(stripControlChars(req.sessionId))
    return {
      kind: 'url',
      url: 'claude://resume?session=' + id,
      fallbackApp: 'Claude',
      copyTitle: true,
      toastMessage: t('已复制会话标题，若未自动定位请在 Claude 中搜索')
    }
  }
}

const DEEPSEEK_HARNESS_PROVIDER: AgentProvider = {
  tool: 'deepseek-harness',
  label: TOOL_LABELS['deepseek-harness'],
  defaultCliCommand: DEFAULT_CLI_BY_TOOL['deepseek-harness'],
  supportsCliLaunch: true,
  supportsDesktopApp: true,
  desktopAppSpec: {
    appNames: ['DeepSeek Harness'],
    bundleIds: ['com.deepseek.dsh'],
    urlSchemes: ['dsh']
  },
  createAdapter: () => createDeepSeekHarnessAdapter(),
  buildLaunchCommand: (input) => ({
    args: ['--profile', 'headless', '--json', '-'],
    stdinPayload: input.prompt
  }),
  buildResumeCommand: ({ sessionId, text, images }) => ({
    args: ['--profile', 'headless', '--session-id', sessionId, '-'],
    stdinPayload: appendPathAnnotatedImages(text, images)
  }),
  buildChatCommand: ({ prompt }) => ({
    args: ['--profile', 'headless', '--json', '-'],
    stdinPayload: prompt
  }),
  parseSessionIdFromLine: (rawLine) => {
    const obj = parseJsonLineObject(rawLine)
    if (!obj || obj.type === 'error' || obj.is_error === true || obj.error) return null
    return obj.type === 'session'
      ? pickNonEmptyString(obj.sessionId) || pickNonEmptyString(obj.session_id)
      : null
  },
  parseStdout: (stdout): AgentStdoutParseResult => {
    const texts: string[] = []
    for (const rawLine of stdout.split('\n')) {
      const obj = parseJsonLineObject(rawLine)
      if (!obj) continue
      if (
        typeof obj.text === 'string' &&
        (obj.type === 'text' || obj.type === 'assistant' || obj.role === 'assistant')
      ) {
        texts.push(obj.text)
      } else if (
        typeof obj.content === 'string' &&
        (obj.type === 'message' || obj.role === 'assistant')
      ) {
        texts.push(obj.content)
      } else if (typeof obj.delta === 'string') {
        texts.push(obj.delta)
      }
    }
    const combined = texts.join('').trim()
    return { text: combined || nonJsonFallback(stdout), promptTokens: undefined, errorText: undefined }
  },
  extractStreamDelta: (rawLine) => {
    const obj = parseJsonLineObject(rawLine)
    if (!obj) return ''
    if (typeof obj.delta === 'string') return obj.delta
    if (
      typeof obj.text === 'string' &&
      (obj.type === 'text' || obj.type === 'assistant' || obj.role === 'assistant')
    ) {
      return obj.text
    }
    if (typeof obj.content === 'string' && (obj.type === 'message' || obj.role === 'assistant')) {
      return obj.content
    }
    return ''
  },
  buildNativeLaunchPlan: (req, customCommand, platformOverride) => {
    if (req.mode === 'terminal' || req.mode === 'iterm') {
      return buildTerminalLaunchPlan(req, customCommand, platformOverride)
    }
    const appName = TOOL_LABELS['deepseek-harness']
    return {
      kind: 'app',
      appName,
      copyTitle: true,
      toastMessage: t('已复制会话标题，请在 {0} 中搜索定位', appName)
    }
  }
}

const BUILTIN_PROVIDERS_BY_TOOL: Record<ToolType, AgentProvider> = {
  codex: CODEX_PROVIDER,
  antigravity: ANTIGRAVITY_PROVIDER,
  agy: AGY_PROVIDER,
  opencode: OPENCODE_PROVIDER,
  'claude-code': CLAUDE_CODE_PROVIDER,
  'deepseek-harness': DEEPSEEK_HARNESS_PROVIDER
}

export class AgentProviderRegistry {
  private readonly providers = new Map<ToolType, AgentProvider>()

  register(provider: AgentProvider): void {
    if (this.providers.has(provider.tool)) {
      throw new Error(`AgentProvider for tool "${provider.tool}" is already registered`)
    }
    this.providers.set(provider.tool, provider)
  }

  get(tool: ToolType): AgentProvider | undefined {
    return this.providers.get(tool)
  }

  require(tool: ToolType): AgentProvider {
    const provider = this.providers.get(tool)
    if (!provider) {
      throw new Error(`AgentProvider for tool "${tool}" is not registered`)
    }
    return provider
  }

  list(): AgentProvider[] {
    return Array.from(this.providers.values())
  }

  listLauncherProviders(): AgentProvider[] {
    return this.list().filter((provider) => provider.supportsTaskLaunch ?? provider.supportsCliLaunch)
  }

  createAdapterMap(): Partial<Record<ToolType, AgentAdapter>> {
    const map: Partial<Record<ToolType, AgentAdapter>> = {}
    for (const provider of this.providers.values()) {
      map[provider.tool] = provider.createAdapter()
    }
    return map
  }
}

export function createDefaultAgentRegistry(): AgentProviderRegistry {
  const registry = new AgentProviderRegistry()
  for (const tool of TOOL_ORDER) {
    registry.register(BUILTIN_PROVIDERS_BY_TOOL[tool])
  }
  return registry
}

let defaultAgentRegistrySingleton: AgentProviderRegistry | null = null

export function getDefaultAgentRegistry(): AgentProviderRegistry {
  if (!defaultAgentRegistrySingleton) {
    defaultAgentRegistrySingleton = createDefaultAgentRegistry()
  }
  return defaultAgentRegistrySingleton
}
