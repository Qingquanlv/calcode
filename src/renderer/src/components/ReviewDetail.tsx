import { AlertTriangle, Clock3, ExternalLink, GitBranch, MessageSquare } from 'lucide-react'
import { t } from '../../../shared/i18n'
import {
  estimateHumanReviewRange,
  reviewReason,
  type ReviewEntry
} from '../../../shared/workbench'

export interface ReviewDetailProps {
  entry: ReviewEntry
  question?: string | null
  detailText?: string | null
  affectedTitles?: readonly string[]
  busy?: boolean
  staleNotice?: string | null
  errorNotice?: string | null
  onOpenSource?: () => void
  onOpenSideChat?: () => void
  onSnooze?: () => void
}

export function ReviewDetail({
  entry,
  question,
  detailText,
  affectedTitles = [],
  busy = false,
  staleNotice,
  errorNotice,
  onOpenSource,
  onOpenSideChat,
  onSnooze
}: ReviewDetailProps) {
  const estimate = estimateHumanReviewRange({
    kind: entry.chat?.reason === 'plan'
      ? 'plan_draft'
      : entry.item && ['ready_review', 'answered'].includes(entry.item.category)
        ? 'code_review'
        : 'question'
  })

  return (
    <section
      data-review-detail={entry.key}
      aria-busy={busy}
      className="rounded-xl border border-[#DCE3F1] bg-white shadow-2xs overflow-hidden text-xs"
    >
      <div className="px-3 py-2 bg-[#F6F8FC] border-b border-[#EAEEF5] flex items-center gap-2">
        <span className="font-medium text-amber-700 shrink-0">{reviewReason(entry)}</span>
        <span className="truncate font-semibold text-[#1F2329] flex-1" title={entry.title}>
          {entry.title}
        </span>
        <span
          className="inline-flex items-center gap-1 shrink-0 text-[11px] text-violet-700 tabular-nums"
          title={estimate.basis}
        >
          <Clock3 className="size-3" />
          {estimate.minMinutes}–{estimate.maxMinutes}m
        </span>
      </div>

      <div className="p-3 space-y-2">
        {question && <h3 className="text-[13px] font-semibold text-[#1F2329] leading-snug">{question}</h3>}
        {detailText && (
          <p className="text-text-secondary whitespace-pre-wrap break-words leading-relaxed">{detailText}</p>
        )}
        {affectedTitles.length > 0 && (
          <div className="rounded-lg bg-amber-50/80 border border-amber-200 px-2.5 py-1.5 text-[11px] text-amber-900">
            {t('解除 {0} 项下游阻塞：{1}', affectedTitles.length, affectedTitles.join('、'))}
          </div>
        )}
        {staleNotice && (
          <div role="alert" className="rounded-lg bg-amber-50 border border-amber-300 px-2.5 py-1.5 text-[11px] text-amber-900 flex items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span>{staleNotice}</span>
          </div>
        )}
        {errorNotice && (
          <div role="alert" className="rounded-lg bg-red-50 border border-red-200 px-2.5 py-1.5 text-[11px] text-red-700">
            {errorNotice}
          </div>
        )}
      </div>

      {(onOpenSource || onOpenSideChat || onSnooze) && (
        <div className="px-3 py-2 bg-[#FAFBFD] border-t border-[#EAEEF5] flex items-center gap-2">
          {onOpenSource && (
            <button
              type="button"
              disabled={busy}
              onClick={onOpenSource}
              className="inline-flex items-center gap-1 text-[11px] text-primary hover:underline cursor-pointer disabled:opacity-50"
            >
              <ExternalLink className="size-3" />
              {t('查看原会话')}
            </button>
          )}
          {onOpenSideChat && (
            <button
              type="button"
              disabled={busy}
              onClick={onOpenSideChat}
              className="inline-flex items-center gap-1 text-[11px] text-[#4E5969] hover:text-primary cursor-pointer disabled:opacity-50"
            >
              <GitBranch className="size-3" />
              {t('发起侧聊')}
            </button>
          )}
          {onSnooze && (
            <button
              type="button"
              disabled={busy}
              onClick={onSnooze}
              className="ml-auto inline-flex items-center gap-1 text-[11px] text-[#646A73] hover:text-[#1F2329] cursor-pointer disabled:opacity-50"
            >
              <MessageSquare className="size-3" />
              {t('稍后处理')}
            </button>
          )}
        </div>
      )}
    </section>
  )
}
