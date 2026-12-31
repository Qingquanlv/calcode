import { t } from '../../../shared/i18n'
import { UNAVAILABLE_SESSION_LABEL } from '../../../shared/session-status'
import type {
  CalendarAutomationStatus,
  CalendarEventAutomation,
  GanttRow,
  SessionStatus,
  TriageQueueItem
} from '../../../shared/types'
import { STATUS_META } from './ui-tokens'

export type UnifiedTaskStatusKind =
  | 'answering'
  | 'questioning'
  | 'ready_review'
  | 'answered'
  | 'completed'
  | 'cancelled'
  | 'error'
  | 'unlinked'
  | 'unavailable'
  | 'stopping'
  | 'pending_start'
  | 'queued'
  | 'preparing'
  | 'launching'
  | 'interrupted'
  | 'missed'
  | 'launch_failed'

export type UnifiedTaskAutomationLike = Pick<
  CalendarEventAutomation,
  'status' | 'runState' | 'autoCreateSession' | 'closedAt' | 'createdSessionId' | 'lastError'
> & {
  queueReason?: string | null
}

export type UnifiedTaskRowLike = Pick<
  GanttRow,
  'rowId' | 'status' | 'completion' | 'bindingSource' | 'sessionId' | 'tool'
>

export interface ResolveUnifiedTaskStatusInput {
  eventId?: string | null
  rows?: readonly UnifiedTaskRowLike[] | null
  automation?: Partial<UnifiedTaskAutomationLike> | null
  completedManualEventIds?: ReadonlySet<string>
  liveRowStatus?: SessionStatus | null
  triageCategory?: TriageQueueItem['category'] | null
  /** Optional per-row triage categories (used when aggregating multi-session tasks). */
  triageByRowId?: ReadonlyMap<string, Pick<TriageQueueItem, 'category'>> | null
}

export interface UnifiedTaskStatus {
  kind: UnifiedTaskStatusKind
  sessionStatus: SessionStatus
  unavailable: boolean
  readyReview: boolean
  isDispatch: boolean
  label: string
  description: string
  title: string
  isTerminal: boolean
  isCompleted: boolean
  isCancelled: boolean
  isRunning: boolean
  isQuestioning: boolean
}

const MULTI_ROW_PRIORITY: Record<UnifiedTaskStatusKind, number> = {
  error: 16,
  launch_failed: 15,
  questioning: 14,
  interrupted: 13,
  answering: 12,
  stopping: 11,
  launching: 10,
  preparing: 9,
  ready_review: 8,
  answered: 7,
  queued: 6,
  missed: 5,
  pending_start: 4,
  unlinked: 3,
  unavailable: 2,
  completed: 1,
  cancelled: 0
}

const DISPATCH_KINDS = new Set<UnifiedTaskStatusKind>([
  'stopping',
  'pending_start',
  'queued',
  'preparing',
  'launching',
  'interrupted',
  'missed',
  'launch_failed'
])

const RUNNING_KINDS = new Set<UnifiedTaskStatusKind>([
  'answering',
  'stopping',
  'preparing',
  'launching'
])

const AUTOMATION_DISPATCH_KIND: Partial<Record<CalendarAutomationStatus, UnifiedTaskStatusKind>> = {
  pending: 'pending_start',
  queued: 'queued',
  preparing: 'preparing',
  running: 'launching',
  interrupted: 'interrupted',
  missed: 'missed',
  failed: 'launch_failed'
}

