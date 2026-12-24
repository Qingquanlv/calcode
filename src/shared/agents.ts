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

export const LAUNCHER_TOOLS = [
  'codex', 'claude-code', 'agy', 'opencode', 'deepseek-harness'
] as const satisfies readonly ToolType[]
export type AgentLauncherTool = typeof LAUNCHER_TOOLS[number]

export function isAgentLauncherTool(tool: ToolType): tool is AgentLauncherTool {
  return LAUNCHER_TOOLS.some(candidate => candidate === tool)
}

/** True when a tool has a native desktop app that can open its sessions. (`agy` / AGY CLI is CLI-only.) */
export function supportsDesktopApp(tool: ToolType): boolean {
  return tool !== 'agy'
}

/** Format a CLI-facing tool display name without duplicating a trailing "CLI" suffix (e.g. `AGY CLI`). */
export function formatCliToolLabel(tool: ToolType): string {
  const label = TOOL_LABELS[tool]
  return /\bCLI$/i.test(label) ? label : `${label} CLI`
}

const AGENT_PROVIDER_PREFIX = 'agent:'
export const AGENT_DEFAULT_MODEL_ID = 'default'

export function toAgentProviderId(tool: AgentLauncherTool): string {
  return `${AGENT_PROVIDER_PREFIX}${tool}`
}

export function parseAgentProviderId(providerId?: string | null): AgentLauncherTool | null {
  if (!providerId || !providerId.startsWith(AGENT_PROVIDER_PREFIX)) return null
  const raw = providerId.slice(AGENT_PROVIDER_PREFIX.length)
  // Legacy settings stored `agent:antigravity` before AGY Client and AGY CLI were split.
  const normalized = (raw === 'antigravity' ? 'agy' : raw) as ToolType
  return isAgentLauncherTool(normalized) ? normalized : null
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

// Accept a binary name or a path. Absolute and home paths can contain spaces.
export function executableName(command: string): string {
  const value = command.trim()
  return value.startsWith('/') || value.startsWith('~/') ? value : value.split(/\s+/)[0]
}
