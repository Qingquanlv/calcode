import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  GitPullRequest,
  Loader2,
  RefreshCw,
  Send,
  Square,
  Upload
} from 'lucide-react'
import { isCodexActiveWriterConflict } from '../../../shared/agents'
import { isSubtaskClosed } from '../../../shared/calendar-events'
import { getLanguagePreference, subscribeLanguage, t } from '../../../shared/i18n'
import type { StopSubtaskResult, SubtaskDeliverySnapshot } from '../../../shared/types'

export interface SubtaskDeliveryBarProps {
  eventId: string
  visible: boolean
  /** Whether the currently opened session matching this subtask is actively answering/streaming. */
  sessionRunning?: boolean
  initialSnapshot?: SubtaskDeliverySnapshot | null
  initialFeedback?: { kind: 'ok' | 'error'; text: string } | null
  onBoardChanged?: () => void
  onCalendarMutated?: () => void
  onRefreshTriage?: () => void
  onToast?: (message: string, type?: 'info' | 'success' | 'error') => void
}

export function formatStopSubtaskFeedback(res: StopSubtaskResult): { kind: 'ok' | 'error'; text: string } {
  if (!res.ok) {
    return { kind: 'error', text: res.error || t('操作失败') }
  }
  if (res.state === 'stopping' || res.confirmed === false) {
    return { kind: 'ok', text: t('已下发停止请求，正在停止中') }
  }
  return { kind: 'ok', text: t('已停止并取消该任务') }
}

export function getSubtaskDeliveryCompletionState(input: {
  snapshot: Pick<SubtaskDeliverySnapshot, 'automation' | 'isRunning' | 'worktree'>
  sessionRunning?: boolean
}) {
  const { snapshot, sessionRunning } = input
  const { automation, worktree } = snapshot
  const isClosed = isSubtaskClosed(automation)
  const isStopping = !isClosed && automation.runState === 'stopping'
  const isRunning =
    !isClosed &&
    Boolean(
      isStopping ||
        snapshot.isRunning ||
        sessionRunning ||
        automation.runState === 'running' ||
        automation.status === 'running' ||
        automation.status === 'preparing'
    )
  const canStop = !isClosed && (isStopping || isRunning || automation.status === 'queued')
  const dirtyFiles = worktree?.dirtyFiles ?? 0
  return {
    isClosed,
    isStopping,
    isRunning,
    canStop,
    dirtyFiles,
    completeBlockedReason: isStopping
      ? t('该任务正在停止中，请等待停止确认后再操作')
      : isRunning
        ? t('回答中，暂不可完成')
        : null
  }
}

export function resolveDeliveryCompleteAction(input: {
  isRunning: boolean
  dirtyFiles: number
}):
  | { kind: 'blocked'; error: string }
  | { kind: 'confirm_dirty' }
  | { kind: 'complete_clean' } {
  if (input.isRunning) {
    return {
      kind: 'blocked',
      error: t('会话仍在运行，请等待回答结束后再操作')
    }
  }
  return input.dirtyFiles > 0 ? { kind: 'confirm_dirty' } : { kind: 'complete_clean' }
}

