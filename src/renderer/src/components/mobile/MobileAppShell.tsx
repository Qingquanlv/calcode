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
  BarChart3,
  CheckCircle2,
  Home,
  Info,
  ListChecks,
  Loader2,
  RefreshCw,
  ShieldAlert,
  User,
  Wifi,
  WifiOff,
  X
} from 'lucide-react'
import calcodeIcon from '../../assets/calcode.svg'
import { applySessionUpdate } from '../../utils/session-update'
import { useQuotaSnapshot } from '../../hooks/useQuotaSnapshot'
import { dispatchSessionChatFollowup } from '../SessionDetailDrawer'
import { singlePlannedBlock } from '../../../../shared/calendar-events'
import { applyPendingOpsToEvents } from '../../../../shared/calendar-cache'
import { TOOL_LABELS } from '../../../../shared/agents'
import { getLanguagePreference, subscribeLanguage, t } from '../../../../shared/i18n'
import { IPC_REQUESTS } from '../../../../shared/ipc'
import type {
  AgentLaunchOption,
  AttachedCalendarEventRef,
  CalendarEventAutomation,
  CalendarEventItem,
  DashboardSubtaskRow,
  GanttCompletionInput,
  GanttRow,
  MemoryEntryMeta,
  ProjectRecord,
  TagRecord,
  TaskPriority,
  TriageQueueItem
} from '../../../../shared/types'
import {
  RemoteClientError,
  parsePairingPayload,
  type RemoteClientController
} from '../../platform/remote-client'
import {
  getAndroidNotificationSettings,
  parseDecisionDeepLink,
  reportTriageSnapshotToAndroid,
  subscribeAndroidNotificationSettings,
  type AndroidNotificationSettings
} from '../../platform/decision-notifications'
import { closeTopMobileSheet, MobileBottomSheet } from './MobileBottomSheet'
import { MobileCalendarView } from './MobileCalendarView'
import { MobileChatView } from './MobileChatView'
import { MobileDashboardView, type MobileDashboardSection } from './MobileDashboardView'
import {
  findDashboardJumpRow,
  resolveSubtaskDisplay,
  type DashboardSubtaskStatusFilter
} from '../../utils/dashboard-subtasks'
import {
  applyLocalCompletionToRow,
  resolveCalendarEventCompletionControl,
  resolveRowCompletionControl
} from '../../utils/gantt-completion'
import { formatDateTimeShort, rowProjectName } from '../../utils/gantt-math'
import { formatIpcError } from '../../utils/ipc-error'
import { useHomeAction } from './useHomeAction'
import { useBriefing } from '../../hooks/useChiefOfStaff'
import { buildHomeOverview, MobileHomeView } from './MobileHomeView'
import { MobileOnboardingView } from './MobileOnboardingView'
import { MobileProfileView } from './MobileProfileView'
import { MobileQuickCreateSheet } from './MobileQuickCreateSheet'
import { MobileTaskDetailSheet, type MobileTaskDetailTarget } from './MobileTaskDetailSheet'
import { MobileScheduleSheet } from './MobileScheduleSheet'
import { acceptMobileTask, emptyFilters, filterTasks, localDay, statuses, withTaskSchedule } from './mobile-tasks'
import { MobileTaskListView } from './MobileTaskListView'
import type { ProgressFilter } from './MobileToday'

export type MobileNavTab = 'home' | 'tasks' | 'dashboard' | 'profile'
export type MobileTasksSubView = 'calendar' | 'gantt'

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

const SENSITIVE_LABELS: Record<string, string> = {
  [IPC_REQUESTS.unscheduleTask]: '确认撤下本地排期并保留任务？',
  [IPC_REQUESTS.setGanttCompletion]: '将这条任务标记为完成？',
  [IPC_REQUESTS.completeSubtask]: '确认将该任务标记为已完成并验收闭环？',
  [IPC_REQUESTS.stopSubtask]: '确认立即停止当前正在运行的智能体任务？',
  [IPC_REQUESTS.deleteCalendarAutomation]: '确认删除该任务的自动化执行配置？',
  [IPC_REQUESTS.deleteTag]: '确认删除该标签分组？',
  [IPC_REQUESTS.unbindSession]: '确认解除当前任务与会话的绑定？',
  [IPC_REQUESTS.publishSubtaskAction]: '确认向远程仓库提交/发布该任务的变更？',
  [IPC_REQUESTS.approveOutboxItem]: '确认批准并发送该外发评论/回复？',
  [IPC_REQUESTS.withdrawOutboxItem]: '确认撤回该外发草稿？',
  [IPC_REQUESTS.discardTaskChatThread]: '确认清空当前主会话线程？',
  [IPC_REQUESTS.submitSingleRunApproval]: '确认执行本次单次授权？'
}

