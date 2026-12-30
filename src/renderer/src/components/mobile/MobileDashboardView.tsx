import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  BarChart3,
  ChevronDown,
  RefreshCw,
  Sparkles,
  Tag,
  X
} from 'lucide-react'
import { DASHBOARD_TOOLS, TOOL_LABELS } from '../../../../shared/agents'
import { formatSubtaskSessionLabel } from '../../../../shared/dashboard-completion'
import { getLocale, t } from '../../../../shared/i18n'
import { UNAVAILABLE_SESSION_LABEL } from '../../../../shared/session-status'
import type {
  DashboardKpiItem,
  DashboardRange,
  DashboardSnapshot,
  DashboardSubtaskRow,
  DashboardSubtaskSession,
  DashboardTaskRow,
  SessionStatus,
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
import { formatDateTimeShort } from '../../utils/gantt-math'
import { STATUS_META } from '../../utils/ui-tokens'
import { TaskMetaBadges } from '../TaskMetaBadges'

export interface MobileDashboardViewProps {
  renderHeader?: (heading?: ReactNode) => ReactNode
  onBack: () => void
  onOpenMainChat?: (draftText?: string) => void
  onSelectSubtask?: (subtask: DashboardSubtaskRow) => void
  isReadOnly?: boolean
}

type MobileDashboardRange = Extract<DashboardRange, 'today' | 'week' | 'month'>
type MobileDashboardDim = 'task' | 'subtask' | 'ai'

const TOOL_OPTIONS: ReadonlyArray<{ value: ToolType | 'all'; label: () => string }> = [
  { value: 'all', label: () => t('全部智能体') },
  ...DASHBOARD_TOOLS.map((value) => ({ value, label: () => TOOL_LABELS[value] }))
]

const SUBTASK_STATUS_ORDER: readonly SessionStatus[] = [
  'questioning',
  'error',
  'answered',
  'answering',
  'unlinked',
  'completed',
  'cancelled'
]

function taskGroupLabel(name: string): string {
  return name || t('无标签')
}

function subtaskStatusLabel(session: DashboardSubtaskSession): string {
  return session.bindingSource === 'unavailable' && session.status === 'unlinked'
    ? t(UNAVAILABLE_SESSION_LABEL)
    : STATUS_META[session.status].label
}

function periodLabel(start: number, end: number): string {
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

function MobileKpiCard({
  title,
  card,
  note,
  estimated,
  unit
}: {
  title: string
  card: DashboardKpiItem | undefined
  note: string
  estimated?: boolean
  unit?: string
}) {
  if (!card) return null
  const deltaClass =
    card.deltaGood === true
      ? 'is-good'
      : card.deltaGood === false
        ? 'is-bad'
        : ''
  return (
    <div className="md-kpi">
      <div className="md-kpi-top">
        <span className="md-kpi-title">{title}</span>
        {card.passed !== null && (
          <span className={`md-kpi-badge ${card.passed ? 'is-pass' : 'is-warn'}`}>
            {card.passed ? t('达标') : t('未达标')}
          </span>
        )}
        {estimated && <span className="md-kpi-est">{t('估')}</span>}
      </div>
      <div className="md-kpi-val">
        <strong>{card.bigVal}</strong>
        {(unit || card.unit) && <span>{unit || card.unit}</span>}
      </div>
      {card.deltaText && <div className={`md-kpi-delta ${deltaClass}`}>{card.deltaText}</div>}
      <div className="md-kpi-note">{note}</div>
    </div>
  )
}

export function MobileDashboardView({
  renderHeader = (heading) => heading,
  onBack,
  onOpenMainChat,
  onSelectSubtask,
  isReadOnly = false
}: MobileDashboardViewProps) {
  const locale = getLocale()
  const [range, setRange] = useState<MobileDashboardRange>('today')
  const [dim, setDim] = useState<MobileDashboardDim>('task')
  const [statusFilter, setStatusFilter] = useState<DashboardSubtaskStatusFilter>('open')
  const [selectedTaskGroup, setSelectedTaskGroup] = useState<string | null>(null)
  const [toolFilter, setToolFilter] = useState<ToolType | 'all'>('all')
  const [data, setData] = useState<DashboardSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const requestId = useRef(0)

  const loadSnapshot = useCallback(async () => {
    const id = ++requestId.current
    setLoading(true)
    try {
      const next = await window.api.getDashboardSnapshot({
        range,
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
  }, [range, selectedTaskGroup, toolFilter])

  useEffect(() => {
    void loadSnapshot()
    return () => {
      requestId.current++
    }
  }, [loadSnapshot, locale])

  const snapshot = useMemo(
    () => (data ? scopeDashboard(data, selectedTaskGroup) : null),
    [data, selectedTaskGroup]
  )

  const candidates = useMemo(
    () =>
      [...(data?.tasks ?? [])].sort((a, b) => {
        if (Boolean(a.name) !== Boolean(b.name)) return a.name ? -1 : 1
        return (
          b.totalSubtasks - a.totalSubtasks ||
          b.totalTokens - a.totalTokens ||
          a.name.localeCompare(b.name, locale)
        )
      }),
    [data?.tasks, locale]
  )

  const filteredSubtasks = useMemo(
    () => (snapshot && dim === 'subtask' ? filterDashboardSubtasks(snapshot, statusFilter) : []),
    [dim, snapshot, statusFilter]
  )

  const distribution = useMemo(() => {
    if (!snapshot) return []
    const counts = new Map<SessionStatus, number>()
    for (const row of snapshot.subtasks) {
      counts.set(row.status, (counts.get(row.status) ?? 0) + 1)
    }
    return SUBTASK_STATUS_ORDER.map((status) => ({
      status,
      label: STATUS_META[status].label,
      color: STATUS_META[status].text,
      count: counts.get(status) ?? 0
    }))
  }, [snapshot, locale])

  const sortedAgents = useMemo(
    () =>
      [...(snapshot?.agents ?? [])].sort(
        (a, b) => b.sessions - a.sessions || b.totalTokens - a.totalTokens
      ),
    [snapshot?.agents]
  )

  const activeAgentCount = useMemo(
    () => (snapshot?.agents ?? []).filter((a) => a.sessions > 0).length,
    [snapshot?.agents]
  )

  const selectedLabel = selectedTaskGroup === null ? t('全部标签') : taskGroupLabel(selectedTaskGroup)
  const overdueCount = useMemo(
    () => (snapshot?.subtasks ?? []).filter(isOpenOverdue).length,
    [snapshot?.subtasks]
  )

  const countSubtasks = (field: 'inProgSubtasks' | 'todoSubtasks') =>
    (snapshot?.tasks ?? []).reduce((total, task) => total + task[field], 0)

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
            <span className="truncate">{taskGroupLabel(task.name)}</span>
          </span>
          <span className={`md-tag-done ${allDone ? 'is-done' : ''}`}>
            {task.doneSubtasks}/{task.totalSubtasks}
          </span>
        </div>
        <div className="md-progress">
          <span className={allDone ? 'is-done' : ''} style={{ width: `${pct}%` }} />
        </div>
        <div className="md-tag-meta">
          <div className="md-pill-row">
            {blocked > 0 && <span className="md-pill is-danger">{t('报错/反问 {0}', blocked)}</span>}
            {overdue > 0 && <span className="md-pill is-warn">{t('超期 {0}', overdue)}</span>}
            {review > 0 && (
              <span className="md-pill is-amber">
                {STATUS_META.answered.label} {review}
              </span>
            )}
            {blocked === 0 && overdue === 0 && review === 0 && (
              <span className="md-muted">{allDone ? t('已全部完成') : t('无阻塞')}</span>
            )}
          </div>
          <span className="md-nums">
            {activeMs > 0 ? formatHours(activeMs) : '—'}
            {task.totalTokens > 0
              ? ` · ${formatTokens(task.totalTokens)} · ${formatCost(task.estimatedCostUsd)}`
              : ''}
          </span>
        </div>
      </button>
    )
  }

  return (
    <>
      {renderHeader(
        <div className="conversation-heading" data-mobile-dashboard-header="">
          <button type="button" className="square" onClick={onBack} aria-label={t('返回')}>
            <ArrowLeft size={20} />
          </button>
          <div className="conversation-title">
            <strong className="text-base inline-flex items-center gap-1.5">
              <BarChart3 size={16} style={{ color: 'var(--m-primary)' }} />
              {t('效能看板')}
            </strong>
            <span className="conversation-meta tabular-nums">
              {snapshot
                ? `${periodLabel(snapshot.startAt, snapshot.endAt)} · ${snapshot.prevLabel}`
                : t('交付、流效率、Token 与花费')}
            </span>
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
        className="mw mobile-dashboard flex-1 min-h-0 mobile-scroll-y pb-6"
        data-mobile-dashboard=""
      >
        {/* Period & Filter Controls */}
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
          </div>

          <div className="md-select-row">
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
                    {taskGroupLabel(task.name)} ({task.totalSubtasks})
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
                {TOOL_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label()}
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

        {/* Error banner */}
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

        {/* Loading skeleton */}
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
        ) : snapshot ? (
          <>
            {/* Core KPI Cards */}
            <section className="sectionwrap">
              <div className="md-kpi-grid">
                <MobileKpiCard
                  title={t('任务交付')}
                  card={snapshot.subtaskKpis[0]}
                  note={t(
                    '目标 ≥{0} · 进行中 {1} · 待开发 {2}',
                    snapshot.summary.targets.subtaskDelivery,
                    snapshot.summary.subInProg ?? countSubtasks('inProgSubtasks'),
                    snapshot.summary.subTodo ?? countSubtasks('todoSubtasks')
                  )}
                />
                <MobileKpiCard
                  title={t('任务按时率')}
                  card={snapshot.taskKpis[1]}
                  note={t(
                    '目标 ≥{0}% · 按期 {1} / {2}',
                    snapshot.summary.targets.taskOnTimePct,
                    snapshot.summary.subOnTimeDone ?? snapshot.summary.taskOnTimeDone,
                    snapshot.summary.subDone
                  )}
                />
                <MobileKpiCard
                  title={t('任务平均耗时')}
                  card={snapshot.subtaskKpis[1]}
                  note={t(
                    '目标 ≤{0}m · {1}h / {2} 项',
                    snapshot.summary.targets.subtaskAvgMin,
                    (snapshot.summary.subTotalDurMs / 3600000).toFixed(1),
                    snapshot.summary.subActiveCount
                  )}
                />
                <MobileKpiCard
                  title={t('平均并行度')}
                  card={snapshot.subtaskKpis[2]}
                  note={t(
                    '目标 {0}–{1}× · 峰值 {2}×',
                    snapshot.summary.targets.subtaskConcurrencyMin,
                    snapshot.summary.targets.subtaskConcurrencyMax,
                    snapshot.summary.subConcurrencyPeak ?? snapshot.flow.peakAgentConcurrency
                  )}
                />
                <MobileKpiCard
                  title={t('总 Token')}
                  card={snapshot.tokenKpis[0]}
                  estimated={snapshot.tokenBreakdown.hasEstimated}
                  note={
                    snapshot.tokenBreakdown.totalTokens
                      ? t(
                          '输入 {0} · 输出 {1} · 缓存 {2}',
                          formatTokens(snapshot.tokenBreakdown.inputTokens),
                          formatTokens(snapshot.tokenBreakdown.outputTokens),
                          formatTokens(snapshot.tokenBreakdown.cachedTokens)
                        )
                      : t('无用量样本')
                  }
                />
                <MobileKpiCard
                  title={t('预估花费')}
                  card={snapshot.tokenKpis[1]}
                  unit={snapshot.tokenKpis[1]?.unit}
                  note={
                    snapshot.tokenBreakdown.totalTokens || snapshot.summary.totalCostUsd
                      ? t('缓存节省约 ${0}', snapshot.tokenBreakdown.cacheSavedUsd.toFixed(2))
                      : t('无用量样本')
                  }
                />
              </div>
            </section>

            {/* Human-AI Flow Breakdown */}
            <section className="sectionwrap mt-3">
              <div className="md-card space-y-2.5">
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
                      <Sparkles size={13} />
                      <span>{t('去主会话诊断')}</span>
                    </button>
                  )}
                </div>

                {(() => {
                  const totalMs = snapshot.flow.aiMs + snapshot.flow.waitMs + snapshot.flow.askMs
                  if (!totalMs) {
                    return (
                      <p className="text-xs py-2 text-center" style={{ color: 'var(--sub)' }}>
                        {t('暂无协作时长记录')}
                      </p>
                    )
                  }
                  const slices = [
                    {
                      key: 'ai',
                      label: t('AI 有效执行'),
                      ms: snapshot.flow.aiMs,
                      pct: Math.round((snapshot.flow.aiMs / totalMs) * 100),
                      color: '#3370FF'
                    },
                    {
                      key: 'wait',
                      label: t('人工 Review 等待'),
                      ms: snapshot.flow.waitMs,
                      pct: Math.round((snapshot.flow.waitMs / totalMs) * 100),
                      color: '#EAB308'
                    },
                    {
                      key: 'ask',
                      label: t('反问澄清阻塞'),
                      ms: snapshot.flow.askMs,
                      pct: Math.round((snapshot.flow.askMs / totalMs) * 100),
                      color: '#E53935'
                    }
                  ]
                  return (
                    <>
                      <div className="md-flow-bar">
                        {slices.map((s) =>
                          s.ms > 0 ? (
                            <span
                              key={s.key}
                              style={{ flexGrow: s.ms, backgroundColor: s.color }}
                              title={`${s.label}: ${formatHours(s.ms)} (${s.pct}%)`}
                            />
                          ) : null
                        )}
                      </div>
                      <div className="md-flow-legend">
                        {slices.map((s) => (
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
                  )
                })()}
              </div>
            </section>

            {/* Dimension Switcher */}
            <div className="divider mt-3" />
            <section className="sectionwrap pt-2">
              <div className="views" data-mobile-dashboard-dim="">
                {(
                  [
                    ['task', `${t('按标签')} (${snapshot.tasks.length})`],
                    ['subtask', `${t('任务')} (${snapshot.subtasks.length})`],
                    ['ai', `${t('AI 交互')} (${activeAgentCount})`]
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

              {/* Dimension 1: By Tag */}
              {dim === 'task' && (
                <div className="space-y-2 mt-3" data-mobile-dashboard-tags="">
                  {snapshot.tasks.length === 0 ? (
                    <p className="empty">{t('当前范围暂无标签统计')}</p>
                  ) : (
                    snapshot.tasks.map(renderTagCard)
                  )}
                </div>
              )}

              {/* Dimension 2: Subtasks */}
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
                    {overdueCount > 0 && (
                      <button
                        type="button"
                        aria-pressed={statusFilter === 'overdue'}
                        onClick={() => setStatusFilter('overdue')}
                      >
                        {t('超期未完成')} {overdueCount}
                      </button>
                    )}
                    {distribution
                      .filter((d) => d.count > 0)
                      .map((d) => (
                        <button
                          key={d.status}
                          type="button"
                          aria-pressed={statusFilter === d.status}
                          onClick={() =>
                            setStatusFilter(statusFilter === d.status ? 'all' : d.status)
                          }
                        >
                          <i style={{ backgroundColor: d.color }} />
                          {d.label} {d.count}
                        </button>
                      ))}
                  </div>

                  {filteredSubtasks.length === 0 ? (
                    <p className="empty">{t('当前筛选范围内没有任务')}</p>
                  ) : (
                    <div className="space-y-2">
                      {filteredSubtasks.map((s) => {
                        const display = resolveSubtaskDisplay(s, statusFilter)
                        const primaryLabel = formatSubtaskSessionLabel(
                          display.primary,
                          display.visibleSessions
                        )
                        const st = STATUS_META[display.primary.status]
                        const riskText =
                          s.overdueMs > 0
                            ? s.status === 'completed'
                              ? t('逾期交付 {0}', formatDurationCompact(s.overdueMs))
                              : t('超期 {0}', formatDurationCompact(s.overdueMs))
                            : s.turns >= 8
                              ? t('高轮次 {0} 轮', s.turns)
                              : s.waitMs + s.askMs > 0
                                ? t('累计等待 {0}', formatDurationCompact(s.waitMs + s.askMs))
                                : null
                        return (
                          <button
                            key={s.taskKey}
                            type="button"
                            onClick={() => onSelectSubtask?.(display.jumpTarget)}
                            className="md-card md-subtask-card"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <TaskMetaBadges priority={s.priority} showSource={false} size="xs" />
                                <span className="font-semibold text-[14px] truncate" style={{ color: 'var(--ink)' }}>
                                  {s.title}
                                </span>
                              </div>
                              <span
                                className="inline-flex items-center gap-1 text-[11px] font-medium shrink-0"
                                style={{ color: st.text }}
                              >
                                <span
                                  aria-hidden="true"
                                  className="size-1.5 rounded-full"
                                  style={{ backgroundColor: st.text }}
                                />
                                {subtaskStatusLabel(display.primary)}
                              </span>
                            </div>
                            <div className="text-[12px] truncate" style={{ color: 'var(--sub)' }}>
                              {display.isMultiSession
                                ? `${taskGroupLabel(s.taskGroupName)} · ${t('共 {0} 条会话', display.visibleSessions.length)}`
                                : `${taskGroupLabel(s.taskGroupName)} · ${primaryLabel}`}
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
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Dimension 3: AI Agents & Quality */}
              {dim === 'ai' && (
                <div className="space-y-2.5 mt-3" data-mobile-dashboard-ai="">
                  <div className="grid grid-cols-2 gap-2">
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

                  {sortedAgents.filter((a) => a.sessions > 0).length === 0 ? (
                    <p className="empty">{t('当前范围暂无活跃智能体')}</p>
                  ) : (
                    sortedAgents
                      .filter((a) => a.sessions > 0)
                      .map((agent) => (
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
    </>
  )
}
