import { t } from '../../shared/i18n'
import { execFile as execFileCb, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, type Dirent } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { stripControlChars } from '../../shared/session-command'
import { TOOL_LABELS } from '../../shared/agents'
import type { LaunchResult, OpenNativeAppRequest } from '../../shared/types'
import {
  getDefaultAgentRegistry,
  type AgentProviderRegistry
} from '../providers/agent-registry'
import {
  DESKTOP_APP_BUNDLE_ID_BY_TOOL,
  findDesktopAppExecutable,
  resolveExecutable
} from './cli-runtime'

const execFileAsync = promisify(execFileCb)

export type LaunchPlan =
  | {
      kind: 'url'
      url: string
      fallbackApp?: string
      copyTitle: boolean
      toastMessage?: string
    }
  | {
      kind: 'iterm'
      command: string
      copyTitle: false
      toastMessage?: string
    }
  | {
      kind: 'terminal'
      command: string
      copyTitle: false
      toastMessage?: string
    }
  | {
      kind: 'app'
      appName: string
      copyTitle: boolean
      toastMessage?: string
    }

export interface NativeLauncherDeps {
  customCommand?: string
  platform?: NodeJS.Platform
  openExternal: (url: string) => Promise<void>
  execFile: (file: string, args: string[]) => Promise<void>
  writeClipboard: (text: string) => void | Promise<void>
  claudeAppSupportRoots?: string[]
  pathExists?: (path: string) => boolean
  resolveExecutable?: (command: string) => string | null
  findDesktopAppExecutable?: (tool: OpenNativeAppRequest['tool']) => string | null
}

interface ClaudeDesktopSessionRecord {
  sessionId: string
  cliSessionId: string
  cwd: string
  isArchived: boolean
  forkedFromSessionId: string | null
  lastActivityAt: number
  lastFocusedAt: number
  createdAt: number
}

export interface ResolvedClaudeDesktopSession {
  sessionId: string
  redirected: boolean
  cwdMissing: boolean
  targetCwd?: string
}

export function getDefaultClaudeAppSupportRoots(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir()
): string[] {
  if (platform === 'darwin') {
    const appSupport = join(home, 'Library', 'Application Support')
    return [join(appSupport, 'Claude'), join(appSupport, 'Claude-3p')]
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming')
    return [join(appData, 'Claude')]
  }
  return []
}

