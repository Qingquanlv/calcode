import { useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, RefreshCw } from 'lucide-react'
import { getLocale, t } from '../../../../shared/i18n'
import type { QuotaItem, QuotaSnapshot, QuotaWindow } from '../../../../shared/types'
import {
  buildMergedQuotaRows,
  formatQuotaBalance,
  formatQuotaPct,
  formatQuotaRemaining,
  primaryQuotaSummary,
  quotaReasonLabel
} from '../../utils/quota-format'
import { ProviderBrandIcon } from '../ProviderBrandIcon'
import { MobileBottomSheet } from './MobileBottomSheet'

function mobilePctColor(pct: number): string {
  if (pct >= 100) return 'var(--m-danger, #DC2626)'
  if (pct >= 80) return 'var(--m-warn, #D97706)'
  return 'var(--m-text-primary)'
}

function mobileBarColor(pct: number): string {
  if (pct >= 100) return 'var(--m-danger, #EF4444)'
  if (pct >= 80) return 'var(--m-warn, #F59E0B)'
  return 'var(--m-text-muted, #94A3B8)'
}

function MobileMiniBar({ pct }: { pct: number }) {
  const clamped = Math.min(100, Math.max(0, pct))
  return (
    <span
      className="inline-flex h-1.5 w-10 shrink-0 overflow-hidden rounded-full"
      style={{ backgroundColor: 'var(--m-surface-variant, rgba(148,163,184,0.25))' }}
      aria-hidden="true"
    >
      <span
        className="h-full rounded-full transition-[width] duration-300"
        style={{
          width: `${clamped > 0 ? Math.max(10, clamped) : 0}%`,
          backgroundColor: mobileBarColor(pct)
        }}
      />
    </span>
  )
}

function MobileDetailMeter({ label, value, now }: { label: string; value: QuotaWindow | null; now: number }) {
  const pct = value?.usedPct ?? 0
  const reset = value?.resetAt
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span style={{ color: 'var(--m-text-secondary)' }}>{label}</span>
        {value ? (
          <span className="flex items-center gap-1.5 tabular-nums">
            <span className="font-medium" style={{ color: mobilePctColor(pct) }}>
              {pct >= 80 && <AlertTriangle className="mr-0.5 inline size-3" />}
              {t('已用 {0}%', Math.floor(pct * 10) / 10)}
              {pct >= 100 && ` ${t('已用尽')}`}
            </span>
            {reset != null && (
              <span style={{ color: 'var(--m-text-muted)' }}>
                · {t('距重置还有 {0}', formatQuotaRemaining(reset - now))}
              </span>
            )}
          </span>
        ) : (
          <span style={{ color: 'var(--m-text-muted)' }}>—</span>
        )}
      </div>
      {value && (
        <>
          <div
            className="h-1.5 w-full overflow-hidden rounded-full"
            style={{ backgroundColor: 'var(--m-surface-variant, rgba(148,163,184,0.25))' }}
          >
            <div
              className="h-full rounded-full"
              style={{
                width: `${Math.min(100, Math.max(0, pct))}%`,
                backgroundColor: pct >= 100 ? 'var(--m-danger, #EF4444)' : pct >= 80 ? 'var(--m-warn, #F59E0B)' : 'var(--m-primary, #2563EB)'
              }}
            />
          </div>
          {reset != null && (
            <p className="text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
              {t('重置于 {0}', new Date(reset).toLocaleString(getLocale()))}
            </p>
          )}
        </>
      )}
    </div>
  )
}

