import {
  useEffect,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject
} from 'react'
import {
  AlertTriangle,
  AtSign,
  ChartGantt,
  Check,
  MessageSquare,
  Pencil,
  Repeat,
  Tag
} from 'lucide-react'
import { overlapsRange } from '../../../shared/calendar-events'
import { pad2 } from '../../../shared/format'
import { getLocale, t } from '../../../shared/i18n'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  CreateCalendarEventInput,
  UpdateCalendarEventInput
} from '../../../shared/types'
import { calendarError } from '../utils/automation-events'
import {
  CALENDAR_HOUR_HEIGHT,
  layoutDayTimedEvents,
  type PositionedEvent
} from '../utils/calendar-layout'
import {
  endOfDay,
  isSameDay,
  type CalendarRange,
  type CalendarViewMode
} from '../utils/calendar-range'
import {
  computeNudgedEventTimes,
  computeResizedEventTimes,
  localGridMinute,
  localGridTime,
  shiftLocalTime,
  type CalendarTimeAdjustment
} from '../utils/calendar-shortcuts'
import {
  calendarTaskStatusLabel,
  resolveCalendarTaskStatus
} from '../utils/calendar-task-status'
import { getProjectPillStyle } from '../utils/gantt-math'
import type { CalendarContextMenuState } from './CalendarContextMenu'
import { TaskMetaBadges } from './TaskMetaBadges'

const HOUR_HEIGHT = CALENDAR_HOUR_HEIGHT
const HOURS = Array.from({ length: 24 }, (_, i) => i)

// Take inactive controls out of the card layout without removing them from the tab order.
const revealCardAction = 'absolute right-0 opacity-0 pointer-events-none group-hover:static group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:static group-focus-within:opacity-100 group-focus-within:pointer-events-auto'
const cardAction = 'size-5 @max-[120px]/event:size-[18px] shrink-0 inline-flex items-center justify-center rounded cursor-pointer'

