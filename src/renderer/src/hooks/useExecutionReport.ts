import { useEffect, useMemo, useRef, useState } from 'react'
import { pad2 } from '../../../shared/format'
import { getLocale, t } from '../../../shared/i18n'
import { reviewTotals } from '../../../shared/review-totals'
import type { DashboardSnapshot, ReviewRange, ReviewReport } from '../../../shared/types'
import {
  buildReviewRecommendationsHandoffPrompt,
  dashboardOverview
} from '../utils/dashboard-review'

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

export interface UseExecutionReportOptions {
  snapshot: DashboardSnapshot
  now: number
  isReadOnly?: boolean
  onHandoff?: (prompt: string) => void
}

export function useExecutionReport({
  snapshot,
  now,
  isReadOnly = false,
  onHandoff
}: UseExecutionReportOptions) {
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

  function selectDayKey(dayKey: string) {
    setSelectedDayKeyByScope((prev) => ({ ...prev, [scope]: dayKey }))
  }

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

  function sendRecommendationsToMainChat() {
    if (!onHandoff || isReadOnly) return
    const prompt = buildReviewRecommendationsHandoffPrompt({
      rangeLabel: activeMarkdown ? activeRangeLabel : snapshot.rangeLabel,
      markdown: activeMarkdown,
      snapshot
    })
    onHandoff(prompt)
  }

  const aiTotals = report ? reviewTotals(report.items) : null
  const showEmptyAiPrompt = !report && !busy && error?.range !== scope
  const canGenerate = !isReadOnly && Boolean(typeof window !== 'undefined' && window.api?.generateReview)
  const canHandoff = Boolean(
    expanded &&
      onHandoff &&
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

  return {
    local,
    scope,
    setScope,
    expanded,
    setExpanded,
    tabs,
    history,
    activePeriodReport,
    report,
    showHistorySelector,
    selectValue,
    selectDayKey,
    generating,
    busy,
    error,
    activeMarkdown,
    aiTotals,
    showEmptyAiPrompt,
    canGenerate,
    canHandoff,
    emptyPromptTitle,
    emptyPromptWindowLabel,
    generate,
    sendRecommendationsToMainChat
  }
}
