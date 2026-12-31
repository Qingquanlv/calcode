import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, Brain, ChevronDown, ChevronUp, Info, Lock, Plus } from 'lucide-react'
import { t } from '../../../../shared/i18n'
import type {
  AttachedCalendarEventRef,
  CachedSummary,
  GanttRow,
  TaskChatImageAttachment,
  TriageQueueItem
} from '../../../../shared/types'
import { taskStyles, toolLabel } from './mobile-tasks'
import type { ThreadQueueState } from '../../utils/chat-queue'
import { SessionDetailDrawer } from '../SessionDetailDrawer'
import { TaskChatPanel } from '../TaskChatPanel'

export interface MobileChatViewProps {
  mainChat: boolean
  onMainChat: (open: boolean) => void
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
  mainChat,
  onMainChat,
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
  const [triageDockCollapsed, setTriageDockCollapsed] = useState(true)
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

  // If a specific task sub-session is active, render full-screen mobile sub-session drawer
  if (selectedRow) {
    return (
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {renderHeader(
          <div className="conversation-heading">
            <button
              type="button"
              onClick={() => onSelectSessionRowId(null)}
              aria-label={t('返回')}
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
                  {[selectedRow.projectName, toolLabel(selectedRow)].filter(Boolean).join(' · ')}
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

  if (mainChat) {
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
                    onCollapsedChange: setTriageDockCollapsed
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
  }

  return null
}
