import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, ChevronDown, ChevronRight, RefreshCw, SlidersHorizontal, X } from 'lucide-react'
import { getLocale, t } from '../../../shared/i18n'
import type { QuotaGroup, QuotaItem, QuotaSnapshot, QuotaWindow } from '../../../shared/types'
import { useSettingsStore } from '../stores/settings-store'
import {
  buildMergedQuotaRows,
  formatQuotaBalance,
  formatQuotaPct,
  formatQuotaRemaining,
  primaryQuotaSummary,
  quotaReasonLabel
} from '../utils/quota-format'
import { ProviderBrandIcon } from './ProviderBrandIcon'

type QuotaBarDensity = 'detailed' | 'compact'
const DENSITY_STORAGE_KEY = 'calcode:quota-bar-density'

function loadDensity(): QuotaBarDensity {
  try {
    return window.localStorage.getItem(DENSITY_STORAGE_KEY) === 'compact' ? 'compact' : 'detailed'
  } catch {
    return 'detailed'
  }
}

function pctToneClass(pct: number): string {
  if (pct >= 100) return 'text-red-700 font-medium'
  if (pct >= 80) return 'text-amber-700 font-medium'
  return 'text-slate-900 font-medium'
}

function barFillClass(pct: number): string {
  if (pct >= 100) return 'bg-red-500'
  if (pct >= 80) return 'bg-amber-500'
  return 'bg-slate-400'
}

function MiniProgressBar({ pct, label }: { pct: number; label?: string }) {
  const clamped = Math.min(100, Math.max(0, pct))
  return (
    <span className="relative inline-flex h-1.5 w-10 shrink-0 overflow-hidden rounded-full bg-slate-200/90">
      <progress className="sr-only" value={clamped} max={100} aria-label={label ?? t('使用量')} />
      <span
        className={`h-full rounded-full transition-[width] duration-300 ${barFillClass(pct)}`}
        style={{ width: `${clamped > 0 ? Math.max(10, clamped) : 0}%` }}
      />
    </span>
  )
}

function DetailMeter({ label, value, now }: { label: string; value: QuotaWindow | null; now: number }) {
  const pct = value?.usedPct ?? 0
  const reset = value?.resetAt
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="text-slate-500">{label}</span>
        {value ? (
          <span className="flex items-center gap-1.5 tabular-nums">
            <span className={pctToneClass(pct)}>
              {pct >= 80 && <AlertTriangle className="mr-0.5 inline size-3" />}
              {t('已用 {0}%', Math.floor(pct * 10) / 10)}
              {pct >= 100 && ` ${t('已用尽')}`}
            </span>
            {reset != null && (
              <span className="text-slate-400">· {t('距重置还有 {0}', formatQuotaRemaining(reset - now))}</span>
            )}
          </span>
        ) : (
          <span className="text-slate-400">—</span>
        )}
      </div>
      {value && (
        <>
          <progress className="block h-1.5 w-full accent-blue-600" value={pct} max={100} aria-label={label} />
          {reset != null && (
            <p className="text-[11px] text-slate-400">
              {t('重置于 {0}', new Date(reset).toLocaleString(getLocale()))}
            </p>
          )}
        </>
      )}
    </div>
  )
}

function GroupPill({ group }: { group: QuotaGroup }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="font-medium text-slate-700">{group.label}</span>
      {group.window5h && (
        <span className={pctToneClass(group.window5h.usedPct)}>
          {formatQuotaPct(group.window5h.usedPct)} <span className="font-normal text-slate-500">5h</span>
        </span>
      )}
      {group.window5h && group.windowWeek && <span className="text-slate-300">·</span>}
      {group.windowWeek && (
        <span className={pctToneClass(group.windowWeek.usedPct)}>
          {formatQuotaPct(group.windowWeek.usedPct)} <span className="font-normal text-slate-500">{t('周')}</span>
        </span>
      )}
    </span>
  )
}

