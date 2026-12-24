import { describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  buildReviewFactsBundle,
  summarizeDashboardBottlenecks
} from '../src/main/services/review-facts-service'
import type { DashboardSnapshot, DashboardSubtaskRow } from '../src/shared/types'

function makeSubtask(overrides: Partial<DashboardSubtaskRow>): DashboardSubtaskRow {
  return {
    taskKey: 'cal::task-1',
    taskGroupName: 'core-tag',
    title: 'Sample task',
    status: 'completed',
    tool: 'codex',
    sessionId: 'sess-1',
    rowId: 'row-1',
    plannedMs: 60 * 60_000,
    plannedStartAt: new Date(2026, 11, 24, 9, 0, 0).getTime(),
    plannedEndAt: new Date(2026, 11, 24, 10, 0, 0).getTime(),
    startedAt: new Date(2026, 11, 24, 9, 5, 0).getTime(),
    endedAt: new Date(2026, 11, 24, 9, 50, 0).getTime(),
    completedAt: new Date(2026, 11, 24, 9, 55, 0).getTime(),
    aiMs: 30 * 60_000,
    waitMs: 10 * 60_000,
    askMs: 0,
    turns: 3,
    overdueMs: 0,
    totalTokens: 20_000,
    estimatedCostUsd: 0.2,
    tokenEstimated: false,
    isManuallyCompleted: true,
    ...overrides
  }
}

function makeSnapshot(
  subtasks: DashboardSubtaskRow[],
  overrides: Partial<DashboardSnapshot> = {}
): DashboardSnapshot {
  const startAt = new Date(2026, 11, 24, 0, 0, 0, 0).getTime()
  const endAt = new Date(2026, 11, 24, 23, 59, 59, 999).getTime()
  return {
    range: 'custom',
    rangeLabel: '12/24',
    prevLabel: '较前1天',
    startAt,
    endAt,
    generatedAt: new Date(2026, 11, 24, 18, 0, 0).getTime(),
    summary: {
      prevStartAt: startAt - 86_400_000,
      prevEndAt: startAt - 1,
      targets: {
        taskDelivery: 2,
        taskOnTimePct: 85,
        taskMedianCycleHours: 4,
        cycleInDays: false,
        subtaskDelivery: 6,
        subtaskAvgMin: 55,
        subtaskConcurrencyMin: 1.5,
        subtaskConcurrencyMax: 4,
        costBudgetUsd: 18
      },
      taskOnTimeDone: 1,
      taskTotalCycleMs: 3600_000,
      subDone: subtasks.filter((s) => s.status === 'completed').length,
      subTotalDurMs: 3600_000,
      subActiveCount: subtasks.length,
      avgTokensPerSubtask: 20_000,
      totalCostUsd: 1.85
    },
    taskKpis: [],
    subtaskKpis: [],
    tokenKpis: [],
    tasks: [],
    subtasks,
    agents: [],
    trend: [],
    flow: {
      aiMs: 60 * 60_000,
      waitMs: 45 * 60_000,
      askMs: 15 * 60_000,
      flowEfficiencyPct: 50,
      p50HumanLatencyMs: 600_000,
      peakAgentConcurrency: 3,
      lowTurnPassRatePct: 66
    },
    tokenBreakdown: {
      inputTokens: 100_000,
      outputTokens: 20_000,
      cachedTokens: 40_000,
      totalTokens: 120_000,
      inputSharePct: 83,
      outputSharePct: 17,
      cacheHitPct: 40,
      cacheSavedUsd: 0.2,
      hasEstimated: false
    },
    automation: { created: 1, missed: 0, failed: 0, pending: 0, successRatePct: 100 },
    ...overrides
  }
}

