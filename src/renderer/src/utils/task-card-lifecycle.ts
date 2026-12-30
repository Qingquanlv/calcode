import { isSubtaskClosed, overlapsRange } from '../../../shared/calendar-events'
import { t } from '../../../shared/i18n'
import type {
  CalendarEventAutomation,
  GanttRow,
  SessionStatus,
  TriageQueueItem
} from '../../../shared/types'

export type TaskCardLifecycleState =
  | 'running'
  | 'stopping'
  | 'questioning'
  | 'review'
  | 'error'
  | 'unlinked'
  | 'completed'
  | 'cancelled'

export type TaskCardAutomationLike = Pick<
  CalendarEventAutomation,
  'eventId' | 'status' | 'runState' | 'closedAt'
>

export interface TaskCardPresentation {
  state: TaskCardLifecycleState
  label: string
  dotColor: string
  pulse: boolean
  isTerminal: boolean
  tone: 'active' | 'warning' | 'review' | 'error' | 'terminal' | 'neutral'
}

export interface ReconcileOpenTaskCardsInput {
  openTaskTabIds: readonly string[]
  activeTaskTabId: string
  rowsById: ReadonlyMap<string, GanttRow>
  automationsByEventId?: ReadonlyMap<string, TaskCardAutomationLike>
  triageByRowId?: ReadonlyMap<string, Pick<TriageQueueItem, 'category'>>
  inspectedClosedTabIds: ReadonlySet<string>
}

export interface ReconcileOpenTaskCardsResult {
  nextOpenTaskTabIds: string[]
  nextActiveTaskTabId: string
  closedRowIds: string[]
  nextInspectedClosedTabIds: Set<string>
  changed: boolean
}

export interface TaskCardLinkTarget {
  rowId: string
  calendarEventId: string | null
  calendarStartAt: number | null
  calendarNeedsNavigation: boolean
  ganttFocusTimeMs: number | null
  ganttNeedsNavigation: boolean
}

export function isTerminalTaskCardState(state: TaskCardLifecycleState): boolean {
  return state === 'completed' || state === 'cancelled'
}

/**
 * Finds the matching automation record for a Gantt row by checking its planned blocks.
 */
export function findRowAutomation(
  row: Pick<GanttRow, 'plannedBlocks'>,
  automationsByEventId?: ReadonlyMap<string, TaskCardAutomationLike>
): TaskCardAutomationLike | null {
  if (!automationsByEventId || row.plannedBlocks.length === 0) return null
  for (const block of row.plannedBlocks) {
    const match = automationsByEventId.get(block.eventId)
    if (match) return match
  }
  return null
}

/**
 * Resolves the unified execution task card lifecycle state from the live Gantt row,
 * optional calendar automation state, and optional triage queue item.
 *
 * Precedence:
 * 1. Terminal states (`cancelled` / `dropped` -> `'cancelled'`, `completed` / `completion` / `closedAt` -> `'completed'`)
 * 2. Transitional `'stopping'` (kept open until stop confirmation moves it to `'cancelled'`)
 * 3. Active attention states: `'error'` > `'questioning'` > `'running'` > `'review'`
 * 4. Queued automation -> `'running'`, fallback -> `'unlinked'`
 */
export function resolveTaskCardLifecycleState(
  row: Pick<GanttRow, 'status' | 'completion' | 'plannedBlocks'>,
  automation?: TaskCardAutomationLike | null,
  triageItem?: Pick<TriageQueueItem, 'category'> | null
): TaskCardLifecycleState {
  if (
    row.status === 'cancelled' ||
    automation?.runState === 'cancelled' ||
    automation?.runState === 'dropped'
  ) {
    return 'cancelled'
  }
  if (row.status === 'completed' || Boolean(row.completion) || isSubtaskClosed(automation)) {
    return 'completed'
  }
  if (automation?.runState === 'stopping') {
    return 'stopping'
  }
  if (
    row.status === 'error' ||
    automation?.runState === 'failed' ||
    automation?.runState === 'blocked' ||
    automation?.status === 'failed' ||
    automation?.status === 'interrupted'
  ) {
    return 'error'
  }
  if (
    row.status === 'answering' ||
    automation?.runState === 'running' ||
    automation?.status === 'preparing' ||
    automation?.status === 'running'
  ) {
    return 'running'
  }
  if (
    (triageItem?.category === 'ready_review' || triageItem?.category === 'answered') &&
    automation?.runState !== 'waiting_human'
  ) {
    return 'review'
  }
  if (row.status === 'questioning' || automation?.runState === 'waiting_human') {
    return 'questioning'
  }
  if (
    row.status === 'answered' ||
    automation?.runState === 'ready' ||
    automation?.runState === 'in_review'
  ) {
    return 'review'
  }
  if (automation?.status === 'queued' || automation?.runState === 'queued') {
    return 'running'
  }
  return 'unlinked'
}

