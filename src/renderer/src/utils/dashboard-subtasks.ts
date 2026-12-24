import { getDashboardSubtaskSessions, isSubtaskSessionUnfinished } from '../../../shared/dashboard-completion'
import type {
  DashboardSnapshot,
  DashboardSubtaskRow,
  DashboardSubtaskSession,
  GanttRow,
  SessionStatus
} from '../../../shared/types'

export type DashboardSubtaskStatusFilter = SessionStatus | 'open' | 'overdue' | 'all'

export function isDashboardBlocker(row: DashboardSubtaskRow): boolean {
  return row.status === 'error' || row.status === 'questioning'
}

export function isOpenOverdue(row: DashboardSubtaskRow): boolean {
  return isSubtaskSessionUnfinished(row) && row.overdueMs > 0
}

// Historical wait and token use do not tell us whether someone needs to act now.
function actionRank(row: DashboardSubtaskRow, now: number): number {
  if (!isSubtaskSessionUnfinished(row)) return 6
  if (isDashboardBlocker(row)) return 0
  if (row.overdueMs > 0) return 1
  if (row.status === 'answered') return 2
  if (row.status === 'answering') return 4
  return row.plannedStartAt != null && row.plannedStartAt > now ? 5 : 3
}

export function filterDashboardSubtasks(
  { subtasks, generatedAt }: Pick<DashboardSnapshot, 'subtasks' | 'generatedAt'>,
  filter: DashboardSubtaskStatusFilter
): DashboardSubtaskRow[] {
  return subtasks.filter(row => {
    if (filter === 'all') return true
    if (filter === 'open') return isSubtaskSessionUnfinished(row)
    if (filter === 'overdue') return isOpenOverdue(row)
    return row.status === filter
  }).sort((a, b) =>
    actionRank(a, generatedAt) - actionRank(b, generatedAt) ||
    (a.priority ?? 'P1').localeCompare(b.priority ?? 'P1') ||
    b.overdueMs - a.overdueMs ||
    (a.plannedEndAt ?? Number.MAX_SAFE_INTEGER) - (b.plannedEndAt ?? Number.MAX_SAFE_INTEGER) ||
    a.taskKey.localeCompare(b.taskKey)
  )
}

export interface ResolvedSubtaskDisplay {
  /** Session that owns the primary displayed status/tool and default Gantt jump. */
  primary: DashboardSubtaskSession
  /** Sessions shown for this subtask under the active status filter. */
  visibleSessions: DashboardSubtaskSession[]
  /** True when the current view summarizes multiple sessions on one row. */
  isMultiSession: boolean
  /** Jump target payload passed to onJumpToSubtask for the default Gantt button. */
  jumpTarget: DashboardSubtaskRow
}

const getSubtaskSessions = getDashboardSubtaskSessions

export function buildSubtaskJumpTarget(
  subtask: DashboardSubtaskRow,
  session: DashboardSubtaskSession
): DashboardSubtaskRow {
  const hasSessionTime = session.startedAt !== null || session.endedAt !== null
  const startedAt = hasSessionTime
    ? session.startedAt
    : subtask.plannedEndAt !== null
      ? null
      : subtask.startedAt
  const endedAt = hasSessionTime
    ? session.endedAt
    : subtask.plannedEndAt !== null
      ? null
      : subtask.endedAt

  return {
    ...subtask,
    status: session.status,
    tool: session.tool,
    sessionId: session.sessionId,
    rowId: session.rowId,
    startedAt,
    endedAt
  }
}

export function resolveSubtaskDisplay(
  subtask: DashboardSubtaskRow,
  statusFilter: DashboardSubtaskStatusFilter
): ResolvedSubtaskDisplay {
  const allSessions = getSubtaskSessions(subtask)
  let visibleSessions = allSessions

  if (statusFilter !== 'all' && statusFilter !== 'open' && statusFilter !== 'overdue') {
    const matching = allSessions.filter((sess) => sess.status === statusFilter)
    if (matching.length > 0) {
      visibleSessions = matching
    }
  }

  const primary = visibleSessions[0]
  const isMultiSession = visibleSessions.length > 1
  const jumpTarget =
    allSessions.length <= 1 && primary.rowId === (subtask.rowId ?? subtask.taskKey)
      ? subtask
      : buildSubtaskJumpTarget(subtask, primary)

  return {
    primary,
    visibleSessions,
    isMultiSession,
    jumpTarget
  }
}

export function findDashboardJumpRow(
  rows: GanttRow[],
  target: Pick<DashboardSubtaskRow, 'rowId' | 'taskKey' | 'tool' | 'sessionId'>
): GanttRow | undefined {
  if (target.rowId) {
    const byRowId = rows.find((row) => row.rowId === target.rowId)
    if (byRowId) return byRowId
  }
  if (target.tool && target.sessionId) {
    return rows.find(
      (row) =>
        row.taskKey === target.taskKey &&
        row.tool === target.tool &&
        row.sessionId === target.sessionId
    )
  }
  return undefined
}
