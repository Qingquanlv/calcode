import { ipcMain, type IpcMainInvokeEvent } from 'electron'
import { createElement, isValidElement, type ComponentType, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { registerIpcHandlers, type RegisterIpcDeps } from '../src/main/ipc'
import { AnalyticsService } from '../src/main/services/analytics-service'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { SettingsStore } from '../src/main/services/settings-store'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { setLanguagePreference } from '../src/shared/i18n'
import { IPC_REQUESTS } from '../src/shared/ipc'
import type { AgentAdapter } from '../src/main/adapters/types'
import type {
  DashboardSubtaskRow,
  SessionIndexItem,
  SessionRuntimeState,
  SessionStatus,
  ToolType
} from '../src/shared/types'

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() }
}))

const BASE = new Date(2026, 11, 22, 10, 0, 0).getTime()
const NOW = new Date(2026, 11, 22, 14, 0, 0).getTime()
const DAY_START = new Date(2026, 11, 22, 0, 0, 0).getTime()
const DAY_END = new Date(2026, 11, 23, 0, 0, 0).getTime()

function createStubAdapter(
  tool: ToolType,
  sessions: Array<{ item: SessionIndexItem; state: SessionRuntimeState }>
): AgentAdapter {
  return {
    tool,
    listSessions: async () => ({ items: sessions.map((s) => s.item) }),
    loadSessionState: async (item) =>
      sessions.find((s) => s.item.sessionId === item.sessionId)?.state ?? null,
    getWatchTarget: () => null
  }
}

function makeAnsweredSession(tool: ToolType, sessionId: string, title: string) {
  const item: SessionIndexItem = {
    tool,
    sessionId,
    title,
    createdAt: BASE + 5 * 60_000,
    updatedAt: BASE + 30 * 60_000
  }
  const state: SessionRuntimeState = {
    tool,
    sessionId,
    title,
    status: 'answered',
    startedAt: BASE + 5 * 60_000,
    endedAt: BASE + 30 * 60_000,
    lastMessageTs: BASE + 30 * 60_000,
    turns: [
      {
        turnIndex: 0,
        userSentAt: BASE + 5 * 60_000,
        assistantReplyAt: BASE + 30 * 60_000,
        blueEndAt: BASE + 30 * 60_000,
        userPreview: 'implement feature',
        assistantPreview: 'done',
        userText: 'implement feature',
        assistantText: 'done',
        isQuestioningBack: false
      }
    ]
  }
  return { item, state }
}

function collectElements(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean
): Array<ReactElement<Record<string, unknown>>> {
  const out: Array<ReactElement<Record<string, unknown>>> = []
  const visit = (current: ReactNode) => {
    if (Array.isArray(current)) {
      current.forEach(visit)
      return
    }
    if (!isValidElement<Record<string, unknown>>(current)) return
    if (typeof current.type === 'function') {
      const rendered = (current.type as (props: Record<string, unknown>) => ReactNode)(current.props)
      visit(rendered)
      return
    }
    if (predicate(current)) out.push(current)
    visit(current.props.children as ReactNode)
  }
  visit(node)
  return out
}

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (!isValidElement<Record<string, unknown>>(node)) return ''
  return extractText(node.props.children as ReactNode)
}

