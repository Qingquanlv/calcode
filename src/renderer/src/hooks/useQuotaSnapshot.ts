import { useCallback, useEffect, useRef, useState } from 'react'
import type { QuotaSnapshot, QuotaWindow } from '../../../shared/types'

export interface UseQuotaSnapshotOptions {
  /** Only poll while enabled (e.g. connected on mobile, always true on desktop). */
  enabled?: boolean
  /** Changing this key clears the cached snapshot and re-fetches (e.g. host switch or settings revision). */
  resetKey?: string | number | null
  /** Force a fresh read instead of cached snapshot when resetKey changes after initial load. */
  forceOnReset?: boolean
  /** Tick a 1-second local clock and auto-refresh once when any quota window crosses its resetAt boundary. */
  liveCountdown?: boolean
  /** Re-fetch on tab visibility restore / window focus. */
  refreshOnFocus?: boolean
}

export interface UseQuotaSnapshotResult {
  snapshot: QuotaSnapshot | undefined
  busy: boolean
  failed: boolean
  now: number
  refresh: (force?: boolean) => Promise<void>
}

function collectResetTimestamps(snapshot: QuotaSnapshot | undefined): number[] {
  if (!snapshot) return []
  const out: number[] = []
  for (const item of snapshot.items) {
    const windows: (QuotaWindow | null)[] = [
      item.window5h,
      item.windowWeek,
      ...(item.groups ?? []).flatMap((g) => [g.window5h, g.windowWeek])
    ]
    for (const w of windows) {
      if (w?.resetAt != null) out.push(w.resetAt)
    }
  }
  return out
}

/**
 * Unified quota polling hook shared by Desktop QuotaBar and Mobile Remote Client.
 * Centralizes request cancellation, visibility/focus resume, 60s polling, and exact reset-boundary refresh.
 */
export function useQuotaSnapshot(options: UseQuotaSnapshotOptions = {}): UseQuotaSnapshotResult {
  const {
    enabled = true,
    resetKey = null,
    forceOnReset = false,
    liveCountdown = false,
    refreshOnFocus = false
  } = options

  const [snapshot, setSnapshot] = useState<QuotaSnapshot>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const [now, setNow] = useState(Date.now)
  const sequence = useRef(0)

  const refresh = useCallback(
    async (force = false) => {
      if (!enabled) return
      const id = ++sequence.current
      setBusy(true)
      try {
        const next = await (force ? window.api.refreshQuota() : window.api.getQuotaSnapshot())
        if (id !== sequence.current) return
        setSnapshot(next)
        setFailed(false)
      } catch {
        if (id === sequence.current) setFailed(true)
      } finally {
        if (id === sequence.current) {
          setNow(Date.now())
          setBusy(false)
        }
      }
    },
    [enabled]
  )

  useEffect(() => {
    ++sequence.current
    setSnapshot(undefined)
    setFailed(false)
    if (!enabled) {
      setBusy(false)
      return
    }
    if (!document.hidden) void refresh(forceOnReset)
    if (!refreshOnFocus) return () => { ++sequence.current }
    const resume = () => {
      if (!document.hidden) void refresh(true)
    }
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('focus', resume)
    return () => {
      ++sequence.current
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('focus', resume)
    }
  }, [enabled, resetKey, forceOnReset, refreshOnFocus, refresh])

  useEffect(() => {
    if (!enabled) return
    if (!liveCountdown) {
      const timer = window.setInterval(() => {
        if (!document.hidden) void refresh(false)
      }, 60_000)
      return () => window.clearInterval(timer)
    }
    let previous = Date.now()
    let next = (snapshot?.checkedAt ?? previous) + 60_000
    const resets = collectResetTimestamps(snapshot)
    const tick = setInterval(() => {
      if (document.hidden) return
      const time = Date.now()
      setNow(time)
      const crossed = resets.some((ts) => ts > previous && ts <= time)
      const wake = time - previous > 5000
      previous = time
      if (crossed || wake || time >= next) {
        next = time + 60_000
        void refresh(crossed || wake)
      }
    }, 1000)
    return () => clearInterval(tick)
  }, [enabled, liveCountdown, snapshot, refresh])

  return { snapshot, busy, failed, now, refresh }
}
