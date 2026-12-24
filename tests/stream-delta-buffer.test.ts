import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStreamDeltaBuffer } from '../src/renderer/src/utils/stream-delta-buffer'

function createManualScheduler(initialTime = 0) {
  let nextId = 1
  let now = initialTime
  const callbacks = new Map<number, () => void>()
  const scheduleFrame = vi.fn((cb: () => void) => {
    const id = nextId++
    callbacks.set(id, cb)
    return id
  })
  const cancelFrame = vi.fn((id: number) => {
    callbacks.delete(id)
  })
  const nowFn = () => now
  const advanceTime = (ms: number) => {
    now += ms
  }
  const runNextFrame = () => {
    const first = callbacks.entries().next()
    if (first.done) return false
    const [id, cb] = first.value
    callbacks.delete(id)
    cb()
    return true
  }
  const runStaleCallback = (cb: () => void) => cb()
  return {
    callbacks,
    scheduleFrame,
    cancelFrame,
    nowFn,
    advanceTime,
    runNextFrame,
    runStaleCallback
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('createStreamDeltaBuffer', () => {
  it('coalesces multiple push() calls within one frame into a single onFlush', () => {
    const scheduler = createManualScheduler(100)
    const onFlush = vi.fn()
    const buffer = createStreamDeltaBuffer({
      onFlush,
      intervalMs: 33,
      scheduleFrame: scheduler.scheduleFrame,
      cancelFrame: scheduler.cancelFrame,
      nowFn: scheduler.nowFn
    })

    buffer.push('Hello')
    buffer.push(', ')
    buffer.push('world!')

    expect(scheduler.scheduleFrame).toHaveBeenCalledTimes(1)
    expect(onFlush).not.toHaveBeenCalled()

    expect(scheduler.runNextFrame()).toBe(true)
    expect(onFlush).toHaveBeenCalledTimes(1)
    expect(onFlush).toHaveBeenCalledWith('Hello, world!')
    expect(scheduler.callbacks.size).toBe(0)
  })

  it('throttles consecutive flushes until intervalMs has elapsed', () => {
    const scheduler = createManualScheduler(1000)
    const onFlush = vi.fn()
    const buffer = createStreamDeltaBuffer({
      onFlush,
      intervalMs: 33,
      scheduleFrame: scheduler.scheduleFrame,
      cancelFrame: scheduler.cancelFrame,
      nowFn: scheduler.nowFn
    })

    buffer.push('first')
    expect(scheduler.runNextFrame()).toBe(true)
    expect(onFlush).toHaveBeenCalledTimes(1)
    expect(onFlush).toHaveBeenLastCalledWith('first')

    scheduler.advanceTime(16)
    buffer.push('second ')
    buffer.push('chunk')
    expect(scheduler.runNextFrame()).toBe(true)
    // Still inside the 33ms window, so it must reschedule instead of flushing early.
    expect(onFlush).toHaveBeenCalledTimes(1)
    expect(scheduler.callbacks.size).toBe(1)

    scheduler.advanceTime(17)
    expect(scheduler.runNextFrame()).toBe(true)
    expect(onFlush).toHaveBeenCalledTimes(2)
    expect(onFlush).toHaveBeenLastCalledWith('second chunk')
  })

  it('cancels pending frame, discards queued text, and ignores stale callbacks on reset()', () => {
    const capturedCallbacks: Array<() => void> = []
    let nextId = 1
    const cancelFrame = vi.fn()
    const onFlush = vi.fn()
    const onReset = vi.fn()
    const buffer = createStreamDeltaBuffer({
      onFlush,
      onReset,
      scheduleFrame: (cb) => {
        capturedCallbacks.push(cb)
        return nextId++
      },
      cancelFrame,
      nowFn: () => 50
    })

    buffer.push('stale ')
    buffer.push('output')
    buffer.reset()

    expect(cancelFrame).toHaveBeenCalledWith(1)
    expect(onReset).toHaveBeenCalledTimes(1)
    expect(onFlush).not.toHaveBeenCalled()

    // Even if a host still fires the previously scheduled frame callback, nothing is emitted.
    capturedCallbacks[0]()
    expect(onFlush).not.toHaveBeenCalled()
  })

  it('flushes queued text synchronously and cancels pending frame on flushNow()', () => {
    const scheduler = createManualScheduler(0)
    const onFlush = vi.fn()
    const buffer = createStreamDeltaBuffer({
      onFlush,
      scheduleFrame: scheduler.scheduleFrame,
      cancelFrame: scheduler.cancelFrame,
      nowFn: scheduler.nowFn
    })

    buffer.push('part1-')
    buffer.push('part2')
    buffer.flushNow()

    expect(scheduler.cancelFrame).toHaveBeenCalledWith(1)
    expect(onFlush).toHaveBeenCalledTimes(1)
    expect(onFlush).toHaveBeenCalledWith('part1-part2')
    expect(scheduler.callbacks.size).toBe(0)

    // Calling flushNow() again with no pending text is a no-op.
    buffer.flushNow()
    expect(onFlush).toHaveBeenCalledTimes(1)
  })

  it('cancels pending frame without invoking onFlush or onReset on dispose()', () => {
    const capturedCallbacks: Array<() => void> = []
    let nextId = 1
    const cancelFrame = vi.fn()
    const onFlush = vi.fn()
    const onReset = vi.fn()
    const buffer = createStreamDeltaBuffer({
      onFlush,
      onReset,
      scheduleFrame: (cb) => {
        capturedCallbacks.push(cb)
        return nextId++
      },
      cancelFrame,
      nowFn: () => 0
    })

    buffer.push('queued')
    buffer.dispose()

    expect(cancelFrame).toHaveBeenCalledWith(1)
    expect(onFlush).not.toHaveBeenCalled()
    expect(onReset).not.toHaveBeenCalled()

    // Subsequent pushes or stale callbacks after dispose are ignored.
    buffer.push('after-dispose')
    capturedCallbacks[0]()
    expect(onFlush).not.toHaveBeenCalled()
    expect(onReset).not.toHaveBeenCalled()
  })

  it('ignores empty push() without scheduling a frame or calling onFlush', () => {
    const scheduler = createManualScheduler(0)
    const onFlush = vi.fn()
    const buffer = createStreamDeltaBuffer({
      onFlush,
      scheduleFrame: scheduler.scheduleFrame,
      cancelFrame: scheduler.cancelFrame,
      nowFn: scheduler.nowFn
    })

    buffer.push('')

    expect(scheduler.scheduleFrame).not.toHaveBeenCalled()
    expect(onFlush).not.toHaveBeenCalled()
  })

  it('falls back to setTimeout when requestAnimationFrame is unavailable', () => {
    vi.useFakeTimers()
    vi.stubGlobal('requestAnimationFrame', undefined)
    vi.stubGlobal('cancelAnimationFrame', undefined)
    const onFlush = vi.fn()
    const buffer = createStreamDeltaBuffer({ onFlush, intervalMs: 33 })

    buffer.push('node-')
    buffer.push('delta')
    expect(onFlush).not.toHaveBeenCalled()

    vi.advanceTimersByTime(33)
    expect(onFlush).toHaveBeenCalledTimes(1)
    expect(onFlush).toHaveBeenCalledWith('node-delta')
    buffer.dispose()
  })
})
