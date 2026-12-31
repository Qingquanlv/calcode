// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLElement, HTMLInputElement, HTMLSelectElement, HTMLTextAreaElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import { computeCalendarRange } from '../src/renderer/src/utils/calendar-range'
import { ALL_TOOL_VALUES, DEFAULT_STATUS_VALUES } from '../src/renderer/src/utils/task-filters'

declare const window: Window
const { document, KeyboardEvent, MouseEvent } = window
const nowMs = new Date(2026, 11, 24, 13, 36).getTime()
const project = { id: 'demo', name: 'Demo', rootPath: '/workspace/demo' }
let root: Root

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLanguagePreference('zh-CN')
  root = createRoot(document.body.appendChild(document.createElement('div')))
})

afterEach(() => {
  act(() => root.unmount())
  document.body.replaceChildren()
  setLanguagePreference('system')
  vi.unstubAllGlobals()
})

async function render(name: string, props: Record<string, unknown>) {
  const components = await vi.importActual<Record<string, ComponentType<Record<string, unknown>>>>(
    `../src/renderer/src/components/${name}`
  )
  await act(async () => root.render(createElement(components[name], props)))
}

it('updates the mounted main chat provider shortcut when switching languages', async () => {
  const onAddProvider = vi.fn()
  await render('LlmModelPickerPopover', {
    providers: [], agentOptions: [], selectedProviderId: '', selectedModel: '', onSelect: vi.fn(), onAddProvider
  })
  const shortcut = document.querySelector('button')!
  expect(shortcut.textContent).toBe('添加 AI 提供商')
  act(() => setLanguagePreference('en'))
  expect(shortcut.textContent).toBe('Add AI provider')
  expect(shortcut.title).toContain('Settings → AI providers')
  act(() => shortcut.click())
  expect(onAddProvider).toHaveBeenCalledOnce()
  act(() => setLanguagePreference('zh-CN'))
  expect(shortcut.textContent).toBe('添加 AI 提供商')
})

it('deletes an event locally and names the action once when undoing and redoing it', async () => {
  const range = computeCalendarRange(nowMs, 'day')
  const event = {
    eventId: 'alpha', baseEventId: 'alpha', title: 'Alpha', calendarName: 'Work',
    startAt: range.startAt, endAt: range.endAt - 1, allDay: true, notes: ''
  }
  const saveCalendarDrafts = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('api', {
    getCalendarCache: async () => ({ events: [event], calendars: [], pendingOps: [] }),
    listCalendarAutomations: async () => [], listTags: async () => [],
    listProjects: async () => [], getAgentLaunchOptions: async () => [],
    deleteCalendarAutomation: async () => ({ automation: null }), saveCalendarDrafts
  })
  const onToast = vi.fn()
  await render('CalendarView', {
    range, nowMs, anchorMs: nowMs, calendarPullDecision: 'skipped', onToast, onBoardChanged: vi.fn()
  })
  const card = () => document.querySelector('button[data-calendar-event]')
  const bounds = () => new window.DOMRect(0, 0, 100, 24)
  card()!.getBoundingClientRect = bounds
  card()!.parentElement!.getBoundingClientRect = bounds
  card()!.parentElement!.parentElement!.getBoundingClientRect = bounds
  const press = async (key: string, shiftKey = false) => {
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key, metaKey: key === 'z', shiftKey, bubbles: true }))
    })
  }
  act(() => { card()!.dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true })) })
  await press('Delete')
  expect(card()).toBeNull()
  expect(saveCalendarDrafts).toHaveBeenCalledWith([], [expect.objectContaining({ kind: 'delete', eventId: 'alpha' })])
  await press('z')
  expect(card()?.textContent).toContain('Alpha')
  expect(onToast).toHaveBeenLastCalledWith('已撤销：删除「Alpha」', 'info')
  await press('z', true)
  expect(card()).toBeNull()
  expect(onToast).toHaveBeenLastCalledWith('已重做：删除「Alpha」', 'info')
})

const workflow = {
  projects: [project], bindings: [], events: [], searchQuery: '', nowMs, pendingActions: new Set(),
  initialView: { kind: 'flow', projectId: project.id, flowId: 'manual', editing: false }
}

