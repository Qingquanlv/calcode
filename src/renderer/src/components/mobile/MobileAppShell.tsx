import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react'
import {
  AlertCircle,
  CalendarDays,
  CheckCircle2,
  Home,
  Info,
  ListChecks,
  MessageSquare,
  Plus,
  RefreshCw,
  ShieldAlert,
  User,
  Wifi,
  WifiOff,
  X
} from 'lucide-react'
import { applyPendingOpsToEvents } from '../../../../shared/calendar-cache'
import { getLanguagePreference, subscribeLanguage, t } from '../../../../shared/i18n'
import { IPC_REQUESTS } from '../../../../shared/ipc'
import type {
  AgentLaunchOption,
  AttachedCalendarEventRef,
  CalendarEventAutomation,
  CalendarEventItem,
  GanttRow,
  ProjectRecord,
  TagRecord,
  TaskPriority,
  TriageQueueItem
} from '../../../../shared/types'
import {
  applyThemeMode,
  RemoteClientError,
  getRemoteClientController,
  getSavedThemeMode,
  parsePairingPayload,
  type RemoteClientController,
  type RemoteClientSnapshot
} from '../../platform/remote-client'
import { closeTopMobileSheet, MobileBottomSheet } from './MobileBottomSheet'
import { MobileCalendarView } from './MobileCalendarView'
import { MobileChatView } from './MobileChatView'
import { MobileGanttView } from './MobileGanttView'
import { useHomeAction } from './useHomeAction'
import { buildHomeOverview, MobileHomeView } from './MobileHomeView'
import { MobileOnboardingView } from './MobileOnboardingView'
import { MobileProfileView } from './MobileProfileView'
import { MobileQuickCreateSheet } from './MobileQuickCreateSheet'
import { MobileTaskDetailSheet, type MobileTaskDetailTarget } from './MobileTaskDetailSheet'
import { MobileScheduleSheet } from './MobileScheduleSheet'
import { emptyFilters, filterTasks, localDay, withTaskSchedule } from './mobile-tasks'
import { MobileTaskListView } from './MobileTaskListView'
import type { ProgressFilter } from './MobileToday'

export type MobileNavTab = 'home' | 'tasks' | 'chat' | 'profile'
export type MobileTasksSubView = 'list' | 'calendar' | 'gantt'

const DAY_MS = 86_400_000

/** Merge incoming calendar events into existing state by eventId, keeping incoming authoritative and sorted by startAt. */
export function mergeCalendarEvents(
  prev: CalendarEventItem[],
  incoming: CalendarEventItem[]
): CalendarEventItem[] {
  const byId = new Map<string, CalendarEventItem>()
  for (const ev of prev) byId.set(ev.eventId, ev)
  for (const ev of incoming) byId.set(ev.eventId, ev)
  return Array.from(byId.values()).sort((a, b) => a.startAt - b.startAt)
}

/** Return true if [startAt, endAt] is fully covered by a loaded range. */
export function isCalendarRangeCovered(
  ranges: Array<{ start: number; end: number }>,
  startAt: number,
  endAt: number
): boolean {
  if (endAt < startAt) return false
  return ranges.some((range) => startAt >= range.start && endAt <= range.end)
}

/** Merge only overlapping or adjacent intervals while keeping disjoint ranges separate. */
export function mergeCalendarRanges(
  ranges: Array<{ start: number; end: number }>,
  next: { start: number; end: number }
): Array<{ start: number; end: number }> {
  if (next.end < next.start) return ranges.map((range) => ({ start: range.start, end: range.end }))
  const sorted = [...ranges, next]
    .map((range) => ({ start: range.start, end: range.end }))
    .sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: Array<{ start: number; end: number }> = []
  for (const current of sorted) {
    const last = merged[merged.length - 1]
    if (last && current.start <= last.end && current.end >= last.start) {
      last.end = Math.max(last.end, current.end)
    } else {
      merged.push(current)
    }
  }
  return merged
}

const FALLBACK_SNAPSHOT: RemoteClientSnapshot = {
  status: 'connected',
  activeHost: null,
  hosts: [],
  identity: null,
  lastSyncAt: null,
  lastEventSeq: 0,
  lastError: null,
  reconnectAttempt: 0,
  networkOnline: true,
  isInsecureHttp: false
}

const SENSITIVE_LABELS: Record<string, string> = {
  [IPC_REQUESTS.unscheduleTask]: '确认撤下本地排期并保留任务？',
  [IPC_REQUESTS.completeSubtask]: '确认将该任务标记为已完成并验收闭环？',
  [IPC_REQUESTS.stopSubtask]: '确认立即停止当前正在运行的智能体任务？',
  [IPC_REQUESTS.deleteCalendarAutomation]: '确认删除该任务的自动化执行配置？',
  [IPC_REQUESTS.deleteTag]: '确认删除该标签分组？',
  [IPC_REQUESTS.unbindSession]: '确认解除当前任务与会话的绑定？',
  [IPC_REQUESTS.publishSubtaskAction]: '确认向远程仓库提交/发布该任务的变更？',
  [IPC_REQUESTS.approveOutboxItem]: '确认批准并发送该外发评论/回复？',
  [IPC_REQUESTS.withdrawOutboxItem]: '确认撤回该外发草稿？',
  [IPC_REQUESTS.discardTaskChatThread]: '确认清空当前主会话线程？'
}

export interface MobileAppShellProps {
  controllerOverride?: RemoteClientController | null
}

