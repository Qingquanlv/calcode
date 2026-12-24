import { moveMenuFocus } from '../utils/menu-keyboard'
import { rollingDays } from '../../../shared/day-range'
import { TimeRangePicker } from './TimeRangePicker'
import { customTimeWindow } from '../utils/time-range'
import { getLocale, t } from '../../../shared/i18n'
import { DASHBOARD_TOOLS, TOOL_LABELS } from '../../../shared/agents'
import { UNAVAILABLE_SESSION_LABEL } from '../../../shared/session-status'
import {
  formatSubtaskSessionLabel
} from '../../../shared/dashboard-completion'
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  CircleDot,
  ExternalLink,
  RefreshCw,
  X
} from 'lucide-react'
import type {
  DashboardRange,
  DashboardSnapshot,
  DashboardSubtaskRow,
  DashboardSubtaskSession,
  GanttRow,
  SessionStatus,
  ToolType
} from '../../../shared/types'
import { buildKpiDiagnosisPrompt, scopeDashboard } from '../utils/dashboard-review'
import {
  buildSubtaskJumpTarget,
  filterDashboardSubtasks,
  isOpenOverdue,
  resolveSubtaskDisplay,
  type DashboardSubtaskStatusFilter
} from '../utils/dashboard-subtasks'
import { DashboardTasks } from './DashboardTasks'
import { DashboardMetrics, MetricHelp } from './DashboardMetrics'
import { CostEstimateTip } from './CostEstimateTip'
import { TaskMetaBadges } from './TaskMetaBadges'
import { formatCost, formatDurationCompact, formatFlowEfficiency, formatHours, formatTokens } from '../utils/dashboard-format'
import { formatDateTimeShort } from '../utils/gantt-math'
import { STATUS_META } from '../utils/ui-tokens'
import './DashboardView.css'
import { DashboardInlineReview } from './ReviewDrawer'

export interface DashboardViewProps {
  nowMs?: number
  boardRows?: GanttRow[]
  onJumpToSubtask?: (subtask: DashboardSubtaskRow) => void
  onSelectRow?: (row: GanttRow) => void
  onOpenSettings?: () => void
  onSendToMainChat?: (draftText: string, options?: { ephemeral?: boolean }) => void
  onToast?: (message: string, tone?: 'info' | 'success' | 'error') => void
}

type DashboardDim = 'task' | 'subtask' | 'ai'

const TOOL_OPTIONS: ReadonlyArray<{ value: ToolType | 'all'; label: string }> = [
  { value: 'all', get label() { return t('全部智能体') } },
  ...DASHBOARD_TOOLS.map(value => ({ value, label: TOOL_LABELS[value] }))
]

const SUBTASK_STATUS_ORDER: readonly SessionStatus[] = [
  'completed', 'answering', 'answered', 'questioning', 'error', 'cancelled', 'unlinked'
]

function taskGroupLabel(name: string): string {
  return name || t('无标签')
}

function subtaskStatusLabel(session: DashboardSubtaskSession): string {
  return session.bindingSource === 'unavailable' && session.status === 'unlinked'
    ? t(UNAVAILABLE_SESSION_LABEL)
    : STATUS_META[session.status].label
}

export interface DashboardSubtaskTableProps {
  subtasks: DashboardSubtaskRow[]
  statusFilter?: DashboardSubtaskStatusFilter
  onJumpToSubtask?: (subtask: DashboardSubtaskRow) => void
}

