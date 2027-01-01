import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  ChevronUp,
  FileText,
  ListChecks,
  LoaderCircle,
  Sparkles,
  Target
} from 'lucide-react'
import { formatSubtaskSessionLabel } from '../../../../shared/dashboard-completion'
import { pad2 } from '../../../../shared/format'
import { getLocale, t } from '../../../../shared/i18n'
import { reviewTotals } from '../../../../shared/review-totals'
import { UNAVAILABLE_SESSION_LABEL } from '../../../../shared/session-status'
import type {
  DashboardSnapshot,
  DashboardSubtaskRow,
  GanttRow,
  ReviewFactsSnapshot,
  ReviewRange,
  ReviewReport
} from '../../../../shared/types'
import {
  formatCost,
  formatDurationCompact,
  formatHours,
  formatTokens
} from '../../utils/dashboard-format'
import {
  buildReviewRecommendationsHandoffPrompt,
  dashboardOverview,
  type DashboardOverview
} from '../../utils/dashboard-review'
import {
  isOpenOverdue,
  resolveSubtaskDisplay,
  type DashboardSubtaskStatusFilter
} from '../../utils/dashboard-subtasks'
import { formatDateTimeShort, formatDurationChinese as duration } from '../../utils/gantt-math'
import { STATUS_META, TOOL_META } from '../../utils/ui-tokens'
import { MarkdownContent } from '../MarkdownRenderer'
import { taskStyles } from './mobile-tasks'

function formatLocalDayKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function expectedActiveDayKey(scope: ReviewRange, nowMs: number): string {
  if (scope === 'yesterday') {
    const d = new Date(nowMs)
    d.setDate(d.getDate() - 1)
    return formatLocalDayKey(d.getTime())
  }
  return formatLocalDayKey(nowMs)
}

function mergeHistoryReport(existing: ReviewReport[], next: ReviewReport): ReviewReport[] {
  const nextKey = next.dayKey ?? formatLocalDayKey(next.range === 'yesterday' ? next.startAt : next.endAt)
  const normalized: ReviewReport = { ...next, dayKey: nextKey }
  const rest = existing.filter((item) => item.dayKey !== nextKey)
  return [normalized, ...rest].slice(0, 7)
}

function MobileExecutionHealthStrip({ facts }: { facts: ReviewFactsSnapshot }) {
  const flowLabel = facts.flowEfficiencyPct !== null ? `${facts.flowEfficiencyPct}%` : '—'
  return (
    <div className="md-review-facts">
      <strong style={{ color: 'var(--ink)' }}>
        {t('完成 {0}/{1}', facts.completedCount, facts.totalTasks)}
      </strong>
      <span>{t('待审 {0}', facts.reviewPendingCount)}</span>
      <span style={facts.blockerCount > 0 ? { color: 'var(--m-danger)', fontWeight: 600 } : undefined}>
        {t('阻塞 {0}', facts.blockerCount)}
      </span>
      <span>{t('未启动 {0}', facts.unstartedCount)}</span>
      {facts.dependencyBlockedCount > 0 && (
        <span style={{ color: 'var(--m-warn)' }}>{t('前置阻塞 {0}', facts.dependencyBlockedCount)}</span>
      )}
      <span>{t('流效率 {0}', flowLabel)}</span>
      {facts.highTurnReworkCount > 0 && (
        <span style={{ color: 'var(--m-warn)' }}>{t('高轮返工 {0}', facts.highTurnReworkCount)}</span>
      )}
    </div>
  )
}

