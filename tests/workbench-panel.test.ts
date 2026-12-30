import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import type { GanttRow, ToolType } from '../src/shared/types'
import {
  clampPanelWidth,
  createInitialPanelState,
  reducePanel
} from '../src/renderer/src/utils/workbench-panel'
import type { ProjectGroup } from '../src/renderer/src/utils/gantt-math'

function makeRow(overrides: Partial<GanttRow> = {}): GanttRow {
  return {
    rowId: 'row-1',
    taskKey: 'task-1',
    taskTitle: '优化上下文压缩与跨天记忆',
    tool: 'antigravity',
    sessionId: 'sess-1',
    sessionTitle: '优化上下文压缩与跨天记忆',
    projectId: 'proj-1',
    projectName: 'calcode',
    tagId: 'tag-1',
    tagName: '主会话优化',
    status: 'answering',
    priority: 'P1',
    sourceKind: 'manual',
    startedAt: 1_000,
    endedAt: null,
    plannedBlocks: [{ eventId: 'ev-1', calendarName: 'Work', startAt: 1_000, endAt: 2_000 }],
    turns: [],
    bindingSource: 'auto',
    multipleSessions: false,
    ...overrides
  }
}

function makeGroup(rows: GanttRow[]): ProjectGroup {
  return {
    groupKey: 'tag:tag-1',
    groupKind: 'tag',
    projectName: '主会话优化',
    taskProjectName: 'calcode',
    hasHeader: true,
    isUnassigned: false,
    rows,
    completedCount: 0,
    pillStyle: { bg: '#EEF3FF', text: '#245BDB', border: '#C7D8FF' }
  }
}

describe('workbench-panel navigation state machine', () => {
  it('preserves selection and back stack across calendar -> inbox -> tag review -> source -> side -> toggle -> back without mutating main view', () => {
    const onMainViewNavigate = vi.fn()
    let state = createInitialPanelState({ open: true, widthPx: 380 })
    state = reducePanel(state, { type: 'open_inbox', windowId: 'win-1100' })
    state = reducePanel(state, { type: 'open_review', threadId: 'task:t1', reviewKey: 'ev-3', windowId: 'win-1100' })
    state = reducePanel(state, { type: 'push_source', sourceRowId: 'row-3', scrollTop: 180 })
    expect(state.current.tab).toBe('source')
    state = reducePanel(state, { type: 'pop_detail' })
    expect(state.current).toMatchObject({ tab: 'chat', threadId: 'task:t1', reviewKey: 'ev-3', scrollTop: 180 })

    state = reducePanel(state, { type: 'push_side' })
    state = reducePanel(state, { type: 'toggle_open' })
    expect(state.open).toBe(false)
    state = reducePanel(state, { type: 'toggle_open' })
    expect(state.open).toBe(true)
    expect(state.current.tab).toBe('side')

    state = reducePanel(state, { type: 'pop_detail' })
    expect(state.current.reviewKey).toBe('ev-3')
    expect(onMainViewNavigate).toHaveBeenCalledTimes(0)
  })

  it('keeps current selection with stale notice when target row disappears on list refresh', () => {
    let state = createInitialPanelState({ open: true, widthPx: 380 })
    state = reducePanel(state, { type: 'open_review', threadId: 'task:t1', reviewKey: 'ev-3', windowId: 'win-1100' })
    state = reducePanel(state, {
      type: 'reconcile_available',
      validReviewKeys: new Set(['ev-9']),
      validThreadIds: new Set(['main', 'task:t1'])
    })
    expect(state.current.reviewKey).toBe('ev-3')
    expect(state.staleSelectionNotice).toBeTruthy()
  })

  it('clamps right panel width keeping at least 520px for the main workspace', () => {
    expect(clampPanelWidth(200, 1280)).toBe(312)
    expect(clampPanelWidth(900, 1280)).toBe(Math.min(Math.floor(1280 * 0.44), 1280 - 520))
    expect(clampPanelWidth(380, 1280)).toBe(380)
  })
})

