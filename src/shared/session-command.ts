import { DEFAULT_CLI_BY_TOOL, executableName, supportsCli, type CliAgentTool, type ToolType } from './agents'

const RESUME_ARGS: Record<CliAgentTool, string> = {
  codex: 'resume',
  'claude-code': '--resume',
  agy: '--resume',
  opencode: '--session',
  'deepseek-harness': 'tui --resume'
}

export function stripControlChars(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, '')
}

function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** The clipboard preview and macOS terminal launcher must use the same command. */
export function buildSessionCommand(
  tool: ToolType,
  sessionId: string,
  cwd?: string,
  customCommand?: string
): string {
  if (!supportsCli(tool)) return ''
  const dir = stripControlChars(cwd ?? '').trim()
  const binary = executableName(stripControlChars(customCommand ?? ''))
  const command = binary.startsWith('~/')
    ? `"$HOME"/${quote(binary.slice(2))}`
    : binary ? quote(binary) : DEFAULT_CLI_BY_TOOL[tool]
  const prefix = dir ? `cd ${quote(dir)} && ` : ''
  return `${prefix}${command} ${RESUME_ARGS[tool]} ${quote(stripControlChars(sessionId))}`
}
