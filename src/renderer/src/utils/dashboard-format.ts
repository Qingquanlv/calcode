import { t } from '../../../shared/i18n'
import { formatTokensCompact } from '../../../shared/format'
import type { DashboardSnapshot } from '../../../shared/types'

export function formatFlowEfficiency(flow: DashboardSnapshot['flow']): string {
  return flow.aiMs + flow.waitMs + flow.askMs > 0 ? flow.flowEfficiencyPct + '%' : '—'
}

export function formatCost(usd: number): string {
  if (usd <= 0) return '$0'
  if (usd < 0.01) return '<$0.01'
  return `$${usd.toFixed(2)}`
}

export const formatTokens = formatTokensCompact

export function formatDurationCompact(ms: number): string {
  if (ms <= 0) return '—'
  const mins = Math.round(ms / 60_000)
  if (mins < 60) return `${mins}m`
  const hours = ms / 3600_000
  if (hours < 24) return `${hours.toFixed(1)}h`
  return t('{0}天', (hours / 24).toFixed(1))
}

export function formatHours(ms: number): string {
  if (ms <= 0) return '0h'
  const mins = Math.round(ms / 60_000)
  return mins < 60 ? `${mins}m` : `${(ms / 3600_000).toFixed(1)}h`
}
