import { type ReactNode, type TouchEvent, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Bell,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  CornerDownLeft,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  HelpCircle,
  Loader2,
  MessageSquare,
  Pencil,
  ShieldAlert,
  X
} from 'lucide-react'
import { canLaunchTask, clock, dayLabel, localDay } from './mobile-tasks'
import { t } from '../../../../shared/i18n'
import { formatCliToolLabel } from '../../../../shared/agents'
import { estimateHumanReviewRange } from '../../../../shared/workbench'
import {
  buildTriageHandoffOptions,
  resolveTriageDecisionQuestion,
  shouldAutoAnalyzeTriageItem,
  type HandoffOptionCardItem
} from '../../../../shared/triage-handoff-options'
import { STATUS_META, TOOL_META } from '../../utils/ui-tokens'
import { formatTriageWaitShort } from '../TriageDockHeader'
import { mobilePreviewText } from './MobileTaskSummary'
import {
  openAndroidNotificationSettings,
  setAndroidNotificationsEnabled,
  type AndroidNotificationSettings
} from '../../platform/decision-notifications'
import type { MobileDashboardSection } from './MobileDashboardView'
import { MobileQuotaButton } from './MobileQuotaSection'
import { MobileToday, type ProgressFilter } from './MobileToday'
import type {
  CalendarEventAutomation,
  DeterministicBriefing,
  GanttRow,
  QuotaSnapshot,
  TriageQueueItem,
  TriageRiskLevel,
  TriageStateTool
} from '../../../../shared/types'

