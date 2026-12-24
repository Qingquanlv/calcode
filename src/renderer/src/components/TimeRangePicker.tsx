import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MiniCalendar, type CalendarPreview } from './MiniCalendar'
import { MAX_CUSTOM_RANGE_DAYS, rollingDays } from '../../../shared/day-range'
import { useToolbarPopover } from './useToolbarPopover'
import { CalendarDays, ChevronDown } from 'lucide-react'
import { t } from '../../../shared/i18n'
import type { DashboardRange } from '../../../shared/types'
import {
  applyPickedDates, draftFor, parseDraft, preserveExactOnDayOpen, reconcilePreservedExact,
  type PreservedExactRange, type TimeRange
} from '../utils/time-range'
import { toDateValue } from '../utils/local-datetime'

interface Props {
  range: TimeRange
  label: string
  custom: boolean
  variant?: 'calendar' | 'gantt'
  dashboard?: { range: DashboardRange; onSelect: (range: Exclude<DashboardRange, 'custom'>) => void }
  preview?: CalendarPreview & { sidebar: HTMLDivElement | null; disabled?: boolean }
  onApply: (range: TimeRange) => void
}

export function TimeRangePicker({ range: selection, label, custom, variant = 'gantt', dashboard, preview, onApply }: Props) {
  const heading = variant === 'calendar'
  const popover = useToolbarPopover<HTMLFormElement>()
  const sidebar = preview?.sidebar
  const compact = preview && !sidebar
  const sidebarFocused = useRef(false)
  const preservedExactRef = useRef<PreservedExactRange | null>(null)
  const trigger = popover.trigger.ref
  useEffect(() => {
    preservedExactRef.current = compact ? null : reconcilePreservedExact(selection, preservedExactRef.current)
  }, [compact, selection.rangeStart, selection.rangeEnd, selection.exact])
  useLayoutEffect(() => {
    // After a grid unmounts, don't let arrow keys or Delete reach the main view.
    if (sidebarFocused.current && document.activeElement === document.body) {
      trigger.current?.focus({ preventScroll: true })
    }
    sidebarFocused.current = false
  }, [sidebar, preview?.anchor, selection.rangeStart, selection.rangeEnd, trigger])
  const title = dashboard ? t('统计周期') : t('选择时间范围')
  const today = dashboard ? toDateValue(Date.now()) : undefined
  const [draft, setDraft] = useState(() => draftFor(selection))
  const { start, end, range } = parseDraft(draft, selection)
  const days = range ? Math.round((range.rangeEnd - range.rangeStart) / 86_400_000) : 0
  let error: string | null = null
  if (!range) {
    const incomplete = !draft.start || !draft.end || (draft.exact && (!draft.from || !draft.to))
    if (!incomplete && draft.start > draft.end) error = t('结束日期不能早于开始日期')
    else if (!incomplete && draft.exact && start >= end) error = t('结束时间必须晚于开始时间')
    else error = t('请输入有效的日期和时间')
  } else if (dashboard && days > MAX_CUSTOM_RANGE_DAYS) {
    error = t('时间跨度最长支持 1 个月（{0} 天）', MAX_CUSTOM_RANGE_DAYS)
  } else if (today && draft.end > today) {
    error = t('统计日期不能晚于今天')
  }

  function fillDates(dates: TimeRange) {
    const { draft: next, applied } = applyPickedDates({
      compact: Boolean(compact),
      draft,
      selection,
      preserved: preservedExactRef.current,
      dates
    })
    if (!compact) {
      if (applied) {
        preservedExactRef.current = null
        return onApply(applied)
      }
      // A local time can be missing on the day clocks move forward.
      popover.panel.ref.current?.showPopover()
    }
    setDraft(next)
  }

  function apply(next: TimeRange) {
    preservedExactRef.current = null
    popover.close()
    onApply(next)
  }

  const calendar = preview && (
    <MiniCalendar
      key={compact ? 'compact' : 'sidebar'}
      {...preview}
      selection={compact && range ? range : selection}
      compact={compact}
      onRange={fillDates}
      onOpenDay={day => {
        if (compact) {
          preservedExactRef.current = null
          popover.close()
        } else {
          preservedExactRef.current = preserveExactOnDayOpen(selection, preservedExactRef.current, day)
        }
        preview.onOpenDay(day)
      }}
      onLocate={(day, event) => {
        preservedExactRef.current = null
        if (compact) popover.close()
        preview.onLocate(day, event)
      }}
    />
  )

  const presets = dashboard
    ? [
        { label: t('近 3 天'), days: 3 },
        { label: t('近 7 天'), days: 7 },
        { label: t('近 14 天'), days: 14 },
        { label: t('近 30 天'), days: 30 }
      ]
    : [
        { label: t('近 7 天'), days: 7 },
        { label: t('近 30 天'), days: 30 },
        { label: t('未来 7 天'), days: 7, offset: 0 }
      ]

  const size = dashboard ? 'h-[30px] max-w-[184px] text-xs justify-between px-2.5 rounded-lg border border-[#E5E7EB]' : heading
    ? 'h-[30px] @max-[640px]:h-[28px] max-w-full text-[17px] @max-[640px]:text-[15px] font-bold tracking-tight'
    : 'h-[26px] max-w-full mr-auto text-xs font-semibold'
  const color = dashboard
    ? 'bg-white text-[#1F2329] font-medium hover:bg-[#F5F6F7] hover:border-[#D0D5DD]'
    : (custom ? 'bg-[#EDF2FF] text-[#245BDB]' : 'text-[#1F2329]')
  const field = 'block w-full min-w-0 h-8 px-2 border border-[#DEE0E3] bg-white rounded-md focus:border-[#3370FF] outline-none text-[#1F2329]'

  return (
    <>
      {sidebar && createPortal(
        <div inert={preview.disabled} className="h-full min-h-0"
          onKeyDown={e => {
            if (e.key === 'Escape' && !e.defaultPrevented && !e.nativeEvent.isComposing) {
              e.preventDefault()
              trigger.current?.focus({ preventScroll: true })
            }
          }}
          onFocusCapture={() => { sidebarFocused.current = true }}
          onBlurCapture={e => { if (e.relatedTarget) sidebarFocused.current = false }}>
          {calendar}
        </div>, sidebar
      )}
      <button
        {...popover.trigger}
        aria-label={`${title} · ${label}`}
        aria-haspopup="dialog"
        title={custom ? label : title}
        onClick={() => setDraft(draftFor(selection))}
        className={`inline-flex items-center gap-1.5 rounded-md px-1.5 min-w-0 tabular-nums hover:bg-[#F0F5FF] transition-colors cursor-pointer ${size} ${color}`}
      >
        {!dashboard && !heading && <CalendarDays className="w-3.5 h-3.5 shrink-0" />}
        <span className="truncate">{label}</span>
        <ChevronDown className="w-3.5 h-3.5 shrink-0" />
      </button>
      <form
        {...popover.panel}
        role="dialog"
        aria-label={title}
        noValidate
        onSubmit={event => {
          event.preventDefault()
          if (range && !error) apply(range)
        }}
        className={`fixed inset-auto m-0 ${compact ? 'w-[506px]' : 'w-[334px]'} max-h-[calc(100vh-16px)] overflow-y-auto whitespace-normal max-w-[calc(100vw-16px)] p-3.5 rounded-xl border border-[#DEE0E3] bg-white shadow-[0_12px_32px_-8px_rgba(31,35,41,0.18)] text-xs text-[#1F2329] space-y-3`}
      >
        {popover.open && compact && (
          <div className="border-b border-border pb-3">
            {calendar}
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <strong className="font-semibold">{title}</strong>
          {dashboard ? (
            <span className="text-[11px] text-[#646A73]">{t('最长 1 个月 (31 天)')}</span>
          ) : (
            <label className="flex items-center gap-1.5 text-[#646A73] cursor-pointer">
              <input
                type="checkbox"
                className="accent-[#245BDB]"
                checked={draft.exact}
                onChange={e => setDraft({ ...draft, exact: e.target.checked })}
              />
              {t('指定时刻')}
            </label>
          )}
        </div>
        {dashboard && (
          <div className="flex gap-1.5">
            {([['today', t('今日')], ['week', t('本周')], ['month', t('本月')]] as const).map(([id, name]) => (
              <button key={id} type="button" aria-pressed={dashboard.range === id}
                className="flex-1 rounded-md py-1.5 cursor-pointer bg-canvas hover:text-primary aria-pressed:bg-[#EDF2FF] aria-pressed:text-primary"
                onClick={() => { popover.close(); dashboard.onSelect(id) }}>
                {name}
              </button>
            ))}
          </div>
        )}
        <div className="flex gap-1.5">
          {presets.map(preset => (
            <button
              key={preset.label}
              type="button"
              className="flex-1 whitespace-nowrap text-[11px] py-1.5 rounded-md bg-[#F5F6F7] hover:bg-[#EDF2FF] hover:text-[#245BDB] cursor-pointer"
              onClick={() => apply(rollingDays(preset.days, preset.offset))}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-2 gap-2">
          {(['start', 'end'] as const).map(key => {
            const time = key === 'start' ? 'from' : 'to'
            return (
              <div key={key} className="min-w-0 space-y-1.5">
                <label className="flex flex-col gap-1.5 text-[#646A73]">
                  <span>{key === 'start' ? t('开始日期') : t('结束日期')}</span>
                  <input type="date" max={today} className={field} value={draft[key]}
                    onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
                </label>
                {draft.exact && (
                  <input type="time" className={field} value={draft[time]}
                    aria-label={key === 'start' ? t('开始时间') : t('结束时间')}
                    onChange={e => setDraft({ ...draft, [time]: e.target.value })} />
                )}
              </div>
            )
          })}
        </div>
        {error ? <div role="alert" className="text-[#D54941]">{error}</div> : dashboard && (
          <div className="text-[11px] text-[#646A73]">{t('已选 {0} 天，自动与前 {1} 天环比', days, days)}</div>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={popover.close} className="rounded-md px-3 py-1.5 hover:bg-[#F5F6F7] cursor-pointer">{t('取消')}</button>
          <button type="submit" disabled={Boolean(error)} className="rounded-md px-3.5 py-1.5 text-white bg-[#245BDB] hover:bg-[#3370FF] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer">{t('应用')}</button>
        </div>
      </form>
    </>
  )
}
