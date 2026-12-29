import { useEffect, useState } from 'react'
import { getLocale } from '../../../shared/i18n'
import type { ChiefOfStaffProactivity, DeterministicBriefing } from '../../../shared/types'
import { createBoundStore } from '../stores/create-store'

export type BriefingPeriod = Exclude<DeterministicBriefing['kind'], 'nudge'>

/** Scope changes invalidate old IPC replies, especially across paired mobile hosts. */
export function useBriefing(scope: string | null) {
  const [period, setPeriod] = useState<BriefingPeriod>('morning')
  const [result, setResult] = useState<{ scope: string; value: DeterministicBriefing } | null>(null)
  const locale = getLocale()
  useEffect(() => {
    if (!scope || !window.api?.getChiefOfStaffBriefing) return
    let sequence = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      const request = ++sequence
      try {
        const value = await window.api.getChiefOfStaffBriefing({ kind: period })
        if (request === sequence) setResult(value ? { scope, value } : null)
      } catch {
        if (request === sequence) setResult(null)
      }
    }
    const changed = () => {
      clearTimeout(timer)
      timer = setTimeout(() => void refresh(), 200)
    }
    const subscriptions = [
      window.api.onTriageUpdated?.(changed),
      window.api.onCalendarAutomationUpdated?.(changed),
      window.api.onTaskChatUpdated?.(changed),
      window.api.onTaskChatState?.((_thread, state) => {
        if (!['queued', 'thinking', 'tool', 'streaming', 'compacting'].includes(state)) changed()
      })
    ]
    const interval = setInterval(() => {
      if (!document.hidden) void refresh()
    }, 60_000)
    void refresh()
    return () => {
      sequence++
      clearTimeout(timer)
      clearInterval(interval)
      for (const unsubscribe of subscriptions) unsubscribe?.()
    }
  }, [scope, period, locale])
  return { briefing: result?.scope === scope ? result.value : null, period, setPeriod }
}

const preference = 'calcode.chief-of-staff.reminders'
function initialPreference(): ChiefOfStaffProactivity {
  try {
    const value = localStorage.getItem(preference)
    if (value === 'balanced' || value === 'proactive') return value
  } catch {
    // Storage is optional in embedded windows.
  }
  return 'briefings_only'
}

export const useReminderPreference = createBoundStore<{
  proactivity: ChiefOfStaffProactivity
  setProactivity: (value: ChiefOfStaffProactivity) => void
}>(set => ({
  proactivity: initialPreference(),
  setProactivity: value => {
    set({ proactivity: value })
    try { localStorage.setItem(preference, value) } catch { /* Session-only preference. */ }
  }
}))

/** Reuse the desktop minute clock. No background calls from mobile or hidden windows. */
export function useChiefOfStaffNudges(minute: number, toast: (message: string) => void) {
  const proactivity = useReminderPreference(state => state.proactivity)
  useEffect(() => {
    if (proactivity !== 'balanced' && proactivity !== 'proactive') return
    if (document.hidden || !window.api?.evaluateChiefOfStaffTick) return
    let active = true
    const timer = setTimeout(() => {
      void window.api.evaluateChiefOfStaffTick({ proactivity }).then(result => {
        if (!active || result.action !== 'DELIVER') return
        const action = result.briefing?.topActions[0]
        if (action) toast(`${action.title} · ${action.reason}`)
      }).catch(() => { /* A reminder failure cannot interrupt the current task. */ })
    }, 0)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [minute, proactivity, toast])
}
