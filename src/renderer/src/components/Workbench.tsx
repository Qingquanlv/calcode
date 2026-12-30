import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { UserRound } from 'lucide-react'
import { getLocale, t } from '../../../shared/i18n'
import type { GanttRow, TriageQueueItem } from '../../../shared/types'
import {
  buildReviewAgenda,
  computeNextReviewKey,
  indexAttention,
  reviewReason,
  type ReviewEntry,
  type ReviewSubmitResult,
  type WorkSnapshot,
  type WorkScope,
  type WorkProfile
} from '../../../shared/workbench'
import { computeBarGeometry } from '../utils/gantt-math'
import { resolveTriageEntryKey } from '../utils/task-card-lifecycle'
import { connectChatStates, useChatAttention } from '../stores/chat-state'
import type { ProjectGroup } from '../utils/gantt-math'
import type { TriageDockBinding } from './TriageDockHeader'

type Panel = 'main' | 'review' | `tag:${string}`
export const ALL_REVIEWS = 'all-reviews'
type Toast = (message: string, type?: 'info' | 'success' | 'error') => void
export type Workbench = ReturnType<typeof useWorkbench>

export function useWorkbench(
  revision: number,
  tick: number,
  items: TriageQueueItem[],
  rows: GanttRow[],
  now: number,
  toast: Toast,
  show: () => void
) {
  useEffect(() => connectChatStates(window.api), [])
  const chats = useChatAttention()
  const [snapshot, setSnapshot] = useState<WorkSnapshot>({ tasks: [], tags: [], profiles: {}, events: [] })
  const [panel, setPanel] = useState<Panel>('main')
  const [windowId, setWindowId] = useState('')
  const [entryId, setEntryId] = useState('')
  const [opened, setOpened] = useState<string[]>([])
  const [triageExpanded, setTriageExpanded] = useState(true)
  const [triageTagId, setTriageTagId] = useState<string | null>(null)
  const open = useCallback(
    (next: Panel, id?: string, key?: string) => {
      if (next.startsWith('tag:')) {
        setOpened((prev) => (prev.includes(next) ? prev : [...prev, next]))
        setPanel(next)
        show()
        return
      }
      if (next === 'review') {
        if (id) setWindowId(id)
        if (key !== undefined) setEntryId(key)
        setTriageTagId(null)
        setTriageExpanded(true)
        setPanel('main')
        show()
        return
      }
      setPanel(next)
      show()
    },
    [show]
  )
  const openTriage = useCallback(
    (options?: { tagId?: string | null; itemKey?: string | null; windowId?: string | null }) => {
      if (options?.windowId) setWindowId(options.windowId)
      if (options?.itemKey !== undefined) setEntryId(options.itemKey ?? '')
      setTriageTagId(options?.tagId ?? null)
      setTriageExpanded(true)
      setPanel('main')
      show()
    },
    [show]
  )
  const closeTag = useCallback((tagId: string) => {
    const key = `tag:${tagId}`
    setOpened((prev) => prev.filter((item) => item !== key))
    setPanel((prev) => (prev === key ? 'main' : prev))
  }, [])
  const addTag = useCallback(
    async (name: string, projectId: string | null) => {
      const tag = await window.api.upsertTag({ name, projectId })
      setSnapshot((previous) => ({
        ...previous,
        tags: [tag, ...previous.tags.filter((t) => t.id !== tag.id)]
      }))
      open(`tag:${tag.id}`)
    },
    [open]
  )
  const refresh = useRef(0)
  useEffect(() => {
    const current = ++refresh.current
    void window.api
      .getWorkbench?.()
      .then((data) => {
        if (current !== refresh.current) return
        setSnapshot(data)
        setOpened((prev) => prev.filter((id) => data.tags.some((tag) => id === `tag:${tag.id}`)))
        setPanel((prev) =>
          prev.startsWith('tag:') && !data.tags.some((tag) => prev === `tag:${tag.id}`) ? 'main' : prev
        )
      })
      .catch((err) => toast(String(err), 'error'))
    return () => {
      refresh.current++
    }
  }, [revision, tick, toast])
  const save = useCallback(async (scope: WorkScope, patch: WorkProfile) => {
    const profile = await window.api.saveWorkProfile(scope, patch)
    setSnapshot((old) => ({ ...old, profiles: { ...old.profiles, [scope]: profile } }))
  }, [])
  const agenda = useMemo(() => buildReviewAgenda(snapshot, items, now, chats), [snapshot, items, now, chats])
  const index = useMemo(() => indexAttention(agenda.attention, rows), [agenda, rows])
  const all = windowId === ALL_REVIEWS || !agenda.windows.length
  const slot = agenda.windows.find((w) => w.eventId === windowId) ?? agenda.windows[0]
  const entries: ReviewEntry[] = all ? agenda.attention : slot.entries
  const selected =
    entries.find((e) => e.key === entryId) ??
    (entryId ? agenda.attention.find((e) => e.key === entryId) : undefined) ??
    entries[0] ??
    agenda.attention[0]
  const affected = useMemo(
    () =>
      new Set(
        snapshot.tasks
          .filter((task) => panel === 'main' && triageExpanded && selected && task.dependsOnEventIds?.includes(selected.key))
          .map((task) => task.eventId)
      ),
    [snapshot, selected, panel, triageExpanded]
  )
  const marks = useMemo(
    () =>
      new Map(
        agenda.windows.flatMap((w) => w.entries.map((e) => [e.key, { ...e, windowId: w.eventId }] as const))
      ),
    [agenda]
  )
  const reminded = useRef(new Set<string>())
  useEffect(() => {
    for (const w of agenda.windows) {
      if (w.startAt > now || !w.entries.length || reminded.current.has(w.eventId)) continue
      reminded.current.add(w.eventId)
      toast(t('集中验收已开始，共 {0} 项', w.entries.length), 'info')
    }
  }, [agenda, now, toast])
  const advanceAfterReceipt = useCallback(
    (resolvedKey: string, action: string, result: ReviewSubmitResult) => {
      const remaining = entries.filter((entry) => entry.key !== resolvedKey)
      const nextKey = computeNextReviewKey({
        queueBefore: entries,
        queueAfter: remaining,
        resolvedKey,
        autoNext: true,
        result,
        action,
        sameWindowAndSelection: !entryId || entryId === resolvedKey
      })
      if (nextKey) setEntryId(nextKey)
    },
    [entries, entryId]
  )
  return useMemo(
    () => ({
      snapshot,
      open,
      openTriage,
      closeTag,
      addTag,
      save,
      panel,
      opened,
      triageExpanded,
      setTriageExpanded,
      triageTagId,
      setTriageTagId,
      agenda,
      all,
      entries,
      index,
      count: agenda.attention.length,
      window: slot,
      entryId,
      selected,
      setWindowId,
      setEntryId,
      advanceAfterReceipt,
      affected,
      marks,
      byRow: index.byRow,
      toast
    }),
    [
      snapshot,
      open,
      openTriage,
      closeTag,
      addTag,
      save,
      panel,
      opened,
      triageExpanded,
      triageTagId,
      agenda,
      all,
      entries,
      index,
      slot,
      entryId,
      selected,
      advanceAfterReceipt,
      affected,
      marks,
      toast
    ]
  )
}

