import { CircleHelp } from 'lucide-react'
import { t } from '../../../shared/i18n'

export const COST_ESTIMATE_TIP_KEY = '按工具融合单价估算，非账单精确值' as const

export type CostEstimateTipPlacement = 'top-end' | 'bottom-start' | 'bottom-end' | 'bottom-center'

const PLACEMENT_CLASSES: Record<CostEstimateTipPlacement, string> = {
  'top-end': 'bottom-full right-0 mb-1.5',
  'bottom-start': 'top-full left-0 mt-1.5',
  'bottom-end': 'top-full right-0 mt-1.5',
  'bottom-center': 'top-full left-1/2 -translate-x-1/2 mt-1.5'
}

export interface CostEstimateTipProps {
  /**
   * Use non-interactive `<span>` when nested inside a `<button>` (e.g. KPI card trigger)
   * to avoid invalid nested interactive elements while keeping hover infotip support.
   */
  inline?: boolean
  placement?: CostEstimateTipPlacement
  className?: string
}

export function CostEstimateTip({
  inline = false,
  placement = 'top-end',
  className = ''
}: CostEstimateTipProps) {
  const tipText = t(COST_ESTIMATE_TIP_KEY)
  const iconClass = 'size-3.5 shrink-0'
  const triggerClass =
    'inline-flex items-center justify-center align-middle text-[#8F959E] hover:text-[#245BDB] transition-colors cursor-help'
  const tooltipClass = `pointer-events-none absolute ${PLACEMENT_CLASSES[placement]} z-30 w-max ${inline ? 'max-w-[164px]' : 'max-w-[220px]'} rounded-md bg-[#1F2329] px-2 py-1 text-[11px] font-normal leading-snug text-white shadow-md whitespace-normal text-left opacity-0 invisible group-hover/cost-tip:opacity-100 group-hover/cost-tip:visible group-focus-within/cost-tip:opacity-100 group-focus-within/cost-tip:visible transition-opacity duration-150`

  return (
    <span className={`group/cost-tip relative inline-flex items-center align-middle ${className}`}>
      {inline ? (
        <span
          title={tipText}
          aria-label={tipText}
          data-cost-estimate-tip="true"
          className={triggerClass}
        >
          <CircleHelp className={iconClass} aria-hidden="true" />
        </span>
      ) : (
        <button
          type="button"
          title={tipText}
          aria-label={tipText}
          data-cost-estimate-tip="true"
          onClick={(e) => e.stopPropagation()}
          className={`${triggerClass} rounded-full focus-visible:outline-2 focus-visible:outline-[#245BDB] focus-visible:outline-offset-1`}
        >
          <CircleHelp className={iconClass} aria-hidden="true" />
        </button>
      )}
      <span role="tooltip" className={tooltipClass}>
        {tipText}
      </span>
    </span>
  )
}
