import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { registerBoardAndSettingsIpc } from '../src/main/ipc/board-and-settings'
import { registerCalendarAndProjectsIpc } from '../src/main/ipc/calendar-and-projects'
import { AutomationOutboxService } from '../src/main/services/automation-outbox-service'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { executeCalCodeTool } from '../src/main/services/calcode-tools'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { createDeterministicTriggerDispatcher } from '../src/main/services/deterministic-trigger-dispatcher'
import { GithubAutomationService } from '../src/main/services/github-automation-service'
import { SessionChatService } from '../src/main/services/session-chat-service'
import { SettingsStore } from '../src/main/services/settings-store'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { TaskDeliveryVerifier } from '../src/main/services/task-delivery-verifier'
import { TriageQueueService } from '../src/main/services/triage-queue-service'
import { WorkTaskService } from '../src/main/services/work-task-service'
import {
  areAutomationSnapshotsEqual,
  automationToSnapshot
} from '../src/renderer/src/utils/calendar-undo'
import { isSubtaskClosed } from '../src/shared/calendar-events'
import { evaluateTaskDependencies } from '../src/shared/task-dependencies'
import type {
  CalendarChatMutationAction,
  CalendarEventAutomation,
  CalendarEventItem,
  CalendarUndoEntry,
  GanttRow,
  SessionIndexItem,
  SessionRuntimeState,
  ToolType
} from '../src/shared/types'
import type { DetachedCliRunner, DetachedRunHandle, DetachedRunMeta } from '../src/main/services/detached-cli-runner'
import type { AgentAdapter } from '../src/main/adapters/types'

function makeEvent(eventId: string, title: string, overrides: Partial<CalendarEventItem> = {}): CalendarEventItem {
  const startAt = overrides.startAt ?? 1_760_000_000_000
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
    notes: '',
    ...overrides
  }
}

function makeFakeAdapter(
  tool: ToolType,
  sessions: Array<{ item: SessionIndexItem; state: SessionRuntimeState }>
): AgentAdapter {
  const byId = new Map(sessions.map((s) => [s.item.sessionId, s]))
  return {
    tool,
    async listSessions(opts) {
      const items = opts?.sessionId
        ? sessions.filter((s) => s.item.sessionId === opts.sessionId).map((s) => s.item)
        : sessions.map((s) => s.item)
      return { items }
    },
    async loadSessionState(item) {
      return byId.get(item.sessionId)?.state ?? null
    },
    getWatchTarget() {
      return null
    }
  }
}