function MobileReviewSources({
  report,
  rows,
  onSelectRow
}: {
  report: ReviewReport
  rows: GanttRow[]
  onSelectRow: (row: GanttRow) => void
}) {
  const identity = ({ taskKey, tool, sessionId }: Pick<GanttRow, 'taskKey' | 'tool' | 'sessionId'>) =>
    JSON.stringify([taskKey, tool, sessionId])
  const targets = new Map(rows.map((row) => [identity(row), row]))
  return (
    <details className="md-review-sources">
      <summary>
        {t('报告来源')} · {report.items.length}
      </summary>
      <div className="md-review-source-list">
        {report.items.map((item) => {
          const row = targets.get(identity(item))
          return (
            <button
              type="button"
              key={identity(item)}
              disabled={!row}
              onClick={() => row && onSelectRow(row)}
              title={row ? t('打开任务详情') : t('该会话不在当前筛选结果中')}
              className="md-review-source-item"
            >
              <span className="min-w-0 flex-1">
                <span className="block break-words font-medium" style={{ color: 'var(--ink)' }}>
                  {item.projectName || t('未关联项目')} · {item.taskTitle}
                </span>
                <span className="block truncate text-[11px]" style={{ color: 'var(--sub)' }}>
                  {TOOL_META[item.tool].label} ·{' '}
                  {item.source === 'cached_summary' ? t('已用缓存摘要') : t('使用问答摘录')}
                  {row?.sessionTitle ? ` · ${row.sessionTitle}` : ''}
                </span>
              </span>
              <span className="tabular-nums shrink-0 text-[11px]" style={{ color: 'var(--sub)' }}>
                {duration(item.activeMs)}
              </span>
              {row && <ArrowUpRight size={14} style={{ color: 'var(--brand)' }} />}
            </button>
          )
        })}
      </div>
    </details>
  )
}

