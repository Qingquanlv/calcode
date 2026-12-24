import { customTimeWindow, parseTimeRange, shiftTimeRange, wholeDays } from '../src/renderer/src/utils/time-range'
import { describe, expect, it, vi } from 'vitest'
import {
  computeBarGeometry,
  computeTimeWindow,
  rangeScale,
  computeTurnBarPairGeometry,
  endJumpTimestamp,
  findJumpTargetTimestamp,
  formatDateTimeShort,
  formatDurationChinese,
  generateTimeColumns,
  getProjectPillStyle,
  shiftAnchorDate
} from '../src/renderer/src/utils/gantt-math'
import type { GanttRow } from '../src/shared/types'

describe('gantt-math', () => {
  describe('custom Gantt window', () => {
    it('includes both selected dates across year boundaries and pages by local days', () => {
      const range = parseTimeRange('2026-12-30', '2027-01-03')!
      expect(range).toEqual({ rangeStart: +new Date(2026, 11, 30), rangeEnd: +new Date(2027, 0, 4) })
      expect(rangeScale(range)).toBe('week')
      const next = shiftTimeRange(range, 1)
      expect(next).toEqual({ rangeStart: range.rangeEnd, rangeEnd: +new Date(2027, 0, 9) })
      expect(shiftTimeRange(next, -1)).toEqual(range)
      expect(rangeScale(parseTimeRange('2026-12-30', '2027-01-20')!)).toBe('month')
    })

    it('keeps single-day selections local and rejects invalid or inverted ranges', () => {
      const day = parseTimeRange('2028-02-29', '2028-02-29')!
      expect(rangeScale(day)).toBe('day')
      expect(day.rangeEnd).toBe(+new Date(2028, 2, 1))
      expect(parseTimeRange('2026-02-29', '2026-03-01')).toBeNull()
      expect(parseTimeRange('2026-12-20', '2026-12-19')).toBeNull()
      expect(parseTimeRange('', '2026-12-20')).toBeNull()
      expect(parseTimeRange('2026-12-20T10:00', '2026-12-20T10:00')).toBeNull()
    })

    it('anchors intraday columns at the requested minute, clips the last column and pages contiguously', () => {
      const start = +new Date(2026, 11, 20, 9, 8)
      const end = +new Date(2026, 11, 20, 9, 45)
      const columns = generateTimeColumns(start, end, 'day', start, 15)
      expect(columns.map(c => c.label)).toEqual(['09:08', '09:23', '09:38'])
      expect(columns.at(-1)?.endAt).toBe(end)
      const range = parseTimeRange('2026-12-20T09:08', '2026-12-20T09:45')!
      expect(shiftTimeRange(range, 1)).toEqual({ rangeStart: end, rangeEnd: end + end - start, exact: true })
    })

    it('keeps exact intervals exact when the next page happens to be a whole DST day', () => {
      vi.stubEnv('TZ', 'America/Los_Angeles')
      try {
        const range = parseTimeRange('2026-03-07T01:00', '2026-03-08T00:00')!
        const next = shiftTimeRange(range, 1)
        const sameTimes = parseTimeRange('2026-03-08T00:00', '2026-03-09T00:00')!
        expect(next).toEqual(sameTimes)
        expect(wholeDays(next)).toBe(false)
        expect(customTimeWindow(next).label).toContain('00:00')
        expect(shiftTimeRange(next, -1)).toEqual(range)
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('distinguishes the two 01:30 endpoints in a repeated hour and keeps both when reopened', () => {
      vi.stubEnv('TZ', 'America/Los_Angeles')
      try {
        const before = parseTimeRange('2026-11-01T00:30', '2026-11-01T01:30')!
        const next = shiftTimeRange(before, 1)
        expect(customTimeWindow(next).label.match(/01:30/g)).toHaveLength(2)
        expect(parseTimeRange('2026-11-01T01:30', '2026-11-01T01:30', next)).toEqual(next)
        expect(shiftTimeRange(next, -1)).toEqual(before)
      } finally {
        vi.unstubAllEnvs()
      }
    })

    it('never pages beyond dates the picker can display', () => {
      for (const suffix of ['', 'T00:00']) {
        expect(parseTimeRange('0000-01-01' + suffix, '2000-01-01' + suffix)).toBeNull()
        expect(parseTimeRange('2000-01-01' + suffix, '10000-01-01' + suffix)).toBeNull()
      }
      const first = parseTimeRange('1000-01-01', '1000-01-01')!
      const last = parseTimeRange('9999-12-31', '9999-12-31')!
      const finalHour = parseTimeRange('9999-12-31T22:00', '9999-12-31T23:00')!
      expect(shiftTimeRange(first, -1)).toBe(first)
      expect(shiftTimeRange(last, 1)).toBe(last)
      expect(shiftTimeRange(finalHour, 1)).toBe(finalHour)
      expect(shiftTimeRange(shiftTimeRange(last, -1), 1)).toEqual(last)
    })

    it('uses each local midnight when paging through daylight saving transitions', () => {
      for (const date of ['2026-03-08', '2026-11-01']) {
        const range = parseTimeRange(date, date)!
        const next = shiftTimeRange(range, 1)
        expect(next.rangeStart).toBe(range.rangeEnd)
        expect(new Date(next.rangeEnd).getHours()).toBe(0)
        expect(shiftTimeRange(next, -1)).toEqual(range)
        const columns = generateTimeColumns(range.rangeStart, range.rangeEnd, 'day', range.rangeStart, 30)
        expect(columns).toHaveLength((range.rangeEnd - range.rangeStart) / 1_800_000)
        expect(columns.every((col, i) => !i || col.startAt === columns[i - 1].endAt)).toBe(true)
      }
    })

    it.each([
      ['2026-12-31T23:30', '2027-01-01T01:10'],
      ['2026-12-30T11:25', '2027-01-05T12:15'],
      ['2025-12-21', '2027-06-17'],
      ['2018-12-19', '2032-12-20']
    ])('covers the exact requested endpoints from %s to %s without gaps', (from, to) => {
      const range = parseTimeRange(from, to)!
      const cols = generateTimeColumns(range.rangeStart, range.rangeEnd, rangeScale(range))
      expect(cols[0].startAt).toBe(range.rangeStart)
      expect(cols.at(-1)?.endAt).toBe(range.rangeEnd)
      expect(cols.every((c, i) => c.startAt < c.endAt && (!i || c.startAt === cols[i - 1].endAt))).toBe(true)
      expect(cols.length).toBeLessThan(64)
    })
  })

  describe('computeBarGeometry', () => {
    const rangeStart = new Date(2026, 11, 17, 0, 0, 0, 0).getTime()
    const rangeEnd = new Date(2026, 11, 18, 0, 0, 0, 0).getTime() // 24h
    const totalWidthPx = 1200

    it('computes left and width proportionally for an in-range bar', () => {
      const startAt = new Date(2026, 11, 17, 6, 0, 0, 0).getTime() // 25%
      const endAt = new Date(2026, 11, 17, 12, 0, 0, 0).getTime() // 50%

      const geo = computeBarGeometry(startAt, endAt, rangeStart, rangeEnd, totalWidthPx, 4)

      expect(geo.visible).toBe(true)
      expect(geo.offscreen).toBeNull()
      expect(geo.clampedLeft).toBe(false)
      expect(geo.clampedRight).toBe(false)
      expect(geo.left).toBeCloseTo(300, 5)
      expect(geo.width).toBeCloseTo(300, 5)
    })

    it('clamps sub-4px fast thinking turns to minWidthPx (4px)', () => {
      // 3 seconds out of 24 hours in 1200px is ~0.04px
      const startAt = new Date(2026, 11, 17, 10, 0, 0, 0).getTime()
      const endAt = startAt + 3_000

      const geo = computeBarGeometry(startAt, endAt, rangeStart, rangeEnd, totalWidthPx, 4)

      expect(geo.visible).toBe(true)
      expect(geo.offscreen).toBeNull()
      expect(geo.left).toBeCloseTo((10 / 24) * totalWidthPx, 2)
      expect(geo.width).toBe(4)
    })

    it('clamps a sub-minWidth bar near the right edge so it stays within totalWidthPx', () => {
      const startAt = rangeEnd - 1_000
      const endAt = rangeEnd

      const geo = computeBarGeometry(startAt, endAt, rangeStart, rangeEnd, totalWidthPx, 4)

      expect(geo.visible).toBe(true)
      expect(geo.width).toBe(4)
      expect(geo.left + geo.width).toBeLessThanOrEqual(totalWidthPx)
    })

    it('detects completely off-screen left bars', () => {
      const startAt = rangeStart - 3_600_000
      const endAt = rangeStart - 60_000

      const geo = computeBarGeometry(startAt, endAt, rangeStart, rangeEnd, totalWidthPx, 4)

      expect(geo.visible).toBe(false)
      expect(geo.offscreen).toBe('left')
      expect(geo.width).toBe(0)
    })

    it('detects completely off-screen right bars', () => {
      const startAt = rangeEnd + 60_000
      const endAt = rangeEnd + 3_600_000

      const geo = computeBarGeometry(startAt, endAt, rangeStart, rangeEnd, totalWidthPx, 4)

      expect(geo.visible).toBe(false)
      expect(geo.offscreen).toBe('right')
      expect(geo.width).toBe(0)
    })

    it('clips partially overlapping bars at viewport boundaries', () => {
      const startAt = rangeStart - 3_600_000 // 1h before start
      const endAt = rangeStart + 6 * 3_600_000 // 6h after start

      const geo = computeBarGeometry(startAt, endAt, rangeStart, rangeEnd, totalWidthPx, 4)

      expect(geo.visible).toBe(true)
      expect(geo.offscreen).toBeNull()
      expect(geo.clampedLeft).toBe(true)
      expect(geo.clampedRight).toBe(false)
      expect(geo.left).toBe(0)
      expect(geo.width).toBeCloseTo(300, 5)
    })
  })

  describe('computeTurnBarPairGeometry', () => {
    const rangeStart = new Date(2026, 11, 17, 0, 0, 0, 0).getTime()
    const rangeEnd = new Date(2026, 11, 24, 0, 0, 0, 0).getTime() // 7 days
    const totalWidthPx = 700 // 100px/day

    it('keeps blue bar flush against clamped 4px grey bar without gap or overlap', () => {
      const userSentAt = new Date(2026, 11, 18, 9, 0, 0, 0).getTime()
      const assistantReplyAt = userSentAt + 5_000 // 5s thinking (< 4px)
      const blueEndAt = assistantReplyAt + 30 * 60_000 // 30m

      const pair = computeTurnBarPairGeometry(
        {
          turnIndex: 0,
          userSentAt,
          assistantReplyAt,
          blueEndAt,
          userPreview: 'hi',
          assistantPreview: 'hello',
          userText: 'hi',
          assistantText: 'hello',
          isQuestioningBack: false
        },
        rangeStart,
        rangeEnd,
        totalWidthPx,
        Date.now()
      )

      expect(pair.grey.visible).toBe(true)
      expect(pair.grey.width).toBe(4)
      expect(pair.blue).not.toBeNull()
      expect(pair.blue?.visible).toBe(true)
      expect(pair.blue?.left).toBeCloseTo(pair.grey.left + pair.grey.width, 5)
      expect(pair.blue?.width).toBeGreaterThanOrEqual(6)
    })

    it('omits blue bar when turn is still answering (assistantReplyAt === null)', () => {
      const userSentAt = new Date(2026, 11, 18, 9, 0, 0, 0).getTime()
      const nowMs = userSentAt + 120_000

      const pair = computeTurnBarPairGeometry(
        {
          turnIndex: 0,
          userSentAt,
          assistantReplyAt: null,
          blueEndAt: null,
          userPreview: 'run tests',
          assistantPreview: '',
          userText: 'run tests',
          assistantText: '',
          isQuestioningBack: false
        },
        rangeStart,
        rangeEnd,
        totalWidthPx,
        nowMs
      )

      expect(pair.grey.visible).toBe(true)
      expect(pair.blue).toBeNull()
    })
  })

  describe('getProjectPillStyle', () => {
    it('maps the same project name deterministically to the same pastel pill style', () => {
      const first = getProjectPillStyle('AI Session Gantt')
      const second = getProjectPillStyle('  ai session gantt ')
      expect(first).toEqual(second)
      expect(first.bg).toMatch(/^#[0-9A-Fa-f]{6}$/)
      expect(first.text).toMatch(/^#[0-9A-Fa-f]{6}$/)
    })

    it('draws colors from the Feishu pastel palette for varied project names', () => {
      const styles = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Omega'].map((name) =>
        getProjectPillStyle(name)
      )
      const uniqueBgs = new Set(styles.map((s) => s.bg))
      expect(uniqueBgs.size).toBeGreaterThan(1)
    })
  })

  describe('time window, columns, and jump target helpers', () => {
    it('places end jumps inside the occupied interval and keeps point events at their timestamp', () => {
      const start = +new Date(2026, 11, 18, 9)
      const end = +new Date(2026, 11, 18, 10)
      const midnight = +new Date(2026, 11, 19)
      expect(endJumpTimestamp(start, end)).toBe(end - 1)
      expect(endJumpTimestamp(start, midnight)).toBe(midnight - 1)
      expect(endJumpTimestamp(end, end)).toBe(end)
      expect(endJumpTimestamp(null, end)).toBe(end)
    })

    it('computes 24h day window, 7-day week window, and calendar month window', () => {
      const anchor = new Date(2026, 11, 17, 15, 30, 0, 0).getTime()

      const dayWin = computeTimeWindow(anchor, 'day')
      expect(generateTimeColumns(dayWin.rangeStart, dayWin.rangeEnd, 'day')).toHaveLength(24)

      const weekWin = computeTimeWindow(anchor, 'week')
      expect(generateTimeColumns(weekWin.rangeStart, weekWin.rangeEnd, 'week')).toHaveLength(7)

      const monthWin = computeTimeWindow(anchor, 'month')
      expect(generateTimeColumns(monthWin.rangeStart, monthWin.rangeEnd, 'month')).toHaveLength(31)
    })

    it('shifts anchor dates properly per scale', () => {
      const anchor = new Date(2026, 11, 17, 12, 0, 0, 0).getTime()
      expect(new Date(shiftAnchorDate(anchor, 'day', 1)).getDate()).toBe(18)
      expect(new Date(shiftAnchorDate(anchor, 'week', 1)).getDate()).toBe(24)
      expect(new Date(shiftAnchorDate(anchor, 'month', 1)).getMonth()).toBe(0)
      expect(new Date(shiftAnchorDate(anchor, 'month', 1)).getFullYear()).toBe(2027)
    })

    it('finds jump target timestamp for offscreen rows and formats times', () => {
      const rangeStart = new Date(2026, 11, 17, 0, 0, 0, 0).getTime()
      const rangeEnd = new Date(2026, 11, 18, 0, 0, 0, 0).getTime()
      const blockStart = new Date(2026, 11, 22, 10, 0, 0, 0).getTime()
      const row: GanttRow = {
        rowId: 'r1',
        taskKey: 'proj::task',
        projectName: 'Proj',
        taskTitle: 'Task',
        plannedBlocks: [
          {
            eventId: 'e1',
            calendarName: 'Work',
            startAt: blockStart,
            endAt: blockStart + 3_600_000
          }
        ],
        tool: null,
        sessionId: null,
        sessionTitle: null,
        bindingSource: 'none',
        status: 'unlinked',
        startedAt: null,
        endedAt: null,
        turns: []
      }

      expect(findJumpTargetTimestamp(row, 'right', rangeStart, rangeEnd)).toBe(blockStart)
      expect(formatDateTimeShort(new Date(2026, 11, 17, 9, 5, 0, 0).getTime())).toBe('12/17 09:05')
      expect(formatDateTimeShort(null)).toBe('—')
      expect(formatDurationChinese(75_000)).toBe('1分15秒')
    })

    it('filters jump target candidates relative to [rangeStart, rangeEnd) when a row spans both sides of a past or future window', () => {
      const dec10 = new Date(2026, 11, 10, 9, 0, 0, 0).getTime()
      const dec15 = new Date(2026, 11, 15, 9, 0, 0, 0).getTime()
      const dec17 = new Date(2026, 11, 17, 0, 0, 0, 0).getTime()
      const dec18 = new Date(2026, 11, 18, 0, 0, 0, 0).getTime()
      const dec22 = new Date(2026, 11, 22, 14, 0, 0, 0).getTime()
      const dec24 = new Date(2026, 11, 24, 14, 0, 0, 0).getTime()
      const dec25 = new Date(2026, 11, 25, 10, 0, 0, 0).getTime()
      const dec27 = new Date(2026, 11, 27, 0, 0, 0, 0).getTime()
      const dec28 = new Date(2026, 11, 28, 0, 0, 0, 0).getTime()
      const dec30 = new Date(2026, 11, 30, 16, 0, 0, 0).getTime()

      const pastBrowsingRow: GanttRow = {
        rowId: 'r-past',
        taskKey: 'proj::past',
        projectName: 'Proj',
        taskTitle: 'Past & Future',
        plannedBlocks: [
          {
            eventId: 'e-dec22',
            calendarName: 'Work',
            startAt: dec22,
            endAt: dec22 + 3_600_000
          },
          {
            eventId: 'e-dec24',
            calendarName: 'Work',
            startAt: dec24,
            endAt: dec24 + 3_600_000
          }
        ],
        tool: 'codex',
        sessionId: 's1',
        sessionTitle: 'Past & Future',
        bindingSource: 'auto',
        status: 'answered',
        startedAt: dec10,
        endedAt: dec15 + 1_800_000,
        turns: [
          {
            turnIndex: 0,
            userSentAt: dec10,
            assistantReplyAt: dec10 + 10_000,
            blueEndAt: dec10 + 1_800_000,
            userPreview: 'q0',
            assistantPreview: 'a0',
            userText: 'q0',
            assistantText: 'a0',
            isQuestioningBack: false
          },
          {
            turnIndex: 1,
            userSentAt: dec15,
            assistantReplyAt: dec15 + 10_000,
            blueEndAt: dec15 + 1_800_000,
            userPreview: 'q',
            assistantPreview: 'a',
            userText: 'q',
            assistantText: 'a',
            isQuestioningBack: false
          }
        ]
      }

      // Browsing past window [Dec 17, Dec 18): both Dec 10/15 and Dec 22/24 may be before real wall-clock now,
      // yet jumping right must pick the earliest event >= rangeEnd (Dec 22) and left picks latest < rangeStart (Dec 15).
      expect(findJumpTargetTimestamp(pastBrowsingRow, 'right', dec17, dec18)).toBe(dec22)
      expect(findJumpTargetTimestamp(pastBrowsingRow, 'left', dec17, dec18)).toBe(dec15)

      // Browsing future window [Dec 27, Dec 28) with events on Dec 25 and Dec 30:
      // jumping left must pick Dec 25 (latest < rangeStart) and jumping right must pick Dec 30 (earliest >= rangeEnd).
      const futureBrowsingRow: GanttRow = {
        ...pastBrowsingRow,
        rowId: 'r-future',
        startedAt: dec25,
        endedAt: dec25 + 1_800_000,
        turns: [
          {
            ...pastBrowsingRow.turns[0],
            userSentAt: dec25,
            assistantReplyAt: dec25 + 10_000,
            blueEndAt: dec25 + 1_800_000
          }
        ],
        plannedBlocks: [
          {
            eventId: 'e-dec30',
            calendarName: 'Work',
            startAt: dec30,
            endAt: dec30 + 3_600_000
          }
        ]
      }

      expect(findJumpTargetTimestamp(futureBrowsingRow, 'left', dec27, dec28)).toBe(dec25)
      expect(findJumpTargetTimestamp(futureBrowsingRow, 'right', dec27, dec28)).toBe(dec30)
    })
  })

  describe('generateTimeColumns (day zoom granularity)', () => {
    it('generates 24 (1h), 48 (30m), and 96 (15m) columns for a full local day', () => {
      const dayStart = new Date(2026, 11, 17, 0, 0, 0, 0).getTime()
      const dayEnd = new Date(2026, 11, 18, 0, 0, 0, 0).getTime()

      const cols60 = generateTimeColumns(dayStart, dayEnd, 'day', dayStart, 60)
      expect(cols60).toHaveLength(24)
      expect(cols60[0].label).toBe('00:00')
      expect(cols60[23].label).toBe('23:00')

      const cols30 = generateTimeColumns(dayStart, dayEnd, 'day', dayStart, 30)
      expect(cols30).toHaveLength(48)
      expect(cols30[1].label).toBe('00:30')

      const cols15 = generateTimeColumns(dayStart, dayEnd, 'day', dayStart, 15)
      expect(cols15).toHaveLength(96)
      expect(cols15[0].label).toBe('00:00')
      expect(cols15[1].label).toBe('00:15')
      expect(cols15[2].label).toBe('00:30')
      expect(cols15[3].label).toBe('00:45')
      expect(cols15[95].label).toBe('23:45')
    })
  })
})
