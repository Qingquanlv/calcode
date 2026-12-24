import {
  resolveTaskSourceKind,
  TASK_PRIORITY_RANK,
  type GanttRow,
  type SessionStatus,
  type TagRecord,
  type TaskPriority,
  type TaskSourceKind,
  type ToolType
} from '../../../shared/types'
import { TOOL_ORDER } from '../../../shared/agents'
import { STATUS_META } from './ui-tokens'

export type ToolOption = ToolType | 'unlinked'
export const ALL_TOOL_VALUES: ToolOption[] = [...TOOL_ORDER, 'unlinked']
export const ALL_STATUS_VALUES = Object.keys(STATUS_META) as SessionStatus[]
export const DEFAULT_STATUS_VALUES: SessionStatus[] = ALL_STATUS_VALUES.filter(
  (status) => status !== 'completed'
)
export const ALL_PRIORITY_VALUES: TaskPriority[] = ['P0', 'P1', 'P2']
export const ALL_SOURCE_VALUES: TaskSourceKind[] = ['github', 'gitlab', 'manual']

export type TaskSortBy = 'default' | 'priority' | 'status' | 'time' | 'recent'
export const ALL_SORT_OPTIONS: readonly TaskSortBy[] = ['default', 'priority', 'status', 'time', 'recent']

export const PRIORITY_SORT_RANK: Record<TaskPriority, number> = TASK_PRIORITY_RANK

export const STATUS_SORT_RANK: Record<SessionStatus, number> = {
  error: 0,
  questioning: 1,
  answering: 2,
  answered: 3,
  unlinked: 4,
  cancelled: 5,
  completed: 6
}

export type FilterableTaskRow = Pick<GanttRow, 'tool' | 'status'> & {
  priority?: TaskPriority
  sourceKind?: TaskSourceKind | string | null
  taskTitle?: string
  projectName?: string
  linkedProjectName?: string | null
  tagId?: string | null
  tagName?: string | null
  sessionTitle?: string | null
}

export const UNTAGGED_FILTER_VALUE = '__untagged__'

export interface BoardTagFilterOption {
  id: string
  label: string
  isUntagged?: boolean
}

export interface TaskFilterSelection {
  tools: ToolOption[]
  statuses: SessionStatus[]
  priorities: TaskPriority[]
  sources?: TaskSourceKind[]
}

export interface CalendarJumpTarget {
  exact?: boolean
  eventId: string
  title: string
  projectName: string | null
  startAt: number
}

function getTaskToolOption(row: Pick<GanttRow, 'tool'>): ToolOption {
  return row.tool ?? 'unlinked'
}

export function getTaskPriorityOption(row: { priority?: TaskPriority }): TaskPriority {
  return row.priority === 'P0' || row.priority === 'P2' ? row.priority : 'P1'
}

function getTaskSourceOption(row: { sourceKind?: TaskSourceKind | string | null }): TaskSourceKind {
  return resolveTaskSourceKind(row.sourceKind)
}

function getTaskTagOption(row: { tagId?: string | null }): string {
  const trimmed = row.tagId?.trim()
  return trimmed ? trimmed : UNTAGGED_FILTER_VALUE
}

export function collectBoardTagOptions(
  rows: readonly Pick<FilterableTaskRow, 'tagId' | 'tagName'>[],
  untaggedLabel: string,
  unnamedLabel: string
): BoardTagFilterOption[] {
  const byId = new Map<string, string>()
  let hasUntagged = false
  for (const row of rows) {
    const id = row.tagId?.trim()
    if (!id) {
      hasUntagged = true
      continue
    }
    if (!byId.has(id)) {
      byId.set(id, row.tagName?.trim() || unnamedLabel)
    }
  }
  const options: BoardTagFilterOption[] = Array.from(byId.entries())
    .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]))
    .map(([id, label]) => ({ id, label }))
  if (hasUntagged) {
    options.push({ id: UNTAGGED_FILTER_VALUE, label: untaggedLabel, isUntagged: true })
  }
  return options
}

export function includeTaskTag(
  tags: string[],
  row: { tagId?: string | null }
): string[] {
  if (tags.length === 0) return tags
  const tag = getTaskTagOption(row)
  return tags.includes(tag) ? tags : [...tags, tag]
}

export function includeTaskTool(tools: ToolOption[], row: Pick<GanttRow, 'tool'>): ToolOption[] {
  const tool = getTaskToolOption(row)
  return tools.includes(tool) ? tools : [...tools, tool]
}