export function DashboardSubtaskTable({
  subtasks,
  statusFilter = 'open',
  onJumpToSubtask
}: DashboardSubtaskTableProps) {
  if (subtasks.length === 0) {
    return (
      <div className="p-6 text-center text-xs text-text-secondary bg-white">
        {t('当前筛选范围内没有任务')}
      </div>
    )
  }

  return (
    <div className="overflow-x-auto bg-white">
      <table className="dashboard-subtasks w-full text-left text-xs border-collapse">
        <thead>
          <tr className="border-b border-[#EBEDF0] text-[#8F959E] bg-[#FAFBFD]">
            <th className="py-2 px-4 font-medium">{t('任务 & 标签')}</th>
            <th className="py-2 px-3 font-medium whitespace-nowrap">{t('状态')}</th>
            <th className="py-2 px-3 font-medium whitespace-nowrap">{t('风险信号')}</th>
            <th className="py-2 px-3 font-medium whitespace-nowrap">
              {t('AI / 等待 / 轮次')}
            </th>
            <th className="py-2 px-3 font-medium whitespace-nowrap">
              <span className="inline-flex items-center gap-1">
                <span>{t('Token / 花费')}</span>
                <CostEstimateTip placement="bottom-end" />
              </span>
            </th>
            {onJumpToSubtask && (
              <th className="py-2 px-4 font-medium text-right whitespace-nowrap">
                {t('查看')}
              </th>
            )}
          </tr>
        </thead>
        <tbody>
          {subtasks.map((s) => {
            const display = resolveSubtaskDisplay(s, statusFilter)
            const primaryToolLabel = formatSubtaskSessionLabel(
              display.primary,
              display.visibleSessions
            )
            const st = STATUS_META[display.primary.status]
            const highTok = s.totalTokens >= 1_000_000
            return (
              <tr
                key={s.taskKey}
                className="border-b border-[#F2F3F5] last:border-0 hover:bg-[#FAFBFD]"
              >
                <td className="py-2.5 px-4">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <TaskMetaBadges priority={s.priority} showSource={false} size="xs" />
                    <span className="font-medium text-[#1F2329] wrap-anywhere">{s.title}</span>
                  </div>
                  <div className="text-[11px] text-text-secondary mt-0.5 wrap-anywhere">
                    {display.isMultiSession
                      ? `${taskGroupLabel(s.taskGroupName)} · ${t('共 {0} 条会话', display.visibleSessions.length)}`
                      : `${taskGroupLabel(s.taskGroupName)} · ${primaryToolLabel}`}
                  </div>
                </td>
                <td className="py-2.5 px-3">
                  {display.isMultiSession ? (
                    <div className="flex flex-wrap items-center gap-1">
                      {display.visibleSessions.map((sess) => {
                        const sessBadge = STATUS_META[sess.status]
                        const sessToolLabel = formatSubtaskSessionLabel(
                          sess,
                          display.visibleSessions
                        )
                        const pillLabel = `${sessToolLabel} · ${subtaskStatusLabel(sess)}`
                        if (onJumpToSubtask) {
                          return (
                            <button
                              key={sess.rowId}
                              type="button"
                              onClick={() => onJumpToSubtask(buildSubtaskJumpTarget(s, sess))}
                              title={t('跳转到 {0} 会话', sessToolLabel)}
                              style={{ color: sessBadge.text }}
                              className="inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap cursor-pointer hover:underline"
                            >
                              <span
                                aria-hidden="true"
                                className={`size-1.5 rounded-full shrink-0 ${
                                  sess.status === 'unlinked' ? 'border-[1.5px] border-current bg-transparent' : 'bg-current'
                                }`}
                              />
                              <span>{pillLabel}</span>
                            </button>
                          )
                        }
                        return (
                          <span
                            key={sess.rowId}
                            style={{ color: sessBadge.text }}
                            className="inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap"
                          >
                            <span
                              aria-hidden="true"
                              className={`size-1.5 rounded-full shrink-0 ${
                                sess.status === 'unlinked' ? 'border-[1.5px] border-current bg-transparent' : 'bg-current'
                              }`}
                            />
                            <span>{pillLabel}</span>
                          </span>
                        )
                      })}
                    </div>
                  ) : (
                    <span
                      style={{ color: st.text }}
                      className="inline-flex items-center gap-1 text-[11px] font-medium whitespace-nowrap"
                    >
                      <span
                        aria-hidden="true"
                        className={`size-1.5 rounded-full shrink-0 ${
                          display.primary.status === 'unlinked' ? 'border-[1.5px] border-current bg-transparent' : 'bg-current'
                        }`}
                      />
                      <span>{subtaskStatusLabel(display.primary)}</span>
                    </span>
                  )}
                </td>
                <td className="py-2.5 px-3 tabular-nums whitespace-nowrap text-[#B45309]">
                  {s.overdueMs > 0
                    ? s.status === 'completed'
                      ? t('逾期交付 {0}', formatDurationCompact(s.overdueMs))
                      : t('超期 {0}', formatDurationCompact(s.overdueMs))
                    : s.turns >= 8
                      ? t('高轮次 {0} 轮', s.turns)
                      : s.waitMs + s.askMs > 0
                        ? t('累计等待 {0}', formatDurationCompact(s.waitMs + s.askMs))
                        : '—'}
                </td>
                <td className="py-2.5 px-3 tabular-nums whitespace-nowrap text-[#646A73]">
                  {t('AI {0} / 等 {1} / {2} 轮', formatDurationCompact(s.aiMs), formatDurationCompact(s.waitMs + s.askMs), s.turns)}
                </td>
                <td
                  className={`py-2.5 px-3 tabular-nums whitespace-nowrap ${
                    highTok ? 'text-[#B45309] font-medium' : 'text-[#4E5969]'
                  }`}
                >
                  {s.totalTokens > 0
                    ? `${formatTokens(s.totalTokens)} · ${formatCost(s.estimatedCostUsd)}`
                    : '—'}
                </td>
                {onJumpToSubtask && (
                  <td className="py-2.5 px-4 text-right whitespace-nowrap">
                    <button
                      type="button"
                      onClick={() => onJumpToSubtask(display.jumpTarget)}
                      title={display.isMultiSession ? t('跳转到 {0} 会话', primaryToolLabel) : undefined}
                      className="px-2 py-1 rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#4E5969] inline-flex items-center gap-1 cursor-pointer"
                    >
                      <ExternalLink className="w-3 h-3" />
                      <span>{t('甘特')}</span>
                    </button>
                  </td>
                )}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

function periodLabel(start: number, end: number) {
  const dates = new Intl.DateTimeFormat(getLocale(), { month: 'numeric', day: 'numeric',
    ...(new Date(start).getFullYear() !== new Date(end).getFullYear() ? { year: 'numeric' } : {}) })
  const from = dates.format(start)
  const to = dates.format(end)
  return from === to ? from : from + ' – ' + to
}

export function DashboardView({
  nowMs,
  boardRows,
  onJumpToSubtask,
  onSelectRow,
  onOpenSettings,
  onSendToMainChat,
  onToast
}: DashboardViewProps) {
  const locale = getLocale()
  const [range, setRange] = useState<DashboardRange>('today')
  const [customRange, setCustomRange] = useState(() => rollingDays(7))
  const [risksOnly, setRisksOnly] = useState(false)
  const [statusFilter, setStatusFilter] = useState<DashboardSubtaskStatusFilter>('open')
  const [dim, setDim] = useState<DashboardDim>('subtask')
  const [selectedTaskGroup, setSelectedTaskGroup] = useState<string | null>(null)
  const [toolFilter, setToolFilter] = useState<ToolType | 'all'>('all')
  const [showHelp, setShowHelp] = useState(false)
  const [data, setData] = useState<DashboardSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const requestId = useRef(0)
  const topBar = useRef<HTMLDivElement>(null)
  const dimensions = useRef<HTMLDivElement>(null)
  const activeFilter = useRef<HTMLDivElement>(null)

  const loadSnapshot = useCallback(async () => {
    const id = ++requestId.current
    setLoading(true)
    try {
      const data = await window.api.getDashboardSnapshot({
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
        setData(data)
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

  // Clear stale actions on a filter change, but keep the table in place when refreshing.
  useLayoutEffect(() => {
    setData(null)
    setError(null)
    setLoading(true)
  }, [loadSnapshot])
  useLayoutEffect(() => {
    const timer = setTimeout(() => void loadSnapshot(), 0)
    return () => {
      clearTimeout(timer)
      requestId.current++
    }
  }, [loadSnapshot, locale])

  const snapshot = useMemo(
    () => data && scopeDashboard(data, selectedTaskGroup),
    [data, selectedTaskGroup]
  )

  const filteredSubtasks = useMemo(() =>
    snapshot && dim === 'subtask' ? filterDashboardSubtasks(snapshot, statusFilter) : [],
    [dim, snapshot, statusFilter])

  function inspectTasks(filter: DashboardSubtaskStatusFilter) {
    setDim('subtask')
    setStatusFilter(filter)
    requestAnimationFrame(() => {
      const anchor = dimensions.current
      if (!anchor || !topBar.current) return
      anchor.style.scrollMarginTop = (topBar.current.offsetHeight + 12) + 'px'
      anchor.scrollIntoView({ block: 'start' })
      activeFilter.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true })
    })
  }

  const distribution = useMemo(() => {
    if (dim !== 'subtask') return []
    const counts = new Map<SessionStatus, number>()
    for (const row of snapshot?.subtasks ?? []) {
      counts.set(row.status, (counts.get(row.status) ?? 0) + 1)
    }
    return SUBTASK_STATUS_ORDER.map(status => ({
      status, label: STATUS_META[status].label, color: STATUS_META[status].text, count: counts.get(status) ?? 0
    }))
  }, [dim, snapshot, locale])

  const candidates = useMemo(
    () =>
      [...(data?.tasks ?? [])].sort((a, b) => {
        if (Boolean(a.name) !== Boolean(b.name)) return a.name ? -1 : 1
        return b.totalSubtasks - a.totalSubtasks || b.totalTokens - a.totalTokens || a.name.localeCompare(b.name, locale)
      }),
    [data?.tasks, locale]
  )
  const selectedLabel = selectedTaskGroup === null ? t('全部标签') : taskGroupLabel(selectedTaskGroup)
  const period = { today: t('今日'), week: t('本周'), month: t('本月'), custom: customTimeWindow(customRange).label }

  return (
    <div className="dashboard-view @container flex-1 min-w-0 h-full overflow-y-auto bg-[#F8F9FA] rounded-tl-xl border-t border-l border-[#E2E4E8]">
      <div ref={topBar} data-guide-dashboard className="dashboard-top-bar">
        <header className="dashboard-top">
          <div className="flex items-center gap-3 flex-wrap">
            <h1 className="text-[15px] tracking-tight font-semibold text-text-primary">{t('效能看板')}</h1>
            {snapshot && (
              <span
                title={`${snapshot.prevLabel} ${periodLabel(snapshot.summary.prevStartAt, snapshot.summary.prevEndAt)}`}
                className="inline-flex items-center gap-2 text-xs text-text-secondary tabular-nums"
              >
                <span>{periodLabel(snapshot.startAt, snapshot.endAt)}</span>
                <span className="border-l border-border pl-2 @max-[680px]:sr-only">
                  {snapshot.prevLabel} {periodLabel(snapshot.summary.prevStartAt, snapshot.summary.prevEndAt)}
                </span>
              </span>
            )}
          </div>
          <div className="dashboard-controls">
            <TimeRangePicker
              dashboard={{ range, onSelect: next => {
                if (next !== range) {
                  setRange(next)
                  setSelectedTaskGroup(null)
                }
              } }}
              range={customRange}
              label={period[range]}
              custom={range === 'custom'}
              onApply={next => {
                if (range === 'custom' && next.rangeStart === customRange.rangeStart && next.rangeEnd === customRange.rangeEnd) return
                setCustomRange(next)
                setRange('custom')
                setSelectedTaskGroup(null)
              }}
            />
            <label className="dashboard-select">
              <select aria-label={t('筛选标签')} title={selectedLabel}
                value={selectedTaskGroup === null ? '' : ':' + selectedTaskGroup}
                onChange={e => {
                  setSelectedTaskGroup(e.target.value ? e.target.value.slice(1) : null)
                  setRisksOnly(false)
                }}>
                <option value="">{t('全部标签')}</option>
                {selectedTaskGroup !== null && !candidates.some(task => task.name === selectedTaskGroup) && (
                  <option value={':' + selectedTaskGroup}>{selectedLabel}</option>
                )}
                {candidates.map(task => (
                  <option key={task.name} value={':' + task.name}>
                    {taskGroupLabel(task.name)} ({task.totalSubtasks})
                  </option>
                ))}
              </select>
              <ChevronDown className="size-3.5" />
            </label>
            <label className="dashboard-select">
              <select aria-label={t('筛选智能体')} value={toolFilter} onChange={e => setToolFilter(e.target.value as ToolType | 'all')}>
                {TOOL_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
              <ChevronDown className="size-3.5" />
            </label>
            {selectedTaskGroup !== null && (
              <button type="button" className="dashboard-icon" onClick={() => setSelectedTaskGroup(null)}
                title={t('清除标签筛选')} aria-label={t('清除标签筛选')}>
                <X className="size-3.5" />
              </button>
            )}
            <button type="button" className="dashboard-icon" disabled={loading}
              aria-label={t('刷新指标')} aria-description={snapshot ? t('更新于 {0}', formatDateTimeShort(snapshot.generatedAt)) : undefined}
              title={snapshot ? t('更新于 {0}', formatDateTimeShort(snapshot.generatedAt)) : t('刷新指标')}
              onClick={() => void loadSnapshot()}>
              <RefreshCw className={`size-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </header>
      </div>
      <div className="dashboard-page">
        {error && (
          <div role="alert" className="flex items-center gap-3 p-3 rounded-lg bg-[#FEF3F2] border border-[#FECDCA] text-xs text-[#B42318]">
            <span className="flex-1 wrap-anywhere">
              {snapshot && <b>{t('刷新失败，仍显示 {0} 的数据。', formatDateTimeShort(snapshot.generatedAt))} </b>}
              {error}
            </span>
            <button type="button" disabled={loading} className="cursor-pointer underline disabled:opacity-50"
              onClick={() => void loadSnapshot()}>{t('重试')}</button>
          </div>
        )}
        {!snapshot && loading ? (
          <div role="status" className="py-16 text-center text-xs text-text-secondary">{t('正在聚合多智能体与任务数据...')}</div>
        ) : snapshot ? (
          <>
            <DashboardInlineReview
              snapshot={snapshot}
              now={nowMs ?? snapshot.generatedAt}
              boardRows={boardRows}
              onInspect={inspectTasks}
              onJumpToSubtask={onJumpToSubtask}
              onClearFilters={selectedTaskGroup !== null || toolFilter !== 'all' ? () => {
                setSelectedTaskGroup(null)
                setToolFilter('all')
                setRisksOnly(false)
                setStatusFilter('open')
              } : undefined}
              onSelectRow={onSelectRow}
              onOpenSettings={onOpenSettings}
              onSendToMainChat={onSendToMainChat}
            />
            <DashboardMetrics
              snapshot={snapshot}
              onAsk={onSendToMainChat ? card => onSendToMainChat(buildKpiDiagnosisPrompt(snapshot, card)) : undefined}
              onTargetsUpdated={() => void loadSnapshot()}
              onToast={onToast}
            />
            <div ref={dimensions} className="dashboard-dimensions">
              <div onKeyDown={e => moveMenuFocus(e, 'horizontal')?.click()} className="dashboard-dim-tabs">
                {([
                  ['subtask', t('任务'), snapshot.subtasks.length],
                  ['task', t('按标签'), snapshot.tasks.length],
                  ['ai', t('AI 交互'), t('{0} 个活跃工具', snapshot.agents.filter(a => a.sessions > 0).length)]
                ] as const).map(([id, label, count]) => (
                  <button type="button" key={id} aria-pressed={dim === id} onClick={() => setDim(id)}>
                    <span>{label}</span>
                    <small>{count}</small>
                  </button>
                ))}
              </div>
              <div className="flex min-w-0 items-center gap-3 text-xs text-[#8F959E]">
                <span className="truncate @max-[780px]:hidden">
                  {selectedTaskGroup !== null ? t('正在查看「{0}」', selectedLabel)
                    : dim === 'task' ? t('点击标签行筛选指标') : null}
                </span>
                <button type="button" aria-haspopup="dialog" onClick={() => setShowHelp(true)}
                  className="inline-flex h-7 items-center gap-1.5 px-2 rounded-md border border-[#E5E7EB] bg-white hover:bg-[#F5F6F7] shrink-0 cursor-pointer text-xs text-[#4E5969] hover:text-[#245BDB] transition-colors">
                  <CircleDot className="size-3.5 shrink-0" />
                  <span>{t('指标口径')}</span>
                </button>
              </div>
            </div>
            {showHelp && <MetricHelp onClose={() => setShowHelp(false)} />}
            {dim === 'task' && (
              <DashboardTasks
                tasks={snapshot.tasks}
                projects={snapshot.projects}
                totalTokens={snapshot.tokenBreakdown.totalTokens}
                totalCostUsd={snapshot.summary.totalCostUsd}
                selected={selectedTaskGroup}
                onSelect={setSelectedTaskGroup}
                risksOnly={risksOnly}
                onRisksOnly={setRisksOnly}
              />
            )}
            {dim === 'subtask' && (
              <div className="space-y-3.5">
                <div ref={activeFilter} className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-text-secondary">
                  <button type="button" aria-pressed={statusFilter === 'all'} onClick={() => setStatusFilter('all')}
                    className="cursor-pointer aria-pressed:font-semibold aria-pressed:text-primary">
                    {t('全部')} {snapshot.subtasks.length}
                  </button>
                  {distribution.map(({ status, label, count, color }) => (
                    <button key={status} type="button" aria-pressed={statusFilter === status}
                      onClick={() => setStatusFilter(statusFilter === status ? 'all' : status)}
                      className="cursor-pointer inline-flex items-center gap-1.5 aria-pressed:font-semibold aria-pressed:text-primary">
                      <span className="size-2 rounded-full" style={{ backgroundColor: color }} />
                      {label} {count}
                    </button>
                  ))}
                  <button type="button" aria-pressed={statusFilter === 'overdue'} onClick={() => setStatusFilter('overdue')}
                    className="cursor-pointer aria-pressed:font-semibold aria-pressed:text-primary">
                    {t('超期未完成')} {snapshot.subtasks.filter(isOpenOverdue).length}
                  </button>
                  <button type="button" aria-pressed={statusFilter === 'open'} onClick={() => setStatusFilter('open')}
                    className="ml-auto cursor-pointer aria-pressed:font-semibold aria-pressed:text-primary">
                    {t('仅看未完成')}
                  </button>
                </div>
                <div className="flex h-2 overflow-hidden rounded-full bg-[#EBEDF0]">
                  {distribution.map(({ label, count, color }) => (
                    <div key={label} style={{ flexGrow: count, backgroundColor: color }} />
                  ))}
                </div>
                <div className="rounded-xl border border-[#E5E7EB] bg-[#FAFBFD] overflow-hidden">
                  <DashboardSubtaskTable
                    subtasks={filteredSubtasks}
                    statusFilter={statusFilter}
                    onJumpToSubtask={onJumpToSubtask}
                  />
                </div>
              </div>
            )}

            {/* === Dimension 3: AI Interaction Dimension === */}
            {dim === 'ai' && (
              <div className="space-y-3.5">
                <div className="grid grid-cols-1 @min-[1000px]:grid-cols-12 gap-3">
                  {/* Human-AI Flow Breakdown */}
                  <div className="@min-[1000px]:col-span-7 rounded-xl border border-[#E5E7EB] bg-[#FAFBFD] p-4 space-y-3 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-[13px] font-semibold text-[#1F2329]">
                          {t('人机协作流效率拆解（已剔除 >4h 隔夜离线间隔）')}
                        </div>
                        <div className="text-[11px] text-[#8F959E]">
                          {t('AI 有效算力 vs 人工 Review 等待 vs 反问澄清阻塞')}
                        </div>
                      </div>
                      <span className="px-2 py-0.5 rounded-full border border-[#DEE0E3] bg-white text-xs font-semibold text-[#245BDB] tabular-nums whitespace-nowrap">
                        {t('流效率 {0}', formatFlowEfficiency(snapshot.flow))}
                      </span>
                    </div>

                    {(() => {
                      const rawTotal =
                        snapshot.flow.aiMs + snapshot.flow.waitMs + snapshot.flow.askMs
                      if (!rawTotal) return <p className="py-6 text-center text-xs text-text-secondary">{t('暂无协作时长记录')}</p>
                      const slices = [
                        {
                          key: 'ai',
                          label: t('AI 有效执行'),
                          ms: snapshot.flow.aiMs,
                          pct: Math.round((snapshot.flow.aiMs / rawTotal) * 100),
                          color: '#3370FF',
                          valueClass: 'text-[#1F2329]'
                        },
                        {
                          key: 'wait',
                          label: t('人工 Review 等待'),
                          ms: snapshot.flow.waitMs,
                          pct: Math.round((snapshot.flow.waitMs / rawTotal) * 100),
                          color: '#EAB308',
                          valueClass: 'text-[#B45309]'
                        },
                        {
                          key: 'ask',
                          label: t('反问澄清阻塞'),
                          ms: snapshot.flow.askMs,
                          pct: Math.round((snapshot.flow.askMs / rawTotal) * 100),
                          color: '#E53935',
                          valueClass: 'text-[#B42318]'
                        }
                      ]
                      const radius = 44
                      const circumference = 2 * Math.PI * radius
                      let offsetRatio = 0
                      return (
                        <div className="flex flex-col @min-[480px]:flex-row items-center gap-5 pt-1">
                          <div className="relative size-[132px] shrink-0">
                            <svg
                              viewBox="0 0 120 120"
                              className="size-full -rotate-90"
                              role="img"
                              aria-label={t('人机协作流效率拆解（已剔除 >4h 隔夜离线间隔）')}
                            >
                              <circle
                                cx="60"
                                cy="60"
                                r={radius}
                                fill="none"
                                stroke="#EBEDF0"
                                strokeWidth="18"
                              />
                              {slices.map((slice) => {
                                const ratio = slice.ms / rawTotal
                                const dashLength = ratio * circumference
                                const dashOffset = -offsetRatio * circumference
                                offsetRatio += ratio
                                if (dashLength <= 0) return null
                                return (
                                  <circle
                                    key={slice.key}
                                    cx="60"
                                    cy="60"
                                    r={radius}
                                    fill="none"
                                    stroke={slice.color}
                                    strokeWidth="18"
                                    strokeDasharray={`${dashLength} ${circumference}`}
                                    strokeDashoffset={dashOffset}
                                  >
                                    <title>{`${slice.label}: ${formatHours(slice.ms)} (${slice.pct}%)`}</title>
                                  </circle>
                                )
                              })}
                            </svg>
                            <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none tabular-nums">
                              <span className="text-[18px] font-bold text-[#1F2329] leading-none">
                                {snapshot.flow.flowEfficiencyPct}%
                              </span>
                              <span className="text-[10.5px] text-[#8F959E] mt-1">
                                {formatHours(rawTotal)}
                              </span>
                            </div>
                          </div>

                          <div className="flex-1 min-w-0 w-full space-y-2 text-xs">
                            {slices.map((slice) => (
                              <div
                                key={slice.key}
                                className="rounded-lg border border-[#EBEDF0] bg-white px-3 py-2 flex items-center justify-between gap-2"
                              >
                                <span className="inline-flex items-center gap-2 min-w-0 text-[#4E5969]">
                                  <span
                                    className="size-2.5 rounded-full shrink-0"
                                    style={{ backgroundColor: slice.color }}
                                  />
                                  <span className="truncate">{slice.label}</span>
                                </span>
                                <span className={`font-semibold tabular-nums whitespace-nowrap ${slice.valueClass}`}>
                                  {formatHours(slice.ms)}{' '}
                                  <span className="text-[11px] font-normal text-[#8F959E]">
                                    ({slice.pct}%)
                                  </span>
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )
                    })()}
                  </div>

                  {/* Quality + Cache + Automation Funnel */}
                  <div className="@min-[1000px]:col-span-5 rounded-xl border border-[#E5E7EB] bg-[#FAFBFD] p-4 space-y-3 min-w-0">
                    <div className="text-[13px] font-semibold text-[#1F2329]">
                      {t('交互质量 · Token 缓存 · 自动拉起')}
                    </div>
                    <div className="grid grid-cols-2 gap-2 text-xs">
                      <div className="rounded-lg border border-[#EBEDF0] bg-white p-2.5">
                        <div className="text-[#8F959E]">{t('Prompt Cache 命中率')}</div>
                        <div className="text-[15px] font-semibold text-[#15803D] tabular-nums mt-0.5">
                          {snapshot.tokenBreakdown.inputTokens ? (<>
                            {snapshot.tokenBreakdown.cacheHitPct}%{' '}
                            <span className="text-[11px] font-normal text-text-secondary">
                              {t('省 ${0}', snapshot.tokenBreakdown.cacheSavedUsd.toFixed(2))}
                            </span>
                          </>) : '—'}
                        </div>
                      </div>
                      <div className="rounded-lg border border-[#EBEDF0] bg-white p-2.5">
                        <div className="text-[#8F959E]">{t('人工响应 P50 / 少轮过率')}</div>
                        <div className="text-[15px] font-semibold text-[#1F2329] tabular-nums mt-0.5">
                          {formatDurationCompact(snapshot.flow.p50HumanLatencyMs)} ·{' '}
                          {snapshot.summary.subDone ? snapshot.flow.lowTurnPassRatePct + '%' : '—'}
                        </div>
                      </div>
                      <div className="rounded-lg border border-[#EBEDF0] bg-white p-2.5 col-span-2">
                        <div className="flex items-center justify-between">
                          <span className="text-[#646A73]">{t('日历定时自动拉起成功率')}</span>
                          <span className="font-semibold text-[#15803D] tabular-nums">
                            {snapshot.automation.successRatePct !== null
                              ? `${snapshot.automation.successRatePct}%`
                              : t('暂无触发')}
                          </span>
                        </div>
                        <div className="text-[11px] text-[#8F959E] mt-1 tabular-nums">
                          {t('已创建 {0} · 超15m错过 {1} · 报错 {2} · 待触发 {3}', snapshot.automation.created, snapshot.automation.missed, snapshot.automation.failed, snapshot.automation.pending)}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* 5-Agent Benchmark Matrix */}
                <div className="rounded-xl border border-[#E5E7EB] bg-[#FAFBFD] overflow-hidden">
                  <div className="px-4 py-2.5 border-b border-[#EBEDF0] bg-white flex items-center justify-between gap-2">
                    <span className="text-[13px] font-semibold text-[#1F2329]">
                      {t('多智能体工具横向评测矩阵（含 Token 性价比）')}
                    </span>
                    <span className="text-[11px] text-[#8F959E]">
                      {t('用量缺失时按对话长度估算')}
                    </span>
                  </div>
                  <div className="overflow-x-auto bg-white">
                    <table className="w-full text-left text-xs border-collapse min-w-[760px]">
                      <thead>
                        <tr className="border-b border-[#EBEDF0] text-[#8F959E] bg-[#FAFBFD]">
                          <th className="py-2 px-4 font-medium">{t('智能体')}</th>
                          <th className="py-2 px-3 font-medium whitespace-nowrap">{t('会话数')}</th>
                          <th className="py-2 px-3 font-medium whitespace-nowrap">{t('完成率')}</th>
                          <th className="py-2 px-3 font-medium whitespace-nowrap">{t('中位单轮')}</th>
                          <th className="py-2 px-3 font-medium whitespace-nowrap">{t('反问 / 报错')}</th>
                          <th className="py-2 px-3 font-medium whitespace-nowrap">{t('总 Token')}</th>
                          <th className="py-2 px-3 font-medium whitespace-nowrap">
                            <span className="inline-flex items-center gap-1">
                              <span>{t('预估花费 / 单次均耗')}</span>
                              <CostEstimateTip placement="bottom-end" />
                            </span>
                          </th>
                          <th className="py-2 px-4 font-medium">{t('自动适用画像')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {snapshot.agents.map((a) => (
                          <tr
                            key={a.tool}
                            className="border-b border-[#F2F3F5] last:border-0 hover:bg-[#FAFBFD]"
                          >
                            <td className="py-2.5 px-4 font-semibold text-[#1F2329] whitespace-nowrap">
                              {a.label}
                            </td>
                            <td className="py-2.5 px-3 tabular-nums text-[#1F2329]">{a.sessions}</td>
                            <td className="py-2.5 px-3 tabular-nums text-[#15803D] font-medium">
                              {a.sessions > 0 ? `${a.completedRate}%` : '—'}
                            </td>
                            <td className="py-2.5 px-3 tabular-nums whitespace-nowrap text-[#4E5969]">
                              {formatDurationCompact(a.p50TurnMs)}
                            </td>
                            <td className="py-2.5 px-3 tabular-nums whitespace-nowrap text-[#4E5969]">
                              {a.sessions > 0 ? (
                                <>
                                  {a.askRate}% /{' '}
                                  <span
                                    className={a.errorRate > 8 ? 'text-[#B42318] font-medium' : ''}
                                  >
                                    {a.errorRate}%
                                  </span>
                                </>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td className="py-2.5 px-3 tabular-nums whitespace-nowrap font-medium text-[#1F2329]">
                              {a.totalTokens > 0 ? (
                                <>
                                  {formatTokens(a.totalTokens)}
                                  {a.tokenEstimated && (
                                    <span className="text-[10px] font-normal text-[#8F959E] ml-1">
                                      {t('估')}
                                    </span>
                                  )}
                                </>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td className="py-2.5 px-3 tabular-nums whitespace-nowrap text-[#4E5969]">
                              {a.totalTokens > 0 ? (
                                <>
                                  {formatCost(a.estimatedCostUsd)}{' '}
                                  <span className="text-[#8F959E]">
                                    {t('({0}/次)', formatTokens(a.avgTokensPerSession))}
                                  </span>
                                </>
                              ) : (
                                '—'
                              )}
                            </td>
                            <td className="py-2.5 px-4 text-[#646A73]">{a.profile}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            )}
          </>
        ) : null}
      </div>
    </div>
  )
}
