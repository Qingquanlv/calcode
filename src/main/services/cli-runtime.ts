import { execFile, type ChildProcess } from 'node:child_process'
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, posix, resolve, win32 } from 'node:path'
import { DEFAULT_CLI_BY_TOOL, executableName, supportsCli, TOOL_ORDER } from '../../shared/agents'
import { isWindowsAbsolutePath } from '../../shared/platform'
import type { AgentStatusInfo, ToolType } from '../../shared/types'
import type { SettingsStore } from './settings-store'

const DEFAULT_WINDOWS_PATHEXT = ['.exe', '.cmd', '.bat', '.com']

function getEnvPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform !== 'win32') return env.PATH ?? ''
  if (typeof env.PATH === 'string') return env.PATH
  if (typeof env.Path === 'string') return env.Path
  for (const [key, val] of Object.entries(env)) {
    if (key.toLowerCase() === 'path' && typeof val === 'string') return val
  }
  return ''
}

function getExtraPathDirs(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string
): string[] {
  if (platform === 'win32') {
    const appData = env.APPDATA || win32.join(home, 'AppData', 'Roaming')
    const localAppData = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local')
    const programFiles = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files'
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
    const programData = env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData'
    const dirs = [
      win32.join(appData, 'npm'),
      win32.join(home, '.bun', 'bin'),
      win32.join(localAppData, 'pnpm'),
      win32.join(appData, 'pnpm'),
      win32.join(localAppData, 'Volta', 'bin'),
      win32.join(home, '.volta', 'bin'),
      win32.join(programFiles, 'nodejs'),
      win32.join(localAppData, 'Programs', 'nodejs'),
      win32.join(localAppData, 'Programs', 'Git', 'cmd'),
      win32.join(programFiles, 'Git', 'cmd'),
      win32.join(programFiles, 'Git', 'bin'),
      win32.join(programFilesX86, 'Git', 'cmd'),
      win32.join(programFiles, 'GitHub CLI'),
      win32.join(localAppData, 'Programs', 'GitHub CLI'),
      win32.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      win32.join(home, 'scoop', 'shims'),
      win32.join(programData, 'chocolatey', 'bin'),
      win32.join(home, '.local', 'bin'),
      win32.join(home, '.cargo', 'bin'),
      win32.join(home, '.opencode', 'bin'),
      win32.join(home, '.gemini', 'antigravity-cli', 'bin'),
      win32.join(localAppData, 'Programs', 'Antigravity', 'bin')
    ]
    if (env.NVM_SYMLINK?.trim()) {
      dirs.unshift(env.NVM_SYMLINK.trim())
    }
    return dirs
  }
  return [
    '/opt/homebrew/bin',
    '/usr/local/bin',
    posix.join(home, '.local', 'bin'),
    posix.join(home, '.cargo', 'bin'),
    '/usr/bin',
    '/bin'
  ]
}

export function buildExtendedPath(options?: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
}): string {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const home = options?.home ?? homedir()
  const sep = platform === 'win32' ? ';' : ':'
  const current = getEnvPathValue(env, platform)
    .split(sep)
    .map((dir) => dir.trim())
    .filter(Boolean)
  const extras = getExtraPathDirs(platform, env, home)
  const seen = new Set<string>()
  const merged: string[] = []
  for (const dir of [...current, ...extras]) {
    const key = platform === 'win32' ? dir.toLowerCase() : dir
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(dir)
  }
  return merged.join(sep)
}

export const EXTENDED_PATH = buildExtendedPath()

/**
 * Builds an environment object with `EXTENDED_PATH` without duplicating `Path`/`PATH`
 * case variants on Windows.
 */
export function buildCliEnv(
  extraEnv?: Record<string, string | undefined>,
  options?: {
    baseEnv?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
    path?: string
  }
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform
  const baseEnv = options?.baseEnv ?? process.env
  const env: NodeJS.ProcessEnv = {}
  for (const [key, val] of Object.entries(baseEnv)) {
    if (platform === 'win32' && key.toLowerCase() === 'path') continue
    if (val !== undefined) env[key] = val
  }
  env.PATH =
    options?.path ??
    (options?.baseEnv || options?.platform
      ? buildExtendedPath({ platform, env: baseEnv })
      : EXTENDED_PATH)
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      if (platform === 'win32' && key.toLowerCase() === 'path' && key !== 'PATH') {
        if (val !== undefined) env.PATH = val
        continue
      }
      if (val !== undefined) env[key] = val
    }
  }
  return env
}

