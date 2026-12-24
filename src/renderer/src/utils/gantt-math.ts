import { isSameLocalDay } from '../../../shared/day-range'
import { pad2 } from '../../../shared/format'
import { getLocale, t } from '../../../shared/i18n'
import { wholeDays, type TimeRange, type TimeWindow } from './time-range'
import { type GanttRow, type SessionTurn } from '../../../shared/types'
import {
  PRIORITY_SORT_RANK,
  STATUS_SORT_RANK,
  getTaskPriorityOption,
  rowEarliestTimestamp,
  rowRecentTimestamp,
  sortTaskRows,
  type TaskSortBy
} from './task-filters'

export type ZoomScale = 'day' | 'week' | 'month'
export type DaySlotMinutes = 60 | 30 | 15 | 5 | 1
export type GanttGroupBy = 'task' | 'project'

export function canOpenNativeSession(row: GanttRow): boolean {
  // Claude Code's native launcher always resumes the session in a terminal.
  return Boolean(row.tool && row.sessionId && !(row.completion && row.tool === 'claude-code'))
}

export interface BarGeometry {
  visible: boolean
  left: number
  width: number
  offscreen: 'left' | 'right' | null
  clampedLeft: boolean
  clampedRight: boolean
}

export interface TurnBarPairGeometry {
  grey: BarGeometry
  blue: BarGeometry | null
}

export interface ProjectPillStyle {
  bg: string
  text: string
  border: string
}

export interface TimeColumn {
  key: string
  startAt: number
  endAt: number
  label: string
  subLabel?: string
  isWeekend: boolean
  isToday: boolean
}

export const UNASSIGNED_TASK_GROUP_KEY = 'task:__unassigned__'

const UNASSIGNED_GROUP_PILL_STYLE: ProjectPillStyle = {
  bg: '#F2F3F5',
  text: '#4E5969',
  border: '#DEE0E3'
}

export interface ProjectGroup {
  groupKey: string
  groupKind?: 'tag' | 'project'
  hasHeader: boolean
  isUnassigned?: boolean
  projectName: string
  taskProjectName?: string
  completedCount?: number
  hint?: string
  pillStyle: ProjectPillStyle
  rows: GanttRow[]
}

const PROJECT_PILL_PALETTE: readonly ProjectPillStyle[] = [
  { bg: '#E8ECFF', text: '#245BDB', border: '#D0DAFF' }, // lavender-blue
  { bg: '#FCE8D5', text: '#B85400', border: '#F8D4B4' }, // peach
  { bg: '#DDF3FA', text: '#0B6E8C', border: '#BDE4F2' }, // cyan
  { bg: '#FAF0C8', text: '#8C6800', border: '#EFE09C' }, // butter-yellow
  { bg: '#E6F4EA', text: '#16794C', border: '#C7E7D1' }, // mint
  { bg: '#F3E8FD', text: '#6B34B2', border: '#E1CBF8' } // lilac
] as const

/**
 * Computes pixel position and visibility of a time interval inside [rangeStart, rangeEnd).
 */
export function computeBarGeometry(
  startAt: number,
  endAt: number,
  rangeStart: number,
  rangeEnd: number,
  totalWidthPx: number,
  minWidthPx = 4
): BarGeometry {
  if (rangeEnd <= rangeStart || totalWidthPx <= 0) {
    return {
      visible: false,
      left: 0,
      width: 0,
      offscreen: null,
      clampedLeft: false,
      clampedRight: false
    }
  }

  const safeEnd = Math.max(startAt, endAt)

  if (safeEnd < rangeStart || (safeEnd === rangeStart && startAt < rangeStart)) {
    return {
      visible: false,
      left: 0,
      width: 0,
      offscreen: 'left',
      clampedLeft: false,
      clampedRight: false
    }
  }

  if (startAt >= rangeEnd) {
    return {
      visible: false,
      left: totalWidthPx,
      width: 0,
      offscreen: 'right',
      clampedLeft: false,
      clampedRight: false
    }
  }

  const clampedLeft = startAt < rangeStart
  const clampedRight = safeEnd > rangeEnd
  const visibleStart = Math.max(startAt, rangeStart)
  const visibleEnd = Math.min(safeEnd, rangeEnd)
  const span = rangeEnd - rangeStart

  const rawLeft = ((visibleStart - rangeStart) / span) * totalWidthPx
  const rawRight = ((visibleEnd - rangeStart) / span) * totalWidthPx
  const width = Math.max(minWidthPx, rawRight - rawLeft)
  const maxLeft = Math.max(0, totalWidthPx - width)
  const left = Math.min(rawLeft, maxLeft)

  return {
    visible: true,
    left,
    width,
    offscreen: null,
    clampedLeft,
    clampedRight
  }
}

