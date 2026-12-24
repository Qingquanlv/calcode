import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAdapter } from '../src/main/adapters/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import { AnalyticsService } from '../src/main/services/analytics-service'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { SettingsStore } from '../src/main/services/settings-store'
import { buildTokenUsage } from '../src/main/services/token-pricing'
import { formatHours } from '../src/renderer/src/utils/dashboard-format'
import { dashboardOverview } from '../src/renderer/src/utils/dashboard-review'
import { setLanguagePreference } from '../src/shared/i18n'
import type {
  GanttRow,
  SessionIndexItem,
  SessionRuntimeState,
  SessionTurn,
  ToolType
} from '../src/shared/types'

function makeRow(
  partial: Partial<GanttRow> & {
    rowId: string
    taskKey: string
    projectName: string
    taskTitle: string
  }
): GanttRow {
  return {
    plannedBlocks: [],
    tool: 'codex',
    sessionId: `sess-${partial.rowId}`,
    sessionTitle: partial.taskTitle,
    bindingSource: 'manual',
    status: 'completed',
    startedAt: null,
    endedAt: null,
    turns: [],
    ...partial
  }
}

function makeTurn(
  turnIndex: number,
  userSentAt: number,
  assistantReplyAt: number | null,
  isQuestioningBack = false
): SessionTurn {
  return {
    turnIndex,
    userSentAt,
    assistantReplyAt,
    blueEndAt: assistantReplyAt,
    userPreview: `u-${turnIndex}`,
    assistantPreview: assistantReplyAt ? `a-${turnIndex}` : '',
    userText: `u-${turnIndex}`,
    assistantText: assistantReplyAt ? `a-${turnIndex}` : '',
    isQuestioningBack
  }
}

function makeStubAdapter(
  tool: ToolType,
  items: SessionIndexItem[],
  states: Record<string, SessionRuntimeState>
): AgentAdapter {
  return {
    tool,
    async listSessions() {
      return { items }
    },
    async loadSessionState(item) {
      return states[item.sessionId] ?? null
    },
    getWatchTarget() {
      return null
    }
  }
}

afterEach(() => setLanguagePreference('zh-CN'))

