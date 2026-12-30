import { isMacPlatform } from '../../../shared/platform'
import { createBoundStore } from './create-store'
import type { CalendarPeriod } from '../utils/calendar-range'
import type { ZoomScale } from '../utils/gantt-math'
import type { TimeRange } from '../utils/time-range'

const CALENDAR_PERIOD_STORAGE_KEY = 'calcode.calendar-period'
const GANTT_SCALE_STORAGE_KEY = 'calcode.gantt-scale'

export type CalendarPullDecision = 'loading' | 'pending' | 'confirmed' | 'skipped'

export interface CalendarFocusTarget {
  eventId: string | null
  startAt: number
  nonce: number
  clearSelection?: boolean
}

export interface CalendarUiState {
  anchor: number
  period: CalendarPeriod
  ganttPeriod: ZoomScale | TimeRange
  ganttAnchorDate: number
  calendarRefreshTick: number
  calendarPullDecision: CalendarPullDecision
  focusTarget: CalendarFocusTarget | null
  navigateCalendar: (
    anchor: number,
    period: CalendarPeriod,
    storage?: Storage | null,
    options?: { persist?: boolean }
  ) => void
  setGanttPeriod: (period: ZoomScale | TimeRange, storage?: Storage | null) => void
  setGanttAnchorDate: (anchorDate: number | ((prev: number) => number)) => void
  bumpCalendarRefresh: () => void
  setCalendarPullDecision: (decision: CalendarPullDecision) => void
  setFocusTarget: (target: CalendarFocusTarget | null) => void
  hydrateFromStorage: (storage?: Storage | null) => void
  resetForTest: () => void
}

function resolveStorage(override?: Storage | null): Storage | null {
  if (override !== undefined) return override
  return typeof localStorage !== 'undefined' ? localStorage : null
}

function readSavedCalendarPeriod(storage?: Storage | null): CalendarPeriod {
  const store = resolveStorage(storage)
  if (!store) return 'week'
  try {
    const raw = store.getItem(CALENDAR_PERIOD_STORAGE_KEY)
    if (raw === 'day' || raw === 'week' || raw === 'month') return raw
  } catch {
    // Ignore storage error
  }
  return 'week'
}

function readSavedGanttPeriod(storage?: Storage | null): ZoomScale | TimeRange {
  const store = resolveStorage(storage)
  if (!store) return 'day'
  try {
    const raw = store.getItem(GANTT_SCALE_STORAGE_KEY)
    if (raw === 'day' || raw === 'week' || raw === 'month') return raw
  } catch {
    // Ignore storage error
  }
  return 'day'
}

function createInitialCalendarState(storage?: Storage | null) {
  const now = Date.now()
  return {
    anchor: now,
    period: readSavedCalendarPeriod(storage),
    ganttPeriod: readSavedGanttPeriod(storage),
    ganttAnchorDate: now,
    calendarRefreshTick: 0,
    calendarPullDecision: (isMacPlatform() ? 'loading' : 'skipped') as CalendarPullDecision,
    focusTarget: null as CalendarFocusTarget | null
  }
}

export const useCalendarStore = createBoundStore<CalendarUiState>((set) => ({
  ...createInitialCalendarState(),

  navigateCalendar: (anchor, period, storage, options) => {
    set({ anchor, period })
    if (options?.persist !== false && typeof period === 'string') {
      const store = resolveStorage(storage)
      try {
        store?.setItem(CALENDAR_PERIOD_STORAGE_KEY, period)
      } catch {
        // Ignore storage error
      }
    }
  },

  setGanttPeriod: (ganttPeriod, storage) => {
    set({ ganttPeriod })
    if (typeof ganttPeriod === 'string') {
      const store = resolveStorage(storage)
      try {
        store?.setItem(GANTT_SCALE_STORAGE_KEY, ganttPeriod)
      } catch {
        // Ignore storage error
      }
    }
  },

  setGanttAnchorDate: (next) =>
    set((state) => ({
      ganttAnchorDate: typeof next === 'function' ? next(state.ganttAnchorDate) : next
    })),

  bumpCalendarRefresh: () =>
    set((state) => ({
      calendarRefreshTick: state.calendarRefreshTick + 1
    })),

  setCalendarPullDecision: (calendarPullDecision) => set({ calendarPullDecision }),

  setFocusTarget: (focusTarget) => set({ focusTarget }),

  hydrateFromStorage: (storage) =>
    set({
      period: readSavedCalendarPeriod(storage),
      ganttPeriod: readSavedGanttPeriod(storage)
    }),

  resetForTest: () => set(createInitialCalendarState(null))
}))
