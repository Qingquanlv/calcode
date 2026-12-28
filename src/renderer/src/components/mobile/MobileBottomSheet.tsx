import { useEffect, useEffectEvent, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { t } from '../../../../shared/i18n'

// Share one dismissal order between Android Back and keyboard Escape.
const sheetStack: Array<() => void> = []
export function closeTopMobileSheet() {
  const close = sheetStack.at(-1)
  if (!close) return false
  close()
  return true
}

export interface MobileBottomSheetProps {
  isOpen: boolean
  title?: string
  subtitle?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  maxHeightClass?: string
}

export function MobileBottomSheet({
  isOpen,
  title,
  subtitle,
  onClose,
  children,
  footer,
  maxHeightClass = 'max-h-[89vh]'
}: MobileBottomSheetProps) {
  const dismiss = useEffectEvent(onClose)
  useEffect(() => {
    if (!isOpen) return
    const close = () => dismiss()
    sheetStack.push(close)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && sheetStack.at(-1) === close) {
        e.stopImmediatePropagation()
        close()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      sheetStack.splice(sheetStack.indexOf(close), 1)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [isOpen])

  if (!isOpen) return null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title || t('详情抽屉')}
      className="fixed inset-0 z-[70] flex flex-col justify-end"
    >
      <div className="absolute inset-0 mobile-sheet-mask" onClick={onClose} />
      <div className={`mobile-sheet mobile-sheet-enter relative w-full max-w-2xl mx-auto ${maxHeightClass}`}>
        <div className="sheet-handle" onClick={onClose} />
        {(title || subtitle) && (
          <div className="sheet-titlebar">
            <div className="min-w-0">
              {title && <h2>{title}</h2>}
              {subtitle && <p>{subtitle}</p>}
            </div>
            <button type="button" onClick={onClose} aria-label={t('关闭')}>
              <X size={20} />
            </button>
          </div>
        )}
        <div className="sheet-content mobile-scroll-y">{children}</div>
        {footer && <div className="sheet-footer">{footer}</div>}
      </div>
    </div>
  )
}
