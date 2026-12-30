import {
  Children,
  createElement,
  isValidElement,
  type ComponentType,
  type ReactElement,
  type ReactNode
} from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initializeLanguage } from '../src/shared/i18n'
import type { GanttRow } from '../src/shared/types'
import { groupRowsByMode } from '../src/renderer/src/utils/gantt-math'
import {
  createTaskRowClickController,
  TASK_ROW_AUTO_ATTACH_DELAY_MS
} from '../src/renderer/src/utils/task-row-click'

interface ElementNode {
  element: ReactElement<Record<string, unknown>>
  parent: ElementNode | null
}

function flattenNodes(node: ReactNode, parent: ElementNode | null = null): ElementNode[] {
  if (node === null || node === undefined || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
    return []
  }
  if (Array.isArray(node)) {
    return node.flatMap((child) => flattenNodes(child, parent))
  }
  if (!isValidElement(node)) return []
  const el = node as ReactElement<Record<string, unknown>>
  const current: ElementNode = { element: el, parent }
  const children = Children.toArray(el.props.children as ReactNode)
  return [current, ...children.flatMap((child) => flattenNodes(child, current))]
}

function dispatchBubble(target: ElementNode, handlerName: 'onClick' | 'onDoubleClick', detail = 1) {
  let stopped = false
  let current: ElementNode | null = target
  while (current && !stopped) {
    const handler = current.element.props[handlerName] as
      | ((event: { detail: number; stopPropagation: () => void }) => void)
      | undefined
    if (handler) {
      handler({
        detail,
        stopPropagation() {
          stopped = true
        }
      })
    }
    current = current.parent
  }
}

function simulateDoubleClick(target: ElementNode, gapMs = 80) {
  dispatchBubble(target, 'onClick', 1)
  if (gapMs > 0) vi.advanceTimersByTime(gapMs)
  dispatchBubble(target, 'onClick', 2)
  dispatchBubble(target, 'onDoubleClick', 2)
}

function makeRow(id: string, title: string): GanttRow {
  return {
    rowId: id,
    projectName: 'CalCode',
    taskKey: `calcode::${id}`,
    taskTitle: title,
    tool: 'codex',
    sessionId: `session-${id}`,
    sessionTitle: title,
    bindingSource: 'manual',
    status: 'answered',
    startedAt: 1000,
    endedAt: 2000,
    plannedBlocks: [],
    turns: []
  }
}

function createAttachmentHarness(initialIds: string[] = [], maxAttachments = 10) {
  const attached = new Set<string>(initialIds)
  const selected: string[] = []

  const onAttachRowToChat = vi.fn(
    (row: GanttRow, options?: { openMainChat?: boolean; toggle?: boolean }) => {
      if (attached.has(row.rowId)) {
        if (options?.toggle) attached.delete(row.rowId)
      } else if (attached.size < maxAttachments) {
        attached.add(row.rowId)
      }
    }
  )

  const onSelectRow = vi.fn((row: GanttRow) => {
    selected.push(row.rowId)
  })

  return { attached, selected, onAttachRowToChat, onSelectRow }
}

afterEach(() => {
  vi.useRealTimers()
  initializeLanguage('system', 'zh-CN')
})

async function captureProjectGroupTable(props: Record<string, unknown>): Promise<ElementNode[]> {
  const { ProjectGroupTable } = await vi.importActual<{
    ProjectGroupTable: ComponentType<Record<string, unknown>>
  }>('../src/renderer/src/components/ProjectGroupTable')

  let captured: ReactNode = null
  const Capture = () => {
    captured = (ProjectGroupTable as unknown as (p: Record<string, unknown>) => ReactNode)(props)
    return captured
  }
  renderToStaticMarkup(createElement(Capture))
  return flattenNodes(captured)
}