it('keeps the ten most recent manual runs separate from the next ten scheduled items', async () => {
  const run = (title: string, offset: number, status: string) => ({
    eventId: title, title, startAt: nowMs + offset, automation: { projectId: project.id, status }
  })
  const future = Array.from({ length: 11 }, (_, i) => run(`Plan #${11 - i}`, 11 - i, 'pending'))
  const past = Array.from({ length: 11 }, (_, i) => run(`Failure #${i + 1}`, -i, 'failed'))
  const executions = [...future, ...past]
  await render('ProjectWorkflowSettings', { ...workflow, executions })
  const sections = [...document.querySelectorAll('section h3')].map(h => h.textContent)
  expect(sections).toEqual(['最近运行', '后续排期'])
  const lists = [...document.querySelectorAll('ul')].map(list =>
    [...list.querySelectorAll('li')].map(row => row.firstElementChild?.textContent))
  expect(lists).toEqual([past.slice(0, 10).map(e => e.title), future.slice(1).reverse().map(e => e.title)])
  await render('ProjectWorkflowSettings', { ...workflow, executions, nowMs: nowMs + 1 })
  expect(document.querySelector('ul li')?.firstElementChild?.textContent).toBe('Plan #1')
})

it('shows the next schedule on its own and keeps an early launch in the recent list', async () => {
  setLanguagePreference('en')
  const plan = {
    eventId: 'plan', title: 'Next plan', startAt: nowMs + 60_000,
    automation: { projectId: project.id, status: 'pending', runState: 'queued' }
  }
  await render('ProjectWorkflowSettings', { ...workflow, executions: [plan] })
  expect(document.querySelector('h3')?.textContent).toBe('Upcoming schedules')
  const early = {
    ...plan, eventId: 'early', title: 'Started early',
    automation: { ...plan.automation, status: 'created', runState: 'running', triggeredAt: nowMs }
  }
  await render('ProjectWorkflowSettings', { ...workflow, executions: [plan, early] })
  expect(document.querySelector('h3')?.textContent).toBe('Recent runs')
  expect(document.querySelector('li')?.textContent).toContain(early.title)
})

it('labels a cross-day calendar button with the date it opens and retains the trigger time', async () => {
  const onJumpToCalendar = vi.fn()
  const startAt = new Date(2026, 11, 22, 14, 12).getTime()
  const binding = { id: 'listener', projectId: project.id, repo: 'example/demo', labels: [] }
  await render('ProjectWorkflowSettings', {
    ...workflow, initialView: { ...workflow.initialView, flowId: binding.id },
    bindings: [binding], onJumpToCalendar,
    events: [{
      id: 'comment', bindingId: binding.id, repo: binding.repo, kind: 'comment', status: 'scheduled',
      title: 'Follow-up', senderLogin: 'alex', calendarEventIds: ['plan'], eventAt: nowMs
    }],
    executions: [{ eventId: 'plan', startAt }]
  })
  const link = document.querySelector<HTMLButtonElement>('li button')!
  expect(link.textContent).toContain('12/22 14:12')
  expect(link.textContent).not.toContain('12/24')
  expect(document.querySelector('li')?.textContent).toContain('触发于 12/24 13:36')
  act(() => link.click())
  expect(onJumpToCalendar).toHaveBeenCalledWith(startAt)
})

