import { TOOL_LABELS } from './agents'
import { getLocale, t } from './i18n'
import type { DashboardSubtaskRow, DashboardSubtaskSession, SubtaskCompletionTarget, ToolType } from './types'

export function isSubtaskSessionAcceptable(
  session: Pick<DashboardSubtaskSession, 'status' | 'bindingSource'>
): boolean {
  if (session.bindingSource === 'unavailable') return false
  return (
    session.status !== 'completed' &&
    session.status !== 'cancelled' &&
    session.status !== 'answering'
  )
}

export function isSubtaskSessionUnfinished(
  session: Pick<DashboardSubtaskSession, 'status'>
): boolean {
  return session.status !== 'completed' && session.status !== 'cancelled'
}

type SubtaskSessionSource = Pick<
  DashboardSubtaskRow,
  'rowId' | 'tool' | 'sessionId' | 'status' | 'sessions'
> &
  Partial<Pick<DashboardSubtaskRow, 'taskKey' | 'startedAt' | 'endedAt'>>

export function getDashboardSubtaskSessions(
  subtask: SubtaskSessionSource
): DashboardSubtaskSession[] {
  if (subtask.sessions && subtask.sessions.length > 0) {
    return subtask.sessions
  }
  return [
    {
      rowId:
        subtask.rowId ??
        subtask.taskKey ??
        `${subtask.tool ?? 'unlinked'}::${subtask.sessionId ?? ''}`,
      tool: subtask.tool,
      sessionId: subtask.sessionId,
      status: subtask.status,
      startedAt: subtask.startedAt ?? null,
      endedAt: subtask.endedAt ?? null,
      sessionTitle: null
    }
  ]
}

export function getAcceptableSubtaskSessions(
  subtask: SubtaskSessionSource,
  toolFilter: ToolType | 'all' = 'all'
): DashboardSubtaskSession[] {
  return getDashboardSubtaskSessions(subtask).filter(
    session => (toolFilter === 'all' || session.tool === toolFilter) && isSubtaskSessionAcceptable(session)
  )
}

export function canAcceptDashboardSubtaskRow(
  subtask: SubtaskSessionSource,
  toolFilter: ToolType | 'all' = 'all'
): boolean {
  if (
    subtask.status === 'completed' ||
    subtask.status === 'cancelled' ||
    subtask.status === 'answering'
  ) {
    return false
  }
  return getAcceptableSubtaskSessions(subtask, toolFilter).length > 0
}

export function formatSubtaskSessionLabel(
  session: Pick<SubtaskCompletionTarget, 'tool' | 'sessionId'>,
  contextSessions?: ReadonlyArray<Pick<SubtaskCompletionTarget, 'tool' | 'sessionId'>>
): string {
  if (!session.tool) return t('未绑定')
  const base = TOOL_LABELS[session.tool]
  if (!session.sessionId || !contextSessions) return base
  const sameToolCount = contextSessions.filter((s) => s.tool === session.tool).length
  if (sameToolCount <= 1) return base
  const suffix = session.sessionId.slice(-6)
  return `${base} (…${suffix})`
}

export function formatSubtaskSessionList(
  sessions: ReadonlyArray<Pick<SubtaskCompletionTarget, 'tool' | 'sessionId'>>,
  contextSessions?: ReadonlyArray<Pick<SubtaskCompletionTarget, 'tool' | 'sessionId'>>
): string {
  const ctx = contextSessions ?? sessions
  const sep = getLocale() === 'en' ? ', ' : '、'
  return sessions.map((s) => formatSubtaskSessionLabel(s, ctx)).join(sep)
}
