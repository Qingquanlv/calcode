import { localMidnight, MAX_CUSTOM_RANGE_DAYS } from '../../../shared/day-range'
import { pad2 } from '../../../shared/format'
import { singlePlannedBlock } from '../../../shared/calendar-events'
import { getLocale, t } from '../../../shared/i18n'
import type {
  DashboardMetricBucket,
  DashboardMetricId,
  DashboardRange,
  DashboardSubtaskRow,
  DashboardTargets,
  DashboardTaskRow,
  GanttRow,
  SessionRuntimeState,
  SessionStatus,
  SessionTokenUsage,
  SessionTurn,
  ToolType
} from '../../../shared/types'
import { calculateTokenCostUsd } from '../token-pricing'

const MAX_ACTIVE_WAIT_GAP_MS = 4 * 3600_000 // Gaps > 4h treated as off-hours / sleep

interface PeriodBounds {
  rangeLabel: string
  prevLabel: string
  startAt: number
  endAt: number
  prevStartAt: number
  prevEndAt: number
  targets: DashboardTargets
}

function formatMd(ms: number, compact = false): string {
  const d = new Date(ms)
  if (!compact && getLocale() === 'en') return d.toLocaleDateString('en', { month: 'short', day: 'numeric' })
  return `${d.getMonth() + 1}/${d.getDate()}`
}

export function computeDashboardRangeBounds(
  range: DashboardRange,
  nowMs: number,
  customStartAt?: number | null,
  customEndAt?: number | null
): PeriodBounds {
  const d = new Date(nowMs)
  const dayStart = localMidnight(nowMs)
  const dayEnd = localMidnight(nowMs, 1) - 1
  const DAY = 24 * 3600_000

  if (range === 'custom') {
    let rawStart =
      typeof customStartAt === 'number' && Number.isFinite(customStartAt)
        ? customStartAt
        : localMidnight(dayStart, -6)
    let rawEnd =
      typeof customEndAt === 'number' && Number.isFinite(customEndAt) ? customEndAt : dayEnd
    if (rawStart > rawEnd) {
      const tmp = rawStart
      rawStart = rawEnd
      rawEnd = tmp
    }
    const endAt = localMidnight(rawEnd, 1) - 1
    const startAt = Math.max(localMidnight(rawStart), localMidnight(endAt, 1 - MAX_CUSTOM_RANGE_DAYS))
    const spanDays = Math.max(1, Math.min(MAX_CUSTOM_RANGE_DAYS, Math.round((endAt - startAt + 1) / DAY)))
    const prevEndAt = startAt - 1
    const prevStartAt = localMidnight(startAt, -spanDays)
    const rangeLabel =
      spanDays === 1 ? formatMd(startAt) : `${formatMd(startAt)}–${formatMd(endAt)}`
    const prevLabel = t('较前{0}天', spanDays)

    return {
      rangeLabel,
      prevLabel,
      startAt,
      endAt,
      prevStartAt,
      prevEndAt,
      targets: {
        taskDelivery: Math.max(1, Math.round((spanDays / 7) * 5)),
        taskOnTimePct: 85,
        taskMedianCycleHours: spanDays <= 1 ? 4.0 : spanDays <= 7 ? 43.2 : 52.8,
        cycleInDays: spanDays > 1,
        subtaskDelivery: Math.max(2, Math.round((spanDays / 7) * 20)),
        subtaskAvgMin: spanDays <= 1 ? 55 : 60,
        subtaskConcurrencyMin: spanDays <= 1 ? 1.5 : 2.0,
        subtaskConcurrencyMax: spanDays <= 1 ? 4.0 : spanDays <= 7 ? 4.5 : 5.0,
        costBudgetUsd: Math.max(15, Math.round((spanDays / 7) * 60))
      }
    }
  }

  if (range === 'today') {
    return {
      rangeLabel: t('今日'),
      prevLabel: t('较昨日'),
      startAt: dayStart,
      endAt: dayEnd,
      prevStartAt: localMidnight(dayStart, -1),
      prevEndAt: dayStart - 1,
      targets: {
        taskDelivery: 2,
        taskOnTimePct: 85,
        taskMedianCycleHours: 4.0,
        cycleInDays: false,
        subtaskDelivery: 6,
        subtaskAvgMin: 55,
        subtaskConcurrencyMin: 1.5,
        subtaskConcurrencyMax: 4.0,
        costBudgetUsd: 18
      }
    }
  }

  if (range === 'week') {
    const weekday = d.getDay() // 0 = Sun
    const mondayOffset = weekday === 0 ? 6 : weekday - 1
    const weekStart = localMidnight(dayStart, -mondayOffset)
    const weekEnd = localMidnight(weekStart, 7) - 1
    return {
      rangeLabel: t('本周'),
      prevLabel: t('较上周'),
      startAt: weekStart,
      endAt: weekEnd,
      prevStartAt: localMidnight(weekStart, -7),
      prevEndAt: weekStart - 1,
      targets: {
        taskDelivery: 5,
        taskOnTimePct: 85,
        taskMedianCycleHours: 43.2, // 1.8 days
        cycleInDays: true,
        subtaskDelivery: 20,
        subtaskAvgMin: 60,
        subtaskConcurrencyMin: 2.0,
        subtaskConcurrencyMax: 4.5,
        costBudgetUsd: 60
      }
    }
  }

  // month (last 30 days / current calendar month)
  const monthStart = new Date(d.getFullYear(), d.getMonth(), 1, 0, 0, 0, 0).getTime()
  const monthEnd = new Date(d.getFullYear(), d.getMonth() + 1, 0, 23, 59, 59, 999).getTime()
  const prevMonthStart = new Date(d.getFullYear(), d.getMonth() - 1, 1, 0, 0, 0, 0).getTime()
  const prevMonthEnd = monthStart - 1
  return {
    rangeLabel: t('本月'),
    prevLabel: t('较上月'),
    startAt: monthStart,
    endAt: monthEnd,
    prevStartAt: prevMonthStart,
    prevEndAt: prevMonthEnd,
    targets: {
      taskDelivery: 16,
      taskOnTimePct: 85,
      taskMedianCycleHours: 52.8, // 2.2 days
      cycleInDays: true,
      subtaskDelivery: 60,
      subtaskAvgMin: 60,
      subtaskConcurrencyMin: 2.0,
      subtaskConcurrencyMax: 5.0,
      costBudgetUsd: 220
    }
  }
}

