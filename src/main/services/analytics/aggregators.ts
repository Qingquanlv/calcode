import { formatTokensCompact } from '../../../shared/format'
import { getLocale, t } from '../../../shared/i18n'
import { DASHBOARD_TOOLS, sessionKey, TOOL_LABELS } from '../../../shared/agents'
import {
  computeActiveMsInWindow,
  extractActiveIntervalsInWindow,
  mergeIntervals
} from '../../../shared/active-time'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  DashboardAgentRow,
  DashboardKpiItem,
  DashboardMetricBucket,
  DashboardProjectRow,
  DashboardRange,
  DashboardSubtaskRow,
  DashboardSubtaskSession,
  DashboardTargets,
  DashboardTaskRow,
  DashboardTokenUsageEntry,
  DashboardTrendPoint,
  GanttRow,
  SessionRuntimeState,
  SessionStatus,
  SessionTokenUsage,
  SessionTurn,
  ToolType
} from '../../../shared/types'
import type { AppCacheDb } from '../../db/app-cache'
import { calculateTokenCostUsd } from '../token-pricing'
import {
  buildMetricSeries,
  buildTrendBuckets,
  computeIntervalConcurrency,
  computeWaitDurations,
  formatPctDelta,
  formatPpDelta,
  median,
  resolveRowGroupName,
  resolveRowStateAsOf
} from './time-math'

const ON_TIME_GRACE_MS = 15 * 60_000

const STATUS_PRIORITY: Record<SessionStatus, number> = {
  error: 7,
  questioning: 6,
  answering: 5,
  answered: 4,
  unlinked: 3,
  completed: 2,
  cancelled: 1
}

export interface PeriodMetricsInternal {
  tasks: DashboardTaskRow[]
  subtasks: DashboardSubtaskRow[]
  projects: DashboardProjectRow[]
  agents: DashboardAgentRow[]
  trend: DashboardTrendPoint[]
  taskDone: number
  taskInProg: number
  taskTodo: number
  taskOnTimeDone: number
  taskOnTimePct: number
  taskTotalCycleMs: number
  taskMedianCycleMs: number
  taskCycleCount: number
  subDone: number
  subInProg: number
  subTodo: number
  subOnTimeDone: number
  subOnTimePct: number
  subTotalDurMs: number
  subActiveCount: number
  subTokenActiveCount: number
  subAvgDurMs: number
  subConcurrencyAvg: number
  subConcurrencyPeak: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCachedTokens: number
  totalTokens: number
  totalCostUsd: number
  cacheSavedUsd: number
  hasEstimatedTokens: number
  byToolModel: DashboardTokenUsageEntry[]
  metricSeries: {
    hourly: DashboardMetricBucket[]
    daily: DashboardMetricBucket[]
  }
  flowAiMs: number
  flowWaitMs: number
  flowAskMs: number
  p50HumanLatencyMs: number
  peakAgentConcurrency: number
  lowTurnPassRatePct: number
}

interface PeriodAggregationInput {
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
  uniqueSessions: Map<string, { tool: ToolType; sessionId: string; turns: SessionTurn[] }>
  sessionRuntimeMap: Map<string, SessionRuntimeState | null>
  sessionTokenMap: Map<string, SessionTokenUsage>
  sessionTokenByModelMap: Map<string, SessionTokenUsage[]>
}

interface AgentAccumulator {
  sessions: number
  completed: number
  closedOrNonAnswering: number
  turnDurationsMs: number[]
  totalRepliedTurns: number
  questioningTurns: number
  closedTurnsList: number[]
  errors: number
  tokens: number
  costUsd: number
  hasEstimated: boolean
}

interface ToolModelAccumulator {
  tool: ToolType
  model: string
  sessionKeys: Set<string>
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  estimatedCostUsd: number
  cacheSavedUsd: number
  isEstimated: boolean
}

interface ProjectAccumulator {
  id: string
  name: string
  totalSubtasks: number
  doneSubtasks: number
  sessionKeys: Set<string>
}

function inferAgentProfile(stats: {
  tool: ToolType
  sessions: number
  completedRate: number
  p50TurnMs: number
  askRate: number
  avgTokensPerSession: number
}): string {
  if (stats.sessions === 0) return t('本周期暂无会话')
  if (stats.p50TurnMs > 0 && stats.p50TurnMs <= 120_000 && stats.completedRate >= 85) {
    return t('高频快速迭代 / 响应敏捷')
  }
  if (stats.tool === 'deepseek-harness') return t('低成本定向修复与单测')
  if (stats.askRate >= 25) return t('严谨澄清型 / 适合复杂需求对齐')
  if (stats.avgTokensPerSession >= 800_000) return t('重型深度重构主力')
  if (stats.completedRate >= 85) return t('稳定端到端交付主力')
  return t('综合任务协同执行')
}

