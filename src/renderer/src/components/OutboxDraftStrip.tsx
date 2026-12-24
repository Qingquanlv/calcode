import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Loader2, MessageSquareReply, Send, ShieldAlert, Trash2 } from 'lucide-react'
import { t } from '../../../shared/i18n'
import { evaluateOutboxSendPolicy, outboxTargetLabel } from '../../../shared/outbox-policy'
import type {
  AutomationOutboxActionResult,
  AutomationOutboxRecord,
  AutomationOutboxReviewItem,
  GithubTriggerBinding
} from '../../../shared/types'
import type { AutomationToast } from './useAutomation'

export interface OutboxDraftStripProps {
  items: AutomationOutboxReviewItem[]
  bindings?: GithubTriggerBinding[]
  initialPage?: number | null
  initialConfirmWithdrawId?: string | null
  onUpdated: () => void
  onToast: AutomationToast
}

const PREVIEW_SIZE = 5
const PAGE_SIZE = 10

const PURPOSE_LABEL: Record<AutomationOutboxRecord['purpose'], () => string> = {
  acknowledgement: () => t('接单确认'),
  attention: () => t('需人工决策'),
  result: () => t('交付结果')
}

function outboxFeedback(item: AutomationOutboxRecord, message: string): string {
  return item.provider === 'gitlab' ? `${outboxTargetLabel(item)} · ${message}` : message
}

function buildOutboxWithdrawConfirmation(item: AutomationOutboxRecord): string {
  if (item.status === 'pending') {
    return t('确认撤回发往 {0} 的排队回评？撤回后将不再发送。', outboxTargetLabel(item))
  }
  return t(
    '确认撤回发往 {0} 的外部回评草稿？撤回后草稿将移出待审列表，且不可再编辑。',
    outboxTargetLabel(item)
  )
}

export async function executeOutboxApprove(
  item: AutomationOutboxRecord,
  options: {
    body?: string
    bindings?: readonly GithubTriggerBinding[]
    approve: (input: { id: string; body?: string }) => Promise<AutomationOutboxActionResult>
    onToast: AutomationToast
    onUpdated: () => void
  }
): Promise<boolean> {
  const policy = evaluateOutboxSendPolicy(item, options.bindings ?? [])
  if (!policy.allowed) {
    options.onToast(outboxFeedback(item, policy.reason), 'error')
    return false
  }
  try {
    const res = await options.approve(
      options.body === undefined ? { id: item.id } : { id: item.id, body: options.body }
    )
    const sent = res.ok && res.item?.status === 'sent'
    if (sent) {
      options.onToast(t('已发出外部回评到 {0}', outboxTargetLabel(item)), 'success')
    } else if (res.errorCode === 'ORDER_BLOCKED' || (res.ok && res.item?.status === 'pending')) {
      options.onToast(outboxFeedback(item, t('回评已排队，正在等待前序回评处理完成')), 'info')
    } else {
      options.onToast(outboxFeedback(item, res.error || t('发送外部回评失败')), 'error')
    }
    options.onUpdated()
    return sent
  } catch (err) {
    options.onToast(outboxFeedback(item, err instanceof Error ? err.message : t('发送外部回评失败')), 'error')
    return false
  }
}

export async function executeOutboxWithdraw(
  item: AutomationOutboxRecord,
  options: {
    confirmed: boolean
    withdraw: (id: string) => Promise<AutomationOutboxActionResult>
    onToast: AutomationToast
    onUpdated: () => void
  }
): Promise<boolean> {
  if (!options.confirmed) return false
  try {
    const res = await options.withdraw(item.id)
    if (!res.ok) {
      options.onToast(outboxFeedback(item, res.error || t('撤回回评失败')), 'error')
      return false
    }
    options.onToast(outboxFeedback(item, t('已撤回该条外部回评')), 'info')
    options.onUpdated()
    return true
  } catch (err) {
    options.onToast(outboxFeedback(item, err instanceof Error ? err.message : t('撤回回评失败')), 'error')
    return false
  }
}

