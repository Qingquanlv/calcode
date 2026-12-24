import { getLocale, t } from '../../../shared/i18n'
import { parseAgentProviderId } from '../../../shared/agents'
import { CHAT_CONTROLS, CHAT_SKILLS, displaySlash } from '../../../shared/chat-commands'
import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useReducer,
  useRef,
  useState,
  type Ref
} from 'react'
import {
  ArrowUp,
  AtSign,
  Brain,
  Calendar,
  CalendarClock,
  ClipboardList,
  GitBranch,
  ImageOff,
  ImagePlus,
  ListTree,
  Loader2,
  Mic,
  Minimize2,
  RotateCw,
  Square,
  X
} from 'lucide-react'
import type {
  AgentEffortLevel,
  AgentLaunchOption,
  AttachedCalendarEventRef,
  GanttRow,
  LlmProviderConfig,
  TaskChatImageAttachment,
  TaskChatMemoryStatus,
  VoiceInputEvent
} from '../../../shared/types'
import { chatDraftReducer } from '../utils/chat-draft'
import { getThreadQueueKey } from '../utils/chat-queue'
import { formatDateTimeShort } from '../utils/gantt-math'
import { STATUS_META, TOOL_META } from '../utils/ui-tokens'
import { LlmEffortPickerPopover } from './LlmEffortPickerPopover'
import { LlmModelPickerPopover } from './LlmModelPickerPopover'

export const MAX_STAGED_IMAGES = 4
const ALLOWED_IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif)$/i
const COMPOSER_ACTION = 'inline-flex items-center gap-1 px-1.5 h-7 rounded-md text-xs whitespace-nowrap transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'
const IDLE_ACTION = 'text-[#4E5969] hover:text-[#1F2329] hover:bg-[#EBEDF0]'

export function isImageFileCandidate(file: File): boolean {
  return file.type.startsWith('image/') || ALLOWED_IMAGE_EXTENSIONS.test(file.name)
}

export function isSafeDataUrl(url?: string | null): url is string {
  return Boolean(url && /^data:/i.test(url))
}

function isPathOnlyImageProvider(providerId: string): boolean {
  const tool = parseAgentProviderId(providerId)
  return tool === 'agy' || tool === 'deepseek-harness'
}

export function formatImageSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`
  if (sizeBytes < 1024 * 1024) return `${Math.round(sizeBytes / 1024)} KB`
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`
}

const commandIcons = {
  summary: ClipboardList,
  planning: CalendarClock,
  breakdown: ListTree,
  context: Brain,
  compact: Minimize2,
  new: RotateCw
}

const SLASH_SKILL_ITEMS = [
  ...Object.values(CHAT_SKILLS).map((skill) => ({ ...skill, immediate: false })),
  ...CHAT_CONTROLS.map((command) => ({ ...command, immediate: true }))
].map((item) => ({ ...item, icon: commandIcons[item.id] }))

export interface TaskChatComposerHandle {
  getDraftText: () => string
  hasUnsentThreadText: () => boolean
  editDraft: (text: string) => void
  appendDraft: (text: string) => void
  clearCurrentDraft: () => void
  startThread: (threadId: string, text?: string) => void
  endThread: (takeaway?: string) => void
  stopVoiceDictation: (clearBase?: boolean) => void
  focusEnd: () => void
}

export interface TaskChatComposerProps {
  ref?: Ref<TaskChatComposerHandle>
  visible: boolean
  tabHidden?: boolean
  sending: boolean
  activeThreadId: string | null
  rows: GanttRow[]
  attachedRows: GanttRow[]
  attachedEvents: AttachedCalendarEventRef[]
  maxAttachments: number
  repeatedTitles: Set<string>
  stagedImages: TaskChatImageAttachment[]
  llmProviders: LlmProviderConfig[]
  agentOptions: AgentLaunchOption[]
  selectedProviderId: string
  apiModel: string
  apiEffort: AgentEffortLevel
  memoryStatus: TaskChatMemoryStatus | null
  locale: string
  onSelectModel: (providerId: string, model: string) => void
  onSelectEffort: (effort: AgentEffortLevel) => void
  onOpenSettings: () => void
  onSendComposer: (overrideText?: string) => void
  onEnqueueComposer: () => void
  onCancel: () => void
  onStartEphemeralThread: () => void
  onExitEphemeralThread: () => void
  onOpenMemoryModal: () => void
  onPickImages: () => void
  onIngestFiles: (files: File[], targetKey: string, initialHadNonImageFiles?: boolean) => void
  onReadClipboardImages: (targetKey: string, hadNonImageFiles: boolean) => Promise<boolean>
  onRemoveStagedImage: (storageName: string) => void
  onOpenImage: (image: TaskChatImageAttachment) => void
  onToggleAttachRow?: (row: GanttRow) => void
  onRemoveAttachedRow?: (rowId: string) => void
  onRemoveAttachedEvent?: (eventId: string) => void
  onClearChatAttachments?: () => void
  getPreviousUserMessage: () => string | null
  onError: (message: string | null) => void
}