function buildTaskRows(params: {
  allSubtasks: DashboardSubtaskRow[]
  unfinishedGroupsOutsideTool: ReadonlySet<string>
  groupSessionKeys: ReadonlyMap<string, Set<string>>
  groupFlowTotals: ReadonlyMap<string, { aiMs: number; spanMs: number }>
  sessionTokenMap: ReadonlyMap<string, SessionTokenUsage>
  groupProjectIds: ReadonlyMap<string, Set<string>>
  commitsByProjectId: ReadonlyMap<string, number>
}): { allTaskRows: DashboardTaskRow[]; taskDoneAtByGroup: Map<string, number | null> } {
  const {
    allSubtasks,
    unfinishedGroupsOutsideTool,
    groupSessionKeys,
    groupFlowTotals,
    sessionTokenMap,
    groupProjectIds,
    commitsByProjectId
  } = params

  const tasksByGroup = new Map<string, DashboardSubtaskRow[]>()
  for (const sub of allSubtasks) {
    const list = tasksByGroup.get(sub.taskGroupName) ?? []
    list.push(sub)
    tasksByGroup.set(sub.taskGroupName, list)
  }

  const taskDoneAtByGroup = new Map<string, number | null>()
  const allTaskRows: DashboardTaskRow[] = []
  for (const [groupName, groupSubs] of tasksByGroup.entries()) {
    const effectiveSubs = groupSubs.filter((s) => s.status !== 'cancelled')
    if (!effectiveSubs.length) continue
    const doneSubs = effectiveSubs.filter((s) => s.status === 'completed')
    const todoSubs = effectiveSubs.filter((s) => s.status === 'unlinked')
    const inProgSubs = effectiveSubs.filter(
      (s) => s.status !== 'completed' && s.status !== 'unlinked'
    )
    const hasUnfinishedOutsideTool = unfinishedGroupsOutsideTool.has(groupName)

    let taskStatus: 'completed' | 'in_progress' | 'todo' = 'todo'
    if (doneSubs.length === effectiveSubs.length && !hasUnfinishedOutsideTool) {
      taskStatus = 'completed'
    } else if (doneSubs.length > 0 || inProgSubs.length > 0 || hasUnfinishedOutsideTool) {
      taskStatus = 'in_progress'
    }

    // User formula: On-Time = all subtasks of this task were completed on time
    const onTime =
      taskStatus === 'completed' &&
      doneSubs.length > 0 &&
      doneSubs.every((s) => s.overdueMs === 0)

    const starts = effectiveSubs.map((s) => s.startedAt).filter((v): v is number => v !== null)
    const ends = effectiveSubs
      .map((s) => s.completedAt ?? s.endedAt)
      .filter((v): v is number => v !== null)
    const minStart = starts.length > 0 ? Math.min(...starts) : null
    const maxEnd = ends.length > 0 ? Math.max(...ends) : null
    const cycleMs = minStart !== null && maxEnd !== null && maxEnd > minStart ? maxEnd - minStart : 0
    if (taskStatus === 'completed') {
      taskDoneAtByGroup.set(groupName, maxEnd)
    }

    const plannedMs = effectiveSubs.reduce((sum, s) => sum + s.plannedMs, 0)
    const dedupedFlow = groupFlowTotals.get(groupName)
    const actualAiMs =
      dedupedFlow !== undefined
        ? dedupedFlow.aiMs
        : effectiveSubs.reduce((sum, s) => sum + s.aiMs, 0)
    const actualSpanMs =
      dedupedFlow !== undefined
        ? dedupedFlow.spanMs
        : effectiveSubs.reduce((sum, s) => sum + s.aiMs + s.waitMs + s.askMs, 0)

    // Deduplicate token/cost per unique session within the task group so shared sessions are never double-counted.
    const uniqueGroupSessions = groupSessionKeys.get(groupName)
    let groupTokens = 0
    let groupCost = 0
    let groupTokenEstimated = false
    if (uniqueGroupSessions && uniqueGroupSessions.size > 0) {
      for (const sKey of uniqueGroupSessions) {
        const usage = sessionTokenMap.get(sKey)
        if (!usage) continue
        groupTokens += usage.totalTokens
        groupCost += usage.estimatedCostUsd
        if (usage.isEstimated) groupTokenEstimated = true
      }
    } else {
      groupTokens = effectiveSubs.reduce((sum, s) => sum + s.totalTokens, 0)
      groupCost = effectiveSubs.reduce((sum, s) => sum + s.estimatedCostUsd, 0)
      groupTokenEstimated = effectiveSubs.some((s) => s.tokenEstimated)
    }

    const matchedProjectIds = groupProjectIds.get(groupName)
    let commits: number | null = null
    if (matchedProjectIds && matchedProjectIds.size > 0) {
      let sumCommits = 0
      let foundAny = false
      for (const projId of matchedProjectIds) {
        const count = commitsByProjectId.get(projId)
        if (count !== undefined) {
          sumCommits += count
          foundAny = true
        }
      }
      commits = foundAny ? sumCommits : null
    }

    const openSubs = effectiveSubs.filter((s) => s.status !== 'completed')
    const activeOverdueCount = openSubs.filter((s) => s.overdueMs > 0).length
    const activeBlockedCount = openSubs.filter(
      (s) => s.status === 'questioning' || s.status === 'error'
    ).length
    const activeReviewCount = openSubs.filter((s) => s.status === 'answered').length

    // Only active (unfinished) issues flag a tag for attention; completed tasks do not inflate risk noise.
    const risks: string[] = []
    if (activeBlockedCount > 0) risks.push(t('阻塞/报错 {0} 项', activeBlockedCount))
    if (activeOverdueCount > 0) risks.push(t('超期 {0} 项', activeOverdueCount))
    if (activeReviewCount > 0) risks.push(t('待验收 {0} 项', activeReviewCount))

    const totalCount = Math.max(1, effectiveSubs.length)
    const penaltyOverdue = Math.min(35, Math.round((activeOverdueCount / totalCount) * 40))
    const penaltyBlocked = Math.min(25, activeBlockedCount * 12)
    const penaltyReview = Math.min(20, activeReviewCount * 5)
    const penaltyWip = Math.min(20, Math.max(0, inProgSubs.length - 3) * 5)
    const health = Math.max(15, 100 - penaltyOverdue - penaltyBlocked - penaltyReview - penaltyWip)

    allTaskRows.push({
      id: groupName,
      name: groupName,
      status: taskStatus,
      onTime,
      health,
      cycleMs,
      doneSubtasks: doneSubs.length,
      totalSubtasks: effectiveSubs.length,
      inProgSubtasks: inProgSubs.length,
      todoSubtasks: todoSubs.length,
      plannedMs,
      actualAiMs,
      actualSpanMs,
      totalTokens: groupTokens,
      estimatedCostUsd: Number(groupCost.toFixed(4)),
      tokenEstimated: groupTokenEstimated,
      commits,
      lastActiveAt: maxEnd ?? minStart,
      risks,
      activeBlockedCount,
      activeOverdueCount,
      activeReviewCount
    })
  }

  // Sort tags: active attention first (blocked/overdue/review), then by token spend and task count; keep untagged below named tags on ties.
  allTaskRows.sort((a, b) => {
    const aActive = (a.activeBlockedCount ?? 0) + (a.activeOverdueCount ?? 0) + (a.activeReviewCount ?? 0)
    const bActive = (b.activeBlockedCount ?? 0) + (b.activeOverdueCount ?? 0) + (b.activeReviewCount ?? 0)
    const aUrgent = Number(aActive > 0)
    const bUrgent = Number(bActive > 0)
    if (aUrgent !== bUrgent) return bUrgent - aUrgent
    if (b.totalTokens !== a.totalTokens) return b.totalTokens - a.totalTokens
    if (b.totalSubtasks !== a.totalSubtasks) return b.totalSubtasks - a.totalSubtasks
    if (Boolean(a.name) !== Boolean(b.name)) return a.name ? -1 : 1
    return a.name.localeCompare(b.name, getLocale())
  })

  return { allTaskRows, taskDoneAtByGroup }
}

