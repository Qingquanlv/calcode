// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLDivElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import type { CalendarEventAutomation, CalendarEventItem } from '../src/shared/types'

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
    projectPath: '/tmp/calcode',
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

describe('Calendar toolbar status filter & time grid task status badges', () => {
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

  it('renders 3 independent status toggle pills in CalendarToolbar and invokes onToggleStatusFilter', async () => {
    const { CalendarToolbar } = await vi.importActual<{
      CalendarToolbar: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarToolbar')

    const onToggleStatusFilter = vi.fn()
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
          activeStatusFilters: new Set(['not_started', 'in_progress']),
          statusCounts: { not_started: 3, in_progress: 2, completed: 5 },
          onToggleStatusFilter,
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

    const notStartedBtn = host.querySelector('[data-calendar-status-filter="not_started"]') as HTMLButtonElement
    const inProgressBtn = host.querySelector('[data-calendar-status-filter="in_progress"]') as HTMLButtonElement
    const completedBtn = host.querySelector('[data-calendar-status-filter="completed"]') as HTMLButtonElement

    expect(notStartedBtn?.getAttribute('aria-pressed')).toBe('true')
    expect(inProgressBtn?.getAttribute('aria-pressed')).toBe('true')
    expect(completedBtn?.getAttribute('aria-pressed')).toBe('false')
    expect(notStartedBtn?.textContent).toContain('未开始')
    expect(notStartedBtn?.textContent).toContain('3')
    expect(inProgressBtn?.textContent).toContain('执行中')
    expect(inProgressBtn?.textContent).toContain('2')
    expect(completedBtn?.textContent).toContain('已完成')
    expect(completedBtn?.textContent).toContain('5')

    await act(async () => {
      completedBtn.click()
    })
    expect(onToggleStatusFilter).toHaveBeenCalledExactlyOnceWith('completed')
  })

  it('renders distinct not_started, in_progress, and completed task states on CalendarTimeGrid cards', async () => {
    const { CalendarTimeGrid } = await vi.importActual<{
      CalendarTimeGrid: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarTimeGrid')

    const day = new Date(2026, 11, 24, 0, 0, 0)
    const dayStart = day.getTime()
    const evTodo = makeEvent('ev-todo', '待设计模块', 9)
    const evRunning = makeEvent('ev-run', '实现接口', 11)
    const evDone = makeEvent('ev-done', '历史已完成任务', 14)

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
          filteredEvents: [evTodo, evRunning, evDone],
          automationsMap: {
            'ev-todo': makeAuto('ev-todo', { status: 'pending' }),
            'ev-run': makeAuto('ev-run', { status: 'created', runState: 'running' }),
            'ev-done': makeAuto('ev-done', { status: 'created', runState: 'completed' })
          },
          completedManualEventIds: new Set<string>(),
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

    const todoCard = host.querySelector('[data-calendar-event="ev-todo"]') as HTMLDivElement
    const runCard = host.querySelector('[data-calendar-event="ev-run"]') as HTMLDivElement
    const doneCard = host.querySelector('[data-calendar-event="ev-done"]') as HTMLDivElement

    expect(todoCard?.getAttribute('data-task-status')).toBe('not_started')
    expect(todoCard?.textContent).toContain('未开始')

    expect(runCard?.getAttribute('data-task-status')).toBe('in_progress')
    expect(runCard?.textContent).toContain('执行中')

    expect(doneCard?.getAttribute('data-task-status')).toBe('completed')
    expect(doneCard?.textContent).toContain('已完成')
    expect(doneCard?.innerHTML).toContain('line-through')
  })
})
