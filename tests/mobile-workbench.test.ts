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

const { MobileCalendarView } = await vi.importActual<{
  MobileCalendarView: ComponentType<Record<string, unknown>>
}>('../src/renderer/src/components/mobile/MobileCalendarView')
const { MobileOnboardingView } = await vi.importActual<{
  MobileOnboardingView: ComponentType<Record<string, unknown>>
}>('../src/renderer/src/components/mobile/MobileOnboardingView')

describe('Android workspace', () => {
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
    const overview = buildHomeOverview(rows, [{ ...triage, lastMessageTs: revision }], [
      { eventId: 'block1', agentTool: 'codex', status: 'failed' }
    ])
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
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    host = window.document.createElement('div')
    window.document.body.appendChild(host)
    root = createRoot(host as unknown as Element)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.resetAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps one all-day entry and the correct timed slots across calendar modes', async () => {
    const day = new Date(2026, 11, 28).getTime() // Monday
    const events = [0, 2, 5].map((offset) => ({
      eventId: String(offset),
      title: `Slot ${offset}`,
      allDay: false,
      startAt: new Date(2026, 11, 28 + offset, 9).getTime(),
      endAt: new Date(2026, 11, 28 + offset, 10).getTime()
    }))
    events.push({
      eventId: 'multi',
      title: 'Trip',
      allDay: true,
      startAt: day,
      endAt: new Date(2027, 0, 1).getTime()
    })
    const onSelectEvent = vi.fn()
    await act(async () =>
      root.render(
        createElement(MobileCalendarView, {
          day,
          nowMs: day,
          events,
          rows: [],
          onSelectEvent,
          isReadOnly: true
        })
      )
    )
    for (const [mode, count] of [
      ['3day', 2],
      ['week', 3],
      ['day', 1]
    ] as const) {
      await click('button[aria-controls]')
      await click(`[data-mobile-calendar-mode="${mode}"]`)
      expect(host.querySelectorAll('.mobile-all-day')).toHaveLength(1)
      expect(host.querySelectorAll('button[aria-label^="Slot"]')).toHaveLength(count)
    }
    await click('button[aria-label^="Slot"]')
    expect(onSelectEvent).toHaveBeenCalledWith(events[0], null)
  })

  it('does not accept immediate pairing after closing the form', async () => {
    const addOrSelectHost = vi.fn()
    let respond!: (res: Response) => void
    vi.stubGlobal('fetch', () => new Promise<Response>(resolve => { respond = resolve }))
    await act(async () => root.render(createElement(MobileOnboardingView, {
      controller: { addOrSelectHost }, initialUrl: 'https://calcode.example.com', initialCode: 'A7K9P2'
    })))
    await click('.sheet-actions .solid')
    await act(async () => root.render(null))
    await act(async () => {
      respond(Response.json({ ok: true, status: 'approved', token: 'fixture', deviceId: 'fixture', identity: {} }))
    })
    expect(addOrSelectHost).not.toHaveBeenCalled()
  })

  it('moves the actual Gantt block without expanding it to the session or minimum display width', async () => {
    const { MobileGanttView } = await vi.importActual<{ MobileGanttView: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/mobile/MobileGanttView'
    )
    const startAt = new Date(2026, 11, 28, 9).getTime()
    const block = { eventId: 'short', startAt, endAt: startAt + 900000 }
    const row = { ...rows[0], status: 'unlinked', plannedBlocks: [block], startedAt: startAt - 86400000 }
    const move = vi.fn()
    await act(async () => root.render(createElement(MobileGanttView, {
      rows: [row, { ...rows[1], plannedBlocks: [] }], nowMs: startAt, onRescheduleRow: move
    })))
    expect(host.querySelectorAll('.mobile-gantt-track')).toHaveLength(1)
    expect(host.textContent).toContain('未分组')
    expect(host.textContent).toContain('未开始')
    const bar = host.querySelector('.mobile-gantt-track .select-none')!
    const touch = (type: string, clientX: number) => act(async () => {
      const event = new window.Event(type, { bubbles: true })
      Object.assign(event, { touches: [{ clientX, clientY: 10 }] })
      bar.dispatchEvent(event)
    })
    await touch('touchstart', 30)
    await act(async () => { await vi.advanceTimersByTimeAsync(350) })
    await touch('touchmove', 84)
    await touch('touchend', 84)
    expect(move).toHaveBeenCalledWith(row, startAt + 86400000, block.endAt + 86400000)
  })

  it('stops polling after the approval deadline even if the computer goes offline', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ok: true, status: 'pending', requestId: 'fixture', pollSecret: 'fixture', expiresAt: Date.now() + 2500
      }))
      .mockRejectedValue(new Error('offline'))
    vi.stubGlobal('fetch', fetch)
    await act(async () => root.render(createElement(MobileOnboardingView, {
      controller: {}, initialUrl: 'https://calcode.example.com', initialCode: 'A7K9P2'
    })))
    await click('.sheet-actions .solid')
    await expire()
    expect(host.querySelector('[role="alert"]')).toBeTruthy()
    await expire()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('ignores a late desktop approval after cancelling a pending pairing', async () => {
    const addOrSelectHost = vi.fn()
    let approve!: (response: Response) => void
    const poll = new Promise<Response>((resolve) => {
      approve = resolve
    })
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ ok: true, status: 'pending', requestId: 'fixture', pollSecret: 'fixture' })
      )
      .mockReturnValueOnce(poll)
    vi.stubGlobal('fetch', fetch)
    await act(async () =>
      root.render(
        createElement(MobileOnboardingView, {
          controller: { addOrSelectHost },
          initialUrl: 'https://calcode.example.com',
          initialCode: 'A7K9P2'
        })
      )
    )
    await click('.sheet-actions .solid')
    await expire()
    expect(fetch).toHaveBeenCalledTimes(2)
    await click('.pair-form .mobile-panel button')
    await act(async () => {
      approve(
        Response.json({ ok: true, status: 'approved', token: 'fixture', deviceId: 'fixture', identity: {} })
      )
      await vi.advanceTimersByTimeAsync(4000)
    })
    expect(addOrSelectHost).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  const mountWorkbench = () => act(async () => root.render(createElement(Workbench, {})))

  it('opens the entire queue from the count and keeps the day preview below the four default rows', async () => {
    await mountWorkbench()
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
    await mountWorkbench()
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
    await mountWorkbench()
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
    await mountWorkbench()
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