function buildProjectRows(
  projectAcc: ReadonlyMap<string, ProjectAccumulator>,
  sessionTokenMap: ReadonlyMap<string, SessionTokenUsage>,
  commitsByProjectId: ReadonlyMap<string, number>
): DashboardProjectRow[] {
  return Array.from(projectAcc.values())
    .map((entry) => {
      let projTokens = 0
      let projCost = 0
      let projEstimated = false
      for (const sKey of entry.sessionKeys) {
        const usage = sessionTokenMap.get(sKey)
        if (!usage) continue
        projTokens += usage.totalTokens
        projCost += usage.estimatedCostUsd
        if (usage.isEstimated) projEstimated = true
      }
      return {
        id: entry.id,
        name: entry.name,
        commits: commitsByProjectId.get(entry.id) ?? null,
        totalSubtasks: entry.totalSubtasks,
        doneSubtasks: entry.doneSubtasks,
        totalTokens: projTokens,
        estimatedCostUsd: Number(projCost.toFixed(4)),
        tokenEstimated: projEstimated
      }
    })
    .sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        (b.commits ?? -1) - (a.commits ?? -1) ||
        b.totalSubtasks - a.totalSubtasks ||
        a.name.localeCompare(b.name, getLocale())
    )
}

function buildAgentRows(agentAcc: ReadonlyMap<ToolType, AgentAccumulator>): DashboardAgentRow[] {
  return DASHBOARD_TOOLS.map((tool) => {
    const acc = agentAcc.get(tool)!
    const completedRate =
      acc.closedOrNonAnswering > 0
        ? Math.round((acc.completed / acc.closedOrNonAnswering) * 100)
        : 0
    const p50TurnMs = Math.round(median(acc.turnDurationsMs))
    const askRate =
      acc.totalRepliedTurns > 0
        ? Math.round((acc.questioningTurns / acc.totalRepliedTurns) * 100)
        : 0
    const avgCloseTurns =
      acc.closedTurnsList.length > 0
        ? Number(
            (
              acc.closedTurnsList.reduce((s, n) => s + n, 0) / acc.closedTurnsList.length
            ).toFixed(1)
          )
        : 0
    const errorRate =
      acc.sessions > 0 ? Math.round((acc.errors / acc.sessions) * 100) : 0
    const avgTokensPerSession = acc.sessions > 0 ? Math.round(acc.tokens / acc.sessions) : 0
    return {
      tool,
      label: TOOL_LABELS[tool],
      sessions: acc.sessions,
      completedRate,
      p50TurnMs,
      askRate,
      avgCloseTurns,
      errorRate,
      totalTokens: acc.tokens,
      estimatedCostUsd: Number(acc.costUsd.toFixed(4)),
      avgTokensPerSession,
      tokenEstimated: acc.hasEstimated,
      profile: inferAgentProfile({
        tool,
        sessions: acc.sessions,
        completedRate,
        p50TurnMs,
        askRate,
        avgTokensPerSession
      })
    }
  }).sort((a, b) => b.sessions - a.sessions || b.totalTokens - a.totalTokens)
}

