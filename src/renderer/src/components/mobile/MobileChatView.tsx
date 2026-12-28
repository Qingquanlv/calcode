import { mobilePreviewText } from './MobileTaskSummary'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  Code2,
  Info,
  Layers,
  Lock,
  Search,
  MessageSquareText,
  Zap
} from 'lucide-react'
import { t } from '../../../../shared/i18n'
import { formatCliToolLabel } from '../../../../shared/agents'
import type {
  AttachedCalendarEventRef,
  CachedSummary,
  GanttRow,
  TaskChatImageAttachment,
  TriageQueueItem
} from '../../../../shared/types'
import { MobileMast } from './MobileMast'
import { clock, dayLabel, localDay, taskStyles, toolLabel } from './mobile-tasks'
import type { ThreadQueueState } from '../../utils/chat-queue'
import { SessionDetailDrawer } from '../SessionDetailDrawer'
import { TaskChatPanel } from '../TaskChatPanel'

export interface MobileChatViewProps {
  toolbar?: ReactNode
  mainChat: boolean
  onMainChat: (open: boolean) => void
  hostId?: string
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
  const [titleExpanded, setTitleExpanded] = useState(false)
  const draftsRef = useRef(new Map<string, string>())
  const queuesRef = useRef(new Map<string, ThreadQueueState>())
  const imagesRef = useRef(new Map<string, TaskChatImageAttachment[]>())

  useEffect(() => {
    setTitleExpanded(false)
  }, [selectedSessionRowId])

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

  const unread = (r: GanttRow) => (r.lastMessageTs ?? 0) > (seen[r.rowId] ?? baseline)
  const unreadCount = rows.filter((r) => r.sessionId && r.tool && unread(r)).length
  const visible = onlyUnread ? sessionRows.filter(unread) : sessionRows
  if (mainChat)
    return (
      <>
        {renderHeader(
          <div className="conversation-heading">
            <button className="square" onClick={() => onMainChat(false)} aria-label={t('返回会话列表')}>
              <ArrowLeft size={20} />
            </button>
            <div className="conversation-title mr-11">
              <strong className="text-base">{t('主会话')}</strong>
              <span className="conversation-meta">{t('主会话助手')}</span>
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
            activeSection="tasks"
            rows={rows}
            triageItems={triageItems}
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
  return (
    <>
      {!toolbar && renderHeader()}
      <div className="mw mobile-chat-surface flex-1 min-h-0 mobile-scroll-y pb-4">
        {toolbar}
        <MobileMast title={t('会话')}>
          <button className="when" aria-pressed={onlyUnread} onClick={() => setOnlyUnread(!onlyUnread)}>
            <span>
              {onlyUnread ? t('仅看未读') : t('全部会话')} · {t('{0} 未读', unreadCount)}
            </span>
            <ChevronDown size={14} />
          </button>
        </MobileMast>
        <section className="sectionwrap">
          <label className="find">
            <Search size={17} />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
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
          {visible.map((row) => {
            const last = row.turns[row.turns.length - 1]
            const preview =
              last?.waitingPrompt || last?.assistantPreview || last?.userPreview || row.summary?.progress
            const ts = row.lastMessageTs ?? row.startedAt
            const Icon = row.tool === 'codex' ? Code2 : row.tool === 'claude-code' ? Layers : Zap
            return (
              <button key={row.rowId} className="thread" onClick={() => onSelectSessionRowId(row.rowId)}>
                <span
                  data-tone={Icon === Code2 ? 'brand' : Icon === Layers ? 'coral' : 'violet'}
                  className={'avatar' + (unread(row) ? ' unread' : '')}
                  aria-label={toolLabel(row)}
                >
                  <Icon size={22} />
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
        </section>
      </div>
    </>
  )
}
