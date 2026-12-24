import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AppSettings,
  BoardSnapshot,
  CalendarEventAutomation,
  CalendarEventItem,
  ElectronAPI,
  GanttRow,
  SessionRuntimeState,
  SettingsPatch
} from '../src/shared/types'
import {
  ALL_PRIORITY_VALUES,
  ALL_SOURCE_VALUES,
  ALL_TOOL_VALUES,
  DEFAULT_STATUS_VALUES,
  loadTaskViewState,
  saveTaskViewState
} from '../src/renderer/src/utils/task-filters'
import { useAutomationStore } from '../src/renderer/src/stores/automation-store'
import { useBoardStore } from '../src/renderer/src/stores/board-store'
import { useCalendarStore } from '../src/renderer/src/stores/calendar-store'
import { MAX_CHAT_ATTACHMENTS, useChatStore } from '../src/renderer/src/stores/chat-store'
import { useSettingsStore } from '../src/renderer/src/stores/settings-store'
import { mountAppBootstrap } from '../src/renderer/src/stores/useAppBootstrap'

function createMemoryStorage(): Storage {
  const data = new Map<string, string>()
  return {
    get length() {
      return data.size
    },
    clear() {
      data.clear()
    },
    getItem(key: string) {
      return data.get(key) ?? null
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null
    },
    removeItem(key: string) {
      data.delete(key)
    },
    setItem(key: string, value: string) {
      data.set(key, value)
    }
  }
}

function makeSettings(overrides: Partial<AppSettings> = {}): AppSettings {
  return {
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-4.1',
    hasApiKey: false,
    customPrompt: '',
    includedCalendars: [],
    notifyOnReplyComplete: true,
    enabledAgents: {
      codex: true,
      'claude-code': true,
      opencode: true,
      antigravity: true,
      agy: true,
      'deepseek-harness': false
    },
    agentModes: {
      codex: 'chat',
      'claude-code': 'cli',
      opencode: 'cli',
      antigravity: 'chat',
      agy: 'cli',
      'deepseek-harness': 'cli'
    },
    ...overrides
  }
}

