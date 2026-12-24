import type { GanttRow } from '../../../shared/types'

/**
 * Delay before committing a mouse single-click auto-attach so a subsequent
 * double-click can cancel it cleanly without modifying main chat references.
 */
export const TASK_ROW_AUTO_ATTACH_DELAY_MS = 250

/**
 * Maximum window after a deferred auto-attach commits during which a slow
 * OS-level double-click still rolls back that transient auto-attach.
 */
const TASK_ROW_SLOW_DBLCLICK_ROLLBACK_MS = 1500

export interface TaskRowClickContext {
  autoAttachOnClick: boolean
  attachedRowIds?: ReadonlySet<string>
  onAttachRowToChat?: (
    row: GanttRow,
    options?: { openMainChat?: boolean; toggle?: boolean }
  ) => void
  onSelectRow: (row: GanttRow) => void
}

export interface TaskRowClickControllerOptions {
  delayMs?: number
  slowDblClickRollbackMs?: number
  now?: () => number
}

export interface TaskRowClickController {
  handleClick: (row: GanttRow, detail: number) => void
  handleDoubleClick: (row: GanttRow) => void
  cancel: (rowId?: string) => void
}

/**
 * Disambiguates single-click auto-attach from double-click detail opening on
 * task rows while main chat is active:
 * - Fast double-clicks cancel the pending single-click timer before attaching.
 * - Slow OS double-clicks that arrive after the timer fired roll back only a
 *   brand-new auto-attach, preserving tasks that were already referenced.
 * - Keyboard activation (`detail === 0`) and non-auto-attach mode execute
 *   immediately with zero delay.
 */
export function createTaskRowClickController(
  getContext: () => TaskRowClickContext,
  options?: TaskRowClickControllerOptions
): TaskRowClickController {
  const delayMs = options?.delayMs ?? TASK_ROW_AUTO_ATTACH_DELAY_MS
  const slowDblClickRollbackMs =
    options?.slowDblClickRollbackMs ?? TASK_ROW_SLOW_DBLCLICK_ROLLBACK_MS
  const now = options?.now ?? Date.now

  let pending: {
    row: GanttRow
    timer: ReturnType<typeof setTimeout>
    wasAttached: boolean
  } | null = null
  let recentAutoAttached: { rowId: string; attachedAt: number } | null = null

  const clearPending = () => {
    if (!pending) return
    clearTimeout(pending.timer)
    pending = null
  }

  const commitAutoAttach = (row: GanttRow, wasAttachedBeforeClick: boolean) => {
    const ctx = getContext()
    if (!ctx.autoAttachOnClick || !ctx.onAttachRowToChat) return
    const wasAttachedNow = Boolean(ctx.attachedRowIds?.has(row.rowId))
    ctx.onAttachRowToChat(row)
    if (!wasAttachedBeforeClick && !wasAttachedNow) {
      recentAutoAttached = { rowId: row.rowId, attachedAt: now() }
    } else {
      recentAutoAttached = null
    }
  }

  const cancel = (rowId?: string) => {
    if (!rowId || pending?.row.rowId === rowId) {
      clearPending()
    }
    if (!rowId || recentAutoAttached?.rowId === rowId) {
      recentAutoAttached = null
    }
  }

  const handleClick = (row: GanttRow, detail: number) => {
    const ctx = getContext()
    if (!ctx.autoAttachOnClick || !ctx.onAttachRowToChat) {
      cancel()
      if (detail <= 1) ctx.onSelectRow(row)
      return
    }

    // Keyboard activation (Enter/Space on the title button) cannot become a
    // mouse double-click, so attach immediately.
    if (detail === 0) {
      if (pending && pending.row.rowId !== row.rowId) {
        const prev = pending
        clearPending()
        ctx.onAttachRowToChat(prev.row)
      } else {
        clearPending()
      }
      recentAutoAttached = null
      ctx.onAttachRowToChat(row)
      return
    }

    // Subsequent click of a double/triple click: cancel any pending attach for
    // this row and keep any slow-double-click rollback marker for handleDoubleClick.
    if (detail >= 2) {
      if (pending?.row.rowId === row.rowId) {
        clearPending()
      }
      return
    }

    // First mouse click: flush a different row's pending attach immediately so
    // rapid single-clicks across multiple tasks attach all of them.
    if (pending && pending.row.rowId !== row.rowId) {
      const prev = pending
      clearPending()
      ctx.onAttachRowToChat(prev.row)
    } else {
      clearPending()
    }

    recentAutoAttached = null
    const wasAttached = Boolean(ctx.attachedRowIds?.has(row.rowId))
    const timer = setTimeout(() => {
      const active = pending
      pending = null
      if (active) {
        commitAutoAttach(active.row, active.wasAttached)
      }
    }, delayMs)
    pending = { row, timer, wasAttached }
  }

  const handleDoubleClick = (row: GanttRow) => {
    const ctx = getContext()
    if (pending?.row.rowId === row.rowId) {
      clearPending()
    } else if (pending) {
      const prev = pending
      clearPending()
      if (ctx.autoAttachOnClick && ctx.onAttachRowToChat) {
        ctx.onAttachRowToChat(prev.row)
      }
    }

    if (
      recentAutoAttached &&
      recentAutoAttached.rowId === row.rowId &&
      now() - recentAutoAttached.attachedAt <= slowDblClickRollbackMs
    ) {
      recentAutoAttached = null
      const isStillAttached = ctx.attachedRowIds ? ctx.attachedRowIds.has(row.rowId) : true
      if (ctx.autoAttachOnClick && ctx.onAttachRowToChat && isStillAttached) {
        ctx.onAttachRowToChat(row, { toggle: true })
      }
    } else {
      recentAutoAttached = null
    }

    if (ctx.autoAttachOnClick) {
      ctx.onSelectRow(row)
    }
  }

  return {
    handleClick,
    handleDoubleClick,
    cancel
  }
}