it('retains a manual prompt draft while searching the project tree and clearing with Escape', async () => {
  const snapshot = {
    bindings: [], events: [], executions: [], authStatus: { authenticated: true },
    config: { maxGlobalRunning: 3, pollIntervalSec: 180 }, queue: { runningGlobal: 0, maxGlobalRunning: 3 }
  }
  vi.stubGlobal('api', { getAutomationSnapshot: async () => snapshot })
  await render('AutomationView', { nowMs, initialProjects: [project], onToast: vi.fn() })
  const clickButton = (label: string) => {
    const button = [...document.querySelectorAll('button')].find(el => el.textContent === label)!
    act(() => button.click())
  }
  function typeInto(input: HTMLTextAreaElement | HTMLInputElement, value: string) {
    act(() => {
      // Use the native setter so React sees the edit as a user input event.
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value)
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  }
  clickButton('手动任务')
  clickButton('任务设置')
  typeInto(document.querySelector('textarea')!, 'Unsaved draft')
  const search = document.querySelector<HTMLInputElement>('search input')!
  search.focus()
  typeInto(search, 'no match')
  expect(document.querySelector('nav')?.textContent).toContain('没有匹配的项目或仓库')
  act(() => { search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
  expect(search.value).toBe('')
  expect(document.activeElement).toBe(search)
  expect(document.querySelector('nav')?.textContent).toContain(project.name)
  expect(document.querySelector('textarea')?.value).toBe('Unsaved draft')
})

it('moves focus in the status menu and sends the selected statuses to the board', async () => {
  const onStatusFilterChange = vi.fn()
  await render('TopToolbar', {
    toolFilter: ALL_TOOL_VALUES, toolCounts: {}, warnings: [],
    statusFilter: DEFAULT_STATUS_VALUES, statusCounts: { completed: 3 }, onStatusFilterChange
  })
  const trigger = document.querySelector<HTMLButtonElement>('[aria-label="状态筛选"]')!
  const panel = document.querySelector('[aria-label="筛选状态"]')!
  // happy-dom has no native popover implementation.
  Object.assign(panel, { showPopover: vi.fn(), hidePopover: vi.fn() })
  act(() => {
    trigger.focus()
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
  })
  expect(document.activeElement).toBe(panel.querySelector('[role="checkbox"]'))
  act(() => panel.querySelector<HTMLButtonElement>('[aria-label="已完成"]')!.click())
  expect(onStatusFilterChange).toHaveBeenCalledWith([...DEFAULT_STATUS_VALUES, 'completed'])
  act(() => panel.querySelector<HTMLButtonElement>('[aria-label="仅选已完成"]')!.click())
  expect(onStatusFilterChange).toHaveBeenLastCalledWith(['completed'])
  expect(document.activeElement).toBe(trigger)
})

it('uses only visible all-day cards for Shift selection, chat attachments and copy', async () => {
  const range = computeCalendarRange(nowMs, 'week')
  const events = ['first', 'offscreen', 'next'].map((eventId, index) => {
    const startAt = range.startAt + (index === 2 ? 86_400_000 : 0)
    return { eventId, baseEventId: eventId, title: eventId, calendarName: 'Work',
      startAt, endAt: startAt + 86_400_000 - 1, allDay: true, notes: '' }
  })
  vi.stubGlobal('api', {
    getCalendarCache: async () => ({ events, calendars: [], pendingOps: [] }),
    listCalendarAutomations: async () => [], listTags: async () => [],
    listProjects: async () => [], getAgentLaunchOptions: async () => []
  })
  const onAttachEventToChat = vi.fn()
  const onToast = vi.fn()
  await render('CalendarView', {
    range, nowMs, anchorMs: nowMs, calendarPullDecision: 'skipped', onToast,
    autoAttachOnClick: true, onAttachEventToChat
  })
  const cards = [...document.querySelectorAll('button[data-calendar-event]')]
  expect(cards).toHaveLength(3)
  // Model a one-row viewport, with a second card clipped in the first column.
  for (const card of cards) {
    const cell = card.parentElement!
    cell.parentElement!.getBoundingClientRect = () => new window.DOMRect(0, 0, 700, 24)
    cell.getBoundingClientRect = () => new window.DOMRect(0, 0, 100, 48)
    card.getBoundingClientRect = () => new window.DOMRect(0, card === cards[1] ? 24 : 0, 100, 24)
  }
  act(() => { cards[0].dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true })) })
  onAttachEventToChat.mockClear()
  act(() => { cards[2].dispatchEvent(new MouseEvent('click', { detail: 1, bubbles: true, shiftKey: true })) })
  expect(document.body.textContent).toContain('已选中 2 项')
  expect(onAttachEventToChat.mock.calls.map(([event]) => event.eventId)).toEqual(['first', 'next'])
  act(() => { cards[2].dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true })) })
  expect(onToast).toHaveBeenCalledWith('已复制 2 条日程', 'info')
})