export function MobileAppShell({ controller }: { controller: RemoteClientController }) {
  const language = useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot)

  const [activeTab, setActiveTab] = useState<MobileNavTab>('home')
  const [homeProgress, setHomeProgress] = useState<ProgressFilter | null>(null)
  const [tasksSubView, setTasksSubView] = useState<MobileTasksSubView>('calendar')
  const [unscheduledSheetKey, setUnscheduledSheetKey] = useState(0)
  const [filters, setFilters] = useState(emptyFilters)
  const [focusId, setFocusId] = useState<string | null>(null)
  const [focusKey, setFocusKey] = useState(0)
  const [mainChat, setMainChat] = useState(false)
  const [dashboardBriefingOpen, setDashboardBriefingOpen] = useState(false)
  const [dashboardRefreshNonce, setDashboardRefreshNonce] = useState(0)
  const [chatDraft, setChatDraft] = useState<{ text: string; nonce: number } | null>(null)
  const { briefing, period, setPeriod } = useBriefing(
    snapshot.status === 'connected' && (activeTab === 'home' || activeTab === 'dashboard')
      ? snapshot.activeHost?.id ?? null
      : null
  )
  const [memoryMeta, setMemoryMeta] = useState<MemoryEntryMeta[]>([])
  const [memorySheetOpen, setMemorySheetOpen] = useState(false)
  const quota = useQuotaSnapshot({
    enabled: snapshot.status === 'connected',
    resetKey: snapshot.activeHost ? `${snapshot.activeHost.id}:${snapshot.activeHost.deviceId}` : null
  })
  const [memoryBusyId, setMemoryBusyId] = useState<string | null>(null)
  const [showPairFlow, setShowPairFlow] = useState(false)
  const [pairPrefill, setPairPrefill] = useState<{ url?: string; code?: string; label?: string } | undefined>(
    undefined
  )
  const [pendingTriageFocus, setPendingTriageFocus] = useState<{
    cardId: string
    itemId?: string
    nonce: number
  } | null>(null)
  const [notifSettings, setNotifSettings] = useState<AndroidNotificationSettings>(() =>
    getAndroidNotificationSettings()
  )
  const [calendarJumpDateMs, setCalendarJumpDateMs] = useState<number | null>(null)

  const [nowMs, setNowMs] = useState(Date.now)
  const [isLoading, setIsLoading] = useState(false)
  const [calendarRangeLoading, setCalendarRangeLoading] = useState(false)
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
  const [pendingCompletionKey, setPendingCompletionKey] = useState<string | null>(null)
  const completingRef = useRef(false)
  const bypassGanttCompletionConfirmRef = useRef(false)
  const [attachedRows, setAttachedRows] = useState<GanttRow[]>([])
  const [attachedEvents, setAttachedEvents] = useState<AttachedCalendarEventRef[]>([])
  const [toast, setToast] = useState<{
    id: number
    message: string
    type: 'info' | 'success' | 'error'
  } | null>(null)
  const [pendingConfirm, setPendingConfirm] = useState<{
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

  // Minute ticker for elapsed time & current time line
  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])

  const askForConfirmation = useCallback((message: string) =>
    new Promise<boolean>(resolve => setPendingConfirm({ message, resolve })), [])

  useEffect(() => {
    controller.setConfirmSensitiveHandler((channel, args) => {
      if (channel === IPC_REQUESTS.setGanttCompletion) {
        if (bypassGanttCompletionConfirmRef.current) return true
        const input = args?.[0] as GanttCompletionInput | undefined
        const label = input?.previous === 'local' ? '重新打开任务' : '将这条任务标记为完成？'
        return askForConfirmation(t(label as Parameters<typeof t>[0]))
      }
      return askForConfirmation(t((SENSITIVE_LABELS[channel] || '确认执行此敏感操作？') as Parameters<typeof t>[0]))
    })
    return () => controller.setConfirmSensitiveHandler(undefined)
  }, [controller, askForConfirmation])

  // Board blocks own the task title and time. Only enrich those blocks with calendar metadata.
  const { taskEvents, eventById } = useMemo(() => {
    const eventById = new Map(calendarEvents.map((event) => [event.eventId, event]))
    const slots = new Map<string, CalendarEventItem>()
    for (const row of rows) {
      for (const { eventId, startAt, endAt, calendarName } of row.plannedBlocks) {
        if (!eventId || !Number.isFinite(startAt) || !Number.isFinite(endAt)) continue
        const metadata = eventById.get(eventId) ?? {
          eventId,
          baseEventId: eventId,
          projectName: row.projectName,
          calendarName: calendarName || row.projectName || 'CalCode',
          calendarType: 'local' as const,
          allDay: false,
          notes: '',
          isRecurring: false,
          isReadOnly: false
        }
        const event = { ...metadata, title: row.taskTitle, startAt, endAt }
        slots.set(eventId, event)
        eventById.set(eventId, event)
      }
    }
    return { taskEvents: [...slots.values()], eventById }
  }, [calendarEvents, rows])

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
    const event = evId ? eventById.get(evId) ?? null : null
    const automation = evId ? (automations.find((a) => a.eventId === evId) ?? null) : null
    if (!row && !event && !automation) return null
    return { row, event, automation }
  }, [detailKey, rows, eventById, automations])

  // Subscribe to Android native notification permission/toggle changes
  useEffect(() => {
    setNotifSettings(getAndroidNotificationSettings())
    return subscribeAndroidNotificationSettings(controller, setNotifSettings)
  }, [controller])

  // Handle Android calcode://pair & calcode://triage deep links (cold start + warm onNewIntent)
  useEffect(() => {
    const consumeDeepLink = (raw: string) => {
      const decisionTarget = parseDecisionDeepLink(raw)
      if (decisionTarget) {
        closeTopMobileSheet()
        setShowPairFlow(false)
        setMainChat(false)
        setSelectedSessionRowId(null)
        setDetailKey(null)
        setMemorySheetOpen(false)
        setQuickCreateOpen(false)
        setScheduling(null)
        setDashboardBriefingOpen(false)
        setActiveTab('home')
        if (
          decisionTarget.hostId &&
          decisionTarget.hostId !== activeHostIdRef.current &&
          controller.getSnapshot().hosts.some((h) => h.id === decisionTarget.hostId)
        ) {
          void controller.switchHost(decisionTarget.hostId)
        }
        setPendingTriageFocus({
          cardId: decisionTarget.cardId,
          itemId: decisionTarget.itemId,
          nonce: Date.now()
        })
        return
      }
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
      if (selectedSessionRowId) {
        setSelectedSessionRowId(null)
        return true
      }
      if (mainChat) {
        setMainChat(false)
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
  // Cover whole month grids (six weeks including adjacent months) and the home workspace.
  const windowStart = Math.min(localDay(today, -14), localDay(anchor, -36))
  const windowEnd = Math.max(localDay(today, 30), localDay(anchor, 42))
  const loadSequence = useRef(0)
  const loadedCalendarRangesRef = useRef<Array<{ start: number; end: number }>>([])
  const calendarRangeReqIdRef = useRef(0)
  const activeHostIdRef = useRef<string | null>(snapshot.activeHost?.id ?? null)

  useEffect(() => {
    loadSequence.current++
    activeHostIdRef.current = snapshot.activeHost?.id ?? null
    loadedCalendarRangesRef.current = []
    calendarRangeReqIdRef.current += 1
    setCalendarEvents([])
    setRows([])
    setIsLoading(false)
    setCalendarRangeLoading(false)
    setTriageItems([])
    setAutomations([])
    setProjects([])
    setTags([])
    setAgentOptions([])
    setAttachedRows([])
    setAttachedEvents([])
    setMainChat(false)
    setDashboardBriefingOpen(false)
    setChatDraft(null)
    setUnscheduledSheetKey(0)
    setMemoryMeta([])
    setMemorySheetOpen(false)
    setSelectedSessionRowId(null)
    setDetailKey(null)
    setPendingCompletionKey(null)
    completingRef.current = false
    bypassGanttCompletionConfirmRef.current = false
    setFilters(emptyFilters)
    setCalendarJumpDateMs(null)
    setFocusId(null)
    setScheduling(null)
    setHomeProgress(null)
    setQuickCreateOpen(false)
  }, [snapshot.activeHost?.id, snapshot.activeHost?.deviceId])

  const loadWorkspaceData = useCallback(async () => {
    if (snapshot.status !== 'connected') return
    const request = ++loadSequence.current
    const hostIdAtStart = activeHostIdRef.current
    setIsLoading(true)
    try {
      const [boardRes, triageRes, calCacheRes, autoRes, projRes, tagRes, agentRes, memoryMetaRes] = await Promise.allSettled(
        [
          window.api.getBoard(windowStart, windowEnd, { background: true }),
          window.api.listTriageQueue(),
          window.api.getCalendarCache(),
          window.api.listCalendarAutomations(),
          window.api.listProjects({ metadataOnly: true }),
          window.api.listTags(),
          window.api.getAgentLaunchOptions(),
          window.api.listMemoryEntriesMeta?.() ?? Promise.resolve([])
        ]
      )

      if (request !== loadSequence.current || activeHostIdRef.current !== hostIdAtStart) return
      if (boardRes.status === 'fulfilled' && boardRes.value) setRows(boardRes.value.rows)
      else showToast(t('同步桌面端数据失败'), 'error')
      if (triageRes.status === 'fulfilled' && Array.isArray(triageRes.value)) {
        setTriageItems(triageRes.value)
        reportTriageSnapshotToAndroid(controller.getActiveHost?.() ?? snapshot.activeHost, triageRes.value)
      }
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
      if (memoryMetaRes.status === 'fulfilled' && Array.isArray(memoryMetaRes.value)) {
        setMemoryMeta(memoryMetaRes.value)
      }
    } catch (err) {
      if (request !== loadSequence.current || activeHostIdRef.current !== hostIdAtStart) return
      showToast(err instanceof Error ? err.message : t('同步桌面端数据失败'), 'error')
    } finally {
      if (request === loadSequence.current) setIsLoading(false)
    }
  }, [snapshot.status, windowStart, windowEnd, showToast])

  useEffect(() => {
    void loadWorkspaceData()
  }, [snapshot.activeHost?.id, snapshot.activeHost?.deviceId, loadWorkspaceData])

  const handleCalendarRangeChange = useCallback(
    async (startAt: number, endAt: number) => {
      if (snapshot.status !== 'connected') return
      if (isCalendarRangeCovered(loadedCalendarRangesRef.current, startAt, endAt)) return

      const reqId = ++calendarRangeReqIdRef.current
      setCalendarRangeLoading(true)
      try {
        const res = await window.api.listCalendarEvents(startAt, endAt)
        if (reqId !== calendarRangeReqIdRef.current) return
        // A successful pull re-indexes tasks. Refresh rows and metadata together.
        if (res.ok) await loadWorkspaceData()
        if (reqId !== calendarRangeReqIdRef.current) return
        loadedCalendarRangesRef.current = mergeCalendarRanges(loadedCalendarRangesRef.current, {
          start: startAt,
          end: endAt
        })
      } catch (err) {
        if (reqId !== calendarRangeReqIdRef.current) return
        showToast(err instanceof Error ? err.message : t('同步桌面端数据失败'), 'error')
      } finally {
        if (reqId === calendarRangeReqIdRef.current) setCalendarRangeLoading(false)
      }
    },
    [snapshot.status, showToast, loadWorkspaceData]
  )

  // Real-time SSE updates & reconnect resync compensation
  useEffect(() => {
    // The desktop foreground snapshot can omit backlog rows even for the same date range.
    let refreshTimer: ReturnType<typeof setTimeout> | undefined
    const refresh = () => {
      if (refreshTimer) return
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined
        void loadWorkspaceData()
      }, 150)
    }
    const unsubBoard = controller.api.onBoardUpdated(refresh)
    const unsubTriage = controller.api.onTriageUpdated(() => {
      const hostAtStart = controller.getActiveHost?.() ?? snapshot.activeHost
      void window.api
        .listTriageQueue()
        .then((items) => {
          if (hostAtStart?.id !== activeHostIdRef.current) return
          setTriageItems(items)
          reportTriageSnapshotToAndroid(hostAtStart, items)
        })
        .catch(() => undefined)
    })

    const unsubAuto = controller.api.onCalendarAutomationUpdated(refresh)
    const unsubResync = controller.onResyncRequired(refresh)
    const unsubSession = controller.api.onSessionUpdated((state) => {
      if (state.archived || state.status === 'completed') refresh()
      setRows(prev => applySessionUpdate(prev, state))
    })
    return () => {
      clearTimeout(refreshTimer)
      unsubBoard()
      unsubTriage()
      unsubAuto()
      unsubResync()
      unsubSession()
    }
  }, [controller, loadWorkspaceData])

  const overview = useMemo(
    () => buildHomeOverview(rows, triageItems, automations, nowMs),
    [rows, triageItems, automations, nowMs, language]
  )
  const memoryPendingCount = useMemo(
    () => memoryMeta.filter((entry) => entry.status === 'pending_review' || entry.status === 'conflict').length,
    [memoryMeta]
  )

  const isReadOnly = snapshot.activeHost?.scope === 'read' || snapshot.status === 'revoked'
  const homeAction = useHomeAction(
    overview.cards,
    snapshot.activeHost?.id ?? null,
    !isReadOnly && snapshot.status === 'connected' && !showPairFlow,
    showToast
  )

  // First-launch / unpaired / explicit pair screen
  const pairing = (snapshot.status === 'unpaired' || showPairFlow) && (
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
        setMainChat(false)
        setSelectedSessionRowId(null)
        setDashboardBriefingOpen(false)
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
        decidedBy: 'human',
        expectedVersion: {
          itemId: item.itemId,
          eventId: item.eventId ?? null,
          rowId: item.rowId ?? null,
          lastMessageTs: item.lastMessageTs,
          runVersion: item.automation?.updatedAt ?? item.lastMessageTs
        },
        idempotencyKey: `mobile-reply:${item.itemId}:${item.lastMessageTs}`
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
      const interrupted = automations.some(a => a.eventId === eventId && a.status === 'interrupted')
      if (interrupted) {
        const confirmed = await askForConfirmation(
          t('上次启动中断，智能体可能仍在运行。请先核查原客户端和工作目录，确认未执行再重试。')
        )
        if (!confirmed) return false
      }
      if (controller.getActiveHost()?.id !== snapshot.activeHost?.id) return false
      const res = await window.api.triggerCalendarAutomationNow(eventId, interrupted)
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
    eventId: string | null = singlePlannedBlock(row)?.eventId ?? null
  ) => {
    try {
      await acceptMobileTask(window.api, row, eventId, automations)
      showToast(t('已人工验收完成'), 'success')
      setDashboardRefreshNonce((n) => n + 1)
      await loadWorkspaceData()
      return true
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('验收失败'), 'error')
    }
    return false
  }

  const handleToggleRowCompletion = async (row: GanttRow): Promise<boolean> => {
    if (isReadOnly || completingRef.current) return false
    const control = resolveRowCompletionControl(row)
    if (control.blockedToastMessage !== null) {
      showToast(control.blockedToastMessage, 'info')
      return false
    }

    const completing = control.canCompleteLocally
    const block = singlePlannedBlock(row)
    const needsConfirm = completing && row.status === 'questioning'
    if (needsConfirm) {
      const confirmMessage = [
        t('将这条任务标记为完成？'),
        row.tool && row.sessionId ? `${TOOL_LABELS[row.tool]} · ${row.sessionId}` : null,
        [rowProjectName(row), block && formatDateTimeShort(block.startAt)]
          .filter(Boolean)
          .join(' · '),
        `「${row.taskTitle.replace(/\s+/g, ' ').slice(0, 90)}」`,
        row.sessionTitle?.replace(/\s+/g, ' ').slice(0, 120),
        t('智能体正在等待你的答复。')
      ]
        .filter(Boolean)
        .join('\n')
      if (!(await askForConfirmation(confirmMessage))) return false
    }

    const hostIdAtStart = activeHostIdRef.current
    completingRef.current = true
    setPendingCompletionKey(row.rowId)
    try {
      bypassGanttCompletionConfirmRef.current = true
      let result: { synced: boolean; message: string }
      try {
        result = await window.api.setGanttCompletion({
          taskKey: row.taskKey,
          tool: row.tool,
          sessionId: row.sessionId,
          bindingSource: row.bindingSource,
          lastMessageTs: row.lastMessageTs ?? null,
          eventId: block?.eventId ?? null,
          previous: row.completion ?? null,
          confirmed: needsConfirm
        })
      } finally {
        bypassGanttCompletionConfirmRef.current = false
      }
      if (hostIdAtStart !== activeHostIdRef.current) return false
      setRows((items) =>
        items.map((item) => {
          if (
            item.rowId !== row.rowId ||
            item.sessionId !== row.sessionId ||
            item.tool !== row.tool ||
            item.taskKey !== row.taskKey
          ) {
            return item
          }
          return applyLocalCompletionToRow(item, completing)
        })
      )
      if (block?.eventId && (!completing || !row.multipleSessions)) {
        const now = Date.now()
        setAutomations((prev) =>
          prev.map((a) =>
            a.eventId === block.eventId
              ? completing
                ? { ...a, runState: 'completed', closedAt: a.closedAt ?? now }
                : { ...a, runState: a.createdSessionId ? 'in_review' : null, closedAt: null, closedReason: null }
              : a
          )
        )
      }
      showToast(result.message, 'success')
      setDashboardRefreshNonce((n) => n + 1)
      void loadWorkspaceData()
      return true
    } catch (err) {
      if (hostIdAtStart !== activeHostIdRef.current) return false
      showToast(formatIpcError(err, t('任务状态更新失败')), 'error')
      void loadWorkspaceData()
      return false
    } finally {
      completingRef.current = false
      setPendingCompletionKey(null)
    }
  }

  const handleToggleEventCompletion = async (
    event: CalendarEventItem,
    automation?: CalendarEventAutomation | null
  ): Promise<boolean> => {
    if (isReadOnly) return false
    const matchedRows = rows.filter((r) =>
      r.plannedBlocks.some((block) => block.eventId === event.eventId)
    )
    const control = resolveCalendarEventCompletionControl({
      event,
      automation,
      matchedRows
    })
    if (!control.visible) return false
    if (control.matchedSingleRow) {
      return handleToggleRowCompletion(control.matchedSingleRow)
    }
    if (completingRef.current) return false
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
      if (!(await askForConfirmation(confirmMessage))) return false
    }

    const hostIdAtStart = activeHostIdRef.current
    completingRef.current = true
    setPendingCompletionKey(event.eventId)
    try {
      const taskKey = matchedRows[0]?.taskKey
      const res = await window.api.setSubtaskCompletion({
        ...(taskKey ? { taskKey } : {}),
        eventId: event.eventId,
        completed: nextCompleted
      })
      if (hostIdAtStart !== activeHostIdRef.current) return false
      if (!res.ok) {
        showToast(
          res.error || t('任务状态更新失败'),
          res.status === 'running' ? 'info' : 'error'
        )
        return false
      }
      if (taskKey && (!nextCompleted || res.status === 'completed')) {
        setRows((items) =>
          items.map((item) =>
            item.taskKey === taskKey ? applyLocalCompletionToRow(item, nextCompleted) : item
          )
        )
      }
      if (!nextCompleted || res.status === 'completed') {
        const now = Date.now()
        setAutomations((prev) =>
          prev.map((a) =>
            a.eventId === event.eventId
              ? nextCompleted
                ? { ...a, runState: 'completed', closedAt: a.closedAt ?? now }
                : { ...a, runState: a.createdSessionId ? 'in_review' : null, closedAt: null, closedReason: null }
              : a
          )
        )
      }
      showToast(
        nextCompleted
          ? res.status === 'partial'
            ? t('部分会话已标记完成，仍有运行中或未完成会话')
            : t('已标记完成')
          : t('已重新打开任务'),
        res.status === 'partial' ? 'info' : 'success'
      )
      setDashboardRefreshNonce((n) => n + 1)
      void loadWorkspaceData()
      return true
    } catch (err) {
      if (hostIdAtStart !== activeHostIdRef.current) return false
      showToast(formatIpcError(err, t('任务状态更新失败')), 'error')
      return false
    } finally {
      completingRef.current = false
      setPendingCompletionKey(null)
    }
  }

  const handleToggleSubtaskCompletion = async (
    subtask: DashboardSubtaskRow,
    statusFilter: DashboardSubtaskStatusFilter
  ): Promise<boolean> => {
    if (isReadOnly) return false
    const display = resolveSubtaskDisplay(subtask, statusFilter)
    const matched = findDashboardJumpRow(rows, display.jumpTarget)
    if (matched) {
      return handleToggleRowCompletion(matched)
    }
    if (completingRef.current) return false
    const primary = display.primary
    if (primary.bindingSource === 'unavailable' && primary.status === 'unlinked') {
      showToast(t('已绑定的会话暂不可用，请启用对应智能体或刷新会话'), 'info')
      return false
    }
    if (primary.status === 'answering') {
      showToast(t('会话还在回答中，请等待结束后再标记完成'), 'info')
      return false
    }
    const isCompleted = primary.status === 'completed'
    if (isCompleted && !subtask.isManuallyCompleted) {
      showToast(t('请在原生客户端恢复该会话后刷新'), 'info')
      return false
    }

    const nextCompleted = !isCompleted
    if (nextCompleted && primary.status === 'questioning') {
      const confirmMessage = [
        t('将这条任务标记为完成？'),
        primary.tool && primary.sessionId
          ? `${TOOL_LABELS[primary.tool]} · ${primary.sessionId}`
          : null,
        `「${subtask.title.replace(/\s+/g, ' ').slice(0, 90)}」`,
        t('智能体正在等待你的答复。')
      ]
        .filter(Boolean)
        .join('\n')
      if (!(await askForConfirmation(confirmMessage))) return false
    }

    const hostIdAtStart = activeHostIdRef.current
    completingRef.current = true
    setPendingCompletionKey(subtask.taskKey)
    try {
      const res = await window.api.setSubtaskCompletion({
        taskKey: subtask.taskKey,
        ...(display.isMultiSession
          ? { tool: primary.tool, sessionId: primary.sessionId }
          : {}),
        completed: nextCompleted
      })
      if (hostIdAtStart !== activeHostIdRef.current) return false
      if (!res.ok) {
        showToast(
          res.error || t('任务状态更新失败'),
          res.status === 'running' ? 'info' : 'error'
        )
        return false
      }
      if (!nextCompleted || res.status === 'completed') {
        setRows((items) =>
          items.map((item) =>
            item.taskKey === subtask.taskKey
              ? applyLocalCompletionToRow(item, nextCompleted)
              : item
          )
        )
      }
      showToast(
        nextCompleted
          ? res.status === 'partial'
            ? t('部分会话已标记完成，仍有运行中或未完成会话')
            : t('已标记完成')
          : t('已重新打开任务'),
        res.status === 'partial' ? 'info' : 'success'
      )
      setDashboardRefreshNonce((n) => n + 1)
      void loadWorkspaceData()
      return true
    } catch (err) {
      if (hostIdAtStart !== activeHostIdRef.current) return false
      showToast(formatIpcError(err, t('任务状态更新失败')), 'error')
      return false
    } finally {
      completingRef.current = false
      setPendingCompletionKey(null)
    }
  }

  const focusTask = (row: GanttRow, view: MobileTasksSubView, startAt: number) => {
    if (!filterTasks([row], filters).length) {
      setFilters({
        ...emptyFilters,
        statuses: emptyFilters.statuses.includes(row.status) ? emptyFilters.statuses : [...statuses]
      })
    }
    setCalendarJumpDateMs(startAt)
    setFocusId(row.rowId)
    setFocusKey((key) => key + 1)
    setUnscheduledSheetKey(0)
    setTasksSubView(view)
    setDetailKey(null)
    setMainChat(false)
    setSelectedSessionRowId(null)
    setDashboardBriefingOpen(false)
    setActiveTab('tasks')
  }

  const showUnscheduled = (rowId: string) => {
    const target = rows.find((r) => r.rowId === rowId)
    setFilters({
      ...emptyFilters,
      statuses:
        target && !emptyFilters.statuses.includes(target.status) ? [...statuses] : emptyFilters.statuses
    })
    setMainChat(false)
    setSelectedSessionRowId(null)
    setDashboardBriefingOpen(false)
    setActiveTab('tasks')
    setDetailKey(null)
    setFocusId(rowId)
    setFocusKey((key) => key + 1)
    setUnscheduledSheetKey((key) => key + 1)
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
        priority,
        ...meta
      })
      if (!res.ok) throw new Error(res.error)
      const updatedEvent = res.event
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
      if (activeTab === 'tasks') setCalendarJumpDateMs(startAt)
      showToast(t('排期已更新'), 'success')
      await loadWorkspaceData()
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('更新排期失败'), 'error')
    }
  }

  const handleDeleteAutomation = async (eventId: string) => {
    try {
      const res = await window.api.deleteCalendarAutomation(eventId)
      if (!res.ok) throw new Error(t('删除任务配置失败'))
      showToast(t('已删除任务配置'), 'info')
      void loadWorkspaceData()
      return true
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('删除任务配置失败'), 'error')
      return false
    }
  }

  const handleSendFollowup = async (row: GanttRow, prompt: string) => {
    try {
      let message = t('已追加指令给智能体')
      if (row.tool && row.sessionId) {
        await dispatchSessionChatFollowup({ row, text: prompt, api: window.api })
      } else {
        const eventId = singlePlannedBlock(row)?.eventId
        if (!eventId) throw new Error(t('该任务尚未关联会话或日程'))
        const res = await window.api.attachSubtaskFollowup({ eventId, prompt })
        if (!res.ok) throw new Error(res.error || t('追加指令失败'))
        if (res.mode === 'appended_notes') message = t('已追加到任务备注')
      }
      showToast(message, 'success')
      await loadWorkspaceData()
      return true
    } catch (err) {
      showToast(err instanceof Error ? err.message : t('追加指令失败'), 'error')
    }
    return false
  }

  const openSessionForRow = (rowId: string, preserveMainChat = false) => {
    if (!preserveMainChat) setMainChat(false)
    setSelectedSessionRowId(rowId)
  }

  const openDashboard = (section: MobileDashboardSection = 'overview') => {
    setMainChat(false)
    setSelectedSessionRowId(null)
    setDashboardBriefingOpen(section === 'briefing')
    setActiveTab('dashboard')
  }

  const openCalendar = (ms: number) => {
    setMainChat(false)
    setSelectedSessionRowId(null)
    setDashboardBriefingOpen(false)
    setFilters(emptyFilters)
    setFocusId(null)
    setCalendarJumpDateMs(ms)
    setTasksSubView('calendar')
    setActiveTab('tasks')
  }
  const resolveConfirmation = (confirmed: boolean) => {
    pendingConfirm?.resolve(confirmed)
    setPendingConfirm(null)
  }

  const workspaceBusy = isLoading || calendarRangeLoading || snapshot.status === 'connecting'
  const warnHttp = snapshot.status === 'connected' && snapshot.isInsecureHttp
  const renderHeader = (heading?: ReactNode) => (
    <>
      <header className="mw shrink-0">
        {heading || (
          <div className="bar">
            <button type="button" className="brand" onClick={() => setActiveTab('profile')}>
              <img src={calcodeIcon} alt="" width={26} height={26} />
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
              onClick={() => {
                void loadWorkspaceData()
                if (activeTab === 'dashboard') setDashboardRefreshNonce((n) => n + 1)
              }}
              aria-label={t('刷新同步')}
              className="square"
            >
              <RefreshCw size={18} className={workspaceBusy ? 'animate-spin' : ''} />
            </button>
          </div>
        )}
      </header>
      {/* Connecting / Offline / Reconnecting / Revoked Status Banner */}
      {snapshot.status !== 'connected' && (
        <div
          role="status"
          className="px-3.5 py-2 flex items-center justify-between gap-2 text-mobile-meta shrink-0"
          style={{
            backgroundColor:
              snapshot.status === 'connecting'
                ? 'var(--m-primary-container)'
                : snapshot.status === 'revoked' || snapshot.status === 'protocol_mismatch'
                  ? 'var(--m-danger-container)'
                  : 'var(--m-warn-container)',
            color:
              snapshot.status === 'connecting'
                ? 'var(--m-primary)'
                : snapshot.status === 'revoked' || snapshot.status === 'protocol_mismatch'
                  ? 'var(--m-danger)'
                  : 'var(--m-warn)'
          }}
        >
          <span className="inline-flex items-center gap-1.5 min-w-0">
            {(snapshot.status === 'connecting' || snapshot.status === 'reconnecting') && (
              <Loader2 size={14} className="animate-spin shrink-0" />
            )}
            <span className="truncate">
              {snapshot.status === 'connecting'
                ? t('正在连接电脑…')
                : snapshot.status === 'revoked'
                  ? t('设备授权已撤销，请重新配对')
                  : snapshot.status === 'protocol_mismatch'
                    ? snapshot.lastError || t('协议版本不兼容')
                    : snapshot.status === 'reconnecting'
                      ? t('连接中断，正在重连并补偿消息 (#{0})...', snapshot.reconnectAttempt)
                      : t('电脑离线或网络不可达，恢复后将自动重连')}
            </span>
          </span>
          {snapshot.status === 'connecting' ? null : snapshot.status === 'revoked' ? (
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

  const handleApproveMobileMemory = async (id: string) => {
    if (isReadOnly) return
    setMemoryBusyId(id)
    try {
      const res = await window.api.approveCandidateMemory?.(id)
      if (!res?.ok) {
        void loadWorkspaceData()
        showToast(res?.error || t('更新记忆状态失败'), 'error')
        return
      }
      showToast(t('已批准写入长期记忆'), 'success')
      void loadWorkspaceData()
    } finally {
      setMemoryBusyId(null)
    }
  }

  const handleResolveMobileMemoryConflict = async (entryId: string, resolution: 'keep_new' | 'keep_old') => {
    if (isReadOnly) return
    setMemoryBusyId(entryId)
    try {
      const res = await window.api.resolveMemoryConflict?.({ entryId, resolution })
      if (!res?.ok) {
        void loadWorkspaceData()
        showToast(res?.error || t('更新记忆状态失败'), 'error')
        return
      }
      showToast(
        resolution === 'keep_new' ? t('已采纳新记忆并替换冲突项') : t('已保留原记忆并关闭冲突'),
        'success'
      )
      void loadWorkspaceData()
    } finally {
      setMemoryBusyId(null)
    }
  }

  const openMainChat = (opts?: { draftText?: string }) => {
    setSelectedSessionRowId(null)
    setMainChat(true)
    if (opts?.draftText) {
      setChatDraft({ text: opts.draftText, nonce: Date.now() })
    }
  }

  const openQuickCreate = () => {
    setQuickCreateStartAt(
      activeTab === 'tasks' && localDay(anchor) !== today
        ? new Date(anchor).setHours(9, 0, 0, 0)
        : null
    )
    setQuickCreateOpen(true)
  }

  // The toolbar scrolls with each workspace. Keep connection errors and chat details pinned.
  const toolbar = snapshot.status === 'connected' ? renderHeader() : null
  const selectedSessionRow = selectedSessionRowId
    ? (rows.find((row) => row.rowId === selectedSessionRowId) ?? null)
    : null
  const inConversation = mainChat || selectedSessionRow !== null
  return (
    <div className="mobile-root mobile-safe-top flex flex-col overflow-hidden" data-mobile-shell="">
      {!inConversation && !toolbar && renderHeader()}

      {/* Main Content Area */}
      <main className="relative flex-1 flex flex-col min-h-0 overflow-hidden">
        {workspaceBusy && !inConversation && (
          <div
            className="mobile-loading-bar"
            role="progressbar"
            aria-label={t('加载中…')}
            data-mobile-loading-bar=""
          />
        )}
        {inConversation ? (
          <MobileChatView
            key={snapshot.activeHost?.id}
            mainChat={mainChat}
            onMainChat={setMainChat}
            onOpenMemoryGovernance={() => setMemorySheetOpen(true)}
            onQuickCreate={openQuickCreate}
            draftInjection={chatDraft}
            onDraftInjectionConsumed={() => setChatDraft(null)}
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
            onSelectRowById={(rowId) => openSessionForRow(rowId, mainChat)}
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
        ) : (
          <>
        {activeTab === 'home' && (
          <MobileHomeView
            key={snapshot.activeHost?.id}
            toolbar={toolbar}
            rows={rows}
            progressFilter={homeProgress}
            setProgressFilter={setHomeProgress}
            onRangeChange={handleCalendarRangeChange}
            overview={overview}
            onOpenDay={openCalendar}
            isLoading={isLoading || snapshot.status === 'connecting'}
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
            onToggleCompletion={handleToggleRowCompletion}
            pendingCompletionId={pendingCompletionKey}
            onRefreshWorkspace={() => void loadWorkspaceData()}
            hostId={snapshot.activeHost?.id}
            briefing={briefing}
            onOpenDashboard={openDashboard}
            quotaSnapshot={quota.snapshot ?? null}
            quotaBusy={quota.busy}
            onRefreshQuota={() => void quota.refresh(true)}
            focusTriageTarget={pendingTriageFocus}
            onConsumeTriageFocus={() => setPendingTriageFocus(null)}
            notificationSettings={notifSettings}
            onToast={showToast}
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
            openUnscheduledKey={unscheduledSheetKey}
            onConsumeUnscheduled={() => setUnscheduledSheetKey(0)}
            isLoading={workspaceBusy}
            isReadOnly={isReadOnly}
            onQuickCreate={openQuickCreate}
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
            onToggleCompletion={handleToggleRowCompletion}
            pendingCompletionId={pendingCompletionKey}
            renderAdvanced={(visible) => {
              const ids = new Set(visible.flatMap((row) => row.plannedBlocks.map((b) => b.eventId)))
              return (
                <MobileCalendarView
                  events={taskEvents.filter((e) => ids.has(e.eventId))}
                  rows={visible}
                  nowMs={nowMs}
                  isReadOnly={isReadOnly}
                  day={anchor}
                  onDayChange={setCalendarJumpDateMs}
                  onSelectEvent={(event, row) => setDetailKey({ rowId: row?.rowId, eventId: event.eventId })}
                  onCreateAtSlot={(ms) => {
                    setQuickCreateStartAt(ms)
                    setQuickCreateOpen(true)
                  }}
                  onRescheduleEvent={handleRescheduleEvent}
                  onRangeChange={handleCalendarRangeChange}
                />
              )
            }}
          />
        )}

        {activeTab === 'dashboard' && (
          <MobileDashboardView
            key={snapshot.activeHost?.id}
            toolbar={toolbar}
            refreshNonce={dashboardRefreshNonce}
            nowMs={nowMs}
            boardRows={rows}
            briefing={briefing}
            briefingPeriod={period}
            onBriefingPeriodChange={setPeriod}
            briefingOpen={dashboardBriefingOpen}
            onToggleBriefing={() => setDashboardBriefingOpen((open) => !open)}
            memoryPendingCount={memoryPendingCount}
            onOpenMemoryGovernance={() => setMemorySheetOpen(true)}
            onOpenMainChat={(draftText) => openMainChat({ draftText })}
            onSelectRow={(row) =>
              setDetailKey({
                rowId: row.rowId,
                eventId: row.plannedBlocks[0]?.eventId ?? null
              })
            }
            onToggleSubtaskCompletion={handleToggleSubtaskCompletion}
            pendingCompletionKey={pendingCompletionKey}
            onSelectSubtask={(subtask) => {
              const matched = findDashboardJumpRow(rows, subtask)
              if (matched) {
                setDetailKey({
                  rowId: matched.rowId,
                  eventId: matched.plannedBlocks[0]?.eventId ?? null
                })
                return
              }
              const targetMs = subtask.plannedStartAt ?? subtask.plannedEndAt ?? subtask.startedAt
              if (targetMs != null && Number.isFinite(targetMs)) {
                openCalendar(targetMs)
                return
              }
              showToast(t('当前时段未找到对应任务，请刷新会话'), 'info')
            }}
            isReadOnly={isReadOnly}
          />
        )}

        {activeTab === 'profile' && (
          <MobileProfileView
            key={snapshot.activeHost?.id}
            toolbar={toolbar}
            controller={controller}
            snapshot={snapshot}
            notificationSettings={notifSettings}
            onOpenPairFlow={(prefill) => {
              setPairPrefill(prefill)
              setShowPairFlow(true)
            }}
            onToast={showToast}
          />
        )}
          </>
        )}
      </main>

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

            {/* Center Prominent Main Chat (Chief of Staff) C-Position CTA */}
            <div className="flex justify-center">
              <button
                type="button"
                data-mobile-main-chat-cta=""
                aria-label={t('进入主会话')}
                onClick={() => openMainChat()}
                className="relative size-11 rounded-xl text-white flex items-center justify-center cursor-pointer touch-manipulation"
                style={{ backgroundColor: 'var(--m-solid)' }}
              >
                <svg
                  width="24"
                  height="24"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M8 3v3M16 3v3" />
                  <rect x="3.5" y="5.5" width="17" height="15" rx="4.5" />
                  <path d="M3.5 10.5h17" />
                  <circle cx="9.2" cy="15.2" r="1.25" fill="currentColor" stroke="none" />
                  <circle cx="14.8" cy="15.2" r="1.25" fill="currentColor" stroke="none" />
                </svg>
                {overview.attentionCount > 0 && (
                  <span
                    aria-hidden="true"
                    className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-[var(--m-surface)]"
                    style={{ backgroundColor: 'var(--m-danger)' }}
                  />
                )}
              </button>
            </div>

            <NavButton
              id="dashboard"
              label={t('效能')}
              icon={BarChart3}
              active={activeTab === 'dashboard'}
              onClick={() => {
                setDashboardBriefingOpen(false)
                setActiveTab('dashboard')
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
        key={snapshot.activeHost?.id}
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
        onToggleCompletion={handleToggleRowCompletion}
        onToggleEventCompletion={handleToggleEventCompletion}
        pendingCompletionKey={pendingCompletionKey}
        onRescheduleEvent={handleRescheduleEvent}
        onDeleteAutomation={handleDeleteAutomation}
        onSendFollowup={handleSendFollowup}
      />

      {scheduling && !isReadOnly && (
        <MobileScheduleSheet
          row={scheduling}
          day={activeTab === 'tasks' ? anchor : today}
          nowMs={nowMs}
          onClose={() => setScheduling(null)}
          onSave={scheduleTask}
        />
      )}

      {pairing}

      {/* Mobile Memory Provenance & Conflict Governance Sheet */}
      <MobileBottomSheet
        isOpen={memorySheetOpen}
        title={t('候选与冲突')}
        onClose={() => setMemorySheetOpen(false)}
      >
        <div className="space-y-2.5 pb-2 text-xs">
          {memoryMeta.length === 0 ? (
            <p className="py-6 text-center" style={{ color: 'var(--m-text-secondary)' }}>
              {t('暂无待审候选或冲突记忆，模型推测不会自动写入长期记忆。')}
            </p>
          ) : (
            memoryMeta.map((entry) => {
              const busy = memoryBusyId === entry.id
              const bucketLabel = entry.targetBucket === 'user' ? 'USER.md' : 'MEMORY.md'
              return (
                <div
                  key={entry.id}
                  className="rounded-2xl p-3 space-y-1.5"
                  style={{
                    backgroundColor: 'var(--m-surface-elevated)',
                    border: '1px solid var(--m-border)'
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="px-2 py-0.5 rounded-full text-[11px] font-medium"
                      style={{
                        backgroundColor:
                          entry.status === 'conflict'
                            ? 'var(--m-danger-container, #FEE4E2)'
                            : entry.status === 'pending_review'
                              ? 'var(--m-warn-container)'
                              : 'var(--m-ok-container, #ECFDF3)',
                        color:
                          entry.status === 'conflict'
                            ? 'var(--m-danger, #B42318)'
                            : entry.status === 'pending_review'
                              ? 'var(--m-warn)'
                              : 'var(--m-ok, #087354)'
                      }}
                    >
                      {entry.status === 'conflict'
                        ? t('存在冲突')
                        : entry.status === 'pending_review'
                          ? t('待审候选')
                          : t('已生效')}
                    </span>
                    <span className="font-mono text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
                      {bucketLabel}
                    </span>
                  </div>
                  <p className="leading-relaxed whitespace-pre-wrap break-words" style={{ color: 'var(--m-text-primary)' }}>
                    {entry.content || entry.title}
                  </p>
                  {entry.userQuote && (
                    <p className="text-[11px] pl-2 border-l-2 border-[var(--m-primary)]" style={{ color: 'var(--m-text-secondary)' }}>
                      {t('来源原话：{0}', entry.userQuote)}
                    </p>
                  )}
                  {!isReadOnly && entry.status === 'pending_review' && (
                    <div className="pt-1">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleApproveMobileMemory(entry.id)}
                        className="px-3 py-1.5 rounded-xl font-medium text-white cursor-pointer disabled:opacity-50"
                        style={{ backgroundColor: 'var(--m-solid)' }}
                      >
                        {t('批准入库')}
                      </button>
                    </div>
                  )}
                  {!isReadOnly && entry.status === 'conflict' && (
                    <div className="flex gap-2 pt-1">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleResolveMobileMemoryConflict(entry.id, 'keep_new')}
                        className="px-3 py-1.5 rounded-xl font-medium text-white cursor-pointer disabled:opacity-50"
                        style={{ backgroundColor: 'var(--m-solid)' }}
                      >
                        {t('采纳新项')}
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleResolveMobileMemoryConflict(entry.id, 'keep_old')}
                        className="px-3 py-1.5 rounded-xl font-medium cursor-pointer disabled:opacity-50"
                        style={{ backgroundColor: 'var(--m-surface-variant)', color: 'var(--m-text-primary)' }}
                      >
                        {t('保留旧项')}
                      </button>
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </MobileBottomSheet>

      {/* Sensitive Action Explicit Confirmation Sheet */}
      <MobileBottomSheet
        isOpen={pendingConfirm !== null}
        title={t('敏感操作确认')}
        onClose={() => resolveConfirmation(false)}
        footer={
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => resolveConfirmation(false)}
              className="min-h-[46px] rounded-2xl text-mobile-body font-medium cursor-pointer touch-manipulation"
              style={{ backgroundColor: 'var(--m-surface-variant)' }}
            >
              {t('取消')}
            </button>
            <button
              type="button"
              onClick={() => resolveConfirmation(true)}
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
            <p className="text-mobile-body font-medium leading-relaxed whitespace-pre-line">
              {pendingConfirm?.message}
            </p>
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
          className={`fixed left-4 right-4 z-[100] mobile-toast bg-[#1F2329] text-white px-4 py-3 rounded-xl shadow-sm flex items-center gap-2.5 text-sm ${
            inConversation ? 'top-[calc(var(--m-safe-top,0px)+64px)]' : 'bottom-20'
          }`}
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
      className="min-h-12 py-1 flex flex-col items-center justify-center gap-0.5 text-[12px] cursor-pointer touch-manipulation transition-colors"
      style={{
        color: active ? 'var(--m-primary)' : 'var(--m-text-muted)',
        fontWeight: active ? 500 : 400
      }}
    >
      <Icon size={20} />
      <span className="leading-tight truncate max-w-full">{label}</span>
    </button>
  )
}
