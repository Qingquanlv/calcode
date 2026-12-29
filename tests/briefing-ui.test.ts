// @vitest-environment happy-dom
import type { Window } from 'happy-dom'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeterministicBriefing } from '../src/shared/types'

declare const window: Window
const { document } = window
const { BriefingCard } = await vi.importActual<{
  BriefingCard: (props: { compact: boolean }) => ReturnType<typeof createElement> | null
}>('../src/renderer/src/components/BriefingCard')
const { useChiefOfStaffNudges } = await vi.importActual<{
  useChiefOfStaffNudges: (minute: number, toast: (message: string) => void) => void
}>('../src/renderer/src/hooks/useChiefOfStaff')

describe('Live briefing and opt-in reminders', () => {
  let root: Root
  const toast = vi.fn()
  const sample = (kind: DeterministicBriefing['kind']) => ({
    kind, headline: 'Brief ' + kind, metrics: { flowEfficiencyPct: 70, waitingCount: 1, activeConcurrency: 0, pendingMemories: 0 },
    topActions: [{ title: 'Test action', reason: 'Test reason', targetKey: 'a' }]
  })
  const read = vi.fn(async ({ kind }) => sample(kind))
  const evaluate = vi.fn(async () => ({ action: 'DELIVER', briefing: sample('nudge') }))
  let triageChanged: () => void
  const unsubscribe = vi.fn()
  function Desktop({ minute }: { minute: number }) {
    useChiefOfStaffNudges(minute, toast)
    return createElement(BriefingCard, { compact: false })
  }
  const mount = (minute = 0) => act(async () => { root.render(createElement(Desktop, { minute })) })
  const select = async (index: number, value: string) => {
    const field = document.querySelectorAll('select')[index]
    await act(async () => {
      field.value = value
      field.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    vi.clearAllMocks()
    Object.assign(window, { api: {
      getChiefOfStaffBriefing: read, evaluateChiefOfStaffTick: evaluate,
      onTriageUpdated: (cb: () => void) => { triageChanged = cb; return unsubscribe }
    } })
    root = createRoot(document.body.appendChild(document.createElement('div')))
  })
  afterEach(() => {
    act(() => root.unmount())
    document.body.replaceChildren()
    Reflect.deleteProperty(window, 'api')
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('refreshes on changes, switches periods and discards late replies', async () => {
    await mount()
    expect(document.body.textContent).toContain('Brief morning')
    expect(document.body.textContent).toContain('70%')
    let finish!: (value: ReturnType<typeof sample>) => void
    read.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await select(0, 'evening')
    await select(0, 'weekly')
    await act(async () => { finish(sample('evening')) })
    expect(document.body.textContent).toContain('Brief weekly')
    expect(document.body.textContent).not.toContain('Brief evening')
    await act(async () => { triageChanged(); triageChanged(); await vi.advanceTimersByTimeAsync(500) })
    expect(read).toHaveBeenCalledTimes(4)
    expect(read).toHaveBeenLastCalledWith({ kind: 'weekly' })
    await act(async () => root.render(null))
    expect(unsubscribe).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(90_000)
    expect(read).toHaveBeenCalledTimes(4)
  })

  it('does not evaluate by default, delivers a local nudge only after opt-in and stops when disabled', async () => {
    await mount()
    await vi.advanceTimersByTimeAsync(10)
    expect(evaluate).not.toHaveBeenCalled()
    await select(1, 'balanced')
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(evaluate).toHaveBeenCalledWith({ proactivity: 'balanced' })
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('Test action'))
    await select(1, 'briefings_only')
    await mount(60_000)
    await vi.advanceTimersByTimeAsync(10)
    expect(evaluate).toHaveBeenCalledTimes(1)
  })
})