it('sorts recent manual runs by actual trigger time, keeps future blocked tasks in upcoming, shows accurate statuses, and expands beyond 10', async () => {
  const dayMs = 86_400_000
  const executions = [
    // Future task on 12/25 that has NOT started and is blocked on prerequisite -> must stay in 后续排期
    {
      eventId: 'future-blocked',
      title: '明日等待前置任务',
      projectName: 'Demo',
      startAt: nowMs + dayMs,
      automation: { projectId: project.id, status: 'pending', runState: 'blocked', triggeredAt: null }
    },
    // Future task on 12/25 that ran early YESTERDAY (12/23) -> must stay in 最近运行 AFTER today's runs, showing 待验收
    {
      eventId: 'future-early',
      title: '明日提前启动任务',
      projectName: 'Demo',
      startAt: nowMs + dayMs + 3600_000,
      automation: {
        projectId: project.id,
        status: 'created',
        runState: 'ready',
        triggeredAt: nowMs - dayMs
      }
    },
    // Today's task with case-insensitive projectName + inherited bindingId (no sourceTriggerEventId) -> must appear at TOP of 最近运行 with 待人工介入
    {
      eventId: 'today-top',
      title: '今日手动追问任务',
      projectName: 'demo',
      startAt: nowMs - 10 * 60_000,
      automation: {
        projectId: null,
        bindingId: 'gh-binding-1',
        status: 'created',
        runState: 'waiting_human',
        triggeredAt: nowMs - 5 * 60_000
      }
    },
    // 10 more earlier tasks so total recent = 12 (> 10)
    ...Array.from({ length: 10 }, (_, i) => ({
      eventId: `older-${i + 1}`,
      title: `今日更早任务 #${i + 1}`,
      projectName: 'Demo',
      startAt: nowMs - (i + 2) * 3600_000,
      automation: {
        projectId: project.id,
        status: 'created',
        runState: i === 0 ? 'in_review' : null,
        createdSessionId: `sess-${i + 1}`,
        triggeredAt: nowMs - (i + 2) * 3600_000
      }
    }))
  ]

  await render('ProjectWorkflowSettings', { ...workflow, executions })
  const lists = [...document.querySelectorAll('ul')].map((list) =>
    [...list.querySelectorAll('li')].map((row) => ({
      title: row.firstElementChild?.textContent,
      text: row.textContent ?? ''
    }))
  )

  // Recent list: today's newest task is FIRST (NOT the 12/25 early task!), initially 10 rows
  expect(lists[0]).toHaveLength(10)
  expect(lists[0][0].title).toBe('今日手动追问任务')
  expect(lists[0][0].text).toContain('待人工介入')
  expect(lists[0][1].title).toBe('今日更早任务 #1')
  expect(lists[0][1].text).toContain('待验收')
  expect(lists[0][2].text).toContain('已创建会话')
  // Future blocked task is in 后续排期 (list 1) with status 等待前置
  expect(lists[1]).toHaveLength(1)
  expect(lists[1][0].title).toBe('明日等待前置任务')
  expect(lists[1][0].text).toContain('等待前置')

  // Clicking Show all expands recent list from 10 to all 12 rows (including the 12/25 early run sorted by triggeredAt)
  const expandBtn = [...document.querySelectorAll('button')].find((b) =>
    b.textContent?.includes('显示全部（共 12 条）')
  )
  expect(expandBtn).toBeDefined()
  act(() => expandBtn!.click())
  const expandedRecent = [...document.querySelectorAll('ul')[0].querySelectorAll('li')]
  expect(expandedRecent).toHaveLength(12)
  expect(expandedRecent.at(-1)?.textContent).toContain('明日提前启动任务')
  expect(expandedRecent.at(-1)?.textContent).toContain('待验收')
})

