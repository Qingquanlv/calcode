import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AnalyticsService } from '../src/main/services/analytics-service'
import { AppCacheDb } from '../src/main/db/app-cache'
import { setLanguagePreference } from '../src/shared/i18n'
import type { DashboardProjectRow, DashboardTaskRow } from '../src/shared/types'

afterEach(() => setLanguagePreference('zh-CN'))

function makeTagRow(overrides: Partial<DashboardTaskRow> = {}): DashboardTaskRow {
  return {
    id: 'tag-1',
    name: 'calcode',
    status: 'in_progress',
    onTime: false,
    health: 80,
    cycleMs: 60 * 60_000,
    doneSubtasks: 1,
    totalSubtasks: 2,
    inProgSubtasks: 1,
    todoSubtasks: 0,
    plannedMs: 2 * 60 * 60_000,
    actualAiMs: 45 * 60_000,
    actualSpanMs: 60 * 60_000,
    totalTokens: 100_000,
    estimatedCostUsd: 1.5,
    tokenEstimated: false,
    commits: 159,
    lastActiveAt: 1_700_000_000_000,
    risks: [],
    activeBlockedCount: 0,
    activeOverdueCount: 0,
    activeReviewCount: 0,
    ...overrides
  }
}

describe('dashboard layout', () => {
  it.each(['zh-CN', 'en'] as const)('shows the seven task-first metrics and empty state in %s', async language => {
    setLanguagePreference(language)
    type View = ComponentType<Record<string, unknown>>
    const [{ DashboardMetrics }, { DashboardTasks }] = await Promise.all([
      vi.importActual<{ DashboardMetrics: View }>('../src/renderer/src/components/DashboardMetrics'),
      vi.importActual<{ DashboardTasks: View }>('../src/renderer/src/components/DashboardTasks')
    ])
    const cache = new AppCacheDb(':memory:')
    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
        getSessionRuntimeState: async () => null
      })
      const snapshot = await service.getDashboardSnapshot({ range: 'week' })
      const metrics = renderToStaticMarkup(createElement(DashboardMetrics, { snapshot }))
      expect(metrics.match(/class="dashboard-metric"/g)).toHaveLength(7)
      expect(metrics).toContain(language === 'en' ? 'Tasks delivered' : '任务交付')
      expect(metrics).toContain(language === 'en' ? 'Task on-time rate' : '任务按时率')
      expect(metrics).toContain(language === 'en' ? 'No usage data' : '无用量样本')
      expect(metrics).toContain(language === 'en' ? 'No trend data in this period' : '暂无趋势数据')
      expect(metrics).not.toMatch(/标签交付|标签按时率/)
      expect(metrics).not.toContain('role="img"')
      expect(metrics).not.toMatch(/达标|On target|NaN|undefined/)
      const tasks = renderToStaticMarkup(createElement(DashboardTasks, {
        tasks: snapshot.tasks, projects: snapshot.projects, selected: null, risksOnly: false,
        onSelect: vi.fn(), onRisksOnly: vi.fn()
      }))
      expect(tasks).toContain(language === 'en' ? 'No tags in this period' : '当前时间窗口暂无标签记录')
      expect(tasks).not.toContain('当前周期所有标签均无待处理项')
    } finally {
      cache.close()
    }
  })

  it('aligns left tag list height with right column, scrolls internally, and shows repo commits once', async () => {
    setLanguagePreference('zh-CN')
    type View = ComponentType<Record<string, unknown>>
    const { DashboardTasks } = await vi.importActual<{ DashboardTasks: View }>(
      '../src/renderer/src/components/DashboardTasks'
    )
    const tasks: DashboardTaskRow[] = Array.from({ length: 12 }, (_, idx) =>
      makeTagRow({
        id: `tag-${idx + 1}`,
        name: `tag-${idx + 1}`,
        totalTokens: (12 - idx) * 100_000,
        estimatedCostUsd: (12 - idx) * 2.5,
        commits: 159,
        activeOverdueCount: idx < 2 ? 1 : 0,
        risks: idx < 2 ? ['超期 1 项'] : []
      })
    )
    const projects: DashboardProjectRow[] = [
      {
        id: 'proj-calcode',
        name: 'calcode',
        commits: 159,
        totalSubtasks: 24,
        doneSubtasks: 20,
        totalTokens: 7_800_000,
        estimatedCostUsd: 195,
        tokenEstimated: false
      }
    ]
    const html = renderToStaticMarkup(createElement(DashboardTasks, {
      tasks,
      projects,
      totalTokens: 7_800_000,
      totalCostUsd: 195,
      selected: null,
      risksOnly: false,
      onSelect: vi.fn(),
      onRisksOnly: vi.fn()
    }))

    expect(html).toContain('grid items-stretch')
    expect(html).toContain('@min-[1030px]/tasks:absolute @min-[1030px]/tasks:inset-0')
    expect(html).toContain('overflow-y-auto overscroll-contain')
    expect(html).toContain('sticky top-0 z-10')
    expect(html).toContain('--tasks-min-h:316px')
    expect(html).toContain('仅看待处理 · 2')
    expect(html).toContain('花费占比 Top 5')
    expect(html).toContain('其余 7 个标签')
    expect(html).toContain('关联仓库产出')
    // Repo commit count appears once in the Linked Repo Output card rather than repeated across 12 tag rows
    expect(html.match(/159/g)).toHaveLength(1)
  })
})
