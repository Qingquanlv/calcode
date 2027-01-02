import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_EVENTS, IPC_REQUESTS } from '../src/shared/ipc'
import { getLanguagePreference, setLanguagePreference } from '../src/shared/i18n'
import { applyPendingOpsToEvents } from '../src/shared/calendar-cache'
import { generateQrMatrix, generateQrSvg } from '../src/shared/qr-svg'
import { isTrustedPrivateHost, validateRemoteUrl } from '../src/shared/remote-url'
import { getRemoteChannelPolicy, isRemoteScopeAllowed } from '../src/shared/remote-whitelist'
import { REMOTE_PROTOCOL_VERSION, type RemoteAuthIdentity } from '../src/shared/types/remote'
import type { CalendarEventItem, GanttRow } from '../src/shared/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import { registerRemoteAccessIpc } from '../src/main/ipc/remote-access'
import { rescheduleCalendarEventAtomic } from '../src/main/services/calendar-sync'
import { normalizePublicUrl, RemoteAccessService } from '../src/main/services/remote-access-service'

// Load renderer modules dynamically via vi.importActual so tsconfig.node.json (which omits DOM/JSX)
// stays strictly clean while Vitest executes full React SSR + client controller tests.
const remoteClientMod = await vi.importActual<Record<string, unknown>>(
  '../src/renderer/src/platform/remote-client'
)
const mobileCalendarMod = await vi.importActual<Record<string, unknown>>(
  '../src/renderer/src/components/mobile/MobileCalendarView'
)
const mobileAppShellMod = await vi.importActual<Record<string, unknown>>(
  '../src/renderer/src/components/mobile/MobileAppShell'
)
const mobileCreateMod = await vi.importActual<Record<string, unknown>>(
  '../src/renderer/src/components/mobile/MobileQuickCreateSheet'
)
const mobileHomeMod = await vi.importActual<Record<string, unknown>>(
  '../src/renderer/src/components/mobile/MobileHomeView'
)
const { buildToday } = await vi.importActual<{
  buildToday: (rows: unknown[], now: number, running: Set<string>) => {
    today: GanttRow[], completed: GanttRow[], running: GanttRow[]
  }
}>('../src/renderer/src/components/mobile/MobileToday')
const mobileOnboardingMod = await vi.importActual<Record<string, unknown>>(
  '../src/renderer/src/components/mobile/MobileOnboardingView'
)
const mobileProfileMod = await vi.importActual<Record<string, unknown>>(
  '../src/renderer/src/components/mobile/MobileProfileView'
)
const mobileChatMod = await vi.importActual<Record<string, unknown>>(
  '../src/renderer/src/components/mobile/MobileChatView'
)
const mobileListMod = await vi.importActual<Record<string, unknown>>(
  '../src/renderer/src/components/mobile/MobileTaskListView'
)
const useTaskChatImagesMod = await vi.importActual<Record<string, unknown>>(
  '../src/renderer/src/components/useTaskChatImages'
)
const buildAndroidMod = await vi.importActual<{
  patchAndroidIndexHtml: (html: string) => string
  downlevelAndroidCss: (css: string, filename?: string) => string
}>('../scripts/build-android.mjs')

type RemoteClientControllerCtor = new (opts?: Record<string, unknown>) => {
  api: Record<string, (...args: unknown[]) => Promise<unknown>>
  getSnapshot: () => {
    status: string
    isInsecureHttp: boolean
    identity: RemoteAuthIdentity | null
    lastEventSeq: number
    activeHost: { id: string; baseUrl: string; label: string } | null
    hosts: Array<{ id: string; baseUrl: string }>
  }
  addOrSelectHost: (input: {
    baseUrl: string
    label?: string
    deviceId: string
    token: string
    identity: RemoteAuthIdentity
  }) => Promise<unknown>
  getActiveHost: () => { id: string; baseUrl: string; label: string } | null
  unbindHost: (hostId: string) => Promise<void>
  updateHostLabelOrUrl: (hostId: string, patch: { label?: string; baseUrl?: string }) => void
  onDeepLink: (cb: (url: string) => void) => () => void
  dispose: () => void
}

const RemoteClientController = remoteClientMod.RemoteClientController as RemoteClientControllerCtor
const loadSavedHosts = remoteClientMod.loadSavedHosts as (s?: unknown) => Array<{ id: string }>
const parsePairingPayload = remoteClientMod.parsePairingPayload as (
  raw: string
) => { url?: string; code?: string; protocolVersion?: number }
const getSavedThemeMode = remoteClientMod.getSavedThemeMode as (s?: unknown) => string
const probeRemoteHost = remoteClientMod.probeRemoteHost as (
  url: string,
  fetchImpl?: typeof fetch
) => Promise<{ ok: boolean; error?: string; hostName?: string }>
const REMOTE_HOSTS_STORAGE_KEY = remoteClientMod.REMOTE_HOSTS_STORAGE_KEY as string

const MobileCalendarView = mobileCalendarMod.MobileCalendarView as ComponentType<Record<string, unknown>>
const layoutParallelDayEvents = mobileCalendarMod.layoutParallelDayEvents as (
  dayStart: number,
  events: CalendarEventItem[]
) => Array<{ event: CalendarEventItem; col: number; colCount: number }>
const computeCalendarFetchRange = mobileCalendarMod.computeCalendarFetchRange as (
  anchorMs: number,
  mode: 'agenda' | 'day' | '3day' | 'week' | 'month'
) => { startAt: number; endAt: number }

const MobileAppShell = mobileAppShellMod.MobileAppShell as ComponentType<Record<string, unknown>>
const isCalendarRangeCovered = mobileAppShellMod.isCalendarRangeCovered as (
  ranges: Array<{ start: number; end: number }>,
  startAt: number,
  endAt: number
) => boolean
const mergeCalendarRanges = mobileAppShellMod.mergeCalendarRanges as (
  ranges: Array<{ start: number; end: number }>,
  next: { start: number; end: number }
) => Array<{ start: number; end: number }>

const buildHomeOverview = mobileHomeMod.buildHomeOverview as (
  rows: unknown[], triage: unknown[], automations: unknown[], nowMs?: number
) => { attentionCount: number; cards: { id: string; bucket: string; row?: unknown }[] }
const MobileHomeView = mobileHomeMod.MobileHomeView as ComponentType<Record<string, unknown>>
const MobileOnboardingView = mobileOnboardingMod.MobileOnboardingView as ComponentType<Record<string, unknown>>
const MobileProfileView = mobileProfileMod.MobileProfileView as ComponentType<Record<string, unknown>>
const MobileChatView = mobileChatMod.MobileChatView as ComponentType<Record<string, unknown>>
const MobileTaskListView = mobileListMod.MobileTaskListView as ComponentType<Record<string, unknown>>

const isRemoteRendererMode = useTaskChatImagesMod.isRemoteRendererMode as () => boolean
const pickBrowserImageFiles = useTaskChatImagesMod.pickBrowserImageFiles as (doc?: unknown) => Promise<unknown[]>

function createMemoryCache() {
  const store = new Map<string, string>()
  return {
    getSetting: (key: string) => store.get(key) ?? null,
    setSetting: (key: string, value: string) => {
      store.set(key, value)
    }
  }
}

function createMemoryStorage() {
  const store = new Map<string, string>()
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value)
    },
    removeItem: (key: string) => {
      store.delete(key)
    }
  }
}

function makeIdentity(overrides: Partial<RemoteAuthIdentity> = {}): RemoteAuthIdentity {
  return {
    deviceId: 'dev_test',
    deviceName: 'Pixel 9',
    devicePlatform: 'android',
    scope: 'operate',
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    hostName: 'Office-Mac',
    platform: 'macos',
    serverTime: Date.now(),
    ...overrides
  }
}

interface MockHttpResult {
  statusCode: number
  headers: Record<string, string>
  bodyText: string
  json: () => Record<string, unknown>
}

async function dispatchMockHttp(
  service: RemoteAccessService,
  options: {
    method: string
    path: string
    headers?: Record<string, string>
    body?: unknown
    remoteAddress?: string
  }
): Promise<MockHttpResult> {
  const req = new EventEmitter() as unknown as Record<PropertyKey, unknown>
  req.method = options.method
  req.url = options.path
  req.headers = { host: 'calcode.example.com', ...options.headers }
  req.socket = { remoteAddress: options.remoteAddress ?? '127.0.0.1' }

  const payloadBuf =
    options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : null
  req[Symbol.asyncIterator] = async function* () {
    if (payloadBuf) yield payloadBuf
  }

  let statusCode = 200
  const headers: Record<string, string> = {}
  const chunks: Buffer[] = []
  let ended = false

  const res = {
    destroyed: false,
    writableEnded: false,
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = String(v)
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = String(v)
      }
      return this
    },
    write(chunk: string | Buffer) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
      return true
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
      }
      ended = true
      this.writableEnded = true
      return this
    }
  }

  await service.dispatchHttp(req as unknown as IncomingMessage, res as unknown as ServerResponse)
  expect(ended).toBe(true)
  const bodyText = Buffer.concat(chunks).toString('utf8')
  return {
    statusCode,
    headers,
    bodyText,
    json: () => (bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {})
  }
}

