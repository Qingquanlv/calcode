import type { KeyboardEvent } from 'react'

// Navigation never commits a choice by itself. The caller can activate a tab on focus.
export function moveMenuFocus(
  event: KeyboardEvent<HTMLElement>, axis: 'vertical' | 'horizontal',
  popover?: HTMLElement | null, selector = ':scope > button:enabled'
) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  const back = axis === 'vertical' ? 'ArrowUp' : 'ArrowLeft'
  const forward = axis === 'vertical' ? 'ArrowDown' : 'ArrowRight'
  if (![back, forward, 'Home', 'End'].includes(event.key)) return
  const items = Array.from((popover ?? event.currentTarget).querySelectorAll<HTMLButtonElement>(selector))
  const current = items.indexOf(event.target as HTMLButtonElement)
  if (!items.length || (current < 0 && !popover)) return
  event.preventDefault()
  event.stopPropagation()
  if (popover && !popover.matches(':popover-open')) popover.showPopover()
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
    : event.key === forward ? (current + 1) % items.length : current <= 0 ? items.length - 1 : current - 1
  items[index].focus()
  return items[index]
}