it('windows both Gantt panes and reveals distant selections without losing keyboard order', async () => {
  vi.stubGlobal('api', { listGanttPlans: async () => [] })
  const lastViewport = { current: null }
  const disconnect = vi.fn()
  let measure!: () => void
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { measure = callback }
    observe() {}
    disconnect = disconnect
  })
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    rowId: String(i), taskKey: String(i), projectName: 'Demo', taskTitle: 'Task #' + i,
    status: 'unlinked', tool: null, sessionId: null, startedAt: null, endedAt: null, turns: [],
    plannedBlocks: [{ eventId: String(i), startAt: nowMs, endAt: nowMs + 1000, calendarName: 'Work' }]
  }))
  const onSelectRow = vi.fn()
  const props = {
    lastViewport, rows, allRows: rows, nowMs, anchorDate: nowMs, onSelectRow, scale: 'day',
    timeWindow: { rangeStart: nowMs - 3600000, rangeEnd: nowMs + 3600000, label: 'Today' }
  }
  await render('GanttBoard', { ...props, selectedRowId: null })
  const timeline = document.querySelector('[aria-label="任务时间轴"]')!
  const pane = timeline.parentElement!
  Object.defineProperty(pane, 'clientHeight', { value: 600 })
  Object.defineProperty(document.querySelector('main')!, 'clientWidth', { value: 1200 })
  Object.defineProperty(timeline, 'clientWidth', { value: 700, configurable: true })
  act(() => measure())
  expect(lastViewport.current).toEqual({ boardWidth: 1200, viewportHeight: 600, viewportWidth: 700 })
  Object.defineProperty(timeline, 'clientWidth', { value: 600 })
  const left = timeline.scrollLeft
  act(() => measure())
  expect(timeline.scrollLeft).toBe(left + 50)
  expect(lastViewport.current).toMatchObject({ viewportWidth: 600 })
  expect(pane.textContent).toContain('Task #0')
  expect(pane.textContent).not.toContain('Task #999')
  expect(pane.textContent).toContain('1000 项')
  expect(timeline.querySelectorAll('[style*="height: 40px"]').length).toBeLessThan(50)
  act(() => {
    pane.scrollTop = 20000
    pane.dispatchEvent(new window.Event('scroll'))
  })
  expect(pane.textContent).toContain('Task #500')
  expect(pane.textContent).not.toContain('Task #0')
  await render('GanttBoard', { ...props, selectedRowId: '999' })
  expect(pane.scrollTop).toBeGreaterThan(39000)
  expect(pane.textContent).toContain('Task #999')
  expect(timeline.querySelector('[data-gantt-selected]')).not.toBeNull()
  act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })) })
  expect(onSelectRow).toHaveBeenCalledWith(rows[0])
  await render('GanttBoard', { ...props, selectedRowId: '0' })
  expect(pane.textContent).toContain('Task #0')
  act(() => pane.querySelector<HTMLButtonElement>('[data-gantt-group-kind]')!.click())
  expect(pane.textContent).not.toContain('Task #0')
  expect(timeline.querySelector('[data-gantt-selected]')).toBeNull()
  act(() => root.render(null))
  expect(disconnect).toHaveBeenCalled()
  window.localStorage.removeItem('calcode:gantt-collapsed-groups')
})

it('pages session Markdown while preserving numbering, earlier turns and newly appended replies', async () => {
  const turn = (i: number) => ({
    turnIndex: i, userSentAt: nowMs + i, assistantReplyAt: nowMs + i + 1,
    userText: 'Prompt ' + i, assistantText: '**Answer** ' + i, userPreview: '', assistantPreview: ''
  })
  const turns = Array.from({ length: 65 }, (_, i) => turn(i))
  const row = {
    rowId: 'long', tool: 'codex', sessionId: 'synthetic', projectName: 'Demo', taskTitle: 'Long',
    status: 'answered', startedAt: nowMs, endedAt: nowMs + 65, turns, plannedBlocks: []
  }
  vi.stubGlobal('api', {
    getSettings: async () => ({}), getSessionDetail: async () => ({ state: { turns } }),
    onSessionChatStream: () => () => {}
  })
  const props = { visible: true, drafts: new Map(), row, nowMs }
  await render('SessionDetailDrawer', props)
  const messages = () => document.querySelectorAll('.chat-message-item')
  const earlier = () => [...document.querySelectorAll('button')].find(b => b.textContent === '加载更早历史记录')
  expect(messages()).toHaveLength(30)
  expect(messages()[0].textContent).toContain('Prompt 35')
  expect(messages()[29].textContent).toContain('第 65 轮')
  const viewport = earlier()!.closest('.overflow-y-auto')!
  Object.defineProperties(viewport, { clientHeight: { value: 600 }, scrollHeight: { value: 5000 } })
  act(() => {
    viewport.scrollTop = 500
    viewport.dispatchEvent(new window.Event('scroll'))
    viewport.scrollTop = 40
    viewport.dispatchEvent(new window.Event('scroll'))
  })
  expect(messages()).toHaveLength(60)
  await render('SessionDetailDrawer', { ...props, row: { ...row, turns: [...turns, turn(65)] } })
  expect(messages()[0].textContent).toContain('Prompt 5')
  expect(messages()[60].textContent).toContain('Prompt 65')
  act(() => earlier()!.click())
  expect(messages()).toHaveLength(66)
  expect(earlier()).toBeUndefined()
})

