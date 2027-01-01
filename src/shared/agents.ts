import { t } from './i18n'
import { isWindowsAbsolutePath } from './platform'

const CODEX_ACTIVE_WRITER_RE = /already has an active writer|thread-store conflict/i

export const CODEX_ACTIVE_WRITER_ERROR_KEY =
  '会话正在 Codex 原客户端打开中，请先关闭原窗口或切换会话' as const

export function formatCodexActiveWriterError(): string {
  return t(CODEX_ACTIVE_WRITER_ERROR_KEY)
}

export function isCodexActiveWriterConflict(text: string | null | undefined): boolean {
  if (!text) return false
  if (CODEX_ACTIVE_WRITER_RE.test(text)) return true
  return (
    text.includes(CODEX_ACTIVE_WRITER_ERROR_KEY) ||
    text.includes(t(CODEX_ACTIVE_WRITER_ERROR_KEY)) ||
    /currently open in the Codex app/i.test(text)
  )
}

// Key order is also the display order for automatic matches on the board.
export const TOOL_LABELS = {
  codex: 'Codex',
  antigravity: 'AGY Client',
  agy: 'AGY CLI',
  opencode: 'OpenCode',
  'claude-code': 'Claude Code',
  'deepseek-harness': 'DeepSeek Harness'
} as const

export type ToolType = keyof typeof TOOL_LABELS
export const TOOL_ORDER = Object.keys(TOOL_LABELS) as readonly ToolType[]

export const DASHBOARD_TOOLS: readonly ToolType[] = [
  'antigravity',
  'agy',
  'codex',
  'claude-code',
  'opencode',
  'deepseek-harness'
]

export const CLI_AGENT_TOOLS = [
  'codex', 'claude-code', 'agy', 'opencode', 'deepseek-harness'
] as const satisfies readonly ToolType[]
export type CliAgentTool = typeof CLI_AGENT_TOOLS[number]

export function supportsCli(tool: ToolType): tool is CliAgentTool {
  return CLI_AGENT_TOOLS.some(candidate => candidate === tool)
}

export const LAUNCHER_TOOLS = [
  'codex', 'claude-code', 'antigravity', 'agy', 'opencode', 'deepseek-harness'
] as const satisfies readonly ToolType[]
export type AgentLauncherTool = typeof LAUNCHER_TOOLS[number]

export function isAgentLauncherTool(tool: ToolType): tool is AgentLauncherTool {
  return LAUNCHER_TOOLS.some(candidate => candidate === tool)
}

/**
 * CLI tools support direct resume on any local session; AGY Client (`antigravity`)
 * supports official Sidecar `agentapi send-message --as-user` only on conversations
 * created within CalCode's Sidecar project (`automationSessionMatched === true`).
 */
export function canDirectReplyToSession(
  tool: ToolType | null | undefined,
  isAutomationLaunchedSession = false
): boolean {
  if (!tool) return false
  if (supportsCli(tool)) return true
  return tool === 'antigravity' && isAutomationLaunchedSession
}

/** True when a tool has a native desktop app that can open its sessions. (`agy` / AGY CLI is CLI-only.) */
export function supportsDesktopApp(tool: ToolType): boolean {
  return tool !== 'agy'
}

/** Format a CLI-facing tool display name without duplicating a trailing "CLI" suffix (e.g. `AGY CLI`). */
export function formatCliToolLabel(tool: ToolType): string {
  const label = TOOL_LABELS[tool]
  if (tool === 'antigravity') return label
  return /\bCLI$/i.test(label) ? label : `${label} CLI`
}

const AGENT_PROVIDER_PREFIX = 'agent:'
export const AGENT_DEFAULT_MODEL_ID = 'default'

export function toAgentProviderId(tool: CliAgentTool): string {
  return `${AGENT_PROVIDER_PREFIX}${tool}`
}

export function parseAgentProviderId(providerId?: string | null): CliAgentTool | null {
  if (!providerId || !providerId.startsWith(AGENT_PROVIDER_PREFIX)) return null
  const raw = providerId.slice(AGENT_PROVIDER_PREFIX.length)
  // Legacy settings stored `agent:antigravity` before AGY Client and AGY CLI were split.
  const normalized = (raw === 'antigravity' ? 'agy' : raw) as ToolType
  return supportsCli(normalized) ? normalized : null
}

export const DEFAULT_CLI_BY_TOOL: Record<ToolType, string> = {
  codex: 'codex',
  antigravity: '',
  agy: 'agy',
  opencode: 'opencode',
  'claude-code': 'claude',
  'deepseek-harness': 'dsh'
}

export function sessionKey(tool: ToolType, sessionId: string): string {
  return `${tool}:${sessionId}`
}

export function agentDefaults<T>(value: T): Record<ToolType, T> {
  return Object.fromEntries(TOOL_ORDER.map(tool => [tool, value])) as Record<ToolType, T>
}

// Accept a binary name or a path. Absolute, UNC, quoted, and home paths can contain spaces.
export function executableName(command: string): string {
  const trimmed = command.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('"')) {
    const closingIdx = trimmed.indexOf('"', 1)
    if (closingIdx > 1) {
      return trimmed.slice(1, closingIdx).trim()
    }
  }
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('~/') ||
    trimmed.startsWith('~\\') ||
    isWindowsAbsolutePath(trimmed)
  ) {
    return trimmed
  }
  return trimmed.split(/\s+/)[0]
}
