import { getLanguagePreference, getLocale, subscribeLanguage, t } from '../../../shared/i18n'
import { AGENT_DEFAULT_MODEL_ID, parseAgentProviderId, supportsCli, toAgentProviderId, type CliAgentTool } from '../../../shared/agents'
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Loader2 } from 'lucide-react'
import { parseChatControl, type CHAT_SKILLS } from '../../../shared/chat-commands'
import { BriefingCard } from './BriefingCard'
import { ChatHistory, useDraftRecovery } from './ChatHistory'
import { useSettingsStore } from '../stores/settings-store'
import { isChatStateBusy, useChatState } from '../stores/chat-state'
import { useChatGuide, type ChatGuide } from './WorkspaceTips'
import {
  STREAMDOWN_LINK_SAFETY,
  STREAMDOWN_REHYPE_PLUGINS,
  STREAMDOWN_REMEND_OPTIONS
} from './MarkdownRenderer'
import type {
  AgentEffortLevel,
  AgentLaunchOption,
  AppSection,
  AttachedCalendarEventRef,
  GanttRow,
  LlmProviderConfig,
  TaskChatImageAttachment,
  TaskChatMemoryStatus,
  TaskChatMessage,
  TaskChatProgressEvent,
  TriageQueueItem
} from '../../../shared/types'
import { findOldestPersistedMessageId, mergeRefreshedChatHistory } from '../utils/chat-history'
import { formatIpcError } from '../utils/ipc-error'
import { createStreamDeltaBuffer, type StreamDeltaBuffer } from '../utils/stream-delta-buffer'
import {
  clearThreadQueue,
  dequeueNextTurn,
  enqueueTurn,
  getThreadQueue,
  MAIN_QUEUE_KEY,
  MAX_QUEUED_TURNS_PER_THREAD,
  moveQueuedTurnUp,
  prependRecoveredTurn,
  removeQueuedTurn,
  setThreadQueuePaused,
  takeQueuedTurnById,
  type ChatQueuesMap,
  type QueuedChatTurn
} from '../utils/chat-queue'
import { resolveOptionEffortLevels } from './AgentLauncherPicker'
import {
  TaskChatComposer,
  type TaskChatComposerHandle
} from './TaskChatComposer'
import {
  TaskChatEmptyState,
  TaskChatHistoryControls,
  TaskChatLiveStatus
} from './TaskChatHeader'
import { TaskChatMemoryModal } from './TaskChatMemoryModal'
import {
  ChatImageLightbox,
  TaskChatMessageItem,
  TaskChatQueueStrip
} from './TaskChatMessageList'
import { TriageInboxPanel } from './TriageInboxPanel'
import type { TriageDockBinding } from './TriageDockHeader'
import { isRemoteRendererMode, useTaskChatImages } from './useTaskChatImages'

export { TaskChatMessageItem, TaskChatQueueStrip }

export interface TaskChatPanelProps {
  threadId?: string
  threadTitle?: string
  hasPendingDecision?: boolean
  decisionRef?: Pick<TriageQueueItem,'itemId'|'lastMessageTs'|'eventId'>
  activeSection?: AppSection
  rows: GanttRow[]
  windowStart: number
  windowEnd: number
  visible: boolean
  tabHidden?: boolean
  triageItems?: TriageQueueItem[]
  triageDock?: TriageDockBinding
  attachedRows?: GanttRow[]
  attachedEvents?: AttachedCalendarEventRef[]
  draftInjection?: { text: string; nonce: number; ephemeral?: boolean } | null
  onDraftInjectionConsumed?: () => void
  maxAttachments?: number
  onToggleAttachRow?: (row: GanttRow) => void
  onRemoveAttachedRow?: (rowId: string) => void
  onRemoveAttachedEvent?: (eventId: string) => void
  onClearChatAttachments?: () => void
  onRestoreChatAttachments?: (rows: GanttRow[], events: AttachedCalendarEventRef[]) => void
  focusedAttachmentRowId?: string | null
  focusedAttachmentEventId?: string | null
  onFocusAttachedRow?: (row: GanttRow) => void
  onFocusAttachedEvent?: (ev: AttachedCalendarEventRef) => void
  onRefreshTriage?: () => void
  onOpenNativeByRowId?: (rowId: string, options?: { preserveClipboard?: boolean }) => void
  onBoardChanged?: () => void
  onToast?: (message: string, type?: 'info' | 'success' | 'error') => void
  onSelectRowById: (rowId: string) => void
  onOpenCalendarDate?: (startAt: number, eventId: string) => void
  chatGuide?: ChatGuide | null
  onCalendarMutated?: () => void
  onOpenSettings: () => void
}

const DEFAULT_MAX_ATTACHED_ITEMS = 6
const NO_ROWS = new Map<string, GanttRow>()
const NO_TITLES = new Set<string>()
const INITIAL_HISTORY_LIMIT = 120
const HISTORY_PAGE_SIZE = 60
const INITIAL_RENDERED_MESSAGES = 30
const LOAD_MORE_STEP = 30
export { STREAMDOWN_LINK_SAFETY, STREAMDOWN_REHYPE_PLUGINS, STREAMDOWN_REMEND_OPTIONS }

function isIgnoredOrchestratorReceipt(msg: TaskChatMessage): boolean {
  return Boolean(
    msg.triggerSource && /^\[Orchestrator\s*·\s*(?:ignore|stop)\]/i.test(msg.content.trim())
  )
}

