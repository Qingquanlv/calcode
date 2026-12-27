import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import * as calendarCache from '../src/shared/calendar-cache'
import { setLanguagePreference } from '../src/shared/i18n'
import type { CalendarEventItem } from '../src/shared/types'
import { layoutDayTimedEvents } from '../src/renderer/src/utils/calendar-layout'
import { computeCalendarRange } from '../src/renderer/src/utils/calendar-range'

const DAY_START = new Date(2026, 11, 18, 0, 0, 0, 0).getTime()

function makeEvent(
  id: string,
  startH: number,
  startM: number,
  endH: number,
  endM: number
): CalendarEventItem {
  const startAt = new Date(2026, 11, 18, startH, startM, 0, 0).getTime()
  const endAt = new Date(2026, 11, 18, endH, endM, 0, 0).getTime()
  return {
    eventId: id,
    baseEventId: id,
    title: id,
    projectName: null,
    calendarName: 'Work',
    calendarType: 'local',
    isReadOnly: false,
    isRecurring: false,
    allDay: false,
    startAt,
    endAt,
    notes: ''
  }
}

it('keeps compact titles discoverable and timed actions keyboard accessible', async ({ onTestFinished }) => {
  const { CalendarView } = await vi.importActual<{ CalendarView: ComponentType<Record<string, unknown>> }>(
    '../src/renderer/src/components/CalendarView'
  )
  const projectName = 'long-project-name-that-would-crowd-out-the-title'
  const allDay = { ...makeEvent('Planning', 0, 0, 23, 59), projectName, allDay: true }
  const timed = { ...makeEvent('Review', 10, 0, 10, 30), projectName }
  const cache = vi.spyOn(calendarCache, 'applyPendingOpsToEvents').mockReturnValue([allDay, timed])
  setLanguagePreference('zh-CN')
  onTestFinished(() => {
    cache.mockRestore()
    setLanguagePreference('system')
  })
  const render = (mode: 'week' | 'month') => renderToStaticMarkup(createElement(CalendarView, {
    sidebar: null, nowMs: DAY_START, anchorMs: DAY_START, range: computeCalendarRange(DAY_START, mode),
    calendarPullDecision: 'skipped', onCalendarPullDecision: vi.fn(), shortcutsDisabled: false,
    onBoardChanged: vi.fn(), onNavigate: vi.fn(), onSync: vi.fn(), onToast: vi.fn(),
    onAttachEventToChat: vi.fn(), onOpenSubsession: vi.fn(), onJumpToGantt: vi.fn()
  }))
  const week = render('week')
  expect(week).toContain('aria-label="新建日程"')
  expect(week).toContain('aria-label="查看日历快捷键"')
  for (const html of [week, render('month')]) {
    expect(html).toContain(`title="[${projectName}] Planning"`)
    expect(html).toContain('aria-label="Planning"')
  }
  const toolbar = week.match(/data-calendar-card-actions[^>]*>/)?.[0]
  expect(toolbar).not.toContain('/event:overflow-x-auto')
  expect(toolbar).toContain('group-hover:overflow-x-auto')
  expect(toolbar).toContain('group-focus-within:overflow-x-auto')
  const actions = week.match(/data-calendar-card-actions[^>]*>(.*?)<\/div>/s)?.[1] ?? ''
  for (const label of ['引入到主会话', '打开子会话', '在甘特图中查看', '编辑日程 Review']) {
    const button = actions.match(/<button\b[^>]*>/g)?.find((item) => item.includes(`aria-label="${label}"`))
    expect(button).toContain('group-focus-within:opacity-100')
    expect(button).not.toMatch(/tabindex="-1"|\bhidden\b/i)
  }
})

