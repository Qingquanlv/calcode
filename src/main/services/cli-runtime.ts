import { execFile, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEFAULT_CLI_BY_TOOL, executableName, isAgentLauncherTool, TOOL_ORDER } from '../../shared/agents'
import type { AgentStatusInfo, ToolType } from '../../shared/types'
import type { SettingsStore } from './settings-store'

const EXTRA_PATH_DIRS = [
  '/opt/homebrew/bin',
  '/usr/local/bin',
  join(homedir(), '.local', 'bin'),
  join(homedir(), '.cargo', 'bin'),
  '/usr/bin',
  '/bin'
]

export const EXTENDED_PATH = Array.from(
  new Set([...(process.env.PATH ?? '').split(':').filter(Boolean), ...EXTRA_PATH_DIRS])
).join(':')

const TOOL_LIST = [...TOOL_ORDER]

interface DesktopAppSpec {
  appNames: string[]
  bundleIds: string[]
  urlSchemes?: string[]
  aliasAppNames?: string[]
}

const DESKTOP_APP_SPEC_BY_TOOL: Partial<Record<ToolType, DesktopAppSpec>> = {
  codex: {
    appNames: ['Codex'],
    // OpenAI renamed Codex.app to ChatGPT.app while keeping CFBundleIdentifier=com.openai.codex and codex:// scheme.
    aliasAppNames: ['ChatGPT'],
    bundleIds: ['com.openai.codex'],
    urlSchemes: ['codex']
  },
  'claude-code': {
    appNames: ['Claude'],
    bundleIds: ['com.anthropic.claudefordesktop'],
    urlSchemes: ['claude']
  },
  antigravity: {
    appNames: ['Antigravity'],
    bundleIds: ['com.google.antigravity'],
    urlSchemes: ['antigravity']
  },
  opencode: {
    appNames: ['OpenCode'],
    bundleIds: ['ai.opencode.desktop'],
    urlSchemes: ['opencode']
  },
  'deepseek-harness': {
    appNames: ['DeepSeek Harness'],
    bundleIds: ['com.deepseek.dsh'],
    urlSchemes: ['dsh']
  }
}

export const DESKTOP_APP_BUNDLE_ID_BY_TOOL = Object.fromEntries(
  (Object.keys(DESKTOP_APP_SPEC_BY_TOOL) as ToolType[]).map((tool) => [
    tool,
    DESKTOP_APP_SPEC_BY_TOOL[tool]!.bundleIds[0]
  ])
) as Partial<Record<ToolType, string>>

const DESKTOP_APP_CACHE_TTL_MS = 30_000
const desktopAppCache = new Map<ToolType, { installed: boolean; checkedAt: number }>()

export function clearDesktopAppCache(): void {
  desktopAppCache.clear()
}

function appBundleMatchesSpec(appPath: string, spec: DesktopAppSpec): boolean {
  const plistPath = join(appPath, 'Contents', 'Info.plist')
  if (!existsSync(plistPath)) return false
  try {
    // latin1 preserves ASCII identifiers even in binary plists.
    const raw = readFileSync(plistPath, 'latin1')
    if (spec.bundleIds.some((id) => raw.includes(id))) return true
    if (spec.urlSchemes?.some((scheme) => raw.includes(`<string>${scheme}</string>`))) return true
    return false
  } catch {
    return false
  }
}

export function isDesktopAppInstalled(tool: ToolType, searchDirs?: string[]): boolean {
  const spec = DESKTOP_APP_SPEC_BY_TOOL[tool]
  if (!spec) return false

  const useCache = !searchDirs
  if (useCache) {
    const cached = desktopAppCache.get(tool)
    if (cached && Date.now() - cached.checkedAt < DESKTOP_APP_CACHE_TTL_MS) {
      return cached.installed
    }
  }

  const dirs = searchDirs ?? ['/Applications', join(homedir(), 'Applications')]
  let installed = false

  // 1. Exact .app bundle name match.
  for (const dir of dirs) {
    for (const appName of spec.appNames) {
      if (existsSync(join(dir, `${appName}.app`))) {
        installed = true
        break
      }
    }
    if (installed) break
  }

  // 2. Known renamed/alias .app bundle verified by Info.plist bundle ID or URL scheme.
  if (!installed && spec.aliasAppNames?.length) {
    for (const dir of dirs) {
      for (const alias of spec.aliasAppNames) {
        const candidate = join(dir, `${alias}.app`)
        if (existsSync(candidate) && appBundleMatchesSpec(candidate, spec)) {
          installed = true
          break
        }
      }
      if (installed) break
    }
  }

  // 3. Fallback: scan top-level .app bundles in search dirs by Info.plist bundle ID or URL scheme.
  if (!installed) {
    for (const dir of dirs) {
      let entries: string[]
      try {
        entries = readdirSync(dir)
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.endsWith('.app')) continue
        if (appBundleMatchesSpec(join(dir, entry), spec)) {
          installed = true
          break
        }
      }
      if (installed) break
    }
  }

  if (useCache) {
    desktopAppCache.set(tool, { installed, checkedAt: Date.now() })
  }
  return installed
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}

export function resolveExecutable(command: string): string | null {
  const trimmed = executableName(command)
  if (!trimmed) return null
  // Spawn may change cwd. Always execute the same path we checked here.
  if (trimmed.includes('/')) {
    const expanded = trimmed.startsWith('~/') ? join(homedir(), trimmed.slice(2)) : resolve(trimmed)
    return isExecutable(expanded) ? expanded : null
  }
  for (const dir of EXTENDED_PATH.split(':')) {
    const candidate = resolve(dir, trimmed)
    if (isExecutable(candidate)) return candidate
  }
  return null
}

function readVersion(executablePath: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      executablePath,
      ['--version'],
      { timeout: 2500, env: { ...process.env, PATH: EXTENDED_PATH } },
      (err, stdout) => {
        if (err) {
          resolve(null)
          return
        }
        const firstLine = stdout.trim().split('\n')[0]?.trim()
        resolve(firstLine ? firstLine.slice(0, 60) : null)
      }
    )
  })
}

export async function getAgentStatuses(
  settingsStore: SettingsStore,
  commands?: Partial<Record<ToolType, string>>
): Promise<AgentStatusInfo[]> {
  clearDesktopAppCache()
  const settings = settingsStore.getAgentSettings()
  return Promise.all(
    TOOL_LIST.map(async (tool) => {
      const hasCli = isAgentLauncherTool(tool)
      const defaultCommand = DEFAULT_CLI_BY_TOOL[tool]
      const savedCommand = hasCli ? (settings.agentCommands?.[tool] ?? '') : ''
      const customCommand = hasCli && typeof commands?.[tool] === 'string' ? commands[tool].trim() : savedCommand
      const cmdToCheck = hasCli ? (customCommand || defaultCommand) : ''
      const resolvedPath = hasCli ? resolveExecutable(cmdToCheck) : null
      // A draft path can be checked without executing the user's unsaved command.
      const version = resolvedPath && customCommand === savedCommand ? await readVersion(resolvedPath) : null
      const desktopInstalled = isDesktopAppInstalled(tool)
      return {
        tool,
        enabled: settings.enabledAgents?.[tool] !== false,
        detected: hasCli ? resolvedPath !== null : desktopInstalled,
        resolvedPath,
        version,
        defaultCommand,
        customCommand,
        desktopAppInstalled: desktopInstalled
      }
    })
  )
}

export function sendSignalToChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid && child.pid > 0) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // Fall back to direct child kill when child is not a process group leader
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Ignore
  }
}
