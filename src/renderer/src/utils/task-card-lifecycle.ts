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

const TASK_CARD_META: Record<
  TaskCardLifecycleState,
  Omit<TaskCardPresentation, 'state' | 'label'> & { label: () => string }
> = {
  running: { label: () => t('执行中'), dotColor: '#2563EB', pulse: true, isTerminal: false, tone: 'active' },
  stopping: { label: () => t('停止中'), dotColor: '#D97706', pulse: true, isTerminal: false, tone: 'warning' },
  questioning: { label: () => t('反问中'), dotColor: '#EA580C', pulse: false, isTerminal: false, tone: 'warning' },
  review: { label: () => t('待验收'), dotColor: '#16A34A', pulse: false, isTerminal: false, tone: 'review' },
  error: { label: () => t('报错'), dotColor: '#DC2626', pulse: false, isTerminal: false, tone: 'error' },
  completed: { label: () => t('已完成'), dotColor: '#16A34A', pulse: false, isTerminal: true, tone: 'terminal' },
  cancelled: { label: () => t('已取消'), dotColor: '#8F959E', pulse: false, isTerminal: true, tone: 'terminal' },
  unlinked: { label: () => t('未关联'), dotColor: '#94A3B8', pulse: false, isTerminal: false, tone: 'neutral' }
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

export function isTerminalTaskCardState(state: TaskCardLifecycleState): boolean {
  return state === 'completed' || state === 'cancelled'
}

export function findRowAutomation(
  row: Pick<GanttRow, 'plannedBlocks'>,
  automationsByEventId?: ReadonlyMap<string, TaskCardAutomationLike>
): TaskCardAutomationLike | null {
  if (!automationsByEventId) return null
  for (const block of row.plannedBlocks) {
    const match = automationsByEventId.get(block.eventId)
    if (match) return match
  }
  return null
}

/**
 * Resolves the unified execution task card lifecycle state from the live Gantt row,
 * optional calendar automation state, and optional triage queue item.
 */
export function resolveTaskCardLifecycleState(
  row: Pick<GanttRow, 'status' | 'completion' | 'plannedBlocks'>,
  automation?: TaskCardAutomationLike | null,
  triageItem?: Pick<TriageQueueItem, 'category'> | null
): TaskCardLifecycleState {
  const runState = automation?.runState
  const autoStatus = automation?.status

  if (row.status === 'cancelled' || runState === 'cancelled' || runState === 'dropped') {
    return 'cancelled'
  }
  if (row.status === 'completed' || Boolean(row.completion) || isSubtaskClosed(automation)) {
    return 'completed'
  }
  if (runState === 'stopping') return 'stopping'
  if (
    row.status === 'error' ||
    runState === 'failed' ||
    runState === 'blocked' ||
    autoStatus === 'failed' ||
    autoStatus === 'interrupted'
  ) {
    return 'error'
  }
  if (
    row.status === 'answering' ||
    runState === 'running' ||
    autoStatus === 'preparing' ||
    autoStatus === 'running'
  ) {
    return 'running'
  }
  if (
    (triageItem?.category === 'ready_review' || triageItem?.category === 'answered') &&
    runState !== 'waiting_human'
  ) {
    return 'review'
  }
  if (row.status === 'questioning' || runState === 'waiting_human') return 'questioning'
  if (row.status === 'answered' || runState === 'ready' || runState === 'in_review') return 'review'
  if (autoStatus === 'queued' || runState === 'queued') return 'running'
  return 'unlinked'
}

export function getTaskCardPresentation(state: TaskCardLifecycleState): TaskCardPresentation {
  const meta = TASK_CARD_META[state] ?? TASK_CARD_META.unlinked
  return {
    state: state in TASK_CARD_META ? state : 'unlinked',
    label: meta.label(),
    dotColor: meta.dotColor,
    pulse: meta.pulse,
    isTerminal: meta.isTerminal,
    tone: meta.tone
  }
}

/**
 * Picks the nearest surviving open task tab (preferring the next tab to the right,
 * then left, then `'main'`) when `closedActiveId` is removed from `prevTabs`.
 */
export function pickFallbackActiveTab(
  prevTabs: readonly string[],
  survivingTabs: readonly string[],
  closedActiveId: string
): string {
  const idx = prevTabs.indexOf(closedActiveId)
  if (idx >= 0) {
    const surviving = new Set(survivingTabs)
    for (let i = idx + 1; i < prevTabs.length; i++) {
      if (surviving.has(prevTabs[i])) return prevTabs[i]
    }
    for (let i = idx - 1; i >= 0; i--) {
      if (surviving.has(prevTabs[i])) return prevTabs[i]
    }
  }
  return survivingTabs[0] ?? 'main'
}

/**
 * Reconciles open execution task cards against the latest board/automation state:
 * terminal cards auto-close unless explicitly opened for post-hoc history inspection.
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
  const nextInspected = new Set(
    Array.from(inspectedClosedTabIds).filter((id) => openSet.has(id))
  )
  const nextOpenTaskTabIds: string[] = []
  const closedRowIds: string[] = []

  for (const id of openTaskTabIds) {
    const row = rowsById.get(id)
    if (!row) {
      nextOpenTaskTabIds.push(id)
      continue
    }
    const state = resolveTaskCardLifecycleState(
      row,
      findRowAutomation(row, automationsByEventId),
      triageByRowId?.get(id) ?? null
    )
    if (!isTerminalTaskCardState(state)) {
      nextInspected.delete(id)
      nextOpenTaskTabIds.push(id)
    } else if (inspectedClosedTabIds.has(id)) {
      nextOpenTaskTabIds.push(id)
    } else {
      closedRowIds.push(id)
      nextInspected.delete(id)
    }
  }

  const nextActiveTaskTabId =
    activeTaskTabId !== 'main' && closedRowIds.includes(activeTaskTabId)
      ? pickFallbackActiveTab(openTaskTabIds, nextOpenTaskTabIds, activeTaskTabId)
      : activeTaskTabId

  const inspectedChanged =
    nextInspected.size !== inspectedClosedTabIds.size ||
    Array.from(nextInspected).some((id) => !inspectedClosedTabIds.has(id))

  return {
    nextOpenTaskTabIds,
    nextActiveTaskTabId,
    closedRowIds,
    nextInspectedClosedTabIds: nextInspected,
    changed:
      closedRowIds.length > 0 ||
      nextActiveTaskTabId !== activeTaskTabId ||
      inspectedChanged
  }
}

export function findOpenTaskTabIdsClosedByAutomation(
  openTaskTabs: readonly Pick<GanttRow, 'rowId' | 'plannedBlocks'>[],
  automation: TaskCardAutomationLike,
  inspectedClosedTabIds: ReadonlySet<string>
): string[] {
  if (!isSubtaskClosed(automation)) return []
  return openTaskTabs
    .filter(
      (row) =>
        !inspectedClosedTabIds.has(row.rowId) &&
        row.plannedBlocks.some((block) => block.eventId === automation.eventId)
    )
    .map((row) => row.rowId)
}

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

  const lastTurn = row.turns[row.turns.length - 1]
  const validCandidates = [
    lastTurn?.assistantReplyAt,
    lastTurn?.userSentAt,
    ...row.plannedBlocks.map((b) => b.startAt),
    row.startedAt,
    row.endedAt
  ].filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts) && ts > 0)

  const ganttFocusTimeMs =
    (ganttWindow
      ? validCandidates.find((ts) => ts >= ganttWindow.rangeStart && ts < ganttWindow.rangeEnd)
      : undefined) ??
    validCandidates[0] ??
    null

  return {
    rowId: row.rowId,
    calendarEventId: calendarBlock?.eventId ?? null,
    calendarStartAt: calendarBlock?.startAt ?? null,
    calendarNeedsNavigation: Boolean(
      calendarBlock &&
        calendarRange &&
        !overlapsRange(calendarBlock, calendarRange.startAt, calendarRange.endAt)
    ),
    ganttFocusTimeMs,
    ganttNeedsNavigation: Boolean(
      ganttFocusTimeMs !== null &&
        ganttWindow &&
        (ganttFocusTimeMs < ganttWindow.rangeStart || ganttFocusTimeMs >= ganttWindow.rangeEnd)
    )
  }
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

export function findMatchingTriageItem(
  items: readonly TriageQueueItem[],
  target: { eventId?: string | null; rowId?: string | null }
): TriageQueueItem | null {
  if (target.eventId) {
    const byEvent = items.find(
      (item) => item.eventId === target.eventId || item.automation?.eventId === target.eventId
    )
    if (byEvent) return byEvent
  }
  return target.rowId ? items.find((item) => item.rowId === target.rowId) ?? null : null
}

/**
 * Builds an eventId -> live SessionStatus map from board rows and triage classifications
 * so Calendar cards stay in lockstep with Gantt rows, triage cards, and task cards.
 */
export function resolveLiveRowStatusByEventId(
  rows: readonly Pick<GanttRow, 'rowId' | 'plannedBlocks' | 'status' | 'completion'>[],
  triageByRowId?: ReadonlyMap<string, Pick<TriageQueueItem, 'category'>>
): Map<string, SessionStatus> {
  const map = new Map<string, SessionStatus>()
  for (const row of rows) {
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
      const cat = triageByRowId?.get(row.rowId)?.category
      if (cat === 'ready_review' || cat === 'answered') effectiveStatus = 'answered'
      else if (cat === 'questioning') effectiveStatus = 'questioning'
      else if (cat === 'error') effectiveStatus = 'error'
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