describe('Round 1 Batch 1 regressions: Calendar, Gantt, Dependencies, Projects, Undo', () => {
  it('reopening an unlaunched manual task in Gantt restores runState=null instead of ready', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const now = 1_760_000_000_000
      const ev = makeEvent('ev-manual-tag', 'Draft design doc', { startAt: now })
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })
      cache.upsertCalendarAutomation('ev-manual-tag', {
        projectId: null,
        projectName: 'calcode',
        priority: 'P0',
        agentTool: null,
        autoCreateSession: false,
        createWorktree: false
      })
      const taskKey = cache.getTaskKeyForEvent('ev-manual-tag')!
      const orchestrator = new BoardOrchestrator({
        cache,
        settingsStore,
        adapters: {},
        now: () => now
      })

      await orchestrator.setGanttCompletion({
        taskKey,
        tool: null,
        sessionId: null,
        bindingSource: 'none',
        eventId: 'ev-manual-tag',
        lastMessageTs: null,
        previous: null
      })
      expect(cache.getCalendarAutomation('ev-manual-tag')?.runState).toBe('completed')

      await orchestrator.setGanttCompletion({
        taskKey,
        tool: null,
        sessionId: null,
        bindingSource: 'none',
        eventId: 'ev-manual-tag',
        lastMessageTs: null,
        previous: 'local'
      })
      const reopened = cache.getCalendarAutomation('ev-manual-tag')
      expect(reopened?.closedAt).toBeNull()
      expect(reopened?.runState).toBeNull()
    } finally {
      cache.close()
    }
  })

  it('completing only one session of a two-session task in Gantt does not close calendar_event_automation', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const now = 1_760_000_000_000
      const ev = makeEvent('ev-multi', 'Multi session task', { startAt: now })
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })
      cache.upsertCalendarAutomation('ev-multi', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-multi', {
        status: 'created',
        runState: 'ready',
        createdSessionId: 'sess-1'
      })
      const taskKey = cache.getTaskKeyForEvent('ev-multi')!
      cache.addManualBinding(taskKey, 'codex', 'sess-1')
      cache.addManualBinding(taskKey, 'codex', 'sess-2')

      const s1State: SessionRuntimeState = {
        tool: 'codex',
        sessionId: 'sess-1',
        title: 'S1',
        status: 'answered',
        startedAt: now,
        endedAt: now + 1000,
        lastMessageTs: now + 1000,
        turns: []
      }
      const s2State: SessionRuntimeState = {
        tool: 'codex',
        sessionId: 'sess-2',
        title: 'S2',
        status: 'answered',
        startedAt: now,
        endedAt: now + 2000,
        lastMessageTs: now + 2000,
        turns: []
      }
      const adapter = makeFakeAdapter('codex', [
        {
          item: {
            tool: 'codex',
            sessionId: 'sess-1',
            title: 'S1',
            cwd: '/tmp/calcode',
            createdAt: now,
            updatedAt: now + 1000
          },
          state: s1State
        },
        {
          item: {
            tool: 'codex',
            sessionId: 'sess-2',
            title: 'S2',
            cwd: '/tmp/calcode',
            createdAt: now,
            updatedAt: now + 2000
          },
          state: s2State
        }
      ])
      const orchestrator = new BoardOrchestrator({
        cache,
        settingsStore,
        adapters: { codex: adapter },
        now: () => now + 5000
      })

      await orchestrator.setGanttCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'sess-1',
        bindingSource: 'manual',
        eventId: 'ev-multi',
        lastMessageTs: now + 1000,
        previous: null
      })

      // Sibling sess-2 is still open, so automation must remain unclosed!
      expect(cache.getCalendarAutomation('ev-multi')?.runState).toBe('ready')
      expect(cache.getCalendarAutomation('ev-multi')?.closedAt).toBeNull()

      // Completing sess-2 now closes the automation
      await orchestrator.setGanttCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'sess-2',
        bindingSource: 'manual',
        eventId: 'ev-multi',
        lastMessageTs: now + 2000,
        previous: null
      })
      expect(cache.getCalendarAutomation('ev-multi')?.runState).toBe('completed')
      expect(cache.getCalendarAutomation('ev-multi')?.closedAt).not.toBeNull()
    } finally {
      cache.close()
    }
  })

  it('completing and reopening an auto-matched plain manual task in Gantt updates listCompletedManualEventIds', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const now = 1_760_000_000_000
      const ev = makeEvent('ev-auto-match', 'Fix parser edge case', { startAt: now })
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })
      const taskKey = cache.getTaskKeyForEvent('ev-auto-match')!
      const state: SessionRuntimeState = {
        tool: 'codex',
        sessionId: 'sess-auto',
        title: 'Fix parser edge case',
        status: 'answered',
        startedAt: now,
        endedAt: now + 1000,
        lastMessageTs: now + 1000,
        turns: []
      }
      const adapter = makeFakeAdapter('codex', [
        {
          item: {
            tool: 'codex',
            sessionId: 'sess-auto',
            title: 'Fix parser edge case',
            cwd: '/tmp/calcode',
            createdAt: now,
            updatedAt: now + 1000
          },
          state
        }
      ])
      const orchestrator = new BoardOrchestrator({
        cache,
        settingsStore,
        adapters: { codex: adapter },
        now: () => now + 5000
      })

      await orchestrator.setGanttCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'sess-auto',
        bindingSource: 'auto',
        eventId: 'ev-auto-match',
        lastMessageTs: now + 1000,
        previous: null
      })
      expect(cache.listCompletedManualEventIds().has('ev-auto-match')).toBe(true)

      await orchestrator.setGanttCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'sess-auto',
        bindingSource: 'auto',
        eventId: 'ev-auto-match',
        lastMessageTs: now + 1000,
        previous: 'local'
      })
      expect(cache.listCompletedManualEventIds().has('ev-auto-match')).toBe(false)
    } finally {
      cache.close()
    }
  })

  it('setSubtaskCompletion(completed=false) reopens linked calendar_event_automation', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const now = 1_760_000_000_000
      const ev = makeEvent('ev-reopen-sub', 'Subtask reopen', { startAt: now })
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })
      cache.upsertCalendarAutomation('ev-reopen-sub', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-reopen-sub', {
        status: 'created',
        runState: 'completed',
        createdSessionId: 'sess-r1',
        closedReason: 'manual_accept',
        closedAt: now
      })
      const taskKey = cache.getTaskKeyForEvent('ev-reopen-sub')!
      cache.setLocalCompletion(taskKey, 'codex', 'sess-r1', now)

      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      registerCalendarAndProjectsIpc({
        deps: {
          systemLanguage: 'zh-CN',
          isTrustedSender: () => true,
          orchestrator: {} as BoardOrchestrator,
          helperPath: '',
          cache,
          settingsStore,
          taskChatService: {} as never,
          sessionChatService: {} as never,
          calendarSessionScheduler: { requestTick: vi.fn() } as never,
          quotaService: {} as never,
          analyticsService: {} as never,
          githubAutomationService: {} as never,
          pickProjectFolder: async () => null
        },
        handle: (name, fn) => {
          handlers.set(name, fn as (...args: unknown[]) => unknown)
        }
      })

      const setSubtaskCompletion = handlers.get('setSubtaskCompletion')!
      await setSubtaskCompletion({ taskKey, completed: false, tool: 'codex', sessionId: 'sess-r1' })

      const updated = cache.getCalendarAutomation('ev-reopen-sub')
      expect(updated?.closedAt).toBeNull()
      expect(updated?.closedReason).toBeNull()
      expect(updated?.runState).toBe('ready')
    } finally {
      cache.close()
    }
  })

  it('evaluateTaskDependencies honors completedManualEventIds even when calendar_event_automation row exists', () => {
    const evA = makeEvent('ev-a', 'Manual task with priority')
    const autoA: CalendarEventAutomation = {
      eventId: 'ev-a',
      projectId: 'proj-1',
      projectName: 'calcode',
      projectPath: '/tmp/calcode',
      priority: 'P0',
      agentTool: null,
      agentModel: null,
      agentEffort: null,
      autoCreateSession: false,
      createWorktree: false,
      baseBranch: null,
      status: 'pending',
      runState: null,
      updatedAt: 1_760_000_000_000
    }
    const res = evaluateTaskDependencies('ev-b', ['ev-a'], {
      automationsByEventId: new Map([['ev-a', autoA]]),
      eventsById: new Map([['ev-a', evA]]),
      completedManualEventIds: new Set(['ev-a'])
    })
    expect(res.state).toBe('ready')
  })

  it('calendar-undo snapshot preserves sourceKind, sourceRef, sourceUrl, and description', () => {
    const auto: CalendarEventAutomation = {
      eventId: 'ev-gh',
      projectId: 'proj-1',
      projectName: 'calcode',
      projectPath: '/tmp/calcode',
      priority: 'P1',
      sourceKind: 'github',
      sourceRef: 'acme/repo#42',
      sourceUrl: 'https://github.com/acme/repo/issues/42',
      description: 'Fix login crash',
      agentTool: 'codex',
      agentModel: null,
      agentEffort: null,
      autoCreateSession: true,
      createWorktree: true,
      baseBranch: 'main',
      status: 'pending',
      runState: null,
      updatedAt: 1_760_000_000_000
    }
    const snap = automationToSnapshot(auto)
    expect(snap?.sourceKind).toBe('github')
    expect(snap?.sourceRef).toBe('acme/repo#42')
    expect(snap?.sourceUrl).toBe('https://github.com/acme/repo/issues/42')
    expect(snap?.description).toBe('Fix login crash')
    expect(areAutomationSnapshotsEqual(snap, { ...snap!, sourceRef: 'acme/repo#99' })).toBe(false)
  })

  it('migrateCalendarAutomationEventId migrates triage_item_state for tool=event and preserves updatedAt', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const now = 1_760_000_000_000
      const localEv = makeEvent('local-123', 'Failed prelaunch', { startAt: now })
      cache.saveLocalCalendarCache({
        events: [localEv],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })
      cache.upsertCalendarAutomation('local-123', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      })
      const failed = cache.updateCalendarAutomationRuntime('local-123', {
        status: 'failed',
        runState: 'failed',
        lastError: 'launch error'
      })!
      const triage = new TriageQueueService({
        cache,
        settingsStore,
        getBoardRows: () => [] as GanttRow[],
        getSessionDetail: async () => ({ state: null }),
        sendSessionMessage: () => ({ ok: true }),
        now: () => failed.updatedAt + 1000
      })

      triage.dismissItem({
        tool: 'event',
        sessionId: 'local-123',
        lastMessageTs: failed.updatedAt
      })
      expect(triage.listQueue()).toHaveLength(0)

      cache.migrateCalendarAutomationEventId('local-123', 'ek-uuid-123')
      expect(cache.getTriageItemState('event', 'ek-uuid-123')?.dismissedMessageTs).toBe(failed.updatedAt)
      expect(triage.listQueue()).toHaveLength(0)
    } finally {
      cache.close()
    }
  })

  it('deleteProject clears dangling project_id and updateProjectWorkflow propagates project name/path to automations and tags', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_760_000_000_000
      const proj = cache.upsertProjectByPath('/tmp/calcode-orig', 'OrigName')
      const tag = cache.upsertTag({ name: 'Sprint 1', projectId: proj.id, projectName: proj.name })
      const ev = makeEvent('ev-proj-1', 'Implement feature', { startAt: now, projectName: proj.name })
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })
      cache.upsertCalendarAutomation('ev-proj-1', {
        projectId: proj.id,
        projectName: proj.name,
        projectPath: proj.rootPath,
        tagId: tag.id,
        tagName: tag.name,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })

      cache.updateProjectWorkflow(proj.id, { name: 'RenamedProj', rootPath: '/tmp/calcode-renamed' })
      expect(cache.getCalendarAutomation('ev-proj-1')?.projectName).toBe('RenamedProj')
      expect(cache.getCalendarAutomation('ev-proj-1')?.projectPath).toBe(resolve('/tmp/calcode-renamed'))
      expect(cache.getTag(tag.id)?.projectName).toBe('RenamedProj')
      const taskKey = cache.getTaskKeyForEvent('ev-proj-1')!
      expect(cache.getCalendarTask(taskKey)?.projectName).toBe('RenamedProj')

      cache.deleteProject(proj.id)
      expect(cache.getCalendarAutomation('ev-proj-1')?.projectId).toBeNull()
      expect(cache.getCalendarAutomation('ev-proj-1')?.projectName).toBe('RenamedProj')
      expect(cache.getTag(tag.id)?.projectId).toBeNull()
    } finally {
      cache.close()
    }
  })
})

