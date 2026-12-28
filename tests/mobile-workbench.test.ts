// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLDivElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

declare const window: Window
const { MobileHomeView, buildHomeOverview } = await vi.importActual<{
  MobileHomeView: ComponentType<Record<string, unknown>>
  buildHomeOverview: (rows: unknown[], items: unknown[], automations: unknown[]) => { cards: unknown[] }
}>('../src/renderer/src/components/mobile/MobileHomeView')
const { useHomeAction } = await vi.importActual<{
  useHomeAction: (
    cards: unknown[],
    host: string,
    canWrite: boolean,
    notify: () => void
  ) => {
    pending: unknown
    busy: boolean
    undo: () => void
    defer: unknown
  }
}>('../src/renderer/src/components/mobile/useHomeAction')

describe('Android inline decisions', () => {
  let host: HTMLDivElement
  let root: Root
  const send = vi.fn(async () => true)
  const accept = vi.fn(async () => true)
  const retry = vi.fn(async () => true)
  const followup = vi.fn(async () => true)
  const notify = vi.fn()
  const rows = ['questioning', 'error', 'answered'].map((status, id) => ({
    rowId: String(id),
    sessionId: 'fixture' + id,
    status,
    turns: [],
    taskTitle: 'Review ' + id,
    plannedBlocks: [{ eventId: 'block' + id, startAt: 100, endAt: 500 }]
  }))
  const triage = {
    rowId: '0',
    itemId: 'item',
    taskTitle: 'Review 0',
    tool: 'codex',
    category: 'questioning',
    canDirectReply: true,
    reasons: [],
    analysis: { quickOptions: [{ label: 'Later', reply: 'After lunch' }] }
  }
  function Workbench({ revision = 1, hostId = 'desktop' }) {
    const overview = buildHomeOverview(rows, [{ ...triage, lastMessageTs: revision }], [])
    const queue = useHomeAction(overview.cards, hostId, true, notify)
    return createElement(
      'div',
      null,
      createElement(MobileHomeView, {
        overview,
        rows,
        nowMs: 100,
        events: [],
        onRangeChange: vi.fn(),
        pendingAction: queue.busy,
        deferAction: queue.defer,
        onQuickReplyTriage: send,
        onAcceptTask: accept,
        onRetryTask: retry,
        onSendSessionReply: followup
      }),
      queue.pending ? createElement('button', { id: 'undo', onClick: queue.undo }, 'Undo') : null
    )
  }
  const click = (selector: string) =>
    act(async () => {
      const el = host.querySelector<HTMLButtonElement>(selector)
      expect(el, selector).toBeTruthy()
      el!.click()
    })
  const expire = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(4000)
    })
  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    host = window.document.createElement('div')
    window.document.body.appendChild(host)
    root = createRoot(host as unknown as Element)
    await act(async () => root.render(createElement(Workbench, {})))
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  })

  it('opens the entire queue from the count and keeps the day preview below the four default rows', async () => {
    const items = [...rows, ...rows.map((row) => ({ ...row, rowId: 'other-' + row.rowId }))]
    await act(async () =>
      root.render(
        createElement(MobileHomeView, {
          toolbar: createElement('header', null, 'CalCode'),
          overview: buildHomeOverview(items, [], []),
          rows: items,
          nowMs: 100,
          events: [{ eventId: 'block0', startAt: 100, endAt: 500 }],
          onRangeChange: vi.fn()
        })
      )
    )
    expect(host.querySelector('.mobile-home')?.firstElementChild?.tagName).toBe('HEADER')
    expect(host.querySelectorAll('.mobile-decision')).toHaveLength(4)
    expect(host.querySelector('.event')).toBeTruthy()
    await click('.heading .queue-count[aria-expanded="false"]')
    expect(host.querySelectorAll('.mobile-decision')).toHaveLength(6)
    await click('.heading .queue-count[aria-expanded="true"]')
    expect(host.querySelectorAll('.mobile-decision')).toHaveLength(4)
    expect(host.querySelector('.event')).toBeTruthy()
  })

  it('previews a suggested answer and keeps the draft through undo and failed sends', async () => {
    expect(host.querySelectorAll('.inlinebody')).toHaveLength(1)
    await click('.inlineactions button')
    expect(host.querySelector('textarea')?.value).toBe('After lunch')
    expect(send).not.toHaveBeenCalled()
    await click('.send')
    await click('#undo')
    await expire()
    expect(send).not.toHaveBeenCalled()
    send.mockResolvedValueOnce(false)
    await click('.send')
    await expire()
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ itemId: 'item' }), 'After lunch', 'Later')
    expect(host.querySelector('textarea')?.value).toBe('After lunch')
    await click('.send')
    await expire()
    expect(host.querySelector('.inlinebody')).toBeNull()
  })

  it('cancels a delayed action when the prompt or the paired host changes', async () => {
    await click('.inlineactions button')
    await click('.send')
    await act(async () => root.render(createElement(Workbench, { revision: 2 })))
    await expire()
    expect(send).not.toHaveBeenCalled()
    await click('.mobile-decision:nth-child(2) .action')
    await click('.inlineactions button')
    await act(async () => root.render(createElement(Workbench, { revision: 2, hostId: 'second' })))
    await expire()
    expect(retry).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it('expands one decision at a time and dispatches the selected block only', async () => {
    await click('.mobile-decision:nth-child(2) .action')
    expect(host.querySelectorAll('.inlinebody')).toHaveLength(1)
    await click('.inlineactions button')
    expect(retry).not.toHaveBeenCalled()
    await expire()
    expect(retry).toHaveBeenCalledWith('block1')
    await click('.mobile-decision:nth-child(3) .action')
    await click('.inlineactions button')
    await expire()
    expect(accept).toHaveBeenCalledWith(rows[2], 'block2')
    expect(send).not.toHaveBeenCalled()
  })
})
