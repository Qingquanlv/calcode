import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { rescheduleCalendarEventAtomic } from '../src/main/services/calendar-sync'
import { WorkTaskService } from '../src/main/services/work-task-service'

describe('scheduling an existing task', () => {
  const startAt = Date.UTC(2026, 11, 29, 1)
  const input = { taskKey: 'original', startAt, endAt: startAt + 3600000 }
  let cache: AppCacheDb
  let service: WorkTaskService

  beforeEach(() => {
    cache = new AppCacheDb(':memory:')
    service = new WorkTaskService({ cache, getDefaultWriteCalendar: () => 'Work' })
    cache.upsertCalendarTasks(
      ['original', 'other'].map((taskKey) => ({
        taskKey,
        taskTitle: 'Review',
        projectName: '',
        updatedAt: startAt,
        plannedBlocks: []
      }))
    )
  })
  afterEach(() => cache.close())

  it('indexes a standalone scheduled task without promoting ordinary calendar events', () => {
    const times = { startAt, endAt: input.endAt }
    const plain = cache.createLocalCalendarEvent({ ...times, title: 'Calendar only', allDay: false })
    const { event } = service.createScheduledTask({ ...times, title: 'Standalone', priority: 'P0' })
    expect(cache.getTaskKeyForEvent(plain.eventId)).toBeUndefined()
    const key = cache.getTaskKeyForEvent(event.eventId)
    expect(key).toBeTruthy()
    expect(cache.getCalendarTask(key!)?.plannedBlocks).toMatchObject([{ ...times, eventId: event.eventId }])
  })

  it('appends pre-launch instructions to the scheduled task without sending to an agent', async () => {
    const { event } = service.createScheduledTask({ title: 'Standalone', startAt, endAt: input.endAt })
    const result = await service.attachToSubtask(event.eventId, 'Extra context')
    expect(result).toMatchObject({ ok: true, mode: 'appended_notes', sessionId: null })
    expect(cache.getEffectiveCalendarEvent(event.eventId)?.notes).toBe('Extra context')
  })

  it('rejects invalid reschedules and preserves automation metadata when only the time changes', () => {
    const { event } = service.createScheduledTask({
      title: 'Existing', projectName: 'Test', notes: '', description: 'Automation instructions',
      priority: 'P2', startAt, endAt: input.endAt
    })
    const move = { eventId: event.eventId, startAt: startAt + 60000, endAt: input.endAt }
    const before = cache.getLocalCalendarCache()
    for (const endAt of [1e20, input.endAt + 0.5]) {
      expect(rescheduleCalendarEventAtomic(cache, { ...move, endAt }).ok).toBe(false)
    }
    expect(cache.getLocalCalendarCache()).toEqual(before)
    expect(rescheduleCalendarEventAtomic(cache, move).ok).toBe(true)
    expect(cache.getCalendarAutomation(event.eventId)).toMatchObject({
      description: 'Automation instructions', priority: 'P2'
    })
  })

  it.each(['', 'Mobile'])('keeps the original task, links and completion for project "%s"', (projectName) => {
    const { taskKey } = input
    cache.upsertCalendarTasks([{ ...cache.getCalendarTask(taskKey)!, projectName }])
    cache.addManualBinding(taskKey, 'codex', 'fixture')
    cache.setLocalCompletion(taskKey, 'codex', 'fixture', startAt)
    const result = service.scheduleExistingTask(input)
    if (!result.ok) throw new Error(result.error)
    const { event } = result
    expect(event).toMatchObject({ title: 'Review', calendarName: 'Work', startAt, endAt: input.endAt })
    expect(cache.getTaskKeyForEvent(event.eventId)).toBe(taskKey)
    expect(cache.getCalendarAutomation(event.eventId)).toMatchObject({
      agentTool: null,
      autoCreateSession: false,
      createWorktree: false
    })
    expect(cache.getCalendarTask('other')!.plannedBlocks).toEqual([])
    expect(cache.listAllTasks()).toHaveLength(2)
    expect(cache.getBindingsForTask(taskKey)).toEqual([
      { tool: 'codex', sessionId: 'fixture', needsRebind: true }
    ])
    expect(cache.getLocalCompletion(taskKey, 'codex', 'fixture')).toBe(startAt)

    // A successful Calendar push replaces the local id. Reindexing a renamed,
    // ungrouped event must still update this task, even without an agent.
    const synced = { ...event, eventId: 'synced', baseEventId: 'synced' }
    cache.saveLocalCalendarCache(
      {
        ...cache.getLocalCalendarCache(),
        events: [synced],
        pendingOps: []
      },
      { from: event.eventId, to: synced.eventId }
    )
    expect(
      rescheduleCalendarEventAtomic(cache, {
        eventId: synced.eventId,
        startAt: startAt + 60000,
        endAt: input.endAt,
        title: 'Updated'
      }).ok
    ).toBe(true)
    expect(cache.getCalendarTask(taskKey)).toMatchObject({
      taskTitle: 'Updated',
      projectName,
      plannedBlocks: [{ eventId: 'synced', startAt: startAt + 60000 }]
    })
    expect(cache.listAllTasks()).toHaveLength(2)
  })

  it('keeps a backlog item unscheduled until a time is chosen and can withdraw its local block', () => {
    const { taskKey } = service.createUnscheduledTask({ title: '  Mobile backlog  ' })
    expect(cache.getCalendarTask(taskKey)).toMatchObject({ taskTitle: 'Mobile backlog', plannedBlocks: [] })
    expect(cache.getLocalCalendarCache().pendingOps).toHaveLength(0)
    expect(() => service.createUnscheduledTask({ title: ' ' })).toThrow()
    const result = service.scheduleExistingTask({ ...input, taskKey })
    if (!result.ok) throw new Error(result.error)
    const eventId = result.event.eventId
    expect(() => service.unscheduleTask({ taskKey: 'other', eventId })).toThrow()
    expect(cache.getCalendarTask(taskKey)?.plannedBlocks).toHaveLength(1)
    service.unscheduleTask({ taskKey, eventId })
    expect(cache.getCalendarTask(taskKey)?.plannedBlocks).toEqual([])
    expect(cache.getLocalCalendarCache().pendingOps).toHaveLength(0)
    expect(cache.getCalendarAutomation(eventId)).toBeFalsy()
    const next = service.scheduleExistingTask({ ...input, taskKey })
    if (!next.ok) throw new Error(next.error)
    cache.upsertCalendarAutomation(next.event.eventId, { projectId: null, agentTool: 'codex', autoCreateSession: true, createWorktree: false })
    expect(() => service.unscheduleTask({ taskKey, eventId: next.event.eventId })).toThrow()
    expect(cache.getCalendarTask(taskKey)?.plannedBlocks).toHaveLength(1)
  })

  it('replays the same request, rejects stale changes and leaves unrelated drafts alone', () => {
    cache.createLocalCalendarEvent({ title: 'Other draft', startAt, endAt: input.endAt, allDay: false })
    const [draft] = cache.getLocalCalendarCache().pendingOps
    const first = service.scheduleExistingTask(input)
    expect(first.ok).toBe(true)
    expect(service.scheduleExistingTask(input)).toEqual(first)
    expect(service.scheduleExistingTask({ ...input, startAt: startAt + 1 })).toMatchObject({
      ok: false,
      conflict: true
    })
    expect(cache.getLocalCalendarCache().pendingOps).toEqual([
      draft,
      expect.objectContaining({ kind: 'create' })
    ])
    expect(cache.getCalendarTask(input.taskKey)!.plannedBlocks).toHaveLength(1)
  })

  it('rejects invalid times and missing tasks and rolls back the entire write on failure', () => {
    for (const change of [{ startAt: NaN }, { endAt: startAt }, { taskKey: 'missing' }, { taskKey: '' }]) {
      expect(service.scheduleExistingTask({ ...input, ...change }).ok).toBe(false)
    }
    vi.spyOn(cache, 'upsertCalendarAutomation').mockImplementationOnce(() => {
      throw new Error('write failed')
    })
    expect(() => service.scheduleExistingTask(input)).toThrow('write failed')
    expect(cache.getCalendarTask(input.taskKey)!.plannedBlocks).toEqual([])
    expect(cache.getLocalCalendarCache().pendingOps).toEqual([])
    expect(service.scheduleExistingTask(input).ok).toBe(true)
  })
})