function MobileDashboardDecisions({
  snapshot,
  local,
  onInspect,
  onJumpToSubtask,
  onClearFilters
}: {
  snapshot: DashboardSnapshot
  local: DashboardOverview
  onInspect?: (filter: DashboardSubtaskStatusFilter) => void
  onJumpToSubtask?: (subtask: DashboardSubtaskRow) => void
  onClearFilters?: () => void
}) {
  const { subDone, targets } = snapshot.summary
  const hasUsage = local.totalTokens > 0 || local.estimatedCostUsd > 0
  const next = local.unfinished[0]
  const deliveryTarget = Math.max(1, targets.subtaskDelivery)
  const deliveryPct = Math.min(100, (subDone / deliveryTarget) * 100)

  let nextActionBody: ReactNode
  if (!next || next.status === 'cancelled' || next.status === 'completed') {
    const empty = !snapshot.subtasks.length
    const openElsewhere =
      local.subtaskCount > 0 && snapshot.tasks.some((task) => task.status === 'in_progress')
    nextActionBody = (
      <div className="md-decision-empty">
        <div className="min-w-0 flex-1">
          <div className="md-decision-title">
            {empty
              ? t('当前筛选范围内没有任务')
              : local.subtaskCount
                ? t('当前筛选内的有效任务均已完成')
                : t('所选范围内的任务均已取消')}
          </div>
          {empty && <p className="md-decision-sub">{t('试试其他时段、标签或智能体。')}</p>}
          {openElsewhere && (
            <p className="md-decision-sub">{t('同一标签下，其他智能体仍有未完成任务。')}</p>
          )}
        </div>
        <div className="md-decision-empty-actions">
          {(empty || openElsewhere) && onClearFilters && (
            <button
              type="button"
              data-mobile-decisions-clear=""
              className="md-decision-link"
              onClick={onClearFilters}
            >
              {t('清除筛选条件')}
            </button>
          )}
          {!empty && onInspect && (
            <button
              type="button"
              data-mobile-decisions-all=""
              className="md-decision-link"
              onClick={() => onInspect('all')}
            >
              <span>{t('全部任务')}</span>
              <ArrowDown size={13} />
            </button>
          )}
        </div>
      </div>
    )
  } else {
    const { primary, visibleSessions, jumpTarget } = resolveSubtaskDisplay(next, 'open')
    const future =
      next.status === 'unlinked' &&
      next.plannedStartAt != null &&
      next.plannedStartAt > snapshot.generatedAt
    const monitoring = future || (next.status === 'answering' && !next.overdueMs)
    const unavailable = next.status === 'unlinked' && primary.bindingSource === 'unavailable'
    const actionLabel = {
      error: t('排查报错'),
      questioning: t('回复反问'),
      answered: t('核对结果'),
      answering: t('查看进度'),
      unlinked: unavailable ? t('检查关联') : t('查看排期')
    }[next.status]
    const statusTone = taskStyles[next.status].tone
    const errors = local.blockers.filter((s) => s.status === 'error').length
    const filters = [
      ['error', STATUS_META.error.label, errors, taskStyles.error.tone],
      ['questioning', STATUS_META.questioning.label, local.blockerCount - errors, taskStyles.questioning.tone],
      ['answered', STATUS_META.answered.label, local.reviewPendingCount, taskStyles.answered.tone],
      ['overdue', t('超期未完成'), local.unfinished.filter(isOpenOverdue).length, 'coral']
    ] as const

    nextActionBody = (
      <>
        <div className="md-decision-head">
          <span className="md-decision-head-title">
            <ListChecks size={15} style={{ color: 'var(--brand)' }} />
            <strong>{monitoring ? t('当前进展') : t('优先处理')}</strong>
          </span>
          <button
            type="button"
            data-mobile-decisions-open=""
            disabled={!onInspect}
            onClick={() => onInspect?.('open')}
            className="md-decision-link"
          >
            <span>{t('未完成 {0} 项', local.unfinished.length)}</span>
            {onInspect && <ArrowDown size={13} />}
          </button>
        </div>

        <div className="md-decision-main">
          <div className="min-w-0 flex-1">
            <div className="md-decision-title">{next.title}</div>
            <div className="md-decision-meta">
              <span data-tone={statusTone} style={{ color: 'var(--tone)', fontWeight: 600 }}>
                {unavailable
                  ? t(UNAVAILABLE_SESSION_LABEL)
                  : future
                    ? t('尚未到计划时间')
                    : STATUS_META[next.status].label}
              </span>
              {next.priority && <span>{next.priority}</span>}
              {next.overdueMs > 0 && (
                <span data-tone="coral" style={{ color: 'var(--tone)' }}>
                  {t('超期 {0}', formatDurationCompact(next.overdueMs))}
                </span>
              )}
              {future && <span>{formatDateTimeShort(next.plannedStartAt ?? null)}</span>}
              {primary.tool && <span>{formatSubtaskSessionLabel(primary, visibleSessions)}</span>}
              <span className="truncate">{next.taskGroupName || t('无标签')}</span>
            </div>
          </div>
          {onJumpToSubtask && (
            <button
              type="button"
              data-mobile-decisions-cta=""
              onClick={() => onJumpToSubtask(jumpTarget)}
              className="md-decision-cta"
            >
              <span>{actionLabel}</span>
              <ArrowUpRight size={14} />
            </button>
          )}
        </div>

        <div className="md-decision-filters">
          {filters.map(([filter, label, count, tone]) => (
            <button
              key={filter}
              type="button"
              data-mobile-decisions-filter={filter}
              data-tone={count ? tone : undefined}
              disabled={!count || !onInspect}
              onClick={() => onInspect?.(filter)}
            >
              <span>{label}</span>
              <b style={count ? { color: 'var(--tone)' } : undefined}>{count}</b>
            </button>
          ))}
        </div>
      </>
    )
  }

  return (
    <div className="md-decisions" data-mobile-dashboard-decisions="">
      <div className="md-decision-top">{nextActionBody}</div>
      <div className="md-decision-delivery">
        <div className="md-decision-delivery-head">
          <span className="md-decision-head-title">
            <Target size={14} style={{ color: 'var(--brand)' }} />
            <strong>{t('期内任务交付')}</strong>
          </span>
          <b className="tabular-nums">
            {local.subtaskCount
              ? t('{0} / 目标 {1} 项', subDone, targets.subtaskDelivery)
              : '—'}
          </b>
        </div>
        {local.subtaskCount > 0 && (
          <div className="md-decision-bar" aria-hidden="true">
            <span style={{ width: `${deliveryPct}%` }} />
          </div>
        )}
        <div className="md-decision-stat-row">
          <span>{t('计划 / AI 活跃')}</span>
          <b className="tabular-nums">
            {local.subtaskCount
              ? `${formatHours(local.plannedMs)} / ${formatHours(local.activeAiMs)}`
              : '—'}
          </b>
        </div>
        <div className="md-decision-stat-row">
          <span>{t('Token / 花费')}</span>
          <span className="tabular-nums">
            {hasUsage && snapshot.tokenBreakdown.hasEstimated && (
              <span className="mr-1">{t('含估算')}</span>
            )}
            <b>
              {hasUsage
                ? `${formatTokens(local.totalTokens)} · ${formatCost(local.estimatedCostUsd)}`
                : t('无用量样本')}
            </b>
          </span>
        </div>
      </div>
    </div>
  )
}

