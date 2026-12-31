import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  BarChart3,
  CalendarRange,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  RefreshCw,
  Tag,
  X
} from 'lucide-react'
import { formatSubtaskSessionLabel } from '../../../../shared/dashboard-completion'
import { MAX_CUSTOM_RANGE_DAYS, rollingDays } from '../../../../shared/day-range'
import { getLocale, t } from '../../../../shared/i18n'
import type {
  DashboardKpiItem,
  DashboardRange,
  DashboardSnapshot,
  DashboardSubtaskRow,
  DashboardTaskRow,
  DeterministicBriefing,
  GanttRow,
  ToolType
} from '../../../../shared/types'
import {
  formatCost,
  formatDurationCompact,
  formatFlowEfficiency,
  formatHours,
  formatTokens
} from '../../utils/dashboard-format'
import { buildKpiDiagnosisPrompt, scopeDashboard } from '../../utils/dashboard-review'
import {
  filterDashboardSubtasks,
  isOpenOverdue,
  resolveSubtaskDisplay,
  type DashboardSubtaskStatusFilter
} from '../../utils/dashboard-subtasks'
import {
  buildDashboardFlowSlices,
  buildDashboardKpiNotes,
  buildDashboardStatusDistribution,
  DASHBOARD_TOOL_OPTIONS,
  dashboardSubtaskStatusLabel,
  dashboardTaskGroupLabel,
  formatDashboardPeriodLabel,
  formatDashboardSubtaskRisk,
  MOBILE_DASHBOARD_STATUS_ORDER,
  sortDashboardTagCandidates
} from '../../utils/dashboard-view-model'
import { formatDateTimeShort } from '../../utils/gantt-math'
import { toDateValue } from '../../utils/local-datetime'
import { customTimeWindow, draftFor, parseDraft, type TimeRange } from '../../utils/time-range'
import { STATUS_META } from '../../utils/ui-tokens'
import { TaskMetaBadges } from '../TaskMetaBadges'
import type { BriefingPeriod } from '../../hooks/useChiefOfStaff'
import { BriefingControls } from '../BriefingCard'
import { MobileBottomSheet } from './MobileBottomSheet'
import { MobileDashboardReview } from './MobileDashboardReview'
import { taskStyles } from './mobile-tasks'

export type MobileDashboardSection = 'overview' | 'briefing'

export interface MobileDashboardViewProps {
  toolbar?: ReactNode
  refreshNonce?: number
  nowMs?: number
  boardRows?: GanttRow[]
  briefing?: DeterministicBriefing | null
  briefingPeriod?: BriefingPeriod
  onBriefingPeriodChange?: (period: BriefingPeriod) => void
  briefingOpen?: boolean
  onToggleBriefing?: () => void
  onOpenMemoryGovernance?: () => void
  memoryPendingCount?: number
  renderHeader?: (heading?: ReactNode) => ReactNode
  onBack?: () => void
  onOpenMainChat?: (draftText?: string) => void
  onSelectSubtask?: (subtask: DashboardSubtaskRow) => void
  onSelectRow?: (row: GanttRow) => void
  onToggleSubtaskCompletion?: (
    subtask: DashboardSubtaskRow,
    statusFilter: DashboardSubtaskStatusFilter
  ) => Promise<boolean> | void
  pendingCompletionKey?: string | null
  isReadOnly?: boolean
}

type MobileDashboardDim = 'task' | 'subtask' | 'ai'

const CUSTOM_RANGE_PRESETS = [
  { label: () => t('近 3 天'), days: 3 },
  { label: () => t('近 7 天'), days: 7 },
  { label: () => t('近 14 天'), days: 14 },
  { label: () => t('近 30 天'), days: 30 }
] as const

function MobileKpiCard({
  title,
  card,
  note,
  estimated
}: {
  title: string
  card: DashboardKpiItem | undefined
  note: string
  estimated?: boolean
}) {
  if (!card) return null
  const hasData = card.bigVal !== '—'
  const deltaClass =
    hasData && card.deltaGood === true
      ? 'is-good'
      : hasData && card.deltaGood === false
        ? 'is-bad'
        : ''
  return (
    <div className="md-kpi">
      <div className="md-kpi-top">
        <span className="md-kpi-title">{title}</span>
        {hasData && card.passed !== null && (
          <span className={`md-kpi-badge ${card.passed ? 'is-pass' : 'is-warn'}`}>
            {card.passed ? t('达标') : t('未达标')}
          </span>
        )}
        {hasData && estimated && <span className="md-kpi-est">{t('估')}</span>}
      </div>
      <div className="md-kpi-val">
        <strong>{card.bigVal}</strong>
        {hasData && card.unit && <span>{card.unit}</span>}
      </div>
      {hasData && card.deltaText && card.deltaText !== '—' && (
        <div className={`md-kpi-delta ${deltaClass}`}>{card.deltaText}</div>
      )}
      <div className="md-kpi-note">{note}</div>
    </div>
  )
}