/**
 * Returns visual presentation metadata for a task card tab in the right panel.
 */
export function getTaskCardPresentation(state: TaskCardLifecycleState): TaskCardPresentation {
  switch (state) {
    case 'running':
      return {
        state,
        label: t('执行中'),
        dotColor: '#2563EB',
        pulse: true,
        isTerminal: false,
        tone: 'active'
      }
    case 'stopping':
      return {
        state,
        label: t('停止中'),
        dotColor: '#D97706',
        pulse: true,
        isTerminal: false,
        tone: 'warning'
      }
    case 'questioning':
      return {
        state,
        label: t('反问中'),
        dotColor: '#EA580C',
        pulse: false,
        isTerminal: false,
        tone: 'warning'
      }
    case 'review':
      return {
        state,
        label: t('待验收'),
        dotColor: '#16A34A',
        pulse: false,
        isTerminal: false,
        tone: 'review'
      }
    case 'error':
      return {
        state,
        label: t('报错'),
        dotColor: '#DC2626',
        pulse: false,
        isTerminal: false,
        tone: 'error'
      }
    case 'completed':
      return {
        state,
        label: t('已完成'),
        dotColor: '#16A34A',
        pulse: false,
        isTerminal: true,
        tone: 'terminal'
      }
    case 'cancelled':
      return {
        state,
        label: t('已取消'),
        dotColor: '#8F959E',
        pulse: false,
        isTerminal: true,
        tone: 'terminal'
      }
    case 'unlinked':
    default:
      return {
        state: 'unlinked',
        label: t('未关联'),
        dotColor: '#94A3B8',
        pulse: false,
        isTerminal: false,
        tone: 'neutral'
      }
  }
}

/**
 * Reconciles open execution task cards against the latest board/automation state:
 * - Non-terminal cards (`running`, `stopping`, `questioning`, `review`, `error`, `unlinked`) stay open.
 * - Terminal cards (`completed`, `cancelled`) are auto-closed unless explicitly opened while already closed
 *   for post-hoc history inspection (`inspectedClosedTabIds`).
 * - If a previously inspected closed card is reopened (becomes non-terminal), it is removed from
 *   `inspectedClosedTabIds` so completing it again will auto-close it.
 * - If the active card auto-closes, focus falls back to the nearest surviving open card or `'main'`.
 */