describe('Round 1 Batch 2 regressions: Main Chat Tools, Undo, and Detached Runner Timeout', () => {
  it('delete_calendar_event + TaskChatService.undoMessage preserves calendar_event_automation and notifies onAutomationSaved', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const now = 1_760_000_000_000
      const createdEv = cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title: 'Scheduled bugfix',
        startAt: now,
        endAt: now + 30 * 60_000,
        allDay: false,
        notes: 'fix race'
      })
      cache.upsertCalendarAutomation(createdEv.eventId, {
        projectId: null,
        projectName: 'calcode',
        priority: 'P0',
        agentTool: 'codex',
        autoCreateSession: true,
        allowEarlyStart: true,
        createWorktree: true,
        baseBranch: 'main',
        deliveryMode: 'create_pr'
      })

      const onAutomationSaved = vi.fn()
      const calendarActions: CalendarChatMutationAction[] = []
      const undoEntries: CalendarUndoEntry[] = []

      const delRes = await executeCalCodeTool(
        'delete_calendar_event',
        { eventId: createdEv.eventId },
        {
          cache,
          settingsStore,
          defaultWindowStart: now,
          defaultWindowEnd: now + 86_400_000,
          nowMs: now,
          getBoard: async () => ({ rows: [] }) as never,
          getSessionDetail: async () => ({ state: null, summary: null }),
          searchSessions: async () => [],
          seenRows: new Map(),
          loadedSkill: null,
          calendarActions,
          undoEntries,
          onAutomationSaved
        }
      )
      expect(delRes.ok).toBe(true)
      expect(onAutomationSaved).toHaveBeenCalledTimes(1)
      expect(cache.getCalendarAutomation(createdEv.eventId)).toBeNull()

      cache.saveTaskChatMessage({
        id: 'msg-del-1',
        role: 'assistant',
        content: '已删除日程',
        actions: calendarActions,
        undoEntries,
        createdAt: now + 100
      })

      const chatService = new TaskChatService({
        cache,
        settingsStore,
        getBoard: async () => ({ rows: [] }) as never,
        getSessionDetail: async () => ({ state: null, summary: null }),
        searchSessions: async () => [],
        onAutomationSaved
      })
      const undoRes = await chatService.undoMessage('msg-del-1')
      expect(undoRes.ok).toBe(true)
      expect(onAutomationSaved).toHaveBeenCalledTimes(2)

      const restoredAuto = cache.getCalendarAutomation(createdEv.eventId)
      expect(restoredAuto).not.toBeNull()
      expect(restoredAuto?.priority).toBe('P0')
      expect(restoredAuto?.agentTool).toBe('codex')
      expect(restoredAuto?.allowEarlyStart).toBe(true)
      expect(restoredAuto?.deliveryMode).toBe('create_pr')
    } finally {
      cache.close()
    }
  })

  it('control_automation_task(retry) clears closedAt on cancelled failed tasks and rejects completed tasks', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_760_000_000_000
      const ev1 = cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title: 'Cancelled failed task',
        startAt: now,
        endAt: now + 30 * 60_000,
        allDay: false,
        notes: ''
      })
      cache.upsertCalendarAutomation(ev1.eventId, {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime(ev1.eventId, {
        status: 'failed',
        runState: 'cancelled',
        closedAt: now + 100,
        closedReason: 'stopped',
        lastError: 'prior failure'
      })

      const ev2 = cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title: 'Already completed task',
        startAt: now,
        endAt: now + 30 * 60_000,
        allDay: false,
        notes: ''
      })
      cache.upsertCalendarAutomation(ev2.eventId, {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime(ev2.eventId, {
        status: 'failed',
        runState: 'completed',
        closedAt: now + 200,
        closedReason: 'manual_accept'
      })

      const triggerNow = vi.fn(async (eventId: string) => ({
        ok: true,
        automation: cache.getCalendarAutomation(eventId) ?? undefined
      }))
      const settingsStore = new SettingsStore(cache)
      const workTaskService = new WorkTaskService({ cache })
      const baseCtx = {
        cache,
        settingsStore,
        defaultWindowStart: now,
        defaultWindowEnd: now + 86_400_000,
        nowMs: now,
        workTaskService,
        calendarSessionScheduler: { triggerNow, requestTick: vi.fn() } as never,
        getBoard: async () => ({ rows: [] }) as never,
        getSessionDetail: async () => ({ state: null, summary: null }),
        searchSessions: async () => [],
        seenRows: new Map<string, GanttRow>(),
        loadedSkill: null,
        calendarActions: [],
        undoEntries: []
      }

      const retryRes = await executeCalCodeTool(
        'control_automation_task',
        { action: 'retry', eventId: ev1.eventId },
        baseCtx
      )
      expect(retryRes.ok).toBe(true)
      const afterRetry = cache.getCalendarAutomation(ev1.eventId)
      expect(afterRetry?.closedAt).toBeNull()
      expect(afterRetry?.closedReason).toBeNull()
      expect(isSubtaskClosed(afterRetry)).toBe(false)

      const completedRetryRes = await executeCalCodeTool(
        'control_automation_task',
        { action: 'retry', eventId: ev2.eventId },
        baseCtx
      )
      expect(completedRetryRes.ok).toBe(false)
      expect(cache.getCalendarAutomation(ev2.eventId)?.runState).toBe('completed')
      expect(triggerNow).toHaveBeenCalledTimes(1)
    } finally {
      cache.close()
    }
  })

  it('SessionChatService detached-runner timeout triggers onTurnCompleted so automation does not stay stuck running', async () => {
    vi.useFakeTimers()
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const onTurnCompleted = vi.fn()
      const onTurnCancelled = vi.fn()
      let resolveDone!: (meta: DetachedRunMeta) => void
      const meta: DetachedRunMeta = {
        runId: 'run-timeout-1',
        tool: 'codex',
        sessionId: 'sess-t1',
        purpose: 'resume',
        origin: 'automation',
        runnerPid: 99999,
        childPid: 99998,
        lockToken: 'tok-1',
        cwd: '/tmp',
        startedAt: Date.now() - 10 * 60_000,
        finishedAt: null,
        exitCode: null,
        signal: null,
        spawnError: null
      }
      const stopSpy = vi.fn()
      const fakeHandle: DetachedRunHandle = {
        runId: meta.runId,
        meta,
        done: new Promise<DetachedRunMeta>((r) => {
          resolveDone = r
        }),
        onStdoutLine: () => () => undefined,
        onStderrChunk: () => () => undefined,
        stop: stopSpy,
        disconnect: () => undefined
      }
      const fakeRunner = {
        listRuns: () => [meta],
        isAlive: () => true,
        attachRun: () => fakeHandle
      } as unknown as DetachedCliRunner

      const svc = new SessionChatService({
        cache,
        settingsStore,
        detachedRunner: fakeRunner,
        onStream: () => undefined,
        onTurnCompleted,
        onTurnCancelled
      })
      svc.reattachActiveRuns()

      await vi.advanceTimersByTimeAsync(1_500)
      expect(stopSpy).toHaveBeenCalledTimes(1)
      expect(onTurnCompleted).toHaveBeenCalledTimes(1)
      expect(onTurnCompleted.mock.calls[0]?.[2]?.timeoutReason).toBe('idle')

      resolveDone({ ...meta, finishedAt: Date.now(), exitCode: null, signal: 'SIGTERM' })
      await Promise.resolve()
      expect(onTurnCancelled).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
      cache.close()
    }
  })
})

