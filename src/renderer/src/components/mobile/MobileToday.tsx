import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { Check, ChevronRight, Loader2, MessageSquare, Square } from 'lucide-react'
import { getLocale, t } from '../../../../shared/i18n'
import type { GanttRow } from '../../../../shared/types'
import { resolveRowCompletionControl } from '../../utils/gantt-completion'
import { MobileMast } from './MobileMast'
import { localDay } from './mobile-tasks'
import { MobileBottomSheet } from './MobileBottomSheet'
import type { MobileHomeViewProps } from './MobileHomeView'
import { MobileTaskSummary } from './MobileTaskSummary'
import { formatDurationCompact } from '../../utils/dashboard-format'

export type ProgressFilter = 'today' | 'completed' | 'running'

type TodayProps = Pick<
  MobileHomeViewProps,
  | 'rows'
  | 'nowMs'
  | 'onOpenDay'
  | 'onRangeChange'
  | 'progressFilter'
  | 'setProgressFilter'
  | 'onOpenTaskDetail'
  | 'overview'
  | 'isReadOnly'
  | 'onOpenSession'
  | 'onStopTask'
  | 'onToggleCompletion'
  | 'pendingCompletionId'
> & { children: ReactNode }

function dayRange(now: number) {
  return { start: localDay(now), end: localDay(now, 1) }
}

// Use a half-open local day so midnight boundaries and daylight saving transitions work.
export function buildToday(rows: GanttRow[], now: number, runningIds: Set<string>) {
  const { start, end } = dayRange(now)
  const overlaps = (item: { startAt: number; endAt: number }) => item.startAt < end && item.endAt > start
  const inDay = (timestamp?: number | null) => timestamp != null && timestamp >= start && timestamp < end
  const today = rows.filter(
    (row) =>
      row.status !== 'cancelled' &&
      (row.plannedBlocks.some(overlaps) ||
        runningIds.has(row.rowId) ||
        inDay(row.startedAt) ||
        inDay(row.endedAt) ||
        inDay(row.lastMessageTs))
  )
  const completed = today.filter((row) => row.status === 'completed')
  const running = today.filter((row) => runningIds.has(row.rowId))
  return { today, completed, running }
}

