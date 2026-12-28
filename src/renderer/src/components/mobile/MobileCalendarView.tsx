import { MobilePeriodBar } from './MobilePeriodBar'
import { useEffect, useEffectEvent, useMemo, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react'
import { Calendar as CalendarIcon, Plus } from 'lucide-react'
import { getLocale, t } from '../../../../shared/i18n'
import type { CalendarEventAutomation, CalendarEventItem, GanttRow } from '../../../../shared/types'

export type MobileCalendarMode = 'agenda' | 'day' | 'week' | 'month'

export interface MobileCalendarViewProps {
  events: CalendarEventItem[]
  automations: CalendarEventAutomation[]
  rows: GanttRow[]
  nowMs: number
  isReadOnly: boolean
  jumpDateMs?: number | null
  onDayChange?: (day:number)=>void
  onSelectEvent: (event: CalendarEventItem, row: GanttRow | null, automation: CalendarEventAutomation | null) => void
  onCreateAtSlot: (startAt: number) => void
  onRescheduleEvent: (event: CalendarEventItem, startAt: number, endAt: number) => Promise<void>
  onRangeChange?: (startAt: number, endAt: number) => void
}

const HOUR_HEIGHT = 60
const MIN_EVENT_HEIGHT = 26
const DAY_MS = 86_400_000
const PALETTE = ['#245BDB', '#0D9488', '#D97706', '#7C3AED', '#DB2777', '#2563EB', '#059669']

function startOfDay(ms: number): number {
  const d = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

function addDays(ms: number, days: number): number {
  const d = new Date(ms)
  d.setDate(d.getDate() + days)
  return d.getTime()
}

function isSameDayMs(a: number, b: number): boolean {
  const da = new Date(a)
  const db = new Date(b)
  return (
    da.getFullYear() === db.getFullYear() &&
    da.getMonth() === db.getMonth() &&
    da.getDate() === db.getDate()
  )
}

function isMultiDayEvent(ev: CalendarEventItem): boolean {
  if (ev.allDay) return true
  return !isSameDayMs(ev.startAt, Math.max(ev.startAt, ev.endAt - 1))
}

function colorForEvent(ev: CalendarEventItem): string {
  if (ev.calendarColor) return ev.calendarColor
  const key = ev.projectName || ev.calendarName || ev.title
  let hash = 0
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0
  return PALETTE[Math.abs(hash) % PALETTE.length]
}

function formatTimeHM(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function TimedEventLabel({ event, height, compact = false, showTime = true }: {
  event: CalendarEventItem
  height: number
  compact?: boolean
  showTime?: boolean
}) {
  return (
    <>
      {/* Keep the grid and current-time line behind an opaque card, including in dark mode. */}
      <span aria-hidden className="absolute inset-0 opacity-[0.13] pointer-events-none" style={{ backgroundColor: colorForEvent(event) }} />
      <span className="sticky top-[3px] w-full shrink-0">
        <span className={`w-full font-semibold [overflow-wrap:anywhere] ${compact ? 'text-mobile-meta leading-[17px]' : 'text-sm leading-[18px]'} ${height < 44 ? 'block truncate' : 'line-clamp-2'}`}>
          {event.title}
        </span>
        {showTime && height >= (compact ? 56 : 58) && (
          // Fit whole time fields on one line. On narrow cards the end time wraps out of view.
          <span className="flex flex-wrap h-4 overflow-hidden text-xs leading-4 tabular-nums whitespace-nowrap text-[var(--m-text-secondary)]">
            <span>{formatTimeHM(event.startAt)}</span>
            <span>–{formatTimeHM(event.endAt)}</span>
            {!compact && event.projectName && <span className="truncate pl-1">{event.projectName}</span>}
          </span>
        )}
      </span>
    </>
  )
}

function formatDayHeader(ms: number): string {
  const d = new Date(ms)
  return d.toLocaleDateString(getLocale(), { month: 'short', day: 'numeric', weekday: 'short' })
}

function toDateInputValue(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function getMonthGridStart(anchorMs: number): number {
  const d = new Date(anchorMs)
  const firstOfMonth = new Date(d.getFullYear(), d.getMonth(), 1)
  const startOffset = (firstOfMonth.getDay() + 6) % 7
  return addDays(firstOfMonth.getTime(), -startOffset)
}

// Keep the six-week fetch buffer, but don't render a row entirely in the next month.
export function monthGridDates(anchorMs: number): number[] {
  const date = new Date(anchorMs)
  const start = getMonthGridStart(anchorMs)
  const nextMonth = new Date(date.getFullYear(), date.getMonth() + 1, 1).getTime()
  const days: number[] = []
  for (let monday = start; monday < nextMonth; monday = addDays(monday, 7)) {
    for (let offset = 0; offset < 7; offset++) days.push(addDays(monday, offset))
  }
  return days
}

/**
 * Compute the padded calendar fetch window `[startAt, endAt)` for the active mobile view mode.
 */
export function computeCalendarFetchRange(
  anchorMs: number,
  mode: MobileCalendarMode,
  weekSpan: 3 | 7 = 7
): { startAt: number; endAt: number } {
  const dayStart = startOfDay(anchorMs)
  if (mode === 'agenda') {
    return {
      startAt: dayStart,
      endAt: addDays(dayStart, 14)
    }
  }
  if (mode === 'day') {
    return {
      startAt: addDays(dayStart, -3),
      endAt: addDays(dayStart, 4)
    }
  }
  if (mode === 'week') {
    return {
      startAt: addDays(dayStart, -7),
      endAt: addDays(dayStart, weekSpan + 7)
    }
  }
  const gridStart = getMonthGridStart(dayStart)
  return {
    startAt: gridStart,
    endAt: addDays(gridStart, 42)
  }
}

export interface PositionedEvent {
  event: CalendarEventItem
  topPx: number
  heightPx: number
  col: number
  colCount: number
}

/** Keep the current time in view and include the day's first and last events when they fit. */
export function calendarScrollTop(
  viewportHeight: number,
  nowMinutes: number | null,
  boxes: Pick<PositionedEvent, 'topPx' | 'heightPx'>[]
): number {
  const margin = HOUR_HEIGHT / 4
  const now = nowMinutes === null ? null : (nowMinutes / 60) * HOUR_HEIGHT
  const first = boxes.reduce((min, box) => Math.min(min, box.topPx), Infinity)
  const last = boxes.reduce((max, box) => Math.max(max, box.topPx + box.heightPx), 0)
  let top = now === null ? first - margin : now - viewportHeight * 0.45
  if (!boxes.length) top = Math.max(7.5 * HOUR_HEIGHT, now === null ? 0 : top)
  if (boxes.length) {
    const earliest = Math.min(first, now ?? first) - margin
    const latest = Math.max(last, now ?? last) + margin
    if (latest - earliest <= viewportHeight) {
      top = Math.max(latest - viewportHeight, Math.min(top, earliest))
    }
  }
  return Math.max(0, Math.min(top, 24 * HOUR_HEIGHT - viewportHeight))
}

/**
 * Lay out timed events within a single day into parallel columns when intervals overlap.
 */
export function layoutParallelDayEvents(dayStart: number, timedEvents: CalendarEventItem[]): PositionedEvent[] {
  const dayEnd = dayStart + DAY_MS
  const clamped = timedEvents
    .map((event) => {
      const s = Math.max(dayStart, event.startAt)
      // Allocate lanes by rendered height so consecutive short cards cannot obscure each other.
      const minDuration = ((MIN_EVENT_HEIGHT + 2) / HOUR_HEIGHT) * 3600_000
      const e = Math.min(dayEnd, Math.max(s + minDuration, event.endAt))
      return { event, start: s, end: e }
    })
    .sort((a, b) => a.start - b.start || b.end - a.end)

  const clusters: Array<typeof clamped> = []
  for (const item of clamped) {
    const last = clusters[clusters.length - 1]
    if (!last || item.start >= Math.max(...last.map((x) => x.end))) {
      clusters.push([item])
    } else {
      last.push(item)
    }
  }

  const output: PositionedEvent[] = []
  for (const cluster of clusters) {
    const colEnds: number[] = []
    const assigned: Array<{ item: (typeof clamped)[number]; col: number }> = []
    for (const item of cluster) {
      let col = colEnds.findIndex((end) => end <= item.start)
      if (col < 0) {
        col = colEnds.length
        colEnds.push(item.end)
      } else {
        colEnds[col] = item.end
      }
      assigned.push({ item, col })
    }
    const colCount = Math.max(1, colEnds.length)
    for (const { item, col } of assigned) {
      const startMin = (item.start - dayStart) / 60_000
      const durMin = (item.end - item.start) / 60_000
      output.push({
        event: item.event,
        topPx: (startMin / 60) * HOUR_HEIGHT,
        heightPx: Math.max(MIN_EVENT_HEIGHT, (durMin / 60) * HOUR_HEIGHT - 2),
        col,
        colCount
      })
    }
  }
  return output
}

export function MobileCalendarView({
  events,
  automations,
  rows,
  nowMs,
  isReadOnly,
  jumpDateMs, onDayChange,
  onSelectEvent,
  onCreateAtSlot,
  onRescheduleEvent,
  onRangeChange
}: MobileCalendarViewProps) {
  const [mode, setMode] = useState<MobileCalendarMode>('day')
  const [localAnchor,setLocalAnchor] = useState(()=> startOfDay(jumpDateMs??nowMs))
  const anchorMs=onDayChange && jumpDateMs!=null ? startOfDay(jumpDateMs) : localAnchor
  const setAnchorMs=(next:number|((prev:number)=>number))=>{
    const ms=typeof next==='function'?next(anchorMs):next
    if(onDayChange)onDayChange(ms)
    else setLocalAnchor(ms)
  }
  const [weekSpan, setWeekSpan] = useState<3 | 7>(3)
  const lastReportedRangeRef = useRef<{ startAt: number; endAt: number } | null>(null)
  const dayTimelineScrollRef = useRef<HTMLDivElement>(null)
  const weekTimelineScrollRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!onDayChange && jumpDateMs!=null && Number.isFinite(jumpDateMs)) {
      setLocalAnchor(startOfDay(jumpDateMs))
      setMode('day')
    }
  }, [jumpDateMs,onDayChange])

  useEffect(() => {
    if (!onRangeChange) return
    const range = computeCalendarFetchRange(anchorMs, mode, weekSpan)
    const prev = lastReportedRangeRef.current
    if (prev && prev.startAt === range.startAt && prev.endAt === range.endAt) {
      return
    }
    lastReportedRangeRef.current = range
    onRangeChange(range.startAt, range.endAt)
  }, [anchorMs, mode, weekSpan, onRangeChange])

  // Long-press drag reschedule state (supports both Day view and 3-Day/Week cross-day drag)
  const [dragState, setDragState] = useState<{
    event: CalendarEventItem
    originX: number
    originY: number
    colWidthPx: number
    deltaMinutes: number
    deltaDays: number
  } | null>(null)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const touchStartRef = useRef<{ x: number; y: number } | null>(null)
  const swipeStartRef = useRef<{ x: number; y: number } | null>(null)
  const weekGridRef = useRef<HTMLDivElement>(null)
  const [gridWidth, setGridWidth] = useState(0)
  useEffect(() => {
    const grid = weekGridRef.current
    if (!grid) return
    const observer = new ResizeObserver(() => setGridWidth(grid.clientWidth))
    observer.observe(grid)
    return () => observer.disconnect()
  }, [mode])

  const autoByEventId = useMemo(() => new Map(automations.map((a) => [a.eventId, a])), [automations])
  const rowByEventId = useMemo(() => {
    const map = new Map<string, GanttRow>()
    for (const r of rows) {
      for (const b of r.plannedBlocks) {
        if (!map.has(b.eventId)) map.set(b.eventId, r)
      }
    }
    return map
  }, [rows])

  const openEvent = (ev: CalendarEventItem) => {
    onSelectEvent(ev, rowByEventId.get(ev.eventId) ?? null, autoByEventId.get(ev.eventId) ?? null)
  }

  const shiftPeriod = (dir: -1 | 1) => {
    if (mode === 'day' || mode === 'agenda') {
      setAnchorMs((prev) => addDays(prev, dir))
    } else if (mode === 'week') {
      setAnchorMs((prev) => addDays(prev, dir * weekSpan))
    } else {
      const d = new Date(anchorMs)
      d.setMonth(d.getMonth() + dir, 1)
      setAnchorMs(startOfDay(d.getTime()))
    }
  }

  // 7-day strip centered around anchor for Day mode
  const dayStrip = useMemo(() => {
    const d = new Date(anchorMs)
    const offsetToMon = (d.getDay() + 6) % 7
    const monday = addDays(anchorMs, -offsetToMon)
    return Array.from({ length: 7 }, (_, i) => addDays(monday, i))
  }, [anchorMs])

  const weekDays = useMemo(() => {
    if (weekSpan === 3) {
      return [anchorMs, addDays(anchorMs, 1), addDays(anchorMs, 2)]
    }
    return dayStrip
  }, [anchorMs, weekSpan, dayStrip])

  // Events for a specific day
  const eventsOnDay = (dayStart: number) => {
    const dayEnd = dayStart + DAY_MS
    return events.filter((ev) => ev.startAt < dayEnd && ev.endAt > dayStart)
  }

  // Agenda grouped by upcoming 14 days from anchor
  const agendaGroups = useMemo(() => {
    const rangeStart = anchorMs
    const rangeEnd = addDays(anchorMs, 14)
    const relevant = events
      .filter((ev) => ev.endAt > rangeStart && ev.startAt < rangeEnd)
      .sort((a, b) => a.startAt - b.startAt)
    const groups = new Map<number, CalendarEventItem[]>()
    for (const ev of relevant) {
      const dayKey = startOfDay(Math.max(ev.startAt, rangeStart))
      const list = groups.get(dayKey) ?? []
      list.push(ev)
      groups.set(dayKey, list)
    }
    return Array.from(groups.entries()).sort((a, b) => a[0] - b[0])
  }, [events, anchorMs])

  const monthCells = useMemo(() => {
    const d = new Date(anchorMs)
    return monthGridDates(anchorMs).map((cellMs) => {
      const cellDate = new Date(cellMs)
      return {
        ms: cellMs,
        dayNum: cellDate.getDate(),
        inMonth: cellDate.getMonth() === d.getMonth(),
        events: eventsOnDay(cellMs)
      }
    })
  }, [anchorMs, events])

  const nowMinutes = useMemo(() => {
    const d = new Date(nowMs)
    return d.getHours() * 60 + d.getMinutes()
  }, [nowMs])
  const timelineDays = useMemo(() => {
    const days = mode === 'week' ? weekDays : [anchorMs]
    return days.map(ms => {
      const timed = eventsOnDay(ms).filter(ev => !isMultiDayEvent(ev))
      return { ms, positioned: layoutParallelDayEvents(ms, timed) }
    })
  }, [mode, anchorMs, weekDays, events])

  const focusTimeline = () => {
    const el = mode === 'day' ? dayTimelineScrollRef.current : weekTimelineScrollRef.current
    if (!el) return
    const includesToday = timelineDays.some(day => isSameDayMs(day.ms, nowMs))
    el.scrollTop = calendarScrollTop(el.clientHeight, includesToday ? nowMinutes : null, timelineDays.flatMap(day => day.positioned))
  }
  // Refreshes and the clock tick must not interrupt manual scrolling.
  const focusOnNavigation = useEffectEvent(focusTimeline)
  useEffect(() => { focusOnNavigation() }, [mode, anchorMs, weekSpan])

  const goToday = () => {
    if (isSameDayMs(anchorMs, nowMs)) focusTimeline()
    else setAnchorMs(startOfDay(nowMs))
  }

  // Native non-passive touchmove guard while dragging to prevent WebView scroll interference
  useEffect(() => {
    if (!dragState) return
    const blockScroll = (ev: TouchEvent) => {
      ev.preventDefault()
    }
    const dayEl = dayTimelineScrollRef.current
    const weekEl = weekTimelineScrollRef.current
    dayEl?.addEventListener('touchmove', blockScroll, { passive: false })
    weekEl?.addEventListener('touchmove', blockScroll, { passive: false })
    return () => {
      dayEl?.removeEventListener('touchmove', blockScroll)
      weekEl?.removeEventListener('touchmove', blockScroll)
    }
  }, [dragState !== null])

  // Long-press touch handlers for Day & 3-Day/Week rescheduling
  const cancelLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }

  const handleEventTouchStart = (ev: CalendarEventItem, e: ReactTouchEvent, allowCrossDay = false) => {
    if (isReadOnly || ev.isReadOnly || ev.allDay) return
    const touch = e.touches[0]
    if (!touch) return
    touchStartRef.current = { x: touch.clientX, y: touch.clientY }
    const colWidthPx =
      allowCrossDay && weekGridRef.current
        ? Math.max(40, weekGridRef.current.clientWidth / Math.max(1, weekDays.length))
        : 0
    cancelLongPress()
    longPressTimerRef.current = setTimeout(() => {
      try {
        navigator.vibrate?.(12)
      } catch {
        // Ignore haptic failure
      }
      setDragState({
        event: ev,
        originX: touch.clientX,
        originY: touch.clientY,
        colWidthPx,
        deltaMinutes: 0,
        deltaDays: 0
      })
    }, 300)
  }

  const handleEventTouchMove = (e: ReactTouchEvent) => {
    const touch = e.touches[0]
    if (!touch) return
    if (!dragState) {
      // Cancel long-press if user is scrolling normally
      if (touchStartRef.current) {
        const dx = Math.abs(touch.clientX - touchStartRef.current.x)
        const dy = Math.abs(touch.clientY - touchStartRef.current.y)
        if (dx > 8 || dy > 8) cancelLongPress()
      }
      return
    }
    const deltaY = touch.clientY - dragState.originY
    const rawMin = (deltaY / HOUR_HEIGHT) * 60
    const snappedMin = Math.round(rawMin / 15) * 15
    const deltaDays =
      dragState.colWidthPx > 0 ? Math.round((touch.clientX - dragState.originX) / dragState.colWidthPx) : 0
    setDragState((prev) => (prev ? { ...prev, deltaMinutes: snappedMin, deltaDays } : null))
  }

  const handleEventTouchEnd = async () => {
    cancelLongPress()
    touchStartRef.current = null
    if (!dragState) return
    const { event, deltaMinutes, deltaDays } = dragState
    setDragState(null)
    if (deltaMinutes !== 0 || deltaDays !== 0) {
      const deltaMs = deltaDays * DAY_MS + deltaMinutes * 60_000
      await onRescheduleEvent(event, event.startAt + deltaMs, event.endAt + deltaMs)
    }
  }

  const handleTimelineSwipeStart = (e: ReactTouchEvent) => {
    if (dragState) return
    const t0 = e.touches[0]
    if (t0) swipeStartRef.current = { x: t0.clientX, y: t0.clientY }
  }

  const handleTimelineSwipeEnd = (e: ReactTouchEvent) => {
    if (dragState || !swipeStartRef.current) {
      swipeStartRef.current = null
      return
    }
    const t0 = e.changedTouches[0]
    const start = swipeStartRef.current
    swipeStartRef.current = null
    if (!t0) return
    const dx = t0.clientX - start.x
    const dy = t0.clientY - start.y
    if (Math.abs(dx) >= 72 && Math.abs(dx) > Math.abs(dy) * 2) {
      shiftPeriod(dx < 0 ? 1 : -1)
    }
  }

  const dayEvents = eventsOnDay(anchorMs).sort((a, b) => a.startAt - b.startAt)
  const dayAllDay = dayEvents.filter(isMultiDayEvent)

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden" data-mobile-calendar="">
      <MobilePeriodBar kind="calendar" anchorMs={anchorMs} onShift={shiftPeriod} onToday={goToday}
        date={toDateInputValue(anchorMs)}
        onDateChange={date => {
          const parsed = new Date(date + 'T00:00:00').getTime()
          if (Number.isFinite(parsed)) setAnchorMs(startOfDay(parsed))
        }}
        view={mode === 'week' && weekSpan === 3 ? '3day' : mode}
        onViewChange={view => {
          if (view === '3day' || view === 'week') {
            setWeekSpan(view === '3day' ? 3 : 7)
            setMode('week')
          } else {
            setMode(view)
          }
        }}
      />

      {/* MODE 1: AGENDA VIEW */}
      {mode === 'agenda' && (
        <div className="flex-1 min-h-0 mobile-scroll-y px-3 py-1.5 space-y-2">
          {agendaGroups.length === 0 ? (
            <div
              className="py-14 text-center rounded-3xl space-y-2"
              style={{
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-border)'
              }}
            >
              <CalendarIcon className="w-9 h-9 mx-auto opacity-45" />
              <div className="text-mobile-body font-semibold">{t('未来 14 天暂无排期日程')}</div>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => onCreateAtSlot(anchorMs + 9 * 3600_000)}
                  className="min-h-[40px] px-4 rounded-full text-sm font-medium text-white inline-flex items-center gap-1 cursor-pointer touch-manipulation"
                  style={{ backgroundColor: 'var(--m-solid)' }}
                >
                  <Plus className="w-4 h-4" />
                  {t('新建日程任务')}
                </button>
              )}
            </div>
          ) : (
            agendaGroups.map(([dayMs, list]) => {
              const isToday = isSameDayMs(dayMs, nowMs)
              return (
                <section key={dayMs} className="space-y-1.5">
                  <div className="sticky top-0 z-10 py-1 flex items-center justify-between" style={{ backgroundColor: 'var(--m-canvas)' }}>
                    <span
                      className="text-sm font-bold"
                      style={{ color: isToday ? 'var(--m-primary)' : 'var(--m-text-secondary)' }}
                    >
                      {formatDayHeader(dayMs)} {isToday ? `· ${t('今天')}` : ''}
                    </span>
                    <span className="text-xs" style={{ color: 'var(--m-text-muted)' }}>
                      {t('{0} 项', list.length)}
                    </span>
                  </div>
                  {list.map((ev) => {
                    const color = colorForEvent(ev)
                    const multi = isMultiDayEvent(ev)
                    return (
                      <button
                        key={ev.eventId}
                        type="button"
                        onClick={() => openEvent(ev)}
                        className="w-full text-left px-3 py-1.5 rounded-xl flex items-start gap-2.5 cursor-pointer touch-manipulation"
                        style={{
                          backgroundColor: 'var(--m-surface)',
                          border: '1px solid var(--m-border)'
                        }}
                      >
                        <div className="w-1 self-stretch rounded-full shrink-0" style={{ backgroundColor: color }} />
                        <div className="min-w-0 flex-1">
                          <div className="text-base font-semibold truncate">{ev.title}</div>
                          <div className="text-mobile-meta flex items-center gap-2" style={{ color: 'var(--m-text-secondary)' }}>
                            <span className="shrink-0">
                              {ev.allDay
                                ? t('全天')
                                : multi
                                  ? `${t('跨天')} · ${formatTimeHM(ev.startAt)}`
                                  : `${formatTimeHM(ev.startAt)} - ${formatTimeHM(ev.endAt)}`}
                            </span>
                            {ev.projectName && <span className="truncate">· {ev.projectName}</span>}
                          </div>
                        </div>
                      </button>
                    )
                  })}
                </section>
              )
            })
          )}
        </div>
      )}

      {/* MODE 2: DAY VIEW (7-day strip + All-day bar + 24h parallel grid + long-press drag reschedule) */}
      {mode === 'day' && (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          {/* Horizontal 7-day strip */}
          <div
            className="grid grid-cols-7 px-2 py-1 gap-1 shrink-0"
            style={{
              backgroundColor: 'var(--m-surface)',
              borderBottom: '1px solid var(--m-border)'
            }}
          >
            {dayStrip.map((dMs) => {
              const d = new Date(dMs)
              const selected = isSameDayMs(dMs, anchorMs)
              const today = isSameDayMs(dMs, nowMs)
              const hasEvents = eventsOnDay(dMs).length > 0
              return (
                <button
                  key={dMs}
                  type="button"
                  onClick={() => setAnchorMs(dMs)}
                  aria-pressed={selected}
                  className="h-11 rounded-xl flex flex-col items-center justify-center cursor-pointer touch-manipulation"
                  style={
                    selected
                      ? { backgroundColor: 'var(--m-solid)', color: '#FFFFFF' }
                      : { color: today ? 'var(--m-primary)' : 'var(--m-text-primary)' }
                  }
                >
                  <span className="text-xs">
                    {d.toLocaleDateString(getLocale(), { weekday: 'narrow' })}
                  </span>
                  <span className="text-mobile-body font-bold leading-tight">{d.getDate()}</span>
                  <span
                    className="w-1.5 h-1.5 rounded-full"
                    style={{
                      backgroundColor: hasEvents
                        ? selected
                          ? '#FFFFFF'
                          : 'var(--m-primary)'
                        : 'transparent'
                    }}
                  />
                </button>
              )
            })}
          </div>

          {/* All-day / Multi-day Banner */}
          {dayAllDay.length > 0 && (
            <div
              className="px-3 py-1.5 flex items-center gap-1.5 overflow-x-auto mobile-scroll-x shrink-0"
              style={{
                backgroundColor: 'var(--m-surface-elevated)',
                borderBottom: '1px solid var(--m-border)'
              }}
            >
              <span className="text-xs font-medium shrink-0" style={{ color: 'var(--m-text-muted)' }}>
                {t('全天/跨天')}
              </span>
              {dayAllDay.map((ev) => (
                <button
                  key={ev.eventId}
                  type="button"
                  onClick={() => openEvent(ev)}
                  className="mobile-all-day shrink-0 px-2.5 py-1 rounded-lg text-mobile-meta font-medium text-white cursor-pointer touch-manipulation"
                  style={{ backgroundColor: colorForEvent(ev) }}
                >
                  {ev.title}
                </button>
              ))}
            </div>
          )}

          {dragState && (
            <div
              className="px-3 py-1.5 text-mobile-meta font-semibold text-center shrink-0"
              style={{
                backgroundColor: 'var(--m-solid)',
                color: '#FFFFFF'
              }}
            >
              {t(
                '拖动改期：{0} → {1}',
                dragState.event.title,
                formatTimeHM(dragState.event.startAt + dragState.deltaMinutes * 60_000)
              )}
            </div>
          )}

          {/* 24h Vertical Timeline */}
          <div
            ref={dayTimelineScrollRef}
            onTouchStart={handleTimelineSwipeStart}
            onTouchEnd={handleTimelineSwipeEnd}
            className="flex-1 min-h-0 mobile-scroll-y relative"
            style={{ touchAction: dragState ? 'none' : 'pan-y' }}
          >
            <div className="relative" style={{ height: `${24 * HOUR_HEIGHT}px` }}>
              {Array.from({ length: 24 }, (_, hour) => (
                <div
                  key={hour}
                  onClick={() => {
                    if (!isReadOnly) onCreateAtSlot(anchorMs + hour * 3600_000)
                  }}
                  className="absolute left-0 right-0 flex items-start cursor-pointer"
                  style={{
                    top: `${hour * HOUR_HEIGHT}px`,
                    height: `${HOUR_HEIGHT}px`,
                    borderTop: '1px solid var(--m-border)'
                  }}
                >
                  <span
                    className="w-12 pr-2 pt-0.5 text-right text-xs tabular-nums shrink-0 select-none"
                    style={{ color: 'var(--m-text-muted)' }}
                  >
                    {`${String(hour).padStart(2, '0')}:00`}
                  </span>
                  <div className="flex-1 h-full" />
                </div>
              ))}

              {/* Current Time Red Line */}
              {isSameDayMs(anchorMs, nowMs) && (
                <div
                  className="absolute left-12 right-0 -mt-[5px] z-[5] pointer-events-none flex items-center"
                  style={{ top: `${(nowMinutes / 60) * HOUR_HEIGHT}px` }}
                >
                  <div className="w-2.5 h-2.5 -ml-1.5 rounded-full bg-[#EF4444]" />
                  <div className="flex-1 h-[2px] bg-[#EF4444]" />
                </div>
              )}

              {/* Parallel Positioned Events */}
              <div className="absolute top-0 bottom-0 left-12 right-2">
                {timelineDays[0].positioned.map(({ event, topPx, heightPx, col, colCount }) => {
                  const isDragging = dragState?.event.eventId === event.eventId
                  const dragOffsetPx = isDragging
                    ? (dragState.deltaMinutes / 60) * HOUR_HEIGHT
                    : 0
                  const color = colorForEvent(event)
                  const widthPct = 100 / colCount
                  const leftPct = col * widthPct

                  return (
                    <button
                      key={event.eventId}
                      type="button"
                      aria-label={`${event.title} ${formatTimeHM(event.startAt)}–${formatTimeHM(event.endAt)}`}
                      onClick={() => {
                        if (!dragState) openEvent(event)
                      }}
                      onTouchStart={(e) => handleEventTouchStart(event, e)}
                      onTouchMove={handleEventTouchMove}
                      onTouchEnd={() => void handleEventTouchEnd()}
                      onTouchCancel={() => {
                        cancelLongPress()
                        setDragState(null)
                      }}
                      className="absolute rounded-xl px-1.5 py-[3px] text-left flex flex-col justify-start overflow-clip cursor-pointer select-none shadow-xs"
                      style={{
                        top: `${topPx + dragOffsetPx}px`,
                        height: `${heightPx}px`,
                        left: `calc(${leftPct}% + 2px)`,
                        width: `calc(${widthPct}% - 4px)`,
                        backgroundColor: 'var(--m-surface)',
                        borderLeft: `3px solid ${color}`,
                        color: 'var(--m-text-primary)',
                        zIndex: isDragging ? 30 : 10,
                        opacity: isDragging ? 0.92 : 1,
                        transform: isDragging ? 'scale(1.02)' : undefined
                      }}
                    >
                      <TimedEventLabel event={event} height={heightPx} />
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODE 3: WEEK / 3-DAY VIEW */}
      {mode === 'week' && (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          {/* Day Column Headers (Feishu-style GMT offset + clean weekday/date columns) */}
          <div
            className="flex items-center shrink-0 pr-1 py-0.5"
            style={{
              backgroundColor: 'var(--m-surface)',
              borderBottom: '1px solid var(--m-border)'
            }}
          >
            <div
              className="w-12 shrink-0 text-center text-xs font-medium select-none"
              style={{ color: 'var(--m-text-muted)' }}
            >
              {(() => {
                const offsetH = -Math.round(new Date().getTimezoneOffset() / 60)
                return `GMT${offsetH >= 0 ? '+' : ''}${offsetH}`
              })()}
            </div>
            {timelineDays.map(({ ms: dMs, positioned }) => {
              const d = new Date(dMs)
              const today = isSameDayMs(dMs, nowMs)
              return (
                <button
                  key={dMs}
                  type="button"
                  onClick={() => {
                    setAnchorMs(dMs)
                    setMode('day')
                  }}
                  className="flex-1 min-w-0 h-11 text-center rounded-xl cursor-pointer touch-manipulation"
                >
                  <div
                    className="text-xs font-medium"
                    style={{ color: today ? 'var(--m-primary)' : 'var(--m-text-secondary)' }}
                  >
                    {d.toLocaleDateString(getLocale(), { weekday: 'short' })}
                  </div>
                  <div
                    className="flex items-center justify-center gap-0.5 text-[18px] font-bold leading-tight tabular-nums"
                    style={{ color: today ? 'var(--m-primary)' : 'var(--m-text-primary)' }}
                  >
                    {d.getDate()}
                    {positioned.length > 0 && (
                      <span className="rounded-md px-1 text-xs font-semibold text-[var(--m-on-primary-container)] bg-[var(--m-primary-container)]">
                        {weekSpan === 3 ? t('{0} 项', positioned.length) : positioned.length}
                      </span>
                    )}
                  </div>
                </button>
              )
            })}
          </div>

          {/* Week All-Day / Multi-Day Strip */}
          {(() => {
            const seen = new Set<string>()
            const weekAllDay: CalendarEventItem[] = []
            for (const dMs of weekDays) {
              for (const ev of eventsOnDay(dMs)) {
                if (isMultiDayEvent(ev) && !seen.has(ev.eventId)) {
                  seen.add(ev.eventId)
                  weekAllDay.push(ev)
                }
              }
            }
            if (weekAllDay.length === 0) return null
            return (
              <div
                className="px-3 py-1.5 flex items-center gap-1.5 overflow-x-auto mobile-scroll-x shrink-0"
                style={{
                  backgroundColor: 'var(--m-surface-elevated)',
                  borderBottom: '1px solid var(--m-border)'
                }}
              >
                <span className="text-xs font-medium shrink-0" style={{ color: 'var(--m-text-muted)' }}>
                  {t('全天/跨天')}
                </span>
                {weekAllDay.map((ev) => (
                  <button
                    key={ev.eventId}
                    type="button"
                    onClick={() => openEvent(ev)}
                    className="mobile-all-day shrink-0 px-2.5 py-1 rounded-lg text-mobile-meta font-medium text-white cursor-pointer touch-manipulation"
                    style={{ backgroundColor: colorForEvent(ev) }}
                  >
                    {ev.title}
                  </button>
                ))}
              </div>
            )
          })()}

          {dragState && (
            <div
              className="px-3 py-1.5 text-mobile-meta font-semibold text-center shrink-0"
              style={{
                backgroundColor: 'var(--m-solid)',
                color: '#FFFFFF'
              }}
            >
              {(() => {
                const nextMs = dragState.event.startAt + dragState.deltaDays * DAY_MS + dragState.deltaMinutes * 60_000
                const d = new Date(nextMs)
                return t(
                  '拖动改期：{0} → {1}',
                  dragState.event.title,
                  `${d.getMonth() + 1}/${d.getDate()} ${formatTimeHM(nextMs)}`
                )
              })()}
            </div>
          )}

          <div
            ref={weekTimelineScrollRef}
            onTouchStart={handleTimelineSwipeStart}
            onTouchEnd={handleTimelineSwipeEnd}
            className="flex-1 min-h-0 mobile-scroll-y relative"
            style={{ touchAction: dragState ? 'none' : 'pan-y' }}
          >
            <div className="relative flex" style={{ height: `${24 * HOUR_HEIGHT}px` }}>
              {/* Hour Labels */}
              <div className="w-12 shrink-0 relative">
                {Array.from({ length: 24 }, (_, hour) => (
                  <div
                    key={hour}
                    className="absolute right-2 text-xs tabular-nums select-none"
                    style={{ top: `${hour * HOUR_HEIGHT - 6}px`, color: 'var(--m-text-muted)' }}
                  >
                    {hour > 0 ? `${String(hour).padStart(2, '0')}:00` : ''}
                  </div>
                ))}
              </div>

              {/* Columns */}
              <div
                ref={weekGridRef}
                className="flex-1 grid relative"
                style={{ gridTemplateColumns: `repeat(${weekDays.length}, minmax(0, 1fr))` }}
              >
                {timelineDays.map(({ ms: dMs, positioned }) => {
                  const today = isSameDayMs(dMs, nowMs)
                  return (
                    <div
                      key={dMs}
                      className="relative"
                      style={{ borderLeft: '1px solid var(--m-border)' }}
                    >
                      {Array.from({ length: 24 }, (_, hour) => (
                        <div
                          key={hour}
                          onClick={() => {
                            if (!isReadOnly) onCreateAtSlot(dMs + hour * 3600_000)
                          }}
                          className="w-full cursor-pointer"
                          style={{
                            height: `${HOUR_HEIGHT}px`,
                            borderTop: '1px solid var(--m-border)'
                          }}
                        />
                      ))}
                      {today && (
                        <div
                          className="absolute left-0 right-0 -mt-[5px] z-[5] pointer-events-none flex items-center"
                          style={{ top: `${(nowMinutes / 60) * HOUR_HEIGHT}px` }}
                        >
                          <div className="w-2.5 h-2.5 -ml-1.5 rounded-full bg-[#EF4444]" />
                          <div className="flex-1 h-[2px] bg-[#EF4444]" />
                        </div>
                      )}
                      {positioned.map(({ event, topPx, heightPx, col, colCount }) => {
                        const isDragging = dragState?.event.eventId === event.eventId
                        const dragOffsetY = isDragging ? (dragState.deltaMinutes / 60) * HOUR_HEIGHT : 0
                        const dragOffsetX = isDragging ? dragState.deltaDays * dragState.colWidthPx : 0
                        const color = colorForEvent(event)
                        const widthPct = 100 / colCount
                        const laneWidth = gridWidth / weekSpan / colCount
                        const narrow = laneWidth < 44
                        return (
                          <button
                            key={event.eventId}
                            type="button"
                            aria-label={`${event.title} ${formatTimeHM(event.startAt)}–${formatTimeHM(event.endAt)}`}
                            onClick={() => {
                              if (!dragState) openEvent(event)
                            }}
                            onTouchStart={(e) => handleEventTouchStart(event, e, true)}
                            onTouchMove={handleEventTouchMove}
                            onTouchEnd={() => void handleEventTouchEnd()}
                            onTouchCancel={() => {
                              cancelLongPress()
                              setDragState(null)
                            }}
                            className={`absolute py-[3px] text-left flex flex-col overflow-clip cursor-pointer select-none ${
                              narrow ? 'rounded items-center' : 'rounded-lg px-1 shadow-2xs'
                            }`}
                            style={{
                              top: `${topPx + 1}px`,
                              height: `${Math.max(24, heightPx - 2)}px`,
                              left: `calc(${col * widthPct}% + 1.5px)`,
                              width: `calc(${widthPct}% - 3px)`,
                              backgroundColor: 'var(--m-surface)',
                              borderLeft: `3px solid ${color}`,
                              color: 'var(--m-text-primary)',
                              zIndex: isDragging ? 30 : 10,
                              opacity: isDragging ? 0.92 : 1,
                              transform: isDragging
                                ? `translate(${dragOffsetX}px, ${dragOffsetY}px) scale(1.03)`
                                : undefined
                            }}
                          >
                            {narrow ? (
                              <>
                                <span className="absolute inset-0 opacity-20" style={{ backgroundColor: color }} />
                                {laneWidth >= 23 && heightPx >= 48 && (
                                  <span className="sticky top-1 text-xs font-semibold tabular-nums [writing-mode:vertical-rl]">
                                    {formatTimeHM(event.startAt)}
                                  </span>
                                )}
                              </>
                            ) : (
                              <TimedEventLabel event={event} height={heightPx - 2} compact showTime={laneWidth >= 58} />
                            )}
                          </button>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODE 4: MONTH SPLIT VIEW (Top 7-col grid with density dots + Bottom Selected Day Agenda) */}
      {mode === 'month' && (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
          <div
            className="px-2 py-1 shrink-0"
            style={{
              backgroundColor: 'var(--m-surface)',
              borderBottom: '1px solid var(--m-border)'
            }}
          >
            <div className="grid grid-cols-7 text-center text-xs pb-1" style={{ color: 'var(--m-text-muted)' }}>
              {[t('一'), t('二'), t('三'), t('四'), t('五'), t('六'), t('日')].map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
            <div className="grid grid-cols-7 gap-y-0.5">
              {monthCells.map((cell) => {
                const selected = isSameDayMs(cell.ms, anchorMs)
                const today = isSameDayMs(cell.ms, nowMs)
                return (
                  <button
                    key={cell.ms}
                    type="button"
                    onClick={() => setAnchorMs(cell.ms)}
                    className="h-10 rounded-xl flex flex-col items-center justify-center gap-0.5 cursor-pointer touch-manipulation"
                    style={{
                      backgroundColor: selected
                        ? 'var(--m-solid)'
                        : today
                          ? 'var(--m-primary-container)'
                          : 'transparent',
                      color: selected
                        ? '#FFFFFF'
                        : cell.inMonth
                          ? 'var(--m-text-primary)'
                          : 'var(--m-text-muted)'
                    }}
                  >
                    <span className="text-sm font-semibold leading-none">{cell.dayNum}</span>
                    <div className="flex items-center gap-0.5 h-1.5">
                      {cell.events.slice(0, 3).map((ev) => (
                        <span
                          key={ev.eventId}
                          className="w-1.5 h-1.5 rounded-full"
                          style={{
                            backgroundColor: selected ? '#FFFFFF' : colorForEvent(ev)
                          }}
                        />
                      ))}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Selected Day Agenda Drawer below Month Grid */}
          <div className="flex-1 min-h-0 mobile-scroll-y px-3 py-1.5 space-y-1.5">
            <div className="flex items-center justify-between">
              <span className="text-sm font-bold">{formatDayHeader(anchorMs)}</span>
              {!isReadOnly && (
                <button
                  type="button"
                  onClick={() => onCreateAtSlot(anchorMs + 9 * 3600_000)}
                  className="min-h-[34px] px-3 rounded-full text-mobile-meta font-medium inline-flex items-center gap-1 cursor-pointer touch-manipulation"
                  style={{
                    backgroundColor: 'var(--m-primary-container)',
                    color: 'var(--m-on-primary-container)'
                  }}
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>{t('新建')}</span>
                </button>
              )}
            </div>

            {dayEvents.length === 0 ? (
              <div
                className="py-8 text-center rounded-2xl text-sm"
                style={{
                  backgroundColor: 'var(--m-surface)',
                  border: '1px solid var(--m-border)',
                  color: 'var(--m-text-muted)'
                }}
              >
                {t('当日无日程排期')}
              </div>
            ) : (
              dayEvents.map((ev) => {
                const color = colorForEvent(ev)
                return (
                  <button
                    key={ev.eventId}
                    type="button"
                    onClick={() => openEvent(ev)}
                    className="w-full text-left px-3 py-1.5 rounded-xl flex items-center gap-2.5 cursor-pointer touch-manipulation"
                    style={{
                      backgroundColor: 'var(--m-surface)',
                      border: '1px solid var(--m-border)'
                    }}
                  >
                    <div className="w-1 h-8 rounded-full shrink-0" style={{ backgroundColor: color }} />
                    <div className="min-w-0 flex-1">
                      <div className="text-base font-semibold truncate">{ev.title}</div>
                      <div className="text-mobile-meta truncate" style={{ color: 'var(--m-text-secondary)' }}>
                        {ev.allDay ? t('全天') : `${formatTimeHM(ev.startAt)} - ${formatTimeHM(ev.endAt)}`}
                        {ev.projectName ? ` · ${ev.projectName}` : ''}
                      </div>
                    </div>
                  </button>
                )
              })
            )}
          </div>
        </div>
      )}
    </div>
  )
}
