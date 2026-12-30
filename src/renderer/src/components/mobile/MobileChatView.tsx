import { mobilePreviewText } from './MobileTaskSummary'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  Code2,
  Info,
  Layers,
  Lock,
  Plus,
  Search,
  MessageSquareText,
  Tag,
  Zap
} from 'lucide-react'
import { t } from '../../../../shared/i18n'
import { formatCliToolLabel } from '../../../../shared/agents'
import type {
  AttachedCalendarEventRef,
  CachedSummary,
  GanttRow,
  TagClosePreview,
  TagRecord,
  TaskChatImageAttachment,
  TriageQueueItem
} from '../../../../shared/types'
import { useTagPlan } from '../../hooks/useTagPlan'
import { deriveTagRollupStatus } from '../../../../shared/workbench'
import { ProviderBrandIcon, toolToBrandPreset } from '../ProviderBrandIcon'
import { clock, dayLabel, localDay, taskStyles, toolLabel } from './mobile-tasks'
import type { ThreadQueueState } from '../../utils/chat-queue'
import { SessionDetailDrawer } from '../SessionDetailDrawer'
import { TaskChatPanel } from '../TaskChatPanel'

const THREAD_PAGE_SIZE = 5

function useThreadPage<T>(items: T[], label: string) {
  const [page, setPage] = useState(1)
  const pages = Math.max(1, Math.ceil(items.length / THREAD_PAGE_SIZE))
  const current = Math.min(page, pages)
  // A live refresh or reading the last unread thread can remove the current page.
  useEffect(() => {
    if (page > pages) setPage(pages)
  }, [page, pages])

  return {
    items: items.slice((current - 1) * THREAD_PAGE_SIZE, current * THREAD_PAGE_SIZE),
    reset: () => setPage(1),
    controls: pages > 1 && (
      <nav className="thread-pager" aria-label={label}>
        <button type="button" disabled={current === 1} onClick={() => setPage(current - 1)}>
          {t('上一页')}
        </button>
        <span aria-live="polite">{current} / {pages}</span>
        <button type="button" disabled={current === pages} onClick={() => setPage(current + 1)}>
          {t('下一页')}
        </button>
      </nav>
    )
  }
}

