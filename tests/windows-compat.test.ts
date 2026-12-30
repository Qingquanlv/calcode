import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Packager } from 'electron-builder'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFakeNodeCli } from './helpers/fake-cli'
import { readAntigravityQuota } from '../src/main/adapters/antigravity-quota'
import { resolveClaudeProjectsDir } from '../src/main/adapters/claude-code-adapter'
import { resolveCodexHomeDir } from '../src/main/adapters/codex-adapter'
import { CodexQuotaReader } from '../src/main/adapters/codex-quota'
import { resolveDeepSeekHarnessRootDir } from '../src/main/adapters/deepseek-harness-adapter'
import { resolveOpenCodeDbPath } from '../src/main/adapters/opencode-adapter'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  ensureAntigravityClientSidecar,
  resolveAntigravitySidecarSpec
} from '../src/main/services/antigravity-client-bridge'
import { fetchCalendarEventsWindow, listCalendars } from '../src/main/services/calendar-service'
import { parseWindowsClipboardFileNameW } from '../src/main/services/chat-attachment-store'
import {
  buildCliEnv,
  buildExtendedPath,
  buildSpawnInvocation,
  findDesktopAppExecutable,
  isDesktopAppInstalled,
  isWindowsBatchFile,
  isWindowsPowerShellScript,
  resolveExecutable
} from '../src/main/services/cli-runtime'
import {
  buildLaunchAction,
  getDefaultClaudeAppSupportRoots,
  openInNativeApp
} from '../src/main/services/native-launcher'
import { resolveDefaultFetch } from '../src/main/services/openai-client'
import {
  buildShellCommandInvocation,
  isNodeModulesPath
} from '../src/main/services/project-git-service'
import { createLocalKeySafeStorage, SettingsStore } from '../src/main/services/settings-store'
import { SpeechService } from '../src/main/services/speech-service'
import {
  parsePersistedWindowState,
  resolveRestoredWindowBounds
} from '../src/main/services/window-bounds'
import { executableName } from '../src/shared/agents'
import { initializeLanguage } from '../src/shared/i18n'
import {
  detectPlatform,
  formatAltShortcut,
  formatPrimaryShortcut,
  getAltModLabel,
  getPrimaryModLabel,
  isMacPlatform,
  isWindowsAbsolutePath,
  isWindowsPlatform,
  normalizePathForCompare,
  stripWindowsLongPathPrefix,
  toWindowsLongPath
} from '../src/shared/platform'
import { buildSessionCommand } from '../src/shared/session-command'

const root = join(import.meta.dirname, '..')

