import { t } from '../../shared/i18n'
import { randomUUID } from 'node:crypto'
import { calendarDeleteIds, checkSeriesDeletes, pendingEventId } from '../../shared/calendar-cache'
import type { CalendarEventItem, PendingCalendarOp } from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'

// Pending ops are JSON in SQLite. Ignore undefined optional fields lost in that round trip.
function sameOp(a?: PendingCalendarOp, b?: PendingCalendarOp): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

/** Only write the drafts the user edited. A pull or a chat tool may have changed the cache. */
export function saveCalendarDrafts(
  db: AppCacheDb,
  previous: PendingCalendarOp[],
  next: PendingCalendarOp[]
): void {
  const cache = db.getLocalCalendarCache()
  const before = new Map(previous.map(op => [pendingEventId(op), op]))
  const after = new Map(next.map(op => [pendingEventId(op), op]))
  if (after.size !== next.length) throw new Error(t('同一日程有冲突的操作，请刷新后重试'))
  const current = new Map(cache.pendingOps.map(op => [pendingEventId(op), op]))
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const op = after.get(id)
    if (sameOp(before.get(id), op)) continue
    if (!sameOp(current.get(id), before.get(id))) {
      throw new Error(t('日程已在其他位置修改，请刷新后重试'))
    }
    if (op && op.kind !== 'create' && !cache.events.some(ev => ev.eventId === id)) {
      throw new Error(t('日程已不存在，请刷新后重试'))
    }
    if (op) current.set(id, op)
    else current.delete(id)
  }
  const pendingOps = Array.from(current.values())
  checkSeriesDeletes(cache.events, pendingOps)
  db.saveLocalCalendarCache({
    ...cache,
    pendingOps,
    updatedAt: Date.now()
  })
}

/** Acknowledge each EventKit write independently of the next pull or the renderer's lifetime. */
export async function pushCalendarChanges(
  db: AppCacheDb,
  requested: PendingCalendarOp[],
  write: (op: PendingCalendarOp) => Promise<CalendarEventItem | null>
) {
  let succeeded = 0
  const errors: string[] = []
  for (const op of requested) {
    const id = pendingEventId(op)
    const before = db.getLocalCalendarCache()
    const pending = before.pendingOps.find(item => pendingEventId(item) === id)
    if (!sameOp(pending, op)) {
      errors.push(t('日程已变更，请检查后重新推送'))
      continue
    }

    let saved: CalendarEventItem | null
    try {
      // Upgraded queues can predate the validation on draft edits.
      if (op.kind === 'delete' && op.input.span === 'futureEvents') {
        checkSeriesDeletes(before.events, before.pendingOps, id)
      }
      saved = await write(op)
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
      continue
    }

    const cache = db.getLocalCalendarCache()
    const current = cache.pendingOps.find(item => pendingEventId(item) === id)
    const pendingOps = cache.pendingOps.filter(item => pendingEventId(item) !== id)
    const migration = saved && saved.eventId !== id ? { from: id, to: saved.eventId } : undefined
    if (migration && (db.hasCalendarEventLinks(migration.to) ||
        cache.events.some(ev => ev.eventId === migration.to) ||
        pendingOps.some(item => pendingEventId(item) === migration.to))) {
      // The external write succeeded. Never replay it or redirect an in-flight
      // edit, undo or launch receipt to an ID already owned by another event.
      db.saveLocalCalendarCache({
        ...cache, events: cache.events.filter(ev => ev.eventId !== id), pendingOps, updatedAt: Date.now()
      })
      errors.push(t('日程已推送，但目标 ID 已被占用。未合并会话或后续编辑，请刷新日历核对。'))
      succeeded++
      continue
    }
    const removed = op.kind === 'delete' ? calendarDeleteIds(cache.events, op.input) : new Set([id])
    const events = cache.events.filter(ev => !removed.has(ev.eventId) && ev.eventId !== saved?.eventId)
    if (saved && op.kind !== 'delete') {
      const scope = op.input.reviewScope === undefined
        ? cache.events.find(ev => ev.eventId === id)?.reviewScope : op.input.reviewScope
      events.push(scope && !saved.allDay ? { ...saved, reviewScope: scope } : saved)
    }

    // A chat edit or undo made during the write follows the real event ID.
    // Keep the user's intent queued locally, never send a second write implicitly.
    if (!sameOp(current, op)) {
      const old = before.events.find(ev => ev.eventId === id)
      const restore = old && {
        title: old.title, projectName: old.projectName ?? '',
        startAt: old.startAt, endAt: old.endAt, allDay: old.allDay,
        calendarName: old.calendarName, notes: old.notes
      }
      if (saved) {
        const eventId = saved.eventId
        const target = { eventId, baseEventId: saved.baseEventId, occurrenceAt: saved.occurrenceAt }
        if (current?.kind === 'delete' || (!current && op.kind === 'create')) {
          const edit = current?.previousUpdate
          const previousUpdate = edit && !sameOp(op, { kind: 'update', eventId: id, input: edit })
            ? { ...edit, ...target }
            : undefined
          pendingOps.push({ kind: 'delete', eventId, input: { ...current?.input, ...target }, previousUpdate })
        } else {
          const input = current?.input ?? restore
          if (input) pendingOps.push({ kind: 'update', eventId, input: { ...input, ...target } })
        }
      } else if (current?.kind !== 'delete') {
        const input = current?.input ?? restore
        if (input) pendingOps.push({ kind: 'create', tempId: `local-${randomUUID()}`, input })
      }
    }
    db.saveLocalCalendarCache({ ...cache, events, pendingOps, updatedAt: Date.now() }, migration)
    succeeded++
  }
  return { succeeded, errors }
}
