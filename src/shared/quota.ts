import type { QuotaItem, QuotaWindow } from './types'

// Apply the same expiry rules to cached IPC responses and live renderer countdowns.
export function currentQuota(item: QuotaItem, now: number): QuotaItem {
  if (item.observedAt === null) return item
  const old = now - item.observedAt >= 900_000
  const active = (w: QuotaWindow | null) => w && (w.resetAt === null ? !old : w.resetAt > now) ? w : null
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
