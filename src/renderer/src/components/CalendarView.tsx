import { readCalendarCache, readCalendarAutomations } from '../utils/calendar-snapshot'
import { getLanguagePreference, subscribeLanguage, t } from '../../../shared/i18n'
import { isMacPlatform } from '../../../shared/platform'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { AlertTriangle, AtSign, Check, X } from 'lucide-react'
import type {
  AgentLaunchOption,
  CalendarAutomationSnapshot,
  CalendarEventAutomation,
  CalendarEventAutomationInput,
  CalendarEventItem,
  CalendarMeta,
  CreateCalendarEventInput,
  DeleteCalendarEventInput,
  DeleteTagResult,
  PendingCalendarOp,
  ProjectRecord,
  SessionStatus,
  TagRecord,
  UpdateCalendarEventInput
} from '../../../shared/types'
import {
  applyPendingOpsToEvents,
  checkSeriesDeletes,
  filterEventsInRange
} from '../../../shared/calendar-cache'
import {
  getAutomationUndoBlockedReasons,
  MAX_EVENTKIT_SPAN_MS
} from '../../../shared/calendar-events'
import {
  computeBatchPasteTargets,
  computeEventTimeUpdates,
  localGridMinute,
  pickAdjacentEventId,
  pushCalendarHistory,
  selectEventRange,
  type CalendarHistorySnapshot,
  type CalendarTimeAdjustment
} from '../utils/calendar-shortcuts'
import {
  ALL_CALENDAR_STATUS_BUCKETS,
  calendarTaskStatusLabel,
  countCalendarEventsByStatus,
  filterCalendarEventsByStatus,
  resolveCalendarTaskStatus,
  toggleCalendarStatusBucket,
  type CalendarTaskStatusBucket
} from '../utils/calendar-task-status'
import {
  areAutomationSnapshotsEqual,
  automationInputToSnapshot,
  automationToSnapshot,
  canDisableAutoCreateDirectly,
  canStopSubtaskDirectly,
  describeBlockedAutomationItem,
  executeCalendarHistoryStep,
  type CalendarUndoBlockedItem,
  type CalendarUndoNotice
} from '../utils/calendar-undo'
import {
  CalendarBatchActionBar,
  CalendarContextMenu,
  type CalendarContextMenuState
} from './CalendarContextMenu'
import { CalendarEventModal, requestCalendarSessionStart } from './CalendarEventModal'
import { CalendarMonthGrid } from './CalendarMonthGrid'
import { CalendarTimeGrid } from './CalendarTimeGrid'
import { CalendarToolbar } from './CalendarToolbar'
import { TaskMetaBadges } from './TaskMetaBadges'
import { useCalendarKeyboard } from './useCalendarKeyboard'
import { planFocus, type AgendaItem } from '../utils/mini-calendar'
import { useSettingsStore } from '../stores/settings-store'
import { shiftTimeRange, wholeDays, type TimeRange } from '../utils/time-range'
import {
  addDays, calendarDays, calendarWeekWindow, endOfDay, isSameDay, startOfDay,
  scrolledMonthSlot, type CalendarPeriod, type CalendarRange, type CalendarViewMode
} from '../utils/calendar-range'
import { CALENDAR_HOUR_HEIGHT } from '../utils/calendar-layout'
import type { ReviewWindow } from '../../../shared/workbench'

