import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { isAgentLauncherTool, TOOL_ORDER, type ToolType } from '../shared/agents'
import type { RemoteDirectoryEntry, RemoteDirectoryListResult, SessionIndexItem } from '../shared/types'
import { createDefaultAgentRegistry } from '../main/providers/agent-registry'
import {
  buildCliEnv,
  buildSpawnInvocation,
  resolveExecutable,
  sendSignalToChild
} from '../main/services/cli-runtime'
import {
  commitAndPushWorktree,
  createGitWorktree,
  getWorktreeSummary,
  isGitRepository,
  listGitBranches,
  removeGitWorktree,
  resolveProjectRemoteSource
} from '../main/services/project-git-service'
import {
  decodeWorkerFrame,
  encodeWorkerFrame,
  WORKER_PROTOCOL_VERSION,
  type WorkerAgentLaunchParams,
  type WorkerAgentLaunchResult,
  type WorkerAgentSendParams,
  type WorkerAgentSessionDetectedPayload,
  type WorkerAgentStreamPayload,
  type WorkerAgentTurnCompletedPayload,
  type WorkerCommitAndPushParams,
  type WorkerCreateWorktreeParams,
  type WorkerEventName,
  type WorkerOutboundFrame,
  type WorkerRemoveWorktreeParams,
  type WorkerRequestFrame,
  type WorkerRunMeta
} from './protocol'

const RUNS_DIR = join(homedir(), '.calcode', 'worker', 'runs')
const MAX_OUTPUT_TAIL_CHARS = 8_000
const IDLE_TURN_TIMEOUT_MS = 10 * 60_000

function normalizedPlatform(): string {
  if (process.platform === 'darwin') return 'macos'
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'linux') return 'linux'
  return process.platform
}

function readWorkerVersion(): string {
  const fromEnv = process.env.CALCODE_WORKER_VERSION?.trim()
  if (fromEnv) return fromEnv
  const shaPath = join(homedir(), '.calcode', 'worker', 'calcode-worker.sha256')
  try {
    if (existsSync(shaPath)) {
      const text = readFileSync(shaPath, 'utf8').trim()
      if (text) return text
    }
  } catch {
    // Ignore missing version stamp
  }
  return 'dev'
}

interface ActiveWorkerProcess {
  meta: WorkerRunMeta
  child: ChildProcess
  cancelled: boolean
  timedOut: boolean
  outputBuffer: string
  idleTimer: ReturnType<typeof setTimeout> | null
}

