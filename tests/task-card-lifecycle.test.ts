// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLDivElement, HTMLElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import type {
  BoardSnapshot,
  CalendarEventAutomation,
  CalendarEventItem,
  ElectronAPI,
  GanttRow,
  SubtaskDeliverySnapshot,
  TriageQueueItem
} from '../src/shared/types'
import {
  findMatchingTriageItem,
  findOpenTaskTabIdsClosedByAutomation,
  getTaskCardPresentation,
  isTerminalTaskCardState,
  reconcileOpenTaskCards,
  resolveLiveRowStatusByEventId,
  resolveTaskCardLifecycleState,
  resolveTaskCardLinkTarget,
  resolveTriageEntryKey
} from '../src/renderer/src/utils/task-card-lifecycle'
import {
  calendarTaskStatusLabel,
  countCalendarEventsByStatus,
  filterCalendarEventsByStatus,
  resolveCalendarTaskStatus
} from '../src/renderer/src/utils/calendar-task-status'
import { useAutomationStore } from '../src/renderer/src/stores/automation-store'
import { useBoardStore } from '../src/renderer/src/stores/board-store'
import { useCalendarStore } from '../src/renderer/src/stores/calendar-store'
import { useChatStore } from '../src/renderer/src/stores/chat-store'
import { useSettingsStore } from '../src/renderer/src/stores/settings-store'
import { mountAppBootstrap } from '../src/renderer/src/stores/useAppBootstrap'

declare const window: Window
const { document } = window

const BASE_DAY = new Date(2026, 11, 30, 9, 0, 0).getTime()
const HOUR_MS = 3_600_000

function makeRow(rowId: string, overrides: Partial<GanttRow> = {}): GanttRow {
  return {
    rowId,
    taskKey: `task-${rowId}`,
    projectName: 'calcode',
    taskTitle: `Task ${rowId}`,
    plannedBlocks: [
      {
        eventId: `ev-${rowId}`,
        calendarName: 'Work',
        startAt: BASE_DAY,
        endAt: BASE_DAY + HOUR_MS
      }
    ],
    tool: 'codex',
    sessionId: `sess-${rowId}`,
    sessionTitle: `Session ${rowId}`,
    bindingSource: 'manual',
    status: 'answering',
    startedAt: BASE_DAY,
    endedAt: null,
    turns: [
      {
        turnIndex: 0,
        userSentAt: BASE_DAY + 60_000,
        assistantReplyAt: null,
        blueEndAt: null,
        userPreview: 'Implement feature',
        assistantPreview: '',
        userText: 'Implement feature',
        assistantText: '',
        isQuestioningBack: false
      }
    ],
    ...overrides
  }
}

function makeAutomation(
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
    createWorktree: true,
    baseBranch: 'main',
    status: 'created',
    runState: 'running',
    updatedAt: BASE_DAY,
    ...overrides
  }
}

function makeEvent(eventId: string, title: string, startAt = BASE_DAY): CalendarEventItem {
  return {
    eventId,
    baseEventId: eventId,
    occurrenceAt: startAt,
    isRecurring: false,
    title,
    startAt,
    endAt: startAt + HOUR_MS,
    calendarName: 'Work',
    calendarType: 'local',
    isReadOnly: false,
    allDay: false,
    projectName: 'calcode',
    notes: ''
  }
}

function makeTriageItem(rowId: string, eventId: string, overrides: Partial<TriageQueueItem> = {}): TriageQueueItem {
  return {
    itemId: `codex:sess-${rowId}`,
    tool: 'codex',
    sessionId: `sess-${rowId}`,
    rowId,
    eventId,
    taskKey: `task-${rowId}`,
    taskTitle: `Task ${rowId}`,
    projectName: 'calcode',
    tagId: null,
    tagName: null,
    priority: 'P1',
    score: 100,
    category: 'ready_review',
    status: 'answered',
    hasSession: true,
    canDirectReply: true,
    waitingSinceAt: BASE_DAY,
    lastMessageTs: BASE_DAY,
    startAt: BASE_DAY,
    plannedEndAt: BASE_DAY + HOUR_MS,
    latestPromptSnippet: 'Check status',
    lastReplyError: null,
    analysis: null,
    analyzing: false,
    reasons: ['P1'],
    automation: null,
    ...overrides
  }
}