export function includeTaskStatus(
  statuses: SessionStatus[],
  row: Pick<GanttRow, 'status'>
): SessionStatus[] {
  return statuses.includes(row.status) ? statuses : [...statuses, row.status]
}

export function includeTaskPriority(
  priorities: TaskPriority[],
  row: { priority?: TaskPriority }
): TaskPriority[] {
  const priority = getTaskPriorityOption(row)
  return priorities.includes(priority) ? priorities : [...priorities, priority]
}

export function includeTaskSource(
  sources: TaskSourceKind[],
  row: { sourceKind?: TaskSourceKind | string | null }
): TaskSourceKind[] {
  const source = getTaskSourceOption(row)
  return sources.includes(source) ? sources : [...sources, source]
}

export function includeTaskInFilters(
  filters: TaskFilterSelection,
  row: FilterableTaskRow
): TaskFilterSelection {
  const next: TaskFilterSelection = {
    tools: includeTaskTool(filters.tools, row),
    statuses: includeTaskStatus(filters.statuses, row),
    priorities: includeTaskPriority(filters.priorities, row)
  }
  if (filters.sources) {
    next.sources = includeTaskSource(filters.sources, row)
  }
  return next
}

export function findCalendarJumpRow(
  rows: readonly GanttRow[],
  target: Pick<CalendarJumpTarget, 'eventId' | 'title' | 'projectName'>
): GanttRow | undefined {
  return (
    rows.find((row) => row.plannedBlocks.some((b) => b.eventId === target.eventId)) ??
    rows.find(
      (row) =>
        row.taskTitle === target.title &&
        (row.projectName ?? '') === (target.projectName ?? '')
    )
  )
}

function matchesTaskQuery(row: FilterableTaskRow, normalizedQuery: string): boolean {
  if (!normalizedQuery) return true
  const fields = [
    row.taskTitle,
    row.projectName,
    row.linkedProjectName,
    row.tagName,
    row.sessionTitle
  ]
  return fields.some((field) => typeof field === 'string' && field.toLowerCase().includes(normalizedQuery))
}

// Each menu previews its options under the other menus' current selection.
export function filterTasks<T extends FilterableTaskRow>(
  rows: readonly T[],
  tools: readonly ToolOption[],
  statuses: readonly SessionStatus[],
  priorities: readonly TaskPriority[] = ALL_PRIORITY_VALUES,
  sources: readonly TaskSourceKind[] = ALL_SOURCE_VALUES,
  query = '',
  tags: readonly string[] = []
) {
  const normalizedQuery = query.trim().toLowerCase()
  const toolCounts: Partial<Record<ToolOption, number>> = {}
  const statusCounts: Partial<Record<SessionStatus, number>> = {}
  const priorityCounts: Partial<Record<TaskPriority, number>> = {}
  const sourceCounts: Partial<Record<TaskSourceKind, number>> = {}
  const tagCounts: Partial<Record<string, number>> = {}
  const hasTagFilter = tags.length > 0
  const filteredRows = rows.filter(row => {
    if (!matchesTaskQuery(row, normalizedQuery)) return false

    const tool = getTaskToolOption(row)
    const priority = getTaskPriorityOption(row)
    const source = getTaskSourceOption(row)
    const tag = getTaskTagOption(row)

    const toolMatches = tools.includes(tool)
    const statusMatches = statuses.includes(row.status)
    const priorityMatches = priorities.includes(priority)
    const sourceMatches = sources.includes(source)
    const tagMatches = !hasTagFilter || tags.includes(tag)

    if (statusMatches && priorityMatches && sourceMatches && tagMatches) {
      toolCounts[tool] = (toolCounts[tool] ?? 0) + 1
    }
    if (toolMatches && priorityMatches && sourceMatches && tagMatches) {
      statusCounts[row.status] = (statusCounts[row.status] ?? 0) + 1
    }
    if (toolMatches && statusMatches && sourceMatches && tagMatches) {
      priorityCounts[priority] = (priorityCounts[priority] ?? 0) + 1
    }
    if (toolMatches && statusMatches && priorityMatches && tagMatches) {
      sourceCounts[source] = (sourceCounts[source] ?? 0) + 1
    }
    if (toolMatches && statusMatches && priorityMatches && sourceMatches) {
      tagCounts[tag] = (tagCounts[tag] ?? 0) + 1
    }
    return toolMatches && statusMatches && priorityMatches && sourceMatches && tagMatches
  })
  return { filteredRows, toolCounts, statusCounts, priorityCounts, sourceCounts, tagCounts }
}

