import { useId, useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { CalendarDays } from 'lucide-react'
import { getLanguagePreference, subscribeLanguage, t } from '../../../shared/i18n'
import { attachModalFocusTrap } from '../utils/dialog-focus'

export interface CalendarPullConfirmModalProps {
  isOpen: boolean
  onDecision: (decision: 'confirmed' | 'skipped') => void
  getFallbackFocusElement?: () => HTMLElement | null
}

export function CalendarPullConfirmModal({
  isOpen,
  onDecision,
  getFallbackFocusElement
}: CalendarPullConfirmModalProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const titleId = useId()
  const descriptionId = useId()
  const dialogRef = useRef<HTMLDivElement>(null)
  const skipButtonRef = useRef<HTMLButtonElement>(null)

  const onDecisionRef = useRef(onDecision)
  onDecisionRef.current = onDecision

  const fallbackRef = useRef(getFallbackFocusElement)
  fallbackRef.current = getFallbackFocusElement

  useLayoutEffect(() => {
    if (!isOpen || !dialogRef.current) return
    return attachModalFocusTrap({
      dialog: dialogRef.current,
      initialFocus: skipButtonRef.current,
      fallbackReturnFocus: () => fallbackRef.current?.() ?? null,
      onEscape: () => onDecisionRef.current('skipped')
    })
  }, [isOpen])

  if (!isOpen) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 backdrop-blur-[1px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.preventDefault()
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        className="w-[380px] max-w-[90vw] bg-white rounded-2xl border border-[#DEE0E3] shadow-2xl p-5 space-y-4 outline-none"
      >
        <div className="flex items-start gap-3">
          <div
            aria-hidden="true"
            className="w-9 h-9 rounded-xl bg-[#F0F4FF] text-[#245BDB] flex items-center justify-center shrink-0"
          >
            <CalendarDays className="w-4.5 h-4.5" />
          </div>
          <div className="space-y-1 min-w-0">
            <h3 id={titleId} className="text-[14px] font-semibold text-[#1F2329]">
              {t('是否拉取 macOS 日历？')}
            </h3>
            <p id={descriptionId} className="text-xs text-[#646A73] leading-relaxed">
              {t(
                '当前本地日历为空，确认后将读取您的 macOS 系统日历并缓存展示。如暂不拉取，稍后可随时通过右上角「同步 → Mac 日历 → 当前日历」手动拉取。'
              )}
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            ref={skipButtonRef}
            type="button"
            data-calendar-pull-action="skip"
            onClick={() => onDecision('skipped')}
            className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-[#646A73] bg-[#F5F6F7] hover:bg-[#EBEDF0] transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#245BDB]"
          >
            {t('暂不拉取')}
          </button>
          <button
            type="button"
            data-calendar-pull-action="confirm"
            onClick={() => onDecision('confirmed')}
            className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-white bg-[#245BDB] hover:bg-[#1E4EC2] transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#245BDB]"
          >
            {t('确认拉取')}
          </button>
        </div>
      </div>
    </div>
  )
}
