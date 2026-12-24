import { createBoundStore } from './create-store'
import type {
  BoardSnapshot,
  GanttRow,
  SessionStatus,
  TaskPriority,
  TaskSourceKind
} from '../../../shared/types'
import {
  includeTaskPriority,
  includeTaskSource,
  includeTaskStatus,
  includeTaskTag,
  includeTaskTool,
  loadTaskViewState,
  saveTaskViewState,
  type TaskSortBy,
  type ToolOption
} from '../utils/task-filters'

export type BoardFilterPatch = Partial<
  Pick<
    BoardUiState,
    | 'toolFilter'
    | 'statusFilter'
    | 'priorityFilter'
    | 'sourceFilter'
    | 'tagFilter'
    | 'taskSearchQuery'
    | 'taskSortBy'
  >
>

export interface BoardUiState {
  rows: GanttRow[]
  warnings: BoardSnapshot['warnings']
  lastSyncedAt: number
  isLoading: boolean
  isRefreshing: boolean
  boardError: string | null
  boardRevision: number
  toolFilter: ToolOption[]
  statusFilter: SessionStatus[]
  priorityFilter: TaskPriority[]
  sourceFilter: TaskSourceKind[]
  tagFilter: string[]
  taskSearchQuery: string
  taskSortBy: TaskSortBy
  applySnapshot: (snap: BoardSnapshot) => void
  setRows: (next: GanttRow[] | ((prev: GanttRow[]) => GanttRow[])) => void
  setLoading: (loading: boolean) => void
  setRefreshing: (refreshing: boolean) => void
  setBoardError: (error: string | null) => void
  invalidateBoard: () => void
  setFilters: (patch: BoardFilterPatch, storage?: Storage | null) => void
  revealRowInFilters: (match: GanttRow, storage?: Storage | null) => void
  hydrateFiltersFromStorage: (storage?: Storage | null) => void
  resetForTest: () => void
}

function createInitialBoardState(storage?: Storage | null) {
  const persisted = loadTaskViewState(storage)
  return {
    rows: [] as GanttRow[],
    warnings: [] as BoardSnapshot['warnings'],
    lastSyncedAt: 0,
    isLoading: true,
    isRefreshing: false,
    boardError: null as string | null,
    boardRevision: 0,
    toolFilter: persisted.tools,
    statusFilter: persisted.statuses,
    priorityFilter: persisted.priorities,
    sourceFilter: persisted.sources,
    tagFilter: [] as string[],
    taskSearchQuery: '',
    taskSortBy: persisted.sortBy
  }
}

function persistBoardFilters(
  state: Pick<
    BoardUiState,
    'toolFilter' | 'statusFilter' | 'priorityFilter' | 'sourceFilter' | 'taskSortBy'
  >,
  storage?: Storage | null
): void {
  const existing = loadTaskViewState(storage)
  saveTaskViewState(
    {
      tools: state.toolFilter,
      statuses: state.statusFilter,
      priorities: state.priorityFilter,
      sources: state.sourceFilter,
      sortBy: state.taskSortBy,
      openTaskTabIds: existing.openTaskTabIds,
      activeTaskTabId: existing.activeTaskTabId
    },
    storage
  )
}

export const useBoardStore = createBoundStore<BoardUiState>((set, get) => ({
  ...createInitialBoardState(),

  applySnapshot: (snap) =>
    set({
      boardError: null,
      rows: snap.rows,
      warnings: snap.warnings,
      lastSyncedAt: snap.lastSyncedAt
    }),

  setRows: (next) =>
    set((state) => ({
      rows: typeof next === 'function' ? next(state.rows) : next
    })),

  setLoading: (isLoading) => set({ isLoading }),
  setRefreshing: (isRefreshing) => set({ isRefreshing }),
  setBoardError: (boardError) => set({ boardError }),

  invalidateBoard: () =>
    set((state) => ({
      boardRevision: state.boardRevision + 1
    })),

  setFilters: (patch, storage) => {
    set(patch)
    const shouldPersist =
      patch.toolFilter !== undefined ||
      patch.statusFilter !== undefined ||
      patch.priorityFilter !== undefined ||
      patch.sourceFilter !== undefined ||
      patch.taskSortBy !== undefined
    if (shouldPersist) {
      persistBoardFilters(get(), storage)
    }
  },

  revealRowInFilters: (match, storage) => {
    const cur = get()
    const nextPatch: BoardFilterPatch = {
      statusFilter: includeTaskStatus(cur.statusFilter, match),
      toolFilter: includeTaskTool(cur.toolFilter, match),
      priorityFilter: includeTaskPriority(cur.priorityFilter, match),
      sourceFilter: includeTaskSource(cur.sourceFilter, match),
      tagFilter: includeTaskTag(cur.tagFilter, match),
      taskSearchQuery: ''
    }
    set(nextPatch)
    persistBoardFilters(get(), storage)
  },

  hydrateFiltersFromStorage: (storage) => {
    const persisted = loadTaskViewState(storage)
    set({
      toolFilter: persisted.tools,
      statusFilter: persisted.statuses,
      priorityFilter: persisted.priorities,
      sourceFilter: persisted.sources,
      taskSortBy: persisted.sortBy
    })
  },

  resetForTest: () => set(createInitialBoardState())
}))
