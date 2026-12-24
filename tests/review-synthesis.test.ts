import { describe, expect, it, vi } from 'vitest'
import { toAgentProviderId } from '../src/shared/agents'
import { AppCacheDb } from '../src/main/db/app-cache'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { generateReviewReport } from '../src/main/services/llm-service'
import type { ReviewFactsBundle } from '../src/main/services/review-facts-service'
import { SettingsStore } from '../src/main/services/settings-store'
import type { DashboardSnapshot, SessionRuntimeState } from '../src/shared/types'

function makeSettings(cache: AppCacheDb, providerMode: 'http' | 'cli' = 'http') {
  const store = new SettingsStore(cache, {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(plain, 'utf8'),
    decryptString: (cipher) => cipher.toString('utf8')
  })
  if (providerMode === 'http') {
    store.saveLlmProvider({
      presetId: 'custom',
      name: 'Test HTTP',
      authMode: 'api-key',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'test-token-value',
      models: ['gpt-test']
    })
  } else {
    store.saveSettings({
      activeLlmProviderId: toAgentProviderId('codex'),
      activeLlmModel: 'o3-mini'
    })
  }
  return store
}

function makeRuntimeState(overrides: Partial<SessionRuntimeState> = {}): SessionRuntimeState {
  const now = new Date(2026, 11, 24, 15, 0, 0).getTime()
  return {
    tool: 'codex',
    sessionId: 'sess-1',
    title: 'Fix scheduler race',
    cwd: '/tmp/demo',
    startedAt: now - 3600_000,
    endedAt: now - 600_000,
    lastMessageTs: now - 600_000,
    status: 'answered',
    turns: [
      {
        turnIndex: 0,
        userSentAt: now - 3600_000,
        assistantReplyAt: now - 3000_000,
        blueEndAt: now - 3000_000,
        userPreview: 'Please fix the race',
        assistantPreview: 'Patched lock ordering',
        userText: 'Please fix the race',
        assistantText: 'Patched lock ordering and added unit test',
        isQuestioningBack: false
      }
    ],
    ...overrides
  }
}

function makeSampleBundle(now: number): ReviewFactsBundle {
  const startAt = new Date(2026, 11, 24, 0, 0, 0, 0).getTime()
  const snapshot = {
    range: 'custom',
    rangeLabel: '12/24',
    prevLabel: '较前1天',
    startAt,
    endAt: now,
    generatedAt: now,
    summary: { totalCostUsd: 1.2 },
    taskKpis: [],
    subtaskKpis: [],
    tokenKpis: [],
    tasks: [],
    subtasks: [],
    agents: [],
    trend: [],
    flow: {
      aiMs: 45 * 60_000,
      waitMs: 45 * 60_000,
      askMs: 10 * 60_000,
      flowEfficiencyPct: 45,
      p50HumanLatencyMs: 600_000,
      peakAgentConcurrency: 2,
      lowTurnPassRatePct: 70
    },
    tokenBreakdown: {
      inputTokens: 80_000,
      outputTokens: 20_000,
      cachedTokens: 30_000,
      totalTokens: 100_000,
      inputSharePct: 80,
      outputSharePct: 20,
      cacheHitPct: 30,
      byModel: []
    }
  } as unknown as DashboardSnapshot

  return {
    range: 'today',
    dayKey: '2026-12-24',
    startAt,
    endAt: now,
    facts: {
      totalTasks: 4,
      completedCount: 1,
      reviewPendingCount: 1,
      blockerCount: 1,
      answeringCount: 0,
      unstartedCount: 1,
      dependencyBlockedCount: 1,
      cancelledExcluded: 1,
      highTurnReworkCount: 1,
      overdueOpenCount: 1,
      plannedMs: 3 * 3600_000,
      aiMs: 45 * 60_000,
      waitMs: 45 * 60_000,
      askMs: 10 * 60_000,
      flowEfficiencyPct: 45,
      peakAgentConcurrency: 2,
      totalTokens: 100_000,
      estimatedCostUsd: 1.2
    },
    snapshot,
    taskFacts: [
      {
        taskKey: 'cal::task-1',
        title: 'Fix scheduler race',
        projectName: 'calcode',
        tagName: 'reliability',
        status: 'answered',
        tool: 'codex',
        plannedMs: 60 * 60_000,
        aiMs: 25 * 60_000,
        waitMs: 35 * 60_000,
        askMs: 0,
        turns: 10,
        overdueMs: 20 * 60_000,
        totalTokens: 60_000,
        estimatedCostUsd: 0.8,
        retryCount: 1,
        ciFixCount: 1,
        dependencyState: 'ready',
        dependencyReason: null,
        lastError: null
      },
      {
        taskKey: 'cal::task-unstarted',
        title: 'Wire release notes',
        projectName: 'calcode',
        tagName: 'release',
        status: 'unlinked',
        tool: null,
        plannedMs: 60 * 60_000,
        aiMs: 0,
        waitMs: 0,
        askMs: 0,
        turns: 0,
        overdueMs: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        retryCount: 0,
        ciFixCount: 0,
        dependencyState: 'waiting',
        dependencyReason: '等待前置任务完成：Fix scheduler race',
        lastError: null
      }
    ],
    unstartedOrBlocked: [
      {
        taskKey: 'cal::task-unstarted',
        title: 'Wire release notes',
        projectName: 'calcode',
        tagName: 'release',
        status: 'unlinked',
        tool: null,
        plannedMs: 60 * 60_000,
        aiMs: 0,
        waitMs: 0,
        askMs: 0,
        turns: 0,
        overdueMs: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        retryCount: 0,
        ciFixCount: 0,
        dependencyState: 'waiting',
        dependencyReason: '等待前置任务完成：Fix scheduler race',
        lastError: null
      }
    ],
    bottlenecks: [
      {
        taskKey: 'cal::task-1',
        title: 'Fix scheduler race',
        projectName: 'calcode',
        tagName: 'reliability',
        status: 'answered',
        tool: 'codex',
        plannedMs: 60 * 60_000,
        aiMs: 25 * 60_000,
        waitMs: 35 * 60_000,
        askMs: 0,
        turns: 10,
        overdueMs: 20 * 60_000,
        totalTokens: 60_000,
        estimatedCostUsd: 0.8,
        retryCount: 1,
        ciFixCount: 1,
        dependencyState: 'ready',
        dependencyReason: null,
        lastError: null
      }
    ],
    cancelledTaskKeys: new Set(['cal::task-cancelled']),
    cancelledEventIds: new Set(['ev-cancelled'])
  }
}

