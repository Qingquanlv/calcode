import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  AgentLauncherService,
  buildCalendarSession
} from '../src/main/services/agent-launcher-service'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import {
  DetachedCliRunner,
  resolveDefaultRunnerScriptPath,
  type DetachedRunMeta
} from '../src/main/services/detached-cli-runner'
import { SettingsStore } from '../src/main/services/settings-store'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'

describe('DetachedCliRunner', () => {
  let rootDir: string
  let runsDir: string
  let binDir: string

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'calcode-detached-runner-'))
    runsDir = join(rootDir, 'runs')
    binDir = join(rootDir, 'bin')
    mkdirSync(runsDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true })
  })

  function writeFakeCli(name: string, scriptBody: string): string {
    const file = join(binDir, name)
    writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o700 })
    return file
  }

  it('resolves out/main/cli-runner.js from a code-split out/main/chunks directory regardless of process cwd', () => {
    const outMainDir = join(rootDir, 'out', 'main')
    const chunksDir = join(outMainDir, 'chunks')
    const unrelatedCwd = join(rootDir, 'unrelated-cwd')
    mkdirSync(chunksDir, { recursive: true })
    mkdirSync(unrelatedCwd, { recursive: true })
    const runnerPath = join(outMainDir, 'cli-runner.js')
    writeFileSync(runnerPath, '// built cli runner\n', 'utf8')

    expect(
      resolveDefaultRunnerScriptPath({
        moduleDir: chunksDir,
        cwd: unrelatedCwd
      })
    ).toBe(runnerPath)
  })

  it('spawns a detached CLI, streams stdout lines, and records atomic exit metadata', async () => {
    const cli = writeFakeCli(
      'echo-cli.js',
      `
      let input = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { input += c; });
      process.stdin.on('end', () => {
        process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'agy-1', got: input.trim() }) + '\\n');
        process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'ok' } }) + '\\n');
      });
      `
    )

    const runner = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const lines: string[] = []
    const handle = runner.startRun({
      purpose: 'launch',
      tool: 'agy',
      executable: cli,
      args: [],
      stdinPayload: 'hello-detached\n',
      cwd: rootDir,
      eventId: 'evt-1'
    })
    handle.onStdoutLine((line) => lines.push(line))

    const finalMeta = await handle.done
    expect(finalMeta.exitCode).toBe(0)
    expect(finalMeta.signal).toBeNull()
    expect(finalMeta.finishedAt).toBeTypeOf('number')
    expect(finalMeta.eventId).toBe('evt-1')
    expect(lines.some((l) => l.includes('"conversation_id":"agy-1"'))).toBe(true)
    expect(lines.some((l) => l.includes('hello-detached'))).toBe(true)
    expect(runner.isAlive(finalMeta)).toBe(false)
  })

  it('keeps the child alive across disconnect() and lets a fresh runner warm-reattach', async () => {
    const cli = writeFakeCli(
      'slow-cli.js',
      `
      process.stdin.resume();
      process.stdout.write('{"event":"init","conversation_id":"agy-reattach"}\\n');
      setTimeout(() => {
        process.stdout.write('{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"继续输出"}}\\n');
      }, 250);
      setTimeout(() => {
        process.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"完成"}}\\n');
        process.exit(0);
      }, 450);
      `
    )

    const runner1 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const handle1 = runner1.startRun({
      purpose: 'launch',
      tool: 'agy',
      executable: cli,
      args: [],
      stdinPayload: 'go\n',
      cwd: rootDir
    })

    // Wait for first line, then disconnect (simulating CalCode quit)
    await new Promise<void>((resolve) => {
      const off = handle1.onStdoutLine((line) => {
        if (line.includes('agy-reattach')) {
          off()
          resolve()
        }
      })
    })
    handle1.disconnect()

    // Simulate brand-new main process reattaching to the still-running detached worker
    const runner2 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const meta = runner2.readMeta(handle1.runId)
    expect(meta).not.toBeNull()
    expect(runner2.isAlive(meta!)).toBe(true)

    const reattached = runner2.attachRun(handle1.runId, { fromStart: true })
    expect(reattached).not.toBeNull()
    const seen: string[] = []
    reattached!.onStdoutLine((line) => seen.push(line))

    const finalMeta = await reattached!.done
    expect(finalMeta.exitCode).toBe(0)
    expect(seen.some((l) => l.includes('agy-reattach'))).toBe(true)
    expect(seen.some((l) => l.includes('继续输出'))).toBe(true)
    expect(seen.some((l) => l.includes('"status":"SUCCESS"'))).toBe(true)
  })

  it('terminates the detached child process group on explicit stop()', async () => {
    const cli = writeFakeCli(
      'sleep-cli.js',
      `
      process.stdin.resume();
      process.stdout.write('started\\n');
      setInterval(() => {}, 1000);
      `
    )

    const runner = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const handle = runner.startRun({
      purpose: 'resume',
      tool: 'codex',
      executable: cli,
      args: [],
      stdinPayload: '',
      cwd: rootDir,
      sessionId: 'sess-stop'
    })

    await new Promise<void>((resolve) => {
      const off = handle.onStdoutLine((line) => {
        if (line.includes('started')) {
          off()
          resolve()
        }
      })
    })

    expect(handle.stop()).toEqual({ ok: true })
    const finalMeta = await handle.done
    expect(finalMeta.finishedAt).toBeTypeOf('number')
    expect(finalMeta.signal === 'SIGTERM' || finalMeta.signal === 'SIGKILL' || finalMeta.exitCode !== 0).toBe(true)
    expect(runner.isAlive(finalMeta)).toBe(false)
  })

  it('rejects stale PID reuse when runner.lock token is missing or mismatched', () => {
    const runner = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const fakeRunDir = join(runsDir, 'stale-run')
    mkdirSync(fakeRunDir, { recursive: true })
    const fakeMeta: DetachedRunMeta = {
      runId: 'stale-run',
      purpose: 'launch',
      tool: 'agy',
      runnerPid: process.pid, // live PID belonging to another process (the test runner itself)
      childPid: process.pid,
      cwd: rootDir,
      startedAt: Date.now() - 60_000,
      finishedAt: null,
      exitCode: null,
      signal: null,
      lockToken: 'expected-token-123'
    }
    writeFileSync(join(fakeRunDir, 'meta.json'), JSON.stringify(fakeMeta))

    // Missing runner.lock -> must NOT consider alive or signal process.pid
    expect(runner.isAlive(fakeMeta)).toBe(false)
    expect(runner.stopRun('stale-run')).toEqual({ ok: false })

    // Mismatched runner.lock -> still must NOT consider alive or signal process.pid
    writeFileSync(join(fakeRunDir, 'runner.lock'), 'wrong-token-999')
    expect(runner.isAlive(fakeMeta)).toBe(false)
    expect(runner.stopRun('stale-run')).toEqual({ ok: false })
  })

  it('reassembles split multi-byte UTF-8 characters and partial NDJSON lines without corruption', async () => {
    const cli = writeFakeCli(
      'utf8-split-cli.js',
      `
      process.stdin.resume();
      const buf = Buffer.from('{"text":"你好世界"}\\n', 'utf8');
      // Split right in the middle of a 3-byte UTF-8 character and across JSON boundaries
      process.stdout.write(buf.subarray(0, 10));
      setTimeout(() => process.stdout.write(buf.subarray(10, 14)), 60);
      setTimeout(() => process.stdout.write(buf.subarray(14)), 120);
      setTimeout(() => process.exit(0), 180);
      `
    )

    const runner = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const lines: string[] = []
    const handle = runner.startRun({
      purpose: 'launch',
      tool: 'agy',
      executable: cli,
      args: [],
      stdinPayload: '',
      cwd: rootDir
    })
    handle.onStdoutLine((line) => lines.push(line))

    const finalMeta = await handle.done
    expect(finalMeta.exitCode).toBe(0)
    expect(lines).toEqual(['{"text":"你好世界"}'])
  })
})

