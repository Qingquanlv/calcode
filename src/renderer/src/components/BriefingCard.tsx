import { t } from '../../../shared/i18n'
import type { ChiefOfStaffProactivity, DeterministicBriefing } from '../../../shared/types'
import { useBriefing, useReminderPreference, type BriefingPeriod } from '../hooks/useChiefOfStaff'

export function BriefingControls({ briefing, period, onChange, desktop = false }: {
  briefing: DeterministicBriefing
  period: BriefingPeriod
  onChange: (period: BriefingPeriod) => void
  desktop?: boolean
}) {
  const { proactivity, setProactivity } = useReminderPreference()
  return (
    <div className="flex flex-wrap items-center gap-2 text-[11px]">
      <select className="bg-transparent cursor-pointer" aria-label={t('简报类型')}
        value={period} onChange={event => onChange(event.target.value as BriefingPeriod)}>
        <option value="morning">{t('晨报')}</option>
        <option value="evening">{t('晚报')}</option>
        <option value="weekly">{t('近 7 天周报')}</option>
      </select>
      {desktop && (
        <select className="bg-transparent cursor-pointer" aria-label={t('幕僚长提醒')}
          value={proactivity} onChange={event => setProactivity(event.target.value as ChiefOfStaffProactivity)}>
          <option value="briefings_only">{t('仅简报')}</option>
          <option value="balanced">{t('均衡提醒 · 避开专注时段')}</option>
          <option value="proactive">{t('积极提醒 · 含专注时段')}</option>
        </select>
      )}
      {briefing.metrics.flowEfficiencyPct != null && (
        <span className="tabular-nums">{t('流动效率 {0}%', briefing.metrics.flowEfficiencyPct)}</span>
      )}
    </div>
  )
}

export function BriefingCard({ compact }: { compact: boolean }) {
  const desktop = !window.__calcodeRemoteController
  const { briefing, period, setPeriod } = useBriefing(desktop ? 'desktop' : null)
  if (!briefing) return null
  const title = period === 'weekly' ? t('幕僚长周报') : t('幕僚长今日简报')
  const { waitingCount, activeConcurrency, pendingMemories } = briefing.metrics
  const summary = t('待处理 {0} · 并发 {1} · 候选记忆 {2}', waitingCount, activeConcurrency, pendingMemories)
  const content = (
    <div className="space-y-1.5 text-xs text-left text-[#4E5969]">
      <BriefingControls briefing={briefing} period={period} onChange={setPeriod} desktop />
      <p className="text-[11.5px]">{briefing.headline}</p>
      {briefing.topActions.slice(0, 3).map(action => (
        <div key={action.targetKey} className="text-[11px] text-[#1F2329] flex flex-wrap items-center justify-between gap-x-2 bg-white rounded-md border border-[#EAEEF5] px-2 py-1">
          <span className="truncate font-medium" title={action.title}>{action.title}</span>
          <span className="text-[#245BDB]">{action.reason}</span>
        </div>
      ))}
    </div>
  )
  if (compact) return (
    <details className="shrink-0 max-h-[40%] overflow-y-auto border-b border-[#EAEEF5] px-3 py-2 text-xs">
      <summary className="cursor-pointer font-medium text-[#4E5969]">{title} · {summary}</summary>
      <div className="pt-2">{content}</div>
    </details>
  )
  return (
    <div className="text-left rounded-xl border border-[#DCE3F1] bg-[#FAFBFD] p-3 space-y-1.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold text-[#1F2329]">{title}</span>
        <span className="text-[11px] text-[#646A73] tabular-nums">{summary}</span>
      </div>
      {content}
    </div>
  )
}