export interface MobileHomeViewProps {
  hostId?: string
  onOpenDashboard?: (section: MobileDashboardSection) => void
  toolbar?: ReactNode
  rows: GanttRow[]
  progressFilter: ProgressFilter | null
  setProgressFilter: (filter: ProgressFilter | null) => void
  onRangeChange: (start: number, end: number) => void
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
  onToggleCompletion?: (row: GanttRow) => Promise<boolean> | void
  pendingCompletionId?: string | null
  onRefreshWorkspace?: () => void
  briefing?: DeterministicBriefing | null
  quotaSnapshot?: QuotaSnapshot | null
  quotaBusy?: boolean
  onRefreshQuota?: () => void
  focusTriageTarget?: { cardId: string; itemId?: string; nonce: number } | null
  onConsumeTriageFocus?: () => void
  notificationSettings?: AndroidNotificationSettings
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

const RISK_META: Record<TriageRiskLevel, { label: () => string; tone: 'teal' | 'coral' }> = {
  low: { label: () => t('低风险 · 常规确认'), tone: 'teal' },
  medium: { label: () => t('中等风险 · 建议核对'), tone: 'coral' },
  high: { label: () => t('高风险 · 需人工拍板'), tone: 'coral' }
}

function getToolShortLabel(tool: TriageStateTool | null | undefined, fallback: string): string {
  if (!tool) return fallback
  if (tool === 'event') return t('日程')
  return TOOL_META[tool]?.shortLabel ?? fallback
}

function sourceLabel(sourceKind?: TriageQueueItem['sourceKind']): string {
  switch (sourceKind) {
    case 'github':
      return 'GitHub'
    case 'gitlab':
      return 'GitLab'
    default:
      return t('手动')
  }
}

function getCardStatusLabel(card: DecisionCard): string {
  const item = card.triage
  if (!item) {
    return card.bucket === 'questioning' ? t('待回复') : card.bucket === 'error' ? t('待修复') : t('待验收')
  }
  const wait = item.waitingSinceAt ? formatTriageWaitShort(item.waitingSinceAt) : ''
  switch (item.category) {
    case 'waiting_human':
      return wait ? `${t('待人工介入')} ${wait}` : t('待人工介入')
    case 'interrupted':
      return wait ? `${t('启动中断')} ${wait}` : t('启动中断')
    case 'missed':
      return wait ? `${t('错过排期')} ${wait}` : t('错过排期')
    case 'error':
      return wait ? `${t('报错')} ${wait}` : t('报错')
    case 'questioning':
      return wait ? t('反问 {0}', wait) : t('待回复')
    case 'ready_review':
    case 'answered':
      return wait
        ? item.category === 'answered'
          ? `${STATUS_META.answered.label} ${wait}`
          : t('待验收 {0}', wait)
        : t('待验收')
  }
}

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

type Group = 'questioning' | 'error' | 'review'
type FilterMode = 'all' | 'blocker' | 'review'
type DecisionCard = HomeActionCard & { bucket: Group }

const TONE_BY_BUCKET: Record<Group, 'violet' | 'coral' | 'teal'> = {
  questioning: 'violet',
  error: 'coral',
  review: 'teal'
}

// Build option cards reusing desktop TriageInboxPanel logic, plus retry fallback when applicable.
function buildMobileOptions(card: DecisionCard): HandoffOptionCardItem[] {
  const triage = card.triage
  if (!triage) return []
  const base = buildTriageHandoffOptions(triage)
  if (
    card.bucket === 'error' &&
    card.canRetry &&
    card.eventId &&
    !base.some((opt) => opt.action === 'trigger_start' || opt.action === 'send_error')
  ) {
    const merged: Array<Omit<HandoffOptionCardItem, 'key'>> = [
      {
        label: t('重试执行'),
        description: t('按当前配置重新尝试启动子智能体'),
        action: 'trigger_start',
        recommended: true
      },
      ...base.map(({ key: _key, ...rest }) => ({ ...rest, recommended: false }))
    ]
    const keys = ['A', 'B', 'C', 'D', 'E']
    return merged.slice(0, keys.length).map((item, idx) => ({ ...item, key: keys[idx] }))
  }
  return base
}

// Only show the toggle if the preview actually runs past the visible lines.
function DecisionPreview({ text }: { text: string }) {
  const line = useRef<HTMLSpanElement>(null)
  const [full, setFull] = useState(false)
  const [clipped, setClipped] = useState(false)
  useLayoutEffect(() => {
    const el = line.current
    if (!el || full) return
    const measure = () => setClipped(el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [text, full])
  return (
    <p className="decision-preview">
      <span className={full ? undefined : 'line-clamp-3'} ref={line}>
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

function FocusedTriageCard({
  card,
  actions,
  selectedKey,
  onSelectKey,
  customText,
  onCustomTextChange,
  onClearCardState,
  dragOffsetX,
  onTouchStart,
  onTouchMove,
  onTouchEnd,
  onTouchCancel
}: {
  card: DecisionCard
  actions: MobileHomeViewProps
  selectedKey: string
  onSelectKey: (key: string) => void
  customText: string
  onCustomTextChange: (text: string) => void
  onClearCardState: () => void
  dragOffsetX: number
  onTouchStart: (e: TouchEvent<HTMLElement>) => void
  onTouchMove: (e: TouchEvent<HTMLElement>) => void
  onTouchEnd: (e: TouchEvent<HTMLElement>) => void
  onTouchCancel: () => void
}) {
  const {
    isReadOnly,
    onOpenSession,
    onQuickReplyTriage,
    onSendSessionReply,
    onRetryTask,
    onStopTask,
    onAcceptTask,
    onRefreshWorkspace,
    onToast
  } = actions
  const { bucket: group, row, eventId, triage } = card
  const tone = TONE_BY_BUCKET[group]
  const auto = triage?.automation ?? null
  const [busy, setBusy] = useState(false)
  const [sideOpen, setSideOpen] = useState(false)
  const [sideInput, setSideInput] = useState('')
  const [sideBusy, setSideBusy] = useState(false)
  const [sideReply, setSideReply] = useState<string | null>(null)
  const customInputRef = useRef<HTMLTextAreaElement>(null)
  const autoAnalyzedRef = useRef<Set<string>>(new Set())

  // Reset inline side chat when switching focused card
  useEffect(() => {
    setSideOpen(false)
    setSideInput('')
    setSideReply(null)
  }, [card.id])

  // Trigger on-demand AI pre-analysis for open blockers (mirrors TriageInboxPanel)
  useEffect(() => {
    if (isReadOnly || !triage) return
    if (!shouldAutoAnalyzeTriageItem(triage)) return
    if (triage.analysis || triage.analyzing) return
    const key = `${triage.itemId}:${triage.lastMessageTs}`
    if (autoAnalyzedRef.current.has(key)) return
    autoAnalyzedRef.current.add(key)
    void window.api?.analyzeTriageItem?.({
      tool: triage.tool as Exclude<TriageStateTool, 'event'>,
      sessionId: triage.sessionId
    })
  }, [
    isReadOnly,
    triage?.itemId,
    triage?.hasSession,
    triage?.tool,
    triage?.category,
    triage?.lastMessageTs,
    triage?.analysis,
    triage?.analyzing
  ])

  const options = useMemo(() => buildMobileOptions(card), [card])
  const recommendedKey = useMemo(
    () => options.find((opt) => opt.recommended)?.key ?? options[0]?.key ?? 'CUSTOM',
    [options]
  )

  const session = row?.sessionId ? row : null
  const isSessionItem = Boolean(
    (triage && triage.hasSession && triage.tool !== 'event') || (session && triage?.tool !== 'event')
  )
  const direct = Boolean(triage && triage.canDirectReply && triage.tool !== 'event')
  const canCustomReply = !isReadOnly && isSessionItem && (direct || Boolean(onSendSessionReply && session))

  const effectiveSelectedKey =
    selectedKey === 'CUSTOM'
      ? canCustomReply
        ? 'CUSTOM'
        : recommendedKey
      : options.some((opt) => opt.key === selectedKey)
        ? selectedKey
        : recommendedKey

  const isCustomSelected = effectiveSelectedKey === 'CUSTOM'
  const chosenOption = isCustomSelected
    ? null
    : (options.find((opt) => opt.key === effectiveSelectedKey) ?? options[0] ?? null)

  const blocked = busy || actions.pendingAction
  const canSubmit =
    !isReadOnly &&
    !blocked &&
    (isCustomSelected ? customText.trim().length > 0 : Boolean(chosenOption))

  const toolShort = getToolShortLabel(triage?.tool, card.toolLabel)
  const rangeEstimate = estimateHumanReviewRange({
    kind: group === 'questioning' ? 'question' : group === 'review' ? 'code_review' : 'permit'
  })

  const rawQuestion = triage
    ? resolveTriageDecisionQuestion({
        ...triage,
        latestPromptSnippet: triage.latestPromptSnippet || card.snippet
      })
    : card.snippet
  const questionText = mobilePreviewText(rawQuestion) || mobilePreviewText(card.snippet)
  const riskMeta = triage?.analysis?.riskLevel ? RISK_META[triage.analysis.riskLevel] : null
  const when = triage?.lastMessageTs ?? row?.lastMessageTs ?? card.startedAt
  const stamp = when ? (localDay(when) === localDay(actions.nowMs) ? clock(when) : dayLabel(when)) : ''
  const scopeMeta = [
    triage?.priority,
    triage?.sourceKind ? sourceLabel(triage.sourceKind) : '',
    card.projectName,
    card.toolLabel,
    !triage?.waitingSinceAt ? stamp : ''
  ]
    .filter(Boolean)
    .join(' · ')

  const primaryCta = (() => {
    if (isCustomSelected) {
      return {
        label: t('发送自定义指令回 {0} 执行', toolShort),
        tone: 'brand' as const
      }
    }
    if (!chosenOption) return { label: t('确认执行'), tone: 'brand' as const }
    if (chosenOption.action === 'complete' || chosenOption.action === 'complete_keep_worktree') {
      return {
        label: t('确认 {0}（验收收口）', chosenOption.key),
        tone: 'green' as const
      }
    }
    if (
      chosenOption.action === 'reply' ||
      chosenOption.action === 'send_error' ||
      chosenOption.action === 'replay_comments'
    ) {
      return {
        label: t('确认 {0} 并带回 {1} 执行', chosenOption.key, toolShort),
        tone: 'brand' as const
      }
    }
    return {
      label: t('确认执行 {0}', chosenOption.key),
      tone: 'brand' as const
    }
  })()

  const act = async (message: string, run: () => Promise<boolean>) => {
    if (blocked) return
    setBusy(true)
    try {
      if (await actions.deferAction(card, message, run)) {
        onClearCardState()
      }
    } finally {
      setBusy(false)
    }
  }

  const recordReceipt = async (
    item: TriageQueueItem,
    meta: {
      optionKey: string | null
      optionLabel: string
      action: HandoffOptionCardItem['action']
      dispatchedReply?: string | null
      resumed?: boolean
    }
  ) => {
    try {
      await window.api?.recordHandoffReceipt?.({
        itemId: item.itemId,
        rowId: item.hasSession ? item.rowId : null,
        tool: item.tool,
        sessionId: item.sessionId,
        taskTitle: item.taskTitle,
        projectName: item.projectName || null,
        optionKey: meta.optionKey,
        optionLabel: meta.optionLabel,
        action: meta.action,
        dispatchedReply: meta.dispatchedReply ?? null,
        resumed: meta.resumed ?? false,
        decidedBy: 'human',
        status: 'ok'
      })
    } catch {
      // Never block user action if receipt recording fails
    }
  }

  const sendReplyText = async (text: string, optionLabel?: string): Promise<boolean> => {
    const clean = text.trim()
    if (!clean) return false
    if (direct && triage) {
      return onQuickReplyTriage(triage, clean, optionLabel)
    }
    if (row && onSendSessionReply) {
      return onSendSessionReply(row, clean)
    }
    return false
  }

  const dismissCurrent = async (optionMeta?: { optionKey: string; optionLabel: string }): Promise<boolean> => {
    if (!triage || !window.api?.dismissTriageItem) return false
    try {
      await window.api.dismissTriageItem({
        tool: triage.tool,
        sessionId: triage.sessionId,
        lastMessageTs: triage.lastMessageTs,
        eventId: triage.eventId ?? undefined,
        rowId: triage.hasSession ? triage.rowId : undefined,
        projectName: triage.projectName,
        taskKey: triage.taskKey,
        taskTitle: triage.taskTitle,
        priority: triage.priority,
        markCompleted: false,
        optionKey: optionMeta?.optionKey,
        optionLabel: optionMeta?.optionLabel,
        action: 'dismiss',
        decidedBy: 'human'
      })
      onToast?.(t('已忽略本轮：{0}', triage.taskTitle), 'info')
      onRefreshWorkspace?.()
      return true
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : t('操作失败'), 'error')
      return false
    }
  }

  const handleSubmitSelection = () => {
    if (!canSubmit) return
    if (isCustomSelected) {
      const clean = customText.trim()
      if (!clean) {
        customInputRef.current?.focus()
        onToast?.(t('请先输入自定义指令'), 'info')
        return
      }
      void act(t('即将发送回复'), () => sendReplyText(clean, t('自定义指令')))
      return
    }
    if (!chosenOption) return
    const meta = { optionKey: chosenOption.key, optionLabel: chosenOption.label }

    switch (chosenOption.action) {
      case 'reply': {
        const replyText =
          chosenOption.replyText || triage?.analysis?.recommendedReply || t('请继续按方案推进并完成验证。')
        void act(t('即将发送回复'), () => sendReplyText(replyText, chosenOption.label))
        return
      }
      case 'complete':
      case 'complete_keep_worktree': {
        const keepWorktree = chosenOption.action === 'complete_keep_worktree'
        void act(t('即将确认验收'), async () => {
          const targetEventId = auto?.eventId ?? eventId
          if (keepWorktree && targetEventId && window.api?.completeSubtask) {
            const res = await window.api.completeSubtask({
              eventId: targetEventId,
              closedReason: 'manual_accept',
              autoCleanIfClean: false
            })
            if (!res.ok) {
              onToast?.(res.error || t('验收失败'), 'error')
              onRefreshWorkspace?.()
              return false
            }
            if (triage) {
              await recordReceipt(triage, {
                optionKey: meta.optionKey,
                optionLabel: meta.optionLabel,
                action: 'complete_keep_worktree',
                resumed: false
              })
            }
            onToast?.(t('已人工验收完成'), 'success')
            onRefreshWorkspace?.()
            return true
          }
          if (row) return onAcceptTask(row, eventId)
          if (targetEventId && window.api?.completeSubtask) {
            const res = await window.api.completeSubtask({
              eventId: targetEventId,
              closedReason: 'manual_accept',
              autoCleanIfClean: !keepWorktree
            })
            if (!res.ok) {
              onToast?.(res.error || t('验收失败'), 'error')
              onRefreshWorkspace?.()
              return false
            }
            onToast?.(t('已人工验收完成'), 'success')
            onRefreshWorkspace?.()
            return true
          }
          return false
        })
        return
      }
      case 'send_error': {
        void act(t('即将发送报错修复'), async () => {
          if (auto?.eventId && auto.lastError && window.api?.attachSubtaskFollowup) {
            const prompt = t(
              '上一轮检查/交付失败，请排查并修复以下报错后重新验证：\n\n{0}',
              auto.lastError
            )
            const res = await window.api.attachSubtaskFollowup({
              eventId: auto.eventId,
              prompt,
              expectedTool: triage && triage.tool !== 'event' ? triage.tool : undefined,
              expectedSessionId: triage?.hasSession ? triage.sessionId : undefined
            })
            if (!res.ok) {
              onToast?.(res.error || t('回复发送失败'), 'error')
              onRefreshWorkspace?.()
              return false
            }
            if (triage) {
              await recordReceipt(triage, {
                optionKey: meta.optionKey,
                optionLabel: meta.optionLabel,
                action: 'send_error',
                dispatchedReply: prompt,
                resumed: true
              })
            }
            onToast?.(t('已将报错发送给子智能体继续修复'), 'success')
            onRefreshWorkspace?.()
            return true
          }
          if (eventId && card.canRetry) return onRetryTask(eventId)
          return false
        })
        return
      }
      case 'replay_comments': {
        const ids = auto?.pendingCommentEventIds ?? []
        if (!ids.length) return
        void act(t('即将补发评论'), async () => {
          if (!window.api?.dispatchGithubEventToChat) return false
          let dispatched = 0
          const handled = new Set<string>()
          for (const triggerEventId of ids) {
            if (handled.has(triggerEventId)) continue
            const res = await window.api.dispatchGithubEventToChat(triggerEventId)
            if (!res.ok) {
              onToast?.(res.error || t('补发评论失败'), 'error')
              onRefreshWorkspace?.()
              return false
            }
            const batch = res.dispatchedEventIds?.length ? res.dispatchedEventIds : [triggerEventId]
            for (const id of batch) handled.add(id)
            dispatched += batch.length
          }
          if (triage) {
            await recordReceipt(triage, {
              optionKey: meta.optionKey,
              optionLabel: meta.optionLabel,
              action: 'replay_comments',
              resumed: true
            })
          }
          onToast?.(t('已补发 {0} 条新评论继续执行', dispatched), 'success')
          onRefreshWorkspace?.()
          return true
        })
        return
      }
      case 'create_pr': {
        const targetEventId = auto?.eventId ?? eventId
        if (!targetEventId) return
        void act(t('即将创建 PR'), async () => {
          if (!window.api?.publishSubtaskAction) return false
          const res = await window.api.publishSubtaskAction({
            eventId: targetEventId,
            action: 'create_pr'
          })
          if (!res.ok) {
            onToast?.(res.error || t('创建 PR 失败'), 'error')
            onRefreshWorkspace?.()
            return false
          }
          if (triage) {
            await recordReceipt(triage, {
              optionKey: meta.optionKey,
              optionLabel: meta.optionLabel,
              action: 'create_pr',
              resumed: false
            })
          }
          onToast?.(res.prNumber ? t('已创建 PR：{0}', `#${res.prNumber}`) : t('已创建 PR'), 'success')
          onRefreshWorkspace?.()
          return true
        })
        return
      }
      case 'trigger_start': {
        const targetEventId = auto?.eventId ?? eventId
        if (!targetEventId) return
        void act(t('即将重试'), () => onRetryTask(targetEventId))
        return
      }
      case 'stop_subtask': {
        const targetEventId = auto?.eventId ?? eventId
        if (!targetEventId) return
        void act(t('即将取消任务'), async () => {
          await onStopTask(targetEventId)
          return true
        })
        return
      }
      case 'snooze': {
        if (!triage) return
        void act(t('即将延后'), async () => {
          if (!window.api?.snoozeTriageItem) return false
          await window.api.snoozeTriageItem({
            tool: triage.tool,
            sessionId: triage.sessionId,
            minutes: 30
          })
          onToast?.(t('已延后 {0} 分钟：{1}', 30, triage.taskTitle), 'info')
          onRefreshWorkspace?.()
          return true
        })
        return
      }
      case 'dismiss': {
        void act(t('即将忽略'), () => dismissCurrent(meta))
        return
      }
    }
  }

  const submitSideChat = async () => {
    const clean = sideInput.trim()
    if (!clean || sideBusy || isReadOnly) return
    setSideBusy(true)
    try {
      const res = await window.api?.sendSideChatMessage?.({
        parentThreadId: 'main',
        reviewKey: card.id,
        reviewVersion: triage?.automation?.updatedAt ?? triage?.lastMessageTs ?? actions.nowMs,
        text: clean,
        selectedContext: [card.title, card.snippet].filter(Boolean).join('\n')
      })
      if (res?.ok && res.content) {
        setSideReply(res.content)
        setSideInput('')
      } else {
        onToast?.(res?.error || t('尚未配置大模型 API Key，无法发起只读侧聊'), 'error')
      }
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setSideBusy(false)
    }
  }

  const showContextStrip = Boolean(
    auto && (auto.worktreeBranch || auto.prNumber || auto.prCiStatus)
  )

  return (
    <article
      className="mobile-decision mobile-triage-card"
      data-tone={tone}
      data-mobile-triage-card={card.id}
      style={
        dragOffsetX !== 0
          ? { transform: `translateX(${dragOffsetX}px)`, transition: 'none' }
          : undefined
      }
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchCancel}
    >
      {/* Card Header */}
      <div className="triage-card-head">
        <button
          type="button"
          className="triage-card-title-btn"
          aria-label={t('任务详情') + ' · ' + card.title}
          onClick={() => {
            if (row || eventId) actions.onOpenTaskDetail({ row, eventId })
          }}
        >
          <span className="triage-dot" aria-hidden="true" />
          <span className="lines">
            <b>{card.title}</b>
            <small className="triage-card-meta">
              <span className="triage-status">{getCardStatusLabel(card)}</span>
              {scopeMeta && (
                <>
                  <span> · </span>
                  <span>{scopeMeta}</span>
                </>
              )}
            </small>
          </span>
        </button>
      </div>

      {/* Bounce-back Error Alert */}
      {triage?.lastReplyError && (
        <div className="triage-alert" role="alert">
          <AlertCircle size={15} className="shrink-0 mt-0.5" />
          <div className="min-w-0 break-words">
            <strong>{t('上次回复发送失败，已自动回弹')}：</strong>
            <span>{triage.lastReplyError}</span>
          </div>
        </div>
      )}

      {/* Compact Delivery Strip: Branch / PR / CI */}
      {showContextStrip && auto && (
        <div className="triage-context-strip">
          {auto.worktreeBranch && (
            <span className="triage-branch">
              <GitBranch size={13} className="shrink-0" />
              <span className="truncate">{auto.worktreeBranch}</span>
            </span>
          )}
          {auto.prNumber &&
            (auto.prUrl ? (
              <a
                href={auto.prUrl}
                target="_blank"
                rel="noreferrer"
                className="triage-pr"
              >
                <GitPullRequest size={13} className="shrink-0" />
                <span>
                  #{auto.prNumber} {auto.prState || 'open'}
                </span>
                <ExternalLink size={11} className="shrink-0" />
              </a>
            ) : (
              <span className="triage-pr">
                <GitPullRequest size={13} className="shrink-0" />
                <span>
                  #{auto.prNumber} {auto.prState || 'open'}
                </span>
              </span>
            ))}
          {auto.prCiStatus && (
            <span
              className={`triage-ci ${
                auto.prCiStatus === 'passing'
                  ? 'is-pass'
                  : auto.prCiStatus === 'failing'
                    ? 'is-fail'
                    : 'is-pending'
              }`}
            >
              CI: {auto.prCiStatus}
            </span>
          )}
        </div>
      )}

      {/* Decision Question / Summary + Estimate + Risk */}
      <div className="triage-question-block">
        {questionText && (
          <div className="triage-question-row">
            {group === 'review' && !(auto && auto.pendingCommentCount > 0) ? (
              <CheckCircle2 size={15} className="shrink-0 mt-[3px] text-[var(--teal)]" />
            ) : (
              <HelpCircle size={15} className="shrink-0 mt-[3px] text-[var(--brand)]" />
            )}
            <div className="min-w-0 flex-1">
              <DecisionPreview key={questionText} text={questionText} />
            </div>
          </div>
        )}

        <div className="triage-submeta">
          <span className="inline-flex items-center gap-1 tabular-nums" title={rangeEstimate.basis}>
            <Clock3 size={12} />
            {rangeEstimate.minMinutes}–{rangeEstimate.maxMinutes}m · {rangeEstimate.basis}
          </span>
          {riskMeta && (
            <span className="triage-risk" data-tone={riskMeta.tone}>
              <ShieldAlert size={12} className="shrink-0" />
              <span>{riskMeta.label()}</span>
            </span>
          )}
        </div>

        {isSessionItem && triage?.analyzing && !triage.analysis && (
          <div className="triage-analyzing" role="status">
            <Loader2 size={13} className="animate-spin shrink-0" />
            <span>{t('主 Agent 正在分析卡点并生成 A/B/C 选项…')}</span>
          </div>
        )}
      </div>

      {/* Error Detail Pre Block */}
      {group === 'error' && auto?.lastError && (
        <div className="triage-error-box">
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <pre>{auto.lastError}</pre>
        </div>
      )}

      {/* A / B / C Decision Option Radio Group + Inline Custom Input */}
      {!isReadOnly && (options.length > 0 || canCustomReply) && (
        <div className="triage-options" role="radiogroup" aria-label={t('决策选项')}>
          {options.map((opt) => {
            const selected = !isCustomSelected && chosenOption?.key === opt.key
            return (
              <button
                key={opt.key}
                type="button"
                role="radio"
                aria-checked={selected}
                data-triage-option={opt.key}
                disabled={blocked}
                onClick={() => onSelectKey(opt.key)}
                className={`triage-option ${selected ? 'is-selected' : ''}`}
              >
                <span className={`triage-opt-key ${selected ? 'is-selected' : ''}`}>{opt.key}</span>
                <span className="triage-opt-body">
                  <span className="triage-opt-title">
                    <span>{opt.label}</span>
                    {opt.recommended && <span className="triage-rec">{t('推荐')}</span>}
                  </span>
                  {opt.description && <span className="triage-opt-desc">{opt.description}</span>}
                </span>
              </button>
            )
          })}

          {canCustomReply && (
            <div
              className={`triage-custom-row ${isCustomSelected ? 'is-selected' : ''}`}
              onClick={() => {
                onSelectKey('CUSTOM')
                customInputRef.current?.focus()
              }}
            >
              <span className={`triage-opt-key ${isCustomSelected ? 'is-selected' : ''}`}>
                <Pencil size={12} />
              </span>
              <textarea
                ref={customInputRef}
                rows={1}
                data-triage-custom-input=""
                value={customText}
                disabled={blocked}
                aria-label={t('输入快捷回复给智能体...')}
                placeholder={t('其他方案：输入指令带回 {0} 执行…', toolShort)}
                onFocus={() => onSelectKey('CUSTOM')}
                onChange={(e) => {
                  onSelectKey('CUSTOM')
                  onCustomTextChange(e.target.value)
                }}
              />
            </div>
          )}
        </div>
      )}

      {/* Inline Read-Only Side Chat */}
      {!isReadOnly && sideOpen && (
        <div className="triage-sidechat">
          <div className="triage-sidechat-head">{t('只读侧聊（仅追问上下文，不会自动提交审批）')}</div>
          {sideReply && <p className="triage-sidechat-reply">{sideReply}</p>}
          <div className="flex gap-1.5">
            <input
              type="text"
              value={sideInput}
              disabled={sideBusy}
              onChange={(e) => setSideInput(e.target.value)}
              placeholder={t('输入追问内容（只读讨论，不触发审批）')}
              className="flex-1 min-w-0 min-h-10 px-2.5 py-1.5 rounded-lg text-sm"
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
              className="px-3 py-1.5 rounded-lg text-mobile-meta font-medium text-white cursor-pointer disabled:opacity-50"
              style={{ backgroundColor: 'var(--m-solid)' }}
            >
              {sideBusy ? t('思考中…') : t('追问')}
            </button>
          </div>
        </div>
      )}

      {/* Unified Card Footer */}
      <div className="triage-footer">
        <div className="triage-footer-left">
          {!isReadOnly && triage && (
            <button
              type="button"
              disabled={blocked}
              className="triage-sec-btn"
              onClick={() => void act(t('即将忽略'), () => dismissCurrent())}
            >
              {t('忽略')}
            </button>
          )}
          {!isReadOnly && (
            <button
              type="button"
              aria-expanded={sideOpen}
              className="triage-sec-btn is-brand"
              onClick={() => setSideOpen((prev) => !prev)}
            >
              {t('侧聊')}
            </button>
          )}
          {session && (
            <button
              type="button"
              aria-label={t('查看会话') + ' · ' + card.title}
              className="triage-sec-btn"
              onClick={() => onOpenSession(session.rowId)}
            >
              <MessageSquare size={15} />
              {t('会话')}
            </button>
          )}
        </div>

        {!isReadOnly && (options.length > 0 || canCustomReply) && (
          <button
            type="button"
            disabled={!canSubmit}
            data-mobile-triage-submit=""
            onClick={handleSubmitSelection}
            className={`triage-submit ${primaryCta.tone === 'green' ? 'is-accept' : 'is-primary'}`}
          >
            {primaryCta.tone === 'green' ? <Check size={15} /> : <CornerDownLeft size={15} />}
            <span>{primaryCta.label}</span>
          </button>
        )}
      </div>
    </article>
  )
}

function HomeStatusStrip({
  hostId,
  briefing,
  onOpenDashboard,
  quotaSnapshot,
  quotaBusy,
  nowMs,
  onRefreshQuota
}: {
  hostId?: string
  briefing?: DeterministicBriefing | null
  onOpenDashboard?: (section: MobileDashboardSection) => void
  quotaSnapshot?: QuotaSnapshot | null
  quotaBusy?: boolean
  nowMs: number
  onRefreshQuota?: () => void
}) {
  // A refresh or switching the report period must not bring back today's notice.
  const storageKey = hostId && `calcode:mobile:briefing:dismissed:${hostId}`
  const [dismissed, setDismissed] = useState(() => {
    try {
      return !!storageKey && !!briefing && localStorage.getItem(storageKey) === briefing.dayBucket
    } catch {
      return false
    }
  })

  const showBriefing = Boolean(briefing && onOpenDashboard && !dismissed)
  const showQuota = Boolean(quotaSnapshot && onRefreshQuota)
  const showDashboardFallback = Boolean(onOpenDashboard && !showBriefing)

  if (!showQuota && !showBriefing && !showDashboardFallback) return null

  const dismiss = () => {
    setDismissed(true)
    try {
      if (storageKey && briefing) localStorage.setItem(storageKey, briefing.dayBucket)
    } catch {
      // Still allow dismissal in WebViews with storage disabled.
    }
  }

  return (
    <div className="sectionwrap home-status-strip">
      {showQuota && quotaSnapshot && onRefreshQuota && (
        <MobileQuotaButton
          location="home"
          snapshot={quotaSnapshot}
          nowMs={nowMs}
          busy={Boolean(quotaBusy)}
          onRefresh={onRefreshQuota}
        />
      )}

      {showBriefing && briefing && onOpenDashboard ? (
        <aside className="briefing-inline" data-mobile-briefing-notice="">
          <button
            type="button"
            className="briefing-link"
            data-mobile-open-briefing=""
            onClick={() => onOpenDashboard('briefing')}
          >
            <span>{briefing.kind === 'weekly' ? t('幕僚长周报') : t('幕僚长今日简报')}</span>
            <ChevronRight size={14} />
          </button>
          <button
            type="button"
            className="briefing-dismiss"
            data-mobile-briefing-dismiss=""
            aria-label={t('关闭今日简报提醒')}
            onClick={dismiss}
          >
            <X size={14} />
          </button>
        </aside>
      ) : (
        showDashboardFallback &&
        onOpenDashboard && (
          <button
            type="button"
            className="more"
            data-mobile-open-dashboard=""
            onClick={() => onOpenDashboard('overview')}
          >
            {t('效能看板')}
            <ChevronRight size={14} />
          </button>
        )
      )}
    </div>
  )
}

export function MobileHomeView(props: MobileHomeViewProps) {
  const { cards, counts, attentionCount } = props.overview
  const [filter, setFilter] = useState<FilterMode>('all')
  const [activeId, setActiveId] = useState<string | null>(null)
  const [selectedOptionByCard, setSelectedOptionByCard] = useState<Record<string, string>>({})
  const [customTextByCard, setCustomTextByCard] = useState<Record<string, string>>({})
  const [dragOffsetX, setDragOffsetX] = useState(0)
  const [notifBannerDismissed, setNotifBannerDismissed] = useState(() => {
    try {
      return localStorage.getItem('calcode.mobile.notif-banner-dismissed.v1') === '1'
    } catch {
      return false
    }
  })
  const triageSectionRef = useRef<HTMLElement>(null)
  const touchStartRef = useRef<{ x: number; y: number; ignored: boolean } | null>(null)

  useEffect(() => {
    const target = props.focusTriageTarget
    if (!target) return
    const decisionCards = cards.filter((card): card is DecisionCard => card.bucket !== 'running')
    const matched = decisionCards.find(
      (card) => card.id === target.cardId || (target.itemId && card.triage?.itemId === target.itemId)
    )
    if (matched) {
      setFilter('all')
      setActiveId(matched.id)
      triageSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
      props.onConsumeTriageFocus?.()
      return
    }
    if (!props.isLoading) {
      setFilter('all')
      triageSectionRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
      props.onToast?.(t('该待决策项已处理或已关闭'), 'info')
      props.onConsumeTriageFocus?.()
    }
  }, [props.focusTriageTarget, cards, props.isLoading, props.onConsumeTriageFocus, props.onToast])

  const blockerCount = counts.questioning + counts.error
  const effectiveFilter: FilterMode =
    filter === 'blocker' && !blockerCount
      ? 'all'
      : filter === 'review' && !counts.review
        ? 'all'
        : filter

  const ordered = useMemo(() => {
    const queue = cards.filter(
      (card): card is DecisionCard =>
        card.bucket !== 'running' &&
        (effectiveFilter === 'all' ||
          (effectiveFilter === 'blocker' ? card.bucket !== 'review' : card.bucket === 'review'))
    )
    return queue
  }, [cards, effectiveFilter])

  const activeIndex = useMemo(() => {
    if (ordered.length === 0) return -1
    if (activeId) {
      const idx = ordered.findIndex((card) => card.id === activeId)
      if (idx >= 0) return idx
    }
    return 0
  }, [ordered, activeId])

  const activeCard = activeIndex >= 0 ? ordered[activeIndex] : null

  const stepSelection = (delta: -1 | 1) => {
    if (ordered.length <= 1) return
    const nextIdx = (activeIndex + delta + ordered.length) % ordered.length
    setActiveId(ordered[nextIdx].id)
  }

  const handleTouchStart = (e: TouchEvent<HTMLElement>) => {
    if (ordered.length <= 1) return
    const target = e.target as HTMLElement | null
    const ignored = Boolean(target?.closest('input, textarea, select, pre'))
    const touch = e.touches[0]
    if (!touch) return
    touchStartRef.current = { x: touch.clientX, y: touch.clientY, ignored }
  }

  const handleTouchMove = (e: TouchEvent<HTMLElement>) => {
    const start = touchStartRef.current
    if (!start || start.ignored) return
    const touch = e.touches[0]
    if (!touch) return
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    if (Math.abs(dy) > 18 && Math.abs(dy) > Math.abs(dx)) {
      start.ignored = true
      setDragOffsetX(0)
      return
    }
    if (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.25) {
      setDragOffsetX(Math.max(-56, Math.min(56, dx * 0.45)))
    }
  }

  const handleTouchEnd = (e: TouchEvent<HTMLElement>) => {
    const start = touchStartRef.current
    touchStartRef.current = null
    setDragOffsetX(0)
    if (!start || start.ignored || ordered.length <= 1) return
    const touch = e.changedTouches[0]
    if (!touch) return
    const dx = touch.clientX - start.x
    const dy = touch.clientY - start.y
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(dy) * 1.25) {
      stepSelection(dx < 0 ? 1 : -1)
    }
  }

  const handleTouchCancel = () => {
    touchStartRef.current = null
    setDragOffsetX(0)
  }

  if (props.isLoading && !cards.length && !props.rows?.length) {
    return (
      <div className="mw mobile-home flex-1 min-h-0 overflow-hidden" role="status" aria-busy="true">
        {props.toolbar}
        <div className="p-3 space-y-3 animate-pulse">
          <div className="bg-[var(--m-soft)] rounded-[18px] h-28" />
          <div className="mobile-panel h-32" />
          <div className="mobile-panel h-60" />
          <p className="flex items-center justify-center gap-1.5 pt-1 text-xs text-[var(--sub)]">
            <Loader2 size={14} className="animate-spin" />
            <span>{t('加载中…')}</span>
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="mw mobile-home flex-1 min-h-0 mobile-scroll-y pb-5">
      {props.toolbar}
      <MobileToday {...props}>
        <HomeStatusStrip
          key={`${props.hostId}:${props.briefing?.dayBucket ?? 'none'}`}
          hostId={props.hostId}
          briefing={props.briefing}
          onOpenDashboard={props.onOpenDashboard}
          quotaSnapshot={props.quotaSnapshot}
          quotaBusy={props.quotaBusy}
          nowMs={props.nowMs}
          onRefreshQuota={props.onRefreshQuota}
        />

        <section ref={triageSectionRef} className="sectionwrap mobile-triage-section">
          {props.notificationSettings?.supported &&
            !props.notificationSettings.enabled &&
            !notifBannerDismissed && (
              <div
                role="region"
                aria-label={t('待决策系统通知')}
                className="mb-2 px-3 py-2 rounded-xl flex items-center justify-between gap-2 text-xs"
                style={{
                  backgroundColor: 'var(--m-primary-container)',
                  color: 'var(--m-on-primary-container)'
                }}
              >
                <span className="inline-flex items-center gap-1.5 min-w-0">
                  <Bell size={14} className="shrink-0" />
                  <span className="truncate">{t('开启系统通知，有新反问或待验收时及时提醒')}</span>
                </span>
                <div className="flex items-center gap-1 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      if (!props.notificationSettings?.permissionGranted && !props.notificationSettings?.canRequestPermission) {
                        openAndroidNotificationSettings()
                        return
                      }
                      setAndroidNotificationsEnabled(true)
                    }}
                    className="px-2.5 py-1 rounded-full font-semibold text-white cursor-pointer"
                    style={{ backgroundColor: 'var(--m-solid)' }}
                  >
                    {t('开启')}
                  </button>
                  <button
                    type="button"
                    aria-label={t('关闭提示')}
                    onClick={() => {
                      setNotifBannerDismissed(true)
                      try {
                        localStorage.setItem('calcode.mobile.notif-banner-dismissed.v1', '1')
                      } catch {
                        // Ignore
                      }
                    }}
                    className="p-1 rounded-full opacity-75 hover:opacity-100 cursor-pointer"
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>
            )}
          <div className="triage-head">
            <div className="triage-head-left">
              <h2>{t('待决策')}</h2>
              <span className="triage-counter" data-mobile-triage-count="">
                {activeCard ? `${activeIndex + 1}/${ordered.length}` : '0'}
              </span>
            </div>
            {ordered.length > 1 && (
              <div className="triage-stepper">
                <button
                  type="button"
                  className="triage-step"
                  data-mobile-triage-prev=""
                  aria-label={t('上一项')}
                  onClick={() => stepSelection(-1)}
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  type="button"
                  className="triage-step"
                  data-mobile-triage-next=""
                  aria-label={t('下一项')}
                  onClick={() => stepSelection(1)}
                >
                  <ChevronRight size={16} />
                </button>
              </div>
            )}
          </div>

          {attentionCount > 0 && (
            <div className="triage-pills" role="tablist" aria-label={t('待决策')}>
              {(
                [
                  ['all', `${t('全部')} ${attentionCount}`, attentionCount],
                  ['blocker', `${t('阻塞')} ${blockerCount}`, blockerCount],
                  ['review', `${t('待验收')} ${counts.review}`, counts.review]
                ] as const
              ).map(([id, label, count]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={effectiveFilter === id}
                  data-mobile-triage-filter={id}
                  disabled={id !== 'all' && count === 0}
                  onClick={() => {
                    setFilter(id)
                    setActiveId(null)
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          )}

          {activeCard ? (
            <>
              <FocusedTriageCard
                card={activeCard}
                actions={props}
                selectedKey={selectedOptionByCard[activeCard.id] ?? ''}
                onSelectKey={(key) =>
                  setSelectedOptionByCard((prev) => ({ ...prev, [activeCard.id]: key }))
                }
                customText={customTextByCard[activeCard.id] ?? ''}
                onCustomTextChange={(text) =>
                  setCustomTextByCard((prev) => ({ ...prev, [activeCard.id]: text }))
                }
                onClearCardState={() => {
                  setSelectedOptionByCard((prev) => {
                    const next = { ...prev }
                    delete next[activeCard.id]
                    return next
                  })
                  setCustomTextByCard((prev) => {
                    const next = { ...prev }
                    delete next[activeCard.id]
                    return next
                  })
                }}
                dragOffsetX={dragOffsetX}
                onTouchStart={handleTouchStart}
                onTouchMove={handleTouchMove}
                onTouchEnd={handleTouchEnd}
                onTouchCancel={handleTouchCancel}
              />

              {ordered.length > 1 && (
                <div className="triage-pager-hint">
                  <div className="triage-dots" aria-hidden="true">
                    {ordered.slice(0, 7).map((item, idx) => (
                      <button
                        key={item.id}
                        type="button"
                        tabIndex={-1}
                        className={idx === activeIndex ? 'is-active' : ''}
                        onClick={() => setActiveId(item.id)}
                      />
                    ))}
                    {ordered.length > 7 && <span className="triage-dots-more">+{ordered.length - 7}</span>}
                  </div>
                  <span className="triage-swipe-label">{t('左右滑动切换')}</span>
                </div>
              )}
            </>
          ) : (
            <div className="mobile-triage-empty">
              <CheckCircle2 size={22} className="text-[var(--teal)]" />
              <p>{t('当前没有待处理的阻塞任务')}</p>
            </div>
          )}
        </section>
      </MobileToday>
    </div>
  )
}
