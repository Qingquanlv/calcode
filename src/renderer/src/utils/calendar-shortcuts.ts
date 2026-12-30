import { localMidnight } from '../../../shared/day-range'
import { t } from '../../../shared/i18n'
import { formatAltShortcut, formatPrimaryShortcut, isMacPlatform } from '../../../shared/platform'
import type {
  CalendarAutomationSnapshot,
  CalendarEventItem,
  PendingCalendarOp
} from '../../../shared/types'

export interface CalendarHistorySnapshot<Label = string> {
  pendingOps: PendingCalendarOp[]
  label: Label
  /** Pre-operation automation snapshots keyed by eventId for events whose automation changed. */
  automations?: Record<string, CalendarAutomationSnapshot | null>
}

export const MAX_CALENDAR_UNDO_STEPS = 50

function cloneAutomationSnapshots(
  automations?: Record<string, CalendarAutomationSnapshot | null>
): Record<string, CalendarAutomationSnapshot | null> | undefined {
  if (!automations) return undefined
  const entries = Object.entries(automations)
  if (entries.length === 0) return undefined
  return Object.fromEntries(entries.map(([id, snap]) => [id, snap ? { ...snap } : null]))
}

export function pushCalendarHistory<Label>(
  stack: CalendarHistorySnapshot<Label>[],
  snapshot: CalendarHistorySnapshot<Label>
): CalendarHistorySnapshot<Label>[] {
  const clonedAutomations = cloneAutomationSnapshots(snapshot.automations)
  const entry: CalendarHistorySnapshot<Label> = clonedAutomations
    ? { pendingOps: [...snapshot.pendingOps], label: snapshot.label, automations: clonedAutomations }
    : { pendingOps: [...snapshot.pendingOps], label: snapshot.label }
  const next = [...stack, entry]
  return next.length > MAX_CALENDAR_UNDO_STEPS
    ? next.slice(next.length - MAX_CALENDAR_UNDO_STEPS)
    : next
}

/**
 * Sorts visible calendar events chronologically and selects the next (+1) or previous (-1)
 * event relative to `currentEventId` (wrapping around, or picking first/last if none selected).
 */
export function pickAdjacentEventId(
  events: CalendarEventItem[],
  currentEventId: string | null,
  direction: 1 | -1
): string | null {
  if (events.length === 0) return null
  const ordered = [...events].sort(
    (a, b) =>
      a.startAt - b.startAt ||
      a.endAt - b.endAt ||
      a.eventId.localeCompare(b.eventId)
  )

  if (!currentEventId) {
    return direction === 1 ? ordered[0].eventId : ordered[ordered.length - 1].eventId
  }

  const idx = ordered.findIndex((ev) => ev.eventId === currentEventId)
  if (idx === -1) {
    return direction === 1 ? ordered[0].eventId : ordered[ordered.length - 1].eventId
  }

  const nextIdx = (idx + direction + ordered.length) % ordered.length
  return ordered[nextIdx].eventId
}

/**
 * Shift+Click can span separately scrolled all-day and timed panes. Only
 * include events with a visible card, just like Select All and batch actions.
 */
export function selectEventRange(
  events: CalendarEventItem[],
  anchorId: string | null,
  targetId: string,
  visibleIds: ReadonlySet<string>
): string[] {
  if (!visibleIds.has(targetId)) return []
  if (!anchorId || anchorId === targetId) return [targetId]
  const ordered = events.filter((ev) => visibleIds.has(ev.eventId)).sort(
    (a, b) =>
      a.startAt - b.startAt ||
      a.endAt - b.endAt ||
      a.eventId.localeCompare(b.eventId)
  )
  const fromIdx = ordered.findIndex((ev) => ev.eventId === anchorId)
  const toIdx = ordered.findIndex((ev) => ev.eventId === targetId)
  if (fromIdx === -1 || toIdx === -1) return [targetId]
  const lo = Math.min(fromIdx, toIdx)
  const hi = Math.max(fromIdx, toIdx)
  return ordered.slice(lo, hi + 1).map((ev) => ev.eventId)
}

// Calendar grid rows are local wall times, even on 23- and 25-hour days.
export function localGridTime(day: number, minute: number): number {
  return new Date(day).setHours(0, minute, 0, 0)
}

export function localGridMinute(ms: number): number {
  const d = new Date(ms)
  return d.getHours() * 60 + d.getMinutes()
}

export function shiftLocalTime(ms: number, minutes: number): number {
  const d = new Date(ms)
  return minutes ? d.setMinutes(d.getMinutes() + minutes) : ms
}

function isRepeatedLocalTime(target: number): boolean {
  // Try the offsets on either side of a rollback. If another offset also
  // resolves to this wall time, neither occurrence is a unique target.
  const offset = new Date(target).getTimezoneOffset()
  for (const day of [-1, 1]) {
    const other = new Date(target + day * 86_400_000).getTimezoneOffset()
    if (other === offset) continue
    const alternate = new Date(target + (other - offset) * 60_000)
    if (alternate.getTimezoneOffset() === other) return true
  }
  return false
}

