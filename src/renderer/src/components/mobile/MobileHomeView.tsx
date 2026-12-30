import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import {
  BarChart3,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock3,
  GitBranch,
  Sparkles,
  TriangleAlert,
  ClipboardCheck,
  MessageSquareReply,
  MessageSquare,
  RotateCw,
  Send
} from 'lucide-react'
import { canLaunchTask, clock, dayLabel, localDay } from './mobile-tasks'
import { t } from '../../../../shared/i18n'
import { formatCliToolLabel } from '../../../../shared/agents'
import { estimateHumanReviewRange } from '../../../../shared/workbench'
import { mobilePreviewText } from './MobileTaskSummary'
import { BriefingControls } from '../BriefingCard'
import type { BriefingPeriod } from '../../hooks/useChiefOfStaff'
import { MobileBottomSheet } from './MobileBottomSheet'
import { MobileQuotaStrip } from './MobileQuotaSection'
import { MobileToday, type ProgressFilter } from './MobileToday'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  DeterministicBriefing,
  GanttRow,
  QuotaSnapshot,
  TriageQueueItem
} from '../../../../shared/types'

export interface MobileHomeViewProps {
  toolbar?: ReactNode
  rows: GanttRow[]
  progressFilter: ProgressFilter | null
  setProgressFilter: (filter: ProgressFilter | null) => void
  onRangeChange: (start: number, end: number) => void
  events: CalendarEventItem[]
  onOpenDay: (day: number) => void
  overview: ReturnType<typeof buildHomeOverview>
  isLoading: boolean
  isReadOnly: boolean
  nowMs: number
  onOpenSession: (rowId: string) => void
  onOpenTaskDetail: (target: { row: GanttRow | null; eventId: string | null }) => void
  pendingAction: boolean
  deferAction: (card: HomeActionCard, message: string, run: () => Promise<boolean>) => Promise<boolean>
  onQuickReplyTriage: (item: TriageQueueItem, text: string, optionLabel?: string) => Promise<boolean>
  onSendSessionReply?: (row: GanttRow, text: string) => Promise<boolean>
  onRetryTask: (eventId: string) => Promise<boolean>
  onStopTask: (eventId: string) => Promise<void>
  onAcceptTask: (row: GanttRow, eventId: string | null) => Promise<boolean>
  briefing?: DeterministicBriefing | null
  briefingPeriod?: BriefingPeriod
  onBriefingPeriodChange?: (period: BriefingPeriod) => void
  memoryPendingCount?: number
  onOpenMemoryGovernance?: () => void
  onOpenMainChat?: () => void
  onOpenDashboard?: () => void
  quotaSnapshot?: QuotaSnapshot | null
  quotaBusy?: boolean
  onRefreshQuota?: () => void
  onToast?: (message: string, type?: 'info' | 'success' | 'error') => void
}

export interface HomeActionCard {
  id: string
  bucket: 'questioning' | 'error' | 'review' | 'running'
  title: string
  projectName: string
  toolLabel: string
  snippet: string
  row: GanttRow | null
  triage: TriageQueueItem | null
  eventId: string | null
  startedAt: number | null
  canRetry: boolean
  prBadge: string | null
}

const STALE_RUNNING_ROW_MS = 24 * 60 * 60_000

