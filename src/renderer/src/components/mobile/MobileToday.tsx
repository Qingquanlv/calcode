import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { ChevronRight, MessageSquare, Square } from 'lucide-react'
import { getLocale, t } from '../../../../shared/i18n'
import type { CalendarEventItem, GanttRow } from '../../../../shared/types'
import { MobileMast } from './MobileMast'
import { taskStyles, clock, toolLabel, projectLabel } from './mobile-tasks'
import { MobileBottomSheet } from './MobileBottomSheet'
import type { MobileHomeViewProps } from './MobileHomeView'
import { MobileTaskSummary } from './MobileTaskSummary'
import { formatDurationCompact } from '../../utils/dashboard-format'

export type ProgressFilter = 'today' | 'completed' | 'running'

type TodayProps = Pick<
  MobileHomeViewProps,
  | 'rows'
  | 'events'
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
> & { children: ReactNode }

function dayRange(now: number) {
  const date = new Date(now)
  const start = date.setHours(0, 0, 0, 0)
  return { start, end: date.setDate(date.getDate() + 1) }
}

// Use a half-open local day so midnight boundaries and daylight saving transitions work.
export function buildToday(
  rows: GanttRow[],
  events: CalendarEventItem[],
  now: number,
  runningIds: Set<string>
) {
  const { start, end } = dayRange(now)
  const overlaps = (item: { startAt: number; endAt: number }) => item.startAt < end && item.endAt > start
  const inDay = (timestamp?: number | null) => timestamp != null && timestamp >= start && timestamp < end
  const byEvent = new Map<string, GanttRow>()
  const today = rows.filter((row) => {
    for (const block of row.plannedBlocks) byEvent.set(block.eventId, row)
    return (
      row.status !== 'cancelled' &&
      (row.plannedBlocks.some(overlaps) ||
        runningIds.has(row.rowId) ||
        inDay(row.startedAt) ||
        inDay(row.endedAt) ||
        inDay(row.lastMessageTs))
    )
  })
  const completed = today.filter((row) => row.status === 'completed')
  const running = today.filter((row) => runningIds.has(row.rowId))
  const agenda = events.filter(overlaps).sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt)
  const timed = agenda.filter((event) => !event.allDay)
  const current = timed.filter((event) => event.startAt <= now && now < event.endAt)
  const upcoming = timed.filter((event) => event.startAt > now)
  const past = timed.filter((event) => event.endAt <= now)
  // Put the current and next appointments first. Fall back to all-day and most recent past events.
  const preview = [
    ...current.slice(0, 1),
    ...upcoming.slice(0, 1),
    ...current.slice(1),
    ...upcoming.slice(1),
    ...agenda.filter((event) => event.allDay),
    ...past.reverse()
  ]
    .slice(0, 2)
    .sort((a, b) => a.startAt - b.startAt)
  return { today, completed, running, byEvent, agenda, preview, next: upcoming[0] }
}

export function MobileToday({
  children,
  rows = [],
  events = [],
  overview,
  nowMs,
  progressFilter,
  setProgressFilter,
  onRangeChange,
  onOpenDay,
  onOpenTaskDetail,
  onOpenSession,
  isReadOnly,
  onStopTask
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
  const day = useMemo(
    () => buildToday(rows, events, nowMs, new Set(active.keys())),
    [rows, events, nowMs, active]
  )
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
            return (
              <div key={row.rowId} className="flex items-center gap-2 py-2">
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
      <section className="sectionwrap">
        <div className="heading">
          <h2>
            {t('今日日程')}
            <small>{day.agenda.length}</small>
          </h2>
          <button type="button" onClick={showCalendar} className="more">
            {t('查看全天')}
            <ChevronRight size={15} />
          </button>
        </div>
        {!day.agenda.length && <p className="empty">{t('今天暂无日程')}</p>}
        <div>
          {day.preview.map((event) => {
            const row = day.byEvent.get(event.eventId)
            const state = row && taskStyles[row.status]
            const label =
              state?.label() ??
              (event.endAt <= nowMs ? t('已结束') : event.startAt <= nowMs ? t('进行中') : t('接下来'))
            return (
              <button
                type="button"
                className="event"
                key={event.eventId}
                data-tone={state?.tone ?? 'brand'}
                onClick={() => onOpenTaskDetail({ row: row ?? null, eventId: event.eventId })}
              >
                <time>
                  {event.allDay ? t('全天') : clock(Math.max(start, event.startAt))}
                  {!event.allDay && <small>{event.endAt >= end ? '24:00' : clock(event.endAt)}</small>}
                </time>
                <span className="rail" />
                <span className="lines">
                  <b>{row?.taskTitle || event.title}</b>
                  <small>
                    {row
                      ? [projectLabel(row), toolLabel(row)].filter(Boolean).join(' · ')
                      : event.calendarName}
                  </small>
                </span>
                <span className="tag">{label}</span>
              </button>
            )
          })}
        </div>
      </section>
    </>
  )
}
