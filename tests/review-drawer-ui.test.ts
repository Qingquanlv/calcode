// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLDivElement, HTMLSelectElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import type { DashboardSnapshot, ReviewReport } from '../src/shared/types'

declare const window: Window & { api?: Record<string, unknown> }
const { document, Event: DomEvent } = window

async function loadReviewDrawer() {
  const mod = await vi.importActual<{
    DashboardInlineReview: ComponentType<Record<string, unknown>>
  }>('../src/renderer/src/components/ReviewDrawer')
  return mod.DashboardInlineReview
}

function makeSnapshot(): DashboardSnapshot {
  const now = new Date(2026, 11, 24, 18, 0, 0).getTime()
  return {
    range: 'today',
    rangeLabel: '今日',
    prevLabel: '较昨日',
    startAt: new Date(2026, 11, 24, 0, 0, 0).getTime(),
    endAt: new Date(2026, 11, 24, 23, 59, 59, 999).getTime(),
    generatedAt: now,
    summary: {
      prevStartAt: now - 2 * 86_400_000,
      prevEndAt: now - 86_400_000,
      targets: {
        taskDelivery: 2,
        taskOnTimePct: 85,
        taskMedianCycleHours: 4,
        cycleInDays: false,
        subtaskDelivery: 6,
        subtaskAvgMin: 55,
        subtaskConcurrencyMin: 1.5,
        subtaskConcurrencyMax: 4,
        costBudgetUsd: 18
      },
      taskOnTimeDone: 1,
      taskTotalCycleMs: 3_600_000,
      subDone: 1,
      subTotalDurMs: 3_600_000,
      subActiveCount: 2,
      avgTokensPerSubtask: 50_000,
      totalCostUsd: 0.9
    },
    taskKpis: [],
    subtaskKpis: [],
    tokenKpis: [],
    tasks: [
      {
        id: 't1',
        name: 'CalCode',
        status: 'in_progress',
        onTime: false,
        health: 70,
        cycleMs: 3_600_000,
        doneSubtasks: 1,
        totalSubtasks: 2,
        inProgSubtasks: 1,
        todoSubtasks: 0,
        plannedMs: 7_200_000,
        actualAiMs: 1_800_000,
        actualSpanMs: 3_600_000,
        totalTokens: 100_000,
        estimatedCostUsd: 0.9,
        tokenEstimated: false,
        commits: 2,
        lastActiveAt: now - 60_000,
        risks: ['反问阻塞']
      }
    ],
    subtasks: [
      {
        taskKey: 'sub-1',
        taskGroupName: 'CalCode',
        title: 'Unblock review scheduler',
        status: 'questioning',
        tool: 'codex',
        sessionId: 'sess-1',
        rowId: 'row-1',
        plannedMs: 3_600_000,
        plannedEndAt: now - 600_000,
        startedAt: now - 3_600_000,
        endedAt: null,
        completedAt: null,
        aiMs: 1_200_000,
        waitMs: 1_800_000,
        askMs: 600_000,
        turns: 9,
        overdueMs: 600_000,
        totalTokens: 60_000,
        estimatedCostUsd: 0.6,
        tokenEstimated: false,
        isManuallyCompleted: false
      },
      {
        taskKey: 'sub-2',
        taskGroupName: 'CalCode',
        title: 'Shipped cleanup',
        status: 'completed',
        tool: 'claude-code',
        sessionId: 'sess-2',
        rowId: 'row-2',
        plannedMs: 3_600_000,
        plannedEndAt: now - 300_000,
        startedAt: now - 3_600_000,
        endedAt: now - 1_200_000,
        completedAt: now - 1_200_000,
        aiMs: 1_200_000,
        waitMs: 0,
        askMs: 0,
        turns: 2,
        overdueMs: 0,
        totalTokens: 40_000,
        estimatedCostUsd: 0.3,
        tokenEstimated: false,
        isManuallyCompleted: true
      }
    ],
    agents: [],
    trend: [],
    flow: {
      aiMs: 2_400_000,
      waitMs: 1_800_000,
      askMs: 600_000,
      flowEfficiencyPct: 50,
      p50HumanLatencyMs: 600_000,
      peakAgentConcurrency: 2,
      lowTurnPassRatePct: 50
    },
    tokenBreakdown: {
      inputTokens: 80_000,
      outputTokens: 20_000,
      cachedTokens: 20_000,
      totalTokens: 100_000,
      inputSharePct: 80,
      outputSharePct: 20,
      cacheHitPct: 25,
      cacheSavedUsd: 0.1,
      hasEstimated: false
    },
    automation: { created: 1, missed: 0, failed: 0, pending: 0, successRatePct: 100 }
  }
}

