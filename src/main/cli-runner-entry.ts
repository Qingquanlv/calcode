import { spawn, type ChildProcess } from 'node:child_process'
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

function writeMetaAtomic(metaPath: string, meta: RunnerMeta): void {
  const tmpPath = `${metaPath}.${process.pid}.tmp`
  writeFileSync(tmpPath, JSON.stringify(meta), { mode: 0o600 })
  renameSync(tmpPath, metaPath)
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return null
  }
}

function signalProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid && child.pid > 0) {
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

function main(): void {
  const runDir = process.argv[2]
  if (!runDir || !existsSync(runDir)) {
    process.exit(2)
  }

  const specPath = join(runDir, 'spec.json')
  const metaPath = join(runDir, 'meta.json')
  const lockPath = join(runDir, 'runner.lock')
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
  let forceKillTimer: NodeJS.Timeout | null = null
  let child: ChildProcess | null = null

  const cleanupLock = () => {
    try {
      if (existsSync(lockPath)) unlinkSync(lockPath)
    } catch {
      // Ignore lock cleanup error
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
    try {
      writeMetaAtomic(metaPath, meta)
    } catch {
      // Ignore meta write error during shutdown
    }
    cleanupLock()
    process.exit(0)
  }

  const forwardStop = (sig: NodeJS.Signals) => {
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

  try {
    child = spawn(spec.executable, spec.args, {
      cwd: spec.cwd,
      detached: process.platform !== 'win32',
      env: spec.env ? { ...process.env, ...spec.env } : process.env,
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
      signal
    })
  })
}

main()
