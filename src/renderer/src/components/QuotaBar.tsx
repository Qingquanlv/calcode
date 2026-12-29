import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, RefreshCw, X } from 'lucide-react'
import { TOOL_LABELS, type ToolType } from '../../../shared/agents'
import { getLocale, t } from '../../../shared/i18n'
import { currentQuota } from '../../../shared/quota'
import type { QuotaItem, QuotaReason, QuotaSnapshot, QuotaWindow } from '../../../shared/types'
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

function remaining(ms: number) {
  const minutes = Math.floor(ms / 60000)
  if (minutes >= 1440) return Math.floor(minutes / 1440) + 'd ' + Math.floor(minutes / 60) % 24 + 'h'
  if (minutes >= 60) return Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm'
  if (minutes) return minutes + 'm'
  return Math.ceil(ms / 1000) + 's'
}

function Meter({ label, value, now, detail = false }: {
  label: string; value: QuotaWindow | null; now: number; detail?: boolean
}) {
  const pct = value?.usedPct ?? 0
  const reset = value?.resetAt
  return <span className={detail ? 'block space-y-1' : 'inline-flex items-center gap-1'}>
    <span className="text-slate-500">{label}</span>{' '}
    {value ? <>
      <span className={pct >= 100 ? 'text-red-700' : pct >= 80 ? 'text-amber-700' : 'text-slate-800'}>
        {pct >= 80 && <AlertTriangle className="inline size-3" />} {t('已用 {0}%', Math.floor(pct * 10) / 10)}
        {pct === 100 && ' ' + t('已用尽')}
      </span>{' '}
      {reset ? <span className="text-slate-500">{detail
        ? t('距重置还有 {0}', remaining(reset - now)) : remaining(reset - now)}</span> : t('重置时间未知')}
      {detail && <>
        <progress className="block w-full h-1.5 accent-blue-600" value={pct} max={100} aria-label={label} />
        {reset && <span className="block">{t('重置于 {0}', new Date(reset).toLocaleString(getLocale()))}</span>}
      </>}
    </> : '—'}
  </span>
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
      const crossed = snapshot?.items.some(item => [item.window5h, item.windowWeek].some(w =>
        w?.resetAt != null && w.resetAt > previous && w.resetAt <= time))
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

  const compact = new Intl.NumberFormat(getLocale(), { notation: 'compact' })
  const rows = snapshot?.items.map(raw => {
    const item = currentQuota(raw, now)
    const key = item.id.slice(item.kind.length + 1)
    const provider = providers?.find(p => p.id === key)
    const agent = item.kind === 'agent' ? key as ToolType : null
    return { item, name: agent ? TOOL_LABELS[agent] : provider?.name || 'API',
      preset: agent ? toolToBrandPreset(agent) : provider?.presetId }
  })
  const selected = rows?.find(row => row.item.id === open)
  const error = failed || rows?.some(({ item }) =>
    item.status === 'error' || item.status === 'stale' || item.localUsage?.partial)
  return <footer ref={footer} className="relative flex h-[30px] shrink-0 items-center gap-2 border-t border-slate-200 bg-white px-3 text-xs tabular-nums text-slate-600"
    onKeyDown={e => { if (open && e.key === 'Escape') { e.stopPropagation(); dismiss() } }}>
    <div onWheel={event => {
      const list = event.currentTarget
      if (event.deltaX === 0 && list.scrollWidth > list.clientWidth) list.scrollLeft += event.deltaY
    }} className="flex flex-1 min-w-0 items-center overflow-x-auto whitespace-nowrap divide-x divide-slate-200 [scrollbar-width:none]">
      {failed && <span className="text-red-700">{t('读取失败')}</span>}
      {!failed && !rows && t('正在读取配额…')}
      {rows?.length === 0 && t('未启用智能体或 API')}
      {rows?.map(({ item, name, preset }) => {
        const local = item.localUsage
        const short = item.window5h && item.window5h.usedPct === item.usedPct
        return <button key={item.id} type="button" aria-expanded={open === item.id}
          className="flex h-7 shrink-0 items-center gap-1.5 px-2 hover:bg-slate-100 aria-expanded:bg-blue-50 focus-visible:outline-offset-[-2px]"
          onFocus={e => e.currentTarget.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })}
          onClick={e => { trigger.current = e.currentTarget; setOpen(open === item.id ? undefined : item.id) }}>
          <ProviderBrandIcon presetId={preset ?? 'custom'} />
          <span className="max-w-36 truncate font-medium text-slate-800">{name}</span>
          {item.usedPct !== null ? <>
            <span className="hidden lg:flex gap-2">
              <Meter label="5h" value={item.window5h} now={now} />
              <Meter label="7d" value={item.windowWeek} now={now} />
            </span>
            <span className="lg:hidden"><Meter label={short ? '5h' : '7d'} value={short ? item.window5h : item.windowWeek} now={now} /></span>
          </> : <>
            {item.unavailableReason && reason(item.unavailableReason)}
            {local?.tokens7d != null && <>
              <span className="hidden lg:inline">5h {local.tokens5h == null ? '—' : compact.format(local.tokens5h)}</span>
              <span>7d {compact.format(local.tokens7d)} tokens</span>
            </>}
          </>}
          {item.status === 'stale' && <span className="text-amber-700">{t('数据已过期')}</span>}
          {local?.partial && <AlertTriangle aria-label={t('本机用量不完整')} className="size-3 text-amber-700" />}
        </button>
      })}
    </div>
    <button type="button" className="p-1 rounded hover:bg-slate-100 disabled:opacity-60" title={t('刷新配额')}
      aria-label={t('刷新配额')} disabled={busy} onClick={() => void refresh(true)}>
      <RefreshCw className={busy ? 'size-4 animate-spin' : 'size-4'} />
    </button>
    <span className="sr-only" aria-live="polite">{busy ? '' : error ? t('配额刷新异常') : snapshot && t('配额已更新')}</span>
    {selected && snapshot && <section role="dialog" aria-label={selected.name}
      className="absolute bottom-full right-3 z-50 mb-1 w-80 max-w-[95vw] max-h-[80vh] overflow-auto rounded-lg border border-slate-200 bg-white p-4 shadow-lg space-y-2">
      <div className="flex items-center justify-between"><strong className="truncate">{selected.name}</strong>
        <button ref={close} aria-label={t('关闭')} onClick={dismiss}><X className="size-4" /></button></div>
      <Details item={selected.item} now={now} checkedAt={snapshot.checkedAt} />
    </section>}
  </footer>
}

function Details({ item, now, checkedAt }: { item: QuotaItem; now: number; checkedAt: number }) {
  const local = item.localUsage
  return <>
    {item.unavailableReason && <p className="text-amber-700">{reason(item.unavailableReason)}</p>}
    <Meter label="5h" value={item.window5h} now={now} detail />
    <Meter label="7d" value={item.windowWeek} now={now} detail />
    {local && <div className="border-t border-slate-200 pt-2">
      <p>{t('本机近 5 小时用量')} · {local.tokens5h?.toLocaleString(getLocale()) ?? '—'} tokens</p>
      <p>{t('本机近 7 天用量')} · {local.tokens7d?.toLocaleString(getLocale()) ?? '—'} tokens</p>
      <p>{t('按 5 分钟汇总，不代表账户配额')}</p>
      {local.partial && <p className="text-amber-700">{t('本机用量不完整')}</p>}
    </div>}
    {item.observedAt != null && <p>{t('本机最近记录：{0}', new Date(item.observedAt).toLocaleString(getLocale()))}</p>}
    <p>{t('检查时间：{0}', new Date(checkedAt).toLocaleString(getLocale()))}</p>
  </>
}
