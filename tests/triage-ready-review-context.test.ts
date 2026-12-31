import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { SettingsStore, type SafeStorageAdapter } from '../src/main/services/settings-store'
import { ensureTagSharedDir } from '../src/main/services/tag-shared-dir'
import { TriageQueueService } from '../src/main/services/triage-queue-service'
import { setLanguagePreference } from '../src/shared/i18n'
import {
  buildReadyReviewCloseOptions,
  buildTriageHandoffOptions,
  shouldAutoAnalyzeTriageItem
} from '../src/shared/triage-handoff-options'
import type { GanttRow, TriageQueueItem } from '../src/shared/types'

const tempDirs: string[] = []
const openCaches: AppCacheDb[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const mockSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(plain, 'utf8'),
  decryptString: (buf) => buf.toString('utf8')
}

afterEach(() => {
  vi.unstubAllGlobals()
  setLanguagePreference('system')
  while (openCaches.length > 0) {
    try {
      openCaches.pop()!.close()
    } catch {
      // Ignore already-closed DB
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeAnsweredRow(overrides: Partial<GanttRow> = {}): GanttRow {
  const now = 1_770_000_000_000
  return {
    rowId: 'task-1::codex::sess-ready-1',
    taskKey: 'task-1',
    projectName: 'calcode',
    taskTitle: '后端接口改造',
    priority: 'P1',
    plannedBlocks: [
      {
        eventId: 'ev-1',
        startAt: now - 45 * 60_000,
        endAt: now + 15 * 60_000,
        calendarName: 'Work'
      }
    ],
    tool: 'codex',
    sessionId: 'sess-ready-1',
    sessionTitle: '后端接口改造',
    bindingSource: 'manual',
    status: 'answered',
    startedAt: now - 40 * 60_000,
    endedAt: now - 2 * 60_000,
    lastMessageTs: now - 2 * 60_000,
    turns: [
      {
        turnIndex: 0,
        userSentAt: now - 30 * 60_000,
        assistantReplyAt: now - 2 * 60_000,
        blueEndAt: now - 2 * 60_000,
        userPreview: '完成后端接口与单测',
        assistantPreview: '已修改 API 并通过单元测试，尚未更新前端文档。',
        userText: '完成后端接口与单测，并把接口契约写进共享目录',
        assistantText: '已完成后端接口改造并通过全部单元测试，接口契约文档尚未写入共享目录。',
        isQuestioningBack: false
      }
    ],
    summary: null,
    ...overrides
  }
}

describe('Ready-review triage analysis with Main Chat model, Tag/Task context, and compact close pills', () => {
  it('enables auto-analysis for ready_review and answered session items while skipping event-only items', () => {
    const base = {
      hasSession: true,
      tool: 'codex'
    } as TriageQueueItem

    expect(shouldAutoAnalyzeTriageItem({ ...base, category: 'ready_review' })).toBe(true)
    expect(shouldAutoAnalyzeTriageItem({ ...base, category: 'answered' })).toBe(true)
    expect(shouldAutoAnalyzeTriageItem({ ...base, category: 'questioning' })).toBe(true)
    expect(shouldAutoAnalyzeTriageItem({ ...base, tool: 'event', category: 'ready_review' })).toBe(false)
    expect(shouldAutoAnalyzeTriageItem({ ...base, hasSession: false, category: 'ready_review' })).toBe(false)
  })

  it('uses Main Chat active CLI model even when an HTTP API key is also configured, and injects Tag + Task + dependency + shared-dir context', async () => {
    const now = 1_770_000_000_000
    const dir = makeTempDir('calcode-ready-analyze-')
    const sharedBase = join(dir, 'shared')
    const cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    openCaches.push(cache)

    const settingsStore = new SettingsStore(cache, mockSafeStorage)
    // Configure BOTH an enabled HTTP provider AND an active CLI provider in Main Chat
    settingsStore.saveSettings({
      apiKey: 'test-http-key-unused',
      baseUrl: 'https://http.example.invalid/v1',
      model: 'gpt-http-old',
      activeLlmProviderId: 'agent:claude-code',
      activeLlmModel: 'claude-sonnet-4-6',
      activeLlmEffort: 'medium'
    })

    const project = cache.upsertProjectByPath('/tmp/calcode-ctx', 'calcode')
    const tag = cache.upsertTag({ name: '支付重构专项', projectId: project.id })
    const sharedDir = ensureTagSharedDir(tag.id, sharedBase)
    writeFileSync(join(sharedDir, 'design-spec.md'), '# spec\n', 'utf8')

    const evPre = cache.createLocalCalendarEvent({
      title: '接口契约评审',
      projectName: 'calcode',
      startAt: now - 120 * 60_000,
      endAt: now - 60 * 60_000
    })
    cache.upsertCalendarAutomation(evPre.eventId, {
      projectId: project.id,
      projectName: 'calcode',
      tagId: tag.id,
      tagName: tag.name,
      agentTool: 'codex',
      autoCreateSession: false,
      createWorktree: false
    })
    cache.updateCalendarAutomationRuntime(evPre.eventId, {
      runState: 'completed',
      closedAt: now - 55 * 60_000
    })

    const evCurrent = cache.createLocalCalendarEvent({
      title: '后端接口改造',
      projectName: 'calcode',
      startAt: now - 45 * 60_000,
      endAt: now + 15 * 60_000
    })
    cache.upsertCalendarAutomation(evCurrent.eventId, {
      projectId: project.id,
      projectName: 'calcode',
      tagId: tag.id,
      tagName: tag.name,
      priority: 'P0',
      description: '完成支付退款接口改造，并通过集成测试后输出契约文档到共享目录',
      agentTool: 'codex',
      autoCreateSession: true,
      dependsOnEventIds: [evPre.eventId],
      createWorktree: true,
      baseBranch: 'main',
      executionSkill: 'superpowers:tdd',
      deliveryMode: 'create_pr'
    })
    cache.updateCalendarAutomationRuntime(evCurrent.eventId, {
      status: 'created',
      runState: 'ready',
      createdSessionId: 'sess-ready-1',
      worktreePath: '/tmp/wt-pay',
      worktreeBranch: 'calcode/pay-refactor',
      prNumber: 42,
      prState: 'open',
      prCiStatus: 'passing',
      workerSummary: '后端改造和单测通过'
    })

    const evDownstream = cache.createLocalCalendarEvent({
      title: '前端联调接入',
      projectName: 'calcode',
      startAt: now + 30 * 60_000,
      endAt: now + 90 * 60_000
    })
    cache.upsertCalendarAutomation(evDownstream.eventId, {
      projectId: project.id,
      projectName: 'calcode',
      tagId: tag.id,
      tagName: tag.name,
      agentTool: 'claude-code',
      autoCreateSession: true,
      dependsOnEventIds: [evCurrent.eventId],
      createWorktree: false
    })

    const row = makeAnsweredRow({
      tagId: tag.id,
      tagName: tag.name,
      plannedBlocks: [
        {
          eventId: evCurrent.eventId,
          startAt: evCurrent.startAt,
          endAt: evCurrent.endAt,
          calendarName: 'Work'
        }
      ]
    })

    const fetchFn = vi.fn<typeof fetch>()
    const cliChatCompletionFn = vi.fn().mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              blockerSummary: '后端改造与单测已通过，尚缺共享目录契约文档，下游「前端联调接入」待解锁。',
              readyToAccept: false,
              riskLevel: 'low',
              riskReason: '仅差接口文档补充',
              recommendedReply: '请把最新退款接口契约写入 Tag 共享目录，方便下游前端联调接入。',
              quickOptions: [
                {
                  label: '补充接口契约到共享目录',
                  description: '补齐交付物后再解锁下游前端联调',
                  reply: '请把最新退款接口契约写入 Tag 共享目录，方便下游前端联调接入。',
                  recommended: true
                },
                {
                  label: '补充异常退款边界单测',
                  description: '覆盖并发幂等与超时回滚场景',
                  reply: '请补充并发幂等和超时回滚的边界单测并重跑验证。'
                }
              ]
            })
          }
        }
      ]
    })

    const service = new TriageQueueService({
      cache,
      settingsStore,
      tagSharedBaseDir: sharedBase,
      getBoardRows: () => [row],
      getSessionDetail: async () => ({
        state: {
          tool: 'codex',
          sessionId: 'sess-ready-1',
          title: row.taskTitle,
          cwd: '/tmp/wt-pay',
          turns: row.turns,
          status: 'answered',
          startedAt: row.startedAt,
          endedAt: row.endedAt,
          lastMessageTs: row.lastMessageTs ?? now - 2 * 60_000
        }
      }),
      sendSessionMessage: () => ({ ok: true }),
      fetchFn,
      cliChatCompletionFn,
      now: () => now
    })

    const res = await service.analyzeItem({ tool: 'codex', sessionId: 'sess-ready-1' })
    expect(res.ok).toBe(true)
    // Must use Main Chat's active CLI provider (claude-code), NOT the HTTP fallback!
    expect(fetchFn).not.toHaveBeenCalled()
    expect(cliChatCompletionFn).toHaveBeenCalledTimes(1)
    const cliCall = cliChatCompletionFn.mock.calls[0][0]
    expect(cliCall.tool).toBe('claude-code')
    expect(cliCall.model).toBe('claude-sonnet-4-6')
    expect(cliCall.effort).toBe('medium')

    // Prompt must include Tag, Task metadata, dependencies, sibling tasks, and shared dir files
    const userPrompt = String(cliCall.messages.find((m: { role: string }) => m.role === 'user')?.content ?? '')
    expect(userPrompt).toContain('支付重构专项')
    expect(userPrompt).toContain('superpowers:tdd')
    expect(userPrompt).toContain('create_pr')
    expect(userPrompt).toContain('calcode/pay-refactor')
    expect(userPrompt).toContain('#42')
    expect(userPrompt).toContain('接口契约评审')
    expect(userPrompt).toContain('前端联调接入')
    expect(userPrompt).toContain('design-spec.md')

    expect(res.analysis?.readyToAccept).toBe(false)
    expect(res.analysis?.quickOptions).toHaveLength(2)

    // buildTriageHandoffOptions surfaces dynamic AI options when analysis is present
    const [analyzedItem] = service.listQueue()
    expect(analyzedItem.category).toBe('ready_review')
    const dynamicOptions = buildTriageHandoffOptions(analyzedItem)
    expect(dynamicOptions.map((o) => o.label)).toEqual([
      '补充接口契约到共享目录',
      '补充异常退款边界单测'
    ])
    expect(dynamicOptions.every((o) => o.action === 'reply')).toBe(true)

    // Closing pills remain available via buildReadyReviewCloseOptions
    const closePills = buildReadyReviewCloseOptions(analyzedItem)
    expect(closePills.map((o) => o.action)).toEqual(['complete_keep_worktree', 'complete'])

    // Must not pollute Main Chat transcript
    expect(cache.listTaskChatMessages()).toHaveLength(0)
  })

  it('renders ready_review card with loading state, dynamic A/B/C options, empty custom input, compact bottom close pills, and zero Han in English', async () => {
    const { TriageInboxPanel } = await vi.importActual<{
      TriageInboxPanel: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/TriageInboxPanel')

    vi.stubGlobal('window', { api: {} })
    const now = 1_770_000_000_000
    const baseItem: TriageQueueItem = {
      itemId: 'codex:sess-ui-1',
      rowId: 'task-1::codex::sess-ui-1',
      taskKey: 'task-1',
      eventId: 'ev-ui-1',
      tagId: 'tag-1',
      tagName: 'PayRefactor',
      projectName: 'calcode',
      taskTitle: 'Refactor payment API',
      tool: 'codex',
      sessionId: 'sess-ui-1',
      hasSession: true,
      status: 'answered',
      category: 'ready_review',
      priority: 'P1',
      sourceKind: 'manual',
      score: 60,
      reasons: ['P1'],
      waitingSinceAt: now - 5 * 60_000,
      lastMessageTs: now - 5 * 60_000,
      startAt: now - 30 * 60_000,
      plannedEndAt: now + 30 * 60_000,
      canDirectReply: true,
      latestPromptSnippet: 'API refactor completed and tests pass.',
      lastReplyError: null,
      analysis: null,
      analyzing: true,
      automation: {
        eventId: 'ev-ui-1',
        status: 'created',
        runState: 'ready',
        lastError: null,
        worktreePath: '/tmp/wt',
        worktreeBranch: 'calcode/pay',
        prNumber: null,
        prUrl: null,
        prState: null,
        prCiStatus: null,
        deliveryMode: 'local_only',
        canCreatePr: true,
        pendingCommentEventIds: [],
        pendingCommentCount: 0,
        pendingOutboxItems: [],
        workerSummary: 'API refactor completed and tests pass.'
      }
    }

    // 1. While analyzing: shows loading indicator, omits fixed A/B/C radio list, keeps empty textarea & bottom closing pills
    setLanguagePreference('zh-CN')
    const loadingHtml = renderToStaticMarkup(
      createElement(TriageInboxPanel, {
        visible: true,
        items: [baseItem],
        onRefresh: vi.fn(),
        onOpenTaskTab: vi.fn(),
        onOpenNativeByRowId: vi.fn(),
        onBoardChanged: vi.fn(),
        onToast: vi.fn()
      })
    )
    expect(loadingHtml).toContain('正在结合标签与任务上下文分析下一步选项')
    expect(loadingHtml).not.toContain('role="radio"')
    expect(loadingHtml).toContain('data-ready-close-pills=""')
    expect(loadingHtml).toContain('验收完成')
    expect(loadingHtml).toContain('推送并创建 PR/MR')
    // Textarea must remain empty (no ghost text injected)
    expect(loadingHtml).toMatch(/<textarea[^>]*><\/textarea>/)

    // 2. After analysis arrives: shows dynamic A/B/C options, empty textarea, and bottom close pills
    const analyzedItem: TriageQueueItem = {
      ...baseItem,
      analyzing: false,
      analysis: {
        blockerSummary: '接口与测试完成，建议补写共享文档后解锁下游任务。',
        readyToAccept: false,
        riskLevel: 'low',
        riskReason: '常规收口确认',
        recommendedReply: '请把接口文档写入共享目录。',
        quickOptions: [
          {
            id: 'opt-0',
            label: '写入共享目录文档',
            description: '方便下游前端直接对接',
            reply: '请把接口文档写入共享目录。',
            action: 'reply',
            recommended: true
          },
          {
            id: 'opt-1',
            label: '补跑端到端校验',
            description: '确认联调无回归',
            reply: '请补跑一次端到端校验。',
            action: 'reply'
          }
        ],
        analyzedAt: now
      }
    }
    const zhReadyHtml = renderToStaticMarkup(
      createElement(TriageInboxPanel, {
        visible: true,
        items: [analyzedItem],
        onRefresh: vi.fn(),
        onOpenTaskTab: vi.fn(),
        onOpenNativeByRowId: vi.fn(),
        onBoardChanged: vi.fn(),
        onToast: vi.fn()
      })
    )
    expect(zhReadyHtml).toContain('写入共享目录文档')
    expect(zhReadyHtml).toContain('补跑端到端校验')
    expect(zhReadyHtml).toContain('data-ready-close-pills=""')
    expect(zhReadyHtml).toMatch(/<textarea[^>]*><\/textarea>/)

    // 3. English locale has zero Han characters
    setLanguagePreference('en')
    const enReadyHtml = renderToStaticMarkup(
      createElement(TriageInboxPanel, {
        visible: true,
        items: [
          {
            ...analyzedItem,
            analysis: {
              ...analyzedItem.analysis!,
              blockerSummary: 'API and tests pass; update shared docs before unlocking downstream.',
              riskReason: 'Routine delivery check',
              recommendedReply: 'Write the API contract to the shared folder.',
              quickOptions: [
                {
                  id: 'opt-0',
                  label: 'Update shared docs',
                  description: 'Unblock downstream frontend task',
                  reply: 'Write the API contract to the shared folder.',
                  action: 'reply',
                  recommended: true
                }
              ]
            }
          }
        ],
        onRefresh: vi.fn(),
        onOpenTaskTab: vi.fn(),
        onOpenNativeByRowId: vi.fn(),
        onBoardChanged: vi.fn(),
        onToast: vi.fn()
      })
    )
    expect(enReadyHtml).toContain('Update shared docs')
    expect(enReadyHtml).toContain('data-ready-close-pills=""')
    expect(enReadyHtml).not.toMatch(/\p{Script=Han}/u)

    // 4. When readyToAccept=true and quickOptions is empty: omits radio cards and highlights green close pill
    setLanguagePreference('zh-CN')
    const acceptReadyHtml = renderToStaticMarkup(
      createElement(TriageInboxPanel, {
        visible: true,
        items: [
          {
            ...analyzedItem,
            analysis: {
              ...analyzedItem.analysis!,
              readyToAccept: true,
              recommendedReply: '',
              quickOptions: []
            }
          }
        ],
        onRefresh: vi.fn(),
        onOpenTaskTab: vi.fn(),
        onOpenNativeByRowId: vi.fn(),
        onBoardChanged: vi.fn(),
        onToast: vi.fn()
      })
    )
    expect(acceptReadyHtml).not.toContain('role="radio"')
    expect(acceptReadyHtml).toContain('bg-[#16A34A]')
    expect(acceptReadyHtml).toContain('仅验收完成，保留 Worktree')
  })
})
