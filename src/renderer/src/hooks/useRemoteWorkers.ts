import { useEffect, useState } from 'react'
import type { RemoteWorkerSummary } from '../../../shared/types'

export interface UseRemoteWorkersOptions {
  enabled?: boolean
  initialWorkers?: RemoteWorkerSummary[]
  /** When true, clears workers while `enabled` is false (e.g. mobile disconnected state). */
  resetWhenDisabled?: boolean
  /** Optional key that triggers a re-fetch when changed (e.g. active remote host ID). */
  refreshKey?: string | number | null
}

/**
 * Loads remote SSH workers from `window.api.listRemoteWorkers` and subscribes to live updates.
 * Skips IPC calls when `initialWorkers` is explicitly provided (e.g. SSR/unit tests).
 */
export function useRemoteWorkers(options: UseRemoteWorkersOptions = {}): RemoteWorkerSummary[] {
  const { enabled = true, initialWorkers, resetWhenDisabled = false, refreshKey = null } = options
  const [workers, setWorkers] = useState<RemoteWorkerSummary[]>(() => initialWorkers ?? [])

  useEffect(() => {
    if (initialWorkers) return
    if (!enabled) {
      if (resetWhenDisabled) setWorkers([])
      return
    }
    if (typeof window === 'undefined' || !window.api?.listRemoteWorkers) return
    let cancelled = false
    void window.api
      .listRemoteWorkers()
      .then((list) => {
        if (!cancelled) setWorkers(list)
      })
      .catch(() => undefined)
    const unsub = window.api.onRemoteWorkersUpdated?.((next) => {
      if (!cancelled) setWorkers(next)
    })
    return () => {
      cancelled = true
      unsub?.()
    }
  }, [enabled, initialWorkers, resetWhenDisabled, refreshKey])

  return workers
}
