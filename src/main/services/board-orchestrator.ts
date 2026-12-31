import { t } from '../../shared/i18n'
import { sessionKey, TOOL_ORDER } from '../../shared/agents'
import { BACKLOG_PREFIX, isSubtaskClosed, overlapsRange, resolveReopenedRunState, singlePlannedBlock } from '../../shared/calendar-events'
import { isRemoteSessionId, parseRemoteSessionId } from '../../shared/remote-worker-session'
import { evaluateTaskDependencies } from '../../shared/task-dependencies'
import type {
  AppSettings,
  SettingsPatch,
  BoardSnapshot,
  BoardUpdate,
  CachedSummary,
  CalendarEventAutomation,
  CalendarTask,
  GanttCompletionInput,
  GanttRow,
  LaunchResult,
  ListReviewReportsInput,
  OpenNativeAppRequest,
  ReviewRange,
  ReviewReport,
  SessionIndexItem,
  SessionRuntimeState,
  SessionStatus,
  SessionTurn,
  ToolType
} from '../../shared/types'
import { ANTIGRAVITY_SESSION_LIMIT } from '../adapters/antigravity-adapter'
import type { AgentAdapter } from '../adapters/types'
import {
  getDefaultAgentRegistry,
  type AgentProviderRegistry
} from '../providers/agent-registry'
import type { AppCacheDb, TaskSessionLinks } from '../db/app-cache'
import { extractReviewRecommendations } from '../../shared/review-recommendations'
import { formatReviewAnchorDayKey } from '../db/review-report-repository'
import { computeReviewWindow, generateReviewReport, generateSessionSummary } from './llm-service'
import type { AnalyticsService } from './analytics-service'
import { buildReviewFactsBundle, type ReviewFactsBundle } from './review-facts-service'
import { isDesktopAppInstalled } from './cli-runtime'
import { openInNativeApp } from './native-launcher'
import { matchTasksToSessions } from './session-matcher'
import type { SessionWatcher } from './session-watcher'
import type { ReplyNotifier } from './notification-service'
import type { SettingsStore } from './settings-store'

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000
const TRIAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000
const SEARCH_LIMIT_PER_ADAPTER = 500

// The two Antigravity stores can share IDs. Resolve manual links against both
// full indexes and apply the search result cap only after filtering.
function historyLimit(tool: ToolType): number {
  return tool === 'antigravity' || tool === 'agy' ? Infinity : SEARCH_LIMIT_PER_ADAPTER
}

type BoardWindow = BoardUpdate['window']

interface SessionIndex {
  items: SessionIndexItem[]
  warnings: BoardSnapshot['warnings']
}

interface SessionHistory {
  items: Promise<SessionIndexItem[]>
  exact: Map<string, SessionIndexItem>
}

const staleTarget = () => t('日程或会话已变化，请刷新后核对再操作')

type Binding = TaskSessionLinks['bindings'][number]

function sessionCompletion(item: SessionIndexItem, state: SessionRuntimeState | null, local?: number): GanttRow['completion'] {
  const archived = state ? state.archived || state.status === 'completed' : item.archived
  return archived ? 'native' : local !== undefined ? 'local' : undefined
}

export interface RemoteWorkerSessionsProvider {
  listAllRemoteSessions: (opts?: {
    sinceMs?: number
    tool?: ToolType
    forceRefresh?: boolean
  }) => Promise<SessionIndexItem[]>
  loadRemoteSessionState: (
    workerId: string,
    tool: ToolType,
    nativeSessionId: string
  ) => Promise<SessionRuntimeState | null>
  getWorkerName: (workerId: string | null | undefined) => string | null
}

export interface BoardOrchestratorDeps {
  isSessionBusy?: (tool: ToolType, sessionId: string) => boolean
  isSubtaskDelivering?: (eventId: string) => boolean
  isDesktopAppInstalled?: (tool: ToolType) => boolean
  cache: AppCacheDb
  settingsStore: SettingsStore
  adapters?: Partial<Record<ToolType, AgentAdapter>>
  agentRegistry?: AgentProviderRegistry
  remoteWorkerSessions?: RemoteWorkerSessionsProvider
  watcher?: Pick<SessionWatcher, 'setWatchedSessions'>
  notifier?: Pick<ReplyNotifier, 'seedFromRows'> &
    Partial<Pick<ReplyNotifier, 'seedSession' | 'isTrackingAnswering' | 'handleSessionUpdate'>>
  launcher?: typeof openInNativeApp
  generateSummaryFn?: typeof generateSessionSummary
  generateReviewFn?: typeof generateReviewReport
  analyticsService?: Pick<AnalyticsService, 'getDashboardSnapshot'>
  onAutomationUpdated?: (automation: CalendarEventAutomation) => void
  now?: () => number
}

function taskOverlapsWindow(task: CalendarTask, windowStart: number, windowEnd: number): boolean {
  return task.plannedBlocks.some((block) =>
    overlapsRange(block, windowStart, windowEnd)
  )
}

function turnsOverlapWindow(
  turns: SessionTurn[],
  windowStart: number,
  windowEnd: number,
  nowMs: number
): boolean {
  for (const turn of turns) {
    const startAt = turn.userSentAt
    const rawEnd = turn.blueEndAt ?? turn.assistantReplyAt ?? nowMs
    const endAt = Math.max(startAt, rawEnd)
    if (overlapsRange({ startAt, endAt }, windowStart, windowEnd)) {
      return true
    }
  }
  return false
}

function stateOverlapsWindow(
  state: SessionRuntimeState,
  windowStart: number,
  windowEnd: number,
  nowMs: number
): boolean {
  if (state.turns.length > 0) {
    return turnsOverlapWindow(state.turns, windowStart, windowEnd, nowMs)
  }
  if (state.startedAt !== null) {
    const endAt = Math.max(state.startedAt, state.endedAt ?? state.lastMessageTs ?? nowMs)
    return overlapsRange({ startAt: state.startedAt, endAt }, windowStart, windowEnd)
  }
  return false
}

/**
 * Coordinates calendar sync, multi-tool session indexing & matching, SQLite cache,
 * live file watcher targets, native app launching, and LLM summaries/reviews.
 */
export class BoardOrchestrator {
  private readonly cache: AppCacheDb
  private readonly settingsStore: SettingsStore
  private readonly adapters: Record<ToolType, AgentAdapter>
  private readonly remoteWorkerSessions?: RemoteWorkerSessionsProvider
  private readonly watcher?: Pick<SessionWatcher, 'setWatchedSessions'>
  private readonly notifier?: Pick<ReplyNotifier, 'seedFromRows'> &
    Partial<Pick<ReplyNotifier, 'seedSession' | 'isTrackingAnswering' | 'handleSessionUpdate'>>
  private readonly launcher: typeof openInNativeApp
  private readonly generateSummaryFn: typeof generateSessionSummary
  private readonly generateReviewFn: typeof generateReviewReport
  private analyticsService?: Pick<AnalyticsService, 'getDashboardSnapshot'>
  private readonly onAutomationUpdated?: (automation: CalendarEventAutomation) => void
  private readonly now: () => number
  private readonly isSessionBusy: NonNullable<BoardOrchestratorDeps['isSessionBusy']>
  private readonly isSubtaskDelivering: NonNullable<BoardOrchestratorDeps['isSubtaskDelivering']>
  private readonly checkDesktopAppInstalled: (tool: ToolType) => boolean
  private readonly completing = new Map<string, SessionRuntimeState | null>()

  private activeTools: ToolType[]
  private sessionIndex: Promise<SessionIndex> | null = null
  private readonly historyByTool = new Map<ToolType, SessionHistory>()
  private readonly sessionStateCache = new Map<string, {
    sig: string
    loadedAt: number
    state: SessionRuntimeState | null
  }>()
  private lastSyncedAt = 0
  private activeWindow: BoardWindow | null = null
  private unlinkedTasks: CalendarTask[] = []
  private latestActiveRows: GanttRow[] = []
  private readonly triageRowCache = new Map<string, GanttRow>()
  private triageSeeded = false
  private triageCacheGen = 0
  private triageSeedInFlight: Promise<boolean> | null = null

