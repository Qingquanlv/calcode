export const MAX_CUSTOM_RANGE_DAYS = 31

// Advance by calendar days. The elapsed time between two midnights can be 23 or 25 hours.
export function localMidnight(ms: number, offset = 0): number {
  const date = new Date(ms)
  return +new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset)
}

export function rollingDays(days: number, offset = 1 - days, now = Date.now()) {
  return { rangeStart: localMidnight(now, offset), rangeEnd: localMidnight(now, offset + days) }
}

export function isSameLocalDay(aMs: number, bMs: number): boolean {
  const a = new Date(aMs)
  const b = new Date(bMs)
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}
