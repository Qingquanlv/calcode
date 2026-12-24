import type { SessionTurn } from './types'

const DEFAULT_MAX_UNREPLIED_TURN_MS = 30 * 60_000

export interface ActiveInterval {
  start: number
  end: number
}

export interface ActiveTimeOptions {
  /** Cap duration of an unreplied / hung turn so idle or abandoned turns cannot inflate metrics. */
  maxUnrepliedTurnMs?: number
  /** Latest known activity timestamp on the session (e.g. lastMessageTs / endedAt). */
  lastActivityAt?: number | null
}

/** Merges overlapping or adjacent `[start, end]` intervals into a sorted disjoint list. */
export function mergeIntervals(intervals: readonly ActiveInterval[]): ActiveInterval[] {
  const clean = intervals.filter(
    (iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start
  )
  if (clean.length <= 1) return clean.map((iv) => ({ start: iv.start, end: iv.end }))

  const sorted = clean.slice().sort((a, b) => a.start - b.start || a.end - b.end)
  const merged: ActiveInterval[] = []
  let curStart = sorted[0].start
  let curEnd = sorted[0].end

  for (let i = 1; i < sorted.length; i += 1) {
    const next = sorted[i]
    if (next.start <= curEnd) {
      curEnd = Math.max(curEnd, next.end)
    } else {
      merged.push({ start: curStart, end: curEnd })
      curStart = next.start
      curEnd = next.end
    }
  }
  merged.push({ start: curStart, end: curEnd })
  return merged
}

/**
 * Extracts merged disjoint active AI processing intervals clamped to `[windowStart, windowEnd]`.
 * Bounds unreplied/abandoned turns so stale sessions never stretch across an entire day.
 */
export function extractActiveIntervalsInWindow(
  turns: SessionTurn[],
  windowStart: number,
  windowEnd: number,
  now: number,
  options?: ActiveTimeOptions
): ActiveInterval[] {
  if (windowEnd <= windowStart || turns.length === 0) {
    return []
  }

  const maxUnrepliedMs = options?.maxUnrepliedTurnMs ?? DEFAULT_MAX_UNREPLIED_TURN_MS
  const lastActivityAt = options?.lastActivityAt ?? null
  const sortedTurns = [...turns].sort((a, b) => a.userSentAt - b.userSentAt)
  const intervals: ActiveInterval[] = []

  for (let i = 0; i < sortedTurns.length; i += 1) {
    const turn = sortedTurns[i]
    let rawEnd: number
    if (turn.assistantReplyAt !== null) {
      rawEnd = turn.assistantReplyAt
    } else if (i + 1 < sortedTurns.length) {
      rawEnd = Math.min(
        now,
        sortedTurns[i + 1].userSentAt,
        turn.userSentAt + maxUnrepliedMs
      )
    } else {
      const anchor =
        lastActivityAt !== null && Number.isFinite(lastActivityAt) && lastActivityAt >= turn.userSentAt
          ? lastActivityAt
          : turn.userSentAt
      rawEnd = Math.min(now, anchor + maxUnrepliedMs)
    }

    const clampedStart = Math.max(turn.userSentAt, windowStart)
    const clampedEnd = Math.min(rawEnd, windowEnd)
    if (clampedEnd > clampedStart) {
      intervals.push({ start: clampedStart, end: clampedEnd })
    }
  }

  return mergeIntervals(intervals)
}

/**
 * Computes total active AI processing time clamped to `[windowStart, windowEnd]`,
 * merging any overlapping intervals.
 */
export function computeActiveMsInWindow(
  turns: SessionTurn[],
  windowStart: number,
  windowEnd: number,
  now: number,
  options?: ActiveTimeOptions
): number {
  const merged = extractActiveIntervalsInWindow(turns, windowStart, windowEnd, now, options)
  let totalMs = 0
  for (const iv of merged) {
    totalMs += iv.end - iv.start
  }
  return totalMs
}
