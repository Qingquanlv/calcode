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
  type MergedQuotaRow
} from '../utils/quota-format'
import { ProviderBrandIcon } from './ProviderBrandIcon'

export type QuotaVariant = 'desktop' | 'mobile'

function pctToneStyle(pct: number, variant: QuotaVariant): CSSProperties | undefined {
  if (variant !== 'mobile') return undefined
  return {
    color: pct >= 100 ? 'var(--m-danger, #DC2626)' : pct >= 80 ? 'var(--m-warn, #D97706)' : 'var(--m-text-primary)'
  }
}

export function pctToneClass(pct: number): string {
  if (pct >= 100) return 'text-red-700 font-medium'
  if (pct >= 80) return 'text-amber-700 font-medium'
  return 'text-slate-900 font-medium'
}

export function QuotaMiniBar({
  pct,
  label,
  variant = 'desktop'
}: {
  pct: number
  label?: string
  variant?: QuotaVariant
}) {
  const clamped = Math.min(100, Math.max(0, pct))
  const fillClass = pct >= 100 ? 'bg-red-500' : pct >= 80 ? 'bg-amber-500' : 'bg-slate-400'
  const mobileTrack = variant === 'mobile' ? { backgroundColor: 'var(--m-surface-variant, rgba(148,163,184,0.25))' } : undefined
  const mobileFill =
    variant === 'mobile'
      ? {
          width: `${clamped > 0 ? Math.max(10, clamped) : 0}%`,
          backgroundColor:
            pct >= 100 ? 'var(--m-danger, #EF4444)' : pct >= 80 ? 'var(--m-warn, #F59E0B)' : 'var(--m-text-muted, #94A3B8)'
        }
      : { width: `${clamped > 0 ? Math.max(10, clamped) : 0}%` }

  return (
    <span
      className={`relative inline-flex h-1.5 w-10 shrink-0 overflow-hidden rounded-full ${variant === 'desktop' ? 'bg-slate-200/90' : ''}`}
      style={mobileTrack}
    >
      <progress className="sr-only" value={clamped} max={100} aria-label={label ?? t('使用量')} />
      <span
        className={`h-full rounded-full transition-[width] duration-300 ${variant === 'desktop' ? fillClass : ''}`}
        style={mobileFill}
      />
    </span>
  )
}

function DetailMeter({
  label,
  value,
  now,
  variant
}: {
  label: string
  value: QuotaWindow | null
  now: number
  variant: QuotaVariant
}) {
  const pct = value?.usedPct ?? 0
  const reset = value?.resetAt
  const mobile = variant === 'mobile'
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className={mobile ? undefined : 'text-slate-500'} style={mobile ? { color: 'var(--m-text-secondary)' } : undefined}>
          {label}
        </span>
        {value ? (
          <span className="flex items-center gap-1.5 tabular-nums">
            <span className={mobile ? 'font-medium' : pctToneClass(pct)} style={pctToneStyle(pct, variant)}>
              {pct >= 80 && <AlertTriangle className="mr-0.5 inline size-3" />}
              {t('已用 {0}%', Math.floor(pct * 10) / 10)}
              {pct >= 100 && ` ${t('已用尽')}`}
            </span>
            {reset != null && (
              <span className={mobile ? undefined : 'text-slate-400'} style={mobile ? { color: 'var(--m-text-muted)' } : undefined}>
                · {t('距重置还有 {0}', formatQuotaRemaining(reset - now))}
              </span>
            )}
          </span>
        ) : (
          <span className={mobile ? undefined : 'text-slate-400'} style={mobile ? { color: 'var(--m-text-muted)' } : undefined}>
            —
          </span>
        )}
      </div>
      {value && (
        <>
          <progress className="block h-1.5 w-full accent-blue-600" value={pct} max={100} aria-label={label} />
          {reset != null && (
            <p className={mobile ? 'text-[11px]' : 'text-[11px] text-slate-400'} style={mobile ? { color: 'var(--m-text-muted)' } : undefined}>
              {t('重置于 {0}', new Date(reset).toLocaleString(getLocale()))}
            </p>
          )}
        </>
      )}
    </div>
  )
}

