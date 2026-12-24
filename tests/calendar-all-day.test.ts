import { Children, createElement, isValidElement, useEffect, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { indexCalendarDays, miniMonthDays } from '../src/renderer/src/utils/mini-calendar'
import { toDateValue } from '../src/renderer/src/utils/local-datetime'
import type { CalendarEventItem, UpdateCalendarEventInput } from '../src/shared/types'

vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react, useEffect: vi.fn(react.useEffect) }
})

type Control = {
  children?: ReactNode
  'aria-label'?: string
  type?: string
  value?: string
  onChange?: (event: { target: { value: string } }) => void
  onSubmit?: (event: { preventDefault: () => void }) => Promise<void>
}

function controls(node: ReactNode): Control[] {
  return Children.toArray(node).flatMap(child =>
    isValidElement<Control>(child) ? [child.props, ...controls(child.props.children)] : []
  )
}

afterEach(() => vi.unstubAllEnvs())

async function editEvent(initialEvent: CalendarEventItem, newEnd?: string) {
  const { CalendarEventModal } = await vi.importActual<{
    CalendarEventModal: (props: Record<string, unknown>) => ReactNode
  }>('../src/renderer/src/components/CalendarEventModal')
  const onUpdate = vi.fn<(input: UpdateCalendarEventInput) => Promise<void>>()
  // Server rendering skips effects. Run the modal's form initializer on opening.
  vi.mocked(useEffect).mockImplementationOnce(effect => { effect() })
  let fields: Control[] = []
  function Capture() {
    const editor = CalendarEventModal({
      isOpen: true, mode: 'edit', initialEvent, calendars: [], projects: [],
      agentLaunchOptions: [], onClose: vi.fn(), onUpdate
    })
    fields = controls(editor)
    const title = fields.find(field => field['aria-label'] === '日程标题')!
    if (title.value !== 'Edited') title.onChange!({ target: { value: 'Edited' } })
    const end = fields.find(field => field['aria-label'] === '结束时间')
    if (newEnd && end?.type === 'date' && end.value !== newEnd) end.onChange!({ target: { value: newEnd } })
    return editor
  }
  renderToStaticMarkup(createElement(Capture))
  const dates = fields.filter(field => field.type === 'date').map(field => field.value)
  await fields.find(field => field.onSubmit)!.onSubmit!({ preventDefault: vi.fn() })
  return { dates, input: onUpdate.mock.calls[0][0] }
}

it('keeps a Shanghai all-day draft on Dec 15 through a title edit in Los Angeles', async ({ onTestFinished }) => {
  const db = new AppCacheDb(':memory:')
  onTestFinished(() => db.close())
  const day = '2026-12-15'
  function checkCalendar() {
    const startAt = +new Date(2026, 11, 15)
    const endAt = +new Date(2026, 11, 16) - 1
    const events = db.getEffectiveCalendarEvents()
    expect(events).toMatchObject([{ startAt, endAt, allDay: true }])
    const days = indexCalendarDays(events, miniMonthDays(startAt))
    expect(Array.from(days.keys(), toDateValue)).toEqual([day])
    return events[0]
  }
  vi.stubEnv('TZ', 'Asia/Shanghai')
  db.createLocalCalendarEvent({
    title: 'Original', allDay: true,
    startAt: +new Date(2026, 11, 15), endAt: +new Date(2026, 11, 16) - 1
  })
  vi.stubEnv('TZ', 'America/Los_Angeles')
  const event = checkCalendar()
  const { dates, input } = await editEvent(event)
  expect(dates).toEqual([day, day])
  expect(input).toMatchObject({ title: 'Edited', startAt: event.startAt, endAt: event.endAt })
  db.updateLocalCalendarEvent(input)
  vi.stubEnv('TZ', 'Asia/Shanghai')
  expect(checkCalendar().title).toBe('Edited')
})

it('does not expand a timestamp-only legacy draft when its dates are left untouched', async ({ onTestFinished }) => {
  const db = new AppCacheDb(':memory:')
  onTestFinished(() => db.close())
  vi.stubEnv('TZ', 'Asia/Shanghai')
  const startAt = +new Date(2026, 11, 15)
  const endAt = +new Date(2026, 11, 16) - 1
  db.setSetting('calendar_cache_meta', JSON.stringify({
    pendingOps: [{ kind: 'create', tempId: 'local-old', input: { title: 'Original', allDay: true, startAt, endAt } }]
  }))
  vi.stubEnv('TZ', 'America/Los_Angeles')
  const { input } = await editEvent(db.getEffectiveCalendarEvents()[0])
  db.updateLocalCalendarEvent(input)
  vi.stubEnv('TZ', 'Asia/Shanghai')
  expect(db.getEffectiveCalendarEvents()).toMatchObject([{ title: 'Edited', startAt, endAt }])
})

it('applies an intentional date change and restores it after undoing a deletion abroad', async ({ onTestFinished }) => {
  const db = new AppCacheDb(':memory:')
  onTestFinished(() => db.close())
  vi.stubEnv('TZ', 'America/Los_Angeles')
  const startAt = +new Date(2026, 11, 15)
  const endAt = +new Date(2026, 11, 16)
  const event = {
    eventId: 'saved', baseEventId: 'saved', title: 'Original', allDay: true, startAt, endAt,
    calendarName: 'Work', calendarType: 'local', projectName: null, notes: '', isRecurring: false
  }
  db.mergeCalendarEventsCache(startAt, endAt, [event])
  const { input } = await editEvent(event, '2026-12-17')
  expect(input.endAt).toBe(+new Date(2026, 11, 18) - 1)
  db.updateLocalCalendarEvent(input)
  db.deleteLocalCalendarEvent({ eventId: event.eventId })
  vi.stubEnv('TZ', 'Asia/Shanghai')
  db.restoreDeletedLocalCalendarEvent(event.eventId)
  expect(db.getEffectiveCalendarEvents()).toMatchObject([{
    title: 'Edited', startAt: +new Date(2026, 11, 15), endAt: +new Date(2026, 11, 18) - 1
  }])
})