export function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}

export function formatPctDelta(
  current: number,
  prev: number,
  higherIsBetter: boolean
): { text: string; good: boolean | null } {
  if (prev <= 0 && current <= 0) return { text: t('持平'), good: null }
  if (prev <= 0) return { text: t('新增'), good: higherIsBetter }
  const diffPct = ((current - prev) / prev) * 100
  if (Math.abs(diffPct) < 0.5) return { text: t('持平'), good: null }
  const arrow = diffPct > 0 ? '↑' : '↓'
  const good = diffPct > 0 ? higherIsBetter : !higherIsBetter
  return { text: `${arrow} ${Math.abs(diffPct).toFixed(1)}%`, good }
}

export function formatPpDelta(
  currentPct: number,
  prevPct: number,
  hasPrev: boolean
): { text: string; good: boolean | null } {
  if (!hasPrev) return { text: '—', good: null }
  const diff = currentPct - prevPct
  if (Math.abs(diff) < 0.2) return { text: t('持平'), good: null }
  return {
    text: t('{0} 个百分点', `${diff > 0 ? '↑' : '↓'} ${Math.abs(diff).toFixed(1)}`),
    good: diff > 0
  }
}

/**
 * Computes average and peak concurrency across a list of active intervals using a sweep-line algorithm.
 */