async function captureGanttTimeline(props: Record<string, unknown>): Promise<ElementNode[]> {
  const { GanttTimeline } = await vi.importActual<{
    GanttTimeline: ComponentType<Record<string, unknown>>
  }>('../src/renderer/src/components/GanttTimeline')

  let captured: ReactNode = null
  const Capture = () => {
    captured = (GanttTimeline as unknown as (p: Record<string, unknown>) => ReactNode)(props)
    return captured
  }
  renderToStaticMarkup(createElement(Capture))
  return flattenNodes(captured)
}

function findTitleButton(nodes: ElementNode[], titleSubstring: string): ElementNode {
  const match = nodes.find(
    (node) =>
      node.element.type === 'button' &&
      typeof node.element.props.title === 'string' &&
      node.element.props.title.includes(titleSubstring)
  )
  if (!match) {
    throw new Error(`Could not find title button matching "${titleSubstring}"`)
  }
  return match
}

function findButtonByAriaLabel(nodes: ElementNode[], ariaLabel: string): ElementNode {
  const match = nodes.find(
    (node) => node.element.type === 'button' && node.element.props['aria-label'] === ariaLabel
  )
  if (!match) {
    throw new Error(`Could not find button with aria-label "${ariaLabel}"`)
  }
  return match
}

function findTimelineRow(nodes: ElementNode[]): ElementNode {
  const match = nodes.find(
    (node) =>
      node.element.type === 'div' &&
      typeof node.element.props.onClick === 'function' &&
      typeof node.element.props.onDoubleClick === 'function'
  )
  if (!match) {
    throw new Error('Could not find interactive timeline row')
  }
  return match
}

