import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { ChiefOfStaffService } from '../src/main/services/chief-of-staff-service'
import type { TriageQueueItem } from '../src/shared/types'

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

  it('builds a deterministic morning brief without LLM credentials prioritizing unblock items', async () => {
    const brief = await cos.buildDeterministicBriefing({ kind: 'morning', nowMs: T_1040 })
    expect(brief.degradedWithoutLlm).toBe(true)
    expect(brief.topActions.length).toBeGreaterThanOrEqual(1)
    expect(brief.topActions[0].kind).toBe('unblock')
    expect(brief.metrics.waitingCount).toBe(2)
    expect(brief.metrics.flowEfficiencyPct).toBe(74)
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
})