  constructor(deps: BoardOrchestratorDeps) {
    this.isSessionBusy = deps.isSessionBusy ?? (() => false)
    this.isSubtaskDelivering = deps.isSubtaskDelivering ?? (() => false)
    this.checkDesktopAppInstalled = deps.isDesktopAppInstalled ?? isDesktopAppInstalled
    this.cache = deps.cache
    this.settingsStore = deps.settingsStore
    const resolvedAdapters = (deps.adapters ??
      (deps.agentRegistry ?? getDefaultAgentRegistry()).createAdapterMap()) as Record<
      ToolType,
      AgentAdapter
    >
    const { enabledAgents } = this.settingsStore.getAgentSettings()
    this.activeTools = TOOL_ORDER.filter(
      (tool) => Boolean(resolvedAdapters[tool]) && enabledAgents?.[tool] !== false
    )
    this.adapters = resolvedAdapters
    this.remoteWorkerSessions = deps.remoteWorkerSessions
    this.watcher = deps.watcher
    this.notifier = deps.notifier
    this.launcher = deps.launcher ?? openInNativeApp
    this.generateSummaryFn = deps.generateSummaryFn ?? generateSessionSummary
    this.generateReviewFn = deps.generateReviewFn ?? generateReviewReport
    this.analyticsService = deps.analyticsService
    this.onAutomationUpdated = deps.onAutomationUpdated
    this.now = deps.now ?? (() => Date.now())
  }

  setAnalyticsService(analyticsService: Pick<AnalyticsService, 'getDashboardSnapshot'>): void {
    this.analyticsService = analyticsService
  }

  // Reserve the foreground window before any asynchronous work. Even requests
  // for the same dates get distinct identities so late reads cannot take over.
  private selectWindow(start: number, end: number): BoardWindow {
    this.activeWindow = { start, end }
    this.unlinkedTasks = []
    return this.activeWindow
  }

  /** A newly launched session may be absent even from the extended search cache. */
  invalidateSessionIndex(): void {
    this.sessionIndex = null
    this.historyByTool.clear()
    this.sessionStateCache.clear()
    this.triageSeeded = false
    this.triageCacheGen++
    this.activeWindow = null
    this.unlinkedTasks = []
  }

  private refreshSessionIndex(sinceMs: number) {
    this.historyByTool.clear()
    this.sessionStateCache.clear()
    this.triageSeeded = false
    this.triageCacheGen++
    this.sessionIndex = this.readSessionIndex(sinceMs)
    return this.sessionIndex
  }

  private async readSessionIndex(sinceMs: number) {
    const tools = this.activeTools
    const checkLegacy = tools.includes('antigravity') && tools.includes('agy') &&
      this.cache.hasPendingAntigravityBindings()
    const results = await Promise.all(
      tools.map(async (tool) => {
        try {
          const full = checkLegacy && (tool === 'antigravity' || tool === 'agy')
          const scan = this.adapters[tool].listSessions(full ? { limit: Infinity } : { sinceMs })
          // Reuse this scan when a recovered link falls outside the recent window.
          if (full) {
            this.historyByTool.set(tool, {
              items: scan.then(({ items }) => items.filter(item => item.tool === tool), () => []),
              exact: new Map()
            })
          }
          const { items, warning } = await scan
          return { tool, items, warning }
        } catch {
          return { tool, items: [], warning: 'unreadable' as const }
        }
      })
    )

    if (checkLegacy) {
      const desktop = results.find(r => r.tool === 'antigravity')!
      const cli = results.find(r => r.tool === 'agy')!
      if (tools === this.activeTools && desktop.warning !== 'unreadable' && cli.warning !== 'unreadable') {
        this.cache.resolveLegacyAntigravityBindings({
          desktop: new Set(desktop.items.map(item => item.sessionId)),
          cli: new Set(cli.items.map(item => item.sessionId))
        })
      }
      // Do not expand automatic title matching to the historical records.
      for (const result of [desktop, cli]) {
        result.items = result.items.filter(item => item.updatedAt >= sinceMs).slice(0, ANTIGRAVITY_SESSION_LIMIT)
      }
    }

    this.lastSyncedAt = Math.max(this.lastSyncedAt, this.now())
    const remoteItems = this.remoteWorkerSessions
      ? await this.remoteWorkerSessions
          .listAllRemoteSessions({ sinceMs })
          .then((list) => list.filter((item) => tools.includes(item.tool)))
          .catch(() => [] as SessionIndexItem[])
      : []
    return {
      items: [...results.flatMap((result) => result.items), ...remoteItems],
      warnings: results.flatMap(({ tool, warning }) => warning ? [{ tool, reason: warning }] : [])
    }
  }

  private async loadSessionStateRaw(item: SessionIndexItem, nowMs: number): Promise<SessionRuntimeState | null> {
    const parsedRemote = parseRemoteSessionId(item.sessionId)
    if (parsedRemote) {
      if (!this.remoteWorkerSessions) return null
      return this.remoteWorkerSessions.loadRemoteSessionState(
        parsedRemote.workerId,
        item.tool,
        parsedRemote.nativeSessionId
      )
    }
    return this.adapters[item.tool].loadSessionState(item, nowMs)
  }

  private async readExactSession(tool: ToolType, sessionId: string): Promise<SessionIndexItem | null> {
    if (!sessionId || !this.activeTools.includes(tool)) return null
    const parsedRemote = parseRemoteSessionId(sessionId)
    if (parsedRemote) {
      if (!this.remoteWorkerSessions) return null
      const remoteList = await this.remoteWorkerSessions
        .listAllRemoteSessions({ tool, forceRefresh: true })
        .catch(() => [] as SessionIndexItem[])
      const hit = remoteList.find((item) => item.tool === tool && item.sessionId === sessionId)
      if (hit) return hit
      const state = await this.remoteWorkerSessions
        .loadRemoteSessionState(parsedRemote.workerId, tool, parsedRemote.nativeSessionId)
        .catch(() => null)
      if (!state) return null
      return {
        tool,
        sessionId,
        workerId: parsedRemote.workerId,
        title: state.title || parsedRemote.nativeSessionId,
        createdAt: state.startedAt ?? this.now(),
        updatedAt: state.lastMessageTs ?? state.endedAt ?? this.now(),
        archived: Boolean(state.archived),
        cwd: state.cwd,
        sessionMode: 'cli'
      }
    }
    // A second match makes the ID ambiguous.
    const result = await this.adapters[tool].listSessions({ sessionId, limit: 2 }).catch(() => null)
    const matches = result?.items.filter(item => item.tool === tool && item.sessionId === sessionId)
    return matches?.length === 1 ? matches[0] : null
  }

  private async loadHistory(tool: ToolType, requestedIds: readonly string[]): Promise<SessionIndexItem[]> {
    if (!this.activeTools.includes(tool)) return []
    let history = this.historyByTool.get(tool)
    if (!history) {
      const localPromise = this.adapters[tool]
        .listSessions({ limit: historyLimit(tool) })
        .then(({ items }) => items.filter(item => item.tool === tool))
        .catch(() => [])
      const remotePromise = this.remoteWorkerSessions
        ? this.remoteWorkerSessions
            .listAllRemoteSessions({ tool })
            .then((items) => items.filter((item) => item.tool === tool))
            .catch(() => [] as SessionIndexItem[])
        : Promise.resolve([] as SessionIndexItem[])
      history = {
        items: Promise.all([localPromise, remotePromise]).then(([local, remote]) => [...local, ...remote]),
        exact: new Map()
      }
      this.historyByTool.set(tool, history)
    }
    const items = await history.items
    const remoteRequested = requestedIds.filter((id) => isRemoteSessionId(id))
    const needsExact =
      requestedIds.length > 0 &&
      (tool === 'codex' || tool === 'opencode' || remoteRequested.length > 0)
    if (!needsExact) return items

    // Keep exact hits separate from the bounded list so they never expand fuzzy searches.
    const missing = new Set(
      tool === 'codex' || tool === 'opencode' ? requestedIds : remoteRequested
    )
    for (const item of items) missing.delete(item.sessionId)
    if (!missing.size) return items
    const extra: SessionIndexItem[] = []
    for (const sessionId of missing) {
      const item = history.exact.get(sessionId) ?? await this.readExactSession(tool, sessionId)
      if (!item) continue
      history.exact.set(sessionId, item)
      extra.push(item)
    }
    return items.concat(extra)
  }

