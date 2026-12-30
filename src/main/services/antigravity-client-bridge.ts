import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { connect } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { t } from '../../shared/i18n'
import { normalizePathForCompare } from '../../shared/platform'
import type { AgentEffortLevel } from '../../shared/types'
import { resolveAgyModelAndEffort, resolveGitWorktreeMainRepo } from '../providers/agent-registry'
import { findDesktopAppExecutable } from './cli-runtime'

export interface AntigravitySidecarSpec {
  sidecarId: string
  displayName: string
  sidecarDir: string
  socketPath: string
  workspaceUris: string[]
  /** True when ensureAntigravityClientSidecar modified any sidecar file on disk. */
  filesUpdated?: boolean
  sidecarConfig: {
    display_name: string
    description: string
    command: string
    args: string[]
    restart_policy: 'always'
    agent_permissions: {
      workspace_uris: string[]
      access_grants: string[]
    }
  }
}

export interface ResolveAntigravitySidecarOptions {
  cwd?: string | null
  projectName?: string | null
  extraWritableDirs?: readonly string[]
  homeDir?: string
  sidecarsBaseDir?: string
  bridgeSocketDir?: string
  nodeExecPath?: string
  platform?: NodeJS.Platform
}

const DEFAULT_SCOPED_ACCESS_GRANTS = [
  'command(git status)',
  'command(git diff)',
  'command(git log)',
  'command(git branch)',
  'command(git add)',
  'command(git commit)'
] as const

function safeRealpath(dirPath: string): string {
  const resolved = resolve(dirPath)
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(resolved) : realpathSync(resolved)
  } catch {
    return resolved
  }
}

function slugifyProjectDir(dirPath: string): string {
  return (
    basename(dirPath)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'project'
  )
}

function isWithinDir(parentDir: string, childDir: string): boolean {
  const rel = relative(parentDir, childDir)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function writeIfChanged(filePath: string, content: string, mode?: number): boolean {
  const applyMode = mode !== undefined && process.platform !== 'win32'
  if (existsSync(filePath)) {
    try {
      const existing = readFileSync(filePath, 'utf8')
      if (existing === content) {
        if (applyMode) chmodSync(filePath, mode)
        return false
      }
    } catch {
      // Fall through to rewrite
    }
  }
  writeFileSync(filePath, content, applyMode ? { encoding: 'utf8', mode } : 'utf8')
  if (applyMode) {
    try {
      chmodSync(filePath, mode)
    } catch {
      // Ignore chmod error on non-POSIX filesystems
    }
  }
  return true
}

function escapeCmdSetValue(raw: string): string {
  return raw.replace(/[\r\n"]/g, '')
}

function buildBridgeRunnerCmdScript(params: {
  sidecarId: string
  socketPath: string
  nodeExecPath: string
}): string {
  const safeSocket = escapeCmdSetValue(params.socketPath)
  const safeSidecar = escapeCmdSetValue(params.sidecarId)
  const safeExec = escapeCmdSetValue(params.nodeExecPath)
  return `@echo off\r\nsetlocal\r\nset "CALCODE_BRIDGE_SOCKET=${safeSocket}"\r\nset "CALCODE_SIDECAR_ID=${safeSidecar}"\r\nset "PREFERRED_NODE=${safeExec}"\r\nif exist "%PREFERRED_NODE%" (\r\n  set "ELECTRON_RUN_AS_NODE=1"\r\n  "%PREFERRED_NODE%" "%~dp0bridge.mjs"\r\n  exit /b %ERRORLEVEL%\r\n)\r\nnode "%~dp0bridge.mjs"\r\n`
}

function shellSingleQuote(raw: string): string {
  return `'${raw.replace(/'/g, `'\\''`)}'`
}

function buildBridgeRunnerShellScript(params: {
  sidecarId: string
  socketPath: string
  nodeExecPath: string
}): string {
  const qSocket = shellSingleQuote(params.socketPath)
  const qSidecar = shellSingleQuote(params.sidecarId)
  const qExec = shellSingleQuote(params.nodeExecPath)
  return `#!/bin/sh
set -eu
export CALCODE_BRIDGE_SOCKET=${qSocket}
export CALCODE_SIDECAR_ID=${qSidecar}
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/current/bin:$HOME/.gemini/antigravity/bin:$PATH"
PREFERRED_NODE=${qExec}
if [ -x "$PREFERRED_NODE" ]; then
  exec env ELECTRON_RUN_AS_NODE=1 "$PREFERRED_NODE" ./bridge.mjs
fi
exec node ./bridge.mjs
`
}

const BRIDGE_MJS_SOURCE = `import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'

const socketPath = process.env.CALCODE_BRIDGE_SOCKET
const sidecarId = process.env.CALCODE_SIDECAR_ID || 'calcode-default'
if (!socketPath) {
  console.error('[calcode-agy-bridge] Missing CALCODE_BRIDGE_SOCKET')
  process.exit(1)
}

const isNamedPipe = socketPath.startsWith('\\\\\\\\.\\\\pipe\\\\')
if (!isNamedPipe) {
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })
  try {
    if (existsSync(socketPath)) rmSync(socketPath, { force: true })
  } catch {
    // Ignore stale socket cleanup failure
  }
}

function resolveAgentApiCommand() {
  if (process.platform !== 'win32') return 'agentapi'
  let pathValue = ''
  if (typeof process.env.PATH === 'string') {
    pathValue = process.env.PATH
  } else if (typeof process.env.Path === 'string') {
    pathValue = process.env.Path
  } else {
    for (const [key, val] of Object.entries(process.env)) {
      if (key.toLowerCase() === 'path' && typeof val === 'string') {
        pathValue = val
        break
      }
    }
  }
  const preferred = ['.exe', '.cmd', '.bat', '.com']
  const rawExts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith('.') && ext.length > 1)
  const exts = []
  const pushUnique = (ext) => {
    if (!exts.includes(ext)) exts.push(ext)
  }
  for (const ext of preferred) {
    if (rawExts.includes(ext)) pushUnique(ext)
  }
  for (const ext of rawExts) pushUnique(ext)
  for (const ext of preferred) pushUnique(ext)
  for (const rawDir of pathValue.split(';')) {
    const dir = rawDir.trim()
    if (!dir) continue
    for (const ext of exts) {
      const candidate = join(dir, 'agentapi' + ext)
      try {
        if (statSync(candidate).isFile()) return candidate
      } catch {
        // Continue scanning PATH
      }
    }
  }
  return 'agentapi'
}

function escapeWindowsPercent(value) {
  return String(value).replace(/%/g, '%%cd:~,%')
}

function escapeWindowsBatchArg(arg) {
  const singleLine = String(arg).replace(/\\r\\n|\\r|\\n/g, ' ')
  let quoted = '"'
  let backslashes = 0
  for (const ch of singleLine) {
    if (ch === '\\\\') {
      backslashes += 1
      continue
    }
    if (ch === '"') {
      quoted += '\\\\'.repeat(backslashes * 2) + '""'
    } else {
      quoted += '\\\\'.repeat(backslashes) + ch
    }
    backslashes = 0
  }
  quoted += '\\\\'.repeat(backslashes * 2) + '"'
  return escapeWindowsPercent(quoted)
}

function runAgentApi(args, timeoutMs = 25_000) {
  const resolved = resolveAgentApiCommand()
  const isWinBatch = process.platform === 'win32' && /\\.(?:cmd|bat)$/i.test(resolved)
  const file = isWinBatch ? (process.env.COMSPEC || 'cmd.exe') : resolved
  const finalArgs = isWinBatch
    ? (() => {
        const safeExe = '"' + escapeWindowsPercent(resolved.replace(/[\\r\\n"]/g, '')) + '"'
        const escapedArgs = args.map(escapeWindowsBatchArg).join(' ')
        const cmdLine = escapedArgs ? '"' + safeExe + ' ' + escapedArgs + '"' : '"' + safeExe + '"'
        return ['/d', '/e:on', '/v:off', '/s', '/c', cmdLine]
      })()
    : args
  const options = isWinBatch
    ? {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsVerbatimArguments: true,
        windowsHide: true,
        env: process.env
      }
    : {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: process.env
      }
  return new Promise((resolve, reject) => {
    const child = execFile(file, finalArgs, options, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message || 'agentapi failed').toString().trim()
        reject(new Error(detail))
        return
      }
      resolve((stdout || '').toString())
    })
    child.stdin?.end()
  })
}

function extractConversationId(rawStdout) {
  const trimmed = rawStdout.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    const direct = parsed?.response?.newConversation?.conversationId
    if (typeof direct === 'string' && direct.trim()) return direct.trim()
  } catch {
    // Fall back to line-by-line JSON scan
  }
  for (const line of trimmed.split(/\\r?\\n/)) {
    try {
      const obj = JSON.parse(line)
      const cid = obj?.response?.newConversation?.conversationId ?? obj?.conversationId ?? obj?.id
      if (typeof cid === 'string' && cid.trim()) return cid.trim()
    } catch {
      // Ignore non-JSON line
    }
  }
  return null
}

