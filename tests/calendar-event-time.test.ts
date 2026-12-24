import { describe, expect, it } from 'vitest'
import { toggleEventAllDay } from '../src/renderer/src/utils/calendar-event-time'

describe('calendar event editor all-day toggle', () => {
  it.each([
    ['2026-12-23T14:30', '2026-12-23T16:00', '2026-12-23'],
    ['2026-12-23T23:15', '2026-12-24T00:00', '2026-12-24']
  ])('restores %s – %s after an all-day round trip', (start, end, endDate) => {
    const fields = { allDay: false, start, end }
    const dates = toggleEventAllDay(fields)
    expect(dates).toMatchObject({ allDay: true, start: '2026-12-23', end: endDate })
    expect(toggleEventAllDay(dates)).toEqual(fields)
  })

  it('remembers the latest unsaved times on each round trip', () => {
    const dates = toggleEventAllDay({ allDay: false, start: '2026-12-23T12:00', end: '2026-12-23T13:00' })
    const edited = { ...toggleEventAllDay(dates), start: '2026-12-23T14:30', end: '2026-12-23T16:00' }
    expect(toggleEventAllDay(toggleEventAllDay(edited))).toEqual(edited)
  })

  it('uses the default hour for an all-day event with no previous times', () => {
    expect(toggleEventAllDay({ allDay: true, start: '2026-12-23', end: '2026-12-23' })).toEqual({
      allDay: false, start: '2026-12-23T09:00', end: '2026-12-23T10:00'
    })
  })

  it.each([
    ['2026-12-22', '2026-12-23'],
    ['2026-12-23', '2026-12-24']
  ])('uses the selected start date when the dates change to %s – %s', (start, end) => {
    const dates = toggleEventAllDay({ allDay: false, start: '2026-12-23T14:30', end: '2026-12-23T16:00' })
    expect(toggleEventAllDay({ ...dates, start, end })).toEqual({
      allDay: false, start: `${start}T09:00`, end: `${start}T10:00`
    })
  })
})
