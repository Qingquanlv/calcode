import { ArrowDown, ArrowUpRight, ListChecks, Target } from 'lucide-react'
import { formatSubtaskSessionLabel } from '../../../shared/dashboard-completion'
import { t } from '../../../shared/i18n'
import { UNAVAILABLE_SESSION_LABEL } from '../../../shared/session-status'
import type { DashboardSnapshot, DashboardSubtaskRow } from '../../../shared/types'
import { formatCost, formatDurationCompact, formatHours, formatTokens } from '../utils/dashboard-format'
import type { DashboardOverview } from '../utils/dashboard-review'
import { isOpenOverdue, resolveSubtaskDisplay, type DashboardSubtaskStatusFilter } from '../utils/dashboard-subtasks'
import { formatDateTimeShort, formatDurationChinese } from '../utils/gantt-math'
import { STATUS_META } from '../utils/ui-tokens'
import { CostEstimateTip } from './CostEstimateTip'

export interface DashboardDecisionActions {
  onInspect?: (filter: DashboardSubtaskStatusFilter) => void
  onJumpToSubtask?: (subtask: DashboardSubtaskRow) => void
  onClearFilters?: () => void
}

interface Props extends DashboardDecisionActions {
  snapshot: DashboardSnapshot
  local: DashboardOverview
}