  private async matchTasks(tasks: CalendarTask[], nowMs: number) {
    const { items, warnings } = await (
      this.sessionIndex ?? this.refreshSessionIndex(nowMs - THIRTY_DAYS_MS)
    )
    const links = this.cache.listSessionLinks()
    const recent = new Set(items.map(item => sessionKey(item.tool, item.sessionId)))
    const missingByTool = new Map<ToolType, string[]>()
    for (const task of tasks) {
      for (const { tool, sessionId } of links.get(task.taskKey)?.bindings ?? []) {
        if (recent.has(sessionKey(tool, sessionId))) continue
        const ids = missingByTool.get(tool) ?? []
        ids.push(sessionId)
        missingByTool.set(tool, ids)
      }
    }

    // The extended search range is for explicit bindings only. Opening the
    // search dialog must never introduce new automatic matches on the board.
    const history = await Promise.all(Array.from(missingByTool, ([tool, ids]) => this.loadHistory(tool, ids)))
    const manualOnly = new Map<string, SessionIndexItem>()
    for (const item of history.flat()) {
      manualOnly.set(sessionKey(item.tool, item.sessionId), item)
    }
    return { matchResults: matchTasksToSessions(tasks, items, links, manualOnly), warnings, links }
  }

  private async findSessionItem(
    tool: ToolType,
    sessionId: string
  ): Promise<SessionIndexItem | null> {
    if (!this.activeTools.includes(tool)) return null
    const index = await this.sessionIndex
    const recent = index?.items.find((item) => item.tool === tool && item.sessionId === sessionId)
    if (recent) return recent
    const history = await this.loadHistory(tool, [sessionId])
    return history.find(item => item.sessionId === sessionId) ?? null
  }

  private async loadStateCached(
    item: SessionIndexItem,
    nowMs: number,
    stateCache: Map<string, SessionRuntimeState | null>,
    forceRefresh = false
  ): Promise<SessionRuntimeState | null> {
    if (!this.activeTools.includes(item.tool)) return null
    const key = sessionKey(item.tool, item.sessionId)
    if (stateCache.has(key)) {
      return stateCache.get(key) ?? null
    }
    const sig = `${item.updatedAt}|${item.archived ? 1 : 0}|${item.rolloutPath ?? ''}`
    const memo = forceRefresh ? undefined : this.sessionStateCache.get(key)
    const isSettledMemo =
      memo &&
      memo.sig === sig &&
      memo.state?.status !== 'answering' &&
      nowMs - item.updatedAt >= 60_000
    if (isSettledMemo) {
      stateCache.set(key, memo.state)
      return memo.state
    }
    try {
      const state = await this.loadSessionStateRaw(item, nowMs)
      stateCache.set(key, state)
      this.sessionStateCache.set(key, { sig, loadedAt: nowMs, state })
      return state
    } catch {
      stateCache.set(key, null)
      return null
    }
  }

