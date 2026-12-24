import { useEffect, useRef, useState } from 'react'

/**
 * Provides a live-ticking timestamp only while `active` is true, falling back
 * to `baseNowMs` with zero timers or extra state updates when inactive.
 */
export function useLiveNowMs(active: boolean, baseNowMs: number, intervalMs = 1000): number {
  const [liveNowMs, setLiveNowMs] = useState(baseNowMs)
  const baseNowMsRef = useRef(baseNowMs)
  baseNowMsRef.current = baseNowMs

  useEffect(() => {
    if (!active) return
    setLiveNowMs(Math.max(baseNowMsRef.current, Date.now()))
    const timer = setInterval(() => {
      setLiveNowMs(Math.max(baseNowMsRef.current, Date.now()))
    }, intervalMs)
    return () => clearInterval(timer)
  }, [active, intervalMs])

  return active ? Math.max(baseNowMs, liveNowMs) : baseNowMs
}
