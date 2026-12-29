import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CalendarCheck, RefreshCw, UserRound } from 'lucide-react'
import { getLocale, t } from '../../../shared/i18n'
import { parseChatControl } from '../../../shared/chat-commands'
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
import { connectChatStates, useChatAttention } from '../stores/chat-state'
import type { ProjectGroup } from '../utils/gantt-math'
import { ReviewDetail } from './ReviewDetail'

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
  const selected = entries.find((e) => e.key === entryId) ?? entries[0]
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
      selected,
      advanceAfterReceipt,
      affected,
      marks,
      toast
    ]
  )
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

function ChatReviewDetail({ entry, work }: { entry: ReviewEntry; work: Workbench }) {
  const [preview, setPreview] = useState('')
  const chat = entry.chat!
  useEffect(() => {
    if (work.panel !== 'review' || chat.reason === 'error') return
    let live = true
    const request = chat.reason === 'plan' && entry.tagId
      ? window.api.getTagPlan(entry.tagId).then(plan => plan?.steps.map(s => s.title).join('、'))
      : window.api.getTaskChatHistory({
          threadId: chat.thread === 'main' ? undefined : chat.thread,
          includeTriggerReceipts: false, includeImagePreviews: false, limit: 8
        }).then(messages => {
          for (let i = messages.length - 1; i > 0; i--) {
            const previous = messages[i - 1]
            if (messages[i].role === 'assistant' && previous.role === 'user' && !parseChatControl(previous.content))
              return messages[i].content.trim().slice(-300)
          }
        })
    void request.then(text => { if (live) setPreview(text ?? '') }).catch(() => {
      // The conversation itself remains accessible if a preview is unavailable.
    })
    return () => { live = false }
  }, [chat.reason, chat.thread, entry.tagId, work.panel])
  return (
    <div className="basis-full px-2 space-y-2">
      {preview && <p className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words text-text-primary select-text">{preview}</p>}
      <button type="button" className="cursor-pointer hover:underline" onClick={() => work.open(chat.thread)}>
        {chat.reason === 'plan' ? t('查看拆解草案') : chat.reason === 'question' ? t('前往主会话答复') : t('前往主会话检查错误')}
      </button>
    </div>
  )
}

export function ReviewList({
  work,
  openCalendar,
  rows,
  openRow,
  children,
  onRefresh,
  onSummary
}: {
  children: React.ReactNode
  onRefresh: () => void
  onSummary?: (text: string) => void
  work: Workbench
  openCalendar: () => void
  rows: GanttRow[]
  openRow: (id: string) => void
}) {
  const { window: slot, agenda, selected, affected, all, entries } = work
  const detail = useRef<HTMLDivElement>(null)
  const [sideChatKey, setSideChatKey] = useState<string | null>(null)
  const [sideInput, setSideInput] = useState('')
  const [sideBusy, setSideBusy] = useState(false)
  const [sideReply, setSideReply] = useState<string | null>(null)
  useEffect(() => {
    if (work.panel === 'review') detail.current?.previousElementSibling?.scrollIntoView({ block: 'nearest' })
  }, [selected?.key, work.panel])
  useEffect(() => {
    if (sideChatKey && selected?.key !== sideChatKey) {
      setSideChatKey(null)
      setSideReply(null)
      setSideInput('')
    }
  }, [selected?.key, sideChatKey])
  const submitSideChat = async (entry: ReviewEntry) => {
    const message = sideInput.trim()
    if (!message || sideBusy) return
    setSideBusy(true)
    try {
      const res = await window.api.sendSideChatMessage?.({
        parentThreadId: entry.tagId ? `tag:${entry.tagId}` : 'main',
        reviewKey: entry.key,
        reviewVersion: entry.item?.automation?.updatedAt ?? entry.item?.lastMessageTs ?? Date.now(),
        text: message,
        selectedContext: [
          entry.title,
          entry.item?.automation?.workerSummary || entry.item?.latestPromptSnippet || ''
        ].filter(Boolean).join('\n')
      })
      if (res?.ok && res.content) {
        setSideReply(res.content)
        setSideInput('')
      } else {
        work.toast(res?.error || t('尚未配置大模型 API Key，无法发起只读侧聊'), 'error')
      }
    } catch (err) {
      work.toast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setSideBusy(false)
    }
  }
  const summarize = () => {
    const list = entries
      .slice(0, 50)
      .map((e, i) => `${i + 1}. ${e.chat ? '' : e.tagName || ''} ${e.title} · ${reviewReason(e)} · ${e.at ? shortDate(e.at) + ' ' + clockTime(e.at) : t('待安排')} (${e.key})`)
      .join('\n')
    onSummary?.(
      t('请结合以下验收清单，按目标核对交付证据、阻塞影响和需要我决定的事项，仅汇总，不执行操作。\n{0}', list)
    )
  }
  return (
    <div className="px-3 py-3 space-y-2 text-xs">
      <div className="rounded-xl px-3 py-2.5 bg-[#FAF9FF] border border-[#E3DBFF] space-y-2">
        <div className="flex gap-2 items-center text-violet-700">
          <strong className="text-sm shrink-0">{t('集中验收')}</strong>
          {slot && (
            <select
              className="min-w-0 rounded-md px-1.5 py-1.5 bg-violet-50 text-violet-700"
              aria-label={t('集中验收')}
              value={all ? ALL_REVIEWS : slot.eventId}
              onChange={(e) => {
                work.setWindowId(e.target.value)
                work.setEntryId('')
              }}
            >
              <option value={ALL_REVIEWS}>{t('全部需要我')} · {work.count}</option>
              {agenda.windows.map((w) => (
                <option key={w.eventId} value={w.eventId}>
                  {shortDate(w.startAt)} · {clockTime(w.startAt)} – {clockTime(w.endAt)} · {w.title}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="ml-auto cursor-pointer text-primary"
            title={t('前往日历')}
            onClick={openCalendar}
          >
            <CalendarCheck size={16} />
          </button>
        </div>
        {all && slot ? (
          <p className="text-text-secondary">{t('已安排 {0} 项 · 待安排 {1} 项', work.count - agenda.pending.length, agenda.pending.length)}</p>
        ) : slot ? (
          <>
            <div className="flex justify-between text-text-secondary">
              <span>{t('已排 {0} 分钟', slot.used)}</span>
              <span className="text-emerald-700">
                {t('余 {0} 分钟', slot.available)}
                {slot.bufferMinutes ? ` · ${t('建议留 {0} 分缓冲', slot.bufferMinutes)}` : ''}
              </span>
            </div>
            <div className="h-1.5 bg-[#E9EDF4] rounded-full overflow-hidden">
              <div
                className="h-full bg-[#B7A2ED]"
                style={{ width: `${(100 * slot.used) / (slot.capacity || 1)}%` }}
              />
            </div>
            {!slot.entries.length && (
              <p className="text-text-secondary py-2">{t('此时段暂无可安排的任务')}</p>
            )}
            {agenda.pending.length > 0 && (
              <button type="button" className="text-amber-700 cursor-pointer hover:underline"
                onClick={() => work.open('review', ALL_REVIEWS, agenda.pending[0].key)}>
                {t('待安排')} · {agenda.pending.length} →
              </button>
            )}
          </>
        ) : (
          <button
            type="button"
            className="text-left bg-violet-50 text-violet-700 rounded-lg p-3 cursor-pointer"
            onClick={openCalendar}
          >
            {t('在日历上拖选时间，将日程用途设为集中验收。')}
          </button>
        )}
      </div>
      <div className="flex items-center justify-between text-[11px] text-text-secondary py-1">
        <strong>
          {all ? t('需要我') : t('验收清单')} · {entries.length}
        </strong>
        <span className="ml-auto">{t('优先解除阻塞')}</span>
        <button
          type="button"
          className="ml-2 cursor-pointer hover:text-primary"
          title={t('刷新会话')}
          onClick={onRefresh}
        >
          <RefreshCw size={13} />
        </button>
      </div>
      <div>
        {all && !entries.length && <p className="py-3 text-center text-text-secondary">{t('暂无需要你处理的事项')}</p>}
        {entries.flatMap((entry, i) => [
          <div key={entry.key}>
            {all && i === entries.length - agenda.pending.length && (
              <h4 className="px-2 py-2 text-text-secondary">
                {t('待安排')} · {agenda.pending.length}
              </h4>
            )}
            <button
              type="button"
              onClick={() => work.setEntryId(entry.key)}
              aria-pressed={selected?.key === entry.key}
              className="grid w-full mb-1.5 border border-[#DEE3EF] aria-pressed:border-[#93B4FF] grid-cols-[42px_minmax(0,1fr)_auto] text-left gap-1.5 rounded-lg px-2 py-2.5 hover:bg-[#F6F8FC] cursor-pointer aria-pressed:bg-[#EDF3FF] aria-pressed:shadow-[inset_3px_0_#245BDB]"
            >
              <span className="tabular-nums text-text-secondary">
                {entry.at ? <>{all && <span className="block text-[10px]">{shortDate(entry.at)}</span>}{clockTime(entry.at)}</> : '—'}
              </span>
              <span className="min-w-0">
                <strong className="block truncate">{entry.title}</strong>
                <span className="block truncate text-text-secondary mt-1">
                  {!entry.chat && <>{entry.tagName || entry.item?.projectName || t('未关联项目')} · </>}
                  {reviewReason(entry)}
                </span>
              </span>
              <span
                className="text-text-secondary tabular-nums"
                title={entry.range?.basis}
              >
                {entry.range ? `${entry.range.minMinutes}–${entry.range.maxMinutes}m` : t('{0} 分', entry.minutes)}
              </span>
            </button>
          </div>,
          entry.key === selected?.key && (
            <div key={`detail:${entry.key}`} ref={detail} className="flex gap-2 flex-wrap text-primary mb-3">
              {selected.chat && <ChatReviewDetail key={selected.chat.reason} work={work} entry={selected} />}
              <div className="basis-full">
                <ReviewDetail
                  entry={selected}
                  question={selected.item?.analysis?.blockerSummary ?? null}
                  detailText={
                    selected.item?.automation?.workerSummary ??
                    (selected.tagId ? work.snapshot.profiles[`tag:${selected.tagId}`]?.criteria : null) ??
                    null
                  }
                  affectedTitles={rows
                    .filter((row) => row.plannedBlocks.some((b) => affected.has(b.eventId)))
                    .map((row) => row.taskTitle)}
                  onOpenSource={selected.item?.rowId ? () => openRow(selected.item!.rowId) : undefined}
                  onOpenSideChat={() => setSideChatKey((prev) => (prev === selected.key ? null : selected.key))}
                />
              </div>
              {sideChatKey === selected.key && (
                <div className="basis-full rounded-lg border border-[#D8E1F0] bg-[#FAFBFD] p-2.5 space-y-2 text-text-primary">
                  <div className="text-[11px] font-medium text-[#245BDB]">
                    {t('只读侧聊（仅追问上下文，不会自动提交审批）')}
                  </div>
                  {sideReply && (
                    <p className="text-[11.5px] whitespace-pre-wrap break-words bg-white border border-[#E5E7EB] rounded-md p-2 max-h-36 overflow-y-auto select-text">
                      {sideReply}
                    </p>
                  )}
                  <div className="flex gap-1.5">
                    <input
                      type="text"
                      value={sideInput}
                      disabled={sideBusy}
                      onChange={(e) => setSideInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                          e.preventDefault()
                          void submitSideChat(selected)
                        }
                      }}
                      placeholder={t('输入追问内容（只读讨论，不触发审批）')}
                      className="flex-1 min-w-0 px-2 py-1 text-xs rounded-md border border-[#DEE0E3] bg-white"
                    />
                    <button
                      type="button"
                      disabled={sideBusy || !sideInput.trim()}
                      onClick={() => void submitSideChat(selected)}
                      className="px-2.5 py-1 rounded-md text-xs bg-primary text-white cursor-pointer disabled:opacity-50"
                    >
                      {sideBusy ? t('思考中…') : t('追问')}
                    </button>
                  </div>
                </div>
              )}
              {!selected.chat && selected.tagId && (
                <button
                  className="cursor-pointer hover:underline"
                  onClick={() => work.open(`tag:${selected.tagId}`)}
                >
                  {t('打开标签主会话')}
                </button>
              )}
              {rows
                .filter((row) => row.plannedBlocks.some((b) => affected.has(b.eventId)))
                .map((row) => (
                  <button
                    className="cursor-pointer truncate"
                    key={row.rowId}
                    onClick={() => openRow(row.rowId)}
                  >
                    {t('影响任务 · {0}', row.taskTitle)}
                  </button>
                ))}
              {!selected.item && !selected.chat && (
                <p className="text-text-secondary">{t('预计完成后需要验收，实际结果以子会话为准。')}</p>
              )}
              {selected.item && children}
            </div>
          )
        ])}
      </div>
      {entries.length > 0 && (
        <div className="sticky bottom-0 flex gap-2 border-t border-[#E1E4EA] bg-white py-2">
          <button
            type="button"
            onClick={summarize}
            className="flex-1 border border-[#DEE0E3] rounded-md py-2 cursor-pointer hover:bg-slate-50"
          >
            {t('汇总进展')}
          </button>
          <button
            type="button"
            onClick={() => selected?.chat ? work.open(selected.chat.thread) : detail.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })}
            className="flex-1 rounded-md py-2 cursor-pointer bg-primary text-white"
          >
            {t('开始处理')}
          </button>
        </div>
      )}
    </div>
  )
}
