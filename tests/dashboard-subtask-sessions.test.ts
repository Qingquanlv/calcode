import { createElement, isValidElement, type ComponentType, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { SettingsStore, type SafeStorageAdapter } from '../src/main/services/settings-store'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { AnalyticsService } from '../src/main/services/analytics-service'
import type { AgentAdapter, ListSessionsOptions, ListSessionsResult } from '../src/main/adapters/types'
import { findDashboardJumpRow, resolveSubtaskDisplay } from '../src/renderer/src/utils/dashboard-subtasks'
import { dashboardOverview } from '../src/renderer/src/utils/dashboard-review'
import { setLanguagePreference } from '../src/shared/i18n'
import type {
  DashboardSubtaskRow,
  SessionIndexItem,
  SessionRuntimeState,
  SessionStatus,
  ToolType
} from '../src/shared/types'

function createMockSafeStorage(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/, '')
  }
}

function createFakeAdapter(
  tool: ToolType,
  sessions: SessionIndexItem[],
  states: Record<string, SessionRuntimeState>
): AgentAdapter {
  return {
    tool,
    async listSessions(opts?: ListSessionsOptions): Promise<ListSessionsResult> {
      const filtered = sessions.filter((s) =>
        opts?.sinceMs !== undefined ? s.updatedAt >= opts.sinceMs : true
      )
      return {
        items: opts?.limit !== undefined ? filtered.slice(0, opts.limit) : filtered
      }
    },
    async loadSessionState(item: SessionIndexItem): Promise<SessionRuntimeState | null> {
      return states[item.sessionId] ?? null
    },
    getWatchTarget(): string | null {
      return null
    }
  }
}

function createAdapterMap(
  overrides: Partial<Record<ToolType, AgentAdapter>>
): Record<ToolType, AgentAdapter> {
  return {
    codex: overrides.codex ?? createFakeAdapter('codex', [], {}),
    antigravity: overrides.antigravity ?? createFakeAdapter('antigravity', [], {}),
    agy: overrides.agy ?? createFakeAdapter('agy', [], {}),
    opencode: overrides.opencode ?? createFakeAdapter('opencode', [], {}),
    'claude-code': overrides['claude-code'] ?? createFakeAdapter('claude-code', [], {}),
    'deepseek-harness':
      overrides['deepseek-harness'] ?? createFakeAdapter('deepseek-harness', [], {})
  }
}

