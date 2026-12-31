// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLDivElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { registerCalendarAndProjectsIpc } from '../src/main/ipc/calendar-and-projects'
import type { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { SettingsStore } from '../src/main/services/settings-store'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  GanttRow,
  SetSubtaskCompletionInput,
  SetSubtaskCompletionResult
} from '../src/shared/types'
import { resolveCalendarEventCompletionControl } from '../src/renderer/src/utils/gantt-completion'

declare const window: Window
const { document } = window

const BASE_TS = new Date(2026, 11, 31, 10, 0, 0).getTime()

function makeEvent(
  eventId: string,
  overrides: Partial<CalendarEventItem> = {}
): CalendarEventItem {
  return {
    eventId,
    baseEventId: eventId,
    occurrenceAt: BASE_TS,
    isRecurring: false,
    title: 'Implement calendar completion menu',
    startAt: BASE_TS,
    endAt: BASE_TS + 3600_000,
    calendarName: 'Work',
    calendarType: 'local',
    isReadOnly: false,
    allDay: false,
    projectName: 'calcode',
    notes: '',
    ...overrides
  }
}

function makeAuto(
  eventId: string,
  overrides: Partial<CalendarEventAutomation> = {}
): CalendarEventAutomation {
  return {
    eventId,
    projectId: 'proj-1',
    projectName: 'calcode',
    projectPath: '/workspace/calcode',
    agentTool: 'codex',
    agentModel: null,
    agentEffort: null,
    autoCreateSession: true,
    createWorktree: false,
    baseBranch: null,
    status: 'created',
    runState: 'ready',
    updatedAt: BASE_TS,
    ...overrides
  }
}

function makeRow(eventId: string, overrides: Partial<GanttRow> = {}): GanttRow {
  return {
    rowId: `tk-${eventId}::codex::sess-1`,
    taskKey: `tk-${eventId}`,
    projectName: 'calcode',
    taskTitle: 'Implement calendar completion menu',
    tool: 'codex',
    sessionId: 'sess-1',
    sessionTitle: 'Session 1',
    bindingSource: 'manual',
    status: 'answered',
    startedAt: BASE_TS,
    endedAt: BASE_TS + 1800_000,
    plannedBlocks: [
      { eventId, startAt: BASE_TS, endAt: BASE_TS + 3600_000, calendarName: 'Work' }
    ],
    turns: [],
    ...overrides
  }
}

