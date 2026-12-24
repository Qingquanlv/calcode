import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { localMidnight } from '../../../shared/day-range'
import { getLocale, t } from '../../../shared/i18n'
import type { CalendarEventAutomation } from '../../../shared/types'
import { type AgendaItem, daySelection, indexCalendarDays, miniMonthDays, shiftMonthClamped } from '../utils/mini-calendar'
import type { TimeRange } from '../utils/time-range'
import { DayAgenda } from './DayAgenda'

export interface CalendarPreview {
  anchor: number
  today: number
  events: readonly AgendaItem[]
  automations?: Record<string, CalendarEventAutomation>
  emptyMessage: string
  plans?: boolean
  onOpenDay: (day: number) => void
  onLocate: (day: number, event: AgendaItem) => void
}

interface Props extends CalendarPreview {
  selection: TimeRange
  compact?: boolean
  onRange: (range: TimeRange) => void
}

function inBounds(day: number) {
  const year = new Date(day).getFullYear()
  return year >= 1000 && year <= 9999
}

function hitDay(x: number, y: number, grid: HTMLElement) {
  const cell = document.elementFromPoint(x, y)?.closest<HTMLButtonElement>('button[data-day]:enabled')
  return cell && grid.contains(cell) ? Number(cell.dataset.day) : null
}

