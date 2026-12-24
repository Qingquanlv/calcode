import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference, t } from '../src/shared/i18n'
import type { DashboardSnapshot, GanttRow } from '../src/shared/types'
import { reviewTotals } from '../src/shared/review-totals'
import { appendChatDraft } from '../src/renderer/src/utils/chat-draft'
import { filterDashboardSubtasks } from '../src/renderer/src/utils/dashboard-subtasks'
import {
  buildDashboardLocalReview,
  buildKpiDiagnosisPrompt,
  buildReviewHandoffPrompt,
  buildReviewRecommendationsHandoffPrompt,
  scopeDashboard
} from '../src/renderer/src/utils/dashboard-review'
import { extractReviewRecommendations } from '../src/shared/review-recommendations'

const row: GanttRow = {
  rowId: 'one', taskKey: 'a', projectName: 'Demo', taskTitle: 'First',
  tool: 'codex', sessionId: 'session-a', sessionTitle: 'Private title', bindingSource: 'manual',
  startedAt: 0, endedAt: null, status: 'questioning',
  plannedBlocks: [{ eventId: 'p', calendarName: 'Demo', startAt: 0, endAt: 300_000 }],
  turns: [{
    turnIndex: 0, userSentAt: 0, assistantReplyAt: 120_000, blueEndAt: 130_000,
    userText: 'Private question', assistantText: 'Private answer', userPreview: '', assistantPreview: '',
    isQuestioningBack: true
  }]
}

afterEach(() => setLanguagePreference('zh-CN'))

describe('review totals', () => {
  it('uses task and tool/session identities for generated reports too', () => {
    const item = { taskKey: 'a', tool: 'codex' as const, sessionId: 'x', activeMs: 500 }
    expect(reviewTotals([item, { ...item, sessionId: 'y' }, { ...item, taskKey: 'b' }]))
      .toEqual({ taskCount: 2, sessionCount: 2, activeMs: 1000 })
  })
})

const sampleDashboardSnapshot: DashboardSnapshot = {
  range: 'week',
  rangeLabel: '本周',
  prevLabel: '较上周',
  startAt: 0,
  endAt: 7 * 86_400_000,
  generatedAt: 300_000,
  summary: {
    prevStartAt: -7 * 86_400_000,
    prevEndAt: -1,
    targets: {
      taskDelivery: 5, taskOnTimePct: 85, taskMedianCycleHours: 43.2, cycleInDays: true,
      subtaskDelivery: 20, subtaskAvgMin: 60, subtaskConcurrencyMin: 2,
      subtaskConcurrencyMax: 4.5, costBudgetUsd: 60
    },
    taskOnTimeDone: 0,
    taskTotalCycleMs: 0,
    subDone: 1,
    subActiveCount: 2,
    subTotalDurMs: 6_900_000,
    avgTokensPerSubtask: 600_000,
    totalCostUsd: 1.8
  },
  taskKpis: [
    { id: 'task-delivered', title: '① 任务交付', bigVal: '2', unit: '项', deltaText: '+1', deltaGood: true, passed: false, sub: '目标 ≥5 · 已完成 2' }
  ],
  subtaskKpis: [
    { id: 'subtask-delivered', title: '④ 子任务交付', bigVal: '3', unit: '项', deltaText: '+2', deltaGood: true, passed: true, sub: '已完成 3 · 进行中 2' }
  ],
  tokenKpis: [
    { id: 'tokens-total', title: '⑦ 总 Token 消耗', bigVal: '1.2M', deltaText: '+10%', deltaGood: null, passed: null, sub: '估算 $1.80' }
  ],
  tasks: [
    {
      id: 't1',
      name: 'CalCode',
      status: 'in_progress',
      onTime: false,
      health: 65,
      cycleMs: 7_200_000,
      doneSubtasks: 1,
      totalSubtasks: 2,
      inProgSubtasks: 1,
      todoSubtasks: 0,
      plannedMs: 7_200_000,
      actualAiMs: 3_600_000,
      actualSpanMs: 7_200_000,
      totalTokens: 1_200_000,
      estimatedCostUsd: 1.8,
      tokenEstimated: false,
      commits: 4,
      lastActiveAt: 280_000,
      risks: ['反问阻塞']
    }
  ],
  subtasks: [
    {
      taskKey: 'sub-1',
      taskGroupName: 'CalCode',
      title: 'Inline review | ![bad](https://example.org)',
      status: 'questioning',
      tool: 'codex',
      sessionId: 'sess-1',
      rowId: 'row-1',
      plannedMs: 3_600_000,
      plannedEndAt: 200_000,
      startedAt: 60_000,
      endedAt: null,
      completedAt: null,
      aiMs: 1_800_000,
      waitMs: 2_400_000,
      askMs: 900_000,
      turns: 6,
      overdueMs: 600_000,
      totalTokens: 800_000,
      estimatedCostUsd: 1.2,
      tokenEstimated: false,
      isManuallyCompleted: false
    },
    {
      taskKey: 'sub-2',
      taskGroupName: 'CalCode',
      title: 'Finish dashboard KPI cards',
      status: 'completed',
      tool: 'claude-code',
      sessionId: 'sess-2',
      rowId: 'row-2',
      plannedMs: 3_600_000,
      plannedEndAt: 250_000,
      startedAt: 10_000,
      endedAt: 180_000,
      completedAt: 180_000,
      aiMs: 1_800_000,
      waitMs: 0,
      askMs: 0,
      turns: 2,
      overdueMs: 0,
      totalTokens: 400_000,
      estimatedCostUsd: 0.6,
      tokenEstimated: false,
      isManuallyCompleted: false
    }
  ],
  agents: [],
  trend: [],
  flow: {
    aiMs: 3_600_000,
    waitMs: 2_400_000,
    askMs: 900_000,
    flowEfficiencyPct: 52,
    p50HumanLatencyMs: 1_200_000,
    peakAgentConcurrency: 3,
    lowTurnPassRatePct: 60
  },
  tokenBreakdown: {
    inputTokens: 900_000,
    outputTokens: 300_000,
    cachedTokens: 200_000,
    totalTokens: 1_200_000,
    inputSharePct: 75,
    outputSharePct: 25,
    cacheHitPct: 22,
    cacheSavedUsd: 0.25,
    hasEstimated: false
  },
  automation: { created: 1, missed: 0, failed: 0, pending: 0, successRatePct: 100 }
}

