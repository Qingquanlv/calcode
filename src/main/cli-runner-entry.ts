import { execFile, spawn, type ChildProcess } from 'node:child_process'
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs'
import { join } from 'node:path'

// Keep cli-runner-entry.ts free of relative TypeScript imports so Node can execute
// it directly in tests without a bundler as well as via out/main/cli-runner.js.

interface RunnerSpec {
  executable: string
  args: string[]
  stdinPayload: string
  cwd: string
  env?: Record<string, string | undefined>
  lockToken: string
}

interface RunnerMeta {
  runId: string
  purpose: 'launch' | 'resume'
  tool: string
  eventId?: string | null
  sessionId?: string | null
  runnerPid: number
  childPid: number | null
  cwd: string
  startedAt: number
  finishedAt: number | null
  exitCode: number | null
  signal: NodeJS.Signals | null
  spawnError?: string | null
  lockToken: string
}

function escapeWindowsPercent(value: string): string {
  return value.replace(/%/g, '%%cd:~,%')
}

function escapeWindowsBatchArg(arg: string): string {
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

function buildSpawnInvocation(
  executablePath: string,
  args: string[]
): { command: string; args: string[]; windowsVerbatimArguments: boolean } {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(executablePath.trim())) {
    const comspec = process.env.COMSPEC || 'cmd.exe'
    const safeExe = `"${escapeWindowsPercent(executablePath.replace(/[\r\n"]/g, ''))}"`
    const escapedArgs = args.map(escapeWindowsBatchArg).join(' ')
    const cmdLine = escapedArgs ? `"${safeExe} ${escapedArgs}"` : `"${safeExe}"`
    return {
      command: comspec,
      args: ['/d', '/e:on', '/v:off', '/s', '/c', cmdLine],
      windowsVerbatimArguments: true
    }
  }
  if (process.platform === 'win32' && /\.ps1$/i.test(executablePath.trim())) {
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', executablePath, ...args],
      windowsVerbatimArguments: false
    }
  }
  return { command: executablePath, args, windowsVerbatimArguments: false }
}

function mergeProcessEnv(extraEnv?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  if (!extraEnv) return process.env
  const env: NodeJS.ProcessEnv = {}
  const hasExplicitPath =
    process.platform === 'win32' &&
    Object.keys(extraEnv).some((key) => key.toLowerCase() === 'path' && extraEnv[key] !== undefined)
  for (const [key, val] of Object.entries(process.env)) {
    if (hasExplicitPath && key.toLowerCase() === 'path') continue
    if (val !== undefined) env[key] = val
  }
  for (const [key, val] of Object.entries(extraEnv)) {
    if (val === undefined) continue
    if (process.platform === 'win32' && key.toLowerCase() === 'path') {
      env.PATH = val
      continue
    }
    env[key] = val
  }
  return env
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    if (child.pid && child.pid > 0) {
      const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
      const candidate = join(sysRoot, 'System32', 'taskkill.exe')
      const taskkillBin = existsSync(candidate) ? candidate : 'taskkill'
      const fallbackKill = () => {
        try {
          child.kill()
        } catch {
          // Ignore kill error
        }
      }
      try {
        execFile(
          taskkillBin,
          ['/PID', String(child.pid), '/T', '/F'],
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
      child.kill()
    } catch {
      // Ignore kill error
    }
    return
  }
  if (child.pid && child.pid > 0) {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // Fall back to direct child kill when child is not a process group leader.
    }
  }
  try {
    child.kill(signal)
  } catch {
    // Ignore kill error
  }
}

