import { AtSign, ChevronLeft, ChevronRight, Info, RotateCcw, X } from 'lucide-react'
import { type CSSProperties, useCallback, useEffect, useRef, useState } from 'react'
import { t } from '../../../shared/i18n'
import type {
  DashboardKpiItem,
  DashboardMetricId,
  DashboardSnapshot,
  DashboardTargetPatch
} from '../../../shared/types'
import { formatTokens } from '../utils/dashboard-format'
import { CostEstimateTip } from './CostEstimateTip'
import { DashboardMetricChart } from './DashboardMetricChart'

interface Props {
  snapshot: DashboardSnapshot
  onAsk?: (card: DashboardKpiItem) => void
  onTargetsUpdated?: () => void
  onToast?: (message: string, type?: 'info' | 'success' | 'error') => void
}

interface TargetEditorConfig {
  prefix: string
  unit: string
  step: number
  min: number
  max: number
  mode: 'single' | 'range'
  initialA: number
  initialB?: number
  toPatch: (a: number, b?: number) => DashboardTargetPatch
  resetPatch: DashboardTargetPatch
}

const METRIC_ACCENT: Record<DashboardMetricId, string> = {
  task_delivery: '#245BDB',
  task_ontime: '#15803D',
  task_cycle: '#D97706',
  subtask_delivery: '#2563EB',
  subtask_avg_duration: '#0E7490',
  subtask_concurrency: '#7C3AED',
  total_tokens: '#4F46E5',
  est_cost: '#16A34A',
  avg_tokens_per_task: '#0284C7'
}

