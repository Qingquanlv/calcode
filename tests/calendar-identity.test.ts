import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { mapRawEventToCalendarItem } from '../src/shared/calendar-events'

const item = (eventId: string) => mapRawEventToCalendarItem({
  eventId, title: 'Review', projectName: 'Core', startAt: 10, endAt: 20, calendarName: 'Office', calendarType: 'local'
})

describe('calendar event identity', () => {
  let db: AppCacheDb
  let dir: string | undefined
  afterEach(() => {
    db?.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('uses the fields on an event even if the title has no project prefix or does not change', () => {
    db = new AppCacheDb(':memory:')
    const event = item('meeting')
    db.mergeCalendarEventsCache(0, 100, [event])
    const key = db.getTaskKeyForEvent(event.eventId)!
    expect(db.getCalendarTask(key)).toMatchObject({ projectName: 'Core', taskTitle: 'Review' })
    db.addManualBinding(key, 'codex', 'one')
    db.mergeCalendarEventsCache(0, 100, [{ ...event, projectName: 'Web' }])
    expect(db.getCalendarTask(key)).toMatchObject({ projectName: 'Web', taskTitle: 'Review' })
    db.mergeCalendarEventsCache(0, 100, [{ ...event, projectName: null, title: 'Changed' }])
    expect(db.getCalendarTask(key)).toMatchObject({ projectName: 'Web', taskTitle: 'Changed' })
    expect(db.getBindingsForTask(key)).toEqual([{ tool: 'codex', sessionId: 'one', needsRebind: true }])
    db.mergeCalendarEventsCache(0, 100, [{ ...event, eventId: 'other' }])
    const next = db.getTaskKeyForEvent('other')!
    expect(next).not.toBe(key)
    expect(db.getBindingsForTask(next)).toEqual([])
  })

  it('does not suggest a project inferred from an unassigned bracketed title during a pull', () => {
    db = new AppCacheDb(':memory:')
    const literal = { ...item('mac'), title: '[UI] Header', projectName: null }
    db.mergeCalendarEventsCache(0, 100, [literal, item('work')])
    expect(db.listKnownProjectNames()).toEqual(['Core'])
    expect(db.getTaskKeyForEvent('mac')).toBeUndefined()
  })

  it('keeps separate occurrences and honors project metadata saved after a plain calendar draft', () => {
    db = new AppCacheDb(':memory:')
    const draft = db.createLocalCalendarEvent({ title: 'Review', startAt: 10, endAt: 20 })
    expect(db.listAllTasks()).toEqual([])
    db.upsertCalendarAutomation(draft.eventId, {
      projectId: null, projectName: 'Core', agentTool: null, autoCreateSession: false, createWorktree: false
    })
    expect(db.listAllTasks()).toMatchObject([{ projectName: 'Core', taskTitle: 'Review' }])
    const series = [10, 45].map(at => ({
      ...item('series::' + at), baseEventId: 'series', isRecurring: true, occurrenceAt: at,
      startAt: at, endAt: at + 10
    }))
    db.mergeCalendarEventsCache(0, 100, series)
    expect(new Set(db.listAllTasks().map(t => t.taskKey)).size).toBe(3)
    expect(db.listAllTasks().every(t => t.plannedBlocks.length === 1)).toBe(true)
  })

  it('retains the selected occurrence and its completion across restart without reindexing by title', () => {
    dir = mkdtempSync(join(tmpdir(), 'calendar-identity-'))
    const path = join(dir, 'app.sqlite')
    db = new AppCacheDb(path)
    db.mergeCalendarEventsCache(0, 100, [item('one'), item('two')])
    const a = db.getTaskKeyForEvent('one')!
    const b = db.getTaskKeyForEvent('two')!
    expect(a).not.toBe(b)
    db.addManualBinding(b, 'codex', 'selected')
    db.setLocalCompletion(b, 'codex', 'selected', 50)
    db.close()
    db = new AppCacheDb(path)
    expect(db.getTaskKeyForEvent('one')).toBe(a)
    expect(db.getTaskKeyForEvent('two')).toBe(b)
    expect(db.getBindingsForTask(a)).toEqual([])
    expect(db.getBindingsForTask(b)).toEqual([{ tool: 'codex', sessionId: 'selected' }])
    expect(db.getLocalCompletions()(b, 'codex', 'selected')).toBe(50)
  })

  it('repairs partially migrated AGY completions once without overwriting AGY or desktop records across restarts', () => {
    dir = mkdtempSync(join(tmpdir(), 'calendar-identity-'))
    const path = join(dir, 'app.sqlite')
    db = new AppCacheDb(path)
    db.mergeCalendarEventsCache(0, 100, [item('one'), item('two'), item('desktop')])
    for (const eventId of ['one', 'two']) {
      const key = db.getTaskKeyForEvent(eventId)!
      db.upsertCalendarAutomation(eventId, {
        projectId: null, agentTool: 'agy', autoCreateSession: false, createWorktree: false
      })
      db.updateCalendarAutomationRuntime(eventId, { status: 'created', createdSessionId: eventId })
      db.addManualBinding(key, 'agy', eventId)
      db.setLocalCompletion(key, 'antigravity', eventId, 50)
    }
    const first = db.getTaskKeyForEvent('one')!
    const second = db.getTaskKeyForEvent('two')!
    const desktop = db.getTaskKeyForEvent('desktop')!
    db.addManualBinding(second, 'antigravity', 'two')
    db.setLocalCompletion(second, 'agy', 'two', 80)
    db.setLocalCompletion(second, 'antigravity', 'sibling', 70)
    db.addManualBinding(desktop, 'antigravity', 'one')
    db.setLocalCompletion(desktop, 'antigravity', 'one', 60)
    db.close()

    // Simulate an already partially migrated DB from before legacy_antigravity existed.
    const legacy = new DatabaseSync(path)
    try {
      const rows = legacy.prepare(`
        SELECT task_key, tool, session_id, created_at, bound_event_id FROM task_session_bindings
      `).all() as Array<{
        task_key: string; tool: string; session_id: string; created_at: number; bound_event_id: string | null
      }>
      legacy.exec(`
        DROP TABLE task_session_bindings;
        CREATE TABLE task_session_bindings (
          task_key TEXT NOT NULL, tool TEXT NOT NULL, session_id TEXT NOT NULL,
          created_at INTEGER NOT NULL, bound_event_id TEXT, PRIMARY KEY (task_key, tool, session_id)
        );
      `)
      const insert = legacy.prepare('INSERT INTO task_session_bindings VALUES (?, ?, ?, ?, ?)')
      for (const row of rows) {
        insert.run(row.task_key, row.tool, row.session_id, row.created_at, row.bound_event_id)
      }
    } finally {
      legacy.close()
    }

    db = new AppCacheDb(path)
    const completedAt = db.getLocalCompletions()
    expect(completedAt(first, 'agy', 'one')).toBe(50)
    expect(db.getBindingsForTask(second)).toEqual([{ tool: 'agy', sessionId: 'two' }])
    expect(completedAt(second, 'agy', 'two')).toBe(80)
    expect(completedAt(first, 'antigravity', 'one')).toBeUndefined()
    expect(completedAt(second, 'antigravity', 'two')).toBeUndefined()
    expect(completedAt(second, 'antigravity', 'sibling')).toBe(70)
    expect(db.getBindingsForTask(desktop)).toEqual([{ tool: 'antigravity', sessionId: 'one' }])
    expect(completedAt(desktop, 'antigravity', 'one')).toBe(60)
    expect(completedAt(desktop, 'agy', 'one')).toBeUndefined()

    // Post-upgrade desktop bindings with the same session ID on the same task must survive restarts.
    db.addManualBinding(first, 'antigravity', 'one', 'one-desktop-sibling')
    db.setLocalCompletion(first, 'antigravity', 'one', 95)
    db.close()

    db = new AppCacheDb(path)
    expect(db.getBindingsForTask(first)).toEqual([
      { tool: 'agy', sessionId: 'one' },
      { tool: 'antigravity', sessionId: 'one', needsRebind: true }
    ])
    expect(db.getLocalCompletions()(first, 'agy', 'one')).toBe(50)
    expect(db.getLocalCompletions()(first, 'antigravity', 'one')).toBe(95)
  })
})