export function computeIntervalConcurrency(
  intervals: Array<{ start: number; end: number }>
): { avgConcurrency: number; peakConcurrency: number; unionMs: number; totalMs: number } {
  const clean = intervals.filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
  if (clean.length === 0) {
    return { avgConcurrency: 0, peakConcurrency: 0, unionMs: 0, totalMs: 0 }
  }

  let totalMs = 0
  const events: Array<{ ts: number; delta: number }> = []
  for (const iv of clean) {
    totalMs += iv.end - iv.start
    events.push({ ts: iv.start, delta: 1 }, { ts: iv.end, delta: -1 })
  }
  events.sort((a, b) => a.ts - b.ts || a.delta - b.delta)

  let active = 0
  let peak = 0
  let unionMs = 0
  let prevTs = events[0].ts

  for (const ev of events) {
    if (active > 0 && ev.ts > prevTs) {
      unionMs += ev.ts - prevTs
    }
    active += ev.delta
    if (active > peak) peak = active
    prevTs = ev.ts
  }

  return {
    avgConcurrency: unionMs > 0 ? Number((totalMs / unionMs).toFixed(2)) : 0,
    peakConcurrency: peak,
    unionMs,
    totalMs
  }
}

export function computeWaitDurations(
  turns: SessionTurn[],
  status: SessionStatus,
  windowStart: number,
  windowEnd: number,
  nowMs: number
): { waitMs: number; askMs: number; humanGapsMs: number[] } {
  let waitMs = 0
  let askMs = 0
  const humanGapsMs: number[] = []
  const clampedNow = Math.min(nowMs, windowEnd)

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]
    const replyAt = turn.assistantReplyAt
    if (replyAt === null) continue
    const nextTurn = turns[i + 1]
    let gapEnd: number | null = null
    if (nextTurn) {
      gapEnd = nextTurn.userSentAt
    } else if (status === 'answered' || status === 'questioning') {
      gapEnd = clampedNow
    }
    if (gapEnd === null || gapEnd <= replyAt) continue
    const rawGap = gapEnd - replyAt
    if (rawGap > MAX_ACTIVE_WAIT_GAP_MS) {
      // Exclude overnight / off-hours gaps from active human latency
      continue
    }
    const overlapStart = Math.max(replyAt, windowStart)
    const overlapEnd = Math.min(gapEnd, windowEnd)
    if (overlapEnd <= overlapStart) continue
    const clampedGap = overlapEnd - overlapStart
    if (turn.isQuestioningBack) {
      askMs += clampedGap
    } else {
      waitMs += clampedGap
    }
    if (nextTurn && nextTurn.userSentAt >= windowStart && nextTurn.userSentAt <= windowEnd) {
      humanGapsMs.push(rawGap)
    }
  }

  return { waitMs, askMs, humanGapsMs }
}

export function resolveRowGroupName(
  row: Pick<GanttRow, 'tagName' | 'linkedProjectName' | 'projectName'>
): string {
  // Group by Tag when tagged, falling back to projectName for untagged calendar tasks.
  return row.tagName?.trim() || row.linkedProjectName?.trim() || row.projectName?.trim() || ''
}

