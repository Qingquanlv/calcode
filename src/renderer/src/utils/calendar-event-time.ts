import { localGridTime } from './calendar-shortcuts'
import { parseDateTimeLocal, toDateTimeLocalValue, toDateValue } from './local-datetime'

export interface EventTimeFields {
  allDay: boolean
  start: string
  end: string
  timed?: { start: string; end: string }
}

export function parseDateOnlyStart(value: string): number | null {
  const parts = value.split('-').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null
  return new Date(parts[0], parts[1] - 1, parts[2], 0, 0, 0, 0).getTime()
}

export function parseDateOnlyEnd(value: string): number | null {
  const parts = value.split('-').map(Number)
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return null
  return new Date(parts[0], parts[1] - 1, parts[2], 23, 59, 59, 999).getTime()
}

export function toggleEventAllDay({ allDay, start, end, timed }: EventTimeFields): EventTimeFields {
  if (!allDay) {
    const from = parseDateTimeLocal(start)
    const to = parseDateTimeLocal(end)
    const day = from ?? Date.now()
    return {
      allDay: true,
      start: toDateValue(day),
      end: toDateValue(to ?? day),
      timed: from !== null && to !== null ? { start, end } : undefined
    }
  }

  if (timed && timed.start.startsWith(`${start}T`) && timed.end.startsWith(`${end}T`)) {
    return { allDay: false, ...timed }
  }
  const start9 = localGridTime(parseDateOnlyStart(start) ?? Date.now(), 9 * 60)
  return {
    allDay: false,
    start: toDateTimeLocalValue(start9),
    end: toDateTimeLocalValue(start9 + 3600_000)
  }
}