export function MobileToday({
  children,
  rows = [],
  overview,
  nowMs,
  progressFilter,
  setProgressFilter,
  onRangeChange,
  onOpenDay,
  onOpenTaskDetail,
  onOpenSession,
  isReadOnly,
  onStopTask,
  onToggleCompletion,
  pendingCompletionId = null
}: TodayProps) {
  const [stopping, setStopping] = useState(false)
  const { start, end } = dayRange(nowMs)
  useEffect(() => {
    onRangeChange(start, end)
  }, [onRangeChange, start, end])
  const active = useMemo(() => {
    const map = new Map<string, (typeof overview.cards)[number]>()
    for (const item of overview.cards) {
      if (item.bucket === 'running' && item.row) map.set(item.row.rowId, item)
    }
    return map
  }, [overview])
  const day = useMemo(() => buildToday(rows, nowMs, new Set(active.keys())), [rows, nowMs, active])
  const labels = { today: t('今日任务'), completed: t('已完成'), running: t('运行中') }
  const date = new Date(nowMs)
  const locale = getLocale()
  const selected = progressFilter ?? 'today'
  const showCalendar = () => onOpenDay(nowMs)
  const total = day.today.length
  const segments = Math.min(36, total)
  return (
    <>
      <MobileMast
        title={t('今天')}
        progress={
          <div className="prog">
            <div className="prose">
              <button onClick={() => setProgressFilter('today')}>
                <span>{t('今日进度')}</span> <strong>{day.completed.length}</strong> / {total} {t('已完成')}
              </button>
              <button className="sub" onClick={() => setProgressFilter('running')}>
                {t('{0} 项运行中', day.running.length)}
                <ChevronRight size={14} />
              </button>
            </div>
            <div className="track" aria-hidden>
              {Array.from({ length: segments || 1 }, (_, i) => (
                <i
                  key={i}
                  className={
                    i < Math.round((day.completed.length * segments) / (total || 1))
                      ? 'done'
                      : i <
                          Math.round(((day.completed.length + day.running.length) * segments) / (total || 1))
                        ? 'live'
                        : ''
                  }
                />
              ))}
            </div>
          </div>
        }
      >
        <button className="when" onClick={showCalendar}>
          <span>
            {date.toLocaleDateString(locale, { month: 'long', day: 'numeric' })}
            {'　'}
            {date.toLocaleDateString(locale, { weekday: 'long' })}
          </span>
          <ChevronRight size={14} />
        </button>
      </MobileMast>
      <MobileBottomSheet
        isOpen={!!progressFilter}
        onClose={() => setProgressFilter(null)}
        title={labels[selected] + ' · ' + day[selected].length}
      >
        {selected === 'today' && (
          <p className="mb-1 text-mobile-meta text-[var(--m-text-muted)]">
            {t('统计今天有排期、有活动或仍在运行的任务，已取消的除外。')}
          </p>
        )}
        <div className="divide-y divide-[var(--m-border)]">
          {day[selected].length === 0 && (
            <p className="text-center py-5 text-[var(--m-text-muted)]">{t('没有符合筛选条件的任务')}</p>
          )}
          {day[selected].map((row) => {
            const item = active.get(row.rowId)
            const eventId =
              item?.eventId ??
              row.plannedBlocks.find((block) => block.startAt < end && block.endAt > start)?.eventId ??
              null
            const completionControl = resolveRowCompletionControl(row)
            const completionPending = pendingCompletionId === row.rowId
            return (
              <div key={row.rowId} className="flex items-center gap-2 py-2">
                {!isReadOnly && onToggleCompletion && (
                  <button
                    type="button"
                    data-mobile-today-complete={row.rowId}
                    aria-label={completionControl.ariaLabel}
                    aria-pressed={completionControl.completed}
                    aria-busy={completionPending}
                    disabled={completionControl.disabled || pendingCompletionId !== null}
                    onClick={(e) => {
                      e.stopPropagation()
                      void onToggleCompletion(row)
                    }}
                    className="mobile-complete-btn"
                  >
                    {completionPending ? (
                      <Loader2 size={16} className="animate-spin text-[var(--brand)]" />
                    ) : (
                      <span
                        className={
                          'mobile-complete-circle' + (completionControl.completed ? ' is-done' : '')
                        }
                      >
                        <Check size={12} strokeWidth={3} />
                      </span>
                    )}
                  </button>
                )}
                <button
                  type="button"
                  className="flex-1 min-w-0 text-left"
                  onClick={() => {
                    setProgressFilter(null)
                    onOpenTaskDetail({ row, eventId })
                  }}
                >
                  <MobileTaskSummary row={row} />
                  {!!item?.startedAt && (
                    <span className="ml-7 text-mobile-meta text-[var(--m-text-muted)]">
                      {t('已运行 {0}', formatDurationCompact(Math.max(60000, nowMs - item.startedAt)))}
                    </span>
                  )}
                </button>
                {row.sessionId && (
                  <button
                    type="button"
                    className="grid place-items-center size-10 text-[var(--m-primary)]"
                    aria-label={t('查看会话') + ' · ' + row.taskTitle}
                    onClick={() => {
                      setProgressFilter(null)
                      onOpenSession(row.rowId)
                    }}
                  >
                    <MessageSquare size={17} />
                  </button>
                )}
                {item && eventId && !isReadOnly && (
                  <button
                    type="button"
                    disabled={stopping}
                    className="min-h-10 flex items-center gap-1 text-sm text-[var(--m-danger)]"
                    onClick={async () => {
                      setStopping(true)
                      try {
                        await onStopTask(eventId)
                      } finally {
                        setStopping(false)
                      }
                    }}
                  >
                    <Square size={13} />
                    {t('停止')}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </MobileBottomSheet>

      {children}
    </>
  )
}
