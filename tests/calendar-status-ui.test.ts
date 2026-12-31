// @vitest-environment happy-dom
import type { HTMLDivElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import type { CalendarEventAutomation, CalendarEventItem, GanttRow } from '../src/shared/types'

declare const window: Window
const { document } = window

function makeEvent(eventId: string, title: string, hour: number): CalendarEventItem {
  const startAt = new Date(2026, 11, 24, hour, 0, 0).getTime()
  return {
    eventId,
    baseEventId: eventId,
    occurrenceAt: startAt,
    isRecurring: false,
    title,
    startAt,
    endAt: startAt + 3600_000,
    calendarName: 'Work',
    calendarType: 'local',
    isReadOnly: false,
    allDay: false,
    projectName: 'calcode',
    notes: ''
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
    status: 'pending',
    runState: null,
    updatedAt: 1_700_000_000_000,
    ...overrides
  }
}

function makeRow(eventId: string, overrides: Partial<GanttRow> = {}): GanttRow {
  const startAt = new Date(2026, 11, 24, 10, 0, 0).getTime()
  return {
    rowId: `tk-${eventId}::codex::sess-${eventId}`,
    taskKey: `tk-${eventId}`,
    projectName: 'calcode',
    taskTitle: eventId,
    tool: 'codex',
    sessionId: `sess-${eventId}`,
    sessionTitle: eventId,
    bindingSource: 'manual',
    status: 'answered',
    startedAt: startAt,
    endedAt: startAt + 1800_000,
    plannedBlocks: [{ eventId, startAt, endAt: startAt + 3600_000, calendarName: 'Work' }],
    turns: [],
    ...overrides
  }
}

describe('Calendar toolbar (without status filter pills) & unified time grid status badges', () => {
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
    setLanguagePreference('system')
    vi.unstubAllGlobals()
  })

  it('does not render legacy 未开始 / 执行中 / 已完成 filter pills in CalendarToolbar', async () => {
    const { CalendarToolbar } = await vi.importActual<{
      CalendarToolbar: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarToolbar')

    const anchorMs = new Date(2026, 11, 24, 9, 0).getTime()
    const dayStart = new Date(2026, 11, 24, 0, 0).getTime()

    await act(async () => {
      root.render(
        createElement(CalendarToolbar, {
          sidebar: null,
          ready: true,
          disabled: false,
          anchorMs,
          todayDate: new Date(dayStart),
          range: {
            startAt: dayStart,
            endAt: dayStart + 86_400_000,
            title: '2026年12月',
            custom: false,
            selection: { kind: 'day', anchorMs }
          },
          viewMode: 'day',
          matchingEvents: [],
          automationsMap: {},
          hasCache: true,
          searchQuery: '',
          onSearchQueryChange: vi.fn(),
          onSearchEscape: vi.fn(),
          searchInputRef: { current: null },
          pendingOpsCount: 0,
          loading: false,
          syncing: false,
          onOpenNewEvent: vi.fn(),
          onOpenPreviewDay: vi.fn(),
          onLocateEvent: vi.fn(),
          onApplyRange: vi.fn(),
          onSwitchView: vi.fn(),
          onNavigate: vi.fn(),
          onGoToToday: vi.fn(),
          onPushToMac: vi.fn(),
          onPullFromMac: vi.fn()
        })
      )
    })

    expect(host.querySelector('[data-calendar-status-filter]')).toBeNull()
    expect(host.textContent).not.toContain('执行中')
    expect(host.textContent).not.toContain('已完成')
    expect(host.textContent).toContain('日')
    expect(host.textContent).toContain('周')
    expect(host.textContent).toContain('月')
  })

  it('renders unified Gantt-aligned status badges on CalendarTimeGrid cards', async () => {
    const { CalendarTimeGrid } = await vi.importActual<{
      CalendarTimeGrid: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarTimeGrid')

    const day = new Date(2026, 11, 24, 0, 0, 0)
    const dayStart = day.getTime()
    const evPending = makeEvent('ev-pending', '待启动任务', 9)
    const evAnswering = makeEvent('ev-answering', '持续测试', 11)
    const evAnswered = makeEvent('ev-answered', '撰写架构文档', 13)
    const evReview = makeEvent('ev-review', '调研竞品', 15)
    const evDone = makeEvent('ev-done', '历史已完成任务', 17)

    const boardRowsByEventId = new Map<string, readonly GanttRow[]>([
      ['ev-answering', [makeRow('ev-answering', { status: 'answering' })]],
      ['ev-answered', [makeRow('ev-answered', { status: 'answered' })]],
      ['ev-review', [makeRow('ev-review', { status: 'answered' })]],
      ['ev-done', [makeRow('ev-done', { status: 'completed', completion: 'local' })]]
    ])
    const triageCategoryByEventId = new Map([['ev-review', 'ready_review' as const]])

    await act(async () => {
      root.render(
        createElement(CalendarTimeGrid, {
          days: [day],
          range: {
            startAt: dayStart,
            endAt: dayStart + 86_400_000,
            title: '2026年12月',
            custom: false,
            selection: { kind: 'day', anchorMs: dayStart }
          },
          viewMode: 'day',
          anchorMs: dayStart,
          nowMs: new Date(2026, 11, 24, 12, 0).getTime(),
          todayDate: day,
          shortcutsDisabled: false,
          syncing: false,
          modalIsOpen: false,
          filteredEvents: [evPending, evAnswering, evAnswered, evReview, evDone],
          automationsMap: {
            'ev-pending': makeAuto('ev-pending', { status: 'pending' }),
            // Stale automation states must NOT override live GanttRow statuses
            'ev-answering': makeAuto('ev-answering', { status: 'created', createdSessionId: 'sess-ev-answering', runState: 'ready' }),
            'ev-answered': makeAuto('ev-answered', { status: 'created', createdSessionId: 'sess-ev-answered', runState: 'failed' }),
            'ev-review': makeAuto('ev-review', { status: 'created', createdSessionId: 'sess-ev-review', runState: 'ready' }),
            'ev-done': makeAuto('ev-done', { status: 'created', runState: 'completed' })
          },
          completedManualEventIds: new Set<string>(),
          boardRowsByEventId,
          triageCategoryByEventId,
          selectedEventIds: [],
          selectedEventIdSet: new Set<string>(),
          attachedEventIds: new Set<string>(),
          autoAttachOnClick: false,
          defaultWriteCalendar: 'Work',
          lastClickedSlot: null,
          calendarRef: { current: null },
          allDayScrollRef: { current: null },
          gridScrollRef: { current: null },
          gridColumnsRef: { current: null },
          activeDragCleanupRef: { current: null },
          renderCompactEventLabel: (ev: CalendarEventItem) => ev.title,
          eventHandlers: (ev: CalendarEventItem) => ({ 'data-calendar-event': ev.eventId }),
          getSelectedEvents: () => [],
          onClearHiddenSelection: vi.fn(),
          onDismissContextMenu: vi.fn(),
          onClearSelection: vi.fn(),
          onSelectSlot: vi.fn(),
          onOpenSlotContextMenu: vi.fn(),
          onOpenNewEventModal: vi.fn(),
          onCreateEventAtSlot: vi.fn(),
          onOpenEventSubsession: vi.fn(),
          onOpenDay: vi.fn(),
          onSelectEvent: vi.fn(),
          onApplyRangeSelection: vi.fn(),
          onSyncChatAttachmentForEventClick: vi.fn(),
          onCreateEvent: vi.fn(),
          onCreateBatch: vi.fn(),
          onUpdateEvent: vi.fn(),
          onAdjustSelectedEvents: vi.fn(),
          onToast: vi.fn()
        })
      )
    })

    const pendingCard = host.querySelector('[data-calendar-event="ev-pending"]') as HTMLDivElement
    const answeringCard = host.querySelector('[data-calendar-event="ev-answering"]') as HTMLDivElement
    const answeredCard = host.querySelector('[data-calendar-event="ev-answered"]') as HTMLDivElement
    const reviewCard = host.querySelector('[data-calendar-event="ev-review"]') as HTMLDivElement
    const doneCard = host.querySelector('[data-calendar-event="ev-done"]') as HTMLDivElement

    expect(pendingCard?.getAttribute('data-task-status')).toBe('pending_start')
    expect(pendingCard?.textContent).toContain('待启动')

    expect(answeringCard?.getAttribute('data-task-status')).toBe('answering')
    expect(answeringCard?.textContent).toContain('回答中')

    expect(answeredCard?.getAttribute('data-task-status')).toBe('answered')
    expect(answeredCard?.textContent).toContain('已回答')
    expect(answeredCard?.textContent).not.toContain('报错')

    expect(reviewCard?.getAttribute('data-task-status')).toBe('ready_review')
    expect(reviewCard?.textContent).toContain('待验收')

    expect(doneCard?.getAttribute('data-task-status')).toBe('completed')
    expect(doneCard?.textContent).toContain('已完成')
    expect(doneCard?.innerHTML).toContain('line-through')
  })
})
