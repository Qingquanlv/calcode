import type {
  CalendarAutomationUndoBlockedReason,
  CalendarEventAutomation,
  CalendarEventAutomationInput,
  CalendarEventItem,
  CalendarMeta,
  CalendarTask,
  SubtaskRunState
} from './types'

export function isScheduleTime(ms: number): boolean {
  return Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime())
}

// Explicit backlog tasks survive without a block. Ordinary calendar orphans stay hidden.
export const BACKLOG_PREFIX = 'backlog:'

export function canReturnToBacklog(taskKey: string, eventId: string, automation?: CalendarEventAutomation | null) {
  return taskKey.startsWith(BACKLOG_PREFIX) && eventId.startsWith('local-') && !!automation &&
    !automation.agentTool && !automation.autoCreateSession && !automation.createdSessionId &&
    !automation.tagId && !automation.closedAt && !automation.description && !automation.dependsOnEventIds?.length &&
    automation.priority === 'P1'
}

// EventKit truncates longer queries. Split explicit pulls and avoid queuing multiple automatic reads.
export const MAX_EVENTKIT_SPAN_MS = 4 * 365 * 86_400_000

/** Half-open bounds keep a point event on exactly one page. */
export function overlapsRange(
  ev: Pick<CalendarEventItem, 'startAt' | 'endAt'>,
  rangeStartAt: number,
  rangeEndAt: number
): boolean {
  if (ev.startAt === ev.endAt) {
    return ev.startAt >= rangeStartAt && ev.startAt < rangeEndAt
  }
  return ev.endAt > rangeStartAt && ev.startAt < rangeEndAt
}

export const CALENDAR_RECOVERY = {
  workspace: '工作目录准备中断，等待恢复',
  launch: '上次启动中断，智能体可能仍在运行。请先核查原客户端和工作目录，确认未执行再重试。'
} as const

/** EventKit resolves explicit destinations against all calendars, including read-only ones. */
export function writableCalendarTargets(calendars: readonly CalendarMeta[]) {
  const counts = new Map<string, number>()
  for (const { name } of calendars) counts.set(name, (counts.get(name) ?? 0) + 1)
  return calendars.filter(c => c.name && c.allowsModifications && counts.get(c.name) === 1)
}

export function singlePlannedBlock({ plannedBlocks }: Pick<CalendarTask, 'plannedBlocks'>) {
  return plannedBlocks.length === 1 ? plannedBlocks[0] : undefined
}

export function calendarAutomationForSave(
  input: CalendarEventAutomationInput,
  previous?: Pick<CalendarEventAutomation, 'priority'> | null
): CalendarEventAutomationInput | null {
  if (
    input.projectId ||
    input.workerId ||
    input.tagId ||
    input.agentTool ||
    input.priority !== undefined ||
    input.autoCreateSession ||
    input.allowEarlyStart ||
    (input.dependsOnEventIds?.length ?? 0) > 0 ||
    input.createWorktree ||
    Boolean(input.executionSkill?.trim())
  ) return input

  // Null deletes the whole record. Keep a non-default task priority even when other fields are cleared.
  if (previous?.priority && previous.priority !== 'P1') {
    return { ...input, priority: previous.priority }
  }
  return null
}

/** A launch receipt belongs to the tool that started the session. */
export function hasLaunchedAgent(automation?: CalendarEventAutomation | null): boolean {
  return Boolean(automation?.createdSessionId || automation?.status === 'running')
}

/** Single source of truth for whether a scheduled/automated subtask has reached a terminal closed state. */
export function isSubtaskClosed(
  automation?: Pick<CalendarEventAutomation, 'closedAt' | 'runState'> | null
): boolean {
  if (!automation) return false
  return Boolean(
    automation.closedAt != null ||
      automation.runState === 'completed' ||
      automation.runState === 'cancelled' ||
      automation.runState === 'dropped'
  )
}

/** Computes the appropriate non-terminal runState when reopening a completed task/subtask. */
export function resolveReopenedRunState(
  automation: Pick<CalendarEventAutomation, 'createdSessionId' | 'prNumber' | 'status'>
): SubtaskRunState | null {
  if (automation.createdSessionId) {
    return automation.prNumber ? 'in_review' : 'ready'
  }
  if (automation.status === 'queued') return 'queued'
  return null
}

