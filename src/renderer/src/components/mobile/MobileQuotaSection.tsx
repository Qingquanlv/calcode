import { useState } from 'react'
import { AlertTriangle, ChevronRight, RefreshCw } from 'lucide-react'
import { getLocale, t } from '../../../../shared/i18n'
import type { QuotaSnapshot } from '../../../../shared/types'
import {
  buildMergedQuotaRows,
  formatQuotaBalance,
  formatQuotaPct,
  primaryQuotaSummary
} from '../../utils/quota-format'
import { ProviderBrandIcon } from '../ProviderBrandIcon'
import { QuotaOverviewList } from '../QuotaOverviewList'
import { MobileBottomSheet } from './MobileBottomSheet'

function mobilePctColor(pct: number): string {
  if (pct >= 100) return 'var(--m-danger, #DC2626)'
  if (pct >= 80) return 'var(--m-warn, #D97706)'
  return 'var(--m-text-primary)'
}

export function MobileQuotaList({
  snapshot,
  nowMs,
  busy,
  onRefresh
}: {
  snapshot: QuotaSnapshot
  nowMs: number
  busy: boolean
  onRefresh: () => void
}) {
  const rows = buildMergedQuotaRows(snapshot, nowMs)
  return (
    <div
      className="overflow-hidden rounded-2xl"
      style={{
        backgroundColor: 'var(--m-surface-elevated)',
        border: '1px solid var(--m-border)'
      }}
    >
      <QuotaOverviewList rows={rows} now={nowMs} checkedAt={snapshot.checkedAt} variant="mobile" />
      <div
        className="flex items-center justify-between px-3.5 py-2 text-[11px]"
        style={{ borderTop: '1px solid var(--m-border)', color: 'var(--m-text-muted)' }}
      >
        <span>{t('检查时间：{0}', new Date(snapshot.checkedAt).toLocaleTimeString(getLocale()))}</span>
        <button
          type="button"
          disabled={busy}
          onClick={onRefresh}
          className="inline-flex items-center gap-1 font-medium disabled:opacity-50"
          style={{ color: 'var(--m-primary)' }}
        >
          <RefreshCw className={busy ? 'size-3 animate-spin' : 'size-3'} />
          <span>{t('刷新配额')}</span>
        </button>
      </div>
    </div>
  )
}

export function MobileQuotaStrip({
  snapshot,
  nowMs,
  busy,
  onRefresh
}: {
  snapshot: QuotaSnapshot | null
  nowMs: number
  busy: boolean
  onRefresh: () => void
}) {
  const [sheetOpen, setSheetOpen] = useState(false)
  const rows = buildMergedQuotaRows(snapshot, nowMs)
  if (!snapshot || rows.length === 0) return null

  const compact = new Intl.NumberFormat(getLocale(), { notation: 'compact', maximumFractionDigits: 1 })

  return (
    <>
      <section className="sectionwrap" data-mobile-quota-strip="">
        <button
          type="button"
          onClick={() => setSheetOpen(true)}
          aria-label={t('使用量')}
          className="flex w-full items-center gap-2 rounded-2xl px-3 py-2 text-xs tabular-nums touch-manipulation"
          style={{
            backgroundColor: 'var(--m-surface-elevated)',
            border: '1px solid var(--m-border)',
            color: 'var(--m-text-secondary)'
          }}
        >
          <span className="shrink-0 text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
            {t('已用')}
          </span>
          <div className="flex min-w-0 flex-1 items-center gap-3 overflow-x-auto whitespace-nowrap [scrollbar-width:none]">
            {rows.map(({ item, preset }) => {
              const summary = primaryQuotaSummary(item)
              const primaryBalance = item.prepaidBalance?.entries[0] ?? null
              const local = item.localUsage

              return (
                <span key={item.id} className="inline-flex shrink-0 items-center gap-1">
                  <ProviderBrandIcon presetId={preset ?? 'custom'} />
                  {summary ? (
                    <span className="font-medium" style={{ color: mobilePctColor(summary.pct) }}>
                      {formatQuotaPct(summary.pct)}
                    </span>
                  ) : item.prepaidBalance ? (
                    <span
                      className="font-medium"
                      style={{
                        color:
                          item.prepaidBalance.available && (primaryBalance?.total ?? 0) > 0
                            ? 'var(--m-text-primary)'
                            : 'var(--m-danger, #DC2626)'
                      }}
                    >
                      {primaryBalance ? formatQuotaBalance(primaryBalance) : t('余额不足')}
                    </span>
                  ) : local?.tokens7d != null ? (
                    <span className="text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
                      {compact.format(local.tokens7d)}
                    </span>
                  ) : (
                    <AlertTriangle className="size-3" style={{ color: 'var(--m-text-muted)' }} />
                  )}
                </span>
              )
            })}
          </div>
          <ChevronRight className="size-4 shrink-0" style={{ color: 'var(--m-text-muted)' }} />
        </button>
      </section>

      <MobileBottomSheet
        isOpen={sheetOpen}
        title={`${t('使用量')} · ${t('所有智能体')}`}
        onClose={() => setSheetOpen(false)}
      >
        <div className="pb-2">
          <MobileQuotaList snapshot={snapshot} nowMs={nowMs} busy={busy} onRefresh={onRefresh} />
        </div>
      </MobileBottomSheet>
    </>
  )
}
