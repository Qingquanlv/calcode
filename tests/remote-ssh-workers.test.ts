import { execFileSync, spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolType } from '../src/shared/agents'
import {
  calendarAutomationForSave,
  canReuseCalendarWorktree
} from '../src/shared/calendar-events'
import {
  encodeRemoteSessionId,
  isRemoteSessionId,
  parseRemoteSessionId,
  unwrapNativeSessionId
} from '../src/shared/remote-worker-session'
import type {
  GanttRow,
  ProjectRecord,
  RemoteWorkerSummary,
  SessionIndexItem,
  SessionRuntimeState
} from '../src/shared/types'
import type { AgentAdapter } from '../src/main/adapters/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { SessionChatService } from '../src/main/services/session-chat-service'
import { createLocalKeySafeStorage, SettingsStore } from '../src/main/services/settings-store'
import { parseSshConfigContent } from '../src/main/services/ssh-config-parser'
import {
  buildSshBaseArgs,
  buildWorkerLaunchCommand,
  classifySshFailure,
  SshWorkerManager,
  type SshExecResult
} from '../src/main/services/ssh-worker-service'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { decodeWorkerFrame, encodeWorkerFrame, type WorkerOutboundFrame, type WorkerRequestFrame } from '../src/worker/protocol'

const BUILT_WORKER_PATH = resolve(__dirname, '../out/worker/calcode-worker.mjs')
const BUILT_WORKER_SHA_PATH = resolve(__dirname, '../out/worker/calcode-worker.sha256')
const BUILD_WORKER_SCRIPT = resolve(__dirname, '../scripts/build-worker.mjs')

function createMockSshChild(onRequest?: (req: WorkerRequestFrame, emit: (f: WorkerOutboundFrame) => void) => void) {
  const proc = new EventEmitter() as unknown as ReturnType<typeof spawn>
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  ;(proc as unknown as { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => boolean }).stdin = stdin
  ;(proc as unknown as { stdout: PassThrough }).stdout = stdout
  ;(proc as unknown as { stderr: PassThrough }).stderr = stderr
  let closed = false
  const emit = (frame: WorkerOutboundFrame) => {
    if (!closed) stdout.write(encodeWorkerFrame(frame))
  }
  ;(proc as unknown as { kill: () => boolean }).kill = () => {
    if (!closed) {
      closed = true
      stdout.end()
      stderr.end()
      queueMicrotask(() => proc.emit('close', 0, 'SIGTERM'))
    }
    return true
  }

  let buf = ''
  stdin.setEncoding('utf8')
  stdin.on('data', (chunk: string) => {
    buf += chunk
    let nl = buf.indexOf('\n')
    while (nl >= 0) {
      const line = buf.slice(0, nl)
      buf = buf.slice(nl + 1)
      const frame = decodeWorkerFrame(line)
      if (frame && frame.type === 'req') {
        if (onRequest) {
          onRequest(frame, emit)
        } else if (frame.method === 'ping') {
          emit({ type: 'res', id: frame.id, ok: true, result: { ok: true, serverTime: Date.now(), activeRuns: 0 } })
        }
      }
      nl = buf.indexOf('\n')
    }
  })

  return { proc, emit, stderr, closeWithCode: (code: number) => {
    if (closed) return
    closed = true
    stdout.end()
    stderr.end()
    proc.emit('close', code, null)
  } }
}