export const SubtaskDeliveryBar = memo(function SubtaskDeliveryBar({
  eventId,
  visible,
  sessionRunning = false,
  initialSnapshot,
  initialFeedback,
  onBoardChanged,
  onCalendarMutated,
  onRefreshTriage,
  onToast
}: SubtaskDeliveryBarProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const [snapshot, setSnapshot] = useState<SubtaskDeliverySnapshot | null>(initialSnapshot ?? null)
  const [loading, setLoading] = useState(false)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string } | null>(
    initialFeedback ?? null
  )
  const [confirmDirtyClose, setConfirmDirtyClose] = useState(false)

  const requestIdRef = useRef(0)
  const prevSessionRunningRef = useRef(sessionRunning)
  const initialSnapshotProvidedRef = useRef(initialSnapshot !== undefined)
  const initialFeedbackProvidedRef = useRef(initialFeedback !== undefined)

  const loadDelivery = useCallback(async () => {
    if (!eventId) return
    const reqId = ++requestIdRef.current
    setLoading(true)
    try {
      const snap = await window.api.inspectSubtaskDelivery(eventId)
      if (requestIdRef.current === reqId) setSnapshot(snap)
    } catch {
      if (requestIdRef.current === reqId) setSnapshot(null)
    } finally {
      if (requestIdRef.current === reqId) setLoading(false)
    }
  }, [eventId])

  useEffect(() => {
    if (!visible || !eventId) return
    if (initialSnapshotProvidedRef.current) {
      initialSnapshotProvidedRef.current = false
    } else {
      setSnapshot(null)
    }
    if (initialFeedbackProvidedRef.current) {
      initialFeedbackProvidedRef.current = false
    } else {
      setFeedback(null)
    }
    setConfirmDirtyClose(false)
    void loadDelivery()
    const offCal = window.api.onCalendarAutomationUpdated?.((auto) => {
      if (auto.eventId === eventId) void loadDelivery()
    })
    const offAuto = window.api.onAutomationUpdated?.(() => {
      void loadDelivery()
    })
    return () => {
      requestIdRef.current++
      offCal?.()
      offAuto?.()
    }
  }, [visible, eventId, loadDelivery])

  useEffect(() => {
    if (prevSessionRunningRef.current === sessionRunning) return
    prevSessionRunningRef.current = sessionRunning
    if (!visible || !eventId) return
    void loadDelivery()
  }, [visible, eventId, sessionRunning, loadDelivery])

  const deliveryState = snapshot
    ? getSubtaskDeliveryCompletionState({ snapshot, sessionRunning })
    : null

  useEffect(() => {
    if (deliveryState?.isRunning || deliveryState?.isStopping) {
      setConfirmDirtyClose(false)
    }
  }, [deliveryState?.isRunning, deliveryState?.isStopping])

  if (!snapshot || !deliveryState) return null
  const { automation, worktree, pr, repoBinding, remoteSource } = snapshot
  const hasDeliverySurface = Boolean(
    worktree?.branch ||
      automation.worktreeBranch ||
      pr ||
      automation.prNumber ||
      automation.runState ||
      automation.status === 'preparing' ||
      automation.status === 'running'
  )
  if (!hasDeliverySurface) return null

  const { isClosed, isStopping, isRunning, canStop, dirtyFiles, completeBlockedReason } = deliveryState
  const isCancelled = automation.runState === 'cancelled'
  const hasIsolatedWorktree = Boolean(automation.worktreePath)
  const branchLabel = worktree?.branch || automation.worktreeBranch || null
  const aheadCount = worktree?.aheadCount ?? 0
  const prState = pr?.state ?? automation.prState ?? null
  const prNumber = pr?.number ?? automation.prNumber ?? null
  const prUrl = pr?.url ?? automation.prUrl ?? null
  const ciStatus = pr?.ciStatus ?? automation.prCiStatus ?? null

  const runStop = async () => {
    setBusyAction('stop')
    setFeedback(null)
    setConfirmDirtyClose(false)
    try {
      const res = await window.api.stopSubtask({ eventId, reason: 'manual_stop' })
      const nextFeedback = formatStopSubtaskFeedback(res)
      setFeedback(nextFeedback)
      if (res.ok) {
        onToast?.(nextFeedback.text, 'info')
        onCalendarMutated?.()
        onBoardChanged?.()
        onRefreshTriage?.()
      }
      await loadDelivery()
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : t('操作失败') })
    } finally {
      setBusyAction(null)
    }
  }

  const hasPrTarget = Boolean(repoBinding || remoteSource)
  const canSendErrorToAgent = Boolean(
    !isClosed &&
      !isRunning &&
      !isStopping &&
      automation.lastError &&
      !isCodexActiveWriterConflict(automation.lastError) &&
      automation.createdSessionId
  )

  const runSendErrorToAgent = async () => {
    if (!automation.lastError) return
    setBusyAction('send_error')
    setFeedback(null)
    try {
      const prompt = t(
        '请根据以下本地检查或交付报错定位根因并修复，完成后再告知我：\n\n{0}',
        automation.lastError
      )
      const res = await window.api.attachSubtaskFollowup({ eventId, prompt })
      if (!res.ok) {
        setFeedback({ kind: 'error', text: res.error || t('发送失败') })
      } else {
        setFeedback({ kind: 'ok', text: t('已将报错发送给智能体，请在会话中查看修复进度') })
        onCalendarMutated?.()
        onBoardChanged?.()
        onRefreshTriage?.()
      }
      await loadDelivery()
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : t('发送失败') })
    } finally {
      setBusyAction(null)
    }
  }

  const runPublish = async (action: 'verify_delivery' | 'commit_and_push' | 'create_pr') => {
    if (action === 'commit_and_push') {
      const ok = window.confirm(
        t('将在独立 Worktree 分支 {0} 中暂存全部改动并推送到远端，确认继续吗？', branchLabel || '')
      )
      if (!ok) return
    } else if (action === 'create_pr') {
      const ok = window.confirm(
        t('将在独立 Worktree 分支 {0} 上推送并创建远端 PR/MR，确认继续吗？', branchLabel || '')
      )
      if (!ok) return
    }
    setBusyAction(action)
    setFeedback(null)
    try {
      const res = await window.api.publishSubtaskAction({ eventId, action })
      if (!res.ok) {
        setFeedback({ kind: 'error', text: res.error || t('操作失败') })
      } else {
        setFeedback({
          kind: 'ok',
          text:
            action === 'verify_delivery'
              ? t('已刷新 Git 与 PR/CI 交付状态')
              : action === 'commit_and_push'
                ? t('已提交并推送分支 {0}', res.branch || branchLabel || '')
                : res.existed
                  ? t('已关联已有 PR #{0}', res.prNumber ?? '')
                  : t('已创建 PR #{0}', res.prNumber ?? '')
        })
        onCalendarMutated?.()
        onBoardChanged?.()
        onRefreshTriage?.()
      }
      await loadDelivery()
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : t('操作失败') })
    } finally {
      setBusyAction(null)
    }
  }

  const runComplete = async (cleanWorktree: boolean) => {
    if (isStopping || isRunning) {
      setConfirmDirtyClose(false)
      setFeedback({
        kind: 'error',
        text: isStopping
          ? t('该任务正在停止中，请等待停止确认后再操作')
          : t('会话仍在运行，请等待回答结束后再操作')
      })
      return
    }
    setBusyAction('complete')
    setFeedback(null)
    setConfirmDirtyClose(false)
    try {
      const res = await window.api.completeSubtask({
        eventId,
        closedReason: 'manual_accept',
        autoCleanIfClean: cleanWorktree
      })
      if (!res.ok) {
        setFeedback({ kind: 'error', text: res.error || t('关闭任务失败') })
      } else {
        const message = res.worktreeCleaned
          ? t('任务已完成，已清理干净 Worktree 与已合分支')
          : res.worktreePreservedReason || t('任务已标记完成')
        setFeedback({
          kind: 'ok',
          text: message
        })
        onToast?.(message, res.worktreePreservedReason && !res.worktreeCleaned ? 'info' : 'success')
        onCalendarMutated?.()
        onBoardChanged?.()
        onRefreshTriage?.()
      }
      await loadDelivery()
    } catch (err) {
      setFeedback({ kind: 'error', text: err instanceof Error ? err.message : t('关闭任务失败') })
    } finally {
      setBusyAction(null)
    }
  }

  return (
    <section className="bg-[#F8FAFF] border border-[#D6E2FF] rounded-lg p-3 space-y-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5 min-w-0">
          <span className="font-semibold text-[#1F2329] inline-flex items-center gap-1">
            <GitBranch className="w-3.5 h-3.5 text-[#245BDB]" />
            <span>{t('交付状态')}</span>
          </span>
          {isStopping && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[#FFF7ED] text-[#C2410C] border border-[#FED7AA]">
              <Loader2 className="w-2.5 h-2.5 animate-spin" />
              <span>{t('停止中')}</span>
            </span>
          )}
          {!isStopping && isCancelled && (
            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[#F3F4F6] text-[#525866] border border-[#D1D5DB]">
              {t('已取消')}
            </span>
          )}
          {branchLabel && (
            <code className="px-1.5 py-0.5 rounded bg-white border border-[#DEE0E3] text-[11px] text-[#1F2329] max-w-[200px] truncate">
              {branchLabel}
            </code>
          )}
          {worktree?.exists && dirtyFiles > 0 && (
            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[#FFF7ED] text-[#C2410C] border border-[#FED7AA]">
              {t('{0} 处未提交', dirtyFiles)}
            </span>
          )}
          {worktree?.exists && aheadCount > 0 && (
            <span className="px-1.5 py-0.5 rounded-full text-[10px] font-medium bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE]">
              {t('领先 {0} 提交', aheadCount)}
            </span>
          )}
          {prNumber &&
            (prUrl ? (
              <a
                href={prUrl}
                target="_blank"
                rel="noreferrer"
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium border ${
                  prState === 'merged'
                    ? 'bg-[#F3E8FF] text-[#7E22CE] border-[#E9D5FF]'
                    : prState === 'closed'
                      ? 'bg-[#F2F3F5] text-[#646A73] border-[#E5E7EB]'
                      : 'bg-[#ECFDF3] text-[#15803D] border-[#BBF7D0]'
                }`}
              >
                <GitPullRequest className="w-3 h-3" />
                <span>
                  #{prNumber} {prState || 'open'}
                </span>
                <ExternalLink className="w-2.5 h-2.5" />
              </a>
            ) : (
              <span
                className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium border ${
                  prState === 'merged'
                    ? 'bg-[#F3E8FF] text-[#7E22CE] border-[#E9D5FF]'
                    : prState === 'closed'
                      ? 'bg-[#F2F3F5] text-[#646A73] border-[#E5E7EB]'
                      : 'bg-[#ECFDF3] text-[#15803D] border-[#BBF7D0]'
                }`}
              >
                <GitPullRequest className="w-3 h-3" />
                <span>
                  #{prNumber} {prState || 'open'}
                </span>
              </span>
            ))}
          {ciStatus && (
            <span
              className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium border ${
                ciStatus === 'passing'
                  ? 'bg-[#ECFDF3] text-[#15803D] border-[#BBF7D0]'
                  : ciStatus === 'failing'
                    ? 'bg-[#FEF2F2] text-[#B91C1C] border-[#FECACA]'
                    : 'bg-[#FFFBEB] text-[#92400E] border-[#FDE68A]'
              }`}
            >
              CI: {ciStatus}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            disabled={loading || busyAction !== null}
            onClick={() => void runPublish('verify_delivery')}
            className="h-6 px-2 rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[11px] text-[#4E5969] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loading || busyAction === 'verify_delivery' ? 'animate-spin' : ''}`} />
            <span>{t('核验')}</span>
          </button>

          {!isClosed && hasIsolatedWorktree && worktree?.exists && (dirtyFiles > 0 || aheadCount > 0) && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void runPublish('commit_and_push')}
              className="h-6 px-2 rounded border border-[#D6E2FF] bg-white hover:bg-[#EEF3FF] text-[11px] text-[#245BDB] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'commit_and_push' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Upload className="w-3 h-3" />}
              <span>{t('提交推送')}</span>
            </button>
          )}

          {!isClosed && hasIsolatedWorktree && hasPrTarget && !prNumber && branchLabel && (dirtyFiles > 0 || aheadCount > 0) && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void runPublish('create_pr')}
              className="h-6 px-2 rounded border border-[#D6E2FF] bg-white hover:bg-[#EEF3FF] text-[11px] text-[#245BDB] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'create_pr' ? <Loader2 className="w-3 h-3 animate-spin" /> : <GitPullRequest className="w-3 h-3" />}
              <span>{t('创建 PR')}</span>
            </button>
          )}

          {canStop && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void runStop()}
              className="h-6 px-2 rounded border border-[#FECACA] bg-white hover:bg-[#FEF2F2] text-[11px] text-[#B91C1C] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              {busyAction === 'stop' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Square className="w-2.5 h-2.5" />}
              <span>{isStopping ? t('重试停止') : t('停止')}</span>
            </button>
          )}

          {!isClosed && !isStopping && (
            <button
              type="button"
              disabled={busyAction !== null}
              aria-disabled={busyAction !== null || isRunning}
              title={completeBlockedReason ?? undefined}
              onClick={() => {
                const action = resolveDeliveryCompleteAction({ isRunning, dirtyFiles })
                if (action.kind === 'blocked') {
                  setConfirmDirtyClose(false)
                  setFeedback({ kind: 'error', text: action.error })
                  return
                }
                if (action.kind === 'confirm_dirty') {
                  setConfirmDirtyClose(true)
                } else {
                  void runComplete(true)
                }
              }}
              className={`h-6 px-2 rounded text-white text-[11px] font-medium inline-flex items-center gap-1 disabled:opacity-50 ${
                isRunning
                  ? 'bg-[#94A3B8] hover:bg-[#94A3B8] cursor-not-allowed'
                  : 'bg-[#22A06B] hover:bg-[#1B8759] cursor-pointer'
              }`}
            >
              {busyAction === 'complete' ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle2 className="w-3 h-3" />}
              <span>{t('收口完成')}</span>
            </button>
          )}
        </div>
      </div>

      {isStopping && (
        <p className="text-[11px] text-[#C2410C] bg-[#FFF7ED] border border-[#FED7AA] rounded px-2 py-1">
          {t('停止请求已下发，正在等待启动中的智能体会话确认停止；若长时间未结束可点击「重试停止」。')}
        </p>
      )}

      {isRunning && !isStopping && automation.lastError && (
        <div className="flex items-center gap-1.5 text-[11px] text-[#245BDB] bg-[#EFF6FF] border border-[#BFDBFE] rounded px-2 py-1">
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          <span className="truncate">{automation.lastError}</span>
        </div>
      )}

      {!isRunning && !isStopping && automation.lastError && (
        <div className="p-2.5 rounded-md bg-[#FFFBEB] border border-[#FDE68A] text-[#92400E] space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-start gap-1.5 min-w-0">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#D97706]" />
              <pre className="whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed max-h-36 overflow-y-auto">
                {automation.lastError}
              </pre>
            </div>
            {canSendErrorToAgent && (
              <button
                type="button"
                disabled={busyAction !== null}
                onClick={() => void runSendErrorToAgent()}
                className="h-6 px-2 rounded border border-[#F59E0B] bg-white hover:bg-[#FEF3C7] text-[11px] text-[#92400E] font-medium inline-flex items-center gap-1 shrink-0 cursor-pointer disabled:opacity-50"
              >
                {busyAction === 'send_error' ? <Loader2 className="w-3 h-3 animate-spin" /> : <Send className="w-3 h-3" />}
                <span>{t('发报错给智能体修复')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {automation.workerSummary && (
        <p className="text-[11px] text-[#4E5969] leading-relaxed bg-white/80 rounded px-2 py-1.5 border border-[#EBEDF0]">
          {automation.workerSummary}
        </p>
      )}

      {confirmDirtyClose && !isRunning && !isStopping && (
        <div className="p-2.5 rounded-md bg-[#FFFBEB] border border-[#FDE68A] text-[#92400E] space-y-2">
          <div className="flex items-start gap-1.5 text-[11px]">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>
              {t('当前 Worktree 仍有 {0} 处未提交改动。确认标记完成吗？（系统将保留该 Worktree 目录防止丢失改动）', dirtyFiles)}
            </span>
          </div>
          <div className="flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setConfirmDirtyClose(false)}
              className="h-6 px-2 rounded border border-[#FDE68A] bg-white text-[11px] text-[#92400E] cursor-pointer"
            >
              {t('取消')}
            </button>
            <button
              type="button"
              onClick={() => void runComplete(false)}
              className="h-6 px-2.5 rounded bg-[#D97706] text-white text-[11px] font-medium cursor-pointer"
            >
              {t('保留目录并标记完成')}
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <p className={`text-[11px] ${feedback.kind === 'error' ? 'text-[#B91C1C]' : 'text-[#15803D]'}`}>
          {feedback.text}
        </p>
      )}
    </section>
  )
})