export function OutboxDraftStrip({
  items,
  bindings = [],
  initialPage = null,
  initialConfirmWithdrawId = null,
  onUpdated,
  onToast
}: OutboxDraftStripProps) {
  const { actionable, positions, waiting, queuedCount } = useMemo(() => {
    // Preserve SQLite's insertion order for replies created in the same millisecond.
    const actionable = items
      .filter(item => item.status === 'draft' || item.status === 'failed' || item.status === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt)
    return {
      actionable,
      positions: new Map(actionable.map((item, index) => [item.id, index])),
      waiting: actionable.filter(item => item.blockedPendingCount),
      queuedCount: actionable.filter(item => item.status === 'pending').length
    }
  }, [items])
  const [draftBodies, setDraftBodies] = useState<Record<string, string>>({})
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set())
  const [confirmingWithdrawId, setConfirmingWithdrawId] = useState<string | null>(
    initialConfirmWithdrawId
  )
  const strip = useRef<HTMLElement>(null)
  const targetCard = useRef<HTMLDivElement>(null)
  const [targetId, setTargetId] = useState<string | null>(null)
  const [page, setPage] = useState(initialPage)
  const pageCount = Math.max(1, Math.ceil(actionable.length / PAGE_SIZE))
  const currentPage = Math.max(1, Math.min(page ?? 1, pageCount))
  const start = (currentPage - 1) * PAGE_SIZE
  const visibleItems = actionable.slice(start, start + (page === null ? PREVIEW_SIZE : PAGE_SIZE))

  // Stay on the surviving page if the last item was removed and new replies arrive later.
  if (page !== null && page !== currentPage) setPage(currentPage)

  useLayoutEffect(() => {
    if (targetId === null) return
    targetCard.current?.focus({ preventScroll: true })
    targetCard.current?.scrollIntoView({ block: 'center' })
    setTargetId(null)
  }, [targetId])

  if (actionable.length === 0) return null

  const setItemBusy = (id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev)
      if (busy) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const handleApprove = async (item: AutomationOutboxRecord) => {
    if (confirmingWithdrawId === item.id) setConfirmingWithdrawId(null)
    setItemBusy(item.id, true)
    try {
      const editedBody = draftBodies[item.id] ?? item.body
      const ok = await executeOutboxApprove(item, {
        body: editedBody,
        bindings,
        approve: (input) => window.api.approveOutboxItem(input),
        onToast,
        onUpdated
      })
      if (ok) {
        setDraftBodies((prev) => {
          if (!(item.id in prev)) return prev
          const next = { ...prev }
          delete next[item.id]
          return next
        })
      }
    } finally {
      setItemBusy(item.id, false)
    }
  }

  const handleConfirmWithdraw = async (item: AutomationOutboxRecord) => {
    setItemBusy(item.id, true)
    try {
      const ok = await executeOutboxWithdraw(item, {
        confirmed: true,
        withdraw: (id) => window.api.withdrawOutboxItem(id),
        onToast,
        onUpdated
      })
      if (ok) {
        setConfirmingWithdrawId((prev) => (prev === item.id ? null : prev))
        setDraftBodies((prev) => {
          if (!(item.id in prev)) return prev
          const next = { ...prev }
          delete next[item.id]
          return next
        })
      }
    } finally {
      setItemBusy(item.id, false)
    }
  }

  const changePage = (next: number | null) => {
    setConfirmingWithdrawId(null)
    setPage(next)
    strip.current?.focus({ preventScroll: true })
    strip.current?.scrollIntoView({ block: 'start' })
  }

  const blockerLink = (id: string) => {
    const index = positions.get(id)
    if (index === undefined) return null
    const draft = actionable[index]
    return (
      <button
        type="button"
        onClick={() => {
          setConfirmingWithdrawId(null)
          if (page !== null || index >= PREVIEW_SIZE) setPage(Math.floor(index / PAGE_SIZE) + 1)
          setTargetId(id)
        }}
        className="text-[#245BDB] underline cursor-pointer"
      >
        {t('定位前序草稿（{0}，第 {1} 条）', outboxTargetLabel(draft), index + 1)}
      </button>
    )
  }

  return (
    <section ref={strip} tabIndex={-1} className="rounded-xl bg-[#F8FAFF] border border-[#D6E2FF] p-3.5 space-y-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-semibold text-[#1F2329]">
          <MessageSquareReply className="w-4 h-4 text-[#245BDB]" />
          <span>{t('待审核 / 重试外部回评（{0}）', actionable.length - queuedCount)}</span>
          {queuedCount > 0 && <span className="text-[#92400E]">{t('排队中 {0}', queuedCount)}</span>}
        </div>
        <span className="text-[11px] text-[#646A73]">
          {queuedCount > 0 ? t('排队中的回评可查看或撤回') : t('支持编辑正文后发送，或经确认后撤回')}
        </span>
      </div>

      {waiting.map(draft => (
        <div key={draft.id} className="flex flex-wrap items-center gap-2 text-[11px] text-[#92400E]">
          {t('有 {0} 条排队回评等待此草稿处理', draft.blockedPendingCount)}
          {blockerLink(draft.id)}
        </div>
      ))}

      <div className="space-y-2">
        {visibleItems.map((item) => {
          const target = outboxTargetLabel(item)
          const queued = item.status === 'pending'
          const bodyValue = queued ? item.body : draftBodies[item.id] ?? item.body
          const busy = busyIds.has(item.id)
          const policy = evaluateOutboxSendPolicy(item, bindings)
          const sendBlocked = !policy.allowed
          const sendDisabled = busy || !bodyValue.trim() || sendBlocked
          const confirmingWithdraw = confirmingWithdrawId === item.id

          return (
            <div
              key={item.id}
              ref={targetId === item.id ? targetCard : undefined}
              tabIndex={-1}
              className="rounded-lg bg-white border border-[#E5E7EB] p-2.5 space-y-2 focus:ring-2 focus:ring-[#3370FF]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="px-1.5 py-0.5 rounded bg-[#EEF3FF] text-[#245BDB] font-medium">
                    {PURPOSE_LABEL[item.purpose]()}
                  </span>
                  <span className="font-medium text-[#1F2329] truncate" title={target}>
                    {target}
                  </span>
                  {item.status === 'failed' && (
                    <span className="px-1.5 py-0.5 rounded bg-[#FEF2F2] text-[#B91C1C]">
                      {t('发送失败')}
                    </span>
                  )}
                  {queued && (
                    <span className="px-1.5 py-0.5 rounded bg-[#FFFBEB] text-[#92400E] shrink-0">
                      {t('排队中')}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      setConfirmingWithdrawId((prev) => (prev === item.id ? null : item.id))
                    }
                    className="h-6 px-2 rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#646A73] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>{t('撤回')}</span>
                  </button>
                  {!queued && (
                    <button
                      type="button"
                      disabled={sendDisabled}
                      aria-disabled={sendDisabled}
                      title={sendBlocked ? policy.reason : undefined}
                      onClick={() => void handleApprove(item)}
                      className="h-6 px-2.5 rounded bg-[#245BDB] hover:bg-[#3370FF] text-white font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Send className="w-3 h-3" />}
                      <span>{item.status === 'failed' ? t('重试发送') : t('审核发送')}</span>
                    </button>
                  )}
                </div>
              </div>

              {(queued || item.blockedByDraftId) && (
                <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#92400E]">
                  {queued ? t('回评已排队，正在等待前序回评处理完成') : t('审核后需等待前序草稿处理才能发送')}
                  {item.blockedByDraftId && blockerLink(item.blockedByDraftId)}
                </div>
              )}

              {sendBlocked && (
                <div
                  role="status"
                  className="flex items-start gap-1.5 rounded-md bg-[#FFFBEB] border border-[#FDE68A] px-2.5 py-1.5 text-[11px] text-[#92400E]"
                >
                  <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#D97706]" />
                  <span>{policy.reason}</span>
                </div>
              )}

              <textarea
                rows={2}
                value={bodyValue}
                readOnly={queued}
                disabled={busy}
                onChange={(e) =>
                  setDraftBodies((prev) => ({ ...prev, [item.id]: e.target.value }))
                }
                className="w-full px-2.5 py-1.5 rounded-md border border-[#DEE0E3] text-xs text-[#1F2329] outline-none focus:border-[#3370FF] read-only:bg-[#F8FAFF] resize-y"
              />

              {confirmingWithdraw && (
                <div
                  role="alertdialog"
                  className="rounded-md bg-[#FEF2F2] border border-[#FECACA] p-2.5 space-y-2 text-[#991B1B]"
                >
                  <div className="flex items-start gap-1.5 text-[11px]">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#DC2626]" />
                    <span>{buildOutboxWithdrawConfirmation(item)}</span>
                  </div>
                  <div className="flex items-center justify-end gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirmingWithdrawId(null)}
                      className="h-6 px-2 rounded border border-[#FECACA] bg-white hover:bg-[#FEF2F2] text-[11px] text-[#991B1B] cursor-pointer disabled:opacity-50"
                    >
                      {t('取消')}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleConfirmWithdraw(item)}
                      className="h-6 px-2.5 rounded bg-[#DC2626] hover:bg-[#B91C1C] text-white text-[11px] font-medium cursor-pointer disabled:opacity-50"
                    >
                      {t('确认撤回')}
                    </button>
                  </div>
                </div>
              )}

              {item.lastError && (
                <p className="text-[11px] text-[#B91C1C]">{item.lastError}</p>
              )}
            </div>
          )
        })}
      </div>
      {actionable.length > PREVIEW_SIZE && (
        <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-[#245BDB]">
          <button
            type="button"
            aria-expanded={page !== null}
            onClick={() => changePage(page === null ? 1 : null)}
            className="hover:underline cursor-pointer"
          >
            {page === null ? t('查看全部 {0} 条', actionable.length) : t('收起')}
          </button>
          {page !== null && pageCount > 1 && (
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={currentPage === 1}
                onClick={() => changePage(currentPage - 1)}
                className="enabled:hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-default"
              >
                {t('上一页')}
              </button>
              <span aria-live="polite" className="text-[#646A73] tabular-nums">
                {t('第 {0} / {1} 页', currentPage, pageCount)}
              </span>
              <button
                type="button"
                disabled={currentPage === pageCount}
                onClick={() => changePage(currentPage + 1)}
                className="enabled:hover:underline cursor-pointer disabled:opacity-50 disabled:cursor-default"
              >
                {t('下一页')}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
