import type { CSSProperties } from 'react'
import { Coins, GitCommitHorizontal, ListFilter, Tag } from 'lucide-react'
import { t } from '../../../shared/i18n'
import type { DashboardProjectRow, DashboardTaskRow } from '../../../shared/types'
import { formatCost, formatHours, formatTokens } from '../utils/dashboard-format'
import { STATUS_META } from '../utils/ui-tokens'
import { CostEstimateTip } from './CostEstimateTip'

interface DashboardTasksProps {
  tasks: DashboardTaskRow[]
  projects?: DashboardProjectRow[]
  totalTokens?: number
  totalCostUsd?: number
  selected: string | null
  onSelect: (name: string | null) => void
  risksOnly: boolean
  onRisksOnly: (value: boolean) => void
}

const columns =
  'grid items-center gap-3 px-4 grid-cols-[minmax(0,1.45fr)_.86fr_1.15fr_.9fr_.95fr] @max-[720px]/list:grid-cols-[minmax(0,1.35fr)_.8fr_.95fr_.95fr] @max-[720px]/list:px-3 @max-[720px]/list:gap-2'
const link =
  'inline-flex items-center gap-1 text-xs font-medium text-[#245BDB] hover:underline cursor-pointer'

function label(task: DashboardTaskRow) {
  return task.name || t('无标签')
}

function tokens(row: Pick<DashboardTaskRow, 'totalTokens' | 'tokenEstimated'>) {
  if (!row.totalTokens) return '—'
  return formatTokens(row.totalTokens) + (row.tokenEstimated ? ' *' : '')
}

function activeAttentionCount(task: DashboardTaskRow): number {
  const blocked = task.activeBlockedCount ?? 0
  const overdue = task.activeOverdueCount ?? 0
  const review = task.activeReviewCount ?? 0
  if (
    task.activeBlockedCount !== undefined ||
    task.activeOverdueCount !== undefined ||
    task.activeReviewCount !== undefined
  ) {
    return blocked + overdue + review
  }
  return task.risks.length
}

