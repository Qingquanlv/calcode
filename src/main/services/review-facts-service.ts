import {
  evaluateTaskDependencies,
  type DependencyEvaluationContext,
  type DependencyState
} from '../../shared/task-dependencies'
import type {
  CalendarEventAutomation,
  CalendarTask,
  DashboardSnapshot,
  DashboardSubtaskRow,
  ReviewFactsSnapshot,
  ReviewRange,
  SessionStatus,
  ToolType
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import { formatReviewAnchorDayKey } from '../db/review-report-repository'
import type { AnalyticsService } from './analytics-service'
import { computeReviewWindow } from './llm-service'

export const HIGH_TURN_REWORK_THRESHOLD = 8
export const HIGH_WAIT_THRESHOLD_MS = 30 * 60_000

export interface ReviewTaskFact {
  taskKey: string
  title: string
  projectName: string
  tagName: string
  status: SessionStatus
  tool: ToolType | null
  plannedMs: number
  aiMs: number
  waitMs: number
  askMs: number
  turns: number
  overdueMs: number
  totalTokens: number
  estimatedCostUsd: number
  retryCount: number
  ciFixCount: number
  dependencyState: DependencyState
  dependencyReason: string | null
  lastError: string | null
}

export interface ReviewFactsBundle {
  range: ReviewRange
  dayKey: string
  startAt: number
  endAt: number
  facts: ReviewFactsSnapshot
  snapshot: DashboardSnapshot
  taskFacts: ReviewTaskFact[]
  unstartedOrBlocked: ReviewTaskFact[]
  bottlenecks: ReviewTaskFact[]
  cancelledTaskKeys: ReadonlySet<string>
  cancelledEventIds: ReadonlySet<string>
}

export interface DashboardBottleneckItem {
  taskKey: string
  title: string
  tagName: string
  status: SessionStatus
  turns: number
  overdueMs: number
  waitMs: number
  askMs: number
  reasons: string[]
}

export interface DashboardBottleneckSummary {
  cancelledExcluded: number
  blockerCount: number
  reviewPendingCount: number
  overdueOpenCount: number
  highTurnReworkCount: number
  unlinkedCount: number
  items: DashboardBottleneckItem[]
}

function bottleneckScore(item: {
  status: SessionStatus
  overdueMs: number
  turns: number
  waitMs: number
  retryCount?: number
  ciFixCount?: number
  dependencyState?: DependencyState
}): number {
  let score = 0
  if (item.status === 'error') score += 1000
  else if (item.status === 'questioning') score += 900
  if (item.dependencyState === 'blocked') score += 800
  if (item.status !== 'completed' && item.overdueMs > 0) {
    score += 500 + Math.min(200, Math.floor(item.overdueMs / 60_000))
  }
  if (item.turns >= HIGH_TURN_REWORK_THRESHOLD) score += 300 + item.turns * 5
  if ((item.retryCount ?? 0) > 0 || (item.ciFixCount ?? 0) > 0) {
    score += 250 + ((item.retryCount ?? 0) + (item.ciFixCount ?? 0)) * 20
  }
  if (item.waitMs >= HIGH_WAIT_THRESHOLD_MS) {
    score += 100 + Math.min(100, Math.floor(item.waitMs / 60_000))
  }
  return score
}

function isBottleneckSubtask(item: {
  status: SessionStatus
  overdueMs: number
  turns: number
  waitMs: number
  retryCount?: number
  ciFixCount?: number
  dependencyState?: DependencyState
}): boolean {
  if (item.status === 'cancelled') return false
  return (
    item.status === 'error' ||
    item.status === 'questioning' ||
    item.dependencyState === 'blocked' ||
    (item.status !== 'completed' && item.overdueMs > 0) ||
    item.turns >= HIGH_TURN_REWORK_THRESHOLD ||
    item.waitMs >= HIGH_WAIT_THRESHOLD_MS ||
    (item.retryCount ?? 0) > 0 ||
    (item.ciFixCount ?? 0) > 0
  )
}

function buildBottleneckReasons(sub: DashboardSubtaskRow): string[] {
  const reasons: string[] = []
  if (sub.status === 'error') reasons.push('error')
  if (sub.status === 'questioning') reasons.push('questioning')
  if (sub.status !== 'completed' && sub.overdueMs > 0) reasons.push('overdue')
  if (sub.turns >= HIGH_TURN_REWORK_THRESHOLD) reasons.push(`high_turns:${sub.turns}`)
  if (sub.waitMs >= HIGH_WAIT_THRESHOLD_MS) reasons.push(`high_wait_min:${Math.round(sub.waitMs / 60_000)}`)
  return reasons
}

/**
 * Pure summary of bottlenecks from a DashboardSnapshot, shared by Main Chat's
 * `get_dashboard_metrics` tool so Dashboard and `/复盘` report identical numbers.
 */
export function summarizeDashboardBottlenecks(
  snapshot: DashboardSnapshot,
  limit = 10
): DashboardBottleneckSummary {
  let cancelledExcluded = 0
  let blockerCount = 0
  let reviewPendingCount = 0
  let overdueOpenCount = 0
  let highTurnReworkCount = 0
  let unlinkedCount = 0
  const candidates: Array<{ score: number; item: DashboardBottleneckItem }> = []

  for (const sub of snapshot.subtasks) {
    if (sub.status === 'cancelled') {
      cancelledExcluded += 1
      continue
    }
    if (sub.status === 'questioning' || sub.status === 'error') blockerCount += 1
    if (sub.status === 'answered') reviewPendingCount += 1
    if (sub.status === 'unlinked') unlinkedCount += 1
    if (sub.status !== 'completed' && sub.overdueMs > 0) overdueOpenCount += 1
    if (sub.turns >= HIGH_TURN_REWORK_THRESHOLD) highTurnReworkCount += 1

    if (isBottleneckSubtask(sub)) {
      candidates.push({
        score: bottleneckScore(sub),
        item: {
          taskKey: sub.taskKey,
          title: sub.title,
          tagName: sub.taskGroupName,
          status: sub.status,
          turns: sub.turns,
          overdueMs: sub.overdueMs,
          waitMs: sub.waitMs,
          askMs: sub.askMs,
          reasons: buildBottleneckReasons(sub)
        }
      })
    }
  }

  candidates.sort((a, b) => b.score - a.score)
  return {
    cancelledExcluded,
    blockerCount,
    reviewPendingCount,
    overdueOpenCount,
    highTurnReworkCount,
    unlinkedCount,
    items: candidates.slice(0, limit).map((c) => c.item)
  }
}

export async function buildReviewFactsBundle(input: {
  range: ReviewRange
  now: number
  analyticsService: Pick<AnalyticsService, 'getDashboardSnapshot'>
  cache: AppCacheDb
}): Promise<ReviewFactsBundle> {
  const { startAt, endAt } = computeReviewWindow(input.range, input.now)
  const dayKey = formatReviewAnchorDayKey(input.range, startAt, endAt)

  const snapshot = await input.analyticsService.getDashboardSnapshot({
    range: 'custom',
    customStartAt: startAt,
    customEndAt: endAt,
    now: input.now
  })

  const tasksByKey = new Map<string, CalendarTask>()
  for (const task of input.cache.listAllTasks()) {
    tasksByKey.set(task.taskKey, task)
  }

  const automations = input.cache.listCalendarAutomations()
  const automationsByEventId = new Map<string, CalendarEventAutomation>()
  const cancelledEventIds = new Set<string>()
  for (const auto of automations) {
    automationsByEventId.set(auto.eventId, auto)
    if (auto.runState === 'cancelled' || auto.runState === 'dropped') {
      cancelledEventIds.add(auto.eventId)
    }
  }

  const eventsById = new Map(
    input.cache.getEffectiveCalendarEvents().map((ev) => [ev.eventId, ev] as const)
  )
  const completedManualEventIds = input.cache.listCompletedManualEventIds()
  const depCtx: DependencyEvaluationContext = {
    automationsByEventId,
    eventsById,
    completedManualEventIds
  }

  const cancelledTaskKeys = new Set<string>()
  for (const task of tasksByKey.values()) {
    if (
      task.plannedBlocks.length > 0 &&
      task.plannedBlocks.every((block) => cancelledEventIds.has(block.eventId))
    ) {
      cancelledTaskKeys.add(task.taskKey)
    }
  }

  let cancelledExcluded = 0
  let completedCount = 0
  let reviewPendingCount = 0
  let blockerCount = 0
  let answeringCount = 0
  let unstartedCount = 0
  let dependencyBlockedCount = 0
  let highTurnReworkCount = 0
  let overdueOpenCount = 0
  let plannedMs = 0

  const taskFacts: ReviewTaskFact[] = []

  for (const sub of snapshot.subtasks) {
    if (sub.status === 'cancelled' || cancelledTaskKeys.has(sub.taskKey)) {
      cancelledExcluded += 1
      cancelledTaskKeys.add(sub.taskKey)
      continue
    }

    const calTask = tasksByKey.get(sub.taskKey)
    const blockAutomations: CalendarEventAutomation[] = []
    if (calTask) {
      for (const block of calTask.plannedBlocks) {
        const auto = automationsByEventId.get(block.eventId)
        if (auto) blockAutomations.push(auto)
      }
    }

    let retryCount = 0
    let ciFixCount = 0
    let lastError: string | null = null
    let projectName = calTask?.projectName?.trim() || ''
    let tagName = sub.taskGroupName?.trim() || ''
    let dependencyState: DependencyState = 'ready'
    let dependencyReason: string | null = null

    for (const auto of blockAutomations) {
      retryCount = Math.max(retryCount, auto.retryCount ?? 0)
      ciFixCount = Math.max(ciFixCount, auto.ciFixCount ?? 0)
      if (!lastError && auto.lastError?.trim()) lastError = auto.lastError.trim()
      if (!projectName && auto.projectName?.trim()) projectName = auto.projectName.trim()
      if (!tagName && auto.tagName?.trim()) tagName = auto.tagName.trim()

      if (sub.status !== 'completed' && auto.dependsOnEventIds && auto.dependsOnEventIds.length > 0) {
        const evalResult = evaluateTaskDependencies(auto.eventId, auto.dependsOnEventIds, depCtx)
        if (
          evalResult.state === 'blocked' ||
          (evalResult.state === 'waiting' && dependencyState === 'ready')
        ) {
          dependencyState = evalResult.state
          dependencyReason = evalResult.reason
        }
      }
    }

    if (sub.status === 'completed') completedCount += 1
    else if (sub.status === 'answered') reviewPendingCount += 1
    else if (sub.status === 'questioning' || sub.status === 'error') blockerCount += 1
    else if (sub.status === 'answering') answeringCount += 1
    else if (sub.status === 'unlinked') unstartedCount += 1

    if (dependencyState !== 'ready') dependencyBlockedCount += 1
    if (sub.turns >= HIGH_TURN_REWORK_THRESHOLD) highTurnReworkCount += 1
    if (sub.status !== 'completed' && sub.overdueMs > 0) overdueOpenCount += 1
    plannedMs += sub.plannedMs

    taskFacts.push({
      taskKey: sub.taskKey,
      title: sub.title,
      projectName,
      tagName,
      status: sub.status,
      tool: sub.tool,
      plannedMs: sub.plannedMs,
      aiMs: sub.aiMs,
      waitMs: sub.waitMs,
      askMs: sub.askMs,
      turns: sub.turns,
      overdueMs: sub.overdueMs,
      totalTokens: sub.totalTokens,
      estimatedCostUsd: sub.estimatedCostUsd,
      retryCount,
      ciFixCount,
      dependencyState,
      dependencyReason,
      lastError
    })
  }

  const flowTotalMs = snapshot.flow.aiMs + snapshot.flow.waitMs + snapshot.flow.askMs
  const facts: ReviewFactsSnapshot = {
    totalTasks: taskFacts.length,
    completedCount,
    reviewPendingCount,
    blockerCount,
    answeringCount,
    unstartedCount,
    dependencyBlockedCount,
    cancelledExcluded,
    highTurnReworkCount,
    overdueOpenCount,
    plannedMs,
    aiMs: snapshot.flow.aiMs,
    waitMs: snapshot.flow.waitMs,
    askMs: snapshot.flow.askMs,
    flowEfficiencyPct: flowTotalMs > 0 ? snapshot.flow.flowEfficiencyPct : null,
    peakAgentConcurrency: snapshot.flow.peakAgentConcurrency,
    totalTokens: snapshot.tokenBreakdown.totalTokens,
    estimatedCostUsd: Number(snapshot.summary.totalCostUsd.toFixed(4))
  }

  const unstartedOrBlocked = taskFacts.filter(
    (item) => item.status === 'unlinked' || item.dependencyState !== 'ready'
  )

  const bottlenecks = taskFacts
    .filter((item) => isBottleneckSubtask(item))
    .sort((a, b) => bottleneckScore(b) - bottleneckScore(a))

  return {
    range: input.range,
    dayKey,
    startAt,
    endAt,
    facts,
    snapshot,
    taskFacts,
    unstartedOrBlocked,
    bottlenecks,
    cancelledTaskKeys,
    cancelledEventIds
  }
}