export function rowEarliestTimestamp(row: Pick<GanttRow, 'plannedBlocks' | 'startedAt'>): number {
  let earliest = Number.MAX_SAFE_INTEGER
  for (const block of row.plannedBlocks) {
    if (block.startAt < earliest) earliest = block.startAt
  }
  if (row.startedAt !== null && row.startedAt < earliest) earliest = row.startedAt
  return earliest
}

export function rowRecentTimestamp(
  row: Pick<GanttRow, 'lastMessageTs' | 'endedAt' | 'startedAt' | 'plannedBlocks'>
): number {
  let latest = 0
  if (row.lastMessageTs && row.lastMessageTs > latest) latest = row.lastMessageTs
  if (row.endedAt && row.endedAt > latest) latest = row.endedAt
  if (row.startedAt && row.startedAt > latest) latest = row.startedAt
  for (const block of row.plannedBlocks) {
    if (block.endAt > latest) latest = block.endAt
    if (block.startAt > latest) latest = block.startAt
  }
  return latest
}

function compareTaskRows(a: GanttRow, b: GanttRow, sortBy: TaskSortBy): number {
  if (sortBy === 'default') return 0

  const prioCmp = PRIORITY_SORT_RANK[getTaskPriorityOption(a)] - PRIORITY_SORT_RANK[getTaskPriorityOption(b)]
  const statusCmp = STATUS_SORT_RANK[a.status] - STATUS_SORT_RANK[b.status]
  const timeCmp = rowEarliestTimestamp(a) - rowEarliestTimestamp(b)
  const recentCmp = rowRecentTimestamp(b) - rowRecentTimestamp(a)

  if (sortBy === 'priority') {
    if (prioCmp !== 0) return prioCmp
    if (statusCmp !== 0) return statusCmp
    if (timeCmp !== 0) return timeCmp
  } else if (sortBy === 'status') {
    if (statusCmp !== 0) return statusCmp
    if (prioCmp !== 0) return prioCmp
    if (timeCmp !== 0) return timeCmp
  } else if (sortBy === 'time') {
    if (timeCmp !== 0) return timeCmp
    if (prioCmp !== 0) return prioCmp
    if (statusCmp !== 0) return statusCmp
  } else if (sortBy === 'recent') {
    if (recentCmp !== 0) return recentCmp
    if (prioCmp !== 0) return prioCmp
    if (statusCmp !== 0) return statusCmp
  }

  const titleCmp = a.taskTitle.localeCompare(b.taskTitle)
  if (titleCmp !== 0) return titleCmp
  return a.rowId.localeCompare(b.rowId)
}

export function sortTaskRows(rows: readonly GanttRow[], sortBy: TaskSortBy): GanttRow[] {
  if (sortBy === 'default' || rows.length <= 1) return [...rows]
  return [...rows].sort((a, b) => compareTaskRows(a, b, sortBy))
}

export function normalizeTagName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase()
}

export interface TagOptionGroups {
  currentProject: TagRecord[]
  other: TagRecord[]
  exactMatch: TagRecord | null
  canCreateNew: boolean
  trimmedQuery: string
}

export function filterTagOptions(
  tags: readonly TagRecord[],
  query: string,
  selectedProjectId: string | null,
  projectNamesById?: ReadonlyMap<string, string>
): TagOptionGroups {
  const trimmedQuery = query.trim()
  const lowerQuery = trimmedQuery.toLowerCase()
  const normalizedQuery = normalizeTagName(trimmedQuery)
  const sorted = sortTagsForSelect(tags, selectedProjectId)

  const exactMatch = normalizedQuery
    ? sorted.find(
        (tag) =>
          tag.projectId === selectedProjectId &&
          normalizeTagName(tag.name) === normalizedQuery
      ) ?? null
    : null

  const currentProject: TagRecord[] = []
  const other: TagRecord[] = []

  for (const tag of sorted) {
    if (lowerQuery) {
      const projName =
        (tag.projectId ? projectNamesById?.get(tag.projectId) : null) ?? tag.projectName ?? ''
      const haystack = [tag.name, projName].join(' ').toLowerCase()
      if (!haystack.includes(lowerQuery)) continue
    }
    if (selectedProjectId && tag.projectId === selectedProjectId) {
      currentProject.push(tag)
    } else {
      other.push(tag)
    }
  }

  return {
    currentProject,
    other,
    exactMatch,
    canCreateNew: Boolean(trimmedQuery) && !exactMatch,
    trimmedQuery
  }
}

