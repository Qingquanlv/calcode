import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { t } from '../../shared/i18n'
import { sessionKey, type AgentLauncherTool, type ToolType } from '../../shared/agents'
import { encodeRemoteSessionId, parseRemoteSessionId } from '../../shared/remote-worker-session'
import type {
  GitBranchListResult,
  ProjectRemoteInfo,
  RemoteDirectoryListResult,
  RemoteWorkerConnectionStatus,
  RemoteWorkerInput,
  RemoteWorkerRecord,
  RemoteWorkerRuntimeStatus,
  RemoteWorkerSummary,
  RemoteWorkerTestResult,
  SessionChatStreamEvent,
  SessionIndexItem,
  SessionRuntimeState
} from '../../shared/types'
import {
  decodeWorkerFrame,
  encodeWorkerFrame,
  type WorkerAgentSessionDetectedPayload,
  type WorkerAgentStreamPayload,
  type WorkerAgentTurnCompletedPayload,
  type WorkerOutboundFrame,
  type WorkerReadyFrame,
  type WorkerRpcMethod,
  type WorkerRpcResultMap,
  type WorkerRunMeta
} from '../../worker/protocol'
import type { AppCacheDb } from '../db/app-cache'
import {
  AgentLaunchCancelledError,
  isTransientCliError,
  UncertainAgentLaunchError,
  type FirstTurnOutcome,
  type LaunchAgentSessionInput,
  type LaunchAgentSessionResult
} from './agent-launcher-service'
import { buildCliEnv, resolveExecutable } from './cli-runtime'
import type { CreateWorktreeInput, CreateWorktreeResult, WorktreeSummary } from './project-git-service'
import { readLocalSshConfigHosts } from './ssh-config-parser'

const DEFAULT_CONNECT_TIMEOUT_MS = 12_000
const DEFAULT_RPC_TIMEOUT_MS = 30_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const DEFAULT_SESSION_CACHE_TTL_MS = 15_000
const STARTUP_SESSION_ID_TIMEOUT_MS = 30_000
const RECONNECT_BACKOFF_MS = [3_000, 6_000, 12_000, 30_000, 60_000]

const AUTH_ERROR_RE =
  /permission denied|publickey|host key verification failed|too many authentication|no such identity|authentication failed|could not open a connection to your authentication agent/i
const TIMEOUT_ERROR_RE = /timed out|operation timed out|etimedout|connection timed out/i
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i

export interface SshExecResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut?: boolean
}

export interface SshWorkerManagerDeps {
  cache: AppCacheDb
  workerBundlePath?: string
  sshBinary?: string
  execSsh?: (args: string[], options: { stdin?: string; timeoutMs: number }) => Promise<SshExecResult>
  spawnSsh?: (args: string[]) => ChildProcess
  onWorkersUpdated?: (workers: RemoteWorkerSummary[]) => void
  onSessionStream?: (event: SessionChatStreamEvent) => void
  onRemoteTurnCompleted?: (
    tool: ToolType,
    encodedSessionId: string,
    outcome: FirstTurnOutcome,
    origin: 'automation' | 'manual_chat'
  ) => void
  onRemoteTurnCancelled?: (tool: ToolType, encodedSessionId: string) => void
  onRemoteSessionsChanged?: (workerId: string) => void
  connectTimeoutMs?: number
  rpcTimeoutMs?: number
  heartbeatIntervalMs?: number
  sessionCacheTtlMs?: number
  now?: () => number
}

interface PendingRpc {
  method: WorkerRpcMethod
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface TrackedRemoteLaunch {
  workerId: string
  runId: string
  launchKey?: string
  tool: AgentLauncherTool
  nativeSessionId: string | null
  encodedSessionId: string | null
  cancelled: boolean
  sessionResolve?: (encodedSessionId: string) => void
  sessionReject?: (err: Error) => void
  outcomeResolve: (outcome: FirstTurnOutcome) => void
  outcomePromise: Promise<FirstTurnOutcome>
  settled: boolean
}

interface TrackedRemoteSend {
  workerId: string
  runId: string
  tool: ToolType
  nativeSessionId: string
  encodedSessionId: string
  origin: 'automation' | 'manual_chat'
  doneResolve: () => void
  donePromise: Promise<void>
  settled: boolean
}

interface WorkerConnectionState {
  workerId: string
  status: RemoteWorkerConnectionStatus
  latencyMs: number | null
  activeRuns: number
  lastError: string | null
  homeDir: string | null
  hostName: string | null
  detectedTools: ToolType[]
  platform: string | null
  nodeVersion: string | null
  workerVersion: string | null
  lastConnectedAt: number | null
  lastCheckedAt: number | null
  manualDisconnect: boolean
  reconnectAttempt: number
  reconnectTimer: ReturnType<typeof setTimeout> | null
  heartbeatTimer: ReturnType<typeof setInterval> | null
  recoveryPollTimer: ReturnType<typeof setInterval> | null
  child: ChildProcess | null
  pendingRpcs: Map<string, PendingRpc>
  connectPromise: Promise<void> | null
  sessionCache: { fetchedAt: number; items: SessionIndexItem[] } | null
}

function expandLocalHome(filePath: string): string {
  if (filePath === '~') return homedir()
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return join(homedir(), filePath.slice(2))
  }
  return filePath
}

function quotePosixSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function encodePowerShellCommand(script: string): string {
  return `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(script, 'utf16le').toString('base64')}`
}

