import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { BoardSnapshot, GanttRow, SessionRuntimeState, SessionTurn, ToolType } from '../src/shared/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  AnalyticsService,
  computeDashboardRangeBounds,
  computeIntervalConcurrency,
  MAX_CUSTOM_RANGE_DAYS
} from '../src/main/services/analytics-service'
import { SettingsStore } from '../src/main/services/settings-store'
import { buildTokenUsage } from '../src/main/services/token-pricing'

function makeRow(partial: Partial<GanttRow> & { rowId: string; taskKey: string; projectName: string; taskTitle: string }): GanttRow {
  return {
    plannedBlocks: [],
    tool: 'codex',
    sessionId: `sess-${partial.rowId}`,
    sessionTitle: partial.taskTitle,
    bindingSource: 'manual',
    status: 'completed',
    startedAt: null,
    endedAt: null,
    turns: [],
    ...partial
  }
}

describe('computeIntervalConcurrency', () => {
  it('computes accurate sweep-line average and peak concurrency across overlapping intervals', () => {
    // [0, 10] and [5, 15]: total = 20, union = 15 -> avg = 1.33, peak = 2
    const res = computeIntervalConcurrency([
      { start: 0, end: 10 },
      { start: 5, end: 15 }
    ])
    expect(res.peakConcurrency).toBe(2)
    expect(res.unionMs).toBe(15)
    expect(res.totalMs).toBe(20)
    expect(res.avgConcurrency).toBeCloseTo(1.33, 2)
  })
})