function queryConversationRunState(conversationId) {
  const lsAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim()
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim()
  if (!lsAddr || !csrf || !conversationId) return Promise.resolve(null)
  const sep = lsAddr.lastIndexOf(':')
  if (sep <= 0) return Promise.resolve(null)
  const host = lsAddr.slice(0, sep)
  const port = Number(lsAddr.slice(sep + 1))
  if (!Number.isFinite(port) || port <= 0) return Promise.resolve(null)
  const body = Buffer.from(JSON.stringify({ conversationId }), 'utf8')
  return new Promise((resolve) => {
    const req = httpRequest(
      {
        host,
        port,
        path: '/product.v1.ConversationService/GetConversation',
        method: 'POST',
        timeout: 3_000,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
          'Content-Length': body.length
        }
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve(null)
            return
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            const state = parsed?.state?.runState
            resolve(typeof state === 'string' ? state : null)
          } catch {
            resolve(null)
          }
        })
      }
    )
    req.on('timeout', () => {
      req.destroy()
      resolve(null)
    })
    req.on('error', () => resolve(null))
    req.end(body)
  })
}

async function handleRpc(method, params) {
  if (method === 'ping') {
    return { pid: process.pid, sidecarId }
  }
  if (method === 'new_conversation') {
    const prompt = typeof params?.prompt === 'string' ? params.prompt : ''
    if (!prompt.trim()) throw new Error('Missing prompt for new_conversation')
    const args = ['new-conversation']
    if (typeof params?.model === 'string' && params.model.trim()) {
      args.push('--model=' + params.model.trim())
    }
    if (typeof params?.title === 'string' && params.title.trim()) {
      args.push('--title=' + params.title.trim())
    }
    args.push('--', prompt)
    const stdout = await runAgentApi(args)
    const conversationId = extractConversationId(stdout)
    if (!conversationId) {
      throw new Error('agentapi new-conversation did not return a conversationId')
    }
    return { conversationId }
  }
  if (method === 'send_message') {
    const conversationId = typeof params?.conversationId === 'string' ? params.conversationId.trim() : ''
    const prompt = typeof params?.prompt === 'string' ? params.prompt : ''
    if (!conversationId || !prompt.trim()) {
      throw new Error('Missing conversationId or prompt for send_message')
    }
    const args = ['send-message', '--as-user']
    if (typeof params?.model === 'string' && params.model.trim()) {
      args.push('--model=' + params.model.trim())
    }
    args.push('--', conversationId, prompt)
    await runAgentApi(args)
    return { sent: true }
  }
  if (method === 'conversation_status') {
    const conversationId = typeof params?.conversationId === 'string' ? params.conversationId.trim() : ''
    const runState = await queryConversationRunState(conversationId)
    return { runState }
  }
  throw new Error('Unsupported bridge method: ' + String(method))
}