function NextAction({ snapshot, local, onJumpToSubtask, onInspect, onClearFilters }: Props) {
  const next = local.unfinished[0]
  if (!next || next.status === 'cancelled' || next.status === 'completed') {
    const empty = !snapshot.subtasks.length
    const openElsewhere = local.subtaskCount > 0 && snapshot.tasks.some(task => task.status === 'in_progress')
    return (
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-semibold text-sm text-text-primary">
            {empty ? t('当前筛选范围内没有任务') : local.subtaskCount
              ? t('当前筛选内的有效任务均已完成') : t('所选范围内的任务均已取消')}
          </h2>
          {empty && <p className="mt-1">{t('试试其他时段、标签或智能体。')}</p>}
          {openElsewhere && <p className="mt-1">{t('同一标签下，其他智能体仍有未完成任务。')}</p>}
        </div>
        {(empty || openElsewhere) && onClearFilters && (
          <button type="button" className="cursor-pointer text-primary hover:underline" onClick={onClearFilters}>
            {t('清除筛选条件')}
          </button>
        )}
        {!empty && onInspect && (
          <button type="button" className="cursor-pointer text-primary hover:underline" onClick={() => onInspect('all')}>
            {t('全部任务')} <ArrowDown className="inline size-3" />
          </button>
        )}
      </div>
    )
  }

  const { primary, visibleSessions, jumpTarget } = resolveSubtaskDisplay(next, 'open')
  const future = next.status === 'unlinked' && next.plannedStartAt != null && next.plannedStartAt > snapshot.generatedAt
  const monitoring = future || (next.status === 'answering' && !next.overdueMs)
  const unavailable = next.status === 'unlinked' && primary.bindingSource === 'unavailable'
  const action = {
    error: t('排查报错'),
    questioning: t('回复反问'),
    answered: t('核对结果'),
    answering: t('查看进度'),
    unlinked: unavailable ? t('检查关联') : t('查看排期')
  }
  const status = STATUS_META[next.status]
  const errors = local.blockers.filter(s => s.status === 'error').length
  const filters = [
    ['error', STATUS_META.error.label, errors, STATUS_META.error.text],
    ['questioning', STATUS_META.questioning.label, local.blockerCount - errors, STATUS_META.questioning.text],
    ['answered', STATUS_META.answered.label, local.reviewPendingCount, STATUS_META.answered.text],
    ['overdue', t('超期未完成'), local.unfinished.filter(isOpenOverdue).length, '#B42318']
  ] as const

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="inline-flex items-center gap-2 text-[13px] font-semibold text-text-primary">
          <ListChecks className="size-4 text-primary" />
          {monitoring ? t('当前进展') : t('优先处理')}
        </h2>
        <button type="button" disabled={!onInspect} onClick={() => onInspect?.('open')}
          className="inline-flex items-center gap-1 enabled:cursor-pointer enabled:text-primary enabled:hover:underline">
          {t('未完成 {0} 项', local.unfinished.length)}
          {onInspect && <ArrowDown className="size-3" />}
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-[1_1_200px]">
          <h3 title={next.title} className="line-clamp-2 wrap-anywhere text-[15px] font-semibold leading-snug text-text-primary">
            {next.title}
          </h3>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-medium" style={{ color: status.text }}>
              {unavailable ? t(UNAVAILABLE_SESSION_LABEL) : future ? t('尚未到计划时间') : status.label}
            </span>
            {next.priority && <span>{next.priority}</span>}
            {next.overdueMs > 0 && <span className="text-[#B42318]">{t('超期 {0}', formatDurationCompact(next.overdueMs))}</span>}
            {future && <span>{formatDateTimeShort(next.plannedStartAt ?? null)}</span>}
            {primary.tool && <span>{formatSubtaskSessionLabel(primary, visibleSessions)}</span>}
            <span className="min-w-0 truncate" title={next.taskGroupName}>{next.taskGroupName || t('无标签')}</span>
          </div>
        </div>
        {onJumpToSubtask && (
          <button type="button" onClick={() => onJumpToSubtask(jumpTarget)}
            className="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[#245BDB] px-3 py-2 font-medium text-white hover:bg-[#1D4ED8]">
            {action[next.status]} <ArrowUpRight className="size-3.5" />
          </button>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5">
        {filters.map(([filter, label, count, color]) => (
          <button key={filter} type="button" disabled={!count || !onInspect} onClick={() => onInspect?.(filter)}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#E5E7EB] px-2 py-1 enabled:cursor-pointer enabled:hover:bg-[#F3F6FC] enabled:hover:border-[#B8CDFC]">
            {label} <b style={{ color: count ? color : undefined }}>{count}</b>
          </button>
        ))}
      </div>
    </>
  )
}

export function DashboardDecisions(props: Props) {
  const { local, snapshot } = props
  const { subDone, targets } = snapshot.summary
  const hasUsage = local.totalTokens > 0 || local.estimatedCostUsd > 0
  return (
    <div className="grid @min-[800px]:grid-cols-[minmax(0,1.4fr)_minmax(320px,1fr)] text-xs text-text-secondary">
      <div className="flex min-w-0 flex-col justify-center gap-3.5 p-4">
        <NextAction {...props} />
      </div>
      <div className="flex min-w-0 flex-col justify-center gap-2.5 border-[#EBEDF0] border-t @min-[800px]:border-t-0 @min-[800px]:border-l p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="inline-flex items-center gap-2 text-[13px] font-semibold text-text-primary">
            <Target className="size-4 text-primary" />{t('期内任务交付')}
          </h2>
          <b className="text-[13px] text-text-primary">{local.subtaskCount ? t('{0} / 目标 {1} 项', subDone, targets.subtaskDelivery) : '—'}</b>
        </div>
        {local.subtaskCount > 0 && (
          <div className="h-1.5 rounded-full overflow-hidden bg-[#EBEDF0]" aria-hidden="true">
            <div className="h-full rounded-full bg-[#3370FF]" style={{ width: Math.min(100, subDone / targets.subtaskDelivery * 100) + '%' }} />
          </div>
        )}
        <div className="flex flex-wrap justify-between gap-1.5">
          {t('计划 / AI 活跃')}
          <b className="text-text-primary" title={formatDurationChinese(local.plannedMs) + ' / ' + formatDurationChinese(local.activeAiMs)}>
            {local.subtaskCount ? formatHours(local.plannedMs) + ' / ' + formatHours(local.activeAiMs) : '—'}
          </b>
        </div>
        <div className="flex flex-wrap justify-between gap-1.5">
          {t('Token / 花费')}
          <span>
            {hasUsage && snapshot.tokenBreakdown.hasEstimated && <span className="mr-1.5">{t('含估算')}</span>}
            <b className="text-text-primary">{hasUsage
              ? formatTokens(local.totalTokens) + ' · ' + formatCost(local.estimatedCostUsd)
              : t('无用量样本')}</b>
            {hasUsage && <CostEstimateTip className="ml-1" />}
          </span>
        </div>
      </div>
    </div>
  )
}
