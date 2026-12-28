import { memo, useEffect, useState } from 'react'
import {
  ArrowUp,
  ArrowUpRight,
  AtSign,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Image as ImageIcon,
  ImageOff,
  Loader2,
  Play,
  Sparkles,
  Undo2,
  Wrench,
  X,
  XCircle,
  Zap
} from 'lucide-react'
import { getLocale, t } from '../../../shared/i18n'
import { pad2 } from '../../../shared/format'
import { CHAT_SKILLS } from '../../../shared/chat-commands'
import type {
  GanttRow,
  TaskChatImageAttachment,
  TaskChatMessage,
  TaskChatToolStep
} from '../../../shared/types'
import type { ThreadQueueState } from '../utils/chat-queue'
import { formatDateTimeShort } from '../utils/gantt-math'
import { TOOL_META } from '../utils/ui-tokens'
import { MarkdownContent, STREAMDOWN_CLASS_NAME } from './MarkdownRenderer'
import { formatImageSize, isSafeDataUrl } from './TaskChatComposer'

export interface TaskChatQueueStripProps {
  queue: ThreadQueueState
  sending: boolean
  onResume: () => void
  onClear: () => void
  onMoveUp: (id: string) => void
  onEdit: (id: string) => void
  onSendNow: (id: string) => void
  onRemove: (id: string) => void
}