function formatTimeHM(ms: number): string {
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function gridMinute(y: number): number {
  return Math.max(0, Math.min(24 * 60 - 15, Math.floor((y / HOUR_HEIGHT) * 4) * 15))
}

interface DragPreview {
  mode: 'move' | 'copy' | 'resize-start' | 'resize-end'
  event: CalendarEventItem
  eventIds: ReadonlySet<string>
  dxPx: number
  dyPx: number
  deltaMinutes: number
  deltaDays: number
  startAt: number
  endAt: number
}

export interface CalendarTimeGridProps {
  days: Date[]
  range: CalendarRange
  viewMode: CalendarViewMode
  anchorMs: number
  nowMs: number
  todayDate: Date
  shortcutsDisabled: boolean
  syncing: boolean
  modalIsOpen: boolean
  filteredEvents: CalendarEventItem[]
  automationsMap: Record<string, CalendarEventAutomation>
  completedManualEventIds?: ReadonlySet<string>
  selectedEventIds: string[]
  selectedEventIdSet: ReadonlySet<string>
  attachedEventIds?: ReadonlySet<string>
  autoAttachOnClick: boolean
  defaultWriteCalendar: string
  lastClickedSlot: { startAt: number; allDay?: boolean } | null
  calendarRef: RefObject<HTMLDivElement | null>
  allDayScrollRef: RefObject<HTMLDivElement | null>
  gridScrollRef: RefObject<HTMLDivElement | null>
  gridColumnsRef: RefObject<HTMLDivElement | null>
  activeDragCleanupRef: RefObject<(() => void) | null>
  renderCompactEventLabel: (event: CalendarEventItem, selected: boolean, accentColor: string) => ReactNode
  eventHandlers: (event: CalendarEventItem) => {
    'data-calendar-event': string
    'aria-label': string
    onDoubleClick: (e: ReactMouseEvent) => void
    onContextMenu: (e: ReactMouseEvent) => void
  }
  getSelectedEvents: () => CalendarEventItem[]
  onClearHiddenSelection: () => void
  onDismissContextMenu: () => void
  onClearSelection: () => void
  onSelectSlot: (slot: { startAt: number; allDay?: boolean } | null) => void
  onOpenSlotContextMenu: (menu: Extract<CalendarContextMenuState, { kind: 'slot' }>) => void
  onOpenNewEventModal: () => void
  onCreateEventAtSlot: (slot: { startAt: number; endAt: number; allDay?: boolean }) => void
  onOpenEditEvent: (event: CalendarEventItem) => void
  onOpenDay: (day: Date) => void
  onSelectEvent: (id: string, additive?: boolean) => void
  onApplyRangeSelection: (ev: CalendarEventItem) => void
  onSyncChatAttachmentForEventClick: (
    ev: CalendarEventItem,
    additive: boolean,
    wasSelected: boolean
  ) => void
  onAttachEventToChat?: (
    event: CalendarEventItem,
    options?: { openMainChat?: boolean; toggle?: boolean }
  ) => void
  onOpenSubsession?: (event: CalendarEventItem, automation?: CalendarEventAutomation | null) => void
  onJumpToGantt?: (event?: CalendarEventItem) => void
  onCreateEvent: (input: CreateCalendarEventInput) => Promise<void>
  onCreateBatch: (inputs: CreateCalendarEventInput[], label: () => string) => Promise<string[]>
  onUpdateEvent: (input: UpdateCalendarEventInput) => Promise<void>
  onAdjustSelectedEvents: (targets: CalendarEventItem[], adjustment: CalendarTimeAdjustment) => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

export function CalendarTimeGrid({
  days,
  range,
  viewMode,
  anchorMs,
  nowMs,
  todayDate,
  shortcutsDisabled,
  syncing,
  modalIsOpen,
  filteredEvents,
  automationsMap,
  completedManualEventIds,
  selectedEventIds,
  selectedEventIdSet,
  attachedEventIds,
  autoAttachOnClick,
  defaultWriteCalendar,
  lastClickedSlot,
  calendarRef,
  allDayScrollRef,
  gridScrollRef,
  gridColumnsRef,
  activeDragCleanupRef,
  renderCompactEventLabel,
  eventHandlers,
  getSelectedEvents,
  onClearHiddenSelection,
  onDismissContextMenu,
  onClearSelection,
  onSelectSlot,
  onOpenSlotContextMenu,
  onOpenNewEventModal,
  onCreateEventAtSlot,
  onOpenEditEvent,
  onOpenDay,
  onSelectEvent,
  onApplyRangeSelection,
  onSyncChatAttachmentForEventClick,
  onAttachEventToChat,
  onOpenSubsession,
  onJumpToGantt,
  onCreateEvent,
  onCreateBatch,
  onUpdateEvent,
  onAdjustSelectedEvents,
  onToast
}: CalendarTimeGridProps) {
  const [dragPreview, setDragPreview] = useState<DragPreview | null>(null)
  const [draftRange, setDraftRange] = useState<{ day: number; start: number; end: number } | null>(null)

  useEffect(
    () => () => activeDragCleanupRef.current?.(),
    [activeDragCleanupRef, anchorMs, viewMode, range.endAt, shortcutsDisabled, syncing, modalIsOpen]
  )

  const positionedByDay = useMemo(() => {
    const map = new Map<number, PositionedEvent[]>()
    for (const day of days) {
      const dayStart = day.getTime()
      map.set(dayStart, layoutDayTimedEvents(filteredEvents, dayStart))
    }
    return map
  }, [filteredEvents, days])

  const nowMinutes = useMemo(() => {
    const d = new Date(nowMs)
    return d.getHours() * 60 + d.getMinutes()
  }, [nowMs])

  // A mouse gesture commits only on release inside the calendar. Esc, blur,
  // switching views, or losing the mouse button discard the preview.
  function trackGridDrag(
    e: ReactMouseEvent,
    cursor: string,
    update: (dx: number, dy: number, commit: boolean) => void,
    onClickWithoutDrag?: () => void
  ) {
    activeDragCleanupRef.current?.()
    const { clientX, clientY } = e
    const initialCursor = document.body.style.cursor
    let frame = 0
    let moved = false
    const cleanup = () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', finish)
      window.removeEventListener('blur', cleanup)
      window.removeEventListener('keydown', cancel, true)
      document.body.style.cursor = initialCursor
      activeDragCleanupRef.current = null
      setDragPreview(null)
      setDraftRange(null)
    }
    const cancel = (key: KeyboardEvent) => {
      if (key.key !== 'Escape' || key.isComposing) return
      key.preventDefault()
      key.stopPropagation()
      cleanup()
    }
    const move = (event: MouseEvent) => {
      if (!(event.buttons & 1)) return cleanup()
      const dx = event.clientX - clientX
      const dy = event.clientY - clientY
      if (!moved && Math.abs(dx) < 5 && Math.abs(dy) < 5) return
      moved = true
      document.body.style.cursor = cursor
      window.cancelAnimationFrame(frame)
      frame = window.requestAnimationFrame(() => update(dx, dy, false))
    }
    const finish = (event: MouseEvent) => {
      cleanup()
      if (event.button !== 0) return
      if (!moved) {
        onClickWithoutDrag?.()
        return
      }
      const bounds = gridScrollRef.current?.getBoundingClientRect()
      if (!bounds || event.clientX < bounds.left + 56 || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) return
      update(event.clientX - clientX, event.clientY - clientY, true)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', finish)
    window.addEventListener('blur', cleanup)
    window.addEventListener('keydown', cancel, true)
    activeDragCleanupRef.current = cleanup
  }

  function startEventDrag(
    mode: 'move' | 'resize-start' | 'resize-end',
    ev: CalendarEventItem,
    e: ReactMouseEvent
  ) {
    e.stopPropagation()
    if (e.button !== 0 || e.ctrlKey) return
    e.preventDefault()
    calendarRef.current?.focus({ preventScroll: true })

    // Shift + Click selects chronological range from anchor to clicked event
    if (e.shiftKey && mode === 'move') {
      onApplyRangeSelection(ev)
      return
    }

    // Command + Click toggles multi-selection without dragging
    if (e.metaKey && mode === 'move') {
      const wasSelected = selectedEventIdSet.has(ev.eventId)
      onSelectEvent(ev.eventId, true)
      onSyncChatAttachmentForEventClick(ev, true, wasSelected)
      return
    }

    const isCopyDrag = mode === 'move' && e.altKey
    const keepGroupSelection =
      mode === 'move' && selectedEventIds.length > 1 && selectedEventIdSet.has(ev.eventId)

    if (!keepGroupSelection) {
      onSelectEvent(ev.eventId, false)
    }

    if (ev.isReadOnly && !isCopyDrag) {
      if (mode === 'move' && e.detail === 1) {
        onSyncChatAttachmentForEventClick(ev, false, false)
      }
      return
    }
    if (e.detail > 1) return

    const dragTargets: CalendarEventItem[] = keepGroupSelection
      ? getSelectedEvents().filter((item) => isCopyDrag || !item.isReadOnly)
      : [ev]
    const dragTargetIds = new Set(dragTargets.map((item) => item.eventId))
    const colWidth = mode === 'move' && viewMode === 'week' && gridColumnsRef.current
      ? gridColumnsRef.current.clientWidth / days.length
      : 0

    const cursor = mode === 'move' ? (isCopyDrag ? 'copy' : 'grabbing') : 'ns-resize'
    trackGridDrag(
      e,
      cursor,
      (dx, dy, commit) => {
        const deltaMinutes = Math.round((dy / HOUR_HEIGHT) * 4) * 15
        const deltaDays = colWidth ? Math.round(dx / colWidth) : 0
        const primaryTimes =
          mode === 'move'
            ? computeNudgedEventTimes(ev, deltaMinutes, deltaDays, 'drag') ?? ev
            : computeResizedEventTimes(ev, mode === 'resize-start' ? 'start' : 'end', deltaMinutes, 'drag') ?? ev

        if (!commit) {
          setDragPreview({
            mode: isCopyDrag ? 'copy' : mode,
            event: ev,
            eventIds: dragTargetIds,
            dxPx: deltaDays * colWidth,
            dyPx: (deltaMinutes / 60) * HOUR_HEIGHT,
            deltaMinutes,
            deltaDays,
            startAt: primaryTimes.startAt,
            endAt: primaryTimes.endAt
          })
          return
        }

        if (primaryTimes.startAt === ev.startAt && primaryTimes.endAt === ev.endAt) return

        // Validate wall-clock existence on DST spring-forward transitions
        const from = mode === 'resize-end' ? ev.endAt : ev.startAt
        const expected = (localGridMinute(from) + deltaMinutes + 1440) % 1440
        if (localGridMinute(shiftLocalTime(from, deltaDays * 1440 + deltaMinutes)) !== expected) {
          onToast(t('该时段因时钟调整不存在，请选择其他时间'), 'error')
          return
        }

        if (isCopyDrag) {
          const inputs: CreateCalendarEventInput[] = []
          for (const target of dragTargets) {
            const shifted = computeNudgedEventTimes(target, deltaMinutes, deltaDays, 'drag')
            if (!shifted) continue
            inputs.push({
              projectName: target.projectName ?? '',
              title: target.title,
              startAt: shifted.startAt,
              endAt: shifted.endAt,
              allDay: target.allDay,
              notes: target.notes,
              calendarName: target.isReadOnly ? defaultWriteCalendar || undefined : target.calendarName
            })
          }
          if (inputs.length === 1) {
            void onCreateEvent(inputs[0])
            onToast(t('已创建副本「{0}」', inputs[0].title), 'success')
          } else if (inputs.length > 1) {
            void onCreateBatch(inputs, () => t('复制 {0} 条日程', inputs.length))
            onToast(t('已创建 {0} 个副本', inputs.length), 'success')
          }
          return
        }

        if (mode === 'move' && dragTargets.length > 1) {
          onAdjustSelectedEvents(dragTargets, { kind: 'move', deltaMinutes, deltaDays, source: 'drag' })
          return
        }

        void onUpdateEvent({
          eventId: ev.eventId, baseEventId: ev.baseEventId, occurrenceAt: ev.occurrenceAt,
          span: 'thisEvent', projectName: ev.projectName ?? '', title: ev.title,
          startAt: primaryTimes.startAt, endAt: primaryTimes.endAt,
          allDay: ev.allDay, notes: ev.notes, calendarName: ev.calendarName
        })
      },
      mode === 'move' && !isCopyDrag
        ? () => {
            if (keepGroupSelection) onSelectEvent(ev.eventId, false)
            if (autoAttachOnClick) onAttachEventToChat?.(ev)
          }
        : undefined
    )
  }

  function startGridSelection(day: number, e: ReactMouseEvent<HTMLDivElement>) {
    if (e.button !== 0 || e.ctrlKey) return
    e.preventDefault()
    calendarRef.current?.focus({ preventScroll: true })
    const y = e.clientY - e.currentTarget.getBoundingClientRect().top
    const first = day < range.startAt ? localGridMinute(range.startAt) : 0
    const last = range.endAt < localGridTime(day, 1440) ? localGridMinute(range.endAt) : 1440
    const minute = Math.max(first, gridMinute(y))
    onClearSelection()
    const slot = localGridTime(day, minute)
    if (localGridMinute(slot) !== minute) {
      onSelectSlot(null)
      onToast(t('该时段因时钟调整不存在，请选择其他时间'), 'error')
      return
    }
    onSelectSlot({ startAt: slot })
    if (e.detail > 1) return
    trackGridDrag(e, 'crosshair', (_dx, dy, commit) => {
      const to = Math.max(first, Math.min(last, Math.round(((y + dy) / HOUR_HEIGHT) * 4) * 15))
      const start = Math.min(minute, to)
      const end = Math.max(minute, to)
      if (end === start || Math.abs(dy) < 5) {
        setDraftRange(null)
      } else if (commit) {
        const startAt = localGridTime(day, start)
        const endAt = localGridTime(day, end)
        if (localGridMinute(startAt) !== start || (end !== 1440 && localGridMinute(endAt) !== end)) {
          onToast(t('该时段因时钟调整不存在，请选择其他时间'), 'error')
          return
        }
        onCreateEventAtSlot({ startAt, endAt })
      } else {
        setDraftRange({ day, start, end })
      }
    })
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Day Column Headers */}
      <div className="flex border-b border-[#EBEDF0] bg-white shrink-0">
        <div className="w-[56px] shrink-0 border-r border-[#EBEDF0]" />
        <div
          className="flex-1 grid"
          style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
        >
          {days.map((day) => {
            const isToday = isSameDay(day, todayDate)
            return (
              <button
                key={day.getTime()}
                type="button"
                disabled={!range.custom && viewMode === 'day'}
                onClick={() => onOpenDay(day)}
                className="py-2 px-1 flex items-center justify-center gap-1.5 whitespace-nowrap @max-[610px]:flex-col @max-[610px]:gap-0 border-r border-[#F0F1F4] last:border-r-0 enabled:cursor-pointer enabled:hover:underline"
              >
                <span
                  className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-semibold tabular-nums ${
                    isToday ? 'bg-[#FF3B30] text-white' : 'text-[#1F2329]'
                  }`}
                >
                  {day.getDate()}
                </span>
                <span
                  className={`text-xs ${
                    isToday ? 'text-[#FF3B30] font-semibold' : 'text-[#646A73]'
                  }`}
                >
                  {day.toLocaleDateString(getLocale(), { weekday: 'short' })}
                </span>
              </button>
            )
          })}
        </div>
      </div>

      {/* All-Day Row */}
      <div className="flex border-b border-[#DEE0E3] bg-[#FAFBFD] shrink-0 min-h-[28px] max-h-[30%]">
        <div className="w-[56px] shrink-0 border-r border-[#EBEDF0] text-[10px] text-[#8F959E] flex items-center justify-end pr-2">
          {t('全天')}
        </div>
        <div
          key={range.startAt}
          ref={allDayScrollRef}
          onScrollEnd={onClearHiddenSelection}
          onScroll={onDismissContextMenu}
          className="flex-1 grid overflow-y-auto"
          style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
        >
          {days.map((day) => {
            const dayStart = day.getTime()
            const dayEnd = endOfDay(dayStart).getTime()
            const allDayEvents = filteredEvents.filter(
              (ev) => ev.allDay && overlapsRange(ev, dayStart, dayEnd + 1)
            )
            return (
              <div
                key={`allday-${dayStart}`}
                onMouseDown={(e) => {
                  if (e.button !== 0) return
                  onClearSelection()
                  onSelectSlot({ startAt: dayStart, allDay: true })
                }}
                onDoubleClick={() =>
                  onCreateEventAtSlot({
                    startAt: dayStart,
                    endAt: dayEnd,
                    allDay: true
                  })
                }
                className="p-1 space-y-1 border-r border-[#F0F1F4] last:border-r-0"
              >
                {allDayEvents.map((ev) => {
                  const pill = ev.projectName ? getProjectPillStyle(ev.projectName) : null
                  const accentColor = pill ? pill.text : ev.calendarColor || '#245BDB'
                  const isSelected = selectedEventIdSet.has(ev.eventId)
                  const isAttached = Boolean(attachedEventIds?.has(ev.eventId))
                  return (
                    <button
                      key={ev.eventId}
                      type="button"
                      {...eventHandlers(ev)}
                      title={ev.projectName ? `[${ev.projectName}] ${ev.title}` : ev.title}
                      aria-pressed={isSelected}
                      onMouseDown={(e) => e.stopPropagation()}
                      onFocus={(e) => {
                        if (e.currentTarget.matches(':focus-visible')) onSelectEvent(ev.eventId)
                      }}
                      onClick={(e) => {
                        e.stopPropagation()
                        if (e.shiftKey) {
                          onApplyRangeSelection(ev)
                          return
                        }
                        const additive = e.metaKey
                        const wasSelected = selectedEventIdSet.has(ev.eventId)
                        onSelectEvent(ev.eventId, additive)
                        if (!e.detail) {
                          onOpenEditEvent(ev)
                        } else if (e.detail === 1) {
                          onSyncChatAttachmentForEventClick(ev, additive, wasSelected)
                        }
                      }}
                      style={{
                        backgroundColor: isSelected
                          ? accentColor
                          : pill
                            ? pill.bg
                            : '#E6F4FF',
                        borderColor: isSelected
                          ? accentColor
                          : pill
                            ? pill.border
                            : '#B3DBFF'
                      }}
                      className={`@container/event w-full px-1.5 py-0.5 rounded text-[11px] text-left border truncate cursor-pointer flex items-center gap-1 transition-colors ${
                        isSelected
                          ? 'text-white ring-2 ring-[#3370FF]/40 shadow-xs'
                          : isAttached
                            ? 'ring-1 ring-[#15803D]/50'
                            : ''
                      }`}
                    >
                      {renderCompactEventLabel(ev, isSelected, accentColor)}
                    </button>
                  )
                })}
              </div>
            )
          })}
        </div>
      </div>

      {/* Scrollable 24h Grid */}
      <div
        ref={gridScrollRef}
        className="flex-1 overflow-y-auto relative"
        onScrollEnd={onClearHiddenSelection}
        onScroll={() => {
          if (lastClickedSlot && !lastClickedSlot.allDay) onSelectSlot(null)
          onDismissContextMenu()
        }}
      >
        <div
          className="flex relative"
          style={{ height: 24 * HOUR_HEIGHT }}
        >
          {/* Hour Gutter */}
          <div className="w-[56px] shrink-0 border-r border-[#EBEDF0] relative bg-white select-none">
            {HOURS.map((hour) => (
              <div
                key={hour}
                style={{ top: hour * HOUR_HEIGHT }}
                className="absolute right-2 -translate-y-1/2 text-[10px] text-[#8F959E] tabular-nums"
              >
                {hour > 0 ? `${pad2(hour)}:00` : ''}
              </div>
            ))}
            {/* Red Current Time Badge in Gutter */}
            <div
              style={{ top: (nowMinutes / 60) * HOUR_HEIGHT }}
              className="absolute right-1 -translate-y-1/2 z-20 px-1.5 py-0.5 rounded-full bg-[#FF3B30] text-white text-[10px] font-semibold tabular-nums leading-none"
            >
              {formatTimeHM(nowMs)}
            </div>
          </div>

          {/* Day Columns */}
          <div
            ref={gridColumnsRef}
            className="flex-1 grid relative"
            style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
          >
            {/* Horizontal Hour Lines */}
            <div className="absolute inset-0 pointer-events-none">
              {HOURS.map((hour) => (
                <div
                  key={`line-${hour}`}
                  style={{ top: hour * HOUR_HEIGHT }}
                  className="absolute left-0 right-0 border-t border-[#F0F1F4]"
                />
              ))}
            </div>

            {days.map((day) => {
              const dayStart = day.getTime()
              const isToday = isSameDay(day, todayDate)
              const positioned = positionedByDay.get(dayStart) ?? []
              const before = dayStart < range.startAt ? localGridMinute(range.startAt) : 0
              const after = range.endAt < localGridTime(dayStart, 1440) ? 1440 - localGridMinute(range.endAt) : 0

              return (
                <div
                  key={`col-${dayStart}`}
                  onMouseDown={(e) => startGridSelection(dayStart, e)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    onClearSelection()
                    const y = e.clientY - e.currentTarget.getBoundingClientRect().top
                    const minute = Math.max(before, gridMinute(y))
                    const slotStart = localGridTime(dayStart, minute)
                    if (localGridMinute(slotStart) !== minute) {
                      onToast(t('该时段因时钟调整不存在，请选择其他时间'), 'error')
                      return
                    }
                    onSelectSlot({ startAt: slotStart, allDay: false })
                    onOpenSlotContextMenu({
                      kind: 'slot',
                      x: e.clientX,
                      y: e.clientY,
                      startAt: slotStart,
                      allDay: false
                    })
                  }}
                  onDoubleClick={() => { if (lastClickedSlot) onOpenNewEventModal() }}
                  className="relative border-r border-[#F0F1F4] last:border-r-0 select-none"
                >
                  {/* Keep original event times visible while excluding out-of-range empty slots. */}
                  {(before > 0 || after > 0) && [before, after].map((minutes, index) => minutes > 0 && (
                    <div
                      key={index}
                      aria-hidden="true"
                      className={`absolute inset-x-0 bg-[#F2F3F5]/70 ${index ? 'bottom-0' : 'top-0'}`}
                      style={{ height: minutes / 60 * HOUR_HEIGHT }}
                      onMouseDown={e => e.stopPropagation()}
                      onDoubleClick={e => e.stopPropagation()}
                      onContextMenu={e => { e.preventDefault(); e.stopPropagation() }}
                    />
                  ))}
                  {draftRange?.day === dayStart && (
                    <div
                      className="absolute inset-x-0.5 z-40 pointer-events-none rounded border border-[#3370FF] bg-[#E6F0FF] text-[10px] text-[#245BDB] px-1 tabular-nums"
                      style={{
                        top: draftRange.start / 60 * HOUR_HEIGHT,
                        height: (draftRange.end - draftRange.start) / 60 * HOUR_HEIGHT
                      }}
                    >
                      {formatTimeHM(localGridTime(dayStart, draftRange.start))}–{formatTimeHM(localGridTime(dayStart, draftRange.end))}
                    </div>
                  )}
                  {/* Red Current Time Line on Today's Column */}
                  {isToday && (
                    <div
                      style={{ top: (nowMinutes / 60) * HOUR_HEIGHT }}
                      className="absolute left-0 right-0 z-[26] pointer-events-none flex items-center"
                    >
                      <div className="w-2 h-2 rounded-full bg-[#FF3B30] -ml-1" />
                      <div className="flex-1 h-[1.5px] bg-[#FF3B30]" />
                    </div>
                  )}

                  {/* Event Cards (macOS Calendar cascading overlap layout) */}
                  {positioned.map(({ event, topPx, heightPx, leftPct, widthPct, indentLevel, zIndex }) => {
                    const isDraggingThis = Boolean(dragPreview?.eventIds.has(event.eventId))
                    const isPrimaryDrag = dragPreview?.event.eventId === event.eventId
                    const isSelected = selectedEventIdSet.has(event.eventId)
                    const isMovingGroup =
                      isDraggingThis &&
                      (dragPreview!.mode === 'move' || dragPreview!.mode === 'copy')
                    const isResizingStart = isPrimaryDrag && dragPreview?.mode === 'resize-start'
                    const isResizingEnd = isPrimaryDrag && dragPreview?.mode === 'resize-end'

                    const clampedStartDy = isResizingStart
                      ? Math.min(heightPx - 22, dragPreview!.dyPx)
                      : 0
                    const previewTop = topPx + clampedStartDy
                    const previewHeight = isResizingEnd
                      ? Math.max(22, heightPx + dragPreview!.dyPx)
                      : isResizingStart
                        ? Math.max(22, heightPx - clampedStartDy)
                        : heightPx

                    const groupTimes =
                      isMovingGroup && !isPrimaryDrag
                        ? computeNudgedEventTimes(
                            event,
                            dragPreview!.deltaMinutes,
                            dragPreview!.deltaDays,
                            'drag'
                          )
                        : null
                    const previewStartAt = isPrimaryDrag
                      ? dragPreview!.startAt
                      : (groupTimes?.startAt ?? event.startAt)
                    const previewEndAt = isPrimaryDrag
                      ? dragPreview!.endAt
                      : (groupTimes?.endAt ?? event.endAt)

                    const pill = event.projectName
                      ? getProjectPillStyle(event.projectName)
                      : null
                    const auto = automationsMap[event.eventId]
                    const taskStatus = resolveCalendarTaskStatus(
                      event.eventId,
                      auto,
                      completedManualEventIds
                    )
                    const isCompleted = taskStatus.bucket === 'completed'
                    const isCancelled = taskStatus.detail === 'closed_cancelled'
                    const accentColor = pill
                      ? pill.text
                      : event.calendarColor || '#245BDB'
                    const resolvedBorderColor =
                      isCompleted && !isSelected
                        ? isCancelled
                          ? '#9CA3AF'
                          : '#16A34A'
                        : accentColor
                    const bgColor = isCompleted ? '#F3F4F6' : pill ? pill.bg : '#E3F2FD'

                    // Cascade indent leaves underlying left color bars visible without squashing narrow week columns
                    const maxIndentPct = Math.min(indentLevel * 0.14, 0.34) * widthPct
                    const indentExpr =
                      indentLevel > 0
                        ? `min(${indentLevel * (viewMode === 'week' ? 7 : 10)}px, ${maxIndentPct.toFixed(2)}%)`
                        : '0px'
                    const resolvedZIndex = isDraggingThis ? 40 : isSelected ? 30 : zIndex

                    return (
                      <div
                        key={event.eventId}
                        data-task-status={taskStatus.bucket}
                        onMouseDown={(e) => startEventDrag('move', event, e)}
                        {...eventHandlers(event)}
                        title={`${event.title} · ${formatTimeHM(previewStartAt)}–${formatTimeHM(previewEndAt)}\n${event.isReadOnly ? t('双击查看') : t('按住 ⌥ 拖拽可复制，双击编辑')}`}
                        style={{
                          top: previewTop,
                          height: previewHeight,
                          left: `calc(${leftPct}% + ${indentExpr} + 2px)`,
                          width: `calc(${widthPct}% - ${indentExpr} - 4px)`,
                          zIndex: resolvedZIndex,
                          transform: isMovingGroup
                            ? `translate3d(${dragPreview!.dxPx}px, ${dragPreview!.dyPx}px, 0)`
                            : undefined,
                          backgroundColor: isSelected ? accentColor : bgColor,
                          borderLeftColor: resolvedBorderColor,
                          willChange: isDraggingThis ? 'transform' : undefined
                        }}
                        className={`@container/event absolute rounded-md border-l-[3px] px-1.5 py-1 overflow-hidden select-none group transition-shadow ${
                          isDraggingThis
                            ? dragPreview?.mode === 'copy'
                              ? 'shadow-xl ring-2 ring-dashed ring-[#22A06B] opacity-90 cursor-copy'
                              : 'shadow-xl ring-2 ring-[#3370FF] opacity-95 cursor-grabbing'
                            : isSelected
                              ? 'ring-2 ring-[#3370FF]/55 ring-offset-1 shadow-md cursor-grab'
                              : isCompleted
                                ? 'opacity-65 hover:opacity-90 ring-1 ring-black/5 cursor-grab'
                                : indentLevel > 0
                                  ? 'ring-1 ring-white/90 shadow-[0_1px_3px_rgba(31,35,41,0.08)] cursor-grab'
                                  : 'cursor-grab'
                        }`}
                      >
                        {/* Top Resize Handle (adjust start time) */}
                        {!event.isReadOnly && (
                          <div
                            onMouseDown={(e) => startEventDrag('resize-start', event, e)}
                            className="absolute left-0 right-0 top-0 h-2 cursor-ns-resize opacity-0 group-hover:opacity-100 bg-black/5 z-10"
                          />
                        )}
                        <div className="flex items-start justify-between gap-1 text-[11px] leading-tight">
                          <div className="min-w-0 flex-1">
                            {(automationsMap[event.eventId] || event.projectName) && (
                              <TaskMetaBadges
                                priority={automationsMap[event.eventId]?.priority ?? 'P1'}
                                sourceKind={automationsMap[event.eventId]?.sourceKind}
                                size="xs"
                                inverted={isSelected}
                                className="mr-1 mb-0.5 @max-[90px]/event:hidden"
                              />
                            )}
                            {event.projectName && (
                              <span
                                style={isSelected ? undefined : { color: accentColor }}
                                className={`inline-block @max-[100px]/event:hidden text-[10px] font-semibold mr-1 ${
                                  isSelected ? 'text-white/90' : ''
                                }`}
                              >
                                [{event.projectName}]
                              </span>
                            )}
                            <span
                              className={`text-[11px] leading-tight font-semibold break-words @max-[100px]/event:line-clamp-2 ${
                                isSelected
                                  ? isCompleted
                                    ? 'text-white/90 line-through'
                                    : 'text-white'
                                  : isCompleted
                                    ? 'text-[#646A73] line-through'
                                    : 'text-[#1F2329]'
                              }`}
                            >
                              {event.title}
                            </span>
                          </div>
                          <div
                            data-calendar-card-actions
                            className={`relative flex items-center gap-0.5 shrink-0 @max-[120px]/event:absolute @max-[120px]/event:right-0.5 @max-[120px]/event:bottom-0.5 @max-[120px]/event:rounded @max-[120px]/event:p-0.5 @max-[120px]/event:max-w-full @max-[120px]/event:overflow-x-auto [scrollbar-width:none] ${
                              isSelected
                                ? '@max-[120px]/event:group-hover:bg-black/40 @max-[120px]/event:group-focus-within:bg-black/40'
                                : '@max-[120px]/event:group-hover:bg-white/95 @max-[120px]/event:group-focus-within:bg-white/95'
                            }`}
                          >
                            {(() => {
                              const statusLabel = calendarTaskStatusLabel(taskStatus, auto)
                              const pillClasses = isSelected
                                ? 'bg-white/20 text-white'
                                : taskStatus.bucket === 'completed'
                                  ? isCancelled
                                    ? 'bg-white/80 text-[#646A73]'
                                    : 'bg-[#ECFDF3] text-[#15803D]'
                                  : taskStatus.detail === 'failed'
                                    ? 'bg-[#FEF2F2] text-[#B42318]'
                                    : taskStatus.detail === 'needs_attention'
                                      ? 'bg-[#FFF7E6] text-[#B45309]'
                                      : taskStatus.bucket === 'in_progress'
                                        ? 'bg-[#EEF3FF] text-[#245BDB]'
                                        : 'bg-white/75 text-[#646A73]'
                              const dotClass = isSelected
                                ? 'bg-white'
                                : taskStatus.detail === 'failed'
                                  ? 'bg-[#DC2626]'
                                  : taskStatus.detail === 'needs_attention'
                                    ? 'bg-[#D97706]'
                                    : taskStatus.bucket === 'in_progress'
                                      ? 'bg-[#245BDB] animate-pulse'
                                      : taskStatus.detail === 'queued' || taskStatus.detail === 'missed'
                                        ? 'bg-[#D97706]'
                                        : 'bg-[#8F959E]'
                              const statusTitle =
                                auto?.status === 'interrupted'
                                  ? t('中断待核查 · {0}', calendarError(auto) || t('上次可能已启动，请先检查已有会话。'))
                                  : taskStatus.detail === 'failed' && auto?.lastError
                                    ? t('自动创建失败：{0}', auto.lastError)
                                    : taskStatus.detail === 'queued'
                                      ? calendarError(auto) || t('排队中，等待自动启动')
                                      : taskStatus.detail === 'missed'
                                        ? t('已错过自动启动时间，双击可手动启动')
                                        : auto?.agentTool
                                          ? `${statusLabel} · ${auto.agentTool}`
                                          : statusLabel
                              return (
                                <span
                                  data-calendar-status-pill={taskStatus.bucket}
                                  title={statusTitle}
                                  className={`inline-flex items-center gap-1 shrink-0 rounded px-1 py-0.5 text-[10px] leading-none font-medium @max-[120px]/event:px-0.5 ${pillClasses}`}
                                >
                                  {taskStatus.bucket === 'completed' && !isCancelled ? (
                                    <Check className="size-2.5 shrink-0" strokeWidth={3} />
                                  ) : auto?.status === 'interrupted' ? (
                                    <AlertTriangle className="size-2.5 shrink-0" />
                                  ) : (
                                    <span aria-hidden="true" className={`size-1.5 rounded-full shrink-0 ${dotClass}`} />
                                  )}
                                  <span className="@max-[130px]/event:hidden">{statusLabel}</span>
                                </span>
                              )
                            })()}
                            {event.isRecurring && (
                              <Repeat
                                className={`size-3 @max-[120px]/event:size-2.5 shrink-0 ${
                                  isSelected ? 'text-white/85' : 'text-[#646A73]'
                                }`}
                              />
                            )}
                            {onAttachEventToChat && (() => {
                              const isAttached = Boolean(attachedEventIds?.has(event.eventId))
                              return (
                                <button
                                  type="button"
                                  onMouseDown={(e) => e.stopPropagation()}
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    onAttachEventToChat(event, { openMainChat: true, toggle: true })
                                  }}
                                  title={isAttached ? t('已引入主会话（点击移出）') : t('引入到主会话')}
                                  aria-label={isAttached ? t('移出主会话引用') : t('引入到主会话')}
                                  className={`${cardAction} ${isAttached ? '' : revealCardAction} ${
                                    isAttached
                                      ? isSelected
                                        ? 'bg-white/25 text-white'
                                        : 'text-[#15803D]'
                                      : isSelected
                                        ? 'hover:bg-white/20 text-white'
                                        : 'hover:bg-black/10 text-[#4E5969]'
                                  }`}
                                >
                                  <AtSign className="size-3 @max-[120px]/event:size-2.5" />
                                </button>
                              )
                            })()}
                            {onOpenSubsession && (event.projectName || auto?.agentTool || auto?.createdSessionId || auto?.tagId) && (
                              <button
                                type="button"
                                data-open-subsession=""
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  onOpenSubsession(event, auto ?? null)
                                }}
                                title={t('打开子会话')}
                                aria-label={t('打开子会话')}
                                className={`${cardAction} ${revealCardAction} ${
                                  isSelected
                                    ? 'hover:bg-white/20 text-white'
                                    : auto?.createdSessionId
                                      ? 'hover:bg-black/10 text-[#245BDB]'
                                      : 'hover:bg-black/10 text-[#4E5969]'
                                }`}
                              >
                                <MessageSquare className="size-3 @max-[120px]/event:size-2.5" />
                              </button>
                            )}
                            {onJumpToGantt && (event.projectName || automationsMap[event.eventId]?.agentTool) && (
                              <button
                                type="button"
                                onMouseDown={(e) => e.stopPropagation()}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  onJumpToGantt(event)
                                }}
                                title={t('在甘特图中查看')}
                                aria-label={t('在甘特图中查看')}
                                className={`${cardAction} ${revealCardAction} ${
                                  isSelected
                                    ? 'hover:bg-white/20 text-white'
                                    : 'hover:bg-black/10 text-[#4E5969]'
                                }`}
                              >
                                <ChartGantt className="size-3 @max-[120px]/event:size-2.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              onMouseDown={(e) => e.stopPropagation()}
                              onClick={(e) => {
                                e.stopPropagation()
                                onOpenEditEvent(event)
                              }}
                              title={t('编辑日程')}
                              aria-label={t('编辑日程 {0}', event.title)}
                              className={`${cardAction} ${revealCardAction} ${
                                isSelected
                                  ? 'hover:bg-white/20 text-white'
                                  : 'hover:bg-black/10 text-[#4E5969]'
                              }`}
                            >
                              <Pencil className="size-3 @max-[120px]/event:size-2.5" />
                            </button>
                          </div>
                        </div>

                        {previewHeight >= 34 && (
                          <div
                            className={`text-[10px] @max-[100px]/event:hidden tabular-nums mt-0.5 flex items-center gap-1.5 min-w-0 ${
                              isSelected ? 'text-white/85' : 'text-[#4E5969]'
                            }`}
                          >
                            <span className="shrink-0">
                              {formatTimeHM(previewStartAt)}–{formatTimeHM(previewEndAt)}
                            </span>
                            {automationsMap[event.eventId]?.tagName?.trim() && (
                              <span
                                data-calendar-event-tag=""
                                title={t('标签：{0}', automationsMap[event.eventId]!.tagName!.trim())}
                                className={`inline-flex items-center gap-0.5 min-w-0 px-1 py-0 rounded text-[9.5px] leading-[14px] ${
                                  isSelected
                                    ? 'bg-white/20 text-white'
                                    : 'bg-black/[0.05] text-[#4E5969]'
                                }`}
                              >
                                <Tag aria-hidden="true" className="size-2.5 shrink-0 opacity-75" />
                                <span className="truncate">{automationsMap[event.eventId]!.tagName!.trim()}</span>
                              </span>
                            )}
                          </div>
                        )}

                        {/* Bottom Resize Handle (adjust end time) */}
                        {!event.isReadOnly && (
                          <div
                            onMouseDown={(e) => startEventDrag('resize-end', event, e)}
                            className="absolute left-0 right-0 bottom-0 h-2.5 cursor-ns-resize opacity-0 group-hover:opacity-100 bg-black/5 z-10"
                          />
                        )}
                      </div>
                    )
                  })}
                </div>
              )
            })}
          </div>
        </div>
      </div>
    </div>
  )
}