describe('Renderer Zustand stores (Task 2.1)', () => {
  let memoryStorage: Storage
  const origLocalStorage = globalThis.localStorage

  beforeEach(() => {
    memoryStorage = createMemoryStorage()
    Object.defineProperty(globalThis, 'localStorage', {
      value: memoryStorage,
      configurable: true,
      writable: true
    })
    useBoardStore.getState().resetForTest()
    useSettingsStore.getState().resetForTest()
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: origLocalStorage,
      configurable: true,
      writable: true
    })
    vi.restoreAllMocks()
  })

  it('saveSettings updates agentModes, increments settingsRevision, and invalidates boardRevision directly', async () => {
    const initial = makeSettings()
    const saveSettingsMock = vi.fn(async (patch: SettingsPatch): Promise<AppSettings> => ({
      ...initial,
      agentModes: {
        ...initial.agentModes!,
        ...(patch.agentModes ?? {})
      }
    }))
    useSettingsStore.setState({ settings: initial })

    const prevSettingsRev = useSettingsStore.getState().settingsRevision
    const prevBoardRev = useBoardStore.getState().boardRevision

    const saved = await useSettingsStore
      .getState()
      .saveSettings({ agentModes: { codex: 'cli' } }, { saveSettings: saveSettingsMock })

    expect(saveSettingsMock).toHaveBeenCalledWith({ agentModes: { codex: 'cli' } })
    expect(saved.agentModes?.codex).toBe('cli')
    expect(useSettingsStore.getState().settings?.agentModes?.codex).toBe('cli')
    expect(useSettingsStore.getState().settingsRevision).toBe(prevSettingsRev + 1)
    expect(useBoardStore.getState().boardRevision).toBe(prevBoardRev + 1)
  })

  it('saveSettings without agentModes increments settingsRevision without bumping boardRevision', async () => {
    const initial = makeSettings()
    const saveSettingsMock = vi.fn(async (patch: SettingsPatch): Promise<AppSettings> => ({
      ...initial,
      notifyOnReplyComplete: patch.notifyOnReplyComplete ?? initial.notifyOnReplyComplete
    }))
    useSettingsStore.setState({ settings: initial })

    const prevSettingsRev = useSettingsStore.getState().settingsRevision
    const prevBoardRev = useBoardStore.getState().boardRevision

    await useSettingsStore
      .getState()
      .saveSettings({ notifyOnReplyComplete: false }, { saveSettings: saveSettingsMock })

    expect(useSettingsStore.getState().settingsRevision).toBe(prevSettingsRev + 1)
    expect(useBoardStore.getState().boardRevision).toBe(prevBoardRev)
  })

  it('useSettingsStore supports loadSettings, bumpSettingsRevision, and open/close modal state', async () => {
    const expected = makeSettings({ notifyOnReplyComplete: false })
    const getSettingsMock = vi.fn(async () => expected)

    const loaded = await useSettingsStore.getState().loadSettings({ getSettings: getSettingsMock })
    expect(loaded).toEqual(expected)
    expect(useSettingsStore.getState().settings).toEqual(expected)
    expect(useSettingsStore.getState().loading).toBe(false)

    useSettingsStore.getState().openSettings('calendar')
    expect(useSettingsStore.getState().isSettingsOpen).toBe(true)
    expect(useSettingsStore.getState().initialSection).toBe('calendar')

    useSettingsStore.getState().closeSettings()
    expect(useSettingsStore.getState().isSettingsOpen).toBe(false)

    const revBefore = useSettingsStore.getState().settingsRevision
    useSettingsStore.getState().bumpSettingsRevision()
    expect(useSettingsStore.getState().settingsRevision).toBe(revBefore + 1)
  })

  it('useBoardStore hydrates from loadTaskViewState and persists filters without clobbering openTaskTabIds/activeTaskTabId', () => {
    saveTaskViewState(
      {
        tools: ['codex', 'agy'],
        statuses: [...DEFAULT_STATUS_VALUES],
        priorities: ['P0', 'P1'],
        sources: ['github', 'manual'],
        sortBy: 'priority',
        openTaskTabIds: ['row-1', 'row-2'],
        activeTaskTabId: 'row-2'
      },
      memoryStorage
    )

    useBoardStore.getState().hydrateFiltersFromStorage(memoryStorage)
    const hydrated = useBoardStore.getState()
    expect(hydrated.toolFilter).toEqual(['codex', 'agy'])
    expect(hydrated.priorityFilter).toEqual(['P0', 'P1'])
    expect(hydrated.sourceFilter).toEqual(['github', 'manual'])
    expect(hydrated.taskSortBy).toBe('priority')

    useBoardStore.getState().setFilters(
      {
        sourceFilter: ['gitlab'],
        taskSortBy: 'recent',
        tagFilter: ['wt-1'],
        taskSearchQuery: 'jira'
      },
      memoryStorage
    )

    const persisted = loadTaskViewState(memoryStorage)
    expect(persisted.sources).toEqual(['gitlab'])
    expect(persisted.sortBy).toBe('recent')
    // Must preserve tab fields owned by chat-store without clobbering them
    expect(persisted.openTaskTabIds).toEqual(['row-1', 'row-2'])
    expect(persisted.activeTaskTabId).toBe('row-2')
    // Ephemeral search/tag filters live in store state
    expect(useBoardStore.getState().tagFilter).toEqual(['wt-1'])
    expect(useBoardStore.getState().taskSearchQuery).toBe('jira')
  })

  it('useBoardStore applySnapshot updates rows, warnings, lastSyncedAt and clears boardError', () => {
    useBoardStore.setState({ boardError: 'failed' })
    const snapshot: BoardSnapshot = {
      rows: [
        {
          rowId: 'row-1',
          taskKey: 'task-1',
          taskTitle: 'Test Task',
          projectName: 'calcode',
          plannedBlocks: [],
          tool: 'agy',
          sessionId: 'sess-1',
          sessionTitle: 'Test Session',
          bindingSource: 'manual',
          status: 'answering',
          startedAt: 1000,
          endedAt: null,
          turns: [],
          lastMessageTs: 2000
        }
      ],
      warnings: [{ tool: 'codex', reason: 'missing' }],
      lastSyncedAt: 1234567890
    }

    useBoardStore.getState().applySnapshot(snapshot)
    const state = useBoardStore.getState()
    expect(state.rows).toHaveLength(1)
    expect(state.warnings).toHaveLength(1)
    expect(state.lastSyncedAt).toBe(1234567890)
    expect(state.boardError).toBeNull()
    expect(state.toolFilter).toEqual(ALL_TOOL_VALUES)
    expect(state.priorityFilter).toEqual(ALL_PRIORITY_VALUES)
    expect(state.sourceFilter).toEqual(ALL_SOURCE_VALUES)
  })
})

