import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { CalendarEventItem } from '../src/shared/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import { saveCalendarDrafts } from '../src/main/services/calendar-sync'
import { writableCalendarTargets } from '../src/shared/calendar-events'
import {
  filterEventsInRange,
  applyPendingOpsToEvents,
  mergeRangeEventsIntoCache
} from '../src/shared/calendar-cache'

function makeEvent(
  eventId: string,
  startAt: number,
  endAt: number,
  title = '测试日程'
): CalendarEventItem {
  return {
    eventId,
    baseEventId: eventId,
    title,
    projectName: null,
    calendarName: '工作',
    calendarType: 'local',
    startAt,
    endAt,
    allDay: false,
    notes: '',
    isRecurring: false,
    isReadOnly: false
  }
}

describe('local calendar cache helpers', () => {
  it.each([
    [2, 7, 71], [9, 31, 73]
  ])('keeps three all-day dates across DST from month index %i, day %i', (month, day, hours) => {
    const db = new AppCacheDb(':memory:')
    const range = () => ({ startAt: +new Date(2026, month, day), endAt: +new Date(2026, month, day + 3) })
    try {
      vi.stubEnv('TZ', 'Asia/Shanghai')
      const input = { title: 'Draft', projectName: 'Work', allDay: true, ...range() }
      const timed = { ...input, title: 'Timed', allDay: false, projectName: '' }
      saveCalendarDrafts(db, [], [
        { kind: 'create', tempId: 'local-day', input },
        { kind: 'create', tempId: 'local-timed', input: timed }
      ])
      vi.stubEnv('TZ', 'America/Los_Angeles')
      const { startAt, endAt } = range()
      expect(endAt - startAt).toBe(hours * 3600_000)
      const ops = db.getLocalCalendarCache().pendingOps
      expect(ops[0].input).toEqual({ ...input, startAt, endAt })
      expect(ops[1].input).toEqual(timed)
      expect(db.listGanttPlans()).toMatchObject([{ startAt, endAt, allDay: true }])
      expect(db.listTasksInWindow(endAt - 1000, endAt)).toMatchObject([{ plannedBlocks: [{ startAt, endAt }] }])
      saveCalendarDrafts(db, ops, [
        { kind: 'create', tempId: 'local-day', input: { ...input, title: 'Edited', startAt, endAt } }, ops[1]
      ])
      vi.stubEnv('TZ', 'Asia/Shanghai')
      expect(db.getLocalCalendarCache().pendingOps[0].input).toEqual({ ...input, title: 'Edited' })
      expect(db.listGanttPlans()).toMatchObject([range()])
    } finally {
      vi.unstubAllEnvs()
      db.close()
    }
  })

  it('preserves the next page when pulling a range ending at an instant event', () => {
    const events = [makeEvent('inside', 20, 20), makeEvent('next', 30, 30)]
    expect(filterEventsInRange(events, 20, 30)).toEqual([events[0]])
    expect(mergeRangeEventsIntoCache(events, 20, 30, [])).toEqual([events[1]])
  })

  it('preserves literal title text and explicit project selection in a pending create', () => {
    const [draft] = applyPendingOpsToEvents([], [{
      kind: 'create', tempId: 'local-1',
      input: { title: '[UI] Header', projectName: 'UI', calendarName: 'Work', startAt: 10, endAt: 20 }
    }], [], 'System')
    expect(draft).toMatchObject({ title: '[UI] Header', projectName: 'UI', calendarName: 'Work' })
  })

  it('keeps implicit targets unnamed through edits and rejects ambiguous explicit choices', () => {
    const work = { name: 'Work', type: 'local', allowsModifications: true, isDefault: true }
    const calendars = [
      work, { ...work, allowsModifications: false, isDefault: false },
      { ...work, name: 'Work ', isDefault: false }, { ...work, name: '', isDefault: false }
    ]
    expect(writableCalendarTargets(calendars).map(c => c.name)).toEqual(['Work '])
    const cache = new AppCacheDb(':memory:')
    try {
      cache.mergeCalendarEventsCache(0, 100, [], { calendars, defaultCalendarName: 'Work' })
      const item = cache.createLocalCalendarEvent({ title: 'Test', startAt: 10, endAt: 20 })
      expect(item.calendarName).toBe('')
      cache.updateLocalCalendarEvent({ eventId: item.eventId, title: 'Edited', startAt: 20, endAt: 30 })
      expect(cache.getLocalCalendarCache().pendingOps[0].input).not.toHaveProperty('calendarName')
    } finally {
      cache.close()
    }
  })

  it('merges freshly fetched range into cache while preserving out-of-range cached events', () => {
    const week1Ev = makeEvent('w1-1', 1000, 2000, '上周日程')
    const week2Old = makeEvent('w2-old', 5000, 6000, '本周旧日程')
    const week2New = makeEvent('w2-new', 5500, 6500, '本周新日程')
    const week3Ev = makeEvent('w3-1', 9000, 10000, '下周日程')

    const merged = mergeRangeEventsIntoCache(
      [week1Ev, week2Old, week3Ev],
      4000,
      8000,
      [week2New]
    )

    expect(merged.map((e) => e.eventId)).toEqual(['w1-1', 'w2-new', 'w3-1'])
    expect(filterEventsInRange(merged, 4000, 8000).map((e) => e.eventId)).toEqual(['w2-new'])
    expect(filterEventsInRange(merged, 0, 3000).map((e) => e.eventId)).toEqual(['w1-1'])
  })

  it('persists, merges, and checks overall emptiness in SQLite AppCacheDb', () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-cal-sqlite-'))
    const db = new AppCacheDb(join(dir, 'cache.sqlite'))
    try {
      expect(db.getEffectiveCalendarEvents()).toHaveLength(0)
      expect(db.getLocalCalendarCache().events).toEqual([])

      const week1Ev = makeEvent('w1-1', 1000, 2000, '上周日程')
      const week2Old = makeEvent('w2-old', 5000, 6000, '本周旧日程')
      const week2New = makeEvent('w2-new', 5500, 6500, '本周新日程')

      db.saveLocalCalendarCache({
        events: [week1Ev, week2Old],
        calendars: [{ name: '工作', type: 'local', allowsModifications: true, color: '#3370FF' }],
        defaultCalendarName: '工作',
        pendingOps: [],
        updatedAt: 10_000
      })

      expect(db.getEffectiveCalendarEvents()).toHaveLength(2)
      const loaded = db.getLocalCalendarCache()
      expect(loaded.events.map((e) => e.eventId)).toEqual(['w1-1', 'w2-old'])
      expect(loaded.defaultCalendarName).toBe('工作')

      // Merge new week 2 range while preserving week 1 in SQLite
      const merged = db.mergeCalendarEventsCache(4000, 8000, [week2New])
      expect(merged.events.map((e) => e.eventId)).toEqual(['w1-1', 'w2-new'])

      // Re-reading from SQLite confirms durability
      const reloaded = db.getLocalCalendarCache()
      expect(reloaded.events.map((e) => e.eventId)).toEqual(['w1-1', 'w2-new'])

      // Deleting all events via pendingOps reports empty overall
      db.saveLocalCalendarCache({
        ...reloaded,
        pendingOps: [
          { kind: 'delete', eventId: 'w1-1', input: { eventId: 'w1-1' } },
          { kind: 'delete', eventId: 'w2-new', input: { eventId: 'w2-new' } }
        ]
      })
      expect(db.getEffectiveCalendarEvents()).toHaveLength(0)
    } finally {
      db.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

it('scopes calendar reads without losing local edits or an out-of-scope series deletion anchor', () => {
  const db = new AppCacheDb(':memory:')
  try {
    const series = ['anchor', 'later'].map((id, i) => ({
      ...makeEvent(id, 10 + i, 11 + i), baseEventId: 'series', isRecurring: true
    }))
    const input = { title: 'Edited', startAt: 20, endAt: 30 }
    db.saveLocalCalendarCache({
      calendars: [], defaultCalendarName: 'Work', updatedAt: 1,
      events: [...series, makeEvent('update', 2, 3), makeEvent('unrelated', 3, 4)],
      pendingOps: [
        { kind: 'update', eventId: 'update', input: { ...input, eventId: 'update' } },
        { kind: 'create', tempId: 'draft', input },
        { kind: 'create', tempId: 'hidden', input }
      ]
    })
    const ids = new Set(['later', 'update', 'draft'])
    const read = () => db.getEffectiveCalendarEvents(ids)
    expect(read()).toEqual(db.getEffectiveCalendarEvents().filter(ev => ids.has(ev.eventId)))
    expect(read().map(ev => ev.title)).toEqual(['Edited', '测试日程', 'Edited'])
    const local = db.getLocalCalendarCache()
    local.pendingOps.push({ kind: 'delete', eventId: 'anchor', input: { eventId: 'anchor', span: 'futureEvents' } })
    db.saveLocalCalendarCache(local)
    expect(read().map(ev => ev.eventId)).toEqual(['update', 'draft'])
    expect(db.getEffectiveCalendarEvents(new Set())).toEqual([])
  } finally {
    db.close()
  }
})

it('selects scheduled work, active runs and session history without mixing tools or dropping closed receipts', () => {
  const db = new AppCacheDb(':memory:')
  try {
    const config = { projectId: null, agentTool: 'codex' as const, autoCreateSession: false, createWorktree: false }
    for (const eventId of ['manual', 'scheduled', 'preparing', 'closed', 'live', 'other']) {
      db.upsertCalendarAutomation(eventId, {
        ...config, agentTool: eventId === 'other' ? 'opencode' : 'codex', autoCreateSession: eventId === 'scheduled'
      })
    }
    db.updateCalendarAutomationRuntime('preparing', { status: 'preparing' })
    for (const eventId of ['closed', 'live', 'other']) {
      db.updateCalendarAutomationRuntime(eventId, {
        status: 'created', createdSessionId: 'same', activeRunId: eventId,
        runState: eventId === 'closed' ? 'completed' : 'running'
      })
    }
    const ids = (items: { eventId: string }[]) => items.map(a => a.eventId).sort()
    expect(ids(db.listCalendarAutomations({ includeOpen: 'schedule' }))).toEqual(['preparing', 'scheduled'])
    expect(ids(db.listCalendarAutomations({ includeOpen: 'runs' }))).toEqual(['live', 'other'])
    expect(ids(db.listCalendarAutomationsForSession('codex', 'same'))).toEqual(['closed', 'live'])
    expect(ids(db.listCalendarAutomations({ eventIds: ['closed', 'live'], includeOpen: 'sessions' })))
      .toEqual(['closed', 'live', 'other'])
  } finally {
    db.close()
  }
})