function MobileQuotaItemDetails({
  item,
  now,
  checkedAt
}: {
  item: QuotaItem
  now: number
  checkedAt: number
}) {
  const local = item.localUsage
  const hasGroups = Boolean(item.groups && item.groups.length > 0)
  const hasWindows = !hasGroups && (item.window5h != null || item.windowWeek != null)
  const hasBalance = Boolean(item.prepaidBalance)
  const isLocalOnly = !hasGroups && !hasWindows && !hasBalance && local != null

  return (
    <div className="space-y-2.5 text-xs" style={{ color: 'var(--m-text-secondary)' }}>
      {item.unavailableReason && !isLocalOnly && (
        <p
          className="rounded-xl px-2.5 py-1.5 text-[11px]"
          style={{
            backgroundColor: 'var(--m-warn-container)',
            color: 'var(--m-warn)'
          }}
        >
          {quotaReasonLabel(item.unavailableReason)}
        </p>
      )}

      {hasGroups && (
        <div className="space-y-2">
          {item.groups!.map((group) => (
            <div
              key={group.id}
              className="space-y-1.5 rounded-xl p-2.5"
              style={{
                backgroundColor: 'var(--m-surface)',
                border: '1px solid var(--m-border)'
              }}
            >
              <div className="font-medium" style={{ color: 'var(--m-text-primary)' }}>
                {group.label}
              </div>
              {group.window5h && <MobileDetailMeter label="5h" value={group.window5h} now={now} />}
              {group.windowWeek && <MobileDetailMeter label={t('周')} value={group.windowWeek} now={now} />}
            </div>
          ))}
        </div>
      )}

      {hasWindows && (
        <div
          className="space-y-2 rounded-xl p-2.5"
          style={{
            backgroundColor: 'var(--m-surface)',
            border: '1px solid var(--m-border)'
          }}
        >
          {item.window5h && <MobileDetailMeter label="5h" value={item.window5h} now={now} />}
          {item.windowWeek && <MobileDetailMeter label={t('周')} value={item.windowWeek} now={now} />}
        </div>
      )}

      {hasBalance && item.prepaidBalance && (
        <div
          className="space-y-1.5 rounded-xl p-2.5"
          style={{
            backgroundColor: 'var(--m-surface)',
            border: '1px solid var(--m-border)'
          }}
        >
          <div className="flex items-center justify-between">
            <span className="font-medium" style={{ color: 'var(--m-text-primary)' }}>
              {t('账户余额')}
            </span>
            <span
              className="font-medium"
              style={{
                color: item.prepaidBalance.available
                  ? 'var(--m-success, #059669)'
                  : 'var(--m-danger, #DC2626)'
              }}
            >
              {item.prepaidBalance.available ? t('余额可用') : t('余额不足')}
            </span>
          </div>
          {item.prepaidBalance.entries.map((entry) => (
            <div key={entry.currency} className="space-y-1 pt-1">
              <div className="text-sm font-semibold tabular-nums" style={{ color: 'var(--m-text-primary)' }}>
                {formatQuotaBalance(entry)}
              </div>
              <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
                <span>{t('充值余额')}</span>
                <span className="tabular-nums">{formatQuotaBalance({ ...entry, total: entry.toppedUp })}</span>
              </div>
              <div className="flex items-center justify-between text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
                <span>{t('赠送余额')}</span>
                <span className="tabular-nums">{formatQuotaBalance({ ...entry, total: entry.granted })}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {isLocalOnly && (
        <p className="text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
          {t('仅统计本机 Token 用量（该来源暂未开放账户配额接口）')}
        </p>
      )}

      {local && (
        <div
          className="space-y-1 rounded-xl p-2.5"
          style={{
            backgroundColor: 'var(--m-surface)',
            border: '1px solid var(--m-border)'
          }}
        >
          <div className="flex items-center justify-between">
            <span style={{ color: 'var(--m-text-muted)' }}>{t('本机近 5 小时用量')}</span>
            <span className="font-medium tabular-nums" style={{ color: 'var(--m-text-primary)' }}>
              {local.tokens5h != null ? `${local.tokens5h.toLocaleString(getLocale())} tokens` : '—'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span style={{ color: 'var(--m-text-muted)' }}>{t('本机近 7 天用量')}</span>
            <span className="font-medium tabular-nums" style={{ color: 'var(--m-text-primary)' }}>
              {local.tokens7d != null ? `${local.tokens7d.toLocaleString(getLocale())} tokens` : '—'}
            </span>
          </div>
          <p className="text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
            {t('按 5 分钟汇总，不代表账户配额')}
          </p>
        </div>
      )}

      <p className="text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
        {item.observedAt != null
          ? t('本机最近记录：{0}', new Date(item.observedAt).toLocaleString(getLocale()))
          : t('检查时间：{0}', new Date(checkedAt).toLocaleString(getLocale()))}
      </p>
    </div>
  )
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
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const rows = buildMergedQuotaRows(snapshot, nowMs)
  const compact = new Intl.NumberFormat(getLocale(), { notation: 'compact', maximumFractionDigits: 1 })

  return (
    <div
      className="overflow-hidden rounded-2xl"
      style={{
        backgroundColor: 'var(--m-surface-elevated)',
        border: '1px solid var(--m-border)'
      }}
    >
      <div className="divide-y" style={{ borderColor: 'var(--m-border)' }}>
        {rows.length === 0 && (
          <div className="px-4 py-6 text-center text-xs" style={{ color: 'var(--m-text-muted)' }}>
            {t('未启用智能体或 API')}
          </div>
        )}
        {rows.map(({ item, name, preset }) => {
          const expanded = expandedId === item.id
          const summary = primaryQuotaSummary(item)
          const primaryBalance = item.prepaidBalance?.entries[0] ?? null
          const local = item.localUsage

          return (
            <div key={item.id} style={{ borderColor: 'var(--m-border)' }}>
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpandedId((prev) => (prev === item.id ? null : item.id))}
                className="flex w-full items-center justify-between gap-2.5 px-3.5 py-3 text-left touch-manipulation"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    className="flex size-7 shrink-0 items-center justify-center rounded-full"
                    style={{ backgroundColor: 'var(--m-surface-variant)' }}
                  >
                    <ProviderBrandIcon presetId={preset ?? 'custom'} />
                  </span>
                  <span
                    className="truncate text-[13px] font-medium"
                    style={{ color: 'var(--m-text-primary)' }}
                  >
                    {name}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-2 text-xs tabular-nums">
                  {summary ? (
                    <>
                      {summary.resetAt != null && (
                        <span className="text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
                          {formatQuotaRemaining(summary.resetAt - nowMs)}
                        </span>
                      )}
                      {summary.groupLabel && (
                        <span className="text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
                          {summary.groupLabel}
                        </span>
                      )}
                      <MobileMiniBar pct={summary.pct} />
                      <span
                        className="w-10 text-right font-semibold"
                        style={{ color: mobilePctColor(summary.pct) }}
                      >
                        {formatQuotaPct(summary.pct)}
                      </span>
                    </>
                  ) : item.prepaidBalance ? (
                    <>
                      <span className="text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
                        {t('账户余额')}
                      </span>
                      <span
                        className="font-semibold"
                        style={{
                          color:
                            item.prepaidBalance.available && (primaryBalance?.total ?? 0) > 0
                              ? 'var(--m-text-primary)'
                              : 'var(--m-danger, #DC2626)'
                        }}
                      >
                        {primaryBalance ? formatQuotaBalance(primaryBalance) : t('余额不足')}
                      </span>
                    </>
                  ) : local?.tokens7d != null ? (
                    <>
                      <span className="text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
                        {t('近 7 天本机')}
                      </span>
                      <span className="font-medium" style={{ color: 'var(--m-text-primary)' }}>
                        {compact.format(local.tokens7d)}
                      </span>
                    </>
                  ) : (
                    <span className="text-[11px]" style={{ color: 'var(--m-text-muted)' }}>
                      {item.unavailableReason ? quotaReasonLabel(item.unavailableReason) : t('暂无记录')}
                    </span>
                  )}

                  {expanded ? (
                    <ChevronDown className="size-4" style={{ color: 'var(--m-text-muted)' }} />
                  ) : (
                    <ChevronRight className="size-4" style={{ color: 'var(--m-text-muted)' }} />
                  )}
                </div>
              </button>

              {expanded && (
                <div
                  className="px-3.5 pb-3.5 pt-2.5"
                  style={{
                    backgroundColor: 'var(--m-surface-variant)',
                    borderTop: '1px solid var(--m-border)'
                  }}
                >
                  <MobileQuotaItemDetails item={item} now={nowMs} checkedAt={snapshot.checkedAt} />
                </div>
              )}
            </div>
          )
        })}
      </div>

      <div
        className="flex items-center justify-between px-3.5 py-2 text-[11px]"
        style={{
          borderTop: '1px solid var(--m-border)',
          color: 'var(--m-text-muted)'
        }}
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
          <MobileQuotaList
            snapshot={snapshot}
            nowMs={nowMs}
            busy={busy}
            onRefresh={onRefresh}
          />
        </div>
      </MobileBottomSheet>
    </>
  )
}
