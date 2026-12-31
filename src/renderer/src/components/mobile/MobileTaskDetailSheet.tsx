import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Clock3,
  ChevronDown,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  Link2,
  Loader2,
  MessageSquare,
  Play,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2
} from 'lucide-react'
import { t } from '../../../../shared/i18n'
import { canReturnToBacklog, isSubtaskClosed, singlePlannedBlock } from '../../../../shared/calendar-events'
import { formatCliToolLabel } from '../../../../shared/agents'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  GanttRow,
  SubtaskDeliverySnapshot,
  TaskPriority
} from '../../../../shared/types'
import {
  resolveCalendarEventCompletionControl,
  resolveRowCompletionControl
} from '../../utils/gantt-completion'
import { canLaunchTask, clock, localDay, taskStyles, toLocalInput } from './mobile-tasks'
import type { MobileTasksSubView } from './MobileAppShell'
import { TaskViewButtons } from './MobileTaskListView'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileTaskDetailTarget {
  row?: GanttRow | null
  event?: CalendarEventItem | null
  automation?: CalendarEventAutomation | null
}

export interface MobileTaskDetailSheetProps {
  view: MobileTasksSubView
  onSchedule: (row: GanttRow) => void
  onUnschedule: (row: GanttRow, eventId: string) => Promise<void>
  onShowInView: (view: MobileTasksSubView) => void
  target: MobileTaskDetailTarget | null
  errorSummary?: string
  isReadOnly: boolean
  onClose: () => void
  onOpenSession: (rowId: string) => void
  onTriggerNow: (eventId: string) => Promise<boolean>
  onStopTask: (eventId: string) => Promise<void>
  onAcceptTask?: (row: GanttRow, eventId: string | null) => Promise<boolean>
  onToggleCompletion?: (row: GanttRow) => Promise<boolean>
  onToggleEventCompletion?: (
    event: CalendarEventItem,
    automation?: CalendarEventAutomation | null
  ) => Promise<boolean>
  pendingCompletionKey?: string | null
  onRescheduleEvent: (
    event: CalendarEventItem,
    startAt: number,
    endAt: number,
    priority?: TaskPriority,
    meta?: { title?: string; notes?: string }
  ) => Promise<void>
  onDeleteAutomation?: (eventId: string) => Promise<boolean>
  onSendFollowup: (row: GanttRow, prompt: string) => Promise<boolean>
}

function DetailNote({
  heading,
  text,
  warning = false,
  brief = false
}: {
  heading: string
  text: string
  warning?: boolean
  brief?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const [clipped, setClipped] = useState(false)
  const preview = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    const el = preview.current
    if (!el || expanded) return
    const measure = () => setClipped(el.scrollHeight > el.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [text, brief, expanded])
  return (
    <section className="detail-note">
      <div>
        <strong className={warning ? 'text-[var(--m-coral)]' : undefined}>{heading}</strong>
        {(clipped || expanded) && (
          <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? t('收起') : t('展开全部')}
          </button>
        )}
      </div>
      <p ref={preview} className={expanded ? undefined : brief ? 'line-clamp-2' : 'line-clamp-4'}>
        {text}
      </p>
    </section>
  )
}

