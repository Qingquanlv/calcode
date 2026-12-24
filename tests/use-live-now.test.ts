import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface HookHarness {
  render: (active: boolean, baseNowMs: number, intervalMs?: number) => number
  unmount: () => void
  getStateUpdateCount: () => number
}

async function createHookHarness(): Promise<HookHarness> {
  const slots: unknown[] = []
  const effectSlots: Array<{ deps?: unknown[]; cleanup?: () => void }> = []
  let pendingEffects: Array<{ index: number; fn: () => void | (() => void); deps?: unknown[] }> = []
  let cursor = 0
  let effectCursor = 0
  let lastArgs: [boolean, number, number?] = [false, 0]
  let stateUpdateCount = 0
  let mounted = true

  const sameDeps = (a?: unknown[], b?: unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])))

  vi.resetModules()
  vi.doMock('react', async (importOriginal) => {
    const actual = await importOriginal<typeof import('react')>()
    return {
      ...actual,
      useState: (init: unknown) => {
        const i = cursor++
        if (!(i in slots)) {
          slots[i] = typeof init === 'function' ? (init as () => unknown)() : init
        }
        const setter = (next: unknown) => {
          const prev = slots[i]
          const resolved = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next
          if (Object.is(prev, resolved)) return
          slots[i] = resolved
          stateUpdateCount += 1
          if (mounted) {
            render(...lastArgs)
          }
        }
        return [slots[i], setter]
      },
      useRef: (init: unknown) => {
        const i = cursor++
        if (!(i in slots)) slots[i] = { current: init }
        return slots[i]
      },
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const index = effectCursor++
        const prev = effectSlots[index]
        if (!prev || !sameDeps(prev.deps, deps)) {
          pendingEffects.push({ index, fn, deps })
        }
      }
    }
  })

  const { useLiveNowMs } = await import('../src/renderer/src/utils/use-live-now')

  const flushEffects = () => {
    const queue = pendingEffects
    pendingEffects = []
    for (const item of queue) {
      effectSlots[item.index]?.cleanup?.()
      const cleanup = item.fn()
      effectSlots[item.index] = {
        deps: item.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined
      }
    }
  }

  const render = (active: boolean, baseNowMs: number, intervalMs?: number): number => {
    lastArgs = [active, baseNowMs, intervalMs]
    cursor = 0
    effectCursor = 0
    const value = useLiveNowMs(active, baseNowMs, intervalMs)
    flushEffects()
    return value
  }

  const unmount = () => {
    mounted = false
    for (const slot of effectSlots) {
      slot?.cleanup?.()
    }
    effectSlots.length = 0
  }

  return {
    render,
    unmount,
    getStateUpdateCount: () => stateUpdateCount
  }
}

describe('useLiveNowMs', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.doUnmock('react')
  })

  it('returns baseNowMs directly without scheduling intervals or state updates when inactive', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const harness = await createHookHarness()

    expect(harness.render(false, 1_000_000)).toBe(1_000_000)
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    expect(harness.getStateUpdateCount()).toBe(0)

    expect(harness.render(false, 1_030_000)).toBe(1_030_000)
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
    expect(harness.getStateUpdateCount()).toBe(0)

    vi.advanceTimersByTime(5_000)
    expect(harness.getStateUpdateCount()).toBe(0)

    harness.unmount()
  })

  it('schedules a local interval at intervalMs (default 1000ms) and advances on each tick when active', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const harness = await createHookHarness()

    let latest = harness.render(true, 1_000_000)
    expect(latest).toBe(1_000_000)
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 1000)
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(1000)
    latest = harness.render(true, 1_000_000)
    expect(latest).toBe(1_001_000)

    vi.advanceTimersByTime(2000)
    latest = harness.render(true, 1_000_000)
    expect(latest).toBe(1_003_000)

    harness.unmount()
  })

  it('respects custom intervalMs and handles forward jumps in baseNowMs without recreating the interval', async () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    const harness = await createHookHarness()

    expect(harness.render(true, 1_000_000, 500)).toBe(1_000_000)
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(setIntervalSpy).toHaveBeenLastCalledWith(expect.any(Function), 500)

    vi.advanceTimersByTime(500)
    expect(harness.render(true, 1_000_000, 500)).toBe(1_000_500)

    // baseNowMs jumps forward while active
    expect(harness.render(true, 1_050_000, 500)).toBe(1_050_000)
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)

    // Subsequent tick stays >= jumped baseNowMs
    vi.advanceTimersByTime(500)
    expect(harness.render(true, 1_050_000, 500)).toBe(1_050_000)

    harness.unmount()
  })

  it('clears the interval cleanly when transitioning active from true to false and returns baseNowMs', async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    const harness = await createHookHarness()

    harness.render(true, 1_000_000)
    expect(vi.getTimerCount()).toBe(1)

    vi.advanceTimersByTime(2000)
    expect(harness.render(true, 1_000_000)).toBe(1_002_000)

    // Deactivate: interval is cleared and returned value falls back to baseNowMs
    expect(harness.render(false, 1_000_500)).toBe(1_000_500)
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)

    const updatesAtDeactivate = harness.getStateUpdateCount()
    vi.advanceTimersByTime(5000)
    expect(harness.getStateUpdateCount()).toBe(updatesAtDeactivate)

    harness.unmount()
  })

  it('clears the interval on unmount while active so zero timers leak', async () => {
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    const harness = await createHookHarness()

    harness.render(true, 1_000_000)
    expect(vi.getTimerCount()).toBe(1)

    harness.unmount()
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})