function describeStatus(
  kind: UnifiedTaskStatusKind,
  automation?: Partial<UnifiedTaskAutomationLike> | null
): { sessionStatus: SessionStatus; label: string; description: string; title: string } {
  const detailHint = automation?.queueReason?.trim() || automation?.lastError?.trim() || ''
  const withPrefix = (label: string, description: string) => t('状态：{0} · {1}', label, description)

  switch (kind) {
    case 'ready_review': {
      const label = t('待验收')
      const description = STATUS_META.answered.description
      return { sessionStatus: 'answered', label, description, title: withPrefix(label, description) }
    }
    case 'unavailable': {
      const label = t(UNAVAILABLE_SESSION_LABEL)
      const description = t('已绑定的会话暂时无法读取，可重新绑定或刷新')
      return { sessionStatus: 'unlinked', label, description, title: withPrefix(label, description) }
    }
    case 'stopping': {
      const label = t('停止中')
      return {
        sessionStatus: 'answering',
        label,
        description: detailHint || label,
        title: detailHint ? withPrefix(label, detailHint) : label
      }
    }
    case 'pending_start': {
      const label = t('待启动')
      return {
        sessionStatus: 'unlinked',
        label,
        description: detailHint || label,
        title: detailHint ? withPrefix(label, detailHint) : label
      }
    }
    case 'queued': {
      const label = t('排队中')
      const description = detailHint || t('排队中，等待自动启动')
      return {
        sessionStatus: 'unlinked',
        label,
        description,
        title: detailHint ? withPrefix(label, detailHint) : description
      }
    }
    case 'preparing':
    case 'launching': {
      const label = kind === 'preparing' ? t('准备工作目录') : t('启动中')
      return { sessionStatus: 'answering', label, description: label, title: label }
    }
    case 'interrupted': {
      const label = t('启动中断')
      const description = detailHint || t('上次可能已启动，请先检查已有会话。')
      return {
        sessionStatus: 'error',
        label,
        description,
        title: t('中断待核查 · {0}', description)
      }
    }
    case 'missed': {
      const label = t('已错过')
      const description = t('已错过自动启动时间，右键编辑可手动启动')
      return { sessionStatus: 'unlinked', label, description, title: description }
    }
    case 'launch_failed': {
      const label = t('启动失败')
      const description = detailHint || STATUS_META.error.description
      return {
        sessionStatus: 'error',
        label,
        description,
        title: detailHint ? t('自动创建失败：{0}', detailHint) : withPrefix(label, description)
      }
    }
    default: {
      const sessionStatus: SessionStatus = kind
      const meta = STATUS_META[sessionStatus]
      const label =
        kind === 'cancelled' && automation?.runState === 'dropped' ? t('已放弃') : meta.label
      const description = kind === 'error' ? detailHint || meta.description : meta.description
      return { sessionStatus, label, description, title: withPrefix(label, description) }
    }
  }
}

function buildStatus(
  kind: UnifiedTaskStatusKind,
  automation?: Partial<UnifiedTaskAutomationLike> | null
): UnifiedTaskStatus {
  const { sessionStatus, label, description, title } = describeStatus(kind, automation)
  const isCompleted = kind === 'completed'
  const isCancelled = kind === 'cancelled'
  return {
    kind,
    sessionStatus,
    unavailable: kind === 'unavailable',
    readyReview: kind === 'ready_review',
    isDispatch: DISPATCH_KINDS.has(kind),
    label,
    description,
    title,
    isTerminal: isCompleted || isCancelled,
    isCompleted,
    isCancelled,
    isRunning: RUNNING_KINDS.has(kind),
    isQuestioning: kind === 'questioning'
  }
}

function resolveDispatchKind(
  automation?: Partial<UnifiedTaskAutomationLike> | null
): UnifiedTaskStatusKind | null {
  if (!automation) return null
  if (automation.runState === 'stopping') return 'stopping'
  if (!automation.autoCreateSession || automation.closedAt || !automation.status) return null
  return AUTOMATION_DISPATCH_KIND[automation.status] ?? null
}

function isReadyReviewCategory(category?: TriageQueueItem['category'] | null): boolean {
  return category === 'ready_review' || category === 'answered'
}

function resolveSingleRowStatus(
  row: UnifiedTaskRowLike,
  eventId: string | null | undefined,
  automation: Partial<UnifiedTaskAutomationLike> | null | undefined,
  completedManualEventIds: ReadonlySet<string> | undefined,
  triageCategory: TriageQueueItem['category'] | null | undefined
): UnifiedTaskStatus {
  if (
    row.status === 'cancelled' ||
    automation?.runState === 'cancelled' ||
    automation?.runState === 'dropped'
  ) {
    return buildStatus('cancelled', automation)
  }
  if (
    row.status === 'completed' ||
    Boolean(row.completion) ||
    automation?.runState === 'completed' ||
    (!row.sessionId && Boolean(eventId && completedManualEventIds?.has(eventId)))
  ) {
    return buildStatus('completed', automation)
  }
  if (automation?.runState === 'stopping') return buildStatus('stopping', automation)
  if (!row.sessionId) {
    const dispatchKind = resolveDispatchKind(automation)
    if (dispatchKind) return buildStatus(dispatchKind, automation)
  }
  if (row.bindingSource === 'unavailable') return buildStatus('unavailable', automation)
  if (row.status === 'answering') return buildStatus('answering', automation)
  if (row.status === 'error') return buildStatus('error', automation)
  if (isReadyReviewCategory(triageCategory) && automation?.runState !== 'waiting_human') {
    return buildStatus('ready_review', automation)
  }
  if (row.status === 'questioning' || row.status === 'answered') {
    return buildStatus(row.status, automation)
  }
  return buildStatus('unlinked', automation)
}

