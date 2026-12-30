// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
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
  const toTriage = (list: typeof rows, revision = 1) =>
    list.map((row, idx) =>
      idx === 0
        ? { ...triage, rowId: row.rowId, itemId: 'item', taskTitle: row.taskTitle, lastMessageTs: revision }
        : {
            rowId: row.rowId,
            itemId: `item-${row.rowId}`,
            taskTitle: row.taskTitle,
            tool: 'codex',
            category: row.status === 'questioning' ? 'questioning' : row.status === 'error' ? 'error' : 'answered',
            canDirectReply: false,
            reasons: [],
            lastMessageTs: revision
          }
    )
  function Workbench({ revision = 1, hostId = 'desktop' }) {
    const overview = buildHomeOverview(rows, toTriage(rows, revision), [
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

  it('keeps compact mobile controls tappable and allows the action row to wrap', () => {
    const style = window.document.createElement('style')
    style.textContent = readFileSync('src/renderer/src/components/mobile/mobile-workspace.css', 'utf8')
    host.innerHTML = `
      <div class="mw" data-work-view="calendar">
        <div class="tools"><div class="views"><button></button></div></div>
        <div class="slotcard"><button class="mainline"><span class="lines"><b>Task</b></span></button></div>
        <button class="tableline"><span class="gtitle">Task</span></button>
        <div class="gtoolbar"><div class="mobile-segments"><button></button></div></div>
        <nav class="thread-pager"><button></button></nav>
      </div>
      <div class="sheet-footer"><div class="sheet-actions"><button></button></div></div>
      <details class="detail-edit" open>
        <div class="mobile-form"><div class="sheet-actions"><button>Save</button></div></div>
      </details>`
    host.append(style)
    const css = (selector: string) => window.getComputedStyle(host.querySelector(selector)!)
    for (const selector of ['.views button', '.gtoolbar button', '.mainline', '.sheet-actions button']) {
      expect(parseFloat(css(selector).minHeight)).toBeGreaterThanOrEqual(40)
    }
    for (const title of ['.gtitle', '.slotcard .lines b']) {
      expect(css(title).overflowWrap).toBe('anywhere')
      expect(css(title).getPropertyValue('-webkit-line-clamp')).toBe('')
      expect(css(title).maxHeight).toBe('')
    }
    expect(css('.sheet-actions').flexWrap).toBe('wrap')
    expect(parseFloat(css('.thread-pager button').minHeight)).toBeGreaterThanOrEqual(44)
    expect(parseFloat(css('.thread-pager button').minWidth)).toBeGreaterThanOrEqual(44)
    expect(css('.sheet-actions button').overflowWrap).toBe('anywhere')
    expect(parseFloat(css('.detail-edit .mobile-form').gap)).toBeLessThanOrEqual(8)
    expect(parseFloat(css('.detail-edit .sheet-actions button').minHeight)).toBeGreaterThanOrEqual(44)
  })

  it('lets the expanded decision list shrink above the composer when the Android keyboard opens', () => {
    const style = window.document.createElement('style')
    style.textContent = readFileSync('src/renderer/src/components/mobile/mobile-workspace.css', 'utf8')
    host.innerHTML = `
      <div class="mobile-chat-surface">
        <div data-triage-dock data-triage-collapsed="false">
          <div><div data-triage-header></div><div>Decision</div></div>
        </div>
        <div class="chat-composer-area"><textarea></textarea><button>Send</button></div>
      </div>`
    const height = window.innerHeight
    try {
      window.happyDOM.setViewport({ height: 496 })
      host.append(style)
      const css = (selector: string) => window.getComputedStyle(host.querySelector(selector)!)
      expect(css('[data-triage-dock]').flexShrink).toBe('1')
      expect(parseFloat(css('[data-triage-dock] > div').minHeight)).toBe(0)
      expect(css('[data-triage-header]').flexShrink).toBe('0')
      expect(css('[data-triage-dock]').maxHeight).toBe('36%')
      window.happyDOM.setViewport({ height: 817 })
      // Reattach the stylesheet to invalidate happy-dom's cached media queries.
      style.remove()
      host.append(style)
      expect(css('[data-triage-dock]').maxHeight).not.toBe('36%')
    } finally {
      window.happyDOM.setViewport({ height })
    }
  })

  it('separates usage and briefing while keeping long home titles and actions readable', () => {
    const style = window.document.createElement('style')
    style.textContent = readFileSync('src/renderer/src/components/mobile/mobile-workspace.css', 'utf8')
    host.innerHTML = `
      <div class="mw mobile-home">
        <section class="sectionwrap home-tools"><button class="quota-entry" data-mobile-quota-strip>Usage</button></section>
        <aside class="sectionwrap briefing-notice">
          <button class="briefing-link">Report</button><button class="briefing-dismiss">Close</button>
        </aside>
        <section class="sectionwrap">
          <h2>Queue</h2>
          <div class="item"><span class="lines"><b>Decision</b></span><button class="action"></button></div>
          <div class="inlineactions"><button></button></div>
          <button class="event"><span class="lines"><b>Appointment</b></span></button>
        </section>
      </div>`
    host.append(style)
    const css = (selector: string) => window.getComputedStyle(host.querySelector(selector)!)
    expect(parseFloat(css('.briefing-notice').marginTop)).toBeGreaterThanOrEqual(8)
    expect(parseFloat(css('.briefing-dismiss').minWidth)).toBeGreaterThanOrEqual(44)
    for (const selector of ['.briefing-link', '.briefing-dismiss', '[data-mobile-quota-strip]', '.action', '.inlineactions button']) {
      expect(parseFloat(css(selector).minHeight), selector).toBeGreaterThanOrEqual(44)
    }
    for (const title of ['.item b', '.event b']) {
      expect(css(title).whiteSpace).toBe('normal')
      expect(css(title).overflowWrap).toBe('anywhere')
      expect(parseFloat(css(title).fontWeight)).toBeLessThan(parseFloat(css('h2').fontWeight))
    }
  })

  it('allows the provider and quota summary to wrap independently on mobile', async () => {
    const { QuotaOverviewList } = await vi.importActual<{
      QuotaOverviewList: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/QuotaOverviewList')
    const row = {
      name: 'Antigravity',
      item: {
        id: 'fixture',
        groups: [{ id: 'group', label: 'Gemini', windowWeek: { usedPct: 12.5, resetAt: 500_000_000 } }]
      }
    }
    for (const variant of ['mobile', 'desktop']) {
      await act(async () =>
        root.render(createElement(QuotaOverviewList, { rows: [row], variant, now: 100, checkedAt: 100 }))
      )
      const button = host.querySelector('button[aria-expanded]')!
      expect(button.textContent).toContain(row.name)
      expect(button.textContent).toContain('12.5%')
      expect(button.classList.contains('flex-wrap')).toBe(variant === 'mobile')
      expect(button.querySelector('.truncate') !== null).toBe(variant === 'desktop')
      expect(button.querySelector('progress') !== null).toBe(variant === 'desktop')
      await click('button[aria-expanded="false"]')
      expect(host.querySelector('button[aria-expanded="true"]')).toBeTruthy()
      expect(host.querySelector('progress[aria-label="周"]')?.getAttribute('value')).toBe('12.5')
      expect(host.textContent).toContain('距重置还有')
      await click('button[aria-expanded="true"]')
    }
  })

  it('previews a named active quota only, and keeps other units and refresh in the sheet', async () => {
    const { MobileQuotaButton } = await vi.importActual<{
      MobileQuotaButton: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileQuotaSection')
    const onRefresh = vi.fn()
    const show = (items: unknown[], busy = false) =>
      act(async () => root.render(createElement(MobileQuotaButton, {
        location: 'home', snapshot: { checkedAt: 1_000, items }, nowMs: 1_000, busy, onRefresh
      })))
    const api = (name: string, usedPct: number, resetAt = 2_000, status = 'ok') => ({
      id: 'api:' + name, label: name, kind: 'api', observedAt: 500, status, usedPct,
      windowWeek: { usedPct, resetAt }, window5h: null
    })
    const other = [
      { id: 'api:wallet', label: 'Wallet', kind: 'api', observedAt: null,
        prepaidBalance: { available: true, entries: [{ currency: 'CNY', total: 125 }] } },
      { id: 'agent:opencode', kind: 'agent', observedAt: null, localUsage: { tokens7d: 500_000 } }
    ]
    const items = [
      api('First', 5), api('Peak', 82.37), api('Expired', 97, 900), api('Old', 99, 3_000, 'stale'), ...other
    ]
    await show(items)
    expect(host.querySelector('.quota-preview[data-high]')?.textContent).toBe('Peak 已用 82.3%')
    expect(host.textContent).not.toContain('Wallet')
    expect(host.textContent).not.toContain('OpenCode')
    await click('[data-mobile-quota-strip]')
    const sheet = host.querySelector('[role="dialog"]')!
    expect(sheet.textContent).toContain('¥125.00')
    expect(sheet.textContent).toContain('近 7 天本机')
    await click('.quota-footer button')
    expect(onRefresh).toHaveBeenCalledOnce()
    await show(items, true)
    expect(host.querySelector('.quota-footer button')?.hasAttribute('disabled')).toBe(true)
    await click('.sheet-titlebar button')
    await show(other)
    expect(host.querySelector('.quota-preview')).toBeNull()
    expect(host.querySelector('[data-mobile-quota-strip]')?.textContent).toBe('使用量')
    await show([])
    expect(host.querySelector('[data-mobile-quota-strip]')).toBeNull()
  })

  it('keeps a named decision toggle and the pending count in the compact chat header', async () => {
    const { TriageDockHeader } = await vi.importActual<{
      TriageDockHeader: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/TriageDockHeader')
    const onToggleCollapsed = vi.fn()
    await act(async () =>
      root.render(createElement(TriageDockHeader, {
        collapsed: true,
        headerItem: triage,
        activeItem: triage,
        activeIndex: 0,
        visibleCount: 3,
        getCategoryMeta: () => ({ label: 'Reply', color: 'blue', dot: 'blue' }),
        onToggleCollapsed
      }))
    )
    expect(host.querySelector('[data-triage-count]')?.textContent).toBe('1/3')
    expect(host.querySelector('[data-triage-preview]')?.textContent).toBe(triage.taskTitle)
    await click('[data-triage-toggle][aria-expanded="false"][aria-label="展开待决策卡片"]')
    expect(onToggleCollapsed).toHaveBeenCalledOnce()
  })

  it('reserves delivery space and wraps the full branch independently of its counters', async () => {
    const { MobileTaskDetailSheet } = await vi.importActual<{
      MobileTaskDetailSheet: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileTaskDetailSheet')
    const branch = 'feature/' + 'long-name-'.repeat(8) + 'review'
    let resolveDelivery!: (value: unknown) => void
    const pending = new Promise(resolve => { resolveDelivery = resolve })
    const inspectSubtaskDelivery = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(null)
    vi.stubGlobal('api', { inspectSubtaskDelivery })
    const show = (eventId: string) => act(async () =>
      root.render(createElement(MobileTaskDetailSheet, {
        target: { row: { ...rows[0], tool: 'codex' }, event: { ...rows[0].plannedBlocks[0], eventId } },
        view: 'calendar',
        isReadOnly: true
      }))
    )
    await show('fixture')
    expect(host.querySelector('.detail-delivery[aria-busy="true"]')).toBeTruthy()
    await act(async () => resolveDelivery({ worktree: { branch, dirtyFiles: 12, aheadCount: 3 } }))
    const delivery = host.querySelector('.detail-delivery[aria-busy="false"]')!
    expect(delivery.querySelector('.font-mono')?.textContent).toBe(branch)
    expect(delivery.querySelector('.truncate')).toBeNull()
    expect(delivery.textContent).toContain('改动 12 · 领先 3')
    await show('another')
    expect(host.querySelector('.detail-delivery')).toBeNull()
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

  it.each([
    ['week', 86400000],
    ['15min', 900000]
  ] as const)('moves the actual Gantt block by one %s tick while preserving its duration', async (scale, step) => {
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
    expect(host.textContent).toContain('独立任务')
    expect(host.textContent).toContain('未开始')
    if (scale === '15min') {
      await click('button[aria-controls]')
      await click('[data-mobile-gantt-scale="15min"]')
      expect(host.querySelector('[data-mobile-gantt-scale="15min"]')?.getAttribute('aria-pressed')).toBe('true')
      expect(host.textContent).toContain('09:0009:1509:3009:4510:00')
      const hour = host.querySelector('[data-mobile-gantt] .sticky.top-0')!
      expect(hour.children).toHaveLength(3 * 24 * 4)
      const task = host.querySelector<HTMLDivElement>('.mobile-gantt-track .select-none')!
      expect(parseFloat(task.style.width)).toBeCloseTo(380 / 7)
    }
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
    expect(move).toHaveBeenCalledWith(row, startAt + step, block.endAt + step)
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
          overview: buildHomeOverview(items, toTriage(items), []),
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

  it('dismisses just the home notice for this host and day, leaving the dashboard available', async () => {
    const stored = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key)
    })
    const onOpenDashboard = vi.fn()
    const show = async (hostId = 'one', dayBucket = '2026-12-29', kind = 'morning', generatedAt = 100) =>
      act(async () =>
        root.render(
          createElement(MobileHomeView, {
            hostId,
            overview: buildHomeOverview([], [], []),
            nowMs: generatedAt,
            onRangeChange: vi.fn(),
            onOpenDashboard,
            briefing: {
              kind,
              dayBucket,
              generatedAt,
              headline: 'Report for today',
              metrics: { waitingCount: 1, activeConcurrency: 1, pendingMemories: 0 },
              topActions: []
            }
          })
        )
      )
    const notice = '[data-mobile-briefing-notice]'
    const dismiss = '[data-mobile-briefing-dismiss]'
    await show()
    expect(host.querySelector(notice)?.textContent).toContain('幕僚长今日简报')
    expect(host.textContent).not.toContain('Report for today')
    expect(host.querySelector(dismiss)?.getAttribute('aria-label')).toBe('关闭今日简报提醒')
    await click(dismiss)
    expect(host.querySelector(notice)).toBeNull()
    expect([...stored.values()]).toEqual(['2026-12-29'])
    expect(onOpenDashboard).not.toHaveBeenCalled()
    await click('[data-mobile-open-dashboard]')
    expect(onOpenDashboard).toHaveBeenCalledWith('overview')
    await act(async () => root.render(null))
    await show('one', '2026-12-29', 'morning', 200)
    expect(host.querySelector(notice)).toBeNull()
    await show('one', '2026-12-29', 'evening')
    expect(host.querySelector(notice)).toBeNull()
    await show('two')
    expect(host.querySelector(notice)).toBeTruthy()
    await show('one', '2026-12-30', 'weekly')
    expect(host.querySelector(notice)?.textContent).toContain('幕僚长周报')
    await click('[data-mobile-open-briefing]')
    expect(onOpenDashboard).toHaveBeenLastCalledWith('briefing')
    await show()
    expect(host.querySelector(notice)).toBeNull()

    const denied = () => { throw new Error('Storage unavailable') }
    vi.stubGlobal('localStorage', { getItem: denied, setItem: denied })
    await show('blocked')
    await click(dismiss)
    expect(host.querySelector(notice)).toBeNull()
    expect(host.querySelector('[data-mobile-open-dashboard]')).toBeTruthy()
  })

  it('renders Chief of Staff briefing, ETR ranges, Tag main chats with plan checkboxes, Tag rollup badges, and purple review windows on mobile', async () => {
    const { MobileChatView } = await vi.importActual<{ MobileChatView: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/mobile/MobileChatView'
    )
    const { MobileGanttView } = await vi.importActual<{ MobileGanttView: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/mobile/MobileGanttView'
    )

    const onOpenMemory = vi.fn()
    await act(async () =>
      root.render(
        createElement(MobileHomeView, {
          overview: buildHomeOverview(rows, [{ ...triage, lastMessageTs: 1 }], []),
          rows,
          nowMs: 100,
          events: [],
          onRangeChange: vi.fn(),
          pendingAction: false,
          deferAction: vi.fn(async () => true),
          onQuickReplyTriage: send,
          onAcceptTask: accept,
          onRetryTask: retry,
          onStopTask: vi.fn(),
          onOpenSession: vi.fn(),
          onOpenTaskDetail: vi.fn(),
          isLoading: false,
          isReadOnly: false,
          briefing: {
            kind: 'morning',
            dayBucket: '2026-12-29',
            generatedAt: 100,
            headline: '当前有 3 项待处理，优先处理最高杠杆阻塞项',
            metrics: {
              waitingCount: 3,
              windowUsedMin: 20,
              windowTotalMin: 60,
              flowEfficiencyPct: 72,
              activeConcurrency: 2,
              pendingMemories: 2
            },
            topActions: [
              { rank: 1, kind: 'unblock', title: '确认品牌名替换范围', reason: '拍板后立即解锁 2 项下游任务', targetKey: 'ev-1' }
            ],
            degradedWithoutLlm: true
          },
          onOpenDashboard: vi.fn()
        })
      )
    )
    expect(host.querySelector('[data-mobile-briefing-notice]')).toBeTruthy()
    expect(host.textContent).toContain('幕僚长今日简报')
    expect(host.textContent).not.toContain('确认品牌名替换范围')
    expect(host.textContent).not.toContain('记忆治理')
    expect(host.querySelector('select[aria-label="简报类型"]')).toBeNull()
    expect(host.textContent).toMatch(/\d+–\d+m/)

    // MobileChatView lists Tag main sessions with rollup status and renders draft plan checkboxes
    const tag = {
      id: 'tag-1',
      name: '上线前准备',
      projectId: null,
      projectName: null,
      goal: '完成移动端与桌面端联动验收',
      orchestrationState: 'plan_pending',
      createdAt: 1,
      updatedAt: 1
    }
    const onSelectTagId = vi.fn()
    vi.stubGlobal('api', {
      getTaskChatHistory: vi.fn(async () => []),
      getTagPlan: vi.fn(async () => ({
        id: 'plan-1',
        tagId: 'tag-1',
        projectId: null,
        steps: [
          { title: '补齐移动端能力', criteria: '测试全绿', startAt: 100, endAt: 500, after: [], agentTool: 'codex', gate: 'auto' },
          { title: '人工预览验收', criteria: '界面正常', startAt: 600, endAt: 900, after: [1], agentTool: 'claude-code', gate: 'human' }
        ]
      })),
      getSettings: vi.fn(async () => ({ llmProviders: [] })),
      getAgentLaunchOptions: vi.fn(async () => []),
      getTaskChatMemoryStatus: vi.fn(async () => null),
      onTaskChatProgress: vi.fn(() => () => {}),
      onTaskChatUpdated: vi.fn(() => () => {})
    })
    await act(async () =>
      root.render(
        createElement(MobileChatView, {
          mainChat: false,
          onMainChat: vi.fn(),
          tags: [tag],
          activeTagId: null,
          onSelectTagId,
          memoryPendingCount: 2,
          onOpenMemoryGovernance: onOpenMemory,
          onTask: vi.fn(),
          rows: [],
          triageItems: [],
          attachedRows: [],
          attachedEvents: [],
          selectedSessionRowId: null,
          onSelectSessionRowId: vi.fn(),
          onToggleAttachRow: vi.fn(),
          onRemoveAttachedRow: vi.fn(),
          onRemoveAttachedEvent: vi.fn(),
          onClearChatAttachments: vi.fn(),
          windowStart: 0,
          windowEnd: 1000,
          nowMs: 100,
          onSelectRowById: vi.fn(),
          onOpenCalendarDate: vi.fn(),
          onRefreshTriage: vi.fn(),
          onBoardChanged: vi.fn(),
          onCalendarMutated: vi.fn(),
          onSummaryUpdated: vi.fn(),
          onToast: vi.fn()
        })
      )
    )
    expect(host.querySelector('[data-mobile-tag-list]')).toBeTruthy()
    expect(host.textContent).toContain('上线前准备')
    expect(host.textContent).toContain('草案待确认')

    // MobileGanttView renders tag rollup badge when grouped by tag
    const startAt = new Date(2026, 11, 28, 9).getTime()
    await act(async () =>
      root.render(
        createElement(MobileGanttView, {
          rows: [
            {
              ...rows[0],
              tagId: 'tag-1',
              tagName: '上线前准备',
              tool: 'codex',
              plannedBlocks: [{ eventId: 'b1', startAt, endAt: startAt + 3_600_000 }]
            }
          ],
          tags: [tag],
          nowMs: startAt,
          day: startAt,
          onDayChange: vi.fn(),
          onSelectRow: vi.fn()
        })
      )
    )
    const tagGroupBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent === '按标签')
    expect(tagGroupBtn).toBeTruthy()
    await act(async () => {
      tagGroupBtn!.click()
    })
    expect(host.querySelector('[data-mobile-tag-rollup="plan_pending"]')).toBeTruthy()

    // MobileCalendarView highlights reviewScope windows in purple (#7246CE)
    const day = new Date(2026, 11, 28).getTime()
    await act(async () =>
      root.render(
        createElement(MobileCalendarView, {
          day,
          nowMs: day,
          events: [
            {
              eventId: 'rev-1',
              title: '集中验收',
              reviewScope: 'all',
              allDay: false,
              startAt: new Date(2026, 11, 28, 11).getTime(),
              endAt: new Date(2026, 11, 28, 12).getTime()
            }
          ],
          rows: [],
          onSelectEvent: vi.fn(),
          isReadOnly: true,
          onDayChange: vi.fn(),
          onCreateAtSlot: vi.fn(),
          onRescheduleEvent: vi.fn()
        })
      )
    )
    expect(host.innerHTML).toMatch(/#7246CE|rgb\(114,\s*70,\s*206\)/i)
  })

  it('transitions MobileAppShell cleanly from unpaired to paired without a React hook-order error', async () => {
    const { MobileAppShell } = await vi.importActual<{ MobileAppShell: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/mobile/MobileAppShell'
    )
    const listeners = new Set<() => void>()
    let snapshot: Record<string, unknown> = {
      status: 'unpaired',
      activeHost: null,
      hosts: [],
      identity: null,
      lastSyncAt: null,
      lastEventSeq: 0,
      lastError: null,
      reconnectAttempt: 0,
      networkOnline: true,
      isInsecureHttp: false
    }
    const noopUnsub = () => () => {}
    const controller = {
      subscribe: (cb: () => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
      getSnapshot: () => snapshot,
      setConfirmSensitiveHandler: vi.fn(),
      onDeepLink: noopUnsub,
      onResyncRequired: noopUnsub,
      getActiveHost: () => snapshot.activeHost,
      api: {
        onBoardUpdated: noopUnsub,
        onTriageUpdated: noopUnsub,
        onCalendarAutomationUpdated: noopUnsub,
        onSessionUpdated: noopUnsub
      }
    }
    vi.stubGlobal('api', {
      getBoard: vi.fn(async () => ({ rows: [], warnings: [], scannedAt: 1 })),
      listTriageQueue: vi.fn(async () => []),
      getCalendarCache: vi.fn(async () => ({ events: [], pendingOps: [], calendars: [], defaultCalendarName: '' })),
      listCalendarAutomations: vi.fn(async () => []),
      listProjects: vi.fn(async () => []),
      listTags: vi.fn(async () => []),
      getAgentLaunchOptions: vi.fn(async () => []),
      getChiefOfStaffBriefing: vi.fn(async () => null),
      listMemoryEntriesMeta: vi.fn(async () => [])
    })

    await act(async () => {
      root.render(createElement(MobileAppShell, { controller }))
    })

    // Transition from unpaired (0 hosts) -> connected (1 host) must not throw React #310
    await act(async () => {
      snapshot = {
        ...snapshot,
        status: 'connected',
        activeHost: { id: 'h1', label: 'Demo', baseUrl: 'http://127.0.0.1:4173', deviceId: 'd1', token: 't', scope: 'operate', hostName: 'Demo', platform: 'darwin', createdAt: 1, lastConnectedAt: 1 },
        hosts: [{ id: 'h1', label: 'Demo', baseUrl: 'http://127.0.0.1:4173', deviceId: 'd1', token: 't', scope: 'operate', hostName: 'Demo', platform: 'darwin', createdAt: 1, lastConnectedAt: 1 }]
      }
      for (const cb of listeners) cb()
    })
    expect(host.querySelector('[data-mobile-shell]')).toBeTruthy()
  })

  it('defaults calendar status filters to exclude completed tasks and supports multi-select toggling without closing the filter sheet', async () => {
    const { useState } = await import('react')
    const { MobileTaskListView } = await vi.importActual<{
      MobileTaskListView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileTaskListView')
    const { emptyFilters } = await vi.importActual<{
      emptyFilters: Record<string, unknown>
    }>('../src/renderer/src/components/mobile/mobile-tasks')

    const day = new Date(2026, 11, 30, 9, 0).getTime()
    const calendarRows = (['answering', 'questioning', 'unlinked', 'completed'] as const).map((status, idx) => ({
      rowId: `cal-${status}`,
      taskKey: `cal-${status}`,
      taskTitle: `Calendar Task ${status}`,
      projectName: 'CalCode',
      status,
      turns: [],
      plannedBlocks: [
        { eventId: `ev-${status}`, startAt: day + idx * 3600_000, endAt: day + (idx + 1) * 3600_000, calendarName: 'Work' }
      ]
    }))

    function Harness() {
      const [filters, setFilters] = useState(emptyFilters)
      return createElement(MobileTaskListView, {
        rows: calendarRows,
        events: [],
        nowMs: day,
        day,
        onDay: vi.fn(),
        view: 'calendar',
        onView: vi.fn(),
        filters,
        onFilters: setFilters,
        onSelectRow: vi.fn(),
        onOpenSession: vi.fn(),
        renderAdvanced: () => null
      })
    }

    await act(async () => root.render(createElement(Harness)))
    // Default: completed is unchecked, active & unlinked tasks are visible
    expect(host.textContent).toContain('Calendar Task answering')
    expect(host.textContent).toContain('Calendar Task questioning')
    expect(host.textContent).toContain('Calendar Task unlinked')
    expect(host.textContent).not.toContain('Calendar Task completed')

    // Open filter sheet
    await click('button[aria-label="更多筛选条件"]')
    const findCheckbox = (label: string) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')).find((el) =>
        el.textContent?.includes(label)
      )

    expect(findCheckbox('全部状态')?.getAttribute('aria-checked')).toBe('false')
    expect(findCheckbox('运行中')?.getAttribute('aria-checked')).toBe('true')
    expect(findCheckbox('已完成')?.getAttribute('aria-checked')).toBe('false')

    // Checking 已完成 keeps the sheet open and shows completed tasks alongside others
    await act(async () => findCheckbox('已完成')!.click())
    expect(host.querySelector('[role="dialog"]')).toBeTruthy()
    expect(findCheckbox('已完成')?.getAttribute('aria-checked')).toBe('true')
    expect(findCheckbox('全部状态')?.getAttribute('aria-checked')).toBe('true')
    expect(host.textContent).toContain('Calendar Task completed')

    // Tapping 全部状态 when all selected clears all, then multi-selecting 运行中 + 已完成 shows exactly those two
    await act(async () => findCheckbox('全部状态')!.click())
    expect(findCheckbox('运行中')?.getAttribute('aria-checked')).toBe('false')
    expect(findCheckbox('已完成')?.getAttribute('aria-checked')).toBe('false')
    await act(async () => findCheckbox('运行中')!.click())
    await act(async () => findCheckbox('已完成')!.click())
    expect(host.querySelector('[role="dialog"]')).toBeTruthy()
    expect(host.textContent).toContain('Calendar Task answering')
    expect(host.textContent).toContain('Calendar Task completed')
    expect(host.textContent).not.toContain('Calendar Task questioning')
    expect(host.textContent).not.toContain('Calendar Task unlinked')

    // Resetting restores default (已完成 unchecked) and closes the sheet
    const resetBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button.pick')).find((el) =>
      el.textContent?.includes('重置筛选')
    )
    expect(resetBtn).toBeTruthy()
    await act(async () => resetBtn!.click())
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    expect(host.textContent).toContain('Calendar Task answering')
    expect(host.textContent).not.toContain('Calendar Task completed')
  })

  it('groups mobile Gantt by tag by default (with standalone tasks at bottom) and switches cleanly to project grouping', async () => {
    const { MobileTaskListView } = await vi.importActual<{
      MobileTaskListView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileTaskListView')
    const { emptyFilters } = await vi.importActual<{
      emptyFilters: Record<string, unknown>
    }>('../src/renderer/src/components/mobile/mobile-tasks')

    const day = new Date(2026, 11, 30, 9, 0).getTime()
    const ganttRows = [
      {
        rowId: 'r-standalone',
        taskKey: 'r-standalone',
        taskTitle: 'Standalone Work',
        projectName: 'demo-web',
        status: 'unlinked',
        turns: [],
        plannedBlocks: [{ eventId: 'ev-s', startAt: day, endAt: day + 3600_000, calendarName: 'Work' }]
      },
      {
        rowId: 'r-tagged',
        taskKey: 'r-tagged',
        taskTitle: 'Tagged Work',
        projectName: 'calcode',
        tagId: 'tag-launch',
        tagName: '上线前准备',
        status: 'answering',
        turns: [],
        plannedBlocks: [{ eventId: 'ev-t', startAt: day, endAt: day + 7200_000, calendarName: 'Work' }]
      }
    ]
    const renderAdvanced = vi.fn(() => null)

    await act(async () =>
      root.render(
        createElement(MobileTaskListView, {
          rows: ganttRows,
          events: [],
          nowMs: day,
          day,
          onDay: vi.fn(),
          view: 'gantt',
          onView: vi.fn(),
          filters: emptyFilters,
          onFilters: vi.fn(),
          onSelectRow: vi.fn(),
          onOpenSession: vi.fn(),
          renderAdvanced
        })
      )
    )

    const tagBtn = host.querySelector<HTMLButtonElement>('[data-mobile-gantt-group="tag"]')
    const projBtn = host.querySelector<HTMLButtonElement>('[data-mobile-gantt-group="project"]')
    expect(tagBtn?.getAttribute('aria-pressed')).toBe('true')
    expect(projBtn?.getAttribute('aria-pressed')).toBe('false')

    const groupTitles = () =>
      Array.from(host.querySelectorAll('.groupname b')).map((el) => el.textContent)
    // Tagged groups come first, standalone untagged tasks at the bottom
    expect(groupTitles()).toEqual(['上线前准备', '独立任务'])

    // Switching to project grouping regroups by projectName (status-sorted: answering calcode before unlinked demo-web)
    await act(async () => projBtn!.click())
    expect(projBtn?.getAttribute('aria-pressed')).toBe('true')
    expect(groupTitles()).toEqual(['calcode', 'demo-web'])
    await click('[data-mobile-gantt-shortcut="15min"]')
    expect(renderAdvanced).toHaveBeenCalledWith(expect.any(Array), 'project', '15min')
    await click('.filters .clear')

    // Switching back to tag grouping restores tag headers
    await click('[data-mobile-gantt-group="tag"]')
    expect(groupTitles()).toEqual(['上线前准备', '独立任务'])
  })

  describe('mobile conversation pages', () => {
    const tags = Array.from({ length: 19 }, (_, i) => ({
      id: String(i), name: 'Group ' + i, createdAt: 1, updatedAt: 100 + i,
      orchestrationState: i >= 12 ? 'closed' : 'active', goal: i === 12 ? 'Needle' : ''
    }))
    const tasks = Array.from({ length: 12 }, (_, i) => ({
      ...rows[2], rowId: String(i), sessionId: 'fixture' + i, tool: 'codex', taskTitle: 'Task ' + i,
      status: i === 0 ? 'error' : 'answered', tagId: i === 0 ? '1' : i === 11 ? '0' : null,
      projectName: i === 0 ? 'Needle' : 'Group', lastMessageTs: i === 11 ? 150 : 100 + i
    }))
    const select = vi.fn()
    const tagList = '[data-mobile-tag-list]'
    const taskList = '.sectionwrap'
    const titles = (list: string) =>
      [...host.querySelectorAll(list + ' > .thread b')].map((node) => node.textContent)
    const next = (list: string) => click(list + ' > nav button:last-child')
    const render = async (items = tasks) => {
      const { MobileChatView } = await vi.importActual<{
        MobileChatView: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/mobile/MobileChatView')
      vi.stubGlobal('api', { getTaskChatHistory: vi.fn(async () => []) })
      vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
      await act(async () => root.render(createElement(MobileChatView, {
        mainChat: false, tags, rows: items, nowMs: 105, onSelectTagId: select, onSelectSessionRowId: select
      })))
    }

    it('pages recent tags and tasks independently without opening threads or changing totals', async () => {
      await render()
      expect(titles(tagList)).toEqual(['Group 0', 'Group 11', 'Group 10', 'Group 9', 'Group 8'])
      const style = window.document.createElement('style')
      style.textContent = readFileSync('src/renderer/src/components/mobile/mobile-workspace.css', 'utf8')
      host.append(style)
      const list = window.getComputedStyle(host.querySelector('.mobile-thread-list')!)
      expect(list.getPropertyValue('overflow-anchor')).toBe('none')
      expect(host.querySelector(tagList + ' .thread .lines')?.textContent?.match(/1 项/g)).toHaveLength(1)
      expect(titles(taskList)).toEqual(['Task 11', 'Task 10', 'Task 9', 'Task 8', 'Task 7'])
      expect(host.querySelector('nav[aria-label="标签主会话"] button')?.hasAttribute('disabled')).toBe(true)
      await next(tagList)
      expect(titles(tagList)).toEqual(['Group 7', 'Group 6', 'Group 5', 'Group 4', 'Group 3'])
      expect(titles(taskList)[0]).toBe('Task 11')
      await next(taskList)
      await next(taskList)
      expect(titles(taskList)).toEqual(['Task 1', 'Task 0'])
      expect(host.querySelector('nav[aria-label="任务会话"] button:last-child')?.hasAttribute('disabled')).toBe(true)
      expect(titles(tagList)[0]).toBe('Group 7')
      expect(host.textContent).toContain('标签主会话12')
      expect(host.textContent).toContain('任务会话12')
      expect(host.textContent).toContain('6 未读')
      expect(select).not.toHaveBeenCalled()
      await click('nav[aria-label="任务会话"] button:first-child')
      expect(titles(taskList)[0]).toBe('Task 6')
      await click('.scope-pill')
      expect(titles(taskList)[0]).toBe('Task 11')
      expect(host.textContent).toContain('任务会话6')
      await next(taskList)
      expect(titles(taskList)).toEqual(['Task 6'])
      await render(tasks.slice(0, 11))
      expect(titles(taskList)).toHaveLength(5)
      expect(host.querySelector('nav[aria-label="任务会话"]')).toBeNull()
      await render()
      expect(titles(taskList)[0]).toBe('Task 11')
    })

    it('limits closed tags and searches all groups before slicing, resetting pages as the query changes', async () => {
      await render()
      const search = host.querySelector('input[type="search"]')!
      const query = (value: string) => act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(search), 'value')!.set!.call(search, value)
        search.dispatchEvent(new window.Event('input', { bubbles: true }))
      })
      await click('[data-mobile-closed-tags-toggle]')
      expect(titles('.closed-tags-group')).toHaveLength(5)
      await next('.closed-tags-group')
      expect(titles('.closed-tags-group')).toEqual(['Group 13', 'Group 12'])
      await next(tagList)
      await next(taskList)
      await query('group')
      expect(titles(tagList)).toEqual(['Group 0', 'Group 18', 'Group 17', 'Group 16', 'Group 15'])
      expect(host.querySelectorAll('[data-mobile-tag-list] .thread')).toHaveLength(5)
      expect(titles(taskList)).toHaveLength(5)
      expect(titles(taskList)[0]).toBe('Task 11')
      await query('needle')
      expect(titles(tagList)).toEqual(['Group 12'])
      expect(titles(taskList)).toEqual(['Task 0'])
      expect(host.querySelector('.thread-pager')).toBeNull()
      await query('')
      expect(titles(tagList)[0]).toBe('Group 0')
      expect(titles(taskList)[0]).toBe('Task 11')
    })
  })

  it('collapses closed tags by default in MobileChatView and expands them on toggle', async () => {
    const { MobileChatView } = await vi.importActual<{
      MobileChatView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileChatView')
    vi.stubGlobal('api', {
      getTaskChatHistory: vi.fn(async () => [])
    })
    const onSelectTagId = vi.fn()
    await act(async () =>
      root.render(
        createElement(MobileChatView, {
          mainChat: false,
          onMainChat: vi.fn(),
          tags: [
            {
              id: 'tag-open',
              name: '活跃标签',
              projectId: null,
              projectName: null,
              goal: '持续推进中',
              orchestrationState: 'active',
              createdAt: 1,
              updatedAt: 2
            },
            {
              id: 'tag-closed',
              name: '已归档标签',
              projectId: null,
              projectName: null,
              goal: '已完成收口',
              orchestrationState: 'closed',
              createdAt: 1,
              updatedAt: 1
            }
          ],
          activeTagId: null,
          onSelectTagId,
          rows: [],
          triageItems: [],
          attachedRows: [],
          attachedEvents: [],
          isReadOnly: false,
          selectedSessionRowId: null,
          onSelectSessionRowId: vi.fn(),
          onToggleAttachRow: vi.fn(),
          onRemoveAttachedRow: vi.fn(),
          onRemoveAttachedEvent: vi.fn(),
          onClearChatAttachments: vi.fn(),
          windowStart: 0,
          windowEnd: 1000,
          nowMs: 500,
          onSelectRowById: vi.fn(),
          onOpenCalendarDate: vi.fn(),
          onRefreshTriage: vi.fn(),
          onBoardChanged: vi.fn(),
          onCalendarMutated: vi.fn(),
          onSummaryUpdated: vi.fn(),
          onToast: vi.fn(),
          onTask: vi.fn()
        })
      )
    )

    expect(host.textContent).toContain('活跃标签')
    expect(host.textContent).not.toContain('已归档标签')
    const toggle = host.querySelector<HTMLButtonElement>('[data-mobile-closed-tags-toggle]')
    expect(toggle).toBeTruthy()
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(toggle?.textContent).toContain('已收口标签 (1)')

    await act(async () => toggle!.click())
    expect(toggle?.getAttribute('aria-expanded')).toBe('true')
    expect(host.textContent).toContain('已归档标签')
  })

  it('shows dictation errors outside mobile chat history and preserves the draft for a retry', async () => {
    const { MobileChatView } = await vi.importActual<{
      MobileChatView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileChatView')
    type Voice = { type: string; text?: string; error?: string }
    let emit: (event: Voice) => void = () => {}
    const toast = vi.fn()
    const sendMessage = vi.fn()
    vi.stubGlobal('__calcodeRemoteController', {})
    vi.stubGlobal('api', {
      getTaskChatHistory: vi.fn(async () => []),
      getTaskChatMemoryStatus: vi.fn(async () => null),
      getSettings: vi.fn(async () => ({ llmProviders: [] })),
      getAgentLaunchOptions: vi.fn(async () => []),
      onTaskChatProgress: vi.fn(() => () => {}),
      onTaskChatUpdated: vi.fn(() => () => {}),
      onVoiceInputEvent: (listener: typeof emit) => {
        emit = listener
        return () => {}
      },
      startVoiceInput: vi.fn(async () => ({ ok: true })),
      sendTaskChatMessage: sendMessage
    })
    await act(async () => root.render(createElement(MobileChatView, {
      mainChat: true, rows: [], triageItems: [], attachedRows: [], attachedEvents: [], onToast: toast
    })))
    const field = host.querySelector('textarea.chat-composer')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, '草稿')
      field.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await click('button[aria-label="语音输入"]')
    await act(async () => emit({ type: 'error', error: '没听清' }))
    expect(toast).toHaveBeenCalledWith('没听清', 'error')
    expect(host.querySelector('.chat-viewport')?.textContent).not.toContain('没听清')
    await click('button[aria-label="语音输入"]')
    await act(async () => emit({ type: 'final', text: '补充' }))
    expect(Reflect.get(field, 'value')).toBe('草稿 补充')
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('renders the docked Pending Decisions bar inside Mobile Main Chat collapsed by default and expands A/B/C options on tap', async () => {
    const { MobileChatView } = await vi.importActual<{
      MobileChatView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileChatView')
    vi.stubGlobal('api', {
      getTaskChatHistory: vi.fn(async () => []),
      getTaskChatMemoryStatus: vi.fn(async () => null),
      getSettings: vi.fn(async () => ({ llmProviders: [] })),
      getAgentLaunchOptions: vi.fn(async () => []),
      getTaskChatStates: vi.fn(async () => ({})),
      onTaskChatProgress: vi.fn(() => () => {}),
      onTaskChatState: vi.fn(() => () => {}),
      onTaskChatUpdated: vi.fn(() => () => {}),
      onVoiceInputEvent: vi.fn(() => () => {})
    })
    await act(async () =>
      root.render(
        createElement(MobileChatView, {
          mainChat: true,
          onMainChat: vi.fn(),
          tags: [],
          activeTagId: null,
          onSelectTagId: vi.fn(),
          rows,
          triageItems: [
            {
              ...triage,
              itemId: 'item-dock-1',
              taskTitle: '应用模块迁移验收',
              waitingSinceAt: Date.now() - 180_000,
              lastMessageTs: Date.now() - 60_000,
              latestPromptSnippet: '是否保留本地分支？',
              analysis: {
                blockerSummary: '需要确认是否保留本地分支',
                riskLevel: 'low',
                riskReason: '常规确认',
                recommendedReply: '保留本地分支',
                quickOptions: [{ label: '保留分支', reply: '保留本地分支' }],
                analyzedAt: Date.now() - 60_000
              }
            }
          ],
          attachedRows: [],
          attachedEvents: [],
          isReadOnly: false,
          selectedSessionRowId: null,
          onSelectSessionRowId: vi.fn(),
          onToggleAttachRow: vi.fn(),
          onRemoveAttachedRow: vi.fn(),
          onRemoveAttachedEvent: vi.fn(),
          onClearChatAttachments: vi.fn(),
          windowStart: 0,
          windowEnd: 1000,
          nowMs: 500,
          onSelectRowById: vi.fn(),
          onOpenCalendarDate: vi.fn(),
          onRefreshTriage: vi.fn(),
          onBoardChanged: vi.fn(),
          onCalendarMutated: vi.fn(),
          onSummaryUpdated: vi.fn(),
          onToast: vi.fn(),
          onTask: vi.fn()
        })
      )
    )

    // Dock bar is visible and collapsed by default
    expect(host.textContent).toContain('待决策')
    expect(host.textContent).toContain('应用模块迁移验收')
    expect(host.querySelector('[role="radiogroup"]')).toBeNull()

    // Clicking the collapsed dock bar expands the full A/B/C decision card
    const expandBtn = host.querySelector<HTMLButtonElement>('button[title="展开待决策卡片"]')
    expect(expandBtn).toBeTruthy()
    await act(async () => expandBtn!.click())
    expect(host.querySelector('[role="radiogroup"]')).toBeTruthy()
  })

  it('shows the briefing while metrics are pending or unavailable, with each action reason below its title', async () => {
    const { MobileDashboardView } = await vi.importActual<{
      MobileDashboardView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileDashboardView')
    let reject!: (error: Error) => void
    const pending = new Promise((_, rejectRequest) => { reject = rejectRequest })
    vi.stubGlobal('api', { getDashboardSnapshot: vi.fn(() => pending) })
    const title = 'Long title '.repeat(12).trim()
    await act(async () => root.render(createElement(MobileDashboardView, {
      onBack: vi.fn(),
      briefingOpen: true,
      onToggleBriefing: vi.fn(),
      briefing: {
        kind: 'morning', headline: 'Daily summary',
        metrics: { waitingCount: 1, activeConcurrency: 2, pendingMemories: 3 },
        topActions: [{ title, reason: 'Review', targetKey: 'one' }]
      },
      memoryPendingCount: 3,
      onOpenMemoryGovernance: vi.fn()
    })))
    expect(host.querySelector('[role="status"]')).toBeTruthy()
    const action = host.querySelector('.briefing-list li')!
    expect(action.children[0].textContent).toBe(title)
    expect(action.children[1].textContent).toBe('Review')
    expect(host.querySelector('[data-mobile-briefing-memory]')?.textContent).toBe('记忆治理 · 3')
    await act(async () => reject(new Error('Metrics unavailable')))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Metrics unavailable')
    expect(host.querySelector('[data-mobile-cos-briefing]')?.textContent).toContain('Daily summary')
  })

  it('renders MobileDashboardView metrics, switches periods/dimensions, diagnoses via Main Chat, and retries errors', async () => {
    const { MobileDashboardView } = await vi.importActual<{
      MobileDashboardView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileDashboardView')

    const makeSnapshot = (range: 'today' | 'week' | 'month') => ({
      range,
      rangeLabel: range === 'today' ? '今日' : range === 'week' ? '本周' : '本月',
      prevLabel: '环比上期',
      startAt: new Date(2026, 11, 30, 0, 0).getTime(),
      endAt: new Date(2026, 11, 30, 23, 59).getTime(),
      generatedAt: new Date(2026, 11, 30, 14, 0).getTime(),
      summary: {
        prevStartAt: new Date(2026, 11, 29, 0, 0).getTime(),
        prevEndAt: new Date(2026, 11, 29, 23, 59).getTime(),
        targets: {
          taskDelivery: 2,
          taskOnTimePct: 80,
          taskMedianCycleHours: 4,
          cycleInDays: false,
          subtaskDelivery: 5,
          subtaskAvgMin: 45,
          subtaskConcurrencyMin: 1.5,
          subtaskConcurrencyMax: 3,
          costBudgetUsd: 10
        },
        taskOnTimeDone: 4,
        taskTotalCycleMs: 3600_000,
        subDone: 5,
        subInProg: 2,
        subTodo: 1,
        subOnTimeDone: 4,
        subTotalDurMs: 7200_000,
        subActiveCount: 7,
        subConcurrencyPeak: 3,
        avgTokensPerSubtask: 120_000,
        totalCostUsd: 2.35
      },
      taskKpis: [
        { id: 'task_delivery', title: '标签交付', bigVal: '2', deltaText: '+1', deltaGood: true, passed: true, sub: '' },
        { id: 'task_ontime', title: '任务按时率', bigVal: '80%', deltaText: '+5%', deltaGood: true, passed: true, sub: '4/5' }
      ],
      subtaskKpis: [
        { id: 'subtask_delivery', title: '任务交付', bigVal: range === 'week' ? '18' : '5', deltaText: '+2', deltaGood: true, passed: true, sub: '' },
        { id: 'subtask_avg_duration', title: '任务平均耗时', bigVal: '32m', deltaText: '-5m', deltaGood: true, passed: true, sub: '' },
        { id: 'subtask_concurrency', title: '平均并行度', bigVal: '2.1×', deltaText: '+0.3×', deltaGood: true, passed: true, sub: '' }
      ],
      tokenKpis: [
        { id: 'total_tokens', title: '总 Token', bigVal: '840K', deltaText: '+12%', deltaGood: null, passed: null, sub: '' },
        { id: 'est_cost', title: '预估花费', bigVal: '$2.35', deltaText: '-$0.40', deltaGood: true, passed: null, sub: '' },
        { id: 'avg_tokens_per_task', title: '单任务平均 Token', bigVal: '120K', deltaText: '', deltaGood: null, passed: null, sub: '' }
      ],
      tasks: [
        {
          id: 'tag-1',
          name: '安卓端优化',
          status: 'in_progress',
          onTime: true,
          health: 90,
          cycleMs: 3600_000,
          doneSubtasks: 3,
          totalSubtasks: 4,
          inProgSubtasks: 1,
          todoSubtasks: 0,
          plannedMs: 7200_000,
          actualAiMs: 3600_000,
          actualSpanMs: 4200_000,
          totalTokens: 500_000,
          estimatedCostUsd: 1.4,
          tokenEstimated: false,
          commits: 3,
          lastActiveAt: Date.now(),
          risks: [],
          activeBlockedCount: 0,
          activeOverdueCount: 0,
          activeReviewCount: 1
        }
      ],
      subtasks: [
        {
          taskKey: 'sub-1',
          taskGroupName: '安卓端优化',
          title: '补齐移动端效能看板',
          priority: 'P1',
          status: 'answered',
          tool: 'codex',
          sessionId: 'sess-1',
          rowId: 'row-1',
          plannedMs: 3600_000,
          plannedEndAt: null,
          startedAt: null,
          endedAt: null,
          completedAt: null,
          aiMs: 1800_000,
          waitMs: 600_000,
          askMs: 0,
          turns: 3,
          overdueMs: 0,
          totalTokens: 250_000,
          estimatedCostUsd: 0.75,
          tokenEstimated: false,
          isManuallyCompleted: false
        }
      ],
      agents: [
        {
          tool: 'codex',
          label: 'Codex',
          sessions: 4,
          completedRate: 75,
          p50TurnMs: 120_000,
          askRate: 10,
          avgCloseTurns: 3,
          errorRate: 0,
          totalTokens: 600_000,
          estimatedCostUsd: 1.8,
          avgTokensPerSession: 150_000,
          tokenEstimated: false,
          profile: '适合长链路编码'
        }
      ],
      trend: [],
      flow: {
        aiMs: 5400_000,
        waitMs: 1800_000,
        askMs: 300_000,
        flowEfficiencyPct: 72,
        p50HumanLatencyMs: 300_000,
        peakAgentConcurrency: 3,
        lowTurnPassRatePct: 80
      },
      tokenBreakdown: {
        inputTokens: 500_000,
        outputTokens: 140_000,
        cachedTokens: 200_000,
        totalTokens: 840_000,
        inputSharePct: 60,
        outputSharePct: 16,
        cacheHitPct: 40,
        cacheSavedUsd: 0.55,
        hasEstimated: false
      },
      automation: {
        created: 6,
        missed: 0,
        failed: 1,
        pending: 2,
        successRatePct: 86
      }
    })

    const getDashboardSnapshot = vi
      .fn()
      .mockRejectedValueOnce(new Error('network boom'))
      .mockImplementation(async ({ range }: { range: 'today' | 'week' | 'month' }) => makeSnapshot(range))
    vi.stubGlobal('api', { getDashboardSnapshot })

    const onBack = vi.fn()
    const onOpenMainChat = vi.fn()
    const onSelectSubtask = vi.fn()

    await act(async () =>
      root.render(
        createElement(MobileDashboardView, {
          onBack,
          onOpenMainChat,
          onSelectSubtask,
          isReadOnly: false
        })
      )
    )
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('network boom')

    // Retry loads snapshot cleanly
    await click('.md-error button')
    expect(host.textContent).toContain('效能看板')
    expect(host.textContent).toContain('80%')
    expect(host.textContent).toContain('流效率 · 72%')
    expect(host.textContent).toContain('安卓端优化')

    // Switch period to week
    await click('[data-mobile-dashboard-period="week"]')
    expect(getDashboardSnapshot).toHaveBeenLastCalledWith({
      range: 'week',
      taskGroupName: null,
      tool: null
    })
    expect(host.textContent).toContain('18')

    // Switch to subtasks tab & tap subtask
    await click('[data-mobile-dashboard-dim-tab="subtask"]')
    expect(host.textContent).toContain('补齐移动端效能看板')
    await click('[data-mobile-dashboard-subtask]')
    expect(onSelectSubtask).toHaveBeenCalledWith(expect.objectContaining({ taskKey: 'sub-1' }))

    // Switch to AI tab
    await click('[data-mobile-dashboard-dim-tab="ai"]')
    expect(host.textContent).toContain('Codex')
    expect(host.textContent).toContain('适合长链路编码')

    // Trigger Main Chat diagnosis
    await click('[data-mobile-dashboard-diagnose]')
    expect(onOpenMainChat).toHaveBeenCalledWith(expect.stringContaining('研发效能看板'))
  })

  it('uses Scheme A bottom nav with C-position Main Chat CTA, relocated New Task button in Tasks, and Dashboard navigation', async () => {
    const { MobileAppShell } = await vi.importActual<{
      MobileAppShell: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileAppShell')

    const mockApi = {
      getBoard: vi.fn(async () => ({ rows: [], warnings: [], lastSyncedAt: 100 })),
      listTriageQueue: vi.fn(async () => []),
      getCalendarCache: vi.fn(async () => ({ events: [], pendingOps: [], calendars: [], defaultCalendarName: 'Work' })),
      listCalendarAutomations: vi.fn(async () => []),
      listProjects: vi.fn(async () => []),
      listTags: vi.fn(async () => []),
      getAgentLaunchOptions: vi.fn(async () => []),
      listMemoryEntriesMeta: vi.fn(async () => []),
      getChiefOfStaffBriefing: vi.fn(async ({ kind }: { kind: string }) => ({
        kind,
        dayBucket: 'fixture-day',
        generatedAt: 100,
        headline: 'Summary ' + kind,
        metrics: { waitingCount: 2, flowEfficiencyPct: 60, pendingMemories: 0, activeConcurrency: 1 },
        topActions: [{ title: 'Long briefing task', reason: 'Awaiting review', targetKey: 'a' }]
      })),
      getQuotaSnapshot: vi.fn(async () => ({
        checkedAt: 100,
        items: [
          { id: 'agent:codex', kind: 'agent', observedAt: null, windowWeek: { usedPct: 68 }, usedPct: 68 },
          { id: 'agent:opencode', kind: 'agent', observedAt: null, usedPct: null, unavailableReason: 'unsupported' }
        ]
      })),
      getTaskChatHistory: vi.fn(async () => []),
      getTaskChatMemoryStatus: vi.fn(async () => null),
      getSettings: vi.fn(async () => ({ llmProviders: [] })),
      getDashboardSnapshot: vi.fn(async () => ({
        range: 'today',
        rangeLabel: '今日',
        prevLabel: '较昨日',
        startAt: 0,
        endAt: 1000,
        generatedAt: 1000,
        summary: {
          prevStartAt: 0,
          prevEndAt: 0,
          targets: {
            taskDelivery: 1,
            taskOnTimePct: 80,
            taskMedianCycleHours: 4,
            cycleInDays: false,
            subtaskDelivery: 3,
            subtaskAvgMin: 30,
            subtaskConcurrencyMin: 1,
            subtaskConcurrencyMax: 3,
            costBudgetUsd: 5
          },
          taskOnTimeDone: 0,
          taskTotalCycleMs: 0,
          subDone: 0,
          subTotalDurMs: 0,
          subActiveCount: 0,
          avgTokensPerSubtask: 0,
          totalCostUsd: 0
        },
        taskKpis: [],
        subtaskKpis: [],
        tokenKpis: [],
        tasks: [],
        subtasks: [],
        agents: [],
        trend: [],
        flow: { aiMs: 0, waitMs: 0, askMs: 0, flowEfficiencyPct: 0, p50HumanLatencyMs: 0, peakAgentConcurrency: 0, lowTurnPassRatePct: 0 },
        tokenBreakdown: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, inputSharePct: 0, outputSharePct: 0, cacheHitPct: 0, cacheSavedUsd: 0, hasEstimated: false },
        automation: { created: 0, missed: 0, failed: 0, pending: 0, successRatePct: null }
      })),
      onBoardUpdated: vi.fn(() => () => {}),
      onTriageUpdated: vi.fn(() => () => {}),
      onCalendarAutomationUpdated: vi.fn(() => () => {}),
      onSessionUpdated: vi.fn(() => () => {}),
      onTaskChatProgress: vi.fn(() => () => {}),
      onTaskChatState: vi.fn(() => () => {}),
      onTaskChatUpdated: vi.fn(() => () => {}),
      onVoiceInputEvent: vi.fn(() => () => {}),
      getTaskChatStates: vi.fn(async () => ({}))
    }
    vi.stubGlobal('api', mockApi)

    const snapshot = {
      status: 'connected',
      activeHost: {
        id: 'h1',
        label: 'desktop-host.local',
        baseUrl: 'http://127.0.0.1:18420',
        deviceId: 'dev-1',
        token: 'tok-1',
        scope: 'operate',
        hostName: 'desktop-host.local',
        platform: 'macos',
        createdAt: 1,
        lastConnectedAt: 1
      },
      hosts: [{ id: 'h1', label: 'desktop-host.local', baseUrl: 'http://127.0.0.1:18420', deviceId: 'dev-1', token: 'tok-1', scope: 'operate', hostName: 'desktop-host.local', platform: 'macos', createdAt: 1, lastConnectedAt: 1 }],
      identity: null,
      lastSyncAt: 1,
      lastEventSeq: 1,
      lastError: null,
      reconnectAttempt: 0,
      networkOnline: true,
      isInsecureHttp: true
    }
    const controller = {
      subscribe: vi.fn(() => () => {}),
      getSnapshot: vi.fn(() => snapshot),
      getActiveHost: vi.fn(() => snapshot.activeHost),
      setConfirmSensitiveHandler: vi.fn(),
      onDeepLink: vi.fn(() => () => {}),
      onResyncRequired: vi.fn(() => () => {}),
      connectActiveHost: vi.fn(),
      api: mockApi
    }

    await act(async () => root.render(createElement(MobileAppShell, { controller })))

    // Bottom nav has C-position Main Chat CTA instead of Quick Create
    expect(host.querySelector('[data-mobile-nav] [data-mobile-main-chat-cta]')).toBeTruthy()
    expect(host.querySelector('[data-mobile-nav] [data-mobile-quick-create]')).toBeNull()
    // Home keeps the mast illustration
    expect(host.querySelector('[data-mast-scene="calcode"]')).toBeTruthy()

    // The home prompt opens the full report, independent of dashboard aggregation.
    expect(host.textContent).not.toContain('Long briefing task')
    await click('[data-mobile-open-briefing]')
    expect(host.querySelector('[data-mobile-cos-briefing]')?.textContent).toContain('Long briefing task')
    expect(host.querySelector('.briefing-list li')?.textContent).toContain('Awaiting review')
    await click('[data-mobile-briefing-chat]')
    expect(host.textContent).toContain('主会话助手')
    const back = () => act(async () => {
      expect((window as unknown as { __calcodeHandleAndroidBack: () => boolean }).__calcodeHandleAndroidBack()).toBe(true)
    })
    await back()
    expect(host.querySelector('.briefing-toggle')?.getAttribute('aria-expanded')).toBe('true')
    await back()
    expect(host.querySelector('[data-mobile-briefing-notice]')).toBeTruthy()

    // Tapping center Main Chat CTA jumps straight into Main Chat and hides bottom nav
    await click('[data-mobile-main-chat-cta]')
    expect(host.querySelector('[data-mobile-nav]')).toBeNull()
    expect(host.textContent).toContain('主会话助手')

    // Android back from Main Chat returns straight to Home with bottom nav restored
    await act(async () => {
      const handled = (window as unknown as { __calcodeHandleAndroidBack?: () => boolean }).__calcodeHandleAndroidBack?.()
      expect(handled).toBe(true)
    })
    expect(host.querySelector('[data-mobile-nav]')).toBeTruthy()

    // Tasks tab exposes relocated quick-create button in its header tools bar and omits masthead
    await click('[data-mobile-nav-tab="tasks"]')
    expect(host.querySelector('[data-mobile-quick-create]')).toBeTruthy()
    expect(host.querySelector('.mast')).toBeNull()

    // Chat list omits masthead and keeps the unread scope pill
    await click('[data-mobile-nav-tab="chat"]')
    expect(host.querySelector('.mast')).toBeNull()
    expect(host.querySelector('.scope-pill')).toBeTruthy()

    // Profile tab omits masthead, opens MobileDashboardView, diagnose jumps to Main Chat, and Back restores Dashboard
    await click('[data-mobile-nav-tab="profile"]')
    expect(host.querySelector('.mast')).toBeNull()
    expect(host.querySelector('[data-mobile-profile-quota]')?.textContent).toContain('68%')
    expect(host.textContent).not.toContain('暂不支持配额')
    await click('[data-mobile-profile-quota]')
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('暂不支持配额')
    await back()
    expect(host.querySelector('[role="dialog"]')).toBeNull()
    await click('[data-mobile-profile-dashboard]')
    expect(host.querySelector('[data-mobile-dashboard]')).toBeTruthy()
    await click('.briefing-toggle[aria-expanded="false"]')
    const period = host.querySelector('select[aria-label="简报类型"]')!
    await act(async () => {
      Object.assign(period, { value: 'weekly' })
      period.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    expect(mockApi.getChiefOfStaffBriefing).toHaveBeenLastCalledWith({ kind: 'weekly' })
    expect(host.textContent).toContain('Summary weekly')
    await click('[data-mobile-briefing-memory]')
    expect(host.querySelector('[role="dialog"]')).toBeTruthy()
    await back()
    await click('.briefing-toggle[aria-expanded="true"]')
    expect(host.querySelector('.briefing-list')).toBeNull()
    expect(host.querySelector('[data-mobile-nav]')).toBeNull()
    await click('[data-mobile-dashboard-diagnose]')
    expect(host.querySelector('[data-mobile-dashboard]')).toBeNull()
    expect(host.textContent).toContain('主会话助手')
    await act(async () => {
      const handled = (window as unknown as { __calcodeHandleAndroidBack?: () => boolean }).__calcodeHandleAndroidBack?.()
      expect(handled).toBe(true)
    })
    expect(host.querySelector('[data-mobile-dashboard]')).toBeTruthy()
    await act(async () => {
      const handled = (window as unknown as { __calcodeHandleAndroidBack?: () => boolean }).__calcodeHandleAndroidBack?.()
      expect(handled).toBe(true)
    })
    expect(host.querySelector('[data-mobile-dashboard]')).toBeNull()
    expect(host.querySelector('[data-mobile-nav]')).toBeTruthy()
  })

  it('guards read-only Main Chat from mounting TriageInboxPanel, consumes unscheduledSheetKey once, and buckets waiting_human as error', async () => {
    const { MobileChatView } = await vi.importActual<{
      MobileChatView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileChatView')
    const { MobileTaskListView } = await vi.importActual<{
      MobileTaskListView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileTaskListView')
    const { emptyFilters } = await vi.importActual<{
      emptyFilters: Record<string, unknown>
    }>('../src/renderer/src/components/mobile/mobile-tasks')

    // 1. waiting_human buckets into 'error' and multiple distinct triage items sharing a rowId are both kept
    const overview = buildHomeOverview(
      rows,
      [
        { itemId: 'item-wh', rowId: '0', taskTitle: 'Blocked Task', tool: 'codex', category: 'waiting_human', canDirectReply: false, reasons: [] },
        { itemId: 'item-rev', rowId: '0', taskTitle: 'Second Item Same Row', tool: 'codex', category: 'answered', canDirectReply: false, reasons: [] }
      ],
      []
    ) as { cards: Array<{ id: string; bucket: string }>; attentionCount: number }
    expect(overview.attentionCount).toBe(2)
    expect(overview.cards.find((c) => c.id === 'triage:item-wh')?.bucket).toBe('error')
    expect(overview.cards.find((c) => c.id === 'triage:item-rev')?.bucket).toBe('review')

    // 2. Read-only Main Chat omits TriageInboxPanel so read-only devices cannot fire operate RPCs
    vi.stubGlobal('api', {
      getTaskChatHistory: vi.fn(async () => []),
      getTaskChatMemoryStatus: vi.fn(async () => null),
      getSettings: vi.fn(async () => ({ llmProviders: [] })),
      getAgentLaunchOptions: vi.fn(async () => []),
      getTaskChatStates: vi.fn(async () => ({})),
      onTaskChatProgress: vi.fn(() => () => {}),
      onTaskChatState: vi.fn(() => () => {}),
      onTaskChatUpdated: vi.fn(() => () => {}),
      onVoiceInputEvent: vi.fn(() => () => {})
    })
    await act(async () =>
      root.render(
        createElement(MobileChatView, {
          mainChat: true,
          onMainChat: vi.fn(),
          tags: [],
          activeTagId: null,
          onSelectTagId: vi.fn(),
          rows,
          triageItems: [
            { ...triage, itemId: 'ro-1', taskTitle: 'ReadOnly Triage', waitingSinceAt: 1, lastMessageTs: 1 }
          ],
          attachedRows: [],
          attachedEvents: [],
          isReadOnly: true,
          selectedSessionRowId: null,
          onSelectSessionRowId: vi.fn(),
          onToggleAttachRow: vi.fn(),
          onRemoveAttachedRow: vi.fn(),
          onRemoveAttachedEvent: vi.fn(),
          onClearChatAttachments: vi.fn(),
          windowStart: 0,
          windowEnd: 1000,
          nowMs: 500,
          onSelectRowById: vi.fn(),
          onOpenCalendarDate: vi.fn(),
          onRefreshTriage: vi.fn(),
          onBoardChanged: vi.fn(),
          onCalendarMutated: vi.fn(),
          onSummaryUpdated: vi.fn(),
          onToast: vi.fn(),
          onTask: vi.fn()
        })
      )
    )
    expect(host.textContent).not.toContain('展开决策卡')
    expect(host.textContent).not.toContain('ReadOnly Triage')

    // 3. openUnscheduledKey calls onConsumeUnscheduled once so remounting does not re-open the sheet
    const onConsumeUnscheduled = vi.fn()
    await act(async () =>
      root.render(
        createElement(MobileTaskListView, {
          rows: [{ ...rows[0], plannedBlocks: [] }],
          events: [],
          nowMs: 100,
          day: 100,
          onDay: vi.fn(),
          view: 'calendar',
          onView: vi.fn(),
          filters: emptyFilters,
          onFilters: vi.fn(),
          openUnscheduledKey: 1,
          onConsumeUnscheduled,
          onSelectRow: vi.fn(),
          onOpenSession: vi.fn(),
          renderAdvanced: () => null
        })
      )
    )
    expect(host.querySelector('[role="dialog"]')).toBeTruthy()
    expect(onConsumeUnscheduled).toHaveBeenCalledTimes(1)
  })
})
