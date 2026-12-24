import { useEffect, useMemo, useRef, useState } from 'react'
import { MarkdownContent } from './MarkdownRenderer'
import { isLlmConfigError } from '../utils/ui-tokens'
import {
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  ChevronUp,
  FileText,
  LoaderCircle,
  Sparkles
} from 'lucide-react'
import { pad2 } from '../../../shared/format'
import { getLocale, t } from '../../../shared/i18n'
import { reviewTotals } from '../../../shared/review-totals'
import type {
  DashboardSnapshot,
  GanttRow,
  ReviewFactsSnapshot,
  ReviewRange,
  ReviewReport
} from '../../../shared/types'
import { DashboardDecisions, type DashboardDecisionActions } from './DashboardDecisions'
import {
  dashboardOverview,
  buildReviewRecommendationsHandoffPrompt
} from '../utils/dashboard-review'
import { formatDateTimeShort, formatDurationChinese as duration } from '../utils/gantt-math'
import { TOOL_META } from '../utils/ui-tokens'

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

function ExecutionHealthStrip({ facts }: { facts: ReviewFactsSnapshot }) {
  const flowLabel = facts.flowEfficiencyPct !== null ? `${facts.flowEfficiencyPct}%` : '—'
  return (
    <div className="rounded-md border border-[#EBEDF0] bg-[#FAFBFD] px-3 py-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[#646A73] tabular-nums">
      <span className="font-medium text-[#1F2329]">
        {t('完成 {0}/{1}', facts.completedCount, facts.totalTasks)}
      </span>
      <span>{t('待审 {0}', facts.reviewPendingCount)}</span>
      <span className={facts.blockerCount > 0 ? 'font-medium text-[#B42318]' : ''}>
        {t('阻塞 {0}', facts.blockerCount)}
      </span>
      <span>{t('未启动 {0}', facts.unstartedCount)}</span>
      {facts.dependencyBlockedCount > 0 && (
        <span className="text-[#B54708]">{t('前置阻塞 {0}', facts.dependencyBlockedCount)}</span>
      )}
      <span>{t('流效率 {0}', flowLabel)}</span>
      {facts.highTurnReworkCount > 0 && (
        <span className="text-[#B54708]">{t('高轮返工 {0}', facts.highTurnReworkCount)}</span>
      )}
    </div>
  )
}

function Sources({ report, rows, open }: {
  report: ReviewReport; rows: GanttRow[]; open: (row: GanttRow) => void
}) {
  const identity = ({ taskKey, tool, sessionId }: Pick<GanttRow, 'taskKey' | 'tool' | 'sessionId'>) =>
    JSON.stringify([taskKey, tool, sessionId])
  const targets = new Map(rows.map(row => [identity(row), row]))
  return (
    <details className="border-t border-border pt-3 text-xs">
      <summary className="cursor-pointer font-medium">{t('报告来源')} · {report.items.length}</summary>
      <div className="mt-2 divide-y divide-border">
        {report.items.map(item => {
          const row = targets.get(identity(item))
          return (
            <button type="button" key={identity(item)} disabled={!row} onClick={() => row && open(row)}
              title={row ? t('打开任务详情') : t('该会话不在当前筛选结果中')}
              className="w-full text-left py-2 flex gap-2 items-center enabled:cursor-pointer enabled:hover:text-primary">
              <span className="flex-1 min-w-0">
                <span className="block break-all">{item.projectName || t('未关联项目')} · {item.taskTitle}</span>
                <span className="block text-text-secondary truncate text-[11px]">
                  {TOOL_META[item.tool].label} · {item.source === 'cached_summary' ? t('已用缓存摘要') : t('使用问答摘录')}
                  {row?.sessionTitle && ` · ${row.sessionTitle}`}
                </span>
              </span>
              <span className="tabular-nums">{duration(item.activeMs)}</span>
              {row && <ArrowUpRight className="size-3.5 text-primary" />}
            </button>
          )
        })}
      </div>
    </details>
  )
}

export interface DashboardInlineReviewProps extends DashboardDecisionActions {
  snapshot: DashboardSnapshot
  now: number
  boardRows?: GanttRow[]
  onSelectRow?: (row: GanttRow) => void
  onOpenSettings?: () => void
  onSendToMainChat?: (draftText: string, options?: { ephemeral?: boolean }) => void
}

