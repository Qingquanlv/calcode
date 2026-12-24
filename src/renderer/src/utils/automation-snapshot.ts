import type { ElectronAPI, GithubAutomationSnapshot } from '../../../shared/types'

/**
 * Both IPC events invalidate the same snapshot. A change during a read requires
 * one fresh pass, regardless of the number of notifications in that burst.
 */
export function watchAutomationSnapshot(
  api: Pick<ElectronAPI, 'getAutomationSnapshot' | 'onAutomationUpdated' | 'onCalendarAutomationUpdated'>,
  receive: (snapshot: GithubAutomationSnapshot) => void,
  reportError: (error: unknown) => void
) {
  let stopped = false
  let dirty = false
  let reading: Promise<void> | null = null

  async function read() {
    while (dirty && !stopped) {
      dirty = false
      try {
        const snapshot = await api.getAutomationSnapshot()
        if (!stopped && !dirty) receive(snapshot)
      } catch (error) {
        if (!stopped && !dirty) reportError(error)
      }
    }
    reading = null
  }

  function refresh() {
    if (stopped) return Promise.resolve()
    dirty = true
    return reading ??= Promise.resolve().then(read)
  }

  const unsubscribeAutomation = api.onAutomationUpdated?.(refresh)
  const unsubscribeCalendar = api.onCalendarAutomationUpdated?.(refresh)
  void refresh()
  return {
    refresh,
    stop() {
      stopped = true
      unsubscribeAutomation?.()
      unsubscribeCalendar?.()
    }
  }
}