export function isWindowsBatchFile(executablePath: string): boolean {
  return /\.(?:cmd|bat)$/i.test(executablePath.trim())
}

export function isWindowsPowerShellScript(executablePath: string): boolean {
  return /\.ps1$/i.test(executablePath.trim())
}

function escapeWindowsPercent(value: string): string {
  // Neutralize %VAR% expansion inside cmd.exe (including inside double quotes); requires /e:on.
  return value.replace(/%/g, '%%cd:~,%')
}

function escapeWindowsBatchArg(arg: string): string {
  // Post-BatBadBut (CVE-2024-24576) batch quoting matching cross-spawn / Rust:
  // balanced double quotes keep metacharacters literal across both cmd.exe parses,
  // embedded quotes are doubled ("") so quote parity stays balanced, and %VAR% is neutralized.
  const singleLine = arg.replace(/\r\n|\r|\n/g, ' ')
  let quoted = '"'
  let backslashes = 0
  for (const ch of singleLine) {
    if (ch === '\\') {
      backslashes += 1
      continue
    }
    if (ch === '"') {
      quoted += '\\'.repeat(backslashes * 2) + '""'
    } else {
      quoted += '\\'.repeat(backslashes) + ch
    }
    backslashes = 0
  }
  quoted += '\\'.repeat(backslashes * 2) + '"'
  return escapeWindowsPercent(quoted)
}

export interface SpawnInvocation {
  command: string
  args: string[]
  windowsVerbatimArguments: boolean
}

/**
 * Adapts child_process spawn/execFile invocations for Windows `.cmd`/`.bat` shims
 * (which Node 24+ rejects with EINVAL without cmd.exe) and `.ps1` scripts while
 * avoiding shell injection (including CVE-2024-24576 batch double-parse attacks).
 */
export function buildSpawnInvocation(
  executablePath: string,
  args: string[],
  options?: { platform?: NodeJS.Platform; comspec?: string }
): SpawnInvocation {
  const platform = options?.platform ?? process.platform
  if (platform === 'win32' && isWindowsBatchFile(executablePath)) {
    const comspec = options?.comspec || process.env.COMSPEC || 'cmd.exe'
    const safeExe = `"${escapeWindowsPercent(executablePath.replace(/[\r\n"]/g, ''))}"`
    const escapedArgs = args.map(escapeWindowsBatchArg).join(' ')
    const cmdLine = escapedArgs ? `"${safeExe} ${escapedArgs}"` : `"${safeExe}"`
    return {
      command: comspec,
      args: ['/d', '/e:on', '/v:off', '/s', '/c', cmdLine],
      windowsVerbatimArguments: true
    }
  }
  if (platform === 'win32' && isWindowsPowerShellScript(executablePath)) {
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', executablePath, ...args],
      windowsVerbatimArguments: false
    }
  }
  return {
    command: executablePath,
    args,
    windowsVerbatimArguments: false
  }
}

function resolveWindowsTaskkillPath(): string {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const candidate = win32.join(sysRoot, 'System32', 'taskkill.exe')
  return existsSync(candidate) ? candidate : 'taskkill'
}

/**
 * Terminates a PID and its descendants cross-platform.
 * On Windows uses `taskkill /PID <pid> /T /F` and only falls back to direct `process.kill`
 * if `taskkill` fails, so parent wrappers like `cmd.exe` stay in the process table long enough
 * for `taskkill /T` to walk and terminate grandchild processes.
 */
export function killPidTree(
  pid: number,
  signal: NodeJS.Signals = 'SIGTERM',
  platform: NodeJS.Platform = process.platform
): void {
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  if (platform === 'win32') {
    const fallbackKill = () => {
      try {
        process.kill(pid)
      } catch {
        // Ignore ESRCH / already-exited errors
      }
    }
    try {
      execFile(
        resolveWindowsTaskkillPath(),
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true },
        (err) => {
          if (err) fallbackKill()
        }
      )
    } catch {
      fallbackKill()
    }
    return
  }

  try {
    process.kill(-pid, signal)
    return
  } catch {
    // Fall back to direct PID kill when target is not a process group leader
  }
  try {
    process.kill(pid, signal)
  } catch {
    // Ignore
  }
}

