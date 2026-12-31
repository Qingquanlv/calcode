import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import type { GanttRow } from '../src/shared/types'
import {
  ALL_PRIORITY_VALUES,
  ALL_STATUS_VALUES,
  ALL_TOOL_VALUES,
  DEFAULT_STATUS_VALUES,
  filterTasks,
  findCalendarJumpRow,
  includeTaskInFilters,
  includeTaskPriority,
  includeTaskStatus,
  includeTaskTool
} from '../src/renderer/src/utils/task-filters'

afterEach(() => setLanguagePreference('zh-CN'))

const rows = [
  { tool: 'codex', status: 'completed', priority: 'P0' },
  { tool: 'codex', status: 'answered', priority: 'P1' },
  { tool: 'opencode', status: 'answered', priority: 'P2' },
  { tool: null, status: 'unlinked' }
] as const

function makeGanttRow(overrides: Partial<GanttRow> & Pick<GanttRow, 'rowId' | 'taskTitle'>): GanttRow {
  return {
    taskKey: overrides.rowId,
    projectName: 'CalCode',
    plannedBlocks: [],
    tool: null,
    sessionId: null,
    sessionTitle: null,
    startedAt: null,
    endedAt: null,
    lastMessageTs: null,
    status: 'unlinked',
    turns: [],
    summary: null,
    bindingSource: 'none',
    priority: 'P1',
    ...overrides
  }
}

