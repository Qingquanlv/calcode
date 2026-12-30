import type { MouseEvent, ReactNode, RefObject } from 'react'
import { getLocale, t } from '../../../shared/i18n'
import { isMacPlatform } from '../../../shared/platform'
import { overlapsRange } from '../../../shared/calendar-events'
import type { CalendarEventItem } from '../../../shared/types'
import {
  endOfDay,
  isSameDay,
  MONTH_ROW_HEIGHT,
  monthSlotStart,
  type CalendarRange
} from '../utils/calendar-range'
import { getProjectPillStyle } from '../utils/gantt-math'

export interface CalendarMonthGridProps {
  days: Date[]
  range: CalendarRange
  anchorMs: number
  todayDate: Date
  scrollWeeks: boolean
  viewport: { firstWeek: number; weekCount: number }
  monthRef: RefObject<HTMLDivElement | null>
  filteredEvents: CalendarEventItem[]
  selectedEventIdSet: ReadonlySet<string>
  attachedEventIds?: ReadonlySet<string>
  linkedEventIds?: ReadonlySet<string>
  locatedEventId?: string | null
  renderCompactEventLabel: (event: CalendarEventItem, selected: boolean, accentColor: string) => ReactNode
  eventHandlers: (event: CalendarEventItem) => {
    'data-calendar-event': string
    'aria-label': string
    onDoubleClick: (e: MouseEvent) => void
    onContextMenu: (e: MouseEvent) => void
  }
  onMeasureWeeks: () => void
  onClearHiddenSelection: () => void
  onScrollCapture: () => void
  onClearSelection: () => void
  onSelectSlot: (slot: { startAt: number; allDay: boolean }) => void
  onOpenSlotContextMenu: (menu: {
    kind: 'slot'
    x: number
    y: number
    startAt: number
    allDay: boolean
  }) => void
  onCreateEventAtSlot: (startAt: number, endAt: number) => void
  onOpenDay: (day: Date) => void
  onSelectEvent: (id: string, additive?: boolean) => void
  onApplyRangeSelection: (ev: CalendarEventItem) => void
  onOpenEventSubsession?: (ev: CalendarEventItem) => void
  onSyncChatAttachmentForEventClick: (
    ev: CalendarEventItem,
    additive: boolean,
    wasSelected: boolean
  ) => void
}

