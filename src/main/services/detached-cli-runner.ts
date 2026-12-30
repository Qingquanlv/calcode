import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
  type FSWatcher
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { AgentLauncherTool } from '../../shared/agents'
import { killPidTree } from './cli-runtime'

export type DetachedRunPurpose = 'launch' | 'resume'
export type DetachedRunOrigin = 'automation' | 'manual_chat'

export interface DetachedRunMeta {
  runId: string
  purpose: DetachedRunPurpose
  tool: AgentLauncherTool
  origin?: DetachedRunOrigin | null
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
  /** Monotonic nonce written to runner.lock while runner is alive; prevents PID reuse spoofing. */
  lockToken: string
}

export interface StartDetachedRunInput {
  runId?: string
  purpose: DetachedRunPurpose
  tool: AgentLauncherTool
  origin?: DetachedRunOrigin | null
  executable: string
  args: string[]
  stdinPayload: string
  cwd: string
  env?: NodeJS.ProcessEnv
  eventId?: string | null
  sessionId?: string | null
}

export interface DetachedRunHandle {
  runId: string
  meta: DetachedRunMeta
  onStdoutLine: (cb: (line: string) => void) => () => void
  onStderrChunk: (cb: (chunk: string) => void) => () => void
  done: Promise<DetachedRunMeta>
  disconnect: () => void
  stop: () => { ok: boolean }
}

export interface DetachedCliRunnerOptions {
  runsDir: string
  runnerScriptPath?: string
  nodeExecPath?: string
  pollIntervalMs?: number
}

const DEFAULT_POLL_INTERVAL_MS = 100
const DEFAULT_PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const READ_CHUNK_SIZE = 64 * 1024

export function resolveDefaultRunnerScriptPath(opts?: {
  moduleDir?: string
  cwd?: string
}): string {
  const baseDir = opts?.moduleDir ?? __dirname
  const cwd = opts?.cwd ?? process.cwd()
  const builtSibling = join(baseDir, 'cli-runner.js')
  if (existsSync(builtSibling)) return builtSibling
  const builtParent = resolve(baseDir, '../cli-runner.js')
  if (existsSync(builtParent)) return builtParent
  const sourceEntry = resolve(baseDir, '../cli-runner-entry.ts')
  if (existsSync(sourceEntry)) return sourceEntry
  const builtOut = resolve(cwd, 'out/main/cli-runner.js')
  if (existsSync(builtOut)) return builtOut
  return builtSibling
}

function isPidRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    return code === 'EPERM'
  }
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const json = JSON.stringify(payload)
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmpPath, json, { mode: 0o600 })
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      renameSync(tmpPath, filePath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        if (attempt === 2) {
          writeFileSync(filePath, json, { mode: 0o600 })
          try {
            rmSync(tmpPath, { force: true })
          } catch {
            // Ignore temp cleanup failure
          }
          return
        }
        continue
      }
      throw err
    }
  }
}

function readNewBytes(filePath: string, fromOffset: number): { bytes: Buffer; nextOffset: number } {
  if (!existsSync(filePath)) return { bytes: Buffer.alloc(0), nextOffset: fromOffset }
  let fd: number | null = null
  try {
    const size = statSync(filePath).size
    if (size <= fromOffset) return { bytes: Buffer.alloc(0), nextOffset: fromOffset }
    fd = openSync(filePath, 'r')
    const chunks: Buffer[] = []
    let pos = fromOffset
    while (pos < size) {
      const toRead = Math.min(READ_CHUNK_SIZE, size - pos)
      const buf = Buffer.allocUnsafe(toRead)
      const bytesRead = readSync(fd, buf, 0, toRead, pos)
      if (bytesRead <= 0) break
      chunks.push(bytesRead === toRead ? buf : buf.subarray(0, bytesRead))
      pos += bytesRead
    }
    return { bytes: Buffer.concat(chunks), nextOffset: pos }
  } catch {
    return { bytes: Buffer.alloc(0), nextOffset: fromOffset }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close error
      }
    }
  }
}

function sanitizeRunId(runId: string): string | null {
  const clean = runId.trim()
  if (!clean || clean.includes('/') || clean.includes('\\') || clean.includes('..')) return null
  return clean
}

export class DetachedCliRunner {
  readonly runsDir: string
  private readonly runnerScriptPath: string
  private readonly nodeExecPath: string
  private readonly pollIntervalMs: number
  /** In-memory PID fallback before `cli-runner-entry` writes its own `runnerPid` to `meta.json`. */
  private readonly pendingRunnerPids = new Map<string, number>()