it('reuses unchanged timed cards during search, refreshes status and keeps editor actions isolated', async () => {
  const range = computeCalendarRange(nowMs, 'week')
  const events = Array.from({ length: 105 }, (_, i) => ({
    eventId: 'plan-' + i, baseEventId: 'plan-' + i, title: 'Task ' + i,
    startAt: nowMs + i * 60_000, endAt: nowMs + (i + 10) * 60_000,
    projectName: i === 1 ? 'Orchid' : '', notes: i === 0 ? 'Special' : '', calendarName: 'Work'
  }))
  let publish!: (auto: { eventId: string; runState: string }) => void
  const unsubscribe = vi.fn()
  const onToast = vi.fn()
  const onOpenSubsession = vi.fn()
  const listProjects = vi.fn().mockResolvedValueOnce([project]).mockResolvedValue([{ ...project, isGitRepo: true }])
  vi.stubGlobal('api', {
    getCalendarCache: async () => ({ events, calendars: [], pendingOps: [] }),
    listCalendarAutomations: async () => [], listTags: async () => [],
    listProjects, getAgentLaunchOptions: async () => [],
    onCalendarAutomationUpdated: (handler: typeof publish) => { publish = handler; return unsubscribe }
  })
  const labels = vi.spyOn(await import('../src/renderer/src/utils/calendar-task-status'), 'calendarTaskStatusLabel')
  try {
    await render('CalendarView', {
      range, nowMs, anchorMs: nowMs, calendarPullDecision: 'skipped', onToast, onBoardChanged: vi.fn(), onOpenSubsession
    })
    const search = document.querySelector<HTMLInputElement>('input[aria-label="搜索日程或项目"]')!
    const cards = () => [...document.querySelectorAll<HTMLElement>('[data-calendar-event]')]
    const query = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(search), 'value')!.set!.call(search, value)
      search.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    expect(cards()).toHaveLength(events.length)
    const first = cards().find(card => card.getAttribute('aria-label') === 'Task 0')!
    const width = first.style.width
    expect(first.querySelector('[aria-label="编辑日程 Task 0"]')).toBeNull()
    expect(labels).toHaveBeenCalled()
    labels.mockClear()
    query('Task')
    query(' task ')
    expect(labels).not.toHaveBeenCalled()
    query('ORCHID')
    expect(cards().map(c => c.getAttribute('aria-label'))).toEqual(['Task 1'])
    expect(first.isConnected).toBe(true)
    expect(first.getAttribute('aria-hidden')).toBe('true')
    expect(first.style.visibility).toBe('hidden')
    expect(first.hasAttribute('data-calendar-event')).toBe(false)
    act(() => { first.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true })) })
    expect(onOpenSubsession).not.toHaveBeenCalled()
    expect(document.querySelector('[aria-label="日程标题"]')).toBeNull()
    query('special')
    expect(cards()[0]).toBe(first)
    expect(first.style.width).not.toBe(width)
    const bounds = () => new window.DOMRect(0, 0, 100, 24)
    first.closest('.overflow-y-auto')!.getBoundingClientRect = bounds
    first.parentElement!.getBoundingClientRect = bounds
    first.getBoundingClientRect = bounds
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', metaKey: true, bubbles: true })) })
    expect(onToast).toHaveBeenCalledWith('已全选当前视图 1 条日程', 'info')
    query('')
    expect(first.style.width).toBe(width)
    expect(first.hasAttribute('aria-hidden')).toBe(false)
    expect(cards()).toHaveLength(events.length)
    query('special')
    expect(cards().map(c => c.getAttribute('aria-label'))).toEqual(['Task 0'])
    act(() => publish({ eventId: 'plan-0', runState: 'completed' }))
    expect(cards()[0].getAttribute('data-task-status')).toBe('completed')
    expect(listProjects).toHaveBeenCalledOnce()
    expect(listProjects).toHaveBeenCalledWith({ metadataOnly: true })
    labels.mockClear()
    const openEditViaContextMenu = async () => {
      act(() => { first.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 40 })) })
      const editBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('编辑日程'))
      expect(editBtn).toBeTruthy()
      await act(async () => { editBtn!.click() })
    }
    await act(async () => { first.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true })) })
    expect(onOpenSubsession).toHaveBeenCalledTimes(1)
    expect(onOpenSubsession).toHaveBeenCalledWith(
      expect.objectContaining({ eventId: 'plan-0', title: 'Task 0' }),
      expect.objectContaining({ eventId: 'plan-0', runState: 'completed' })
    )
    const title = () => document.querySelector<HTMLInputElement>('[aria-label="日程标题"]')
    expect(title()).toBeNull()
    await openEditViaContextMenu()
    expect(listProjects).toHaveBeenLastCalledWith({ includeRemote: false })
    expect(title()?.value).toBe('Task 0')
    expect(search.closest('[aria-hidden="true"]')).toBeTruthy()
    act(() => {
      title()!.focus()
      search.focus()
      document.querySelector<HTMLButtonElement>('[aria-label="新建日程"]')!.click()
    })
    expect(document.activeElement).toBe(title())
    expect(title()?.value).toBe('Task 0')
    const picker = document.querySelector<HTMLButtonElement>('[data-prerequisite-combobox-trigger]')!
    expect(document.querySelector('[data-prerequisite-combobox-menu]')).toBeNull()
    act(() => picker.click())
    expect(document.querySelectorAll('[data-prerequisite-option]')).toHaveLength(20)
    expect(document.querySelector('[data-prerequisite-option="plan-0"]')).toBeNull()
    const prereqSearch = document.querySelector<HTMLInputElement>('[data-prerequisite-search]')!
    act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(
        prereqSearch,
        'Task 1'
      )
      prereqSearch.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    act(() => {
      document.querySelector<HTMLButtonElement>('[data-prerequisite-option="plan-1"]')!.click()
    })
    expect(document.querySelector('[data-prerequisite-chip="plan-1"]')).toBeTruthy()
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="关闭日程弹框"]')!.click())
    expect(title()).toBeNull()
    expect(search.closest('[aria-hidden="true"]')).toBeNull()
    expect(labels).not.toHaveBeenCalled()
    await openEditViaContextMenu()
    expect(document.querySelector('[data-prerequisite-chip="plan-1"]')).toBeNull()
    expect(listProjects).toHaveBeenCalledTimes(2)
    act(() => document.querySelector<HTMLButtonElement>('[aria-label="关闭日程弹框"]')!.click())
    // Plain event without project or automation falls back to edit modal on double-click
    query('')
    const plainCard = cards().find(card => card.getAttribute('aria-label') === 'Task 2')!
    await act(async () => { plainCard.dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true })) })
    expect(onOpenSubsession).toHaveBeenCalledTimes(1)
    expect(title()?.value).toBe('Task 2')
    act(() => root.render(null))
    expect(unsubscribe).toHaveBeenCalledOnce()
  } finally {
    labels.mockRestore()
  }
})