/**
 * Computes adjacent grey (thinking) and blue (answered) segment coordinates for one turn.
 * Ensures the blue bar starts immediately at the right edge of the grey bar without gaps or overlap.
 */
export function computeTurnBarPairGeometry(
  turn: SessionTurn,
  rangeStart: number,
  rangeEnd: number,
  totalWidthPx: number,
  nowMs: number
): TurnBarPairGeometry {
  const greyEndAt = turn.assistantReplyAt ?? Math.max(turn.userSentAt, nowMs)
  const grey = computeBarGeometry(turn.userSentAt, greyEndAt, rangeStart, rangeEnd, totalWidthPx, 4)

  if (turn.assistantReplyAt === null || turn.blueEndAt === null) {
    return { grey, blue: null }
  }

  const blueEndAt = Math.max(turn.assistantReplyAt, turn.blueEndAt)
  const rawBlue = computeBarGeometry(
    turn.assistantReplyAt,
    blueEndAt,
    rangeStart,
    rangeEnd,
    totalWidthPx,
    6
  )

  if (!rawBlue.visible) {
    return { grey, blue: rawBlue }
  }

  if (grey.visible) {
    const greyRight = grey.left + grey.width
    if (rawBlue.left < greyRight) {
      const originalRight = rawBlue.left + rawBlue.width
      const adjustedLeft = greyRight
      const adjustedWidth = Math.max(6, originalRight - adjustedLeft)
      return {
        grey,
        blue: {
          ...rawBlue,
          left: adjustedLeft,
          width: adjustedWidth
        }
      }
    }
  }

  return { grey, blue: rawBlue }
}

/**
 * Deterministically maps a project name to a Feishu pastel pill color token.
 */
export function getProjectPillStyle(projectName: string): ProjectPillStyle {
  const normalized = projectName.trim().toLowerCase()
  if (!normalized) {
    return PROJECT_PILL_PALETTE[0]
  }
  let hash = 2166136261
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  const index = (hash >>> 0) % PROJECT_PILL_PALETTE.length
  return PROJECT_PILL_PALETTE[index]
}

export function focusDay(timestamp: number) {
  const date = new Date(timestamp)
  return date.toDateString() === new Date().toDateString() ? Date.now() : date.setHours(8, 30, 0, 0)
}

// Standard calendar views keep their zoom tabs. An explicit selection keeps
// its exact bounds even if it happens to span a whole day, week or month.
export function ganttViewForSelection(selection: TimeRange, mode?: ZoomScale) {
  const focus = (mode ?? rangeScale(selection)) === 'day' && wholeDays(selection)
  return {
    period: mode ?? selection,
    anchorDate: focus ? focusDay(selection.rangeStart) : selection.rangeStart
  }
}

export function rangeScale({ rangeStart, rangeEnd }: TimeRange): ZoomScale {
  const days = (rangeEnd - rangeStart) / 86_400_000
  if (days <= 1 || isSameLocalDay(rangeStart, rangeEnd - 1)) return 'day'
  return days <= 10 ? 'week' : 'month'
}

/**
 * Computes [rangeStart, rangeEnd) and display header label for a given anchor timestamp and zoom scale.
 */
export function computeTimeWindow(anchorDateMs: number, scale: ZoomScale): TimeWindow {
  const d = new Date(anchorDateMs)
  const y = d.getFullYear()
  const m = d.getMonth()
  const day = d.getDate()

  const format = new Intl.DateTimeFormat(getLocale(), {
    year: 'numeric', month: getLocale() === 'en' ? 'short' : 'long', day: scale === 'month' ? undefined : 'numeric'
  })

  if (scale === 'day') {
    const rangeStart = new Date(y, m, day, 0, 0, 0, 0).getTime()
    const rangeEnd = new Date(y, m, day + 1, 0, 0, 0, 0).getTime()
    return {
      rangeStart,
      rangeEnd,
      label: format.format(d)
    }
  }

  if (scale === 'week') {
    const rangeStart = new Date(y, m, day, 0, 0, 0, 0).getTime()
    const rangeEnd = new Date(y, m, day + 7, 0, 0, 0, 0).getTime()
    const lastDay = new Date(y, m, day + 6, 0, 0, 0, 0)
    return {
      rangeStart,
      rangeEnd,
      label: format.formatRange(d, lastDay)
    }
  }

  const rangeStart = new Date(y, m, 1, 0, 0, 0, 0).getTime()
  const rangeEnd = new Date(y, m + 1, 1, 0, 0, 0, 0).getTime()
  return {
    rangeStart,
    rangeEnd,
    label: format.format(d)
  }
}

