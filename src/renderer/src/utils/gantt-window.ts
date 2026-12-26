import type { ProjectGroup } from './gantt-math'
import { CARD_GAP_PX, GROUP_HEADER_HEIGHT, TASK_ROW_HEIGHT } from './ui-tokens'

// Both panes use pt-3 and cards with a one-pixel border on each side.
const TOP_PADDING = 12
const BORDER = 1
export const SCROLL_STEP = 4 * TASK_ROW_HEIGHT
const OVERSCAN = 2 * SCROLL_STEP

export function layoutGanttGroups(groups: ProjectGroup[], collapsed: ReadonlySet<string>) {
  let height = 0
  const cards = groups.map((group, index) => {
    const top = height
    const rowsTop = top + BORDER + (group.hasHeader ? GROUP_HEADER_HEIGHT : 0)
    const count = group.hasHeader && collapsed.has(group.groupKey) ? 0 : group.rows.length
    height = rowsTop + count * TASK_ROW_HEIGHT + BORDER + CARD_GAP_PX
    return { group, index, top, rowsTop, count, bottom: height }
  })
  return { cards, height }
}

type Layout = ReturnType<typeof layoutGanttGroups>

export function ganttRowTop(layout: Layout, matches: (id: string) => boolean) {
  for (const { group, rowsTop, count } of layout.cards) {
    if (!count) continue
    const index = group.rows.findIndex(row => matches(row.rowId))
    if (index >= 0) return TOP_PADDING + rowsTop + index * TASK_ROW_HEIGHT
  }
}

/** Preserve full groups for counts and keyboard navigation. Slice only the DOM. */
export function ganttWindow(layout: Layout, scrollTop = 0, height = Infinity) {
  // Filtering or collapsing groups can clamp the scroll position before the next scroll event.
  const top = Math.max(0, Math.min(scrollTop - TOP_PADDING, layout.height - height))
  const start = top - OVERSCAN
  const end = top + height + OVERSCAN
  const cards = []
  for (const card of layout.cards) {
    if (card.bottom <= start) continue
    if (card.top >= end) break
    const first = Math.max(0, Math.min(card.count, Math.floor((start - card.rowsTop) / TASK_ROW_HEIGHT)))
    const last = Math.max(0, Math.min(card.count, Math.ceil((end - card.rowsTop) / TASK_ROW_HEIGHT)))
    cards.push({
      ...card,
      first,
      rows: card.group.rows.slice(first, last),
      beforeRows: first * TASK_ROW_HEIGHT,
      afterRows: (card.count - last) * TASK_ROW_HEIGHT
    })
  }
  return {
    cards,
    before: cards[0]?.top ?? 0,
    after: layout.height - (cards.at(-1)?.bottom ?? 0)
  }
}

export type GanttWindow = ReturnType<typeof ganttWindow>
