import { TOOL_LABELS, type ToolType } from '../../../shared/agents'
import { getLocale, t } from '../../../shared/i18n'
import { currentQuota } from '../../../shared/quota'
import type {
  LlmProviderConfig,
  QuotaBalanceEntry,
  QuotaItem,
  QuotaReason,
  QuotaSnapshot
} from '../../../shared/types'
import { toolToBrandPreset } from '../components/ProviderBrandIcon'

export interface MergedQuotaRow {
  item: QuotaItem
  name: string
  preset?: string
  rank: number
}

export function quotaReasonLabel(code: QuotaReason): string {
  return {
    unsupported: t('暂不支持配额'),
    not_signed_in: t('未登录'),
    missing_key: t('未配置密钥'),
    no_sample: t('暂无记录'),
    missing_window: t('仅部分配额窗口可用'),
    invalid_data: t('配额数据不完整'),
    permission_denied: t('无读取权限'),
    timeout: t('读取超时'),
    read_failed: t('读取失败'),
    expired: t('配额记录已过期'),
    outdated: t('数据已过期')
  }[code]
}

export function quotaRemainingPct(usedPct: number): number {
  const clamped = Math.min(100, Math.max(0, usedPct))
  if (clamped >= 100) return 0
  if (clamped <= 0) return 100
  const rounded = Math.round((100 - clamped) * 10) / 10
  if (rounded <= 0) return 0.1
  if (rounded >= 100) return 99.9
  return rounded
}

export function formatQuotaPct(usedPct: number): string {
  const remaining = quotaRemainingPct(usedPct)
  return Number.isInteger(remaining) ? `${remaining}%` : `${remaining.toFixed(1)}%`
}

export function formatQuotaRemaining(ms: number): string {
  if (ms <= 0) return t('{0}秒', 0)
  const minutes = Math.floor(ms / 60000)
  if (minutes >= 1440) {
    const days = Math.floor(minutes / 1440)
    const hours = Math.floor(minutes / 60) % 24
    return hours > 0 ? t('{0}天 {1}小时', days, hours) : t('{0}天', days)
  }
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60)
    const mins = minutes % 60
    return mins > 0 ? t('{0}小时 {1}分钟', hours, mins) : t('{0}小时', hours)
  }
  if (minutes > 0) return t('{0}分钟', minutes)
  return t('{0}秒', Math.ceil(ms / 1000))
}

export function formatQuotaBalance(entry: QuotaBalanceEntry): string {
  const symbol = entry.currency === 'CNY' ? '¥' : entry.currency === 'USD' ? '$' : `${entry.currency} `
  const formatted = entry.total.toLocaleString(getLocale(), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })
  return `${symbol}${formatted}`
}

export function primaryQuotaSummary(
  item: QuotaItem
): { pct: number; resetAt: number | null; groupLabel?: string } | null {
  if (item.groups && item.groups.length > 0) {
    const primary = item.groups[0]
    const w =
      primary.windowWeek && (!primary.window5h || primary.windowWeek.usedPct >= primary.window5h.usedPct)
        ? primary.windowWeek
        : primary.window5h
    if (w) return { pct: w.usedPct, resetAt: w.resetAt, groupLabel: primary.label }
  }
  const summaryWindow =
    item.window5h && (!item.windowWeek || item.window5h.usedPct >= item.windowWeek.usedPct)
      ? item.window5h
      : item.windowWeek
  if (summaryWindow) {
    return { pct: summaryWindow.usedPct, resetAt: summaryWindow.resetAt }
  }
  return null
}

export function buildMergedQuotaRows(
  snapshot: QuotaSnapshot | null | undefined,
  now: number,
  providers?: LlmProviderConfig[]
): MergedQuotaRow[] {
  if (!snapshot) return []
  const rawRows = snapshot.items.map((raw) => {
    const item = currentQuota(raw, now)
    const key = item.id.slice(item.kind.length + 1)
    const provider = providers?.find((p) => p.id === key)
    const agent = item.kind === 'agent' ? (key as ToolType) : null
    return {
      item,
      name: agent ? TOOL_LABELS[agent] : provider?.name || item.label || 'API',
      preset: (agent ? toolToBrandPreset(agent) : provider?.presetId ?? item.presetId) ?? undefined
    }
  })

  const clientIdx = rawRows.findIndex((r) => r.item.id === 'agent:antigravity')
  const cliIdx = rawRows.findIndex((r) => r.item.id === 'agent:agy')
  const merged = [...rawRows]

  if (
    clientIdx >= 0 &&
    cliIdx >= 0 &&
    rawRows[clientIdx].item.groups?.length &&
    rawRows[cliIdx].item.groups?.length
  ) {
    const client = rawRows[clientIdx]
    const cli = rawRows[cliIdx]
    const sumNullable = (a: number | null | undefined, b: number | null | undefined) =>
      a == null && b == null ? null : (a ?? 0) + (b ?? 0)
    const combinedLocal =
      client.item.localUsage || cli.item.localUsage
        ? {
            tokens5h: sumNullable(client.item.localUsage?.tokens5h, cli.item.localUsage?.tokens5h),
            tokens7d: sumNullable(client.item.localUsage?.tokens7d, cli.item.localUsage?.tokens7d),
            partial: Boolean(client.item.localUsage?.partial || cli.item.localUsage?.partial)
          }
        : null
    merged[clientIdx] = {
      ...client,
      name: 'Antigravity',
      item: { ...client.item, localUsage: combinedLocal }
    }
    merged.splice(cliIdx, 1)
  }

  const dshIdx = merged.findIndex((r) => r.item.id === 'agent:deepseek-harness')
  const deepseekApiIdx = merged.findIndex(
    (r) => r.item.kind === 'api' && r.preset === 'deepseek' && Boolean(r.item.prepaidBalance)
  )
  if (dshIdx >= 0 && deepseekApiIdx >= 0) {
    const dsh = merged[dshIdx]
    const api = merged[deepseekApiIdx]
    merged[deepseekApiIdx] = {
      ...api,
      item: { ...api.item, localUsage: dsh.item.localUsage ?? api.item.localUsage }
    }
    merged.splice(dshIdx, 1)
  }

  const rankOf = (item: QuotaItem): number => {
    if (item.usedPct !== null || (item.groups && item.groups.length > 0)) return 0
    if (item.prepaidBalance) return 1
    if (item.localUsage?.tokens7d != null) return 2
    return 3
  }

  return merged
    .map((row, idx) => ({ ...row, rank: rankOf(row.item), originalIndex: idx }))
    .sort((a, b) => a.rank - b.rank || a.originalIndex - b.originalIndex)
    .map(({ originalIndex: _, ...rest }) => rest)
}
