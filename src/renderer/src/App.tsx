import { useChiefOfStaffNudges } from './hooks/useChiefOfStaff'
import { QuotaBar } from './components/QuotaBar'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useWorkbench } from './components/Workbench'
import type { WorkTask } from '../../shared/workbench'
import calcodeIcon from './assets/calcode.svg'
import { AlertCircle, CheckCircle2, Info, PanelRightClose, X } from 'lucide-react'
import { getLanguagePreference, getLocale, subscribeLanguage, t } from '../../shared/i18n'
import { isWindowsPlatform } from '../../shared/platform'
import type {
  AppSettings,
  AttachedCalendarEventRef,
  BoardSnapshot,
  CachedSummary,
  CalendarEventAutomation,
  CalendarEventItem,
  DashboardSubtaskRow,
  GanttRow,
  SessionRuntimeState,
  SessionStatus,
  TaskPriority,
  TaskSourceKind,
  TriageQueueItem
} from '../../shared/types'
import { AppSidebar, type AppSection } from './components/AppSidebar'
import { AutomationView } from './components/AutomationView'
import { BindSessionModal, type BindModalMode } from './components/BindSessionModal'
import { CalendarPullConfirmModal } from './components/CalendarPullConfirmModal'
import { CalendarView } from './components/CalendarView'
import { getAppModalState } from './utils/dialog-focus'
import { watchDesktopClock } from './utils/desktop-clock'
import { calendarPeriodForGantt, computeCalendarRange, type CalendarPeriod } from './utils/calendar-range'
import { customTimeWindow, shiftTimeRange, type TimeRange } from './utils/time-range'
import { DashboardView } from './components/DashboardView'
import { GanttBoard, type GanttViewport } from './components/GanttBoard'
import { SettingsModal } from './components/SettingsModal'
import { useWorkspaceGuide } from './components/useWorkspaceGuide'
import { TaskRightPanel } from './components/TaskRightPanel'
import { TopToolbar } from './components/TopToolbar'
import {
  ALL_PRIORITY_VALUES,
  ALL_SOURCE_VALUES,
  ALL_STATUS_VALUES,
  ALL_TOOL_VALUES,
  collectBoardTagOptions,
  filterTasks,
  findCalendarJumpRow,
  type CalendarJumpTarget,
  type TaskSortBy,
  type ToolOption
} from './utils/task-filters'
import { useAutomationStore } from './stores/automation-store'
import { useBoardStore } from './stores/board-store'
import { useCalendarStore } from './stores/calendar-store'
import { MAX_CHAT_ATTACHMENTS, useChatStore } from './stores/chat-store'
import { useSettingsStore } from './stores/settings-store'
import { useAppBootstrap } from './stores/useAppBootstrap'
import {
  executeRowCompletionToggle,
  resolveCalendarEventCompletionControl
} from './utils/gantt-completion'
import { formatIpcError } from './utils/ipc-error'
import { applySessionUpdate } from './utils/session-update'
import {
  computeTimeWindow,
  endJumpTimestamp,
  focusDay,
  formatDateTimeShort,
  ganttViewForSelection,
  rangeScale,
  shiftAnchorDate,
  type ZoomScale
} from './utils/gantt-math'
import { findDashboardJumpRow } from './utils/dashboard-subtasks'
import {
  findMatchingTriageItem,
  findRowAutomation,
  isTerminalTaskCardState,
  reconcileOpenTaskCards,
  resolveLiveRowStatusByEventId,
  resolveTaskCardLifecycleState,
  resolveTaskCardLinkTarget,
  resolveTriageEntryKey
} from './utils/task-card-lifecycle'

interface ToastMessage {
  id: number
  message: string
  type: 'info' | 'success' | 'error'
}

const SECTION_STORAGE_KEY = 'calcode.active-section'
const SIDEBAR_COLLAPSED_KEY = 'calcode.sidebar-collapsed'

interface CalendarSubsessionTarget extends CalendarJumpTarget {
  sessionId: string | null
  tool: string | null
}

function findCalendarSubsessionRow(
  rows: readonly GanttRow[],
  target: CalendarSubsessionTarget
): GanttRow | null {
  if (target.sessionId) {
    const bySession = rows.find(
      (row) => row.sessionId === target.sessionId && (!target.tool || row.tool === target.tool)
    )
    if (bySession) return bySession
  }
  const eventRows = rows.filter((row) =>
    row.plannedBlocks.some((block) => block.eventId === target.eventId)
  )
  if (eventRows.length > 0) {
    return eventRows.find((row) => Boolean(row.sessionId)) ?? eventRows[0]
  }
  return findCalendarJumpRow(rows, target) ?? null
}

// Keep about 880px for a seven-column week after the sidebar and assistant.
function sidebarRoom(width: number) {
  return width >= 880 + 240 ? 'wide' : width >= 880 + 144 ? 'standard' : 'tight'
}

