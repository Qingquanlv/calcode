import { t } from '../../../shared/i18n'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  CornerDownLeft,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  HelpCircle,
  Loader2,
  MessageSquare,
  Pencil,
  ShieldAlert
} from 'lucide-react'
import type {
  TaskPriority,
  TriageItemCategory,
  TriageQueueItem,
  TriageRiskLevel,
  TriageStateTool
} from '../../../shared/types'
import {
  buildReadyReviewCloseOptions,
  buildTriageHandoffOptions,
  resolveTriageDecisionQuestion,
  shouldAutoAnalyzeTriageItem,
  type HandoffOptionCardItem
} from '../../../shared/triage-handoff-options'
import { STATUS_META, TOOL_META } from '../utils/ui-tokens'
import { resolveTriageEntryKey } from '../utils/task-card-lifecycle'
import {
  formatTriageWaitShort,
  TriageDockHeader,
  TriageQueueStrip,
  type TriageDockBinding
} from './TriageDockHeader'

export interface TriageInboxPanelProps {
  visible: boolean
  items: TriageQueueItem[]
  dock?: TriageDockBinding
  onDiscussItem?: (item: TriageQueueItem) => void
  onRefresh: () => void
  onOpenTaskTab: (rowId: string) => void
  onOpenCalendarDate?: (startAt: number, eventId: string) => void
  onOpenNativeByRowId: (rowId: string, options?: { preserveClipboard?: boolean }) => void
  onDeepDiveInMainChat?: (prefillText: string) => void
  onBoardChanged: () => void
  onCalendarMutated?: () => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

const NEXT_PRIORITY: Record<TaskPriority, TaskPriority> = {
  P0: 'P1',
  P1: 'P2',
  P2: 'P0'
}

const RISK_META: Record<TriageRiskLevel, { label: string; color: string }> = {
  low: { get label() { return t('低风险 · 常规确认') }, color: '#15803D' },
  medium: { get label() { return t('中等风险 · 建议核对') }, color: '#C2410C' },
  high: { get label() { return t('高风险 · 需人工拍板') }, color: '#B91C1C' }
}

const EVENT_TOOL_META = {
  get label() { return t('日程任务') },
  get shortLabel() { return t('日程') }
}

function getToolLabel(tool: TriageStateTool): { label: string; shortLabel: string } {
  return tool === 'event' ? EVENT_TOOL_META : TOOL_META[tool]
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

function isErrorRecoveryCategory(category: TriageItemCategory): boolean {
  return (
    category === 'error' ||
    category === 'waiting_human' ||
    category === 'interrupted' ||
    category === 'missed'
  )
}

function getCategoryMeta(item: TriageQueueItem): { label: string; color: string; dot: string } {
  const wait = formatTriageWaitShort(item.waitingSinceAt)
  switch (item.category) {
    case 'waiting_human':
      return { label: `${t('待人工介入')} ${wait}`, color: '#C2410C', dot: '#D97706' }
    case 'interrupted':
      return { label: `${t('启动中断')} ${wait}`, color: '#B91C1C', dot: '#DC2626' }
    case 'missed':
      return { label: `${t('错过排期')} ${wait}`, color: '#92400E', dot: '#D97706' }
    case 'error':
      return { label: `${t('报错')} ${wait}`, color: '#C62828', dot: '#DC2626' }
    case 'questioning':
      return {
        label: t('反问 {0}', wait),
        color: '#C86400',
        dot: '#D97706'
      }
    case 'ready_review':
    case 'answered':
      return {
        label: item.category === 'answered' ? `${STATUS_META.answered.label} ${wait}` : t('待验收 {0}', wait),
        color: '#15803D',
        dot: '#16A34A'
      }
  }
}

/**
 * Cursor-style docked decision option card (A/B/C + custom manual input + Open Sub-Session).
 * - Docked right above the Main Chat composer (1 focused card at a time, collapsible to a 34px bar).
 * - Dispatches selected option or custom reply directly back to the target sub-session with 0 Main Chat tokens,
 *   and records a compact 1-line audit receipt in Main Chat history.
 */
export function TriageInboxPanel({
  visible,
  items,
  dock,
  onDiscussItem,
  onRefresh,
  onOpenTaskTab,
  onOpenCalendarDate,
  onOpenNativeByRowId,
  onDeepDiveInMainChat,
  onBoardChanged,
  onCalendarMutated,
  onToast
}: TriageInboxPanelProps) {
  const {
    collapsed: collapsedProp,
    onCollapsedChange,
    filterTagId,
    filterTagName,
    onClearTagFilter,
    focusItemKey,
    onSelectItem,
    etrByItemId,
    onResolved
  } = dock ?? {}
  const [internalCollapsed, setInternalCollapsed] = useState(false)
  const collapsed = collapsedProp ?? internalCollapsed
  const setCollapsed = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const resolved = typeof next === 'function' ? next(collapsed) : next
      if (collapsedProp === undefined) setInternalCollapsed(resolved)
      onCollapsedChange?.(resolved)
    },
    [collapsed, collapsedProp, onCollapsedChange]
  )
  const [showQueueList, setShowQueueList] = useState(true)
  const [expandAllQueue, setExpandAllQueue] = useState(false)
  const [blockersOnly, setBlockersOnly] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedOptionKey, setSelectedOptionKey] = useState<string>('A')
  const [customText, setCustomText] = useState('')
  const [sendingId, setSendingId] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [confirmInterruptedId, setConfirmInterruptedId] = useState<string | null>(null)
  const [confirmCreatePrEventId, setConfirmCreatePrEventId] = useState<string | null>(null)
  const [optimisticHidden, setOptimisticHidden] = useState<Record<string, number>>({})
  const autoAnalyzedRef = useRef<Set<string>>(new Set())
  const lastAppliedFocusKeyRef = useRef<string | null>(null)
  const activeQueueRowRef = useRef<HTMLButtonElement | null>(null)
  const customInputRef = useRef<HTMLTextAreaElement | null>(null)

  // Clear optimistic-hidden entry once backend confirms newer message/stop state or bounce-back error
  useEffect(() => {
    setOptimisticHidden((prev) => {
      let changed = false
      const next = { ...prev }
      for (const [itemId, hiddenTs] of Object.entries(prev)) {
        const match = items.find((i) => i.itemId === itemId)
        if (!match || match.lastMessageTs > hiddenTs || Boolean(match.lastReplyError)) {
          delete next[itemId]
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [items])

  const allAvailableItems = useMemo(() => {
    return items.filter((item) => {
      const hiddenTs = optimisticHidden[item.itemId]
      if (hiddenTs !== undefined && item.lastMessageTs <= hiddenTs && !item.lastReplyError) {
        return false
      }
      return true
    })
  }, [items, optimisticHidden])

  const visibleItems = useMemo(() => {
    let list = allAvailableItems
    if (filterTagId) {
      list = list.filter((item) => item.tagId === filterTagId)
    }
    if (!blockersOnly) return list
    return list.filter(
      (item) => item.status !== 'answered' || Boolean(item.lastReplyError)
    )
  }, [allAvailableItems, blockersOnly, filterTagId])

  useEffect(() => {
    if (!focusItemKey) {
      lastAppliedFocusKeyRef.current = null
      return
    }
    if (lastAppliedFocusKeyRef.current === focusItemKey) return
    const match = allAvailableItems.find(
      (item) =>
        item.itemId === focusItemKey ||
        item.eventId === focusItemKey ||
        item.automation?.eventId === focusItemKey ||
        item.taskKey === focusItemKey ||
        item.rowId === focusItemKey
    )
    if (match) {
      lastAppliedFocusKeyRef.current = focusItemKey
      setSelectedId(match.itemId)
      if (blockersOnly && match.status === 'answered' && !match.lastReplyError) {
        setBlockersOnly(false)
      }
    }
  }, [focusItemKey, allAvailableItems, blockersOnly])

  const blockerCount = useMemo(
    () =>
      allAvailableItems.filter((i) => i.status !== 'answered' || Boolean(i.lastReplyError)).length,
    [allAvailableItems]
  )

  const activeIndex = useMemo(() => {
    if (visibleItems.length === 0) return -1
    if (selectedId) {
      const idx = visibleItems.findIndex((i) => i.itemId === selectedId)
      if (idx >= 0) return idx
    }
    return 0
  }, [selectedId, visibleItems])

  const activeItem = activeIndex >= 0 ? visibleItems[activeIndex] : null

  const options = useMemo<HandoffOptionCardItem[]>(
    () => (activeItem ? buildTriageHandoffOptions(activeItem) : []),
    [activeItem]
  )

  const isActiveReadySession = Boolean(
    activeItem &&
      activeItem.hasSession &&
      activeItem.tool !== 'event' &&
      (activeItem.category === 'ready_review' || activeItem.category === 'answered')
  )

  const cardOptions = useMemo<HandoffOptionCardItem[]>(
    () =>
      isActiveReadySession
        ? activeItem?.analysis && activeItem.analysis.quickOptions.length > 0
          ? options
          : []
        : options,
    [activeItem?.analysis, isActiveReadySession, options]
  )

  const recommendedKey = useMemo(
    () => cardOptions.find((o) => o.recommended)?.key ?? cardOptions[0]?.key ?? 'CUSTOM',
    [cardOptions]
  )

  // Sync local card state when focused item changes
  useEffect(() => {
    if (!activeItem) return
    setSelectedId(activeItem.itemId)
    setSelectedOptionKey(recommendedKey)
    setCustomText('')
    setConfirmInterruptedId(null)
    setConfirmCreatePrEventId(null)
    activeQueueRowRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [activeItem?.itemId, activeItem?.lastMessageTs])

  // When AI pre-analysis finishes for the focused item, keep default selection on recommended option
  // unless the user is already typing custom instructions.
  useEffect(() => {
    if (!activeItem?.analysis) return
    setSelectedOptionKey((prev) => {
      if (prev === 'CUSTOM' && customText.trim().length > 0) return prev
      return recommendedKey
    })
  }, [activeItem?.analysis?.analyzedAt, recommendedKey])

  // Auto-surface card when an async reply bounces back with an error
  useEffect(() => {
    if (allAvailableItems.some((i) => Boolean(i.lastReplyError))) {
      setCollapsed(false)
    }
  }, [allAvailableItems])

  // On-demand isolated pre-analysis for open blockers (questioning, error, waiting_human)
  useEffect(() => {
    if (!visible || collapsed || !activeItem) return
    if (!shouldAutoAnalyzeTriageItem(activeItem)) return
    if (activeItem.analysis || activeItem.analyzing) return
    const key = `${activeItem.itemId}:${activeItem.lastMessageTs}`
    if (autoAnalyzedRef.current.has(key)) return
    autoAnalyzedRef.current.add(key)
    void window.api.analyzeTriageItem?.({
      tool: activeItem.tool as Exclude<TriageStateTool, 'event'>,
      sessionId: activeItem.sessionId
    })
  }, [
    visible,
    collapsed,
    activeItem?.itemId,
    activeItem?.hasSession,
    activeItem?.tool,
    activeItem?.category,
    activeItem?.lastMessageTs,
    activeItem?.analysis,
    activeItem?.analyzing
  ])

  const advanceToNext = useCallback(
    (handledItem: TriageQueueItem) => {
      setOptimisticHidden((prev) => ({ ...prev, [handledItem.itemId]: handledItem.lastMessageTs }))
      const idx = visibleItems.findIndex((i) => i.itemId === handledItem.itemId)
      const remaining = visibleItems.filter((i) => i.itemId !== handledItem.itemId)
      const next = remaining[Math.min(Math.max(0, idx), remaining.length - 1)] ?? null
      setSelectedId(next?.itemId ?? null)
      setCustomText('')
    },
    [visibleItems]
  )

  const rollbackOptimistic = useCallback((item: TriageQueueItem) => {
    setOptimisticHidden((prev) => {
      if (!(item.itemId in prev)) return prev
      const next = { ...prev }
      delete next[item.itemId]
      return next
    })
    setSelectedId(item.itemId)
  }, [])

  const selectQueueItem = useCallback(
    (item: TriageQueueItem) => {
      lastAppliedFocusKeyRef.current = resolveTriageEntryKey(item)
      setSelectedId(item.itemId)
      setCustomText('')
      onSelectItem?.(item)
    },
    [onSelectItem]
  )

  const stepSelection = (delta: number) => {
    if (visibleItems.length <= 1) return
    const nextIdx = (activeIndex + delta + visibleItems.length) % visibleItems.length
    selectQueueItem(visibleItems[nextIdx])
  }

  const handleCyclePriority = async (item: TriageQueueItem) => {
    const nextPriority = NEXT_PRIORITY[item.priority]
    try {
      await window.api.setTriagePriority({
        tool: item.tool,
        sessionId: item.sessionId,
        priority: nextPriority,
        eventId: item.eventId
      })
      onRefresh()
      onBoardChanged()
    } catch (err) {
      onToast(t('更新优先级失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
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
      await window.api.recordHandoffReceipt?.({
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

  const handleDirectSend = async (
    item: TriageQueueItem,
    textToSend: string,
    optionMeta: { optionKey: string; optionLabel: string }
  ) => {
    if (!item.hasSession || item.tool === 'event') return
    const text = textToSend.trim()
    if (!text) {
      onToast(t('请先输入或选择要发送的回复'), 'info')
      return
    }

    const toolInfo = getToolLabel(item.tool)
    if (!item.canDirectReply) {
      try {
        await navigator.clipboard.writeText(text)
      } catch {
        // Ignore clipboard failure
      }
      onOpenNativeByRowId(item.rowId, { preserveClipboard: true })
      advanceToNext(item)
      try {
        await window.api.dismissTriageItem({
          tool: item.tool,
          sessionId: item.sessionId,
          lastMessageTs: item.lastMessageTs,
          rowId: item.rowId,
          projectName: item.projectName,
          taskKey: item.taskKey,
          taskTitle: item.taskTitle,
          priority: item.priority,
          optionKey: optionMeta.optionKey,
          optionLabel: t('{0}（已复制并唤起 {1}）', optionMeta.optionLabel, toolInfo.shortLabel),
          action: 'reply',
          dispatchedReply: text,
          decidedBy: 'human'
        })
        onToast(t('已复制回复并唤起 {0}', toolInfo.label), 'success')
      } catch (err) {
        rollbackOptimistic(item)
        onToast(t('更新队列状态失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
      }
      return
    }

    setSendingId(item.itemId)
    try {
      const res = await window.api.replyTriageItem({
        tool: item.tool,
        sessionId: item.sessionId,
        text,
        cwd: item.cwd,
        lastMessageTs: item.lastMessageTs,
        rowId: item.rowId,
        projectName: item.projectName,
        taskTitle: item.taskTitle,
        priority: item.priority,
        optionKey: optionMeta.optionKey,
        optionLabel: optionMeta.optionLabel,
        action: 'reply',
        decidedBy: 'human',
        expectedVersion: {
          itemId: item.itemId,
          eventId: item.eventId ?? null,
          rowId: item.rowId ?? null,
          lastMessageTs: item.lastMessageTs,
          runVersion: item.automation?.updatedAt ?? item.lastMessageTs
        },
        idempotencyKey: `reply:${item.itemId}:${item.lastMessageTs}:${optionMeta.optionKey}`
      })
      if (!res.ok) {
        onToast(res.error || t('发送回复失败'), 'error')
        onRefresh()
        return
      }
      advanceToNext(item)
      onResolved?.(item, 'reply', { ok: true })
      onToast(t('已直发给 {0} · {1}', toolInfo.label, item.taskTitle), 'success')
    } catch (err) {
      onToast(t('发送失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
    } finally {
      setSendingId(null)
    }
  }

  const handleSnooze = async (item: TriageQueueItem, minutes = 30) => {
    try {
      await window.api.snoozeTriageItem({
        tool: item.tool,
        sessionId: item.sessionId,
        minutes
      })
      advanceToNext(item)
      onResolved?.(item, 'snooze', { ok: true })
      onToast(t('已延后 {0} 分钟：{1}', minutes, item.taskTitle), 'info')
    } catch (err) {
      rollbackOptimistic(item)
      onToast(t('延后失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
    }
  }

  const handleDismiss = async (
    item: TriageQueueItem,
    markCompleted = false,
    optionMeta?: { optionKey: string; optionLabel: string }
  ) => {
    try {
      await window.api.dismissTriageItem({
        tool: item.tool,
        sessionId: item.sessionId,
        lastMessageTs: item.lastMessageTs,
        eventId: item.eventId ?? undefined,
        rowId: item.hasSession ? item.rowId : undefined,
        projectName: item.projectName,
        taskKey: item.taskKey,
        taskTitle: item.taskTitle,
        priority: item.priority,
        markCompleted,
        optionKey: optionMeta?.optionKey,
        optionLabel: optionMeta?.optionLabel,
        action: markCompleted ? 'complete' : 'dismiss',
        decidedBy: 'human'
      })
      advanceToNext(item)
      onResolved?.(item, markCompleted ? 'complete' : 'dismiss', { ok: true })
      if (markCompleted) {
        onCalendarMutated?.()
        onBoardChanged()
        onToast(t('已验收完成：{0}', item.taskTitle), 'success')
      } else {
        onToast(t('已忽略本轮：{0}', item.taskTitle), 'info')
      }
    } catch (err) {
      rollbackOptimistic(item)
      onToast(
        t(
          '{0}失败：{1}',
          markCompleted ? t('验收完成') : t('忽略'),
          err instanceof Error ? err.message : String(err)
        ),
        'error'
      )
    }
  }

  const handleCompleteSubtask = async (
    item: TriageQueueItem,
    autoCleanIfClean: boolean,
    optionMeta: { optionKey: string; optionLabel: string }
  ) => {
    const eventId = item.automation?.eventId
    if (!eventId) {
      await handleDismiss(item, true, optionMeta)
      return
    }
    setBusyAction(`complete:${eventId}`)
    try {
      const res = await window.api.completeSubtask({
        eventId,
        closedReason: 'manual_accept',
        autoCleanIfClean
      })
      if (!res.ok) {
        onToast(res.error || t('关闭任务失败'), 'error')
        onRefresh()
        return
      }
      await recordReceipt(item, {
        optionKey: optionMeta.optionKey,
        optionLabel: optionMeta.optionLabel,
        action: autoCleanIfClean ? 'complete' : 'complete_keep_worktree',
        resumed: false
      })
      if (res.worktreeCleaned) {
        onToast(t('任务已完成，已清理干净 Worktree 与已合分支'), 'success')
      } else if (res.worktreePreservedReason) {
        onToast(res.worktreePreservedReason, 'info')
      } else {
        onToast(t('已验收完成：{0}', item.taskTitle), 'success')
      }
      advanceToNext(item)
      onRefresh()
      onCalendarMutated?.()
      onBoardChanged()
    } catch (err) {
      onToast(err instanceof Error ? err.message : t('关闭任务失败'), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const handleSendErrorToAgent = async (
    item: TriageQueueItem,
    optionMeta: { optionKey: string; optionLabel: string }
  ) => {
    const auto = item.automation
    if (!auto?.eventId || !auto.lastError) return
    const prompt = t(
      '上一轮检查/交付失败，请排查并修复以下报错后重新验证：\n\n{0}',
      auto.lastError
    )
    setBusyAction(`send_error:${auto.eventId}`)
    try {
      const res = await window.api.attachSubtaskFollowup({
        eventId: auto.eventId,
        prompt,
        expectedTool: item.tool !== 'event' ? item.tool : undefined,
        expectedSessionId: item.hasSession ? item.sessionId : undefined
      })
      if (!res.ok) {
        onToast(res.error || t('发送失败'), 'error')
        onRefresh()
        return
      }
      await recordReceipt(item, {
        optionKey: optionMeta.optionKey,
        optionLabel: optionMeta.optionLabel,
        action: 'send_error',
        dispatchedReply: prompt,
        resumed: true
      })
      onToast(t('已将报错发送给子智能体继续修复'), 'success')
      advanceToNext(item)
      onRefresh()
      onCalendarMutated?.()
      onBoardChanged()
    } catch (err) {
      onToast(err instanceof Error ? err.message : t('发送失败'), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const handleReplayComments = async (
    item: TriageQueueItem,
    optionMeta: { optionKey: string; optionLabel: string }
  ) => {
    const auto = item.automation
    const commentEventIds = auto?.pendingCommentEventIds ?? []
    if (!auto?.eventId || commentEventIds.length === 0) return
    setBusyAction(`replay:${commentEventIds[0]}`)
    try {
      let dispatched = 0
      const handledIds = new Set<string>()
      for (const triggerEventId of commentEventIds) {
        if (handledIds.has(triggerEventId)) continue
        const res = await window.api.dispatchGithubEventToChat(triggerEventId)
        if (!res.ok) {
          onToast(res.error || t('补发评论失败'), 'error')
          onRefresh()
          return
        }
        const batchIds = res.dispatchedEventIds && res.dispatchedEventIds.length > 0
          ? res.dispatchedEventIds
          : [triggerEventId]
        for (const id of batchIds) handledIds.add(id)
        dispatched += batchIds.length
      }
      await recordReceipt(item, {
        optionKey: optionMeta.optionKey,
        optionLabel: optionMeta.optionLabel,
        action: 'replay_comments',
        resumed: true
      })
      onToast(t('已补发 {0} 条新评论继续执行', dispatched), 'success')
      advanceToNext(item)
      onRefresh()
      onBoardChanged()
    } catch (err) {
      onToast(err instanceof Error ? err.message : t('补发评论失败'), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const handleTriggerStart = async (
    item: TriageQueueItem,
    confirmInterrupted: boolean,
    optionMeta: { optionKey: string; optionLabel: string }
  ) => {
    const auto = item.automation
    if (!auto?.eventId) return
    if (auto.status === 'interrupted' && !confirmInterrupted) {
      setConfirmInterruptedId(auto.eventId)
      return
    }
    setBusyAction(`start:${auto.eventId}`)
    try {
      const res = await window.api.triggerCalendarAutomationNow(auto.eventId, confirmInterrupted)
      if (!res.ok) {
        onToast(res.error || t('启动任务失败'), 'error')
        onRefresh()
        return
      }
      setConfirmInterruptedId(null)
      await recordReceipt(item, {
        optionKey: optionMeta.optionKey,
        optionLabel: optionMeta.optionLabel,
        action: 'trigger_start',
        resumed: true
      })
      onToast(t('已触发启动：{0}', item.taskTitle), 'success')
      advanceToNext(item)
      onRefresh()
      onCalendarMutated?.()
      onBoardChanged()
    } catch (err) {
      onToast(err instanceof Error ? err.message : t('启动任务失败'), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const handleStopSubtask = async (
    item: TriageQueueItem,
    optionMeta: { optionKey: string; optionLabel: string }
  ) => {
    const auto = item.automation
    if (!auto?.eventId) return
    setBusyAction(`stop:${auto.eventId}`)
    try {
      const res = await window.api.stopSubtask({ eventId: auto.eventId, reason: 'manual_stop' })
      if (!res.ok) {
        onToast(res.error || t('取消任务失败'), 'error')
        onRefresh()
        return
      }
      await recordReceipt(item, {
        optionKey: optionMeta.optionKey,
        optionLabel: optionMeta.optionLabel,
        action: 'stop_subtask',
        resumed: false
      })
      onToast(t('已取消任务：{0}', item.taskTitle), 'info')
      advanceToNext(item)
      onRefresh()
      onCalendarMutated?.()
      onBoardChanged()
    } catch (err) {
      onToast(err instanceof Error ? err.message : t('取消任务失败'), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const handleCreatePr = async (
    item: TriageQueueItem,
    optionMeta: { optionKey: string; optionLabel: string }
  ) => {
    const auto = item.automation
    if (!auto?.eventId) return
    setBusyAction(`create_pr:${auto.eventId}`)
    try {
      const res = await window.api.publishSubtaskAction({
        eventId: auto.eventId,
        action: 'create_pr'
      })
      if (!res.ok) {
        onToast(res.error || t('创建 PR 失败'), 'error')
        onRefresh()
        return
      }
      setConfirmCreatePrEventId(null)
      await recordReceipt(item, {
        optionKey: optionMeta.optionKey,
        optionLabel: res.prUrl ? `${optionMeta.optionLabel} (${res.prUrl})` : optionMeta.optionLabel,
        action: 'create_pr',
        resumed: false
      })
      onToast(
        res.existed
          ? res.prUrl
            ? t('分支已有 PR，已关联：{0}', res.prUrl)
            : t('分支已有 PR，已自动关联')
          : res.prUrl
            ? t('已创建 PR：{0}', res.prUrl)
            : t('已创建 PR'),
        'success'
      )
      onRefresh()
      onBoardChanged()
    } catch (err) {
      onToast(err instanceof Error ? err.message : t('创建 PR 失败'), 'error')
    } finally {
      setBusyAction(null)
    }
  }

  const executeOption = async (
    item: TriageQueueItem,
    option: HandoffOptionCardItem
  ) => {
    const meta = { optionKey: option.key, optionLabel: option.label }
    switch (option.action) {
      case 'reply':
        await handleDirectSend(
          item,
          option.replyText || item.analysis?.recommendedReply || t('请继续按方案推进'),
          meta
        )
        return
      case 'complete':
        await handleCompleteSubtask(item, true, meta)
        return
      case 'complete_keep_worktree':
        await handleCompleteSubtask(item, false, meta)
        return
      case 'send_error':
        await handleSendErrorToAgent(item, meta)
        return
      case 'replay_comments':
        await handleReplayComments(item, meta)
        return
      case 'create_pr':
        if (item.automation?.eventId) {
          setConfirmCreatePrEventId(item.automation.eventId)
        }
        return
      case 'trigger_start':
        await handleTriggerStart(item, false, meta)
        return
      case 'stop_subtask':
        await handleStopSubtask(item, meta)
        return
      case 'snooze':
        await handleSnooze(item, 30)
        return
      case 'dismiss':
        await handleDismiss(item, false, meta)
        return
    }
  }

  const handleSubmitSelection = async () => {
    if (!activeItem) return
    if (selectedOptionKey === 'CUSTOM') {
      const clean = customText.trim()
      if (!clean) {
        customInputRef.current?.focus()
        onToast(t('请先输入自定义指令'), 'info')
        return
      }
      await handleDirectSend(activeItem, clean, {
        optionKey: 'CUSTOM',
        optionLabel: t('自定义指令')
      })
      return
    }
    const chosen = cardOptions.find((o) => o.key === selectedOptionKey) ?? cardOptions[0]
    if (!chosen) return
    await executeOption(activeItem, chosen)
  }

  if (!visible || allAvailableItems.length === 0) return null

  const headerItem = activeItem ?? allAvailableItems[0]
  const hasAnyBounceError = allAvailableItems.some((i) => Boolean(i.lastReplyError))
  const auto = activeItem?.automation ?? null
  const isSessionItem = Boolean(activeItem && activeItem.hasSession && activeItem.tool !== 'event')
  const isReadyProfile = Boolean(
    activeItem && (activeItem.category === 'ready_review' || activeItem.category === 'answered')
  )
  const isErrorProfile = Boolean(activeItem && isErrorRecoveryCategory(activeItem.category))
  const activeToolMeta = activeItem ? getToolLabel(activeItem.tool) : null
  const activeCategoryMeta = activeItem ? getCategoryMeta(activeItem) : null
  const decisionQuestion = activeItem ? resolveTriageDecisionQuestion(activeItem) : ''

  const isReadySessionCard = isActiveReadySession
  const readyCloseOptions =
    isReadySessionCard && activeItem ? buildReadyReviewCloseOptions(activeItem) : []

  const isCustomSelected = selectedOptionKey === 'CUSTOM'
  const chosenOption = isCustomSelected
    ? null
    : (cardOptions.find((o) => o.key === selectedOptionKey) ?? cardOptions[0] ?? null)
  const isBusy = busyAction !== null || (activeItem !== null && sendingId === activeItem.itemId)
  const canSubmit = !isBusy && (isCustomSelected ? customText.trim().length > 0 : Boolean(chosenOption))

  const primaryCta = (() => {
    if (!activeItem || !activeToolMeta) return { label: t('确认执行'), tone: 'brand' as const }
    if (isCustomSelected) {
      return {
        label: activeItem.canDirectReply
          ? t('发送自定义指令回 {0} 执行', activeToolMeta.shortLabel)
          : t('复制自定义指令并唤起 {0}', activeToolMeta.shortLabel),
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
    if (chosenOption.action === 'reply') {
      return {
        label: activeItem.canDirectReply
          ? t('确认 {0} 并带回 {1} 执行', chosenOption.key, activeToolMeta.shortLabel)
          : t('确认 {0}：复制指令并唤起 {1}', chosenOption.key, activeToolMeta.shortLabel),
        tone: 'brand' as const
      }
    }
    if (chosenOption.action === 'send_error' || chosenOption.action === 'replay_comments') {
      return {
        label: t('确认 {0} 并带回 {1} 执行', chosenOption.key, activeToolMeta.shortLabel),
        tone: 'brand' as const
      }
    }
    return {
      label: t('确认执行 {0}', chosenOption.key),
      tone: 'brand' as const
    }
  })()

  const activeEtr = activeItem ? etrByItemId?.get(activeItem.itemId) ?? null : null
  const canDiscuss = Boolean(onDiscussItem || onDeepDiveInMainChat)
  const queueStripShown = !collapsed && showQueueList && visibleItems.length > 1
  const scopeBadgeLabel = activeItem?.tagName
    ? `#${activeItem.tagName}`
    : activeItem?.projectName || null

  const handleToggleCollapsed = () => {
    const nextCollapsed = !collapsed
    setCollapsed(nextCollapsed)
    if (!nextCollapsed) {
      const target = activeItem ?? visibleItems[0] ?? allAvailableItems[0] ?? null
      if (target) {
        selectQueueItem(target)
      }
    }
  }

  return (
    <div
      data-triage-dock=""
      data-triage-collapsed={collapsed ? 'true' : 'false'}
      className="px-3 pt-2 bg-[#FAFBFD] border-t border-[#DCE3F1] shrink-0"
    >
      <div className="rounded-xl border border-[#DCE2EC] bg-white shadow-[0_2px_10px_rgba(15,23,42,0.05)] overflow-hidden">
        <TriageDockHeader
          collapsed={collapsed}
          onToggleCollapsed={handleToggleCollapsed}
          headerItem={headerItem}
          activeItem={activeItem}
          activeIndex={activeIndex}
          allCount={allAvailableItems.length}
          visibleCount={visibleItems.length}
          blockerCount={blockerCount}
          blockersOnly={blockersOnly}
          onToggleBlockersOnly={() => setBlockersOnly((v) => !v)}
          onSelectAll={() => {
            setBlockersOnly(false)
            if (filterTagId) onClearTagFilter?.()
          }}
          filterTagId={filterTagId}
          filterTagName={filterTagName}
          firstVisibleTagName={visibleItems[0]?.tagName}
          onClearTagFilter={onClearTagFilter}
          hasAnyBounceError={hasAnyBounceError}
          showQueueList={showQueueList}
          onToggleQueueList={() => setShowQueueList((v) => !v)}
          onStep={stepSelection}
          onRefresh={onRefresh}
          getCategoryMeta={getCategoryMeta}
        />

        {/* Expanded Plan 2: Compact 1-Line Queue + Single Unified Action Card */}
        {!collapsed && (
          <div className="max-h-[48vh] overflow-y-auto divide-y divide-[#EBEDF0]">
            {showQueueList && visibleItems.length > 1 && (
              <TriageQueueStrip
                items={visibleItems}
                activeItemId={activeItem?.itemId ?? null}
                expandAll={expandAllQueue}
                onToggleExpandAll={() => setExpandAllQueue((v) => !v)}
                etrByItemId={etrByItemId}
                activeRowRef={activeQueueRowRef}
                onSelect={selectQueueItem}
                getCategoryMeta={getCategoryMeta}
              />
            )}

            {!activeItem ? (
              <div className="px-3 py-4 text-center text-[12px] text-[#8F959E] space-y-1.5">
                <div>
                  {filterTagId
                    ? t('当前标签下暂无待决策项，可清除筛选查看全部。')
                    : t('当前没有处于反问或报错阻塞中的任务，可切换「全部」查看待验收项。')}
                </div>
                {filterTagId && onClearTagFilter && (
                  <button
                    type="button"
                    onClick={onClearTagFilter}
                    className="text-[#245BDB] hover:underline cursor-pointer text-[11.5px]"
                  >
                    {t('清除标签筛选')}
                  </button>
                )}
              </div>
            ) : (
              <div className="p-3 space-y-2 select-text">
                {/* Bounce-back Error Alert */}
                {activeItem.lastReplyError && (
                  <div className="px-2.5 py-1.5 rounded-lg bg-[#FEF2F2] border border-[#FECACA] text-[#B91C1C] text-[11.5px] flex items-start gap-1.5">
                    <AlertCircle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <span className="font-semibold">{t('上次回复发送失败，已自动回弹')}：</span>
                      <span className="break-words">{activeItem.lastReplyError}</span>
                    </div>
                  </div>
                )}

                {/* Clean Context Header: omit duplicated title & ETR when already highlighted in top queue strip */}
                <div
                  className="space-y-1"
                  onClick={(e) => {
                    if (queueStripShown) return
                    const target = e.target as HTMLElement | null
                    if (target?.closest('button, a')) return
                    selectQueueItem(activeItem)
                  }}
                >
                  {!queueStripShown && (
                    <button
                      type="button"
                      data-triage-card-header={activeItem.itemId}
                      onClick={() => selectQueueItem(activeItem)}
                      title={`${activeItem.taskTitle} · ${t('点击定位到左侧视图与待决策')}`}
                      className="w-full flex items-center justify-between gap-2 -mx-1.5 px-1.5 py-1 rounded-lg hover:bg-[#EDF3FF] transition-colors cursor-pointer text-left group"
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        {activeCategoryMeta && (
                          <span
                            style={{ backgroundColor: activeCategoryMeta.dot }}
                            className="w-2 h-2 rounded-full shrink-0"
                          />
                        )}
                        <span
                          data-triage-card-title=""
                          className="text-[13px] font-semibold text-[#1F2329] group-hover:text-[#245BDB] leading-snug truncate"
                        >
                          {activeItem.taskTitle}
                        </span>
                      </div>
                      {activeEtr && (
                        <span
                          data-triage-etr=""
                          className="inline-flex items-center gap-1 text-[11px] text-[#6B3FD1] font-medium tabular-nums shrink-0"
                        >
                          <Clock className="w-3 h-3" />
                          <span>{activeEtr}</span>
                        </span>
                      )}
                    </button>
                  )}

                  <div className="flex items-center justify-between gap-2 text-[11px] text-[#646A73]">
                    <div className="flex items-center flex-wrap gap-x-1.5 gap-y-0.5 min-w-0">
                      {activeCategoryMeta && (
                        <span style={{ color: activeCategoryMeta.color }} className="font-medium shrink-0">
                          {activeCategoryMeta.label}
                        </span>
                      )}
                      <span className="text-[#D0D3D8]">·</span>
                      <button
                        type="button"
                        onClick={() => void handleCyclePriority(activeItem)}
                        title={t('点击切换优先级 (P0 → P1 → P2)')}
                        className={`font-semibold cursor-pointer hover:underline shrink-0 ${
                          activeItem.priority === 'P0'
                            ? 'text-[#B91C1C]'
                            : activeItem.priority === 'P1'
                              ? 'text-[#245BDB]'
                              : 'text-[#646A73]'
                        }`}
                      >
                        {activeItem.priority}
                      </button>
                      <span className="text-[#D0D3D8]">·</span>
                      <span data-task-source={activeItem.sourceKind || 'manual'} className="shrink-0">
                        {sourceLabel(activeItem.sourceKind)}
                      </span>
                      {scopeBadgeLabel && !filterTagId && (
                        <>
                          <span className="text-[#D0D3D8]">·</span>
                          <span className="truncate max-w-[130px] text-[#4E5969]">{scopeBadgeLabel}</span>
                        </>
                      )}
                      {activeItem.reasons
                        .filter((r) => r === t('已超排期') || r === t('临近截止'))
                        .map((r, i) => (
                          <span key={`${r}-${i}`} className="inline-flex items-center gap-1.5 shrink-0">
                            <span className="text-[#D0D3D8]">·</span>
                            <span className="text-[#D97706]">{r}</span>
                          </span>
                        ))}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {canDiscuss && (
                        <button
                          type="button"
                          onClick={() => {
                            if (onDiscussItem) {
                              onDiscussItem(activeItem)
                            } else if (onDeepDiveInMainChat) {
                              onDeepDiveInMainChat(t('关于「{0}」：', activeItem.taskTitle))
                            }
                          }}
                          title={t('带入下方讨论')}
                          className="inline-flex items-center gap-1 text-[#245BDB] hover:underline font-medium cursor-pointer"
                        >
                          <MessageSquare className="w-3 h-3" />
                          <span>{t('讨论')}</span>
                        </button>
                      )}
                      {isSessionItem && (
                        <button
                          type="button"
                          onClick={() => onOpenTaskTab(activeItem.rowId)}
                          title={t('打开该任务完整子会话 Tab')}
                          className="inline-flex items-center gap-1 text-[#4E5969] hover:text-[#245BDB] hover:underline cursor-pointer"
                        >
                          <ExternalLink className="w-3 h-3" />
                          <span>{t('打开子会话')}</span>
                        </button>
                      )}
                      {!isSessionItem && auto && onOpenCalendarDate && (
                        <button
                          type="button"
                          onClick={() =>
                            onOpenCalendarDate(activeItem.startAt ?? Date.now(), auto.eventId)
                          }
                          className="inline-flex items-center gap-1 text-[#4E5969] hover:text-[#245BDB] hover:underline cursor-pointer"
                        >
                          <Calendar className="w-3 h-3" />
                          <span>{t('查看日历')}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Compact Branch / PR / CI Context Strip */}
                {isReadyProfile && auto && (auto.worktreeBranch || auto.prNumber || auto.prCiStatus) && (
                  <div className="px-2.5 py-1.5 rounded-lg bg-[#F7F8FA] border border-[#EEF0F4] flex items-center flex-wrap gap-x-2 gap-y-1 text-[11px] text-[#4E5969]">
                    {auto.worktreeBranch && (
                      <span className="inline-flex items-center gap-1 font-mono text-[#1F2329] max-w-[200px] truncate">
                        <GitBranch className="w-3 h-3 text-[#245BDB] shrink-0" />
                        <span className="truncate">{auto.worktreeBranch}</span>
                      </span>
                    )}
                    {auto.prNumber &&
                      (auto.prUrl ? (
                        <a
                          href={auto.prUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-medium text-[#15803D] hover:underline"
                        >
                          <GitPullRequest className="w-3 h-3" />
                          <span>
                            #{auto.prNumber} {auto.prState || 'open'}
                          </span>
                          <ExternalLink className="w-2.5 h-2.5" />
                        </a>
                      ) : (
                        <span className="inline-flex items-center gap-1 font-medium text-[#15803D]">
                          <GitPullRequest className="w-3 h-3" />
                          <span>
                            #{auto.prNumber} {auto.prState || 'open'}
                          </span>
                        </span>
                      ))}
                    {auto.prCiStatus && (
                      <span
                        className={`font-medium ${
                          auto.prCiStatus === 'passing'
                            ? 'text-[#15803D]'
                            : auto.prCiStatus === 'failing'
                              ? 'text-[#B91C1C]'
                              : 'text-[#92400E]'
                        }`}
                      >
                        CI: {auto.prCiStatus}
                      </span>
                    )}
                  </div>
                )}

                {/* AGY / Cursor-Style Completion Summary or Decision Question */}
                {decisionQuestion && (
                  <div data-triage-question="" className="space-y-1">
                    <div className="flex items-start gap-1.5">
                      {isReadyProfile && !(auto && auto.pendingCommentCount > 0) ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-[#15803D] shrink-0 mt-[3px]" />
                      ) : (
                        <HelpCircle className="w-3.5 h-3.5 text-[#245BDB] shrink-0 mt-[3px]" />
                      )}
                      <div className="text-[12.5px] font-medium text-[#1F2329] leading-relaxed whitespace-pre-wrap break-words max-h-[84px] overflow-y-auto min-w-0 flex-1">
                        {decisionQuestion}
                      </div>
                    </div>
                    {activeItem.analysis && (
                      <div className="flex items-center flex-wrap gap-x-1.5 gap-y-0.5 text-[11px] text-[#646A73] pl-5">
                        <span
                          style={{ color: RISK_META[activeItem.analysis.riskLevel].color }}
                          className="inline-flex items-center gap-0.5 font-medium"
                        >
                          <ShieldAlert className="w-3 h-3 shrink-0" />
                          <span>{RISK_META[activeItem.analysis.riskLevel].label}</span>
                        </span>
                        {activeItem.analysis.riskReason && (
                          <>
                            <span className="text-[#D0D3D8]">·</span>
                            <span className="text-[#8F959E] truncate">
                              {activeItem.analysis.riskReason}
                            </span>
                          </>
                        )}
                      </div>
                    )}
                    {isSessionItem && activeItem.analyzing && !activeItem.analysis && (
                      <div className="pl-5 text-[11px] text-[#245BDB] flex items-center gap-1.5">
                        <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                        <span className="truncate">
                          {isReadyProfile
                            ? t('主 Agent 正在结合标签与任务上下文分析下一步选项…')
                            : t('主 Agent 正在分析卡点并生成 A/B/C 选项…')}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {isErrorProfile && auto?.lastError && (
                  <div className="p-2 rounded-lg bg-[#FEF2F2] border border-[#FECACA] text-[#991B1B] flex items-start gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#DC2626]" />
                    <pre className="whitespace-pre-wrap break-words font-mono text-[10.5px] leading-relaxed max-h-[76px] overflow-y-auto min-w-0 flex-1">
                      {auto.lastError}
                    </pre>
                  </div>
                )}

                {/* Inline Confirm for Interrupted Restart */}
                {auto && confirmInterruptedId === auto.eventId && (
                  <div className="p-2 rounded-lg bg-[#FEF2F2] border border-[#FECACA] text-[#B91C1C] space-y-1.5 text-[11.5px]">
                    <div className="flex items-start gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>
                        {t('上次启动中断，智能体可能仍在运行。请先核查原客户端和工作目录，确认未执行再重试。')}
                      </span>
                    </div>
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmInterruptedId(null)}
                        className="h-[24px] px-2 rounded border border-[#FECACA] bg-white text-[11px] text-[#B91C1C] cursor-pointer"
                      >
                        {t('取消')}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void handleTriggerStart(activeItem, true, {
                            optionKey: chosenOption?.key ?? 'A',
                            optionLabel: chosenOption?.label ?? t('重试启动')
                          })
                        }
                        className="h-[24px] px-2.5 rounded bg-[#DC2626] hover:bg-[#B91C1C] text-white text-[11px] font-medium cursor-pointer disabled:opacity-50"
                      >
                        {t('确认重启')}
                      </button>
                    </div>
                  </div>
                )}

                {/* Inline Confirm for Create PR */}
                {auto && confirmCreatePrEventId === auto.eventId && (
                  <div className="p-2 rounded-lg bg-[#EFF6FF] border border-[#BFDBFE] text-[#1E3A8A] space-y-1.5 text-[11.5px]">
                    <div>
                      {t(
                        '将在独立 Worktree 分支 {0} 上推送并创建远端 PR/MR，确认继续吗？',
                        auto.worktreeBranch || ''
                      )}
                    </div>
                    <div className="flex items-center justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={() => setConfirmCreatePrEventId(null)}
                        className="h-[24px] px-2 rounded border border-[#BFDBFE] bg-white text-[11px] text-[#1D4ED8] cursor-pointer"
                      >
                        {t('取消')}
                      </button>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() =>
                          void handleCreatePr(activeItem, {
                            optionKey: chosenOption?.key ?? 'C',
                            optionLabel: chosenOption?.label ?? t('推送并创建 PR/MR')
                          })
                        }
                        className="h-[24px] px-2.5 rounded bg-[#245BDB] hover:bg-[#1E4EC2] text-white text-[11px] font-medium cursor-pointer disabled:opacity-50"
                      >
                        {t('确认创建 PR')}
                      </button>
                    </div>
                  </div>
                )}

                {/* Cursor-Style Vertical A / B / C Option List + Inline Manual Custom Input */}
                <div role="radiogroup" aria-label={t('决策选项')} className="space-y-1.5">
                  {cardOptions.map((opt) => {
                    const selected = !isCustomSelected && chosenOption?.key === opt.key
                    return (
                      <button
                        key={opt.key}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setSelectedOptionKey(opt.key)}
                        onDoubleClick={() => {
                          if (!isBusy) void executeOption(activeItem, opt)
                        }}
                        className={`w-full text-left px-2.5 py-2 rounded-lg border transition-all cursor-pointer flex items-start gap-2 ${
                          selected
                            ? 'bg-[#EEF3FF] border-[#245BDB] shadow-[0_0_0_1px_rgba(36,91,219,0.12)]'
                            : 'bg-white border-[#EBEDF0] hover:bg-[#FAFBFD] hover:border-[#D0D5DD]'
                        }`}
                      >
                        <span
                          className={`w-5 h-5 rounded-md text-[11px] font-semibold flex items-center justify-center shrink-0 mt-0.5 border transition-colors ${
                            selected
                              ? 'bg-[#245BDB] border-[#245BDB] text-white'
                              : 'bg-[#F5F6F7] border-[#DEE0E3] text-[#4E5969]'
                          }`}
                        >
                          {opt.key}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center flex-wrap gap-1.5">
                            <span
                              className={`text-[12.5px] leading-snug ${
                                selected ? 'font-semibold text-[#245BDB]' : 'font-medium text-[#1F2329]'
                              }`}
                            >
                              {opt.label}
                            </span>
                            {opt.recommended && (
                              <span className="px-1.5 py-0 rounded-full text-[10px] font-medium bg-[#ECFDF3] text-[#15803D]">
                                {t('推荐')}
                              </span>
                            )}
                          </div>
                          {opt.description && (
                            <div className="mt-0.5 text-[11.5px] text-[#646A73] leading-snug">
                              {opt.description}
                            </div>
                          )}
                        </div>
                      </button>
                    )
                  })}

                  {/* Inline Manual Custom Input Row (Session items) */}
                  {isSessionItem && (
                    <div
                      onClick={() => {
                        setSelectedOptionKey('CUSTOM')
                        customInputRef.current?.focus()
                      }}
                      className={`px-2.5 py-2 rounded-lg border transition-all flex items-start gap-2 cursor-text ${
                        isCustomSelected
                          ? 'bg-white border-[#245BDB] shadow-[0_0_0_2px_rgba(36,91,219,0.08)]'
                          : 'bg-[#FAFBFD] border-dashed border-[#D0D5DD] hover:border-[#98A2B3]'
                      }`}
                    >
                      <span
                        className={`w-5 h-5 rounded-md flex items-center justify-center shrink-0 mt-0.5 border transition-colors ${
                          isCustomSelected
                            ? 'bg-[#245BDB] border-[#245BDB] text-white'
                            : 'bg-white border-[#DEE0E3] text-[#646A73]'
                        }`}
                      >
                        <Pencil className="w-2.5 h-2.5" />
                      </span>
                      <textarea
                        ref={customInputRef}
                        rows={1}
                        value={customText}
                        onFocus={() => setSelectedOptionKey('CUSTOM')}
                        onChange={(e) => {
                          setSelectedOptionKey('CUSTOM')
                          setCustomText(e.target.value)
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                            e.preventDefault()
                            if (canSubmit) void handleSubmitSelection()
                          }
                        }}
                        placeholder={
                          activeItem.canDirectReply
                            ? t('其他方案：手工输入指令带回 {0} 执行（Enter 发送）…', activeToolMeta?.shortLabel ?? '')
                            : t('其他方案：手工输入指令，复制并唤起 {0}…', activeToolMeta?.shortLabel ?? '')
                        }
                        className="flex-1 bg-transparent text-[12.5px] text-[#1F2329] placeholder:text-[#8F959E] outline-none resize-none leading-snug max-h-[72px]"
                      />
                    </div>
                  )}
                </div>

                {/* Minimal Clean Footer */}
                {isReadySessionCard ? (
                  <div className="pt-1.5 border-t border-[#F2F3F5] space-y-1.5">
                    <div
                      data-ready-close-pills=""
                      className="flex items-center justify-between gap-1.5 flex-wrap"
                    >
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {readyCloseOptions.map((pill) => {
                          const isPrimaryClose =
                            pill.recommended &&
                            (activeItem.analysis?.readyToAccept === true ||
                              (cardOptions.length === 0 && !customText.trim()))
                          return (
                            <button
                              key={pill.action}
                              type="button"
                              disabled={isBusy}
                              title={pill.description}
                              onClick={() => void executeOption(activeItem, pill)}
                              className={`h-[26px] px-2.5 rounded-full text-[11.5px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors ${
                                isPrimaryClose
                                  ? 'bg-[#16A34A] hover:bg-[#15803D] text-white'
                                  : pill.action === 'create_pr'
                                    ? 'bg-[#EEF3FF] hover:bg-[#E0EAFF] text-[#245BDB] border border-[#D4E2FF]'
                                    : 'bg-[#F5F6F7] hover:bg-[#EBEDF0] text-[#1F2329] border border-[#DEE0E3]'
                              }`}
                            >
                              {(pill.action === 'complete' ||
                                pill.action === 'complete_keep_worktree') && (
                                <Check className="w-3 h-3 shrink-0" />
                              )}
                              <span>{pill.label}</span>
                            </button>
                          )
                        })}
                        <button
                          type="button"
                          onClick={() => void handleDismiss(activeItem, false)}
                          className="h-[26px] px-2 rounded-full text-[11.5px] text-[#646A73] hover:text-[#1F2329] hover:bg-[#F2F4F7] cursor-pointer transition-colors"
                        >
                          {t('忽略')}
                        </button>
                      </div>

                      {(chosenOption || customText.trim().length > 0) && (
                        <button
                          type="button"
                          disabled={!canSubmit}
                          onClick={() => void handleSubmitSelection()}
                          className="h-[28px] px-3 rounded-lg bg-[#245BDB] hover:bg-[#1E4EC2] text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors"
                        >
                          {isBusy ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <CornerDownLeft className="w-3 h-3" />
                          )}
                          <span>{primaryCta.label}</span>
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="pt-1.5 border-t border-[#F2F3F5] flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void handleDismiss(activeItem, false)}
                        className="h-[26px] px-2 rounded-md text-[11.5px] text-[#646A73] hover:text-[#1F2329] hover:bg-[#F2F4F7] cursor-pointer transition-colors"
                      >
                        {t('忽略')}
                      </button>
                    </div>

                    <button
                      type="button"
                      disabled={!canSubmit}
                      onClick={() => void handleSubmitSelection()}
                      className={`h-[28px] px-3 rounded-lg text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed transition-colors ${
                        primaryCta.tone === 'green'
                          ? 'bg-[#16A34A] hover:bg-[#15803D]'
                          : 'bg-[#245BDB] hover:bg-[#1E4EC2]'
                      }`}
                    >
                      {isBusy ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : primaryCta.tone === 'green' ? (
                        <Check className="w-3 h-3" />
                      ) : (
                        <CornerDownLeft className="w-3 h-3" />
                      )}
                      <span>{primaryCta.label}</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