function isPidAlive(pid: number | null | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

function persistRunMeta(meta: WorkerRunMeta): void {
  try {
    mkdirSync(RUNS_DIR, { recursive: true })
    writeFileSync(join(RUNS_DIR, `${meta.runId}.json`), JSON.stringify(meta, null, 2), 'utf8')
  } catch {
    // Best-effort persistence for reconnect recovery
  }
}

function listPersistedRuns(): WorkerRunMeta[] {
  if (!existsSync(RUNS_DIR)) return []
  const out: WorkerRunMeta[] = []
  try {
    for (const file of readdirSync(RUNS_DIR)) {
      if (!file.endsWith('.json')) continue
      try {
        const parsed = JSON.parse(readFileSync(join(RUNS_DIR, file), 'utf8')) as WorkerRunMeta
        if (parsed && typeof parsed.runId === 'string') {
          if (parsed.finishedAt === null && !isPidAlive(parsed.pid)) {
            parsed.finishedAt = Date.now()
            persistRunMeta(parsed)
          }
          out.push(parsed)
        }
      } catch {
        // Ignore corrupt run metadata
      }
    }
  } catch {
    // Ignore read errors
  }
  return out.sort((a, b) => b.startedAt - a.startedAt).slice(0, 60)
}

export class CalCodeWorkerRuntime {
  private readonly registry = createDefaultAgentRegistry()
  private readonly adapters = this.registry.createAdapterMap()
  private readonly activeProcesses = new Map<string, ActiveWorkerProcess>()
  private readonly emitFrame: (frame: WorkerOutboundFrame) => void
  private readonly workerVersion: string

  constructor(options: { emitFrame: (frame: WorkerOutboundFrame) => void; workerVersion?: string }) {
    this.emitFrame = options.emitFrame
    this.workerVersion = options.workerVersion ?? readWorkerVersion()
  }

  private emitEvent(event: WorkerEventName, payload: unknown): void {
    this.emitFrame({ type: 'event', event, payload })
  }

  detectAvailableTools(): ToolType[] {
    const detected: ToolType[] = []
    for (const tool of TOOL_ORDER) {
      const provider = this.registry.get(tool)
      if (!provider || !provider.defaultCliCommand) continue
      if (resolveExecutable(provider.defaultCliCommand)) {
        detected.push(tool)
      }
    }
    return detected
  }

  buildReadyFrame(): WorkerOutboundFrame {
    return {
      type: 'ready',
      protocolVersion: WORKER_PROTOCOL_VERSION,
      workerVersion: this.workerVersion,
      platform: normalizedPlatform(),
      hostName: hostname(),
      nodeVersion: process.version,
      homeDir: homedir(),
      detectedTools: this.detectAvailableTools()
    }
  }

  async handleRequest(req: WorkerRequestFrame): Promise<void> {
    const p = req.params ?? {}
    try {
      const result = await this.dispatch(req.method, p)
      this.emitFrame({ type: 'res', id: req.id, ok: true, result })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      this.emitFrame({
        type: 'res',
        id: req.id,
        ok: false,
        error: message,
        code: 'WORKER_ERROR'
      })
    }
  }

  private async dispatch(method: WorkerRequestFrame['method'], params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'ping':
        return { ok: true, serverTime: Date.now(), activeRuns: this.activeProcesses.size }

      case 'capabilities':
        return {
          protocolVersion: WORKER_PROTOCOL_VERSION,
          workerVersion: this.workerVersion,
          platform: normalizedPlatform(),
          hostName: hostname(),
          nodeVersion: process.version,
          homeDir: homedir(),
          detectedTools: this.detectAvailableTools()
        }

      case 'fs.listDir':
        return this.listDirectory(typeof params.dirPath === 'string' ? params.dirPath : null)

      case 'git.inspect': {
        const rootPath = String(params.rootPath ?? '').trim()
        const includeRemote = params.includeRemote !== false
        const repo = rootPath ? await isGitRepository(rootPath) : false
        const remoteSource = repo && includeRemote ? await resolveProjectRemoteSource(rootPath) : null
        return { isGitRepo: repo, remoteSource }
      }

      case 'git.branches': {
        const rootPath = String(params.rootPath ?? '').trim()
        if (!rootPath) return { isGitRepo: false, defaultBranch: null, branches: [] }
        return listGitBranches(rootPath)
      }

      case 'git.createWorktree': {
        const input = params as unknown as WorkerCreateWorktreeParams
        const created = await createGitWorktree({
          repoPath: input.repoPath,
          projectName: input.projectName,
          taskTitle: input.taskTitle,
          baseBranch: input.baseBranch,
          now: input.now,
          previous: input.previous,
          sharedTag: input.sharedTag
        })
        return {
          worktreePath: created.worktreePath,
          branchName: created.branchName
        }
      }

      case 'git.worktreeSummary': {
        const worktreePath = String(params.worktreePath ?? '').trim()
        const baseBranch = typeof params.baseBranch === 'string' ? params.baseBranch : null
        return getWorktreeSummary(worktreePath, baseBranch)
      }

      case 'git.removeWorktree': {
        const input = params as unknown as WorkerRemoveWorktreeParams
        const repoPath = String(input.repoPath ?? '').trim()
        const worktreePath = String(input.worktreePath ?? '').trim()
        if (!repoPath || !worktreePath) {
          return { ok: false, branchDeleted: false, error: 'Missing repoPath or worktreePath' }
        }
        return removeGitWorktree({
          repoPath,
          worktreePath,
          branchName: input.branchName,
          force: input.force,
          deleteBranch: input.deleteBranch,
          forceDeleteBranch: input.forceDeleteBranch
        })
      }

      case 'git.commitAndPush': {
        const input = params as unknown as WorkerCommitAndPushParams
        return commitAndPushWorktree({
          worktreePath: input.worktreePath,
          branchName: input.branchName,
          message: input.message
        })
      }

      case 'sessions.list': {
        const sinceMs = typeof params.sinceMs === 'number' ? params.sinceMs : undefined
        const limit = typeof params.limit === 'number' ? params.limit : 120
        const requestedTool = typeof params.tool === 'string' ? (params.tool as ToolType) : null
        const tools = requestedTool ? [requestedTool] : TOOL_ORDER
        const items: SessionIndexItem[] = []
        await Promise.all(
          tools.map(async (tool) => {
            const adapter = this.adapters[tool]
            if (!adapter) return
            try {
              const res = await adapter.listSessions({ sinceMs, limit })
              items.push(...res.items)
            } catch {
              // Isolate per-adapter read errors (e.g. tool not installed on this worker)
            }
          })
        )
        items.sort((a, b) => b.updatedAt - a.updatedAt)
        return { items: items.slice(0, limit * 2) }
      }

      case 'sessions.getState': {
        const tool = String(params.tool ?? '') as ToolType
        const sessionId = String(params.sessionId ?? '').trim()
        const adapter = this.adapters[tool]
        if (!adapter || !sessionId) return { state: null }
        const listed = await adapter.listSessions({ sessionId, limit: 500 })
        const matched = listed.items.find((item) => item.sessionId === sessionId)
        if (!matched) return { state: null }
        const state = await adapter.loadSessionState(matched)
        return { state }
      }

      case 'agent.launch':
        return this.launchAgent(params as unknown as WorkerAgentLaunchParams)

      case 'agent.send':
        return this.sendSessionMessage(params as unknown as WorkerAgentSendParams)

      case 'agent.cancel':
        return this.cancelAgent({
          runId: typeof params.runId === 'string' ? params.runId : undefined,
          tool: typeof params.tool === 'string' ? (params.tool as ToolType) : undefined,
          sessionId: typeof params.sessionId === 'string' ? params.sessionId : undefined
        })

      case 'runs.list':
        return { runs: listPersistedRuns() }

      default:
        throw new Error(`Unsupported worker method: ${String(method)}`)
    }
  }

  private async listDirectory(rawDir: string | null): Promise<RemoteDirectoryListResult> {
    const target = rawDir?.trim() ? resolve(rawDir.trim().replace(/^~(?=$|[\\/])/, homedir())) : homedir()
    if (!existsSync(target)) {
      return { ok: false, currentPath: target, parentPath: dirname(target), entries: [], error: `Directory not found: ${target}` }
    }
    const entries: RemoteDirectoryEntry[] = []
    try {
      const dirents = readdirSync(target, { withFileTypes: true })
      const dirs = dirents
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 120)
      for (const dir of dirs) {
        const full = join(target, dir.name)
        entries.push({
          name: dir.name,
          path: full,
          isDir: true,
          isGitRepo: existsSync(join(full, '.git'))
        })
      }
      const parent = dirname(target)
      return {
        ok: true,
        currentPath: target,
        parentPath: parent !== target ? parent : null,
        entries
      }
    } catch (err) {
      return {
        ok: false,
        currentPath: target,
        parentPath: dirname(target),
        entries: [],
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  private async launchAgent(input: WorkerAgentLaunchParams): Promise<WorkerAgentLaunchResult> {
    if (!isAgentLauncherTool(input.tool)) {
      throw new Error(`Unsupported agent tool: ${String(input.tool)}`)
    }
    const provider = this.registry.get(input.tool)
    if (!provider?.buildLaunchCommand) {
      throw new Error(`Agent tool "${input.tool}" does not support CLI launch on remote worker`)
    }
    const command = input.customCommand?.trim() || provider.defaultCliCommand
    const executable = resolveExecutable(command)
    if (!executable) {
      throw new Error(`CLI "${command}" is not installed on remote worker`)
    }

    const predefinedUuid = input.tool === 'claude-code' ? randomUUID() : undefined
    const spec = provider.buildLaunchCommand({
      tool: input.tool,
      title: input.title,
      prompt: input.prompt,
      systemPrompt: input.systemPrompt,
      cwd: input.cwd,
      model: input.model,
      effort: input.effort,
      predefinedUuid,
      extraWritableDirs: input.extraWritableDirs
    })

    const runId = input.runId?.trim() || `wrun_${randomUUID().slice(0, 12)}`
    const initialSessionId = predefinedUuid ?? null
    const started = this.spawnDetachedCli({
      runId,
      eventId: input.eventId ?? null,
      tool: input.tool,
      initialSessionId,
      executable,
      args: spec.args,
      stdinPayload: spec.stdinPayload,
      cwd: input.cwd,
      parseSessionIdFromLine: provider.parseSessionIdFromLine,
      extractStreamDelta: provider.extractStreamDelta
    })

    return {
      runId,
      tool: input.tool,
      sessionId: started.meta.sessionId,
      pid: started.meta.pid
    }
  }

  private async sendSessionMessage(input: WorkerAgentSendParams): Promise<{ ok: boolean; runId?: string; error?: string }> {
    const provider = this.registry.get(input.tool)
    if (!provider?.buildResumeCommand) {
      return { ok: false, error: `Agent tool "${input.tool}" does not support remote resume` }
    }
    const command = input.customCommand?.trim() || provider.defaultCliCommand
    const executable = resolveExecutable(command)
    if (!executable) {
      return { ok: false, error: `CLI "${command}" is not installed on remote worker` }
    }

    const spec = provider.buildResumeCommand({
      sessionId: input.sessionId,
      text: input.text,
      cwd: input.cwd,
      extraWritableDirs: input.extraWritableDirs
    })
    const runId = input.runId?.trim() || `wmsg_${randomUUID().slice(0, 12)}`
    const usesJsonStream = spec.args.includes('json') || spec.args.includes('stream-json')
    this.spawnDetachedCli({
      runId,
      eventId: null,
      tool: input.tool,
      initialSessionId: input.sessionId,
      executable,
      args: spec.args,
      stdinPayload: spec.stdinPayload,
      cwd: input.cwd,
      parseSessionIdFromLine: provider.parseSessionIdFromLine,
      extractStreamDelta: usesJsonStream ? provider.extractStreamDelta : undefined
    })
    return { ok: true, runId }
  }

  private spawnDetachedCli(input: {
    runId: string
    eventId: string | null
    tool: ToolType
    initialSessionId: string | null
    executable: string
    args: string[]
    stdinPayload: string
    cwd: string
    parseSessionIdFromLine?: (line: string) => string | null
    extractStreamDelta?: (line: string) => string
  }): ActiveWorkerProcess {
    const invocation = buildSpawnInvocation(input.executable, input.args)
    const child = spawn(invocation.command, invocation.args, {
      cwd: input.cwd,
      env: buildCliEnv(),
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const meta: WorkerRunMeta = {
      runId: input.runId,
      eventId: input.eventId,
      tool: input.tool,
      sessionId: input.initialSessionId,
      cwd: input.cwd,
      pid: child.pid ?? null,
      startedAt: Date.now(),
      finishedAt: null,
      exitCode: null
    }
    persistRunMeta(meta)

    const proc: ActiveWorkerProcess = {
      meta,
      child,
      cancelled: false,
      timedOut: false,
      outputBuffer: '',
      idleTimer: null
    }
    this.activeProcesses.set(input.runId, proc)

    const resetIdleTimer = () => {
      if (proc.idleTimer) clearTimeout(proc.idleTimer)
      proc.idleTimer = setTimeout(() => {
        proc.timedOut = true
        sendSignalToChild(child, 'SIGTERM')
      }, IDLE_TURN_TIMEOUT_MS)
      proc.idleTimer.unref?.()
    }
    resetIdleTimer()

    if (input.stdinPayload) {
      child.stdin?.write(input.stdinPayload)
    }
    child.stdin?.end()

    let stdoutRemainder = ''
    const handleLine = (line: string) => {
      if (!meta.sessionId && input.parseSessionIdFromLine) {
        const discovered = input.parseSessionIdFromLine(line)
        if (discovered) {
          meta.sessionId = discovered
          persistRunMeta(meta)
          this.emitEvent('agent.sessionDetected', {
            runId: meta.runId,
            eventId: meta.eventId,
            tool: meta.tool,
            sessionId: discovered
          } satisfies WorkerAgentSessionDetectedPayload)
        }
      }
      const delta = input.extractStreamDelta ? input.extractStreamDelta(line) : `${line}\n`
      if (delta) {
        proc.outputBuffer = (proc.outputBuffer + delta).slice(-MAX_OUTPUT_TAIL_CHARS)
        this.emitEvent('agent.stream', {
          runId: meta.runId,
          tool: meta.tool,
          sessionId: meta.sessionId,
          chunk: delta
        } satisfies WorkerAgentStreamPayload)
      }
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      resetIdleTimer()
      stdoutRemainder += chunk
      let newlineIdx = stdoutRemainder.indexOf('\n')
      while (newlineIdx >= 0) {
        const line = stdoutRemainder.slice(0, newlineIdx)
        stdoutRemainder = stdoutRemainder.slice(newlineIdx + 1)
        handleLine(line)
        newlineIdx = stdoutRemainder.indexOf('\n')
      }
    })

    let stderrBuf = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      resetIdleTimer()
      stderrBuf = (stderrBuf + chunk).slice(-4096)
    })

    const finalize = (code: number | null, errMsg?: string) => {
      if (proc.idleTimer) {
        clearTimeout(proc.idleTimer)
        proc.idleTimer = null
      }
      if (stdoutRemainder.trim()) {
        handleLine(stdoutRemainder)
        stdoutRemainder = ''
      }
      this.activeProcesses.delete(meta.runId)
      meta.finishedAt = Date.now()
      meta.exitCode = code
      meta.timedOut = proc.timedOut
      meta.cancelled = proc.cancelled
      meta.error = errMsg ?? (code && code !== 0 ? stderrBuf.trim() || `Exit code ${code}` : null)
      meta.outputTail = proc.outputBuffer.slice(-2000)
      persistRunMeta(meta)

      this.emitEvent('agent.stream', {
        runId: meta.runId,
        tool: meta.tool,
        sessionId: meta.sessionId,
        done: true,
        ...(meta.error ? { error: meta.error } : {})
      } satisfies WorkerAgentStreamPayload)

      this.emitEvent('agent.turnCompleted', {
        runId: meta.runId,
        eventId: meta.eventId,
        tool: meta.tool,
        sessionId: meta.sessionId,
        exitCode: code,
        timedOut: proc.timedOut,
        cancelled: proc.cancelled,
        outputText: proc.outputBuffer,
        stderrTail: stderrBuf,
        ...(meta.error ? { error: meta.error } : {})
      } satisfies WorkerAgentTurnCompletedPayload)
    }

    child.once('error', (err) => finalize(-1, err.message))
    child.once('close', (code) => finalize(code))

    return proc
  }

  private cancelAgent(input: { runId?: string; tool?: ToolType; sessionId?: string }): { ok: boolean } {
    let matched = false
    for (const proc of this.activeProcesses.values()) {
      const hitByRun = Boolean(input.runId && proc.meta.runId === input.runId)
      const hitBySession = Boolean(
        input.tool && input.sessionId && proc.meta.tool === input.tool && proc.meta.sessionId === input.sessionId
      )
      if (!hitByRun && !hitBySession) continue
      matched = true
      proc.cancelled = true
      sendSignalToChild(proc.child, 'SIGTERM')
      setTimeout(() => {
        if (this.activeProcesses.has(proc.meta.runId)) {
          sendSignalToChild(proc.child, 'SIGKILL')
        }
      }, 3_000).unref?.()
    }
    if (!matched && input.runId) {
      // Also support stopping a persisted detached run from before an SSH reconnect
      const persisted = listPersistedRuns().find((r) => r.runId === input.runId && r.finishedAt === null)
      if (persisted?.pid && isPidAlive(persisted.pid)) {
        try {
          process.kill(process.platform !== 'win32' ? -persisted.pid : persisted.pid, 'SIGTERM')
          matched = true
        } catch {
          try {
            process.kill(persisted.pid, 'SIGTERM')
            matched = true
          } catch {
            // Already exited
          }
        }
      }
    }
    return { ok: matched }
  }
}

export function startStdioWorker(): void {
  const runtime = new CalCodeWorkerRuntime({
    emitFrame: (frame) => {
      process.stdout.write(encodeWorkerFrame(frame))
    }
  })

  // Emit ready handshake immediately so Primary Host knows protocol & capabilities
  process.stdout.write(encodeWorkerFrame(runtime.buildReadyFrame()))

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const frame = decodeWorkerFrame(line)
    if (!frame || frame.type !== 'req') return
    void runtime.handleRequest(frame)
  })
  rl.on('close', () => {
    // Allow detached agent child processes to keep running cleanly on the remote host
    process.exit(0)
  })
}

const isMainEntry = (() => {
  try {
    if (!process.argv[1]) return false
    const a = resolve(process.argv[1])
    const b = resolve(fileURLToPath(import.meta.url))
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  } catch {
    return false
  }
})()

if (isMainEntry) {
  startStdioWorker()
}
