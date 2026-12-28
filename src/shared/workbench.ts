import { t } from './i18n'
import type {
  AgentEffortLevel,
  CalendarEventAutomation,
  CalendarEventItem,
  GanttRow,
  TagRecord,
  TaskChatState,
  TriageQueueItem
} from './types'

export interface WorkProfile {
  context?: string
  criteria?: string
  model?: { provider: string; name: string; effort?: AgentEffortLevel } | null
}
export type WorkScope = `tag:${string}` | `project:${string}`
export type WorkEvent = Pick<CalendarEventItem, 'eventId' | 'title' | 'startAt' | 'endAt' | 'reviewScope'>
export type WorkTask = Pick<
  CalendarEventAutomation,
  | 'eventId'
  | 'tagId'
  | 'tagName'
  | 'projectId'
  | 'priority'
  | 'dependsOnEventIds'
  | 'runState'
  | 'status'
  | 'autoCreateSession'
  | 'closedAt'
> & { title: string; endAt: number }
export interface WorkSnapshot {
  events: WorkEvent[]
  tasks: WorkTask[]
  tags: TagRecord[]
  projects?: Array<{ id: string; name: string }>
  profiles: Partial<Record<WorkScope, WorkProfile>>
}
export interface ReviewEntry {
  key: string
  title: string
  tagId?: string | null
  tagName?: string | null
  projectId?: string | null
  item?: TriageQueueItem
  chat?: { thread: 'main' | `tag:${string}`; reason: 'question' | 'plan' | 'error' }
  at?: number
  windowId?: string
  minutes: number
  readyAt: number
  impact: number
}
export function needsAttention(entry: ReviewEntry) {
  return Boolean(entry.chat || entry.item)
}

export function reviewReason(entry: ReviewEntry) {
  if (entry.chat) {
    if (entry.chat.reason === 'plan') return t('待确认')
    return entry.chat.reason === 'question' ? t('待答复') : t('已报错')
  }
  if (!entry.item) return t('预计')
  switch (entry.item.category) {
    case 'answered': case 'ready_review': return t('待验收')
    case 'questioning': return t('待答复')
    case 'error': return t('已报错')
    default: return t('待人工介入')
  }
}
export interface ReviewWindow extends WorkEvent {
  entries: (ReviewEntry & { at: number })[]
  used: number
  capacity: number
  available: number
}
export function inScope(scope: string | null | undefined, task: Pick<ReviewEntry, 'tagId' | 'projectId'>) {
  return (
    scope === 'all' ||
    !!(task.tagId && scope === `tag:${task.tagId}`) ||
    !!(task.projectId && scope === `project:${task.projectId}`)
  )
}