function useQuota() {
  const revision = useSettingsStore(s => s.settingsRevision)
  const loaded = useSettingsStore(s => !!s.settings)
  const [snapshot, setSnapshot] = useState<QuotaSnapshot>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(Date.now)
  const sequence = useRef(0)

  const refresh = useCallback(async (force: boolean) => {
    const id = ++sequence.current
    setBusy(true)
    try {
      const next = await (force ? window.api.refreshQuota() : window.api.getQuotaSnapshot())
      if (id !== sequence.current) return
      setSnapshot(next)
      setFailed(false)
    } catch {
      if (id === sequence.current) setFailed(true)
    } finally {
      if (id === sequence.current) {
        setNow(Date.now())
        setBusy(false)
      }
    }
  }, [])

  useEffect(() => {
    setSnapshot(undefined)
    const resume = () => { if (!document.hidden) void refresh(true) }
    if (!document.hidden) void refresh(revision > 0)
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('focus', resume)
    return () => {
      ++sequence.current
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('focus', resume)
    }
  }, [revision, loaded, refresh])

  useEffect(() => {
    let previous = Date.now()
    let next = (snapshot?.checkedAt ?? previous) + 60_000
    const tick = setInterval(() => {
      if (document.hidden) return
      const time = Date.now()
      setNow(time)
      const crossed = snapshot?.items.some(item => {
        const windows: (QuotaWindow | null)[] = [
          item.window5h,
          item.windowWeek,
          ...(item.groups ?? []).flatMap(g => [g.window5h, g.windowWeek])
        ]
        return windows.some(w => w?.resetAt != null && w.resetAt > previous && w.resetAt <= time)
      })
      const wake = time - previous > 5000
      previous = time
      if (crossed || wake || time >= next) {
        next = time + 60_000
        void refresh(!!crossed || wake)
      }
    }, 1000)
    return () => clearInterval(tick)
  }, [snapshot, refresh])

  return { snapshot, busy, failed, now, refresh }
}

