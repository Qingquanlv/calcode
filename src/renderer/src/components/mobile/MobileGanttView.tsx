import { singlePlannedBlock } from '../../../../shared/calendar-events'
import { localDay, projectLabel, taskStyles } from './mobile-tasks'
import { generateTimeColumns } from '../../utils/gantt-math'
import { MobilePeriodBar, type MobileGanttScale } from './MobilePeriodBar'
import { useCallback, useEffect, useMemo, useRef, useState, type TouchEvent as ReactTouchEvent } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronRight,
  ZoomIn,
  ZoomOut
} from 'lucide-react'
import { getLocale, t } from '../../../../shared/i18n'
import type { GanttRow, TagRecord } from '../../../../shared/types'
import { deriveTagRollupStatus, type TagRollupStatus } from '../../../../shared/workbench'
import { ProviderBrandIcon, toolToBrandPreset } from '../ProviderBrandIcon'

export type { MobileGanttScale }
export type MobileGanttGroupBy = 'project' | 'tag' | 'all'
export type MobileGanttScope = 'window' | 'all'

export interface MobileGanttViewProps {
  rows: GanttRow[]
  tags?: TagRecord[]
  nowMs: number
  day: number
  onDayChange: (day: number) => void
  initialScale?: MobileGanttScale
  initialGroupBy?: MobileGanttGroupBy
  isReadOnly?: boolean
  onSelectRow: (row: GanttRow) => void
  onRescheduleRow?: (row: GanttRow, startAt: number, endAt: number) => Promise<void>
}

const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

// Align the initial viewport to whole ticks, leaving enough room for hour and month labels.
export function ganttColumnWidth(scale: MobileGanttScale, width: number, zoom: number): number {
  const showClock = scale === 'day' || scale === '15min'
  const columns = scale === '3day' ? 3 : scale === 'week' ? 7 : Math.max(1, Math.floor(width / (showClock ? 52 : 40)))
  return Math.max(showClock ? 44 : 32, (width / columns) * zoom)
}

// Keep even a minimum-width task inside the last tick without changing its schedule.
export function ganttBarBounds(leftPx: number, durationPx: number, timelineWidth: number) {
  const minWidth = 32
  const barLeft = Math.max(2, Math.min(timelineWidth - minWidth, leftPx))
  const barWidth = Math.min(timelineWidth - barLeft, Math.max(minWidth, durationPx))
  return { barLeft, barWidth }
}

export function ganttLabelLayout(barLeft: number, barWidth: number, viewLeft: number, viewWidth: number) {
  const viewRight = viewLeft + viewWidth
  const barRight = barLeft + barWidth
  const visibleWidth = Math.max(0, Math.min(viewRight, barRight) - Math.max(viewLeft, barLeft))
  const roomRight = viewRight - barRight - 8
  const roomLeft = barLeft - viewLeft - 8
  const labelBefore = roomRight < 200 && roomLeft > roomRight
  return {
    visibleWidth,
    labelBefore,
    labelWidth: Math.max(0, Math.min(280, labelBefore ? roomLeft : roomRight))
  }
}

const ganttStatus = {
  questioning: { urgency: 0, color: '#AB470A' },
  error: { urgency: 1, color: '#DC2626' },
  answering: { urgency: 2, color: '#2059C5' },
  answered: { urgency: 3, color: '#245BDB' },
  unlinked: { urgency: 4, color: '#5A697E' },
  completed: { urgency: 5, color: '#087354' },
  cancelled: { urgency: 6, color: '#6B7280' }
} satisfies Record<GanttRow['status'], { urgency: number; color: string }>

interface MobileGanttTick {
  ts: number
  label: string
  subLabel?: string
  isMajor: boolean
  isToday: boolean
}

interface MobileGanttTimelineSpec {
  startMs: number
  endMs: number
  unitMs: number
  colWidthPx: number
  totalWidthPx: number
  ticks: MobileGanttTick[]
}