it('preserves a saved worktree while Git is loading and applies the selected project result', async () => {
  let resolve!: (result: { isGitRepo: boolean; branches: string[]; defaultBranch: null }) => void
  const listProjectGitBranches = vi.fn(() => new Promise(done => { resolve = done }))
  vi.stubGlobal('api', { listProjectGitBranches })
  await render('CalendarEventModal', {
    isOpen: true, mode: 'edit', calendars: [], defaultWriteCalendar: '', projects: [project],
    initialEvent: { eventId: 'demo', title: 'Preserve', startAt: nowMs, endAt: nowMs + 60000, calendarName: 'Work' },
    initialAutomation: { projectId: project.id, agentTool: 'codex', createWorktree: true, baseBranch: 'main' },
    agentLaunchOptions: [{ tool: 'codex', label: 'Codex', enabled: true, detected: true, models: [] }]
  })
  expect(listProjectGitBranches).toHaveBeenCalledWith(project.id)
  const worktree = [...document.querySelectorAll('label')].find(label => label.textContent.includes('新增 Worktree'))!
    .querySelector<HTMLInputElement>('input')!
  expect(worktree.checked).toBe(true)
  await act(async () => resolve({ isGitRepo: false, branches: [], defaultBranch: null }))
  expect(worktree.checked).toBe(false)
  expect(worktree.disabled).toBe(true)
})