function readClaudeDesktopSessions(roots: string[]): ClaudeDesktopSessionRecord[] {
  const records: ClaudeDesktopSessionRecord[] = []
  for (const root of roots) {
    const sessionsRoot = join(root, 'claude-code-sessions')
    if (!existsSync(sessionsRoot)) continue
    let orgDirs: Dirent[]
    try {
      orgDirs = readdirSync(sessionsRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const orgEntry of orgDirs) {
      if (!orgEntry.isDirectory()) continue
      const orgPath = join(sessionsRoot, orgEntry.name)
      let workspaceDirs: Dirent[]
      try {
        workspaceDirs = readdirSync(orgPath, { withFileTypes: true })
      } catch {
        continue
      }
      for (const wsEntry of workspaceDirs) {
        if (!wsEntry.isDirectory()) continue
        const wsPath = join(orgPath, wsEntry.name)
        let files: Dirent[]
        try {
          files = readdirSync(wsPath, { withFileTypes: true })
        } catch {
          continue
        }
        for (const fileEntry of files) {
          if (!fileEntry.isFile() || !fileEntry.name.endsWith('.json') || !fileEntry.name.startsWith('local_')) {
            continue
          }
          try {
            const raw = JSON.parse(readFileSync(join(wsPath, fileEntry.name), 'utf8')) as Record<string, unknown>
            const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
            const cliSessionId = typeof raw.cliSessionId === 'string' ? raw.cliSessionId.trim() : ''
            const cwd = typeof raw.cwd === 'string' ? raw.cwd.trim() : ''
            if (!sessionId || !cliSessionId) continue
            records.push({
              sessionId,
              cliSessionId,
              cwd,
              isArchived: raw.isArchived === true,
              forkedFromSessionId:
                typeof raw.forkedFromSessionId === 'string' && raw.forkedFromSessionId.trim()
                  ? raw.forkedFromSessionId.trim()
                  : null,
              lastActivityAt: typeof raw.lastActivityAt === 'number' && Number.isFinite(raw.lastActivityAt) ? raw.lastActivityAt : 0,
              lastFocusedAt: typeof raw.lastFocusedAt === 'number' && Number.isFinite(raw.lastFocusedAt) ? raw.lastFocusedAt : 0,
              createdAt: typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0
            })
          } catch {
            // Skip unreadable or malformed session metadata files
          }
        }
      }
    }
  }
  return records
}

/**
 * Read-only resolver that redirects Claude Desktop `claude://resume` deep links away from
 * sessions whose original working directory was removed, avoiding repeated retarget/fork prompts.
 */
export function resolveClaudeDesktopSession(
  sessionId: string,
  reqCwd?: string,
  deps?: Pick<NativeLauncherDeps, 'claudeAppSupportRoots' | 'pathExists' | 'platform'>
): ResolvedClaudeDesktopSession {
  const cleanId = stripControlChars(sessionId).trim()
  const pathExists = deps?.pathExists ?? existsSync
  const cleanReqCwd = reqCwd?.trim() ?? ''
  if (cleanReqCwd && pathExists(cleanReqCwd)) {
    return { sessionId: cleanId, redirected: false, cwdMissing: false }
  }

  const roots = deps?.claudeAppSupportRoots ?? getDefaultClaudeAppSupportRoots(deps?.platform)
  const records = readClaudeDesktopSessions(roots)
  const desktopId = `local_${cleanId}`
  const sourceRecord = records.find(
    (rec) => rec.cliSessionId === cleanId || rec.sessionId === desktopId
  )
  const effectiveCwd = cleanReqCwd || sourceRecord?.cwd || ''
  if (!effectiveCwd || pathExists(effectiveCwd)) {
    return { sessionId: cleanId, redirected: false, cwdMissing: false }
  }

  const visited = new Set<string>([desktopId])
  if (sourceRecord) visited.add(sourceRecord.sessionId)
  let frontier = new Set<string>(visited)
  const liveForks: ClaudeDesktopSessionRecord[] = []

  while (frontier.size > 0) {
    const nextFrontier = new Set<string>()
    for (const rec of records) {
      if (!rec.forkedFromSessionId || !frontier.has(rec.forkedFromSessionId)) continue
      if (visited.has(rec.sessionId)) continue
      visited.add(rec.sessionId)
      nextFrontier.add(rec.sessionId)
      if (!rec.isArchived && rec.cliSessionId && rec.cwd && pathExists(rec.cwd)) {
        liveForks.push(rec)
      }
    }
    frontier = nextFrontier
  }

  if (liveForks.length > 0) {
    liveForks.sort(
      (a, b) =>
        b.lastActivityAt - a.lastActivityAt ||
        b.lastFocusedAt - a.lastFocusedAt ||
        b.createdAt - a.createdAt
    )
    const best = liveForks[0]
    return {
      sessionId: best.cliSessionId,
      redirected: best.cliSessionId !== cleanId,
      cwdMissing: true,
      targetCwd: best.cwd
    }
  }

  return { sessionId: cleanId, redirected: false, cwdMissing: true }
}

interface ElectronLauncherApis {
  shell?: {
    openExternal?: (url: string) => Promise<void>
  }
  clipboard?: {
    writeText?: (text: string) => void
  }
}

async function loadElectronLauncherApis(): Promise<ElectronLauncherApis | null> {
  if (!process.versions?.electron) return null
  try {
    const imported = (await import('electron')) as
      | (ElectronLauncherApis & { default?: ElectronLauncherApis })
      | undefined
    const candidate = imported?.default ?? imported
    if (candidate && typeof candidate === 'object') {
      return candidate
    }
  } catch {
    // Ignore outside Electron runtime
  }

  return null
}

function escapeAppleScriptString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function buildItermAppleScript(command: string): string {
  const escaped = escapeAppleScriptString(command)
  return [
    'tell application "iTerm"',
    '  activate',
    '  if (count of windows) = 0 then',
    '    create window with default profile',
    '  end if',
    '  tell current session of current window',
    `    write text "${escaped}"`,
    '  end tell',
    'end tell'
  ].join('\n')
}

function buildTerminalAppleScript(command: string): string {
  const escaped = escapeAppleScriptString(command)
  return [
    'tell application "Terminal"',
    '  activate',
    `  do script "${escaped}"`,
    'end tell'
  ].join('\n')
}

/**
 * Pure planner describing how to open a session in its native desktop app,
 * macOS Terminal.app / iTerm2, or Windows Terminal / cmd.exe.
 */
export function buildLaunchAction(
  req: OpenNativeAppRequest,
  customCommand?: string,
  registryOrPlatform?: AgentProviderRegistry | NodeJS.Platform,
  platformOverride?: NodeJS.Platform
): LaunchPlan {
  const registry =
    registryOrPlatform && typeof registryOrPlatform === 'object'
      ? registryOrPlatform
      : getDefaultAgentRegistry()
  const platform =
    typeof registryOrPlatform === 'string' ? registryOrPlatform : platformOverride
  return registry.require(req.tool).buildNativeLaunchPlan(req, customCommand, platform)
}

async function defaultExecFile(file: string, args: string[]): Promise<void> {
  await execFileAsync(file, args, { windowsHide: true })
}

async function defaultLaunchDetached(file: string, args: string[]): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    try {
      const child = spawn(file, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false
      })
      child.once('error', (err) => rejectPromise(err))
      child.once('spawn', () => {
        child.unref()
        resolvePromise()
      })
    } catch (err) {
      rejectPromise(err)
    }
  })
}