export function buildHomeOverview(
  rows: GanttRow[],
  triageItems: TriageQueueItem[],
  automations: CalendarEventAutomation[],
  nowMs?: number
) {
  const rowById = new Map<string, GanttRow>()
  const rowBySession = new Map<string, GanttRow>()
  const rowByEvent = new Map<string, GanttRow>()
  for (const r of rows) {
    rowById.set(r.rowId, r)
    if (r.tool && r.sessionId) rowBySession.set(`${r.tool}:${r.sessionId}`, r)
    for (const block of r.plannedBlocks) {
      if (block.eventId && !rowByEvent.has(block.eventId)) rowByEvent.set(block.eventId, r)
    }
  }
  const autoByEvent = new Map(automations.map((a) => [a.eventId, a]))
  const seenRowIds = new Set<string>()
  const seenItemIds = new Set<string>()
  const result: HomeActionCard[] = []

  // 1. Authoritative triage queue items only (mirrors Desktop TriageInboxPanel & ChiefOfStaffService).
  //    Never resurrect board rows that TriageQueueService already filtered out (dismissed, snoozed,
  //    replied, locally completed, closed automations, disabled agents, or outside the rolling window).
  for (const item of triageItems) {
    if (seenItemIds.has(item.itemId)) continue
    const row =
      rowById.get(item.rowId) ??
      (item.tool !== 'event' && item.sessionId
        ? rowBySession.get(`${item.tool}:${item.sessionId}`)
        : undefined) ??
      (item.eventId ? rowByEvent.get(item.eventId) : undefined) ??
      null
    seenItemIds.add(item.itemId)
    if (row) seenRowIds.add(row.rowId)
    const bucket: HomeActionCard['bucket'] =
      item.category === 'questioning'
        ? 'questioning'
        : item.category === 'error' ||
            item.category === 'waiting_human' ||
            item.category === 'interrupted' ||
            item.category === 'missed'
          ? 'error'
          : 'review'
    const eventId = item.eventId ?? row?.plannedBlocks[0]?.eventId ?? null
    const auto = eventId ? autoByEvent.get(eventId) : undefined
    const lastTurn = row?.turns?.[row.turns.length - 1]
    const pr = item.automation?.prNumber
      ? `#${item.automation.prNumber}${item.automation.prCiStatus ? ` · ${item.automation.prCiStatus}` : ''}`
      : auto?.prNumber
        ? `#${auto.prNumber}${auto.prCiStatus ? ` · ${auto.prCiStatus}` : ''}`
        : null
    result.push({
      id: `triage:${item.itemId}`,
      bucket,
      title: item.taskTitle || row?.taskTitle || '',
      projectName: item.projectName || row?.linkedProjectName || row?.projectName || '',
      toolLabel: item.tool === 'event' ? t('计划任务') : formatCliToolLabel(item.tool),
      snippet:
        item.analysis?.blockerSummary ||
        item.latestPromptSnippet ||
        item.automation?.lastError ||
        lastTurn?.waitingPrompt ||
        auto?.lastError ||
        row?.summary?.pendingOrQuestion ||
        row?.summary?.progress ||
        lastTurn?.assistantPreview ||
        item.reasons.join(' · '),
      row,
      triage: item,
      eventId,
      canRetry: !!eventId && canLaunchTask(auto),
      startedAt: item.waitingSinceAt || item.startAt || row?.startedAt || null,
      prBadge: pr
    })
  }

  // 2. Actively running rows only (for Today "Running" counter and sheet).
  //    Ignore stale historical `answering` sessions (>24h idle without a live running automation)
  //    that happen to fall inside the mobile calendar grid's multi-week board fetch window.
  for (const row of rows) {
    if (seenRowIds.has(row.rowId)) continue
    if (row.status === 'completed' || row.status === 'cancelled') continue
    const matchedBlock = row.plannedBlocks.find((b) => autoByEvent.has(b.eventId))
    const eventId = matchedBlock?.eventId ?? row.plannedBlocks[0]?.eventId ?? null
    const auto = eventId ? autoByEvent.get(eventId) : undefined
    const autoRunning = Boolean(
      auto &&
        !auto.closedAt &&
        (auto.runState === 'running' || auto.status === 'running' || auto.status === 'preparing')
    )
    const latestActivityMs = Math.max(row.lastMessageTs ?? 0, row.endedAt ?? 0, row.startedAt ?? 0)
    const staleAnswering =
      !autoRunning &&
      nowMs != null &&
      latestActivityMs > 0 &&
      nowMs - latestActivityMs > STALE_RUNNING_ROW_MS
    if (!autoRunning && (row.status !== 'answering' || staleAnswering)) continue

    seenRowIds.add(row.rowId)
    const lastTurn = row.turns?.[row.turns.length - 1]
    const snippet =
      lastTurn?.waitingPrompt ||
      auto?.lastError ||
      row.summary?.pendingOrQuestion ||
      row.summary?.progress ||
      lastTurn?.assistantPreview ||
      ''
    const pr = auto?.prNumber ? `#${auto.prNumber}${auto.prCiStatus ? ` · ${auto.prCiStatus}` : ''}` : null
    result.push({
      id: `row:${row.rowId}`,
      bucket: 'running',
      title: row.taskTitle,
      projectName: row.projectName,
      toolLabel: row.tool ? formatCliToolLabel(row.tool) : t('未绑定'),
      snippet,
      row,
      triage: null,
      eventId,
      canRetry: canLaunchTask(auto),
      startedAt: row.startedAt,
      prBadge: pr
    })
  }

  const order: Record<HomeActionCard['bucket'], number> = {
    questioning: 0,
    error: 1,
    review: 2,
    running: 3
  }
  const cards = result.sort((a, b) => order[a.bucket] - order[b.bucket])
  const counts = { questioning: 0, error: 0, review: 0, running: 0 }
  for (const card of cards) counts[card.bucket]++
  return { cards, counts, attentionCount: cards.length - counts.running }
}