function openMockSse(
  service: RemoteAccessService,
  path: string,
  headers: Record<string, string> = {},
  remoteAddress = '127.0.0.1'
) {
  const req = new EventEmitter() as unknown as Record<PropertyKey, unknown>
  req.method = 'GET'
  req.url = path
  req.headers = { host: 'calcode.example.com', ...headers }
  req.socket = { remoteAddress }
  req[Symbol.asyncIterator] = async function* () {}

  let statusCode = 200
  const resHeaders: Record<string, string> = {}
  const chunks: string[] = []
  const res = {
    destroyed: false,
    writableEnded: false,
    setHeader(k: string, v: string) {
      resHeaders[k.toLowerCase()] = String(v)
    },
    writeHead(code: number, hdrs?: Record<string, string>) {
      statusCode = code
      if (hdrs) {
        for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = String(v)
      }
      return this
    },
    write(chunk: string | Buffer) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk)
      return true
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk)
      }
      this.writableEnded = true
      return this
    }
  }

  void service.dispatchHttp(req as unknown as IncomingMessage, res as unknown as ServerResponse)
  return {
    get statusCode() {
      return statusCode
    },
    headers: resHeaders,
    text: () => chunks.join(''),
    close: () => (req as unknown as EventEmitter).emit('close'),
    res
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('CalCode remote access security, pairing, idempotency, SSE & mobile UX', () => {
  it('keeps quick reply and one session action per home card, without exposing Markdown paths in previews', () => {
    const waitingPrompt = '### **交付文件**\n[验收报告](<docs/review notes.md>)'
    const row = {
      rowId: 'sample', taskTitle: '核对结果', status: 'questioning', sessionId: 'fixture',
      plannedBlocks: [], turns: [{ waitingPrompt }], tool: 'codex'
    }
    const triage = [{
      itemId: 'codex:fixture', rowId: 'sample', taskTitle: '核对结果', category: 'questioning',
      tool: 'codex', sessionId: 'fixture', canDirectReply: false, reasons: []
    }]
    const overview = buildHomeOverview([row], triage, [])
    const renderHome = (isReadOnly: boolean) => renderToStaticMarkup(createElement(MobileHomeView, {
      overview, nowMs: 0, isReadOnly, onSendSessionReply: async () => {}
    }))
    const html = renderHome(false)
    expect(html).toContain('交付文件 验收报告')
    expect(html).not.toContain('review notes.md')
    expect(html).toContain('data-triage-custom-input=""')
    expect(html.match(/aria-label="查看会话 · 核对结果"/g)).toHaveLength(1)
    expect(renderHome(true)).not.toContain('data-triage-custom-input=""')
    expect(renderHome(true)).not.toContain('data-mobile-triage-submit=""')
    expect(row.turns[0].waitingPrompt).toBe(waitingPrompt)
    const noSession = { ...row, sessionId: null, tool: null, plannedBlocks: [{ eventId: 'plan' }] }
    const noSessionTriage = [{
      itemId: 'event:plan', rowId: 'sample', eventId: 'plan', taskTitle: '核对结果',
      category: 'questioning', tool: 'event', sessionId: 'plan', canDirectReply: false, reasons: []
    }]
    const noReply = renderToStaticMarkup(createElement(MobileHomeView, {
      overview: buildHomeOverview([noSession], noSessionTriage, []), nowMs: 0, isReadOnly: false, onSendSessionReply: vi.fn()
    }))
    expect(noReply).not.toContain('data-triage-custom-input=""')
  })

  it('shows multiple independent decisions on home and keeps unrelated tasks in the full list', () => {
    const nowMs = new Date(2026, 11, 28, 9).getTime()
    const rows = ['questioning', 'questioning', 'error', 'answered', 'answering', 'completed'].map((status, i) => ({
      status, rowId: String(i), taskTitle: '核对清单 ' + i, tagName: '核对清单', plannedBlocks: [],
      turns: [{ waitingPrompt: '[交付包](</tmp/report/file…' }]
    }))
    const triage = rows
      .filter((r) => r.status === 'questioning' || r.status === 'error' || r.status === 'answered')
      .map((r) => ({
        itemId: `t-${r.rowId}`, rowId: r.rowId, taskTitle: r.taskTitle,
        category: r.status, tool: 'codex', sessionId: `s-${r.rowId}`, reasons: []
      }))
    const home = renderToStaticMarkup(createElement(MobileHomeView, {
      overview: buildHomeOverview(rows, triage, []), nowMs, isReadOnly: true,
      rows
    }))
    expect(home).toContain('待决策')
    expect(home.match(/data-mobile-triage-card="/g)).toHaveLength(1)
    expect(home).toContain('>1/4<')
    expect(home).toContain('data-mobile-triage-next=""')
    expect(home).toContain('核对清单 0')
    expect(home).not.toContain('今日日程')
    expect(home).not.toContain('查看全天')
    expect(home).toContain('交付包…')
    expect(home).not.toContain('report/file')
    expect(home).not.toContain('核对清单 4')
    expect(home).not.toContain('data-mobile-triage-submit=""')
    const scheduledRows = rows.map((row, i) => ({
      ...row,
      plannedBlocks: [{ eventId: `ev-${i}`, startAt: nowMs + i * 3600_000, endAt: nowMs + (i + 1) * 3600_000, calendarName: 'Work' }]
    }))
    const tasks = renderToStaticMarkup(createElement(MobileTaskListView, { rows: scheduledRows, day: nowMs, nowMs, projects: [], tags: [] }))
    for (const row of scheduledRows.slice(0, -1)) expect(tasks).toContain(row.taskTitle)
    expect(tasks).toContain('aria-expanded="false"')
    expect(tasks).not.toContain(scheduledRows[5].taskTitle)
    const completed = renderToStaticMarkup(createElement(MobileTaskListView, {
      rows: scheduledRows, day: nowMs, nowMs, filters: { query: '', project: '', tag: '', priority: '', statuses: ['completed'] }
    }))
    expect(completed).toContain(scheduledRows[5].taskTitle)
    expect(completed).not.toContain(scheduledRows[0].taskTitle)
    expect(tasks).not.toContain('#核对清单')
  })

  it('counts active, scheduled and completed tasks once per row across local midnight', () => {
    const at = (h: number) => new Date(2026, 11, 31, h).getTime()
    const blocks = [8, 10].map(h => ({ startAt: at(h), endAt: at(h + 1), eventId: String(h) }))
    const rows = [
      { rowId: 'done', status: 'completed', plannedBlocks: blocks, endedAt: at(11) },
      { rowId: 'live', status: 'answering', plannedBlocks: [], startedAt: at(-15) },
      { rowId: 'reply', status: 'questioning', plannedBlocks: [], lastMessageTs: at(0) },
      { rowId: 'old', status: 'completed', plannedBlocks: [], endedAt: at(-1) },
      { rowId: 'later', status: 'unlinked', plannedBlocks: [{ startAt: at(24), endAt: at(25) }] },
      { rowId: 'cancelled', status: 'cancelled', plannedBlocks: blocks }
    ]
    const day = buildToday(rows, at(12), new Set(['live']))
    expect(day.today.map(row => row.rowId)).toEqual(['done', 'live', 'reply'])
    expect(day.completed.map(row => row.rowId)).toEqual(['done'])
    expect(day.running.map(row => row.rowId)).toEqual(['live'])
  })

  it('keeps every decision category discoverable even when one queue is long', () => {
    const rows = [...Array(7).fill('error'), 'answered', 'questioning'].map((status, i) => ({
      rowId: String(i), taskTitle: '处理事项' + i, status, plannedBlocks: [], turns: []
    }))
    const triage = rows.map((r) => ({
      itemId: `t-${r.rowId}`, rowId: r.rowId, taskTitle: r.taskTitle,
      category: r.status, tool: 'codex', sessionId: `s-${r.rowId}`, reasons: []
    }))
    const html = renderToStaticMarkup(createElement(MobileHomeView, {
      rows, overview: buildHomeOverview(rows, triage, []), nowMs: 0
    }))
    expect(html.match(/data-mobile-triage-card="/g)).toHaveLength(1)
    expect(html).toContain('>1/9<')
    expect(html).toContain('全部 9')
    expect(html).toContain('阻塞 8')
    expect(html).toContain('待验收 1')
    expect(html).toContain('左右滑动切换')
  })

  it('shows the calendar and gantt view switcher with shared filters collapsed', () => {
    const day = new Date(2026, 11, 29, 9).getTime()
    const html = renderToStaticMarkup(createElement(MobileTaskListView, {
      rows: [{
        rowId: 'example', status: 'answered', taskTitle: '核对结果', sessionId: 'fixture',
        plannedBlocks: [{ eventId: 'ev-1', startAt: day, endAt: day + 3600_000, calendarName: 'Work' }]
      }],
      day, nowMs: day, projects: [], tags: []
    }))
    expect(html).toContain('aria-label="搜索任务、项目、标签..." aria-expanded="false"')
    expect(html).toContain('aria-label="更多筛选条件" aria-expanded="false"')
    expect(html).not.toContain('<select')
    expect(html).not.toContain('type="search"')
    expect(html).toContain('>待验收<')
    expect(html).not.toContain('data-mobile-tasks-view="list"')
    for (const mode of ['calendar', 'gantt']) {
      expect(html).toContain('data-mobile-tasks-view="' + mode + '"')
    }
    expect(html).toContain('aria-label="查看会话 · 核对结果"')
  })

  it('schedules all links of one task across calendar and gantt without duplicating the task', async () => {
    const { withTaskSchedule } = await vi.importActual<{
      withTaskSchedule: (rows: GanttRow[], taskKey: string, event: CalendarEventItem) => GanttRow[]
    }>('../src/renderer/src/components/mobile/mobile-tasks')
    const day = new Date(2026, 11, 29).getTime()
    const startAt = new Date(2026, 11, 29, 9).getTime()
    const event = { eventId: 'draft', startAt, endAt: startAt + 5400000, calendarName: 'Work' } as CalendarEventItem
    const rows = ['task', 'task', 'other'].map((taskKey, i) => ({
      rowId: String(i), taskKey, taskTitle: 'Review', status: 'answered', plannedBlocks: []
    })) as unknown as GanttRow[]
    const render = (view: string, items: GanttRow[], onSchedule?: () => void) =>
      renderToStaticMarkup(createElement(MobileTaskListView, { view, rows: items, day, nowMs: day, onSchedule }))
    expect(render('calendar', rows)).toContain('未排期')
    const updated = withTaskSchedule(rows, 'task', event)
    expect(updated.map(row => row.plannedBlocks.length)).toEqual([1, 1, 0])
    expect(withTaskSchedule(updated, 'task', event)).toEqual(updated)
    expect(rows[0].plannedBlocks).toEqual([])
    for (const view of ['calendar', 'gantt']) {
      const html = render(view, updated.slice(0, 1), vi.fn())
      expect(html).toContain('Review')
      expect(html).not.toContain('安排时间')
      expect(html).not.toContain('未排期')
      if (view === 'calendar') {
        expect(html).toContain('09:00')
        expect(html).toContain('10:30')
      }
    }
  })

  it('projects the same filtered tasks into one agenda and one seven-day timeline across New Year', () => {
    const at = (day: number, hour = 0) => new Date(2026, 11, day, hour).getTime()
    const block = { eventId: 'block', startAt: at(30, 15), endAt: at(33) }
    const task = { rowId: 'a', taskTitle: 'Check boundary', tool: 'codex', status: 'answered',
      projectName: 'Mobile', plannedBlocks: [block] }
    const rows = [task, { ...task, rowId: 'b', projectName: 'Other', taskTitle: 'Check filter' },
      { ...task, rowId: 'c', taskTitle: 'Check backlog', plannedBlocks: [] }]
    const render = (view: string, day = at(31)) => renderToStaticMarkup(createElement(MobileTaskListView, {
      view, rows, day, nowMs: at(31), events: [{ title: 'Unrelated meeting', ...block }],
      filters: { query: 'check', project: 'Mobile', tag: '', statuses: ['answered'], priority: '' }
    }))
    for (const mode of ['calendar', 'gantt']) {
      const html = render(mode)
      expect(html).toContain('Check boundary')
      expect(html).not.toContain('Check filter')
      expect(html).not.toContain('Unrelated meeting')
      expect(html).toContain('未排期')
    }
    expect(render('calendar')).not.toContain('Check backlog')
    expect(render('calendar')).not.toContain('当天任务')
    expect(render('calendar').match(/class="slotcard"/g)).toHaveLength(1)
    expect(render('gantt')).toContain('grid-column:3 / span 3')
    expect(render('calendar', at(33))).not.toContain('Check boundary')
    expect(render('calendar', at(32))).toContain('24:00')
    expect(rows[0].plannedBlocks[0]).toEqual(block)
  })

  it('keeps the calendar view panel collapsed and formats the mobile calendar in the selected language', () => {
    const previous = getLanguagePreference()
    const nowMs = new Date(2026, 11, 28, 12).getTime()
    try {
      for (const locale of ['en', 'zh-CN'] as const) {
        setLanguagePreference(locale)
        const calendar = renderToStaticMarkup(createElement(MobileCalendarView, {
          events: [], rows: [], nowMs, day: nowMs, isReadOnly: true
        }))
        expect(calendar).toContain(locale === 'en' ? 'Dec 2026' : '2026年12月')
        expect(calendar).toContain('aria-expanded="false"')
        expect(calendar).not.toContain('aria-expanded="true"')
        expect(calendar).toContain(locale === 'en' ? '>M<' : '>一<')
      }
    } finally {
      setLanguagePreference(previous)
    }
  })

  it('shows only weeks containing dates in the selected month and preserves the fetch buffer', () => {
    const monthGridDates = mobileCalendarMod.monthGridDates as (anchor: number) => number[]
    for (const [year, month, weeks] of [[2021, 2, 4], [2026, 12, 5], [2026, 3, 6], [2024, 2, 5]]) {
      const anchor = new Date(year, month - 1, 12).getTime()
      const days = monthGridDates(anchor)
      expect(days).toHaveLength(weeks * 7)
      expect(new Date(days[0]).getDay()).toBe(1)
      expect(new Date(days[days.length - 1]).getDay()).toBe(0)
      const inMonth = days.filter(ms => new Date(ms).getMonth() === month - 1)
      expect(inMonth).toHaveLength(new Date(year, month, 0).getDate())
      const range = computeCalendarFetchRange(anchor, 'month')
      expect(range.startAt).toBe(days[0])
      expect(range.endAt).toBeGreaterThan(days[days.length - 1])
    }
  })

  it('fits whole calendar title lines within the card after padding and time', () => {
    const layout = mobileCalendarMod.timedLabelLayout as (
      height: number, compact: boolean, showTime: boolean
    ) => { titleLines: number; lineHeight: number; timeVisible: boolean }
    expect(layout(56, true, false).titleLines).toBe(3)
    expect(layout(56, true, true).titleLines).toBe(2)
    for (const height of [24, 26, 44, 56, 58, 86]) {
      for (const compact of [true, false]) {
        const { titleLines, lineHeight, timeVisible } = layout(height, compact, true)
        expect(titleLines).toBeGreaterThanOrEqual(1)
        expect(titleLines * lineHeight + (timeVisible ? 16 : 0) + 6).toBeLessThanOrEqual(height)
      }
    }
  })

  it('preserves accessible time ranges but gives short calendar cards only a title', () => {
    const nowMs = new Date(2026, 11, 28, 9).getTime()
    const events = [30, 60].map((minutes, index) => ({
      eventId: `ev-${index}`, title: `Slot ${minutes}`, calendarName: 'Work', allDay: false,
      startAt: nowMs + index * 3600_000, endAt: nowMs + index * 3600_000 + minutes * 60_000
    }))
    const html = renderToStaticMarkup(createElement(MobileCalendarView, {
      events, rows: [], nowMs, day: nowMs, isReadOnly: true
    }))
    expect(html).toContain('aria-label="Slot 30 09:00–09:30"')
    expect(html).toContain('>Slot 30<')
    expect(html).not.toContain('>–09:30<')
    expect(html).toContain('aria-label="Slot 60 10:00–11:00"')
    expect(html).toContain('>–11:00<')
  })

  it('fits nearby events and the current time in the initial calendar viewport', () => {
    const scrollTop = mobileCalendarMod.calendarScrollTop as (
      height: number, nowMinutes: number | null, boxes: { topPx: number; heightPx: number }[]
    ) => number
    const boxes = [{ topPx: 720, heightPx: 118 }, { topPx: 765, heightPx: 313 }]
    const top = scrollTop(495, 17 * 60 + 12, boxes)
    expect(top).toBeLessThan(720)
    expect(top + 495).toBeGreaterThan(1078)
    expect(scrollTop(495, null, boxes)).toBeLessThan(720)
    expect(scrollTop(495, 30, [{ topPx: 15, heightPx: 58 }])).toBe(0)
    expect(scrollTop(495, 23 * 60, boxes)).toBe(1440 - 495)
    expect(scrollTop(495, null, [])).toBe(450)
  })

  it('keeps consecutive short events in distinct lanes until their visible cards clear', () => {
    const start = new Date(2026, 11, 28).getTime()
    const slots = [0, 15, 30].map(minute => ({
      startAt: start + minute * 60_000, endAt: start + (minute + 15) * 60_000
    } as CalendarEventItem))
    expect(layoutParallelDayEvents(start, slots).map(item => item.col)).toEqual([0, 1, 0])
    expect(slots[0].endAt).toBe(start + 15 * 60_000)
  })

  it('describes calendar-only creation when no agent is configured', () => {
    const Sheet = mobileCreateMod.MobileQuickCreateSheet as ComponentType<Record<string, unknown>>
    const html = renderToStaticMarkup(createElement(Sheet, {
      isOpen: true, projects: [], tags: [], agentOptions: []
    }))
    expect(html).toContain('>创建日程<')
    expect(html).not.toContain('立即执行任务')
    expect(html).toContain('指定时间')
  })

  it('reviews only the selected session and preserves the worktree on whole-task acceptance', async () => {
    const { acceptMobileTask } = await vi.importActual<{
      acceptMobileTask: (api: unknown, row: unknown, eventId: string, autos: unknown[]) => Promise<void>
    }>('../src/renderer/src/components/mobile/mobile-tasks')
    const api = { completeSubtask: vi.fn(async () => ({ ok: true })), setGanttCompletion: vi.fn() }
    const row = {
      taskKey: 'task', tool: 'codex', sessionId: 'fixture', bindingSource: 'manual',
      plannedBlocks: [{ eventId: 'plan' }], status: 'answered'
    }
    const autos = [{ eventId: 'plan' }]
    await acceptMobileTask(api, row, 'plan', [])
    await acceptMobileTask(api, row, 'plan', autos)
    await acceptMobileTask(api, { ...row, multipleSessions: true, automationSessionMatched: true }, 'plan', autos)
    expect(api.setGanttCompletion).toHaveBeenCalledTimes(3)
    expect(api.setGanttCompletion).toHaveBeenCalledWith(expect.objectContaining({
      taskKey: 'task', sessionId: 'fixture', eventId: 'plan', previous: null
    }))
    expect(api.completeSubtask).not.toHaveBeenCalled()
    await acceptMobileTask(api, { ...row, automationSessionMatched: true }, 'plan', autos)
    expect(api.completeSubtask).toHaveBeenCalledWith({ eventId: 'plan', closedReason: 'manual_accept' })
  })

  it('keeps the schedule and failure visible without exposing write actions on read-only tasks', async () => {
    const { MobileTaskDetailSheet } = await vi.importActual<{
      MobileTaskDetailSheet: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileTaskDetailSheet')
    const event = {
      eventId: 'sample', title: '检查日程', startAt: new Date(2026, 11, 28, 10, 30).getTime(),
      endAt: new Date(2026, 11, 28, 11, 15).getTime(), notes: '确认跨日任务的显示'
    }
    const row = {
      rowId: 'sample', status: 'error', plannedBlocks: [event], taskTitle: event.title,
      priority: 'P2', turns: [], projectName: 'Demo', tool: 'codex'
    }
    const render = (isReadOnly: boolean, agentTool = 'codex', sessionId: string | null = null) => renderToStaticMarkup(createElement(MobileTaskDetailSheet, {
      target: { row: { ...row, sessionId }, event, automation: { eventId: event.eventId, agentTool, status: 'failed' } },
      isReadOnly, view: 'calendar', errorSummary: '构建失败'
    }))
    const readOnly = render(true)
    expect(readOnly).toContain('10:30 – 11:15')
    expect(readOnly).toContain('待修复 · P2')
    expect(readOnly).toContain('构建失败')
    expect(readOnly).toContain(event.notes)
    expect(readOnly).not.toMatch(/发送追加指令|确认验收|重试执行|保存排期/)
    const editable = render(false)
    expect(editable).toContain('重试执行')
    expect(render(false, '')).not.toContain('重试执行')
    expect(editable).toContain('保存排期')
    expect(editable).toContain('追加到任务备注')
    expect(editable).not.toContain('发送追加指令')
    expect(render(false, '', 'manual-session')).toContain('发送追加指令')
    const backlog = renderToStaticMarkup(createElement(MobileTaskDetailSheet, {
      target: { row: { ...row, plannedBlocks: [] } }, isReadOnly: false, view: 'calendar'
    }))
    expect(backlog).not.toContain('task-followup')
  })

  it('opens pairing as a dismissible sheet only when another computer is already paired', () => {
    const render = (canCancel: boolean) => renderToStaticMarkup(createElement(MobileOnboardingView, {
      controller: {}, canCancel, initialUrl: 'https://desktop.example.com'
    }))
    expect(render(false)).not.toContain('role="dialog"')
    const sheet = render(true)
    expect(sheet).toContain('role="dialog"')
    expect(sheet).toContain('配对电脑')
    expect(sheet).toContain('取消')
    expect(sheet).toContain('one-time-code')
    expect(sheet).not.toContain('未启用 HTTPS')
  })

  it('counts blocked and review tasks once and keeps running tasks out of the badge', () => {
    const rows = ['answering', 'answered', 'completed', 'error'].map(status => ({
      rowId: status, taskTitle: status, status, plannedBlocks: [], turns: []
    }))
    const triage = [
      { itemId: 't-err', rowId: 'error', taskTitle: 'error', category: 'error', tool: 'event', reasons: [] },
      { itemId: 't-rev', rowId: 'answered', taskTitle: 'answered', category: 'answered', tool: 'codex', sessionId: 's-ans', reasons: [] }
    ]
    const overview = buildHomeOverview(rows, triage, [])
    expect(overview.attentionCount).toBe(2)
    expect(overview.cards.map(card => card.bucket)).toEqual(['error', 'review', 'running'])
    const html = renderToStaticMarkup(createElement(MobileHomeView, {
      overview, isReadOnly: true, nowMs: 0
    }))
    expect(html).toContain('待决策')
    expect(html.match(/data-mobile-triage-card="/g)).toHaveLength(1)
    expect(html).toContain('>1/2<')
    expect(html).not.toContain('data-mobile-triage-submit=""')
  })

  it('uses triageItems as the sole attention source and excludes stale historical answering rows from running', () => {
    const nowMs = new Date(2026, 11, 30, 12, 0).getTime()
    const eightDaysAgo = nowMs - 8 * 24 * 60 * 60_000
    const tenMinutesAgo = nowMs - 10 * 60_000
    const rows = [
      // Dismissed / completed historical rows excluded by TriageQueueService: must NEVER resurface
      { rowId: 'dismissed-q', taskTitle: 'Old Question', status: 'questioning', tool: 'antigravity', sessionId: 's1', plannedBlocks: [], turns: [], lastMessageTs: eightDaysAgo },
      { rowId: 'dismissed-err', taskTitle: 'Old Error', status: 'error', tool: 'agy', sessionId: 's2', plannedBlocks: [], turns: [], lastMessageTs: eightDaysAgo },
      { rowId: 'dismissed-ans', taskTitle: 'Old Answered', status: 'answered', tool: 'codex', sessionId: 's3', plannedBlocks: [], turns: [], lastMessageTs: eightDaysAgo },
      // Stale 8-day-old answering session with no live automation: must NOT count as running
      { rowId: 'stale-run', taskTitle: 'Stale Run', status: 'answering', tool: 'agy', sessionId: 's4', plannedBlocks: [], turns: [], startedAt: eightDaysAgo, lastMessageTs: eightDaysAgo },
      // Genuinely active answering session today: MUST count as running
      { rowId: 'live-run', taskTitle: 'Live Run', status: 'answering', tool: 'codex', sessionId: 's5', plannedBlocks: [], turns: [], startedAt: tenMinutesAgo, lastMessageTs: tenMinutesAgo }
    ]
    const overview = buildHomeOverview(rows, [], [], nowMs)
    expect(overview.attentionCount).toBe(0)
    expect(overview.cards.map((c) => c.id)).toEqual(['row:live-run'])
    expect(overview.cards.map((c) => c.bucket)).toEqual(['running'])
    const html = renderToStaticMarkup(createElement(MobileHomeView, {
      overview, rows, events: [], nowMs, isReadOnly: false
    }))
    expect(html).toContain('当前没有待处理的阻塞任务')
    expect(html).not.toContain('<article class="mobile-decision"')
    expect(html).toContain('1 项运行中')
  })

  it('generates valid QR matrices and SVG markup for pairing URLs', () => {
    const payload = 'calcode://pair?url=https%3A%2F%2Fcalcode.example.com&code=A7K9P2&v=1'
    const matrix = generateQrMatrix(payload)
    expect(matrix.version).toBeGreaterThanOrEqual(2)
    expect(matrix.size).toBe(17 + matrix.version * 4)
    const svg = generateQrSvg(payload)
    expect(svg).toContain('<svg ')
    expect(svg).toContain('<path ')
  })

  it('enforces explicit API whitelist and blocks desktop-internal/secret channels', () => {
    for (const channel of [IPC_REQUESTS.language, IPC_REQUESTS.refreshSessions, IPC_REQUESTS.getAgentStatuses]) {
      expect(getRemoteChannelPolicy(channel)).toBeNull()
    }
    expect(getRemoteChannelPolicy(IPC_REQUESTS.saveCalendarDrafts)).toBeNull()
    expect(getRemoteChannelPolicy(IPC_REQUESTS.getSettings)).toBeNull()
    expect(getRemoteChannelPolicy(IPC_REQUESTS.listExecutionSkills)).toMatchObject({
      scope: 'read', sensitive: false
    })
    expect(getRemoteChannelPolicy(IPC_REQUESTS.saveLlmProvider)).toBeNull()
    expect(getRemoteChannelPolicy(IPC_REQUESTS.pickTaskChatImages)).toBeNull()
    expect(getRemoteChannelPolicy(IPC_REQUESTS.revokeAllRemoteDevices)).toBeNull()

    expect(getRemoteChannelPolicy(IPC_REQUESTS.scheduleExistingTask)).toMatchObject({
      scope: 'operate', idempotent: true, sensitive: false
    })
    expect(getRemoteChannelPolicy(IPC_REQUESTS.rescheduleCalendarEvent)).toMatchObject({
      scope: 'operate',
      idempotent: true,
      sensitive: false
    })
    expect(getRemoteChannelPolicy(IPC_REQUESTS.completeSubtask)).toMatchObject({
      scope: 'operate',
      sensitive: true,
      idempotent: true
    })
    expect(getRemoteChannelPolicy(IPC_REQUESTS.getQuotaSnapshot)).toMatchObject({
      scope: 'read', sensitive: false
    })
    expect(getRemoteChannelPolicy(IPC_REQUESTS.refreshQuota)).toMatchObject({
      scope: 'read', sensitive: false
    })
    expect(getRemoteChannelPolicy(IPC_REQUESTS.getDashboardSnapshot)).toMatchObject({
      scope: 'read', sensitive: false
    })
    expect(isRemoteScopeAllowed('read', 'read')).toBe(true)
    expect(isRemoteScopeAllowed('read', 'operate')).toBe(false)
    expect(isRemoteScopeAllowed('operate', 'operate')).toBe(true)
  })

  it('validates remote URLs and restricts HTTP strictly to loopback, RFC1918, and Tailscale CGNAT', () => {
    expect(validateRemoteUrl('https://calcode.example.com/')).toEqual({
      ok: true,
      baseUrl: 'https://calcode.example.com',
      isInsecureHttp: false
    })
    expect(validateRemoteUrl('http://127.0.0.1:18420')).toMatchObject({ ok: true, isInsecureHttp: true })
    expect(validateRemoteUrl('http://192.168.1.20:18420')).toMatchObject({ ok: true, isInsecureHttp: true })
    expect(validateRemoteUrl('http://100.88.12.5:18420')).toMatchObject({ ok: true, isInsecureHttp: true })
    expect(validateRemoteUrl('http://calcode.example.com').ok).toBe(false)
    expect(validateRemoteUrl('http://8.8.8.8:18420').ok).toBe(false)
    expect(isTrustedPrivateHost('10.0.2.2')).toBe(true)
    expect(isTrustedPrivateHost('172.32.0.1')).toBe(false)
    expect(normalizePublicUrl('http://calcode.example.com')).toBe('')
  })

  it('reports invalid publicUrl error instead of silently wiping publicUrl in updateConfig', async () => {
    const cache = createMemoryCache()
    const service = new RemoteAccessService({
      cache,
      invokeChannel: () => ({ ok: true })
    })
    await service.updateConfig({ publicUrl: 'https://calcode.example.com' })
    const afterInvalid = await service.updateConfig({ publicUrl: 'http://calcode.example.com' })
    expect(afterInvalid.config.publicUrl).toBe('https://calcode.example.com')
    expect(afterInvalid.lastError).toContain('HTTPS')
  })

  it('completes pairing with approval, enforces confirm/idempotency, SSE replay/resync, SSE rate-limit & revoke-all', async () => {
    const cache = createMemoryCache()
    let execCount = 0
    const service = new RemoteAccessService({
      cache,
      hostName: 'Test-Mac',
      platform: 'macos',
      invokeChannel: async (ch, args) => {
        if (ch === IPC_REQUESTS.getBoard) return args
        if (ch === IPC_REQUESTS.createScheduledTask) {
          execCount += 1
          return { ok: true, n: execCount }
        }
        return { ok: true }
      }
    })

    // Preflight OPTIONS from Android WebViewAssetLoader origin returns Private Network Access header
    const preflight = await dispatchMockHttp(service, {
      method: 'OPTIONS',
      path: '/api/health',
      headers: {
        origin: 'https://appassets.androidplatform.net',
        'access-control-request-method': 'GET',
        'access-control-request-private-network': 'true'
      }
    })
    expect(preflight.statusCode).toBe(204)
    expect(preflight.headers['access-control-allow-origin']).toBe('https://appassets.androidplatform.net')
    expect(preflight.headers['access-control-allow-private-network']).toBe('true')

    const code = service.generatePairingCode({ scope: 'operate', ttlSeconds: 300 })
    const reqRes = await dispatchMockHttp(service, {
      method: 'POST',
      path: '/api/pair/request',
      body: { code: code.code, deviceName: 'Pixel 9', devicePlatform: 'android' }
    })
    expect(reqRes.statusCode).toBe(202)
    const { requestId, pollSecret } = reqRes.json() as { requestId: string; pollSecret: string }

    const approved = service.approvePairingRequest(requestId, 'operate')
    expect(approved.ok).toBe(true)

    const poll1 = await dispatchMockHttp(service, {
      method: 'POST',
      path: '/api/pair/poll',
      body: { requestId, pollSecret }
    })
    expect(poll1.statusCode).toBe(200)
    const token = String(poll1.json().token)
    expect(token.startsWith('ccr_')).toBe(true)

    // Second poll fails because plaintext token is wiped after single delivery
    const poll2 = await dispatchMockHttp(service, {
      method: 'POST',
      path: '/api/pair/poll',
      body: { requestId, pollSecret }
    })
    expect(poll2.statusCode).toBe(404)

    const malformed = await dispatchMockHttp(service, {
      method: 'POST', path: '/api/rpc/%',
      headers: { authorization: 'Bearer ' + token }
    })
    expect(malformed.statusCode).toBe(400)
    const remoteBoard = await dispatchMockHttp(service, {
      method: 'POST',
      path: '/api/rpc/' + encodeURIComponent(IPC_REQUESTS.getBoard),
      headers: { authorization: 'Bearer ' + token },
      body: { args: [10, 20, { background: false }] }
    })
    expect(remoteBoard.json().result).toEqual([10, 20, { background: true }])

    // Sensitive channel without X-CalCode-Confirm returns 428
    const unconfirmed = await dispatchMockHttp(service, {
      method: 'POST',
      path: `/api/rpc/${encodeURIComponent(IPC_REQUESTS.completeSubtask)}`,
      headers: { authorization: `Bearer ${token}`, 'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION) },
      body: { args: [{ eventId: 'ev-1' }] }
    })
    expect(unconfirmed.statusCode).toBe(428)

    // Idempotency deduplication
    const idem1 = await dispatchMockHttp(service, {
      method: 'POST',
      path: `/api/rpc/${encodeURIComponent(IPC_REQUESTS.createScheduledTask)}`,
      headers: {
        authorization: `Bearer ${token}`,
        'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION),
        'x-idempotency-key': 'idem-abc'
      },
      body: { args: [{ title: 'T1' }] }
    })
    const idem2 = await dispatchMockHttp(service, {
      method: 'POST',
      path: `/api/rpc/${encodeURIComponent(IPC_REQUESTS.createScheduledTask)}`,
      headers: {
        authorization: `Bearer ${token}`,
        'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION),
        'x-idempotency-key': 'idem-abc'
      },
      body: { args: [{ title: 'T1' }] }
    })
    expect(idem1.statusCode).toBe(200)
    expect(idem2.headers['x-idempotent-replay']).toBe('1')
    expect(execCount).toBe(1)

    // SSE ticket + stream + revokeAllDevices instant push & disconnect
    const ticketRes = await dispatchMockHttp(service, {
      method: 'POST',
      path: '/api/events/ticket',
      headers: { authorization: `Bearer ${token}` }
    })
    const ticket = String(ticketRes.json().ticket)
    const sse = openMockSse(service, `/api/events?ticket=${encodeURIComponent(ticket)}`)
    expect(sse.statusCode).toBe(200)
    expect(sse.headers['x-accel-buffering']).toBe('no')

    service.broadcastEvent('onBoardUpdated', [{ rows: [], warnings: [], lastSyncedAt: 1, window: { start: 1, end: 2 } }])
    expect(sse.text()).toContain('event: calcode:resync')
    expect(sse.text()).not.toContain('"rows"')
    service.broadcastEvent('onTriageUpdated', [])
    expect(sse.text()).toContain('event: triage:updated')

    const revoked = service.revokeAllDevices()
    expect(revoked).toEqual({ ok: true, revokedCount: 1 })
    expect(sse.text()).toContain('event: calcode:revoked')
    expect(sse.res.writableEnded).toBe(true)

    const afterRevoke = await dispatchMockHttp(service, {
      method: 'GET',
      path: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` }
    })
    expect(afterRevoke.statusCode).toBe(401)
    expect(afterRevoke.json().code).toBe('DEVICE_REVOKED')

    // SSE endpoint rate limiting (30/min per IP)
    let rateLimited = false
    for (let i = 0; i < 35; i++) {
      const attempt = openMockSse(service, '/api/events', {}, '10.0.0.99')
      if (attempt.statusCode === 429) {
        rateLimited = true
        break
      }
    }
    expect(rateLimited).toBe(true)
  })

  it('atomically updates schedule, title, notes, and priority while preserving unrelated pendingOps', () => {
    const db = new AppCacheDb(':memory:')
    const now = Date.now()
    db.saveLocalCalendarCache({
      events: [
        {
          eventId: 'ev-1',
          baseEventId: 'ev-1',
          title: 'Original Title',
          projectName: 'calcode',
          calendarName: 'Work',
          calendarType: 'local',
          calendarColor: '#245BDB',
          startAt: now + 3600_000,
          endAt: now + 7200_000,
          allDay: false,
          notes: 'old notes',
          isRecurring: false,
          isReadOnly: false
        },
        {
          eventId: 'ev-2',
          baseEventId: 'ev-2',
          title: 'Unrelated',
          projectName: 'calcode',
          calendarName: 'Work',
          calendarType: 'local',
          calendarColor: '#245BDB',
          startAt: now + 10800_000,
          endAt: now + 14400_000,
          allDay: false,
          notes: '',
          isRecurring: false,
          isReadOnly: false
        }
      ],
      pendingOps: [
        {
          kind: 'update',
          eventId: 'ev-2',
          input: {
            eventId: 'ev-2',
            baseEventId: 'ev-2',
            title: 'Unrelated Edited',
            startAt: now + 10800_000,
            endAt: now + 14400_000,
            allDay: false,
            notes: 'preserve me',
            calendarName: 'Work'
          }
        }
      ],
      calendars: [{ name: 'Work', color: '#245BDB', allowsModifications: true, type: 'local' }],
      defaultCalendarName: 'Work',
      updatedAt: now
    })

    const res = rescheduleCalendarEventAtomic(db, {
      eventId: 'ev-1',
      startAt: now + 5400_000,
      endAt: now + 9000_000,
      title: 'Updated Title',
      notes: 'updated notes',
      priority: 'P0'
    })
    if (!res.ok) throw new Error(res.error)
    expect(db.getCalendarAutomation('ev-1')?.priority).toBe('P0')
    expect(res.event?.title).toBe('Updated Title')
    expect(res.event?.notes).toBe('updated notes')
    const ops = db.getLocalCalendarCache().pendingOps
    expect(ops).toHaveLength(2)
    expect(ops.some((op) => op.kind === 'update' && op.eventId === 'ev-2')).toBe(true)

    const preserved = db.getLocalCalendarCache().pendingOps
    const priorityOnly = rescheduleCalendarEventAtomic(db, {
      eventId: 'ev-1', startAt: res.event.startAt, endAt: res.event.endAt, priority: 'P2'
    })
    expect(priorityOnly.ok).toBe(true)
    expect(db.getLocalCalendarCache().pendingOps).toEqual(preserved)
    expect(db.getCalendarAutomation('ev-1')).toMatchObject({
      priority: 'P2', description: 'updated notes', autoCreateSession: false
    })

    // Also verify rescheduling a local pending-create task (only in pendingOps, not in base cache.events)
    const createdLocal = db.createLocalCalendarEvent({
      title: 'Local Scheduled Task',
      projectName: 'calcode',
      startAt: now + 3600_000,
      endAt: now + 7200_000,
      allDay: false,
      notes: 'initial',
      calendarName: 'Work'
    })
    const localRes = rescheduleCalendarEventAtomic(db, {
      eventId: createdLocal.eventId,
      startAt: now + 10_800_000,
      endAt: now + 14_400_000,
      title: 'Local Task Moved',
      notes: 'moved'
    })
    expect(localRes.ok).toBe(true)
    const freshCache = db.getLocalCalendarCache()
    const effectiveAfter = applyPendingOpsToEvents(
      freshCache.events,
      freshCache.pendingOps,
      freshCache.calendars,
      freshCache.defaultCalendarName
    )
    const moved = effectiveAfter.find((e) => e.eventId === createdLocal.eventId)
    expect(moved).toMatchObject({
      title: 'Local Task Moved',
      notes: 'moved',
      startAt: now + 10_800_000,
      endAt: now + 14_400_000
    })
    db.close()
  })

  it('registers remote IPC handlers cleanly including revokeAllRemoteDevices', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>()
    registerRemoteAccessIpc({
      deps: { remoteAccessService: undefined } as unknown as Parameters<typeof registerRemoteAccessIpc>[0]['deps'],
      handle: ((method: string, fn: (...args: unknown[]) => unknown) => {
        handlers.set(method, fn)
      }) as Parameters<typeof registerRemoteAccessIpc>[0]['handle']
    })
    expect(handlers.has('revokeAllRemoteDevices')).toBe(true)
    expect(handlers.get('revokeAllRemoteDevices')?.()).toEqual({ ok: false, revokedCount: 0 })
  })

  it('retries a rate-limited mobile history read once after Retry-After, never a send', async () => {
    const limited = () => Response.json({ ok: false, code: 'RATE_LIMITED', error: 'Rate limit exceeded' },
      { status: 429, headers: { 'retry-after': '2' } })
    const history = vi.fn().mockImplementationOnce(limited)
      .mockResolvedValueOnce(Response.json({ ok: true, result: [{ id: 'recent' }] }))
      .mockImplementation(limited)
    const send = vi.fn().mockImplementation(limited)
    const client = new RemoteClientController({
      storage: createMemoryStorage(),
      fetchImpl: async (url: string, init: RequestInit) => {
        if (url.endsWith('task-chat%3Ahistory')) return history(init.body)
        if (url.endsWith('task-chat%3Asend')) return send()
        return Response.json({ ok: true, identity: makeIdentity(), ticket: 'ticket' })
      }
    })
    try {
      await client.addOrSelectHost({
        baseUrl: 'https://example.test', deviceId: 'fixture', token: 'fixture', identity: makeIdentity()
      })
      vi.useFakeTimers()
      const read = expect(client.api.getTaskChatHistory({ limit: 8 })).resolves.toEqual([{ id: 'recent' }])
      await vi.advanceTimersByTimeAsync(1999)
      expect(history).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      await read
      expect(history.mock.calls[1]).toEqual(history.mock.calls[0])

      const failed = expect(client.api.getTaskChatHistory()).rejects.toMatchObject({ code: 'RATE_LIMITED' })
      await vi.advanceTimersByTimeAsync(2000)
      await failed
      expect(history).toHaveBeenCalledTimes(4)
      await expect(client.api.sendTaskChatMessage({ text: 'hello' })).rejects.toMatchObject({ status: 429 })
      expect(send).toHaveBeenCalledTimes(1)
      expect(client.getSnapshot().status).toBe('connected')
    } finally {
      vi.useRealTimers()
      client.dispose()
    }
  })

  it.each(['auth', 'ticket', 'rpc'])('ignores a late %s response from the previous desktop', async (stage) => {
    let release!: (res: Response) => void
    const delayed = new Promise<Response>(resolve => { release = resolve })
    const stream = { close: vi.fn(), addEventListener: vi.fn(), onerror: null as (() => void) | null }
    const createEventSource = vi.fn(() => ({ ...stream }))
    const client = new RemoteClientController({
      storage: createMemoryStorage(),
      createEventSource,
      fetchImpl: async (url: string) => {
        const hostName = new URL(url).hostname
        if (hostName === 'a.example.com' && url.includes('/api/' + (stage === 'ticket' ? 'events' : stage))) {
          return delayed
        }
        return Response.json({ ok: true, identity: makeIdentity({ hostName }), ticket: 'ticket' })
      }
    })
    const select = (hostName: string) => client.addOrSelectHost({
      baseUrl: 'https://' + hostName, deviceId: 'fixture', token: 'fixture', identity: makeIdentity({ hostName })
    })
    try {
      const connecting = select('a.example.com')
      if (stage === 'ticket') await vi.waitFor(() => expect(client.getSnapshot().status).toBe('connected'))
      if (stage === 'rpc') await connecting
      const oldRpc = stage === 'rpc' ? client.api.listProjects() : null
      const oldSource = createEventSource.mock.results[0]?.value
      await select('b.example.com')
      release(stage === 'rpc' ? Response.json({ ok: false }, { status: 401 }) :
        Response.json({ ok: true, identity: makeIdentity({ hostName: 'a.example.com' }), ticket: 'late' }))
      await connecting
      if (oldRpc) await expect(oldRpc).rejects.toMatchObject({ code: 'HOST_CHANGED' })
      oldSource?.onerror?.()
      expect(client.getSnapshot()).toMatchObject({ status: 'connected', identity: { hostName: 'b.example.com' } })
      expect(createEventSource).toHaveBeenCalledTimes(stage === 'rpc' ? 2 : 1)
    } finally {
      client.dispose()
    }
  })

  it('preserves the Electron preload API and installs the mobile bridge only once', () => {
    const install = remoteClientMod.installRemoteClientBridgeIfNeeded as () => { dispose(): void } | null
    const desktop = { api: {} }
    vi.stubGlobal('window', desktop)
    expect(install()).toBeNull()
    expect(isRemoteRendererMode()).toBe(false)
    vi.stubGlobal('window', {})
    const controller = install()
    expect(isRemoteRendererMode()).toBe(true)
    expect(install()).toBe(controller)
    controller?.dispose()
  })

  it('handles broken Node localStorage stub safely and renders Onboarding, Profile, Home, Calendar, Gantt, Chat', async () => {
    // Regression: Node 25 exposes a global localStorage object without .getItem when --localstorage-file is invalid
    vi.stubGlobal('localStorage', {} as Storage)
    expect(getSavedThemeMode()).toBe('system')

    const storage = createMemoryStorage()
    const controller = new RemoteClientController({
      storage,
      secureStorage: storage,
      fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch
    })

    // Onboarding renders manual 6-char flow & private-HTTP warning only for private HTTP
    const httpOnboarding = renderToStaticMarkup(
      createElement(MobileOnboardingView, {
        controller,
        initialUrl: 'http://192.168.1.5:18420',
        initialCode: 'A7K9P2'
      })
    )
    expect(httpOnboarding).toContain('未启用 HTTPS')
    expect(httpOnboarding).toContain('A7K9P2')
    expect(httpOnboarding.toLowerCase()).toContain('autocomplete="one-time-code"')
    expect(httpOnboarding).toContain('设备名称与备注')
    expect(httpOnboarding).not.toContain('扫码配对')

    // Profile renders protocol_mismatch badge distinctly (not "电脑离线")
    const mismatchProfile = renderToStaticMarkup(
      createElement(MobileProfileView, {
        controller,
        snapshot: {
          status: 'protocol_mismatch',
          activeHost: {
            id: 'h1',
            label: 'Mac',
            baseUrl: 'https://calcode.example.com',
            deviceId: 'd1',
            token: 't1',
            scope: 'operate',
            hostName: 'Mac',
            platform: 'macos',
            createdAt: 1,
            lastConnectedAt: 1
          },
          hosts: [],
          identity: null,
          lastSyncAt: 1,
          lastEventSeq: 1,
          lastError: 'mismatch',
          reconnectAttempt: 0,
          networkOnline: true,
          isInsecureHttp: false
        },
        onOpenPairFlow: () => {},
        onToast: () => {}
      })
    )
    expect(mismatchProfile).toContain('协议不兼容')
    expect(mismatchProfile).not.toContain('>电脑离线<')

    // MobileChatView shows read-only notice and uses mobile-chat-surface (no hardcoded bg-white)
    vi.stubGlobal('window', {
      innerWidth: 390,
      innerHeight: 844,
      __calcodeRemoteController: controller,
      api: controller.api
    })
    const readOnlyChatHtml = renderToStaticMarkup(
      createElement(MobileChatView, {
        mainChat: true,
        onMainChat: () => {},
        onTask: () => {},
        rows: [],
        triageItems: [],
        attachedRows: [],
        attachedEvents: [],
        isReadOnly: true,
        selectedSessionRowId: null,
        onSelectSessionRowId: () => {},
        onToggleAttachRow: () => {},
        onRemoveAttachedRow: () => {},
        onRemoveAttachedEvent: () => {},
        onClearChatAttachments: () => {},
        windowStart: 0,
        windowEnd: 1000,
        nowMs: 500,
        onSelectRowById: () => {},
        onOpenCalendarDate: () => {},
        onRefreshTriage: () => {},
        onBoardChanged: () => {},
        onCalendarMutated: () => {},
        onSummaryUpdated: () => {},
        onToast: () => {}
      })
    )
    expect(readOnlyChatHtml).toContain('mobile-chat-surface')
    expect(readOnlyChatHtml).toContain('当前设备为只读权限')

    const nowMs = Date.UTC(2026, 11, 28, 12, 0, 0)
    // MobileHomeView & MobileCalendarView & MobileAppShell SSR smoke
    const homeHtml = renderToStaticMarkup(
      createElement(MobileHomeView, {
        overview: buildHomeOverview([], [], []),
        isLoading: false,
        isReadOnly: false,
        nowMs,
        onOpenSession: () => {},
        onOpenTaskDetail: () => {},
        onQuickReplyTriage: async () => {},
        onRetryTask: async () => {},
        onStopTask: async () => {},
        onAcceptTask: async () => {}
      })
    )
    expect(homeHtml).toContain('当前没有待处理的阻塞任务')

    const dayStart = new Date(2026, 11, 28, 0, 0, 0).getTime()
    const overlapping = layoutParallelDayEvents(dayStart, [
      {
        eventId: 'a',
        baseEventId: 'a',
        title: 'A',
        projectName: null,
        calendarName: 'Work',
        calendarType: 'local',
        startAt: dayStart + 10 * 3600_000,
        endAt: dayStart + 11 * 3600_000,
        allDay: false,
        notes: '',
        isRecurring: false,
        isReadOnly: false
      },
      {
        eventId: 'b',
        baseEventId: 'b',
        title: 'B',
        projectName: null,
        calendarName: 'Work',
        calendarType: 'local',
        startAt: dayStart + 10.5 * 3600_000,
        endAt: dayStart + 12 * 3600_000,
        allDay: false,
        notes: '',
        isRecurring: false,
        isReadOnly: false
      }
    ])
    expect(overlapping.map((o) => o.colCount)).toEqual([2, 2])
    expect(new Set(overlapping.map((o) => o.col)).size).toBe(2)

    const range = computeCalendarFetchRange(dayStart, 'month')
    expect(range.endAt - range.startAt).toBe(42 * 86_400_000)

    const calHtml = renderToStaticMarkup(
      createElement(MobileCalendarView, {
        day: nowMs,
        events: [],
        rows: [],
        nowMs,
        isReadOnly: false,
        onSelectEvent: () => {},
        onCreateAtSlot: () => {},
        onRescheduleEvent: async () => {}
      })
    )
    expect(calHtml).toContain('data-mobile-calendar-mode="day" aria-pressed="true"')
    expect(calHtml).toContain('data-mobile-calendar-mode="3day" aria-pressed="false"')

    const merged = mergeCalendarRanges([{ start: 0, end: 10 }], { start: 20, end: 30 })
    expect(merged).toEqual([
      { start: 0, end: 10 },
      { start: 20, end: 30 }
    ])
    expect(isCalendarRangeCovered(merged, 2, 8)).toBe(true)
    expect(isCalendarRangeCovered(merged, 8, 22)).toBe(false)

    // Saved hosts filters out invalid public HTTP entries
    const seeded = createMemoryStorage()
    seeded.setItem(
      REMOTE_HOSTS_STORAGE_KEY,
      JSON.stringify([
        { id: 'ok-https', baseUrl: 'https://calcode.example.com', token: 't1' },
        { id: 'bad-http', baseUrl: 'http://calcode.example.com', token: 't2' },
        { id: 'ok-lan', baseUrl: 'http://192.168.1.5:18420', token: 't3' }
      ])
    )
    expect(loadSavedHosts(seeded).map((h) => h.id)).toEqual(['ok-https', 'ok-lan'])

    expect(parsePairingPayload('calcode://pair?url=https%3A%2F%2Fcalcode.example.com&code=A7K9P2&v=1')).toEqual({
      url: 'https://calcode.example.com',
      code: 'A7K9P2',
      protocolVersion: 1
    })

    // Probe rejects public HTTP before hitting network
    const probeRes = await probeRemoteHost('http://calcode.example.com')
    expect(probeRes.ok).toBe(false)

    expect(isRemoteRendererMode()).toBe(true)
    expect(await pickBrowserImageFiles(undefined)).toEqual([])

    // Deep-link subscription via controller
    await controller.addOrSelectHost({
      baseUrl: 'https://calcode.example.com',
      deviceId: 'd1',
      token: 't1',
      identity: makeIdentity()
    })
    const receivedLinks: string[] = []
    controller.onDeepLink((u) => receivedLinks.push(u))
    const shellHtml = renderToStaticMarkup(createElement(MobileAppShell, { controller }))
    expect(shellHtml).toContain('data-mobile-shell')

    controller.dispose()
  })

  it('keeps desktop Electron CSP strict and injects mobile CSP/meta only in Android staged index.html', () => {
    const desktopHtml = readFileSync(resolve(process.cwd(), 'src/renderer/index.html'), 'utf8')
    expect(desktopHtml).toContain("connect-src 'self' ws://localhost:* http://localhost:*")
    expect(desktopHtml).not.toContain('connect-src \'self\' https: http:')

    const androidHtml = buildAndroidMod.patchAndroidIndexHtml(desktopHtml)
    expect(androidHtml).toContain('viewport-fit=cover')
    expect(androidHtml).toContain('interactive-widget=resizes-content')
    expect(androidHtml).toContain("connect-src 'self' https: http: ws://localhost:* http://localhost:*")

    // Downlevel Tailwind v4 CSS for older Android WebViews (Chrome < 99 lacks @layer, < 104 lacks translate, < 111 lacks oklch)
    const sampleTw4 = `
      @layer theme, base, utilities;
      @layer base { button { background: transparent; } }
      @layer utilities {
        .card { color: oklch(62% 0.2 260); & > span { display: flex; } }
        .sheet { max-height: 88dvh; }
        .-translate-y-1\\/2 { --tw-translate-y: -50%; translate: var(--tw-translate-x) var(--tw-translate-y); }
      }
    `
    const downleveled = buildAndroidMod.downlevelAndroidCss(sampleTw4, 'test.css')
    expect(downleveled).not.toContain('@layer')
    expect(downleveled).not.toContain('oklch(')
    expect(downleveled).not.toContain('dvh')
    expect(downleveled).toContain('max-height:88vh')
    expect(downleveled).toMatch(/transform:translate\(var\(--tw-translate-x,\s*0\),\s*var\(--tw-translate-y,\s*0\)\)/)
    expect(downleveled).toContain('.card>span')
  })

  it('delivers native Android dictation and actionable errors locally without forwarding audio to the host', async () => {
    const invoke = vi.fn(() => JSON.stringify({ ok: true, result: { ok: true } }))
    const runtime = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      AndroidCalCodeBridge: { invoke },
      __calcodeDispatchNativeEvent: vi.fn() as (channel: string, payload: string) => void
    }
    vi.stubGlobal('window', runtime)
    const fetchImpl = vi.fn()
    const client = new RemoteClientController({ storage: createMemoryStorage(), fetchImpl })
    const onVoice = vi.fn()
    const emit = (event: object) => runtime.__calcodeDispatchNativeEvent(IPC_EVENTS.onVoiceInputEvent, JSON.stringify([event]))
    try {
      client.api.onVoiceInputEvent(onVoice)
      await expect(client.api.startVoiceInput('zh-CN')).resolves.toEqual({ ok: true })
      expect(invoke).toHaveBeenCalledWith('voice:start', '["zh-CN"]')
      emit({ type: 'partial', text: '测试' })
      await client.api.stopVoiceInput()
      expect(invoke).toHaveBeenLastCalledWith('voice:stop', '[]')
      emit({ type: 'final', text: '测试完成' })
      expect(onVoice.mock.calls).toEqual([[{ type: 'partial', text: '测试' }], [{ type: 'final', text: '测试完成' }]])
      for (const [reason, message] of [
        ['retry-system', '再点一次麦克风'],
        ['no-match', '靠近麦克风'],
        ['permission', '系统设置'],
        ['unavailable', '输入法听写'],
        ['network', '网络异常'],
        ['network-timeout', '网络异常'],
        ['server', '返回错误'],
        ['server-disconnected', '返回错误'],
        ['client', '客户端异常'],
        ['language-unsupported', '语音包'],
        ['language-unavailable', '语音包'],
        ['rate-limit', '过于频繁']
      ]) {
        emit({ type: 'error', error: reason })
        expect(onVoice).toHaveBeenLastCalledWith({ type: 'error', error: expect.stringContaining(message) })
      }
      emit({ type: 'error', error: 'network', code: 2, service: 'com.miui.voiceassist' })
      expect(onVoice).toHaveBeenLastCalledWith({
        type: 'error',
        error: expect.stringMatching(/网络异常.*code 2.*com\.miui\.voiceassist/)
      })
      emit({ type: 'error', error: 'client', code: 5 })
      expect(onVoice).toHaveBeenLastCalledWith({
        type: 'error',
        error: expect.stringMatching(/客户端异常.*code 5/)
      })
      expect(fetchImpl).not.toHaveBeenCalled()
    } finally {
      client.dispose()
    }
  })

  it('keeps the Android recognizer open for final results and recovers partial text on no match', () => {
    const root = resolve(process.cwd(), 'android/app/src/main')
    const bridge = readFileSync(resolve(root, 'java/com/calcode/android/CalCodeBridge.kt'), 'utf8')
    const manifest = readFileSync(resolve(root, 'AndroidManifest.xml'), 'utf8')
    const endOfSpeech = bridge.slice(bridge.indexOf('override fun onEndOfSpeech'), bridge.indexOf('override fun onError'))
    expect(endOfSpeech).toContain('waitForProvider()')
    expect(endOfSpeech).not.toContain('voiceEvent("stopped"')
    expect(bridge).toContain('SpeechRecognizer.ERROR_NO_MATCH')
    expect(bridge).toContain('voiceEvent("final", lastPartial)')
    expect(bridge).toContain('firstOrNull { it.isNotBlank() }')
    expect(bridge).not.toContain('Speech error (')
    expect(manifest).toContain('android.speech.action.RECOGNIZE_SPEECH')
  })

  it('sizes the Android WebView through its parent and handles the IME inset only once', () => {
    const root = resolve(process.cwd(), 'android/app/src/main')
    const activity = readFileSync(resolve(root, 'java/com/calcode/android/MainActivity.kt'), 'utf8')
    const manifest = readFileSync(resolve(root, 'AndroidManifest.xml'), 'utf8')
    expect(manifest).toContain('android:windowSoftInputMode="adjustResize"')
    expect(activity).toContain('addView(webView)')
    expect(activity).not.toContain('setContentView(webView)')
    expect(activity).toContain('ViewCompat.setOnApplyWindowInsetsListener(viewport)')
    expect(activity).toContain('insets.getInsets(ime).bottom')
    expect(activity).toContain('view.setPadding(sysBars.left, 0, sysBars.right, keyboardHeight)')
    expect(activity).toContain('(sysBars.bottom - keyboardHeight).coerceAtLeast(0)')
    expect(activity).toContain('setInsets(bars or ime, Insets.NONE)')
  })

  it('ships complete Android native shell assets (Deep Link, RECORD_AUDIO permission, Edge-to-Edge Insets, ProGuard, Gradle wrapper)', () => {
    const root = process.cwd()
    const mainActivity = readFileSync(
      resolve(root, 'android/app/src/main/java/com/calcode/android/MainActivity.kt'),
      'utf8'
    )
    const bridge = readFileSync(
      resolve(root, 'android/app/src/main/java/com/calcode/android/CalCodeBridge.kt'),
      'utf8'
    )
    const secureStore = readFileSync(
      resolve(root, 'android/app/src/main/java/com/calcode/android/SecureRemoteStore.kt'),
      'utf8'
    )
    const manifest = readFileSync(resolve(root, 'android/app/src/main/AndroidManifest.xml'), 'utf8')

    expect(manifest).toContain('android:launchMode="singleTop"')
    expect(manifest).toContain('android:icon="@mipmap/ic_launcher"')
    expect(mainActivity).toContain('override fun onNewIntent')
    expect(mainActivity).toContain('android:deep-link')
    expect(mainActivity).toContain('ViewCompat.setOnApplyWindowInsetsListener')
    expect(mainActivity).toContain('Manifest.permission.RECORD_AUDIO')
    expect(mainActivity).toContain('scheme == "http" || scheme == "ws"')
    expect(bridge).toContain('requestAudioPermission')
    expect(bridge).toContain('isSecureStorageEncrypted')
    expect(secureStore).toContain('withPrefs')
    expect(secureStore).toContain('fallbackPrefs')
    expect(existsSync(resolve(root, 'android/app/proguard-rules.pro'))).toBe(true)
    expect(existsSync(resolve(root, 'android/gradle/wrapper/gradle-wrapper.properties'))).toBe(true)
    const res = resolve(root, 'android/app/src/main/res')
    const launcher = readFileSync(resolve(res, 'mipmap-anydpi-v26/ic_launcher.xml'), 'utf8')
    expect(launcher).toContain('<adaptive-icon')
    expect(launcher).toContain('<foreground android:drawable="@drawable/calcode"')
    expect(existsSync(resolve(res, 'drawable/calcode.xml'))).toBe(true)
    expect(existsSync(resolve(root, 'android/capacitor.config.json'))).toBe(false)
    expect(existsSync(resolve(root, '.github/workflows/android-apk.yml'))).toBe(true)
  })

  it('persists mobile Main Chat model/effort choices locally and recovers from SSE ticket or background stream stalls', async () => {
    const storage = createMemoryStorage()
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.endsWith('/api/auth/me')) {
        return new Response(
          JSON.stringify({
            ok: true,
            identity: {
              deviceId: 'dev-1',
              deviceName: 'Pixel',
              devicePlatform: 'android',
              scope: 'operate',
              hostName: 'MacBook',
              platform: 'macos',
              protocolVersion: 1,
              serverTime: Date.now()
            }
          }),
          { status: 200 }
        )
      }
      if (url.endsWith('/api/events/ticket')) {
        return new Response(JSON.stringify({ ok: false, error: 'ticket failed' }), { status: 503 })
      }
      return new Response('{}', { status: 404 })
    })

    const controller = new RemoteClientController({
      storage,
      secureStorage: storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createEventSource: () => ({
        readyState: 1,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        onerror: null,
        onopen: null,
        close: () => undefined
      })
    })
    try {
      // 1. Mobile Main Chat model/effort preferences persist locally across reads without hitting host RPC
      const saved = (await controller.api.saveSettings({
        activeLlmProviderId: 'agent:codex',
        activeLlmModel: 'gpt-6.2-astra',
        activeLlmEffort: 'high',
        apiKey: 'should-be-ignored'
      })) as { activeLlmProviderId?: string; activeLlmModel?: string; activeLlmEffort?: string }
      expect(saved.activeLlmProviderId).toBe('agent:codex')
      expect(saved.activeLlmModel).toBe('gpt-6.2-astra')
      expect(saved.activeLlmEffort).toBe('high')
      expect(fetchMock).not.toHaveBeenCalled()

      const reloaded = (await controller.api.getSettings()) as {
        activeLlmProviderId?: string
        activeLlmModel?: string
        activeLlmEffort?: string
      }
      expect(reloaded.activeLlmProviderId).toBe('agent:codex')
      expect(reloaded.activeLlmModel).toBe('gpt-6.2-astra')
      expect(reloaded.activeLlmEffort).toBe('high')

      // 2. When /api/auth/me succeeds but SSE ticket fails (503), status must become 'reconnecting', not stay 'connected'
      await controller.addOrSelectHost({
        baseUrl: 'https://calcode.example.com',
        deviceId: 'dev-1',
        token: 'tok-1',
        identity: {
          deviceId: 'dev-1',
          deviceName: 'Pixel',
          devicePlatform: 'android',
          scope: 'operate',
          hostName: 'MacBook',
          platform: 'macos',
          protocolVersion: 1,
          serverTime: Date.now()
        }
      })
      expect(controller.getSnapshot().status).toBe('reconnecting')
    } finally {
      controller.dispose()
    }
  })

  it('configures Android decision NotificationChannels, POST_NOTIFICATIONS, background SSE service, and continuous dictation bridge', async () => {
    const decisionNotificationsMod = await vi.importActual<{
      buildDecisionDeepLink: (t: { hostId?: string; itemId: string; cardId?: string }) => string
      parseDecisionDeepLink: (raw: string) => { hostId?: string; itemId?: string; cardId: string } | null
      diffNewDecisionItems: (
        seen: Map<string, string>,
        hostId: string,
        items: unknown[],
        seeded: boolean
      ) => { newItems: Array<{ itemId: string }>; resolvedItemKeys: string[] }
      parseAndroidNotificationSettings: (raw: unknown) => {
        supported: boolean
        permissionGranted: boolean
        enabled: boolean
        backgroundMonitorEnabled: boolean
      }
      describeNotificationStatus: (s: unknown) => string
    }>('../src/renderer/src/platform/decision-notifications')

    // 1. Deep link round-trip & isolation from pairing links
    const deepLink = decisionNotificationsMod.buildDecisionDeepLink({
      hostId: 'host-1',
      itemId: 'codex:ses-123'
    })
    expect(deepLink).toContain('calcode://triage?')
    expect(decisionNotificationsMod.parseDecisionDeepLink(deepLink)).toEqual({
      hostId: 'host-1',
      itemId: 'codex:ses-123',
      cardId: 'triage:codex:ses-123'
    })
    expect(decisionNotificationsMod.parseDecisionDeepLink('calcode://pair?url=https://a.test&code=123456')).toBeNull()

    // 2. Deduplication: initial baseline seeds without emitting; only new or updated signatures emit; resolved keys are detected
    const seen = new Map<string, string>()
    const initial = [
      { itemId: 'a', category: 'questioning', lastMessageTs: 100, waitingSinceAt: 100 },
      { itemId: 'b', category: 'ready_review', lastMessageTs: 200, waitingSinceAt: 200 }
    ]
    const seedRes = decisionNotificationsMod.diffNewDecisionItems(seen, 'h1', initial, false)
    expect(seedRes.newItems).toHaveLength(0)

    const sameRes = decisionNotificationsMod.diffNewDecisionItems(seen, 'h1', initial, true)
    expect(sameRes.newItems).toHaveLength(0)

    const updated = [
      { itemId: 'a', category: 'questioning', lastMessageTs: 100, waitingSinceAt: 100 },
      { itemId: 'b', category: 'questioning', lastMessageTs: 250, waitingSinceAt: 250 },
      { itemId: 'c', category: 'error', lastMessageTs: 300, waitingSinceAt: 300 }
    ]
    const nextRes = decisionNotificationsMod.diffNewDecisionItems(seen, 'h1', updated, true)
    expect(nextRes.newItems.map((i) => i.itemId)).toEqual(['b', 'c'])

    const afterResolve = decisionNotificationsMod.diffNewDecisionItems(seen, 'h1', [updated[2]], true)
    expect(afterResolve.resolvedItemKeys).toEqual(['h1::a', 'h1::b'])

    // 3. Settings parser & status labels
    const parsedSettings = decisionNotificationsMod.parseAndroidNotificationSettings(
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
    expect(parsedSettings.supported).toBe(true)
    expect(decisionNotificationsMod.describeNotificationStatus(parsedSettings)).toBe('后台实时运行中')

    // 4. Native Android manifest, channels, background service, and continuous voice assertions
    const root = resolve(process.cwd(), 'android/app/src/main')
    const manifest = readFileSync(resolve(root, 'AndroidManifest.xml'), 'utf8')
    const notifMgr = readFileSync(resolve(root, 'java/com/calcode/android/DecisionNotificationManager.kt'), 'utf8')
    const monitorSvc = readFileSync(resolve(root, 'java/com/calcode/android/TriageMonitorService.kt'), 'utf8')
    const bridge = readFileSync(resolve(root, 'java/com/calcode/android/CalCodeBridge.kt'), 'utf8')
    const activity = readFileSync(resolve(root, 'java/com/calcode/android/MainActivity.kt'), 'utf8')

    expect(manifest).toContain('android.permission.POST_NOTIFICATIONS')
    expect(manifest).toContain('android.permission.FOREGROUND_SERVICE_DATA_SYNC')
    expect(manifest).toContain('android:foregroundServiceType="dataSync"')
    expect(notifMgr).toContain('NotificationChannel')
    expect(notifMgr).toContain('triage_decisions')
    expect(notifMgr).toContain('triage_monitor_service')
    expect(notifMgr).toContain('Manifest.permission.POST_NOTIFICATIONS')
    expect(notifMgr).toContain('.scheme("calcode")')
    expect(notifMgr).toContain('.authority("triage")')
    expect(monitorSvc).toContain('FOREGROUND_SERVICE_TYPE_DATA_SYNC')
    expect(monitorSvc).toContain('override fun onTimeout')
    expect(monitorSvc).toContain('/api/events/ticket')
    expect(monitorSvc).toContain('triage:updated')
    expect(activity).toContain('ActivityResultContracts.RequestPermission()')
    expect(activity).toContain('android:notification-settings')
    expect(bridge).toContain('continuousVoiceMode')
    expect(bridge).toContain('voiceEvent("commit", text)')
    expect(bridge).toContain('voiceEvent("rms", level = normalized)')
    expect(bridge).toContain('syncMonitorHostConfig')
    expect(bridge).toContain('reportTriageSnapshot')
    // Route B voice resilience: calling package, no fragile silence extras, granular codes, retries & offline fallback
    expect(bridge).toContain('RecognizerIntent.EXTRA_CALLING_PACKAGE')
    expect(bridge).not.toContain('EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS')
    expect(bridge).not.toContain('EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS')
    expect(bridge).toContain('recognizer.cancel()')
    expect(bridge).toContain('SpeechRecognizer.ERROR_NETWORK')
    expect(bridge).toContain('SpeechRecognizer.ERROR_NETWORK_TIMEOUT')
    expect(bridge).toContain('SpeechRecognizer.ERROR_SERVER')
    expect(bridge).toContain('SpeechRecognizer.ERROR_SERVER_DISCONNECTED')
    expect(bridge).toContain('SpeechRecognizer.ERROR_CLIENT')
    expect(bridge).toContain('SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED')
    expect(bridge).toContain('SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE')
    expect(bridge).toContain('SpeechRecognizer.ERROR_TOO_MANY_REQUESTS')
    expect(bridge).toContain('isOnDeviceRecognitionAvailable')
    expect(bridge).toContain('createOnDeviceSpeechRecognizer')
    expect(bridge).toContain('RecognizerIntent.EXTRA_PREFER_OFFLINE')
    expect(bridge).toContain('voice_recognition_service')
  })

  it('syncs active monitor host to AndroidCalCodeBridge and supports continuous voice start options', async () => {
    const invoke = vi.fn(() => JSON.stringify({ ok: true, result: { ok: true } }))
    const syncMonitorHostConfig = vi.fn((_raw: string) => true)
    const clearMonitorHostHistory = vi.fn((_hostId: string) => true)
    const runtime = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      AndroidCalCodeBridge: {
        invoke,
        syncMonitorHostConfig,
        clearMonitorHostHistory
      },
      __calcodeDispatchNativeEvent: vi.fn() as (channel: string, payload: string) => void
    }
    vi.stubGlobal('window', runtime)
    const storage = createMemoryStorage()
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }))
    const client = new RemoteClientController({
      storage,
      secureStorage: storage,
      fetchImpl: fetchMock as unknown as typeof fetch,
      createEventSource: () => ({
        readyState: 1,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        onerror: null,
        onopen: null,
        close: () => undefined
      })
    })
    try {
      await client.api.startVoiceInput('zh-CN', { continuous: true })
      expect(invoke).toHaveBeenCalledWith('voice:start', JSON.stringify(['zh-CN', { continuous: true }]))

      await client.addOrSelectHost({
        baseUrl: 'https://calcode.example.com',
        label: 'Studio Mac',
        deviceId: 'dev-9',
        token: 'tok-9',
        identity: {
          deviceId: 'dev-9',
          deviceName: 'Pixel',
          devicePlatform: 'android',
          scope: 'operate',
          hostName: 'Studio Mac',
          platform: 'macos',
          protocolVersion: 1,
          serverTime: Date.now()
        }
      })
      expect(syncMonitorHostConfig).toHaveBeenCalled()
      const lastSyncArg = String(syncMonitorHostConfig.mock.calls.at(-1)?.[0] ?? '')
      expect(lastSyncArg).toContain('Studio Mac')
      expect(lastSyncArg).toContain('https://calcode.example.com')

      const hostId = client.getActiveHost()?.id ?? ''
      await client.unbindHost(hostId)
      expect(clearMonitorHostHistory).toHaveBeenCalledWith(hostId)
      expect(syncMonitorHostConfig).toHaveBeenLastCalledWith('null')
    } finally {
      client.dispose()
    }
  })
})