export function DashboardInlineReview({
  snapshot,
  now,
  boardRows = [],
  onSelectRow,
  onOpenSettings,
  onSendToMainChat,
  onJumpToSubtask,
  onInspect,
  onClearFilters
}: DashboardInlineReviewProps) {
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

  // Clear explicit history selection on midnight rollover so a new day starts fresh.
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
  // Never mistake yesterday's saved report for today's active period unless explicitly selected.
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
    if (!onSendToMainChat) return
    const prompt = buildReviewRecommendationsHandoffPrompt({
      rangeLabel: activeMarkdown ? activeRangeLabel : snapshot.rangeLabel,
      markdown: activeMarkdown,
      snapshot
    })
    onSendToMainChat(prompt, { ephemeral: false })
  }

  const aiTotals = report ? reviewTotals(report.items) : null
  const showEmptyAiPrompt = !report && !busy && error?.range !== scope
  const canHandoff = Boolean(
    expanded && onSendToMainChat && (activeMarkdown || local.subtaskCount > 0 || local.taskCount > 0)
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
      className="@container rounded-xl border border-[#E5E7EB] bg-white overflow-hidden"
    >
      <DashboardDecisions snapshot={snapshot} local={local} onJumpToSubtask={onJumpToSubtask}
        onInspect={onInspect} onClearFilters={onClearFilters} />
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className={`w-full cursor-pointer border-t border-[#EBEDF0] bg-[#FAFBFD] hover:bg-[#F3F6FC] focus-visible:outline-offset-[-2px] flex flex-wrap items-center gap-x-5 gap-y-1.5 px-4 py-2.5 text-left text-xs text-text-secondary [&_b]:font-semibold [&_b]:text-text-primary transition-colors ${
          expanded ? 'border-b' : ''
        }`}
      >
        <span className="flex items-center gap-2 text-[13px] font-semibold text-text-primary">
          <FileText className="size-4 text-primary" />
          {t('复盘报告')}
        </span>
        <span className="flex flex-wrap items-baseline gap-x-1.5 @max-[580px]:order-last">
          {t('任务完成')}
          <b>{local.completedSubtaskCount} / {local.subtaskCount}</b>
          {local.subtaskCount > 0 && (
            <span>({Math.round((local.completedSubtaskCount / local.subtaskCount) * 100)}%)</span>
          )}
        </span>
        <span className="flex items-baseline gap-x-1.5 @max-[580px]:order-last">
          {t('阻塞 / 待审')}
          <b>{local.blockerCount} / {local.reviewPendingCount}</b>
        </span>
        <span className="ml-auto flex items-center gap-1 font-semibold text-primary whitespace-nowrap">
          {generating && <LoaderCircle className="size-3 animate-spin" />}
          {expanded ? t('收起') : t('查看复盘')}
          {expanded ? <ChevronUp className="size-3.5" /> : <ChevronRight className="size-3.5" />}
        </span>
      </button>

      {expanded && (
        <div className="px-4 py-2.5 border-b border-[#EBEDF0] flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex flex-wrap rounded-lg border border-[#DEE0E3] bg-[#F5F6F7] p-0.5 text-[11px] whitespace-nowrap">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                aria-pressed={scope === tab.id}
                disabled={!!generating && tab.id !== generating}
                onClick={() => setScope(tab.id)}
                className={`px-2.5 py-0.5 rounded-md transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-wait inline-flex items-center gap-1 ${
                  scope === tab.id
                    ? 'bg-white text-[#245BDB] font-semibold shadow-2xs'
                    : 'text-[#646A73] hover:text-[#1F2329]'
                }`}
              >
                <span>{tab.label}</span>
                {tab.id === generating && <LoaderCircle className="w-3 h-3 animate-spin" />}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {showHistorySelector && (
              <select
                aria-label={t('查看历史复盘')}
                value={selectValue}
                onChange={(e) => {
                  const val = e.target.value
                  setSelectedDayKeyByScope((prev) => ({ ...prev, [scope]: val }))
                }}
                className="h-[26px] rounded-md border border-[#DEE0E3] bg-white px-2 text-[11px] text-[#1F2329] cursor-pointer"
              >
                {!activePeriodReport && (
                  <option value="">{t('当前周期（未生成）')}</option>
                )}
                {history.map((item) => (
                  <option key={item.id ?? item.dayKey} value={item.dayKey ?? ''}>
                    {item.dayKey}
                  </option>
                ))}
              </select>
            )}
            {!showEmptyAiPrompt && (
              <button
                type="button"
                disabled={!!generating}
                onClick={() => void generate(scope)}
                className="h-[26px] px-2.5 inline-flex items-center gap-1.5 text-[11px] font-medium text-white bg-[#245BDB] hover:bg-[#1D4ED8] disabled:opacity-60 rounded-md cursor-pointer"
              >
                {busy ? <LoaderCircle className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                <span>{busy ? t('正在合成复盘...') : activePeriodReport ? t('重新生成') : t('生成 AI 复盘')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* Inline Card Body */}
      {expanded && (
        <div className="p-4 space-y-3">
          <p className="text-xs text-[#646A73]">
            {t('日报和周报包含该时段内所有已关联任务，不受看板筛选影响。')}{' '}
            {t('点击生成后，会将任务摘要或对话摘录发送给当前模型。')}
          </p>
          {error?.range === scope && (
            <div
              role="alert"
              className="p-3 rounded-lg bg-[#FEF3F2] border border-[#FECDCA] text-xs text-[#B42318] flex items-center justify-between gap-2"
            >
              <span className="break-all">{error.message}</span>
              {isLlmConfigError(error.message) && onOpenSettings && (
                <button
                  type="button"
                  onClick={onOpenSettings}
                  className="shrink-0 font-medium underline cursor-pointer"
                >
                  {t('打开设置')}
                </button>
              )}
            </div>
          )}

          {showEmptyAiPrompt && (
            <div className="rounded-lg border border-dashed border-[#D0D5DD] bg-[#FAFBFD] px-4 py-4 flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-[#646A73] leading-relaxed min-w-[200px] flex-1">
                <div className="font-medium text-[#1F2329]">{emptyPromptTitle}</div>
                <p className="mt-0.5">
                  {t(
                    '将自动统计{0}内有计划或有 AI 问答活跃的已关联任务，汇总活跃耗时与关键产出。',
                    emptyPromptWindowLabel
                  )}
                </p>
              </div>
              <button
                type="button"
                disabled={!!generating}
                onClick={() => void generate(scope)}
                className="h-[30px] px-3 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-[#245BDB] hover:bg-[#1D4ED8] disabled:opacity-60 rounded-md cursor-pointer shrink-0"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>{t('生成 AI 复盘')}</span>
              </button>
            </div>
          )}

          {busy && !report && (
            <div className="py-6 flex items-center justify-center gap-2 text-xs text-[#646A73]">
              <LoaderCircle className="w-4 h-4 animate-spin text-[#245BDB]" />
              <span>{t('正在汇总会话记录并合成 AI 复盘报告...')}</span>
            </div>
          )}

          {report && aiTotals && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#646A73]">
                <span>
                  {t('统计周期')} · {formatDateTimeShort(report.startAt)} – {formatDateTimeShort(report.endAt)}
                </span>
                <span className="tabular-nums">
                  {t('纳入任务')} {aiTotals.taskCount} · {t('会话数')} {aiTotals.sessionCount} · {t('AI 活跃耗时')} {duration(aiTotals.activeMs)}
                </span>
              </div>

              {report.facts && <ExecutionHealthStrip facts={report.facts} />}

              <div className="max-h-[360px] overflow-y-auto markdown-body text-xs bg-[#FAFBFD] border border-[#EBEDF0] rounded-lg p-3.5">
                <MarkdownContent>{report.markdown}</MarkdownContent>
              </div>

              {report.items.length > 0 && onSelectRow && (
                <Sources report={report} rows={boardRows} open={onSelectRow} />
              )}
            </div>
          )}
        </div>
      )}

      {/* Closed-loop Handoff Bar: Connect Metrics & Review -> Main Chat -> Tomorrow's Plan */}
      {canHandoff && (
        <div className="px-4 py-2 border-t border-[#EBEDF0] bg-[#FAFBFD] flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-[#8F959E] font-medium">
              {t('承上启下 · 联动右侧主会话')}
            </span>
            <span className="text-[10px] px-1.5 py-0.5 rounded bg-white border border-[#EBEDF0] text-[#646A73]">
              {activeMarkdown ? t('基于当前 AI 复盘') : t('基于本地快照（零等待）')}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={handleSendRecommendationsToMainChat}
              className="h-[26px] px-2.5 rounded-md border border-[#C7D7FE] bg-[#EEF3FF] hover:bg-[#E0EAFF] text-[11px] font-semibold text-[#245BDB] inline-flex items-center gap-1 cursor-pointer transition-colors"
            >
              <CalendarClock className="w-3 h-3" />
              <span>{t('将参考建议带入主会话')}</span>
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