let inFlight = 0
let shuttingDown = false
let ownSocketIno = null

function finishExitIfIdle() {
  if (!shuttingDown || inFlight > 0) return
  process.exit(0)
}

const server = createServer((socket) => {
  socket.setEncoding('utf8')
  let buf = ''
  socket.on('data', (chunk) => {
    buf += chunk
    let idx = buf.indexOf('\\n')
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      idx = buf.indexOf('\\n')
      if (!line) continue
      let req
      try {
        req = JSON.parse(line)
      } catch {
        socket.write(JSON.stringify({ id: null, ok: false, error: 'Invalid JSON request' }) + '\\n')
        continue
      }
      const id = req?.id ?? null
      inFlight += 1
      Promise.resolve()
        .then(() => handleRpc(req?.method, req?.params))
        .then((result) => {
          if (!socket.destroyed) socket.write(JSON.stringify({ id, ok: true, result }) + '\\n')
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err)
          if (!socket.destroyed) socket.write(JSON.stringify({ id, ok: false, error: message }) + '\\n')
        })
        .finally(() => {
          inFlight -= 1
          finishExitIfIdle()
        })
    }
  })
  socket.on('error', () => {})
})

server.listen(socketPath, () => {
  if (!isNamedPipe && process.platform !== 'win32') {
    try {
      chmodSync(socketPath, 0o600)
    } catch {
      // Ignore chmod error
    }
  }
  if (!isNamedPipe) {
    try {
      ownSocketIno = statSync(socketPath).ino
    } catch {
      ownSocketIno = null
    }
  }
})