describe('Gantt client brand icon, collapsed 46px icon rail & status-only rows', () => {
  it('maps CalCode tools to ProviderBrandIcon presets', async () => {
    const { toolToBrandPreset } = await vi.importActual<{
      toolToBrandPreset: (tool: ToolType | null | undefined) => string | null
    }>('../src/renderer/src/components/ProviderBrandIcon')
    expect(toolToBrandPreset('antigravity')).toBe('antigravity')
    expect(toolToBrandPreset('agy')).toBe('antigravity')
    expect(toolToBrandPreset('codex')).toBe('openai')
    expect(toolToBrandPreset('claude-code')).toBe('anthropic')
    expect(toolToBrandPreset('opencode')).toBe('opencode')
    expect(toolToBrandPreset('deepseek-harness')).toBe('deepseek')
  })

  it('renders client brand icons and keeps Gantt task rows status-only without inline action icons', async () => {
    const { ProjectGroupTable } = await vi.importActual<{
      ProjectGroupTable: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ProjectGroupTable')
    setLanguagePreference('zh-CN')
    const row = makeRow()
    const html = renderToStaticMarkup(
      createElement(ProjectGroupTable, {
        groups: [makeGroup([row])],
        width: 340,
        isCollapsed: false,
        collapsedProjects: new Set(),
        selectedRowId: null,
        hoveredRowId: null,
        onHoverRow: vi.fn(),
        onJumpToTimestamp: vi.fn(),
        onToggleExpandPanel: vi.fn(),
        onToggleProject: vi.fn(),
        onSelectRow: vi.fn(),
        onAttachRowToChat: vi.fn(),
        onToggleCompletion: vi.fn(),
        pendingCompletionId: null,
        onOpenNative: vi.fn(),
        onOpenBindModal: vi.fn(),
        onJumpToCalendar: vi.fn()
      })
    )
    expect(html).toContain('data-provider-brand="antigravity"')
    expect(html).not.toContain('aria-label="在日历中查看"')
    expect(html).not.toContain('aria-label="引入到主会话"')
    expect(html).not.toContain('aria-label="打开子会话"')
    expect(html).not.toContain('aria-label="绑定会话"')
    setLanguagePreference('system')
  })

  it('renders a 46px row-aligned icon rail with group and client brand icons when Gantt tree is collapsed', async () => {
    const { ProjectGroupTable, ProjectTableHeader } = await vi.importActual<{
      ProjectGroupTable: ComponentType<Record<string, unknown>>
      ProjectTableHeader: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ProjectGroupTable')
    setLanguagePreference('zh-CN')
    const headerHtml = renderToStaticMarkup(
      createElement(ProjectTableHeader, {
        width: 340,
        isCollapsed: true,
        onToggleCollapse: vi.fn(),
        allCollapsed: false
      })
    )
    expect(headerHtml).toContain('width:46px')

    const rows = [
      makeRow({ rowId: 'r1', tool: 'antigravity', taskTitle: '优化上下文压缩' }),
      makeRow({ rowId: 'r2', tool: 'codex', taskTitle: '修复异常重试' })
    ]
    const railHtml = renderToStaticMarkup(
      createElement(ProjectGroupTable, {
        groups: [makeGroup(rows)],
        width: 340,
        isCollapsed: true,
        collapsedProjects: new Set(),
        selectedRowId: 'r1',
        hoveredRowId: null,
        onHoverRow: vi.fn(),
        onJumpToTimestamp: vi.fn(),
        onToggleExpandPanel: vi.fn(),
        onToggleProject: vi.fn(),
        onSelectRow: vi.fn(),
        onToggleCompletion: vi.fn(),
        pendingCompletionId: null,
        onOpenNative: vi.fn(),
        onOpenBindModal: vi.fn()
      })
    )
    expect(railHtml).toContain('width:46px')
    expect(railHtml).toContain('data-collapsed-group="tag:tag-1"')
    expect(railHtml).toContain('data-provider-brand="antigravity"')
    expect(railHtml).toContain('data-provider-brand="openai"')
    expect(railHtml).not.toContain('writing-mode:vertical-rl')
    setLanguagePreference('system')
  })
})
