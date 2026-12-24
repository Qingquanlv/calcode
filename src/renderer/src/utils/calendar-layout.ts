import type { CalendarEventItem } from '../../../shared/types'
import { overlapsRange } from '../../../shared/calendar-events'
import { localGridMinute, localGridTime } from './calendar-shortcuts'

export const CALENDAR_HOUR_HEIGHT = 54

/**
 * Minimum start-time gap (minutes) before a later event is allowed to cascade
 * on top of an earlier active event without covering its header title.
 */
const HEADER_CLEAR_MINUTES = 25
const MIN_VISUAL_DURATION_MINUTES = 20
const MAX_BASE_COLUMNS = 3
const MAX_INDENT_LEVEL = 4

export interface PositionedEvent {
  event: CalendarEventItem
  topPx: number
  heightPx: number
  /** Horizontal start as a percentage (0–100) of the day column. */
  leftPct: number
  /** Horizontal width as a percentage (0–100) of the day column. */
  widthPct: number
  /** Number of cascading left-edge indents so underlying left color bars remain visible. */
  indentLevel: number
  /** Monotonic stacking order within the day column (earlier/longer behind, later on top). */
  zIndex: number
}

interface EventSpan {
  event: CalendarEventItem
  startMin: number
  endMin: number
  effectiveEndMin: number
  topPx: number
  heightPx: number
}

interface PlacedSpan extends EventSpan {
  left: number // 0..1
  right: number // 0..1
  indentLevel: number
  zIndex: number
}

interface Slot {
  left: number
  right: number
}

/**
 * macOS Calendar-style cascading + column layout for timed events in one day column.
 *
 * Instead of squashing every event in a connected overlap graph into `1/N` slivers:
 * 1. Events starting within `HEADER_CLEAR_MINUTES` (simultaneous wave) sit side-by-side
 *    so their title headers never collide.
 * 2. Events starting later (`>= HEADER_CLEAR_MINUTES` after active events) cascade on top
 *    with a subtle left-edge indent so earlier events keep wide readable headers AND visible
 *    left color bars.
 * 3. Newly freed horizontal slots are reused at `indentLevel = 0` before cascading deeper.
 */
