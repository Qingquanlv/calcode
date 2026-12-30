import { t } from '../../shared/i18n'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mapRawEventToCalendarItem, MAX_EVENTKIT_SPAN_MS, type RawCalendarEvent } from '../../shared/calendar-events'
import type {
  CalendarEventItem,
  CalendarEventsResult,
  CalendarMeta,
  CreateCalendarEventInput,
  DeleteCalendarEventInput,
  UpdateCalendarEventInput
} from '../../shared/types'

export type CalendarListResult =
  | { ok: true; calendars: CalendarMeta[] }
  | { ok: false; errorCode: 'PERMISSION_DENIED' | 'HELPER_FAILED'; message: string }

interface HelperPayload {
  status?: string
  calendarMeta?: unknown
  defaultCalendarName?: unknown
  events?: unknown
  event?: unknown
  code?: unknown
}

const DEFAULT_EXCLUDED_CALENDAR_TYPES = new Set(['birthday', 'subscription'])
const DEFAULT_EXCLUDED_CALENDAR_NAME_REGEX = /holiday|holidays|birthday|birthdays|节假日|假期|生日/i
const HELPER_TIMEOUT_MS = 30_000
const HELPER_MAX_BUFFER_BYTES = 10 * 1024 * 1024

function shouldIncludeEvent(
  event: RawCalendarEvent,
  includedSet: Set<string> | null
): boolean {
  if (includedSet) {
    return includedSet.has(event.calendarName)
  }

  const typeLower = event.calendarType.toLowerCase()
  if (DEFAULT_EXCLUDED_CALENDAR_TYPES.has(typeLower)) {
    return false
  }
  if (DEFAULT_EXCLUDED_CALENDAR_NAME_REGEX.test(event.calendarName)) {
    return false
  }
  return true
}

function tryParseJson(raw: string): HelperPayload | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as HelperPayload
    }
    return null
  } catch {
    return null
  }
}

function calendarFailure(code: unknown, writing: boolean): string {
  switch (code) {
    case 'READ_ONLY': return t('目标日历只读，请选择可写日历')
    case 'NO_DEFAULT_CALENDAR': return t('未找到可写的默认日历，请在日历设置中选择目标')
    case 'AMBIGUOUS_CALENDAR': return t('目标日历不存在或有重名，未写入。请核对日历名称后重新选择')
    case 'EVENT_NOT_FOUND': return t('原日程不存在，请重新拉取日历')
    case 'INVALID_REQUEST': return t('日历请求无效，请核对日程和辅助程序版本')
    default: return writing
      ? t('无法确认日历写入结果，请先检查系统日历再决定是否重试')
      : t('无法读取系统日历，请检查日历辅助程序和访问权限')
  }
}

async function runCalendarHelper(
  helperPath: string,
  args: string[],
  payload?: string,
  platform: NodeJS.Platform = process.platform
): Promise<
  | {
      ok: true
      calendarMeta: CalendarMeta[]
      defaultCalendarName: string
      events: RawCalendarEvent[]
      event: RawCalendarEvent | null
    }
  | { ok: false; errorCode: 'PERMISSION_DENIED' | 'HELPER_FAILED'; message: string }
> {
  if (platform !== 'darwin' && (!helperPath || !existsSync(helperPath))) {
    return {
      ok: false,
      errorCode: 'HELPER_FAILED',
      message: t('当前系统不支持同步 macOS 日历，日程仅保存在本地')
    }
  }
  return new Promise((resolve) => {
    const child = execFile(
      helperPath,
      args,
      { timeout: HELPER_TIMEOUT_MS, maxBuffer: HELPER_MAX_BUFFER_BYTES, windowsHide: true },
      (err, stdout) => {
        const parsed = tryParseJson(stdout)

        // Neither child process diagnostics nor EventKit errors are safe to display verbatim.
        if (parsed?.status === 'denied') {
          resolve({ ok: false, errorCode: 'PERMISSION_DENIED',
            message: t('请在系统设置的「隐私与安全性 → 日历」中允许 CalCode 完全访问日历') })
          return
        }
        if (err || parsed?.status !== 'ok' || (args[0] === '--start' && !Array.isArray(parsed.events))) {
          resolve({ ok: false, errorCode: 'HELPER_FAILED', message: calendarFailure(parsed?.code, payload !== undefined) })
          return
        }

        const calendarMeta = Array.isArray(parsed.calendarMeta) ? parsed.calendarMeta as CalendarMeta[] : []
        const defaultCalendarName =
          typeof parsed.defaultCalendarName === 'string' ? parsed.defaultCalendarName : ''
        const events = Array.isArray(parsed.events) ? (parsed.events as RawCalendarEvent[]) : []
        const event =
          parsed.event && typeof parsed.event === 'object'
            ? (parsed.event as RawCalendarEvent)
            : null

        resolve({ ok: true, calendarMeta, defaultCalendarName, events, event })
      }
    )
    // An early exit can close stdin. The callback above owns the final error.
    child.stdin?.on('error', () => {})
    child.stdin?.end(payload)
  })
}