  private async buildBoardSnapshot(
    window: BoardWindow,
    nowMs: number,
    options?: { includeCompletionsInWindow?: boolean; includeBacklog?: boolean }
  ): Promise<BoardUpdate> {
    const { start: windowStart, end: windowEnd } = window
    const includeCompletions = Boolean(options?.includeCompletionsInWindow)
    const inWindow = (ts: number | null | undefined): boolean =>
      ts !== null && ts !== undefined && ts >= windowStart && ts < windowEnd
    const { matchResults, warnings, links } = await this.matchTasks(this.cache.listAllTasks(), nowMs)
    const triagePriorityBySession = new Map(
      this.cache
        .listTriageItemStates()
        .filter((s) => s.priorityOverride)
        .map((s) => [`${s.tool}::${s.sessionId}`, s.priorityOverride!])
    )
    const completedAt = this.cache.getLocalCompletions()
    const { agentModes } = this.settingsStore.getAgentSettings()

    const stateCache = new Map<string, SessionRuntimeState | null>()
    const loadedEnrichedByKey = new Map<string, SessionRuntimeState>()
    const watchedByKey = new Map<string, SessionIndexItem>()
    const unlinkedTasks: CalendarTask[] = []
    const taskEntries: Array<{
      task: CalendarTask
      earliestAt: number
      rows: GanttRow[]
    }> = []

    // Preload all candidate session states concurrently instead of serial disk/SQLite reads.
    const candidateSessions = new Map<string, SessionIndexItem>()
    for (const { task, matches } of matchResults) {
      const overlapsByPlan = taskOverlapsWindow(task, windowStart, windowEnd)
      for (const { session } of matches) {
        if (overlapsByPlan) {
          candidateSessions.set(sessionKey(session.tool, session.sessionId), session)
          continue
        }
        if (includeCompletions) {
          const local = completedAt(task.taskKey, session.tool, session.sessionId)
          if (
            inWindow(local) ||
            inWindow(session.archivedAt) ||
            (session.archived && inWindow(session.updatedAt))
          ) {
            candidateSessions.set(sessionKey(session.tool, session.sessionId), session)
            continue
          }
        }
        const coarseStart = Math.min(session.createdAt, session.updatedAt)
        const recentlyUpdated = !session.archived && nowMs - session.updatedAt <= 2 * 3600_000
        const coarseEnd = recentlyUpdated
          ? Math.max(session.createdAt, session.updatedAt, session.archivedAt ?? 0, nowMs)
          : Math.max(session.createdAt, session.updatedAt, session.archivedAt ?? 0)
        if (overlapsRange({ startAt: coarseStart, endAt: coarseEnd }, windowStart, windowEnd)) {
          candidateSessions.set(sessionKey(session.tool, session.sessionId), session)
        }
      }
    }
    // Title uniqueness still uses the complete task index. Only hydrate metadata
    // for possible rows, their prerequisites and sessions watched outside the window.
    const eventIds: string[] = []
    for (const { task, matches } of matchResults) {
      const block = singlePlannedBlock(task)
      if (!block) continue
      if (
        taskOverlapsWindow(task, windowStart, windowEnd) ||
        matches.some(({ session }) => candidateSessions.has(sessionKey(session.tool, session.sessionId))) ||
        (includeCompletions && !matches.length && inWindow(completedAt(task.taskKey, null, null)))
      ) eventIds.push(block.eventId)
    }
    const foreground = window === this.activeWindow
    const automations = this.cache.listCalendarAutomations({
      eventIds,
      includeOpen: foreground ? 'sessions' : undefined
    })
    const automationsByEventId = new Map(automations.map(a => [a.eventId, a]))
    const dependencies = new Set(automations.flatMap(a => a.dependsOnEventIds ?? []))
    const missing = [...dependencies].filter(id => !automationsByEventId.has(id))
    if (missing.length) {
      for (const dep of this.cache.listCalendarAutomations({ eventIds: missing })) {
        automationsByEventId.set(dep.eventId, dep)
      }
    }
    const calendarIds = new Set(dependencies)
    if (foreground) {
      for (const auto of automations) {
        if (auto.agentTool && auto.createdSessionId && !isSubtaskClosed(auto)) calendarIds.add(auto.eventId)
      }
    }
    const effectiveEventsById = new Map(
      this.cache.getEffectiveCalendarEvents(calendarIds).map(ev => [ev.eventId, ev])
    )
    const depCtx = {
      automationsByEventId,
      eventsById: effectiveEventsById,
      completedManualEventIds: dependencies.size ? this.cache.listCompletedManualEventIds() : new Set<string>()
    }
    const installedByTool = new Map<ToolType, boolean>()
    await Promise.all(
      Array.from(candidateSessions.values(), (session) =>
        this.loadStateCached(session, nowMs, stateCache)
      )
    )

    for (const { task, matches } of matchResults) {
      let includeTask = taskOverlapsWindow(task, windowStart, windowEnd) ||
        Boolean(options?.includeBacklog && !task.plannedBlocks.length && task.taskKey.startsWith(BACKLOG_PREFIX))
      if (!includeTask && matches.length === 0 && includeCompletions) {
        if (inWindow(completedAt(task.taskKey, null, null))) {
          includeTask = true
        }
      }
      if (!includeTask && matches.length > 0) {
        for (const match of matches) {
          const { session } = match
          const key = sessionKey(session.tool, session.sessionId)
          if (!candidateSessions.has(key)) continue
          const state = stateCache.get(key) ?? null
          if (state && stateOverlapsWindow(state, windowStart, windowEnd, nowMs)) {
            includeTask = true
            break
          }
          if (includeCompletions) {
            const local = completedAt(task.taskKey, session.tool, session.sessionId)
            const nativeCompletedInWindow = Boolean(
              state &&
                (state.archived || state.status === 'completed') &&
                inWindow(state.endedAt)
            )
            if (inWindow(local) || nativeCompletedInWindow) {
              includeTask = true
              break
            }
          }
        }
      }

      if (!includeTask) {
        continue
      }

      const taskRows: GanttRow[] = []
      let earliestSessionStart: number | null = null

      // All sessions share one occurrence, even when activity outlives its scheduled day.
      const block = singlePlannedBlock(task)
      const automation = block && automationsByEventId.get(block.eventId)
      const { workerId: autoWorkerId, workerName: autoWorkerName } =
        this.resolveAutomationWorker(automation)
      const taskFields = {
        taskKey: task.taskKey,
        projectName: task.projectName,
        taskTitle: task.taskTitle,
        plannedBlocks: task.plannedBlocks,
        tagId: automation?.tagId ?? null,
        tagName: automation?.tagName ?? null,
        projectId: automation?.projectId ?? null,
        linkedProjectName: automation?.projectName ?? null,
        workerId: autoWorkerId,
        workerName: autoWorkerName,
        priority: automation?.priority ?? 'P1',
        sourceKind: automation?.sourceKind ?? 'manual'
      }

      const bindings = links.get(task.taskKey)?.bindings ?? []
      if (matches.length === 0) {
        unlinkedTasks.push(task)
        const done = completedAt(task.taskKey, null, null)
        const depEval =
          done === undefined &&
          automation &&
          !isSubtaskClosed(automation) &&
          (automation.dependsOnEventIds?.length ?? 0) > 0
            ? evaluateTaskDependencies(automation.eventId, automation.dependsOnEventIds, depCtx)
            : null
        taskRows.push({
          rowId: `${task.taskKey}::unlinked`,
          ...taskFields,
          tool: null,
          sessionId: null,
          sessionTitle: null,
          bindingSource: bindings.length ? 'unavailable' : 'none',
          status: done !== undefined ? 'completed' : 'unlinked',
          ...(depEval && depEval.state !== 'ready'
            ? { dependencyState: depEval.state, dependencyReason: depEval.reason }
            : {}),
          completion: done !== undefined ? 'local' : undefined,
          startedAt: null,
          endedAt: done ?? null,
          turns: [],
          summary: null
        })
      } else {
        for (const { session, source } of matches) {
          const key = sessionKey(session.tool, session.sessionId)
          const local = completedAt(task.taskKey, session.tool, session.sessionId)
          if (local === undefined && !isRemoteSessionId(session.sessionId)) {
            watchedByKey.set(key, session)
          }
          const state = await this.loadStateCached(session, nowMs, stateCache)
          const summary: CachedSummary | null = state
            ? this.cache.getCachedSummary(session.tool, session.sessionId, state.lastMessageTs)
            : null

          const binding = bindings.find(b => b.tool === session.tool && b.sessionId === session.sessionId)
          const completion = sessionCompletion(session, state, local)
          const enrichedState = state ? this.enrichRuntimeState(state, summary) : null
          if (local === undefined && enrichedState && this.activeTools.includes(session.tool)) {
            loadedEnrichedByKey.set(key, enrichedState)
          }
          const effectiveStatus: SessionStatus = completion ? 'completed'
            : enrichedState ? enrichedState.status : 'answered'
          const startedAt = state ? state.startedAt : session.createdAt
          const endedAt = local ?? (state ? state.endedAt : session.updatedAt)

          if (
            startedAt !== null &&
            (earliestSessionStart === null || startedAt < earliestSessionStart)
          ) {
            earliestSessionStart = startedAt
          }

          if (!installedByTool.has(session.tool)) {
            installedByTool.set(session.tool, this.checkDesktopAppInstalled(session.tool))
          }
          const { workerId: sessionWorkerId, workerName: sessionWorkerName } =
            this.resolveSessionWorker(session, taskFields.workerId, taskFields.workerName)
          const row: GanttRow = {
            rowId: `${task.taskKey}::${session.tool}::${session.sessionId}`,
            ...taskFields,
            workerId: sessionWorkerId,
            workerName: sessionWorkerName,
            priority:
              automation?.priority ??
              triagePriorityBySession.get(`${session.tool}::${session.sessionId}`) ??
              taskFields.priority,
            tool: session.tool,
            sessionId: session.sessionId,
            sessionTitle: state?.title ?? session.title,
            sessionMode: session.sessionMode === 'cli' || agentModes?.[session.tool] === 'cli' ? 'cli' : 'chat',
            desktopAppInstalled: sessionWorkerId ? false : installedByTool.get(session.tool)!,
            automationSessionMatched: Boolean(
              automation &&
                automation.agentTool === session.tool &&
                automation.createdSessionId === session.sessionId
            ),
            bindingSource: source,
            completion,
            needsRebind: source === 'auto' || binding?.needsRebind,
            multipleSessions: matches.length > 1 || bindings.length > 1,
            lastMessageTs: state?.lastMessageTs ?? null,
            status: effectiveStatus,
            startedAt,
            endedAt,
            turns: state?.turns ?? [],
            summary
          }
          taskRows.push(row)
        }
      }

      const earliestAt = block?.startAt ?? earliestSessionStart ?? Number.MAX_SAFE_INTEGER
      taskEntries.push({ task, earliestAt, rows: taskRows })
    }

    taskEntries.sort((a, b) => {
      const projectCmp = a.task.projectName.localeCompare(b.task.projectName)
      if (projectCmp !== 0) return projectCmp
      if (a.earliestAt !== b.earliestAt) return a.earliestAt - b.earliestAt
      return a.task.taskKey.localeCompare(b.task.taskKey)
    })

    // A tool can be disabled while the board is awaiting its session reads.
    const rows = this.enabledRows(taskEntries.flatMap((entry) => entry.rows))

    if (window === this.activeWindow) {
      // Also watch all active unclosed automation subtasks even if outside the displayed Gantt date window
      const activeAutomations = automations.filter(
        (auto) =>
          Boolean(auto.agentTool && auto.createdSessionId) &&
          auto.closedAt == null &&
          auto.runState !== 'completed' &&
          auto.runState !== 'cancelled' &&
          auto.runState !== 'dropped' &&
          !watchedByKey.has(sessionKey(auto.agentTool!, auto.createdSessionId!))
      )
      if (activeAutomations.length > 0 && this.sessionIndex) {
        const indexSnap = await this.sessionIndex
        const indexedByKey = new Map(indexSnap.items.map((item) => [sessionKey(item.tool, item.sessionId), item]))
        for (const auto of activeAutomations) {
          const key = sessionKey(auto.agentTool!, auto.createdSessionId!)
          const indexed = indexedByKey.get(key)
          if (indexed && !isRemoteSessionId(indexed.sessionId)) watchedByKey.set(key, indexed)
          const ev = effectiveEventsById.get(auto.eventId)
          const taskTitle = ev?.title?.trim() || indexed?.title || auto.createdSessionId!
          const projectName = ev?.projectName || auto.projectName || ''
          const label = projectName ? `[${projectName}] ${taskTitle}` : taskTitle
          if (this.activeTools.includes(auto.agentTool!)) {
            this.notifier?.seedSession?.(
              auto.agentTool!,
              auto.createdSessionId!,
              auto.runState === 'running' ? 'answering' : 'answered',
              { label }
            )
          }
        }
      }
      this.unlinkedTasks = unlinkedTasks
      this.latestActiveRows = rows
      this.mergeTriageRows(rows, window, nowMs)
      this.notifier?.seedFromRows(rows)
      // If a board refresh observed an active session finish before SessionWatcher's debounce
      // fired, emit the transition now instead of silently dropping it.
      for (const enriched of loadedEnrichedByKey.values()) {
        if (
          enriched.status !== 'answering' &&
          this.notifier?.isTrackingAnswering?.(enriched.tool, enriched.sessionId)
        ) {
          this.notifier.handleSessionUpdate?.(enriched)
        }
      }
      this.watcher?.setWatchedSessions(Array.from(watchedByKey.values()))
    }

    return {
      window,
      rows,
      warnings,
      lastSyncedAt: this.lastSyncedAt
    }
  }

  private async syncWatcherForLastWindow(): Promise<void> {
    if (!this.watcher || !this.activeWindow) {
      return
    }
    await this.getBoard(this.activeWindow.start, this.activeWindow.end)
  }

  async refreshSessions(windowStart: number, windowEnd: number): Promise<BoardSnapshot> {
    const nowMs = this.now()
    const window = this.selectWindow(windowStart, windowEnd)
    await this.refreshSessionIndex(nowMs - THIRTY_DAYS_MS)
    this.lastSyncedAt = Math.max(this.lastSyncedAt, nowMs)
    return this.buildBoardSnapshot(window, nowMs)
  }

