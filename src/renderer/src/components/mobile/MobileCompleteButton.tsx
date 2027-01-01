import { Check, Loader2 } from 'lucide-react'

export interface MobileCompleteButtonProps {
  ariaLabel: string
  completed: boolean
  pending: boolean
  disabled: boolean
  onClick: () => void
  dataAttr: 'task' | 'today' | 'subtask'
  dataValue: string
}

export function MobileCompleteButton({
  ariaLabel,
  completed,
  pending,
  disabled,
  onClick,
  dataAttr,
  dataValue
}: MobileCompleteButtonProps) {
  const dataProps =
    dataAttr === 'task'
      ? { 'data-mobile-task-complete': dataValue }
      : dataAttr === 'today'
        ? { 'data-mobile-today-complete': dataValue }
        : { 'data-mobile-subtask-complete': dataValue }

  return (
    <button
      type="button"
      {...dataProps}
      aria-label={ariaLabel}
      aria-pressed={completed}
      aria-busy={pending}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation()
        onClick()
      }}
      className="mobile-complete-btn"
    >
      {pending ? (
        <Loader2 size={16} className="animate-spin text-[var(--brand)]" />
      ) : (
        <span className={'mobile-complete-circle' + (completed ? ' is-done' : '')}>
          <Check size={12} strokeWidth={3} />
        </span>
      )}
    </button>
  )
}