export function resolveRowStateAsOf(
  row: GanttRow,
  localDoneAt: number | undefined,
  stoppedAtByEvent: ReadonlyMap<string, number | null>,
  endAt: number,
  reconstructHistoricalBeforeEnd: boolean
): {
  status: SessionStatus
  endedAt: number | null
  completedAt: number | null
  isManuallyCompleted: boolean
} {
  // Stopping an occurrence closes its automation, but leaves native sessions untouched.
  const block = singlePlannedBlock(row)
  const stoppedAt = block && stoppedAtByEvent.get(block.eventId)
  if (stoppedAt !== undefined && (!reconstructHistoricalBeforeEnd || stoppedAt === null || stoppedAt <= endAt)) {
    return { status: 'cancelled', endedAt: row.endedAt, completedAt: null, isManuallyCompleted: false }
  }

  const rawCompleted = row.status === 'completed' || localDoneAt !== undefined
  const rawDoneAt = localDoneAt ?? (row.status === 'completed' ? row.endedAt : null) ?? null

  if (reconstructHistoricalBeforeEnd && rawCompleted && rawDoneAt !== null && rawDoneAt > endAt) {
    // Row was completed AFTER this comparison period ended (e.g., active yesterday, completed today).
    // Reconstruct its status as of endAt so historical comparison periods do not double-count completions.
    let historicalEndedAt: number | null =
      row.endedAt !== null && row.endedAt <= endAt ? row.endedAt : null
    let historicalStatus: SessionStatus
    if (!row.tool && !row.sessionId) {
      historicalStatus = 'unlinked'
    } else if (row.status !== 'completed') {
      historicalStatus = row.status
    } else {
      const priorTurns = row.turns.filter((turn) => turn.userSentAt <= endAt)
      if (priorTurns.length > 0) {
        const lastTurn = priorTurns[priorTurns.length - 1]
        if (lastTurn.assistantReplyAt === null || lastTurn.assistantReplyAt > endAt) {
          historicalStatus = 'answering'
        } else {
          historicalStatus = lastTurn.isQuestioningBack ? 'questioning' : 'answered'
          historicalEndedAt = historicalEndedAt ?? lastTurn.assistantReplyAt
        }
      } else {
        historicalStatus = 'answered'
      }
    }
    return {
      status: historicalStatus,
      endedAt: historicalEndedAt,
      completedAt: null,
      isManuallyCompleted: false
    }
  }

  if (rawCompleted) {
    return {
      status: 'completed',
      endedAt: rawDoneAt,
      completedAt: rawDoneAt,
      isManuallyCompleted: localDoneAt !== undefined || row.completion === 'local'
    }
  }

  const boundedEndedAt =
    reconstructHistoricalBeforeEnd && row.endedAt !== null && row.endedAt > endAt
      ? null
      : row.endedAt ?? null
  return {
    status: row.status,
    endedAt: boundedEndedAt,
    completedAt: null,
    isManuallyCompleted: false
  }
}

