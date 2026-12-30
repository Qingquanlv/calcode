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
  | 'executionSkill'
  | 'dependsOnEventIds'
  | 'runState'
  | 'status'
  | 'handoffGate'
  | 'autoCreateSession'
  | 'closedAt'
> & { title: string; endAt: number; queueReason?: string }
export interface DailyBudgetReview {
  tagId: string
  key: string
  titles: string[]
  reason: string
}
export interface WorkSnapshot {
  dailyBudgetReviews?: DailyBudgetReview[]
  events: WorkEvent[]
  tasks: WorkTask[]
  completedManualEventIds?: string[]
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
  range?: HumanReviewRange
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
  bufferMinutes?: number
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
  { events, tasks, tags, completedManualEventIds = [] }: WorkSnapshot,
  items: TriageQueueItem[],
  now: number,
  chatStates: Readonly<Record<string, TaskChatState>> = {}
) {
  const windows: ReviewWindow[] = events
    .filter((e) => e.reviewScope && e.endAt > now && e.endAt > e.startAt)
    .sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt || a.eventId.localeCompare(b.eventId))
    .map((e) => {
      const capacity = Math.floor((e.endAt - e.startAt) / minute)
      return {
        ...e,
        entries: [],
        used: 0,
        available: 0,
        capacity,
        // The smallest review takes five minutes. Keep shorter windows usable.
        bufferMinutes: capacity >= 25 ? Math.round(capacity * 0.2) : 0
      }
    })
  const taskMap = new Map(tasks.map((task) => [task.eventId, task]))
  const tagProjects = new Map(tags.map((t) => [t.id, t.projectId]))
  const impact = new Map<string, number>()
  const closed = (task?: WorkTask) =>
    task?.closedAt || ['cancelled', 'completed', 'dropped'].includes(task?.runState ?? '')
  const completed = new Set(completedManualEventIds)
  for (const task of tasks) {
    if (task.runState === 'completed') completed.add(task.eventId)
    else if (closed(task) || task.runState === 'failed' || task.status === 'failed' || task.status === 'interrupted') {
      completed.delete(task.eventId)
    }
  }
  for (const task of tasks) {
    if (closed(task) || !task.dependsOnEventIds?.length) continue
    const remaining = [...new Set(task.dependsOnEventIds)].filter(id => !completed.has(id))
    if (remaining.length !== 1) continue
    const [id] = remaining
    impact.set(id, (impact.get(id) ?? 0) + 1)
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
      range: estimateHumanReviewRange({ kind: reason === 'plan' ? 'plan_draft' : 'question' }),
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
        item.category === 'questioning' ? 5 : ['ready_review', 'answered'].includes(item.category) ? 15 : 10,
      range: estimateHumanReviewRange({
        kind:
          item.category === 'questioning'
            ? 'question'
            : ['ready_review', 'answered'].includes(item.category)
              ? 'code_review'
              : 'permit'
      })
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
      range: estimateHumanReviewRange({ kind: 'code_review' }),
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
      if (w.used + entry.minutes > w.capacity - (w.bufferMinutes ?? 0) || !inScope(w.reviewScope, entry)) return false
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
    agentModel?: string | null
    agentEffort?: AgentEffortLevel | null
    gate?: 'auto' | 'human'
    priority?: CalendarEventAutomation['priority']
    /** Generated from durations. Only these steps can move when confirmation is late. */
    relativeTime?: boolean
  }>
}

export interface ReviewVersionToken {
  itemId: string
  eventId: string | null
  rowId: string | null
  lastMessageTs: number
  runVersion: number
  planId?: string | null
}

export interface ReviewSubmitResult {
  ok: boolean
  code?: 'STALE_VERSION' | 'TIMEOUT' | 'CAPABILITY_UNSUPPORTED' | 'DUPLICATE'
  receiptId?: string
  latestVersion?: number
  error?: string
}

export function checkReviewVersionToken(
  expected: ReviewVersionToken,
  current: { lastMessageTs: number; runVersion: number }
): ReviewSubmitResult {
  if (expected.lastMessageTs !== current.lastMessageTs || expected.runVersion !== current.runVersion) {
    return {
      ok: false,
      code: 'STALE_VERSION',
      latestVersion: current.runVersion,
      error: t('该待决策项已更新，请刷新后核对再提交')
    }
  }
  return { ok: true }
}

export function computeNextReviewKey(input: {
  queueBefore: readonly ReviewEntry[]
  queueAfter: readonly ReviewEntry[]
  resolvedKey: string
  autoNext: boolean
  result: ReviewSubmitResult
  action: string
  sameWindowAndSelection: boolean
}): string | null {
  if (!input.result.ok || !input.autoNext || !input.sameWindowAndSelection) return null
  if (input.action === 'reject') return null
  if (input.queueAfter.length === 0) return null

  const afterKeys = new Set(input.queueAfter.map((entry) => entry.key))
  const resolvedIndex = input.queueBefore.findIndex((entry) => entry.key === input.resolvedKey)
  if (resolvedIndex >= 0) {
    for (let i = resolvedIndex + 1; i < input.queueBefore.length; i++) {
      const candidate = input.queueBefore[i]
      if (candidate.key !== input.resolvedKey && afterKeys.has(candidate.key)) {
        return candidate.key
      }
    }
    for (let i = 0; i < resolvedIndex; i++) {
      const candidate = input.queueBefore[i]
      if (candidate.key !== input.resolvedKey && afterKeys.has(candidate.key)) {
        return candidate.key
      }
    }
  }
  const fallback = input.queueAfter.find((entry) => entry.key !== input.resolvedKey)
  return fallback?.key ?? null
}