describe('AnalyticsService', () => {
  it('compares whole local dates across both clock changes', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles')
    try {
      for (const [month, day] of [[2, 8], [10, 1]]) {
        const date = (offset: number) => +new Date(2026, month, day + offset)
        const week = computeDashboardRangeBounds('week', date(0))
        expect(week.endAt + 1).toBe(date(1))
        expect(computeDashboardRangeBounds('today', date(1)).prevStartAt).toBe(date(0))
        const selection = computeDashboardRangeBounds('custom', date(1), date(-29), date(1))
        expect(selection.startAt).toBe(date(-29))
        expect(selection.endAt + 1).toBe(date(2))
        const next = computeDashboardRangeBounds('custom', date(2), date(1), date(2))
        expect(next.prevStartAt).toBe(date(-1))
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('queries contiguous board windows through the last instant of each selected day', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = +new Date(2026, 11, 16, 11)
    const getBoard = vi.fn(async () => ({ rows: [], warnings: [], lastSyncedAt: now }))
    try {
      const service = new AnalyticsService({ cache, getBoard, getSessionRuntimeState: async () => null })
      const snapshot = await service.getDashboardSnapshot({ range: 'custom', now, customStartAt: now, customEndAt: now })
      expect(getBoard).toHaveBeenCalledWith(+new Date(2026, 11, 16), +new Date(2026, 11, 17))
      expect(getBoard).toHaveBeenCalledWith(+new Date(2026, 11, 15), +new Date(2026, 11, 16))
      expect(snapshot.summary).toMatchObject({
        prevStartAt: +new Date(2026, 11, 15),
        prevEndAt: +new Date(2026, 11, 16) - 1,
        targets: { cycleInDays: false, costBudgetUsd: 15 },
        subDone: 0,
        subActiveCount: 0,
        avgTokensPerSubtask: 0,
        totalCostUsd: 0
      })
      for (const item of [...snapshot.taskKpis, ...snapshot.subtaskKpis, ...snapshot.tokenKpis]) {
        expect(item).toMatchObject({ bigVal: '—', passed: null, deltaText: '—', deltaGood: null })
      }
    } finally {
      cache.close()
    }
  })

  it('counts Git commits on the selected dates and distinguishes cached ranges with the same start', async () => {
    const cache = new AppCacheDb(':memory:')
    const cwd = mkdtempSync(join(tmpdir(), 'calcode-analytics-'))
    const start = +new Date(2026, 10, 1)
    const next = +new Date(2026, 10, 2)
    const now = +new Date(2026, 10, 4)
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd })
      for (const ms of [start - 1000, start, next - 1000, next, now]) {
        const date = new Date(ms).toISOString()
        execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
          'commit', '--allow-empty', '--no-gpg-sign', '-qm', date], {
          cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }
        })
      }
      cache.upsertProjectByPath(cwd, 'Example')
      const rows = [makeRow({ rowId: 'r1', taskKey: 't1', projectName: 'Example', taskTitle: 'Test' })]
      const service = new AnalyticsService({
        cache, getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async () => null
      })
      const query = { range: 'custom' as const, now, customStartAt: start }
      const day = await service.getDashboardSnapshot({ ...query, customEndAt: start })
      expect(day.tasks[0].commits).toBe(2)
      const both = await service.getDashboardSnapshot({ ...query, customEndAt: next })
      expect(both.tasks[0].commits).toBe(3)
    } finally {
      cache.close()
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('separates unnamed groups from real project names matching their translated label', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = Date.now()
    const rows = ['', '未分类任务', 'Uncategorized tasks'].map((projectName, index) => makeRow({
      rowId: String(index), taskKey: String(index), projectName, taskTitle: 'Task',
      plannedBlocks: [{ eventId: String(index), startAt: now, endAt: now + 1000, calendarName: 'Test' }]
    }))
    const service = new AnalyticsService({
      cache,
      getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
      getSessionRuntimeState: async () => null,
      countCommits: async () => null
    })
    try {
      const all = await service.getDashboardSnapshot({ range: 'today', now })
      expect(all.tasks).toHaveLength(3)
      const group = await service.getDashboardSnapshot({ range: 'today', now, taskGroupName: '' })
      expect(group.subtasks.map(item => item.taskGroupName)).toEqual([''])
    } finally {
      cache.close()
    }
  })

  it('computes 3x3 KPIs, deduplicates 1:N sessions by taskKey, aggregates real tokens, and respects unified gantt_completions', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime()
    const base = new Date(2026, 11, 19, 10, 0, 0).getTime()

    // Task A ("proj-alpha"): 2 subtasks, both completed on time; Subtask 1 has 1:N binding (2 rows same taskKey)
    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r1',
        taskKey: 'proj-alpha::sub1',
        projectName: 'proj-alpha',
        taskTitle: 'sub1',
        tool: 'codex',
        sessionId: 's1',
        status: 'completed',
        plannedBlocks: [{ eventId: 'e1', startAt: base, endAt: base + 2 * 3600_000, calendarName: '个人' }],
        startedAt: base,
        endedAt: base + 3600_000,
        turns: [
          {
            turnIndex: 0,
            userSentAt: base,
            assistantReplyAt: base + 30 * 60_000,
            blueEndAt: base + 40 * 60_000,
            userPreview: 'u1',
            assistantPreview: 'a1',
            userText: 'u1',
            assistantText: 'a1',
            isQuestioningBack: false
          }
        ]
      }),
      makeRow({
        rowId: 'r1b',
        taskKey: 'proj-alpha::sub1',
        projectName: 'proj-alpha',
        taskTitle: 'sub1',
        tool: 'claude-code',
        sessionId: 's1b',
        status: 'completed',
        plannedBlocks: [{ eventId: 'e1', startAt: base, endAt: base + 2 * 3600_000, calendarName: '个人' }],
        startedAt: base + 15 * 60_000,
        endedAt: base + 45 * 60_000,
        turns: [
          {
            turnIndex: 0,
            userSentAt: base + 15 * 60_000,
            assistantReplyAt: base + 45 * 60_000,
            blueEndAt: base + 45 * 60_000,
            userPreview: 'u2',
            assistantPreview: 'a2',
            userText: 'u2',
            assistantText: 'a2',
            isQuestioningBack: false
          }
        ]
      }),
      // Subtask 2 of proj-alpha is answered (not archived), manually marked completed via gantt_completions!
      makeRow({
        rowId: 'r2',
        taskKey: 'proj-alpha::sub2',
        projectName: 'proj-alpha',
        taskTitle: 'sub2',
        tool: 'opencode',
        sessionId: 's2',
        status: 'answered',
        plannedBlocks: [{ eventId: 'e2', startAt: base, endAt: base + 3 * 3600_000, calendarName: '个人' }],
        startedAt: base + 60 * 60_000,
        endedAt: base + 90 * 60_000,
        turns: [
          {
            turnIndex: 0,
            userSentAt: base + 60 * 60_000,
            assistantReplyAt: base + 90 * 60_000,
            blueEndAt: base + 90 * 60_000,
            userPreview: 'u3',
            assistantPreview: 'a3',
            userText: 'u3',
            assistantText: 'a3',
            isQuestioningBack: false
          }
        ]
      }),
      // Task B ("proj-beta"): 1 subtask still questioning (in_progress)
      makeRow({
        rowId: 'r3',
        taskKey: 'proj-beta::sub3',
        projectName: 'proj-beta',
        taskTitle: 'sub3',
        tool: 'codex',
        sessionId: 's3',
        status: 'questioning',
        plannedBlocks: [{ eventId: 'e3', startAt: base, endAt: base + 3600_000, calendarName: '个人' }],
        startedAt: base + 10 * 60_000,
        endedAt: base + 25 * 60_000,
        turns: [
          {
            turnIndex: 0,
            userSentAt: base + 10 * 60_000,
            assistantReplyAt: base + 25 * 60_000,
            blueEndAt: base + 35 * 60_000,
            userPreview: 'u4',
            assistantPreview: 'a4?',
            userText: 'u4',
            assistantText: 'a4?',
            isQuestioningBack: true
          }
        ]
      })
    ]

    cache.upsertCalendarTasks([{
      taskKey: 'proj-alpha::sub2',
      projectName: 'proj-alpha',
      taskTitle: 'sub2',
      plannedBlocks: [{ eventId: 'e2', startAt: base, endAt: base + 3 * 3600_000, calendarName: '个人' }],
      updatedAt: base
    }])
    cache.setLocalCompletion('proj-alpha::sub2', 'opencode', 's2', base + 100 * 60_000)

    const tokenStates = new Map<string, SessionRuntimeState>([
      [
        'codex:s1',
        {
          tool: 'codex',
          sessionId: 's1',
          title: 'sub1',
          status: 'completed',
          startedAt: base,
          endedAt: base + 3600_000,
          lastMessageTs: base + 3600_000,
          turns: rows[0].turns,
          tokenUsage: buildTokenUsage('codex', 400_000, 50_000, 200_000, { isEstimated: false })
        }
      ],
      [
        'claude-code:s1b',
        {
          tool: 'claude-code',
          sessionId: 's1b',
          title: 'sub1',
          status: 'completed',
          startedAt: base + 15 * 60_000,
          endedAt: base + 45 * 60_000,
          lastMessageTs: base + 45 * 60_000,
          turns: rows[1].turns,
          tokenUsage: buildTokenUsage('claude-code', 300_000, 40_000, 150_000, { isEstimated: false })
        }
      ],
      [
        'opencode:s2',
        {
          tool: 'opencode',
          sessionId: 's2',
          title: 'sub2',
          status: 'answered',
          startedAt: base + 60 * 60_000,
          endedAt: base + 90 * 60_000,
          lastMessageTs: base + 90 * 60_000,
          turns: rows[2].turns,
          tokenUsage: buildTokenUsage('opencode', 200_000, 20_000, 100_000, { isEstimated: false })
        }
      ],
      [
        'codex:s3',
        {
          tool: 'codex',
          sessionId: 's3',
          title: 'sub3',
          status: 'questioning',
          startedAt: base + 10 * 60_000,
          endedAt: base + 25 * 60_000,
          lastMessageTs: base + 25 * 60_000,
          turns: rows[3].turns,
          tokenUsage: buildTokenUsage('codex', 100_000, 10_000, 50_000, { isEstimated: false })
        }
      ]
    ])

    const service = new AnalyticsService({
      cache,
      getBoard: async (ws): Promise<BoardSnapshot> => ({
        rows: ws >= new Date(2026, 11, 19, 0, 0, 0).getTime() ? rows : [],
        warnings: [],
        lastSyncedAt: now
      }),
      getSessionRuntimeState: async (tool: ToolType, sessionId: string) =>
        tokenStates.get(`${tool}:${sessionId}`) ?? null,
      countCommits: async () => null,
      now: () => now
    })

    const snap = await service.getDashboardSnapshot({ range: 'today', now })

    // 3 rows x 3 KPI cards
    expect(snap.taskKpis).toHaveLength(3)
    expect(snap.subtaskKpis).toHaveLength(3)
    expect(snap.tokenKpis).toHaveLength(3)

    // proj-alpha has 2 deduped subtasks (sub1 + sub2), both completed on time -> 1 completed task, 100% on time
    expect(snap.taskKpis[0].bigVal).toBe('1 项')
    expect(snap.taskKpis[1].bigVal).toBe('100.0%')
    expect(snap.summary).toMatchObject({
      taskOnTimeDone: 1,
      taskTotalCycleMs: 100 * 60_000,
      subActiveCount: 3,
      // sub1 (30m + 30m AI) + sub2 (30m AI; locally completed at base+100m, must not accrue post-completion wait) + sub3 (15m AI; >4h gap excluded)
      subTotalDurMs: 105 * 60_000,
      avgTokensPerSubtask: 373_333
    })

    // Deduplicated subtasks: 3 total (sub1, sub2, sub3), NOT 4!
    expect(snap.subtasks).toHaveLength(3)
    expect(snap.subtaskKpis[0].bigVal).toBe('2 项')

    // Total real tokens = 450k + 340k + 220k + 110k = 1,120,000 -> 1.1M
    expect(snap.tokenBreakdown.totalTokens).toBe(1_120_000)
    expect(snap.tokenBreakdown.cacheHitPct).toBe(50)
    expect(snap.tokenKpis[0].bigVal).toBe('1.1M')

    // Overlapping intervals [base, base+30m], [base+15m, base+45m], [base+10m, base+25m] -> peak 3
    expect(snap.flow.peakAgentConcurrency).toBe(3)

    // Agent benchmark matrix includes codex with 2 sessions (s1 + s3)
    const codexRow = snap.agents.find((a) => a.tool === 'codex')
    expect(codexRow?.sessions).toBe(2)
    expect(codexRow?.totalTokens).toBe(560_000)

    const filtered = await service.getDashboardSnapshot({ range: 'today', now, taskGroupName: 'proj-beta' })
    expect(filtered.summary).toMatchObject({
      taskOnTimeDone: 0,
      taskTotalCycleMs: 0,
      subActiveCount: 1,
      subTotalDurMs: 15 * 60_000,
      avgTokensPerSubtask: 110_000
    })

    // A session referenced by another subtask still contributes to the total only once.
    rows.push({ ...rows[0], rowId: 'r4', taskKey: 'proj-alpha::shared' })
    const shared = await service.getDashboardSnapshot({ range: 'today', now })
    expect(shared.subtasks).toHaveLength(4)
    expect(shared.summary.totalCostUsd).toBeGreaterThan(0)
    expect(shared.summary.totalCostUsd).toBe(snap.summary.totalCostUsd)
    expect(shared.tokenBreakdown.totalTokens).toBe(snap.tokenBreakdown.totalTokens)
    cache.close()
  })

  it('computes dynamic custom date range bounds, enforces max 31 days, and scales previous period equally', () => {
    const now = new Date(2026, 11, 19, 15, 0, 0).getTime()
    const DAY = 24 * 3600_000

    // 1. 5-day custom window (12/15 ~ 12/19) -> prev period is 12/10 ~ 12/14
    const start5 = new Date(2026, 11, 15, 10, 0, 0).getTime()
    const end5 = new Date(2026, 11, 19, 12, 0, 0).getTime()
    const b5 = computeDashboardRangeBounds('custom', now, start5, end5)
    expect(b5.rangeLabel).toBe('12/15–12/19')
    expect(b5.prevLabel).toBe('较前5天')
    expect(Math.round((b5.endAt - b5.startAt + 1) / DAY)).toBe(5)
    expect(Math.round((b5.prevEndAt - b5.prevStartAt + 1) / DAY)).toBe(5)
    expect(b5.prevEndAt).toBe(b5.startAt - 1)

    // 2. Oversized 60-day range is clamped to MAX_CUSTOM_RANGE_DAYS (31 days)
    const start60 = new Date(2026, 9, 20, 0, 0, 0).getTime()
    const bClamped = computeDashboardRangeBounds('custom', now, start60, end5)
    expect(Math.round((bClamped.endAt - bClamped.startAt + 1) / DAY)).toBe(MAX_CUSTOM_RANGE_DAYS)
    expect(bClamped.prevLabel).toBe(`较前${MAX_CUSTOM_RANGE_DAYS}天`)
  })

  it('attributes multi-day session tokens strictly to the active window and bounds unreplied turns in concurrency and duration', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = new Date(2026, 11, 20, 20, 0, 0).getTime()
    const yesterday = new Date(2026, 11, 19, 14, 0, 0).getTime()
    const todayMorning = new Date(2026, 11, 20, 10, 0, 0).getTime()

    // Simulate a 5-day Codex session with 60 historical unreplied turns + 1.12B prior tokens + 136M today tokens
    const turns: SessionTurn[] = Array.from({ length: 60 }, (_, idx) => ({
      turnIndex: idx,
      userSentAt: yesterday + idx * 60_000,
      assistantReplyAt: null,
      blueEndAt: null,
      userPreview: `u-${idx}`,
      assistantPreview: '',
      userText: `u-${idx}`,
      assistantText: '',
      isQuestioningBack: false
    }))
    turns.push({
      turnIndex: 60,
      userSentAt: todayMorning,
      assistantReplyAt: todayMorning + 20 * 60_000,
      blueEndAt: todayMorning + 50 * 60_000,
      userPreview: 'today',
      assistantPreview: 'done',
      userText: 'today',
      assistantText: 'done',
      isQuestioningBack: false
    })

    const longRow = makeRow({
      rowId: 'r-long',
      taskKey: 'opencharmber::fda',
      projectName: 'opencharmber',
      taskTitle: 'FDA全流程优化',
      tool: 'codex',
      sessionId: 'long-sess',
      status: 'answering',
      startedAt: yesterday,
      endedAt: todayMorning + 20 * 60_000,
      lastMessageTs: todayMorning + 20 * 60_000,
      turns
    })

    const runtime: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 'long-sess',
      title: 'FDA全流程优化',
      status: 'answering',
      startedAt: yesterday,
      endedAt: todayMorning + 20 * 60_000,
      lastMessageTs: todayMorning + 20 * 60_000,
      turns,
      tokenUsage: buildTokenUsage('codex', 1_254_000_000, 1_500_000, 1_245_000_000, { isEstimated: false }),
      tokenSamples: [
        { timestamp: yesterday, inputTokens: 1_118_000_000, outputTokens: 1_370_000, cachedTokens: 1_110_000_000, totalTokens: 1_119_370_000 },
        { timestamp: todayMorning, inputTokens: 136_000_000, outputTokens: 130_000, cachedTokens: 135_000_000, totalTokens: 136_130_000 }
      ]
    }

    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows: [longRow], warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async () => runtime,
        countCommits: async () => null
      })

      const snap = await service.getDashboardSnapshot({ range: 'today', now })
      // Only today's 136.13M delta is counted — NOT the 1.25B lifetime total
      expect(snap.tokenBreakdown.totalTokens).toBe(136_130_000)
      expect(snap.tokenKpis[0].bigVal).toBe('136.1M')

      // Concurrency from a single subtask with 60 unreplied turns MUST be <= 1 (never 46x / peak 61!)
      expect(snap.flow.peakAgentConcurrency).toBe(1)
      expect(snap.subtaskKpis[2].bigVal).toBe('1.0×')

      // Active AI time today is exactly the 20m turn — not inflated by yesterday's unreplied turns
      expect(snap.subtasks[0].aiMs).toBe(20 * 60_000)
    } finally {
      cache.close()
    }
  })

  it('applies user-customized per-range dashboard targets and resets cleanly to defaults', async () => {
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache)
    const now = new Date(2026, 11, 21, 14, 0, 0).getTime()
    const base = new Date(2026, 11, 21, 10, 0, 0).getTime()
    const row = makeRow({
      rowId: 'r-done',
      taskKey: 'proj-alpha::t1',
      projectName: 'proj-alpha',
      taskTitle: 'Task 1',
      status: 'completed',
      startedAt: base,
      endedAt: base + 30 * 60_000,
      lastMessageTs: base + 30 * 60_000,
      turns: [
        {
          turnIndex: 0,
          userSentAt: base,
          assistantReplyAt: base + 30 * 60_000,
          blueEndAt: base + 30 * 60_000,
          userPreview: 'go',
          assistantPreview: 'ok',
          userText: 'go',
          assistantText: 'ok',
          isQuestioningBack: false
        }
      ]
    })

    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async (start) => ({
          rows: start >= new Date(2026, 11, 21, 0, 0, 0).getTime() ? [row] : [],
          warnings: [],
          lastSyncedAt: now
        }),
        getSessionRuntimeState: async () => null,
        countCommits: async () => null
      })

      // Default today taskDelivery target is 2 -> 1 completed task is not passed
      const before = await service.getDashboardSnapshot({ range: 'today', now })
      expect(before.summary.targets.taskDelivery).toBe(2)
      expect(before.taskKpis[0].passed).toBe(false)

      // User lowers today's taskDelivery target to 1 -> passed flips to true, week remains default (5)
      settingsStore.saveSettings({ dashboardTargets: { today: { taskDelivery: 1, costBudgetUsd: 40 } } })
      const after = await service.getDashboardSnapshot({ range: 'today', now })
      expect(after.summary.targets.taskDelivery).toBe(1)
      expect(after.summary.targets.costBudgetUsd).toBe(40)
      expect(after.taskKpis[0].passed).toBe(true)

      const week = await service.getDashboardSnapshot({ range: 'week', now })
      expect(week.summary.targets.taskDelivery).toBe(5)

      // Reset taskDelivery back to default via null
      settingsStore.saveSettings({ dashboardTargets: { today: { taskDelivery: null } } })
      const reset = await service.getDashboardSnapshot({ range: 'today', now })
      expect(reset.summary.targets.taskDelivery).toBe(2)
      expect(reset.summary.targets.costBudgetUsd).toBe(40)
    } finally {
      cache.close()
    }
  })

  it('breaks down window token usage and estimated cost by tool and model', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = new Date(2026, 11, 21, 14, 0, 0).getTime()
    const base = new Date(2026, 11, 21, 10, 0, 0).getTime()
    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r-codex',
        taskKey: 'proj-a::t1',
        projectName: 'proj-a',
        taskTitle: 'Codex task',
        tool: 'codex',
        sessionId: 's-codex',
        status: 'answered',
        startedAt: base,
        endedAt: base + 20 * 60_000,
        lastMessageTs: base + 20 * 60_000
      }),
      makeRow({
        rowId: 'r-agy',
        taskKey: 'proj-a::t2',
        projectName: 'proj-a',
        taskTitle: 'AGY task',
        tool: 'antigravity',
        sessionId: 's-agy',
        status: 'answered',
        startedAt: base,
        endedAt: base + 20 * 60_000,
        lastMessageTs: base + 20 * 60_000
      })
    ]

    const runtimes: Record<string, SessionRuntimeState> = {
      'codex:s-codex': {
        tool: 'codex',
        sessionId: 's-codex',
        title: 'Codex task',
        status: 'answered',
        startedAt: base,
        endedAt: base + 20 * 60_000,
        lastMessageTs: base + 20 * 60_000,
        turns: [],
        tokenUsage: buildTokenUsage('codex', 2_000_000, 50_000, 1_500_000, { model: 'gpt-6.3-astra', isEstimated: false }),
        tokenSamples: [
          { timestamp: base + 5 * 60_000, inputTokens: 2_000_000, outputTokens: 50_000, cachedTokens: 1_500_000, totalTokens: 2_050_000, model: 'gpt-6.3-astra' }
        ]
      },
      'antigravity:s-agy': {
        tool: 'antigravity',
        sessionId: 's-agy',
        title: 'AGY task',
        status: 'answered',
        startedAt: base,
        endedAt: base + 20 * 60_000,
        lastMessageTs: base + 20 * 60_000,
        turns: [],
        tokenUsage: buildTokenUsage('antigravity', 1_500_000, 30_000, 1_000_000, { model: 'gemini-4-neon-high', isEstimated: false }),
        tokenSamples: [
          { timestamp: base + 5 * 60_000, inputTokens: 1_000_000, outputTokens: 20_000, cachedTokens: 800_000, totalTokens: 1_020_000, model: 'gemini-4-neon-high' },
          { timestamp: base + 10 * 60_000, inputTokens: 500_000, outputTokens: 10_000, cachedTokens: 200_000, totalTokens: 510_000, model: 'gemini-4-carbon-high' }
        ]
      }
    }

    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async (start) => ({
          rows: start >= new Date(2026, 11, 21, 0, 0, 0).getTime() ? rows : [],
          warnings: [],
          lastSyncedAt: now
        }),
        getSessionRuntimeState: async (tool, id) => runtimes[`${tool}:${id}`] ?? null,
        countCommits: async () => null
      })

      const snap = await service.getDashboardSnapshot({ range: 'today', now })
      expect(snap.tokenBreakdown.byToolModel).toHaveLength(3)
      expect(snap.tokenBreakdown.byToolModel?.[0]).toMatchObject({
        tool: 'codex',
        model: 'gpt-6.3-astra',
        sessions: 1,
        totalTokens: 2_050_000,
        isEstimated: false
      })
      expect(snap.tokenBreakdown.byToolModel?.[1]).toMatchObject({
        tool: 'antigravity',
        model: 'gemini-4-neon-high',
        sessions: 1,
        totalTokens: 1_020_000
      })
      expect(snap.tokenBreakdown.byToolModel?.[2]).toMatchObject({
        tool: 'antigravity',
        model: 'gemini-4-carbon-high',
        sessions: 1,
        totalTokens: 510_000
      })
      expect(snap.tokenBreakdown.byToolModel?.every((e) => e.estimatedCostUsd > 0)).toBe(true)
    } finally {
      cache.close()
    }
  })

  it('prevents cross-period completion leakage into prev baseline and reconciles card delivery counts with metricSeries', async () => {
    const cache = new AppCacheDb(':memory:')
    const yesterday = new Date(2026, 11, 22, 10, 0, 0).getTime()
    const today = new Date(2026, 11, 23, 10, 0, 0).getTime()
    const now = new Date(2026, 11, 23, 15, 0, 0).getTime()

    // Multi-day subtask active yesterday & today, completed today at 11:00
    const deliveredTodayRow = makeRow({
      rowId: 'r-multi-day',
      taskKey: 'proj-a::multi',
      projectName: 'proj-a',
      taskTitle: 'Multi-day task',
      status: 'completed',
      startedAt: yesterday,
      endedAt: today + 60 * 60_000,
      lastMessageTs: today + 60 * 60_000,
      turns: [
        {
          turnIndex: 0,
          userSentAt: yesterday,
          assistantReplyAt: yesterday + 20 * 60_000,
          blueEndAt: yesterday + 20 * 60_000,
          userPreview: 'day1',
          assistantPreview: 'wip',
          userText: 'day1',
          assistantText: 'wip',
          isQuestioningBack: false
        },
        {
          turnIndex: 1,
          userSentAt: today,
          assistantReplyAt: today + 30 * 60_000,
          blueEndAt: today + 30 * 60_000,
          userPreview: 'day2',
          assistantPreview: 'done',
          userText: 'day2',
          assistantText: 'done',
          isQuestioningBack: false
        }
      ]
    })

    // Already completed yesterday at 18:00, but planned block overlaps today
    const completedYesterdayRow = makeRow({
      rowId: 'r-prev-done',
      taskKey: 'proj-b::done-prev',
      projectName: 'proj-b',
      taskTitle: 'Finished yesterday',
      status: 'completed',
      plannedBlocks: [{ eventId: 'e-span', startAt: yesterday, endAt: today + 2 * 3600_000, calendarName: 'Work' }],
      startedAt: yesterday,
      endedAt: yesterday + 8 * 3600_000,
      lastMessageTs: yesterday + 8 * 3600_000,
      turns: []
    })

    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({
          rows: [deliveredTodayRow, completedYesterdayRow],
          warnings: [],
          lastSyncedAt: now
        }),
        getSessionRuntimeState: async () => null,
        countCommits: async () => null,
        now: () => now
      })

      const snap = await service.getDashboardSnapshot({ range: 'today', now })
      // Only proj-a was delivered today (proj-b was delivered yesterday)
      expect(snap.summary.taskDone).toBe(1)
      expect(snap.summary.subDone).toBe(1)
      expect(snap.taskKpis[0].bigVal).toBe('1 项')
      expect(snap.subtaskKpis[0].bigVal).toBe('1 项')
      // Yesterday (prev) saw proj-b delivered (1) and proj-a still in progress (not yet completed at prevEndAt) -> 1 vs 1 = 持平
      expect(snap.taskKpis[0].deltaText).toBe('持平')
      // Today's metricSeries daily sum matches card delivery count exactly
      const seriesTaskDone = snap.metricSeries!.daily.reduce((s, b) => s + b.values.task_delivery, 0)
      const seriesSubDone = snap.metricSeries!.daily.reduce((s, b) => s + b.values.subtask_delivery, 0)
      expect(seriesTaskDone).toBe(1)
      expect(seriesSubDone).toBe(1)

      // When only proj-a exists, prev had 0 delivered and today has 1 -> delta is 新增 (not double-counted as 持平)
      const onlyMulti = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows: [deliveredTodayRow], warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async () => null,
        countCommits: async () => null,
        now: () => now
      })
      const onlySnap = await onlyMulti.getDashboardSnapshot({ range: 'today', now })
      expect(onlySnap.taskKpis[0].bigVal).toBe('1 项')
      expect(onlySnap.taskKpis[0].deltaText).toBe('新增')
      expect(onlySnap.subtaskKpis[0].deltaText).toBe('新增')
    } finally {
      cache.close()
    }
  })

  it('does not falsely mark a multi-tool task as completed when filtering by a single tool', async () => {
    const cache = new AppCacheDb(':memory:')
    const base = new Date(2026, 11, 23, 10, 0, 0).getTime()
    const now = new Date(2026, 11, 23, 14, 0, 0).getTime()
    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r-codex-done',
        taskKey: 'proj-x::sub1',
        projectName: 'proj-x',
        taskTitle: 'Codex part',
        tool: 'codex',
        sessionId: 's-codex',
        status: 'completed',
        startedAt: base,
        endedAt: base + 30 * 60_000
      }),
      makeRow({
        rowId: 'r-claude-wip',
        taskKey: 'proj-x::sub2',
        projectName: 'proj-x',
        taskTitle: 'Claude part',
        tool: 'claude-code',
        sessionId: 's-claude',
        status: 'answering',
        startedAt: base + 10 * 60_000,
        endedAt: null
      })
    ]

    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async () => null,
        countCommits: async () => null,
        now: () => now
      })

      const codexSnap = await service.getDashboardSnapshot({ range: 'today', now, tool: 'codex' })
      expect(codexSnap.tasks).toHaveLength(1)
      expect(codexSnap.tasks[0].status).toBe('in_progress')
      expect(codexSnap.taskKpis[0].bigVal).toBe('0 项')
      expect(codexSnap.subtaskKpis[0].bigVal).toBe('1 项')
    } finally {
      cache.close()
    }
  })

  it('respects stopped calendar occurrences across agents without losing their usage or cancelling other occurrences', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = +new Date(2026, 11, 23, 12)
    const block = (eventId: string) => ({ eventId, calendarName: 'Work', startAt: now - 3600_000, endAt: now - 1800_000 })
    const rows = [
      makeRow({ rowId: 'done', taskKey: 'done', projectName: 'A', taskTitle: 'Done', endedAt: now }),
      makeRow({
        rowId: 'stopped', taskKey: 'stopped', projectName: 'A', taskTitle: 'Stopped', status: 'questioning',
        tool: 'opencode', plannedBlocks: [block('stop')], startedAt: now - 3600_000
      }),
      makeRow({
        rowId: 'dropped', taskKey: 'dropped', projectName: 'B', taskTitle: 'Dropped', status: 'unlinked',
        tool: null, sessionId: null, plannedBlocks: [block('drop')]
      }),
      makeRow({
        rowId: 'ambiguous', taskKey: 'ambiguous', projectName: 'C', taskTitle: 'Ambiguous', status: 'answered',
        priority: 'P0', plannedBlocks: [block('stop'), block('other')]
      })
    ]
    try {
      for (const [eventId, runState] of [['stop', 'cancelled'], ['drop', 'dropped']] as const) {
        cache.upsertCalendarAutomation(eventId, { projectId: null, agentTool: 'opencode', createWorktree: false, autoCreateSession: false })
        cache.updateCalendarAutomationRuntime(eventId, { runState, closedAt: now - 1200_000 })
      }
      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async (tool, sessionId) => tool !== 'opencode' ? null : {
          tool, sessionId, title: 'Stopped', status: 'questioning', startedAt: now - 3600_000,
          endedAt: now - 1800_000, lastMessageTs: now - 1800_000, turns: [],
          tokenSamples: [{ timestamp: now - 1800_000, inputTokens: 100_000, outputTokens: 0, cachedTokens: 0 }]
        }
      })
      const all = await service.getDashboardSnapshot({ range: 'today', now })
      expect(all.subtasks.map(s => s.status)).toEqual(['completed', 'cancelled', 'cancelled', 'answered'])
      expect(all.subtasks[1].sessions?.[0].status).toBe('cancelled')
      expect(all.subtasks[1].overdueMs).toBe(0)
      expect(all.subtasks[2].endedAt).toBeNull()
      expect(all.subtasks[3]).toMatchObject({ priority: 'P0', plannedStartAt: now - 3600_000 })
      expect(all.tasks.map(task => task.name)).toEqual(['C', 'A'])
      expect(all.summary).toMatchObject({ taskDone: 1, taskTodo: 0, subDone: 1, subInProg: 1, subTodo: 0 })

      const codex = await service.getDashboardSnapshot({ range: 'today', now, tool: 'codex' })
      expect(codex.summary.taskDone).toBe(1)
      expect(codex.tokenKpis[1]).toMatchObject({ bigVal: '—', passed: null })

      const stopped = await service.getDashboardSnapshot({ range: 'today', now, tool: 'opencode' })
      expect(stopped.tasks).toEqual([])
      expect(stopped.subtasks).toHaveLength(1)
      expect(stopped.summary).toMatchObject({ subDone: 0, subInProg: 0, taskTodo: 0, avgTokensPerSubtask: 0 })
      expect(stopped.taskKpis[0]).toMatchObject({ passed: null, deltaText: '—' })
      expect(stopped.subtaskKpis[0]).toMatchObject({ passed: null, deltaText: '—' })
      expect(stopped.tokenBreakdown.totalTokens).toBe(100_000)
      expect(stopped.agents.find(agent => agent.tool === 'opencode')).toMatchObject({ sessions: 1, errorRate: 0 })
      expect(stopped.tokenKpis[1]).toMatchObject({ bigVal: '$0.12', passed: null })
      expect(stopped.tokenKpis[2]).toMatchObject({ bigVal: '—', deltaText: '—' })
    } finally {
      cache.close()
    }
  })

  it('keeps an unfinished sibling in the comparison window until its cancellation time', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = +new Date(2026, 11, 23, 12)
    const yesterday = +new Date(2026, 11, 22, 12)
    const stopped = makeRow({
      rowId: 'paused', taskKey: 'paused', projectName: 'A', taskTitle: 'Paused', status: 'error',
      plannedBlocks: [{ eventId: 'stop', calendarName: 'Work', startAt: yesterday, endAt: now }]
    })
    const service = new AnalyticsService({
      cache,
      getBoard: async start => ({
        rows: [stopped, makeRow({ rowId: 'done', taskKey: 'done', projectName: 'A', taskTitle: 'Done', endedAt: start + 1000 })],
        warnings: [], lastSyncedAt: now
      }),
      getSessionRuntimeState: async () => null
    })
    try {
      cache.upsertCalendarAutomation('stop', { projectId: null, agentTool: 'codex', createWorktree: false, autoCreateSession: false })
      cache.updateCalendarAutomationRuntime('stop', { runState: 'cancelled', closedAt: now })
      const snapshot = await service.getDashboardSnapshot({ range: 'today', now })
      expect(snapshot.taskKpis[0]).toMatchObject({ bigVal: '1 项', deltaText: '新增' })
      cache.updateCalendarAutomationRuntime('stop', { closedAt: snapshot.summary.prevEndAt })
      const previous = await service.getDashboardSnapshot({ range: 'today', now })
      expect(previous.taskKpis[0]).toMatchObject({ bigVal: '1 项', deltaText: '持平' })
    } finally {
      cache.close()
    }
  })

  it('resolves Git commits and automation funnel filters for WorkTask-grouped tasks', async () => {
    const cache = new AppCacheDb(':memory:')
    const base = new Date(2026, 11, 23, 10, 0, 0).getTime()
    const now = new Date(2026, 11, 23, 15, 0, 0).getTime()

    try {
      const proj = cache.upsertProjectByPath('/tmp/calcode-repo-test', 'CalCodeRepo')
      cache.upsertCalendarAutomation('ev-wt-1', {
        projectId: proj.id,
        projectName: 'CalCodeRepo',
        tagId: 'wt-120',
        tagName: '#120 Task Source Badges',
        agentTool: 'codex',
        createWorktree: false,
        autoCreateSession: true
      })
      cache.updateCalendarAutomationRuntime('ev-wt-1', {
        status: 'created',
        triggeredAt: base + 10 * 60_000
      })

      const rows: GanttRow[] = [
        makeRow({
          rowId: 'r-wt',
          taskKey: 'calcode::wt-120-sub1',
          projectName: 'CalCodeRepo',
          linkedProjectName: 'CalCodeRepo',
          projectId: proj.id,
          tagId: 'wt-120',
          tagName: '#120 Task Source Badges',
          taskTitle: 'Implement badges',
          status: 'completed',
          startedAt: base,
          endedAt: base + 40 * 60_000
        })
      ]

      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async () => null,
        countCommits: async (rootPath) => (rootPath === proj.rootPath ? 7 : null),
        now: () => now
      })

      const snap = await service.getDashboardSnapshot({
        range: 'today',
        now,
        taskGroupName: '#120 Task Source Badges'
      })
      expect(snap.tasks[0].name).toBe('#120 Task Source Badges')
      expect(snap.tasks[0].commits).toBe(7)
      expect(snap.automation).toEqual({
        created: 1,
        missed: 0,
        failed: 0,
        pending: 0,
        successRatePct: 100
      })
    } finally {
      cache.close()
    }
  })

  it('deduplicates shared sessions in task rows and flow, excludes cancelled subtasks from overdue/concurrency, and applies 15m overdue grace consistently', async () => {
    const cache = new AppCacheDb(':memory:')
    const base = new Date(2026, 11, 23, 10, 0, 0).getTime()
    const now = new Date(2026, 11, 23, 12, 25, 0).getTime()

    const sharedTurns: SessionTurn[] = [
      {
        turnIndex: 0,
        userSentAt: base,
        assistantReplyAt: base + 20 * 60_000,
        blueEndAt: base + 20 * 60_000,
        userPreview: 'p',
        assistantPreview: 'r',
        userText: 'p',
        assistantText: 'r',
        isQuestioningBack: false
      }
    ]
    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r-s1',
        taskKey: 'proj-d::sub1',
        projectName: 'proj-d',
        taskTitle: 'Shared 1',
        tool: 'codex',
        sessionId: 's-shared',
        status: 'completed',
        plannedBlocks: [{ eventId: 'e-d', startAt: base, endAt: base + 60_000, calendarName: 'Work' }],
        startedAt: base,
        endedAt: base + 20 * 60_000,
        turns: sharedTurns
      }),
      makeRow({
        rowId: 'r-s2',
        taskKey: 'proj-d::sub2',
        projectName: 'proj-d',
        taskTitle: 'Shared 2',
        tool: 'codex',
        sessionId: 's-shared',
        status: 'completed',
        startedAt: base,
        endedAt: base + 20 * 60_000,
        turns: sharedTurns
      }),
      // Cancelled subtask past plannedEndAt must have overdueMs === 0 and not inflate concurrency
      makeRow({
        rowId: 'r-cancel',
        taskKey: 'proj-d::cancelled',
        projectName: 'proj-d',
        taskTitle: 'Cancelled item',
        tool: 'claude-code',
        sessionId: 's-cancel',
        status: 'cancelled',
        plannedBlocks: [{ eventId: 'e-c', startAt: base, endAt: base + 60 * 60_000, calendarName: 'Work' }],
        startedAt: base,
        endedAt: base + 15 * 60_000,
        turns: [
          {
            turnIndex: 0,
            userSentAt: base,
            assistantReplyAt: base + 15 * 60_000,
            blueEndAt: base + 15 * 60_000,
            userPreview: 'x',
            assistantPreview: 'y',
            userText: 'x',
            assistantText: 'y',
            isQuestioningBack: false
          }
        ]
      }),
      // In-progress subtask 10m past plannedEndAt (within 15m grace -> overdueMs === 0)
      makeRow({
        rowId: 'r-grace',
        taskKey: 'proj-e::grace',
        projectName: 'proj-e',
        taskTitle: 'Within grace',
        tool: 'opencode',
        sessionId: 's-grace',
        status: 'answering',
        plannedBlocks: [{ eventId: 'e-g', startAt: base, endAt: now - 10 * 60_000, calendarName: 'Work' }],
        startedAt: base + 60 * 60_000,
        endedAt: null,
        turns: []
      }),
      // In-progress subtask 25m past plannedEndAt -> 10m overdue after 15m grace
      makeRow({
        rowId: 'r-late',
        taskKey: 'proj-e::late',
        projectName: 'proj-e',
        taskTitle: 'Past grace',
        tool: 'opencode',
        sessionId: 's-late',
        status: 'answering',
        plannedBlocks: [{ eventId: 'e-l', startAt: base, endAt: now - 25 * 60_000, calendarName: 'Work' }],
        startedAt: base + 60 * 60_000,
        endedAt: null,
        turns: []
      })
    ]

    const sharedRuntime: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 's-shared',
      title: 'Shared',
      status: 'completed',
      startedAt: base,
      endedAt: base + 20 * 60_000,
      lastMessageTs: base + 20 * 60_000,
      turns: sharedTurns,
      tokenUsage: buildTokenUsage('codex', 250_000, 50_000, 100_000, { isEstimated: false }),
      tokenSamples: [
        { timestamp: base + 5 * 60_000, inputTokens: 250_000, outputTokens: 50_000, cachedTokens: 100_000, totalTokens: 300_000 }
      ]
    }

    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async (tool, id) => (tool === 'codex' && id === 's-shared' ? sharedRuntime : null),
        countCommits: async () => null,
        now: () => now
      })

      const snap = await service.getDashboardSnapshot({ range: 'today', now })
      const projD = snap.tasks.find((t) => t.name === 'proj-d')!
      // Shared session tokens must NOT double-count in task row or flow (300K, not 600K)
      expect(projD.totalTokens).toBe(300_000)
      // Global total includes shared session once (300K) + cancelled session's 1-turn estimate (2520), never double-counting s-shared
      expect(snap.tokenBreakdown.totalTokens).toBe(302_520)
      expect(snap.flow.aiMs).toBe(20 * 60_000)

      // Cancelled subtask has overdueMs === 0 and does not contribute to concurrency
      const cancelledSub = snap.subtasks.find((s) => s.taskKey === 'proj-d::cancelled')!
      expect(cancelledSub.overdueMs).toBe(0)
      expect(snap.flow.peakAgentConcurrency).toBe(1)

      // +15m grace applied consistently to uncompleted subtasks
      expect(snap.subtasks.find((s) => s.taskKey === 'proj-e::grace')!.overdueMs).toBe(0)
      expect(snap.subtasks.find((s) => s.taskKey === 'proj-e::late')!.overdueMs).toBe(10 * 60_000)
      expect(snap.tasks.find(t => t.name === 'proj-e')?.risks).toContain('超期 1 项')
      // Completed late tasks must not brand a tag with active risk alerts; on-time rate tracks per-task punctuality
      expect(projD.risks).toEqual([])
      expect(projD.activeOverdueCount).toBe(0)
      expect(projD.onTime).toBe(false)
      expect(snap.summary.subDone).toBe(2)
      expect(snap.summary.subOnTimeDone).toBe(1)
      expect(snap.summary.subOnTimePct).toBe(50)
      expect(snap.taskKpis[1].bigVal).toBe('50.0%')
    } finally {
      cache.close()
    }
  })

  it('calibrates metricSeries avg_tokens_per_task, custom-range task_cycle units, zero-cycle KPI display, and subtask peak concurrency', async () => {
    const cache = new AppCacheDb(':memory:')
    const day1 = new Date(2026, 11, 23, 10, 0, 0).getTime()
    const now = new Date(2026, 11, 23, 14, 0, 0).getTime()
    const day3 = new Date(2026, 11, 25, 10, 0, 0).getTime()

    const multiHourTurns: SessionTurn[] = [
      {
        turnIndex: 0,
        userSentAt: day1,
        assistantReplyAt: day1 + 40 * 60_000,
        blueEndAt: day1 + 40 * 60_000,
        userPreview: 'h10',
        assistantPreview: 'ok',
        userText: 'h10',
        assistantText: 'ok',
        isQuestioningBack: false
      },
      {
        turnIndex: 1,
        userSentAt: day1 + 2 * 3600_000,
        assistantReplyAt: day1 + 2 * 3600_000 + 30 * 60_000,
        blueEndAt: day1 + 2 * 3600_000 + 30 * 60_000,
        userPreview: 'h12',
        assistantPreview: 'done',
        userText: 'h12',
        assistantText: 'done',
        isQuestioningBack: false
      }
    ]
    const concurrentTurns: SessionTurn[] = [
      {
        turnIndex: 0,
        userSentAt: day1 + 5 * 60_000,
        assistantReplyAt: day1 + 35 * 60_000,
        blueEndAt: day1 + 35 * 60_000,
        userPreview: 'sib',
        assistantPreview: 'ok',
        userText: 'sib',
        assistantText: 'ok',
        isQuestioningBack: false
      }
    ]

    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r-a',
        taskKey: 'proj-m::sub1',
        projectName: 'proj-m',
        taskTitle: 'Multi-hour',
        tool: 'codex',
        sessionId: 's-a',
        status: 'completed',
        startedAt: day1,
        endedAt: day1 + 2 * 3600_000 + 30 * 60_000,
        turns: multiHourTurns
      }),
      makeRow({
        rowId: 'r-b',
        taskKey: 'proj-m::sub1',
        projectName: 'proj-m',
        taskTitle: 'Multi-hour',
        tool: 'claude-code',
        sessionId: 's-b',
        status: 'completed',
        startedAt: day1 + 5 * 60_000,
        endedAt: day1 + 35 * 60_000,
        turns: concurrentTurns
      })
    ]

    const runtimeA: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 's-a',
      title: 'Multi-hour',
      status: 'completed',
      startedAt: day1,
      endedAt: day1 + 2 * 3600_000 + 30 * 60_000,
      lastMessageTs: day1 + 2 * 3600_000 + 30 * 60_000,
      turns: multiHourTurns,
      tokenUsage: buildTokenUsage('codex', 400_000, 100_000, 0, { isEstimated: false }),
      tokenSamples: [
        { timestamp: day1 + 5 * 60_000, inputTokens: 150_000, outputTokens: 50_000, cachedTokens: 0, totalTokens: 200_000 },
        { timestamp: day1 + 3600_000 + 5 * 60_000, inputTokens: 100_000, outputTokens: 0, cachedTokens: 0, totalTokens: 100_000 },
        { timestamp: day1 + 2 * 3600_000 + 5 * 60_000, inputTokens: 150_000, outputTokens: 50_000, cachedTokens: 0, totalTokens: 200_000 }
      ]
    }

    const runtimeB: SessionRuntimeState = {
      tool: 'claude-code',
      sessionId: 's-b',
      title: 'Concurrent sibling',
      status: 'completed',
      startedAt: day1 + 5 * 60_000,
      endedAt: day1 + 35 * 60_000,
      lastMessageTs: day1 + 35 * 60_000,
      turns: concurrentTurns,
      tokenUsage: buildTokenUsage('claude-code', 40_000, 10_000, 0, { isEstimated: false }),
      tokenSamples: [
        { timestamp: day1 + 10 * 60_000, inputTokens: 40_000, outputTokens: 10_000, cachedTokens: 0, totalTokens: 50_000 }
      ]
    }

    try {
      const service = new AnalyticsService({
        cache,
        getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
        getSessionRuntimeState: async (tool, id) =>
          tool === 'codex' && id === 's-a'
            ? runtimeA
            : tool === 'claude-code' && id === 's-b'
              ? runtimeB
              : null,
        countCommits: async () => null,
        now: () => now
      })

      // 1. Today hourly series: avg_tokens_per_task must be non-zero in 10:00 (200K+50K), 11:00 (100K), 12:00 (200K)
      const todaySnap = await service.getDashboardSnapshot({ range: 'today', now })
      const h10 = todaySnap.metricSeries!.hourly.find((b) => b.label === '10:00')!
      const h11 = todaySnap.metricSeries!.hourly.find((b) => b.label === '11:00')!
      const h12 = todaySnap.metricSeries!.hourly.find((b) => b.label === '12:00')!
      expect(h10.values.avg_tokens_per_task).toBe(250_000)
      expect(h11.values.avg_tokens_per_task).toBe(100_000)
      expect(h12.values.avg_tokens_per_task).toBe(200_000)

      // 1 subtask with 2 overlapping sessions -> subtask peak concurrency = 1, session peak = 2
      expect(todaySnap.summary.subConcurrencyPeak).toBe(1)
      expect(todaySnap.flow.peakAgentConcurrency).toBe(2)

      // 2. Custom 3-day range starting today: targets.cycleInDays is true, so metricSeries task_cycle must also be in DAYS (2.5h -> 0.1d, NOT 2.5!)
      const customSnap = await service.getDashboardSnapshot({
        range: 'custom',
        customStartAt: day1,
        customEndAt: day3,
        now
      })
      expect(customSnap.summary.targets.cycleInDays).toBe(true)
      expect(customSnap.metricSeries!.daily[0].values.task_cycle).toBe(0.1)

      // 3. Completed unlinked task with 0 cycleMs must show '—' and passed: null (not 0.0 小时 / passed: true)
      const unlinkedService = new AnalyticsService({
        cache,
        getBoard: async () => ({
          rows: [
            makeRow({
              rowId: 'r-unlinked-done',
              taskKey: 'proj-u::u1',
              projectName: 'proj-u',
              taskTitle: 'Manual checklist',
              tool: null,
              sessionId: null,
              status: 'completed',
              startedAt: null,
              endedAt: now - 10 * 60_000
            })
          ],
          warnings: [],
          lastSyncedAt: now
        }),
        getSessionRuntimeState: async () => null,
        countCommits: async () => null,
        now: () => now
      })
      const unlinkedSnap = await unlinkedService.getDashboardSnapshot({ range: 'today', now })
      expect(unlinkedSnap.taskKpis[0].bigVal).toBe('1 项')
      expect(unlinkedSnap.taskKpis[2].bigVal).toBe('—')
      expect(unlinkedSnap.taskKpis[2].passed).toBeNull()
    } finally {
      cache.close()
    }
  })

  it('scopes get_dashboard_metrics topTasks when taskGroupName is provided', async () => {
    const { executeCalCodeTool } = await import('../src/main/services/calcode-tools')
    const cache = new AppCacheDb(':memory:')
    const now = new Date(2026, 11, 23, 15, 0, 0).getTime()
    const rows: GanttRow[] = [
      makeRow({ rowId: 'r1', taskKey: 'a::1', projectName: 'TaskAlpha', taskTitle: 'Sub A', endedAt: now - 60_000 }),
      makeRow({ rowId: 'r2', taskKey: 'b::1', projectName: 'TaskBeta', taskTitle: 'Sub B', endedAt: now - 60_000 })
    ]
    const service = new AnalyticsService({
      cache,
      getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
      getSessionRuntimeState: async () => null,
      countCommits: async () => null,
      now: () => now
    })
    try {
      const res = await executeCalCodeTool(
        'get_dashboard_metrics',
        { range: 'today', taskGroupName: 'TaskBeta' },
        {
          cache,
          settingsStore: new SettingsStore(cache),
          defaultWindowStart: now - 3600_000,
          defaultWindowEnd: now + 3600_000,
          nowMs: now,
          getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
          getSessionDetail: async () => ({ state: null, summary: null }),
          searchSessions: async () => [],
          getDashboardSnapshot: (input) => service.getDashboardSnapshot(input),
          seenRows: new Map(),
          calendarActions: [],
          undoEntries: [],
          loadedSkill: null
        }
      )
      expect(res.ok).toBe(true)
      const topTasks = (res.result as { topTasks: Array<{ name: string }> }).topTasks
      expect(topTasks.map((t) => t.name)).toEqual(['TaskBeta'])
    } finally {
      cache.close()
    }
  })

  it('supports yesterday range, returns unified flow/bottlenecks/latestReview in get_dashboard_metrics, and aligns /summary skill', async () => {
    const { executeCalCodeTool, formatToolDisplayLabel } = await import('../src/main/services/calcode-tools')
    const { getSkillDefinition } = await import('../src/main/services/calcode-skills')
    const cache = new AppCacheDb(':memory:')
    const now = new Date(2026, 11, 24, 15, 0, 0).getTime()
    const yesterdayStart = new Date(2026, 11, 23, 9, 0, 0).getTime()
    const yesterdayEnd = new Date(2026, 11, 23, 10, 0, 0).getTime()

    cache.saveReviewReport({
      range: 'yesterday',
      dayKey: '2026-12-23',
      startAt: new Date(2026, 11, 23, 0, 0, 0, 0).getTime(),
      endAt: new Date(2026, 11, 23, 23, 59, 59, 999).getTime(),
      generatedAt: now - 60_000,
      markdown: '### 交付核对\nYesterday summary',
      items: []
    })

    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r-err',
        taskKey: 'a::err',
        projectName: 'TaskAlpha',
        taskTitle: 'Blocked Yesterday',
        status: 'error',
        plannedBlocks: [{ eventId: 'ev-err', startAt: yesterdayStart, endAt: yesterdayEnd, calendarName: 'Work' }],
        startedAt: yesterdayStart,
        endedAt: yesterdayStart + 30 * 60_000
      }),
      makeRow({
        rowId: 'r-cancel',
        taskKey: 'a::cancel',
        projectName: 'TaskAlpha',
        taskTitle: 'Cancelled Yesterday',
        status: 'cancelled',
        plannedBlocks: [{ eventId: 'ev-cancel', startAt: yesterdayStart, endAt: yesterdayEnd, calendarName: 'Work' }],
        startedAt: yesterdayStart,
        endedAt: yesterdayStart + 10 * 60_000
      }),
      makeRow({
        rowId: 'r-unlinked',
        taskKey: 'a::unlinked',
        projectName: 'TaskAlpha',
        taskTitle: 'Never Started',
        status: 'unlinked',
        tool: null,
        sessionId: null,
        plannedBlocks: [{ eventId: 'ev-unlinked', startAt: yesterdayStart, endAt: yesterdayEnd, calendarName: 'Work' }],
        startedAt: null,
        endedAt: null
      })
    ]

    const getDashboardSnapshot = vi.fn((input) => service.getDashboardSnapshot(input))
    const service = new AnalyticsService({
      cache,
      getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
      getSessionRuntimeState: async () => null,
      countCommits: async () => null,
      now: () => now
    })

    try {
      expect(formatToolDisplayLabel('get_dashboard_metrics', { range: 'yesterday' })).toContain('昨天')

      const res = await executeCalCodeTool(
        'get_dashboard_metrics',
        { range: 'yesterday' },
        {
          cache,
          settingsStore: new SettingsStore(cache),
          defaultWindowStart: yesterdayStart,
          defaultWindowEnd: now,
          nowMs: now,
          getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
          getSessionDetail: async () => ({ state: null, summary: null }),
          searchSessions: async () => [],
          getDashboardSnapshot,
          seenRows: new Map(),
          calendarActions: [],
          undoEntries: [],
          loadedSkill: null
        }
      )

      expect(res.ok).toBe(true)
      expect(getDashboardSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          range: 'custom',
          customStartAt: new Date(2026, 11, 23, 0, 0, 0, 0).getTime(),
          customEndAt: new Date(2026, 11, 23, 23, 59, 59, 999).getTime()
        })
      )

      const payload = res.result as {
        flow?: { flowEfficiencyPct: number | null; aiMs: number; waitMs: number; askMs: number }
        bottlenecks?: {
          cancelledExcluded: number
          blockerCount: number
          unlinkedCount: number
          items: Array<{ taskKey: string }>
        }
        latestReview?: { dayKey?: string; generatedAt?: number } | null
      }
      expect(payload.flow).toBeDefined()
      expect(payload.bottlenecks).toBeDefined()
      expect(payload.bottlenecks?.cancelledExcluded).toBe(1)
      expect(payload.bottlenecks?.blockerCount).toBe(1)
      expect(payload.bottlenecks?.unlinkedCount).toBe(1)
      expect(payload.bottlenecks?.items.map((i) => i.taskKey)).toContain('a::err')
      expect(payload.bottlenecks?.items.map((i) => i.taskKey)).not.toContain('a::cancel')
      expect(payload.latestReview?.dayKey).toBe('2026-12-23')

      const summarySkill = getSkillDefinition('summary')
      expect(summarySkill?.instructions).toContain('get_dashboard_metrics')
      expect(summarySkill?.instructions).toContain('memory_write')
    } finally {
      cache.close()
    }
  })

  it('aggregates linked git repositories once per project with deduplicated session tokens', async () => {
    const cache = new AppCacheDb(':memory:')
    const now = new Date(2026, 11, 23, 15, 0, 0).getTime()
    const base = now - 60 * 60_000
    const repo = cache.upsertProjectByPath('/tmp/calcode-repo-dedupe', 'calcode')
    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r-tag-a',
        taskKey: 'tag-a::1',
        projectId: repo.id,
        projectName: 'tag-a',
        taskTitle: 'Task 1',
        tool: 'codex',
        sessionId: 's-repo-shared',
        status: 'completed',
        startedAt: base,
        endedAt: base + 20 * 60_000
      }),
      makeRow({
        rowId: 'r-tag-b',
        taskKey: 'tag-b::1',
        projectId: repo.id,
        projectName: 'tag-b',
        taskTitle: 'Task 2',
        tool: 'codex',
        sessionId: 's-repo-shared',
        status: 'answering',
        startedAt: base + 10 * 60_000,
        endedAt: base + 30 * 60_000
      })
    ]
    const sharedRuntime: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 's-repo-shared',
      title: 'Repo Shared',
      status: 'completed',
      startedAt: base,
      endedAt: base + 30 * 60_000,
      lastMessageTs: base + 30 * 60_000,
      turns: [],
      tokenUsage: buildTokenUsage('codex', 200_000, 50_000, 0, { isEstimated: false }),
      tokenSamples: [
        { timestamp: base + 15 * 60_000, inputTokens: 200_000, outputTokens: 50_000, cachedTokens: 0, totalTokens: 250_000 }
      ]
    }
    const service = new AnalyticsService({
      cache,
      getBoard: async () => ({ rows, warnings: [], lastSyncedAt: now }),
      getSessionRuntimeState: async (tool, id) => (tool === 'codex' && id === 's-repo-shared' ? sharedRuntime : null),
      countCommits: async (dir) => (dir === repo.rootPath ? 159 : null),
      now: () => now
    })
    try {
      const snap = await service.getDashboardSnapshot({ range: 'today', now })
      expect(snap.projects).toHaveLength(1)
      expect(snap.projects?.[0]).toMatchObject({
        id: repo.id,
        name: 'calcode',
        commits: 159,
        totalSubtasks: 2,
        doneSubtasks: 1,
        totalTokens: 250_000
      })
    } finally {
      cache.close()
    }
  })
})
