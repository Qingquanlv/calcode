import { useCallback, useId, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ToggleEvent } from 'react'
import { moveMenuFocus } from '../utils/menu-keyboard'

/** Use the native top layer for mutual dismissal, including inside clipped toolbars. */
export function useToolbarPopover<T extends HTMLElement>(align: 'left' | 'right' = 'left') {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const panel = useRef<T>(null)
  const [open, setOpen] = useState(false)

  useLayoutEffect(() => {
    const button = trigger.current
    const menu = panel.current
    if (!open || !button || !menu) return
    const position = () => {
      const rect = button.getBoundingClientRect()
      const left = align === 'right' ? rect.right - menu.offsetWidth : rect.left
      const top = rect.bottom + 6
      menu.style.left = `${Math.max(8, Math.min(left, innerWidth - menu.offsetWidth - 8))}px`
      menu.style.top = `${Math.max(8, Math.min(top, innerHeight - menu.offsetHeight - 8))}px`
    }
    position()
    const observer = new ResizeObserver(position)
    observer.observe(button)
    observer.observe(menu)
    window.addEventListener('resize', position)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', position)
    }
  }, [open, align])

  function onBlur(event: FocusEvent) {
    const next = event.relatedTarget
    if (next instanceof Node && !trigger.current?.contains(next) && !panel.current?.contains(next)) {
      panel.current?.hidePopover()
    }
  }

  const close = useCallback(() => {
    panel.current?.hidePopover()
    trigger.current?.focus({ preventScroll: true })
  }, [])

  function navigate(event: KeyboardEvent<HTMLElement>, selector = 'button:enabled') {
    moveMenuFocus(event, 'vertical', panel.current, selector)
  }

  return {
    open, navigate, close,
    trigger: { ref: trigger, type: 'button' as const, popoverTarget: id, 'aria-expanded': open, onBlur },
    panel: {
      ref: panel, id, popover: 'auto' as const, onBlur,
      onBeforeToggle: (e: ToggleEvent<T>) => setOpen(e.newState === 'open')
    }
  }
}