export function MobileGanttView({
  rows: allRows,
  tags = [],
  nowMs,
  day = nowMs,
  onDayChange,
  initialScale = 'week',
  initialGroupBy = 'tag',
  isReadOnly = false,
  onSelectRow,
  onRescheduleRow
}: MobileGanttViewProps) {
  const rows = useMemo(() => allRows.filter(row => row.plannedBlocks.length > 0), [allRows])
  const [scale, setScale] = useState<MobileGanttScale>(initialScale)
  const [groupBy, setGroupBy] = useState<MobileGanttGroupBy>(initialGroupBy)
  useEffect(() => {
    setGroupBy(initialGroupBy)
  }, [initialGroupBy])
  const [scope, setScope] = useState<MobileGanttScope>('window')
  const [zoomFactor, setZoomFactor] = useState(1)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [viewportMetrics, setViewportMetrics] = useState<{ scrollLeft: number; clientWidth: number }>({
    scrollLeft: 0,
    clientWidth: 380
  })
  const [barDrag, setBarDrag] = useState<{
    row: GanttRow
    origStart: number
    origEnd: number
    originX: number
    deltaMs: number
    deltaPx: number
  } | null>(null)
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const touchOriginRef = useRef<{ x: number; y: number } | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const pendingScrollTargetMsRef = useRef<number | null>(null)

  const todayStartMs = localDay(nowMs)
  const locale = getLocale()
  const anchorDayStart = localDay(day)

  const timelineSpec = useMemo<MobileGanttTimelineSpec>(() => {
    const colWidthPx = ganttColumnWidth(scale, viewportMetrics.clientWidth, zoomFactor)
    if (scale === 'day' || scale === '15min') {
      const minutes = scale === '15min' ? 15 : 60
      const startMs = localDay(anchorDayStart, -1)
      const endMs = localDay(anchorDayStart, 2)
      const columns = generateTimeColumns(startMs, endMs, 'day', todayStartMs, minutes)
      return {
        startMs,
        endMs,
        unitMs: minutes * 60_000,
        colWidthPx,
        totalWidthPx: columns.length * colWidthPx,
        ticks: columns.map(({ startAt, label, isToday }) => {
          const d = new Date(startAt)
          const midnight = label === '00:00'
          const date = `${d.getMonth() + 1}/${d.getDate()}`
          return {
            ts: startAt,
            label: scale === 'day' && midnight ? date : label,
            subLabel: scale === '15min' && midnight ? date : undefined,
            isMajor: scale === '15min' ? d.getMinutes() === 0 : midnight,
            isToday
          }
        })
      }
    }

    const daysBefore = scale === '3day' ? 2 : scale === 'week' ? 3 : 7
    const totalDays = scale === '3day' ? 10 : scale === 'week' ? 18 : 42
    const startMs = anchorDayStart - daysBefore * DAY_MS
    return {
      startMs,
      endMs: startMs + totalDays * DAY_MS,
      unitMs: DAY_MS,
      colWidthPx,
      totalWidthPx: totalDays * colWidthPx,
      ticks: Array.from({ length: totalDays }, (_, i) => {
        const ts = startMs + i * DAY_MS
        const d = new Date(ts)
        return {
          ts,
          label: `${d.getDate()}`,
          subLabel:
            d.getDate() === 1
              ? d.toLocaleDateString(locale, { month: 'short' })
              : d.toLocaleDateString(locale, { weekday: 'narrow' }),
          isMajor: d.getDay() === 1 || d.getDate() === 1,
          isToday: ts === todayStartMs
        }
      })
    }
  }, [scale, zoomFactor, todayStartMs, anchorDayStart, viewportMetrics.clientWidth, locale])

  const todayInWindow = nowMs >= timelineSpec.startMs && nowMs <= timelineSpec.endMs
  const todayX = useMemo(() => {
    const ratio = (nowMs - timelineSpec.startMs) / (timelineSpec.endMs - timelineSpec.startMs)
    return Math.max(0, Math.min(timelineSpec.totalWidthPx, ratio * timelineSpec.totalWidthPx))
  }, [nowMs, timelineSpec])
  const todayXRef = useRef(todayX)
  todayXRef.current = todayX

  const syncViewportMetrics = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    setViewportMetrics({
      scrollLeft: el.scrollLeft,
      clientWidth: el.clientWidth || 380
    })
  }, [])

  const hasRows = rows.length > 0
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const observer = new ResizeObserver(syncViewportMetrics)
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasRows, syncViewportMetrics])

  const alignToTick = useCallback((x: number) => {
    const step = timelineSpec.colWidthPx
    return Math.max(0, Math.round(x / step) * step)
  }, [timelineSpec.colWidthPx])

  const scrollToTimestamp = useCallback(
    (targetMs: number) => {
      const span = timelineSpec.endMs - timelineSpec.startMs
      if (targetMs < timelineSpec.startMs || targetMs > timelineSpec.endMs) {
        pendingScrollTargetMsRef.current = targetMs
        onDayChange(localDay(targetMs))
        return
      }
      const el = scrollRef.current
      if (!el) return
      const ratio = (targetMs - timelineSpec.startMs) / span
      const targetX = ratio * timelineSpec.totalWidthPx
      el.scrollTo({ left: alignToTick(targetX - el.clientWidth * 0.25), behavior: 'smooth' })
    },
    [timelineSpec, onDayChange, alignToTick]
  )

  const scrollToToday = useCallback(() => {
    if (anchorDayStart !== todayStartMs) {
      pendingScrollTargetMsRef.current = nowMs
      onDayChange(todayStartMs)
      return
    }
    const el = scrollRef.current
    if (!el) return
    const target = alignToTick(todayXRef.current - el.clientWidth * 0.28)
    el.scrollTo({ left: target, behavior: 'smooth' })
  }, [anchorDayStart, todayStartMs, onDayChange, nowMs, alignToTick])

  // Position horizontally on mount, scale switch, or explicit period navigation —
  // never on the 30-second nowMs ticker so user horizontal scrolling is never hijacked.
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const pendingTarget = pendingScrollTargetMsRef.current
    if (pendingTarget !== null) {
      pendingScrollTargetMsRef.current = null
      const span = timelineSpec.endMs - timelineSpec.startMs
      const ratio = Math.max(0, Math.min(1, (pendingTarget - timelineSpec.startMs) / span))
      el.scrollLeft = alignToTick(ratio * timelineSpec.totalWidthPx - el.clientWidth * 0.25)
    } else if (anchorDayStart === todayStartMs) {
      el.scrollLeft = alignToTick(todayXRef.current - el.clientWidth * 0.28)
    } else {
      el.scrollLeft = alignToTick((anchorDayStart - timelineSpec.startMs) / timelineSpec.unitMs * timelineSpec.colWidthPx)
    }
    syncViewportMetrics()
  }, [hasRows, scale, anchorDayStart, todayStartMs, timelineSpec.startMs, timelineSpec.endMs, timelineSpec.totalWidthPx, syncViewportMetrics, alignToTick])

  const shiftWindow = (dir: -1 | 1) => {
    const step = scale === '15min' ? 1 : scale === 'day' ? 2 : scale === '3day' ? 5 : scale === 'week' ? 7 : 21
    onDayChange(localDay(anchorDayStart, dir * step))
  }

  // Block native scroll while long-press dragging a Gantt bar horizontally
  useEffect(() => {
    const el = scrollRef.current
    if (!el || !barDrag) return
    const block = (ev: TouchEvent) => ev.preventDefault()
    el.addEventListener('touchmove', block, { passive: false })
    return () => el.removeEventListener('touchmove', block)
  }, [barDrag !== null])

  const cancelBarLongPress = () => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }

  const handleBarTouchStart = (row: GanttRow, startAt: number, endAt: number, e: ReactTouchEvent) => {
    if (isReadOnly || !onRescheduleRow || !singlePlannedBlock(row)) return
    const touch = e.touches[0]
    if (!touch) return
    touchOriginRef.current = { x: touch.clientX, y: touch.clientY }
    cancelBarLongPress()
    longPressTimerRef.current = setTimeout(() => {
      try {
        navigator.vibrate?.(12)
      } catch {
        // Ignore haptic failure
      }
      setBarDrag({
        row,
        origStart: startAt,
        origEnd: endAt,
        originX: touch.clientX,
        deltaMs: 0,
        deltaPx: 0
      })
    }, 300)
  }

  const handleBarTouchMove = (e: ReactTouchEvent) => {
    const touch = e.touches[0]
    if (!touch) return
    if (!barDrag) {
      if (touchOriginRef.current) {
        const dx = Math.abs(touch.clientX - touchOriginRef.current.x)
        const dy = Math.abs(touch.clientY - touchOriginRef.current.y)
        if (dx > 8 || dy > 8) cancelBarLongPress()
      }
      return
    }
    const dx = touch.clientX - barDrag.originX
    const spanTotal = timelineSpec.endMs - timelineSpec.startMs
    const rawDeltaMs = (dx / timelineSpec.totalWidthPx) * spanTotal
    const snapUnit = scale === '15min' || scale === 'day' ? 15 * 60_000 : scale === '3day' ? 30 * 60_000 : HOUR_MS
    const snappedMs = Math.round(rawDeltaMs / snapUnit) * snapUnit
    const snappedPx = (snappedMs / spanTotal) * timelineSpec.totalWidthPx
    setBarDrag((prev) => (prev ? { ...prev, deltaMs: snappedMs, deltaPx: snappedPx } : null))
  }

  const handleBarTouchEnd = async () => {
    cancelBarLongPress()
    touchOriginRef.current = null
    if (!barDrag) return
    const { row, origStart, origEnd, deltaMs } = barDrag
    setBarDrag(null)
    if (deltaMs !== 0 && onRescheduleRow) {
      await onRescheduleRow(row, origStart + deltaMs, origEnd + deltaMs)
    }
  }

  const { groups, visibleCount, inWindowCount } = useMemo(() => {
    const entries = rows.map(row => {
      // Display width is clamped in pixels. Session history never changes the scheduled interval.
      const startAt = Math.min(...row.plannedBlocks.map(block => block.startAt))
      const endAt = Math.max(...row.plannedBlocks.map(block => block.endAt))
      const overlaps = endAt > timelineSpec.startMs && startAt < timelineSpec.endMs
      const { urgency, color } = ganttStatus[row.status]
      return { row, startAt, endAt, overlaps, urgency, color, latest: Math.max(endAt, row.lastMessageTs ?? 0) }
    })
    const inWindow = entries.filter(({ row, overlaps }) =>
      overlaps || row.status === 'answering' || row.status === 'questioning' || row.status === 'error'
    )
    const visible = scope === 'window' && inWindow.length ? inWindow : entries
    // Rank tasks and groups by the same key. Each group takes the score of its first task.
    type Entry = (typeof entries)[number]
    const compare = (a: Entry, b: Entry) =>
      Number(b.overlaps) - Number(a.overlaps) || a.urgency - b.urgency || b.latest - a.latest
    const tagNameById = new Map(tags.map((item) => [item.id, item.name]))
    const map = new Map<string, Entry[]>()
    for (const entry of visible) {
      const { row } = entry
      const resolvedTagName = row.tagName?.trim() || (row.tagId ? tagNameById.get(row.tagId)?.trim() : '')
      const key =
        groupBy === 'all'
          ? t('全部任务')
          : groupBy === 'tag'
            ? resolvedTagName
              ? `#${resolvedTagName}`
              : row.tagId
                ? `#${t('未命名标签')}`
                : t('独立任务')
            : projectLabel(row)
      const list = map.get(key) ?? []
      list.push(entry)
      map.set(key, list)
    }
    const groups = Array.from(map, ([name, items]) => ({ name, items: items.sort(compare) }))
    groups.sort((a, b) => compare(a.items[0], b.items[0]))
    return { groups, visibleCount: visible.length, inWindowCount: inWindow.length }
  }, [rows, tags, scope, groupBy, timelineSpec.startMs, timelineSpec.endMs])

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden" data-mobile-gantt="">
      <MobilePeriodBar kind="gantt" anchorMs={anchorDayStart} onShift={shiftWindow} onToday={scrollToToday}
        view={scale} onViewChange={setScale} count={visibleCount}>
        <div className="flex flex-wrap items-center justify-between gap-1 text-mobile-meta">
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              onClick={() => setScope((prev) => (prev === 'window' ? 'all' : 'window'))}
              className="min-h-10 px-2 shrink-0 text-[var(--m-primary)] cursor-pointer touch-manipulation"
            >
              {scope === 'window' && inWindowCount > 0
                ? t('窗口内 {0}', visibleCount)
                : t('全部 {0}', rows.length)}
            </button>

            {(
              [
                { id: 'tag', label: t('按标签') },
                { id: 'project', label: t('按项目') },
                { id: 'all', label: t('不分组') }
              ] as const
            ).map((g) => (
              <button
                key={g.id}
                type="button"
                aria-pressed={groupBy === g.id}
                onClick={() => setGroupBy(g.id)}
                className="min-h-10 px-2 rounded-md shrink-0 cursor-pointer touch-manipulation text-[var(--m-text-secondary)] aria-pressed:bg-[var(--m-soft)] aria-pressed:text-[var(--m-primary)]"
              >
                {g.label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={() => setZoomFactor((z) => Math.max(0.65, Number((z - 0.2).toFixed(2))))}
              aria-label={t('缩小时间轴')}
              className="size-10 flex items-center justify-center cursor-pointer touch-manipulation"
            >
              <ZoomOut className="w-4 h-4" />
            </button>
            <button
              type="button"
              onClick={() => setZoomFactor((z) => Math.min(2, Number((z + 0.2).toFixed(2))))}
              aria-label={t('放大时间轴')}
              className="size-10 flex items-center justify-center cursor-pointer touch-manipulation"
            >
              <ZoomIn className="w-4 h-4" />
            </button>
          </div>
        </div>
      </MobilePeriodBar>

      {/* Live Horizontal Drag Reschedule Banner */}
      {barDrag && (
        <div
          className="px-3 py-1.5 text-mobile-meta font-semibold text-center shrink-0"
          style={{ backgroundColor: 'var(--m-solid)', color: '#FFFFFF' }}
        >
          {(() => {
            const nextStart = new Date(barDrag.origStart + barDrag.deltaMs)
            const nextEnd = new Date(barDrag.origEnd + barDrag.deltaMs)
            const pad = (n: number) => String(n).padStart(2, '0')
            return t(
              '拖动改期：{0} → {1}',
              barDrag.row.taskTitle,
              `${nextStart.getMonth() + 1}/${nextStart.getDate()} ${pad(nextStart.getHours())}:${pad(nextStart.getMinutes())}-${pad(nextEnd.getHours())}:${pad(nextEnd.getMinutes())}`
            )
          })()}
        </div>
      )}

      {/* Synchronized Horizontal + Vertical Scroll Timeline Canvas */}
      {rows.length === 0 ? (
        <div
          className="flex-1 flex items-center justify-center p-6 text-center text-sm"
          style={{ color: 'var(--m-text-secondary)' }}
        >
          {t('当前时间范围内暂无甘特图任务，点击右上角“+”可快速创建。')}
        </div>
      ) : (
        <div
          ref={scrollRef}
          onScroll={syncViewportMetrics}
          className="flex-1 min-h-0 overflow-auto relative"
          style={{ WebkitOverflowScrolling: 'touch', backgroundColor: 'var(--m-surface)' }}
        >
          <div style={{ width: `${timelineSpec.totalWidthPx}px`, minHeight: '100%' }} className="relative pb-10">
            {/* Full-Height Subtle Vertical Grid Columns */}
            <div className="absolute inset-0 flex pointer-events-none">
              {timelineSpec.ticks.map((tick) => (
                <div
                  key={`grid-${tick.ts}`}
                  className="shrink-0 h-full"
                  style={{
                    width: `${timelineSpec.colWidthPx}px`,
                    borderRight: '1px solid var(--m-border)',
                    opacity: 0.45,
                    backgroundColor: tick.isToday && scale !== '15min' ? 'var(--m-primary-container)' : undefined
                  }}
                />
              ))}
            </div>

            {/* Sticky Time Axis Header */}
            <div
              className="sticky top-0 z-20 h-9 flex items-stretch"
              style={{
                backgroundColor: 'var(--m-surface)',
                borderBottom: '1px solid var(--m-border)'
              }}
            >
              {timelineSpec.ticks.map((tick) => (
                <div
                  key={tick.ts}
                  className="shrink-0 flex flex-col items-center justify-center text-mobile-meta tabular-nums select-none"
                  style={{
                    width: `${timelineSpec.colWidthPx}px`,
                    borderRight: '1px solid var(--m-border)',
                    fontWeight: tick.isMajor || (tick.isToday && scale !== '15min') ? 600 : 400,
                    color: tick.isToday && (scale !== '15min' || tick.isMajor)
                      ? 'var(--m-primary)'
                      : tick.isMajor
                        ? 'var(--m-text-primary)'
                        : 'var(--m-text-secondary)'
                  }}
                >
                  <span>{tick.label}</span>
                  {tick.subLabel ? <span className="text-xs">{tick.subLabel}</span> : null}
                </div>
              ))}
            </div>

            {/* Today Vertical Marker Line */}
            {todayInWindow && (
              <div
                className="absolute top-0 bottom-0 w-px bg-[var(--m-primary)] opacity-60 z-[1] pointer-events-none"
                style={{ left: `${todayX}px` }}
              >
                <div className="w-2.5 h-2.5 -ml-[4px] rounded-full bg-[var(--m-primary)]" />
              </div>
            )}

            {/* Grouped Feishu Single-Row Task Tracks */}
            {groups.map((group) => {
              const collapsed = Boolean(collapsedGroups[group.name])
              const groupTagId = groupBy === 'tag' ? group.items[0]?.row.tagId ?? null : null
              const groupTag = groupTagId ? tags.find((item) => item.id === groupTagId) : undefined
              const tagRollup: TagRollupStatus | null =
                groupBy === 'tag' && groupTagId
                  ? deriveTagRollupStatus(
                      groupTag ?? {},
                      group.items.map(({ row }) => ({
                        status: row.status === 'answering' ? 'running' : row.status === 'error' ? 'failed' : row.status,
                        runState:
                          row.completion || row.status === 'completed'
                            ? 'completed'
                            : row.status === 'answering'
                              ? 'running'
                              : row.status === 'questioning'
                                ? 'waiting_human'
                                : row.status === 'error'
                                  ? 'failed'
                                  : undefined,
                        closedAt: row.completion ? 1 : null
                      })),
                      []
                    )
                  : null
              const rollupLabel =
                tagRollup === 'closed'
                  ? t('已收口')
                  : tagRollup === 'plan_pending'
                    ? t('草案待确认')
                    : tagRollup === 'waiting_reply'
                      ? t('待答复')
                      : tagRollup === 'error'
                        ? t('已报错')
                        : tagRollup === 'waiting_review'
                          ? t('待验收')
                          : tagRollup === 'ready_to_close'
                            ? t('待整单收口')
                            : null
              return (
                <div key={group.name} className="relative">
                  {/* Sticky Group Header */}
                  <div
                    className="min-h-11 flex items-center relative z-[2]"
                    style={{
                      backgroundColor: 'var(--m-surface-elevated)',
                      borderBottom: '1px solid var(--m-border)'
                    }}
                  >
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedGroups((prev) => ({ ...prev, [group.name]: !prev[group.name] }))
                      }
                      aria-expanded={!collapsed}
                      className="sticky left-2 min-h-11 max-w-[calc(100vw-16px)] z-[15] inline-flex items-center gap-1.5 px-2 py-1 text-sm font-semibold cursor-pointer touch-manipulation"
                      style={{
                        backgroundColor: 'var(--m-surface-elevated)',
                        color: 'var(--m-text-primary)'
                      }}
                    >
                      {collapsed ? (
                        <ChevronRight className="w-3.5 h-3.5" />
                      ) : (
                        <ChevronDown className="w-3.5 h-3.5" />
                      )}
                      <span className="min-w-0 text-left [overflow-wrap:anywhere]">{group.name}</span>
                      <span
                        className="shrink-0 text-xs tabular-nums"
                        style={{
                          color: 'var(--m-text-secondary)'
                        }}
                      >
                        {group.items.length}
                      </span>
                      {rollupLabel && (
                        <span
                          data-mobile-tag-rollup={tagRollup ?? undefined}
                          className="shrink-0 text-xs font-medium"
                          style={{
                            color:
                              tagRollup === 'error'
                                ? 'var(--m-danger, #B42318)'
                                : tagRollup === 'ready_to_close'
                                  ? 'var(--m-ok, #087354)'
                                  : 'var(--m-warn, #B45309)'
                          }}
                        >
                          {rollupLabel}
                        </span>
                      )}
                    </button>
                  </div>

                  {!collapsed &&
                    group.items.map(({ row, startAt, endAt, color: barColor }) => {
                      const spanTotal = timelineSpec.endMs - timelineSpec.startMs
                      const beforeWindow = endAt <= timelineSpec.startMs
                      const afterWindow = startAt >= timelineSpec.endMs
                      const clampedStart = Math.max(timelineSpec.startMs, startAt)
                      const clampedEnd = Math.min(timelineSpec.endMs, endAt)
                      const leftPx = ((clampedStart - timelineSpec.startMs) / spanTotal) * timelineSpec.totalWidthPx
                      const rawWidthPx = ((clampedEnd - clampedStart) / spanTotal) * timelineSpec.totalWidthPx
                      const { barLeft, barWidth } = ganttBarBounds(leftPx, rawWidthPx, timelineSpec.totalWidthPx)
                      const statusLabel = taskStyles[row.status].label()

                      const viewLeft = viewportMetrics.scrollLeft
                      const viewRight = viewportMetrics.scrollLeft + viewportMetrics.clientWidth
                      const offScreenLeft = !beforeWindow && !afterWindow && barLeft + barWidth < viewLeft + 20
                      const offScreenRight = !beforeWindow && !afterWindow && barLeft > viewRight - 36
                      const { visibleWidth, labelBefore, labelWidth } = ganttLabelLayout(
                        barLeft, barWidth, viewLeft, viewportMetrics.clientWidth
                      )
                      const barFitsTitle = visibleWidth >= 120
                      const brandPreset = toolToBrandPreset(row.tool)

                      const isDraggingThis = barDrag?.row.rowId === row.rowId
                      const dragShiftPx = isDraggingThis ? barDrag.deltaPx : 0

                      return (
                        <div
                          key={row.rowId}
                          onClick={() => {
                            if (!barDrag) onSelectRow(row)
                          }}
                          className="min-h-[46px] relative z-[2] flex items-center cursor-pointer mobile-gantt-track"
                          style={{ borderBottom: '1px solid var(--m-border)' }}
                        >
                          {beforeWindow || afterWindow ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                scrollToTimestamp(startAt)
                              }}
                              aria-label={`${t('跳转到该任务排期')} · ${row.taskTitle}`}
                              className="sticky left-2.5 z-[15] inline-flex items-center gap-2 min-h-11 w-[94vw] px-1.5 py-1 text-mobile-meta cursor-pointer touch-manipulation"
                              style={{
                                backgroundColor: 'var(--m-surface)',
                                color: 'var(--m-text-muted)'
                              }}
                            >
                              <span
                                className="w-2 h-2 rounded-full shrink-0"
                                style={{ backgroundColor: barColor }}
                              />
                              <span className="min-w-0 text-left [overflow-wrap:anywhere]" style={{ color: 'var(--m-text-primary)' }}>
                                {row.taskTitle}
                              </span>
                              <span className="text-xs max-w-[45%] ml-auto shrink-0">
                                {beforeWindow ? t('← 排期在当前窗口之前') : t('排期在当前窗口之后 →')}
                              </span>
                            </button>
                          ) : (
                            <>
                              <div
                                onTouchStart={(e) => handleBarTouchStart(row, startAt, endAt, e)}
                                onTouchMove={handleBarTouchMove}
                                onTouchEnd={() => void handleBarTouchEnd()}
                                onTouchCancel={() => {
                                  cancelBarLongPress()
                                  setBarDrag(null)
                                }}
                                className={`absolute rounded px-2 flex items-center gap-1.5 select-none before:absolute before:inset-x-0 ${
                                  barFitsTitle ? 'top-[5px] h-9 before:-inset-y-1' : 'top-[9px] h-7 before:-inset-y-2'
                                }`}
                                style={{
                                  left: `${barLeft + dragShiftPx}px`,
                                  width: `${barWidth}px`,
                                  backgroundColor: barColor,
                                  color: '#FFFFFF',
                                  zIndex: isDraggingThis ? 30 : 5,
                                  opacity: isDraggingThis ? 0.92 : 1,
                                  transform: isDraggingThis ? 'scale(1.04)' : undefined
                                }}
                              >
                                {row.status === 'answering' && (
                                  <span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse shrink-0" />
                                )}
                                {brandPreset && barWidth >= 46 && (
                                  <ProviderBrandIcon presetId={brandPreset} className="size-3.5 shrink-0 text-white" />
                                )}
                                {barFitsTitle && (
                                  <span className="sticky left-2.5 text-mobile-meta leading-4 line-clamp-2 [overflow-wrap:anywhere]"
                                    style={{ maxWidth: visibleWidth - (row.status === 'answering' ? 32 : 20) - (brandPreset ? 18 : 0) }}>
                                    {row.taskTitle}
                                  </span>
                                )}
                              </div>

                              {/* Adjacent Label when the bar is narrow (e.g. 1-2h task on Week/Month scale) */}
                              {!barFitsTitle && !offScreenLeft && !offScreenRight && (
                                <div
                                  className="absolute z-[2] inset-y-0.5 flex items-center gap-1.5 px-2 rounded-lg pointer-events-none"
                                  style={{
                                    left: labelBefore ? barLeft - 4 : barLeft + barWidth + 4,
                                    width: 'max-content',
                                    maxWidth: labelWidth,
                                    transform: labelBefore ? 'translateX(-100%)' : undefined,
                                    backgroundColor: 'var(--m-surface)'
                                  }}
                                >
                                  <span className="min-w-0 text-sm font-medium leading-[18px] line-clamp-2 [overflow-wrap:anywhere]" style={{ color: 'var(--m-text-primary)' }}>
                                    {row.taskTitle}
                                  </span>
                                  <span className="text-xs font-medium shrink-0" style={{ color: 'var(--m-text-secondary)' }}>
                                    {statusLabel}
                                  </span>
                                </div>
                              )}

                              {/* Keep the task identifiable on either side of the viewport. */}
                              {(offScreenLeft || offScreenRight) && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    scrollToTimestamp(startAt)
                                  }}
                                  aria-label={`${t('跳转到该任务排期')} · ${row.taskTitle}`}
                                  className={`sticky z-[16] h-11 px-2 inline-flex items-center gap-1 text-mobile-meta cursor-pointer touch-manipulation ${offScreenLeft ? 'left-2 ml-2' : 'right-2 ml-auto mr-2'}`}
                                  style={{
                                    backgroundColor: 'var(--m-surface)',
                                    color: 'var(--m-text-primary)'
                                  }}
                                >
                                  {offScreenLeft && <ArrowLeft className="w-3.5 h-3.5" style={{ color: barColor }} />}
                                  <span className="max-w-[60vw] line-clamp-2 text-left leading-[18px] [overflow-wrap:anywhere]">{row.taskTitle}</span>
                                  {offScreenRight && <ArrowRight className="w-3.5 h-3.5" style={{ color: barColor }} />}
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      )
                    })}
                </div>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