describe('AgentLauncherService detached runner integration & AGY headless guard', () => {
  let rootDir: string
  let runsDir: string
  let binDir: string
  let cache: AppCacheDb
  let settingsStore: SettingsStore

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'calcode-launcher-detached-'))
    runsDir = join(rootDir, 'runs')
    binDir = join(rootDir, 'bin')
    mkdirSync(runsDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    cache = new AppCacheDb(':memory:')
    settingsStore = new SettingsStore(cache)
  })

  afterEach(() => {
    initializeLanguage('system', 'zh-CN')
    cache.close()
    rmSync(rootDir, { recursive: true, force: true })
  })

  function writeFakeCli(name: string, scriptBody: string): string {
    const file = join(binDir, name)
    writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o700 })
    return file
  }

  it('keeps launched CLI alive across disconnectAll() and lets a fresh launcher reattach and capture FirstTurnOutcome', async () => {
    const cli = writeFakeCli(
      'fake-agy.js',
      `
      process.stdin.resume();
      process.stdout.write('{"event":"init","conversation_id":"agy-launch-1"}\\n');
      setTimeout(() => {
        process.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"done-after-restart"}}\\n');
        process.exit(0);
      }, 350);
      `
    )
    settingsStore.saveSettings({ agentCommands: { agy: cli } })

    const runner1 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const launcher1 = new AgentLauncherService({ settingsStore, detachedRunner: runner1 })
    const launched = await launcher1.launchSession({
      tool: 'agy',
      title: 'Detached launch',
      prompt: 'run work',
      cwd: rootDir
    })
    expect(launched.sessionId).toBe('agy-launch-1')
    expect(launched.runId).toBeTruthy()

    // Simulate CalCode quit (disconnect without killing)
    launcher1.disconnectAll()

    // Simulate restarted CalCode reattaching to the still-running detached worker
    const runner2 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const launcher2 = new AgentLauncherService({ settingsStore, detachedRunner: runner2 })
    const attached = launcher2.attachRun({
      runId: launched.runId!,
      tool: 'agy',
      sessionId: launched.sessionId
    })
    expect(attached).not.toBeNull()
    const outcome = await attached!.firstTurnOutcome
    expect(outcome.exitCode).toBe(0)
    expect(outcome.stdoutTail).toContain('done-after-restart')
  })

  it('harvests sessionId after disconnectAll() and allows post-restart cancelSession()', async () => {
    const cli = writeFakeCli(
      'late-id-agy.js',
      `
      process.stdin.resume();
      setTimeout(() => {
        process.stdout.write('{"event":"init","conversation_id":"agy-late-1"}\\n');
      }, 150);
      setInterval(() => {}, 1000);
      `
    )
    settingsStore.saveSettings({ agentCommands: { agy: cli } })

    const runner1 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const handle = runner1.startRun({
      purpose: 'launch',
      tool: 'agy',
      executable: cli,
      args: [],
      stdinPayload: '{"event":"user","message":{"content":"hi"}}\n',
      cwd: rootDir
    })
    handle.disconnect()

    const runner2 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const launcher2 = new AgentLauncherService({ settingsStore, detachedRunner: runner2 })
    const attached = launcher2.attachRun({ runId: handle.runId, tool: 'agy' })
    expect(attached).not.toBeNull()

    const harvestedId = await attached!.sessionIdPromise
    expect(harvestedId).toBe('agy-late-1')

    expect(launcher2.cancelSession('agy', 'agy-late-1')).toEqual({ ok: true })
    const outcome = await attached!.firstTurnOutcome
    expect(outcome.signal === 'SIGTERM' || outcome.signal === 'SIGKILL' || outcome.exitCode !== 0).toBe(true)
  })

  it('persists activeRunId on calendar_event_automation rows via updateCalendarAutomationRuntime', () => {
    const ev = cache.createLocalCalendarEvent({ title: 'Run persistence', startAt: 1000, endAt: 2000 })
    cache.upsertCalendarAutomation(ev.eventId, {
      projectId: null,
      agentTool: 'agy',
      autoCreateSession: true,
      createWorktree: false
    })
    const updated = cache.updateCalendarAutomationRuntime(ev.eventId, {
      status: 'running',
      activeRunId: 'run-abc-123'
    })
    expect(updated?.activeRunId).toBe('run-abc-123')
    const cleared = cache.updateCalendarAutomationRuntime(ev.eventId, { activeRunId: null })
    expect(cleared?.activeRunId).toBeNull()
  })

  it('injects the headless single-turn no-subagent constraint only for AGY CLI in both zh-CN and en', () => {
    const event = {
      eventId: 'evt-agy-guard',
      title: 'Audit repository',
      projectName: 'calcode',
      startAt: 1000,
      endAt: 2000,
      notes: 'Check architecture'
    }
    const zh = buildCalendarSession(event, { tool: 'agy' })
    expect(zh.prompt).toContain('invoke_subagent')
    expect(zh.prompt).toContain('dispatching-parallel-agents')
    expect(zh.prompt).toContain('【执行约束与补充要求】')

    setLanguagePreference('en')
    const en = buildCalendarSession(event, { tool: 'agy' })
    expect(en.prompt).toContain('invoke_subagent')
    expect(en.prompt).toContain('dispatching-parallel-agents')
    expect(en.prompt).toContain('headless single-turn mode')

    for (const tool of ['codex', 'claude-code', 'opencode', 'deepseek-harness'] as const) {
      const built = buildCalendarSession(event, { tool })
      expect(built.prompt).not.toContain('invoke_subagent')
      expect(built.systemPrompt ?? '').not.toContain('invoke_subagent')
    }
  })
})

