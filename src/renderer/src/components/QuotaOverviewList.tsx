import { useState, type CSSProperties } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight } from 'lucide-react'
import { getLocale, t } from '../../../shared/i18n'
import type { QuotaItem, QuotaWindow } from '../../../shared/types'
import {
  formatQuotaBalance,
  formatQuotaPct,
  formatQuotaRemaining,
  primaryQuotaSummary,
  quotaReasonLabel,
  quotaRemainingPct,
  type MergedQuotaRow
} from '../utils/quota-format'
import { ProviderBrandIcon } from './ProviderBrandIcon'

export type QuotaVariant = 'desktop' | 'mobile'

const THEME_VARS: Record<QuotaVariant, CSSProperties> = {
  desktop: {
    '--q-bg': '#FFFFFF',
    '--q-card': '#FFFFFF',
    '--q-expanded': 'rgba(248, 250, 252, 0.72)',
    '--q-border': '#F1F5F9',
    '--q-card-border': 'rgba(226, 232, 240, 0.75)',
    '--q-icon-bg': 'rgba(241, 245, 249, 0.9)',
    '--q-text': '#0F172A',
    '--q-secondary': '#475569',
    '--q-muted': '#94A3B8',
    '--q-warn': '#B45309',
    '--q-warn-bg': '#FFFBEB',
    '--q-danger': '#B91C1C',
    '--q-ok': '#047857',
    '--q-bar-track': 'rgba(226, 232, 240, 0.9)',
    '--q-bar-idle': '#94A3B8',
    '--q-bar-warn': '#F59E0B',
    '--q-bar-danger': '#EF4444'
  } as CSSProperties,
  mobile: {
    '--q-bg': 'transparent',
    '--q-card': 'transparent',
    '--q-expanded': 'transparent',
    '--q-border': 'var(--m-border)',
    '--q-card-border': 'transparent',
    '--q-icon-bg': 'transparent',
    '--q-text': 'var(--m-text-primary)',
    '--q-secondary': 'var(--m-text-secondary)',
    '--q-muted': 'var(--m-text-muted)',
    '--q-warn': 'var(--m-warn, #D97706)',
    '--q-warn-bg': 'transparent',
    '--q-danger': 'var(--m-danger, #DC2626)',
    '--q-ok': 'var(--m-success, #059669)',
    '--q-bar-track': 'var(--m-surface-variant, rgba(148,163,184,0.25))',
    '--q-bar-idle': 'var(--m-text-muted, #94A3B8)',
    '--q-bar-warn': 'var(--m-warn, #F59E0B)',
    '--q-bar-danger': 'var(--m-danger, #EF4444)'
  } as CSSProperties
}

function pctColor(pct: number): string {
  if (pct >= 100) return 'var(--q-danger)'
  if (pct >= 80) return 'var(--q-warn)'
  return 'var(--q-text)'
}

function barColor(pct: number): string {
  if (pct >= 100) return 'var(--q-bar-danger)'
  if (pct >= 80) return 'var(--q-bar-warn)'
  return 'var(--q-bar-idle)'
}

export function pctToneClass(pct: number): string {
  if (pct >= 100) return 'text-red-700 font-medium'
  if (pct >= 80) return 'text-amber-700 font-medium'
  return 'text-slate-900 font-medium'
}

export function QuotaMiniBar({ pct, label }: { pct: number; label?: string }) {
  const remaining = quotaRemainingPct(pct)
  return (
    <span
      className="relative inline-flex h-1.5 w-10 shrink-0 overflow-hidden rounded-full"
      style={{ backgroundColor: 'var(--q-bar-track, rgba(226,232,240,0.9))' }}
    >
      <progress className="sr-only" value={remaining} max={100} aria-label={label ?? t('使用量')} />
      <span
        className="h-full rounded-full transition-[width] duration-300"
        style={{
          width: `${remaining > 0 ? Math.max(10, remaining) : 0}%`,
          backgroundColor: barColor(pct)
        }}
      />
    </span>
  )
}

function DetailMeter({ label, value, now }: { label: string; value: QuotaWindow | null; now: number }) {
  const pct = value?.usedPct ?? 0
  const remaining = quotaRemainingPct(pct)
  const reset = value?.resetAt
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span style={{ color: 'var(--q-secondary)' }}>{label}</span>
        {value ? (
          <span className="flex items-center gap-1.5 tabular-nums">
            <span className="font-medium" style={{ color: pctColor(pct) }}>
              {pct >= 80 && <AlertTriangle className="mr-0.5 inline size-3" />}
              {t('剩余 {0}%', remaining)}
              {pct >= 100 && ` ${t('已用尽')}`}
            </span>
            {reset != null && (
              <span style={{ color: 'var(--q-muted)' }}>
                · {t('距重置还有 {0}', formatQuotaRemaining(reset - now))}
              </span>
            )}
          </span>
        ) : (
          <span style={{ color: 'var(--q-muted)' }}>—</span>
        )}
      </div>
      {value && (
        <>
          <progress className="block h-1.5 w-full accent-blue-600" value={remaining} max={100} aria-label={label} />
          {reset != null && (
            <p className="text-[11px]" style={{ color: 'var(--q-muted)' }}>
              {t('重置于 {0}', new Date(reset).toLocaleString(getLocale()))}
            </p>
          )}
        </>
      )}
    </div>
  )
}