function metricItems({ summary, tasks, flow, tokenBreakdown, taskKpis, subtaskKpis, tokenKpis }: DashboardSnapshot) {
  const { targets } = summary
  const countSubtasks = (field: 'inProgSubtasks' | 'todoSubtasks') =>
    tasks.reduce((total, task) => total + task[field], 0)
  const subDone = summary.subDone
  const subInProg = summary.subInProg ?? countSubtasks('inProgSubtasks')
  const subTodo = summary.subTodo ?? countSubtasks('todoSubtasks')
  const subOnTimeDone = summary.subOnTimeDone ?? summary.taskOnTimeDone
  const subConcurrencyPeak = summary.subConcurrencyPeak ?? flow.peakAgentConcurrency
  const activeSubCount = summary.subTokenActiveCount ?? (subDone + subInProg)
  const delivery = (goal: number, running: number, pending: number) =>
    t('目标 ≥{0} · 进行中 {1} · 待开发 {2}', goal, running, pending)
  const { hasEstimated, totalTokens, inputTokens, outputTokens, cachedTokens, cacheSavedUsd } = tokenBreakdown

  return [
    {
      id: 'subtask_delivery' as DashboardMetricId,
      card: subtaskKpis[0],
      title: t('任务交付'),
      note: delivery(targets.subtaskDelivery, subInProg, subTodo),
      definition: t('按日历任务去重，多会话按主状态计一次。交付按完成时间归期，缺少时间的历史完成记录计入所选时段。当前已完成数不受完成时间限制。'),
      targetConfig: {
        prefix: '≥',
        unit: t('项'),
        step: 1,
        min: 1,
        max: 5000,
        mode: 'single',
        initialA: targets.subtaskDelivery,
        toPatch: (a) => ({ subtaskDelivery: Math.round(a) }),
        resetPatch: { subtaskDelivery: null }
      } satisfies TargetEditorConfig
    },
    {
      id: 'task_ontime' as DashboardMetricId,
      card: taskKpis[1],
      title: t('任务按时率'),
      note: t('目标 ≥{0}% · 按期 {1} / {2}', targets.taskOnTimePct, subOnTimeDone, subDone),
      definition: t('按时率为期内已交付任务中按期完成的占比。截止后有 15 分钟宽限，缺少截止或完成时间时按未超期计算。'),
      targetConfig: {
        prefix: '≥',
        unit: '%',
        step: 1,
        min: 1,
        max: 100,
        mode: 'single',
        initialA: targets.taskOnTimePct,
        toPatch: (a) => ({ taskOnTimePct: Math.round(a) }),
        resetPatch: { taskOnTimePct: null }
      } satisfies TargetEditorConfig
    },
    {
      id: 'subtask_avg_duration' as DashboardMetricId,
      card: subtaskKpis[1],
      title: t('任务平均耗时'),
      note: t('目标 ≤{0}m · {1}h / {2} 项', targets.subtaskAvgMin,
        (summary.subTotalDurMs / 3600000).toFixed(1), summary.subActiveCount),
      definition: t('平均耗时包含 AI 执行、人工等待和反问阻塞，单段等待超过 4 小时不计入。'),
      targetConfig: {
        prefix: '≤',
        unit: t('分钟'),
        step: 1,
        min: 1,
        max: 1440,
        mode: 'single',
        initialA: targets.subtaskAvgMin,
        toPatch: (a) => ({ subtaskAvgMin: Math.round(a) }),
        resetPatch: { subtaskAvgMin: null }
      } satisfies TargetEditorConfig
    },
    {
      id: 'subtask_concurrency' as DashboardMetricId,
      card: subtaskKpis[2],
      title: t('平均并行度'),
      note: t('目标 {0}–{1}× · 峰值 {2}×', targets.subtaskConcurrencyMin, targets.subtaskConcurrencyMax, subConcurrencyPeak),
      definition: t('并行度为各任务活跃时长之和除以至少一个任务活跃的时长（单任务内多会话先合并重叠区间）。'),
      targetConfig: {
        prefix: '',
        unit: '×',
        step: 0.1,
        min: 0.1,
        max: 50,
        mode: 'range',
        initialA: targets.subtaskConcurrencyMin,
        initialB: targets.subtaskConcurrencyMax,
        toPatch: (a, b) => ({
          subtaskConcurrencyMin: Number(a.toFixed(1)),
          subtaskConcurrencyMax: Number((b ?? a).toFixed(1))
        }),
        resetPatch: { subtaskConcurrencyMin: null, subtaskConcurrencyMax: null }
      } satisfies TargetEditorConfig
    },
    {
      id: 'total_tokens' as DashboardMetricId,
      card: tokenKpis[0],
      title: t('总 Token'),
      estimated: hasEstimated,
      note: totalTokens
        ? t('输入 {0} · 输出 {1} · 缓存 {2}', formatTokens(inputTokens), formatTokens(outputTokens), formatTokens(cachedTokens))
        : t('无用量样本'),
      definition: t('按智能体和会话去重，含已取消任务产生的用量。缺少采样时按时段内轮次占比或对话长度估算。'),
      targetConfig: undefined
    },
    {
      id: 'est_cost' as DashboardMetricId,
      card: tokenKpis[1],
      title: t('预估花费'),
      unit: tokenKpis[1].unit,
      costTip: true,
      note: totalTokens || summary.totalCostUsd
        ? t('缓存节省约 ${0}', cacheSavedUsd.toFixed(2)) : t('无用量样本'),
      definition: t('按工具融合单价估算，非账单精确值。基于当前时段各工具 Token 用量与对应单价（含缓存命中折扣）计算，OpenCode 含显式费用时优先使用。'),
      targetConfig: undefined
    },
    {
      id: 'avg_tokens_per_task' as DashboardMetricId,
      card: tokenKpis[2],
      title: t('单任务平均 Token'),
      note: totalTokens && activeSubCount > 0
        ? t('{0} 个活跃任务 · 总消耗 {1}', activeSubCount, formatTokens(totalTokens))
        : t('无用量样本'),
      definition: t('单任务平均 Token 为时段内总 Token 除以活跃任务数（期内交付 + 进行中）。没有活跃任务时不计算平均值。'),
      targetConfig: undefined
    }
  ]
}

export interface MetricCardProps {
  card: DashboardKpiItem
  title: string
  note: string
  accent: string
  isSelected: boolean
  hasData: boolean
  estimated?: boolean
  unit?: string
  costTip?: boolean
  onSelect: () => void
  onOpenDetail: () => void
  onAsk?: () => void
}