export function MobileAppShell({ controllerOverride }: MobileAppShellProps) {
  const language = useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const controller = controllerOverride !== undefined ? controllerOverride : getRemoteClientController()

  const snapshot = useSyncExternalStore(
    useCallback((cb) => (controller ? controller.subscribe(cb) : () => {}), [controller]),
    () => (controller ? controller.getSnapshot() : FALLBACK_SNAPSHOT),
    () => (controller ? controller.getSnapshot() : FALLBACK_SNAPSHOT)
  )

  const [activeTab, setActiveTab] = useState<MobileNavTab>('home')
  const [homeProgress, setHomeProgress] = useState<ProgressFilter | null>(null)
  const [tasksSubView, setTasksSubView] = useState<MobileTasksSubView>('list')
  const [filters, setFilters] = useState(emptyFilters)
  const [focusId, setFocusId] = useState<string | null>(null)
  const [focusKey, setFocusKey] = useState(0)
  const [mainChat, setMainChat] = useState(false)
  const [showPairFlow, setShowPairFlow] = useState(false)
  const [pairPrefill, setPairPrefill] = useState<{ url?: string; code?: string; label?: string } | undefined>(
    undefined
  )
  const [calendarJumpDateMs, setCalendarJumpDateMs] = useState<number | null>(null)

  const [nowMs, setNowMs] = useState(Date.now)
  const [isLoading, setIsLoading] = useState(false)
  const [rows, setRows] = useState<GanttRow[]>([])
  const [triageItems, setTriageItems] = useState<TriageQueueItem[]>([])
  const [calendarEvents, setCalendarEvents] = useState<CalendarEventItem[]>([])
  const [automations, setAutomations] = useState<CalendarEventAutomation[]>([])
  const [projects, setProjects] = useState<ProjectRecord[]>([])
  const [tags, setTags] = useState<TagRecord[]>([])
  const [agentOptions, setAgentOptions] = useState<AgentLaunchOption[]>([])

  const [quickCreateOpen, setQuickCreateOpen] = useState(false)
  const [quickCreateStartAt, setQuickCreateStartAt] = useState<number | null>(null)
  const [scheduling, setScheduling] = useState<GanttRow | null>(null)
  const [detailKey, setDetailKey] = useState<{ rowId?: string | null; eventId?: string | null } | null>(null)
  const [selectedSessionRowId, setSelectedSessionRowId] = useState<string | null>(null)
  const [attachedRows, setAttachedRows] = useState<GanttRow[]>([])
  const [attachedEvents, setAttachedEvents] = useState<AttachedCalendarEventRef[]>([])
  const [toast, setToast] = useState<{
    id: number
    message: string
    type: 'info' | 'success' | 'error'
  } | null>(null)
  const [pendingConfirm, setPendingConfirm] = useState<{
    channel: string
    message: string
    resolve: (ok: boolean) => void
  } | null>(null)

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const showToast = useCallback((message: string, type: 'info' | 'success' | 'error' = 'info') => {
    const id = Date.now()
    setToast({ id, message, type })
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => {
      setToast((prev) => (prev?.id === id ? null : prev))
    }, 3200)
  }, [])

  // Apply persisted light/dark theme on mount
  useEffect(() => {
    applyThemeMode(getSavedThemeMode())
  }, [])

  // Minute ticker for elapsed time & current time line
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  // Register custom Material 3 sensitive action confirmation sheet
  useEffect(() => {
    if (!controller) return
    controller.setConfirmSensitiveHandler((channel) => {
      return new Promise<boolean>((resolve) => {
        setPendingConfirm({
          channel,
          message: t((SENSITIVE_LABELS[channel] || '确认执行此敏感操作？') as Parameters<typeof t>[0]),
          resolve
        })
      })
    })
    return () => controller.setConfirmSensitiveHandler(undefined)
  }, [controller])

  // Merge EventKit/local calendar cache with all CalCode scheduled task blocks (rows[].plannedBlocks)
  // so Mobile Calendar always displays every CalCode task even on hosts without EventKit permission.
  const mergedCalendarEvents = useMemo<CalendarEventItem[]>(() => {
    const map = new Map<string, CalendarEventItem>()
    for (const ev of calendarEvents) {
      map.set(ev.eventId, ev)
    }
    for (const row of rows) {
      for (const block of row.plannedBlocks) {
        if (!block.eventId || !Number.isFinite(block.startAt) || !Number.isFinite(block.endAt)) continue
        if (map.has(block.eventId)) continue
        map.set(block.eventId, {
          eventId: block.eventId,
          baseEventId: block.eventId,
          title: row.taskTitle,
          projectName: row.projectName,
          calendarName: block.calendarName || row.projectName || 'CalCode',
          calendarType: 'local',
          startAt: block.startAt,
          endAt: Math.max(block.startAt + 15 * 60_000, block.endAt),
          allDay: false,
          notes: '',
          isRecurring: false,
          isReadOnly: false
        })
      }
    }
    return Array.from(map.values())
  }, [calendarEvents, rows])

  // Only board-backed slots belong on the task timelines. Retain calendar
  // metadata (all-day, notes, permissions) for those same blocks.
  const taskEvents = useMemo(() => {
    const eventById = new Map(mergedCalendarEvents.map((event) => [event.eventId, event]))
    const slots = new Map<string, CalendarEventItem>()
    for (const row of rows)
      for (const block of row.plannedBlocks) {
        const event = eventById.get(block.eventId)
        if (event)
          slots.set(block.eventId, {
            ...event,
            title: row.taskTitle,
            startAt: block.startAt,
            endAt: block.endAt
          })
      }
    return [...slots.values()]
  }, [rows, mergedCalendarEvents])

  // Live-derived Task Detail target so schedule shifts / SSE updates are never stale
  const detailTarget = useMemo<MobileTaskDetailTarget | null>(() => {
    if (!detailKey) return null
    const row =
      rows.find((r) =>
        detailKey.rowId
          ? r.rowId === detailKey.rowId
          : r.plannedBlocks.some((block) => block.eventId === detailKey.eventId)
      ) ?? null
    const evId = detailKey.eventId ?? row?.plannedBlocks[0]?.eventId ?? null
    const event = evId
      ? (taskEvents.find((e) => e.eventId === evId) ??
        mergedCalendarEvents.find((e) => e.eventId === evId) ??
        null)
      : null
    const automation = evId ? (automations.find((a) => a.eventId === evId) ?? null) : null
    if (!row && !event && !automation) return null
    return { row, event, automation }
  }, [detailKey, rows, taskEvents, mergedCalendarEvents, automations])

  // Handle Android calcode://pair deep links (cold start + warm onNewIntent)
  useEffect(() => {
    const consumeDeepLink = (raw: string) => {
      const parsed = parsePairingPayload(raw)
      if (!parsed.url && !parsed.code) return
      setPairPrefill({ url: parsed.url, code: parsed.code })
      setShowPairFlow(true)
    }
    if (typeof window !== 'undefined' && window.__calcodePendingPairingLink) {
      const pending = window.__calcodePendingPairingLink
      delete window.__calcodePendingPairingLink
      consumeDeepLink(pending)
    }
    if (!controller) return
    return controller.onDeepLink(consumeDeepLink)
  }, [controller])

  // Android predictive back gesture handler
  useEffect(() => {
    window.__calcodeHandleAndroidBack = () => {
      if (closeTopMobileSheet()) return true
      if (showPairFlow && snapshot.hosts.length > 0) {
        setShowPairFlow(false)
        return true
      }
      if (activeTab === 'chat' && (selectedSessionRowId || mainChat)) {
        setMainChat(false)
        setSelectedSessionRowId(null)
        return true
      }
      if (activeTab !== 'home') {
        setActiveTab('home')
        return true
      }
      return false
    }
    return () => {
      delete window.__calcodeHandleAndroidBack
    }
  }, [showPairFlow, snapshot.hosts.length, activeTab, selectedSessionRowId, mainChat])

  const anchor = localDay(calendarJumpDateMs ?? nowMs)
  const today = localDay(nowMs)
  const windowStart = Math.min(today - 14 * DAY_MS, localDay(anchor, -7))
  const windowEnd = Math.max(today + 30 * DAY_MS, localDay(anchor, 8))
  const loadSequence = useRef(0)
  const loadedCalendarRangesRef = useRef<Array<{ start: number; end: number }>>([])
  const calendarRangeReqIdRef = useRef(0)
  const activeHostIdRef = useRef<string | null>(snapshot.activeHost?.id ?? null)

  useEffect(() => {
    activeHostIdRef.current = snapshot.activeHost?.id ?? null
    loadedCalendarRangesRef.current = []
    calendarRangeReqIdRef.current += 1
    setCalendarEvents([])
    setRows([])
    setTriageItems([])
    setAutomations([])
    setProjects([])
    setTags([])
    setAgentOptions([])
    setAttachedRows([])
    setAttachedEvents([])
    setMainChat(false)
    setSelectedSessionRowId(null)
    setDetailKey(null)
    setFilters(emptyFilters)
    setCalendarJumpDateMs(null)
    setFocusId(null)
    setScheduling(null)
    setHomeProgress(null)
    setQuickCreateOpen(false)
  }, [snapshot.activeHost?.id])

  const loadWorkspaceData = useCallback(async () => {
    if (controller && snapshot.status !== 'connected') return
    const request = ++loadSequence.current
    const hostIdAtStart = activeHostIdRef.current
    setIsLoading(true)
    try {
      const [boardRes, triageRes, calCacheRes, autoRes, projRes, tagRes, agentRes] = await Promise.allSettled(
        [
          window.api.getBoard(windowStart, windowEnd, { background: true }),
          window.api.listTriageQueue(),
          window.api.getCalendarCache(),
          window.api.listCalendarAutomations(),
          window.api.listProjects({ metadataOnly: true }),
          window.api.listTags(),
          window.api.getAgentLaunchOptions()
        ]
      )

      if (request !== loadSequence.current || activeHostIdRef.current !== hostIdAtStart) return
      if (boardRes.status === 'fulfilled' && boardRes.value) setRows(boardRes.value.rows)
      if (triageRes.status === 'fulfilled' && Array.isArray(triageRes.value)) setTriageItems(triageRes.value)
      if (calCacheRes.status === 'fulfilled' && calCacheRes.value) {
        const effectiveCacheEvents = applyPendingOpsToEvents(
          calCacheRes.value.events ?? [],
          calCacheRes.value.pendingOps ?? [],
          calCacheRes.value.calendars ?? [],
          calCacheRes.value.defaultCalendarName ?? ''
        )
        setCalendarEvents(effectiveCacheEvents)
      }
      if (autoRes.status === 'fulfilled' && Array.isArray(autoRes.value)) setAutomations(autoRes.value)
      if (projRes.status === 'fulfilled' && Array.isArray(projRes.value)) setProjects(projRes.value)
      if (tagRes.status === 'fulfilled' && Array.isArray(tagRes.value)) setTags(tagRes.value)
      if (agentRes.status === 'fulfilled' && Array.isArray(agentRes.value)) setAgentOptions(agentRes.value)
    } catch (err) {
      if (request !== loadSequence.current || activeHostIdRef.current !== hostIdAtStart) return
      showToast(err instanceof Error ? err.message : t('同步桌面端数据失败'), 'error')
    } finally {
      if (request === loadSequence.current) setIsLoading(false)
    }
  }, [controller, snapshot.status, windowStart, windowEnd, showToast])

  useEffect(() => {
    if (!controller || snapshot.status === 'connected') {
      void loadWorkspaceData()
    }
  }, [controller, snapshot.status, snapshot.activeHost?.id, loadWorkspaceData])

  const handleCalendarRangeChange = useCallback(
    async (startAt: number, endAt: number) => {
      if (controller && snapshot.status !== 'connected') return
      if (isCalendarRangeCovered(loadedCalendarRangesRef.current, startAt, endAt)) return

      const reqId = ++calendarRangeReqIdRef.current
      try {
        const res = await window.api.listCalendarEvents(startAt, endAt)
        if (reqId !== calendarRangeReqIdRef.current) return
        if (!res.ok) {
          // On Windows or macOS without EventKit permission, fall back silently to local calendar cache
          loadedCalendarRangesRef.current = mergeCalendarRanges(loadedCalendarRangesRef.current, {
            start: startAt,
            end: endAt
          })
          return
        }
        // Re-read effective local cache so pendingOps (local creates/updates/deletes) are never overwritten by raw EventKit pulls
        const freshCache = await window.api.getCalendarCache().catch(() => null)
        if (reqId !== calendarRangeReqIdRef.current) return
        if (freshCache) {
          setCalendarEvents(
            applyPendingOpsToEvents(
              freshCache.events ?? [],
              freshCache.pendingOps ?? [],
              freshCache.calendars ?? [],
              freshCache.defaultCalendarName ?? ''
            )
          )
        } else {
          setCalendarEvents((prev) => mergeCalendarEvents(prev, res.events))
        }
        loadedCalendarRangesRef.current = mergeCalendarRanges(loadedCalendarRangesRef.current, {
          start: startAt,
          end: endAt
        })
      } catch (err) {
        if (reqId !== calendarRangeReqIdRef.current) return
        showToast(err instanceof Error ? err.message : t('同步桌面端数据失败'), 'error')
      }
    },
    [controller, snapshot.status, showToast]
  )

  // Real-time SSE updates & reconnect resync compensation
  useEffect(() => {
    const unsubs: Array<() => void> = []
    const unsubBoard = window.api.onBoardUpdated?.((snap) => {
      if (snap?.window && (snap.window.start !== windowStart || snap.window.end !== windowEnd)) {
        void loadWorkspaceData()
        return
      }
      if (Array.isArray(snap?.rows)) setRows(snap.rows)
    })
    if (unsubBoard) unsubs.push(unsubBoard)

    const unsubTriage = window.api.onTriageUpdated?.(() => {
      void window.api
        .listTriageQueue()
        .then(setTriageItems)
        .catch(() => undefined)
    })
    if (unsubTriage) unsubs.push(unsubTriage)

    const unsubAuto = window.api.onCalendarAutomationUpdated?.(() => {
      void loadWorkspaceData()
    })
    if (unsubAuto) unsubs.push(unsubAuto)

    const unsubSession = window.api.onSessionUpdated?.((state) => {
      setRows((prev) =>
        prev.map((row) =>
          row.tool === state.tool && row.sessionId === state.sessionId
            ? {
                ...row,
                status: state.status,
                turns: state.turns,
                lastMessageTs: state.lastMessageTs,
                startedAt: state.startedAt,
                endedAt: state.endedAt
              }
            : row
        )
      )
    })
    if (unsubSession) unsubs.push(unsubSession)

    if (controller) {
      unsubs.push(controller.onResyncRequired(() => void loadWorkspaceData()))
    }
    return () => {
      for (const fn of unsubs) fn()
    }
  }, [controller, loadWorkspaceData, windowStart, windowEnd])

  const overview = useMemo(
    () => buildHomeOverview(rows, triageItems, automations),
    [rows, triageItems, automations, language]
  )

  const isReadOnly = Boolean(controller && snapshot.activeHost?.scope === 'read')
  const homeAction = useHomeAction(
    overview.cards,
    snapshot.activeHost?.id ?? null,
    !isReadOnly && snapshot.status === 'connected' && !showPairFlow,
    showToast
  )

  // First-launch / unpaired / explicit pair screen
  const pairing = controller && (snapshot.status === 'unpaired' || showPairFlow) && (
    <MobileOnboardingView
      controller={controller}
      initialUrl={pairPrefill?.url}
      initialCode={pairPrefill?.code}
      initialLabel={pairPrefill?.label}
      canCancel={snapshot.hosts.length > 0}
      onCancel={() => setShowPairFlow(false)}
      onPaired={() => {
        setShowPairFlow(false)
        setPairPrefill(undefined)
        setActiveTab('home')
        showToast(t('已成功连接桌面端 CalCode'), 'success')
      }}
    />
  )
  if (pairing && snapshot.hosts.length === 0) return pairing

  const handleQuickReplyTriage = async (item: TriageQueueItem, text: string, optionLabel?: string) => {
    if (item.tool === 'event') return false
    try {
      const res = await window.api.replyTriageItem({
        tool: item.tool,
        sessionId: item.sessionId,
        text,
        cwd: item.cwd,
        lastMessageTs: item.lastMessageTs,
        rowId: item.rowId,
        projectName: item.projectName,
        taskTitle: item.taskTitle,
        priority: item.priority,
        optionLabel,
        action: 'reply',
        decidedBy: 'human'
      })
      if (!res.ok) throw new Error(res.error || t('回复发送失败'))
      showToast(t('已回复智能体，任务继续执行'), 'success')
      await loadWorkspaceData()
      return true
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('回复发送失败'), 'error')
    }
    return false
  }

  const handleRetryTask = async (eventId: string) => {
    try {
      const res = await window.api.triggerCalendarAutomationNow(eventId, true)
      if (!res.ok) throw new Error(res.error || t('重试失败'))
      showToast(t('已触发重新执行'), 'success')
      await loadWorkspaceData()
      return true
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('重试失败'), 'error')
    }
    return false
  }

  const handleStopTask = async (eventId: string) => {
    try {
      const res = await window.api.stopSubtask({ eventId, reason: 'Stopped from mobile client' })
      if (!res.ok) throw new Error(res.error || t('停止失败'))
      showToast(t('已发送停止指令'), 'info')
      void loadWorkspaceData()
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('停止失败'), 'error')
    }
  }

  const handleAcceptTask = async (
    row: GanttRow,
    eventId: string | null = row.plannedBlocks[0]?.eventId ?? null
  ) => {
    try {
      if (eventId) {
        const res = await window.api.completeSubtask({
          eventId,
          closedReason: 'Accepted by human on Android client',
          autoCleanIfClean: true
        })
        if (!res.ok) throw new Error(res.error || t('验收失败'))
      } else {
        await window.api.setGanttCompletion({
          taskKey: row.taskKey,
          tool: row.tool,
          sessionId: row.sessionId,
          bindingSource: row.bindingSource,
          lastMessageTs: row.lastMessageTs ?? null,
          eventId: null,
          previous: row.completion ?? null,
          confirmed: true
        })
      }
      showToast(t('已人工验收完成'), 'success')
      await loadWorkspaceData()
      return true
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('验收失败'), 'error')
    }
    return false
  }

  const focusTask = (row: GanttRow, view: MobileTasksSubView, startAt: number) => {
    if (!filterTasks([row], filters).length) setFilters(emptyFilters)
    setCalendarJumpDateMs(startAt)
    setFocusId(row.rowId)
    setFocusKey((key) => key + 1)
    setTasksSubView(view)
    setDetailKey(null)
    setActiveTab('tasks')
  }

  const showUnscheduled = (rowId: string) => {
    setFilters(emptyFilters)
    setTasksSubView('list')
    setActiveTab('tasks')
    setDetailKey(null)
    setFocusId(rowId)
    setFocusKey((key) => key + 1)
  }

  const unscheduleTask = async (row: GanttRow, eventId: string) => {
    const hostId = activeHostIdRef.current
    try {
      await window.api.unscheduleTask({ taskKey: row.taskKey, eventId })
      if (hostId !== activeHostIdRef.current) return
      setRows((prev) => prev.map((r) => (r.taskKey === row.taskKey ? { ...r, plannedBlocks: [] } : r)))
      setCalendarEvents((prev) => prev.filter((event) => event.eventId !== eventId))
      setAutomations((prev) => prev.filter((entry) => entry.eventId !== eventId))
      showUnscheduled(row.rowId)
      showToast(t('已移入未排期'), 'success')
      void loadWorkspaceData()
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('更新排期失败'), 'error')
    }
  }

  const scheduleTask = async (startAt: number, endAt: number) => {
    if (!scheduling || isReadOnly) return
    const hostId = activeHostIdRef.current
    const taskKey = scheduling.taskKey
    const result = await window.api.scheduleExistingTask({ taskKey, startAt, endAt }).catch((err) => {
      if (err instanceof RemoteClientError && err.code === 'CHANNEL_NOT_ALLOWED') {
        throw new Error(t('请更新并重启桌面端后再安排时间'))
      }
      throw err
    })
    if (hostId !== activeHostIdRef.current) return
    if (!result.ok) {
      if (result.conflict) {
        setScheduling(null)
        setDetailKey(null)
        showToast(result.error, 'error')
        void loadWorkspaceData()
        return
      }
      throw new Error(result.error)
    }
    // Discard any workspace fetch started before this transaction committed.
    loadSequence.current++
    setCalendarEvents((prev) => mergeCalendarEvents(prev, [result.event]))
    setRows((prev) => withTaskSchedule(prev, taskKey, result.event))
    setScheduling(null)
    focusTask(scheduling, activeTab === 'tasks' ? tasksSubView : 'calendar', result.event.startAt)
    showToast(t('排期已更新'), 'success')
    // Moving beyond the loaded range also starts a fetch for the new window.
    if (startAt >= windowStart && startAt < windowEnd) void loadWorkspaceData()
  }

  const handleRescheduleEvent = async (
    ev: CalendarEventItem,
    startAt: number,
    endAt: number,
    priority?: TaskPriority,
    meta?: { title?: string; notes?: string }
  ) => {
    try {
      const res = await window.api.rescheduleCalendarEvent({
        eventId: ev.eventId,
        startAt,
        endAt,
        allDay: ev.allDay,
        ...(priority ? { priority } : {}),
        ...(meta?.title !== undefined ? { title: meta.title } : {}),
        ...(meta?.notes !== undefined ? { notes: meta.notes } : {})
      })
      if (!res.ok) throw new Error(res.error || t('更新排期失败'))
      const updatedEvent: CalendarEventItem = res.event ?? {
        ...ev,
        startAt,
        endAt,
        title: meta?.title ?? ev.title,
        notes: meta?.notes ?? ev.notes
      }
      // Optimistically update Calendar, Gantt rows, and automations immediately for 0ms feedback
      setCalendarEvents((prev) => mergeCalendarEvents(prev, [updatedEvent]))
      setRows((prev) =>
        prev.map((row) => {
          const hasBlock = row.plannedBlocks.some((b) => b.eventId === ev.eventId)
          if (!hasBlock) return row
          return {
            ...row,
            taskTitle: updatedEvent.title || row.taskTitle,
            priority: priority ?? row.priority,
            plannedBlocks: row.plannedBlocks.map((b) =>
              b.eventId === ev.eventId ? { ...b, startAt, endAt } : b
            )
          }
        })
      )
      if (priority || meta?.notes !== undefined) {
        setAutomations((prev) =>
          prev.map((a) =>
            a.eventId === ev.eventId
              ? {
                  ...a,
                  priority: priority ?? a.priority,
                  description: meta?.notes !== undefined ? meta.notes : a.description
                }
              : a
          )
        )
      }
      if (activeTab === 'tasks' && tasksSubView !== 'list') setCalendarJumpDateMs(startAt)
      showToast(t('排期已更新'), 'success')
      await loadWorkspaceData()
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('更新排期失败'), 'error')
    }
  }

  const handleRescheduleRow = async (row: GanttRow, startAt: number, endAt: number) => {
    const eventId = row.plannedBlocks[0]?.eventId
    if (!eventId) {
      showToast(t('该会话未绑定日程，暂不支持直接拖动改期'), 'info')
      return
    }
    const existingEv = mergedCalendarEvents.find((e) => e.eventId === eventId)
    if (!existingEv) {
      showToast(t('未找到关联日程'), 'error')
      return
    }
    await handleRescheduleEvent(existingEv, startAt, endAt, row.priority)
  }

  const handleDeleteAutomation = async (eventId: string) => {
    try {
      const res = await window.api.deleteCalendarAutomation(eventId)
      if (!res.ok) throw new Error(t('删除任务配置失败'))
      showToast(t('已删除任务配置'), 'info')
      void loadWorkspaceData()
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('删除任务配置失败'), 'error')
    }
  }

  const handleSendFollowup = async (row: GanttRow, prompt: string) => {
    const eventId = row.plannedBlocks[0]?.eventId ?? null
    try {
      if (eventId) {
        const res = await window.api.attachSubtaskFollowup({
          eventId,
          prompt,
          expectedTool: row.tool ?? undefined,
          expectedSessionId: row.sessionId ?? undefined
        })
        if (!res.ok) throw new Error(res.error || t('追加指令失败'))
      } else if (row.tool && row.sessionId) {
        const res = await window.api.sendSessionMessage({
          tool: row.tool,
          sessionId: row.sessionId,
          text: prompt
        })
        if (!res.ok) throw new Error(res.error || t('追加指令失败'))
      } else {
        throw new Error(t('该任务尚未关联会话或日程'))
      }
      showToast(t('已追加指令给智能体'), 'success')
      await loadWorkspaceData()
      return true
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('追加指令失败'), 'error')
    }
    return false
  }

  const openSessionForRow = (rowId: string) => {
    setMainChat(false)
    setSelectedSessionRowId(rowId)
    setActiveTab('chat')
  }

  const openCalendar = (ms: number) => {
    setFilters(emptyFilters)
    setFocusId(null)
    setCalendarJumpDateMs(ms)
    setTasksSubView('calendar')
    setActiveTab('tasks')
  }
  const warnHttp = controller && snapshot.status === 'connected' && snapshot.isInsecureHttp
  const renderHeader = (heading?: ReactNode) => (
    <>
      <header className="mw shrink-0">
        {heading || (
          <div className="bar">
            <button type="button" className="brand" onClick={() => setActiveTab('profile')}>
              <span className="logo">
                <CalendarDays size={17} />
              </span>
              CalCode
            </button>
            {warnHttp ? (
              <button
                type="button"
                className="net"
                onClick={() => setActiveTab('profile')}
                aria-label={t('未启用 HTTPS，仅限可信私有网络')}
              >
                <ShieldAlert size={15} className="text-[var(--coral)]" />
                <span className="truncate" role="status" data-mobile-insecure-http="">
                  {snapshot.activeHost?.label || snapshot.activeHost?.hostName || t('未启用 HTTPS')}
                </span>
              </button>
            ) : (
              snapshot.activeHost && (
                <button
                  type="button"
                  className="net"
                  onClick={() => setActiveTab('profile')}
                  style={{ color: snapshot.status === 'connected' ? 'var(--teal)' : 'var(--coral)' }}
                >
                  {snapshot.status === 'connected' ? <Wifi size={15} /> : <WifiOff size={15} />}
                  <span className="truncate">{snapshot.activeHost.label}</span>
                </button>
              )
            )}
            <button
              type="button"
              onClick={() => void loadWorkspaceData()}
              aria-label={t('刷新同步')}
              className="square"
            >
              <RefreshCw size={18} className={isLoading ? 'animate-spin' : ''} />
            </button>
          </div>
        )}
      </header>
      {/* Offline / Reconnecting / Revoked Status Banner */}
      {controller && snapshot.status !== 'connected' && (
        <div
          role="status"
          className="px-3.5 py-2 flex items-center justify-between gap-2 text-mobile-meta shrink-0"
          style={{
            backgroundColor:
              snapshot.status === 'revoked' || snapshot.status === 'protocol_mismatch'
                ? 'var(--m-danger-container)'
                : 'var(--m-warn-container)',
            color:
              snapshot.status === 'revoked' || snapshot.status === 'protocol_mismatch'
                ? 'var(--m-danger)'
                : 'var(--m-warn)'
          }}
        >
          <span className="truncate">
            {snapshot.status === 'revoked'
              ? t('设备授权已撤销，请重新配对')
              : snapshot.status === 'protocol_mismatch'
                ? snapshot.lastError || t('协议版本不兼容')
                : snapshot.status === 'reconnecting'
                  ? t('连接中断，正在重连并补偿消息 (#{0})...', snapshot.reconnectAttempt)
                  : t('电脑离线或网络不可达，恢复后将自动重连')}
          </span>
          {snapshot.status === 'revoked' ? (
            <button
              type="button"
              onClick={() => {
                setPairPrefill(
                  snapshot.activeHost
                    ? { url: snapshot.activeHost.baseUrl, label: snapshot.activeHost.label }
                    : undefined
                )
                setShowPairFlow(true)
              }}
              className="px-2.5 py-1 rounded-full font-semibold bg-[var(--m-surface)] text-[var(--m-danger)] shrink-0 cursor-pointer"
            >
              {t('重新配对')}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void controller.connectActiveHost({ isReconnect: true })}
              className="px-2.5 py-1 rounded-full font-semibold bg-[var(--m-surface)] text-[var(--m-text-primary)] shrink-0 cursor-pointer"
            >
              {t('立即重试')}
            </button>
          )}
        </div>
      )}
    </>
  )

  // The toolbar scrolls with each workspace. Keep connection errors and chat details pinned.
  const toolbar = snapshot.status === 'connected' ? renderHeader() : null
  const inConversation =
    activeTab === 'chat' && (mainChat || rows.some((row) => row.rowId === selectedSessionRowId))
  return (
    <div className="mobile-root mobile-safe-top flex flex-col overflow-hidden" data-mobile-shell="">
      {activeTab !== 'chat' && !toolbar && renderHeader()}

      {/* Main Content Area */}
      <main className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {activeTab === 'home' && (
          <MobileHomeView
            key={snapshot.activeHost?.id}
            toolbar={toolbar}
            rows={rows}
            progressFilter={homeProgress}
            setProgressFilter={setHomeProgress}
            onRangeChange={handleCalendarRangeChange}
            overview={overview}
            events={taskEvents}
            onOpenDay={openCalendar}
            isLoading={isLoading}
            isReadOnly={isReadOnly}
            nowMs={nowMs}
            onOpenSession={openSessionForRow}
            onOpenTaskDetail={({ row, eventId }) => {
              setDetailKey({
                rowId: row?.rowId ?? null,
                eventId: eventId ?? row?.plannedBlocks[0]?.eventId ?? null
              })
            }}
            deferAction={homeAction.defer}
            pendingAction={homeAction.busy}
            onQuickReplyTriage={handleQuickReplyTriage}
            onSendSessionReply={handleSendFollowup}
            onRetryTask={handleRetryTask}
            onStopTask={handleStopTask}
            onAcceptTask={handleAcceptTask}
          />
        )}

        {activeTab === 'tasks' && (
          <MobileTaskListView
            key={focusKey}
            toolbar={toolbar}
            rows={rows}
            events={taskEvents}
            nowMs={nowMs}
            day={anchor}
            view={tasksSubView}
            filters={filters}
            focusId={focusId}
            onFilters={(next) => {
              setFocusId(null)
              setFilters(next)
            }}
            onView={setTasksSubView}
            onSchedule={isReadOnly ? undefined : setScheduling}
            onDay={(ms) => {
              setFocusId(null)
              setCalendarJumpDateMs(ms)
            }}
            onSelectRow={(row, eventId) => setDetailKey({ rowId: row.rowId, eventId })}
            onOpenSession={openSessionForRow}
            renderAdvanced={(visible) => {
              const ids = new Set(visible.flatMap((row) => row.plannedBlocks.map((b) => b.eventId)))
              return tasksSubView === 'calendar' ? (
                <MobileCalendarView
                  events={taskEvents.filter((e) => ids.has(e.eventId))}
                  automations={automations}
                  rows={visible}
                  nowMs={nowMs}
                  isReadOnly={isReadOnly}
                  jumpDateMs={anchor}
                  onDayChange={setCalendarJumpDateMs}
                  onSelectEvent={(event, row) => setDetailKey({ rowId: row?.rowId, eventId: event.eventId })}
                  onCreateAtSlot={(ms) => {
                    setQuickCreateStartAt(ms)
                    setQuickCreateOpen(true)
                  }}
                  onRescheduleEvent={handleRescheduleEvent}
                  onRangeChange={handleCalendarRangeChange}
                />
              ) : (
                <MobileGanttView
                  rows={visible}
                  nowMs={nowMs}
                  isReadOnly={isReadOnly}
                  onSelectRow={(row) => setDetailKey({ rowId: row.rowId })}
                  onRescheduleRow={handleRescheduleRow}
                />
              )
            }}
          />
        )}

        {activeTab === 'chat' && (
          <MobileChatView
            key={snapshot.activeHost?.id}
            toolbar={toolbar}
            hostId={snapshot.activeHost?.id}
            mainChat={mainChat}
            onMainChat={setMainChat}
            onTask={(row) => setDetailKey({ rowId: row.rowId })}
            renderHeader={renderHeader}
            rows={rows}
            triageItems={triageItems}
            attachedRows={attachedRows}
            attachedEvents={attachedEvents}
            isReadOnly={isReadOnly}
            selectedSessionRowId={selectedSessionRowId}
            onSelectSessionRowId={setSelectedSessionRowId}
            onToggleAttachRow={(row) =>
              setAttachedRows((prev) =>
                prev.some((r) => r.rowId === row.rowId)
                  ? prev.filter((r) => r.rowId !== row.rowId)
                  : [...prev, row]
              )
            }
            onRemoveAttachedRow={(rowId) => setAttachedRows((prev) => prev.filter((r) => r.rowId !== rowId))}
            onRemoveAttachedEvent={(eventId) =>
              setAttachedEvents((prev) => prev.filter((e) => e.eventId !== eventId))
            }
            onClearChatAttachments={() => {
              setAttachedRows([])
              setAttachedEvents([])
            }}
            windowStart={windowStart}
            windowEnd={windowEnd}
            nowMs={nowMs}
            onSelectRowById={(rowId) => openSessionForRow(rowId)}
            onOpenCalendarDate={(startAt, eventId) => {
              openCalendar(startAt)
              if (eventId) {
                setDetailKey({ eventId })
              }
            }}
            onRefreshTriage={() => void loadWorkspaceData()}
            onBoardChanged={() => void loadWorkspaceData()}
            onCalendarMutated={() => void loadWorkspaceData()}
            onSummaryUpdated={(row, summary) => {
              setRows((prev) => prev.map((item) => (item.rowId === row.rowId ? { ...item, summary } : item)))
            }}
            onToast={showToast}
          />
        )}

        {activeTab === 'profile' && controller && (
          <MobileProfileView
            key={snapshot.activeHost?.id}
            toolbar={toolbar}
            controller={controller}
            snapshot={snapshot}
            onOpenPairFlow={(prefill) => {
              setPairPrefill(prefill)
              setShowPairFlow(true)
            }}
            onToast={showToast}
          />
        )}

        {activeTab === 'profile' && !controller && (
          <>
            {toolbar}
            <div className="flex-1 p-5 text-sm" style={{ color: 'var(--m-text-secondary)' }}>
              {t('当前正在桌面窄屏预览模式下运行，连接管理仅在 Android / 远程客户端中启用。')}
            </div>
          </>
        )}
      </main>

      {/* Material Design 3 5-Tab Bottom Navigation Bar */}
      {!inConversation && (
        <nav
          data-mobile-nav=""
          aria-label={t('移动端主导航')}
          className="shrink-0 px-[5px] pt-1 mobile-safe-bottom select-none z-40"
          style={{
            backgroundColor: 'var(--m-surface)',
            borderTop: '1px solid var(--m-border)'
          }}
        >
          <div className="grid grid-cols-5 items-center">
            <NavButton
              id="home"
              label={t('首页')}
              icon={Home}
              active={activeTab === 'home'}
              onClick={() => setActiveTab('home')}
            />
            <NavButton
              id="tasks"
              label={t('任务')}
              icon={ListChecks}
              active={activeTab === 'tasks'}
              onClick={() => setActiveTab('tasks')}
            />

            {/* Center Prominent Quick-Create Action */}
            <div className="flex justify-center">
              <button
                type="button"
                data-mobile-quick-create=""
                disabled={isReadOnly}
                aria-label={t('快速新建任务')}
                onClick={() => {
                  setQuickCreateStartAt(
                    activeTab === 'tasks' && tasksSubView !== 'list' && localDay(anchor) !== today
                      ? new Date(anchor).setHours(9, 0, 0, 0)
                      : null
                  )
                  setQuickCreateOpen(true)
                }}
                className="w-[45px] h-[42px] rounded-[15px] text-white flex items-center justify-center cursor-pointer touch-manipulation disabled:opacity-45"
                style={{ backgroundColor: 'var(--m-solid)' }}
              >
                <Plus className="w-6 h-6" />
              </button>
            </div>

            <NavButton
              id="chat"
              label={t('会话')}
              icon={MessageSquare}
              active={activeTab === 'chat'}
              onClick={() => {
                setSelectedSessionRowId(null)
                setMainChat(false)
                setActiveTab('chat')
              }}
            />
            <NavButton
              id="profile"
              label={t('我的')}
              icon={User}
              active={activeTab === 'profile'}
              onClick={() => setActiveTab('profile')}
            />
          </div>
        </nav>
      )}

      {/* Quick Create Sheet */}
      <MobileQuickCreateSheet
        isOpen={quickCreateOpen}
        initialStartAt={quickCreateStartAt}
        projects={projects}
        tags={tags}
        agentOptions={agentOptions}
        onClose={() => setQuickCreateOpen(false)}
        onCreated={async (taskKey) => {
          const hostId = activeHostIdRef.current
          await loadWorkspaceData()
          if (taskKey && hostId === activeHostIdRef.current) showUnscheduled(taskKey + '::unlinked')
        }}
        onToast={showToast}
      />

      {/* Task / Calendar / Gantt Detail Bottom Sheet */}
      <MobileTaskDetailSheet
        target={detailTarget}
        view={tasksSubView}
        onSchedule={setScheduling}
        onUnschedule={unscheduleTask}
        onShowInView={(view) => {
          if (detailTarget?.row) focusTask(detailTarget.row, view, detailTarget.event?.startAt ?? anchor)
        }}
        errorSummary={
          detailTarget
            ? overview.cards.find(
                (card) =>
                  card.bucket === 'error' &&
                  ((card.row && card.row.rowId === detailTarget.row?.rowId) ||
                    (card.eventId && card.eventId === detailTarget.event?.eventId))
              )?.snippet
            : undefined
        }
        isReadOnly={isReadOnly}
        onClose={() => setDetailKey(null)}
        onOpenSession={openSessionForRow}
        onTriggerNow={handleRetryTask}
        onStopTask={handleStopTask}
        onAcceptTask={handleAcceptTask}
        onRescheduleEvent={handleRescheduleEvent}
        onDeleteAutomation={handleDeleteAutomation}
        onSendFollowup={handleSendFollowup}
      />

      {scheduling && !isReadOnly && (
        <MobileScheduleSheet
          row={scheduling}
          day={activeTab === 'tasks' && tasksSubView !== 'list' ? anchor : today}
          nowMs={nowMs}
          onClose={() => setScheduling(null)}
          onSave={scheduleTask}
        />
      )}

      {pairing}

      {/* Sensitive Action Explicit Confirmation Sheet */}
      <MobileBottomSheet
        isOpen={pendingConfirm !== null}
        title={t('敏感操作确认')}
        onClose={() => {
          pendingConfirm?.resolve(false)
          setPendingConfirm(null)
        }}
        footer={
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => {
                pendingConfirm?.resolve(false)
                setPendingConfirm(null)
              }}
              className="min-h-[46px] rounded-2xl text-mobile-body font-medium cursor-pointer touch-manipulation"
              style={{ backgroundColor: 'var(--m-surface-variant)' }}
            >
              {t('取消')}
            </button>
            <button
              type="button"
              onClick={() => {
                pendingConfirm?.resolve(true)
                setPendingConfirm(null)
              }}
              className="min-h-[46px] rounded-2xl text-mobile-body font-semibold text-white cursor-pointer touch-manipulation"
              style={{ backgroundColor: 'var(--m-solid)' }}
            >
              {t('确认执行')}
            </button>
          </div>
        }
      >
        <div className="flex items-start gap-3 py-2">
          <ShieldAlert className="w-6 h-6 shrink-0 mt-0.5" style={{ color: 'var(--m-warn)' }} />
          <div className="space-y-1">
            <p className="text-mobile-body font-medium leading-relaxed">{pendingConfirm?.message}</p>
            <p className="text-mobile-meta" style={{ color: 'var(--m-text-secondary)' }}>
              {t('该操作会远程变更桌面端任务或代码状态，已记录至桌面端审计日志。')}
            </p>
          </div>
        </div>
      </MobileBottomSheet>

      {/* Mobile Toast */}
      {homeAction.pending && (
        <div className="mobile-action-notice" role="status">
          <span>{homeAction.pending.message}</span>
          <button type="button" onClick={homeAction.undo}>
            {t('撤销')}
          </button>
        </div>
      )}
      {toast && !homeAction.pending && (
        <div
          role={toast.type === 'error' ? 'alert' : 'status'}
          className="fixed left-4 right-4 bottom-20 z-[100] mobile-toast bg-[#1F2329] text-white px-4 py-3 rounded-2xl shadow-xl flex items-center gap-2.5 text-sm"
        >
          {toast.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-[#34D399] shrink-0" />
          ) : toast.type === 'error' ? (
            <AlertCircle className="w-4 h-4 text-[#F87171] shrink-0" />
          ) : (
            <Info className="w-4 h-4 text-[#60A5FA] shrink-0" />
          )}
          <span className="flex-1 leading-snug">{toast.message}</span>
          <button
            type="button"
            onClick={() => setToast(null)}
            aria-label={t('关闭提示')}
            className="text-[#8F959E] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  )
}

function NavButton({
  id,
  label,
  icon: Icon,
  active,
  onClick
}: {
  id: MobileNavTab
  label: string
  icon: typeof Home
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      data-mobile-nav-tab={id}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      className="min-h-[50px] py-1 rounded-2xl flex flex-col items-center justify-center gap-[3px] text-[12px] cursor-pointer touch-manipulation transition-colors"
      style={{
        color: active ? 'var(--m-primary)' : 'var(--m-text-muted)',
        fontWeight: active ? 650 : 400
      }}
    >
      <Icon size={21} />
      <span className="leading-tight truncate max-w-full">{label}</span>
    </button>
  )
}