describe('layoutDayTimedEvents (macOS Calendar cascading overlap layout)', () => {
  it('cascades a later overlapping event on top of a long background event without squashing either to half width', () => {
    const events = [
      makeEvent('long-bg', 7, 0, 18, 55),
      makeEvent('later', 11, 45, 13, 0)
    ]
    const layout = layoutDayTimedEvents(events, DAY_START)
    const byId = new Map(layout.map((p) => [p.event.eventId, p]))

    expect(byId.get('long-bg')).toMatchObject({ leftPct: 0, widthPct: 100, indentLevel: 0 })
    expect(byId.get('later')).toMatchObject({ leftPct: 0, widthPct: 100, indentLevel: 1 })
    expect(byId.get('later')!.zIndex).toBeGreaterThan(byId.get('long-bg')!.zIndex)
  })

  it('splits simultaneous events (<25m apart) side-by-side so title headers never collide', () => {
    const events = [
      makeEvent('a', 10, 0, 12, 0),
      makeEvent('b', 10, 10, 11, 30)
    ]
    const layout = layoutDayTimedEvents(events, DAY_START)
    const byId = new Map(layout.map((p) => [p.event.eventId, p]))

    expect(byId.get('a')).toMatchObject({ leftPct: 0, widthPct: 50, indentLevel: 0 })
    expect(byId.get('b')).toMatchObject({ leftPct: 50, widthPct: 50, indentLevel: 0 })
  })

  it('matches macOS Calendar layered layout on a busy multi-overlap day instead of 1/N narrow slivers', () => {
    const events = [
      makeEvent('gantt', 7, 0, 18, 55),
      makeEvent('docker', 11, 45, 20, 30),
      makeEvent('fda-deep', 11, 45, 16, 15),
      makeEvent('fda-test', 12, 15, 19, 15),
      makeEvent('hsbc', 14, 15, 14, 35),
      makeEvent('grok', 14, 15, 14, 35),
      makeEvent('fda-fail', 14, 15, 19, 55),
      makeEvent('fda-retro', 14, 45, 21, 15)
    ]
    const layout = layoutDayTimedEvents(events, DAY_START)
    const byId = new Map(layout.map((p) => [p.event.eventId, p]))

    // 07:00 background stays full width!
    expect(byId.get('gantt')).toMatchObject({ leftPct: 0, widthPct: 100, indentLevel: 0 })

    // 11:45 simultaneous pair splits 50/50; left column indents past gantt's bar, right starts cleanly at 50%
    expect(byId.get('docker')).toMatchObject({ leftPct: 0, widthPct: 50, indentLevel: 1 })
    expect(byId.get('fda-deep')).toMatchObject({ leftPct: 50, widthPct: 50, indentLevel: 0 })

    // 12:15 cascades cleanly on top of fda-deep (50% wide, NOT 12.5%!)
    expect(byId.get('fda-test')).toMatchObject({ leftPct: 50, widthPct: 50, indentLevel: 1 })
    expect(byId.get('fda-test')!.zIndex).toBeGreaterThan(byId.get('fda-deep')!.zIndex)

    // No event is ever crushed into a tiny 1/8 sliver
    for (const item of layout) {
      expect(item.widthPct).toBeGreaterThanOrEqual(25)
      expect(item.indentLevel).toBeLessThanOrEqual(4)
    }
  })

  it('reuses a newly freed column at indentLevel 0 before stacking deeper', () => {
    const events = [
      makeEvent('left-long', 9, 0, 12, 0),
      makeEvent('right-short', 9, 0, 9, 45),
      makeEvent('right-next', 10, 0, 11, 0)
    ]
    const layout = layoutDayTimedEvents(events, DAY_START)
    const byId = new Map(layout.map((p) => [p.event.eventId, p]))

    expect(byId.get('left-long')).toMatchObject({ leftPct: 0, widthPct: 50, indentLevel: 0 })
    expect(byId.get('right-short')).toMatchObject({ leftPct: 50, widthPct: 50, indentLevel: 0 })
    expect(byId.get('right-next')).toMatchObject({ leftPct: 50, widthPct: 50, indentLevel: 0 })
  })

  it('keeps disjoint clusters independent at full width', () => {
    const events = [
      makeEvent('morning', 8, 0, 9, 0),
      makeEvent('afternoon', 14, 0, 15, 0)
    ]
    const layout = layoutDayTimedEvents(events, DAY_START)
    expect(layout.every((p) => p.leftPct === 0 && p.widthPct === 100 && p.indentLevel === 0)).toBe(true)
  })
})