describe('CalendarSessionScheduler warm-reattach startup reconciliation', () => {
  let rootDir: string
  let runsDir: string
  let binDir: string
  let cache: AppCacheDb
  let settingsStore: SettingsStore

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'calcode-sched-reattach-'))
    runsDir = join(rootDir, 'runs')
    binDir = join(rootDir, 'bin')
    mkdirSync(runsDir, { recursive: true })
    mkdirSync(binDir, { recursive: true })
    cache = new AppCacheDb(':memory:')
    settingsStore = new SettingsStore(cache)
  })

  afterEach(() => {
    cache.close()
    rmSync(rootDir, { recursive: true, force: true })
  })

  function writeFakeCli(name: string, scriptBody: string): string {
    const file = join(binDir, name)
    writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, { mode: 0o700 })
    return file
  }

  it('reattaches a still-running detached automation on startup, supports cancelStartingSession, and skips recoverInterruptedAutomations', async () => {
    const { CalendarSessionScheduler } = await import('../src/main/services/calendar-session-scheduler')
    const cli = writeFakeCli(
      'live-reattach-agy.js',
      `
      process.stdin.resume();
      process.stdout.write('{"event":"init","conversation_id":"agy-live-1"}\\n');
      setInterval(() => {}, 1000);
      `
    )
    settingsStore.saveSettings({ agentCommands: { agy: cli } })

    const ev = cache.createLocalCalendarEvent({ title: 'Live restart task', startAt: 1000, endAt: 2000 })
    cache.upsertCalendarAutomation(ev.eventId, {
      projectId: null,
      agentTool: 'agy',
      autoCreateSession: true,
      createWorktree: false
    })

    const runner1 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const launcher1 = new AgentLauncherService({ settingsStore, detachedRunner: runner1 })
    const sched1 = new CalendarSessionScheduler({
      cache,
      detachedRunner: runner1,
      launchSession: (input) => launcher1.launchSession(input),
      attachRun: (input) => launcher1.attachRun(input),
      cancelLaunchSession: (input) => launcher1.cancelSession(input.tool, input.sessionId)
    })

    const res = await sched1.triggerNow(ev.eventId)
    expect(res.ok).toBe(true)
    const saved = cache.getCalendarAutomation(ev.eventId)!
    expect(saved.activeRunId).toBeTruthy()
    expect(saved.createdSessionId).toBe('agy-live-1')

    // Simulate graceful quit: stop scheduler timers & disconnect launcher without killing CLI
    sched1.stop()
    launcher1.disconnectAll()

    // Simulate fresh startup
    const runner2 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const keepEventIds = new Set(
      cache
        .listCalendarAutomations()
        .filter((a) => {
          if (!a.activeRunId) return false
          const meta = runner2.readMeta(a.activeRunId)
          return Boolean(meta && (runner2.isAlive(meta) || meta.finishedAt !== null))
        })
        .map((a) => a.eventId)
    )
    expect(keepEventIds.has(ev.eventId)).toBe(true)
    const { recoveredRunningSessions } = cache.recoverInterruptedAutomations({ keepEventIds })
    expect(recoveredRunningSessions).toEqual([])

    const launcher2 = new AgentLauncherService({ settingsStore, detachedRunner: runner2 })
    let completedResolve!: (code: number | null) => void
    const completedPromise = new Promise<number | null>((resolve) => {
      completedResolve = resolve
    })
    const sched2 = new CalendarSessionScheduler({
      cache,
      detachedRunner: runner2,
      launchSession: (input) => launcher2.launchSession(input),
      attachRun: (input) => launcher2.attachRun(input),
      cancelLaunchSession: (input) => launcher2.cancelSession(input.tool, input.sessionId),
      onFirstTurnCompleted: (_auto, outcome) => {
        completedResolve(outcome?.exitCode ?? null)
      }
    })

    const reattached = sched2.reattachActiveRuns()
    expect(reattached.reattachedCount).toBe(1)
    expect(sched2.isStartingSession('agy', 'agy-live-1')).toBe(true)

    // Verify #137 cancelStartingSession works after restart!
    expect(sched2.cancelStartingSession('agy', 'agy-live-1')).toEqual({ ok: true })
    await completedPromise
    expect(cache.getCalendarAutomation(ev.eventId)?.activeRunId).toBeNull()
    sched2.stop()
  })

  it('finalizes a detached run that finished while CalCode was closed and falls back to recoverInterruptedAutomations when runner vanished', async () => {
    const { CalendarSessionScheduler } = await import('../src/main/services/calendar-session-scheduler')
    const cli = writeFakeCli(
      'quick-finish-agy.js',
      `
      process.stdin.resume();
      process.stdout.write('{"event":"init","conversation_id":"agy-finished-while-down"}\\n');
      process.stdout.write('{"event":"result","result":{"status":"SUCCESS","response":"finished"}}\\n');
      process.exit(0);
      `
    )
    settingsStore.saveSettings({ agentCommands: { agy: cli } })

    const evFinished = cache.createLocalCalendarEvent({ title: 'Finished during downtime', startAt: 1000, endAt: 2000 })
    cache.upsertCalendarAutomation(evFinished.eventId, {
      projectId: null,
      agentTool: 'agy',
      autoCreateSession: true,
      createWorktree: false
    })
    const runner1 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const handle = runner1.startRun({
      purpose: 'launch',
      tool: 'agy',
      executable: cli,
      args: [],
      stdinPayload: '{"event":"user","message":{"content":"hi"}}\n',
      cwd: rootDir,
      eventId: evFinished.eventId
    })
    await handle.done
    cache.updateCalendarAutomationRuntime(evFinished.eventId, {
      status: 'running',
      runState: 'running',
      activeRunId: handle.runId
    })

    // Also create a vanished (OS reboot) automation whose activeRunId has no meta.json
    const evVanished = cache.createLocalCalendarEvent({ title: 'Vanished after reboot', startAt: 3000, endAt: 4000 })
    cache.upsertCalendarAutomation(evVanished.eventId, {
      projectId: null,
      agentTool: 'agy',
      autoCreateSession: true,
      createWorktree: false
    })
    cache.updateCalendarAutomationRuntime(evVanished.eventId, {
      status: 'running',
      runState: 'running',
      activeRunId: 'missing-run-id-after-reboot'
    })

    const runner2 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const keepEventIds = new Set(
      cache
        .listCalendarAutomations()
        .filter((a) => {
          if (!a.activeRunId) return false
          const meta = runner2.readMeta(a.activeRunId)
          return Boolean(meta && (runner2.isAlive(meta) || meta.finishedAt !== null))
        })
        .map((a) => a.eventId)
    )
    cache.recoverInterruptedAutomations({ keepEventIds })
    expect(cache.getCalendarAutomation(evVanished.eventId)?.status).toBe('interrupted')
    expect(cache.getCalendarAutomation(evVanished.eventId)?.activeRunId).toBeNull()

    const launcher2 = new AgentLauncherService({ settingsStore, detachedRunner: runner2 })
    let verifiedExitCode: number | null = null
    let verifiedSessionId: string | null = null
    const verifiedPromise = new Promise<void>((resolve) => {
      const sched2 = new CalendarSessionScheduler({
        cache,
        detachedRunner: runner2,
        launchSession: (input) => launcher2.launchSession(input),
        attachRun: (input) => launcher2.attachRun(input),
        onFirstTurnCompleted: (auto, outcome) => {
          verifiedSessionId = auto.createdSessionId ?? null
          verifiedExitCode = outcome?.exitCode ?? null
          sched2.stop()
          resolve()
        }
      })
      const reattached = sched2.reattachActiveRuns()
      expect(reattached.reattachedCount).toBe(1)
    })

    await verifiedPromise
    expect(verifiedSessionId).toBe('agy-finished-while-down')
    expect(verifiedExitCode).toBe(0)
    expect(cache.getCalendarAutomation(evFinished.eventId)?.activeRunId).toBeNull()
  })

  it('reattachActiveRuns transitions automation out of running when detached worker finishes without emitting sessionId (Critical #3)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-reattach-nosid-'))
    const runsDir = join(dir, 'cli-runs')
    const runner = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache)

    try {
      const eventId = 'evt-nosid-exit'
      const runId = 'run-nosid-exit'
      const handle = runner.startRun({
        runId,
        purpose: 'launch',
        tool: 'codex',
        executable: process.execPath,
        args: ['-e', 'console.error("fatal before session id"); process.exit(1)'],
        stdinPayload: '',
        cwd: dir,
        eventId
      })
      const meta = await handle.done
      expect(meta.exitCode).toBe(1)

      cache.upsertCalendarAutomation(eventId, {
        projectId: null,
        agentTool: 'codex',
        createWorktree: false,
        autoCreateSession: true
      })
      cache.updateCalendarAutomationRuntime(eventId, {
        status: 'running',
        runState: 'running',
        createdSessionId: null,
        activeRunId: runId
      })

      const launcher = new AgentLauncherService({ settingsStore, detachedRunner: runner })
      const sched = new CalendarSessionScheduler({
        cache,
        detachedRunner: runner,
        launchSession: (input) => launcher.launchSession(input),
        attachRun: (input) => launcher.attachRun(input)
      })

      const { reattachedCount } = sched.reattachActiveRuns()
      expect(reattachedCount).toBe(1)

      await new Promise((r) => setTimeout(r, 250))

      const after = cache.getCalendarAutomation(eventId)
      expect(after?.activeRunId).toBeNull()
      expect(after?.status).toBe('failed')
      expect(after?.runState).toBe('failed')
    } finally {
      cache.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reattachActiveRuns allows cancelPendingLaunch before sessionId arrives (Important #2)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-reattach-cancel-presid-'))
    const runsDir = join(dir, 'cli-runs')
    const runner = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache)

    try {
      const eventId = 'evt-presid-cancel'
      const runId = 'run-presid-cancel'
      const handle = runner.startRun({
        runId,
        purpose: 'launch',
        tool: 'codex',
        executable: process.execPath,
        args: ['-e', 'setTimeout(() => {}, 15000)'],
        stdinPayload: '',
        cwd: dir,
        eventId
      })
      handle.disconnect()

      cache.upsertCalendarAutomation(eventId, {
        projectId: null,
        agentTool: 'codex',
        createWorktree: false,
        autoCreateSession: true
      })
      cache.updateCalendarAutomationRuntime(eventId, {
        status: 'running',
        runState: 'running',
        createdSessionId: null,
        activeRunId: runId
      })

      const launcher = new AgentLauncherService({ settingsStore, detachedRunner: runner })
      const sched = new CalendarSessionScheduler({
        cache,
        detachedRunner: runner,
        launchSession: (input) => launcher.launchSession(input),
        attachRun: (input) => launcher.attachRun(input),
        cancelLaunchSession: ({ tool, sessionId }) => launcher.cancelSession(tool, sessionId)
      })

      sched.reattachActiveRuns()
      const cancelRes = sched.cancelPendingLaunch(eventId, 'manual_stop')
      expect(cancelRes.ok).toBe(true)
      expect(cancelRes.cancelRequested).toBe(true)

      const attached = runner.attachRun(runId)
      const doneMeta = await attached!.done
      expect(doneMeta.finishedAt).not.toBeNull()
    } finally {
      cache.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