export const TaskChatQueueStrip = memo(function TaskChatQueueStrip({
  queue,
  sending,
  onResume,
  onClear,
  onMoveUp,
  onEdit,
  onSendNow,
  onRemove
}: TaskChatQueueStripProps) {
  if (queue.items.length === 0) return null
  const count = queue.items.length

  return (
    <div
      className={`mb-2 rounded-xl border overflow-hidden ${
        queue.paused
          ? 'border-[#FEDF89] bg-[#FFFCF5]'
          : 'border-[#D4E4FF] bg-[#F5F8FF]'
      }`}
    >
      <div
        className={`px-2.5 py-1.5 flex items-center justify-between gap-2 text-[12px] border-b ${
          queue.paused
            ? 'border-[#FEEFC6] text-[#B54708]'
            : 'border-[#E2ECFF] text-[#245BDB]'
        }`}
      >
        <span className="inline-flex items-center gap-1.5 font-medium min-w-0">
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              queue.paused ? 'bg-[#F59E0B]' : 'bg-[#245BDB]'
            }`}
          />
          <span className="truncate">
            {queue.paused ? t('排队已暂停 ({0})', count) : t('排队中 ({0})', count)}
          </span>
        </span>
        <div className="flex items-center gap-1 shrink-0">
          {queue.paused && !sending && (
            <button
              type="button"
              onClick={onResume}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-[#245BDB] hover:bg-[#1D4ED8] text-white text-[11.5px] font-medium transition-colors cursor-pointer"
            >
              <Play className="w-2.5 h-2.5 fill-current" />
              <span>{t('继续排队')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClear}
            className="px-1.5 py-0.5 rounded text-[11.5px] text-[#646A73] hover:text-[#1F2329] hover:bg-white/70 transition-colors cursor-pointer"
          >
            {t('清空')}
          </button>
        </div>
      </div>

      <div className="max-h-[168px] overflow-y-auto divide-y divide-[#EBEDF0]/70">
        {queue.items.map((item, idx) => {
          const pinCount = item.attachedRows.length + item.attachedEvents.length
          const preview = item.text.trim()
            ? item.text.trim().replace(/\s+/g, ' ')
            : t('（图片消息 · {0} 张）', item.attachedImages.length)
          return (
            <div
              key={item.id}
              className="px-2.5 py-1.5 flex items-center gap-1.5 text-[12.5px] bg-white/75"
            >
              <span className="text-[11px] font-mono text-[#8F959E] shrink-0 tabular-nums">
                {idx + 1}.
              </span>
              {item.attachedImages.length > 0 && (
                <span className="inline-flex items-center gap-0.5 px-1 py-0 rounded bg-[#F2F4F7] text-[#4E5969] text-[10.5px] font-medium shrink-0 tabular-nums">
                  <ImageIcon className="w-3 h-3" />
                  <span>{item.attachedImages.length}</span>
                </span>
              )}
              {pinCount > 0 && (
                <span className="inline-flex items-center gap-0.5 px-1 py-0 rounded bg-[#EBF2FF] text-[#245BDB] text-[10.5px] font-medium shrink-0 tabular-nums">
                  <AtSign className="w-3 h-3" />
                  <span>{pinCount}</span>
                </span>
              )}
              <span className="flex-1 min-w-0 truncate text-[#1F2329]" title={preview}>
                {preview}
              </span>
              <div className="flex items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => onMoveUp(item.id)}
                  aria-label={t('上移')}
                  title={t('上移')}
                  className="p-0.5 rounded text-[#646A73] hover:text-[#1F2329] hover:bg-[#EAECEF] disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ArrowUp className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => onEdit(item.id)}
                  className="px-1.5 py-0.5 rounded text-[11px] text-[#646A73] hover:text-[#245BDB] hover:bg-[#EBF2FF] transition-colors cursor-pointer"
                >
                  {t('编辑')}
                </button>
                {queue.paused && !sending && (
                  <button
                    type="button"
                    onClick={() => onSendNow(item.id)}
                    className="px-1.5 py-0.5 rounded text-[11px] font-medium text-[#245BDB] hover:bg-[#EBF2FF] transition-colors cursor-pointer"
                  >
                    {t('立即发送')}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onRemove(item.id)}
                  aria-label={t('移除')}
                  title={t('移除')}
                  className="p-0.5 rounded text-[#8F959E] hover:text-[#B42318] hover:bg-[#FEF3F2] transition-colors cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
})

export const ChatImageLightbox = memo(function ChatImageLightbox({
  image,
  onClose
}: {
  image: TaskChatImageAttachment | null
  onClose: () => void
}) {
  const [fullDataUrl, setFullDataUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!image) {
      setFullDataUrl(null)
      setLoading(false)
      return
    }
    let cancelled = false
    setFullDataUrl(null)
    setLoading(true)
    void (window.api.getTaskChatImageDataUrl?.(image.storageName) ?? Promise.resolve(null))
      .then((url) => {
        if (cancelled) return
        setFullDataUrl(isSafeDataUrl(url) ? url : null)
      })
      .catch(() => {
        if (!cancelled) setFullDataUrl(null)
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [image])

  if (!image) return null
  const displaySrc = fullDataUrl ?? (isSafeDataUrl(image.previewDataUrl) ? image.previewDataUrl : null)

  return (
    <dialog
      ref={(node) => {
        if (node && !node.open) node.showModal()
      }}
      aria-label={t('查看原图')}
      className="fixed inset-0 w-full h-full max-w-none max-h-none m-0 border-0 backdrop:bg-transparent bg-black/75 backdrop-blur-[2px] flex items-center justify-center p-6 select-text"
      onCancel={(e) => {
        e.preventDefault()
        onClose()
      }}
      onClick={onClose}
    >
      <div
        className="relative max-w-[92vw] max-h-[88vh] flex flex-col items-center gap-2.5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="w-full flex items-center justify-between gap-4 text-white text-xs">
          <div className="min-w-0 truncate">
            <span className="font-medium">{image.name}</span>
            {image.width && image.height && (
              <span className="ml-2 text-white/70 font-mono text-[11px]">
                {image.width}×{image.height}
              </span>
            )}
            <span className="ml-2 text-white/60 text-[11px]">{formatImageSize(image.sizeBytes)}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('关闭预览')}
            className="p-1.5 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="rounded-xl overflow-hidden bg-black/40 border border-white/15 min-w-[200px] min-h-[120px] flex items-center justify-center">
          {displaySrc ? (
            <img
              src={displaySrc}
              alt={image.name}
              className="max-w-[90vw] max-h-[78vh] object-contain"
            />
          ) : loading ? (
            <div className="px-8 py-10 flex items-center gap-2 text-white/80 text-xs">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>{t('正在加载图片…')}</span>
            </div>
          ) : (
            <div className="px-8 py-10 flex flex-col items-center gap-2 text-white/70 text-xs">
              <ImageOff className="w-6 h-6" />
              <span>{t('图片文件不可用')}</span>
            </div>
          )}
        </div>
      </div>
    </dialog>
  )
})

export const STARTER_PROMPTS: ReadonlyArray<{ text: string; skill: keyof typeof CHAT_SKILLS }> = [
  {
    skill: 'summary',
    get text() { return t('做一份今日参谋长简报：最需我介入的反问/待验收项、实质进展和排期诊断') }
  },
  {
    skill: 'planning',
    get text() { return t('结合明天日历空档和当前未闭环任务，帮我做一份不过载的时间盒排期和延后清单') }
  },
  {
    skill: 'breakdown',
    get text() { return t('帮我把当前卡住或体量过大的需求拆成可并行的 AI 任务和人类验收节点') }
  }
]

function formatChatTimestamp(ts: number): string {
  const d = new Date(ts)
  const now = new Date()
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`

  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startOfMsg = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const diffDays = Math.round((startOfToday - startOfMsg) / 86_400_000)

  if (diffDays === 0) return hm
  if (diffDays === 1) return t('昨天 {0}', hm)
  return `${d.toLocaleDateString(getLocale(), { month: 'numeric', day: 'numeric' })} ${hm}`
}

const ToolTraceBadge = memo(function ToolTraceBadge({ steps }: { steps: TaskChatToolStep[] }) {
  const [expanded, setExpanded] = useState(false)
  if (steps.length === 0) return null

  return (
    <div className="rounded-lg border border-[#E5E7EB] bg-white/80 text-[12px] overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="w-full px-2.5 py-1.5 flex items-center justify-between gap-2 text-[#646A73] hover:text-[#1F2329] hover:bg-[#FAFBFD] transition-colors cursor-pointer"
      >
        <span className="inline-flex items-center gap-1.5 min-w-0">
          <Wrench className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />
          <span className="truncate font-medium">
            {t('已调用 {0} 次本地工具', steps.length)}
          </span>
        </span>
        {expanded ? (
          <ChevronDown className="w-3.5 h-3.5 shrink-0" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5 shrink-0" />
        )}
      </button>

      {expanded && (
        <div className="px-2.5 pb-2 pt-1 border-t border-[#F0F1F4] space-y-1">
          {steps.map((step, idx) => (
            <div key={`${step.name}-${idx}`} className="flex items-center gap-1.5 text-[#4E5969]">
              {step.ok ? (
                <CheckCircle2 className="w-3.5 h-3.5 text-[#22A06B] shrink-0" />
              ) : (
                <XCircle className="w-3.5 h-3.5 text-[#E53935] shrink-0" />
              )}
              <span className="truncate">{step.label}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
})

export interface TaskChatMessageItemProps {
  msg: TaskChatMessage
  isCopied: boolean
  isUndoing: boolean
  rowById: Map<string, GanttRow>
  repeatedTitles: Set<string>
  locale: string
  onCopy: (id: string, content: string) => void
  onUndo: (messageId: string) => void
  onSelectRowById: (rowId: string) => void
  onOpenImage?: (image: TaskChatImageAttachment) => void
}

export const TaskChatMessageItem = memo(function TaskChatMessageItem({
  msg,
  isCopied,
  isUndoing,
  rowById,
  repeatedTitles,
  locale: _locale,
  onCopy,
  onUndo,
  onSelectRowById,
  onOpenImage
}: TaskChatMessageItemProps) {
  if (msg.handoffReceipt) {
    const receipt = msg.handoffReceipt
    const isFailed = receipt.status === 'failed'
    const isComplete =
      receipt.action === 'complete' ||
      receipt.action === 'complete_keep_worktree' ||
      receipt.action === 'create_pr'
    const iconColor = isFailed ? '#DC2626' : isComplete ? '#15803D' : '#245BDB'
    const iconGlyph = isFailed ? '✕' : isComplete ? '✓' : '↪'
    const keyBadge =
      receipt.optionKey && receipt.optionKey !== 'CUSTOM' ? `${receipt.optionKey} · ` : ''
    const hasOpenableRow = Boolean(receipt.rowId && rowById.has(receipt.rowId))
    return (
      <div
        data-handoff-receipt={receipt.itemId}
        className={`rounded-lg border px-2.5 py-1.5 text-[12px] flex items-center justify-between gap-2 ${
          isFailed
            ? 'bg-[#FEF2F2] border-[#FECACA] text-[#991B1B]'
            : 'bg-[#F7F8FA] border-[#EEF0F4] text-[#646A73]'
        }`}
      >
        <div className="flex items-center gap-1.5 min-w-0 flex-1">
          <span style={{ color: iconColor }} className="font-bold shrink-0">
            {iconGlyph}
          </span>
          <span className="truncate">
            <span className="font-medium text-[#1F2329]">{receipt.taskTitle}</span>
            <span className="mx-1 text-[#C2C6CE]">·</span>
            <span>
              {keyBadge}
              {receipt.optionLabel}
            </span>
            {isFailed && receipt.error && (
              <span className="ml-1 text-[#DC2626]">({receipt.error})</span>
            )}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0 text-[11px]">
          <span className="text-[#8F959E] tabular-nums">{formatChatTimestamp(msg.createdAt)}</span>
          {hasOpenableRow && receipt.rowId && (
            <button
              type="button"
              onClick={() => onSelectRowById(receipt.rowId!)}
              className="text-[#245BDB] hover:underline font-medium cursor-pointer"
            >
              {t('打开子会话')}
            </button>
          )}
        </div>
      </div>
    )
  }

  const renderRowHint = (row: Pick<GanttRow, 'taskTitle' | 'sessionId'>) =>
    row.sessionId && repeatedTitles.has(row.taskTitle.trim().toLowerCase())
      ? <span className="shrink-0 font-mono text-[10.5px] opacity-75" title={row.sessionId}>…{row.sessionId.slice(-5)}</span>
      : null

  return (
    <div className="chat-message-item space-y-1.5">
      {msg.role === 'user' ? (
        <div className="flex flex-col items-end space-y-1">
          {msg.triggerSource && (
            <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[#EEF3FF] border border-[#D4E4FF] text-[#245BDB] text-[11.5px] font-medium">
              <Zap className="w-3 h-3 shrink-0" />
              <span>{t('自动分发 ·')} {msg.triggerSource.label || msg.triggerSource.repo}</span>
              {msg.triggerSource.url && (
                <a
                  href={msg.triggerSource.url}
                  target="_blank"
                  rel="noreferrer"
                  className="underline hover:text-[#1D4ED8]"
                >
                  {t('查看')}
                </a>
              )}
            </div>
          )}
          {((msg.attachedRowIds && msg.attachedRowIds.length > 0) ||
            (msg.attachedEvents && msg.attachedEvents.length > 0)) && (
            <div className="flex flex-wrap justify-end gap-1 max-w-[88%]">
              {msg.attachedRowIds?.map((id) => {
                const r = rowById.get(id)
                if (!r) return null
                return (
                  <span
                    key={`${msg.id}-att-${id}`}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#EBF2FF] text-[#245BDB] text-[11.5px]"
                  >
                    <AtSign className="w-3 h-3 shrink-0" />
                    <span className="truncate max-w-[180px]">{r.taskTitle}</span>
                    {renderRowHint(r)}
                  </span>
                )
              })}
              {msg.attachedEvents?.map((ev) => (
                <span
                  key={`${msg.id}-ev-${ev.eventId}`}
                  className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#ECFDF3] text-[#15803D] text-[11.5px]"
                >
                  <Calendar className="w-3 h-3 shrink-0" />
                  <span className="truncate max-w-[180px]">
                    {ev.projectName ? `[${ev.projectName}] ` : ''}
                    {ev.title}
                  </span>
                  <span className="opacity-75 text-[11px] shrink-0 tabular-nums">
                    {ev.allDay ? t('全天') : formatDateTimeShort(ev.startAt)}
                  </span>
                </span>
              ))}
            </div>
          )}
          {msg.attachedImages && msg.attachedImages.length > 0 && (
            <div className="flex flex-wrap justify-end gap-1.5 max-w-[85%]">
              {msg.attachedImages.map((img) => {
                const safeSrc = isSafeDataUrl(img.previewDataUrl) ? img.previewDataUrl : null
                if (!safeSrc) {
                  return (
                    <div
                      key={`${msg.id}-img-${img.id}`}
                      title={img.name}
                      className="w-20 h-20 rounded-xl border border-dashed border-[#D0D5DD] bg-[#FAFBFD] text-[#8F959E] flex flex-col items-center justify-center gap-1 px-1 text-center text-[10.5px] leading-tight"
                    >
                      <ImageOff className="w-4 h-4 shrink-0" />
                      <span>{t('图片文件不可用')}</span>
                    </div>
                  )
                }
                return (
                  <button
                    key={`${msg.id}-img-${img.id}`}
                    type="button"
                    onClick={() => onOpenImage?.(img)}
                    title={img.name}
                    aria-label={t('查看原图')}
                    className="w-20 h-20 rounded-xl overflow-hidden border border-[#E6E8EC] bg-white hover:border-[#3370FF] transition-colors cursor-pointer shrink-0"
                  >
                    <img
                      src={safeSrc}
                      alt={img.name}
                      className="w-full h-full object-cover"
                    />
                  </button>
                )
              })}
            </div>
          )}
          {(msg.content || !msg.attachedImages || msg.attachedImages.length === 0) && (
            <div className="chat-user-message max-w-[85%] bg-[#F2F3F5] border border-[#E6E8EC] text-[#1F2329] px-3.5 py-2.5 rounded-2xl whitespace-pre-wrap break-words text-[14px] leading-[1.6]">
              {msg.content}
            </div>
          )}
        </div>
      ) : (
        <div className="chat-response space-y-2 text-[#1F2329]">
          {msg.triggerSource && (
            <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11.5px] font-medium bg-[#ECFDF3] text-[#15803D] border border-[#BBF7D0]">
              <Zap className="w-3 h-3 shrink-0" />
              <span>{t('自动化评估排单 ·')} {msg.triggerSource.label || msg.triggerSource.repo}</span>
            </div>
          )}
          {msg.skill && msg.skill !== 'general' && (
            <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11.5px] font-medium bg-[#EBF2FF] text-[#245BDB] border border-[#D4E4FF]">
              <Sparkles className="w-3 h-3 shrink-0" />
              <span>{t(CHAT_SKILLS[msg.skill].label)}</span>
            </div>
          )}

          {msg.toolTrace && msg.toolTrace.length > 0 && (
            <ToolTraceBadge steps={msg.toolTrace} />
          )}

          <MarkdownContent mode="static" className={STREAMDOWN_CLASS_NAME}>
            {msg.content}
          </MarkdownContent>

          {msg.actions && msg.actions.length > 0 && (
            <div className="rounded-lg border border-[#EBEDF0] bg-white p-2.5 space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-[#646A73]">
                  {t('已自动执行 {0} 项日历变更', msg.actions.length)}
                </span>
                {msg.undoEntries &&
                  msg.undoEntries.length > 0 &&
                  (msg.undone ? (
                    <span className="text-[11px] text-[#8F959E] px-1.5 py-0.5 rounded bg-[#EBEDF0]">
                      {t('已撤销')}
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={isUndoing}
                      onClick={() => onUndo(msg.id)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[12px] font-medium text-[#245BDB] bg-white hover:bg-[#EBF2FF] border border-[#C9DCFF] cursor-pointer disabled:opacity-50"
                    >
                      <Undo2 className="w-3.5 h-3.5" />
                      <span>{isUndoing ? t('撤销中...') : t('撤销')}</span>
                    </button>
                  ))}
              </div>

              <div className="space-y-1">
                {msg.actions.map((act, idx) => (
                  <div
                    key={`${msg.id}-act-${idx}`}
                    className="flex items-start gap-1.5 text-[12px] text-[#4E5969]"
                  >
                    {act.ok ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-[#22A06B] shrink-0 mt-0.5" />
                    ) : (
                      <XCircle className="w-3.5 h-3.5 text-[#E53935] shrink-0 mt-0.5" />
                    )}
                    <span className={msg.undone ? 'line-through text-[#8F959E]' : ''}>
                      {act.summary}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {msg.referencedRows && msg.referencedRows.length > 0 && (
            <div className="pt-1 flex flex-wrap gap-1.5">
              {msg.referencedRows.map((ref) => {
                const toolMeta = ref.tool ? TOOL_META[ref.tool] : null
                return (
                  <button
                    key={`${msg.id}-ref-${ref.rowId}`}
                    type="button"
                    onClick={() => onSelectRowById(ref.rowId)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[12px] bg-[#FAFBFD] hover:bg-[#EBF2FF] text-[#1F2329] hover:text-[#245BDB] border border-[#E5E7EB] hover:border-[#C9DCFF] transition-colors cursor-pointer max-w-full"
                    title={t('打开 [{0}] {1}', ref.projectName || t('未关联项目'), ref.taskTitle)}
                  >
                    {toolMeta && (
                      <span
                        className="px-1 py-0 rounded text-[10.5px] font-medium shrink-0"
                        style={{
                          backgroundColor: toolMeta.bg,
                          color: toolMeta.text
                        }}
                      >
                        {toolMeta.shortLabel}
                      </span>
                    )}
                    <span className="truncate max-w-[170px]">{ref.taskTitle}</span>
                    {renderRowHint(ref)}
                    <ArrowUpRight className="w-3.5 h-3.5 shrink-0 opacity-70" />
                  </button>
                )
              })}
            </div>
          )}

          {/* Subtle action & timestamp footer */}
          <div className="pt-0.5 flex items-center gap-2 text-[11.5px] text-[#8F959E]">
            <button
              type="button"
              onClick={() => onCopy(msg.id, msg.content)}
              title={t('复制回复')}
              className="inline-flex items-center gap-1 px-1 py-0.5 rounded hover:bg-[#F2F3F5] hover:text-[#4E5969] transition-colors cursor-pointer"
            >
              {isCopied ? (
                <Check className="w-3.5 h-3.5 text-[#22A06B]" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
            </button>
            <span>{formatChatTimestamp(msg.createdAt)}</span>
          </div>
        </div>
      )}
    </div>
  )
})