export function sortTagsForSelect(
  tags: readonly TagRecord[],
  selectedProjectId: string | null
): TagRecord[] {
  return [...tags].sort((a, b) => {
    if (selectedProjectId) {
      const aMatch = a.projectId === selectedProjectId ? 0 : 1
      const bMatch = b.projectId === selectedProjectId ? 0 : 1
      if (aMatch !== bMatch) return aMatch - bMatch
    }

    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return a.name.localeCompare(b.name)
  })
}

export interface PersistedTaskViewState {
  tools: ToolOption[]
  statuses: SessionStatus[]
  priorities: TaskPriority[]
  sources: TaskSourceKind[]
  sortBy: TaskSortBy
  openTaskTabIds: string[]
  activeTaskTabId: string
}

const TASK_VIEW_STATE_STORAGE_KEY = 'calcode.task-view-state.v1'

function sanitizeUniqueEnumList<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fallback: readonly T[]
): T[] {
  if (!Array.isArray(raw)) return [...fallback]
  const allowedSet = new Set<string>(allowed)
  const seen = new Set<T>()
  const result: T[] = []
  for (const item of raw) {
    if (typeof item === 'string' && allowedSet.has(item) && !seen.has(item as T)) {
      seen.add(item as T)
      result.push(item as T)
    }
  }
  return result
}

export function loadTaskViewState(storage?: Pick<Storage, 'getItem'> | null): PersistedTaskViewState {
  const defaults: PersistedTaskViewState = {
    tools: [...ALL_TOOL_VALUES],
    statuses: [...DEFAULT_STATUS_VALUES],
    priorities: [...ALL_PRIORITY_VALUES],
    sources: [...ALL_SOURCE_VALUES],
    sortBy: 'default',
    openTaskTabIds: [],
    activeTaskTabId: 'main'
  }
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!store) return defaults
  try {
    const raw = store.getItem(TASK_VIEW_STATE_STORAGE_KEY)
    if (!raw) return defaults
    const parsed = JSON.parse(raw) as Partial<Record<keyof PersistedTaskViewState, unknown>>
    const sortBy: TaskSortBy =
      typeof parsed.sortBy === 'string' && (ALL_SORT_OPTIONS as readonly string[]).includes(parsed.sortBy)
        ? (parsed.sortBy as TaskSortBy)
        : defaults.sortBy
    const openTaskTabIds = Array.isArray(parsed.openTaskTabIds)
      ? Array.from(
          new Set(
            parsed.openTaskTabIds.filter(
              (id): id is string => typeof id === 'string' && id.trim().length > 0 && id !== 'main'
            )
          )
        ).slice(-12)
      : defaults.openTaskTabIds
    const activeTaskTabId =
      typeof parsed.activeTaskTabId === 'string' &&
      (parsed.activeTaskTabId === 'main' || openTaskTabIds.includes(parsed.activeTaskTabId))
        ? parsed.activeTaskTabId
        : 'main'

    return {
      tools: sanitizeUniqueEnumList(parsed.tools, ALL_TOOL_VALUES, defaults.tools),
      statuses: sanitizeUniqueEnumList(parsed.statuses, ALL_STATUS_VALUES, defaults.statuses),
      priorities: sanitizeUniqueEnumList(parsed.priorities, ALL_PRIORITY_VALUES, defaults.priorities),
      sources: sanitizeUniqueEnumList(parsed.sources, ALL_SOURCE_VALUES, defaults.sources),
      sortBy,
      openTaskTabIds,
      activeTaskTabId
    }
  } catch {
    return defaults
  }
}

export function saveTaskViewState(
  state: PersistedTaskViewState,
  storage?: Pick<Storage, 'setItem'> | null
): void {
  const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null)
  if (!store) return
  try {
    store.setItem(
      TASK_VIEW_STATE_STORAGE_KEY,
      JSON.stringify({
        tools: state.tools,
        statuses: state.statuses,
        priorities: state.priorities,
        sources: state.sources,
        sortBy: state.sortBy,
        openTaskTabIds: state.openTaskTabIds.slice(-12),
        activeTaskTabId: state.activeTaskTabId
      })
    )
  } catch {
    // Ignore storage quota / privacy errors
  }
}