export function sanitizeWorktreeSlug(raw: string, fallback: string, maxLen = 32): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, maxLen)
    .replace(/[-._]+$/g, '')
  return cleaned || fallback
}

/**
 * Deterministically computes the branch & folder names for a tag-shared worktree:
 * `tag-<nameSlug>-<tagIdShort>` (or `tag-<tagIdShort>` when tag name has no ASCII slug).
 */
export function buildTagSharedWorktreeNames(input: {
  tagId: string
  tagName?: string | null
  projectName?: string | null
}): { branchLeaf: string; branchName: string; projectSlug: string } {
  const cleanId = input.tagId.trim()
  const idSuffix =
    cleanId
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '')
      .slice(-6) || 'shared'
  const rawName = (input.tagName ?? '').trim()
  const nameSlug = rawName
    ? rawName
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[-._]+|[-._]+$/g, '')
        .replace(/-{2,}/g, '-')
        .slice(0, 24)
        .replace(/[-._]+$/g, '')
    : ''
  const branchLeaf = nameSlug ? `tag-${nameSlug}-${idSuffix}` : `tag-${idSuffix}`
  const branchName = `calcode/${branchLeaf}`
  const projectSlug = sanitizeWorktreeSlug(input.projectName || 'project', 'project', 40)
  return { branchLeaf, branchName, projectSlug }
}

export function canReuseCalendarWorktree(
  previous: CalendarEventAutomation, next: CalendarEventAutomationInput
): boolean {
  const prevMode = previous.worktreeMode ?? 'isolated'
  const nextMode = next.worktreeMode ?? 'isolated'
  return next.createWorktree &&
    prevMode === nextMode &&
    (prevMode !== 'tag_shared' || (previous.tagId ?? null) === (next.tagId ?? null)) &&
    (previous.workerId ?? null) === (next.workerId ?? null) &&
    previous.projectPath === (next.projectPath ?? null) &&
    previous.baseBranch === (next.baseBranch ?? null)
}

/**
 * Returns irreversible execution or external side-effect reasons preventing a clean
 * undo/rollback of a calendar event's automation configuration.
 */
export function getAutomationUndoBlockedReasons(
  automation?: CalendarEventAutomation | null
): CalendarAutomationUndoBlockedReason[] {
  if (!automation) return []
  const reasons: CalendarAutomationUndoBlockedReason[] = []
  if (automation.status === 'created' || Boolean(automation.createdSessionId)) {
    reasons.push('session_created')
  }
  if (automation.status === 'running') {
    reasons.push('launch_running')
  }
  if (automation.status === 'preparing') {
    reasons.push('worktree_preparing')
  }
  if (automation.status === 'interrupted') {
    reasons.push('launch_interrupted')
  }
  if (automation.worktreePath || automation.worktreeBranch) {
    reasons.push('worktree_created')
  }
  if (automation.prUrl || automation.prNumber != null) {
    reasons.push('pr_linked')
  }
  if (isSubtaskClosed(automation)) {
    reasons.push('subtask_closed')
  }
  return reasons
}

export interface RawCalendarEvent {
  eventId: string
  baseEventId?: string
  title: string
  projectName?: string | null
  calendarName: string
  calendarType: string
  calendarColor?: string
  startAt: number
  endAt: number
  allDay?: boolean
  notes?: string
  isRecurring?: boolean
  occurrenceAt?: number
  isReadOnly?: boolean
}

export function mapRawEventToCalendarItem(event: RawCalendarEvent): CalendarEventItem {
  const baseEventId = event.baseEventId ?? event.eventId.split('::')[0] ?? event.eventId
  return {
    eventId: event.eventId,
    baseEventId,
    title: event.title,
    projectName: event.projectName?.trim() || null,
    calendarName: event.calendarName,
    calendarType: event.calendarType,
    calendarColor: event.calendarColor,
    startAt: event.startAt,
    endAt: event.endAt,
    allDay: Boolean(event.allDay),
    notes: event.notes ?? '',
    isRecurring: Boolean(event.isRecurring),
    occurrenceAt: event.occurrenceAt,
    isReadOnly: Boolean(event.isReadOnly)
  }
}
