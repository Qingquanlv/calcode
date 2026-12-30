import { MyTime, type Workbench } from './Workbench'
import { readGanttPlans } from '../utils/calendar-snapshot'
import { getLanguagePreference, getLocale, subscribeLanguage, t } from '../../../shared/i18n'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Calendar, ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react'
import type { GanttPlan, GanttRow } from '../../../shared/types'
import {
  focusDay,
  generateTimeColumns,
  groupRowsByMode,
  type DaySlotMinutes,
  type GanttGroupBy,
  type ZoomScale
} from '../utils/gantt-math'
import type { TimeRange, TimeWindow } from '../utils/time-range'
import type { TaskSortBy } from '../utils/task-filters'
import { daySelection, locatePlanRows, planFocus, type AgendaItem } from '../utils/mini-calendar'
import { TimeRangePicker } from './TimeRangePicker'
import { moveMenuFocus } from '../utils/menu-keyboard'
import { GanttTimeline, GanttTimelineHeader } from './GanttTimeline'
import { COLLAPSED_LEFT_WIDTH, ProjectGroupTable, ProjectTableHeader } from './ProjectGroupTable'
import { ganttRowTop, ganttWindow, layoutGanttGroups, SCROLL_STEP } from '../utils/gantt-window'
import { TASK_ROW_HEIGHT } from '../utils/ui-tokens'
import { useLiveNowMs } from '../utils/use-live-now'

// Horizontal positioning only changes the timeline.
const MemoizedProjectGroupTable = memo(ProjectGroupTable)

export interface GanttViewport {
  boardWidth: number
  viewportWidth: number
  viewportHeight: number
}

export interface GanttBoardProps {
  attentionOnly?: boolean
  workbench?: Workbench
  onWorkEvent?: (time:number,id:string)=>void
  lastViewport?: React.RefObject<GanttViewport | null>
  sidebar: HTMLDivElement | null
  refreshTick: number
  onToast: (message: string) => void
  allRows: GanttRow[]
  onShowAll: () => void
  onOpenCalendar: () => void
  onJumpToCalendar?: (row?: GanttRow) => void
  anchorDate: number
  rows: GanttRow[]
  sortBy?: TaskSortBy
  scale: ZoomScale
  onScaleChange: (scale: ZoomScale, focusMs?: number) => void
  timeWindow: TimeWindow
  customRange: boolean
  onApplyRange: (range: TimeRange) => void
  nowMs: number
  isLoading: boolean
  loadError: string | null
  onRetry: () => void
  selectedRowId: string | null
  focusTarget?: { rowId: string; timeMs: number | null; nonce: number } | null
  onFocusTargetHandled?: () => void
  onNavigateRange: (direction: -1 | 1) => void
  onGoToday: () => void
  onJumpToTimestamp: (targetMs: number, row: GanttRow, displayTime?: number) => void
  onSelectRow: (row: GanttRow) => void
  attachedRowIds?: ReadonlySet<string>
  autoAttachOnClick?: boolean
  onAttachRowToChat?: (
    row: GanttRow,
    options?: { openMainChat?: boolean; toggle?: boolean }
  ) => void
  onToggleCompletion: (row: GanttRow) => void
  pendingCompletionId: string | null
  onOpenNative: (row: GanttRow, mode?: 'default' | 'desktop' | 'terminal') => void
  onOpenBindModal: (row: GanttRow) => void
}

const SCALE_TABS: ReadonlyArray<{ value: ZoomScale; label: string }> = [
  { value: 'day', get label() { return t('日') } },
  { value: 'week', get label() { return t('周') } },
  { value: 'month', get label() { return t('月') } }
]

const DEFAULT_LEFT_WIDTH = 336
const MIN_LEFT_WIDTH = 270
const MAX_LEFT_WIDTH = 700

interface ZoomStep {
  scale: ZoomScale
  daySlotMinutes: DaySlotMinutes
  label: string
}

const ZOOM_STEPS: readonly ZoomStep[] = [
  { scale: 'month', daySlotMinutes: 60, get label() { return t('月') } },
  { scale: 'week', daySlotMinutes: 60, get label() { return t('周') } },
  { scale: 'day', daySlotMinutes: 60, get label() { return t('1小时') } },
  { scale: 'day', daySlotMinutes: 30, get label() { return t('30分') } },
  { scale: 'day', daySlotMinutes: 15, get label() { return t('15分') } },
  { scale: 'day', daySlotMinutes: 5, get label() { return t('5分') } },
  { scale: 'day', daySlotMinutes: 1, get label() { return t('1分') } }
] as const

function readPreference(key: string) {
  try {
    return localStorage.getItem('calcode:' + key)
  } catch {
    return null
  }
}

function savePreference(key: string, value: string | number | boolean) {
  try {
    localStorage.setItem('calcode:' + key, String(value))
  } catch {
    // ignore storage errors
  }
}

