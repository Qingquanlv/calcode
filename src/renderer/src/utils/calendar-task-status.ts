import { t } from '../../../shared/i18n'
import { UNAVAILABLE_SESSION_LABEL } from '../../../shared/session-status'
import type {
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

function buildStatus(
  kind: UnifiedTaskStatusKind,
  automation?: Partial<UnifiedTaskAutomationLike> | null
): UnifiedTaskStatus {
  const isDropped = kind === 'cancelled' && automation?.runState === 'dropped'
  const detailHint = automation?.queueReason?.trim() || automation?.lastError?.trim() || ''

  switch (kind) {
    case 'answering': {
      const meta = STATUS_META.answering
      return {
        kind,
        sessionStatus: 'answering',
        unavailable: false,
        readyReview: false,
        isDispatch: false,
        label: meta.label,
        description: meta.description,
        title: t('状态：{0} · {1}', meta.label, meta.description),
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: true,
        isQuestioning: false
      }
    }
    case 'questioning': {
      const meta = STATUS_META.questioning
      return {
        kind,
        sessionStatus: 'questioning',
        unavailable: false,
        readyReview: false,
        isDispatch: false,
        label: meta.label,
        description: meta.description,
        title: t('状态：{0} · {1}', meta.label, meta.description),
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: true
      }
    }
    case 'ready_review': {
      const label = t('待验收')
      const description = STATUS_META.answered.description
      return {
        kind,
        sessionStatus: 'answered',
        unavailable: false,
        readyReview: true,
        isDispatch: false,
        label,
        description,
        title: t('状态：{0} · {1}', label, description),
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'answered': {
      const meta = STATUS_META.answered
      return {
        kind,
        sessionStatus: 'answered',
        unavailable: false,
        readyReview: false,
        isDispatch: false,
        label: meta.label,
        description: meta.description,
        title: t('状态：{0} · {1}', meta.label, meta.description),
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'completed': {
      const meta = STATUS_META.completed
      return {
        kind,
        sessionStatus: 'completed',
        unavailable: false,
        readyReview: false,
        isDispatch: false,
        label: meta.label,
        description: meta.description,
        title: t('状态：{0} · {1}', meta.label, meta.description),
        isTerminal: true,
        isCompleted: true,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'cancelled': {
      const meta = STATUS_META.cancelled
      const label = isDropped ? t('已放弃') : meta.label
      return {
        kind,
        sessionStatus: 'cancelled',
        unavailable: false,
        readyReview: false,
        isDispatch: false,
        label,
        description: meta.description,
        title: t('状态：{0} · {1}', label, meta.description),
        isTerminal: true,
        isCompleted: false,
        isCancelled: true,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'error': {
      const meta = STATUS_META.error
      const description = detailHint || meta.description
      return {
        kind,
        sessionStatus: 'error',
        unavailable: false,
        readyReview: false,
        isDispatch: false,
        label: meta.label,
        description,
        title: t('状态：{0} · {1}', meta.label, description),
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'unavailable': {
      const label = t(UNAVAILABLE_SESSION_LABEL)
      const description = t('已绑定的会话暂时无法读取，可重新绑定或刷新')
      return {
        kind,
        sessionStatus: 'unlinked',
        unavailable: true,
        readyReview: false,
        isDispatch: false,
        label,
        description,
        title: t('状态：{0} · {1}', label, description),
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'stopping': {
      const label = t('停止中')
      const description = detailHint || label
      return {
        kind,
        sessionStatus: 'answering',
        unavailable: false,
        readyReview: false,
        isDispatch: true,
        label,
        description,
        title: detailHint ? t('状态：{0} · {1}', label, detailHint) : label,
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: true,
        isQuestioning: false
      }
    }
    case 'pending_start': {
      const label = t('待启动')
      const description = detailHint || label
      return {
        kind,
        sessionStatus: 'unlinked',
        unavailable: false,
        readyReview: false,
        isDispatch: true,
        label,
        description,
        title: detailHint ? t('状态：{0} · {1}', label, detailHint) : label,
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'queued': {
      const label = t('排队中')
      const description = detailHint || t('排队中，等待自动启动')
      return {
        kind,
        sessionStatus: 'unlinked',
        unavailable: false,
        readyReview: false,
        isDispatch: true,
        label,
        description,
        title: detailHint ? t('状态：{0} · {1}', label, detailHint) : description,
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'preparing': {
      const label = t('准备工作目录')
      return {
        kind,
        sessionStatus: 'answering',
        unavailable: false,
        readyReview: false,
        isDispatch: true,
        label,
        description: label,
        title: label,
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: true,
        isQuestioning: false
      }
    }
    case 'launching': {
      const label = t('启动中')
      return {
        kind,
        sessionStatus: 'answering',
        unavailable: false,
        readyReview: false,
        isDispatch: true,
        label,
        description: label,
        title: label,
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: true,
        isQuestioning: false
      }
    }
    case 'interrupted': {
      const label = t('启动中断')
      const description = detailHint || t('上次可能已启动，请先检查已有会话。')
      return {
        kind,
        sessionStatus: 'error',
        unavailable: false,
        readyReview: false,
        isDispatch: true,
        label,
        description,
        title: t('中断待核查 · {0}', description),
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'missed': {
      const label = t('已错过')
      const description = t('已错过自动启动时间，右键编辑可手动启动')
      return {
        kind,
        sessionStatus: 'unlinked',
        unavailable: false,
        readyReview: false,
        isDispatch: true,
        label,
        description,
        title: description,
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'launch_failed': {
      const label = t('启动失败')
      const description = detailHint || STATUS_META.error.description
      return {
        kind,
        sessionStatus: 'error',
        unavailable: false,
        readyReview: false,
        isDispatch: true,
        label,
        description,
        title: detailHint ? t('自动创建失败：{0}', detailHint) : t('状态：{0} · {1}', label, description),
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
    case 'unlinked':
    default: {
      const meta = STATUS_META.unlinked
      return {
        kind: 'unlinked',
        sessionStatus: 'unlinked',
        unavailable: false,
        readyReview: false,
        isDispatch: false,
        label: meta.label,
        description: meta.description,
        title: t('状态：{0} · {1}', meta.label, meta.description),
        isTerminal: false,
        isCompleted: false,
        isCancelled: false,
        isRunning: false,
        isQuestioning: false
      }
    }
  }
}

function resolveDispatchKind(
  automation?: Partial<UnifiedTaskAutomationLike> | null
): UnifiedTaskStatusKind | null {
  if (!automation) return null
  if (automation.runState === 'stopping') return 'stopping'
  if (!automation.autoCreateSession || automation.closedAt) return null
  switch (automation.status) {
    case 'pending':
      return 'pending_start'
    case 'queued':
      return 'queued'
    case 'preparing':
      return 'preparing'
    case 'running':
      return 'launching'
    case 'interrupted':
      return 'interrupted'
    case 'missed':
      return 'missed'
    case 'failed':
      return 'launch_failed'
    default:
      return null
  }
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
  if (automation?.runState === 'stopping') {
    return buildStatus('stopping', automation)
  }
  if (!row.sessionId) {
    const dispatchKind = resolveDispatchKind(automation)
    if (dispatchKind) return buildStatus(dispatchKind, automation)
  }
  if (row.bindingSource === 'unavailable') {
    return buildStatus('unavailable', automation)
  }
  if (row.status === 'answering') {
    return buildStatus('answering', automation)
  }
  if (row.status === 'error') {
    return buildStatus('error', automation)
  }
  if (isReadyReviewCategory(triageCategory) && automation?.runState !== 'waiting_human') {
    return buildStatus('ready_review', automation)
  }
  switch (row.status) {
    case 'questioning':
      return buildStatus('questioning', automation)
    case 'answered':
      return buildStatus('answered', automation)
    case 'unlinked':
    default:
      return buildStatus('unlinked', automation)
  }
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

  if (rows && rows.length === 1) {
    const row = rows[0]
    const rowCategory = triageByRowId?.get(row.rowId)?.category ?? triageCategory
    return resolveSingleRowStatus(row, eventId, automation, completedManualEventIds, rowCategory)
  }

  if (rows && rows.length > 1) {
    const resolved = rows.map((row) =>
      resolveSingleRowStatus(
        row,
        eventId,
        automation,
        completedManualEventIds,
        triageByRowId?.get(row.rowId)?.category ?? triageCategory
      )
    )
    if (resolved.every((status) => status.isTerminal)) {
      return resolved.some((status) => status.isCompleted)
        ? buildStatus('completed', automation)
        : buildStatus('cancelled', automation)
    }
    let best = resolved[0]
    for (let i = 1; i < resolved.length; i++) {
      if (MULTI_ROW_PRIORITY[resolved[i].kind] > MULTI_ROW_PRIORITY[best.kind]) {
        best = resolved[i]
      }
    }
    return best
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
  if (automation?.runState === 'stopping') {
    return buildStatus('stopping', automation)
  }

  if (liveRowStatus && liveRowStatus !== 'unlinked') {
    switch (liveRowStatus) {
      case 'answering':
        return buildStatus('answering', automation)
      case 'questioning':
        return buildStatus('questioning', automation)
      case 'error':
        return buildStatus('error', automation)
      case 'answered':
        return buildStatus(isReadyReviewCategory(triageCategory) ? 'ready_review' : 'answered', automation)
    }
  }

  if (triageCategory === 'error') return buildStatus('error', automation)
  if (triageCategory === 'interrupted') return buildStatus('interrupted', automation)
  if (triageCategory === 'questioning' || triageCategory === 'waiting_human') {
    return buildStatus('questioning', automation)
  }
  if (isReadyReviewCategory(triageCategory)) return buildStatus('ready_review', automation)
  if (triageCategory === 'missed') return buildStatus('missed', automation)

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
  if (automation?.runState === 'waiting_human') {
    return buildStatus('questioning', automation)
  }
  if (
    automation?.runState === 'failed' ||
    automation?.runState === 'blocked' ||
    automation?.status === 'failed'
  ) {
    return buildStatus('error', automation)
  }
  if (automation?.status === 'interrupted') {
    return buildStatus('interrupted', automation)
  }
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
