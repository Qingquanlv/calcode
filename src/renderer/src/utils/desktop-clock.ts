import { useCalendarStore } from '../stores/calendar-store'
import { isSameDay } from './calendar-range'

export function watchDesktopClock(onTick: (now: number) => void): () => void {
  let today = new Date(Date.now())
  const update = () => {
    const now = Date.now()
    const next = new Date(now)
    if (!isSameDay(today, next)) {
      // Only follow views that were on today. The user may be browsing
      // another date in either pane, or have selected an explicit range.
      const { anchor, period, ganttAnchorDate, ganttPeriod } = useCalendarStore.getState()
      const calendar = typeof period === 'string' && isSameDay(today, new Date(anchor))
      const gantt = typeof ganttPeriod === 'string' && isSameDay(today, new Date(ganttAnchorDate))
      today = next
      if (calendar || gantt) {
        useCalendarStore.setState({
          ...(calendar && { anchor: now }),
          ...(gantt && { ganttAnchorDate: now })
        })
      }
    }
    onTick(now)
  }
  const resume = () => { if (!document.hidden) update() }
  const timer = setInterval(update, 30_000)
  window.addEventListener('focus', update)
  window.addEventListener('pageshow', update)
  document.addEventListener('visibilitychange', resume)
  return () => {
    clearInterval(timer)
    window.removeEventListener('focus', update)
    window.removeEventListener('pageshow', update)
    document.removeEventListener('visibilitychange', resume)
  }
}