async function defaultOpenExternal(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  const electron = await loadElectronLauncherApis()
  if (electron?.shell?.openExternal) {
    await electron.shell.openExternal(url)
    return
  }
  if (platform === 'win32') {
    await defaultExecFile('cmd.exe', ['/d', '/s', '/c', 'start', '', url])
    return
  }
  await defaultExecFile('open', [url])
}

async function defaultWriteClipboard(text: string): Promise<void> {
  const electron = await loadElectronLauncherApis()
  if (electron?.clipboard?.writeText) {
    electron.clipboard.writeText(text)
    return
  }
  throw new Error('Electron clipboard is unavailable')
}

/**
 * Executes the launch plan for opening a session in its native app or terminal.
 */
export async function openInNativeApp(
  req: OpenNativeAppRequest,
  deps?: Partial<NativeLauncherDeps>
): Promise<LaunchResult> {
  const platform = deps?.platform ?? process.platform
  const openExternal = deps?.openExternal ?? ((url: string) => defaultOpenExternal(url, platform))
  const execFile = deps?.execFile ?? defaultExecFile
  const launchWindowsUi = deps?.execFile ?? defaultLaunchDetached
  const writeClipboard = deps?.writeClipboard ?? defaultWriteClipboard
  const resolveBin = deps?.resolveExecutable ?? ((cmd: string) => resolveExecutable(cmd, { platform }))
  const findDesktopExe =
    deps?.findDesktopAppExecutable ??
    ((tool: OpenNativeAppRequest['tool']) => findDesktopAppExecutable(tool, undefined, { platform }))

  let plan = buildLaunchAction(req, deps?.customCommand, undefined, platform)
  if (req.tool === 'claude-code' && plan.kind === 'url') {
    const resolved = resolveClaudeDesktopSession(req.sessionId, req.cwd, { ...deps, platform })
    if (resolved.redirected) {
      plan = {
        ...plan,
        url: 'claude://resume?session=' + encodeURIComponent(stripControlChars(resolved.sessionId)),
        toastMessage: t('原工作目录已不存在，已自动打开重定向后的 Claude 会话')
      }
    } else if (resolved.cwdMissing) {
      plan = {
        ...plan,
        toastMessage: t('原工作目录已不存在，请在 Claude 桌面端选择新目录，后续打开将自动复用新会话')
      }
    }
  }
  let copiedTitle = false

  if (plan.copyTitle && req.sessionTitle && !req.preserveClipboard) {
    try {
      await writeClipboard(req.sessionTitle)
      copiedTitle = true
    } catch {
      copiedTitle = false
    }
  }

  try {
    if (plan.kind === 'url') {
      try {
        await openExternal(plan.url)
      } catch (err) {
        if (plan.fallbackApp) {
          if (platform === 'win32') {
            const desktopExe = findDesktopExe(req.tool)
            if (!desktopExe) throw err
            await launchWindowsUi(desktopExe, [])
          } else {
            try {
              await execFile('open', ['-a', plan.fallbackApp])
            } catch (fallbackErr) {
              const bundleId = DESKTOP_APP_BUNDLE_ID_BY_TOOL[req.tool]
              if (bundleId) {
                await execFile('open', ['-b', bundleId])
              } else {
                throw fallbackErr
              }
            }
          }
          return {
            ok: true, copiedTitle,
            message: t('已打开 {0}，未能直接定位会话，请手动搜索{1}', TOOL_LABELS[req.tool], copiedTitle ? t('（标题已复制）') : '')
          }
        } else {
          throw err
        }
      }
    } else if (plan.kind === 'app') {
      if (platform === 'win32') {
        const desktopExe = findDesktopExe(req.tool)
        if (!desktopExe) {
          throw new Error(`Windows executable not found for ${req.tool}`)
        }
        await launchWindowsUi(desktopExe, [])
      } else {
        await execFile('open', ['-a', plan.appName])
      }
    } else if (plan.kind === 'iterm' || plan.kind === 'terminal') {
      if (platform === 'win32') {
        const wt = resolveBin('wt')
        if (wt) {
          await launchWindowsUi(wt, ['new-tab', 'cmd.exe', '/k', plan.command])
        } else {
          await execFile('cmd.exe', ['/d', '/c', 'start', 'CalCode', 'cmd.exe', '/k', plan.command])
        }
      } else if (plan.kind === 'iterm') {
        await execFile('osascript', ['-e', buildItermAppleScript(plan.command)])
      } else {
        await execFile('osascript', ['-e', buildTerminalAppleScript(plan.command)])
      }
    }

    return {
      ok: true,
      copiedTitle,
      message: plan.copyTitle && !copiedTitle
        ? t('已打开 {0}，请手动搜索会话', TOOL_LABELS[req.tool])
        : plan.toastMessage ?? (plan.kind === 'iterm' || plan.kind === 'terminal'
          ? t('已在终端打开 {0}', TOOL_LABELS[req.tool])
          : t('已唤起 {0}', TOOL_LABELS[req.tool]))
    }
  } catch {
    return {
      ok: false,
      copiedTitle,
      message: t('无法打开 {0}，请检查应用是否已安装并允许访问', TOOL_LABELS[req.tool])
    }
  }
}