function makePersistedReport(overrides: Partial<ReviewReport> = {}): ReviewReport {
  const now = new Date(2026, 11, 24, 18, 0, 0).getTime()
  return {
    id: 'rep-today',
    range: 'today',
    dayKey: '2026-12-24',
    startAt: new Date(2026, 11, 24, 0, 0, 0).getTime(),
    endAt: now,
    generatedAt: now,
    markdown: '### 交付核对\n今日持久化复盘正文',
    items: [],
    facts: {
      totalTasks: 4,
      completedCount: 2,
      reviewPendingCount: 1,
      blockerCount: 1,
      answeringCount: 0,
      unstartedCount: 1,
      dependencyBlockedCount: 1,
      cancelledExcluded: 1,
      highTurnReworkCount: 1,
      overdueOpenCount: 1,
      plannedMs: 7_200_000,
      aiMs: 2_400_000,
      waitMs: 1_800_000,
      askMs: 600_000,
      flowEfficiencyPct: 50,
      peakAgentConcurrency: 2,
      totalTokens: 100_000,
      estimatedCostUsd: 0.9
    },
    ...overrides
  }
}

describe('ReviewDrawer UI behavior', () => {
  let container: HTMLDivElement
  let root: Root
  let DashboardInlineReview: ComponentType<Record<string, unknown>>

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLanguagePreference('zh-CN')
    DashboardInlineReview = await loadReviewDrawer()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    setLanguagePreference('zh-CN')
    vi.restoreAllMocks()
  })

  it('unlocks zero-wait local handoff buttons immediately when expanded without an AI report while keeping collapsed view clean', async () => {
    const listReviewReports = vi.fn().mockResolvedValue([])
    const generateReview = vi.fn()
    const onSendToMainChat = vi.fn()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      listReviewReports,
      generateReview
    }

    const now = new Date(2026, 11, 24, 18, 0, 0).getTime()
    await act(async () => {
      root.render(
        createElement(DashboardInlineReview, {
          snapshot: makeSnapshot(),
          now,
          onSendToMainChat
        })
      )
    })

    // Collapsed header stays uncluttered: no handoff button before expanding
    expect(container.textContent).not.toContain('将参考建议带入主会话')

    const toggle = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement
    await act(async () => {
      toggle.click()
    })

    // Immediately shows single zero-wait handoff button without calling generateReview
    expect(generateReview).not.toHaveBeenCalled()
    expect(container.textContent).toContain('基于本地快照（零等待）')
    expect(container.textContent).not.toContain('分析阻塞与返工原因')
    const handoffBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b as HTMLButtonElement).textContent?.includes('将参考建议带入主会话')
    ) as HTMLButtonElement | undefined
    expect(handoffBtn).toBeTruthy()

    await act(async () => {
      handoffBtn!.click()
    })
    expect(onSendToMainChat).toHaveBeenCalledTimes(1)
    expect(onSendToMainChat.mock.calls[0][0]).toContain('Unblock review scheduler')
    expect(onSendToMainChat.mock.calls[0][1]).toEqual({ ephemeral: false })
  })

  it('hydrates persisted report with compact execution-health strip and switches history only when multiple reports exist', async () => {
    const todayRep = makePersistedReport({
      markdown: [
        '### 1. 结论与交付核对',
        '今日持久化复盘正文',
        '',
        '### 2. 阻塞与返工根因',
        '| 任务 | 损耗 | 根因 | 解决 |',
        '| --- | --- | --- | --- |',
        '| 原始大表详情 | 1h | 范围过大 | 拆小 |',
        '',
        '### 3. 参考建议',
        '1. **[排期]** 明天上午先收口验收项。'
      ].join('\n')
    })
    const prevRep = makePersistedReport({
      id: 'rep-prev',
      dayKey: '2026-12-23',
      markdown: '### 1. 结论与交付核对\n昨日保存的今日汇总'
    })
    const listReviewReports = vi.fn().mockResolvedValue([todayRep, prevRep])
    const generateReview = vi.fn()
    const onSendToMainChat = vi.fn()
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      listReviewReports,
      generateReview
    }

    const now = new Date(2026, 11, 24, 18, 0, 0).getTime()
    await act(async () => {
      root.render(
        createElement(DashboardInlineReview, {
          snapshot: makeSnapshot(),
          now,
          onSendToMainChat
        })
      )
    })

    const toggle = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement
    await act(async () => {
      toggle.click()
    })

    expect(listReviewReports).toHaveBeenCalledWith({ range: 'today', limit: 7 })
    expect(generateReview).not.toHaveBeenCalled()
    expect(container.textContent).toContain('今日持久化复盘正文')
    expect(container.textContent).toContain('完成 2/4')
    expect(container.textContent).toContain('流效率 50%')
    expect(container.textContent).toContain('高轮返工 1')
    expect(container.textContent).toContain('基于当前 AI 复盘')

    // Clicking the single handoff button extracts ONLY the recommendations into main thread
    const handoffBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b as HTMLButtonElement).textContent?.includes('将参考建议带入主会话')
    ) as HTMLButtonElement
    await act(async () => {
      handoffBtn.click()
    })
    expect(onSendToMainChat).toHaveBeenCalledTimes(1)
    expect(onSendToMainChat.mock.calls[0][0]).toContain('明天上午先收口验收项')
    expect(onSendToMainChat.mock.calls[0][0]).not.toContain('原始大表详情')
    expect(onSendToMainChat.mock.calls[0][1]).toEqual({ ephemeral: false })

    const select = container.querySelector('select') as HTMLSelectElement
    expect(select).toBeTruthy()
    expect(select.options).toHaveLength(2)

    await act(async () => {
      select.value = '2026-12-23'
      select.dispatchEvent(new DomEvent('change', { bubbles: true }))
    })
    expect(container.textContent).toContain('昨日保存的今日汇总')
  })

  it('handles midnight rollover cleanly without showing yesterday report as active today report', async () => {
    const staleYesterdayTodayReport = makePersistedReport({
      id: 'rep-old',
      range: 'today',
      dayKey: '2026-12-23',
      markdown: '旧日复盘'
    })
    const listReviewReports = vi.fn().mockResolvedValue([staleYesterdayTodayReport])
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      listReviewReports,
      generateReview: vi.fn()
    }

    const now = new Date(2026, 11, 24, 9, 0, 0).getTime()
    await act(async () => {
      root.render(
        createElement(DashboardInlineReview, {
          snapshot: makeSnapshot(),
          now,
          onSendToMainChat: vi.fn()
        })
      )
    })

    const toggle = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement
    await act(async () => {
      toggle.click()
    })

    // Active view offers to generate today's report, not auto-showing 2026-12-23 as today
    expect(container.textContent).toContain('生成 AI 今日当前时段汇总')
    expect(container.textContent).not.toContain('旧日复盘')

    // User can still switch the history selector to read yesterday's saved report
    const select = container.querySelector('select') as HTMLSelectElement
    expect(select).toBeTruthy()
    await act(async () => {
      select.value = '2026-12-23'
      select.dispatchEvent(new DomEvent('change', { bubbles: true }))
    })
    expect(container.textContent).toContain('旧日复盘')
  })

  it('discards stale listReviewReports responses when rapidly switching tabs', async () => {
    let resolveToday!: (v: ReviewReport[]) => void
    let resolveWeek!: (v: ReviewReport[]) => void
    const listReviewReports = vi.fn().mockImplementation((input?: { range?: string }) => {
      if (input?.range === 'today') {
        return new Promise<ReviewReport[]>((res) => {
          resolveToday = res
        })
      }
      return new Promise<ReviewReport[]>((res) => {
        resolveWeek = res
      })
    })
    ;(window as unknown as { api: Record<string, unknown> }).api = {
      listReviewReports,
      generateReview: vi.fn()
    }

    const now = new Date(2026, 11, 24, 18, 0, 0).getTime()
    await act(async () => {
      root.render(
        createElement(DashboardInlineReview, {
          snapshot: makeSnapshot(),
          now,
          onSendToMainChat: vi.fn()
        })
      )
    })

    const toggle = container.querySelector('button[aria-expanded="false"]') as HTMLButtonElement
    await act(async () => {
      toggle.click()
    })

    const weekTab = Array.from(container.querySelectorAll('button')).find((b) =>
      (b as HTMLButtonElement).textContent?.includes('AI 近 7 天周报')
    ) as HTMLButtonElement
    await act(async () => {
      weekTab.click()
    })

    // Week resolves first, then stale Today resolves later
    await act(async () => {
      resolveWeek([
        makePersistedReport({
          id: 'rep-week',
          range: 'week',
          dayKey: '2026-12-24',
          markdown: '周报正文内容'
        })
      ])
    })
    await act(async () => {
      resolveToday([
        makePersistedReport({
          id: 'rep-today-stale',
          range: 'today',
          dayKey: '2026-12-24',
          markdown: '迟到的今日正文'
        })
      ])
    })

    expect(container.textContent).toContain('周报正文内容')
    expect(container.textContent).not.toContain('迟到的今日正文')
  })
})
