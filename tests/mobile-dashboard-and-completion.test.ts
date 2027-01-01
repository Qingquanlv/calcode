// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLDivElement, HTMLInputElement, HTMLSelectElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatTokensCompact } from '../src/shared/format'
import { IPC_REQUESTS } from '../src/shared/ipc'

declare const window: Window

const { MobileDashboardView } = await vi.importActual<{
  MobileDashboardView: ComponentType<Record<string, unknown>>
}>('../src/renderer/src/components/mobile/MobileDashboardView')
const { MobileAppShell } = await vi.importActual<{
  MobileAppShell: ComponentType<Record<string, unknown>>
}>('../src/renderer/src/components/mobile/MobileAppShell')
const { MobileTaskDetailSheet } = await vi.importActual<{
  MobileTaskDetailSheet: ComponentType<Record<string, unknown>>
}>('../src/renderer/src/components/mobile/MobileTaskDetailSheet')

const FIXED_NOW = new Date(2026, 11, 30, 14, 0).getTime()

function makeSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    range: 'today',
    rangeLabel: '今日',
    prevLabel: '环比上期',
    startAt: new Date(2026, 11, 30, 0, 0).getTime(),
    endAt: new Date(2026, 11, 30, 23, 59).getTime(),
    generatedAt: FIXED_NOW,
    summary: {
      prevStartAt: new Date(2026, 11, 29, 0, 0).getTime(),
      prevEndAt: new Date(2026, 11, 29, 23, 59).getTime(),
      targets: {
        taskDelivery: 2,
        taskOnTimePct: 80,
        taskMedianCycleHours: 4,
        cycleInDays: false,
        subtaskDelivery: 5,
        subtaskAvgMin: 45,
        subtaskConcurrencyMin: 1.5,
        subtaskConcurrencyMax: 3,
        costBudgetUsd: 10
      },
      taskOnTimeDone: 2,
      taskTotalCycleMs: 3600_000,
      subDone: 2,
      subInProg: 2,
      subTodo: 1,
      subOnTimeDone: 2,
      subTotalDurMs: 7200_000,
      subActiveCount: 4,
      subConcurrencyPeak: 2,
      avgTokensPerSubtask: 100_000,
      totalCostUsd: 1.5
    },
    taskKpis: [
      { id: 'task_delivery', title: '标签交付', bigVal: '1', deltaText: '+0', deltaGood: true, passed: true, sub: '' },
      { id: 'task_ontime', title: '任务按时率', bigVal: '100%', deltaText: '+0%', deltaGood: true, passed: true, sub: '2/2' }
    ],
    subtaskKpis: [
      { id: 'subtask_delivery', title: '任务交付', bigVal: '2', deltaText: '+1', deltaGood: true, passed: true, sub: '' },
      { id: 'subtask_avg_duration', title: '任务平均耗时', bigVal: '30m', deltaText: '-5m', deltaGood: true, passed: true, sub: '' },
      { id: 'subtask_concurrency', title: '平均并行度', bigVal: '1.8×', deltaText: '+0.2×', deltaGood: true, passed: true, sub: '' }
    ],
    tokenKpis: [
      { id: 'total_tokens', title: '总 Token', bigVal: '400K', deltaText: '+5%', deltaGood: null, passed: null, sub: '' },
      { id: 'est_cost', title: '预估花费', bigVal: '$1.50', deltaText: '-$0.20', deltaGood: true, passed: null, sub: '' },
      { id: 'avg_tokens_per_task', title: '单任务平均 Token', bigVal: '100K', deltaText: '', deltaGood: null, passed: null, sub: '' }
    ],
    tasks: [
      {
        id: 'tag-1',
        name: '移动端看板',
        status: 'in_progress',
        onTime: true,
        health: 90,
        cycleMs: 3600_000,
        doneSubtasks: 1,
        totalSubtasks: 2,
        inProgSubtasks: 1,
        todoSubtasks: 0,
        plannedMs: 7200_000,
        actualAiMs: 3600_000,
        actualSpanMs: 4200_000,
        totalTokens: 200_000,
        estimatedCostUsd: 0.8,
        tokenEstimated: false,
        commits: 2,
        lastActiveAt: FIXED_NOW,
        risks: [],
        activeBlockedCount: 0,
        activeOverdueCount: 0,
        activeReviewCount: 1
      }
    ],
    subtasks: [
      {
        taskKey: 'task-open',
        taskGroupName: '移动端看板',
        title: '对齐自定义时间段',
        priority: 'P1',
        status: 'answered',
        tool: 'codex',
        sessionId: 'sess-open',
        rowId: 'task-open::codex::sess-open',
        plannedMs: 3600_000,
        plannedEndAt: null,
        startedAt: FIXED_NOW - 3600_000,
        endedAt: FIXED_NOW - 1800_000,
        completedAt: null,
        aiMs: 1800_000,
        waitMs: 600_000,
        askMs: 0,
        turns: 2,
        overdueMs: 0,
        totalTokens: 120_000,
        estimatedCostUsd: 0.45,
        tokenEstimated: false,
        isManuallyCompleted: false
      },
      {
        taskKey: 'task-done-local',
        taskGroupName: '移动端看板',
        title: '已完成历史任务',
        priority: 'P2',
        status: 'completed',
        tool: 'codex',
        sessionId: 'sess-done',
        rowId: 'task-done-local::codex::sess-done',
        plannedMs: 1800_000,
        plannedEndAt: null,
        startedAt: FIXED_NOW - 7200_000,
        endedAt: FIXED_NOW - 5400_000,
        completedAt: FIXED_NOW - 5000_000,
        aiMs: 900_000,
        waitMs: 0,
        askMs: 0,
        turns: 1,
        overdueMs: 0,
        totalTokens: 80_000,
        estimatedCostUsd: 0.3,
        tokenEstimated: false,
        isManuallyCompleted: true
      }
    ],
    agents: [],
    trend: [],
    flow: {
      aiMs: 3600_000,
      waitMs: 900_000,
      askMs: 0,
      flowEfficiencyPct: 80,
      p50HumanLatencyMs: 300_000,
      peakAgentConcurrency: 2,
      lowTurnPassRatePct: 100
    },
    tokenBreakdown: {
      inputTokens: 250_000,
      outputTokens: 80_000,
      cachedTokens: 70_000,
      totalTokens: 400_000,
      inputSharePct: 62,
      outputSharePct: 20,
      cacheHitPct: 28,
      cacheSavedUsd: 0.25,
      hasEstimated: false
    },
    automation: {
      created: 2,
      missed: 0,
      failed: 0,
      pending: 0,
      successRatePct: 100
    },
    ...overrides
  }
}