describe('task toolbar', () => {
  it.each([
    ['zh-CN', '状态筛选', '除已完成外', '已完成', '共 3 条', '仅选已完成'],
    ['en', 'Filter by Status', 'Except Completed', 'Completed', 'Total 3', 'Only Completed']
  ] as const)('keeps counts, exclusions and single-status shortcuts together in %s', async (
    lang, trigger, selection, completed, count, only
  ) => {
    setLanguagePreference(lang)
    const { TopToolbar } = await vi.importActual<{ TopToolbar: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/TopToolbar'
    )
    const html = renderToStaticMarkup(createElement(TopToolbar, {
      toolFilter: ALL_TOOL_VALUES, toolCounts: {},
      statusFilter: DEFAULT_STATUS_VALUES, statusCounts: { completed: 3 },
      onSearchQueryChange: vi.fn(), searchQuery: 'review', warnings: []
    }))
    const buttons = html.match(/<button\b[^>]*>/g) ?? []
    expect(buttons.find(b => b.includes(`aria-label="${trigger}"`))).toContain(`aria-description="${selection}"`)
    const option = buttons.find(b => b.includes(`aria-label="${completed}"`))
    expect(option).toContain('aria-checked="false"')
    expect(option).toContain(`aria-description="${count}"`)
    expect(html).toContain(`aria-label="${only}"`)
    expect(html).toMatch(/<search\b.*value="review".*<\/search>/s)
  })

  it('keeps tasks without a tool when excluding a different tool and defaults priority to all selected', () => {
    const result = filterTasks(rows, ALL_TOOL_VALUES.filter(tool => tool !== 'opencode'), ALL_STATUS_VALUES)
    expect(result.filteredRows).toEqual([rows[0], rows[1], rows[3]])
    expect(filterTasks(rows, ['unlinked'], ALL_STATUS_VALUES).filteredRows).toEqual([rows[3]])
  })

  it('counts options under the other filters without a taskType dimension', () => {
    const result = filterTasks(rows, ['codex'], ['answered'])
    expect(result.filteredRows).toEqual([rows[1]])
    expect(result.toolCounts).toEqual({ codex: 1, opencode: 1 })
    expect(result.statusCounts).toEqual({ completed: 1, answered: 1 })
    expect(result.priorityCounts).toEqual({ P1: 1 })
    expect(result).not.toHaveProperty('taskTypeCounts')
    expect(filterTasks(rows, [], []).filteredRows).toEqual([])
    expect(filterTasks(rows, ALL_TOOL_VALUES, ALL_STATUS_VALUES).filteredRows).toEqual(rows)
  })

  it('filters by priority with cross-faceted counts and sensible defaults for legacy rows', () => {
    const p0Only = filterTasks(rows, ALL_TOOL_VALUES, ALL_STATUS_VALUES, ['P0'])
    expect(p0Only.filteredRows).toEqual([rows[0]])
    expect(p0Only.priorityCounts).toEqual({ P0: 1, P1: 2, P2: 1 })
    expect(p0Only.toolCounts).toEqual({ codex: 1 })
    expect(p0Only.statusCounts).toEqual({ completed: 1 })

    const p1AndLegacy = filterTasks(rows, ALL_TOOL_VALUES, ALL_STATUS_VALUES, ['P1'])
    expect(p1AndLegacy.filteredRows).toEqual([rows[1], rows[3]])
    expect(filterTasks(rows, ALL_TOOL_VALUES, ALL_STATUS_VALUES, ALL_PRIORITY_VALUES).filteredRows).toEqual(rows)
  })

  it('preserves unlinked-only tool filter when locating an already-matched unlinked task from Calendar', async () => {
    const targetRow = makeGanttRow({
      rowId: 'calcode::unlinked-target',
      taskTitle: '未绑定架构梳理',
      projectName: 'CalCode',
      tool: null,
      status: 'unlinked',
      plannedBlocks: [{ eventId: 'ev-unlinked-1', calendarName: 'Work', startAt: 1000, endAt: 2000 }]
    })
    const boardRows: GanttRow[] = [
      targetRow,
      makeGanttRow({
        rowId: 'calcode::unlinked-other',
        taskTitle: '未绑定周报整理',
        tool: null,
        status: 'unlinked'
      }),
      makeGanttRow({
        rowId: 'calcode::codex-1',
        taskTitle: '修复日历跳转',
        tool: 'codex',
        sessionId: 'sess-codex-1',
        status: 'answered',
        bindingSource: 'manual'
      }),
      makeGanttRow({
        rowId: 'calcode::claude-1',
        taskTitle: '梳理测试覆盖',
        tool: 'claude-code',
        sessionId: 'sess-claude-1',
        status: 'answering',
        bindingSource: 'manual'
      }),
      makeGanttRow({
        rowId: 'calcode::opencode-1',
        taskTitle: '检查构建产物',
        tool: 'opencode',
        sessionId: 'sess-opencode-1',
        status: 'questioning',
        bindingSource: 'manual'
      })
    ]

    const currentFilters = {
      tools: ['unlinked'] as ('unlinked')[],
      statuses: [...DEFAULT_STATUS_VALUES],
      priorities: [...ALL_PRIORITY_VALUES]
    }
    const before = filterTasks(
      boardRows,
      currentFilters.tools,
      currentFilters.statuses,
      currentFilters.priorities
    )
    expect(before.filteredRows.map(r => r.rowId)).toEqual([
      'calcode::unlinked-target',
      'calcode::unlinked-other'
    ])

    const match = findCalendarJumpRow(boardRows, {
      eventId: 'ev-unlinked-1',
      title: '未绑定架构梳理',
      projectName: 'CalCode'
    })
    expect(match?.rowId).toBe(targetRow.rowId)

    const nextFilters = includeTaskInFilters(currentFilters, match!)
    expect(nextFilters.tools).toBe(currentFilters.tools)
    expect(nextFilters.tools).toEqual(['unlinked'])
    expect(nextFilters.statuses).toBe(currentFilters.statuses)
    expect(nextFilters.priorities).toBe(currentFilters.priorities)

    const after = filterTasks(
      boardRows,
      nextFilters.tools,
      nextFilters.statuses,
      nextFilters.priorities
    )
    expect(after.filteredRows.map(r => r.rowId)).toEqual([
      'calcode::unlinked-target',
      'calcode::unlinked-other'
    ])

    const { TopToolbar } = await vi.importActual<{
      TopToolbar: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/TopToolbar')
    const html = renderToStaticMarkup(
      createElement(TopToolbar, {
        toolFilter: nextFilters.tools,
        toolCounts: after.toolCounts,
        statusFilter: nextFilters.statuses,
        statusCounts: after.statusCounts,
        priorityFilter: nextFilters.priorities,
        priorityCounts: after.priorityCounts,
        onToolFilterChange: vi.fn(),
        onStatusFilterChange: vi.fn(),
        onPriorityFilterChange: vi.fn(),
        onResetFilters: vi.fn(),
        lastSyncedAt: 0,
        isRefreshing: false,
        warnings: [],
        onRefreshSessions: vi.fn()
      })
    )
    expect(html).toContain('aria-description="无关联工具"')
    expect(html).not.toContain('aria-description="全部工具"')
    expect(html).not.toContain('aria-label="状态"')

    const withNewTaskHtml = renderToStaticMarkup(
      createElement(TopToolbar, {
        onNewTask: vi.fn(),
        toolFilter: nextFilters.tools,
        toolCounts: after.toolCounts,
        statusFilter: nextFilters.statuses,
        statusCounts: after.statusCounts,
        priorityFilter: nextFilters.priorities,
        priorityCounts: after.priorityCounts,
        onToolFilterChange: vi.fn(),
        onStatusFilterChange: vi.fn(),
        onPriorityFilterChange: vi.fn(),
        onResetFilters: vi.fn(),
        lastSyncedAt: 0,
        isRefreshing: false,
        warnings: [],
        onRefreshSessions: vi.fn()
      })
    )
    expect(withNewTaskHtml).not.toContain('有风险')
    expect(withNewTaskHtml).not.toContain('需要我')
    expect(withNewTaskHtml).toContain('筛选')
  })

  it('adds only the missing tool, status, or priority without clearing other filter exclusions', () => {
    const unlinkedRow = makeGanttRow({
      rowId: 'row-unlinked',
      taskTitle: '未绑定任务',
      tool: null,
      status: 'unlinked',
      priority: 'P1'
    })
    const codexRow = makeGanttRow({
      rowId: 'row-codex',
      taskTitle: 'Codex 任务',
      tool: 'codex',
      sessionId: 'sess-1',
      status: 'answered',
      priority: 'P0'
    })
    const completedUnlinkedRow = makeGanttRow({
      rowId: 'row-completed-unlinked',
      taskTitle: '已完成未绑定任务',
      tool: null,
      status: 'completed',
      priority: 'P0'
    })

    // Excluded unlinked tool -> adds only 'unlinked', keeps other tools excluded
    expect(includeTaskTool(['codex'], unlinkedRow)).toEqual(['codex', 'unlinked'])
    // Empty tool filter -> adds only 'unlinked', does not reset to all tools
    expect(includeTaskTool([], unlinkedRow)).toEqual(['unlinked'])
    // Excluded bound tool -> adds only 'codex', keeps other tools excluded
    expect(includeTaskTool(['unlinked'], codexRow)).toEqual(['unlinked', 'codex'])

    // Excluded status and priority while tool already matches -> tool stays untouched
    const tools = ['unlinked'] as ('unlinked')[]
    const next = includeTaskInFilters(
      {
        tools,
        statuses: ['answering'],
        priorities: ['P1']
      },
      completedUnlinkedRow
    )
    expect(next.tools).toBe(tools)
    expect(next.statuses).toEqual(['answering', 'completed'])
    expect(next.priorities).toEqual(['P1', 'P0'])

    // Legacy undefined priority defaults to P1 consistently with filterTasks
    expect(includeTaskStatus(['answering'], unlinkedRow)).toEqual(['answering', 'unlinked'])
    expect(includeTaskPriority(['P0'], { priority: undefined })).toEqual(['P0', 'P1'])
    const alreadyP1 = ['P1'] as ('P1')[]
    expect(includeTaskPriority(alreadyP1, { priority: undefined })).toBe(alreadyP1)
  })

  it('locates calendar jump target by eventId first and falls back to title and projectName', () => {
    const byEvent = makeGanttRow({
      rowId: 'row-by-event',
      taskTitle: '原任务名',
      projectName: 'CalCode',
      plannedBlocks: [{ eventId: 'ev-123', calendarName: 'Work', startAt: 1000, endAt: 2000 }]
    })
    const byTitle = makeGanttRow({
      rowId: 'row-by-title',
      taskTitle: '无项目日程',
      projectName: ''
    })

    expect(
      findCalendarJumpRow([byTitle, byEvent], {
        eventId: 'ev-123',
        title: '改名后的日程',
        projectName: 'Other'
      })
    ).toBe(byEvent)

    expect(
      findCalendarJumpRow([byTitle, byEvent], {
        eventId: 'ev-missing',
        title: '无项目日程',
        projectName: null
      })
    ).toBe(byTitle)

    expect(
      findCalendarJumpRow([byTitle, byEvent], {
        eventId: 'ev-missing',
        title: '不存在',
        projectName: 'CalCode'
      })
    ).toBeUndefined()
  })
})