const cleanup = () => {
  if (shuttingDown) return
  shuttingDown = true
  try {
    server.close()
  } catch {}
  if (!isNamedPipe) {
    try {
      if (existsSync(socketPath) && (ownSocketIno === null || statSync(socketPath).ino === ownSocketIno)) {
        rmSync(socketPath, { force: true })
      }
    } catch {}
  }
  if (inFlight <= 0) {
    process.exit(0)
    return
  }
  const forceExit = setTimeout(() => process.exit(0), 10_000)
  forceExit.unref?.()
}
process.on('SIGTERM', cleanup)
process.on('SIGINT', cleanup)
`

const MAX_UNIX_SOCKET_BYTES = 96

function isWindowsNamedPipePath(socketPath: string): boolean {
  return socketPath.startsWith('\\\\.\\pipe\\')
}

function resolveBridgeSocketPath(params: {
  explicitDir?: string
  homeDir: string
  sockHash: string
  platform?: NodeJS.Platform
}): string {
  const platform = params.platform ?? process.platform
  if (platform === 'win32') {
    // Windows net.Server cannot bind filesystem Unix domain socket paths (EACCES);
    // always use a Windows Named Pipe, incorporating explicitDir when provided for isolation.
    const pipeHash = params.explicitDir
      ? createHash('sha256')
          .update(`${params.explicitDir}\0${params.sockHash}`)
          .digest('hex')
          .slice(0, 12)
      : params.sockHash
    return `\\\\.\\pipe\\calcode-ab-${pipeHash}`
  }
  const fileName = `cc-${params.sockHash}.sock`
  if (params.explicitDir) {
    return join(params.explicitDir, fileName)
  }
  const primary = join(params.homeDir, '.calcode', 'ab', fileName)
  if (Buffer.byteLength(primary, 'utf8') <= MAX_UNIX_SOCKET_BYTES) {
    return primary
  }
  const perUserTmp = join(tmpdir(), 'cc-ab', fileName)
  if (Buffer.byteLength(perUserTmp, 'utf8') <= MAX_UNIX_SOCKET_BYTES) {
    return perUserTmp
  }
  const uidTag = typeof process.getuid === 'function' ? String(process.getuid()) : 'u'
  return join('/tmp', `cc-ab-${uidTag}`, fileName)
}

export function resolveAntigravitySidecarSpec(
  opts: ResolveAntigravitySidecarOptions = {}
): AntigravitySidecarSpec {
  const rawHome = opts.homeDir ?? homedir()
  const home = safeRealpath(rawHome)
  const sidecarsBaseDir = opts.sidecarsBaseDir ?? join(rawHome, '.gemini', 'config', 'sidecars')

  const platform = opts.platform ?? process.platform
  const normalizedHome = normalizePathForCompare(home, platform)
  const cleanCwd = opts.cwd?.trim() ? safeRealpath(opts.cwd.trim()) : null
  const mainRepoRaw = cleanCwd ? resolveGitWorktreeMainRepo(cleanCwd) : null
  const mainRepoDir = mainRepoRaw ? safeRealpath(mainRepoRaw) : cleanCwd
  const hasDedicatedProject = Boolean(
    mainRepoDir && normalizePathForCompare(mainRepoDir, platform) !== normalizedHome
  )

  const sidecarId = hasDedicatedProject
    ? `calcode-${slugifyProjectDir(mainRepoDir!)}-${createHash('sha256')
        .update(mainRepoDir!)
        .digest('hex')
        .slice(0, 8)}`
    : 'calcode-default'
  const projectLabel =
    opts.projectName?.trim() || (hasDedicatedProject ? basename(mainRepoDir!) : 'Default')
  const displayName = `CalCode · ${projectLabel}`
  const sidecarDir = join(sidecarsBaseDir, sidecarId)
  const sockHash = createHash('sha256').update(sidecarDir).digest('hex').slice(0, 12)
  const socketPath = resolveBridgeSocketPath({
    explicitDir: opts.bridgeSocketDir,
    homeDir: rawHome,
    sockHash,
    platform
  })

  const calcodeWorktreesDir = safeRealpath(join(opts.homeDir ?? homedir(), '.calcode', 'worktrees'))
  const calcodeSharedDir = safeRealpath(join(opts.homeDir ?? homedir(), '.calcode', 'shared'))
  const uriSet = new Set<string>()
  const addDirUri = (dir: string | null | undefined) => {
    const trimmed = dir?.trim()
    if (!trimmed) return
    const normalized = safeRealpath(trimmed)
    uriSet.add(pathToFileURL(normalized).href)
  }

  if (hasDedicatedProject) addDirUri(mainRepoDir)
  // Avoid appending per-worktree subdirectories already authorized under ~/.calcode/worktrees
  // or mainRepoDir, which would rewrite sidecar.json and restart the live bridge on every task.
  const cwdAlreadyCovered = Boolean(
    cleanCwd &&
      ((hasDedicatedProject && mainRepoDir && isWithinDir(mainRepoDir, cleanCwd)) ||
        isWithinDir(calcodeWorktreesDir, cleanCwd) ||
        isWithinDir(calcodeSharedDir, cleanCwd))
  )
  if (cleanCwd && normalizePathForCompare(cleanCwd, platform) !== normalizedHome && !cwdAlreadyCovered) {
    addDirUri(cleanCwd)
  }
  addDirUri(calcodeWorktreesDir)
  addDirUri(calcodeSharedDir)
  for (const extra of opts.extraWritableDirs ?? []) {
    addDirUri(extra)
  }
  const workspaceUris = [...uriSet]

  const description = hasDedicatedProject
    ? `CalCode scheduled session bridge for AGY Client (${mainRepoDir}).`
    : 'CalCode scheduled session bridge for AGY Client.'

  return {
    sidecarId,
    displayName,
    sidecarDir,
    socketPath,
    workspaceUris,
    sidecarConfig: {
      display_name: displayName,
      description,
      command: platform === 'win32' ? 'cmd.exe' : '/bin/sh',
      args: platform === 'win32' ? ['/d', '/c', 'run-bridge.cmd'] : ['run-bridge.sh'],
      restart_policy: 'always',
      agent_permissions: {
        workspace_uris: workspaceUris,
        access_grants: [...DEFAULT_SCOPED_ACCESS_GRANTS]
      }
    }
  }
}

export function ensureAntigravityClientSidecar(
  opts: ResolveAntigravitySidecarOptions = {}
): AntigravitySidecarSpec {
  const homeRoot = opts.homeDir ?? homedir()
  mkdirSync(join(homeRoot, '.calcode', 'worktrees'), { recursive: true })
  mkdirSync(join(homeRoot, '.calcode', 'shared'), { recursive: true })

  const platform = opts.platform ?? process.platform
  const spec = resolveAntigravitySidecarSpec(opts)
  mkdirSync(spec.sidecarDir, { recursive: true })
  if (!isWindowsNamedPipePath(spec.socketPath)) {
    const socketDir = dirname(spec.socketPath)
    mkdirSync(socketDir, { recursive: true, mode: 0o700 })
    try {
      const st = lstatSync(socketDir)
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlinked bridge socket directory: ${socketDir}`)
      }
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw new Error(`Refusing bridge socket directory owned by uid ${st.uid}: ${socketDir}`)
      }
      if (platform !== 'win32') {
        chmodSync(socketDir, 0o700)
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Refusing ')) throw err
    }
  }

  // Preserve previously authorized workspace_uris on updates so multi-worktree runs never shrink scope.
  const sidecarJsonPath = join(spec.sidecarDir, 'sidecar.json')
  if (existsSync(sidecarJsonPath)) {
    try {
      const existing = JSON.parse(readFileSync(sidecarJsonPath, 'utf8')) as {
        agent_permissions?: { workspace_uris?: unknown }
      }
      const prevUris = existing?.agent_permissions?.workspace_uris
      if (Array.isArray(prevUris)) {
        const merged = new Set<string>()
        for (const u of prevUris) {
          if (typeof u === 'string' && u.startsWith('file://')) merged.add(u)
        }
        for (const u of spec.workspaceUris) merged.add(u)
        spec.workspaceUris = [...merged]
        spec.sidecarConfig.agent_permissions.workspace_uris = spec.workspaceUris
      }
    } catch {
      // Overwrite malformed sidecar.json cleanly
    }
  }

  const updatedJson = writeIfChanged(sidecarJsonPath, `${JSON.stringify(spec.sidecarConfig, null, 2)}\n`)
  const updatedScript =
    platform === 'win32'
      ? writeIfChanged(
          join(spec.sidecarDir, 'run-bridge.cmd'),
          buildBridgeRunnerCmdScript({
            sidecarId: spec.sidecarId,
            socketPath: spec.socketPath,
            nodeExecPath: opts.nodeExecPath ?? process.execPath
          })
        )
      : writeIfChanged(
          join(spec.sidecarDir, 'run-bridge.sh'),
          buildBridgeRunnerShellScript({
            sidecarId: spec.sidecarId,
            socketPath: spec.socketPath,
            nodeExecPath: opts.nodeExecPath ?? process.execPath
          }),
          0o755
        )
  const updatedBridge = writeIfChanged(join(spec.sidecarDir, 'bridge.mjs'), BRIDGE_MJS_SOURCE)
  spec.filesUpdated = updatedJson || updatedScript || updatedBridge
  return spec
}

export function provisionProjectAntigravitySidecars(
  projects: ReadonlyArray<{ name: string; rootPath: string }>,
  opts: Omit<ResolveAntigravitySidecarOptions, 'cwd' | 'projectName'> = {}
): void {
  try {
    ensureAntigravityClientSidecar(opts)
  } catch {
    // Best-effort pre-provisioning
  }
  for (const proj of projects) {
    if (!proj.rootPath?.trim()) continue
    try {
      ensureAntigravityClientSidecar({
        ...opts,
        cwd: proj.rootPath,
        projectName: proj.name
      })
    } catch {
      // Ignore individual project folder errors
    }
  }
}