describe('ProjectGroupTable click vs double-click with main chat auto-attach (#31)', () => {
  it('opens details on double-click of an unreferenced task without attaching it to main chat', async () => {
    vi.useFakeTimers()
    const row = makeRow('row-unreferenced', 'Inspect issue 31')
    const groups = groupRowsByMode([row])
    const harness = createAttachmentHarness()

    const nodes = await captureProjectGroupTable({
      groups,
      width: 440,
      isCollapsed: false,
      collapsedProjects: new Set<string>(),
      selectedRowId: null,
      hoveredRowId: null,
      onHoverRow: vi.fn(),
      onJumpToTimestamp: vi.fn(),
      onToggleExpandPanel: vi.fn(),
      onToggleProject: vi.fn(),
      onSelectRow: harness.onSelectRow,
      attachedRowIds: harness.attached,
      autoAttachOnClick: true,
      onAttachRowToChat: harness.onAttachRowToChat,
      onToggleCompletion: vi.fn(),
      pendingCompletionId: null,
      onOpenNative: vi.fn(),
      onOpenBindModal: vi.fn()
    })

    const titleBtn = findTitleButton(nodes, 'Inspect issue 31')
    simulateDoubleClick(titleBtn)
    vi.runAllTimers()

    expect(harness.selected).toEqual(['row-unreferenced'])
    expect(harness.attached.size).toBe(0)
    expect(harness.onAttachRowToChat).not.toHaveBeenCalled()
  })

  it('opens details on double-click of an already referenced task while preserving its reference', async () => {
    vi.useFakeTimers()
    const row = makeRow('row-referenced', 'Already referenced task')
    const groups = groupRowsByMode([row])
    const harness = createAttachmentHarness(['row-referenced'])

    const nodes = await captureProjectGroupTable({
      groups,
      width: 440,
      isCollapsed: false,
      collapsedProjects: new Set<string>(),
      selectedRowId: null,
      hoveredRowId: null,
      onHoverRow: vi.fn(),
      onJumpToTimestamp: vi.fn(),
      onToggleExpandPanel: vi.fn(),
      onToggleProject: vi.fn(),
      onSelectRow: harness.onSelectRow,
      attachedRowIds: harness.attached,
      autoAttachOnClick: true,
      onAttachRowToChat: harness.onAttachRowToChat,
      onToggleCompletion: vi.fn(),
      pendingCompletionId: null,
      onOpenNative: vi.fn(),
      onOpenBindModal: vi.fn()
    })

    const titleBtn = findTitleButton(nodes, 'Already referenced task')
    simulateDoubleClick(titleBtn)
    vi.runAllTimers()

    expect(harness.selected).toEqual(['row-referenced'])
    expect([...harness.attached]).toEqual(['row-referenced'])
  })

  it('attaches a task on single click and immediately on explicit @ attach button click', async () => {
    vi.useFakeTimers()
    const rowA = makeRow('row-a', 'Task A')
    const rowB = makeRow('row-b', 'Task B')
    const groups = groupRowsByMode([rowA, rowB])
    const harness = createAttachmentHarness()

    const nodes = await captureProjectGroupTable({
      groups,
      width: 440,
      isCollapsed: false,
      collapsedProjects: new Set<string>(),
      selectedRowId: null,
      hoveredRowId: null,
      onHoverRow: vi.fn(),
      onJumpToTimestamp: vi.fn(),
      onToggleExpandPanel: vi.fn(),
      onToggleProject: vi.fn(),
      onSelectRow: harness.onSelectRow,
      attachedRowIds: harness.attached,
      autoAttachOnClick: true,
      onAttachRowToChat: harness.onAttachRowToChat,
      onToggleCompletion: vi.fn(),
      pendingCompletionId: null,
      onOpenNative: vi.fn(),
      onOpenBindModal: vi.fn()
    })

    // Single click on Task A attaches after the double-click disambiguation window
    const titleA = findTitleButton(nodes, 'Task A')
    dispatchBubble(titleA, 'onClick', 1)
    vi.runAllTimers()
    expect([...harness.attached]).toEqual(['row-a'])
    expect(harness.selected).toEqual([])

    // Inline @ action icons are moved into the right-click context menu (status-only rows)
    const attachButtons = nodes.filter(
      (node) => node.element.type === 'button' && node.element.props['aria-label'] === '引入到主会话'
    )
    expect(attachButtons).toHaveLength(0)

    // Single click on Task B attaches it as well
    const titleB = findTitleButton(nodes, 'Task B')
    dispatchBubble(titleB, 'onClick', 1)
    vi.runAllTimers()
    expect([...harness.attached]).toEqual(['row-a', 'row-b'])
    expect(harness.onAttachRowToChat).toHaveBeenLastCalledWith(rowB)
  })

  it('keeps an already attached task referenced on single click and removes inline @ toggle from the row', async () => {
    vi.useFakeTimers()
    const row = makeRow('row-toggle', 'Toggle task')
    const groups = groupRowsByMode([row])
    const harness = createAttachmentHarness(['row-toggle'])

    const nodes = await captureProjectGroupTable({
      groups,
      width: 440,
      isCollapsed: false,
      collapsedProjects: new Set<string>(),
      selectedRowId: null,
      hoveredRowId: null,
      onHoverRow: vi.fn(),
      onJumpToTimestamp: vi.fn(),
      onToggleExpandPanel: vi.fn(),
      onToggleProject: vi.fn(),
      onSelectRow: harness.onSelectRow,
      attachedRowIds: harness.attached,
      autoAttachOnClick: true,
      onAttachRowToChat: harness.onAttachRowToChat,
      onToggleCompletion: vi.fn(),
      pendingCompletionId: null,
      onOpenNative: vi.fn(),
      onOpenBindModal: vi.fn()
    })

    const titleBtn = findTitleButton(nodes, 'Toggle task')
    expect(
      nodes.filter((n) => n.element.type === 'button' && n.element.props['aria-label'] === '移出主会话引用')
    ).toHaveLength(0)

    dispatchBubble(titleBtn, 'onClick', 1)
    vi.runAllTimers()
    expect(harness.attached.size).toBe(1)
  })
})