function buildTestHarness(options: {
  codexSessions?: Array<{ item: SessionIndexItem; state: SessionRuntimeState }>
  opencodeSessions?: Array<{ item: SessionIndexItem; state: SessionRuntimeState }>
  withWorkTask?: boolean
  isSending?: (tool: ToolType, sessionId: string) => boolean
  isStartingSession?: (tool: ToolType, sessionId: string) => boolean
  listTaskRowsOverride?: (taskKey: string) => Promise<import('../src/shared/types').GanttRow[] | null>
}) {
  const cache = new AppCacheDb(':memory:')
  const settingsStore = new SettingsStore(cache, {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8')
  })

  const emptyAdapter = (tool: ToolType): AgentAdapter => createStubAdapter(tool, [])
  const adapters: Record<ToolType, AgentAdapter> = {
    codex: createStubAdapter('codex', options.codexSessions ?? []),
    'claude-code': emptyAdapter('claude-code'),
    opencode: createStubAdapter('opencode', options.opencodeSessions ?? []),
    antigravity: emptyAdapter('antigravity'),
    agy: emptyAdapter('agy'),
    'deepseek-harness': emptyAdapter('deepseek-harness')
  }

  const orchestrator = new BoardOrchestrator({
    cache,
    settingsStore,
    adapters,
    now: () => NOW
  })
  if (options.listTaskRowsOverride) {
    vi.spyOn(orchestrator, 'listTaskRows').mockImplementation(
      options.listTaskRowsOverride as unknown as BoardOrchestrator['listTaskRows']
    )
  }

  const getRuntimeState = async (tool: ToolType, sessionId: string) => {
    const list =
      tool === 'codex'
        ? (options.codexSessions ?? [])
        : tool === 'opencode'
          ? (options.opencodeSessions ?? [])
          : []
    return list.find((s) => s.item.sessionId === sessionId)?.state ?? null
  }

  const analyticsService = new AnalyticsService({
    cache,
    getBoard: (start, end) => orchestrator.queryBoard(start, end),
    getSessionRuntimeState: getRuntimeState,
    countCommits: async () => null,
    now: () => NOW
  })

  const isSending = options.isSending ?? (() => false)
  const isStartingSession = options.isStartingSession ?? (() => false)
  const workTaskService = options.withWorkTask
    ? new WorkTaskService({
        cache,
        now: () => NOW,
        isSessionBusy: (tool, sessionId) => isSending(tool, sessionId) || isStartingSession(tool, sessionId),
        getSessionRuntimeState: getRuntimeState
      })
    : undefined
  const onBoardChanged = vi.fn()
  const notifyBoardUpdated = vi.fn()

  vi.mocked(ipcMain.handle).mockClear()
  const cleanup = registerIpcHandlers({
    isTrustedSender: () => true,
    cache,
    orchestrator,
    analyticsService,
    settingsStore,
    sessionChatService: { isSending },
    calendarSessionScheduler: { isStartingSession },
    workTaskService,
    triageQueueService: { notifyBoardUpdated },
    onBoardChanged
  } as unknown as RegisterIpcDeps)

  const handlers = new Map(vi.mocked(ipcMain.handle).mock.calls)
  const setSubtaskCompletion = (input: Parameters<import('../src/shared/types').ElectronAPI['setSubtaskCompletion']>[0]) =>
    handlers.get(IPC_REQUESTS.setSubtaskCompletion)!({} as IpcMainInvokeEvent, input)

  return {
    cache,
    orchestrator,
    analyticsService,
    workTaskService,
    onBoardChanged,
    notifyBoardUpdated,
    setSubtaskCompletion,
    dispose: () => {
      cleanup()
      cache.close()
    }
  }
}

