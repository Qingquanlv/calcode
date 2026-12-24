import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  BoardSnapshot,
  GanttRow,
  SessionRuntimeState,
  TaskChatProgressEvent
} from '../src/shared/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import { mapRawEventToCalendarItem } from '../src/shared/calendar-events'
import { pushCalendarChanges } from '../src/main/services/calendar-sync'
import {
  ChatAttachmentStore,
  MAX_CHAT_IMAGES_PER_MESSAGE
} from '../src/main/services/chat-attachment-store'
import type { callCliChatCompletion } from '../src/main/services/cli-chat-transport'
import { SettingsStore, type SafeStorageAdapter } from '../src/main/services/settings-store'
import {
  extractReferencedRows,
  TaskChatService
} from '../src/main/services/task-chat-service'
import { parseExplicitSlashSkill } from '../src/main/services/calcode-skills'
import { executeCalCodeTool, formatToolDisplayLabel, type ToolExecutionContext } from '../src/main/services/calcode-tools'
import { setLanguagePreference } from '../src/shared/i18n'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
)

const mockSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
  decryptString: (buf: Buffer) => buf.toString('utf8')
}

function makeRow(partial: Partial<GanttRow> & { rowId: string; taskTitle: string }): GanttRow {
  return {
    taskKey: `task-${partial.rowId}`,
    projectName: 'opencharmber',
    plannedBlocks: [],
    tool: 'codex',
    sessionId: `sess-${partial.rowId}`,
    sessionTitle: partial.taskTitle,
    bindingSource: 'auto',
    status: 'answered',
    turns: [
      {
        turnIndex: 1,
        userSentAt: 1_700_000_000_000,
        assistantReplyAt: 1_700_000_060_000,
        blueEndAt: 1_700_000_120_000,
        userPreview: '请帮我跑通流程',
        assistantPreview: '已经跑通',
        userText: '请帮我跑通流程',
        assistantText: '已经跑通',
        isQuestioningBack: false
      }
    ],
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_120_000,
    summary: null,
    ...partial
  }
}

