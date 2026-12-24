import type { AppSection } from '../../../shared/types'

export type CalendarPullDecision = 'loading' | 'pending' | 'confirmed' | 'skipped'

export function getAppModalState(input: {
  activeSection: AppSection
  calendarPullDecision: CalendarPullDecision
  isSettingsOpen: boolean
  hasBindModal: boolean
}): {
  isCalendarPullConfirmOpen: boolean
  isAppModalOpen: boolean
} {
  const isCalendarPullConfirmOpen =
    input.activeSection === 'calendar' &&
    input.calendarPullDecision === 'pending' &&
    !input.isSettingsOpen &&
    !input.hasBindModal
  return {
    isCalendarPullConfirmOpen,
    isAppModalOpen: input.isSettingsOpen || input.hasBindModal || isCalendarPullConfirmOpen
  }
}

export interface FocusTrapDocument {
  readonly body: unknown
  readonly documentElement: unknown
  readonly activeElement: unknown
  addEventListener(type: 'keydown', listener: (event: FocusTrapKeyboardEvent) => void): void
  addEventListener(type: 'focusin', listener: (event: FocusTrapFocusEvent) => void): void
  removeEventListener(type: 'keydown', listener: (event: FocusTrapKeyboardEvent) => void): void
  removeEventListener(type: 'focusin', listener: (event: FocusTrapFocusEvent) => void): void
}

export interface FocusableElement {
  readonly isConnected: boolean
  readonly hidden?: boolean | string
  readonly disabled?: boolean
  readonly ownerDocument: FocusTrapDocument | null
  focus(options?: { preventScroll?: boolean }): void
  contains(other: unknown): boolean
  closest(selector: string): unknown
  querySelectorAll(selector: string): ArrayLike<unknown>
  checkVisibility?: () => boolean
}

export interface FocusTrapKeyboardEvent {
  readonly key: string
  readonly shiftKey: boolean
  readonly metaKey: boolean
  readonly ctrlKey: boolean
  readonly altKey: boolean
  readonly defaultPrevented: boolean
  readonly isComposing?: boolean
  preventDefault(): void
  stopPropagation(): void
}

export interface FocusTrapFocusEvent {
  readonly target: unknown
}

const FOCUSABLE_SELECTOR = [
  'button:not([disabled])',
  '[href]',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(', ')

function isFocusableElement(value: unknown): value is FocusableElement {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<FocusableElement>
  return (
    typeof candidate.focus === 'function' &&
    typeof candidate.contains === 'function' &&
    typeof candidate.closest === 'function'
  )
}

function isDisabledControl(el: FocusableElement): boolean {
  return Boolean(el.disabled)
}

function isVisibleElement(el: FocusableElement): boolean {
  if (typeof el.checkVisibility === 'function') {
    return el.checkVisibility()
  }
  return !el.hidden
}

export function getFocusableElements(container: FocusableElement): FocusableElement[] {
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (el): el is FocusableElement =>
      isFocusableElement(el) &&
      !isDisabledControl(el) &&
      !el.closest('[inert]') &&
      !el.closest('[aria-hidden="true"]') &&
      isVisibleElement(el)
  )
}

export function trapDialogTabKey(
  event: Pick<
    FocusTrapKeyboardEvent,
    'key' | 'shiftKey' | 'metaKey' | 'ctrlKey' | 'altKey' | 'defaultPrevented' | 'isComposing' | 'preventDefault'
  >,
  container: FocusableElement,
  activeElement: unknown
): FocusableElement | null {
  if (
    event.key !== 'Tab' ||
    event.defaultPrevented ||
    event.isComposing ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey
  ) {
    return null
  }

  const focusables = getFocusableElements(container)
  event.preventDefault()

  if (focusables.length === 0) {
    container.focus({ preventScroll: true })
    return container
  }

  const currentIndex = isFocusableElement(activeElement) ? focusables.indexOf(activeElement) : -1
  const nextIndex =
    currentIndex === -1
      ? event.shiftKey
        ? focusables.length - 1
        : 0
      : (currentIndex + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length

  const next = focusables[nextIndex]
  next.focus({ preventScroll: true })
  return next
}

function canRestoreFocusTo(
  candidate: unknown,
  dialog?: FocusableElement | null
): candidate is FocusableElement {
  if (!isFocusableElement(candidate)) return false
  if (!candidate.isConnected || isDisabledControl(candidate)) return false
  const doc = candidate.ownerDocument
  if (doc && (candidate === doc.body || candidate === doc.documentElement)) return false
  if (dialog?.contains(candidate)) return false
  return true
}

export function resolveReturnFocusTarget(
  previousFocus: unknown,
  fallback: FocusableElement | null,
  dialog?: FocusableElement | null
): FocusableElement | null {
  if (canRestoreFocusTo(previousFocus, dialog)) return previousFocus
  if (canRestoreFocusTo(fallback, dialog)) return fallback
  return null
}

export interface ModalFocusTrapOptions {
  dialog: FocusableElement
  initialFocus?: FocusableElement | null
  fallbackReturnFocus?: () => FocusableElement | null
  onEscape?: () => void
  doc?: FocusTrapDocument
}

export function attachModalFocusTrap({
  dialog,
  initialFocus = null,
  fallbackReturnFocus,
  onEscape,
  doc = dialog.ownerDocument ?? undefined
}: ModalFocusTrapOptions): () => void {
  if (!doc) return () => {}

  const previousFocus = doc.activeElement
  let cleanedUp = false

  const focusDialogEntry = () => {
    const preferred =
      initialFocus &&
      dialog.contains(initialFocus) &&
      !isDisabledControl(initialFocus) &&
      !initialFocus.closest('[inert]')
        ? initialFocus
        : (getFocusableElements(dialog)[0] ?? dialog)
    preferred.focus({ preventScroll: true })
  }

  focusDialogEntry()

  const handleKeyDown = (event: FocusTrapKeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onEscape?.()
      return
    }
    if (event.key === 'Tab') {
      trapDialogTabKey(event, dialog, doc.activeElement)
    }
  }

  const handleFocusIn = (event: FocusTrapFocusEvent) => {
    const target = event.target
    if (target && !dialog.contains(target)) {
      focusDialogEntry()
    }
  }

  doc.addEventListener('keydown', handleKeyDown)
  doc.addEventListener('focusin', handleFocusIn)

  return () => {
    if (cleanedUp) return
    cleanedUp = true
    doc.removeEventListener('keydown', handleKeyDown)
    doc.removeEventListener('focusin', handleFocusIn)

    const target = resolveReturnFocusTarget(previousFocus, fallbackReturnFocus?.() ?? null, dialog)
    if (!target) return

    if (!target.closest('[inert]')) {
      target.focus({ preventScroll: true })
    } else {
      queueMicrotask(() => {
        if (target.isConnected && !isDisabledControl(target) && !target.closest('[inert]')) {
          target.focus({ preventScroll: true })
        }
      })
    }
  }
}
