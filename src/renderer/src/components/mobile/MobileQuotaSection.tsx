import { useState } from 'react'
import { ChevronRight, Gauge, RefreshCw } from 'lucide-react'
import { getLocale, t } from '../../../../shared/i18n'
import type { QuotaSnapshot } from '../../../../shared/types'
import { buildMergedQuotaRows, formatQuotaPct, primaryQuotaSummary } from '../../utils/quota-format'
import { QuotaOverviewList } from '../QuotaOverviewList'
import { MobileBottomSheet } from './MobileBottomSheet'

export function MobileQuotaButton({
  location,
  snapshot,
  nowMs,
  busy,
  onRefresh
}: {
  location: 'home' | 'profile'
  snapshot: QuotaSnapshot
  nowMs: number
  busy: boolean
  onRefresh: () => void
}) {
  const [sheetOpen, setSheetOpen] = useState(false)
  const rows = buildMergedQuotaRows(snapshot, nowMs)
  const profile = location === 'profile'
  if (!profile && !rows.length) return null

  // Only compare active quota percentages. Balances and local token totals have different units.
  let peak: { name: string; pct: number } | undefined
  for (const { item, name } of rows) {
    if (item.status === 'error' || item.status === 'stale' || item.status === 'unavailable') continue
    const summary = primaryQuotaSummary(item)
    if (summary && (!peak || summary.pct > peak.pct)) peak = { name, pct: summary.pct }
  }

  return (
    <>
      <button
        type="button"
        className={profile ? 'pref quota-entry' : 'quota-entry'}
        data-tone="brand"
        data-mobile-profile-quota={profile ? '' : undefined}
        data-mobile-quota-strip={profile ? undefined : ''}
        aria-haspopup="dialog"
        aria-expanded={sheetOpen}
        onClick={() => setSheetOpen(true)}
      >
        <Gauge size={profile ? 18 : 15} />
        {profile || !peak ? t('使用量') : <span className="sr-only">{t('使用量')}</span>}
        {peak ? (
          <span className="quota-preview" data-high={peak.pct >= 80 || undefined}>
            {t('{0} 已用 {1}', peak.name, formatQuotaPct(peak.pct))}
          </span>
        ) : profile && <span>{t('所有智能体')}</span>}
        <ChevronRight size={profile ? 15 : 14} />
      </button>

      <MobileBottomSheet isOpen={sheetOpen} title={t('使用量')} onClose={() => setSheetOpen(false)}>
        <QuotaOverviewList rows={rows} now={nowMs} checkedAt={snapshot.checkedAt} variant="mobile" />
        <div className="quota-footer">
          <span>{t('检查时间：{0}', new Date(snapshot.checkedAt).toLocaleTimeString(getLocale()))}</span>
          <button type="button" disabled={busy} onClick={onRefresh}>
            <RefreshCw className={busy ? 'size-3.5 animate-spin' : 'size-3.5'} />
            {t('刷新配额')}
          </button>
        </div>
      </MobileBottomSheet>
    </>
  )
}