describe('resolveCalendarEventCompletionControl', () => {
  it('hides completion for plain non-task calendar events', () => {
    const plainEvent = makeEvent('plain-1', { projectName: null })
    const control = resolveCalendarEventCompletionControl({ event: plainEvent })
    expect(control.visible).toBe(false)
  })

  it('exposes mark-completed for open single-row tasks and keeps exact Gantt row parity', () => {
    const ev = makeEvent('ev-open')
    const row = makeRow('ev-open', { status: 'answered' })
    const control = resolveCalendarEventCompletionControl({
      event: ev,
      automation: makeAuto('ev-open'),
      matchedRows: [row]
    })
    expect(control).toEqual({
      visible: true,
      completed: false,
      needsQuestioningConfirm: false,
      matchedSingleRow: row
    })
  })

  it('exposes reopen for locally completed tasks and hides native-archived or unavailable rows', () => {
    const ev = makeEvent('ev-done')
    const localRow = makeRow('ev-done', { status: 'completed', completion: 'local' })
    expect(
      resolveCalendarEventCompletionControl({
        event: ev,
        matchedRows: [localRow]
      })
    ).toEqual({
      visible: true,
      completed: true,
      needsQuestioningConfirm: false,
      matchedSingleRow: localRow
    })

    expect(
      resolveCalendarEventCompletionControl({
        event: ev,
        matchedRows: [makeRow('ev-done', { status: 'completed', completion: 'native' })]
      }).visible
    ).toBe(false)

    expect(
      resolveCalendarEventCompletionControl({
        event: ev,
        matchedRows: [makeRow('ev-done', { bindingSource: 'unavailable', status: 'unlinked' })]
      }).visible
    ).toBe(false)
  })

  it('hides completion while running, answering, stopping, or cancelled', () => {
    const ev = makeEvent('ev-run')
    expect(
      resolveCalendarEventCompletionControl({
        event: ev,
        automation: makeAuto('ev-run', { status: 'running', runState: 'running' })
      }).visible
    ).toBe(false)

    expect(
      resolveCalendarEventCompletionControl({
        event: ev,
        automation: makeAuto('ev-run', { runState: 'stopping' })
      }).visible
    ).toBe(false)

    expect(
      resolveCalendarEventCompletionControl({
        event: ev,
        automation: makeAuto('ev-run', { runState: 'cancelled', closedAt: BASE_TS })
      }).visible
    ).toBe(false)

    expect(
      resolveCalendarEventCompletionControl({
        event: ev,
        matchedRows: [makeRow('ev-run', { status: 'answering' })]
      }).visible
    ).toBe(false)
  })

  it('supports off-window calendar tasks without loaded Gantt rows and detects questioning confirm', () => {
    const ev = makeEvent('ev-other-week')
    expect(
      resolveCalendarEventCompletionControl({
        event: ev,
        automation: makeAuto('ev-other-week', { runState: 'waiting_human' })
      })
    ).toEqual({
      visible: true,
      completed: false,
      needsQuestioningConfirm: true,
      matchedSingleRow: null
    })

    expect(
      resolveCalendarEventCompletionControl({
        event: ev,
        completedManualEventIds: new Set(['ev-other-week'])
      })
    ).toEqual({
      visible: true,
      completed: true,
      needsQuestioningConfirm: false,
      matchedSingleRow: null
    })
  })

  it('handles multi-session tasks without allowing completion when any sibling is answering', () => {
    const ev = makeEvent('ev-multi')
    const openA = makeRow('ev-multi', { rowId: 'a', sessionId: 's1', status: 'answered' })
    const openB = makeRow('ev-multi', { rowId: 'b', sessionId: 's2', status: 'questioning' })
    const answeringB = makeRow('ev-multi', { rowId: 'b', sessionId: 's2', status: 'answering' })

    expect(
      resolveCalendarEventCompletionControl({ event: ev, matchedRows: [openA, answeringB] }).visible
    ).toBe(false)

    expect(
      resolveCalendarEventCompletionControl({ event: ev, matchedRows: [openA, openB] })
    ).toEqual({
      visible: true,
      completed: false,
      needsQuestioningConfirm: true,
      matchedSingleRow: null
    })

    const doneA = makeRow('ev-multi', { rowId: 'a', sessionId: 's1', status: 'completed', completion: 'local' })
    const doneB = makeRow('ev-multi', { rowId: 'b', sessionId: 's2', status: 'completed', completion: 'local' })
    expect(
      resolveCalendarEventCompletionControl({ event: ev, matchedRows: [doneA, doneB] })
    ).toEqual({
      visible: true,
      completed: true,
      needsQuestioningConfirm: false,
      matchedSingleRow: null
    })
  })
})

