import {
  Activity,
  TriangleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  ClipboardCheck,
  MessageSquareReply
} from 'lucide-react'
import { singlePlannedBlock } from '../../../../shared/calendar-events'
import { formatCliToolLabel } from '../../../../shared/agents'
import { getLocale, t } from '../../../../shared/i18n'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  ElectronAPI,
  GanttRow,
  PlannedBlock,
  SessionStatus,
  TaskPriority
} from '../../../../shared/types'

export async function acceptMobileTask(
  api: Pick<ElectronAPI, 'completeSubtask' | 'setGanttCompletion'>,
  row: GanttRow,
  eventId: string | null,
  automations: CalendarEventAutomation[]
) {
  // Completing an automation closes the whole task. A session review must leave its siblings open.
  const auto = automations.find(item => item.eventId === eventId)
  if (auto && !row.multipleSessions && (!row.sessionId || row.automationSessionMatched)) {
    const result = await api.completeSubtask({ eventId: auto.eventId, closedReason: 'manual_accept' })
    if (!result.ok) throw new Error(result.error || t('验收失败'))
    return
  }
  await api.setGanttCompletion({
    taskKey: row.taskKey,
    tool: row.tool,
    sessionId: row.sessionId,
    bindingSource: row.bindingSource,
    lastMessageTs: row.lastMessageTs ?? null,
    eventId: singlePlannedBlock(row)?.eventId ?? null,
    previous: null,
    confirmed: row.status === 'questioning'
  })
}

export function canLaunchTask(auto?: CalendarEventAutomation | null) {
  return !!auto?.agentTool && !auto.createdSessionId && auto.status !== 'created' &&
    auto.status !== 'running' && auto.status !== 'preparing' && auto.runState !== 'stopping' && !auto.closedAt
}

export const taskStyles = {
  answering: { tone: 'brand', icon: Activity, label: () => t('运行中') },
  questioning: { tone: 'violet', icon: MessageSquareReply, label: () => t('待回复') },
  error: { tone: 'coral', icon: TriangleAlert, label: () => t('待修复') },
  answered: { tone: 'teal', icon: ClipboardCheck, label: () => t('待验收') },
  unlinked: { tone: 'sub', icon: CircleDashed, label: () => t('未开始') },
  completed: { tone: 'sub', icon: CircleCheck, label: () => t('已完成') },
  cancelled: { tone: 'sub', icon: CircleX, label: () => t('已取消') }
} as const
export const statuses = Object.keys(taskStyles) as SessionStatus[]
export const defaultStatuses: SessionStatus[] = statuses.filter((status) => status !== 'completed')
export const toolLabel = (row: GanttRow) => (row.tool ? formatCliToolLabel(row.tool) : '')
export const projectLabel = (row: GanttRow) => row.linkedProjectName || row.projectName || t('未分组')

export type TaskFilters = {
  query: string
  project: string
  tag: string
  priority: TaskPriority | ''
  statuses: SessionStatus[]
}
export const emptyFilters: TaskFilters = {
  query: '',
  project: '',
  tag: '',
  priority: '',
  statuses: defaultStatuses
}

export function isAllStatusesSelected(selected: readonly SessionStatus[]): boolean {
  return statuses.every((status) => selected.includes(status))
}

export function isDefaultStatusSelection(selected: readonly SessionStatus[]): boolean {
  return (
    selected.length === defaultStatuses.length &&
    defaultStatuses.every((status) => selected.includes(status))
  )
}

export function toggleStatusFilter(
  selected: readonly SessionStatus[],
  status: SessionStatus
): SessionStatus[] {
  return selected.includes(status)
    ? selected.filter((item) => item !== status)
    : statuses.filter((item) => item === status || selected.includes(item))
}

export function formatStatusSelectionLabel(selected: readonly SessionStatus[]): string {
  if (isAllStatusesSelected(selected)) return t('全部状态')
  if (selected.length === 0) return t('无选择')
  if (selected.length === 1) return taskStyles[selected[0]].label()
  if (selected.length === statuses.length - 1) {
    const missing = statuses.find((status) => !selected.includes(status))!
    return t('除{0}外', taskStyles[missing].label())
  }
  return selected.map((status) => taskStyles[status].label()).join(' · ')
}

