import { describe, expect, it } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import type { ReviewFactsSnapshot, ReviewReport } from '../src/shared/types'

function sampleFacts(overrides: Partial<ReviewFactsSnapshot> = {}): ReviewFactsSnapshot {
  return {
    totalTasks: 6,
    completedCount: 3,
    reviewPendingCount: 1,
    blockerCount: 1,
    answeringCount: 0,
    unstartedCount: 1,
    dependencyBlockedCount: 1,
    cancelledExcluded: 1,
    highTurnReworkCount: 1,
    overdueOpenCount: 1,
    plannedMs: 4 * 3600_000,
    aiMs: 90 * 60_000,
    waitMs: 60 * 60_000,
    askMs: 30 * 60_000,
    flowEfficiencyPct: 50,
    peakAgentConcurrency: 2,
    totalTokens: 120_000,
    estimatedCostUsd: 1.45,
    ...overrides
  }
}

function makeReport(overrides: Partial<ReviewReport> = {}): ReviewReport {
  return {
    range: 'today',
    dayKey: '2026-12-24',
    startAt: new Date(2026, 11, 24, 0, 0, 0, 0).getTime(),
    endAt: new Date(2026, 11, 24, 18, 0, 0, 0).getTime(),
    generatedAt: new Date(2026, 11, 24, 18, 0, 0, 0).getTime(),
    markdown: '### 交付核对\n- 完成 3/6 项任务',
    items: [
      {
        sessionId: 'sess-1',
        taskKey: 'task-1',
        projectName: 'demo-app',
        taskTitle: 'Implement review loop',
        tool: 'codex',
        activeMs: 25 * 60_000,
        source: 'cached_summary'
      }
    ],
    facts: sampleFacts(),
    ...overrides
  }
}

describe('review report SQLite persistence', () => {
  it('saves and retrieves a review report with items and diagnostic facts', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const saved = cache.saveReviewReport(makeReport())
      expect(saved.id).toBeTruthy()
      expect(saved.dayKey).toBe('2026-12-24')
      expect(saved.facts?.completedCount).toBe(3)
      expect(saved.facts?.cancelledExcluded).toBe(1)

      const fetched = cache.getLatestReviewReport('today', '2026-12-24')
      expect(fetched).toEqual(saved)

      const byId = cache.getReviewReportById(saved.id!)
      expect(byId).toEqual(saved)
    } finally {
      cache.close()
    }
  })

  it('upserts same (range, dayKey) in place and isolates distinct days across midnight rollover', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const first = cache.saveReviewReport(makeReport({ markdown: 'v1', generatedAt: 1000 }))
      const second = cache.saveReviewReport(
        makeReport({
          markdown: 'v2 regenerated',
          generatedAt: 2000,
          facts: sampleFacts({ completedCount: 4 })
        })
      )

      expect(second.id).toBe(first.id)
      expect(second.markdown).toBe('v2 regenerated')
      expect(second.facts?.completedCount).toBe(4)

      const allToday = cache.listReviewReports({ range: 'today', limit: 10 })
      expect(allToday).toHaveLength(1)
      expect(allToday[0].markdown).toBe('v2 regenerated')

      // Crossing midnight to 2026-12-25 must not return 2026-12-24 when querying active dayKey
      expect(cache.getLatestReviewReport('today', '2026-12-25')).toBeNull()

      // Saving a new day creates a distinct historical row
      const nextDay = cache.saveReviewReport(
        makeReport({
          dayKey: '2026-12-25',
          startAt: new Date(2026, 11, 25, 0, 0, 0, 0).getTime(),
          endAt: new Date(2026, 11, 25, 11, 0, 0, 0).getTime(),
          generatedAt: 3000,
          markdown: 'next day report'
        })
      )
      expect(nextDay.id).not.toBe(first.id)
      expect(cache.listReviewReports({ range: 'today', limit: 10 }).map((r) => r.dayKey)).toEqual([
        '2026-12-25',
        '2026-12-24'
      ])
    } finally {
      cache.close()
    }
  })

  it('orders history newest-first by dayKey/generatedAt and respects range and limit filters', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      cache.saveReviewReport(makeReport({ range: 'yesterday', dayKey: '2026-12-21', generatedAt: 100 }))
      cache.saveReviewReport(makeReport({ range: 'yesterday', dayKey: '2026-12-23', generatedAt: 300 }))
      cache.saveReviewReport(makeReport({ range: 'yesterday', dayKey: '2026-12-22', generatedAt: 200 }))
      cache.saveReviewReport(makeReport({ range: 'week', dayKey: '2026-12-24', generatedAt: 400 }))

      const topTwoYesterday = cache.listReviewReports({ range: 'yesterday', limit: 2 })
      expect(topTwoYesterday.map((r) => r.dayKey)).toEqual(['2026-12-23', '2026-12-22'])

      const latestYesterday = cache.getLatestReviewReport('yesterday')
      expect(latestYesterday?.dayKey).toBe('2026-12-23')

      const allRanges = cache.listReviewReports({ limit: 10 })
      expect(allRanges).toHaveLength(4)
      expect(allRanges[0].range).toBe('week')
    } finally {
      cache.close()
    }
  })
})
