import { randomUUID } from 'node:crypto'
import { t } from '../../shared/i18n'
import { computeActiveMsInWindow } from '../../shared/active-time'
import { sessionKey } from '../../shared/agents'
import { localMidnight } from '../../shared/day-range'
import { computeWaitDurations } from './analytics/time-math'
import type {
  ChiefOfStaffProactivity,
  DeterministicBriefing,
  DeterministicBriefingAction,
  GanttRow,
  TaskChatState,
  TriageQueueItem
} from '../../shared/types'
import { buildReviewAgenda, type DailyBudgetReview, type ReviewEntry } from '../../shared/workbench'
import type { AppCacheDb } from '../db/app-cache'
import { computeLogicalDayBucket } from './memory-store'
import { workChatStates, workSnapshot } from './workbench'

const BALANCED_COOLDOWN_MS = 45 * 60_000
const PROACTIVE_COOLDOWN_MS = 15 * 60_000

type BriefingRequest = { kind: DeterministicBriefing['kind']; nowMs: number }

export interface ChiefOfStaffServiceDeps {
  cache: AppCacheDb
  listTriageItems: () => TriageQueueItem[]
  listDailyBudgetReviews?: () => DailyBudgetReview[]
  getChatStates?: () => Record<string, TaskChatState>
  getFlowEfficiencyPct?: (nowMs: number, kind: DeterministicBriefing['kind']) => number | null
}

/** Use the board cache and analytics time rules. Opening a briefing must not scan repositories. */
export function briefingFlowEfficiency(
  rows: readonly GanttRow[], nowMs: number, kind: DeterministicBriefing['kind']
): number | null {
  const start = localMidnight(nowMs, kind === 'weekly' ? -6 : 0)
  const seen = new Set<string>()
  let active = 0
  let waiting = 0
  for (const row of rows) {
    if (!row.turns.length) continue
    if (row.tool && row.sessionId) {
      const key = sessionKey(row.tool, row.sessionId)
      if (seen.has(key)) continue
      seen.add(key)
    }
    active += computeActiveMsInWindow(row.turns, start, nowMs, nowMs, {
      lastActivityAt: row.lastMessageTs ?? row.endedAt
    })
    const waits = computeWaitDurations(row.turns, row.status, start, nowMs, nowMs)
    waiting += waits.waitMs + waits.askMs
  }
  return active + waiting ? Math.round(100 * active / (active + waiting)) : null
}

function actionReason(entry: ReviewEntry): string {
  if (entry.chat?.reason === 'plan') return t('拆解草案待确认后落盘')
  if (entry.chat?.reason === 'error') return t('主会话出错，请查看详情')
  switch (entry.item?.category) {
    case 'error': return t('子会话出错，请查看详情')
    case 'missed': return t('已错过启动时间，请重新排期')
    case 'interrupted': return t('子会话已中断，请确认是否继续')
    case 'waiting_human': return t('待人工介入')
    case 'ready_review':
    case 'answered':
      return entry.impact > 0
        ? t('拍板后立即解锁 {0} 项下游任务', entry.impact)
        : t('子会话已完成，待验收收口')
    default: return t('子会话等待人工答复')
  }
}

export class ChiefOfStaffService {
  constructor(private readonly deps: ChiefOfStaffServiceDeps) {}

  private isInPersonalFocusBlock(nowMs: number): boolean {
    const events = this.deps.cache.getEffectiveCalendarEvents()
    const automationIds = new Set(this.deps.cache.listCalendarAutomations().map((a) => a.eventId))
    return events.some(
      (ev) =>
        !ev.allDay &&
        !ev.reviewScope &&
        !automationIds.has(ev.eventId) &&
        ev.startAt <= nowMs &&
        nowMs < ev.endAt
    )
  }

  async buildDeterministicBriefing(input: BriefingRequest): Promise<DeterministicBriefing> {
    return this.composeBriefing(input)
  }

