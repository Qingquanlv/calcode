import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, RefreshCw, X } from 'lucide-react'
import { TOOL_LABELS, type ToolType } from '../../../shared/agents'
import { getLocale, t } from '../../../shared/i18n'
import { currentQuota } from '../../../shared/quota'
import type {
  QuotaBalanceEntry,
  QuotaGroup,
  QuotaItem,
  QuotaReason,
  QuotaSnapshot,
  QuotaWindow
} from '../../../shared/types'
import { useSettingsStore } from '../stores/settings-store'
import { ProviderBrandIcon, toolToBrandPreset } from './ProviderBrandIcon'

function reason(code: QuotaReason) {
  return {
    unsupported: t('暂不支持配额'), not_signed_in: t('未登录'), missing_key: t('未配置密钥'),
    no_sample: t('暂无记录'), missing_window: t('仅部分配额窗口可用'), invalid_data: t('配额数据不完整'),
    permission_denied: t('无读取权限'), timeout: t('读取超时'), read_failed: t('读取失败'),
    expired: t('配额记录已过期'), outdated: t('数据已过期')
  }[code]
}

function formatPct(pct: number): string {
  const floored = Math.floor(pct * 10) / 10
  return Number.isInteger(floored) ? `${floored}%` : `${floored.toFixed(1)}%`
}