  /**
   * Lightweight re-index and match check for currently unlinked board tasks.
   * Returns a refreshed BoardSnapshot only if at least one previously unlinked task
   * newly matched a local session.
   */
  async syncUnlinkedTasks(): Promise<BoardUpdate | null> {
    const window = this.activeWindow
    if (!window || this.unlinkedTasks.length === 0) return null

    const nowMs = this.now()
    await this.refreshSessionIndex(nowMs - THIRTY_DAYS_MS)
    if (window !== this.activeWindow) return null

    const { matchResults } = await this.matchTasks(this.unlinkedTasks, nowMs)
    if (window !== this.activeWindow || !matchResults.some((entry) => entry.matches.length > 0)) {
      return null
    }

    const snapshot = await this.buildBoardSnapshot(window, nowMs)
    return window === this.activeWindow && snapshot.rows.some(row =>
      row.sessionId && matchResults.some(entry => entry.task.taskKey === row.taskKey)
    ) ? snapshot : null
  }

  async getBoard(windowStart: number, windowEnd: number): Promise<BoardSnapshot> {
    return this.buildBoardSnapshot(this.selectWindow(windowStart, windowEnd), this.now())
  }

  async getBackgroundBoard(start: number, end: number): Promise<BoardSnapshot> {
    return this.buildBoardSnapshot({ start, end }, this.now(), { includeBacklog: true })
  }

  /** Analytics and chat queries must not change the foreground watch list. */
  async queryBoard(start: number, end: number): Promise<BoardSnapshot> {
    return this.buildBoardSnapshot({ start, end }, this.now(), {
      includeCompletionsInWindow: true
    })
  }

  /** Resolves all current Gantt rows (manual + auto-matched or unlinked) for a single taskKey without moving the active window. */
  async listTaskRows(taskKey: string): Promise<GanttRow[]> {
    const task = this.cache.getCalendarTask(taskKey)
    if (!task) return []
    const nowMs = this.now()
    const { matchResults, links } = await this.matchTasks(this.cache.listAllTasks(), nowMs)
    const entry = matchResults.find((m) => m.task.taskKey === taskKey)
    if (!entry) return []

    const completedAt = this.cache.getLocalCompletions()
    const bindings = links.get(taskKey)?.bindings ?? []
    const block = singlePlannedBlock(task)
    const automation = block ? this.cache.getCalendarAutomation(block.eventId) : null
    const { workerId: autoWorkerId, workerName: autoWorkerName } =
      this.resolveAutomationWorker(automation)
    const taskFields = {
      taskKey: task.taskKey,
      projectName: task.projectName,
      taskTitle: task.taskTitle,
      plannedBlocks: task.plannedBlocks,
      tagId: automation?.tagId ?? null,
      tagName: automation?.tagName ?? null,
      projectId: automation?.projectId ?? null,
      linkedProjectName: automation?.projectName ?? null,
      workerId: autoWorkerId,
      workerName: autoWorkerName,
      priority: automation?.priority ?? 'P1',
      sourceKind: automation?.sourceKind ?? 'manual'
    } as const

    if (entry.matches.length === 0) {
      const done = completedAt(taskKey, null, null)
      return [
        {
          rowId: `${taskKey}::unlinked`,
          ...taskFields,
          tool: null,
          sessionId: null,
          sessionTitle: null,
          bindingSource: bindings.length ? 'unavailable' : 'none',
          status: done !== undefined ? 'completed' : 'unlinked',
          completion: done !== undefined ? 'local' : undefined,
          startedAt: null,
          endedAt: done ?? null,
          turns: [],
          summary: null
        }
      ]
    }

    const stateCache = new Map<string, SessionRuntimeState | null>()
    // Approval must see turns resumed since the dashboard snapshot, even with an unchanged index.
    await Promise.all(
      entry.matches.map(({ session }) => this.loadStateCached(session, nowMs, stateCache, true))
    )
    const rows: GanttRow[] = []
    for (const { session, source } of entry.matches) {
      if (!this.activeTools.includes(session.tool)) continue
      const local = completedAt(taskKey, session.tool, session.sessionId)
      const state = await this.loadStateCached(session, nowMs, stateCache)
      const summary: CachedSummary | null = state
        ? this.cache.getCachedSummary(session.tool, session.sessionId, state.lastMessageTs)
        : null
      const completion = sessionCompletion(session, state, local)
      const binding = bindings.find(b => b.tool === session.tool && b.sessionId === session.sessionId)
      const effectiveStatus: SessionStatus = completion
        ? 'completed'
        : state
          ? this.enrichRuntimeState(state, summary).status
          : 'answered'
      const { workerId: sessionWorkerId, workerName: sessionWorkerName } =
        this.resolveSessionWorker(session, taskFields.workerId, taskFields.workerName)
      rows.push({
        rowId: `${taskKey}::${session.tool}::${session.sessionId}`,
        ...taskFields,
        workerId: sessionWorkerId,
        workerName: sessionWorkerName,
        priority:
          automation?.priority ??
          this.cache.getTriageItemState(session.tool, session.sessionId)?.priorityOverride ??
          taskFields.priority,
        tool: session.tool,
        sessionId: session.sessionId,
        sessionTitle: state?.title ?? session.title,
        bindingSource: source,
        completion,
        needsRebind: source === 'auto' || binding?.needsRebind,
        multipleSessions: entry.matches.length > 1 || bindings.length > 1,
        lastMessageTs: state?.lastMessageTs ?? null,
        status: effectiveStatus,
        startedAt: state ? state.startedAt : session.createdAt,
        endedAt: local ?? (state ? state.endedAt : session.updatedAt),
        turns: state?.turns ?? [],
        summary
      })
    }
    return this.enabledRows(rows)
  }

  isCompleting(tool: ToolType, sessionId: string) {
    return this.completing.has(sessionKey(tool, sessionId))
  }

  private checkCompletionBinding(input: GanttCompletionInput) {
    const { taskKey, eventId, tool, sessionId, bindingSource } = input
    const task = this.cache.getCalendarTask(taskKey)
    if (!task || (singlePlannedBlock(task)?.eventId ?? null) !== eventId) throw new Error(staleTarget())
    const { bindings = [], exclusions = [] } = this.cache.listSessionLinks(taskKey).get(taskKey) ?? {}
    const matches = (link: Binding) => link.tool === tool && link.sessionId === sessionId
    const binding = bindings.find(matches)
    if (Boolean(binding) !== (bindingSource === 'manual') || exclusions.some(matches) || (!tool && bindings.length)) {
      throw new Error(staleTarget())
    }
    return { task, binding }
  }

  /** Bound sessions are resolved by exact ID, independently of the current date or title. */
  private async readCompletionSession(tool: ToolType, sessionId: string, input: GanttCompletionInput) {
    const now = this.now()
    const manual = input.bindingSource === 'manual'
    if (isRemoteSessionId(sessionId)) {
      const item = await this.readExactSession(tool, sessionId)
      if (!item) throw new Error(staleTarget())
      const state = await this.loadSessionStateRaw(item, now).catch(() => null)
      if (state && (state.tool !== tool || state.sessionId !== sessionId)) throw new Error(staleTarget())
      return { item, state }
    }
    const { items } = await this.adapters[tool].listSessions(manual
      ? { sessionId, limit: historyLimit(tool) }
      : { sinceMs: now - THIRTY_DAYS_MS })
    const [item, duplicate] = items.filter(s => s.tool === tool && s.sessionId === sessionId)
    if (!item || duplicate) throw new Error(staleTarget())
    const state = await this.adapters[tool].loadSessionState(item, now).catch(() => null)
    if (state && (state.tool !== tool || state.sessionId !== sessionId)) throw new Error(staleTarget())
    if (!manual) {
      // A suggestion is local only. It must still be unique across all dates.
      const matches = matchTasksToSessions(this.cache.listAllTasks(), items, this.cache.listSessionLinks())
      const target = matches.find(m => m.task.taskKey === input.taskKey)
      if (!target?.matches.some(m => m.source === 'auto' && m.session.tool === tool && m.session.sessionId === sessionId)) {
        throw new Error(staleTarget())
      }
    }
    return { item, state }
  }

