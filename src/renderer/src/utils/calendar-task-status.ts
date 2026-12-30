import { t } from '../../../shared/i18n'
import type { CalendarEventAutomation, CalendarEventItem, SessionStatus } from '../../../shared/types'

export type CalendarTaskStatusBucket = 'not_started' | 'in_progress' | 'completed'

export type CalendarTaskStatusDetail =
  | 'not_started'
  | 'queued'
  | 'missed'
  | 'running'
  | 'needs_attention'
  | 'failed'
  | 'completed'
  | 'closed_cancelled'

export interface ResolvedCalendarTaskStatus {
  bucket: CalendarTaskStatusBucket
  detail: CalendarTaskStatusDetail
}

export const ALL_CALENDAR_STATUS_BUCKETS: readonly CalendarTaskStatusBucket[] = [
  'not_started',
  'in_progress',
  'completed'
]

export function resolveCalendarTaskStatus(
  eventId: string,
  automation: CalendarEventAutomation | null | undefined,
  completedManualEventIds?: ReadonlySet<string>,
  liveRowStatus?: SessionStatus | null
): ResolvedCalendarTaskStatus {
  const runState = automation?.runState ?? null
  const status = automation?.status ?? null

  if (runState === 'completed') {
    return { bucket: 'completed', detail: 'completed' }
  }
  if (runState === 'cancelled' || runState === 'dropped') {
    return { bucket: 'completed', detail: 'closed_cancelled' }
  }
  if (completedManualEventIds?.has(eventId)) {
    return { bucket: 'completed', detail: 'completed' }
  }
  if (liveRowStatus === 'completed') {
    return { bucket: 'completed', detail: 'completed' }
  }
  if (liveRowStatus === 'cancelled') {
    return { bucket: 'completed', detail: 'closed_cancelled' }
  }

  if (runState === 'failed' || runState === 'blocked' || status === 'failed' || liveRowStatus === 'error') {
    return { bucket: 'in_progress', detail: 'failed' }
  }
  if (
    runState === 'waiting_human' ||
    runState === 'ready' ||
    runState === 'in_review' ||
    status === 'interrupted' ||
    liveRowStatus === 'questioning' ||
    liveRowStatus === 'answered'
  ) {
    return { bucket: 'in_progress', detail: 'needs_attention' }
  }
  if (
    status === 'preparing' ||
    status === 'running' ||
    status === 'created' ||
    runState === 'running' ||
    runState === 'stopping' ||
    liveRowStatus === 'answering'
  ) {
    return { bucket: 'in_progress', detail: 'running' }
  }

  if (status === 'missed') {
    return { bucket: 'not_started', detail: 'missed' }
  }
  if (status === 'queued' || runState === 'queued') {
    return { bucket: 'not_started', detail: 'queued' }
  }
  return { bucket: 'not_started', detail: 'not_started' }
}

export function toggleCalendarStatusBucket(
  active: ReadonlySet<CalendarTaskStatusBucket>,
  bucket: CalendarTaskStatusBucket
): Set<CalendarTaskStatusBucket> {
  const next = new Set(active)
  if (next.has(bucket)) {
    if (next.size <= 1) {
      return new Set(ALL_CALENDAR_STATUS_BUCKETS)
    }
    next.delete(bucket)
  } else {
    next.add(bucket)
  }
  return next
}

export function countCalendarEventsByStatus(
  events: readonly CalendarEventItem[],
  automationsMap: Record<string, CalendarEventAutomation>,
  completedManualEventIds?: ReadonlySet<string>,
  liveStatusByEventId?: ReadonlyMap<string, SessionStatus>
): Record<CalendarTaskStatusBucket, number> {
  const counts: Record<CalendarTaskStatusBucket, number> = {
    not_started: 0,
    in_progress: 0,
    completed: 0
  }
  for (const ev of events) {
    const { bucket } = resolveCalendarTaskStatus(
      ev.eventId,
      automationsMap[ev.eventId],
      completedManualEventIds,
      liveStatusByEventId?.get(ev.eventId)
    )
    counts[bucket] += 1
  }
  return counts
}

export function filterCalendarEventsByStatus(
  events: readonly CalendarEventItem[],
  automationsMap: Record<string, CalendarEventAutomation>,
  completedManualEventIds: ReadonlySet<string> | undefined,
  activeBuckets: ReadonlySet<CalendarTaskStatusBucket>,
  liveStatusByEventId?: ReadonlyMap<string, SessionStatus>
): CalendarEventItem[] {
  if (activeBuckets.size >= ALL_CALENDAR_STATUS_BUCKETS.length) {
    return events as CalendarEventItem[]
  }
  return events.filter((ev) => {
    const { bucket } = resolveCalendarTaskStatus(
      ev.eventId,
      automationsMap[ev.eventId],
      completedManualEventIds,
      liveStatusByEventId?.get(ev.eventId)
    )
    return activeBuckets.has(bucket)
  })
}

export function calendarStatusBucketLabel(bucket: CalendarTaskStatusBucket): string {
  switch (bucket) {
    case 'not_started':
      return t('未开始')
    case 'in_progress':
      return t('执行中')
    case 'completed':
      return t('已完成')
  }
}

export function calendarTaskStatusLabel(
  resolved: ResolvedCalendarTaskStatus,
  automation?: CalendarEventAutomation | null,
  liveRowStatus?: SessionStatus | null
): string {
  if (resolved.detail === 'closed_cancelled') {
    return automation?.runState === 'dropped' ? t('已放弃') : t('已取消')
  }
  if (resolved.detail === 'failed') {
    return t('报错')
  }
  if (resolved.detail === 'needs_attention') {
    if (liveRowStatus === 'questioning' || automation?.runState === 'waiting_human') {
      return t('反问中')
    }
    if (automation?.status === 'interrupted') {
      return t('启动中断')
    }
    return t('待验收')
  }
  if (resolved.detail === 'running' && automation?.runState === 'stopping') {
    return t('停止中')
  }
  return calendarStatusBucketLabel(resolved.bucket)
}