export function MiniCalendar({
  anchor, today, selection, events, automations, plans, emptyMessage, compact, onRange, onOpenDay, onLocate
}: Props) {
  const locale = getLocale()
  const anchorDay = localMidnight(anchor)
  const [preview, setPreview] = useState(anchorDay)
  const [cursor, setCursor] = useState(anchorDay)
  const rangeAnchor = useRef(anchorDay)
  const lastAnchorRef = useRef(anchorDay)
  const [drag, setDrag] = useState<{ start: number; end: number } | null>(null)
  const grid = useRef<HTMLDivElement>(null)
  const refocus = useRef(false)

  useEffect(() => {
    if (anchorDay !== lastAnchorRef.current) {
      lastAnchorRef.current = anchorDay
      setPreview(anchorDay)
      setCursor(anchorDay)
      rangeAnchor.current = anchorDay
    }
  }, [anchorDay])
  const month = new Date(cursor)
  const first = +new Date(month.getFullYear(), month.getMonth(), 1)
  const days = useMemo(() => miniMonthDays(first), [first])
  const byDay = useMemo(() => indexCalendarDays(events, days), [events, days])
  const fullDate = useMemo(() => new Intl.DateTimeFormat(locale, { dateStyle: 'full' }), [locale])
  const bounds = drag && drag.start !== drag.end ? daySelection(drag.start, drag.end) : selection
  const last = localMidnight(bounds.rangeEnd - 1)
  const from = localMidnight(bounds.rangeStart)
  const gridHint = compact
    ? t('单击预览当日并设为起点，拖动或按住 Shift 单击选择日期范围')
    : t('单击切到当日视图，拖动或按住 Shift 单击选择日期范围')
  const monthButton = 'grid size-7 place-items-center rounded-lg text-text-secondary enabled:hover:bg-[#E6EAF2] enabled:hover:text-primary enabled:cursor-pointer disabled:opacity-40 focus-visible:outline-primary'

  useLayoutEffect(() => {
    if (refocus.current) grid.current?.querySelector<HTMLButtonElement>('[tabindex="0"]')?.focus({ preventScroll: true })
    refocus.current = false
  }, [cursor])

  useEffect(() => {
    const cancel = () => setDrag(null)
    window.addEventListener('blur', cancel)
    return () => window.removeEventListener('blur', cancel)
  }, [])

  function move(day: number, focus = false) {
    if (!inBounds(day)) return
    refocus.current = focus && cursor !== day
    setCursor(day)
    // Crossing a month boundary can move the old preview off the grid.
    if (!focus || new Date(day).getMonth() !== month.getMonth()) setPreview(day)
  }

  function selectRange(start: number, end: number) {
    const dates = daySelection(start, end)
    if (compact) {
      move(dates.rangeStart, true)
      setPreview(dates.rangeStart)
      rangeAnchor.current = dates.rangeStart
    }
    onRange(dates)
  }

  function choose(day: number, extend: boolean) {
    if (extend && rangeAnchor.current !== day) selectRange(rangeAnchor.current, day)
    else {
      rangeAnchor.current = day
      move(day, true)
      setPreview(day)
      if (!compact) onOpenDay(day)
    }
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
    const key = event.key
    if (key === 'Escape' && drag) {
      event.preventDefault()
      setDrag(null)
      return
    }
    if (drag) return
    const weekday = (new Date(cursor).getDay() + 6) % 7
    const offsets: Record<string, number> = {
      ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -weekday, End: 6 - weekday
    }
    if (key === 'PageUp' || key === 'PageDown') move(shiftMonthClamped(cursor, key === 'PageUp' ? -1 : 1), true)
    else if (Object.hasOwn(offsets, key)) move(localMidnight(cursor, offsets[key]), true)
    else if (key === 'Enter' || key === ' ') choose(cursor, event.shiftKey)
    else return
    event.preventDefault()
    event.stopPropagation()
  }

  return (
    <div className={`flex min-h-0 select-none ${compact ? 'gap-4' : 'h-full flex-col gap-3 py-3 [@media(max-height:745px)]:gap-1.5 [@media(max-height:745px)]:py-1.5'}`}>
      <div className="w-[212px] shrink-0">
        <div className="mb-1.5 flex h-7 items-center gap-0.5">
          <strong className="mr-auto text-[14px] font-semibold tracking-tight text-text-primary" aria-live="polite">
            {month.toLocaleDateString(locale, { month: 'long', year: 'numeric' })}
          </strong>
          {(month.getFullYear() !== new Date(today).getFullYear() || month.getMonth() !== new Date(today).getMonth()) && (
            <button type="button" onClick={() => choose(today, false)}
              className="h-6 cursor-pointer rounded-md px-1.5 text-[11px] font-medium text-primary hover:bg-primary/5">
              {t('本月')}
            </button>
          )}
          {([-1, 1] as const).map(dir => {
            const target = shiftMonthClamped(cursor, dir)
            const label = dir === -1 ? t('浏览上月') : t('浏览下月')
            return (
              <button key={dir} type="button" className={monthButton} disabled={target === cursor}
                title={label} aria-label={label} onClick={() => move(target)}>
                {dir === -1 ? <ChevronLeft className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              </button>
            )
          })}
        </div>
        <div className="mb-0.5 grid grid-cols-7 text-center text-[11px] font-medium leading-6 text-text-secondary" aria-hidden="true">
          {days.slice(0, 7).map(day => <span key={+day}>{day.toLocaleDateString(locale, { weekday: 'narrow' })}</span>)}
        </div>
        <div ref={grid} role="group" aria-label={t('迷你月历')} title={gridHint}
          aria-description={gridHint}
          className="grid touch-none grid-cols-7 gap-y-0.5 [@media(max-height:745px)]:gap-y-0" onKeyDown={navigate}
          onPointerDown={event => {
            if (event.button !== 0 || !event.isPrimary || event.ctrlKey) return
            const day = hitDay(event.clientX, event.clientY, event.currentTarget)
            if (day === null) return
            event.currentTarget.setPointerCapture(event.pointerId)
            setDrag({ start: day, end: day })
          }}
          onPointerMove={event => {
            if (!drag || !event.isPrimary) return
            const end = hitDay(event.clientX, event.clientY, event.currentTarget)
            if (end !== null && end !== drag.end) setDrag({ ...drag, end })
          }}
          onLostPointerCapture={() => setDrag(null)}
          onPointerCancel={() => setDrag(null)}
          onPointerUp={event => {
            if (!drag || !event.isPrimary) return
            setDrag(null)
            const end = hitDay(event.clientX, event.clientY, event.currentTarget)
            if (end === null) return
            if (end !== drag.start) selectRange(drag.start, end)
            else choose(end, event.shiftKey)
          }}>
          {days.map((day, i) => {
            const ms = +day
            const count = byDay.get(ms)?.length ?? 0
            const chosen = preview === ms
            const current = ms === today
            const inRange = ms >= from && ms <= last
            const edge = !!drag && drag.start !== drag.end && (ms === from || ms === last)
            const active = drag && drag.start !== drag.end ? edge : chosen
            const label = plans ? t('{0}，任务计划 {1} 项', fullDate.format(day), count) : t('{0}，日程 {1} 项', fullDate.format(day), count)
            return (
              <button key={ms} data-day={ms} type="button" disabled={!inBounds(ms)}
                tabIndex={cursor === ms ? 0 : -1} aria-label={label}
                aria-pressed={chosen} aria-current={current ? 'date' : undefined}
                aria-description={inRange ? t('在所选范围内') : undefined}
                onClick={event => { if (event.detail === 0) choose(ms, event.shiftKey) }}
                className={`group relative grid h-[30px] place-items-center text-xs tabular-nums enabled:cursor-pointer [@media(max-height:745px)]:h-[27px]
                  focus-visible:z-10 focus-visible:rounded-lg focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-primary
                  ${inRange ? 'bg-[#E5ECFB]' : ''} ${ms === from || i % 7 === 0 ? 'rounded-l-lg' : ''} ${ms === last || i % 7 === 6 ? 'rounded-r-lg' : ''}`}>
                <span className={`relative grid size-[26px] place-items-center rounded-full pb-0.5 transition-colors
                  ${active ? `font-semibold text-white shadow-xs ${current ? 'bg-[#E6352C]' : 'bg-primary'}`
                    : current ? 'font-semibold text-[#D83229] ring-1 ring-inset ring-[#EC7972]'
                    : day.getMonth() !== month.getMonth() ? 'text-text-muted group-hover:bg-[#DBE4F7]'
                    : `group-hover:bg-[#DCE5F8] ${i % 7 >= 5 ? 'text-text-secondary' : 'text-text-primary'}`}`}>
                  {day.getDate()}
                  {count > 0 && <span className={`absolute bottom-[2px] size-[3px] rounded-full ${active ? 'bg-white' : current ? 'bg-[#D83229]' : 'bg-[#667B9D]'}`} />}
                </span>
              </button>
            )
          })}
        </div>
      </div>
      <DayAgenda plans={plans} day={preview} events={byDay.get(preview) ?? []} automations={automations}
        compact={compact} emptyMessage={emptyMessage} onOpenDay={() => onOpenDay(preview)} onLocate={event => onLocate(preview, event)} />
    </div>
  )
}