export function QuotaBar() {
  const { snapshot, busy, failed, now, refresh } = useQuota()
  const providers = useSettingsStore(s => s.settings?.llmProviders)
  const openSettings = useSettingsStore(s => s.openSettings)
  const [open, setOpen] = useState(false)
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null)
  const [density, setDensity] = useState<QuotaBarDensity>(loadDensity)
  const trigger = useRef<HTMLButtonElement | null>(null)
  const footer = useRef<HTMLElement>(null)
  const close = useRef<HTMLButtonElement>(null)

  const updateDensity = (next: QuotaBarDensity) => {
    setDensity(next)
    try { window.localStorage.setItem(DENSITY_STORAGE_KEY, next) } catch { /* ignore */ }
  }

  const dismiss = () => {
    setOpen(false)
    setExpandedRowId(null)
    trigger.current?.focus()
  }

  const openAgentSettings = () => {
    setOpen(false)
    setExpandedRowId(null)
    openSettings('agents')
  }

  useEffect(() => {
    if (!open) return
    close.current?.focus()
    const outside = (event: PointerEvent) => {
      if (!footer.current?.contains(event.target as Node)) {
        setOpen(false)
        setExpandedRowId(null)
      }
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  const compact = new Intl.NumberFormat(getLocale(), { notation: 'compact', maximumFractionDigits: 1 })
  const rows = snapshot ? buildMergedQuotaRows(snapshot, now, providers) : undefined
  const hasActiveQuota = rows?.some(({ item }) => item.usedPct !== null || Boolean(item.groups?.length))
  const error = failed || rows?.some(({ item }) => item.status === 'error' || item.status === 'stale')

  const togglePopover = (buttonEl: HTMLButtonElement | null) => {
    trigger.current = buttonEl
    setOpen(prev => {
      if (prev) setExpandedRowId(null)
      return !prev
    })
  }

  return (
    <footer
      ref={footer}
      className="relative flex h-[30px] shrink-0 items-center gap-2 border-t border-slate-200 bg-[#FAFAFB] px-3 text-xs tabular-nums text-slate-600"
      onKeyDown={e => { if (open && e.key === 'Escape') { e.stopPropagation(); dismiss() } }}
    >
      {hasActiveQuota && (
        <button
          type="button"
          className="shrink-0 rounded px-1 py-0.5 text-[11px] text-slate-400 transition-colors hover:bg-slate-200/70 hover:text-slate-700"
          onClick={e => togglePopover(e.currentTarget)}
        >
          {t('已用')}
        </button>
      )}
      <div
        onWheel={event => {
          const list = event.currentTarget
          if (event.deltaX === 0 && list.scrollWidth > list.clientWidth) list.scrollLeft += event.deltaY
        }}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto whitespace-nowrap [scrollbar-width:none]"
      >
        {failed && <span className="text-red-700">{t('读取失败')}</span>}
        {!failed && !rows && <span className="text-slate-400">{t('正在读取配额…')}</span>}
        {rows?.length === 0 && <span className="text-slate-400">{t('未启用智能体或 API')}</span>}
        {rows?.map(({ item, name, preset }) => {
          const local = item.localUsage
          const primaryBalance = item.prepaidBalance?.entries[0] ?? null
          const summary = primaryQuotaSummary(item)
          const isGrouped = Boolean(item.groups?.length)
          const hasWindows = !isGrouped && item.usedPct !== null
          const hasBalance = !summary && Boolean(item.prepaidBalance)
          const hasLocalOnly = !summary && !hasBalance && local?.tokens7d != null
          const isWarningOnly = !summary && !hasBalance && !hasLocalOnly
          const summaryWindow =
            item.window5h && (!item.windowWeek || item.window5h.usedPct >= item.windowWeek.usedPct)
              ? item.window5h
              : item.windowWeek
          const tooltipText = isWarningOnly && item.unavailableReason
            ? `${name} · ${quotaReasonLabel(item.unavailableReason)}`
            : hasLocalOnly
              ? `${name} · ${t('本机近 7 天用量')} ${compact.format(local!.tokens7d!)} tokens`
              : name

          return (
            <button
              key={item.id}
              type="button"
              title={tooltipText}
              aria-label={name}
              aria-expanded={open}
              className={`flex h-6 shrink-0 items-center gap-1.5 rounded px-1.5 transition-colors hover:bg-slate-200/70 aria-expanded:bg-slate-200/60 focus-visible:outline-offset-[-2px] ${
                isWarningOnly ? 'px-1' : ''
              }`}
              onFocus={e => e.currentTarget.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })}
              onClick={e => togglePopover(e.currentTarget)}
            >
              <ProviderBrandIcon presetId={preset ?? 'custom'} />

              {summary ? (
                density === 'compact' ? (
                  <span className={pctToneClass(summary.pct)}>{formatQuotaPct(summary.pct)}</span>
                ) : isGrouped ? (
                  <span className="inline-flex items-center gap-2">
                    {item.groups!.map((group, idx) => (
                      <span key={group.id} className={idx > 0 ? 'border-l border-slate-200 pl-2' : undefined}>
                        <GroupPill group={group} />
                      </span>
                    ))}
                  </span>
                ) : hasWindows && summaryWindow ? (
                  <>
                    <MiniProgressBar pct={summaryWindow.usedPct} label={name} />
                    {item.window5h && item.windowWeek ? (
                      <span className="inline-flex items-center gap-1.5">
                        <span className={pctToneClass(item.window5h.usedPct)}>
                          {formatQuotaPct(item.window5h.usedPct)} <span className="font-normal text-slate-500">5h</span>
                        </span>
                        <span className="text-slate-300">·</span>
                        <span className={pctToneClass(item.windowWeek.usedPct)}>
                          {formatQuotaPct(item.windowWeek.usedPct)} <span className="font-normal text-slate-500">{t('周')}</span>
                        </span>
                        {summaryWindow.resetAt != null && (
                          <span className="hidden xl:inline text-slate-500">{formatQuotaRemaining(summaryWindow.resetAt - now)}</span>
                        )}
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5">
                        <span className={pctToneClass(summaryWindow.usedPct)}>
                          {formatQuotaPct(summaryWindow.usedPct)}
                          {summaryWindow.usedPct >= 100 && ` ${t('已用尽')}`}
                        </span>
                        {summaryWindow.resetAt != null && (
                          <span className="text-slate-500">{formatQuotaRemaining(summaryWindow.resetAt - now)}</span>
                        )}
                      </span>
                    )}
                  </>
                ) : null
              ) : hasBalance ? (
                <span className={item.prepaidBalance!.available && (primaryBalance?.total ?? 0) > 0 ? 'font-medium text-slate-800' : 'font-medium text-red-700'}>
                  {primaryBalance ? formatQuotaBalance(primaryBalance) : t('余额不足')}
                </span>
              ) : hasLocalOnly ? (
                <span className="text-[11px] text-slate-500">{compact.format(local!.tokens7d!)}</span>
              ) : (
                <AlertTriangle
                  className={`size-3 ${
                    item.status === 'error' || item.unavailableReason === 'missing_key'
                      ? 'text-amber-600'
                      : 'text-slate-400'
                  }`}
                />
              )}

              {item.status === 'stale' && (
                <span className="text-[11px] text-amber-700">{t('数据已过期')}</span>
              )}
            </button>
          )
        })}
      </div>

      <button
        type="button"
        className="rounded p-1 text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 disabled:opacity-60"
        title={t('刷新配额')}
        aria-label={t('刷新配额')}
        disabled={busy}
        onClick={() => void refresh(true)}
      >
        <RefreshCw className={busy ? 'size-3.5 animate-spin' : 'size-3.5'} />
      </button>

      <span className="sr-only" aria-live="polite">
        {busy ? '' : error ? t('配额刷新异常') : snapshot && t('配额已更新')}
      </span>

      {open && snapshot && rows && (
        <section
          role="dialog"
          aria-label={t('使用量')}
          className="absolute bottom-full left-3 z-50 mb-2 flex w-[372px] max-w-[calc(100vw-24px)] max-h-[75vh] flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-xl"
        >
          <div className="space-y-2.5 border-b border-slate-100 px-4 pt-3.5 pb-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <strong className="text-sm font-semibold text-slate-900">{t('使用量')}</strong>
                <span className="text-xs text-slate-300">·</span>
                <span className="text-xs text-slate-400">{t('所有智能体')}</span>
                <button
                  type="button"
                  disabled={busy}
                  title={t('刷新配额')}
                  aria-label={t('刷新配额')}
                  onClick={() => void refresh(true)}
                  className="ml-0.5 rounded p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50"
                >
                  <RefreshCw className={busy ? 'size-3.5 animate-spin' : 'size-3.5'} />
                </button>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  title={t('管理智能体与 API…')}
                  aria-label={t('管理智能体与 API…')}
                  onClick={openAgentSettings}
                  className="rounded p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
                >
                  <SlidersHorizontal className="size-3.5" />
                </button>
                <button
                  ref={close}
                  type="button"
                  className="rounded p-1 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
                  aria-label={t('关闭')}
                  onClick={dismiss}
                >
                  <X className="size-3.5" />
                </button>
              </div>
            </div>

            <div
              role="group"
              aria-label={t('使用量')}
              className="grid grid-cols-2 rounded-xl border border-slate-200/80 bg-slate-100/75 p-0.5 text-xs"
            >
              {(['detailed', 'compact'] as const).map(mode => (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={density === mode}
                  onClick={() => updateDensity(mode)}
                  className={`rounded-lg py-1 font-medium transition-all ${
                    density === mode ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {mode === 'detailed' ? t('详细') : t('精简')}
                </button>
              ))}
            </div>
          </div>

          <div className="divide-y divide-slate-100 overflow-y-auto">
            {rows.length === 0 && (
              <div className="px-4 py-6 text-center text-xs text-slate-400">{t('未启用智能体或 API')}</div>
            )}
            {rows.map(({ item, name, preset }) => {
              const isExpanded = expandedRowId === item.id
              const summary = primaryQuotaSummary(item)
              const primaryBalance = item.prepaidBalance?.entries[0] ?? null
              const local = item.localUsage

              return (
                <div key={item.id} className="bg-white">
                  <button
                    type="button"
                    aria-expanded={isExpanded}
                    onClick={() => setExpandedRowId(prev => (prev === item.id ? null : item.id))}
                    className="flex w-full items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors hover:bg-slate-50/90"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-slate-100/90">
                        <ProviderBrandIcon presetId={preset ?? 'custom'} />
                      </span>
                      <span className="truncate text-[13px] font-medium text-slate-900">{name}</span>
                    </div>

                    <div className="flex shrink-0 items-center gap-2 text-xs tabular-nums">
                      {summary ? (
                        <>
                          {summary.resetAt != null && (
                            <span className="text-[11px] text-slate-400">{formatQuotaRemaining(summary.resetAt - now)}</span>
                          )}
                          {summary.groupLabel && (
                            <span className="text-[11px] text-slate-400">{summary.groupLabel}</span>
                          )}
                          <MiniProgressBar pct={summary.pct} label={name} />
                          <span className={`w-10 text-right ${pctToneClass(summary.pct)}`}>
                            {formatQuotaPct(summary.pct)}
                          </span>
                        </>
                      ) : item.prepaidBalance ? (
                        <>
                          <span className="text-[11px] text-slate-400">{t('账户余额')}</span>
                          <span className={item.prepaidBalance.available && (primaryBalance?.total ?? 0) > 0 ? 'font-semibold text-slate-900' : 'font-semibold text-red-700'}>
                            {primaryBalance ? formatQuotaBalance(primaryBalance) : t('余额不足')}
                          </span>
                        </>
                      ) : local?.tokens7d != null ? (
                        <>
                          <span className="text-[11px] text-slate-400">{t('近 7 天本机')}</span>
                          <span className="font-medium text-slate-700">{compact.format(local.tokens7d)}</span>
                        </>
                      ) : (
                        <span className="text-[11px] text-slate-400">
                          {item.unavailableReason ? quotaReasonLabel(item.unavailableReason) : t('暂无记录')}
                        </span>
                      )}

                      {isExpanded ? (
                        <ChevronDown className="size-3.5 text-slate-400" />
                      ) : (
                        <ChevronRight className="size-3.5 text-slate-300" />
                      )}
                    </div>
                  </button>

                  {isExpanded && (
                    <div className="border-t border-slate-100 bg-slate-50/70 px-4 py-3">
                      <Details item={item} now={now} checkedAt={snapshot.checkedAt} />
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          <div className="border-t border-slate-100 bg-white">
            <button
              type="button"
              onClick={openAgentSettings}
              className="flex w-full items-center justify-between px-4 py-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50"
            >
              <span>{t('管理智能体与 API…')}</span>
              <ChevronRight className="size-3.5 text-slate-400" />
            </button>
            <div className="border-t border-slate-100/80 px-4 py-1.5 text-[11px] text-slate-400">
              {t('检查时间：{0}', new Date(snapshot.checkedAt).toLocaleTimeString(getLocale()))}
            </div>
          </div>
        </section>
      )}
    </footer>
  )
}

function Details({ item, now, checkedAt }: { item: QuotaItem; now: number; checkedAt: number }) {
  const local = item.localUsage
  const hasGroups = Boolean(item.groups?.length)
  const hasWindows = !hasGroups && (item.window5h != null || item.windowWeek != null)
  const hasBalance = Boolean(item.prepaidBalance)
  const isLocalOnly = !hasGroups && !hasWindows && !hasBalance && local != null

  return (
    <div className="space-y-2.5 text-xs text-slate-600">
      {item.unavailableReason && !isLocalOnly && (
        <p className="rounded bg-amber-50 px-2 py-1 text-amber-700">{quotaReasonLabel(item.unavailableReason)}</p>
      )}

      {hasGroups && (
        <div className="space-y-2.5">
          {item.groups!.map(group => (
            <div key={group.id} className="space-y-1.5 rounded-lg border border-slate-200/70 bg-white p-2.5">
              <div className="font-medium text-slate-800">{group.label}</div>
              {group.window5h && <DetailMeter label="5h" value={group.window5h} now={now} />}
              {group.windowWeek && <DetailMeter label={t('周')} value={group.windowWeek} now={now} />}
            </div>
          ))}
        </div>
      )}

      {hasWindows && (
        <div className="space-y-2 rounded-lg border border-slate-200/70 bg-white p-2.5">
          {item.window5h && <DetailMeter label="5h" value={item.window5h} now={now} />}
          {item.windowWeek && <DetailMeter label={t('周')} value={item.windowWeek} now={now} />}
        </div>
      )}

      {hasBalance && item.prepaidBalance && (
        <div className="space-y-1.5 rounded-lg border border-slate-200/70 bg-white p-2.5">
          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-700">{t('账户余额')}</span>
            <span className={item.prepaidBalance.available ? 'text-emerald-700' : 'text-red-700'}>
              {item.prepaidBalance.available ? t('余额可用') : t('余额不足')}
            </span>
          </div>
          {item.prepaidBalance.entries.map(entry => (
            <div key={entry.currency} className="space-y-0.5 border-t border-slate-100 pt-1 first:border-t-0 first:pt-0">
              <div className="text-sm font-semibold text-slate-900">{formatQuotaBalance(entry)}</div>
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span>{t('充值余额')}</span>
                <span>{formatQuotaBalance({ ...entry, total: entry.toppedUp })}</span>
              </div>
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span>{t('赠送余额')}</span>
                <span>{formatQuotaBalance({ ...entry, total: entry.granted })}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {isLocalOnly && (
        <p className="text-[11px] text-slate-500">
          {t('仅统计本机 Token 用量（该来源暂未开放账户配额接口）')}
        </p>
      )}

      {local && (
        <div className="space-y-1 rounded-lg border border-slate-200/70 bg-white p-2.5">
          <div className="flex items-center justify-between">
            <span className="text-slate-500">{t('本机近 5 小时用量')}</span>
            <span className="font-medium text-slate-800">
              {local.tokens5h != null ? `${local.tokens5h.toLocaleString(getLocale())} tokens` : '—'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span className="text-slate-500">{t('本机近 7 天用量')}</span>
            <span className="font-medium text-slate-800">
              {local.tokens7d != null ? `${local.tokens7d.toLocaleString(getLocale())} tokens` : '—'}
            </span>
          </div>
          <p className="text-[11px] text-slate-400">{t('按 5 分钟汇总，不代表账户配额')}</p>
          {local.partial && <p className="text-[11px] text-amber-700">{t('本机用量不完整')}</p>}
        </div>
      )}

      <p className="text-[11px] text-slate-400">
        {item.observedAt != null
          ? t('本机最近记录：{0}', new Date(item.observedAt).toLocaleString(getLocale()))
          : t('检查时间：{0}', new Date(checkedAt).toLocaleString(getLocale()))}
      </p>
    </div>
  )
}