export function filterTasks(rows: GanttRow[], filters: TaskFilters) {
  const q = filters.query.trim().toLowerCase()
  const selectedStatuses = filters.statuses ?? defaultStatuses
  return rows
    .filter(
      (row) =>
        (!filters.project || projectLabel(row) === filters.project) &&
        selectedStatuses.includes(row.status) &&
        (!filters.tag || row.tagName === filters.tag) &&
        (!filters.priority || (row.priority ?? 'P1') === filters.priority) &&
        (!q ||
          [
            row.taskTitle,
            row.projectName,
            row.linkedProjectName,
            row.tagName,
            row.sessionTitle,
            toolLabel(row)
          ]
            .join(' ')
            .toLowerCase()
            .includes(q))
    )
    .sort((a, b) => statuses.indexOf(a.status) - statuses.indexOf(b.status))
}

export function localDay(ms: number, offset = 0) {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).getTime()
}

export function taskWeek(ms: number) {
  const offset = (new Date(ms).getDay() + 6) % 7
  return Array.from({ length: 7 }, (_, i) => localDay(ms, i - offset))
}

export function dayLabel(ms: number) {
  return new Date(ms).toLocaleDateString(getLocale(), { month: 'short', day: 'numeric' })
}

export function clock(ms: number) {
  const date = new Date(ms)
  return String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0')
}

// Half-open day boundaries, including a zero-length marker only on its start day.
export function overlaps(block: PlannedBlock, start: number, end: number) {
  return (
    block.startAt < end && (block.endAt > start || (block.startAt === block.endAt && block.startAt >= start))
  )
}

export const calendarProjectLabel = (event: CalendarEventItem) => event.projectName || t('未分组')

export function filterStandaloneEvents(events: CalendarEventItem[], filters: TaskFilters) {
  // A standalone appointment has no tag, priority or session. Treat it as unlinked in the status picker.
  if (filters.tag || filters.priority || !(filters.statuses ?? defaultStatuses).includes('unlinked')) return []
  const query = filters.query.trim().toLowerCase()
  return events.filter(event =>
    (!filters.project || calendarProjectLabel(event) === filters.project) &&
    (!query || [event.title, event.projectName, event.calendarName].join(' ').toLowerCase().includes(query))
  )
}

type CalendarSlot = { row: GanttRow; block: PlannedBlock } | { row: null; block: CalendarEventItem }

export function calendarSlots(rows: GanttRow[], standalone: CalendarEventItem[]) {
  const slots = new Map<string, CalendarSlot>()
  for (const row of rows) {
    for (const block of row.plannedBlocks) {
      if (!slots.has(block.eventId)) slots.set(block.eventId, { row, block })
    }
  }
  for (const block of standalone) {
    slots.set(block.eventId, { row: null, block })
  }
  return slots
}

export function weekSpan(block: PlannedBlock, days: number[]) {
  const columns = days.flatMap((day, i) => (overlaps(block, day, localDay(day, 1)) ? [i + 1] : []))
  return columns.length ? { start: columns[0], length: columns.length } : null
}

export function hourSpan(
  block: Pick<PlannedBlock, 'startAt' | 'endAt'>,
  dayStart: number,
  dayEnd: number
): { leftPct: number; widthPct: number } | null {
  const duration = dayEnd - dayStart
  if (duration <= 0 || block.endAt <= dayStart || block.startAt >= dayEnd) return null
  const clippedStart = Math.max(block.startAt, dayStart)
  const clippedEnd = Math.min(block.endAt, dayEnd)
  const leftPct = ((clippedStart - dayStart) / duration) * 100
  const rawWidth = ((clippedEnd - clippedStart) / duration) * 100
  const widthPct = Math.min(100 - leftPct, Math.max(0.5, rawWidth))
  return { leftPct, widthPct }
}

export function toLocalInput(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// Multiple bound sessions can expose the same underlying task as separate rows.
export function withTaskSchedule(rows: GanttRow[], taskKey: string, event: CalendarEventItem) {
  const { eventId, startAt, endAt, calendarName } = event
  return rows.map((row) =>
    row.taskKey === taskKey && row.plannedBlocks.length === 0
      ? { ...row, plannedBlocks: [{ eventId, startAt, endAt, calendarName }] }
      : row
  )
}