function isValidShortcutShift(from: number, target: number, wallDeltaMs = target - from): boolean {
  // A minute step must agree on both clocks. A day step can span 23 or 25 hours.
  const offsetChange = new Date(target).getTimezoneOffset() - new Date(from).getTimezoneOffset()
  return target - from - offsetChange * 60_000 === wallDeltaMs && !isRepeatedLocalTime(target)
}

/** Move timed events without changing their duration. All-day boundaries stay local. */
export function computeNudgedEventTimes(
  ev: Pick<CalendarEventItem, 'startAt' | 'endAt' | 'allDay'>,
  deltaMinutes: number,
  deltaDays: number,
  source: 'shortcut' | 'drag' = 'shortcut'
): { startAt: number; endAt: number } | null {
  const minutes = deltaDays * 1440 + (ev.allDay ? 0 : deltaMinutes)
  if (!minutes) return null
  const startAt = deltaDays || source === 'drag'
    ? shiftLocalTime(ev.startAt, minutes)
    : ev.startAt + minutes * 60_000
  const endAt = ev.allDay ? shiftLocalTime(ev.endAt, minutes) : startAt + (ev.endAt - ev.startAt)
  if (source === 'shortcut' && !ev.allDay) {
    if (!isValidShortcutShift(ev.startAt, startAt, minutes * 60_000)) return null
    // Day moves anchor the start and preserve elapsed duration across a clock change.
    if (deltaDays ? isRepeatedLocalTime(endAt) : !isValidShortcutShift(ev.endAt, endAt)) return null
  }
  return { startAt, endAt }
}

const MIN_EVENT_DURATION_MS = 15 * 60_000

function atResizeLimit(
  ev: Pick<CalendarEventItem, 'startAt' | 'endAt'>,
  edge: 'start' | 'end',
  deltaMinutes: number
): boolean {
  const shrinking = edge === 'end' ? deltaMinutes < 0 : deltaMinutes > 0
  return shrinking && ev.endAt - ev.startAt <= MIN_EVENT_DURATION_MS
}

/** Adjust either start (top edge) or end (bottom edge / Option+Shift+Arrow) with a 15-min floor. */
export function computeResizedEventTimes(
  ev: Pick<CalendarEventItem, 'startAt' | 'endAt' | 'allDay'>,
  edge: 'start' | 'end',
  deltaMinutes: number,
  source: 'shortcut' | 'drag' = 'shortcut'
): { startAt: number; endAt: number } | null {
  if (ev.allDay || !deltaMinutes) return null
  if (source === 'shortcut' && atResizeLimit(ev, edge, deltaMinutes)) return null
  const from = edge === 'start' ? ev.startAt : ev.endAt
  const shifted = source === 'drag' ? shiftLocalTime(from, deltaMinutes) : from + deltaMinutes * 60_000
  const target = edge === 'start'
    ? Math.min(ev.endAt - MIN_EVENT_DURATION_MS, shifted)
    : Math.max(ev.startAt + MIN_EVENT_DURATION_MS, shifted)
  if (target === from) return null
  if (source === 'shortcut') {
    // The duration floor must not hide a requested time in a gap or fold.
    if (!isValidShortcutShift(from, shifted)) return null
    if (target !== shifted && !isValidShortcutShift(from, target)) return null
  }
  return edge === 'start' ? { startAt: target, endAt: ev.endAt } : { startAt: ev.startAt, endAt: target }
}

export type CalendarTimeAdjustment =
  | { kind: 'move'; deltaMinutes: number; deltaDays?: number; source?: 'drag' }
  | { kind: 'resize'; deltaMinutes: number }

/** Validate the whole selection before saving. An empty list is a no-op, null is a clock conflict. */
export function computeEventTimeUpdates(events: CalendarEventItem[], adjustment: CalendarTimeAdjustment) {
  const updates: Array<{ ev: CalendarEventItem; startAt: number; endAt: number }> = []
  const { deltaMinutes } = adjustment
  const deltaDays = adjustment.kind === 'move' ? adjustment.deltaDays ?? 0 : 0
  if (!deltaMinutes && !deltaDays) return updates
  for (const ev of events) {
    if (ev.allDay && !deltaDays) continue
    if (adjustment.kind === 'resize' && atResizeLimit(ev, 'end', deltaMinutes)) continue
    const times = adjustment.kind === 'resize'
      ? computeResizedEventTimes(ev, 'end', deltaMinutes)
      : computeNudgedEventTimes(ev, deltaMinutes, deltaDays, adjustment.source)
    if (!times) return null
    updates.push({ ev, ...times })
  }
  return updates
}

function defaultPasteStart(ordered: CalendarEventItem[]): number {
  const first = ordered[0]
  if (!first.allDay) return Math.max(...ordered.map((ev) => ev.endAt))
  return ordered.length === 1 ? localMidnight(first.endAt) : shiftLocalTime(first.startAt, 1440)
}

