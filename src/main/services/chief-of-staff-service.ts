import { randomUUID } from 'node:crypto'
import { t } from '../../shared/i18n'
import type {
  ChiefOfStaffProactivity,
  DeterministicBriefing,
  DeterministicBriefingAction,
  TriageQueueItem
} from '../../shared/types'
import { buildReviewAgenda } from '../../shared/workbench'
import type { AppCacheDb } from '../db/app-cache'
import { computeLogicalDayBucket } from './memory-store'
import { workSnapshot } from './workbench'

const BALANCED_COOLDOWN_MS = 45 * 60_000
const PROACTIVE_COOLDOWN_MS = 15 * 60_000

export interface ChiefOfStaffServiceDeps {
  cache: AppCacheDb
  listTriageItems: () => TriageQueueItem[]
  getFlowEfficiencyPct?: () => number | null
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

  async buildDeterministicBriefing(input: {
    kind: DeterministicBriefing['kind']
    nowMs: number
  }): Promise<DeterministicBriefing> {
    const { cache } = this.deps
    const items = this.deps.listTriageItems()
    const snap = workSnapshot(cache)
    const agenda = buildReviewAgenda(snap, items, input.nowMs)
    const activeWindow = agenda.windows[0]
    const activeConcurrency = cache
      .listCalendarAutomations()
      .filter((a) => !a.closedAt && (a.runState === 'running' || a.status === 'running')).length
    const pendingMemories = cache.countPendingMemoryReviews()

    const topActions: DeterministicBriefingAction[] = []
    for (const entry of agenda.attention.slice(0, 3)) {
      const rank = (topActions.length + 1) as 1 | 2 | 3
      const kind: DeterministicBriefingAction['kind'] =
        entry.chat?.reason === 'plan'
          ? 'plan'
          : entry.item?.category === 'questioning' ||
              entry.item?.category === 'waiting_human' ||
              entry.chat?.reason === 'question'
            ? 'unblock'
            : 'review'
      const reason =
        entry.impact > 0
          ? t('拍板后立即解锁 {0} 项下游任务', entry.impact)
          : kind === 'unblock'
            ? t('子会话等待人工答复')
            : kind === 'plan'
              ? t('拆解草案待确认后落盘')
              : t('子会话已完成，待验收收口')
      topActions.push({
        rank,
        kind,
        title: entry.title,
        reason,
        targetKey: entry.key
      })
    }

    const headline =
      agenda.attention.length > 0
        ? t('当前有 {0} 项待处理，优先处理最高杠杆阻塞项', agenda.attention.length)
        : t('当前无阻塞待决项，可按计划专注推进')

    return {
      kind: input.kind,
      dayBucket: computeLogicalDayBucket(input.nowMs),
      generatedAt: input.nowMs,
      headline,
      metrics: {
        waitingCount: agenda.attention.length,
        windowUsedMin: activeWindow?.used ?? 0,
        windowTotalMin: activeWindow?.capacity ?? 0,
        flowEfficiencyPct: this.deps.getFlowEfficiencyPct?.() ?? null,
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
    if (input.proactivity === 'silent' || input.proactivity === 'briefings_only') {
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

    const briefing = await this.buildDeterministicBriefing({ kind: 'nudge', nowMs: input.nowMs })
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
