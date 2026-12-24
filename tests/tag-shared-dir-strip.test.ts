import { describe, expect, it } from 'vitest'
import { filterPrerequisiteCandidates } from '../src/renderer/src/utils/prerequisite-candidates'
import type { CalendarEventAutomation, CalendarEventItem } from '../src/shared/types'

function makeEvent(
  eventId: string,
  title: string,
  overrides: Partial<CalendarEventItem> = {}
): CalendarEventItem {
  const startAt = overrides.startAt ?? 1_700_000_000_000
  return {
    eventId,
    baseEventId: eventId,
    occurrenceAt: startAt,
    isRecurring: false,
    title,
    startAt,
    endAt: startAt + 30 * 60_000,
    calendarName: 'Work',
    calendarType: 'local',
    isReadOnly: false,
    allDay: false,
    projectName: 'calcode',
    notes: '',
    ...overrides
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

describe('filterPrerequisiteCandidates', () => {
  it('excludes self, unautomated all-day events, and cycle-creating events, and ranks same-Tag then same-Project first', () => {
    const events: CalendarEventItem[] = [
      makeEvent('ev-self', 'Current task', { startAt: 1000 }),
      makeEvent('ev-allday-plain', 'Holiday', { allDay: true, startAt: 2000 }),
      makeEvent('ev-downstream', 'Downstream depends on self', { startAt: 3000 }),
      makeEvent('ev-other', 'Other project task', { startAt: 4000 }),
      makeEvent('ev-same-proj', 'Same project task', { startAt: 5000 }),
      makeEvent('ev-same-tag', 'Same tag design', { startAt: 6000 })
    ]
    const automations: Record<string, CalendarEventAutomation> = {
      'ev-self': makeAuto('ev-self', { tagId: 'tag-1', projectId: 'proj-1' }),
      'ev-downstream': makeAuto('ev-downstream', {
        tagId: 'tag-1',
        projectId: 'proj-1',
        dependsOnEventIds: ['ev-self']
      }),
      'ev-other': makeAuto('ev-other', { tagId: 'tag-2', projectId: 'proj-2' }),
      'ev-same-proj': makeAuto('ev-same-proj', { tagId: null, projectId: 'proj-1' }),
      'ev-same-tag': makeAuto('ev-same-tag', { tagId: 'tag-1', projectId: 'proj-1', runState: 'completed' })
    }

    const candidates = filterPrerequisiteCandidates({
      currentEventId: 'ev-self',
      selectedDepIds: [],
      selectedTagId: 'tag-1',
      selectedProjectId: 'proj-1',
      events,
      automationsByEventId: automations
    })

    expect(candidates.map((c) => c.eventId)).toEqual(['ev-same-tag', 'ev-same-proj', 'ev-other'])
    expect(candidates[0].completed).toBe(true)
  })

  it('marks manually completed plain calendar events as completed in candidates', () => {
    const events: CalendarEventItem[] = [
      makeEvent('ev-self', 'Current task', { startAt: 2000 }),
      makeEvent('ev-manual-done', 'Manual Design', { startAt: 1000 })
    ]
    const candidates = filterPrerequisiteCandidates({
      currentEventId: 'ev-self',
      selectedDepIds: [],
      selectedTagId: null,
      selectedProjectId: null,
      events,
      automationsByEventId: {},
      completedManualEventIds: new Set(['ev-manual-done'])
    })
    expect(candidates).toHaveLength(1)
    expect(candidates[0].completed).toBe(true)
  })
})