describe('Windows compatibility', () => {
  const tempDirs: string[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    initializeLanguage('system', 'zh-CN')
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('shared platform, path, long-path, and shortcut utilities', () => {
    it('detects platform overrides and Windows drive/UNC/extended-length paths', () => {
      expect(detectPlatform('win32')).toBe('win32')
      expect(isWindowsPlatform('win32')).toBe(true)
      expect(isMacPlatform('win32')).toBe(false)
      expect(isMacPlatform('darwin')).toBe(true)

      expect(isWindowsAbsolutePath('C:\\Program Files\\CalCode\\calcode.exe')).toBe(true)
      expect(isWindowsAbsolutePath('d:/repos/中文项目/calcode')).toBe(true)
      expect(isWindowsAbsolutePath('\\\\fileserver\\share\\tool.exe')).toBe(true)
      expect(isWindowsAbsolutePath('\\\\?\\C:\\Long Path\\repo')).toBe(true)
      expect(isWindowsAbsolutePath('\\\\?\\UNC\\fileserver\\share\\repo')).toBe(true)
      expect(isWindowsAbsolutePath('/usr/local/bin/codex')).toBe(false)
      expect(isWindowsAbsolutePath('relative\\path.exe')).toBe(false)
    })

    it('handles Windows extended-length prefixes (\\?\\ and \\?\\UNC\\) cleanly', () => {
      expect(stripWindowsLongPathPrefix('\\\\?\\C:\\Users\\dev\\repo')).toBe('C:\\Users\\dev\\repo')
      expect(stripWindowsLongPathPrefix('\\\\?\\UNC\\server\\share\\proj')).toBe('\\\\server\\share\\proj')
      expect(stripWindowsLongPathPrefix('C:\\Users\\dev\\repo')).toBe('C:\\Users\\dev\\repo')

      const longDrive = `C:\\Users\\dev\\${'nested_folder_'.repeat(20)}file.txt`
      expect(toWindowsLongPath(longDrive, 'win32')).toBe(`\\\\?\\${longDrive}`)
      expect(toWindowsLongPath(longDrive, 'darwin')).toBe(longDrive)

      const longUnc = `\\\\fileserver\\share\\${'nested_folder_'.repeat(20)}file.txt`
      expect(toWindowsLongPath(longUnc, 'win32')).toBe(`\\\\?\\UNC\\${longUnc.slice(2)}`)
    })

    it('normalizes Windows paths across slash styles, casing, UNC, Chinese chars, and long-path prefixes', () => {
      expect(normalizePathForCompare('C:\\Repos\\中文 项目\\CalCode\\', 'win32')).toBe(
        normalizePathForCompare('c:/repos/中文 项目/calcode', 'win32')
      )
      expect(normalizePathForCompare('\\\\?\\C:\\Repos\\CalCode\\', 'win32')).toBe('c:/repos/calcode')
      expect(normalizePathForCompare('\\\\Server\\Share\\Work\\', 'win32')).toBe('//server/share/work')
      expect(normalizePathForCompare('C:\\', 'win32')).toBe('c:/')
      expect(normalizePathForCompare('/tmp/RepoA', 'darwin')).not.toBe(
        normalizePathForCompare('/tmp/repoa', 'darwin')
      )
    })

    it('formats Ctrl/Alt shortcuts on Windows and Command/Option shortcuts on macOS', () => {
      expect(getPrimaryModLabel('win32')).toBe('Ctrl')
      expect(getAltModLabel('win32')).toBe('Alt')
      expect(getPrimaryModLabel('darwin')).toBe('⌘')
      expect(getAltModLabel('darwin')).toBe('⌥')

      expect(formatPrimaryShortcut('S', { platform: 'win32' })).toBe('Ctrl+S')
      expect(formatPrimaryShortcut('T', { shift: true, platform: 'win32' })).toBe('Ctrl+Shift+T')
      expect(formatAltShortcut('↑', { platform: 'win32' })).toBe('Alt+↑')
      expect(formatAltShortcut('↓', { shift: true, platform: 'win32' })).toBe('Alt+Shift+↓')

      expect(formatPrimaryShortcut('S', { platform: 'darwin' })).toBe('⌘S')
      expect(formatPrimaryShortcut('T', { shift: true, platform: 'darwin' })).toBe('⇧⌘T')
      expect(formatAltShortcut('↑', { platform: 'darwin' })).toBe('⌥↑')
    })

    it('preserves spaces and Chinese characters in Windows drive, UNC, quoted, and home-relative executable paths', () => {
      expect(executableName('C:\\Program Files\\Git\\cmd\\git.exe')).toBe('C:\\Program Files\\Git\\cmd\\git.exe')
      expect(executableName('C:/Program Files/nodejs/codex.cmd')).toBe('C:/Program Files/nodejs/codex.cmd')
      expect(executableName('"C:\\Program Files\\Claude\\claude.exe" --version')).toBe(
        'C:\\Program Files\\Claude\\claude.exe'
      )
      expect(executableName('\\\\server\\share\\开发 工具\\codex.exe')).toBe('\\\\server\\share\\开发 工具\\codex.exe')
      expect(executableName('~\\.local\\bin\\agy.exe')).toBe('~\\.local\\bin\\agy.exe')
      expect(executableName('/Applications/My Tool/bin/codex')).toBe('/Applications/My Tool/bin/codex')
      expect(executableName('codex --version')).toBe('codex')
    })
  })

  describe('buildSessionCommand on Windows vs POSIX', () => {
    it('generates cmd.exe-compatible cd /d and %USERPROFILE% commands on win32 for all CLI agents', () => {
      expect(
        buildSessionCommand('codex', 'thread-123', 'D:\\Work Spaces\\中文仓库', undefined, 'win32')
      ).toBe('cd /d "D:\\Work Spaces\\中文仓库" && codex resume "thread-123"')

      expect(
        buildSessionCommand('claude-code', 'cc-42', 'C:\\Proj', '~\\.local\\bin\\claude.exe', 'win32')
      ).toBe('cd /d "C:\\Proj" && "%USERPROFILE%\\.local\\bin\\claude.exe" --resume "cc-42"')

      expect(
        buildSessionCommand('agy', 'conv-1', 'C:\\Proj', 'C:\\Program Files\\AGY\\agy.cmd', 'win32')
      ).toBe('cd /d "C:\\Proj" && "C:\\Program Files\\AGY\\agy.cmd" --resume "conv-1"')

      expect(
        buildSessionCommand('opencode', 'ses-1', 'C:\\Proj', undefined, 'win32')
      ).toBe('cd /d "C:\\Proj" && opencode --session "ses-1"')

      expect(
        buildSessionCommand('deepseek-harness', 'dsh-1', 'C:\\Proj', undefined, 'win32')
      ).toBe('cd /d "C:\\Proj" && dsh tui --resume "dsh-1"')

      expect(buildSessionCommand('antigravity', 'conv-1', 'C:\\Proj', undefined, 'win32')).toBe('')
    })

    it('escapes quotes and percent signs and strips control chars on win32', () => {
      expect(
        buildSessionCommand('codex', 'id%TEMP%\n1', 'C:\\repo"a', undefined, 'win32')
      ).toBe('cd /d "C:\\repo""a" && codex resume "id%%TEMP%%1"')
    })
  })

  describe('CLI PATH, PATHEXT resolution, batch/PowerShell spawning, and desktop app detection', () => {
    it('builds Windows PATH with semicolon delimiters, npm/Bun/pnpm/Volta/Git/WinGet/Scoop dirs, and deduplicates Path/PATH', () => {
      const extended = buildExtendedPath({
        platform: 'win32',
        home: 'C:\\Users\\dev',
        env: {
          Path: 'C:\\Windows\\System32;C:\\Program Files\\nodejs;c:\\windows\\system32',
          APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
          LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
          ProgramFiles: 'C:\\Program Files',
          NVM_SYMLINK: 'C:\\nvm4w\\nodejs'
        }
      })

      const parts = extended.split(';')
      expect(parts[0]).toBe('C:\\Windows\\System32')
      expect(parts[1]).toBe('C:\\Program Files\\nodejs')
      expect(parts.filter((p) => p.toLowerCase() === 'c:\\windows\\system32')).toHaveLength(1)
      expect(parts).toContain('C:\\nvm4w\\nodejs')
      expect(parts).toContain('C:\\Users\\dev\\AppData\\Roaming\\npm')
      expect(parts).toContain('C:\\Users\\dev\\.bun\\bin')
      expect(parts).toContain('C:\\Users\\dev\\AppData\\Local\\pnpm')
      expect(parts).toContain('C:\\Program Files\\Git\\cmd')
      expect(parts).toContain('C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Links')
      expect(parts).toContain('C:\\Users\\dev\\scoop\\shims')

      const env = buildCliEnv(
        { GH_PROMPT_DISABLED: '1' },
        {
          platform: 'win32',
          baseEnv: { Path: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\dev' },
          path: extended
        }
      )
      expect(env.Path).toBeUndefined()
      expect(env.PATH).toBe(extended)
      expect(env.GH_PROMPT_DISABLED).toBe('1')
      expect(env.USERPROFILE).toBe('C:\\Users\\dev')
    })

    it('prefers .exe and .cmd over extensionless POSIX npm shims when resolving executables on win32', () => {
      const npmDir = makeTempDir('calcode-win-npm-')
      writeFileSync(join(npmDir, 'codex'), '#!/bin/sh\nnode codex.js "$@"\n', 'utf8')
      writeFileSync(join(npmDir, 'codex.cmd'), '@echo off\r\nnode codex.js %*\r\n', 'utf8')
      writeFileSync(join(npmDir, 'gh'), '#!/bin/sh\n', 'utf8')
      writeFileSync(join(npmDir, 'gh.cmd'), '@echo off\r\n', 'utf8')
      writeFileSync(join(npmDir, 'gh.exe'), 'MZ', 'utf8')
      writeFileSync(join(npmDir, 'custom.ps1'), 'Write-Output "ok"\r\n', 'utf8')

      expect(
        resolveExecutable('codex', { platform: 'win32', path: npmDir, pathext: '.COM;.EXE;.BAT;.CMD' })
      ).toBe(join(npmDir, 'codex.cmd'))
      expect(
        resolveExecutable('gh', { platform: 'win32', path: npmDir, pathext: '.COM;.EXE;.BAT;.CMD' })
      ).toBe(join(npmDir, 'gh.exe'))
      expect(
        resolveExecutable(join(npmDir, 'codex'), { platform: 'win32', pathext: '.COM;.EXE;.BAT;.CMD' })
      ).toBe(join(npmDir, 'codex.cmd'))
      expect(
        resolveExecutable(join(npmDir, 'custom.ps1'), { platform: 'win32', pathext: '.COM;.EXE;.BAT;.CMD' })
      ).toBe(join(npmDir, 'custom.ps1'))
    })

    it('wraps Windows .cmd/.bat via cmd.exe and .ps1 via powershell.exe while keeping .exe direct', () => {
      expect(isWindowsBatchFile('C:\\npm\\codex.cmd')).toBe(true)
      expect(isWindowsBatchFile('C:\\npm\\tool.BAT')).toBe(true)
      expect(isWindowsBatchFile('C:\\npm\\codex.exe')).toBe(false)
      expect(isWindowsPowerShellScript('C:\\scripts\\agent.ps1')).toBe(true)
      expect(isWindowsPowerShellScript('C:\\scripts\\agent.cmd')).toBe(false)

      const exeInv = buildSpawnInvocation('C:\\Tools\\codex.exe', ['exec', 'hello & world'], {
        platform: 'win32'
      })
      expect(exeInv).toEqual({
        command: 'C:\\Tools\\codex.exe',
        args: ['exec', 'hello & world'],
        windowsVerbatimArguments: false
      })

      const cmdInv = buildSpawnInvocation(
        'C:\\Program Files\\npm\\codex.cmd',
        ['exec', '--name', 'fix "quote" & %PATH% | test\\'],
        { platform: 'win32', comspec: 'C:\\Windows\\System32\\cmd.exe' }
      )
      expect(cmdInv.command).toBe('C:\\Windows\\System32\\cmd.exe')
      expect(cmdInv.windowsVerbatimArguments).toBe(true)
      expect(cmdInv.args.slice(0, 5)).toEqual(['/d', '/e:on', '/v:off', '/s', '/c'])
      expect(cmdInv.args[5]).toContain('"C:\\Program Files\\npm\\codex.cmd"')
      // Balanced double-quote batch escaping (post-BatBadBut CVE-2024-24576):
      // embedded quotes doubled, trailing backslash doubled, %VAR% neutralized via %%cd:~,%
      expect(cmdInv.args[5]).toContain('"fix ""quote"" & %%cd:~,%PATH%%cd:~,% | test\\\\"')
      expect(cmdInv.args[5]).not.toContain('^"')

      const ps1Inv = buildSpawnInvocation('C:\\Tools\\run.ps1', ['--flag', 'value'], {
        platform: 'win32'
      })
      expect(ps1Inv).toEqual({
        command: 'powershell.exe',
        args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Tools\\run.ps1', '--flag', 'value'],
        windowsVerbatimArguments: false
      })
    })

    it('detects Windows desktop applications in install roots', () => {
      const programsDir = makeTempDir('calcode-win-apps-')
      mkdirSync(join(programsDir, 'Claude'), { recursive: true })
      writeFileSync(join(programsDir, 'Claude', 'Claude.exe'), 'MZ')
      mkdirSync(join(programsDir, 'Antigravity'), { recursive: true })
      writeFileSync(join(programsDir, 'Antigravity', 'Antigravity.exe'), 'MZ')

      expect(isDesktopAppInstalled('claude-code', [programsDir], 'win32')).toBe(true)
      expect(findDesktopAppExecutable('claude-code', [programsDir], { platform: 'win32' })).toBe(
        join(programsDir, 'Claude', 'Claude.exe')
      )
      expect(isDesktopAppInstalled('antigravity', [programsDir], 'win32')).toBe(true)
      expect(isDesktopAppInstalled('opencode', [programsDir], 'win32')).toBe(false)
    })
  })

  describe('agent storage discovery and AGY Client Windows Named Pipe sidecar', () => {
    it('resolves Codex, Claude Code, OpenCode, and DeepSeek Harness directories on Windows', () => {
      expect(
        resolveCodexHomeDir(undefined, { env: { CODEX_HOME: 'D:\\AgentData\\.codex' }, home: 'C:\\Users\\dev' })
      ).toBe('D:\\AgentData\\.codex')

      expect(
        resolveClaudeProjectsDir(undefined, {
          env: { CLAUDE_CONFIG_DIR: 'D:\\AgentData\\.claude' },
          home: 'C:\\Users\\dev'
        })
      ).toBe(join('D:\\AgentData\\.claude', 'projects'))

      const localOpenCodeDb = join('C:\\Users\\dev\\AppData\\Local', 'opencode', 'opencode.db')
      expect(
        resolveOpenCodeDbPath(undefined, {
          platform: 'win32',
          home: 'C:\\Users\\dev',
          env: {
            LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
            APPDATA: 'C:\\Users\\dev\\AppData\\Roaming'
          },
          pathExists: (p) => p === localOpenCodeDb
        })
      ).toBe(localOpenCodeDb)

      const dshDir = join('C:\\Users\\dev', '.dsh')
      expect(
        resolveDeepSeekHarnessRootDir(undefined, {
          platform: 'win32',
          home: 'C:\\Users\\dev',
          env: {
            LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local',
            APPDATA: 'C:\\Users\\dev\\AppData\\Roaming'
          },
          pathExists: (p) => p === dshDir
        })
      ).toBe(dshDir)
    })

    it('generates Windows Named Pipe and run-bridge.cmd sidecar spec for AGY Client on win32', () => {
      const fakeHome = makeTempDir('calcode-win-agy-home-')
      const fakeRepo = makeTempDir('calcode-win-agy-repo-')
      const sidecarsDir = join(fakeHome, 'sidecars')

      const spec = resolveAntigravitySidecarSpec({
        cwd: fakeRepo,
        projectName: 'Demo',
        homeDir: fakeHome,
        sidecarsBaseDir: sidecarsDir,
        platform: 'win32'
      })
      expect(spec.socketPath.startsWith('\\\\.\\pipe\\calcode-ab-')).toBe(true)
      expect(spec.sidecarConfig.command).toBe('cmd.exe')
      expect(spec.sidecarConfig.args).toEqual(['/d', '/c', 'run-bridge.cmd'])

      const explicitDirSpec = resolveAntigravitySidecarSpec({
        cwd: fakeRepo,
        projectName: 'Demo',
        homeDir: fakeHome,
        sidecarsBaseDir: sidecarsDir,
        bridgeSocketDir: join(fakeHome, 'custom-sockets'),
        platform: 'win32'
      })
      expect(explicitDirSpec.socketPath.startsWith('\\\\.\\pipe\\calcode-ab-')).toBe(true)
      expect(explicitDirSpec.socketPath).not.toBe(spec.socketPath)

      const provisioned = ensureAntigravityClientSidecar({
        cwd: fakeRepo,
        projectName: 'Demo',
        homeDir: fakeHome,
        sidecarsBaseDir: sidecarsDir,
        nodeExecPath: 'C:\\Program Files\\CalCode\\CalCode.exe',
        platform: 'win32'
      })
      expect(existsSync(join(provisioned.sidecarDir, 'sidecar.json'))).toBe(true)
      expect(existsSync(join(provisioned.sidecarDir, 'run-bridge.cmd'))).toBe(true)
      expect(existsSync(join(provisioned.sidecarDir, 'bridge.mjs'))).toBe(true)
      const cmdScript = readFileSync(join(provisioned.sidecarDir, 'run-bridge.cmd'), 'utf8')
      expect(cmdScript).toContain('ELECTRON_RUN_AS_NODE=1')
      expect(cmdScript).toContain('CALCODE_BRIDGE_SOCKET=')
      expect(cmdScript).toContain('bridge.mjs')
      const bridgeScript = readFileSync(join(provisioned.sidecarDir, 'bridge.mjs'), 'utf8')
      expect(bridgeScript).not.toContain("shell: process.platform === 'win32'")
      expect(bridgeScript).toContain('windowsVerbatimArguments: true')
      expect(bridgeScript).toContain('PATHEXT')
      expect(bridgeScript).toContain('resolveAgentApiCommand')
      expect(bridgeScript).toContain('escapeWindowsBatchArg')
      expect(bridgeScript).toContain('%%cd:~,%')
      expect(bridgeScript).toContain('finishExitIfIdle')
      expect(bridgeScript).toContain('isNamedPipe')
    })

    it('reads Antigravity quota via buildSpawnInvocation and respects CODEX_HOME in CodexQuotaReader', async () => {
      const cliDir = makeTempDir('calcode-win-quota-cli-')
      const fakeAgy = writeFakeNodeCli(
        cliDir,
        'agy',
        `console.log(JSON.stringify({
          status: 'SUCCESS',
          command: {
            data: {
              groups: [{
                name: 'Gemini Models',
                buckets: [{ id: 'gemini-5h', window: '5h', remaining_fraction: 0.75, reset_time: '2026-12-30T20:00:00Z' }]
              }]
            }
          }
        }))`
      )
      const nowMs = Date.parse('2026-12-30T15:00:00Z')
      const quotaRes = await readAntigravityQuota({ command: fakeAgy, nowMs })
      expect(quotaRes).toEqual({
        kind: 'ok',
        observedAt: nowMs,
        quota: {
          groups: [
            {
              id: 'gemini',
              label: 'Gemini',
              window5h: { usedPct: 25, resetAt: Date.parse('2026-12-30T20:00:00Z') },
              windowWeek: null
            }
          ],
          window5h: { usedPct: 25, resetAt: Date.parse('2026-12-30T20:00:00Z') },
          windowWeek: null,
          usedPct: 25,
          resetAt: Date.parse('2026-12-30T20:00:00Z')
        }
      })

      const codexHome = makeTempDir('calcode-win-codex-home-')
      const rolloutDir = join(codexHome, 'sessions', '2026', '12', '30')
      mkdirSync(rolloutDir, { recursive: true })
      writeFileSync(
        join(rolloutDir, 'rollout-1.jsonl'),
        JSON.stringify({
          type: 'event_msg',
          timestamp: '2026-12-30T14:55:00Z',
          payload: {
            type: 'token_count',
            rate_limits: {
              limit_id: 'codex',
              primary: { window_minutes: 300, used_percent: 42, resets_at: Math.floor(Date.parse('2026-12-30T19:00:00Z') / 1000) }
            }
          }
        }) + '\n',
        'utf8'
      )
      const prevCodexHome = process.env.CODEX_HOME
      process.env.CODEX_HOME = codexHome
      try {
        const reader = new CodexQuotaReader()
        const obs = await reader.read(new AbortController().signal, nowMs)
        expect(obs?.quota?.usedPct).toBe(42)
      } finally {
        if (prevCodexHome === undefined) delete process.env.CODEX_HOME
        else process.env.CODEX_HOME = prevCodexHome
      }
    })
  })

  describe('native-launcher on Windows', () => {
    it('resolves Claude Desktop AppData roots on win32', () => {
      const roots = getDefaultClaudeAppSupportRoots(
        'win32',
        { APPDATA: 'C:\\Users\\dev\\AppData\\Roaming' },
        'C:\\Users\\dev'
      )
      expect(roots).toEqual([join('C:\\Users\\dev\\AppData\\Roaming', 'Claude')])
    })

    it('launches terminal sessions via Windows Terminal (wt.exe) when installed, or falls back to cmd.exe', async () => {
      const plan = buildLaunchAction(
        { tool: 'codex', sessionId: 'thr-1', sessionTitle: 'Demo', cwd: 'D:\\repo', mode: 'terminal' },
        undefined,
        'win32'
      )
      expect(plan).toEqual({
        kind: 'terminal',
        command: 'cd /d "D:\\repo" && codex resume "thr-1"',
        copyTitle: false
      })

      const execWithWt = vi.fn(async () => {})
      const resWt = await openInNativeApp(
        { tool: 'codex', sessionId: 'thr-1', sessionTitle: 'Demo', cwd: 'D:\\repo', mode: 'terminal' },
        {
          platform: 'win32',
          execFile: execWithWt,
          openExternal: vi.fn(async () => {}),
          writeClipboard: vi.fn(),
          resolveExecutable: (cmd) =>
            cmd === 'wt' ? 'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe' : null
        }
      )
      expect(resWt.ok).toBe(true)
      expect(execWithWt).toHaveBeenCalledWith(
        'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\wt.exe',
        ['new-tab', 'cmd.exe', '/k', 'cd /d "D:\\repo" && codex resume "thr-1"']
      )

      const execFallback = vi.fn(async () => {})
      const resCmd = await openInNativeApp(
        { tool: 'agy', sessionId: 'conv-1', sessionTitle: 'Demo', cwd: 'D:\\repo', mode: 'terminal' },
        {
          platform: 'win32',
          execFile: execFallback,
          openExternal: vi.fn(async () => {}),
          writeClipboard: vi.fn(),
          resolveExecutable: () => null
        }
      )
      expect(resCmd.ok).toBe(true)
      expect(execFallback).toHaveBeenCalledWith('cmd.exe', [
        '/d',
        '/c',
        'start',
        'CalCode',
        'cmd.exe',
        '/k',
        'cd /d "D:\\repo" && agy --resume "conv-1"'
      ])
    })

    it('launches Windows desktop apps directly instead of macOS open -a', async () => {
      const execFile = vi.fn(async () => {})
      const writeClipboard = vi.fn()
      const res = await openInNativeApp(
        { tool: 'opencode', sessionId: 'ses-1', sessionTitle: 'Refactor' },
        {
          platform: 'win32',
          execFile,
          openExternal: vi.fn(async () => {}),
          writeClipboard,
          findDesktopAppExecutable: (tool) =>
            tool === 'opencode' ? 'C:\\Program Files\\OpenCode\\OpenCode.exe' : null
        }
      )
      expect(res.ok).toBe(true)
      expect(res.copiedTitle).toBe(true)
      expect(execFile).toHaveBeenCalledWith('C:\\Program Files\\OpenCode\\OpenCode.exe', [])
    })
  })

  describe('Git shell, clipboard, SQLite/local-key storage, multi-monitor DPI bounds, proxy, and fallbacks', () => {
    it('selects cmd.exe on win32 and /bin/sh on POSIX for project shell commands and normalizes node_modules', () => {
      expect(buildShellCommandInvocation('npm run check', 'win32', 'C:\\Windows\\System32\\cmd.exe')).toEqual({
        file: 'C:\\Windows\\System32\\cmd.exe',
        args: ['/d', '/s', '/c', 'npm run check']
      })
      expect(buildShellCommandInvocation('npm run check', 'darwin')).toEqual({
        file: '/bin/sh',
        args: ['-lc', 'npm run check']
      })
      expect(isNodeModulesPath('node_modules')).toBe(true)
      expect(isNodeModulesPath('packages\\web\\node_modules\\')).toBe(true)
      expect(isNodeModulesPath('packages/web/node_modules/')).toBe(true)
      expect(isNodeModulesPath('src/node_modules_helper')).toBe(false)
    })

    it('decodes Windows Explorer FileNameW UTF-16LE clipboard buffers', () => {
      const buf = Buffer.from('C:\\Users\\dev\\Pictures\\截图 shot.png\0trailing', 'utf16le')
      expect(parseWindowsClipboardFileNameW(buf)).toEqual(['C:\\Users\\dev\\Pictures\\截图 shot.png'])
      expect(parseWindowsClipboardFileNameW(Buffer.alloc(0))).toEqual([])
    })

    it('persists SQLite with WAL + busy_timeout and encrypts/decrypts credentials via local key storage', () => {
      const dir = makeTempDir('calcode-win-db-')
      const dbPath = join(dir, '中文 目录', 'app-cache.sqlite')
      const cache = new AppCacheDb(dbPath)
      try {
        cache.setSetting('test_key', 'ok')
        expect(cache.getSetting('test_key')).toBe('ok')
      } finally {
        cache.close()
      }

      const storage = createLocalKeySafeStorage(join(dir, '中文 目录', '.local-secret.key'))
      expect(storage.isEncryptionAvailable()).toBe(true)
      const cipher = storage.encryptString('sk-test-123456')
      expect(storage.decryptString(cipher)).toBe('sk-test-123456')
      expect(typeof resolveDefaultFetch()).toBe('function')
    })

    it('defaults closeToTrayOnClose to true and persists updates through SettingsStore', () => {
      const cache = new AppCacheDb(':memory:')
      try {
        const store = new SettingsStore(cache)
        expect(store.closeToTrayEnabled()).toBe(true)
        expect(store.getSettings().closeToTrayOnClose).toBe(true)

        const disabled = store.saveSettings({ closeToTrayOnClose: false })
        expect(store.closeToTrayEnabled()).toBe(false)
        expect(disabled.closeToTrayOnClose).toBe(false)
        expect(store.getSettings().closeToTrayOnClose).toBe(false)

        const enabled = store.saveSettings({ closeToTrayOnClose: true })
        expect(store.closeToTrayEnabled()).toBe(true)
        expect(enabled.closeToTrayOnClose).toBe(true)
        expect(store.getSettings().closeToTrayOnClose).toBe(true)
      } finally {
        cache.close()
      }
    })

    it('clamps restored window bounds onto visible displays after monitor disconnect or 125%/150% DPI scaling', () => {
      const saved = parsePersistedWindowState(
        JSON.stringify({ x: 2600, y: 100, width: 1440, height: 860, isMaximized: false })
      )
      expect(saved).not.toBeNull()

      // Simulate disconnecting secondary monitor and switching primary monitor to 150% DPI (1280x720 logical workArea)
      const primary150Dpi = { x: 0, y: 0, width: 1280, height: 680 }
      const restored = resolveRestoredWindowBounds(saved, [primary150Dpi], primary150Dpi)
      expect(restored.x).toBeGreaterThanOrEqual(0)
      expect(restored.y).toBeGreaterThanOrEqual(0)
      expect(restored.width).toBeLessThanOrEqual(1280)
      expect(restored.height).toBeLessThanOrEqual(680)
      expect(restored.x! + restored.width).toBeLessThanOrEqual(1280)
      expect(restored.y! + restored.height).toBeLessThanOrEqual(680)
    })

    it('returns clear non-macOS fallbacks when Apple Calendar or Speech helpers are unavailable on win32', async () => {
      const calList = await listCalendars('/nonexistent/calendar-helper', 'win32')
      expect(calList.ok).toBe(false)
      if (!calList.ok) {
        expect(calList.message).toContain('仅保存在本地')
      }

      const calEvents = await fetchCalendarEventsWindow({
        helperPath: '/nonexistent/calendar-helper',
        startAt: Date.UTC(2026, 0, 1),
        endAt: Date.UTC(2026, 0, 2),
        platform: 'win32'
      })
      expect(calEvents.ok).toBe(false)
      if (!calEvents.ok) {
        expect(calEvents.message).toContain('仅保存在本地')
      }

      const speech = new SpeechService({
        helperPath: '/nonexistent/speech-helper',
        onEvent: vi.fn(),
        platform: 'win32'
      })
      const started = await speech.start('zh-CN')
      expect(started.ok).toBe(false)
      expect(started.error).toContain('Win+H')
    })
  })

  describe('Windows packaging, CI workflow, build scripts, and acceptance script', () => {
    it('declares valid Windows x64/ARM64 NSIS & Portable targets and preserves userData on uninstall', async () => {
      const builder = new Packager({ projectDir: root })
      await builder.validateConfig()

      expect(builder.config.win?.icon).toBe('build/icon.ico')
      expect(builder.config.nsis?.oneClick).toBe(false)
      expect(builder.config.nsis?.allowToChangeInstallationDirectory).toBe(true)
      expect(builder.config.nsis?.deleteAppDataOnUninstall).toBe(false)
      expect(builder.config.nsis?.buildUniversalInstaller).toBe(false)

      const publishConfig = Array.isArray(builder.config.publish)
        ? builder.config.publish[0]
        : builder.config.publish
      expect(publishConfig).toMatchObject({
        provider: 'github',
        owner: 'Qingquanlv',
        repo: 'calcode'
      })

      const winExtra = (builder.config.win?.extraResources ?? []) as Array<{ from?: string; to?: string }>
      expect(winExtra.some((entry) => entry.from === 'build/icon.ico' && entry.to === 'icon.ico')).toBe(true)
      expect(winExtra.some((entry) => entry.from === 'build/icon.png' && entry.to === 'icon.png')).toBe(true)

      const topExtra = (builder.config.extraResources ?? []) as Array<{ from?: string }>
      expect(topExtra.some((entry) => entry.from === 'resources/THIRD_PARTY_NOTICES.txt')).toBe(true)
      expect(topExtra.some((entry) => entry.from?.includes('calendar-helper'))).toBe(false)
      expect(topExtra.some((entry) => entry.from?.includes('speech-helper'))).toBe(false)

      const macExtra = (builder.config.mac?.extraResources ?? []) as Array<{ from?: string }>
      expect(macExtra.some((entry) => entry.from === 'resources/calendar-helper')).toBe(true)
      expect(macExtra.some((entry) => entry.from === 'resources/speech-helper')).toBe(true)
    })

    it('provides a multi-resolution PNG-compressed build/icon.ico and uploads latest*.yml in Windows CI', () => {
      const icoPath = join(root, 'build', 'icon.ico')
      expect(existsSync(icoPath)).toBe(true)
      const ico = readFileSync(icoPath)
      expect(ico.length).toBeGreaterThan(22)
      expect(ico.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0x01, 0x00]))).toBe(true)

      const count = ico.readUInt16LE(4)
      expect(count).toBeGreaterThanOrEqual(6)

      const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      for (let i = 0; i < count; i += 1) {
        const entryOffset = 6 + i * 16
        const bytesInRes = ico.readUInt32LE(entryOffset + 8)
        const imageOffset = ico.readUInt32LE(entryOffset + 12)
        expect(bytesInRes).toBeGreaterThan(pngSig.length)
        expect(imageOffset + bytesInRes).toBeLessThanOrEqual(ico.length)
        expect(ico.subarray(imageOffset, imageOffset + 8).equals(pngSig)).toBe(true)
      }

      const workflow = readFileSync(join(root, '.github/workflows/windows-package.yml'), 'utf8')
      expect(workflow).toContain('dist/*.exe')
      expect(workflow).toContain('dist/*.blockmap')
      expect(workflow).toContain('dist/latest*.yml')
      expect(workflow).toMatch(/electron-builder\s+--win\s+nsis\s+--x64\s+--arm64\s+--publish\s+never/)
    })

    it('skips macOS Swift helper compilation cleanly on win32 and exposes Windows npm scripts & verification script', async () => {
      const { runHelperBuild } = (await import(join(root, 'scripts/build-helpers.mjs'))) as {
        runHelperBuild: (platform?: string, rootDir?: string) => { skipped: boolean; status: number }
      }
      expect(runHelperBuild('win32', root)).toEqual({ skipped: true, status: 0 })

      const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
        scripts: Record<string, string>
      }
      expect(pkg.scripts.start).toBe('electron-vite preview')
      expect(pkg.scripts['build:helper']).toBe('node scripts/build-helpers.mjs')
      expect(pkg.scripts['build:win']).toContain('electron-builder --win')
      expect(pkg.scripts['build:win:x64']).toContain('--x64')
      expect(pkg.scripts['build:win:arm64']).toContain('--arm64')
      expect(pkg.scripts['build:win:portable']).toContain('portable')
      expect(pkg.scripts['build:win:dir']).toContain('electron-builder --win dir')

      expect(existsSync(join(root, '.github/workflows/windows-package.yml'))).toBe(true)
      expect(existsSync(join(root, 'scripts/verify-windows.ps1'))).toBe(true)

      const ciWorkflow = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')
      const windowsJob = ciWorkflow.split(/^  windows:$/m)[1]?.split(/^  \w+:/m)[0] ?? ''
      expect(windowsJob).toMatch(/^\s*-\s*run:\s*npm test\s*$/m)
      expect(windowsJob).not.toContain('npx vitest run tests/windows-compat.test.ts')
    })

    it('generates cross-platform fake Node CLI launchers for both win32 (.cmd) and POSIX', () => {
      const winDir = makeTempDir('calcode-fake-cli-win-')
      const winLauncher = writeFakeNodeCli(
        winDir,
        'fake codex',
        '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)))\n',
        { platform: 'win32' }
      )
      expect(winLauncher).toBe(join(winDir, 'fake codex.cmd'))
      expect(existsSync(join(winDir, 'fake codex.cjs'))).toBe(true)
      const cmdContent = readFileSync(winLauncher, 'utf8')
      expect(cmdContent.startsWith('@echo off\r\n')).toBe(true)
      expect(cmdContent).toContain(`"${process.execPath}"`)
      expect(cmdContent).toContain(`"${join(winDir, 'fake codex.cjs')}"`)
      expect(cmdContent).toContain('%*')
      const winScript = readFileSync(join(winDir, 'fake codex.cjs'), 'utf8')
      expect(winScript.startsWith('#!')).toBe(false)

      const posixDir = makeTempDir('calcode-fake-cli-posix-')
      const posixLauncher = writeFakeNodeCli(
        posixDir,
        'fake agy.mjs',
        '#!/usr/bin/env node\nimport { stdout } from "node:process"\nstdout.write(JSON.stringify(process.argv.slice(2)))\n',
        { platform: 'darwin' }
      )
      expect(posixLauncher).toBe(join(posixDir, 'fake agy.mjs'))
      expect(posixLauncher).not.toBe(join(posixDir, 'fake agy.script.mjs'))
      expect(existsSync(join(posixDir, 'fake agy.script.mjs'))).toBe(true)
      const shContent = readFileSync(posixLauncher, 'utf8')
      expect(shContent.startsWith('#!/bin/sh\n')).toBe(true)
      expect(shContent).toContain(process.execPath)
      expect(shContent).toContain('"$@"')
      if (process.platform !== 'win32') {
        expect(statSync(posixLauncher).mode & 0o111).not.toBe(0)
      }

      const liveDir = makeTempDir('calcode-fake-cli-live-')
      const liveLauncher = writeFakeNodeCli(
        liveDir,
        'echo-tool',
        'const fs = require("node:fs"); console.log(JSON.stringify({ args: process.argv.slice(2), stdin: fs.readFileSync(0, "utf8") }));'
      )
      const inv = buildSpawnInvocation(liveLauncher, ['hello world', 'a&b'])
      const out = spawnSync(inv.command, inv.args, {
        input: 'payload',
        encoding: 'utf8',
        windowsVerbatimArguments: inv.windowsVerbatimArguments
      })
      expect(out.status).toBe(0)
      expect(JSON.parse(out.stdout.trim())).toEqual({
        args: ['hello world', 'a&b'],
        stdin: 'payload'
      })
    })
  })
})