describe('CalendarContextMenu completion action UI', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLanguagePreference('zh-CN')
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    initializeLanguage('system', 'zh-CN')
    vi.unstubAllGlobals()
  })

  async function renderMenu(props: Record<string, unknown>) {
    const { CalendarContextMenu } = await vi.importActual<{
      CalendarContextMenu: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarContextMenu')
    await act(async () => {
      root.render(
        createElement(CalendarContextMenu, {
          rangeEndAt: BASE_TS + 86_400_000,
          selectedEventIdsCount: 1,
          selectedEventIdSet: new Set(['ev-menu']),
          clipboardEvents: [],
          getSelectedEvents: () => [],
          onClose: vi.fn(),
          onEditEvent: vi.fn(),
          onCreateEventAtSlot: vi.fn(),
          onCopyEvents: vi.fn(),
          onRemoveEvent: vi.fn(),
          onRemoveEvents: vi.fn(),
          onDuplicateEvents: vi.fn(),
          onPasteEvents: vi.fn(),
          ...props
        })
      )
    })
  }

  it('renders 标记完成 for an open calendar task and invokes onToggleEventCompletion + onClose', async () => {
    const ev = makeEvent('ev-menu')
    const auto = makeAuto('ev-menu')
    const onClose = vi.fn()
    const onToggleEventCompletion = vi.fn()

    await renderMenu({
      contextMenu: { kind: 'event', x: 120, y: 120, event: ev },
      automationsMap: { 'ev-menu': auto },
      completedManualEventIds: new Set<string>(),
      onClose,
      onToggleEventCompletion
    })

    const buttons = Array.from(host.querySelectorAll('button')) as unknown as HTMLButtonElement[]
    const completeBtn = buttons.find((btn) => btn.textContent?.includes('标记完成'))
    expect(completeBtn).toBeTruthy()

    await act(async () => {
      completeBtn!.click()
    })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onToggleEventCompletion).toHaveBeenCalledWith(ev, {
      automation: auto,
      completedManualEventIds: expect.any(Set)
    })
  })

  it('renders 重新打开任务 (and English Reopen task) for completed tasks and hides for running or plain events', async () => {
    const ev = makeEvent('ev-menu')
    const onToggleEventCompletion = vi.fn()

    await renderMenu({
      contextMenu: { kind: 'event', x: 120, y: 120, event: ev },
      automationsMap: { 'ev-menu': makeAuto('ev-menu', { runState: 'completed', closedAt: BASE_TS }) },
      onToggleEventCompletion
    })
    expect(host.textContent).toContain('重新打开任务')
    expect(host.textContent).not.toContain('标记完成')

    setLanguagePreference('en')
    await renderMenu({
      contextMenu: { kind: 'event', x: 120, y: 120, event: ev },
      automationsMap: { 'ev-menu': makeAuto('ev-menu', { runState: 'completed', closedAt: BASE_TS }) },
      onToggleEventCompletion
    })
    expect(host.textContent).toContain('Reopen task')

    setLanguagePreference('zh-CN')
    await renderMenu({
      contextMenu: { kind: 'event', x: 120, y: 120, event: ev },
      automationsMap: { 'ev-menu': makeAuto('ev-menu', { status: 'running', runState: 'running' }) },
      onToggleEventCompletion
    })
    expect(host.textContent).not.toContain('标记完成')
    expect(host.textContent).not.toContain('重新打开任务')

    const plainEvent = makeEvent('ev-plain', { projectName: null })
    await renderMenu({
      contextMenu: { kind: 'event', x: 120, y: 120, event: plainEvent },
      automationsMap: {},
      onToggleEventCompletion
    })
    expect(host.textContent).not.toContain('标记完成')
    expect(host.textContent).not.toContain('重新打开任务')
  })
})