describe('Round 1 Batch 3 regressions: Triage, Reattach, Stop-During-Delivery, and Outbox', () => {
  it('TriageQueueService skips closed/cancelled and actively running/stopping automation rows in Loop 1', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const now = 1_760_000_000_000
      const evCancelled = makeEvent('ev-cancelled', 'Cancelled task', { startAt: now })
      const evRunning = makeEvent('ev-running', 'Delivering task', { startAt: now })
      cache.saveLocalCalendarCache({
        events: [evCancelled, evRunning],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })
      cache.upsertCalendarAutomation('ev-cancelled', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-cancelled', {
        status: 'created',
        runState: 'cancelled',
        createdSessionId: 'sess-cancelled',
        closedAt: now + 50,
        closedReason: 'stopped'
      })
      cache.upsertCalendarAutomation('ev-running', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-running', {
        status: 'created',
        runState: 'running',
        createdSessionId: 'sess-running'
      })

      const makeRow = (eventId: string, sessionId: string, title: string): GanttRow => ({
        rowId: `${cache.getTaskKeyForEvent(eventId)}::codex::${sessionId}`,
        taskKey: cache.getTaskKeyForEvent(eventId)!,
        projectName: 'calcode',
        taskTitle: title,
        tool: 'codex',
        sessionId,
        sessionTitle: title,
        status: 'answered',
        bindingSource: 'manual',
        plannedBlocks: [{ eventId, calendarName: 'Work', startAt: now, endAt: now + 30 * 60_000 }],
        turns: [],
        startedAt: now,
        endedAt: now + 1000,
        lastMessageTs: now + 1000
      })

      const triage = new TriageQueueService({
        cache,
        settingsStore,
        getBoardRows: () => [
          makeRow('ev-cancelled', 'sess-cancelled', 'Cancelled task'),
          makeRow('ev-running', 'sess-running', 'Delivering task')
        ],
        getSessionDetail: async () => ({ state: null }),
        sendSessionMessage: () => ({ ok: true }),
        now: () => now + 5000
      })

      expect(triage.listQueue()).toEqual([])
    } finally {
      cache.close()
    }
  })

  it('TriageQueueService Loop 2 builds canonical rowId and allows analyzeItem for out-of-window automation sessions', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache, {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8')
      })
      settingsStore.saveLlmProvider({
        id: 'prov-test',
        name: 'Test',
        presetId: 'custom',
        authMode: 'api-key',
        baseUrl: 'https://example.test/v1',
        models: ['test-model'],
        apiKey: 'test-api-key'
      })
      settingsStore.saveSettings({ activeLlmProviderId: 'prov-test', activeLlmModel: 'test-model' })

      const now = 1_760_000_000_000
      const ev = makeEvent('ev-oow', 'Yesterday failed subtask', { startAt: now - 86_400_000 })
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })
      cache.upsertCalendarAutomation('ev-oow', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-oow', {
        status: 'created',
        runState: 'waiting_human',
        createdSessionId: 'sess-oow',
        lastError: 'worktree has no diff'
      })
      const taskKey = cache.getTaskKeyForEvent('ev-oow')!

      const triage = new TriageQueueService({
        cache,
        settingsStore,
        getBoardRows: () => [],
        getSessionDetail: async () => ({
          state: {
            tool: 'codex',
            sessionId: 'sess-oow',
            title: 'Yesterday failed subtask',
            status: 'answered',
            startedAt: now - 86_400_000,
            endedAt: now - 86_300_000,
            lastMessageTs: now - 86_300_000,
            turns: []
          }
        }),
        sendSessionMessage: () => ({ ok: true }),
        fetchFn: (async () =>
          new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      blockerSummary: 'No edits produced in worktree',
                      riskLevel: 'low',
                      riskReason: 'Read-only check',
                      recommendedReply: 'Please inspect the diff and apply the fix.',
                      quickOptions: [
                        {
                          label: 'Ask to apply fix',
                          description: 'Send follow-up to apply changes',
                          reply: 'Please inspect the diff and apply the fix.',
                          recommended: true
                        }
                      ]
                    })
                  }
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )) as typeof fetch,
        now: () => now
      })

      const queue = triage.listQueue()
      expect(queue).toHaveLength(1)
      expect(queue[0]!.rowId).toBe(`${taskKey}::codex::sess-oow`)

      const analysisRes = await triage.analyzeItem({ tool: 'codex', sessionId: 'sess-oow' })
      expect(analysisRes.ok).toBe(true)
      expect(analysisRes.analysis?.blockerSummary).toBe('No edits produced in worktree')
    } finally {
      cache.close()
    }
  })

  it('GithubAutomationService.dispatchEventToChat reports dispatchedEventIds for batched parked comments', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_760_000_000_000
      const proj = cache.upsertProjectByPath('/tmp/calcode-gh-batch', 'CalCodeBatch')
      const binding = cache.upsertGithubBinding({
        provider: 'github',
        repo: 'acme/calcode',
        projectId: proj.id,
        defaultBranch: 'main',
        enabled: true,
        trustMode: 'auto',
        allowedHumans: ['alice', 'bob'],
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      })
      const ev = cache.createLocalCalendarEvent({
        projectName: proj.name,
        title: 'Issue #55',
        startAt: now,
        endAt: now + 30 * 60_000,
        allDay: false,
        notes: ''
      })
      cache.upsertCalendarAutomation(ev.eventId, {
        projectId: proj.id,
        projectName: proj.name,
        projectPath: proj.rootPath,
        sourceKind: 'github',
        sourceRef: 'acme/calcode#55',
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false,
        bindingId: binding.id
      })
      cache.updateCalendarAutomationRuntime(ev.eventId, {
        status: 'created',
        runState: 'ready',
        createdSessionId: 'sess-gh-55'
      })

      const c1 = cache.insertGithubTriggerEventIfNew({
        bindingId: binding.id,
        repo: 'acme/calcode',
        externalId: 'github:acme/calcode:comment:1',
        threadId: 'acme/calcode#55',
        kind: 'comment',
        senderLogin: 'alice',
        senderType: 'human',
        addressed: true,
        title: 'Issue #55',
        body: 'First feedback',
        url: 'https://github.com/acme/calcode/issues/55#issuecomment-1',
        labels: [],
        status: 'observing',
        eventAt: now + 100
      }).event
      const c2 = cache.insertGithubTriggerEventIfNew({
        bindingId: binding.id,
        repo: 'acme/calcode',
        externalId: 'github:acme/calcode:comment:2',
        threadId: 'acme/calcode#55',
        kind: 'comment',
        senderLogin: 'bob',
        senderType: 'human',
        addressed: true,
        title: 'Issue #55',
        body: 'Second feedback',
        url: 'https://github.com/acme/calcode/issues/55#issuecomment-2',
        labels: [],
        status: 'observing',
        eventAt: now + 200
      }).event
      cache.updateGithubTriggerEvent(c1.id, {
        status: 'observing',
        decisionOutcome: 'observe',
        calendarEventIds: [ev.eventId]
      })
      cache.updateGithubTriggerEvent(c2.id, {
        status: 'observing',
        decisionOutcome: 'observe',
        calendarEventIds: [ev.eventId]
      })

      const workTaskService = new WorkTaskService({
        cache,
        sendSessionMessage: () => ({ ok: true })
      })
      const dispatchTriggerBatch = createDeterministicTriggerDispatcher({
        cache,
        workTaskService
      })
      const ghService = new GithubAutomationService({
        cache,
        getBackgroundRunningCount: () => 0,
        dispatchTriggerBatch
      })

      const res = await ghService.dispatchEventToChat(c1.id)
      expect(res.ok).toBe(true)
      expect((res as { dispatchedEventIds?: string[] }).dispatchedEventIds).toEqual([c1.id, c2.id])
    } finally {
      cache.close()
    }
  })

  it('CalendarSessionScheduler.reattachActiveRuns tracks EventKit ID migration and preserves stopping->cancelled', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_760_000_000_000
      const ev1 = makeEvent('local-reattach-1', 'Reattach migrated task', { startAt: now })
      const ev2 = makeEvent('local-reattach-stop', 'Reattach stopping task', { startAt: now })
      cache.saveLocalCalendarCache({
        events: [ev1, ev2],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })

      cache.upsertCalendarAutomation('local-reattach-1', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('local-reattach-1', {
        status: 'created',
        runState: 'running',
        createdSessionId: 'sess-re-1',
        activeRunId: 'run-re-1',
        triggeredAt: now
      })

      cache.upsertCalendarAutomation('local-reattach-stop', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('local-reattach-stop', {
        status: 'running',
        runState: 'running',
        createdSessionId: null,
        activeRunId: 'run-re-stop',
        triggeredAt: now + 1
      })

      let resolveOutcome1!: (o: { exitCode: number | null; signal: NodeJS.Signals | null; stdoutTail: string; stderrTail: string; isTransientError: boolean }) => void
      let resolveOutcome2!: (o: { exitCode: number | null; signal: NodeJS.Signals | null; stdoutTail: string; stderrTail: string; isTransientError: boolean }) => void
      let resolveSid2!: (sid: string | null) => void
      const onFirstTurnCompleted = vi.fn()

      const fakeRunner = {
        readMeta: (runId: string): DetachedRunMeta | null => ({
          runId,
          tool: 'codex',
          sessionId: runId === 'run-re-1' ? 'sess-re-1' : null,
          purpose: 'launch',
          origin: 'automation',
          runnerPid: 12345,
          childPid: 12346,
          lockToken: 'tok-re',
          cwd: '/tmp',
          startedAt: now,
          finishedAt: null,
          exitCode: null,
          signal: null,
          spawnError: null
        }),
        isAlive: () => true,
        stopRun: () => ({ ok: true })
      } as unknown as DetachedCliRunner

      const scheduler = new CalendarSessionScheduler({
        cache,
        detachedRunner: fakeRunner,
        launchSession: async () => {
          throw new Error('unused')
        },
        attachRun: ({ runId, tool }) => {
          if (runId === 'run-re-1') {
            const firstTurnOutcome = new Promise<{
              exitCode: number | null
              signal: NodeJS.Signals | null
              stdoutTail: string
              stderrTail: string
              isTransientError: boolean
            }>((r) => {
              resolveOutcome1 = r
            })
            return {
              runId,
              tool,
              sessionIdPromise: Promise.resolve('sess-re-1'),
              firstTurnOutcome,
              firstTurnDone: firstTurnOutcome.then(() => undefined)
            }
          }
          const firstTurnOutcome = new Promise<{
            exitCode: number | null
            signal: NodeJS.Signals | null
            stdoutTail: string
            stderrTail: string
            isTransientError: boolean
          }>((r) => {
            resolveOutcome2 = r
          })
          return {
            runId,
            tool,
            sessionIdPromise: new Promise((r) => {
              resolveSid2 = r
            }),
            firstTurnOutcome,
            firstTurnDone: firstTurnOutcome.then(() => undefined)
          }
        },
        onFirstTurnCompleted,
        now: () => now + 5000
      })

      const reattached = scheduler.reattachActiveRuns()
      expect(reattached.reattachedCount).toBe(2)

      // Migrate local-reattach-1 -> ek-reattach-1 while run is alive
      cache.migrateCalendarAutomationEventId('local-reattach-1', 'ek-reattach-1')
      resolveOutcome1({ exitCode: 0, signal: null, stdoutTail: '', stderrTail: '', isTransientError: false })
      await new Promise((r) => setTimeout(r, 20))

      expect(cache.getCalendarAutomation('ek-reattach-1')?.activeRunId).toBeNull()
      expect(onFirstTurnCompleted).toHaveBeenCalledTimes(1)
      expect(onFirstTurnCompleted.mock.calls[0]?.[0]?.eventId).toBe('ek-reattach-1')

      // Mark local-reattach-stop as stopping before exit with no session ID
      cache.updateCalendarAutomationRuntime('local-reattach-stop', {
        runState: 'stopping',
        autoCreateSession: false,
        closedReason: 'manual_stop',
        closedAt: null
      })
      resolveSid2(null)
      resolveOutcome2({ exitCode: null, signal: 'SIGTERM', stdoutTail: '', stderrTail: '', isTransientError: false })
      await new Promise((r) => setTimeout(r, 20))

      const stoppedAuto = cache.getCalendarAutomation('local-reattach-stop')
      expect(stoppedAuto?.runState).toBe('cancelled')
      expect(stoppedAuto?.status).toBe('pending')
      expect(stoppedAuto?.activeRunId).toBeNull()
      expect(stoppedAuto?.closedAt).not.toBeNull()
    } finally {
      cache.close()
    }
  })

  it('AutomationOutboxService.approveAndSend preserves status=gone instead of resurrecting to draft', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_760_000_000_000
      const binding = cache.upsertGithubBinding({
        provider: 'github',
        repo: 'acme/calcode',
        defaultBranch: 'main',
        enabled: true,
        trustMode: 'auto',
        replyMode: 'draft'
      })
      const outbox = new AutomationOutboxService({
        cache,
        postGithubComment: async () => ({
          ok: false,
          permanentGone: true,
          error: 'HTTP 404 Not Found'
        }),
        now: () => now
      })
      const item = outbox.enqueueReply({
        binding,
        id: 'ob-gone-1',
        targetKind: 'issue_comment',
        targetNumber: 404,
        purpose: 'acknowledgement',
        body: 'Working on this.'
      })!
      expect(item.status).toBe('draft')

      const res = await outbox.approveAndSend('ob-gone-1', undefined, 'Working on this.')
      expect(res.ok).toBe(false)
      expect(cache.getOutboxItem('ob-gone-1')?.status).toBe('gone')
    } finally {
      cache.close()
    }
  })

  it('stopSubtask during in-flight delivery enters stopping and prevents TaskDeliveryVerifier from overwriting to in_review', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = 1_760_000_000_000
      const ev = cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title: 'PR delivery race',
        startAt: now,
        endAt: now + 30 * 60_000,
        allDay: false,
        notes: ''
      })
      cache.upsertCalendarAutomation(ev.eventId, {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        deliveryMode: 'create_pr'
      })
      cache.updateCalendarAutomationRuntime(ev.eventId, {
        status: 'created',
        runState: 'running',
        createdSessionId: 'sess-deliv',
        worktreePath: '/tmp/fake-wt-deliv',
        worktreeBranch: 'calcode/pr-deliv'
      })

      let verifierRef!: TaskDeliveryVerifier
      const workTaskService = new WorkTaskService({
        cache,
        isSubtaskDelivering: (id) => verifierRef.isDelivering(id),
        now: () => now + 1000
      })

      let releasePush!: () => void
      const pushStarted = new Promise<void>((resolve) => {
        verifierRef = new TaskDeliveryVerifier({
          cache,
          workTaskService,
          resolveRemoteSource: async () => ({
            provider: 'github',
            repo: 'acme/calcode',
            remoteUrl: 'https://github.com/acme/calcode.git'
          }),
          getWorktreeSummary: async () => ({
            exists: true,
            branch: 'calcode/pr-deliv',
            headSha: 'abc123',
            dirtyFiles: 1,
            aheadCount: 1,
            behindCount: 0
          }),
          commitAndPush: async () => {
            resolve()
            await new Promise<void>((r) => {
              releasePush = r
            })
            return { ok: true, committed: true, pushed: true, branch: 'calcode/pr-deliv' }
          },
          createPr: async () => ({
            ok: true,
            number: 99,
            url: 'https://github.com/acme/calcode/pull/99',
            existed: false
          }),
          now: () => now + 2000
        })
      })

      const deliveryPromise = verifierRef.verifySubtaskAfterTurn(
        ev.eventId,
        { exitCode: 0, signal: null, stdoutTail: '', stderrTail: '', isTransientError: false },
        { origin: 'automation' }
      )
      await pushStarted

      const stopRes = await workTaskService.stopSubtask(ev.eventId, 'manual_stop')
      expect(stopRes.state).toBe('stopping')
      expect(cache.getCalendarAutomation(ev.eventId)?.runState).toBe('stopping')

      releasePush()
      await deliveryPromise

      const finalAuto = cache.getCalendarAutomation(ev.eventId)
      expect(finalAuto?.runState).toBe('cancelled')
      expect(finalAuto?.closedAt).not.toBeNull()
    } finally {
      cache.close()
    }
  })
})

