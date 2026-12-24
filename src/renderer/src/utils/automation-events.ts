import { isSameLocalDay } from '../../../shared/day-range'
import { pad2 } from '../../../shared/format'
import { getLocale, t } from '../../../shared/i18n'
import { TOOL_LABELS } from '../../../shared/agents'
import { CALENDAR_RECOVERY, isSubtaskClosed } from '../../../shared/calendar-events'
import { EVALUATION_RECOVERY, githubThreadKey, providerName, repositoryLabel } from '../../../shared/github'
import type {
  CalendarEventAutomation,
  ElectronAPI,
  GithubAutomationExecutionItem,
  GithubEventKind,
  GithubTriggerEvent,
  RepositorySource
} from '../../../shared/types'

export function formatAutomationTime(ts: number | null | undefined): string {
  if (!ts || !Number.isFinite(ts)) return '—'
  const d = new Date(ts)
  if (getLocale() === 'en') {
    return d.toLocaleString('en', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
  }
  return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** A follow-up can refer to a task on another day. Older runs may be outside the snapshot. */
export function triggerCalendarTime(
  event: Pick<GithubTriggerEvent, 'calendarEventIds' | 'eventAt'>,
  runs: readonly Pick<GithubAutomationExecutionItem, 'eventId' | 'startAt'>[]
): number {
  for (const id of event.calendarEventIds) {
    const run = runs.find((item) => item.eventId === id)
    if (run) return run.startAt
  }
  return event.eventAt
}

export function formatCountdown(targetMs: number, nowMs: number): string {
  const diffMs = targetMs - nowMs
  if (diffMs <= 60_000) return t('即将触发')
  const totalMin = Math.ceil(diffMs / 60_000)
  if (totalMin < 60) return t('{0} 分钟后', totalMin)
  const hours = Math.floor(totalMin / 60)
  const mins = totalMin % 60
  if (hours < 24) return mins > 0 ? t('{0} 小时 {1} 分后', hours, mins) : t('{0} 小时后', hours)
  const days = Math.floor(hours / 24)
  return t('{0} 天后', days)
}

export function formatTriggerDelta(startAt: number, triggeredAt: number | null | undefined): {
  label: string
  tone: 'ontime' | 'early' | 'late'
} | null {
  if (!triggeredAt || !Number.isFinite(triggeredAt) || !Number.isFinite(startAt)) return null
  const diffMin = Math.round((triggeredAt - startAt) / 60_000)
  if (Math.abs(diffMin) <= 1) return { label: t('准点'), tone: 'ontime' }
  const abs = Math.abs(diffMin)
  const formatted = abs >= 60
    ? (abs % 60 > 0 ? t('{0} 小时 {1} 分', Math.floor(abs / 60), abs % 60) : t('{0} 小时', Math.floor(abs / 60)))
    : t('{0} 分钟', abs)
  return diffMin > 0
    ? { label: t('延迟 {0}', formatted), tone: 'late' }
    : { label: t('提前 {0}', formatted), tone: 'early' }
}

export type ExecutionTriggerType = 'github' | 'gitlab' | 'schedule' | 'manual'

function triggerKindLabel(kind: GithubEventKind | null | undefined, provider: 'github' | 'gitlab'): string | null {
  if (!kind) return null
  switch (kind) {
    case 'issue': return 'Issue'
    case 'pull_request': return provider === 'gitlab' ? 'MR' : 'PR'
    case 'comment': return t('评论')
    case 'review_comment': return t('Review 评论')
    case 'ci': return t('CI 失败')
  }
}

export function executionTriggerInfo(
  item: Pick<GithubAutomationExecutionItem, 'automation' | 'sourceTriggerEventId' | 'sourceUrl' | 'sourceProvider' | 'sourceKind'>,
  sourceEvent?: GithubTriggerEvent
): {
  type: ExecutionTriggerType
  label: string
  detail: string | null
} {
  const provider = sourceEvent?.provider ?? item.sourceProvider ?? (item.sourceTriggerEventId || item.sourceUrl ? 'github' : null)
  if (provider) {
    const kind = sourceEvent?.kind ?? item.sourceKind ?? null
    return {
      type: provider,
      label: provider === 'gitlab' ? 'GitLab' : 'GitHub',
      detail: triggerKindLabel(kind, provider)
    }
  }
  if (item.automation.autoCreateSession) {
    return {
      type: 'schedule',
      label: t('日历定时'),
      detail: null
    }
  }
  return {
    type: 'manual',
    label: t('手动触发'),
    detail: null
  }
}

export type ExecutionFilterKey = 'all' | 'active' | 'queued' | 'created' | 'attention' | 'manual'

export function isExecutionSlotActive(
  automation: Pick<CalendarEventAutomation, 'status' | 'runState' | 'closedAt'>
): boolean {
  if (isSubtaskClosed(automation)) return false
  return (
    automation.status === 'running' ||
    automation.status === 'preparing' ||
    automation.runState === 'stopping' ||
    (automation.status === 'created' && automation.runState === 'running')
  )
}

export function executionLiveRank(
  automation: Pick<CalendarEventAutomation, 'status' | 'runState' | 'closedAt'>
): number {
  if (isSubtaskClosed(automation)) return 3
  if (
    automation.runState === 'stopping' ||
    automation.status === 'running' ||
    (automation.status === 'created' && automation.runState === 'running')
  ) {
    return 0
  }
  if (automation.status === 'preparing') return 1
  if (automation.status === 'queued') return 2
  return 3
}

export function matchesExecutionFilter(item: GithubAutomationExecutionItem, filter: ExecutionFilterKey): boolean {
  if (filter === 'all') return true
  const st = executionStatus(item.automation)
  switch (filter) {
    case 'active':
      if (isSubtaskClosed(item.automation)) return false
      return isExecutionSlotActive(item.automation) || st === 'queued' || st === 'pending'
    case 'queued':
      return !isSubtaskClosed(item.automation) && st === 'queued'
    case 'created':
      return st === 'created'
    case 'attention':
      return (
        st === 'failed' ||
        st === 'interrupted' ||
        st === 'missed' ||
        item.automation.runState === 'failed' ||
        item.automation.runState === 'waiting_human'
      )
    case 'manual':
      return st === 'manual'
  }
}

export { isSameLocalDay }

export function partitionExecutionQueue(executions: readonly GithubAutomationExecutionItem[], nowMs: number) {
  const active: GithubAutomationExecutionItem[] = []
  const queued: GithubAutomationExecutionItem[] = []
  const upcoming: GithubAutomationExecutionItem[] = []

  for (const item of executions) {
    if (isSubtaskClosed(item.automation)) continue
    const { status, autoCreateSession } = item.automation
    if (isExecutionSlotActive(item.automation)) {
      active.push(item)
    } else if (status === 'queued') {
      queued.push(item)
    } else if (status === 'pending' && autoCreateSession && item.startAt >= nowMs - 15 * 60_000) {
      upcoming.push(item)
    }
  }

  active.sort((a, b) => executionLiveRank(a.automation) - executionLiveRank(b.automation) || a.startAt - b.startAt)
  queued.sort((a, b) => a.startAt - b.startAt)
  upcoming.sort((a, b) => a.startAt - b.startAt)

  return {
    active,
    queued,
    upcoming,
    nextUpcoming: upcoming.find(item => item.startAt > nowMs) ?? upcoming[0] ?? null
  }
}

export function executionStatus({
  status,
  autoCreateSession,
  runState
}: Pick<CalendarEventAutomation, 'status' | 'autoCreateSession' | 'runState'>) {
  if (runState === 'stopping') return 'stopping'
  return status === 'pending' && !autoCreateSession ? 'manual' : status
}

export function repositorySearchText(source: RepositorySource, projectName?: string | null) {
  return [providerName(source), repositoryLabel(source), projectName].filter(Boolean).join(' ')
}

// Interrupted runs keep their previous checkout for recovery, even after the
// user has disabled worktrees. The saved branch alone does not imply it will be used.
function executionBranch(automation: CalendarEventAutomation) {
  if (!automation.createWorktree) return null
  if (automation.status === 'created') return automation.worktreeBranch
  return automation.worktreeBranch || `Worktree (${automation.baseBranch || t('默认')})`
}

export function matchesExecutionSearch(item: GithubAutomationExecutionItem, query: string, source?: GithubTriggerEvent) {
  const { title, projectName, tagName, automation } = item
  const trigger = executionTriggerInfo(item, source)
  return [
    title, projectName, tagName, automation.agentTool, automation.agentTool && TOOL_LABELS[automation.agentTool],
    automation.agentModel, executionBranch(automation), calendarError(automation),
    trigger.label, trigger.detail,
    source && repositorySearchText(source)
  ].some(text => text?.toLowerCase().includes(query))
}

// Recovery stores source keys. Only translate our fixed diagnostics for the matching state.
export function calendarError({ status, lastError }: Pick<CalendarEventAutomation, 'status' | 'lastError'>) {
  if (status === 'queued' && lastError === CALENDAR_RECOVERY.workspace) return t(lastError)
  if (status !== 'interrupted' || !lastError) return lastError
  return lastError === CALENDAR_RECOVERY.launch
    ? t(lastError)
    : t('{0}。请先核查原客户端，确认未执行再重试。', lastError)
}

export function evaluationReason({ status, decisionReason }: Pick<GithubTriggerEvent, 'status' | 'decisionReason'>) {
  if ((status === 'scheduled' || status === 'interrupted') && decisionReason === EVALUATION_RECOVERY[status]) {
    return t(decisionReason)
  }
  return decisionReason
}

/** Snapshots arrive newest first. Keep that order within each thread and across threads. */
export function groupGithubEvents(events: readonly GithubTriggerEvent[]) {
  const groups = new Map<string, GithubTriggerEvent[]>()
  for (const event of events) {
    const key = githubThreadKey(event.threadId)
    const group = groups.get(key)
    if (group) group.push(event)
    else groups.set(key, [event])
  }
  return Array.from(groups, ([threadId, items]) => {
    const latest = items[0]
    // Show the batch outcome and retry on its owner. A filter can hide that owner.
    const primary = latest.mergedIntoEventId
      ? items.find(item => item.id === latest.mergedIntoEventId) ?? latest
      : latest
    return { threadId, latest, primary, items }
  })
}

export function canEvaluate(event: GithubTriggerEvent): boolean {
  if (event.mergedIntoEventId || event.calendarEventIds.length || event.decisionOutcome === 'accept') return false
  return event.status === 'observing' || event.status === 'failed' ||
    event.status === 'ignored' || event.status === 'interrupted'
}

export async function requestGithubEvaluation(
  event: GithubTriggerEvent,
  dispatch: ElectronAPI['dispatchGithubEventToChat'],
  confirm: (message: string) => boolean
) {
  if (!canEvaluate(event)) return null
  const interrupted = event.status === 'interrupted'
  const title = t('「{0} · {1}」', repositoryLabel(event), event.title)
  if (interrupted && !confirm([
    t('重新送交主会话{0}？', title),
    evaluationReason(event) || t('上次评估中断，主会话可能已处理此事件。'),
    t('请检查主会话、任务和日历。重复送交可能创建重复的任务或日程。'),
    t('仅当你已确认这条消息尚未处理、未单独排期时，才点击“确定”重新送交。否则请取消。')
  ].join('\n\n'))) return null

  return interrupted ? await dispatch(event.id, true) : await dispatch(event.id)
}