describe('Dashboard multi-session subtask acceptance (#41)', () => {
  beforeEach(() => {
    setLanguagePreference('zh-CN')
  })

  afterEach(() => {
    setLanguagePreference('zh-CN')
  })

  it('accepts both auto-matched Codex and OpenCode sessions in unfiltered view and keeps Tasks & Dashboard consistent', async () => {
    const title = '同题联调任务'
    const harness = buildTestHarness({
      codexSessions: [makeAnsweredSession('codex', 'codex-1', title)],
      opencodeSessions: [makeAnsweredSession('opencode', 'opencode-1', title)]
    })

    try {
      // Independent calendar event (no manual binding -> auto-matched by title to both Codex and OpenCode)
      const ev = harness.cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title,
        startAt: BASE,
        endAt: BASE + 3600_000,
        calendarName: 'Work'
      })
      const taskKey = harness.cache.getTaskKeyForEvent(ev.eventId)!
      expect(harness.cache.getBindingsForTask(taskKey)).toEqual([])

      // 1. Dashboard unfiltered snapshot exposes BOTH sessions on the summary row
      const before = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(before.subtasks).toHaveLength(1)
      const row = before.subtasks[0]
      expect(row.status).toBe('answered')
      expect(row.sessions).toHaveLength(2)
      expect(row.sessions?.map((s) => `${s.tool}:${s.sessionId}:${s.status}`)).toEqual([
        'codex:codex-1:answered',
        'opencode:opencode-1:answered'
      ])

      // 2. Accept via backend IPC (unfiltered) -> marks BOTH Codex and OpenCode completed in one pass
      const res = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-1',
        sessions: [
          { tool: 'codex', sessionId: 'codex-1' },
          { tool: 'opencode', sessionId: 'opencode-1' }
        ],
        scopeTool: null,
        completed: true
      })
      expect(res.ok).toBe(true)
      expect(res.updatedCount).toBe(2)

      // 3. Refresh both Dashboard and Tasks (Gantt) board -> both sessions are completed & consistent
      const afterDash = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(afterDash.subtasks[0].status).toBe('completed')
      expect(afterDash.subtasks[0].sessions?.every((s) => s.status === 'completed')).toBe(true)

      const board = await harness.orchestrator.queryBoard(DAY_START, DAY_END)
      expect(board.rows).toHaveLength(2)
      expect(board.rows.map((r) => `${r.tool}:${r.sessionId}:${r.status}`)).toEqual([
        'codex:codex-1:completed',
        'opencode:opencode-1:completed'
      ])

      // 4. Re-submitting stale acceptance request MUST NOT report success again
      const dupRes = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-1',
        sessions: [
          { tool: 'codex', sessionId: 'codex-1' },
          { tool: 'opencode', sessionId: 'opencode-1' }
        ],
        scopeTool: null,
        completed: true
      })
      expect(dupRes.ok).toBe(false)
      expect(dupRes.status).toBe('already_completed')
      expect(dupRes.updatedCount).toBe(0)
    } finally {
      harness.dispose()
    }
  })

  it('rejects duplicate completion on already-completed Codex and surfaces remaining pending OpenCode session', async () => {
    const title = '半完成同题任务'
    const harness = buildTestHarness({
      codexSessions: [makeAnsweredSession('codex', 'codex-1', title)],
      opencodeSessions: [makeAnsweredSession('opencode', 'opencode-1', title)]
    })

    try {
      const ev = harness.cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title,
        startAt: BASE,
        endAt: BASE + 3600_000,
        calendarName: 'Work'
      })
      const taskKey = harness.cache.getTaskKeyForEvent(ev.eventId)!

      // Pre-complete ONLY Codex
      harness.cache.setLocalCompletion(taskKey, 'codex', 'codex-1', NOW - 60_000)

      // 1. Stale request targeting ONLY already-completed Codex must fail with remaining_pending = [opencode-1]
      const staleRes = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-1',
        scopeTool: null,
        completed: true
      })
      expect(staleRes.ok).toBe(false)
      expect(staleRes.status).toBe('remaining_pending')
      expect(staleRes.updatedCount).toBe(0)
      expect(staleRes.alreadyCompletedCount).toBe(1)
      expect(staleRes.remainingPending).toHaveLength(1)
      expect(staleRes.remainingPending?.[0]).toMatchObject({
        tool: 'opencode',
        sessionId: 'opencode-1',
        status: 'answered'
      })

      // 2. Dashboard snapshot points primaryRow at remaining pending OpenCode (NOT completed Codex)
      const snap = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(snap.subtasks[0].status).toBe('answered')
      expect(snap.subtasks[0].tool).toBe('opencode')
      expect(snap.subtasks[0].sessionId).toBe('opencode-1')

      // 3. Completing remaining OpenCode transitions the summary row to completed
      const nextRes = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'opencode',
        sessionId: 'opencode-1',
        sessions: [{ tool: 'opencode', sessionId: 'opencode-1' }],
        scopeTool: null,
        completed: true
      })
      expect(nextRes.ok).toBe(true)

      const finalSnap = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(finalSnap.subtasks[0].status).toBe('completed')
    } finally {
      harness.dispose()
    }
  })

  it('keeps single-agent OpenCode filter scoped to OpenCode without prematurely completing Codex, then cleanly finishes Codex in unfiltered view', async () => {
    const title = '双智能体筛选对照'
    const harness = buildTestHarness({
      codexSessions: [makeAnsweredSession('codex', 'codex-1', title)],
      opencodeSessions: [makeAnsweredSession('opencode', 'opencode-1', title)]
    })

    try {
      const ev = harness.cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title,
        startAt: BASE,
        endAt: BASE + 3600_000,
        calendarName: 'Work'
      })
      const taskKey = harness.cache.getTaskKeyForEvent(ev.eventId)!

      // 1. Filter by OpenCode only
      const openSnap = await harness.analyticsService.getDashboardSnapshot({
        range: 'today',
        tool: 'opencode',
        now: NOW
      })
      expect(openSnap.subtasks).toHaveLength(1)
      expect(openSnap.subtasks[0].tool).toBe('opencode')
      expect(openSnap.subtasks[0].sessions).toHaveLength(1)

      // 2. Accept under OpenCode scope -> completes OpenCode only, reports remaining Codex session
      const filteredRes = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'opencode',
        sessionId: 'opencode-1',
        sessions: [{ tool: 'opencode', sessionId: 'opencode-1' }],
        scopeTool: 'opencode',
        completed: true
      })
      expect(filteredRes.ok).toBe(true)
      expect(filteredRes.status).toBe('partial')
      expect(filteredRes.remainingPending).toMatchObject([{ tool: 'codex' }])

      // OpenCode filter now shows completed
      const openAfter = await harness.analyticsService.getDashboardSnapshot({
        range: 'today',
        tool: 'opencode',
        now: NOW
      })
      expect(openAfter.subtasks[0].status).toBe('completed')

      // Unfiltered view & Tasks board both still show Codex as answered (NOT completed)
      const allAfter = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(allAfter.subtasks[0].status).toBe('answered')
      expect(allAfter.subtasks[0].tool).toBe('codex')
      expect(harness.cache.getLocalCompletion(taskKey, 'opencode', 'opencode-1')).toBeTypeOf('number')
      expect(harness.cache.getLocalCompletion(taskKey, 'codex', 'codex-1')).toBeUndefined()
      // Must not pollute the unlinked completion key
      expect(harness.cache.getLocalCompletion(taskKey, null, null)).toBeUndefined()

      // 3. Completing remaining Codex in unfiltered view closes the entire summary row
      const finishRes = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-1',
        sessions: [{ tool: 'codex', sessionId: 'codex-1' }],
        scopeTool: null,
        completed: true
      })
      expect(finishRes.ok).toBe(true)
      expect(finishRes.status).toBe('completed')

      const allFinal = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(allFinal.subtasks[0].status).toBe('completed')
    } finally {
      harness.dispose()
    }
  })

  it.each([
    { missing: false },
    { missing: true }
  ])('preserves answering OpenCode after Codex approval (#26, missing=$missing)', async ({ missing }) => {
    const opencode = makeAnsweredSession('opencode', 'opencode-run', 'OpenCode work')
    opencode.state.status = 'answering'
    opencode.state.turns[0].assistantReplyAt = null
    const opencodeSessions = [opencode]
    const harness = buildTestHarness({
      codexSessions: [makeAnsweredSession('codex', 'codex-ready', 'Codex work')],
      opencodeSessions,
      withWorkTask: true
    })

    try {
      const { event } = harness.workTaskService!.createScheduledTask({
        title: '手动绑定两个会话',
        agentTool: 'codex',
        autoCreateSession: false,
        startAt: BASE,
        endAt: BASE + 3600_000
      })
      harness.cache.updateCalendarAutomationRuntime(event.eventId, {
        status: 'created',
        runState: 'in_review',
        createdSessionId: 'codex-ready'
      })
      const taskKey = harness.cache.getTaskKeyForEvent(event.eventId)!
      harness.cache.addManualBinding(taskKey, 'codex', 'codex-ready')
      harness.cache.addManualBinding(taskKey, 'opencode', 'opencode-run')
      const dashboard = (tool?: ToolType) =>
        harness.analyticsService.getDashboardSnapshot({ range: 'today', tool, now: NOW })
      expect((await dashboard('opencode')).subtasks[0].status).toBe('answering')
      const [row] = (await dashboard('codex')).subtasks
      expect(row).toMatchObject({ status: 'answered', sessions: [{ tool: 'codex', sessionId: 'codex-ready' }] })

      if (missing) {
        opencodeSessions.pop()
        harness.orchestrator.invalidateSessionIndex()
      }
      const res = await harness.setSubtaskCompletion({
        taskKey,
        scopeTool: 'codex',
        tool: 'codex',
        sessionId: 'codex-ready',
        sessions: [{ tool: 'codex', sessionId: 'codex-ready' }],
        completed: true
      })

      expect(harness.cache.getLocalCompletion(taskKey, 'opencode', 'opencode-run')).toBeUndefined()
      expect(harness.cache.getLocalCompletion(taskKey, null, null)).toBeUndefined()
      expect(harness.cache.getLocalCompletion(taskKey, 'codex', 'codex-ready')).toBeTypeOf('number')
      expect(harness.cache.getCalendarAutomation(event.eventId)?.runState).toBe('in_review')
      expect(res.ok).toBe(true)
      expect(res.status).toBe('partial')
      expect(res.remainingPending?.[0]).toMatchObject({
        tool: 'opencode',
        status: missing ? 'unlinked' : 'answering',
        ...(missing ? { bindingSource: 'unavailable' } : {})
      })

      if (missing) opencodeSessions.push(opencode)
      const board = await harness.orchestrator.refreshSessions(DAY_START, DAY_END)
      expect((await dashboard()).subtasks[0]).toMatchObject({ tool: 'opencode', status: 'answering' })
      expect((await dashboard('opencode')).subtasks[0].status).toBe('answering')
      expect((await dashboard('codex')).subtasks[0].status).toBe('completed')
      expect(board.rows).toMatchObject([
        { tool: 'codex', status: 'completed' },
        { tool: 'opencode', status: 'answering' }
      ])

      const duplicate = await harness.setSubtaskCompletion({
        taskKey, scopeTool: 'codex', tool: 'codex', sessionId: 'codex-ready', completed: true
      })
      expect(duplicate).toMatchObject({
        ok: false,
        status: 'remaining_pending',
        remainingPending: [{ tool: 'opencode', status: 'answering' }]
      })
    } finally {
      harness.dispose()
    }
  })

  it.each(['answered', 'cancelled'] as const)('enforces Codex scope with a mixed request and %s OpenCode (#26)', async (status) => {
    const opencode = makeAnsweredSession('opencode', 'other', 'OpenCode work')
    opencode.state.status = status
    const harness = buildTestHarness({
      codexSessions: [makeAnsweredSession('codex', 'ready', 'Codex work')],
      opencodeSessions: [opencode],
      withWorkTask: true
    })
    try {
      const { event } = harness.workTaskService!.createScheduledTask({
        title: '筛选范围校验', agentTool: 'codex', autoCreateSession: false
      })
      const taskKey = harness.cache.getTaskKeyForEvent(event.eventId)!
      harness.cache.addManualBinding(taskKey, 'codex', 'ready')
      harness.cache.addManualBinding(taskKey, 'opencode', 'other')
      const result = await harness.setSubtaskCompletion({
        taskKey,
        scopeTool: 'codex',
        sessions: [{ tool: 'codex', sessionId: 'ready' }, { tool: 'opencode', sessionId: 'other' }],
        completed: true
      })
      expect(result.updatedSessions).toEqual([{ tool: 'codex', sessionId: 'ready' }])
      expect(harness.cache.getLocalCompletion(taskKey, 'codex', 'ready')).toBeTypeOf('number')
      expect(harness.cache.getLocalCompletion(taskKey, 'opencode', 'other')).toBeUndefined()
      expect(result.status).toBe(status === 'answered' ? 'partial' : 'completed')
    } finally {
      harness.dispose()
    }
  })

  it('preserves #28 single-session acceptance and closes linked calendar automation cleanly', async () => {
    const title = '单会话验收回归'
    const harness = buildTestHarness({
      codexSessions: [makeAnsweredSession('codex', 'codex-solo', title)],
      withWorkTask: true
    })

    try {
      const created = harness.workTaskService!.createScheduledTask({
        title,
        agentTool: 'codex',
        startAt: BASE,
        durationMin: 60,
        autoCreateSession: false
      })
      harness.cache.updateCalendarAutomationRuntime(created.event.eventId, {
        status: 'created',
        runState: 'in_review',
        createdSessionId: 'codex-solo'
      })

      const snap = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(snap.subtasks).toHaveLength(1)
      expect(snap.subtasks[0].sessions).toHaveLength(1)

      const taskKey = harness.cache.getTaskKeyForEvent(created.event.eventId)!
      const res = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-solo',
        sessions: [{ tool: 'codex', sessionId: 'codex-solo' }],
        scopeTool: null,
        completed: true
      })
      expect(res.ok).toBe(true)
      expect(res.status).toBe('completed')

      expect(harness.cache.getCalendarAutomation(created.event.eventId)?.runState).toBe('completed')

      const after = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(after.subtasks[0].status).toBe('completed')
    } finally {
      harness.dispose()
    }
  })

  it('renders multi-session clickable status pills (#45) and same-tool disambiguation cleanly with no approval/mutation buttons', async () => {
    const { DashboardSubtaskTable } = await vi.importActual<{
      DashboardSubtaskTable: ComponentType<{
        subtasks: DashboardSubtaskRow[]
        statusFilter?: SessionStatus | 'open' | 'all'
        onJumpToSubtask?: (subtask: DashboardSubtaskRow) => void
      }>
    }>('../src/renderer/src/components/DashboardView')

    const pendingRow: DashboardSubtaskRow = {
      taskKey: 't::multi',
      taskGroupName: '',
      title: '同题联调任务',
      status: 'answered',
      tool: 'codex',
      sessionId: 'codex-1',
      rowId: 't::multi::codex::codex-1',
      sessions: [
        {
          rowId: 't::multi::codex::codex-1',
          tool: 'codex',
          sessionId: 'codex-1',
          sessionTitle: '同题联调任务',
          status: 'answered',
          startedAt: BASE,
          endedAt: BASE + 1200_000,
          bindingSource: 'auto'
        },
        {
          rowId: 't::multi::opencode::opencode-1',
          tool: 'opencode',
          sessionId: 'opencode-1',
          sessionTitle: '同题联调任务',
          status: 'answered',
          startedAt: BASE + 600_000,
          endedAt: BASE + 1800_000,
          bindingSource: 'auto'
        }
      ],
      plannedMs: 3600_000,
      plannedEndAt: BASE + 3600_000,
      startedAt: BASE,
      endedAt: BASE + 1800_000,
      completedAt: null,
      aiMs: 1500_000,
      waitMs: 300_000,
      askMs: 0,
      turns: 2,
      overdueMs: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      tokenEstimated: false,
      isManuallyCompleted: false
    }

    const jumped: DashboardSubtaskRow[] = []
    const pendingEl = createElement(DashboardSubtaskTable, {
      subtasks: [pendingRow],
      statusFilter: 'open',
      onJumpToSubtask: (sub) => jumped.push(sub)
    })
    const pendingHtml = renderToStaticMarkup(pendingEl)
    expect(pendingHtml).toContain('共 2 条会话')
    expect(pendingHtml).toContain('Codex · 已回答')
    expect(pendingHtml).toContain('OpenCode · 已回答')
    expect(pendingHtml).not.toContain('验收完成')
    expect(pendingHtml).not.toContain('仅验收')

    // Per-session pill click jumps directly to OpenCode (read-only navigation)
    const buttons = collectElements(pendingEl, (el) => el.type === 'button')
    const openCodePill = buttons.find((btn) => extractText(btn) === 'OpenCode · 已回答')
    expect(openCodePill).toBeDefined()
    ;(openCodePill!.props.onClick as () => void)()
    expect(jumped[0]).toMatchObject({
      tool: 'opencode',
      sessionId: 'opencode-1',
      rowId: 't::multi::opencode::opencode-1'
    })

    // Same-tool multi-session rows disambiguate pills with (…suffix) and keep read-only display
    const sameToolRow: DashboardSubtaskRow = {
      ...pendingRow,
      taskKey: 't::same-tool',
      status: 'error',
      tool: 'codex',
      sessionId: 'sess-codex-111111',
      rowId: 't::same-tool::codex::sess-codex-111111',
      sessions: [
        {
          rowId: 't::same-tool::codex::sess-codex-111111',
          tool: 'codex',
          sessionId: 'sess-codex-111111',
          sessionTitle: 'Same tool 1',
          status: 'error',
          startedAt: BASE,
          endedAt: BASE + 1000_000,
          bindingSource: 'manual'
        },
        {
          rowId: 't::same-tool::codex::sess-codex-222222',
          tool: 'codex',
          sessionId: 'sess-codex-222222',
          sessionTitle: 'Same tool 2',
          status: 'answered',
          startedAt: BASE + 500_000,
          endedAt: BASE + 1500_000,
          bindingSource: 'manual'
        }
      ]
    }
    const sameToolHtml = renderToStaticMarkup(
      createElement(DashboardSubtaskTable, {
        subtasks: [sameToolRow],
        statusFilter: 'open',
        onJumpToSubtask: vi.fn()
      })
    )
    expect(sameToolHtml).toContain('Codex (…111111) · 已报错')
    expect(sameToolHtml).toContain('Codex (…222222) · 已回答')
    expect(sameToolHtml).not.toContain('验收完成')

    setLanguagePreference('en')
    const enHtml = renderToStaticMarkup(
      createElement(DashboardSubtaskTable, {
        subtasks: [pendingRow],
        statusFilter: 'open',
        onJumpToSubtask: vi.fn()
      })
    )
    expect(enHtml).not.toContain('Approve')
    expect(enHtml).toContain('Codex')
    expect(enHtml).toContain('OpenCode')
  })

  it('never marks an actively answering sibling as completed and reports remaining unfinished session', async () => {
    const title = '混合状态任务'
    const errCodex = makeAnsweredSession('codex', 'codex-err', title)
    errCodex.state.status = 'error'
    const activeOpencode = makeAnsweredSession('opencode', 'opencode-run', title)
    activeOpencode.state.status = 'answering'
    activeOpencode.state.turns[0].assistantReplyAt = null

    const harness = buildTestHarness({
      codexSessions: [errCodex],
      opencodeSessions: [activeOpencode]
    })

    try {
      const ev = harness.cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title,
        startAt: BASE,
        endAt: BASE + 3600_000,
        calendarName: 'Work'
      })
      const taskKey = harness.cache.getTaskKeyForEvent(ev.eventId)!

      const before = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(before.subtasks[0].status).toBe('error')

      const res = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-err',
        sessions: [{ tool: 'codex', sessionId: 'codex-err' }],
        scopeTool: null,
        completed: true
      })
      expect(res.ok).toBe(true)
      expect(res.status).toBe('partial')
      expect(res.remainingPending).toMatchObject([{ tool: 'opencode' }])

      expect(harness.cache.getLocalCompletion(taskKey, 'codex', 'codex-err')).toBeTypeOf('number')
      expect(harness.cache.getLocalCompletion(taskKey, 'opencode', 'opencode-run')).toBeUndefined()

      // After refresh, summary row transitions to 'answering'
      const after = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(after.subtasks[0].status).toBe('answering')
    } finally {
      harness.dispose()
    }
  })

  it('surfaces remaining pending sessions in setSubtaskCompletion when a stale caller targets an already-completed session', async () => {
    const title = '过期快照重复验收'
    const harness = buildTestHarness({
      codexSessions: [makeAnsweredSession('codex', 'codex-1', title)],
      opencodeSessions: [makeAnsweredSession('opencode', 'opencode-1', title)]
    })

    try {
      const ev = harness.cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title,
        startAt: BASE,
        endAt: BASE + 3600_000,
        calendarName: 'Work'
      })
      const taskKey = harness.cache.getTaskKeyForEvent(ev.eventId)!
      harness.cache.setLocalCompletion(taskKey, 'codex', 'codex-1', NOW - 30_000)

      const res = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-1',
        sessions: [{ tool: 'codex', sessionId: 'codex-1' }],
        scopeTool: null,
        completed: true
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe('remaining_pending')
      expect(res.remainingPending).toMatchObject([{ tool: 'opencode' }])
    } finally {
      harness.dispose()
    }
  })

  it('reports running (not completed/remaining_pending) when a targeted session turns answering before click', async () => {
    const title = '点击前变为回答中'
    const codex = makeAnsweredSession('codex', 'codex-race', title)
    const harness = buildTestHarness({
      codexSessions: [codex]
    })

    try {
      const ev = harness.cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title,
        startAt: BASE,
        endAt: BASE + 3600_000,
        calendarName: 'Work'
      })
      const taskKey = harness.cache.getTaskKeyForEvent(ev.eventId)!
      const staleSnap = await harness.analyticsService.getDashboardSnapshot({ range: 'today', now: NOW })
      expect(staleSnap.subtasks[0].status).toBe('answered')

      // A new adapter read must see the resumed turn without mutating the cached snapshot.
      codex.state = {
        ...codex.state,
        status: 'answering',
        turns: [{ ...codex.state.turns[0], assistantReplyAt: null }]
      }

      const res = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-race',
        sessions: [{ tool: 'codex', sessionId: 'codex-race' }],
        scopeTool: null,
        completed: true
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe('running')
      expect(res.updatedCount).toBe(0)
      expect(res.alreadyCompletedCount).toBe(0)
      expect(res.error).toContain('会话仍在运行')
      expect(harness.cache.getLocalCompletion(taskKey, 'codex', 'codex-race')).toBeUndefined()
    } finally {
      harness.dispose()
    }
  })

  it('reports not_acceptable (never already_completed/remaining_pending) when a targeted session turns cancelled or unavailable before click', async () => {
    const title = '点击前变为已取消'
    const codex = makeAnsweredSession('codex', 'codex-cancel', title)
    const harness = buildTestHarness({
      codexSessions: [codex]
    })

    try {
      const ev = harness.cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title,
        startAt: BASE,
        endAt: BASE + 3600_000,
        calendarName: 'Work'
      })
      const taskKey = harness.cache.getTaskKeyForEvent(ev.eventId)!

      // Switch session to cancelled between snapshot load and click
      codex.state.status = 'cancelled'

      const res = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-cancel',
        sessions: [{ tool: 'codex', sessionId: 'codex-cancel' }],
        scopeTool: null,
        completed: true
      })
      expect(res.ok).toBe(false)
      expect(res.status).toBe('not_acceptable')
      expect(res.updatedCount).toBe(0)
      expect(res.alreadyCompletedCount).toBe(0)
      expect(harness.cache.getLocalCompletion(taskKey, 'codex', 'codex-cancel')).toBeUndefined()

      // Unavailable manual binding (missing session file -> bindingSource: 'unavailable')
      const evUnavail = harness.cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title: '会话文件已丢失',
        startAt: BASE,
        endAt: BASE + 3600_000,
        calendarName: 'Work'
      })
      const unavailKey = harness.cache.getTaskKeyForEvent(evUnavail.eventId)!
      harness.cache.addManualBinding(unavailKey, 'codex', 'missing-session-id')
      const unavailRes = await harness.setSubtaskCompletion({
        taskKey: unavailKey,
        tool: null,
        sessionId: null,
        sessions: [{ tool: null, sessionId: null }],
        scopeTool: null,
        completed: true
      })
      expect(unavailRes.ok).toBe(false)
      expect(unavailRes.status).toBe('not_acceptable')
      expect(unavailRes.updatedCount).toBe(0)
      expect(unavailRes.alreadyCompletedCount).toBe(0)
      expect(harness.cache.getLocalCompletion(unavailKey, null, null)).toBeUndefined()
    } finally {
      harness.dispose()
    }
  })

  it('blocks approval without persisting local completion when #70 live running guards (isSending / isStartingSession / isSubtaskRunning) are active', async () => {
    const title = '运行中守卫拦截'
    let sending = true
    let starting = false
    const harness = buildTestHarness({
      codexSessions: [makeAnsweredSession('codex', 'codex-guard', title)],
      withWorkTask: true,
      isSending: (tool, sessionId) => sending && tool === 'codex' && sessionId === 'codex-guard',
      isStartingSession: (tool, sessionId) =>
        starting && tool === 'codex' && sessionId === 'codex-guard'
    })

    try {
      const created = harness.workTaskService!.createScheduledTask({
        title,
        agentTool: 'codex',
        startAt: BASE,
        durationMin: 60,
        autoCreateSession: false
      })
      const taskKey = harness.cache.getTaskKeyForEvent(created.event.eventId)!
      harness.cache.updateCalendarAutomationRuntime(created.event.eventId, {
        status: 'created',
        runState: 'in_review',
        createdSessionId: 'codex-guard'
      })

      // 1. Blocked by sessionChatService.isSending
      const sendRes = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-guard',
        sessions: [{ tool: 'codex', sessionId: 'codex-guard' }],
        completed: true
      })
      expect(sendRes.ok).toBe(false)
      expect(sendRes.status).toBe('running')
      expect(harness.cache.getLocalCompletion(taskKey, 'codex', 'codex-guard')).toBeUndefined()
      expect(harness.cache.getCalendarAutomation(created.event.eventId)?.runState).toBe('in_review')

      // 2. Blocked by calendarSessionScheduler.isStartingSession
      sending = false
      starting = true
      const startRes = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-guard',
        sessions: [{ tool: 'codex', sessionId: 'codex-guard' }],
        completed: true
      })
      expect(startRes.ok).toBe(false)
      expect(startRes.status).toBe('running')
      expect(harness.cache.getLocalCompletion(taskKey, 'codex', 'codex-guard')).toBeUndefined()

      // 3. Blocked by workTaskService.isSubtaskRunning (automation status === 'running')
      starting = false
      harness.cache.updateCalendarAutomationRuntime(created.event.eventId, {
        status: 'running',
        runState: 'running',
        createdSessionId: 'codex-guard'
      })
      const autoRes = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-guard',
        sessions: [{ tool: 'codex', sessionId: 'codex-guard' }],
        completed: true
      })
      expect(autoRes.ok).toBe(false)
      expect(autoRes.status).toBe('running')
      expect(harness.cache.getLocalCompletion(taskKey, 'codex', 'codex-guard')).toBeUndefined()
      expect(harness.cache.getCalendarAutomation(created.event.eventId)?.runState).toBe('running')
    } finally {
      harness.dispose()
    }
  })

  it('does not falsely close WorkTaskService when listTaskRows scan fails and returns null', async () => {
    const title = '扫描失败保护'
    const harness = buildTestHarness({
      codexSessions: [makeAnsweredSession('codex', 'codex-scan-fail', title)],
      withWorkTask: true,
      listTaskRowsOverride: async () => null
    })

    try {
      const created = harness.workTaskService!.createScheduledTask({
        title,
        agentTool: 'codex',
        startAt: BASE,
        durationMin: 60,
        autoCreateSession: false
      })
      const taskKey = harness.cache.getTaskKeyForEvent(created.event.eventId)!
      harness.cache.updateCalendarAutomationRuntime(created.event.eventId, {
        status: 'created',
        runState: 'in_review',
        createdSessionId: 'codex-scan-fail'
      })

      const res = await harness.setSubtaskCompletion({
        taskKey,
        tool: 'codex',
        sessionId: 'codex-scan-fail',
        sessions: [{ tool: 'codex', sessionId: 'codex-scan-fail' }],
        completed: true
      })
      expect(res.ok).toBe(true)
      // Must NOT falsely close linked calendar automation when sibling scan failed
      expect(harness.cache.getCalendarAutomation(created.event.eventId)?.runState).toBe('in_review')
    } finally {
      harness.dispose()
    }
  })
})
