import { ChevronRight } from 'lucide-react'
import { isAgentLauncherTool, TOOL_LABELS } from '../../../shared/agents'
import { localMidnight } from '../../../shared/day-range'
import { getLocale, t } from '../../../shared/i18n'
import type { AgendaItem } from '../utils/mini-calendar'
import type { CalendarEventAutomation } from '../../../shared/types'
import { formatDurationChinese, getProjectPillStyle } from '../utils/gantt-math'
import { toDateTimeLocalValue } from '../utils/local-datetime'
import { AgentLogo } from './AgentLauncherPicker'

interface Props {
  day: number
  events: readonly AgendaItem[]
  plans?: boolean
  automations?: Record<string, CalendarEventAutomation>
  onLocate: (event: AgendaItem) => void
  onOpenDay: () => void
  emptyMessage: string
  compact?: boolean
}

export function DayAgenda({ day, events, automations, plans, onLocate, onOpenDay, compact, emptyMessage }: Props) {
  const date = new Date(day)
  const label = getLocale() === 'en'
    ? date.toLocaleDateString('en', { month: 'short', day: 'numeric', weekday: 'short' })
    : date.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' }) + ' ' + date.toLocaleDateString('zh-CN', { weekday: 'short' })
  const start = localMidnight(day)
  const focus = 'cursor-pointer rounded-lg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary'

  return (
    <section className={`flex min-w-0 min-h-0 flex-col border-border ${compact ? 'flex-1 border-l pl-4' : 'border-t pt-2.5'}`}>
      <div className="flex flex-wrap shrink-0 items-center gap-1 pb-1">
        <div aria-live="polite" aria-atomic="true" className="flex items-center gap-1">
          <strong className="whitespace-nowrap text-[13px] font-semibold text-text-primary">{label}</strong>
          <span className="min-w-5 rounded-md bg-[#E9ECF2] px-1 py-px text-center text-[11px] font-medium tabular-nums text-text-secondary"
            title={plans ? t('{0}，任务计划 {1} 项', label, events.length) : t('{0} 项', events.length)}>
            {plans ? t('计划 {0}', events.length) : events.length}
          </span>
        </div>
        <button type="button" onClick={onOpenDay} title={plans ? t('查看 {0} 的任务', label) : t('查看 {0} 的日程', label)}
          className={`${focus} ml-auto inline-flex h-7 shrink-0 items-center pl-1 text-xs font-medium text-primary hover:bg-primary/5`}>
          {t('查看当日')}<ChevronRight className="size-3.5" />
        </button>
      </div>
      <div key={start} className="min-h-0 overflow-y-auto overscroll-contain">
        {!events.length && <p className="py-2 text-xs text-text-secondary">{emptyMessage}</p>}
        {events.slice(0, 3).map(event => {
          const tool = event.agentTool ?? automations?.[event.eventId]?.agentTool
          const color = event.projectName ? getProjectPillStyle(event.projectName).text : event.calendarColor || '#245BDB'
          const time = event.allDay ? t('全天') : event.startAt < start ? t('跨日') : toDateTimeLocalValue(event.startAt).slice(-5)
          const duration = !event.allDay && event.endAt > event.startAt && formatDurationChinese(event.endAt - event.startAt)
          const details = [event.projectName || event.calendarName, duration].filter(Boolean).join(' · ')
          const action = plans ? t('定位任务计划「{0}」', event.title) : t('定位日程「{0}」', event.title)
          const title = [action, time, details, tool && TOOL_LABELS[tool]].filter(Boolean).join(' · ')
          return (
            <button key={event.eventId} type="button" title={title} aria-label={title} onClick={() => onLocate(event)}
              className={`${focus} flex w-full items-center gap-2 px-1 py-2 text-left transition-colors hover:bg-primary/5 [@media(max-height:745px)]:py-1`}>
              <span className="w-10 shrink-0 text-center text-[11px] font-medium tabular-nums text-text-primary">{time}</span>
              <span className="w-[3px] shrink-0 self-stretch rounded-full" style={{ backgroundColor: color }} />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium leading-[18px] text-text-primary">{event.title}</span>
                <span className="block truncate text-[11px] leading-4 text-text-secondary">{details}</span>
              </span>
              {tool && isAgentLauncherTool(tool) && <AgentLogo tool={tool} size="size-4" />}
            </button>
          )
        })}
      </div>
    </section>
  )
}
