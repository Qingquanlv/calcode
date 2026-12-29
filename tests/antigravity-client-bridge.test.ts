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
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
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
      if (dir) rmSync(dir, { recursive: true, force: true })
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
    expect(existsSync(join(spec.sidecarDir, 'run-bridge.sh'))).toBe(true)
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
    expect(parsed.command).toBe('/bin/sh')
    expect(parsed.args).toEqual(['run-bridge.sh'])
    expect(parsed.restart_policy).toBe('always')

    const uris = parsed.agent_permissions.workspace_uris
    expect(uris).toContain(pathToFileURL(realpathSync(repoRoot)).href)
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
    const fakeAgentApi = join(binDir, 'agentapi')
    const helperJs = join(binDir, 'fake-agentapi.mjs')
    writeFileSync(
      helperJs,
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
      'utf8'
    )
    writeFileSync(
      fakeAgentApi,
      `#!/bin/sh\nexec "${process.execPath}" "${helperJs}" "$@"\n`,
      { mode: 0o755 }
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
        ...process.env,
        CALCODE_BRIDGE_SOCKET: spec.socketPath,
        CALCODE_SIDECAR_ID: spec.sidecarId,
        PATH: `${binDir}:${process.env.PATH ?? ''}`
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
    writeFileSync(join(binDir, 'open'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })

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
            ...process.env,
            NODE_PATH: join(projectRoot, 'node_modules'),
            PATH: `${binDir}:${process.env.PATH ?? ''}`,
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
})
