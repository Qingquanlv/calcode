import { useEffect, useRef, type RefObject } from 'react'
import type { CalendarEventItem } from '../../../shared/types'
import type { CalendarViewMode } from '../utils/calendar-range'
import type { CalendarTimeAdjustment } from '../utils/calendar-shortcuts'

export interface UseCalendarKeyboardOptions {
  disabled: boolean
  calendarRef: RefObject<HTMLDivElement | null>
  searchInputRef: RefObject<HTMLInputElement | null>
  activeDragCleanupRef: RefObject<(() => void) | null>
  filteredEventsCount: number
  clipboardEventsCount: number
  hasLastClickedSlot: boolean
  getSelectedEvent: () => CalendarEventItem | null
  getSelectedEvents: () => CalendarEventItem[]
  onSwitchView: (next: CalendarViewMode) => void
  onGoToToday: () => void
  onOpenNewEvent: () => void
  onEditEvent: (event: CalendarEventItem) => void
  onNavigate: (direction: -1 | 1) => void
  onPullFromMac: () => void
  onPushToMac: () => void
  onUndo: () => void
  onRedo: () => void
  onCopyEvents: (targets: CalendarEventItem[]) => void
  onRemoveEvents: (targets: CalendarEventItem[], cut?: boolean) => void
  onPasteEvents: () => void
  onDuplicateEvents: (targets: CalendarEventItem[]) => void
  onAdjustSelectedEvents: (targets: CalendarEventItem[], adjustment: CalendarTimeAdjustment) => void
  onSelectAllVisibleEvents: () => void
  onSelectAdjacentEvent: (direction: 1 | -1) => void
  onClearSelection: () => void
}

function isEditableTarget(el: EventTarget | null): boolean {
  const node = el instanceof HTMLElement ? el : null
  return Boolean(
    node &&
      (node.tagName === 'INPUT' ||
        node.tagName === 'TEXTAREA' ||
        node.tagName === 'SELECT' ||
        node.isContentEditable)
  )
}

function hasTextSelection(): boolean {
  const sel = window.getSelection?.()
  return Boolean(sel && sel.toString().trim().length > 0)
}