describe('GanttTimeline click vs double-click with main chat auto-attach (#31)', () => {
  it('opens details on double-click of an unreferenced timeline row without attaching it', async () => {
    vi.useFakeTimers()
    const row = makeRow('timeline-unreferenced', 'Timeline task')
    const groups = groupRowsByMode([row])
    const harness = createAttachmentHarness()

    const nodes = await captureGanttTimeline({
      groups,
      listCollapsed: false,
      onToggleProject: vi.fn(),
      columns: [],
      totalWidthPx: 500,
      viewportWidth: 500,
      scrollLeft: 0,
      rangeStart: 0,
      rangeEnd: 5000,
      nowMs: 3000,
      collapsedProjects: new Set<string>(),
      selectedRowId: null,
      hoveredRowId: null,
      onHoverRow: vi.fn(),
      bodyScrollRef: { current: null },
      onHorizontalScroll: vi.fn(),
      onSelectRow: harness.onSelectRow,
      attachedRowIds: harness.attached,
      autoAttachOnClick: true,
      onAttachRowToChat: harness.onAttachRowToChat,
      onJumpToTimestamp: vi.fn()
    })

    const rowNode = findTimelineRow(nodes)
    simulateDoubleClick(rowNode)
    vi.runAllTimers()

    expect(harness.selected).toEqual(['timeline-unreferenced'])
    expect(harness.attached.size).toBe(0)
    expect(harness.onAttachRowToChat).not.toHaveBeenCalled()
  })

  it('preserves an already referenced timeline row when double-clicked to open details', async () => {
    vi.useFakeTimers()
    const row = makeRow('timeline-referenced', 'Referenced timeline task')
    const groups = groupRowsByMode([row])
    const harness = createAttachmentHarness(['timeline-referenced'])

    const nodes = await captureGanttTimeline({
      groups,
      listCollapsed: false,
      onToggleProject: vi.fn(),
      columns: [],
      totalWidthPx: 500,
      viewportWidth: 500,
      scrollLeft: 0,
      rangeStart: 0,
      rangeEnd: 5000,
      nowMs: 3000,
      collapsedProjects: new Set<string>(),
      selectedRowId: null,
      hoveredRowId: null,
      onHoverRow: vi.fn(),
      bodyScrollRef: { current: null },
      onHorizontalScroll: vi.fn(),
      onSelectRow: harness.onSelectRow,
      attachedRowIds: harness.attached,
      autoAttachOnClick: true,
      onAttachRowToChat: harness.onAttachRowToChat,
      onJumpToTimestamp: vi.fn()
    })

    const rowNode = findTimelineRow(nodes)
    simulateDoubleClick(rowNode)
    vi.runAllTimers()

    expect(harness.selected).toEqual(['timeline-referenced'])
    expect([...harness.attached]).toEqual(['timeline-referenced'])
  })
})