function QuotaItemDetails({
  item,
  now,
  checkedAt,
  variant
}: {
  item: QuotaItem
  now: number
  checkedAt: number
  variant: QuotaVariant
}) {
  const local = item.localUsage
  const hasGroups = Boolean(item.groups?.length)
  const hasWindows = !hasGroups && (item.window5h != null || item.windowWeek != null)
  const hasBalance = Boolean(item.prepaidBalance)
  const isLocalOnly = !hasGroups && !hasWindows && !hasBalance && local != null
  const mobile = variant === 'mobile'

  const cardClass = mobile
    ? 'space-y-1.5 rounded-xl p-2.5'
    : 'space-y-1.5 rounded-lg border border-slate-200/70 bg-white p-2.5'
  const cardStyle: CSSProperties | undefined = mobile
    ? { backgroundColor: 'var(--m-surface)', border: '1px solid var(--m-border)' }
    : undefined
  const mutedStyle: CSSProperties | undefined = mobile ? { color: 'var(--m-text-muted)' } : undefined
  const primaryStyle: CSSProperties | undefined = mobile ? { color: 'var(--m-text-primary)' } : undefined

  return (
    <div className={`space-y-2.5 text-xs ${mobile ? '' : 'text-slate-600'}`} style={mobile ? { color: 'var(--m-text-secondary)' } : undefined}>
      {item.unavailableReason && !isLocalOnly && (
        <p
          className={mobile ? 'rounded-xl px-2.5 py-1.5 text-[11px]' : 'rounded bg-amber-50 px-2 py-1 text-amber-700'}
          style={mobile ? { backgroundColor: 'var(--m-warn-container)', color: 'var(--m-warn)' } : undefined}
        >
          {quotaReasonLabel(item.unavailableReason)}
        </p>
      )}

      {hasGroups && (
        <div className="space-y-2">
          {item.groups!.map(group => (
            <div key={group.id} className={cardClass} style={cardStyle}>
              <div className={mobile ? 'font-medium' : 'font-medium text-slate-800'} style={primaryStyle}>
                {group.label}
              </div>
              {group.window5h && <DetailMeter label="5h" value={group.window5h} now={now} variant={variant} />}
              {group.windowWeek && <DetailMeter label={t('周')} value={group.windowWeek} now={now} variant={variant} />}
            </div>
          ))}
        </div>
      )}

      {hasWindows && (
        <div className={cardClass} style={cardStyle}>
          {item.window5h && <DetailMeter label="5h" value={item.window5h} now={now} variant={variant} />}
          {item.windowWeek && <DetailMeter label={t('周')} value={item.windowWeek} now={now} variant={variant} />}
        </div>
      )}

      {hasBalance && item.prepaidBalance && (
        <div className={cardClass} style={cardStyle}>
          <div className="flex items-center justify-between">
            <span className={mobile ? 'font-medium' : 'font-medium text-slate-700'} style={primaryStyle}>
              {t('账户余额')}
            </span>
            <span
              className={mobile ? 'font-medium' : item.prepaidBalance.available ? 'text-emerald-700' : 'text-red-700'}
              style={
                mobile
                  ? { color: item.prepaidBalance.available ? 'var(--m-success, #059669)' : 'var(--m-danger, #DC2626)' }
                  : undefined
              }
            >
              {item.prepaidBalance.available ? t('余额可用') : t('余额不足')}
            </span>
          </div>
          {item.prepaidBalance.entries.map(entry => (
            <div
              key={entry.currency}
              className={`space-y-0.5 pt-1 first:border-t-0 first:pt-0 ${mobile ? '' : 'border-t border-slate-100'}`}
            >
              <div className={`text-sm font-semibold tabular-nums ${mobile ? '' : 'text-slate-900'}`} style={primaryStyle}>
                {formatQuotaBalance(entry)}
              </div>
              <div className={`flex items-center justify-between text-[11px] tabular-nums ${mobile ? '' : 'text-slate-500'}`} style={mutedStyle}>
                <span>{t('充值余额')}</span>
                <span>{formatQuotaBalance({ ...entry, total: entry.toppedUp })}</span>
              </div>
              <div className={`flex items-center justify-between text-[11px] tabular-nums ${mobile ? '' : 'text-slate-500'}`} style={mutedStyle}>
                <span>{t('赠送余额')}</span>
                <span>{formatQuotaBalance({ ...entry, total: entry.granted })}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {isLocalOnly && (
        <p className={`text-[11px] ${mobile ? '' : 'text-slate-500'}`} style={mutedStyle}>
          {t('仅统计本机 Token 用量（该来源暂未开放账户配额接口）')}
        </p>
      )}

      {local && (
        <div className={cardClass} style={cardStyle}>
          <div className="flex items-center justify-between">
            <span className={mobile ? undefined : 'text-slate-500'} style={mutedStyle}>{t('本机近 5 小时用量')}</span>
            <span className={`font-medium tabular-nums ${mobile ? '' : 'text-slate-800'}`} style={primaryStyle}>
              {local.tokens5h != null ? `${local.tokens5h.toLocaleString(getLocale())} tokens` : '—'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className={mobile ? undefined : 'text-slate-500'} style={mutedStyle}>{t('本机近 7 天用量')}</span>
            <span className={`font-medium tabular-nums ${mobile ? '' : 'text-slate-800'}`} style={primaryStyle}>
              {local.tokens7d != null ? `${local.tokens7d.toLocaleString(getLocale())} tokens` : '—'}
            </span>
          </div>
          <p className={`text-[11px] ${mobile ? '' : 'text-slate-400'}`} style={mutedStyle}>
            {t('按 5 分钟汇总，不代表账户配额')}
          </p>
          {local.partial && (
            <p className={`text-[11px] ${mobile ? '' : 'text-amber-700'}`} style={mobile ? { color: 'var(--m-warn)' } : undefined}>
              {t('本机用量不完整')}
            </p>
          )}
        </div>
      )}

      <p className={`text-[11px] ${mobile ? '' : 'text-slate-400'}`} style={mutedStyle}>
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
  const mobile = variant === 'mobile'

  if (rows.length === 0) {
    return (
      <div
        className={`px-4 py-6 text-center text-xs ${mobile ? '' : 'text-slate-400'}`}
        style={mobile ? { color: 'var(--m-text-muted)' } : undefined}
      >
        {t('未启用智能体或 API')}
      </div>
    )
  }

  return (
    <div
      className={mobile ? 'divide-y' : 'divide-y divide-slate-100 overflow-y-auto'}
      style={mobile ? { borderColor: 'var(--m-border)' } : undefined}
    >
      {rows.map(({ item, name, preset }) => {
        const expanded = expandedId === item.id
        const summary = primaryQuotaSummary(item)
        const primaryBalance = item.prepaidBalance?.entries[0] ?? null
        const local = item.localUsage

        return (
          <div
            key={item.id}
            className={mobile ? undefined : 'bg-white'}
            style={mobile ? { borderColor: 'var(--m-border)' } : undefined}
          >
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpandedId(prev => (prev === item.id ? null : item.id))}
              className={
                mobile
                  ? 'flex w-full items-center justify-between gap-2.5 px-3.5 py-3 text-left touch-manipulation'
                  : 'flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-slate-50/90'
              }
            >
              <div className="flex min-w-0 items-center gap-2.5">
                <span
                  className={
                    mobile
                      ? 'flex size-7 shrink-0 items-center justify-center rounded-full'
                      : 'flex size-6 shrink-0 items-center justify-center rounded-full bg-slate-100/90'
                  }
                  style={mobile ? { backgroundColor: 'var(--m-surface-variant)' } : undefined}
                >
                  <ProviderBrandIcon presetId={preset ?? 'custom'} />
                </span>
                <span
                  className={`truncate text-[13px] font-medium ${mobile ? '' : 'text-slate-900'}`}
                  style={mobile ? { color: 'var(--m-text-primary)' } : undefined}
                >
                  {name}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-2 text-xs tabular-nums">
                {summary ? (
                  <>
                    {summary.resetAt != null && (
                      <span
                        className={`text-[11px] ${mobile ? '' : 'text-slate-400'}`}
                        style={mobile ? { color: 'var(--m-text-muted)' } : undefined}
                      >
                        {formatQuotaRemaining(summary.resetAt - now)}
                      </span>
                    )}
                    {summary.groupLabel && (
                      <span
                        className={`text-[11px] ${mobile ? '' : 'text-slate-400'}`}
                        style={mobile ? { color: 'var(--m-text-muted)' } : undefined}
                      >
                        {summary.groupLabel}
                      </span>
                    )}
                    <QuotaMiniBar pct={summary.pct} label={name} variant={variant} />
                    <span
                      className={`w-10 text-right ${mobile ? 'font-semibold' : pctToneClass(summary.pct)}`}
                      style={pctToneStyle(summary.pct, variant)}
                    >
                      {formatQuotaPct(summary.pct)}
                    </span>
                  </>
                ) : item.prepaidBalance ? (
                  <>
                    <span
                      className={`text-[11px] ${mobile ? '' : 'text-slate-400'}`}
                      style={mobile ? { color: 'var(--m-text-muted)' } : undefined}
                    >
                      {t('账户余额')}
                    </span>
                    <span
                      className={
                        mobile
                          ? 'font-semibold'
                          : item.prepaidBalance.available && (primaryBalance?.total ?? 0) > 0
                            ? 'font-semibold text-slate-900'
                            : 'font-semibold text-red-700'
                      }
                      style={
                        mobile
                          ? {
                              color:
                                item.prepaidBalance.available && (primaryBalance?.total ?? 0) > 0
                                  ? 'var(--m-text-primary)'
                                  : 'var(--m-danger, #DC2626)'
                            }
                          : undefined
                      }
                    >
                      {primaryBalance ? formatQuotaBalance(primaryBalance) : t('余额不足')}
                    </span>
                  </>
                ) : local?.tokens7d != null ? (
                  <>
                    <span
                      className={`text-[11px] ${mobile ? '' : 'text-slate-400'}`}
                      style={mobile ? { color: 'var(--m-text-muted)' } : undefined}
                    >
                      {t('近 7 天本机')}
                    </span>
                    <span
                      className={`font-medium ${mobile ? '' : 'text-slate-700'}`}
                      style={mobile ? { color: 'var(--m-text-primary)' } : undefined}
                    >
                      {compact.format(local.tokens7d)}
                    </span>
                  </>
                ) : (
                  <span
                    className={`text-[11px] ${mobile ? '' : 'text-slate-400'}`}
                    style={mobile ? { color: 'var(--m-text-muted)' } : undefined}
                  >
                    {item.unavailableReason ? quotaReasonLabel(item.unavailableReason) : t('暂无记录')}
                  </span>
                )}

                {expanded ? (
                  <ChevronDown
                    className={mobile ? 'size-4' : 'size-3.5 text-slate-400'}
                    style={mobile ? { color: 'var(--m-text-muted)' } : undefined}
                  />
                ) : (
                  <ChevronRight
                    className={mobile ? 'size-4' : 'size-3.5 text-slate-300'}
                    style={mobile ? { color: 'var(--m-text-muted)' } : undefined}
                  />
                )}
              </div>
            </button>

            {expanded && (
              <div
                className={mobile ? 'px-3.5 pb-3.5 pt-2.5' : 'border-t border-slate-100 bg-slate-50/70 px-4 py-3'}
                style={
                  mobile
                    ? { backgroundColor: 'var(--m-surface-variant)', borderTop: '1px solid var(--m-border)' }
                    : undefined
                }
              >
                <QuotaItemDetails item={item} now={now} checkedAt={checkedAt} variant={variant} />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}
