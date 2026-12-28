import { useEffect, useRef, useState } from 'react'
import { t } from '../../../../shared/i18n'
import type { HomeActionCard } from './MobileHomeView'

// A reply or an automation run cannot be recalled after the desktop receives it.
// Keep the short undo window in the shell so opening a different tab doesn't submit early.
type Pending = {
  card: HomeActionCard
  message: string
  hostId: string | null
  run: () => Promise<boolean>
  resolve: (ok: boolean) => void
}

export function sameDecision(before: HomeActionCard, after: HomeActionCard) {
  return (
    before.id === after.id &&
    before.bucket === after.bucket &&
    before.eventId === after.eventId &&
    before.canRetry === after.canRetry &&
    before.row?.taskKey === after.row?.taskKey &&
    before.row?.sessionId === after.row?.sessionId &&
    before.row?.lastMessageTs === after.row?.lastMessageTs &&
    before.triage?.sessionId === after.triage?.sessionId &&
    before.triage?.lastMessageTs === after.triage?.lastMessageTs &&
    before.triage?.canDirectReply === after.triage?.canDirectReply &&
    before.snippet === after.snippet
  )
}

export function useHomeAction(
  cards: HomeActionCard[],
  hostId: string | null,
  canOperate: boolean,
  notify: (text: string) => void
) {
  const [pending, setPending] = useState<Pending | null>(null)
  const [sending, setSending] = useState(false)
  const current = useRef<Pending | null>(null)

  function cancel(message: string) {
    const action = current.current
    if (!action) return
    current.current = null
    setPending(null)
    action.resolve(false)
    notify(message)
  }

  useEffect(() => {
    if (
      pending &&
      (!canOperate || pending.hostId !== hostId || !cards.some((card) => sameDecision(pending.card, card)))
    ) {
      cancel(t('连接或任务状态已变化，操作已取消'))
    }
  }, [pending, cards, hostId, canOperate])

  useEffect(() => {
    if (!pending) return
    const timer = setTimeout(async () => {
      if (pending !== current.current) return
      current.current = null
      setPending(null)
      setSending(true)
      try {
        pending.resolve(await pending.run())
      } catch (error) {
        notify(error instanceof Error ? error.message : t('操作失败'))
        pending.resolve(false)
      } finally {
        setSending(false)
      }
    }, 3800)
    return () => clearTimeout(timer)
  }, [pending])

  function defer(card: HomeActionCard, message: string, run: Pending['run']) {
    if (current.current || sending || !canOperate) return Promise.resolve(false)
    return new Promise<boolean>((resolve) => {
      current.current = { card, message, hostId, run, resolve }
      setPending(current.current)
    })
  }
  return { defer, pending, busy: sending || !!pending, undo: () => cancel(t('已撤销')) }
}