function buildTokenUsageByToolModel(
  toolModelAcc: ReadonlyMap<string, ToolModelAccumulator>
): DashboardTokenUsageEntry[] {
  return Array.from(toolModelAcc.values())
    .map((entry) => ({
      tool: entry.tool,
      model: entry.model,
      sessions: entry.sessionKeys.size,
      inputTokens: entry.inputTokens,
      outputTokens: entry.outputTokens,
      cachedTokens: entry.cachedTokens,
      totalTokens: entry.totalTokens,
      estimatedCostUsd: Number(entry.estimatedCostUsd.toFixed(4)),
      cacheSavedUsd: Number(entry.cacheSavedUsd.toFixed(2)),
      isEstimated: entry.isEstimated
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.estimatedCostUsd - a.estimatedCostUsd)
}

export function aggregatePeriodMetrics(input: PeriodAggregationInput): PeriodMetricsInternal {
  const {
    rows,
    range,
    startAt,
    endAt,
    nowMs,
    cycleInDays,
    isHistoricalBaseline,
    taskGroupFilter,
    toolFilter,
    localCompletions,
    stoppedAtByEvent,
    commitsByProjectId,
    projectNameById,
    projectIdByNameLower,
    uniqueSessions,
    sessionRuntimeMap,
    sessionTokenMap,
    sessionTokenByModelMap
  } = input

  // Track tasks that still have unfinished non-cancelled work outside the active toolFilter
  // so filtering by a single agent never falsely promotes a partially-finished task to completed.
  const unfinishedGroupsOutsideTool = new Set<string>()
  if (toolFilter) {
    for (const row of rows) {
      if (row.tool === toolFilter) continue
      const resolved = resolveRowStateAsOf(
        row,
        localCompletions(row.taskKey, row.tool, row.sessionId),
        stoppedAtByEvent,
        endAt,
        isHistoricalBaseline
      )
      if (resolved.status !== 'completed' && resolved.status !== 'cancelled') {
        unfinishedGroupsOutsideTool.add(resolveRowGroupName(row))
      }
    }
  }

  // Deduplicate 1:N GanttRows into Subtasks by taskKey
  const byTaskKey = new Map<string, GanttRow[]>()
  for (const row of rows) {
    if (toolFilter && row.tool !== toolFilter) continue
    const list = byTaskKey.get(row.taskKey) ?? []
    list.push(row)
    byTaskKey.set(row.taskKey, list)
  }

  const allSubtasks: DashboardSubtaskRow[] = []
  const allSubtaskActiveIntervals: Array<{ start: number; end: number }> = []
  const scopedSubtaskIntervals: Array<{ taskKey: string; intervals: Array<{ start: number; end: number }> }> = []
  const sessionActiveIntervals = new Map<string, Array<{ start: number; end: number }>>()
  const sessionSubtaskKeys = new Map<string, Set<string>>()
  const groupSessionKeys = new Map<string, Set<string>>()
  const groupFlowTotals = new Map<string, { aiMs: number; spanMs: number; seenSessions: Set<string> }>()
  const groupProjectIds = new Map<string, Set<string>>()
  const projectAcc = new Map<string, ProjectAccumulator>()
  const allHumanGapsMs: number[] = []
  const seenFlowSessions = new Set<string>()
  let flowAiMs = 0
  let flowWaitMs = 0
  let flowAskMs = 0
  const trendBuckets = buildTrendBuckets(range, startAt, endAt)
  const trendBucketAiMs = new Array<number>(trendBuckets.length).fill(0)
  const trendData: DashboardTrendPoint[] = trendBuckets.map((b) => ({
    label: b.label,
    added: 0,
    done: 0,
    aiMinutes: 0
  }))

  // Agent aggregation (deduped by session key)
  const seenAgentSessions = new Set<string>()
  const agentAcc = new Map<ToolType, AgentAccumulator>()
  for (const tool of DASHBOARD_TOOLS) {
    agentAcc.set(tool, {
      sessions: 0,
      completed: 0,
      closedOrNonAnswering: 0,
      turnDurationsMs: [],
      totalRepliedTurns: 0,
      questioningTurns: 0,
      closedTurnsList: [],
      errors: 0,
      tokens: 0,
      costUsd: 0,
      hasEstimated: false
    })
  }

  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalCachedTokens = 0
  let totalTokens = 0
  let totalCostUsd = 0
  let cacheSavedUsd = 0
  let hasEstimatedTokens = 0
  const countedTokenSessions = new Set<string>()
  const toolModelAcc = new Map<string, ToolModelAccumulator>()

  for (const [taskKey, groupRows] of byTaskKey.entries()) {
    const rep = groupRows[0]
    const taskGroupName = resolveRowGroupName(rep)

    // Record linked local project IDs for repo-level Git commit attribution
    const projSet = groupProjectIds.get(taskGroupName) ?? new Set<string>()
    const subtaskProjectIds = new Set<string>()
    for (const r of groupRows) {
      if (r.projectId && (projectNameById.has(r.projectId) || commitsByProjectId.has(r.projectId))) {
        projSet.add(r.projectId)
        subtaskProjectIds.add(r.projectId)
        continue
      }
      const candidates = [r.linkedProjectName, r.projectName, taskGroupName]
      for (const name of candidates) {
        const clean = name?.trim().toLowerCase()
        if (!clean) continue
        const matchedId = projectIdByNameLower.get(clean)
        if (matchedId) {
          projSet.add(matchedId)
          subtaskProjectIds.add(matchedId)
          break
        }
      }
    }
    if (projSet.size > 0) {
      groupProjectIds.set(taskGroupName, projSet)
    }

    // Planned blocks (same taskKey shares plannedBlocks)
    const plannedBlocks = rep.plannedBlocks ?? []
    const plannedMs = plannedBlocks.reduce((sum, b) => sum + Math.max(0, b.endAt - b.startAt), 0)
    const plannedStartAt =
      plannedBlocks.length > 0 ? Math.min(...plannedBlocks.map((b) => b.startAt)) : null
    const plannedEndAt =
      plannedBlocks.length > 0 ? Math.max(...plannedBlocks.map((b) => b.endAt)) : null

    const resolvedByRow = groupRows.map((r) => ({
      row: r,
      resolved: resolveRowStateAsOf(
        r,
        localCompletions(taskKey, r.tool, r.sessionId),
        stoppedAtByEvent,
        endAt,
        isHistoricalBaseline
      )
    }))
    const isManuallyCompleted = resolvedByRow.some((entry) => entry.resolved.isManuallyCompleted)

    // Build per-session breakdown ordered by status priority so tool, status, and jump target
    // always point to the same session.
    const sessionEntries: DashboardSubtaskSession[] = resolvedByRow
      .map(({ row: r, resolved }, index) => ({
        index,
        session: {
          rowId: r.rowId,
          tool: r.tool,
          sessionId: r.sessionId,
          status: resolved.status,
          startedAt: r.startedAt,
          endedAt: resolved.endedAt,
          sessionTitle: r.sessionTitle ?? null,
          bindingSource: r.bindingSource
        } satisfies DashboardSubtaskSession
      }))
      .sort((a, b) => {
        const pa = STATUS_PRIORITY[a.session.status] ?? 0
        const pb = STATUS_PRIORITY[b.session.status] ?? 0
        if (pb !== pa) return pb - pa
        const aLinked = a.session.sessionId ? 1 : 0
        const bLinked = b.session.sessionId ? 1 : 0
        if (bLinked !== aLinked) return bLinked - aLinked
        return a.index - b.index
      })
      .map((entry) => entry.session)

    const primarySession = sessionEntries[0]
    const mergedStatus: SessionStatus = primarySession?.status ?? 'completed'
    const isCancelledSubtask = mergedStatus === 'cancelled'

    let startedAt: number | null = null
    let endedAt: number | null = null
    let completedAtMax: number | null = null
    let aiMs = 0
    let waitMs = 0
    let askMs = 0
    let turnsCount = 0
    let subTokens = 0
    let subCostUsd = 0
    let subTokenEstimated = false

    const isInSelectedTaskGroup = taskGroupFilter === null || taskGroupName === taskGroupFilter
    const subtaskRawIntervals: Array<{ start: number; end: number }> = []
    const seenSubtaskSessions = new Set<string>()

    for (const { row: r, resolved } of resolvedByRow) {
      if (r.startedAt !== null) {
        startedAt = startedAt === null ? r.startedAt : Math.min(startedAt, r.startedAt)
      }
      if (resolved.endedAt !== null) {
        endedAt = endedAt === null ? resolved.endedAt : Math.max(endedAt, resolved.endedAt)
      }
      if (resolved.completedAt !== null) {
        completedAtMax =
          completedAtMax === null
            ? resolved.completedAt
            : Math.max(completedAtMax, resolved.completedAt)
      }
      const rowIntervals = extractActiveIntervalsInWindow(r.turns, startAt, endAt, nowMs, {
        lastActivityAt: r.lastMessageTs ?? resolved.endedAt
      })
      const rowAiMs = rowIntervals.reduce((sum, iv) => sum + (iv.end - iv.start), 0)
      aiMs += rowAiMs
      // Pass resolved status (respecting local completion & endAt cutoff) so completed rows never accrue post-completion wait.
      const waits = computeWaitDurations(r.turns, resolved.status, startAt, endAt, nowMs)
      waitMs += waits.waitMs
      askMs += waits.askMs
      const windowedTurns = r.turns.filter((turn) => {
        const turnEnd = turn.assistantReplyAt ?? turn.userSentAt
        return turn.userSentAt <= endAt && turnEnd >= startAt
      })
      turnsCount += windowedTurns.length

      const sKey = r.tool && r.sessionId ? sessionKey(r.tool, r.sessionId) : null

      if (!isCancelledSubtask) {
        const groupFlow = groupFlowTotals.get(taskGroupName) ?? {
          aiMs: 0,
          spanMs: 0,
          seenSessions: new Set<string>()
        }
        if (!sKey || !groupFlow.seenSessions.has(sKey)) {
          if (sKey) groupFlow.seenSessions.add(sKey)
          groupFlow.aiMs += rowAiMs
          groupFlow.spanMs += rowAiMs + waits.waitMs + waits.askMs
        }
        groupFlowTotals.set(taskGroupName, groupFlow)
      }

      if (isInSelectedTaskGroup && !isCancelledSubtask) {
        subtaskRawIntervals.push(...rowIntervals)
        if (sKey) {
          if (rowIntervals.length > 0) {
            const list = sessionActiveIntervals.get(sKey) ?? []
            list.push(...rowIntervals)
            sessionActiveIntervals.set(sKey, list)
          }
          const tasksForSession = sessionSubtaskKeys.get(sKey) ?? new Set<string>()
          tasksForSession.add(taskKey)
          sessionSubtaskKeys.set(sKey, tasksForSession)
          if (!seenFlowSessions.has(sKey)) {
            seenFlowSessions.add(sKey)
            flowAiMs += rowAiMs
            flowWaitMs += waits.waitMs
            flowAskMs += waits.askMs
            allHumanGapsMs.push(...waits.humanGapsMs)
            for (let bi = 0; bi < trendBuckets.length; bi += 1) {
              const b = trendBuckets[bi]
              trendBucketAiMs[bi] += computeActiveMsInWindow(r.turns, b.start, b.end, nowMs, {
                lastActivityAt: r.lastMessageTs ?? resolved.endedAt
              })
            }
          }
        } else {
          flowAiMs += rowAiMs
          flowWaitMs += waits.waitMs
          flowAskMs += waits.askMs
          allHumanGapsMs.push(...waits.humanGapsMs)
          for (let bi = 0; bi < trendBuckets.length; bi += 1) {
            const b = trendBuckets[bi]
            trendBucketAiMs[bi] += computeActiveMsInWindow(r.turns, b.start, b.end, nowMs, {
              lastActivityAt: r.lastMessageTs ?? resolved.endedAt
            })
          }
        }
      }

      if (r.tool && r.sessionId && sKey) {
        const usage = sessionTokenMap.get(sKey)
        if (usage) {
          if (!seenSubtaskSessions.has(sKey)) {
            seenSubtaskSessions.add(sKey)
            subTokens += usage.totalTokens
            subCostUsd += usage.estimatedCostUsd
            if (usage.isEstimated) subTokenEstimated = true
          }
          if (!isCancelledSubtask) {
            const groupSessions = groupSessionKeys.get(taskGroupName) ?? new Set<string>()
            groupSessions.add(sKey)
            groupSessionKeys.set(taskGroupName, groupSessions)
          }

          if (isInSelectedTaskGroup && !countedTokenSessions.has(sKey)) {
            countedTokenSessions.add(sKey)
            totalInputTokens += usage.inputTokens
            totalOutputTokens += usage.outputTokens
            totalCachedTokens += usage.cachedTokens
            totalTokens += usage.totalTokens
            totalCostUsd += usage.estimatedCostUsd
            const { cacheSavedUsd: saved } = calculateTokenCostUsd(
              r.tool,
              usage.inputTokens,
              usage.outputTokens,
              usage.cachedTokens
            )
            cacheSavedUsd += saved
            if (usage.isEstimated) hasEstimatedTokens += 1

            const modelUsages = sessionTokenByModelMap.get(sKey) ?? (usage.totalTokens > 0 ? [usage] : [])
            for (const mu of modelUsages) {
              if (mu.totalTokens <= 0 && mu.estimatedCostUsd <= 0) continue
              const modelName = mu.model ?? ''
              const tmKey = `${r.tool}::${modelName}`
              const { cacheSavedUsd: modelSaved } = calculateTokenCostUsd(
                r.tool,
                mu.inputTokens,
                mu.outputTokens,
                mu.cachedTokens
              )
              const existing = toolModelAcc.get(tmKey)
              if (existing) {
                existing.sessionKeys.add(sKey)
                existing.inputTokens += mu.inputTokens
                existing.outputTokens += mu.outputTokens
                existing.cachedTokens += mu.cachedTokens
                existing.totalTokens += mu.totalTokens
                existing.estimatedCostUsd += mu.estimatedCostUsd
                existing.cacheSavedUsd += modelSaved
                if (mu.isEstimated) existing.isEstimated = true
              } else {
                toolModelAcc.set(tmKey, {
                  tool: r.tool,
                  model: modelName,
                  sessionKeys: new Set([sKey]),
                  inputTokens: mu.inputTokens,
                  outputTokens: mu.outputTokens,
                  cachedTokens: mu.cachedTokens,
                  totalTokens: mu.totalTokens,
                  estimatedCostUsd: mu.estimatedCostUsd,
                  cacheSavedUsd: modelSaved,
                  isEstimated: mu.isEstimated
                })
              }
            }
          }
        }

        if (isInSelectedTaskGroup && !seenAgentSessions.has(sKey)) {
          seenAgentSessions.add(sKey)
          const acc = agentAcc.get(r.tool)
          if (acc) {
            acc.sessions += 1
            const effStatus = resolved.status
            if (effStatus === 'completed') {
              acc.completed += 1
              acc.closedTurnsList.push(r.turns.length)
            }
            if (effStatus !== 'answering') {
              acc.closedOrNonAnswering += 1
            }
            if (effStatus === 'error') acc.errors += 1
            for (const turn of windowedTurns) {
              if (turn.assistantReplyAt !== null && turn.assistantReplyAt <= endAt) {
                acc.totalRepliedTurns += 1
                acc.turnDurationsMs.push(Math.max(0, turn.assistantReplyAt - turn.userSentAt))
                if (turn.isQuestioningBack) acc.questioningTurns += 1
              }
            }
            if (usage) {
              acc.tokens += usage.totalTokens
              acc.costUsd += usage.estimatedCostUsd
              if (usage.isEstimated) acc.hasEstimated = true
            }
          }
        }
      }
    }

    if (isInSelectedTaskGroup && !isCancelledSubtask && subtaskProjectIds.size > 0) {
      for (const projId of subtaskProjectIds) {
        const name = projectNameById.get(projId)
        if (!name) continue
        const acc = projectAcc.get(projId) ?? {
          id: projId,
          name,
          totalSubtasks: 0,
          doneSubtasks: 0,
          sessionKeys: new Set<string>()
        }
        acc.totalSubtasks += 1
        if (mergedStatus === 'completed') acc.doneSubtasks += 1
        for (const sKey of seenSubtaskSessions) acc.sessionKeys.add(sKey)
        projectAcc.set(projId, acc)
      }
    }

    if (isInSelectedTaskGroup && !isCancelledSubtask && subtaskRawIntervals.length > 0) {
      // Merge intervals within a subtask so one subtask never contributes >1 concurrency.
      const merged = mergeIntervals(subtaskRawIntervals)
      allSubtaskActiveIntervals.push(...merged)
      scopedSubtaskIntervals.push({ taskKey, intervals: merged })
    }

    const completedAt =
      mergedStatus === 'completed'
        ? (completedAtMax ?? endedAt ?? null)
        : null

    let overdueMs = 0
    if (plannedEndAt !== null && !isCancelledSubtask) {
      if (mergedStatus === 'completed' && completedAt !== null) {
        overdueMs = Math.max(0, completedAt - (plannedEndAt + ON_TIME_GRACE_MS))
      } else if (mergedStatus !== 'completed' && nowMs > plannedEndAt + ON_TIME_GRACE_MS) {
        overdueMs = nowMs - (plannedEndAt + ON_TIME_GRACE_MS)
      }
    }

    allSubtasks.push({
      taskKey,
      taskGroupName,
      title: rep.taskTitle,
      priority: rep.priority,
      status: mergedStatus,
      tool: primarySession?.tool ?? rep.tool,
      sessionId: primarySession?.sessionId ?? rep.sessionId,
      rowId: primarySession?.rowId ?? rep.rowId,
      plannedMs,
      plannedStartAt,
      plannedEndAt,
      startedAt,
      endedAt,
      completedAt,
      aiMs,
      waitMs,
      askMs,
      turns: turnsCount,
      overdueMs,
      totalTokens: subTokens,
      estimatedCostUsd: Number(subCostUsd.toFixed(4)),
      tokenEstimated: subTokenEstimated,
      isManuallyCompleted,
      sessions: sessionEntries
    })

    // Trend bucket assignment (only for scoped taskGroup and non-cancelled subtasks)
    if (isInSelectedTaskGroup && !isCancelledSubtask) {
      const createdAnchor = startedAt ?? plannedStartAt
      if (createdAnchor !== null) {
        const bIdx = trendBuckets.findIndex((b) => createdAnchor >= b.start && createdAnchor <= b.end)
        if (bIdx >= 0) trendData[bIdx].added += 1
      }
      if (completedAt !== null) {
        const bIdx = trendBuckets.findIndex((b) => completedAt >= b.start && completedAt <= b.end)
        if (bIdx >= 0) trendData[bIdx].done += 1
      }
    }
  }

  for (let bi = 0; bi < trendBuckets.length; bi += 1) {
    trendData[bi].aiMinutes = Math.round(trendBucketAiMs[bi] / 60_000)
  }

  const { allTaskRows, taskDoneAtByGroup } = buildTaskRows({
    allSubtasks,
    unfinishedGroupsOutsideTool,
    groupSessionKeys,
    groupFlowTotals,
    sessionTokenMap,
    groupProjectIds,
    commitsByProjectId
  })

  const projectRows = buildProjectRows(projectAcc, sessionTokenMap, commitsByProjectId)

  const scopedTasks = taskGroupFilter !== null
    ? allTaskRows.filter((tRow) => tRow.name === taskGroupFilter)
    : allTaskRows
  const scopedSubtasks = taskGroupFilter !== null
    ? allSubtasks.filter((s) => s.taskGroupName === taskGroupFilter)
    : allSubtasks

  // Only attribute deliveries to this period when their completion timestamp falls within [startAt, endAt]
  // (or is null for legacy/synthetic completed rows without timestamps).
  const isDeliveredInWindow = (doneAt: number | null) =>
    doneAt === null || (doneAt >= startAt && doneAt <= endAt)

  // Aggregate Task KPIs
  const doneTasks = scopedTasks.filter(
    (tRow) => tRow.status === 'completed' && isDeliveredInWindow(taskDoneAtByGroup.get(tRow.name) ?? null)
  )
  const inProgTasks = scopedTasks.filter((tRow) => tRow.status === 'in_progress')
  const todoTasks = scopedTasks.filter((tRow) => tRow.status === 'todo')
  const onTimeDoneTasks = doneTasks.filter((tRow) => tRow.onTime)
  const taskCycleValues = doneTasks.map((tRow) => tRow.cycleMs).filter((v) => v > 0)

  // Aggregate Subtask KPIs
  const effectiveScopedSubs = scopedSubtasks.filter((s) => s.status !== 'cancelled')
  const subDone = effectiveScopedSubs.filter(
    (s) => s.status === 'completed' && isDeliveredInWindow(s.completedAt)
  ).length
  const subTodo = effectiveScopedSubs.filter((s) => s.status === 'unlinked').length
  const subInProg = effectiveScopedSubs.filter(
    (s) => s.status !== 'completed' && s.status !== 'unlinked'
  ).length
  // Tasks completed outside [startAt, endAt] that still had active work/tokens inside this window
  // (e.g. viewing yesterday for a task finished today) remain active for avg-tokens-per-task.
  const subCrossPeriodActiveDone = effectiveScopedSubs.filter(
    (s) =>
      s.status === 'completed' &&
      !isDeliveredInWindow(s.completedAt) &&
      (s.aiMs + s.waitMs + s.askMs > 0 || s.totalTokens > 0)
  ).length
  const subTokenActiveCount = subDone + subInProg + subCrossPeriodActiveDone
  const activeSubsForDur = effectiveScopedSubs.filter((s) => s.aiMs + s.waitMs + s.askMs > 0)
  const subTotalDurMs = activeSubsForDur.reduce((sum, s) => sum + s.aiMs + s.waitMs + s.askMs, 0)
  const subAvgDurMs = activeSubsForDur.length > 0 ? subTotalDurMs / activeSubsForDur.length : 0

  // Subtask Concurrency (disjoint per subtask) and Agent Session Concurrency (disjoint per unique session)
  const concurrency = computeIntervalConcurrency(allSubtaskActiveIntervals)
  const mergedSessionIntervals: Array<{ start: number; end: number }> = []
  for (const ivs of sessionActiveIntervals.values()) {
    mergedSessionIntervals.push(...mergeIntervals(ivs))
  }
  const agentConcurrency = computeIntervalConcurrency(mergedSessionIntervals)

  const completedSubs = effectiveScopedSubs.filter(
    (s) => s.status === 'completed' && isDeliveredInWindow(s.completedAt)
  )
  const subOnTimeDone = completedSubs.filter((s) => s.overdueMs === 0).length
  const subOnTimePct =
    completedSubs.length > 0
      ? Number(((subOnTimeDone / completedSubs.length) * 100).toFixed(1))
      : 0
  const lowTurnCompleted = completedSubs.filter((s) => s.turns > 0 && s.turns <= 2 && s.askMs === 0).length
  const lowTurnPassRatePct =
    completedSubs.length > 0 ? Math.round((lowTurnCompleted / completedSubs.length) * 100) : 0

  const agents = buildAgentRows(agentAcc)
  const byToolModel = buildTokenUsageByToolModel(toolModelAcc)

  const seriesInput = {
    startAt,
    endAt,
    nowMs,
    cycleInDays,
    doneTasks,
    taskDoneAtByGroup,
    effectiveScopedSubs,
    scopedSubtaskIntervals,
    sessionSubtaskKeys,
    countedTokenSessions,
    uniqueSessions,
    sessionRuntimeMap,
    sessionTokenMap
  }
  const metricSeries = {
    hourly: buildMetricSeries(seriesInput, 'hourly'),
    daily: buildMetricSeries(seriesInput, 'daily')
  }

  return {
    tasks: allTaskRows,
    subtasks: scopedSubtasks,
    projects: projectRows,
    agents,
    trend: trendData,
    taskDone: doneTasks.length,
    taskInProg: inProgTasks.length,
    taskTodo: todoTasks.length,
    taskOnTimeDone: onTimeDoneTasks.length,
    taskOnTimePct:
      doneTasks.length > 0
        ? Number(((onTimeDoneTasks.length / doneTasks.length) * 100).toFixed(1))
        : 0,
    taskTotalCycleMs: taskCycleValues.reduce((s, v) => s + v, 0),
    taskMedianCycleMs: median(taskCycleValues),
    taskCycleCount: taskCycleValues.length,
    subDone,
    subInProg,
    subTodo,
    subOnTimeDone,
    subOnTimePct,
    subTotalDurMs,
    subActiveCount: activeSubsForDur.length,
    subTokenActiveCount,
    subAvgDurMs,
    subConcurrencyAvg: concurrency.avgConcurrency,
    subConcurrencyPeak: concurrency.peakConcurrency,
    totalInputTokens,
    totalOutputTokens,
    totalCachedTokens,
    totalTokens,
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    cacheSavedUsd: Number(cacheSavedUsd.toFixed(2)),
    hasEstimatedTokens,
    byToolModel,
    metricSeries,
    flowAiMs,
    flowWaitMs,
    flowAskMs,
    p50HumanLatencyMs: Math.round(median(allHumanGapsMs)),
    peakAgentConcurrency: agentConcurrency.peakConcurrency,
    lowTurnPassRatePct
  }
}

export function computeAutomationFunnel(params: {
  automations: CalendarEventAutomation[]
  effectiveEvents: CalendarEventItem[]
  startAt: number
  endAt: number
  taskGroupName?: string | null
  tool?: ToolType | null
}): {
  created: number
  missed: number
  failed: number
  pending: number
  successRatePct: number | null
} {
  const { automations, effectiveEvents, startAt, endAt, taskGroupName, tool } = params
  const eventById = new Map(effectiveEvents.map((e) => [e.eventId, e]))
  let autoCreated = 0
  let autoMissed = 0
  let autoFailed = 0
  let autoPending = 0
  for (const a of automations) {
    const hasTriggeredOutcome =
      a.status === 'created' ||
      a.status === 'missed' ||
      a.status === 'failed' ||
      a.status === 'interrupted'
    if (!a.autoCreateSession && !hasTriggeredOutcome) continue
    const ev = eventById.get(a.eventId)
    const refTs = a.triggeredAt ?? ev?.startAt ?? a.updatedAt
    if (refTs < startAt || refTs > endAt) continue
    const autoGroupName = (a.tagName || a.projectName || ev?.projectName || '').trim()
    if (taskGroupName != null && autoGroupName !== taskGroupName) continue
    if (tool && a.agentTool !== tool) continue
    if (a.status === 'created') autoCreated += 1
    else if (a.status === 'missed') autoMissed += 1
    else if (a.status === 'failed' || a.status === 'interrupted') autoFailed += 1
    else if (
      a.autoCreateSession &&
      a.runState !== 'cancelled' &&
      a.runState !== 'dropped' &&
      a.runState !== 'completed'
    ) {
      autoPending += 1
    }
  }
  const autoTriggered = autoCreated + autoMissed + autoFailed
  const autoSuccessRatePct =
    autoTriggered > 0 ? Math.round((autoCreated / autoTriggered) * 100) : null

  return {
    created: autoCreated,
    missed: autoMissed,
    failed: autoFailed,
    pending: autoPending,
    successRatePct: autoSuccessRatePct
  }
}

export function buildDashboardKpis(params: {
  curr: PeriodMetricsInternal
  prev: PeriodMetricsInternal
  targets: DashboardTargets
}): {
  taskKpis: DashboardKpiItem[]
  subtaskKpis: DashboardKpiItem[]
  tokenKpis: DashboardKpiItem[]
  inputSharePct: number
  outputSharePct: number
  cacheHitPct: number
  avgTokensPerSubtask: number
} {
  const { curr, prev, targets } = params

  // Format 3x3 KPI Cards
  const cycleUnit = targets.cycleInDays ? t('天') : t('小时')
  const cycleDivisor = targets.cycleInDays ? 24 * 3600_000 : 3600_000
  const cycleTargetDisplay = targets.cycleInDays
    ? Number((targets.taskMedianCycleHours / 24).toFixed(1))
    : targets.taskMedianCycleHours
  const currMedianCycle = Number((curr.taskMedianCycleMs / cycleDivisor).toFixed(1))
  const currTotalCycle = Number((curr.taskTotalCycleMs / cycleDivisor).toFixed(1))

  const hasTasks = curr.subtasks.some((sub) => sub.status !== 'cancelled')
  const noDelta = { text: '—', good: null }
  const taskDeliveryDelta = hasTasks ? formatPctDelta(curr.taskDone, prev.taskDone, true) : noDelta
  const subOnTimeDelta = formatPpDelta(curr.subOnTimePct, prev.subOnTimePct, curr.subDone > 0 && prev.subDone > 0)
  const taskCycleDelta = curr.taskCycleCount ? formatPctDelta(curr.taskMedianCycleMs, prev.taskMedianCycleMs, false) : noDelta

  const taskKpis: DashboardKpiItem[] = [
    {
      id: 'task_delivery',
      title: t('① 标签交付'),
      bigVal: hasTasks ? t('{0} 项', curr.taskDone) : '—',
      deltaText: taskDeliveryDelta.text,
      deltaGood: taskDeliveryDelta.good,
      passed: hasTasks ? curr.taskDone >= targets.taskDelivery : null,
      sub: t('目标 ≥{0} · 期内交付 {1} · 进行中 {2} · 待开发 {3}', targets.taskDelivery, curr.taskDone, curr.taskInProg, curr.taskTodo)
    },
    {
      id: 'task_ontime',
      title: t('② 任务按时率'),
      bigVal: curr.subDone > 0 ? `${curr.subOnTimePct.toFixed(1)}%` : '—',
      deltaText: subOnTimeDelta.text,
      deltaGood: subOnTimeDelta.good,
      passed: curr.subDone > 0 ? curr.subOnTimePct >= targets.taskOnTimePct : null,
      sub: t('目标 ≥{0}% · 按期交付 {1}/{2} 项', targets.taskOnTimePct, curr.subOnTimeDone, curr.subDone)
    },
    {
      id: 'task_cycle',
      title: t('③ 交付周期中位数'),
      bigVal: curr.taskCycleCount > 0 ? `${currMedianCycle.toFixed(1)} ${cycleUnit}` : '—',
      deltaText: taskCycleDelta.text,
      deltaGood: taskCycleDelta.good,
      passed: curr.taskCycleCount > 0 ? currMedianCycle <= cycleTargetDisplay : null,
      sub: t('目标 ≤{0}{1} · 总周期 {2}{3} · {4}项 · 中位 {5}{6}', cycleTargetDisplay, cycleUnit, currTotalCycle, cycleUnit, curr.taskCycleCount, currMedianCycle, cycleUnit)
    }
  ]

  const currSubAvgMin = Math.round(curr.subAvgDurMs / 60_000)
  const subDeliveryDelta = hasTasks ? formatPctDelta(curr.subDone, prev.subDone, true) : noDelta
  const subDurDelta = curr.subActiveCount ? formatPctDelta(curr.subAvgDurMs, prev.subAvgDurMs, false) : noDelta
  const subConcDelta = curr.subConcurrencyAvg ? formatPctDelta(curr.subConcurrencyAvg, prev.subConcurrencyAvg, true) : noDelta

  const subtaskKpis: DashboardKpiItem[] = [
    {
      id: 'subtask_delivery',
      title: t('④ 任务交付'),
      bigVal: hasTasks ? t('{0} 项', curr.subDone) : '—',
      deltaText: subDeliveryDelta.text,
      deltaGood: subDeliveryDelta.good,
      passed: hasTasks ? curr.subDone >= targets.subtaskDelivery : null,
      sub: t('目标 ≥{0} · 期内交付 {1} · 进行中 {2} · 待开发 {3}', targets.subtaskDelivery, curr.subDone, curr.subInProg, curr.subTodo)
    },
    {
      id: 'subtask_avg_duration',
      title: t('⑤ 任务平均耗时'),
      bigVal: curr.subActiveCount > 0 ? t('{0} 分钟', currSubAvgMin) : '—',
      deltaText: subDurDelta.text,
      deltaGood: subDurDelta.good,
      passed: curr.subActiveCount > 0 ? currSubAvgMin <= targets.subtaskAvgMin : null,
      sub: t('目标 ≤{0}m · 总耗时 {1}h ÷ {2} 项任务', targets.subtaskAvgMin, (curr.subTotalDurMs / 3600_000).toFixed(1), curr.subActiveCount)
    },
    {
      id: 'subtask_concurrency',
      title: t('⑥ 任务并行度'),
      bigVal: curr.subConcurrencyAvg > 0 ? `${curr.subConcurrencyAvg.toFixed(1)}×` : '—',
      unit: curr.subConcurrencyAvg > 0 ? t('并行') : undefined,
      deltaText: subConcDelta.text,
      deltaGood: subConcDelta.good,
      passed:
        curr.subConcurrencyAvg > 0
          ? curr.subConcurrencyAvg >= targets.subtaskConcurrencyMin &&
            curr.subConcurrencyAvg <= targets.subtaskConcurrencyMax
          : null,
      sub: t('目标 {0}–{1}x · 峰值 {2} 并行 · 进行中 {3} 项', targets.subtaskConcurrencyMin, targets.subtaskConcurrencyMax, curr.subConcurrencyPeak, curr.subInProg)
    }
  ]

  const hasTokens = curr.totalTokens > 0
  const hasCost = hasTokens || curr.totalCostUsd > 0
  const averageTokens = (tokens: number, count: number) =>
    tokens > 0 && count > 0 ? Math.round(tokens / count) : null
  const currAvgTokPerSub = averageTokens(curr.totalTokens, curr.subTokenActiveCount)
  const prevAvgTokPerSub = averageTokens(prev.totalTokens, prev.subTokenActiveCount)
  const formatKpiCost = (usd: number) =>
    usd > 0 && usd < 0.01 ? '<$0.01' : `$${usd.toFixed(2)}`

  const tokenTotalDelta = hasTokens ? formatPctDelta(curr.totalTokens, prev.totalTokens, false) : noDelta
  const costDelta = hasCost ? formatPctDelta(curr.totalCostUsd, prev.totalCostUsd, false) : noDelta
  const avgTokDelta = currAvgTokPerSub !== null && prevAvgTokPerSub !== null
    ? formatPctDelta(currAvgTokPerSub, prevAvgTokPerSub, false) : noDelta

  const inputSharePct =
    curr.totalTokens > 0 ? Math.round((curr.totalInputTokens / curr.totalTokens) * 100) : 0
  const outputSharePct =
    curr.totalTokens > 0 ? Math.round((curr.totalOutputTokens / curr.totalTokens) * 100) : 0
  const cacheHitPct =
    curr.totalInputTokens > 0
      ? Math.round((curr.totalCachedTokens / curr.totalInputTokens) * 100)
      : 0

  const tokenKpis: DashboardKpiItem[] = [
    {
      id: 'total_tokens',
      title: t('⑦ 耗费总 Token 量'),
      bigVal: hasTokens ? formatTokensCompact(curr.totalTokens) : '—',
      unit: hasTokens ? (curr.hasEstimatedTokens > 0 ? t('tokens (含估算)') : 'tokens') : undefined,
      deltaText: tokenTotalDelta.text,
      deltaGood: tokenTotalDelta.good,
      passed: null,
      sub: hasTokens
        ? t(
            '输入 {0} · 输出 {1} · 缓存 {2}',
            formatTokensCompact(curr.totalInputTokens),
            formatTokensCompact(curr.totalOutputTokens),
            formatTokensCompact(curr.totalCachedTokens)
          )
        : t('无用量样本')
    },
    {
      id: 'estimated_cost',
      title: t('⑧ 预估花费'),
      bigVal: hasCost ? formatKpiCost(curr.totalCostUsd) : '—',
      unit: hasCost ? `≈ ¥${Math.round(curr.totalCostUsd * 7.2)}` : undefined,
      deltaText: costDelta.text,
      deltaGood: costDelta.good,
      passed: null,
      sub: hasCost ? t('缓存节省约 ${0}', curr.cacheSavedUsd.toFixed(2)) : t('无用量样本')
    },
    {
      id: 'avg_tokens',
      title: t('⑨ 单任务平均 Token'),
      bigVal: currAvgTokPerSub === null ? '—' : formatTokensCompact(currAvgTokPerSub),
      unit: currAvgTokPerSub === null ? undefined : t('/ 任务'),
      deltaText: avgTokDelta.text,
      deltaGood: avgTokDelta.good,
      passed: null,
      sub: currAvgTokPerSub === null
        ? t('无用量样本')
        : t('{0} 个活跃任务 · 总消耗 {1}', curr.subTokenActiveCount, formatTokensCompact(curr.totalTokens))
    }
  ]

  return {
    taskKpis,
    subtaskKpis,
    tokenKpis,
    inputSharePct,
    outputSharePct,
    cacheHitPct,
    avgTokensPerSubtask: currAvgTokPerSub ?? 0
  }
}
