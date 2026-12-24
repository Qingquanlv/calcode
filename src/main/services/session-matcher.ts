import { sessionKey, TOOL_ORDER } from '../../shared/agents'
import type { CalendarTask, SessionIndexItem, ToolType } from '../../shared/types'
import type { TaskSessionLinks } from '../db/app-cache'

export interface MatchedSession {
  session: SessionIndexItem
  source: 'manual' | 'auto'
}

export interface TaskSessionMatchResult {
  task: CalendarTask
  matches: MatchedSession[]
}

/**
 * Normalizes a title by trimming, collapsing internal whitespace, and lowercasing.
 */
function normalizeMatchTitle(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

/**
 * Matches calendar tasks to discovered AI sessions.
 *
 * Priority:
 * 1. Manual 1:N bindings persisted in `AppCacheDb` (always included in insertion order).
 * 2. Suggest an unclaimed session by title only when the task has no binding
 *    for that tool. Suggestions never authorize native archive or restore.
 */
export function matchTasksToSessions(
  tasks: CalendarTask[],
  sessions: SessionIndexItem[],
  links: ReadonlyMap<string, TaskSessionLinks>,
  manualOnly?: ReadonlyMap<string, SessionIndexItem>
): TaskSessionMatchResult[] {
  const sessionByKey = new Map<string, SessionIndexItem>()
  const bound = new Set<string>()
  for (const { bindings } of links.values()) {
    for (const link of bindings) bound.add(sessionKey(link.tool, link.sessionId))
  }
  for (const session of sessions) sessionByKey.set(sessionKey(session.tool, session.sessionId), session)
  // Only an exact title unique on both sides can be suggested. A newer
  // timestamp does not distinguish two different sessions for the same tool.
  const uniqueTasks = new Map<string, CalendarTask | null>()
  for (const task of tasks) {
    if (task.plannedBlocks.length !== 1) continue
    const title = normalizeMatchTitle(task.taskTitle)
    if (title) uniqueTasks.set(title, uniqueTasks.has(title) ? null : task)
  }
  const suggestions = new Map<CalendarTask, Map<ToolType, SessionIndexItem | null>>()
  for (const [key, session] of sessionByKey) {
    if (bound.has(key)) continue
    const task = uniqueTasks.get(normalizeMatchTitle(session.title))
    if (!task) continue
    const byTool = suggestions.get(task) ?? new Map<ToolType, SessionIndexItem | null>()
    byTool.set(session.tool, byTool.has(session.tool) ? null : session)
    suggestions.set(task, byTool)
  }

  return tasks.map((task) => {
    const matches: MatchedSession[] = []
    const boundTools = new Set<ToolType>()

    const taskLinks = links.get(task.taskKey)
    for (const binding of taskLinks?.bindings ?? []) {
      const key = sessionKey(binding.tool, binding.sessionId)
      boundTools.add(binding.tool)
      const session = sessionByKey.get(key) ?? manualOnly?.get(key)
      if (session) {
        matches.push({ session, source: 'manual' })
      }
    }

    const byTool = suggestions.get(task)
    if (byTool) {
      for (const tool of TOOL_ORDER) {
        const session = byTool.get(tool)
        if (!session || boundTools.has(tool)) continue
        if (taskLinks?.exclusions.some(e => e.tool === tool && e.sessionId === session.sessionId)) continue
        matches.push({ session, source: 'auto' })
      }
    }
    return { task, matches }
  })
}
