import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { getLocale, t } from '../../../shared/i18n'
import type { GanttRow, TriageQueueItem } from '../../../shared/types'
import {
  buildReviewAgenda,
  computeNextReviewKey,
  indexAttention,
  reviewReason,
  type ReviewEntry,
  type ReviewSubmitResult,
  type WorkSnapshot
} from '../../../shared/workbench'
import { resolveTriageEntryKey } from '../utils/task-card-lifecycle'
import { connectChatStates, useChatAttention } from '../stores/chat-state'
import type { ProjectGroup } from '../utils/gantt-math'
import type { TriageDockBinding } from './TriageDockHeader'

type Panel = 'main' | 'review'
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
  const [snapshot, setSnapshot] = useState<WorkSnapshot>({ tasks: [], tags: [] })
  const [entryId, setEntryId] = useState('')
  const [triageExpanded, setTriageExpanded] = useState(true)
  const [triageTagId, setTriageTagId] = useState<string | null>(null)
  const open = useCallback(
    (next: Panel, key?: string) => {
      if (next === 'review') {
        if (key !== undefined) setEntryId(key)
        setTriageTagId(null)
        setTriageExpanded(true)
      }
      show()
    },
    [show]
  )
  const openTriage = useCallback(
    (options?: { tagId?: string | null; itemKey?: string | null }) => {
      if (options?.itemKey !== undefined) setEntryId(options.itemKey ?? '')
      setTriageTagId(options?.tagId ?? null)
      setTriageExpanded(true)
      show()
    },
    [show]
  )
  const refresh = useRef(0)
  useEffect(() => {
    const current = ++refresh.current
    void window.api
      .getWorkbench?.()
      .then((data) => {
        if (current !== refresh.current) return
        setSnapshot(data)
      })
      .catch((err) => toast(String(err), 'error'))
    return () => {
      refresh.current++
    }
  }, [revision, tick, toast])
  const agenda = useMemo(() => buildReviewAgenda(snapshot, items, now, chats), [snapshot, items, now, chats])
  const index = useMemo(() => indexAttention(agenda.attention, rows), [agenda, rows])
  const entries: ReviewEntry[] = agenda.attention
  const selected =
    (entryId ? entries.find((e) => e.key === entryId) : undefined) ??
    entries[0]
  const affected = useMemo(
    () =>
      new Set(
        snapshot.tasks
          .filter((task) => triageExpanded && selected && task.dependsOnEventIds?.includes(selected.key))
          .map((task) => task.eventId)
      ),
    [snapshot, selected, triageExpanded]
  )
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
      triageExpanded,
      setTriageExpanded,
      triageTagId,
      setTriageTagId,
      agenda,
      entries,
      index,
      count: agenda.attention.length,
      entryId,
      selected,
      setEntryId,
      advanceAfterReceipt,
      affected,
      byRow: index.byRow,
      toast
    }),
    [
      snapshot,
      open,
      openTriage,
      triageExpanded,
      triageTagId,
      agenda,
      entries,
      index,
      entryId,
      selected,
      advanceAfterReceipt,
      affected,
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
      etrByItemId,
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
        const reason = reviewReason(entry)
        return (
          <button key={entry.key} type="button"
            title={`${entry.title} · ${reason}`}
            onClick={() => work.open('review', entry.key)}
            className="flex items-center shrink-0 gap-1 rounded-md px-2 py-1 text-[11px] border border-amber-200 bg-amber-50 hover:bg-amber-100 text-amber-900 cursor-pointer">
            <strong className="truncate max-w-36">{label}</strong>
            <span className="text-amber-700">{reason}</span>
          </button>
        )
      })}
    </div>
  )
}

export const clockTime = (time: number) =>
  new Date(time).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit', hour12: false })