/**
 * Shifts the timeline anchor by one page (-1 or +1) according to the active zoom scale.
 */
export function shiftAnchorDate(anchorDateMs: number, scale: ZoomScale, direction: -1 | 1): number {
  const d = new Date(anchorDateMs)
  const y = d.getFullYear()
  const m = d.getMonth()
  const day = d.getDate()

  if (scale === 'day') {
    return new Date(y, m, day + direction, 12, 0, 0, 0).getTime()
  }
  if (scale === 'week') {
    return new Date(y, m, day + 7 * direction, 12, 0, 0, 0).getTime()
  }
  return new Date(y, m + direction, 1, 12, 0, 0, 0).getTime()
}

/**
 * Generates header grid columns for the active zoom scale inside [rangeStart, rangeEnd).
 */
export function generateTimeColumns(
  rangeStart: number,
  rangeEnd: number,
  scale: ZoomScale,
  nowMs = Date.now(),
  daySlotMinutes: DaySlotMinutes = 60
): TimeColumn[] {
  const cols: TimeColumn[] = []
  const date = new Intl.DateTimeFormat(getLocale(), { month: 'short', day: 'numeric' })
  if (scale === 'day') {
    // Step through elapsed minutes so DST gaps and repeated hours align with the bars.
    const step = (daySlotMinutes > 0 ? daySlotMinutes : 60) * 60_000
    const spansMidnight = !isSameLocalDay(rangeStart, rangeEnd - 1)
    let nextTick = rangeStart + step
    let nextDay = rangeStart
    let subLabel: string | undefined
    for (let startAt = rangeStart; startAt < rangeEnd;) {
      const d = new Date(startAt)
      if (startAt === nextDay) {
        nextDay = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime()
        if (spansMidnight) subLabel = date.format(d)
      }
      // Split the weekday/weekend boundary without restarting the tick cadence.
      const endAt = Math.min(nextTick, nextDay, rangeEnd)
      cols.push({
        key: `m-${startAt}`,
        startAt, endAt,
        label: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
        subLabel,
        isWeekend: d.getDay() === 0 || d.getDay() === 6,
        isToday: isSameLocalDay(startAt, nowMs)
      })
      if (endAt === nextTick) nextTick += step
      startAt = endAt
    }
    return cols
  }

  const weekdays = new Intl.DateTimeFormat(getLocale(), { weekday: scale === 'week' ? 'short' : 'narrow' })
  const today = new Date(nowMs).setHours(0, 0, 0, 0)
  const days = (rangeEnd - rangeStart) / 86_400_000
  // Avoid allocating a grid cell per day for every row in a long custom range.
  const byMonth = days > 120
  const yearStep = days > 365 * 5 ? Math.ceil(days / (365 * 60)) : 0
  const period = byMonth
    ? new Intl.DateTimeFormat(getLocale(), { year: 'numeric', month: yearStep ? undefined : 'short' })
    : null
  for (let startAt = rangeStart; startAt < rangeEnd;) {
    const d = new Date(startAt)
    const y = d.getFullYear()
    const m = d.getMonth()
    const day = d.getDate()
    const next = yearStep ? new Date(y + yearStep, 0, 1)
      : byMonth ? new Date(y, m + 1, 1) : new Date(y, m, day + 1)
    const endAt = Math.min(next.getTime(), rangeEnd)
    const showMonth = scale === 'week' || (day === 1 && startAt !== rangeStart)
    cols.push({
      key: `d-${startAt}`, startAt, endAt,
      label: period ? period.format(d) : showMonth ? date.format(d) : String(day),
      subLabel: byMonth ? undefined : weekdays.format(d),
      isWeekend: !byMonth && (d.getDay() === 0 || d.getDay() === 6),
      isToday: today >= new Date(y, m, day).getTime() && today < endAt
    })
    startAt = endAt
  }
  return cols
}