export function useCalendarKeyboard(options: UseCalendarKeyboardOptions): void {
  const optionsRef = useRef(options)
  optionsRef.current = options

  useEffect(() => {
    if (options.disabled) return

    const outsideCalendar = (target: EventTarget | null) => {
      const { activeDragCleanupRef, calendarRef } = optionsRef.current
      return (
        activeDragCleanupRef.current !== null ||
        calendarRef.current?.querySelector(':popover-open') ||
        (target instanceof Element &&
          target !== document.body &&
          !calendarRef.current?.contains(target))
      )
    }

    const onMenuUndo = () => {
      if (outsideCalendar(document.activeElement) || isEditableTarget(document.activeElement)) return
      optionsRef.current.onUndo()
    }
    const onMenuRedo = () => {
      if (outsideCalendar(document.activeElement) || isEditableTarget(document.activeElement)) return
      optionsRef.current.onRedo()
    }

    const onNativeCopy = (e: ClipboardEvent) => {
      if (e.defaultPrevented || outsideCalendar(e.target) || isEditableTarget(e.target) || hasTextSelection()) return
      const targets = optionsRef.current.getSelectedEvents()
      if (targets.length === 0) return
      e.preventDefault()
      optionsRef.current.onCopyEvents(targets)
    }

    const onNativeCut = (e: ClipboardEvent) => {
      if (e.defaultPrevented || outsideCalendar(e.target) || isEditableTarget(e.target) || hasTextSelection()) return
      const targets = optionsRef.current.getSelectedEvents()
      if (targets.length === 0) return
      e.preventDefault()
      optionsRef.current.onRemoveEvents(targets, true)
    }

    const onNativePaste = (e: ClipboardEvent) => {
      if (
        e.defaultPrevented ||
        outsideCalendar(e.target) ||
        isEditableTarget(e.target) ||
        optionsRef.current.clipboardEventsCount === 0
      ) {
        return
      }
      e.preventDefault()
      optionsRef.current.onPasteEvents()
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || outsideCalendar(e.target)) return
      if (isEditableTarget(e.target)) return

      const current = optionsRef.current
      const mod = e.metaKey || e.ctrlKey
      const key = e.key.toLowerCase()
      const selectedEvent = current.getSelectedEvent()
      if (hasTextSelection() && (key === 'c' || key === 'x' || key === 'delete' || key === 'backspace')) return
      if (e.repeat && ['x', 'v', 'd', 'delete', 'backspace', 'enter'].includes(key)) {
        e.preventDefault()
        return
      }

      // Undo / Redo (Cmd+Z / Ctrl+Z / Shift+Cmd+Z / Ctrl+Shift+Z / Ctrl+Y)
      if (mod && key === 'z') {
        e.preventDefault()
        if (e.shiftKey) {
          current.onRedo()
        } else {
          current.onUndo()
        }
        return
      }
      if (mod && key === 'y') {
        e.preventDefault()
        current.onRedo()
        return
      }

      // View switching: Cmd+1 (Day) / Cmd+2 (Week) / Cmd+3 (Month)
      if (mod && !e.shiftKey && !e.altKey) {
        if (key === '1' || key === '2' || key === '3') {
          e.preventDefault()
          current.onSwitchView(key === '1' ? 'day' : key === '2' ? 'week' : 'month')
          return
        }
        if (key === 't') {
          e.preventDefault()
          current.onGoToToday()
          return
        }
        if (key === 'n') {
          e.preventDefault()
          current.onOpenNewEvent()
          return
        }
        if (key === 'f') {
          e.preventDefault()
          current.searchInputRef.current?.focus()
          current.searchInputRef.current?.select()
          return
        }
        if (key === 'r') {
          e.preventDefault()
          current.onPullFromMac()
          return
        }
        if (key === 's') {
          e.preventDefault()
          current.onPushToMac()
          return
        }
        if (key === 'a') {
          e.preventDefault()
          current.onSelectAllVisibleEvents()
          return
        }
        if ((key === 'e' || key === 'i') && selectedEvent) {
          e.preventDefault()
          current.onEditEvent(selectedEvent)
          return
        }
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          current.onNavigate(-1)
          return
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault()
          current.onNavigate(1)
          return
        }
      }

      // Clipboard & duplicate (supports single or multi-select)
      const selectedEvents = current.getSelectedEvents()
      if (mod && key === 'c' && selectedEvents.length > 0) {
        e.preventDefault()
        current.onCopyEvents(selectedEvents)
        return
      }
      if (mod && key === 'x' && selectedEvents.length > 0) {
        e.preventDefault()
        current.onRemoveEvents(selectedEvents, true)
        return
      }
      if (mod && key === 'v' && current.clipboardEventsCount > 0) {
        e.preventDefault()
        current.onPasteEvents()
        return
      }
      if (mod && key === 'd' && selectedEvents.length > 0) {
        e.preventDefault()
        current.onDuplicateEvents(selectedEvents)
        return
      }

      // Option + Shift + Up/Down: adjust duration (±15m) on selected event(s)
      if (e.altKey && e.shiftKey && !mod && selectedEvents.length > 0) {
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          current.onAdjustSelectedEvents(selectedEvents, { kind: 'resize', deltaMinutes: -15 })
          return
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          current.onAdjustSelectedEvents(selectedEvents, { kind: 'resize', deltaMinutes: 15 })
          return
        }
      }

      // Option + Arrow: nudge selected event(s) (±15m / ±1 day)
      if (e.altKey && !e.shiftKey && !mod && selectedEvents.length > 0) {
        if (e.key === 'ArrowUp') {
          e.preventDefault()
          current.onAdjustSelectedEvents(selectedEvents, { kind: 'move', deltaMinutes: -15 })
          return
        }
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          current.onAdjustSelectedEvents(selectedEvents, { kind: 'move', deltaMinutes: 15 })
          return
        }
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          current.onAdjustSelectedEvents(selectedEvents, { kind: 'move', deltaMinutes: 0, deltaDays: -1 })
          return
        }
        if (e.key === 'ArrowRight') {
          e.preventDefault()
          current.onAdjustSelectedEvents(selectedEvents, { kind: 'move', deltaMinutes: 0, deltaDays: 1 })
          return
        }
      }

      // Preserve native tab order and Enter activation for toolbar controls.
      if ((e.target instanceof Element ? e.target : null)?.closest('button:not([data-calendar-event]), a, [role="separator"]')) return
      if (!mod && !e.altKey && e.key === 'Tab' && selectedEvent && e.target === current.calendarRef.current) {
        if (current.filteredEventsCount > 0) {
          e.preventDefault()
          current.onSelectAdjacentEvent(e.shiftKey ? -1 : 1)
        }
        return
      }
      if (!mod && !e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        if (current.filteredEventsCount > 0) {
          e.preventDefault()
          current.onSelectAdjacentEvent(e.key === 'ArrowDown' ? 1 : -1)
        }
        return
      }
      if (!mod && !e.altKey && !selectedEvent && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault()
        current.onNavigate(e.key === 'ArrowLeft' ? -1 : 1)
        return
      }

      // Enter opens edit modal for selected event; Escape deselects
      if (!mod && !e.altKey && e.key === 'Enter' && (selectedEvent || current.hasLastClickedSlot)) {
        e.preventDefault()
        if (selectedEvent) current.onEditEvent(selectedEvent)
        else current.onOpenNewEvent()
        return
      }
      if (e.key === 'Escape') {
        current.onClearSelection()
        current.calendarRef.current?.focus({ preventScroll: true })
        return
      }

      // Delete / Backspace deletes selected event(s) (undoable with Cmd/Ctrl+Z)
      if (!mod && !e.altKey && (e.key === 'Backspace' || e.key === 'Delete') && selectedEvents.length > 0) {
        e.preventDefault()
        current.onRemoveEvents(selectedEvents)
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('calcode:undo', onMenuUndo)
    window.addEventListener('calcode:redo', onMenuRedo)
    window.addEventListener('copy', onNativeCopy)
    window.addEventListener('cut', onNativeCut)
    window.addEventListener('paste', onNativePaste)
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('calcode:undo', onMenuUndo)
      window.removeEventListener('calcode:redo', onMenuRedo)
      window.removeEventListener('copy', onNativeCopy)
      window.removeEventListener('cut', onNativeCut)
      window.removeEventListener('paste', onNativePaste)
    }
  }, [options.disabled])
}
