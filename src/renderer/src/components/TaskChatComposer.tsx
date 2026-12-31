import { t } from '../../../shared/i18n'
import { isMacPlatform, isWindowsPlatform } from '../../../shared/platform'
import { parseAgentProviderId } from '../../../shared/agents'
import { CHAT_CONTROLS, CHAT_SKILLS, displaySlash } from '../../../shared/chat-commands'
import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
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
  ImageOff,
  ImagePlus,
  ListTree,
  Loader2,
  Mic,
  Minimize2,
  Plus,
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
  TaskChatMemoryStatus
} from '../../../shared/types'
import { useVoiceDictation } from '../hooks/useVoiceDictation'
import { isRemoteRendererMode } from './useTaskChatImages'
import { appendChatDraft } from '../utils/chat-draft'
import { MAIN_QUEUE_KEY } from '../utils/chat-queue'
import { resolveComposerScope } from '../utils/composer-scope'
import { formatDateTimeShort } from '../utils/gantt-math'
import { STATUS_META, TOOL_META } from '../utils/ui-tokens'
import { LlmEffortPickerPopover } from './LlmEffortPickerPopover'
import { LlmModelPickerPopover } from './LlmModelPickerPopover'
import { MobileVoiceDictationBar } from './MobileVoiceDictationBar'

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
  editDraft: (text: string) => void
  appendDraft: (text: string) => void
  clearCurrentDraft: () => void
  stopVoiceDictation: (clearBase?: boolean) => void
  focusEnd: () => void
}

export interface TaskChatComposerProps {
  ref?: Ref<TaskChatComposerHandle>
  visible: boolean
  tabHidden?: boolean
  sending: boolean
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
  modelConfigLoading?: boolean
  hideAddProvider?: boolean
  memoryStatus: TaskChatMemoryStatus | null
  locale: string
  onSelectModel: (providerId: string, model: string) => void
  onSelectEffort: (effort: AgentEffortLevel) => void
  onOpenSettings: () => void
  onSendComposer: (overrideText?: string) => void
  onEnqueueComposer: () => void
  onCancel: () => void
  threadId?: string
  threadTitle?: string
  hasPendingDecision?: boolean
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
  focusedAttachmentRowId?: string | null
  focusedAttachmentEventId?: string | null
  onFocusAttachedRow?: (row: GanttRow) => void
  onFocusAttachedEvent?: (ev: AttachedCalendarEventRef) => void
  getPreviousUserMessage: () => string | null
  onError: (message: string | null) => void
}