/**
 * Determines whether all bars of a row lie outside [rangeStart, rangeEnd) and on which side.
 */
export function computeRowOffscreenState(
  row: GanttRow,
  rangeStart: number,
  rangeEnd: number,
  nowMs: number
): 'left' | 'right' | null {
  const intervals: Array<{ startAt: number; endAt: number }> = []

  for (const block of row.plannedBlocks) {
    intervals.push({ startAt: block.startAt, endAt: block.endAt })
  }

  for (const turn of row.turns) {
    const endAt = turn.blueEndAt ?? turn.assistantReplyAt ?? Math.max(turn.userSentAt, nowMs)
    intervals.push({ startAt: turn.userSentAt, endAt })
  }

  if (intervals.length === 0) {
    return null
  }

  let hasLeft = false
  let hasRight = false
  for (const item of intervals) {
    const safeEnd = Math.max(item.startAt, item.endAt)
    const overlaps =
      safeEnd > rangeStart && item.startAt < rangeEnd
    if (overlaps || (item.startAt === rangeStart && safeEnd === rangeStart)) {
      return null
    }
    if (safeEnd <= rangeStart) {
      hasLeft = true
    } else if (item.startAt >= rangeEnd) {
      hasRight = true
    }
  }

  if (hasRight && !hasLeft) return 'right'
  if (hasLeft && !hasRight) return 'left'
  if (hasRight && hasLeft) return 'right'
  return null
}

/** Focus the last occupied instant of [start, end), keeping point events on their own page. */
export function endJumpTimestamp(start: number | null, end: number): number {
  return start !== null && start < end ? end - 1 : end
}

/**
 * Picks a representative timestamp to jump to when clicking a row's off-screen `←` or `→` button,
 * relative to the currently viewed [rangeStart, rangeEnd) window.
 */
export function findJumpTargetTimestamp(
  row: GanttRow,
  direction: 'left' | 'right',
  rangeStart: number,
  rangeEnd: number
): number | null {
  const candidates: number[] = []

  for (const block of row.plannedBlocks) {
    candidates.push(block.startAt)
  }
  for (const turn of row.turns) {
    candidates.push(turn.userSentAt)
  }
  if (row.startedAt !== null) {
    candidates.push(row.startedAt)
  }

  if (candidates.length === 0) {
    return null
  }

  candidates.sort((a, b) => a - b)
  if (direction === 'left') {
    // Nearest candidate before rangeStart (latest ts < rangeStart)
    const leftCandidates = candidates.filter((ts) => ts < rangeStart)
    return leftCandidates.length > 0
      ? leftCandidates[leftCandidates.length - 1]
      : candidates[0]
  }
  // Nearest candidate at or after rangeEnd (earliest ts >= rangeEnd)
  const rightCandidates = candidates.filter((ts) => ts >= rangeEnd)
  return rightCandidates.length > 0
    ? rightCandidates[0]
    : candidates[candidates.length - 1]
}

export function rowProjectName(row: GanttRow): string {
  return row.linkedProjectName?.trim() || row.projectName.trim()
}

/**
 * In task (tag) mode, rows linked to a tag group under that Tag header, while all
 * untagged subtasks consolidate into one collapsible bottom "无标签" group.
 * In project mode, rows group by linked project folder or by display name for unlinked projects.
 */