describe('review-facts-service', () => {
  it('excludes cancelled/dropped tasks, separates completed vs answered, and flags unstarted dependency-blocked and high-turn rework bottlenecks', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = new Date(2026, 11, 24, 18, 0, 0).getTime()
      const startMorning = new Date(2026, 11, 24, 9, 0, 0).getTime()
      const endMorning = new Date(2026, 11, 24, 10, 0, 0).getTime()

      const proj = cache.upsertProjectByPath('/tmp/demo-calcode', 'calcode')

      // Seed calendar cache events so evaluateTaskDependencies can resolve titles and state
      cache.saveLocalCalendarCache({
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true, isDefault: true }],
        events: [
          {
            eventId: 'ev-prereq',
            baseEventId: 'ev-prereq',
            title: 'Design API contract',
            projectName: 'calcode',
            calendarName: 'Work',
            calendarType: 'local',
            startAt: startMorning,
            endAt: endMorning,
            allDay: false,
            notes: '',
            isRecurring: false
          },
          {
            eventId: 'ev-blocked',
            baseEventId: 'ev-blocked',
            title: 'Implement client wiring',
            projectName: 'calcode',
            calendarName: 'Work',
            calendarType: 'local',
            startAt: startMorning + 3600_000,
            endAt: endMorning + 3600_000,
            allDay: false,
            notes: '',
            isRecurring: false
          },
          {
            eventId: 'ev-rework',
            baseEventId: 'ev-rework',
            title: 'Fix flaky scheduler',
            projectName: 'calcode',
            calendarName: 'Work',
            calendarType: 'local',
            startAt: startMorning + 2 * 3600_000,
            endAt: endMorning + 2 * 3600_000,
            allDay: false,
            notes: '',
            isRecurring: false
          },
          {
            eventId: 'ev-cancelled',
            baseEventId: 'ev-cancelled',
            title: 'Dropped experiment',
            projectName: 'calcode',
            calendarName: 'Work',
            calendarType: 'local',
            startAt: startMorning + 3 * 3600_000,
            endAt: endMorning + 3 * 3600_000,
            allDay: false,
            notes: '',
            isRecurring: false
          }
        ],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })

      cache.upsertCalendarTasks([
        {
          taskKey: 'cal::ev-prereq',
          projectName: 'calcode',
          taskTitle: 'Design API contract',
          plannedBlocks: [{ eventId: 'ev-prereq', startAt: startMorning, endAt: endMorning, calendarName: 'Work' }],
          updatedAt: now
        },
        {
          taskKey: 'cal::ev-blocked',
          projectName: 'calcode',
          taskTitle: 'Implement client wiring',
          plannedBlocks: [
            { eventId: 'ev-blocked', startAt: startMorning + 3600_000, endAt: endMorning + 3600_000, calendarName: 'Work' }
          ],
          updatedAt: now
        },
        {
          taskKey: 'cal::ev-rework',
          projectName: 'calcode',
          taskTitle: 'Fix flaky scheduler',
          plannedBlocks: [
            { eventId: 'ev-rework', startAt: startMorning + 2 * 3600_000, endAt: endMorning + 2 * 3600_000, calendarName: 'Work' }
          ],
          updatedAt: now
        },
        {
          taskKey: 'cal::ev-cancelled',
          projectName: 'calcode',
          taskTitle: 'Dropped experiment',
          plannedBlocks: [
            { eventId: 'ev-cancelled', startAt: startMorning + 3 * 3600_000, endAt: endMorning + 3 * 3600_000, calendarName: 'Work' }
          ],
          updatedAt: now
        }
      ])

      // ev-prereq is NOT completed; ev-blocked depends on ev-prereq
      cache.upsertCalendarAutomation('ev-prereq', {
        projectId: proj.id,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      })
      cache.upsertCalendarAutomation('ev-blocked', {
        projectId: proj.id,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false,
        dependsOnEventIds: ['ev-prereq']
      })
      cache.upsertCalendarAutomation('ev-rework', {
        projectId: proj.id,
        projectName: 'calcode',
        agentTool: 'claude-code',
        autoCreateSession: true,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-rework', {
        retryCount: 2,
        ciFixCount: 1
      })
      cache.upsertCalendarAutomation('ev-cancelled', {
        projectId: proj.id,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-cancelled', {
        runState: 'cancelled',
        closedAt: now - 1000
      })

      const snapshot = makeSnapshot([
        makeSubtask({
          taskKey: 'cal::ev-done',
          title: 'Shipped PR #150',
          status: 'completed',
          turns: 4,
          aiMs: 25 * 60_000,
          waitMs: 5 * 60_000
        }),
        makeSubtask({
          taskKey: 'cal::ev-prereq',
          title: 'Design API contract',
          status: 'answered',
          turns: 3,
          aiMs: 15 * 60_000,
          waitMs: 40 * 60_000,
          overdueMs: 30 * 60_000
        }),
        makeSubtask({
          taskKey: 'cal::ev-rework',
          title: 'Fix flaky scheduler',
          status: 'questioning',
          turns: 11,
          aiMs: 20 * 60_000,
          waitMs: 20 * 60_000,
          askMs: 15 * 60_000,
          overdueMs: 90 * 60_000
        }),
        makeSubtask({
          taskKey: 'cal::ev-blocked',
          title: 'Implement client wiring',
          status: 'unlinked',
          tool: null,
          sessionId: null,
          turns: 0,
          aiMs: 0,
          waitMs: 0
        }),
        makeSubtask({
          taskKey: 'cal::ev-cancelled',
          title: 'Dropped experiment',
          status: 'cancelled',
          turns: 1
        })
      ])

      const getDashboardSnapshot = vi.fn().mockResolvedValue(snapshot)
      const bundle = await buildReviewFactsBundle({
        range: 'today',
        now,
        analyticsService: { getDashboardSnapshot },
        cache
      })

      expect(getDashboardSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          range: 'custom',
          now
        })
      )
      expect(bundle.dayKey).toBe('2026-12-24')

      // Cancelled excluded from taskFacts and recorded in cancelledExcluded + cancelledTaskKeys
      expect(bundle.facts.cancelledExcluded).toBe(1)
      expect(bundle.cancelledTaskKeys.has('cal::ev-cancelled')).toBe(true)
      expect(bundle.cancelledEventIds.has('ev-cancelled')).toBe(true)
      expect(bundle.taskFacts.map((t) => t.taskKey)).not.toContain('cal::ev-cancelled')

      // Accurate separation of explicit completed vs answered vs blocker vs unstarted
      expect(bundle.facts.totalTasks).toBe(4)
      expect(bundle.facts.completedCount).toBe(1)
      expect(bundle.facts.reviewPendingCount).toBe(1)
      expect(bundle.facts.blockerCount).toBe(1)
      expect(bundle.facts.unstartedCount).toBe(1)
      expect(bundle.facts.dependencyBlockedCount).toBe(1)
      expect(bundle.facts.highTurnReworkCount).toBe(1)
      expect(bundle.facts.overdueOpenCount).toBe(2)
      expect(bundle.facts.flowEfficiencyPct).toBe(50)
      expect(bundle.facts.peakAgentConcurrency).toBe(3)
      expect(bundle.facts.totalTokens).toBe(120_000)
      expect(bundle.facts.estimatedCostUsd).toBe(1.85)

      // Unstarted / dependency-blocked surfaced with dependency evaluation reason
      expect(bundle.unstartedOrBlocked).toHaveLength(1)
      expect(bundle.unstartedOrBlocked[0].taskKey).toBe('cal::ev-blocked')
      expect(bundle.unstartedOrBlocked[0].dependencyState).toBe('waiting')
      expect(bundle.unstartedOrBlocked[0].dependencyReason).toContain('Design API contract')

      // Bottlenecks ranked with questioning/rework first and carrying retry/ciFix counts
      expect(bundle.bottlenecks[0].taskKey).toBe('cal::ev-rework')
      expect(bundle.bottlenecks[0].retryCount).toBe(2)
      expect(bundle.bottlenecks[0].ciFixCount).toBe(1)
      expect(bundle.bottlenecks.map((b) => b.taskKey)).toContain('cal::ev-prereq')
    } finally {
      cache.close()
    }
  })

  it('anchors yesterday dayKey to the covered date and returns null flowEfficiencyPct when flow duration is zero', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = new Date(2026, 11, 24, 10, 0, 0).getTime()
      const snapshot = makeSnapshot([], {
        flow: {
          aiMs: 0,
          waitMs: 0,
          askMs: 0,
          flowEfficiencyPct: 0,
          p50HumanLatencyMs: 0,
          peakAgentConcurrency: 0,
          lowTurnPassRatePct: 0
        }
      })
      const bundle = await buildReviewFactsBundle({
        range: 'yesterday',
        now,
        analyticsService: { getDashboardSnapshot: vi.fn().mockResolvedValue(snapshot) },
        cache
      })
      expect(bundle.dayKey).toBe('2026-12-23')
      expect(bundle.facts.flowEfficiencyPct).toBeNull()
    } finally {
      cache.close()
    }
  })

  it('summarizeDashboardBottlenecks excludes cancelled tasks and reports blockers, rework, overdue, and unlinked counts', () => {
    const snap = makeSnapshot([
      makeSubtask({ taskKey: 'k1', title: 'Blocked task', status: 'error', overdueMs: 1000 }),
      makeSubtask({ taskKey: 'k2', title: 'Rework task', status: 'answered', turns: 9 }),
      makeSubtask({ taskKey: 'k3', title: 'Unstarted plan', status: 'unlinked', turns: 0 }),
      makeSubtask({ taskKey: 'k4', title: 'Cancelled task', status: 'cancelled', turns: 15, overdueMs: 999_000 })
    ])
    const summary = summarizeDashboardBottlenecks(snap)
    expect(summary.cancelledExcluded).toBe(1)
    expect(summary.unlinkedCount).toBe(1)
    expect(summary.highTurnReworkCount).toBe(1)
    expect(summary.overdueOpenCount).toBe(1)
    expect(summary.blockerCount).toBe(1)
    expect(summary.items.map((item) => item.taskKey)).toEqual(['k1', 'k2'])
  })
})
