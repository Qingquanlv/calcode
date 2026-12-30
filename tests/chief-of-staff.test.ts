import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { t } from '../src/shared/i18n'
import { AppCacheDb } from '../src/main/db/app-cache'
import { briefingFlowEfficiency, ChiefOfStaffService } from '../src/main/services/chief-of-staff-service'
import type { GanttRow, TriageQueueItem } from '../src/shared/types'

const T_1000_IN_FOCUS = Date.UTC(2026, 11, 28, 2, 0) // 10:00 +08:00
const T_1040 = Date.UTC(2026, 11, 28, 2, 40) // 10:40 +08:00
const T_1105_FREE = Date.UTC(2026, 11, 28, 3, 5) // 11:05 +08:00

function makeTriageItem(overrides: Partial<TriageQueueItem> = {}): TriageQueueItem {
  return {
    itemId: 'codex:s-1',
    rowId: 'row-1',
    taskKey: 'ev-block',
    eventId: 'ev-block',
    tool: 'codex',
    sessionId: 's-1',
    taskTitle: '确认品牌名的替换范围',
    projectName: 'CalCode',
    priority: 'P0',
    category: 'questioning',
    status: 'questioning',
    score: 10_220,
    waitingSinceAt: T_1040 - 35 * 60_000,
    lastMessageTs: T_1040 - 35 * 60_000,
    canDirectReply: true,
    ...overrides
  } as TriageQueueItem
}