function QuotaItemDetails({ item, now, checkedAt }: { item: QuotaItem; now: number; checkedAt: number }) {
  const local = item.localUsage
  const hasGroups = Boolean(item.groups?.length)
  const hasWindows = !hasGroups && (item.window5h != null || item.windowWeek != null)
  const hasBalance = Boolean(item.prepaidBalance)
  const isLocalOnly = !hasGroups && !hasWindows && !hasBalance && local != null
  const cardStyle: CSSProperties = {
    backgroundColor: 'var(--q-card)',
    border: '1px solid var(--q-card-border)'
  }

  return (
    <div className="space-y-2.5 text-xs" style={{ color: 'var(--q-secondary)' }}>
      {item.unavailableReason && !isLocalOnly && (
        <p
          className="quota-warning rounded-lg px-2.5 py-1.5 text-[11px]"
          style={{ backgroundColor: 'var(--q-warn-bg)', color: 'var(--q-warn)' }}
        >
          {quotaReasonLabel(item.unavailableReason)}
        </p>
      )}

      {hasGroups && (
        <div className="space-y-2">
          {item.groups!.map((group) => (
            <div key={group.id} className="quota-block space-y-1.5 rounded-lg p-2.5" style={cardStyle}>
              <div className="font-medium" style={{ color: 'var(--q-text)' }}>{group.label}</div>
              {group.window5h && <DetailMeter label="5h" value={group.window5h} now={now} />}
              {group.windowWeek && <DetailMeter label={t('周')} value={group.windowWeek} now={now} />}
            </div>
          ))}
        </div>
      )}

      {hasWindows && (
        <div className="quota-block space-y-2 rounded-lg p-2.5" style={cardStyle}>
          {item.window5h && <DetailMeter label="5h" value={item.window5h} now={now} />}
          {item.windowWeek && <DetailMeter label={t('周')} value={item.windowWeek} now={now} />}
        </div>
      )}

      {hasBalance && item.prepaidBalance && (
        <div className="quota-block space-y-1.5 rounded-lg p-2.5" style={cardStyle}>
          <div className="flex items-center justify-between">
            <span className="font-medium" style={{ color: 'var(--q-text)' }}>{t('账户余额')}</span>
            <span
              className="font-medium"
              style={{ color: item.prepaidBalance.available ? 'var(--q-ok)' : 'var(--q-danger)' }}
            >
              {item.prepaidBalance.available ? t('余额可用') : t('余额不足')}
            </span>
          </div>
          {item.prepaidBalance.entries.map((entry) => (
            <div key={entry.currency} className="space-y-0.5 pt-1">
              <div className="text-sm font-semibold tabular-nums" style={{ color: 'var(--q-text)' }}>
                {formatQuotaBalance(entry)}
              </div>
              <div className="flex items-center justify-between text-[11px] tabular-nums" style={{ color: 'var(--q-muted)' }}>
                <span>{t('充值余额')}</span>
                <span>{formatQuotaBalance({ ...entry, total: entry.toppedUp })}</span>
              </div>
              <div className="flex items-center justify-between text-[11px] tabular-nums" style={{ color: 'var(--q-muted)' }}>
                <span>{t('赠送余额')}</span>
                <span>{formatQuotaBalance({ ...entry, total: entry.granted })}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {isLocalOnly && (
        <p className="text-[11px]" style={{ color: 'var(--q-muted)' }}>
          {t('仅统计本机 Token 用量（该来源暂未开放账户配额接口）')}
        </p>
      )}

      {local && (
        <div className="quota-block space-y-1 rounded-lg p-2.5" style={cardStyle}>
          <div className="flex items-center justify-between">
            <span style={{ color: 'var(--q-muted)' }}>{t('本机近 5 小时用量')}</span>
            <span className="font-medium tabular-nums" style={{ color: 'var(--q-text)' }}>
              {local.tokens5h != null ? `${local.tokens5h.toLocaleString(getLocale())} tokens` : '—'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span style={{ color: 'var(--q-muted)' }}>{t('本机近 7 天用量')}</span>
            <span className="font-medium tabular-nums" style={{ color: 'var(--q-text)' }}>
              {local.tokens7d != null ? `${local.tokens7d.toLocaleString(getLocale())} tokens` : '—'}
            </span>
          </div>
          <p className="text-[11px]" style={{ color: 'var(--q-muted)' }}>
            {t('按 5 分钟汇总，不代表账户配额')}
          </p>
          {local.partial && (
            <p className="text-[11px]" style={{ color: 'var(--q-warn)' }}>{t('本机用量不完整')}</p>
          )}
        </div>
      )}

      <p className="text-[11px]" style={{ color: 'var(--q-muted)' }}>
        {item.observedAt != null
          ? t('本机最近记录：{0}', new Date(item.observedAt).toLocaleString(getLocale()))
          : t('检查时间：{0}', new Date(checkedAt).toLocaleString(getLocale()))}
      </p>
    </div>
  )
}

export function QuotaOverviewList({
  rows,
  now,
  checkedAt,
  variant = 'desktop'
}: {
  rows: MergedQuotaRow[]
  now: number
  checkedAt: number
  variant?: QuotaVariant
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const compact = new Intl.NumberFormat(getLocale(), { notation: 'compact', maximumFractionDigits: 1 })
  const theme = THEME_VARS[variant]
  const mobile = variant === 'mobile'

  if (rows.length === 0) {
    return (
      <div className="px-4 py-6 text-center text-xs" style={{ ...theme, color: 'var(--q-muted)' }}>
        {t('未启用智能体或 API')}
      </div>
    )
  }

  return (
    <div
      className={variant === 'desktop' ? 'overflow-y-auto' : undefined}
      style={theme}
    >
      {rows.map(({ item, name, preset }, idx) => {
        const expanded = expandedId === item.id
        const summary = primaryQuotaSummary(item)
        const primaryBalance = item.prepaidBalance?.entries[0] ?? null
        const local = item.localUsage

        return (
          <div
            key={item.id}
            style={{
              backgroundColor: 'var(--q-bg)',
              borderTop: idx > 0 ? '1px solid var(--q-border)' : undefined
            }}
          >
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpandedId((prev) => (prev === item.id ? null : item.id))}
              className={`flex w-full items-center justify-between py-2.5 text-left transition-colors hover:bg-black/[0.03] touch-manipulation ${
                mobile ? 'min-h-12 flex-wrap gap-x-2 gap-y-1' : 'gap-2.5 px-4'
              }`}
            >
              <div className={`flex min-w-0 items-center ${mobile ? 'gap-1.5' : 'gap-2.5'}`}>
                <span
                  className="flex size-6 shrink-0 items-center justify-center rounded-full"
                  style={{ backgroundColor: 'var(--q-icon-bg)' }}
                >
                  <ProviderBrandIcon presetId={preset ?? 'custom'} />
                </span>
                <span
                  className={`text-[13px] font-medium ${mobile ? '[overflow-wrap:anywhere]' : 'truncate'}`}
                  style={{ color: 'var(--q-text)' }}
                >
                  {name}
                </span>
              </div>

              <div className={`flex items-center text-xs tabular-nums ${
                mobile ? 'ml-auto max-w-full flex-wrap justify-end gap-x-1.5 gap-y-1 [overflow-wrap:anywhere]' : 'shrink-0 gap-2'
              }`}>
                {summary ? (
                  <>
                    {!mobile && summary.resetAt != null && (
                      <span className="text-[11px]" style={{ color: 'var(--q-muted)' }}>
                        {formatQuotaRemaining(summary.resetAt - now)}
                      </span>
                    )}
                    {summary.groupLabel && (
                      <span className="text-[11px]" style={{ color: 'var(--q-muted)' }}>
                        {summary.groupLabel}
                      </span>
                    )}
                    {!mobile && <QuotaMiniBar pct={summary.pct} label={name} />}
                    <span
                      className={mobile ? 'font-medium' : 'w-10 text-right font-semibold'}
                      style={{ color: pctColor(summary.pct) }}
                    >
                      {mobile ? t('剩余 {0}%', quotaRemainingPct(summary.pct)) : formatQuotaPct(summary.pct)}
                    </span>
                  </>
                ) : item.prepaidBalance ? (
                  <>
                    <span className="text-[11px]" style={{ color: 'var(--q-muted)' }}>{t('账户余额')}</span>
                    <span
                      className="font-semibold"
                      style={{
                        color:
                          item.prepaidBalance.available && (primaryBalance?.total ?? 0) > 0
                            ? 'var(--q-text)'
                            : 'var(--q-danger)'
                      }}
                    >
                      {primaryBalance ? formatQuotaBalance(primaryBalance) : t('余额不足')}
                    </span>
                  </>
                ) : local?.tokens7d != null ? (
                  <>
                    <span className="text-[11px]" style={{ color: 'var(--q-muted)' }}>{t('近 7 天本机')}</span>
                    <span className="font-medium" style={{ color: 'var(--q-text)' }}>
                      {compact.format(local.tokens7d)}
                    </span>
                  </>
                ) : (
                  <span className="text-[11px]" style={{ color: 'var(--q-muted)' }}>
                    {item.unavailableReason ? quotaReasonLabel(item.unavailableReason) : t('暂无记录')}
                  </span>
                )}

                {expanded ? (
                  <ChevronDown className="size-3.5" style={{ color: 'var(--q-muted)' }} />
                ) : (
                  <ChevronRight className="size-3.5" style={{ color: 'var(--q-muted)' }} />
                )}
              </div>
            </button>

            {expanded && (
              <div
                className={mobile ? 'mobile-quota-details' : 'px-4 py-3'}
                style={{
                  backgroundColor: 'var(--q-expanded)',
                  borderTop: mobile ? undefined : '1px solid var(--q-border)'
                }}
              >
                <QuotaItemDetails item={item} now={now} checkedAt={checkedAt} />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
