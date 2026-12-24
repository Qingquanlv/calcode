import { describe, expect, it, vi } from 'vitest'
import {
  calendarDays, calendarPeriodForGantt, calendarWeekWindow, computeCalendarRange, MONTH_ROW_HEIGHT, scrolledMonthSlot
} from '../src/renderer/src/utils/calendar-range'
import { computeTimeWindow, ganttViewForSelection } from '../src/renderer/src/utils/gantt-math'
import { draftFor, parseDraft, parseTimeRange, shiftTimeRange } from '../src/renderer/src/utils/time-range'
import { parseDateTimeLocal, toDateTimeLocalValue } from '../src/renderer/src/utils/local-datetime'

describe('calendar time range', () => {
  const anchor = +new Date(2026, 11, 20, 11)

  it.each([
    ['America/Santiago', '2026-09-05', '2026-09-06', '2026-09-07'],
    ['Africa/Cairo', '2026-04-23', '2026-04-24', '2026-04-25'],
    ['Asia/Beirut', '2026-03-28', '2026-03-29', '2026-03-30']
  ])('selects and pages through a day starting at 01:00 in %s', (zone, before, date, after) => {
    vi.stubEnv('TZ', zone)
    try {
      const { selection } = computeCalendarRange(+new Date(date + 'T12:00'), 'day')
      const draft = draftFor(selection)
      expect(draft).toMatchObject({ exact: false, start: date, end: date })
      const direct = parseDraft(draft, selection).range
      expect(direct).toEqual({ rangeStart: +new Date(date + 'T01:00'), rangeEnd: +new Date(after + 'T00:00') })

      const previous = parseTimeRange(before, before)!
      const next = shiftTimeRange(previous, 1)
      expect(next).toEqual(direct)
      expect(shiftTimeRange(next, -1)).toEqual(previous)
      expect(parseTimeRange(date + 'T00:00', after + 'T00:00')).toBeNull()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each(['day', 'week', 'month'] as const)('opens the selected calendar %s on the Gantt chart', mode => {
    const calendar = computeCalendarRange(anchor, mode)
    const view = ganttViewForSelection(calendar.selection, mode)
    expect(view.period).toBe(mode)
    expect(computeTimeWindow(view.anchorDate, mode)).toMatchObject(calendar.selection)
    expect(calendarPeriodForGantt(mode, calendar.selection)).toBe(mode)
  })

  it('returns a rolling Gantt week to Calendar without rounding it back to Monday', () => {
    const week = computeTimeWindow(anchor, 'week')
    const period = calendarPeriodForGantt('week', week)
    const result = computeCalendarRange(anchor, period)
    expect(result.selection).toEqual(parseTimeRange('2026-12-20', '2026-12-26'))
  })

  it.each([
    ['2026-12-30', '2027-01-03'],
    ['2026-12-30T09:08', '2026-12-30T09:45'],
    ['2026-12-30T00:00', '2026-12-31T00:00']
  ])('keeps the calendar selection %s to %s intact when opening Tasks', (from, to) => {
    const selected = parseTimeRange(from, to)!
    const calendar = computeCalendarRange(anchor, selected)
    const view = ganttViewForSelection(calendar.selection)
    expect(view.period).toEqual(selected)
    expect(view.anchorDate).toBe(selected.rangeStart)
    expect(calendarPeriodForGantt(view.period, selected)).toEqual(selected)
  })

  it('anchors a scrolled range to the visible week and respects a short final day', () => {
    const range = computeCalendarRange(anchor, parseTimeRange('2026-12-30T11:06', '2027-07-26T00:12')!)
    expect(scrolledMonthSlot(range, MONTH_ROW_HEIGHT - 1)).toBeUndefined()
    expect(scrolledMonthSlot(range, MONTH_ROW_HEIGHT + 1)).toBe(+new Date(2027, 0, 4, 9))
    expect(scrolledMonthSlot(range, 29 * MONTH_ROW_HEIGHT)).toBe(+new Date(2027, 6, 19, 9))
    expect(scrolledMonthSlot(range, 30 * MONTH_ROW_HEIGHT)).toBe(+new Date(2027, 6, 26))
  })

  it('preserves untouched endpoints when an event is edited at minute precision', () => {
    const start = +new Date(2026, 11, 20, 11, 5, 12)
    expect(parseDateTimeLocal(toDateTimeLocalValue(start), start)).toBe(start)
    expect(parseDateTimeLocal('2026-12-20T11:06', start)).toBe(+new Date(2026, 11, 20, 11, 6))
  })

  it('opens on the current Monday-based week and offers the actual month in month view', () => {
    const week = computeCalendarRange(anchor, 'week')
    expect(week.startAt).toBe(+new Date(2026, 11, 14))
    expect(week.endAt).toBe(+new Date(2026, 11, 21))
    expect(calendarDays(week)).toHaveLength(7)
    const month = computeCalendarRange(anchor, 'month')
    expect(calendarDays(month)).toHaveLength(42)
    expect(month.selection).toEqual(parseTimeRange('2026-12-01', '2026-12-31'))
  })

  it('keeps exact times for a single day, including the next midnight as an exclusive end', () => {
    const times = parseTimeRange('2026-12-31T22:46', '2027-01-01T00:00')!
    const range = computeCalendarRange(anchor, times)
    expect(range.mode).toBe('day')
    expect(range.startAt).toBe(times.rangeStart)
    expect(range.endAt).toBe(times.rangeEnd)
    expect(calendarDays(range)).toEqual([new Date(2026, 11, 31)])
    expect(computeCalendarRange(anchor, shiftTimeRange(times, 1)).startAt).toBe(times.rangeEnd)
  })

  it('lays out one column per selected day across midnight and daylight saving changes', () => {
    const nights = parseTimeRange('2026-03-07T23:17', '2026-03-09T01:33')!
    const range = computeCalendarRange(anchor, nights)
    expect(range.mode).toBe('week')
    expect(calendarDays(range).map(day => day.getDate())).toEqual([7, 8, 9])
    expect(range.selection).toEqual(nights)
  })

  it('keeps padding outside the interval used to filter or sync events', () => {
    const selected = parseTimeRange('2026-12-30', '2027-01-15')!
    const range = computeCalendarRange(anchor, selected)
    expect(range.mode).toBe('month')
    expect(range.count).toBe(21)
    expect(calendarDays(range)[0].getDay()).toBe(1)
    expect(range.startAt).toBe(selected.rangeStart)
    expect(range.endAt).toBe(selected.rangeEnd)
    expect(shiftTimeRange(range.selection, 1).rangeStart).toBe(selected.rangeEnd)
  })

  it('limits rendering to visible weeks and reaches the last selected day of long ranges', () => {
    const range = computeCalendarRange(anchor, parseTimeRange('2025-01-10', '2028-02-29')!)
    for (const height of [500, 1830]) {
      const total = range.count / 7 * MONTH_ROW_HEIGHT
      for (const scrollTop of [0, 2610, total - height]) {
        const window = calendarWeekWindow(scrollTop, height)
        const days = calendarDays(range, window)
        const top = window.firstWeek * MONTH_ROW_HEIGHT
        expect(top).toBeLessThanOrEqual(scrollTop)
        expect(top + days.length / 7 * MONTH_ROW_HEIGHT).toBeGreaterThanOrEqual(scrollTop + height)
        expect(days.length).toBeLessThan(range.count)
        if (scrollTop + height === total) expect(days).toContainEqual(new Date(2028, 1, 29))
      }
    }
  })
})
