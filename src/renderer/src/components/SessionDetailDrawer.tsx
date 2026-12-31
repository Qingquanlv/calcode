import { getLanguagePreference, subscribeLanguage, t } from '../../../shared/i18n'
import { canDirectReplyToSession, formatCliToolLabel } from '../../../shared/agents'
import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useLiveNowMs } from '../utils/use-live-now'
import { createStreamDeltaBuffer, type StreamDeltaBuffer } from '../utils/stream-delta-buffer'
import {
  clearThreadQueue,
  dequeueNextTurn,
  enqueueTurn,
  getThreadQueue,
  MAX_QUEUED_TURNS_PER_THREAD,
  moveQueuedTurnUp,
  prependRecoveredTurn,
  removeQueuedTurn,
  setThreadQueuePaused,
  takeQueuedTurnById,
  type QueuedChatTurn,
  type ThreadQueueState
} from '../utils/chat-queue'
import { useSettingsStore } from '../stores/settings-store'
import { ChatHistory, savedFirstTurn } from './ChatHistory'
import { ExternalOpenSplitButton, type ExternalOpenMode } from './ExternalOpenSplitButton'
import { SessionDetailComposer, type SessionDetailComposerHandle } from './SessionDetailComposer'
import { isImageFileCandidate, isSafeDataUrl, MAX_STAGED_IMAGES } from './TaskChatComposer'
import { ChatImageLightbox, TaskChatQueueStrip } from './TaskChatMessageList'
import { fileToBase64, isRemoteRendererMode, pickBrowserImageFiles } from './useTaskChatImages'
import { SubtaskDeliveryBar } from './SubtaskDeliveryBar'
import { TagSharedDirStrip } from './TagSharedDirStrip'
import { MarkdownContent } from './MarkdownRenderer'
import { isLlmConfigError } from '../utils/ui-tokens'
import {
  ArrowRight,
  Calendar,
  ChevronDown,
  ChevronUp,
  Clock,
  FileText,
  ImageOff,
  Link2,
  Loader2,
  MessageSquareText,
  RefreshCw,
  Sparkles,
  Target,
  Unlink
} from 'lucide-react'
import type {
  AgentInteractionMode,
  CachedSummary,
  ElectronAPI,
  GanttRow,
  SessionChatStreamEvent,
  SessionRuntimeState,
  SessionTurn,
  TaskChatImageAttachment,
  TaskChatImageBatchResult,
  ToolType
} from '../../../shared/types'
import {
  canOpenNativeSession,
  formatDateTimeShort,
  formatDurationChinese
} from '../utils/gantt-math'
import { TOOL_META } from '../utils/ui-tokens'
import { isSameDay } from '../utils/calendar-range'
import { resolveSessionTimelineTurns, selectFreshestTurns } from '../utils/session-turns'

const MAX_CLIENT_IMAGE_BYTES = 10 * 1024 * 1024
const EMPTY_QUEUE: ThreadQueueState = { items: [], paused: false }

export interface SessionDetailDrawerProps {
  row: GanttRow
  drafts: Map<string, string>
  sessionQueues?: Map<string, ThreadQueueState>
  sessionStagedImages?: Map<string, TaskChatImageAttachment[]>
  nowMs: number
  visible: boolean
  compact?: boolean
  onOpenNative: (row: GanttRow, mode?: ExternalOpenMode) => void
  onOpenBindModal: (row: GanttRow, mode?: 'add' | 'replace') => void
  onUnbind: (row: GanttRow) => Promise<void>
  onOpenSettings: () => void
  onSummaryUpdated: (row: GanttRow, summary: CachedSummary) => void
  onOpenCalendarDate?: (startAt: number, eventId: string) => void
  onBoardChanged?: () => void
  onCalendarMutated?: () => void
  onRefreshTriage?: () => void
  onToast?: (message: string, type?: 'info' | 'success' | 'error') => void
}

function isAntigravityDesktopSession(
  row: Pick<GanttRow, 'tool' | 'sessionMode' | 'automationSessionMatched'>
): boolean {
  return row.tool === 'antigravity' && !row.automationSessionMatched
}

export async function dispatchSessionChatFollowup(input: {
  row: Pick<GanttRow, 'tool' | 'sessionId' | 'plannedBlocks' | 'automationSessionMatched'>
  text: string
  cwd?: string
  attachedImages?: TaskChatImageAttachment[]
  api: Pick<ElectronAPI, 'sendSessionMessage'> & Partial<Pick<ElectronAPI, 'attachSubtaskFollowup'>>
}): Promise<
  | { kind: 'streaming' }
  | { kind: 'new_session_same_worktree'; sessionId: string | null; tool: ToolType | null }
> {
  const { row, text, cwd, attachedImages, api } = input
  if (!row.tool || !row.sessionId) {
    throw new Error(t('发送失败'))
  }
  const ipcImages =
    attachedImages && attachedImages.length > 0
      ? attachedImages.map(({ previewDataUrl: _previewDataUrl, ...rest }) => rest)
      : undefined

  const eventId = row.plannedBlocks[0]?.eventId
  const shouldTryAttach =
    Boolean(eventId && api.attachSubtaskFollowup) &&
    row.automationSessionMatched !== false

  if (shouldTryAttach && eventId && api.attachSubtaskFollowup) {
    const attached = await api.attachSubtaskFollowup({
      eventId,
      prompt: text,
      expectedTool: row.tool,
      expectedSessionId: row.sessionId,
      ...(ipcImages ? { attachedImages: ipcImages } : {})
    })
    if (attached.ok) {
      if (attached.mode === 'new_session_same_worktree') {
        return {
          kind: 'new_session_same_worktree',
          sessionId: attached.sessionId ?? null,
          tool: attached.tool ?? null
        }
      }
      if (attached.mode === 'resumed') {
        return { kind: 'streaming' }
      }
      throw new Error(t('当前会话不支持直接续聊，请重新选择或检查绑定会话'))
    }
    if (attached.code !== 'NOT_FOUND' && attached.code !== 'SESSION_MISMATCH') {
      throw new Error(attached.error || t('发送失败'))
    }
  }

  const res = await api.sendSessionMessage({
    tool: row.tool,
    sessionId: row.sessionId,
    text,
    cwd,
    ...(ipcImages ? { attachedImages: ipcImages } : {})
  })
  if (!res.ok) throw new Error(res.error || t('发送失败'))
  return { kind: 'streaming' }
}

const CollapsibleMarkdown = memo(function CollapsibleMarkdown({
  content,
  threshold = 700,
  collapsible = true
}: {
  content: string
  threshold?: number
  collapsible?: boolean
}) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const [expanded, setExpanded] = useState(false)
  const isLong = collapsible && content.length > threshold
  const displayed = isLong && !expanded ? `${content.slice(0, threshold)}...` : content

  return (
    <div>
      <div className="markdown-body">
        <MarkdownContent>{displayed}</MarkdownContent>
      </div>
      {isLong && (
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="mt-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-[#245BDB] hover:underline cursor-pointer"
        >
          {expanded ? (
            <>
              <ChevronUp className="w-3 h-3" />
              <span>{t('收起内容')}</span>
            </>
          ) : (
            <>
              <ChevronDown className="w-3 h-3" />
              <span>{t('展开全文（共 {0} 字）', content.length)}</span>
            </>
          )}
        </button>
      )}
    </div>
  )
})

export const LiveThinkingDuration = memo(function LiveThinkingDuration({
  startedAt,
  endedAt,
  active,
  baseNowMs
}: {
  startedAt: number
  endedAt: number | null
  active: boolean
  baseNowMs: number
}) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const tickNowMs = useLiveNowMs(active && endedAt === null, baseNowMs, 1000)
  const thinkingMs = Math.max(0, (endedAt ?? tickNowMs) - startedAt)
  return (
    <span className="inline-flex items-center gap-1 text-[11px] text-[#646A73] tabular-nums">
      <Clock className="w-3 h-3 text-[#8F959E]" />
      {t('思考 {0}', formatDurationChinese(thinkingMs))}
    </span>
  )
})