describe('Dashboard data accuracy regressions', () => {
  it('attributes cross-day local completions and native archives to the delivery day without polluting Gantt', async () => {
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache)
    const dec20Start = new Date(2026, 11, 20, 10, 0, 0).getTime()
    const dec20End = new Date(2026, 11, 20, 11, 0, 0).getTime()
    const dec24Now = new Date(2026, 11, 24, 13, 0, 0).getTime()
    const dec24Done = new Date(2026, 11, 24, 9, 30, 0).getTime()

    try {
      cache.upsertCalendarTasks([
        {
          taskKey: 'proj::local-done',
          projectName: 'proj',
          taskTitle: 'Accepted 4 days later',
          plannedBlocks: [
            { eventId: 'ev-local', startAt: dec20Start, endAt: dec20End, calendarName: 'Work' }
          ],
          updatedAt: dec20Start
        },
        {
          taskKey: 'proj::unlinked-done',
          projectName: 'proj',
          taskTitle: 'Unlinked checklist completed today',
          plannedBlocks: [
            { eventId: 'ev-unlinked', startAt: dec20Start, endAt: dec20End, calendarName: 'Work' }
          ],
          updatedAt: dec20Start
        },
        {
          taskKey: 'proj::native-archived',
          projectName: 'proj',
          taskTitle: 'Archived in Codex today',
          plannedBlocks: [
            { eventId: 'ev-archived', startAt: dec20Start, endAt: dec20End, calendarName: 'Work' }
          ],
          updatedAt: dec20Start
        }
      ])

      cache.addManualBinding('proj::local-done', 'codex', 's-local')
      cache.addManualBinding('proj::native-archived', 'codex', 's-archived')
      cache.setLocalCompletion('proj::local-done', 'codex', 's-local', dec24Done)
      cache.setLocalCompletion('proj::unlinked-done', null, null, dec24Done + 60_000)

      const codexItems: SessionIndexItem[] = [
        {
          tool: 'codex',
          sessionId: 's-local',
          title: 'Accepted 4 days later',
          createdAt: dec20Start,
          updatedAt: dec20Start + 30 * 60_000
        },
        {
          tool: 'codex',
          sessionId: 's-archived',
          title: 'Archived in Codex today',
          archived: true,
          archivedAt: dec24Done + 120_000,
          createdAt: dec20Start,
          updatedAt: dec20Start + 30 * 60_000
        }
      ]
      const codexStates: Record<string, SessionRuntimeState> = {
        's-local': {
          tool: 'codex',
          sessionId: 's-local',
          title: 'Accepted 4 days later',
          status: 'answered',
          startedAt: dec20Start,
          endedAt: dec20Start + 30 * 60_000,
          lastMessageTs: dec20Start + 30 * 60_000,
          turns: [makeTurn(0, dec20Start, dec20Start + 30 * 60_000)]
        },
        's-archived': {
          tool: 'codex',
          sessionId: 's-archived',
          title: 'Archived in Codex today',
          status: 'completed',
          archived: true,
          startedAt: dec20Start,
          endedAt: dec24Done + 120_000,
          lastMessageTs: dec20Start + 30 * 60_000,
          turns: [makeTurn(0, dec20Start, dec20Start + 30 * 60_000)]
        }
      }

      const orchestrator = new BoardOrchestrator({
        cache,
        settingsStore,
        adapters: {
          codex: makeStubAdapter('codex', codexItems, codexStates)
        },
        now: () => dec24Now
      })

      // Foreground Gantt for Dec 24 stays focused on Dec 24 plans/activity
      const dec24DayStart = new Date(2026, 11, 24, 0, 0, 0).getTime()
      const dec25DayStart = new Date(2026, 11, 25, 0, 0, 0).getTime()
      const ganttToday = await orchestrator.getBoard(dec24DayStart, dec25DayStart)
      expect(ganttToday.rows).toHaveLength(0)

      // Dashboard analytics via queryBoard attributes all 3 cross-day deliveries to Dec 24
      const analytics = new AnalyticsService({
        cache,
        getBoard: (s, e) => orchestrator.queryBoard(s, e),
        getSessionRuntimeState: (tool, id) => orchestrator.getSessionRuntimeState(tool, id),
        countCommits: async () => null,
        now: () => dec24Now
      })

      const todaySnap = await analytics.getDashboardSnapshot({ range: 'today', now: dec24Now })
      expect(todaySnap.summary.subDone).toBe(3)
      expect(todaySnap.subtaskKpis[0].bigVal).toBe('3 项')
      expect(todaySnap.summary.subOnTimeDone).toBe(0)
      expect(todaySnap.metricSeries!.daily.reduce((s, b) => s + b.values.subtask_delivery, 0)).toBe(3)

      // Dec 20 does NOT double-count those deliveries
      const dec20Snap = await analytics.getDashboardSnapshot({
        range: 'custom',
        customStartAt: dec20Start,
        customEndAt: dec20End,
        now: dec24Now
      })
      expect(dec20Snap.summary.subDone).toBe(0)
    } finally {
      cache.close()
    }
  })

  it('treats a 1:N subtask with a cancelled attempt and a completed session as completed rather than cancelled', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = new Date(2026, 11, 24, 13, 0, 0).getTime()
    const base = new Date(2026, 11, 24, 10, 0, 0).getTime()
    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r-aborted',
        taskKey: 'calcode::fix-1',
        projectName: 'calcode',
        taskTitle: 'Fix accuracy bug',
        tool: 'codex',
        sessionId: 's-aborted',
        status: 'cancelled',
        startedAt: base,
        endedAt: base + 5 * 60_000,
        turns: [makeTurn(0, base, base + 5 * 60_000)]
      }),
      makeRow({
        rowId: 'r-done',
        taskKey: 'calcode::fix-1',
        projectName: 'calcode',
        taskTitle: 'Fix accuracy bug',
        tool: 'claude-code',
        sessionId: 's-done',
        status: 'completed',
        startedAt: base + 10 * 60_000,
        endedAt: base + 40 * 60_000,
        turns: [makeTurn(0, base + 10 * 60_000, base + 40 * 60_000)]
      }),
      makeRow({
        rowId: 'r-all-cancelled',
        taskKey: 'calcode::cancelled-only',
        projectName: 'calcode',
        taskTitle: 'Abandoned task',
        tool: 'codex',
        sessionId: 's-cancel-only',
        status: 'cancelled',
        startedAt: base,
        endedAt: base + 5 * 60_000,
        turns: [makeTurn(0, base, base + 5 * 60_000)]
      })
    ]

    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async (ws) => ({
          rows: ws >= new Date(2026, 11, 24, 0, 0, 0).getTime() ? rows : [],
          warnings: [],
          lastSyncedAt: now
        }),
        getSessionRuntimeState: async () => null,
        countCommits: async () => null,
        now: () => now
      })

      const snap = await service.getDashboardSnapshot({ range: 'today', now })
      const fixedSub = snap.subtasks.find((s) => s.taskKey === 'calcode::fix-1')!
      expect(fixedSub.status).toBe('completed')
      expect(fixedSub.tool).toBe('claude-code')
      expect(snap.summary.subDone).toBe(1)
      expect(snap.tasks[0].doneSubtasks).toBe(1)
      expect(snap.tasks[0].totalSubtasks).toBe(1)
      expect(snap.flow.aiMs).toBe(35 * 60_000)

      const cancelledSub = snap.subtasks.find((s) => s.taskKey === 'calcode::cancelled-only')!
      expect(cancelledSub.status).toBe('cancelled')
    } finally {
      cache.close()
    }
  })

  it('retains completed auto-launched tasks in the automation funnel after autoCreateSession is disabled on acceptance', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = new Date(2026, 11, 24, 13, 0, 0).getTime()
    const base = new Date(2026, 11, 24, 10, 0, 0).getTime()

    try {
      // 1. Triggered and later accepted -> autoCreateSession flipped to false, runState = completed
      cache.upsertCalendarAutomation('ev-done', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        createWorktree: false,
        autoCreateSession: true
      })
      cache.updateCalendarAutomationRuntime('ev-done', {
        status: 'created',
        triggeredAt: base,
        runState: 'completed',
        autoCreateSession: false,
        closedAt: base + 30 * 60_000
      })

      // 2. Interrupted launch -> should count under failed, not pending
      cache.upsertCalendarAutomation('ev-interrupted', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        createWorktree: false,
        autoCreateSession: true
      })
      cache.updateCalendarAutomationRuntime('ev-interrupted', {
        status: 'interrupted',
        triggeredAt: base + 5 * 60_000
      })

      // 3. Cancelled before trigger -> must not count as pending
      cache.upsertCalendarAutomation('ev-cancelled-pending', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        createWorktree: false,
        autoCreateSession: true
      })
      cache.updateCalendarAutomationRuntime('ev-cancelled-pending', {
        status: 'pending',
        runState: 'cancelled',
        autoCreateSession: false,
        closedAt: base + 10 * 60_000
      })

      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async () => null,
        countCommits: async () => null,
        now: () => now
      })

      const snap = await service.getDashboardSnapshot({ range: 'today', now })
      expect(snap.automation).toEqual({
        created: 1,
        missed: 0,
        failed: 1,
        pending: 0,
        successRatePct: 50
      })
    } finally {
      cache.close()
    }
  })

  it('preserves 4-decimal cost precision to avoid >100% tag spend shares and $0.00 sub-cent truncation', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = new Date(2026, 11, 24, 13, 0, 0).getTime()
    const base = new Date(2026, 11, 24, 10, 0, 0).getTime()

    try {
      // Case A: Single tag spending $0.0144 (previously rounded totalCostUsd to 0.01 -> 144% share!)
      const rowA = makeRow({
        rowId: 'r-cent',
        taskKey: 'tagA::1',
        projectName: 'tagA',
        taskTitle: 'Small task',
        tool: 'codex',
        sessionId: 's-cent',
        status: 'completed',
        startedAt: base,
        endedAt: base + 10 * 60_000,
        turns: [makeTurn(0, base, base + 10 * 60_000)]
      })
      const runtimeA: SessionRuntimeState = {
        tool: 'codex',
        sessionId: 's-cent',
        title: 'Small task',
        status: 'completed',
        startedAt: base,
        endedAt: base + 10 * 60_000,
        lastMessageTs: base + 10 * 60_000,
        turns: rowA.turns,
        tokenUsage: buildTokenUsage('codex', 5_760, 0, 0, { model: 'gpt-5', isEstimated: false }),
        tokenSamples: [
          { timestamp: base + 5 * 60_000, inputTokens: 5_760, outputTokens: 0, cachedTokens: 0, model: 'gpt-5' }
        ]
      }

      const serviceA = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows: [rowA], warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async () => runtimeA,
        countCommits: async () => null,
        now: () => now
      })

      const { DashboardTasks } = await vi.importActual<{
        DashboardTasks: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/DashboardTasks')
      const snapA = await serviceA.getDashboardSnapshot({ range: 'today', now })
      expect(snapA.summary.totalCostUsd).toBe(0.0144)
      const tasksHtml = renderToStaticMarkup(
        createElement(DashboardTasks, {
          tasks: snapA.tasks,
          projects: snapA.projects,
          totalTokens: snapA.tokenBreakdown.totalTokens,
          totalCostUsd: snapA.summary.totalCostUsd,
          selected: null,
          onSelect: () => {},
          risksOnly: false,
          onRisksOnly: () => {}
        })
      )
      expect(tasksHtml).toContain('100%')
      expect(tasksHtml).not.toContain('144%')

      // Case B: Sub-cent DeepSeek Harness session ($0.004) must render <$0.01 everywhere, never $0 / $0.00
      const rowB = makeRow({
        rowId: 'r-dsh',
        taskKey: 'tagB::1',
        projectName: 'tagB',
        taskTitle: 'Tiny DSH fix',
        tool: 'deepseek-harness',
        sessionId: 's-dsh',
        status: 'completed',
        startedAt: base,
        endedAt: base + 5 * 60_000,
        turns: [makeTurn(0, base, base + 5 * 60_000)]
      })
      const runtimeB: SessionRuntimeState = {
        tool: 'deepseek-harness',
        sessionId: 's-dsh',
        title: 'Tiny DSH fix',
        status: 'completed',
        startedAt: base,
        endedAt: base + 5 * 60_000,
        lastMessageTs: base + 5 * 60_000,
        turns: rowB.turns,
        tokenUsage: buildTokenUsage('deepseek-harness', 10_000, 3_000, 0, {
          model: 'deepseek-chat',
          isEstimated: false
        }),
        tokenSamples: [
          {
            timestamp: base + 2 * 60_000,
            inputTokens: 10_000,
            outputTokens: 3_000,
            cachedTokens: 0,
            model: 'deepseek-chat'
          }
        ]
      }
      const serviceB = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows: [rowB], warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async () => runtimeB,
        countCommits: async () => null,
        now: () => now
      })

      const snapB = await serviceB.getDashboardSnapshot({ range: 'today', now })
      expect(snapB.summary.totalCostUsd).toBeGreaterThan(0)
      expect(snapB.summary.totalCostUsd).toBeLessThan(0.01)
      expect(snapB.tokenKpis[1].bigVal).toBe('<$0.01')
      expect(snapB.agents.find((a) => a.tool === 'deepseek-harness')?.estimatedCostUsd).toBe(
        snapB.summary.totalCostUsd
      )
      expect(snapB.tokenBreakdown.byToolModel?.[0].estimatedCostUsd).toBe(snapB.summary.totalCostUsd)
    } finally {
      cache.close()
    }
  })

  it('reconciles mixed explicit and estimated OpenCode sample costs across summary, byToolModel, and metricSeries', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = new Date(2026, 11, 24, 13, 0, 0).getTime()
    const base = new Date(2026, 11, 24, 10, 0, 0).getTime()

    const row = makeRow({
      rowId: 'r-oc',
      taskKey: 'proj::oc',
      projectName: 'proj',
      taskTitle: 'Mixed cost OpenCode',
      tool: 'opencode',
      sessionId: 's-oc',
      status: 'completed',
      startedAt: base,
      endedAt: base + 30 * 60_000,
      turns: [makeTurn(0, base, base + 30 * 60_000)]
    })
    const runtime: SessionRuntimeState = {
      tool: 'opencode',
      sessionId: 's-oc',
      title: 'Mixed cost OpenCode',
      status: 'completed',
      startedAt: base,
      endedAt: base + 30 * 60_000,
      lastMessageTs: base + 30 * 60_000,
      turns: row.turns,
      tokenSamples: [
        // Sample 1: explicit $0.50
        {
          timestamp: base + 5 * 60_000,
          inputTokens: 100_000,
          outputTokens: 10_000,
          cachedTokens: 0,
          model: 'model-a',
          costUsd: 0.5
        },
        // Sample 2: no explicit cost -> opencode fallback rate ($1.2/1M in -> $0.12)
        {
          timestamp: base + 10 * 60_000,
          inputTokens: 100_000,
          outputTokens: 0,
          cachedTokens: 0,
          model: 'model-b'
        },
        // Sample 3: explicit costUsd === 0 -> fallback rate ($1.2/1M in -> $0.12)
        {
          timestamp: base + 15 * 60_000,
          inputTokens: 100_000,
          outputTokens: 0,
          cachedTokens: 0,
          model: 'model-c',
          costUsd: 0
        }
      ]
    }

    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows: [row], warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async () => runtime,
        countCommits: async () => null,
        now: () => now
      })

      const snap = await service.getDashboardSnapshot({ range: 'today', now })
      const modelSum = (snap.tokenBreakdown.byToolModel ?? []).reduce(
        (sum, item) => sum + item.estimatedCostUsd,
        0
      )
      const seriesSum = snap.metricSeries!.daily.reduce((sum, b) => sum + b.values.est_cost, 0)

      expect(snap.summary.totalCostUsd).toBeCloseTo(0.74, 4)
      expect(modelSum).toBeCloseTo(0.74, 4)
      expect(seriesSum).toBeCloseTo(0.74, 2)
    } finally {
      cache.close()
    }
  })

  it('deduplicates tag durations for shared sessions, scopes agent turns to window, keeps cross-period active tasks in avgTokensPerSubtask, and anchors cross-day metricSeries buckets', async () => {
    const cache = new AppCacheDb(':memory:')
    const dec23Start = new Date(2026, 11, 23, 10, 0, 0).getTime()
    const dec23Late = new Date(2026, 11, 23, 23, 0, 0).getTime()
    const dec24Early = new Date(2026, 11, 24, 1, 0, 0).getTime()
    const dec24Morning = new Date(2026, 11, 24, 10, 0, 0).getTime()
    const dec24Now = new Date(2026, 11, 24, 13, 0, 0).getTime()

    // Cross-day session:
    // - Turn 0 on Dec 23 (10m AI, questioning!) -> replied at Dec 23 23:00
    // - Turn 1 on Dec 24 01:00 (2h cross-midnight human wait, 20m AI, non-questioning) -> completed Dec 24 10:00
    const crossDayTurns: SessionTurn[] = [
      makeTurn(0, dec23Late - 10 * 60_000, dec23Late, true),
      makeTurn(1, dec24Early, dec24Early + 20 * 60_000, false)
    ]

    // Shared session bound to two subtasks in the same tag
    const sharedRows: GanttRow[] = [
      makeRow({
        rowId: 'r-1',
        taskKey: 'tagX::sub1',
        projectName: 'tagX',
        taskTitle: 'Sub 1',
        tool: 'codex',
        sessionId: 's-cross',
        status: 'completed',
        startedAt: dec23Late - 10 * 60_000,
        endedAt: dec24Morning,
        lastMessageTs: dec24Early + 20 * 60_000,
        turns: crossDayTurns
      }),
      makeRow({
        rowId: 'r-2',
        taskKey: 'tagX::sub2',
        projectName: 'tagX',
        taskTitle: 'Sub 2',
        tool: 'codex',
        sessionId: 's-cross',
        status: 'completed',
        startedAt: dec23Late - 10 * 60_000,
        endedAt: dec24Morning,
        lastMessageTs: dec24Early + 20 * 60_000,
        turns: crossDayTurns
      })
    ]

    const crossRuntime: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 's-cross',
      title: 'Cross day',
      status: 'completed',
      startedAt: dec23Late - 10 * 60_000,
      endedAt: dec24Morning,
      lastMessageTs: dec24Early + 20 * 60_000,
      turns: crossDayTurns,
      tokenUsage: buildTokenUsage('codex', 600_000, 60_000, 0, { isEstimated: false }),
      tokenSamples: [
        {
          timestamp: dec23Late - 5 * 60_000,
          inputTokens: 400_000,
          outputTokens: 40_000,
          cachedTokens: 0
        },
        {
          timestamp: dec24Early + 5 * 60_000,
          inputTokens: 200_000,
          outputTokens: 20_000,
          cachedTokens: 0
        }
      ]
    }

    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows: sharedRows, warnings: [], lastSyncedAt: dec24Now }),
        getSessionRuntimeState: async () => crossRuntime,
        countCommits: async () => null,
        now: () => dec24Now
      })

      // 1. Today (Dec 24):
      const todaySnap = await service.getDashboardSnapshot({ range: 'today', now: dec24Now })
      // Tag actualAiMs & actualSpanMs must NOT double-count the shared session (20m AI, 60m ask wait on Dec 24)
      expect(todaySnap.tasks[0].actualAiMs).toBe(todaySnap.flow.aiMs)
      expect(todaySnap.tasks[0].actualSpanMs).toBe(
        todaySnap.flow.aiMs + todaySnap.flow.waitMs + todaySnap.flow.askMs
      )
      // Agent matrix on Dec 24 only inspects Dec 24's turn (non-questioning, 20m) -> askRate 0%, p50 20m!
      const codexToday = todaySnap.agents.find((a) => a.tool === 'codex')!
      expect(codexToday.askRate).toBe(0)
      expect(codexToday.p50TurnMs).toBe(20 * 60_000)
      // Cross-midnight human gap (2h) is attributed to Dec 24 (when user actually sent Turn 1)
      expect(todaySnap.flow.p50HumanLatencyMs).toBe(2 * 3600_000)

      // 2. Custom historical range = Dec 23 (task completed on Dec 24, after Dec 23!):
      const dec23Snap = await service.getDashboardSnapshot({
        range: 'custom',
        customStartAt: dec23Start,
        customEndAt: dec23Late,
        now: dec24Now
      })
      // Cross-midnight human gap must NOT be double-attributed to Dec 23
      expect(dec23Snap.flow.p50HumanLatencyMs).toBe(0)
      // Agent matrix on Dec 23 only inspects Dec 23's turn (questioning, 10m) -> askRate 100%, p50 10m!
      const codexDec23 = dec23Snap.agents.find((a) => a.tool === 'codex')!
      expect(codexDec23.askRate).toBe(100)
      expect(codexDec23.p50TurnMs).toBe(10 * 60_000)
      // avgTokensPerSubtask must NOT show '—' when 440K tokens were consumed by 2 active tasks on Dec 23
      const { DashboardMetrics } = await vi.importActual<{
        DashboardMetrics: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/DashboardMetrics')
      expect(dec23Snap.summary.avgTokensPerSubtask).toBe(220_000)
      expect(dec23Snap.tokenKpis[2].bigVal).toBe('220K')
      const metricsHtml = renderToStaticMarkup(createElement(DashboardMetrics, { snapshot: dec23Snap }))
      expect(metricsHtml).toContain('2 个活跃任务')
      // metricSeries subtask_avg_duration must NOT drop to 0 when completedAt is on Dec 24
      expect(dec23Snap.metricSeries!.daily[0].values.subtask_avg_duration).toBeGreaterThan(0)

      // 3. Ongoing multi-day answering task with endedAt === null & startedAt yesterday:
      const answeringRow = makeRow({
        rowId: 'r-answering',
        taskKey: 'tagY::wip',
        projectName: 'tagY',
        taskTitle: 'Multi-day WIP',
        tool: 'codex',
        sessionId: 's-wip',
        status: 'answering',
        startedAt: dec23Start,
        endedAt: null,
        lastMessageTs: dec24Morning + 30 * 60_000,
        turns: [
          makeTurn(0, dec23Start, dec23Start + 15 * 60_000, false),
          makeTurn(1, dec24Morning, dec24Morning + 30 * 60_000, false)
        ]
      })
      const wipService = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows: [answeringRow], warnings: [], lastSyncedAt: dec24Now }),
        getSessionRuntimeState: async () => null,
        countCommits: async () => null,
        now: () => dec24Now
      })
      const wipSnap = await wipService.getDashboardSnapshot({ range: 'today', now: dec24Now })
      expect(wipSnap.subtaskKpis[1].bigVal).toBe('30 分钟')
      expect(wipSnap.metricSeries!.daily[0].values.subtask_avg_duration).toBe(30)
    } finally {
      cache.close()
    }
  })

  it('formats 59.6 minutes as 1.0h instead of 60m in formatHours', () => {
    expect(formatHours(59.6 * 60_000)).toBe('1.0h')
    expect(formatHours(59.4 * 60_000)).toBe('59m')
  })

  it.each(['zh-CN', 'en'] as const)(
    'renders the blended per-tool cost estimate question-mark infotip next to dashboard prices in %s without nesting buttons',
    async (language) => {
      setLanguagePreference(language)
      const cache = new AppCacheDb(':memory:')
      const now = new Date(2026, 11, 24, 13, 0, 0).getTime()
      const base = new Date(2026, 11, 24, 10, 0, 0).getTime()
      const row = makeRow({
        rowId: 'r-tip',
        taskKey: 'proj::tip',
        projectName: 'proj',
        taskTitle: 'Cost tip task',
        tool: 'codex',
        sessionId: 's-tip',
        status: 'completed',
        startedAt: base,
        endedAt: base + 15 * 60_000,
        turns: [makeTurn(0, base, base + 15 * 60_000)]
      })
      const runtime: SessionRuntimeState = {
        tool: 'codex',
        sessionId: 's-tip',
        title: 'Cost tip task',
        status: 'completed',
        startedAt: base,
        endedAt: base + 15 * 60_000,
        lastMessageTs: base + 15 * 60_000,
        turns: row.turns,
        tokenUsage: buildTokenUsage('codex', 500_000, 50_000, 100_000, { isEstimated: false }),
        tokenSamples: [
          {
            timestamp: base + 5 * 60_000,
            inputTokens: 500_000,
            outputTokens: 50_000,
            cachedTokens: 100_000
          }
        ]
      }

      try {
        const service = new AnalyticsService({
          cache,
          getBoard: async () => ({ rows: [row], warnings: [], lastSyncedAt: now }),
          getSessionRuntimeState: async () => runtime,
          countCommits: async () => null,
          now: () => now
        })
        const snap = await service.getDashboardSnapshot({ range: 'today', now })
        const expectedTip =
          language === 'en'
            ? 'Estimated using blended per-tool rates, not exact billing'
            : '按工具融合单价估算，非账单精确值'

        const [
          { DashboardMetrics },
          { DashboardDecisions },
          { DashboardMetricChart },
          { DashboardTasks },
          { DashboardSubtaskTable }
        ] = await Promise.all([
          vi.importActual<{
            DashboardMetrics: ComponentType<Record<string, unknown>>
          }>('../src/renderer/src/components/DashboardMetrics'),
          vi.importActual<{ DashboardDecisions: ComponentType<Record<string, unknown>> }>(
            '../src/renderer/src/components/DashboardDecisions'
          ),
          vi.importActual<{ DashboardMetricChart: ComponentType<Record<string, unknown>> }>(
            '../src/renderer/src/components/DashboardMetricChart'
          ),
          vi.importActual<{ DashboardTasks: ComponentType<Record<string, unknown>> }>(
            '../src/renderer/src/components/DashboardTasks'
          ),
          vi.importActual<{ DashboardSubtaskTable: ComponentType<Record<string, unknown>> }>(
            '../src/renderer/src/components/DashboardView'
          )
        ])

        const expectedTokenSub =
          language === 'en' ? 'In 500K · Out 50K · Cached 100K' : '输入 500K · 输出 50K · 缓存 100K'
        expect(snap.tokenKpis[0].sub).toBe(expectedTokenSub)
        expect(snap.tokenKpis[0].sub).not.toContain('%')
        // Estimated cost has no task target / budget pass badge, matching Total tokens
        expect(snap.tokenKpis[1].passed).toBeNull()
        expect(snap.tokenKpis[1].sub).not.toContain('预算')
        expect(snap.tokenKpis[1].sub).not.toContain('Budget')

        const metricsHtml = renderToStaticMarkup(createElement(DashboardMetrics, { snapshot: snap }))
        expect(metricsHtml).toContain(expectedTokenSub)
        expect(metricsHtml).not.toContain('预算')
        expect(metricsHtml).not.toContain('Budget')
        expect(metricsHtml).toContain(`data-cost-estimate-tip="true"`)
        expect(metricsHtml).toContain(expectedTip)
        // Inside MetricCard trigger button, the tip must be rendered as a non-interactive <span>, never a nested <button>
        const triggerMatches = Array.from(
          metricsHtml.matchAll(/<button[^>]*class="metric-card-trigger"[^>]*>([\s\S]*?)<\/button>/g)
        )
        expect(triggerMatches).toHaveLength(7)
        for (const match of triggerMatches) {
          expect(match[1]).not.toContain('<button')
        }

        // Verify avg_tokens_per_task detail dialog shows per-task input/output/cached breakdown, omits the tool/model table, and est_cost omits targetConfig
        const { readFileSync } = await import('node:fs')
        const { resolve } = await import('node:path')
        const metricsSrc = readFileSync(
          resolve(process.cwd(), 'src/renderer/src/components/DashboardMetrics.tsx'),
          'utf8'
        )
        expect(metricsSrc).toContain("detail.id === 'avg_tokens_per_task'")
        expect(metricsSrc).not.toContain('TokenToolModelBreakdown')
        expect(metricsSrc).not.toContain('costBudgetUsd')

        const decisionsHtml = renderToStaticMarkup(
          createElement(DashboardDecisions, { snapshot: snap, local: dashboardOverview(snap) })
        )
        expect(decisionsHtml).toContain(`data-cost-estimate-tip="true"`)
        expect(decisionsHtml).toContain(expectedTip)

        const chartHtml = renderToStaticMarkup(
          createElement(DashboardMetricChart, {
            snapshot: snap,
            metricId: 'est_cost',
            title: snap.tokenKpis[1].title,
            bigVal: snap.tokenKpis[1].bigVal,
            deltaText: snap.tokenKpis[1].deltaText,
            accentColor: '#16A34A'
          })
        )
        expect(chartHtml).toContain(`data-cost-estimate-tip="true"`)
        expect(chartHtml).toContain(expectedTip)

        const tasksHtml = renderToStaticMarkup(
          createElement(DashboardTasks, {
            tasks: snap.tasks,
            projects: snap.projects,
            totalTokens: snap.tokenBreakdown.totalTokens,
            totalCostUsd: snap.summary.totalCostUsd,
            selected: null,
            onSelect: () => {},
            risksOnly: false,
            onRisksOnly: () => {}
          })
        )
        expect(tasksHtml).toContain(`data-cost-estimate-tip="true"`)
        expect(tasksHtml).toContain(expectedTip)

        const tableHtml = renderToStaticMarkup(
          createElement(DashboardSubtaskTable, {
            subtasks: snap.subtasks,
            statusFilter: 'all'
          })
        )
        expect(tableHtml).toContain(`data-cost-estimate-tip="true"`)
        expect(tableHtml).toContain(expectedTip)
        expect(tableHtml).not.toContain('验收完成')
        expect(tableHtml).not.toContain('Approve')

        // Confirm DashboardView has no task status mutation calls
        const viewSrc = readFileSync(
          resolve(process.cwd(), 'src/renderer/src/components/DashboardView.tsx'),
          'utf8'
        )
        expect(viewSrc).not.toContain('setSubtaskCompletion')
        expect(viewSrc).not.toContain('onToggleComplete')
      } finally {
        cache.close()
      }
    }
  )
})