export function reconcileOpenTaskCards(
  input: ReconcileOpenTaskCardsInput
): ReconcileOpenTaskCardsResult {
  const {
    openTaskTabIds,
    activeTaskTabId,
    rowsById,
    automationsByEventId,
    triageByRowId,
    inspectedClosedTabIds
  } = input

  const openSet = new Set(openTaskTabIds)
  const nextInspected = new Set<string>()
  for (const id of inspectedClosedTabIds) {
    if (openSet.has(id)) nextInspected.add(id)
  }

  const nextOpenTaskTabIds: string[] = []
  const closedRowIds: string[] = []

  for (const id of openTaskTabIds) {
    const row = rowsById.get(id)
    if (!row) {
      nextOpenTaskTabIds.push(id)
      continue
    }
    const automation = findRowAutomation(row, automationsByEventId)
    const triage = triageByRowId?.get(id) ?? null
    const state = resolveTaskCardLifecycleState(row, automation, triage)

    if (!isTerminalTaskCardState(state)) {
      nextInspected.delete(id)
      nextOpenTaskTabIds.push(id)
      continue
    }

    if (inspectedClosedTabIds.has(id)) {
      nextOpenTaskTabIds.push(id)
    } else {
      closedRowIds.push(id)
      nextInspected.delete(id)
    }
  }

  let nextActiveTaskTabId = activeTaskTabId
  if (closedRowIds.length > 0 && activeTaskTabId !== 'main' && closedRowIds.includes(activeTaskTabId)) {
    const closedIndex = openTaskTabIds.indexOf(activeTaskTabId)
    const survivingSet = new Set(nextOpenTaskTabIds)
    let fallback: string | null = null
    if (closedIndex >= 0) {
      for (let i = closedIndex + 1; i < openTaskTabIds.length; i++) {
        if (survivingSet.has(openTaskTabIds[i])) {
          fallback = openTaskTabIds[i]
          break
        }
      }
      if (!fallback) {
        for (let i = closedIndex - 1; i >= 0; i--) {
          if (survivingSet.has(openTaskTabIds[i])) {
            fallback = openTaskTabIds[i]
            break
          }
        }
      }
    }
    nextActiveTaskTabId = fallback ?? nextOpenTaskTabIds[0] ?? 'main'
  }

  const inspectedChanged =
    nextInspected.size !== inspectedClosedTabIds.size ||
    Array.from(nextInspected).some((id) => !inspectedClosedTabIds.has(id))
  const changed =
    closedRowIds.length > 0 ||
    nextActiveTaskTabId !== activeTaskTabId ||
    inspectedChanged

  return {
    nextOpenTaskTabIds,
    nextActiveTaskTabId,
    closedRowIds,
    nextInspectedClosedTabIds: nextInspected,
    changed
  }
}

/**
 * Finds open execution task tabs that should be immediately closed when a calendar automation
 * enters a terminal state (`completed` / `cancelled` / `dropped` / `closedAt != null`).
 */
export function findOpenTaskTabIdsClosedByAutomation(
  openTaskTabs: readonly Pick<GanttRow, 'rowId' | 'plannedBlocks'>[],
  automation: TaskCardAutomationLike,
  inspectedClosedTabIds: ReadonlySet<string>
): string[] {
  if (!isSubtaskClosed(automation)) return []
  const closed: string[] = []
  for (const row of openTaskTabs) {
    if (inspectedClosedTabIds.has(row.rowId)) continue
    if (row.plannedBlocks.some((block) => block.eventId === automation.eventId)) {
      closed.push(row.rowId)
    }
  }
  return closed
}

/**
 * Resolves the target calendar event and Gantt timeline timestamp to highlight and scroll to
 * when the user clicks an execution task card.
 */
export function resolveTaskCardLinkTarget(
  row: Pick<GanttRow, 'rowId' | 'plannedBlocks' | 'startedAt' | 'endedAt' | 'turns'>,
  calendarRange?: { startAt: number; endAt: number } | null,
  ganttWindow?: { rangeStart: number; rangeEnd: number } | null
): TaskCardLinkTarget {
  const calendarBlock =
    (calendarRange
      ? row.plannedBlocks.find((b) => overlapsRange(b, calendarRange.startAt, calendarRange.endAt))
      : undefined) ??
    row.plannedBlocks[0] ??
    null

  const calendarEventId = calendarBlock?.eventId ?? null
  const calendarStartAt = calendarBlock?.startAt ?? null
  const calendarNeedsNavigation = Boolean(
    calendarBlock &&
      calendarRange &&
      !overlapsRange(calendarBlock, calendarRange.startAt, calendarRange.endAt)
  )

  const candidates: number[] = []
  const lastTurn = row.turns[row.turns.length - 1]
  if (lastTurn) {
    if (lastTurn.assistantReplyAt !== null) candidates.push(lastTurn.assistantReplyAt)
    candidates.push(lastTurn.userSentAt)
  }
  for (const block of row.plannedBlocks) {
    candidates.push(block.startAt)
  }
  if (row.startedAt !== null) candidates.push(row.startedAt)
  if (row.endedAt !== null) candidates.push(row.endedAt)

  const validCandidates = candidates.filter((ts) => Number.isFinite(ts) && ts > 0)
  const inWindowCandidate = ganttWindow
    ? validCandidates.find((ts) => ts >= ganttWindow.rangeStart && ts < ganttWindow.rangeEnd)
    : undefined

  const ganttFocusTimeMs = inWindowCandidate ?? validCandidates[0] ?? null
  const ganttNeedsNavigation = Boolean(
    ganttFocusTimeMs !== null &&
      ganttWindow &&
      (ganttFocusTimeMs < ganttWindow.rangeStart || ganttFocusTimeMs >= ganttWindow.rangeEnd)
  )

  return {
    rowId: row.rowId,
    calendarEventId,
    calendarStartAt,
    calendarNeedsNavigation,
    ganttFocusTimeMs,
    ganttNeedsNavigation
  }
}