describe('createTaskRowClickController edge cases', () => {
  it('rolls back a transient auto-attach when a slow OS double-click arrives after the single-click delay', () => {
    vi.useFakeTimers()
    const row = makeRow('slow-unreferenced', 'Slow double click task')
    const harness = createAttachmentHarness()
    const controller = createTaskRowClickController(() => ({
      autoAttachOnClick: true,
      attachedRowIds: harness.attached,
      onAttachRowToChat: harness.onAttachRowToChat,
      onSelectRow: harness.onSelectRow
    }))

    controller.handleClick(row, 1)
    vi.advanceTimersByTime(TASK_ROW_AUTO_ATTACH_DELAY_MS + 50)
    expect([...harness.attached]).toEqual(['slow-unreferenced'])

    // OS double-click arrives at ~350ms (still within OS double-click interval)
    vi.advanceTimersByTime(50)
    controller.handleClick(row, 2)
    controller.handleDoubleClick(row)

    expect(harness.selected).toEqual(['slow-unreferenced'])
    expect(harness.attached.size).toBe(0)
  })

  it('keeps an already referenced task attached even on a slow double-click', () => {
    vi.useFakeTimers()
    const row = makeRow('slow-referenced', 'Already referenced slow dblclick')
    const harness = createAttachmentHarness(['slow-referenced'])
    const controller = createTaskRowClickController(() => ({
      autoAttachOnClick: true,
      attachedRowIds: harness.attached,
      onAttachRowToChat: harness.onAttachRowToChat,
      onSelectRow: harness.onSelectRow
    }))

    controller.handleClick(row, 1)
    vi.advanceTimersByTime(TASK_ROW_AUTO_ATTACH_DELAY_MS + 50)
    controller.handleClick(row, 2)
    controller.handleDoubleClick(row)

    expect(harness.selected).toEqual(['slow-referenced'])
    expect([...harness.attached]).toEqual(['slow-referenced'])
  })

  it('does not toggle an unreferenced task on during slow-double-click rollback if max attachment limit prevented attaching', () => {
    vi.useFakeTimers()
    const row = makeRow('over-limit', 'Task over attachment limit')
    const harness = createAttachmentHarness(['existing-1'], 1)
    const controller = createTaskRowClickController(() => ({
      autoAttachOnClick: true,
      attachedRowIds: harness.attached,
      onAttachRowToChat: harness.onAttachRowToChat,
      onSelectRow: harness.onSelectRow
    }))

    controller.handleClick(row, 1)
    vi.advanceTimersByTime(TASK_ROW_AUTO_ATTACH_DELAY_MS + 50)
    expect([...harness.attached]).toEqual(['existing-1'])

    controller.handleClick(row, 2)
    controller.handleDoubleClick(row)

    expect(harness.selected).toEqual(['over-limit'])
    expect([...harness.attached]).toEqual(['existing-1'])
  })

  it('attaches immediately on keyboard activation (detail === 0)', () => {
    vi.useFakeTimers()
    const row = makeRow('kb-row', 'Keyboard task')
    const harness = createAttachmentHarness()
    const controller = createTaskRowClickController(() => ({
      autoAttachOnClick: true,
      attachedRowIds: harness.attached,
      onAttachRowToChat: harness.onAttachRowToChat,
      onSelectRow: harness.onSelectRow
    }))

    controller.handleClick(row, 0)
    expect([...harness.attached]).toEqual(['kb-row'])
    expect(harness.selected).toEqual([])
  })

  it('flushes rapid single-clicks across different rows and still cancels double-click on the second row', () => {
    vi.useFakeTimers()
    const rowA = makeRow('row-a', 'Task A')
    const rowB = makeRow('row-b', 'Task B')
    const harness = createAttachmentHarness()
    const controller = createTaskRowClickController(() => ({
      autoAttachOnClick: true,
      attachedRowIds: harness.attached,
      onAttachRowToChat: harness.onAttachRowToChat,
      onSelectRow: harness.onSelectRow
    }))

    // Click A, then quickly double-click B within the delay window
    controller.handleClick(rowA, 1)
    vi.advanceTimersByTime(60)
    controller.handleClick(rowB, 1)
    expect([...harness.attached]).toEqual(['row-a'])

    vi.advanceTimersByTime(60)
    controller.handleClick(rowB, 2)
    controller.handleDoubleClick(rowB)
    vi.runAllTimers()

    expect([...harness.attached]).toEqual(['row-a'])
    expect(harness.selected).toEqual(['row-b'])
  })

  it('does not attach after switching away from main chat before the single-click timer fires', () => {
    vi.useFakeTimers()
    const row = makeRow('switched-row', 'Switched away')
    const harness = createAttachmentHarness()
    let autoAttachOnClick = true
    const controller = createTaskRowClickController(() => ({
      autoAttachOnClick,
      attachedRowIds: harness.attached,
      onAttachRowToChat: harness.onAttachRowToChat,
      onSelectRow: harness.onSelectRow
    }))

    controller.handleClick(row, 1)
    autoAttachOnClick = false
    controller.cancel()
    vi.runAllTimers()

    expect(harness.attached.size).toBe(0)
    expect(harness.onAttachRowToChat).not.toHaveBeenCalled()
  })

  it('selects immediately on single-click when autoAttachOnClick is false', () => {
    vi.useFakeTimers()
    const row = makeRow('detail-only', 'Detail mode task')
    const harness = createAttachmentHarness()
    const controller = createTaskRowClickController(() => ({
      autoAttachOnClick: false,
      attachedRowIds: harness.attached,
      onAttachRowToChat: harness.onAttachRowToChat,
      onSelectRow: harness.onSelectRow
    }))

    controller.handleClick(row, 1)
    expect(harness.selected).toEqual(['detail-only'])
    expect(harness.attached.size).toBe(0)
  })

  it('uses deep-blue highlight for double-clicked selected rows and lighter blue for single-clicked attached rows across table and timeline', async () => {
    const selectedRow = makeRow('row-selected', 'Selected task')
    const attachedRow = makeRow('row-attached', 'Attached task')
    const groups = groupRowsByMode([selectedRow, attachedRow])

    const tableNodes = await captureProjectGroupTable({
      groups,
      width: 440,
      isCollapsed: false,
      collapsedProjects: new Set<string>(),
      selectedRowId: 'row-selected',
      hoveredRowId: null,
      onHoverRow: vi.fn(),
      onJumpToTimestamp: vi.fn(),
      onToggleExpandPanel: vi.fn(),
      onToggleProject: vi.fn(),
      onSelectRow: vi.fn(),
      attachedRowIds: new Set(['row-attached']),
      autoAttachOnClick: true,
      onAttachRowToChat: vi.fn(),
      onToggleCompletion: vi.fn(),
      pendingCompletionId: null,
      onOpenNative: vi.fn(),
      onOpenBindModal: vi.fn()
    })

    const selectedTitle = findTitleButton(tableNodes, 'Selected task')
    const attachedTitle = findTitleButton(tableNodes, 'Attached task')
    const rowClass = (node: ElementNode): string => {
      let cur: ElementNode | null = node
      while (cur) {
        if (typeof cur.element.props.onDoubleClick === 'function') {
          return String(cur.element.props.className ?? '')
        }
        cur = cur.parent
      }
      return ''
    }
    expect(rowClass(selectedTitle)).toContain('bg-[#93B8FF]')
    expect(rowClass(selectedTitle)).toContain('shadow-[inset_4px_0_0_#1E40AF]')
    expect(rowClass(attachedTitle)).toContain('bg-[#E2ECFF]')
    expect(rowClass(attachedTitle)).toContain('shadow-[inset_2px_0_0_#60A5FA]')

    const timelineNodes = await captureGanttTimeline({
      groups,
      listCollapsed: false,
      onToggleProject: vi.fn(),
      columns: [],
      totalWidthPx: 500,
      viewportWidth: 500,
      scrollLeft: 0,
      rangeStart: 0,
      rangeEnd: 5000,
      nowMs: 3000,
      collapsedProjects: new Set<string>(),
      selectedRowId: 'row-selected',
      hoveredRowId: null,
      onHoverRow: vi.fn(),
      bodyScrollRef: { current: null },
      onHorizontalScroll: vi.fn(),
      onSelectRow: vi.fn(),
      attachedRowIds: new Set(['row-attached']),
      autoAttachOnClick: true,
      onAttachRowToChat: vi.fn(),
      onJumpToTimestamp: vi.fn()
    })
    const selectedTimeline = timelineNodes.find(
      (n) => n.element.props['data-gantt-selected'] === true
    )
    const attachedTimeline = timelineNodes.find(
      (n) =>
        typeof n.element.props.onDoubleClick === 'function' &&
        !n.element.props['data-gantt-selected']
    )
    expect(String(selectedTimeline?.element.props.className ?? '')).toContain('bg-[#93B8FF]/85')
    expect(String(attachedTimeline?.element.props.className ?? '')).toContain('bg-[#E2ECFF]/80')
  })
})