  async setGanttCompletion(input: GanttCompletionInput) {
    const { taskKey, tool, sessionId, previous, bindingSource } = input
    const completed = previous === null
    const validSession = bindingSource === 'none'
      ? tool === null && sessionId === null
      : (bindingSource === 'manual' || bindingSource === 'auto') && tool && sessionId && this.activeTools.includes(tool)
    if (!taskKey || !validSession) {
      throw new Error(staleTarget())
    }
    if (previous === 'native') {
      throw new Error(t('请在原生客户端恢复该会话后刷新'))
    }
    const key = tool && sessionId ? sessionKey(tool, sessionId) : `unlinked:${taskKey}`
    if (this.completing.has(key)) throw new Error(t('此会话正在处理中，请勿重复操作'))
    this.completing.set(key, null)
    try {
      const setLocal = () => {
        const nowMs = this.now()
        this.cache.setLocalCompletion(taskKey, tool, sessionId, completed ? nowMs : null)
        // Keep calendar_event_automation runState and manual completion index aligned when completing/reopening from Gantt.
        const targetEventIds: string[] = input.eventId
          ? [input.eventId]
          : Array.from(
              new Set(
                (this.cache.getCalendarTask(taskKey)?.plannedBlocks ?? []).map((b) => b.eventId)
              )
            )
        const targetAutos = targetEventIds
          .map((evId) => ({ evId, auto: this.cache.getCalendarAutomation(evId) }))
          .filter((entry): entry is { evId: string; auto: CalendarEventAutomation } => Boolean(entry.auto))
        if (completed) {
          const bindings = this.cache.getBindingsForTask(taskKey)
          const hasUnfinishedSibling = (() => {
            const seenKeys = new Set<string>()
            const isOpenSibling = (tTool: ToolType, sId: string) => {
              const sk = sessionKey(tTool, sId)
              if (seenKeys.has(sk)) return false
              seenKeys.add(sk)
              if (tTool === tool && sId === sessionId) return false
              return this.cache.getLocalCompletion(taskKey, tTool, sId) === undefined
            }
            for (const b of bindings) {
              if (isOpenSibling(b.tool, b.sessionId)) return true
            }
            for (const { auto } of targetAutos) {
              if (auto.agentTool && auto.createdSessionId) {
                if (isOpenSibling(auto.agentTool, auto.createdSessionId)) return true
              }
            }
            for (const r of this.latestActiveRows) {
              if (r.taskKey !== taskKey || !r.tool || !r.sessionId) continue
              if (r.status === 'completed') continue
              if (isOpenSibling(r.tool, r.sessionId)) return true
            }
            return false
          })()
          if (!hasUnfinishedSibling) {
            for (const { evId, auto } of targetAutos) {
              const updatedAuto = this.cache.updateCalendarAutomationRuntime(evId, {
                ...(auto.status === 'queued' ? { status: 'pending' } : {}),
                runState: 'completed',
                autoCreateSession: false,
                closedReason: auto.closedReason ?? 'manual_accept',
                closedAt: auto.closedAt ?? nowMs
              })
              if (updatedAuto) this.onAutomationUpdated?.(updatedAuto)
            }
            if (tool && sessionId && bindingSource === 'auto' && bindings.length === 0) {
              this.cache.setLocalCompletion(taskKey, null, null, nowMs)
            }
          }
        } else {
          if (tool && sessionId) {
            this.cache.setLocalCompletion(taskKey, null, null, null)
          }
          for (const { evId, auto } of targetAutos) {
            if (auto.closedAt != null || auto.runState === 'completed') {
              const reopenedAuto = this.cache.updateCalendarAutomationRuntime(evId, {
                runState: resolveReopenedRunState(auto),
                closedReason: null,
                closedAt: null
              })
              if (reopenedAuto) this.onAutomationUpdated?.(reopenedAuto)
            }
          }
        }
        if (tool && sessionId) {
          const rowId = `${taskKey}::${tool}::${sessionId}`
          if (completed) {
            this.triageRowCache.delete(rowId)
          } else {
            this.triageSeeded = false
            this.triageCacheGen++
          }
        }
        return {
          synced: false,
          message: completed ? t('已标记完成') : t('已重新打开任务')
        }
      }
      this.checkCompletionBinding(input)
      const local = this.cache.getLocalCompletion(taskKey, tool, sessionId)
      if (!tool || !sessionId) {
        if (input.lastMessageTs !== null || previous !== (local === undefined ? null : 'local')) {
          throw new Error(staleTarget())
        }
        if (completed && input.eventId) {
          const auto = this.cache.getCalendarAutomation(input.eventId)
          if (
            auto &&
            !isSubtaskClosed(auto) &&
            (auto.status === 'preparing' ||
              auto.status === 'running' ||
              auto.runState === 'running' ||
              auto.runState === 'stopping')
          ) {
            throw new Error(
              auto.runState === 'stopping'
                ? t('该任务正在停止中，请等待停止确认后再操作')
                : t('会话仍在运行，请等待回答结束后再操作')
            )
          }
        }
        return setLocal()
      }

      const { item, state } = await this.readCompletionSession(tool, sessionId, input)
      if ((state?.lastMessageTs ?? null) !== input.lastMessageTs ||
          (sessionCompletion(item, state, local) ?? null) !== previous) throw new Error(staleTarget())
      if (state?.status === 'questioning' && input.confirmed !== true) {
        throw new Error(t('请先确认目标会话'))
      }

      const live = this.completing.get(key)
      const linkedAuto = completed && input.eventId ? this.cache.getCalendarAutomation(input.eventId) : null
      const autoStopping = Boolean(linkedAuto && !isSubtaskClosed(linkedAuto) && linkedAuto.runState === 'stopping')
      const busy = this.isSessionBusy(tool, sessionId)
      const delivering = Boolean(linkedAuto && this.isSubtaskDelivering(linkedAuto.eventId))
      const staleAutoRunState = Boolean(
        linkedAuto &&
          linkedAuto.status === 'created' &&
          linkedAuto.runState === 'running' &&
          !linkedAuto.activeRunId &&
          !delivering &&
          !busy &&
          state &&
          state.status !== 'answering' &&
          live?.status !== 'answering'
      )
      const autoRunning = Boolean(
        linkedAuto &&
          !isSubtaskClosed(linkedAuto) &&
          (linkedAuto.status === 'preparing' ||
            linkedAuto.status === 'running' ||
            delivering ||
            (linkedAuto.runState === 'running' && !staleAutoRunState))
      )
      if (autoStopping) {
        throw new Error(t('该任务正在停止中，请等待停止确认后再操作'))
      }
      if (state?.status === 'answering' || live?.status === 'answering' || busy || autoRunning) {
        throw new Error(t('会话仍在运行，请等待回答结束后再操作'))
      }
      if ((live && (live.lastMessageTs !== input.lastMessageTs || live.status !== state?.status ||
            Boolean(live.archived) !== Boolean(state?.archived))) ||
          this.cache.getLocalCompletion(taskKey, tool, sessionId) !== local) {
        throw new Error(staleTarget())
      }
      this.checkCompletionBinding(input)
      return setLocal()
    } finally {
      this.completing.delete(key)
    }
  }

  /** Returns the latest active foreground board rows (kept fresh by live SessionWatcher pushes). */
  getLatestActiveRows(): GanttRow[] {
    return this.latestActiveRows
  }

  /** Keeps cached triage rows aligned when completion is toggled outside setGanttCompletion. */
  syncTriageRowsForTaskCompletion(
    taskKey: string,
    completed: boolean,
    targets?: readonly { tool: ToolType | null; sessionId: string | null }[]
  ): void {
    if (!completed) {
      this.triageSeeded = false
      this.triageCacheGen++
      return
    }
    if (targets && targets.length > 0) {
      for (const target of targets) {
        if (target.tool && target.sessionId) {
          this.triageRowCache.delete(`${taskKey}::${target.tool}::${target.sessionId}`)
        }
      }
      return
    }
    for (const [rowId, row] of this.triageRowCache) {
      if (row.taskKey === taskKey) {
        this.triageRowCache.delete(rowId)
      }
    }
  }

  /**
   * Returns recent board rows preserved across date/page switches so the global Triage
   * inbox never disappears when browsing another date on the Gantt board or Calendar.
   */
  getTriageRows(): GanttRow[] {
    if (this.triageRowCache.size === 0) return this.latestActiveRows
    return this.enabledRows(Array.from(this.triageRowCache.values()))
  }