const minute = 60_000
export function buildReviewAgenda(
  { events, tasks, tags }: WorkSnapshot,
  items: TriageQueueItem[],
  now: number,
  chatStates: Readonly<Record<string, TaskChatState>> = {}
) {
  const windows: ReviewWindow[] = events
    .filter((e) => e.reviewScope && e.endAt > now && e.endAt > e.startAt)
    .sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt || a.eventId.localeCompare(b.eventId))
    .map((e) => ({
      ...e,
      entries: [],
      used: 0,
      available: 0,
      capacity: Math.floor((e.endAt - e.startAt) / minute)
    }))
  const taskMap = new Map(tasks.map((task) => [task.eventId, task]))
  const tagProjects = new Map(tags.map((t) => [t.id, t.projectId]))
  const impact = new Map<string, number>()
  const closed = (task?: WorkTask) =>
    task?.closedAt || ['cancelled', 'completed', 'dropped'].includes(task?.runState ?? '')
  for (const task of tasks) {
    if (!closed(task))
      for (const id of task.dependsOnEventIds ?? []) impact.set(id, (impact.get(id) ?? 0) + 1)
  }
  const latest = new Map<string, TriageQueueItem>()
  for (const item of items) {
    const key = item.eventId || item.automation?.eventId || item.taskKey || item.rowId
    if (!latest.has(key) || latest.get(key)!.lastMessageTs < item.lastMessageTs) latest.set(key, item)
  }
  const queue: ReviewEntry[] = []
  function addChat(thread: 'main' | `tag:${string}`, tag?: TagRecord) {
    const reason = chatStates[thread]
    if (reason !== 'question' && reason !== 'plan' && reason !== 'error') return
    queue.push({
      key: `chat:${thread}`,
      chat: { thread, reason },
      title: tag ? t('{0} · 主会话', tag.name) : t('全局主会话'),
      tagId: tag?.id,
      tagName: tag?.name,
      projectId: tag?.projectId,
      minutes: reason === 'question' ? 5 : 10,
      impact: 0,
      readyAt: now
    })
  }
  addChat('main')
  for (const tag of tags) addChat(`tag:${tag.id}`, tag)
  for (const [key, item] of latest) {
    const task = taskMap.get(key)
    if (closed(task) || ['cancelled', 'completed', 'dropped'].includes(item.automation?.runState ?? ''))
      continue
    const tagId = task ? task.tagId : item.tagId
    queue.push({
      key,
      item,
      title: item.taskTitle,
      tagId,
      tagName: task ? task.tagName : item.tagName,
      projectId: task?.projectId ?? tagProjects.get(tagId ?? ''),
      impact: impact.get(key) ?? 0,
      readyAt: now,
      minutes:
        item.category === 'questioning' ? 5 : ['ready_review', 'answered'].includes(item.category) ? 15 : 10
    })
  }
  const horizon = windows.reduce((last, w) => Math.max(last, w.endAt), now)
  for (const task of tasks) {
    const key = task.eventId
    if (
      closed(task) ||
      latest.has(key) ||
      !task.autoCreateSession ||
      task.endAt <= now ||
      task.endAt > horizon ||
      !(
        task.runState === 'running' ||
        task.runState === 'queued' ||
        (!task.runState && ['running', 'pending', 'preparing', 'queued'].includes(task.status))
      )
    )
      continue
    queue.push({
      key,
      title: task.title,
      tagId: task.tagId,
      tagName: task.tagName,
      projectId: task.projectId ?? tagProjects.get(task.tagId ?? ''),
      readyAt: task.endAt,
      minutes: 10,
      impact: impact.get(key) ?? 0
    })
  }
  const rank = (e: ReviewEntry) =>
    e.chat ? 0 : !e.item ? 2 : ['ready_review', 'answered'].includes(e.item.category) ? 1 : 0
  queue.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      b.impact - a.impact ||
      (a.item?.priority ?? 'P1').localeCompare(b.item?.priority ?? 'P1') ||
      (b.item?.score ?? 0) - (a.item?.score ?? 0) ||
      a.readyAt - b.readyAt ||
      a.key.localeCompare(b.key)
  )
  // One person, even when different calendar windows overlap. Keep gaps usable by shorter reviews.
  const occupied: { at: number; end: number }[] = []
  const pending: ReviewEntry[] = []
  // Intervals are disjoint and sorted by start (and therefore also by end).
  const firstBusyAfter = (time: number) => {
    let left = 0
    let right = occupied.length
    while (left < right) {
      const mid = (left + right) >>> 1
      if (occupied[mid].end <= time) left = mid + 1
      else right = mid
    }
    return left
  }
  for (const entry of queue) {
    const duration = entry.minutes * minute
    const slot = windows.find((w) => {
      if (w.used + entry.minutes > w.capacity || !inScope(w.reviewScope, entry)) return false
      let at = Math.max(w.startAt, Math.ceil(entry.readyAt / minute) * minute)
      let index = firstBusyAfter(at)
      while (index < occupied.length && occupied[index].at < at + duration) {
        at = occupied[index++].end
        if (at + duration > w.endAt) return false
      }
      if (at + duration > w.endAt) return false
      entry.at = at
      entry.windowId = w.eventId
      w.entries.push({ ...entry, at })
      w.used += entry.minutes
      occupied.splice(index, 0, { at, end: at + duration })
      return true
    })
    if (!slot && needsAttention(entry)) pending.push(entry)
  }
  for (const window of windows) {
    window.entries.sort((a, b) => a.at - b.at)
    const start = Math.max(window.startAt, Math.ceil(now / minute) * minute)
    let free = window.endAt - start
    for (let i = firstBusyAfter(start); i < occupied.length && occupied[i].at < window.endAt; i++) {
      free -= Math.min(window.endAt, occupied[i].end) - Math.max(start, occupied[i].at)
    }
    window.available = Math.max(0, Math.floor(free / minute))
  }
  const attention = queue.filter(needsAttention).sort((a, b) =>
    (a.at ?? Number.MAX_SAFE_INTEGER) - (b.at ?? Number.MAX_SAFE_INTEGER)
  )
  return { windows, pending, attention }
}

/** Match real decision records even if a refreshed board has assigned a different row ID. */
export function indexAttention(entries: ReviewEntry[], rows: GanttRow[]) {
  const byTag = new Map<string, ReviewEntry[]>()
  const tagProgress = new Map<string, { total: number; completed: number; running: number }>()
  const byProject = new Map<string, ReviewEntry[]>()
  const byRow = new Map<string, TriageQueueItem>()
  const byEvent = new Map<string, GanttRow>()
  const rowIds = new Map<string, GanttRow>()
  for (const row of rows) {
    rowIds.set(row.rowId, row)
    for (const block of row.plannedBlocks) byEvent.set(block.eventId, row)
    if (row.tagId) {
      const progress = tagProgress.get(row.tagId) ?? { total: 0, completed: 0, running: 0 }
      progress.total++
      if (row.completion || row.status === 'completed') progress.completed++
      else if (row.status === 'answering') progress.running++
      tagProgress.set(row.tagId, progress)
    }
  }
  const standalone: ReviewEntry[] = []
  for (const entry of entries) {
    const item = entry.item
    const row = item && (byEvent.get(entry.key) ?? rowIds.get(item.rowId))
    if (item && row) byRow.set(row.rowId, item)
    else standalone.push(entry)
    for (const [map, id] of [[byTag, entry.tagId ?? row?.tagId], [byProject, entry.projectId ?? row?.projectId]] as const) {
      if (!id) continue
      const list = map.get(id)
      if (list) list.push(entry)
      else map.set(id, [entry])
    }
  }
  return { byTag, byProject, byRow, standalone, tagProgress }
}

export interface Breakdown {
  id: string
  tagId: string
  projectId: string | null
  steps: Array<{
    title: string
    criteria: string
    startAt: number
    endAt: number
    after: number[]
    agentTool: CalendarEventAutomation['agentTool']
  }>
}
