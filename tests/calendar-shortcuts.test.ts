import { describe, expect, it, vi } from 'vitest'
import { isMacPlatform } from '../src/shared/platform'
import type { CalendarEventItem } from '../src/shared/types'
import {
  CALENDAR_SHORTCUT_ITEMS,
  computeBatchPasteTargets,
  computeEventTimeUpdates,
  computeNudgedEventTimes,
  computeResizedEventTimes,
  localGridMinute,
  localGridTime,
  MAX_CALENDAR_UNDO_STEPS,
  pickAdjacentEventId,
  pushCalendarHistory,
  selectEventRange,
  type CalendarHistorySnapshot
} from '../src/renderer/src/utils/calendar-shortcuts'

function makeEv(id: string, startAt: number, endAt: number, allDay = false): CalendarEventItem {
  return {
    eventId: id,
    baseEventId: id,
    title: id,
    projectName: null,
    calendarName: '工作',
    calendarType: 'local',
    startAt,
    endAt,
    allDay,
    notes: '',
    isRecurring: false,
    isReadOnly: false
  }
}

describe('calendar shortcut helpers', () => {
  describe.each([
    ['America/Los_Angeles', '2026-03-08'],
    ['Europe/Berlin', '2026-03-29'],
    ['Australia/Sydney', '2026-10-04']
  ])('spring forward in %s', (zone, date) => {
    it('rejects moves and resizes into the missing hour', ({ onTestFinished }) => {
      vi.stubEnv('TZ', zone)
      onTestFinished(() => { vi.unstubAllEnvs() })
      const at = (time: string) => Date.parse(`${date}T${time}`)
      const after = makeEv('after', at('03:00'), at('04:00'))
      const spanning = makeEv('spanning', at('01:00'), at('03:00'))
      expect(computeNudgedEventTimes(after, -15, 0)).toBeNull()
      expect(computeResizedEventTimes(spanning, 'end', -15)).toBeNull()
      expect(computeNudgedEventTimes(spanning, -15, 0)).toBeNull()
      expect(computeResizedEventTimes(after, 'start', -15)).toBeNull()
      const short = makeEv('short', at('01:45'), at('03:05'))
      expect(computeResizedEventTimes(short, 'end', -15)).toBeNull()
      expect(computeNudgedEventTimes(short, 15, 0)).toBeNull()

      expect(computeNudgedEventTimes(after, 15, 0)).toEqual({ startAt: at('03:15'), endAt: at('04:15') })
      expect(computeResizedEventTimes(spanning, 'end', 15)).toEqual({ startAt: at('01:00'), endAt: at('03:15') })
      expect(computeNudgedEventTimes(after, -120, 0, 'drag')).toEqual({ startAt: at('01:00'), endAt: at('03:00') })
    })
  })

  it('rejects a whole selection on a clock change but skips ordinary no-ops', ({ onTestFinished }) => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const at = (time: string) => Date.parse(`2026-03-08T${time}`)
    const regular = makeEv('regular', at('09:00'), at('10:00'))
    const gap = makeEv('gap', at('03:00'), at('04:00'))
    const spanning = makeEv('spanning', at('01:00'), at('03:00'))
    const minimum = makeEv('min', at('08:00'), at('08:15'))
    const shrink = { kind: 'resize', deltaMinutes: -15 } as const
    expect(computeEventTimeUpdates([regular, gap], { kind: 'move', deltaMinutes: -15 })).toBeNull()
    expect(computeEventTimeUpdates([regular, spanning], shrink)).toBeNull()
    expect(computeEventTimeUpdates([regular, minimum], shrink)).toEqual([
      { ev: regular, startAt: at('09:00'), endAt: at('09:45') }
    ])
  })

  it('rejects both occurrences of a repeated target even if the elapsed step is correct', ({ onTestFinished }) => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    onTestFinished(() => { vi.unstubAllEnvs() })
    for (const offset of ['-07:00', '-08:00']) {
      const repeated = Date.parse(`2026-11-01T01:30:00${offset}`)
      const event = makeEv('fold', repeated, Date.parse('2026-11-01T03:00:00-08:00'))
      expect(computeNudgedEventTimes(event, 15, 0)).toBeNull()
      expect(computeResizedEventTimes(event, 'start', -15)).toBeNull()
    }
    const before = makeEv('before', Date.parse('2026-11-01T00:00'), Date.parse('2026-11-01T00:45'))
    expect(computeResizedEventTimes(before, 'end', 15)).toBeNull()
    expect(computeNudgedEventTimes(before, 15, 0)).toBeNull()

    const second = makeEv('second', Date.parse('2026-11-01T01:45:00-08:00'), Date.parse('2026-11-01T03:00'))
    expect(computeNudgedEventTimes(second, 15, 0)).toEqual({
      startAt: Date.parse('2026-11-01T02:00'), endAt: Date.parse('2026-11-01T03:15')
    })
  })

  it('rejects day shortcuts whose destination start or end is missing or repeated', ({ onTestFinished }) => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const gap = makeEv('gap', Date.parse('2026-03-07T02:45'), Date.parse('2026-03-07T03:45'))
    const fold = makeEv('fold', Date.parse('2026-11-02T01:30'), Date.parse('2026-11-02T02:30'))
    const repeatedEnd = makeEv('end', Date.parse('2026-10-31T00:30'), Date.parse('2026-10-31T01:30'))
    const spanning = makeEv('spanning', Date.parse('2026-03-07T01:00'), Date.parse('2026-03-07T03:00'))
    expect(computeNudgedEventTimes(gap, 0, 1)).toBeNull()
    expect(computeNudgedEventTimes(fold, 0, -1)).toBeNull()
    expect(computeNudgedEventTimes(repeatedEnd, 0, 1)).toBeNull()
    expect(computeNudgedEventTimes(spanning, 0, 1)).toEqual({
      startAt: Date.parse('2026-03-08T01:00'), endAt: Date.parse('2026-03-08T04:00')
    })
  })

  it('recognizes a repeated target after a half-hour rollback', ({ onTestFinished }) => {
    vi.stubEnv('TZ', 'Australia/Lord_Howe')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const event = makeEv('fold', Date.parse('2026-04-05T01:30:00+10:30'), Date.parse('2026-04-05T02:15'))
    expect(computeNudgedEventTimes(event, 15, 0)).toBeNull()
  })

  it('keeps grid selections, day moves and all-day boundaries on local time across DST', ({ onTestFinished }) => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    onTestFinished(() => { vi.unstubAllEnvs() })
    for (const [month, day, hours] of [[2, 8, 23], [10, 1, 25]]) {
      const at = (offset: number, hour: number) => new Date(2026, month, day + offset, hour).getTime()
      const midnight = at(0, 0)
      expect(localGridTime(midnight, 1440) - midnight).toBe(hours * 3600_000)
      expect(localGridTime(midnight, 9 * 60)).toBe(at(0, 9))
      expect(localGridMinute(at(0, 9))).toBe(9 * 60)
      expect(computeNudgedEventTimes(makeEv('timed', at(-1, 9), at(-1, 10)), 0, 1))
        .toEqual({ startAt: at(0, 9), endAt: at(0, 10) })
      expect(computeNudgedEventTimes(makeEv('day', at(-1, 0), midnight, true), 0, 1))
        .toEqual({ startAt: midnight, endAt: at(1, 0) })
    }
  })

  it('cycles adjacent event selection chronologically with wrap-around', () => {
    const events = [
      makeEv('ev-c', 3000, 4000),
      makeEv('ev-a', 1000, 2000),
      makeEv('ev-b', 2000, 3000)
    ]

    expect(pickAdjacentEventId(events, null, 1)).toBe('ev-a')
    expect(pickAdjacentEventId(events, null, -1)).toBe('ev-c')
    expect(pickAdjacentEventId(events, 'ev-a', 1)).toBe('ev-b')
    expect(pickAdjacentEventId(events, 'ev-c', 1)).toBe('ev-a')
    expect(pickAdjacentEventId(events, 'ev-a', -1)).toBe('ev-c')
    expect(pickAdjacentEventId([], null, 1)).toBeNull()
  })

  it('nudges timed events by minutes/days and all-day events by whole days only', () => {
    const timed = makeEv('t1', 10_000_000, 13_600_000, false)
    expect(computeNudgedEventTimes(timed, 15, 0)).toEqual({
      startAt: 10_000_000 + 15 * 60_000,
      endAt: 13_600_000 + 15 * 60_000
    })
    expect(computeNudgedEventTimes(timed, 0, -1)).toEqual({
      startAt: 10_000_000 - 24 * 3600_000,
      endAt: 13_600_000 - 24 * 3600_000
    })

    const allDay = makeEv('a1', 10_000_000, 96_399_999, true)
    expect(computeNudgedEventTimes(allDay, 15, 0)).toBeNull()
    expect(computeNudgedEventTimes(allDay, 0, 1)).toEqual({
      startAt: 10_000_000 + 24 * 3600_000,
      endAt: 96_399_999 + 24 * 3600_000
    })
  })

  it('caps undo history stack at MAX_CALENDAR_UNDO_STEPS', () => {
    let stack: CalendarHistorySnapshot[] = []
    for (let i = 0; i < MAX_CALENDAR_UNDO_STEPS + 10; i += 1) {
      stack = pushCalendarHistory(stack, { pendingOps: [], label: `op-${i}` })
    }
    expect(stack).toHaveLength(MAX_CALENDAR_UNDO_STEPS)
    expect(stack[0].label).toBe('op-10')
    expect(stack[stack.length - 1].label).toBe(`op-${MAX_CALENDAR_UNDO_STEPS + 9}`)
  })

  it('selects inclusive chronological ranges for Shift+Click in both directions', () => {
    const events = [
      makeEv('ev-c', 3000, 4000),
      makeEv('ev-a', 1000, 2000),
      makeEv('ev-d', 4000, 5000),
      makeEv('ev-b', 2000, 3000)
    ]

    const visible = new Set(events.map((event) => event.eventId))
    expect(selectEventRange(events, 'ev-a', 'ev-c', visible)).toEqual(['ev-a', 'ev-b', 'ev-c'])
    expect(selectEventRange(events, 'ev-c', 'ev-a', visible)).toEqual(['ev-a', 'ev-b', 'ev-c'])
    expect(selectEventRange(events, 'ev-b', 'ev-b', visible)).toEqual(['ev-b'])
    expect(selectEventRange(events, null, 'ev-b', visible)).toEqual(['ev-b'])
    expect(selectEventRange(events, 'missing', 'ev-b', visible)).toEqual(['ev-b'])
  })

  it('limits Shift+Click across days to visible all-day and timed cards in either direction', () => {
    const day = 86_400_000
    const events = [
      makeEv('monday', 0, day, true),
      makeEv('overflow', 0, day, true),
      makeEv('spanning', 0, 2 * day, true),
      makeEv('night', 1000, 2000),
      makeEv('meeting', 3000, 4000),
      makeEv('tuesday', day, 2 * day, true)
    ]
    // The spanning event has a card in both day columns.
    const visible = new Set(['monday', 'spanning', 'meeting', 'tuesday', 'spanning'])
    const expected = ['monday', 'spanning', 'meeting', 'tuesday']
    expect(selectEventRange(events, 'monday', 'tuesday', visible)).toEqual(expected)
    expect(selectEventRange(events, 'tuesday', 'monday', visible)).toEqual(expected)
    expect(selectEventRange(events, 'overflow', 'tuesday', visible)).toEqual(['tuesday'])
    expect(selectEventRange(events, 'monday', 'overflow', visible)).toEqual([])
  })

  it('resizes start or end edges while enforcing a 15-minute minimum duration', () => {
    const base = new Date(2026, 11, 20, 10, 0).getTime()
    const hourEv = makeEv('h1', base, base + 60 * 60_000)

    expect(computeResizedEventTimes(hourEv, 'end', 15)).toEqual({
      startAt: base,
      endAt: base + 75 * 60_000
    })
    expect(computeResizedEventTimes(hourEv, 'start', -15)).toEqual({
      startAt: base - 15 * 60_000,
      endAt: base + 60 * 60_000
    })

    // Shrink beyond 15m clamps at 15m floor
    expect(computeResizedEventTimes(hourEv, 'start', 120)).toEqual({
      startAt: base + 45 * 60_000,
      endAt: base + 60 * 60_000
    })
    expect(computeResizedEventTimes(hourEv, 'end', -120)).toEqual({
      startAt: base,
      endAt: base + 15 * 60_000
    })

    // Already at 15m floor -> shrinking returns null
    const minEv = makeEv('min', base, base + 15 * 60_000)
    expect(computeResizedEventTimes(minEv, 'start', 15)).toBeNull()
    expect(computeResizedEventTimes(minEv, 'end', -15)).toBeNull()
    expect(computeResizedEventTimes(makeEv('short', base, base + 10 * 60_000), 'end', -15)).toBeNull()

    // All-day events or zero delta return null
    const allDay = makeEv('a1', base, base + 86_399_999, true)
    expect(computeResizedEventTimes(allDay, 'end', 15)).toBeNull()
    expect(computeResizedEventTimes(hourEv, 'end', 0)).toBeNull()
  })

  it('keeps all three dates when pasting a cut or copied all-day event into an all-day slot', () => {
    const midnight = (day: number) => new Date(2026, 11, day).getTime()
    const event = makeEv('trip', midnight(21), midnight(24) - 1, true)

    expect(computeBatchPasteTargets([event], { startAt: midnight(24), allDay: true })).toEqual([
      { source: event, startAt: midnight(24), endAt: midnight(27) - 1, allDay: true }
    ])
  })

  it('keeps all-day spans and batch offsets across both DST changes', ({ onTestFinished }) => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    onTestFinished(() => { vi.unstubAllEnvs() })
    const march = (day: number) => new Date(2026, 2, day).getTime()
    const november = (day: number) => new Date(2026, 10, day).getTime()
    // EventKit can end an all-day event at the following midnight.
    const trip = makeEv('trip', march(7), march(10), true)
    const meeting = makeEv('meeting', march(10), march(11) - 1, true)

    expect(computeBatchPasteTargets([meeting, trip], { startAt: november(1), allDay: true })).toEqual([
      { source: trip, startAt: november(1), endAt: november(4) - 1, allDay: true },
      { source: meeting, startAt: november(4), endAt: november(5) - 1, allDay: true }
    ])
  })

  it('computes single and multi-event paste targets while preserving relative offsets', () => {
    expect(computeBatchPasteTargets([])).toEqual([])

    const t10 = new Date(2026, 11, 20, 10, 0).getTime()
    const t11 = new Date(2026, 11, 20, 11, 0).getTime()
    const t12 = new Date(2026, 11, 20, 12, 0).getTime()
    const t13 = new Date(2026, 11, 20, 13, 0).getTime()
    const t15 = new Date(2026, 11, 20, 15, 0).getTime()

    const e1 = makeEv('e1', t10, t11)
    const e2 = makeEv('e2', t12, t13)

    // Single paste defaults immediately after endAt
    const singleDefault = computeBatchPasteTargets([e1])
    expect(singleDefault).toEqual([
      { source: e1, startAt: t11, endAt: t12, allDay: false }
    ])

    // Multi-event paste to explicit target slot preserves the 2-hour offset between e1 and e2
    const multiTarget = computeBatchPasteTargets([e2, e1], { startAt: t15 })
    expect(multiTarget).toEqual([
      { source: e1, startAt: t15, endAt: t15 + 3600_000, allDay: false },
      { source: e2, startAt: t15 + 2 * 3600_000, endAt: t15 + 3 * 3600_000, allDay: false }
    ])

    // Multi-event paste without target slot places group right after latest endAt (t13)
    const multiDefault = computeBatchPasteTargets([e1, e2])
    expect(multiDefault[0].startAt).toBe(t13)
    expect(multiDefault[1].startAt).toBe(t13 + 2 * 3600_000)
  })

  it('documents desktop batch shortcuts in CALENDAR_SHORTCUT_ITEMS', () => {
    const keys = CALENDAR_SHORTCUT_ITEMS.map((item) => item.keys)
    const mac = isMacPlatform()
    expect(keys).toContain(mac ? '⌘A' : 'Ctrl+A')
    expect(keys).toContain(mac ? '⌥ + 拖拽' : 'Alt + 拖拽')
    expect(keys).toContain(mac ? '⌥⇧↑ / ⌥⇧↓' : 'Alt+Shift+↑ / Alt+Shift+↓')
    for (const item of CALENDAR_SHORTCUT_ITEMS) {
      expect(item.description.length).toBeGreaterThan(0)
    }
  })
})