describe('review synthesis, CLI/HTTP transport, and orchestrator persistence', () => {
  it('injects diagnostic facts, bottlenecks, and unstarted/blocked tasks into the 3-section review prompt while excluding cancelled tasks', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = new Date(2026, 11, 24, 18, 0, 0).getTime()
      const settings = makeSettings(cache, 'http')
      const factsBundle = makeSampleBundle(now)
      let capturedBody: { messages: Array<{ role: string; content: string }> } | null = null

      const fetchFn = vi.fn().mockImplementation(async (_url, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}'))
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: '### 交付核对\n- 已完成 1/4\n### 瓶颈与返工归因\n- 高轮返工\n### 排期校准与避坑建议\n- 拆分任务' } }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      })

      const report = await generateReviewReport({
        range: 'today',
        now,
        rows: [
          {
            taskKey: 'cal::task-1',
            projectName: 'calcode',
            taskTitle: 'Fix scheduler race',
            state: makeRuntimeState()
          }
        ],
        factsBundle,
        previousReviewContext: {
          dayKey: '2026-12-23',
          recommendations: '1. **[排期]** 明天优先收口高轮次任务。'
        },
        settings,
        cache,
        fetchFn
      })

      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(capturedBody).not.toBeNull()
      const systemMsg = capturedBody!.messages[0].content
      const userMsg = capturedBody!.messages[1].content

      expect(systemMsg).toContain('效率诊断')
      expect(systemMsg).toContain('摩擦成本账本')
      expect(systemMsg).toContain('提效改进实验')
      expect(systemMsg).toContain('严禁写具体业务待办清单')
      expect(systemMsg).toContain('上期实验回检')

      expect(userMsg).toContain('流效率: 45%')
      expect(userMsg).toContain('高轮返工: 1')
      expect(userMsg).toContain('Wire release notes')
      expect(userMsg).toContain('等待前置任务完成：Fix scheduler race')
      expect(userMsg).toContain('已排除已取消任务: 1')
      expect(userMsg).toContain('上期复盘参考建议（2026-12-23')
      expect(userMsg).toContain('明天优先收口高轮次任务')

      expect(report.dayKey).toBe('2026-12-24')
      expect(report.generatedAt).toBe(now)
      expect(report.facts).toEqual(factsBundle.facts)
    } finally {
      cache.close()
    }
  })

  it('supports generating AI review via local CLI agent when activeLlmProviderId is a CLI provider without HTTP API key', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = new Date(2026, 11, 24, 18, 0, 0).getTime()
      const settings = makeSettings(cache, 'cli')
      const factsBundle = makeSampleBundle(now)

      const cliCompletionFn = vi.fn().mockResolvedValue({
        choices: [{ message: { content: '### 交付核对\nCLI 复盘正文' } }]
      })

      const report = await generateReviewReport({
        range: 'today',
        now,
        rows: [],
        factsBundle,
        settings,
        cache,
        cliCompletionFn
      })

      expect(cliCompletionFn).toHaveBeenCalledTimes(1)
      expect(cliCompletionFn).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: 'codex',
          model: 'o3-mini',
          tools: [],
          toolChoice: 'none'
        })
      )
      expect(report.markdown).toContain('CLI 复盘正文')
      expect(report.dayKey).toBe('2026-12-24')
    } finally {
      cache.close()
    }
  })

  it('BoardOrchestrator.generateReview excludes cancelled tasks, passes factsBundle, and persists report in SQLite', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const now = new Date(2026, 11, 24, 18, 0, 0).getTime()
      const startMorning = new Date(2026, 11, 24, 9, 0, 0).getTime()
      const endMorning = new Date(2026, 11, 24, 10, 0, 0).getTime()
      const settings = makeSettings(cache, 'http')

      cache.upsertCalendarTasks([
        {
          taskKey: 'cal::active',
          projectName: 'calcode',
          taskTitle: 'Active task',
          plannedBlocks: [{ eventId: 'ev-active', startAt: startMorning, endAt: endMorning, calendarName: 'Work' }],
          updatedAt: now
        },
        {
          taskKey: 'cal::cancelled',
          projectName: 'calcode',
          taskTitle: 'Cancelled task',
          plannedBlocks: [{ eventId: 'ev-cancelled', startAt: startMorning, endAt: endMorning, calendarName: 'Work' }],
          updatedAt: now
        }
      ])
      cache.addManualBinding('cal::active', 'codex', 'sess-active')
      cache.addManualBinding('cal::cancelled', 'codex', 'sess-cancelled')
      cache.upsertCalendarAutomation('ev-cancelled', {
        projectId: null,
        projectName: 'calcode',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime('ev-cancelled', {
        runState: 'cancelled',
        closedAt: now - 1000
      })

      const stubAdapter = {
        tool: 'codex' as const,
        listSessions: vi.fn().mockResolvedValue({
          items: [
            {
              tool: 'codex' as const,
              sessionId: 'sess-active',
              title: 'Active task',
              cwd: '/tmp/calcode',
              startedAt: startMorning,
              updatedAt: now - 1000
            },
            {
              tool: 'codex' as const,
              sessionId: 'sess-cancelled',
              title: 'Cancelled task',
              cwd: '/tmp/calcode',
              startedAt: startMorning,
              updatedAt: now - 1000
            }
          ]
        }),
        loadSessionState: vi.fn().mockImplementation(async (item: { sessionId: string }) =>
          makeRuntimeState({ sessionId: item.sessionId, title: item.sessionId })
        ),
        getWatchTarget: () => null
      }

      const snapshot = makeSampleBundle(now).snapshot
      const analyticsService = {
        getDashboardSnapshot: vi.fn().mockResolvedValue(snapshot)
      }

      const generateReviewFn = vi.fn().mockImplementation(async (args) => ({
        range: args.range,
        dayKey: args.factsBundle?.dayKey ?? '2026-12-24',
        startAt: args.factsBundle?.startAt ?? startMorning,
        endAt: args.factsBundle?.endAt ?? now,
        generatedAt: args.now,
        markdown: '### 交付核对\nPersisted report',
        items: args.rows.map((r: { taskKey: string; projectName: string; taskTitle: string; state: SessionRuntimeState }) => ({
          sessionId: r.state.sessionId,
          taskKey: r.taskKey,
          projectName: r.projectName,
          taskTitle: r.taskTitle,
          tool: r.state.tool,
          activeMs: 600_000,
          source: 'raw_excerpt' as const
        })),
        facts: args.factsBundle?.facts
      }))

      const orchestrator = new BoardOrchestrator({
        cache,
        settingsStore: settings,
        adapters: { codex: stubAdapter },
        analyticsService,
        generateReviewFn,
        now: () => now
      })

      cache.saveReviewReport({
        range: 'today',
        dayKey: '2026-12-23',
        startAt: startMorning - 86_400_000,
        endAt: now - 86_400_000,
        generatedAt: now - 86_400_000,
        markdown: '### 1. 结论与交付核对\n昨日\n\n### 3. 参考建议\n1. **[排期]** 优先处理阻塞项。',
        items: []
      })

      const result = await orchestrator.generateReview({ range: 'today', now })
      expect(generateReviewFn).toHaveBeenCalledTimes(1)
      const calledArgs = generateReviewFn.mock.calls[0][0]
      expect(calledArgs.factsBundle).toBeDefined()
      expect(calledArgs.rows.map((r: { taskKey: string }) => r.taskKey)).toEqual(['cal::active'])
      expect(calledArgs.previousReviewContext).toEqual({
        dayKey: '2026-12-23',
        recommendations: '1. **[排期]** 优先处理阻塞项。'
      })

      expect(result.id).toBeTruthy()
      expect(result.dayKey).toBe('2026-12-24')
      expect(result.markdown).toContain('Persisted report')

      const persisted = orchestrator.listReviewReports({ range: 'today', limit: 7 })
      expect(persisted).toHaveLength(2)
      expect(persisted[0].id).toBe(result.id)
    } finally {
      cache.close()
    }
  })
})