describe('dashboard inline review & main chat handoff', () => {
  it('uses the exact selected task for review and chat, including the unnamed group', () => {
    const [task] = sampleDashboardSnapshot.tasks
    const data = {
      ...sampleDashboardSnapshot,
      tasks: [{ ...task, name: '' }, { ...task, name: 'Other project', risks: ['Other risk'] }],
      subtasks: sampleDashboardSnapshot.subtasks.map(s => ({ ...s, taskGroupName: '' }))
    }
    const focused = scopeDashboard(data, '')
    const review = buildDashboardLocalReview(focused)
    expect(review.taskCount).toBe(1)
    expect(review.groups.map(g => g.name)).toEqual([''])
    expect(buildKpiDiagnosisPrompt(focused)).not.toContain('Other risk')
    expect(scopeDashboard(data, null).tasks).toHaveLength(2)
  })

  it('builds a zero-token local review from DashboardSnapshot with blocker detection and escaped Markdown', () => {
    const local = buildDashboardLocalReview(sampleDashboardSnapshot)
    expect(local).toMatchObject({
      taskCount: 1,
      subtaskCount: 2,
      completedSubtaskCount: 1,
      linkedSessionCount: 2,
      blockerCount: 1,
      reviewPendingCount: 0,
      unlinkedCount: 0
    })
    expect(local.blockers).toHaveLength(1)
    expect(local.unfinished).toHaveLength(1)
    expect(local.markdown).toContain('# 工作复盘 · 本周')
    expect(local.markdown).not.toContain('![bad]')
    expect(local.markdown).toContain('1.2M')
  })

  it('keeps the deduplicated dashboard cost in the review and Markdown when a session is shared', () => {
    const { subtasks } = sampleDashboardSnapshot
    const local = buildDashboardLocalReview({
      ...sampleDashboardSnapshot,
      subtasks: [...subtasks, { ...subtasks[0], rowId: 'row-3', taskKey: 'sub-3' }]
    })
    expect(local.subtaskCount).toBe(3)
    expect(local.linkedSessionCount).toBe(2)
    expect(local.activeAiMs).toBe(sampleDashboardSnapshot.flow.aiMs)
    expect(local.estimatedCostUsd).toBe(1.8)
    expect(local.markdown).toContain('$1.80')
  })

  it('keeps current blockers, open overdue tasks and cumulative wait separate in review and drill-down', () => {
    const [question, done] = sampleDashboardSnapshot.subtasks
    const snapshot: DashboardSnapshot = {
      ...sampleDashboardSnapshot,
      subtasks: [
        { ...done, title: 'Closed late', overdueMs: 900_000, waitMs: 3_600_000 },
        { ...question, taskKey: 'cancelled', status: 'cancelled' },
        { ...question, taskKey: 'running', status: 'answering', overdueMs: 0 },
        { ...question, taskKey: 'review', status: 'answered', overdueMs: 0 },
        { ...question, taskKey: 'late', status: 'unlinked' },
        { ...question, taskKey: 'error', status: 'error', priority: 'P2' },
        { ...question, priority: 'P0' }
      ]
    }
    const review = buildDashboardLocalReview(snapshot)
    expect(review.blockerCount).toBe(2)
    expect(review.blockers.map(s => s.taskKey)).toEqual(['sub-1', 'error'])
    expect(review.reviewPendingCount).toBe(1)
    expect(review.unfinished.map(s => s.taskKey)).toEqual(['sub-1', 'error', 'late', 'review', 'running'])
    expect(filterDashboardSubtasks(snapshot, 'open')).toEqual(review.unfinished)
    expect(filterDashboardSubtasks(snapshot, 'overdue').map(s => s.taskKey)).toEqual(['sub-1', 'error', 'late'])
    expect(filterDashboardSubtasks(snapshot, 'answered').map(s => s.taskKey)).toEqual(['review'])
    expect(filterDashboardSubtasks(snapshot, 'all')).toHaveLength(7)
    const prompt = buildReviewHandoffPrompt('diagnose', { rangeLabel: 'Today', markdown: 'Test', snapshot })
    expect(prompt).not.toContain('Closed late')
  })

  it('puts unlinked future plans behind ongoing work and never recommends a closed task', () => {
    const [task, done] = sampleDashboardSnapshot.subtasks
    const snapshot: DashboardSnapshot = {
      ...sampleDashboardSnapshot,
      subtasks: [
        { ...task, status: 'unlinked', plannedStartAt: 500_000, overdueMs: 0, priority: 'P0' },
        { ...task, status: 'answering', taskKey: 'active', overdueMs: 0 },
        done
      ]
    }
    expect(buildDashboardLocalReview(snapshot).unfinished.map(s => s.taskKey)).toEqual(['active', 'sub-1'])
    expect(buildDashboardLocalReview({ ...snapshot, subtasks: [done] }).unfinished).toEqual([])
  })

  it('excludes cancelled subtasks from local review totals/blockers and counts all linked sessions on multi-session rows', () => {
    const { subtasks } = sampleDashboardSnapshot
    const local = buildDashboardLocalReview({
      ...sampleDashboardSnapshot,
      subtasks: [
        {
          ...subtasks[0],
          sessions: [
            { rowId: 'row-1', tool: 'codex', sessionId: 'sess-1', status: 'questioning', startedAt: 60_000, endedAt: null },
            { rowId: 'row-1b', tool: 'opencode', sessionId: 'sess-1b', status: 'answered', startedAt: 70_000, endedAt: 100_000 }
          ]
        },
        subtasks[1],
        {
          ...subtasks[0],
          taskKey: 'sub-cancelled',
          rowId: 'row-cancelled',
          title: 'Dropped subtask',
          status: 'cancelled',
          tool: 'agy',
          sessionId: 'sess-cancelled',
          overdueMs: 900_000,
          plannedMs: 7_200_000,
          aiMs: 3_600_000
        }
      ]
    })
    // Cancelled subtask excluded from counts, durations, blockers, and sessions
    expect(local.subtaskCount).toBe(2)
    expect(local.plannedMs).toBe(7_200_000)
    expect(local.activeAiMs).toBe(3_600_000)
    expect(local.blockers.map((b) => b.taskKey)).toEqual(['sub-1'])
    // Counts codex:sess-1 + opencode:sess-1b + claude-code:sess-2 = 3 unique linked sessions
    expect(local.linkedSessionCount).toBe(3)
  })

  it('appends a KPI diagnosis as a new paragraph without changing the unsent draft', () => {
    const draft = '请先核对周五上线清单'
    const prompt = buildKpiDiagnosisPrompt(sampleDashboardSnapshot, {
      id: 'task_ontime', title: '② 任务按时率', bigVal: '85%', deltaText: '+5%',
      deltaGood: true, passed: true, sub: '目标 ≥85% · 子任务全按期完结 17/20 项'
    })
    expect(appendChatDraft(draft, prompt)).toBe(`${draft}\n\n${prompt}`)
    expect(appendChatDraft(`  ${draft}  \n`, prompt)).toBe(`  ${draft}  \n\n${prompt}`)
    expect(appendChatDraft(`${draft}\n\n`, prompt)).toBe(`${draft}\n\n${prompt}`)
  })

  it('fills a blank composer directly and keeps the first prompt on a second handoff', () => {
    const first = buildKpiDiagnosisPrompt(sampleDashboardSnapshot, sampleDashboardSnapshot.taskKpis[0])
    const second = buildKpiDiagnosisPrompt(sampleDashboardSnapshot, sampleDashboardSnapshot.subtaskKpis[0])
    expect(appendChatDraft('', first)).toBe(first)
    expect(appendChatDraft('  \n', first)).toBe(first)
    expect(appendChatDraft(first, second)).toBe(`${first}\n\n${second}`)
  })

  it('builds focused and whole-dashboard KPI diagnosis prompts and review handoff prompts', () => {
    const focused = buildKpiDiagnosisPrompt(sampleDashboardSnapshot, sampleDashboardSnapshot.taskKpis[0])
    expect(focused).toContain('① 任务交付')
    expect(focused).toContain('流效率 52%')

    const overall = buildKpiDiagnosisPrompt(sampleDashboardSnapshot)
    expect(overall).toContain('④ 子任务交付')
    expect(overall).toContain('⑦ 总 Token 消耗')
    expect(overall).toContain('峰值并行 3')

    const local = buildDashboardLocalReview(sampleDashboardSnapshot)
    const ask = buildReviewHandoffPrompt('ask', {
      rangeLabel: '本周',
      markdown: local.markdown,
      snapshot: sampleDashboardSnapshot
    })
    expect(ask).toContain('提炼最值得关注的 3 个结论')

    const diagnose = buildReviewHandoffPrompt('diagnose', {
      rangeLabel: 'AI 今日日报',
      markdown: '日报内容',
      snapshot: sampleDashboardSnapshot
    })
    expect(diagnose).toContain('AI 今日日报')
    expect(diagnose).toContain('当前看板（本周）的重点异常与阻塞任务')

    const retroMd = [
      '### 1. 效率诊断',
      '| 任务 | 状态 |',
      '| --- | --- |',
      '| 巨大明细表行 | 已完成 |',
      '',
      '### 2. 摩擦成本账本',
      '| 摩擦类型（系统缺陷） | 量化损耗 | 典型触发点 | 对应改造层 |',
      '| --- | --- | --- | --- |',
      '| 并发超载 | 13h | 峰值 5 并行 | 排期节拍护栏 |',
      '',
      '### 3. 提效改进实验',
      '1. **[节拍]** 并行上限控在 3 项，上下午各设 20m 集中验收窗，目标流效率 ≥ 50%。',
      '2. **[环境]** 报错/认证异常 2 轮内即熔断，不继续在失效会话上续聊。'
    ].join('\n')

    expect(extractReviewRecommendations(retroMd)).toContain('并行上限控在 3 项')
    expect(extractReviewRecommendations(retroMd)).not.toContain('巨大明细表行')

    const recPrompt = buildReviewRecommendationsHandoffPrompt({
      rangeLabel: 'AI 今日当前时段汇总',
      markdown: retroMd,
      snapshot: sampleDashboardSnapshot
    })
    expect(recPrompt).toContain('并行上限控在 3 项')
    expect(recPrompt).toContain('报错/认证异常 2 轮内即熔断')
    expect(recPrompt).not.toContain('巨大明细表行')
    expect(recPrompt).toContain('先查看接下来日历安排与空档')
    expect(diagnose).toContain('6 轮对话')

    const tomorrow = buildReviewHandoffPrompt('plan_tomorrow', {
      rangeLabel: 'AI 今日日报',
      markdown: '日报内容',
      snapshot: sampleDashboardSnapshot
    })
    expect(tomorrow).toContain('明天的日历空档')
    expect(tomorrow).toContain('当前看板（本周）的未完成任务')
    expect(tomorrow).toContain('当前看板时段的并发度')
    expect(tomorrow).not.toContain('今天实际并发度')
    expect(tomorrow).toContain('峰值 3')
    expect(tomorrow).toContain('52%')
  })

  it('distinguishes current status from period delivery and keeps review collapsed in both languages', async () => {
    const { DashboardInlineReview } = await vi.importActual<{
      DashboardInlineReview: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ReviewDrawer')
    const render = () =>
      renderToStaticMarkup(
        createElement(DashboardInlineReview, {
          snapshot: {
            ...sampleDashboardSnapshot,
            summary: { ...sampleDashboardSnapshot.summary, subDone: 0 },
            subtasks: [sampleDashboardSnapshot.subtasks[0], { ...sampleDashboardSnapshot.subtasks[1], completedAt: -1 }]
          },
          now: 300_000,
          onSendToMainChat: () => {},
          onJumpToSubtask: () => {}
        })
      )
    const zh = render()
    expect(zh).toContain('aria-expanded="false"')
    expect(zh).toContain('复盘报告')
    expect(zh).toContain('查看复盘')
    expect(zh).toContain('任务完成')
    expect(zh).toContain('1 / 2')
    expect(zh).toContain('(50%)')
    expect(zh).not.toContain('标签 / 任务')
    expect(zh).toContain('期内任务交付')
    expect(zh).toContain('0 / 目标 20 项')
    expect(zh).toContain('回复反问')
    expect(zh).toContain('超期未完成')
    expect(zh).toContain('计划 / AI 活跃')
    expect(zh).toContain('2.0h / 1.0h')
    expect(zh).toContain('阻塞 / 待审')
    expect(zh).toContain('1 / 0')
    expect(zh).toContain('1.2M · $1.80')
    expect(zh).not.toContain('预算 $60')
    expect(zh).not.toContain('role="dialog"')

    setLanguagePreference('en')
    const en = render()
    expect(en).toContain('aria-expanded="false"')
    expect(en).toContain('Review report')
    expect(en).toContain('Tasks completed')
    expect(en).toContain('1 / 2')
    expect(en).toContain('Planned / AI active')
    expect(en).toContain('Blocked / review')
    expect(en).toContain('Tokens / cost')
    expect(en).toContain('Tasks delivered this period')
    expect(en).toContain('Reply to question')
    expect(en).not.toMatch(/[\u4e00-\u9fff]/)
    expect(en).not.toContain('查看复盘')
  })

  it('distinguishes empty, cancelled, finished and ongoing selections without fake spending or urgent actions', async () => {
    const { DashboardInlineReview } = await vi.importActual<{
      DashboardInlineReview: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ReviewDrawer')
    const render = (subtasks: DashboardSnapshot['subtasks'], tasks: DashboardSnapshot['tasks'] = []) =>
      renderToStaticMarkup(createElement(DashboardInlineReview, {
        snapshot: {
          ...sampleDashboardSnapshot, subtasks, tasks,
          tokenBreakdown: { ...sampleDashboardSnapshot.tokenBreakdown, totalTokens: 0 },
          summary: { ...sampleDashboardSnapshot.summary, totalCostUsd: 0 }
        },
        now: 300_000, onJumpToSubtask: vi.fn(), onInspect: vi.fn(), onClearFilters: vi.fn()
      }))
    const [task, done] = sampleDashboardSnapshot.subtasks
    expect(render([])).toContain('当前筛选范围内没有任务')
    expect(render([{ ...task, status: 'cancelled' }])).toContain('所选范围内的任务均已取消')
    const complete = render([done])
    expect(complete).toContain('当前筛选内的有效任务均已完成')
    expect(complete).toContain('无用量样本')
    expect(complete).not.toMatch(/\$0|回复反问|NaN|undefined/)
    expect(complete).not.toContain('其他智能体仍有未完成任务')
    const partial = render([done], sampleDashboardSnapshot.tasks)
    expect(partial).toContain('同一标签下，其他智能体仍有未完成任务。')
    expect(partial).toContain('清除筛选条件')
    expect(render([{ ...task, status: 'answering', overdueMs: 0 }])).toContain('查看进度')
    expect(render([{ ...task, status: 'unlinked', plannedStartAt: 500_000, overdueMs: 0 }])).toContain('尚未到计划时间')
  })

  it('keeps unmeasured usage distinct from free work in both tag lists', async () => {
    const { DashboardTasks } = await vi.importActual<{
      DashboardTasks: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/DashboardTasks')
    const html = renderToStaticMarkup(createElement(DashboardTasks, {
      tasks: [{ ...sampleDashboardSnapshot.tasks[0], totalTokens: 0, estimatedCostUsd: 0 }],
      selected: null, risksOnly: false, onSelect: vi.fn(), onRisksOnly: vi.fn()
    }))
    expect(html).toContain('无用量样本')
    expect(html).not.toContain('$0')
  })

  it('keeps Tasks toolbar free of removed review/export entries and aligns zh/en getting-started guides with real UI labels', async () => {
    const { TopToolbar } = await vi.importActual<{
      TopToolbar: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/TopToolbar')
    const toolbarProps = {
      toolFilter: ['codex'],
      toolCounts: { codex: 1 },
      statusFilter: ['answered'],
      statusCounts: { answered: 1 },
      priorityFilter: ['P1'],
      priorityCounts: { P1: 1 },
      onResetFilters: () => {},
      onToolFilterChange: () => {},
      onStatusFilterChange: () => {},
      onPriorityFilterChange: () => {},
      lastSyncedAt: 0,
      isRefreshing: false,
      warnings: [],
      onRefreshSessions: () => {}
    }

    setLanguagePreference('zh-CN')
    const zhToolbar = renderToStaticMarkup(createElement(TopToolbar, toolbarProps))
    expect(zhToolbar).not.toContain('复盘')
    expect(zhToolbar).not.toContain('当前看板')
    expect(zhToolbar).not.toContain('Markdown')

    setLanguagePreference('en')
    const enToolbar = renderToStaticMarkup(createElement(TopToolbar, toolbarProps))
    expect(enToolbar).not.toContain('Reports')
    expect(enToolbar).not.toContain('Current board')
    expect(enToolbar).not.toContain('Markdown')

    // Confirm ReviewDrawer has no one-click Markdown copy/export action
    const root = resolve(process.cwd())
    const reviewDrawerSrc = readFileSync(
      resolve(root, 'src/renderer/src/components/ReviewDrawer.tsx'),
      'utf8'
    )
    expect(reviewDrawerSrc).not.toContain('navigator.clipboard')
    expect(reviewDrawerSrc).not.toContain('writeText')

    // Verify getting-started guides match live UI labels in both locales and drop removed entries
    const readmeEn = readFileSync(resolve(root, 'README.md'), 'utf8')
    const readmeZh = readFileSync(resolve(root, 'README.zh-CN.md'), 'utf8')

    for (const stale of [
      'Tasks → Reports',
      'Current board',
      'Work Review',
      'copy the report as Markdown'
    ]) {
      expect(readmeEn).not.toContain(stale)
    }
    for (const stale of [
      '任务 → 复盘',
      '当前看板',
      '内嵌**工作复盘**',
      '复制整份 Markdown'
    ]) {
      expect(readmeZh).not.toContain(stale)
    }

    const sharedKeys = [
      '效能',
      '任务',
      '复盘报告',
      '查看复盘',
      'AI 昨日日报',
      'AI 今日当前时段汇总',
      'AI 近 7 天周报',
      '生成 AI 复盘',
      '重新生成',
      '报告来源',
      '将参考建议带入主会话'
    ] as const

    setLanguagePreference('zh-CN')
    for (const key of sharedKeys) {
      expect(readmeZh, `README.zh-CN.md should document UI label "${key}"`).toContain(t(key))
    }

    setLanguagePreference('en')
    for (const key of sharedKeys) {
      expect(readmeEn, `README.md should document UI label "${t(key)}"`).toContain(t(key))
    }
  })
})