export function callAntigravitySidecarRpc<T = Record<string, unknown>>(
  socketPath: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 25_000
): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    if (!isWindowsNamedPipePath(socketPath) && !existsSync(socketPath)) {
      rejectPromise(new Error(`Bridge socket not found: ${socketPath}`))
      return
    }
    const reqId = randomUUID()
    let settled = false
    let buf = ''
    const socket = connect(socketPath)
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        socket.destroy()
      } catch {
        // Ignore
      }
      fn()
    }
    const timer = setTimeout(() => {
      finish(() => rejectPromise(new Error(`AGY Client bridge RPC "${method}" timed out`)))
    }, timeoutMs)
    timer.unref?.()

    socket.setEncoding('utf8')
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ id: reqId, method, params })}\n`)
    })
    socket.on('data', (chunk: string) => {
      buf += chunk
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        idx = buf.indexOf('\n')
        if (!line) continue
        try {
          const msg = JSON.parse(line) as {
            id?: string
            ok?: boolean
            result?: T
            error?: string
          }
          if (msg.id && msg.id !== reqId) continue
          if (msg.ok) {
            finish(() => resolvePromise((msg.result ?? ({} as T)) as T))
          } else {
            finish(() => rejectPromise(new Error(msg.error || `AGY Client bridge "${method}" failed`)))
          }
          return
        } catch {
          // Ignore malformed line
        }
      }
    })
    socket.on('error', (err) => {
      finish(() => rejectPromise(err))
    })
    socket.on('close', () => {
      finish(() => rejectPromise(new Error(`AGY Client bridge closed before replying to "${method}"`)))
    })
  })
}

export async function getAntigravitySidecarPid(
  socketPath: string,
  timeoutMs = 1_200
): Promise<number | null> {
  try {
    const res = await callAntigravitySidecarRpc<{ pid?: number }>(socketPath, 'ping', {}, timeoutMs)
    return typeof res?.pid === 'number' && res.pid > 0 ? res.pid : null
  } catch {
    return null
  }
}

export async function pingAntigravitySidecar(
  socketPath: string,
  timeoutMs = 1_200
): Promise<boolean> {
  return (await getAntigravitySidecarPid(socketPath, timeoutMs)) !== null
}

export function resolveAgyClientRunnerScriptPath(opts?: {
  moduleDir?: string
  cwd?: string
}): string {
  const baseDir = opts?.moduleDir ?? __dirname
  const cwd = opts?.cwd ?? process.cwd()
  const builtSibling = join(baseDir, 'agy-client-runner.js')
  if (existsSync(builtSibling)) return builtSibling
  // Rollup splits shared modules into out/main/chunks/*.js while entry scripts live in out/main/.
  const builtParent = resolve(baseDir, '../agy-client-runner.js')
  if (existsSync(builtParent)) return builtParent
  const builtOut = resolve(cwd, 'out/main/agy-client-runner.js')
  if (existsSync(builtOut)) return builtOut
  const sourceEntry = resolve(baseDir, '../agy-client-runner-entry.ts')
  if (existsSync(sourceEntry)) return sourceEntry
  return builtSibling
}

export function buildAgyClientRunnerInvocation(
  runnerArgs: readonly string[],
  customScriptPath?: string
): {
  executable: string
  args: string[]
  env: NodeJS.ProcessEnv
} {
  const scriptPath = customScriptPath ?? resolveAgyClientRunnerScriptPath()
  const prefixArgs = scriptPath.endsWith('.ts') ? ['--experimental-strip-types', scriptPath] : [scriptPath]
  return {
    executable: process.execPath,
    args: [...prefixArgs, ...runnerArgs],
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1'
    }
  }
}

function defaultWakeAntigravityApp(background: boolean): Promise<void> {
  if (process.platform === 'win32') {
    const exe = findDesktopAppExecutable('antigravity', undefined, { platform: 'win32' })
    if (!exe) return Promise.resolve()
    try {
      const child = spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: background })
      child.unref()
    } catch {
      // Best-effort wake on Windows
    }
    return Promise.resolve()
  }
  if (process.platform !== 'darwin') return Promise.resolve()
  const args = background ? ['-g', '-a', 'Antigravity'] : ['-a', 'Antigravity']
  return new Promise((resolvePromise) => {
    execFile('open', args, { timeout: 4_000 }, () => resolvePromise())
  })
}

function extractTranscriptContentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((item) => extractTranscriptContentText(item))
      .filter(Boolean)
      .join('\n')
  }
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    if (typeof rec.text === 'string') return rec.text
    if (typeof rec.content === 'string') return rec.content
  }
  return ''
}

function readTranscriptLines(transcriptPath: string): string[] {
  if (!existsSync(transcriptPath)) return []
  try {
    const raw = readFileSync(transcriptPath, 'utf8')
    const lines = raw.split(/\r?\n/)
    // Ignore trailing empty line or incomplete trailing JSON line mid-write
    const valid: string[] = []
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        JSON.parse(trimmed)
        valid.push(trimmed)
      } catch {
        break
      }
    }
    return valid
  } catch {
    return []
  }
}

const WORKER_REPORT_STATUSES = new Set(['ready', 'in_review', 'waiting_human', 'blocked', 'failed'])
const WORKER_REPORT_BLOCK_RE = /<calcode_worker_report>\s*([\s\S]*?)\s*<\/calcode_worker_report>/gi

function hasValidWorkerReport(text: string): boolean {
  if (!text.includes('<calcode_worker_report>')) return false
  for (const match of text.matchAll(WORKER_REPORT_BLOCK_RE)) {
    const raw = match[1]?.trim()
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed?.status === 'string' && WORKER_REPORT_STATUSES.has(parsed.status)) {
        return true
      }
    } catch {
      // Ignore malformed JSON blocks or prose examples
    }
  }
  return false
}

function getConversationDbActivityMs(antigravityAppDataDir: string, conversationId: string): number {
  let latest = 0
  for (const suffix of ['.db', '.db-wal']) {
    const p = join(antigravityAppDataDir, 'conversations', `${conversationId}${suffix}`)
    if (!existsSync(p)) continue
    try {
      const st = statSync(p)
      if (suffix === '.db-wal' && st.size === 0) continue
      if (st.mtimeMs > latest) latest = st.mtimeMs
    } catch {
      // Ignore transient stat error
    }
  }
  return latest
}

function getBackgroundTasksActivityMs(
  antigravityAppDataDir: string,
  conversationId: string,
  activeTaskIds: ReadonlySet<string>
): number {
  let latest = 0
  const prefix = `${conversationId}/`
  const tasksDir = join(antigravityAppDataDir, 'brain', conversationId, '.system_generated', 'tasks')
  for (const taskId of activeTaskIds) {
    if (!taskId.startsWith(prefix)) continue
    const taskName = taskId.slice(prefix.length)
    if (!/^[A-Za-z0-9._-]+$/.test(taskName)) continue
    const logPath = join(tasksDir, `${taskName}.log`)
    if (!existsSync(logPath)) continue
    try {
      const st = statSync(logPath)
      if (st.mtimeMs > latest) latest = st.mtimeMs
    } catch {
      // Ignore transient stat error
    }
  }
  return latest
}

export interface RunAntigravityClientSessionOptions {
  purpose: 'launch' | 'resume'
  conversationId?: string
  title?: string
  prompt: string
  cwd?: string | null
  projectName?: string | null
  model?: string | null
  effort?: AgentEffortLevel | null
  extraWritableDirs?: readonly string[]
  homeDir?: string
  sidecarsBaseDir?: string
  bridgeSocketDir?: string
  antigravityAppDataDir?: string
  waitReadyTimeoutMs?: number
  pollReadyIntervalMs?: number
  pollTurnIntervalMs?: number
  heartbeatIntervalMs?: number
  fallbackSettleMs?: number
  finalDrainDelayMs?: number
  maxBackgroundIdleWaitMs?: number
  signal?: AbortSignal
  wakeDesktopApp?: (background: boolean) => Promise<void>
  onStdoutLine: (jsonLine: string) => void
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolvePromise) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolvePromise()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    // Keep the timer ref'd: in standalone agy-client-runner.js, stdin has already ended,
    // so an unref'd sleep timer would let Node exit 0 silently mid-poll.
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export async function runAntigravityClientSession(
  opts: RunAntigravityClientSessionOptions
): Promise<{ ok: boolean; conversationId?: string; error?: string }> {
  const homeRoot = opts.homeDir ?? homedir()
  const appDataDir = opts.antigravityAppDataDir ?? join(homeRoot, '.gemini', 'antigravity')
  const wakeApp = opts.wakeDesktopApp ?? defaultWakeAntigravityApp
  const sidecarOpts: ResolveAntigravitySidecarOptions = {
    cwd: opts.cwd,
    projectName: opts.projectName,
    extraWritableDirs: opts.extraWritableDirs,
    homeDir: homeRoot,
    sidecarsBaseDir: opts.sidecarsBaseDir,
    bridgeSocketDir: opts.bridgeSocketDir
  }
  const preview = resolveAntigravitySidecarSpec(sidecarOpts)
  const beforePid = await getAntigravitySidecarPid(preview.socketPath, 500)
  const spec = ensureAntigravityClientSidecar(sidecarOpts)

  // Updating sidecar.json / bridge.mjs causes Antigravity to restart a live sidecar.
  // Wait briefly for the new bridge PID so new_conversation does not hit the dying process.
  if (spec.filesUpdated && beforePid !== null && !opts.signal?.aborted) {
    const settleDeadline = Date.now() + 2_500
    while (!opts.signal?.aborted && Date.now() < settleDeadline) {
      await sleep(120, opts.signal)
      const nextPid = await getAntigravitySidecarPid(spec.socketPath, 400)
      if (nextPid !== null && nextPid !== beforePid) break
    }
  }

  let ready = await pingAntigravitySidecar(spec.socketPath)
  if (!ready) {
    await wakeApp(true)
    const waitReadyTimeoutMs = opts.waitReadyTimeoutMs ?? 12_000
    const pollReadyIntervalMs = opts.pollReadyIntervalMs ?? 500
    const deadline = Date.now() + waitReadyTimeoutMs
    while (!ready && !opts.signal?.aborted && Date.now() < deadline) {
      await sleep(pollReadyIntervalMs, opts.signal)
      ready = await pingAntigravitySidecar(spec.socketPath)
    }
  }

  if (opts.signal?.aborted) {
    return { ok: false, error: 'Cancelled' }
  }

  if (!ready) {
    await wakeApp(false)
    const errMsg = t(
      '已在 AGY Client 生成「{0}」官方自动化桥接，请先在 AGY Client 左侧「Automations」中点击一次 Enable 授权目录后再重试',
      spec.displayName
    )
    opts.onStdoutLine(
      JSON.stringify({
        event: 'result',
        result: { conversation_id: opts.conversationId ?? '', status: 'ERROR', error: errMsg }
      })
    )
    return { ok: false, error: errMsg }
  }

  const cleanModel = (opts.model ?? '').trim()
  const cleanEffort = opts.effort && opts.effort !== 'default' ? opts.effort : null
  const resolvedAgy = resolveAgyModelAndEffort(cleanModel, cleanEffort)
  const isTierOrOrchestrator =
    !resolvedAgy.model ||
    /^(flash_lite|flash|pro)$/i.test(resolvedAgy.model) ||
    /\borchestrator\b/i.test(resolvedAgy.model)
  const effectiveModel = resolvedAgy.model
    ? resolvedAgy.effort && !isTierOrOrchestrator
      ? `${resolvedAgy.model}-${resolvedAgy.effort}`
      : resolvedAgy.model
    : ''

  const normalizedHome = normalizePathForCompare(safeRealpath(homeRoot))
  const cleanCwd = opts.cwd?.trim() ? safeRealpath(opts.cwd.trim()) : null
  const effectivePrompt =
    opts.purpose === 'launch' && cleanCwd && normalizePathForCompare(cleanCwd) !== normalizedHome
      ? `${t('【当前任务工作目录】{0}（请直接在该目录内读取、修改文件和执行命令）', cleanCwd)}\n\n${opts.prompt}`
      : opts.prompt

  let conversationId = opts.conversationId?.trim() || ''
  let baselineLineCount = 0

  const isPreConnectBridgeError = (err: unknown): boolean => {
    const msg = err instanceof Error ? err.message : String(err)
    return /Bridge socket not found|ECONNREFUSED|ENOENT/i.test(msg)
  }

  try {
    if (opts.purpose === 'launch') {
      const rpcParams = {
        ...(opts.title?.trim() ? { title: opts.title.trim() } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        prompt: effectivePrompt
      }
      let created: { conversationId: string }
      try {
        created = await callAntigravitySidecarRpc<{ conversationId: string }>(
          spec.socketPath,
          'new_conversation',
          rpcParams
        )
      } catch (firstErr) {
        if (!isPreConnectBridgeError(firstErr) || opts.signal?.aborted) throw firstErr
        const retryDeadline = Date.now() + 5_000
        let recovered = false
        while (!recovered && !opts.signal?.aborted && Date.now() < retryDeadline) {
          await sleep(200, opts.signal)
          recovered = await pingAntigravitySidecar(spec.socketPath, 500)
        }
        if (!recovered) throw firstErr
        created = await callAntigravitySidecarRpc<{ conversationId: string }>(
          spec.socketPath,
          'new_conversation',
          rpcParams
        )
      }
      conversationId = created.conversationId
    } else {
      if (!conversationId) {
        throw new Error('Missing conversationId for AGY Client resume')
      }
      const transcriptPath = join(
        appDataDir,
        'brain',
        conversationId,
        '.system_generated',
        'logs',
        'transcript.jsonl'
      )
      baselineLineCount = readTranscriptLines(transcriptPath).length
      await callAntigravitySidecarRpc(spec.socketPath, 'send_message', {
        conversationId,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        prompt: effectivePrompt
      })
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err)
    opts.onStdoutLine(
      JSON.stringify({
        event: 'result',
        result: { conversation_id: conversationId, status: 'ERROR', error: errMsg }
      })
    )
    return { ok: false, error: errMsg }
  }

  opts.onStdoutLine(JSON.stringify({ event: 'init', conversation_id: conversationId }))

  const transcriptPath = join(
    appDataDir,
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  )

  const pollTurnIntervalMs = opts.pollTurnIntervalMs ?? 800
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? 30_000
  const fallbackSettleMs = opts.fallbackSettleMs ?? 1_200
  const finalDrainDelayMs = opts.finalDrainDelayMs ?? 250
  const maxBackgroundIdleWaitMs = opts.maxBackgroundIdleWaitMs ?? 10 * 60_000
  const startedAt = Date.now()
  let lastStdoutAt = startedAt
  const emitStdout = (line: string) => {
    lastStdoutAt = Date.now()
    opts.onStdoutLine(line)
  }
  const maybeEmitHeartbeat = (runState: string | null) => {
    if (heartbeatIntervalMs <= 0) return
    const now = Date.now()
    if (now - lastStdoutAt < heartbeatIntervalMs) return
    emitStdout(
      JSON.stringify({
        event: 'heartbeat',
        conversation_id: conversationId,
        run_state: runState ?? 'ACTIVE'
      })
    )
  }
  let processedLines = baselineLineCount
  const emittedStepKeys = new Set<string>()
  const responseParts: string[] = []
  const activeBackgroundTasks = new Set<string>()
  let sawWorkerReport = false
  let awaitingPostSystemReply = false
  let systemWakeAt = 0
  let latestErrorText = ''
  let sawUserInput = false
  let sawRunning = false
  let sawFinalModelReplyAt = 0
  let lastTranscriptAdvanceAt = startedAt
  let lastBackgroundActivityAt = startedAt

  const drainTranscript = () => {
    const lines = readTranscriptLines(transcriptPath)
    if (lines.length <= processedLines) return
    lastTranscriptAdvanceAt = Date.now()
    lastBackgroundActivityAt = Math.max(lastBackgroundActivityAt, lastTranscriptAdvanceAt)
    for (let i = processedLines; i < lines.length; i += 1) {
      let entry: Record<string, unknown>
      try {
        entry = JSON.parse(lines[i]) as Record<string, unknown>
      } catch {
        continue
      }
      const source = typeof entry.source === 'string' ? entry.source : ''
      const type = typeof entry.type === 'string' ? entry.type : ''
      const status = typeof entry.status === 'string' ? entry.status : ''
      if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
        sawUserInput = true
        sawFinalModelReplyAt = 0
        latestErrorText = ''
        activeBackgroundTasks.clear()
        sawWorkerReport = false
        awaitingPostSystemReply = false
        continue
      }
      if (type === 'ERROR_MESSAGE') {
        const rawErr = typeof entry.error === 'string' ? entry.error.trim() : ''
        // Ignore transient `(attempt N)` retry errors that Antigravity automatically retries.
        if (rawErr && !/\(attempt\s+\d+\)/i.test(rawErr)) {
          latestErrorText = rawErr
          awaitingPostSystemReply = false
        }
        continue
      }
      if (source === 'SYSTEM' && type === 'SYSTEM_MESSAGE') {
        const sysText = extractTranscriptContentText(entry.content)
        let resolvedAny = false
        for (const match of sysText.matchAll(/\bsender=([^\s\]]+)/g)) {
          if (match[1] && activeBackgroundTasks.delete(match[1])) resolvedAny = true
        }
        for (const match of sysText.matchAll(/Task id "([^"]+)" finished/g)) {
          if (match[1] && activeBackgroundTasks.delete(match[1])) resolvedAny = true
        }
        if (resolvedAny) {
          awaitingPostSystemReply = true
          systemWakeAt = Date.now()
          sawFinalModelReplyAt = 0
        }
        continue
      }
      if (source === 'MODEL' && type === 'PLANNER_RESPONSE' && status === 'DONE') {
        latestErrorText = ''
        awaitingPostSystemReply = false
        const text = extractTranscriptContentText(entry.content).trim()
        const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : []
        if (toolCalls.length === 0 && hasValidWorkerReport(text)) {
          sawWorkerReport = true
        }
        const stepKey = `${i}:${String(entry.step_index ?? i)}`
        if (text && !emittedStepKeys.has(stepKey)) {
          emittedStepKeys.add(stepKey)
          const delta = responseParts.length > 0 ? `\n\n${text}` : text
          responseParts.push(text)
          emitStdout(
            JSON.stringify({
              event: 'step_update',
              step_update: {
                conversation_id: conversationId,
                step_type: 'agent_response',
                state: 'DONE',
                text_delta: delta
              }
            })
          )
        }
        const isAskQuestionOnly =
          toolCalls.length > 0 &&
          toolCalls.every((tc) => {
            const name =
              tc && typeof tc === 'object' && typeof (tc as Record<string, unknown>).name === 'string'
                ? String((tc as Record<string, unknown>).name)
                : ''
            return name === 'ask_question'
          })
        if (toolCalls.length === 0 || isAskQuestionOnly) {
          sawFinalModelReplyAt = Date.now()
        } else {
          sawFinalModelReplyAt = 0
        }
      } else if (source === 'MODEL') {
        if (type === 'GENERIC') {
          const genericText = extractTranscriptContentText(entry.content)
          if (status === 'RUNNING') {
            const bgMatch = /Tool is running as a background task with task id:\s*([^\s\n]+)/i.exec(genericText)
            const taskId = bgMatch?.[1]
            if (taskId && taskId.startsWith(`${conversationId}/`)) {
              activeBackgroundTasks.add(taskId)
            }
          }
          for (const match of genericText.matchAll(
            /Task(?:\s+id)?\s+"?([^\s"]+)"?\s+(?:killed|stopped|cancelled|terminated|finished)/gi
          )) {
            if (match[1]) activeBackgroundTasks.delete(match[1])
          }
        }
        sawFinalModelReplyAt = 0
      }
    }
    processedLines = lines.length
  }

  const isWaitingForBackgroundWork = () => {
    if (sawWorkerReport) return false
    const now = Date.now()
    if (activeBackgroundTasks.size > 0) {
      const dbMtime = getConversationDbActivityMs(appDataDir, conversationId)
      const taskLogMtime = getBackgroundTasksActivityMs(appDataDir, conversationId, activeBackgroundTasks)
      lastBackgroundActivityAt = Math.max(lastBackgroundActivityAt, lastTranscriptAdvanceAt, dbMtime, taskLogMtime)
      if (maxBackgroundIdleWaitMs > 0 && now - lastBackgroundActivityAt >= maxBackgroundIdleWaitMs) {
        return false
      }
      return true
    }
    if (awaitingPostSystemReply && now - systemWakeAt < 10_000) return true
    return false
  }

  while (!opts.signal?.aborted) {
    await sleep(pollTurnIntervalMs, opts.signal)
    if (opts.signal?.aborted) break

    drainTranscript()

    let runState: string | null = null
    try {
      const st = await callAntigravitySidecarRpc<{ runState?: string | null }>(
        spec.socketPath,
        'conversation_status',
        { conversationId },
        2_500
      )
      runState = typeof st?.runState === 'string' ? st.runState : null
    } catch {
      runState = null
    }

    if (runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING') {
      sawRunning = true
      lastBackgroundActivityAt = Date.now()
      maybeEmitHeartbeat(runState)
      continue
    }

    if (runState === 'RUN_STATE_IDLE') {
      if (isWaitingForBackgroundWork()) {
        maybeEmitHeartbeat('WAITING_BACKGROUND_TASK')
        continue
      }
      const elapsed = Date.now() - startedAt
      if (sawRunning || sawUserInput || responseParts.length > 0 || latestErrorText || elapsed >= 2_500) {
        await sleep(finalDrainDelayMs, opts.signal)
        drainTranscript()
        if (isWaitingForBackgroundWork()) {
          maybeEmitHeartbeat('WAITING_BACKGROUND_TASK')
          continue
        }
        break
      }
      continue
    }

    // Fallback when Language Server runState is unavailable: wait for terminal model reply or error + quiet window.
    if (isWaitingForBackgroundWork()) {
      maybeEmitHeartbeat('WAITING_BACKGROUND_TASK')
      continue
    }
    const now = Date.now()
    const dbMtime = getConversationDbActivityMs(appDataDir, conversationId)
    const lastActivity = Math.max(lastTranscriptAdvanceAt, dbMtime)
    if (lastActivity > lastStdoutAt) {
      maybeEmitHeartbeat('ACTIVE')
    }
    if (sawFinalModelReplyAt > 0 && now - lastActivity >= fallbackSettleMs) {
      drainTranscript()
      if (isWaitingForBackgroundWork()) continue
      break
    }
    if (latestErrorText && responseParts.length === 0 && now - lastActivity >= fallbackSettleMs) {
      break
    }
  }

  if (opts.signal?.aborted) {
    return { ok: false, conversationId, error: 'Cancelled' }
  }

  if (latestErrorText && responseParts.length === 0) {
    opts.onStdoutLine(
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: conversationId,
          status: 'ERROR',
          error: latestErrorText
        }
      })
    )
    return { ok: false, conversationId, error: latestErrorText }
  }

  opts.onStdoutLine(
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: conversationId,
        status: 'SUCCESS',
        response: responseParts.join('\n\n')
      }
    })
  )
  return { ok: true, conversationId }
}
