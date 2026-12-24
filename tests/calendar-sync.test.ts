import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { pushCalendarChanges, saveCalendarDrafts } from '../src/main/services/calendar-sync'
import type { CalendarEventItem, PendingCalendarOp } from '../src/shared/types'

const input = { projectName: 'P', title: 'Task', startAt: 1000, endAt: 2000 }
function remote(eventId: string): CalendarEventItem {
  return {
    ...input, eventId, baseEventId: eventId,
    calendarName: 'Work', calendarType: 'local', allDay: false, notes: '', isRecurring: false
  }
}

describe('calendar sync against local drafts', () => {
  let db: AppCacheDb
  beforeEach(() => { db = new AppCacheDb(':memory:') })
  afterEach(() => db.close())

  it('keeps pending edits visible after a pull omits the original event', () => {
    db.mergeCalendarEventsCache(0, 3000, [remote('saved'), remote('old')])
    db.updateLocalCalendarEvent({ ...input, eventId: 'saved', title: 'New title' })
    db.createLocalCalendarEvent({ ...input, startAt: 5000, endAt: 7000 })
    db.mergeCalendarEventsCache(0, 3000, [remote('new')])
    expect(db.getLocalCalendarCache().pendingOps).toHaveLength(2)
    expect(db.getEffectiveCalendarEvents().map(ev => ev.title).sort()).toEqual(['New title', 'Task', 'Task'])
    expect(db.getEffectiveCalendarEvents().some(ev => ev.eventId === 'old')).toBe(false)
  })

  it('applies only changed drafts and rejects overwriting newer changes to the same event', () => {
    const draft = db.createLocalCalendarEvent(input)
    const before = db.getLocalCalendarCache().pendingOps
    const second = db.createLocalCalendarEvent({ ...input, title: 'Added by chat' })
    const after: PendingCalendarOp[] = [
      { kind: 'create', tempId: draft.eventId, input: { ...input, title: 'UI edit' } }
    ]
    saveCalendarDrafts(db, before, after)
    expect(db.getEffectiveCalendarEvents().map(ev => ev.title)).toEqual(['UI edit', 'Added by chat'])
    expect(() => saveCalendarDrafts(db, before, [])).toThrow('其他位置')
    saveCalendarDrafts(db, after, [])
    expect(db.getEffectiveCalendarEvents().map(e => e.eventId)).toEqual([second.eventId])
  })

  it('does not accept a stale editor update after a pull removed the event', () => {
    db.mergeCalendarEventsCache(0, 3000, [remote('old')])
    db.mergeCalendarEventsCache(0, 3000, [])
    expect(() => saveCalendarDrafts(db, [], [
      { kind: 'update', eventId: 'old', input: { ...input, eventId: 'old' } }
    ])).toThrow('刷新')
    expect(db.getLocalCalendarCache().pendingOps).toEqual([])
  })

  it('acknowledges successful writes before retry and retains only failed operations', async () => {
    db.createLocalCalendarEvent(input)
    const second = db.createLocalCalendarEvent({ ...input, title: 'Retry' })
    const requested = db.getLocalCalendarCache().pendingOps
    const write = vi.fn().mockResolvedValueOnce(remote('real')).mockRejectedValueOnce(new Error('Denied'))
    expect(await pushCalendarChanges(db, requested, write)).toEqual({ succeeded: 1, errors: ['Denied'] })
    expect(db.getLocalCalendarCache().pendingOps).toEqual([requested[1]])
    expect(db.getEffectiveCalendarEvents().map(e => e.eventId)).toEqual(['real', second.eventId])
    write.mockResolvedValueOnce(remote('real-2'))
    await pushCalendarChanges(db, requested, write)
    expect(write).toHaveBeenCalledTimes(3)
    expect(db.getLocalCalendarCache().pendingOps).toEqual([])
    expect(db.listAllTasks().flatMap(t => t.plannedBlocks.map(b => b.eventId)).sort()).toEqual(['real', 'real-2'])
  })

  it.each(['automation', 'block'])('does not merge a launch or binding into a conflicting %s', async conflict => {
    const config = { projectId: null, agentTool: 'codex' as const, autoCreateSession: true, createWorktree: false }
    if (conflict === 'automation') db.upsertCalendarAutomation('taken', config)
    else db.mergeCalendarEventsCache(0, 3000, [remote('taken')])
    const draft = db.createLocalCalendarEvent(input)
    db.upsertCalendarAutomation(draft.eventId, config)
    db.updateCalendarAutomationRuntime(draft.eventId, { status: 'created', createdSessionId: 'own' })
    const key = db.getTaskKeyForEvent(draft.eventId)!
    db.addManualBinding(key, 'codex', 'own')
    const requested = db.getLocalCalendarCache().pendingOps
    const write = vi.fn(async () => remote('taken'))
    const result = await pushCalendarChanges(db, requested, write)
    expect(result.succeeded).toBe(1)
    expect(result.errors[0]).toContain('已被占用')
    expect(db.getCalendarAutomation('taken')?.createdSessionId).toBeFalsy()
    expect(db.getCalendarAutomation(draft.eventId)?.createdSessionId).toBe('own')
    expect(db.getCalendarTask(key)?.plannedBlocks).toEqual([])
    expect(db.getTaskKeyForEvent('taken')).not.toBe(key)
    expect(db.getLocalCalendarCache().pendingOps).toEqual([])
    await pushCalendarChanges(db, requested, write)
    expect(write).toHaveBeenCalledTimes(1)
  })

  it('keeps the local project and binding on a push and pull, then honors an explicit unlink', async () => {
    const title = '[P] Task'
    const draft = db.createLocalCalendarEvent({ ...input, title })
    const taskKey = db.getTaskKeyForEvent(draft.eventId)!
    db.addManualBinding(taskKey, 'codex', 'only-this-event')
    const saved = { ...remote('real'), title }
    await pushCalendarChanges(db, db.getLocalCalendarCache().pendingOps, async () => saved)
    const renamed = { ...saved, title: '[API] New name', projectName: null }
    db.mergeCalendarEventsCache(0, 3000, [renamed, { ...renamed, eventId: 'other', baseEventId: 'other' }])
    expect(db.getTaskKeyForEvent('real')).toBe(taskKey)
    expect(db.getTaskKeyForEvent('other')).toBeUndefined()
    expect(db.getCalendarTask(taskKey)).toMatchObject({ projectName: 'P', taskTitle: renamed.title })
    expect(db.getBindingsForTask(taskKey)).toEqual([{ tool: 'codex', sessionId: 'only-this-event' }])
    db.updateLocalCalendarEvent({ ...input, eventId: 'real', projectName: '', title: renamed.title })
    await pushCalendarChanges(db, db.getLocalCalendarCache().pendingOps, async () => renamed)
    db.mergeCalendarEventsCache(0, 3000, [renamed])
    expect(db.getEffectiveCalendarEvents()).toMatchObject([{ title: renamed.title, projectName: null }])
    expect(db.getTaskKeyForEvent('real')).toBeUndefined()
  })

  it('retains the project across a gap between pulls of the original and destination weeks', async () => {
    db.createLocalCalendarEvent(input)
    await pushCalendarChanges(db, db.getLocalCalendarCache().pendingOps, async () => remote('moved'))
    db.mergeCalendarEventsCache(0, 3000, [])
    expect(db.getEffectiveCalendarEvents()).toHaveLength(0)
    const moved = { ...remote('moved'), projectName: null, startAt: 4000, endAt: 5000 }
    db.mergeCalendarEventsCache(3000, 6000, [moved, { ...moved, eventId: 'other', baseEventId: 'other' }])
    expect(db.getEffectiveCalendarEvents().find(e => e.eventId === 'moved')?.projectName).toBe('P')
    expect(db.getTaskKeyForEvent('other')).toBeUndefined()
    expect(db.getCalendarAutomation('moved')?.autoCreateSession).toBe(false)
    db.updateLocalCalendarEvent({ ...moved, projectName: '' })
    expect(db.getTaskKeyForEvent('moved')).toBeUndefined()
  })

  it('maps a new edit during creation to the real ID and does not push unrelated changes', async () => {
    const draft = db.createLocalCalendarEvent(input)
    await pushCalendarChanges(db, db.getLocalCalendarCache().pendingOps, async () => {
      db.updateLocalCalendarEvent({ ...input, eventId: draft.eventId, title: 'Changed while saving' })
      db.createLocalCalendarEvent({ ...input, title: 'Later' })
      return remote('real')
    })
    expect(db.getEffectiveCalendarEvents().map(e => e.title)).toEqual(['Changed while saving', 'Later'])
    expect(db.getLocalCalendarCache().pendingOps).toContainEqual(expect.objectContaining({
      kind: 'update', eventId: 'real', input: expect.objectContaining({ eventId: 'real' })
    }))
  })

  it('remaps a newer edit hidden under a deletion while an earlier update is being pushed', async () => {
    db.mergeCalendarEventsCache(0, 3000, [remote('old')])
    db.updateLocalCalendarEvent({ ...input, eventId: 'old', title: 'Pushed' })
    await pushCalendarChanges(db, db.getLocalCalendarCache().pendingOps, async () => {
      db.updateLocalCalendarEvent({ ...input, eventId: 'old', title: 'Newer' })
      db.deleteLocalCalendarEvent({ eventId: 'old' })
      return { ...remote('new'), title: 'Pushed' }
    })
    db.restoreDeletedLocalCalendarEvent('new')
    expect(db.getLocalCalendarCache().pendingOps).toMatchObject([
      { kind: 'update', eventId: 'new', input: { title: 'Newer', eventId: 'new', baseEventId: 'new' } }
    ])
  })

  it('persists remote update and delete results even if no further pull occurs', async () => {
    db.mergeCalendarEventsCache(0, 3000, [remote('a'), remote('b')])
    db.updateLocalCalendarEvent({ ...input, eventId: 'a', startAt: 4000, endAt: 5000 })
    db.deleteLocalCalendarEvent({ eventId: 'b' })
    await pushCalendarChanges(db, db.getLocalCalendarCache().pendingOps,
      async op => op.kind === 'delete' ? null : { ...remote('a'), startAt: 4000, endAt: 5000 })
    expect(db.getLocalCalendarCache().pendingOps).toEqual([])
    expect(db.getEffectiveCalendarEvents()).toEqual([expect.objectContaining({ eventId: 'a', startAt: 4000 })])
  })

  it('hides later occurrences from automation and the board on a series delete, including after push', async () => {
    const occurrence = (at: number) => ({
      ...remote('series::' + at), baseEventId: 'series', isRecurring: true, occurrenceAt: at,
      startAt: at, endAt: at + 20
    })
    const earlier = occurrence(100)
    const target = occurrence(200)
    const later = { ...occurrence(300), startAt: 50, endAt: 70 }
    db.mergeCalendarEventsCache(0, 500, [earlier, target, later, remote('other')])
    const deletion = {
      eventId: target.eventId, baseEventId: 'series', occurrenceAt: 200, span: 'futureEvents' as const
    }
    db.deleteLocalCalendarEvent(deletion)
    expect(db.getEffectiveCalendarEvents().map(e => e.eventId)).toEqual([earlier.eventId, 'other'])
    db.restoreDeletedLocalCalendarEvent(target.eventId)
    expect(db.getEffectiveCalendarEvents()).toHaveLength(4)
    db.deleteLocalCalendarEvent(deletion)
    // An additional range may be pulled before the user pushes.
    db.mergeCalendarEventsCache(400, 500, [occurrence(400)])
    expect(db.listAllTasks().flatMap(t => t.plannedBlocks.map(b => b.eventId)).sort()).toEqual(['other', earlier.eventId])
    const write = vi.fn().mockResolvedValue(null)
    await pushCalendarChanges(db, db.getLocalCalendarCache().pendingOps, write)
    expect(write).toHaveBeenCalledOnce()
    expect(db.getLocalCalendarCache().events.map(e => e.eventId)).toEqual([earlier.eventId, 'other'])
    expect(db.getEffectiveCalendarEvents().map(e => e.eventId)).toEqual([earlier.eventId, 'other'])
  })

  it('prevents a series deletion from silently consuming a later unsynced update', () => {
    const events = [100, 200].map(at => ({
      ...remote('series::' + at), baseEventId: 'series', isRecurring: true, occurrenceAt: at
    }))
    db.mergeCalendarEventsCache(0, 3000, events)
    db.updateLocalCalendarEvent({ ...input, eventId: events[1].eventId, title: 'Edited' })
    const previous = db.getLocalCalendarCache().pendingOps
    const deletion = { eventId: events[0].eventId, span: 'futureEvents' as const }
    expect(() => db.deleteLocalCalendarEvent(deletion)).toThrow('待推送')
    expect(() => saveCalendarDrafts(db, previous, [
      ...previous, { kind: 'delete', eventId: deletion.eventId, input: deletion }
    ])).toThrow('待推送')
    expect(db.getLocalCalendarCache().pendingOps).toEqual(previous)
    expect(db.getEffectiveCalendarEvents()).toHaveLength(2)
  })

  it.each(['update', 'delete'] as const)('keeps an undo while an %s is in flight', async kind => {
    const original = kind === 'delete'
      ? { title: '[UI] Task', projectName: null }
      : { title: 'Task', projectName: 'P' }
    db.mergeCalendarEventsCache(0, 3000, [{ ...remote('a'), ...original }])
    if (kind === 'update') db.updateLocalCalendarEvent({ ...input, title: 'Moved', eventId: 'a' })
    else db.deleteLocalCalendarEvent({ eventId: 'a' })
    const requested = db.getLocalCalendarCache().pendingOps
    await pushCalendarChanges(db, requested, async () => {
      saveCalendarDrafts(db, requested, [])
      return kind === 'update'
        ? { ...remote('a'), title: 'Moved' }
        : null
    })
    expect(db.getEffectiveCalendarEvents()).toMatchObject([original])
    expect(db.getLocalCalendarCache().pendingOps[0].kind).toBe(kind === 'delete' ? 'create' : 'update')
  })
})
