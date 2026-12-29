// @vitest-environment happy-dom
import type { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mountAppBootstrap } from '../src/renderer/src/stores/useAppBootstrap'
import { useCalendarStore } from '../src/renderer/src/stores/calendar-store'
import { useBoardStore } from '../src/renderer/src/stores/board-store'
import { useAutomationStore } from '../src/renderer/src/stores/automation-store'
import type { ElectronAPI } from '../src/shared/types'

declare const window: Window
const { document, Event } = window
const { watchDesktopClock } = await vi.importActual<{
  watchDesktopClock: (onTick: (now: number) => void) => () => void
}>('../src/renderer/src/utils/desktop-clock')

const beforeMidnight = new Date(2026, 11, 29, 23, 59, 50).getTime()
const afterSleep = new Date(2027, 0, 2, 9, 0).getTime()
const calendar = useCalendarStore.getState

describe('desktop task freshness', () => {
  let disconnect: () => void
  let automationSaved: () => void
  const clock = vi.fn()

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(beforeMidnight)
    calendar().resetForTest()
    useBoardStore.getState().resetForTest()
    clock.mockClear()
    const api: Partial<ElectronAPI> = {
      onAutomationUpdated(callback) {
        automationSaved = callback
        return () => {}
      }
    }
    const stopClock = watchDesktopClock(clock)
    const unmount = mountAppBootstrap({ api })
    disconnect = () => { stopClock(); unmount() }
  })

  afterEach(() => {
    disconnect()
    vi.useRealTimers()
  })

  it('moves both views following today to the new local date at midnight', () => {
    vi.advanceTimersByTime(30_000)
    expect(calendar().anchor).toBe(Date.now())
    expect(calendar().ganttAnchorDate).toBe(Date.now())
    expect(clock).toHaveBeenLastCalledWith(Date.now())
    const anchor = calendar().anchor
    vi.advanceTimersByTime(30_000)
    expect(calendar().anchor).toBe(anchor)
  })

  it('catches up on focus after sleep without changing a browsed calendar date', () => {
    const history = new Date(2026, 11, 10).getTime()
    calendar().navigateCalendar(history, 'day', null)
    vi.setSystemTime(afterSleep)
    window.dispatchEvent(new Event('focus'))
    expect(clock).toHaveBeenLastCalledWith(afterSleep)
    expect(calendar().anchor).toBe(history)
    expect(calendar().ganttAnchorDate).toBe(afterSleep)
  })

  it('keeps a custom Gantt selection and refreshes the calendar on visibility restore', () => {
    const range = { rangeStart: beforeMidnight - 60000, rangeEnd: beforeMidnight + 60000 }
    calendar().setGanttPeriod(range, null)
    vi.setSystemTime(afterSleep)
    document.dispatchEvent(new Event('visibilitychange'))
    expect(calendar().anchor).toBe(afterSleep)
    expect(calendar().ganttAnchorDate).toBe(beforeMidnight)
    expect(calendar().ganttPeriod).toEqual(range)
  })

  it('preserves a custom calendar range and a Gantt view on another day', () => {
    const range = { rangeStart: beforeMidnight - 60000, rangeEnd: beforeMidnight + 60000 }
    calendar().navigateCalendar(beforeMidnight, range, null)
    const planned = new Date(2027, 0, 5).getTime()
    calendar().setGanttAnchorDate(planned)
    vi.setSystemTime(afterSleep)
    window.dispatchEvent(new Event('pageshow'))
    expect(clock).toHaveBeenLastCalledWith(afterSleep)
    expect(calendar().anchor).toBe(beforeMidnight)
    expect(calendar().period).toEqual(range)
    expect(calendar().ganttAnchorDate).toBe(planned)
  })

  it('unsubscribes the clock timer and resume listeners when unmounted', () => {
    disconnect()
    clock.mockClear()
    vi.advanceTimersByTime(60_000)
    window.dispatchEvent(new Event('focus'))
    window.dispatchEvent(new Event('pageshow'))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(clock).not.toHaveBeenCalled()
    expect(calendar().anchor).toBe(beforeMidnight)
  })

  it('refreshes Gantt, the calendar and workbench even without a launched session', () => {
    const revision = useAutomationStore.getState().snapshotRevision
    automationSaved()
    expect(useBoardStore.getState().boardRevision).toBe(1)
    expect(calendar().calendarRefreshTick).toBe(1)
    expect(useAutomationStore.getState().snapshotRevision).toBe(revision + 1)
  })
})