describe('setSubtaskCompletion IPC by eventId (calendar context completion)', () => {
  function setupIpcHarness(cache: AppCacheDb) {
    const settingsStore = new SettingsStore(cache)
    const requestTick = vi.fn()
    const notifyBoardUpdated = vi.fn()
    const onBoardChanged = vi.fn()
    const onAutomationMutated = vi.fn()
    const onAutomationUpdated = vi.fn()
    const syncTriageRowsForTaskCompletion = vi.fn()

    const workTaskService = new WorkTaskService({
      cache,
      now: () => BASE_TS,
      onAutomationUpdated,
      onAutomationMutated,
      onBoardChanged
    })

    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    registerCalendarAndProjectsIpc({
      deps: {
        systemLanguage: 'zh-CN',
        isTrustedSender: () => true,
        orchestrator: {
          syncTriageRowsForTaskCompletion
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
        workTaskService,
        triageQueueService: { notifyBoardUpdated } as never,
        onBoardChanged,
        onAutomationMutated,
        onAutomationUpdated,
        pickProjectFolder: async () => null
      },
      handle: (name, fn) => {
        handlers.set(name, fn as (...args: unknown[]) => unknown)
      }
    })

    return {
      setSubtaskCompletion: handlers.get('setSubtaskCompletion') as (
        input: SetSubtaskCompletionInput
      ) => Promise<SetSubtaskCompletionResult>,
      requestTick,
      notifyBoardUpdated,
      onBoardChanged,
      onAutomationUpdated,
      syncTriageRowsForTaskCompletion
    }
  }

  it('completes and reopens a calendar manual project task via eventId alone', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const ev = makeEvent('ev-cal-manual')
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: BASE_TS
      })
      const taskKey = cache.getTaskKeyForEvent('ev-cal-manual')!
      expect(taskKey).toBeTruthy()

      const harness = setupIpcHarness(cache)
      const doneRes = await harness.setSubtaskCompletion({
        eventId: 'ev-cal-manual',
        completed: true
      })
      expect(doneRes.ok).toBe(true)
      expect(doneRes.status).toBe('completed')
      expect(cache.listCompletedManualEventIds().has('ev-cal-manual')).toBe(true)
      expect(harness.syncTriageRowsForTaskCompletion).toHaveBeenCalledWith(
        taskKey,
        true,
        [{ tool: null, sessionId: null }]
      )
      expect(harness.requestTick).toHaveBeenCalled()

      const reopenRes = await harness.setSubtaskCompletion({
        eventId: 'ev-cal-manual',
        completed: false
      })
      expect(reopenRes.ok).toBe(true)
      expect(reopenRes.status).toBe('reopened')
      expect(cache.listCompletedManualEventIds().has('ev-cal-manual')).toBe(false)
      expect(harness.syncTriageRowsForTaskCompletion).toHaveBeenCalledWith(taskKey, false)
    } finally {
      cache.close()
    }
  })

  it('completes and reopens a scheduled automation task via eventId and blocks when running', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const ev = makeEvent('ev-cal-auto')
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: BASE_TS
      })
      cache.upsertCalendarAutomation('ev-cal-auto', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      })

      const harness = setupIpcHarness(cache)

      // While running, completion must be rejected without closing automation.
      cache.updateCalendarAutomationRuntime('ev-cal-auto', {
        status: 'running',
        runState: 'running'
      })
      const blocked = await harness.setSubtaskCompletion({
        eventId: 'ev-cal-auto',
        completed: true
      })
      expect(blocked.ok).toBe(false)
      expect(blocked.status).toBe('running')
      expect(cache.getCalendarAutomation('ev-cal-auto')?.runState).toBe('running')

      // Once settled, complete + reopen by eventId must keep automation & gantt_completions in sync.
      cache.updateCalendarAutomationRuntime('ev-cal-auto', {
        status: 'pending',
        runState: null
      })
      const doneRes = await harness.setSubtaskCompletion({
        eventId: 'ev-cal-auto',
        completed: true
      })
      expect(doneRes.ok).toBe(true)
      expect(cache.getCalendarAutomation('ev-cal-auto')?.runState).toBe('completed')
      expect(cache.getCalendarAutomation('ev-cal-auto')?.autoCreateSession).toBe(false)
      expect(cache.listCompletedManualEventIds().has('ev-cal-auto')).toBe(true)

      const reopenRes = await harness.setSubtaskCompletion({
        eventId: 'ev-cal-auto',
        completed: false
      })
      expect(reopenRes.ok).toBe(true)
      expect(cache.getCalendarAutomation('ev-cal-auto')?.runState).toBeNull()
      expect(cache.getCalendarAutomation('ev-cal-auto')?.closedAt).toBeNull()
      expect(cache.listCompletedManualEventIds().has('ev-cal-auto')).toBe(false)
    } finally {
      cache.close()
    }
  })

  it('completes and reopens an automation-only event without a task_planned_blocks row', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const ev = makeEvent('ev-priority-only', { projectName: null })
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: BASE_TS
      })
      cache.upsertCalendarAutomation('ev-priority-only', {
        projectId: null,
        projectName: null,
        priority: 'P0',
        agentTool: null,
        autoCreateSession: false,
        createWorktree: false
      })
      expect(cache.getTaskKeyForEvent('ev-priority-only')).toBeUndefined()

      const harness = setupIpcHarness(cache)
      const doneRes = await harness.setSubtaskCompletion({
        eventId: 'ev-priority-only',
        completed: true
      })
      expect(doneRes.ok).toBe(true)
      expect(cache.getCalendarAutomation('ev-priority-only')?.runState).toBe('completed')

      const reopenRes = await harness.setSubtaskCompletion({
        eventId: 'ev-priority-only',
        completed: false
      })
      expect(reopenRes.ok).toBe(true)
      expect(cache.getCalendarAutomation('ev-priority-only')?.runState).toBeNull()
      expect(cache.getCalendarAutomation('ev-priority-only')?.closedAt).toBeNull()
    } finally {
      cache.close()
    }
  })
})