const LIVE_STATUS_PRIORITY: Record<SessionStatus, number> = {
  error: 7,
  questioning: 6,
  answering: 5,
  answered: 4,
  unlinked: 3,
  completed: 2,
  cancelled: 1
}

/**
 * Resolves the canonical Workbench review entry key for a triage queue item,
 * matching `buildReviewAgenda` in `src/shared/workbench.ts`.
 */
export function resolveTriageEntryKey(
  item: Pick<TriageQueueItem, 'itemId' | 'eventId' | 'rowId' | 'taskKey' | 'automation'>
): string {
  return item.eventId || item.automation?.eventId || item.taskKey || item.rowId || item.itemId
}

/**
 * Finds a matching triage queue item for a calendar eventId and/or Gantt rowId.
 */
export function findMatchingTriageItem(
  items: readonly TriageQueueItem[],
  target: { eventId?: string | null; rowId?: string | null }
): TriageQueueItem | null {
  const eventId = target.eventId || null
  const rowId = target.rowId || null
  if (!eventId && !rowId) return null
  if (eventId) {
    const byEvent = items.find(
      (item) => item.eventId === eventId || item.automation?.eventId === eventId
    )
    if (byEvent) return byEvent
  }
  if (rowId) {
    const byRow = items.find((item) => item.rowId === rowId)
    if (byRow) return byRow
  }
  return null
}

/**
 * Builds an eventId -> live SessionStatus map from board rows (and optional triage classifications)
 * so Calendar cards stay in real-time status lockstep with Gantt rows, triage cards, and task cards.
 */
export function resolveLiveRowStatusByEventId(
  rows: readonly Pick<GanttRow, 'rowId' | 'plannedBlocks' | 'status' | 'completion'>[],
  triageByRowId?: ReadonlyMap<string, Pick<TriageQueueItem, 'category'>>
): Map<string, SessionStatus> {
  const map = new Map<string, SessionStatus>()
  for (const row of rows) {
    const triageCategory = triageByRowId?.get(row.rowId)?.category
    let effectiveStatus: SessionStatus =
      row.status === 'cancelled'
        ? 'cancelled'
        : row.status === 'completed' || row.completion
          ? 'completed'
          : row.status
    if (
      effectiveStatus !== 'completed' &&
      effectiveStatus !== 'cancelled' &&
      effectiveStatus !== 'error' &&
      effectiveStatus !== 'answering'
    ) {
      if (triageCategory === 'ready_review' || triageCategory === 'answered') {
        effectiveStatus = 'answered'
      } else if (triageCategory === 'questioning') {
        effectiveStatus = 'questioning'
      } else if (triageCategory === 'error') {
        effectiveStatus = 'error'
      }
    }
    for (const block of row.plannedBlocks) {
      const prev = map.get(block.eventId)
      if (!prev || LIVE_STATUS_PRIORITY[effectiveStatus] > LIVE_STATUS_PRIORITY[prev]) {
        map.set(block.eventId, effectiveStatus)
      }
    }
  }
  return map
}
