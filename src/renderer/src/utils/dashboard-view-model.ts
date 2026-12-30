import { DASHBOARD_TOOLS, TOOL_LABELS, type ToolType } from '../../../shared/agents'
import { getLocale, t } from '../../../shared/i18n'
import { UNAVAILABLE_SESSION_LABEL } from '../../../shared/session-status'
import type {
  DashboardSnapshot,
  DashboardSubtaskRow,
  DashboardSubtaskSession,
  DashboardTaskRow,
  SessionStatus
} from '../../../shared/types'
import { formatDurationCompact, formatTokens } from './dashboard-format'
import { STATUS_META } from './ui-tokens'

export const DASHBOARD_TOOL_OPTIONS: ReadonlyArray<{ value: ToolType | 'all'; label: string }> = [
  { value: 'all', get label() { return t('全部智能体') } },
  ...DASHBOARD_TOOLS.map((value) => ({ value, label: TOOL_LABELS[value] }))
]

export const DASHBOARD_SUBTASK_STATUS_ORDER: readonly SessionStatus[] = [
  'completed',
  'answering',
  'answered',
  'questioning',
  'error',
  'cancelled',
  'unlinked'
]

export const MOBILE_DASHBOARD_STATUS_ORDER: readonly SessionStatus[] = [
  'questioning',
  'error',
  'answered',
  'answering',
  'unlinked',
  'completed',
  'cancelled'
]

export function dashboardTaskGroupLabel(name: string): string {
  return name || t('无标签')
}

export function dashboardSubtaskStatusLabel(session: DashboardSubtaskSession): string {
  return session.bindingSource === 'unavailable' && session.status === 'unlinked'
    ? t(UNAVAILABLE_SESSION_LABEL)
    : STATUS_META[session.status].label
}

export function formatDashboardPeriodLabel(start: number, end: number): string {
  const sameYear = new Date(start).getFullYear() === new Date(end).getFullYear()
  const fmt = new Intl.DateTimeFormat(getLocale(), {
    month: 'numeric',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' })
  })
  const from = fmt.format(start)
  const to = fmt.format(end)
  return from === to ? from : `${from} – ${to}`
}

export function sortDashboardTagCandidates(
  tasks: readonly DashboardTaskRow[] | undefined,
  locale: string
): DashboardTaskRow[] {
  return [...(tasks ?? [])].sort((a, b) => {
    if (Boolean(a.name) !== Boolean(b.name)) return a.name ? -1 : 1
    return (
      b.totalSubtasks - a.totalSubtasks ||
      b.totalTokens - a.totalTokens ||
      a.name.localeCompare(b.name, locale)
    )
  })
}

export function buildDashboardStatusDistribution(
  subtasks: readonly DashboardSubtaskRow[] | undefined,
  order: readonly SessionStatus[] = DASHBOARD_SUBTASK_STATUS_ORDER
) {
  const counts = new Map<SessionStatus, number>()
  for (const row of subtasks ?? []) {
    counts.set(row.status, (counts.get(row.status) ?? 0) + 1)
  }
  return order.map((status) => ({
    status,
    label: STATUS_META[status].label,
    color: STATUS_META[status].text,
    count: counts.get(status) ?? 0
  }))
}

export interface DashboardFlowSlice {
  key: 'ai' | 'wait' | 'ask'
  label: string
  ms: number
  pct: number
  color: string
  valueClass: string
}

export function buildDashboardFlowSlices(flow: DashboardSnapshot['flow']): {
  totalMs: number
  slices: DashboardFlowSlice[]
} {
  const totalMs = flow.aiMs + flow.waitMs + flow.askMs
  if (!totalMs) return { totalMs: 0, slices: [] }
  return {
    totalMs,
    slices: [
      {
        key: 'ai',
        label: t('AI 有效执行'),
        ms: flow.aiMs,
        pct: Math.round((flow.aiMs / totalMs) * 100),
        color: '#3370FF',
        valueClass: 'text-[#1F2329]'
      },
      {
        key: 'wait',
        label: t('人工 Review 等待'),
        ms: flow.waitMs,
        pct: Math.round((flow.waitMs / totalMs) * 100),
        color: '#EAB308',
        valueClass: 'text-[#B45309]'
      },
      {
        key: 'ask',
        label: t('反问澄清阻塞'),
        ms: flow.askMs,
        pct: Math.round((flow.askMs / totalMs) * 100),
        color: '#E53935',
        valueClass: 'text-[#B42318]'
      }
    ]
  }
}

export function formatDashboardSubtaskRisk(subtask: DashboardSubtaskRow): string | null {
  if (subtask.overdueMs > 0) {
    return subtask.status === 'completed'
      ? t('逾期交付 {0}', formatDurationCompact(subtask.overdueMs))
      : t('超期 {0}', formatDurationCompact(subtask.overdueMs))
  }
  if (subtask.turns >= 8) return t('高轮次 {0} 轮', subtask.turns)
  if (subtask.waitMs + subtask.askMs > 0) {
    return t('累计等待 {0}', formatDurationCompact(subtask.waitMs + subtask.askMs))
  }
  return null
}

export function buildDashboardKpiNotes({ summary, tasks, flow, tokenBreakdown }: DashboardSnapshot) {
  const { targets } = summary
  const countSubtasks = (field: 'inProgSubtasks' | 'todoSubtasks') =>
    tasks.reduce((total, task) => total + task[field], 0)
  const subDone = summary.subDone
  const subInProg = summary.subInProg ?? countSubtasks('inProgSubtasks')
  const subTodo = summary.subTodo ?? countSubtasks('todoSubtasks')
  const subOnTimeDone = summary.subOnTimeDone ?? summary.taskOnTimeDone
  const subConcurrencyPeak = summary.subConcurrencyPeak ?? flow.peakAgentConcurrency
  const activeSubCount = summary.subTokenActiveCount ?? subDone + subInProg
  const { totalTokens, inputTokens, outputTokens, cachedTokens, cacheSavedUsd } = tokenBreakdown

  return {
    delivery: t('目标 ≥{0} · 进行中 {1} · 待开发 {2}', targets.subtaskDelivery, subInProg, subTodo),
    ontime: t('目标 ≥{0}% · 按期 {1} / {2}', targets.taskOnTimePct, subOnTimeDone, subDone),
    avgDuration: t(
      '目标 ≤{0}m · {1}h / {2} 项',
      targets.subtaskAvgMin,
      (summary.subTotalDurMs / 3600000).toFixed(1),
      summary.subActiveCount
    ),
    concurrency: t(
      '目标 {0}–{1}× · 峰值 {2}×',
      targets.subtaskConcurrencyMin,
      targets.subtaskConcurrencyMax,
      subConcurrencyPeak
    ),
    totalTokens: totalTokens
      ? t(
          '输入 {0} · 输出 {1} · 缓存 {2}',
          formatTokens(inputTokens),
          formatTokens(outputTokens),
          formatTokens(cachedTokens)
        )
      : t('无用量样本'),
    estCost:
      totalTokens || summary.totalCostUsd
        ? t('缓存节省约 ${0}', cacheSavedUsd.toFixed(2))
        : t('无用量样本'),
    avgTokens:
      totalTokens && activeSubCount > 0
        ? t('{0} 个活跃任务 · 总消耗 {1}', activeSubCount, formatTokens(totalTokens))
        : t('无用量样本')
  }
}
