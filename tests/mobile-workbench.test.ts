// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import type { HTMLButtonElement, HTMLDivElement, HTMLTextAreaElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'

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
const { MobileChatView } = await vi.importActual<{
  MobileChatView: ComponentType<Record<string, unknown>>
}>('../src/renderer/src/components/mobile/MobileChatView')
const { MobileTaskListView } = await vi.importActual<{
  MobileTaskListView: ComponentType<Record<string, unknown>>
}>('../src/renderer/src/components/mobile/MobileTaskListView')
const { MobileDashboardView } = await vi.importActual<{
  MobileDashboardView: ComponentType<Record<string, unknown>>
}>('../src/renderer/src/components/mobile/MobileDashboardView')
const { MobileAppShell } = await vi.importActual<{
  MobileAppShell: ComponentType<Record<string, unknown>>
}>('../src/renderer/src/components/mobile/MobileAppShell')
const { emptyFilters } = await vi.importActual<{
  emptyFilters: Record<string, unknown>
}>('../src/renderer/src/components/mobile/mobile-tasks')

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
  const renderChat = (props: Record<string, unknown>, api: Record<string, unknown> = {}) => {
    vi.stubGlobal('api', {
      getTaskChatHistory: vi.fn(async () => []),
      getTaskChatMemoryStatus: vi.fn(async () => null),
      getSettings: vi.fn(async () => ({ llmProviders: [] })),
      getAgentLaunchOptions: vi.fn(async () => []),
      getTaskChatStates: vi.fn(async () => ({})),
      onTaskChatProgress: vi.fn(() => () => {}),
      onTaskChatState: vi.fn(() => () => {}),
      onTaskChatUpdated: vi.fn(() => () => {}),
      onVoiceInputEvent: vi.fn(() => () => {}),
      ...api
    })
    return act(async () => root.render(createElement(MobileChatView, {
      mainChat: false,
      rows: [],
      triageItems: [],
      attachedRows: [],
      attachedEvents: [],
      windowStart: 0,
      windowEnd: 1000,
      nowMs: 500,
      onMainChat: vi.fn(),
      onTask: vi.fn(),
      selectedSessionRowId: null,
      onSelectSessionRowId: vi.fn(),
      onToggleAttachRow: vi.fn(),
      onRemoveAttachedRow: vi.fn(),
      onRemoveAttachedEvent: vi.fn(),
      onClearChatAttachments: vi.fn(),
      onSelectRowById: vi.fn(),
      onOpenCalendarDate: vi.fn(),
      onRefreshTriage: vi.fn(),
      onBoardChanged: vi.fn(),
      onCalendarMutated: vi.fn(),
      onSummaryUpdated: vi.fn(),
      onToast: vi.fn(),
      ...props
    })))
  }
  const workspaceCss = readFileSync('src/renderer/src/components/mobile/mobile-workspace.css', 'utf8')
  const mountStyles = () => {
    const style = window.document.createElement('style')
    style.textContent = workspaceCss
    host.append(style)
    return style
  }
  const css = (selector: string) => window.getComputedStyle(host.querySelector(selector)!)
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
    host.innerHTML = `
      <div class="mw" data-work-view="calendar">
        <div class="tools"><div class="views"><button></button></div></div>
        <div class="slotcard"><button class="mainline"><span class="lines"><b>Task</b></span></button></div>
        <section class="sectionwrap">
          <button class="tableline"><span class="gtitle">Task</span></button>
          <div class="task"><button class="row"><span class="lines"><small>Task</small></span></button></div>
        </section>
        <div class="gtoolbar"><div class="mobile-segments"><button></button></div></div>
      </div>
      <div class="sheet-footer"><div class="sheet-actions"><button></button></div></div>
      <details class="detail-edit" open>
        <div class="mobile-form"><div class="sheet-actions"><button>Save</button></div></div>
      </details>`
    mountStyles()
    for (const selector of ['.views button', '.gtoolbar button', '.mainline', '.sheet-actions button']) {
      expect(parseFloat(css(selector).minHeight)).toBeGreaterThanOrEqual(40)
    }
    for (const title of ['.gtitle', '.slotcard .lines b']) {
      expect(css(title).overflowWrap).toBe('anywhere')
      expect(css(title).getPropertyValue('-webkit-line-clamp')).toBe('')
      expect(css(title).maxHeight).toBe('')
    }
    expect(css('.tableline').display).toBe('grid')
    expect(parseFloat(css('.task .row').gap)).toBeGreaterThanOrEqual(8)
    expect(css('.task .lines small').whiteSpace).toBe('normal')
    expect(css('.sheet-actions').flexWrap).toBe('wrap')
    expect(css('.sheet-actions button').overflowWrap).toBe('anywhere')
    expect(parseFloat(css('.detail-edit .mobile-form').gap)).toBeLessThanOrEqual(8)
    expect(parseFloat(css('.detail-edit .sheet-actions button').minHeight)).toBeGreaterThanOrEqual(44)
  })

  it('lets the expanded decision list shrink above the composer when the Android keyboard opens', () => {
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
      const style = mountStyles()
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

  it('keeps home usage strip, long home titles and touch targets readable', () => {
    host.innerHTML = `
      <div class="mw mobile-home">
        <section class="sectionwrap home-tools"><button class="quota-entry" data-mobile-quota-strip>Usage</button></section>
        <section class="sectionwrap">
          <h2>Queue</h2>
          <div class="item"><span class="lines"><b>Decision</b></span><button class="action"></button></div>
          <div class="inlineactions"><button></button></div>
        </section>
      </div>`
    mountStyles()
    for (const selector of ['[data-mobile-quota-strip]', '.action', '.inlineactions button']) {
      expect(parseFloat(css(selector).minHeight), selector).toBeGreaterThanOrEqual(44)
    }
    expect(css('.item b').whiteSpace).toBe('normal')
    expect(css('.item b').overflowWrap).toBe('anywhere')
    expect(parseFloat(css('.item b').fontWeight)).toBeLessThan(parseFloat(css('h2').fontWeight))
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
      expect(button.textContent).toContain('87.5%')
      expect(button.classList.contains('flex-wrap')).toBe(variant === 'mobile')
      expect(button.querySelector('.truncate') !== null).toBe(variant === 'desktop')
      expect(button.querySelector('progress') !== null).toBe(variant === 'desktop')
      await click('button[aria-expanded="false"]')
      expect(host.querySelector('button[aria-expanded="true"]')).toBeTruthy()
      expect(host.querySelector('progress[aria-label="周"]')?.getAttribute('value')).toBe('87.5')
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
    expect(host.querySelector('.quota-preview[data-high]')?.textContent).toBe('Peak 剩余 17.6%')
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

  it('shows one focused triage decision card at a time and switches via prev/next buttons, filter pills, and horizontal swipe', async () => {
    await mountWorkbench()
    const items = [...rows, ...rows.map((row) => ({ ...row, rowId: 'other-' + row.rowId }))]
    await act(async () =>
      root.render(
        createElement(MobileHomeView, {
          toolbar: createElement('header', null, 'CalCode'),
          overview: buildHomeOverview(items, toTriage(items), []),
          rows: items,
          nowMs: 100,
          onRangeChange: vi.fn()
        })
      )
    )
    expect(host.querySelector('.mobile-home')?.firstElementChild?.tagName).toBe('HEADER')
    expect(host.querySelectorAll('[data-mobile-triage-card]')).toHaveLength(1)
    expect(host.querySelector('[data-mobile-triage-count]')?.textContent).toBe('1/6')
    expect(host.querySelector('.event')).toBeNull()
    expect(host.textContent).not.toContain('今日日程')
    expect(host.textContent).not.toContain('查看全天')
    expect(host.textContent).not.toContain('其余待处理')

    const firstId = host.querySelector('[data-mobile-triage-card]')?.getAttribute('data-mobile-triage-card')
    await click('[data-mobile-triage-next]')
    expect(host.querySelector('[data-mobile-triage-count]')?.textContent).toBe('2/6')
    const secondId = host.querySelector('[data-mobile-triage-card]')?.getAttribute('data-mobile-triage-card')
    expect(secondId).not.toBe(firstId)

    await click('[data-mobile-triage-prev]')
    expect(host.querySelector('[data-mobile-triage-count]')?.textContent).toBe('1/6')
    expect(host.querySelector('[data-mobile-triage-card]')?.getAttribute('data-mobile-triage-card')).toBe(firstId)

    // Swipe left advances to next card; swipe right returns; vertical scroll does not switch
    const swipe = async (dx: number, dy: number) => {
      const cardEl = host.querySelector('[data-mobile-triage-card]')!
      await act(async () => {
        const start = new window.Event('touchstart', { bubbles: true })
        Object.defineProperty(start, 'touches', { value: [{ clientX: 200, clientY: 200 }] })
        cardEl.dispatchEvent(start)
        const move = new window.Event('touchmove', { bubbles: true })
        Object.defineProperty(move, 'touches', { value: [{ clientX: 200 + dx, clientY: 200 + dy }] })
        cardEl.dispatchEvent(move)
        const end = new window.Event('touchend', { bubbles: true })
        Object.defineProperty(end, 'changedTouches', { value: [{ clientX: 200 + dx, clientY: 200 + dy }] })
        cardEl.dispatchEvent(end)
      })
    }
    await swipe(-90, 5)
    expect(host.querySelector('[data-mobile-triage-count]')?.textContent).toBe('2/6')
    await swipe(90, 4)
    expect(host.querySelector('[data-mobile-triage-count]')?.textContent).toBe('1/6')
    await swipe(10, -120)
    expect(host.querySelector('[data-mobile-triage-count]')?.textContent).toBe('1/6')

    // Filter pills narrow to review items and back to all
    await click('[data-mobile-triage-filter="review"]')
    expect(host.querySelector('[data-mobile-triage-count]')?.textContent).toBe('1/2')
    await click('[data-mobile-triage-filter="all"]')
    expect(host.querySelector('[data-mobile-triage-count]')?.textContent).toBe('1/6')
  })

  it('selects triage options or custom reply and keeps the custom draft through undo and failed sends', async () => {
    await mountWorkbench()
    expect(host.querySelectorAll('[data-mobile-triage-card]')).toHaveLength(1)
    expect(host.querySelector('[data-triage-option="A"]')?.getAttribute('aria-checked')).toBe('true')
    const customInput = host.querySelector('[data-triage-custom-input]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(customInput), 'value')!.set!.call(customInput, 'After lunch')
      customInput.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    expect(send).not.toHaveBeenCalled()
    await click('[data-mobile-triage-submit]')
    await click('#undo')
    await expire()
    expect(send).not.toHaveBeenCalled()
    send.mockResolvedValueOnce(false)
    await click('[data-mobile-triage-submit]')
    await expire()
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ itemId: 'item' }), 'After lunch', '自定义指令')
    expect(Reflect.get(host.querySelector('[data-triage-custom-input]')!, 'value')).toBe('After lunch')
    await click('[data-mobile-triage-submit]')
    await expire()
    expect(Reflect.get(host.querySelector('[data-triage-custom-input]')!, 'value')).toBe('')
  })

  it('cancels a delayed action when the prompt or the paired host changes', async () => {
    await mountWorkbench()
    await click('[data-mobile-triage-submit]')
    await act(async () => root.render(createElement(Workbench, { revision: 2 })))
    await expire()
    expect(send).not.toHaveBeenCalled()
    await click('[data-mobile-triage-next]')
    await click('[data-mobile-triage-submit]')
    await act(async () => root.render(createElement(Workbench, { revision: 2, hostId: 'second' })))
    await expire()
    expect(retry).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledTimes(2)
  })

  it('focuses one triage card at a time and dispatches the selected block only', async () => {
    await mountWorkbench()
    await click('[data-mobile-triage-next]')
    expect(host.querySelectorAll('[data-mobile-triage-card]')).toHaveLength(1)
    await click('[data-mobile-triage-submit]')
    expect(retry).not.toHaveBeenCalled()
    await expire()
    expect(retry).toHaveBeenCalledWith('block1')
    await click('[data-mobile-triage-next]')
    await click('[data-mobile-triage-submit]')
    await expire()
    expect(accept).toHaveBeenCalledWith(rows[2], 'block2')
    expect(send).not.toHaveBeenCalled()
  })

  it('opens the dashboard directly from the home status strip without rendering a chief-of-staff briefing notice', async () => {
    const onOpenDashboard = vi.fn()
    await act(async () =>
      root.render(
        createElement(MobileHomeView, {
          hostId: 'one',
          overview: buildHomeOverview([], [], []),
          nowMs: 100,
          onRangeChange: vi.fn(),
          onOpenDashboard
        })
      )
    )
    expect(host.querySelector('[data-mobile-briefing-notice]')).toBeNull()
    expect(host.textContent).not.toContain('幕僚长今日简报')
    await click('[data-mobile-open-dashboard]')
    expect(onOpenDashboard).toHaveBeenCalledTimes(1)
  })

  it('shows estimates, pending plan labels and calendar review windows on mobile without legacy tag chat', async () => {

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
          onOpenDashboard: vi.fn()
        })
      )
    )
    expect(host.querySelector('[data-mobile-briefing-notice]')).toBeNull()
    expect(host.querySelector('[data-mobile-open-dashboard]')).toBeTruthy()
    expect(host.textContent).not.toContain('幕僚长今日简报')
    expect(host.textContent).not.toContain('记忆治理')
    expect(host.querySelector('select[aria-label="简报类型"]')).toBeNull()
    expect(host.textContent).toMatch(/\d+–\d+m/)

    // Mobile Chat no longer renders legacy TagChat ("标签主会话").
    await renderChat({ nowMs: 100, memoryPendingCount: 2, onOpenMemoryGovernance: onOpenMemory })
    expect(host.querySelector('[data-mobile-tag-list]')).toBeNull()
    expect(host.textContent).not.toContain('标签主会话')
  })

  it('transitions MobileAppShell cleanly from unpaired to paired without a React hook-order error', async () => {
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

    // Advanced / 15-min Gantt view is removed; only the clean Gantt table remains
    expect(host.querySelector('[data-mobile-gantt-shortcut="15min"]')).toBeNull()
    await click('button[aria-label="更多筛选条件"]')
    expect(host.textContent).not.toContain('高级甘特图')
    expect(host.textContent).not.toContain('时间网格')
    expect(renderAdvanced).not.toHaveBeenCalled()
    await click('[role="dialog"] button[aria-label="关闭"]')

    // Switching back to tag grouping restores tag headers
    await click('[data-mobile-gantt-group="tag"]')
    expect(groupTitles()).toEqual(['上线前准备', '独立任务'])

    // Switching simple Gantt time axis to hourly renders 24-hour axis (00..23) and day-by-day stepping
    const { hourSpan, localDay } = await vi.importActual<{
      hourSpan: (b: { startAt: number; endAt: number }, start: number, end: number) => { leftPct: number; widthPct: number } | null
      localDay: (ms: number, offset?: number) => number
    }>('../src/renderer/src/components/mobile/mobile-tasks')
    const dayStart = localDay(day)
    const dayEnd = localDay(day, 1)
    expect(hourSpan({ startAt: dayStart + 6 * 3600_000, endAt: dayStart + 12 * 3600_000 }, dayStart, dayEnd)).toEqual({
      leftPct: 25,
      widthPct: 25
    })
    expect(hourSpan({ startAt: dayEnd, endAt: dayEnd + 3600_000 }, dayStart, dayEnd)).toBeNull()

    const onDayChange = vi.fn()
    await act(async () =>
      root.render(
        createElement(MobileTaskListView, {
          rows: ganttRows,
          events: [],
          nowMs: day,
          day,
          onDay: onDayChange,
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
    expect(host.querySelector('[data-mobile-gantt-scale]')?.getAttribute('data-mobile-gantt-scale')).toBe('day')
    await click('[data-mobile-gantt-scale-btn="hour"]')
    expect(host.querySelector('[data-mobile-gantt-scale]')?.getAttribute('data-mobile-gantt-scale')).toBe('hour')
    expect(host.querySelectorAll('.gantt-hour-scroll .hourpick')).toHaveLength(24)
    expect(host.querySelectorAll('.gantt-hour-scroll .spanbar.is-hour').length).toBeGreaterThanOrEqual(2)
    mountStyles()
    expect(css('.gantt-hour-scroll div.tableline.is-hour > .axis.is-hour').display).toBe('grid')
    expect(css('.gantt-hour-scroll button.tableline.is-hour > .axis.is-hour').display).toBe('block')
    await click('button[aria-label="后一天"]')
    expect(onDayChange).toHaveBeenCalledWith(localDay(day, 1))
    await click('button[aria-label="前一天"]')
    expect(onDayChange).toHaveBeenCalledWith(localDay(day, -1))
    await click('[data-mobile-gantt-scale-btn="day"]')
    expect(host.querySelector('[data-mobile-gantt-scale]')?.getAttribute('data-mobile-gantt-scale')).toBe('day')

    // Calendar view still retains the Time Grid toggle in the filter sheet
    await act(async () =>
      root.render(
        createElement(MobileTaskListView, {
          rows: ganttRows,
          events: [],
          nowMs: day,
          day,
          onDay: vi.fn(),
          view: 'calendar',
          onView: vi.fn(),
          filters: emptyFilters,
          onFilters: vi.fn(),
          onSelectRow: vi.fn(),
          onOpenSession: vi.fn(),
          renderAdvanced
        })
      )
    )
    await click('button[aria-label="更多筛选条件"]')
    expect(host.textContent).toContain('时间网格')
    const gridBtn = Array.from(host.querySelectorAll('button.pick')).find((b) =>
      b.textContent?.includes('时间网格')
    ) as HTMLButtonElement | undefined
    await act(async () => gridBtn?.click())
    expect(renderAdvanced).toHaveBeenCalledTimes(1)
  })

  it('shows dictation errors outside mobile chat history and preserves the draft for a retry', async () => {
    type Voice = { type: string; text?: string; error?: string }
    let emit: (event: Voice) => void = () => {}
    const toast = vi.fn()
    const sendMessage = vi.fn()
    vi.stubGlobal('__calcodeRemoteController', {})
    await renderChat({ mainChat: true, onToast: toast }, {
      onVoiceInputEvent: (listener: typeof emit) => {
        emit = listener
        return () => {}
      },
      startVoiceInput: vi.fn(async () => ({ ok: true })),
      sendTaskChatMessage: sendMessage
    })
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
    await renderChat({
      mainChat: true,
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
      ]
    })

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

  it('shows loading status and error alerts in MobileDashboardView without a chief-of-staff briefing block', async () => {
    let reject!: (error: Error) => void
    const pending = new Promise((_, rejectRequest) => { reject = rejectRequest })
    vi.stubGlobal('api', { getDashboardSnapshot: vi.fn(() => pending) })
    await act(async () => root.render(createElement(MobileDashboardView, {
      onBack: vi.fn()
    })))
    expect(host.querySelector('[role="status"]')).toBeTruthy()
    expect(host.querySelector('[data-mobile-cos-briefing]')).toBeNull()
    await act(async () => reject(new Error('Metrics unavailable')))
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Metrics unavailable')
    expect(host.querySelector('[data-mobile-cos-briefing]')).toBeNull()
  })

  it('renders MobileDashboardView metrics, switches periods/dimensions, diagnoses via Main Chat, and retries errors', async () => {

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

  function connectedWorkspace() {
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
      onTaskChatState: vi.fn((_listener: (thread: string, state: string) => void) => () => {}),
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

    return { controller, mockApi }
  }

  it('shows standalone calendar drafts alongside a simultaneous agent task after a main chat turn', async ({ onTestFinished }) => {
    const at = (hour: number) => new Date(2027, 0, 2, hour).getTime()
    const now = vi.spyOn(Date, 'now').mockReturnValue(at(12))
    onTestFinished(() => now.mockRestore())
    const db = new AppCacheDb(':memory:')
    onTestFinished(() => db.close())
    const draft = (title: string, start: number, end: number) =>
      db.createLocalCalendarEvent({ title, startAt: at(start), endAt: at(end) })
    draft('看卷子', 14, 15)
    draft('沟通卷子的事情', 18, 19)
    expect(db.listAllTasks()).toHaveLength(0)

    const { controller, mockApi } = connectedWorkspace()
    const block = db.createLocalCalendarEvent({
      title: 'Cached title', projectName: 'Work', startAt: at(16), endAt: at(18)
    })
    const agent = { ...rows[2], taskTitle: 'Agent review', tool: 'codex', plannedBlocks: [block] }
    const getCalendarCache = vi.fn(async () => JSON.parse(JSON.stringify(db.getLocalCalendarCache())))
    Object.assign(mockApi, {
      getCalendarCache,
      getBoard: async () => ({ rows: [agent] }),
      listCalendarEvents: async () => ({ ok: false }),
      inspectSubtaskDelivery: async () => null
    })
    await act(async () => root.render(createElement(MobileAppShell, { controller })))
    await click('[data-mobile-nav-tab="tasks"]')
    const titles = () => Array.from(host.querySelectorAll('.schedule .mainline b'), b => b.textContent)
    expect(titles()).toEqual(['看卷子', 'Agent review', '沟通卷子的事情'])
    await click('.slot:first-child .mainline')
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('看卷子')
    await click('[role="dialog"] [aria-label="关闭"]')

    const added = draft('确认卷子的事情', 16, 18)
    expect(added).toMatchObject({ projectName: null, calendarName: '' })
    expect(db.getCalendarAutomation(added.eventId)).toBeNull()
    const notify = (state: string) => act(async () => {
      for (const [listener] of mockApi.onTaskChatState.mock.calls) listener('main', state)
      await vi.advanceTimersByTimeAsync(200)
    })
    getCalendarCache.mockClear()
    await notify('streaming')
    expect(getCalendarCache).not.toHaveBeenCalled()
    await notify('answered')
    expect(getCalendarCache).toHaveBeenCalledTimes(1)
    expect(titles()).toEqual(['看卷子', 'Agent review', added.title, '沟通卷子的事情'])
    expect(host.querySelector('.dayline .count')?.textContent).toContain('4')

    const titlesBeforeGrid = titles()
    await click('button[aria-label="更多筛选条件"]')
    const grid = Array.from(host.querySelectorAll<HTMLButtonElement>('button.pick')).find(b =>
      b.textContent?.includes('时间网格'))
    await act(async () => grid!.click())
    const card = (title: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${title} 16:00–18:00"]`)!
    expect(card(added.title).style.left).not.toBe(card('Agent review').style.left)
    for (const title of titlesBeforeGrid) expect(host.textContent).toContain(title)

    db.deleteLocalCalendarEvent({ eventId: added.eventId })
    await notify('answered')
    expect(card(added.title)).toBeNull()
    expect(card('Agent review')).toBeTruthy()
  })

  it('filters standalone events without reviving hidden tasks or adding Gantt rows', async () => {
    const day = new Date(2027, 0, 2).getTime()
    const event = {
      eventId: 'meeting', title: 'Meeting', projectName: null, calendarName: '',
      startAt: day, endAt: day + 3600_000
    }
    const done = { ...event, eventId: 'done', title: 'Hidden task' }
    const render = async (filters = {}, view = 'calendar') => {
      await act(async () => root.render(createElement(MobileTaskListView, {
        day, nowMs: day, view, filters: { ...emptyFilters, ...filters },
        rows: [{ ...rows[0], status: 'completed', taskTitle: done.title, plannedBlocks: [done] }],
        events: [event, done]
      })))
      return Array.from(host.querySelectorAll('.mainline b, .gtitle'), b => b.textContent)
    }
    expect(await render()).toEqual(['Meeting'])
    expect(await render({ project: '未分组', query: 'meet' })).toEqual(['Meeting'])
    for (const filters of [{ query: 'other' }, { project: 'Work' }, { tag: 'Work' }, { priority: 'P1' }]) {
      expect(await render(filters)).toEqual([])
    }
    expect(await render({ statuses: ['completed'] })).toEqual(['Hidden task'])
    expect(await render({}, 'gantt')).toEqual([])
  })

  it('uses Scheme A bottom nav with C-position Main Chat CTA, relocated New Task button in Tasks, and Dashboard navigation', async () => {
    const { controller } = connectedWorkspace()
    await act(async () => root.render(createElement(MobileAppShell, { controller })))

    // Bottom nav has C-position Main Chat CTA and replaces Sessions tab with Dashboard tab
    expect(host.querySelector('[data-mobile-nav] [data-mobile-main-chat-cta]')).toBeTruthy()
    expect(host.querySelector('[data-mobile-nav] [data-mobile-quick-create]')).toBeNull()
    expect(host.querySelector('[data-mobile-nav-tab="chat"]')).toBeNull()
    expect(host.querySelector('[data-mobile-nav-tab="dashboard"]')?.textContent).toContain('效能')
    // Home keeps the mast illustration
    expect(host.querySelector('[data-mast-scene="calcode"]')).toBeTruthy()

    // The home status strip opens the Dashboard tab directly without Chief-of-Staff briefing chrome.
    const back = () => act(async () => {
      expect((window as unknown as { __calcodeHandleAndroidBack: () => boolean }).__calcodeHandleAndroidBack()).toBe(true)
    })
    expect(host.querySelector('[data-mobile-briefing-notice]')).toBeNull()
    await click('[data-mobile-open-dashboard]')
    expect(host.querySelector('[data-mobile-nav]')).toBeTruthy()
    expect(host.querySelector('[data-mobile-nav-tab="dashboard"]')?.getAttribute('aria-current')).toBe('page')
    expect(host.querySelector('[data-mobile-cos-briefing]')).toBeNull()
    expect(host.querySelector('[data-mobile-dashboard-review]')).toBeTruthy()
    await back()
    expect(host.querySelector('[data-mobile-open-dashboard]')).toBeTruthy()

    // Tapping center Main Chat CTA jumps straight into Main Chat and hides bottom nav
    await click('[data-mobile-main-chat-cta]')
    expect(host.querySelector('[data-mobile-nav]')).toBeNull()
    expect(host.textContent).toContain('主会话助手')

    // Android back from Main Chat returns straight to Home with bottom nav restored
    await back()
    expect(host.querySelector('[data-mobile-nav]')).toBeTruthy()

    // Home exposes quota strip sheet cleanly
    expect(host.querySelector('[data-mobile-quota-strip]')?.textContent).toContain('32%')
    expect(host.textContent).not.toContain('暂不支持配额')
    await click('[data-mobile-quota-strip]')
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain('暂不支持配额')
    await back()
    expect(host.querySelector('[role="dialog"]')).toBeNull()

    // Tasks tab exposes relocated quick-create button in its header tools bar and omits masthead
    await click('[data-mobile-nav-tab="tasks"]')
    expect(host.querySelector('[data-mobile-quick-create]')).toBeTruthy()
    expect(host.querySelector('.mast')).toBeNull()

    // Profile tab omits masthead and drops duplicate Dashboard & Usage entries
    await click('[data-mobile-nav-tab="profile"]')
    expect(host.querySelector('.mast')).toBeNull()
    expect(host.querySelector('[data-mobile-profile-dashboard]')).toBeNull()
    expect(host.querySelector('[data-mobile-profile-quota]')).toBeNull()

    // Dashboard bottom tab renders MobileDashboardView directly, diagnose jumps to Main Chat, and Back restores Dashboard tab
    await click('[data-mobile-nav-tab="dashboard"]')
    expect(host.querySelector('.mast')).toBeNull()
    expect(host.querySelector('[data-mobile-dashboard]')).toBeTruthy()
    expect(host.querySelector('[data-mobile-cos-briefing]')).toBeNull()
    expect(host.querySelector('[data-mobile-nav-tab="dashboard"]')?.getAttribute('aria-current')).toBe('page')
    await click('[data-mobile-dashboard-diagnose]')
    expect(host.querySelector('[data-mobile-dashboard]')).toBeNull()
    expect(host.querySelector('[data-mobile-nav]')).toBeNull()
    expect(host.textContent).toContain('主会话助手')
    await back()
    expect(host.querySelector('[data-mobile-dashboard]')).toBeTruthy()
    expect(host.querySelector('[data-mobile-nav]')).toBeTruthy()
    await back()
    expect(host.querySelector('[data-mobile-dashboard]')).toBeNull()
    expect(host.querySelector('[data-mobile-nav-tab="home"]')?.getAttribute('aria-current')).toBe('page')
  })

  it('guards read-only Main Chat from mounting TriageInboxPanel, consumes unscheduledSheetKey once, and buckets waiting_human as error', async () => {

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
    await renderChat({
      mainChat: true,
      rows,
      isReadOnly: true,
      triageItems: [
        { ...triage, itemId: 'ro-1', taskTitle: 'ReadOnly Triage', waitingSinceAt: 1, lastMessageTs: 1 }
      ]
    })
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

  it('distinguishes unlinked tasks from running tasks, hides desktop model-picker controls on mobile, and surfaces Android keystore fallback', async () => {
    const { taskStyles } = await vi.importActual<{
      taskStyles: Record<string, { tone: string }>
    }>('../src/renderer/src/components/mobile/mobile-tasks')
    expect(taskStyles.unlinked.tone).not.toBe(taskStyles.answering.tone)

    const { LlmModelPickerPopover } = await vi.importActual<{
      LlmModelPickerPopover: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/LlmModelPickerPopover')
    const { MobileProfileView } = await vi.importActual<{
      MobileProfileView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileProfileView')

    // 1. Model picker shows loading placeholder while agents are loading, and hides add-provider CTA in mobile mode
    await act(async () =>
      root.render(
        createElement(LlmModelPickerPopover, {
          providers: [],
          agentOptions: [],
          selectedProviderId: '',
          selectedModel: '',
          loading: true,
          hideAddProvider: true,
          onSelect: vi.fn(),
          onAddProvider: vi.fn()
        })
      )
    )
    expect(host.textContent).toContain('加载中…')
    expect(host.textContent).not.toContain('添加 AI 提供商')

    await act(async () =>
      root.render(
        createElement(LlmModelPickerPopover, {
          providers: [],
          agentOptions: [{ tool: 'codex', label: 'Codex', enabled: true, detected: true, defaultModel: 'gpt-5', models: ['gpt-5'] }],
          selectedProviderId: 'agent:codex',
          selectedModel: 'gpt-5',
          hideAddProvider: true,
          onSelect: vi.fn(),
          onAddProvider: vi.fn()
        })
      )
    )
    await act(async () => {
      host.querySelector('button')?.click()
    })
    expect(window.document.body.querySelector('[data-model-picker-popover]')?.textContent).not.toContain('添加新提供商')
    expect(window.document.body.querySelector('[data-model-picker-popover]')?.textContent).not.toContain('↑↓ 导航')

    // 2. Profile security sheet surfaces Android Keystore fallback status
    vi.stubGlobal('AndroidCalCodeBridge', { isSecureStorageEncrypted: () => false })
    await act(async () =>
      root.render(
        createElement(MobileProfileView, {
          controller: {
            connectActiveHost: vi.fn(),
            updateHostLabelOrUrl: vi.fn(),
            unbindHost: vi.fn()
          },
          snapshot: {
            status: 'connected',
            activeHost: {
              id: 'h1',
              label: 'MacBook',
              baseUrl: 'https://calcode.example.com',
              deviceId: 'd1',
              token: 't1',
              scope: 'operate',
              hostName: 'MacBook',
              platform: 'macos',
              createdAt: 1,
              lastConnectedAt: 1
            },
            hosts: [],
            identity: null,
            lastSyncAt: 1,
            lastEventSeq: 1,
            lastError: null,
            reconnectAttempt: 0,
            networkOnline: true,
            isInsecureHttp: false
          },
          onOpenPairFlow: vi.fn(),
          onToast: vi.fn()
        })
      )
    )
    const securityBtn = Array.from(host.querySelectorAll('button.pref')).find((b) =>
      b.textContent?.includes('连接安全')
    ) as HTMLButtonElement | undefined
    await act(async () => securityBtn?.click())
    expect(window.document.body.textContent).toContain('当前设备密钥库不可用，凭证已降级为应用私有存储')
  })

  it('shows explicit loading states while connecting, loading tasks, fetching main chat history, and loading task sessions', async () => {
    // 1. MobileAppShell connecting state shows connecting banner + progress bar + skeleton instead of offline error
    const connectingApi = {
      onBoardUpdated: vi.fn(() => () => {}),
      onTriageUpdated: vi.fn(() => () => {}),
      onCalendarAutomationUpdated: vi.fn(() => () => {}),
      onSessionUpdated: vi.fn(() => () => {})
    }
    vi.stubGlobal('api', connectingApi)
    const connectingSnapshot = {
      status: 'connecting',
      activeHost: {
        id: 'h1',
        label: 'MacBook.local',
        baseUrl: 'http://127.0.0.1:18420',
        deviceId: 'dev-1',
        token: 'tok-1',
        scope: 'operate',
        hostName: 'MacBook.local',
        platform: 'macos',
        createdAt: 1,
        lastConnectedAt: 1
      },
      hosts: [{ id: 'h1', label: 'MacBook.local', baseUrl: 'http://127.0.0.1:18420', deviceId: 'dev-1', token: 'tok-1', scope: 'operate', hostName: 'MacBook.local', platform: 'macos', createdAt: 1, lastConnectedAt: 1 }],
      identity: null,
      lastSyncAt: null,
      lastEventSeq: 0,
      lastError: null,
      reconnectAttempt: 0,
      networkOnline: true,
      isInsecureHttp: true
    }
    await act(async () =>
      root.render(
        createElement(MobileAppShell, {
          controller: {
            subscribe: vi.fn(() => () => {}),
            getSnapshot: vi.fn(() => connectingSnapshot),
            getActiveHost: vi.fn(() => connectingSnapshot.activeHost),
            setConfirmSensitiveHandler: vi.fn(),
            onDeepLink: vi.fn(() => () => {}),
            onResyncRequired: vi.fn(() => () => {}),
            connectActiveHost: vi.fn(),
            api: connectingApi
          }
        })
      )
    )
    expect(host.textContent).toContain('正在连接电脑…')
    expect(host.textContent).not.toContain('电脑离线或网络不可达')
    expect(host.querySelector('[data-mobile-loading-bar]')).toBeTruthy()
    expect(host.textContent).toContain('加载中…')

    // 2. MobileTaskListView shows loading skeleton instead of empty state while rows are loading
    await act(async () =>
      root.render(
        createElement(MobileTaskListView, {
          rows: [],
          events: [],
          nowMs: 100,
          day: 100,
          onDay: vi.fn(),
          view: 'calendar',
          onView: vi.fn(),
          filters: emptyFilters,
          onFilters: vi.fn(),
          isLoading: true,
          onSelectRow: vi.fn(),
          onOpenSession: vi.fn(),
          renderAdvanced: () => null
        })
      )
    )
    expect(host.querySelector('[data-mobile-tasks-loading]')).toBeTruthy()
    expect(host.textContent).not.toContain('没有符合筛选条件的任务')

    // 3. Main Chat shows loading spinner while chat history request is pending instead of flashing empty state
    let resolveHistory!: (items: unknown[]) => void
    const pendingHistory = new Promise<unknown[]>((resolve) => {
      resolveHistory = resolve
    })
    await renderChat(
      { mainChat: true },
      { getTaskChatHistory: vi.fn(() => pendingHistory) }
    )
    expect(host.querySelector('[data-chat-history-loading]')).toBeTruthy()
    expect(host.textContent).toContain('加载中…')
    await act(async () => {
      resolveHistory([])
      await pendingHistory
    })
    expect(host.querySelector('[data-chat-history-loading]')).toBeNull()

    // 4. Task sub-session shows loading card instead of "no turns found" while getSessionDetail is pending
    const pendingDetail = new Promise(() => {})
    await renderChat(
      {
        mainChat: false,
        selectedSessionRowId: 's-loading',
        rows: [
          {
            ...rows[0],
            rowId: 's-loading',
            sessionId: 'sess-pending',
            tool: 'codex',
            turns: []
          }
        ]
      },
      {
        getSessionDetail: vi.fn(() => pendingDetail),
        getSessionLiveState: vi.fn(async () => null),
        onSessionUpdated: vi.fn(() => () => {}),
        onSessionStreamEvent: vi.fn(() => () => {}),
        listTagSharedFiles: vi.fn(async () => ({ dirPath: '', files: [] }))
      }
    )
    expect(host.querySelector('[data-session-detail-loading]')).toBeTruthy()
    expect(host.textContent).not.toContain('暂未解析到该会话的问答轮次记录')
  })

  it('clears a failed main history read when the next chat update succeeds', async () => {
    let refresh!: () => void
    const getTaskChatHistory = vi.fn().mockRejectedValueOnce(new Error('Rate limit exceeded'))
      .mockResolvedValueOnce([{ id: 'reply', role: 'assistant', content: '已恢复', createdAt: 100 }])
    await renderChat({ mainChat: true }, {
      getTaskChatHistory,
      onTaskChatUpdated: (listener: () => void) => {
        refresh = listener
        return () => {}
      }
    })
    expect(host.textContent).toContain('暂时无法读取历史消息')
    await act(async () => refresh())
    expect(host.textContent).toContain('已恢复')
    expect(host.textContent).not.toContain('暂时无法读取历史消息')
  })

  it('supports Android notification settings controls, decision deep-link focus, and GPT-style mobile composer input', async () => {
    const { MobileProfileView } = await vi.importActual<{
      MobileProfileView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileProfileView')
    const { TaskChatComposer } = await vi.importActual<{
      TaskChatComposer: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/TaskChatComposer')
    const { SessionDetailComposer } = await vi.importActual<{
      SessionDetailComposer: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/SessionDetailComposer')
    const { appendVoiceSegment } = await vi.importActual<{
      appendVoiceSegment: (base: string, spoken: string) => string
    }>('../src/renderer/src/hooks/useVoiceDictation')

    expect(appendVoiceSegment('你好', '世界')).toBe('你好 世界')
    expect(appendVoiceSegment('hello', 'world')).toBe('hello world')

    // 1. MobileProfileView notification settings panel & toggles
    const setNotificationEnabled = vi.fn(() =>
      JSON.stringify({
        supported: true,
        sdkInt: 34,
        requiresRuntimePermission: true,
        permissionGranted: true,
        canRequestPermission: true,
        enabled: true,
        backgroundMonitorEnabled: true,
        serviceRunning: true
      })
    )
    const setBackgroundMonitorEnabled = vi.fn(() =>
      JSON.stringify({
        supported: true,
        sdkInt: 34,
        requiresRuntimePermission: true,
        permissionGranted: true,
        canRequestPermission: true,
        enabled: true,
        backgroundMonitorEnabled: false,
        serviceRunning: false
      })
    )
    vi.stubGlobal('AndroidCalCodeBridge', {
      isSecureStorageEncrypted: () => true,
      getNotificationSettings: () =>
        JSON.stringify({
          supported: true,
          sdkInt: 34,
          requiresRuntimePermission: true,
          permissionGranted: true,
          canRequestPermission: true,
          enabled: false,
          backgroundMonitorEnabled: true,
          serviceRunning: false
        }),
      setNotificationEnabled,
      setBackgroundMonitorEnabled
    })
    await act(async () =>
      root.render(
        createElement(MobileProfileView, {
          controller: {
            connectActiveHost: vi.fn(),
            updateHostLabelOrUrl: vi.fn(),
            unbindHost: vi.fn()
          },
          snapshot: {
            status: 'connected',
            activeHost: {
              id: 'h1',
              label: 'MacBook',
              baseUrl: 'https://calcode.example.com',
              deviceId: 'd1',
              token: 't1',
              scope: 'operate',
              hostName: 'MacBook',
              platform: 'macos',
              createdAt: 1,
              lastConnectedAt: 1
            },
            hosts: [],
            identity: null,
            lastSyncAt: 1,
            lastEventSeq: 1,
            lastError: null,
            reconnectAttempt: 0,
            networkOnline: true,
            isInsecureHttp: false
          },
          notificationSettings: {
            supported: true,
            sdkInt: 34,
            requiresRuntimePermission: true,
            permissionGranted: true,
            canRequestPermission: true,
            enabled: false,
            backgroundMonitorEnabled: true,
            serviceRunning: false
          },
          onOpenPairFlow: vi.fn(),
          onToast: vi.fn()
        })
      )
    )
    const notifBtn = Array.from(host.querySelectorAll('button.pref')).find((b) =>
      b.textContent?.includes('待决策通知')
    ) as HTMLButtonElement | undefined
    expect(notifBtn).toBeTruthy()
    await act(async () => notifBtn?.click())
    const toggleBtn = window.document.body.querySelector(
      'button[role="switch"][aria-label="待决策系统通知"]'
    ) as HTMLButtonElement | null
    expect(toggleBtn).toBeTruthy()
    await act(async () => toggleBtn?.click())
    expect(setNotificationEnabled).toHaveBeenCalledWith(true)

    // 2. MobileHomeView jumps to the target decision card from notification deep link even under another filter
    const twoCards = toTriage(rows.slice(0, 2))
    const onConsumeTriageFocus = vi.fn()
    await act(async () =>
      root.render(
        createElement(MobileHomeView, {
          rows: rows.slice(0, 2),
          progressFilter: null,
          setProgressFilter: vi.fn(),
          onRangeChange: vi.fn(),
          onOpenDay: vi.fn(),
          overview: buildHomeOverview(rows.slice(0, 2), twoCards, []),
          isLoading: false,
          isReadOnly: false,
          nowMs: 1000,
          onOpenSession: vi.fn(),
          onOpenTaskDetail: vi.fn(),
          pendingAction: false,
          deferAction: vi.fn(async (_c, _m, run) => await run()),
          onQuickReplyTriage: send,
          onRetryTask: retry,
          onStopTask: vi.fn(),
          onAcceptTask: accept,
          focusTriageTarget: { cardId: 'triage:item-1', itemId: 'item-1', nonce: 1 },
          onConsumeTriageFocus,
          onToast: notify
        })
      )
    )
    expect(host.querySelector('[data-mobile-triage-card="triage:item-1"]')).toBeTruthy()
    expect(onConsumeTriageFocus).toHaveBeenCalled()

    // 3. GPT-style mobile composer: Enter inserts newline instead of sending; continuous voice stays listening across commits
    let voiceListener: ((ev: { type: string; text?: string }) => void) | null = null
    const startVoiceInput = vi.fn(async () => {
      voiceListener?.({ type: 'ready' })
      return { ok: true }
    })
    const stopVoiceInput = vi.fn(async () => {
      voiceListener?.({ type: 'stopped' })
      return { ok: true }
    })
    vi.stubGlobal('__calcodeRemoteController', {})
    vi.stubGlobal('api', {
      startVoiceInput,
      stopVoiceInput,
      onVoiceInputEvent: vi.fn((cb: (ev: { type: string; text?: string }) => void) => {
        voiceListener = cb
        return () => {
          voiceListener = null
        }
      })
    })

    const onSendComposer = vi.fn()
    await act(async () =>
      root.render(
        createElement(TaskChatComposer, {
          visible: true,
          sending: false,
          rows: [],
          attachedRows: [],
          attachedEvents: [],
          maxAttachments: 6,
          repeatedTitles: new Set(),
          stagedImages: [],
          llmProviders: [],
          agentOptions: [],
          selectedProviderId: '',
          apiModel: '',
          apiEffort: 'medium',
          memoryStatus: null,
          locale: 'zh-CN',
          onSelectModel: vi.fn(),
          onSelectEffort: vi.fn(),
          onOpenSettings: vi.fn(),
          onSendComposer,
          onEnqueueComposer: vi.fn(),
          onCancel: vi.fn(),
          onOpenMemoryModal: vi.fn(),
          onPickImages: vi.fn(),
          onIngestFiles: vi.fn(),
          onReadClipboardImages: vi.fn(async () => false),
          onRemoveStagedImage: vi.fn(),
          onOpenImage: vi.fn(),
          getPreviousUserMessage: () => null,
          onError: vi.fn()
        })
      )
    )
    const textarea = host.querySelector('textarea[aria-label="主会话消息"]') as HTMLTextAreaElement
    expect(textarea.getAttribute('enterkeyhint')).toBe('enter')
    // Option A mobile capsule hides redundant normal scope banner and exposes '+' action menu
    expect(host.querySelector('[data-mobile-gpt-composer="true"]')).toBeTruthy()
    expect(host.querySelector('[data-composer-scope-banner="normal"]')).toBeNull()
    const plusBtn = host.querySelector('button[data-mobile-composer-plus]') as HTMLButtonElement
    expect(plusBtn).toBeTruthy()
    await act(async () => plusBtn.click())
    const plusMenu = host.querySelector('[data-mobile-composer-plus-menu]')
    expect(plusMenu?.textContent).toContain('指定任务')
    expect(plusMenu?.textContent).toContain('添加图片')
    expect(plusMenu?.textContent).toContain('记忆')
    await act(async () => plusBtn.click())

    await act(async () => {
      textarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onSendComposer).not.toHaveBeenCalled()

    const micBtn = host.querySelector('button[aria-label="语音输入"]') as HTMLButtonElement
    await act(async () => textarea.blur())
    expect(window.document.activeElement).not.toBe(textarea)
    let activeElAtVoiceStart: Element | null = null
    startVoiceInput.mockImplementationOnce(async () => {
      activeElAtVoiceStart = window.document.activeElement
      return { ok: true }
    })
    await act(async () => micBtn.click())
    expect(startVoiceInput).toHaveBeenCalledWith('zh-CN', { continuous: true })
    expect(activeElAtVoiceStart).toBe(textarea)
    // Simulate permission prompt stealing focus before recognizer reports ready
    await act(async () => textarea.blur())
    expect(window.document.activeElement).not.toBe(textarea)
    await act(async () => voiceListener?.({ type: 'ready' }))
    expect(window.document.activeElement).toBe(textarea)
    // Option A renders dedicated ChatGPT voice dictation bar with waveform, cancel, confirm, and send
    expect(host.querySelector('[data-mobile-voice-bar][data-voice-state="listening"]')).toBeTruthy()
    await act(async () => voiceListener?.({ type: 'rms', level: 0.85 } as unknown as { type: string; text?: string }))
    await act(async () => voiceListener?.({ type: 'commit', text: '第一句' }))
    await act(async () => voiceListener?.({ type: 'partial', text: '第二句' }))
    expect(textarea.value).toBe('第一句 第二句')
    // Must stay listening continuously after commit
    expect(host.querySelector('[data-mobile-voice-bar][data-voice-state="listening"]')).toBeTruthy()
    // Clicking Cancel (✕) restores pre-voice draft and exits listening bar
    const cancelVoiceBtn = host.querySelector('button[data-mobile-voice-cancel]') as HTMLButtonElement
    await act(async () => cancelVoiceBtn.click())
    expect(textarea.value).toBe('')
    expect(host.querySelector('[data-mobile-voice-bar]')).toBeNull()

    // Restart mic, speak, and click Send directly from the voice bar
    const micBtnAgain = host.querySelector('button[aria-label="语音输入"]') as HTMLButtonElement
    await act(async () => micBtnAgain.click())
    await act(async () => voiceListener?.({ type: 'commit', text: '直接发送' }))
    const sendBtn = host.querySelector('button[aria-label="发送消息"]') as HTMLButtonElement
    await act(async () => sendBtn.click())
    expect(stopVoiceInput).toHaveBeenCalled()
    expect(onSendComposer).toHaveBeenCalledTimes(1)

    // 4. SessionDetailComposer also disables Enter-to-send in mobile mode and uses continuous dictation
    const onSessionSend = vi.fn()
    await act(async () =>
      root.render(
        createElement(SessionDetailComposer, {
          visible: true,
          tool: 'codex',
          draftKey: 'd1',
          drafts: new Map(),
          cliLabel: 'Codex',
          agyDesktopSession: false,
          supportsDirectChat: true,
          canStopSession: false,
          cancelling: false,
          isExternalAnswering: false,
          stagedImages: [],
          chatError: null,
          chatNotice: null,
          retryPrompt: null,
          onSend: onSessionSend,
          onEnqueue: vi.fn(),
          onCancel: vi.fn(),
          onPickImages: vi.fn(),
          onIngestFiles: vi.fn(),
          onReadClipboardImages: vi.fn(async () => false),
          onRemoveStagedImage: vi.fn(),
          onOpenImage: vi.fn(),
          onError: vi.fn(),
          onDismissError: vi.fn(),
          onDismissNotice: vi.fn(),
          getPreviousUserPrompt: () => null
        })
      )
    )
    const sessionTextarea = host.querySelector('textarea[aria-label="继续当前任务会话"]') as HTMLTextAreaElement
    expect(sessionTextarea.getAttribute('enterkeyhint')).toBe('enter')
    await act(async () => {
      sessionTextarea.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    expect(onSessionSend).not.toHaveBeenCalled()
    const sessionMicBtn = host.querySelector('button[aria-label="语音输入"]') as HTMLButtonElement
    await act(async () => sessionTextarea.blur())
    expect(window.document.activeElement).not.toBe(sessionTextarea)
    let sessionActiveElAtVoiceStart: Element | null = null
    startVoiceInput.mockImplementationOnce(async () => {
      sessionActiveElAtVoiceStart = window.document.activeElement
      return { ok: true }
    })
    await act(async () => sessionMicBtn.click())
    expect(startVoiceInput).toHaveBeenLastCalledWith('zh-CN', { continuous: true })
    expect(sessionActiveElAtVoiceStart).toBe(sessionTextarea)
    await act(async () => sessionTextarea.blur())
    await act(async () => voiceListener?.({ type: 'ready' }))
    expect(window.document.activeElement).toBe(sessionTextarea)
  })
})