describe('TaskChatService (Pure API Function Calling)', () => {
  let tempDir: string
  let cache: AppCacheDb
  let settingsStore: SettingsStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'task-chat-test-'))
    cache = new AppCacheDb(join(tempDir, 'cache.sqlite'))
    settingsStore = new SettingsStore(cache, mockSafeStorage)
  })

  afterEach(() => {
    setLanguagePreference('system')
    cache.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('localizes command defaults and tool labels without rewriting user text or skill IDs', () => {
    setLanguagePreference('zh-CN')
    expect(formatToolDisplayLabel('get_dashboard_metrics', {})).toContain('本周')
    expect(formatToolDisplayLabel('list_tasks', { status: 'answered' })).toBe('查询「已回答」任务')
    setLanguagePreference('en')
    expect(formatToolDisplayLabel('list_tasks', { status: 'answered' })).toContain('Replied')
    expect(parseExplicitSlashSkill('/summary')).toEqual({
      skill: 'summary', label: 'Briefing', cleanedText: 'Run “Briefing”.'
    })
    expect(parseExplicitSlashSkill('/总结 今天 $&')?.cleanedText).toBe('今天 $&')
    expect(formatToolDisplayLabel('get_dashboard_metrics', { range: 'today' })).toContain('Today')
  })

  it('keeps raw status filters intact and returns the same short labels in task and session tools', async () => {
    const rows = [
      makeRow({ rowId: 'review', taskTitle: 'Check changes', status: 'answered' }),
      makeRow({ rowId: 'missing', taskTitle: 'Missing session', status: 'unlinked', bindingSource: 'unavailable' })
    ]
    const ctx: ToolExecutionContext = {
      cache, settingsStore,
      nowMs: 1_700_000_200_000,
      defaultWindowStart: 1_700_000_000_000,
      defaultWindowEnd: 1_700_000_200_000,
      getBoard: async () => ({ rows, warnings: [], lastSyncedAt: 0 }),
      getSessionDetail: async (tool, sessionId) => ({
        state: {
          tool, sessionId, title: 'Check changes', status: 'answered',
          startedAt: null, endedAt: null, lastMessageTs: 0, turns: []
        },
        summary: null
      }),
      searchSessions: async () => [],
      seenRows: new Map(), calendarActions: [], undoEntries: [], loadedSkill: null
    }
    const review = { status: 'answered', statusLabel: '已回答' }
    const listing = await executeCalCodeTool('list_tasks', { status: 'answered' }, ctx)
    expect(listing.result).toMatchObject({ total: 1, tasks: [{ ...review, needsHumanAction: true }] })
    const detail = await executeCalCodeTool('get_session_turns', { tool: 'codex', sessionId: rows[0].sessionId }, ctx)
    expect(detail.result).toMatchObject(review)
    const missing = await executeCalCodeTool('list_tasks', { status: 'unlinked' }, ctx)
    expect(missing.result).toMatchObject({ total: 1, tasks: [{ status: 'unlinked', statusLabel: '不可用' }] })
  })

  it('rejects requests when API key is not configured', async () => {
    const service = new TaskChatService({
      cache,
      settingsStore,
      getBoard: async () => ({
        rows: [],
        warnings: [],
        lastSyncedAt: 0
      }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    await expect(
      service.sendMessage({
        text: '查一下今天任务',
        windowStart: 0,
        windowEnd: Date.now()
      })
    ).rejects.toThrow('未配置大模型 API Key')
  })

  it.each(['cancel', 'network error'] as const)(
    'keeps completed calendar operations visible and undoable after a %s',
    async (failure) => {
      settingsStore.saveSettings({ apiKey: 'key-a' })
      const create = (id: string) => ({
        id,
        type: 'function',
        function: {
          name: 'create_calendar_event',
          arguments: JSON.stringify({
            title: id,
            startAt: '2026-12-19T10:00:00+08:00',
            agentTool: 'codex',
            allDay: 'false',
            autoCreateSession: 'false',
            createWorktree: 'false'
          })
        }
      })
      const calls = failure === 'cancel' ? [create('first'), create('second')] : [create('first')]
      const fetchFn = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({
          choices: [{ message: { role: 'assistant', content: null, tool_calls: calls } }]
        }))
        .mockRejectedValueOnce(new Error('offline'))
      const service = new TaskChatService({
        cache,
        settingsStore,
        getBoard: vi.fn(),
        getSessionDetail: vi.fn(),
        searchSessions: vi.fn(),
        fetchFn,
        onProgress(event) {
          if (failure === 'cancel' && event.kind === 'tool_done') service.cancelActive()
        }
      })

      const { assistantMessage } = await service.sendMessage({
        text: '安排日程',
        windowStart: 0,
        windowEnd: Date.now()
      })
      expect(assistantMessage.content).toContain(failure === 'cancel' ? '停止' : '中断')
      expect(assistantMessage.content).toContain('撤销')
      expect(assistantMessage.actions).toHaveLength(1)
      expect(cache.getTaskChatMessage(assistantMessage.id)?.undoEntries).toHaveLength(1)
      expect(cache.getEffectiveCalendarEvents()).toMatchObject([{ title: 'first', allDay: false }])
      expect(cache.listCalendarAutomations()).toMatchObject([
        { autoCreateSession: false, createWorktree: false }
      ])
      expect(fetchFn).toHaveBeenCalledTimes(failure === 'cancel' ? 1 : 2)
      const entries = cache.listChatTranscriptEntries(assistantMessage.sessionId!)
      expect(entries.map((e) => e.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
      expect(JSON.parse(entries[1].toolCallsJson!)).toMatchObject([{ id: 'first' }])
      expect(entries[2].toolCallId).toBe('first')
      expect((await service.undoMessage(assistantMessage.id)).ok).toBe(true)
      expect(cache.getEffectiveCalendarEvents()).toEqual([])
      expect(cache.listCalendarAutomations()).toEqual([])
    }
  )

  it('extracts clickable task references mentioned in assistant reply', () => {
    const r1 = makeRow({ rowId: 'r1', taskTitle: '测试执行流程' })
    const r2 = makeRow({ rowId: 'r2', taskTitle: 'Docker优化' })

    const refs = extractReferencedRows(
      [r1, r2],
      '当前需要优先处理「测试执行流程」，其次是「Docker优化」。'
    )
    expect(refs.map((r) => r.rowId)).toEqual(['r1', 'r2'])
  })

  it('keeps explicit row references scoped when several calendar events share a title', () => {
    const rows = ['one', 'two'].map(rowId => makeRow({ rowId, taskKey: rowId, taskTitle: 'Deploy' }))
    const refs = extractReferencedRows(rows, 'Deploy', ['two'])
    expect(refs.map(row => row.rowId)).toEqual(['two'])
    expect(extractReferencedRows(rows, 'Deploy')).toEqual([])
    expect(extractReferencedRows(rows, 'Deploy', ['two', 'one']).map(row => row.rowId)).toEqual(['two', 'one'])
    expect(extractReferencedRows([rows[0]], 'Deploy', ['two'])).toEqual([])
  })

  it('undoes a pushed chat event by its EventKit ID without editing titles or message text', async () => {
    const draft = cache.createLocalCalendarEvent({ title: 'Test', startAt: 100, endAt: 200 })
    const id = draft.eventId
    const action = { kind: 'create' as const, eventId: id, title: id, summary: id, ok: true }
    cache.saveTaskChatMessage({
      id: 'message', role: 'assistant', content: id, createdAt: 100,
      actions: [action, { ...action, eventId: 'other' }],
      undoEntries: [{ kind: 'delete_created', eventId: id, baseEventId: id }]
    })
    const target = { eventId: 'saved', baseEventId: 'saved' }
    await pushCalendarChanges(cache, cache.getLocalCalendarCache().pendingOps,
      async () => ({ ...draft, ...target }))
    expect(cache.getTaskChatMessage('message')).toMatchObject({
      content: id,
      actions: [{ ...action, eventId: 'saved' }, { ...action, eventId: 'other' }],
      undoEntries: [{ kind: 'delete_created', ...target }]
    })
    const service = new TaskChatService({
      cache, settingsStore, getBoard: vi.fn(),
      getSessionDetail: vi.fn(), searchSessions: vi.fn()
    })
    expect((await service.undoMessage('message')).ok).toBe(true)
    expect(cache.getEffectiveCalendarEvents()).toEqual([])
    expect(cache.getLocalCalendarCache().pendingOps).toMatchObject([
      { kind: 'delete', eventId: 'saved', input: target }
    ])
  })

  it('uses the latest draft for a chat edit and never resolves a recurring series ID to an arbitrary occurrence', async () => {
    settingsStore.saveSettings({ apiKey: 'test' })
    const events = [1000, 2000].map(startAt => mapRawEventToCalendarItem({
      eventId: 'series::' + startAt, baseEventId: 'series', isRecurring: true,
      occurrenceAt: startAt, startAt, endAt: startAt + 500, title: 'Standup', projectName: 'Demo',
      calendarName: 'Work', calendarType: 'local'
    }))
    cache.mergeCalendarEventsCache(0, 5000, events)
    const call = (name: string, args: object) => ({
      id: name, type: 'function', function: { name, arguments: JSON.stringify(args) }
    })
    const tools = (...tool_calls: ReturnType<typeof call>[]) =>
      Response.json({ choices: [{ message: { tool_calls } }] })
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(tools(call('list_calendar_events', { startAt: 0, endAt: 5000 })))
      .mockImplementationOnce(async () => {
        cache.updateLocalCalendarEvent({
          eventId: events[0].eventId, title: 'Standup', projectName: 'Demo',
          startAt: 1000, endAt: 1500, notes: 'user edit'
        })
        return tools(
          call('update_calendar_event', { eventId: events[0].eventId, title: 'Planning' }),
          call('delete_calendar_event', { eventId: 'series' })
        )
      })
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'Done' } }] }))
    const service = new TaskChatService({
      cache, settingsStore, getBoard: vi.fn(), getSessionDetail: vi.fn(), searchSessions: vi.fn(), fetchFn
    })
    const { assistantMessage } = await service.sendMessage({ text: '调整日程', windowStart: 0, windowEnd: 5000 })
    expect(assistantMessage.actions?.map(a => a.eventId)).toEqual(['series::1000'])
    expect(cache.getEffectiveCalendarEvents()).toMatchObject([
      { title: 'Planning', projectName: 'Demo', notes: 'user edit' }, { title: 'Standup', projectName: 'Demo' }
    ])
    expect((await service.undoMessage(assistantMessage.id)).ok).toBe(true)
    expect(cache.getEffectiveCalendarEvents()[0]).toMatchObject({
      projectName: 'Demo', title: 'Standup', notes: 'user edit'
    })
  })

  it('tracks each pushed ID during a manual turn and undoes only its net changes', async () => {
    settingsStore.saveSettings({ apiKey: 'key-a' })
    const call = (id: string, name: string, args: object) => ({
      id, type: 'function', function: { name, arguments: JSON.stringify(args) }
    })
    const tools = (...tool_calls: ReturnType<typeof call>[]) =>
      Response.json({ choices: [{ message: { tool_calls } }] })
    const targetA = { eventId: 'saved-A', baseEventId: 'series-A', occurrenceAt: 1000 }
    const targetB = { eventId: 'saved-B', baseEventId: 'saved-B' }
    let removedId = ''
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(tools(...['A', 'B', 'C'].map(title =>
        call(title, 'create_calendar_event', { title, startAt: 1000 })
      )))
      .mockImplementationOnce(async () => {
        const [a, b, c] = cache.getEffectiveCalendarEvents()
        removedId = c.eventId
        // B is pushed before its edit. The model still knows only its local ID.
        await pushCalendarChanges(cache, [cache.getLocalCalendarCache().pendingOps[1]],
          async () => ({ ...b, ...targetB }))
        return tools(
          call('editA', 'update_calendar_event', { eventId: a.eventId, title: 'edited A' }),
          call('editB', 'update_calendar_event', { eventId: b.eventId, title: 'edited B' }),
          call('moveB', 'update_calendar_event', { eventId: b.eventId, startAt: 2000 }),
          call('removeC', 'delete_calendar_event', { eventId: c.eventId })
        )
      })
      .mockImplementationOnce(async () => {
        const a = cache.getEffectiveCalendarEvents().find(ev => ev.title === 'edited A')!
        const creates = cache.getLocalCalendarCache().pendingOps.filter(op => op.kind === 'create')
        await pushCalendarChanges(cache, creates, async () => ({ ...a, ...targetA }))
        return Response.json({ choices: [{ message: { content: 'Done' } }] })
      })
    const service = new TaskChatService({
      cache, settingsStore, getBoard: vi.fn(),
      getSessionDetail: vi.fn(), searchSessions: vi.fn(), fetchFn
    })
    const { assistantMessage, createdCalendarEventIds } = await service.sendMessage({
      text: '调整日程', windowStart: 0, windowEnd: 10000
    })
    const ids = ['saved-A', 'saved-B', removedId]
    expect(assistantMessage.content).toBe('Done')
    expect(createdCalendarEventIds).toEqual(ids)
    const targets = [...ids, 'saved-A', 'saved-B', 'saved-B', removedId]
    expect(assistantMessage.actions?.map(a => a.eventId)).toEqual(targets)
    expect(cache.getTaskChatMessage(assistantMessage.id)?.undoEntries?.map(e => e.eventId)).toEqual(targets)
    expect(cache.getEffectiveCalendarEvents().sort((a, b) => a.startAt - b.startAt)).toMatchObject([
      { title: 'edited A' }, { title: 'edited B', startAt: 2000 }
    ])
    expect((await service.undoMessage(assistantMessage.id)).ok).toBe(true)
    expect(cache.getEffectiveCalendarEvents()).toEqual([])
    expect(cache.getLocalCalendarCache().pendingOps).toMatchObject([
      { kind: 'delete', input: targetB }, { kind: 'delete', input: targetA }
    ])
  })

  it('leaves undo retryable without partial edits when a legacy draft ID no longer exists', async () => {
    const draft = cache.createLocalCalendarEvent({ title: 'Keep', startAt: 100, endAt: 200 })
    cache.saveTaskChatMessage({
      id: 'message', role: 'assistant', content: 'Done', createdAt: 100,
      undoEntries: [
        { kind: 'delete_created', eventId: 'local-missing' },
        { kind: 'delete_created', eventId: draft.eventId }
      ]
    })
    const service = new TaskChatService({
      cache, settingsStore, getBoard: vi.fn(),
      getSessionDetail: vi.fn(), searchSessions: vi.fn()
    })
    expect((await service.undoMessage('message')).ok).toBe(false)
    expect(cache.getTaskChatMessage('message')?.undone).toBe(false)
    expect(cache.getEffectiveCalendarEvents()).toMatchObject([{ eventId: draft.eventId }])
  })

  it('rejects unknown legacy trigger tools in manual chat without mutating interrupted triggers', async () => {
    settingsStore.saveSettings({ apiKey: 'key-a' })
    const project = cache.upsertProjectByPath(tempDir, 'Bound')
    const binding = cache.upsertGithubBinding({
      repo: 'local/bound', projectId: project.id, agentTool: 'codex'
    })
    const { event } = cache.insertGithubTriggerEventIfNew({
      bindingId: binding.id, repo: binding.repo, threadId: 'local/bound#3', externalId: 'issue-3',
      senderLogin: 'user', senderType: 'human', addressed: true, labels: [], kind: 'issue',
      title: 'Fix tests', body: 'external-content', url: 'https://example.test/3',
      status: 'interrupted', eventAt: Date.now()
    })
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: [
        {
          id: 'legacy_call',
          type: 'function',
          function: {
            name: 'record_trigger_decision',
            arguments: JSON.stringify({ eventId: event.id, outcome: 'ignore' })
          }
        }
      ] } }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'Blocked' } }] }))
    const service = new TaskChatService({
      cache, settingsStore, getBoard: vi.fn(),
      getSessionDetail: vi.fn(), searchSessions: vi.fn(), fetchFn
    })
    const { assistantMessage } = await service.sendMessage({ text: 'test', windowStart: 0, windowEnd: 1 })
    expect(assistantMessage.toolTrace).toMatchObject([{ name: 'record_trigger_decision', ok: false }])
    expect(cache.getGithubTriggerEvent(event.id)?.status).toBe('interrupted')
  })

  it('executes multi-step OpenAI Function Calling loop (list_tasks -> get_session_turns -> answer) and persists toolTrace', async () => {
    settingsStore.saveSettings({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-test-123'
    })

    const r1 = makeRow({
      rowId: 'r1',
      projectName: 'opencharmber',
      taskTitle: '测试执行流程',
      status: 'questioning'
    })
    const snapshot: BoardSnapshot = {
      rows: [r1],
      warnings: [],
      lastSyncedAt: Date.now()
    }
    const deepState: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 'sess-r1',
      title: '测试执行流程',
      status: 'questioning',
      startedAt: 1_700_000_000_000,
      endedAt: null,
      lastMessageTs: 1_700_000_180_000,
      turns: [
        {
          turnIndex: 1,
          userSentAt: 1_700_000_000_000,
          assistantReplyAt: 1_700_000_180_000,
          blueEndAt: null,
          userPreview: '打开卖家工作台看一下',
          assistantPreview: '请问需要自动创建测试店铺吗？',
          userText: '打开卖家工作台看一下',
          assistantText: '请问需要自动创建测试店铺吗？',
          isQuestioningBack: true
        }
      ]
    }

    const getBoard = vi.fn(async () => snapshot)
    const getSessionDetail = vi.fn(async () => ({ state: deepState, summary: null }))
    const progressEvents: TaskChatProgressEvent[] = []

    let callCount = 0
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      callCount += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        tools?: Array<{ function: { name: string } }>
        messages?: Array<{ role: string; content?: string }>
      }
      expect(body.tools?.map((t) => t.function.name)).toContain('list_tasks')
      expect(body.tools?.map((t) => t.function.name)).toContain('create_calendar_event')
      expect(body.tools?.map((t) => t.function.name)).toContain('list_repo_work_items')
      expect(body.tools?.map((t) => t.function.name)).toContain('get_repo_work_item')

      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'list_tasks', arguments: '{"status":"questioning"}' }
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200 }
        )
      }

      if (callCount === 2) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_2',
                      type: 'function',
                      function: {
                        name: 'get_session_turns',
                        arguments: '{"tool":"codex","sessionId":"sess-r1","limit":10}'
                      }
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200 }
        )
      }

      // Third round: verify tool output reached model and return final answer
      const toolOutputs = (body.messages ?? [])
        .filter((m) => m.role === 'tool')
        .map((m) => m.content ?? '')
        .join('\n')
      expect(toolOutputs).toContain('请问需要自动创建测试店铺吗？')

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '当前只有「测试执行流程」卡在反问中，正在等待你确认是否自动创建测试店铺。'
              }
            }
          ]
        }),
        { status: 200 }
      )
    })

    const service = new TaskChatService({
      cache,
      settingsStore,
      getBoard,
      getSessionDetail,
      searchSessions: async () => [],
      onProgress: (ev) => progressEvents.push(ev),
      fetchFn: mockFetch as unknown as typeof fetch
    })

    const { assistantMessage } = await service.sendMessage({
      text: '哪些任务卡在反问中？帮我看看具体原因',
      windowStart: 0,
      windowEnd: Date.now()
    })

    expect(callCount).toBe(3)
    expect(getBoard).toHaveBeenCalledTimes(1)
    expect(getSessionDetail).toHaveBeenCalledWith('codex', 'sess-r1')
    expect(assistantMessage.toolTrace).toHaveLength(2)
    expect(assistantMessage.toolTrace?.map((t) => t.name)).toEqual([
      'list_tasks',
      'get_session_turns'
    ])
    expect(assistantMessage.referencedRows?.map((r) => r.rowId)).toEqual(['r1'])
    expect(progressEvents.map((e) => e.kind)).toEqual([
      'tool_start',
      'tool_done',
      'tool_start',
      'tool_done',
      'done'
    ])
    expect(assistantMessage.skill).toBeUndefined()

    const persisted = service.getHistory()
    expect(persisted).toHaveLength(2)
    expect(persisted[1].toolTrace).toHaveLength(2)
  })

  it('supports progressive-disclosure autonomous load_skill tool calls and explicit /slash commands without regex guessing', async () => {
    expect(parseExplicitSlashSkill('/拆解 把登录重构一下')).toMatchObject({
      skill: 'breakdown',
      cleanedText: '把登录重构一下'
    })
    expect(parseExplicitSlashSkill('/规划 明天上午')).toMatchObject({
      skill: 'planning',
      cleanedText: '明天上午'
    })
    expect(parseExplicitSlashSkill('/总结 今天')).toMatchObject({
      skill: 'summary',
      cleanedText: '今天'
    })
    // Normal natural-language text returns null (no regex guessing)
    expect(parseExplicitSlashSkill('帮我做一份今日复盘和排期')).toBeNull()

    settingsStore.saveSettings({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o',
      apiKey: 'sk-test'
    })

    // 1. Autonomous load_skill via tool calling on natural-language prompt
    let round = 0
    let naturalSystemPrompt = ''
    const naturalProgress: TaskChatProgressEvent[] = []
    const naturalFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      round += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content: string }>
      }
      if (round === 1) {
        naturalSystemPrompt = body.messages?.[0]?.content ?? ''
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_skill_1',
                      type: 'function',
                      function: { name: 'load_skill', arguments: JSON.stringify({ skill: 'summary' }) }
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200 }
        )
      }

      const toolPayload = (body.messages ?? [])
        .filter((m) => m.role === 'tool')
        .map((m) => m.content)
        .join('\n')
      expect(toolPayload).toContain('参谋长总结与复盘')

      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '已完成参谋长简报' } }]
        }),
        { status: 200 }
      )
    })

    const service = new TaskChatService({
      cache,
      settingsStore,
      getBoard: async () => ({
        rows: [],
        warnings: [],
        lastSyncedAt: 0
      }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      onProgress: (ev) => naturalProgress.push(ev),
      fetchFn: naturalFetch as unknown as typeof fetch
    })

    const autoRes = await service.sendMessage({
      text: '帮我看看今天进展怎么样',
      windowStart: 0,
      windowEnd: 1
    })
    expect(naturalSystemPrompt).toContain('可用专业 Skill（按需调用 load_skill 工具读取')
    expect(autoRes.assistantMessage.skill).toBe('summary')
    expect(autoRes.assistantMessage.toolTrace?.map((t) => t.name)).toEqual(['load_skill'])
    expect(naturalProgress.some((e) => e.kind === 'skill_selected' && e.skill === 'summary')).toBe(
      true
    )

    // 2. Explicit /拆解 slash command injects instructions directly
    let slashSystemPrompt = ''
    let slashUserPrompt = ''
    const slashFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content: string }>
      }
      slashSystemPrompt = body.messages?.[0]?.content ?? ''
      slashUserPrompt = body.messages?.at(-1)?.content ?? ''
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '已拆解为 3 个子任务' } }]
        }),
        { status: 200 }
      )
    })

    const slashService = new TaskChatService({
      cache,
      settingsStore,
      getBoard: async () => ({
        rows: [],
        warnings: [],
        lastSyncedAt: 0
      }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      fetchFn: slashFetch as unknown as typeof fetch
    })

    const slashRes = await slashService.sendMessage({
      text: '/拆解 重构用户权限系统',
      windowStart: 0,
      windowEnd: 1
    })

    expect(slashRes.assistantMessage.skill).toBe('breakdown')
    expect(slashSystemPrompt).toContain('多 Agent 并行工作流核心常识')
    expect(slashSystemPrompt).toContain('严禁机械做减法')
    // Explicit /slash instructions now live in per-turn <turn_context> so system prompt stays KV-cacheable
    expect(slashUserPrompt).toContain('<turn_context>')
    expect(slashUserPrompt).toContain('Skill：工作拆分')
    expect(slashUserPrompt).toContain('重构用户权限系统')
  })

  it('sends stable x-opencode-session and User-Agent headers for opencode.ai endpoints and rotates on clearHistory', async () => {
    settingsStore.saveSettings({
      baseUrl: 'https://opencode.ai/zen/go/v1',
      model: 'glm-5',
      apiKey: 'oc-test-key'
    })

    const capturedHeaders: Array<Record<string, string>> = []
    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      capturedHeaders.push((init?.headers ?? {}) as Record<string, string>)
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '收到' } }]
        }),
        { status: 200 }
      )
    })

    const service = new TaskChatService({
      cache,
      settingsStore,
      getBoard: async () => ({
        rows: [],
        warnings: [],
        lastSyncedAt: 0
      }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      fetchFn: mockFetch as unknown as typeof fetch
    })

    await service.sendMessage({ text: '第一句', windowStart: 0, windowEnd: 1 })
    await service.sendMessage({ text: '第二句', windowStart: 0, windowEnd: 1 })
    service.clearHistory()
    await service.sendMessage({ text: '清空后第一句', windowStart: 0, windowEnd: 1 })

    expect(capturedHeaders).toHaveLength(3)
    expect(capturedHeaders[0]['User-Agent']).toMatch(/^calcode\//)
    expect(capturedHeaders[0]['x-opencode-session']).toMatch(/^calcode-main-/)
    expect(capturedHeaders[1]['x-opencode-session']).toBe(capturedHeaders[0]['x-opencode-session'])
    expect(capturedHeaders[2]['x-opencode-session']).not.toBe(
      capturedHeaders[0]['x-opencode-session']
    )

    // Non-opencode endpoints should not receive x-opencode-session
    settingsStore.saveSettings({
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
      apiKey: 'sk-test'
    })
    await service.sendMessage({ text: 'OpenAI 端点', windowStart: 0, windowEnd: 1 })
    expect(capturedHeaders[3]['x-opencode-session']).toBeUndefined()
  })

  it('reads, creates, updates, deletes, and undoes calendar events purely via local SQLite (zero macOS EventKit calls)', async () => {
    settingsStore.saveSettings({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o',
      apiKey: 'sk-test'
    })

    const dayStart = new Date(2026, 11, 19, 0, 0, 0, 0).getTime()
    const dayEnd = new Date(2026, 11, 19, 23, 59, 59, 999).getTime()
    const evStart = new Date(2026, 11, 19, 10, 0, 0, 0).getTime()
    const evEnd = new Date(2026, 11, 19, 11, 0, 0, 0).getTime()

    // Seed local SQLite calendar cache (no EventKit helper exists at /nonexistent/helper)
    cache.saveLocalCalendarCache({
      events: [
        {
          eventId: 'evt-sqlite-1',
          baseEventId: 'evt-sqlite-1',
          title: '本地日历事件',
          projectName: 'ASG',
          calendarName: '工作',
          calendarType: 'local',
          startAt: evStart,
          endAt: evEnd,
          allDay: false,
          notes: '来自 SQLite',
          isRecurring: false,
          isReadOnly: false
        }
      ],
      calendars: [{ name: '工作', type: 'local', allowsModifications: true }],
      defaultCalendarName: '工作',
      pendingOps: [],
      updatedAt: dayStart
    })

    let round = 0
    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      round += 1
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content?: string }>
      }
      if (round === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'cal_1',
                      type: 'function',
                      function: {
                        name: 'list_calendar_events',
                        arguments: JSON.stringify({
                          startAt: new Date(dayStart).toISOString(),
                          endAt: new Date(dayEnd).toISOString()
                        })
                      }
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200 }
        )
      }
      if (round === 2) {
        // Verify list_calendar_events returned the SQLite event
        const toolPayload = body.messages
          .filter((m) => m.role === 'tool')
          .map((m) => m.content ?? '')
          .join('\n')
        expect(toolPayload).toContain('local_sqlite')
        expect(toolPayload).toContain('本地日历事件')

        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'cal_2',
                      type: 'function',
                      function: {
                        name: 'create_calendar_event',
                        arguments: JSON.stringify({
                          projectName: 'ASG',
                          title: '新增本地块',
                          startAt: new Date(2026, 11, 19, 14, 0, 0, 0).toISOString(),
                          endAt: new Date(2026, 11, 19, 15, 0, 0, 0).toISOString()
                        })
                      }
                    }
                  ]
                }
              }
            ]
          }),
          { status: 200 }
        )
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '已在本地日历新增「新增本地块」。' } }]
        }),
        { status: 200 }
      )
    })

    const service = new TaskChatService({
      cache,
      settingsStore,
      getBoard: async () => ({
        rows: [],
        warnings: [],
        lastSyncedAt: 0
      }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      fetchFn: mockFetch as unknown as typeof fetch
    })

    const res = await service.sendMessage({
      text: '查一下今天日历并在下午2点加一个任务',
      windowStart: dayStart,
      windowEnd: dayEnd
    })

    expect(res.assistantMessage.actions).toHaveLength(1)
    expect(cache.listEffectiveCalendarEventsInWindow(dayStart, dayEnd)).toMatchObject([
      { projectName: 'ASG', title: '本地日历事件' },
      { projectName: 'ASG', title: '新增本地块' }
    ])
    expect(cache.getLocalCalendarCache().pendingOps).toHaveLength(1)

    // Undo operates purely on local SQLite (no EventKit helper needed)
    const undoRes = await service.undoMessage(res.assistantMessage.id)
    expect(undoRes.ok).toBe(true)
    expect(cache.listEffectiveCalendarEventsInWindow(dayStart, dayEnd)).toHaveLength(1)
    expect(cache.getLocalCalendarCache().pendingOps).toHaveLength(0)
  })

  it('injects attached calendar events (with redacted notes) and unlinked Gantt rows into <turn_context> and persists attachedEvents', async () => {
    const fakeSecretToken = ['sk', 'secretEventNote1234567890abcdef'].join('-')
    settingsStore.saveSettings({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-test',
      apiKey: 'test-attach-key'
    })

    const startAt = new Date(2026, 11, 18, 14, 30, 0, 0).getTime()
    const endAt = new Date(2026, 11, 18, 16, 0, 0, 0).getTime()
    const createdEvent = cache.createLocalCalendarEvent({
      projectName: 'FDA',
      title: 'review eval 和 retro',
      startAt,
      endAt,
      allDay: false,
      notes: `注意不要泄露 ${fakeSecretToken}`,
      calendarName: 'Work'
    })

    let capturedUserPrompt = ''
    const mockFetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages?: Array<{ role: string; content: string }>
      }
      capturedUserPrompt = body.messages?.at(-1)?.content ?? ''
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '已收到日程和任务引用。' } }]
        }),
        { status: 200 }
      )
    })

    const unlinkedRow: GanttRow = {
      rowId: 'fda::design::unlinked',
      taskKey: 'fda::design',
      projectName: 'FDA',
      taskTitle: '整理评审清单',
      plannedBlocks: [{ eventId: 'ev-unlinked-1', calendarName: 'Work', startAt, endAt }],
      tool: null,
      sessionId: null,
      sessionTitle: null,
      bindingSource: 'none',
      status: 'unlinked',
      startedAt: null,
      endedAt: null,
      turns: [],
      summary: null
    }

    const service = new TaskChatService({
      cache,
      settingsStore,
      getBoard: async () => ({
        rows: [unlinkedRow],
        warnings: [],
        lastSyncedAt: 0
      }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      fetchFn: mockFetch as unknown as typeof fetch
    })

    const res = await service.sendMessage({
      text: '帮我把这两个挪到明天下午',
      windowStart: startAt - 3_600_000,
      windowEnd: endAt + 3_600_000,
      attachedRowIds: [unlinkedRow.rowId],
      attachedEvents: [
        {
          eventId: createdEvent.eventId,
          title: createdEvent.title,
          projectName: createdEvent.projectName ?? undefined,
          startAt: createdEvent.startAt,
          endAt: createdEvent.endAt,
          allDay: createdEvent.allDay,
          calendarName: createdEvent.calendarName
        }
      ],
      activeSection: 'calendar'
    })

    expect(capturedUserPrompt).toContain('<turn_context>')
    expect(capturedUserPrompt).toContain(`eventId=${createdEvent.eventId}`)
    expect(capturedUserPrompt).toContain('review eval 和 retro')
    expect(capturedUserPrompt).not.toContain(fakeSecretToken)
    expect(capturedUserPrompt).toContain('整理评审清单')
    expect(capturedUserPrompt).toContain('eventIds=ev-unlinked-1')
    expect(res.userMessage.attachedEvents).toHaveLength(1)
    expect(res.userMessage.attachedEvents?.[0].eventId).toBe(createdEvent.eventId)

    const saved = cache.listTaskChatMessages()
    const persistedUser = saved.find((m) => m.id === res.userMessage.id)
    expect(persistedUser?.attachedEvents?.[0].eventId).toBe(createdEvent.eventId)
  })

  it('supports image-only HTTP turns, persists metadata without base64, hydrates history, and sends only text history on follow-up turns', async () => {
    settingsStore.saveSettings({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o',
      apiKey: 'test-vision-key'
    })
    const attachmentDir = join(tempDir, 'attachments')
    const attachmentStore = new ChatAttachmentStore(attachmentDir, {
      createThumbnailFn: () => null
    })
    const savedImage = attachmentStore.saveFromBuffer(TINY_PNG, { name: 'diagram.png' })

    const capturedBodies: Array<{ messages?: Array<{ role: string; content?: unknown }> }> = []
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body ?? '{}')))
      return Response.json({
        choices: [{ message: { role: 'assistant', content: `收到第 ${capturedBodies.length} 轮` } }]
      })
    })

    const service = new TaskChatService({
      cache,
      settingsStore,
      attachmentStore,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      fetchFn: mockFetch as unknown as typeof fetch
    })

    const turn1 = await service.sendMessage({
      text: '',
      windowStart: 0,
      windowEnd: 1,
      attachedImages: [savedImage]
    })

    expect(turn1.userMessage.content).toBe('')
    expect(turn1.userMessage.attachedImages).toHaveLength(1)
    expect(turn1.userMessage.attachedImages?.[0].previewDataUrl).toMatch(/^data:image\/png;base64,/)

    const turn1UserWire = capturedBodies[0].messages?.at(-1)
    expect(Array.isArray(turn1UserWire?.content)).toBe(true)
    const parts = turn1UserWire?.content as Array<{
      type: string
      text?: string
      image_url?: { url: string }
    }>
    expect(parts).toHaveLength(2)
    expect(parts[0]).toMatchObject({ type: 'text' })
    expect(parts[0].text).toContain('请查看我附上的图片并回复。')
    expect(parts[1]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${TINY_PNG.toString('base64')}` }
    })

    // Raw DB rows must NOT store previewDataUrl or data:image base64.
    const rawPersisted = cache.listTaskChatMessages().find((m) => m.id === turn1.userMessage.id)
    expect(rawPersisted?.content).toBe('')
    expect(rawPersisted?.attachedImages?.[0].storageName).toBe(savedImage.storageName)
    expect(rawPersisted?.attachedImages?.[0].previewDataUrl).toBeUndefined()

    const transcript = cache.listChatTranscriptEntries(turn1.userMessage.sessionId!)
    const userTranscript = transcript.find((e) => e.role === 'user')
    expect(userTranscript?.content).toContain('[本轮附带图片: diagram.png (1x1)]')
    expect(userTranscript?.content).not.toContain('data:image')

    // getHistory() hydrates previewDataUrl.
    const hydrated = service.getHistory()
    const hydratedUser = hydrated.find((m) => m.id === turn1.userMessage.id)
    expect(hydratedUser?.attachedImages?.[0].previewDataUrl).toMatch(/^data:image\/png;base64,/)

    // Second turn must send ONLY text history (no historical image_url re-uploaded).
    await service.sendMessage({
      text: '继续总结一下重点',
      windowStart: 0,
      windowEnd: 1
    })

    const turn2Payload = JSON.stringify(capturedBodies[1])
    expect(turn2Payload).not.toContain('image_url')
    expect(turn2Payload).not.toContain('data:image')
    expect(turn2Payload).toContain('[本轮附带图片: diagram.png (1x1)]')
  })

  it('passes resolved CliChatImageInput[] to CLI providers and injects local file paths into <turn_context> for agy and deepseek-harness', async () => {
    const attachmentStore = new ChatAttachmentStore(join(tempDir, 'cli-attachments'), {
      createThumbnailFn: () => null
    })
    const img = attachmentStore.saveFromBuffer(TINY_PNG, { name: 'ui-shot.png' })
    const expectedPath = attachmentStore.resolveImagePath(img.storageName)!

    const cliCalls: Array<Parameters<typeof callCliChatCompletion>[0]> = []
    const cliChatCompletionFn = vi.fn(async (params: Parameters<typeof callCliChatCompletion>[0]) => {
      cliCalls.push(params)
      return {
        choices: [{ message: { role: 'assistant', content: 'CLI 已查看图片' } }]
      }
    })

    const service = new TaskChatService({
      cache,
      settingsStore,
      attachmentStore,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      cliChatCompletionFn: cliChatCompletionFn as unknown as typeof callCliChatCompletion
    })

    await service.sendMessage({
      text: '看看这张截图',
      providerId: 'agent:codex',
      windowStart: 0,
      windowEnd: 1,
      attachedImages: [img]
    })

    expect(cliCalls[0].tool).toBe('codex')
    expect(cliCalls[0].images).toEqual([
      { path: expectedPath, name: 'ui-shot.png', mimeType: 'image/png' }
    ])
    const codexUserPrompt = String(cliCalls[0].messages.at(-1)?.content ?? '')
    expect(codexUserPrompt).not.toContain('[用户附带本地图片文件:')

    // Next CLI turn without images does not re-attach historical images.
    await service.sendMessage({
      text: '下一步做什么？',
      providerId: 'agent:codex',
      windowStart: 0,
      windowEnd: 1
    })
    expect(cliCalls[1].images).toBeUndefined()

    await service.sendMessage({
      text: 'AGY 分析',
      providerId: 'agent:agy',
      windowStart: 0,
      windowEnd: 1,
      attachedImages: [img]
    })
    expect(cliCalls[2].tool).toBe('agy')
    expect(cliCalls[2].images).toEqual([
      { path: expectedPath, name: 'ui-shot.png', mimeType: 'image/png' }
    ])
    expect(String(cliCalls[2].messages.at(-1)?.content ?? '')).toContain(
      `[用户附带本地图片文件: ${expectedPath} (ui-shot.png)]`
    )

    await service.sendMessage({
      text: 'DSH 分析',
      providerId: 'agent:deepseek-harness',
      windowStart: 0,
      windowEnd: 1,
      attachedImages: [img]
    })
    expect(cliCalls[3].tool).toBe('deepseek-harness')
    expect(String(cliCalls[3].messages.at(-1)?.content ?? '')).toContain(
      `[用户附带本地图片文件: ${expectedPath} (ui-shot.png)]`
    )
  })

  it('ignores staged attachedImages on control commands (/context, /new) without failing', async () => {
    const service = new TaskChatService({
      cache,
      settingsStore,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    const fakeImage = {
      id: 'missing-1',
      name: 'missing.png',
      mimeType: 'image/png' as const,
      sizeBytes: 100,
      storageName: 'does-not-exist.png'
    }

    const contextRes = await service.sendMessage({
      text: '/context',
      windowStart: 0,
      windowEnd: 1,
      attachedImages: [fakeImage]
    })
    expect(contextRes.userMessage.content).toBe('/context')
    expect(contextRes.userMessage.attachedImages).toBeUndefined()
    expect(contextRes.assistantMessage.content).toContain('tokens')

    const newRes = await service.sendMessage({
      text: '/new',
      windowStart: 0,
      windowEnd: 1,
      attachedImages: [fakeImage]
    })
    expect(newRes.userMessage.content).toBe('/new')
    expect(newRes.userMessage.attachedImages).toBeUndefined()
  })

  it('rejects excess images and missing files on send, cleans up unreferenced files on discard/clear, and degrades cleanly when a file is deleted externally', async () => {
    settingsStore.saveSettings({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-4o',
      apiKey: 'test-cleanup-key'
    })
    const attachmentDir = join(tempDir, 'cleanup-attachments')
    const attachmentStore = new ChatAttachmentStore(attachmentDir, {
      createThumbnailFn: () => null
    })
    const sharedImg = attachmentStore.saveFromBuffer(TINY_PNG, { name: 'shared.png' })
    const threadOnlyImg = attachmentStore.saveFromBuffer(TINY_PNG, { name: 'thread-only.png' })
    const missingImg = attachmentStore.saveFromBuffer(TINY_PNG, { name: 'deleted.png' })
    const sharedPath = attachmentStore.resolveImagePath(sharedImg.storageName)!
    const threadOnlyPath = attachmentStore.resolveImagePath(threadOnlyImg.storageName)!
    const missingPath = attachmentStore.resolveImagePath(missingImg.storageName)!

    const mockFetch = vi.fn(async () =>
      Response.json({ choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    )
    const service = new TaskChatService({
      cache,
      settingsStore,
      attachmentStore,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      fetchFn: mockFetch as unknown as typeof fetch
    })

    // Exceeding MAX_CHAT_IMAGES_PER_MESSAGE throws.
    const extraImages = Array.from({ length: MAX_CHAT_IMAGES_PER_MESSAGE + 1 }, (_, i) => ({
      ...sharedImg,
      id: `extra-${i}`,
      storageName: `extra-${i}.png`
    }))
    await expect(
      service.sendMessage({
        text: 'too many',
        windowStart: 0,
        windowEnd: 1,
        attachedImages: extraImages
      })
    ).rejects.toThrow(`最多附带 ${MAX_CHAT_IMAGES_PER_MESSAGE} 张图片`)

    // Persist sharedImg in main chat, and both sharedImg + threadOnlyImg in ephemeral thread.
    await service.sendMessage({
      text: 'main msg',
      windowStart: 0,
      windowEnd: 1,
      attachedImages: [sharedImg]
    })
    await service.sendMessage({
      text: 'thread msg',
      windowStart: 0,
      windowEnd: 1,
      threadId: 'ephemeral:t-1',
      attachedImages: [sharedImg, threadOnlyImg]
    })

    // Send with missingImg succeeds before deletion, then external deletion degrades cleanly on getHistory().
    const deletedTurn = await service.sendMessage({
      text: 'will be deleted externally',
      windowStart: 0,
      windowEnd: 1,
      attachedImages: [missingImg]
    })
    unlinkSync(missingPath)
    unlinkSync(join(attachmentDir, 'thumbs', `${missingImg.id}.thumb.png`))
    const history = service.getHistory()
    const degraded = history.find((m) => m.id === deletedTurn.userMessage.id)
    expect(degraded?.attachedImages?.[0].storageName).toBe(missingImg.storageName)
    expect(degraded?.attachedImages?.[0].previewDataUrl).toBeUndefined()

    // Re-sending missingImg fails cleanly.
    await expect(
      service.sendMessage({
        text: 'resend deleted',
        windowStart: 0,
        windowEnd: 1,
        attachedImages: [missingImg]
      })
    ).rejects.toThrow('已丢失或无效')

    // Discarding ephemeral thread deletes threadOnlyImg while preserving sharedImg.
    expect(service.discardEphemeralThread('ephemeral:t-1')).toEqual({ ok: true })
    expect(existsSync(threadOnlyPath)).toBe(false)
    expect(existsSync(sharedPath)).toBe(true)

    // clearHistory removes remaining unreferenced main-chat attachment file.
    service.clearHistory()
    expect(existsSync(sharedPath)).toBe(false)
  })

  it('pre-encodes claude-code images once asynchronously per turn and hides paths when the file vanishes mid-turn', async () => {
    const attachmentStore = new ChatAttachmentStore(join(tempDir, 'claude-attachments'), {
      createThumbnailFn: () => null
    })
    const img = attachmentStore.saveFromBuffer(TINY_PNG, { name: 'claude-shot.png' })
    const imgPath = attachmentStore.resolveImagePath(img.storageName)!
    const expectedBase64 = TINY_PNG.toString('base64')

    const cliCalls: Array<Parameters<typeof callCliChatCompletion>[0]> = []
    const cliChatCompletionFn = vi
      .fn<typeof callCliChatCompletion>()
      .mockImplementationOnce(async (params) => {
        cliCalls.push(params)
        // Remove the file after round 1 starts; round 2 must still reuse the pre-encoded base64.
        unlinkSync(imgPath)
        return {
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'cli-call-0-0',
                    type: 'function',
                    function: { name: 'list_tasks', arguments: '{}' }
                  }
                ]
              }
            }
          ]
        }
      })
      .mockImplementationOnce(async (params) => {
        cliCalls.push(params)
        return {
          choices: [
            {
              finish_reason: 'stop',
              message: { role: 'assistant', content: '已完成两轮工具调用' }
            }
          ]
        }
      })

    const service = new TaskChatService({
      cache,
      settingsStore,
      attachmentStore,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      cliChatCompletionFn
    })

    const res = await service.sendMessage({
      text: '结合截图查一下任务',
      providerId: 'agent:claude-code',
      model: 'sonnet',
      windowStart: 0,
      windowEnd: 1,
      attachedImages: [img]
    })

    expect(res.assistantMessage.content).toBe('已完成两轮工具调用')
    expect(cliCalls).toHaveLength(2)
    expect(cliCalls[0].images).toEqual([
      { path: imgPath, name: 'claude-shot.png', mimeType: 'image/png', base64: expectedBase64 }
    ])
    expect(cliCalls[1].images).toEqual([
      { path: imgPath, name: 'claude-shot.png', mimeType: 'image/png', base64: expectedBase64 }
    ])

    // If a claude-code image vanishes between initial validation and async pre-read, throw the localized error without leaking path.
    const vanishingImg = attachmentStore.saveFromBuffer(TINY_PNG, { name: 'vanish.png' })
    const vanishingPath = attachmentStore.resolveImagePath(vanishingImg.storageName)!
    const vanishingService = new TaskChatService({
      cache,
      settingsStore,
      attachmentStore,
      getBoard: async () => {
        unlinkSync(vanishingPath)
        return { rows: [], warnings: [], lastSyncedAt: 0 }
      },
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      cliChatCompletionFn: vi.fn<typeof callCliChatCompletion>()
    })

    let thrown: unknown
    try {
      await vanishingService.sendMessage({
        text: '读取途中丢失',
        providerId: 'agent:claude-code',
        model: 'sonnet',
        windowStart: 0,
        windowEnd: 1,
        attachedRowIds: ['r1'],
        attachedImages: [vanishingImg]
      })
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toBe('附带的图片文件已丢失或无效，请移除后重试')
    expect((thrown as Error).message).not.toContain(vanishingPath)
  })

  it('fires onReplyCompleted with questioning detection for main chat and side-thread replies', async () => {
    settingsStore.saveSettings({ apiKey: 'key-notify' })
    const onReplyCompleted = vi.fn()
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { role: 'assistant', content: '已完成今天的排期汇总。' } }]
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { role: 'assistant', content: '请确认优先推进方案 A 还是方案 B？' } }]
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [{ message: { role: 'assistant', content: '临时支线已完成排查。' } }]
        })
      )

    const service = new TaskChatService({
      cache,
      settingsStore,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      onReplyCompleted,
      fetchFn
    })

    await service.sendMessage({
      text: '总结今天',
      windowStart: 0,
      windowEnd: 1
    })
    await service.sendMessage({
      text: '帮我选方案',
      windowStart: 0,
      windowEnd: 1
    })
    await service.sendMessage({
      text: '支线讨论',
      windowStart: 0,
      windowEnd: 1,
      threadId: 'ephemeral:thread-1'
    })

    expect(onReplyCompleted).toHaveBeenCalledTimes(3)
    expect(onReplyCompleted).toHaveBeenNthCalledWith(1, {
      content: '已完成今天的排期汇总。',
      isQuestioning: false
    })
    expect(onReplyCompleted).toHaveBeenNthCalledWith(2, {
      content: '请确认优先推进方案 A 还是方案 B？',
      isQuestioning: true
    })
    expect(onReplyCompleted).toHaveBeenNthCalledWith(3, {
      content: '临时支线已完成排查。',
      isQuestioning: false
    })
  })
})
