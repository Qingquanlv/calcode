import { describe, expect, it } from 'vitest'
import {
  ALL_CALENDAR_STATUS_BUCKETS,
  countCalendarEventsByStatus,
  filterCalendarEventsByStatus,
  resolveCalendarTaskStatus,
  toggleCalendarStatusBucket,
  type CalendarTaskStatusBucket
} from '../src/renderer/src/utils/calendar-task-status'
import type { CalendarEventAutomation, CalendarEventItem } from '../src/shared/types'

function makeEvent(eventId: string, title: string): CalendarEventItem {
  return {
    eventId,
    baseEventId: eventId,
    occurrenceAt: 1_700_000_000_000,
    isRecurring: false,
    title,
    startAt: 1_700_000_000_000,
    endAt: 1_700_000_000_000 + 3600_000,
    calendarName: 'Work',
    calendarType: 'local',
    isReadOnly: false,
    allDay: false,
    projectName: 'calcode',
    notes: ''
  }
}

function makeAuto(
  eventId: string,
  overrides: Partial<CalendarEventAutomation> = {}
): CalendarEventAutomation {
  return {
    eventId,
    projectId: 'proj-1',
    projectName: 'calcode',
    projectPath: '/tmp/calcode',
    agentTool: 'codex',
    agentModel: null,
    agentEffort: null,
    autoCreateSession: true,
    createWorktree: false,
    baseBranch: null,
    status: 'pending',
    runState: null,
    updatedAt: 1_700_000_000_000,
    ...overrides
  }
}

describe('calendar-task-status', () => {
  it('classifies manual and automated calendar events into not_started / in_progress / completed', () => {
    const manualDone = new Set(['manual-done'])

    // Plain manual events
    expect(resolveCalendarTaskStatus('manual-open', undefined, manualDone)).toMatchObject({
      bucket: 'not_started',
      detail: 'not_started'
    })
    expect(resolveCalendarTaskStatus('manual-done', undefined, manualDone)).toMatchObject({
      bucket: 'completed',
      detail: 'completed'
    })

    // Pending / queued / missed automations
    expect(resolveCalendarTaskStatus('a-pending', makeAuto('a-pending', { status: 'pending' }), manualDone)).toMatchObject({
      bucket: 'not_started',
      detail: 'not_started'
    })
    expect(resolveCalendarTaskStatus('a-queued', makeAuto('a-queued', { status: 'queued', runState: 'queued' }), manualDone)).toMatchObject({
      bucket: 'not_started',
      detail: 'queued'
    })
    expect(resolveCalendarTaskStatus('a-missed', makeAuto('a-missed', { status: 'missed' }), manualDone)).toMatchObject({
      bucket: 'not_started',
      detail: 'missed'
    })

    // In-progress automations (running, awaiting human/review, failed/blocked)
    expect(resolveCalendarTaskStatus('a-prep', makeAuto('a-prep', { status: 'preparing' }), manualDone)).toMatchObject({
      bucket: 'in_progress',
      detail: 'running'
    })
    expect(resolveCalendarTaskStatus('a-run', makeAuto('a-run', { status: 'created', runState: 'running' }), manualDone)).toMatchObject({
      bucket: 'in_progress',
      detail: 'running'
    })
    expect(resolveCalendarTaskStatus('a-ready', makeAuto('a-ready', { status: 'created', runState: 'ready' }), manualDone)).toMatchObject({
      bucket: 'in_progress',
      detail: 'needs_attention'
    })
    expect(resolveCalendarTaskStatus('a-wait', makeAuto('a-wait', { status: 'created', runState: 'waiting_human' }), manualDone)).toMatchObject({
      bucket: 'in_progress',
      detail: 'needs_attention'
    })
    expect(resolveCalendarTaskStatus('a-interrupted', makeAuto('a-interrupted', { status: 'interrupted' }), manualDone)).toMatchObject({
      bucket: 'in_progress',
      detail: 'needs_attention'
    })
    expect(resolveCalendarTaskStatus('a-fail', makeAuto('a-fail', { status: 'failed', runState: 'failed' }), manualDone)).toMatchObject({
      bucket: 'in_progress',
      detail: 'failed'
    })
    expect(resolveCalendarTaskStatus('a-blocked', makeAuto('a-blocked', { status: 'created', runState: 'blocked' }), manualDone)).toMatchObject({
      bucket: 'in_progress',
      detail: 'failed'
    })

    // Completed & closed (cancelled / dropped) automations
    expect(resolveCalendarTaskStatus('a-done', makeAuto('a-done', { status: 'created', runState: 'completed' }), manualDone)).toMatchObject({
      bucket: 'completed',
      detail: 'completed'
    })
    expect(resolveCalendarTaskStatus('a-cancel', makeAuto('a-cancel', { status: 'created', runState: 'cancelled' }), manualDone)).toMatchObject({
      bucket: 'completed',
      detail: 'closed_cancelled'
    })
    expect(resolveCalendarTaskStatus('a-drop', makeAuto('a-drop', { status: 'pending', runState: 'dropped' }), manualDone)).toMatchObject({
      bucket: 'completed',
      detail: 'closed_cancelled'
    })
  })

  it('toggles independent status pills cleanly and resets all on when deselecting the last active pill', () => {
    const all = new Set<CalendarTaskStatusBucket>(ALL_CALENDAR_STATUS_BUCKETS)

    // Hide completed in one click
    const hideCompleted = toggleCalendarStatusBucket(all, 'completed')
    expect(Array.from(hideCompleted).sort()).toEqual(['in_progress', 'not_started'])

    // Narrow down to only in_progress
    const onlyInProgress = toggleCalendarStatusBucket(hideCompleted, 'not_started')
    expect(Array.from(onlyInProgress)).toEqual(['in_progress'])

    // Deselecting the only active bucket restores all 3 so the user never gets stuck on an empty screen
    const restored = toggleCalendarStatusBucket(onlyInProgress, 'in_progress')
    expect(Array.from(restored).sort()).toEqual(['completed', 'in_progress', 'not_started'])

    // Re-enabling an off bucket turns it back on
    const reEnabled = toggleCalendarStatusBucket(hideCompleted, 'completed')
    expect(Array.from(reEnabled).sort()).toEqual(['completed', 'in_progress', 'not_started'])
  })

  it('counts and filters calendar events by active status buckets', () => {
    const events = [
      makeEvent('ev-todo', 'Todo'),
      makeEvent('ev-run', 'Running'),
      makeEvent('ev-done', 'Done'),
      makeEvent('ev-manual-done', 'Manual Done')
    ]
    const automationsMap: Record<string, CalendarEventAutomation> = {
      'ev-todo': makeAuto('ev-todo', { status: 'pending' }),
      'ev-run': makeAuto('ev-run', { status: 'created', runState: 'running' }),
      'ev-done': makeAuto('ev-done', { status: 'created', runState: 'completed' })
    }
    const manualDone = new Set(['ev-manual-done'])

    expect(countCalendarEventsByStatus(events, automationsMap, manualDone)).toEqual({
      not_started: 1,
      in_progress: 1,
      completed: 2
    })

    const active = new Set<CalendarTaskStatusBucket>(['not_started', 'in_progress'])
    const visible = filterCalendarEventsByStatus(events, automationsMap, manualDone, active)
    expect(visible.map((e) => e.eventId)).toEqual(['ev-todo', 'ev-run'])
  })
})
