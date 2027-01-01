import { localMidnight } from '../../../shared/day-range'
import { getLocale, t } from '../../../shared/i18n'
import { parseDateTimeLocal, toDateTimeLocalValue, toDateValue } from './local-datetime'

export interface TimeRange {
  rangeStart: number
  rangeEnd: number
  /** A timed interval can span two local midnights without being a date selection. */
  exact?: true
}

export interface TimeWindow extends TimeRange {
  label: string
}

// Date-only input includes the last day. All downstream windows are [start, end).
export function parseTimeRange(from: string, to: string, previous?: TimeRange): TimeRange | null {
  const dateOnly = from.length === 10 && to.length === 10
  if (!dateOnly && (from.length !== 16 || to.length !== 16)) return null
  const endpoint = (label: string, prior?: number) => {
    if (!dateOnly) return parseDateTimeLocal(label, previous?.exact ? prior : undefined)
    // Midnight can be skipped. Only the calendar date must round-trip for a whole day.
    const start = Date.parse(label + 'T00:00')
    return Number.isFinite(start) && toDateValue(start) === label ? start : null
  }
  const rangeStart = endpoint(from, previous?.rangeStart)
  const last = endpoint(to, previous?.rangeEnd)
  if (rangeStart === null || last === null) return null
  const rangeEnd = dateOnly ? localMidnight(last, 1) : last
  if (rangeStart >= rangeEnd) return null
  return dateOnly ? { rangeStart, rangeEnd } : { rangeStart, rangeEnd, exact: true }
}

export function wholeDays({ rangeStart, rangeEnd, exact }: TimeRange): boolean {
  return !exact && [rangeStart, rangeEnd].every(ms => new Date(ms).setHours(0, 0, 0, 0) === ms)
}

export function draftFor(range: TimeRange) {
  const exact = !wholeDays(range)
  const from = toDateTimeLocalValue(range.rangeStart)
  const to = toDateTimeLocalValue(exact ? range.rangeEnd : range.rangeEnd - 1)
  return {
    exact, start: from.slice(0, 10), end: to.slice(0, 10),
    from: exact ? from.slice(11) : '09:00', to: exact ? to.slice(11) : '18:00'
  }
}

export function parseDraft(draft: ReturnType<typeof draftFor>, selection: TimeRange) {
  const start = draft.exact ? `${draft.start}T${draft.from}` : draft.start
  const end = draft.exact ? `${draft.end}T${draft.to}` : draft.end
  return { start, end, range: parseTimeRange(start, end, selection) }
}

export function getDashboardRangePresets(): ReadonlyArray<{ label: string; days: number }> {
  return [
    { label: t('近 3 天'), days: 3 },
    { label: t('近 7 天'), days: 7 },
    { label: t('近 14 天'), days: 14 },
    { label: t('近 30 天'), days: 30 }
  ]
}

export function validateTimeRangeDraft(
  draft: ReturnType<typeof draftFor>,
  selection: TimeRange,
  options?: { maxDays?: number; maxEndDate?: string }
) {
  const { start, end, range } = parseDraft(draft, selection)
  const days = range ? Math.round((range.rangeEnd - range.rangeStart) / 86_400_000) : 0
  let error: string | null = null
  if (!range) {
    const incomplete = !draft.start || !draft.end || (draft.exact && (!draft.from || !draft.to))
    if (!incomplete && draft.start > draft.end) error = t('结束日期不能早于开始日期')
    else if (!incomplete && draft.exact && start >= end) error = t('结束时间必须晚于开始时间')
    else error = t('请输入有效的日期和时间')
  } else if (options?.maxDays && days > options.maxDays) {
    error = t('时间跨度最长支持 1 个月（{0} 天）', options.maxDays)
  } else if (options?.maxEndDate && draft.end > options.maxEndDate) {
    error = t('统计日期不能晚于今天')
  }
  return { start, end, range, days, error }
}

export function replaceDraftDates(base: ReturnType<typeof draftFor>, dates: TimeRange) {
  return {
    ...base,
    start: toDateValue(dates.rangeStart),
    // An exact 00:00 is the exclusive start of the following date.
    end: toDateValue(base.exact && base.to === '00:00' ? dates.rangeEnd : dates.rangeEnd - 1)
  }
}