describe('Remote SSH Workers', () => {
  let tempDir: string

  beforeAll(() => {
    if (!existsSync(BUILT_WORKER_PATH) || !existsSync(BUILT_WORKER_SHA_PATH)) {
      execFileSync(process.execPath, [BUILD_WORKER_SCRIPT], { stdio: 'ignore' })
    }
  })

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'calcode-ssh-worker-test-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  describe('SSH config parser', () => {
    it('parses concrete hosts, ignores wildcards/Match blocks, and resolves Include files', () => {
      const confDir = join(tempDir, 'conf.d')
      mkdirSync(confDir, { recursive: true })
      writeFileSync(
        join(confDir, 'gpu.conf'),
        [
          'Host gpu-node',
          '  HostName 10.0.0.42',
          '  User trainer',
          '  Port 2222',
          '  IdentityFile ~/.ssh/id_gpu'
        ].join('\n'),
        'utf8'
      )

      const content = [
        '# Global defaults should be skipped',
        'Host *',
        '  ServerAliveInterval 60',
        '',
        'Include conf.d/*.conf',
        '',
        'Host mac-studio build-box *.internal',
        '  HostName 192.168.1.88',
        '  User builder',
        '  Port 2200',
        '',
        'Match host *.corp',
        '  User ignored'
      ].join('\n')

      const hosts = parseSshConfigContent(content, { baseDir: tempDir, homeDir: tempDir })
      expect(hosts.map((h) => h.alias)).toEqual(['gpu-node', 'mac-studio', 'build-box'])
      expect(hosts[0]).toEqual({
        alias: 'gpu-node',
        hostName: '10.0.0.42',
        user: 'trainer',
        port: 2222,
        identityFile: '~/.ssh/id_gpu'
      })
      expect(hosts[1]).toEqual({
        alias: 'mac-studio',
        hostName: '192.168.1.88',
        user: 'builder',
        port: 2200
      })
    })
  })

  describe('Composite remote session IDs', () => {
    it('round-trips remote IDs (including colons) without affecting local IDs', () => {
      const encoded = encodeRemoteSessionId('worker-gpu1', 'ses:abc:123')
      expect(encoded).toBe('rw:worker-gpu1:ses:abc:123')
      expect(isRemoteSessionId(encoded)).toBe(true)
      expect(parseRemoteSessionId(encoded)).toEqual({
        workerId: 'worker-gpu1',
        nativeSessionId: 'ses:abc:123'
      })
      expect(unwrapNativeSessionId(encoded)).toBe('ses:abc:123')

      expect(isRemoteSessionId('local-session-uuid')).toBe(false)
      expect(parseRemoteSessionId('local-session-uuid')).toBeNull()
      expect(unwrapNativeSessionId('local-session-uuid')).toBe('local-session-uuid')
    })
  })

  describe('SQLite schema, legacy projects migration, and worker CRUD', () => {
    it('migrates legacy projects(root_path UNIQUE) to composite (worker_id, root_path) without losing local projects', () => {
      const dbPath = join(tempDir, 'legacy.sqlite')
      const legacyDb = new DatabaseSync(dbPath)
      legacyDb.exec(`
        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          root_path TEXT NOT NULL UNIQUE,
          pre_run_prompt TEXT,
          execution_skill TEXT,
          delivery_mode TEXT NOT NULL DEFAULT 'local_only',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO projects (id, name, root_path, delivery_mode, created_at, updated_at)
        VALUES ('proj-local-1', 'app', '/workspace/app', 'local_only', 1000, 1000);
      `)
      legacyDb.close()

      const cache = new AppCacheDb(dbPath)
      try {
        const initialProjects = cache.listProjects()
        expect(initialProjects).toHaveLength(1)
        expect(initialProjects[0]).toMatchObject({
          id: 'proj-local-1',
          name: 'app',
          rootPath: '/workspace/app',
          workerId: null,
          workerName: null
        })

        const workerA = cache.upsertRemoteWorker({
          name: 'Linux GPU',
          sshHost: 'gpu.local',
          sshUser: 'dev',
          sshPort: 2222,
          note: 'Build machine'
        })
        const workerB = cache.upsertRemoteWorker({
          name: 'Mac Studio',
          sshHost: 'studio.local'
        })

        // Same root_path can now coexist across local host and multiple remote workers!
        const remoteProjA = cache.upsertProjectByPath('/workspace/app', 'app-gpu', workerA.id)
        const remoteProjB = cache.upsertProjectByPath('/workspace/app', 'app-studio', workerB.id)
        expect(remoteProjA.id).not.toBe('proj-local-1')
        expect(remoteProjA.workerId).toBe(workerA.id)
        expect(remoteProjA.workerName).toBe('Linux GPU')
        expect(remoteProjB.workerId).toBe(workerB.id)
        expect(remoteProjB.rootPath).toBe('/workspace/app')

        // Duplicate path on the SAME worker is rejected on update
        const otherOnA = cache.upsertProjectByPath('/workspace/other', 'other', workerA.id)
        expect(() =>
          cache.updateProjectWorkflow(otherOnA.id, { rootPath: '/workspace/app', workerId: workerA.id })
        ).toThrow()

        // Also bind a unique remote path on workerB to verify non-colliding fallback to local
        const uniqueOnB = cache.upsertProjectByPath('/workspace/only-on-b', 'only-b', workerB.id)

        // Deleting a worker handles both colliding paths (cleaned up safely) and unique paths (falls back to local)
        cache.deleteRemoteWorker(workerB.id)
        expect(cache.getProjectById(remoteProjB.id)).toBeNull()
        expect(cache.getProjectById('proj-local-1')?.rootPath).toBe('/workspace/app')
        expect(cache.getProjectById(uniqueOnB.id)?.workerId).toBeNull()
        expect(cache.listRemoteWorkers().map((w) => w.id)).toEqual([workerA.id])
      } finally {
        cache.close()
      }
    })
  })

  describe('Single-file worker end-to-end over stdio', () => {
    it('executes ready handshake, fs.listDir, git inspect/branches/worktree lifecycle on the real built bundle', async () => {
      expect(existsSync(BUILT_WORKER_PATH)).toBe(true)

      // Set up a temporary real Git repo to verify real Git worktree operations inside the built worker
      const repoDir = join(tempDir, 'sample-repo')
      mkdirSync(repoDir, { recursive: true })
      execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
      writeFileSync(join(repoDir, 'README.md'), '# Sample\n', 'utf8')
      execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

      const fakeHome = join(tempDir, 'worker-home')
      mkdirSync(fakeHome, { recursive: true })

      const child = spawn(process.execPath, [BUILT_WORKER_PATH], {
        env: { ...process.env, HOME: fakeHome, CALCODE_WORKER_VERSION: 'test-sha-123' },
        stdio: ['pipe', 'pipe', 'pipe']
      })

      const frames: WorkerOutboundFrame[] = []
      const pending = new Map<string, (frame: WorkerOutboundFrame) => void>()
      let readyResolve!: (frame: WorkerOutboundFrame) => void
      const readyPromise = new Promise<WorkerOutboundFrame>((res) => {
        readyResolve = res
      })

      let buf = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        buf += chunk
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          const line = buf.slice(0, nl)
          buf = buf.slice(nl + 1)
          const parsed = decodeWorkerFrame(line)
          if (parsed && parsed.type !== 'req') {
            frames.push(parsed)
            if (parsed.type === 'ready') readyResolve(parsed)
            if (parsed.type === 'res' && pending.has(parsed.id)) {
              pending.get(parsed.id)!(parsed)
              pending.delete(parsed.id)
            }
          }
          nl = buf.indexOf('\n')
        }
      })

      const call = (method: WorkerRequestFrame['method'], params?: Record<string, unknown>) =>
        new Promise<WorkerOutboundFrame>((res, rej) => {
          const id = `t_${Math.random().toString(36).slice(2, 10)}`
          const timer = setTimeout(() => rej(new Error(`RPC timeout: ${method}`)), 10_000)
          pending.set(id, (frame) => {
            clearTimeout(timer)
            res(frame)
          })
          child.stdin.write(encodeWorkerFrame({ type: 'req', id, method, params }))
        })

      try {
        const ready = await readyPromise
        expect(ready.type).toBe('ready')
        if (ready.type === 'ready') {
          expect(ready.workerVersion).toBe('test-sha-123')
          expect(ready.nodeVersion).toBe(process.version)
        }

        const pingRes = await call('ping')
        expect(pingRes.type === 'res' && pingRes.ok).toBe(true)

        const dirRes = await call('fs.listDir', { dirPath: tempDir })
        expect(dirRes.type === 'res' && dirRes.ok).toBe(true)
        if (dirRes.type === 'res' && dirRes.ok) {
          const list = dirRes.result as { entries: Array<{ name: string; isGitRepo?: boolean }> }
          expect(list.entries.some((e) => e.name === 'sample-repo' && e.isGitRepo)).toBe(true)
        }

        const gitInspect = await call('git.inspect', { rootPath: repoDir, includeRemote: false })
        expect(gitInspect.type === 'res' && gitInspect.ok).toBe(true)
        if (gitInspect.type === 'res' && gitInspect.ok) {
          expect((gitInspect.result as { isGitRepo: boolean }).isGitRepo).toBe(true)
        }

        const branchesRes = await call('git.branches', { rootPath: repoDir })
        expect(branchesRes.type === 'res' && branchesRes.ok).toBe(true)
        if (branchesRes.type === 'res' && branchesRes.ok) {
          const b = branchesRes.result as { defaultBranch: string | null; branches: string[] }
          expect(b.defaultBranch).toBe('main')
          expect(b.branches).toContain('main')
        }

        const wtRes = await call('git.createWorktree', {
          repoPath: repoDir,
          projectName: 'sample-repo',
          taskTitle: 'remote worker test',
          baseBranch: 'main'
        })
        expect(wtRes.type === 'res' && wtRes.ok).toBe(true)
        const wt = (wtRes as { type: 'res'; ok: true; result: { worktreePath: string; branchName: string } }).result
        expect(existsSync(wt.worktreePath)).toBe(true)
        expect(wt.branchName).toMatch(/^calcode\//)

        const summaryRes = await call('git.worktreeSummary', {
          worktreePath: wt.worktreePath,
          baseBranch: 'main'
        })
        expect(summaryRes.type === 'res' && summaryRes.ok).toBe(true)
        if (summaryRes.type === 'res' && summaryRes.ok) {
          const summary = summaryRes.result as { exists: boolean; dirtyFiles: number }
          expect(summary.exists).toBe(true)
          expect(summary.dirtyFiles).toBe(0)
        }

        const rmRes = await call('git.removeWorktree', {
          repoPath: repoDir,
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
          deleteBranch: true
        })
        expect(rmRes.type === 'res' && rmRes.ok).toBe(true)
        expect(existsSync(wt.worktreePath)).toBe(false)
      } finally {
        child.stdin.end()
        child.kill('SIGTERM')
      }
    }, 20_000)
  })

  describe('SshWorkerManager auto-bootstrap, fault isolation, and reconnect recovery', () => {
    it('builds safe SSH args and classifies auth_failed / timeout / offline accurately', () => {
      const args = buildSshBaseArgs({
        sshHost: 'gpu.example.com',
        sshUser: 'alice',
        sshPort: 2222,
        identityFile: '~/.ssh/id_ed25519'
      })
      expect(args).toContain('-T')
      expect(args).toContain('BatchMode=yes')
      expect(args).toContain('-p')
      expect(args).toContain('2222')
      expect(args).toContain('-i')
      expect(args[args.length - 1]).toBe('alice@gpu.example.com')

      // Default port 22 omits `-p` so ~/.ssh/config Port directives are preserved
      const aliasArgs = buildSshBaseArgs({ sshHost: 'my-alias', sshPort: 22 })
      expect(aliasArgs).not.toContain('-p')

      expect(classifySshFailure('Permission denied (publickey).').status).toBe('auth_failed')
      expect(classifySshFailure('Connection timed out', true).status).toBe('timeout')
      expect(classifySshFailure('Connection refused').status).toBe('offline')
    })

    it('auto-deploys on SHA mismatch, skips upload on SHA match, and isolates worker failures', async () => {
      const cache = new AppCacheDb(':memory:')
      const bundleSha = readFileSync(BUILT_WORKER_SHA_PATH, 'utf8').trim()
      const execCalls: Array<{ host: string; hasStdin: boolean }> = []
      const spawnedByHost = new Map<string, ReturnType<typeof createMockSshChild>>()

      const manager = new SshWorkerManager({
        cache,
        workerBundlePath: BUILT_WORKER_PATH,
        heartbeatIntervalMs: 0,
        execSsh: async (args, opts): Promise<SshExecResult> => {
          const host = args[args.length - 2] ?? ''
          execCalls.push({ host, hasStdin: opts.stdin !== undefined })
          if (host === 'auth-fail.local') {
            return { exitCode: 255, stdout: '', stderr: 'Permission denied (publickey).' }
          }
          if (host === 'timeout.local') {
            return { exitCode: null, stdout: '', stderr: '', timedOut: true }
          }
          if (host === 'already-deployed.local') {
            return {
              exitCode: 0,
              stdout: `__CC_NODE__=/usr/bin/node\n__CC_VER__=v22.12.0\n__CC_SHA__=${bundleSha}\n`,
              stderr: ''
            }
          }
          if (opts.stdin !== undefined) {
            expect(opts.stdin.length).toBeGreaterThan(1000)
            return { exitCode: 0, stdout: '', stderr: '' }
          }
          return {
            exitCode: 0,
            stdout: '__CC_NODE__=/usr/local/bin/node\n__CC_VER__=v22.14.0\n__CC_SHA__=\n',
            stderr: ''
          }
        },
        spawnSsh: (args) => {
          const host = args[args.length - 2] ?? ''
          const mock = createMockSshChild((req, emit) => {
            if (req.method === 'sessions.list') {
              emit({
                type: 'res',
                id: req.id,
                ok: true,
                result: {
                  items: [
                    {
                      tool: 'codex',
                      sessionId: 'native-1',
                      title: 'Remote Fix',
                      createdAt: 1000,
                      updatedAt: 2000
                    }
                  ]
                }
              })
            } else if (req.method === 'runs.list') {
              emit({ type: 'res', id: req.id, ok: true, result: { runs: [] } })
            }
          })
          spawnedByHost.set(host, mock)
          queueMicrotask(() => {
            mock.emit({
              type: 'ready',
              protocolVersion: 1,
              workerVersion: bundleSha,
              platform: 'linux',
              hostName: host,
              nodeVersion: 'v22.14.0',
              homeDir: '/srv/dev',
              detectedTools: ['codex', 'claude-code']
            })
          })
          return mock.proc
        }
      })

      try {
        // 1. Fresh host triggers auto-deploy upload
        const freshTest = await manager.testConnection({ name: 'Fresh', sshHost: 'fresh.local' })
        expect(freshTest.ok).toBe(true)
        expect(freshTest.bootstrapped).toBe(true)
        expect(freshTest.detectedTools).toEqual(['codex', 'claude-code'])
        expect(execCalls.filter((c) => c.host === 'fresh.local')).toHaveLength(2)

        // 2. Matching SHA skips upload (only 1 probe call)
        const cachedTest = await manager.testConnection({ name: 'Cached', sshHost: 'already-deployed.local' })
        expect(cachedTest.ok).toBe(true)
        expect(cachedTest.bootstrapped).toBe(false)
        expect(execCalls.filter((c) => c.host === 'already-deployed.local')).toHaveLength(1)

        // 3. Multi-worker isolation: online worker continues working while auth_failed & timeout fail
        const wOnline = cache.upsertRemoteWorker({ name: 'Online Box', sshHost: 'already-deployed.local', enabled: true })
        const wAuth = cache.upsertRemoteWorker({ name: 'Bad Key Box', sshHost: 'auth-fail.local', enabled: true })
        const wTimeout = cache.upsertRemoteWorker({ name: 'Slow Box', sshHost: 'timeout.local', enabled: true })

        await manager.startEnabledWorkers()
        const summaries = new Map(manager.listWorkers().map((w) => [w.id, w]))
        expect(summaries.get(wOnline.id)?.runtime.status).toBe('connected')
        expect(summaries.get(wAuth.id)?.runtime.status).toBe('auth_failed')
        expect(summaries.get(wTimeout.id)?.runtime.status).toBe('timeout')

        const remoteSessions = await manager.listAllRemoteSessions()
        expect(remoteSessions).toHaveLength(1)
        expect(remoteSessions[0].sessionId).toBe(encodeRemoteSessionId(wOnline.id, 'native-1'))
        expect(remoteSessions[0].workerId).toBe(wOnline.id)
      } finally {
        manager.stop()
        cache.close()
      }
    })

    it('falls back to Windows PowerShell probe and Node binary-safe deploy when POSIX sh fails on Windows OpenSSH', async () => {
      const cache = new AppCacheDb(':memory:')
      const bundleSha = readFileSync(BUILT_WORKER_SHA_PATH, 'utf8').trim()
      const executedCmds: string[] = []
      let launchedCmd = ''

      const manager = new SshWorkerManager({
        cache,
        workerBundlePath: BUILT_WORKER_PATH,
        heartbeatIntervalMs: 0,
        execSsh: async (args, opts): Promise<SshExecResult> => {
          const cmd = args[args.length - 1] ?? ''
          executedCmds.push(cmd)
          if (cmd.startsWith('sh -c')) {
            return { exitCode: 1, stdout: '', stderr: "'sh' is not recognized as an internal or external command." }
          }
          if (cmd.startsWith('powershell -NoProfile -NonInteractive -EncodedCommand')) {
            return {
              exitCode: 0,
              stdout: [
                '__CC_OS__=windows',
                '__CC_HOME__=C:\\Users\\DevUser',
                '__CC_SHELL__=cmd',
                '__CC_NODE__=C:\\Tools\\node-v24\\node.exe',
                '__CC_VER__=v24.10.0',
                '__CC_SHA__='
              ].join('\r\n'),
              stderr: ''
            }
          }
          if (opts.stdin !== undefined) {
            expect(cmd).toContain('"C:\\Tools\\node-v24\\node.exe" -e ')
            expect(opts.stdin.length).toBeGreaterThan(1000)
            return { exitCode: 0, stdout: '', stderr: '' }
          }
          return { exitCode: 1, stdout: '', stderr: 'unexpected' }
        },
        spawnSsh: (args) => {
          launchedCmd = args[args.length - 1] ?? ''
          const mock = createMockSshChild()
          queueMicrotask(() => {
            mock.emit({
              type: 'ready',
              protocolVersion: 1,
              workerVersion: bundleSha,
              platform: 'windows',
              hostName: 'WIN-BOX',
              nodeVersion: 'v24.10.0',
              homeDir: 'C:\\Users\\DevUser',
              detectedTools: ['opencode']
            })
          })
          return mock.proc
        }
      })

      try {
        const res = await manager.testConnection({ name: 'Win Worker', sshHost: 'win.local', sshUser: 'dev' })
        expect(res.ok).toBe(true)
        expect(res.platform).toBe('windows')
        expect(res.bootstrapped).toBe(true)
        expect(res.detectedTools).toEqual(['opencode'])
        expect(executedCmds).toHaveLength(3)
        expect(launchedCmd).toBe('"C:\\Tools\\node-v24\\node.exe" "C:\\Users\\DevUser\\.calcode\\worker\\calcode-worker.mjs"')
        expect(
          buildWorkerLaunchCommand({
            remoteOs: 'windows',
            remoteShell: 'powershell',
            remoteNode: 'C:\\Tools\\node-v24\\node.exe',
            remoteHome: 'C:\\Users\\DevUser'
          })
        ).toBe('& "C:\\Tools\\node-v24\\node.exe" "C:\\Users\\DevUser\\.calcode\\worker\\calcode-worker.mjs"')
      } finally {
        manager.stop()
        cache.close()
      }
    })

    it('recovers a detached remote agent run completion after SSH disconnect and reconnect', async () => {
      const cache = new AppCacheDb(':memory:')
      const bundleSha = readFileSync(BUILT_WORKER_SHA_PATH, 'utf8').trim()
      let connectionCount = 0
      let firstMock!: ReturnType<typeof createMockSshChild>

      const manager = new SshWorkerManager({
        cache,
        workerBundlePath: BUILT_WORKER_PATH,
        heartbeatIntervalMs: 0,
        execSsh: async () => ({
          exitCode: 0,
          stdout: `__CC_NODE__=/usr/bin/node\n__CC_VER__=v22.12.0\n__CC_SHA__=${bundleSha}\n`,
          stderr: ''
        }),
        spawnSsh: () => {
          connectionCount += 1
          const currentConn = connectionCount
          const mock = createMockSshChild((req, emit) => {
            if (req.method === 'agent.launch') {
              emit({
                type: 'res',
                id: req.id,
                ok: true,
                result: { runId: String(req.params?.runId), tool: 'codex', sessionId: 'nat-42', pid: 9999 }
              })
            } else if (req.method === 'runs.list') {
              emit({
                type: 'res',
                id: req.id,
                ok: true,
                result: {
                  runs:
                    currentConn >= 2
                      ? [
                          {
                            runId: 'run-reconnect-1',
                            tool: 'codex',
                            sessionId: 'nat-42',
                            cwd: '/workspace/app',
                            pid: 9999,
                            startedAt: 1000,
                            finishedAt: 2000,
                            exitCode: 0,
                            outputTail: 'Done remotely!'
                          }
                        ]
                      : []
                }
              })
            }
          })
          if (currentConn === 1) firstMock = mock
          queueMicrotask(() => {
            mock.emit({
              type: 'ready',
              protocolVersion: 1,
              workerVersion: bundleSha,
              platform: 'linux',
              hostName: 'gpu-1',
              nodeVersion: 'v22.12.0',
              homeDir: '/srv/dev',
              detectedTools: ['codex']
            })
          })
          return mock.proc
        }
      })

      try {
        const worker = cache.upsertRemoteWorker({ name: 'GPU-1', sshHost: 'gpu-1.local', enabled: true })
        await manager.connect(worker.id)

        const launched = await manager.launchAgentSession(worker.id, {
          tool: 'codex',
          title: 'Build feature',
          prompt: 'Implement X',
          cwd: '/workspace/app',
          runId: 'run-reconnect-1'
        })
        expect(launched.sessionId).toBe(encodeRemoteSessionId(worker.id, 'nat-42'))

        // Simulate abrupt SSH drop while remote detached run completes
        firstMock.closeWithCode(255)
        // Reconnect triggers runs.list recovery and resolves firstTurnOutcome!
        await manager.connect(worker.id)
        const outcome = await launched.firstTurnOutcome
        expect(outcome?.exitCode).toBe(0)
        expect(outcome?.stdoutTail).toContain('Done remotely!')
      } finally {
        manager.stop()
        cache.close()
      }
    })
  })

  describe('Primary Host routing (BoardOrchestrator, Scheduler, SessionChat, WorkTaskService)', () => {
    it('merges remote worker sessions into BoardOrchestrator with workerName badges and blocks native desktop launch', async () => {
      const cache = new AppCacheDb(':memory:')
      const settingsStore = new SettingsStore(cache, createLocalKeySafeStorage(join(tempDir, '.key')))
      const nowMs = Date.now()
      const worker = cache.upsertRemoteWorker({ name: 'Linux Build', sshHost: 'build.local' })
      const remoteEncodedId = encodeRemoteSessionId(worker.id, 'codex-remote-1')
      const remoteItem: SessionIndexItem = {
        tool: 'codex',
        sessionId: remoteEncodedId,
        workerId: worker.id,
        title: 'Remote Build Task',
        createdAt: nowMs - 60_000,
        updatedAt: nowMs - 5_000,
        cwd: '/workspace/repo',
        sessionMode: 'cli'
      }
      const remoteState: SessionRuntimeState = {
        tool: 'codex',
        sessionId: remoteEncodedId,
        workerId: worker.id,
        title: 'Remote Build Task',
        status: 'answered',
        startedAt: nowMs - 60_000,
        endedAt: nowMs - 5_000,
        lastMessageTs: nowMs - 5_000,
        turns: []
      }

      const makeEmptyAdapter = (tool: ToolType): AgentAdapter => ({
        tool,
        listSessions: async () => ({ items: [] }),
        loadSessionState: async () => null,
        getWatchTarget: () => null
      })
      const orchestrator = new BoardOrchestrator({
        cache,
        settingsStore,
        adapters: {
          codex: makeEmptyAdapter('codex'),
          antigravity: makeEmptyAdapter('antigravity'),
          agy: makeEmptyAdapter('agy'),
          opencode: makeEmptyAdapter('opencode'),
          'claude-code': makeEmptyAdapter('claude-code'),
          'deepseek-harness': makeEmptyAdapter('deepseek-harness')
        },
        remoteWorkerSessions: {
          listAllRemoteSessions: async () => [remoteItem],
          loadRemoteSessionState: async (wId, tool, nativeId) =>
            wId === worker.id && tool === 'codex' && nativeId === 'codex-remote-1' ? remoteState : null,
          getWorkerName: (wId) => (wId === worker.id ? worker.name : null)
        },
        now: () => nowMs
      })

      try {
        cache.upsertCalendarTasks([
          {
            taskKey: 'task-remote-1',
            projectName: 'repo',
            taskTitle: 'Remote Build Task',
            updatedAt: nowMs,
            plannedBlocks: [
              { eventId: 'ev-1', startAt: nowMs - 120_000, endAt: nowMs + 120_000, calendarName: 'Work' }
            ]
          }
        ])
        cache.addManualBinding('task-remote-1', 'codex', remoteEncodedId)

        const snap = await orchestrator.getBoard(nowMs - 3600_000, nowMs + 3600_000)
        expect(snap.rows).toHaveLength(1)
        expect(snap.rows[0].sessionId).toBe(remoteEncodedId)
        expect(snap.rows[0].workerId).toBe(worker.id)
        expect(snap.rows[0].workerName).toBe('Linux Build')
        expect(snap.rows[0].desktopAppInstalled).toBe(false)

        const detail = await orchestrator.getSessionDetail('codex', remoteEncodedId)
        expect(detail.state?.sessionId).toBe(remoteEncodedId)
        expect(detail.state?.workerId).toBe(worker.id)

        const nativeOpen = await orchestrator.openNativeApp({
          tool: 'codex',
          sessionId: remoteEncodedId,
          sessionTitle: 'Remote Build Task'
        })
        expect(nativeOpen.ok).toBe(false)
      } finally {
        cache.close()
      }
    })

    it('routes SessionChatService follow-ups for rw: sessions to remoteWorkerChat and inherits project.workerId in WorkTaskService & Scheduler', async () => {
      const cache = new AppCacheDb(':memory:')
      const settingsStore = new SettingsStore(cache, createLocalKeySafeStorage(join(tempDir, '.key2')))
      const workerA = cache.upsertRemoteWorker({ name: 'Worker A', sshHost: 'a.local' })
      const workerB = cache.upsertRemoteWorker({ name: 'Worker B', sshHost: 'b.local' })
      const projA = cache.upsertProjectByPath('/workspace/shared', 'shared-a', workerA.id)
      const projB = cache.upsertProjectByPath('/workspace/shared', 'shared-b', workerB.id)

      const sentRemote: Array<{ workerId: string; nativeSessionId: string; text: string; cwd: string }> = []
      const chatService = new SessionChatService({
        cache,
        settingsStore,
        onStream: () => undefined,
        remoteWorkerChat: {
          sendMessage: (input) => {
            sentRemote.push({
              workerId: input.workerId,
              nativeSessionId: input.nativeSessionId,
              text: input.text,
              cwd: input.cwd
            })
            return { ok: true }
          },
          cancelMessage: () => ({ ok: true }),
          isSending: () => false,
          waitForSendDone: async () => true
        }
      })

      const workTaskService = new WorkTaskService({ cache })
      const createdA = workTaskService.createScheduledTask({
        title: 'Task on A',
        projectId: projA.id,
        agentTool: 'codex',
        launchMode: 'immediate',
        createWorktree: false
      })
      const createdB = workTaskService.createScheduledTask({
        title: 'Task on B',
        projectId: projB.id,
        agentTool: 'codex',
        launchMode: 'immediate',
        createWorktree: false
      })
      expect(createdA.automation.workerId).toBe(workerA.id)
      expect(createdB.automation.workerId).toBe(workerB.id)

      // Both tasks share the EXACT same rootPath `/workspace/shared` on DIFFERENT workers:
      // scheduler must dispatch both concurrently without false same-dir serialization!
      const launchedCalls: Array<{ workerId: string | null | undefined; cwd: string | null | undefined }> = []
      const scheduler = new CalendarSessionScheduler({
        cache,
        getConcurrencyConfig: () => ({ dispatchPaused: false, maxGlobalRunning: 4 }),
        launchSession: async (input) => {
          launchedCalls.push({ workerId: input.workerId, cwd: input.cwd })
          return {
            tool: input.tool,
            sessionId: encodeRemoteSessionId(input.workerId!, `sid-${launchedCalls.length}`)
          }
        }
      })

      try {
        await scheduler.tick()
        expect(launchedCalls).toHaveLength(2)
        expect(launchedCalls.map((c) => c.workerId).sort()).toEqual([workerA.id, workerB.id].sort())
        expect(launchedCalls.every((c) => c.cwd === '/workspace/shared')).toBe(true)

        const encodedA = encodeRemoteSessionId(workerA.id, 'sid-1')
        const sendRes = chatService.sendMessage({
          tool: 'codex',
          sessionId: encodedA,
          text: 'Please run tests',
          cwd: '/workspace/shared'
        })
        expect(sendRes.ok).toBe(true)
        expect(sentRemote).toEqual([
          {
            workerId: workerA.id,
            nativeSessionId: 'sid-1',
            text: 'Please run tests',
            cwd: '/workspace/shared'
          }
        ])

        // Image attachments are safely rejected on remote sessions instead of passing invalid local paths
        const imgRes = chatService.sendMessage({
          tool: 'codex',
          sessionId: encodedA,
          text: 'check image',
          attachedImages: [
            { id: 'img-1', storageName: 'a.png', name: 'a.png', mimeType: 'image/png', sizeBytes: 100 }
          ]
        })
        expect(imgRes.ok).toBe(false)
      } finally {
        scheduler.stop()
        cache.close()
      }
    })

    it('supports task-level workerId and ad-hoc remote cwd without a linked project and falls back to remote homeDir on launch', async () => {
      const cache = new AppCacheDb(':memory:')
      const bundleSha = readFileSync(BUILT_WORKER_SHA_PATH, 'utf8').trim()
      let receivedLaunchCwd: string | null = null

      const manager = new SshWorkerManager({
        cache,
        workerBundlePath: BUILT_WORKER_PATH,
        heartbeatIntervalMs: 0,
        execSsh: async () => ({
          exitCode: 0,
          stdout: `__CC_NODE__=/usr/bin/node\n__CC_VER__=v22.12.0\n__CC_SHA__=${bundleSha}\n`,
          stderr: ''
        }),
        spawnSsh: () => {
          const mock = createMockSshChild((req, emit) => {
            if (req.method === 'agent.launch') {
              receivedLaunchCwd = String(req.params?.cwd ?? '')
              emit({
                type: 'res',
                id: req.id,
                ok: true,
                result: { runId: String(req.params?.runId), tool: 'opencode', sessionId: 'nat-adhoc-1', pid: 4321 }
              })
            } else if (req.method === 'runs.list') {
              emit({ type: 'res', id: req.id, ok: true, result: { runs: [] } })
            }
          })
          queueMicrotask(() => {
            mock.emit({
              type: 'ready',
              protocolVersion: 1,
              workerVersion: bundleSha,
              platform: 'windows',
              hostName: 'WIN-WORKER',
              nodeVersion: 'v24.10.0',
              homeDir: 'C:\\Users\\DevHome',
              detectedTools: ['opencode']
            })
          })
          return mock.proc
        }
      })

      try {
        const worker = cache.upsertRemoteWorker({ name: 'Win Box', sshHost: 'win.local', enabled: true })
        await manager.connect(worker.id)

        // calendarAutomationForSave retains task-level workerId even without project/agent
        const savedPayload = calendarAutomationForSave({
          projectId: null,
          workerId: worker.id,
          agentTool: null,
          autoCreateSession: false,
          createWorktree: false
        })
        expect(savedPayload?.workerId).toBe(worker.id)

        // WorkTaskService persists ad-hoc task-level workerId + projectPath without requiring a project
        const workTaskService = new WorkTaskService({ cache })
        const created = workTaskService.createScheduledTask({
          title: 'Ad-hoc remote task',
          workerId: worker.id,
          projectPath: 'C:\\Workspace\\AdHoc',
          agentTool: 'opencode',
          launchMode: 'immediate',
          createWorktree: false
        })
        expect(created.automation.projectId).toBeNull()
        expect(created.automation.workerId).toBe(worker.id)
        expect(created.automation.workerName).toBe('Win Box')
        expect(created.automation.projectPath).toBe('C:\\Workspace\\AdHoc')

        // Switching hosts invalidates worktree reuse
        expect(
          canReuseCalendarWorktree(
            { ...created.automation, createWorktree: true, baseBranch: 'main' },
            {
              projectId: null,
              workerId: null,
              projectPath: 'C:\\Workspace\\AdHoc',
              agentTool: 'opencode',
              autoCreateSession: true,
              createWorktree: true,
              baseBranch: 'main'
            }
          )
        ).toBe(false)

        // Launching without cwd falls back to remote worker's homeDir
        const launched = await manager.launchAgentSession(worker.id, {
          tool: 'opencode',
          title: 'Home dir task',
          prompt: 'Inspect status',
          cwd: null
        })
        expect(launched.sessionId).toBe(encodeRemoteSessionId(worker.id, 'nat-adhoc-1'))
        expect(receivedLaunchCwd).toBe('C:\\Users\\DevHome')
      } finally {
        manager.stop()
        cache.close()
      }
    })
  })

  describe('Desktop & Mobile UI SSR smoke tests', () => {
    const mockWorkers: RemoteWorkerSummary[] = [
      {
        id: 'worker-1',
        name: 'GPU Node',
        sshHost: 'gpu.local',
        enabled: true,
        createdAt: 1000,
        updatedAt: 1000,
        runtime: {
          workerId: 'worker-1',
          status: 'connected',
          platform: 'linux',
          hostName: 'gpu-01',
          nodeVersion: 'v22.14.0',
          workerVersion: 'abc12345',
          homeDir: '/srv/dev',
          latencyMs: 12,
          detectedTools: ['codex'],
          activeRuns: 1,
          lastConnectedAt: 1000,
          lastCheckedAt: 1000,
          lastError: null
        }
      }
    ]

    it('renders RemoteWorkersSettingsSection, ProjectWorkflowSettings, and MobileTaskSummary with worker badges', async () => {
      const { RemoteWorkersSettingsSection } = await vi.importActual<{
        RemoteWorkersSettingsSection: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/settings/RemoteWorkersSettingsSection')
      const { ProjectWorkflowSettings } = await vi.importActual<{
        ProjectWorkflowSettings: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/ProjectWorkflowSettings')
      const { MobileTaskSummary } = await vi.importActual<{
        MobileTaskSummary: ComponentType<{ row: GanttRow }>
      }>('../src/renderer/src/components/mobile/MobileTaskSummary')

      const workerHtml = renderToStaticMarkup(createElement(RemoteWorkersSettingsSection))
      expect(workerHtml.length).toBeGreaterThan(0)

      const mockProjects: ProjectRecord[] = [
        {
          id: 'proj-remote',
          name: 'Remote App',
          rootPath: '/workspace/remote-app',
          workerId: 'worker-1',
          workerName: 'GPU Node',
          createdAt: 1000,
          updatedAt: 1000
        }
      ]
      const projHtml = renderToStaticMarkup(
        createElement(ProjectWorkflowSettings, {
          projects: mockProjects,
          bindings: [],
          events: [],
          searchQuery: '',
          nowMs: Date.now(),
          polling: false,
          pendingActions: new Set(),
          initialRemoteWorkers: mockWorkers,
          onPickProject: async () => undefined,
          onSaveProjectWorkflow: async () => true,
          onDeleteProject: async () => undefined,
          onOpenBindingEditor: () => undefined,
          onPollNow: () => undefined
        })
      )
      expect(projHtml).toContain('GPU Node')
      expect(projHtml).toContain('/workspace/remote-app')

      const newProjHtml = renderToStaticMarkup(
        createElement(ProjectWorkflowSettings, {
          projects: [],
          bindings: [],
          events: [],
          searchQuery: '',
          nowMs: Date.now(),
          polling: false,
          pendingActions: new Set(),
          initialRemoteWorkers: mockWorkers,
          initialView: { kind: 'new_project' },
          onPickProject: async () => undefined,
          onCreateProject: async () => null,
          onSaveProjectWorkflow: async () => true,
          onDeleteProject: async () => undefined,
          onOpenBindingEditor: () => undefined,
          onPollNow: () => undefined
        })
      )
      expect(newProjHtml).toContain('GPU Node (gpu.local')

      const row: GanttRow = {
        rowId: 'r1',
        taskKey: 'k1',
        projectName: 'Remote App',
        taskTitle: 'Compile CUDA kernel',
        plannedBlocks: [],
        workerId: 'worker-1',
        workerName: 'GPU Node',
        tool: 'codex',
        sessionId: 'rw:worker-1:s1',
        sessionTitle: 'Compile CUDA kernel',
        bindingSource: 'manual',
        status: 'answering',
        startedAt: 1000,
        endedAt: null,
        turns: [],
        summary: null
      }
      const mobileHtml = renderToStaticMarkup(createElement(MobileTaskSummary, { row }))
      expect(mobileHtml).toContain('GPU Node')
      expect(mobileHtml).toContain('Compile CUDA kernel')

      const { CalendarEventModal } = await vi.importActual<{
        CalendarEventModal: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/CalendarEventModal')
      const { MobileQuickCreateSheet } = await vi.importActual<{
        MobileQuickCreateSheet: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/mobile/MobileQuickCreateSheet')

      const modalHtml = renderToStaticMarkup(
        createElement(CalendarEventModal, {
          isOpen: true,
          mode: 'edit',
          initialEvent: {
            eventId: 'ev-remote-1',
            baseEventId: 'ev-remote-1',
            title: 'Run on GPU',
            calendarName: 'Work',
            calendarType: 'local',
            startAt: 1000,
            endAt: 2000,
            allDay: false,
            notes: ''
          },
          initialAutomation: {
            eventId: 'ev-remote-1',
            projectId: null,
            projectName: null,
            projectPath: '/workspace/adhoc',
            workerId: 'worker-1',
            workerName: 'GPU Node',
            agentTool: 'codex',
            agentModel: null,
            agentEffort: null,
            autoCreateSession: true,
            createWorktree: false,
            baseBranch: null,
            status: 'pending',
            updatedAt: 1000
          },
          calendars: [{ name: 'Work', type: 'local', allowsModifications: true, isDefault: true }],
          defaultWriteCalendar: 'Work',
          projects: mockProjects,
          agentLaunchOptions: [],
          initialRemoteWorkers: mockWorkers,
          onPickProjectFolder: async () => null,
          onClose: () => undefined,
          onCreate: async () => undefined,
          onUpdate: async () => undefined,
          onDelete: async () => true
        })
      )
      expect(modalHtml).toContain('data-task-worker-select')
      expect(modalHtml).toContain('GPU Node (gpu.local')
      expect(modalHtml).toContain('data-task-remote-cwd')
      expect(modalHtml).toContain('/workspace/adhoc')

      const quickCreateHtml = renderToStaticMarkup(
        createElement(MobileQuickCreateSheet, {
          isOpen: true,
          projects: mockProjects,
          tags: [],
          agentOptions: [],
          initialRemoteWorkers: mockWorkers,
          onClose: () => undefined,
          onCreated: () => undefined,
          onToast: () => undefined
        })
      )
      expect(quickCreateHtml).toContain('data-mobile-task-worker-select')
      expect(quickCreateHtml).toContain('GPU Node')
    })
  })
})