function TagRow({
  task,
  costDenominator,
  tokenDenominator,
  active,
  onPick
}: {
  task: DashboardTaskRow
  costDenominator: number
  tokenDenominator: number
  active: boolean
  onPick: () => void
}) {
  const allDone = task.totalSubtasks > 0 && task.doneSubtasks === task.totalSubtasks
  const progress = task.totalSubtasks ? task.doneSubtasks / task.totalSubtasks : 0
  const blocked = task.activeBlockedCount ?? 0
  const overdue = task.activeOverdueCount ?? 0
  const review = task.activeReviewCount ?? 0
  const hasExplicitCounts =
    task.activeBlockedCount !== undefined ||
    task.activeOverdueCount !== undefined ||
    task.activeReviewCount !== undefined
  const activeMs = task.actualSpanMs > 0 ? task.actualSpanMs : task.actualAiMs

  const sharePct =
    costDenominator > 0 && task.estimatedCostUsd > 0
      ? Math.min(100, Math.round((task.estimatedCostUsd / costDenominator) * 100))
      : tokenDenominator > 0 && task.totalTokens > 0
        ? Math.min(100, Math.round((task.totalTokens / tokenDenominator) * 100))
        : 0

  return (
    <button
      type="button"
      onClick={onPick}
      aria-pressed={active}
      className={`${columns} w-full min-h-[54px] py-2 border-b border-[#F0F1F4] last:border-b-0 text-left cursor-pointer transition-colors hover:bg-[#FAFBFD] focus-visible:outline-primary ${
        active
          ? 'bg-[#EEF3FF] ring-1 ring-inset ring-[#C3D9FA]'
          : 'bg-white'
      }`}
    >
      <span className="min-w-0">
        <span
          className={`flex items-center gap-1.5 min-w-0 text-[13px] font-medium ${
            task.name ? 'text-[#1F2329]' : 'text-[#646A73]'
          }`}
          title={label(task)}
        >
          <Tag aria-hidden="true" className="size-3 shrink-0 text-[#8F959E]" />
          <span className="truncate">{label(task)}</span>
        </span>
      </span>

      <span className="flex items-center gap-2 text-[#1F2329]">
        <span className="w-2/5 max-w-[56px] h-[5px] rounded-full bg-[#EAECF0] overflow-hidden @max-[800px]/list:hidden">
          <span
            className={`block h-full rounded-full ${allDone ? 'bg-[#22A06B]' : 'bg-[#3370FF]'}`}
            style={{ width: `${progress * 100}%` }}
          />
        </span>
        <span className={allDone ? 'text-[#15803D] font-medium' : 'text-[#1F2329]'}>
          {task.doneSubtasks} / {task.totalSubtasks}
        </span>
      </span>

      <span className="flex flex-wrap gap-1 @max-[720px]/list:hidden">
        {hasExplicitCounts ? (
          blocked > 0 || overdue > 0 || review > 0 ? (
            <>
              {blocked > 0 && (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded-md bg-[#FEF3F2] border border-[#FECDCA] text-[#B42318] text-[10.5px] font-medium leading-tight">
                  {t('报错/反问 {0}', blocked)}
                </span>
              )}
              {overdue > 0 && (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded-md bg-[#FFF7ED] border border-[#FED7AA] text-[#C2410C] text-[10.5px] font-medium leading-tight">
                  {t('超期 {0}', overdue)}
                </span>
              )}
              {review > 0 && (
                <span className="inline-flex items-center px-1.5 py-0.5 rounded-md bg-[#FFFBEB] border border-[#FDE68A] text-[#B45309] text-[10.5px] font-medium leading-tight">
                  {STATUS_META.answered.label} {review}
                </span>
              )}
            </>
          ) : (
            <span className="text-[11px] text-[#8F959E]">
              {allDone ? t('已全部完成') : t('无阻塞')}
            </span>
          )
        ) : task.risks.length > 0 ? (
          task.risks.map((risk) => (
            <span
              key={risk}
              className="inline-flex items-center px-1.5 py-0.5 rounded-md bg-[#FFF7ED] border border-[#FED7AA] text-[#C2410C] text-[10.5px] font-medium leading-tight"
            >
              {risk}
            </span>
          ))
        ) : (
          <span className="text-[11px] text-[#8F959E]">
            {allDone ? t('已全部完成') : t('无阻塞')}
          </span>
        )}
      </span>

      <span className="text-[#1F2329]">
        <span>{activeMs > 0 ? formatHours(activeMs) : '—'}</span>
        {task.plannedMs > 0 && (
          <span className="block text-[11px] text-[#8F959E] mt-0.5">
            {t('计划 {0}', formatHours(task.plannedMs))}
          </span>
        )}
      </span>

      <span className="text-[#1F2329]">
        <span>{tokens(task)}</span>
        {task.totalTokens > 0 && (
          <span className="block text-[11px] text-[#8F959E] mt-0.5">
            {formatCost(task.estimatedCostUsd)}
            {sharePct > 0 ? ` · ${sharePct}%` : ''}
          </span>
        )}
      </span>
    </button>
  )
}

export function DashboardTasks({
  tasks,
  projects = [],
  totalTokens,
  totalCostUsd,
  selected,
  onSelect,
  risksOnly,
  onRisksOnly
}: DashboardTasksProps) {
  const pendingTags = tasks.filter((task) => activeAttentionCount(task) > 0)
  const visible = risksOnly ? pendingTags : tasks
  const emptyLabel = tasks.length
    ? t('当前周期所有标签均无待处理项')
    : t('当前时间窗口暂无标签记录')
  const pick = (task: DashboardTaskRow) => onSelect(selected === task.name ? null : task.name)

  // Use dashboard-wide deduplicated totals when available, falling back to sum across rows.
  const sumCost = tasks.reduce((sum, item) => sum + item.estimatedCostUsd, 0)
  const sumTokens = tasks.reduce((sum, item) => sum + item.totalTokens, 0)
  const costDenominator = totalCostUsd && totalCostUsd > 0 ? totalCostUsd : sumCost
  const tokenDenominator = totalTokens && totalTokens > 0 ? totalTokens : sumTokens

  const spendRanked = [...tasks]
    .filter((item) => item.totalTokens > 0 || item.estimatedCostUsd > 0)
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.totalTokens - a.totalTokens)
  const topSpend = spendRanked.slice(0, 5)
  const restSpend = spendRanked.slice(5)
  const restCost = restSpend.reduce((sum, item) => sum + item.estimatedCostUsd, 0)
  const restTokens = restSpend.reduce((sum, item) => sum + item.totalTokens, 0)
  const restSharePct =
    costDenominator > 0 && restCost > 0
      ? Math.min(100, Math.round((restCost / costDenominator) * 100))
      : tokenDenominator > 0 && restTokens > 0
        ? Math.min(100, Math.round((restTokens / tokenDenominator) * 100))
        : 0

  // Keep left list height aligned to the right column on wide layouts without collapsing
  // to fewer than ~4 rows when the right column is short/empty.
  const leftMinHeight = visible.length === 0 ? 156 : 76 + Math.min(visible.length, 4) * 60

  return (
    <div className="@container/tasks text-xs tabular-nums">
      <div className="grid items-stretch gap-3.5 @min-[1030px]/tasks:grid-cols-[minmax(0,1fr)_clamp(290px,28%,364px)]">
        <div
          className="min-w-0 @min-[1030px]/tasks:relative @min-[1030px]/tasks:min-h-[var(--tasks-min-h)]"
          style={{ '--tasks-min-h': `${leftMinHeight}px` } as CSSProperties}
        >
          <section className="@container/list min-w-0 flex flex-col rounded-xl border border-[#E5E7EB] bg-white overflow-hidden max-h-[420px] @min-[1030px]/tasks:max-h-none @min-[1030px]/tasks:absolute @min-[1030px]/tasks:inset-0">
            <div className="flex min-h-[42px] shrink-0 items-center gap-2 px-4 py-2 border-b border-[#EBEDF0]">
              <h2 className="shrink-0 text-[13px] font-semibold text-[#1F2329]">{t('标签投入与分布')}</h2>
              <span className="rounded-md bg-[#F2F3F5] px-1.5 py-0.5 text-[11px] text-[#646A73] truncate">
                {selected === null ? t('{0} 项', visible.length) : t('聚焦标签：{0}', selected || t('无标签'))}
              </span>
              <button
                type="button"
                className={`${link} ml-auto shrink-0`}
                aria-pressed={risksOnly}
                onClick={() => onRisksOnly(!risksOnly)}
              >
                <ListFilter className="size-3.5 shrink-0" />
                <span>{risksOnly ? t('显示全部标签') : t('仅看待处理 · {0}', pendingTags.length)}</span>
              </button>
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
              <div className={`${columns} sticky top-0 z-10 min-h-[32px] bg-[#FAFBFD] border-b border-[#EBEDF0] text-[11px] font-medium text-[#646A73]`}>
                <span>{t('标签')}</span>
                <span>{t('任务进度')}</span>
                <span className="@max-[720px]/list:hidden">{t('待处理')}</span>
                <span>{t('投入耗时')}</span>
                <span className="inline-flex items-center gap-1">
                  <span>{t('Token / 花费')}</span>
                  <CostEstimateTip placement="bottom-end" />
                </span>
              </div>
              <div>
                {visible.map((task) => (
                  <TagRow
                    key={task.id}
                    task={task}
                    costDenominator={costDenominator}
                    tokenDenominator={tokenDenominator}
                    active={selected === task.name}
                    onPick={() => pick(task)}
                  />
                ))}
                {!visible.length && (
                  <p className="py-8 text-center text-xs text-[#8F959E]">{emptyLabel}</p>
                )}
              </div>
            </div>
          </section>
        </div>

        <aside className="min-w-0 flex flex-col gap-3.5">
          {/* Spend Share Top 5 */}
          <section className="min-w-0 flex-1 flex flex-col rounded-xl border border-[#E5E7EB] bg-white overflow-hidden">
            <div className="flex min-h-[42px] shrink-0 items-center gap-2 px-4 py-2 border-b border-[#EBEDF0]">
              <Coins className="size-4 shrink-0 text-[#245BDB]" />
              <h2 className="text-[13px] font-semibold text-[#1F2329] truncate">{t('花费占比 Top 5')}</h2>
              {costDenominator > 0 && (
                <span className="ml-auto inline-flex items-center gap-1 text-[11px] font-medium text-[#646A73] shrink-0">
                  <span>{formatCost(costDenominator)}</span>
                  <CostEstimateTip placement="bottom-end" />
                </span>
              )}
            </div>
            <div className="flex-1 flex flex-col divide-y divide-[#F0F1F4]">
              {topSpend.map((task) => {
                const share =
                  costDenominator > 0 && task.estimatedCostUsd > 0
                    ? Math.min(100, Math.round((task.estimatedCostUsd / costDenominator) * 100))
                    : tokenDenominator > 0 && task.totalTokens > 0
                      ? Math.min(100, Math.round((task.totalTokens / tokenDenominator) * 100))
                      : 0
                return (
                  <button
                    type="button"
                    key={task.id}
                    onClick={() => pick(task)}
                    aria-pressed={selected === task.name}
                    className="block w-full cursor-pointer px-4 py-2.5 text-left transition-colors hover:bg-[#FAFBFD] aria-pressed:bg-[#EEF3FF]"
                  >
                    <span className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-[12.5px] font-medium text-[#1F2329]" title={label(task)}>
                        {label(task)}
                      </span>
                      <span className="text-[11.5px] font-medium text-[#1F2329] shrink-0">
                        {formatCost(task.estimatedCostUsd)}
                        <span className="text-[#8F959E] font-normal ml-1">{share}%</span>
                      </span>
                    </span>
                    <span className="mt-1.5 flex items-center gap-2">
                      <span className="flex-1 h-1.5 rounded-full bg-[#F2F3F5] overflow-hidden">
                        <span
                          className="block h-full rounded-full bg-[#3370FF]"
                          style={{ width: `${Math.max(share, share > 0 ? 3 : 0)}%` }}
                        />
                      </span>
                      <span className="text-[10.5px] text-[#8F959E] shrink-0">{tokens(task)}</span>
                    </span>
                  </button>
                )
              })}
              {restSpend.length > 0 && (
                <div className="px-4 py-2 flex items-center justify-between gap-2 text-[11px] text-[#8F959E] bg-[#FAFBFD]">
                  <span>{t('其余 {0} 个标签', restSpend.length)}</span>
                  <span>
                    {formatCost(restCost)} · {restSharePct}%
                  </span>
                </div>
              )}
              {topSpend.length === 0 && (
                <p className="flex-1 flex items-center justify-center py-6 px-4 text-center text-xs text-[#8F959E]">
                  {t('无用量样本')}
                </p>
              )}
            </div>
          </section>

          {/* Linked Git Repositories Output */}
          <section className="min-w-0 rounded-xl border border-[#E5E7EB] bg-white overflow-hidden">
            <div className="flex min-h-[42px] shrink-0 items-center gap-2 px-4 py-2 border-b border-[#EBEDF0]">
              <GitCommitHorizontal className="size-4 shrink-0 text-[#15803D]" />
              <h2 className="text-[13px] font-semibold text-[#1F2329] truncate">{t('关联仓库产出')}</h2>
              <span className="rounded-md bg-[#F2F3F5] px-1.5 py-0.5 text-[11px] text-[#646A73] shrink-0">
                {projects.length}
              </span>
            </div>
            <div className="divide-y divide-[#F0F1F4]">
              {projects.map((proj) => (
                <div key={proj.id} className="px-4 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-[12.5px] font-medium text-[#1F2329]" title={proj.name}>
                      {proj.name}
                    </span>
                    <span className="rounded-md bg-[#ECFDF3] border border-[#BBF7D0] px-1.5 py-0.5 text-[11px] font-medium text-[#15803D] shrink-0">
                      {proj.commits !== null ? t('{0} 次提交', proj.commits) : '—'}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-center justify-between gap-2 text-[11px] text-[#646A73]">
                    <span>{t('{0}/{1} 任务', proj.doneSubtasks, proj.totalSubtasks)}</span>
                    <span>
                      {proj.totalTokens > 0
                        ? `${tokens(proj)} · ${formatCost(proj.estimatedCostUsd)}`
                        : t('无用量样本')}
                    </span>
                  </div>
                </div>
              ))}
              {projects.length === 0 && (
                <p className="py-5 px-4 text-center text-xs text-[#8F959E]">
                  {t('暂无关联 Git 仓库')}
                </p>
              )}
            </div>
          </section>
        </aside>
      </div>
    </div>
  )
}