export interface PreservedExactRange {
  day: number
  selection: TimeRange
}

function isSingleWholeDay(range: TimeRange, day: number): boolean {
  if (!wholeDays(range)) return false
  const start = localMidnight(day)
  return range.rangeStart === start && range.rangeEnd === localMidnight(start, 1)
}

/**
 * Sidebar single-clicks switch immediately to a full day view, temporarily clearing
 * any exact start/end times on `selection`. Snapshot the active exact selection so a
 * follow-up Shift-click or drag restores those times just like the top calendar.
 */
export function preserveExactOnDayOpen(
  selection: TimeRange,
  preserved: PreservedExactRange | null,
  day: number
): PreservedExactRange | null {
  const targetDay = localMidnight(day)
  if (!wholeDays(selection)) return { day: targetDay, selection }
  if (preserved && isSingleWholeDay(selection, preserved.day)) {
    return { day: targetDay, selection: preserved.selection }
  }
  return null
}

/** Keep preserved exact times only while the view remains on the clicked full day. */
export function reconcilePreservedExact(
  selection: TimeRange,
  preserved: PreservedExactRange | null
): PreservedExactRange | null {
  return preserved && isSingleWholeDay(selection, preserved.day) ? preserved : null
}

export function applyPickedDates({
  compact,
  draft,
  selection,
  preserved,
  dates
}: {
  compact: boolean
  draft: ReturnType<typeof draftFor>
  selection: TimeRange
  preserved: PreservedExactRange | null
  dates: TimeRange
}): { draft: ReturnType<typeof draftFor>; applied: TimeRange | null } {
  if (compact) return { draft: replaceDraftDates(draft, dates), applied: null }
  const base = !wholeDays(selection)
    ? selection
    : preserved && isSingleWholeDay(selection, preserved.day)
      ? preserved.selection
      : selection
  const nextDraft = replaceDraftDates(draftFor(base), dates)
  return { draft: nextDraft, applied: parseDraft(nextDraft, base).range }
}

export function shiftTimeRange(range: TimeRange, direction: -1 | 1): TimeRange {
  const { rangeStart, rangeEnd } = range
  const duration = rangeEnd - rangeStart
  const dateOnly = wholeDays(range)
  let next: TimeRange
  if (!dateOnly) {
    const delta = direction * duration
    next = { rangeStart: rangeStart + delta, rangeEnd: rangeEnd + delta, exact: true }
  } else {
    // Local days can contain 23 or 25 hours. Page by calendar dates.
    const days = Math.round(duration / 86_400_000)
    const edge = direction === 1 ? rangeEnd : rangeStart
    const shifted = localMidnight(edge, direction * days)
    next = direction === 1
      ? { rangeStart: rangeEnd, rangeEnd: shifted }
      : { rangeStart: shifted, rangeEnd: rangeStart }
  }
  // Only the displayed endpoints must fit the picker's four-digit year fields.
  const last = dateOnly ? next.rangeEnd - 1 : next.rangeEnd
  return next.rangeStart < next.rangeEnd && new Date(next.rangeStart).getFullYear() >= 1000 &&
    new Date(last).getFullYear() <= 9999 ? next : range
}

export function customTimeWindow(range: TimeRange): TimeWindow {
  const dateOnly = wholeDays(range)
  const offsetChanges = !dateOnly &&
    new Date(range.rangeStart).getTimezoneOffset() !== new Date(range.rangeEnd).getTimezoneOffset()
  const format = new Intl.DateTimeFormat(getLocale(), {
    year: 'numeric', month: getLocale() === 'en' ? 'short' : 'long', day: 'numeric',
    timeZoneName: offsetChanges ? 'shortOffset' : undefined,
    ...(!dateOnly && { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' as const })
  })
  // formatRange can collapse two different instants when the clock turns back.
  const label = offsetChanges
    ? `${format.format(range.rangeStart)} – ${format.format(range.rangeEnd)}`
    : format.formatRange(range.rangeStart, dateOnly ? range.rangeEnd - 1 : range.rangeEnd)
  return { ...range, label }
}