function DashboardBriefing({
  briefing,
  briefingPeriod = 'morning',
  onBriefingPeriodChange,
  briefingOpen,
  onToggleBriefing,
  onOpenMainChat,
  onOpenMemoryGovernance,
  memoryPendingCount = 0
}: MobileDashboardViewProps) {
  if (!briefing) return null
  const { waitingCount, activeConcurrency } = briefing.metrics
  return (
    <section className="sectionwrap briefing" data-mobile-cos-briefing="">
      <h2>
        <button type="button" className="briefing-toggle" onClick={onToggleBriefing} aria-expanded={briefingOpen}>
          {briefing.kind === 'weekly' ? t('幕僚长周报') : t('幕僚长今日简报')}
          {!briefingOpen && <small>{t('{0} 项待处理', waitingCount)}</small>}
          <ChevronDown size={16} />
        </button>
      </h2>
      {briefingOpen && (
        <>
          <div className="briefing-metrics">
            {onBriefingPeriodChange && (
              <BriefingControls briefing={briefing} period={briefingPeriod} onChange={onBriefingPeriodChange} />
            )}
            <span>{t('并发 {0}', activeConcurrency)}</span>
          </div>
          <p className="briefing-headline">{briefing.headline}</p>
          {briefing.topActions.length > 0 && (
            <ol className="briefing-list">
              {briefing.topActions.slice(0, 3).map((action) => (
                <li key={action.targetKey}>
                  <div>{action.title}</div>
                  <div>{action.reason}</div>
                </li>
              ))}
            </ol>
          )}
          <div className="briefing-actions">
            {onOpenMainChat && (
              <button type="button" data-mobile-briefing-chat="" className="link" onClick={() => onOpenMainChat()}>
                {t('进入主会话')}
                <ChevronRight size={14} />
              </button>
            )}
            {onOpenMemoryGovernance && (
              <button type="button" data-mobile-briefing-memory="" className="more" onClick={onOpenMemoryGovernance}>
                {t('记忆治理')}
                {memoryPendingCount > 0 ? ` · ${memoryPendingCount}` : ''}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  )
}

export function MobileDashboardView(props: MobileDashboardViewProps) {
  const {
    toolbar,
    refreshNonce = 0,
    nowMs,
    boardRows = [],
    renderHeader = (heading) => heading,
    onBack,
    onOpenMainChat,
    onSelectSubtask,
    onSelectRow,
    onToggleSubtaskCompletion,
    pendingCompletionKey = null,
    isReadOnly = false
  } = props
  const locale = getLocale()
  const [range, setRange] = useState<DashboardRange>('today')
  const [customRange, setCustomRange] = useState<TimeRange>(() =>
    rollingDays(7, -6, nowMs ?? Date.now())
  )
  const [customSheetOpen, setCustomSheetOpen] = useState(false)
  const [customDraft, setCustomDraft] = useState(() =>
    draftFor(rollingDays(7, -6, nowMs ?? Date.now()))
  )
  const [dim, setDim] = useState<MobileDashboardDim>('task')
  const [statusFilter, setStatusFilter] = useState<DashboardSubtaskStatusFilter>('open')
  const [selectedTaskGroup, setSelectedTaskGroup] = useState<string | null>(null)
  const [toolFilter, setToolFilter] = useState<ToolType | 'all'>('all')
  const [data, setData] = useState<DashboardSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const requestId = useRef(0)
  const lastRefreshNonce = useRef(refreshNonce)

  const loadSnapshot = useCallback(async () => {
    const id = ++requestId.current
    setLoading(true)
    try {
      const next = await window.api.getDashboardSnapshot({
        range,
        ...(range === 'custom'
          ? {
              customStartAt: customRange.rangeStart,
              customEndAt: customRange.rangeEnd - 1
            }
          : {}),
        taskGroupName: selectedTaskGroup,
        tool: toolFilter === 'all' ? null : toolFilter
      })
      if (id === requestId.current) {
        setData(next)
        setError(null)
      }
    } catch (err) {
      if (id === requestId.current) {
        setError(err instanceof Error && err.message ? err.message : t('加载效能看板数据失败'))
      }
    } finally {
      if (id === requestId.current) setLoading(false)
    }
  }, [range, customRange, selectedTaskGroup, toolFilter])

  const openCustomRangeSheet = () => {
    setCustomDraft(draftFor(customRange))
    setCustomSheetOpen(true)
  }

  const applyCustomRange = (next: TimeRange) => {
    setCustomSheetOpen(false)
    if (
      range === 'custom' &&
      next.rangeStart === customRange.rangeStart &&
      next.rangeEnd === customRange.rangeEnd
    ) {
      return
    }
    setCustomRange(next)
    setRange('custom')
    setSelectedTaskGroup(null)
  }

  const todayDateStr = toDateValue(nowMs ?? Date.now())
  const parsedCustom = parseDraft(customDraft, customRange)
  const customDays = parsedCustom.range
    ? Math.round((parsedCustom.range.rangeEnd - parsedCustom.range.rangeStart) / 86_400_000)
    : 0
  let customRangeError: string | null = null
  if (!parsedCustom.range) {
    const incomplete = !customDraft.start || !customDraft.end
    if (!incomplete && customDraft.start > customDraft.end) {
      customRangeError = t('结束日期不能早于开始日期')
    } else {
      customRangeError = t('请输入有效的日期和时间')
    }
  } else if (customDays > MAX_CUSTOM_RANGE_DAYS) {
    customRangeError = t('时间跨度最长支持 1 个月（{0} 天）', MAX_CUSTOM_RANGE_DAYS)
  } else if (customDraft.end > todayDateStr) {
    customRangeError = t('统计日期不能晚于今天')
  }
  const customLabel = useMemo(() => customTimeWindow(customRange).label, [customRange, locale])

  // Clear stale snapshot on filter/range changes while preserving data on manual refresh.
  useLayoutEffect(() => {
    setData(null)
    setError(null)
    setLoading(true)
    setStatusFilter('open')
  }, [loadSnapshot])

  useLayoutEffect(() => {
    void loadSnapshot()
    return () => {
      requestId.current++
    }
  }, [loadSnapshot, locale])

  useEffect(() => {
    if (refreshNonce === lastRefreshNonce.current) return
    lastRefreshNonce.current = refreshNonce
    void loadSnapshot()
  }, [refreshNonce, loadSnapshot])

  const snapshot = useMemo(
    () => (data ? scopeDashboard(data, selectedTaskGroup) : null),
    [data, selectedTaskGroup]
  )

  const candidates = useMemo(
    () => sortDashboardTagCandidates(data?.tasks, locale),
    [data?.tasks, locale]
  )

  const filteredSubtasks = useMemo(
    () => (snapshot && dim === 'subtask' ? filterDashboardSubtasks(snapshot, statusFilter) : []),
    [dim, snapshot, statusFilter]
  )

  const distribution = useMemo(
    () => buildDashboardStatusDistribution(snapshot?.subtasks, MOBILE_DASHBOARD_STATUS_ORDER),
    [snapshot?.subtasks, locale]
  )

  const activeAgents = useMemo(
    () =>
      [...(snapshot?.agents ?? [])]
        .filter((a) => a.sessions > 0)
        .sort((a, b) => b.sessions - a.sessions || b.totalTokens - a.totalTokens),
    [snapshot?.agents]
  )

  const overdueCount = useMemo(
    () => (snapshot?.subtasks ?? []).filter(isOpenOverdue).length,
    [snapshot?.subtasks]
  )

  const kpiNotes = useMemo(
    () => (snapshot ? buildDashboardKpiNotes(snapshot) : null),
    [snapshot, locale]
  )

  const flowView = useMemo(
    () => (snapshot ? buildDashboardFlowSlices(snapshot.flow) : null),
    [snapshot, locale]
  )

  const selectedLabel =
    selectedTaskGroup === null ? t('全部标签') : dashboardTaskGroupLabel(selectedTaskGroup)

  const renderTagCard = (task: DashboardTaskRow) => {
    const allDone = task.totalSubtasks > 0 && task.doneSubtasks === task.totalSubtasks
    const pct = task.totalSubtasks > 0 ? Math.round((task.doneSubtasks / task.totalSubtasks) * 100) : 0
    const blocked = task.activeBlockedCount ?? 0
    const overdue = task.activeOverdueCount ?? 0
    const review = task.activeReviewCount ?? 0
    const activeMs = task.actualSpanMs > 0 ? task.actualSpanMs : task.actualAiMs
    const isSelected = selectedTaskGroup === task.name
    return (
      <button
        key={task.id || task.name}
        type="button"
        aria-pressed={isSelected}
        onClick={() => setSelectedTaskGroup(isSelected ? null : task.name)}
        className={`md-card md-tag-card ${isSelected ? 'is-selected' : ''}`}
      >
        <div className="md-tag-top">
          <span className="md-tag-name">
            <Tag size={14} />
            <span className="break-words min-w-0">{dashboardTaskGroupLabel(task.name)}</span>
          </span>
          <span className={`md-tag-done ${allDone ? 'is-done' : ''}`}>
            {task.doneSubtasks}/{task.totalSubtasks}
          </span>
        </div>
        <div className="md-progress">
          <span className={allDone ? 'is-done' : ''} style={{ width: `${pct}%` }} />
        </div>
        <div className="md-tag-meta">
          <div className="flex flex-wrap gap-1.5 items-center">
            {blocked > 0 && <span className="md-pill is-danger">{t('报错/反问 {0}', blocked)}</span>}
            {overdue > 0 && <span className="md-pill is-warn">{t('超期 {0}', overdue)}</span>}
            {review > 0 && (
              <span className="md-pill is-warn">
                {STATUS_META.answered.label} {review}
              </span>
            )}
            {blocked === 0 && overdue === 0 && review === 0 && (
              <span className="text-[11.5px]" style={{ color: 'var(--sub)' }}>
                {allDone ? t('已全部完成') : t('无阻塞')}
              </span>
            )}
          </div>
          <span className="text-[11.5px] tabular-nums" style={{ color: 'var(--sub)' }}>
            {activeMs > 0 ? formatHours(activeMs) : '—'}
            {task.totalTokens > 0
              ? ` · ${formatTokens(task.totalTokens)} · ${formatCost(task.estimatedCostUsd)}`
              : ''}
          </span>
        </div>
      </button>
    )
  }

  const periodSummary = snapshot
    ? `${formatDashboardPeriodLabel(snapshot.startAt, snapshot.endAt)} · ${snapshot.prevLabel}`
    : range === 'custom'
      ? customLabel
      : t('交付、流效率、Token 与花费')

  return (
    <>
      {onBack &&
        renderHeader(
          <div className="conversation-heading" data-mobile-dashboard-header="">
            <button type="button" className="square" onClick={onBack} aria-label={t('返回')}>
              <ArrowLeft size={20} />
            </button>
            <div className="conversation-title">
              <strong className="text-base inline-flex items-center gap-1.5">
                <BarChart3 size={16} style={{ color: 'var(--m-primary)' }} />
                {t('效能看板')}
              </strong>
              <span className="conversation-meta tabular-nums">{periodSummary}</span>
            </div>
            <button
              type="button"
              className="square"
              disabled={loading}
              onClick={() => void loadSnapshot()}
              aria-label={t('刷新指标')}
            >
              <RefreshCw size={18} className={loading ? 'animate-spin' : ''} />
            </button>
          </div>
        )}

      <div
        className="mw mobile-dashboard relative flex-1 min-h-0 mobile-scroll-y pb-6"
        data-mobile-dashboard=""
      >
        {snapshot && loading && (
          <div
            className="mobile-loading-bar"
            role="progressbar"
            aria-label={t('加载中…')}
            data-mobile-dashboard-loading-bar=""
          />
        )}
        {!onBack && toolbar}
        {!onBack && (
          <div className="sectionwrap md-tab-heading" data-mobile-dashboard-header="">
            <div className="min-w-0 flex-1">
              <strong className="text-base font-semibold inline-flex items-center gap-1.5" style={{ color: 'var(--ink)' }}>
                <BarChart3 size={16} style={{ color: 'var(--m-primary)' }} />
                {t('效能看板')}
              </strong>
              <div className="text-xs tabular-nums truncate mt-0.5" style={{ color: 'var(--sub)' }}>
                {periodSummary}
              </div>
            </div>
            <button
              type="button"
              className="more shrink-0"
              disabled={loading}
              onClick={() => void loadSnapshot()}
              aria-label={t('刷新指标')}
            >
              <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
              {t('刷新指标')}
            </button>
          </div>
        )}
        {/* The briefing covers the whole workspace, independent of KPI filters and loading. */}
        <DashboardBriefing {...props} />
        <div className="md-controls">
          <div className="views" data-mobile-dashboard-range="">
            {(
              [
                ['today', t('今日')],
                ['week', t('本周')],
                ['month', t('本月')]
              ] as const
            ).map(([id, label]) => (
              <button
                type="button"
                key={id}
                data-mobile-dashboard-period={id}
                aria-pressed={range === id}
                onClick={() => {
                  if (id !== range) {
                    setRange(id)
                    setSelectedTaskGroup(null)
                  }
                }}
              >
                {label}
              </button>
            ))}
            <button
              type="button"
              data-mobile-dashboard-period="custom"
              aria-pressed={range === 'custom'}
              aria-haspopup="dialog"
              onClick={openCustomRangeSheet}
            >
              <CalendarRange size={14} />
              <span>{t('自定义')}</span>
            </button>
          </div>
          {range === 'custom' && (
            <button
              type="button"
              data-mobile-dashboard-custom-banner=""
              onClick={openCustomRangeSheet}
              className="md-custom-pill"
            >
              <CalendarRange size={13} />
              <span className="truncate">{customLabel}</span>
              <ChevronDown size={13} />
            </button>
          )}

          <div className="flex items-center gap-2">
            <label className="md-select">
              <select
                aria-label={t('筛选标签')}
                value={selectedTaskGroup === null ? '' : ':' + selectedTaskGroup}
                onChange={(e) => setSelectedTaskGroup(e.target.value ? e.target.value.slice(1) : null)}
              >
                <option value="">{t('全部标签')}</option>
                {selectedTaskGroup !== null &&
                  !candidates.some((task) => task.name === selectedTaskGroup) && (
                    <option value={':' + selectedTaskGroup}>{selectedLabel}</option>
                  )}
                {candidates.map((task) => (
                  <option key={task.name} value={':' + task.name}>
                    {dashboardTaskGroupLabel(task.name)} ({task.totalSubtasks})
                  </option>
                ))}
              </select>
              <ChevronDown size={14} />
            </label>

            <label className="md-select">
              <select
                aria-label={t('筛选智能体')}
                value={toolFilter}
                onChange={(e) => setToolFilter(e.target.value as ToolType | 'all')}
              >
                {DASHBOARD_TOOL_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <ChevronDown size={14} />
            </label>

            {selectedTaskGroup !== null && (
              <button
                type="button"
                className="square md-clear-tag"
                aria-label={t('清除标签筛选')}
                onClick={() => setSelectedTaskGroup(null)}
              >
                <X size={16} />
              </button>
            )}
          </div>
        </div>

        {error && (
          <div className="sectionwrap">
            <div role="alert" className="md-error">
              <span className="flex-1 min-w-0 break-words">
                {snapshot && (
                  <b>{t('刷新失败，仍显示 {0} 的数据。', formatDateTimeShort(snapshot.generatedAt))} </b>
                )}
                {error}
              </span>
              <button type="button" disabled={loading} onClick={() => void loadSnapshot()}>
                {t('重试')}
              </button>
            </div>
          </div>
        )}

        {!snapshot && loading ? (
          <div role="status" className="sectionwrap space-y-3 pt-2 animate-pulse">
            <div className="grid grid-cols-2 gap-2.5">
              <div className="h-24 rounded-2xl bg-[var(--m-soft)]" />
              <div className="h-24 rounded-2xl bg-[var(--m-soft)]" />
              <div className="h-24 rounded-2xl bg-[var(--m-soft)]" />
              <div className="h-24 rounded-2xl bg-[var(--m-soft)]" />
            </div>
            <div className="h-28 rounded-2xl bg-[var(--m-soft)]" />
            <div className="h-44 rounded-2xl bg-[var(--m-soft)]" />
            <p className="text-center text-xs text-[var(--sub)]">
              {t('正在聚合多智能体与任务数据...')}
            </p>
          </div>
        ) : snapshot && kpiNotes ? (
          <>
            <section className="sectionwrap mt-2">
              <MobileDashboardReview
                snapshot={snapshot}
                now={nowMs ?? snapshot.generatedAt}
                boardRows={boardRows}
                isReadOnly={isReadOnly}
                onSelectRow={onSelectRow}
                onOpenMainChat={onOpenMainChat}
              />
            </section>

            <section className="sectionwrap">
              <div className="grid grid-cols-2 gap-x-5">
                <MobileKpiCard title={t('任务交付')} card={snapshot.subtaskKpis[0]} note={kpiNotes.delivery} />
                <MobileKpiCard title={t('任务按时率')} card={snapshot.taskKpis[1]} note={kpiNotes.ontime} />
                <MobileKpiCard title={t('任务平均耗时')} card={snapshot.subtaskKpis[1]} note={kpiNotes.avgDuration} />
                <MobileKpiCard title={t('平均并行度')} card={snapshot.subtaskKpis[2]} note={kpiNotes.concurrency} />
                <MobileKpiCard
                  title={t('总 Token')}
                  card={snapshot.tokenKpis[0]}
                  estimated={snapshot.tokenBreakdown.hasEstimated}
                  note={kpiNotes.totalTokens}
                />
                <MobileKpiCard title={t('预估花费')} card={snapshot.tokenKpis[1]} note={kpiNotes.estCost} />
              </div>
            </section>

            <section className="sectionwrap mt-2">
              <div className="md-card space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-sm font-semibold" style={{ color: 'var(--ink)' }}>
                      {t('流效率')} · {formatFlowEfficiency(snapshot.flow)}
                    </div>
                    <div className="text-xs tabular-nums" style={{ color: 'var(--sub)' }}>
                      {t('人工响应 P50 / 少轮过率')}: {formatDurationCompact(snapshot.flow.p50HumanLatencyMs)} ·{' '}
                      {snapshot.summary.subDone ? `${snapshot.flow.lowTurnPassRatePct}%` : '—'}
                    </div>
                  </div>
                  {onOpenMainChat && !isReadOnly && (
                    <button
                      type="button"
                      data-mobile-dashboard-diagnose=""
                      onClick={() => onOpenMainChat(buildKpiDiagnosisPrompt(snapshot))}
                      className="md-chat-btn"
                    >
                      <span>{t('去主会话诊断')}</span>
                    </button>
                  )}
                </div>

                {!flowView?.totalMs ? (
                  <p className="text-xs py-2 text-center" style={{ color: 'var(--sub)' }}>
                    {t('暂无协作时长记录')}
                  </p>
                ) : (
                  <>
                    <div className="md-flow-bar">
                      {flowView.slices.map((s) =>
                        s.ms > 0 ? (
                          <span
                            key={s.key}
                            style={{ flexGrow: s.ms, backgroundColor: s.color }}
                            title={`${s.label}: ${formatHours(s.ms)} (${s.pct}%)`}
                          />
                        ) : null
                      )}
                    </div>
                    <div className="flex flex-col gap-1.5">
                      {flowView.slices.map((s) => (
                        <div key={s.key} className="md-flow-item">
                          <span className="inline-flex items-center gap-1.5 min-w-0">
                            <i style={{ backgroundColor: s.color }} />
                            <span className="truncate">{s.label}</span>
                          </span>
                          <b className="tabular-nums">
                            {formatHours(s.ms)} ({s.pct}%)
                          </b>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            </section>

            <div className="divider mt-3" />
            <section className="sectionwrap pt-2">
              <div className="views" data-mobile-dashboard-dim="">
                {(
                  [
                    ['task', `${t('按标签')} (${snapshot.tasks.length})`],
                    ['subtask', `${t('任务')} (${snapshot.subtasks.length})`],
                    ['ai', `${t('AI 交互')} (${activeAgents.length})`]
                  ] as const
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    data-mobile-dashboard-dim-tab={id}
                    aria-pressed={dim === id}
                    onClick={() => setDim(id)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {dim === 'task' && (
                <div className="mt-1" data-mobile-dashboard-tags="">
                  {snapshot.tasks.length === 0 ? (
                    <p className="empty">{t('当前范围暂无标签统计')}</p>
                  ) : (
                    snapshot.tasks.map(renderTagCard)
                  )}
                </div>
              )}

              {dim === 'subtask' && (
                <div className="space-y-2.5 mt-3" data-mobile-dashboard-subtasks="">
                  <div className="md-chip-strip">
                    <button
                      type="button"
                      aria-pressed={statusFilter === 'open'}
                      onClick={() => setStatusFilter('open')}
                    >
                      {t('仅看未完成')}
                    </button>
                    <button
                      type="button"
                      aria-pressed={statusFilter === 'all'}
                      onClick={() => setStatusFilter('all')}
                    >
                      {t('全部')} {snapshot.subtasks.length}
                    </button>
                    {(overdueCount > 0 || statusFilter === 'overdue') && (
                      <button
                        type="button"
                        aria-pressed={statusFilter === 'overdue'}
                        onClick={() => setStatusFilter('overdue')}
                      >
                        {t('超期未完成')} {overdueCount}
                      </button>
                    )}
                    {distribution
                      .filter((d) => d.count > 0 || statusFilter === d.status)
                      .map((d) => (
                        <button
                          key={d.status}
                          type="button"
                          data-tone={taskStyles[d.status].tone}
                          aria-pressed={statusFilter === d.status}
                          onClick={() =>
                            setStatusFilter(statusFilter === d.status ? 'all' : d.status)
                          }
                        >
                          <i style={{ backgroundColor: 'var(--tone)' }} />
                          {d.label} {d.count}
                        </button>
                      ))}
                  </div>

                  {snapshot.subtasks.length > 0 && (
                    <div className="md-dist-bar" aria-hidden="true">
                      {distribution.map((d) =>
                        d.count > 0 ? (
                          <span
                            key={d.status}
                            data-tone={taskStyles[d.status].tone}
                            style={{ flexGrow: d.count, backgroundColor: 'var(--tone)' }}
                          />
                        ) : null
                      )}
                    </div>
                  )}

                  {filteredSubtasks.length === 0 ? (
                    <p className="empty">{t('当前筛选范围内没有任务')}</p>
                  ) : (
                    <div>
                      {filteredSubtasks.map((s) => {
                        const display = resolveSubtaskDisplay(s, statusFilter)
                        const primaryLabel = formatSubtaskSessionLabel(
                          display.primary,
                          display.visibleSessions
                        )
                        const tone = taskStyles[display.primary.status].tone
                        const riskText = formatDashboardSubtaskRisk(s)
                        const isCompleted = display.primary.status === 'completed'
                        const isUnavailable =
                          display.primary.bindingSource === 'unavailable' &&
                          display.primary.status === 'unlinked'
                        const isPendingComplete =
                          pendingCompletionKey !== null &&
                          (pendingCompletionKey === s.taskKey ||
                            (display.primary.rowId !== null &&
                              pendingCompletionKey === display.primary.rowId))
                        const completeAriaLabel = isUnavailable
                          ? t('已绑定的会话暂不可用，请启用对应智能体或刷新会话')
                          : isCompleted
                            ? t('重新打开任务') + ' · ' + s.title
                            : t('标记完成') + ' · ' + s.title
                        return (
                          <div key={s.taskKey} className="md-card md-subtask-card">
                            {!isReadOnly && onToggleSubtaskCompletion && (
                              <button
                                type="button"
                                data-mobile-subtask-complete={s.taskKey}
                                aria-label={completeAriaLabel}
                                aria-pressed={isCompleted}
                                aria-busy={isPendingComplete}
                                disabled={isUnavailable || pendingCompletionKey !== null}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  void onToggleSubtaskCompletion(s, statusFilter)
                                }}
                                className="mobile-complete-btn"
                              >
                                {isPendingComplete ? (
                                  <Loader2 size={16} className="animate-spin text-[var(--brand)]" />
                                ) : (
                                  <span
                                    className={
                                      'mobile-complete-circle' + (isCompleted ? ' is-done' : '')
                                    }
                                  >
                                    <Check size={12} strokeWidth={3} />
                                  </span>
                                )}
                              </button>
                            )}
                            <button
                              type="button"
                              data-mobile-dashboard-subtask=""
                              onClick={() => onSelectSubtask?.(display.jumpTarget)}
                              className="md-subtask-main"
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <TaskMetaBadges priority={s.priority} showSource={false} size="xs" />
                                  <span
                                    className={`font-medium text-[15px] min-w-0 break-words ${
                                      isCompleted ? 'line-through opacity-70' : ''
                                    }`}
                                    style={{ color: isCompleted ? 'var(--sub)' : 'var(--ink)' }}
                                  >
                                    {s.title}
                                  </span>
                                </div>
                                <span
                                  data-tone={tone}
                                  className="inline-flex items-center gap-1 text-[11px] font-medium shrink-0"
                                  style={{ color: 'var(--tone)' }}
                                >
                                  <span
                                    aria-hidden="true"
                                    className="size-1.5 rounded-full"
                                    style={{ backgroundColor: 'var(--tone)' }}
                                  />
                                  {dashboardSubtaskStatusLabel(display.primary)}
                                </span>
                              </div>
                              <div className="text-[12px] truncate" style={{ color: 'var(--sub)' }}>
                                {display.isMultiSession
                                  ? `${dashboardTaskGroupLabel(s.taskGroupName)} · ${t('共 {0} 条会话', display.visibleSessions.length)}`
                                  : `${dashboardTaskGroupLabel(s.taskGroupName)} · ${primaryLabel}`}
                              </div>
                              <div className="flex items-center justify-between gap-2 text-[11.5px] tabular-nums">
                                <span style={{ color: 'var(--sub)' }}>
                                  {t(
                                    'AI {0} / 等 {1} / {2} 轮',
                                    formatDurationCompact(s.aiMs),
                                    formatDurationCompact(s.waitMs + s.askMs),
                                    s.turns
                                  )}
                                </span>
                                <span style={{ color: 'var(--ink)' }}>
                                  {s.totalTokens > 0
                                    ? `${formatTokens(s.totalTokens)} · ${formatCost(s.estimatedCostUsd)}`
                                    : '—'}
                                </span>
                              </div>
                              {riskText && (
                                <div className="text-[11px] font-medium" style={{ color: 'var(--coral)' }}>
                                  {riskText}
                                </div>
                              )}
                            </button>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {dim === 'ai' && (
                <div className="space-y-2.5 mt-3" data-mobile-dashboard-ai="">
                  <div className="grid grid-cols-2 gap-x-5">
                    <div className="md-mini-stat">
                      <span>{t('Prompt Cache 命中率')}</span>
                      <b className="tabular-nums" style={{ color: 'var(--teal)' }}>
                        {snapshot.tokenBreakdown.inputTokens
                          ? `${snapshot.tokenBreakdown.cacheHitPct}% (${t('省 ${0}', snapshot.tokenBreakdown.cacheSavedUsd.toFixed(2))})`
                          : '—'}
                      </b>
                    </div>
                    <div className="md-mini-stat">
                      <span>{t('日历定时自动拉起成功率')}</span>
                      <b className="tabular-nums" style={{ color: 'var(--ink)' }}>
                        {snapshot.automation.successRatePct !== null
                          ? `${snapshot.automation.successRatePct}%`
                          : t('暂无触发')}
                      </b>
                      <small className="tabular-nums">
                        {t(
                          '已创建 {0} · 超15m错过 {1} · 报错 {2} · 待触发 {3}',
                          snapshot.automation.created,
                          snapshot.automation.missed,
                          snapshot.automation.failed,
                          snapshot.automation.pending
                        )}
                      </small>
                    </div>
                  </div>

                  {activeAgents.length === 0 ? (
                    <p className="empty">{t('当前范围暂无活跃智能体')}</p>
                  ) : (
                    activeAgents.map((agent) => (
                      <div key={agent.tool} className="md-card space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <strong className="text-[14px]" style={{ color: 'var(--ink)' }}>
                            {agent.label}
                          </strong>
                          <span className="text-xs font-semibold tabular-nums" style={{ color: 'var(--teal)' }}>
                            {t('完成率')} {agent.completedRate}%
                          </span>
                        </div>
                        <div className="grid grid-cols-3 gap-1.5 text-[11.5px] tabular-nums">
                          <div>
                            <span className="block text-[10.5px]" style={{ color: 'var(--sub)' }}>
                              {t('会话数')}
                            </span>
                            <b>{agent.sessions}</b>
                          </div>
                          <div>
                            <span className="block text-[10.5px]" style={{ color: 'var(--sub)' }}>
                              {t('中位单轮')}
                            </span>
                            <b>{formatDurationCompact(agent.p50TurnMs)}</b>
                          </div>
                          <div>
                            <span className="block text-[10.5px]" style={{ color: 'var(--sub)' }}>
                              {t('反问 / 报错')}
                            </span>
                            <b>
                              {agent.askRate}% / {agent.errorRate}%
                            </b>
                          </div>
                        </div>
                        <div
                          className="flex items-center justify-between gap-2 pt-1 text-[11.5px] tabular-nums"
                          style={{ borderTop: '1px solid var(--line)', color: 'var(--sub)' }}
                        >
                          <span>
                            {agent.totalTokens > 0
                              ? `${formatTokens(agent.totalTokens)}${agent.tokenEstimated ? ` ${t('估')}` : ''}`
                              : '—'}
                          </span>
                          <span style={{ color: 'var(--ink)' }}>
                            {agent.totalTokens > 0
                              ? `${formatCost(agent.estimatedCostUsd)} ${t('({0}/次)', formatTokens(agent.avgTokensPerSession))}`
                              : '—'}
                          </span>
                        </div>
                        {agent.profile && (
                          <p className="text-[11px]" style={{ color: 'var(--sub)' }}>
                            {agent.profile}
                          </p>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}
            </section>
          </>
        ) : null}
      </div>

      <MobileBottomSheet
        isOpen={customSheetOpen}
        title={t('统计周期')}
        subtitle={t('最长 1 个月 (31 天)')}
        onClose={() => setCustomSheetOpen(false)}
        footer={
          <div className="sheet-actions">
            <button type="button" onClick={() => setCustomSheetOpen(false)}>
              {t('取消')}
            </button>
            <button
              type="button"
              data-mobile-custom-range-apply=""
              disabled={Boolean(customRangeError)}
              className="solid"
              onClick={() => {
                if (parsedCustom.range && !customRangeError) {
                  applyCustomRange(parsedCustom.range)
                }
              }}
            >
              {t('应用')}
            </button>
          </div>
        }
      >
        <div className="mobile-form">
          <div className="md-range-presets">
            {CUSTOM_RANGE_PRESETS.map((preset) => (
              <button
                key={preset.days}
                type="button"
                data-mobile-custom-preset={preset.days}
                onClick={() => applyCustomRange(rollingDays(preset.days, 1 - preset.days, nowMs ?? Date.now()))}
              >
                {preset.label()}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-2.5">
            <label className="form-field">
              {t('开始日期')}
              <input
                type="date"
                data-mobile-custom-start=""
                max={todayDateStr}
                value={customDraft.start}
                onChange={(e) => setCustomDraft((prev) => ({ ...prev, start: e.target.value }))}
              />
            </label>
            <label className="form-field">
              {t('结束日期')}
              <input
                type="date"
                data-mobile-custom-end=""
                max={todayDateStr}
                value={customDraft.end}
                onChange={(e) => setCustomDraft((prev) => ({ ...prev, end: e.target.value }))}
              />
            </label>
          </div>

          {customRangeError ? (
            <p role="alert" className="text-xs font-medium" style={{ color: 'var(--m-danger)' }}>
              {customRangeError}
            </p>
          ) : (
            <p className="text-xs" style={{ color: 'var(--m-text-secondary)' }}>
              {t('已选 {0} 天，自动与前 {1} 天环比', customDays, customDays)}
            </p>
          )}
        </div>
      </MobileBottomSheet>
    </>
  )
}
