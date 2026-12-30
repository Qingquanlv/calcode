import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import {
  DEFAULT_CLI_BY_TOOL, supportsCli, TOOL_ORDER
} from '../../shared/agents'
import { t } from '../../shared/i18n'
import type { AgentLogin, ConnectionResult, LocalAgent } from '../../shared/onboarding'
import type { ToolType } from '../../shared/types'
import { callCliChatCompletion } from './cli-chat-transport'
import {
  buildCliEnv,
  buildSpawnInvocation,
  clearDesktopAppCache,
  isDesktopAppInstalled,
  resolveExecutable
} from './cli-runtime'
import type { SettingsStore } from './settings-store'

function loginStatus(file: string, args: string[]): Promise<{ code: number | null; output: string }> {
  return new Promise(resolve => {
    const invocation = buildSpawnInvocation(file, args)
    const child = execFile(invocation.command, invocation.args, {
      timeout: 3500,
      killSignal: 'SIGKILL',
      maxBuffer: 16_384,
      cwd: homedir(),
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      env: buildCliEnv({ NO_COLOR: '1' })
    }, (err, stdout, stderr) => {
      // Keep the raw response (which can include account details) inside the probe.
      resolve({ code: err ? typeof err.code === 'number' ? err.code : null : 0, output: stdout || stderr })
    })
    child.stdin?.end()
  })
}

export async function detectLogin(
  tool: ToolType,
  file: string | null,
  run = loginStatus
): Promise<AgentLogin> {
  if (!file) return 'missing'
  if (tool !== 'codex' && tool !== 'claude-code') return 'unknown'
  try {
    const { code, output } = await run(file, tool === 'codex' ? ['login', 'status'] : ['auth', 'status'])
    if (code === null) return 'timeout'
    if (tool === 'codex') {
      if (/not logged in/i.test(output)) return 'signed-out'
      if (code === 0 && /logged in/i.test(output)) return 'signed-in'
    } else {
      const result = JSON.parse(output)
      if (result?.loggedIn === false) return 'signed-out'
      if (code === 0 && result?.loggedIn === true) return 'signed-in'
    }
  } catch {
    // Older clients may not support machine-readable status.
  }
  return 'unknown'
}

export async function scanAgents(settings: SettingsStore): Promise<LocalAgent[]> {
  const { enabledAgents, agentCommands } = settings.getAgentSettings()
  clearDesktopAppCache()
  const rows = await Promise.all(TOOL_ORDER.map(async tool => {
    const file = supportsCli(tool)
      ? resolveExecutable(agentCommands[tool] || DEFAULT_CLI_BY_TOOL[tool])
      : null
    const login: AgentLogin = !file && isDesktopAppInstalled(tool)
      ? 'desktop'
      : await detectLogin(tool, file)
    return { tool, login, enabled: enabledAgents[tool] }
  }))
  return rows.filter(row => row.login !== 'missing')
}

export async function verifyAgent(settingsStore: SettingsStore, tool: ToolType): Promise<ConnectionResult> {
  if (!supportsCli(tool) || !settingsStore.getAgentSettings().enabledAgents[tool]) {
    return { ok: false, error: t('请先关联可用于主会话的智能体') }
  }
  try {
    const response = await callCliChatCompletion({
      tool, settingsStore, messages: [{ role: 'user', content: 'Reply with OK.' }],
      tools: [], toolChoice: 'none', round: 0, signal: AbortSignal.timeout(30_000), timeoutMs: 30_000
    })
    if (response.choices?.[0]?.message?.content?.toString().trim()) return { ok: true }
  } catch {
    // The CLI may include credentials, prompts or account names in diagnostics.
  }
  return { ok: false, error: t('验证失败，请检查登录状态、模型及网络后重试') }
}
