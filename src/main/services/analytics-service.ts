import { MAX_CUSTOM_RANGE_DAYS } from '../../shared/day-range'
import { sessionKey } from '../../shared/agents'
import type {
  BoardSnapshot,
  DashboardQueryInput,
  DashboardRange,
  DashboardSnapshot,
  GanttRow,
  SessionRuntimeState,
  SessionTokenUsage,
  SessionTurn,
  ToolType
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import { countGitCommitsInRange } from './project-git-service'
import { KEY_DASHBOARD_TARGETS, parseDashboardTargetsByRange } from './settings-store'
import {
  computeTokenUsageByModelInWindow,
  computeTokenUsageInWindow
} from './token-pricing'
import {
  computeDashboardRangeBounds,
  computeIntervalConcurrency
} from './analytics/time-math'
import {
  aggregatePeriodMetrics,
  buildDashboardKpis,
  computeAutomationFunnel,
  type PeriodMetricsInternal
} from './analytics/aggregators'

export { MAX_CUSTOM_RANGE_DAYS, computeDashboardRangeBounds, computeIntervalConcurrency }

export interface AnalyticsServiceDeps {
  cache: AppCacheDb
  getBoard: (windowStart: number, windowEnd: number) => Promise<BoardSnapshot>
  getSessionRuntimeState: (tool: ToolType, sessionId: string) => Promise<SessionRuntimeState | null>
  countCommits?: typeof countGitCommitsInRange
  now?: () => number
}

/**
 * Aggregates real Tasks (grouped by projectName), Subtasks (by taskKey, deduped across 1:N sessions),
 * AI interaction telemetry, and Token/Cost metrics across today/week/month windows with period-over-period deltas.
 */
export class AnalyticsService {
  private readonly deps: AnalyticsServiceDeps

  constructor(deps: AnalyticsServiceDeps) {
    this.deps = deps
  }

  async getDashboardSnapshot(input: DashboardQueryInput): Promise<DashboardSnapshot> {
    const nowMs = input.now ?? (this.deps.now ?? Date.now)()
    const bounds = computeDashboardRangeBounds(
      input.range,
      nowMs,
      input.customStartAt,
      input.customEndAt
    )
    const customTargetOverrides = parseDashboardTargetsByRange(
      this.deps.cache.getSetting(KEY_DASHBOARD_TARGETS)
    )[input.range]
    if (customTargetOverrides) {
      bounds.targets = { ...bounds.targets, ...customTargetOverrides }
      if (bounds.targets.subtaskConcurrencyMin > bounds.targets.subtaskConcurrencyMax) {
        const tmp = bounds.targets.subtaskConcurrencyMin
        bounds.targets.subtaskConcurrencyMin = bounds.targets.subtaskConcurrencyMax
        bounds.targets.subtaskConcurrencyMax = tmp
      }
    }
    const localCompletions = this.deps.cache.getLocalCompletions()

    const [currBoard, prevBoard] = await Promise.all([
      // Dashboard ends are inclusive. The board uses [start, end).
      this.deps.getBoard(bounds.startAt, bounds.endAt + 1),
      this.deps.getBoard(bounds.prevStartAt, bounds.prevEndAt + 1)
    ])

    // Collect git commit counts for linked local project folders (cached 5 min)
    const projects = this.deps.cache.listProjects()
    const commitsByProjectId = new Map<string, number>()
    const projectNameById = new Map<string, string>()
    const projectIdByNameLower = new Map<string, string>()
    const countCommitsFn = this.deps.countCommits ?? countGitCommitsInRange
    await Promise.all(
      projects.map(async (proj) => {
        projectNameById.set(proj.id, proj.name)
        projectIdByNameLower.set(proj.name.toLowerCase(), proj.id)
        const count = await countCommitsFn(proj.rootPath, bounds.startAt, bounds.endAt)
        if (count !== null) {
          commitsByProjectId.set(proj.id, count)
        }
      })
    )

    const automations = this.deps.cache.listCalendarAutomations()
    const stoppedAtByEvent = new Map<string, number | null>()
    for (const automation of automations) {
      if (automation.runState === 'cancelled' || automation.runState === 'dropped') {
        stoppedAtByEvent.set(automation.eventId, automation.closedAt ?? null)
      }
    }
    const [curr, prev] = await Promise.all([
      this.computePeriodMetrics({
        rows: currBoard.rows,
        range: input.range,
        startAt: bounds.startAt,
        endAt: bounds.endAt,
        nowMs,
        cycleInDays: bounds.targets.cycleInDays,
        isHistoricalBaseline: false,
        taskGroupFilter: input.taskGroupName ?? null,
        toolFilter: input.tool ?? null,
        localCompletions,
        stoppedAtByEvent,
        commitsByProjectId,
        projectNameById,
        projectIdByNameLower
      }),
      this.computePeriodMetrics({
        rows: prevBoard.rows,
        range: input.range,
        startAt: bounds.prevStartAt,
        endAt: bounds.prevEndAt,
        nowMs: bounds.prevEndAt,
        cycleInDays: bounds.targets.cycleInDays,
        isHistoricalBaseline: true,
        taskGroupFilter: input.taskGroupName ?? null,
        toolFilter: input.tool ?? null,
        localCompletions,
        stoppedAtByEvent,
        commitsByProjectId: new Map(),
        projectNameById: new Map(),
        projectIdByNameLower: new Map()
      })
    ])

    const automation = computeAutomationFunnel({
      automations,
      effectiveEvents: this.deps.cache.getEffectiveCalendarEvents(),
      startAt: bounds.startAt,
      endAt: bounds.endAt,
      taskGroupName: input.taskGroupName,
      tool: input.tool
    })

    const {
      taskKpis,
      subtaskKpis,
      tokenKpis,
      inputSharePct,
      outputSharePct,
      cacheHitPct,
      avgTokensPerSubtask
    } = buildDashboardKpis({ curr, prev, targets: bounds.targets })

    const totalFlowMs = curr.flowAiMs + curr.flowWaitMs + curr.flowAskMs
    const flowEfficiencyPct =
      totalFlowMs > 0 ? Math.round((curr.flowAiMs / totalFlowMs) * 100) : 0

    return {
      range: input.range,
      rangeLabel: bounds.rangeLabel,
      prevLabel: bounds.prevLabel,
      startAt: bounds.startAt,
      endAt: bounds.endAt,
      generatedAt: nowMs,
      summary: {
        prevStartAt: bounds.prevStartAt,
        prevEndAt: bounds.prevEndAt,
        targets: bounds.targets,
        taskDone: curr.taskDone,
        taskInProg: curr.taskInProg,
        taskTodo: curr.taskTodo,
        taskOnTimeDone: curr.taskOnTimeDone,
        taskTotalCycleMs: curr.taskTotalCycleMs,
        subDone: curr.subDone,
        subInProg: curr.subInProg,
        subTodo: curr.subTodo,
        subOnTimeDone: curr.subOnTimeDone,
        subOnTimePct: curr.subOnTimePct,
        subTotalDurMs: curr.subTotalDurMs,
        subActiveCount: curr.subActiveCount,
        subTokenActiveCount: curr.subTokenActiveCount,
        subConcurrencyPeak: curr.subConcurrencyPeak,
        avgTokensPerSubtask,
        totalCostUsd: curr.totalCostUsd
      },
      taskKpis,
      subtaskKpis,
      tokenKpis,
      tasks: curr.tasks,
      subtasks: curr.subtasks,
      projects: curr.projects,
      agents: curr.agents,
      trend: curr.trend,
      flow: {
        aiMs: curr.flowAiMs,
        waitMs: curr.flowWaitMs,
        askMs: curr.flowAskMs,
        flowEfficiencyPct,
        p50HumanLatencyMs: curr.p50HumanLatencyMs,
        peakAgentConcurrency: curr.peakAgentConcurrency,
        lowTurnPassRatePct: curr.lowTurnPassRatePct
      },
      tokenBreakdown: {
        inputTokens: curr.totalInputTokens,
        outputTokens: curr.totalOutputTokens,
        cachedTokens: curr.totalCachedTokens,
        totalTokens: curr.totalTokens,
        inputSharePct,
        outputSharePct,
        cacheHitPct,
        cacheSavedUsd: Number(curr.cacheSavedUsd.toFixed(2)),
        hasEstimated: curr.hasEstimatedTokens > 0,
        byToolModel: curr.byToolModel
      },
      automation,
      metricSeries: curr.metricSeries
    }
  }

  private async computePeriodMetrics(params: {
    rows: GanttRow[]
    range: DashboardRange
    startAt: number
    endAt: number
    nowMs: number
    cycleInDays: boolean
    isHistoricalBaseline: boolean
    taskGroupFilter: string | null
    toolFilter: ToolType | null
    localCompletions: ReturnType<AppCacheDb['getLocalCompletions']>
    stoppedAtByEvent: ReadonlyMap<string, number | null>
    commitsByProjectId: Map<string, number>
    projectNameById: Map<string, string>
    projectIdByNameLower: Map<string, string>
  }): Promise<PeriodMetricsInternal> {
    const { rows, startAt, endAt } = params

    // Load exact token usage per unique session (fast via adapter mtime/size LRU cache)
    const uniqueSessions = new Map<string, { tool: ToolType; sessionId: string; turns: SessionTurn[] }>()
    for (const row of rows) {
      if (row.tool && row.sessionId) {
        const key = sessionKey(row.tool, row.sessionId)
        if (!uniqueSessions.has(key)) {
          uniqueSessions.set(key, { tool: row.tool, sessionId: row.sessionId, turns: row.turns })
        }
      }
    }

    const sessionTokenMap = new Map<string, SessionTokenUsage>()
    const sessionTokenByModelMap = new Map<string, SessionTokenUsage[]>()
    const sessionRuntimeMap = new Map<string, SessionRuntimeState | null>()
    await Promise.all(
      Array.from(uniqueSessions.entries()).map(async ([key, ref]) => {
        try {
          const runtime = await this.deps.getSessionRuntimeState(ref.tool, ref.sessionId)
          sessionRuntimeMap.set(key, runtime)
          sessionTokenMap.set(
            key,
            computeTokenUsageInWindow(ref.tool, runtime, ref.turns, startAt, endAt)
          )
          sessionTokenByModelMap.set(
            key,
            computeTokenUsageByModelInWindow(ref.tool, runtime, ref.turns, startAt, endAt)
          )
        } catch {
          sessionRuntimeMap.set(key, null)
          sessionTokenMap.set(
            key,
            computeTokenUsageInWindow(ref.tool, null, ref.turns, startAt, endAt)
          )
          sessionTokenByModelMap.set(
            key,
            computeTokenUsageByModelInWindow(ref.tool, null, ref.turns, startAt, endAt)
          )
        }
      })
    )

    return aggregatePeriodMetrics({
      ...params,
      uniqueSessions,
      sessionRuntimeMap,
      sessionTokenMap,
      sessionTokenByModelMap
    })
  }
}
