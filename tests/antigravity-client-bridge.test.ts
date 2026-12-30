import { spawn, type ChildProcess } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFakeNodeCli } from './helpers/fake-cli'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  ensureAntigravityClientSidecar,
  pingAntigravitySidecar,
  resolveAgyClientRunnerScriptPath,
  runAntigravityClientSession
} from '../src/main/services/antigravity-client-bridge'

describe('AGY Client official Sidecar + agentapi session bridge', () => {
  const tempDirs: string[] = []
  const bridgeProcs: ChildProcess[] = []

  function makeTemp(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  function buildPathEnv(binDir: string): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (process.platform === 'win32' && key.toLowerCase() === 'path') continue
      if (value !== undefined) env[key] = value
    }
    const existingPath = process.env.PATH ?? process.env.Path ?? ''
    env.PATH = existingPath ? `${binDir}${delimiter}${existingPath}` : binDir
    return env
  }

  afterEach(() => {
    while (bridgeProcs.length > 0) {
      const child = bridgeProcs.pop()
      try {
        child?.kill('SIGTERM')
      } catch {
        // Ignore
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
    vi.restoreAllMocks()
  })

  it('writes official snake_case sidecar.json with scoped workspace_uris (main repo + worktree + shared dir) and zero wildcard grants', () => {
    const home = makeTemp('calcode-agy-home-')
    const repoRoot = join(home, 'projects', 'calcode')
    const worktreeGitDir = join(repoRoot, '.git', 'worktrees', 'wt-1')
    const worktreeDir = join(home, '.calcode', 'worktrees', 'wt-1')
    const tagSharedDir = join(home, '.calcode', 'shared', 'tag-alpha')
    mkdirSync(worktreeGitDir, { recursive: true })
    mkdirSync(worktreeDir, { recursive: true })
    mkdirSync(tagSharedDir, { recursive: true })
    writeFileSync(join(worktreeDir, '.git'), `gitdir: ${worktreeGitDir}\n`, 'utf8')

    const spec = ensureAntigravityClientSidecar({
      cwd: worktreeDir,
      projectName: 'CalCode',
      extraWritableDirs: [tagSharedDir],
      homeDir: home
    })

    expect(spec.sidecarId).toMatch(/^calcode-calcode-[0-9a-f]{8}$/)
    expect(spec.displayName).toBe('CalCode · CalCode')
    expect(spec.socketPath.length).toBeLessThan(100)

    const sidecarJsonPath = join(spec.sidecarDir, 'sidecar.json')
    expect(existsSync(sidecarJsonPath)).toBe(true)
    const isWin = process.platform === 'win32'
    expect(existsSync(join(spec.sidecarDir, isWin ? 'run-bridge.cmd' : 'run-bridge.sh'))).toBe(true)
    expect(existsSync(join(spec.sidecarDir, 'bridge.mjs'))).toBe(true)

    const parsed = JSON.parse(readFileSync(sidecarJsonPath, 'utf8')) as {
      display_name: string
      command: string
      args: string[]
      restart_policy: string
      agent_permissions: {
        workspace_uris: string[]
        access_grants: string[]
      }
    }
    expect(parsed.display_name).toBe('CalCode · CalCode')
    expect(parsed.command).toBe(isWin ? 'cmd.exe' : '/bin/sh')
    expect(parsed.args).toEqual(isWin ? ['/d', '/c', 'run-bridge.cmd'] : ['run-bridge.sh'])
    expect(parsed.restart_policy).toBe('always')

    const realRepoRoot =
      typeof realpathSync.native === 'function' ? realpathSync.native(repoRoot) : realpathSync(repoRoot)
    const uris = parsed.agent_permissions.workspace_uris
    expect(uris).toContain(pathToFileURL(realRepoRoot).href)
    expect(uris.some((u) => u.endsWith('/projects/calcode'))).toBe(true)
    expect(uris.some((u) => u.endsWith('/.calcode/worktrees'))).toBe(true)
    expect(uris.some((u) => u.endsWith('/.calcode/shared'))).toBe(true)
    expect(uris.some((u) => u.endsWith('/.calcode/shared/tag-alpha'))).toBe(true)
    for (const grant of parsed.agent_permissions.access_grants) {
      expect(grant).not.toContain('*')
    }

    // Subsequent run in a second worktree preserves previous workspace_uris
    const extraDir2 = join(home, 'extra-docs')
    mkdirSync(extraDir2, { recursive: true })
    const spec2 = ensureAntigravityClientSidecar({
      cwd: repoRoot,
      projectName: 'CalCode',
      extraWritableDirs: [extraDir2],
      homeDir: home
    })
    expect(spec2.sidecarId).toBe(spec.sidecarId)
    expect(spec2.workspaceUris.some((u) => u.endsWith('/.calcode/shared/tag-alpha'))).toBe(true)
    expect(spec2.workspaceUris.some((u) => u.endsWith('/extra-docs'))).toBe(true)
  })

  it('wakes Antigravity.app and surfaces an actionable Automations Enable guide when the sidecar is still disabled', async () => {
    const home = makeTemp('calcode-agy-disabled-')
    const repo = join(home, 'demo-repo')
    mkdirSync(repo, { recursive: true })
    const wakeCalls: boolean[] = []
    const stdoutLines: string[] = []

    const res = await runAntigravityClientSession({
      purpose: 'launch',
      title: '[demo] Test',
      prompt: 'Check status',
      cwd: repo,
      projectName: 'demo-repo',
      homeDir: home,
      waitReadyTimeoutMs: 120,
      pollReadyIntervalMs: 40,
      wakeDesktopApp: async (background) => {
        wakeCalls.push(background)
      },
      onStdoutLine: (line) => stdoutLines.push(line)
    })

    expect(res.ok).toBe(false)
    expect(wakeCalls).toEqual([true, false])
    expect(res.error).toContain('CalCode · demo-repo')
    expect(res.error).toContain('Automations')
    expect(res.error).toContain('Enable')
    expect(stdoutLines).toHaveLength(1)
    expect(JSON.parse(stdoutLines[0])).toMatchObject({
      event: 'result',
      result: { status: 'ERROR' }
    })
  })

  it('launches a new AGY Client conversation via bridge.mjs + agentapi, streams Turn 1, and continues Turn 2 via send-message --as-user', async () => {
    const home = makeTemp('calcode-agy-live-')
    const binDir = join(home, 'mock-bin')
    const appDataDir = join(home, '.gemini', 'antigravity')
    const repoDir = join(home, 'repo')
    const worktreeDir = join(home, '.calcode', 'worktrees', 'task-wt')
    const argsLogPath = join(home, 'agentapi-calls.jsonl')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(worktreeDir, { recursive: true })

    // Mock official `agentapi` CLI writing real brain/<id>/.system_generated/logs/transcript.jsonl entries
    writeFakeNodeCli(
      binDir,
      'agentapi',
      `import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(args) + '\\n')
const sub = args[0]
const sepIdx = args.indexOf('--')
if (sub === 'new-conversation') {
  const prompt = sepIdx >= 0 ? args[sepIdx + 1] : args.at(-1)
  const convId = 'conv-agy-client-101'
  const logDir = join(${JSON.stringify(appDataDir)}, 'brain', convId, '.system_generated', 'logs')
  mkdirSync(logDir, { recursive: true })
  const transcript = join(logDir, 'transcript.jsonl')
  appendFileSync(transcript, JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: prompt }) + '\\n')
  setTimeout(() => {
    appendFileSync(
      transcript,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Turn 1 complete in worktree.\\n<calcode_worker_report>{"status":"ready","summary":"Implemented in AGY Client"}</calcode_worker_report>'
      }) + '\\n'
    )
  }, 40)
  process.stdout.write(JSON.stringify({ response: { newConversation: { prompt, conversationId: convId } } }) + '\\n')
} else if (sub === 'send-message') {
  const convId = sepIdx >= 0 ? args[sepIdx + 1] : args.at(-2)
  const prompt = sepIdx >= 0 ? args[sepIdx + 2] : args.at(-1)
  const transcript = join(${JSON.stringify(appDataDir)}, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
  appendFileSync(transcript, JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: prompt }) + '\\n')
  setTimeout(() => {
    appendFileSync(
      transcript,
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Turn 2 follow-up reply!'
      }) + '\\n'
    )
  }, 40)
  process.stdout.write(JSON.stringify({ response: { sendMessage: { recipientId: convId, content: prompt } } }) + '\\n')
}
`,
      { cjs: false }
    )

    const spec = ensureAntigravityClientSidecar({
      cwd: worktreeDir,
      projectName: 'CalCode',
      homeDir: home
    })

    // Start the actual generated bridge.mjs process (simulating AGY Client running the enabled sidecar)
    const bridgeProc = spawn(process.execPath, [join(spec.sidecarDir, 'bridge.mjs')], {
      cwd: spec.sidecarDir,
      env: {
        ...buildPathEnv(binDir),
        CALCODE_BRIDGE_SOCKET: spec.socketPath,
        CALCODE_SIDECAR_ID: spec.sidecarId
      },
      stdio: 'ignore'
    })
    bridgeProcs.push(bridgeProc)

    for (let i = 0; i < 30; i += 1) {
      if (await pingAntigravitySidecar(spec.socketPath)) break
      await new Promise((r) => setTimeout(r, 30))
    }
    expect(await pingAntigravitySidecar(spec.socketPath)).toBe(true)

    // Turn 1: Launch scheduled task with model + effort + worktree cwd
    const turn1Lines: string[] = []
    const launchRes = await runAntigravityClientSession({
      purpose: 'launch',
      title: '[CalCode] Scheduled Feature',
      prompt: 'Implement scheduled feature',
      cwd: worktreeDir,
      projectName: 'CalCode',
      model: 'gemini-4-neon',
      effort: 'high',
      homeDir: home,
      antigravityAppDataDir: appDataDir,
      pollTurnIntervalMs: 30,
      fallbackSettleMs: 80,
      wakeDesktopApp: async () => {},
      onStdoutLine: (line) => turn1Lines.push(line)
    })

    expect(launchRes).toEqual({ ok: true, conversationId: 'conv-agy-client-101' })
    const turn1Events = turn1Lines.map((l) => JSON.parse(l) as Record<string, unknown>)
    expect(turn1Events[0]).toEqual({ event: 'init', conversation_id: 'conv-agy-client-101' })
    expect(
      turn1Events.some(
        (e) =>
          e.event === 'step_update' &&
          String((e.step_update as { text_delta?: string })?.text_delta).includes('Turn 1 complete in worktree.')
      )
    ).toBe(true)
    expect(turn1Events.at(-1)).toMatchObject({
      event: 'result',
      result: { conversation_id: 'conv-agy-client-101', status: 'SUCCESS' }
    })

    // Turn 2: Follow-up message streams ONLY Turn 2 reply
    const turn2Lines: string[] = []
    const resumeRes = await runAntigravityClientSession({
      purpose: 'resume',
      conversationId: 'conv-agy-client-101',
      prompt: 'Please add one more check',
      cwd: worktreeDir,
      projectName: 'CalCode',
      homeDir: home,
      antigravityAppDataDir: appDataDir,
      pollTurnIntervalMs: 30,
      fallbackSettleMs: 80,
      wakeDesktopApp: async () => {},
      onStdoutLine: (line) => turn2Lines.push(line)
    })

    expect(resumeRes).toEqual({ ok: true, conversationId: 'conv-agy-client-101' })
    const turn2Deltas = turn2Lines
      .map((l) => JSON.parse(l) as { event?: string; step_update?: { text_delta?: string } })
      .filter((e) => e.event === 'step_update')
      .map((e) => e.step_update?.text_delta ?? '')
      .join('')
    expect(turn2Deltas).toBe('Turn 2 follow-up reply!')
    expect(turn2Deltas).not.toContain('Turn 1 complete')

    // Verify exact official agentapi CLI invocations
    const loggedCalls = readFileSync(argsLogPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as string[])
    expect(loggedCalls).toHaveLength(2)
    expect(loggedCalls[0].slice(0, 4)).toEqual([
      'new-conversation',
      '--model=gemini-4-neon-high',
      '--title=[CalCode] Scheduled Feature',
      '--'
    ])
    expect(loggedCalls[0][4]).toContain('task-wt')
    expect(loggedCalls[0][4]).toContain('Implement scheduled feature')
    expect(loggedCalls[1]).toEqual([
      'send-message',
      '--as-user',
      '--',
      'conv-agy-client-101',
      'Please add one more check'
    ])
  })

  it('persists agentTool="antigravity" on calendar automations and trigger bindings across AppCacheDb restarts', () => {
    const dir = makeTemp('calcode-agy-db-')
    const dbPath = join(dir, 'app-cache.sqlite')
    let db = new AppCacheDb(dbPath)
    try {
      db.upsertCalendarAutomation('ev-agy-client-1', {
        projectId: null,
        agentTool: 'antigravity',
        agentModel: 'gemini-4-neon',
        agentEffort: 'high',
        autoCreateSession: true,
        createWorktree: false
      })
      const binding = db.upsertGithubBinding({
        repo: 'acme/demo',
        agentTool: 'antigravity',
        trustMode: 'observe'
      })
      expect(db.getCalendarAutomation('ev-agy-client-1')?.agentTool).toBe('antigravity')
      expect(binding.agentTool).toBe('antigravity')
    } finally {
      db.close()
    }

    db = new AppCacheDb(dbPath)
    try {
      expect(db.getCalendarAutomation('ev-agy-client-1')?.agentTool).toBe('antigravity')
      expect(db.listGithubBindings()[0]?.agentTool).toBe('antigravity')
    } finally {
      db.close()
    }
  })

  it('resolves out/main/agy-client-runner.js from a code-split out/main/chunks directory regardless of process cwd', () => {
    const root = makeTemp('calcode-agy-runner-resolve-')
    const outMainDir = join(root, 'out', 'main')
    const chunksDir = join(outMainDir, 'chunks')
    const unrelatedCwd = join(root, 'unrelated-cwd')
    mkdirSync(chunksDir, { recursive: true })
    mkdirSync(unrelatedCwd, { recursive: true })
    const runnerPath = join(outMainDir, 'agy-client-runner.js')
    writeFileSync(runnerPath, '// built runner\n', 'utf8')

    expect(
      resolveAgyClientRunnerScriptPath({
        moduleDir: chunksDir,
        cwd: unrelatedCwd
      })
    ).toBe(runnerPath)
  })

  it('keeps the standalone agy-client-runner process alive across sleep() waits and emits the Enable guide on disabled sidecar', async () => {
    const home = makeTemp('calcode-agy-runner-sleep-')
    const binDir = join(home, 'bin')
    const repoDir = join(home, 'demo-repo')
    mkdirSync(binDir, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    // Stub macOS `open` so the subprocess never pops the real GUI during tests.
    if (process.platform !== 'win32') {
      writeFakeNodeCli(binDir, 'open', 'process.exit(0)')
    }

    const projectRoot = process.cwd()
    const runnerBootstrap = [
      'const path = require("node:path");',
      'const { createJiti } = require("jiti");',
      `const root = ${JSON.stringify(projectRoot)};`,
      'const jiti = createJiti(path.join(root, "package.json"), { alias: { "@shared": path.join(root, "src/shared") } });',
      'process.argv = [process.argv[0], "agy-client-runner-entry.ts", "launch", "--title", "Sleep Test", "--project-name", "demo-repo"];',
      'void jiti.import(path.join(root, "src/main/agy-client-runner-entry.ts"));'
    ].join('\n')
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
      const child = spawn(
        process.execPath,
        ['-e', runnerBootstrap],
        {
          cwd: repoDir,
          env: {
            ...buildPathEnv(binDir),
            NODE_PATH: join(projectRoot, 'node_modules'),
            CALCODE_AGY_BRIDGE_HOME: home,
            CALCODE_AGY_WAIT_READY_MS: '150'
          },
          stdio: ['pipe', 'pipe', 'pipe']
        }
      )
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (d) => {
        stdout += String(d)
      })
      child.stderr.on('data', (d) => {
        stderr += String(d)
      })
      child.on('error', rejectPromise)
      child.on('close', (code) => resolvePromise({ code, stdout, stderr }))
      child.stdin.end(`${JSON.stringify({ event: 'user', message: { content: 'ping' } })}\n`)
    })

    expect(result.code).toBe(1)
    const lines = result.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event?: string; result?: { status?: string; error?: string } })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({
      event: 'result',
      result: {
        status: 'ERROR',
        error: expect.stringContaining('Automations')
      }
    })
  })

  it('emits stdout heartbeat lines while AGY Client stays RUN_STATE_RUNNING with no text output yet', async () => {
    const home = makeTemp('calcode-agy-hb-')
    const socketDir = join(home, 'sockets')
    const sidecarsDir = join(home, 'sidecars')
    const appDataDir = join(home, '.gemini', 'antigravity')
    const repoDir = join(home, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const spec = ensureAntigravityClientSidecar({
      cwd: repoDir,
      projectName: 'repo',
      homeDir: home,
      sidecarsBaseDir: sidecarsDir,
      bridgeSocketDir: socketDir
    })

    let statusChecks = 0
    const { createServer } = await import('node:net')
    const server = createServer((socket) => {
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const req = JSON.parse(buf.slice(0, idx)) as { id: string; method: string }
          buf = buf.slice(idx + 1)
          idx = buf.indexOf('\n')
          let result: Record<string, unknown> = {}
          if (req.method === 'ping') result = { pid: process.pid }
          else if (req.method === 'new_conversation') result = { conversationId: 'conv-hb-1' }
          else if (req.method === 'conversation_status') {
            statusChecks += 1
            result = { runState: statusChecks <= 4 ? 'RUN_STATE_RUNNING' : 'RUN_STATE_IDLE' }
          }
          socket.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`)
        }
      })
    })
    await new Promise<void>((resolvePromise) => server.listen(spec.socketPath, resolvePromise))

    try {
      const stdoutLines: Array<{ event?: string; run_state?: string }> = []
      const outcome = await runAntigravityClientSession({
        purpose: 'launch',
        title: 'Heartbeat Test',
        projectName: 'repo',
        prompt: 'Long running tool chain',
        cwd: repoDir,
        homeDir: home,
        sidecarsBaseDir: sidecarsDir,
        bridgeSocketDir: socketDir,
        antigravityAppDataDir: appDataDir,
        pollTurnIntervalMs: 25,
        heartbeatIntervalMs: 40,
        finalDrainDelayMs: 10,
        wakeDesktopApp: async () => undefined,
        onStdoutLine: (line) => stdoutLines.push(JSON.parse(line))
      })
      expect(outcome.ok).toBe(true)
      expect(stdoutLines.some((l) => l.event === 'heartbeat' && l.run_state === 'RUN_STATE_RUNNING')).toBe(true)
      expect(stdoutLines[stdoutLines.length - 1]?.event).toBe('result')
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    }
  })

  it('does not rewrite sidecar.json across new worktrees inside ~/.calcode/worktrees and drains in-flight RPCs on SIGTERM', async () => {
    const home = makeTemp('calcode-agy-stable-')
    const binDir = join(home, 'bin')
    const repoRoot = join(home, 'projects', 'sample-repo')
    const wt1 = join(home, '.calcode', 'worktrees', 'sample-repo', 'wt-1')
    const wt2 = join(home, '.calcode', 'worktrees', 'sample-repo', 'wt-2')
    const tagShared = join(home, '.calcode', 'shared', 'tag-1')
    for (const dir of [
      binDir,
      join(repoRoot, '.git', 'worktrees', 'wt-1'),
      join(repoRoot, '.git', 'worktrees', 'wt-2'),
      wt1,
      wt2,
      tagShared
    ]) {
      mkdirSync(dir, { recursive: true })
    }
    writeFileSync(join(wt1, '.git'), `gitdir: ${join(repoRoot, '.git', 'worktrees', 'wt-1')}\n`, 'utf8')
    writeFileSync(join(wt2, '.git'), `gitdir: ${join(repoRoot, '.git', 'worktrees', 'wt-2')}\n`, 'utf8')

    const spec1 = ensureAntigravityClientSidecar({
      cwd: wt1,
      projectName: 'sample-repo',
      extraWritableDirs: [tagShared],
      homeDir: home
    })
    expect(spec1.filesUpdated).toBe(true)

    // Second worktree under ~/.calcode/worktrees for the same tag must NOT modify sidecar.json
    const spec2 = ensureAntigravityClientSidecar({
      cwd: wt2,
      projectName: 'sample-repo',
      extraWritableDirs: [tagShared],
      homeDir: home
    })
    expect(spec2.sidecarId).toBe(spec1.sidecarId)
    expect(spec2.filesUpdated).toBe(false)

    // Bridge gracefully completes an in-flight new_conversation RPC when SIGTERM arrives mid-call
    writeFakeNodeCli(
      binDir,
      'agentapi',
      `setTimeout(() => {
  process.stdout.write(JSON.stringify({ response: { newConversation: { conversationId: 'conv-graceful-1' } } }) + '\\n')
}, 250)`
    )
    const bridgeProc = spawn(process.execPath, [join(spec1.sidecarDir, 'bridge.mjs')], {
      cwd: spec1.sidecarDir,
      env: {
        ...buildPathEnv(binDir),
        CALCODE_BRIDGE_SOCKET: spec1.socketPath,
        CALCODE_SIDECAR_ID: spec1.sidecarId
      },
      stdio: 'ignore'
    })
    bridgeProcs.push(bridgeProc)
    for (let i = 0; i < 30; i += 1) {
      if (await pingAntigravitySidecar(spec1.socketPath)) break
      await new Promise((r) => setTimeout(r, 30))
    }

    const { callAntigravitySidecarRpc } = await import('../src/main/services/antigravity-client-bridge')
    const rpcPromise = callAntigravitySidecarRpc<{ conversationId: string }>(
      spec1.socketPath,
      'new_conversation',
      { prompt: 'finish before exit' },
      5_000
    )
    if (process.platform !== 'win32') {
      await new Promise((r) => setTimeout(r, 50))
      bridgeProc.kill('SIGTERM')
    }
    const reply = await rpcPromise
    expect(reply.conversationId).toBe('conv-graceful-1')
  }, 15_000)

  it('stays attached across RUN_STATE_IDLE while an Antigravity background task is in flight and waits for the post-wakeup reply', async () => {
    const home = makeTemp('calcode-agy-bgtask-')
    const socketDir = join(home, 'sockets')
    const sidecarsDir = join(home, 'sidecars')
    const appDataDir = join(home, '.gemini', 'antigravity')
    const repoDir = join(home, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const spec = ensureAntigravityClientSidecar({
      cwd: repoDir,
      projectName: 'repo',
      homeDir: home,
      sidecarsBaseDir: sidecarsDir,
      bridgeSocketDir: socketDir
    })

    const convId = 'conv-bg-task-1'
    const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs')
    const transcript = join(logDir, 'transcript.jsonl')
    let runState: 'RUN_STATE_RUNNING' | 'RUN_STATE_IDLE' = 'RUN_STATE_RUNNING'
    const { createServer } = await import('node:net')
    const server = createServer((socket) => {
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const req = JSON.parse(buf.slice(0, idx)) as { id: string; method: string }
          buf = buf.slice(idx + 1)
          idx = buf.indexOf('\n')
          let result: Record<string, unknown> = {}
          if (req.method === 'ping') result = { pid: process.pid }
          else if (req.method === 'new_conversation') {
            mkdirSync(logDir, { recursive: true })
            writeFileSync(
              transcript,
              [
                JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Run tests' }),
                JSON.stringify({
                  step_index: 1,
                  source: 'MODEL',
                  type: 'GENERIC',
                  status: 'RUNNING',
                  content: `Tool is running as a background task with task id: ${convId}/task-18`
                }),
                JSON.stringify({
                  step_index: 2,
                  source: 'MODEL',
                  type: 'PLANNER_RESPONSE',
                  status: 'DONE',
                  content: '正在等待后台测试任务完成。'
                })
              ].join('\n') + '\n',
              'utf8'
            )
            // Immediately pause into RUN_STATE_IDLE while task-18 runs in background
            runState = 'RUN_STATE_IDLE'
            // 180ms later, background task finishes (SYSTEM_MESSAGE arrives while LS is still briefly IDLE)
            setTimeout(() => {
              const line = JSON.stringify({
                step_index: 3,
                source: 'SYSTEM',
                type: 'SYSTEM_MESSAGE',
                status: 'DONE',
                content: `[Message] sender=${convId}/task-18 content=Task id "${convId}/task-18" finished with result: PASS`
              })
              writeFileSync(transcript, readFileSync(transcript, 'utf8') + line + '\n', 'utf8')
            }, 180)
            // 320ms later, model wakes up and emits final worker report
            setTimeout(() => {
              runState = 'RUN_STATE_RUNNING'
              const finalLine = JSON.stringify({
                step_index: 4,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                content: '全部测试通过。\n<calcode_worker_report>{"status":"ready","verifyPassed":true,"summary":"All verified"}</calcode_worker_report>'
              })
              writeFileSync(transcript, readFileSync(transcript, 'utf8') + finalLine + '\n', 'utf8')
              setTimeout(() => {
                runState = 'RUN_STATE_IDLE'
              }, 40)
            }, 320)
            result = { conversationId: convId }
          } else if (req.method === 'conversation_status') {
            result = { runState }
          }
          socket.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`)
        }
      })
    })
    await new Promise<void>((resolvePromise) => server.listen(spec.socketPath, resolvePromise))

    try {
      const stdoutLines: Array<{ event?: string; run_state?: string; result?: { response?: string } }> = []
      const outcome = await runAntigravityClientSession({
        purpose: 'launch',
        title: 'Background Task Wait Test',
        projectName: 'repo',
        prompt: 'Run tests',
        cwd: repoDir,
        homeDir: home,
        sidecarsBaseDir: sidecarsDir,
        bridgeSocketDir: socketDir,
        antigravityAppDataDir: appDataDir,
        pollTurnIntervalMs: 25,
        heartbeatIntervalMs: 40,
        finalDrainDelayMs: 20,
        wakeDesktopApp: async () => undefined,
        onStdoutLine: (line) => stdoutLines.push(JSON.parse(line))
      })
      expect(outcome.ok).toBe(true)
      expect(stdoutLines.some((l) => l.event === 'heartbeat' && l.run_state === 'WAITING_BACKGROUND_TASK')).toBe(true)
      expect(stdoutLines.at(-1)?.result?.response).toContain('<calcode_worker_report>')
      expect(stdoutLines.at(-1)?.result?.response).toContain('全部测试通过')
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    }
  }, 10_000)

  it('ignores finished GENERIC entries and foreign conversation task ids when tracking background tasks', async () => {
    const home = makeTemp('cc-bg1-')
    const socketDir = join(home, 'sockets')
    const sidecarsDir = join(home, 'sidecars')
    const appDataDir = join(home, '.gemini', 'antigravity')
    const repoDir = join(home, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const spec = ensureAntigravityClientSidecar({
      cwd: repoDir,
      projectName: 'repo',
      homeDir: home,
      sidecarsBaseDir: sidecarsDir,
      bridgeSocketDir: socketDir
    })

    const convId = 'conv-bg-false-1'
    const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs')
    const transcript = join(logDir, 'transcript.jsonl')
    const { createServer } = await import('node:net')
    const server = createServer((socket) => {
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const req = JSON.parse(buf.slice(0, idx)) as { id: string; method: string }
          buf = buf.slice(idx + 1)
          idx = buf.indexOf('\n')
          let result: Record<string, unknown> = {}
          if (req.method === 'ping') result = { pid: process.pid }
          else if (req.method === 'new_conversation') {
            mkdirSync(logDir, { recursive: true })
            writeFileSync(
              transcript,
              [
                JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Inspect logs' }),
                // read_file result quoting a background task banner (status=DONE, not an active RUNNING task)
                JSON.stringify({
                  step_index: 1,
                  source: 'MODEL',
                  type: 'GENERIC',
                  status: 'DONE',
                  content: `Read file output:\nTool is running as a background task with task id: ${convId}/task-99`
                }),
                // RUNNING output quoting a DIFFERENT conversation's task id
                JSON.stringify({
                  step_index: 2,
                  source: 'MODEL',
                  type: 'GENERIC',
                  status: 'RUNNING',
                  content: 'Tool is running as a background task with task id: other-conv-999/task-7'
                }),
                JSON.stringify({
                  step_index: 3,
                  source: 'MODEL',
                  type: 'PLANNER_RESPONSE',
                  status: 'DONE',
                  content: 'Log inspection complete.'
                })
              ].join('\n') + '\n',
              'utf8'
            )
            result = { conversationId: convId }
          } else if (req.method === 'conversation_status') {
            result = { runState: 'RUN_STATE_IDLE' }
          }
          socket.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`)
        }
      })
    })
    await new Promise<void>((resolvePromise) => server.listen(spec.socketPath, resolvePromise))

    try {
      const stdoutLines: Array<{ event?: string; run_state?: string }> = []
      const outcome = await runAntigravityClientSession({
        purpose: 'launch',
        title: 'False Positive BG Task Guard',
        projectName: 'repo',
        prompt: 'Inspect logs',
        cwd: repoDir,
        homeDir: home,
        sidecarsBaseDir: sidecarsDir,
        bridgeSocketDir: socketDir,
        antigravityAppDataDir: appDataDir,
        pollTurnIntervalMs: 25,
        heartbeatIntervalMs: 40,
        finalDrainDelayMs: 20,
        signal: AbortSignal.timeout(1_200),
        wakeDesktopApp: async () => undefined,
        onStdoutLine: (line) => stdoutLines.push(JSON.parse(line))
      })
      expect(outcome.ok).toBe(true)
      expect(stdoutLines.some((l) => l.event === 'heartbeat' && l.run_state === 'WAITING_BACKGROUND_TASK')).toBe(false)
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    }
  }, 10_000)

  it('does not flip sawWorkerReport early on mid-turn tool_calls or prose mentioning <calcode_worker_report>', async () => {
    const home = makeTemp('cc-bg2-')
    const socketDir = join(home, 'sockets')
    const sidecarsDir = join(home, 'sidecars')
    const appDataDir = join(home, '.gemini', 'antigravity')
    const repoDir = join(home, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const spec = ensureAntigravityClientSidecar({
      cwd: repoDir,
      projectName: 'repo',
      homeDir: home,
      sidecarsBaseDir: sidecarsDir,
      bridgeSocketDir: socketDir
    })

    const convId = 'conv-report-guard-1'
    const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs')
    const transcript = join(logDir, 'transcript.jsonl')
    let runState: 'RUN_STATE_RUNNING' | 'RUN_STATE_IDLE' = 'RUN_STATE_RUNNING'
    const pendingTimers: ReturnType<typeof setTimeout>[] = []
    const { createServer } = await import('node:net')
    const server = createServer((socket) => {
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const req = JSON.parse(buf.slice(0, idx)) as { id: string; method: string }
          buf = buf.slice(idx + 1)
          idx = buf.indexOf('\n')
          let result: Record<string, unknown> = {}
          if (req.method === 'ping') result = { pid: process.pid }
          else if (req.method === 'new_conversation') {
            mkdirSync(logDir, { recursive: true })
            writeFileSync(
              transcript,
              [
                JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Run tests' }),
                // Mid-turn planner response WITH tool_calls mentioning a worker report example
                JSON.stringify({
                  step_index: 1,
                  source: 'MODEL',
                  type: 'PLANNER_RESPONSE',
                  status: 'DONE',
                  tool_calls: [{ name: 'run_command' }],
                  content: 'Running tests before emitting <calcode_worker_report>{"status":"ready","summary":"example"}</calcode_worker_report>'
                }),
                JSON.stringify({
                  step_index: 2,
                  source: 'MODEL',
                  type: 'GENERIC',
                  status: 'RUNNING',
                  content: `Tool is running as a background task with task id: ${convId}/task-22`
                }),
                // Waiting prose mentioning the tag without a valid JSON block
                JSON.stringify({
                  step_index: 3,
                  source: 'MODEL',
                  type: 'PLANNER_RESPONSE',
                  status: 'DONE',
                  content: '等待后台任务完成后再输出 <calcode_worker_report> 结构化报告。'
                })
              ].join('\n') + '\n',
              'utf8'
            )
            runState = 'RUN_STATE_IDLE'
            pendingTimers.push(
              setTimeout(() => {
                const line = JSON.stringify({
                  step_index: 4,
                  source: 'SYSTEM',
                  type: 'SYSTEM_MESSAGE',
                  status: 'DONE',
                  content: `[Message] sender=${convId}/task-22 content=Task id "${convId}/task-22" finished with result: PASS`
                })
                writeFileSync(transcript, readFileSync(transcript, 'utf8') + line + '\n', 'utf8')
              }, 160)
            )
            pendingTimers.push(
              setTimeout(() => {
                runState = 'RUN_STATE_RUNNING'
                const finalLine = JSON.stringify({
                  step_index: 5,
                  source: 'MODEL',
                  type: 'PLANNER_RESPONSE',
                  status: 'DONE',
                  content: '最终验收通过。\n<calcode_worker_report>{"status":"ready","verifyPassed":true,"summary":"Final verified"}</calcode_worker_report>'
                })
                writeFileSync(transcript, readFileSync(transcript, 'utf8') + finalLine + '\n', 'utf8')
                pendingTimers.push(
                  setTimeout(() => {
                    runState = 'RUN_STATE_IDLE'
                  }, 40)
                )
              }, 280)
            )
            result = { conversationId: convId }
          } else if (req.method === 'conversation_status') {
            result = { runState }
          }
          socket.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`)
        }
      })
    })
    await new Promise<void>((resolvePromise) => server.listen(spec.socketPath, resolvePromise))

    try {
      const stdoutLines: Array<{ event?: string; run_state?: string; result?: { response?: string } }> = []
      const outcome = await runAntigravityClientSession({
        purpose: 'launch',
        title: 'Worker Report Guard Test',
        projectName: 'repo',
        prompt: 'Run tests',
        cwd: repoDir,
        homeDir: home,
        sidecarsBaseDir: sidecarsDir,
        bridgeSocketDir: socketDir,
        antigravityAppDataDir: appDataDir,
        pollTurnIntervalMs: 25,
        heartbeatIntervalMs: 40,
        finalDrainDelayMs: 20,
        wakeDesktopApp: async () => undefined,
        onStdoutLine: (line) => stdoutLines.push(JSON.parse(line))
      })
      expect(outcome.ok).toBe(true)
      expect(stdoutLines.at(-1)?.result?.response).toContain('最终验收通过')
      expect(stdoutLines.at(-1)?.result?.response).toContain('Final verified')
    } finally {
      for (const timer of pendingTimers) clearTimeout(timer)
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    }
  }, 10_000)

  it('caps idle background task waiting after maxBackgroundIdleWaitMs when a silent daemon never finishes', async () => {
    const home = makeTemp('cc-bg3-')
    const socketDir = join(home, 'sockets')
    const sidecarsDir = join(home, 'sidecars')
    const appDataDir = join(home, '.gemini', 'antigravity')
    const repoDir = join(home, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const spec = ensureAntigravityClientSidecar({
      cwd: repoDir,
      projectName: 'repo',
      homeDir: home,
      sidecarsBaseDir: sidecarsDir,
      bridgeSocketDir: socketDir
    })

    const convId = 'conv-bg-daemon-1'
    const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs')
    const transcript = join(logDir, 'transcript.jsonl')
    const { createServer } = await import('node:net')
    const server = createServer((socket) => {
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const req = JSON.parse(buf.slice(0, idx)) as { id: string; method: string }
          buf = buf.slice(idx + 1)
          idx = buf.indexOf('\n')
          let result: Record<string, unknown> = {}
          if (req.method === 'ping') result = { pid: process.pid }
          else if (req.method === 'new_conversation') {
            mkdirSync(logDir, { recursive: true })
            writeFileSync(
              transcript,
              [
                JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Start dev server' }),
                JSON.stringify({
                  step_index: 1,
                  source: 'MODEL',
                  type: 'GENERIC',
                  status: 'RUNNING',
                  content: `Tool is running as a background task with task id: ${convId}/task-daemon`
                }),
                JSON.stringify({
                  step_index: 2,
                  source: 'MODEL',
                  type: 'PLANNER_RESPONSE',
                  status: 'DONE',
                  content: 'Dev server is now listening on localhost:3000.'
                })
              ].join('\n') + '\n',
              'utf8'
            )
            result = { conversationId: convId }
          } else if (req.method === 'conversation_status') {
            result = { runState: 'RUN_STATE_IDLE' }
          }
          socket.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`)
        }
      })
    })
    await new Promise<void>((resolvePromise) => server.listen(spec.socketPath, resolvePromise))

    try {
      const stdoutLines: Array<{ event?: string; run_state?: string; result?: { response?: string } }> = []
      const outcome = await runAntigravityClientSession({
        purpose: 'launch',
        title: 'Daemon Idle Cap Test',
        projectName: 'repo',
        prompt: 'Start dev server',
        cwd: repoDir,
        homeDir: home,
        sidecarsBaseDir: sidecarsDir,
        bridgeSocketDir: socketDir,
        antigravityAppDataDir: appDataDir,
        pollTurnIntervalMs: 25,
        heartbeatIntervalMs: 40,
        finalDrainDelayMs: 20,
        maxBackgroundIdleWaitMs: 180,
        signal: AbortSignal.timeout(1_500),
        wakeDesktopApp: async () => undefined,
        onStdoutLine: (line) => stdoutLines.push(JSON.parse(line))
      })
      expect(outcome.ok).toBe(true)
      expect(stdoutLines.some((l) => l.event === 'heartbeat' && l.run_state === 'WAITING_BACKGROUND_TASK')).toBe(true)
      expect(stdoutLines.at(-1)?.result?.response).toContain('localhost:3000')
    } finally {
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    }
  }, 10_000)

  it('keeps waiting past maxBackgroundIdleWaitMs while an active background task keeps updating its task log', async () => {
    const home = makeTemp('cc-bg4-')
    const socketDir = join(home, 'sockets')
    const sidecarsDir = join(home, 'sidecars')
    const appDataDir = join(home, '.gemini', 'antigravity')
    const repoDir = join(home, 'repo')
    mkdirSync(repoDir, { recursive: true })
    const spec = ensureAntigravityClientSidecar({
      cwd: repoDir,
      projectName: 'repo',
      homeDir: home,
      sidecarsBaseDir: sidecarsDir,
      bridgeSocketDir: socketDir
    })

    const convId = 'conv-bg-log-1'
    const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs')
    const tasksDir = join(appDataDir, 'brain', convId, '.system_generated', 'tasks')
    const transcript = join(logDir, 'transcript.jsonl')
    const taskLog = join(tasksDir, 'task-32.log')
    let runState: 'RUN_STATE_RUNNING' | 'RUN_STATE_IDLE' = 'RUN_STATE_RUNNING'
    const timers: Array<ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>> = []
    const { createServer } = await import('node:net')
    const server = createServer((socket) => {
      let buf = ''
      socket.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const req = JSON.parse(buf.slice(0, idx)) as { id: string; method: string }
          buf = buf.slice(idx + 1)
          idx = buf.indexOf('\n')
          let result: Record<string, unknown> = {}
          if (req.method === 'ping') result = { pid: process.pid }
          else if (req.method === 'new_conversation') {
            mkdirSync(logDir, { recursive: true })
            mkdirSync(tasksDir, { recursive: true })
            writeFileSync(taskLog, 'starting pytest...\n', 'utf8')
            writeFileSync(
              transcript,
              [
                JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Run long tests' }),
                JSON.stringify({
                  step_index: 1,
                  source: 'MODEL',
                  type: 'GENERIC',
                  status: 'RUNNING',
                  content: `Tool is running as a background task with task id: ${convId}/task-32`
                }),
                JSON.stringify({
                  step_index: 2,
                  source: 'MODEL',
                  type: 'PLANNER_RESPONSE',
                  status: 'DONE',
                  content: 'pytest 正在后台执行中。'
                })
              ].join('\n') + '\n',
              'utf8'
            )
            runState = 'RUN_STATE_IDLE'
            // Keep touching task-32.log every 50ms for 260ms (longer than maxBackgroundIdleWaitMs=140ms)
            let tick = 0
            const interval = setInterval(() => {
              tick += 1
              writeFileSync(taskLog, `pytest progress ${tick}\n`, { flag: 'a', encoding: 'utf8' })
            }, 50)
            timers.push(interval)
            timers.push(
              setTimeout(() => {
                clearInterval(interval)
                const doneLine = JSON.stringify({
                  step_index: 3,
                  source: 'SYSTEM',
                  type: 'SYSTEM_MESSAGE',
                  status: 'DONE',
                  content: `[Message] sender=${convId}/task-32 content=Task id "${convId}/task-32" finished with result: PASS`
                })
                writeFileSync(transcript, readFileSync(transcript, 'utf8') + doneLine + '\n', 'utf8')
              }, 260)
            )
            timers.push(
              setTimeout(() => {
                runState = 'RUN_STATE_RUNNING'
                const finalLine = JSON.stringify({
                  step_index: 4,
                  source: 'MODEL',
                  type: 'PLANNER_RESPONSE',
                  status: 'DONE',
                  content: '长测试全部通过。\n<calcode_worker_report>{"status":"ready","verifyPassed":true,"summary":"Long tests passed"}</calcode_worker_report>'
                })
                writeFileSync(transcript, readFileSync(transcript, 'utf8') + finalLine + '\n', 'utf8')
                timers.push(setTimeout(() => { runState = 'RUN_STATE_IDLE' }, 30))
              }, 340)
            )
            result = { conversationId: convId }
          } else if (req.method === 'conversation_status') {
            result = { runState }
          }
          socket.write(`${JSON.stringify({ id: req.id, ok: true, result })}\n`)
        }
      })
    })
    await new Promise<void>((resolvePromise) => server.listen(spec.socketPath, resolvePromise))

    try {
      const stdoutLines: Array<{ event?: string; run_state?: string; result?: { response?: string } }> = []
      const outcome = await runAntigravityClientSession({
        purpose: 'launch',
        title: 'Active Task Log Heartbeat Test',
        projectName: 'repo',
        prompt: 'Run long tests',
        cwd: repoDir,
        homeDir: home,
        sidecarsBaseDir: sidecarsDir,
        bridgeSocketDir: socketDir,
        antigravityAppDataDir: appDataDir,
        pollTurnIntervalMs: 25,
        heartbeatIntervalMs: 40,
        finalDrainDelayMs: 20,
        maxBackgroundIdleWaitMs: 140,
        signal: AbortSignal.timeout(2_500),
        wakeDesktopApp: async () => undefined,
        onStdoutLine: (line) => stdoutLines.push(JSON.parse(line))
      })
      expect(outcome.ok).toBe(true)
      expect(stdoutLines.at(-1)?.result?.response).toContain('长测试全部通过')
    } finally {
      for (const timer of timers) clearTimeout(timer as ReturnType<typeof setTimeout>)
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
    }
  }, 10_000)
})