export interface MobileDashboardReviewProps {
  snapshot: DashboardSnapshot
  now: number
  boardRows?: GanttRow[]
  isReadOnly?: boolean
  onInspect?: (filter: DashboardSubtaskStatusFilter) => void
  onJumpToSubtask?: (subtask: DashboardSubtaskRow) => void
  onClearFilters?: () => void
  onSelectRow?: (row: GanttRow) => void
  onOpenMainChat?: (draftText?: string) => void
}

export function MobileDashboardReview({
  snapshot,
  now,
  boardRows = [],
  isReadOnly = false,
  onInspect,
  onJumpToSubtask,
  onClearFilters,
  onSelectRow,
  onOpenMainChat
}: MobileDashboardReviewProps) {
  const locale = getLocale()
  const [scope, setScope] = useState<ReviewRange>('today')
  const [expanded, setExpanded] = useState(false)
  const [historyByScope, setHistoryByScope] = useState<Partial<Record<ReviewRange, ReviewReport[]>>>({})
  const [selectedDayKeyByScope, setSelectedDayKeyByScope] = useState<
    Partial<Record<ReviewRange, string>>
  >({})
  const [generating, setGenerating] = useState<ReviewRange | null>(null)
  const [error, setError] = useState<{ range: ReviewRange; message: string } | null>(null)

  const mountedRef = useRef(true)
  const historyReqIdRef = useRef(0)
  const generateReqIdRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const local = useMemo(() => dashboardOverview(snapshot), [snapshot, locale])
  const todayYmd = formatLocalDayKey(now)
  const activeDayKey = expectedActiveDayKey(scope, now)

  useEffect(() => {
    setSelectedDayKeyByScope({})
  }, [todayYmd])

  useEffect(() => {
    if (!expanded) return
    const listFn = window.api?.listReviewReports
    if (!listFn) return
    const reqId = ++historyReqIdRef.current
    const targetScope = scope
    void listFn({ range: targetScope, limit: 7 })
      .then((rows) => {
        if (!mountedRef.current || reqId !== historyReqIdRef.current) return
        setHistoryByScope((prev) => ({ ...prev, [targetScope]: rows }))
      })
      .catch(() => {
        // Non-fatal: history hydration failure falls back cleanly to on-demand generation.
      })
  }, [expanded, scope, activeDayKey])

  const history = historyByScope[scope] ?? []
  const activePeriodReport = history.find((item) => item.dayKey === activeDayKey)
  const selectedDayKey = selectedDayKeyByScope[scope]
  const report =
    selectedDayKey !== undefined
      ? selectedDayKey === ''
        ? undefined
        : history.find((item) => item.dayKey === selectedDayKey)
      : activePeriodReport
  const showHistorySelector = history.length > 1 || (history.length === 1 && !activePeriodReport)
  const selectValue = report?.dayKey ?? ''

  const busy = generating === scope
  const activeMarkdown = report?.markdown ?? ''
  const activeRangeLabel =
    scope === 'yesterday'
      ? t('AI 昨日日报')
      : scope === 'today'
        ? t('AI 今日当前时段汇总')
        : t('AI 近 7 天周报')

  const tabs: ReadonlyArray<{ id: ReviewRange; label: string }> = [
    { id: 'yesterday', label: t('AI 昨日日报') },
    { id: 'today', label: t('AI 今日当前时段汇总') },
    { id: 'week', label: t('AI 近 7 天周报') }
  ]

  async function generate(range: ReviewRange) {
    if (isReadOnly || !window.api?.generateReview) return
    const reqId = ++generateReqIdRef.current
    setGenerating(range)
    setError(null)
    try {
      const next = await window.api.generateReview({ range })
      if (!mountedRef.current) return
      const resolvedKey =
        next.dayKey ?? formatLocalDayKey(next.range === 'yesterday' ? next.startAt : next.endAt)
      setHistoryByScope((prev) => ({
        ...prev,
        [range]: mergeHistoryReport(prev[range] ?? [], { ...next, dayKey: resolvedKey })
      }))
      setSelectedDayKeyByScope((prev) => ({ ...prev, [range]: resolvedKey }))
    } catch (err) {
      if (!mountedRef.current) return
      setError({ range, message: err instanceof Error ? err.message : String(err) })
    } finally {
      if (mountedRef.current && reqId === generateReqIdRef.current) {
        setGenerating(null)
      }
    }
  }

  function handleSendRecommendationsToMainChat() {
    if (!onOpenMainChat || isReadOnly) return
    const prompt = buildReviewRecommendationsHandoffPrompt({
      rangeLabel: activeMarkdown ? activeRangeLabel : snapshot.rangeLabel,
      markdown: activeMarkdown,
      snapshot
    })
    onOpenMainChat(prompt)
  }

  const aiTotals = report ? reviewTotals(report.items) : null
  const showEmptyAiPrompt = !report && !busy && error?.range !== scope
  const canGenerate = !isReadOnly && Boolean(window.api?.generateReview)
  const canHandoff = Boolean(
    expanded &&
      onOpenMainChat &&
      !isReadOnly &&
      (activeMarkdown || local.subtaskCount > 0 || local.taskCount > 0)
  )

  const emptyPromptTitle =
    scope === 'yesterday'
      ? t('生成 AI 昨日工作日报')
      : scope === 'today'
        ? t('生成 AI 今日当前时段汇总')
        : t('生成 AI 近 7 天工作周报')
  const emptyPromptWindowLabel =
    scope === 'yesterday' ? t('昨天') : scope === 'today' ? t('今天') : t('近 7 天')

  return (
    <section
      aria-label={t('复盘报告')}
      data-mobile-dashboard-review=""
      className="md-review-card"
    >
      <MobileDashboardDecisions
        snapshot={snapshot}
        local={local}
        onInspect={onInspect}
        onJumpToSubtask={onJumpToSubtask}
        onClearFilters={onClearFilters}
      />
      <button
        type="button"
        data-mobile-review-toggle=""
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className={`md-review-toggle ${expanded ? 'is-expanded' : ''}`}
      >
        <span className="md-review-toggle-title">
          <FileText size={16} style={{ color: 'var(--brand)' }} />
          <strong>{t('复盘报告')}</strong>
        </span>
        <span className="md-review-toggle-stats">
          <span>
            {t('任务完成')}{' '}
            <b>
              {local.completedSubtaskCount} / {local.subtaskCount}
            </b>
            {local.subtaskCount > 0
              ? ` (${Math.round((local.completedSubtaskCount / local.subtaskCount) * 100)}%)`
              : ''}
          </span>
          <span>
            {t('阻塞 / 待审')}{' '}
            <b>
              {local.blockerCount} / {local.reviewPendingCount}
            </b>
          </span>
        </span>
        <span className="md-review-toggle-cta">
          {generating && <LoaderCircle size={13} className="animate-spin" />}
          <span>{expanded ? t('收起') : t('查看复盘')}</span>
          {expanded ? <ChevronUp size={15} /> : <ChevronRight size={15} />}
        </span>
      </button>

      {expanded && (
        <div className="md-review-body">
          <div className="md-review-tabs" role="group" aria-label={t('复盘报告')}>
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                data-mobile-review-scope={tab.id}
                aria-pressed={scope === tab.id}
                disabled={!!generating && tab.id !== generating}
                onClick={() => setScope(tab.id)}
              >
                <span>{tab.label}</span>
                {tab.id === generating && <LoaderCircle size={12} className="animate-spin" />}
              </button>
            ))}
          </div>

          {(showHistorySelector || (!showEmptyAiPrompt && canGenerate)) && (
            <div className="md-review-toolbar">
              {showHistorySelector && (
                <select
                  aria-label={t('查看历史复盘')}
                  value={selectValue}
                  onChange={(e) => {
                    const val = e.target.value
                    setSelectedDayKeyByScope((prev) => ({ ...prev, [scope]: val }))
                  }}
                  className="md-review-history"
                >
                  {!activePeriodReport && <option value="">{t('当前周期（未生成）')}</option>}
                  {history.map((item) => (
                    <option key={item.id ?? item.dayKey} value={item.dayKey ?? ''}>
                      {item.dayKey}
                    </option>
                  ))}
                </select>
              )}
              {!showEmptyAiPrompt && canGenerate && (
                <button
                  type="button"
                  data-mobile-review-generate=""
                  disabled={!!generating}
                  onClick={() => void generate(scope)}
                  className="md-review-gen-btn"
                >
                  {busy ? <LoaderCircle size={14} className="animate-spin" /> : <Sparkles size={14} />}
                  <span>
                    {busy
                      ? t('正在合成复盘...')
                      : activePeriodReport
                        ? t('重新生成')
                        : t('生成 AI 复盘')}
                  </span>
                </button>
              )}
            </div>
          )}

          <p className="md-review-hint">
            {t('日报和周报包含该时段内所有已关联任务，不受看板筛选影响。')}{' '}
            {t('点击生成后，会将任务摘要或对话摘录发送给当前模型。')}
          </p>

          {error?.range === scope && (
            <div role="alert" className="md-error">
              <span className="flex-1 min-w-0 break-words">{error.message}</span>
            </div>
          )}

          {showEmptyAiPrompt && (
            <div className="md-review-empty">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="text-[13.5px] font-semibold" style={{ color: 'var(--ink)' }}>
                  {emptyPromptTitle}
                </div>
                <p className="text-[12px] leading-relaxed" style={{ color: 'var(--sub)' }}>
                  {t(
                    '将自动统计{0}内有计划或有 AI 问答活跃的已关联任务，汇总活跃耗时与关键产出。',
                    emptyPromptWindowLabel
                  )}
                </p>
              </div>
              {canGenerate && (
                <button
                  type="button"
                  data-mobile-review-generate=""
                  disabled={!!generating}
                  onClick={() => void generate(scope)}
                  className="md-review-gen-btn"
                >
                  <Sparkles size={14} />
                  <span>{t('生成 AI 复盘')}</span>
                </button>
              )}
            </div>
          )}

          {busy && !report && (
            <div className="md-review-loading" role="status">
              <LoaderCircle size={16} className="animate-spin" style={{ color: 'var(--brand)' }} />
              <span>{t('正在汇总会话记录并合成 AI 复盘报告...')}</span>
            </div>
          )}

          {report && aiTotals && (
            <div className="space-y-2.5">
              <div className="md-review-meta">
                <span>
                  {t('统计周期')} · {formatDateTimeShort(report.startAt)} –{' '}
                  {formatDateTimeShort(report.endAt)}
                </span>
                <span className="tabular-nums">
                  {t('纳入任务')} {aiTotals.taskCount} · {t('会话数')} {aiTotals.sessionCount} ·{' '}
                  {t('AI 活跃耗时')} {duration(aiTotals.activeMs)}
                </span>
              </div>

              {report.facts && <MobileExecutionHealthStrip facts={report.facts} />}

              <div className="md-review-markdown markdown-body">
                <MarkdownContent>{report.markdown}</MarkdownContent>
              </div>

              {report.items.length > 0 && onSelectRow && (
                <MobileReviewSources report={report} rows={boardRows} onSelectRow={onSelectRow} />
              )}
            </div>
          )}

          {canHandoff && (
            <div className="md-review-handoff">
              <div className="md-review-handoff-meta">
                <span className="text-[11.5px] font-medium" style={{ color: 'var(--sub)' }}>
                  {t('承上启下 · 联动主会话')}
                </span>
                <span className="md-review-badge">
                  {activeMarkdown ? t('基于当前 AI 复盘') : t('基于本地快照（零等待）')}
                </span>
              </div>
              <button
                type="button"
                data-mobile-review-handoff=""
                onClick={handleSendRecommendationsToMainChat}
                className="md-review-handoff-btn"
              >
                <CalendarClock size={14} />
                <span>{t('将参考建议带入主会话')}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