  /** Lazily seeds the rolling 7-day triage cache once per index refresh (e.g. after midnight). */
  async ensureRecentTriageRows(): Promise<boolean> {
    if (this.triageSeeded) return false
    if (this.triageSeedInFlight) return this.triageSeedInFlight
    const nowMs = this.now()
    const gen = this.triageCacheGen
    const window: BoardWindow = { start: nowMs - TRIAGE_WINDOW_MS, end: nowMs + 24 * 3600_000 }
    this.triageSeedInFlight = this.buildBoardSnapshot(window, nowMs)
      .then((snap) => {
        if (gen !== this.triageCacheGen) return false
        this.mergeTriageRows(snap.rows, window, nowMs)
        this.triageSeeded = true
        return snap.rows.length > 0
      })
      .catch(() => false)
      .finally(() => {
        this.triageSeedInFlight = null
      })
    return this.triageSeedInFlight
  }

  private mergeTriageRows(rows: GanttRow[], window: BoardWindow, nowMs: number): void {
    const cutoff = nowMs - TRIAGE_WINDOW_MS
    for (const [id, existing] of this.triageRowCache) {
      const latestTs = Math.max(
        existing.lastMessageTs ?? 0,
        existing.endedAt ?? 0,
        existing.startedAt ?? 0,
        ...existing.plannedBlocks.map((b) => b.endAt)
      )
      const overlapsWindow =
        existing.plannedBlocks.some((b) => overlapsRange(b, window.start, window.end)) ||
        (existing.startedAt !== null &&
          overlapsRange(
            {
              startAt: existing.startedAt,
              endAt: Math.max(existing.startedAt, existing.endedAt ?? existing.lastMessageTs ?? nowMs)
            },
            window.start,
            window.end
          ))
      if ((latestTs > 0 && latestTs < cutoff) || overlapsWindow) {
        this.triageRowCache.delete(id)
      }
    }
    for (const row of rows) {
      this.triageRowCache.set(row.rowId, row)
    }
  }

  private enabledRows(rows: GanttRow[]): GanttRow[] {
    return rows.filter(row => !row.tool || this.activeTools.includes(row.tool))
  }

  private applyLiveStateToRow(row: GanttRow, state: SessionRuntimeState): GanttRow | null {
    if (row.tool !== state.tool || row.sessionId !== state.sessionId || row.completion) return null
    const nextTitle = state.title || row.sessionTitle
    const nextStatus: SessionStatus = state.archived ? 'completed' : state.status
    const nextCompletion = state.archived ? 'native' : row.completion
    if (
      row.lastMessageTs === state.lastMessageTs &&
      row.status === nextStatus &&
      row.completion === nextCompletion &&
      row.startedAt === state.startedAt &&
      row.endedAt === state.endedAt &&
      row.sessionTitle === nextTitle &&
      row.turns.length === state.turns.length
    ) {
      return null
    }
    const summaryStillValid =
      row.summary && row.summary.lastMessageTs === state.lastMessageTs ? row.summary : null
    return {
      ...row,
      lastMessageTs: state.lastMessageTs,
      status: nextStatus,
      completion: nextCompletion,
      turns: state.turns,
      startedAt: state.startedAt,
      endedAt: state.endedAt,
      sessionTitle: nextTitle,
      summary: summaryStillValid
    }
  }

  /** Applies a live SessionWatcher update into the cached foreground & triage rows so Triage reacts instantaneously. */
  applyLiveSessionState(state: SessionRuntimeState): boolean {
    const key = sessionKey(state.tool, state.sessionId)
    if (this.completing.has(key)) this.completing.set(key, state)
    const cached = this.sessionStateCache.get(key)
    if (cached) {
      this.sessionStateCache.set(key, { ...cached, loadedAt: this.now(), state })
    }
    let changed = false
    if (this.latestActiveRows.length > 0) {
      const next = this.latestActiveRows.map((row) => {
        const updated = this.applyLiveStateToRow(row, state)
        if (updated) {
          changed = true
          return updated
        }
        return row
      })
      if (changed) {
        this.latestActiveRows = next
      }
    }
    for (const [rowId, row] of this.triageRowCache) {
      const updated = this.applyLiveStateToRow(row, state)
      if (updated) {
        this.triageRowCache.set(rowId, updated)
        changed = true
      }
    }
    return changed
  }

  /** Rebuilds the active foreground board window in place so cached rows and UI reflect DB updates. */
  async refreshActiveWindow(): Promise<BoardUpdate | null> {
    const window = this.activeWindow
    if (!window) return null
    const snapshot = await this.buildBoardSnapshot(window, this.now())
    return window === this.activeWindow ? snapshot : null
  }

  /**
   * Applies any cached LLM statusHint whose lastMessageTs matches the runtime state.
   * Used for live SessionWatcher pushes so fallback polls do not clobber statusHint.
   */
  enrichRuntimeState(
    state: SessionRuntimeState,
    summary = this.cache.getCachedSummary(state.tool, state.sessionId, state.lastMessageTs)
  ): SessionRuntimeState {
    if (state.archived || state.status === 'completed' || state.status === 'answering' || state.status === 'questioning') return state
    if (summary?.statusHint && summary.statusHint !== 'completed' && summary.statusHint !== state.status) {
      return { ...state, status: summary.statusHint }
    }
    return state
  }

  async getSessionDetail(
    tool: ToolType,
    sessionId: string
  ): Promise<{ state: SessionRuntimeState | null; summary: CachedSummary | null }> {
    const item = await this.findSessionItem(tool, sessionId)
    if (!item || !this.activeTools.includes(tool)) {
      return { state: null, summary: null }
    }

    const state = await this.loadSessionStateRaw(item, this.now())
    if (!state || !this.activeTools.includes(tool)) {
      return { state: null, summary: null }
    }

    const summary = this.cache.getCachedSummary(tool, sessionId, state.lastMessageTs)
    return { state: this.enrichRuntimeState(state, summary), summary }
  }

  /**
   * Loads the freshest state for a session, rescanning tool history if a newly
   * created CLI session was not yet present in the cached session index.
   */
  async refreshSessionDetail(
    tool: ToolType,
    sessionId: string
  ): Promise<{ state: SessionRuntimeState | null; summary: CachedSummary | null }> {
    if (!this.activeTools.includes(tool)) {
      return { state: null, summary: null }
    }
    let item = await this.findSessionItem(tool, sessionId)
    if (!item) {
      this.historyByTool.delete(tool)
      const history = await this.loadHistory(tool, [sessionId])
      item = history.find((entry) => entry.sessionId === sessionId) ?? null
    }
    if (!item || !this.activeTools.includes(tool)) {
      return { state: null, summary: null }
    }
    const state = await this.loadSessionStateRaw(item, this.now())
    if (!state || !this.activeTools.includes(tool)) {
      return { state: null, summary: null }
    }
    const summary = this.cache.getCachedSummary(tool, sessionId, state.lastMessageTs)
    return { state: this.enrichRuntimeState(state, summary), summary }
  }

  /** Loads runtime state (including tokenUsage) for a known session using adapter mtime/size cache. */
  async getSessionRuntimeState(
    tool: ToolType,
    sessionId: string
  ): Promise<SessionRuntimeState | null> {
    return (await this.getSessionDetail(tool, sessionId)).state
  }

  async searchSessions(query: string, tool?: ToolType): Promise<SessionIndexItem[]> {
    const targetTools = tool ? [tool] : this.activeTools
    const trimmed = query.trim()
    const normalizedQuery = trimmed.toLowerCase()
    const results = await Promise.all(
      targetTools.map((target) => {
        this.historyByTool.delete(target)
        return this.loadHistory(target, trimmed ? [trimmed] : [])
      })
    )
    return results
      .flatMap(items => items.filter((item) => {
        if (!this.activeTools.includes(item.tool)) return false
        if (!normalizedQuery) return true
        const haystack = [item.title, item.cwd ?? '', item.sessionId].join(' ').toLowerCase()
        return haystack.includes(normalizedQuery)
      }).slice(0, SEARCH_LIMIT_PER_ADAPTER))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }

  async bindSession(input: {
    taskKey: string
    tool: ToolType
    sessionId: string
  }): Promise<void> {
    if (this.isCompleting(input.tool, input.sessionId)) throw new Error(t('正在更新会话完成状态，请稍后再绑定'))
    this.cache.addManualBinding(input.taskKey, input.tool, input.sessionId)
    this.triageSeeded = false
    this.triageCacheGen++
    await this.syncWatcherForLastWindow()
  }

