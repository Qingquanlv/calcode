import { ChevronLeft, ChevronRight } from 'lucide-react'
import { t } from '../../../shared/i18n'

export interface PaginationBarProps {
  page: number
  totalPages: number
  total: number
  canPrev: boolean
  canNext: boolean
  loading?: boolean
  onPrev: () => void
  onNext: () => void
  scope: string
  className?: string
}

export function PaginationBar({
  page,
  totalPages,
  total,
  canPrev,
  canNext,
  loading = false,
  onPrev,
  onNext,
  scope,
  className = 'pt-1.5 mt-0.5 px-1.5 border-t border-[#EBEDF0]'
}: PaginationBarProps) {
  if (total <= 0) return null

  return (
    <div
      data-pagination-bar={scope}
      className={`flex items-center justify-between gap-2 text-[11px] select-none ${className}`}
    >
      <span className="text-[#8F959E] tabular-nums">{t('共 {0} 条', total)}</span>
      <div className="flex items-center gap-1">
        <button
          type="button"
          data-pagination-prev={scope}
          disabled={!canPrev || loading}
          onClick={onPrev}
          className="h-[22px] px-1.5 rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#4E5969] inline-flex items-center gap-0.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          <ChevronLeft className="size-3 shrink-0" />
          <span>{t('上一页')}</span>
        </button>
        <span
          data-pagination-status={scope}
          className="px-1.5 text-[#4E5969] font-medium tabular-nums"
        >
          {page} / {totalPages}
        </span>
        <button
          type="button"
          data-pagination-next={scope}
          disabled={!canNext || loading}
          onClick={onNext}
          className="h-[22px] px-1.5 rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#4E5969] inline-flex items-center gap-0.5 cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          <span>{t('下一页')}</span>
          <ChevronRight className="size-3 shrink-0" />
        </button>
      </div>
    </div>
  )
}
