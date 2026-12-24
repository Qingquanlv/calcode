export interface StreamDeltaBufferOptions {
  onFlush: (delta: string) => void
  onReset?: () => void
  intervalMs?: number
  scheduleFrame?: (cb: () => void) => number
  cancelFrame?: (id: number) => void
  nowFn?: () => number
}

export interface StreamDeltaBuffer {
  push: (delta: string) => void
  flushNow: () => void
  reset: () => void
  dispose: () => void
}

interface AnimationFrameHost {
  requestAnimationFrame?: (cb: () => void) => number
  cancelAnimationFrame?: (id: number) => void
}

const DEFAULT_INTERVAL_MS = 33

export function createStreamDeltaBuffer(options: StreamDeltaBufferOptions): StreamDeltaBuffer {
  const { onFlush, onReset } = options
  const intervalMs = Math.max(0, options.intervalMs ?? DEFAULT_INTERVAL_MS)
  const nowFn =
    options.nowFn ??
    (() =>
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now())

  let scheduleFrame: (cb: () => void) => number
  let cancelFrame: (id: number) => void
  const frameHost = globalThis as AnimationFrameHost

  if (options.scheduleFrame && options.cancelFrame) {
    scheduleFrame = options.scheduleFrame
    cancelFrame = options.cancelFrame
  } else if (
    typeof frameHost.requestAnimationFrame === 'function' &&
    typeof frameHost.cancelAnimationFrame === 'function'
  ) {
    const raf = frameHost.requestAnimationFrame.bind(frameHost)
    const caf = frameHost.cancelAnimationFrame.bind(frameHost)
    scheduleFrame = options.scheduleFrame ?? ((cb) => raf(cb))
    cancelFrame = options.cancelFrame ?? ((id) => caf(id))
  } else {
    let nextTimerId = 1
    const timers = new Map<number, ReturnType<typeof setTimeout>>()
    scheduleFrame =
      options.scheduleFrame ??
      ((cb) => {
        const id = nextTimerId++
        const timer = globalThis.setTimeout(() => {
          timers.delete(id)
          cb()
        }, intervalMs)
        timers.set(id, timer)
        return id
      })
    cancelFrame =
      options.cancelFrame ??
      ((id) => {
        const timer = timers.get(id)
        if (timer !== undefined) {
          timers.delete(id)
          globalThis.clearTimeout(timer)
        }
      })
  }

  let pending = ''
  let scheduledId: number | null = null
  let generation = 0
  let lastFlushAt: number | null = null
  let disposed = false

  const clearScheduled = () => {
    if (scheduledId !== null) {
      const id = scheduledId
      scheduledId = null
      cancelFrame(id)
    }
  }

  const emitPending = (now: number) => {
    const delta = pending
    pending = ''
    lastFlushAt = now
    onFlush(delta)
  }

  const onFrame = () => {
    if (disposed || pending.length === 0) return
    const now = nowFn()
    if (lastFlushAt !== null && now - lastFlushAt < intervalMs) {
      scheduleNext()
      return
    }
    emitPending(now)
  }

  const scheduleNext = () => {
    if (disposed || scheduledId !== null || pending.length === 0) return
    const frameGeneration = generation
    scheduledId = scheduleFrame(() => {
      if (disposed || frameGeneration !== generation) return
      scheduledId = null
      onFrame()
    })
  }

  return {
    push(delta: string) {
      if (disposed || delta.length === 0) return
      pending += delta
      scheduleNext()
    },

    flushNow() {
      if (disposed) return
      generation += 1
      clearScheduled()
      if (pending.length === 0) return
      emitPending(nowFn())
    },

    reset() {
      if (disposed) return
      generation += 1
      clearScheduled()
      pending = ''
      lastFlushAt = null
      onReset?.()
    },

    dispose() {
      if (disposed) return
      disposed = true
      generation += 1
      clearScheduled()
      pending = ''
    }
  }
}