describe('task card lifecycle rules & reconciliation', () => {
  afterEach(() => {
    setLanguagePreference('system')
  })

  it('classifies all execution states with deterministic precedence', () => {
    // Non-terminal states stay open
    expect(resolveTaskCardLifecycleState(makeRow('run', { status: 'answering' }))).toBe('running')
    expect(
      resolveTaskCardLifecycleState(
        makeRow('stop', { status: 'answering' }),
        makeAutomation('ev-stop', { runState: 'stopping' })
      )
    ).toBe('stopping')
    expect(resolveTaskCardLifecycleState(makeRow('q', { status: 'questioning' }))).toBe('questioning')
    expect(
      resolveTaskCardLifecycleState(
        makeRow('wait', { status: 'unlinked' }),
        makeAutomation('ev-wait', { runState: 'waiting_human' })
      )
    ).toBe('questioning')
    expect(resolveTaskCardLifecycleState(makeRow('rev', { status: 'answered' }))).toBe('review')
    expect(
      resolveTaskCardLifecycleState(
        makeRow('rev-auto', { status: 'unlinked' }),
        makeAutomation('ev-rev-auto', { runState: 'ready' })
      )
    ).toBe('review')
    expect(resolveTaskCardLifecycleState(makeRow('err', { status: 'error' }))).toBe('error')
    expect(
      resolveTaskCardLifecycleState(
        makeRow('err-auto', { status: 'answered' }),
        makeAutomation('ev-err-auto', { status: 'failed', runState: 'failed' })
      )
    ).toBe('error')
    expect(
      resolveTaskCardLifecycleState(
        makeRow('interrupted', { status: 'unlinked' }),
        makeAutomation('ev-interrupted', { status: 'interrupted', runState: null })
      )
    ).toBe('error')
    expect(resolveTaskCardLifecycleState(makeRow('unlinked', { status: 'unlinked' }))).toBe('unlinked')

    // Terminal states trigger auto-close
    expect(resolveTaskCardLifecycleState(makeRow('done', { status: 'completed' }))).toBe('completed')
    expect(
      resolveTaskCardLifecycleState(makeRow('local-done', { status: 'answered', completion: 'local' }))
    ).toBe('completed')
    expect(
      resolveTaskCardLifecycleState(
        makeRow('auto-done', { status: 'answering' }),
        makeAutomation('ev-auto-done', { runState: 'completed', closedAt: BASE_DAY })
      )
    ).toBe('completed')
    expect(resolveTaskCardLifecycleState(makeRow('cancel', { status: 'cancelled' }))).toBe('cancelled')
    expect(
      resolveTaskCardLifecycleState(
        makeRow('drop', { status: 'error' }),
        makeAutomation('ev-drop', { runState: 'dropped', closedAt: BASE_DAY })
      )
    ).toBe('cancelled')

    // Terminal vs non-terminal classification
    expect(isTerminalTaskCardState('completed')).toBe(true)
    expect(isTerminalTaskCardState('cancelled')).toBe(true)
    for (const active of ['running', 'stopping', 'questioning', 'review', 'error', 'unlinked'] as const) {
      expect(isTerminalTaskCardState(active)).toBe(false)
      expect(getTaskCardPresentation(active).isTerminal).toBe(false)
    }
    expect(getTaskCardPresentation('running').pulse).toBe(true)
    expect(getTaskCardPresentation('stopping').pulse).toBe(true)
    expect(getTaskCardPresentation('error').tone).toBe('error')
    expect(getTaskCardPresentation('review').tone).toBe('review')
  })

  it('auto-closes terminal task cards, keeps active/review/error/stopping cards open, and falls back active tab cleanly', () => {
    const rows = [
      makeRow('run', { status: 'answering' }),
      makeRow('done', { status: 'completed', completion: 'local' }),
      makeRow('rev', { status: 'answered' }),
      makeRow('err', { status: 'error' }),
      makeRow('stop', { status: 'answering' }),
      makeRow('cancel', { status: 'cancelled' })
    ]
    const rowsById = new Map(rows.map((r) => [r.rowId, r]))
    const automations = new Map([
      ['ev-stop', makeAutomation('ev-stop', { runState: 'stopping' })],
      ['ev-cancel', makeAutomation('ev-cancel', { runState: 'cancelled', closedAt: BASE_DAY })]
    ])

    // Active tab 'done' completes -> closes 'done' and 'cancel', falls back to adjacent 'rev'
    const res = reconcileOpenTaskCards({
      openTaskTabIds: ['run', 'done', 'rev', 'err', 'stop', 'cancel'],
      activeTaskTabId: 'done',
      rowsById,
      automationsByEventId: automations,
      inspectedClosedTabIds: new Set()
    })

    expect(res.changed).toBe(true)
    expect(res.closedRowIds).toEqual(['done', 'cancel'])
    expect(res.nextOpenTaskTabIds).toEqual(['run', 'rev', 'err', 'stop'])
    expect(res.nextActiveTaskTabId).toBe('rev')

    // Closing the sole open tab falls back to 'main'
    const soleRes = reconcileOpenTaskCards({
      openTaskTabIds: ['done'],
      activeTaskTabId: 'done',
      rowsById,
      inspectedClosedTabIds: new Set()
    })
    expect(soleRes.nextOpenTaskTabIds).toEqual([])
    expect(soleRes.nextActiveTaskTabId).toBe('main')
  })

  it('preserves manually inspected closed cards until closed or reopened, then auto-closes on re-completion', () => {
    const closedRow = makeRow('done', { status: 'completed', completion: 'local' })
    const rowsById = new Map([[closedRow.rowId, closedRow]])

    // Explicitly opened while already closed -> stays open for inspection
    const inspected = reconcileOpenTaskCards({
      openTaskTabIds: ['done'],
      activeTaskTabId: 'done',
      rowsById,
      inspectedClosedTabIds: new Set(['done'])
    })
    expect(inspected.changed).toBe(false)
    expect(inspected.nextOpenTaskTabIds).toEqual(['done'])
    expect(inspected.nextInspectedClosedTabIds.has('done')).toBe(true)

    // Reopened -> drops inspection exemption while staying open
    const reopenedRow = makeRow('done', { status: 'answered', completion: undefined })
    const reopened = reconcileOpenTaskCards({
      openTaskTabIds: ['done'],
      activeTaskTabId: 'done',
      rowsById: new Map([[reopenedRow.rowId, reopenedRow]]),
      inspectedClosedTabIds: inspected.nextInspectedClosedTabIds
    })
    expect(reopened.nextOpenTaskTabIds).toEqual(['done'])
    expect(reopened.nextInspectedClosedTabIds.has('done')).toBe(false)

    // Completed again -> now auto-closes
    const reCompleted = reconcileOpenTaskCards({
      openTaskTabIds: ['done'],
      activeTaskTabId: 'done',
      rowsById,
      inspectedClosedTabIds: reopened.nextInspectedClosedTabIds
    })
    expect(reCompleted.closedRowIds).toEqual(['done'])
    expect(reCompleted.nextOpenTaskTabIds).toEqual([])
    expect(reCompleted.nextActiveTaskTabId).toBe('main')
  })

  it('resolves calendar and Gantt linkage targets across same-day and cross-day windows', () => {
    const dayStart = new Date(2026, 11, 30, 0, 0, 0).getTime()
    const dayEnd = dayStart + 24 * HOUR_MS
    const nextDayAt10 = new Date(2026, 11, 31, 10, 0, 0).getTime()

    const sameDayRow = makeRow('same', {
      plannedBlocks: [
        { eventId: 'ev-same', calendarName: 'Work', startAt: dayStart + 14 * HOUR_MS, endAt: dayStart + 15 * HOUR_MS }
      ],
      turns: [
        {
          turnIndex: 0,
          userSentAt: dayStart + 14 * HOUR_MS + 300_000,
          assistantReplyAt: dayStart + 14 * HOUR_MS + 600_000,
          blueEndAt: null,
          userPreview: 'q',
          assistantPreview: 'a',
          userText: 'q',
          assistantText: 'a',
          isQuestioningBack: false
        }
      ]
    })

    const sameTarget = resolveTaskCardLinkTarget(
      sameDayRow,
      { startAt: dayStart, endAt: dayEnd },
      { rangeStart: dayStart, rangeEnd: dayEnd }
    )
    expect(sameTarget.calendarEventId).toBe('ev-same')
    expect(sameTarget.calendarNeedsNavigation).toBe(false)
    expect(sameTarget.ganttNeedsNavigation).toBe(false)
    expect(sameTarget.ganttFocusTimeMs).toBe(dayStart + 14 * HOUR_MS + 600_000)

    const crossDayRow = makeRow('cross', {
      plannedBlocks: [
        { eventId: 'ev-cross', calendarName: 'Work', startAt: nextDayAt10, endAt: nextDayAt10 + HOUR_MS }
      ],
      startedAt: nextDayAt10,
      turns: []
    })

    const crossTarget = resolveTaskCardLinkTarget(
      crossDayRow,
      { startAt: dayStart, endAt: dayEnd },
      { rangeStart: dayStart, rangeEnd: dayEnd }
    )
    expect(crossTarget.calendarEventId).toBe('ev-cross')
    expect(crossTarget.calendarStartAt).toBe(nextDayAt10)
    expect(crossTarget.calendarNeedsNavigation).toBe(true)
    expect(crossTarget.ganttFocusTimeMs).toBe(nextDayAt10)
    expect(crossTarget.ganttNeedsNavigation).toBe(true)
  })

  it('keeps calendar status classification and labels in lockstep with live board row statuses', () => {
    setLanguagePreference('zh-CN')
    const rows = [
      makeRow('live-run', { status: 'answering' }),
      makeRow('live-review', { status: 'answered' }),
      makeRow('live-question', { status: 'questioning' }),
      makeRow('live-err', { status: 'error' }),
      makeRow('live-done', { status: 'completed', completion: 'local' }),
      makeRow('live-cancel', { status: 'cancelled' })
    ]
    const liveMap = resolveLiveRowStatusByEventId(rows)

    const runStatus = resolveCalendarTaskStatus('ev-live-run', undefined, undefined, liveMap.get('ev-live-run'))
    const reviewStatus = resolveCalendarTaskStatus('ev-live-review', undefined, undefined, liveMap.get('ev-live-review'))
    const questionStatus = resolveCalendarTaskStatus('ev-live-question', undefined, undefined, liveMap.get('ev-live-question'))
    const errStatus = resolveCalendarTaskStatus('ev-live-err', undefined, undefined, liveMap.get('ev-live-err'))
    const doneStatus = resolveCalendarTaskStatus('ev-live-done', undefined, undefined, liveMap.get('ev-live-done'))
    const cancelStatus = resolveCalendarTaskStatus('ev-live-cancel', undefined, undefined, liveMap.get('ev-live-cancel'))

    expect(runStatus).toEqual({ bucket: 'in_progress', detail: 'running' })
    expect(calendarTaskStatusLabel(runStatus, undefined, liveMap.get('ev-live-run'))).toBe('执行中')
    expect(reviewStatus).toEqual({ bucket: 'in_progress', detail: 'needs_attention' })
    expect(calendarTaskStatusLabel(reviewStatus, undefined, liveMap.get('ev-live-review'))).toBe('待验收')
    expect(questionStatus).toEqual({ bucket: 'in_progress', detail: 'needs_attention' })
    expect(calendarTaskStatusLabel(questionStatus, undefined, liveMap.get('ev-live-question'))).toBe('反问中')
    expect(errStatus).toEqual({ bucket: 'in_progress', detail: 'failed' })
    expect(calendarTaskStatusLabel(errStatus, undefined, liveMap.get('ev-live-err'))).toBe('报错')
    expect(doneStatus).toEqual({ bucket: 'completed', detail: 'completed' })
    expect(calendarTaskStatusLabel(doneStatus, undefined, liveMap.get('ev-live-done'))).toBe('已完成')
    expect(cancelStatus).toEqual({ bucket: 'completed', detail: 'closed_cancelled' })
    expect(calendarTaskStatusLabel(cancelStatus, undefined, liveMap.get('ev-live-cancel'))).toBe('已取消')

    const events = [
      makeEvent('ev-live-run', 'Running'),
      makeEvent('ev-live-done', 'Done')
    ]
    expect(countCalendarEventsByStatus(events, {}, undefined, liveMap)).toEqual({
      not_started: 0,
      in_progress: 1,
      completed: 1
    })
    expect(
      filterCalendarEventsByStatus(events, {}, undefined, new Set(['completed']), liveMap).map((e) => e.eventId)
    ).toEqual(['ev-live-done'])
  })
})