/**
 * Single canonical task status state machine shared by Gantt (`ProjectGroupTable`)
 * and Calendar (`CalendarTimeGrid`, `CalendarView`, `CalendarContextMenu`).
 *
 * Precedence guarantees live session state (`rows` / `liveRowStatus`) always wins over
 * stale `automation.runState` / `automation.status` once a session exists, while
 * pre-session dispatch states and off-window calendar fallbacks stay 1:1 aligned.
 */
export function resolveUnifiedTaskStatus(
  input: ResolveUnifiedTaskStatusInput
): UnifiedTaskStatus {
  const {
    eventId,
    rows,
    automation,
    completedManualEventIds,
    liveRowStatus,
    triageCategory,
    triageByRowId
  } = input

  if (rows && rows.length > 0) {
    const resolved = rows.map((row) =>
      resolveSingleRowStatus(
        row,
        eventId,
        automation,
        completedManualEventIds,
        triageByRowId?.get(row.rowId)?.category ?? triageCategory
      )
    )
    if (resolved.length === 1) return resolved[0]
    if (resolved.every((status) => status.isTerminal)) {
      return buildStatus(
        resolved.some((status) => status.isCompleted) ? 'completed' : 'cancelled',
        automation
      )
    }
    return resolved.reduce((best, cur) =>
      MULTI_ROW_PRIORITY[cur.kind] > MULTI_ROW_PRIORITY[best.kind] ? cur : best
    )
  }

  // Fallback when no full GanttRow is loaded for this event (e.g. off-window Calendar view
  // or unit tests passing `liveRowStatus` / `automation` directly).
  if (
    liveRowStatus === 'cancelled' ||
    automation?.runState === 'cancelled' ||
    automation?.runState === 'dropped'
  ) {
    return buildStatus('cancelled', automation)
  }
  if (
    liveRowStatus === 'completed' ||
    automation?.runState === 'completed' ||
    Boolean(eventId && completedManualEventIds?.has(eventId))
  ) {
    return buildStatus('completed', automation)
  }
  if (automation?.runState === 'stopping') return buildStatus('stopping', automation)

  if (liveRowStatus && liveRowStatus !== 'unlinked') {
    if (liveRowStatus === 'answered' && isReadyReviewCategory(triageCategory)) {
      return buildStatus('ready_review', automation)
    }
    return buildStatus(liveRowStatus, automation)
  }

  if (triageCategory === 'error' || triageCategory === 'interrupted' || triageCategory === 'missed') {
    return buildStatus(triageCategory, automation)
  }
  if (triageCategory === 'questioning' || triageCategory === 'waiting_human') {
    return buildStatus('questioning', automation)
  }
  if (isReadyReviewCategory(triageCategory)) return buildStatus('ready_review', automation)

  if (!automation?.createdSessionId) {
    const dispatchKind = resolveDispatchKind(automation)
    if (dispatchKind) return buildStatus(dispatchKind, automation)
  }

  if (
    automation?.runState === 'running' ||
    automation?.status === 'preparing' ||
    automation?.status === 'running'
  ) {
    return buildStatus('answering', automation)
  }
  if (automation?.runState === 'waiting_human') return buildStatus('questioning', automation)
  if (
    automation?.runState === 'failed' ||
    automation?.runState === 'blocked' ||
    automation?.status === 'failed'
  ) {
    return buildStatus('error', automation)
  }
  if (automation?.status === 'interrupted') return buildStatus('interrupted', automation)
  if (automation?.runState === 'ready' || automation?.runState === 'in_review') {
    return buildStatus('ready_review', automation)
  }
  if (automation?.createdSessionId || automation?.status === 'created') {
    return buildStatus('answered', automation)
  }

  return buildStatus('unlinked', automation)
}

/**
 * Convenience wrapper used by Calendar components to resolve the unified task status.
 */
export function resolveCalendarTaskStatus(
  eventId: string,
  automation: Partial<UnifiedTaskAutomationLike> | null | undefined,
  completedManualEventIds?: ReadonlySet<string>,
  liveRowStatus?: SessionStatus | null,
  matchedRows?: readonly UnifiedTaskRowLike[] | null,
  triageCategory?: TriageQueueItem['category'] | null,
  triageByRowId?: ReadonlyMap<string, Pick<TriageQueueItem, 'category'>> | null
): UnifiedTaskStatus {
  return resolveUnifiedTaskStatus({
    eventId,
    rows: matchedRows,
    automation,
    completedManualEventIds,
    liveRowStatus,
    triageCategory,
    triageByRowId
  })
}

export function calendarTaskStatusLabel(resolved: UnifiedTaskStatus): string {
  return resolved.label
}