export const TaskChatPanel = memo(function TaskChatPanel({
  threadId, threadTitle, hasPendingDecision, decisionRef,
  activeSection = 'tasks',
  rows,
  windowStart,
  windowEnd,
  visible,
  tabHidden,
  triageItems = [],
  triageDock,
  attachedRows = [],
  attachedEvents = [],
  draftInjection = null,
  onDraftInjectionConsumed,
  maxAttachments = DEFAULT_MAX_ATTACHED_ITEMS,
  onToggleAttachRow,
  onRemoveAttachedRow,
  onRemoveAttachedEvent,
  onClearChatAttachments,
  onRestoreChatAttachments,
  focusedAttachmentRowId,
  focusedAttachmentEventId,
  onFocusAttachedRow,
  onFocusAttachedEvent,
  onRefreshTriage,
  onOpenNativeByRowId,
  onBoardChanged,
  onToast,
  onSelectRowById,
  onOpenCalendarDate,
  onCalendarMutated,
  chatGuide,
  onOpenSettings
}: TaskChatPanelProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const [messages, setMessages] = useState<TaskChatMessage[]>([])
  const messagesRef = useRef<TaskChatMessage[]>([])
  messagesRef.current = messages
  const [hasOlderInDb, setHasOlderInDb] = useState(false)
  const [loadingHistory, setLoadingHistory] = useState(
    () => typeof window !== 'undefined' && typeof window.api?.getTaskChatHistory === 'function'
  )
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [showIgnoredReceipts, setShowIgnoredReceipts] = useState(false)
  const composerRef = useRef<TaskChatComposerHandle | null>(null)
  const [streamingText, setStreamingText] = useState('')
  const streamBufferRef = useRef<StreamDeltaBuffer | null>(null)
  const [renderLimit, setRenderLimit] = useState(INITIAL_RENDERED_MESSAGES)
  const historyRequest = useRef(0)
  const [llmProviders, setLlmProviders] = useState<LlmProviderConfig[]>([])
  const [agentOptions, setAgentOptions] = useState<AgentLaunchOption[]>([])
  const [selectedProviderId, setSelectedProviderId] = useState<string>('')
  const [apiModel, setApiModel] = useState<string>('')
  const [apiEffort, setApiEffort] = useState<AgentEffortLevel>('default')
  const [apiConfigLoaded, setApiConfigLoaded] = useState(false)
  const [sending, setSending] = useState(false)
  const serverChatState = useChatState(threadId)
  const remoteBusy = !sending && isChatStateBusy(serverChatState)
  const effectiveBusy = sending || remoteBusy
  const { tip, beginTurn } = useChatGuide({
    tour: chatGuide, visible, provider: selectedProviderId, composer: composerRef, sending: effectiveBusy,
    onOpenModel: onOpenSettings
  })
  const [liveSkill, setLiveSkill] = useState<keyof typeof CHAT_SKILLS | null>(null)
  const [liveStage, setLiveStage] = useState<'compacting' | 'reading' | null>(null)
  const [liveSteps, setLiveSteps] = useState<
    Array<{ callId?: string; label: string; status: 'running' | 'ok' | 'err' }>
  >([])
  const [undoingId, setUndoingId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const handleComposerError = useCallback((message: string | null) => {
    // Mobile readers may be several screens above the last chat message.
    if (message && onToast && isRemoteRendererMode()) onToast(message, 'error')
    else setError(message)
  }, [onToast])

  // Long-chat memory & context status state (OpenClaw + Hermes)
  const [memoryStatus, setMemoryStatus] = useState<TaskChatMemoryStatus | null>(null)
  const [memoryModalOpen, setMemoryModalOpen] = useState(false)

  const [queues, setQueues] = useState<ChatQueuesMap>({})
  const queuesRef = useRef<ChatQueuesMap>({})
  queuesRef.current = queues
  const manualStopRequestedRef = useRef(false)
  const activeSendKeyRef = useRef<string | null>(null)
  const sendingRef = useRef(false)
  sendingRef.current = effectiveBusy
  const wasRemoteBusyRef = useRef(false)
  const dispatchQueuedTurnRef = useRef<(turn: QueuedChatTurn) => void>(() => {})
  const executeSendTurnRef = useRef<(options: {
    overrideText?: string
    fromComposer?: boolean
    snapshot?: {
      text: string
      attachedRows: GanttRow[]
      attachedEvents: AttachedCalendarEventRef[]
      attachedImages: TaskChatImageAttachment[]
    }
  }) => Promise<void>>(async () => {})
  const handleEnqueueCurrentDraftRef = useRef<() => void>(() => {})
  const attachedRowsRef = useRef(attachedRows)
  attachedRowsRef.current = attachedRows
  const attachedEventsRef = useRef(attachedEvents)
  attachedEventsRef.current = attachedEvents
  const selectedProviderIdRef = useRef(selectedProviderId)
  selectedProviderIdRef.current = selectedProviderId
  const apiModelRef = useRef(apiModel)
  apiModelRef.current = apiModel
  const apiEffortRef = useRef(apiEffort)
  apiEffortRef.current = apiEffort
  const agentOptionsRef = useRef(agentOptions)
  agentOptionsRef.current = agentOptions
  const windowStartRef = useRef(windowStart)
  windowStartRef.current = windowStart
  const windowEndRef = useRef(windowEnd)
  windowEndRef.current = windowEnd
  const activeSectionRef = useRef(activeSection)
  activeSectionRef.current = activeSection
  const lastConsumedDraftNonceRef = useRef<number | null>(null)

  const currentQueueKey = MAIN_QUEUE_KEY
  const currentQueue = getThreadQueue(queues, currentQueueKey)

  const commitQueues = useCallback((nextMap: ChatQueuesMap) => {
    queuesRef.current = nextMap
    setQueues(nextMap)
  }, [])

  const {
    stagedImages,
    stagedImagesByThreadRef,
    inFlightStorageNamesRef,
    lightboxImage,
    setLightboxImage,
    handleCloseLightbox,
    setStagedImagesForThread,
    cleanupUnreferencedDraftImages,
    notifyImageError,
    handlePickImages,
    ingestImageFiles,
    handleRemoveStagedImage,
    handleReadClipboardImages
  } = useTaskChatImages({
    currentQueueKey,
    queuesRef,
    onToast,
    onError: setError
  })

  const editDraft = useCallback((text: string) => {
    composerRef.current?.editDraft(text)
  }, [])

  const getMainDraftText = useCallback(
    () => composerRef.current?.getDraftText() ?? '',
    []
  )

  const { unsentMessages } = useDraftRecovery(getMainDraftText, editDraft)

  const handleDeepDiveInMainChat = useCallback((prefillText: string) => {
    composerRef.current?.appendDraft(prefillText)
    composerRef.current?.focusEnd()
  }, [])

  const handleDiscussTriageItem = useCallback(
    (item: TriageQueueItem) => {
      const matchedRow =
        rows.find((r) => r.rowId === item.rowId) ??
        (item.eventId ? rows.find((r) => r.plannedBlocks.some((b) => b.eventId === item.eventId)) : undefined)
      if (matchedRow && onToggleAttachRow) {
        const alreadyAttached = attachedRows.some((r) => r.rowId === matchedRow.rowId)
        if (!alreadyAttached) {
          onToggleAttachRow(matchedRow)
        }
      } else {
        composerRef.current?.appendDraft(t('关于「{0}」：', item.taskTitle))
      }
      composerRef.current?.focusEnd()
    },
    [attachedRows, onToggleAttachRow, rows]
  )

  useEffect(() => {
    if (!draftInjection || !visible) return
    if (lastConsumedDraftNonceRef.current === draftInjection.nonce) return
    lastConsumedDraftNonceRef.current = draftInjection.nonce
    onDraftInjectionConsumed?.()
    composerRef.current?.appendDraft(draftInjection.text)
    onToast?.(t('已将内容添加到草稿末尾，尚未发送'), 'success')
    composerRef.current?.focusEnd()
  }, [
    draftInjection,
    visible,
    onDraftInjectionConsumed,
    onToast
  ])

  const locale = getLocale()

  const rowById = useMemo(() => new Map(rows.map((r) => [r.rowId, r])), [rows])
  const repeatedTitles = useMemo(() => {
    const seen = new Set<string>()
    const repeated = new Set<string>()
    for (const row of rows) {
      const title = row.taskTitle.trim().toLowerCase()
      if (seen.has(title)) repeated.add(title)
      seen.add(title)
    }
    return repeated
  }, [rows])

  const applySettingsSnapshot = useCallback(
    (
      settings: Awaited<ReturnType<typeof window.api.getSettings>>,
      agents?: AgentLaunchOption[]
    ) => {
      const providers = settings.llmProviders ?? []
      setLlmProviders(providers)
      if (agents) setAgentOptions(agents)

      const savedEffort: AgentEffortLevel = settings.activeLlmEffort ?? 'default'
      const resolveEffortForAgent = (agent: AgentLaunchOption | undefined, model: string): AgentEffortLevel => {
        const supported = resolveOptionEffortLevels(agent, model)
        return supported.includes(savedEffort) ? savedEffort : 'default'
      }

      const savedAgentTool = parseAgentProviderId(settings.activeLlmProviderId)
      if (savedAgentTool) {
        const enabled = settings.enabledAgents?.[savedAgentTool] !== false
        const detected = !agents || agents.some((a) => a.tool === savedAgentTool && a.enabled && a.detected)
        if (enabled && detected) {
          const matchedAgent = agents?.find((a) => a.tool === savedAgentTool)
          const resolvedModel =
            settings.activeLlmModel ||
            matchedAgent?.defaultModel ||
            matchedAgent?.models[0] ||
            AGENT_DEFAULT_MODEL_ID
          setSelectedProviderId(settings.activeLlmProviderId!)
          setApiModel(resolvedModel)
          setApiEffort(agents ? resolveEffortForAgent(matchedAgent, resolvedModel) : savedEffort)
          return
        }
      }

      const active = providers.find(p => p.id === settings.activeLlmProviderId && p.enabled && p.hasApiKey)
      if (active) {
        setSelectedProviderId(active.id)
        setApiModel(settings.activeLlmModel ?? active.models[0] ?? settings.model ?? '')
        setApiEffort('default')
        return
      }

      const firstAgent = agents?.find(
        (a): a is AgentLaunchOption & { tool: CliAgentTool } =>
          a.enabled && a.detected && supportsCli(a.tool)
      )
      if (firstAgent) {
        const resolvedModel = firstAgent.defaultModel || firstAgent.models[0] || AGENT_DEFAULT_MODEL_ID
        setSelectedProviderId(toAgentProviderId(firstAgent.tool))
        setApiModel(resolvedModel)
        setApiEffort(resolveEffortForAgent(firstAgent, resolvedModel))
        return
      }

      setSelectedProviderId('')
      setApiModel(settings.activeLlmModel ?? settings.model ?? '')
      setApiEffort('default')
    },
    []
  )

  const refreshApiConfig = useCallback(() => {
    void Promise.all([
      window.api.getSettings(),
      window.api.getAgentLaunchOptions?.().catch(() => [] as AgentLaunchOption[]) ?? Promise.resolve([] as AgentLaunchOption[])
    ])
      .then(([settings, agents]) => {
        applySettingsSnapshot(settings, agents)
      })
      .catch(() => {
        // Ignore settings read failures
      })
      .finally(() => {
        setApiConfigLoaded(true)
      })
  }, [applySettingsSnapshot])

  const refreshMemoryStatus = useCallback(() => {
    void window.api
      .getTaskChatMemoryStatus(threadId)
      .then((status) => {
        setMemoryStatus(status)
      })
      .catch(() => {
        // Ignore memory status load failures
      })
  }, [])

  const openMemoryModal = useCallback(() => {
    setMemoryModalOpen(true)
  }, [])

  const closeMemoryModal = useCallback(() => {
    setMemoryModalOpen(false)
  }, [])

  const refreshHistory = useCallback(() => {
    if (typeof window === 'undefined' || typeof window.api?.getTaskChatHistory !== 'function') {
      setLoadingHistory(false)
      return
    }
    const request = ++historyRequest.current
    if (messagesRef.current.length === 0) setLoadingHistory(true)
    void window.api.getTaskChatHistory({ ...(threadId && {threadId}), limit: INITIAL_HISTORY_LIMIT }).then(history => {
      if (request !== historyRequest.current) return
      setError(prev => prev === t('暂时无法读取历史消息') ? null : prev)
      const { preservedOlder } = mergeRefreshedChatHistory(messagesRef.current, history)
      setMessages(previous => mergeRefreshedChatHistory(previous, history).messages)
      setHasOlderInDb(prev => (preservedOlder ? prev : history.length >= INITIAL_HISTORY_LIMIT))
    }).catch(() => {
      if (request === historyRequest.current) setError(t('暂时无法读取历史消息'))
    }).finally(() => {
      if (request === historyRequest.current) setLoadingHistory(false)
    })
  }, [threadId])

  const handleLoadOlderMessages = useCallback(async () => {
    const poolLength = showIgnoredReceipts
      ? messages.length
      : messages.filter((m) => !isIgnoredOrchestratorReceipt(m)).length
    const currentlyHidden = Math.max(0, poolLength - renderLimit)
    if (currentlyHidden > 0) {
      setRenderLimit((prev) => prev + LOAD_MORE_STEP)
      return
    }
    if (!hasOlderInDb || loadingOlder || messages.length === 0) return
    const oldestId = findOldestPersistedMessageId(messages)
    if (!oldestId) return
    const request = historyRequest.current
    setLoadingOlder(true)
    try {
      const older = await window.api.getTaskChatHistory({
        ...(threadId && {threadId}), limit: HISTORY_PAGE_SIZE,
        beforeMessageId: oldestId
      })
      if (request !== historyRequest.current) return
      setError(prev => prev === t('暂时无法读取更早的历史消息') ? null : prev)
      setHasOlderInDb(older.length >= HISTORY_PAGE_SIZE)
      if (older.length > 0) {
        setRenderLimit((prev) => prev + Math.min(LOAD_MORE_STEP, older.length))
        setMessages((prev) => {
          const existingIds = new Set(prev.map((m) => m.id))
          const uniqueOlder = older.filter((m) => !existingIds.has(m.id))
          return uniqueOlder.length > 0 ? [...uniqueOlder, ...prev] : prev
        })
      }
    } catch {
      if (request === historyRequest.current) {
        setError(t('暂时无法读取更早的历史消息'))
      }
    } finally {
      setLoadingOlder(false)
    }
  }, [hasOlderInDb, loadingOlder, messages, renderLimit, showIgnoredReceipts, threadId])

  const settingsRevision = useSettingsStore((s) => s.settingsRevision)

  useEffect(() => {
    refreshHistory()
    return () => {
      historyRequest.current++
    }
  }, [refreshHistory])

  useEffect(() => {
    const onRefresh = () => {
      refreshApiConfig()
      refreshMemoryStatus()
    }
    onRefresh()
    window.addEventListener('focus', onRefresh)
    return () => {
      window.removeEventListener('focus', onRefresh)
    }
  }, [refreshApiConfig, refreshMemoryStatus, settingsRevision])

  const handleSelectModel = useCallback((providerId: string, model: string) => {
    const tool = parseAgentProviderId(providerId)
    const matchedAgent = tool ? agentOptionsRef.current.find((a) => a.tool === tool) : undefined
    const allowedEfforts = resolveOptionEffortLevels(matchedAgent, model)
    const nextEffort: AgentEffortLevel = allowedEfforts.includes(apiEffortRef.current)
      ? apiEffortRef.current
      : 'default'

    const effortChanged = nextEffort !== apiEffortRef.current
    setSelectedProviderId(providerId)
    setApiModel(model)
    if (effortChanged) setApiEffort(nextEffort)
    composerRef.current?.focusEnd()
    void useSettingsStore
      .getState()
      .saveSettings({
        activeLlmProviderId: providerId,
        activeLlmModel: model,
        ...(effortChanged ? { activeLlmEffort: nextEffort } : {})
      })
      .then(() => {
        refreshMemoryStatus()
      })
      .catch(err => {
        setError(err instanceof Error ? err.message : t('保存模型选择失败'))
        refreshApiConfig()
      })
  }, [refreshApiConfig, refreshMemoryStatus])

  const handleSelectEffort = useCallback((effort: AgentEffortLevel) => {
    setApiEffort(effort)
    composerRef.current?.focusEnd()
    void useSettingsStore
      .getState()
      .saveSettings({ activeLlmEffort: effort })
      .catch(err => {
        setError(err instanceof Error ? err.message : t('保存思考强度失败'))
        refreshApiConfig()
      })
  }, [refreshApiConfig])

  // Subscribe to live tool-calling progress from Main process
  useEffect(() => {
    const streamBuffer = createStreamDeltaBuffer({
      onFlush: (delta) => {
        setLiveStage(null)
        setStreamingText((prev) => prev + delta)
      },
      onReset: () => {
        setStreamingText('')
      }
    })
    streamBufferRef.current = streamBuffer
    const unsub = window.api.onTaskChatProgress?.((ev: TaskChatProgressEvent) => {
      if ((ev.threadId ?? undefined) !== threadId) return
      if (ev.kind === 'skill_selected') {
        setLiveSkill(ev.skill && ev.skill !== 'general' ? ev.skill : null)
      } else if (ev.kind === 'compacting') {
        setLiveStage(ev.kind)
      } else if (ev.kind === 'stream_delta' && ev.delta) {
        streamBuffer.push(ev.delta)
      } else if (ev.kind === 'stream_reset') {
        streamBuffer.reset()
      } else if (ev.kind === 'tool_start' && ev.label) {
        setLiveStage(null)
        setLiveSteps((prev) => [...prev, { callId: ev.callId, label: ev.label!, status: 'running' }])
      } else if (ev.kind === 'tool_done') {
        setLiveSteps((prev) => {
          const next = [...prev]
          for (let i = next.length - 1; i >= 0; i -= 1) {
            if (next[i].status === 'running' && (!ev.callId || next[i].callId === ev.callId)) {
              next[i] = { ...next[i], status: ev.ok ? 'ok' : 'err' }
              break
            }
          }
          return next
        })
      } else if (ev.kind === 'done') {
        setLiveSteps([])
        setLiveSkill(null)
        setLiveStage(null)
        streamBuffer.reset()
      }
    })
    const unsubUpdated = window.api.onTaskChatUpdated?.(changedThread => {
      if ((changedThread ?? undefined) === threadId) refreshHistory()
    })
    return () => {
      streamBuffer.dispose()
      if (streamBufferRef.current === streamBuffer) {
        streamBufferRef.current = null
      }
      unsub?.()
      unsubUpdated?.()
    }
  }, [refreshHistory, threadId])

  useEffect(() => {
    if (remoteBusy) {
      wasRemoteBusyRef.current = true
      setError((prev) => (prev === t('上一条消息正在处理，请稍候') ? null : prev))
      return
    }
    if (!wasRemoteBusyRef.current) return
    wasRemoteBusyRef.current = false
    if (sending) return
    setLiveSteps([])
    setLiveSkill(null)
    setLiveStage(null)
    streamBufferRef.current?.reset()
    setStreamingText('')
    refreshHistory()
    refreshMemoryStatus()

    const wasManualStop = manualStopRequestedRef.current
    manualStopRequestedRef.current = false
    const latestQueue = getThreadQueue(queuesRef.current, MAIN_QUEUE_KEY)
    if (wasManualStop) {
      if (latestQueue.items.length > 0) {
        commitQueues(setThreadQueuePaused(queuesRef.current, MAIN_QUEUE_KEY, true))
      }
      return
    }
    if (!latestQueue.paused && latestQueue.items.length > 0) {
      if (!selectedProviderIdRef.current) {
        commitQueues(setThreadQueuePaused(queuesRef.current, MAIN_QUEUE_KEY, true))
        onOpenSettings()
      } else {
        const { map: nextMap, next } = dequeueNextTurn(queuesRef.current, MAIN_QUEUE_KEY)
        if (next) {
          commitQueues(nextMap)
          dispatchQueuedTurnRef.current(next)
        }
      }
    }
  }, [remoteBusy, sending, refreshHistory, refreshMemoryStatus, commitQueues, onOpenSettings])

  const executeSendTurn = async (options: {
    overrideText?: string
    fromComposer?: boolean
    snapshot?: {
      text: string
      attachedRows: GanttRow[]
      attachedEvents: AttachedCalendarEventRef[]
      attachedImages: TaskChatImageAttachment[]
    }
  }) => {
    const fromComposer = options.fromComposer ?? (options.snapshot === undefined && options.overrideText === undefined)
    if (fromComposer) {
      // Prevent any late final dictation event from re-populating the composer after send.
      composerRef.current?.stopVoiceDictation(true)
    }
    if (sendingRef.current) return
    const rawText = options.snapshot ? options.snapshot.text : (options.overrideText ?? (composerRef.current?.getDraftText() ?? ''))
    const text = rawText.trim()
    const control = parseChatControl(text)
    const isImmediateControl = control === 'new' || control === 'compact' || control === 'context'
    const threadKey = MAIN_QUEUE_KEY
    const turnRows = options.snapshot
      ? [...options.snapshot.attachedRows]
      : (isImmediateControl ? [] : [...attachedRowsRef.current])
    const turnEvents = options.snapshot
      ? [...options.snapshot.attachedEvents]
      : (isImmediateControl ? [] : [...attachedEventsRef.current])
    const turnImages = options.snapshot
      ? [...options.snapshot.attachedImages]
      : (fromComposer && !isImmediateControl ? [...(stagedImagesByThreadRef.current[threadKey] ?? [])] : [])
    if (!text && turnImages.length === 0) return

    const providerId = selectedProviderIdRef.current
    const model = apiModelRef.current
    const effort = apiEffortRef.current
    if (!providerId && control !== 'new' && control !== 'context') {
      onOpenSettings()
      return
    }

    sendingRef.current = true
    activeSendKeyRef.current = threadKey
    manualStopRequestedRef.current = false
    for (const img of turnImages) {
      inFlightStorageNamesRef.current.add(img.storageName)
    }
    setSending(true)
    setLiveSteps([])
    setLiveSkill(null)
    streamBufferRef.current?.reset()
    setStreamingText('')
    setLiveStage(control === 'context' || control === 'new' ? 'reading' : null)
    setError(null)
    if (fromComposer) {
      composerRef.current?.clearCurrentDraft()
      if (!isImmediateControl) {
        if (turnImages.length > 0) setStagedImagesForThread(threadKey, [])
        if (turnRows.length > 0 || turnEvents.length > 0) {
          attachedRowsRef.current = []
          attachedEventsRef.current = []
          onClearChatAttachments?.()
        }
      }
    }

    const currentAttachedIds = turnRows.map((row) => row.rowId)
    const currentAttachedRowRefs = turnRows.length > 0
      ? turnRows.map((row) => ({
          rowId: row.rowId,
          projectName: row.projectName,
          taskTitle: row.taskTitle,
          status: row.status,
          tool: row.tool,
          sessionId: row.sessionId,
          eventIds: row.plannedBlocks.map((b) => b.eventId)
        }))
      : undefined
    const currentAttachedEvents = turnEvents.length > 0 ? turnEvents : undefined
    const currentAttachedImages = turnImages.length > 0 ? turnImages : undefined
    const ipcAttachedImages = currentAttachedImages?.map(({ previewDataUrl: _previewDataUrl, ...rest }) => rest)
    const optimisticId = `temp-${Date.now()}`
    const optimisticUser: TaskChatMessage = {
      id: optimisticId,
      role: 'user',
      content: text,
      model,
      attachedRowIds: currentAttachedIds.length > 0 ? currentAttachedIds : undefined,
      attachedEvents: currentAttachedEvents,
      attachedImages: currentAttachedImages,
      createdAt: Date.now()
    }
    setMessages((prev) => [...prev, optimisticUser])

    let shouldAutoDispatchNext = false
    const guideTurn = fromComposer ? beginTurn(text) : null
    try {
      const res = await window.api.sendTaskChatMessage({
        ...(threadId && {threadId}),
        ...(decisionRef && {decisionRef}),
        text,
        onboardingExample: guideTurn?.onboardingExample,
        providerId: providerId || undefined,
        model: model || undefined,
        effort: effort && effort !== 'default' ? effort : undefined,
        windowStart: windowStartRef.current,
        windowEnd: windowEndRef.current,
        attachedRowIds: currentAttachedIds.length > 0 ? currentAttachedIds : undefined,
        attachedRowRefs: currentAttachedRowRefs,
        attachedEvents: currentAttachedEvents,
        attachedImages: ipcAttachedImages,
        activeSection: activeSectionRef.current
      })
      const wasManualStop = manualStopRequestedRef.current
      historyRequest.current++
      setMessages((prev) => [
        ...prev.filter(m => m.id !== optimisticId && m.id !== res.userMessage.id && m.id !== res.assistantMessage.id),
        res.userMessage,
        res.assistantMessage
      ])
      const touchedAutomation = Boolean(
        (res.createdCalendarEventIds && res.createdCalendarEventIds.length > 0) ||
          res.assistantMessage.toolTrace?.some(
            (s) =>
              s.ok &&
              (s.name === 'submit_automation_task' ||
                s.name === 'control_automation_task' ||
                s.name === 'publish_automation_task' ||
                s.name === 'delegate_tag_goal' ||
                s.name === 'advance_pending_subsessions')
          )
      )
      if (touchedAutomation || (res.assistantMessage.actions && res.assistantMessage.actions.some((a) => a.ok))) {
        onCalendarMutated?.()
      }
      if (touchedAutomation) {
        onBoardChanged?.()
      }
      if (!wasManualStop) guideTurn?.received(res.createdCalendarEventIds ?? [])
      if (wasManualStop) {
        if (getThreadQueue(queuesRef.current, threadKey).items.length > 0) {
          commitQueues(setThreadQueuePaused(queuesRef.current, threadKey, true))
        }
      } else {
        shouldAutoDispatchNext = true
      }
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== optimisticId))
      const composerIsEmpty =
        !(composerRef.current?.getDraftText()) &&
        (stagedImagesByThreadRef.current[threadKey]?.length ?? 0) === 0 &&
        attachedRowsRef.current.length === 0 &&
        attachedEventsRef.current.length === 0
      const queueIsEmpty = getThreadQueue(queuesRef.current, threadKey).items.length === 0
      if (composerIsEmpty && queueIsEmpty) {
        if (text) editDraft(text)
        if (turnImages.length > 0) setStagedImagesForThread(threadKey, turnImages)
        if (turnRows.length > 0 || turnEvents.length > 0) {
          onRestoreChatAttachments?.(turnRows, turnEvents)
        }
      } else {
        commitQueues(
          prependRecoveredTurn(queuesRef.current, threadKey, {
            id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            text,
            attachedRows: turnRows,
            attachedEvents: turnEvents,
            attachedImages: turnImages,
            createdAt: Date.now()
          })
        )
      }
      setError(formatIpcError(err))
    } finally {
      for (const img of turnImages) {
        inFlightStorageNamesRef.current.delete(img.storageName)
      }
      sendingRef.current = false
      activeSendKeyRef.current = null
      manualStopRequestedRef.current = false
      setSending(false)
      setLiveSteps([])
      setLiveSkill(null)
      setLiveStage(null)
      streamBufferRef.current?.reset()
      setStreamingText('')
      refreshMemoryStatus()

      if (shouldAutoDispatchNext) {
        const latestQueue = getThreadQueue(queuesRef.current, threadKey)
        if (!latestQueue.paused && latestQueue.items.length > 0) {
          if (!selectedProviderIdRef.current) {
            commitQueues(setThreadQueuePaused(queuesRef.current, threadKey, true))
            onOpenSettings()
          } else {
            const { map: nextMap, next } = dequeueNextTurn(queuesRef.current, threadKey)
            if (next) {
              commitQueues(nextMap)
              dispatchQueuedTurnRef.current(next)
            }
          }
        }
      }
    }
  }

  dispatchQueuedTurnRef.current = (turn) => {
    void executeSendTurn({
      snapshot: {
        text: turn.text,
        attachedRows: turn.attachedRows,
        attachedEvents: turn.attachedEvents,
        attachedImages: turn.attachedImages
      },
      fromComposer: false
    })
  }

  executeSendTurnRef.current = executeSendTurn

  const handleSelectStarter = useCallback((text: string) => {
    void executeSendTurnRef.current({ overrideText: text, fromComposer: false })
  }, [])

  const handleSendComposer = useCallback((overrideText?: string) => {
    void executeSendTurnRef.current({ overrideText, fromComposer: true })
  }, [])

  const handleEnqueueCurrentDraft = () => {
    composerRef.current?.stopVoiceDictation(true)
    const key = MAIN_QUEUE_KEY
    const text = (composerRef.current?.getDraftText() ?? '').trim()
    const currentImages = stagedImagesByThreadRef.current[key] ?? []
    if (!text && currentImages.length === 0) return
    const control = parseChatControl(text)
    if (control === 'new' || control === 'compact' || control === 'context') {
      const msg = t('回答生成期间暂不支持排队控制命令（{0}）', text)
      notifyImageError(msg)
      return
    }
    const hadAttachments = attachedRowsRef.current.length > 0 || attachedEventsRef.current.length > 0
    const turn: QueuedChatTurn = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      text,
      attachedRows: [...attachedRowsRef.current],
      attachedEvents: [...attachedEventsRef.current],
      attachedImages: [...currentImages],
      createdAt: Date.now()
    }
    const { map: nextMap, ok } = enqueueTurn(queuesRef.current, key, turn)
    if (!ok) {
      notifyImageError(t('当前会话最多排队 {0} 条消息', MAX_QUEUED_TURNS_PER_THREAD))
      return
    }
    commitQueues(nextMap)
    attachedRowsRef.current = []
    attachedEventsRef.current = []
    composerRef.current?.clearCurrentDraft()
    if (currentImages.length > 0) setStagedImagesForThread(key, [])
    if (hadAttachments) {
      onClearChatAttachments?.()
    }
  }

  handleEnqueueCurrentDraftRef.current = handleEnqueueCurrentDraft

  const handleEnqueueComposer = useCallback(() => {
    handleEnqueueCurrentDraftRef.current()
  }, [])

  const handleResumeQueue = useCallback(() => {
    if (sendingRef.current) return
    const key = MAIN_QUEUE_KEY
    const queue = getThreadQueue(queuesRef.current, key)
    if (queue.items.length === 0) {
      commitQueues(setThreadQueuePaused(queuesRef.current, key, false))
      return
    }
    if (!selectedProviderIdRef.current) {
      onOpenSettings()
      return
    }
    const unpaused = setThreadQueuePaused(queuesRef.current, key, false)
    const { map: nextMap, next } = dequeueNextTurn(unpaused, key)
    commitQueues(nextMap)
    if (next) dispatchQueuedTurnRef.current(next)
  }, [commitQueues, onOpenSettings])

  const handleSendQueuedNow = useCallback((id: string) => {
    if (sendingRef.current) return
    if (!selectedProviderIdRef.current) {
      onOpenSettings()
      return
    }
    const key = MAIN_QUEUE_KEY
    const { map: nextMap, taken } = takeQueuedTurnById(queuesRef.current, key, id)
    if (!taken) return
    commitQueues(nextMap)
    dispatchQueuedTurnRef.current(taken)
  }, [commitQueues, onOpenSettings])

  const handleMoveQueuedUp = useCallback((id: string) => {
    commitQueues(moveQueuedTurnUp(queuesRef.current, MAIN_QUEUE_KEY, id))
  }, [commitQueues])

  const handleEditQueued = useCallback((id: string) => {
    const key = MAIN_QUEUE_KEY
    const previousStaged = stagedImagesByThreadRef.current[key] ?? []
    const composerHasUnsent = Boolean(
      (composerRef.current?.getDraftText() ?? '').trim() ||
      previousStaged.length > 0 ||
      attachedRowsRef.current.length > 0 ||
      attachedEventsRef.current.length > 0
    )
    if (composerHasUnsent && !window.confirm(t('当前输入框有未发送内容，替换为排队消息？'))) {
      return
    }
    const { map: nextMap, taken } = takeQueuedTurnById(queuesRef.current, key, id)
    if (!taken) return
    commitQueues(nextMap)
    const nextStagedMap = setStagedImagesForThread(key, taken.attachedImages)
    cleanupUnreferencedDraftImages(previousStaged, nextMap, nextStagedMap)
    onRestoreChatAttachments?.(taken.attachedRows, taken.attachedEvents)
    editDraft(taken.text)
  }, [cleanupUnreferencedDraftImages, commitQueues, editDraft, onRestoreChatAttachments, setStagedImagesForThread])

  const handleRemoveQueued = useCallback((id: string) => {
    const key = MAIN_QUEUE_KEY
    const { map: nextMap, removed } = removeQueuedTurn(queuesRef.current, key, id)
    if (!removed) return
    commitQueues(nextMap)
    cleanupUnreferencedDraftImages(removed.attachedImages, nextMap, stagedImagesByThreadRef.current)
  }, [cleanupUnreferencedDraftImages, commitQueues])

  const handleClearQueue = useCallback(() => {
    const key = MAIN_QUEUE_KEY
    const current = getThreadQueue(queuesRef.current, key)
    if (current.items.length === 0) return
    if (current.items.length > 1 && !window.confirm(t('确定清空当前 {0} 条排队消息吗？', current.items.length))) {
      return
    }
    const { map: nextMap, removed } = clearThreadQueue(queuesRef.current, key)
    commitQueues(nextMap)
    cleanupUnreferencedDraftImages(
      removed.flatMap((item) => item.attachedImages),
      nextMap,
      stagedImagesByThreadRef.current
    )
  }, [cleanupUnreferencedDraftImages, commitQueues])

  const handleCancel = useCallback(async () => {
    const targetKey = activeSendKeyRef.current ?? MAIN_QUEUE_KEY
    manualStopRequestedRef.current = true
    if (getThreadQueue(queuesRef.current, targetKey).items.length > 0) {
      commitQueues(setThreadQueuePaused(queuesRef.current, targetKey, true))
    }
    try {
      const res = await window.api.cancelTaskChatMessage(threadId)
      if (!res.ok) setError(t('当前请求无法停止，请稍候'))
    } catch (err) {
      setError(formatIpcError(err, t('停止请求失败')))
    }
  }, [commitQueues, threadId])

  const handleCancelComposer = useCallback(() => {
    void handleCancel()
  }, [handleCancel])

  const handleUndo = useCallback(async (messageId: string) => {
    setUndoingId(messageId)
    setError(null)
    try {
      const res = await window.api.undoTaskChatMessage(messageId)
      if (res.message) {
        historyRequest.current++
        setMessages((prev) => prev.map((m) => (m.id === messageId ? res.message! : m)))
      }
      if (!res.ok && res.error) {
        setError(t('撤销失败：{0}', res.error))
      }
      onCalendarMutated?.()
      onBoardChanged?.()
    } catch (err) {
      setError(formatIpcError(err))
    } finally {
      setUndoingId(null)
    }
  }, [onBoardChanged, onCalendarMutated])

  const handleCopyMessage = useCallback((id: string, content: string) => {
    void navigator.clipboard.writeText(content).then(() => {
      setCopiedId(id)
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === id ? null : curr))
      }, 1500)
    }).catch(() => setError(t('复制失败，请选中内容后手动复制')))
  }, [])

  const ignoredReceiptCount = useMemo(
    () => messages.filter(isIgnoredOrchestratorReceipt).length,
    [messages]
  )
  const activeMessagePool = useMemo(() => {
    if (showIgnoredReceipts) return messages
    return messages.filter((m) => !isIgnoredOrchestratorReceipt(m))
  }, [messages, showIgnoredReceipts])

  const hiddenMessageCount = Math.max(0, activeMessagePool.length - renderLimit)
  const renderedMessages = useMemo(
    () => (hiddenMessageCount > 0 ? activeMessagePool.slice(hiddenMessageCount) : activeMessagePool),
    [activeMessagePool, hiddenMessageCount]
  )
  const segmentBreakMessageIds = useMemo(() => {
    const breaks = new Set<string>()
    let lastMainSessionId: string | undefined
    if (hiddenMessageCount > 0) {
      for (let i = hiddenMessageCount - 1; i >= 0; i -= 1) {
        const earlier = activeMessagePool[i]
        if (!earlier.triggerSource && earlier.sessionId) {
          lastMainSessionId = earlier.sessionId
          break
        }
      }
    }
    for (const msg of renderedMessages) {
      if (msg.triggerSource || !msg.sessionId) continue
      if (lastMainSessionId && msg.sessionId !== lastMainSessionId) {
        breaks.add(msg.id)
      }
      lastMainSessionId = msg.sessionId
    }
    return breaks
  }, [activeMessagePool, hiddenMessageCount, renderedMessages])
  // Streaming text and live tool progress change independently of persisted history.
  const historyItems = useMemo(() => (
    renderedMessages.map((msg) => (
      <div key={msg.id} className="space-y-3">
        {segmentBreakMessageIds.has(msg.id) && (
          <div className="flex items-center gap-2 py-1 text-[11.5px] text-[#8F959E]">
            <div className="h-px flex-1 bg-[#EBEDF0]" />
            <span>{t('新上下文段 · 已同步最新记忆与交接摘要')}</span>
            <div className="h-px flex-1 bg-[#EBEDF0]" />
          </div>
        )}
        <TaskChatMessageItem
          msg={msg}
          isCopied={copiedId === msg.id}
          isUndoing={undoingId === msg.id}
          rowById={msg.attachedRowIds?.length || msg.handoffReceipt?.rowId ? rowById : NO_ROWS}
          repeatedTitles={msg.attachedRowIds?.length ? repeatedTitles : NO_TITLES}
          locale={locale}
          onCopy={handleCopyMessage}
          onUndo={handleUndo}
          onSelectRowById={onSelectRowById}
          onOpenImage={setLightboxImage}
        />
      </div>
    ))
  ), [renderedMessages, segmentBreakMessageIds, copiedId, undoingId, rowById, repeatedTitles,
    locale, handleCopyMessage, handleUndo, onSelectRowById])
  const activeMessagePoolRef = useRef(activeMessagePool)
  activeMessagePoolRef.current = activeMessagePool
  const getPreviousUserMessage = useCallback(() => {
    const pool = activeMessagePoolRef.current
    for (let i = pool.length - 1; i >= 0; i -= 1) {
      const m = pool[i]
      if (m.role === 'user' && !m.triggerSource) return m.content
    }
    return null
  }, [])
  const handleLoadOlderClick = useCallback(() => {
    void handleLoadOlderMessages()
  }, [handleLoadOlderMessages])
  const handleToggleIgnoredReceipts = useCallback(() => {
    setShowIgnoredReceipts((prev) => !prev)
  }, [])
  const isSectionHidden = tabHidden ?? !visible

  return (
    <section className={!isSectionHidden ? 'flex-1 min-h-0 w-full bg-white flex flex-col relative select-none overflow-clip' : 'hidden'}>
      {!threadId && !isSectionHidden && activeMessagePool.length > 0 && <BriefingCard compact />}
      {/* Chat Messages */}
      <ChatHistory
        active={visible}
        sending={effectiveBusy}
        scrollContextKey={threadId ?? "main"}
        prependAnchorKey={renderedMessages[0]?.id}
        tailAnchorKey={renderedMessages[renderedMessages.length - 1]?.id}
        className="chat-history-body px-3.5 py-4 space-y-4 text-[14px] leading-[1.6]"
      >
        {activeMessagePool.length === 0 ? (
          loadingHistory && !effectiveBusy && !error ? (
            <div
              role="status"
              aria-busy="true"
              data-chat-history-loading=""
              className="flex flex-col items-center justify-center py-16 gap-3 text-xs text-[#646A73]"
            >
              <Loader2 className="w-5 h-5 animate-spin text-[#245BDB]" />
              <span>{t('加载中…')}</span>
            </div>
          ) : (
            <TaskChatEmptyState sending={effectiveBusy} onSelectStarter={handleSelectStarter} />
          )
        ) : (
          <>
            <TaskChatHistoryControls
              hasOlderInDb={hasOlderInDb}
              hiddenMessageCount={hiddenMessageCount}
              ignoredReceiptCount={ignoredReceiptCount}
              loadingOlder={loadingOlder}
              loadMoreStep={LOAD_MORE_STEP}
              showIgnoredReceipts={showIgnoredReceipts}
              onLoadOlder={handleLoadOlderClick}
              onToggleIgnoredReceipts={handleToggleIgnoredReceipts}
            />
            {historyItems}
          </>
        )}

        <TaskChatLiveStatus
          threadId={threadId}
          sending={effectiveBusy}
          streamingText={streamingText}
          liveStage={liveStage}
          liveSkill={liveSkill}
          liveSteps={liveSteps}
          apiModel={apiModel}
          error={error}
          onOpenSettings={onOpenSettings}
        />
        {unsentMessages}
      </ChatHistory>

      {/* Floating Triage Approval Card docked directly above the Main Chat composer */}
      {triageItems.length > 0 && onRefreshTriage && onOpenNativeByRowId && onBoardChanged && onToast && (
        <TriageInboxPanel
          visible={visible}
          items={triageItems}
          dock={triageDock}
          onDiscussItem={handleDiscussTriageItem}
          onRefresh={onRefreshTriage}
          onOpenTaskTab={onSelectRowById}
          onOpenCalendarDate={onOpenCalendarDate}
          onOpenNativeByRowId={onOpenNativeByRowId}
          onDeepDiveInMainChat={handleDeepDiveInMainChat}
          onBoardChanged={onBoardChanged}
          onCalendarMutated={onCalendarMutated}
          onToast={onToast}
        />
      )}

      {/* Bottom Composer */}
      {tip}
      <div
        className={`chat-composer-area p-3 shrink-0 bg-[#FAFBFD] ${
          triageItems.length > 0 ? 'pt-2' : 'border-t border-[#EBEDF0]'
        }`}
      >
        <TaskChatQueueStrip
          queue={currentQueue}
          sending={effectiveBusy}
          onResume={handleResumeQueue}
          onClear={handleClearQueue}
          onMoveUp={handleMoveQueuedUp}
          onEdit={handleEditQueued}
          onSendNow={handleSendQueuedNow}
          onRemove={handleRemoveQueued}
        />

        <TaskChatComposer
          ref={composerRef}
          visible={visible}
          tabHidden={tabHidden}
          sending={effectiveBusy}
          rows={rows}
          attachedRows={attachedRows}
          attachedEvents={attachedEvents}
          maxAttachments={maxAttachments}
          repeatedTitles={repeatedTitles}
          stagedImages={stagedImages}
          llmProviders={llmProviders}
          agentOptions={agentOptions}
          selectedProviderId={selectedProviderId}
          apiModel={apiModel}
          apiEffort={apiEffort}
          modelConfigLoading={!apiConfigLoaded}
          hideAddProvider={isRemoteRendererMode()}
          memoryStatus={memoryStatus}
          locale={locale}
          onSelectModel={handleSelectModel}
          onSelectEffort={handleSelectEffort}
          onOpenSettings={onOpenSettings}
          onSendComposer={handleSendComposer}
          onEnqueueComposer={handleEnqueueComposer}
          onCancel={handleCancelComposer}
          threadId={threadId}
          threadTitle={threadTitle}
          hasPendingDecision={
            hasPendingDecision ?? (triageItems.length > 0 && !triageDock?.collapsed)
          }
          onOpenMemoryModal={openMemoryModal}
          onPickImages={handlePickImages}
          onIngestFiles={ingestImageFiles}
          onReadClipboardImages={handleReadClipboardImages}
          onRemoveStagedImage={handleRemoveStagedImage}
          onOpenImage={setLightboxImage}
          onToggleAttachRow={onToggleAttachRow}
          onRemoveAttachedRow={onRemoveAttachedRow}
          onRemoveAttachedEvent={onRemoveAttachedEvent}
          onClearChatAttachments={onClearChatAttachments}
          focusedAttachmentRowId={focusedAttachmentRowId}
          focusedAttachmentEventId={focusedAttachmentEventId}
          onFocusAttachedRow={onFocusAttachedRow}
          onFocusAttachedEvent={onFocusAttachedEvent}
          getPreviousUserMessage={getPreviousUserMessage}
          onError={handleComposerError}
        />
      </div>

      {/* Long-Term Memory & Context Management Modal */}
      {memoryModalOpen && (
        <TaskChatMemoryModal
          memoryStatus={memoryStatus}
          locale={locale}
          selectedProviderId={selectedProviderId}
          apiModel={apiModel}
          sending={effectiveBusy}
          onMemoryStatusChange={setMemoryStatus}
          onClose={closeMemoryModal}
        />
      )}

      <ChatImageLightbox image={lightboxImage} onClose={handleCloseLightbox} />

    </section>
  )
})
