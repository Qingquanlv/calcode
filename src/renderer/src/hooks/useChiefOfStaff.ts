import { useEffect } from 'react'
import type { ChiefOfStaffProactivity } from '../../../shared/types'
import { createBoundStore } from '../stores/create-store'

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