// A plan snapshot only affects the mini calendar. Its arrival must not
// reconcile both gantt panes during a section switch.
function GanttDatePicker({
  refreshTick, sidebar, anchorDate, today, timeWindow, customRange,
  onScaleChange, onApplyRange, locatePlan
}: Pick<GanttBoardProps,
  'refreshTick' | 'sidebar' | 'anchorDate' | 'timeWindow' | 'customRange' | 'onScaleChange' | 'onApplyRange'
> & {
  today: number
  locatePlan: (day: number, plan: AgendaItem) => void
}) {
  const [plans, setPlans] = useState<GanttPlan[] | null>()
  useEffect(() => {
    let cancelled = false
    async function reload() {
      try {
        const items = await readGanttPlans(window.api)
        if (!cancelled) setPlans(items)
      } catch {
        if (!cancelled) setPlans(null)
      }
    }
    void reload()
    return () => { cancelled = true }
  }, [refreshTick])

  return (
    <TimeRangePicker
      preview={{
        sidebar, anchor: anchorDate, today, plans: true, events: plans ?? [],
        emptyMessage: plans === undefined ? '' : plans ? t('当天没有任务计划') : t('无法读取任务计划'),
        onOpenDay: day => onScaleChange('day', focusDay(day)),
        onLocate: locatePlan
      }}
      range={timeWindow}
      label={timeWindow.label}
      custom={customRange}
      onApply={onApplyRange}
    />
  )
}