  async replaceBinding(input: {
    taskKey: string
    oldTool: ToolType | null
    oldSessionId: string | null
    newTool: ToolType
    newSessionId: string
  }): Promise<void> {
    if ((input.oldTool && input.oldSessionId && this.isCompleting(input.oldTool, input.oldSessionId)) ||
        this.isCompleting(input.newTool, input.newSessionId)) throw new Error(t('正在更新会话完成状态，请稍后再换绑'))
    this.cache.replaceManualBinding(
      input.taskKey,
      input.oldTool,
      input.oldSessionId,
      input.newTool,
      input.newSessionId
    )
    if (input.oldTool && input.oldSessionId) {
      this.triageRowCache.delete(`${input.taskKey}::${input.oldTool}::${input.oldSessionId}`)
    }
    this.triageSeeded = false
    this.triageCacheGen++
    await this.syncWatcherForLastWindow()
  }

  async unbindSession(input: {
    taskKey: string
    tool: ToolType
    sessionId: string
  }): Promise<void> {
    if (this.isCompleting(input.tool, input.sessionId)) throw new Error(t('正在更新会话完成状态，请稍后再解绑'))
    this.cache.removeBinding(input.taskKey, input.tool, input.sessionId)
    this.triageRowCache.delete(`${input.taskKey}::${input.tool}::${input.sessionId}`)
    this.triageSeeded = false
    this.triageCacheGen++
    await this.syncWatcherForLastWindow()
  }

  async openNativeApp(req: OpenNativeAppRequest): Promise<LaunchResult> {
    const ensureIdle = () => {
      if (this.isCompleting(req.tool, req.sessionId)) throw new Error(t('正在更新完成状态，请稍后再打开会话'))
    }
    ensureIdle()
    if (isRemoteSessionId(req.sessionId)) {
      return {
        ok: false,
        copiedTitle: false,
        message: t('该会话运行在远程工作机上，请直接在 CalCode 中续聊或通过 SSH 终端查看')
      }
    }
    const { agentModes, agentCommands } = this.settingsStore.getAgentSettings()
    const item = await this.findSessionItem(req.tool, req.sessionId)
    const isCliSession = item?.sessionMode === 'cli' || agentModes?.[req.tool] === 'cli'
    const mode = (!req.mode || req.mode === 'default') && isCliSession
      ? 'terminal'
      : req.mode
    const cwd = req.cwd ?? item?.cwd ?? await this.getSessionDetail(req.tool, req.sessionId)
      .then(detail => detail.state?.cwd)
      .catch(() => undefined)
    ensureIdle()
    return this.launcher({ ...req, cwd, mode }, { customCommand: agentCommands?.[req.tool] })
  }

  async generateSummary(input: {
    tool: ToolType
    sessionId: string
    force?: boolean
  }): Promise<CachedSummary> {
    const item = await this.findSessionItem(input.tool, input.sessionId)
    if (!item || !this.activeTools.includes(input.tool)) {
      throw new Error(t('未找到会话: {0}:{1}', input.tool, input.sessionId))
    }
    const state = await this.loadSessionStateRaw(item, this.now())
    if (!state || !this.activeTools.includes(input.tool)) {
      throw new Error(t('无法读取会话内容: {0}:{1}', input.tool, input.sessionId))
    }

    return this.generateSummaryFn(state, {
      force: input.force,
      settings: this.settingsStore,
      cache: this.cache
    })
  }

  async generateReview(input: { range: ReviewRange; now?: number }): Promise<ReviewReport> {
    const nowMs = input.now ?? this.now()
    const { startAt, endAt } = computeReviewWindow(input.range, nowMs)

    let factsBundle: ReviewFactsBundle | undefined
    if (this.analyticsService) {
      factsBundle = await buildReviewFactsBundle({
        range: input.range,
        now: nowMs,
        analyticsService: this.analyticsService,
        cache: this.cache
      })
    }

    const cancelledEventIds = new Set<string>(factsBundle?.cancelledEventIds ?? [])
    if (!factsBundle) {
      for (const auto of this.cache.listCalendarAutomations()) {
        if (auto.runState === 'cancelled' || auto.runState === 'dropped') {
          cancelledEventIds.add(auto.eventId)
        }
      }
    }
    const cancelledTaskKeys = new Set<string>(factsBundle?.cancelledTaskKeys ?? [])
    const allTasks = this.cache.listAllTasks()
    for (const task of allTasks) {
      if (
        task.plannedBlocks.length > 0 &&
        task.plannedBlocks.every((block) => cancelledEventIds.has(block.eventId))
      ) {
        cancelledTaskKeys.add(task.taskKey)
      }
    }

    const { matchResults } = await this.matchTasks(
      allTasks.filter((task) => !cancelledTaskKeys.has(task.taskKey)),
      nowMs
    )
    const stateCache = new Map<string, SessionRuntimeState | null>()

    const reviewRows: Array<{
      taskKey: string
      projectName: string
      taskTitle: string
      state: SessionRuntimeState
    }> = []

    for (const { task, matches } of matchResults) {
      if (matches.length === 0 || cancelledTaskKeys.has(task.taskKey)) {
        continue
      }
      const plannedOverlaps = taskOverlapsWindow(task, startAt, endAt)
      for (const { session } of matches) {
        const state = await this.loadStateCached(session, nowMs, stateCache)
        if (!state) {
          continue
        }
        if (plannedOverlaps || stateOverlapsWindow(state, startAt, endAt, nowMs)) {
          reviewRows.push({
            taskKey: task.taskKey,
            projectName: task.projectName,
            taskTitle: task.taskTitle,
            state
          })
        }
      }
    }

    const currentDayKey =
      factsBundle?.dayKey ?? formatReviewAnchorDayKey(input.range, startAt, endAt)
    const previousReport = this.cache
      .listReviewReports({ range: input.range, limit: 3 })
      .find((item) => item.dayKey && item.dayKey !== currentDayKey)
    const previousRecommendations = previousReport
      ? extractReviewRecommendations(previousReport.markdown)
      : ''
    const previousReviewContext =
      previousReport?.dayKey && previousRecommendations
        ? { dayKey: previousReport.dayKey, recommendations: previousRecommendations }
        : null

    const generated = await this.generateReviewFn({
      range: input.range,
      now: nowMs,
      rows: reviewRows.filter(row => this.activeTools.includes(row.state.tool)),
      factsBundle,
      previousReviewContext,
      settings: this.settingsStore,
      cache: this.cache
    })
    return this.cache.saveReviewReport(generated)
  }

  listReviewReports(input?: ListReviewReportsInput): ReviewReport[] {
    return this.cache.listReviewReports(input)
  }

  private resolveAutomationWorker(automation?: { workerId?: string | null; workerName?: string | null } | null) {
    const workerId = automation?.workerId ?? null
    const workerName =
      automation?.workerName ??
      (workerId ? this.remoteWorkerSessions?.getWorkerName(workerId) ?? null : null)
    return { workerId, workerName }
  }

  private resolveSessionWorker(
    session: Pick<SessionIndexItem, 'sessionId' | 'workerId'>,
    fallbackWorkerId: string | null,
    fallbackWorkerName: string | null
  ) {
    const workerId =
      session.workerId ??
      parseRemoteSessionId(session.sessionId)?.workerId ??
      fallbackWorkerId ??
      null
    const workerName =
      workerId === fallbackWorkerId && fallbackWorkerName
        ? fallbackWorkerName
        : workerId
          ? this.remoteWorkerSessions?.getWorkerName(workerId) ?? null
          : null
    return { workerId, workerName }
  }

  async getSettings(): Promise<AppSettings> {
    return this.settingsStore.getSettings()
  }

  async saveSettings(patch: SettingsPatch): Promise<AppSettings> {
    const saved = this.settingsStore.saveSettings(patch)
    if (patch.enabledAgents) {
      const next = TOOL_ORDER.filter(
        (tool) => Boolean(this.adapters[tool]) && saved.enabledAgents?.[tool] !== false
      )
      if (next.join() !== this.activeTools.join()) {
        this.activeTools = next
        this.latestActiveRows = this.enabledRows(this.latestActiveRows)
        for (const [id, row] of this.triageRowCache) {
          if (row.tool && !this.activeTools.includes(row.tool)) {
            this.triageRowCache.delete(id)
          }
        }
        this.invalidateSessionIndex()
        this.watcher?.setWatchedSessions([])
      }
    }
    return saved
  }
}