export const TaskChatComposer = memo(function TaskChatComposer({
  ref,
  visible,
  tabHidden,
  sending,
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
  modelConfigLoading = false,
  hideAddProvider = false,
  memoryStatus,
  locale,
  onSelectModel,
  onSelectEffort,
  onOpenSettings,
  onSendComposer,
  onEnqueueComposer,
  onCancel,
  threadId,
  threadTitle,
  hasPendingDecision,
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
  focusedAttachmentRowId,
  focusedAttachmentEventId,
  onFocusAttachedRow,
  onFocusAttachedEvent,
  getPreviousUserMessage,
  onError
}: TaskChatComposerProps) {
  const [inputText, setInputText] = useState('')
  const inputTextRef = useRef(inputText)
  inputTextRef.current = inputText

  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashCursor, setSlashCursor] = useState(0)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [plusMenuOpen, setPlusMenuOpen] = useState(false)
  const [taskQuery, setTaskQuery] = useState('')
  const [isDraggingOver, setIsDraggingOver] = useState(false)
  const dragDepthRef = useRef(0)

  const mobileInputMode = isRemoteRendererMode()
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const slashListRef = useRef<HTMLDivElement>(null)
  const pickerRef = useRef<HTMLDivElement | null>(null)
  const plusMenuRef = useRef<HTMLDivElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const ensureVoiceTextareaFocus = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    if (typeof document === 'undefined' || document.activeElement !== el) {
      el.focus({ preventScroll: true })
      const end = el.value.length
      el.setSelectionRange?.(end, end)
    }
    el.scrollTop = el.scrollHeight
  }, [])

  const {
    voiceState,
    audioLevels,
    elapsedSec,
    toggleVoiceInput,
    cancelVoiceDictation,
    confirmVoiceDictation,
    stopVoiceDictation,
    notifyManualTextChange
  } = useVoiceDictation({
    getText: () => inputTextRef.current,
    setText: (next) => {
      inputTextRef.current = next
      setInputText(next)
    },
    continuous: mobileInputMode,
    onError: (msg) => onErrorRef.current(msg),
    onStart: ensureVoiceTextareaFocus,
    onReady: ensureVoiceTextareaFocus,
    onFinalized: () => textareaRef.current?.focus({ preventScroll: true }),
    onVoiceUpdate: () => {
      setSlashDismissed(true)
      const el = textareaRef.current
      if (el) el.scrollTop = el.scrollHeight
    }
  })

  const setDraftText = useCallback(
    (next: string, options?: { fromVoice?: boolean; manual?: boolean }) => {
      if (options?.manual) {
        notifyManualTextChange(next)
      } else if (!options?.fromVoice) {
        // A queue restore, clear, or triage insertion takes ownership of the draft.
        stopVoiceDictation(true)
      }
      inputTextRef.current = next
      setInputText(next)
    },
    [notifyManualTextChange, stopVoiceDictation]
  )

  const focusEnd = useCallback(() => {
    if (typeof requestAnimationFrame !== 'function') {
      const el = textareaRef.current
      if (!el) return
      el.focus({ preventScroll: true })
      const end = el.value.length
      el.setSelectionRange(end, end)
      el.scrollTop = el.scrollHeight
      return
    }
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (!el) return
      el.focus({ preventScroll: true })
      const end = el.value.length
      el.setSelectionRange(end, end)
      el.scrollTop = el.scrollHeight
    })
  }, [])

  const editDraft = useCallback((text: string) => {
    setDraftText(text)
    setSlashDismissed(true)
    const field = textareaRef.current
    if (!field || !visibleRef.current) return
    field.focus({ preventScroll: true })
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => field.setSelectionRange(text.length, text.length))
    }
  }, [setDraftText])

  const appendDraft = useCallback((text: string) => {
    setDraftText(appendChatDraft(inputTextRef.current, text))
    setSlashDismissed(true)
  }, [setDraftText])

  const clearCurrentDraft = useCallback(() => {
    setDraftText('')
    setSlashDismissed(false)
    setPickerOpen(false)
    textareaRef.current?.focus({ preventScroll: true })
  }, [setDraftText])

  useImperativeHandle(ref, () => ({
    getDraftText: () => inputTextRef.current,
    editDraft,
    appendDraft,
    clearCurrentDraft,
    stopVoiceDictation,
    focusEnd
  }), [appendDraft, clearCurrentDraft, editDraft, focusEnd, stopVoiceDictation])

  const submitPrimary = useCallback(() => {
    if (voiceState !== 'idle') stopVoiceDictation(true)
    if (sending) onEnqueueComposer()
    else onSendComposer()
  }, [onEnqueueComposer, onSendComposer, sending, stopVoiceDictation, voiceState])

  // Close task picker or mobile '+' menu on outside click
  useEffect(() => {
    if (!pickerOpen && !plusMenuOpen) return
    const handleClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (pickerOpen && pickerRef.current && !pickerRef.current.contains(target)) {
        setPickerOpen(false)
      }
      if (plusMenuOpen && plusMenuRef.current && !plusMenuRef.current.contains(target)) {
        setPlusMenuOpen(false)
      }
    }
    window.addEventListener('mousedown', handleClick)
    return () => window.removeEventListener('mousedown', handleClick)
  }, [pickerOpen, plusMenuOpen])

  useEffect(() => {
    if (!visible) {
      setPickerOpen(false)
      setSlashDismissed(true)
      stopVoiceDictation(true)
    }
  }, [stopVoiceDictation, visible])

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
    const container = slashListRef.current
    const item = container?.children[slashCursor] as HTMLElement | undefined
    if (!container || !item) return
    const itemTop = item.offsetTop
    const itemBottom = itemTop + item.offsetHeight
    if (itemTop < container.scrollTop) {
      container.scrollTop = itemTop
    } else if (itemBottom > container.scrollTop + container.clientHeight) {
      container.scrollTop = Math.max(0, itemBottom - container.clientHeight)
    }
  }, [slashCursor, slashMatch])

  const applySlashCompletion = (slash: string, immediate?: boolean) => {
    if (immediate && !sending) {
      onSendComposer(slash)
      return
    }
    setDraftText(`${slash} `)
    setSlashDismissed(false)
    setSlashCursor(0)
    requestAnimationFrame(() => {
      const el = textareaRef.current
      if (el) {
        el.focus({ preventScroll: true })
        const pos = slash.length + 1
        el.setSelectionRange(pos, pos)
      }
    })
  }

  const rowHint = useCallback((row: Pick<GanttRow, 'taskTitle' | 'sessionId'>) =>
    row.sessionId && repeatedTitles.has(row.taskTitle.trim().toLowerCase()) ? (
      <span className="shrink-0 font-mono text-[10px] opacity-75" title={row.sessionId}>
        …{row.sessionId.slice(-5)}
      </span>
    ) : null, [repeatedTitles])

  const attachableRows = useMemo(() => {
    const q = taskQuery.trim().toLowerCase()
    if (!pickerOpen || !q) return rows
    return rows.filter(r =>
      [r.taskTitle, r.projectName, r.tagName, r.tool, r.tool && TOOL_META[r.tool]?.shortLabel,
        r.sessionId, r.rowId, ...r.plannedBlocks.map(block => block.eventId)]
        .some(value => value?.toLowerCase().includes(q))
    )
  }, [rows, taskQuery, pickerOpen])

  const focusedRowEventIds = useMemo(() => {
    const ids = new Set<string>()
    if (focusedAttachmentEventId) ids.add(focusedAttachmentEventId)
    if (focusedAttachmentRowId) {
      const matched = rows.find((r) => r.rowId === focusedAttachmentRowId)
      if (matched) {
        for (const block of matched.plannedBlocks) ids.add(block.eventId)
      }
    }
    return ids
  }, [focusedAttachmentEventId, focusedAttachmentRowId, rows])

  const attachedRowIdSet = useMemo(() => new Set(attachedRows.map((r) => r.rowId)), [attachedRows])
  const totalAttached = attachedRows.length + attachedEvents.length

  const handleComposerPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const cd = e.clipboardData
    if (!cd) return
    const targetKey = MAIN_QUEUE_KEY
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
        if (!plainText) return
        const current = inputTextRef.current
        const start = Math.min(selStart, current.length)
        const end = Math.min(selEnd, current.length)
        const nextText = `${current.slice(0, start)}${plainText}${current.slice(end)}`
        setDraftText(nextText)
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
    onIngestFiles(files, MAIN_QUEUE_KEY)
  }

  // Text and voice deltas do not change the attachment picker or context meter.
  const attachmentBar = useMemo(() => (
      <div
        ref={pickerRef}
        onKeyDown={(e) => {
          if (pickerOpen && e.key === 'Escape' && !e.nativeEvent.isComposing) {
            e.preventDefault()
            setPickerOpen(false)
            textareaRef.current?.focus()
          }
        }}
        className={`@container relative flex flex-wrap items-center justify-between gap-y-1 ${
          mobileInputMode ? (totalAttached > 0 || pickerOpen ? 'mb-1.5' : '') : 'mb-1.5'
        }`}
      >
        {!mobileInputMode && (
          <>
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
          </>
        )}

        <div className="flex flex-wrap items-center gap-1.5 w-full max-h-20 overflow-y-auto overscroll-contain empty:hidden">
          {attachedRows.map((row) => {
            const isFocused =
              row.rowId === focusedAttachmentRowId ||
              row.plannedBlocks.some((b) => focusedRowEventIds.has(b.eventId))
            const label = (
              <>
                <AtSign className="w-3 h-3 text-[#245BDB] shrink-0" />
                <span className="truncate">{row.taskTitle}</span>
                {rowHint(row)}
              </>
            )
            return (
              <span
                key={`attached-${row.rowId}`}
                data-attached-row-chip={row.rowId}
                data-attachment-focused={isFocused || undefined}
                title={
                  onFocusAttachedRow
                    ? `${row.taskTitle} · ${t('点击定位到左侧视图与待决策')}`
                    : row.taskTitle
                }
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11.5px] max-w-[170px] transition-colors border ${
                  isFocused
                    ? 'bg-[#EBF2FF] border-[#245BDB] text-[#1F2329] font-medium ring-1 ring-[#245BDB]/20'
                    : 'bg-white border-[#C9DCFF] text-[#1F2329]'
                }`}
              >
                {onFocusAttachedRow ? (
                  <button
                    type="button"
                    aria-pressed={isFocused}
                    onClick={() => onFocusAttachedRow(row)}
                    className="inline-flex items-center gap-1 min-w-0 flex-1 text-left cursor-pointer hover:text-[#245BDB]"
                  >
                    {label}
                  </button>
                ) : (
                  label
                )}
                <button
                  type="button"
                  onClick={() => onRemoveAttachedRow?.(row.rowId)}
                  aria-label={t('移除 {0}', row.taskTitle)}
                  className="text-[#8F959E] hover:text-[#1F2329] cursor-pointer shrink-0"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )
          })}

          {attachedEvents.map((ev) => {
            const isFocused = focusedRowEventIds.has(ev.eventId)
            const baseTitle = `${ev.projectName ? `[${ev.projectName}] ` : ''}${ev.title} · ${ev.allDay ? t('全天') : `${formatDateTimeShort(ev.startAt)}–${formatDateTimeShort(ev.endAt)}`}`
            const label = (
              <>
                <Calendar
                  className={`w-3 h-3 shrink-0 ${isFocused ? 'text-[#245BDB]' : 'text-[#15803D]'}`}
                />
                <span className="truncate">{ev.title}</span>
                <span className="text-[10.5px] text-[#646A73] tabular-nums shrink-0">
                  {ev.allDay ? t('全天') : formatDateTimeShort(ev.startAt)}
                </span>
              </>
            )
            return (
              <span
                key={`attached-ev-${ev.eventId}`}
                data-attached-event-chip={ev.eventId}
                data-attachment-focused={isFocused || undefined}
                title={
                  onFocusAttachedEvent
                    ? `${baseTitle} · ${t('点击定位到左侧视图与待决策')}`
                    : baseTitle
                }
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11.5px] max-w-[190px] transition-colors border ${
                  isFocused
                    ? 'bg-[#EBF2FF] border-[#245BDB] text-[#1F2329] font-medium ring-1 ring-[#245BDB]/20'
                    : 'bg-[#F2FBF6] border-[#BBE8CE] text-[#1F2329]'
                }`}
              >
                {onFocusAttachedEvent ? (
                  <button
                    type="button"
                    aria-pressed={isFocused}
                    onClick={() => onFocusAttachedEvent(ev)}
                    className="inline-flex items-center gap-1 min-w-0 flex-1 text-left cursor-pointer hover:text-[#245BDB]"
                  >
                    {label}
                  </button>
                ) : (
                  label
                )}
                <button
                  type="button"
                  onClick={() => onRemoveAttachedEvent?.(ev.eventId)}
                  aria-label={t('移除 {0}', ev.title)}
                  className="text-[#8F959E] hover:text-[#1F2329] cursor-pointer shrink-0"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            )
          })}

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
          <div className="absolute bottom-full left-0 mb-1.5 w-[min(360px,100%)] sm:w-[290px] max-w-full max-h-[240px] overflow-y-auto bg-white border border-[#DEE0E3] rounded-xl shadow-lg p-1.5 z-30">
            <input
              autoFocus
              value={taskQuery}
              aria-label={t('搜索要引用的任务')}
              placeholder={t('搜索任务、项目、工具或会话 ID（最多 {0} 项）', maxAttachments)}
              onChange={(e) => setTaskQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                if (e.key === 'Enter' && attachableRows.length === 1 &&
                    (totalAttached < maxAttachments || attachedRowIdSet.has(attachableRows[0].rowId))) {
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
  ), [mobileInputMode, pickerOpen, totalAttached, stagedImages.length, onPickImages, memoryStatus, onOpenMemoryModal,
    attachedRows, attachedEvents, rowHint, onRemoveAttachedRow, onRemoveAttachedEvent,
    onClearChatAttachments, focusedAttachmentRowId, focusedRowEventIds, onFocusAttachedRow,
    onFocusAttachedEvent, taskQuery, maxAttachments, attachableRows, attachedRowIdSet,
    onToggleAttachRow, locale])

  const scopeMeta = useMemo(
    () =>
      resolveComposerScope({
        threadId: threadId || 'main',
        title: threadTitle || t('全局主会话'),
        hasPendingDecision: Boolean(hasPendingDecision)
      }),
    [threadId, threadTitle, hasPendingDecision]
  )

  return (
    <div data-guide-composer={visible ? '' : undefined} className="rounded-xl">
      {(!mobileInputMode || scopeMeta.cautionApprovalIsolated) && (
        <div
          data-composer-scope-banner={scopeMeta.cautionApprovalIsolated ? 'isolated' : 'normal'}
          className={`mb-1.5 px-2.5 py-1 rounded-lg text-[11px] flex items-center justify-between gap-2 ${
            scopeMeta.cautionApprovalIsolated
              ? 'bg-amber-50 border border-amber-200 text-amber-900'
              : 'bg-[#F2F4F8] text-[#59677D]'
          }`}
        >
          <span className="truncate font-medium" title={scopeMeta.targetLabel}>
            {scopeMeta.targetLabel}
          </span>
          <span className="shrink-0 text-[10.5px] opacity-80">{scopeMeta.contextSummary}</span>
        </div>
      )}
      {attachmentBar}
      <div
        data-mobile-gpt-composer={mobileInputMode ? 'true' : undefined}
        data-voice-active={voiceState !== 'idle' ? 'true' : undefined}
        onDragEnter={handleComposerDragEnter}
        onDragOver={handleComposerDragOver}
        onDragLeave={handleComposerDragLeave}
        onDrop={handleComposerDrop}
        className={`chat-composer-box @container relative border rounded-xl px-3 pt-2.5 pb-2 transition-colors ${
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
            <div className="px-2 py-1 flex items-center justify-between gap-2 text-[11.5px] text-[#8F959E] border-b border-[#F2F4F7] mb-1">
              <span className="truncate">{t('可用 Skill（平时模型也会按需自动调用）')}</span>
              {!hideAddProvider && (
                <span className="hidden sm:inline font-mono text-[11px] shrink-0">
                  {t('↑↓ · Tab 补全 · Enter 确认')}
                </span>
              )}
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
          enterKeyHint={mobileInputMode ? 'enter' : 'send'}
          rows={2}
          onBlur={() => setSlashDismissed(true)}
          onFocus={() => setSlashDismissed(false)}
          value={inputText}
          onChange={(e) => {
            setDraftText(e.target.value, { manual: true })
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
              if ((e.key === 'Tab' || (!mobileInputMode && e.key === 'Enter')) && !e.shiftKey && !e.altKey) {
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
              if (!e.repeat) void toggleVoiceInput()
            } else if (e.key === 'Escape' && sending) {
              e.preventDefault()
              if (!e.repeat) onCancel()
            } else if (!mobileInputMode && e.key === 'Enter' && !e.shiftKey && !e.altKey) {
              e.preventDefault()
              if (!e.repeat) {
                submitPrimary()
              }
            }
          }}
          placeholder={
            sending
              ? mobileInputMode
                ? t('正在回答，可继续输入并点击加入排队…')
                : t('正在回答，按 Enter 加入排队…')
              : mobileInputMode
                ? t('问点什么，或点击话筒持续口述…')
                : t('输入消息，/ 选择技能')
          }
          title={mobileInputMode ? undefined : t('Enter 发送 · Shift + Enter 换行 · 空白时按 ↑ 编辑上次提问')}
          className="chat-composer w-full bg-transparent text-[14px] text-[#1F2329] placeholder:text-[#8F959E] outline-none resize-none leading-[1.55]"
        />

        {mobileInputMode && voiceState !== 'idle' ? (
          <MobileVoiceDictationBar
            voiceState={voiceState}
            audioLevels={audioLevels}
            elapsedSec={elapsedSec}
            canSend={Boolean(inputText.trim() || stagedImages.length > 0)}
            isQueueMode={sending}
            onCancel={() => void cancelVoiceDictation()}
            onConfirm={() => void confirmVoiceDictation()}
            onSend={submitPrimary}
          />
        ) : (
        <div className="mt-1.5 flex items-center justify-between gap-2">
          {/* OpenChamber-style Model + Reasoning Effort Picker (+ Option A mobile '+' menu) */}
          <div className="flex items-center gap-1 min-w-0">
            {mobileInputMode && (
              <div ref={plusMenuRef} className="relative shrink-0">
                <button
                  type="button"
                  data-mobile-composer-plus=""
                  aria-label={t('更多操作')}
                  aria-expanded={plusMenuOpen}
                  onClick={() => {
                    setSlashDismissed(true)
                    setPickerOpen(false)
                    setPlusMenuOpen((prev) => !prev)
                  }}
                  className="mobile-composer-plus-btn w-9 h-9 rounded-full flex items-center justify-center cursor-pointer touch-manipulation"
                >
                  <Plus className="w-4 h-4" />
                </button>
                {plusMenuOpen && (
                  <div
                    role="menu"
                    data-mobile-composer-plus-menu=""
                    className="mobile-composer-plus-menu absolute left-0 bottom-[calc(100%+10px)] z-40 w-56 rounded-2xl p-1.5 space-y-0.5 text-[13px]"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setPlusMenuOpen(false)
                        setTaskQuery('')
                        setSlashDismissed(true)
                        setPickerOpen(true)
                      }}
                      className="mobile-composer-plus-item w-full px-3 py-2.5 rounded-xl flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2">
                        <AtSign className="w-4 h-4 text-[#245BDB]" />
                        <span>{t('指定任务')}</span>
                      </span>
                      {totalAttached > 0 && (
                        <span className="text-xs font-mono opacity-75">{totalAttached}</span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={stagedImages.length >= MAX_STAGED_IMAGES}
                      onClick={() => {
                        setPlusMenuOpen(false)
                        onPickImages()
                      }}
                      className="mobile-composer-plus-item w-full px-3 py-2.5 rounded-xl flex items-center justify-between gap-2 cursor-pointer disabled:opacity-45"
                    >
                      <span className="inline-flex items-center gap-2">
                        <ImagePlus className="w-4 h-4 text-[#245BDB]" />
                        <span>{t('添加图片')}</span>
                      </span>
                      <span className="text-xs opacity-65">
                        {stagedImages.length}/{MAX_STAGED_IMAGES}
                      </span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setPlusMenuOpen(false)
                        onOpenMemoryModal()
                      }}
                      className="mobile-composer-plus-item w-full px-3 py-2.5 rounded-xl flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <span className="inline-flex items-center gap-2">
                        <Brain className="w-4 h-4 text-[#245BDB]" />
                        <span>{t('记忆')}</span>
                      </span>
                      {memoryStatus && (
                        <span className="text-xs font-mono opacity-75">{memoryStatus.usagePct}%</span>
                      )}
                    </button>
                  </div>
                )}
              </div>
            )}
            <LlmModelPickerPopover
              providers={llmProviders}
              agentOptions={agentOptions}
              selectedProviderId={selectedProviderId}
              selectedModel={apiModel}
              loading={modelConfigLoading}
              hideAddProvider={hideAddProvider}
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
            {!mobileInputMode && voiceState !== 'idle' && (
              <button
                type="button"
                role="status"
                onClick={() => void toggleVoiceInput()}
                className="@max-[340px]:sr-only inline-flex items-center gap-1 text-[11.5px] text-[#D92D20] font-medium select-none cursor-pointer"
              >
                <span className="w-1.5 h-1.5 rounded-full bg-[#D92D20] animate-pulse" />
                {voiceState === 'starting' ? t('启动语音…') : t('聆听中…')}
              </button>
            )}
            <button
              type="button"
              data-voice-state={voiceState}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void toggleVoiceInput()}
              aria-label={voiceState === 'idle' ? t('语音输入') : t('停止语音输入')}
              aria-pressed={voiceState !== 'idle'}
              title={
                voiceState === 'idle'
                  ? isMacPlatform()
                    ? t('语音输入（macOS 原生识别）')
                    : isWindowsPlatform()
                      ? t('语音输入（Windows 可使用系统听写 Win+H）')
                      : t('语音输入')
                  : t('点击停止语音输入 (Esc)')
              }
              className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors shrink-0 cursor-pointer ${
                mobileInputMode
                  ? 'mobile-composer-mic-btn'
                  : voiceState !== 'idle'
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
                    onClick={submitPrimary}
                    aria-label={t('加入排队')}
                    title={mobileInputMode ? t('加入排队') : t('加入排队 (Enter)')}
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
                onClick={submitPrimary}
                aria-label={t('发送消息')}
                className="w-7 h-7 rounded-full bg-[#1F2329] hover:bg-[#3370FF] disabled:bg-[#D0D3D8] text-white flex items-center justify-center transition-colors shrink-0 cursor-pointer"
              >
                <ArrowUp className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
        )}
      </div>
    </div>
  )
})
