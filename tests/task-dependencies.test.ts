import { describe, expect, it } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { calendarAutomationForSave } from '../src/shared/calendar-events'
import {
  evaluateTaskDependencies,
  normalizeDependsOnEventIds,
  wouldCreateDependencyCycle
} from '../src/shared/task-dependencies'
import type { CalendarEventAutomation, CalendarEventItem } from '../src/shared/types'

function makeEvent(eventId: string, title: string, startAt = 1_700_000_000_000): CalendarEventItem {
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

describe('task-dependencies pure helpers', () => {
  it('normalizes dependsOnEventIds by trimming, deduplicating, and dropping empties and self', () => {
    expect(
      normalizeDependsOnEventIds('ev-b', [' ev-a ', '', 'ev-b', 'ev-a', 'ev-c', '   '])
    ).toEqual(['ev-a', 'ev-c'])
    expect(normalizeDependsOnEventIds('ev-b', undefined)).toEqual([])
  })

  it('detects direct and transitive dependency cycles while allowing diamond DAGs', () => {
    const graph = new Map<string, readonly string[]>([
      ['A', []],
      ['B', ['A']],
      ['C', ['A', 'B']]
    ])

    // Direct cycle: A -> B -> A
    expect(wouldCreateDependencyCycle('A', ['B'], graph)).toBe(true)
    // Transitive cycle: A -> C -> B -> A
    expect(wouldCreateDependencyCycle('A', ['C'], graph)).toBe(true)
    // Self cycle
    expect(wouldCreateDependencyCycle('A', ['A'], graph)).toBe(true)
    // Valid diamond DAG: D -> [B, C]
    expect(wouldCreateDependencyCycle('D', ['B', 'C'], graph)).toBe(false)
  })

  it('evaluates dependencies as ready, waiting, or blocked with strict explicit-completion semantics', () => {
    const eventsById = new Map<string, CalendarEventItem>([
      ['ev-done-auto', makeEvent('ev-done-auto', 'Design done')],
      ['ev-done-manual', makeEvent('ev-done-manual', 'Manual design done')],
      ['ev-ready-review', makeEvent('ev-ready-review', 'Waiting acceptance')],
      ['ev-running', makeEvent('ev-running', 'Running task')],
      ['ev-failed', makeEvent('ev-failed', 'Failed task')],
      ['ev-cancelled', makeEvent('ev-cancelled', 'Cancelled task')],
      ['ev-dropped', makeEvent('ev-dropped', 'Dropped task')],
      ['ev-manual-open', makeEvent('ev-manual-open', 'Open manual design')]
    ])
    const automationsByEventId = new Map<string, CalendarEventAutomation>([
      ['ev-done-auto', makeAuto('ev-done-auto', { status: 'created', runState: 'completed', closedAt: 100 })],
      ['ev-ready-review', makeAuto('ev-ready-review', { status: 'created', runState: 'ready' })],
      ['ev-running', makeAuto('ev-running', { status: 'running', runState: 'running' })],
      ['ev-failed', makeAuto('ev-failed', { status: 'failed', runState: 'failed' })],
      ['ev-cancelled', makeAuto('ev-cancelled', { status: 'pending', runState: 'cancelled', closedAt: 100 })],
      ['ev-dropped', makeAuto('ev-dropped', { status: 'pending', runState: 'dropped', closedAt: 100 })]
    ])
    const completedManualEventIds = new Set<string>(['ev-done-manual'])
    const ctx = { automationsByEventId, eventsById, completedManualEventIds }

    expect(evaluateTaskDependencies('ev-target', ['ev-done-auto', 'ev-done-manual'], ctx)).toEqual({
      state: 'ready',
      waitingIds: [],
      blockedIds: [],
      reason: null
    })

    // ready (unaccepted) and running and open manual must wait
    const waitingRes = evaluateTaskDependencies(
      'ev-target',
      ['ev-done-auto', 'ev-ready-review', 'ev-manual-open'],
      ctx
    )
    expect(waitingRes.state).toBe('waiting')
    expect(waitingRes.waitingIds).toEqual(['ev-ready-review', 'ev-manual-open'])
    expect(waitingRes.blockedIds).toEqual([])
    expect(waitingRes.reason).toContain('Waiting acceptance')

    // failed / cancelled / dropped / deleted must block
    for (const badId of ['ev-failed', 'ev-cancelled', 'ev-dropped', 'ev-deleted']) {
      const res = evaluateTaskDependencies('ev-target', [badId], ctx)
      expect(res.state).toBe('blocked')
      expect(res.blockedIds).toEqual([badId])
      expect(res.reason).toBeTruthy()
    }
  })

  it('keeps calendarAutomationForSave when only allowEarlyStart or dependsOnEventIds is set', () => {
    const earlyOnly = calendarAutomationForSave({
      projectId: null,
      agentTool: null,
      autoCreateSession: false,
      createWorktree: false,
      allowEarlyStart: true
    })
    expect(earlyOnly).not.toBeNull()
    expect(earlyOnly?.allowEarlyStart).toBe(true)

    const depOnly = calendarAutomationForSave({
      projectId: null,
      agentTool: null,
      autoCreateSession: false,
      createWorktree: false,
      dependsOnEventIds: ['ev-a']
    })
    expect(depOnly).not.toBeNull()
    expect(depOnly?.dependsOnEventIds).toEqual(['ev-a'])
  })
})

describe('AppCacheDb allowEarlyStart, dependsOnEventIds, and EventKit ID migration', () => {
  it('persists allowEarlyStart and dependsOnEventIds and rejects cycles', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const a = cache.upsertCalendarAutomation('ev-a', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false,
        allowEarlyStart: true
      })
      expect(a.allowEarlyStart).toBe(true)
      expect(a.dependsOnEventIds).toEqual([])

      const b = cache.upsertCalendarAutomation('ev-b', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false,
        allowEarlyStart: true,
        dependsOnEventIds: ['ev-a', 'ev-a', 'ev-b']
      })
      expect(b.dependsOnEventIds).toEqual(['ev-a'])
      expect(cache.getCalendarAutomation('ev-b')?.allowEarlyStart).toBe(true)
      expect(cache.getCalendarAutomation('ev-b')?.dependsOnEventIds).toEqual(['ev-a'])

      expect(() =>
        cache.upsertCalendarAutomation('ev-a', {
          projectId: null,
          agentTool: 'codex',
          autoCreateSession: true,
          createWorktree: false,
          dependsOnEventIds: ['ev-b']
        })
      ).toThrow()
    } finally {
      cache.close()
    }
  })

  it('migrates local-* prerequisite event IDs in depends_on_event_ids_json during EventKit sync', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      cache.upsertCalendarAutomation('local-a', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.upsertCalendarAutomation('ev-b', {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false,
        dependsOnEventIds: ['local-a', 'ev-other']
      })

      cache.migrateCalendarAutomationEventId('local-a', 'ek-uuid-a')

      expect(cache.getCalendarAutomation('ek-uuid-a')).not.toBeNull()
      expect(cache.getCalendarAutomation('ev-b')?.dependsOnEventIds).toEqual([
        'ek-uuid-a',
        'ev-other'
      ])
    } finally {
      cache.close()
    }
  })

  it('lists completed manual calendar event IDs from gantt_completions', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const ev = makeEvent('ev-manual-1', 'Design review')
      cache.saveLocalCalendarCache({
        events: [ev],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: Date.now()
      })
      const taskKey = cache.getTaskKeyForEvent('ev-manual-1')!
      expect(taskKey).toBeTruthy()
      expect(cache.listCompletedManualEventIds().has('ev-manual-1')).toBe(false)

      cache.setTaskLocalCompletion(taskKey, true, Date.now())
      expect(cache.listCompletedManualEventIds().has('ev-manual-1')).toBe(true)

      cache.setTaskLocalCompletion(taskKey, false)
      expect(cache.listCompletedManualEventIds().has('ev-manual-1')).toBe(false)
    } finally {
      cache.close()
    }
  })
})
