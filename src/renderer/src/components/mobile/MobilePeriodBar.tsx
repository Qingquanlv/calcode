import { useId, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, SlidersHorizontal } from 'lucide-react'
import { getLocale, t } from '../../../../shared/i18n'

export type MobileTimeScale = 'day' | '3day' | 'week' | 'month'
export type MobileGanttScale = MobileTimeScale | '15min'

type MobilePeriodBarProps = {
  anchorMs: number
  onShift: (offset: -1 | 1) => void
  onToday: () => void
} & (
  | {
      kind: 'calendar'
      date: string
      onDateChange: (date: string) => void
      view: MobileTimeScale | 'agenda'
      onViewChange: (view: MobileTimeScale | 'agenda') => void
    }
  | {
      kind: 'gantt'
      view: MobileGanttScale
      onViewChange: (view: MobileGanttScale) => void
      count: number
      children: ReactNode
    }
)

export function MobilePeriodBar(props: MobilePeriodBarProps) {
  const [panel, setPanel] = useState<'views' | 'settings' | null>(null)
  const id = useId()
  const period = new Date(props.anchorMs).toLocaleDateString(getLocale(), props.view === '15min'
    ? { month: 'short', day: 'numeric' }
    : { year: 'numeric', month: 'short' })
  const views = [
    { id: 'day', label: t('日'), title: t('日视图') },
    { id: '3day', label: t('3日'), title: t('3 日视图') },
    { id: 'week', label: t('周'), title: t('周视图') },
    { id: 'month', label: t('月'), title: t('月视图') }
  ] as const
  const selected = props.view === '15min'
    ? { label: t('15分'), title: t('15分') }
    : views.find(option => option.id === props.view)
  const toggle = (target: 'views' | 'settings') => setPanel(current => current === target ? null : target)

  return (
    <div className="shrink-0 bg-[var(--m-surface)] border-b border-[var(--m-border)]">
      <div className="flex items-center gap-1 pl-1 pr-2 min-h-11">
        <div className="flex items-center min-w-0">
          <button type="button" aria-label={t('上一周期')} onClick={() => props.onShift(-1)}
            className="w-9 h-11 shrink-0 flex items-center justify-center">
            <ChevronLeft size={19} />
          </button>
          <span className="relative text-base font-semibold truncate leading-10">
            {period}
            {props.kind === 'calendar' && (
              <input type="date" aria-label={t('选择日期')} value={props.date}
                onChange={e => props.onDateChange(e.target.value)}
                className="absolute inset-0 w-full h-full opacity-0" />
            )}
          </span>
          <button type="button" aria-label={t('下一周期')} onClick={() => props.onShift(1)}
            className="w-9 h-11 shrink-0 flex items-center justify-center">
            <ChevronRight size={19} />
          </button>
        </div>
        <button type="button" onClick={props.onToday} className="shrink-0 min-h-11 min-w-10 px-1 text-sm text-[var(--m-primary)]">
          {t('今天')}
        </button>
        <button type="button" aria-expanded={panel === 'views'} aria-controls={id}
          aria-label={selected?.title ?? t('日程视图')}
          onClick={() => toggle('views')} className="ml-auto shrink-0 min-h-11 flex items-center text-sm font-medium">
          <span className="flex items-center gap-1 px-2">
            <span className="hidden min-[380px]:inline">{selected?.title ?? t('日程视图')}</span>
            <span className="min-[380px]:hidden">{selected?.label ?? t('日程')}</span>
            {panel === 'views' ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </span>
        </button>
        {props.kind === 'gantt' && (
          <button type="button" aria-expanded={panel === 'settings'} aria-controls={id + '-settings'}
            aria-label={`${t('甘特图设置')} · ${t('{0} 项', props.count)}`}
            onClick={() => toggle('settings')}
            className="h-11 min-w-10 px-2 shrink-0 flex items-center justify-center gap-1 text-mobile-meta text-[var(--m-text-secondary)] aria-expanded:text-[var(--m-primary)]">
            <SlidersHorizontal size={17} />
            <span className="hidden min-[380px]:inline tabular-nums">{props.count}</span>
          </button>
        )}
      </div>
      <div id={id} hidden={panel !== 'views'} className="px-3 pb-2">
        <div className="mobile-segments">
          {props.kind === 'calendar' && (
            <button type="button" data-mobile-calendar-mode="agenda" aria-pressed={props.view === 'agenda'}
              onClick={() => { props.onViewChange('agenda'); setPanel(null) }}>
              {t('日程')}
            </button>
          )}
          {props.kind === 'gantt' && (
            <button type="button" data-mobile-gantt-scale="15min" aria-pressed={props.view === '15min'}
              onClick={() => { props.onViewChange('15min'); setPanel(null) }}>
              {t('15分')}
            </button>
          )}
          {views.map(view => (
            <button key={view.id} type="button"
              data-mobile-calendar-mode={props.kind === 'calendar' ? view.id : undefined}
              data-mobile-gantt-scale={props.kind === 'gantt' ? view.id : undefined}
              aria-pressed={props.view === view.id}
              onClick={() => { props.onViewChange(view.id); setPanel(null) }}>
              {view.label}
            </button>
          ))}
        </div>
      </div>
      {props.kind === 'gantt' && (
        <div id={id + '-settings'} hidden={panel !== 'settings'} className="px-3 pb-2">
          {props.children}
        </div>
      )}
    </div>
  )
}