function collectElements(node: ReactNode, predicate: (el: ReactElement<Record<string, unknown>>) => boolean): Array<ReactElement<Record<string, unknown>>> {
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

afterEach(() => setLanguagePreference('zh-CN'))

describe('dashboard multi-session subtask attribution and Gantt jump', () => {
  function setupMultiSessionScenario(opencodeStatus: Extract<SessionStatus, 'answering' | 'error'>) {
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache, createMockSafeStorage())
    const now = new Date(2026, 11, 22, 13, 30, 0).getTime()
    const eventStart = new Date(2026, 11, 22, 10, 0, 0).getTime()
    const eventEnd = new Date(2026, 11, 22, 12, 0, 0).getTime()
    const taskKey = 'calcode::multi-session-event'

    cache.upsertCalendarTasks([
      {
        taskKey,
        projectName: 'calcode',
        taskTitle: '多会话汇总与甘特跳转验证',
        plannedBlocks: [
          {
            eventId: 'ev-multi-1',
            calendarName: 'Work',
            startAt: eventStart,
            endAt: eventEnd
          }
        ],
        updatedAt: eventStart
      }
    ])
    // Codex is bound first (answered), OpenCode is bound second (answering or error)
    cache.addManualBinding(taskKey, 'codex', 'sess-codex-1')
    cache.addManualBinding(taskKey, 'opencode', 'sess-opencode-1')

    const codexSession: SessionIndexItem = {
      tool: 'codex',
      sessionId: 'sess-codex-1',
      title: 'Codex 已回答会话',
      createdAt: eventStart,
      updatedAt: eventStart + 25 * 60_000
    }
    const opencodeSession: SessionIndexItem = {
      tool: 'opencode',
      sessionId: 'sess-opencode-1',
      title: 'OpenCode 处理中会话',
      createdAt: eventStart + 30 * 60_000,
      updatedAt: eventStart + 45 * 60_000
    }

    const codexState: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 'sess-codex-1',
      title: 'Codex 已回答会话',
      status: 'answered',
      startedAt: eventStart,
      endedAt: eventStart + 25 * 60_000,
      lastMessageTs: eventStart + 25 * 60_000,
      turns: [
        {
          turnIndex: 0,
          userSentAt: eventStart,
          assistantReplyAt: eventStart + 25 * 60_000,
          blueEndAt: eventStart + 25 * 60_000,
          userPreview: 'check codex',
          assistantPreview: 'codex replied',
          userText: 'check codex',
          assistantText: 'codex replied',
          isQuestioningBack: false
        }
      ]
    }
    const opencodeState: SessionRuntimeState = {
      tool: 'opencode',
      sessionId: 'sess-opencode-1',
      title: 'OpenCode 处理中会话',
      status: opencodeStatus,
      startedAt: eventStart + 30 * 60_000,
      endedAt: opencodeStatus === 'error' ? eventStart + 45 * 60_000 : null,
      lastMessageTs: eventStart + 45 * 60_000,
      turns: [
        {
          turnIndex: 0,
          userSentAt: eventStart + 30 * 60_000,
          assistantReplyAt: opencodeStatus === 'error' ? eventStart + 45 * 60_000 : null,
          blueEndAt: opencodeStatus === 'error' ? eventStart + 45 * 60_000 : null,
          userPreview: 'check opencode',
          assistantPreview: opencodeStatus === 'error' ? 'fatal error' : '',
          userText: 'check opencode',
          assistantText: opencodeStatus === 'error' ? 'fatal error' : '',
          isQuestioningBack: false
        }
      ]
    }

    const statesByKey = new Map<string, SessionRuntimeState>([
      ['codex:sess-codex-1', codexState],
      ['opencode:sess-opencode-1', opencodeState]
    ])

    const board = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        codex: createFakeAdapter('codex', [codexSession], { 'sess-codex-1': codexState }),
        opencode: createFakeAdapter('opencode', [opencodeSession], { 'sess-opencode-1': opencodeState })
      }),
      watcher: { setWatchedSessions: vi.fn() },
      notifier: { seedFromRows: vi.fn() },
      now: () => now
    })

    const analytics = new AnalyticsService({
      cache,
      getBoard: (ws, we) => board.getBoard(ws, we),
      getSessionRuntimeState: async (tool, sessionId) => statesByKey.get(`${tool}:${sessionId}`) ?? null,
      countCommits: async () => null,
      now: () => now
    })

    return { cache, board, analytics, now, taskKey }
  }

  it('attributes answering status, tool, and rowId to OpenCode (not Codex) across all-agent and per-tool views', async () => {
    const { cache, board, analytics, now, taskKey } = setupMultiSessionScenario('answering')
    try {
      const dayStart = new Date(2026, 11, 22, 0, 0, 0).getTime()
      const dayEnd = new Date(2026, 11, 23, 0, 0, 0).getTime()
      const boardSnapshot = await board.getBoard(dayStart, dayEnd)
      expect(boardSnapshot.rows).toHaveLength(2)
      expect(boardSnapshot.rows.map(r => [r.tool, r.status])).toEqual([
        ['codex', 'answered'],
        ['opencode', 'answering']
      ])

      // 1. All-agent view: primary status/tool/rowId must all belong to OpenCode (answering), with per-session details
      const allSnap = await analytics.getDashboardSnapshot({ range: 'today', now })
      expect(allSnap.subtasks).toHaveLength(1)
      const allRow = allSnap.subtasks[0]
      expect(allRow).toMatchObject({
        taskKey,
        status: 'answering',
        tool: 'opencode',
        sessionId: 'sess-opencode-1',
        rowId: `${taskKey}::opencode::sess-opencode-1`
      })
      expect(allRow.sessions?.map(s => [s.tool, s.status, s.rowId])).toEqual([
        ['opencode', 'answering', `${taskKey}::opencode::sess-opencode-1`],
        ['codex', 'answered', `${taskKey}::codex::sess-codex-1`]
      ])

      // 2. Single-tool filter: Codex -> answered Codex
      const codexSnap = await analytics.getDashboardSnapshot({ range: 'today', now, tool: 'codex' })
      expect(codexSnap.subtasks).toHaveLength(1)
      expect(codexSnap.subtasks[0]).toMatchObject({
        taskKey,
        status: 'answered',
        tool: 'codex',
        sessionId: 'sess-codex-1',
        rowId: `${taskKey}::codex::sess-codex-1`
      })

      // 3. Single-tool filter: OpenCode -> answering OpenCode
      const opencodeSnap = await analytics.getDashboardSnapshot({ range: 'today', now, tool: 'opencode' })
      expect(opencodeSnap.subtasks).toHaveLength(1)
      expect(opencodeSnap.subtasks[0]).toMatchObject({
        taskKey,
        status: 'answering',
        tool: 'opencode',
        sessionId: 'sess-opencode-1',
        rowId: `${taskKey}::opencode::sess-opencode-1`
      })
    } finally {
      cache.close()
    }
  })

  it('drills into the exact status and opens the blocking session from the decision panel', async () => {
    const { cache, analytics, now } = setupMultiSessionScenario('error')
    try {
      const { DashboardDecisions } = await vi.importActual<{
        DashboardDecisions: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/DashboardDecisions')
      const snapshot = await analytics.getDashboardSnapshot({ range: 'today', now })
      const onInspect = vi.fn()
      const onJumpToSubtask = vi.fn()
      const panel = createElement(DashboardDecisions, {
        snapshot, local: dashboardOverview(snapshot), onInspect, onJumpToSubtask
      })
      const buttons = collectElements(panel, el => el.type === 'button')
      const button = (text: string) => buttons.find(el => extractText(el).trim() === text)!.props
      expect(button('已回答 0').disabled).toBe(true)
      ;(button('已报错 1').onClick as () => void)()
      expect(onInspect).toHaveBeenCalledWith('error')
      ;(button('超期未完成 1').onClick as () => void)()
      expect(onInspect).toHaveBeenCalledWith('overdue')
      ;(button('排查报错').onClick as () => void)()
      expect(onJumpToSubtask).toHaveBeenCalledWith(expect.objectContaining({
        status: 'error', tool: 'opencode', sessionId: 'sess-opencode-1',
        startedAt: snapshot.subtasks[0].sessions![0].startedAt
      }))

      const codex = await analytics.getDashboardSnapshot({ range: 'today', now, tool: 'codex' })
      const html = renderToStaticMarkup(createElement(DashboardDecisions, {
        snapshot: codex, local: dashboardOverview(codex), onInspect, onJumpToSubtask
      }))
      expect(html).toContain('核对结果')
      expect(html).not.toContain('OpenCode')
    } finally {
      cache.close()
    }
  })

  it('attributes error status, tool, and Gantt jump target to OpenCode under all-agent, per-tool, and error-filter views', async () => {
    const { cache, board, analytics, now, taskKey } = setupMultiSessionScenario('error')
    try {
      const dayStart = new Date(2026, 11, 22, 0, 0, 0).getTime()
      const dayEnd = new Date(2026, 11, 23, 0, 0, 0).getTime()
      const boardSnapshot = await board.getBoard(dayStart, dayEnd)

      const allSnap = await analytics.getDashboardSnapshot({ range: 'today', now })
      expect(allSnap.subtasks).toHaveLength(1)
      expect(allSnap.subtasks[0]).toMatchObject({
        taskKey,
        status: 'error',
        tool: 'opencode',
        sessionId: 'sess-opencode-1',
        rowId: `${taskKey}::opencode::sess-opencode-1`
      })

      const { DashboardSubtaskTable } = await vi.importActual<{
        DashboardSubtaskTable: ComponentType<{
          subtasks: DashboardSubtaskRow[]
          statusFilter: SessionStatus | 'open' | 'all'
          onJumpToSubtask?: (subtask: DashboardSubtaskRow) => void
        }>
      }>('../src/renderer/src/components/DashboardView')

      // All-agent open view: per-tool session badges + Gantt button jumps to OpenCode (error)
      const jumpedAll: DashboardSubtaskRow[] = []
      const allEl = createElement(DashboardSubtaskTable, {
        subtasks: allSnap.subtasks,
        statusFilter: 'open',
        onJumpToSubtask: (sub) => jumpedAll.push(sub)
      })
      const allHtml = renderToStaticMarkup(allEl)
      expect(allHtml).toContain('OpenCode')
      expect(allHtml).toContain('已报错')
      expect(allHtml).toContain('Codex · 已回答')
      expect(allHtml).not.toContain('Codex · 已报错')

      const allButtons = collectElements(allEl, (el) => el.type === 'button')
      const ganttBtn = allButtons.find((btn) => extractText(btn) === '甘特')
      expect(ganttBtn).toBeDefined()
      ;(ganttBtn!.props.onClick as () => void)()
      expect(jumpedAll).toHaveLength(1)
      expect(jumpedAll[0]).toMatchObject({
        tool: 'opencode',
        sessionId: 'sess-opencode-1',
        rowId: `${taskKey}::opencode::sess-opencode-1`,
        status: 'error'
      })
      // Clicking the Codex session pill jumps to Codex specifically
      const codexPillBtn = allButtons.find((btn) => extractText(btn) === 'Codex · 已回答')
      expect(codexPillBtn).toBeDefined()
      ;(codexPillBtn!.props.onClick as () => void)()
      expect(jumpedAll).toHaveLength(2)
      expect(jumpedAll[1]).toMatchObject({
        tool: 'codex',
        sessionId: 'sess-codex-1',
        rowId: `${taskKey}::codex::sess-codex-1`,
        status: 'answered'
      })

      // Error status filter view: only OpenCode error is shown and Gantt jumps to OpenCode
      const jumpedError: DashboardSubtaskRow[] = []
      const errorEl = createElement(DashboardSubtaskTable, {
        subtasks: allSnap.subtasks,
        statusFilter: 'error',
        onJumpToSubtask: (sub) => jumpedError.push(sub)
      })
      const errorHtml = renderToStaticMarkup(errorEl)
      expect(errorHtml).toContain('OpenCode')
      expect(errorHtml).toContain('已报错')
      expect(errorHtml).not.toContain('Codex')

      const errorButtons = collectElements(errorEl, (el) => el.type === 'button')
      const errorGanttBtn = errorButtons.find((btn) => extractText(btn) === '甘特')
      expect(errorGanttBtn).toBeDefined()
      ;(errorGanttBtn!.props.onClick as () => void)()
      expect(jumpedError).toHaveLength(1)
      expect(jumpedError[0]).toMatchObject({
        tool: 'opencode',
        sessionId: 'sess-opencode-1',
        rowId: `${taskKey}::opencode::sess-opencode-1`,
        status: 'error'
      })
      // Verify real board row match lands on OpenCode error row
      const matchedBoardRow = findDashboardJumpRow(boardSnapshot.rows, jumpedError[0])
      expect(matchedBoardRow).toMatchObject({
        tool: 'opencode',
        sessionId: 'sess-opencode-1',
        status: 'error'
      })

      // Single-tool filter views render only that tool's own status and jump to it
      const codexSnap = await analytics.getDashboardSnapshot({ range: 'today', now, tool: 'codex' })
      const jumpedCodex: DashboardSubtaskRow[] = []
      const codexEl = createElement(DashboardSubtaskTable, {
        subtasks: codexSnap.subtasks,
        statusFilter: 'open',
        onJumpToSubtask: (sub) => jumpedCodex.push(sub)
      })
      const codexHtml = renderToStaticMarkup(codexEl)
      expect(codexHtml).toContain('calcode · Codex')
      expect(codexHtml).toContain('>已回答</span>')
      expect(codexHtml).not.toContain('已报错')
      expect(codexHtml).not.toContain('OpenCode')
      const codexGanttBtn = collectElements(codexEl, (el) => el.type === 'button')
        .find((btn) => extractText(btn) === '甘特')
      ;(codexGanttBtn!.props.onClick as () => void)()
      expect(findDashboardJumpRow(boardSnapshot.rows, jumpedCodex[0])).toMatchObject({
        tool: 'codex',
        sessionId: 'sess-codex-1',
        status: 'answered'
      })

      const opencodeSnap = await analytics.getDashboardSnapshot({ range: 'today', now, tool: 'opencode' })
      const jumpedOpencode: DashboardSubtaskRow[] = []
      const opencodeEl = createElement(DashboardSubtaskTable, {
        subtasks: opencodeSnap.subtasks,
        statusFilter: 'open',
        onJumpToSubtask: (sub) => jumpedOpencode.push(sub)
      })
      const opencodeHtml = renderToStaticMarkup(opencodeEl)
      expect(opencodeHtml).toContain('calcode · OpenCode')
      expect(opencodeHtml).toContain('已报错')
      expect(opencodeHtml).not.toContain('Codex')
      const opencodeGanttBtn = collectElements(opencodeEl, (el) => el.type === 'button')
        .find((btn) => extractText(btn) === '甘特')
      ;(opencodeGanttBtn!.props.onClick as () => void)()
      expect(findDashboardJumpRow(boardSnapshot.rows, jumpedOpencode[0])).toMatchObject({
        tool: 'opencode',
        sessionId: 'sess-opencode-1',
        status: 'error'
      })
    } finally {
      cache.close()
    }
  })

  it('renders answering multi-session breakdown without misattributing to Codex and jumps to OpenCode by default', async () => {
    const { cache, board, analytics, now, taskKey } = setupMultiSessionScenario('answering')
    try {
      const dayStart = new Date(2026, 11, 22, 0, 0, 0).getTime()
      const dayEnd = new Date(2026, 11, 23, 0, 0, 0).getTime()
      const boardSnapshot = await board.getBoard(dayStart, dayEnd)
      const allSnap = await analytics.getDashboardSnapshot({ range: 'today', now })

      const { DashboardSubtaskTable } = await vi.importActual<{
        DashboardSubtaskTable: ComponentType<{
          subtasks: DashboardSubtaskRow[]
          statusFilter: SessionStatus | 'open' | 'all'
          onJumpToSubtask?: (subtask: DashboardSubtaskRow) => void
        }>
      }>('../src/renderer/src/components/DashboardView')

      const jumped: DashboardSubtaskRow[] = []
      const el = createElement(DashboardSubtaskTable, {
        subtasks: allSnap.subtasks,
        statusFilter: 'open',
        onJumpToSubtask: (sub) => jumped.push(sub)
      })
      const html = renderToStaticMarkup(el)
      expect(html).toContain('共 2 条会话')
      expect(html).toContain('OpenCode · 回答中')
      expect(html).toContain('Codex · 已回答')
      expect(html).not.toContain('Codex · 回答中')

      const buttons = collectElements(el, (node) => node.type === 'button')
      const ganttBtn = buttons.find((btn) => extractText(btn) === '甘特')
      ;(ganttBtn!.props.onClick as () => void)()
      expect(jumped[0]).toMatchObject({
        tool: 'opencode',
        sessionId: 'sess-opencode-1',
        rowId: `${taskKey}::opencode::sess-opencode-1`,
        status: 'answering'
      })
      expect(findDashboardJumpRow(boardSnapshot.rows, jumped[0])).toMatchObject({
        tool: 'opencode',
        sessionId: 'sess-opencode-1',
        status: 'answering'
      })

      setLanguagePreference('en')
      const enHtml = renderToStaticMarkup(el)
      expect(enHtml).toContain('Sessions (2)')
      expect(enHtml).toContain('OpenCode · Active')
      expect(enHtml).toContain('Codex · Replied')
      expect(enHtml).toContain('Jump to OpenCode session')
    } finally {
      cache.close()
    }
  })

  it('uses the target session timestamps for cross-day multi-session jumps and handles same-tool multi-session errors', async () => {
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache, createMockSafeStorage())
    const day1 = new Date(2026, 11, 21, 10, 0, 0).getTime()
    const day2 = new Date(2026, 11, 22, 10, 0, 0).getTime()
    const now = new Date(2026, 11, 22, 13, 0, 0).getTime()
    const taskKey = 'calcode::same-tool-multi'

    cache.upsertCalendarTasks([
      {
        taskKey,
        projectName: 'calcode',
        taskTitle: '跨天同工具多会话',
        plannedBlocks: [
          { eventId: 'ev-same-tool', calendarName: 'Work', startAt: day1, endAt: day1 + 3600_000 }
        ],
        updatedAt: day1
      }
    ])
    cache.addManualBinding(taskKey, 'codex', 'sess-codex-old')
    cache.addManualBinding(taskKey, 'codex', 'sess-codex-err')

    const sOld: SessionIndexItem = {
      tool: 'codex', sessionId: 'sess-codex-old', title: 'Old Codex', createdAt: day1, updatedAt: day1 + 30 * 60_000
    }
    const sErr: SessionIndexItem = {
      tool: 'codex', sessionId: 'sess-codex-err', title: 'Error Codex', createdAt: day2, updatedAt: day2 + 15 * 60_000
    }
    const states: Record<string, SessionRuntimeState> = {
      'sess-codex-old': {
        tool: 'codex', sessionId: 'sess-codex-old', title: 'Old Codex', status: 'answered',
        startedAt: day1, endedAt: day1 + 30 * 60_000, lastMessageTs: day1 + 30 * 60_000, turns: []
      },
      'sess-codex-err': {
        tool: 'codex', sessionId: 'sess-codex-err', title: 'Error Codex', status: 'error',
        startedAt: day2, endedAt: day2 + 15 * 60_000, lastMessageTs: day2 + 15 * 60_000, turns: []
      }
    }

    const board = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({ codex: createFakeAdapter('codex', [sOld, sErr], states) }),
      watcher: { setWatchedSessions: vi.fn() },
      notifier: { seedFromRows: vi.fn() },
      now: () => now
    })
    const analytics = new AnalyticsService({
      cache,
      getBoard: (ws, we) => board.getBoard(ws, we),
      getSessionRuntimeState: async (_tool, id) => states[id] ?? null,
      countCommits: async () => null,
      now: () => now
    })

    try {
      const snap = await analytics.getDashboardSnapshot({
        range: 'custom',
        customStartAt: day1,
        customEndAt: day2,
        now,
        tool: 'codex'
      })
      expect(snap.subtasks).toHaveLength(1)
      expect(snap.subtasks[0]).toMatchObject({
        status: 'error',
        tool: 'codex',
        sessionId: 'sess-codex-err',
        rowId: `${taskKey}::codex::sess-codex-err`
      })
      const display = resolveSubtaskDisplay(snap.subtasks[0], 'error')
      expect(display.isMultiSession).toBe(false)
      expect(display.jumpTarget).toMatchObject({
        rowId: `${taskKey}::codex::sess-codex-err`,
        startedAt: day2,
        endedAt: day2 + 15 * 60_000
      })
    } finally {
      cache.close()
    }
  })

  it('preserves existing display and jump behavior for single-session subtasks', async () => {
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache, createMockSafeStorage())
    const now = new Date(2026, 11, 22, 13, 0, 0).getTime()
    const startAt = new Date(2026, 11, 22, 10, 0, 0).getTime()
    const taskKey = 'calcode::single-session'

    cache.upsertCalendarTasks([
      {
        taskKey,
        projectName: 'calcode',
        taskTitle: '单会话回归校验',
        plannedBlocks: [{ eventId: 'ev-single', calendarName: 'Work', startAt, endAt: startAt + 3600_000 }],
        updatedAt: startAt
      }
    ])
    cache.addManualBinding(taskKey, 'codex', 'sess-single')
    const singleState: SessionRuntimeState = {
      tool: 'codex', sessionId: 'sess-single', title: 'Single', status: 'answered',
      startedAt: startAt, endedAt: startAt + 20 * 60_000, lastMessageTs: startAt + 20 * 60_000, turns: []
    }
    const board = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        codex: createFakeAdapter(
          'codex',
          [{ tool: 'codex', sessionId: 'sess-single', title: 'Single', createdAt: startAt, updatedAt: startAt + 20 * 60_000 }],
          { 'sess-single': singleState }
        )
      }),
      watcher: { setWatchedSessions: vi.fn() },
      notifier: { seedFromRows: vi.fn() },
      now: () => now
    })
    const analytics = new AnalyticsService({
      cache,
      getBoard: (ws, we) => board.getBoard(ws, we),
      getSessionRuntimeState: async () => singleState,
      countCommits: async () => null,
      now: () => now
    })

    try {
      const snap = await analytics.getDashboardSnapshot({ range: 'today', now })
      expect(snap.subtasks).toHaveLength(1)
      const singleRow = snap.subtasks[0]

      const { DashboardSubtaskTable } = await vi.importActual<{
        DashboardSubtaskTable: ComponentType<{
          subtasks: DashboardSubtaskRow[]
          statusFilter: SessionStatus | 'open' | 'all'
          onJumpToSubtask?: (subtask: DashboardSubtaskRow) => void
        }>
      }>('../src/renderer/src/components/DashboardView')

      const jumped: DashboardSubtaskRow[] = []
      const el = createElement(DashboardSubtaskTable, {
        subtasks: [singleRow],
        statusFilter: 'open',
        onJumpToSubtask: (sub) => jumped.push(sub)
      })
      const html = renderToStaticMarkup(el)
      expect(html).toContain('calcode · Codex')
      expect(html).toContain('>已回答</span>')
      expect(html).not.toContain('共 1 条会话')

      const ganttBtn = collectElements(el, (node) => node.type === 'button')
        .find((btn) => extractText(btn) === '甘特')
      ;(ganttBtn!.props.onClick as () => void)()
      expect(jumped).toHaveLength(1)
      expect(jumped[0]).toBe(singleRow)
    } finally {
      cache.close()
    }
  })
})