/**
 * Lists all macOS EventKit event calendars and their write permissions via the Swift helper.
 */
export async function listCalendars(
  helperPath: string,
  platform: NodeJS.Platform = process.platform
): Promise<CalendarListResult> {
  const res = await runCalendarHelper(helperPath, ['--list-calendars'], undefined, platform)
  if (!res.ok) {
    return res
  }

  return {
    ok: true,
    calendars: res.calendarMeta
  }
}

export async function fetchCalendarEventsWindow(options: {
  helperPath: string
  startAt: number
  endAt: number
  includedCalendars?: string[]
  platform?: NodeJS.Platform
}): Promise<CalendarEventsResult> {
  let cursor = options.startAt
  const end = options.endAt
  // Reject any IPC value that Date would coerce before it reaches the cache merge.
  if (![cursor, end].every(ms => Number.isFinite(ms) && new Date(ms).getTime() === ms)) {
    return { ok: false, errorCode: 'HELPER_FAILED', message: t('请输入有效的日期和时间') }
  }
  if (end <= cursor) {
    return { ok: false, errorCode: 'HELPER_FAILED', message: t('结束时间必须晚于开始时间') }
  }

  // IPC replaces the requested cache range on success. Never return a partial read.
  const byId = new Map<string, RawCalendarEvent>()
  let calendars: CalendarMeta[] = []
  let defaultCalendarName = ''
  do {
    const next = Math.min(end, cursor + MAX_EVENTKIT_SPAN_MS)
    const res = await runCalendarHelper(
      options.helperPath,
      [
        '--start', new Date(cursor).toISOString(),
        '--end', new Date(next).toISOString()
      ],
      undefined,
      options.platform
    )
    if (!res.ok) return res
    for (const event of res.events) byId.set(event.eventId, event)
    calendars = res.calendarMeta
    defaultCalendarName = res.defaultCalendarName
    cursor = next
  } while (cursor < end)

  const includedSet =
    options.includedCalendars && options.includedCalendars.length > 0
      ? new Set(options.includedCalendars)
      : null

  const filteredEvents = [...byId.values()]
    .filter((ev) => shouldIncludeEvent(ev, includedSet))
    .map(mapRawEventToCalendarItem)
    .sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt || a.eventId.localeCompare(b.eventId))

  return {
    ok: true,
    events: filteredEvents,
    calendars,
    defaultCalendarName
  }
}

/**
 * Creates a new event directly in macOS EventKit.
 */
export async function createCalendarEvent(
  helperPath: string,
  input: CreateCalendarEventInput
): Promise<CalendarEventItem> {
  const title = input.title.trim()
  if (!title) {
    throw new Error(t('日程标题不能为空'))
  }
  const payload = JSON.stringify({
    title,
    startAt: Math.round(input.startAt),
    endAt: Math.round(Math.max(input.endAt, input.startAt + 60_000)),
    allDay: Boolean(input.allDay),
    notes: input.notes ?? '',
    calendarName: input.calendarName || undefined
  })

  const res = await runCalendarHelper(helperPath, ['--create'], payload)
  if (!res.ok) {
    throw new Error(res.message)
  }
  if (!res.event) {
    throw new Error(t('创建日程失败：未返回日程数据'))
  }
  return mapRawEventToCalendarItem({ ...res.event, projectName: input.projectName })
}

/**
 * Updates an existing event directly in macOS EventKit.
 */
export async function updateCalendarEvent(
  helperPath: string,
  input: UpdateCalendarEventInput
): Promise<CalendarEventItem> {
  const title = input.title.trim()
  if (!title) {
    throw new Error(t('日程标题不能为空'))
  }
  const payload = JSON.stringify({
    eventId: input.eventId,
    baseEventId: input.baseEventId,
    occurrenceAt: input.occurrenceAt !== undefined ? Math.round(input.occurrenceAt) : undefined,
    span: input.span ?? 'thisEvent',
    title,
    startAt: Math.round(input.startAt),
    endAt: Math.round(Math.max(input.endAt, input.startAt + 60_000)),
    allDay: input.allDay,
    notes: input.notes,
    calendarName: input.calendarName || undefined
  })

  const res = await runCalendarHelper(helperPath, ['--update'], payload)
  if (!res.ok) {
    throw new Error(res.message)
  }
  if (!res.event) {
    throw new Error(t('更新日程失败：未返回日程数据'))
  }
  return mapRawEventToCalendarItem({ ...res.event, projectName: input.projectName })
}

/**
 * Deletes an event directly in macOS EventKit.
 */
export async function deleteCalendarEvent(
  helperPath: string,
  input: DeleteCalendarEventInput
): Promise<{ ok: boolean }> {
  const payload = JSON.stringify({
    eventId: input.eventId,
    baseEventId: input.baseEventId,
    occurrenceAt: input.occurrenceAt !== undefined ? Math.round(input.occurrenceAt) : undefined,
    span: input.span ?? 'thisEvent'
  })

  const res = await runCalendarHelper(helperPath, ['--delete'], payload)
  if (!res.ok) {
    throw new Error(res.message)
  }
  return { ok: true }
}
