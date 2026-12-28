import { overlapsRange } from './calendar-events'
import { t } from './i18n'
import type { CalendarEventItem, CalendarMeta, DeleteCalendarEventInput, PendingCalendarOp } from './types'

export function pendingEventId(op: PendingCalendarOp): string {
  return op.kind === 'create' ? op.tempId : op.eventId
}

/** A moved occurrence still belongs to its original position in the series. */
export function calendarDeleteIds(events: CalendarEventItem[], input: DeleteCalendarEventInput): Set<string> {
  const ids = new Set([input.eventId])
  if (input.span !== 'futureEvents') return ids
  const anchor = events.find(ev => ev.eventId === input.eventId)
  const base = anchor?.baseEventId ?? input.baseEventId
  const from = anchor?.occurrenceAt ?? input.occurrenceAt ?? anchor?.startAt
  if (!base || from === undefined) return ids
  for (const ev of events) {
    if (ev.isRecurring && ev.baseEventId === base && (ev.occurrenceAt ?? ev.startAt) >= from) {
      ids.add(ev.eventId)
    }
  }
  return ids
}

/** A series delete must not hide a separate draft or send it to a deleted occurrence. */
export function checkSeriesDeletes(events: CalendarEventItem[], ops: PendingCalendarOp[], onlyId?: string): void {
  for (const op of ops) {
    if (op.kind !== 'delete' || op.input.span !== 'futureEvents') continue
    if (onlyId !== undefined && op.eventId !== onlyId) continue
    const ids = calendarDeleteIds(events, op.input)
    if (ops.some(other => other !== op && ids.has(pendingEventId(other)))) {
      throw new Error(t('同一重复日程还有其他待推送的改动，请先推送或撤销后重试'))
    }
  }
}

export function applyPendingOpsToEvents(
  baseEvents: CalendarEventItem[],
  ops: PendingCalendarOp[],
  calendars: CalendarMeta[],
  defaultCalendarName: string
): CalendarEventItem[] {
  if (ops.length === 0) return baseEvents
  const next = new Map(baseEvents.map(event => [event.eventId, event]))
  const calColorMap = new Map<string, string | undefined>()
  for (const cal of calendars) {
    calColorMap.set(cal.name, cal.color)
  }

  for (const op of ops) {
    if (op.kind === 'create') {
      // A cached macOS default is only a colour hint. Edits must preserve an implicit destination.
      const calName = op.input.calendarName || ''
      next.set(op.tempId, {
        eventId: op.tempId,
        baseEventId: op.tempId,
        ...(op.input.reviewScope !== undefined && { reviewScope: op.input.reviewScope }),
        title: op.input.title.trim(),
        projectName: op.input.projectName?.trim() || null,
        calendarName: calName,
        calendarType: 'local',
        calendarColor: calColorMap.get(calName || defaultCalendarName),
        startAt: op.input.startAt,
        endAt: op.input.endAt,
        allDay: Boolean(op.input.allDay),
        notes: op.input.notes ?? '',
        isRecurring: false,
        isReadOnly: false
      })
    } else if (op.kind === 'update') {
      const ev = next.get(op.eventId)
      if (!ev) continue
      const calendarName = op.input.calendarName || ev.calendarName
      next.set(op.eventId, {
        ...ev,
        ...(op.input.reviewScope !== undefined && { reviewScope: op.input.reviewScope }),
        title: op.input.title.trim(),
        projectName: op.input.projectName?.trim() || null,
        startAt: op.input.startAt,
        endAt: op.input.endAt,
        allDay: op.input.allDay ?? ev.allDay,
        notes: op.input.notes ?? ev.notes,
        calendarName,
        calendarColor: calColorMap.get(calendarName) ?? ev.calendarColor
      })
    } else {
      for (const id of calendarDeleteIds(baseEvents, op.input)) next.delete(id)
    }
  }
  return Array.from(next.values())
}

export function filterEventsInRange(
  allEvents: CalendarEventItem[],
  rangeStartAt: number,
  rangeEndAt: number
): CalendarEventItem[] {
  return allEvents.filter((ev) => overlapsRange(ev, rangeStartAt, rangeEndAt))
}

/**
 * Merges a freshly fetched macOS Calendar range into the full local cache:
 * - Preserves cached events outside `[rangeStartAt, rangeEndAt)`
 * - Replaces cached events overlapping `[rangeStartAt, rangeEndAt)` with `incomingEvents`
 * - Deduplicates by `eventId`
 */
export function mergeRangeEventsIntoCache(
  existingEvents: CalendarEventItem[],
  rangeStartAt: number,
  rangeEndAt: number,
  incomingEvents: CalendarEventItem[],
  pendingOps: PendingCalendarOp[] = []
): CalendarEventItem[] {
  // A filtered/removed remote event must not make its pending local edit disappear.
  const edited = new Set(pendingOps.map(pendingEventId))
  const byId = new Map(incomingEvents.map(event => [event.eventId, event]))
  for (const ev of existingEvents) {
    const incoming = byId.get(ev.eventId)
    if (!incoming) {
      if (edited.has(ev.eventId) || !overlapsRange(ev, rangeStartAt, rangeEndAt)) byId.set(ev.eventId, ev)
      continue
    }
    // EventKit has no CalCode project field. Only the same occurrence keeps it.
    if ((!incoming.projectName && ev.projectName) || ev.reviewScope) {
      byId.set(ev.eventId, { ...incoming, projectName: incoming.projectName || ev.projectName,
        ...(ev.reviewScope && !incoming.allDay && { reviewScope: ev.reviewScope }) })
    }
  }
  return Array.from(byId.values()).sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt)
}