export const TurnTimelineItem = memo(function TurnTimelineItem({
  turn,
  isLast,
  rowStatus,
  baseNowMs,
  liveTick
}: {
  turn: SessionTurn
  isLast: boolean
  rowStatus: GanttRow['status']
  baseNowMs: number
  liveTick: boolean
}) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const isThinking = rowStatus !== 'completed' && turn.assistantReplyAt === null
  const isQuestioning = rowStatus !== 'completed' && isLast && (turn.isQuestioningBack || rowStatus === 'questioning')

  return (
    <div className="chat-message-item border-t border-[#E2E4E8]">
      {/* Turn Header */}
      <div className="py-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs whitespace-nowrap">
        <span className="font-semibold text-[#1F2329]">{t('第 {0} 轮', turn.turnIndex + 1)}</span>
        <div className="ml-auto flex flex-wrap justify-end items-center gap-x-2 gap-y-1">
          <LiveThinkingDuration
            startedAt={turn.userSentAt}
            endedAt={turn.assistantReplyAt}
            active={liveTick && isThinking}
            baseNowMs={baseNowMs}
          />
          {isThinking && (
            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[#EBF2FF] text-[#245BDB]">
              {t('回答中')}
            </span>
          )}
          {isQuestioning && (
            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[#FFF3E0] text-[#C86400]">
              {t('反问中')}
            </span>
          )}
        </div>
      </div>

      {/* Turn Content (Read-Only) */}
      <div className="space-y-3">
        <div className="chat-question bg-[#F5F6F7] rounded-md p-2.5">
          <div className="flex items-center justify-between mb-1 text-[11px] text-[#646A73]">
            <span className="font-medium">{t('提问')}</span>
            <span className="tabular-nums">{formatDateTimeShort(turn.userSentAt)}</span>
          </div>
          <CollapsibleMarkdown
            content={turn.userText.trim() || turn.userPreview.trim() || t('（空提问）')}
            threshold={450}
          />
        </div>

        <div className="chat-response">
          <div className="flex items-center justify-between mb-1">
            <span className="text-[11px] font-medium text-[#245BDB]">{t('AI 回答')}</span>
            {turn.assistantReplyAt !== null && (
              <span className="text-[11px] text-[#8F959E] tabular-nums">
                {formatDateTimeShort(turn.assistantReplyAt)}
              </span>
            )}
          </div>
          {isThinking && !turn.assistantText.trim() ? (
            <div className="text-xs text-[#245BDB] flex items-center gap-1.5 py-1">
              <span className="w-2 h-2 rounded-full bg-[#3370FF] animate-pulse" />
              <span>{t('正在思考与生成回复...')}</span>
            </div>
          ) : (
            <CollapsibleMarkdown
              content={turn.assistantText.trim() || turn.assistantPreview.trim() || t('（暂无回复文本）')}
              threshold={650}
              collapsible={!isLast}
            />
          )}
        </div>
      </div>
    </div>
  )
})

interface SessionBindingSplitButtonProps {
  needsRebind: boolean
  compact?: boolean
  unbinding: boolean
  onAddBind: () => void
  onReplaceBind: () => void
  onUnbind: () => void
  initialOpen?: boolean
}

export const SessionBindingSplitButton = memo(function SessionBindingSplitButton({
  needsRebind,
  compact,
  unbinding,
  onAddBind,
  onReplaceBind,
  onUnbind,
  initialOpen = false
}: SessionBindingSplitButtonProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const [open, setOpen] = useState(initialOpen)
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; openUp: boolean } | null>(() =>
    initialOpen ? { top: 0, left: 0, openUp: false } : null
  )
  const groupRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const label = needsRebind ? t('确认绑定') : t('+ 绑定会话')

  useEffect(() => {
    if (!open) return
    const close = () => setOpen(false)
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (groupRef.current?.contains(target) || menuRef.current?.contains(target)) return
      close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [open])

  const toggleMenu = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (open) {
      setOpen(false)
      return
    }
    const rect = groupRef.current?.getBoundingClientRect()
    if (rect) {
      const menuWidth = 136
      const menuHeight = 76
      const openUp = rect.bottom + menuHeight + 8 > window.innerHeight
      const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8))
      const top = openUp ? rect.top - 4 : rect.bottom + 4
      setMenuPos({ top, left, openUp })
    }
    setOpen(true)
  }

  return (
    <div ref={groupRef} className="shrink-0 inline-flex items-stretch h-[24px]">
      <button
        type="button"
        title={label}
        onClick={() => {
          setOpen(false)
          onAddBind()
        }}
        className="px-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-[#245BDB] bg-[#F0F4FF] hover:bg-[#E2EBFF] border border-[#C9DCFF] rounded-l transition-colors cursor-pointer whitespace-nowrap"
      >
        <Link2 className="w-3 h-3" />
        <span className={compact && !needsRebind ? 'sr-only' : undefined}>{label}</span>
      </button>

      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('更多绑定操作')}
        title={t('更多绑定操作')}
        onClick={toggleMenu}
        className="w-[18px] inline-flex items-center justify-center text-[#245BDB] bg-[#F0F4FF] hover:bg-[#E2EBFF] border border-l-0 border-[#C9DCFF] rounded-r transition-colors cursor-pointer"
      >
        <ChevronDown className={`w-3 h-3 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && menuPos && (
        <div
          ref={menuRef}
          role="menu"
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'fixed',
            top: menuPos.top,
            left: menuPos.left,
            transform: menuPos.openUp ? 'translateY(-100%)' : undefined
          }}
          className="z-[80] w-[136px] rounded-lg bg-white border border-[#DEE0E3] shadow-lg p-1 text-xs"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false)
              onReplaceBind()
            }}
            className="w-full px-2 py-1.5 rounded-md flex items-center gap-1.5 text-left text-[#1F2329] hover:bg-[#F2F4F7] cursor-pointer"
          >
            <Link2 className="w-3.5 h-3.5 text-[#646A73] shrink-0" />
            <span>{t('更换会话')}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            disabled={unbinding}
            onClick={() => {
              setOpen(false)
              onUnbind()
            }}
            className="w-full px-2 py-1.5 rounded-md flex items-center gap-1.5 text-left text-[#B42318] hover:bg-[#FEF3F2] cursor-pointer disabled:opacity-50"
          >
            <Unlink className="w-3.5 h-3.5 shrink-0" />
            <span>{unbinding ? t('解绑中...') : t('解绑')}</span>
          </button>
        </div>
      )}
    </div>
  )
})

const TURN_PAGE_SIZE = 30

export const SessionDetailDrawer = memo(function SessionDetailDrawer({
  row,
  drafts,
  sessionQueues,
  sessionStagedImages,
  nowMs,
  visible,
  compact = false,
  onOpenNative,
  onOpenBindModal,
  onUnbind,
  onOpenSettings,
  onSummaryUpdated,
  onOpenCalendarDate,
  onBoardChanged,
  onCalendarMutated,
  onRefreshTriage,
  onToast
}: SessionDetailDrawerProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const fallbackQueuesRef = useRef(new Map<string, ThreadQueueState>())
  const fallbackStagedImagesRef = useRef(new Map<string, TaskChatImageAttachment[]>())
  const queuesMap = sessionQueues ?? fallbackQueuesRef.current
  const stagedImagesMap = sessionStagedImages ?? fallbackStagedImagesRef.current

  const [detailState, setDetailState] = useState<SessionRuntimeState | null>(null)
  const [summary, setSummary] = useState<CachedSummary | null>(null)
  const [loadingDetail, setLoadingDetail] = useState(Boolean(row.tool && row.sessionId))
  const [generatingSummary, setGeneratingSummary] = useState(false)
  const [summaryError, setSummaryError] = useState<string | null>(null)
  const [unbinding, setUnbinding] = useState(false)
  const [activeTab, setActiveTab] = useState<'conversation' | 'summary'>('conversation')
  // Live direct CLI resume chat state (for Codex / Claude Code / OpenCode / DSH / AGY CLI)
  const draftKey = JSON.stringify([row.tool, row.sessionId ?? row.rowId])
  const [stagedImages, setStagedImages] = useState<TaskChatImageAttachment[]>(
    () => stagedImagesMap.get(draftKey) ?? []
  )
  const [queue, setQueue] = useState<ThreadQueueState>(
    () => queuesMap.get(draftKey) ?? EMPTY_QUEUE
  )
  const [lightboxImage, setLightboxImage] = useState<TaskChatImageAttachment | null>(null)
  const [liveUserPrompt, setLiveUserPrompt] = useState<string>('')
  const [liveUserText, setLiveUserText] = useState<string>('')
  const [liveUserImages, setLiveUserImages] = useState<TaskChatImageAttachment[]>([])
  const [liveReplyText, setLiveReplyText] = useState<string>('')
  const [liveBaseTurnCount, setLiveBaseTurnCount] = useState<number>(0)
  const [liveStartedAt, setLiveStartedAt] = useState<number | null>(null)
  const [liveStatus, setLiveStatus] = useState<'idle' | 'sending' | 'interrupted'>('idle')
  const [remoteSending, setRemoteSending] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const liveSending = liveStatus === 'sending'
  const canStopSession = liveSending || remoteSending
  const [chatError, setChatError] = useState<string | null>(null)
  const [chatNotice, setChatNotice] = useState<string | null>(null)
  const storeAgentModes = useSettingsStore((s) => s.settings?.agentModes)
  const agentModes: Partial<Record<ToolType, AgentInteractionMode>> = storeAgentModes ?? {}

  useEffect(() => {
    if (!visible) return
    if (useSettingsStore.getState().settings !== null) return
    void useSettingsStore
      .getState()
      .loadSettings()
      .catch(() => {
        // Ignore settings fetch error
      })
  }, [visible])

  const handleToggleAgentMode = async (tool: ToolType, nextMode: AgentInteractionMode) => {
    try {
      await useSettingsStore.getState().saveSettings({
        agentModes: { [tool]: nextMode }
      })
    } catch (err) {
      setChatError(err instanceof Error ? err.message : t('切换智能体模式失败'))
    }
  }

  const composerRef = useRef<SessionDetailComposerHandle | null>(null)
  const streamBufferRef = useRef<StreamDeltaBuffer | null>(null)
  const sendRevision = useRef(0)
  const sendingInFlightRef = useRef(false)
  const manualStopRequestedRef = useRef(false)
  const inFlightStorageNamesRef = useRef<Set<string>>(new Set())
  const cancelFallbackTimerRef = useRef<number | null>(null)
  const mountedSessionKeyRef = useRef<string | null>(null)
  mountedSessionKeyRef.current = row.tool && row.sessionId ? `${row.tool}:${row.sessionId}` : null
  const rowRef = useRef(row)
  rowRef.current = row
  const draftKeyRef = useRef(draftKey)
  draftKeyRef.current = draftKey
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  const queuesMapRef = useRef(queuesMap)
  queuesMapRef.current = queuesMap
  const stagedImagesMapRef = useRef(stagedImagesMap)
  stagedImagesMapRef.current = stagedImagesMap
  const stagedImagesRef = useRef(stagedImages)
  stagedImagesRef.current = stagedImages
  const queueRef = useRef(queue)
  queueRef.current = queue
  const onToastRef = useRef(onToast)
  onToastRef.current = onToast
  const detailCwdRef = useRef(detailState?.cwd)
  detailCwdRef.current = detailState?.cwd
  const liveUserPromptRef = useRef(liveUserPrompt)
  liveUserPromptRef.current = liveUserPrompt
  const liveUserTextRef = useRef(liveUserText)
  liveUserTextRef.current = liveUserText
  const liveBaseTurnCountRef = useRef(liveBaseTurnCount)
  liveBaseTurnCountRef.current = liveBaseTurnCount
  const canStopSessionRef = useRef(canStopSession)
  canStopSessionRef.current = canStopSession
  const cancellingRef = useRef(cancelling)
  cancellingRef.current = cancelling
  const prevDraftKeyRef = useRef(draftKey)

  useEffect(() => {
    if (prevDraftKeyRef.current === draftKey) return
    prevDraftKeyRef.current = draftKey
    const nextStaged = stagedImagesMap.get(draftKey) ?? []
    const nextQueue = queuesMap.get(draftKey) ?? EMPTY_QUEUE
    stagedImagesRef.current = nextStaged
    queueRef.current = nextQueue
    inFlightStorageNamesRef.current.clear()
    manualStopRequestedRef.current = false
    setStagedImages(nextStaged)
    setQueue(nextQueue)
  }, [draftKey, queuesMap, stagedImagesMap])

  const commitStagedImages = useCallback((nextImages: TaskChatImageAttachment[]) => {
    stagedImagesRef.current = nextImages
    if (nextImages.length > 0) stagedImagesMapRef.current.set(draftKeyRef.current, nextImages)
    else stagedImagesMapRef.current.delete(draftKeyRef.current)
    setStagedImages(nextImages)
    return nextImages
  }, [])

  const commitQueue = useCallback((nextQueue: ThreadQueueState) => {
    queueRef.current = nextQueue
    if (nextQueue.items.length > 0 || nextQueue.paused) {
      queuesMapRef.current.set(draftKeyRef.current, nextQueue)
    } else {
      queuesMapRef.current.delete(draftKeyRef.current)
    }
    setQueue(nextQueue)
    return nextQueue
  }, [])

  const cleanupUnreferencedDraftImages = useCallback(
    (
      candidates: TaskChatImageAttachment[],
      nextQueue: ThreadQueueState = queueRef.current,
      nextStaged: TaskChatImageAttachment[] = stagedImagesRef.current
    ) => {
      if (candidates.length === 0) return
      const stillReferenced = new Set<string>()
      for (const img of nextStaged) stillReferenced.add(img.storageName)
      for (const item of nextQueue.items) {
        for (const img of item.attachedImages) stillReferenced.add(img.storageName)
      }
      for (const name of inFlightStorageNamesRef.current) {
        stillReferenced.add(name)
      }
      const seen = new Set<string>()
      for (const img of candidates) {
        if (!img.storageName || seen.has(img.storageName) || stillReferenced.has(img.storageName)) {
          continue
        }
        seen.add(img.storageName)
        void window.api.deleteTaskChatDraftImage?.(img.storageName)
      }
    },
    []
  )

  const notifyImageError = useCallback((message: string) => {
    if (onToastRef.current) onToastRef.current(message, 'error')
    else setChatError(message)
  }, [])

  const appendStagedImages = useCallback(
    (result: TaskChatImageBatchResult, extraErrors: string[] = []) => {
      const allErrors = [...result.errors, ...extraErrors]
      const existing = stagedImagesRef.current
      const existingNames = new Set(existing.map((img) => img.storageName))
      const remaining = Math.max(0, MAX_STAGED_IMAGES - existing.length)
      const accepted: TaskChatImageAttachment[] = []
      const overflow: TaskChatImageAttachment[] = []
      for (const img of result.images) {
        if (existingNames.has(img.storageName)) continue
        if (accepted.length < remaining) {
          accepted.push(img)
          existingNames.add(img.storageName)
        } else {
          overflow.push(img)
        }
      }
      const nextStaged = accepted.length > 0 ? commitStagedImages([...existing, ...accepted]) : existing
      if (overflow.length > 0) {
        cleanupUnreferencedDraftImages(overflow, queueRef.current, nextStaged)
        allErrors.push(t('单条消息最多附带 {0} 张图片', MAX_STAGED_IMAGES))
      }
      for (const msg of Array.from(new Set(allErrors))) {
        notifyImageError(msg)
      }
    },
    [cleanupUnreferencedDraftImages, commitStagedImages, notifyImageError]
  )

  const ingestImageFiles = useCallback(
    async (files: File[], initialHadNonImageFiles = false) => {
      const remaining = Math.max(0, MAX_STAGED_IMAGES - stagedImagesRef.current.length)
      const limitMb = Math.round(MAX_CLIENT_IMAGE_BYTES / (1024 * 1024))
      const imageFiles: File[] = []
      const localErrors: string[] = []
      let hadNonImageFiles = initialHadNonImageFiles
      let hitCap = false

      for (const file of files) {
        if (!isImageFileCandidate(file)) {
          hadNonImageFiles = true
          continue
        }
        if (file.size > MAX_CLIENT_IMAGE_BYTES) {
          localErrors.push(t('单张图片超过 {0} MB 上限，无法添加', limitMb))
          continue
        }
        if (imageFiles.length >= remaining) {
          if (!hitCap) {
            localErrors.push(t('单条消息最多附带 {0} 张图片', MAX_STAGED_IMAGES))
            hitCap = true
          }
          continue
        }
        imageFiles.push(file)
      }

      if (hadNonImageFiles) {
        localErrors.push(t('仅支持添加图片文件（PNG / JPEG / WebP / GIF）'))
      }
      if (imageFiles.length === 0) {
        for (const msg of Array.from(new Set(localErrors))) notifyImageError(msg)
        return
      }
      try {
        const items = await Promise.all(
          imageFiles.map(async (file) => ({
            base64: await fileToBase64(file),
            name: file.name || undefined,
            mimeType: file.type || undefined
          }))
        )
        const res = await window.api.ingestTaskChatImages?.({ items })
        if (res) {
          appendStagedImages(res, localErrors)
        } else {
          for (const msg of Array.from(new Set(localErrors))) notifyImageError(msg)
        }
      } catch (err) {
        notifyImageError(err instanceof Error ? err.message : String(err))
      }
    },
    [appendStagedImages, notifyImageError]
  )

  const handlePickImages = useCallback(async () => {
    if (stagedImagesRef.current.length >= MAX_STAGED_IMAGES) {
      notifyImageError(t('单条消息最多附带 {0} 张图片', MAX_STAGED_IMAGES))
      return
    }
    try {
      if (isRemoteRendererMode()) {
        const files = await pickBrowserImageFiles()
        if (files.length > 0) {
          await ingestImageFiles(files)
        }
        return
      }
      const res = await window.api.pickTaskChatImages?.()
      if (res) appendStagedImages(res)
    } catch (err) {
      notifyImageError(err instanceof Error ? err.message : String(err))
    }
  }, [appendStagedImages, ingestImageFiles, notifyImageError])

  const handleRemoveStagedImage = useCallback(
    (storageName: string) => {
      const existing = stagedImagesRef.current
      const removed = existing.find((img) => img.storageName === storageName)
      if (!removed) return
      const nextStaged = commitStagedImages(existing.filter((img) => img.storageName !== storageName))
      cleanupUnreferencedDraftImages([removed], queueRef.current, nextStaged)
    },
    [cleanupUnreferencedDraftImages, commitStagedImages]
  )

  const handleReadClipboardImages = useCallback(
    async (hadNonImageFiles: boolean): Promise<boolean> => {
      if (isRemoteRendererMode()) {
        if (hadNonImageFiles) {
          notifyImageError(t('仅支持添加图片文件（PNG / JPEG / WebP / GIF）'))
          return true
        }
        return false
      }
      try {
        const res = await window.api.readClipboardTaskChatImages?.()
        if (!res) {
          if (hadNonImageFiles) {
            notifyImageError(t('仅支持添加图片文件（PNG / JPEG / WebP / GIF）'))
            return true
          }
          return false
        }
        if (res.images.length > 0) {
          appendStagedImages(res)
          return true
        }
        if (res.errors.length > 0) {
          for (const msg of Array.from(new Set(res.errors))) notifyImageError(msg)
          return true
        }
        if (res.hadNonImageFiles || hadNonImageFiles) {
          notifyImageError(t('仅支持添加图片文件（PNG / JPEG / WebP / GIF）'))
          return true
        }
        return false
      } catch {
        return false
      }
    },
    [appendStagedImages, notifyImageError]
  )

  const handleCloseLightbox = useCallback(() => setLightboxImage(null), [])

  const executeSendTurnRef = useRef<
    (options: {
      fromComposer: boolean
      snapshot?: { text: string; attachedImages: TaskChatImageAttachment[] }
      minBaseTurnCount?: number
    }) => Promise<void>
  >(async () => {})

  const dispatchNextQueuedTurn = useCallback((minBaseTurnCount?: number) => {
    if (!canContinueRef.current || !supportsDirectChatRef.current) return
    if (sendingInFlightRef.current || canStopSessionRef.current || isExternalAnsweringRef.current) return
    const currentQueue = queueRef.current
    if (currentQueue.paused || currentQueue.items.length === 0) return
    const key = draftKeyRef.current
    const { map: nextMap, next } = dequeueNextTurn({ [key]: currentQueue }, key)
    if (!next) return
    commitQueue(getThreadQueue(nextMap, key))
    void executeSendTurnRef.current({
      fromComposer: false,
      snapshot: {
        text: next.text,
        attachedImages: next.attachedImages
      },
      minBaseTurnCount
    })
  }, [commitQueue])

  useEffect(() => {
    return () => {
      if (cancelFallbackTimerRef.current !== null) {
        window.clearTimeout(cancelFallbackTimerRef.current)
        cancelFallbackTimerRef.current = null
      }
    }
  }, [row.tool, row.sessionId])

  const getDraftText = useCallback(
    () => composerRef.current?.getDraftText() ?? draftsRef.current.get(draftKeyRef.current) ?? '',
    []
  )
  const editDraft = useCallback((text: string) => {
    if (composerRef.current) {
      composerRef.current.editDraft(text)
    } else if (text) {
      draftsRef.current.set(draftKeyRef.current, text)
    } else {
      draftsRef.current.delete(draftKeyRef.current)
    }
  }, [])
  useEffect(() => {
    setSummary(row.summary ?? null)
  }, [row.rowId, row.summary])

  // One keyed panel per open task keeps drafts, images, queues, and streaming replies isolated.
  useEffect(() => {
    if (!row.tool || !row.sessionId) return
    const buffer = createStreamDeltaBuffer({
      onFlush: (delta) => setLiveReplyText((prev) => prev + delta),
      onReset: () => setLiveReplyText('')
    })
    streamBufferRef.current = buffer
    const unsubscribe = window.api.onSessionChatStream?.((ev: SessionChatStreamEvent) => {
      if (ev.tool !== row.tool || ev.sessionId !== row.sessionId) return
      if ((ev.started || ev.chunk) && !ev.done) {
        setRemoteSending(true)
      }
      if (ev.chunk) buffer.push(ev.chunk)
      if (!ev.done) return
      buffer.flushNow()
      const wasManualStop = manualStopRequestedRef.current
      manualStopRequestedRef.current = false
      sendingInFlightRef.current = false
      canStopSessionRef.current = false
      inFlightStorageNamesRef.current.clear()
      setRemoteSending(false)
      setCancelling(false)
      setLiveStatus((prev) => (prev === 'sending' ? (ev.error ? 'interrupted' : 'idle') : prev))
      if (ev.error || wasManualStop) {
        if (ev.error) setChatError(ev.error)
        if (queueRef.current.items.length > 0) {
          const key = draftKeyRef.current
          commitQueue(getThreadQueue(setThreadQueuePaused({ [key]: queueRef.current }, key, true), key))
        }
        return
      }
      const revision = sendRevision.current
      void window.api.getSessionDetail(ev.tool, ev.sessionId).then((res) => {
        if (res.state) setDetailState(res.state)
        if (revision !== sendRevision.current) return
        setRemoteSending(Boolean(res.isSending))
        if (!res.state) return
        setLiveUserPrompt('')
        setLiveUserText('')
        setLiveUserImages([])
        buffer.reset()
        setLiveStartedAt(null)
      }).catch(() => { /* Keep the live reply until the next refresh. */ })

      // Auto-dispatch next queued follow-up on normal turn completion.
      if (!queueRef.current.paused && queueRef.current.items.length > 0) {
        const nextMinBaseTurnCount = liveUserPromptRef.current
          ? liveBaseTurnCountRef.current + 1
          : undefined
        dispatchNextQueuedTurn(nextMinBaseTurnCount)
      }
    })
    return () => {
      unsubscribe?.()
      buffer.dispose()
      if (streamBufferRef.current === buffer) {
        streamBufferRef.current = null
      }
    }
  }, [commitQueue, dispatchNextQueuedTurn, row.tool, row.sessionId])

  useEffect(() => {
    if (!row.tool || !row.sessionId) {
      setDetailState(null)
      setSummary(null)
      setSummaryError(null)
      setRemoteSending(false)
      setCancelling(false)
      return
    }
    if (!visible) return

    let cancelled = false
    setLoadingDetail(true)
    setSummaryError(null)
    setSummary(row.summary ?? null)

    void window.api
      .getSessionDetail(row.tool, row.sessionId)
      .then((res) => {
        if (cancelled) return
        setDetailState(res.state)
        setSummary(res.summary ?? row.summary ?? null)
        setRemoteSending(Boolean(res.isSending))
        if (!res.isSending) setCancelling(false)
      })
      .catch(() => {
        if (cancelled) return
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false)
      })

    return () => {
      cancelled = true
    }
  }, [row.rowId, row.tool, row.sessionId, visible])

  const turns = selectFreshestTurns(row.turns, detailState?.turns)
  const turnsRef = useRef(turns)
  turnsRef.current = turns
  const timeline = resolveSessionTimelineTurns({
    turns,
    liveUserPrompt,
    liveReplyText,
    liveSending,
    liveBaseTurnCount,
    liveStartedAt
  })

  useEffect(() => {
    if (
      liveUserPrompt &&
      liveStatus === 'idle' &&
      timeline.matchedPersistedTurn &&
      timeline.matchedPersistedTurn.assistantReplyAt !== null
    ) {
      setLiveUserPrompt('')
      setLiveUserText('')
      setLiveUserImages([])
      streamBufferRef.current?.reset()
      setLiveReplyText('')
      setLiveStartedAt(null)
    }
  }, [liveUserPrompt, liveStatus, timeline.matchedPersistedTurn])

  // Pin the leading turn after the initial detail read. New replies must
  // never evict the reader's current turn or change the live-turn numbering.
  const [historyStart, setHistoryStart] = useState(() => savedFirstTurn(row.rowId))
  const turnCount = timeline.persistedTurns.length
  const firstTurn = Math.min(historyStart ?? Infinity, Math.max(0, turnCount - TURN_PAGE_SIZE))
  useEffect(() => {
    if (visible && !loadingDetail && turnCount && firstTurn !== historyStart) setHistoryStart(firstTurn)
  }, [visible, loadingDetail, turnCount, firstTurn, historyStart])

  const showEarlier = firstTurn > 0
    ? () => setHistoryStart(Math.max(0, firstTurn - TURN_PAGE_SIZE))
    : undefined

  const effectiveStatus = row.status
  const isExternalAnswering = effectiveStatus === 'answering' && !canStopSession
  const shouldTickLive = visible && (canStopSession || isExternalAnswering || row.status === 'answering')
  const isExternalAnsweringRef = useRef(isExternalAnswering)
  isExternalAnsweringRef.current = isExternalAnswering

  const toolMeta = row.tool ? TOOL_META[row.tool] : null
  const isLinked = row.tool !== null && row.sessionId !== null
  const canContinue = isLinked && !row.completion
  const canContinueRef = useRef(canContinue)
  canContinueRef.current = canContinue
  const agyDesktopSession = isAntigravityDesktopSession(row)
  const supportsDirectChat = Boolean(
    canContinue && canDirectReplyToSession(row.tool, Boolean(row.automationSessionMatched))
  )
  const supportsDirectChatRef = useRef(supportsDirectChat)
  supportsDirectChatRef.current = supportsDirectChat

  // Auto-dispatch queued follow-ups when an externally answering native session finishes.
  const prevExternalAnsweringRef = useRef(isExternalAnswering)
  useEffect(() => {
    const wasExternal = prevExternalAnsweringRef.current
    prevExternalAnsweringRef.current = isExternalAnswering
    if (wasExternal && !isExternalAnswering && effectiveStatus !== 'answering') {
      dispatchNextQueuedTurn()
    }
  }, [dispatchNextQueuedTurn, effectiveStatus, isExternalAnswering])

  const handleAddBind = useCallback(() => {
    onOpenBindModal(rowRef.current, 'add')
  }, [onOpenBindModal])

  const handleReplaceBind = useCallback(() => {
    onOpenBindModal(rowRef.current, 'replace')
  }, [onOpenBindModal])

  const handleUnbindClick = useCallback(async () => {
    setUnbinding(true)
    try {
      await onUnbind(rowRef.current)
    } finally {
      setUnbinding(false)
    }
  }, [onUnbind])

  const handleDismissChatError = useCallback(() => setChatError(null), [])
  const handleDismissChatNotice = useCallback(() => setChatNotice(null), [])
  const getPreviousUserPrompt = useCallback(
    () => liveUserTextRef.current || turnsRef.current.at(-1)?.userText || null,
    []
  )

  const executeSendTurn = useCallback(
    async (options: {
      fromComposer: boolean
      snapshot?: { text: string; attachedImages: TaskChatImageAttachment[] }
      minBaseTurnCount?: number
    }) => {
      if (options.fromComposer) {
        composerRef.current?.stopVoiceDictation(true)
      }
      const currentRow = rowRef.current
      if (
        !currentRow.tool ||
        !currentRow.sessionId ||
        !supportsDirectChatRef.current ||
        sendingInFlightRef.current ||
        canStopSessionRef.current ||
        isExternalAnsweringRef.current
      ) {
        return
      }
      const rawText = options.snapshot ? options.snapshot.text : getDraftText()
      const text = rawText.trim()
      const turnImages = options.snapshot
        ? [...options.snapshot.attachedImages]
        : [...stagedImagesRef.current]
      if (!text && turnImages.length === 0) return

      sendingInFlightRef.current = true
      canStopSessionRef.current = true
      manualStopRequestedRef.current = false
      for (const img of turnImages) {
        inFlightStorageNamesRef.current.add(img.storageName)
      }
      sendRevision.current += 1
      if (options.fromComposer) {
        composerRef.current?.clearDraft()
        if (turnImages.length > 0) commitStagedImages([])
      }
      setChatError(null)
      setChatNotice(null)
      streamBufferRef.current?.reset()
      const nextBaseTurnCount = Math.max(turnsRef.current.length, options.minBaseTurnCount ?? 0)
      liveBaseTurnCountRef.current = nextBaseTurnCount
      setLiveBaseTurnCount(nextBaseTurnCount)
      setLiveStartedAt(Date.now())
      setLiveUserText(text)
      setLiveUserImages(turnImages)
      setLiveUserPrompt(text || t('（图片消息 · {0} 张）', turnImages.length))
      setLiveReplyText('')
      setLiveStatus('sending')

      try {
        const outcome = await dispatchSessionChatFollowup({
          row: currentRow,
          text,
          cwd: detailCwdRef.current,
          attachedImages: turnImages,
          api: window.api
        })
        if (outcome.kind === 'new_session_same_worktree') {
          sendingInFlightRef.current = false
          canStopSessionRef.current = false
          inFlightStorageNamesRef.current.clear()
          setLiveStatus('idle')
          setLiveUserPrompt('')
          setLiveUserText('')
          setLiveUserImages([])
          streamBufferRef.current?.reset()
          setLiveReplyText('')
          setLiveStartedAt(null)
          if (queueRef.current.items.length > 0) {
            const key = draftKeyRef.current
            commitQueue(getThreadQueue(setThreadQueuePaused({ [key]: queueRef.current }, key, true), key))
          }
          setChatNotice(
            outcome.sessionId
              ? t('原会话不可直接续聊，已在同一 Worktree 启动新续作会话（{0}），请切换到新会话查看进展。', outcome.sessionId.slice(0, 12))
              : t('原会话不可直接续聊，已在同一 Worktree 启动新续作会话，请切换到新会话查看进展。')
          )
        }
      } catch (err) {
        sendingInFlightRef.current = false
        canStopSessionRef.current = false
        for (const img of turnImages) {
          inFlightStorageNamesRef.current.delete(img.storageName)
        }
        setLiveStatus('idle')
        setLiveUserPrompt('')
        setLiveUserText('')
        setLiveUserImages([])
        setLiveStartedAt(null)
        const composerIsEmpty = !getDraftText() && stagedImagesRef.current.length === 0
        const queueIsEmpty = queueRef.current.items.length === 0
        if (composerIsEmpty && queueIsEmpty) {
          if (text) editDraft(text)
          if (turnImages.length > 0) commitStagedImages(turnImages)
        } else {
          const key = draftKeyRef.current
          const nextMap = prependRecoveredTurn({ [key]: queueRef.current }, key, {
            id: `sq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            text,
            attachedRows: [],
            attachedEvents: [],
            attachedImages: turnImages,
            createdAt: Date.now()
          })
          commitQueue(getThreadQueue(nextMap, key))
        }
        setChatError(err instanceof Error ? err.message : String(err))
        if (currentRow.tool && currentRow.sessionId) {
          void window.api
            .getSessionDetail(currentRow.tool, currentRow.sessionId)
            .then((res) => {
              setRemoteSending(Boolean(res.isSending))
            })
            .catch(() => undefined)
        }
      }
    },
    [commitQueue, commitStagedImages, editDraft, getDraftText]
  )
  executeSendTurnRef.current = executeSendTurn

  const handleSendSessionChat = useCallback(() => {
    void executeSendTurnRef.current({ fromComposer: true })
  }, [])

  const handleEnqueueSessionChat = useCallback(() => {
    composerRef.current?.stopVoiceDictation(true)
    const text = getDraftText().trim()
    const currentImages = [...stagedImagesRef.current]
    if (!text && currentImages.length === 0) return
    const key = draftKeyRef.current
    const turn: QueuedChatTurn = {
      id: `sq-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      text,
      attachedRows: [],
      attachedEvents: [],
      attachedImages: currentImages,
      createdAt: Date.now()
    }
    const { map: nextMap, ok } = enqueueTurn({ [key]: queueRef.current }, key, turn)
    if (!ok) {
      notifyImageError(t('当前会话最多排队 {0} 条消息', MAX_QUEUED_TURNS_PER_THREAD))
      return
    }
    commitQueue(getThreadQueue(nextMap, key))
    composerRef.current?.clearDraft()
    if (currentImages.length > 0) commitStagedImages([])
  }, [commitQueue, commitStagedImages, getDraftText, notifyImageError])

  const handleResumeQueue = useCallback(() => {
    const key = draftKeyRef.current
    const nextQueue = commitQueue(
      getThreadQueue(setThreadQueuePaused({ [key]: queueRef.current }, key, false), key)
    )
    if (
      !sendingInFlightRef.current &&
      !canStopSessionRef.current &&
      !isExternalAnsweringRef.current &&
      nextQueue.items.length > 0
    ) {
      dispatchNextQueuedTurn()
    }
  }, [commitQueue, dispatchNextQueuedTurn])

  const handleClearQueue = useCallback(() => {
    const current = queueRef.current
    if (current.items.length === 0 && !current.paused) return
    if (
      current.items.length > 1 &&
      typeof window.confirm === 'function' &&
      !window.confirm(t('确定清空当前 {0} 条排队消息吗？', current.items.length))
    ) {
      return
    }
    const key = draftKeyRef.current
    const { map: nextMap, removed } = clearThreadQueue({ [key]: current }, key)
    const nextQueue = commitQueue(getThreadQueue(nextMap, key))
    const removedImages = removed.flatMap((item) => item.attachedImages)
    cleanupUnreferencedDraftImages(removedImages, nextQueue, stagedImagesRef.current)
  }, [cleanupUnreferencedDraftImages, commitQueue])

  const handleMoveQueuedUp = useCallback(
    (id: string) => {
      const key = draftKeyRef.current
      commitQueue(getThreadQueue(moveQueuedTurnUp({ [key]: queueRef.current }, key, id), key))
    },
    [commitQueue]
  )

  const handleEditQueued = useCallback(
    (id: string) => {
      const hasDraft = Boolean(getDraftText().trim() || stagedImagesRef.current.length > 0)
      if (
        hasDraft &&
        typeof window.confirm === 'function' &&
        !window.confirm(t('当前输入框有未发送内容，替换为排队消息？'))
      ) {
        return
      }
      composerRef.current?.stopVoiceDictation(true)
      const key = draftKeyRef.current
      const { map: nextMap, taken } = takeQueuedTurnById({ [key]: queueRef.current }, key, id)
      if (!taken) return
      const prevStaged = stagedImagesRef.current
      const nextQueue = commitQueue(getThreadQueue(nextMap, key))
      const nextStaged = commitStagedImages([...taken.attachedImages])
      editDraft(taken.text)
      cleanupUnreferencedDraftImages(prevStaged, nextQueue, nextStaged)
    },
    [cleanupUnreferencedDraftImages, commitQueue, commitStagedImages, editDraft, getDraftText]
  )

  const handleSendQueuedNow = useCallback(
    (id: string) => {
      if (sendingInFlightRef.current || canStopSessionRef.current || isExternalAnsweringRef.current) return
      const key = draftKeyRef.current
      const { map: nextMap, taken } = takeQueuedTurnById({ [key]: queueRef.current }, key, id)
      if (!taken) return
      commitQueue(getThreadQueue(nextMap, key))
      void executeSendTurnRef.current({
        fromComposer: false,
        snapshot: {
          text: taken.text,
          attachedImages: taken.attachedImages
        }
      })
    },
    [commitQueue]
  )

  const handleRemoveQueued = useCallback(
    (id: string) => {
      const key = draftKeyRef.current
      const { map: nextMap, removed } = removeQueuedTurn({ [key]: queueRef.current }, key, id)
      if (!removed) return
      const nextQueue = commitQueue(getThreadQueue(nextMap, key))
      cleanupUnreferencedDraftImages(removed.attachedImages, nextQueue, stagedImagesRef.current)
    },
    [cleanupUnreferencedDraftImages, commitQueue]
  )

  const handleCancelSessionChat = useCallback(async () => {
    const currentRow = rowRef.current
    if (!currentRow.tool || !currentRow.sessionId || cancellingRef.current) return
    const targetTool = currentRow.tool
    const targetSessionId = currentRow.sessionId
    const targetKey = `${targetTool}:${targetSessionId}`
    manualStopRequestedRef.current = true
    if (queueRef.current.items.length > 0) {
      const key = draftKeyRef.current
      commitQueue(getThreadQueue(setThreadQueuePaused({ [key]: queueRef.current }, key, true), key))
    }
    setCancelling(true)
    try {
      const res = await window.api.cancelSessionMessage({ tool: targetTool, sessionId: targetSessionId })
      if (!res.ok) {
        const latest = await window.api.getSessionDetail(targetTool, targetSessionId).catch(() => null)
        if (mountedSessionKeyRef.current !== targetKey) return
        if (latest && !latest.isSending) {
          sendingInFlightRef.current = false
          canStopSessionRef.current = false
          setRemoteSending(false)
          setLiveStatus('idle')
          setChatError(null)
          if (latest.state) setDetailState(latest.state)
        } else {
          setChatError(t('未能停止，请检查原客户端的运行状态'))
        }
        setCancelling(false)
        return
      }
      // Fallback sync for Turn 1 runs cancelled via CalendarSessionScheduler (which may take >2.2s to SIGKILL).
      if (cancelFallbackTimerRef.current !== null) {
        window.clearTimeout(cancelFallbackTimerRef.current)
      }
      const scheduleCancelSync = (attempt: number) => {
        cancelFallbackTimerRef.current = window.setTimeout(() => {
          cancelFallbackTimerRef.current = null
          void window.api
            .getSessionDetail(targetTool, targetSessionId)
            .then((latest) => {
              if (mountedSessionKeyRef.current !== targetKey) return
              if (!latest.isSending) {
                sendingInFlightRef.current = false
                canStopSessionRef.current = false
                setRemoteSending(false)
                setCancelling(false)
                setLiveStatus(prev => (prev === 'sending' ? 'idle' : prev))
                if (latest.state) setDetailState(latest.state)
              } else if (attempt < 3) {
                scheduleCancelSync(attempt + 1)
              } else {
                setCancelling(false)
              }
            })
            .catch(() => {
              if (mountedSessionKeyRef.current === targetKey) setCancelling(false)
            })
        }, 2_200)
      }
      scheduleCancelSync(1)
    } catch (err) {
      if (mountedSessionKeyRef.current !== targetKey) return
      setCancelling(false)
      setChatError(err instanceof Error ? err.message : t('停止失败'))
    }
  }, [commitQueue])

  if (!visible) return null

  const handleGenerateSummary = async (force: boolean) => {
    if (!row.tool || !row.sessionId) return
    setGeneratingSummary(true)
    setSummaryError(null)
    try {
      const next = await window.api.generateSummary({
        tool: row.tool,
        sessionId: row.sessionId,
        force
      })
      setSummary(next)
      onSummaryUpdated(row, next)
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : String(err))
    } finally {
      setGeneratingSummary(false)
    }
  }

  const cliLabel = row.tool ? formatCliToolLabel(row.tool) : ''
  const conversationLabel = t('对话记录（{0} 轮）', timeline.displayTurnCount)

  return (
    <aside className="flex-1 min-h-0 w-full bg-white flex flex-col overflow-hidden">
      <div className="border-b border-[#E2E4E8] px-2 shrink-0">
        <div
          data-detail-header-bar=""
          className="flex flex-wrap items-center justify-between gap-x-1"
        >
          <div className="flex items-center">
            <button
              type="button"
              aria-pressed={activeTab === 'conversation'}
              aria-label={conversationLabel}
              title={conversationLabel}
              onClick={() => setActiveTab('conversation')}
              className={`px-1.5 py-2 text-xs font-medium inline-flex items-center gap-1 border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'conversation'
                  ? 'border-[#245BDB] text-[#245BDB]'
                  : 'border-transparent text-[#646A73] hover:text-[#1F2329]'
              }`}
            >
              {!compact && <MessageSquareText className="w-3.5 h-3.5" />}
              <span>{compact ? t('对话') : conversationLabel}</span>
            </button>

            <button
              type="button"
              aria-pressed={activeTab === 'summary'}
              onClick={() => setActiveTab('summary')}
              className={`px-1.5 py-2 text-xs font-medium inline-flex items-center gap-1 border-b-2 transition-colors cursor-pointer whitespace-nowrap ${
                activeTab === 'summary'
                  ? 'border-[#245BDB] text-[#245BDB]'
                  : 'border-transparent text-[#646A73] hover:text-[#1F2329]'
              }`}
            >
              {!compact && <Sparkles className="w-3.5 h-3.5" />}
              <span>{t('AI 总结')}</span>
              {summary && (
                <span className="w-1.5 h-1.5 rounded-full bg-[#22A06B]" title={t('已生成缓存总结')} />
              )}
            </button>
          </div>

          <div className="ml-auto flex items-center flex-nowrap gap-1.5 py-1 shrink-0">
            {isLinked ? (
              <>
                {!isRemoteRendererMode() && canOpenNativeSession(row) && (
                  <ExternalOpenSplitButton
                    row={row}
                    onOpenNative={onOpenNative}
                    size="sm"
                    hideLabel={compact}
                  />
                )}

                <SessionBindingSplitButton
                  needsRebind={Boolean(row.needsRebind)}
                  compact={compact}
                  unbinding={unbinding}
                  onAddBind={handleAddBind}
                  onReplaceBind={handleReplaceBind}
                  onUnbind={handleUnbindClick}
                />
              </>
            ) : (
              <button
                type="button"
                title={t('绑定本地会话')}
                onClick={() => onOpenBindModal(row, 'add')}
                className="h-[24px] px-2.5 inline-flex items-center gap-1 text-[11px] font-medium text-white bg-[#245BDB] hover:bg-[#3370FF] rounded transition-colors cursor-pointer whitespace-nowrap"
              >
                <Link2 className="w-3 h-3" />
                <span>{compact ? t('绑定') : t('绑定本地会话')}</span>
              </button>
            )}
          </div>
        </div>
      </div>

        {/* Scrollable Content */}
        <ChatHistory
          key={activeTab}
          rowId={row.rowId}
          firstTurn={firstTurn}
          onReachStart={showEarlier}
          prependAnchorKey={String(firstTurn)}
          tailAnchorKey={String(turnCount)}
          active={activeTab === 'conversation' && !loadingDetail}
          sending={activeTab === 'conversation' && liveSending}
          className={compact ? 'chat-history-body p-3 space-y-3' : 'p-4 space-y-4'}
        >
          {activeTab === 'summary' ? (
            /* Dedicated AI Summary Tab: 任务目标 / 执行上下文总结 / 推荐下一步 */
            <section className="space-y-4">
              {isLinked && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  {summary && (
                    <p className="text-[11px] text-[#8F959E]">
                      {t('上次生成于 {0}', formatDateTimeShort(summary.generatedAt))}
                    </p>
                  )}
                  <button
                    type="button"
                    disabled={generatingSummary}
                    onClick={() => handleGenerateSummary(Boolean(summary))}
                    className="ml-auto shrink-0 h-[30px] px-3 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-[#245BDB] hover:bg-[#3370FF] rounded-md transition-colors cursor-pointer disabled:opacity-60"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${generatingSummary ? 'animate-spin' : ''}`}
                    />
                    <span>
                      {generatingSummary
                        ? t('正在生成...')
                        : summary
                          ? t('重新生成')
                          : t('立即生成总结')}
                    </span>
                  </button>
                </div>
              )}

              {summaryError && (
                <div className="p-3 rounded-lg bg-[#FEF3F2] border border-[#FECDCA] text-xs text-[#B42318] flex items-center justify-between gap-2">
                  <span className="break-all">{summaryError}</span>
                  {isLlmConfigError(summaryError) && (
                    <button
                      type="button"
                      onClick={onOpenSettings}
                      className="shrink-0 px-2.5 py-1 rounded bg-white border border-[#FECDCA] text-[#B42318] hover:bg-[#FFF8F7] font-medium cursor-pointer"
                    >
                      {t('去设置')}
                    </button>
                  )}
                </div>
              )}

              {!isLinked ? (
                <div className="bg-white border border-[#DEE0E3] rounded-xl p-6 text-center space-y-2">
                  <p className="text-xs text-[#646A73]">
                    {t('请先绑定本地 AI 会话，再生成 AI 总结。')}
                  </p>
                  <button
                    type="button"
                    onClick={() => onOpenBindModal(row, 'add')}
                    className="px-3 py-1.5 text-xs font-medium text-[#245BDB] bg-[#F0F4FF] hover:bg-[#E2EBFF] rounded-md cursor-pointer"
                  >
                    {t('立即绑定会话')}
                  </button>
                </div>
              ) : summary ? (
                <div className="space-y-3">
                  {/* 1. 任务目标 */}
                  <div className="bg-white border border-[#DEE0E3] rounded-xl p-4 space-y-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[#245BDB]">
                      <Target className="w-3.5 h-3.5" />
                      <span>{t('任务目标')}</span>
                    </div>
                    <div className="text-[13px] text-[#1F2329] leading-relaxed break-words">
                      <MarkdownContent>{summary.goal}</MarkdownContent>
                    </div>
                  </div>

                  {/* 2. 执行上下文总结 */}
                  <div className="bg-white border border-[#DEE0E3] rounded-xl p-4 space-y-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[#1F2329]">
                      <FileText className="w-3.5 h-3.5 text-[#646A73]" />
                      <span>{t('执行上下文总结')}</span>
                    </div>
                    <div className="text-[13px] text-[#1F2329] leading-relaxed break-words">
                      <MarkdownContent>{summary.progress}</MarkdownContent>
                    </div>
                  </div>

                  {/* 3. 推荐下一步 */}
                  <div className="bg-[#FFF9F0] border border-[#FFE0B2] rounded-xl p-4 space-y-2">
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-[#C86400]">
                      <ArrowRight className="w-3.5 h-3.5" />
                      <span>{t('推荐下一步')}</span>
                    </div>
                    <div className="text-[13px] text-[#1F2329] leading-relaxed break-words">
                      <MarkdownContent>
                        {summary.pendingOrQuestion || t('暂无待确认项或下一步建议')}
                      </MarkdownContent>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="py-6 text-center">
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-[#1F2329]">{t('尚未生成 AI 总结')}</p>
                    <p className="text-xs text-[#646A73] max-w-sm mx-auto leading-relaxed">
                      {t('点击上方「立即生成总结」，将基于当前会话完整对话提炼出「任务目标」「执行上下文总结」和「推荐下一步」，并自动缓存在本地。')}
                    </p>
                  </div>
                </div>
              )}
            </section>
          ) : (
            <>
              {/* Subtask Worktree / PR / CI Delivery Bar (0-Token facts + fallback publish & close guard) */}
              {row.plannedBlocks[0]?.eventId && (
                <SubtaskDeliveryBar
                  eventId={row.plannedBlocks[0].eventId}
                  visible={visible}
                  sessionRunning={
                    row.automationSessionMatched !== false &&
                    (effectiveStatus === 'answering' || canStopSession)
                  }
                  onBoardChanged={onBoardChanged}
                  onCalendarMutated={onCalendarMutated}
                  onRefreshTriage={onRefreshTriage}
                  onToast={onToast}
                />
              )}

              {row.tagId && <TagSharedDirStrip tagId={row.tagId} tagName={row.tagName} />}

              {/* Calendar Planned Slots */}
              {row.plannedBlocks.length > 0 && (
                <section aria-label={t('日历计划时段（{0}）', row.plannedBlocks.length)} className="space-y-1.5">
                  {row.plannedBlocks.map((block) => {
                    const end = formatDateTimeShort(block.endAt)
                    const sameDay = isSameDay(new Date(block.startAt), new Date(block.endAt))
                    const content = (
                      <>
                        <Calendar className="w-3.5 h-3.5 mt-px shrink-0" />
                        <span className="truncate max-w-[40%] shrink-0" title={block.calendarName}>{block.calendarName}</span>
                        <span className="flex flex-wrap gap-x-1 tabular-nums whitespace-nowrap">
                          <span>{formatDateTimeShort(block.startAt)} –</span>
                          <span>{sameDay ? end.slice(-5) : end}</span>
                        </span>
                      </>
                    )
                    if (!onOpenCalendarDate) {
                      return (
                        <div key={block.eventId} className="flex items-start gap-1.5 text-xs text-[#646A73]">
                          {content}
                        </div>
                      )
                    }
                    return (
                      <button
                        key={block.eventId}
                        type="button"
                        onClick={() => onOpenCalendarDate(block.startAt, block.eventId)}
                        title={t('在日历中查看')}
                        className="flex items-start gap-1.5 text-left text-xs text-[#646A73] hover:text-[#245BDB] transition-colors cursor-pointer"
                      >
                        {content}
                      </button>
                    )
                  })}
                </section>
              )}

              {/* Read-Only Q&A Turn Timeline */}
              <section className="space-y-2.5">
                {isLinked && (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-[#646A73] whitespace-nowrap">
                      {supportsDirectChat ? t('可续聊') : t('只读')}
                    </span>
                    <div className="ml-auto flex flex-wrap justify-end items-center gap-2">
                      {loadingDetail && (
                        <span className="inline-flex items-center gap-1 text-[#8F959E]">
                          <Loader2 className="w-3 h-3 animate-spin" />
                          <span>{t('同步最新消息...')}</span>
                        </span>
                      )}
                      {canContinue && row.tool && (
                        <div
                          role="radiogroup"
                          aria-label={t('切换外部打开方式')}
                          className="inline-flex items-center rounded-md border border-[#E2E4E8] bg-[#F5F6F7] p-0.5 text-[11px] whitespace-nowrap"
                        >
                          {(
                            [
                              { id: 'chat' as const, label: t('桌面端') },
                              { id: 'cli' as const, label: t('终端') }
                            ] as const
                          ).map((opt) => {
                            const selected = (agentModes[row.tool!] ?? 'chat') === opt.id
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                role="radio"
                                aria-checked={selected}
                                onClick={() => handleToggleAgentMode(row.tool!, opt.id)}
                                className={`px-2 py-1 rounded transition-colors cursor-pointer leading-none ${
                                  selected
                                    ? 'bg-white text-[#1F2329] font-medium shadow-2xs'
                                    : 'text-[#8F959E] hover:text-[#4E5969]'
                                }`}
                              >
                                {opt.label}
                              </button>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {!isLinked ? (
                  <div className="bg-white border border-[#DEE0E3] rounded-lg p-6 text-center space-y-2">
                    <p className="text-xs text-[#646A73]">
                      {t('该日历任务尚未关联本地 AI 会话。')}
                    </p>
                    <button
                      type="button"
                      onClick={() => onOpenBindModal(row, 'add')}
                      className="px-3 py-1.5 text-xs font-medium text-[#245BDB] bg-[#F0F4FF] hover:bg-[#E2EBFF] rounded-md cursor-pointer"
                    >
                      {t('立即搜索并绑定会话')}
                    </button>
                  </div>
                ) : timeline.persistedTurns.length === 0 && !liveUserPrompt ? (
                  loadingDetail ? (
                    <div
                      role="status"
                      aria-busy="true"
                      data-session-detail-loading=""
                      className="bg-white border border-[#DEE0E3] rounded-lg p-6 flex flex-col items-center justify-center gap-2.5 text-xs text-[#646A73]"
                    >
                      <Loader2 className="w-5 h-5 animate-spin text-[#245BDB]" />
                      <span>{t('加载中…')}</span>
                    </div>
                  ) : (
                    <div className="bg-white border border-[#DEE0E3] rounded-lg p-6 text-center text-xs text-[#8F959E]">
                      {t('暂未解析到该会话的问答轮次记录')}
                    </div>
                  )
                ) : (
                  <div className="space-y-2.5">
                    {showEarlier && (
                      <button
                        type="button"
                        className="w-full py-1.5 text-xs text-primary hover:underline cursor-pointer"
                        onClick={showEarlier}
                      >
                        {t('加载更早历史记录')}
                      </button>
                    )}
                    {timeline.persistedTurns.slice(firstTurn).map((turn, idx) => (
                      <TurnTimelineItem
                        key={turn.turnIndex}
                        turn={turn}
                        isLast={firstTurn + idx === turnCount - 1 && !liveUserPrompt}
                        rowStatus={effectiveStatus}
                        baseNowMs={turn.assistantReplyAt === null ? nowMs : 0}
                        liveTick={shouldTickLive && turn.assistantReplyAt === null}
                      />
                    ))}

                    {/* Live streaming turn while resuming via official CLI (deduplicated against persisted disk turn) */}
                    {liveUserPrompt && (
                      <article className="border-t border-[#E2E4E8]">
                        <div className="py-2.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-[11px]">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 whitespace-nowrap">
                            <span className="font-semibold text-[#245BDB]">
                              {t('第 {0} 轮', timeline.liveTurnNumber ?? timeline.persistedTurns.length + 1)}
                            </span>
                            {timeline.liveStartedAt !== null && (
                              <span className="text-[#646A73] tabular-nums">
                                {formatDateTimeShort(timeline.liveStartedAt)}
                              </span>
                            )}
                            <span className="inline-flex items-center gap-1 text-[#245BDB]">
                              {liveSending && (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              )}
                              {liveStatus === 'interrupted' ? (
                                <span className="text-[#B42318]">{t('回复已中断')}</span>
                              ) : (
                                <span>{liveSending ? t('官方 CLI 实时执行中...') : t('本轮输出')}</span>
                              )}
                            </span>
                          </div>
                          {liveSending && timeline.liveStartedAt !== null && (
                            <LiveThinkingDuration
                              startedAt={timeline.liveStartedAt}
                              endedAt={null}
                              active={visible && liveSending}
                              baseNowMs={nowMs}
                            />
                          )}
                        </div>

                        <div className="space-y-3">
                          <div className="chat-question rounded-md bg-[#F5F6F7] p-2.5 space-y-2">
                            <div className="text-[11px] font-medium text-[#646A73]">{t('提问')}</div>
                            {liveUserImages.length > 0 && (
                              <div className="flex flex-wrap gap-1.5">
                                {liveUserImages.map((img) => {
                                  const safeSrc = isSafeDataUrl(img.previewDataUrl) ? img.previewDataUrl : null
                                  return safeSrc ? (
                                    <button
                                      key={img.storageName}
                                      type="button"
                                      onClick={() => setLightboxImage(img)}
                                      title={img.name}
                                      aria-label={t('查看原图')}
                                      className="w-16 h-16 rounded-lg overflow-hidden border border-[#DEE0E3] bg-white hover:border-[#3370FF] transition-colors cursor-pointer shrink-0"
                                    >
                                      <img src={safeSrc} alt={img.name} className="w-full h-full object-cover" />
                                    </button>
                                  ) : (
                                    <div
                                      key={img.storageName}
                                      title={img.name}
                                      className="w-16 h-16 rounded-lg border border-dashed border-[#D0D5DD] bg-[#FAFBFD] text-[#8F959E] flex flex-col items-center justify-center gap-0.5 px-1 text-center text-[10px]"
                                    >
                                      <ImageOff className="w-3.5 h-3.5 shrink-0" />
                                      <span>{t('图片文件不可用')}</span>
                                    </div>
                                  )
                                })}
                              </div>
                            )}
                            {(liveUserText || liveUserImages.length === 0) && (
                              <div className="text-xs text-[#1F2329] whitespace-pre-wrap break-words">
                                {liveUserText || liveUserPrompt}
                              </div>
                            )}
                          </div>

                          <div className="chat-response">
                            <div className="text-[11px] font-medium text-[#245BDB] mb-1">{t('AI 回答')}</div>
                            {timeline.liveReplyDisplay ? (
                              <div className="markdown-body">
                                <MarkdownContent mode="streaming" isAnimating={liveSending}>
                                  {timeline.liveReplyDisplay}
                                </MarkdownContent>
                              </div>
                            ) : !liveSending ? (
                              <span className="text-xs text-[#8F959E]">{t('本轮已结束，暂无回复内容')}</span>
                            ) : (
                              <div className="text-xs text-[#646A73] flex items-center gap-1.5">
                                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#245BDB]" />
                                <span>{t('等待 {0} 返回内容...', toolMeta?.label)}</span>
                              </div>
                            )}
                          </div>
                        </div>
                      </article>
                    )}
                  </div>
                )}
              </section>
            </>
          )}
        </ChatHistory>

        {/* Bottom Direct Reply Composer (Codex / Claude Code / OpenCode / DSH / AGY CLI) */}
        {isLinked && row.completion && activeTab === 'conversation' && (
          <p className="shrink-0 bg-white border-t border-[#DEE0E3] px-4 py-3 text-xs text-[#646A73]">
            {row.completion === 'native'
              ? t('会话已归档，请在原生客户端恢复后刷新。')
              : t('任务已完成，请在甘特图中重新打开后继续对话。')}
            {(drafts.get(draftKey) || stagedImages.length > 0) && t('草稿已保留。')}
          </p>
        )}
        {canContinue && activeTab === 'conversation' && (
          <div className="chat-composer-area shrink-0 bg-[#FAFBFD] border-t border-[#EBEDF0] p-3">
            <TaskChatQueueStrip
              queue={queue}
              sending={canStopSession || isExternalAnswering}
              onResume={handleResumeQueue}
              onClear={handleClearQueue}
              onMoveUp={handleMoveQueuedUp}
              onEdit={handleEditQueued}
              onSendNow={handleSendQueuedNow}
              onRemove={handleRemoveQueued}
            />
            <SessionDetailComposer
              ref={composerRef}
              visible={visible}
              tool={row.tool}
              draftKey={draftKey}
              drafts={drafts}
              cliLabel={cliLabel}
              agyDesktopSession={agyDesktopSession}
              supportsDirectChat={supportsDirectChat}
              canStopSession={canStopSession}
              cancelling={cancelling}
              isExternalAnswering={isExternalAnswering}
              stagedImages={stagedImages}
              chatError={chatError}
              chatNotice={chatNotice}
              retryPrompt={liveUserText && !liveSending ? liveUserText : null}
              onSend={handleSendSessionChat}
              onEnqueue={handleEnqueueSessionChat}
              onCancel={handleCancelSessionChat}
              onPickImages={handlePickImages}
              onIngestFiles={ingestImageFiles}
              onReadClipboardImages={handleReadClipboardImages}
              onRemoveStagedImage={handleRemoveStagedImage}
              onOpenImage={setLightboxImage}
              onError={setChatError}
              onDismissError={handleDismissChatError}
              onDismissNotice={handleDismissChatNotice}
              getPreviousUserPrompt={getPreviousUserPrompt}
            />
          </div>
        )}
        <ChatImageLightbox image={lightboxImage} onClose={handleCloseLightbox} />
      </aside>
  )
}, (prev, next) => {
  if (!prev.visible && !next.visible) {
    return (
      prev.row === next.row &&
      prev.drafts === next.drafts &&
      prev.sessionQueues === next.sessionQueues &&
      prev.sessionStagedImages === next.sessionStagedImages
    )
  }
  return (
    prev.visible === next.visible &&
    prev.compact === next.compact &&
    prev.row === next.row &&
    prev.drafts === next.drafts &&
    prev.sessionQueues === next.sessionQueues &&
    prev.sessionStagedImages === next.sessionStagedImages &&
    prev.nowMs === next.nowMs &&
    prev.onOpenNative === next.onOpenNative &&
    prev.onOpenBindModal === next.onOpenBindModal &&
    prev.onUnbind === next.onUnbind &&
    prev.onOpenSettings === next.onOpenSettings &&
    prev.onSummaryUpdated === next.onSummaryUpdated &&
    prev.onToast === next.onToast
  )
})
