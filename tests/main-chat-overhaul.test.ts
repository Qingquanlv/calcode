import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GanttRow, TaskChatProgressEvent } from '../src/shared/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import { MANUAL_CHAT_TOOLS } from '../src/main/services/calcode-tools'
import { createCliStreamGate } from '../src/main/services/cli-chat-transport'
import {
  CLI_CONTEXT_BUDGET_TOKENS,
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  LARGE_HTTP_CONTEXT_BUDGET_TOKENS,
  resolveContextBudgetForModel
} from '../src/main/services/context-compactor'
import { MemoryStore } from '../src/main/services/memory-store'
import { SettingsStore, type SafeStorageAdapter } from '../src/main/services/settings-store'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { WorkTaskService } from '../src/main/services/work-task-service'

const mockSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
  decryptString: (buf: Buffer) => buf.toString('utf8')
}

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
  })
}

describe('Main Chat P0 & P1 Architecture Overhaul', () => {
  let tempDir: string
  let memoryDir: string
  let cache: AppCacheDb
  let memoryStore: MemoryStore
  let settingsStore: SettingsStore
  let currentNow: number
  const fetchFn = vi.fn<typeof fetch>()

  beforeEach(() => {
    fetchFn.mockReset()
    tempDir = mkdtempSync(join(tmpdir(), 'calcode-main-overhaul-'))
    memoryDir = join(tempDir, 'memory')
    cache = new AppCacheDb(join(tempDir, 'cache.sqlite'))
    memoryStore = new MemoryStore(memoryDir)
    settingsStore = new SettingsStore(cache, mockSafeStorage)
    settingsStore.saveSettings({
      apiKey: 'sk-test-mock',
      baseUrl: 'https://example.test/v1',
      model: 'mock'
    })
    currentNow = new Date(2026, 11, 20, 23, 30, 0).getTime()
  })

  afterEach(() => {
    cache.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  const parseReqBody = (callIdx: number) =>
    JSON.parse(String(fetchFn.mock.calls[callIdx]?.[1]?.body ?? '{}'))

  it('P0-1: carries a 0-token warm handover tail across 04:00 AM rollover while keeping explicit /new blank', async () => {
    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      nowFn: () => currentNow,
      fetchFn,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: currentNow }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    fetchFn.mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            message: {
              content:
                '针对 `calcode::auth-fix`（分支 `feat/warm-rollover`）有两个方案：\n方案 A：仅修 token 刷新；\n方案 B：连同缓存失效一并收敛。'
            }
          }
        ]
      })
    )

    const day1 = await service.sendMessage({
      text: '帮我评估 calcode::auth-fix 在 feat/warm-rollover 上的改造方案',
      windowStart: 0,
      windowEnd: currentNow
    })
    const day1SessionId = day1.assistantMessage.sessionId!

    cache.updateChatSessionState(day1SessionId, {
      compactionSummary: '摘要'.repeat(800) + ' 待办：测试登录 eventId=local-night'
    })

    // Advance past 04:00 AM (local time) into the next logical day
    currentNow = new Date(2026, 11, 21, 9, 15, 0).getTime()
    fetchFn.mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { content: '好的，已按方案 B 推进排期。' } }]
      })
    )

    const day2 = await service.sendMessage({
      text: '按方案 B 推进吧',
      windowStart: 0,
      windowEnd: currentNow
    })
    const day2Session = cache.getActiveChatSession()!
    expect(day2Session.sessionId).not.toBe(day1SessionId)
    expect(day2.assistantMessage.sessionId).toBe(day2Session.sessionId)
    expect(day2Session.compactionSummary).toContain('上一时段末尾对话衔接 (2026-12-20)')
    expect(day2Session.compactionSummary).toContain('calcode::auth-fix')
    expect(day2Session.compactionSummary).toContain('feat/warm-rollover')
    expect(day2Session.compactionSummary).toContain('方案 B')
    expect(day2Session.compactionSummary).toContain('测试登录')
    expect(day2Session.compactionSummary).toContain('eventId=local-night')

    // Zero extra LLM calls: only 2 fetch calls total (Turn 1 + Turn 2), and Turn 2 sees the handover
    expect(fetchFn).toHaveBeenCalledTimes(2)
    const day2WireText = JSON.stringify(parseReqBody(1).messages)
    expect(day2WireText).toContain('方案 B')
    expect(day2WireText).toContain('feat/warm-rollover')

    // Explicit /new (rotateSession) must still start completely blank without carrying handover
    await service.rotateSession()
    const explicitNewSession = cache.getActiveChatSession()!
    expect(explicitNewSession.sessionId).not.toBe(day2Session.sessionId)
    expect(explicitNewSession.compactionSummary).toBeNull()
  })

  it('P0-2: persists structured @ attachment anchors in transcript for Turn 2+ coreference while keeping UI bubbles clean', async () => {
    const ev = cache.createLocalCalendarEvent({
      title: '下午架构评审',
      startAt: new Date('2026-12-21T15:00:00+08:00').getTime(),
      endAt: new Date('2026-12-21T16:00:00+08:00').getTime(),
      calendarName: '工作'
    })
    const row: GanttRow = {
      rowId: 'row-anchor-1',
      taskKey: 'calcode::refactor-auth',
      projectName: 'calcode',
      taskTitle: '鉴权模块重构',
      plannedBlocks: [],
      tool: 'codex',
      sessionId: 'sess-anchor-99',
      sessionTitle: '鉴权模块重构',
      bindingSource: 'manual',
      status: 'answered',
      turns: [],
      startedAt: currentNow - 60_000,
      endedAt: currentNow,
      summary: null
    }

    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      nowFn: () => currentNow,
      fetchFn,
      getBoard: async () => ({ rows: [row], warnings: [], lastSyncedAt: currentNow }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    fetchFn
      .mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: '这两个安排时间上有重叠。' } }] })
      )
      .mockResolvedValueOnce(
        Response.json({ choices: [{ message: { content: '已将日程顺延 1 小时。' } }] })
      )

    const turn1 = await service.sendMessage({
      text: '帮我看下这两个安排冲突吗？',
      attachedRowIds: ['row-anchor-1'],
      attachedEvents: [
        {
          eventId: ev.eventId,
          title: ev.title,
          startAt: ev.startAt,
          endAt: ev.endAt,
          allDay: false,
          calendarName: '工作',
          projectName: 'calcode'
        }
      ],
      windowStart: 0,
      windowEnd: currentNow
    })

    // UI message bubble stays clean without synthetic anchor noise
    expect(turn1.userMessage.content).toBe('帮我看下这两个安排冲突吗？')
    expect(service.getHistory()[0]?.content).toBe('帮我看下这两个安排冲突吗？')

    // Turn 2 has NO attachments (composer auto-cleared them), yet wire history retains exact IDs
    await service.sendMessage({
      text: '把刚才那个日程往后挪一小时',
      windowStart: 0,
      windowEnd: currentNow
    })

    const turn2Messages = parseReqBody(1).messages as Array<{ role: string; content: string }>
    const priorUserMsg = turn2Messages.find(
      (m) => m.role === 'user' && m.content.includes('帮我看下这两个安排冲突吗？')
    )
    expect(priorUserMsg?.content).toContain('[本轮附加引用锚点:')
    expect(priorUserMsg?.content).toContain(`eventId=${ev.eventId}`)
    expect(priorUserMsg?.content).toContain('sessionId=sess-anchor-99')
    expect(priorUserMsg?.content).toContain('rowId=row-anchor-1')
  })

  it('P0-3: injects <memory_live_updates> on the very next turn without mutating the frozen System Prompt prefix', async () => {
    memoryStore.writeMemory({ target: 'memory', content: '- 默认发布分支: main\n', mode: 'replace' })
    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      nowFn: () => currentNow,
      fetchFn,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: currentNow }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    fetchFn
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '收到。' } }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '明白最新约定。' } }] }))

    await service.sendMessage({
      text: '先对齐当前配置',
      windowStart: 0,
      windowEnd: currentNow
    })
    const systemPromptTurn1 = parseReqBody(0).messages[0].content as string
    const userPromptTurn1 = parseReqBody(0).messages.at(-1).content as string
    expect(systemPromptTurn1).toContain('默认发布分支: main')
    expect(userPromptTurn1).not.toContain('<memory_live_updates>')

    // Edit MEMORY.md and USER.md mid-day without rotating session
    memoryStore.writeMemory({
      target: 'memory',
      content: '- 默认发布分支: release/2026-q4\n',
      mode: 'replace'
    })
    memoryStore.writeMemory({
      target: 'user',
      content: '- 回复风格: 结论先行，不写客套话\n',
      mode: 'replace'
    })

    await service.sendMessage({
      text: '现在应该发到哪个分支？',
      windowStart: 0,
      windowEnd: currentNow
    })
    const systemPromptTurn2 = parseReqBody(1).messages[0].content as string
    const userPromptTurn2 = parseReqBody(1).messages.at(-1).content as string

    // Byte-identical system prompt preserves LLM Prompt Cache hit
    expect(systemPromptTurn2).toBe(systemPromptTurn1)
    // Live delta delivered inside <turn_context>
    expect(userPromptTurn2).toContain('<memory_live_updates>')
    expect(userPromptTurn2).toContain('release/2026-q4')
    expect(userPromptTurn2).toContain('结论先行，不写客套话')
  })

  it('P0-4 & P1-5: supports SQLite upward cursor pagination, trigger receipt filtering, and ephemeral scoped threads', async () => {
    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      nowFn: () => currentNow,
      fetchFn,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: currentNow }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    for (const ts of [1000, 2000, 3000, 4000, 5000]) {
      cache.saveTaskChatMessage({
        id: `m-${ts}`,
        role: 'assistant',
        content: `msg-${ts}`,
        createdAt: ts,
        ...(ts === 3000
          ? {
              triggerSource: {
                kind: 'github',
                repo: 'org/repo',
                eventId: 'ghe-ignored-1',
                label: 'ping',
                url: 'https://github.com/org/repo/issues/1'
              }
            }
          : {})
      })
    }

    const latestTwo = service.getHistory({ limit: 2 })
    expect(latestTwo.map((m) => m.id)).toEqual(['m-4000', 'm-5000'])

    const olderTwo = service.getHistory({ limit: 2, beforeCreatedAt: 4000 })
    expect(olderTwo.map((m) => m.id)).toEqual(['m-2000', 'm-3000'])

    const withoutTriggers = service.getHistory({ includeTriggerReceipts: false })
    expect(withoutTriggers.map((m) => m.id)).toEqual(['m-1000', 'm-2000', 'm-4000', 'm-5000'])

    // Ephemeral side thread stays strictly isolated from 'main' session & message list
    const mainSessionBefore = cache.getActiveChatSession('main')
    fetchFn.mockResolvedValueOnce(
      Response.json({ choices: [{ message: { content: '支线诊断结论：主要瓶颈在人工 Review 等待。' } }] })
    )

    const ephRes = await service.sendMessage({
      text: '帮我深入诊断效能看板流效率瓶颈',
      threadId: 'ephemeral:diag-99',
      windowStart: 0,
      windowEnd: currentNow
    })
    expect(ephRes.userMessage.threadId).toBe('ephemeral:diag-99')
    expect(ephRes.assistantMessage.threadId).toBe('ephemeral:diag-99')

    // Main history and main transcript are completely untouched
    expect(service.getHistory().map((m) => m.id)).toEqual([
      'm-1000',
      'm-2000',
      'm-3000',
      'm-4000',
      'm-5000'
    ])
    expect(service.getHistory({ threadId: 'ephemeral:diag-99' })).toHaveLength(2)
    const ephSession = cache.getActiveChatSession('ephemeral:diag-99')
    expect(ephSession).not.toBeNull()
    expect(ephSession?.sessionId).not.toBe(mainSessionBefore?.sessionId)

    // Refuses to discard 'main', cleanly discards ephemeral thread
    expect(service.discardEphemeralThread('main')).toEqual({ ok: false })
    expect(service.discardEphemeralThread('ephemeral:diag-99')).toEqual({ ok: true })
    expect(service.getHistory({ threadId: 'ephemeral:diag-99' })).toEqual([])
    expect(cache.getActiveChatSession('ephemeral:diag-99')).toBeNull()
    expect(service.getHistory()).toHaveLength(5)
  })

  it('P1-6: streams HTTP SSE text deltas, resets pre-tool preamble, assembles streamed tool_calls, and gates CLI tool XML', async () => {
    const progressEvents: TaskChatProgressEvent[] = []
    const states: string[] = []
    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      nowFn: () => currentNow,
      fetchFn,
      onProgress: (ev) => progressEvents.push(ev),
      onState: (key, state) => states.push(`${key}:${state}`),
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: currentNow }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    // Round 1: SSE streams a short preamble + chunked tool_calls JSON
    fetchFn.mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"role":"assistant","content":"先查一下"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"日程…"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_sse_1","type":"function","function":{"name":"list_calendar_events","arguments":"{\\"startAt\\":\\"2026-12-21T00:00:00+08:00\\","}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"endAt\\":\\"2026-12-22T00:00:00+08:00\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n'
      ])
    )
    // Round 2: SSE streams incremental Markdown answer + usage
    fetchFn.mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"role":"assistant","content":"明天日历"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"完全空闲。"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":920,"completion_tokens":18,"total_tokens":938}}\n\n',
        'data: [DONE]\n\n'
      ])
    )

    const res = await service.sendMessage({
      text: '明天日历有空吗？',
      windowStart: 0,
      windowEnd: currentNow
    })

    expect(res.assistantMessage.content).toBe('明天日历完全空闲。')
    expect(states).toEqual([
      'main:thinking', 'main:streaming', 'main:thinking', 'main:tool',
      'main:thinking', 'main:streaming', 'main:answered'
    ])
    expect(res.assistantMessage.toolTrace).toEqual([
      { name: 'list_calendar_events', label: expect.any(String), ok: true }
    ])
    expect(progressEvents.map((e) => e.kind)).toEqual([
      'stream_delta',
      'stream_delta',
      'stream_reset',
      'tool_start',
      'tool_done',
      'stream_delta',
      'stream_delta',
      'done'
    ])
    expect(
      progressEvents
        .filter((e) => e.kind === 'stream_delta')
        .map((e) => e.delta)
    ).toEqual(['先查一下', '日程…', '明天日历', '完全空闲。'])

    // Verify CLI stream gate holds back <calcode_tool_calls> across chunk splits while streaming prose
    const proseChunks: string[] = []
    const proseGate = createCliStreamGate((d) => proseChunks.push(d))
    proseGate.push('这是一段需要逐字流式展示的')
    proseGate.push('参谋长简报正文。')
    proseGate.flush()
    expect(proseChunks.join('')).toBe('这是一段需要逐字流式展示的参谋长简报正文。')

    const toolXmlChunks: string[] = []
    const xmlGate = createCliStreamGate((d) => toolXmlChunks.push(d))
    xmlGate.push('<calcode_tool')
    xmlGate.push('_calls>\n[{"name":"list_tasks","arguments":{}}]\n</calcode_tool_calls>')
    xmlGate.flush()
    expect(toolXmlChunks).toEqual([])
  })

  it('P1-7: converges MANUAL_CHAT_TOOLS to 22 orthogonal tools, supports one-click Undo on submit_automation_task, and adapts context budgets', async () => {
    const toolNames = MANUAL_CHAT_TOOLS.map((t) => t.function.name)
    expect(toolNames).toHaveLength(22)
    expect(toolNames).not.toContain('list_work_tasks')
    expect(toolNames).not.toContain('create_or_update_task')
    expect(toolNames).not.toContain('find_available_slot')
    expect(toolNames).toContain('list_execution_skills')
    expect(toolNames).toContain('list_repo_work_items')
    expect(toolNames).toContain('get_repo_work_item')
    expect(toolNames).toContain('submit_automation_task')
    expect(toolNames).toContain('inspect_automation_status')
    expect(toolNames).toContain('delegate_tag_goal')
    expect(toolNames).toContain('advance_pending_subsessions')

    // Adaptive context budgets
    expect(resolveContextBudgetForModel({ isCli: true, model: 'claude-sonnet-4-6' })).toBe(
      CLI_CONTEXT_BUDGET_TOKENS
    )
    expect(resolveContextBudgetForModel({ model: 'gpt-4o' })).toBe(LARGE_HTTP_CONTEXT_BUDGET_TOKENS)
    expect(resolveContextBudgetForModel({ model: 'deepseek-chat' })).toBe(
      LARGE_HTTP_CONTEXT_BUDGET_TOKENS
    )
    expect(resolveContextBudgetForModel({ model: 'gemini-2.5-pro' })).toBe(
      LARGE_HTTP_CONTEXT_BUDGET_TOKENS
    )
    expect(resolveContextBudgetForModel({ model: 'custom-local-7b' })).toBe(
      DEFAULT_CONTEXT_BUDGET_TOKENS
    )
    expect(resolveContextBudgetForModel({ explicitBudget: 64_000, model: 'gpt-4o' })).toBe(64_000)

    const workTaskService = new WorkTaskService({
      cache,
      now: () => currentNow
    })
    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      workTaskService,
      nowFn: () => currentNow,
      fetchFn,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: currentNow }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    fetchFn
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: 'call-submit-1',
                    type: 'function',
                    function: {
                      name: 'submit_automation_task',
                      arguments: JSON.stringify({
                        title: '重构支付网关',
                        subtaskTitle: '补齐支付契约测试',
                        agentTool: 'codex',
                        startAt: '2026-12-21T14:00:00+08:00',
                        endAt: '2026-12-21T15:00:00+08:00',
                        autoCreateSession: false
                      })
                    }
                  }
                ]
              }
            }
          ]
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { content: '已为你创建任务并排入明天 14:00–15:00 日历。' } }]
        })
      )

    const { assistantMessage } = await service.sendMessage({
      text: '帮我排一个明天下午两点用 Codex 补齐支付契约测试的任务（先别自动拉起）',
      windowStart: 0,
      windowEnd: currentNow
    })

    expect(assistantMessage.actions).toHaveLength(1)
    expect(assistantMessage.actions?.[0]).toMatchObject({
      kind: 'create',
      title: '补齐支付契约测试'
    })
    expect(cache.getEffectiveCalendarEvents()).toHaveLength(1)
    expect(cache.listCalendarAutomations()).toHaveLength(1)
    expect(cache.listCalendarAutomations()[0]?.autoCreateSession).toBe(false)

    // One-click Undo cleans up the calendar event and automation record
    const undone = await service.undoMessage(assistantMessage.id)
    expect(undone.ok).toBe(true)
    expect(undone.message?.undone).toBe(true)
    expect(cache.getEffectiveCalendarEvents()).toHaveLength(0)
    expect(cache.listCalendarAutomations()).toHaveLength(0)
  })
})