describe('Task 6: ChiefOfStaffService deterministic briefings & interruption guard', () => {
  let db: AppCacheDb
  let cos: ChiefOfStaffService

  beforeEach(() => {
    db = new AppCacheDb(':memory:')
    // Focus block 09:00-11:00 (+08:00) -> 01:00-03:00 UTC
    db.createLocalCalendarEvent({
      title: '专注工作',
      startAt: Date.UTC(2026, 11, 28, 1, 0),
      endAt: Date.UTC(2026, 11, 28, 3, 0)
    })
    // Review window 11:00-12:00 (+08:00) -> 03:00-04:00 UTC
    db.createLocalCalendarEvent({
      title: '集中验收',
      startAt: Date.UTC(2026, 11, 28, 3, 0),
      endAt: Date.UTC(2026, 11, 28, 4, 0),
      reviewScope: 'all'
    })
    cos = new ChiefOfStaffService({
      cache: db,
      listTriageItems: () => [
        makeTriageItem(),
        makeTriageItem({
          itemId: 'claude-code:s-2',
          rowId: 'row-2',
          taskKey: 'ev-review',
          eventId: 'ev-review',
          tool: 'claude-code',
          sessionId: 's-2',
          taskTitle: '验收跨天记忆压缩',
          priority: 'P1',
          category: 'ready_review',
          status: 'answered',
          score: 5_060
        })
      ],
      getFlowEfficiencyPct: () => 74
    })
  })

  afterEach(() => db.close())

  it('computes daily and rolling seven-day flow from unique session timelines', () => {
    const now = new Date(2026, 11, 29, 12).getTime()
    const row = (sessionId: string, start: number, status: 'questioning' | 'completed') => ({
      rowId: sessionId, sessionId, tool: 'codex', status, turns: [{
        userSentAt: start, assistantReplyAt: start + 8 * 60_000, blueEndAt: start + 8 * 60_000, isQuestioningBack: true
      }]
    }) as GanttRow
    const today = row('today', now - 10 * 60_000, 'questioning')
    const prior = row('prior', now - 24 * 3600_000, 'completed')
    const rows = [today, { ...today, rowId: 'same-session' }, prior]
    expect(briefingFlowEfficiency([], now, 'morning')).toBeNull()
    expect(briefingFlowEfficiency(rows, now, 'morning')).toBe(80)
    expect(briefingFlowEfficiency(rows, now, 'weekly')).toBe(89)
  })

  it('builds a deterministic morning brief without LLM credentials prioritizing unblock items', async () => {
    const brief = await cos.buildDeterministicBriefing({ kind: 'morning', nowMs: T_1040 })
    expect(brief.degradedWithoutLlm).toBe(true)
    expect(brief.topActions.length).toBeGreaterThanOrEqual(1)
    expect(brief.topActions[0].kind).toBe('unblock')
    expect(brief.metrics.waitingCount).toBe(2)
    expect(brief.metrics.flowEfficiencyPct).toBe(74)
  })

  it('counts completed work in evening and weekly briefings using the corresponding local dates', async () => {
    const now = new Date(2026, 11, 29, 18).getTime()
    for (const daysAgo of [0, 1, 9]) {
      const endAt = now - daysAgo * 86400_000
      const ev = db.createLocalCalendarEvent({ title: 'Done', startAt: endAt - 60_000, endAt })
      db.upsertCalendarAutomation(ev.eventId, {
        agentTool: null, projectId: null, autoCreateSession: false, createWorktree: false
      })
      db.updateCalendarAutomationRuntime(ev.eventId, { runState: 'completed', closedAt: endAt })
    }
    const evening = await cos.buildDeterministicBriefing({ kind: 'evening', nowMs: now })
    const weekly = await cos.buildDeterministicBriefing({ kind: 'weekly', nowMs: now })
    expect(evening.headline).toEqual(t('今日已完成 {0} 项，当前待处理 {1} 项', 1, 2))
    expect(weekly.headline).toEqual(t('近 7 天已完成 {0} 项，当前待处理 {1} 项', 2, 2))
  })

  it('delivers only one nudge if two foreground updates overlap', async () => {
    const notify = () => cos.evaluateProactiveTick({ nowMs: T_1105_FREE, proactivity: 'balanced' })
    const actions = await Promise.all([notify(), notify()])
    expect(actions.filter(result => result.action === 'DELIVER')).toHaveLength(1)
    expect(actions.filter(result => result.suppressedReason === 'cooldown')).toHaveLength(1)
  })

  it('suppresses in-flight nudges during focus blocks in balanced mode, respects silent mode, and enforces 45-min cooldown', async () => {
    const silent = await cos.evaluateProactiveTick({ nowMs: T_1105_FREE, proactivity: 'silent' })
    expect(silent).toMatchObject({ action: 'NO_ACTION', suppressedReason: 'silent_mode' })

    const inFocus = await cos.evaluateProactiveTick({ nowMs: T_1000_IN_FOCUS, proactivity: 'balanced' })
    expect(inFocus).toMatchObject({ action: 'NO_ACTION', suppressedReason: 'focus_block' })

    const first = await cos.evaluateProactiveTick({ nowMs: T_1105_FREE, proactivity: 'balanced' })
    expect(first.action).toBe('DELIVER')
    expect(first.briefing?.topActions.length).toBeGreaterThan(0)

    const second = await cos.evaluateProactiveTick({
      nowMs: T_1105_FREE + 10 * 60_000,
      proactivity: 'balanced'
    })
    expect(second).toMatchObject({ action: 'NO_ACTION', suppressedReason: 'cooldown' })

    // After 46 min cooldown expires, next tick can deliver again
    const third = await cos.evaluateProactiveTick({
      nowMs: T_1105_FREE + 46 * 60_000,
      proactivity: 'balanced'
    })
    expect(third.action).toBe('DELIVER')
  })

  it('surfaces pending daily budget holds in briefing waitingCount and topActions', async () => {
    const tag = db.upsertTag({ name: '示例项目迁移', projectId: null, handoffMode: 'managed' })
    const budgetedCos = new ChiefOfStaffService({
      cache: db,
      listTriageItems: () => [],
      listDailyBudgetReviews: () => [
        {
          tagId: tag.id,
          key: 'budget-key-1',
          titles: ['步骤 1', '步骤 2'],
          reason: '今日总预算已达上限（$20.00 / $15.00），新任务派发已暂停'
        }
      ]
    })
    const brief = await budgetedCos.buildDeterministicBriefing({ kind: 'morning', nowMs: T_1040 })
    expect(brief.metrics.waitingCount).toBe(1)
    expect(brief.topActions[0]).toMatchObject({
      kind: 'unblock',
      title: '示例项目迁移',
      targetKey: `budget:${tag.id}`
    })
    expect(brief.topActions[0].reason).toContain('今日总预算已达上限')
  })
})
