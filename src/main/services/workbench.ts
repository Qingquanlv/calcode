import type { TaskChatState } from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import type { WorkSnapshot } from '../../shared/workbench'

// Only committed replies survive a host restart.
export function settledChatState(cache: AppCacheDb, key: string): TaskChatState {
  const state = cache.getSetting(`chat:reply:${key}`)
  return state === 'question' || state === 'answered' || state === 'stopped' || state === 'error'
    ? state
    : 'idle'
}

export function validScope(cache: AppCacheDb, scope: string) {
  return (
    typeof scope === 'string' &&
    !!(scope.startsWith('tag:')
      ? cache.getTag(scope.slice(4))
      : scope.startsWith('project:') && cache.getProjectById(scope.slice(8)))
  )
}

export function workSnapshot(cache: AppCacheDb): WorkSnapshot {
  const tags = cache.listTags()
  const projects = cache.listProjects().map(({ id, name }) => ({ id, name }))
  const events: WorkSnapshot['events'] = []
  const tasks: WorkSnapshot['tasks'] = []
  const byId = new Map(cache.listCalendarAutomations().map((a) => [a.eventId, a]))
  for (const { eventId, title, startAt, endAt, reviewScope, allDay } of cache.getEffectiveCalendarEvents()) {
    const task = byId.get(eventId)
    if (!task) {
      if (!allDay) events.push({ eventId, title, startAt, endAt, reviewScope })
      continue
    }
    const {
      projectId,
      tagId,
      tagName,
      runState,
      status,
      dependsOnEventIds,
      priority,
      autoCreateSession,
      closedAt
    } = task
    tasks.push({
      eventId,
      title,
      ...(task.executionSkill ? { executionSkill: task.executionSkill } : {}),
      ...(status === 'queued' && task.lastError && !closedAt ? { queueReason: task.lastError } : {}),
      endAt,
      projectId,
      tagId,
      tagName,
      runState,
      status,
      dependsOnEventIds,
      priority,
      autoCreateSession,
      closedAt
    })
  }
  const completedManualEventIds = [...cache.listCompletedManualEventIds()]
  return { tags, projects, events, tasks, completedManualEventIds }
}