export function groupRowsByMode(
  rows: GanttRow[],
  mode: GanttGroupBy = 'task',
  sortBy: TaskSortBy = 'default'
): ProjectGroup[] {
  const buckets = new Map<string, GanttRow[]>()
  const unassignedRows: GanttRow[] = []
  for (const row of rows) {
    if (mode === 'task' && !row.tagId) {
      unassignedRows.push(row)
      continue
    }
    const key = mode === 'task'
      ? `task:${row.tagId}`
      : row.projectId ? `project:${row.projectId}` : `name:${rowProjectName(row)}`
    const bucket = buckets.get(key)
    if (bucket) bucket.push(row)
    else buckets.set(key, [row])
  }

  const groups: ProjectGroup[] = []
  const labels = new Map<string, number>()
  for (const [groupKey, rawMembers] of buckets) {
    const members = sortBy === 'default' ? rawMembers : sortTaskRows(rawMembers, sortBy)
    const row = members[0]
    const hasHeader = true
    const name = mode === 'project'
      ? rowProjectName(row)
      : row.tagName?.trim()
    const projectName = name || (mode === 'task' ? t('未命名标签') : t('未关联项目'))
    labels.set(projectName, (labels.get(projectName) ?? 0) + 1)
    let taskProjectName: string | undefined
    let completedCount: number | undefined
    if (mode === 'task') {
      const distinctProjects = new Set(members.map(rowProjectName).filter(Boolean))
      if (distinctProjects.size === 1) {
        taskProjectName = Array.from(distinctProjects)[0]
      }
      completedCount = members.filter((m) => m.status === 'completed' || Boolean(m.completion)).length
    }
    groups.push({
      groupKey,
      groupKind: mode === 'task' ? 'tag' : 'project',
      hasHeader,
      projectName,
      ...(mode === 'task'
        ? {
            ...(taskProjectName ? { taskProjectName } : {}),
            completedCount
          }
        : {}),
      pillStyle: getProjectPillStyle(name ?? ''),
      rows: members
    })
  }
  for (const group of groups) {
    if (!group.hasHeader || labels.get(group.projectName) === 1) continue
    const row = group.rows[0]
    const id = mode === 'task' ? row.tagId || row.taskKey : row.projectId
    group.hint = id ? `…${id.slice(-6)}` : t('未关联')
  }
  if (sortBy !== 'default' && groups.length > 1) {
    const groupPriorityRank = (g: ProjectGroup) =>
      Math.min(...g.rows.map((r) => PRIORITY_SORT_RANK[getTaskPriorityOption(r)]))
    const groupStatusRank = (g: ProjectGroup) =>
      Math.min(...g.rows.map((r) => STATUS_SORT_RANK[r.status]))
    const groupEarliest = (g: ProjectGroup) =>
      Math.min(...g.rows.map((r) => rowEarliestTimestamp(r)))
    const groupRecent = (g: ProjectGroup) =>
      Math.max(...g.rows.map((r) => rowRecentTimestamp(r)))

    groups.sort((a, b) => {
      if (sortBy === 'priority') {
        const p = groupPriorityRank(a) - groupPriorityRank(b)
        if (p !== 0) return p
        const s = groupStatusRank(a) - groupStatusRank(b)
        if (s !== 0) return s
      } else if (sortBy === 'status') {
        const s = groupStatusRank(a) - groupStatusRank(b)
        if (s !== 0) return s
        const p = groupPriorityRank(a) - groupPriorityRank(b)
        if (p !== 0) return p
      } else if (sortBy === 'time') {
        const tCmp = groupEarliest(a) - groupEarliest(b)
        if (tCmp !== 0) return tCmp
        const p = groupPriorityRank(a) - groupPriorityRank(b)
        if (p !== 0) return p
      } else if (sortBy === 'recent') {
        const r = groupRecent(b) - groupRecent(a)
        if (r !== 0) return r
        const p = groupPriorityRank(a) - groupPriorityRank(b)
        if (p !== 0) return p
      }
      return a.projectName.localeCompare(b.projectName) || a.groupKey.localeCompare(b.groupKey)
    })
  }
  if (mode === 'task' && unassignedRows.length > 0) {
    groups.push({
      groupKey: UNASSIGNED_TASK_GROUP_KEY,
      groupKind: 'tag',
      hasHeader: true,
      isUnassigned: true,
      projectName: t('无标签'),
      pillStyle: UNASSIGNED_GROUP_PILL_STYLE,
      rows: sortBy === 'default' ? unassignedRows : sortTaskRows(unassignedRows, sortBy)
    })
  }
  return groups
}

/**
 * Formats a timestamp as `MM/DD HH:mm` (or `—` when null).
 */
export function formatDateTimeShort(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return '—'
  }
  const d = new Date(ms)
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/**
 * Formats a duration in milliseconds with compact, localized units.
 */
export function formatDurationChinese(durationMs: number): string {
  const totalSec = Math.max(0, Math.round(durationMs / 1000))
  if (totalSec < 60) {
    return t('{0}秒', totalSec)
  }
  const hours = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  const secs = totalSec % 60
  if (hours > 0) {
    return mins > 0 ? t('{0}小时{1}分', hours, mins) : t('{0}小时', hours)
  }
  return secs > 0 ? t('{0}分{1}秒', mins, secs) : t('{0}分', mins)
}