describe('bootstrap & delivery bar task card lifecycle integration', () => {
  beforeEach(() => {
    window.localStorage?.clear?.()
    useBoardStore.getState().resetForTest()
    useCalendarStore.getState().resetForTest()
    useAutomationStore.getState().resetForTest()
    useChatStore.getState().resetForTest()
    useSettingsStore.getState().resetForTest()
  })

  afterEach(() => {
    window.localStorage?.clear?.()
  })

  it('auto-closes open task tab immediately on terminal onCalendarAutomationUpdated while keeping inspected tabs and refreshing board for all status changes', () => {
    let onCalAuto: ((auto: CalendarEventAutomation) => void) | null = null
    const cleanup = mountAppBootstrap({
      api: {
        onCalendarAutomationUpdated: (cb) => {
          onCalAuto = cb
          return () => {}
        }
      }
    })

    try {
      const runningRow = makeRow('r1', { status: 'answering' })
      const inspectedRow = makeRow('r2', { status: 'completed', completion: 'local' })
      useBoardStore.getState().setRows([runningRow, inspectedRow])
      useChatStore.getState().openTaskTab('r1', null)
      useChatStore.getState().openTaskTab('r2', null, { allowClosedInspection: true })
      useChatStore.getState().setActiveTaskTabId('r1', null)

      // Non-terminal update ('failed') invalidates board & refreshes calendar without closing card
      const revBefore = useBoardStore.getState().boardRevision
      onCalAuto!(makeAutomation('ev-r1', { status: 'failed', runState: 'failed' }))
      expect(useBoardStore.getState().boardRevision).toBe(revBefore + 1)
      expect(useChatStore.getState().openTaskTabIds).toEqual(['r1', 'r2'])

      // Terminal completion closes 'r1' immediately and falls back active tab to 'r2'
      onCalAuto!(makeAutomation('ev-r1', { status: 'created', runState: 'completed', closedAt: BASE_DAY + 1000 }))
      expect(useChatStore.getState().openTaskTabIds).toEqual(['r2'])
      expect(useChatStore.getState().activeTaskTabId).toBe('r2')

      // Inspected closed tab 'r2' is NOT auto-closed by background update
      expect(
        findOpenTaskTabIdsClosedByAutomation(
          [inspectedRow],
          makeAutomation('ev-r2', { runState: 'completed', closedAt: BASE_DAY }),
          new Set(useChatStore.getState().inspectedClosedTabIds)
        )
      ).toEqual([])
    } finally {
      cleanup()
    }
  })

  it('notifies toast, calendar, board, and triage when SubtaskDeliveryBar completes or stops a subtask', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLanguagePreference('zh-CN')
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host as unknown as Element)

    const initialSnapshot: SubtaskDeliverySnapshot = {
      eventId: 'ev-deliv',
      automation: makeAutomation('ev-deliv', { runState: 'ready', status: 'created' }),
      worktree: {
        path: '/workspace/wt',
        branch: 'calcode/feat',
        headSha: 'abc1234',
        exists: true,
        dirtyFiles: 0,
        aheadCount: 1,
        behindCount: 0
      },
      pr: null,
      repoBinding: null,
      remoteSource: null,
      isRunning: false
    }

    const completeSubtask = vi.fn().mockResolvedValue({
      ok: true,
      worktreeCleaned: true
    })
    const inspectSubtaskDelivery = vi.fn().mockResolvedValue(initialSnapshot)
    vi.stubGlobal('api', {
      completeSubtask,
      inspectSubtaskDelivery
    })

    const onBoardChanged = vi.fn()
    const onCalendarMutated = vi.fn()
    const onRefreshTriage = vi.fn()
    const onToast = vi.fn()

    try {
      const { SubtaskDeliveryBar } = await vi.importActual<{
        SubtaskDeliveryBar: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/SubtaskDeliveryBar')

      await act(async () => {
        root.render(
          createElement(SubtaskDeliveryBar, {
            eventId: 'ev-deliv',
            visible: true,
            initialSnapshot,
            onBoardChanged,
            onCalendarMutated,
            onRefreshTriage,
            onToast
          })
        )
      })

      const completeBtn = Array.from(host.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('收口完成')
      ) as HTMLButtonElement
      expect(completeBtn).toBeDefined()

      await act(async () => {
        completeBtn.click()
      })

      expect(completeSubtask).toHaveBeenCalledWith({
        eventId: 'ev-deliv',
        closedReason: 'manual_accept',
        autoCleanIfClean: true
      })
      expect(onToast).toHaveBeenCalledWith('任务已完成，已清理干净 Worktree 与已合分支', 'success')
      expect(onCalendarMutated).toHaveBeenCalledTimes(1)
      expect(onBoardChanged).toHaveBeenCalledTimes(1)
      expect(onRefreshTriage).toHaveBeenCalledTimes(1)
    } finally {
      await act(async () => root.unmount())
      host.remove()
      vi.unstubAllGlobals()
      setLanguagePreference('system')
    }
  })
})

