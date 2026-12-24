import { describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CalendarEventItem } from '../src/shared/types'
import {
  applyPickedDates, draftFor, parseDraft, parseTimeRange, preserveExactOnDayOpen,
  reconcilePreservedExact, replaceDraftDates, type PreservedExactRange
} from '../src/renderer/src/utils/time-range'
import { initializeLanguage } from '../src/shared/i18n'
import { daySelection, indexCalendarDays, locatePlanRows, miniMonthDays, planFocus, shiftMonthClamped } from '../src/renderer/src/utils/mini-calendar'

function event(title: string, startAt: number, endAt: number, allDay = false): CalendarEventItem {
  return {
    eventId: title, baseEventId: title, title, startAt, endAt, allDay,
    projectName: null, calendarName: 'Work', calendarType: 'local', notes: '', isRecurring: false
  }
}

describe('mini calendar', () => {
  it('distinguishes the preview from today and shows only the first three events in either language', async () => {
    const { MiniCalendar } = await vi.importActual<{ MiniCalendar: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/MiniCalendar'
    )
    const anchor = +new Date(2026, 5, 18)
    const events = [1, 2, 3, 4].map(i => event(`Example ${i}`, anchor + i * 3600000, anchor + (i + 1) * 3600000))
    const render = (plans = false) => renderToStaticMarkup(createElement(MiniCalendar, {
      anchor, plans, today: +new Date(2026, 5, 17), selection: daySelection(anchor, anchor), events,
      automations: {}, emptyMessage: '', onRange: vi.fn(), onLocate: vi.fn(), onOpenDay: vi.fn()
    }))
    try {
      initializeLanguage('en', 'en')
      const html = render()
      expect(html.match(/tabindex="0"/gi)).toHaveLength(1)
      expect(html).toContain('aria-current="date"')
      expect(html).toContain('events: 4')
      expect(html).toContain('Example 3')
      expect(html).not.toContain('Example 4')
      expect(html).toContain('View day')
      expect(render(true)).toContain('planned tasks: 4')
      expect(render(true)).toContain('on the Gantt chart')
      initializeLanguage('zh-CN', 'zh-CN')
      expect(render()).toContain('查看当日')
      expect(render(true)).toContain('定位任务计划「Example 1」')
    } finally {
      initializeLanguage('system', 'zh-CN')
    }
  })

  it.each([
    [2021, 1, 28, new Date(2021, 1, 1), new Date(2021, 1, 28)],
    [2026, 5, 35, new Date(2026, 5, 1), new Date(2026, 6, 5)],
    [2026, 2, 42, new Date(2026, 1, 23), new Date(2026, 3, 5)]
  ] as const)('shows only full Monday–Sunday weeks around %i, month index %i', (year, month, count, first, last) => {
    const days = miniMonthDays(+new Date(year, month, 15, 13))
    expect(days).toHaveLength(count)
    expect(days[0]).toEqual(first)
    expect(days.at(-1)).toEqual(last)
  })

  it('clamps month changes to the last day and stops at the date field limits', () => {
    expect(shiftMonthClamped(+new Date(2024, 0, 31), 1)).toBe(+new Date(2024, 1, 29))
    expect(shiftMonthClamped(+new Date(2026, 2, 31), -1)).toBe(+new Date(2026, 1, 28))
    expect(shiftMonthClamped(+new Date(2026, 11, 31), 1)).toBe(+new Date(2027, 0, 31))
    expect(shiftMonthClamped(+new Date(1000, 0, 1), -1)).toBe(+new Date(1000, 0, 1))
    expect(shiftMonthClamped(+new Date(9999, 11, 31), 1)).toBe(+new Date(9999, 11, 31))
  })

  it('locates the part of a plan on the clicked day, preserving exact ranges only on overlap', () => {
    const d = (n: number, h = 0) => +new Date(2026, 5, n, h)
    const plan = event('Review', d(17, 23), d(18, 3))
    const range = { rangeStart: d(18, 1), rangeEnd: d(18, 2), exact: true } as const
    expect(planFocus(d(18), plan, range)).toEqual({ visible: true, time: d(18, 1) })
    expect(planFocus(d(17), plan, range)).toEqual({ visible: false, time: d(17, 23) })
    expect(planFocus(d(18), plan, daySelection(d(17), d(17)))).toEqual({ visible: false, time: d(18) })
    expect(planFocus(d(18), event('Point', d(18, 2), d(18, 2)), range)).toEqual({ visible: false, time: d(18, 2) })
  })

  it('distinguishes filtered, stale and multi-session plans without matching titles', () => {
    const plan = event('Design', 100, 200)
    const other = { ...plan, eventId: 'other' }
    const rows = [plan, plan, other].map((block, i) => ({ rowId: String(i), plannedBlocks: [block] }))
    expect(locatePlanRows(plan, rows, rows)).toEqual({ kind: 'visible', ids: new Set(['0', '1']) })
    expect(locatePlanRows(plan, rows.slice(1), rows)).toEqual({ kind: 'visible', ids: new Set(['1']) })
    expect(locatePlanRows(plan, rows.slice(2), rows)).toEqual({ kind: 'filtered' })
    expect(locatePlanRows({ ...plan, startAt: 99 }, rows, rows)).toEqual({ kind: 'missing' })
    expect(locatePlanRows(plan, [], [])).toEqual({ kind: 'missing' })
  })

  it('replaces dates while retaining exact hours and exclusive midnight ends', () => {
    const d = (n: number, h = 0, m = 0) => +new Date(2026, 5, n, h, m)
    const dates = daySelection(d(20), d(18))
    for (const end of [0, 15]) {
      const selection = { rangeStart: d(15, 11, 15), rangeEnd: d(16, end), exact: true } as const
      const draft = replaceDraftDates(draftFor(selection), dates)
      expect(parseDraft(draft, selection).range).toEqual({
        rangeStart: d(18, 11, 15), rangeEnd: end ? d(20, end) : d(21), exact: true
      })
    }
    const selection = daySelection(d(15), d(16))
    expect(parseDraft(replaceDraftDates(draftFor(selection), dates), selection).range).toEqual(dates)
  })

  it('keeps exact times identically across sidebar re-anchor, top calendar, and direct Shift-extend', () => {
    const initial = parseTimeRange('2026-12-24T14:30', '2026-12-26T17:00')!
    const dec23 = +new Date(2026, 11, 23)
    const dec24 = +new Date(2026, 11, 24)
    const dec25 = +new Date(2026, 11, 25)
    const dec27 = +new Date(2026, 11, 27)
    const expectedReanchored = parseTimeRange('2026-12-23T14:30', '2026-12-25T17:00')!
    const expectedExtended = parseTimeRange('2026-12-24T14:30', '2026-12-27T17:00')!

    // Path 1: Wide sidebar single-clicks Dec 23 (opens full day), then Shift-clicks Dec 25.
    let preserved: PreservedExactRange | null = preserveExactOnDayOpen(initial, null, dec23)
    const openedDaySelection = daySelection(dec23, dec23)
    preserved = reconcilePreservedExact(openedDaySelection, preserved)
    const sidebarReanchored = applyPickedDates({
      compact: false,
      draft: draftFor(openedDaySelection),
      selection: openedDaySelection,
      preserved,
      dates: daySelection(dec23, dec25)
    })
    expect(sidebarReanchored.applied).toEqual(expectedReanchored)
    expect(draftFor(sidebarReanchored.applied!)).toEqual({
      exact: true, start: '2026-12-23', end: '2026-12-25', from: '14:30', to: '17:00'
    })

    // Path 2: Narrow top calendar opens with initial draft, previews Dec 23, Shift-clicks Dec 25, then applies.
    const compactPicked = applyPickedDates({
      compact: true,
      draft: draftFor(initial),
      selection: initial,
      preserved: null,
      dates: daySelection(dec23, dec25)
    })
    expect(compactPicked.applied).toBeNull()
    const compactApplied = parseDraft(compactPicked.draft, initial).range
    expect(compactApplied).toEqual(expectedReanchored)
    expect(sidebarReanchored.applied).toEqual(compactApplied)

    // Path 3: Wide sidebar Shift-extends directly from the original anchor Dec 24 to Dec 27.
    const sidebarExtended = applyPickedDates({
      compact: false,
      draft: draftFor(initial),
      selection: initial,
      preserved: null,
      dates: daySelection(dec24, dec27)
    })
    expect(sidebarExtended.applied).toEqual(expectedExtended)
    expect(draftFor(sidebarExtended.applied!)).toMatchObject({ exact: true, from: '14:30', to: '17:00' })
  })

  it('carries preserved exact times across repeated sidebar day picks and clears them on external navigation', () => {
    const initial = parseTimeRange('2026-12-24T14:30', '2026-12-27T00:00')!
    const dec22 = +new Date(2026, 11, 22)
    const dec23 = +new Date(2026, 11, 23)
    const dec24 = +new Date(2026, 11, 24)
    const dec25 = +new Date(2026, 11, 25)

    // Re-pick start date twice in sidebar (Dec 23 -> Dec 22), then Shift-click Dec 25.
    let preserved = preserveExactOnDayOpen(initial, null, dec23)
    const day23 = daySelection(dec23, dec23)
    preserved = reconcilePreservedExact(day23, preserved)
    preserved = preserveExactOnDayOpen(day23, preserved, dec22)
    const day22 = daySelection(dec22, dec22)
    preserved = reconcilePreservedExact(day22, preserved)
    const reanchored = applyPickedDates({
      compact: false,
      draft: draftFor(day22),
      selection: day22,
      preserved,
      dates: daySelection(dec22, dec25)
    })
    expect(reanchored.applied).toEqual(parseTimeRange('2026-12-22T14:30', '2026-12-26T00:00'))

    // External navigation (e.g., paging to Dec 24 or switching to a week) invalidates preserved exact times.
    const afterNextDay = reconcilePreservedExact(daySelection(dec24, dec24), preserved)
    expect(afterNextDay).toBeNull()
    const afterWeek = reconcilePreservedExact(daySelection(dec22, dec25), preserved)
    expect(afterWeek).toBeNull()
    const allDayAfterNav = applyPickedDates({
      compact: false,
      draft: draftFor(daySelection(dec24, dec24)),
      selection: daySelection(dec24, dec24),
      preserved: afterNextDay,
      dates: daySelection(dec24, dec25)
    })
    expect(allDayAfterNav.applied).toEqual(daySelection(dec24, dec25))
  })

  it('clarifies distinct single-click semantics for sidebar vs top mini calendar in both languages', async () => {
    const { MiniCalendar } = await vi.importActual<{ MiniCalendar: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/MiniCalendar'
    )
    const anchor = +new Date(2026, 11, 24)
    const render = (compact: boolean) => renderToStaticMarkup(createElement(MiniCalendar, {
      anchor, compact, today: anchor, selection: daySelection(anchor, anchor), events: [],
      automations: {}, emptyMessage: '', onRange: vi.fn(), onLocate: vi.fn(), onOpenDay: vi.fn()
    }))
    try {
      initializeLanguage('zh-CN', 'zh-CN')
      expect(render(false)).toContain('单击切到当日视图，拖动或按住 Shift 单击选择日期范围')
      expect(render(true)).toContain('单击预览当日并设为起点，拖动或按住 Shift 单击选择日期范围')
      initializeLanguage('en', 'en')
      expect(render(false)).toContain('Click to open that day. Drag or Shift-click to select a range.')
      expect(render(true)).toContain('Click to preview a day and set the start date. Drag or Shift-click to select a range.')
    } finally {
      initializeLanguage('system', 'zh-CN')
    }
  })

  it('includes both dates of a reverse drag across New Year', () => {
    const first = +new Date(2026, 11, 31, 12)
    const last = +new Date(2027, 0, 2, 8)
    const expected = { rangeStart: +new Date(2026, 11, 31), rangeEnd: +new Date(2027, 0, 3) }
    expect(daySelection(last, first)).toEqual(expected)
    expect(daySelection(first, last)).toEqual(expected)
  })

  it('clips long events, sorts all-day entries first and assigns midnight points only once', () => {
    const d = (day: number, hour = 0) => +new Date(2026, 5, day, hour)
    const allDay = event('All day', d(18), d(19), true)
    const spanning = event('Spanning', +new Date(1000, 0, 1), +new Date(9999, 11, 31))
    const overnight = event('Overnight', d(17, 23), d(18, 1))
    const midnight = event('Point', d(18), d(18))
    const events = Object.freeze([
      midnight, overnight, allDay, spanning,
      event('Before', d(16), d(17)), event('After', d(19), d(19))
    ])
    const index = indexCalendarDays(events, [new Date(d(17)), new Date(d(18))])
    expect(index.size).toBe(2)
    expect(index.get(d(17))).toEqual([spanning, overnight])
    expect(index.get(d(18))).toEqual([allDay, spanning, overnight, midnight])
    expect(indexCalendarDays(events, []).size).toBe(0)
  })

  it('uses local day boundaries through short and long daylight saving days', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    try {
      for (const [month, date, hours] of [[2, 8, 23], [10, 1, 25]]) {
        const start = +new Date(2026, month, date)
        const end = +new Date(2026, month, date + 1)
        expect(end - start).toBe(hours * 3600_000)
        expect(daySelection(start, start)).toEqual({ rangeStart: start, rangeEnd: end })
        const days = miniMonthDays(start)
        const item = event('Night', start - 1, end)
        const index = indexCalendarDays([item], days)
        expect([...index.keys()]).toEqual([+new Date(2026, month, date - 1), start])
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