  private composeBriefing(input: BriefingRequest): DeterministicBriefing {
    const { cache } = this.deps
    const items = this.deps.listTriageItems()
    const snap = workSnapshot(cache)
    const chats = this.deps.getChatStates?.() ?? workChatStates(cache, snap.tags)
    const agenda = buildReviewAgenda(snap, items, input.nowMs, chats)
    const activeWindow = agenda.windows[0]
    const automations = cache.listCalendarAutomations()
    const activeConcurrency = automations.filter(a =>
      !a.closedAt && (a.runState === 'running' || a.status === 'running')).length
    const pendingMemories = cache.countPendingMemoryReviews()
    const budgetReviews = this.deps.listDailyBudgetReviews?.() ?? []
    const tagById = new Map(snap.tags.map((tag) => [tag.id, tag]))

    const topActions: DeterministicBriefingAction[] = []
    for (const review of budgetReviews) {
      if (topActions.length >= 3) break
      const rank = (topActions.length + 1) as 1 | 2 | 3
      const tag = tagById.get(review.tagId)
      topActions.push({
        rank,
        kind: 'unblock',
        title: tag?.name || review.titles[0] || review.tagId,
        reason: review.reason,
        targetKey: `budget:${review.tagId}`
      })
    }
    for (const entry of agenda.attention) {
      if (topActions.length >= 3) break
      const rank = (topActions.length + 1) as 1 | 2 | 3
      const kind: DeterministicBriefingAction['kind'] =
        entry.chat?.reason === 'plan'
          ? 'plan'
          : entry.item?.category === 'questioning' ||
              entry.item?.category === 'waiting_human' ||
              entry.chat?.reason === 'question'
            ? 'unblock'
            : 'review'
      topActions.push({
        rank,
        kind,
        title: entry.title,
        reason: actionReason(entry),
        targetKey: entry.key
      })
    }

    const waiting = agenda.attention.length + budgetReviews.length
    let headline = waiting > 0
      ? t('当前有 {0} 项待处理，优先处理最高杠杆阻塞项', waiting)
      : t('当前无阻塞待决项，可按计划专注推进')
    if (input.kind === 'evening' || input.kind === 'weekly') {
      const start = localMidnight(input.nowMs, input.kind === 'weekly' ? -6 : 0)
      const completed = automations.filter(task =>
        task.runState === 'completed' && task.closedAt != null && task.closedAt >= start && task.closedAt <= input.nowMs
      ).length
      headline = input.kind === 'weekly'
        ? t('近 7 天已完成 {0} 项，当前待处理 {1} 项', completed, waiting)
        : t('今日已完成 {0} 项，当前待处理 {1} 项', completed, waiting)
    }

    return {
      kind: input.kind,
      dayBucket: computeLogicalDayBucket(input.nowMs),
      generatedAt: input.nowMs,
      headline,
      metrics: {
        waitingCount: waiting,
        windowUsedMin: activeWindow?.used ?? 0,
        windowTotalMin: activeWindow?.capacity ?? 0,
        flowEfficiencyPct: this.deps.getFlowEfficiencyPct?.(input.nowMs, input.kind) ?? null,
        activeConcurrency,
        pendingMemories
      },
      topActions,
      degradedWithoutLlm: true
    }
  }

  async evaluateProactiveTick(input: {
    nowMs: number
    proactivity: ChiefOfStaffProactivity
  }): Promise<{
    action: 'NO_ACTION' | 'DELIVER'
    suppressedReason?: 'silent_mode' | 'focus_block' | 'cooldown' | 'no_high_leverage'
    briefing?: DeterministicBriefing
  }> {
    if (input.proactivity !== 'balanced' && input.proactivity !== 'proactive') {
      return { action: 'NO_ACTION', suppressedReason: 'silent_mode' }
    }
    if (input.proactivity === 'balanced' && this.isInPersonalFocusBlock(input.nowMs)) {
      return { action: 'NO_ACTION', suppressedReason: 'focus_block' }
    }

    const cooldownMs =
      input.proactivity === 'proactive' ? PROACTIVE_COOLDOWN_MS : BALANCED_COOLDOWN_MS
    const lastDelivered = this.deps.cache.getLastDeliveredCosRun('nudge')
    if (lastDelivered && input.nowMs - lastDelivered.createdAt < cooldownMs) {
      return { action: 'NO_ACTION', suppressedReason: 'cooldown' }
    }

    // Do not yield between the cooldown check and recording delivery in the main process.
    const briefing = this.composeBriefing({ kind: 'nudge', nowMs: input.nowMs })
    if (briefing.topActions.length === 0) {
      return { action: 'NO_ACTION', suppressedReason: 'no_high_leverage' }
    }

    const fingerprint = briefing.topActions.map((a) => `${a.kind}:${a.targetKey}`).join('|')
    this.deps.cache.recordCosBriefingRun({
      id: `cos-${randomUUID().slice(0, 12)}`,
      kind: 'nudge',
      dayBucket: briefing.dayBucket,
      fingerprint,
      delivered: true,
      summaryMarkdown: briefing.headline,
      createdAt: input.nowMs
    })
    return { action: 'DELIVER', briefing }
  }
}