export function App() {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const locale = getLocale()
  const [activeSection, setActiveSection] = useState<AppSection>(() => {
    try {
      const saved = localStorage.getItem(SECTION_STORAGE_KEY)
      if (
        saved === 'calendar' ||
        saved === 'tasks' ||
        saved === 'dashboard' ||
        saved === 'automation'
      ) {
        return saved
      }
    } catch {
      // Ignore storage error
    }
    return 'tasks'
  })
  const workspaceSection = useRef<'tasks'|'calendar'>('tasks')
  if (activeSection === 'calendar' || activeSection === 'tasks') workspaceSection.current = activeSection
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) !== 'false'
    } catch {
      return false
    }
  })
  const [isAssistantOpen, setAssistantOpen] = useState(true)
  useEffect(() => {
    useChatStore.getState().setAssistantOpen(isAssistantOpen)
  }, [isAssistantOpen])
  useEffect(() => {
    return useChatStore.subscribe((state, prev) => {
      if (state.isAssistantOpen !== prev.isAssistantOpen) {
        setAssistantOpen(state.isAssistantOpen)
      }
    })
  }, [])

  const calendarAnchor = useCalendarStore((s) => s.anchor)
  const calendarPeriod = useCalendarStore((s) => s.period)
  const navigateCalendar = useCalendarStore((s) => s.navigateCalendar)
  const hasPendingCalendarRange = useRef(false)
  const handleCalendarNavigation = useCallback((anchor: number, period: CalendarPeriod) => {
    navigateCalendar(anchor, period)
    hasPendingCalendarRange.current = true
  }, [navigateCalendar])
  const calendarRange = useMemo(
    () => computeCalendarRange(calendarAnchor, calendarPeriod),
    [calendarAnchor, calendarPeriod, locale]
  )
  const [createOnOpen,setCreateOnOpen] = useState(false)
  const [calendarSlot, setCalendarSlot] = useState<HTMLDivElement | null>(null)
  const center = useRef<HTMLDivElement>(null)
  const ganttViewport = useRef<GanttViewport | null>(null)
  const [room, setRoom] = useState(() => sidebarRoom(window.innerWidth))
  useLayoutEffect(() => {
    const pane = center.current
    if (!pane) return
    // Its right edge accounts for the assistant, independent of left sidebar animations.
    const measure = () => setRoom(sidebarRoom(Math.round(pane.getBoundingClientRect().right)))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(pane)
    return () => observer.disconnect()
  }, [])
  const timeline = activeSection === 'calendar' || activeSection === 'tasks'
  const autoCollapse = isAssistantOpen && room === 'tight'
  const [showCompactLabels, setShowCompactLabels] = useState(false)
  useEffect(() => {
    if (!autoCollapse) setShowCompactLabels(false)
  }, [autoCollapse])
  const isCollapsed = autoCollapse ? !showCompactLabels : sidebarCollapsed
  const showMonth = timeline && !isCollapsed && room === 'wide' &&
    (activeSection === 'tasks' || calendarRange.mode !== 'month')

  const calendarRefreshTick = useCalendarStore((s) => s.calendarRefreshTick)
  const bumpCalendarRefresh = useCalendarStore((s) => s.bumpCalendarRefresh)
  const automationActionCount = useAutomationStore((s) => s.automationActionCount)
  // Keep the first Calendar visit's sync decision while switching pages.
  const calendarPullDecision = useCalendarStore((s) => s.calendarPullDecision)
  const setCalendarPullDecision = useCalendarStore((s) => s.setCalendarPullDecision)

  const period = useCalendarStore((s) => s.ganttPeriod)
  const setPeriod = useCalendarStore((s) => s.setGanttPeriod)
  const anchorDate = useCalendarStore((s) => s.ganttAnchorDate)
  const setAnchorDate = useCalendarStore((s) => s.setGanttAnchorDate)
  const customRange = typeof period === 'string' ? null : period
  const scale = typeof period === 'string' ? period : rangeScale(period)
  const [nowMs, setNowMs] = useState(Date.now)

  const rows = useBoardStore((s) => s.rows)
  const setRows = useBoardStore((s) => s.setRows)
  const visibleRows = useRef(rows)
  visibleRows.current = rows
  const warnings = useBoardStore((s) => s.warnings)
  const lastSyncedAt = useBoardStore((s) => s.lastSyncedAt)
  const isLoading = useBoardStore((s) => s.isLoading)
  const setIsLoading = useBoardStore((s) => s.setLoading)
  const isRefreshing = useBoardStore((s) => s.isRefreshing)
  const setIsRefreshing = useBoardStore((s) => s.setRefreshing)
  const boardError = useBoardStore((s) => s.boardError)
  const setBoardError = useBoardStore((s) => s.setBoardError)

  const toolFilter = useBoardStore((s) => s.toolFilter)
  const statusFilter = useBoardStore((s) => s.statusFilter)
  const priorityFilter = useBoardStore((s) => s.priorityFilter)
  const sourceFilter = useBoardStore((s) => s.sourceFilter)
  const tagFilter = useBoardStore((s) => s.tagFilter)
  const taskSearchQuery = useBoardStore((s) => s.taskSearchQuery)
  const taskSortBy = useBoardStore((s) => s.taskSortBy)
  const setBoardFilters = useBoardStore((s) => s.setFilters)
  const revealRowInFilters = useBoardStore((s) => s.revealRowInFilters)
  const applyBoardSnapshot = useBoardStore((s) => s.applySnapshot)

  const setToolFilter = useCallback((tools: ToolOption[]) => setBoardFilters({ toolFilter: tools }), [setBoardFilters])
  const setStatusFilter = useCallback((statuses: SessionStatus[]) => setBoardFilters({ statusFilter: statuses }), [setBoardFilters])
  const setPriorityFilter = useCallback((priorities: TaskPriority[]) => setBoardFilters({ priorityFilter: priorities }), [setBoardFilters])
  const setSourceFilter = useCallback((sources: TaskSourceKind[]) => setBoardFilters({ sourceFilter: sources }), [setBoardFilters])
  const setTagFilter = useCallback((tags: string[]) => setBoardFilters({ tagFilter: tags }), [setBoardFilters])
  const setTaskSearchQuery = useCallback((q: string) => setBoardFilters({ taskSearchQuery: q }), [setBoardFilters])
  const setTaskSortBy = useCallback((sort: TaskSortBy) => setBoardFilters({ taskSortBy: sort }), [setBoardFilters])

  const [pendingCompletionId, setPendingCompletionId] = useState<string | null>(null)
  const completing = useRef(false)

  const openTaskTabIds = useChatStore((s) => s.openTaskTabIds)
  const activeTaskTabId = useChatStore((s) => s.activeTaskTabId)
  const inspectedClosedTabIds = useChatStore((s) => s.inspectedClosedTabIds)
  const setActiveTaskTabId = useChatStore((s) => s.setActiveTaskTabId)
  const openTaskTab = useChatStore((s) => s.openTaskTab)
  const closeTaskTab = useChatStore((s) => s.closeTaskTab)
  const reconcileTaskTabs = useChatStore((s) => s.reconcileTaskTabs)

  const triageItems = useAutomationStore((s) => s.triageItems)
  const setTriageItems = useAutomationStore((s) => s.setTriageItems)
  const triageItemsRef = useRef(triageItems)
  triageItemsRef.current = triageItems
  const triageJumpTarget = useRef<string | null>(null)

  const attachedChatRows = useChatStore((s) => s.attachedChatRows)
  const attachedChatEvents = useChatStore((s) => s.attachedChatEvents)
  const chatDraftInjection = useChatStore((s) => s.chatDraftInjection)
  const storeAttachRow = useChatStore((s) => s.attachRow)
  const storeAttachEvent = useChatStore((s) => s.attachEvent)
  const handleRemoveAttachedRow = useChatStore((s) => s.removeAttachedRow)
  const handleRemoveAttachedEvent = useChatStore((s) => s.removeAttachedEvent)
  const handleClearChatAttachments = useChatStore((s) => s.clearChatAttachments)
  const handleRestoreChatAttachments = useChatStore((s) => s.restoreChatAttachments)
  const storeInjectDraft = useChatStore((s) => s.injectDraft)
  const handleDraftInjectionConsumed = useChatStore((s) => s.clearDraftInjection)

  const [bindModalState, setBindModalState] = useState<{
    row: GanttRow
    mode: BindModalMode
  } | null>(null)
  const isSettingsOpen = useSettingsStore((s) => s.isSettingsOpen)
  const settingsInitialSection = useSettingsStore((s) => s.initialSection)
  const openSettings = useSettingsStore((s) => s.openSettings)
  const closeSettings = useSettingsStore((s) => s.closeSettings)

  const [toast, setToast] = useState<ToastMessage | null>(null)

  const requestSeq = useRef(0)
  const dashboardTarget = useRef<DashboardSubtaskRow | null>(null)
  const calendarJumpTarget = useRef<CalendarJumpTarget | null>(null)
  const calendarSessionTarget = useRef<CalendarSubsessionTarget | null>(null)
  const calendarFocusTarget = useCalendarStore((s) => s.focusTarget)
  const setCalendarFocusTarget = useCalendarStore((s) => s.setFocusTarget)
  const [ganttFocusTarget, setGanttFocusTarget] = useState<{
    rowId: string
    timeMs: number | null
    nonce: number
  } | null>(null)
  const focusNonceRef = useRef(0)
  const openTaskRowCacheRef = useRef<Map<string, GanttRow>>(new Map())
  const automationsByEventIdRef = useRef<ReadonlyMap<string, WorkTask>>(new Map())
  const triageByRowIdRef = useRef<ReadonlyMap<string, TriageQueueItem>>(new Map())
  const boardRevision = useBoardStore((s) => s.boardRevision)
  const invalidateBoard = useBoardStore((s) => s.invalidateBoard)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const timeWindow = useMemo(
    () => customRange ? customTimeWindow(customRange) : computeTimeWindow(anchorDate, scale),
    [anchorDate, scale, customRange, locale]
  )

  const showToast = useCallback(
    (message: string, type: 'info' | 'success' | 'error' = 'info') => {
      const id = Date.now()
      setToast({ id, message, type })
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current)
      }
      toastTimerRef.current = setTimeout(() => {
        setToast((prev) => (prev?.id === id ? null : prev))
      }, 3200)
    },
    []
  )

  const handleSelectRow = useCallback((row: GanttRow) => {
    openTaskRowCacheRef.current.set(row.rowId, row)
    const automation = findRowAutomation(row, automationsByEventIdRef.current)
    const triage = triageByRowIdRef.current.get(row.rowId) ?? null
    const state = resolveTaskCardLifecycleState(row, automation, triage)
    openTaskTab(row.rowId, undefined, { allowClosedInspection: isTerminalTaskCardState(state) })
    setAssistantOpen(true)
  }, [openTaskTab, setAssistantOpen])

  const handleToggleCompletion = useCallback(async (row: GanttRow) => {
    if (completing.current) return
    completing.current = true
    try {
      const outcome = await executeRowCompletionToggle(row, {
        setGanttCompletion: input => window.api.setGanttCompletion(input),
        confirmQuestioning: message => window.confirm(message),
        updateRows: (updater) => {
          setRows(updater)
          setCalendarBoardRows(updater)
        },
        showToast,
        invalidateBoard,
        setPendingCompletionId
      })
      if (outcome.kind === 'completed' || outcome.kind === 'reopened') {
        bumpCalendarRefresh()
      }
    } finally {
      completing.current = false
    }
  }, [bumpCalendarRefresh, invalidateBoard, setRows, showToast])

  const applySnapshot = useCallback((snapshot: BoardSnapshot) => {
    applyBoardSnapshot(snapshot)
    const target = dashboardTarget.current
    if (target) {
      dashboardTarget.current = null
      const match = findDashboardJumpRow(snapshot.rows, target)
      if (match) {
        handleSelectRow(match)
        revealRowInFilters(match)
      } else {
        showToast(t('当前时段未找到对应任务，请刷新会话'))
      }
    }
    const calTarget = calendarJumpTarget.current
    if (calTarget) {
      calendarJumpTarget.current = null
      const match = calTarget.exact
        ? snapshot.rows.find(row => row.plannedBlocks.some(block => block.eventId === calTarget.eventId))
        : findCalendarJumpRow(snapshot.rows, calTarget)
      if (match) {
        handleSelectRow(match)
        revealRowInFilters(match)
      } else {
        showToast(t('已切换到当天甘特图，未找到该日程对应的任务行'), 'info')
      }
    }
    const calSessionTarget = calendarSessionTarget.current
    if (calSessionTarget) {
      calendarSessionTarget.current = null
      const match = findCalendarSubsessionRow(snapshot.rows, calSessionTarget)
      if (match) {
        handleSelectRow(match)
      } else {
        showToast(t('未找到该日程关联的子会话'), 'info')
      }
    }
    const triageTargetRowId = triageJumpTarget.current
    if (triageTargetRowId) {
      triageJumpTarget.current = null
      const match =
        snapshot.rows.find((row) => row.rowId === triageTargetRowId) ??
        snapshot.rows.find(
          (row) => row.tool && row.sessionId && `${row.tool}:${row.sessionId}` === triageTargetRowId
        )
      if (match) {
        handleSelectRow(match)
        revealRowInFilters(match)
      }
    }
  }, [applyBoardSnapshot, handleSelectRow, revealRowInFilters, showToast])

  const timeWindowRef = useRef(timeWindow)
  timeWindowRef.current = timeWindow

  // Keep the current board mounted (dimmed/inert via isLoading) while fetching a new date
  // window instead of synchronously wiping rows and tearing down observers on every click.
  useLayoutEffect(() => {
    setBoardError(null)
    setIsLoading(true)
  }, [timeWindow.rangeStart, timeWindow.rangeEnd, setBoardError, setIsLoading])

  useAppBootstrap({
    getTimeWindow: () => timeWindowRef.current,
    onBoardSnapshot: applySnapshot
  })

  const loadBoard = useCallback(
    async (refresh = false) => {
      const seq = ++requestSeq.current
      setIsRefreshing(refresh)
      setIsLoading(!refresh)
      try {
        const read = refresh ? window.api.refreshSessions : window.api.getBoard
        const snapshot = await read(timeWindow.rangeStart, timeWindow.rangeEnd)
        if (seq === requestSeq.current) applySnapshot(snapshot)
      } catch (err) {
        if (seq === requestSeq.current) {
          dashboardTarget.current = null
          calendarJumpTarget.current = null
          calendarSessionTarget.current = null
          triageJumpTarget.current = null
          const action = refresh ? t('刷新会话') : t('加载看板')
          const message = t('{0}失败：{1}', action, err instanceof Error ? err.message : String(err))
          setBoardError(message)
          if (visibleRows.current.length) showToast(message, 'error')
        }
      } finally {
        if (seq === requestSeq.current) {
          setIsLoading(false)
          setIsRefreshing(false)
        }
      }
    },
    [applySnapshot, setBoardError, setIsLoading, setIsRefreshing, showToast, timeWindow.rangeStart, timeWindow.rangeEnd]
  )

  useLayoutEffect(() => {
    // Coalesce rapid date changes and StrictMode's initial effect replay.
    const timer = setTimeout(() => void loadBoard(), 0)
    return () => {
      clearTimeout(timer)
      requestSeq.current++
    }
  }, [loadBoard, boardRevision])

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
  }, [])

  const minuteNowMs = Math.floor(nowMs / 60_000) * 60_000
  useChiefOfStaffNudges(minuteNowMs, showToast)
  useEffect(() => watchDesktopClock(setNowMs), [])

  const boardTagOptions = useMemo(
    () => collectBoardTagOptions(rows, t('无标签'), t('未命名标签')),
    [rows, locale]
  )

  const { filteredRows, toolCounts, statusCounts, priorityCounts, sourceCounts, tagCounts } = useMemo(
    () => filterTasks(rows, toolFilter, statusFilter, priorityFilter, sourceFilter, taskSearchQuery, tagFilter),
    [rows, toolFilter, statusFilter, priorityFilter, sourceFilter, taskSearchQuery, tagFilter]
  )
  const clearFilters = useCallback(() => {
    setBoardFilters({
      toolFilter: [...ALL_TOOL_VALUES],
      statusFilter: [...ALL_STATUS_VALUES],
      priorityFilter: [...ALL_PRIORITY_VALUES],
      sourceFilter: [...ALL_SOURCE_VALUES],
      tagFilter: [],
      taskSearchQuery: '',
      taskSortBy: 'default'
    })
  }, [setBoardFilters])

  const openTaskTabs = useMemo(() => {
    const byId = new Map(rows.map((r) => [r.rowId, r]))
    const openSet = new Set(openTaskTabIds)
    const cache = openTaskRowCacheRef.current
    for (const key of Array.from(cache.keys())) {
      if (!openSet.has(key)) cache.delete(key)
    }
    const resolved: GanttRow[] = []
    for (const id of openTaskTabIds) {
      const live = byId.get(id)
      if (live) {
        cache.set(id, live)
        resolved.push(live)
      } else {
        const cached = cache.get(id)
        if (cached) resolved.push(cached)
      }
    }
    return resolved
  }, [openTaskTabIds, rows])

  const effectiveActiveTaskTabId = useMemo(() => {
    if (activeTaskTabId === 'main') return 'main'
    if (openTaskTabs.some((r) => r.rowId === activeTaskTabId)) {
      return activeTaskTabId
    }
    return 'main'
  }, [activeTaskTabId, openTaskTabs])

  const selectedRowId =
    isAssistantOpen && effectiveActiveTaskTabId !== 'main'
      ? effectiveActiveTaskTabId
      : null

  const activeTaskEventIds = useMemo(() => {
    if (!isAssistantOpen || effectiveActiveTaskTabId === 'main') return new Set<string>()
    const activeRow = openTaskTabs.find((r) => r.rowId === effectiveActiveTaskTabId)
    return new Set(activeRow?.plannedBlocks.map((b) => b.eventId) ?? [])
  }, [effectiveActiveTaskTabId, isAssistantOpen, openTaskTabs])

  const workbench = useWorkbench(boardRevision, calendarRefreshTick, triageItems, rows, minuteNowMs, showToast,
    useCallback(() => {
      setActiveTaskTabId('main')
      setAssistantOpen(true)
    }, [setActiveTaskTabId]))

  const [calendarBoardRows, setCalendarBoardRows] = useState<GanttRow[]>([])
  const calendarBoardReqSeqRef = useRef(0)
  const calendarCoveredByGantt =
    calendarRange.startAt >= timeWindow.rangeStart &&
    calendarRange.endAt <= timeWindow.rangeEnd

  useEffect(() => {
    if (activeSection !== 'calendar' || calendarCoveredByGantt) return
    const seq = ++calendarBoardReqSeqRef.current
    const timer = setTimeout(() => {
      void window.api
        .getBoard(calendarRange.startAt, calendarRange.endAt, { background: true })
        .then((snapshot) => {
          if (seq === calendarBoardReqSeqRef.current) {
            setCalendarBoardRows(snapshot.rows)
          }
        })
        .catch(() => undefined)
    }, 0)
    return () => {
      clearTimeout(timer)
      calendarBoardReqSeqRef.current++
    }
  }, [
    activeSection,
    calendarCoveredByGantt,
    calendarRange.startAt,
    calendarRange.endAt,
    boardRevision,
    calendarRefreshTick
  ])

  useEffect(() => {
    if (activeSection !== 'calendar' || calendarCoveredByGantt) return
    const unsub = window.api.onSessionUpdated?.((state: SessionRuntimeState) => {
      setCalendarBoardRows((prev) => (prev.length ? applySessionUpdate(prev, state) : prev))
    })
    return () => {
      unsub?.()
    }
  }, [activeSection, calendarCoveredByGantt])

  const calendarEffectiveRows = useMemo(() => {
    if (calendarCoveredByGantt || calendarBoardRows.length === 0) return rows
    const byRowId = new Map<string, GanttRow>()
    for (const row of calendarBoardRows) byRowId.set(row.rowId, row)
    // Foreground Gantt rows receive direct watcher updates and always take priority.
    for (const row of rows) byRowId.set(row.rowId, row)
    return Array.from(byRowId.values())
  }, [calendarBoardRows, calendarCoveredByGantt, rows])

  const triageCategoryByEventId = useMemo(() => {
    const map = new Map<string, TriageQueueItem['category']>()
    const priority: Record<TriageQueueItem['category'], number> = {
      error: 7,
      interrupted: 6,
      questioning: 5,
      waiting_human: 5,
      ready_review: 4,
      answered: 3,
      missed: 2
    }
    const setIfHigher = (eventId: string | null | undefined, category: TriageQueueItem['category']) => {
      if (!eventId) return
      const prev = map.get(eventId)
      if (!prev || priority[category] > priority[prev]) {
        map.set(eventId, category)
      }
    }
    const rowsById = new Map(calendarEffectiveRows.map((row) => [row.rowId, row]))
    for (const entry of workbench.agenda.attention) {
      const item = entry.item
      if (!item) continue
      setIfHigher(item.eventId, item.category)
      setIfHigher(item.automation?.eventId, item.category)
      const matchedRow = rowsById.get(item.rowId)
      if (matchedRow) {
        for (const block of matchedRow.plannedBlocks) {
          setIfHigher(block.eventId, item.category)
        }
      }
    }
    return map
  }, [calendarEffectiveRows, workbench.agenda.attention])

  const liveRowStatusByEventId = useMemo(
    () => resolveLiveRowStatusByEventId(calendarEffectiveRows, workbench.byRow),
    [calendarEffectiveRows, workbench.byRow]
  )

  const boardRowsByEventId = useMemo(() => {
    const map = new Map<string, GanttRow[]>()
    for (const row of calendarEffectiveRows) {
      for (const block of row.plannedBlocks) {
        const list = map.get(block.eventId)
        if (list) list.push(row)
        else map.set(block.eventId, [row])
      }
    }
    return map
  }, [calendarEffectiveRows])

  const handleToggleCalendarEventCompletion = useCallback(
    async (
      event: CalendarEventItem,
      options: {
        automation?: CalendarEventAutomation | null
        completedManualEventIds?: ReadonlySet<string>
      } = {}
    ) => {
      const matchedRows = boardRowsByEventId.get(event.eventId) ?? []
      const liveRowStatus = liveRowStatusByEventId.get(event.eventId) ?? null
      const control = resolveCalendarEventCompletionControl({
        event,
        automation: options.automation,
        completedManualEventIds: options.completedManualEventIds,
        liveRowStatus,
        matchedRows,
        triageCategory: triageCategoryByEventId.get(event.eventId) ?? null,
        triageByRowId: workbench.byRow
      })
      if (!control.visible) return

      if (control.matchedSingleRow) {
        await handleToggleCompletion(control.matchedSingleRow)
        return
      }

      if (completing.current) return
      const nextCompleted = !control.completed
      if (nextCompleted && control.needsQuestioningConfirm) {
        const confirmMessage = [
          t('将这条任务标记为完成？'),
          [event.projectName, formatDateTimeShort(event.startAt)].filter(Boolean).join(' · '),
          `「${event.title.replace(/\s+/g, ' ').slice(0, 90)}」`,
          t('智能体正在等待你的答复。')
        ]
          .filter(Boolean)
          .join('\n')
        if (!window.confirm(confirmMessage)) return
      }

      completing.current = true
      try {
        const taskKey = matchedRows[0]?.taskKey
        const res = await window.api.setSubtaskCompletion({
          ...(taskKey ? { taskKey } : {}),
          eventId: event.eventId,
          completed: nextCompleted
        })
        if (!res.ok) {
          showToast(
            res.error || t('任务状态更新失败'),
            res.status === 'running' ? 'info' : 'error'
          )
          return
        }
        if (taskKey && (!nextCompleted || res.status === 'completed')) {
          const patchRows = (items: GanttRow[]) =>
            items.map((item) => {
              if (item.taskKey !== taskKey) return item
              if (nextCompleted) {
                return { ...item, completion: 'local' as const, status: 'completed' as const }
              }
              return {
                ...item,
                completion: undefined,
                status: (item.tool === null && item.sessionId === null ? 'unlinked' : 'answered') as SessionStatus
              }
            })
          setRows(patchRows)
          setCalendarBoardRows(patchRows)
        }
        showToast(
          nextCompleted
            ? res.status === 'partial'
              ? t('部分会话已标记完成，仍有运行中或未完成会话')
              : t('已标记完成')
            : t('已重新打开任务'),
          res.status === 'partial' ? 'info' : 'success'
        )
        invalidateBoard()
        bumpCalendarRefresh()
      } catch (err) {
        showToast(formatIpcError(err, t('任务状态更新失败')), 'error')
      } finally {
        completing.current = false
      }
    },
    [
      boardRowsByEventId,
      bumpCalendarRefresh,
      handleToggleCompletion,
      invalidateBoard,
      liveRowStatusByEventId,
      setRows,
      showToast,
      triageCategoryByEventId,
      workbench.byRow
    ]
  )

  const automationsByEventId = useMemo(
    () => new Map(workbench.snapshot.tasks.map((task) => [task.eventId, task])),
    [workbench.snapshot.tasks]
  )
  automationsByEventIdRef.current = automationsByEventId
  triageByRowIdRef.current = workbench.byRow

  const [focusedMainLink, setFocusedMainLink] = useState<{
    rowId: string | null
    eventId: string | null
  } | null>(null)

  useEffect(() => {
    if (openTaskTabIds.length === 0) return
    const rowsById = new Map<string, GanttRow>()
    for (const tab of openTaskTabs) rowsById.set(tab.rowId, tab)
    for (const row of rows) rowsById.set(row.rowId, row)
    const result = reconcileOpenTaskCards({
      openTaskTabIds,
      activeTaskTabId,
      rowsById,
      automationsByEventId,
      triageByRowId: workbench.byRow,
      inspectedClosedTabIds: new Set(inspectedClosedTabIds)
    })
    if (result.changed) {
      reconcileTaskTabs(result)
    }
  }, [
    activeTaskTabId,
    automationsByEventId,
    inspectedClosedTabIds,
    openTaskTabIds,
    openTaskTabs,
    reconcileTaskTabs,
    rows,
    workbench.byRow
  ])
  useEffect(() => {
    if (chatDraftInjection) workbench.open('main')
  }, [chatDraftInjection, workbench.open])
  const isMainChatActive = isAssistantOpen && effectiveActiveTaskTabId === 'main'

  // Keep attached row snapshots fresh whenever the board reloads, without dropping chips across date/page switches
  const resolvedAttachedChatRows = useMemo(() => {
    const byId = new Map(rows.map((r) => [r.rowId, r]))
    return attachedChatRows.map((r) => byId.get(r.rowId) ?? r)
  }, [attachedChatRows, rows])

  const attachedRowIdSet = useMemo(
    () => new Set(resolvedAttachedChatRows.map((r) => r.rowId)),
    [resolvedAttachedChatRows]
  )

  const attachedEventIdSet = useMemo(
    () => new Set(attachedChatEvents.map((e) => e.eventId)),
    [attachedChatEvents]
  )

  const findRowForEvent = useCallback(
    (eventId: string | null | undefined) =>
      eventId
        ? visibleRows.current.find((r) => r.plannedBlocks.some((b) => b.eventId === eventId)) ?? null
        : null,
    []
  )

  const focusCalendarEvent = useCallback(
    (eventId: string | null, startAt: number, options?: { clearSelection?: boolean }) => {
      if (
        !options?.clearSelection &&
        (startAt < calendarRange.startAt || startAt >= calendarRange.endAt)
      ) {
        const nextPeriod: CalendarPeriod =
          typeof calendarPeriod === 'string' ? calendarPeriod : 'day'
        navigateCalendar(startAt, nextPeriod, undefined, { persist: false })
        hasPendingCalendarRange.current = false
      }
      focusNonceRef.current += 1
      setCalendarFocusTarget({
        eventId,
        startAt,
        nonce: focusNonceRef.current,
        ...(options?.clearSelection ? { clearSelection: true } : {})
      })
    },
    [calendarPeriod, calendarRange.endAt, calendarRange.startAt, navigateCalendar, setCalendarFocusTarget]
  )

  const syncTriageSelectionForTarget = useCallback(
    (target: { eventId?: string | null; rowId?: string | null }) => {
      if (triageItemsRef.current.length === 0) return
      const rowId = target.rowId ?? findRowForEvent(target.eventId)?.rowId ?? null
      const eventId =
        target.eventId ??
        visibleRows.current.find((r) => r.rowId === rowId)?.plannedBlocks[0]?.eventId ??
        null
      const matched = findMatchingTriageItem(triageItemsRef.current, { eventId, rowId })
      if (!matched) {
        workbench.setTriageExpanded(false)
        return
      }
      if (workbench.triageTagId && matched.tagId !== workbench.triageTagId) {
        workbench.setTriageTagId(null)
      }
      workbench.setEntryId(resolveTriageEntryKey(matched))
      workbench.setTriageExpanded(true)
    },
    [
      findRowForEvent,
      workbench.setEntryId,
      workbench.setTriageExpanded,
      workbench.setTriageTagId,
      workbench.triageTagId
    ]
  )

  const handleAttachRowToChat = useCallback(
    (row: GanttRow, options?: { openMainChat?: boolean; toggle?: boolean }) => {
      const isRemoving = Boolean(options?.toggle && attachedRowIdSet.has(row.rowId))
      const { capped } = storeAttachRow(row, options)
      if (!isRemoving) {
        const primaryBlock = row.plannedBlocks[0] ?? null
        setFocusedMainLink({ rowId: row.rowId, eventId: primaryBlock?.eventId ?? null })
        syncTriageSelectionForTarget({ rowId: row.rowId, eventId: primaryBlock?.eventId ?? null })
        if (primaryBlock) focusCalendarEvent(primaryBlock.eventId, primaryBlock.startAt)
      }
      if (capped) {
        showToast(t('最多同时引入 {0} 项任务或日程', MAX_CHAT_ATTACHMENTS), 'info')
        return
      }
      if (options?.openMainChat) workbench.open('main')
    },
    [
      attachedRowIdSet,
      focusCalendarEvent,
      showToast,
      storeAttachRow,
      syncTriageSelectionForTarget,
      workbench.open
    ]
  )

  const handleAttachEventToChat = useCallback(
    (ev: CalendarEventItem, options?: { openMainChat?: boolean; toggle?: boolean }) => {
      const isRemoving = Boolean(options?.toggle && attachedEventIdSet.has(ev.eventId))
      const { capped } = storeAttachEvent(ev, options)
      if (!isRemoving) {
        const matchedRow = findRowForEvent(ev.eventId)
        setFocusedMainLink({ rowId: matchedRow?.rowId ?? null, eventId: ev.eventId })
        syncTriageSelectionForTarget({ eventId: ev.eventId, rowId: matchedRow?.rowId ?? null })
        if (matchedRow) {
          focusNonceRef.current += 1
          setGanttFocusTarget({
            rowId: matchedRow.rowId,
            timeMs: ev.startAt,
            nonce: focusNonceRef.current
          })
        }
      }
      if (capped) {
        showToast(t('最多同时引入 {0} 项任务或日程', MAX_CHAT_ATTACHMENTS), 'info')
        return
      }
      if (options?.openMainChat) workbench.open('main')
    },
    [
      attachedEventIdSet,
      findRowForEvent,
      showToast,
      storeAttachEvent,
      syncTriageSelectionForTarget,
      workbench.open
    ]
  )

  const refreshTriageQueue = useCallback(() => {
    void window.api
      .listTriageQueue?.()
      .then((list) => setTriageItems(list))
      .catch(() => {
        // Ignore triage refresh failure
      })
  }, [])

  useEffect(() => {
    refreshTriageQueue()
    const unsub = window.api.onTriageUpdated?.(() => {
      refreshTriageQueue()
    })
    return () => unsub?.()
  }, [refreshTriageQueue, locale])

  const handleToggleAttachRow = useCallback(
    (row: GanttRow) => handleAttachRowToChat(row, { toggle: true }),
    [handleAttachRowToChat]
  )

  const openTaskTabsRef = useRef(openTaskTabs)
  openTaskTabsRef.current = openTaskTabs
  const filteredRowsRef = useRef(filteredRows)
  filteredRowsRef.current = filteredRows

  const focusRowInLeftViews = useCallback(
    (row: GanttRow) => {
      const linkTarget = resolveTaskCardLinkTarget(row, calendarRange, timeWindow)

      if (!filteredRowsRef.current.some((r) => r.rowId === row.rowId)) {
        revealRowInFilters(row)
      }
      if (linkTarget.ganttNeedsNavigation && linkTarget.ganttFocusTimeMs !== null) {
        if (customRange) setPeriod('day')
        setAnchorDate(linkTarget.ganttFocusTimeMs)
      }
      focusNonceRef.current += 1
      setGanttFocusTarget({
        rowId: row.rowId,
        timeMs: linkTarget.ganttFocusTimeMs,
        nonce: focusNonceRef.current
      })

      if (linkTarget.calendarEventId && linkTarget.calendarStartAt !== null) {
        focusCalendarEvent(linkTarget.calendarEventId, linkTarget.calendarStartAt)
      }
    },
    [
      calendarRange,
      customRange,
      focusCalendarEvent,
      revealRowInFilters,
      setAnchorDate,
      setPeriod,
      timeWindow
    ]
  )

  const handleFocusTriageItem = useCallback(
    (item: TriageQueueItem) => {
      const matchedRow =
        visibleRows.current.find((r) => r.rowId === item.rowId) ?? findRowForEvent(item.eventId)
      const linkedEventId =
        item.eventId ??
        item.automation?.eventId ??
        matchedRow?.plannedBlocks[0]?.eventId ??
        null
      setFocusedMainLink({
        rowId: matchedRow?.rowId ?? item.rowId ?? null,
        eventId: linkedEventId
      })
      if (matchedRow) {
        focusRowInLeftViews(matchedRow)
      } else if (linkedEventId) {
        focusCalendarEvent(linkedEventId, item.startAt ?? item.waitingSinceAt ?? Date.now())
      }
    },
    [findRowForEvent, focusCalendarEvent, focusRowInLeftViews]
  )

  const handleFocusAttachedRow = useCallback(
    (row: GanttRow) => {
      const liveRow = visibleRows.current.find((r) => r.rowId === row.rowId) ?? row
      const primaryEventId = liveRow.plannedBlocks[0]?.eventId ?? null
      setFocusedMainLink({ rowId: liveRow.rowId, eventId: primaryEventId })
      syncTriageSelectionForTarget({ rowId: liveRow.rowId, eventId: primaryEventId })
      focusRowInLeftViews(liveRow)
    },
    [focusRowInLeftViews, syncTriageSelectionForTarget]
  )

  const handleFocusAttachedEvent = useCallback(
    (ev: AttachedCalendarEventRef) => {
      const matchedRow = findRowForEvent(ev.eventId)
      setFocusedMainLink({ rowId: matchedRow?.rowId ?? null, eventId: ev.eventId })
      syncTriageSelectionForTarget({ eventId: ev.eventId, rowId: matchedRow?.rowId ?? null })
      if (matchedRow) {
        focusRowInLeftViews(matchedRow)
      } else {
        focusCalendarEvent(ev.eventId, ev.startAt)
      }
    },
    [findRowForEvent, focusCalendarEvent, focusRowInLeftViews, syncTriageSelectionForTarget]
  )

  const effectiveFocusedAttachmentRowId =
    focusedMainLink?.rowId ??
    (isMainChatActive && workbench.triageExpanded ? workbench.selected?.item?.rowId ?? null : null)
  const effectiveFocusedAttachmentEventId =
    focusedMainLink?.eventId ??
    (isMainChatActive && workbench.triageExpanded
      ? workbench.selected?.item?.eventId ?? workbench.selected?.item?.automation?.eventId ?? null
      : null)

  const handleSelectTaskTab = useCallback(
    (tabId: string) => {
      setActiveTaskTabId(tabId)
      if (tabId === 'main') {
        const activeTriage = workbench.triageExpanded ? workbench.selected?.item : undefined
        if (activeTriage) {
          handleFocusTriageItem(activeTriage)
        } else {
          focusCalendarEvent(null, calendarAnchor, { clearSelection: true })
        }
        return
      }
      const row =
        openTaskTabsRef.current.find((r) => r.rowId === tabId) ??
        visibleRows.current.find((r) => r.rowId === tabId)
      if (row) focusRowInLeftViews(row)
    },
    [
      calendarAnchor,
      focusCalendarEvent,
      focusRowInLeftViews,
      handleFocusTriageItem,
      setActiveTaskTabId,
      workbench.selected?.item,
      workbench.triageExpanded
    ]
  )

  const handleRefreshSessions = useCallback(() => {
    setNowMs(Date.now())
    bumpCalendarRefresh()
    void loadBoard(true)
  }, [bumpCalendarRefresh, loadBoard])

  const handleOpenBindModal = useCallback((row: GanttRow, mode?: BindModalMode) => {
    const resolvedMode: BindModalMode =
      mode ?? (row.tool !== null && row.sessionId !== null ? 'replace' : 'add')
    setBindModalState({ row, mode: resolvedMode })
  }, [])

  const existingSessionKeysForBindTask = useMemo(() => {
    if (!bindModalState) return undefined
    const keys = new Set<string>()
    for (const row of rows) {
      if (row.taskKey === bindModalState.row.taskKey && row.tool && row.sessionId && !row.needsRebind) {
        keys.add(`${row.tool}:${row.sessionId}`)
      }
    }
    return keys
  }, [bindModalState, rows])

  const applyGanttRange = useCallback((range: TimeRange, mode?: ZoomScale) => {
    const view = ganttViewForSelection(range, mode)
    setPeriod(view.period)
    setAnchorDate(view.anchorDate)
  }, [])

  const handleNavigateRange = useCallback(
    (direction: -1 | 1) => {
      if (customRange) {
        applyGanttRange(shiftTimeRange(customRange, direction))
        return
      }
      setAnchorDate(prev => {
        const next = shiftAnchorDate(prev, scale, direction)
        return scale === 'day' ? focusDay(next) : next
      })
    },
    [scale, customRange, applyGanttRange]
  )

  const handleScaleChange = useCallback((next: ZoomScale, focusMs?: number) => {
    setPeriod(next)
    if (focusMs !== undefined) setAnchorDate(focusMs)
  }, [])

  const handleGoToday = useCallback(() => {
    const now = Date.now()
    setNowMs(now)
    if (customRange) setPeriod('day')
    setAnchorDate(now)
  }, [customRange])

  const handleJumpToTimestamp = useCallback(
    (targetMs: number, row: GanttRow, displayTime = targetMs) => {
      if (targetMs < timeWindow.rangeStart || targetMs >= timeWindow.rangeEnd) {
        if (customRange) setPeriod('day')
        setAnchorDate(targetMs)
      }
      showToast(t('已定位至 {0} · {1}', formatDateTimeShort(displayTime), row.taskTitle), 'info')
    },
    [showToast, customRange, timeWindow]
  )

  const handleOpenNative = useCallback(
    async (
      row: GanttRow,
      mode: 'default' | 'desktop' | 'terminal' = 'default',
      options?: { preserveClipboard?: boolean }
    ) => {
      if (!row.tool || !row.sessionId) return
      try {
        const res = await window.api.openNativeApp({
          tool: row.tool,
          sessionId: row.sessionId,
          sessionTitle: row.sessionTitle || row.taskTitle,
          // Viewing a completed row must not resume a CLI session.
          mode: row.completion ? 'desktop' : mode,
          preserveClipboard: options?.preserveClipboard
        })
        if (!res.ok) {
          showToast(t('打开失败：{0}', res.message || t('请确认已安装对应客户端')), 'error')
        } else if (!options?.preserveClipboard) {
          showToast(res.message, res.copiedTitle ? 'info' : 'success')
        }
      } catch (err) {
        showToast(
          t('打开客户端出错：{0}', err instanceof Error ? err.message : String(err)),
          'error'
        )
      }
    },
    [showToast]
  )

  const handleUnbind = useCallback(
    async (row: GanttRow) => {
      if (!row.tool || !row.sessionId) return
      try {
        await window.api.unbindSession({
          taskKey: row.taskKey,
          tool: row.tool,
          sessionId: row.sessionId
        })
        invalidateBoard()
        showToast(t('已解绑会话（后续刷新不再自动重新关联该会话）'), 'info')
      } catch (err) {
        showToast(t('解绑失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
      }
    },
    [invalidateBoard, showToast]
  )

  const handleBindSuccess = useCallback(
    async (message: string) => {
      invalidateBoard()
      showToast(message, 'success')
    },
    [invalidateBoard, showToast]
  )

  const handleSummaryUpdated = useCallback((row: GanttRow, summary: CachedSummary) => {
    setRows((prev) =>
      prev.map((item) => {
        if (item.rowId !== row.rowId || item.tool !== summary.tool ||
            item.sessionId !== summary.sessionId || item.lastMessageTs !== summary.lastMessageTs) return item
        const keepStatus = item.completion || item.status === 'answering' ||
          item.status === 'questioning' || summary.statusHint === 'completed'
        return { ...item, summary, status: keepStatus ? item.status : summary.statusHint ?? item.status }
      })
    )
  }, [])

  const handleOpenSettings = useCallback(() => {
    openSettings('agents')
  }, [openSettings])
  const handleOpenProviderSettings = useCallback(() => {
    openSettings('providers')
  }, [openSettings])
  const handleCloseSettings = useCallback(() => {
    closeSettings()
  }, [closeSettings])
  const handleSendDraftToMainChat = useCallback(
    (text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return
      storeInjectDraft(trimmed, {
        openMainChat: true
      })
      setAssistantOpen(true)
    },
    [setAssistantOpen, storeInjectDraft]
  )
  const handleCloseBindModal = useCallback(() => setBindModalState(null), [])

  const [automationNewProjectRequest, setAutomationNewProjectRequest] = useState(0)
  const handleSelectSection = useCallback((section: AppSection) => {
    if (section === 'tasks') {
      hasPendingCalendarRange.current = false
    } else {
      dashboardTarget.current = null
      calendarJumpTarget.current = null
      triageJumpTarget.current = null
    }
    setActiveSection(section)
    try {
      localStorage.setItem(SECTION_STORAGE_KEY, section)
    } catch {
      // Ignore storage error
    }
  }, [])

  const handleOpenAutomationNewProject = useCallback(() => {
    setAutomationNewProjectRequest((n) => n + 1)
    handleSelectSection('automation')
  }, [handleSelectSection])

  // Only consume a deliberate calendar change on the next sidebar visit to Tasks.
  // Loading the board while browsing dates would also change the active session watcher.
  const handleSidebarSelect = (section: AppSection) => {
    if (section === 'tasks' && hasPendingCalendarRange.current) {
      const { custom, mode, selection } = calendarRange
      applyGanttRange(selection, custom ? undefined : mode)
    }
    handleSelectSection(section)
  }

  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev
      try {
        localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(next))
      } catch {
        // Ignore storage error
      }
      return next
    })
  }, [])

  const handleSelectRowById = useCallback(
    (rowId: string) => {
      const target = visibleRows.current.find((r) => r.rowId === rowId)
      if (target) {
        handleSelectRow(target)
        return
      }
      const triageItem = triageItemsRef.current.find((item) => item.rowId === rowId)
      if (!triageItem || triageItem.tool === 'event') return
      triageJumpTarget.current = rowId
      const targetMs = triageItem.lastMessageTs || triageItem.waitingSinceAt
      if (Number.isFinite(targetMs) && targetMs > 0) {
        setPeriod('day')
        setAnchorDate(targetMs)
      }
      invalidateBoard()
    },
    [handleSelectRow, invalidateBoard]
  )

  const handleCalendarMutated = useCallback(() => {
    bumpCalendarRefresh()
    invalidateBoard()
  }, [bumpCalendarRefresh, invalidateBoard])

  const handleSettingsSaved = useCallback(
    (_settings: AppSettings, shouldRefreshBoard: boolean) => {
      showToast(t('设置已保存'), 'success')
      if (shouldRefreshBoard) {
        bumpCalendarRefresh()
        invalidateBoard()
      }
    },
    [bumpCalendarRefresh, invalidateBoard, showToast]
  )

  const { isCalendarPullConfirmOpen, isAppModalOpen: existingModal } = getAppModalState({
    activeSection,
    calendarPullDecision,
    isSettingsOpen,
    hasBindModal: Boolean(bindModalState)
  })

  const guide = useWorkspaceGuide({
    section: activeSection, mainChatVisible: isMainChatActive, blocked: existingModal,
    select: handleSelectSection, jumpToGantt: event => handleJumpToGanttFromCalendar(event, true),
    newProject: handleOpenAutomationNewProject, toast: showToast
  })
  const isAppModalOpen = existingModal || guide.linking

  const getCalendarNavButton = useCallback(
    () => document.querySelector<HTMLElement>('nav button[data-nav-section="calendar"]'),
    []
  )

  useLayoutEffect(() => {
    if (isAppModalOpen) {
      document.querySelectorAll<HTMLElement>(':popover-open').forEach(panel => panel.hidePopover())
    }
  }, [isAppModalOpen])

  const handleJumpToSubtaskFromDashboard = (subtask: DashboardSubtaskRow) => {
    dashboardTarget.current = subtask
    const { startedAt, endedAt, plannedEndAt, plannedMs } = subtask
    const planned = plannedEndAt !== null && plannedMs > 0 ? plannedEndAt - 1 : plannedEndAt
    const target = endedAt !== null ? endJumpTimestamp(startedAt, endedAt) : startedAt ?? planned
    if (target !== null) setAnchorDate(target)
    setPeriod('day')
    handleSelectSection('tasks')
    invalidateBoard()
  }

  const handleJumpToCalendar = (targetMs?: number, targetPeriod: CalendarPeriod = 'day') => {
    if (targetMs !== undefined && Number.isFinite(targetMs)) {
      navigateCalendar(targetMs, targetPeriod, undefined, { persist: false })
      hasPendingCalendarRange.current = false
    }
    handleSelectSection('calendar')
  }

  const handleJumpToCalendarFromGantt = useCallback(
    (row?: GanttRow) => {
      if (!row) {
        navigateCalendar(anchorDate, 'day', undefined, { persist: false })
        hasPendingCalendarRange.current = false
        handleSelectSection('calendar')
        return
      }
      const block = row.plannedBlocks[0]
      const targetEventId = block?.eventId ?? null
      const targetMs = block?.startAt ?? row.startedAt ?? anchorDate
      navigateCalendar(targetMs, 'day', undefined, { persist: false })
      hasPendingCalendarRange.current = false
      setCalendarFocusTarget({ eventId: targetEventId, startAt: targetMs, nonce: Date.now() })
      handleSelectSection('calendar')
    },
    [anchorDate, handleSelectSection, navigateCalendar, setCalendarFocusTarget]
  )

  const handleJumpToGanttFromCalendar = useCallback(
    (event?: CalendarEventItem, exact = false) => {
      if (event) {
        calendarJumpTarget.current = {
          exact,
          eventId: event.eventId,
          title: event.title,
          projectName: event.projectName,
          startAt: event.startAt
        }
        setAnchorDate(event.startAt)
      } else {
        calendarJumpTarget.current = null
        setAnchorDate(calendarAnchor)
      }
      setPeriod('day')
      handleSelectSection('tasks')
      invalidateBoard()
    },
    [calendarAnchor, handleSelectSection, invalidateBoard, setAnchorDate, setPeriod]
  )

  const handleSyncTaskCardFromCalendar = useCallback(
    (event: CalendarEventItem, automation?: CalendarEventAutomation | null) => {
      const target: CalendarSubsessionTarget = {
        eventId: event.eventId,
        sessionId: automation?.createdSessionId ?? null,
        tool: automation?.agentTool ?? null,
        title: event.title,
        projectName: event.projectName,
        startAt: event.startAt
      }
      const matched =
        findCalendarSubsessionRow(openTaskTabsRef.current, target) ??
        findCalendarSubsessionRow(visibleRows.current, target)
      if (!matched) return
      handleSelectRow(matched)
      focusNonceRef.current += 1
      setGanttFocusTarget({
        rowId: matched.rowId,
        timeMs: event.startAt,
        nonce: focusNonceRef.current
      })
    },
    [handleSelectRow]
  )

  const handleOpenSubsessionFromCalendar = useCallback(
    (event: CalendarEventItem, automation?: CalendarEventAutomation | null) => {
      const target: CalendarSubsessionTarget = {
        eventId: event.eventId,
        sessionId: automation?.createdSessionId ?? null,
        tool: automation?.agentTool ?? null,
        title: event.title,
        projectName: event.projectName,
        startAt: event.startAt
      }
      const existing =
        findCalendarSubsessionRow(openTaskTabsRef.current, target) ??
        findCalendarSubsessionRow(visibleRows.current, target)
      if (existing) {
        handleSelectRow(existing)
        return
      }
      calendarSessionTarget.current = target
      setPeriod('day')
      setAnchorDate(event.startAt)
      invalidateBoard()
    },
    [handleSelectRow, invalidateBoard, setAnchorDate, setPeriod]
  )

  const handleJumpToTasksFromAutomation = (targetMs?: number) => {
    if (targetMs !== undefined && Number.isFinite(targetMs)) {
      setAnchorDate(targetMs)
      setPeriod('day')
    }
    handleSelectSection('tasks')
    invalidateBoard()
  }

  const handleOpenSessionFromAutomation = (sessionId: string, startAt?: number) => {
    const matched = rows.find((r) => r.sessionId === sessionId)
    if (matched) {
      handleSelectRow(matched)
      return
    }
    handleJumpToTasksFromAutomation(startAt)
  }

  const handleToggleCompactLabels = useCallback(() => {
    setShowCompactLabels(prev => !prev)
  }, [])
  const handleFocusTargetHandled = useCallback(() => setCalendarFocusTarget(null), [setCalendarFocusTarget])
  const handleGanttFocusTargetHandled = useCallback(() => setGanttFocusTarget(null), [])
  const handleOpenCalendarDateFromTriage = useCallback(
    (startAt: number, eventId: string) => {
      const targetMs = Number.isFinite(startAt) && startAt > 0 ? startAt : Date.now()
      navigateCalendar(targetMs, 'day', undefined, { persist: false })
      hasPendingCalendarRange.current = false
      setCalendarFocusTarget({ eventId: eventId || null, startAt: targetMs, nonce: Date.now() })
      handleSelectSection('calendar')
    },
    [handleSelectSection, navigateCalendar, setCalendarFocusTarget]
  )

  const handleOpenCalendarFromGantt = useCallback(
    () => handleJumpToCalendar(anchorDate, calendarPeriodForGantt(period, timeWindow)),
    [handleJumpToCalendar, anchorDate, period, timeWindow]
  )
  const handleOpenBindModalAdd = useCallback((row: GanttRow) => handleOpenBindModal(row, 'add'), [handleOpenBindModal])

  const handleOpenMainChatFromAutomation = () => {
    workbench.open('main')
  }

  const handleOpenTriageInboxFromAutomation = useCallback(() => {
    refreshTriageQueue()
    workbench.open('review')
  }, [refreshTriageQueue,workbench.open])

  return (
    <div className="h-full w-full flex flex-col bg-[#F5F6F7] text-[#1F2329] overflow-hidden">
      {/* Align with macOS traffic lights on the left and Windows titleBarOverlay controls on the right. */}
      <div
        inert={isAppModalOpen}
        aria-hidden={isAppModalOpen || undefined}
        className={`h-[52px] shrink-0 bg-[#F5F7FA] border-b border-[#E1E4EA] flex items-center justify-between drag-region select-none ${
          isWindowsPlatform()
            ? 'pl-4 pr-[max(148px,calc(100vw-env(titlebar-area-width,100vw)+12px))]'
            : 'pl-[max(18px,env(titlebar-area-x,0px))] pr-3'
        }`}
      >
        <div className="flex items-center gap-2">
          <img src={calcodeIcon} alt="" width={26} height={26} />
          <span className="text-[14px] font-bold tracking-tight">CalCode</span>
          <nav className="no-drag ml-2 inline-flex rounded-lg p-0.5 bg-[#E8EBF1] text-xs">
            {(['calendar', 'tasks'] as const).map(id =>
              <button type="button" key={id} data-nav-section={id} aria-pressed={activeSection===id}
                onClick={() => handleSidebarSelect(id)}
                className="cursor-pointer rounded-md px-3 py-1 text-[#646A73] aria-pressed:bg-white aria-pressed:text-[#1F2329] aria-pressed:font-semibold aria-pressed:shadow-xs">
                {id === 'calendar' ? t('日历') : t('甘特图')}
              </button>)}
          </nav>
        </div>

        {/* Right-side panel toggle button */}
        <div className="flex items-center gap-1 no-drag">
          <button
            type="button"
            aria-expanded={isAssistantOpen}
            onClick={() => setAssistantOpen(open => !open)}
            title={
              isAssistantOpen
                ? t('收起右侧助手栏')
                : workbench.count > 0
                  ? t('展开右侧助手栏（{0} 项待决策）', workbench.count)
                  : t('展开右侧助手栏')
            }
            className={`h-7 rounded-lg flex items-center justify-center gap-1.5 transition-colors cursor-pointer border ${
              isAssistantOpen
                ? 'px-2.5 text-xs text-primary border-transparent hover:bg-[#EAECEF]'
                : 'px-2.5 text-xs font-medium whitespace-nowrap bg-transparent text-[#646A73] border-transparent hover:bg-[#EAECEF] hover:text-[#1F2329]'
            }`}
          >
            {isAssistantOpen ? <><PanelRightClose className="w-4 h-4" />{t('收起会话')}</> : t('打开会话')}
            {!isAssistantOpen && workbench.count > 0 && (
              <span aria-hidden="true" className="min-w-[15px] h-[15px] px-1 rounded-full bg-[#245BDB] text-white text-[9.5px] font-bold flex items-center justify-center tabular-nums shadow-xs">
                {workbench.count > 9 ? '9+' : workbench.count}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* Connected Left Rail + Main Workspace + Shared Right Assistant Panel */}
      <div
        inert={isAppModalOpen}
        aria-hidden={isAppModalOpen || undefined}
        className="flex-1 flex min-h-0 min-w-0 overflow-hidden"
      >
        <AppSidebar
          workspaceSection={workspaceSection.current}
          activeSection={activeSection}
          onSelectSection={handleSidebarSelect}
          calendarSlot={showMonth ? setCalendarSlot : undefined}
          collapsed={isCollapsed}
          onToggleCollapse={autoCollapse ? handleToggleCompactLabels : handleToggleSidebar}
          needsHumanCount={workbench.count}
          automationActionCount={automationActionCount}
          onOpenSettings={handleOpenSettings}
        />

        <div className="flex-1 flex min-w-0 h-full overflow-hidden bg-[#F5F6F7]">
          <div ref={center} className="flex-1 flex min-w-0 h-full overflow-hidden">
            {activeSection === 'calendar' ? (
              <CalendarView
                createOnOpen={createOnOpen}
                onCreateOpened={()=>setCreateOnOpen(false)}
                sidebar={showMonth ? calendarSlot : null}
                anchorMs={calendarAnchor}
                onNavigate={handleCalendarNavigation}
                range={calendarRange}
                shortcutsDisabled={isAppModalOpen}
                nowMs={minuteNowMs}
                refreshTick={calendarRefreshTick}
                calendarPullDecision={calendarPullDecision}
                onCalendarPullDecision={setCalendarPullDecision}
                attachedEventIds={attachedEventIdSet}
                linkedEventIds={activeTaskEventIds}
                liveRowStatusByEventId={liveRowStatusByEventId}
                boardRowsByEventId={boardRowsByEventId}
                triageCategoryByEventId={triageCategoryByEventId}
                triageByRowId={workbench.byRow}
                autoAttachOnClick={isMainChatActive}
                onAttachEventToChat={handleAttachEventToChat}
                onToggleEventCompletion={handleToggleCalendarEventCompletion}
                focusTarget={calendarFocusTarget}
                onFocusTargetHandled={handleFocusTargetHandled}
                onSyncTaskCardForEvent={handleSyncTaskCardFromCalendar}
                onOpenSubsession={handleOpenSubsessionFromCalendar}
                onJumpToGantt={handleJumpToGanttFromCalendar}
                onOpenAutomationNewProject={handleOpenAutomationNewProject}
                onBoardChanged={invalidateBoard}
                onSync={handleCalendarMutated}
                onToast={showToast}
              />
            ) : activeSection === 'dashboard' ? (
              <DashboardView
                nowMs={minuteNowMs}
                boardRows={rows}
                onJumpToSubtask={handleJumpToSubtaskFromDashboard}
                onSelectRow={handleSelectRow}
                onOpenSettings={handleOpenProviderSettings}
                onSendToMainChat={handleSendDraftToMainChat}
                onToast={showToast}
              />
            ) : activeSection === 'automation' ? (
              <AutomationView
                nowMs={minuteNowMs}
                openNewProjectRequest={automationNewProjectRequest}
                onNewProjectRequestHandled={() => setAutomationNewProjectRequest(0)}
                onJumpToCalendar={handleJumpToCalendar}
                onJumpToTasks={handleJumpToTasksFromAutomation}
                onOpenSession={handleOpenSessionFromAutomation}
                onOpenMainChat={handleOpenMainChatFromAutomation}
                onOpenTriageInbox={handleOpenTriageInboxFromAutomation}
                onToast={showToast}
              />
            ) : (
              <div className="flex-1 flex flex-col min-w-0 h-full overflow-hidden bg-white rounded-tl-xl border-t border-l border-[#E2E4E8]">
                <TopToolbar
                  today={new Date(anchorDate).toDateString() === new Date(nowMs).toDateString()}
                  onNewTask={()=>{setCreateOnOpen(true);handleOpenCalendarFromGantt()}}
                  toolCounts={toolCounts}
                  statusCounts={statusCounts}
                  priorityCounts={priorityCounts}
                  sourceCounts={sourceCounts}
                  onResetFilters={clearFilters}
                  toolFilter={toolFilter}
                  onToolFilterChange={setToolFilter}
                  statusFilter={statusFilter}
                  onStatusFilterChange={setStatusFilter}
                  priorityFilter={priorityFilter}
                  onPriorityFilterChange={setPriorityFilter}
                  sourceFilter={sourceFilter}
                  onSourceFilterChange={setSourceFilter}
                  tagFilter={tagFilter}
                  tagOptions={boardTagOptions}
                  tagCounts={tagCounts}
                  onTagFilterChange={setTagFilter}
                  searchQuery={taskSearchQuery}
                  onSearchQueryChange={setTaskSearchQuery}
                  sortBy={taskSortBy}
                  onSortByChange={setTaskSortBy}
                  lastSyncedAt={lastSyncedAt}
                  isRefreshing={isRefreshing}
                  warnings={warnings}
                  onRefreshSessions={handleRefreshSessions}
                />

                <GanttBoard
                  workbench={workbench}
                  lastViewport={ganttViewport}
                  sidebar={showMonth ? calendarSlot : null}
                  refreshTick={calendarRefreshTick}
                  onToast={showToast}
                  anchorDate={anchorDate}
                  allRows={rows}
                  onShowAll={clearFilters}
                  onOpenCalendar={handleOpenCalendarFromGantt}
                  onJumpToCalendar={handleJumpToCalendarFromGantt}
                  rows={filteredRows}
                  sortBy={taskSortBy}
                  scale={scale}
                  onScaleChange={handleScaleChange}
                  timeWindow={timeWindow}
                  customRange={customRange !== null}
                  onApplyRange={applyGanttRange}
                  nowMs={nowMs}
                  isLoading={isLoading || isRefreshing}
                  loadError={boardError}
                  onRetry={loadBoard}
                  selectedRowId={selectedRowId}
                  focusTarget={ganttFocusTarget}
                  onFocusTargetHandled={handleGanttFocusTargetHandled}
                  onNavigateRange={handleNavigateRange}
                  onGoToday={handleGoToday}
                  onJumpToTimestamp={handleJumpToTimestamp}
                  onSelectRow={handleSelectRow}
                  attachedRowIds={attachedRowIdSet}
                  autoAttachOnClick={isMainChatActive}
                  onAttachRowToChat={handleAttachRowToChat}
                  onToggleCompletion={handleToggleCompletion}
                  pendingCompletionId={pendingCompletionId}
                  onOpenNative={handleOpenNative}
                  onOpenBindModal={handleOpenBindModalAdd}
                />
              </div>
            )}
          </div>

          {/* Keep conversations mounted while the panel is collapsed. */}
          <TaskRightPanel
            workbench={workbench}
            onDeepDive={handleSendDraftToMainChat}
            chatGuide={guide.chat}
            visible={isAssistantOpen}
            activeSection={activeSection}
            rows={rows}
            triageItems={triageItems}
            attachedRows={resolvedAttachedChatRows}
            attachedEvents={attachedChatEvents}
            draftInjection={chatDraftInjection}
            onDraftInjectionConsumed={handleDraftInjectionConsumed}
            maxAttachments={MAX_CHAT_ATTACHMENTS}
            onToggleAttachRow={handleToggleAttachRow}
            onRemoveAttachedRow={handleRemoveAttachedRow}
            onRemoveAttachedEvent={handleRemoveAttachedEvent}
            onClearChatAttachments={handleClearChatAttachments}
            onRestoreChatAttachments={handleRestoreChatAttachments}
            focusedAttachmentRowId={effectiveFocusedAttachmentRowId}
            focusedAttachmentEventId={effectiveFocusedAttachmentEventId}
            onFocusAttachedRow={handleFocusAttachedRow}
            onFocusAttachedEvent={handleFocusAttachedEvent}
            openTaskTabs={openTaskTabs}
            activeTabId={effectiveActiveTaskTabId}
            onSelectTab={handleSelectTaskTab}
            onCloseTaskTab={closeTaskTab}
            windowStart={activeSection === 'calendar' ? calendarRange.startAt : timeWindow.rangeStart}
            windowEnd={activeSection === 'calendar' ? calendarRange.endAt : timeWindow.rangeEnd}
            nowMs={nowMs}
            onSelectRowById={handleSelectRowById}
            onSelectTriageItem={handleFocusTriageItem}
            onOpenCalendarDate={handleOpenCalendarDateFromTriage}
            onRefreshTriage={refreshTriageQueue}
            onBoardChanged={invalidateBoard}
            onCalendarMutated={handleCalendarMutated}
            onOpenNative={handleOpenNative}
            onOpenBindModal={handleOpenBindModal}
            onUnbind={handleUnbind}
            onOpenSettings={handleOpenProviderSettings}
            onSummaryUpdated={handleSummaryUpdated}
            onToast={showToast}
          />
        </div>
      </div>

      <QuotaBar />
      {guide.element}
      <CalendarPullConfirmModal
        isOpen={isCalendarPullConfirmOpen && !guide.deferPull}
        onDecision={setCalendarPullDecision}
        getFallbackFocusElement={getCalendarNavButton}
      />

      {/* Bind / Replace Session Modal */}
      <BindSessionModal
        targetRow={bindModalState?.row ?? null}
        mode={bindModalState?.mode ?? 'add'}
        existingSessionKeys={existingSessionKeysForBindTask}
        onClose={handleCloseBindModal}
        onBindSuccess={handleBindSuccess}
      />

      {/* Settings Modal */}
      <SettingsModal
        isOpen={isSettingsOpen}
        initialSection={settingsInitialSection}
        onClose={handleCloseSettings}
        onSaved={handleSettingsSaved}
        onReplayGuide={guide.restart}
      />

      {/* Floating Toast Notification */}
      {toast && (
        <div role={toast.type === 'error' ? 'alert' : 'status'} className="fixed bottom-12 right-5 z-[100] max-w-md bg-[#1F2329] text-white px-3.5 py-2.5 rounded-lg shadow-xl flex items-center gap-2.5 text-xs">
          {toast.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-[#34D399] shrink-0" />
          ) : toast.type === 'error' ? (
            <AlertCircle className="w-4 h-4 text-[#F87171] shrink-0" />
          ) : (
            <Info className="w-4 h-4 text-[#60A5FA] shrink-0" />
          )}
          <span className="leading-snug">{toast.message}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            aria-label={t('关闭提示')}
            className="text-[#8F959E] hover:text-white cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  )
}