describe('Situation B regressions: completing in Gantt or Triage syncs Calendar immediately', () => {
  it('Triage dismissItem(markCompleted=true) closes calendar_event_automation and updates completedManualEventIds for auto-matched sessions', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const now = 1_760_000_000_000
      const ev = makeEvent('ev-triage-auto-match', '统一 Template 与 FDA 适配', {
        startAt: now,
        projectName: 'demoso'
      })
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })
      cache.upsertCalendarAutomation('ev-triage-auto-match', {
        projectId: null,
        projectName: 'demoso',
        priority: 'P0',
        agentTool: null,
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-triage-auto-match', {
        runState: 'ready'
      })
      const taskKey = cache.getTaskKeyForEvent('ev-triage-auto-match')!
      // Note: auto-matched session has NO row in task_session_bindings!
      const onAutomationUpdated = vi.fn()
      const onAutomationMutated = vi.fn()
      const triage = new TriageQueueService({
        cache,
        settingsStore,
        getBoardRows: () => [],
        getSessionDetail: async () => ({ state: null }),
        sendSessionMessage: () => ({ ok: true }),
        onAutomationUpdated,
        onAutomationMutated,
        now: () => now + 5000
      })

      triage.dismissItem({
        tool: 'codex',
        sessionId: 'sess-auto-matched',
        lastMessageTs: now + 1000,
        taskKey,
        taskTitle: ev.title,
        markCompleted: true
      })

      const after = cache.getCalendarAutomation('ev-triage-auto-match')
      expect(after?.runState).toBe('completed')
      expect(after?.closedAt).not.toBeNull()
      expect(cache.listCompletedManualEventIds().has('ev-triage-auto-match')).toBe(true)
      expect(onAutomationUpdated).toHaveBeenCalledTimes(1)
      expect(onAutomationUpdated.mock.calls[0]?.[0]?.runState).toBe('completed')
      expect(onAutomationMutated).toHaveBeenCalledTimes(1)
    } finally {
      cache.close()
    }
  })

  it('Gantt setGanttCompletion closes automation across all planned blocks when eventId is null and notifies onAutomationUpdated', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const now = 1_760_000_000_000
      // Two planned blocks sharing one taskKey (so singlePlannedBlock(row) returns null in UI)
      cache.upsertCalendarTasks([
        {
          taskKey: 'tk-multi-block',
          projectName: 'demoso',
          taskTitle: 'Multi-block task',
          updatedAt: now,
          plannedBlocks: [
            { eventId: 'ev-blk-1', calendarName: 'Work', startAt: now, endAt: now + 1800_000 },
            { eventId: 'ev-blk-2', calendarName: 'Work', startAt: now + 3600_000, endAt: now + 5400_000 }
          ]
        }
      ])
      cache.upsertCalendarAutomation('ev-blk-2', {
        projectId: null,
        projectName: 'demoso',
        priority: 'P0',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-blk-2', {
        status: 'created',
        runState: 'ready',
        createdSessionId: 'sess-mb-1'
      })
      cache.addManualBinding('tk-multi-block', 'codex', 'sess-mb-1')

      const state: SessionRuntimeState = {
        tool: 'codex',
        sessionId: 'sess-mb-1',
        title: 'Multi-block task',
        status: 'answered',
        startedAt: now,
        endedAt: now + 1000,
        lastMessageTs: now + 1000,
        turns: []
      }
      const adapter = makeFakeAdapter('codex', [
        {
          item: {
            tool: 'codex',
            sessionId: 'sess-mb-1',
            title: 'Multi-block task',
            cwd: '/tmp/demoso',
            createdAt: now,
            updatedAt: now + 1000
          },
          state
        }
      ])
      const onAutomationUpdated = vi.fn()
      const orchestrator = new BoardOrchestrator({
        cache,
        settingsStore,
        adapters: { codex: adapter },
        onAutomationUpdated,
        now: () => now + 5000
      })

      await orchestrator.setGanttCompletion({
        taskKey: 'tk-multi-block',
        tool: 'codex',
        sessionId: 'sess-mb-1',
        bindingSource: 'manual',
        eventId: null,
        lastMessageTs: now + 1000,
        previous: null
      })

      expect(cache.getCalendarAutomation('ev-blk-2')?.runState).toBe('completed')
      expect(cache.getCalendarAutomation('ev-blk-2')?.closedAt).not.toBeNull()
      expect(onAutomationUpdated).toHaveBeenCalledTimes(1)
      expect(onAutomationUpdated.mock.calls[0]?.[0]?.eventId).toBe('ev-blk-2')
    } finally {
      cache.close()
    }
  })

  it('setGanttCompletion IPC notifies onAutomationMutated so Calendar refreshes completed state immediately', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const onAutomationMutated = vi.fn()
      const requestTick = vi.fn()
      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      registerBoardAndSettingsIpc({
        deps: {
          systemLanguage: 'zh-CN',
          isTrustedSender: () => true,
          orchestrator: {
            setGanttCompletion: vi.fn(async () => ({ synced: false, message: '已标记完成' }))
          } as unknown as BoardOrchestrator,
          helperPath: '',
          cache,
          settingsStore,
          taskChatService: {} as never,
          sessionChatService: {} as never,
          calendarSessionScheduler: { requestTick } as never,
          quotaService: {} as never,
          analyticsService: {} as never,
          githubAutomationService: {} as never,
          onAutomationMutated,
          pickProjectFolder: async () => null
        },
        handle: (name, fn) => {
          handlers.set(name, fn as (...args: unknown[]) => unknown)
        }
      })

      await handlers.get('setGanttCompletion')!({
        taskKey: 'tk-1',
        tool: null,
        sessionId: null,
        bindingSource: 'none',
        eventId: 'ev-1',
        lastMessageTs: null,
        previous: null
      })
      expect(requestTick).toHaveBeenCalledTimes(1)
      expect(onAutomationMutated).toHaveBeenCalledTimes(1)
    } finally {
      cache.close()
    }
  })

  it('setSubtaskCompletion IPC notifies onAutomationUpdated and onAutomationMutated on reopen', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const now = 1_760_000_000_000
      const ev = makeEvent('ev-sub-notify', 'Notify calendar on reopen', { startAt: now })
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })
      cache.upsertCalendarAutomation('ev-sub-notify', {
        projectId: null,
        projectName: 'demoso',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-sub-notify', {
        status: 'created',
        runState: 'completed',
        createdSessionId: 'sess-sn',
        closedAt: now,
        closedReason: 'manual_accept'
      })
      const taskKey = cache.getTaskKeyForEvent('ev-sub-notify')!
      cache.setLocalCompletion(taskKey, 'codex', 'sess-sn', now)

      const onAutomationUpdated = vi.fn()
      const onAutomationMutated = vi.fn()
      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      registerCalendarAndProjectsIpc({
        deps: {
          systemLanguage: 'zh-CN',
          isTrustedSender: () => true,
          orchestrator: {} as BoardOrchestrator,
          helperPath: '',
          cache,
          settingsStore,
          taskChatService: {} as never,
          sessionChatService: {} as never,
          calendarSessionScheduler: { requestTick: vi.fn() } as never,
          quotaService: {} as never,
          analyticsService: {} as never,
          githubAutomationService: {} as never,
          onAutomationUpdated,
          onAutomationMutated,
          pickProjectFolder: async () => null
        },
        handle: (name, fn) => {
          handlers.set(name, fn as (...args: unknown[]) => unknown)
        }
      })

      await handlers.get('setSubtaskCompletion')!({
        taskKey,
        completed: false,
        tool: 'codex',
        sessionId: 'sess-sn'
      })
      expect(onAutomationUpdated).toHaveBeenCalledTimes(1)
      expect(onAutomationUpdated.mock.calls[0]?.[0]?.runState).toBe('ready')
      expect(onAutomationMutated).toHaveBeenCalledTimes(1)
    } finally {
      cache.close()
    }
  })
})