export function useTriageDockBinding(
  workbench?: Workbench,
  onSelectTriageItem?: (item: TriageQueueItem) => void
): TriageDockBinding | undefined {
  return useMemo(() => {
    if (!workbench) return undefined
    const etrByItemId = new Map<string, string>()
    for (const entry of workbench.agenda.attention) {
      if (entry.item && entry.range) {
        etrByItemId.set(entry.item.itemId, `${entry.range.minMinutes}–${entry.range.maxMinutes}m`)
      }
    }
    const slot = workbench.agenda.windows[0]
    const filterTagName = workbench.triageTagId
      ? workbench.snapshot.tags.find((tag) => tag.id === workbench.triageTagId)?.name ?? null
      : null
    return {
      collapsed: !workbench.triageExpanded,
      onCollapsedChange: (collapsed) => workbench.setTriageExpanded(!collapsed),
      filterTagId: workbench.triageTagId,
      filterTagName,
      onClearTagFilter: () => workbench.setTriageTagId(null),
      focusItemKey: workbench.selected?.key ?? (workbench.entryId || null),
      onSelectItem: (item) => {
        workbench.setEntryId(resolveTriageEntryKey(item))
        onSelectTriageItem?.(item)
      },
      reviewWindowLabel: slot ? clockTime(slot.startAt) : null,
      etrByItemId,
      onOpenTagChat: (tagId) => workbench.open(`tag:${tagId}`),
      onResolved: (item, action, receipt) => {
        const resolvedKey = item.eventId ?? item.rowId ?? item.itemId
        workbench.advanceAfterReceipt(resolvedKey, action, receipt)
      }
    }
  }, [onSelectTriageItem, workbench])
}

