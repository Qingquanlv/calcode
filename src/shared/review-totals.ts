import { sessionKey } from './agents'
import type { ToolType } from './types'

interface ReviewEntry {
  taskKey: string
  tool: ToolType | null
  sessionId: string | null
  activeMs: number
}

// Multiple sessions can share one calendar task, and one session can be linked to several tasks.
export function reviewTotals(items: ReviewEntry[]) {
  const tasks = new Set<string>()
  const sessions = new Set<string>()
  let activeMs = 0
  for (const item of items) {
    tasks.add(item.taskKey)
    if (!item.tool || !item.sessionId) continue
    const key = sessionKey(item.tool, item.sessionId)
    if (sessions.has(key)) continue
    sessions.add(key)
    activeMs += item.activeMs
  }
  return { taskCount: tasks.size, sessionCount: sessions.size, activeMs }
}