/**
 * Terminates a child process and its descendants cross-platform.
 * On POSIX uses process-group signaling; on Windows uses `taskkill /T /F` with direct kill fallback.
 */
export function killChildProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals = 'SIGTERM',
  platform: NodeJS.Platform = process.platform
): void {
  if (platform === 'win32') {
    if (child.pid && child.pid > 0) {
      killPidTree(child.pid, signal, 'win32')
      return
    }
    try {
      child.kill()
    } catch {
      // Ignore
    }
    return
  }

  if (child.pid && child.pid > 0) {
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

export function sendSignalToChild(child: ChildProcess, signal: NodeJS.Signals): void {
  killChildProcessTree(child, signal)
}

const TOOL_LIST = [...TOOL_ORDER]

interface DesktopAppSpec {
  appNames: string[]
  bundleIds: string[]
  urlSchemes?: string[]
  aliasAppNames?: string[]
  windowsDirNames?: string[]
  windowsExeNames?: string[]
}

const DESKTOP_APP_SPEC_BY_TOOL: Partial<Record<ToolType, DesktopAppSpec>> = {
  codex: {
    appNames: ['Codex'],
    // OpenAI renamed Codex.app to ChatGPT.app while keeping CFBundleIdentifier=com.openai.codex and codex:// scheme.
    aliasAppNames: ['ChatGPT'],
    bundleIds: ['com.openai.codex'],
    urlSchemes: ['codex'],
    windowsDirNames: ['Codex', 'ChatGPT'],
    windowsExeNames: ['Codex.exe', 'ChatGPT.exe']
  },
  'claude-code': {
    appNames: ['Claude'],
    bundleIds: ['com.anthropic.claudefordesktop'],
    urlSchemes: ['claude'],
    windowsDirNames: ['Claude', 'AnthropicClaude'],
    windowsExeNames: ['Claude.exe', 'claude.exe']
  },
  antigravity: {
    appNames: ['Antigravity'],
    bundleIds: ['com.google.antigravity'],
    urlSchemes: ['antigravity'],
    windowsDirNames: ['Antigravity'],
    windowsExeNames: ['Antigravity.exe']
  },
  opencode: {
    appNames: ['OpenCode'],
    bundleIds: ['ai.opencode.desktop'],
    urlSchemes: ['opencode'],
    windowsDirNames: ['OpenCode'],
    windowsExeNames: ['OpenCode.exe']
  },
  'deepseek-harness': {
    appNames: ['DeepSeek Harness'],
    bundleIds: ['com.deepseek.dsh'],
    urlSchemes: ['dsh'],
    windowsDirNames: ['DeepSeek Harness', 'DeepSeekHarness'],
    windowsExeNames: ['DeepSeek Harness.exe', 'dsh.exe']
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

function getDefaultWindowsAppSearchDirs(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string[] {
  const localAppData = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local')
  const programFiles = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files'
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  return [
    win32.join(localAppData, 'Programs'),
    localAppData,
    programFiles,
    programFilesX86
  ]
}

export function findDesktopAppExecutable(
  tool: ToolType,
  searchDirs?: string[],
  options?: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string }
): string | null {
  const platform = options?.platform ?? process.platform
  if (platform !== 'win32') return null
  const spec = DESKTOP_APP_SPEC_BY_TOOL[tool]
  if (!spec?.windowsExeNames?.length) return null

  const dirs = searchDirs ?? getDefaultWindowsAppSearchDirs(options?.env, options?.home)
  const dirNames = spec.windowsDirNames ?? spec.appNames
  for (const baseDir of dirs) {
    for (const exeName of spec.windowsExeNames) {
      const direct = join(baseDir, exeName)
      if (existsSync(direct)) return direct
    }
    for (const dirName of dirNames) {
      for (const exeName of spec.windowsExeNames) {
        const nested = join(baseDir, dirName, exeName)
        if (existsSync(nested)) return nested
      }
    }
  }
  return null
}

export function isDesktopAppInstalled(
  tool: ToolType,
  searchDirs?: string[],
  platformOverride?: NodeJS.Platform
): boolean {
  const platform = platformOverride ?? process.platform
  const spec = DESKTOP_APP_SPEC_BY_TOOL[tool]
  if (!spec) return false

  const useCache = !searchDirs && !platformOverride
  if (useCache) {
    const cached = desktopAppCache.get(tool)
    if (cached && Date.now() - cached.checkedAt < DESKTOP_APP_CACHE_TTL_MS) {
      return cached.installed
    }
  }

  let installed = false

  if (platform === 'win32') {
    installed = findDesktopAppExecutable(tool, searchDirs, { platform }) !== null
  } else {
    const dirs = searchDirs ?? ['/Applications', join(homedir(), 'Applications')]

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
  }

  if (useCache) {
    desktopAppCache.set(tool, { installed, checkedAt: Date.now() })
  }
  return installed
}

function isExecutable(path: string, platform: NodeJS.Platform): boolean {
  try {
    if (platform !== 'win32') {
      accessSync(path, constants.X_OK)
    }
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function parseWindowsPathext(pathext?: string): string[] {
  const raw = (pathext ?? process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith('.') && ext.length > 1)
  const ordered: string[] = []
  const pushUnique = (ext: string) => {
    if (!ordered.includes(ext)) ordered.push(ext)
  }
  // Prefer native executables over batch shims when both exist in the same directory.
  for (const preferred of DEFAULT_WINDOWS_PATHEXT) {
    if (raw.includes(preferred)) pushUnique(preferred)
  }
  for (const ext of raw) pushUnique(ext)
  for (const fallback of DEFAULT_WINDOWS_PATHEXT) pushUnique(fallback)
  return ordered
}

function resolveWindowsCandidate(basePath: string, exts: string[]): string | null {
  const lower = basePath.toLowerCase()
  const hasKnownExt = exts.some((ext) => lower.endsWith(ext)) || lower.endsWith('.ps1')
  if (hasKnownExt) {
    return isExecutable(basePath, 'win32') ? basePath : null
  }
  for (const ext of exts) {
    const withExt = `${basePath}${ext}`
    if (isExecutable(withExt, 'win32')) return withExt
  }
  return null
}

export function resolveExecutable(
  command: string,
  options?: {
    platform?: NodeJS.Platform
    path?: string
    pathext?: string
    home?: string
  }
): string | null {
  const platform = options?.platform ?? process.platform
  const trimmed = executableName(command)
  if (!trimmed) return null
  const home = options?.home ?? homedir()

  const hasPathSep = trimmed.includes('/') || trimmed.includes('\\') || isWindowsAbsolutePath(trimmed)
  if (hasPathSep) {
    const expanded =
      trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? join(home, trimmed.slice(2))
        : resolve(trimmed)
    if (platform === 'win32') {
      const exts = parseWindowsPathext(options?.pathext)
      return resolveWindowsCandidate(expanded, exts)
    }
    return isExecutable(expanded, platform) ? expanded : null
  }

  const pathStr = options?.path ?? EXTENDED_PATH
  const sep = platform === 'win32' ? ';' : ':'
  const exts = platform === 'win32' ? parseWindowsPathext(options?.pathext) : []

  for (const dir of pathStr.split(sep)) {
    const cleanDir = dir.trim()
    if (!cleanDir) continue
    const candidate = resolve(cleanDir, trimmed)
    if (platform === 'win32') {
      const hit = resolveWindowsCandidate(candidate, exts)
      if (hit) return hit
    } else if (isExecutable(candidate, platform)) {
      return candidate
    }
  }
  return null
}

function readVersion(executablePath: string): Promise<string | null> {
  return new Promise((resolvePromise) => {
    const invocation = buildSpawnInvocation(executablePath, ['--version'])
    execFile(
      invocation.command,
      invocation.args,
      {
        timeout: 2500,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        env: buildCliEnv()
      },
      (err, stdout) => {
        if (err) {
          resolvePromise(null)
          return
        }
        const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim()
        resolvePromise(firstLine ? firstLine.slice(0, 60) : null)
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
      const hasCli = supportsCli(tool)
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