export const TaskChatComposer = memo(function TaskChatComposer({
  ref,
  visible,
  tabHidden,
  sending,
  activeThreadId,
  rows,
  attachedRows,
  attachedEvents,
  maxAttachments,
  repeatedTitles,
  stagedImages,
  llmProviders,
  agentOptions,
  selectedProviderId,
  apiModel,
  apiEffort,
  memoryStatus,
  locale,
  onSelectModel,
  onSelectEffort,
  onOpenSettings,
  onSendComposer,
  onEnqueueComposer,
  onCancel,
  onStartEphemeralThread,
  onExitEphemeralThread,
  onOpenMemoryModal,
  onPickImages,
  onIngestFiles,
  onReadClipboardImages,
  onRemoveStagedImage,
  onOpenImage,
  onToggleAttachRow,
  onRemoveAttachedRow,
  onRemoveAttachedEvent,
  onClearChatAttachments,
  getPreviousUserMessage,
  onError
}: TaskChatComposerProps) {
  const [drafts, dispatchDraft] = useReducer(chatDraftReducer, { main: '', thread: null })
  const inputText = drafts.thread?.text ?? drafts.main
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  const inputTextRef = useRef(inputText)
  inputTextRef.current = inputText

  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashCursor, setSlashCursor] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [taskQuery, setTaskQuery] = useState('')
  const [voiceState, setVoiceState] = useState<'idle' | 'starting' | 'listening'>('idle')
  const voiceBaseTextRef = useRef<string | null>(null)
  const voiceActiveRef = useRef(false)
  const [isDraggingOver, setIsDraggingOver] = useState(false)
  const dragDepthRef = useRef(0)

  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const slashListRef = useRef<HTMLDivElement>(null)
  const pickerRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const applyDraftAction = useCallback((action: Parameters<typeof chatDraftReducer>[1]) => {
    const next = chatDraftReducer(draftsRef.current, action)
    draftsRef.current = next
    inputTextRef.current = next.thread?.text ?? next.main
    dispatchDraft(action)
    return next
  }, [])

  const focusEnd = useCallback(() => {
    if (typeof requestAnimationFrame !== 'function') {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
      el.scrollTop = el.scrollHeight
      return
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus()
      const end = el.value.length
      el.setSelectionRange(end, end)
      el.scrollTop = el.scrollHeight
    })
  }, [])

  const editDraft = useCallback((text: string) => {
    applyDraftAction({ type: 'edit', text })
    setSlashDismissed(true)
    const field = textareaRef.current
    if (!field || !visibleRef.current) return
    field.focus({ preventScroll: true })
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => field.setSelectionRange(text.length, text.length))
    }
  }, [applyDraftAction])

  const appendDraft = useCallback((text: string) => {
    applyDraftAction({ type: 'append', text })
    setSlashDismissed(true)
  }, [applyDraftAction])

  const clearCurrentDraft = useCallback(() => {
    applyDraftAction({ type: 'edit', text: '' })
    setSlashDismissed(false)
    setPickerOpen(false)
    textareaRef.current?.focus({ preventScroll: true })
  }, [applyDraftAction])

  const startThread = useCallback((threadId: string, text = '') => {
    applyDraftAction({ type: 'start', threadId, text })
    setSlashDismissed(true)
  }, [applyDraftAction])

  const endThread = useCallback((takeaway?: string) => {
    applyDraftAction({ type: 'end', takeaway })
    if (takeaway) {
      setSlashDismissed(true)
      focusEnd()
    }
  }, [applyDraftAction, focusEnd])

  const stopVoiceDictation = useCallback((clearBase = false) => {
    if (clearBase) voiceBaseTextRef.current = null
    if (voiceActiveRef.current) {
      voiceActiveRef.current = false
      setVoiceState('idle')
      void window.api.stopVoiceInput?.()
    }
  }, [])

  useImperativeHandle(ref, () => ({
    getDraftText: () => inputTextRef.current,
    hasUnsentThreadText: () => Boolean(draftsRef.current.thread?.text),
    editDraft,
    appendDraft,
    clearCurrentDraft,
    startThread,
    endThread,
    stopVoiceDictation,
    focusEnd
  }), [appendDraft, clearCurrentDraft, editDraft, endThread, focusEnd, startThread, stopVoiceDictation])

  useEffect(() => {
    const unsubVoice = window.api.onVoiceInputEvent?.((ev: VoiceInputEvent) => {
      if (voiceBaseTextRef.current === null) return
      if (ev.type === 'ready') {
        if (voiceActiveRef.current) setVoiceState('listening')
        return
      }
      if (ev.type === 'partial' || ev.type === 'final') {
        const spoken = (ev.text ?? '').trim()
        if (spoken) {
          const base = voiceBaseTextRef.current
          const sep = base && !/\s$/.test(base) ? ' ' : ''
          applyDraftAction({ type: 'edit', text: `${base}${sep}${spoken}` })
          setSlashDismissed(true)
        }
        if (ev.type === 'final') {
          voiceActiveRef.current = false
          setVoiceState('idle')
          textareaRef.current?.focus({ preventScroll: true })
        }
        return
      }
      if (ev.type === 'error') {
        voiceActiveRef.current = false
        setVoiceState('idle')
        if (ev.error) onError(ev.error)
        return
      }
      if (ev.type === 'stopped') {
        voiceActiveRef.current = false
        setVoiceState('idle')
      }
    })
    return () => {
      unsubVoice?.()
      if (voiceActiveRef.current) {
        voiceActiveRef.current = false
        void window.api.stopVoiceInput?.()
      }
    }
  }, [applyDraftAction, onError])

  const handleToggleVoiceInput = async () => {
    if (voiceActiveRef.current || voiceState !== 'idle') {
      voiceActiveRef.current = false
      setVoiceState('idle')
      await window.api.stopVoiceInput?.()
      textareaRef.current?.focus({ preventScroll: true })
      return
    }
    onError(null)
    voiceBaseTextRef.current = inputTextRef.current.trimEnd()
    voiceActiveRef.current = true
    setVoiceState('starting')
    const speechLocale = getLocale().startsWith('en') ? 'en-US' : 'zh-CN'
    try {
      const res = await window.api.startVoiceInput?.(speechLocale)
      if (voiceBaseTextRef.current === null) {
        if (res?.ok) void window.api.stopVoiceInput?.()
        return
      }
      if (!res?.ok) {
        voiceActiveRef.current = false
        setVoiceState('idle')
        onError(res?.error || t('无法启动语音输入'))
      }
    } catch {
      if (voiceBaseTextRef.current === null) return
      voiceActiveRef.current = false
      setVoiceState('idle')
      onError(t('无法启动语音输入'))
    }
  }

  // Close task picker on outside click
  useEffect(() => {
    if (!pickerOpen) return
    const handleClick = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setPickerOpen(false)
      }
    }
    window.addEventListener('mousedown', handleClick)
    return () => window.removeEventListener('mousedown', handleClick)
  }, [pickerOpen])

  useEffect(() => {
    if (!visible) {
      setPickerOpen(false)
      setSlashDismissed(true)
    }
  }, [visible])

  // Slash command popup triggers when input starts with "/" and has no whitespace yet
  const slashMatch = useMemo(() => {
    if (slashDismissed || pickerOpen || !visible) return null
    const m = /^\/([^\s]*)$/.exec(inputText)
    if (!m) return null
    const token = m[1].toLowerCase()
    const items = SLASH_SKILL_ITEMS.filter((item) => {
      if (!token) return true
      return (
        item.slash.slice(1).toLowerCase().includes(token) ||
        t(item.label).toLowerCase().includes(token) ||
        item.id.toLowerCase().includes(token) ||
        item.aliases.some((a) => a.slice(1).toLowerCase().includes(token))
      )
    })
    return items.length > 0 ? items : null
  }, [inputText, slashDismissed, pickerOpen, visible, locale])

  useEffect(() => {
    const item = slashListRef.current?.children[slashCursor]
    item?.scrollIntoView({ block: 'nearest' })
  }, [slashCursor, slashMatch])

  const applySlashCompletion = (slash: string, immediate?: boolean) => {
    if (immediate && !sending) {
      onSendComposer(slash)
      return
    }
    applyDraftAction({ type: 'edit', text: `${slash} ` })
    setSlashDismissed(false)
    setSlashCursor(0)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (el) {
        el.focus()
        const pos = slash.length + 1
        el.setSelectionRange(pos, pos)
      }
    })
  }

  const rowHint = (row: Pick<GanttRow, 'taskTitle' | 'sessionId'>) =>
    row.sessionId && repeatedTitles.has(row.taskTitle.trim().toLowerCase()) ? (
      <span className="shrink-0 font-mono text-[10px] opacity-75" title={row.sessionId}>
        …{row.sessionId.slice(-5)}
      </span>
    ) : null

  const attachableRows = useMemo(() => {
    const q = taskQuery.trim().toLowerCase()
    return rows.filter(
      (r) =>
        !q ||
        [r.taskTitle, r.projectName, r.tagName ?? '', r.tool ?? '', r.sessionId ?? ''].some((value) =>
          value.toLowerCase().includes(q)
        )
    )
  }, [rows, taskQuery])

  const attachedRowIdSet = useMemo(() => new Set(attachedRows.map((r) => r.rowId)), [attachedRows])
  const totalAttached = attachedRows.length + attachedEvents.length

  const handleComposerPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const cd = e.clipboardData
    if (!cd) return
    const targetThreadId = draftsRef.current.thread?.id ?? null
    const targetKey = getThreadQueueKey(targetThreadId)
    const itemImageFiles: File[] = []
    let hadNonImageFiles = false
    for (const item of Array.from(cd.items ?? [])) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (!file) continue
      if (isImageFileCandidate(file) || item.type.startsWith('image/')) {
        itemImageFiles.push(file)
      } else {
        hadNonImageFiles = true
      }
    }
    const imageFiles =
      itemImageFiles.length > 0
        ? itemImageFiles
        : Array.from(cd.files ?? []).filter((file) => {
            if (isImageFileCandidate(file)) return true
            hadNonImageFiles = true
            return false
          })

    if (imageFiles.length > 0) {
      e.preventDefault()
      onIngestFiles(imageFiles, targetKey, hadNonImageFiles)
      return
    }

    if (Array.from(cd.types ?? []).includes('Files')) {
      const plainText = cd.getData('text/plain')
      const selStart = e.currentTarget.selectionStart ?? inputTextRef.current.length
      const selEnd = e.currentTarget.selectionEnd ?? inputTextRef.current.length
      e.preventDefault()
      const restorePlainText = () => {
        if (!plainText || (draftsRef.current.thread?.id ?? null) !== targetThreadId) return
        const current = inputTextRef.current
        const start = Math.min(selStart, current.length)
        const end = Math.min(selEnd, current.length)
        const nextText = `${current.slice(0, start)}${plainText}${current.slice(end)}`
        applyDraftAction({ type: 'edit', text: nextText })
        setSlashDismissed(false)
        setSlashCursor(0)
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            const el = textareaRef.current
            if (!el) return
            const caret = start + plainText.length
            el.focus({ preventScroll: true })
            el.setSelectionRange(caret, caret)
          })
        }
      }
      void onReadClipboardImages(targetKey, hadNonImageFiles).then(
        (handled) => {
          if (!handled) restorePlainText()
        },
        () => {
          restorePlainText()
        }
      )
    }
  }

  const handleComposerDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
    e.preventDefault()
    dragDepthRef.current += 1
    setIsDraggingOver(true)
  }

  const handleComposerDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!isDraggingOver) setIsDraggingOver(true)
  }

  const handleComposerDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDraggingOver(false)
  }

  const handleComposerDrop = (e: React.DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0
    setIsDraggingOver(false)
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (files.length === 0) return
    e.preventDefault()
    onIngestFiles(files, getThreadQueueKey(draftsRef.current.thread?.id ?? null))
  }

  return (
    <div data-guide-composer={visible && !activeThreadId ? '' : undefined} className="rounded-xl">
      {/* Optional @ Task Pin Bar + Long-Term Memory Status Pill */}
      <div
        ref={pickerRef}
        onKeyDown={(e) => {
          if (pickerOpen && e.key === 'Escape' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            setPickerOpen(false)
            textareaRef.current?.focus()
          }
        }}
        className="@container relative mb-1.5 flex flex-wrap items-center justify-between gap-y-1"
      >
        <div className="flex items-center gap-1">
          <button
            type="button"
            aria-expanded={pickerOpen}
            onClick={() => {
              setTaskQuery('')
              setSlashDismissed(true)
              setPickerOpen((prev) => !prev)
            }}
            className={`${COMPOSER_ACTION} ${
              pickerOpen || totalAttached > 0 ? 'bg-[#EBF2FF] text-[#245BDB]' : IDLE_ACTION
            }`}
            title={t('指定重点关注的任务（模型也会按需自主调用工具读取任意会话）')}
          >
            <AtSign className="w-3.5 h-3.5" />
            <span>{t('指定任务')}</span>
            {totalAttached > 0 && <span>({totalAttached})</span>}
          </button>

          <button
            type="button"
            disabled={stagedImages.length >= MAX_STAGED_IMAGES}
            onClick={() => onPickImages()}
            aria-label={t('添加图片')}
            title={
              stagedImages.length >= MAX_STAGED_IMAGES
                ? t('单条消息最多附带 {0} 张图片', MAX_STAGED_IMAGES)
                : t('添加图片')
            }
            className={`${COMPOSER_ACTION} ${
              stagedImages.length > 0 ? 'bg-[#EBF2FF] text-[#245BDB]' : IDLE_ACTION
            }`}
          >
            <ImagePlus className="w-3.5 h-3.5" />
            <span className="@max-[395px]:sr-only">{t('添加图片')}</span>
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={sending}
            aria-pressed={Boolean(activeThreadId)}
            onClick={() => (activeThreadId ? onExitEphemeralThread() : onStartEphemeralThread())}
            title={
              activeThreadId
                ? t('结束当前临时支线并返回主会话')
                : t('开启独立临时支线（深度诊断或局部讨论不污染主会话上下文）')
            }
            className={`${COMPOSER_ACTION} ${
              activeThreadId ? 'bg-[#EBF2FF] text-[#245BDB] font-medium' : IDLE_ACTION
            }`}
          >
            <GitBranch className="w-3.5 h-3.5" />
            <span className="@max-[285px]:sr-only">{t('支线')}</span>
          </button>
          <button
            type="button"
            onClick={onOpenMemoryModal}
            title={
              memoryStatus
                ? t(
                    '长期记忆与上下文：当前段 {0}，上下文约 {1}%（已压缩 {2} 次），点击查看或编辑 MEMORY.md / USER.md',
                    memoryStatus.dayBucket,
                    memoryStatus.usagePct,
                    memoryStatus.compactionCount
                  )
                : t('查看或管理主会话长期记忆')
            }
            className={`${COMPOSER_ACTION} ${
              memoryStatus && memoryStatus.usagePct >= 65 ? 'bg-[#FFF7E6] text-[#B54708]' : IDLE_ACTION
            }`}
          >
            <Brain className="w-3.5 h-3.5" />
            <span className="@max-[335px]:sr-only">{t('记忆')}</span>
            {memoryStatus && (
              <span className="font-mono text-[11px] opacity-80">{memoryStatus.usagePct}%</span>
            )}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 w-full max-h-20 overflow-y-auto overscroll-contain empty:hidden">
          {attachedRows.map((row) => (
            <span
              key={`attached-${row.rowId}`}
              title={row.taskTitle}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11.5px] bg-white border border-[#C9DCFF] text-[#1F2329] max-w-[170px]"
            >
              <AtSign className="w-3 h-3 text-[#245BDB] shrink-0" />
              <span className="truncate">{row.taskTitle}</span>
              {rowHint(row)}
              <button
                type="button"
                onClick={() => onRemoveAttachedRow?.(row.rowId)}
                aria-label={t('移除 {0}', row.taskTitle)}
                className="text-[#8F959E] hover:text-[#1F2329] cursor-pointer shrink-0"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}

          {attachedEvents.map((ev) => (
            <span
              key={`attached-ev-${ev.eventId}`}
              title={`${ev.projectName ? `[${ev.projectName}] ` : ''}${ev.title} · ${ev.allDay ? t('全天') : `${formatDateTimeShort(ev.startAt)}–${formatDateTimeShort(ev.endAt)}`}`}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11.5px] bg-[#F2FBF6] border border-[#BBE8CE] text-[#1F2329] max-w-[190px]"
            >
              <Calendar className="w-3 h-3 text-[#15803D] shrink-0" />
              <span className="truncate">{ev.title}</span>
              <span className="text-[10.5px] text-[#646A73] tabular-nums shrink-0">
                {ev.allDay ? t('全天') : formatDateTimeShort(ev.startAt)}
              </span>
              <button
                type="button"
                onClick={() => onRemoveAttachedEvent?.(ev.eventId)}
                aria-label={t('移除 {0}', ev.title)}
                className="text-[#8F959E] hover:text-[#1F2329] cursor-pointer shrink-0"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}

          {totalAttached >= 2 && onClearChatAttachments && (
            <button
              type="button"
              onClick={onClearChatAttachments}
              className="px-1.5 py-0.5 rounded text-[11.5px] text-[#8F959E] hover:text-[#1F2329] hover:bg-[#EAECEF] transition-colors cursor-pointer"
            >
              {t('清空')}
            </button>
          )}
        </div>

        {pickerOpen && (
          <div className="absolute bottom-full left-0 mb-1.5 w-[290px] max-w-full max-h-[240px] overflow-y-auto bg-white border border-[#DEE0E3] rounded-xl shadow-lg p-1.5 z-30">
            <input
              autoFocus
              value={taskQuery}
              aria-label={t('搜索要引用的任务')}
              placeholder={t('搜索任务、项目、工具或会话 ID（最多 {0} 项）', maxAttachments)}
              onChange={(e) => setTaskQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                if (e.key === 'Enter' && attachableRows.length === 1) {
                  e.preventDefault()
                  onToggleAttachRow?.(attachableRows[0])
                  setPickerOpen(false)
                  textareaRef.current?.focus()
                }
              }}
              className="w-full px-2 py-1.5 text-[12.5px] border-b border-[#F2F4F7] mb-1 outline-none focus:border-[#3370FF]"
            />
            {attachableRows.length === 0 ? (
              <div className="px-2 py-3 text-center text-[12px] text-[#8F959E]">
                {taskQuery.trim() ? t('没有匹配的任务') : t('当前看板暂无任务')}
              </div>
            ) : (
              attachableRows.map((row) => {
                const selected = attachedRowIdSet.has(row.rowId)
                const statusMeta = STATUS_META[row.status]
                const toolMeta = row.tool ? TOOL_META[row.tool] : null
                return (
                  <button
                    key={`pick-${row.rowId}`}
                    type="button"
                    aria-pressed={selected}
                    disabled={!selected && totalAttached >= maxAttachments}
                    onClick={() => onToggleAttachRow?.(row)}
                    className={`w-full text-left px-2 py-1.5 rounded-lg text-[12.5px] flex items-center justify-between gap-2 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                      selected
                        ? 'bg-[#EBF2FF] text-[#245BDB]'
                        : 'hover:bg-[#F5F6F7] text-[#1F2329]'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1 font-medium">
                        <span className="truncate">{row.taskTitle}</span>
                        {rowHint(row)}
                      </div>
                      <div className="text-[11px] text-[#8F959E] truncate">
                        {row.plannedBlocks.length > 0 &&
                          `${formatDateTimeShort(row.plannedBlocks[0].startAt)} · `}
                        {t('{0} · {1} 轮', row.projectName || t('未关联项目'), row.turns.length)}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {toolMeta && (
                        <span
                          className="px-1 rounded text-[10.5px] font-medium"
                          style={{ backgroundColor: toolMeta.bg, color: toolMeta.text }}
                        >
                          {toolMeta.shortLabel}
                        </span>
                      )}
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: statusMeta.dot }}
                        title={statusMeta.label}
                      />
                    </div>
                  </button>
                )
              })
            )}
          </div>
        )}
      </div>

      <div
        onDragEnter={handleComposerDragEnter}
        onDragOver={handleComposerDragOver}
        onDragLeave={handleComposerDragLeave}
        onDrop={handleComposerDrop}
        className={`@container relative border rounded-xl px-3 pt-2.5 pb-2 transition-colors ${
          isDraggingOver
            ? 'border-dashed border-[#3370FF] bg-[#F5F8FF]'
            : 'border-[#DEE0E3] focus-within:border-[#3370FF] bg-white'
        }`}
      >
        {isDraggingOver && (
          <div className="pointer-events-none absolute inset-0 rounded-xl bg-[#F5F8FF]/85 flex items-center justify-center z-30">
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white border border-[#C9DCFF] text-[12.5px] font-medium text-[#245BDB] shadow-xs">
              <ImagePlus className="w-3.5 h-3.5" />
              {t('松开以添加图片')}
            </span>
          </div>
        )}

        {stagedImages.length > 0 && (
          <div className="mb-2 space-y-1.5">
            <div className="flex flex-wrap gap-1.5">
              {stagedImages.map((img) => {
                const safeSrc = isSafeDataUrl(img.previewDataUrl) ? img.previewDataUrl : null
                return (
                  <div
                    key={img.storageName}
                    title={`${img.name} · ${formatImageSize(img.sizeBytes)}`}
                    className="relative size-14 @max-[260px]:size-11 rounded-md overflow-hidden border border-[#DEE0E3] bg-[#FAFBFD] shrink-0"
                  >
                    {safeSrc ? (
                      <button
                        type="button"
                        onClick={() => onOpenImage(img)}
                        aria-label={t('查看原图')}
                        className="w-full h-full block cursor-pointer"
                      >
                        <img src={safeSrc} alt={img.name} className="w-full h-full object-cover" />
                      </button>
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-[#8F959E]">
                        <ImageOff className="w-4 h-4" />
                      </div>
                    )}
                    <button
                      type="button"
                      onClick={() => onRemoveStagedImage(img.storageName)}
                      aria-label={t('移除 {0}', img.name)}
                      className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/65 hover:bg-black/85 text-white flex items-center justify-center cursor-pointer transition-colors"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  </div>
                )
              })}
            </div>
            {isPathOnlyImageProvider(selectedProviderId) && (
              <div className="text-[11.5px] text-[#9A6700] bg-[#FFFAEB] border border-[#FEEFC6] rounded-md px-2 py-1 leading-snug">
                {t('当前本地 CLI 不支持原生图片输入，将仅附带本地图片路径供其参考')}
              </div>
            )}
          </div>
        )}

        {/* Slash Command Skill Autocomplete Popover */}
        {slashMatch && (
          <div className="absolute left-0 right-0 bottom-[calc(100%+6px)] bg-white border border-[#DEE0E3] rounded-xl shadow-lg p-1.5 z-40">
            <div className="px-2 py-1 flex items-center justify-between text-[11.5px] text-[#8F959E] border-b border-[#F2F4F7] mb-1">
              <span>{t('可用 Skill（平时模型也会按需自动调用）')}</span>
              <span className="font-mono text-[11px]">{t('↑↓ · Tab 补全 · Enter 确认')}</span>
            </div>
            <div
              ref={slashListRef}
              className="space-y-0.5 max-h-[32vh] overflow-y-auto overscroll-contain"
            >
              {slashMatch.map((item, idx) => {
                const Icon = item.icon
                const isActive = idx === slashCursor
                return (
                  <button
                    key={item.id}
                    type="button"
                    onMouseEnter={() => setSlashCursor(idx)}
                    disabled={item.immediate && sending}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applySlashCompletion(displaySlash(item), item.immediate)}
                    className={`w-full text-left px-2.5 py-2 rounded-lg flex items-start gap-2.5 transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-[#EBF2FF] text-[#245BDB]'
                        : 'hover:bg-[#F5F6F7] text-[#1F2329]'
                    }`}
                  >
                    <Icon
                      className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                        isActive ? 'text-[#245BDB]' : 'text-[#646A73]'
                      }`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 text-[13px]">
                        <span className="font-mono font-semibold">{displaySlash(item)}</span>
                        <span
                          className={`text-[11.5px] ${
                            isActive ? 'text-[#245BDB]/80' : 'text-[#8F959E]'
                          }`}
                        >
                          {t(item.label)}
                        </span>
                      </div>
                      <div className="text-[11.5px] text-[#646A73] truncate mt-0.5">
                        {t(item.description)}
                      </div>
                    </div>
                  </button>
                )
              })}
            </div>
          </div>
        )}

        <textarea
          ref={textareaRef}
          aria-label={t('主会话消息')}
          rows={2}
          onBlur={() => setSlashDismissed(true)}
          onFocus={() => setSlashDismissed(false)}
          value={inputText}
          onChange={(e) => {
            applyDraftAction({ type: 'edit', text: e.target.value })
            setSlashDismissed(false)
            setSlashCursor(0)
          }}
          onPaste={handleComposerPaste}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
            if (slashMatch && slashMatch.length > 0) {
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                setSlashCursor((prev) => (prev + 1) % slashMatch.length)
                return
              }
              if (e.key === 'ArrowUp') {
                e.preventDefault()
                setSlashCursor((prev) => (prev - 1 + slashMatch.length) % slashMatch.length)
                return
              }
              if ((e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey && !e.altKey) {
                e.preventDefault()
                const picked = slashMatch[slashCursor] ?? slashMatch[0]
                if (picked && !e.repeat) {
                  applySlashCompletion(displaySlash(picked), e.key === 'Enter' && picked.immediate)
                }
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                setSlashDismissed(true)
                return
              }
            }

            if (
              e.key === 'ArrowUp' &&
              !inputText &&
              !e.metaKey &&
              !e.shiftKey &&
              !e.altKey &&
              !e.ctrlKey
            ) {
              const previous = getPreviousUserMessage()
              if (previous) {
                e.preventDefault()
                editDraft(previous)
              }
            } else if (e.key === 'Escape' && voiceState !== 'idle') {
              e.preventDefault()
              if (!e.repeat) void handleToggleVoiceInput()
            } else if (e.key === 'Escape' && sending) {
              e.preventDefault()
              if (!e.repeat) onCancel()
            } else if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
              e.preventDefault()
              if (!e.repeat) {
                if (sending) onEnqueueComposer()
                else onSendComposer()
              }
            }
          }}
          placeholder={
            sending
              ? t('正在回答，按 Enter 加入排队…')
              : t('输入消息，/ 选择技能')
          }
          title={t('Enter 发送 · Shift + Enter 换行 · 空白时按 ↑ 编辑上次提问')}
          className="chat-composer w-full bg-transparent text-[14px] text-[#1F2329] placeholder:text-[#8F959E] outline-none resize-none leading-[1.55]"
        />

        <div className="mt-1.5 flex items-center justify-between gap-2">
          {/* OpenChamber-style Model + Reasoning Effort Picker */}
          <div className="flex items-center gap-0.5 min-w-0">
            <LlmModelPickerPopover
              providers={llmProviders}
              agentOptions={agentOptions}
              selectedProviderId={selectedProviderId}
              selectedModel={apiModel}
              onSelect={onSelectModel}
              onAddProvider={onOpenSettings}
            />
            <LlmEffortPickerPopover
              agentOptions={agentOptions}
              selectedProviderId={selectedProviderId}
              selectedModel={apiModel}
              selectedEffort={apiEffort}
              shortcutEnabled={visible && !tabHidden}
              onSelect={onSelectEffort}
            />
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {voiceState !== 'idle' && (
              <span role="status" className="@max-[340px]:sr-only inline-flex items-center gap-1 text-[11.5px] text-[#D92D20] font-medium select-none">
                <span className="w-1.5 h-1.5 rounded-full bg-[#D92D20] animate-pulse" />
                {voiceState === 'starting' ? t('启动语音…') : t('聆听中…')}
              </span>
            )}
            <button
              type="button"
              onClick={() => void handleToggleVoiceInput()}
              aria-label={voiceState === 'idle' ? t('语音输入') : t('停止语音输入')}
              aria-pressed={voiceState !== 'idle'}
              title={
                voiceState === 'idle'
                  ? t('语音输入（macOS 原生识别）')
                  : t('点击停止语音输入 (Esc)')
              }
              className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors shrink-0 cursor-pointer ${
                voiceState !== 'idle'
                  ? 'bg-[#FEE4E2] text-[#D92D20] ring-2 ring-[#D92D20]/20 hover:bg-[#FECDCA]'
                  : 'text-[#8F959E] hover:text-[#1F2329] hover:bg-[#F2F3F5]'
              }`}
            >
              {voiceState === 'starting' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Mic className="w-4 h-4" />
              )}
            </button>

            {sending ? (
              <>
                {(inputText.trim() || stagedImages.length > 0) && (
                  <button
                    type="button"
                    onClick={onEnqueueComposer}
                    aria-label={t('加入排队')}
                    title={t('加入排队 (Enter)')}
                    className="h-7 px-2.5 @max-[285px]:px-2 rounded-full bg-[#1F2329] hover:bg-[#3370FF] text-white text-[12px] font-medium inline-flex items-center gap-1 transition-colors shrink-0 cursor-pointer"
                  >
                    <ArrowUp className="w-3 h-3" />
                    <span className="@max-[285px]:sr-only">{t('加入排队')}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={onCancel}
                  aria-label={t('停止生成')}
                  title={t('停止当前请求 (Esc)')}
                  className="w-7 h-7 rounded-full bg-[#E53935] hover:bg-[#C62828] text-white flex items-center justify-center transition-colors shrink-0 cursor-pointer"
                >
                  <Square className="w-3 h-3 fill-current" />
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={!inputText.trim() && stagedImages.length === 0}
                onClick={() => onSendComposer()}
                aria-label={t('发送消息')}
                className="w-7 h-7 rounded-full bg-[#1F2329] hover:bg-[#3370FF] disabled:bg-[#D0D3D8] text-white flex items-center justify-center transition-colors shrink-0 cursor-pointer"
              >
                <ArrowUp className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
})