function localDayOffset(from: number, to: number): number {
  // Round the distance between local midnights to account for 23- and 25-hour days.
  return Math.round((localMidnight(to) - localMidnight(from)) / 86_400_000)
}

/**
 * Computes destination times for pasting 1 or N copied events into a target slot while
 * preserving the relative offsets between events in the batch.
 */
export function computeBatchPasteTargets(
  copied: CalendarEventItem[],
  targetSlot?: { startAt: number; allDay?: boolean } | null
): Array<{ source: CalendarEventItem; startAt: number; endAt: number; allDay: boolean }> {
  if (copied.length === 0) return []
  const ordered = [...copied].sort(
    (a, b) => a.startAt - b.startAt || a.endAt - b.endAt || a.eventId.localeCompare(b.eventId)
  )
  const baseAnchorStart = ordered[0].startAt
  const targetStart = targetSlot?.startAt ?? defaultPasteStart(ordered)
  const deltaMs = targetStart - baseAnchorStart

  return ordered.map((ev) => {
    const allDay = targetSlot?.allDay ?? ev.allDay
    if (allDay && ev.allDay) {
      const startAt = localMidnight(targetStart, localDayOffset(baseAnchorStart, ev.startAt))
      // Count the last occupied date for both end-of-day and exclusive midnight endings.
      const days = 1 + Math.max(0, localDayOffset(ev.startAt, ev.endAt - 1))
      return { source: ev, startAt, endAt: localMidnight(startAt, days) - 1, allDay }
    }

    const durationMs = Math.max(15 * 60_000, ev.endAt - ev.startAt)
    const startAt = ev.startAt + deltaMs
    const endAt = allDay ? localMidnight(startAt, 1) - 1 : startAt + durationMs
    return { source: ev, startAt, endAt, allDay }
  })
}

export const CALENDAR_SHORTCUT_ITEMS: ReadonlyArray<{
  keys: string
  description: string
}> = [
  { get keys() { return isMacPlatform() ? t('⌘+点击 / ⇧+点击') : t('Ctrl+点击 / Shift+点击') }, get description() { return t('多选 / 区间连选多个日程') } },
  { get keys() { return formatPrimaryShortcut('A') }, get description() { return t('全选当前视图可见日程') } },
  { get keys() { return isMacPlatform() ? t('⌥ + 拖拽') : t('Alt + 拖拽') }, get description() { return t('拖拽复制日程（支持多选批量复制）') } },
  { keys: '⌘Z / Ctrl+Z', get description() { return t('撤销上一步操作') } },
  { keys: '⇧⌘Z / Ctrl+Y', get description() { return t('重做操作') } },
  { keys: 'Tab / ↑ ↓', get description() { return t('选中下一个 / 上一个日程') } },
  { get keys() { return `Enter / ${formatPrimaryShortcut('E')}` }, get description() { return t('编辑当前选中日程') } },
  { get keys() { return `${formatAltShortcut('↑')} / ${formatAltShortcut('↓')}` }, get description() { return t('选中日程提前 / 延后 15 分钟') } },
  { get keys() { return `${formatAltShortcut('↑', { shift: true })} / ${formatAltShortcut('↓', { shift: true })}` }, get description() { return t('缩短 / 延长选中日程 15 分钟') } },
  { get keys() { return `${formatAltShortcut('←')} / ${formatAltShortcut('→')}` }, get description() { return t('选中日程移到前一天 / 后一天') } },
  { get keys() { return formatPrimaryShortcut('N') }, get description() { return t('新建日程') } },
  { get keys() { return `${formatPrimaryShortcut('C')} / ${formatPrimaryShortcut('X')} / ${formatPrimaryShortcut('V')} / ${formatPrimaryShortcut('D')}` }, get description() { return t('复制 / 剪切 / 粘贴 / 创建副本（支持多选）') } },
  { keys: 'Delete / ⌫', get description() { return t('删除当前选中日程（支持多选）') } },
  { get keys() { return `${formatPrimaryShortcut('1')} / ${formatPrimaryShortcut('2')} / ${formatPrimaryShortcut('3')}` }, get description() { return t('切换 日 / 周 / 月 视图') } },
  { get keys() { return formatPrimaryShortcut('T') }, get description() { return t('回到今天') } },
  { get keys() { return `${formatPrimaryShortcut('←')} / ${formatPrimaryShortcut('→')}` }, get description() { return t('上一周期 / 下一周期') } },
  { get keys() { return formatPrimaryShortcut('F') }, get description() { return t('搜索日程或项目') } },
  { get keys() { return `${formatPrimaryShortcut('S')} / ${formatPrimaryShortcut('R')}` }, get description() { return isMacPlatform() ? t('同步到 Mac / 从 Mac 拉取') : t('保存 / 刷新本地日历') } },
  { keys: 'Esc', get description() { return t('取消选中 / 关闭菜单') } }
]