function makeRow(rowId: string, overrides: Partial<GanttRow> = {}): GanttRow {
  return {
    rowId,
    taskKey: `task-${rowId}`,
    taskTitle: `Task ${rowId}`,
    projectName: 'calcode',
    plannedBlocks: [],
    tool: 'agy',
    sessionId: `sess-${rowId}`,
    sessionTitle: `Session ${rowId}`,
    bindingSource: 'manual',
    status: 'answering',
    startedAt: 1000,
    endedAt: null,
    turns: [],
    ...overrides
  }
}

describe('Renderer Zustand stores & bootstrap (Task 2.2)', () => {
  let memoryStorage: Storage
  const origLocalStorage = globalThis.localStorage

  beforeEach(() => {
    memoryStorage = createMemoryStorage()
    Object.defineProperty(globalThis, 'localStorage', {
      value: memoryStorage,
      configurable: true,
      writable: true
    })
    useBoardStore.getState().resetForTest()
    useSettingsStore.getState().resetForTest()
    useCalendarStore.getState().resetForTest()
    useAutomationStore.getState().resetForTest()
    useChatStore.getState().resetForTest()
  })

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: origLocalStorage,
      configurable: true,
      writable: true
    })
    vi.restoreAllMocks()
  })

  it('useChatStore deduplicates tabs, caps attachments at MAX_CHAT_ATTACHMENTS (6), and increments draft injection nonce', () => {
    // Seed board filters to verify chat tab persistence does not clobber them
    saveTaskViewState(
      {
        tools: ['codex'],
        statuses: [...DEFAULT_STATUS_VALUES],
        priorities: ['P0'],
        sources: ['github'],
        sortBy: 'priority',
        openTaskTabIds: [],
        activeTaskTabId: 'main'
      },
      memoryStorage
    )

    useChatStore.getState().openTaskTab('row-1', memoryStorage)
    useChatStore.getState().openTaskTab('row-2', memoryStorage)
    useChatStore.getState().openTaskTab('row-1', memoryStorage) // dedup

    expect(useChatStore.getState().openTaskTabIds).toEqual(['row-1', 'row-2'])
    expect(useChatStore.getState().activeTaskTabId).toBe('row-1')
    expect(useChatStore.getState().isAssistantOpen).toBe(true)

    const persisted = loadTaskViewState(memoryStorage)
    expect(persisted.openTaskTabIds).toEqual(['row-1', 'row-2'])
    expect(persisted.activeTaskTabId).toBe('row-1')
    expect(persisted.tools).toEqual(['codex'])
    expect(persisted.sortBy).toBe('priority')

    useChatStore.getState().closeTaskTab('row-1', memoryStorage)
    expect(useChatStore.getState().openTaskTabIds).toEqual(['row-2'])
    expect(useChatStore.getState().activeTaskTabId).toBe('row-2')

    // Attachment cap = 6 across rows + events
    expect(MAX_CHAT_ATTACHMENTS).toBe(6)
    for (let i = 1; i <= 5; i++) {
      expect(useChatStore.getState().attachRow(makeRow(`r${i}`)).capped).toBe(false)
    }
    const ev: CalendarEventItem = {
      eventId: 'ev-1',
      baseEventId: 'ev-1',
      title: 'Standup',
      projectName: 'calcode',
      startAt: 1000,
      endAt: 2000,
      allDay: false,
      calendarName: 'Work',
      calendarType: 'local',
      notes: '',
      isRecurring: false
    }
    expect(useChatStore.getState().attachEvent(ev).capped).toBe(false)
    expect(useChatStore.getState().attachRow(makeRow('r6')).capped).toBe(true)
    expect(useChatStore.getState().attachedChatRows).toHaveLength(5)
    expect(useChatStore.getState().attachedChatEvents).toHaveLength(1)

    // Draft injection monotonic nonce
    useChatStore.getState().injectDraft('hello')
    const first = useChatStore.getState().chatDraftInjection
    useChatStore.getState().injectDraft('world', { ephemeral: true })
    const second = useChatStore.getState().chatDraftInjection
    expect(first?.text).toBe('hello')
    expect(second?.text).toBe('world')
    expect(second?.ephemeral).toBe(true)
    expect((second?.nonce ?? 0) > (first?.nonce ?? 0)).toBe(true)
  })

  it('useCalendarStore persists calcode.calendar-period and calcode.gantt-scale to localStorage', () => {
    useCalendarStore.getState().navigateCalendar(1700000000000, 'month', memoryStorage)
    useCalendarStore.getState().setGanttPeriod('week', memoryStorage)

    expect(memoryStorage.getItem('calcode.calendar-period')).toBe('month')
    expect(memoryStorage.getItem('calcode.gantt-scale')).toBe('week')

    useCalendarStore.getState().resetForTest()
    useCalendarStore.getState().hydrateFromStorage(memoryStorage)
    expect(useCalendarStore.getState().period).toBe('month')
    expect(useCalendarStore.getState().ganttPeriod).toBe('week')
  })

  it('mountAppBootstrap registers each window.api.on* listener once, routes updates into stores, and cleans up on unmount', async () => {
    let boardCb: ((snap: BoardSnapshot & { window: { start: number; end: number } }) => void) | null = null
    let calAutoCb: ((auto: CalendarEventAutomation) => void) | null = null
    let autoCb: (() => void) | null = null
    let openSettingsCb: (() => void) | null = null
    let taskChatCb: (() => void) | null = null
    let sessionCb: ((state: SessionRuntimeState) => void) | null = null

    const unsubBoard = vi.fn()
    const unsubCalAuto = vi.fn()
    const unsubAuto = vi.fn()
    const unsubOpenSettings = vi.fn()
    const unsubTaskChat = vi.fn()
    const unsubSession = vi.fn()

    const mockApi: Partial<ElectronAPI> = {
      getSettings: vi.fn(async () => makeSettings()),
      getAutomationActionCount: vi.fn(async () => 4),
      onBoardUpdated: vi.fn((cb) => {
        boardCb = cb
        return unsubBoard
      }),
      onCalendarAutomationUpdated: vi.fn((cb) => {
        calAutoCb = cb
        return unsubCalAuto
      }),
      onAutomationUpdated: vi.fn((cb) => {
        autoCb = cb
        return unsubAuto
      }),
      onOpenSettings: vi.fn((cb) => {
        openSettingsCb = cb
        return unsubOpenSettings
      }),
      onTaskChatUpdated: vi.fn((cb) => {
        taskChatCb = cb
        return unsubTaskChat
      }),
      onSessionUpdated: vi.fn((cb) => {
        sessionCb = cb
        return unsubSession
      })
    }

    const cleanup = mountAppBootstrap({
      api: mockApi,
      getTimeWindow: () => ({ rangeStart: 100, rangeEnd: 200 })
    })

    // Each subscription registered exactly once
    expect(mockApi.onBoardUpdated).toHaveBeenCalledTimes(1)
    expect(mockApi.onCalendarAutomationUpdated).toHaveBeenCalledTimes(1)
    expect(mockApi.onAutomationUpdated).toHaveBeenCalledTimes(1)
    expect(mockApi.onOpenSettings).toHaveBeenCalledTimes(1)
    expect(mockApi.onTaskChatUpdated).toHaveBeenCalledTimes(1)
    expect(mockApi.onSessionUpdated).toHaveBeenCalledTimes(1)

    // Route onBoardUpdated matching time window
    boardCb!({
      rows: [makeRow('row-99')],
      warnings: [],
      lastSyncedAt: 999,
      window: { start: 100, end: 200 }
    })
    expect(useBoardStore.getState().rows.map((r) => r.rowId)).toEqual(['row-99'])

    // Route onCalendarAutomationUpdated -> bumps calendarRefreshTick, automation snapshotRevision, and boardRevision on 'created'
    const calBefore = useCalendarStore.getState().calendarRefreshTick
    const autoBefore = useAutomationStore.getState().snapshotRevision
    const boardRevBefore = useBoardStore.getState().boardRevision
    calAutoCb!({ eventId: 'ev-1', status: 'created' } as CalendarEventAutomation)
    expect(useCalendarStore.getState().calendarRefreshTick).toBe(calBefore + 1)
    expect(useAutomationStore.getState().snapshotRevision).toBe(autoBefore + 1)
    expect(useBoardStore.getState().boardRevision).toBe(boardRevBefore + 1)

    // Route onAutomationUpdated -> updates actionCount + bumps revisions
    autoCb!()
    await Promise.resolve()
    expect(useAutomationStore.getState().automationActionCount).toBe(4)
    expect(useAutomationStore.getState().snapshotRevision).toBe(autoBefore + 2)
    expect(useCalendarStore.getState().calendarRefreshTick).toBe(calBefore + 2)

    // Route onOpenSettings
    openSettingsCb!()
    expect(useSettingsStore.getState().isSettingsOpen).toBe(true)

    // Route onTaskChatUpdated
    const boardRevBeforeChat = useBoardStore.getState().boardRevision
    taskChatCb!()
    expect(useBoardStore.getState().boardRevision).toBe(boardRevBeforeChat + 1)

    // Route onSessionUpdated
    sessionCb!({
      tool: 'agy',
      sessionId: 'sess-row-99',
      title: 'Updated Title',
      status: 'answered',
      turns: [],
      startedAt: 1000,
      endedAt: 1500,
      lastMessageTs: 1500
    } as SessionRuntimeState)
    expect(useBoardStore.getState().rows[0]?.status).toBe('answered')
    expect(useBoardStore.getState().rows[0]?.sessionTitle).toBe('Updated Title')

    // Cleanup unsubscribes all listeners
    cleanup()
    expect(unsubBoard).toHaveBeenCalledTimes(1)
    expect(unsubCalAuto).toHaveBeenCalledTimes(1)
    expect(unsubAuto).toHaveBeenCalledTimes(1)
    expect(unsubOpenSettings).toHaveBeenCalledTimes(1)
    expect(unsubTaskChat).toHaveBeenCalledTimes(1)
    expect(unsubSession).toHaveBeenCalledTimes(1)
  })
})

function listSourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) {
      out.push(...listSourceFiles(full))
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      out.push(full)
    }
  }
  return out
}

describe('Renderer migration & CustomEvent retirement (Task 2.3)', () => {
  afterEach(() => {
    useSettingsStore.getState().resetForTest()
    vi.restoreAllMocks()
  })

  it('has zero remaining calcode:settings-updated or calcode:agent-mode-updated references in src/renderer/src', () => {
    const rendererDir = join(process.cwd(), 'src', 'renderer', 'src')
    const offenders: string[] = []
    for (const file of listSourceFiles(rendererDir)) {
      const content = readFileSync(file, 'utf8')
      if (
        content.includes('calcode:settings-updated') ||
        content.includes('calcode:agent-mode-updated')
      ) {
        offenders.push(file)
      }
    }
    expect(offenders).toEqual([])
  })

  it('SessionDetailDrawer reads agentModes directly from useSettingsStore without window.dispatchEvent', async () => {
    const { SessionDetailDrawer } = await vi.importActual<{
      SessionDetailDrawer: React.ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/SessionDetailDrawer')

    useSettingsStore.setState({
      settings: makeSettings({
        agentModes: {
          codex: 'cli',
          'claude-code': 'cli',
          opencode: 'cli',
          antigravity: 'chat',
          agy: 'cli',
          'deepseek-harness': 'cli'
        }
      })
    })

    const codexRow = makeRow('row-codex', {
      tool: 'codex',
      sessionId: 'sess-codex-1',
      sessionMode: 'chat',
      desktopAppInstalled: true,
      status: 'answered'
    })

    const htmlCli = renderToStaticMarkup(
      createElement(SessionDetailDrawer, {
        row: codexRow,
        visible: true,
        nowMs: Date.now(),
        drafts: new Map(),
        onOpenNative: vi.fn(),
        onOpenBindModal: vi.fn(),
        onUnbind: vi.fn(async () => {}),
        onOpenSettings: vi.fn(),
        onSummaryUpdated: vi.fn(),
        onToast: vi.fn()
      })
    )
    expect(htmlCli).toMatch(/aria-checked="true"[^>]*>终端<\/button>/)

    useSettingsStore.setState({
      settings: makeSettings({
        agentModes: {
          codex: 'chat',
          'claude-code': 'cli',
          opencode: 'cli',
          antigravity: 'chat',
          agy: 'cli',
          'deepseek-harness': 'cli'
        }
      })
    })

    const htmlChat = renderToStaticMarkup(
      createElement(SessionDetailDrawer, {
        row: codexRow,
        visible: true,
        nowMs: Date.now(),
        drafts: new Map(),
        onOpenNative: vi.fn(),
        onOpenBindModal: vi.fn(),
        onUnbind: vi.fn(async () => {}),
        onOpenSettings: vi.fn(),
        onSummaryUpdated: vi.fn(),
        onToast: vi.fn()
      })
    )
    expect(htmlChat).toMatch(/aria-checked="true"[^>]*>桌面端<\/button>/)
  })
})