export function layoutDayTimedEvents(
  events: CalendarEventItem[],
  dayStartMs: number,
  hourHeight = CALENDAR_HOUR_HEIGHT
): PositionedEvent[] {
  const dayEndMs = localGridTime(dayStartMs, 1440)
  const spans: EventSpan[] = events
    .filter((ev) => !ev.allDay && overlapsRange(ev, dayStartMs, dayEndMs))
    .map((event) => {
      const clippedStart = Math.max(event.startAt, dayStartMs)
      const clippedEnd = Math.min(event.endAt, dayEndMs)
      const startMin = localGridMinute(clippedStart)
      const endMin = clippedEnd === dayEndMs ? 1440 : localGridMinute(clippedEnd)
      const rawDur = endMin > startMin ? endMin - startMin : (clippedEnd - clippedStart) / 60_000
      const durMin = Math.max(MIN_VISUAL_DURATION_MINUTES, rawDur)
      return {
        event,
        startMin,
        endMin: Math.max(startMin, endMin),
        effectiveEndMin: startMin + durMin,
        topPx: (startMin / 60) * hourHeight,
        heightPx: Math.max(22, (durMin / 60) * hourHeight)
      }
    })
    .sort(
      (a, b) =>
        a.startMin - b.startMin ||
        b.effectiveEndMin - a.effectiveEndMin ||
        a.event.eventId.localeCompare(b.event.eventId)
    )

  if (spans.length === 0) return []

  // Split into connected overlapping clusters
  const clusters: EventSpan[][] = []
  let current: EventSpan[] = []
  let clusterMaxEnd = -Infinity
  for (const span of spans) {
    if (current.length === 0 || span.startMin < clusterMaxEnd) {
      current.push(span)
      clusterMaxEnd = Math.max(clusterMaxEnd, span.effectiveEndMin)
    } else {
      clusters.push(current)
      current = [span]
      clusterMaxEnd = span.effectiveEndMin
    }
  }
  if (current.length > 0) clusters.push(current)

  const positioned: PositionedEvent[] = []

  for (const cluster of clusters) {
    // Group consecutive spans with colliding headers into simultaneous start waves
    const waves: EventSpan[][] = []
    for (const span of cluster) {
      const lastWave = waves[waves.length - 1]
      if (!lastWave || span.startMin - lastWave[0].startMin >= HEADER_CLEAR_MINUTES) {
        waves.push([span])
      } else {
        lastWave.push(span)
      }
    }

    const placed: PlacedSpan[] = []
    let baseSlots: Slot[] = [{ left: 0, right: 1 }]
    let layerSeq = 0

    const activeOverlapCount = (slot: Slot, atMin: number): { count: number; maxIndent: number; earliestEnd: number } => {
      let count = 0
      let maxIndent = -1
      let earliestEnd = Infinity
      for (const p of placed) {
        if (p.effectiveEndMin <= atMin) continue
        if (p.left < slot.right - 0.001 && p.right > slot.left + 0.001) {
          count += 1
          if (Math.abs(p.left - slot.left) < 0.001) {
            maxIndent = Math.max(maxIndent, p.indentLevel)
          }
          earliestEnd = Math.min(earliestEnd, p.effectiveEndMin)
        }
      }
      return { count, maxIndent, earliestEnd }
    }

    const computeIndentForLeftEdge = (left: number, right: number, atMin: number): number => {
      let maxAlignedIndent = -1
      for (const p of placed) {
        if (p.effectiveEndMin <= atMin) continue
        if (p.left < right - 0.001 && p.right > left + 0.001 && Math.abs(p.left - left) < 0.001) {
          maxAlignedIndent = Math.max(maxAlignedIndent, p.indentLevel)
        }
      }
      return Math.min(MAX_INDENT_LEVEL, maxAlignedIndent + 1)
    }

    for (const wave of waves) {
      const waveStartMin = wave[0].startMin
      const k = wave.length

      // Expand base horizontal columns when the first multi-event wave arrives (up to MAX_BASE_COLUMNS)
      if (baseSlots.length === 1 && k > 1) {
        const cols = Math.min(k, MAX_BASE_COLUMNS)
        baseSlots = Array.from({ length: cols }, (_, i) => ({
          left: i / cols,
          right: (i + 1) / cols
        }))
      }

      // Rank candidate base slots: free slots first, then least stacked / earliest-ending slots
      const rankedSlots = baseSlots
        .map((slot, idx) => ({ slot, idx, stats: activeOverlapCount(slot, waveStartMin) }))
        .sort((a, b) => {
          const aFree = a.stats.count === 0 ? 0 : 1
          const bFree = b.stats.count === 0 ? 0 : 1
          if (aFree !== bFree) return aFree - bFree
          if (a.stats.count !== b.stats.count) return a.stats.count - b.stats.count
          if (a.stats.earliestEnd !== b.stats.earliestEnd) {
            return a.stats.earliestEnd - b.stats.earliestEnd
          }
          return a.idx - b.idx
        })

      // Distribute the wave's k events across the ranked slots (splitting a slot if k > baseSlots.length)
      const buckets = new Map<number, EventSpan[]>()
      for (let i = 0; i < k; i++) {
        const chosen = rankedSlots[i % rankedSlots.length]
        const list = buckets.get(chosen.idx) ?? []
        list.push(wave[i])
        buckets.set(chosen.idx, list)
      }

      // Preserve left-to-right order when emitting placed items
      for (const slotIdx of Array.from(buckets.keys()).sort((a, b) => a - b)) {
        const slot = baseSlots[slotIdx]
        const group = buckets.get(slotIdx)!
        const subCount = group.length
        const subWidth = (slot.right - slot.left) / subCount

        for (let subIdx = 0; subIdx < subCount; subIdx++) {
          const span = group[subIdx]
          const left = slot.left + subIdx * subWidth
          const right = left + subWidth
          const indentLevel = computeIndentForLeftEdge(left, right, waveStartMin)
          const zIndex = 10 + Math.min(layerSeq, 14)
          layerSeq += 1

          placed.push({
            ...span,
            left,
            right,
            indentLevel,
            zIndex
          })
        }
      }
    }

    for (const p of placed) {
      positioned.push({
        event: p.event,
        topPx: p.topPx,
        heightPx: p.heightPx,
        leftPct: p.left * 100,
        widthPct: (p.right - p.left) * 100,
        indentLevel: p.indentLevel,
        zIndex: p.zIndex
      })
    }
  }

  return positioned
}