export const GanttBoard = memo(function GanttBoard({
  workbench, onWorkEvent, attentionOnly,
  lastViewport,
  sidebar,
  refreshTick,
  onToast,
  allRows,
  onShowAll,
  onOpenCalendar,
  onJumpToCalendar,
  anchorDate,
  rows,
  sortBy = 'default',
  scale,
  onScaleChange,
  timeWindow,
  customRange,
  onApplyRange,
  nowMs,
  isLoading,
  loadError,
  onRetry,
  selectedRowId,
  focusTarget,
  onFocusTargetHandled,
  onNavigateRange,
  onGoToday,
  onJumpToTimestamp,
  onSelectRow,
  attachedRowIds,
  autoAttachOnClick = false,
  onAttachRowToChat,
  onToggleCompletion,
  pendingCompletionId,
  onOpenNative,
  onOpenBindModal
}: GanttBoardProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const { rangeStart, rangeEnd } = timeWindow
  const boardRef = useRef<HTMLElement>(null)
  const [preferredWidth, setPreferredWidth] = useState(() => {
    const width = Number(readPreference('gantt-width'))
    return width >= MIN_LEFT_WIDTH && width <= MAX_LEFT_WIDTH ? width : DEFAULT_LEFT_WIDTH
  })
  // Reuse measurements only, never task rows or scroll position. The initial
  // layout effect corrects any changes while the calendar was visible.
  const [{ boardWidth, viewportWidth, viewportHeight }, setViewport] = useState<GanttViewport>(
    () => lastViewport?.current ?? { boardWidth: 0, viewportWidth: 840, viewportHeight: 800 }
  )
  const maxLeftWidth = boardWidth ? Math.min(MAX_LEFT_WIDTH, Math.round(boardWidth * 0.58)) : DEFAULT_LEFT_WIDTH
  const leftWidth = Math.min(preferredWidth, maxLeftWidth)
  const totalRows = allRows.length
  const filteredOut = !rows.length && totalRows > 0
  const [isLeftCollapsed, setIsLeftCollapsed] = useState(() => readPreference('gantt-collapsed') === 'true')
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null)
  const [scrollLeft, setScrollLeft] = useState(0)
  const [daySlotMinutes, setDaySlotMinutes] = useState<DaySlotMinutes>(() => {
    const minutes = Number(readPreference('day-slot-minutes'))
    return ZOOM_STEPS.find(step => step.daySlotMinutes === minutes)?.daySlotMinutes ?? 30
  })
  const [groupBy, setGroupBy] = useState<GanttGroupBy>(() =>
    readPreference('gantt-group') === 'project' ? 'project' : 'task'
  )
  const [collapsed, setCollapsed] = useState(() => {
    const empty = { task: new Set<string>(), project: new Set<string>() }
    const raw = readPreference('gantt-collapsed-groups')
    if (!raw) return empty
    try {
      const parsed = JSON.parse(raw) as { task?: unknown; project?: unknown }
      return {
        task: new Set(Array.isArray(parsed.task) ? parsed.task.filter((k): k is string => typeof k === 'string') : []),
        project: new Set(Array.isArray(parsed.project) ? parsed.project.filter((k): k is string => typeof k === 'string') : [])
      }
    } catch {
      return empty
    }
  })
  const collapsedProjects = collapsed[groupBy]

  const headerScrollRef = useRef<HTMLDivElement | null>(null)
  const bodyScrollRef = useRef<HTMLDivElement | null>(null)
  const verticalRef = useRef<HTMLDivElement>(null)
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null)
  const zoomFocus = useRef<{ time: number; offset: number } | null>(null)
  const lastWheelZoomAtRef = useRef(0)
  const lastAutoScrolledKeyRef = useRef<string | null>(null)

  const hasRows = rows.length > 0
  const locale = getLocale()
  const groups = useMemo(() => groupRowsByMode(rows, groupBy, sortBy), [rows, groupBy, sortBy, locale])
  const layout = useMemo(() => layoutGanttGroups(groups, collapsedProjects), [groups, collapsedProjects])
  const [scrollTop, setScrollTop] = useState(0)
  const rowWindow = useMemo(() => ganttWindow(layout, scrollTop, viewportHeight), [layout, scrollTop, viewportHeight])
  const recordScroll = (pane: HTMLElement) => setScrollTop(Math.floor(pane.scrollTop / SCROLL_STEP) * SCROLL_STEP)

  useLayoutEffect(() => {
    const board = boardRef.current
    if (!board) return
    const pane = verticalRef.current
    const body = bodyScrollRef.current
    let previousWidth = 0
    const measure = () => {
      const width = body?.clientWidth ?? 0
      const next = {
        boardWidth: board.clientWidth,
        viewportWidth: width || 840,
        viewportHeight: pane?.clientHeight || 800
      }
      if (body && width && previousWidth && width !== previousWidth) {
        body.scrollLeft += (previousWidth - width) / 2
      }
      previousWidth = width
      if (pane) recordScroll(pane)
      if (lastViewport) lastViewport.current = next
      setViewport(prev => prev.boardWidth === next.boardWidth &&
        prev.viewportWidth === next.viewportWidth && prev.viewportHeight === next.viewportHeight
        ? prev : next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(board)
    if (pane) observer.observe(pane)
    if (body) observer.observe(body)
    return () => observer.disconnect()
  }, [hasRows, lastViewport])

  function revealRow(matches: (id: string) => boolean) {
    const pane = verticalRef.current
    if (!pane) return
    const top = ganttRowTop(layout, matches)
    if (top === undefined) return
    if (top < pane.scrollTop) pane.scrollTop = top
    else if (top + TASK_ROW_HEIGHT > pane.scrollTop + pane.clientHeight) {
      pane.scrollTop = top + TASK_ROW_HEIGHT - pane.clientHeight
    }
    recordScroll(pane)
  }

  const groupKeys = groups.filter(group => group.hasHeader).map(group => group.groupKey)
  const allCollapsed = groupKeys.every(key => collapsedProjects.has(key))
  const selectedGroup = selectedRowId
    ? groups.find(group => group.hasHeader && group.rows.some(row => row.rowId === selectedRowId))?.groupKey
    : undefined

  useEffect(() => {
    savePreference('gantt-group', groupBy)
    savePreference('gantt-collapsed', isLeftCollapsed)
  }, [groupBy, isLeftCollapsed])

  useEffect(() => {
    savePreference(
      'gantt-collapsed-groups',
      JSON.stringify({
        task: Array.from(collapsed.task).slice(0, 200),
        project: Array.from(collapsed.project).slice(0, 200)
      })
    )
  }, [collapsed])

  const toggleGroups = useCallback((keys: string[], collapse: boolean) => {
    setCollapsed(prev => {
      if (keys.every(key => prev[groupBy].has(key) === collapse)) return prev
      const next = new Set(prev[groupBy])
      for (const key of keys) {
        if (collapse) next.add(key)
        else next.delete(key)
      }
      return { ...prev, [groupBy]: next }
    })
  }, [groupBy])

  // Only a new selection should override a manual collapse, not a filter or mode change.
  const lastSelection = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (lastSelection.current === selectedRowId) return
    lastSelection.current = selectedRowId
    if (selectedGroup) toggleGroups([selectedGroup], false)
  }, [toggleGroups, selectedGroup, selectedRowId])

  const selectedHidden = selectedGroup !== undefined && collapsedProjects.has(selectedGroup)
  useLayoutEffect(() => {
    if (selectedRowId) revealRow(id => id === selectedRowId)
  }, [groupBy, selectedGroup, selectedRowId, selectedHidden])

  const hasAnswering = useMemo(
    () => rows.some((row) => row.status === 'answering'),
    [rows]
  )
  const liveNowMs = useLiveNowMs(hasAnswering, nowMs, 1000)
  const today = new Date(liveNowMs).setHours(0, 0, 0, 0)
  const columns = useMemo(
    () => generateTimeColumns(rangeStart, rangeEnd, scale, today, daySlotMinutes),
    [rangeStart, rangeEnd, scale, today, daySlotMinutes, locale]
  )

  const totalWidthPx = useMemo(() => {
    const innerViewport = Math.max(200, viewportWidth - 12) // matches pr-3 on timeline body
    const minColWidth = scale === 'day'
      ? { 1: 56, 5: 64, 15: 72, 30: 80, 60: 64 }[daySlotMinutes]
      : scale === 'week' ? 88 : columns[0]?.subLabel ? 48 : 76
    // A slot split at local midnight still occupies a single tick's width.
    const slots = scale === 'day' ? Math.ceil((rangeEnd - rangeStart) / (daySlotMinutes * 60_000)) : columns.length
    return Math.max(innerViewport, slots * minColWidth)
  }, [columns, daySlotMinutes, rangeEnd, rangeStart, scale, viewportWidth])

  const currentZoomIndex = ZOOM_STEPS.findIndex(
    step => step.scale === scale && (scale !== 'day' || step.daySlotMinutes === daySlotMinutes)
  )
  const canZoomOut = currentZoomIndex > 0
  const canZoomIn = currentZoomIndex < ZOOM_STEPS.length - 1
  const currentZoomLabel = ZOOM_STEPS[currentZoomIndex]?.label ?? t('1小时')

  const handleHorizontalScroll = useCallback((left: number) => {
    if (headerScrollRef.current) headerScrollRef.current.scrollLeft = left
    setScrollLeft(left)
  }, [])

  const focusedTime = useRef(anchorDate)
  const positionTime = useCallback((time: number, offset?: number) => {
    const body = bodyScrollRef.current
    if (!body) return
    focusedTime.current = time
    const x = (time - rangeStart) / (rangeEnd - rangeStart) * totalWidthPx
    body.scrollLeft = x - (offset ?? body.clientWidth / 2)
    // Read the actual clamped offset, particularly near midnight or month end.
    handleHorizontalScroll(body.scrollLeft)
  }, [rangeStart, rangeEnd, totalWidthPx, handleHorizontalScroll])

  // Only an explicit click may reload the board. A new plan can arrive before
  // the assistant has finished its turn and published the corresponding rows.
  const [location, setLocation] = useState<{
    plan: AgendaItem
    time: number
    range: TimeRange
    retried?: boolean
  } | null>(null)
  const [locatedRows, setLocatedRows] = useState<Set<string>>()

  useLayoutEffect(() => setLocatedRows(undefined), [rangeStart, rangeEnd])

  function locatePlan(day: number, plan: AgendaItem) {
    const { visible, time } = planFocus(day, plan, timeWindow)
    if (!visible) onScaleChange('day', time)
    setLocation({ plan, time, range: visible ? timeWindow : daySelection(day, day) })
  }

  useEffect(() => {
    if (!location || isLoading) return
    const { plan, range, time } = location
    if (range.rangeStart !== rangeStart || range.rangeEnd !== rangeEnd) {
      setLocation(null)
      return
    }

    // Wait until App has cleared the previous snapshot and mounted the new ruler.
    const frame = requestAnimationFrame(() => {
      const match = locatePlanRows(plan, rows, allRows)
      if (match.kind === 'missing' && !location.retried && !loadError) {
        setLocation({ ...location, retried: true })
        onRetry()
        return
      }
      setLocation(null)
      if (match.kind !== 'visible') {
        if (!loadError || allRows.length) onToast(t('未显示对应计划，请检查筛选条件或刷新会话'))
        return
      }
      const keys = groups.filter(group => group.hasHeader && group.rows.some(row => match.ids.has(row.rowId)))
        .map(group => group.groupKey)
      if (keys.length) toggleGroups(keys, false)
      positionTime(time)
      setLocatedRows(match.ids)
    })
    return () => cancelAnimationFrame(frame)
  }, [location, isLoading, rangeStart, rangeEnd, rows, allRows, groups, loadError, onRetry, onToast, toggleGroups, positionTime])

  useLayoutEffect(() => {
    if (!locatedRows) return
    revealRow(id => locatedRows.has(id))
    const clear = setTimeout(() => setLocatedRows(undefined), 2000)
    return () => clearTimeout(clear)
  }, [locatedRows])

  useEffect(() => {
    if (!focusTarget || isLoading) return
    const targetRow = rows.find((row) => row.rowId === focusTarget.rowId)
    if (!targetRow) {
      const waitingForRange =
        focusTarget.timeMs !== null &&
        (focusTarget.timeMs < rangeStart || focusTarget.timeMs >= rangeEnd)
      if (!waitingForRange) {
        onFocusTargetHandled?.()
      }
      return
    }
    const targetGroup = groups.find(
      (group) => group.hasHeader && group.rows.some((row) => row.rowId === targetRow.rowId)
    )?.groupKey
    if (targetGroup && collapsedProjects.has(targetGroup)) {
      toggleGroups([targetGroup], false)
    }
    if (
      focusTarget.timeMs !== null &&
      focusTarget.timeMs >= rangeStart &&
      focusTarget.timeMs < rangeEnd
    ) {
      positionTime(focusTarget.timeMs)
    }
    setLocatedRows(new Set([targetRow.rowId]))
    onFocusTargetHandled?.()
  }, [
    collapsedProjects,
    focusTarget,
    groups,
    isLoading,
    onFocusTargetHandled,
    positionTime,
    rangeEnd,
    rangeStart,
    rows,
    toggleGroups
  ])

  const jumpToTime = useCallback((time: number, row: GanttRow, displayTime?: number) => {
    // Locating a visible date must not turn it into the start of a new rolling week.
    if (time >= rangeStart && time < rangeEnd) positionTime(time)
    onJumpToTimestamp(time, row, displayTime)
  }, [rangeStart, rangeEnd, positionTime, onJumpToTimestamp])

  const getZoomFocus = useCallback((clientX?: number) => {
    const body = bodyScrollRef.current
    if (!body) return null
    const center = body.clientWidth / 2
    const anchorX = (focusedTime.current - rangeStart) / (rangeEnd - rangeStart) * totalWidthPx - body.scrollLeft
    // A whole week usually fits on screen. Zooming back in should retain the
    // chosen day rather than silently advancing to the middle of that week.
    if (clientX === undefined && scale !== 'day' && anchorX >= 0 && anchorX <= body.clientWidth) {
      return { time: focusedTime.current, offset: center }
    }
    const offset = clientX === undefined ? center
      : Math.max(0, Math.min(body.clientWidth, clientX - body.getBoundingClientRect().left))
    const ratio = (body.scrollLeft + offset) / totalWidthPx
    const time = Math.min(rangeEnd - 1, Math.round(rangeStart + ratio * (rangeEnd - rangeStart)))
    return { time, offset }
  }, [scale, rangeStart, rangeEnd, totalWidthPx])

  const applyZoomStep = useCallback((delta: -1 | 1, clientX?: number) => {
    const next = ZOOM_STEPS[currentZoomIndex + delta]
    if (!next) return
    zoomFocus.current = getZoomFocus(clientX)
    if (next.scale === 'day') {
      setDaySlotMinutes(next.daySlotMinutes)
      savePreference('day-slot-minutes', next.daySlotMinutes)
    }
    if (next.scale !== scale) onScaleChange(next.scale, zoomFocus.current?.time)
  }, [currentZoomIndex, onScaleChange, scale, getZoomFocus])

  // Only deliberate navigation changes the horizontal position. Background refreshes
  // and the live clock leave the user's visible time range alone.
  useLayoutEffect(() => {
    if (!hasRows || !boardWidth || (lastViewport?.current && lastViewport.current.viewportWidth !== viewportWidth)) {
      lastAutoScrolledKeyRef.current = null
      return
    }
    const key = `${scale}:${daySlotMinutes}:${rangeStart}:${rangeEnd}:${anchorDate}`
    if (lastAutoScrolledKeyRef.current === key) {
      handleHorizontalScroll(bodyScrollRef.current?.scrollLeft ?? 0)
      return
    }
    lastAutoScrolledKeyRef.current = key
    const focus = zoomFocus.current
    zoomFocus.current = null
    if (focus && focus.time >= rangeStart && focus.time < rangeEnd) {
      positionTime(focus.time, focus.offset)
    } else {
      positionTime(anchorDate)
    }
  }, [anchorDate, boardWidth, viewportWidth, lastViewport, scale, rangeStart, rangeEnd, hasRows, daySlotMinutes, positionTime, handleHorizontalScroll])

  // Route wheel events over the ruler to the same scroller as the bars.
  useEffect(() => {
    const body = bodyScrollRef.current
    const header = headerScrollRef.current
    if (!body || !header) return
    const handleWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault()
        const now = Date.now()
        if (now - lastWheelZoomAtRef.current < 220 || Math.abs(e.deltaY) < 2) return
        lastWheelZoomAtRef.current = now
        applyZoomStep(e.deltaY < 0 ? 1 : -1, e.clientX)
      } else if (e.currentTarget === header || e.shiftKey) {
        if (body.scrollWidth <= body.clientWidth) return
        e.preventDefault()
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? body.clientWidth : 1
        body.scrollLeft += (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit
      }
    }
    for (const el of [body, header]) el.addEventListener('wheel', handleWheel, { passive: false })
    return () => {
      for (const el of [body, header]) el.removeEventListener('wheel', handleWheel)
    }
  }, [applyZoomStep, hasRows])

  const resizeHandle = {
    style: { touchAction: 'none' as const },
    onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
      if (isLeftCollapsed || e.button !== 0) return
      e.currentTarget.setPointerCapture(e.pointerId)
      dragStateRef.current = { startX: e.clientX, startWidth: leftWidth }
    },
    onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
      const drag = dragStateRef.current
      if (!drag || !e.currentTarget.hasPointerCapture(e.pointerId)) return
      setPreferredWidth(Math.max(MIN_LEFT_WIDTH, Math.min(maxLeftWidth, drag.startWidth + e.clientX - drag.startX)))
    },
    onLostPointerCapture() {
      dragStateRef.current = null
      savePreference('gantt-width', preferredWidth)
    },
    onDoubleClick() {
      if (!isLeftCollapsed) {
        setPreferredWidth(DEFAULT_LEFT_WIDTH)
        savePreference('gantt-width', DEFAULT_LEFT_WIDTH)
      }
    }
  }

  const expandPanel = useCallback(() => setIsLeftCollapsed(false), [])
  const toggleProject = useCallback((key: string) => {
    toggleGroups([key], !collapsedProjects.has(key))
  }, [toggleGroups, collapsedProjects])

  const visibleOrderedRows = useMemo(() => {
    const ordered: GanttRow[] = []
    for (const group of groups) {
      if (group.hasHeader && collapsedProjects.has(group.groupKey)) continue
      for (const row of group.rows) {
        ordered.push(row)
      }
    }
    return ordered
  }, [groups, collapsedProjects])

  // Desktop keyboard shortcuts for Gantt board (matching macOS Calendar conventions)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented) return
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (document.querySelector('dialog[open], [role="dialog"]:not([popover]), :popover-open')) return

      const mod = e.metaKey || e.ctrlKey
      const key = e.key.toLowerCase()

      if (mod && !e.shiftKey && !e.altKey) {
        if (key === '1' || key === '2' || key === '3') {
          e.preventDefault()
          const nextScale: ZoomScale = key === '1' ? 'day' : key === '2' ? 'week' : 'month'
          if (customRange || scale !== nextScale) {
            onScaleChange(nextScale, getZoomFocus()?.time)
          }
          return
        }
        if (key === 't') {
          e.preventDefault()
          onGoToday()
          return
        }
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          onNavigateRange(-1)
          return
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault()
          onNavigateRange(1)
          return
        }
        if (e.key === '=' || e.key === '+') {
          e.preventDefault()
          applyZoomStep(1)
          return
        }
        if (e.key === '-') {
          e.preventDefault()
          applyZoomStep(-1)
          return
        }
      }

      // Preserve native button/separator keyboard behavior
      if (target?.closest('button, a, [role="separator"]')) return

      if (!mod && !e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        if (visibleOrderedRows.length === 0) return
        e.preventDefault()
        const currentIdx = selectedRowId
          ? visibleOrderedRows.findIndex((r) => r.rowId === selectedRowId)
          : -1
        const nextIdx =
          currentIdx === -1
            ? e.key === 'ArrowDown'
              ? 0
              : visibleOrderedRows.length - 1
            : (currentIdx + (e.key === 'ArrowDown' ? 1 : -1) + visibleOrderedRows.length) %
              visibleOrderedRows.length
        const nextRow = visibleOrderedRows[nextIdx]
        if (nextRow) onSelectRow(nextRow)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [
    applyZoomStep,
    customRange,
    getZoomFocus,
    onGoToday,
    onNavigateRange,
    onScaleChange,
    onSelectRow,
    scale,
    selectedRowId,
    visibleOrderedRows
  ])

  const effectiveSelectedRowId =
    selectedRowId ??
    (workbench?.panel === 'main' && workbench.triageExpanded
      ? workbench.selected?.item?.rowId ?? null
      : null)

  return (
    <main ref={boardRef} className="@container flex-1 min-h-0 flex flex-col bg-canvas">
      {/* Timeline Navigation & Legend Control Strip */}
      <div className="min-h-11 py-1.5 shrink-0 bg-white border-b border-[#EBEDF0] px-3 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 select-none whitespace-nowrap">
        {/* Legend + Stats */}
        <div data-guide-board className="flex items-center gap-2 rounded-md text-xs text-text-secondary">
          <div onKeyDown={e => moveMenuFocus(e, 'horizontal')}
            className="inline-flex items-center bg-[#F5F6F7] p-0.5 rounded-md border border-[#DEE0E3] shrink-0">
            <button
              type="button"
              aria-pressed={groupBy === 'task'}
              onClick={() => setGroupBy('task')}
              className={`px-2 py-0.5 text-[11px] rounded-[4px] transition-colors cursor-pointer ${
                groupBy === 'task'
                  ? 'bg-white text-text-primary font-semibold shadow-2xs'
                  : 'text-[#646A73] hover:text-[#1F2329]'
              }`}
            >
              {t('按标签')}
            </button>
            <button
              type="button"
              aria-pressed={groupBy === 'project'}
              onClick={() => setGroupBy('project')}
              className={`px-2 py-0.5 text-[11px] rounded-[4px] transition-colors cursor-pointer ${
                groupBy === 'project'
                  ? 'bg-white text-text-primary font-semibold shadow-2xs'
                  : 'text-[#646A73] hover:text-[#1F2329]'
              }`}
            >
              {t('按项目')}
            </button>
          </div>
          <span className="shrink-0 tabular-nums">
            {rows.length === totalRows ? t('共 {0} 条', totalRows) : t('显示 {0} / {1} 条', rows.length, totalRows)}
          </span>
          <span className="hidden @min-[960px]:inline-flex items-center gap-1.5 pl-2">
            <span aria-hidden="true" className="w-3.5 h-2.5 rounded-sm border border-dashed border-primary-bright bg-primary/10" />
            {t('日历计划')}
            <span className="w-3.5 h-2.5 rounded-sm bg-[#B7A2ED]" />{t('人工安排')}
          </span>
        </div>

        {/* Date Label + Scale Switcher + Today + Prev/Next */}
        <div className="flex flex-wrap items-center gap-2 @max-[625px]:w-full @max-[760px]:gap-1">
          <GanttDatePicker
            refreshTick={refreshTick}
            sidebar={sidebar}
            anchorDate={anchorDate}
            today={today}
            timeWindow={timeWindow}
            customRange={customRange}
            onScaleChange={onScaleChange}
            onApplyRange={onApplyRange}
            locatePlan={locatePlan}
          />

          <div onKeyDown={e => moveMenuFocus(e, 'horizontal')}
            className="inline-flex items-center bg-[#F5F6F7] p-0.5 rounded-md border border-[#DEE0E3]">
            {SCALE_TABS.map((tab) => {
              const active = !customRange && scale === tab.value
              return (
                <button
                  key={tab.value}
                  type="button"
                  aria-pressed={active}
                  onClick={() => {
                    if (!active) onScaleChange(tab.value, getZoomFocus()?.time)
                  }}
                  className={`px-2.5 py-0.5 text-xs rounded-[4px] transition-colors cursor-pointer ${
                    active
                      ? 'bg-white text-text-primary font-semibold shadow-2xs'
                      : 'text-[#646A73] hover:text-[#1F2329]'
                  }`}
                >
                  {tab.label}
                </button>
              )
            })}
          </div>

          {/* Zoom Out / Granularity / Zoom In (up to 1-minute scale) */}
          <div
            className="inline-flex items-center bg-white border border-[#DEE0E3] rounded-md overflow-hidden"
            title={t('缩放时间坐标（支持 ⌘/Ctrl + 滚轮或双指捏合，最细 1 分钟）')}
          >
            <button
              type="button"
              onClick={() => applyZoomStep(-1)}
              disabled={!canZoomOut}
              aria-label={t('缩小时间坐标')}
              className="h-[26px] w-[24px] inline-flex items-center justify-center text-[#646A73] hover:text-[#1F2329] hover:bg-[#F5F6F7] disabled:opacity-35 cursor-pointer"
            >
              <ZoomOut className="w-3.5 h-3.5" />
            </button>
            <span className="px-1.5 text-[11px] font-medium text-[#245BDB] tabular-nums border-x border-[#EFF0F1] min-w-[40px] text-center">
              {currentZoomLabel}
            </span>
            <button
              type="button"
              onClick={() => applyZoomStep(1)}
              disabled={!canZoomIn}
              aria-label={t('放大时间坐标')}
              className="h-[26px] w-[24px] inline-flex items-center justify-center text-[#646A73] hover:text-[#1F2329] hover:bg-[#F5F6F7] disabled:opacity-35 cursor-pointer"
            >
              <ZoomIn className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="inline-flex items-center">
            <button
              type="button"
              onClick={() => onNavigateRange(-1)}
              aria-label={t('上一时间段')}
              className="h-[26px] w-[26px] inline-flex items-center justify-center bg-white hover:bg-[#F5F6F7] border border-[#DEE0E3] rounded-l-md text-[#646A73] hover:text-[#1F2329] cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onGoToday}
              className="h-[26px] px-2.5 text-xs font-medium text-text-primary bg-white hover:bg-canvas border-y border-border transition-colors cursor-pointer"
            >
              {t('今天')}
            </button>
            <button
              type="button"
              onClick={() => onNavigateRange(1)}
              aria-label={t('下一时间段')}
              className="h-[26px] w-[26px] inline-flex items-center justify-center bg-white hover:bg-[#F5F6F7] border border-[#DEE0E3] rounded-r-md text-[#646A73] hover:text-[#1F2329] cursor-pointer"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Empty or Loading State */}
      {isLoading && rows.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 text-sm text-[#646A73]">
          <div className="w-8 h-8 rounded-full border-2 border-[#DEE0E3] border-t-[#245BDB] animate-spin" />
          <span>{t('正在加载任务和本地会话…')}</span>
        </div>
      ) : loadError && totalRows === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-sm text-text-secondary">
          <p role="alert" className="max-w-md text-center break-words">{loadError}</p>
          <button type="button" className="text-primary cursor-pointer hover:underline" onClick={() => onRetry()}>
            {t('重试')}
          </button>
        </div>
      ) : rows.length === 0 && attentionOnly && workbench ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 text-xs text-text-secondary">
          <p>{workbench.count ? t('当前任务列表中没有待处理的子任务，请查看右侧清单。') : t('暂无需要你处理的事项')}</p>
          <button type="button" onClick={onShowAll} className="text-primary cursor-pointer hover:underline">
            {t('显示全部任务')}
          </button>
        </div>
      ) : rows.length === 0 ? (
        <div className="flex-1 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-white border border-[#DEE0E3] rounded-xl p-6 text-center shadow-xs space-y-3">
            <div className="w-11 h-11 rounded-full bg-[#F0F4FF] text-[#245BDB] flex items-center justify-center mx-auto">
              <Calendar className="w-5 h-5" />
            </div>
            <h2 className="text-sm font-semibold">
              {filteredOut ? t('没有符合筛选条件的任务') : t('这段时间还没有任务')}
            </h2>
            <p className="text-xs text-text-secondary leading-relaxed">
              {filteredOut
                ? t('当前时段有 {0} 条任务，已被筛选条件隐藏。', totalRows)
                : t('在日历中新建带项目的日程，或切换到其他时段查看任务。')}
            </p>
            <button
              type="button"
              onClick={filteredOut ? onShowAll : onOpenCalendar}
              className="px-3.5 py-1.5 text-xs font-medium text-white bg-primary hover:bg-primary-bright rounded-md cursor-pointer"
            >
              {filteredOut ? t('显示全部任务') : t('前往日历')}
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Sticky Split Header */}
          <div className="shrink-0 flex items-stretch bg-white">
            <ProjectTableHeader
              width={leftWidth}
              isCollapsed={isLeftCollapsed}
              onToggleCollapse={() => setIsLeftCollapsed((prev) => !prev)}
              allCollapsed={allCollapsed}
              onToggleAll={groupKeys.length ? () => toggleGroups(groupKeys, !allCollapsed) : undefined}
            />

            {/* Header Split Divider */}
            <div
              {...resizeHandle}
              role={isLeftCollapsed ? undefined : 'separator'}
              aria-label={t('任务列表宽度')}
              aria-orientation="vertical"
              aria-valuemin={Math.min(MIN_LEFT_WIDTH, maxLeftWidth)}
              aria-valuemax={maxLeftWidth}
              aria-valuenow={leftWidth}
              tabIndex={isLeftCollapsed ? -1 : 0}
              onKeyDown={e => {
                if (isLeftCollapsed || e.altKey || e.metaKey || e.ctrlKey || e.nativeEvent.isComposing) return
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                e.preventDefault()
                e.stopPropagation()
                const delta = e.key === 'ArrowLeft' ? -16 : 16
                const width = Math.min(maxLeftWidth, Math.max(MIN_LEFT_WIDTH, leftWidth + delta))
                setPreferredWidth(width)
                savePreference('gantt-width', width)
              }}
              title={isLeftCollapsed ? undefined : t('拖动或按左右键调整宽度，双击恢复默认宽度')}
              className={`w-[5px] shrink-0 bg-[#F5F6F7] border-x border-b border-[#DEE0E3] ${
                isLeftCollapsed ? 'cursor-default' : 'cursor-col-resize hover:bg-[#D6E2FF]'
              }`}
            />

            <GanttTimelineHeader
              columns={columns}
              totalWidthPx={totalWidthPx}
              rangeStart={rangeStart}
              rangeEnd={rangeEnd}
              nowMs={liveNowMs}
              headerScrollRef={headerScrollRef}
              bodyScrollRef={bodyScrollRef}
              viewportWidth={viewportWidth}
            />
          </div>

          {workbench && <MyTime work={workbench} left={isLeftCollapsed ? COLLAPSED_LEFT_WIDTH : leftWidth}
            scroll={scrollLeft} width={totalWidthPx} start={rangeStart} end={rangeEnd} onEvent={onWorkEvent ?? onOpenCalendar}/>}
          {/* Unified Vertical Scroll Container for Left Cards + Right Gantt Cards */}
          <div
            ref={verticalRef}
            onScroll={event => recordScroll(event.currentTarget)}
            inert={isLoading || undefined}
            className={`flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex items-start transition-opacity duration-100 ${
              isLoading ? 'opacity-60 pointer-events-none' : ''
            }`}
          >
            <MemoizedProjectGroupTable
              workbench={workbench}
              groups={groups}
              rowWindow={rowWindow}
              width={leftWidth}
              isCollapsed={isLeftCollapsed}
              collapsedProjects={collapsedProjects}
              selectedRowId={effectiveSelectedRowId}
              locatedRows={locatedRows}
              hoveredRowId={hoveredRowId}
              onHoverRow={setHoveredRowId}
              onJumpToTimestamp={jumpToTime}
              onToggleExpandPanel={expandPanel}
              onToggleProject={toggleProject}
              onSelectRow={onSelectRow}
              attachedRowIds={attachedRowIds}
              autoAttachOnClick={autoAttachOnClick}
              onAttachRowToChat={onAttachRowToChat}
              onToggleCompletion={onToggleCompletion}
              pendingCompletionId={pendingCompletionId}
              onOpenNative={onOpenNative}
              onOpenBindModal={onOpenBindModal}
              onJumpToCalendar={onJumpToCalendar}
            />

            {/* Body Resize Handle */}
            <div
              {...resizeHandle}
              title={isLeftCollapsed ? undefined : t('拖动调整宽度，双击恢复默认宽度')}
              className={`w-[5px] self-stretch shrink-0 bg-transparent transition-colors ${
                isLeftCollapsed
                  ? 'cursor-default'
                  : 'cursor-col-resize hover:bg-[#3370FF]/25 active:bg-[#3370FF]/40'
              }`}
            />

            <GanttTimeline
              workbench={workbench}
              groups={groups}
              rowWindow={rowWindow}
              listCollapsed={isLeftCollapsed}
              onToggleProject={toggleProject}
              columns={columns}
              totalWidthPx={totalWidthPx}
              viewportWidth={viewportWidth}
              scrollLeft={scrollLeft}
              rangeStart={rangeStart}
              rangeEnd={rangeEnd}
              nowMs={liveNowMs}
              collapsedProjects={collapsedProjects}
              selectedRowId={effectiveSelectedRowId}
              locatedRows={locatedRows}
              hoveredRowId={hoveredRowId}
              onHoverRow={setHoveredRowId}
              bodyScrollRef={bodyScrollRef}
              onHorizontalScroll={handleHorizontalScroll}
              onSelectRow={onSelectRow}
              attachedRowIds={attachedRowIds}
              autoAttachOnClick={autoAttachOnClick}
              onAttachRowToChat={onAttachRowToChat}
              onJumpToTimestamp={jumpToTime}
            />
          </div>
          {workbench && <div className="flex shrink-0 items-center flex-wrap gap-x-3 gap-y-1 px-3 py-2.5 text-[11px] text-text-secondary bg-white border-t border-[#E1E4EA]">
            {[[t('日历计划'),'border border-dashed border-primary-bright bg-primary/10'],
              [t('AI 执行'),'bg-[#3370FF]'],[t('等我处理'),'bg-[repeating-linear-gradient(135deg,#FFD198_0_3px,#FFF5E6_3px_6px)]'],
              [t('人工安排'),'bg-[#B7A2ED]'],[t('预计验收'),'bg-[repeating-linear-gradient(135deg,#B7A2ED_0_3px,#F1ECFF_3px_6px)]']
            ].map(([name,style])=><span key={name} className="flex items-center gap-1">
              <span className={`w-3.5 h-2.5 rounded-sm ${style}`}/>{name}</span>)}
            <button className="ml-auto cursor-pointer text-primary" onClick={()=>{
              if (nowMs>=rangeStart && nowMs<rangeEnd) positionTime(nowMs)
              else onGoToday()
            }}>{t('定位现在')}</button>
          </div>}
        </>
      )}
    </main>
  )
})