function remaining(ms: number): string {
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

function formatBalance(entry: QuotaBalanceEntry): string {
  const symbol = entry.currency === 'CNY' ? '¥' : entry.currency === 'USD' ? '$' : `${entry.currency} `
  const formatted = entry.total.toLocaleString(getLocale(), {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })
  return `${symbol}${formatted}`
}

function pctToneClass(pct: number): string {
  if (pct >= 100) return 'text-red-700 font-medium'
  if (pct >= 80) return 'text-amber-700 font-medium'
  return 'text-slate-800'
}

function barFillClass(pct: number): string {
  if (pct >= 100) return 'bg-red-500'
  if (pct >= 80) return 'bg-amber-500'
  return 'bg-slate-400'
}

function MiniProgressBar({ pct }: { pct: number }) {
  const clamped = Math.min(100, Math.max(0, pct))
  return (
    <span className="inline-flex h-1.5 w-8 shrink-0 overflow-hidden rounded-full bg-slate-200/90" aria-hidden="true">
      <span
        className={`h-full rounded-full transition-[width] duration-300 ${barFillClass(pct)}`}
        style={{ width: `${clamped > 0 ? Math.max(8, clamped) : 0}%` }}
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
              <span className="text-slate-400">· {t('距重置还有 {0}', remaining(reset - now))}</span>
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
    const resume = () => {
      if (!document.hidden) void refresh(true)
    }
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
        const windows: (QuotaWindow | null)[] = [item.window5h, item.windowWeek]
        for (const g of item.groups ?? []) {
          windows.push(g.window5h, g.windowWeek)
        }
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

interface BarRow {
  item: QuotaItem
  name: string
  preset?: string
  rank: number
}

function mergeAntigravityRows(rawRows: { item: QuotaItem; name: string; preset?: string }[]): BarRow[] {
  const clientIdx = rawRows.findIndex(r => r.item.id === 'agent:antigravity')
  const cliIdx = rawRows.findIndex(r => r.item.id === 'agent:agy')
  const merged = [...rawRows]

  // When both AGY Client and AGY CLI share the same account quota groups, render one unified Antigravity pill.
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

  // DeepSeek Harness shares DeepSeek API prepaid balance (no standalone coding plan); merge when DeepSeek balance exists.
  const dshIdx = merged.findIndex(r => r.item.id === 'agent:deepseek-harness')
  const deepseekApiIdx = merged.findIndex(
    r => r.item.kind === 'api' && r.preset === 'deepseek' && Boolean(r.item.prepaidBalance)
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

  // Match Orca's visual hierarchy: live quota/balance items on the left, local-token chips next, unavailable icons right.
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

function GroupPill({ group }: { group: QuotaGroup }) {
  return (
    <span className="inline-flex items-center gap-1">
      <span className="font-medium text-slate-700">{group.label}</span>
      {group.window5h && (
        <span className={pctToneClass(group.window5h.usedPct)}>
          {formatPct(group.window5h.usedPct)} <span className="font-normal text-slate-500">5h</span>
        </span>
      )}
      {group.window5h && group.windowWeek && <span className="text-slate-300">·</span>}
      {group.windowWeek && (
        <span className={pctToneClass(group.windowWeek.usedPct)}>
          {formatPct(group.windowWeek.usedPct)} <span className="font-normal text-slate-500">{t('周')}</span>
        </span>
      )}
    </span>
  )
}

export function QuotaBar() {
  const { snapshot, busy, failed, now, refresh } = useQuota()
  const providers = useSettingsStore(s => s.settings?.llmProviders)
  const [open, setOpen] = useState<string>()
  const trigger = useRef<HTMLButtonElement | null>(null)
  const footer = useRef<HTMLElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  const dismiss = () => {
    setOpen(undefined)
    trigger.current?.focus()
  }
  useEffect(() => {
    if (!open) return
    close.current?.focus()
    const outside = (event: PointerEvent) => {
      if (!footer.current?.contains(event.target as Node)) setOpen(undefined)
    }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [open])

  const compact = new Intl.NumberFormat(getLocale(), { notation: 'compact', maximumFractionDigits: 1 })
  const rawRows = snapshot?.items.map(raw => {
    const item = currentQuota(raw, now)
    const key = item.id.slice(item.kind.length + 1)
    const provider = providers?.find(p => p.id === key)
    const agent = item.kind === 'agent' ? key as ToolType : null
    return {
      item,
      name: agent ? TOOL_LABELS[agent] : provider?.name || 'API',
      preset: (agent ? toolToBrandPreset(agent) : provider?.presetId) ?? undefined
    }
  })
  const rows = rawRows ? mergeAntigravityRows(rawRows) : undefined
  const selected = rows?.find(row => row.item.id === open)
  const hasActiveQuota = rows?.some(({ item }) => item.usedPct !== null || (item.groups && item.groups.length > 0))
  const error = failed || rows?.some(({ item }) => item.status === 'error' || item.status === 'stale')

  return (
    <footer
      ref={footer}
      className="relative flex h-[30px] shrink-0 items-center gap-2 border-t border-slate-200 bg-[#FAFAFB] px-3 text-xs tabular-nums text-slate-600"
      onKeyDown={e => { if (open && e.key === 'Escape') { e.stopPropagation(); dismiss() } }}
    >
      {hasActiveQuota && (
        <span className="shrink-0 text-[11px] text-slate-400 select-none">{t('已用')}</span>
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
          const isGrouped = Boolean(item.groups && item.groups.length > 0)
          const hasWindows = !isGrouped && item.usedPct !== null
          const hasBalance = !isGrouped && !hasWindows && Boolean(item.prepaidBalance)
          const hasLocalOnly = !isGrouped && !hasWindows && !hasBalance && local?.tokens7d != null
          const isCompactWarning = !isGrouped && !hasWindows && !hasBalance && !hasLocalOnly

          const summaryWindow =
            item.window5h && (!item.windowWeek || item.window5h.usedPct >= item.windowWeek.usedPct)
              ? item.window5h
              : item.windowWeek
          const bothWindows = Boolean(item.window5h && item.windowWeek)
          const tooltipText = isCompactWarning && item.unavailableReason
            ? `${name} · ${reason(item.unavailableReason)}`
            : hasLocalOnly
              ? `${name} · ${t('本机近 7 天用量')} ${compact.format(local!.tokens7d!)} tokens`
              : name

          return (
            <button
              key={item.id}
              type="button"
              title={tooltipText}
              aria-label={name}
              aria-expanded={open === item.id}
              className={`flex h-6 shrink-0 items-center gap-1.5 rounded px-1.5 transition-colors hover:bg-slate-200/70 aria-expanded:bg-blue-50 focus-visible:outline-offset-[-2px] ${
                isCompactWarning ? 'px-1' : ''
              }`}
              onFocus={e => e.currentTarget.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })}
              onClick={e => { trigger.current = e.currentTarget; setOpen(open === item.id ? undefined : item.id) }}
            >
              <ProviderBrandIcon presetId={preset ?? 'custom'} />

              {isGrouped && (
                <span className="inline-flex items-center gap-2">
                  {item.groups!.map((group, idx) => (
                    <span
                      key={group.id}
                      className={idx > 0 ? 'border-l border-slate-200 pl-2' : undefined}
                    >
                      <GroupPill group={group} />
                    </span>
                  ))}
                </span>
              )}

              {hasWindows && summaryWindow && (
                <>
                  <MiniProgressBar pct={summaryWindow.usedPct} />
                  {bothWindows ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span className={pctToneClass(item.window5h!.usedPct)}>
                        {formatPct(item.window5h!.usedPct)} <span className="font-normal text-slate-500">5h</span>
                      </span>
                      <span className="text-slate-300">·</span>
                      <span className={pctToneClass(item.windowWeek!.usedPct)}>
                        {formatPct(item.windowWeek!.usedPct)} <span className="font-normal text-slate-500">{t('周')}</span>
                      </span>
                      {summaryWindow.resetAt != null && (
                        <span className="hidden xl:inline text-slate-500">{remaining(summaryWindow.resetAt - now)}</span>
                      )}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5">
                      <span className={pctToneClass(summaryWindow.usedPct)}>
                        {formatPct(summaryWindow.usedPct)}
                        {summaryWindow.usedPct >= 100 && ` ${t('已用尽')}`}
                      </span>
                      {summaryWindow.resetAt != null && (
                        <span className="text-slate-500">{remaining(summaryWindow.resetAt - now)}</span>
                      )}
                    </span>
                  )}
                </>
              )}

              {hasBalance && (
                <span className={item.prepaidBalance!.available && (primaryBalance?.total ?? 0) > 0 ? 'font-medium text-slate-800' : 'font-medium text-red-700'}>
                  {primaryBalance ? formatBalance(primaryBalance) : t('余额不足')}
                </span>
              )}

              {hasLocalOnly && (
                <span className="text-[11px] text-slate-500">
                  {compact.format(local!.tokens7d!)}
                </span>
              )}

              {isCompactWarning && (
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

      {selected && snapshot && (
        <section
          role="dialog"
          aria-label={selected.name}
          className="absolute bottom-full right-3 z-50 mb-1.5 w-80 max-w-[95vw] max-h-[80vh] overflow-auto rounded-lg border border-slate-200 bg-white p-3.5 shadow-lg space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <ProviderBrandIcon presetId={selected.preset ?? 'custom'} />
              <strong className="truncate text-sm text-slate-900">{selected.name}</strong>
            </div>
            <button
              ref={close}
              type="button"
              className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              aria-label={t('关闭')}
              onClick={dismiss}
            >
              <X className="size-4" />
            </button>
          </div>
          <Details item={selected.item} now={now} checkedAt={snapshot.checkedAt} />
        </section>
      )}
    </footer>
  )
}

function Details({ item, now, checkedAt }: { item: QuotaItem; now: number; checkedAt: number }) {
  const local = item.localUsage
  const hasGroups = Boolean(item.groups && item.groups.length > 0)
  const hasWindows = !hasGroups && (item.window5h != null || item.windowWeek != null)
  const hasBalance = Boolean(item.prepaidBalance)
  const isLocalOnly = !hasGroups && !hasWindows && !hasBalance && local != null

  return (
    <div className="space-y-2.5 text-xs text-slate-600">
      {item.unavailableReason && !isLocalOnly && (
        <p className="rounded bg-amber-50 px-2 py-1 text-amber-700">{reason(item.unavailableReason)}</p>
      )}

      {hasGroups && (
        <div className="space-y-3">
          {item.groups!.map(group => (
            <div key={group.id} className="space-y-1.5 rounded-md border border-slate-100 bg-slate-50/70 p-2">
              <div className="font-medium text-slate-800">{group.label}</div>
              {group.window5h && <DetailMeter label="5h" value={group.window5h} now={now} />}
              {group.windowWeek && <DetailMeter label={t('周')} value={group.windowWeek} now={now} />}
            </div>
          ))}
        </div>
      )}

      {hasWindows && (
        <div className="space-y-2">
          {item.window5h && <DetailMeter label="5h" value={item.window5h} now={now} />}
          {item.windowWeek && <DetailMeter label={t('周')} value={item.windowWeek} now={now} />}
        </div>
      )}

      {hasBalance && item.prepaidBalance && (
        <div className="space-y-1.5 rounded-md border border-slate-100 bg-slate-50/70 p-2.5">
          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-700">{t('账户余额')}</span>
            <span className={item.prepaidBalance.available ? 'text-emerald-700' : 'text-red-700'}>
              {item.prepaidBalance.available ? t('余额可用') : t('余额不足')}
            </span>
          </div>
          {item.prepaidBalance.entries.map(entry => (
            <div key={entry.currency} className="space-y-0.5 pt-1 border-t border-slate-200/70 first:border-t-0 first:pt-0">
              <div className="text-sm font-semibold text-slate-900">{formatBalance(entry)}</div>
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span>{t('充值余额')}</span>
                <span>{formatBalance({ ...entry, total: entry.toppedUp })}</span>
              </div>
              <div className="flex items-center justify-between text-[11px] text-slate-500">
                <span>{t('赠送余额')}</span>
                <span>{formatBalance({ ...entry, total: entry.granted })}</span>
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
        <div className="space-y-1 border-t border-slate-100 pt-2">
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

      <div className="space-y-0.5 border-t border-slate-100 pt-2 text-[11px] text-slate-400">
        {item.observedAt != null && (
          <p>{t('本机最近记录：{0}', new Date(item.observedAt).toLocaleString(getLocale()))}</p>
        )}
        <p>{t('检查时间：{0}', new Date(checkedAt).toLocaleString(getLocale()))}</p>
      </div>
    </div>
  )
}