export function buildTrendBuckets(
  range: DashboardRange,
  startAt: number,
  endAt: number
): Array<{ label: string; start: number; end: number }> {
  const DAY = 24 * 3600_000
  const spanDays = Math.max(1, Math.round((endAt - startAt + 1) / DAY))

  if (range === 'today' || (range === 'custom' && spanDays === 1)) {
    const slices = [
      { label: '09:00', h0: 0, h1: 10 },
      { label: '12:00', h0: 10, h1: 13 },
      { label: '15:00', h0: 13, h1: 16 },
      { label: '18:00', h0: 16, h1: 19 },
      { label: '22:00', h0: 19, h1: 24 }
    ]
    return slices.map((s) => ({
      label: s.label,
      start: new Date(startAt).setHours(s.h0, 0, 0, 0),
      end: new Date(startAt).setHours(s.h1, 0, 0, 0) - 1
    }))
  }
  if (range === 'week') {
    const names = [t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六'), t('周日')]
    return names.map((label, idx) => ({
      label,
      start: localMidnight(startAt, idx),
      end: localMidnight(startAt, idx + 1) - 1
    }))
  }
  if (range === 'custom') {
    if (spanDays <= 10) {
      const buckets: Array<{ label: string; start: number; end: number }> = []
      for (let i = 0; i < spanDays; i += 1) {
        const s = localMidnight(startAt, i)
        const e = Math.min(endAt, localMidnight(s, 1) - 1)
        buckets.push({ label: formatMd(s), start: s, end: e })
      }
      return buckets
    }
    // 11..31 days -> 5-7 balanced multi-day buckets
    const stepDays = Math.ceil(spanDays / 6)
    const buckets: Array<{ label: string; start: number; end: number }> = []
    let cursor = startAt
    while (cursor <= endAt) {
      const nextEnd = Math.min(endAt, localMidnight(cursor, stepDays) - 1)
      const startLabel = formatMd(cursor, true)
      const endLabel = formatMd(nextEnd, true)
      const label = startLabel === endLabel ? startLabel : `${startLabel}–${endLabel}`
      buckets.push({ label, start: cursor, end: nextEnd })
      cursor = nextEnd + 1
    }
    return buckets
  }
  // month -> 4 or 5 weekly buckets
  const buckets: Array<{ label: string; start: number; end: number }> = []
  let cursor = startAt
  let weekIdx = 1
  while (cursor <= endAt) {
    const nextEnd = Math.min(endAt, localMidnight(cursor, 7) - 1)
    buckets.push({ label: t('第{0}周', weekIdx), start: cursor, end: nextEnd })
    cursor = nextEnd + 1
    weekIdx += 1
  }
  return buckets
}

interface MetricSeriesInput {
  startAt: number
  endAt: number
  nowMs: number
  cycleInDays: boolean
  doneTasks: DashboardTaskRow[]
  taskDoneAtByGroup: ReadonlyMap<string, number | null>
  effectiveScopedSubs: DashboardSubtaskRow[]
  scopedSubtaskIntervals: Array<{ taskKey: string; intervals: Array<{ start: number; end: number }> }>
  sessionSubtaskKeys: ReadonlyMap<string, Set<string>>
  countedTokenSessions: ReadonlySet<string>
  uniqueSessions: ReadonlyMap<string, { tool: ToolType; sessionId: string; turns: SessionTurn[] }>
  sessionRuntimeMap: ReadonlyMap<string, SessionRuntimeState | null>
  sessionTokenMap: ReadonlyMap<string, SessionTokenUsage>
}

export function buildMetricSeries(
  input: MetricSeriesInput,
  granularity: 'hourly' | 'daily'
): DashboardMetricBucket[] {
  const {
    startAt,
    endAt,
    nowMs,
    cycleInDays,
    doneTasks,
    taskDoneAtByGroup,
    effectiveScopedSubs,
    scopedSubtaskIntervals,
    sessionSubtaskKeys,
    countedTokenSessions,
    uniqueSessions,
    sessionRuntimeMap,
    sessionTokenMap
  } = input

  const effectiveEnd = startAt <= nowMs ? Math.min(endAt, nowMs) : endAt
  const buckets: Array<{ startAt: number; endAt: number; label: string }> = []
  const spanDays = Math.max(1, Math.round((effectiveEnd - startAt + 1) / (24 * 3600_000)))

  if (granularity === 'daily') {
    let dayStart = localMidnight(startAt)
    while (dayStart <= effectiveEnd) {
      const dayEnd = Math.min(endAt, localMidnight(dayStart, 1) - 1)
      buckets.push({ startAt: dayStart, endAt: dayEnd, label: formatMd(dayStart) })
      dayStart = localMidnight(dayStart, 1)
    }
  } else {
    const hourMs = 3600_000
    let cursor = new Date(startAt).setMinutes(0, 0, 0)
    while (cursor <= effectiveEnd) {
      const d = new Date(cursor)
      const hh = `${pad2(d.getHours())}:00`
      const label = spanDays > 1 ? `${formatMd(cursor, true)} ${hh}` : hh
      buckets.push({ startAt: cursor, endAt: cursor + hourMs - 1, label })
      cursor += hourMs
    }
  }
  if (buckets.length === 0) return []

  const bucketCount = buckets.length
  const findIdx = (ts: number): number => {
    if (ts < buckets[0].startAt || ts > buckets[bucketCount - 1].endAt) return -1
    if (granularity === 'hourly') {
      const idx = Math.floor((ts - buckets[0].startAt) / 3600_000)
      return idx >= 0 && idx < bucketCount ? idx : -1
    }
    // Binary search for daily (DST-safe)
    let lo = 0
    let hi = bucketCount - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (ts < buckets[mid].startAt) hi = mid - 1
      else if (ts > buckets[mid].endAt) lo = mid + 1
      else return mid
    }
    return -1
  }

  const taskDoneCount = new Array<number>(bucketCount).fill(0)
  const taskCycles: number[][] = Array.from({ length: bucketCount }, () => [])
  const subDoneCount = new Array<number>(bucketCount).fill(0)
  const subOnTimeCount = new Array<number>(bucketCount).fill(0)
  const subDurSumMs = new Array<number>(bucketCount).fill(0)
  const subDurCount = new Array<number>(bucketCount).fill(0)
  const subIntervalsPerBucket: Array<Array<{ start: number; end: number }>> = Array.from(
    { length: bucketCount },
    () => []
  )
  const tokPerBucket = new Array<number>(bucketCount).fill(0)
  const costPerBucket = new Array<number>(bucketCount).fill(0)
  const activeTasksPerBucket: Array<Set<string>> = Array.from({ length: bucketCount }, () => new Set())

  // Tag-level legacy series (retained for backward compatibility)
  for (const task of doneTasks) {
    const taskDoneAt = taskDoneAtByGroup.get(task.name) ?? null
    if (taskDoneAt === null) continue
    const idx = findIdx(taskDoneAt)
    if (idx < 0) continue
    taskDoneCount[idx] += 1
    if (task.cycleMs > 0) taskCycles[idx].push(task.cycleMs)
  }

  const firstBucketStart = buckets[0].startAt
  const lastBucketEnd = buckets[bucketCount - 1].endAt
  const inBuckets = (ts: number | null | undefined): ts is number =>
    ts !== null && ts !== undefined && ts >= firstBucketStart && ts <= lastBucketEnd

  const latestIntervalEndByTask = new Map<string, number>()
  for (const { taskKey, intervals } of scopedSubtaskIntervals) {
    for (const iv of intervals) {
      if (iv.start > lastBucketEnd || iv.end < firstBucketStart) continue
      const clampedEnd = Math.min(iv.end, lastBucketEnd)
      const prev = latestIntervalEndByTask.get(taskKey)
      if (prev === undefined || clampedEnd > prev) {
        latestIntervalEndByTask.set(taskKey, clampedEnd)
      }
    }
  }

  // Task completion, on-time rate, duration, and fallback active-task membership (by unique taskKey)
  for (const sub of effectiveScopedSubs) {
    if (sub.status === 'completed' && sub.completedAt !== null) {
      const idx = findIdx(sub.completedAt)
      if (idx >= 0) {
        subDoneCount[idx] += 1
        if (sub.overdueMs === 0) subOnTimeCount[idx] += 1
      }
    }
    const dur = sub.aiMs + sub.waitMs + sub.askMs
    const anchorTs =
      (inBuckets(sub.completedAt) ? sub.completedAt : null) ??
      latestIntervalEndByTask.get(sub.taskKey) ??
      (inBuckets(sub.endedAt) ? sub.endedAt : null) ??
      (inBuckets(sub.startedAt) ? sub.startedAt : null) ??
      (dur > 0 ? lastBucketEnd : null)
    if (dur > 0 && anchorTs !== null) {
      const idx = findIdx(anchorTs)
      if (idx >= 0) {
        subDurSumMs[idx] += dur
        subDurCount[idx] += 1
      }
    }
    if (sub.status !== 'unlinked' && anchorTs !== null) {
      const idx = findIdx(anchorTs)
      if (idx >= 0) activeTasksPerBucket[idx].add(sub.taskKey)
    }
  }

  // Task concurrency intervals distributed across overlapped buckets (and mark active tasks in each overlapped bucket)
  for (const { taskKey, intervals } of scopedSubtaskIntervals) {
    for (const iv of intervals) {
      if (iv.start > buckets[bucketCount - 1].endAt || iv.end < buckets[0].startAt) continue
      const i0 = Math.max(0, findIdx(Math.max(iv.start, buckets[0].startAt)))
      const endClamped = Math.min(iv.end, buckets[bucketCount - 1].endAt)
      const i1 = findIdx(endClamped)
      if (i1 < 0) continue
      for (let i = i0; i <= i1; i += 1) {
        const s = Math.max(iv.start, buckets[i].startAt)
        const e = Math.min(iv.end, buckets[i].endAt)
        if (e > s) {
          subIntervalsPerBucket[i].push({ start: s, end: e })
          activeTasksPerBucket[i].add(taskKey)
        }
      }
    }
  }

  const markSessionActiveInBucket = (sKey: string, idx: number) => {
    const keys = sessionSubtaskKeys.get(sKey)
    if (!keys) return
    for (const key of keys) {
      activeTasksPerBucket[idx].add(key)
    }
  }

  // Session tokens & cost distributed across buckets (deduped by session key in scope)
  for (const sKey of countedTokenSessions) {
    const ref = uniqueSessions.get(sKey)
    if (!ref) continue
    const runtime = sessionRuntimeMap.get(sKey)
    const usage = sessionTokenMap.get(sKey)
    const samples = runtime?.tokenSamples
    if (samples && samples.length > 0) {
      for (const sample of samples) {
        if (sample.timestamp < startAt || sample.timestamp > endAt) continue
        const idx = findIdx(sample.timestamp)
        if (idx < 0) continue
        const tot = sample.totalTokens ?? sample.inputTokens + sample.outputTokens
        const costUsd =
          typeof sample.costUsd === 'number' && Number.isFinite(sample.costUsd) && sample.costUsd > 0
            ? sample.costUsd
            : calculateTokenCostUsd(
                ref.tool,
                sample.inputTokens,
                sample.outputTokens,
                sample.cachedTokens
              ).costUsd
        tokPerBucket[idx] += tot
        costPerBucket[idx] += costUsd
        if (tot > 0) markSessionActiveInBucket(sKey, idx)
      }
    } else if (usage && usage.totalTokens > 0) {
      const turns = (runtime?.turns ?? ref.turns).filter((turn) => {
        const turnEnd = turn.assistantReplyAt ?? turn.userSentAt
        return turn.userSentAt <= endAt && turnEnd >= startAt
      })
      if (turns.length > 0) {
        const perTurnTok = usage.totalTokens / turns.length
        const perTurnCost = usage.estimatedCostUsd / turns.length
        for (const turn of turns) {
          const rawTs = turn.assistantReplyAt ?? turn.userSentAt
          const ts = Math.max(firstBucketStart, Math.min(lastBucketEnd, rawTs))
          const idx = findIdx(ts)
          if (idx >= 0) {
            tokPerBucket[idx] += perTurnTok
            costPerBucket[idx] += perTurnCost
            markSessionActiveInBucket(sKey, idx)
          }
        }
      } else {
        const idx = findIdx(effectiveEnd)
        if (idx >= 0) {
          tokPerBucket[idx] += usage.totalTokens
          costPerBucket[idx] += usage.estimatedCostUsd
          markSessionActiveInBucket(sKey, idx)
        }
      }
    }
  }

  // Always match the KPI card & DashboardMetricChart cycle unit (targets.cycleInDays).
  const cycleDivisor = cycleInDays ? 24 * 3600_000 : 3600_000

  return buckets.map((b, i) => {
    const conc = computeIntervalConcurrency(subIntervalsPerBucket[i]).avgConcurrency
    const activeTaskCount = activeTasksPerBucket[i].size
    const bucketTokens = Math.round(tokPerBucket[i])
    const values: Record<DashboardMetricId, number> = {
      task_delivery: taskDoneCount[i],
      task_ontime:
        subDoneCount[i] > 0
          ? Number(((subOnTimeCount[i] / subDoneCount[i]) * 100).toFixed(1))
          : 0,
      task_cycle:
        taskCycles[i].length > 0
          ? Number((median(taskCycles[i]) / cycleDivisor).toFixed(1))
          : 0,
      subtask_delivery: subDoneCount[i],
      subtask_avg_duration:
        subDurCount[i] > 0 ? Math.round(subDurSumMs[i] / subDurCount[i] / 60_000) : 0,
      subtask_concurrency: Number(conc.toFixed(1)),
      total_tokens: bucketTokens,
      est_cost: Number(costPerBucket[i].toFixed(2)),
      avg_tokens_per_task: activeTaskCount > 0 ? Math.round(bucketTokens / activeTaskCount) : 0
    }
    return {
      startAt: b.startAt,
      endAt: b.endAt,
      label: b.label,
      values
    }
  })
}
