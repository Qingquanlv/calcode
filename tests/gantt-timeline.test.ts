import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { generateTimeColumns, type TimeColumn } from '../src/renderer/src/utils/gantt-math'
import { setLanguagePreference } from '../src/shared/i18n'

afterEach(() => setLanguagePreference('system'))

async function renderGrid(columns: TimeColumn[], width: number) {
  const { GanttTimeline } = await vi.importActual<{ GanttTimeline: ComponentType<Record<string, unknown>> }>(
    '../src/renderer/src/components/GanttTimeline'
  )
  return renderToStaticMarkup(createElement(GanttTimeline, {
    groups: [{ hasHeader: true, groupKey: 'test', rows: [] }], collapsedProjects: new Set(),
    columns, totalWidthPx: width, viewportWidth: width, scrollLeft: 0,
    rangeStart: columns[0].startAt, rangeEnd: columns.at(-1)!.endAt, nowMs: 0
  }))
}

describe('Gantt timeline backdrop', () => {
  it('splits a short Friday night slot at midnight without moving the next minute tick', async () => {
    const start = +new Date(2026, 11, 18, 23, 58)
    const end = +new Date(2026, 11, 19, 0, 6)
    const columns = generateTimeColumns(start, end, 'day', start, 15)
    expect(columns.map(col => [col.label, col.isWeekend, col.isToday])).toEqual([
      ['23:58', false, true], ['00:00', true, false]
    ])
    expect(columns[0].subLabel).not.toBe(columns[1].subLabel)
    expect(columns[0].endAt).toBe(columns[1].startAt)
    const html = await renderGrid(columns, 800)
    expect(html).toContain('width:200px')
    expect(html).toMatch(/bg-\[#F2F3F5\]\/80[^>]*width:600px/)
    const zoomed = generateTimeColumns(start, end, 'day', start, 5)
    expect(zoomed.map(col => col.label)).toEqual(['23:58', '00:00', '00:03'])
  })

  it('retains five-minute spacing on both sides of a split tick in a dense grid', async () => {
    const start = +new Date(2026, 11, 18, 23, 58)
    const end = start + 6 * 3_600_000
    const columns = generateTimeColumns(start, end, 'day', start, 5)
    const html = await renderGrid(columns, 3600)
    expect(html).toContain('width:20px')
    expect(html).toMatch(/bg-\[#F2F3F5\]\/80[^>]*width:30px/)
    expect(html).toMatch(/bg-\[#F2F3F5\]\/80[^>]*width:3550px[^>]*49px 50px/)
    expect(html.match(/repeating-linear-gradient/g)?.length).toBeLessThanOrEqual(3)
  })

  it('leaves a tooltip instead of clipping time labels inside narrow fragments', async () => {
    const start = +new Date(2026, 11, 18, 23, 59)
    const end = start + 15 * 60_000
    const columns = generateTimeColumns(start, end, 'day', start, 15)
    const { GanttTimelineHeader } = await vi.importActual<{ GanttTimelineHeader: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/GanttTimeline'
    )
    const html = renderToStaticMarkup(createElement(GanttTimelineHeader, {
      columns, totalWidthPx: 300, viewportWidth: 300, rangeStart: start, rangeEnd: end, nowMs: 0
    }))
    expect(html).toContain('title="23:59')
    expect(html).not.toContain('>23:59</span>')
    expect(html).toContain('>00:00</span>')
  })

  it('does not mark a truncated month as today after the range ends', () => {
    const start = +new Date(2026, 0, 1)
    const end = +new Date(2026, 6, 5)
    expect(generateTimeColumns(start, end, 'month', end).at(-1)?.isToday).toBe(false)
    expect(generateTimeColumns(start, end, 'month', end - 1).at(-1)?.isToday).toBe(true)
  })

  it('keeps dense minute grids compact and shades only the weekend portion of a cross-day range', async () => {
    const friday = +new Date(2026, 11, 18, 20)
    const saturday = +new Date(2026, 11, 19, 12)
    const columns = generateTimeColumns(friday, saturday, 'day', friday, 1)
    const html = await renderGrid(columns, 9600)
    expect(html.match(/repeating-linear-gradient/g)).toHaveLength(2)
    expect(html).toMatch(/bg-\[#F2F3F5\]\/80[^>]*width:7200px/)
    expect(html).toContain('width:2400px')
  })

  it('does not treat a partial first day as the spacing of an entire multi-month grid', async () => {
    const start = +new Date(2026, 0, 1, 23, 30)
    const end = +new Date(2026, 2, 15)
    const columns = generateTimeColumns(start, end, 'month')
    const html = await renderGrid(columns, (end - start) / 60_000)
    expect(html).not.toContain('repeating-linear-gradient')
    expect(html).toContain('width:30px')
    expect(html).toContain('width:1440px')
    const march8 = (+new Date(2026, 2, 9) - +new Date(2026, 2, 8)) / 60_000
    expect(html).toContain(`width:${march8}px`)
  })

  it.each([
    ['en', 'Dec 19', 'Dec 2026'],
    ['zh-CN', '12月19日', '2026年12月']
  ] as const)('formats cross-day, weekly and monthly dates in %s', (locale, day, month) => {
    setLanguagePreference(locale)
    const start = +new Date(2026, 11, 19, 23)
    const next = +new Date(2026, 11, 20, 1)
    expect(generateTimeColumns(start, next, 'day')[0].subLabel).toBe(day)
    expect(generateTimeColumns(start, next, 'week')[0].label).toBe(day)
    expect(generateTimeColumns(start, +new Date(2027, 6, 1), 'month')[0].label).toBe(month)
  })
})