describe('interactive task card -> Calendar & Gantt sync and right-panel integrity', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    window.localStorage?.clear?.()
    setLanguagePreference('zh-CN')
    useBoardStore.getState().resetForTest()
    useCalendarStore.getState().resetForTest()
    useAutomationStore.getState().resetForTest()
    useChatStore.getState().resetForTest()
    useSettingsStore.getState().resetForTest()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    window.localStorage?.clear?.()
    setLanguagePreference('system')
  })

  it('clicking a task card in App highlights & locates the linked event in Calendar and auto-closes upon completion without breaking Main Chat or Decision Card', async () => {
    const dayStart = new Date(2026, 11, 30, 0, 0, 0).getTime()
    const eventA = makeEvent('ev-alpha', '修复登录异常', dayStart + 10 * HOUR_MS)
    const eventB = makeEvent('ev-beta', '完善甘特图联动', dayStart + 14 * HOUR_MS)
    const rowA = makeRow('alpha', {
      taskTitle: '修复登录异常',
      status: 'answering',
      plannedBlocks: [{ eventId: 'ev-alpha', calendarName: 'Work', startAt: eventA.startAt, endAt: eventA.endAt }]
    })
    const rowB = makeRow('beta', {
      taskTitle: '完善甘特图联动',
      status: 'error',
      plannedBlocks: [{ eventId: 'ev-beta', calendarName: 'Work', startAt: eventB.startAt, endAt: eventB.endAt }]
    })

    let currentRows: GanttRow[] = [rowA, rowB]
    let boardUpdateCb: ((snap: BoardSnapshot & { window: { start: number; end: number } }) => void) | null = null
    const triageDecision = makeTriageItem('beta', 'ev-beta', {
      taskTitle: '完善甘特图联动',
      category: 'error',
      status: 'error'
    })

    const mockApi: Partial<ElectronAPI> = {
      getSettings: vi.fn(async () => ({
        baseUrl: '',
        model: '',
        hasApiKey: false,
        customPrompt: '',
        includedCalendars: []
      })),
      getAgentLaunchOptions: vi.fn(async () => []),
      getTaskChatHistory: vi.fn(async () => []),
      getTaskChatMemoryStatus: vi.fn(async () => null as never),
      getTaskChatStates: vi.fn(async () => ({})),
      onTaskChatState: vi.fn(() => () => {}),
      listTriageQueue: vi.fn(async () => [triageDecision]),
      onTriageUpdated: vi.fn(() => () => {}),
      getWorkbench: vi.fn(async () => ({
        tasks: [],
        tags: [],
        profiles: {},
        events: []
      })),
      getBoard: vi.fn(async () => ({
        rows: currentRows,
        warnings: [],
        lastSyncedAt: Date.now()
      })),
      onBoardUpdated: vi.fn((cb) => {
        boardUpdateCb = cb
        return () => {}
      }),
      getCalendarCache: vi.fn(async () => ({
        events: [eventA, eventB],
        calendars: [{ name: 'Work', type: 'local', color: '#245BDB', allowsModifications: true }],
        pendingOps: [],
        defaultCalendarName: 'Work',
        defaultWriteCalendar: 'Work',
        updatedAt: Date.now(),
        completedManualEventIds: []
      })),
      listCalendarAutomations: vi.fn(async () => [
        makeAutomation('ev-alpha', { runState: 'running', status: 'created' }),
        makeAutomation('ev-beta', { runState: 'failed', status: 'failed' })
      ]),
      listTags: vi.fn(async () => []),
      listProjects: vi.fn(async () => []),
      listGanttPlans: vi.fn(async () => []),
      getSessionDetail: vi.fn(async () => ({ state: null, summary: null })),
      inspectSubtaskDelivery: vi.fn(async () => null),
      getAutomationActionCount: vi.fn(async () => 0),
      getQuotaSnapshot: vi.fn(async () => ({
        checkedAt: Date.now(),
        items: []
      })),
    }

    const storage = new Map<string, string>([['calcode.active-section', 'calendar']])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    vi.stubGlobal('api', mockApi)
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })

    // Seed Calendar to the fixture day and open two execution task cards
    useCalendarStore.getState().navigateCalendar(dayStart + 9 * HOUR_MS, 'day', null)
    useCalendarStore.getState().setCalendarPullDecision('skipped')
    useCalendarStore.getState().setGanttAnchorDate(dayStart + 9 * HOUR_MS)
    useChatStore.getState().openTaskTab('alpha', null)
    useChatStore.getState().openTaskTab('beta', null)
    useChatStore.getState().setActiveTaskTabId('main', null)

    const { App } = await vi.importActual<{ App: ComponentType }>('../src/renderer/src/App')

    await act(async () => {
      root.render(createElement(App))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })

    // Main Chat & Triage Decision Card are intact initially
    expect(host.querySelector('[data-triage-dock]')).not.toBeNull()
    const tabAlpha = host.querySelector('[data-task-tab="alpha"]')
    const tabBeta = host.querySelector('[data-task-tab="beta"]')
    expect(tabAlpha?.getAttribute('data-task-card-state')).toBe('running')
    expect(tabBeta?.getAttribute('data-task-card-state')).toBe('error')

    // Click task card 'alpha' -> Calendar event 'ev-alpha' becomes linked & highlighted
    const alphaBtn = tabAlpha!.querySelector('button[aria-pressed]') as HTMLButtonElement
    await act(async () => {
      alphaBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    const calEventAlpha = host.querySelector('[data-calendar-event="ev-alpha"]')
    const calEventBeta = host.querySelector('[data-calendar-event="ev-beta"]')
    expect(calEventAlpha?.getAttribute('data-task-linked')).toBe('true')
    expect(calEventAlpha?.getAttribute('data-calendar-located')).toBe('true')
    expect(calEventBeta?.getAttribute('data-task-linked')).toBeNull()
    expect(calEventBeta?.textContent).toContain('报错')

    // Bidirectional: clicking Calendar event 'ev-beta' on the left while viewing task card 'alpha'
    // switches the right panel to task card 'beta' and moves linked highlight to 'ev-beta'
    await act(async () => {
      calEventBeta!.dispatchEvent(new window.MouseEvent('mousedown', { button: 0, detail: 1, bubbles: true }))
      window.dispatchEvent(new window.MouseEvent('mouseup', { button: 0, bubbles: true }))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(useChatStore.getState().activeTaskTabId).toBe('beta')
    expect(host.querySelector('[data-calendar-event="ev-beta"]')?.getAttribute('data-task-linked')).toBe('true')
    expect(host.querySelector('[data-calendar-event="ev-alpha"]')?.getAttribute('data-task-linked')).toBeNull()

    // Clicking Main Chat tab switches back to Main Chat & syncs Calendar focus to active Triage decision ('ev-beta')
    const mainTabBtn = host.querySelector('[data-assistant] button[aria-pressed]') as HTMLButtonElement
    await act(async () => {
      mainTabBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(useChatStore.getState().activeTaskTabId).toBe('main')
    expect(host.querySelector('[data-calendar-event="ev-beta"]')?.getAttribute('data-calendar-located')).toBe('true')

    // Click task card 'beta' again -> linked highlight back on 'ev-beta'
    const betaBtn = host.querySelector('[data-task-tab="beta"] button[aria-pressed]') as HTMLButtonElement
    await act(async () => {
      betaBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(host.querySelector('[data-calendar-event="ev-beta"]')?.getAttribute('data-task-linked')).toBe('true')
    expect(host.querySelector('[data-calendar-event="ev-alpha"]')?.getAttribute('data-task-linked')).toBeNull()

    // Switch to Gantt view -> 'beta' is selected & highlighted on Gantt
    const ganttNavBtn = host.querySelector('button[data-nav-section="tasks"]') as HTMLButtonElement
    await act(async () => {
      ganttNavBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(host.querySelector('[data-gantt-selected="true"]')).not.toBeNull()

    // Now 'beta' transitions to completed via board push -> task card auto-closes, falls back to 'alpha'
    currentRows = [
      rowA,
      { ...rowB, status: 'completed', completion: 'local', endedAt: dayStart + 15 * HOUR_MS }
    ]
    await act(async () => {
      boardUpdateCb?.({
        rows: currentRows,
        warnings: [],
        lastSyncedAt: Date.now(),
        window: {
          start: new Date(2026, 11, 30, 0, 0, 0).getTime(),
          end: new Date(2026, 11, 31, 0, 0, 0).getTime()
        }
      })
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(host.querySelector('[data-task-tab="beta"]')).toBeNull()
    expect(host.querySelector('[data-task-tab="alpha"]')).not.toBeNull()
    expect(useChatStore.getState().activeTaskTabId).toBe('alpha')

    // Now 'alpha' transitions to cancelled -> task card auto-closes and falls back cleanly to Main Chat + Decision Card
    currentRows = [
      { ...rowA, status: 'cancelled', endedAt: dayStart + 11 * HOUR_MS },
      { ...rowB, status: 'completed', completion: 'local', endedAt: dayStart + 15 * HOUR_MS }
    ]
    await act(async () => {
      boardUpdateCb?.({
        rows: currentRows,
        warnings: [],
        lastSyncedAt: Date.now(),
        window: {
          start: new Date(2026, 11, 30, 0, 0, 0).getTime(),
          end: new Date(2026, 11, 31, 0, 0, 0).getTime()
        }
      })
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(host.querySelector('[data-task-tab="alpha"]')).toBeNull()
    expect(useChatStore.getState().openTaskTabIds).toEqual([])
    expect(useChatStore.getState().activeTaskTabId).toBe('main')
    expect(host.querySelector('[data-triage-dock]')).not.toBeNull()

    // Switch back to Calendar -> both events reflect live completed/cancelled status immediately
    const calNavBtn = host.querySelector('button[data-nav-section="calendar"]') as HTMLButtonElement
    await act(async () => {
      calNavBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(host.querySelector('[data-calendar-event="ev-alpha"]')?.getAttribute('data-task-status')).toBe('completed')
    expect(host.querySelector('[data-calendar-event="ev-beta"]')?.getAttribute('data-task-status')).toBe('completed')
  }, 15_000)

  it('clicking a task card in Gantt expands collapsed group, reveals filtered-out row, and locates it', async () => {
    const dayStart = new Date(2026, 11, 30, 0, 0, 0).getTime()
    const row = makeRow('hidden-gantt', {
      taskTitle: '被过滤且折叠的任务',
      projectName: 'calcode',
      tagId: 'tag-1',
      tagName: '核心联调',
      status: 'answered',
      plannedBlocks: [
        {
          eventId: 'ev-hidden-gantt',
          calendarName: 'Work',
          startAt: dayStart + 15 * HOUR_MS,
          endAt: dayStart + 16 * HOUR_MS
        }
      ]
    })

    const mockApi: Partial<ElectronAPI> = {
      getSettings: vi.fn(async () => ({
        baseUrl: '',
        model: '',
        hasApiKey: false,
        customPrompt: '',
        includedCalendars: []
      })),
      getAgentLaunchOptions: vi.fn(async () => []),
      getTaskChatHistory: vi.fn(async () => []),
      getTaskChatMemoryStatus: vi.fn(async () => null as never),
      getTaskChatStates: vi.fn(async () => ({})),
      onTaskChatState: vi.fn(() => () => {}),
      listTriageQueue: vi.fn(async () => []),
      onTriageUpdated: vi.fn(() => () => {}),
      getWorkbench: vi.fn(async () => ({
        tasks: [],
        tags: [{ id: 'tag-1', name: '核心联调', projectId: null, projectName: null, createdAt: dayStart, updatedAt: dayStart }],
        profiles: {},
        events: []
      })),
      getBoard: vi.fn(async () => ({
        rows: [row],
        warnings: [],
        lastSyncedAt: Date.now()
      })),
      listGanttPlans: vi.fn(async () => []),
      getSessionDetail: vi.fn(async () => ({ state: null, summary: null })),
      inspectSubtaskDelivery: vi.fn(async () => null),
      getAutomationActionCount: vi.fn(async () => 0),
      getQuotaSnapshot: vi.fn(async () => ({ checkedAt: Date.now(), items: [] })),
    }

    const storage = new Map<string, string>([
      ['calcode.active-section', 'tasks'],
      ['calcode:gantt-collapsed-groups', JSON.stringify({ task: ['task:tag-1'], project: [] })]
    ])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    vi.stubGlobal('api', mockApi)
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })

    useCalendarStore.getState().setGanttAnchorDate(dayStart + 9 * HOUR_MS)
    useBoardStore.getState().setFilters({ statusFilter: ['answering'], taskSearchQuery: '不存在的关键词' }, null)
    useChatStore.getState().openTaskTab('hidden-gantt', null)
    useChatStore.getState().setActiveTaskTabId('main', null)

    const { App } = await vi.importActual<{ App: ComponentType }>('../src/renderer/src/App')
    await act(async () => {
      root.render(createElement(App))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })

    // Initially filtered out on Gantt
    expect(host.querySelector('[data-gantt-selected="true"]')).toBeNull()
    const tab = host.querySelector('[data-task-tab="hidden-gantt"]')
    expect(tab?.getAttribute('data-task-card-state')).toBe('review')

    // Clicking the execution task card reveals it in filters, expands its group, and highlights/locates it
    const tabBtn = tab!.querySelector('button[aria-pressed]') as HTMLButtonElement
    await act(async () => {
      tabBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30))
    })

    expect(useBoardStore.getState().taskSearchQuery).toBe('')
    expect(useBoardStore.getState().statusFilter).toContain('answered')
    expect(host.querySelector('[data-gantt-selected="true"]')).not.toBeNull()
    expect(host.querySelector('[data-gantt-located="true"]')).not.toBeNull()
  }, 15_000)

  it('keeps Calendar, Triage decision card, and composer @attached chips synchronized in 3-way click linkage and unifies ready_review status', async () => {
    const dayStart = new Date(2026, 11, 30, 0, 0, 0).getTime()
    const eventDemo = makeEvent('ev-demo-web', '更新示例站点配置', dayStart + 12 * HOUR_MS)
    const eventCalcode = makeEvent('ev-calcode', '优化 CalCode 执行任务卡联动', dayStart + 14 * HOUR_MS)
    const rowDemo = makeRow('row-demo-web', {
      taskTitle: '更新示例站点配置',
      projectName: 'demo-web',
      status: 'questioning',
      plannedBlocks: [
        { eventId: 'ev-demo-web', calendarName: 'Work', startAt: eventDemo.startAt, endAt: eventDemo.endAt }
      ]
    })
    const rowCalcode = makeRow('row-calcode', {
      taskTitle: '优化 CalCode 执行任务卡联动',
      projectName: 'calcode',
      status: 'answered',
      plannedBlocks: [
        { eventId: 'ev-calcode', calendarName: 'Work', startAt: eventCalcode.startAt, endAt: eventCalcode.endAt }
      ]
    })

    const triageDemo = makeTriageItem('row-demo-web', 'ev-demo-web', {
      taskTitle: '更新示例站点配置',
      projectName: 'demo-web',
      category: 'ready_review',
      status: 'answered',
      score: 90,
      startAt: eventDemo.startAt
    })
    const triageCalcode = makeTriageItem('row-calcode', 'ev-calcode', {
      taskTitle: '优化 CalCode 执行任务卡联动',
      projectName: 'calcode',
      category: 'ready_review',
      status: 'answered',
      score: 80,
      startAt: eventCalcode.startAt
    })

    // Pure helpers sanity checks
    expect(resolveTriageEntryKey(triageCalcode)).toBe('ev-calcode')
    expect(findMatchingTriageItem([triageDemo, triageCalcode], { eventId: 'ev-calcode' })?.itemId).toBe(
      triageCalcode.itemId
    )
    const liveStatusMap = resolveLiveRowStatusByEventId(
      [rowDemo, rowCalcode],
      new Map([['row-demo-web', triageDemo], ['row-calcode', triageCalcode]])
    )
    expect(liveStatusMap.get('ev-demo-web')).toBe('answered')

    const mockApi: Partial<ElectronAPI> = {
      getSettings: vi.fn(async () => ({
        baseUrl: '',
        model: '',
        hasApiKey: false,
        customPrompt: '',
        includedCalendars: []
      })),
      getAgentLaunchOptions: vi.fn(async () => []),
      getTaskChatHistory: vi.fn(async () => []),
      getTaskChatMemoryStatus: vi.fn(async () => null as never),
      getTaskChatStates: vi.fn(async () => ({})),
      onTaskChatState: vi.fn(() => () => {}),
      listTriageQueue: vi.fn(async () => [triageDemo, triageCalcode]),
      onTriageUpdated: vi.fn(() => () => {}),
      getWorkbench: vi.fn(async () => ({
        tasks: [],
        tags: [],
        profiles: {},
        events: []
      })),
      getBoard: vi.fn(async () => ({
        rows: [rowDemo, rowCalcode],
        warnings: [],
        lastSyncedAt: Date.now()
      })),
      getCalendarCache: vi.fn(async () => ({
        events: [eventDemo, eventCalcode],
        calendars: [{ name: 'Work', type: 'local', color: '#245BDB', allowsModifications: true }],
        pendingOps: [],
        defaultCalendarName: 'Work',
        defaultWriteCalendar: 'Work',
        updatedAt: Date.now(),
        completedManualEventIds: []
      })),
      listCalendarAutomations: vi.fn(async () => [
        makeAutomation('ev-demo-web', { runState: 'ready', status: 'created' }),
        makeAutomation('ev-calcode', { runState: 'ready', status: 'created' })
      ]),
      listTags: vi.fn(async () => []),
      listProjects: vi.fn(async () => []),
      getSessionDetail: vi.fn(async () => ({ state: null, summary: null })),
      inspectSubtaskDelivery: vi.fn(async () => null),
      getAutomationActionCount: vi.fn(async () => 0),
      getQuotaSnapshot: vi.fn(async () => ({ checkedAt: Date.now(), items: [] })),
      listGanttPlans: vi.fn(async () => [])
    }

    const storage = new Map<string, string>([['calcode.active-section', 'calendar']])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    vi.stubGlobal('api', mockApi)
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })

    useCalendarStore.getState().navigateCalendar(dayStart + 9 * HOUR_MS, 'day', null)
    useCalendarStore.getState().setCalendarPullDecision('skipped')
    useCalendarStore.getState().setGanttAnchorDate(dayStart + 9 * HOUR_MS)
    useChatStore.getState().setActiveTaskTabId('main', null)

    const { App } = await vi.importActual<{ App: ComponentType }>('../src/renderer/src/App')
    await act(async () => {
      root.render(createElement(App))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40))
    })

    // Calendar card for demo-web unifies with Triage ready_review -> 待验收 (not 反问中)
    const demoCalCard = host.querySelector('[data-calendar-event="ev-demo-web"]') as HTMLElement
    expect(demoCalCard).not.toBeNull()
    expect(demoCalCard.textContent).toContain('待验收')

    // Initially triage selects demo-web (first item)
    expect(
      host.querySelector(`[data-triage-queue-item="${triageDemo.itemId}"]`)?.getAttribute('aria-pressed')
    ).toBe('true')

    // 1. Click Calendar card for calcode while on Main Chat -> Calendar selects calcode,
    //    Triage switches to calcode, AND @指定任务 attaches & focuses calcode chip
    const calcodeCalCard = host.querySelector('[data-calendar-event="ev-calcode"]') as HTMLElement
    await act(async () => {
      calcodeCalCard.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
      window.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true, button: 0 }))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(
      host.querySelector(`[data-triage-queue-item="${triageCalcode.itemId}"]`)?.getAttribute('aria-pressed')
    ).toBe('true')
    const calcodeChip = host.querySelector('[data-attached-event-chip="ev-calcode"]')
    expect(calcodeChip?.getAttribute('data-attachment-focused')).toBe('true')

    // Also click demo-web on Calendar so both chips are attached (matching the 2-chip layout)
    await act(async () => {
      demoCalCard.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
      window.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true, button: 0 }))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(
      host.querySelector(`[data-triage-queue-item="${triageDemo.itemId}"]`)?.getAttribute('aria-pressed')
    ).toBe('true')
    expect(
      host.querySelector('[data-attached-event-chip="ev-demo-web"]')?.getAttribute('data-attachment-focused')
    ).toBe('true')
    expect(
      host.querySelector('[data-attached-event-chip="ev-calcode"]')?.getAttribute('data-attachment-focused')
    ).toBeNull()

    // 2. Click @指定任务 chip for calcode -> focuses chip, switches Triage to calcode, AND highlights Calendar calcode
    const calcodeChipBtn = host.querySelector(
      '[data-attached-event-chip="ev-calcode"] button[aria-pressed]'
    ) as HTMLButtonElement
    await act(async () => {
      calcodeChipBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(
      host.querySelector('[data-attached-event-chip="ev-calcode"]')?.getAttribute('data-attachment-focused')
    ).toBe('true')
    expect(
      host.querySelector(`[data-triage-queue-item="${triageCalcode.itemId}"]`)?.getAttribute('aria-pressed')
    ).toBe('true')
    expect(
      host.querySelector('[data-calendar-event="ev-calcode"]')?.getAttribute('data-calendar-located')
    ).toBe('true')

    // 3. Click Triage queue item for demo-web -> highlights Calendar demo-web AND moves focus to demo-web chip
    const demoTriageBtn = host.querySelector(
      `[data-triage-queue-item="${triageDemo.itemId}"]`
    ) as HTMLButtonElement
    await act(async () => {
      demoTriageBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(
      host.querySelector('[data-calendar-event="ev-demo-web"]')?.getAttribute('data-calendar-located')
    ).toBe('true')
    expect(
      host.querySelector('[data-attached-event-chip="ev-demo-web"]')?.getAttribute('data-attachment-focused')
    ).toBe('true')
    expect(
      host.querySelector('[data-attached-event-chip="ev-calcode"]')?.getAttribute('data-attachment-focused')
    ).toBeNull()
  }, 15_000)

  it('supports single-card triage header click, auto-collapses triage on non-triage clicks, and auto-selects on expand', async () => {
    const dayStart = new Date(2026, 11, 30, 0, 0, 0).getTime()
    const eventOnly = makeEvent('ev-only-triage', '唯一待决策任务', dayStart + 12 * HOUR_MS)
    const eventOther = makeEvent('ev-other-task', '普通未开始任务', dayStart + 14 * HOUR_MS)
    const rowOnly = makeRow('row-only-triage', {
      taskTitle: '唯一待决策任务',
      projectName: 'demo-web',
      status: 'answered',
      plannedBlocks: [
        { eventId: 'ev-only-triage', calendarName: 'Work', startAt: eventOnly.startAt, endAt: eventOnly.endAt }
      ]
    })
    const rowOther = makeRow('row-other-task', {
      taskTitle: '普通未开始任务',
      projectName: 'calcode',
      status: 'unlinked',
      plannedBlocks: [
        { eventId: 'ev-other-task', calendarName: 'Work', startAt: eventOther.startAt, endAt: eventOther.endAt }
      ]
    })

    const onlyTriage = makeTriageItem('row-only-triage', 'ev-only-triage', {
      taskTitle: '唯一待决策任务',
      projectName: 'demo-web',
      category: 'ready_review',
      status: 'answered',
      startAt: eventOnly.startAt
    })

    const mockApi: Partial<ElectronAPI> = {
      getSettings: vi.fn(async () => ({
        baseUrl: '',
        model: '',
        hasApiKey: false,
        customPrompt: '',
        includedCalendars: []
      })),
      getAgentLaunchOptions: vi.fn(async () => []),
      getTaskChatHistory: vi.fn(async () => []),
      getTaskChatMemoryStatus: vi.fn(async () => null as never),
      getTaskChatStates: vi.fn(async () => ({})),
      onTaskChatState: vi.fn(() => () => {}),
      listTriageQueue: vi.fn(async () => [onlyTriage]),
      onTriageUpdated: vi.fn(() => () => {}),
      getWorkbench: vi.fn(async () => ({
        tasks: [],
        tags: [],
        profiles: {},
        events: []
      })),
      getBoard: vi.fn(async () => ({
        rows: [rowOnly, rowOther],
        warnings: [],
        lastSyncedAt: Date.now()
      })),
      getCalendarCache: vi.fn(async () => ({
        events: [eventOnly, eventOther],
        calendars: [{ name: 'Work', type: 'local', color: '#245BDB', allowsModifications: true }],
        pendingOps: [],
        defaultCalendarName: 'Work',
        defaultWriteCalendar: 'Work',
        updatedAt: Date.now(),
        completedManualEventIds: []
      })),
      listCalendarAutomations: vi.fn(async () => [
        makeAutomation('ev-only-triage', { runState: 'ready', status: 'created' })
      ]),
      listTags: vi.fn(async () => []),
      listProjects: vi.fn(async () => []),
      getSessionDetail: vi.fn(async () => ({ state: null, summary: null })),
      inspectSubtaskDelivery: vi.fn(async () => null),
      getAutomationActionCount: vi.fn(async () => 0),
      getQuotaSnapshot: vi.fn(async () => ({ checkedAt: Date.now(), items: [] })),
      listGanttPlans: vi.fn(async () => [])
    }

    const storage = new Map<string, string>([['calcode.active-section', 'calendar']])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    vi.stubGlobal('api', mockApi)
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })

    useCalendarStore.getState().navigateCalendar(dayStart + 9 * HOUR_MS, 'day', null)
    useCalendarStore.getState().setCalendarPullDecision('skipped')
    useCalendarStore.getState().setGanttAnchorDate(dayStart + 9 * HOUR_MS)
    useChatStore.getState().setActiveTaskTabId('main', null)

    const { App } = await vi.importActual<{ App: ComponentType }>('../src/renderer/src/App')
    await act(async () => {
      root.render(createElement(App))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40))
    })

    const dock = () => host.querySelector('[data-triage-dock]')
    expect(dock()?.getAttribute('data-triage-collapsed')).toBe('false')

    // 1. Single decision card header is clickable and locates Calendar event
    const singleHeaderBtn = host.querySelector(
      `[data-triage-card-header="${onlyTriage.itemId}"]`
    ) as HTMLButtonElement
    expect(singleHeaderBtn).not.toBeNull()
    await act(async () => {
      singleHeaderBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(
      host.querySelector('[data-calendar-event="ev-only-triage"]')?.getAttribute('data-calendar-located')
    ).toBe('true')

    // Attach ev-only-triage too via Calendar click (keeps triage expanded)
    const onlyCalCard = host.querySelector('[data-calendar-event="ev-only-triage"]') as HTMLElement
    await act(async () => {
      onlyCalCard.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
      window.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true, button: 0 }))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(dock()?.getAttribute('data-triage-collapsed')).toBe('false')
    expect(
      host.querySelector('[data-attached-event-chip="ev-only-triage"]')?.getAttribute('data-attachment-focused')
    ).toBe('true')

    // 2. Click a non-triage Calendar card -> triage dock collapses automatically
    const otherCalCard = host.querySelector('[data-calendar-event="ev-other-task"]') as HTMLElement
    await act(async () => {
      otherCalCard.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, button: 0 }))
      window.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true, button: 0 }))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(dock()?.getAttribute('data-triage-collapsed')).toBe('true')
    expect(
      host.querySelector('[data-attached-event-chip="ev-other-task"]')?.getAttribute('data-attachment-focused')
    ).toBe('true')

    // 3. Expand triage dock -> auto-selects active triage card in Calendar & @attached chips
    const expandBtn = Array.from(dock()!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('展开决策卡')
    ) as HTMLButtonElement
    expect(expandBtn).not.toBeNull()
    await act(async () => {
      expandBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(dock()?.getAttribute('data-triage-collapsed')).toBe('false')
    expect(
      host.querySelector('[data-calendar-event="ev-only-triage"]')?.getAttribute('data-calendar-located')
    ).toBe('true')
    expect(
      host.querySelector('[data-attached-event-chip="ev-only-triage"]')?.getAttribute('data-attachment-focused')
    ).toBe('true')
    expect(
      host.querySelector('[data-attached-event-chip="ev-other-task"]')?.getAttribute('data-attachment-focused')
    ).toBeNull()

    // 4. Click non-triage @attached chip -> collapses triage dock again; clicking triage chip re-expands it
    const otherChipBtn = host.querySelector(
      '[data-attached-event-chip="ev-other-task"] button[aria-pressed]'
    ) as HTMLButtonElement
    await act(async () => {
      otherChipBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(dock()?.getAttribute('data-triage-collapsed')).toBe('true')

    const onlyChipBtn = host.querySelector(
      '[data-attached-event-chip="ev-only-triage"] button[aria-pressed]'
    ) as HTMLButtonElement
    await act(async () => {
      onlyChipBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(dock()?.getAttribute('data-triage-collapsed')).toBe('false')
    expect(
      host.querySelector('[data-calendar-event="ev-only-triage"]')?.getAttribute('data-calendar-located')
    ).toBe('true')
  }, 15_000)
})