const groups = ['questioning', 'error', 'review'] as const
type Group = (typeof groups)[number]
const appearance = {
  questioning: { icon: MessageSquareReply, tone: 'violet' },
  error: { icon: TriangleAlert, tone: 'coral' },
  review: { icon: ClipboardCheck, tone: 'teal' }
} as const

type DecisionCard = HomeActionCard & { bucket: Group }
type Draft = { text: string; option?: { label: string; reply: string } }

// Measure the rendered line so a short question fits without an extra control.
function DecisionPreview({ text }: { text: string }) {
  const line = useRef<HTMLSpanElement>(null)
  const [full, setFull] = useState(false)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const el = line.current
    if (!el || full) return
    const measure = () => setClipped(el.scrollWidth > el.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [text, full])
  return (
    <p className="decision-preview">
      <span className={full ? undefined : 'truncate'} ref={line}>
        {text}
      </span>
      {(clipped || full) && (
        <button type="button" className="readmore" aria-expanded={full} onClick={() => setFull(!full)}>
          {full ? t('收起') : t('展开')}
        </button>
      )}
    </p>
  )
}

function Decision({
  card,
  label,
  actions,
  open,
  onToggle,
  onFinish,
  draft,
  setDraft
}: {
  card: DecisionCard
  label: string
  actions: MobileHomeViewProps
  open: boolean
  onToggle: () => void
  onFinish: () => void
  draft?: Draft
  setDraft: (draft?: Draft) => void
}) {
  const { isReadOnly, onOpenSession, onQuickReplyTriage, onSendSessionReply, onRetryTask, onAcceptTask } =
    actions
  const { bucket: group, row, eventId, triage } = card
  const { icon: Icon, tone } = appearance[group]
  const [busy, setBusy] = useState(false)
  const [sideOpen, setSideOpen] = useState(false)
  const [sideInput, setSideInput] = useState('')
  const [sideBusy, setSideBusy] = useState(false)
  const [sideReply, setSideReply] = useState<string | null>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const rangeEstimate = estimateHumanReviewRange({
    kind: group === 'questioning' ? 'question' : group === 'review' ? 'code_review' : 'permit'
  })
  const session = row?.sessionId ? row : null
  const direct = group === 'questioning' && triage?.canDirectReply && triage.tool !== 'event'
  const canWrite = !isReadOnly && (direct || (onSendSessionReply && session))
  const options = direct ? (triage?.analysis?.quickOptions ?? []) : []
  const answer = group === 'questioning'
  const editing = draft !== undefined
  const blocked = busy || actions.pendingAction
  const text = mobilePreviewText(card.snippet)
  const when = card.triage?.lastMessageTs ?? row?.lastMessageTs ?? card.startedAt
  const stamp = when ? (localDay(when) === localDay(actions.nowMs) ? clock(when) : dayLabel(when)) : ''
  const subtitle = open
    ? [card.projectName, card.toolLabel, stamp]
    : [card.projectName, text || card.toolLabel]
  const action = isReadOnly ? label : answer ? t('回复') : group === 'error' ? t('排查') : t('验收')
  const toggle = open ? t('收起') : action
  const title = (
    <>
      <span className="symbol">
        <Icon size={19} />
      </span>
      <span className="lines">
        <b>{card.title}</b>
        <small>{subtitle.filter(Boolean).join(' · ')}</small>
      </span>
    </>
  )
  const act = async (message: string, run: () => Promise<boolean>) => {
    if (blocked) return
    setBusy(true)
    try {
      if (await actions.deferAction(card, message, run)) {
        setDraft()
        onFinish()
      }
    } finally {
      setBusy(false)
    }
  }
  const startEditing = (value: Draft) => {
    setDraft(value)
    requestAnimationFrame(() => {
      editor.current?.focus()
      editor.current?.scrollIntoView({ block: 'nearest' })
    })
  }
  const send = () => {
    const clean = draft?.text.trim()
    if (!clean) return
    const option = draft?.option
    const selected = option?.reply.trim() === clean ? option.label : undefined
    if (direct && triage) {
      void act(t('即将发送回复'), () => onQuickReplyTriage(triage, clean, selected))
    } else if (row && onSendSessionReply) {
      void act(t('即将发送回复'), () => onSendSessionReply(row, clean))
    }
  }
  const chat = session && (
    <button
      type="button"
      aria-label={t('查看会话') + ' · ' + card.title}
      className="muted"
      onClick={() => onOpenSession(session.rowId)}
    >
      <MessageSquare size={16} />
      {t('会话')}
    </button>
  )
  const submitSideChat = async () => {
    const clean = sideInput.trim()
    if (!clean || sideBusy || isReadOnly) return
    setSideBusy(true)
    try {
      const res = await window.api?.sendSideChatMessage?.({
        parentThreadId: row?.tagId ? `tag:${row.tagId}` : 'main',
        reviewKey: card.id,
        reviewVersion: triage?.automation?.updatedAt ?? triage?.lastMessageTs ?? actions.nowMs,
        text: clean,
        selectedContext: [card.title, card.snippet].filter(Boolean).join('\n')
      })
      if (res?.ok && res.content) {
        setSideReply(res.content)
        setSideInput('')
      } else {
        actions.onToast?.(res?.error || t('尚未配置大模型 API Key，无法发起只读侧聊'), 'error')
      }
    } catch (err) {
      actions.onToast?.(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setSideBusy(false)
    }
  }
  return (
    <article className="mobile-decision" data-tone={tone}>
      <div className="item">
        <button
          type="button"
          className="row"
          aria-label={(row || eventId ? t('任务详情') : toggle) + ' · ' + card.title}
          onClick={row || eventId ? () => actions.onOpenTaskDetail({ row, eventId }) : onToggle}
        >
          {title}
        </button>
        <button
          type="button"
          className="action"
          aria-expanded={open}
          aria-label={toggle + ' · ' + card.title}
          onClick={onToggle}
        >
          {toggle}
          <ChevronDown size={14} />
        </button>
      </div>
      {open && (
        <div className="inlinebody" role="group" aria-label={card.title}>
          <div className="flex items-center justify-between gap-2 text-xs mb-1" style={{ color: 'var(--m-text-secondary)' }}>
            <span className="inline-flex items-center gap-1 tabular-nums" title={rangeEstimate.basis}>
              <Clock3 size={12} />
              {rangeEstimate.minMinutes}–{rangeEstimate.maxMinutes}m · {rangeEstimate.basis}
            </span>
            {!isReadOnly && (
              <button
                type="button"
                className="inline-flex items-center gap-1 text-xs font-medium cursor-pointer"
                style={{ color: 'var(--m-primary)' }}
                onClick={() => setSideOpen((prev) => !prev)}
              >
                <GitBranch size={12} />
                {t('发起侧聊')}
              </button>
            )}
          </div>
          {text && <DecisionPreview key={text} text={text} />}
          {card.prBadge && <p className="sub">PR {card.prBadge}</p>}
          {sideOpen && (
            <div
              className="rounded-xl p-2.5 my-2 space-y-2 text-xs"
              style={{
                backgroundColor: 'var(--m-surface-elevated)',
                border: '1px solid var(--m-border)'
              }}
            >
              <div className="font-medium" style={{ color: 'var(--m-primary)' }}>
                {t('只读侧聊（仅追问上下文，不会自动提交审批）')}
              </div>
              {sideReply && (
                <p
                  className="whitespace-pre-wrap break-words rounded-lg p-2"
                  style={{ backgroundColor: 'var(--m-surface)', color: 'var(--m-text-primary)' }}
                >
                  {sideReply}
                </p>
              )}
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={sideInput}
                  disabled={sideBusy}
                  onChange={(e) => setSideInput(e.target.value)}
                  placeholder={t('输入追问内容（只读讨论，不触发审批）')}
                  className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-xs"
                  style={{
                    backgroundColor: 'var(--m-surface)',
                    border: '1px solid var(--m-border)',
                    color: 'var(--m-text-primary)'
                  }}
                />
                <button
                  type="button"
                  disabled={sideBusy || !sideInput.trim()}
                  onClick={() => void submitSideChat()}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium text-white cursor-pointer disabled:opacity-50"
                  style={{ backgroundColor: 'var(--m-solid)' }}
                >
                  {sideBusy ? t('思考中…') : t('追问')}
                </button>
              </div>
            </div>
          )}
          {canWrite && editing && (
            <textarea
              ref={editor}
              rows={2}
              value={draft?.text ?? ''}
              disabled={blocked}
              aria-label={answer ? t('输入快捷回复给智能体...') : t('补充意见')}
              placeholder={answer ? t('快捷回复…') : t('补充意见')}
              onChange={(e) => setDraft({ ...draft, text: e.target.value })}
            />
          )}
          <div className="inlineactions">
            {canWrite && editing ? (
              <>
                {chat}
                <button type="button" disabled={blocked} className="muted" onClick={() => setDraft()}>
                  {t('取消')}
                </button>
                <button
                  type="button"
                  disabled={blocked || !draft?.text.trim()}
                  className="send"
                  aria-label={answer ? t('发送回复') : t('发送意见')}
                  onClick={send}
                >
                  <Send size={15} />
                  {answer ? t('发送回复') : t('发送意见')}
                </button>
              </>
            ) : (
              <>
                {answer &&
                  canWrite &&
                  options.map((option, i) => (
                    <button
                      key={option.id ?? i}
                      type="button"
                      disabled={blocked}
                      onClick={() => startEditing({ text: option.reply, option })}
                    >
                      {option.label}
                    </button>
                  ))}
                {group === 'error' && !isReadOnly && eventId && card.canRetry && (
                  <button
                    type="button"
                    disabled={blocked}
                    onClick={() => void act(t('即将重试'), () => onRetryTask(eventId))}
                  >
                    <RotateCw size={15} />
                    {t('重试执行')}
                  </button>
                )}
                {group === 'review' && !isReadOnly && row && (
                  <button
                    type="button"
                    disabled={blocked}
                    onClick={() => void act(t('即将确认验收'), () => onAcceptTask(row, eventId))}
                  >
                    <Check size={16} />
                    {t('确认验收')}
                  </button>
                )}
                {canWrite && group !== 'error' && (
                  <button
                    type="button"
                    aria-label={answer && !options.length ? t('编辑回复') : undefined}
                    className={answer && options.length ? 'muted' : ''}
                    disabled={blocked}
                    onClick={() => startEditing({ text: '' })}
                  >
                    {answer ? (options.length ? t('自定义') : t('回复')) : t('补充意见')}
                  </button>
                )}
                {(!answer || !canWrite || !options.length) && chat}
              </>
            )}
          </div>
        </div>
      )}
    </article>
  )
}

export function MobileHomeView(props: MobileHomeViewProps) {
  const { cards, counts, attentionCount } = props.overview
  const [drafts, setDrafts] = useState<Record<string, Draft | undefined>>({})
  // Undefined selects the first result after async load. Null means the user closed it.
  const [openId, setOpenId] = useState<string | null>()
  const [filter, setFilter] = useState<Group | null>(null)
  const [expanded, setExpanded] = useState(false)
  const labels = { questioning: t('待回复'), error: t('待修复'), review: t('待验收') }
  const selected = filter && counts[filter] ? filter : null
  const queue = cards.filter(
    (card): card is HomeActionCard & { bucket: Group } =>
      card.bucket !== 'running' && (!selected || card.bucket === selected)
  )
  // Include one from each queue before filling the remaining slots in triage order.
  const first = new Set(groups.map((group) => queue.find((card) => card.bucket === group)).filter(Boolean))
  const ordered = selected
    ? queue
    : [...queue.filter((card) => first.has(card)), ...queue.filter((card) => !first.has(card))]
  const limit = 4
  const current = openId === undefined ? ordered[0]?.id : openId
  const [choosing, setChoosing] = useState(false)
  if (props.isLoading && !cards.length && !props.rows?.length && !props.events?.length) {
    return (
      <div aria-busy="true">
        {props.toolbar}
        <div className="p-3 space-y-3 animate-pulse">
          <div className="bg-[var(--m-soft)] rounded-[18px] h-28" />
          <div className="mobile-panel h-32" />
          <div className="mobile-panel h-60" />
        </div>
      </div>
    )
  }
  return (
    <div className="mw mobile-home flex-1 min-h-0 mobile-scroll-y">
      {props.toolbar}
      <MobileToday {...props}>
        {props.quotaSnapshot && props.onRefreshQuota && (
          <MobileQuotaStrip
            snapshot={props.quotaSnapshot}
            nowMs={props.nowMs}
            busy={Boolean(props.quotaBusy)}
            onRefresh={props.onRefreshQuota}
          />
        )}
        {props.briefing && (
          <section className="sectionwrap" data-mobile-cos-briefing="">
            <div
              className="rounded-2xl p-3.5 space-y-2 text-xs"
              style={{
                backgroundColor: 'var(--m-surface-elevated)',
                border: '1px solid var(--m-border)'
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 font-semibold text-sm" style={{ color: 'var(--m-text-primary)' }}>
                  <Sparkles size={15} style={{ color: 'var(--m-primary)' }} />
                  {props.briefingPeriod === 'weekly' ? t('幕僚长周报') : t('幕僚长今日简报')}
                </span>
                {props.onOpenMemoryGovernance && (
                  <button
                    type="button"
                    onClick={props.onOpenMemoryGovernance}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium cursor-pointer"
                    style={{
                      backgroundColor: (props.memoryPendingCount ?? 0) > 0 ? 'var(--m-warn-container)' : 'var(--m-surface-variant)',
                      color: (props.memoryPendingCount ?? 0) > 0 ? 'var(--m-warn)' : 'var(--m-text-secondary)'
                    }}
                  >
                    <Brain size={12} />
                    <span>
                      {t('记忆治理')}
                      {(props.memoryPendingCount ?? 0) > 0 ? ` · ${props.memoryPendingCount}` : ''}
                    </span>
                  </button>
                )}
              </div>
              {props.onBriefingPeriodChange && (
                <BriefingControls briefing={props.briefing} period={props.briefingPeriod ?? 'morning'}
                  onChange={props.onBriefingPeriodChange} />
              )}
              <p className="text-xs leading-relaxed" style={{ color: 'var(--m-text-secondary)' }}>
                {props.briefing.headline}
              </p>
              <div className="text-[11px] tabular-nums" style={{ color: 'var(--m-text-muted)' }}>
                {t(
                  '待处理 {0} · 并发 {1} · 候选记忆 {2}',
                  props.briefing.metrics.waitingCount,
                  props.briefing.metrics.activeConcurrency,
                  props.briefing.metrics.pendingMemories
                )}
              </div>
              {props.briefing.topActions.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  {props.briefing.topActions.slice(0, 3).map((act) => (
                    <div
                      key={act.targetKey}
                      className="rounded-xl px-2.5 py-1.5 flex items-center justify-between gap-2"
                      style={{ backgroundColor: 'var(--m-surface)' }}
                    >
                      <span className="truncate font-medium" style={{ color: 'var(--m-text-primary)' }}>
                        {act.title}
                      </span>
                      <span className="shrink-0 text-[11px]" style={{ color: 'var(--m-primary)' }}>
                        {act.reason}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {(props.onOpenMainChat || props.onOpenDashboard) && (
                <div className="flex items-center gap-2 pt-1">
                  {props.onOpenMainChat && (
                    <button
                      type="button"
                      data-mobile-briefing-chat=""
                      onClick={props.onOpenMainChat}
                      className="flex-1 min-h-[34px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-white cursor-pointer"
                      style={{ backgroundColor: 'var(--m-solid)' }}
                    >
                      <Sparkles size={13} />
                      <span>{t('进入主会话')}</span>
                    </button>
                  )}
                  {props.onOpenDashboard && (
                    <button
                      type="button"
                      data-mobile-open-dashboard=""
                      onClick={props.onOpenDashboard}
                      className="min-h-[34px] px-3 rounded-xl inline-flex items-center justify-center gap-1.5 text-xs font-medium cursor-pointer"
                      style={{
                        backgroundColor: 'var(--m-surface)',
                        color: 'var(--m-text-primary)',
                        border: '1px solid var(--m-border)'
                      }}
                    >
                      <BarChart3 size={13} style={{ color: 'var(--m-primary)' }} />
                      <span>
                        {t('效能看板')}
                        {(props.briefing.metrics.flowEfficiencyPct ?? 0) > 0
                          ? ` · ${props.briefing.metrics.flowEfficiencyPct}%`
                          : ''}
                      </span>
                    </button>
                  )}
                </div>
              )}
            </div>
          </section>
        )}
        {!props.briefing && props.onOpenDashboard && (
          <section className="sectionwrap mt-2">
            <button
              type="button"
              data-mobile-open-dashboard=""
              onClick={props.onOpenDashboard}
              className="w-full rounded-2xl px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs font-medium cursor-pointer"
              style={{
                backgroundColor: 'var(--m-surface-elevated)',
                border: '1px solid var(--m-border)',
                color: 'var(--m-text-primary)'
              }}
            >
              <span className="inline-flex items-center gap-2 min-w-0">
                <BarChart3 size={15} style={{ color: 'var(--m-primary)' }} />
                <span className="font-semibold">{t('效能看板')}</span>
                <span className="truncate" style={{ color: 'var(--m-text-muted)' }}>
                  {t('交付、流效率、Token 与花费')}
                </span>
              </span>
              <ChevronRight size={15} style={{ color: 'var(--m-text-muted)' }} />
            </button>
          </section>
        )}
        <section className="sectionwrap">
          <div className="heading">
            <h2>
              {t('需要我处理')}
              {ordered.length > limit ? (
                <button
                  type="button"
                  className="queue-count"
                  aria-label={expanded ? t('收起') : t('查看全部 {0} 条', ordered.length)}
                  aria-expanded={expanded}
                  onClick={() => setExpanded(!expanded)}
                >
                  <small>{queue.length}</small>
                  <ChevronDown size={14} />
                </button>
              ) : (
                <small>{queue.length}</small>
              )}
            </h2>
            <button type="button" className="more" onClick={() => setChoosing(true)}>
              {selected ? labels[selected] : t('全部类型')}
              <ChevronDown size={15} />
            </button>
          </div>
          <MobileBottomSheet isOpen={choosing} title={t('需要我处理')} onClose={() => setChoosing(false)}>
            {([null, ...groups] as const).map((group) => (
              <button
                key={group ?? 'all'}
                className="pick"
                aria-pressed={group === selected}
                disabled={group !== null && !counts[group]}
                onClick={() => {
                  setFilter(group)
                  setOpenId(undefined)
                  setExpanded(false)
                  setChoosing(false)
                }}
              >
                {group ? labels[group] : t('全部类型')}
                <small>{group ? counts[group] : attentionCount}</small>
              </button>
            ))}
          </MobileBottomSheet>
          <div className="decision-list">
            {(expanded ? ordered : ordered.slice(0, limit)).map((card) => (
              <Decision
                key={card.id}
                card={card}
                open={current === card.id}
                onToggle={() =>
                  setOpenId((prev) => {
                    const active = prev === undefined ? ordered[0]?.id : prev
                    return active === card.id ? null : card.id
                  })
                }
                onFinish={() => setOpenId((prev) => (prev === undefined || prev === card.id ? null : prev))}
                label={labels[card.bucket]}
                actions={props}
                draft={drafts[card.id]}
                setDraft={(text) => setDrafts((prev) => ({ ...prev, [card.id]: text }))}
              />
            ))}
          </div>
          {!attentionCount && <p className="empty">{t('当前没有待处理的阻塞任务')}</p>}
          {expanded && ordered.length > limit && (
            <button type="button" className="link w-full" onClick={() => setExpanded(false)}>
              {t('收起')}
            </button>
          )}
        </section>
        <div className="divider" />
      </MobileToday>
    </div>
  )
}
