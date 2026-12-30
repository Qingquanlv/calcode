import { initializeLanguage } from '../src/shared/i18n'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createCalendarEvent, deleteCalendarEvent, fetchCalendarEventsWindow, listCalendars, updateCalendarEvent } from '../src/main/services/calendar-service'
import type { RawCalendarEvent } from '../src/shared/calendar-events'

describe.skipIf(process.platform === 'win32')('calendar-service', () => {
  const tempDirs: string[] = []

  function createFakeHelper(scriptBody: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'calendar-helper-test-'))
    tempDirs.push(dir)
    const helperPath = join(dir, 'fake-helper.sh')
    writeFileSync(helperPath, `#!/usr/bin/env bash\n${scriptBody}\n`, 'utf8')
    chmodSync(helperPath, 0o755)
    return helperPath
  }

  afterEach(() => {
    initializeLanguage('system', 'zh-CN')
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  describe('EventKit calendar filtering and mapping', () => {
    async function readEvents(events: RawCalendarEvent[], includedCalendars?: string[]) {
      const helperPath = createFakeHelper(`echo '${JSON.stringify({ status: 'ok', events })}'`)
      const result = await fetchCalendarEventsWindow({
        helperPath, startAt: Date.UTC(2026, 0, 1), endAt: Date.UTC(2027, 0, 1), includedCalendars
      })
      if (!result.ok) throw new Error(result.message)
      return result.events
    }

    it('keeps distinct events with the same title, including regular events, and filters holidays and birthdays', async () => {
      const day1Start = new Date(2026, 11, 17, 10, 0, 0).getTime()
      const day1End = new Date(2026, 11, 17, 11, 30, 0).getTime()
      const day3Start = new Date(2026, 11, 19, 14, 0, 0).getTime()
      const day3End = new Date(2026, 11, 19, 16, 0, 0).getTime()

      const events: RawCalendarEvent[] = [
        {
          eventId: 'evt-day3',
          title: '[支付]订单退款重构',
          calendarName: '工作',
          calendarType: 'calDAV',
          startAt: day3Start,
          endAt: day3End
        },
        {
          eventId: 'evt-day1',
          title: '[支付]订单退款重构',
          calendarName: '工作',
          calendarType: 'calDAV',
          startAt: day1Start,
          endAt: day1End
        },
        {
          eventId: 'evt-meeting',
          title: '周会',
          calendarName: '工作',
          calendarType: 'calDAV',
          startAt: day1Start,
          endAt: day1End
        },
        {
          eventId: 'evt-holiday',
          title: '[节日]元旦放假',
          calendarName: '中国大陆节假日',
          calendarType: 'subscription',
          startAt: day1Start,
          endAt: day1End
        },
        {
          eventId: 'evt-birthday',
          title: '[个人]朋友生日',
          calendarName: 'Birthdays',
          calendarType: 'birthday',
          startAt: day1Start,
          endAt: day1End
        }
      ]

      const items = await readEvents(events)
      expect(items).toMatchObject([
        { eventId: 'evt-day1', projectName: null, title: '[支付]订单退款重构', startAt: day1Start, endAt: day1End },
        { eventId: 'evt-meeting', projectName: null, title: '周会' },
        { eventId: 'evt-day3', projectName: null, title: '[支付]订单退款重构', startAt: day3Start, endAt: day3End }
      ])
    })

    it('respects includedCalendars when provided', async () => {
      const startAt = new Date(2026, 11, 17, 9, 0, 0).getTime()
      const endAt = new Date(2026, 11, 17, 10, 0, 0).getTime()

      const events: RawCalendarEvent[] = [
        {
          eventId: 'evt-work',
          title: '[支付]订单退款重构',
          calendarName: '工作',
          calendarType: 'calDAV',
          startAt,
          endAt
        },
        {
          eventId: 'evt-sub',
          title: '[增长]埋点方案梳理',
          calendarName: '团队订阅日历',
          calendarType: 'subscription',
          startAt,
          endAt
        }
      ]

      expect(await readEvents(events, ['团队订阅日历'])).toMatchObject([
        { eventId: 'evt-sub', projectName: null, title: '[增长]埋点方案梳理', calendarName: '团队订阅日历' }
      ])
    })
  })

  it('writes the literal title to EventKit whether the local project is set or cleared', async () => {
    const helper = createFakeHelper(`
      node -e 'const args = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
        console.log(JSON.stringify({ status: "ok", event: {
          ...args, eventId: "mac", calendarName: "Work", calendarType: "local"
        }}))'
    `)
    const input = { title: '[UI] 重构', startAt: 1000, endAt: 61000 }
    const saved = await createCalendarEvent(helper, { ...input, projectName: '支付' })
    expect(saved).toMatchObject({ title: input.title, projectName: '支付' })
    const cleared = await updateCalendarEvent(helper, { ...input, projectName: '', eventId: saved.eventId })
    expect(cleared).toMatchObject({ title: input.title, projectName: null })
  })

  it('keeps private calendar fields out of process arguments and failure diagnostics', async () => {
    const helper = createFakeHelper(`
      if [ "$#" -ne 1 ]; then echo '{"status":"error","code":"INVALID_REQUEST"}'; exit 1; fi
      input=$(cat)
      echo "$input" >&2
      exit 1
    `)
    initializeLanguage('en', 'zh-CN')
    const input = { eventId: 'private-id', title: 'Private event', notes: 'private notes', startAt: 1, endAt: 61000 }
    for (const operation of [createCalendarEvent, updateCalendarEvent, deleteCalendarEvent]) {
      await expect(operation(helper, input)).rejects.toThrow(/^Calendar write unconfirmed\. Check Apple Calendar before retrying\.$/)
    }
  })

  it('maps helper codes locally and never includes a calendar name supplied by the helper', async () => {
    const helper = createFakeHelper(`echo '{"status":"error","code":"AMBIGUOUS_CALENDAR","error":"private"}'; exit 1`)
    const input = { title: 'Test', startAt: 0, endAt: 60000 }
    await expect(createCalendarEvent(helper, input)).rejects.toThrow(/重名/)
    initializeLanguage('en', 'en-US')
    await expect(createCalendarEvent(helper, input)).rejects.toThrow(/duplicate name/)
    await expect(updateCalendarEvent(helper, { ...input, eventId: 'existing', calendarName: 'Work' }))
      .rejects.toThrow(/duplicate name/)
  })

  it('keeps duplicate calendar names visible to settings and sends exact target names on create and update', async () => {
    const helper = createFakeHelper(`
      if [ "$1" = "--list-calendars" ]; then
        echo '{"status":"ok","calendarMeta":[{"name":"Work"},{"name":"Work"},{"name":"Work "}]}'
        exit 0
      fi
      node -e 'const args = JSON.parse(require("node:fs").readFileSync(0, "utf8"))
        console.log(JSON.stringify({ status: "ok", event: {
          ...args, eventId: "mac", calendarName: args.calendarName ?? "System", calendarType: "local"
        }}))'
    `)
    const result = await listCalendars(helper)
    expect(result.ok && result.calendars.map(c => c.name)).toEqual(['Work', 'Work', 'Work '])
    const input = { title: 'Test', startAt: 0, endAt: 60000 }
    expect((await createCalendarEvent(helper, input)).calendarName).toBe('System')
    expect((await createCalendarEvent(helper, { ...input, calendarName: 'Work ' })).calendarName).toBe('Work ')
    expect((await updateCalendarEvent(helper, { ...input, eventId: 'mac', calendarName: ' Work' })).calendarName).toBe(' Work')
  })

  it('keeps the selected project when EventKit changes the submitted title', async () => {
    const event = { eventId: 'mac', title: '【增长】 原生修改', startAt: 0, endAt: 60000,
      calendarName: 'Work', calendarType: 'local' }
    const helper = createFakeHelper(`echo '${JSON.stringify({ status: 'ok', event })}'`)
    const saved = await createCalendarEvent(helper, { ...event, title: '草稿', projectName: '支付' })
    expect(saved).toMatchObject({ projectName: '支付', title: event.title })
  })

  describe('fetchCalendarEventsWindow & listCalendars', () => {
    it('queries the requested local window and returns mapped events', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'calendar-helper-args-'))
      tempDirs.push(dir)
      const argsLogPath = join(dir, 'args.txt')
      const helperPath = join(dir, 'helper.sh')

      const expectedStart = new Date(2026, 11, 17, 0, 0, 0, 0)
      const expectedEnd = new Date(2026, 11, 24, 23, 59, 59, 999)
      const evStart = new Date(2026, 11, 18, 10, 0, 0, 0).getTime()
      const evEnd = new Date(2026, 11, 18, 11, 0, 0, 0).getTime()

      const payload = JSON.stringify({
        status: 'ok',
        calendars: ['工作', '生活'],
        calendarMeta: ['工作', '生活'].map(name => ({ name, type: 'local', allowsModifications: true })),
        events: [
          {
            eventId: 'evt-1',
            title: '【增长】 埋点方案梳理',
            calendarName: '工作',
            calendarType: 'local',
            startAt: evStart,
            endAt: evEnd
          }
        ]
      })

      writeFileSync(
        helperPath,
        `#!/usr/bin/env bash
printf '%s\n' "$@" >> "${argsLogPath}"
cat <<'EOF'
${payload}
EOF
`,
        'utf8'
      )
      chmodSync(helperPath, 0o755)

      const result = await fetchCalendarEventsWindow({
        helperPath, startAt: expectedStart.getTime(), endAt: expectedEnd.getTime()
      })
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.calendars.map(c => c.name)).toEqual(['工作', '生活'])
        expect(result.events).toHaveLength(1)
        expect(result.events[0]).toMatchObject({ projectName: null, title: '【增长】 埋点方案梳理' })
      }

      const recordedArgs = readFileSync(argsLogPath, 'utf8').trim().split('\n')
      expect(recordedArgs).toEqual([
        '--start',
        expectedStart.toISOString(),
        '--end',
        expectedEnd.toISOString()
      ])
    })

    it.each([
      [0, 0], [10, 1], [NaN, 10], [0, Infinity], [0, 1e16], [null, 10], [0, '2026-01-01']
    ])('rejects invalid windows before replacing cached events (%s to %s)', async (from, to) => {
      const helperPath = createFakeHelper(`echo '{"status":"ok","events":[]}'`)
      const result = await fetchCalendarEventsWindow({ helperPath, startAt: from as number, endAt: to as number })
      expect(result).toMatchObject({ ok: false, errorCode: 'HELPER_FAILED' })
      expect(result).not.toHaveProperty('events')
    })

    it('reads consecutive EventKit windows and keeps each occurrence only once', async () => {
      const startAt = Date.UTC(2020, 1, 29, 10, 15)
      const endAt = Date.UTC(2029, 0, 1, 8, 30)
      const span = { eventId: 'span', title: 'Across ranges', calendarName: 'Work', calendarType: 'local', startAt, endAt }
      const part = (id: string, at: number) => JSON.stringify({
        status: 'ok', events: [span, { ...span, eventId: id, startAt: at, endAt: at + 60000 }]
      })
      const helperPath = createFakeHelper(`
        echo "$2 $4" >> "$0.calls"
        if [ "$2" = "${new Date(startAt).toISOString()}" ]; then
          echo '${part('series::1', startAt + 60000)}'
        elif [ "$4" = "${new Date(endAt).toISOString()}" ]; then
          echo '${part('series::2', endAt - 60000)}'
        else
          echo '${JSON.stringify({ status: 'ok', events: [span] })}'
        fi
      `)
      const result = await fetchCalendarEventsWindow({ helperPath, startAt, endAt })
      const windows = readFileSync(helperPath + '.calls', 'utf8').trim().split('\n')
      let cursor = startAt
      for (const window of windows) {
        const [from, to] = window.split(' ').map(Date.parse)
        expect(from).toBe(cursor)
        expect(to).toBeGreaterThan(from)
        expect(to - from).toBeLessThanOrEqual(4 * 365 * 86_400_000)
        cursor = to
      }
      expect(cursor).toBe(endAt)
      expect(result.ok && result.events.map(ev => ev.eventId)).toEqual(['span', 'series::1', 'series::2'])
    })

    it.each([
      ['{"status":"denied"}', 'PERMISSION_DENIED'],
      ['{"status":"ok"}', 'HELPER_FAILED']
    ])('rejects the entire pull when a later window returns %s', async (reply, errorCode) => {
      const helperPath = createFakeHelper(`
        if [ "$2" = "2020-01-01T00:00:00.000Z" ]; then
          echo '{"status":"ok","events":[]}'
        else
          echo '${reply}'
        fi
      `)
      const result = await fetchCalendarEventsWindow({
        helperPath, startAt: Date.UTC(2020, 0, 1), endAt: Date.UTC(2026, 0, 1)
      })
      expect(result).toMatchObject({ ok: false, errorCode })
      expect(result).not.toHaveProperty('events')
    })

    it('returns PERMISSION_DENIED when helper exits with permission-denied JSON', async () => {
      const helperPath = createFakeHelper(`
echo '{"status":"denied","error":"Calendar permission denied"}'
exit 2
`)

      const result = await fetchCalendarEventsWindow({ helperPath, startAt: 0, endAt: 1 })
      expect(result).toEqual({
        ok: false,
        errorCode: 'PERMISSION_DENIED',
        message: expect.stringContaining('完全访问日历')
      })
    })

    it('returns HELPER_FAILED when helper binary does not exist', async () => {
      const result = await fetchCalendarEventsWindow({
        helperPath: '/nonexistent/path/calendar-helper', startAt: 0, endAt: 1
      })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.errorCode).toBe('HELPER_FAILED')
      }
    })

    it('lists available calendars using --list-calendars', async () => {
      const calendars = ['工作', '个人', '中国大陆节假日'].map((name, i) => ({
        name, type: 'local', allowsModifications: i !== 2
      }))
      const helperPath = createFakeHelper(`
if [ "$1" = "--list-calendars" ]; then
  echo '{"status":"ok","calendarMeta":${JSON.stringify(calendars)},"events":[]}'
  exit 0
fi
exit 1
`)

      const result = await listCalendars(helperPath)
      expect(result).toEqual({
        ok: true,
        calendars
      })
    })
  })
})