export interface HumanReviewEstimateInput {
  kind: 'permit' | 'question' | 'plan_draft' | 'code_review' | 'report_review'
  diffLines?: number
  changedFiles?: number
  testsPassed?: boolean
  reportChars?: number
  stepCount?: number
}

export interface HumanReviewCalibration {
  p50Ratio: number
  p75Ratio: number
  sampleCount: number
}

export interface HumanReviewRange {
  minMinutes: number
  maxMinutes: number
  basis: string
  splitSuggested: boolean
  recommendedBufferPct: number
}

export function estimateHumanReviewRange(
  input: HumanReviewEstimateInput,
  calibration?: HumanReviewCalibration | null
): HumanReviewRange {
  let baseLo = 3
  let baseHi = 5
  let basis = ''
  let splitSuggested = false

  switch (input.kind) {
    case 'permit':
      baseLo = 2
      baseHi = 4
      basis = t('单次授权核对')
      break
    case 'question':
      baseLo = 2
      baseHi = 5
      basis = t('阻塞问题拍板')
      break
    case 'plan_draft': {
      const steps = Math.max(1, input.stepCount ?? 3)
      baseLo = Math.max(4, steps * 2)
      baseHi = Math.max(baseLo + 2, steps * 2 + 4)
      basis = t('{0} 步拆解草案核对', steps)
      break
    }
    case 'report_review': {
      const chars = Math.max(400, input.reportChars ?? 2400)
      const mid = Math.max(5, Math.min(20, Math.round(chars / 600)))
      baseLo = Math.max(4, Math.round(mid * 0.75))
      baseHi = Math.max(baseLo + 2, Math.round(mid * 1.25))
      basis = t('报告文档审阅')
      break
    }
    case 'code_review': {
      const loc = Math.max(10, input.diffLines ?? 80)
      const files = Math.max(1, input.changedFiles ?? 2)
      const testFactor = input.testsPassed === false ? 1.15 : 0.85
      const mid = Math.max(5, Math.round((loc / 5 + files * 1.5) * testFactor))
      baseLo = Math.max(4, Math.round(mid * 0.75))
      baseHi = Math.max(baseLo + 2, Math.round(mid * 1.15))
      splitSuggested = loc > 400
      basis = t('约 {0} 行变更 · {1} 个文件', loc, files)
      break
    }
  }

  if (calibration && calibration.sampleCount >= 3) {
    const loMul = Math.max(0.6, Math.min(2.2, calibration.p50Ratio))
    const hiMul = Math.max(loMul, Math.min(2.6, calibration.p75Ratio))
    baseLo = Math.max(2, Math.round(baseLo * loMul))
    baseHi = Math.max(baseLo + 1, Math.round(baseHi * hiMul))
  }

  return {
    minMinutes: baseLo,
    maxMinutes: baseHi,
    basis,
    splitSuggested,
    recommendedBufferPct: 20
  }
}

export type TagRollupStatus =
  | 'closed'
  | 'plan_pending'
  | 'waiting_reply'
  | 'error'
  | 'waiting_review'
  | 'ready_to_close'
  | 'running'
  | 'idle'

export interface TagChildTaskLike {
  status?: string | null
  runState?: string | null
  closedAt?: number | null
}

export function deriveTagRollupStatus(
  tag: Pick<TagRecord, 'orchestrationState' | 'closedAt'>,
  childTasks: ReadonlyArray<TagChildTaskLike>,
  pendingAsks: ReadonlyArray<ReviewEntry>
): TagRollupStatus {
  if (tag.orchestrationState === 'closed' || tag.closedAt) return 'closed'
  if (
    tag.orchestrationState === 'plan_pending' ||
    pendingAsks.some((a) => a.chat?.reason === 'plan')
  ) {
    return 'plan_pending'
  }
  const hasWaitingReply =
    childTasks.some((t) => !t.closedAt && t.runState === 'waiting_human') ||
    pendingAsks.some(
      (a) => a.chat?.reason === 'question' || a.item?.category === 'questioning' || a.item?.category === 'waiting_human'
    )
  if (hasWaitingReply) return 'waiting_reply'

  const hasError =
    childTasks.some(
      (t) => !t.closedAt && (t.runState === 'failed' || t.status === 'failed' || t.status === 'interrupted')
    ) ||
    pendingAsks.some((a) => a.chat?.reason === 'error' || a.item?.category === 'error')
  if (hasError) return 'error'

  const hasReview =
    childTasks.some((t) => !t.closedAt && (t.runState === 'ready' || t.runState === 'in_review')) ||
    pendingAsks.some((a) => a.item?.category === 'ready_review' || a.item?.category === 'answered')
  if (hasReview) return 'waiting_review'

  if (childTasks.length > 0 && childTasks.every((t) => Boolean(t.closedAt) || t.runState === 'completed')) {
    return 'ready_to_close'
  }
  if (childTasks.some((t) => !t.closedAt && (t.runState === 'running' || t.status === 'running'))) {
    return 'running'
  }
  return 'idle'
}
