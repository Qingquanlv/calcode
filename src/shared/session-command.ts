import { DEFAULT_CLI_BY_TOOL, executableName, supportsCli, type CliAgentTool, type ToolType } from './agents'
import { isWindowsPlatform, type RuntimePlatform } from './platform'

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

function quotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function quoteWindows(value: string): string {
  // Neutralize cmd.exe double-quote/percent expansion in displayed/launched commands.
  const escaped = value.replace(/"/g, '""').replace(/%/g, '%%')
  return `"${escaped}"`
}

/** The clipboard preview and native terminal launcher must use the same command. */
export function buildSessionCommand(
  tool: ToolType,
  sessionId: string,
  cwd?: string,
  customCommand?: string,
  platformOverride?: RuntimePlatform
): string {
  if (!supportsCli(tool)) return ''
  const dir = stripControlChars(cwd ?? '').trim()
  const binary = executableName(stripControlChars(customCommand ?? ''))
  const cleanSessionId = stripControlChars(sessionId)

  if (isWindowsPlatform(platformOverride)) {
    let command: string
    if (binary.startsWith('~/') || binary.startsWith('~\\')) {
      const rest = binary.slice(2).replace(/\//g, '\\')
      command = `"%USERPROFILE%\\${rest.replace(/"/g, '""').replace(/%/g, '%%')}"`
    } else if (binary) {
      command = quoteWindows(binary)
    } else {
      command = DEFAULT_CLI_BY_TOOL[tool]
    }
    const prefix = dir ? `cd /d ${quoteWindows(dir)} && ` : ''
    return `${prefix}${command} ${RESUME_ARGS[tool]} ${quoteWindows(cleanSessionId)}`
  }

  const command = binary.startsWith('~/')
    ? `"$HOME"/${quotePosix(binary.slice(2))}`
    : binary ? quotePosix(binary) : DEFAULT_CLI_BY_TOOL[tool]
  const prefix = dir ? `cd ${quotePosix(dir)} && ` : ''
  return `${prefix}${command} ${RESUME_ARGS[tool]} ${quotePosix(cleanSessionId)}`
}