  constructor(opts: DetachedCliRunnerOptions) {
    this.runsDir = opts.runsDir
    this.runnerScriptPath = opts.runnerScriptPath ?? resolveDefaultRunnerScriptPath()
    this.nodeExecPath = opts.nodeExecPath ?? process.execPath
    this.pollIntervalMs = Math.max(20, opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
  }

  private runDirFor(runId: string): string | null {
    const safe = sanitizeRunId(runId)
    return safe ? join(this.runsDir, safe) : null
  }

  readMeta(runId: string): DetachedRunMeta | null {
    const dir = this.runDirFor(runId)
    if (!dir) return null
    const metaPath = join(dir, 'meta.json')
    if (!existsSync(metaPath)) return null
    try {
      const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as DetachedRunMeta
      return parsed && typeof parsed.runId === 'string' ? parsed : null
    } catch {
      return null
    }
  }

  readTail(runId: string, stream: 'stdout' | 'stderr', maxBytes: number): string {
    const dir = this.runDirFor(runId)
    if (!dir || maxBytes <= 0) return ''
    const filePath = join(dir, stream === 'stdout' ? 'stdout.log' : 'stderr.log')
    if (!existsSync(filePath)) return ''
    let fd: number | null = null
    try {
      const size = statSync(filePath).size
      if (size <= 0) return ''
      const start = Math.max(0, size - maxBytes)
      const len = size - start
      fd = openSync(filePath, 'r')
      const buf = Buffer.allocUnsafe(len)
      const bytesRead = readSync(fd, buf, 0, len, start)
      return buf.subarray(0, bytesRead).toString('utf8')
    } catch {
      return ''
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd)
        } catch {
          // Ignore close error
        }
      }
    }
  }

  listRuns(): DetachedRunMeta[] {
    if (!existsSync(this.runsDir)) return []
    const metas: DetachedRunMeta[] = []
    let entries: string[] = []
    try {
      entries = readdirSync(this.runsDir)
    } catch {
      return []
    }
    for (const entry of entries) {
      const meta = this.readMeta(entry)
      if (meta) metas.push(meta)
    }
    return metas.sort((a, b) => a.startedAt - b.startedAt)
  }

  isAlive(meta: DetachedRunMeta): boolean {
    if (meta.finishedAt !== null) {
      this.pendingRunnerPids.delete(meta.runId)
      return false
    }
    if (meta.runnerPid > 0) {
      this.pendingRunnerPids.delete(meta.runId)
    }
    const dir = this.runDirFor(meta.runId)
    if (!dir) return false
    const lockPath = join(dir, 'runner.lock')
    if (existsSync(lockPath)) {
      let token = ''
      try {
        token = readFileSync(lockPath, 'utf8').trim()
      } catch {
        return false
      }
      if (!token || token !== meta.lockToken) return false
      const effectivePid = meta.runnerPid || this.pendingRunnerPids.get(meta.runId) || 0
      return isPidRunning(effectivePid)
    }
    // Before cli-runner-entry writes runner.lock on first boot, only trust an in-memory spawned PID.
    const pendingPid = this.pendingRunnerPids.get(meta.runId)
    if (pendingPid && meta.runnerPid === 0) {
      return isPidRunning(pendingPid)
    }
    return false
  }

  stopRun(runId: string): { ok: boolean } {
    const meta = this.readMeta(runId)
    if (!meta || !this.isAlive(meta)) {
      return { ok: false }
    }
    const runnerPid = meta.runnerPid || this.pendingRunnerPids.get(runId) || 0
    if (runnerPid <= 0) return { ok: false }
    const runDir = this.runDirFor(runId)
    if (process.platform === 'win32') {
      // On Windows, signal graceful shutdown via stop.flag so cli-runner-entry tears down
      // the child process tree cleanly and flushes meta.json instead of hard-killing only the runner.
      if (runDir) {
        try {
          writeFileSync(join(runDir, 'stop.flag'), String(Date.now()), { mode: 0o600 })
        } catch {
          // Fall through to hard kill fallback below
        }
      }
    } else {
      try {
        process.kill(runnerPid, 'SIGTERM')
      } catch {
        return { ok: false }
      }
    }
    const lockToken = meta.lockToken
    const forceTimer = setTimeout(() => {
      const latest = this.readMeta(runId)
      if (!latest || latest.lockToken !== lockToken) return
      const latestPid = latest.runnerPid || this.pendingRunnerPids.get(runId) || 0
      if (latestPid !== runnerPid || !this.isAlive(latest)) return
      if (process.platform === 'win32') {
        if (latest.childPid && latest.childPid > 0) {
          killPidTree(latest.childPid, 'SIGKILL', 'win32')
        }
        killPidTree(runnerPid, 'SIGKILL', 'win32')
        return
      }
      try {
        process.kill(runnerPid, 'SIGKILL')
      } catch {
        // Ignore SIGKILL failure
      }
    }, 2_500)
    forceTimer.unref?.()
    return { ok: true }
  }

  pruneOldRuns(maxAgeMs = DEFAULT_PRUNE_MAX_AGE_MS): number {
    if (!existsSync(this.runsDir)) return 0
    const cutoff = Date.now() - Math.max(0, maxAgeMs)
    let removed = 0
    for (const meta of this.listRuns()) {
      if (meta.finishedAt === null && this.isAlive(meta)) continue
      const ts = meta.finishedAt ?? meta.startedAt
      if (ts >= cutoff) continue
      const dir = this.runDirFor(meta.runId)
      if (!dir) continue
      try {
        rmSync(dir, { recursive: true, force: true })
        removed += 1
      } catch {
        // Ignore cleanup failure
      }
    }
    return removed
  }

  startRun(input: StartDetachedRunInput): DetachedRunHandle {
    const runId = sanitizeRunId(input.runId ?? '') ?? randomUUID()
    const runDir = join(this.runsDir, runId)
    mkdirSync(runDir, { recursive: true, mode: 0o700 })

    const lockToken = randomUUID()
    const startedAt = Date.now()
    const stdoutPath = join(runDir, 'stdout.log')
    const stderrPath = join(runDir, 'stderr.log')
    const lockPath = join(runDir, 'runner.lock')
    const specPath = join(runDir, 'spec.json')
    const metaPath = join(runDir, 'meta.json')

    writeFileSync(stdoutPath, '', { mode: 0o600 })
    writeFileSync(stderrPath, '', { mode: 0o600 })
    writeFileSync(lockPath, lockToken, { mode: 0o600 })
    writeFileSync(
      specPath,
      JSON.stringify({
        executable: input.executable,
        args: input.args,
        stdinPayload: input.stdinPayload,
        cwd: input.cwd,
        env: input.env,
        lockToken
      }),
      { mode: 0o600 }
    )

    const initialMeta: DetachedRunMeta = {
      runId,
      purpose: input.purpose,
      tool: input.tool,
      origin: input.origin ?? null,
      eventId: input.eventId ?? null,
      sessionId: input.sessionId ?? null,
      runnerPid: 0,
      childPid: null,
      cwd: input.cwd,
      startedAt,
      finishedAt: null,
      exitCode: null,
      signal: null,
      lockToken
    }
    writeJsonAtomic(metaPath, initialMeta)

    const runnerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1'
    }
    const runner = spawn(this.nodeExecPath, [this.runnerScriptPath, runDir], {
      // On Windows, a process's CWD holds an open directory handle without FILE_SHARE_DELETE;
      // keep the wrapper's CWD outside input.cwd (child still receives cwd: spec.cwd) so
      // worktrees and temp directories can be removed cleanly as soon as the child exits.
      cwd: process.platform === 'win32' ? tmpdir() : input.cwd,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: runnerEnv
    })
    // Keep runner.pid in memory as fallback; cli-runner-entry is the sole writer of meta.json after spawn.
    if (runner.pid && runner.pid > 0) {
      this.pendingRunnerPids.set(runId, runner.pid)
    }
    runner.unref()

    const handle = this.createHandle(runId, initialMeta, { fromStart: true })
    runner.once('error', (err) => {
      this.pendingRunnerPids.delete(runId)
      const current = this.readMeta(runId) ?? initialMeta
      if (current.finishedAt === null) {
        writeJsonAtomic(metaPath, {
          ...current,
          finishedAt: Date.now(),
          exitCode: null,
          signal: null,
          spawnError: err instanceof Error ? err.message : String(err)
        })
      }
    })
    return handle
  }

  attachRun(runId: string, opts?: { fromStart?: boolean }): DetachedRunHandle | null {
    const meta = this.readMeta(runId)
    if (!meta) return null
    return this.createHandle(runId, meta, { fromStart: opts?.fromStart ?? true })
  }

  private createHandle(
    runId: string,
    initialMeta: DetachedRunMeta,
    opts: { fromStart: boolean }
  ): DetachedRunHandle {
    const runDir = this.runDirFor(runId)!
    const stdoutPath = join(runDir, 'stdout.log')
    const stderrPath = join(runDir, 'stderr.log')

    const stdoutListeners = new Set<(line: string) => void>()
    const stderrListeners = new Set<(chunk: string) => void>()
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    let stdoutOffset = opts.fromStart
      ? 0
      : existsSync(stdoutPath)
        ? statSync(stdoutPath).size
        : 0
    let stderrOffset = opts.fromStart
      ? 0
      : existsSync(stderrPath)
        ? statSync(stderrPath).size
        : 0
    let stdoutLineBuf = ''
    let currentMeta = initialMeta
    let settled = false
    let disconnected = false
    let watcher: FSWatcher | null = null
    let pollTimer: NodeJS.Timeout | null = null
    let resolveDone!: (meta: DetachedRunMeta) => void

    const done = new Promise<DetachedRunMeta>((resolve) => {
      resolveDone = resolve
    })

    const emitStdoutLine = (line: string) => {
      for (const cb of [...stdoutListeners]) {
        try {
          cb(line)
        } catch {
          // Listener failure must not halt draining
        }
      }
    }

    const emitStderrChunk = (chunk: string) => {
      if (!chunk) return
      for (const cb of [...stderrListeners]) {
        try {
          cb(chunk)
        } catch {
          // Listener failure must not halt draining
        }
      }
    }

    const drainLogs = (flushRemainder: boolean) => {
      const out = readNewBytes(stdoutPath, stdoutOffset)
      if (out.bytes.length > 0) {
        stdoutOffset = out.nextOffset
        stdoutLineBuf += stdoutDecoder.write(out.bytes)
        let nl = stdoutLineBuf.indexOf('\n')
        while (nl !== -1) {
          const line = stdoutLineBuf.slice(0, nl).replace(/\r$/, '')
          stdoutLineBuf = stdoutLineBuf.slice(nl + 1)
          emitStdoutLine(line)
          nl = stdoutLineBuf.indexOf('\n')
        }
      }
      if (flushRemainder) {
        stdoutLineBuf += stdoutDecoder.end()
        if (stdoutLineBuf.length > 0) {
          const rem = stdoutLineBuf.replace(/\r$/, '')
          stdoutLineBuf = ''
          emitStdoutLine(rem)
        }
      }

      const err = readNewBytes(stderrPath, stderrOffset)
      if (err.bytes.length > 0) {
        stderrOffset = err.nextOffset
        emitStderrChunk(stderrDecoder.write(err.bytes))
      }
      if (flushRemainder) {
        const errRem = stderrDecoder.end()
        if (errRem) emitStderrChunk(errRem)
      }
    }

    const cleanupWatchers = () => {
      if (watcher) {
        try {
          watcher.close()
        } catch {
          // Ignore watcher close error
        }
        watcher = null
      }
      if (pollTimer) {
        clearInterval(pollTimer)
        pollTimer = null
      }
    }

    let missingAliveChecks = 0
    const tick = () => {
      if (settled || disconnected) return
      drainLogs(false)
      const latest = this.readMeta(runId)
      if (latest) {
        currentMeta = latest
      }
      if (currentMeta.finishedAt !== null) {
        settled = true
        drainLogs(true)
        cleanupWatchers()
        resolveDone(currentMeta)
        return
      }
      // Allow a brief grace period right after spawn before declaring an unexpected crash.
      // Delegate to isAlive() even when meta.runnerPid is still 0 so a slow-booting runner
      // (e.g. Windows Defender / heavy CI load) is tracked via pendingRunnerPids instead of
      // being prematurely marked finished before cli-runner-entry writes runnerPid.
      const alive = this.isAlive(currentMeta)
      if (!alive && Date.now() - currentMeta.startedAt > 1_000) {
        missingAliveChecks += 1
        if (missingAliveChecks >= 3) {
          settled = true
          drainLogs(true)
          cleanupWatchers()
          currentMeta = {
            ...currentMeta,
            finishedAt: Date.now()
          }
          resolveDone(currentMeta)
        }
      } else {
        missingAliveChecks = 0
      }
    }

    try {
      watcher = watch(runDir, () => tick())
      watcher.on('error', () => {
        // Fallback poll timer keeps running
      })
    } catch {
      // Directory watch unsupported; fallback poll timer handles updates
    }
    pollTimer = setInterval(tick, this.pollIntervalMs)
    pollTimer.unref?.()

    // Defer initial drain to next microtask so callers can register onStdoutLine/onStderrChunk synchronously.
    queueMicrotask(() => tick())

    return {
      runId,
      get meta() {
        return currentMeta
      },
      onStdoutLine: (cb) => {
        stdoutListeners.add(cb)
        return () => stdoutListeners.delete(cb)
      },
      onStderrChunk: (cb) => {
        stderrListeners.add(cb)
        return () => stderrListeners.delete(cb)
      },
      done,
      disconnect: () => {
        disconnected = true
        cleanupWatchers()
        stdoutListeners.clear()
        stderrListeners.clear()
      },
      stop: () => this.stopRun(runId)
    }
  }
}