export interface CalendarViewProps {
  reviewWindows?: readonly ReviewWindow[]
  onReviewWindow?: (id: string, entry?: string) => void
  sidebar: HTMLDivElement | null
  nowMs: number
  refreshTick?: number
  calendarPullDecision: 'loading' | 'pending' | 'confirmed' | 'skipped'
  onCalendarPullDecision: (decision: 'pending' | 'confirmed' | 'skipped') => void
  anchorMs: number
  onNavigate: (anchorMs: number, period: CalendarPeriod) => void
  range: CalendarRange
  onBoardChanged: () => void
  onSync: () => void
  shortcutsDisabled: boolean
  attachedEventIds?: ReadonlySet<string>
  linkedEventIds?: ReadonlySet<string>
  liveRowStatusByEventId?: ReadonlyMap<string, SessionStatus>
  autoAttachOnClick?: boolean
  onAttachEventToChat?: (
    event: CalendarEventItem,
    options?: { openMainChat?: boolean; toggle?: boolean }
  ) => void
  createOnOpen?: boolean
  onCreateOpened?: ()=>void
  focusTarget?: { eventId: string | null; startAt: number; nonce: number; clearSelection?: boolean } | null
  onFocusTargetHandled?: () => void
  onSyncTaskCardForEvent?: (event: CalendarEventItem, automation?: CalendarEventAutomation | null) => void
  onOpenSubsession?: (event: CalendarEventItem, automation?: CalendarEventAutomation | null) => void
  onJumpToGantt?: (event?: CalendarEventItem) => void
  onOpenAutomationNewProject?: () => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

const HOUR_HEIGHT = CALENDAR_HOUR_HEIGHT

// A multi-day event is visible if any of its cards intersects the pane and its cell.
function visibleEventIds(viewport: HTMLElement, id?: string) {
  const bounds = viewport.getBoundingClientRect()
  const ids = new Set<string>()
  const selector = id ? `[data-calendar-event="${CSS.escape(id)}"]` : '[data-calendar-event]'
  for (const card of viewport.querySelectorAll<HTMLElement>(selector)) {
    const rect = card.getBoundingClientRect()
    const cell = card.parentElement!.getBoundingClientRect()
    if (Math.min(rect.bottom, bounds.bottom, cell.bottom) > Math.max(rect.top, bounds.top, cell.top)) {
      ids.add(card.dataset.calendarEvent!)
    }
  }
  return ids
}

export const CalendarView = memo(function CalendarView({
  sidebar,
  nowMs,
  refreshTick = 0,
  calendarPullDecision,
  onCalendarPullDecision,
  anchorMs,
  onNavigate,
  range,
  onBoardChanged,
  onSync,
  shortcutsDisabled,
  attachedEventIds,
  linkedEventIds,
  liveRowStatusByEventId,
  autoAttachOnClick = false,
  onAttachEventToChat,
  createOnOpen, onCreateOpened, reviewWindows, onReviewWindow,
  focusTarget,
  onFocusTargetHandled,
  onSyncTaskCardForEvent,
  onOpenSubsession,
  onJumpToGantt,
  onOpenAutomationNewProject,
  onToast
}: CalendarViewProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const viewMode = range.mode
  const monthRef = useRef<HTMLDivElement>(null)
  const scrollWeeks = viewMode === 'month' && range.count > 42
  const [viewport, setViewport] = useState(() => calendarWeekWindow(0, 0))
  const days = useMemo(() => calendarDays(range, scrollWeeks ? viewport : undefined), [range, scrollWeeks, viewport])
  const measureWeeks = useCallback(() => {
    const el = monthRef.current
    if (!el || !scrollWeeks) return
    const next = calendarWeekWindow(el.scrollTop, el.clientHeight)
    setViewport(prev => prev.firstWeek === next.firstWeek && prev.weekCount === next.weekCount ? prev : next)
  }, [scrollWeeks])
  useLayoutEffect(() => {
    if (!scrollWeeks || !monthRef.current) return
    measureWeeks()
    const observer = new ResizeObserver(measureWeeks)
    observer.observe(monthRef.current)
    return () => observer.disconnect()
  }, [scrollWeeks, measureWeeks, range.startAt, range.endAt])
  const exactStart = range.custom && !wholeDays(range.selection) ? range.startAt : null
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [activeStatusFilters, setActiveStatusFilters] = useState<Set<CalendarTaskStatusBucket>>(
    () => new Set(ALL_CALENDAR_STATUS_BUCKETS)
  )

  const [syncedEvents, setSyncedEvents] = useState<CalendarEventItem[]>([])
  const [completedManualEventIds, setCompletedManualEventIds] = useState<string[]>([])
  const completedManualSet = useMemo(
    () => new Set(completedManualEventIds),
    [completedManualEventIds]
  )
  const [hasCache, setHasCache] = useState(false)
  const [pendingOps, setPendingOps] = useState<PendingCalendarOp[]>([])
  const pendingOpsRef = useRef<PendingCalendarOp[]>(pendingOps)
  const [syncing, setSyncing] = useState<boolean>(false)
  const [calendars, setCalendars] = useState<CalendarMeta[]>([])
  const [defaultCalendarName, setDefaultCalendarName] = useState<string>('')
  const [defaultWriteCalendar, setDefaultWriteCalendar] = useState('')
  const [projects, setProjects] = useState<ProjectRecord[]>([])
  const [tags, setTags] = useState<TagRecord[]>([])
  const [agentLaunchOptions, setAgentLaunchOptions] = useState<AgentLaunchOption[]>([])
  const [automationsMap, setAutomationsMap] = useState<Record<string, CalendarEventAutomation>>({})
  const automationsMapRef = useRef<Record<string, CalendarEventAutomation>>(automationsMap)
  const applyAutomationsMap = useCallback(
    (
      updater: (
        prev: Record<string, CalendarEventAutomation>
      ) => Record<string, CalendarEventAutomation>
    ) => {
      const next = updater(automationsMapRef.current)
      automationsMapRef.current = next
      setAutomationsMap(next)
    },
    []
  )
  const [undoNotice, setUndoNotice] = useState<CalendarUndoNotice | null>(null)
  const [undoNoticeBusyId, setUndoNoticeBusyId] = useState<string | null>(null)
  const historyQueueRef = useRef<Promise<void>>(Promise.resolve())
  const [loading, setLoading] = useState<boolean>(false)
  const [permissionError, setPermissionError] = useState<string | null>(null)
  const cacheRequest = useRef(0)
  const pullRequest = useRef(0)
  const [cacheState, setCacheState] = useState<'loading' | 'ready' | 'error'>('loading')
  const ready = cacheState === 'ready'

  const [modalState, setModalState] = useState<{
    isOpen: boolean
    mode: 'create' | 'edit'
    event?: CalendarEventItem | null
    startAt?: number
    endAt?: number
    allDay?: boolean
  }>({ isOpen: false, mode: 'create' })

  const [selectedEventIds, setSelectedEventIds] = useState<string[]>([])
  const [locatedEventId, setLocatedEventId] = useState<string | null>(null)
  const selectionAnchorRef = useRef<string | null>(null)
  const selectedEventIdSet = useMemo(() => new Set(selectedEventIds), [selectedEventIds])
  const selectedEventId =
    selectedEventIds.length > 0 ? selectedEventIds[selectedEventIds.length - 1] : null
  const setSelectedEventId = useCallback((id: string | null) => {
    selectionAnchorRef.current = id
    setSelectedEventIds(id ? [id] : [])
  }, [])
  const [clipboardEvents, setClipboardEvents] = useState<CalendarEventItem[]>([])
  const [lastClickedSlot, setLastClickedSlot] = useState<{
    startAt: number
    allDay?: boolean
  } | null>(null)
  const [contextMenu, setContextMenu] = useState<CalendarContextMenuState | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  // Resolve undo/redo labels in the language active when the action is invoked.
  const undoStackRef = useRef<CalendarHistorySnapshot<() => string>[]>([])
  const redoStackRef = useRef<CalendarHistorySnapshot<() => string>[]>([])
  const calendarRef = useRef<HTMLDivElement | null>(null)
  const allDayScrollRef = useRef<HTMLDivElement>(null)
  const gridScrollRef = useRef<HTMLDivElement | null>(null)
  const gridColumnsRef = useRef<HTMLDivElement | null>(null)
  const activeDragCleanupRef = useRef<(() => void) | null>(null)

  const selectEvent = useCallback((id: string, additive = false) => {
    if (additive) {
      selectionAnchorRef.current = id
      setSelectedEventIds((prev) =>
        prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
      )
    } else {
      selectionAnchorRef.current = id
      setSelectedEventIds([id])
    }
    setLastClickedSlot(null)
  }, [])

  useEffect(() => {
    if (!contextMenu) return
    const handleOutside = () => setContextMenu(null)
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && !shortcutsDisabled && !e.defaultPrevented) {
        e.preventDefault()
        setContextMenu(null)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    window.addEventListener('keydown', handleEsc)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      window.removeEventListener('keydown', handleEsc)
    }
  }, [contextMenu, shortcutsDisabled])

  const effectiveAllEvents = useMemo(
    () => applyPendingOpsToEvents(syncedEvents, pendingOps, calendars, defaultCalendarName),
    [syncedEvents, pendingOps, calendars, defaultCalendarName]
  )

  // SQLite already holds the merged result of a Mac pull. Never save a stale copy of
  // its event list back from the renderer when the user only changed one draft.
  const reloadCache = useCallback(async () => {
    const request = ++cacheRequest.current
    const cached = await readCalendarCache(window.api)
    if (request !== cacheRequest.current) return
    if (JSON.stringify(cached.pendingOps) !== JSON.stringify(pendingOpsRef.current)) {
      undoStackRef.current = []
      redoStackRef.current = []
    }
    setSyncedEvents(cached.events)
    setCompletedManualEventIds(cached.completedManualEventIds ?? [])
    setHasCache(Boolean(cached.updatedAt || cached.events.length))
    setCalendars(cached.calendars)
    setDefaultCalendarName(cached.defaultCalendarName)
    setDefaultWriteCalendar(cached.defaultWriteCalendar ?? '')
    pendingOpsRef.current = cached.pendingOps
    setPendingOps(cached.pendingOps)
    setCacheState('ready')
  }, [])

  // Don't read calendar notes just to decide whether to prompt on the Tasks page.
  useEffect(() => {
    if (ready && calendarPullDecision === 'loading') {
      onCalendarPullDecision(syncedEvents.length || pendingOps.length ? 'skipped' : 'pending')
    }
  }, [ready, calendarPullDecision, syncedEvents.length, pendingOps.length, onCalendarPullDecision])

  const settingsRevision = useSettingsStore((s) => s.settingsRevision)

  useEffect(() => {
    void reloadCache().catch(err => {
      setCacheState('error')
      onToast(t('读取本地日历失败：{0}', err.message), 'error')
    })
  }, [refreshTick, settingsRevision, reloadCache, onToast])

  // A calendar or GitHub update does not require re-scanning local Git projects.
  useEffect(() => {
    let cancelled = false
    void Promise.all([readCalendarAutomations(window.api), window.api.listTags()])
      .then(([items, tagList]) => {
        if (cancelled) return
        applyAutomationsMap(() => Object.fromEntries(items.map(item => [item.eventId, item])))
        setTags(tagList)
      })
      .catch(() => {
        if (!cancelled) onToast(t('无法加载日程关联的任务或自动化设置'), 'error')
      })
    const unsubscribe = window.api.onCalendarAutomationUpdated?.(updated => {
      applyAutomationsMap(prev => ({ ...prev, [updated.eventId]: updated }))
    })
    return () => {
      cancelled = true
      unsubscribe?.()
    }
  }, [refreshTick, onToast, applyAutomationsMap])

  // Resolve local projects and available agents separately from calendar refreshes.
  useEffect(() => {
    let cancelled = false
    void Promise.all([window.api.listProjects({ metadataOnly: true }), window.api.getAgentLaunchOptions()])
      .then(([projList, agentOpts]) => {
        if (cancelled) return
        setProjects(projList)
        setAgentLaunchOptions(agentOpts)
      })
      .catch(() => {
        if (!cancelled) onToast(t('无法读取本地项目或智能体'), 'error')
      })
    return () => {
      cancelled = true
    }
  }, [settingsRevision, onToast])

  // Browsing dates needs no Git processes. The editor already checks branches
  // of the selected project separately. Only enrich the project menu on demand.
  const needsGit = modalState.isOpen && projects.some(project => project.isGitRepo === undefined)
  useEffect(() => {
    if (!needsGit) return
    let cancelled = false
    void window.api.listProjects({ includeRemote: false }).then(items => {
      if (cancelled) return
      const byPath = new Map(items.map(item => [item.rootPath, item.isGitRepo]))
      setProjects(prev => prev.map(project => project.isGitRepo === undefined && byPath.has(project.rootPath)
        ? { ...project, isGitRepo: byPath.get(project.rootPath) }
        : project))
    }).catch(() => {
      if (!cancelled) onToast(t('无法读取本地项目或智能体'), 'error')
    })
    return () => { cancelled = true }
  }, [needsGit, settingsRevision, onToast])

  const handleCreateTag = useCallback(
    async (input: {
      name: string
      projectId: string | null
    }): Promise<TagRecord | null> => {
      const created = await window.api.upsertTag(input)
      setTags((prev) => [created, ...prev.filter((t) => t.id !== created.id)])
      onBoardChanged()
      return created
    },
    [onBoardChanged]
  )

  const handleUpdateTag = useCallback(
    async (input: {
      id: string
      name: string
      projectId: string | null
    }): Promise<TagRecord | null> => {
      const updated = await window.api.upsertTag(input)
      setTags((prev) => [updated, ...prev.filter((item) => item.id !== updated.id)])
      const latestAutos = await window.api.listCalendarAutomations().catch(() => null)
      if (latestAutos) {
        applyAutomationsMap(() => Object.fromEntries(latestAutos.map((item) => [item.eventId, item])))
      }
      onBoardChanged()
      onToast(t('已更新标签「{0}」', updated.name), 'success')
      return updated
    },
    [applyAutomationsMap, onBoardChanged, onToast]
  )

  const handleDeleteTag = useCallback(
    async (input: { tagId: string; deleteTasks: boolean }): Promise<DeleteTagResult> => {
      const res = await window.api.deleteTag(input)
      if (!res.ok) return res
      if (res.deletedEventIds.length > 0) {
        undoStackRef.current = []
        redoStackRef.current = []
      }
      setTags((prev) => prev.filter((item) => item.id !== input.tagId))
      const [latestAutos] = await Promise.all([
        window.api.listCalendarAutomations().catch(() => null),
        reloadCache().catch(() => undefined)
      ])
      if (latestAutos) {
        applyAutomationsMap(() => Object.fromEntries(latestAutos.map((item) => [item.eventId, item])))
      }
      onBoardChanged()
      if (res.deletedEventIds.length > 0) {
        onToast(
          res.skippedReadOnlyEventIds.length > 0
            ? t('已删除标签及 {0} 个本地日程块，{1} 个只读日程已解除关联', res.deletedEventIds.length, res.skippedReadOnlyEventIds.length)
            : t('已删除标签及 {0} 个关联日程块', res.deletedEventIds.length),
          'info'
        )
      } else if (res.detachedEventIds.length > 0) {
        onToast(t('已删除标签，{0} 个关联日程块已移入「无标签」', res.detachedEventIds.length), 'info')
      } else {
        onToast(t('已删除标签'), 'info')
      }
      return res
    },
    [applyAutomationsMap, onBoardChanged, onToast, reloadCache]
  )

  const tagTaskCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    const effectiveIds = new Set(effectiveAllEvents.map((ev) => ev.eventId))
    for (const auto of Object.values(automationsMap)) {
      if (!auto.tagId || !effectiveIds.has(auto.eventId)) continue
      counts[auto.tagId] = (counts[auto.tagId] ?? 0) + 1
    }
    return counts
  }, [automationsMap, effectiveAllEvents])

  const handlePickProjectFolder = useCallback(async (): Promise<ProjectRecord | null> => {
    const picked = await window.api.pickProjectFolder()
    if (!picked) return null
    setProjects((prev) => {
      const filtered = prev.filter((p) => p.id !== picked.id)
      return [picked, ...filtered]
    })
    return picked
  }, [])

  const handleTriggerAutomationNow = useCallback(
    async (automation: CalendarEventAutomation, title: string, projectLabel: string) => {
      const res = await requestCalendarSessionStart(automation, title, projectLabel)
      if (!res) return null
      if (res.automation) {
        applyAutomationsMap((prev) => ({ ...prev, [res.automation!.eventId]: res.automation! }))
      }
      if (res.ok) {
        onToast(t('已启动智能体会话并自动关联到任务看板'), 'success')
      } else if (res.error) {
        onToast(res.error, 'error')
      }
      return res
    },
    [applyAutomationsMap, onToast]
  )

  const saveDrafts = useCallback(async (next: PendingCalendarOp[]) => {
    const previous = pendingOpsRef.current
    ++cacheRequest.current
    pendingOpsRef.current = next
    setPendingOps(next)
    try {
      await window.api.saveCalendarDrafts(previous, next)
      onBoardChanged()
      return true
    } catch (err) {
      await reloadCache().catch(() => setCacheState('error'))
      if (modalState.isOpen) throw err // keep the editor and its input open
      onToast(t('本地日程保存失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
      return false
    }
  }, [modalState.isOpen, onBoardChanged, onToast, reloadCache])

  const loadEvents = useCallback(async () => {
    const request = ++pullRequest.current
    setLoading(true)
    try {
      const res = await window.api.listCalendarEvents(range.startAt, range.endAt)
      if (!res.ok) throw new Error(res.message)
      // A new calendar view may have mounted while EventKit was busy.
      onSync()
      if (request !== pullRequest.current) return false
      setPermissionError(null)
      return true
    } catch (err) {
      if (request === pullRequest.current) {
        setPermissionError(err instanceof Error ? err.message : String(err))
      }
      return false
    } finally {
      if (request === pullRequest.current) setLoading(false)
    }
  }, [range.startAt, range.endAt, onSync])

  useEffect(() => {
    if (!ready || calendarPullDecision !== 'confirmed') return
    if (range.endAt - range.startAt > MAX_EVENTKIT_SPAN_MS) {
      onToast(t('范围较长，当前显示本地日程。点「从 Mac 拉取」可分批更新。'), 'info')
      return
    }
    const timer = setTimeout(() => void loadEvents(), 0)
    return () => clearTimeout(timer)
  }, [ready, calendarPullDecision, range.startAt, range.endAt, onToast, loadEvents])

  // Keep the same hours in view when paging between adjacent days or weeks.
  useEffect(() => {
    setLastClickedSlot(null)
    setContextMenu(null)
  }, [viewMode, anchorMs, range.startAt, range.endAt])

  useEffect(() => {
    if (!gridScrollRef.current) return
    const hour = exactStart !== null ? localGridMinute(exactStart) / 60 - 1
      : viewMode === 'day' ? new Date(anchorMs).getHours() - 1 : 8.5
    gridScrollRef.current.scrollTop = Math.max(0, hour) * HOUR_HEIGHT
  }, [viewMode, exactStart, range.custom])

  const applyRange = useCallback((next: TimeRange) => {
    setSelectedEventId(null)
    setLastClickedSlot(null)
    onNavigate(wholeDays(next) ? new Date(next.rangeStart).setHours(9) : next.rangeStart, next)
  }, [onNavigate])

  const goToToday = useCallback(() => {
    const now = new Date()
    onNavigate(now.getTime(), range.custom ? 'day' : viewMode)
    setSelectedEventId(null)
    gridScrollRef.current?.scrollTo({
      top: Math.max(0, now.getHours() - 1) * HOUR_HEIGHT, behavior: 'smooth'
    })
  }, [onNavigate, range.custom, viewMode])

  const openDay = (day: Date) => {
    onNavigate(new Date(day.getTime()).setHours(9), 'day')
  }

  const handleToggleStatusFilter = useCallback((bucket: CalendarTaskStatusBucket) => {
    setActiveStatusFilters((prev) => toggleCalendarStatusBucket(prev, bucket))
  }, [])

  const searchMatchingEvents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return effectiveAllEvents
    const results = effectiveAllEvents.filter(
      (ev) =>
        ev.title.toLowerCase().includes(q) ||
        (ev.projectName && ev.projectName.toLowerCase().includes(q)) ||
        ev.notes.toLowerCase().includes(q)
    )
    return results.length === effectiveAllEvents.length ? effectiveAllEvents : results
  }, [effectiveAllEvents, searchQuery])

  const matchingEvents = useMemo(
    () =>
      filterCalendarEventsByStatus(
        searchMatchingEvents,
        automationsMap,
        completedManualSet,
        activeStatusFilters,
        liveRowStatusByEventId
      ),
    [searchMatchingEvents, automationsMap, completedManualSet, activeStatusFilters, liveRowStatusByEventId]
  )

  const rangeEvents = useMemo(
    () => filterEventsInRange(effectiveAllEvents, range.startAt, range.endAt),
    [effectiveAllEvents, range.startAt, range.endAt]
  )
  const rangeSearchEvents = useMemo(
    () => searchMatchingEvents === effectiveAllEvents
      ? rangeEvents
      : filterEventsInRange(searchMatchingEvents, range.startAt, range.endAt),
    [searchMatchingEvents, effectiveAllEvents, rangeEvents, range.startAt, range.endAt]
  )

  const statusCounts = useMemo(
    () => countCalendarEventsByStatus(rangeSearchEvents, automationsMap, completedManualSet, liveRowStatusByEventId),
    [rangeSearchEvents, automationsMap, completedManualSet, liveRowStatusByEventId]
  )

  const unsearchedEvents = useMemo(
    () => filterCalendarEventsByStatus(rangeEvents, automationsMap, completedManualSet, activeStatusFilters, liveRowStatusByEventId),
    [rangeEvents, automationsMap, completedManualSet, activeStatusFilters, liveRowStatusByEventId]
  )
  const filteredEvents = useMemo(
    () => rangeSearchEvents.length === rangeEvents.length
      ? unsearchedEvents
      : filterCalendarEventsByStatus(rangeSearchEvents, automationsMap, completedManualSet, activeStatusFilters, liveRowStatusByEventId),
    [rangeSearchEvents, rangeEvents, unsearchedEvents, automationsMap, completedManualSet, activeStatusFilters, liveRowStatusByEventId]
  )

  useEffect(() => {
    if (selectedEventIds.length === 0) return
    const valid = new Set(filteredEvents.map((ev) => ev.eventId))
    setSelectedEventIds((prev) => {
      const next = prev.filter((id) => valid.has(id))
      return next.length === prev.length ? prev : next
    })
  }, [filteredEvents, selectedEventIds.length])

  useEffect(() => {
    if (!locatedEventId) return
    const timer = setTimeout(() => setLocatedEventId(null), 1600)
    return () => clearTimeout(timer)
  }, [locatedEventId])

  // Focus and scroll to a specific event when jumping from the Gantt board or execution task card
  useEffect(() => {
    if (!focusTarget || !ready || loading) return
    if (focusTarget.clearSelection) {
      setSelectedEventId(null)
      setLocatedEventId(null)
      onFocusTargetHandled?.()
      return
    }
    const matched = focusTarget.eventId
      ? effectiveAllEvents.find(
          (ev) => ev.eventId === focusTarget.eventId || ev.baseEventId === focusTarget.eventId
        ) ?? null
      : null
    if (matched) {
      if (searchQuery.trim() && !rangeSearchEvents.some((ev) => ev.eventId === matched.eventId)) {
        setSearchQuery('')
      }
      const matchedBucket = resolveCalendarTaskStatus(
        matched.eventId,
        automationsMap[matched.eventId],
        completedManualSet,
        liveRowStatusByEventId?.get(matched.eventId)
      ).bucket
      if (!activeStatusFilters.has(matchedBucket)) {
        setActiveStatusFilters((prev) => {
          const next = new Set(prev)
          next.add(matchedBucket)
          return next
        })
      }
      selectEvent(matched.eventId, false)
      setLocatedEventId(matched.eventId)
    }
    const scrollAt = matched ? matched.startAt : focusTarget.startAt
    if ((!matched || !matched.allDay) && viewMode !== 'month' && gridScrollRef.current) {
      const start = new Date(Math.max(scrollAt, range.startAt))
      const targetTop = Math.max(0, (start.getHours() + start.getMinutes() / 60 - 1.5) * HOUR_HEIGHT)
      requestAnimationFrame(() => {
        gridScrollRef.current?.scrollTo({ top: targetTop, behavior: 'smooth' })
      })
    } else if (matched && viewMode === 'month' && monthRef.current) {
      const matchedId = matched.eventId
      requestAnimationFrame(() => {
        monthRef.current
          ?.querySelector<HTMLElement>(`[data-calendar-event="${CSS.escape(matchedId)}"]`)
          ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
      })
    }
    onFocusTargetHandled?.()
  }, [
    activeStatusFilters,
    automationsMap,
    completedManualSet,
    effectiveAllEvents,
    rangeSearchEvents,
    focusTarget,
    liveRowStatusByEventId,
    loading,
    onFocusTargetHandled,
    range.startAt,
    ready,
    searchQuery,
    selectEvent,
    viewMode
  ])

  // Keyboard navigation and links from other views can select an all-day card below the fold.
  useLayoutEffect(() => {
    const pane = allDayScrollRef.current
    if (!pane || !selectedEventId || pane.scrollHeight <= pane.clientHeight) return
    if (visibleEventIds(pane, selectedEventId).has(selectedEventId)) return
    pane.querySelector<HTMLElement>(`[data-calendar-event="${CSS.escape(selectedEventId)}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [range.startAt, range.endAt, selectedEventId])

  // Recheck on every shortcut, even before scrollend.
  const getSelectedEvents = useCallback(() => {
    if (selectedEventIds.length === 0) return []
    const byId = new Map(filteredEvents.map((ev) => [ev.eventId, ev]))
    const result: CalendarEventItem[] = []
    for (const id of selectedEventIds) {
      const event = byId.get(id)
      if (!event) continue
      const pane = monthRef.current ?? (event.allDay ? allDayScrollRef.current : gridScrollRef.current)
      if (pane && !visibleEventIds(pane, event.eventId).has(event.eventId)) continue
      result.push(event)
    }
    return result
  }, [filteredEvents, selectedEventIds])

  const getSelectedEvent = useCallback(() => {
    const visible = getSelectedEvents()
    return visible.length > 0 ? visible[visible.length - 1] : null
  }, [getSelectedEvents])

  function clearHiddenSelection() {
    if (selectedEventIds.length === 0) return
    const visibleIds = new Set(getSelectedEvents().map((ev) => ev.eventId))
    setSelectedEventIds((prev) => {
      const next = prev.filter((id) => visibleIds.has(id))
      return next.length === prev.length ? prev : next
    })
  }

  const switchView = useCallback((next: CalendarViewMode) => {
    if (!range.custom && next === viewMode) return
    const at = getSelectedEvent()?.startAt ?? lastClickedSlot?.startAt ??
      scrolledMonthSlot(range, monthRef.current?.scrollTop ?? 0)
    onNavigate(at === undefined ? anchorMs : Math.max(at, range.startAt), next)
  }, [getSelectedEvent, lastClickedSlot, anchorMs, onNavigate, viewMode, range])

  const handleNavigate = useCallback(
    (direction: -1 | 1) => {
      if (range.custom) {
        applyRange(shiftTimeRange(range.selection, direction))
        return
      }
      const date = new Date(anchorMs)
      const next = viewMode === 'month'
        ? new Date(date.getFullYear(), date.getMonth() + direction, 1).getTime()
        : date.setDate(date.getDate() + direction * (viewMode === 'week' ? 7 : 1))
      onNavigate(next, viewMode)
    },
    [anchorMs, viewMode, onNavigate, range, applyRange]
  )

  const commitPendingOps = useCallback(
    async (
      updater: (prev: PendingCalendarOp[]) => PendingCalendarOp[],
      label: () => string,
      automations?: Record<string, CalendarAutomationSnapshot | null>
    ) => {
      const prevOps = pendingOpsRef.current
      const nextOps = updater(prevOps)
      // A chat edit or a push may have removed the draft while its editor was open.
      if (prevOps.length === nextOps.length && prevOps.every((op, i) => op === nextOps[i])) {
        const message = t('日程已变更，请刷新后重试')
        if (modalState.isOpen) throw new Error(message)
        onToast(message, 'error')
        return false
      }
      const prevUndo = undoStackRef.current
      const prevRedo = redoStackRef.current
      undoStackRef.current = pushCalendarHistory(prevUndo, {
        pendingOps: prevOps,
        label,
        automations
      })
      redoStackRef.current = []
      const saved = await saveDrafts(nextOps)
      if (!saved && undoStackRef.current !== prevUndo && undoStackRef.current.length > 0) {
        undoStackRef.current = prevUndo
        redoStackRef.current = prevRedo
      }
      return saved
    },
    [modalState.isOpen, onToast, saveDrafts]
  )

  const runHistoryStep = useCallback(
    (direction: 'undo' | 'redo') => {
      historyQueueRef.current = historyQueueRef.current.then(async () => {
        const sourceStack = direction === 'undo' ? undoStackRef.current : redoStackRef.current
        const targetStack = direction === 'undo' ? redoStackRef.current : undoStackRef.current
        const result = await executeCalendarHistoryStep({
          direction,
          sourceStack,
          targetStack,
          currentPendingOps: pendingOpsRef.current,
          currentAutomations: automationsMapRef.current,
          resolveEventTitle: (eventId, nextOps) => {
            const nextEvents = applyPendingOpsToEvents(
              syncedEvents,
              nextOps,
              calendars,
              defaultCalendarName
            )
            return (
              nextEvents.find((ev) => ev.eventId === eventId)?.title ??
              effectiveAllEvents.find((ev) => ev.eventId === eventId)?.title ??
              eventId
            )
          },
          saveDrafts,
          restoreAutomation: (eventId, snapshot) =>
            window.api.restoreCalendarAutomation(eventId, snapshot)
        })

        if (result.status === 'empty') {
          onToast(
            direction === 'undo' ? t('没有可撤销的日历操作') : t('没有可重做的日历操作'),
            'info'
          )
          return
        }
        if (result.status !== 'applied') return

        if (direction === 'undo') {
          undoStackRef.current = result.nextSourceStack
          redoStackRef.current = result.nextTargetStack
        } else {
          redoStackRef.current = result.nextSourceStack
          undoStackRef.current = result.nextTargetStack
        }

        if (result.automationUpdates.length > 0) {
          applyAutomationsMap((prev) => {
            const next = { ...prev }
            for (const { eventId, automation } of result.automationUpdates) {
              if (automation) next[eventId] = automation
              else delete next[eventId]
            }
            return next
          })
        }

        setUndoNotice(result.notice)
        if (result.notice) {
          const hasPersistError = result.notice.items.some((item) =>
            item.blockedReasons.includes('persist_failed')
          )
          onToast(
            direction === 'undo'
              ? t('已撤销日程操作：{0}。部分自动化配置未能撤销，请查看上方提示', result.label)
              : t('已重做日程操作：{0}。部分自动化配置未能恢复，请查看上方提示', result.label),
            hasPersistError ? 'error' : 'info'
          )
        } else {
          onToast(
            direction === 'undo'
              ? t('已撤销：{0}', result.label)
              : t('已重做：{0}', result.label),
            'info'
          )
        }
      }).catch(() => undefined)
    },
    [
      applyAutomationsMap,
      calendars,
      defaultCalendarName,
      effectiveAllEvents,
      onToast,
      saveDrafts,
      syncedEvents
    ]
  )

  const handleUndo = useCallback(() => {
    runHistoryStep('undo')
  }, [runHistoryStep])

  const handleRedo = useCallback(() => {
    runHistoryStep('redo')
  }, [runHistoryStep])

  const updateUndoNoticeItems = useCallback(
    (updater: (items: CalendarUndoBlockedItem[]) => CalendarUndoBlockedItem[]) => {
      setUndoNotice((prev) => {
        if (!prev) return null
        const nextItems = updater(prev.items)
        return nextItems.length > 0 ? { ...prev, items: nextItems } : null
      })
    },
    []
  )

  const handleDisableBlockedAutoCreate = useCallback(
    async (item: CalendarUndoBlockedItem) => {
      if (undoNoticeBusyId) return
      setUndoNoticeBusyId(item.eventId)
      try {
        const snapshot = automationToSnapshot(item.automation)
        if (snapshot) {
          const saved = await window.api.saveCalendarAutomation(item.eventId, {
            ...snapshot,
            autoCreateSession: false
          })
          applyAutomationsMap((prev) => ({ ...prev, [item.eventId]: saved }))
          const remainingReasons = item.blockedReasons.filter((r) => r !== 'persist_failed')
          if (remainingReasons.length === 0) {
            updateUndoNoticeItems((items) => items.filter((entry) => entry.eventId !== item.eventId))
          } else {
            updateUndoNoticeItems((items) =>
              items.map((entry) =>
                entry.eventId === item.eventId
                  ? {
                      ...entry,
                      automation: saved,
                      blockedReasons: remainingReasons,
                      autoCreateDisabled: true,
                      errorMessage: undefined
                    }
                  : entry
              )
            )
          }
        } else {
          const res = await window.api.deleteCalendarAutomation(item.eventId)
          applyAutomationsMap((prev) => {
            if (res.automation) return { ...prev, [item.eventId]: res.automation }
            if (!(item.eventId in prev)) return prev
            const next = { ...prev }
            delete next[item.eventId]
            return next
          })
          updateUndoNoticeItems((items) => items.filter((entry) => entry.eventId !== item.eventId))
        }
        onToast(t('已关闭「{0}」的定时自动创建', item.eventTitle), 'success')
      } catch (err) {
        onToast(err instanceof Error ? err.message : t('关闭定时自动创建失败'), 'error')
      } finally {
        setUndoNoticeBusyId(null)
      }
    },
    [applyAutomationsMap, onToast, undoNoticeBusyId, updateUndoNoticeItems]
  )

  const handleStopBlockedSubtask = useCallback(
    async (item: CalendarUndoBlockedItem) => {
      if (undoNoticeBusyId) return
      setUndoNoticeBusyId(item.eventId)
      try {
        const res = await window.api.stopSubtask({ eventId: item.eventId, reason: 'undo_stop' })
        if (!res.ok) {
          onToast(res.error || t('关闭自动化任务失败'), 'error')
          return
        }
        const latest = await window.api.listCalendarAutomations().catch(() => null)
        if (latest) {
          applyAutomationsMap(() => Object.fromEntries(latest.map((a) => [a.eventId, a])))
        } else {
          applyAutomationsMap((prev) => {
            const current = prev[item.eventId]
            if (!current) return prev
            return {
              ...prev,
              [item.eventId]: {
                ...current,
                autoCreateSession: false,
                runState: 'cancelled',
                closedReason: 'undo_stop',
                closedAt: Date.now()
              }
            }
          })
        }
        updateUndoNoticeItems((items) => items.filter((entry) => entry.eventId !== item.eventId))
        onToast(t('已停止并关闭「{0}」的自动化任务', item.eventTitle), 'success')
      } catch (err) {
        onToast(err instanceof Error ? err.message : t('关闭自动化任务失败'), 'error')
      } finally {
        setUndoNoticeBusyId(null)
      }
    },
    [applyAutomationsMap, onToast, undoNoticeBusyId, updateUndoNoticeItems]
  )

  const handleOpenBlockedEvent = useCallback(
    (eventId: string) => {
      const target = effectiveAllEvents.find((ev) => ev.eventId === eventId)
      if (!target) {
        onToast(t('日程已不存在，请刷新后重试'), 'info')
        return
      }
      setSelectedEventId(target.eventId)
      setModalState({ isOpen: true, mode: 'edit', event: target })
    },
    [effectiveAllEvents, onToast, setSelectedEventId]
  )

  const handleCreateBatch = useCallback(
    async (inputs: CreateCalendarEventInput[], label: () => string) => {
      if (inputs.length === 0) return []
      const baseTs = Date.now()
      const created = inputs.map((input, idx) => ({
        tempId: `local-${baseTs}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
        input
      }))
      const savedDraft = await commitPendingOps(
        (prev) => [...prev, ...created.map(({ tempId, input }) => ({ kind: 'create' as const, tempId, input }))],
        label
      )
      if (!savedDraft) return []
      const ids = created.map((c) => c.tempId)
      selectionAnchorRef.current = ids[ids.length - 1] ?? null
      setSelectedEventIds(ids)
      return ids
    },
    [commitPendingOps]
  )

  const handleCreate = useCallback(
    async (
      input: CreateCalendarEventInput,
      automation?: CalendarEventAutomationInput | null
    ) => {
      const tempId = `local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
      const savedDraft = await commitPendingOps(
        (prev) => [...prev, { kind: 'create', tempId, input }],
        () => t('新建「{0}」', input.title),
        automation ? { [tempId]: null } : undefined
      )
      if (!savedDraft) return
      setSelectedEventId(tempId)

      if (automation) {
        try {
          const saved = await window.api.saveCalendarAutomation(tempId, automation)
          applyAutomationsMap((prev) => ({ ...prev, [tempId]: saved }))
        } catch (err) {
          onToast(err instanceof Error ? err.message : t('保存自动化配置失败'), 'error')
        }
      }
    },
    [applyAutomationsMap, commitPendingOps, onToast, setSelectedEventId]
  )

  const handleUpdate = useCallback(
    async (
      input: UpdateCalendarEventInput,
      automation?: CalendarEventAutomationInput | null
    ) => {
      const prevAuto = automationsMapRef.current[input.eventId] ?? null
      const prevAutoSnap = automationToSnapshot(prevAuto)
      const willRearmMissed =
        automation === undefined &&
        Boolean(
          prevAuto &&
            prevAuto.autoCreateSession &&
            prevAuto.status === 'missed' &&
            input.startAt > Date.now() - 15 * 60_000
        )
      const autoChanged =
        automation !== undefined
          ? !areAutomationSnapshotsEqual(
              prevAutoSnap,
              automationInputToSnapshot(automation, prevAuto)
            )
          : willRearmMissed

      const savedDraft = await commitPendingOps(
        (prev) => {
          if (input.eventId.startsWith('local-')) {
            return prev.map((op) =>
              op.kind === 'create' && op.tempId === input.eventId
                ? {
                    kind: 'create',
                    tempId: op.tempId,
                    input: {
                      reviewScope: input.reviewScope === undefined ? op.input.reviewScope : input.reviewScope,
                      projectName: input.projectName,
                      title: input.title,
                      startAt: input.startAt,
                      endAt: input.endAt,
                      allDay: input.allDay,
                      notes: input.notes,
                      calendarName: input.calendarName
                    }
                  }
                : op
            )
          }
          const filtered = prev.filter(
            (op) => !(op.kind === 'update' && op.eventId === input.eventId)
          )
          const prior = prev.find(op => op.kind === 'update' && op.eventId === input.eventId)
          if (input.reviewScope === undefined && prior?.kind === 'update') {
            input = { ...input, reviewScope: prior.input.reviewScope }
          }
          return [...filtered, { kind: 'update', eventId: input.eventId, input }]
        },
        () => t('修改「{0}」', input.title),
        autoChanged ? { [input.eventId]: prevAutoSnap } : undefined
      )

      if (!savedDraft) return
      if (automation !== undefined) {
        try {
          if (automation === null) {
            const res = await window.api.deleteCalendarAutomation(input.eventId)
            applyAutomationsMap((prev) => {
              if (res.automation) return { ...prev, [input.eventId]: res.automation }
              if (!(input.eventId in prev)) return prev
              const next = { ...prev }
              delete next[input.eventId]
              return next
            })
          } else {
            const saved = await window.api.saveCalendarAutomation(input.eventId, automation)
            applyAutomationsMap((prev) => ({ ...prev, [input.eventId]: saved }))
          }
        } catch (err) {
          onToast(err instanceof Error ? err.message : t('保存自动化配置失败'), 'error')
        }
      } else if (willRearmMissed && prevAuto) {
        // Drag/resize reschedule: if a missed event is moved back into the future, re-arm it
        void window.api
          .saveCalendarAutomation(input.eventId, {
            projectId: prevAuto.projectId,
            projectName: prevAuto.projectName,
            projectPath: prevAuto.projectPath,
            agentTool: prevAuto.agentTool,
            agentModel: prevAuto.agentModel,
            agentEffort: prevAuto.agentEffort,
            autoCreateSession: prevAuto.autoCreateSession,
            createWorktree: prevAuto.createWorktree,
            baseBranch: prevAuto.baseBranch,
            resetStatusToPending: true
          })
          .then((saved) => {
            applyAutomationsMap((prev) => ({ ...prev, [input.eventId]: saved }))
          })
          .catch(() => {
            // Ignore
          })
      }
    },
    [applyAutomationsMap, commitPendingOps, onToast]
  )

  const handleDelete = useCallback(
    async (input: DeleteCalendarEventInput, titleHint?: string) => {
      const automation = automationsMapRef.current[input.eventId] ?? null
      if (input.span === 'futureEvents') {
        // A local conflict must not clear the undo history needed to resolve it.
        checkSeriesDeletes(syncedEvents, [
          ...pendingOpsRef.current.filter(op => op.kind === 'create' || op.eventId !== input.eventId),
          { kind: 'delete', eventId: input.eventId, input }
        ])
      }
      if (automation?.autoCreateSession || automation?.createdSessionId || input.span === 'futureEvents') {
        const scope = input.span === 'futureEvents' ? t('此日程及将来所有重复日程') : t('此日程')
        const hasIrreversible = getAutomationUndoBlockedReasons(automation).length > 0
        const warning = hasIrreversible ? t('撤销日程删除不会恢复自动化设置。') : ''
        if (!window.confirm(t('删除{0}？{1}', scope, warning))) return false
      }
      const savedDraft = await commitPendingOps(
        (prev) => {
          if (input.eventId.startsWith('local-')) {
            return prev.filter((op) => !(op.kind === 'create' && op.tempId === input.eventId))
          }
          const filtered = prev.filter(
            (op) => !(op.kind === 'update' && op.eventId === input.eventId)
          )
          return [...filtered, { kind: 'delete', eventId: input.eventId, input }]
        },
        () => titleHint ? t('删除「{0}」', titleHint) : t('删除日程'),
        automation ? { [input.eventId]: automationToSnapshot(automation) } : undefined
      )

      if (!savedDraft) return false
      try {
        const res = await window.api.deleteCalendarAutomation(input.eventId)
        applyAutomationsMap((prev) => {
          if (res.automation) return { ...prev, [input.eventId]: res.automation }
          if (!(input.eventId in prev)) return prev
          const next = { ...prev }
          delete next[input.eventId]
          return next
        })
        if (automation?.tagId) {
          void window.api.listTags().then(setTags).catch(() => undefined)
        }
      } catch {
        // Ignore cleanup failure
      }
      return true
    },
    [applyAutomationsMap, commitPendingOps, syncedEvents]
  )

  const handlePushToMac = useCallback(async () => {
    if (syncing || loading || !ready) return
    if (!pendingOpsRef.current.length) {
      onToast(t('没有待推送的改动'), 'info')
      return
    }

    setSyncing(true)
    try {
      const { succeeded, errors } = await window.api.pushCalendarChanges(pendingOpsRef.current)
      onSync()
      if (errors.length) {
        onToast(t('已推送 {0} 项，{1} 项异常：{2}', succeeded, errors.length, errors[0]), 'error')
      } else {
        onToast(t('已将 {0} 项改动同步到 Mac 日历', succeeded), 'success')
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error')
      onSync()
    } finally {
      setSyncing(false)
    }
  }, [loading, onSync, onToast, ready, syncing])

  const handlePullFromMac = useCallback(async () => {
    if (syncing || loading) return
    if (await loadEvents()) {
      onToast(pendingOpsRef.current.length
        ? t('已更新当前视图，保留了本地待推送改动')
        : t('已从 Mac 日历更新当前视图'), 'success')
    }
  }, [loading, loadEvents, onToast, syncing])

  const handleCopyEvents = useCallback(
    (targets: CalendarEventItem[]) => {
      if (targets.length === 0) return
      setClipboardEvents(targets)
      onToast(
        targets.length === 1
          ? t('已复制「{0}」', targets[0].title)
          : t('已复制 {0} 条日程', targets.length),
        'info'
      )
    },
    [onToast]
  )

  const removeEvent = useCallback(
    async (ev: CalendarEventItem, cut = false) => {
      if (ev.isReadOnly) {
        onToast(t('只读日历不支持剪切或删除'), 'error')
        return
      }
      const removed = await handleDelete(
        {
          eventId: ev.eventId,
          baseEventId: ev.baseEventId,
          occurrenceAt: ev.occurrenceAt,
          span: 'thisEvent'
        },
        ev.title
      )
      if (!removed) return
      if (cut) setClipboardEvents([ev])
      const mac = isMacPlatform()
      onToast(
        cut
          ? mac
            ? t('已剪切「{0}」，点击目标时段按 ⌘V 粘贴', ev.title)
            : t('已剪切「{0}」，点击目标时段按 Ctrl+V 粘贴', ev.title)
          : mac
            ? t('已删除「{0}」（⌘Z 可撤销）', ev.title)
            : t('已删除「{0}」（Ctrl+Z 可撤销）', ev.title),
        'info'
      )
    },
    [handleDelete, onToast]
  )

  const removeEvents = useCallback(
    async (targets: CalendarEventItem[], cut = false) => {
      if (targets.length === 0) return
      if (targets.length === 1) {
        await removeEvent(targets[0], cut)
        return
      }
      const writable = targets.filter((ev) => !ev.isReadOnly)
      if (writable.length === 0) {
        onToast(t('只读日历不支持剪切或删除'), 'error')
        return
      }
      const hasAuto = writable.some((ev) => {
        const auto = automationsMapRef.current[ev.eventId]
        return Boolean(auto?.autoCreateSession || auto?.createdSessionId)
      })
      if (hasAuto) {
        const hasIrreversible = writable.some(
          (ev) => getAutomationUndoBlockedReasons(automationsMapRef.current[ev.eventId]).length > 0
        )
        const warning = hasIrreversible ? t('撤销日程删除不会恢复自动化设置。') : ''
        if (!window.confirm(t('删除所选 {0} 条日程？{1}', writable.length, warning))) return
      }
      const deletedAutomations: Record<string, CalendarAutomationSnapshot | null> = {}
      for (const ev of writable) {
        const auto = automationsMapRef.current[ev.eventId]
        if (auto) deletedAutomations[ev.eventId] = automationToSnapshot(auto)
      }
      const savedDraft = await commitPendingOps(
        (prev) => {
          let next = prev
          for (const ev of writable) {
            if (ev.eventId.startsWith('local-')) {
              next = next.filter((op) => !(op.kind === 'create' && op.tempId === ev.eventId))
            } else {
              next = next.filter((op) => !(op.kind === 'update' && op.eventId === ev.eventId))
              next = [
                ...next,
                {
                  kind: 'delete',
                  eventId: ev.eventId,
                  input: {
                    eventId: ev.eventId,
                    baseEventId: ev.baseEventId,
                    occurrenceAt: ev.occurrenceAt,
                    span: 'thisEvent'
                  }
                }
              ]
            }
          }
          return next
        },
        () => t('删除 {0} 条日程', writable.length),
        Object.keys(deletedAutomations).length > 0 ? deletedAutomations : undefined
      )
      if (!savedDraft) return
      const preserved = new Map<string, CalendarEventAutomation>()
      await Promise.all(
        writable.map((ev) =>
          window.api
            .deleteCalendarAutomation(ev.eventId)
            .then((res) => {
              if (res.automation) preserved.set(ev.eventId, res.automation)
            })
            .catch(() => {
              // Ignore cleanup failure
            })
        )
      )
      applyAutomationsMap((prev) => {
        const next = { ...prev }
        let changed = false
        for (const ev of writable) {
          const kept = preserved.get(ev.eventId)
          if (kept) {
            next[ev.eventId] = kept
            changed = true
          } else if (ev.eventId in next) {
            delete next[ev.eventId]
            changed = true
          }
        }
        return changed ? next : prev
      })
      if (cut) setClipboardEvents(writable)
      setSelectedEventId(null)
      const mac = isMacPlatform()
      onToast(
        cut
          ? mac
            ? t('已剪切 {0} 条日程，点击目标时段按 ⌘V 粘贴', writable.length)
            : t('已剪切 {0} 条日程，点击目标时段按 Ctrl+V 粘贴', writable.length)
          : mac
            ? t('已删除 {0} 条日程（⌘Z 可撤销）', writable.length)
            : t('已删除 {0} 条日程（Ctrl+Z 可撤销）', writable.length),
        'info'
      )
    },
    [applyAutomationsMap, commitPendingOps, onToast, removeEvent, setSelectedEventId]
  )

  const handlePasteEvents = useCallback(
    (targetSlot?: { startAt: number; allDay?: boolean } | null) => {
      if (clipboardEvents.length === 0) return
      const slot = targetSlot ?? lastClickedSlot
      const plans = computeBatchPasteTargets(clipboardEvents, slot)
      if (plans.length === 0) return

      const inputs: CreateCalendarEventInput[] = plans.map(({ source, startAt, endAt, allDay }) => ({
        ...(source.reviewScope && !allDay && {reviewScope:source.reviewScope}),
        projectName: source.projectName ?? '',
        title: source.title,
        startAt,
        endAt,
        allDay,
        notes: source.notes,
        calendarName: source.isReadOnly
          ? defaultWriteCalendar || undefined
          : source.calendarName
      }))

      if (inputs.length === 1) {
        void handleCreate(inputs[0])
      } else {
        void handleCreateBatch(inputs, () => t('粘贴 {0} 条日程', inputs.length))
      }

      const lastPlan = plans[plans.length - 1]
      setLastClickedSlot({
        startAt: lastPlan.allDay ? lastPlan.endAt + 1 : lastPlan.endAt,
        allDay: lastPlan.allDay
      })
      onToast(
        inputs.length === 1
          ? t('已粘贴「{0}」', inputs[0].title)
          : t('已粘贴 {0} 条日程', inputs.length),
        'success'
      )
    },
    [clipboardEvents, defaultWriteCalendar, handleCreate, handleCreateBatch, lastClickedSlot, onToast]
  )

  const handleDuplicateEvents = useCallback(
    (targets: CalendarEventItem[]) => {
      if (targets.length === 0) return
      const inputs: CreateCalendarEventInput[] = targets.map((ev) => {
        const durationMs = Math.max(15 * 60_000, ev.endAt - ev.startAt)
        const startAt = ev.allDay ? addDays(startOfDay(ev.startAt), 1).getTime() : ev.endAt
        const endAt = ev.allDay ? endOfDay(startAt).getTime() : startAt + durationMs
        return {
          ...(ev.reviewScope && {reviewScope:ev.reviewScope}),
          projectName: ev.projectName ?? '',
          title: ev.title,
          startAt,
          endAt,
          allDay: ev.allDay,
          notes: ev.notes,
          calendarName: ev.isReadOnly ? defaultWriteCalendar || undefined : ev.calendarName
        }
      })
      if (inputs.length === 1) {
        void handleCreate(inputs[0])
        onToast(t('已创建副本「{0}」', inputs[0].title), 'success')
      } else {
        void handleCreateBatch(inputs, () => t('复制 {0} 条日程', inputs.length))
        onToast(t('已创建 {0} 个副本', inputs.length), 'success')
      }
    },
    [defaultWriteCalendar, handleCreate, handleCreateBatch, onToast]
  )

  const openNewEventModal = useCallback(() => {
    const slot = lastClickedSlot && (lastClickedSlot.allDay || lastClickedSlot.startAt >= range.startAt) &&
      lastClickedSlot.startAt < range.endAt ? lastClickedSlot : null
    const start = new Date(anchorMs)
    const now = new Date()
    start.setHours(isSameDay(start, now) ? Math.min(23, now.getHours() + 1) : 9, 0, 0, 0)
    const baseStart = slot?.startAt ?? scrolledMonthSlot(range, monthRef.current?.scrollTop ?? 0) ??
      exactStart ?? start.getTime()
    const allDay = Boolean(slot?.allDay)
    setModalState({
      isOpen: true,
      mode: 'create',
      startAt: baseStart,
      endAt: allDay ? endOfDay(baseStart).getTime()
        : range.custom ? Math.min(baseStart + 3600_000, range.endAt) : baseStart + 3600_000,
      allDay
    })
  }, [anchorMs, lastClickedSlot, range, exactStart])

  useEffect(()=>{
    if (ready && createOnOpen) {
      openNewEventModal()
      onCreateOpened?.()
    }
  },[ready,createOnOpen,onCreateOpened,openNewEventModal])

  const selectAdjacentEvent = useCallback(
    (direction: 1 | -1) => {
      const visible = monthRef.current && visibleEventIds(monthRef.current)
      const candidates = visible ? filteredEvents.filter(ev => visible.has(ev.eventId)) : filteredEvents
      const nextId = pickAdjacentEventId(candidates, selectedEventId, direction)
      if (!nextId) return
      selectEvent(nextId)
      calendarRef.current?.focus({ preventScroll: true })
      const targetEv = filteredEvents.find((ev) => ev.eventId === nextId)
      if (targetEv && !targetEv.allDay && viewMode !== 'month' && gridScrollRef.current) {
        // Overnight events may start before the first displayed day.
        const start = new Date(Math.max(targetEv.startAt, range.startAt))
        const targetTop = Math.max(0, (start.getHours() + start.getMinutes() / 60 - 1.5) * HOUR_HEIGHT)
        gridScrollRef.current.scrollTo({ top: targetTop, behavior: 'smooth' })
      }
    },
    [filteredEvents, selectedEventId, selectEvent, viewMode, range.startAt]
  )

  const adjustSelectedEvents = useCallback(
    (targets: CalendarEventItem[], adjustment: CalendarTimeAdjustment) => {
      const moving = adjustment.kind === 'move'
      const writable = targets.filter((ev) => !ev.isReadOnly && (moving || !ev.allDay))
      if (writable.length === 0) {
        if (targets.some((ev) => ev.isReadOnly)) onToast(t('只读日历不支持修改'), 'error')
        return
      }
      const updates = computeEventTimeUpdates(writable, adjustment)
      if (!updates) {
        onToast(t('时钟调整导致目标时间不存在或重复，日程未更改'), 'error')
        return
      }
      if (updates.length === 0) return
      if (moving ? writable.length === 1 : updates.length === 1) {
        const { ev, startAt, endAt } = updates[0]
        void handleUpdate({
          eventId: ev.eventId,
          baseEventId: ev.baseEventId,
          occurrenceAt: ev.occurrenceAt,
          span: 'thisEvent',
          ...(ev.reviewScope && {reviewScope:ev.reviewScope}),
          projectName: ev.projectName ?? '',
          title: ev.title,
          startAt,
          endAt,
          allDay: ev.allDay,
          notes: ev.notes,
          calendarName: ev.calendarName
        })
        return
      }
      void commitPendingOps(
        (prev) => {
          let next = prev
          for (const { ev, startAt, endAt } of updates) {
            const payload: UpdateCalendarEventInput = {
              eventId: ev.eventId,
              baseEventId: ev.baseEventId,
              occurrenceAt: ev.occurrenceAt,
              span: 'thisEvent',
              projectName: ev.projectName ?? '',
              title: ev.title,
              startAt,
              endAt,
              allDay: ev.allDay,
              notes: ev.notes,
              calendarName: ev.calendarName
            }
            if (ev.eventId.startsWith('local-')) {
              next = next.map((op) =>
                op.kind === 'create' && op.tempId === ev.eventId
                  ? { ...op, input: { ...op.input, startAt, endAt } }
                  : op
              )
            } else {
              next = next.filter((op) => !(op.kind === 'update' && op.eventId === ev.eventId))
              next = [...next, { kind: 'update', eventId: ev.eventId, input: payload }]
            }
          }
          return next
        },
        () => moving ? t('移动 {0} 条日程', updates.length) : t('调整 {0} 条日程时长', updates.length)
      )
    },
    [commitPendingOps, handleUpdate, onToast]
  )

  const getVisibleEventIds = useCallback(() => {
    const pane = monthRef.current ?? gridScrollRef.current
    if (!pane) return new Set<string>()
    const visibleIds = visibleEventIds(pane)
    if (allDayScrollRef.current) {
      for (const id of visibleEventIds(allDayScrollRef.current)) visibleIds.add(id)
    }
    return visibleIds
  }, [])

  const selectAllVisibleEvents = useCallback(() => {
    const visibleIds = getVisibleEventIds()
    const targets = filteredEvents.filter((ev) => visibleIds.has(ev.eventId))
    if (targets.length === 0) return
    const ids = targets.map((ev) => ev.eventId)
    selectionAnchorRef.current = ids[0]
    setSelectedEventIds(ids)
    setLastClickedSlot(null)
    onToast(t('已全选当前视图 {0} 条日程', ids.length), 'info')
  }, [filteredEvents, getVisibleEventIds, onToast])

  useCalendarKeyboard({
    disabled:
      shortcutsDisabled ||
      !ready ||
      syncing ||
      modalState.isOpen ||
      Boolean(contextMenu) ||
      calendarPullDecision === 'pending',
    calendarRef,
    searchInputRef,
    activeDragCleanupRef,
    filteredEventsCount: filteredEvents.length,
    clipboardEventsCount: clipboardEvents.length,
    hasLastClickedSlot: Boolean(lastClickedSlot),
    getSelectedEvent,
    getSelectedEvents,
    onSwitchView: switchView,
    onGoToToday: goToToday,
    onOpenNewEvent: openNewEventModal,
    onEditEvent: (event) => setModalState({ isOpen: true, mode: 'edit', event }),
    onNavigate: handleNavigate,
    onPullFromMac: () => void handlePullFromMac(),
    onPushToMac: () => void handlePushToMac(),
    onUndo: handleUndo,
    onRedo: handleRedo,
    onCopyEvents: handleCopyEvents,
    onRemoveEvents: (targets, cut) => void removeEvents(targets, cut),
    onPasteEvents: () => handlePasteEvents(),
    onDuplicateEvents: handleDuplicateEvents,
    onAdjustSelectedEvents: adjustSelectedEvents,
    onSelectAllVisibleEvents: selectAllVisibleEvents,
    onSelectAdjacentEvent: selectAdjacentEvent,
    onClearSelection: () => {
      setSelectedEventId(null)
      setLastClickedSlot(null)
    }
  })

  const reviews = useMemo(() => new Map(reviewWindows?.map(slot => [slot.eventId, slot])), [reviewWindows])
  const recentAutoAttachedRef = useRef<{ eventId: string; at: number } | null>(null)
  function syncChatAttachmentForEventClick(ev: CalendarEventItem, additive: boolean, wasSelected: boolean) {
    if (!additive && reviews.has(ev.eventId) && onReviewWindow) return onReviewWindow(ev.eventId)
    if (!autoAttachOnClick) {
      if (!additive) onSyncTaskCardForEvent?.(ev, automationsMap[ev.eventId] ?? null)
      return
    }
    if (!onAttachEventToChat) return
    if (additive && wasSelected) {
      recentAutoAttachedRef.current = null
      if (attachedEventIds?.has(ev.eventId)) {
        onAttachEventToChat(ev, { toggle: true })
      }
      return
    }
    const wasAttached = Boolean(attachedEventIds?.has(ev.eventId))
    onAttachEventToChat(ev)
    if (!additive && !wasAttached) {
      recentAutoAttachedRef.current = { eventId: ev.eventId, at: Date.now() }
    } else {
      recentAutoAttachedRef.current = null
    }
  }

  function applyRangeSelection(ev: CalendarEventItem) {
    const anchor = selectionAnchorRef.current ?? selectedEventId
    const ids = selectEventRange(filteredEvents, anchor, ev.eventId, getVisibleEventIds())
    if (!ids.length) return
    // If the old anchor scrolled out of view, start a new range here.
    if (ids.length === 1) selectionAnchorRef.current = ev.eventId
    setSelectedEventIds(ids)
    setLastClickedSlot(null)
    if (autoAttachOnClick && onAttachEventToChat) {
      const byId = new Map(filteredEvents.map((item) => [item.eventId, item]))
      for (const id of ids) {
        const target = byId.get(id)
        if (target) onAttachEventToChat(target)
      }
    }
  }

  function renderCompactEventLabel(event: CalendarEventItem, selected: boolean, accentColor: string) {
    const slot = reviews.get(event.eventId)
    if (slot) return <span className={`truncate text-[11px] ${selected ? 'text-white' : 'text-violet-700'}`}>
      {event.title} · {t('{0} 项', slot.entries.length)} · {t('{0} 分', slot.used)}
    </span>
    const automation = automationsMap[event.eventId]
    const liveRowStatus = liveRowStatusByEventId?.get(event.eventId)
    const taskStatus = resolveCalendarTaskStatus(
      event.eventId,
      automation,
      completedManualSet,
      liveRowStatus
    )
    const isCompleted = taskStatus.bucket === 'completed'
    const isCancelled = taskStatus.detail === 'closed_cancelled'
    const statusLabel = calendarTaskStatusLabel(taskStatus, automation, liveRowStatus)
    const dotClass = selected
      ? 'bg-white'
      : taskStatus.detail === 'failed'
        ? 'bg-[#DC2626]'
        : taskStatus.detail === 'needs_attention'
          ? 'bg-[#D97706]'
          : taskStatus.bucket === 'in_progress'
            ? 'bg-[#245BDB]'
            : 'bg-[#8F959E]'
    return (
      <>
        <span
          data-calendar-status-pill={taskStatus.bucket}
          title={statusLabel}
          className="inline-flex items-center justify-center shrink-0"
        >
          {isCompleted && !isCancelled ? (
            <Check
              className={`size-2.5 shrink-0 ${selected ? 'text-white' : 'text-[#15803D]'}`}
              strokeWidth={3}
            />
          ) : (
            <span aria-hidden="true" className={`size-1.5 rounded-full shrink-0 ${dotClass}`} />
          )}
        </span>
        {attachedEventIds?.has(event.eventId) && (
          <AtSign className={`size-3 shrink-0 ${selected ? 'text-white' : 'text-[#15803D]'}`} />
        )}
        {(automation || event.projectName) && (
          <TaskMetaBadges
            priority={automation?.priority ?? 'P1'}
            sourceKind={automation?.sourceKind}
            size="xs"
            inverted={selected}
            className="@max-[150px]/event:hidden"
          />
        )}
        {event.projectName && (
          <span
            style={selected ? undefined : { color: accentColor }}
            className="font-semibold truncate max-w-[25%] @max-[220px]/event:hidden"
          >
            [{event.projectName}]
          </span>
        )}
        <span
          className={`truncate ${
            selected
              ? isCompleted
                ? 'text-white/90 font-medium line-through'
                : 'text-white font-medium'
              : isCompleted
                ? 'text-[#646A73] line-through opacity-75'
                : 'text-[#1F2329]'
          }`}
        >
          {event.title}
        </span>
      </>
    )
  }

  const openSubsessionForEvent = useCallback((event: CalendarEventItem) => {
    if (reviews.has(event.eventId) && onReviewWindow) {
      onReviewWindow(event.eventId)
      return
    }
    const auto = automationsMap[event.eventId] ?? null
    const hasSubsessionLink = Boolean(event.projectName || auto)
    if (hasSubsessionLink && onOpenSubsession) {
      onOpenSubsession(event, auto)
      return
    }
    setModalState({ isOpen: true, mode: 'edit', event })
  }, [automationsMap, onOpenSubsession, onReviewWindow, reviews])

  const eventHandlers = useCallback((event: CalendarEventItem) => {
    return {
      'data-calendar-event': event.eventId,
      'aria-label': event.title,
      onDoubleClick(e: React.MouseEvent) {
        e.stopPropagation()
        const recent = recentAutoAttachedRef.current
        recentAutoAttachedRef.current = null
        if (
          recent &&
          recent.eventId === event.eventId &&
          Date.now() - recent.at <= 1500 &&
          attachedEventIds?.has(event.eventId)
        ) {
          onAttachEventToChat?.(event, { toggle: true })
        }
        openSubsessionForEvent(event)
      },
      onContextMenu(e: React.MouseEvent) {
        e.preventDefault()
        e.stopPropagation()
        if (!selectedEventIdSet.has(event.eventId)) {
          selectEvent(event.eventId, false)
        }
        setContextMenu({ kind: 'event', x: e.clientX, y: e.clientY, event })
      }
    }
  }, [attachedEventIds, onAttachEventToChat, openSubsessionForEvent, selectEvent, selectedEventIdSet])

  const todayDate = useMemo(() => startOfDay(nowMs), [nowMs])

  function locateEvent(day: number, event: AgendaItem) {
    const focus = planFocus(day, event, range.selection)
    const visible = viewMode !== 'month' && focus.visible
    const at = event.allDay ? new Date(day).setHours(9) : focus.time
    if (!visible) onNavigate(at, 'day')
    selectEvent(event.eventId)
    if (!event.allDay && gridScrollRef.current) {
      gridScrollRef.current.scrollTop = Math.max(0, localGridMinute(at) / 60 - 1) * HOUR_HEIGHT
    }
    calendarRef.current?.focus({ preventScroll: true })
  }

  const unavailable = syncing || !ready || calendarPullDecision === 'loading' || calendarPullDecision === 'pending'
  const disabled = modalState.isOpen || unavailable
  // The editor already covers the canvas and traps Tab. Toggling inherited
  // inert on every card forces a full style recalculation on open AND close.
  const blockCanvas = modalState.isOpen ? (event: React.SyntheticEvent) => {
    event.preventDefault()
    event.stopPropagation()
  } : undefined

  return (
    <div ref={calendarRef} tabIndex={-1} className="flex-1 flex min-w-0 h-full overflow-hidden bg-[#F5F6F7] outline-none">
      {/* Left macOS-style Calendar Canvas (Orca rounded-tl white card) */}
      <div
        inert={unavailable}
        aria-hidden={modalState.isOpen || undefined}
        onClickCapture={blockCanvas}
        onDoubleClickCapture={blockCanvas}
        onMouseDownCapture={blockCanvas}
        onContextMenuCapture={blockCanvas}
        onKeyDownCapture={blockCanvas}
        onFocusCapture={modalState.isOpen ? (event) => {
          const editor = calendarRef.current?.querySelector<HTMLElement>('form[aria-labelledby="calendar-editor-title"]')
          const previous = event.relatedTarget
          if (previous instanceof HTMLElement && editor?.contains(previous)) previous.focus({ preventScroll: true })
          else editor?.querySelector<HTMLElement>('button:enabled, input:enabled')?.focus({ preventScroll: true })
        } : undefined}
        className="@container relative flex-1 flex flex-col min-w-0 h-full overflow-hidden bg-white rounded-tl-xl border-t border-l border-[#E2E4E8]">
        {/* Top Calendar Bar */}
        <CalendarToolbar
          sidebar={sidebar}
          ready={ready}
          disabled={disabled}
          anchorMs={anchorMs}
          todayDate={todayDate}
          range={range}
          viewMode={viewMode}
          matchingEvents={matchingEvents}
          automationsMap={automationsMap}
          hasCache={hasCache}
          searchQuery={searchQuery}
          onSearchQueryChange={setSearchQuery}
          onSearchEscape={() => calendarRef.current?.focus({ preventScroll: true })}
          searchInputRef={searchInputRef}
          activeStatusFilters={activeStatusFilters}
          statusCounts={statusCounts}
          onToggleStatusFilter={handleToggleStatusFilter}
          pendingOpsCount={pendingOps.length}
          loading={loading}
          syncing={syncing}
          onOpenNewEvent={openNewEventModal}
          onOpenPreviewDay={(day) => {
            setSelectedEventId(null)
            openDay(new Date(day))
            calendarRef.current?.focus({ preventScroll: true })
          }}
          onLocateEvent={locateEvent}
          onApplyRange={applyRange}
          onSwitchView={switchView}
          onNavigate={handleNavigate}
          onGoToToday={goToToday}
          onPushToMac={() => void handlePushToMac()}
          onPullFromMac={() => void handlePullFromMac()}
        />

        {/* Permission Error Banner */}
        {permissionError && (
          <div className="px-4 py-2 bg-[#FFF7E6] border-b border-[#FFE2A8] flex items-center justify-between gap-2 text-xs text-[#9A4E00] shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <AlertTriangle className="w-4 h-4 text-[#FF8800] shrink-0" />
              <span role="alert" title={permissionError} className="truncate">{permissionError}</span>
            </div>
            <button
              type="button"
              onClick={() => void handlePullFromMac()}
              className="shrink-0 px-2.5 py-1 rounded bg-white border border-[#FFD180] font-medium cursor-pointer"
            >
              {t('重试')}
            </button>
          </div>
        )}

        {/* Partial / Non-Undoable Automation Notice Banner */}
        {undoNotice && (
          <div
            role="alert"
            className="px-4 py-2.5 bg-[#FFF7E6] border-b border-[#FFE2A8] text-xs text-[#9A4E00] shrink-0 space-y-2"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2 min-w-0">
                <AlertTriangle className="w-4 h-4 text-[#D97706] shrink-0 mt-0.5" />
                <div className="space-y-1 min-w-0">
                  <div className="font-medium text-[#7A3E00]">
                    {undoNotice.direction === 'undo'
                      ? t('已撤销日程操作：{0}。以下已触发或含外部副作用的配置未能完全撤销，当前仍生效：', undoNotice.actionLabel)
                      : t('已重做日程操作：{0}。以下已触发或含外部副作用的配置未能完全恢复，当前仍生效：', undoNotice.actionLabel)}
                  </div>
                  <div className="space-y-1.5">
                    {undoNotice.items.map((item) => {
                      const canDisable = canDisableAutoCreateDirectly(item)
                      const canStop = canStopSubtaskDirectly(item)
                      const hasEvent = effectiveAllEvents.some((ev) => ev.eventId === item.eventId)
                      const busy = undoNoticeBusyId === item.eventId
                      return (
                        <div
                          key={item.eventId}
                          className="flex flex-wrap items-center justify-between gap-2 bg-white/80 border border-[#FFE2A8] rounded-md px-2.5 py-1.5"
                        >
                          <div className="min-w-0 text-[11px] text-[#7A3E00] leading-relaxed">
                            <span className="font-semibold text-[#1F2329]">
                              「{item.eventTitle}」
                            </span>
                            <span className="mx-1 text-[#B45309]">·</span>
                            <span>{describeBlockedAutomationItem(item)}</span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {canDisable && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleDisableBlockedAutoCreate(item)}
                                className="px-2 py-1 rounded bg-[#B42318] hover:bg-[#912018] text-white font-medium text-[11px] cursor-pointer disabled:opacity-50"
                              >
                                {t('关闭定时启动')}
                              </button>
                            )}
                            {canStop && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleStopBlockedSubtask(item)}
                                className="px-2 py-1 rounded bg-[#D97706] hover:bg-[#B45309] text-white font-medium text-[11px] cursor-pointer disabled:opacity-50"
                              >
                                {t('停止并关闭自动化')}
                              </button>
                            )}
                            {hasEvent && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => handleOpenBlockedEvent(item.eventId)}
                                className="px-2 py-1 rounded bg-white hover:bg-[#FFFBEB] border border-[#FFD180] text-[#9A4E00] font-medium text-[11px] cursor-pointer disabled:opacity-50"
                              >
                                {t('查看日程配置')}
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>
              </div>
              <button
                type="button"
                aria-label={t('关闭提示')}
                onClick={() => setUndoNotice(null)}
                className="shrink-0 p-1 rounded hover:bg-[#FFEBC2] text-[#9A4E00] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* Calendar Body */}
        {viewMode === 'month' ? (
          <CalendarMonthGrid
            days={days}
            range={range}
            anchorMs={anchorMs}
            todayDate={todayDate}
            scrollWeeks={scrollWeeks}
            viewport={viewport}
            monthRef={monthRef}
            filteredEvents={filteredEvents}
            selectedEventIdSet={selectedEventIdSet}
            attachedEventIds={attachedEventIds}
            linkedEventIds={linkedEventIds}
            locatedEventId={locatedEventId}
            renderCompactEventLabel={renderCompactEventLabel}
            eventHandlers={eventHandlers}
            onMeasureWeeks={measureWeeks}
            onClearHiddenSelection={clearHiddenSelection}
            onScrollCapture={() => {
              if (lastClickedSlot) setLastClickedSlot(null)
              if (contextMenu) setContextMenu(null)
            }}
            onClearSelection={() => setSelectedEventId(null)}
            onSelectSlot={setLastClickedSlot}
            onOpenSlotContextMenu={setContextMenu}
            onCreateEventAtSlot={(startAt, endAt) =>
              setModalState({
                isOpen: true,
                mode: 'create',
                startAt,
                endAt,
                allDay: false
              })
            }
            onOpenDay={openDay}
            onSelectEvent={selectEvent}
            onApplyRangeSelection={applyRangeSelection}
            onOpenEventSubsession={openSubsessionForEvent}
            onSyncChatAttachmentForEventClick={syncChatAttachmentForEventClick}
          />
        ) : (
          /* Day / Week Time Grid */
          <CalendarTimeGrid
            reviews={reviews}
            onReviewWindow={onReviewWindow}
            days={days}
            range={range}
            viewMode={viewMode}
            anchorMs={anchorMs}
            nowMs={nowMs}
            todayDate={todayDate}
            shortcutsDisabled={shortcutsDisabled}
            syncing={syncing}
            modalIsOpen={modalState.isOpen}
            unsearchedEvents={unsearchedEvents}
            filteredEvents={filteredEvents}
            automationsMap={automationsMap}
            completedManualEventIds={completedManualSet}
            liveRowStatusByEventId={liveRowStatusByEventId}
            selectedEventIds={selectedEventIds}
            selectedEventIdSet={selectedEventIdSet}
            attachedEventIds={attachedEventIds}
            linkedEventIds={linkedEventIds}
            locatedEventId={locatedEventId}
            autoAttachOnClick={autoAttachOnClick}
            defaultWriteCalendar={defaultWriteCalendar}
            lastClickedSlot={lastClickedSlot}
            calendarRef={calendarRef}
            allDayScrollRef={allDayScrollRef}
            gridScrollRef={gridScrollRef}
            gridColumnsRef={gridColumnsRef}
            activeDragCleanupRef={activeDragCleanupRef}
            renderCompactEventLabel={renderCompactEventLabel}
            eventHandlers={eventHandlers}
            getSelectedEvents={getSelectedEvents}
            onClearHiddenSelection={clearHiddenSelection}
            onDismissContextMenu={() => setContextMenu((prev) => (prev ? null : prev))}
            onClearSelection={() => setSelectedEventId(null)}
            onSelectSlot={setLastClickedSlot}
            onOpenSlotContextMenu={setContextMenu}
            onOpenNewEventModal={openNewEventModal}
            onCreateEventAtSlot={({ startAt, endAt, allDay }) =>
              setModalState({ isOpen: true, mode: 'create', startAt, endAt, allDay })
            }
            onOpenEventSubsession={openSubsessionForEvent}
            onOpenDay={openDay}
            onSelectEvent={selectEvent}
            onApplyRangeSelection={applyRangeSelection}
            onSyncChatAttachmentForEventClick={syncChatAttachmentForEventClick}
            onAttachEventToChat={onAttachEventToChat}
            onOpenSubsession={onOpenSubsession}
            onJumpToGantt={onJumpToGantt}
            onCreateEvent={handleCreate}
            onCreateBatch={handleCreateBatch}
            onUpdateEvent={handleUpdate}
            onAdjustSelectedEvents={adjustSelectedEvents}
            onToast={onToast}
          />
        )}

        {/* Floating Multi-Select Batch Action Bar (appears when >= 2 events are selected) */}
        <CalendarBatchActionBar
          selectedCount={selectedEventIds.length}
          getSelectedEvents={getSelectedEvents}
          onAttachEventToChat={onAttachEventToChat}
          onDuplicateEvents={handleDuplicateEvents}
          onRemoveEvents={(targets) => void removeEvents(targets)}
          onClearSelection={() => setSelectedEventId(null)}
        />
      </div>

      {/* Right-Click Context Menu for Events & Empty Grid Slots */}
      <CalendarContextMenu
        contextMenu={contextMenu}
        rangeEndAt={range.endAt}
        automationsMap={automationsMap}
        selectedEventIdsCount={selectedEventIds.length}
        selectedEventIdSet={selectedEventIdSet}
        attachedEventIds={attachedEventIds}
        clipboardEvents={clipboardEvents}
        getSelectedEvents={getSelectedEvents}
        onClose={() => setContextMenu(null)}
        onEditEvent={(event) => setModalState({ isOpen: true, mode: 'edit', event })}
        onCreateEventAtSlot={({ startAt, endAt, allDay }) =>
          setModalState({ isOpen: true, mode: 'create', startAt, endAt, allDay })
        }
        onOpenSubsession={onOpenSubsession}
        onJumpToGantt={onJumpToGantt}
        onAttachEventToChat={onAttachEventToChat}
        onCopyEvents={handleCopyEvents}
        onRemoveEvent={(ev) => void removeEvent(ev)}
        onRemoveEvents={(targets, cut) => void removeEvents(targets, cut)}
        onDuplicateEvents={handleDuplicateEvents}
        onPasteEvents={(slot) => handlePasteEvents(slot)}
      />

      {cacheState === 'error' && calendarPullDecision !== 'pending' && (
        <button type="button" className="absolute inset-0 m-auto h-9 w-fit rounded-lg bg-white px-4 text-sm text-primary shadow"
          onClick={() => void reloadCache().catch(err => onToast(err.message, 'error'))}>
          {t('重新读取本地日历')}
        </button>
      )}

      {/* Create / Edit Calendar Event Modal */}
      <CalendarEventModal
        isOpen={modalState.isOpen}
        mode={modalState.mode}
        initialEvent={modalState.event}
        initialAutomation={
          modalState.event ? automationsMap[modalState.event.eventId] ?? null : null
        }
        initialStartAt={modalState.startAt}
        initialEndAt={modalState.endAt}
        initialAllDay={modalState.allDay}
        calendars={calendars}
        defaultWriteCalendar={defaultWriteCalendar}
        projects={projects}
        tags={tags}
        allEvents={effectiveAllEvents}
        automationsByEventId={automationsMap}
        completedManualEventIds={completedManualEventIds}
        agentLaunchOptions={agentLaunchOptions}
        onPickProjectFolder={handlePickProjectFolder}
        onGoToAddProject={
          onOpenAutomationNewProject
            ? () => {
                setModalState((prev) => ({ ...prev, isOpen: false }))
                onOpenAutomationNewProject()
              }
            : undefined
        }
        onCreateTag={handleCreateTag}
        onUpdateTag={handleUpdateTag}
        onDeleteTag={handleDeleteTag}
        tagTaskCounts={tagTaskCounts}
        onTriggerAutomationNow={handleTriggerAutomationNow}
        onClose={() => {
          setModalState((prev) => ({ ...prev, isOpen: false }))
          calendarRef.current?.focus({ preventScroll: true })
        }}
        onCreate={handleCreate}
        onUpdate={handleUpdate}
        onDelete={handleDelete}
      />
    </div>
  )
})