export interface MobileChatViewProps {
  toolbar?: ReactNode
  mainChat: boolean
  onMainChat: (open: boolean) => void
  hostId?: string
  tags?: TagRecord[]
  activeTagId?: string | null
  onSelectTagId?: (tagId: string | null) => void
  memoryPendingCount?: number
  onOpenMemoryGovernance?: () => void
  onQuickCreate?: () => void
  draftInjection?: { text: string; nonce: number; ephemeral?: boolean } | null
  onDraftInjectionConsumed?: () => void
  onTask: (row: GanttRow) => void
  renderHeader?: (heading?: ReactNode) => ReactNode
  rows: GanttRow[]
  triageItems: TriageQueueItem[]
  attachedRows: GanttRow[]
  attachedEvents: AttachedCalendarEventRef[]
  isReadOnly?: boolean
  selectedSessionRowId: string | null
  onSelectSessionRowId: (rowId: string | null) => void
  onToggleAttachRow: (row: GanttRow) => void
  onRemoveAttachedRow: (rowId: string) => void
  onRemoveAttachedEvent: (eventId: string) => void
  onClearChatAttachments: () => void
  windowStart: number
  windowEnd: number
  nowMs: number
  onSelectRowById: (rowId: string) => void
  onOpenCalendarDate: (startAt: number, eventId: string) => void
  onRefreshTriage: () => void
  onBoardChanged: () => void
  onCalendarMutated: () => void
  onSummaryUpdated: (row: GanttRow, summary: CachedSummary) => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

export function MobileChatView({
  toolbar,
  mainChat,
  onMainChat,
  hostId,
  tags = [],
  activeTagId = null,
  onSelectTagId,
  memoryPendingCount = 0,
  onOpenMemoryGovernance,
  onQuickCreate,
  draftInjection,
  onDraftInjectionConsumed,
  onTask,
  renderHeader = (heading) => heading,
  rows,
  triageItems,
  attachedRows,
  attachedEvents,
  isReadOnly = false,
  selectedSessionRowId,
  onSelectSessionRowId,
  onToggleAttachRow,
  onRemoveAttachedRow,
  onRemoveAttachedEvent,
  onClearChatAttachments,
  windowStart,
  windowEnd,
  nowMs,
  onSelectRowById,
  onOpenCalendarDate,
  onRefreshTriage,
  onBoardChanged,
  onCalendarMutated,
  onSummaryUpdated,
  onToast
}: MobileChatViewProps) {
  const [mainPreview, setMainPreview] = useState('')
  useEffect(() => {
    if (mainChat || selectedSessionRowId) return
    let active = true
    void window.api
      .getTaskChatHistory({ limit: 1 })
      .then((history) => {
        if (active) setMainPreview(mobilePreviewText(history[history.length - 1]?.content ?? ''))
      })
      .catch(() => {
        if (active) setMainPreview('')
      })
    return () => {
      active = false
    }
  }, [hostId, mainChat, selectedSessionRowId])
  const [onlyUnread, setOnlyUnread] = useState(false)
  const storageKey = 'calcode:mobile:seen:' + hostId
  // A newly paired client has no evidence that historical messages are unread.
  // Persist only a local baseline and the last observed revision of opened threads.
  const [baseline] = useState(() => {
    try {
      const key = storageKey + ':since'
      const since = Number(localStorage.getItem(key))
      if (since > 0) return since
    } catch {
      /* The view still works without persistent storage. */
    }
    return nowMs
  })
  const [seen, setSeen] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(localStorage.getItem(storageKey) || '{}') || {}
    } catch {
      return {}
    }
  })
  const markRead = (items: GanttRow[]) => {
    setSeen((prev) => {
      const next = { ...prev }
      for (const r of items) next[r.rowId] = r.lastMessageTs ?? 0
      return next
    })
  }
  useEffect(() => {
    try {
      localStorage.setItem(storageKey + ':since', String(baseline))
      localStorage.setItem(storageKey, JSON.stringify(seen))
    } catch {
      /* Storage may be disabled. */
    }
  }, [baseline, storageKey, seen])
  const [searchQuery, setSearchQuery] = useState('')
  const [showClosedTags, setShowClosedTags] = useState(false)
  const [triageDockCollapsed, setTriageDockCollapsed] = useState(true)
  const [titleExpanded, setTitleExpanded] = useState(false)
  const [tagClosePreview, setTagClosePreview] = useState<TagClosePreview | null>(null)
  const [tagActionBusy, setTagActionBusy] = useState(false)
  const draftsRef = useRef(new Map<string, string>())
  const queuesRef = useRef(new Map<string, ThreadQueueState>())
  const imagesRef = useRef(new Map<string, TaskChatImageAttachment[]>())

  const activeTag = useMemo(
    () => (activeTagId ? (tags.find((item) => item.id === activeTagId) ?? null) : null),
    [tags, activeTagId]
  )

  const {
    plan: tagPlan, selectedStepIndices, revisionChanged, refreshPlan: refreshActiveTagPlan, clearPlan, togglePlanStep
  } = useTagPlan(activeTag?.orchestrationState === 'closed' ? undefined : activeTag?.id, true, onToast)
  useEffect(() => setTagClosePreview(null), [activeTag?.id])

  const handleConfirmTagPlan = async (action: 'discard' | 'schedule' | 'launch') => {
    if (!activeTag || !tagPlan || tagActionBusy || isReadOnly) return
    setTagActionBusy(true)
    try {
      const ids = await window.api.confirmTagPlan({
        tagId: activeTag.id,
        id: tagPlan.id,
        action,
        selectedStepIndices: action === 'discard' ? undefined : selectedStepIndices,
        idempotencyKey: `mobile-confirm:${activeTag.id}:${tagPlan.id}:${action}:${selectedStepIndices.join(',')}`
      })
      clearPlan(tagPlan.id)
      if (ids.length) {
        onCalendarMutated()
        onToast(t('已排入 {0} 项任务', ids.length), 'success')
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error')
      await refreshActiveTagPlan()
    } finally {
      setTagActionBusy(false)
    }
  }

  const handlePreviewCloseTag = async () => {
    if (!activeTag || tagActionBusy) return
    if (tagClosePreview) {
      setTagClosePreview(null)
      return
    }
    setTagActionBusy(true)
    try {
      const preview = await window.api?.previewCloseTagGoal?.(activeTag.id)
      if (preview) setTagClosePreview(preview)
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setTagActionBusy(false)
    }
  }

  const handleConfirmCloseTag = async () => {
    if (!activeTag || tagActionBusy || isReadOnly) return
    setTagActionBusy(true)
    try {
      const res = await window.api?.closeTagGoal?.({
        tagId: activeTag.id,
        cleanCleanWorktrees: true
      })
      if (!res?.ok) {
        onToast(res?.error || t('关闭目标失败'), 'error')
        return
      }
      clearPlan()
      setTagClosePreview(null)
      onBoardChanged()
      onCalendarMutated()
      onToast(t('标签目标已收口'), 'success')
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setTagActionBusy(false)
    }
  }

  useEffect(() => {
    setTitleExpanded(false)
  }, [selectedSessionRowId])

  const tagGroups = useMemo(() => {
    if (!tags.length || !onSelectTagId) return null
    const q = searchQuery.trim().toLowerCase()
    const rollupOrder: Record<string, number> = {
      error: 0,
      waiting_reply: 1,
      plan_pending: 2,
      waiting_review: 3,
      ready_to_close: 4
    }
    const entries = tags
      .filter(
        (tag) =>
          !q ||
          tag.name.toLowerCase().includes(q) ||
          (tag.goal ?? '').toLowerCase().includes(q)
      )
      .map((tag) => {
        const tagRows = rows.filter((r) => r.tagId === tag.id)
        const rollup = deriveTagRollupStatus(
          tag,
          tagRows.map((r) => ({
            status: r.status === 'answering' ? 'running' : r.status === 'error' ? 'failed' : r.status,
            runState:
              r.completion || r.status === 'completed'
                ? 'completed'
                : r.status === 'answering'
                  ? 'running'
                  : r.status === 'questioning'
                    ? 'waiting_human'
                    : r.status === 'error'
                      ? 'failed'
                      : undefined,
            closedAt: r.completion ? 1 : null
          })),
          []
        )
        const statusText =
          rollup === 'closed'
            ? t('已收口')
            : rollup === 'plan_pending'
              ? t('草案待确认')
              : rollup === 'waiting_reply'
                ? t('待答复')
                : rollup === 'error'
                  ? t('已报错')
                  : rollup === 'waiting_review'
                    ? t('待验收')
                    : rollup === 'ready_to_close'
                      ? t('待整单收口')
                      : tag.goal ? t('{0} 项', tagRows.length) : null
        const activity = tagRows.reduce(
          (latest, row) => Math.max(latest, row.lastMessageTs ?? row.startedAt ?? 0),
          Math.max(tag.updatedAt, tag.createdAt, tag.closedAt ?? 0)
        )
        return { tag, tagRows, rollup, statusText, activity }
      })
      .sort((a, b) => b.activity - a.activity || (rollupOrder[a.rollup] ?? 5) - (rollupOrder[b.rollup] ?? 5))
    if (!entries.length) return null
    // Search across both groups, with a single five-result limit.
    return {
      primary: q ? entries : entries.filter((e) => e.rollup !== 'closed'),
      closed: q ? [] : entries.filter((e) => e.rollup === 'closed')
    }
  }, [tags, rows, searchQuery, onSelectTagId])

  const selectedRow = useMemo(
    () => (selectedSessionRowId ? (rows.find((r) => r.rowId === selectedSessionRowId) ?? null) : null),
    [rows, selectedSessionRowId]
  )

  useEffect(() => {
    if (selectedRow) markRead([selectedRow])
  }, [selectedRow?.rowId, selectedRow?.lastMessageTs])
  const sessionRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const withSessions = rows.filter((r) => Boolean(r.sessionId && r.tool))
    const filtered = q
      ? withSessions.filter(
          (r) =>
            r.taskTitle.toLowerCase().includes(q) ||
            (r.projectName || '').toLowerCase().includes(q) ||
            (r.tool && formatCliToolLabel(r.tool).toLowerCase().includes(q)) ||
            (r.sessionTitle || '').toLowerCase().includes(q)
        )
      : withSessions
    return filtered.sort(
      (a, b) => (b.lastMessageTs ?? b.startedAt ?? 0) - (a.lastMessageTs ?? a.startedAt ?? 0)
    )
  }, [rows, searchQuery])

  const unread = (r: GanttRow) => (r.lastMessageTs ?? 0) > (seen[r.rowId] ?? baseline)
  const unreadCount = rows.filter((r) => r.sessionId && r.tool && unread(r)).length
  const visible = onlyUnread ? sessionRows.filter(unread) : sessionRows
  const tagPage = useThreadPage(tagGroups?.primary ?? [], t('标签主会话'))
  const closedLabel = t('已收口标签 ({0})', tagGroups?.closed.length ?? 0)
  const closedPage = useThreadPage(tagGroups?.closed ?? [], closedLabel)
  const taskPage = useThreadPage(visible, t('任务会话'))

  // If a specific task sub-session is active, render full-screen mobile sub-session drawer
  if (selectedRow) {
    return (
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {renderHeader(
          <div className="conversation-heading">
            <button
              type="button"
              onClick={() => onSelectSessionRowId(null)}
              aria-label={t('返回会话列表')}
              className="square"
            >
              <ArrowLeft size={20} />
            </button>
            <button
              type="button"
              aria-expanded={titleExpanded}
              onClick={() => setTitleExpanded(!titleExpanded)}
              className="conversation-title"
            >
              <span
                className={`block text-base leading-snug font-[650] ${titleExpanded ? 'max-h-[25vh] overflow-auto [overflow-wrap:anywhere]' : 'truncate'}`}
              >
                {selectedRow.taskTitle}
              </span>
              <span className="conversation-meta">
                <span className="shrink-0 font-medium text-[var(--m-primary)]">
                  {taskStyles[selectedRow.status].label()}
                </span>
                <span className={titleExpanded ? '[overflow-wrap:anywhere]' : 'truncate'}>
                  {[selectedRow.projectName, selectedRow.tool && formatCliToolLabel(selectedRow.tool)]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
                {titleExpanded ? (
                  <ChevronUp className="size-3.5 shrink-0" />
                ) : (
                  <ChevronDown className="size-3.5 shrink-0" />
                )}
              </span>
            </button>
            <button className="square" aria-label={t('任务详情')} onClick={() => onTask(selectedRow)}>
              <Info size={19} />
            </button>
          </div>
        )}

        {isReadOnly && (
          <div
            role="status"
            className="px-3 py-1.5 text-mobile-meta flex items-center gap-1.5 shrink-0"
            style={{ backgroundColor: 'var(--m-warn-container)', color: 'var(--m-warn)' }}
          >
            <Lock className="w-3.5 h-3.5 shrink-0" />
            <span>{t('当前设备为只读权限，仅可查看会话历史，无法发送消息。')}</span>
          </div>
        )}

        <div
          className={`flex-1 min-h-0 flex flex-col mobile-chat-surface overflow-hidden ${isReadOnly ? '[&_textarea]:pointer-events-none [&_textarea]:opacity-50 [&_button[type=submit]]:pointer-events-none [&_button[type=submit]]:opacity-45' : ''}`}
          style={{ backgroundColor: 'var(--m-surface)' }}
        >
          <SessionDetailDrawer
            row={selectedRow}
            drafts={draftsRef.current}
            sessionQueues={queuesRef.current}
            sessionStagedImages={imagesRef.current}
            nowMs={nowMs}
            visible
            compact
            onOpenNative={() => onToast(t('外部终端唤起仅在电脑端支持'), 'info')}
            onOpenBindModal={() => onToast(t('请在桌面端调整会话绑定'), 'info')}
            onUnbind={async () => {
              onToast(t('请在桌面端解绑会话'), 'info')
            }}
            onOpenSettings={() => onToast(t('请在桌面端设置页管理模型提供商'), 'info')}
            onSummaryUpdated={onSummaryUpdated}
            onToast={onToast}
          />
        </div>
      </div>
    )
  }

  if (activeTag)
    return (
      <>
        {renderHeader(
          <div className="conversation-heading">
            <button className="square" onClick={() => onSelectTagId?.(null)} aria-label={t('返回会话列表')}>
              <ArrowLeft size={20} />
            </button>
            <div className="conversation-title">
              <strong className="block text-base font-medium break-words">{activeTag.name}</strong>
              <span className="conversation-meta">{t('标签主会话')}</span>
            </div>
            <button
              type="button"
              disabled={tagActionBusy}
              onClick={() => void handlePreviewCloseTag()}
              className="square"
              aria-label={t('检查并收口目标')}
              title={t('收口')}
            >
              <CheckCircle2 size={19} />
            </button>
          </div>
        )}
        <div
          data-mobile-tag-chat={activeTag.id}
          className={`flex-1 min-h-0 flex flex-col mobile-chat-surface overflow-hidden ${isReadOnly ? '[&_textarea]:pointer-events-none [&_textarea]:opacity-50 [&_button[type=submit]]:pointer-events-none [&_button[type=submit]]:opacity-45' : ''}`}
          style={{ backgroundColor: 'var(--m-surface)' }}
        >
          {isReadOnly && (
            <div
              role="status"
              className="px-3 py-1.5 text-mobile-meta flex items-center gap-1.5 shrink-0"
              style={{ backgroundColor: 'var(--m-warn-container)', color: 'var(--m-warn)' }}
            >
              <Lock className="w-3.5 h-3.5 shrink-0" />
              <span>{t('当前设备为只读权限，仅可查看主会话，无法发送消息。')}</span>
            </div>
          )}
          {(activeTag.goal || tagClosePreview || tagPlan) && (
            <div
              className="px-3 py-2 space-y-2 text-xs shrink-0 max-h-[42%] overflow-y-auto"
              style={{
                backgroundColor: 'var(--m-surface-elevated)',
                borderBottom: '1px solid var(--m-border)'
              }}
            >
              {activeTag.goal && (
                <p style={{ color: 'var(--m-text-secondary)' }}>{t('目标：{0}', activeTag.goal)}</p>
              )}
              {tagClosePreview?.tagId === activeTag.id && (
                <div
                  className="rounded-xl p-2.5 space-y-1.5"
                  style={{ backgroundColor: 'var(--m-surface)', border: '1px solid var(--m-border)' }}
                >
                  <div className="font-semibold" style={{ color: 'var(--m-text-primary)' }}>
                    {t(
                      '目标收口检查 · 剩余 {0} 项未完成 · 共享文件 {1} 个',
                      tagClosePreview.unfinishedTaskIds.length,
                      tagClosePreview.sharedFileCount
                    )}
                  </div>
                  {tagClosePreview.unfinishedTaskIds.length > 0 && (
                    <p style={{ color: 'var(--m-warn)' }}>
                      {t('仍有 {0} 项未完成任务，请先验收闭环后再关闭目标', tagClosePreview.unfinishedTaskIds.length)}
                    </p>
                  )}
                  {tagClosePreview.dirtyWorktrees.length > 0 && (
                    <p style={{ color: 'var(--m-warn)' }}>
                      {t(
                        '以下未提交 Worktree 将自动保留，不会删除：{0}',
                        tagClosePreview.dirtyWorktrees.map((w) => w.path).join(', ')
                      )}
                    </p>
                  )}
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      className="px-2.5 py-1 rounded-lg cursor-pointer"
                      style={{ backgroundColor: 'var(--m-surface-variant)', color: 'var(--m-text-secondary)' }}
                      onClick={() => setTagClosePreview(null)}
                    >
                      {t('取消')}
                    </button>
                    <button
                      type="button"
                      disabled={isReadOnly || tagActionBusy || tagClosePreview.unfinishedTaskIds.length > 0}
                      onClick={() => void handleConfirmCloseTag()}
                      className="px-3 py-1 rounded-lg font-medium text-white cursor-pointer disabled:opacity-45"
                      style={{ backgroundColor: 'var(--m-solid)' }}
                    >
                      {t('确认收口目标')}
                    </button>
                  </div>
                </div>
              )}
              {tagPlan && (
                <div
                  className="rounded-xl p-2.5 space-y-2"
                  style={{ backgroundColor: 'var(--m-surface)', border: '1px solid var(--m-border)' }}
                >
                  <strong style={{ color: 'var(--m-text-primary)' }}>
                    {t('拆解草案 · {0} 项', tagPlan.steps.length)}
                  </strong>
                  <div className="space-y-1.5">
                    {revisionChanged && <p role="status">{t('草案已更新，请重新核对并选择步骤')}</p>}
                    {tagPlan.steps.map((step, idx) => {
                      const checked = selectedStepIndices.includes(idx)
                      const preset = toolToBrandPreset(step.agentTool ?? null)
                      return (
                        <label
                          key={idx}
                          className={`flex items-start gap-2 rounded-lg p-2 cursor-pointer ${checked ? '' : 'opacity-55'}`}
                          style={{ backgroundColor: 'var(--m-surface-elevated)' }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={isReadOnly || tagActionBusy}
                            onChange={() => togglePlanStep(idx)}
                            className="mt-0.5 accent-[#245BDB]"
                          />
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center justify-between gap-1.5">
                              <span className="font-medium truncate" style={{ color: 'var(--m-text-primary)' }}>
                                {idx + 1}. {step.title}
                              </span>
                              {preset && <ProviderBrandIcon presetId={preset} className="size-3.5 shrink-0" />}
                            </div>
                            <div className="text-[11px]" style={{ color: step.gate !== 'auto' ? 'var(--m-warn)' : 'var(--m-primary)' }}>
                              {step.gate !== 'auto' ? t('关键节点·需人工确认') : t('托管串联·主会话自动放行')}
                            </div>
                          </div>
                        </label>
                      )
                    })}
                  </div>
                  {!isReadOnly && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button
                        type="button"
                        disabled={tagActionBusy}
                        onClick={() => void handleConfirmTagPlan('discard')}
                        className="px-2.5 py-1.5 rounded-lg cursor-pointer"
                        style={{ backgroundColor: 'var(--m-surface-variant)', color: 'var(--m-text-secondary)' }}
                      >
                        {t('丢弃草案')}
                      </button>
                      <button
                        type="button"
                        disabled={tagActionBusy || !selectedStepIndices.length}
                        onClick={() => void handleConfirmTagPlan('schedule')}
                        className="px-2.5 py-1.5 rounded-lg font-medium cursor-pointer"
                        style={{ backgroundColor: 'var(--m-primary-container)', color: 'var(--m-on-primary-container)' }}
                      >
                        {t('仅排入日历')}
                      </button>
                      {selectedStepIndices.some(i => tagPlan.steps[i].agentTool) && (
                        <button
                          type="button"
                          disabled={tagActionBusy}
                          onClick={() => void handleConfirmTagPlan('launch')}
                          className="px-3 py-1.5 rounded-lg font-medium text-white cursor-pointer"
                          style={{ backgroundColor: 'var(--m-solid)' }}
                        >
                          {t('排期并定时启动')}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          <TaskChatPanel
            visible
            threadId={`tag:${activeTag.id}`}
            threadTitle={activeTag.name}
            hasPendingDecision={Boolean(tagPlan)}
            onScopedTurn={refreshActiveTagPlan}
            activeSection="tasks"
            rows={rows}
            attachedRows={attachedRows}
            attachedEvents={attachedEvents}
            maxAttachments={6}
            onToggleAttachRow={onToggleAttachRow}
            onRemoveAttachedRow={onRemoveAttachedRow}
            onRemoveAttachedEvent={onRemoveAttachedEvent}
            onClearChatAttachments={onClearChatAttachments}
            windowStart={windowStart}
            windowEnd={windowEnd}
            onSelectRowById={onSelectRowById}
            onOpenCalendarDate={onOpenCalendarDate}
            onRefreshTriage={onRefreshTriage}
            onBoardChanged={onBoardChanged}
            onCalendarMutated={onCalendarMutated}
            onOpenSettings={() => onToast(t('请在桌面端设置页管理 AI 提供商'), 'info')}
            onToast={onToast}
          />
        </div>
      </>
    )
  if (mainChat)
    return (
      <>
        {renderHeader(
          <div className="conversation-heading main-chat-heading">
            <button className="square" onClick={() => onMainChat(false)} aria-label={t('返回')}>
              <ArrowLeft size={20} />
            </button>
            <div className="conversation-title">
              <strong className="text-base font-semibold">{t('主会话')}</strong>
              <span className="conversation-meta">{t('主会话助手')}</span>
            </div>
            <div className="flex justify-end">
              {onQuickCreate && !isReadOnly && (
                <button
                  type="button"
                  className="square"
                  onClick={onQuickCreate}
                  aria-label={t('新建任务')}
                  title={t('新建任务')}
                >
                  <Plus size={19} />
                </button>
              )}
              {onOpenMemoryGovernance && (
                <button
                  type="button"
                  className="square"
                  onClick={onOpenMemoryGovernance}
                  aria-label={t('记忆治理')}
                  title={t('记忆治理')}
                >
                  <Brain size={19} />
                </button>
              )}
            </div>
          </div>
        )}
        <div
          className={`flex-1 min-h-0 flex flex-col mobile-chat-surface overflow-hidden ${isReadOnly ? '[&_textarea]:pointer-events-none [&_textarea]:opacity-50 [&_button[type=submit]]:pointer-events-none [&_button[type=submit]]:opacity-45' : ''}`}
          style={{ backgroundColor: 'var(--m-surface)' }}
        >
          {isReadOnly && (
            <div
              role="status"
              className="px-3 py-1.5 text-mobile-meta flex items-center gap-1.5 shrink-0"
              style={{ backgroundColor: 'var(--m-warn-container)', color: 'var(--m-warn)' }}
            >
              <Lock className="w-3.5 h-3.5 shrink-0" />
              <span>{t('当前设备为只读权限，仅可查看主会话，无法发送消息。')}</span>
            </div>
          )}
          <TaskChatPanel
            visible
            threadTitle={t('全局主会话')}
            hasPendingDecision={!isReadOnly && triageItems.length > 0 && !triageDockCollapsed}
            activeSection="tasks"
            rows={rows}
            triageItems={isReadOnly ? undefined : triageItems}
            triageDock={
              isReadOnly
                ? undefined
                : {
                    collapsed: triageDockCollapsed,
                    onCollapsedChange: setTriageDockCollapsed,
                    onOpenTagChat: onSelectTagId
                  }
            }
            onOpenNativeByRowId={isReadOnly ? undefined : (rowId) => onSelectRowById(rowId)}
            attachedRows={attachedRows}
            attachedEvents={attachedEvents}
            draftInjection={draftInjection}
            onDraftInjectionConsumed={onDraftInjectionConsumed}
            maxAttachments={6}
            onToggleAttachRow={onToggleAttachRow}
            onRemoveAttachedRow={onRemoveAttachedRow}
            onRemoveAttachedEvent={onRemoveAttachedEvent}
            onClearChatAttachments={onClearChatAttachments}
            windowStart={windowStart}
            windowEnd={windowEnd}
            onSelectRowById={onSelectRowById}
            onOpenCalendarDate={onOpenCalendarDate}
            onRefreshTriage={onRefreshTriage}
            onBoardChanged={onBoardChanged}
            onCalendarMutated={onCalendarMutated}
            onOpenSettings={() => onToast(t('请在桌面端设置页管理 AI 提供商'), 'info')}
            onToast={onToast}
          />
        </div>
      </>
    )
  return (
    <>
      {!toolbar && renderHeader()}
      <div className="mw mobile-chat-surface mobile-thread-list flex-1 min-h-0 mobile-scroll-y pb-4">
        {toolbar}
        <div className="subbar subbar-chat">
          <button
            type="button"
            className="scope-pill"
            aria-pressed={onlyUnread}
            onClick={() => {
              setOnlyUnread(!onlyUnread)
              taskPage.reset()
            }}
          >
            <span>
              {onlyUnread ? t('仅看未读') : t('全部会话')} · {t('{0} 未读', unreadCount)}
            </span>
            <ChevronDown size={14} />
          </button>
        </div>
        <section className="sectionwrap">
          <label className="find">
            <Search size={17} />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value)
                tagPage.reset()
                closedPage.reset()
                taskPage.reset()
              }}
              aria-label={t('搜索任务会话、项目或智能体...')}
              placeholder={t('搜索会话或项目')}
            />
          </label>
          <button className="lead" aria-label={t('主会话助手')} onClick={() => onMainChat(true)}>
            <span className="orb">
              <MessageSquareText size={23} />
            </span>
            <span className="lines">
              <b>{t('主会话')}</b>
              <small>{mainPreview || t('汇总进度、安排日程、拆解任务')}</small>
            </span>
            <ChevronRight size={16} />
          </button>
          {onOpenMemoryGovernance && memoryPendingCount > 0 && (
            <button
              type="button"
              onClick={onOpenMemoryGovernance}
              className="w-full min-h-11 justify-between text-mobile-meta"
              style={{ color: 'var(--m-warn)' }}
            >
              <span className="inline-flex items-center gap-1.5">
                <Brain size={15} />
                {t('记忆治理')} · {memoryPendingCount}
              </span>
              <ChevronRight size={15} />
            </button>
          )}
          {tagGroups && onSelectTagId && (() => {
            const { primary, closed } = tagGroups
            const renderTagButton = ({ tag, tagRows, rollup, statusText }: (typeof primary)[number]) => (
              <button
                key={tag.id}
                type="button"
                className="thread"
                onClick={() => onSelectTagId(tag.id)}
              >
                <span
                  data-tone={rollup === 'closed' ? 'sub' : 'brand'}
                  className="avatar"
                  aria-label={t('标签主会话')}
                >
                  <Tag size={20} />
                </span>
                <span className="lines">
                  {statusText && <span className="ts">{statusText}</span>}
                  <b>{tag.name}</b>
                  <small>{tag.goal || t('{0} 项', tagRows.length)}</small>
                </span>
              </button>
            )
            return (
              <div data-mobile-tag-list="">
                <div className="heading">
                  <h2>
                    {t('标签主会话')}
                    <small>{primary.length || closed.length}</small>
                  </h2>
                </div>
                {tagPage.items.map(renderTagButton)}
                {tagPage.controls}
                {closed.length > 0 && (
                  <div className="closed-tags-group">
                    <button
                      type="button"
                      data-mobile-closed-tags-toggle=""
                      aria-expanded={showClosedTags}
                      className="closed-tags-toggle"
                      onClick={() => {
                        setShowClosedTags((prev) => !prev)
                        closedPage.reset()
                      }}
                    >
                      <span>{closedLabel}</span>
                      {showClosedTags ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                    </button>
                    {showClosedTags && closedPage.items.map(renderTagButton)}
                    {showClosedTags && closedPage.controls}
                  </div>
                )}
              </div>
            )
          })()}
          {isReadOnly && <p className="sub">{t('当前设备为只读权限，仅可查看会话历史，无法发送消息。')}</p>}
          <div className="heading">
            <h2>
              {t('任务会话')}
              <small>{visible.length}</small>
            </h2>
            <button
              className="more"
              disabled={!unreadCount}
              onClick={() => markRead(rows.filter((r) => !!r.sessionId))}
            >
              <Check size={15} />
              {t('全部已读')}
            </button>
          </div>
          {visible.length === 0 && (
            <p className="empty">{onlyUnread ? t('暂无未读会话') : t('暂无关联的子会话')}</p>
          )}
          {taskPage.items.map((row) => {
            const last = row.turns[row.turns.length - 1]
            const preview =
              last?.waitingPrompt || last?.assistantPreview || last?.userPreview || row.summary?.progress
            const ts = row.lastMessageTs ?? row.startedAt
            const Icon = row.tool === 'codex' ? Code2 : row.tool === 'claude-code' ? Layers : Zap
            const brandPreset = toolToBrandPreset(row.tool)
            return (
              <button key={row.rowId} className="thread" onClick={() => onSelectSessionRowId(row.rowId)}>
                <span
                  data-tone={Icon === Code2 ? 'brand' : Icon === Layers ? 'coral' : 'violet'}
                  className={'avatar' + (unread(row) ? ' unread' : '')}
                  aria-label={toolLabel(row)}
                >
                  {brandPreset ? <ProviderBrandIcon presetId={brandPreset} className="size-5" /> : <Icon size={22} />}
                </span>
                <span className="lines">
                  <span className="ts">
                    {ts
                      ? localDay(ts) === localDay(nowMs)
                        ? clock(ts)
                        : localDay(ts) === localDay(nowMs, -1)
                          ? t('昨天')
                          : dayLabel(ts)
                      : ''}
                  </span>
                  <b>{row.taskTitle}</b>
                  <small>
                    {preview
                      ? mobilePreviewText(preview)
                      : [row.projectName, toolLabel(row), taskStyles[row.status].label()]
                          .filter(Boolean)
                          .join(' · ')}
                  </small>
                </span>
              </button>
            )
          })}
          {taskPage.controls}
        </section>
      </div>
    </>
  )
}
