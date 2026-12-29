import type { QuotaGroup, QuotaItem, QuotaWindow } from './types'

// Apply the same expiry rules to cached IPC responses and live renderer countdowns.
export function currentQuota(item: QuotaItem, now: number): QuotaItem {
  if (item.observedAt === null) return item
  const old = now - item.observedAt >= 900_000
  if (item.prepaidBalance) {
    if (item.status === 'stale') return item
    if (old) return { ...item, status: 'stale', unavailableReason: 'outdated' }
    return { ...item, status: 'ok', unavailableReason: null }
  }
  const active = (w: QuotaWindow | null, allowZeroNoReset = false) =>
    w && (w.resetAt === null ? (!old || allowZeroNoReset) : w.resetAt > now) ? w : null

  if (item.groups && item.groups.length > 0) {
    const groups: QuotaGroup[] = item.groups.map(group => ({
      ...group,
      window5h: active(group.window5h, group.window5h?.usedPct === 0 && !old),
      windowWeek: active(group.windowWeek, group.windowWeek?.usedPct === 0 && !old)
    })).filter(group => group.window5h !== null || group.windowWeek !== null)
    const primary = groups[0]
    const short = primary?.window5h ?? null
    const week = primary?.windowWeek ?? null
    const summary = short && (!week || short.usedPct >= week.usedPct) ? short : week
    const next = {
      ...item,
      groups: groups.length > 0 ? groups : null,
      window5h: short,
      windowWeek: week,
      usedPct: summary?.usedPct ?? null,
      resetAt: summary?.resetAt ?? null
    }
    if (groups.length === 0) {
      return { ...next, status: 'unavailable', unavailableReason: 'expired' }
    }
    if (item.status === 'stale') return next
    if (old) return { ...next, status: 'stale', unavailableReason: 'outdated' }
    return { ...next, status: 'ok', unavailableReason: null }
  }

  const short = active(item.window5h)
  const week = active(item.windowWeek)
  const summary = short && (!week || short.usedPct >= week.usedPct) ? short : week
  const next = { ...item, window5h: short, windowWeek: week,
    usedPct: summary?.usedPct ?? null, resetAt: summary?.resetAt ?? null }
  if (!summary) {
    if (!item.window5h && !item.windowWeek) return item
    return { ...next, status: 'unavailable', unavailableReason: 'expired' }
  }
  if (item.status === 'stale') return next
  if (old) return { ...next, status: 'stale', unavailableReason: 'outdated' }
  if (short?.resetAt === null || week?.resetAt === null)
    return { ...next, status: 'partial', unavailableReason: 'invalid_data' }
  if (!short || !week) return { ...next, status: 'partial', unavailableReason: 'missing_window' }
  return { ...next, status: 'ok', unavailableReason: null }
}
