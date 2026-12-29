import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { SettingsStore } from '../src/main/services/settings-store'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { MemoryStore } from '../src/main/services/memory-store'
import { TriageQueueService } from '../src/main/services/triage-queue-service'
import { executeCalCodeTool, type ToolExecutionContext } from '../src/main/services/calcode-tools'
import { setLanguagePreference } from '../src/shared/i18n'
import type { GanttRow } from '../src/shared/types'

export const now = new Date('2026-12-29T10:00:00+08:00').getTime()
export const minute = 60_000
export const at = (minutes: number) => now + minutes * minute
export const tagName = 'Interface review'
export const reference = 'https://example.invalid/reference'
export const step = {
  title: '重新设计项目首页',
  criteria: '只记录测试需求，保留既有风格，不执行开发。' + reference,
  agentTool: 'codex', durationMin: 15, gate: 'human', after: []
}
export const goal = {
  projectName: 'Demo', tagName, goal: step.title, criteria: step.criteria,
  handoffMode: 'managed', autoLaunch: true, steps: [step]
}

// No login, model, native sessions, system calendar, real Git checkout, or outside service.
export function useFixture() {
  let root: string
  let db: AppCacheDb
  let memory: MemoryStore
  let settings: SettingsStore
  let work: WorkTaskService
  const fetchFn = vi.fn<typeof fetch>()
  const onState = vi.fn()
  const send = vi.fn(() => ({ ok: true }))
  beforeEach(() => {
    setLanguagePreference('zh-CN')
    root = mkdtempSync(join(tmpdir(), 'calcode-audit-'))
    db = new AppCacheDb(':memory:')
    settings = new SettingsStore(db, {
      isEncryptionAvailable: () => true,
      encryptString: str => Buffer.from(str),
      decryptString: buf => buf.toString()
    })
    settings.saveSettings({ baseUrl: 'https://example.invalid/v1', model: 'synthetic', apiKey: 'mock' })
    memory = new MemoryStore(join(root, 'memory'), db)
    work = new WorkTaskService({ cache: db, now: () => now })
    db.upsertProjectByPath(join(root, 'project'), goal.projectName)
    fetchFn.mockReset()
    onState.mockReset()
    send.mockClear()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    setLanguagePreference('system')
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const board = {
    getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: now }),
    getSessionDetail: async () => ({ state: null, summary: null }),
    searchSessions: async () => []
  }
  function context(extra: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
    return {
      ...board, cache: db, settingsStore: settings, workTaskService: work, memoryStore: memory,
      nowMs: now, defaultWindowStart: at(-60), defaultWindowEnd: at(240), seenRows: new Map(),
      calendarActions: [], undoEntries: [], createdCalendarEventIds: [], loadedSkill: null, ...extra
    }
  }
  function call(name: string, args: Record<string, unknown>, extra?: Partial<ToolExecutionContext>) {
    return executeCalCodeTool(name, args, context(extra))
  }
  const delegate = (patch: Record<string, unknown> = {}) => call('delegate_tag_goal', { ...goal, ...patch })
  function chat(triage?: TriageQueueService, nowFn = () => now) {
    return new TaskChatService({
      ...board, cache: db, settingsStore: settings, memoryStore: memory, workTaskService: work,
      nowFn, fetchFn, onState, tagSharedBaseDir: join(root, 'shared'), triageQueueService: triage,
      listTriageQueue: () => triage?.listQueue() ?? []
    })
  }
  function mockTurn(name: string, ...args: Record<string, unknown>[]) {
    const tool_calls = args.map((data, index) => ({
      id: 'mock-' + index, type: 'function', function: { name, arguments: JSON.stringify(data) }
    }))
    fetchFn.mockResolvedValueOnce(Response.json({ choices: [
      { finish_reason: 'tool_calls', message: { content: null, tool_calls } }
    ] })).mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'End of test' } }] }))
  }
  function triage(question = '是否继续运行已约定的单元测试？', overrides: Partial<GanttRow> = {}, background = false) {
    const row: GanttRow = {
      rowId: 'row-synthetic', taskKey: 'task-synthetic', taskTitle: step.title,
      projectId: null, projectName: 'Manual', tool: 'codex', sessionId: 'synthetic',
      sessionTitle: step.title, status: 'questioning', priority: 'P1', sourceKind: 'manual',
      startedAt: at(-15), endedAt: at(-2), plannedBlocks: [], bindingSource: 'manual',
      turns: [{
        turnIndex: 1, userSentAt: at(-10), assistantReplyAt: at(-2), blueEndAt: at(-2),
        userPreview: 'Review', userText: 'Review', assistantPreview: question,
        assistantText: question, isQuestioningBack: true
      }],
      ...overrides
    }
    return new TriageQueueService({
      cache: db, settingsStore: settings, getBoardRows: () => [row],
      getSessionDetail: board.getSessionDetail, sendSessionMessage: send, now: () => now,
      enableBackgroundAutoAdvance: background, fetchFn
    })
  }
  return {
    get db() { return db }, get root() { return root }, get memory() { return memory },
    get work() { return work }, get project() { return db.listProjects().find(p => p.name === goal.projectName)! },
    fetchFn, onState, send, context, call, delegate, chat, mockTurn, triage
  }
}
