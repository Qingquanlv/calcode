import type { ElectronAPI } from '../../../shared/types'

// Validate every read, including remounts and explicit refreshes. Capture the
// revision BEFORE the query so a concurrent commit always invalidates the next
// read. Keep only one immutable result per query, and release it after idle.
function calendarReader<T>(load: (api: ElectronAPI) => Promise<T>) {
  let entry: { api: ElectronAPI; revision: string; result: Promise<T> } | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined
  return async (api: ElectronAPI) => {
    if (!api.getCalendarRevision) return load(api)
    const revision = await api.getCalendarRevision()
    if (!entry || entry.api !== api || entry.revision !== revision) {
      const result = load(api)
      entry = { api, revision, result }
      result.catch(() => {
        if (entry?.result === result) entry = undefined
      })
    }
    clearTimeout(expiry)
    expiry = setTimeout(() => { entry = undefined }, 60_000)
    return entry.result
  }
}

export const readCalendarCache = calendarReader(api => api.getCalendarCache())
export const readCalendarAutomations = calendarReader(api => api.listCalendarAutomations())
export const readGanttPlans = calendarReader(api => api.listGanttPlans())
