import { describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { registerCalendarAndProjectsIpc } from '../src/main/ipc/calendar-and-projects'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import type { LaunchAgentSessionInput } from '../src/main/services/agent-launcher-service'
import type { CalendarEventItem } from '../src/shared/types'

function makeEvent(eventId: string, title: string, startAt: number): CalendarEventItem {
  return {
    eventId,
    baseEventId: eventId,
    occurrenceAt: startAt,
    isRecurring: false,
    title,
    startAt,
    endAt: startAt + 30 * 60_000,
    calendarName: 'Work',
    calendarType: 'local',
    isReadOnly: false,
    allDay: false,
    projectName: 'calcode',
    notes: ''
  }
}

function seedEvents(cache: AppCacheDb, events: CalendarEventItem[]) {
  cache.saveLocalCalendarCache({
    events,
    calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
    defaultCalendarName: 'Work',
    pendingOps: [],
    updatedAt: Date.now()
  })
}

function makeLaunchMock() {
  let seq = 0
  return vi.fn(async (input: LaunchAgentSessionInput) => {
    seq += 1
    return {
      tool: input.tool,
      sessionId: `sess-${seq}`,
      firstTurnDone: Promise.resolve(),
      firstTurnOutcome: Promise.resolve({
        exitCode: 0,
        signal: null,
        stdoutTail: '',
        stderrTail: '',
        isTransientError: false
      })
    }
  })
}

describe('CalendarSessionScheduler allowEarlyStart & dependsOnEventIds', () => {
  it('launches allowEarlyStart tasks ahead of startAt (even days ahead), respects priority + startAt order, shares maxGlobalRunning, and preserves startAt', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_700_000_000_000
      const tomorrow = now + 24 * 60 * 60_000
      const nextWeek = now + 7 * 24 * 60 * 60_000
      seedEvents(cache, [
        makeEvent('ev-running', 'Already running', now - 5 * 60_000),
        makeEvent('ev-future-p2', 'Future P2', tomorrow),
        makeEvent('ev-nextweek-p0', 'Next week P0', nextWeek),
        makeEvent('ev-strict', 'Strict scheduled', tomorrow)
      ])
      const p0 = cache.upsertProjectByPath('/tmp/repo-0', 'repo-0')
      const p1 = cache.upsertProjectByPath('/tmp/repo-1', 'repo-1')
      const p2 = cache.upsertProjectByPath('/tmp/repo-2', 'repo-2')
      const p3 = cache.upsertProjectByPath('/tmp/repo-3', 'repo-3')
      cache.upsertCalendarAutomation('ev-running', {
        projectId: p0.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main'
      })
      cache.updateCalendarAutomationRuntime('ev-running', { status: 'running', runState: 'running' })

      cache.upsertCalendarAutomation('ev-future-p2', {
        projectId: p1.id,
        agentTool: 'codex',
        priority: 'P2',
        autoCreateSession: true,
        allowEarlyStart: true,
        createWorktree: true,
        baseBranch: 'main'
      })
      cache.upsertCalendarAutomation('ev-nextweek-p0', {
        projectId: p2.id,
        agentTool: 'codex',
        priority: 'P0',
        autoCreateSession: true,
        allowEarlyStart: true,
        createWorktree: true,
        baseBranch: 'main'
      })
      cache.upsertCalendarAutomation('ev-strict', {
        projectId: p3.id,
        agentTool: 'codex',
        priority: 'P0',
        autoCreateSession: true,
        allowEarlyStart: false,
        createWorktree: true,
        baseBranch: 'main'
      })

      const launchSession = makeLaunchMock()
      const scheduler = new CalendarSessionScheduler({
        cache,
        launchSession,
        createWorktree: vi.fn(async ({ taskTitle }) => ({
          worktreePath: `/tmp/wt/${taskTitle}`,
          branchName: `calcode/${taskTitle}`,
          baseBranch: 'main'
        })),
        getConcurrencyConfig: () => ({ dispatchPaused: false, maxGlobalRunning: 2 }),
        now: () => now
      })

      await scheduler.tick()

      // Only 1 slot free (maxGlobalRunning=2, 1 already running), so P0 early-start wins over P2; strict scheduled stays pending
      expect(launchSession).toHaveBeenCalledTimes(1)
      expect(launchSession.mock.calls[0][0].eventId).toBe('ev-nextweek-p0')
      expect(cache.getCalendarAutomation('ev-future-p2')?.status).toBe('queued')
      expect(cache.getCalendarAutomation('ev-strict')?.status).toBe('pending')

      // Planned startAt of early-started event must stay intact for Plan vs Actual Gantt comparison
      const evAfter = cache.getEffectiveCalendarEvents().find((e) => e.eventId === 'ev-nextweek-p0')
      expect(evAfter?.startAt).toBe(nextWeek)
    } finally {
      cache.close()
    }
  })

  it('never launches or marks missed when prerequisite is cancelled, dropped, failed, ready (unaccepted), or deleted', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const startAt = 1_700_000_000_000
      const now = startAt + 25 * 60_000 // > 15m past startAt
      const badCases: Array<{ id: string; status?: 'failed' | 'pending' | 'created'; runState?: 'cancelled' | 'dropped' | 'failed' | 'ready'; deleted?: boolean }> = [
        { id: 'pre-cancelled', status: 'pending', runState: 'cancelled' },
        { id: 'pre-dropped', status: 'pending', runState: 'dropped' },
        { id: 'pre-failed', status: 'failed', runState: 'failed' },
        { id: 'pre-ready', status: 'created', runState: 'ready' },
        { id: 'pre-deleted', deleted: true }
      ]

      const events: CalendarEventItem[] = []
      for (const c of badCases) {
        if (!c.deleted) events.push(makeEvent(c.id, `Title ${c.id}`, startAt - 60_000))
        events.push(makeEvent(`child-${c.id}`, `Child ${c.id}`, startAt))
      }
      seedEvents(cache, events)

      for (const c of badCases) {
        if (!c.deleted) {
          cache.upsertCalendarAutomation(c.id, {
            projectId: null,
            agentTool: 'codex',
            autoCreateSession: false,
            createWorktree: false
          })
          cache.updateCalendarAutomationRuntime(c.id, {
            status: c.status,
            runState: c.runState,
            closedAt: c.runState === 'cancelled' || c.runState === 'dropped' ? startAt : null
          })
        }
        cache.upsertCalendarAutomation(`child-${c.id}`, {
          projectId: null,
          agentTool: 'codex',
          autoCreateSession: true,
          allowEarlyStart: true,
          dependsOnEventIds: [c.id],
          createWorktree: false
        })
      }

      const launchSession = makeLaunchMock()
      const scheduler = new CalendarSessionScheduler({
        cache,
        launchSession,
        now: () => now
      })

      await scheduler.tick()

      expect(launchSession).not.toHaveBeenCalled()
      for (const c of badCases) {
        const child = cache.getCalendarAutomation(`child-${c.id}`)
        expect(child?.status).toBe('queued')
        expect(child?.status).not.toBe('missed')
        expect(child?.lastError).toBeTruthy()
      }
    } finally {
      cache.close()
    }
  })

  it('unlocks downstream only after explicit completion, respects allowEarlyStart vs scheduled startAt, and handles reopen without killing running tasks', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_700_000_000_000
      const futureStart = now + 60 * 60_000
      seedEvents(cache, [
        makeEvent('pre-a', 'Design A', now - 30 * 60_000),
        makeEvent('child-early', 'Impl Early', futureStart),
        makeEvent('child-sched', 'Impl Scheduled', futureStart)
      ])
      cache.upsertCalendarAutomation('pre-a', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.upsertCalendarAutomation('child-early', {
        projectId: null,
        projectName: 'p1',
        agentTool: 'codex',
        autoCreateSession: true,
        allowEarlyStart: true,
        dependsOnEventIds: ['pre-a'],
        createWorktree: false
      })
      cache.upsertCalendarAutomation('child-sched', {
        projectId: null,
        projectName: 'p2',
        agentTool: 'codex',
        autoCreateSession: true,
        allowEarlyStart: false,
        dependsOnEventIds: ['pre-a'],
        createWorktree: false
      })

      const cancelLaunchSession = vi.fn(() => ({ ok: true }))
      const launchSession = makeLaunchMock()
      const scheduler = new CalendarSessionScheduler({
        cache,
        launchSession,
        cancelLaunchSession,
        now: () => now
      })

      // Before completion, both wait and triggerNow is strictly blocked
      await scheduler.tick()
      expect(launchSession).not.toHaveBeenCalled()
      const blockedManual = await scheduler.triggerNow('child-early')
      expect(blockedManual.ok).toBe(false)
      expect(blockedManual.error).toContain('Design A')

      // Mark pre-a completed -> child-early launches immediately; child-sched clears dependency wait and waits for futureStart
      cache.updateCalendarAutomationRuntime('pre-a', { runState: 'completed', closedAt: now })
      await scheduler.tick()
      expect(launchSession).toHaveBeenCalledTimes(1)
      expect(launchSession.mock.calls[0][0].eventId).toBe('child-early')
      expect(cache.getCalendarAutomation('child-sched')?.status).toBe('pending')
      expect(cache.getCalendarAutomation('child-sched')?.lastError).toBeNull()

      // Reopen pre-a while child-early is already running/created -> child-early is NOT auto-stopped, child-sched is blocked again
      cache.updateCalendarAutomationRuntime('pre-a', { runState: 'ready', closedAt: null })
      const schedulerLater = new CalendarSessionScheduler({
        cache,
        launchSession,
        cancelLaunchSession,
        now: () => futureStart + 60_000
      })
      await schedulerLater.tick()
      expect(cancelLaunchSession).not.toHaveBeenCalled()
      expect(launchSession).toHaveBeenCalledTimes(1)
      expect(cache.getCalendarAutomation('child-sched')?.status).toBe('queued')
    } finally {
      cache.close()
    }
  })

  it('unlocks downstream when a plain manual prerequisite is completed via setSubtaskCompletion IPC and triggers requestTick', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_700_000_000_000
      seedEvents(cache, [
        makeEvent('manual-a', 'Manual Design', now - 30 * 60_000),
        makeEvent('child-b', 'Auto Impl', now + 60 * 60_000)
      ])
      cache.upsertCalendarAutomation('child-b', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        allowEarlyStart: true,
        dependsOnEventIds: ['manual-a'],
        createWorktree: false
      })

      const launchSession = makeLaunchMock()
      const scheduler = new CalendarSessionScheduler({
        cache,
        launchSession,
        now: () => now
      })
      const requestTickSpy = vi.spyOn(scheduler, 'requestTick')

      const taskKey = cache.getTaskKeyForEvent('manual-a')!
      // Register IPC handler and complete manual-a through setSubtaskCompletion
      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      registerCalendarAndProjectsIpc({
        deps: {
          cache,
          calendarSessionScheduler: scheduler,
          orchestrator: {
            listTaskRows: async () => [
              {
                rowId: `${taskKey}::unlinked`,
                taskKey,
                tool: null,
                sessionId: null,
                status: 'unlinked',
                startedAt: null,
                endedAt: null
              }
            ]
          }
        } as never,
        handle: ((method: string, fn: (...args: unknown[]) => unknown) => {
          handlers.set(method, fn)
        }) as never
      })

      const setCompletion = handlers.get('setSubtaskCompletion')!
      const completeRes = await setCompletion({ taskKey, tool: null, sessionId: null, completed: true })
      expect((completeRes as { ok: boolean }).ok).toBe(true)

      expect(requestTickSpy).toHaveBeenCalled()
      await scheduler.tick()
      expect(launchSession).toHaveBeenCalledTimes(1)
      expect(launchSession.mock.calls[0][0].eventId).toBe('child-b')
      scheduler.stop()
    } finally {
      cache.close()
    }
  })

  it('aborts launch after async worktree prep if an incomplete dependency is added or allowEarlyStart is turned off mid-prepare', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_700_000_000_000
      const futureStart = now + 60 * 60_000
      seedEvents(cache, [
        makeEvent('pre-new', 'Newly Added Design', now),
        makeEvent('ev-b', 'Impl B', futureStart)
      ])
      const project = cache.upsertProjectByPath('/tmp/demo', 'Demo')
      cache.upsertCalendarAutomation('ev-b', {
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        allowEarlyStart: true,
        createWorktree: true,
        baseBranch: 'main'
      })

      const launchSession = makeLaunchMock()
      const scheduler = new CalendarSessionScheduler({
        cache,
        launchSession,
        createWorktree: vi.fn(async () => {
          // Simulate user adding an incomplete prerequisite while worktree is being created
          cache.upsertCalendarAutomation('ev-b', {
            projectId: project.id,
            agentTool: 'codex',
            autoCreateSession: true,
            allowEarlyStart: true,
            dependsOnEventIds: ['pre-new'],
            createWorktree: true,
            baseBranch: 'main'
          })
          return {
            worktreePath: '/tmp/wt/ev-b',
            branchName: 'calcode/ev-b',
            baseBranch: 'main'
          }
        }),
        now: () => now
      })

      await scheduler.tick()

      expect(launchSession).not.toHaveBeenCalled()
      expect(cache.getCalendarAutomation('ev-b')?.status).toBe('queued')
      expect(cache.getCalendarAutomation('ev-b')?.lastError).toContain('Newly Added Design')
    } finally {
      cache.close()
    }
  })

  it('ensures own Tag shared dir, forwards extraWritableDirs, and injects own Tag dir + completed prerequisite titles (without cross-Tag propagation)', async () => {
    const { existsSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const sharedRoot = mkdtempSync(join(tmpdir(), 'calcode-sched-shared-'))
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_700_000_000_000
      const tagA = cache.upsertTag({ name: 'Tag A' })
      const tagB = cache.upsertTag({ name: 'Tag B' })
      seedEvents(cache, [
        makeEvent('pre-a', 'Design A', now - 60_000),
        makeEvent('ev-b', 'Impl B', now)
      ])
      cache.upsertCalendarAutomation('pre-a', {
        projectId: null,
        tagId: tagA.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('pre-a', { runState: 'completed', closedAt: now })
      cache.upsertCalendarAutomation('ev-b', {
        projectId: null,
        tagId: tagB.id,
        agentTool: 'codex',
        autoCreateSession: true,
        allowEarlyStart: true,
        dependsOnEventIds: ['pre-a'],
        createWorktree: false
      })

      // Seed a file in Tag B's dir beforehand
      const tagBDir = join(sharedRoot, tagB.id)
      const { mkdirSync } = await import('node:fs')
      mkdirSync(tagBDir, { recursive: true })
      writeFileSync(join(tagBDir, 'design.md'), '# Design', 'utf8')

      const launchSession = makeLaunchMock()
      const scheduler = new CalendarSessionScheduler({
        cache,
        launchSession,
        tagSharedBaseDir: sharedRoot,
        now: () => now
      })

      await scheduler.tick()

      expect(launchSession).toHaveBeenCalledTimes(1)
      const callArg = launchSession.mock.calls[0][0] as unknown as {
        prompt: string
        extraWritableDirs?: string[]
      }
      expect(existsSync(tagBDir)).toBe(true)
      expect(callArg.extraWritableDirs).toEqual([tagBDir])
      expect(callArg.prompt).toContain(tagBDir)
      expect(callArg.prompt).toContain('design.md')
      expect(callArg.prompt).toContain('Design A')
      // Strictly own Tag only (Decision 4A: no cross-Tag propagation)
      expect(callArg.prompt).not.toContain(tagA.id)
    } finally {
      cache.close()
      rmSync(sharedRoot, { recursive: true, force: true })
    }
  })

  it('aborts triggerNow launch if an incomplete prerequisite is added while worktree is preparing', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_700_000_000_000
      seedEvents(cache, [
        makeEvent('pre-a', 'Design A', now - 60_000),
        makeEvent('ev-b', 'Impl B', now)
      ])
      const proj = cache.upsertProjectByPath('/tmp/repo-manual-race', 'repo-manual-race')
      cache.upsertCalendarAutomation('pre-a', {
        projectId: proj.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.upsertCalendarAutomation('ev-b', {
        projectId: proj.id,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: true,
        baseBranch: 'main'
      })

      let resolveWorktree!: () => void
      const worktreeStarted = new Promise<void>((r) => {
        resolveWorktree = r
      })
      let releaseWorktree!: () => void
      const worktreeGate = new Promise<void>((r) => {
        releaseWorktree = r
      })

      const launchSession = makeLaunchMock()
      const scheduler = new CalendarSessionScheduler({
        cache,
        launchSession,
        createWorktree: vi.fn(async () => {
          resolveWorktree()
          await worktreeGate
          return {
            worktreePath: '/tmp/wt/ev-b',
            branchName: 'calcode/ev-b',
            baseBranch: 'main'
          }
        }),
        now: () => now
      })

      const triggerPromise = scheduler.triggerNow('ev-b')
      await worktreeStarted

      // User adds incomplete prerequisite while manual triggerNow is creating worktree
      cache.upsertCalendarAutomation('ev-b', {
        projectId: proj.id,
        agentTool: 'codex',
        autoCreateSession: false,
        dependsOnEventIds: ['pre-a'],
        createWorktree: true,
        baseBranch: 'main'
      })
      releaseWorktree()

      const res = await triggerPromise
      expect(res.ok).toBe(false)
      expect(launchSession).not.toHaveBeenCalled()
      expect(cache.getCalendarAutomation('ev-b')?.status).toBe('queued')
    } finally {
      cache.close()
    }
  })

  it('marks allowEarlyStart=false task with already-completed dep as missed past 15m grace window while launching previously queued dependent task', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const startAt = 1_700_000_000_000
      seedEvents(cache, [
        makeEvent('pre-done', 'Done Design', startAt - 60_000),
        makeEvent('pre-wait', 'Slow Design', startAt - 60_000),
        makeEvent('ev-ready-late', 'Strict Ready Late', startAt),
        makeEvent('ev-queued-then-done', 'Queued On Dep', startAt)
      ])
      cache.upsertCalendarAutomation('pre-done', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('pre-done', { runState: 'completed', closedAt: startAt - 10_000 })

      cache.upsertCalendarAutomation('pre-wait', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })

      cache.upsertCalendarAutomation('ev-ready-late', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        allowEarlyStart: false,
        dependsOnEventIds: ['pre-done'],
        createWorktree: false
      })
      cache.upsertCalendarAutomation('ev-queued-then-done', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        allowEarlyStart: false,
        dependsOnEventIds: ['pre-wait'],
        createWorktree: false
      })

      let currentNow = startAt + 20 * 60_000
      const launchSession = makeLaunchMock()
      const scheduler = new CalendarSessionScheduler({
        cache,
        launchSession,
        now: () => currentNow
      })

      await scheduler.tick()
      // ev-ready-late was pending with ready deps > 15m past startAt => missed (per spec §4.2)
      expect(cache.getCalendarAutomation('ev-ready-late')?.status).toBe('missed')
      // ev-queued-then-done was waiting on pre-wait => queued (never missed)
      expect(cache.getCalendarAutomation('ev-queued-then-done')?.status).toBe('queued')
      expect(launchSession).not.toHaveBeenCalled()

      // Once pre-wait completes past startAt + 15m, ev-queued-then-done launches cleanly
      cache.updateCalendarAutomationRuntime('pre-wait', { runState: 'completed', closedAt: currentNow + 1000 })
      currentNow = startAt + 25 * 60_000
      await scheduler.tick()
      expect(launchSession).toHaveBeenCalledTimes(1)
      expect(launchSession.mock.calls[0][0].eventId).toBe('ev-queued-then-done')
    } finally {
      cache.close()
    }
  })

  it('unblocks downstream when plain manual prerequisite with auto-matched session is completed via setSubtaskCompletion and re-blocks on reopen', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_700_000_000_000
      seedEvents(cache, [
        makeEvent('pre-auto', 'Manual Design With Auto Session', now - 60_000),
        makeEvent('ev-b', 'Downstream Impl', now + 60 * 60_000)
      ])
      cache.upsertCalendarAutomation('ev-b', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        allowEarlyStart: true,
        dependsOnEventIds: ['pre-auto'],
        createWorktree: false
      })

      const taskRow = cache.listAllTasks().find((t) => t.plannedBlocks.some((b) => b.eventId === 'pre-auto'))
      expect(taskRow).toBeTruthy()
      const taskKey = taskRow!.taskKey

      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      const requestTick = vi.fn()
      registerCalendarAndProjectsIpc({
        deps: {
          cache,
          orchestrator: {
            listTaskRows: vi.fn(async () => [
              {
                rowId: `${taskKey}::codex::sess-auto-1`,
                taskKey,
                projectName: 'calcode',
                taskTitle: 'Manual Design With Auto Session',
                plannedBlocks: taskRow!.plannedBlocks,
                tool: 'codex',
                sessionId: 'sess-auto-1',
                sessionTitle: 'Design session',
                bindingSource: 'auto',
                status: 'answered',
                startedAt: now - 50_000,
                endedAt: now - 10_000,
                turns: [],
                summary: null
              }
            ])
          },
          calendarSessionScheduler: { requestTick, isStartingSession: () => false },
          sessionChatService: { isSending: () => false }
        } as never,
        handle: ((channel: string, fn: (...args: unknown[]) => unknown) => {
          handlers.set(channel, fn)
        }) as never
      })

      const setSubtaskCompletion = handlers.get('setSubtaskCompletion')!
      await setSubtaskCompletion({
        taskKey,
        completed: true,
        sessions: [{ tool: 'codex', sessionId: 'sess-auto-1' }]
      })
      expect(requestTick).toHaveBeenCalled()
      expect(cache.listCompletedManualEventIds().has('pre-auto')).toBe(true)

      const launchSession = makeLaunchMock()
      const scheduler = new CalendarSessionScheduler({
        cache,
        launchSession,
        now: () => now
      })
      await scheduler.tick()
      expect(launchSession).toHaveBeenCalledTimes(1)
      expect(launchSession.mock.calls[0][0].eventId).toBe('ev-b')

      // Reopening the auto-matched session clears manual completion again
      await setSubtaskCompletion({
        taskKey,
        completed: false,
        sessions: [{ tool: 'codex', sessionId: 'sess-auto-1' }]
      })
      expect(cache.listCompletedManualEventIds().has('pre-auto')).toBe(false)
    } finally {
      cache.close()
    }
  })

  it('ignores delayed requestTick callbacks after AppCacheDb is closed without unhandled rejections', async () => {
    const cache = new AppCacheDb(':memory:')
    const scheduler = new CalendarSessionScheduler({
      cache,
      launchSession: makeLaunchMock()
    })
    scheduler.requestTick(15)
    cache.close()
    await new Promise((resolve) => setTimeout(resolve, 40))
    scheduler.stop()
    expect(cache.isClosed).toBe(true)
  })
})