export function MobileTaskDetailSheet({
  target,
  view,
  onSchedule,
  onUnschedule,
  onShowInView,
  errorSummary,
  isReadOnly,
  onClose,
  onOpenSession,
  onTriggerNow,
  onStopTask,
  onAcceptTask,
  onToggleCompletion,
  onToggleEventCompletion,
  pendingCompletionKey = null,
  onRescheduleEvent,
  onDeleteAutomation,
  onSendFollowup
}: MobileTaskDetailSheetProps) {
  const row = target?.row ?? null
  const event = target?.event ?? null
  const automation = target?.automation ?? null
  const eventId = event?.eventId ?? automation?.eventId ?? row?.plannedBlocks[0]?.eventId ?? null

  const originalNotes = event?.notes || automation?.description || ''
  const originalPriority = automation?.priority ?? row?.priority ?? 'P1'
  const [editTitle, setEditTitle] = useState('')
  const [editNotes, setEditNotes] = useState('')
  const [startStr, setStartStr] = useState('')
  const [endStr, setEndStr] = useState('')
  const [priority, setPriority] = useState<TaskPriority>('P1')
  const [followup, setFollowup] = useState('')
  const [savingSchedule, setSavingSchedule] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  // Undefined reserves space while the worktree lookup is in flight. Null means no delivery.
  const [delivery, setDelivery] = useState<SubtaskDeliverySnapshot | null>()

  useEffect(() => {
    if (!target) return
    const baseStart = event?.startAt ?? row?.plannedBlocks[0]?.startAt ?? row?.startedAt ?? Date.now()
    const baseEnd = event?.endAt ?? row?.plannedBlocks[0]?.endAt ?? row?.endedAt ?? baseStart + 3600_000
    setEditTitle(event?.title ?? row?.taskTitle ?? '')
    setEditNotes(originalNotes)
    setStartStr(toLocalInput(baseStart))
    setEndStr(toLocalInput(baseEnd))
    setPriority(originalPriority)
    setFollowup('')
  }, [
    eventId,
    event?.startAt,
    event?.endAt,
    event?.title,
    originalNotes,
    row?.rowId,
    originalPriority
  ])

  useEffect(() => {
    setDelivery(undefined)
    if (!eventId) return
    let cancelled = false
    void window.api
      .inspectSubtaskDelivery(eventId)
      .then((snap) => {
        if (!cancelled) setDelivery(snap)
      })
      .catch(() => {
        if (!cancelled) setDelivery(null)
      })
    return () => {
      cancelled = true
    }
  }, [eventId, row?.status])

  if (!target) return null

  const title = row?.taskTitle || event?.title || t('任务详情')
  const projectName = row?.projectName || event?.projectName || automation?.projectName || ''
  const tagName = row?.tagName || automation?.tagName || null
  const statusLabel = row ? taskStyles[row.status].label() : automation?.status || t('日程')
  const lastTurn = row?.turns[row.turns.length - 1]
  const notesText =
    originalNotes || row?.summary?.progress || lastTurn?.assistantPreview || ''
  const errorText =
    errorSummary ||
    (row?.status === 'error' || automation?.status === 'failed'
      ? automation?.lastError || row?.summary?.pendingOrQuestion
      : null)
  const isRunning = row?.status === 'answering' || automation?.runState === 'running'
  const isCompleted = row?.status === 'completed' || automation?.runState === 'completed'

  const saveSchedule = async (shift = 0, durationChange = 0) => {
    if (!event || savingSchedule) return
    const start = new Date(startStr).getTime()
    const end = new Date(endStr).getTime()
    const nextEnd = durationChange ? Math.max(start + 15 * 60_000, end + durationChange) : end
    if (!Number.isFinite(start) || !Number.isFinite(nextEnd) || nextEnd <= start) return
    const title = editTitle.trim()
    setSavingSchedule(true)
    try {
      // Only a successful desktop response updates these fields via the target effect.
      await onRescheduleEvent(event, start + shift, nextEnd + shift,
        priority !== originalPriority ? priority : undefined, {
          ...(title && title !== event.title && { title }),
          ...(editNotes !== originalNotes && { notes: editNotes })
        })
    } finally {
      setSavingSchedule(false)
    }
  }

  const agent = row?.tool || automation?.agentTool
  const workerName = row?.workerName || automation?.workerName
  const meta = [
    projectName,
    workerName,
    agent && formatCliToolLabel(agent),
    statusLabel,
    originalPriority,
    tagName && '#' + tagName
  ]
    .filter(Boolean)
    .join(' · ')
  const schedule =
    event &&
    (event.allDay
      ? toLocalInput(event.startAt).split('T')[0] + ' · ' + t('全天')
      : toLocalInput(event.startAt).replace('T', ' ') +
        ' – ' +
        (localDay(event.startAt) === localDay(event.endAt)
          ? clock(event.endAt)
          : toLocalInput(event.endAt).replace('T', ' ')))
  const hasSession = !!(row?.tool && row.sessionId)
  const loadingDelivery = Boolean(eventId && hasSession && delivery === undefined)
  const appendNotes = !hasSession && !automation?.createdSessionId
  const canAttach = row && automation && singlePlannedBlock(row)?.eventId === automation.eventId &&
    !isSubtaskClosed(automation) && automation.runState !== 'stopping' && !(appendNotes && event?.isReadOnly)
  const rowCompletionControl = row ? resolveRowCompletionControl(row) : null
  const eventCompletionControl =
    !row && event ? resolveCalendarEventCompletionControl({ event, automation }) : null
  const canToggleRowCompletion = Boolean(
    row &&
      !isReadOnly &&
      onToggleCompletion &&
      rowCompletionControl &&
      !rowCompletionControl.disabled &&
      (rowCompletionControl.canCompleteLocally || rowCompletionControl.canReopenLocally)
  )
  const canToggleEventOnlyCompletion = Boolean(
    !row && event && !isReadOnly && onToggleEventCompletion && eventCompletionControl?.visible
  )
  const canLegacyAccept = Boolean(
    !onToggleCompletion &&
      onAcceptTask &&
      row &&
      !isCompleted &&
      !isRunning &&
      !isReadOnly &&
      row.bindingSource !== 'unavailable'
  )
  const isCompletionPending = Boolean(
    busyAction === 'accept' ||
      (pendingCompletionKey !== null &&
        ((row && pendingCompletionKey === row.rowId) ||
          (event && pendingCompletionKey === event.eventId)))
  )
  const canTrigger = !!eventId && canLaunchTask(automation) && !isRunning && !isCompleted && !isReadOnly
  const canStop = !!eventId && !!automation?.agentTool && isRunning && !isReadOnly
  const hasActions =
    !!row?.sessionId ||
    canTrigger ||
    canStop ||
    canToggleRowCompletion ||
    canToggleEventOnlyCompletion ||
    canLegacyAccept
  const failed = row?.status === 'error' || automation?.status === 'failed'
  return (
    <MobileBottomSheet
      isOpen={Boolean(target)}
      title={title}
      subtitle={meta}
      onClose={onClose}
      footer={
        hasActions && (
          <div className="sheet-actions">
            {row?.sessionId && (
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onOpenSession(row.rowId)
                }}
              >
                <MessageSquare className="w-4 h-4" />
                <span>{t('会话')}</span>
              </button>
            )}

            {canTrigger && (
              <button
                type="button"
                disabled={busyAction !== null || isCompletionPending}
                onClick={async () => {
                  setBusyAction('trigger')
                  try {
                    await onTriggerNow(eventId)
                  } finally {
                    setBusyAction(null)
                  }
                }}
                className={failed ? 'solid' : undefined}
              >
                {busyAction === 'trigger' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Play className="w-4 h-4" />
                )}
                <span>{failed ? t('重试执行') : t('立即执行')}</span>
              </button>
            )}

            {canStop && (
              <button
                type="button"
                disabled={busyAction !== null || isCompletionPending}
                onClick={async () => {
                  setBusyAction('stop')
                  try {
                    await onStopTask(eventId)
                  } finally {
                    setBusyAction(null)
                  }
                }}
                className="stop"
              >
                <Square className="w-4 h-4" />
                <span>{t('停止')}</span>
              </button>
            )}

            {canToggleRowCompletion && row && rowCompletionControl && onToggleCompletion && (
              <button
                type="button"
                data-mobile-detail-complete=""
                aria-pressed={rowCompletionControl.completed}
                disabled={busyAction !== null || isCompletionPending}
                onClick={async () => {
                  setBusyAction('accept')
                  try {
                    const ok = await onToggleCompletion(row)
                    if (ok && rowCompletionControl.canCompleteLocally) onClose()
                  } finally {
                    setBusyAction(null)
                  }
                }}
                className={
                  rowCompletionControl.canReopenLocally
                    ? undefined
                    : failed && eventId
                      ? undefined
                      : 'solid'
                }
              >
                {isCompletionPending ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : rowCompletionControl.canReopenLocally ? (
                  <RotateCcw className="w-4 h-4" />
                ) : (
                  <CheckCircle2 className="w-4 h-4" />
                )}
                <span>
                  {rowCompletionControl.canReopenLocally ? t('重新打开任务') : t('标记完成')}
                </span>
              </button>
            )}

            {canToggleEventOnlyCompletion &&
              event &&
              eventCompletionControl &&
              onToggleEventCompletion && (
                <button
                  type="button"
                  data-mobile-detail-complete=""
                  aria-pressed={eventCompletionControl.completed}
                  disabled={busyAction !== null || isCompletionPending}
                  onClick={async () => {
                    setBusyAction('accept')
                    try {
                      const ok = await onToggleEventCompletion(event, automation)
                      if (ok && !eventCompletionControl.completed) onClose()
                    } finally {
                      setBusyAction(null)
                    }
                  }}
                  className={eventCompletionControl.completed ? undefined : 'solid'}
                >
                  {isCompletionPending ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : eventCompletionControl.completed ? (
                    <RotateCcw className="w-4 h-4" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4" />
                  )}
                  <span>
                    {eventCompletionControl.completed ? t('重新打开任务') : t('标记完成')}
                  </span>
                </button>
              )}

            {canLegacyAccept && row && onAcceptTask && (
              <button
                type="button"
                data-mobile-detail-complete=""
                disabled={busyAction !== null}
                onClick={async () => {
                  setBusyAction('accept')
                  try {
                    if (await onAcceptTask(row, eventId)) onClose()
                  } finally {
                    setBusyAction(null)
                  }
                }}
                className={failed && eventId ? undefined : 'solid'}
              >
                {busyAction === 'accept' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <CheckCircle2 className="w-4 h-4" />
                )}
                <span>{t('标记完成')}</span>
              </button>
            )}
          </div>
        )
      }
    >
      <div className="detail-body">
        {row && !row.plannedBlocks.length && !isReadOnly && (
          <button type="button" className="detail-plan" onClick={() => onSchedule(row)}>
            <Clock3 size={17} />
            {t('未排期')} · {t('安排时间')}
          </button>
        )}
        {event && (event.isReadOnly || isReadOnly) && (
          <p className="detail-plan">
            <Clock3 size={17} />
            {schedule}
          </p>
        )}
        {event && !event.isReadOnly && !isReadOnly && (
          <details key={event.eventId} className="detail-edit">
            <summary className="detail-plan" aria-label={t('排期与优先级调整') + ' · ' + schedule}>
              <Clock3 size={17} />
              {schedule}
              <ChevronDown size={16} />
            </summary>
            <div className="mobile-form">
              {row &&
                !row.sessionId &&
                row.status === 'unlinked' &&
                !event.notes &&
                canReturnToBacklog(row.taskKey, event.eventId, automation) && (
                  <button
                    type="button"
                    className="min-h-11 text-sm text-[var(--m-primary)]"
                    disabled={savingSchedule}
                    onClick={async () => {
                      setSavingSchedule(true)
                      try {
                        await onUnschedule(row, event.eventId)
                      } finally {
                        setSavingSchedule(false)
                      }
                    }}
                  >
                    {t('移入未排期')}
                  </button>
                )}
              <div className="flex items-center justify-between flex-wrap gap-1.5">
                <span className="text-mobile-meta text-[var(--m-text-secondary)]">{t('开始时间')}</span>
                <div className="flex items-center gap-1">
                  {(
                    [
                      { label: '-1d', ms: -86_400_000 },
                      { label: '-1h', ms: -3600_000 },
                      { label: '+1h', ms: 3600_000 },
                      { label: '+1d', ms: 86_400_000 }
                    ] as const
                  ).map((chip) => (
                    <button
                      key={chip.label}
                      type="button"
                      disabled={savingSchedule}
                      onClick={() => void saveSchedule(chip.ms)}
                      className="min-h-11 min-w-11 px-2 rounded-lg text-mobile-meta font-medium cursor-pointer touch-manipulation"
                      style={{ backgroundColor: 'var(--m-surface-variant)' }}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-between flex-wrap gap-2 text-mobile-meta">
                <span style={{ color: 'var(--m-text-secondary)' }}>{t('时长调整')}</span>
                <div className="flex items-center gap-1">
                  {(
                    [
                      { label: '-30m', ms: -30 * 60_000 },
                      { label: '+30m', ms: 30 * 60_000 },
                      { label: '+1h', ms: 60 * 60_000 }
                    ] as const
                  ).map((chip) => (
                    <button
                      key={chip.label}
                      type="button"
                      disabled={savingSchedule}
                      onClick={() => void saveSchedule(0, chip.ms)}
                      className="min-h-11 min-w-11 px-2 rounded-lg text-mobile-meta font-medium cursor-pointer touch-manipulation"
                      style={{ backgroundColor: 'var(--m-soft)' }}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              </div>

              <label className="form-field">
                {t('任务标题')}
                <input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
              </label>
              <label className="form-field">
                {t('任务说明')}
                <textarea rows={2} value={editNotes} onChange={(e) => setEditNotes(e.target.value)} />
              </label>
              <label className="form-field">
                {t('开始时间')}
                <input type="datetime-local" value={startStr} onChange={(e) => setStartStr(e.target.value)} />
              </label>
              <label className="form-field">
                {t('结束时间')}
                <input type="datetime-local" value={endStr} onChange={(e) => setEndStr(e.target.value)} />
              </label>
              <div className="sheet-actions">
                <div className="mobile-segments flex-1">
                  {(['P0', 'P1', 'P2'] as const).map((p) => (
                    <button
                      key={p}
                      type="button"
                      aria-pressed={priority === p}
                      onClick={() => setPriority(p)}
                    >
                      {p}
                    </button>
                  ))}
                </div>
                <button
                  className="solid"
                  type="button"
                  disabled={savingSchedule}
                  onClick={() => void saveSchedule()}
                >
                  {savingSchedule ? t('保存中...') : t('保存排期')}
                </button>
              </div>

              {automation && eventId && onDeleteAutomation && !isRunning && (
                <div className="pt-1 flex justify-end">
                  <button
                    type="button"
                    disabled={busyAction !== null}
                    onClick={async () => {
                      setBusyAction('delete')
                      try {
                        if (await onDeleteAutomation(eventId)) onClose()
                      } finally {
                        setBusyAction(null)
                      }
                    }}
                    className="min-h-11 px-3 rounded-xl text-mobile-meta font-medium inline-flex items-center gap-1 cursor-pointer touch-manipulation"
                    style={{
                      backgroundColor: 'var(--m-danger-container)',
                      color: 'var(--m-danger)'
                    }}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{t('删除任务配置')}</span>
                  </button>
                </div>
              )}
            </div>
          </details>
        )}

        {row && event && (
          <div className="mw detail-jump">
            <TaskViewButtons view={view} onView={onShowInView} />
          </div>
        )}
        {rowCompletionControl?.mode === 'native_archived' && (
          <p className="text-mobile-meta text-[var(--m-text-secondary)]">
            {t('请在原生客户端恢复该会话后刷新')}
          </p>
        )}
        {row?.dependencyState && (
          <div className="flex gap-2 items-center text-sm text-[var(--m-warn)]">
            <Link2 size={15} />
            {row.dependencyReason || t('等待前置依赖')}
          </div>
        )}
        {automation?.executionSkill?.trim() && (
          <div className="flex items-center gap-1.5 text-mobile-meta text-[var(--m-text-secondary)]">
            <Sparkles className="w-3.5 h-3.5 shrink-0 text-[var(--m-primary)]" />
            <span className="truncate font-mono">{t('执行技能：{0}', automation.executionSkill.trim())}</span>
          </div>
        )}
        {errorText && <DetailNote key={'error' + eventId} heading={t('失败原因')} text={errorText} warning />}
        {notesText && notesText !== errorText && (
          <DetailNote
            key={row?.rowId ?? eventId}
            heading={event?.notes || automation?.description ? t('任务说明') : t('最新进展')}
            brief={!!errorText}
            text={notesText}
          />
        )}
        {(loadingDelivery || delivery?.worktree || delivery?.pr || automation?.prUrl) && (
          <div className="detail-delivery" aria-busy={loadingDelivery}>
            {loadingDelivery && !delivery?.worktree && !delivery?.pr && !automation?.prUrl && (
              <div
                role="status"
                className="flex items-center gap-1.5 text-mobile-meta text-[var(--m-text-muted)]"
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                <span>{t('加载中…')}</span>
              </div>
            )}
            {delivery?.worktree && (
              <div className="flex gap-1.5">
                <GitBranch className="size-3.5 mt-0.5 shrink-0" />
                <div className="min-w-0">
                  <div className="font-mono">{delivery.worktree.branch || 'worktree'}</div>
                  <span className="tabular-nums text-[var(--m-text-secondary)]">
                    {t('改动 {0} · 领先 {1}', delivery.worktree.dirtyFiles, delivery.worktree.aheadCount)}
                  </span>
                </div>
              </div>
            )}
            {(delivery?.pr || automation?.prUrl) && (
              <div className="flex flex-wrap items-center justify-between gap-x-2">
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  <GitPullRequest className="w-3.5 h-3.5 shrink-0" />
                  <span>
                    #{delivery?.pr?.number ?? automation?.prNumber}{' '}
                    {delivery?.pr?.ciStatus ? `· CI ${delivery.pr.ciStatus}` : ''}
                  </span>
                </span>
                {(delivery?.pr?.url || automation?.prUrl) && (
                  <a
                    href={(delivery?.pr?.url || automation?.prUrl)!}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex min-h-10 items-center gap-1 text-mobile-meta"
                    style={{ color: 'var(--m-primary)' }}
                  >
                    <span>{t('查看 PR')}</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                )}
              </div>
            )}
          </div>
        )}

        {row && !isCompleted && !isReadOnly && (hasSession || canAttach) && (
          <div className="mobile-form">
            <label htmlFor="task-followup">{appendNotes ? t('追加到任务备注') : t('追加指令给智能体')}</label>
            <div className="detail-reply">
              <input
                id="task-followup"
                value={followup}
                onChange={(e) => setFollowup(e.target.value)}
                placeholder={t('输入补充要求…')}
              />
              <button
                type="button"
                disabled={busyAction !== null || !followup.trim()}
                onClick={async () => {
                  setBusyAction('followup')
                  try {
                    if (await onSendFollowup(row, followup.trim())) setFollowup('')
                  } finally {
                    setBusyAction(null)
                  }
                }}
                aria-label={appendNotes ? t('追加到任务备注') : t('发送追加指令')}
                className="w-11 h-11 rounded-xl text-white flex items-center justify-center shrink-0 cursor-pointer touch-manipulation disabled:opacity-50"
                style={{ backgroundColor: 'var(--m-solid)' }}
              >
                {busyAction === 'followup' ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Send className="w-4 h-4" />
                )}
              </button>
            </div>
          </div>
        )}
      </div>
    </MobileBottomSheet>
  )
}
