import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAgyAdapter, createAntigravityAdapter } from '../src/main/adapters/antigravity-adapter'
import { createCodexAdapter } from '../src/main/adapters/codex-adapter'
import { createOpenCodeAdapter } from '../src/main/adapters/opencode-adapter'
import { AppCacheDb } from '../src/main/db/app-cache'
import { SettingsStore, type SafeStorageAdapter } from '../src/main/services/settings-store'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { ReplyNotifier } from '../src/main/services/notification-service'
import type { generateReviewReport } from '../src/main/services/llm-service'
import type { AgentAdapter, ListSessionsOptions, ListSessionsResult } from '../src/main/adapters/types'
import { mapRawEventToCalendarItem } from '../src/shared/calendar-events'
import { ALL_TOOL_VALUES, DEFAULT_STATUS_VALUES, filterTasks } from '../src/renderer/src/utils/task-filters'
import type {
  CachedSummary,
  GanttRow,
  GanttCompletionInput,
  CalendarTask,
  ReviewReport,
  SessionIndexItem,
  SessionRuntimeState,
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
  states: Record<string, SessionRuntimeState>,
  options?: Pick<ListSessionsResult, 'warning'>
): AgentAdapter {
  return {
    tool,
    async listSessions(opts?: ListSessionsOptions): Promise<ListSessionsResult> {
      const filtered = sessions.filter((s) =>
        opts?.sinceMs !== undefined ? s.updatedAt >= opts.sinceMs : true
      )
      return {
        items: opts?.limit !== undefined ? filtered.slice(0, opts.limit) : filtered,
        ...(options?.warning ? { warning: options.warning } : {})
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

describe('BoardOrchestrator', () => {
  let tempDir: string
  let cache: AppCacheDb
  let settingsStore: SettingsStore

  const DAY_MS = 24 * 60 * 60 * 1000
  const BASE_NOW = Date.parse('2026-12-17T12:00:00.000Z')
  const WINDOW_START = Date.parse('2026-12-17T00:00:00.000Z')
  const WINDOW_END = Date.parse('2026-12-18T00:00:00.000Z')

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'board-orchestrator-test-'))
    cache = new AppCacheDb(join(tempDir, 'app-cache.sqlite'))
    settingsStore = new SettingsStore(cache, createMockSafeStorage())
  })

  afterEach(() => {
    cache.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  function createTestBoard(
    sessions: SessionIndexItem[],
    overrides: Partial<Record<ToolType, AgentAdapter>> = {}
  ) {
    cache.upsertCalendarTasks(
      ['Today', 'Tomorrow'].map((title, i) => ({
        taskKey: title,
        taskTitle: title,
        projectName: 'Test',
        updatedAt: BASE_NOW,
        plannedBlocks: [{
          eventId: title,
          calendarName: 'Work',
          startAt: BASE_NOW + i * DAY_MS,
          endAt: BASE_NOW + i * DAY_MS + 60_000
        }]
      }))
    )
    const adapters = createAdapterMap({ codex: createFakeAdapter('codex', sessions, {}), ...overrides })
    const setWatchedSessions = vi.fn()
    const seedFromRows = vi.fn()
    const board = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters,
      watcher: { setWatchedSessions },
      notifier: { seedFromRows },
      now: () => BASE_NOW
    })
    return { board, codex: adapters.codex, setWatchedSessions, seedFromRows }
  }

  it('includes only intersecting plans and shows a boundary instant on the next page', async () => {
    const { board } = createTestBoard([])
    const end = BASE_NOW + 60_000
    cache.upsertCalendarTasks([{
      taskKey: 'marker', projectName: 'Test', taskTitle: 'Moment', updatedAt: BASE_NOW,
      plannedBlocks: [{ eventId: 'marker', calendarName: 'Work', startAt: end, endAt: end }]
    }])
    const first = await board.getBoard(BASE_NOW, end)
    expect(first.rows.map(row => row.taskKey)).toEqual(['Today'])
    const second = await board.getBoard(end, end + 60_000)
    expect(second.rows.map(row => row.taskKey)).toEqual(['marker'])
  })

  const todaySession: SessionIndexItem = {
    tool: 'codex', sessionId: 'today', title: 'Today', createdAt: BASE_NOW, updatedAt: BASE_NOW
  }

  describe('Antigravity split', () => {
    const sessionId = 'shared-id'

    function writeSession(root: 'antigravity' | 'agy', updatedAt = BASE_NOW) {
      const logs = join(tempDir, root, 'brain', sessionId, '.system_generated', 'logs')
      mkdirSync(logs, { recursive: true })
      const transcript = join(logs, 'transcript.jsonl')
      writeFileSync(transcript, [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'Other title', created_at: new Date(updatedAt - 1000) },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: root, created_at: new Date(updatedAt) }
      ].map(entry => JSON.stringify(entry) + '\n').join(''))
      utimesSync(transcript, new Date(updatedAt), new Date(updatedAt))
    }

    function reopen() {
      cache.close()
      cache = new AppCacheDb(join(tempDir, 'app-cache.sqlite'))
      settingsStore = new SettingsStore(cache, createMockSafeStorage())
      return new BoardOrchestrator({
        cache, settingsStore, now: () => BASE_NOW + 60_000,
        isDesktopAppInstalled: () => false,
        adapters: createAdapterMap({
          antigravity: createAntigravityAdapter(join(tempDir, 'antigravity')),
          agy: createAgyAdapter(join(tempDir, 'agy'))
        })
      })
    }

    function upgrade(seed?: (db: DatabaseSync) => void) {
      createTestBoard([])
      cache.setSetting('settings_enabled_agents', JSON.stringify({ antigravity: true }))
      // Both old releases persisted just the unified tool, ID and occurrence, without a source.
      const db = new DatabaseSync(join(tempDir, 'app-cache.sqlite'))
      db.exec(`
        DROP TABLE task_session_bindings;
        CREATE TABLE task_session_bindings (
          task_key TEXT NOT NULL, tool TEXT NOT NULL, session_id TEXT NOT NULL,
          created_at INTEGER NOT NULL, bound_event_id TEXT, PRIMARY KEY (task_key, tool, session_id)
        );
      `)
      db.prepare('INSERT INTO task_session_bindings VALUES (?, ?, ?, ?, ?)')
        .run('Today', 'antigravity', sessionId, BASE_NOW, 'Today')
      seed?.(db)
      db.close()
      return reopen()
    }

    it('keeps a manual CLI binding across upgrade and restart when the titles differ', async () => {
      writeSession('agy')
      const board = upgrade()
      expect(await board.searchSessions(sessionId, 'agy')).toMatchObject([{ sessionId, title: 'Other title' }])
      const expected = {
        taskKey: 'Today', tool: 'agy', sessionId, sessionMode: 'cli', bindingSource: 'manual',
        status: 'answered', turns: [{ assistantText: 'agy' }]
      }
      expect((await board.refreshSessions(WINDOW_START, WINDOW_END)).rows).toMatchObject([expected])
      expect(cache.getBindingsForTask('Today')).toEqual([{ tool: 'agy', sessionId }])
      expect((await reopen().getBoard(WINDOW_START, WINDOW_END)).rows).toMatchObject([expected])
    })

    it('preserves local completion for an old CLI session outside the recent index', async () => {
      writeSession('agy', BASE_NOW - 45 * DAY_MS)
      const board = upgrade(() => cache.setLocalCompletion('Today', 'antigravity', sessionId, BASE_NOW))
      expect(await board.listTaskRows('Today')).toMatchObject([{
        tool: 'agy', sessionId, bindingSource: 'manual', status: 'completed', completion: 'local'
      }])
      expect(cache.getLocalCompletion('Today', 'antigravity', sessionId)).toBeUndefined()
      expect(cache.getLocalCompletion('Today', 'agy', sessionId)).toBe(BASE_NOW)
    })

    it('drops duplicate antigravity completion when migrating a legacy CLI binding with an existing AGY completion', async () => {
      writeSession('agy')
      const board = upgrade(() => {
        cache.setLocalCompletion('Today', 'antigravity', sessionId, BASE_NOW - 500)
        cache.setLocalCompletion('Today', 'agy', sessionId, BASE_NOW)
      })
      expect(await board.listTaskRows('Today')).toMatchObject([{
        tool: 'agy', sessionId, bindingSource: 'manual', status: 'completed', completion: 'local', endedAt: BASE_NOW
      }])
      expect(cache.getLocalCompletion('Today', 'antigravity', sessionId)).toBeUndefined()
      expect(cache.getLocalCompletion('Today', 'agy', sessionId)).toBe(BASE_NOW)
    })

    it('finalizes a permanently missing legacy session after one full scan instead of rescanning forever', async () => {
      upgrade()
      const antigravity = createFakeAdapter('antigravity', [], {})
      const agy = createFakeAdapter('agy', [], {})
      const desktopScan = vi.spyOn(antigravity, 'listSessions')
      const cliScan = vi.spyOn(agy, 'listSessions')
      const board = new BoardOrchestrator({
        cache, settingsStore, now: () => BASE_NOW, isDesktopAppInstalled: () => false,
        adapters: createAdapterMap({ antigravity, agy })
      })

      expect(cache.hasPendingAntigravityBindings()).toBe(true)
      await board.refreshSessions(WINDOW_START, WINDOW_END)
      expect(desktopScan).toHaveBeenCalledWith({ limit: Infinity })
      expect(cliScan).toHaveBeenCalledWith({ limit: Infinity })
      expect(cache.hasPendingAntigravityBindings()).toBe(false)
      expect(cache.getBindingsForTask('Today')).toEqual([{ tool: 'antigravity', sessionId }])

      desktopScan.mockClear()
      cliScan.mockClear()
      await board.refreshSessions(WINDOW_START, WINDOW_END)
      expect(desktopScan).toHaveBeenNthCalledWith(1, expect.objectContaining({ sinceMs: expect.any(Number) }))
      expect(cliScan).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sinceMs: expect.any(Number) }))
      expect(cliScan).not.toHaveBeenCalledWith({ limit: Infinity })
    })

    it('offers repair when an older desktop session has the same ID and respects the choice', async () => {
      writeSession('agy')
      writeSession('antigravity', BASE_NOW - 45 * DAY_MS)
      const board = upgrade()
      expect((await board.getBoard(WINDOW_START, WINDOW_END)).rows).toMatchObject([{
        tool: 'antigravity', sessionId, bindingSource: 'manual', needsRebind: true
      }])
      await board.replaceBinding({
        taskKey: 'Today', oldTool: 'antigravity', oldSessionId: sessionId, newTool: 'agy', newSessionId: sessionId
      })
      expect((await reopen().getBoard(WINDOW_START, WINDOW_END)).rows).toMatchObject([{
        tool: 'agy', sessionId, bindingSource: 'manual'
      }])
      expect(cache.getExclusionsForTask('Today')).toEqual([{ tool: 'antigravity', sessionId }])
    })

    it('keeps a confirmed desktop binding when the desktop copy later disappears', async () => {
      writeSession('antigravity')
      writeSession('agy')
      const board = upgrade()
      expect(await board.listTaskRows('Today')).toMatchObject([{ tool: 'antigravity', needsRebind: true }])
      await board.bindSession({ taskKey: 'Today', tool: 'antigravity', sessionId })
      rmSync(join(tempDir, 'antigravity'), { recursive: true })
      expect(await reopen().listTaskRows('Today')).toMatchObject([{ bindingSource: 'unavailable' }])
      expect(cache.getBindingsForTask('Today')).toEqual([{ tool: 'antigravity', sessionId }])
    })

    it('keeps the desktop repair path available beyond the search result cap', async () => {
      upgrade()
      const old: SessionIndexItem = {
        ...todaySession, tool: 'antigravity', sessionId, title: 'Other title', updatedAt: BASE_NOW - 45 * DAY_MS
      }
      const recent = Array.from({ length: 500 }, (_, i) => ({
        ...old, sessionId: 'recent-' + i, updatedAt: BASE_NOW
      }))
      const board = new BoardOrchestrator({
        cache, settingsStore, now: () => BASE_NOW, isDesktopAppInstalled: () => false,
        adapters: createAdapterMap({
          antigravity: createFakeAdapter('antigravity', [...recent, old], {}),
          agy: createFakeAdapter('agy', [{ ...old, tool: 'agy', updatedAt: BASE_NOW }], {})
        })
      })
      expect(await board.listTaskRows('Today')).toMatchObject([{ tool: 'antigravity', sessionId, needsRebind: true }])
      expect(await board.searchSessions(sessionId, 'antigravity')).toEqual([old])
      expect(await board.searchSessions('', 'antigravity')).toHaveLength(500)
    })

    it('waits for a readable desktop index and retries after refresh', async () => {
      writeSession('agy')
      const brain = join(tempDir, 'antigravity', 'brain')
      mkdirSync(join(tempDir, 'antigravity'))
      writeFileSync(brain, 'not a directory')
      const board = upgrade()
      expect((await board.getBoard(WINDOW_START, WINDOW_END)).warnings)
        .toContainEqual({ tool: 'antigravity', reason: 'unreadable' })
      expect(cache.getBindingsForTask('Today')).toEqual([{ tool: 'antigravity', sessionId }])
      rmSync(brain)
      const refreshed = await board.refreshSessions(WINDOW_START, WINDOW_END)
      expect(refreshed.rows).toMatchObject([{ tool: 'agy', sessionId, bindingSource: 'manual' }])
    })

    it('does not use a disabled source or override an explicit AGY exclusion', async () => {
      writeSession('agy')
      const board = upgrade()
      const { enabledAgents } = settingsStore.getAgentSettings()
      await board.saveSettings({ enabledAgents: { ...enabledAgents, antigravity: false } })
      expect(await board.listTaskRows('Today')).toMatchObject([{ bindingSource: 'unavailable' }])
      cache.removeBinding('Today', 'agy', sessionId)
      await board.saveSettings({ enabledAgents })
      expect(await board.listTaskRows('Today')).toMatchObject([{ bindingSource: 'unavailable' }])
      expect(cache.getExclusionsForTask('Today')).toEqual([{ tool: 'agy', sessionId }])
    })

    it('uses a launch receipt only for its own event and keeps desktop siblings intact', async () => {
      writeSession('antigravity')
      writeSession('agy')
      const board = upgrade(db => {
        db.prepare('INSERT INTO task_session_bindings VALUES (?, ?, ?, ?, ?)')
          .run('Tomorrow', 'antigravity', sessionId, BASE_NOW, 'Tomorrow')
        db.prepare(`
          INSERT INTO calendar_event_automation (event_id, agent_tool, created_session_id, updated_at)
          VALUES ('Tomorrow', 'antigravity', ?, ?)
        `).run(sessionId, BASE_NOW)
      })
      expect(cache.getBindingsForTask('Tomorrow')).toEqual([{ tool: 'agy', sessionId }])
      expect(await board.listTaskRows('Today')).toMatchObject([{ tool: 'antigravity', needsRebind: true }])
    })
  })

  describe('Gantt completion', () => {
    function setup(count = 1, manual = true) {
      const sessions = Array.from({ length: count }, (_, i) => ({
        ...todaySession, sessionId: String(i), cwd: '/test/' + i
      }))
      const states: Record<string, SessionRuntimeState> = {}
      for (const item of sessions) {
        states[item.sessionId] = {
          ...item, startedAt: BASE_NOW - 1000, endedAt: BASE_NOW, lastMessageTs: BASE_NOW,
          status: 'answered', turns: []
        }
      }
      createTestBoard([])
      if (manual) for (const item of sessions) cache.addManualBinding('Today', 'codex', item.sessionId)
      const isSessionBusy = vi.fn(() => false)
      const watch = vi.fn()
      const codex = createFakeAdapter('codex', sessions, states)
      const opencode = createFakeAdapter('opencode', [], {})
      const board = new BoardOrchestrator({
        cache, settingsStore, now: () => BASE_NOW + 2000,
        adapters: createAdapterMap({ codex, opencode }),
        watcher: { setWatchedSessions: watch }, isSessionBusy
      })
      const rows = async () => (await board.getBoard(WINDOW_START, WINDOW_END)).rows
      return { board, states, sessions, watch, rows, isSessionBusy, codex, opencode }
    }

    function click(row: GanttRow): GanttCompletionInput {
      return {
        taskKey: row.taskKey, tool: row.tool, sessionId: row.sessionId, bindingSource: row.bindingSource,
        previous: row.completion ?? null,
        lastMessageTs: row.lastMessageTs ?? null, eventId: row.plannedBlocks.length === 1 ? row.plannedBlocks[0].eventId : null
      }
    }

    it.each(['completed', 'ready'])('keeps a legacy AGY launch locally completed after upgrade (run state %s)', async runState => {
      const { eventId } = cache.createLocalCalendarEvent({
        projectName: 'Test', title: 'Today', startAt: BASE_NOW, endAt: BASE_NOW + 60_000
      })
      const taskKey = cache.getTaskKeyForEvent(eventId)!
      const completedAt = BASE_NOW + 1000
      cache.setLocalCompletion(taskKey, 'antigravity', 'cli', completedAt)
      cache.close()

      // Simulate a pre-split database before the legacy_antigravity column existed.
      const path = join(tempDir, 'app-cache.sqlite')
      const legacy = new DatabaseSync(path)
      try {
        legacy.exec(`
          DROP TABLE task_session_bindings;
          CREATE TABLE task_session_bindings (
            task_key TEXT NOT NULL, tool TEXT NOT NULL, session_id TEXT NOT NULL,
            created_at INTEGER NOT NULL, bound_event_id TEXT, PRIMARY KEY (task_key, tool, session_id)
          );
        `)
        legacy.prepare('INSERT INTO task_session_bindings VALUES (?, ?, ?, ?, ?)')
          .run(taskKey, 'antigravity', 'cli', BASE_NOW, eventId)
        legacy.prepare(`
          INSERT INTO calendar_event_automation
            (event_id, agent_tool, created_session_id, status, run_state, updated_at)
          VALUES (?, 'antigravity', 'cli', 'created', ?, ?)
        `).run(eventId, runState, BASE_NOW)
      } finally {
        legacy.close()
      }

      cache = new AppCacheDb(path)
      const session: SessionIndexItem = { ...todaySession, tool: 'agy', sessionId: 'cli' }
      const agy = createFakeAdapter('agy', [session], {
        cli: {
          ...session, startedAt: BASE_NOW - 1000, endedAt: BASE_NOW, lastMessageTs: BASE_NOW,
          status: 'answered', turns: []
        }
      })
      const board = new BoardOrchestrator({
        cache, settingsStore: new SettingsStore(cache, createMockSafeStorage()),
        adapters: createAdapterMap({ agy }), now: () => BASE_NOW + 2000
      })
      const { rows } = await board.refreshSessions(WINDOW_START, WINDOW_END)
      expect(cache.getCalendarAutomation(eventId)).toMatchObject({ agentTool: 'agy', runState })
      expect(rows).toMatchObject([{
        taskKey, tool: 'agy', sessionId: 'cli', bindingSource: 'manual',
        status: 'completed', completion: 'local', endedAt: completedAt
      }])
      expect(filterTasks(rows, ALL_TOOL_VALUES, DEFAULT_STATUS_VALUES).filteredRows).toEqual([])
      expect(cache.getLocalCompletion(taskKey, 'antigravity', 'cli')).toBeUndefined()
      await board.setGanttCompletion(click(rows[0]))
      cache.close()
      cache = new AppCacheDb(path)
      expect(cache.getLocalCompletion(taskKey, 'agy', 'cli')).toBeUndefined()
    })

    it('completes and reopens only the selected sibling locally, even with identical names', async () => {
      const { board, rows, states } = setup(2)
      const input = click((await rows())[1])
      expect(await board.setGanttCompletion(input)).toEqual({ synced: false, message: '已标记完成' })
      expect(states['1'].archived).toBeUndefined()
      expect((await rows()).map(r => r.status)).toEqual(['answered', 'completed'])
      await expect(board.setGanttCompletion(input)).rejects.toThrow('变化')
      const reopen = click((await rows())[1])
      expect(await board.setGanttCompletion(reopen)).toEqual({ synced: false, message: '已重新打开任务' })
      expect((await rows()).map(r => r.status)).toEqual(['answered', 'answered'])
    })

    it('checks only the selected session without rebuilding other tasks or reading sibling messages', async () => {
      const { board, rows, codex, opencode } = setup(2)
      const input = click((await rows())[1])
      const index = vi.spyOn(codex, 'listSessions')
      const unrelated = vi.spyOn(opencode, 'listSessions')
      const read = vi.spyOn(codex, 'loadSessionState')
      const allTasks = vi.spyOn(cache, 'listAllTasks')
      const allAutomations = vi.spyOn(cache, 'listCalendarAutomations')
      const completions = vi.spyOn(cache, 'getLocalCompletions')
      await board.setGanttCompletion(input)
      expect(index).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: '1' }))
      expect(unrelated).not.toHaveBeenCalled()
      expect(read.mock.calls.map(([item]) => item.sessionId)).toEqual(['1'])
      expect(allTasks).not.toHaveBeenCalled()
      expect(allAutomations).not.toHaveBeenCalled()
      expect(completions).not.toHaveBeenCalled()
    })

    it('completes an unlinked occurrence locally without reading any session index', async () => {
      const { board, rows, codex } = setup(0)
      const input = click((await rows())[0])
      const list = vi.spyOn(codex, 'listSessions')
      const tasks = vi.spyOn(cache, 'listAllTasks')
      expect((await board.setGanttCompletion(input)).synced).toBe(false)
      await expect(board.setGanttCompletion(input)).rejects.toThrow('变化')
      expect(list).not.toHaveBeenCalled()
      expect(tasks).not.toHaveBeenCalled()
    })

    it.each(['wrong tool', 'wrong id', 'duplicate index'])('rejects a mismatched lookup (%s)', async kind => {
      const { board, rows, sessions, states } = setup()
      const input = click((await rows())[0])
      if (kind === 'wrong tool') states['0'].tool = 'opencode'
      if (kind === 'wrong id') states['0'].sessionId = 'another'
      if (kind === 'duplicate index') sessions.push({ ...sessions[0] })
      await expect(board.setGanttCompletion(input)).rejects.toThrow('变化')
    })

    it('keeps the project and parent of a manual session still active outside its scheduled day', async () => {
      const { rows } = setup(2)
      const task = cache.getCalendarTask('Today')!
      cache.upsertCalendarTasks([{
        ...task, plannedBlocks: [{ ...task.plannedBlocks[0], startAt: BASE_NOW - DAY_MS, endAt: BASE_NOW - DAY_MS + 60_000 }]
      }])
      cache.upsertCalendarAutomation('Today', {
        projectId: 'project', tagId: 'parent', priority: 'P0',
        agentTool: null, autoCreateSession: false, createWorktree: false
      })
      const metadata = { taskKey: 'Today', projectId: 'project', tagId: 'parent', priority: 'P0' }
      expect(await rows()).toMatchObject([{ ...metadata, sessionId: '0' }, { ...metadata, sessionId: '1' }])
    })

    it('never borrows a session bound to another task with a matching title', async () => {
      const { rows } = setup(1, false)
      cache.addManualBinding('Tomorrow', 'codex', '0')
      expect((await rows()).find(r => r.taskKey === 'Today')?.sessionId).toBeNull()
    })

    it('keeps natively archived sessions read-only and instructs restoring in the native app', async () => {
      const { board, rows, states } = setup()
      states['0'].archived = true
      const [row] = await rows()
      expect(row.completion).toBe('native')
      await expect(board.setGanttCompletion({ ...click(row), confirmed: true })).rejects.toThrow('原生客户端')
    })

    it('does not reuse a title suggestion across separate dates, even when completing just one occurrence', async () => {
      const { board, rows } = setup(1, false)
      const sameName = cache.getCalendarTask('Tomorrow')!
      cache.upsertCalendarTasks([{ ...sameName, taskTitle: 'Today' }])
      const [first] = await rows()
      expect(first.sessionId).toBeNull()
      expect(await board.syncUnlinkedTasks()).toBeNull()
      expect((await board.setGanttCompletion(click(first))).synced).toBe(false)
      const all = await board.queryBoard(WINDOW_START, WINDOW_END + DAY_MS)
      expect(all.rows.map(row => row.status)).toEqual(['completed', 'unlinked'])
    })

    it.each(['duplicate', 'prefix'])('leaves a %s match unlinked and completes only locally', async kind => {
      const { board, rows, sessions, states } = setup(kind === 'duplicate' ? 2 : 1, false)
      if (kind === 'prefix') sessions[0].title = states['0'].title = 'Today unrelated experiment'
      const [row] = await rows()
      expect(row.bindingSource).toBe('none')
      expect(row.sessionId).toBeNull()
      expect((await board.setGanttCompletion(click(row))).synced).toBe(false)
    })

    it('keeps a shared session active for its other task outside the displayed day', async () => {
      const { board, rows, states } = setup()
      cache.addManualBinding('Tomorrow', 'codex', '0')
      const [row] = await rows()
      await board.setGanttCompletion(click(row))
      const snapshot = await board.getBoard(WINDOW_START, WINDOW_END + DAY_MS)
      expect(snapshot.rows.map(r => r.status)).toEqual(['completed', 'answered'])
      board.applyLiveSessionState({ ...states['0'], status: 'questioning', lastMessageTs: BASE_NOW + 1000 })
      expect(board.getLatestActiveRows().map(r => r.status)).toEqual(['completed', 'questioning'])
    })

    it('rejects changes to session revision, binding and planned blocks, as well as active sessions', async () => {
      const { board, rows, states, isSessionBusy } = setup()
      const input = click((await rows())[0])
      await expect(board.setGanttCompletion({ ...input, eventId: 'other' })).rejects.toThrow('变化')
      await expect(board.setGanttCompletion({ ...input, tool: 'opencode' })).rejects.toThrow('变化')
      states['0'].lastMessageTs++
      await expect(board.setGanttCompletion(input)).rejects.toThrow('变化')
      states['0'].lastMessageTs--
      states['0'].status = 'answering'
      await expect(board.setGanttCompletion(input)).rejects.toThrow('运行')
      states['0'].status = 'questioning'
      await expect(board.setGanttCompletion(input)).rejects.toThrow('确认')
      isSessionBusy.mockReturnValue(true)
      await expect(board.setGanttCompletion({ ...input, confirmed: true })).rejects.toThrow('运行')
      cache.removeBinding('Today', 'codex', '0')
      await expect(board.setGanttCompletion(input)).rejects.toThrow('变化')
    })

    it('deduplicates concurrent completion clicks and blocks native open while completing', async () => {
      const { board, rows, codex } = setup()
      const input = click((await rows())[0])
      let release!: () => void
      const origLoad = codex.loadSessionState.bind(codex)
      vi.spyOn(codex, 'loadSessionState').mockImplementationOnce(async (...args) => {
        await new Promise<void>(resolve => { release = resolve })
        return origLoad(...args)
      })
      const first = board.setGanttCompletion(input)
      await Promise.resolve()
      const [second, open] = await Promise.allSettled([
        board.setGanttCompletion(input),
        board.openNativeApp({ tool: 'codex', sessionId: '0', sessionTitle: 'Today', mode: 'terminal' })
      ])
      release()
      expect(await first).toMatchObject({ synced: false })
      expect(second.status).toBe('rejected')
      expect(open).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('完成状态') }) })
    })

    it('persists a local-only completion, suppresses its watcher and leaves sibling metrics live', async () => {
      const { board, rows, watch } = setup(2)
      const [first] = await rows()
      await board.setGanttCompletion(click(first))
      const snapshot = await board.queryBoard(WINDOW_START, WINDOW_END)
      expect(snapshot.rows.map(r => r.status)).toEqual(['completed', 'answered'])
      expect(cache.getLocalCompletion('Today', 'codex', '1')).toBeUndefined()
      const reader = new AppCacheDb(join(tempDir, 'app-cache.sqlite'))
      try { expect(reader.getLocalCompletions()('Today', 'codex', '0')).toBe(BASE_NOW + 2000) }
      finally { reader.close() }
      const [done] = await rows()
      expect(watch).toHaveBeenLastCalledWith([expect.objectContaining({ sessionId: '1' })])
      await board.setGanttCompletion(click(done))
      expect((await rows())[0].status).toBe('answered')
    })

    it('never transfers completion from an unlinked row to a new session', async () => {
      const { board, rows, sessions } = setup(0)
      await board.setGanttCompletion(click((await rows())[0]))
      expect((await rows())[0].status).toBe('completed')
      sessions.push({ ...todaySession, sessionId: 'new', cwd: '/test' })
      const [linked] = (await board.refreshSessions(WINDOW_START, WINDOW_END)).rows
      expect(linked.sessionId).toBe('new')
      expect(linked.completion).toBeUndefined()
    })
  })

  it('limits board reads while retaining closed dependencies and out-of-window watches', async () => {
    const outside = { ...todaySession, sessionId: 'outside', title: 'Other' }
    const { board, setWatchedSessions } = createTestBoard([outside])
    const config = { projectId: null, agentTool: 'codex' as const, autoCreateSession: false, createWorktree: false }
    cache.upsertCalendarAutomation('Today', { ...config, dependsOnEventIds: ['Tomorrow'] })
    cache.upsertCalendarAutomation('Tomorrow', config)
    cache.updateCalendarAutomationRuntime('Tomorrow', { runState: 'cancelled' })
    cache.upsertCalendarAutomation('active', config)
    cache.updateCalendarAutomationRuntime('active', { createdSessionId: 'outside', runState: 'running' })
    cache.upsertCalendarAutomation('unrelated', config)
    const read = vi.spyOn(cache, 'listCalendarAutomations')
    const calendar = vi.spyOn(cache, 'getEffectiveCalendarEvents')
    const { rows } = await board.getBoard(WINDOW_START, WINDOW_END)
    expect(rows).toMatchObject([{ taskKey: 'Today', dependencyState: 'blocked' }])
    expect(setWatchedSessions).toHaveBeenCalledWith([outside])
    expect(read.mock.calls).toEqual([
      [{ eventIds: ['Today'], includeOpen: 'sessions' }],
      [{ eventIds: ['Tomorrow'] }]
    ])
    expect(calendar).toHaveBeenCalledWith(new Set(['Tomorrow', 'active']))
    cache.updateCalendarAutomationRuntime('Tomorrow', { runState: 'completed' })
    expect((await board.getBoard(WINDOW_START, WINDOW_END)).rows[0].dependencyState).toBeUndefined()
  })

  it('looks up each unlinked occurrence by event ID even when titles match', async () => {
    const { board } = createTestBoard([])
    cache.upsertCalendarTasks([{ ...cache.getCalendarTask('Tomorrow')!, taskTitle: 'Today' }])
    const config = { agentTool: null, autoCreateSession: false, createWorktree: false }
    cache.upsertCalendarAutomation('Today', {
      ...config, priority: 'P2', tagId: 'low', projectId: 'first'
    })
    cache.upsertCalendarAutomation('Tomorrow', {
      ...config, priority: 'P0', tagId: 'high', projectId: 'second'
    })
    const snapshot = vi.spyOn(cache, 'listCalendarAutomations')
    const lookup = vi.spyOn(cache, 'getCalendarAutomation')
    const { rows } = await board.queryBoard(WINDOW_START, WINDOW_END + DAY_MS)
    expect(rows).toMatchObject([
      { taskKey: 'Today', status: 'unlinked', priority: 'P2', tagId: 'low', projectId: 'first' },
      { taskKey: 'Tomorrow', status: 'unlinked', priority: 'P0', tagId: 'high', projectId: 'second' }
    ])
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(lookup).not.toHaveBeenCalled()
  })

  it('refreshActiveWindow rebuilds the active foreground window in place after DB changes', async () => {
    const { board } = createTestBoard([todaySession])
    expect(await board.refreshActiveWindow()).toBeNull()

    await board.getBoard(WINDOW_START, WINDOW_END)
    expect(board.getLatestActiveRows()[0]?.priority).toBe('P1')

    cache.upsertCalendarAutomation('Today', {
      projectId: null,
      priority: 'P0',
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: false
    })
    const refreshed = await board.refreshActiveWindow()
    expect(refreshed).toMatchObject({ window: { start: WINDOW_START, end: WINDOW_END } })
    expect(refreshed?.rows[0]?.priority).toBe('P0')
    expect(board.getLatestActiveRows()[0]?.priority).toBe('P0')
  })

  it('includes explicit unscheduled tasks only in the mobile board, without surfacing calendar orphans', async () => {
    const { board } = createTestBoard([])
    cache.upsertCalendarTasks(['backlog:example', 'orphan'].map(taskKey => ({
      taskKey, taskTitle: taskKey, projectName: '', plannedBlocks: [], updatedAt: BASE_NOW
    })))
    const rows = (await board.getBackgroundBoard(WINDOW_START, WINDOW_END)).rows
    expect(rows.find(r => r.taskKey === 'backlog:example')).toMatchObject({ plannedBlocks: [], status: 'unlinked' })
    expect(rows.some(r => r.taskKey === 'orphan')).toBe(false)
    const foreground = await board.getBoard(WINDOW_START, WINDOW_END)
    expect(foreground.rows.some(r => r.taskKey === 'backlog:example')).toBe(false)
  })

  it('keeps background queries from changing the foreground watch list, notifications and discovery window', async () => {
    const sessions: SessionIndexItem[] = []
    const { board, setWatchedSessions, seedFromRows } = createTestBoard(sessions)
    await board.getBoard(WINDOW_START, WINDOW_END)
    const background = await board.queryBoard(WINDOW_END, WINDOW_END + DAY_MS)
    const mobile = await board.getBackgroundBoard(WINDOW_END, WINDOW_END + DAY_MS)
    expect(mobile.rows.map(row => row.taskKey)).toEqual(['Tomorrow'])
    expect(background.rows.map((row) => row.taskKey)).toEqual(['Tomorrow'])
    expect(setWatchedSessions).toHaveBeenCalledTimes(1)
    expect(seedFromRows).toHaveBeenCalledTimes(1)
    sessions.push(todaySession)
    const update = await board.syncUnlinkedTasks()
    expect(update?.rows.map((row) => row.sessionId)).toEqual(['today'])
    expect(setWatchedSessions).toHaveBeenLastCalledWith([todaySession])
  })

  it('uses a single link snapshot across all tasks, including old manually bound sessions', async () => {
    const { board } = createTestBoard([{ ...todaySession, createdAt: BASE_NOW - 50 * DAY_MS, updatedAt: BASE_NOW - 50 * DAY_MS }])
    cache.addManualBinding('Tomorrow', 'codex', 'today')
    const links = vi.spyOn(cache, 'listSessionLinks')
    const snapshot = await board.getBoard(WINDOW_START, WINDOW_END + DAY_MS)
    expect(snapshot.rows.find(row => row.taskKey === 'Tomorrow')?.sessionId).toBe('today')
    expect(links).toHaveBeenCalledExactlyOnceWith()
  })

  function seedSessionAtRank500(db: DatabaseSync, table: string, sessionId: string) {
    const codex = table === 'threads'
    const updated = BASE_NOW - 60_000
    if (codex) {
      const rollout = join(tempDir, 'target.jsonl')
      writeFileSync(rollout, [
        { type: 'user_message', message: 'Ask' }, { type: 'agent_message', message: 'Done' }
      ].map((payload, i) => JSON.stringify({
        type: 'event_msg', timestamp: new Date(updated - 1000 + i * 1000).toISOString(), payload
      })).join('\n') + '\n')
      db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, title, created_at_ms, updated_at_ms, rollout_path)')
      db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?)').run(sessionId, 'Target', updated - 1000, updated, rollout)
    } else {
      const prefix = table === 'session_v2' ? 'session_' : ''
      db.exec(`
        CREATE TABLE ${table} (id TEXT PRIMARY KEY, title, time_created, time_updated, directory, time_archived, parent_id);
        CREATE TABLE ${prefix}message (id, session_id, type, time_created, time_updated, seq, data);
        CREATE TABLE ${prefix}part (id, session_id, message_id, time_created, ordinal, data);
      `)
      db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?, NULL, NULL, NULL)`).run(sessionId, 'Target', updated - 1000, updated)
      for (const [i, role] of ['user', 'assistant'].entries()) {
        const ts = updated - 1000 + i * 1000
        db.prepare(`INSERT INTO ${prefix}message VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(role, sessionId, role, ts, ts, i, JSON.stringify({ role, finish: 'stop' }))
        db.prepare(`INSERT INTO ${prefix}part VALUES (?, ?, ?, ?, 0, ?)`)
          .run(role, sessionId, role, ts, JSON.stringify({ type: 'text', text: i ? 'Done' : 'Ask' }))
      }
    }
    const times = codex ? 'created_at_ms, updated_at_ms' : 'time_created, time_updated'
    const insert = db.prepare(`INSERT INTO ${table} (id, title, ${times}) VALUES (?, 'Other', ?, ?)`)
    db.exec('BEGIN')
    for (let i = 1; i <= 499; i++) insert.run('other-' + i, updated + i, updated + i)
    db.exec('COMMIT')
    return () => insert.run('newest', BASE_NOW, BASE_NOW)
  }

  it.each(['threads', 'session', 'session_v2'])('keeps a manual binding when its %s row drops to rank 501', async table => {
    const codex = table === 'threads'
    const adapter = codex ? createCodexAdapter(tempDir) : createOpenCodeAdapter(tempDir)
    const { tool } = adapter
    const sessionId = codex ? '00000000-0000-4000-8000-000000000001' : 'ses_' + 'aB'.repeat(13)
    const target = { tool, sessionId }
    const db = new DatabaseSync(join(tempDir, codex ? 'state_5.sqlite' : 'opencode.db'))
    try {
      const addNewerSession = seedSessionAtRank500(db, table, sessionId)
      const { board, setWatchedSessions } = createTestBoard([], { [tool]: adapter })
      const checkBinding = async () => {
        const snapshot = await board.refreshSessions(WINDOW_START, WINDOW_END)
        expect(snapshot.rows).toMatchObject([{ ...target, bindingSource: 'manual', status: 'answered' }])
        expect(setWatchedSessions).toHaveBeenLastCalledWith([expect.objectContaining(target)])
        const detail = await board.getSessionDetail(tool, sessionId)
        expect(detail.state?.turns).toMatchObject([{ userText: 'Ask', assistantText: 'Done' }])
      }

      expect(await board.searchSessions(sessionId, tool)).toMatchObject([target])
      await board.bindSession({ taskKey: 'Today', ...target })
      await checkBinding()
      addNewerSession()
      await checkBinding()

      expect(await board.listTaskRows('Today')).toMatchObject([{ ...target, bindingSource: 'manual', status: 'answered' }])
      expect(await board.searchSessions(sessionId, tool)).toMatchObject([target])
      expect(await board.searchSessions(`  ${sessionId}  `)).toMatchObject([target])
      expect(await board.searchSessions('', tool)).toHaveLength(500)
      expect(await board.searchSessions('Target', tool)).toEqual([])
      board.invalidateSessionIndex()
      expect(await board.getSessionRuntimeState(tool, sessionId)).toMatchObject({ ...target, status: 'answered' })
    } finally {
      db.close()
    }
  })

  it.each(['wrong tool', 'wrong id', 'duplicate', 'unreadable'])('isolates an invalid exact lookup (%s)', async kind => {
    const { board, codex } = createTestBoard([])
    const fuzzy = { ...todaySession, sessionId: 'other' }
    vi.spyOn(codex, 'listSessions').mockImplementation(async opts => {
      if (!opts?.sessionId) return { items: [fuzzy] }
      if (kind === 'unreadable') throw new Error('unreadable')
      if (kind === 'wrong tool') return { items: [{ ...todaySession, tool: 'opencode' }] }
      if (kind === 'wrong id') return { items: [fuzzy] }
      return { items: [todaySession, todaySession] }
    })
    cache.addManualBinding('Today', 'codex', 'today')
    expect(await board.searchSessions('today', 'codex')).toEqual([fuzzy])
    expect((await board.getBoard(WINDOW_START, WINDOW_END)).rows).toMatchObject([{ bindingSource: 'unavailable' }])
    expect(await board.getSessionRuntimeState('codex', 'today')).toBeNull()
  })

  it('picks up an automation binding even if all visible tasks were already matched', async () => {
    const sessions = [todaySession]
    const { board, codex } = createTestBoard(sessions)
    const before = await board.getBoard(WINDOW_START, WINDOW_END)
    expect(before.rows.map(row => row.sessionId)).toEqual(['today'])
    await board.searchSessions('other')
    const list = vi.spyOn(codex, 'listSessions')
    cache.addManualBinding('Today', 'codex', 'auto-start')
    sessions.push({ ...todaySession, sessionId: 'auto-start', title: 'Other' })
    board.invalidateSessionIndex()
    board.invalidateSessionIndex()
    const after = await board.getBoard(WINDOW_START, WINDOW_END)
    expect(after.rows.map(row => row.sessionId)).toContain('auto-start')
    expect(list).toHaveBeenCalledTimes(1)
  })

  it('uses the saved executable and interaction mode without an extra settings IPC request', async () => {
    const launcher = vi.fn(async () => ({ ok: true, copiedTitle: false, message: '' }))
    const board = new BoardOrchestrator({ cache, settingsStore, adapters: createAdapterMap({}), launcher })
    const customCommand = '/tmp/Local Tools/codex'
    await board.saveSettings({
      agentCommands: { codex: customCommand },
      agentModes: { ...settingsStore.getSettings().agentModes!, codex: 'cli' }
    })
    const req = { tool: 'codex' as const, sessionId: '123', sessionTitle: 'Test', cwd: '/tmp' }
    await board.openNativeApp(req)
    expect(launcher).toHaveBeenCalledWith({ ...req, mode: 'terminal' }, { customCommand })
    await board.openNativeApp({ ...req, mode: 'iterm' })
    expect(launcher).toHaveBeenLastCalledWith({ ...req, mode: 'iterm' }, { customCommand })
    await board.openNativeApp({ ...req, mode: 'desktop' })
    expect(launcher).toHaveBeenLastCalledWith({ ...req, mode: 'desktop' }, { customCommand })
  })

  it('does not let an older refresh replace the watch list after navigation', async () => {
    const { board, codex, setWatchedSessions, seedFromRows } = createTestBoard([todaySession])
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    vi.spyOn(codex, 'loadSessionState').mockImplementationOnce(async () => {
      await pending
      return null
    })
    const refresh = board.refreshSessions(WINDOW_START, WINDOW_END)
    await vi.waitFor(() => expect(codex.loadSessionState).toHaveBeenCalled())
    await board.getBoard(WINDOW_END, WINDOW_END + DAY_MS)
    finish()
    expect((await refresh).rows[0].sessionId).toBe('today')
    expect(setWatchedSessions).toHaveBeenCalledExactlyOnceWith([])
    expect(seedFromRows).toHaveBeenCalledTimes(1)
  })

  it('ignores stale discovery pushes if the user has already navigated away', async () => {
    const sessions: SessionIndexItem[] = []
    const { board, codex, setWatchedSessions } = createTestBoard(sessions)
    await board.getBoard(WINDOW_START, WINDOW_END)
    sessions.push(todaySession)
    let finish!: () => void
    const pending = new Promise<void>((resolve) => { finish = resolve })
    vi.spyOn(codex, 'loadSessionState').mockImplementationOnce(async () => {
      await pending
      return null
    })
    const discovery = board.syncUnlinkedTasks()
    await vi.waitFor(() => expect(codex.loadSessionState).toHaveBeenCalled())
    await board.getBoard(WINDOW_END, WINDOW_END + DAY_MS)
    finish()
    expect(await discovery).toBeNull()
    expect(setWatchedSessions).toHaveBeenLastCalledWith([])
  })

  it('does not scan or match AGY sessions after upgrading with Antigravity disabled', async () => {
    cache.setSetting('settings_enabled_agents', JSON.stringify({ antigravity: false }))
    cache.setSetting('settings_agent_commands', JSON.stringify({ antigravity: '/mock/bin/agy' }))
    cache.close()
    cache = new AppCacheDb(join(tempDir, 'app-cache.sqlite'))
    settingsStore = new SettingsStore(cache, createMockSafeStorage())

    const agy = createFakeAdapter('agy', [{ ...todaySession, tool: 'agy' }], {})
    const scan = vi.spyOn(agy, 'listSessions')
    const { board } = createTestBoard([], { agy })
    const snapshot = await board.refreshSessions(WINDOW_START, WINDOW_END)
    expect(snapshot.rows[0]).toMatchObject({ taskKey: 'Today', status: 'unlinked' })
    expect(scan).not.toHaveBeenCalled()

    const { enabledAgents, agentCommands } = await board.getSettings()
    expect(enabledAgents).toMatchObject({ antigravity: false, agy: false })
    expect(agentCommands?.agy).toBe('/mock/bin/agy')
    await board.saveSettings({ enabledAgents: { ...enabledAgents!, agy: true } })
    const enabled = await board.refreshSessions(WINDOW_START, WINDOW_END)
    expect(enabled.rows[0]).toMatchObject({ tool: 'agy', sessionId: 'today', bindingSource: 'auto' })
  })

  it('keeps historical search results out of auto matching and respects disabled agents even for manual bindings', async () => {
    const old = { ...todaySession, updatedAt: BASE_NOW - 45 * DAY_MS, createdAt: BASE_NOW - 45 * DAY_MS }
    const { board, codex, setWatchedSessions } = createTestBoard([old])
    expect(await board.searchSessions('today')).toEqual([old])
    const initial = await board.getBoard(WINDOW_START, WINDOW_END)
    expect(initial.rows[0].status).toBe('unlinked')
    await board.bindSession({ taskKey: 'Today', tool: 'codex', sessionId: 'today' })
    expect(setWatchedSessions).toHaveBeenLastCalledWith([old])
    const list = vi.spyOn(codex, 'listSessions')
    const load = vi.spyOn(codex, 'loadSessionState')
    const enabledAgents = settingsStore.getSettings().enabledAgents!
    expect(board.getLatestActiveRows()[0].tool).toBe('codex')
    await board.saveSettings({ enabledAgents: { ...enabledAgents, codex: false } })
    expect(board.getLatestActiveRows().some(row => row.tool === 'codex')).toBe(false)
    const disabled = (await board.getBoard(WINDOW_START, WINDOW_END)).rows[0]
    expect(disabled).toMatchObject({ status: 'unlinked', bindingSource: 'unavailable' })
    expect(setWatchedSessions).toHaveBeenLastCalledWith([])
    expect(await board.searchSessions('today', 'codex')).toEqual([])
    expect(await board.getSessionRuntimeState('codex', 'today')).toBeNull()
    expect(list).not.toHaveBeenCalled()
    expect(load).not.toHaveBeenCalled()
    await board.saveSettings({ enabledAgents })
    expect((await board.getBoard(WINDOW_START, WINDOW_END)).rows[0].bindingSource).toBe('manual')
  })

  it('discards late session data when the agent is disabled during a board or detail read', async () => {
    const { board, codex } = createTestBoard([todaySession])
    await board.getBoard(WINDOW_START, WINDOW_END)
    const load = vi.spyOn(codex, 'loadSessionState').mockImplementation(async () => {
      await board.saveSettings({ enabledAgents: { ...settingsStore.getAgentSettings().enabledAgents, codex: false } })
      return {
        ...todaySession, status: 'answered', startedAt: BASE_NOW,
        endedAt: BASE_NOW, lastMessageTs: BASE_NOW, turns: []
      }
    })
    const snapshot = await board.queryBoard(WINDOW_START, WINDOW_END)
    expect(load).toHaveBeenCalledOnce()
    expect(snapshot.rows.some(row => row.tool === 'codex')).toBe(false)
    await board.saveSettings({ enabledAgents: { ...settingsStore.getAgentSettings().enabledAgents, codex: true } })
    expect((await board.getSessionDetail('codex', 'today')).state).toBeNull()
  })

  it('refreshSessions matches cached calendar tasks, applies cached statusHint, and updates watcher', async () => {
    const taskAlpha: CalendarTask = {
      taskKey: 'task-1',
      projectName: 'Alpha',
      taskTitle: 'Build Gantt',
      plannedBlocks: [
        {
          eventId: 'evt-1',
          calendarName: 'Work',
          startAt: Date.parse('2026-12-17T09:00:00.000Z'),
          endAt: Date.parse('2026-12-17T11:00:00.000Z')
        }
      ],
      updatedAt: BASE_NOW
    }

    const taskUnlinked: CalendarTask = {
      taskKey: 'task-2',
      projectName: 'Beta',
      taskTitle: 'Write Docs',
      plannedBlocks: [
        {
          eventId: 'evt-2',
          calendarName: 'Work',
          startAt: Date.parse('2026-12-17T14:00:00.000Z'),
          endAt: Date.parse('2026-12-17T15:00:00.000Z')
        }
      ],
      updatedAt: BASE_NOW
    }

    const codexSession: SessionIndexItem = {
      tool: 'codex',
      sessionId: 'codex-1',
      title: 'Build Gantt',
      cwd: '/tmp/alpha',
      createdAt: Date.parse('2026-12-17T09:05:00.000Z'),
      updatedAt: Date.parse('2026-12-17T10:30:00.000Z')
    }

    const codexState: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 'codex-1',
      title: 'Build Gantt',
      status: 'answered',
      startedAt: Date.parse('2026-12-17T09:05:00.000Z'),
      endedAt: Date.parse('2026-12-17T10:30:00.000Z'),
      lastMessageTs: Date.parse('2026-12-17T10:30:00.000Z'),
      turns: [
        {
          turnIndex: 0,
          userSentAt: Date.parse('2026-12-17T09:05:00.000Z'),
          assistantReplyAt: Date.parse('2026-12-17T09:10:00.000Z'),
          blueEndAt: Date.parse('2026-12-17T10:30:00.000Z'),
          userPreview: 'Implement gantt',
          assistantPreview: 'Done, should I also add zoom?',
          userText: 'Implement gantt',
          assistantText: 'Done, should I also add zoom?',
          isQuestioningBack: false
        }
      ],
      cwd: '/tmp/alpha'
    }

    // Seed a cached summary with matching lastMessageTs and statusHint override
    const cachedSummary: CachedSummary = {
      tool: 'codex',
      sessionId: 'codex-1',
      lastMessageTs: codexState.lastMessageTs,
      goal: 'Build Gantt chart',
      progress: 'Implemented timeline layout',
      pendingOrQuestion: 'Confirm whether to add zoom controls',
      statusHint: 'questioning',
      generatedAt: BASE_NOW - 1000
    }
    cache.saveCachedSummary(cachedSummary)

    const setWatchedSessions = vi.fn()
    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        codex: createFakeAdapter('codex', [codexSession], { 'codex-1': codexState }),
        opencode: createFakeAdapter('opencode', [], {}, { warning: 'missing' })
      }),
      watcher: { setWatchedSessions },
      now: () => BASE_NOW
    })

    cache.upsertCalendarTasks([taskAlpha, taskUnlinked])
    const snapshot = await orchestrator.refreshSessions(WINDOW_START, WINDOW_END)

    expect(snapshot.lastSyncedAt).toBe(BASE_NOW)
    expect(snapshot.warnings).toEqual([{ tool: 'opencode', reason: 'missing' }])
    expect(snapshot.rows).toHaveLength(2)

    const alphaRow = snapshot.rows.find((r) => r.taskKey === taskAlpha.taskKey)
    expect(alphaRow).toBeDefined()
    expect(alphaRow?.tool).toBe('codex')
    expect(alphaRow?.sessionId).toBe('codex-1')
    expect(alphaRow?.bindingSource).toBe('auto')
    expect(alphaRow?.status).toBe('questioning') // statusHint applied
    expect(alphaRow?.summary).toEqual(cachedSummary)
    expect(alphaRow?.turns).toHaveLength(1)

    const betaRow = snapshot.rows.find((r) => r.taskKey === taskUnlinked.taskKey)
    expect(betaRow).toBeDefined()
    expect(betaRow?.tool).toBeNull()
    expect(betaRow?.bindingSource).toBe('none')
    expect(betaRow?.status).toBe('unlinked')

    expect(setWatchedSessions).toHaveBeenCalledTimes(1)
    expect(setWatchedSessions).toHaveBeenCalledWith([codexSession])

    // Persisted in SQLite
    expect(cache.listAllTasks()).toHaveLength(2)
  })

  it('getBoard supports historical windows and includes tasks whose matched session turns overlap the window', async () => {
    const oldTask: CalendarTask = {
      taskKey: 'task-old',
      projectName: 'Legacy',
      taskTitle: 'Migration',
      plannedBlocks: [
        {
          eventId: 'evt-old',
          calendarName: 'Work',
          startAt: BASE_NOW - 10 * DAY_MS,
          endAt: BASE_NOW - 10 * DAY_MS + 3_600_000
        }
      ],
      updatedAt: BASE_NOW - 10 * DAY_MS
    }

    const carryoverTask: CalendarTask = {
      taskKey: 'task-carryover',
      projectName: 'Alpha',
      taskTitle: 'Carryover',
      plannedBlocks: [
        {
          eventId: 'evt-prev-day',
          calendarName: 'Work',
          startAt: WINDOW_START - DAY_MS + 3_600_000,
          endAt: WINDOW_START - DAY_MS + 7_200_000
        }
      ],
      updatedAt: WINDOW_START - DAY_MS
    }

    cache.upsertCalendarTasks([oldTask, carryoverTask])

    const carryoverSession: SessionIndexItem = {
      tool: 'opencode',
      sessionId: 'oc-1',
      title: 'Carryover',
      createdAt: WINDOW_START - DAY_MS,
      updatedAt: WINDOW_START + 4 * 3_600_000
    }
    const carryoverState: SessionRuntimeState = {
      tool: 'opencode',
      sessionId: 'oc-1',
      title: 'Carryover',
      status: 'answered',
      startedAt: WINDOW_START + 2 * 3_600_000,
      endedAt: WINDOW_START + 4 * 3_600_000,
      lastMessageTs: WINDOW_START + 4 * 3_600_000,
      turns: [
        {
          turnIndex: 0,
          userSentAt: WINDOW_START + 2 * 3_600_000,
          assistantReplyAt: WINDOW_START + 2 * 3_600_000 + 60_000,
          blueEndAt: WINDOW_START + 4 * 3_600_000,
          userPreview: 'Continue work',
          assistantPreview: 'Completed',
          userText: 'Continue work',
          assistantText: 'Completed',
          isQuestioningBack: false
        }
      ]
    }

    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        opencode: createFakeAdapter('opencode', [carryoverSession], { 'oc-1': carryoverState })
      }),
      now: () => BASE_NOW
    })

    // Query historical window 10 days ago
    const histSnapshot = await orchestrator.getBoard(
      BASE_NOW - 11 * DAY_MS,
      BASE_NOW - 9 * DAY_MS
    )
    expect(histSnapshot.rows.map((r) => r.taskKey)).toEqual([oldTask.taskKey])

    // Query today window -> carryoverTask included because its session turns overlap today
    const todaySnapshot = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(todaySnapshot.rows.map((r) => r.taskKey)).toEqual([carryoverTask.taskKey])
  })

  it('bindSession, replaceBinding, and unbindSession update rows and prevent auto-match resurrection', async () => {
    const task: CalendarTask = {
      taskKey: 'task-api',
      projectName: 'Alpha',
      taskTitle: 'API Refactor',
      plannedBlocks: [
        {
          eventId: 'evt-api',
          calendarName: 'Work',
          startAt: WINDOW_START + 3_600_000,
          endAt: WINDOW_START + 7_200_000
        }
      ],
      updatedAt: BASE_NOW
    }
    cache.upsertCalendarTasks([task])

    const autoSession: SessionIndexItem = {
      tool: 'codex',
      sessionId: 'codex-auto',
      title: 'API Refactor',
      createdAt: WINDOW_START + 3_600_000,
      updatedAt: WINDOW_START + 5_000_000
    }
    const manualSession: SessionIndexItem = {
      tool: 'antigravity',
      sessionId: 'ag-manual',
      title: 'Unrelated Title',
      createdAt: WINDOW_START + 3_600_000,
      updatedAt: WINDOW_START + 6_000_000
    }
    const replacementSession: SessionIndexItem = {
      tool: 'opencode',
      sessionId: 'oc-new',
      title: 'Another Session',
      createdAt: BASE_NOW - 45 * DAY_MS, // older than 30 days, found via searchSessions
      updatedAt: BASE_NOW - 45 * DAY_MS + 10_000
    }

    const mkState = (s: SessionIndexItem): SessionRuntimeState => ({
      tool: s.tool,
      sessionId: s.sessionId,
      title: s.title,
      status: 'answered',
      startedAt: s.createdAt,
      endedAt: s.updatedAt,
      lastMessageTs: s.updatedAt,
      turns: []
    })

    const setWatchedSessions = vi.fn()
    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        codex: createFakeAdapter('codex', [autoSession], { 'codex-auto': mkState(autoSession) }),
        opencode: createFakeAdapter('opencode', [replacementSession], {
          'oc-new': mkState(replacementSession)
        }),
        antigravity: createFakeAdapter('antigravity', [manualSession], {
          'ag-manual': mkState(manualSession)
        })
      }),
      watcher: { setWatchedSessions },
      now: () => BASE_NOW
    })

    // Initial board auto-matches codex-auto
    const snap1 = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(snap1.rows).toHaveLength(1)
    expect(snap1.rows[0].sessionId).toBe('codex-auto')
    expect(snap1.rows[0].bindingSource).toBe('auto')

    // Bind a second session manually (1:N)
    await orchestrator.bindSession({
      taskKey: task.taskKey,
      tool: 'antigravity',
      sessionId: 'ag-manual'
    })
    const snap2 = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(snap2.rows).toHaveLength(2)
    expect(snap2.rows.map((r) => r.sessionId)).toEqual(['ag-manual', 'codex-auto'])

    // Search finds the 45-day-old session
    const found = await orchestrator.searchSessions('another', 'opencode')
    expect(found).toHaveLength(1)
    expect(found[0].sessionId).toBe('oc-new')

    // Replace codex-auto with oc-new
    await orchestrator.replaceBinding({
      taskKey: task.taskKey,
      oldTool: 'codex',
      oldSessionId: 'codex-auto',
      newTool: 'opencode',
      newSessionId: 'oc-new'
    })
    const snap3 = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(snap3.rows.map((r) => r.sessionId)).toEqual(['ag-manual', 'oc-new'])

    // Unbind both -> should become single unlinked row, codex-auto stays tombstoned
    await orchestrator.unbindSession({
      taskKey: task.taskKey,
      tool: 'antigravity',
      sessionId: 'ag-manual'
    })
    await orchestrator.unbindSession({
      taskKey: task.taskKey,
      tool: 'opencode',
      sessionId: 'oc-new'
    })
    const snap4 = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(snap4.rows).toHaveLength(1)
    expect(snap4.rows[0].status).toBe('unlinked')
    expect(snap4.rows[0].sessionId).toBeNull()
  })

  it('generateSummary and generateReview delegate to LLM functions with loaded session states', async () => {
    const todayStart = new Date(2026, 11, 17).getTime()
    const localNoon = new Date(2026, 11, 17, 12).getTime()
    const task: CalendarTask = {
      taskKey: 'task-summary',
      projectName: 'Alpha',
      taskTitle: 'Summary Test',
      plannedBlocks: [
        {
          eventId: 'evt-s1',
          calendarName: 'Work',
          startAt: todayStart + 3_600_000,
          endAt: todayStart + 7_200_000
        }
      ],
      updatedAt: localNoon
    }
    cache.upsertCalendarTasks([task])

    const session: SessionIndexItem = {
      tool: 'codex',
      sessionId: 'c-sum',
      title: 'Summary Test',
      createdAt: todayStart + 3_600_000,
      updatedAt: todayStart + 5_000_000
    }
    const state: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 'c-sum',
      title: 'Summary Test',
      status: 'answered',
      startedAt: todayStart + 3_600_000,
      endedAt: todayStart + 5_000_000,
      lastMessageTs: todayStart + 5_000_000,
      turns: [
        {
          turnIndex: 0,
          userSentAt: todayStart + 3_600_000,
          assistantReplyAt: todayStart + 3_700_000,
          blueEndAt: todayStart + 5_000_000,
          userPreview: 'Do thing',
          assistantPreview: 'Did thing',
          userText: 'Do thing',
          assistantText: 'Did thing',
          isQuestioningBack: false
        }
      ]
    }

    const fakeSummary: CachedSummary = {
      tool: 'codex',
      sessionId: 'c-sum',
      lastMessageTs: state.lastMessageTs,
      goal: 'Test summary',
      progress: 'Done',
      pendingOrQuestion: 'None',
      statusHint: 'answered',
      generatedAt: localNoon
    }

    const generateSummaryFn = vi.fn(async () => {
      cache.saveCachedSummary(fakeSummary)
      return fakeSummary
    })
    const generateReviewFn = vi.fn(
      async (input: Parameters<typeof generateReviewReport>[0]): Promise<ReviewReport> => ({
        range: input.range,
        startAt: todayStart,
        endAt: input.now,
        markdown: '# Today Review',
        items: input.rows.map((r) => ({
          sessionId: r.state.sessionId,
          taskKey: r.taskKey,
          projectName: r.projectName,
          taskTitle: r.taskTitle,
          tool: r.state.tool,
          activeMs: 100_000,
          source: 'cached_summary'
        }))
      })
    )

    const codex = createFakeAdapter('codex', [session], { 'c-sum': state })
    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({ codex }),
      generateSummaryFn,
      generateReviewFn,
      now: () => localNoon
    })

    const summary = await orchestrator.generateSummary({
      tool: 'codex',
      sessionId: 'c-sum',
      force: true
    })
    expect(summary).toEqual(fakeSummary)
    expect(generateSummaryFn).toHaveBeenCalledTimes(1)

    const review = await orchestrator.generateReview({ range: 'today', now: localNoon })
    expect(review.markdown).toBe('# Today Review')
    expect(review.items).toHaveLength(1)
    expect(review.items[0].taskKey).toBe(task.taskKey)
    expect(generateReviewFn).toHaveBeenCalledTimes(1)

    const enabledAgents = settingsStore.getAgentSettings().enabledAgents
    vi.spyOn(codex, 'loadSessionState').mockImplementation(async () => {
      await orchestrator.saveSettings({ enabledAgents: { ...enabledAgents, codex: false } })
      return state
    })
    await expect(orchestrator.generateSummary({ tool: 'codex', sessionId: 'c-sum' })).rejects.toThrow()
    expect(generateSummaryFn).toHaveBeenCalledOnce()
    await orchestrator.saveSettings({ enabledAgents })
    expect((await orchestrator.generateReview({ range: 'today', now: localNoon })).items).toEqual([])
  })

  it('reads cached tasks offline and isolates adapter failures', async () => {
    const persistedTask: CalendarTask = {
      taskKey: 'task-cached',
      projectName: 'Alpha',
      taskTitle: 'Cached Task',
      plannedBlocks: [
        {
          eventId: 'evt-cached',
          calendarName: 'Work',
          startAt: WINDOW_START + 3_600_000,
          endAt: WINDOW_START + 7_200_000
        }
      ],
      updatedAt: BASE_NOW - 3_600_000
    }
    cache.upsertCalendarTasks([persistedTask])

    const codexSession: SessionIndexItem = {
      tool: 'codex',
      sessionId: 'c-1',
      title: 'Cached Task',
      createdAt: WINDOW_START + 3_600_000,
      updatedAt: WINDOW_START + 4_000_000
    }
    const codexState: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 'c-1',
      title: 'Cached Task',
      status: 'answering',
      startedAt: WINDOW_START + 3_600_000,
      endedAt: null,
      lastMessageTs: WINDOW_START + 4_000_000,
      turns: []
    }

    const antigravity = createFakeAdapter('antigravity', [], {})
    const scan = vi.spyOn(antigravity, 'listSessions').mockRejectedValue(
      new Error('/mock/private/path\n  at simulatedStackFrame')
    )
    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        codex: createFakeAdapter('codex', [codexSession], { 'c-1': codexState }),
        antigravity,
        opencode: createFakeAdapter('opencode', [], {}, { warning: 'missing' })
      }),
      now: () => BASE_NOW
    })

    const snapshot = await orchestrator.refreshSessions(WINDOW_START, WINDOW_END)

    expect(snapshot.rows).toHaveLength(1)
    expect(snapshot.rows[0].taskKey).toBe(persistedTask.taskKey)
    expect(snapshot.rows[0].sessionId).toBe('c-1')
    expect(snapshot.rows[0].status).toBe('answering')
    expect(snapshot.warnings).toEqual([
      { tool: 'antigravity', reason: 'unreadable' },
      { tool: 'opencode', reason: 'missing' }
    ])
    const cached = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(cached.warnings).toEqual(snapshot.warnings)
    expect(scan).toHaveBeenCalledOnce()
  })

  it('enrichRuntimeState applies cached statusHint when lastMessageTs matches and ignores stale hints', () => {
    const baseState: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 'c-enrich',
      title: 'Enrich Test',
      status: 'answered',
      startedAt: WINDOW_START + 1000,
      endedAt: WINDOW_START + 5000,
      lastMessageTs: WINDOW_START + 5000,
      turns: []
    }

    cache.saveCachedSummary({
      tool: 'codex',
      sessionId: 'c-enrich',
      lastMessageTs: baseState.lastMessageTs,
      goal: 'Goal',
      progress: 'Progress',
      pendingOrQuestion: 'Need confirmation',
      statusHint: 'questioning',
      generatedAt: BASE_NOW
    })

    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({}),
      now: () => BASE_NOW
    })

    const enriched = orchestrator.enrichRuntimeState(baseState)
    expect(enriched.status).toBe('questioning')

    // When a newer message arrives, stale statusHint is no longer applied
    const newerState: SessionRuntimeState = {
      ...baseState,
      status: 'answering',
      lastMessageTs: baseState.lastMessageTs + 10_000
    }
    const afterNewMsg = orchestrator.enrichRuntimeState(newerState)
    expect(afterNewMsg.status).toBe('answering')
  })

  it('hydrates persisted manual bindings to >30-day-old sessions after app restart', async () => {
    const task: CalendarTask = {
      taskKey: 'task-long-running',
      projectName: 'Alpha',
      taskTitle: 'Long Running',
      plannedBlocks: [
        {
          eventId: 'evt-lr',
          calendarName: 'Work',
          startAt: WINDOW_START + 3_600_000,
          endAt: WINDOW_START + 7_200_000
        }
      ],
      updatedAt: BASE_NOW
    }
    cache.upsertCalendarTasks([task])
    // Persist manual binding directly in SQLite (simulating previous app session)
    cache.addManualBinding(task.taskKey, 'opencode', 'oc-old-45d')

    const oldSession: SessionIndexItem = {
      tool: 'opencode',
      sessionId: 'oc-old-45d',
      title: 'Old OpenCode Session',
      createdAt: BASE_NOW - 45 * DAY_MS,
      updatedAt: BASE_NOW - 45 * DAY_MS + 60_000
    }
    const oldState: SessionRuntimeState = {
      tool: 'opencode',
      sessionId: 'oc-old-45d',
      title: 'Old OpenCode Session',
      status: 'answered',
      startedAt: oldSession.createdAt,
      endedAt: oldSession.updatedAt,
      lastMessageTs: oldSession.updatedAt,
      turns: []
    }

    // Fresh orchestrator instance (empty in-memory extraSessionsByKey)
    const restartedOrchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        opencode: createFakeAdapter('opencode', [oldSession], { 'oc-old-45d': oldState })
      }),
      now: () => BASE_NOW
    })

    const snapshot = await restartedOrchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(snapshot.rows).toHaveLength(1)
    expect(snapshot.rows[0].tool).toBe('opencode')
    expect(snapshot.rows[0].sessionId).toBe('oc-old-45d')
    expect(snapshot.rows[0].bindingSource).toBe('manual')
    expect(snapshot.rows[0].status).toBe('answered')
  })

  it('syncUnlinkedTasks auto-discovers newly started matching sessions for unlinked tasks after a calendar pull removes a future event', async () => {
    const pastTask: CalendarTask = {
      taskKey: 'task-yesterday',
      projectName: 'Alpha',
      taskTitle: 'Yesterday Task',
      plannedBlocks: [
        {
          eventId: 'evt-yesterday',
          calendarName: 'Work',
          startAt: WINDOW_START - DAY_MS + 3_600_000,
          endAt: WINDOW_START - DAY_MS + 7_200_000
        }
      ],
      updatedAt: WINDOW_START - DAY_MS
    }
    cache.upsertCalendarTasks([pastTask])

    const futureEvent = mapRawEventToCalendarItem({
      eventId: 'evt-future-1', title: 'New Feature', projectName: 'Alpha',
      calendarName: 'Work', calendarType: 'local',
      startAt: WINDOW_START + 3_600_000,
      endAt: WINDOW_START + 7_200_000
    })
    const staleEvent = mapRawEventToCalendarItem({
      eventId: 'evt-removed', title: 'Removed Event', projectName: 'Beta',
      calendarName: 'Work', calendarType: 'local',
      startAt: WINDOW_START + 10_800_000,
      endAt: WINDOW_START + 14_400_000
    })
    cache.mergeCalendarEventsCache(WINDOW_START, WINDOW_END, [futureEvent, staleEvent])
    const codexSessions: SessionIndexItem[] = []
    const codexStates: Record<string, SessionRuntimeState> = {}
    const setWatchedSessions = vi.fn()

    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        codex: {
          tool: 'codex',
          listSessions: async () => ({ items: [...codexSessions] }),
          loadSessionState: async (item) => codexStates[item.sessionId] ?? null,
          getWatchTarget: () => null
        }
      }),
      watcher: { setWatchedSessions },
      now: () => BASE_NOW
    })

    // 1. Initial refreshSessions: futureTask & staleTask are unlinked; yesterdayTask preserved
    const snap1 = await orchestrator.refreshSessions(WINDOW_START, WINDOW_END)
    expect(snap1.rows).toHaveLength(2)
    expect(snap1.rows.every((r) => r.status === 'unlinked')).toBe(true)

    // 2. Fallback check while no new sessions exist -> returns null without noise
    expect(await orchestrator.syncUnlinkedTasks()).toBeNull()

    // 3. User removes staleTask from Calendar.app and refreshes -> pruned immediately, pastTask preserved
    cache.mergeCalendarEventsCache(WINDOW_START, WINDOW_END, [futureEvent])
    const snap2 = await orchestrator.refreshSessions(WINDOW_START, WINDOW_END)
    const kept = snap1.rows.find(r => r.plannedBlocks[0].eventId === futureEvent.eventId)!
    const removed = snap1.rows.find(r => r.plannedBlocks[0].eventId === staleEvent.eventId)!
    expect(snap2.rows.map((r) => r.taskKey)).toEqual([kept.taskKey])
    expect(cache.getCalendarTask(pastTask.taskKey)).toBeDefined()
    expect(cache.getCalendarTask(removed.taskKey)).toBeUndefined()

    // 4. User starts a matching Codex session -> 10s fallback syncUnlinkedTasks auto-links it
    const newSession: SessionIndexItem = {
      tool: 'codex',
      sessionId: 'codex-new-match',
      title: 'New Feature',
      createdAt: BASE_NOW + 1000,
      updatedAt: BASE_NOW + 5000
    }
    codexSessions.push(newSession)
    codexStates['codex-new-match'] = {
      tool: 'codex',
      sessionId: 'codex-new-match',
      title: 'New Feature',
      status: 'answering',
      startedAt: BASE_NOW + 1000,
      endedAt: null,
      lastMessageTs: BASE_NOW + 5000,
      turns: []
    }

    const discoveredSnap = await orchestrator.syncUnlinkedTasks()
    expect(discoveredSnap).not.toBeNull()
    expect(discoveredSnap!.rows).toHaveLength(1)
    expect(discoveredSnap!.rows[0].sessionId).toBe('codex-new-match')
    expect(discoveredSnap!.rows[0].bindingSource).toBe('auto')
    expect(discoveredSnap!.rows[0].status).toBe('answering')
    expect(setWatchedSessions).toHaveBeenLastCalledWith([newSession])

    // 5. Once all tasks on the board are linked, subsequent fallback checks return null
    expect(await orchestrator.syncUnlinkedTasks()).toBeNull()
  })

  it('getTriageRows preserves recent pending rows across date switches, live updates, and disabled tools', async () => {
    const yesterdayTask: CalendarTask = {
      taskKey: 'task-yesterday',
      projectName: 'Demoso',
      taskTitle: 'Docker 优化',
      plannedBlocks: [
        {
          eventId: 'evt-yesterday',
          calendarName: 'Work',
          startAt: WINDOW_START - DAY_MS + 9 * 3_600_000,
          endAt: WINDOW_START - DAY_MS + 11 * 3_600_000
        }
      ],
      updatedAt: WINDOW_START - DAY_MS + 11 * 3_600_000
    }
    const yesterdaySession: SessionIndexItem = {
      tool: 'codex',
      sessionId: 'codex-yesterday',
      title: 'Docker 优化',
      createdAt: WINDOW_START - DAY_MS + 9 * 3_600_000,
      updatedAt: WINDOW_START - DAY_MS + 10 * 3_600_000
    }
    const yesterdayState: SessionRuntimeState = {
      tool: 'codex',
      sessionId: 'codex-yesterday',
      title: 'Docker 优化',
      status: 'answered',
      startedAt: WINDOW_START - DAY_MS + 9 * 3_600_000,
      endedAt: WINDOW_START - DAY_MS + 10 * 3_600_000,
      lastMessageTs: WINDOW_START - DAY_MS + 10 * 3_600_000,
      turns: [
        {
          turnIndex: 0,
          userSentAt: WINDOW_START - DAY_MS + 9 * 3_600_000,
          assistantReplyAt: WINDOW_START - DAY_MS + 10 * 3_600_000,
          blueEndAt: WINDOW_START - DAY_MS + 10 * 3_600_000,
          userPreview: 'Check docker',
          assistantPreview: 'Done',
          userText: 'Check docker',
          assistantText: 'Done',
          isQuestioningBack: false
        }
      ]
    }
    cache.upsertCalendarTasks([yesterdayTask])

    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        codex: createFakeAdapter('codex', [yesterdaySession], { 'codex-yesterday': yesterdayState })
      }),
      now: () => BASE_NOW
    })

    // 1. Opening an empty today window + seeding rolling 7-day triage cache discovers yesterday's pending item
    const emptyToday = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(emptyToday.rows).toHaveLength(0)
    expect(await orchestrator.ensureRecentTriageRows()).toBe(true)
    expect(orchestrator.getTriageRows().map((r) => r.sessionId)).toEqual(['codex-yesterday'])

    // 2. Switching the Gantt board to another empty date (e.g. tomorrow via Calendar page switch) keeps triage rows intact
    const tomorrowSnap = await orchestrator.getBoard(WINDOW_START + DAY_MS, WINDOW_END + DAY_MS)
    expect(tomorrowSnap.rows).toHaveLength(0)
    expect(orchestrator.getTriageRows().map((r) => r.sessionId)).toEqual(['codex-yesterday'])

    // 3. Live SessionWatcher state change updates the cached triage row immediately
    const liveUpdated = orchestrator.applyLiveSessionState({
      ...yesterdayState,
      status: 'questioning',
      lastMessageTs: BASE_NOW - 1000
    })
    expect(liveUpdated).toBe(true)
    expect(orchestrator.getTriageRows()[0]?.status).toBe('questioning')

    // 4. Disabling codex in settings immediately drops codex rows from triage cache
    await orchestrator.saveSettings({
      enabledAgents: { ...settingsStore.getAgentSettings().enabledAgents, codex: false }
    })
    expect(orchestrator.getTriageRows()).toHaveLength(0)
  })

  it('propagates CLI vs chat sessionMode to board rows and opens CLI-origin sessions in terminal even under chat default', async () => {
    const cliTask: CalendarTask = {
      taskKey: 'task-cli-origin',
      projectName: 'Alpha',
      taskTitle: 'AGY CLI Task',
      plannedBlocks: [
        {
          eventId: 'evt-cli',
          calendarName: 'Work',
          startAt: WINDOW_START + 3_600_000,
          endAt: WINDOW_START + 7_200_000
        }
      ],
      updatedAt: BASE_NOW
    }
    const chatTask: CalendarTask = {
      taskKey: 'task-chat-origin',
      projectName: 'Alpha',
      taskTitle: 'AGY Desktop Task',
      plannedBlocks: [
        {
          eventId: 'evt-chat',
          calendarName: 'Work',
          startAt: WINDOW_START + 3_600_000,
          endAt: WINDOW_START + 7_200_000
        }
      ],
      updatedAt: BASE_NOW
    }
    cache.upsertCalendarTasks([cliTask, chatTask])

    const cliSession: SessionIndexItem = {
      tool: 'codex',
      sessionId: 'codex-cli-1',
      title: 'AGY CLI Task',
      cwd: '/repo/cli',
      sessionMode: 'cli',
      createdAt: WINDOW_START + 3_600_000,
      updatedAt: WINDOW_START + 5_000_000
    }
    const chatSession: SessionIndexItem = {
      tool: 'codex',
      sessionId: 'codex-chat-1',
      title: 'AGY Desktop Task',
      cwd: '/repo/chat',
      sessionMode: 'chat',
      createdAt: WINDOW_START + 3_600_000,
      updatedAt: WINDOW_START + 5_000_000
    }
    const mkState = (s: SessionIndexItem): SessionRuntimeState => ({
      tool: s.tool,
      sessionId: s.sessionId,
      title: s.title,
      cwd: s.cwd,
      status: 'answered',
      startedAt: s.createdAt,
      endedAt: s.updatedAt,
      lastMessageTs: s.updatedAt,
      turns: []
    })

    const launcher = vi.fn(async () => ({ ok: true, copiedTitle: false, message: 'ok' }))
    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        codex: createFakeAdapter('codex', [cliSession, chatSession], {
          'codex-cli-1': mkState(cliSession),
          'codex-chat-1': mkState(chatSession)
        })
      }),
      launcher,
      now: () => BASE_NOW
    })

    const snap = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(snap.rows.find((r) => r.sessionId === 'codex-cli-1')?.sessionMode).toBe('cli')
    expect(snap.rows.find((r) => r.sessionId === 'codex-chat-1')?.sessionMode).toBe('chat')

    // Even with global codex mode='chat', opening a CLI-origin session resolves to 'terminal'
    await orchestrator.openNativeApp({
      tool: 'codex',
      sessionId: 'codex-cli-1',
      sessionTitle: 'AGY CLI Task',
      mode: 'default'
    })
    expect(launcher).toHaveBeenLastCalledWith(
      expect.objectContaining({ tool: 'codex', sessionId: 'codex-cli-1', mode: 'terminal', cwd: '/repo/cli' }),
      expect.anything()
    )

    // Desktop chat session stays 'default' while global mode='chat'
    await orchestrator.openNativeApp({
      tool: 'codex',
      sessionId: 'codex-chat-1',
      sessionTitle: 'AGY Desktop Task',
      mode: 'default'
    })
    expect(launcher).toHaveBeenLastCalledWith(
      expect.objectContaining({ tool: 'codex', sessionId: 'codex-chat-1', mode: 'default', cwd: '/repo/chat' }),
      expect.anything()
    )

    // Switching codex global mode to 'cli' marks both rows 'cli' and opens in terminal
    await orchestrator.saveSettings({ agentModes: { codex: 'cli' } })
    const snapCli = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(snapCli.rows.every((r) => r.sessionMode === 'cli')).toBe(true)
    await orchestrator.openNativeApp({
      tool: 'codex',
      sessionId: 'codex-chat-1',
      sessionTitle: 'AGY Desktop Task',
      mode: 'default'
    })
    expect(launcher).toHaveBeenLastCalledWith(
      expect.objectContaining({ tool: 'codex', sessionId: 'codex-chat-1', mode: 'terminal' }),
      expect.anything()
    )
  })

  it('sets automationSessionMatched=true only when the calendar event automation owns that exact tool and sessionId (#40)', async () => {
    const ev = cache.createLocalCalendarEvent({
      title: 'Issue 40 Replace Binding',
      projectName: 'demo',
      startAt: WINDOW_START + 60_000,
      endAt: WINDOW_START + 3_660_000,
      allDay: false,
      notes: 'original'
    })
    cache.upsertCalendarAutomation(ev.eventId, {
      projectId: null,
      projectName: 'demo',
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: false
    })
    cache.updateCalendarAutomationRuntime(ev.eventId, {
      status: 'created',
      runState: 'ready',
      createdSessionId: 'codex-A'
    })
    const taskKey = cache.getTaskKeyForEvent(ev.eventId)!
    cache.addManualBinding(taskKey, 'codex', 'codex-A')

    const codexA: SessionIndexItem = {
      tool: 'codex',
      sessionId: 'codex-A',
      title: 'Issue 40 Replace Binding',
      cwd: '/repo/demo',
      createdAt: WINDOW_START + 60_000,
      updatedAt: WINDOW_START + 120_000
    }
    const opencodeB: SessionIndexItem = {
      tool: 'opencode',
      sessionId: 'opencode-B',
      title: 'OpenCode Followup',
      cwd: '/repo/demo',
      createdAt: WINDOW_START + 60_000,
      updatedAt: WINDOW_START + 180_000
    }
    const mkState = (s: SessionIndexItem): SessionRuntimeState => ({
      tool: s.tool,
      sessionId: s.sessionId,
      title: s.title,
      cwd: s.cwd,
      status: 'answered',
      startedAt: s.createdAt,
      endedAt: s.updatedAt,
      lastMessageTs: s.updatedAt,
      turns: []
    })
    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        codex: createFakeAdapter('codex', [codexA], { 'codex-A': mkState(codexA) }),
        opencode: createFakeAdapter('opencode', [opencodeB], { 'opencode-B': mkState(opencodeB) })
      }),
      now: () => BASE_NOW
    })

    const snapBefore = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    const rowA = snapBefore.rows.find((r) => r.sessionId === 'codex-A')
    expect(rowA?.automationSessionMatched).toBe(true)

    await orchestrator.replaceBinding({
      taskKey,
      oldTool: 'codex',
      oldSessionId: 'codex-A',
      newTool: 'opencode',
      newSessionId: 'opencode-B'
    })
    const snapAfter = await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    const rowB = snapAfter.rows.find((r) => r.sessionId === 'opencode-B')
    expect(rowB?.automationSessionMatched).toBe(false)
  })

  it('notifies via ReplyNotifier when a board refresh observes an answering session finish and locates fresh sessions via refreshSessionDetail', async () => {
    const task: CalendarTask = {
      taskKey: 'proj-notify::fix-alerts',
      projectName: 'calcode',
      taskTitle: '修复系统通知',
      plannedBlocks: [
        {
          eventId: 'evt-notify-1',
          calendarName: 'Work',
          startAt: WINDOW_START + 3_600_000,
          endAt: WINDOW_START + 7_200_000
        }
      ],
      updatedAt: BASE_NOW
    }
    cache.upsertCalendarTasks([task])
    cache.addManualBinding(task.taskKey, 'agy', 'agy-live-1')

    const liveItem: SessionIndexItem = {
      tool: 'agy',
      sessionId: 'agy-live-1',
      title: '修复系统通知',
      createdAt: WINDOW_START + 3_600_000,
      updatedAt: BASE_NOW
    }
    let currentState: SessionRuntimeState = {
      tool: 'agy',
      sessionId: 'agy-live-1',
      title: '修复系统通知',
      status: 'answering',
      startedAt: WINDOW_START + 3_600_000,
      endedAt: null,
      lastMessageTs: BASE_NOW - 10_000,
      turns: [
        {
          turnIndex: 0,
          userSentAt: WINDOW_START + 3_600_000,
          assistantReplyAt: null,
          blueEndAt: null,
          userPreview: '排查通知问题',
          assistantPreview: '',
          userText: '排查通知问题',
          assistantText: '',
          isQuestioningBack: false
        }
      ]
    }
    const allItems: SessionIndexItem[] = [liveItem]
    const agyAdapter: AgentAdapter = {
      tool: 'agy',
      listSessions: vi.fn(async () => ({ items: [...allItems] })),
      loadSessionState: vi.fn(async (item): Promise<SessionRuntimeState | null> =>
        item.sessionId === 'agy-live-1'
          ? currentState
          : {
              tool: 'agy',
              sessionId: item.sessionId,
              title: item.title,
              status: 'questioning',
              startedAt: BASE_NOW - 5_000,
              endedAt: BASE_NOW,
              lastMessageTs: BASE_NOW,
              turns: []
            }
      ),
      getWatchTarget: () => null
    }

    const sendNotification = vi.fn()
    const notifier = new ReplyNotifier({ isEnabled: () => true, sendNotification })
    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({ agy: agyAdapter }),
      notifier,
      now: () => BASE_NOW
    })

    // Initial board load sees the session answering -> seeds without notifying
    await orchestrator.getBoard(WINDOW_START, WINDOW_END)
    expect(sendNotification).not.toHaveBeenCalled()
    expect(notifier.isTrackingAnswering('agy', 'agy-live-1')).toBe(true)

    // Session transitions to questioning before SessionWatcher's debounce fires; board refresh catches it
    currentState = {
      ...currentState,
      status: 'questioning',
      endedAt: BASE_NOW,
      lastMessageTs: BASE_NOW,
      turns: [
        {
          ...currentState.turns[0],
          assistantReplyAt: BASE_NOW,
          blueEndAt: BASE_NOW,
          assistantPreview: '确认是否需要给开发态签名？',
          assistantText: '确认是否需要给开发态签名？',
          isQuestioningBack: true
        }
      ]
    }
    await orchestrator.refreshActiveWindow()
    expect(sendNotification).toHaveBeenCalledTimes(1)
    expect(sendNotification.mock.calls[0][0].title).toContain('[calcode] 修复系统通知')
    expect(sendNotification.mock.calls[0][0].title).toContain('正在反问')

    // Newly created CLI session added after initial index scan is found by refreshSessionDetail
    allItems.push({
      tool: 'agy',
      sessionId: 'agy-brand-new',
      title: '新会话',
      createdAt: BASE_NOW - 5_000,
      updatedAt: BASE_NOW
    })
    const fresh = await orchestrator.refreshSessionDetail('agy', 'agy-brand-new')
    expect(fresh.state?.sessionId).toBe('agy-brand-new')
    expect(fresh.state?.status).toBe('questioning')
  })

  it('allows Gantt completion when a linked automation has a stale runState=running with no live run and answered session, while still blocking active delivery', async () => {
    const ev = cache.createLocalCalendarEvent({
      title: '开源评估',
      startAt: WINDOW_START + 3_600_000,
      endAt: WINDOW_START + 7_200_000,
      projectName: 'calcode'
    })
    const taskKey = cache.getTaskKeyForEvent(ev.eventId)!
    cache.upsertCalendarAutomation(ev.eventId, {
      projectId: null,
      projectName: 'calcode',
      agentTool: 'agy',
      autoCreateSession: true,
      createWorktree: true
    })
    cache.updateCalendarAutomationRuntime(ev.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'agy-stale-run',
      activeRunId: null,
      exitCode: 0
    })
    cache.addManualBinding(taskKey, 'agy', 'agy-stale-run')

    const item: SessionIndexItem = {
      tool: 'agy',
      sessionId: 'agy-stale-run',
      title: '开源评估',
      createdAt: WINDOW_START + 3_600_000,
      updatedAt: WINDOW_START + 5_000_000
    }
    const answeredState: SessionRuntimeState = {
      tool: 'agy',
      sessionId: 'agy-stale-run',
      title: '开源评估',
      status: 'answered',
      startedAt: WINDOW_START + 3_600_000,
      endedAt: WINDOW_START + 5_000_000,
      lastMessageTs: WINDOW_START + 5_000_000,
      turns: []
    }

    let delivering = true
    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      adapters: createAdapterMap({
        agy: createFakeAdapter('agy', [item], { 'agy-stale-run': answeredState })
      }),
      isSessionBusy: () => false,
      isSubtaskDelivering: () => delivering,
      now: () => BASE_NOW
    })

    // While TaskDeliveryVerifier is actively delivering PR/push, completion remains blocked
    await expect(
      orchestrator.setGanttCompletion({
        taskKey,
        eventId: ev.eventId,
        tool: 'agy',
        sessionId: 'agy-stale-run',
        bindingSource: 'manual',
        lastMessageTs: answeredState.lastMessageTs,
        previous: null
      })
    ).rejects.toThrow('会话仍在运行')

    // Once delivery is idle and no activeRunId / busy process / answering disk state exists, stale runState does not block
    delivering = false
    const res = await orchestrator.setGanttCompletion({
      taskKey,
      eventId: ev.eventId,
      tool: 'agy',
      sessionId: 'agy-stale-run',
      bindingSource: 'manual',
      lastMessageTs: answeredState.lastMessageTs,
      previous: null
    })
    expect(res.message).toBe('已标记完成')
    expect(cache.getCalendarAutomation(ev.eventId)).toMatchObject({
      runState: 'completed',
      closedReason: 'manual_accept'
    })
  })
})