export function groupAttention(group: ProjectGroup, work: Workbench) {
  const first = group.rows[0]
  if (group.groupKind === 'tag' && first?.tagId) return work.index.byTag.get(first.tagId) ?? []
  if (group.groupKind === 'project' && first?.projectId) return work.index.byProject.get(first.projectId) ?? []
  const ids = new Set(group.rows.map(row => work.byRow.get(row.rowId)))
  return work.agenda.attention.filter(entry => entry.item && ids.has(entry.item))
}

export function AttentionChips({ entries, work, compact = false }: {
  entries: ReviewEntry[]
  work: Workbench
  compact?: boolean
}) {
  return (
    <div className="flex gap-1.5 min-w-0 items-center overflow-x-auto [scrollbar-width:thin]">
      {entries.map(entry => {
        const label = entry.chat && compact ? t('主会话') : entry.title
        const when = entry.at ? `${shortDate(entry.at)} ${clockTime(entry.at)}` : t('待安排')
        const reason = reviewReason(entry)
        return (
          <button key={entry.key} type="button"
            title={`${entry.title} · ${reason} · ${when}`}
            onClick={() => work.open('review', entry.windowId ?? ALL_REVIEWS, entry.key)}
            className="flex items-center shrink-0 gap-1 rounded-md px-2 py-1 text-[11px] border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-900 cursor-pointer">
            <strong className="truncate max-w-36">{label}</strong>
            <span className="text-amber-700">{reason}</span>
            {entry.at && <span className="text-violet-700 tabular-nums">{clockTime(entry.at)}</span>}
          </button>
        )
      })}
    </div>
  )
}

export const clockTime = (time: number) =>
  new Date(time).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit', hour12: false })
export const shortDate = (time: number) =>
  new Date(time).toLocaleDateString(getLocale(), { month: 'numeric', day: 'numeric' })
export function MyTime({
  work,
  left,
  scroll,
  width,
  start,
  end,
  onEvent
}: {
  work: Workbench
  left: number
  scroll: number
  width: number
  start: number
  end: number
  onEvent: (time: number, id: string) => void
}) {
  const windows = work.agenda.windows.filter((w) => w.startAt < end && w.endAt > start)
  const used = windows.reduce((sum, w) => sum + w.used, 0)
  const total = windows.reduce((sum, w) => sum + w.capacity, 0)
  const events = useMemo(
    () =>
      work.snapshot.events
        .filter((e) => e.startAt < end && e.endAt > start)
        .sort((a, b) => Number(!!a.reviewScope) - Number(!!b.reviewScope)),
    [work.snapshot, start, end]
  )
  return (
    <div className="flex shrink-0 h-14 border-b border-[#DEE0E3] bg-white">
      <button
        onClick={() => work.open('review')}
        style={{ width: left + 5 }}
        className="flex gap-2 items-center px-3 text-left text-xs border-r border-[#DEE0E3] cursor-pointer hover:bg-[#F6F8FC]"
      >
        <UserRound size={16} />
        {left > 50 && (
          <span className="font-semibold">
            {t('我的时间')}
            <span className="block font-normal text-text-secondary">
              {total ? t('验收 {0} / {1} 分', used, total) : t('集中验收')}
            </span>
          </span>
        )}
      </button>
      <div className="flex-1 overflow-hidden">
        <div className="relative h-full" style={{ width, transform: `translateX(-${scroll}px)` }}>
          {events.map((e) => {
            const g = computeBarGeometry(e.startAt, e.endAt, start, end, width)
            if (!g.visible || g.left + g.width < scroll - 100 || g.left > scroll + 3000) return null
            const slot = windows.find((w) => w.eventId === e.eventId)
            return (
              <button
                type="button"
                key={e.eventId}
                title={`${clockTime(e.startAt)} – ${clockTime(e.endAt)} · ${e.title}`}
                style={{ left: g.left + 1, width: Math.max(3, g.width - 2) }}
                onClick={() => (slot ? work.open('review', e.eventId) : onEvent(e.startAt, e.eventId))}
                className={`absolute inset-y-2 rounded-md text-xs truncate font-medium px-0.5 cursor-pointer hover:brightness-95 ${e.reviewScope ? 'bg-[#F0EBFF] text-[#7246CE]' : 'bg-[#E9EDF4] text-[#59677D]'}`}
              >
                <span className="block truncate">{e.title}</span>
                {g.width > 90 && (
                  <span className="block text-[10px]">
                    {clockTime(e.startAt)} – {clockTime(e.endAt)}
                  </span>
                )}
                {!!slot?.capacity && (
                  <span
                    className="absolute bottom-0 left-0 h-1 bg-[#B7A2ED]"
                    style={{ width: `${(100 * slot.used) / slot.capacity}%` }}
                  />
                )}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}