describe('Android dashboard Mac parity & Strategy-1 task completion', () => {
  let host: HTMLDivElement
  let root: Root

  const click = (selector: string) =>
    act(async () => {
      const el = window.document.querySelector<HTMLButtonElement>(selector)
      expect(el, selector).toBeTruthy()
      el!.click()
    })

  const setInputValue = (selector: string, value: string) =>
    act(async () => {
      const el = window.document.querySelector<HTMLInputElement>(selector)
      expect(el, selector).toBeTruthy()
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value)
      el!.dispatchEvent(new window.Event('input', { bubbles: true }))
      el!.dispatchEvent(new window.Event('change', { bubbles: true }))
    })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    host = window.document.createElement('div')
    window.document.body.appendChild(host)
    root = createRoot(host as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  })

  it('supports Mac-aligned custom date range selection with validation and quick presets in MobileDashboardView', async () => {
    const getDashboardSnapshot = vi.fn(async (input: Record<string, unknown>) =>
      makeSnapshot({ range: input.range })
    )
    vi.stubGlobal('api', { getDashboardSnapshot })

    await act(async () =>
      root.render(
        createElement(MobileDashboardView, {
          nowMs: FIXED_NOW,
          isReadOnly: false
        })
      )
    )

    // Open custom range sheet
    await click('[data-mobile-dashboard-period="custom"]')
    expect(window.document.body.textContent).toContain('统计周期')
    expect(window.document.body.textContent).toContain('最长 1 个月 (31 天)')

    // Invalid: end date earlier than start date
    await setInputValue('[data-mobile-custom-start]', '2026-12-28')
    await setInputValue('[data-mobile-custom-end]', '2026-12-25')
    expect(window.document.body.textContent).toContain('结束日期不能早于开始日期')
    expect(
      window.document.querySelector<HTMLButtonElement>('[data-mobile-custom-range-apply]')?.disabled
    ).toBe(true)

    // Invalid: > 31 days span
    await setInputValue('[data-mobile-custom-start]', '2026-11-01')
    await setInputValue('[data-mobile-custom-end]', '2026-12-30')
    expect(window.document.body.textContent).toContain('时间跨度最长支持 1 个月（31 天）')
    expect(
      window.document.querySelector<HTMLButtonElement>('[data-mobile-custom-range-apply]')?.disabled
    ).toBe(true)

    // Invalid: end date later than today (2026-12-30)
    await setInputValue('[data-mobile-custom-start]', '2026-12-28')
    await setInputValue('[data-mobile-custom-end]', '2026-12-31')
    expect(window.document.body.textContent).toContain('统计日期不能晚于今天')
    expect(
      window.document.querySelector<HTMLButtonElement>('[data-mobile-custom-range-apply]')?.disabled
    ).toBe(true)

    // Valid custom 5-day range
    await setInputValue('[data-mobile-custom-start]', '2026-12-26')
    await setInputValue('[data-mobile-custom-end]', '2026-12-30')
    expect(window.document.body.textContent).toContain('已选 5 天，自动与前 5 天环比')
    await click('[data-mobile-custom-range-apply]')

    const expectedStart = new Date(2026, 11, 26, 0, 0, 0, 0).getTime()
    const expectedEnd = new Date(2026, 11, 31, 0, 0, 0, 0).getTime() - 1
    expect(getDashboardSnapshot).toHaveBeenLastCalledWith({
      range: 'custom',
      customStartAt: expectedStart,
      customEndAt: expectedEnd,
      taskGroupName: null,
      tool: null
    })
    expect(host.querySelector('[data-mobile-dashboard-custom-banner]')).toBeTruthy()
    expect(
      host.querySelector('[data-mobile-dashboard-period="custom"]')?.getAttribute('aria-pressed')
    ).toBe('true')

    // Re-open via custom banner and pick 14-day preset
    await click('[data-mobile-dashboard-custom-banner]')
    await click('[data-mobile-custom-preset="14"]')
    const expected14Start = new Date(2026, 11, 17, 0, 0, 0, 0).getTime()
    expect(getDashboardSnapshot).toHaveBeenLastCalledWith({
      range: 'custom',
      customStartAt: expected14Start,
      customEndAt: expectedEnd,
      taskGroupName: null,
      tool: null
    })
  })

  it('supports Mac-aligned fixed-period LLM review reports, history switching, source navigation, and Main Chat handoff', async () => {
    const getDashboardSnapshot = vi.fn(async () => makeSnapshot())
    const yesterdayReport = {
      id: 'rev-yest',
      range: 'yesterday' as const,
      dayKey: '2026-12-29',
      startAt: new Date(2026, 11, 29, 0, 0).getTime(),
      endAt: new Date(2026, 11, 29, 23, 59).getTime(),
      markdown: '## 明日参考建议\n- 先拆分长任务块再排期',
      items: [
        {
          taskKey: 'task-open',
          projectName: 'calcode',
          taskTitle: '对齐自定义时间段',
          tool: 'codex' as const,
          sessionId: 'sess-open',
          activeMs: 1800_000,
          source: 'cached_summary' as const
        }
      ],
      facts: {
        completedCount: 3,
        totalTasks: 4,
        reviewPendingCount: 1,
        blockerCount: 0,
        unstartedCount: 0,
        dependencyBlockedCount: 0,
        flowEfficiencyPct: 82,
        highTurnReworkCount: 1
      }
    }
    const generatedTodayReport = {
      id: 'rev-today',
      range: 'today' as const,
      dayKey: '2026-12-30',
      startAt: new Date(2026, 11, 30, 0, 0).getTime(),
      endAt: FIXED_NOW,
      markdown: '# 今日汇总\n\n## 参考建议\n- 优先闭环待验收任务，控制并发在 2 以内',
      items: yesterdayReport.items,
      facts: {
        completedCount: 2,
        totalTasks: 4,
        reviewPendingCount: 1,
        blockerCount: 0,
        unstartedCount: 1,
        dependencyBlockedCount: 0,
        flowEfficiencyPct: 80,
        highTurnReworkCount: 0
      }
    }
    const listReviewReports = vi.fn(async ({ range }: { range: string }) => {
      if (range === 'yesterday') return [yesterdayReport]
      if (range === 'today') return [{ ...yesterdayReport, range: 'today', dayKey: '2026-12-28', markdown: '旧今日复盘' }]
      return []
    })
    const generateReview = vi.fn(async () => generatedTodayReport)
    vi.stubGlobal('api', { getDashboardSnapshot, listReviewReports, generateReview })

    const onOpenMainChat = vi.fn()
    const onSelectRow = vi.fn()
    const onSelectSubtask = vi.fn()
    const boardRow = {
      rowId: 'task-open::codex::sess-open',
      taskKey: 'task-open',
      projectName: 'calcode',
      taskTitle: '对齐自定义时间段',
      tool: 'codex',
      sessionId: 'sess-open',
      sessionTitle: 'Mobile Dashboard',
      bindingSource: 'manual',
      status: 'answered',
      plannedBlocks: [],
      startedAt: FIXED_NOW - 3600_000,
      endedAt: FIXED_NOW - 1800_000,
      turns: []
    }

    await act(async () =>
      root.render(
        createElement(MobileDashboardView, {
          nowMs: FIXED_NOW,
          boardRows: [boardRow],
          onOpenMainChat,
          onSelectRow,
          onSelectSubtask,
          isReadOnly: false
        })
      )
    )

    // Omits redundant Chief-of-Staff briefing and renders Mac-aligned priority decisions + delivery progress above review report
    expect(host.querySelector('[data-mobile-cos-briefing]')).toBeNull()
    const decisions = host.querySelector('[data-mobile-dashboard-decisions]')
    expect(decisions).toBeTruthy()
    expect(decisions?.textContent).toContain('优先处理')
    expect(decisions?.textContent).toContain('对齐自定义时间段')
    expect(decisions?.textContent).toContain('期内任务交付')
    expect(decisions?.textContent).toContain('2 / 目标 5 项')

    await click('[data-mobile-decisions-cta]')
    expect(onSelectSubtask).toHaveBeenCalledWith(expect.objectContaining({ taskKey: 'task-open' }))

    await click('[data-mobile-decisions-filter="answered"]')
    expect(host.querySelector('[data-mobile-dashboard-dim-tab="subtask"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('[data-mobile-dashboard-subtasks]')).toBeTruthy()

    // Expand inline review report
    expect(host.querySelector('[data-mobile-dashboard-review]')).toBeTruthy()
    await click('[data-mobile-review-toggle]')
    expect(listReviewReports).toHaveBeenCalledWith({ range: 'today', limit: 7 })
    // Does not mistake 2026-12-28 saved report for today (2026-12-30); shows local snapshot handoff first
    expect(host.textContent).toContain('生成 AI 今日当前时段汇总')
    expect(host.textContent).toContain('基于本地快照（零等待）')

    await click('[data-mobile-review-handoff]')
    expect(onOpenMainChat).toHaveBeenLastCalledWith(expect.stringContaining('本地快照梳理'))

    // Generate LLM review for today
    await click('[data-mobile-review-generate]')
    expect(generateReview).toHaveBeenCalledWith({ range: 'today' })
    expect(host.textContent).toContain('优先闭环待验收任务')
    expect(host.textContent).toContain('完成 2/4')
    expect(host.textContent).toContain('基于当前 AI 复盘')

    // Handoff now passes distilled AI review recommendations into Main Chat
    await click('[data-mobile-review-handoff]')
    expect(onOpenMainChat).toHaveBeenLastCalledWith(expect.stringContaining('优先闭环待验收任务'))

    // Source item jumps to matching board row
    const sourceBtn = host.querySelector<HTMLButtonElement>('.md-review-source-item')
    expect(sourceBtn).toBeTruthy()
    await act(async () => sourceBtn!.click())
    expect(onSelectRow).toHaveBeenCalledWith(boardRow)

    // Switch fixed scope to yesterday -> loads yesterday history automatically
    await click('[data-mobile-review-scope="yesterday"]')
    expect(listReviewReports).toHaveBeenCalledWith({ range: 'yesterday', limit: 7 })
    expect(host.textContent).toContain('先拆分长任务块再排期')

    // Switch back to today and pick historical dayKey from selector
    await click('[data-mobile-review-scope="today"]')
    const historySelect = host.querySelector<HTMLSelectElement>('select[aria-label="查看历史复盘"]')
    expect(historySelect).toBeTruthy()
    await act(async () => {
      historySelect!.value = '2026-12-28'
      historySelect!.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    expect(host.textContent).toContain('旧今日复盘')

    // Read-only devices hide generate & handoff buttons while still viewing saved reports
    await act(async () =>
      root.render(
        createElement(MobileDashboardView, {
          nowMs: FIXED_NOW,
          boardRows: [boardRow],
          onOpenMainChat,
          onSelectRow,
          isReadOnly: true
        })
      )
    )
    expect(host.querySelector('[data-mobile-review-generate]')).toBeNull()
    expect(host.querySelector('[data-mobile-review-handoff]')).toBeNull()
  })

  it('executes Strategy-1 completion & reopen across tasks, dashboard subtasks, and detail sheet without redundant modals', async () => {
    const startAt = new Date(2026, 11, 30, 10, 0).getTime()
    const endAt = new Date(2026, 11, 30, 11, 0).getTime()
    let boardRows = [
      {
        rowId: 'task-open::codex::sess-open',
        taskKey: 'task-open',
        projectName: 'calcode',
        taskTitle: '对齐自定义时间段',
        tool: 'codex',
        sessionId: 'sess-open',
        sessionTitle: 'Open Session',
        bindingSource: 'manual',
        status: 'answered',
        lastMessageTs: 1000,
        plannedBlocks: [{ eventId: 'ev-open', startAt, endAt, calendarName: 'Work' }],
        startedAt: startAt,
        endedAt: endAt,
        turns: []
      },
      {
        rowId: 'task-ask::codex::sess-ask',
        taskKey: 'task-ask',
        projectName: 'calcode',
        taskTitle: '待回复任务',
        tool: 'codex',
        sessionId: 'sess-ask',
        sessionTitle: 'Ask Session',
        bindingSource: 'manual',
        status: 'questioning',
        lastMessageTs: 2000,
        plannedBlocks: [{ eventId: 'ev-ask', startAt: startAt + 3600_000, endAt: endAt + 3600_000, calendarName: 'Work' }],
        startedAt: startAt + 3600_000,
        endedAt: null,
        turns: []
      },
      {
        rowId: 'task-run::codex::sess-run',
        taskKey: 'task-run',
        projectName: 'calcode',
        taskTitle: '运行中任务',
        tool: 'codex',
        sessionId: 'sess-run',
        sessionTitle: 'Run Session',
        bindingSource: 'manual',
        status: 'answering',
        lastMessageTs: 3000,
        plannedBlocks: [{ eventId: 'ev-run', startAt: startAt + 7200_000, endAt: endAt + 7200_000, calendarName: 'Work' }],
        startedAt: startAt + 7200_000,
        endedAt: null,
        turns: []
      }
    ]

    let confirmHandler: ((channel: string, args: unknown[]) => Promise<boolean> | boolean) | undefined
    const setGanttCompletion = vi.fn(async (input: { taskKey: string; previous: string | null }) => {
      // Simulate RemoteClientController enforcing sensitive handler before sending X-CalCode-Confirm
      if (confirmHandler) {
        const approved = await confirmHandler(IPC_REQUESTS.setGanttCompletion, [input])
        if (!approved) throw new Error('USER_CANCELLED')
      }
      const completing = input.previous === null
      boardRows = boardRows.map((row) =>
        row.taskKey === input.taskKey
          ? {
              ...row,
              completion: completing ? 'local' : undefined,
              status: completing ? 'completed' : 'answered'
            }
          : row
      )
      return { synced: false, message: completing ? '已标记完成' : '已重新打开任务' }
    })

    const setSubtaskCompletion = vi.fn(async (input: { completed: boolean }) => ({
      ok: true,
      status: input.completed ? 'completed' : 'reopened'
    }))

    const offWindowSnapshot = makeSnapshot({
      subtasks: [
        {
          taskKey: 'off-window-task',
          taskGroupName: '历史任务',
          title: '历史跨月任务',
          priority: 'P1',
          status: 'answered',
          tool: 'codex',
          sessionId: 'sess-hist',
          rowId: 'off-window-task::codex::sess-hist',
          plannedMs: 1800_000,
          plannedEndAt: null,
          startedAt: null,
          endedAt: null,
          completedAt: null,
          aiMs: 900_000,
          waitMs: 0,
          askMs: 0,
          turns: 1,
          overdueMs: 0,
          totalTokens: 50_000,
          estimatedCostUsd: 0.2,
          tokenEstimated: false,
          isManuallyCompleted: false
        }
      ]
    })

    const mockApi = {
      getBoard: vi.fn(async () => ({ rows: boardRows, warnings: [], lastSyncedAt: FIXED_NOW })),
      listTriageQueue: vi.fn(async () => []),
      getCalendarCache: vi.fn(async () => ({ events: [], pendingOps: [], calendars: [], defaultCalendarName: 'Work' })),
      listCalendarAutomations: vi.fn(async () => []),
      listProjects: vi.fn(async () => []),
      listTags: vi.fn(async () => []),
      getAgentLaunchOptions: vi.fn(async () => []),
      listMemoryEntriesMeta: vi.fn(async () => []),
      getChiefOfStaffBriefing: vi.fn(async () => null),
      getQuotaSnapshot: vi.fn(async () => ({ checkedAt: FIXED_NOW, items: [] })),
      getDashboardSnapshot: vi.fn(async () => offWindowSnapshot),
      listReviewReports: vi.fn(async () => []),
      inspectSubtaskDelivery: vi.fn(async () => null),
      setGanttCompletion,
      setSubtaskCompletion,
      onBoardUpdated: vi.fn(() => () => {}),
      onTriageUpdated: vi.fn(() => () => {}),
      onCalendarAutomationUpdated: vi.fn(() => () => {}),
      onSessionUpdated: vi.fn(() => () => {})
    }
    vi.stubGlobal('api', mockApi)
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW)

    const snapshot = {
      status: 'connected',
      activeHost: {
        id: 'h1',
        label: 'MacBook',
        baseUrl: 'https://calcode.example.com',
        deviceId: 'd1',
        token: 't1',
        scope: 'operate',
        hostName: 'MacBook',
        platform: 'macos',
        createdAt: 1,
        lastConnectedAt: 1
      },
      hosts: [
        {
          id: 'h1',
          label: 'MacBook',
          baseUrl: 'https://calcode.example.com',
          deviceId: 'd1',
          token: 't1',
          scope: 'operate',
          hostName: 'MacBook',
          platform: 'macos',
          createdAt: 1,
          lastConnectedAt: 1
        }
      ],
      identity: null,
      lastSyncAt: FIXED_NOW,
      lastEventSeq: 1,
      lastError: null,
      reconnectAttempt: 0,
      networkOnline: true,
      isInsecureHttp: false
    }

    await act(async () =>
      root.render(
        createElement(MobileAppShell, {
          controller: {
            subscribe: vi.fn(() => () => {}),
            getSnapshot: vi.fn(() => snapshot),
            getActiveHost: vi.fn(() => snapshot.activeHost),
            setConfirmSensitiveHandler: (fn: typeof confirmHandler) => {
              confirmHandler = fn
            },
            onDeepLink: vi.fn(() => () => {}),
            onResyncRequired: vi.fn(() => () => {}),
            connectActiveHost: vi.fn(),
            api: mockApi
          }
        })
      )
    )

    // Switch to Tasks tab
    await click('[data-mobile-nav-tab="tasks"]')
    expect(host.textContent).toContain('对齐自定义时间段')

    // 1. Strategy 1: completing an open (answered) task executes directly with NO confirmation dialog
    await click('[data-mobile-task-complete="task-open::codex::sess-open"]')
    expect(window.document.querySelector('[role="dialog"]')).toBeNull()
    expect(setGanttCompletion).toHaveBeenCalledTimes(1)
    expect(setGanttCompletion).toHaveBeenLastCalledWith(
      expect.objectContaining({
        taskKey: 'task-open',
        previous: null,
        confirmed: false
      })
    )
    expect(host.textContent).toContain('已标记完成')

    // 2. Answering task shows Mac guidance toast and does NOT invoke setGanttCompletion
    await click('[data-mobile-task-complete="task-run::codex::sess-run"]')
    expect(setGanttCompletion).toHaveBeenCalledTimes(1)
    expect(host.textContent).toContain('会话还在回答中，请等待结束后再标记完成')

    // 3. Questioning task opens contextual confirmation sheet; confirming sends confirmed: true once
    await click('[data-mobile-task-complete="task-ask::codex::sess-ask"]')
    expect(window.document.body.textContent).toContain('智能体正在等待你的答复。')
    expect(setGanttCompletion).toHaveBeenCalledTimes(1)

    const confirmBtn = Array.from(window.document.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '确认执行'
    )
    expect(confirmBtn).toBeTruthy()
    await act(async () => confirmBtn!.click())
    expect(setGanttCompletion).toHaveBeenCalledTimes(2)
    expect(setGanttCompletion).toHaveBeenLastCalledWith(
      expect.objectContaining({
        taskKey: 'task-ask',
        previous: null,
        confirmed: true
      })
    )
    expect(window.document.querySelector('[role="dialog"]')).toBeNull()

    // 4. Enable '已完成' filter and reopen locally completed task directly (no confirmation dialog)
    await click('button[aria-label="更多筛选条件"]')
    const completedCheckbox = Array.from(
      window.document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')
    ).find((el) => el.textContent?.includes('已完成'))
    await act(async () => completedCheckbox!.click())
    await click('[role="dialog"] button[aria-label="关闭"]')

    await click('[data-mobile-task-complete="task-open::codex::sess-open"]')
    expect(window.document.querySelector('[role="dialog"]')).toBeNull()
    expect(setGanttCompletion).toHaveBeenCalledTimes(3)
    expect(setGanttCompletion).toHaveBeenLastCalledWith(
      expect.objectContaining({
        taskKey: 'task-open',
        previous: 'local',
        confirmed: false
      })
    )
    expect(host.textContent).toContain('已重新打开任务')

    // 5. Dashboard tab off-window subtask completion uses setSubtaskCompletion and refreshes dashboard
    await click('[data-mobile-nav-tab="dashboard"]')
    await click('[data-mobile-dashboard-dim-tab="subtask"]')
    const callsBefore = mockApi.getDashboardSnapshot.mock.calls.length
    await click('[data-mobile-subtask-complete="off-window-task"]')
    expect(setSubtaskCompletion).toHaveBeenCalledWith({
      taskKey: 'off-window-task',
      completed: true
    })
    expect(host.textContent).toContain('已标记完成')
    expect(mockApi.getDashboardSnapshot.mock.calls.length).toBeGreaterThan(callsBefore)
  })

  it('exposes Mark Completed and Reopen Task actions in MobileTaskDetailSheet aligned with Mac completion state', async () => {
    vi.stubGlobal('api', { inspectSubtaskDelivery: vi.fn(async () => null) })
    const onToggleCompletion = vi.fn(async () => true)
    const onClose = vi.fn()

    const openRow = {
      rowId: 'r1',
      taskKey: 'k1',
      taskTitle: '开放任务',
      projectName: 'calcode',
      status: 'answered',
      bindingSource: 'manual',
      tool: 'codex',
      sessionId: 's1',
      plannedBlocks: [],
      turns: []
    }

    await act(async () =>
      root.render(
        createElement(MobileTaskDetailSheet, {
          target: { row: openRow },
          view: 'calendar',
          isReadOnly: false,
          onClose,
          onSchedule: vi.fn(),
          onUnschedule: vi.fn(),
          onShowInView: vi.fn(),
          onOpenSession: vi.fn(),
          onTriggerNow: vi.fn(),
          onStopTask: vi.fn(),
          onToggleCompletion,
          onRescheduleEvent: vi.fn(),
          onSendFollowup: vi.fn()
        })
      )
    )
    expect(window.document.body.textContent).toContain('标记完成')
    await click('[data-mobile-detail-complete]')
    expect(onToggleCompletion).toHaveBeenCalledWith(openRow)
    expect(onClose).toHaveBeenCalledTimes(1)

    // Locally completed task shows 重新打开任务 and keeps sheet open after reopening
    const localDoneRow = { ...openRow, status: 'completed', completion: 'local' }
    await act(async () =>
      root.render(
        createElement(MobileTaskDetailSheet, {
          target: { row: localDoneRow },
          view: 'calendar',
          isReadOnly: false,
          onClose,
          onSchedule: vi.fn(),
          onUnschedule: vi.fn(),
          onShowInView: vi.fn(),
          onOpenSession: vi.fn(),
          onTriggerNow: vi.fn(),
          onStopTask: vi.fn(),
          onToggleCompletion,
          onRescheduleEvent: vi.fn(),
          onSendFollowup: vi.fn()
        })
      )
    )
    expect(window.document.body.textContent).toContain('重新打开任务')
    await click('[data-mobile-detail-complete]')
    expect(onToggleCompletion).toHaveBeenLastCalledWith(localDoneRow)
    expect(onClose).toHaveBeenCalledTimes(1)

    // Native archived task shows desktop guidance instead of local reopen button
    const nativeDoneRow = { ...openRow, status: 'completed', completion: 'native' }
    await act(async () =>
      root.render(
        createElement(MobileTaskDetailSheet, {
          target: { row: nativeDoneRow },
          view: 'calendar',
          isReadOnly: false,
          onClose,
          onSchedule: vi.fn(),
          onUnschedule: vi.fn(),
          onShowInView: vi.fn(),
          onOpenSession: vi.fn(),
          onTriggerNow: vi.fn(),
          onStopTask: vi.fn(),
          onToggleCompletion,
          onRescheduleEvent: vi.fn(),
          onSendFollowup: vi.fn()
        })
      )
    )
    expect(window.document.querySelector('[data-mobile-detail-complete]')).toBeNull()
    expect(window.document.body.textContent).toContain('请在原生客户端恢复该会话后刷新')

    // Event-only task (no board row) invokes onToggleEventCompletion
    const onToggleEventCompletion = vi.fn(async () => true)
    const standaloneEvent = {
      eventId: 'ev-standalone',
      baseEventId: 'ev-standalone',
      title: '纯日程任务',
      projectName: 'calcode',
      calendarName: 'Work',
      calendarType: 'local',
      startAt: FIXED_NOW,
      endAt: FIXED_NOW + 3600_000,
      allDay: false,
      notes: '',
      isRecurring: false,
      isReadOnly: false
    }
    await act(async () =>
      root.render(
        createElement(MobileTaskDetailSheet, {
          target: { row: null, event: standaloneEvent, automation: null },
          view: 'calendar',
          isReadOnly: false,
          onClose,
          onSchedule: vi.fn(),
          onUnschedule: vi.fn(),
          onShowInView: vi.fn(),
          onOpenSession: vi.fn(),
          onTriggerNow: vi.fn(),
          onStopTask: vi.fn(),
          onToggleCompletion,
          onToggleEventCompletion,
          onRescheduleEvent: vi.fn(),
          onSendFollowup: vi.fn()
        })
      )
    )
    expect(window.document.body.textContent).toContain('标记完成')
    await click('[data-mobile-detail-complete]')
    expect(onToggleEventCompletion).toHaveBeenCalledWith(standaloneEvent, null)
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('rolls over compact token formatting cleanly from K to M and from M to B', () => {
    expect(formatTokensCompact(0)).toBe('0')
    expect(formatTokensCompact(999)).toBe('999')
    expect(formatTokensCompact(1_000)).toBe('1K')
    expect(formatTokensCompact(999_499)).toBe('999K')
    expect(formatTokensCompact(999_500)).toBe('1.0M')
    expect(formatTokensCompact(1_000_000)).toBe('1.0M')
    expect(formatTokensCompact(999_949_999)).toBe('999.9M')
    expect(formatTokensCompact(999_950_000)).toBe('1.00B')
    expect(formatTokensCompact(1_000_000_000)).toBe('1.00B')
    expect(formatTokensCompact(2_171_500_000)).toBe('2.17B')
    expect(formatTokensCompact(2_126_400_000)).toBe('2.13B')
  })
})