function writeMetaAtomic(metaPath: string, meta: RunnerMeta): void {
  const payload = JSON.stringify(meta)
  const tmpPath = `${metaPath}.${process.pid}.tmp`
  writeFileSync(tmpPath, payload, { mode: 0o600 })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(tmpPath, metaPath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        if (attempt === 2) {
          writeFileSync(metaPath, payload, { mode: 0o600 })
          try {
            unlinkSync(tmpPath)
          } catch {
            // Ignore cleanup failure
          }
          return
        }
        continue
      }
      throw err
    }
  }
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function main(): void {
  const runDir = process.argv[2]
  if (!runDir || !existsSync(runDir)) {
    process.exit(2)
  }

  const specPath = join(runDir, 'spec.json')
  const metaPath = join(runDir, 'meta.json')
  const lockPath = join(runDir, 'runner.lock')
  const stopFlagPath = join(runDir, 'stop.flag')
  const stdoutPath = join(runDir, 'stdout.log')
  const stderrPath = join(runDir, 'stderr.log')

  const spec = readJsonFile<RunnerSpec>(specPath)
  const existingMeta = readJsonFile<RunnerMeta>(metaPath)
  if (!spec || !existingMeta) {
    process.exit(2)
  }

  // Delete spec.json immediately after loading so prompts or tokens do not linger on disk.
  try {
    unlinkSync(specPath)
  } catch {
    // Ignore cleanup error
  }

  // Keep lock file owned by this runner while active.
  try {
    writeFileSync(lockPath, spec.lockToken, { mode: 0o600 })
  } catch {
    // Ignore lock write error
  }

  const meta: RunnerMeta = {
    ...existingMeta,
    runnerPid: process.pid,
    lockToken: spec.lockToken
  }
  writeMetaAtomic(metaPath, meta)

  const stdoutFd = openSync(stdoutPath, 'a', 0o600)
  const stderrFd = openSync(stderrPath, 'a', 0o600)

  let finalized = false
  let stopRequested = false
  let forceKillTimer: NodeJS.Timeout | null = null
  let stopPollTimer: NodeJS.Timeout | null = null
  let child: ChildProcess | null = null

  const cleanupLock = () => {
    try {
      if (existsSync(lockPath)) unlinkSync(lockPath)
    } catch {
      // Ignore lock cleanup error
    }
    try {
      if (existsSync(stopFlagPath)) unlinkSync(stopFlagPath)
    } catch {
      // Ignore stop flag cleanup error
    }
  }

  const finalize = (patch: {
    exitCode: number | null
    signal: NodeJS.Signals | null
    spawnError?: string | null
  }) => {
    if (finalized) return
    finalized = true
    if (forceKillTimer) {
      clearTimeout(forceKillTimer)
      forceKillTimer = null
    }
    if (stopPollTimer) {
      clearInterval(stopPollTimer)
      stopPollTimer = null
    }
    try {
      closeSync(stdoutFd)
    } catch {
      // Ignore close error
    }
    try {
      closeSync(stderrFd)
    } catch {
      // Ignore close error
    }
    meta.finishedAt = Date.now()
    meta.exitCode = patch.exitCode
    meta.signal = patch.signal
    if (patch.spawnError) meta.spawnError = patch.spawnError
    cleanupLock()
    try {
      writeMetaAtomic(metaPath, meta)
    } catch {
      // Ignore meta write error during shutdown
    }
    process.exit(0)
  }

  const forwardStop = (sig: NodeJS.Signals) => {
    if (stopRequested) return
    stopRequested = true
    if (!child || finalized) {
      finalize({ exitCode: null, signal: sig })
      return
    }
    signalProcessGroup(child, 'SIGTERM')
    if (!forceKillTimer) {
      forceKillTimer = setTimeout(() => {
        if (child && child.exitCode === null && child.signalCode === null) {
          signalProcessGroup(child, 'SIGKILL')
        }
      }, 2_000)
      forceKillTimer.unref?.()
    }
  }

  process.on('SIGTERM', () => forwardStop('SIGTERM'))
  process.on('SIGINT', () => forwardStop('SIGINT'))

  // On Windows, SIGTERM cannot be delivered gracefully cross-process; poll stop.flag written by DetachedCliRunner.stopRun.
  stopPollTimer = setInterval(() => {
    if (!finalized && existsSync(stopFlagPath)) {
      forwardStop('SIGTERM')
    }
  }, 100)
  stopPollTimer.unref?.()

  try {
    const invocation = buildSpawnInvocation(spec.executable, spec.args)
    child = spawn(invocation.command, invocation.args, {
      cwd: spec.cwd,
      detached: process.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      env: mergeProcessEnv(spec.env),
      stdio: ['pipe', 'pipe', 'pipe']
    })
  } catch (err) {
    finalize({
      exitCode: null,
      signal: null,
      spawnError: err instanceof Error ? err.message : String(err)
    })
    return
  }

  if (child.pid) {
    meta.childPid = child.pid
    try {
      writeMetaAtomic(metaPath, meta)
    } catch {
      // Ignore transient meta update error
    }
  }

  child.stdout?.on('data', (chunk: Buffer) => {
    if (finalized) return
    try {
      writeSync(stdoutFd, chunk)
    } catch {
      // Ignore write error
    }
  })

  child.stderr?.on('data', (chunk: Buffer) => {
    if (finalized) return
    try {
      writeSync(stderrFd, chunk)
    } catch {
      // Ignore write error
    }
  })

  child.stdin?.on('error', () => {
    // Ignore EPIPE if child exits before stdin finishes flushing.
  })
  try {
    child.stdin?.end(spec.stdinPayload)
  } catch {
    // Ignore stdin end error
  }

  child.on('error', (err) => {
    finalize({
      exitCode: null,
      signal: null,
      spawnError: err instanceof Error ? err.message : String(err)
    })
  })

  child.on('close', (code, signal) => {
    finalize({
      exitCode: code,
      signal: signal ?? (stopRequested ? 'SIGTERM' : null)
    })
  })
}

main()