function assertSafeWindowsPath(value: string): string {
  if (!value || /[\r\n\0"&|<>^`$]/.test(value)) {
    throw new Error(t('远端路径包含不安全字符'))
  }
  return value
}

export function buildWindowsProbeCommand(): string {
  const ps = [
    '$ProgressPreference = "SilentlyContinue"',
    '$ErrorActionPreference = "SilentlyContinue"',
    'Write-Output "__CC_OS__=windows"',
    'Write-Output ("__CC_HOME__=" + $env:USERPROFILE)',
    '$defShell = (Get-ItemProperty "HKLM:\\SOFTWARE\\OpenSSH" -Name DefaultShell).DefaultShell',
    '$shellKind = if ($defShell -and ($defShell -match "(?i)(powershell|pwsh)(\\.exe)?$")) { "powershell" } else { "cmd" }',
    'Write-Output ("__CC_SHELL__=" + $shellKind)',
    '$candidates = New-Object System.Collections.Generic.List[string]',
    '$cmdNode = (Get-Command node).Source',
    'if ($cmdNode) { $candidates.Add($cmdNode) }',
    'foreach ($scope in @("User", "Machine")) {',
    '  $p = [Environment]::GetEnvironmentVariable("Path", $scope)',
    '  if ($p) {',
    '    foreach ($dir in ($p -split ";")) {',
    '      $d = $dir.Trim()',
    '      if ($d) {',
    '        $cand = Join-Path $d "node.exe"',
    '        if (Test-Path $cand) { $candidates.Add($cand) }',
    '      }',
    '    }',
    '  }',
    '}',
    'foreach ($fixed in @(',
    '  "C:\\Program Files\\nodejs\\node.exe",',
    '  "C:\\Program Files (x86)\\nodejs\\node.exe",',
    '  "C:\\nodejs\\node.exe",',
    '  (Join-Path $env:USERPROFILE ".volta\\bin\\node.exe"),',
    '  (Join-Path $env:USERPROFILE "scoop\\shims\\node.exe"),',
    '  (Join-Path $env:LOCALAPPDATA "Programs\\nodejs\\node.exe")',
    ')) { if (Test-Path $fixed) { $candidates.Add($fixed) } }',
    'foreach ($glob in @(',
    '  "C:\\Tools\\node*\\node.exe",',
    '  (Join-Path $env:APPDATA "nvm\\*\\node.exe"),',
    '  (Join-Path $env:LOCALAPPDATA "fnm_multishells\\*\\node.exe"),',
    '  (Join-Path $env:USERPROFILE ".fnm\\node-versions\\*\\installation\\node.exe"),',
    '  (Join-Path $env:USERPROFILE "scoop\\apps\\nodejs*\\current\\node.exe")',
    ')) {',
    '  Get-Item -Path $glob | Sort-Object FullName -Descending | ForEach-Object { $candidates.Add($_.FullName) }',
    '}',
    '$nodePath = $candidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1',
    'if (-not $nodePath) { Write-Output "__CC_NO_NODE__"; exit 0 }',
    'Write-Output ("__CC_NODE__=" + $nodePath)',
    '$ver = (& $nodePath -v 2>$null)',
    'Write-Output ("__CC_VER__=" + ($ver -join "").Trim())',
    '$wDir = Join-Path $env:USERPROFILE ".calcode\\worker"',
    '$wFile = Join-Path $wDir "calcode-worker.mjs"',
    '$sFile = Join-Path $wDir "calcode-worker.sha256"',
    'if ((Test-Path $wFile) -and (Test-Path $sFile)) {',
    '  Write-Output ("__CC_SHA__=" + (Get-Content -Raw -Path $sFile).Trim())',
    '} else {',
    '  Write-Output "__CC_SHA__="',
    '}'
  ].join('\n')
  return encodePowerShellCommand(ps)
}

export function buildWindowsDeployCommand(
  remoteNode: string,
  remoteShell: 'cmd' | 'powershell',
  sha256: string
): string {
  const safeNode = assertSafeWindowsPath(remoteNode)
  const js = [
    'const fs=require("node:fs"),os=require("node:os"),p=require("node:path"),c=require("node:crypto");',
    'const d=p.join(os.homedir(),".calcode","worker");',
    'fs.mkdirSync(d,{recursive:true});',
    'const chunks=[];',
    'process.stdin.on("data",x=>chunks.push(x));',
    'process.stdin.on("end",()=>{',
    'const buf=Buffer.concat(chunks);',
    `const expected=${JSON.stringify(sha256)};`,
    'const actual=c.createHash("sha256").update(buf).digest("hex");',
    'if(actual!==expected){console.error("SHA_MISMATCH");process.exit(2);}',
    'const tmp=p.join(d,"calcode-worker.mjs.tmp"),dst=p.join(d,"calcode-worker.mjs");',
    'fs.writeFileSync(tmp,buf);',
    'fs.renameSync(tmp,dst);',
    'fs.writeFileSync(p.join(d,"calcode-worker.sha256"),expected+"\\n","utf8");',
    '});'
  ].join('')
  const b64 = Buffer.from(js, 'utf8').toString('base64')
  const expr = `eval(Buffer.from('${b64}','base64').toString())`
  return remoteShell === 'powershell'
    ? `& "${safeNode}" -e "${expr}"`
    : `"${safeNode}" -e "${expr}"`
}

export function buildWorkerLaunchCommand(bootstrapped: {
  remoteOs: 'posix' | 'windows'
  remoteShell: 'sh' | 'cmd' | 'powershell'
  remoteNode: string
  remoteHome: string | null
}): string {
  if (bootstrapped.remoteOs === 'windows') {
    const safeNode = assertSafeWindowsPath(bootstrapped.remoteNode)
    const workerScript = bootstrapped.remoteHome
      ? assertSafeWindowsPath(`${bootstrapped.remoteHome.replace(/[\\/]+$/, '')}\\.calcode\\worker\\calcode-worker.mjs`)
      : '%USERPROFILE%\\.calcode\\worker\\calcode-worker.mjs'
    if (bootstrapped.remoteShell === 'powershell') {
      return `& "${safeNode}" "${workerScript}"`
    }
    return `"${safeNode}" "${workerScript}"`
  }
  return `sh -c 'exec ${quotePosixSingle(bootstrapped.remoteNode)} "$HOME/.calcode/worker/calcode-worker.mjs"'`
}

function parseNodeMajorVersion(versionText: string): number | null {
  const match = /^v?(\d+)\./.exec(versionText.trim())
  if (!match) return null
  const major = Number.parseInt(match[1], 10)
  return Number.isFinite(major) ? major : null
}

export function classifySshFailure(
  stderr: string,
  timedOut?: boolean
): {
  status: RemoteWorkerConnectionStatus
  errorCode: NonNullable<RemoteWorkerTestResult['errorCode']>
  message: string
} {
  const clean = stderr.trim()
  if (timedOut || TIMEOUT_ERROR_RE.test(clean)) {
    return {
      status: 'timeout',
      errorCode: 'TIMEOUT',
      message: clean ? t('SSH 连接超时：{0}', clean.slice(0, 200)) : t('SSH 连接超时，请检查网络与主机地址')
    }
  }
  if (AUTH_ERROR_RE.test(clean)) {
    return {
      status: 'auth_failed',
      errorCode: 'AUTH_FAILED',
      message: clean ? t('SSH 认证失败：{0}', clean.slice(0, 200)) : t('SSH 认证失败，请检查密钥与免密登录配置')
    }
  }
  return {
    status: 'offline',
    errorCode: 'SSH_FAILED',
    message: clean ? t('SSH 连接失败：{0}', clean.slice(0, 200)) : t('无法连接到远程工作机')
  }
}

export function buildSshBaseArgs(
  target: Pick<RemoteWorkerInput, 'sshHost' | 'sshUser' | 'sshPort' | 'identityFile'>,
  connectTimeoutSec = 10
): string[] {
  const host = target.sshHost.trim()
  if (!host || host.startsWith('-') || /\s/.test(host)) {
    throw new Error(t('无效的 SSH 主机格式'))
  }
  const user = target.sshUser?.trim() || ''
  if (user && (user.startsWith('-') || /\s/.test(user))) {
    throw new Error(t('无效的 SSH 用户名'))
  }
  const args: string[] = [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${Math.max(3, Math.min(30, Math.round(connectTimeoutSec)))}`,
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    'NumberOfPasswordPrompts=0'
  ]
  if (target.sshPort !== undefined && target.sshPort !== null && target.sshPort !== 22) {
    args.push('-p', String(target.sshPort))
  }
  const keyPath = target.identityFile?.trim()
  if (keyPath) {
    args.push('-i', expandLocalHome(keyPath))
  }
  args.push(user ? `${user}@${host}` : host)
  return args
}

const REMOTE_PROBE_SCRIPT =
  'sh -c \'N=""; for c in "$(command -v node 2>/dev/null)" /opt/homebrew/bin/node /usr/local/bin/node "$HOME"/.volta/bin/node "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.fnm/node-versions/*/installation/bin/node; do [ -n "$c" ] && [ -x "$c" ] && N="$c" && break; done; if [ -z "$N" ]; then echo "__CC_NO_NODE__"; exit 0; fi; echo "__CC_NODE__=$N"; echo "__CC_VER__=$("$N" -v 2>/dev/null)"; if [ -f "$HOME/.calcode/worker/calcode-worker.sha256" ] && [ -f "$HOME/.calcode/worker/calcode-worker.mjs" ]; then echo "__CC_SHA__=$(cat "$HOME/.calcode/worker/calcode-worker.sha256")"; else echo "__CC_SHA__="; fi\''

function resolveDefaultWorkerBundlePath(): string {
  const candidates = [
    join(__dirname, '../worker/calcode-worker.mjs'),
    join(__dirname, '../../out/worker/calcode-worker.mjs'),
    join(process.cwd(), 'out/worker/calcode-worker.mjs')
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return candidates[0]
}

function defaultExecSsh(
  sshBin: string,
  args: string[],
  options: { stdin?: string; timeoutMs: number }
): Promise<SshExecResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(sshBin, args, {
      env: buildCliEnv(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    const finish = (exitCode: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise({ exitCode, stdout, stderr, timedOut })
    }

    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGTERM')
      } catch {
        // Ignore
      }
      finish(null)
    }, options.timeoutMs)
    timer.unref?.()

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < 128_000) stdout += chunk
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < 16_000) stderr += chunk
    })
    child.on('error', (err) => {
      stderr = stderr ? `${stderr}\n${err.message}` : err.message
      finish(-1)
    })
    child.on('close', (code) => finish(code))
    child.stdin.on('error', () => {
      // Ignore EPIPE
    })
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin)
    }
    child.stdin.end()
  })
}

export class SshWorkerManager {
  private readonly deps: SshWorkerManagerDeps
  private readonly connections = new Map<string, WorkerConnectionState>()
  private readonly activeLaunches = new Map<string, TrackedRemoteLaunch>()
  private readonly activeSends = new Map<string, TrackedRemoteSend>()
  private readonly sshBin: string
  private readonly connectTimeoutMs: number
  private readonly rpcTimeoutMs: number
  private readonly heartbeatIntervalMs: number
  private readonly sessionCacheTtlMs: number
  private stopped = false
  private cachedBundle: { path: string; code: string; sha256: string } | null = null

  constructor(deps: SshWorkerManagerDeps) {
    this.deps = deps
    this.sshBin = deps.sshBinary ?? resolveExecutable('ssh') ?? 'ssh'
    this.connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.rpcTimeoutMs = deps.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
    this.heartbeatIntervalMs = deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    this.sessionCacheTtlMs = deps.sessionCacheTtlMs ?? DEFAULT_SESSION_CACHE_TTL_MS
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private loadWorkerBundle(): { path: string; code: string; sha256: string } {
    const bundlePath = this.deps.workerBundlePath ?? resolveDefaultWorkerBundlePath()
    if (this.cachedBundle && this.cachedBundle.path === bundlePath) {
      return this.cachedBundle
    }
    if (!existsSync(bundlePath)) {
      throw new Error(t('未找到内置的远程 Worker 脚本，请重新构建应用'))
    }
    const code = readFileSync(bundlePath, 'utf8')
    const sha256 = createHash('sha256').update(code, 'utf8').digest('hex')
    this.cachedBundle = { path: bundlePath, code, sha256 }
    return this.cachedBundle
  }

  private execSsh(args: string[], options: { stdin?: string; timeoutMs: number }): Promise<SshExecResult> {
    if (this.deps.execSsh) {
      return this.deps.execSsh(args, options)
    }
    return defaultExecSsh(this.sshBin, args, options)
  }

  private spawnSsh(args: string[]): ChildProcess {
    if (this.deps.spawnSsh) {
      return this.deps.spawnSsh(args)
    }
    return spawn(this.sshBin, args, {
      env: buildCliEnv(),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
  }

  private getOrCreateState(record: RemoteWorkerRecord): WorkerConnectionState {
    let conn = this.connections.get(record.id)
    if (!conn) {
      conn = {
        workerId: record.id,
        status: record.enabled ? 'offline' : 'disconnected',
        latencyMs: null,
        activeRuns: 0,
        lastError: null,
        homeDir: null,
        hostName: record.lastHostName ?? null,
        detectedTools: [],
        platform: record.lastPlatform ?? null,
        nodeVersion: record.lastNodeVersion ?? null,
        workerVersion: record.lastWorkerVersion ?? null,
        lastConnectedAt: record.lastConnectedAt ?? null,
        lastCheckedAt: null,
        manualDisconnect: !record.enabled,
        reconnectAttempt: 0,
        reconnectTimer: null,
        heartbeatTimer: null,
        recoveryPollTimer: null,
        child: null,
        pendingRpcs: new Map(),
        connectPromise: null,
        sessionCache: null
      }
      this.connections.set(record.id, conn)
    }
    return conn
  }

  private toSummary(record: RemoteWorkerRecord): RemoteWorkerSummary {
    const conn = this.getOrCreateState(record)
    const runtime: RemoteWorkerRuntimeStatus = {
      workerId: record.id,
      status: record.enabled ? conn.status : 'disconnected',
      platform: conn.platform ?? record.lastPlatform ?? null,
      hostName: conn.hostName ?? record.lastHostName ?? null,
      nodeVersion: conn.nodeVersion ?? record.lastNodeVersion ?? null,
      workerVersion: conn.workerVersion ?? record.lastWorkerVersion ?? null,
      homeDir: conn.homeDir,
      latencyMs: conn.latencyMs,
      detectedTools: conn.detectedTools,
      activeRuns: this.countActiveRunsForWorker(record.id),
      lastConnectedAt: conn.lastConnectedAt ?? record.lastConnectedAt ?? null,
      lastCheckedAt: conn.lastCheckedAt,
      lastError: conn.lastError
    }
    return {
      ...record,
      runtime
    }
  }

  private countActiveRunsForWorker(workerId: string): number {
    let count = 0
    for (const launch of this.activeLaunches.values()) {
      if (launch.workerId === workerId && !launch.settled) count += 1
    }
    for (const send of this.activeSends.values()) {
      if (send.workerId === workerId && !send.settled) count += 1
    }
    return count
  }

  private emitWorkersUpdated(): void {
    if (this.stopped) return
    this.deps.onWorkersUpdated?.(this.listWorkers())
  }

  listSshConfigHosts() {
    return readLocalSshConfigHosts()
  }

  listWorkers(): RemoteWorkerSummary[] {
    return this.deps.cache.listRemoteWorkers().map((record) => this.toSummary(record))
  }

  getWorkerName(workerId: string | null | undefined): string | null {
    if (!workerId) return null
    return this.deps.cache.getRemoteWorkerById(workerId)?.name ?? null
  }

  saveWorker(input: RemoteWorkerInput): RemoteWorkerSummary {
    const previous = input.id ? this.deps.cache.getRemoteWorkerById(input.id) : null
    const saved = this.deps.cache.upsertRemoteWorker(input)
    const conn = this.getOrCreateState(saved)
    const endpointChanged =
      Boolean(previous) &&
      (previous!.sshHost !== saved.sshHost ||
        previous!.sshPort !== saved.sshPort ||
        previous!.sshUser !== saved.sshUser ||
        previous!.identityFile !== saved.identityFile)

    if (!saved.enabled) {
      this.teardownConnection(saved.id, { manual: true, nextStatus: 'disconnected', error: null })
    } else if (endpointChanged) {
      this.teardownConnection(saved.id, { manual: false, nextStatus: 'offline', error: null })
      void this.connect(saved.id).catch(() => undefined)
    } else if (conn.status !== 'connected' && conn.status !== 'connecting' && conn.status !== 'bootstrapping') {
      conn.manualDisconnect = false
      void this.connect(saved.id).catch(() => undefined)
    }

    const summary = this.toSummary(saved)
    this.emitWorkersUpdated()
    return summary
  }

  deleteWorker(workerId: string): { ok: boolean } {
    this.teardownConnection(workerId, { manual: true, nextStatus: 'disconnected', error: null })
    this.connections.delete(workerId)
    const ok = this.deps.cache.deleteRemoteWorker(workerId)
    if (ok) this.emitWorkersUpdated()
    return { ok }
  }

  async startEnabledWorkers(): Promise<void> {
    this.stopped = false
    const workers = this.deps.cache.listRemoteWorkers().filter((w) => w.enabled)
    await Promise.allSettled(workers.map((w) => this.connect(w.id)))
  }

  stop(): void {
    this.stopped = true
    for (const workerId of Array.from(this.connections.keys())) {
      this.teardownConnection(workerId, { manual: true, nextStatus: 'offline', error: null })
    }
  }

  /**
   * Probes remote Node.js & worker bundle hash over SSH and deploys `calcode-worker.mjs`
   * atomically when missing or outdated.
   */
  private async probeAndBootstrap(
    target: Pick<RemoteWorkerInput, 'sshHost' | 'sshUser' | 'sshPort' | 'identityFile'> & {
      lastPlatform?: string | null
    }
  ): Promise<
    | {
        ok: true
        remoteOs: 'posix' | 'windows'
        remoteShell: 'sh' | 'cmd' | 'powershell'
        remoteNode: string
        remoteHome: string | null
        nodeVersion: string
        deployed: boolean
        bundleSha: string
      }
    | {
        ok: false
        status: RemoteWorkerConnectionStatus
        errorCode: NonNullable<RemoteWorkerTestResult['errorCode']>
        error: string
      }
  > {
    const bundle = this.loadWorkerBundle()
    if (!SHA256_HEX_RE.test(bundle.sha256)) {
      return { ok: false, status: 'error', errorCode: 'BOOTSTRAP_FAILED', error: t('Worker 校验和无效') }
    }
    const baseArgs = buildSshBaseArgs(target, Math.ceil(this.connectTimeoutMs / 1000))
    const preferWindows = target.lastPlatform === 'windows'
    let probe: SshExecResult
    let remoteOs: 'posix' | 'windows' = preferWindows ? 'windows' : 'posix'
    let remoteShell: 'sh' | 'cmd' | 'powershell' = preferWindows ? 'cmd' : 'sh'

    if (preferWindows) {
      probe = await this.execSsh([...baseArgs, buildWindowsProbeCommand()], {
        timeoutMs: Math.max(this.connectTimeoutMs, 15_000)
      })
      if (probe.timedOut || probe.exitCode !== 0) {
        const classified = classifySshFailure(probe.stderr || probe.stdout, probe.timedOut)
        return { ok: false, status: classified.status, errorCode: classified.errorCode, error: classified.message }
      }
      const shellMatch = /^__CC_SHELL__=(.+)$/m.exec(probe.stdout)
      remoteShell = shellMatch?.[1]?.trim() === 'powershell' ? 'powershell' : 'cmd'
    } else {
      probe = await this.execSsh([...baseArgs, REMOTE_PROBE_SCRIPT], {
        timeoutMs: this.connectTimeoutMs
      })
      const isPosixResult =
        probe.exitCode === 0 &&
        (probe.stdout.includes('__CC_NODE__=') || probe.stdout.includes('__CC_NO_NODE__'))

      if (!isPosixResult) {
        const stderrCombined = `${probe.stderr}\n${probe.stdout}`
        const isTransportFailure =
          Boolean(probe.timedOut) ||
          probe.exitCode === 255 ||
          AUTH_ERROR_RE.test(stderrCombined) ||
          TIMEOUT_ERROR_RE.test(stderrCombined)
        if (isTransportFailure) {
          const classified = classifySshFailure(probe.stderr || probe.stdout, probe.timedOut)
          return { ok: false, status: classified.status, errorCode: classified.errorCode, error: classified.message }
        }
        // Fallback for Windows OpenSSH hosts (cmd.exe / PowerShell default shell where POSIX `sh` is unavailable)
        const winProbe = await this.execSsh([...baseArgs, buildWindowsProbeCommand()], {
          timeoutMs: Math.max(this.connectTimeoutMs, 15_000)
        })
        if (winProbe.timedOut || winProbe.exitCode !== 0) {
          const classified = classifySshFailure(
            winProbe.stderr || probe.stderr || winProbe.stdout,
            winProbe.timedOut
          )
          return { ok: false, status: classified.status, errorCode: classified.errorCode, error: classified.message }
        }
        probe = winProbe
        remoteOs = 'windows'
        const shellMatch = /^__CC_SHELL__=(.+)$/m.exec(probe.stdout)
        remoteShell = shellMatch?.[1]?.trim() === 'powershell' ? 'powershell' : 'cmd'
      }
    }

    if (probe.stdout.includes('__CC_NO_NODE__')) {
      return {
        ok: false,
        status: 'error',
        errorCode: 'NODE_MISSING',
        error: t('远端主机未检测到 Node.js（需要 Node >= 18）')
      }
    }
    const nodeMatch = /^__CC_NODE__=(.+)$/m.exec(probe.stdout)
    const verMatch = /^__CC_VER__=(.+)$/m.exec(probe.stdout)
    const shaMatch = /^__CC_SHA__=(.*)$/m.exec(probe.stdout)
    const homeMatch = /^__CC_HOME__=(.+)$/m.exec(probe.stdout)
    const remoteNode = nodeMatch?.[1]?.trim() || ''
    const nodeVersion = verMatch?.[1]?.trim() || ''
    const remoteSha = shaMatch?.[1]?.trim() || ''
    const remoteHome = homeMatch?.[1]?.trim() || null
    if (!remoteNode) {
      return {
        ok: false,
        status: 'error',
        errorCode: 'NODE_MISSING',
        error: t('远端主机未检测到 Node.js（需要 Node >= 18）')
      }
    }
    const major = parseNodeMajorVersion(nodeVersion)
    if (major !== null && major < 18) {
      return {
        ok: false,
        status: 'error',
        errorCode: 'NODE_MISSING',
        error: t('远端主机 Node.js 版本过低（当前 {0}，需要 >= 18）', nodeVersion)
      }
    }

    let deployed = false
    if (remoteSha !== bundle.sha256) {
      const deployScript =
        remoteOs === 'windows'
          ? buildWindowsDeployCommand(
              remoteNode,
              remoteShell === 'powershell' ? 'powershell' : 'cmd',
              bundle.sha256
            )
          : `sh -c 'mkdir -p "$HOME/.calcode/worker" && cat > "$HOME/.calcode/worker/calcode-worker.mjs.tmp" && mv -f "$HOME/.calcode/worker/calcode-worker.mjs.tmp" "$HOME/.calcode/worker/calcode-worker.mjs" && printf "%s\\n" ${quotePosixSingle(bundle.sha256)} > "$HOME/.calcode/worker/calcode-worker.sha256"'`
      const upload = await this.execSsh([...baseArgs, deployScript], {
        stdin: bundle.code,
        timeoutMs: Math.max(this.connectTimeoutMs, 25_000)
      })
      if (upload.timedOut || upload.exitCode !== 0) {
        const classified = classifySshFailure(upload.stderr || upload.stdout, upload.timedOut)
        return {
          ok: false,
          status: classified.status,
          errorCode: 'BOOTSTRAP_FAILED',
          error: t('自动部署远程 Worker 失败：{0}', classified.message)
        }
      }
      deployed = true
    }

    return {
      ok: true,
      remoteOs,
      remoteShell,
      remoteNode,
      remoteHome,
      nodeVersion,
      deployed,
      bundleSha: bundle.sha256
    }
  }

  /** Tests SSH connectivity, auto-deploys worker if needed, and reads remote capabilities. */
  async testConnection(
    input: RemoteWorkerInput | { workerId: string }
  ): Promise<RemoteWorkerTestResult> {
    const startAt = this.now()
    const target: Pick<RemoteWorkerInput, 'sshHost' | 'sshUser' | 'sshPort' | 'identityFile'> | null =
      'workerId' in input
        ? this.deps.cache.getRemoteWorkerById(input.workerId)
        : input
    const workerId = 'workerId' in input ? input.workerId : input.id
    if (!target) {
      return {
        ok: false,
        workerId,
        errorCode: 'INVALID_CONFIG',
        error: t('未找到指定的远程工作机')
      }
    }

    let baseArgs: string[]
    try {
      baseArgs = buildSshBaseArgs(target, Math.ceil(this.connectTimeoutMs / 1000))
    } catch (err) {
      return {
        ok: false,
        workerId,
        errorCode: 'INVALID_CONFIG',
        error: err instanceof Error ? err.message : t('无效的 SSH 主机格式')
      }
    }

    const bootstrapped = await this.probeAndBootstrap(target)
    if (!bootstrapped.ok) {
      return {
        ok: false,
        workerId,
        errorCode: bootstrapped.errorCode,
        error: bootstrapped.error
      }
    }

    const launchCmd = buildWorkerLaunchCommand(bootstrapped)
    const child = this.spawnSsh([...baseArgs, launchCmd])

    return new Promise<RemoteWorkerTestResult>((resolvePromise) => {
      let settled = false
      let stdoutBuf = ''
      let stderrBuf = ''
      const finish = (res: RemoteWorkerTestResult) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          child.stdin?.end()
          child.kill('SIGTERM')
        } catch {
          // Ignore
        }
        resolvePromise(res)
      }

      const timer = setTimeout(() => {
        finish({
          ok: false,
          workerId,
          errorCode: 'TIMEOUT',
          error: t('等待远程 Worker 握手超时')
        })
      }, this.connectTimeoutMs)
      timer.unref?.()

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuf += chunk
        let nl = stdoutBuf.indexOf('\n')
        while (nl >= 0) {
          const line = stdoutBuf.slice(0, nl)
          stdoutBuf = stdoutBuf.slice(nl + 1)
          const frame = decodeWorkerFrame(line)
          if (frame && frame.type === 'ready') {
            finish({
              ok: true,
              workerId,
              latencyMs: Math.max(1, this.now() - startAt),
              platform: frame.platform,
              hostName: frame.hostName,
              nodeVersion: frame.nodeVersion,
              workerVersion: frame.workerVersion,
              detectedTools: frame.detectedTools,
              bootstrapped: bootstrapped.deployed
            })
            return
          }
          nl = stdoutBuf.indexOf('\n')
        }
      })

      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        if (stderrBuf.length < 4096) stderrBuf += chunk
      })

      child.once('error', (err) => {
        finish({
          ok: false,
          workerId,
          errorCode: 'SSH_FAILED',
          error: err.message
        })
      })

      child.once('close', () => {
        if (!settled) {
          const classified = classifySshFailure(stderrBuf)
          finish({
            ok: false,
            workerId,
            errorCode: classified.errorCode,
            error: classified.message
          })
        }
      })
    })
  }

  async connect(workerId: string): Promise<RemoteWorkerSummary> {
    const record = this.deps.cache.getRemoteWorkerById(workerId)
    if (!record) {
      throw new Error(t('未找到指定的远程工作机'))
    }
    const conn = this.getOrCreateState(record)
    conn.manualDisconnect = false
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer)
      conn.reconnectTimer = null
    }
    if (conn.status === 'connected' && conn.child) {
      return this.toSummary(record)
    }
    if (conn.connectPromise) {
      await conn.connectPromise
      return this.toSummary(this.deps.cache.getRemoteWorkerById(workerId) ?? record)
    }

    conn.connectPromise = this.establishConnection(record, conn).finally(() => {
      conn.connectPromise = null
    })
    await conn.connectPromise
    return this.toSummary(this.deps.cache.getRemoteWorkerById(workerId) ?? record)
  }

  async disconnect(workerId: string): Promise<RemoteWorkerSummary> {
    const record = this.deps.cache.getRemoteWorkerById(workerId)
    if (!record) {
      throw new Error(t('未找到指定的远程工作机'))
    }
    this.teardownConnection(workerId, { manual: true, nextStatus: 'offline', error: null })
    this.emitWorkersUpdated()
    return this.toSummary(record)
  }

  private async establishConnection(record: RemoteWorkerRecord, conn: WorkerConnectionState): Promise<void> {
    if (this.stopped || conn.manualDisconnect) return
    const startAt = this.now()
    conn.status = 'bootstrapping'
    conn.lastError = null
    conn.lastCheckedAt = startAt
    this.emitWorkersUpdated()

    const bootstrapped = await this.probeAndBootstrap(record)
    if (this.stopped || conn.manualDisconnect) return
    if (!bootstrapped.ok) {
      conn.status = bootstrapped.status
      conn.lastError = bootstrapped.error
      conn.lastCheckedAt = this.now()
      this.emitWorkersUpdated()
      if (bootstrapped.status !== 'auth_failed') {
        this.scheduleReconnect(record.id)
      }
      return
    }

    conn.status = 'connecting'
    this.emitWorkersUpdated()

    let baseArgs: string[]
    try {
      baseArgs = buildSshBaseArgs(record, Math.ceil(this.connectTimeoutMs / 1000))
    } catch (err) {
      conn.status = 'error'
      conn.lastError = err instanceof Error ? err.message : t('无效的 SSH 主机格式')
      conn.lastCheckedAt = this.now()
      this.emitWorkersUpdated()
      return
    }

    const launchCmd = buildWorkerLaunchCommand(bootstrapped)
    const child = this.spawnSsh([...baseArgs, launchCmd])
    conn.child = child

    await new Promise<void>((resolveHandshake) => {
      let handshakeDone = false
      let stdoutBuf = ''
      let stderrBuf = ''

      const settleHandshake = () => {
        if (handshakeDone) return
        handshakeDone = true
        clearTimeout(handshakeTimer)
        resolveHandshake()
      }

      const handshakeTimer = setTimeout(() => {
        if (handshakeDone) return
        conn.status = 'timeout'
        conn.lastError = t('等待远程 Worker 握手超时')
        conn.lastCheckedAt = this.now()
        this.killChildQuietly(child)
        settleHandshake()
        this.emitWorkersUpdated()
        this.scheduleReconnect(record.id)
      }, this.connectTimeoutMs)
      handshakeTimer.unref?.()

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuf += chunk
        let nl = stdoutBuf.indexOf('\n')
        while (nl >= 0) {
          const line = stdoutBuf.slice(0, nl)
          stdoutBuf = stdoutBuf.slice(nl + 1)
          const frame = decodeWorkerFrame(line)
          if (frame && frame.type !== 'req') {
            if (frame.type === 'ready' && !handshakeDone) {
              this.handleReadyFrame(record.id, conn, frame, Math.max(1, this.now() - startAt))
              settleHandshake()
            } else {
              this.handleInboundFrame(record.id, conn, frame)
            }
          }
          nl = stdoutBuf.indexOf('\n')
        }
      })

      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', (chunk: string) => {
        if (stderrBuf.length < 4096) stderrBuf += chunk
      })

      child.once('error', (err) => {
        if (conn.child === child) conn.child = null
        this.rejectPendingRpcs(conn, err.message)
        if (!conn.manualDisconnect && !this.stopped) {
          conn.status = 'offline'
          conn.lastError = err.message
          conn.lastCheckedAt = this.now()
          this.emitWorkersUpdated()
          this.scheduleReconnect(record.id)
        }
        settleHandshake()
      })

      child.once('close', () => {
        if (conn.child === child) conn.child = null
        this.clearHeartbeat(conn)
        this.rejectPendingRpcs(conn, t('远程工作机连接已断开'))
        if (!conn.manualDisconnect && !this.stopped) {
          const classified = classifySshFailure(stderrBuf)
          conn.status = classified.status
          conn.lastError = classified.message
          conn.lastCheckedAt = this.now()
          conn.latencyMs = null
          this.emitWorkersUpdated()
          if (classified.status !== 'auth_failed') {
            this.scheduleReconnect(record.id)
          }
        }
        settleHandshake()
      })
    })
  }

  private handleReadyFrame(
    workerId: string,
    conn: WorkerConnectionState,
    frame: WorkerReadyFrame,
    latencyMs: number
  ): void {
    const nowMs = this.now()
    conn.status = 'connected'
    conn.latencyMs = latencyMs
    conn.lastError = null
    conn.reconnectAttempt = 0
    conn.homeDir = frame.homeDir
    conn.hostName = frame.hostName
    conn.platform = frame.platform
    conn.nodeVersion = frame.nodeVersion
    conn.workerVersion = frame.workerVersion
    conn.detectedTools = frame.detectedTools
    conn.lastConnectedAt = nowMs
    conn.lastCheckedAt = nowMs
    conn.sessionCache = null

    try {
      this.deps.cache.updateRemoteWorkerMetadata(workerId, {
        lastPlatform: frame.platform,
        lastHostName: frame.hostName,
        lastNodeVersion: frame.nodeVersion,
        lastWorkerVersion: frame.workerVersion,
        lastConnectedAt: nowMs
      })
    } catch {
      // Non-fatal if cache is closed during shutdown
    }

    this.startHeartbeat(workerId, conn)
    this.emitWorkersUpdated()
    this.deps.onRemoteSessionsChanged?.(workerId)
    void this.recoverRunsAfterConnect(workerId)
  }

  private startHeartbeat(workerId: string, conn: WorkerConnectionState): void {
    this.clearHeartbeat(conn)
    if (this.heartbeatIntervalMs <= 0) return
    conn.heartbeatTimer = setInterval(() => {
      if (this.stopped || conn.status !== 'connected') return
      const pingAt = this.now()
      void this.rpc(workerId, 'ping', undefined, 8_000)
        .then((res) => {
          conn.latencyMs = Math.max(1, this.now() - pingAt)
          conn.activeRuns = res.activeRuns
        })
        .catch(() => {
          // Disconnect handler will deal with dropped transport
        })
    }, this.heartbeatIntervalMs)
    conn.heartbeatTimer.unref?.()
  }

  private clearHeartbeat(conn: WorkerConnectionState): void {
    if (conn.heartbeatTimer) {
      clearInterval(conn.heartbeatTimer)
      conn.heartbeatTimer = null
    }
    if (conn.recoveryPollTimer) {
      clearInterval(conn.recoveryPollTimer)
      conn.recoveryPollTimer = null
    }
  }

  private scheduleReconnect(workerId: string): void {
    if (this.stopped) return
    const record = this.deps.cache.getRemoteWorkerById(workerId)
    if (!record || !record.enabled) return
    const conn = this.connections.get(workerId)
    if (!conn || conn.manualDisconnect || conn.reconnectTimer) return
    const delay =
      RECONNECT_BACKOFF_MS[Math.min(conn.reconnectAttempt, RECONNECT_BACKOFF_MS.length - 1)]
    conn.reconnectAttempt += 1
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null
      if (this.stopped || conn.manualDisconnect) return
      void this.connect(workerId).catch(() => undefined)
    }, delay)
    conn.reconnectTimer.unref?.()
  }

  private teardownConnection(
    workerId: string,
    opts: { manual: boolean; nextStatus: RemoteWorkerConnectionStatus; error: string | null }
  ): void {
    const conn = this.connections.get(workerId)
    if (!conn) return
    conn.manualDisconnect = opts.manual
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer)
      conn.reconnectTimer = null
    }
    this.clearHeartbeat(conn)
    if (conn.child) {
      this.killChildQuietly(conn.child)
      conn.child = null
    }
    this.rejectPendingRpcs(conn, opts.error ?? t('远程工作机已断开连接'))
    conn.status = opts.nextStatus
    conn.lastError = opts.error
    conn.latencyMs = null
  }

  private killChildQuietly(child: ChildProcess): void {
    try {
      child.stdin?.end()
    } catch {
      // Ignore
    }
    try {
      child.kill('SIGTERM')
    } catch {
      // Ignore
    }
  }

  private rejectPendingRpcs(conn: WorkerConnectionState, reason: string): void {
    for (const pending of conn.pendingRpcs.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(reason))
    }
    conn.pendingRpcs.clear()
  }

  private handleInboundFrame(workerId: string, conn: WorkerConnectionState, frame: WorkerOutboundFrame): void {
    if (frame.type === 'res') {
      const pending = conn.pendingRpcs.get(frame.id)
      if (!pending) return
      conn.pendingRpcs.delete(frame.id)
      clearTimeout(pending.timer)
      if (frame.ok) {
        pending.resolve(frame.result)
      } else {
        pending.reject(new Error(frame.error || t('远程工作机执行失败')))
      }
      return
    }

    if (frame.type === 'event') {
      if (frame.event === 'agent.sessionDetected') {
        const payload = frame.payload as WorkerAgentSessionDetectedPayload
        const tracked = this.activeLaunches.get(payload.runId)
        if (tracked && !tracked.nativeSessionId && payload.sessionId) {
          tracked.nativeSessionId = payload.sessionId
          tracked.encodedSessionId = encodeRemoteSessionId(workerId, payload.sessionId)
          tracked.sessionResolve?.(tracked.encodedSessionId)
        }
        conn.sessionCache = null
        return
      }

      if (frame.event === 'agent.stream') {
        const payload = frame.payload as WorkerAgentStreamPayload
        const trackedLaunch = this.activeLaunches.get(payload.runId)
        const nativeSid = payload.sessionId ?? trackedLaunch?.nativeSessionId ?? null
        if (!nativeSid) return
        const encodedSid = encodeRemoteSessionId(workerId, nativeSid)
        this.deps.onSessionStream?.({
          tool: payload.tool,
          sessionId: encodedSid,
          ...(payload.chunk !== undefined ? { chunk: payload.chunk } : {}),
          ...(payload.done ? { done: true } : {}),
          ...(payload.error ? { error: payload.error } : {})
        })
        return
      }

      if (frame.event === 'agent.turnCompleted') {
        const payload = frame.payload as WorkerAgentTurnCompletedPayload
        this.settleRunCompleted(workerId, payload)
        conn.sessionCache = null
        this.deps.onRemoteSessionsChanged?.(workerId)
        return
      }

      if (frame.event === 'sessions.changed') {
        conn.sessionCache = null
        this.deps.onRemoteSessionsChanged?.(workerId)
      }
    }
  }

  private settleRunCompleted(workerId: string, payload: WorkerAgentTurnCompletedPayload): void {
    const outcome: FirstTurnOutcome = {
      exitCode: payload.exitCode,
      signal: payload.cancelled ? 'SIGTERM' : null,
      stdoutTail: payload.outputText ?? '',
      stderrTail: payload.stderrTail ?? '',
      isTransientError: isTransientCliError(
        payload.exitCode,
        payload.stderrTail ?? '',
        payload.outputText ?? ''
      ),
      ...(payload.timedOut ? { timeoutReason: 'idle' as const } : {}),
      ...(payload.error ? { resultError: payload.error } : {})
    }

    const trackedLaunch = this.activeLaunches.get(payload.runId)
    if (trackedLaunch && !trackedLaunch.settled) {
      trackedLaunch.settled = true
      this.activeLaunches.delete(payload.runId)
      if (!trackedLaunch.encodedSessionId) {
        if (payload.sessionId) {
          trackedLaunch.nativeSessionId = payload.sessionId
          trackedLaunch.encodedSessionId = encodeRemoteSessionId(workerId, payload.sessionId)
          trackedLaunch.sessionResolve?.(trackedLaunch.encodedSessionId)
        } else if (trackedLaunch.cancelled || payload.cancelled) {
          trackedLaunch.sessionReject?.(new AgentLaunchCancelledError(t('已取消启动')))
        } else {
          trackedLaunch.sessionReject?.(
            new Error(payload.error || t('远程智能体退出但未返回会话 ID'))
          )
        }
      }
      trackedLaunch.outcomeResolve(outcome)
      this.emitWorkersUpdated()
      return
    }

    for (const [key, trackedSend] of this.activeSends.entries()) {
      if (trackedSend.runId !== payload.runId) continue
      if (!trackedSend.settled) {
        trackedSend.settled = true
        this.activeSends.delete(key)
        trackedSend.doneResolve()
        if (payload.cancelled) {
          this.deps.onRemoteTurnCancelled?.(trackedSend.tool, trackedSend.encodedSessionId)
        } else {
          this.deps.onRemoteTurnCompleted?.(
            trackedSend.tool,
            trackedSend.encodedSessionId,
            outcome,
            trackedSend.origin
          )
        }
        this.emitWorkersUpdated()
      }
      break
    }
  }

  private async recoverRunsAfterConnect(workerId: string): Promise<void> {
    const conn = this.connections.get(workerId)
    if (!conn || conn.status !== 'connected') return
    const hasTracked =
      Array.from(this.activeLaunches.values()).some((l) => l.workerId === workerId && !l.settled) ||
      Array.from(this.activeSends.values()).some((s) => s.workerId === workerId && !s.settled)
    if (!hasTracked) return

    const syncOnce = async (): Promise<boolean> => {
      if (this.stopped || conn.status !== 'connected') return false
      try {
        const { runs } = await this.rpc(workerId, 'runs.list')
        const byRunId = new Map<string, WorkerRunMeta>(runs.map((r) => [r.runId, r]))
        let remaining = 0
        for (const launch of Array.from(this.activeLaunches.values())) {
          if (launch.workerId !== workerId || launch.settled) continue
          const meta = byRunId.get(launch.runId)
          if (!meta || meta.finishedAt !== null) {
            this.settleRunCompleted(workerId, {
              runId: launch.runId,
              eventId: meta?.eventId ?? null,
              tool: launch.tool,
              sessionId: meta?.sessionId ?? launch.nativeSessionId,
              exitCode: meta?.exitCode ?? null,
              timedOut: Boolean(meta?.timedOut),
              cancelled: Boolean(meta?.cancelled),
              outputText: meta?.outputTail ?? '',
              error: meta?.error ?? undefined
            })
          } else {
            if (!launch.encodedSessionId && meta.sessionId) {
              launch.nativeSessionId = meta.sessionId
              launch.encodedSessionId = encodeRemoteSessionId(workerId, meta.sessionId)
              launch.sessionResolve?.(launch.encodedSessionId)
            }
            remaining += 1
          }
        }
        for (const send of Array.from(this.activeSends.values())) {
          if (send.workerId !== workerId || send.settled) continue
          const meta = byRunId.get(send.runId)
          if (!meta || meta.finishedAt !== null) {
            this.settleRunCompleted(workerId, {
              runId: send.runId,
              tool: send.tool,
              sessionId: meta?.sessionId ?? send.nativeSessionId,
              exitCode: meta?.exitCode ?? null,
              timedOut: Boolean(meta?.timedOut),
              cancelled: Boolean(meta?.cancelled),
              outputText: meta?.outputTail ?? '',
              error: meta?.error ?? undefined
            })
          } else {
            remaining += 1
          }
        }
        return remaining > 0
      } catch {
        return false
      }
    }

    const stillRunning = await syncOnce()
    if (stillRunning && !conn.recoveryPollTimer) {
      conn.recoveryPollTimer = setInterval(() => {
        void syncOnce().then((keepGoing) => {
          if (!keepGoing && conn.recoveryPollTimer) {
            clearInterval(conn.recoveryPollTimer)
            conn.recoveryPollTimer = null
          }
        })
      }, 5_000)
      conn.recoveryPollTimer.unref?.()
    }
  }

  private async ensureConnected(workerId: string): Promise<WorkerConnectionState> {
    const record = this.deps.cache.getRemoteWorkerById(workerId)
    if (!record) {
      throw new Error(t('未找到指定的远程工作机'))
    }
    if (!record.enabled) {
      throw new Error(t('远程工作机「{0}」已禁用', record.name))
    }
    const conn = this.getOrCreateState(record)
    if (conn.status === 'connected' && conn.child) {
      return conn
    }
    await this.connect(workerId)
    if (conn.status !== 'connected' || !conn.child) {
      throw new Error(conn.lastError || t('远程工作机「{0}」当前离线', record.name))
    }
    return conn
  }

  async rpc<M extends WorkerRpcMethod>(
    workerId: string,
    method: M,
    params?: Record<string, unknown>,
    timeoutMs = this.rpcTimeoutMs
  ): Promise<WorkerRpcResultMap[M]> {
    const conn = await this.ensureConnected(workerId)
    const child = conn.child
    if (!child || !child.stdin || child.stdin.destroyed) {
      throw new Error(t('远程工作机连接已断开'))
    }

    const id = `rpc_${randomUUID().slice(0, 12)}`
    return new Promise<WorkerRpcResultMap[M]>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        conn.pendingRpcs.delete(id)
        rejectPromise(new Error(t('远程工作机请求超时（{0}）', method)))
      }, timeoutMs)
      timer.unref?.()

      conn.pendingRpcs.set(id, {
        method,
        resolve: (val) => resolvePromise(val as WorkerRpcResultMap[M]),
        reject: rejectPromise,
        timer
      })

      try {
        child.stdin!.write(encodeWorkerFrame({ type: 'req', id, method, params }))
      } catch (err) {
        clearTimeout(timer)
        conn.pendingRpcs.delete(id)
        rejectPromise(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  // ---- Domain Proxy Operations ----

  async listDirectory(workerId: string, dirPath?: string | null): Promise<RemoteDirectoryListResult> {
    try {
      return await this.rpc(workerId, 'fs.listDir', dirPath ? { dirPath } : {})
    } catch (err) {
      return {
        ok: false,
        currentPath: dirPath?.trim() || '',
        parentPath: null,
        entries: [],
        error: err instanceof Error ? err.message : t('无法浏览远程目录')
      }
    }
  }

  async inspectGit(
    workerId: string,
    rootPath: string,
    includeRemote = true
  ): Promise<{ isGitRepo: boolean; remoteSource: ProjectRemoteInfo | null }> {
    const conn = this.connections.get(workerId)
    if (!conn || conn.status !== 'connected') {
      return { isGitRepo: false, remoteSource: null }
    }
    try {
      return await this.rpc(workerId, 'git.inspect', { rootPath, includeRemote }, 12_000)
    } catch {
      return { isGitRepo: false, remoteSource: null }
    }
  }

  async listGitBranches(workerId: string, rootPath: string): Promise<GitBranchListResult> {
    try {
      return await this.rpc(workerId, 'git.branches', { rootPath }, 15_000)
    } catch {
      return { isGitRepo: false, defaultBranch: null, branches: [] }
    }
  }

  async createGitWorktree(workerId: string, input: CreateWorktreeInput): Promise<CreateWorktreeResult> {
    const created = await this.rpc(
      workerId,
      'git.createWorktree',
      {
        repoPath: input.repoPath,
        projectName: input.projectName,
        taskTitle: input.taskTitle,
        baseBranch: input.baseBranch,
        now: input.now,
        previous: input.previous,
        sharedTag: input.sharedTag
      },
      45_000
    )
    input.onPlanned?.(created)
    return created
  }

  async getWorktreeSummary(
    workerId: string,
    worktreePath: string,
    baseBranch?: string | null
  ): Promise<WorktreeSummary> {
    return this.rpc(workerId, 'git.worktreeSummary', { worktreePath, baseBranch }, 15_000)
  }

  async removeGitWorktree(
    workerId: string,
    input: {
      repoPath: string
      worktreePath: string
      branchName?: string | null
      force?: boolean
      deleteBranch?: boolean
      forceDeleteBranch?: boolean
    }
  ): Promise<{ ok: boolean; branchDeleted: boolean; error?: string }> {
    return this.rpc(workerId, 'git.removeWorktree', input, 30_000)
  }

  async commitAndPushWorktree(
    workerId: string,
    input: { worktreePath: string; branchName?: string | null; message: string }
  ): Promise<{ ok: boolean; committed: boolean; pushed: boolean; branch: string | null; error?: string }> {
    return this.rpc(workerId, 'git.commitAndPush', input, 45_000)
  }

  /** Lists sessions across all connected remote workers without blocking on offline workers. */
  async listAllRemoteSessions(opts?: {
    sinceMs?: number
    tool?: ToolType
    forceRefresh?: boolean
  }): Promise<SessionIndexItem[]> {
    const connectedIds: string[] = []
    for (const [workerId, conn] of this.connections.entries()) {
      if (conn.status === 'connected' && conn.child) {
        connectedIds.push(workerId)
      }
    }
    if (connectedIds.length === 0) return []

    const nowMs = this.now()
    const results = await Promise.allSettled(
      connectedIds.map(async (workerId) => {
        const conn = this.connections.get(workerId)
        if (!conn || conn.status !== 'connected') return [] as SessionIndexItem[]
        if (
          !opts?.forceRefresh &&
          !opts?.tool &&
          conn.sessionCache &&
          nowMs - conn.sessionCache.fetchedAt < this.sessionCacheTtlMs
        ) {
          return conn.sessionCache.items
        }
        const res = await this.rpc(
          workerId,
          'sessions.list',
          {
            ...(opts?.sinceMs !== undefined ? { sinceMs: opts.sinceMs } : {}),
            ...(opts?.tool ? { tool: opts.tool } : {}),
            limit: 120
          },
          15_000
        )
        const encoded = res.items.map((item) => ({
          ...item,
          sessionId: encodeRemoteSessionId(workerId, item.sessionId),
          workerId
        }))
        if (!opts?.tool) {
          conn.sessionCache = { fetchedAt: this.now(), items: encoded }
        }
        return encoded
      })
    )

    const merged: SessionIndexItem[] = []
    for (const r of results) {
      if (r.status === 'fulfilled') merged.push(...r.value)
    }
    return merged
  }

  async loadRemoteSessionState(
    workerId: string,
    tool: ToolType,
    nativeSessionId: string
  ): Promise<SessionRuntimeState | null> {
    const conn = this.connections.get(workerId)
    if (!conn || conn.status !== 'connected') return null
    try {
      const { state } = await this.rpc(
        workerId,
        'sessions.getState',
        { tool, sessionId: nativeSessionId },
        15_000
      )
      if (!state) return null
      return {
        ...state,
        sessionId: encodeRemoteSessionId(workerId, nativeSessionId),
        workerId
      }
    } catch {
      return null
    }
  }

  async launchAgentSession(
    workerId: string,
    input: LaunchAgentSessionInput
  ): Promise<LaunchAgentSessionResult> {
    const conn = await this.ensureConnected(workerId)
    const effectiveCwd = input.cwd?.trim() || conn.homeDir?.trim() || ''
    if (!effectiveCwd) {
      throw new Error(t('远程任务必须指定工作目录'))
    }
    const runId = input.runId?.trim() || `wrun_${randomUUID().slice(0, 12)}`
    let outcomeResolve!: (outcome: FirstTurnOutcome) => void
    const outcomePromise = new Promise<FirstTurnOutcome>((resolvePromise) => {
      outcomeResolve = resolvePromise
    })

    let sessionResolve!: (encodedSid: string) => void
    let sessionReject!: (err: Error) => void
    const sessionPromise = new Promise<string>((resolvePromise, rejectPromise) => {
      sessionResolve = resolvePromise
      sessionReject = rejectPromise
    })

    const tracked: TrackedRemoteLaunch = {
      workerId,
      runId,
      launchKey: input.launchKey,
      tool: input.tool,
      nativeSessionId: null,
      encodedSessionId: null,
      cancelled: false,
      sessionResolve,
      sessionReject,
      outcomeResolve,
      outcomePromise,
      settled: false
    }
    this.activeLaunches.set(runId, tracked)
    this.emitWorkersUpdated()

    let rpcRes: WorkerRpcResultMap['agent.launch']
    try {
      rpcRes = await this.rpc(
        workerId,
        'agent.launch',
        {
          runId,
          eventId: input.eventId ?? null,
          tool: input.tool,
          title: input.title,
          prompt: input.prompt,
          systemPrompt: input.systemPrompt,
          cwd: effectiveCwd,
          model: input.model,
          effort: input.effort
        },
        30_000
      )
    } catch (err) {
      this.activeLaunches.delete(runId)
      tracked.settled = true
      this.emitWorkersUpdated()
      throw err
    }

    if (rpcRes.sessionId) {
      tracked.nativeSessionId = rpcRes.sessionId
      tracked.encodedSessionId = encodeRemoteSessionId(workerId, rpcRes.sessionId)
      sessionResolve(tracked.encodedSessionId)
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null
    const encodedSessionId = await Promise.race([
      sessionPromise,
      new Promise<string>((_, rejectPromise) => {
        timeoutHandle = setTimeout(() => {
          rejectPromise(
            new UncertainAgentLaunchError(
              t('远程工作机已启动智能体，但超时未收到会话 ID，请稍后刷新核查')
            )
          )
        }, STARTUP_SESSION_ID_TIMEOUT_MS)
        timeoutHandle.unref?.()
      })
    ]).finally(() => {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    })

    conn.sessionCache = null

    return {
      tool: input.tool,
      sessionId: encodedSessionId,
      runId,
      firstTurnDone: outcomePromise.then(() => undefined),
      firstTurnOutcome: outcomePromise
    }
  }

  sendSessionMessage(input: {
    workerId: string
    tool: ToolType
    nativeSessionId: string
    encodedSessionId: string
    text: string
    cwd: string
    origin?: 'automation' | 'manual_chat'
  }): { ok: boolean; error?: string } {
    const conn = this.connections.get(input.workerId)
    if (!conn || conn.status !== 'connected') {
      return { ok: false, error: t('远程工作机当前离线，无法发送消息') }
    }
    const key = sessionKey(input.tool, input.encodedSessionId)
    if (this.activeSends.has(key)) {
      return { ok: false, error: t('当前会话已有消息正在发送中，请等待完成或先停止') }
    }

    const runId = `wmsg_${randomUUID().slice(0, 12)}`
    let doneResolve!: () => void
    const donePromise = new Promise<void>((resolvePromise) => {
      doneResolve = resolvePromise
    })
    const tracked: TrackedRemoteSend = {
      workerId: input.workerId,
      runId,
      tool: input.tool,
      nativeSessionId: input.nativeSessionId,
      encodedSessionId: input.encodedSessionId,
      origin: input.origin ?? 'manual_chat',
      doneResolve,
      donePromise,
      settled: false
    }
    this.activeSends.set(key, tracked)
    this.emitWorkersUpdated()

    this.deps.onSessionStream?.({
      tool: input.tool,
      sessionId: input.encodedSessionId,
      started: true
    })

    void this.rpc(
      input.workerId,
      'agent.send',
      {
        runId,
        tool: input.tool,
        sessionId: input.nativeSessionId,
        text: input.text,
        cwd: input.cwd
      },
      20_000
    )
      .then((res) => {
        if (!res.ok && !tracked.settled) {
          tracked.settled = true
          this.activeSends.delete(key)
          doneResolve()
          this.deps.onSessionStream?.({
            tool: input.tool,
            sessionId: input.encodedSessionId,
            done: true,
            error: res.error || t('远程发送消息失败')
          })
          this.emitWorkersUpdated()
        }
      })
      .catch((err) => {
        if (!tracked.settled) {
          tracked.settled = true
          this.activeSends.delete(key)
          doneResolve()
          this.deps.onSessionStream?.({
            tool: input.tool,
            sessionId: input.encodedSessionId,
            done: true,
            error: err instanceof Error ? err.message : t('远程发送消息失败')
          })
          this.emitWorkersUpdated()
        }
      })

    return { ok: true }
  }

  isSessionBusy(tool: ToolType, encodedSessionId: string): boolean {
    const key = sessionKey(tool, encodedSessionId)
    if (this.activeSends.has(key)) return true
    for (const launch of this.activeLaunches.values()) {
      if (!launch.settled && launch.tool === tool && launch.encodedSessionId === encodedSessionId) {
        return true
      }
    }
    return false
  }

  async waitForSessionIdle(tool: ToolType, encodedSessionId: string, timeoutMs = 5_000): Promise<boolean> {
    const key = sessionKey(tool, encodedSessionId)
    const send = this.activeSends.get(key)
    const launch = Array.from(this.activeLaunches.values()).find(
      (l) => !l.settled && l.tool === tool && l.encodedSessionId === encodedSessionId
    )
    const waiters: Promise<unknown>[] = []
    if (send) waiters.push(send.donePromise)
    if (launch) waiters.push(launch.outcomePromise)
    if (waiters.length === 0) return true

    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      await Promise.race([
        Promise.all(waiters),
        new Promise<void>((resolvePromise) => {
          timer = setTimeout(resolvePromise, timeoutMs)
          timer.unref?.()
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    return !this.isSessionBusy(tool, encodedSessionId)
  }

  cancelPendingLaunch(launchKey: string): { ok: boolean; confirmed?: boolean } {
    for (const launch of this.activeLaunches.values()) {
      if (launch.launchKey !== launchKey) continue
      launch.cancelled = true
      launch.sessionReject?.(new AgentLaunchCancelledError(t('已取消启动')))
      void this.rpc(launch.workerId, 'agent.cancel', { runId: launch.runId }, 5_000).catch(() => undefined)
      return { ok: true, confirmed: false }
    }
    return { ok: false, confirmed: true }
  }

  cancelSession(tool: ToolType, encodedSessionId: string): { ok: boolean } {
    const parsed = parseRemoteSessionId(encodedSessionId)
    if (!parsed) return { ok: false }
    const key = sessionKey(tool, encodedSessionId)
    const send = this.activeSends.get(key)
    if (send) {
      void this.rpc(
        parsed.workerId,
        'agent.cancel',
        { runId: send.runId, tool, sessionId: parsed.nativeSessionId },
        5_000
      ).catch(() => undefined)
      return { ok: true }
    }
    for (const launch of this.activeLaunches.values()) {
      if (launch.tool === tool && launch.encodedSessionId === encodedSessionId && !launch.settled) {
        launch.cancelled = true
        void this.rpc(
          parsed.workerId,
          'agent.cancel',
          { runId: launch.runId, tool, sessionId: parsed.nativeSessionId },
          5_000
        ).catch(() => undefined)
        return { ok: true }
      }
    }
    return { ok: false }
  }
}
