import { getLocale } from '../../../shared/i18n'
import { customTimeWindow, type TimeRange } from './time-range'

export type CalendarViewMode = 'day' | 'week' | 'month'
export type CalendarPeriod = CalendarViewMode | TimeRange

// A Gantt week can start on any weekday. Calendar's standard week starts on Monday.
export function calendarPeriodForGantt(period: CalendarPeriod, { rangeStart, rangeEnd }: TimeRange): CalendarPeriod {
  return period === 'week' && new Date(rangeStart).getDay() !== 1 ? { rangeStart, rangeEnd } : period
}

export function startOfDay(ms: number): Date {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0)
}

export function endOfDay(ms: number): Date {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999)
}

export function addDays(base: Date, days: number): Date {
  return new Date(base.getFullYear(), base.getMonth(), base.getDate() + days)
}

export function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

function monday(date: Date) {
  return addDays(date, -((date.getDay() + 6) % 7))
}

export type CalendarRange = ReturnType<typeof computeCalendarRange>

export function computeCalendarRange(anchorMs: number, period: CalendarPeriod) {
  const anchor = startOfDay(anchorMs)
  const custom = typeof period !== 'string'
  const first = custom ? startOfDay(period.rangeStart) : anchor
  const last = custom ? startOfDay(period.rangeEnd - 1) : anchor
  const dayCount = 1 + Math.round((+last - +first) / 86_400_000)
  const mode: CalendarViewMode = custom
    ? dayCount === 1 ? 'day' : dayCount <= 7 ? 'week' : 'month'
    : period
  const monthStart = new Date(anchor.getFullYear(), anchor.getMonth(), 1)
  const gridStart = custom ? (mode === 'month' ? monday(first) : first)
    : mode === 'month' ? monday(monthStart) : mode === 'week' ? monday(anchor) : anchor
  const weeks = custom ? Math.ceil((dayCount + (mode === 'month' ? (first.getDay() + 6) % 7 : 0)) / 7) : 6
  const count = mode === 'month' ? weeks * 7 : custom ? dayCount : mode === 'week' ? 7 : 1
  // The ordinary month grid includes neighboring weeks. A custom selection never expands the query.
  const startAt = custom ? period.rangeStart : gridStart.getTime()
  const endAt = custom ? period.rangeEnd : addDays(gridStart, count).getTime()
  const selection = custom ? period : mode === 'month'
    ? { rangeStart: +monthStart, rangeEnd: +new Date(anchor.getFullYear(), anchor.getMonth() + 1, 1) }
    : { rangeStart: startAt, rangeEnd: endAt }
  const title = custom ? customTimeWindow(period).label
    : anchor.toLocaleDateString(getLocale(), { year: 'numeric', month: 'long' })
  return { startAt, endAt, gridStart, count, title, selection, mode, custom }
}

export const MONTH_ROW_HEIGHT = 112

export function monthSlotStart(range: CalendarRange, dayStart: number) {
  const morning = new Date(dayStart).setHours(9, 0, 0, 0)
  return Math.max(dayStart, range.startAt, Math.min(morning, range.endAt - 3600_000))
}

// The rendered grid overscans by a week. Use the actual scroll offset for user actions.
export function scrolledMonthSlot(range: CalendarRange, scrollTop: number) {
  const week = Math.floor(scrollTop / MONTH_ROW_HEIGHT)
  if (range.mode !== 'month' || range.count <= 42 || week < 1) return undefined
  return monthSlotStart(range, +addDays(range.gridStart, week * 7))
}

// Keep a spare week on either side and account for partially visible weeks.
export function calendarWeekWindow(scrollTop: number, height: number) {
  return {
    firstWeek: Math.max(0, Math.floor(scrollTop / MONTH_ROW_HEIGHT) - 1),
    weekCount: Math.ceil(height / MONTH_ROW_HEIGHT) + 3
  }
}

export function calendarDays(range: CalendarRange, viewport?: ReturnType<typeof calendarWeekWindow>) {
  const start = (viewport?.firstWeek ?? 0) * 7
  const length = Math.min((viewport?.weekCount ?? 6) * 7, range.count - start)
  return Array.from({ length }, (_, i) => addDays(range.gridStart, start + i))
}