export function MetricCard({
  card,
  title,
  note,
  accent,
  isSelected,
  hasData,
  estimated,
  unit,
  costTip,
  onSelect,
  onOpenDetail,
  onAsk
}: MetricCardProps) {
  return (
    <div
      className="dashboard-metric"
      data-active={isSelected ? 'true' : undefined}
      style={{ '--metric-accent': accent } as CSSProperties}
    >
      <button
        type="button"
        className="metric-card-trigger"
        aria-pressed={isSelected}
        title={card.sub}
        onClick={onSelect}
      >
        <span className="metric-caption">
          <span className="metric-title">{title}</span>
          <span className="metric-badges">
            {hasData && card.passed !== null && (
              <span className={`metric-badge border ${
                card.passed
                  ? 'bg-[#ECFDF3] text-[#15803D] border-[#BBF7D0]'
                  : 'bg-[#FFF7ED] text-[#C2410C] border-[#FED7AA]'
              }`}>
                {card.passed ? t('达标') : t('未达标')}
              </span>
            )}
            {estimated && (
              <span className="metric-badge border bg-[#EEF3FF] text-[#245BDB] border-[#D6E2FF]">
                {t('含估算')}
              </span>
            )}
          </span>
        </span>
        <span className="metric-value">
          <span className="inline-flex items-center gap-1">
            <strong>{hasData ? card.bigVal : '—'}</strong>
            {hasData && costTip && <CostEstimateTip inline placement="bottom-center" />}
          </span>
          {hasData && card.deltaText !== '—' && <span>{card.deltaText}</span>}
          {hasData && unit && <span>{unit}</span>}
        </span>
        <span className="metric-note" title={note}>{note}</span>
      </button>

      <span className="metric-hover-actions">
        <button
          type="button"
          className="metric-action-btn"
          title={t('详细')}
          aria-label={`${title} · ${t('详细')}`}
          aria-haspopup="dialog"
          onClick={onOpenDetail}
        >
          <Info className="size-3.5" aria-hidden="true" />
        </button>
        {onAsk && (
          <button
            type="button"
            className="metric-action-btn"
            title={t('带入主会话')}
            aria-label={`${title} · ${t('带入主会话')}`}
            onClick={onAsk}
          >
            <AtSign className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </span>
    </div>
  )
}

export function DashboardMetrics({ snapshot, onAsk, onTargetsUpdated, onToast }: Props) {
  const [selectedMetricId, setSelectedMetricId] = useState<DashboardMetricId>('subtask_delivery')
  const [detailId, setDetailId] = useState<string | null>(null)
  const [inputA, setInputA] = useState('')
  const [inputB, setInputB] = useState('')
  const [saving, setSaving] = useState(false)
  const trackRef = useRef<HTMLDivElement>(null)
  const [canScrollLeft, setCanScrollLeft] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)

  const items = metricItems(snapshot)
  const selectedItem = items.find((item) => item.id === selectedMetricId) ?? items[0]
  const detail = items.find(item => item.card.id === detailId)
  const activeTokenSubCount =
    snapshot.summary.subTokenActiveCount ??
    (snapshot.summary.subDone +
      (snapshot.summary.subInProg ??
        snapshot.tasks.reduce((total, task) => total + task.inProgSubtasks, 0)))

  const syncScrollState = useCallback(() => {
    const el = trackRef.current
    if (!el) return
    setCanScrollLeft(el.scrollLeft > 4)
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4)
  }, [])

  useEffect(() => {
    syncScrollState()
    const el = trackRef.current
    if (!el) return
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncScrollState) : null
    observer?.observe(el)
    el.addEventListener('scroll', syncScrollState, { passive: true })
    return () => {
      observer?.disconnect()
      el.removeEventListener('scroll', syncScrollState)
    }
  }, [syncScrollState, items.length])

  const scrollTrack = (direction: -1 | 1) => {
    const el = trackRef.current
    if (!el) return
    el.scrollBy({ left: direction * el.clientWidth })
  }

  const openDetail = (item: (typeof items)[number]) => {
    setDetailId(item.card.id)
    if (item.targetConfig) {
      setInputA(String(item.targetConfig.initialA))
      setInputB(item.targetConfig.initialB !== undefined ? String(item.targetConfig.initialB) : '')
    } else {
      setInputA('')
      setInputB('')
    }
  }

  const saveTarget = async (patch: DashboardTargetPatch, isReset = false) => {
    if (saving) return
    setSaving(true)
    try {
      await window.api.saveSettings({
        dashboardTargets: { [snapshot.range]: patch }
      })
      onTargetsUpdated?.()
      onToast?.(isReset ? t('已恢复默认目标') : t('目标已更新'), 'success')
      setDetailId(null)
    } catch (err) {
      onToast?.(t('更新目标失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
    } finally {
      setSaving(false)
    }
  }

  const handleSubmitTarget = (cfg: TargetEditorConfig) => {
    const a = Number(inputA)
    if (!Number.isFinite(a) || a < cfg.min || a > cfg.max) {
      onToast?.(t('请输入 {0} 到 {1} 之间的有效数值', cfg.min, cfg.max), 'info')
      return
    }
    if (cfg.mode === 'range') {
      const b = Number(inputB)
      if (!Number.isFinite(b) || b < cfg.min || b > cfg.max) {
        onToast?.(t('请输入 {0} 到 {1} 之间的有效数值', cfg.min, cfg.max), 'info')
        return
      }
      const lo = Math.min(a, b)
      const hi = Math.max(a, b)
      void saveTarget(cfg.toPatch(lo, hi))
      return
    }
    void saveTarget(cfg.toPatch(a))
  }

  return (
    <div className="space-y-3">
      <div className="dashboard-metrics-shell">
        {canScrollLeft && (
          <button
            type="button"
            className="metric-scroll-btn left"
            aria-label={t('向左滚动')}
            onClick={() => scrollTrack(-1)}
          >
            <ChevronLeft className="size-4" />
          </button>
        )}
        <section
          ref={trackRef}
          className="dashboard-metrics"
          aria-label={t('核心指标')}
        >
          {items.map((item) => {
            const { id, card, title, note, estimated, unit } = item
            return (
              <MetricCard
                key={card.id}
                card={card}
                title={title}
                note={note}
                accent={METRIC_ACCENT[id]}
                isSelected={id === selectedItem.id}
                hasData={card.bigVal !== '—'}
                estimated={estimated}
                unit={unit}
                costTip={'costTip' in item && item.costTip}
                onSelect={() => setSelectedMetricId(id)}
                onOpenDetail={() => openDetail(item)}
                onAsk={onAsk ? () => onAsk(card) : undefined}
              />
            )
          })}
        </section>
        {canScrollRight && (
          <button
            type="button"
            className="metric-scroll-btn right"
            aria-label={t('向右滚动')}
            onClick={() => scrollTrack(1)}
          >
            <ChevronRight className="size-4" />
          </button>
        )}
      </div>

      {selectedItem.card.bigVal !== '—' ? (
        <DashboardMetricChart
          snapshot={snapshot}
          metricId={selectedItem.id}
          title={selectedItem.title}
          bigVal={selectedItem.card.bigVal}
          deltaText={selectedItem.card.deltaText}
          accentColor={METRIC_ACCENT[selectedItem.id]}
        />
      ) : (
        <p className="rounded-xl border border-[#E5E7EB] bg-white p-4 text-center text-xs text-text-secondary">
          {selectedItem.title} · {t('暂无趋势数据')}
        </p>
      )}

      {detail && (
        <MetricDialog
          title={detail.title}
          onClose={() => setDetailId(null)}
        >
          <div className="space-y-1">
            <p className="text-[#1F2329] font-medium tabular-nums flex items-center gap-1.5 flex-wrap">
              <span>
                {snapshot.rangeLabel} · {detail.card.bigVal}
              </span>
              {detail.id === 'est_cost' && detail.card.bigVal !== '—' && (
                <CostEstimateTip placement="bottom-start" />
              )}
              <span>
                {snapshot.prevLabel} {detail.card.deltaText}
              </span>
            </p>
            <p className="text-xs text-[#646A73]">{detail.card.sub}</p>
            {detail.id === 'avg_tokens_per_task' &&
              snapshot.tokenBreakdown.totalTokens > 0 &&
              activeTokenSubCount > 0 && (
                <p className="text-xs text-[#646A73] tabular-nums">
                  {t(
                    '输入 {0} · 输出 {1} · 缓存 {2}',
                    formatTokens(Math.round(snapshot.tokenBreakdown.inputTokens / activeTokenSubCount)),
                    formatTokens(Math.round(snapshot.tokenBreakdown.outputTokens / activeTokenSubCount)),
                    formatTokens(Math.round(snapshot.tokenBreakdown.cachedTokens / activeTokenSubCount))
                  )}
                </p>
              )}
          </div>

          <div className="rounded-lg bg-[#FAFBFD] border border-[#EBEDF0] px-3 py-2.5 space-y-1">
            <div className="text-[11px] font-semibold text-[#1F2329]">{t('指标口径')}</div>
            <p className="text-xs text-[#646A73] leading-relaxed">{detail.definition}</p>
          </div>

          {detail.targetConfig && (
            <form
              className="border-t border-[#EBEDF0] pt-3 space-y-2.5"
              onSubmit={(e) => {
                e.preventDefault()
                if (detail.targetConfig) handleSubmitTarget(detail.targetConfig)
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[#1F2329]">
                  {t('任务目标（{0}）', snapshot.rangeLabel)}
                </span>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => detail.targetConfig && void saveTarget(detail.targetConfig.resetPatch, true)}
                  className="inline-flex items-center gap-1 text-[11px] text-[#646A73] hover:text-[#245BDB] cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="size-3" />
                  <span>{t('恢复默认')}</span>
                </button>
              </div>

              <div className="flex items-center gap-2">
                {detail.targetConfig.mode === 'range' ? (
                  <>
                    <div className="flex items-center gap-1.5 flex-1">
                      <span className="text-xs text-[#646A73] shrink-0">{t('下限')}</span>
                      <input
                        type="number"
                        step={detail.targetConfig.step}
                        min={detail.targetConfig.min}
                        max={detail.targetConfig.max}
                        value={inputA}
                        onChange={(e) => setInputA(e.target.value)}
                        aria-label={t('目标下限')}
                        className="h-8 w-full rounded-lg border border-[#DEE0E3] bg-white px-2.5 text-xs text-[#1F2329] tabular-nums outline-none focus:border-[#245BDB]"
                      />
                    </div>
                    <span className="text-xs text-[#8F959E]">–</span>
                    <div className="flex items-center gap-1.5 flex-1">
                      <span className="text-xs text-[#646A73] shrink-0">{t('上限')}</span>
                      <input
                        type="number"
                        step={detail.targetConfig.step}
                        min={detail.targetConfig.min}
                        max={detail.targetConfig.max}
                        value={inputB}
                        onChange={(e) => setInputB(e.target.value)}
                        aria-label={t('目标上限')}
                        className="h-8 w-full rounded-lg border border-[#DEE0E3] bg-white px-2.5 text-xs text-[#1F2329] tabular-nums outline-none focus:border-[#245BDB]"
                      />
                    </div>
                    <span className="text-xs text-[#646A73] shrink-0">{detail.targetConfig.unit}</span>
                  </>
                ) : (
                  <div className="flex items-center gap-2 flex-1">
                    {detail.targetConfig.prefix && (
                      <span className="text-xs font-medium text-[#646A73] shrink-0">
                        {detail.targetConfig.prefix}
                      </span>
                    )}
                    <input
                      type="number"
                      step={detail.targetConfig.step}
                      min={detail.targetConfig.min}
                      max={detail.targetConfig.max}
                      value={inputA}
                      onChange={(e) => setInputA(e.target.value)}
                      aria-label={t('目标数值')}
                      className="h-8 w-28 rounded-lg border border-[#DEE0E3] bg-white px-2.5 text-xs text-[#1F2329] tabular-nums outline-none focus:border-[#245BDB]"
                    />
                    <span className="text-xs text-[#646A73] shrink-0">{detail.targetConfig.unit}</span>
                  </div>
                )}

                <button
                  type="submit"
                  disabled={saving}
                  className="h-8 px-3 rounded-lg bg-[#245BDB] hover:bg-[#1D4ED8] text-white text-xs font-medium cursor-pointer disabled:opacity-50 shrink-0 transition-colors"
                >
                  {t('保存目标')}
                </button>
              </div>
            </form>
          )}
        </MetricDialog>
      )}
    </div>
  )
}

function MetricDialog({ title, wide, onClose, children }: {
  title: string
  wide?: boolean
  onClose: () => void
  children: React.ReactNode
}) {
  return (
    <dialog ref={node => { if (node && !node.open) node.showModal() }}
      onClose={onClose} onClick={event => { if (event.target === event.currentTarget) event.currentTarget.close() }}
      aria-label={title} className={`m-auto ${wide ? 'w-[640px]' : 'w-[460px]'} max-w-[95vw] max-h-[85vh] overflow-y-auto rounded-2xl shadow-xl backdrop:bg-black/20`}>
      <div className="p-5 space-y-3 text-[13px] leading-relaxed text-text-secondary">
        <header className="flex items-center justify-between gap-3 text-text-primary">
          <h2 className="text-base font-semibold">{title}</h2>
          <button type="button" aria-label={t('关闭')} className="cursor-pointer p-1 hover:text-primary" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  )
}

export function MetricHelp({ onClose }: { onClose: () => void }) {
  const sections: ReadonlyArray<{
    heading: string
    items: ReadonlyArray<{ name: string; desc: string }>
  }> = [
    {
      heading: t('核心指标（7 项）'),
      items: [
        {
          name: t('任务交付'),
          desc: t('按日历任务去重，多会话按主状态计一次。交付按完成时间归期，缺少时间的历史完成记录计入所选时段。当前已完成数不受完成时间限制。')
        },
        {
          name: t('任务按时率'),
          desc: t('已交付任务中按期完成的占比（截止后宽限 15 分钟，缺少截止或完成时间按未超期计）。公式：按期交付任务数 ÷ 已交付任务数 × 100%。')
        },
        {
          name: t('任务平均耗时'),
          desc: t('活跃任务的平均端到端耗时，包含 AI 执行、人工等待与反问阻塞（单段离线间隔 > 4 小时自动剔除）。公式：∑(AI 执行 + 人工等待 + 反问阻塞) ÷ 活跃任务数。')
        },
        {
          name: t('平均并行度'),
          desc: t('衡量多任务同时推进的并发效率（单任务内先合并重叠区间，峰值并行度为同时活跃的最高任务数）。公式：∑(各任务活跃时长) ÷ 至少有一个任务活跃的总时长。')
        },
        {
          name: t('总 Token'),
          desc: t('按智能体和会话去重，含已取消任务产生的用量。缺少采样时按时段内轮次占比或对话长度估算。')
        },
        {
          name: t('预估花费'),
          desc: t('基于当前时段各工具 Token 用量与对应单价（含缓存命中折扣）估算的花费。公式：(未命中输入 × 输入单价 + 缓存命中 × 缓存单价 + 输出 × 输出单价) ÷ 10⁶。')
        },
        {
          name: t('单任务平均 Token'),
          desc: t('单任务平均 Token 为时段内总 Token 除以活跃任务数（期内交付 + 进行中）。没有活跃任务时不计算平均值。')
        }
      ]
    },
    {
      heading: t('标签聚合与仓库产出'),
      items: [
        {
          name: t('标签投入与分布'),
          desc: t('按标签聚合任务完成进度、活跃待处理项（仅统计未完成的报错/反问、超期与待验收任务，已完成项不计入警报）、有效耗时与 Token 花费占比。')
        },
        {
          name: t('关联仓库产出'),
          desc: t('按关联的本地 Git 仓库汇总提交数、任务进度与 Token 花费，避免同一仓库提交数在多个标签行重复显示。')
        }
      ]
    },
    {
      heading: t('AI 交互与自动化'),
      items: [
        {
          name: t('人机协作流效率'),
          desc: t('有效 AI 算力占总协作时间的比例（已剔除 > 4 小时隔夜离线间隔）。公式：AI 有效执行 ÷ (AI 有效执行 + 人工 Review 等待 + 反问澄清阻塞) × 100%。')
        },
        {
          name: t('Prompt Cache 命中率'),
          desc: t('缓存读取占总输入的比例，并据此估算缓存节省金额。公式：缓存读取 Token ÷ 总输入 Token × 100%。')
        },
        {
          name: t('人工响应 P50 / 少轮过率'),
          desc: t('人工响应 P50 为智能体回复后人工再次追问的等待时长中位数（剔除 > 4 小时离线间隔）；少轮过率为已完成任务中 ≤ 2 轮且无反问阻塞的占比。')
        },
        {
          name: t('日历定时自动拉起成功率'),
          desc: t('已触发的定时自动化日程中成功创建会话的比例。公式：已创建 ÷ (已创建 + 超15m错过 + 报错) × 100%。')
        },
        {
          name: t('智能体横向评测矩阵'),
          desc: t('按工具汇总会话数、完成率（已完成 ÷ 非回答中会话）、中位单轮耗时、反问率 / 报错率、总 Token 与预估花费（Codex / AGY Client / AGY CLI / Claude / OpenCode / DSH 读取真实用量，缺失时按对话长度估算）。')
        }
      ]
    }
  ]

  return (
    <MetricDialog title={t('指标口径')} wide onClose={onClose}>
      <div className="space-y-4">
        {sections.map((section) => (
          <div key={section.heading} className="space-y-2">
            <div className="text-xs font-semibold text-[#1F2329] pb-1 border-b border-[#EBEDF0]">
              {section.heading}
            </div>
            <ul className="space-y-2 text-xs leading-relaxed text-[#4E5969]">
              {section.items.map((item) => (
                <li key={item.name}>
                  <strong className="font-semibold text-[#1F2329]">{item.name}：</strong>
                  <span>{item.desc}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </MetricDialog>
  )
}
