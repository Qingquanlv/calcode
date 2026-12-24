import { overlapsRange } from '../../../shared/calendar-events'
import { localMidnight } from '../../../shared/day-range'
import type { AgentLauncherTool, CalendarEventItem, GanttRow } from '../../../shared/types'
import { calendarDays, computeCalendarRange } from './calendar-range'
import type { TimeRange } from './time-range'

export type AgendaItem = Pick<CalendarEventItem,
  'eventId' | 'startAt' | 'endAt' | 'title' | 'projectName' | 'calendarName' | 'calendarColor' | 'allDay'
> & { agentTool?: AgentLauncherTool | null }

// Keep the current zoom when the clicked portion of a plan is already on the ruler.
export function planFocus(day: number, plan: AgendaItem, range: TimeRange) {
  const start = Math.max(day, range.rangeStart)
  const end = Math.min(localMidnight(day, 1), range.rangeEnd)
  const visible = start < end && overlapsRange(plan, start, end)
  const time = Math.max(visible ? start : day, plan.startAt)
  return { visible, time }
}

type PlanRow = Pick<GanttRow, 'rowId' | 'plannedBlocks'>

/** A missing plan can need a fresh snapshot. A filtered plan must stay hidden. */
export function locatePlanRows(plan: AgendaItem, visible: readonly PlanRow[], all: readonly PlanRow[]) {
  const matches = (row: PlanRow) => row.plannedBlocks.some(block =>
    block.eventId === plan.eventId && block.startAt === plan.startAt && block.endAt === plan.endAt
  )
  const ids = new Set(visible.filter(matches).map(row => row.rowId))
  if (ids.size) return { kind: 'visible', ids } as const
  return { kind: all.some(matches) ? 'filtered' : 'missing' } as const
}

export function miniMonthDays(monthMs: number): Date[] {
  const month = computeCalendarRange(monthMs, 'month')
  const days = calendarDays(month)
  const extraWeek = days.findIndex(day => day.getDay() === 1 && +day >= month.selection.rangeEnd)
  return extraWeek < 0 ? days : days.slice(0, extraWeek)
}

export function shiftMonthClamped(dayMs: number, by: -1 | 1): number {
  const day = new Date(dayMs)
  const last = new Date(day.getFullYear(), day.getMonth() + by + 1, 0)
  if (last.getFullYear() < 1000 || last.getFullYear() > 9999) return localMidnight(dayMs)
  return +new Date(last.getFullYear(), last.getMonth(), Math.min(day.getDate(), last.getDate()))
}

export function daySelection(a: number, b: number): TimeRange {
  return { rangeStart: localMidnight(Math.min(a, b)), rangeEnd: localMidnight(Math.max(a, b), 1) }
}

/** Index only the visible weeks, including events that began before the grid. */
export function indexCalendarDays(events: readonly AgendaItem[], days: readonly Date[]) {
  const index = new Map<number, AgendaItem[]>()
  if (!days.length) return index
  const start = localMidnight(+days[0])
  const end = localMidnight(+days[days.length - 1], 1)
  for (const event of events) {
    if (!overlapsRange(event, start, end)) continue
    let day = localMidnight(Math.max(start, event.startAt))
    // A point event at midnight belongs to its starting day. Other ends are exclusive.
    do {
      const entries = index.get(day)
      if (entries) entries.push(event)
      else index.set(day, [event])
      day = localMidnight(day, 1)
    } while (day < end && day < event.endAt)
  }
  for (const entries of index.values()) {
    entries.sort((a, b) => Number(b.allDay) - Number(a.allDay) || a.startAt - b.startAt)
  }
  return index
}