export function CalendarMonthGrid({
  days,
  range,
  anchorMs,
  todayDate,
  scrollWeeks,
  viewport,
  monthRef,
  filteredEvents,
  selectedEventIdSet,
  attachedEventIds,
  linkedEventIds,
  locatedEventId,
  renderCompactEventLabel,
  eventHandlers,
  onMeasureWeeks,
  onClearHiddenSelection,
  onScrollCapture,
  onClearSelection,
  onSelectSlot,
  onOpenSlotContextMenu,
  onCreateEventAtSlot,
  onOpenDay,
  onSelectEvent,
  onApplyRangeSelection,
  onOpenEventSubsession,
  onSyncChatAttachmentForEventClick
}: CalendarMonthGridProps) {
  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* Weekday Header */}
      <div className="grid grid-cols-7 border-b border-[#EBEDF0] bg-[#FAFBFD] shrink-0">
        {days.slice(0, 7).map((day) => (
          <div
            key={day.getDay()}
            className="py-2 text-center text-xs font-medium text-[#646A73]"
          >
            {day.toLocaleDateString(getLocale(), { weekday: 'short' })}
          </div>
        ))}
      </div>

      <div
        key={`${range.startAt}:${range.endAt}`}
        ref={monthRef}
        className="flex-1 min-h-0 overflow-y-auto"
        onScroll={onMeasureWeeks}
        onScrollEndCapture={onClearHiddenSelection}
        onScrollCapture={onScrollCapture}
      >
        <div
          className="grid grid-cols-7 h-full"
          style={scrollWeeks ? {
            height: range.count / 7 * MONTH_ROW_HEIGHT,
            paddingTop: viewport.firstWeek * MONTH_ROW_HEIGHT,
            gridAutoRows: MONTH_ROW_HEIGHT
          } : { gridTemplateRows: `repeat(${range.count / 7}, minmax(0, 1fr))` }}
        >
          {days.map((day) => {
            const dayStart = day.getTime()
            const dayEnd = endOfDay(dayStart).getTime()
            const isToday = isSameDay(day, todayDate)
            if (dayEnd < range.startAt || dayStart >= range.endAt) {
              return <div key={dayStart} aria-hidden="true" className="border-r border-b border-[#EBEDF0] bg-[#FAFBFD]" />
            }
            const isCurrentMonth = range.custom || day.getMonth() === new Date(anchorMs).getMonth()
            const defaultStart = monthSlotStart(range, dayStart)
            const dayEvents = filteredEvents.filter(
              (ev) => overlapsRange(ev, dayStart, dayEnd + 1)
            )

            return (
              <div
                key={dayStart}
                onMouseDown={(e) => {
                  if (e.button !== 0) return
                  onClearSelection()
                  onSelectSlot({ startAt: defaultStart, allDay: false })
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  onClearSelection()
                  const slotStart = defaultStart
                  onSelectSlot({ startAt: slotStart, allDay: false })
                  onOpenSlotContextMenu({
                    kind: 'slot',
                    x: e.clientX,
                    y: e.clientY,
                    startAt: slotStart,
                    allDay: false
                  })
                }}
                onDoubleClick={() => {
                  const s = defaultStart
                  onCreateEventAtSlot(s, Math.min(s + 3600_000, range.endAt))
                }}
                className={`border-r border-b border-[#EBEDF0] p-1.5 flex flex-col min-h-0 overflow-hidden ${
                  isCurrentMonth ? 'bg-white' : 'bg-[#FAFBFD]'
                }`}
              >
                <div className="flex items-center justify-end mb-1 shrink-0">
                  {range.custom && (day.getDate() === 1 || isSameDay(day, new Date(range.startAt))) && (
                    <span className="mr-auto truncate text-[11px] text-[#646A73]">
                      {day.toLocaleDateString(getLocale(), { month: 'short' })}
                    </span>
                  )}
                  <button
                    type="button"
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={() => onOpenDay(day)}
                    aria-label={t('查看 {0} 的日程', day.toLocaleDateString(getLocale()))}
                    className={`w-6 h-6 rounded-full flex items-center justify-center text-xs tabular-nums cursor-pointer hover:underline ${
                      isToday
                        ? 'bg-[#FF3B30] text-white font-semibold'
                        : isCurrentMonth
                          ? 'text-[#1F2329] font-medium'
                          : 'text-[#B0B5BD]'
                    }`}
                  >
                    {day.getDate()}
                  </button>
                </div>

                <div className="flex-1 overflow-y-auto space-y-1">
                  {dayEvents.slice(0, 4).map((ev) => {
                    const pill = ev.projectName ? getProjectPillStyle(ev.projectName) : null
                    const accentColor = pill ? pill.text : ev.calendarColor || '#3370FF'
                    const isSelected = selectedEventIdSet.has(ev.eventId)
                    const isAttached = Boolean(attachedEventIds?.has(ev.eventId))
                    const isLinked = Boolean(linkedEventIds?.has(ev.eventId))
                    const isLocated = locatedEventId === ev.eventId
                    return (
                      <button
                        key={`${ev.eventId}-${dayStart}`}
                        type="button"
                        {...eventHandlers(ev)}
                        data-task-linked={isLinked ? 'true' : undefined}
                        data-calendar-located={isLocated ? 'true' : undefined}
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
                          const additive = isMacPlatform() ? e.metaKey : (e.ctrlKey || e.metaKey)
                          const wasSelected = selectedEventIdSet.has(ev.eventId)
                          onSelectEvent(ev.eventId, additive)
                          if (!e.detail) {
                            onOpenEventSubsession?.(ev)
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
                          borderLeftColor: accentColor
                        }}
                        className={`@container/event w-full px-1.5 py-0.5 rounded text-left text-[11px] border-l-2 truncate cursor-pointer flex items-center gap-1 transition-colors ${
                          isSelected
                            ? 'text-white ring-2 ring-[#3370FF]/40 shadow-xs'
                            : isLinked
                              ? 'ring-2 ring-[#245BDB]/75 shadow-xs hover:brightness-95'
                              : isAttached
                                ? 'ring-1 ring-[#15803D]/50 hover:brightness-95'
                                : 'hover:brightness-95'
                        }`}
                      >
                        {renderCompactEventLabel(ev, isSelected, accentColor)}
                      </button>
                    )
                  })}
                  {dayEvents.length > 4 && (
                    <button
                      type="button"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={() => onOpenDay(day)}
                      className="text-[10px] text-[#8F959E] pl-1 hover:underline cursor-pointer"
                    >
                      {t('+{0} 更多', dayEvents.length - 4)}
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
