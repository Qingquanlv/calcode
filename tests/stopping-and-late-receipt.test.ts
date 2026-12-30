import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFakeNodeCli } from './helpers/fake-cli'
import { AppCacheDb } from '../src/main/db/app-cache'
import type { AgentAdapter } from '../src/main/adapters/types'
import {
  AgentLauncherService,
  type LaunchAgentSessionInput,
  type LaunchAgentSessionResult
} from '../src/main/services/agent-launcher-service'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { GithubAutomationService } from '../src/main/services/github-automation-service'
import { createGitWorktree } from '../src/main/services/project-git-service'
import { SettingsStore } from '../src/main/services/settings-store'
import { TaskDeliveryVerifier } from '../src/main/services/task-delivery-verifier'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { setLanguagePreference } from '../src/shared/i18n'
import type {
  SessionIndexItem,
  SessionRuntimeState,
  StopSubtaskResult,
  SubtaskDeliverySnapshot,
  ToolType
} from '../src/shared/types'
import { partitionExecutionQueue } from '../src/renderer/src/utils/automation-events'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createTempRepo(): string {
  const repoDir = makeTempDir('calcode-issue43-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'README.md'), '# issue 43 test\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
  return repoDir
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for condition')
    }
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

afterEach(() => {
  setLanguagePreference('system')
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('Issue #43: stop starting subtask, late session receipt auto-stop, and stopping UI', () => {
  it('dispatches cancel during startup, renders stopping UI with usable controls, auto-stops late session receipt, and leaves zero ghost occupancy', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-issue43-wt-')
    const project = db.upsertProjectByPath(repoDir, 'demo-repo')
    const baseNow = 1_766_300_000_000
    db.saveGithubAutomationConfig({ maxGlobalRunning: 1, maxPerRepoRunning: 1 })

    let resolveFirstLaunch!: (res: LaunchAgentSessionResult) => void
    let firstLaunchStarted = false
    const launchCalls: LaunchAgentSessionInput[] = []
    const unfinishedTurn1 = new Promise<void>(() => {
      // Simulates an agent CLI whose Turn 1 has not finished when a late receipt arrives.
    })

    const launchSession = vi.fn((input: LaunchAgentSessionInput) => {
      launchCalls.push(input)
      if (launchCalls.length === 1) {
        firstLaunchStarted = true
        return new Promise<LaunchAgentSessionResult>((resolve) => {
          resolveFirstLaunch = resolve
        })
      }
      return Promise.resolve({
        tool: input.tool,
        sessionId: `normal-sess-${launchCalls.length}`,
        firstTurnDone: Promise.resolve()
      })
    })

    const cancelPendingLaunchSpy = vi.fn(() => ({ ok: true, confirmed: false }))
    const cancelLaunchSessionSpy = vi.fn(() => ({ ok: true }))
    const cancelSessionMessageSpy = vi.fn(() => ({ ok: true }))
    const sendNotificationSpy = vi.fn()
    const infoLogSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined)

    let schedulerRef!: CalendarSessionScheduler
    const workTaskService = new WorkTaskService({
      cache: db,
      now: () => baseNow,
      cancelSessionMessage: cancelSessionMessageSpy,
      cancelLaunchSession: cancelLaunchSessionSpy,
      cancelPendingLaunch: (input) => schedulerRef.cancelPendingLaunch(input.eventId, input.reason)
    })

    const scheduler = new CalendarSessionScheduler({
      cache: db,
      now: () => baseNow,
      createWorktree: (input) => createGitWorktree({ ...input, worktreesRoot: wtRoot }),
      launchSession,
      cancelPendingLaunch: cancelPendingLaunchSpy,
      cancelLaunchSession: cancelLaunchSessionSpy,
      cancelSessionMessage: cancelSessionMessageSpy,
      sendNotification: sendNotificationSpy
    })
    schedulerRef = scheduler

    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService
    })
    const githubService = new GithubAutomationService({
      cache: db,
      getBackgroundRunningCount: () => scheduler.backgroundRunningCount,
      dispatchTriggerBatch: vi.fn(async () => ({ ok: true, action: 'created' as const, calendarEventIds: [] })),
      ghExecFn: vi.fn(async () => ({ ok: false, stdout: '', stderr: 'no gh' }))
    })

    try {
      // 1. Create immediate subtask with isolated Worktree and start tick()
      const created = workTaskService.createScheduledTask({
        title: 'Startup cancel race',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: baseNow,
        endAt: baseNow + 45 * 60_000
      })

      const tickPromise = scheduler.tick()
      await waitForCondition(() => firstLaunchStarted)

      // Worktree exists on disk, automation is `running`, and CLI has NOT returned a session ID yet
      const duringStart = db.getCalendarAutomation(created.event.eventId)!
      expect(duringStart.status).toBe('running')
      expect(duringStart.createdSessionId).toBeNull()
      expect(duringStart.worktreePath && existsSync(duringStart.worktreePath)).toBe(true)

      // 2. Click "Stop" while starting (before CLI returns session ID)
      const stopRes = await workTaskService.stopSubtask(created.event.eventId, 'manual_stop')
      expect(stopRes).toMatchObject({
        ok: true,
        state: 'stopping',
        cancelRequested: true,
        confirmed: false
      })
      expect(cancelPendingLaunchSpy).toHaveBeenCalledTimes(1)
      expect(cancelPendingLaunchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          eventId: created.event.eventId,
          tool: 'codex',
          worktreePath: duringStart.worktreePath,
          reason: 'manual_stop'
        })
      )
      expect(
        infoLogSpy.mock.calls.some((args) =>
          String(args[0]).includes('requesting stop for starting subtask')
        )
      ).toBe(true)

      const { SubtaskDeliveryBar, formatStopSubtaskFeedback } = await vi.importActual<{
        SubtaskDeliveryBar: ComponentType<{
          eventId: string
          visible: boolean
          initialSnapshot?: SubtaskDeliverySnapshot | null
          initialFeedback?: { kind: 'ok' | 'error'; text: string } | null
        }>
        formatStopSubtaskFeedback: (res: StopSubtaskResult) => { kind: 'ok' | 'error'; text: string }
      }>('../src/renderer/src/components/SubtaskDeliveryBar')

      // Feedback must NOT falsely claim "已停止并取消该任务" while unconfirmed
      setLanguagePreference('zh-CN')
      const feedbackZh = formatStopSubtaskFeedback(stopRes)
      expect(feedbackZh).toEqual({ kind: 'ok', text: '已下发停止请求，正在停止中' })
      expect(feedbackZh.text).not.toContain('已停止并取消该任务')

      // Persisted state is `stopping` (not closed yet)
      const stoppingAuto = db.getCalendarAutomation(created.event.eventId)!
      expect(stoppingAuto.runState).toBe('stopping')
      expect(stoppingAuto.closedAt).toBeNull()
      expect(stoppingAuto.autoCreateSession).toBe(false)

      // 3. Delivery bar in stopping state: shows 「停止中」 and keeps usable actions
      const stoppingSnapshot = await verifier.inspectDelivery(created.event.eventId)
      expect(stoppingSnapshot).not.toBeNull()

      const barHtmlZh = renderToStaticMarkup(
        createElement(SubtaskDeliveryBar, {
          eventId: created.event.eventId,
          visible: true,
          initialSnapshot: stoppingSnapshot,
          initialFeedback: feedbackZh
        })
      )
      expect(barHtmlZh).toContain('停止中')
      expect(barHtmlZh).toContain('核验')
      expect(barHtmlZh).toContain('重试停止')
      expect(barHtmlZh).not.toContain('已停止并取消该任务')

      const stoppingQueueSnap = await githubService.getSnapshot()
      expect(
        stoppingQueueSnap.executions.some(
          (ex) => ex.eventId === created.event.eventId && ex.automation.runState === 'stopping'
        )
      ).toBe(true)

      setLanguagePreference('en')
      const barHtmlEn = renderToStaticMarkup(
        createElement(SubtaskDeliveryBar, {
          eventId: created.event.eventId,
          visible: true,
          initialSnapshot: stoppingSnapshot,
          initialFeedback: formatStopSubtaskFeedback(stopRes)
        })
      )
      expect(barHtmlEn).toContain('Stopping')
      expect(barHtmlEn).toContain('Retry stop')
      expect(barHtmlEn).not.toMatch(/\p{Script=Han}/u)
      setLanguagePreference('zh-CN')

      // 4. Delayed CLI now returns a late session ID whose Turn 1 has not finished
      resolveFirstLaunch({
        tool: 'codex',
        sessionId: 'late-sess-43',
        firstTurnDone: unfinishedTurn1
      })
      await tickPromise

      // Late session must be stopped immediately and never bound, notified, or reverted to running
      expect(cancelLaunchSessionSpy).toHaveBeenCalledWith({
        tool: 'codex',
        sessionId: 'late-sess-43'
      })
      expect(cancelSessionMessageSpy).toHaveBeenCalledWith({
        tool: 'codex',
        sessionId: 'late-sess-43'
      })
      expect(sendNotificationSpy).not.toHaveBeenCalled()

      const afterLateReceipt = db.getCalendarAutomation(created.event.eventId)!
      expect(afterLateReceipt.runState).toBe('cancelled')
      expect(afterLateReceipt.status).toBe('pending')
      expect(afterLateReceipt.closedAt).not.toBeNull()
      expect(afterLateReceipt.createdSessionId).toBeNull()

      const taskKey = db.getTaskKeyForEvent(created.event.eventId)!
      expect(db.getBindingsForTask(taskKey)).toEqual([])

      // 5. Real-time queue and running slot occupancy must drop to 0 (no ghost occupancy)
      expect(scheduler.backgroundRunningCount).toBe(0)
      expect(scheduler.isStartingSession('codex', 'late-sess-43')).toBe(false)
      const snapAfterCancel = await githubService.getSnapshot()
      expect(snapAfterCancel.queue.runningGlobal).toBe(0)
      expect(snapAfterCancel.queue.queuedGlobal).toBe(0)
      expect(partitionExecutionQueue(snapAfterCancel.executions, baseNow).active).toHaveLength(0)

      // 6. A new immediate subtask with maxGlobalRunning=1 must start right away (no ghost slot leak)
      const second = workTaskService.createScheduledTask({
        title: 'Next task after cancelled launch',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: baseNow + 1_000,
        endAt: baseNow + 46 * 60_000
      })
      await scheduler.tick()
      expect(launchSession).toHaveBeenCalledTimes(2)
      expect(db.getCalendarAutomation(second.event.eventId)).toMatchObject({
        status: 'created',
        runState: 'running',
        createdSessionId: 'normal-sess-2'
      })
    } finally {
      scheduler.stop()
      githubService.stop()
      verifier.stop()
      db.close()
    }
  })

  it('auto-stops late session receipt when tag tasks were already cancelled via stopTagTasks', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-issue43-parent-wt-')
    const project = db.upsertProjectByPath(repoDir, 'parent-repo')
    const baseNow = 1_766_300_100_000
    db.saveGithubAutomationConfig({ maxGlobalRunning: 1, maxPerRepoRunning: 1 })

    let resolveLaunch!: (res: LaunchAgentSessionResult) => void
    let launchEntered = false
    const neverDone = new Promise<void>(() => undefined)

    const cancelLaunchSessionSpy = vi.fn(() => ({ ok: true }))
    const cancelSessionMessageSpy = vi.fn(() => ({ ok: true }))
    const sendNotificationSpy = vi.fn()

    let schedulerRef!: CalendarSessionScheduler
    const workTaskService = new WorkTaskService({
      cache: db,
      now: () => baseNow,
      cancelLaunchSession: cancelLaunchSessionSpy,
      cancelSessionMessage: cancelSessionMessageSpy,
      cancelPendingLaunch: (input) => schedulerRef.cancelPendingLaunch(input.eventId, input.reason)
    })

    const scheduler = new CalendarSessionScheduler({
      cache: db,
      tagSharedBaseDir: makeTempDir('calcode-late-receipt-shared-'),
      now: () => baseNow,
      createWorktree: (input) => createGitWorktree({ ...input, worktreesRoot: wtRoot }),
      launchSession: vi.fn(() => {
        launchEntered = true
        return new Promise<LaunchAgentSessionResult>((resolve) => {
          resolveLaunch = resolve
        })
      }),
      cancelLaunchSession: cancelLaunchSessionSpy,
      cancelSessionMessage: cancelSessionMessageSpy,
      sendNotification: sendNotificationSpy
    })
    schedulerRef = scheduler

    const githubService = new GithubAutomationService({
      cache: db,
      getBackgroundRunningCount: () => scheduler.backgroundRunningCount,
      dispatchTriggerBatch: vi.fn(async () => ({ ok: true, action: 'created' as const, calendarEventIds: [] })),
      ghExecFn: vi.fn(async () => ({ ok: false, stdout: '', stderr: 'no gh' }))
    })

    try {
      const tag = db.upsertTag({ name: 'Parent Cancel Tag', projectId: project.id })
      const created = workTaskService.createScheduledTask({
        title: 'Parent Cancel Task',
        tagId: tag.id,
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: baseNow,
        endAt: baseNow + 30 * 60_000
      })

      const tickPromise = scheduler.tick()
      await waitForCondition(() => launchEntered)

      // Cancel tag tasks while CLI launch is in-flight
      const stopTaskRes = await workTaskService.stopTagTasks(tag.id, 'parent_cancelled')
      expect(stopTaskRes).toMatchObject({ ok: true, stoppedSubtasks: 0, stoppingSubtasks: 1 })
      expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('stopping')

      // Late session receipt arrives after cancellation
      resolveLaunch({
        tool: 'codex',
        sessionId: 'late-parent-sess',
        firstTurnDone: neverDone
      })
      await tickPromise

      expect(cancelLaunchSessionSpy).toHaveBeenCalledWith({
        tool: 'codex',
        sessionId: 'late-parent-sess'
      })
      expect(sendNotificationSpy).not.toHaveBeenCalled()
      expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
        status: 'pending',
        runState: 'cancelled',
        createdSessionId: null
      })
      expect(scheduler.backgroundRunningCount).toBe(0)
      const snapshot = await githubService.getSnapshot()
      expect(snapshot.queue.runningGlobal).toBe(0)
      expect(partitionExecutionQueue(snapshot.executions, baseNow).active).toHaveLength(0)
    } finally {
      scheduler.stop()
      githubService.stop()
      db.close()
    }
  })

  it('kills an in-flight real subprocess CLI before session ID emission without marking interrupted or leaking slots', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-issue43-proc-wt-')
    const binDir = makeTempDir('calcode-issue43-bin-')
    const markerFile = join(binDir, 'started.txt')

    // Simulated CLI: writes marker immediately, delays emitting session ID, then keeps Turn 1 running.
    const fakeCli = writeFakeNodeCli(
      binDir,
      'fake-codex',
      [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(markerFile)}, "started\\n");`,
        'setTimeout(() => {',
        '  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "should-never-bind" }) + "\\n");',
        '}, 5000);',
        'setTimeout(() => {}, 30000);'
      ].join('\n')
    )

    const settingsStore = new SettingsStore(db)
    settingsStore.saveSettings({ agentCommands: { codex: fakeCli } })
    const launcher = new AgentLauncherService({ cache: db, settingsStore })
    const project = db.upsertProjectByPath(repoDir, 'proc-repo')
    const baseNow = 1_766_300_200_000
    db.saveGithubAutomationConfig({ maxGlobalRunning: 1, maxPerRepoRunning: 1 })

    let schedulerRef!: CalendarSessionScheduler
    const workTaskService = new WorkTaskService({
      cache: db,
      now: () => baseNow,
      cancelLaunchSession: (input) => launcher.cancelSession(input.tool, input.sessionId),
      cancelPendingLaunch: (input) => schedulerRef.cancelPendingLaunch(input.eventId, input.reason)
    })

    const scheduler = new CalendarSessionScheduler({
      cache: db,
      now: () => baseNow,
      createWorktree: (input) => createGitWorktree({ ...input, worktreesRoot: wtRoot }),
      launchSession: (input) => launcher.launchSession(input),
      cancelPendingLaunch: (input) => launcher.cancelPendingLaunch(input.launchKey),
      cancelLaunchSession: (input) => launcher.cancelSession(input.tool, input.sessionId)
    })
    schedulerRef = scheduler

    const githubService = new GithubAutomationService({
      cache: db,
      getBackgroundRunningCount: () => scheduler.backgroundRunningCount,
      dispatchTriggerBatch: vi.fn(async () => ({ ok: true, action: 'created' as const, calendarEventIds: [] })),
      ghExecFn: vi.fn(async () => ({ ok: false, stdout: '', stderr: 'no gh' }))
    })

    let tickPromise: Promise<void> | undefined
    try {
      const created = workTaskService.createScheduledTask({
        title: 'Real Subprocess Stop Test',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: baseNow,
        endAt: baseNow + 30 * 60_000
      })

      tickPromise = scheduler.tick()
      await waitForCondition(() => existsSync(markerFile))

      const stopRes = await workTaskService.stopSubtask(created.event.eventId, 'manual_stop')
      expect(stopRes).toMatchObject({
        ok: true,
        state: 'stopping',
        cancelRequested: true,
        confirmed: false
      })

      await tickPromise

      const finalAuto = db.getCalendarAutomation(created.event.eventId)!
      expect(finalAuto.runState).toBe('cancelled')
      expect(finalAuto.status).toBe('pending')
      expect(finalAuto.createdSessionId).toBeNull()
      expect(finalAuto.closedAt).not.toBeNull()
      expect(scheduler.backgroundRunningCount).toBe(0)
      const snapshot = await githubService.getSnapshot()
      expect(snapshot.queue.runningGlobal).toBe(0)
    } finally {
      launcher.stopAll()
      scheduler.stop()
      githubService.stop()
      await tickPromise?.catch(() => {})
      db.close()
    }
  })

  it('kills a real subprocess CLI that traps SIGTERM and emits a late session ID receipt after stop', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-issue43-trap-wt-')
    const binDir = makeTempDir('calcode-issue43-trap-bin-')
    const markerFile = join(binDir, 'trap-started.txt')

    // Simulated CLI traps SIGTERM, emits a late thread.started receipt, then exits.
    const fakeCli = writeFakeNodeCli(
      binDir,
      'fake-codex-trap',
      [
        'const fs = require("node:fs");',
        'process.on("SIGTERM", () => {',
        '  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "late-trapped-sess" }) + "\\n", () => process.exit(0));',
        '});',
        `fs.writeFileSync(${JSON.stringify(markerFile)}, "started\\n");`,
        'setInterval(() => {}, 100);'
      ].join('\n')
    )

    const settingsStore = new SettingsStore(db)
    settingsStore.saveSettings({ agentCommands: { codex: fakeCli } })
    const launcher = new AgentLauncherService({ cache: db, settingsStore })
    const project = db.upsertProjectByPath(repoDir, 'trap-repo')
    const baseNow = 1_766_300_250_000
    db.saveGithubAutomationConfig({ maxGlobalRunning: 1, maxPerRepoRunning: 1 })
    const sendNotification = vi.fn()

    let schedulerRef!: CalendarSessionScheduler
    const workTaskService = new WorkTaskService({
      cache: db,
      now: () => baseNow,
      cancelLaunchSession: (input) => launcher.cancelSession(input.tool, input.sessionId),
      cancelPendingLaunch: (input) => schedulerRef.cancelPendingLaunch(input.eventId, input.reason)
    })

    const scheduler = new CalendarSessionScheduler({
      cache: db,
      now: () => baseNow,
      createWorktree: (input) => createGitWorktree({ ...input, worktreesRoot: wtRoot }),
      launchSession: (input) => launcher.launchSession(input),
      cancelPendingLaunch: (input) => launcher.cancelPendingLaunch(input.launchKey),
      cancelLaunchSession: (input) => launcher.cancelSession(input.tool, input.sessionId),
      sendNotification
    })
    schedulerRef = scheduler

    const githubService = new GithubAutomationService({
      cache: db,
      getBackgroundRunningCount: () => scheduler.backgroundRunningCount,
      dispatchTriggerBatch: vi.fn(async () => ({ ok: true, action: 'created' as const, calendarEventIds: [] })),
      ghExecFn: vi.fn(async () => ({ ok: false, stdout: '', stderr: 'no gh' }))
    })

    let tickPromise: Promise<void> | undefined
    try {
      const created = workTaskService.createScheduledTask({
        title: 'Trapped SIGTERM Late Receipt',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: baseNow,
        endAt: baseNow + 30 * 60_000
      })

      tickPromise = scheduler.tick()
      await waitForCondition(() => existsSync(markerFile))

      const stopRes = await workTaskService.stopSubtask(created.event.eventId, 'manual_stop')
      expect(stopRes).toMatchObject({ ok: true, state: 'stopping', cancelRequested: true, confirmed: false })

      await tickPromise

      expect(sendNotification).not.toHaveBeenCalled()
      expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
        status: 'pending',
        runState: 'cancelled',
        createdSessionId: null
      })
      expect(scheduler.backgroundRunningCount).toBe(0)
      const snapshot = await githubService.getSnapshot()
      expect(snapshot.queue.runningGlobal).toBe(0)
    } finally {
      launcher.stopAll()
      scheduler.stop()
      githubService.stop()
      await tickPromise?.catch(() => {})
      db.close()
    }
  })

  it('preserves normal launch, queueing, occupancy counting, and recovers stopping state on restart', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-issue43-normal-wt-')
    const project = db.upsertProjectByPath(repoDir, 'normal-repo')
    const baseNow = 1_766_300_300_000
    db.saveGithubAutomationConfig({ maxGlobalRunning: 1, maxPerRepoRunning: 1 })

    let finishFirstTurn!: () => void
    const firstTurnDone = new Promise<void>((resolve) => {
      finishFirstTurn = resolve
    })
    let launchIdx = 0

    const workTaskService = new WorkTaskService({ cache: db, now: () => baseNow })
    const scheduler = new CalendarSessionScheduler({
      cache: db,
      now: () => baseNow,
      createWorktree: (input) => createGitWorktree({ ...input, worktreesRoot: wtRoot }),
      launchSession: vi.fn(async (input) => {
        launchIdx += 1
        return {
          tool: input.tool,
          sessionId: `ok-sess-${launchIdx}`,
          firstTurnDone: launchIdx === 1 ? firstTurnDone : Promise.resolve()
        }
      })
    })
    const githubService = new GithubAutomationService({
      cache: db,
      getBackgroundRunningCount: () => scheduler.backgroundRunningCount,
      dispatchTriggerBatch: vi.fn(async () => ({ ok: true, action: 'created' as const, calendarEventIds: [] })),
      ghExecFn: vi.fn(async () => ({ ok: false, stdout: '', stderr: 'no gh' }))
    })

    try {
      const first = workTaskService.createScheduledTask({
        title: 'Normal First',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: baseNow,
        endAt: baseNow + 30 * 60_000
      })
      const second = workTaskService.createScheduledTask({
        title: 'Normal Queued Second',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: baseNow + 1_000,
        endAt: baseNow + 31 * 60_000
      })

      await scheduler.tick()
      expect(db.getCalendarAutomation(first.event.eventId)).toMatchObject({
        status: 'created',
        runState: 'running',
        createdSessionId: 'ok-sess-1'
      })
      expect(db.getCalendarAutomation(second.event.eventId)?.status).toBe('queued')
      expect(scheduler.backgroundRunningCount).toBe(1)

      const busySnap = await githubService.getSnapshot()
      expect(busySnap.queue.runningGlobal).toBe(1)
      expect(busySnap.queue.queuedGlobal).toBe(1)

      // Release Turn 1 -> occupancy drops to 0, second task launches on next tick
      finishFirstTurn()
      await firstTurnDone
      await waitForCondition(() => scheduler.backgroundRunningCount === 0)
      await scheduler.tick()

      expect(db.getCalendarAutomation(second.event.eventId)).toMatchObject({
        status: 'created',
        runState: 'running',
        createdSessionId: 'ok-sess-2'
      })

      // Restart recovery finalizes any lingering `stopping` record cleanly to `cancelled`
      const lingering = workTaskService.createScheduledTask({
        title: 'Lingering Stopping Task',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false,
        launchMode: 'immediate'
      })
      db.updateCalendarAutomationRuntime(lingering.event.eventId, {
        status: 'running',
        runState: 'stopping',
        closedReason: 'manual_stop'
      })
      const { recoveredRunningSessions } = db.recoverInterruptedAutomations()
      expect(recoveredRunningSessions.map((r) => r.eventId)).not.toContain(lingering.event.eventId)
      expect(db.getCalendarAutomation(lingering.event.eventId)).toMatchObject({
        status: 'pending',
        runState: 'cancelled',
        closedReason: 'manual_stop'
      })
    } finally {
      scheduler.stop()
      githubService.stop()
      db.close()
    }
  })

  it('Bug 1: never leaves stale cancelledLaunches or cancelledLaunchKeys after idle/preparing stop so retries succeed', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-bug1-wt-')
    const binDir = makeTempDir('calcode-bug1-bin-')
    const fakeCli = writeFakeNodeCli(
      binDir,
      'fake-codex-ok',
      'console.log(JSON.stringify({ type: "thread.started", thread_id: "retry-ok-sess" }));'
    )

    const settingsStore = new SettingsStore(db)
    settingsStore.saveSettings({ agentCommands: { codex: fakeCli } })
    const launcher = new AgentLauncherService({ cache: db, settingsStore })
    const project = db.upsertProjectByPath(repoDir, 'bug1-repo')
    // Keep a fixed timestamp to prove same-launchKey retry is never poisoned by stale cancelledLaunchKeys.
    const fixedNow = 1_766_300_400_000
    db.saveGithubAutomationConfig({ maxGlobalRunning: 2, maxPerRepoRunning: 2 })

    let releaseWorktree!: () => void
    let wtEntered = false
    let wtAttempt = 0
    const worktreeGate = new Promise<void>((resolve) => {
      releaseWorktree = resolve
    })

    let schedulerRef!: CalendarSessionScheduler
    const workTaskService = new WorkTaskService({
      cache: db,
      now: () => fixedNow,
      cancelLaunchSession: (input) => launcher.cancelSession(input.tool, input.sessionId),
      cancelPendingLaunch: (input) => schedulerRef.cancelPendingLaunch(input.eventId, input.reason)
    })
    const scheduler = new CalendarSessionScheduler({
      cache: db,
      now: () => fixedNow,
      createWorktree: async (input) => {
        wtAttempt += 1
        if (wtAttempt === 1) {
          wtEntered = true
          await worktreeGate
        }
        return createGitWorktree({ ...input, worktreesRoot: wtRoot })
      },
      launchSession: (input) => launcher.launchSession(input),
      cancelPendingLaunch: (input) => launcher.cancelPendingLaunch(input.launchKey),
      cancelLaunchSession: (input) => launcher.cancelSession(input.tool, input.sessionId)
    })
    schedulerRef = scheduler

    try {
      // Part A: Stop an idle/queued subtask (never launched) -> cancelPendingLaunch must not poison retries
      const idleSub = workTaskService.createScheduledTask({
        title: 'Bug 1 Idle Retry',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false,
        launchMode: 'scheduled',
        startAt: fixedNow + 60_000,
        endAt: fixedNow + 3_600_000
      })
      const idleCancel = scheduler.cancelPendingLaunch(idleSub.event.eventId, 'manual_stop')
      expect(idleCancel).toEqual({ ok: false, cancelRequested: false, confirmed: true })
      const idleStop = await workTaskService.stopSubtask(idleSub.event.eventId, 'manual_stop')
      expect(idleStop).toMatchObject({ ok: true, state: 'cancelled', confirmed: true })

      const idleRetry = await scheduler.triggerNow(idleSub.event.eventId)
      expect(idleRetry.ok).toBe(true)
      expect(db.getCalendarAutomation(idleSub.event.eventId)).toMatchObject({
        status: 'created',
        createdSessionId: 'retry-ok-sess'
      })

      // Part B: Stop during `preparing` (never calls launchSession) -> retry with identical fixedNow succeeds
      const prepSub = workTaskService.createScheduledTask({
        title: 'Bug 1 Preparing Retry',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: fixedNow,
        endAt: fixedNow + 3_600_000
      })

      const tickPromise = scheduler.tick()
      await waitForCondition(() => wtEntered)
      expect(db.getCalendarAutomation(prepSub.event.eventId)?.status).toBe('preparing')

      const prepStop = await workTaskService.stopSubtask(prepSub.event.eventId, 'manual_stop')
      expect(prepStop).toMatchObject({
        ok: true,
        state: 'stopping',
        cancelRequested: true,
        confirmed: false
      })

      releaseWorktree()
      await tickPromise
      expect(db.getCalendarAutomation(prepSub.event.eventId)).toMatchObject({
        status: 'pending',
        runState: 'cancelled',
        createdSessionId: null
      })

      // Retry with the exact same eventId & fixedNow (same launchKey): must launch cleanly!
      const prepRetry = await scheduler.triggerNow(prepSub.event.eventId)
      expect(prepRetry.ok).toBe(true)
      expect(db.getCalendarAutomation(prepSub.event.eventId)).toMatchObject({
        status: 'created',
        runState: 'running',
        createdSessionId: 'retry-ok-sess'
      })
    } finally {
      launcher.stopAll()
      scheduler.stop()
      db.close()
    }
  })

  it('Bug 2: holds Turn-1 concurrency and repo slot until child process actually exits', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-bug2-wt-')
    const project = db.upsertProjectByPath(repoDir, 'bug2-repo')
    const baseNow = 1_766_300_500_000
    db.saveGithubAutomationConfig({ maxGlobalRunning: 1, maxPerRepoRunning: 1 })

    let resolveTurn1!: () => void
    const turn1Done = new Promise<void>((resolve) => {
      resolveTurn1 = resolve
    })
    let launchCount = 0
    const cancelLaunchSpy = vi.fn(() => ({ ok: true }))

    const scheduler = new CalendarSessionScheduler({
      cache: db,
      now: () => baseNow,
      createWorktree: (input) => createGitWorktree({ ...input, worktreesRoot: wtRoot }),
      launchSession: vi.fn(async (input) => {
        launchCount += 1
        return {
          tool: input.tool,
          sessionId: `turn1-sess-${launchCount}`,
          firstTurnDone: launchCount === 1 ? turn1Done : Promise.resolve()
        }
      }),
      cancelLaunchSession: cancelLaunchSpy
    })
    const workTaskService = new WorkTaskService({
      cache: db,
      now: () => baseNow,
      cancelLaunchSession: cancelLaunchSpy,
      cancelPendingLaunch: (input) => scheduler.cancelPendingLaunch(input.eventId, input.reason),
      isSessionBusy: (tool, id) => scheduler.isStartingSession(tool, id),
      waitForSessionIdle: (tool, id, timeoutMs) => scheduler.waitForStartingSession(tool, id, timeoutMs)
    })

    try {
      const first = workTaskService.createScheduledTask({
        title: 'Turn 1 Active Subtask',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: baseNow,
        endAt: baseNow + 3_600_000
      })
      const second = workTaskService.createScheduledTask({
        title: 'Queued Subtask Waiting For Exit',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: baseNow + 1_000,
        endAt: baseNow + 3_601_000
      })

      await scheduler.tick()
      expect(scheduler.backgroundRunningCount).toBe(1)
      expect(scheduler.isStartingSession('codex', 'turn1-sess-1')).toBe(true)
      expect(db.getCalendarAutomation(second.event.eventId)?.status).toBe('queued')

      // Request cancellation on Turn 1 directly: slot MUST remain held until process actually exits!
      const cancelRes = scheduler.cancelPendingLaunch(first.event.eventId, 'manual_stop')
      expect(cancelRes).toEqual({ ok: true, cancelRequested: true, confirmed: false })
      expect(scheduler.backgroundRunningCount).toBe(1)
      expect(scheduler.isStartingSession('codex', 'turn1-sess-1')).toBe(true)

      // Ticking before exit must NOT launch the second subtask
      await scheduler.tick()
      expect(launchCount).toBe(1)
      expect(db.getCalendarAutomation(second.event.eventId)?.status).toBe('queued')

      // Now stopSubtask awaits actual exit; slot releases only once resolveTurn1 fires
      const stopPromise = workTaskService.stopSubtask(first.event.eventId, 'manual_stop')
      await new Promise((resolve) => setTimeout(resolve, 25))
      expect(scheduler.backgroundRunningCount).toBe(1)
      expect(db.getCalendarAutomation(first.event.eventId)?.runState).toBe('stopping')

      resolveTurn1()
      const stopRes = await stopPromise
      expect(stopRes).toMatchObject({ ok: true, state: 'cancelled', confirmed: true })
      expect(scheduler.backgroundRunningCount).toBe(0)
      expect(scheduler.isStartingSession('codex', 'turn1-sess-1')).toBe(false)

      // Next tick now cleanly launches the queued second subtask
      await scheduler.tick()
      expect(launchCount).toBe(2)
      expect(db.getCalendarAutomation(second.event.eventId)).toMatchObject({
        status: 'created',
        createdSessionId: 'turn1-sess-2'
      })
      await scheduler.waitForStartingSession('codex', 'turn1-sess-2')
      expect(scheduler.backgroundRunningCount).toBe(0)
    } finally {
      scheduler.stop()
      db.close()
    }
  })

  it('Bug 3: treats runState=stopping as blocking across WorkTaskService, BoardOrchestrator, and SubtaskDeliveryBar', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const project = db.upsertProjectByPath(repoDir, 'bug3-repo')
    const baseNow = 1_766_300_600_000
    const settingsStore = new SettingsStore(db)
    const workTaskService = new WorkTaskService({ cache: db, now: () => baseNow })

    const mkEmptyAdapter = (tool: ToolType): AgentAdapter => ({
      tool,
      async listSessions() {
        return { items: [] }
      },
      async loadSessionState() {
        return null
      },
      getWatchTarget() {
        return null
      }
    })

    try {
      const created = workTaskService.createScheduledTask({
        title: 'Bug 3 Stopping Guard',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false,
        launchMode: 'immediate',
        startAt: baseNow,
        endAt: baseNow + 3_600_000
      })
      db.updateCalendarAutomationRuntime(created.event.eventId, {
        status: 'created',
        runState: 'stopping',
        createdSessionId: 'bug3-sess-1',
        closedReason: 'manual_stop',
        closedAt: null
      })
      const taskKey = db.getTaskKeyForEvent(created.event.eventId)!
      db.addManualBinding(taskKey, 'codex', 'bug3-sess-1')

      const stoppingAuto = db.getCalendarAutomation(created.event.eventId)!
      expect(await workTaskService.isSubtaskRunning(stoppingAuto)).toBe(true)

      // WorkTaskService.completeSubtask must reject stopping even with stopBeforeComplete/pr_merged
      const completeManual = await workTaskService.completeSubtask({
        eventId: created.event.eventId,
        closedReason: 'manual_accept',
        autoCleanIfClean: false
      })
      expect(completeManual.ok).toBe(false)
      expect(completeManual.error).toContain('停止中')

      const completeMerged = await workTaskService.completeSubtask({
        eventId: created.event.eventId,
        closedReason: 'pr_merged',
        stopBeforeComplete: true,
        autoCleanIfClean: true
      })
      expect(completeMerged.ok).toBe(false)
      expect(completeMerged.error).toContain('停止中')
      expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('stopping')

      // BoardOrchestrator.setGanttCompletion must also reject stopping (both with and without session)
      const codexItem: SessionIndexItem = {
        tool: 'codex',
        sessionId: 'bug3-sess-1',
        title: 'Bug 3 Stopping Guard',
        cwd: repoDir,
        createdAt: baseNow,
        updatedAt: baseNow + 10_000
      }
      const codexState: SessionRuntimeState = {
        tool: 'codex',
        sessionId: 'bug3-sess-1',
        title: 'Bug 3 Stopping Guard',
        cwd: repoDir,
        status: 'answered',
        startedAt: baseNow,
        endedAt: baseNow + 10_000,
        lastMessageTs: baseNow + 10_000,
        turns: []
      }
      const orchestrator = new BoardOrchestrator({
        cache: db,
        settingsStore,
        adapters: {
          codex: {
            tool: 'codex',
            async listSessions() {
              return { items: [codexItem] }
            },
            async loadSessionState(item) {
              return item.sessionId === 'bug3-sess-1' ? codexState : null
            },
            getWatchTarget() {
              return null
            }
          },
          'claude-code': mkEmptyAdapter('claude-code'),
          opencode: mkEmptyAdapter('opencode'),
          antigravity: mkEmptyAdapter('antigravity'),
          agy: mkEmptyAdapter('agy'),
          'deepseek-harness': mkEmptyAdapter('deepseek-harness')
        },
        now: () => baseNow + 20_000
      })

      await expect(
        orchestrator.setGanttCompletion({
          taskKey,
          eventId: created.event.eventId,
          tool: 'codex',
          sessionId: 'bug3-sess-1',
          bindingSource: 'manual',
          previous: null,
          lastMessageTs: baseNow + 10_000
        })
      ).rejects.toThrow(/停止中/)

      // Subtask without sessionId in stopping state
      const noSess = workTaskService.createScheduledTask({
        title: 'Bug 3 No Session Stopping',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false,
        launchMode: 'immediate',
        startAt: baseNow + 1_000,
        endAt: baseNow + 3_601_000
      })
      db.updateCalendarAutomationRuntime(noSess.event.eventId, {
        status: 'running',
        runState: 'stopping',
        closedAt: null
      })
      await expect(
        orchestrator.setGanttCompletion({
          taskKey: db.getTaskKeyForEvent(noSess.event.eventId)!,
          eventId: noSess.event.eventId,
          tool: null,
          sessionId: null,
          bindingSource: 'none',
          previous: null,
          lastMessageTs: null
        })
      ).rejects.toThrow(/停止中/)

      // SubtaskDeliveryBar helpers & rendered markup with dirty worktree while stopping
      const mod = await vi.importActual<{
        getSubtaskDeliveryCompletionState: (input: {
          snapshot: Pick<SubtaskDeliverySnapshot, 'automation' | 'isRunning' | 'worktree'>
          sessionRunning?: boolean
        }) => {
          isClosed: boolean
          isStopping: boolean
          isRunning: boolean
          canStop: boolean
          dirtyFiles: number
          completeBlockedReason: string | null
        }
        SubtaskDeliveryBar: ComponentType<{
          eventId: string
          visible: boolean
          initialSnapshot?: SubtaskDeliverySnapshot | null
        }>
      }>('../src/renderer/src/components/SubtaskDeliveryBar')

      setLanguagePreference('zh-CN')
      const dirtyStoppingSnapshot: SubtaskDeliverySnapshot = {
        eventId: created.event.eventId,
        automation: stoppingAuto,
        isRunning: true,
        worktree: {
          exists: true,
          path: repoDir,
          branch: 'calcode/bug3-stopping',
          headSha: 'abc1234',
          dirtyFiles: 3,
          aheadCount: 1,
          behindCount: 0
        },
        pr: null,
        repoBinding: null
      }
      expect(
        mod.getSubtaskDeliveryCompletionState({
          snapshot: dirtyStoppingSnapshot,
          sessionRunning: false
        })
      ).toMatchObject({
        isClosed: false,
        isStopping: true,
        isRunning: true,
        canStop: true,
        dirtyFiles: 3,
        completeBlockedReason: '该任务正在停止中，请等待停止确认后再操作'
      })

      const html = renderToStaticMarkup(
        createElement(mod.SubtaskDeliveryBar, {
          eventId: created.event.eventId,
          visible: true,
          initialSnapshot: dirtyStoppingSnapshot
        })
      )
      expect(html).toContain('停止中')
      expect(html).toContain('重试停止')
      expect(html).toContain('核验')
      expect(html).not.toContain('收口完成')
      expect(html).not.toContain('保留目录并标记完成')
    } finally {
      db.close()
    }
  })

  it('Bug 4: confirms stale preparing rows cleanly, writes stopping before session cancel, handles timeout/retry, and aligns stopTask parent status', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const project = db.upsertProjectByPath(repoDir, 'bug4-repo')
    const baseNow = 1_766_300_700_000

    let busy = true
    let allowIdle = false
    let verifierRef!: TaskDeliveryVerifier
    const cancelLaunchSpy = vi.fn(() => ({ ok: true }))
    const scheduler = new CalendarSessionScheduler({
      cache: db,
      now: () => baseNow,
      createWorktree: vi.fn(),
      launchSession: vi.fn()
    })
    const workTaskService = new WorkTaskService({
      cache: db,
      now: () => baseNow,
      cancelLaunchSession: cancelLaunchSpy,
      cancelPendingLaunch: (input) => scheduler.cancelPendingLaunch(input.eventId, input.reason),
      isSessionBusy: () => busy,
      waitForSessionIdle: async () => {
        if (!allowIdle) return false
        busy = false
        return true
      }
    })
    verifierRef = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      now: () => baseNow
    })

    try {
      // Part A: Stale preparing/running/stopping DB row with NO active in-memory launch confirms immediately
      const stale = workTaskService.createScheduledTask({
        title: 'Bug 4 Stale Preparing Row',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate',
        startAt: baseNow,
        endAt: baseNow + 3_600_000
      })
      db.updateCalendarAutomationRuntime(stale.event.eventId, {
        status: 'preparing',
        runState: 'stopping',
        closedAt: null
      })

      const staleStop = await workTaskService.stopSubtask(stale.event.eventId, 'manual_stop')
      expect(staleStop).toEqual({
        ok: true,
        state: 'cancelled',
        cancelRequested: false,
        confirmed: true
      })
      expect(db.getCalendarAutomation(stale.event.eventId)).toMatchObject({
        status: 'pending',
        runState: 'cancelled'
      })
      expect(db.getCalendarAutomation(stale.event.eventId)?.closedAt).not.toBeNull()

      // Part B: Busy session with sessionId writes `stopping` BEFORE cancel/wait; timeout stays `stopping`; retry confirms `cancelled`
      const active = workTaskService.createScheduledTask({
        title: 'Bug 4 Busy Session Stop Timeout',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false,
        launchMode: 'immediate',
        startAt: baseNow + 1_000,
        endAt: baseNow + 3_601_000
      })
      db.updateCalendarAutomationRuntime(active.event.eventId, {
        status: 'created',
        runState: 'running',
        createdSessionId: 'busy-sess-4'
      })

      let stateSeenAtCancel: string | null | undefined
      cancelLaunchSpy.mockImplementationOnce(() => {
        stateSeenAtCancel = db.getCalendarAutomation(active.event.eventId)?.runState
        return { ok: true }
      })

      // First stop times out waiting for session idle -> remains `stopping`
      const timedOutStop = await workTaskService.stopSubtask(active.event.eventId, 'manual_stop')
      expect(stateSeenAtCancel).toBe('stopping')
      expect(timedOutStop).toMatchObject({
        ok: false,
        state: 'stopping',
        cancelRequested: true,
        confirmed: false
      })
      expect(timedOutStop.error).toContain('超时')
      expect(db.getCalendarAutomation(active.event.eventId)?.runState).toBe('stopping')

      // Concurrent TaskDeliveryVerifier turn completion while `stopping` MUST finalize `cancelled`, never `ready`/`waiting_human`
      const afterTurn = await verifierRef.verifySubtaskAfterTurn(active.event.eventId, {
        exitCode: 0,
        signal: null,
        stdoutTail: '',
        stderrTail: '',
        isTransientError: false
      })
      expect(afterTurn?.runState).toBe('cancelled')

      // Part C: stopTagTasks with a timed-out busy task stops idle ones and keeps busy one `stopping`, then retry confirms `cancelled`
      const multiTag = db.upsertTag({ name: 'Bug 4 StopTag Alignment', projectId: project.id })
      const multi = workTaskService.createScheduledTask({
        title: 'Busy Subtask',
        tagId: multiTag.id,
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false,
        launchMode: 'immediate',
        startAt: baseNow + 2_000,
        endAt: baseNow + 3_602_000
      })
      db.updateCalendarAutomationRuntime(multi.event.eventId, {
        status: 'created',
        runState: 'running',
        createdSessionId: 'busy-sess-parent'
      })
      const idleChild = workTaskService.createScheduledTask({
        tagId: multiTag.id,
        title: 'Idle Subtask',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false,
        launchMode: 'scheduled',
        startAt: baseNow + 3_000,
        endAt: baseNow + 3_603_000
      })
      busy = true
      allowIdle = false

      const firstStopTask = await workTaskService.stopTagTasks(multiTag.id, 'user_cancel_task')
      expect(firstStopTask).toMatchObject({
        ok: false,
        stoppedSubtasks: 1,
        stoppingSubtasks: 1
      })
      expect(db.getCalendarAutomation(idleChild.event.eventId)?.runState).toBe('cancelled')
      expect(db.getCalendarAutomation(multi.event.eventId)?.runState).toBe('stopping')

      // Once session exits, retrying stopSubtask confirms cancelled
      allowIdle = true
      const retryStop = await workTaskService.stopSubtask(multi.event.eventId, 'user_cancel_task')
      expect(retryStop).toMatchObject({ ok: true, state: 'cancelled', confirmed: true })
      expect(db.getCalendarAutomation(multi.event.eventId)?.runState).toBe('cancelled')
    } finally {
      verifierRef.stop()
      scheduler.stop()
      db.close()
    }
  })
})
