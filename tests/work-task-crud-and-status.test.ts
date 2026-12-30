import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { computeCalendarRange } from '../src/renderer/src/utils/calendar-range'
import { groupRowsByMode, UNASSIGNED_TASK_GROUP_KEY } from '../src/renderer/src/utils/gantt-math'
import {
  ALL_PRIORITY_VALUES,
  ALL_SOURCE_VALUES,
  ALL_STATUS_VALUES,
  ALL_TOOL_VALUES,
  collectBoardTagOptions,
  DEFAULT_STATUS_VALUES,
  filterTagOptions,
  filterTasks,
  includeTaskTag,
  loadTaskViewState,
  saveTaskViewState,
  sortTagsForSelect,
  sortTaskRows,
  UNTAGGED_FILTER_VALUE
} from '../src/renderer/src/utils/task-filters'
import { PRIORITY_META, STATUS_META, TASK_SOURCE_META } from '../src/renderer/src/utils/ui-tokens'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import type { GanttRow, SessionStatus, TagRecord } from '../src/shared/types'

afterEach(() => {
  initializeLanguage('system', 'zh-CN')
})

function makeRow(overrides: Partial<GanttRow> & Pick<GanttRow, 'rowId' | 'taskTitle'>): GanttRow {
  return {
    taskKey: overrides.rowId,
    projectName: 'CalCode',
    tagId: null,
    tagName: null,
    priority: 'P1',
    sourceKind: 'manual',
    plannedBlocks: [],
    tool: null,
    sessionId: null,
    sessionTitle: null,
    bindingSource: 'none',
    status: 'unlinked',
    startedAt: null,
    endedAt: null,
    lastMessageTs: null,
    turns: [],
    summary: null,
    ...overrides
  }
}

describe('Tag CRUD consistency, duplicate validation & delete linkage', () => {
  it('validates duplicate tags per project on create and edit while allowing cross-project reuse and reflecting renames', () => {
    const db = new AppCacheDb(':memory:')
    try {
      const projA = db.upsertProjectByPath('/tmp/repo-a', 'RepoA')
      const projB = db.upsertProjectByPath('/tmp/repo-b', 'RepoB')

      const t1 = db.upsertTag({ name: 'Optimize Task CRUD', projectId: projA.id })

      // Same project, different case & extra whitespace -> rejected
      expect(() =>
        db.upsertTag({ name: '  optimize   task crud  ', projectId: projA.id })
      ).toThrow(/已存在同名标签/)

      // Different project or unlinked project -> allowed
      const tOtherProj = db.upsertTag({ name: 'Optimize Task CRUD', projectId: projB.id })
      const tNoProj = db.upsertTag({ name: 'Optimize Task CRUD', projectId: null })
      expect(tOtherProj.id).not.toBe(t1.id)
      expect(tNoProj.id).not.toBe(t1.id)

      // Duplicate among unlinked tags -> rejected
      expect(() =>
        db.upsertTag({ name: 'optimize task crud', projectId: null })
      ).toThrow(/已存在同名标签/)

      // Editing self (same name) -> allowed
      const updatedSelf = db.upsertTag({ id: t1.id, name: 'Optimize Task CRUD', projectId: projA.id })
      expect(updatedSelf.id).toBe(t1.id)

      // Editing a second tag to collide with t1 -> rejected
      const t2 = db.upsertTag({ name: 'Calendar Icons', projectId: projA.id })
      expect(() =>
        db.upsertTag({ id: t2.id, name: 'optimize task crud', projectId: projA.id })
      ).toThrow(/已存在同名标签/)

      // Editing a non-existent tag ID -> rejected
      expect(() =>
        db.upsertTag({ id: 'tag-does-not-exist', name: 'Ghost' })
      ).toThrow(/未找到指定的标签/)

      // Renaming tag immediately reflects on linked automations
      const ev = db.createLocalCalendarEvent({
        projectName: projA.name,
        title: 'Task A',
        startAt: 1_700_000_000_000,
        endAt: 1_700_003_600_000
      })
      db.upsertCalendarAutomation(ev.eventId, {
        projectId: projA.id,
        projectName: projA.name,
        tagId: t1.id,
        priority: 'P0',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      db.upsertTag({ id: t1.id, name: 'Renamed Task CRUD', projectId: projA.id })
      expect(db.getCalendarAutomation(ev.eventId)).toMatchObject({
        tagId: t1.id,
        tagName: 'Renamed Task CRUD',
        priority: 'P0'
      })
    } finally {
      db.close()
    }
  })

  it('detaches tasks & refreshes calendar tasks on safe delete, and cascades writable blocks while guarding running tasks and read-only events', async () => {
    const db = new AppCacheDb(':memory:')
    const nowMs = 1_766_300_000_000
    try {
      const service = new WorkTaskService({ cache: db, now: () => nowMs })

      // 1. Safe detach (deleteTasks: false)
      const standaloneTag = db.upsertTag({ name: 'Tag Only Block' })
      const standalone = service.createScheduledTask({
        title: 'No project or agent block',
        tagId: standaloneTag.id,
        autoCreateSession: false,
        startAt: nowMs,
        endAt: nowMs + 3_600_000
      })
      expect(db.listAllTasks().some((t) => t.taskTitle === 'No project or agent block')).toBe(true)

      const detachedRes = await service.deleteTag({ tagId: standaloneTag.id, deleteTasks: false })
      expect(detachedRes).toMatchObject({
        ok: true,
        deletedTagId: standaloneTag.id,
        detachedEventIds: [standalone.event.eventId],
        deletedEventIds: [],
        skippedReadOnlyEventIds: []
      })
      expect(db.getTag(standaloneTag.id)).toBeNull()
      expect(db.getCalendarAutomation(standalone.event.eventId)?.tagId).toBeNull()
      // Event stays on calendar, but since it has no project/agent/tag link, orphan task block is removed from Gantt
      expect(db.getEffectiveCalendarEvents().some((e) => e.eventId === standalone.event.eventId)).toBe(true)
      expect(db.listAllTasks().some((t) => t.taskTitle === 'No project or agent block')).toBe(false)

      // 2. Cascade delete blocked while a task is running
      const proj = db.upsertProjectByPath('/tmp/calcode-cascade', 'CalCode')
      const activeTag = db.upsertTag({ name: 'Cascade Guard Tag', projectId: proj.id })
      const active = service.createScheduledTask({
        title: 'Running Subtask',
        tagId: activeTag.id,
        projectId: proj.id,
        agentTool: 'codex',
        autoCreateSession: false,
        startAt: nowMs,
        endAt: nowMs + 3_600_000
      })
      db.updateCalendarAutomationRuntime(active.event.eventId, {
        status: 'created',
        runState: 'running',
        createdSessionId: 'sess-running'
      })

      const blocked = await service.deleteTag({ tagId: activeTag.id, deleteTasks: true })
      expect(blocked.ok).toBe(false)
      expect(blocked.error).toContain('运行中')
      expect(db.getTag(activeTag.id)).not.toBeNull()
      expect(db.getEffectiveCalendarEvents().some((e) => e.eventId === active.event.eventId)).toBe(true)

      // 3. Once task stops/completes, cascade delete removes writable local blocks and preserves read-only events
      db.updateCalendarAutomationRuntime(active.event.eventId, {
        runState: 'completed',
        closedAt: nowMs
      })
      // Add a read-only synced event linked to the same tag
      const localCache = db.getLocalCalendarCache()
      db.saveLocalCalendarCache({
        ...localCache,
        events: [
          ...localCache.events,
          {
            eventId: 'ro-ev-1',
            baseEventId: 'ro-ev-1',
            title: 'Read Only Holiday Block',
            projectName: proj.name,
            calendarName: 'Subscribed',
            calendarType: 'subscription',
            startAt: nowMs + 7_200_000,
            endAt: nowMs + 10_800_000,
            allDay: false,
            notes: '',
            isRecurring: false,
            isReadOnly: true
          }
        ]
      })
      db.upsertCalendarAutomation('ro-ev-1', {
        projectId: proj.id,
        projectName: proj.name,
        tagId: activeTag.id,
        agentTool: null,
        autoCreateSession: false,
        createWorktree: false
      })

      const cascaded = await service.deleteTag({ tagId: activeTag.id, deleteTasks: true })
      expect(cascaded.ok).toBe(true)
      expect(cascaded.deletedEventIds).toContain(active.event.eventId)
      expect(cascaded.skippedReadOnlyEventIds).toEqual(['ro-ev-1'])
      expect(db.getTag(activeTag.id)).toBeNull()
      expect(db.getEffectiveCalendarEvents().some((e) => e.eventId === active.event.eventId)).toBe(false)
      expect(db.getEffectiveCalendarEvents().some((e) => e.eventId === 'ro-ev-1')).toBe(true)
      expect(db.getCalendarAutomation('ro-ev-1')?.tagId).toBeNull()
    } finally {
      db.close()
    }
  })
})

describe('Task filtering, sorting, WorkTask ordering & state persistence across refresh', () => {
  it('filters by sourceKind and search query with cross-faceted counts and sorts rows/groups deterministically', () => {
    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r-p2-completed',
        taskTitle: 'Archive old scripts',
        projectName: 'Core',
        tagId: 'wt-1',
        tagName: 'Cleanup',
        priority: 'P2',
        sourceKind: 'manual',
        status: 'completed',
        startedAt: 1000,
        lastMessageTs: 1500
      }),
      makeRow({
        rowId: 'r-p0-error',
        taskTitle: 'Fix login crash',
        projectName: 'Auth',
        tagId: 'wt-2',
        tagName: 'Login Reliability',
        priority: 'P0',
        sourceKind: 'github',
        status: 'error',
        tool: 'codex',
        startedAt: 3000,
        lastMessageTs: 5000
      }),
      makeRow({
        rowId: 'r-p1-answered',
        taskTitle: 'Review GitLab MR #12',
        projectName: 'Auth',
        priority: 'P1',
        sourceKind: 'gitlab',
        status: 'answered',
        tool: 'claude-code',
        startedAt: 2000,
        lastMessageTs: 9000
      })
    ]

    const bySource = filterTasks(rows, ALL_TOOL_VALUES, ALL_STATUS_VALUES, ALL_PRIORITY_VALUES, ['gitlab'])
    expect(bySource.filteredRows.map((r) => r.rowId)).toEqual(['r-p1-answered'])
    expect(bySource.sourceCounts).toEqual({ manual: 1, github: 1, gitlab: 1 })

    const byQuery = filterTasks(rows, ALL_TOOL_VALUES, ALL_STATUS_VALUES, ALL_PRIORITY_VALUES, ALL_SOURCE_VALUES, 'auth')
    expect(byQuery.filteredRows.map((r) => r.rowId)).toEqual(['r-p0-error', 'r-p1-answered'])

    expect(sortTaskRows(rows, 'priority').map((r) => r.rowId)).toEqual([
      'r-p0-error',
      'r-p1-answered',
      'r-p2-completed'
    ])
    expect(sortTaskRows(rows, 'time').map((r) => r.rowId)).toEqual([
      'r-p2-completed',
      'r-p1-answered',
      'r-p0-error'
    ])
    expect(sortTaskRows(rows, 'recent').map((r) => r.rowId)).toEqual([
      'r-p1-answered',
      'r-p0-error',
      'r-p2-completed'
    ])

    // Grouped sorting keeps unassigned group pinned at the bottom in task mode
    const groupsByPriority = groupRowsByMode(rows, 'task', 'priority')
    expect(groupsByPriority.map((g) => g.groupKey)).toEqual([
      'task:wt-2',
      'task:wt-1',
      UNASSIGNED_TASK_GROUP_KEY
    ])
  })

  it('sorts Tags for dropdown with matching project first, then recency and name', () => {
    const makeTag = (overrides: Partial<TagRecord> & Pick<TagRecord, 'id' | 'name'>): TagRecord => ({
      projectId: null,
      projectName: null,
      createdAt: 1000,
      updatedAt: 1000,
      ...overrides
    })

    const tags = [
      makeTag({ id: 'other-new', name: 'Other Proj New', projectId: 'p2', updatedAt: 9000 }),
      makeTag({ id: 'curr-old', name: 'Current Proj Old', projectId: 'p1', updatedAt: 2000 }),
      makeTag({ id: 'curr-new', name: 'Current Proj New', projectId: 'p1', updatedAt: 8000 })
    ]

    expect(sortTagsForSelect(tags, 'p1').map((t) => t.id)).toEqual([
      'curr-new',
      'curr-old',
      'other-new'
    ])
  })

  it('persists and sanitizes task view state across refreshes', () => {
    const map = new Map<string, string>()
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v) }
    }

    // Empty storage returns defaults
    expect(loadTaskViewState(storage)).toEqual({
      tools: [...ALL_TOOL_VALUES],
      statuses: [...DEFAULT_STATUS_VALUES],
      priorities: [...ALL_PRIORITY_VALUES],
      sources: [...ALL_SOURCE_VALUES],
      sortBy: 'default',
      openTaskTabIds: [],
      activeTaskTabId: 'main'
    })

    // Save custom filter + sort + open tab state and reload
    saveTaskViewState(
      {
        tools: ['codex', 'unlinked'],
        statuses: ['answering', 'answered'],
        priorities: ['P0'],
        sources: ['github', 'manual'],
        sortBy: 'priority',
        openTaskTabIds: ['row-1', 'row-2'],
        activeTaskTabId: 'row-2'
      },
      storage
    )
    expect(loadTaskViewState(storage)).toEqual({
      tools: ['codex', 'unlinked'],
      statuses: ['answering', 'answered'],
      priorities: ['P0'],
      sources: ['github', 'manual'],
      sortBy: 'priority',
      openTaskTabIds: ['row-1', 'row-2'],
      activeTaskTabId: 'row-2'
    })

    // Corrupted / unknown enum values sanitize cleanly without crashing
    map.set(
      'calcode.task-view-state.v1',
      JSON.stringify({
        tools: ['codex', 'unknown-tool', 'codex'],
        statuses: ['answered', 'bogus'],
        priorities: ['P0', 'P9'],
        sources: ['gitlab', 'jira'],
        sortBy: 'invalid-sort',
        openTaskTabIds: ['row-1', '', 'main'],
        activeTaskTabId: 'deleted-tab'
      })
    )
    expect(loadTaskViewState(storage)).toEqual({
      tools: ['codex'],
      statuses: ['answered'],
      priorities: ['P0'],
      sources: ['gitlab'],
      sortBy: 'default',
      openTaskTabIds: ['row-1'],
      activeTaskTabId: 'main'
    })

    map.set('calcode.task-view-state.v1', '{not-json')
    expect(loadTaskViewState(storage).sortBy).toBe('default')
  })
})

describe('Task status display optimization & badge readability', () => {
  it.each(ALL_STATUS_VALUES)('renders %s with an icon, status colors and a complete label', async status => {
    setLanguagePreference('zh-CN')
    const { TaskStatusBadge } = await vi.importActual<{
      TaskStatusBadge: ComponentType<{ status: SessionStatus }>
    }>('../src/renderer/src/components/TaskMetaBadges')
    const meta = STATUS_META[status]
    expect(meta.label).toMatch(/^\p{Script=Han}{3}$/u)
    const html = renderToStaticMarkup(createElement(TaskStatusBadge, { status }))
    expect(html).toContain(`data-task-status="${status}"`)
    expect(html).toContain(`background-color:${status === 'error' ? meta.text : meta.bg}`)
    expect(html).toMatch(/<svg\b[^>]*aria-hidden="true"/)
    expect(html).toContain(`>${meta.label}</span>`)
    expect(html).toContain(`状态：${meta.label} · ${meta.description}`)
    if (status === 'unlinked') expect(html).toContain('border-dashed')
  })

  it('uses unambiguous status labels and distinct color tokens across answering/answered/completed/cancelled/unlinked', async () => {
    expect(STATUS_META.answering.label).toBe('回答中')
    expect(STATUS_META.answered.label).toBe('已回答')
    expect(STATUS_META.completed.label).toBe('已完成')
    expect(STATUS_META.cancelled.label).toBe('已取消')
    expect(STATUS_META.unlinked.label).toBe('未关联')
    expect(STATUS_META.unlinked.dashed).toBe(true)

    // Ensure all 5 primary statuses have distinct visual colors (no cancelled vs unlinked collision)
    const primaryStatuses: SessionStatus[] = ['answering', 'answered', 'completed', 'cancelled', 'unlinked']
    expect(new Set(primaryStatuses.map((s) => STATUS_META[s].bg)).size).toBe(5)
    expect(new Set(primaryStatuses.map((s) => STATUS_META[s].text)).size).toBe(5)
    expect(new Set(primaryStatuses.map((s) => STATUS_META[s].dot)).size).toBe(5)

    // Priority P1 and Source Manual stay distinct from answering and unlinked
    expect(PRIORITY_META.P1.text).not.toBe(STATUS_META.answering.text)
    expect(TASK_SOURCE_META.manual.bg).not.toBe(STATUS_META.unlinked.bg)
    expect(TASK_SOURCE_META.manual.bg).not.toBe(PRIORITY_META.P2.bg)

    // English translations stay crisp and unambiguous
    setLanguagePreference('en')
    expect(STATUS_META.answered.label).toBe('Replied')
    expect(STATUS_META.cancelled.label).toBe('Cancelled')
    expect(STATUS_META.unlinked.label).toBe('Unlinked')
    setLanguagePreference('zh-CN')

    const [{ TaskMetaBadges }, { ProjectGroupTable }, { TopToolbar }] = await Promise.all([
      vi.importActual<{
        TaskMetaBadges: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/TaskMetaBadges'),
      vi.importActual<{ ProjectGroupTable: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/ProjectGroupTable'
      ),
      vi.importActual<{ TopToolbar: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/TopToolbar'
      )
    ])

    const metaHtml = renderToStaticMarkup(createElement(TaskMetaBadges, { priority: 'P0', sourceKind: 'github' }))
    expect(metaHtml).toContain('data-task-priority="P0"')
    expect(metaHtml).toContain('title="优先级：P0"')
    expect(metaHtml).toContain('data-task-source="github"')

    const rows: GanttRow[] = [
      makeRow({ rowId: 'r-answering', taskTitle: '执行中任务', status: 'answering', tool: 'codex', sessionId: 's1', priority: 'P0', sourceKind: 'github' }),
      makeRow({ rowId: 'r-answered', taskTitle: '待验收任务', status: 'answered', tool: 'codex', sessionId: 's2', priority: 'P1', sourceKind: 'gitlab' }),
      makeRow({ rowId: 'r-cancelled', taskTitle: '已取消任务', status: 'cancelled', tool: 'codex', sessionId: 's3', priority: 'P2', sourceKind: 'manual' }),
      makeRow({ rowId: 'r-unlinked', taskTitle: '未关联任务项', status: 'unlinked', priority: 'P1', sourceKind: 'manual' })
    ]
    const tableHtml = renderToStaticMarkup(
      createElement(ProjectGroupTable, {
        groups: groupRowsByMode(rows, 'task'),
        width: 560,
        isCollapsed: false,
        collapsedProjects: new Set<string>(),
        selectedRowId: null,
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
    expect(tableHtml).toContain('>已回答</span>')
    expect(tableHtml).toContain('data-task-status="cancelled"')
    expect(tableHtml).toContain('data-task-status="unlinked"')

    const reviewWorkbench = {
      snapshot: { tasks: [], tags: [] },
      byRow: new Map([['r-answered', { category: 'ready_review' }]]),
      affected: new Set<string>(),
      index: { tagProgress: new Map(), byTag: new Map() }
    }
    const reviewTableHtml = renderToStaticMarkup(
      createElement(ProjectGroupTable, {
        workbench: reviewWorkbench,
        groups: groupRowsByMode([rows[1]], 'task'),
        width: 560,
        isCollapsed: false,
        collapsedProjects: new Set<string>(),
        selectedRowId: null,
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
    expect(reviewTableHtml).toContain('data-task-status="ready_review"')
    expect(reviewTableHtml).toContain('background-color:#ECFDF5')
    expect(reviewTableHtml).toMatch(/data-task-status="ready_review"[^>]*><svg\b[^>]*aria-hidden="true"[^>]*>.*<\/svg><span>待验收<\/span>/)

    const toolbarHtml = renderToStaticMarkup(
      createElement(TopToolbar, {
        toolFilter: ALL_TOOL_VALUES,
        toolCounts: { codex: 3, unlinked: 1 },
        statusFilter: ALL_STATUS_VALUES,
        statusCounts: { answering: 1, answered: 1, cancelled: 1, unlinked: 1 },
        priorityFilter: ALL_PRIORITY_VALUES,
        priorityCounts: { P0: 1, P1: 2, P2: 1 },
        sourceFilter: ALL_SOURCE_VALUES,
        sourceCounts: { github: 1, gitlab: 1, manual: 2 },
        onToolFilterChange: vi.fn(),
        onStatusFilterChange: vi.fn(),
        onPriorityFilterChange: vi.fn(),
        onSourceFilterChange: vi.fn(),
        searchQuery: '',
        onSearchQueryChange: vi.fn(),
        sortBy: 'priority',
        onSortByChange: vi.fn(),
        onResetFilters: vi.fn(),
        lastSyncedAt: 0,
        isRefreshing: false,
        warnings: [],
        onRefreshSessions: vi.fn()
      })
    )
    expect(toolbarHtml).toContain('已回答')
    expect(toolbarHtml).toContain('全部来源')
    expect(toolbarHtml).toContain('按优先级')
    expect(toolbarHtml).toContain('aria-label="搜索任务/标签/项目"')
  })

  it('supports Gantt tag filtering, tag icons on tag group headers, row tag chips in project view, and detail drawer tag badges', async () => {
    const [{ ProjectGroupTable }, { TopToolbar }, { SessionDetailDrawer }] = await Promise.all([
      vi.importActual<{ ProjectGroupTable: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/ProjectGroupTable'
      ),
      vi.importActual<{ TopToolbar: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/TopToolbar'
      ),
      vi.importActual<{ SessionDetailDrawer: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/SessionDetailDrawer'
      )
    ])

    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r-tagged',
        taskTitle: '重构鉴权中间件',
        projectId: 'p1',
        linkedProjectName: 'CalCode',
        tagId: 'wt-auth',
        tagName: '#42 登录鉴权改造',
        tool: 'codex',
        sessionId: 's-auth',
        status: 'answered'
      }),
      makeRow({
        rowId: 'r-untagged',
        taskTitle: '排查日志格式',
        projectId: 'p1',
        linkedProjectName: 'CalCode',
        tagId: null,
        tagName: null,
        tool: 'codex',
        sessionId: 's-log',
        status: 'answering'
      })
    ]

    const tagOptions = collectBoardTagOptions(rows, '无标签', '未命名标签')
    expect(tagOptions).toEqual([
      { id: 'wt-auth', label: '#42 登录鉴权改造' },
      { id: UNTAGGED_FILTER_VALUE, label: '无标签', isUntagged: true }
    ])

    const filteredByTag = filterTasks(
      rows,
      ALL_TOOL_VALUES,
      ALL_STATUS_VALUES,
      ALL_PRIORITY_VALUES,
      ALL_SOURCE_VALUES,
      '',
      ['wt-auth']
    )
    expect(filteredByTag.filteredRows.map((r) => r.rowId)).toEqual(['r-tagged'])
    expect(filteredByTag.tagCounts).toEqual({ 'wt-auth': 1, [UNTAGGED_FILTER_VALUE]: 1 })

    const filteredUntagged = filterTasks(
      rows,
      ALL_TOOL_VALUES,
      ALL_STATUS_VALUES,
      ALL_PRIORITY_VALUES,
      ALL_SOURCE_VALUES,
      '',
      [UNTAGGED_FILTER_VALUE]
    )
    expect(filteredUntagged.filteredRows.map((r) => r.rowId)).toEqual(['r-untagged'])

    expect(includeTaskTag([], rows[1]!)).toEqual([])
    expect(includeTaskTag(['wt-auth'], rows[1]!)).toEqual(['wt-auth', UNTAGGED_FILTER_VALUE])

    // Tag mode marks group headers as tag groups without duplicating row tag chips
    const tagGroups = groupRowsByMode(rows, 'task')
    expect(tagGroups.every((g) => g.groupKind === 'tag')).toBe(true)
    const tagTableHtml = renderToStaticMarkup(
      createElement(ProjectGroupTable, {
        groups: tagGroups,
        width: 560,
        isCollapsed: false,
        collapsedProjects: new Set<string>(),
        selectedRowId: null,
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
    expect(tagTableHtml).toContain('data-gantt-group-kind="tag"')
    expect(tagTableHtml).not.toContain('data-row-tag-chip')

    // Project mode renders lightweight row tag chip for tagged rows
    const projectGroups = groupRowsByMode(rows, 'project')
    expect(projectGroups[0]?.groupKind).toBe('project')
    const projectTableHtml = renderToStaticMarkup(
      createElement(ProjectGroupTable, {
        groups: projectGroups,
        width: 560,
        isCollapsed: false,
        collapsedProjects: new Set<string>(),
        selectedRowId: null,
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
    expect(projectTableHtml).toContain('data-gantt-group-kind="project"')
    expect(projectTableHtml).toContain('data-row-tag-chip')
    expect(projectTableHtml).toContain('#42 登录鉴权改造')

    // SessionDetailDrawer keeps header minimal without repeating the row's tag badge
    const drawerHtml = renderToStaticMarkup(
      createElement(SessionDetailDrawer, {
        row: rows[0]!,
        drafts: new Map<string, string>(),
        nowMs: 1_700_000_000_000,
        visible: true,
        onOpenNative: vi.fn(),
        onOpenBindModal: vi.fn(),
        onUnbind: vi.fn(),
        onOpenSettings: vi.fn(),
        onSummaryUpdated: vi.fn()
      })
    )
    expect(drawerHtml).not.toContain('data-detail-tag-badge')
    expect(drawerHtml).toContain('data-detail-header-bar')

    // TopToolbar renders searchable Tag filter when tag options exist
    const toolbarWithTags = renderToStaticMarkup(
      createElement(TopToolbar, {
        toolFilter: ALL_TOOL_VALUES,
        toolCounts: { codex: 2 },
        statusFilter: ALL_STATUS_VALUES,
        statusCounts: { answered: 1, answering: 1 },
        priorityFilter: ALL_PRIORITY_VALUES,
        priorityCounts: { P1: 2 },
        sourceFilter: ALL_SOURCE_VALUES,
        sourceCounts: { manual: 2 },
        tagFilter: [],
        tagOptions,
        tagCounts: filteredByTag.tagCounts,
        onTagFilterChange: vi.fn(),
        onToolFilterChange: vi.fn(),
        onStatusFilterChange: vi.fn(),
        onPriorityFilterChange: vi.fn(),
        onSourceFilterChange: vi.fn(),
        searchQuery: '',
        onSearchQueryChange: vi.fn(),
        sortBy: 'default',
        onSortByChange: vi.fn(),
        onResetFilters: vi.fn(),
        lastSyncedAt: 0,
        isRefreshing: false,
        warnings: [],
        onRefreshSessions: vi.fn()
      })
    )
    expect(toolbarWithTags).toContain('data-tag-filter-trigger')
    expect(toolbarWithTags).toContain('aria-label="标签筛选"')
    expect(toolbarWithTags).toContain('全部标签')
  })
})

describe('Calendar page icon hierarchy & Task edit/delete modal controls', () => {
  it('renders harmonized icon sizing on CalendarView header, MiniCalendar chevrons, and Task CRUD buttons in CalendarEventModal', async () => {
    const [{ CalendarView }, { MiniCalendar }, { CalendarEventModal }] = await Promise.all([
      vi.importActual<{ CalendarView: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/CalendarView'
      ),
      vi.importActual<{ MiniCalendar: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/MiniCalendar'
      ),
      vi.importActual<{ CalendarEventModal: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/CalendarEventModal'
      )
    ])

    const dayStart = new Date(2026, 11, 23).getTime()
    const calHtml = renderToStaticMarkup(
      createElement(CalendarView, {
        sidebar: null,
        nowMs: dayStart + 10 * 3_600_000,
        calendarPullDecision: 'skipped',
        onCalendarPullDecision: vi.fn(),
        anchorMs: dayStart + 10 * 3_600_000,
        onNavigate: vi.fn(),
        range: computeCalendarRange(dayStart + 10 * 3_600_000, 'week'),
        onBoardChanged: vi.fn(),
        onSync: vi.fn(),
        shortcutsDisabled: false,
        onToast: vi.fn()
      })
    )
    // Harmonized header button heights & responsive icon scale
    expect(calHtml).toContain('size-[30px] @max-[640px]:size-[28px]')
    expect(calHtml).toContain('size-4 @max-[640px]:size-3.5')
    expect(calHtml).toContain('h-[30px] @max-[640px]:h-[28px]')

    const miniHtml = renderToStaticMarkup(
      createElement(MiniCalendar, {
        anchor: new Date(2026, 11, 23).getTime(),
        today: new Date(2026, 11, 23).getTime(),
        selection: {
          rangeStart: new Date(2026, 11, 23).getTime(),
          rangeEnd: new Date(2026, 11, 24).getTime()
        },
        events: [],
        emptyMessage: '本地暂无记录',
        onRange: vi.fn(),
        onOpenDay: vi.fn(),
        onLocate: vi.fn()
      })
    )
    expect(miniHtml).toContain('size-3.5')
    expect(miniHtml).not.toContain('width="15"')

    const nowMs = new Date(2026, 11, 23, 10, 0).getTime()
    const activeTag: TagRecord = {
      id: 'tag-edit-1',
      name: '优化日历与任务体验',
      projectId: null,
      projectName: null,
      createdAt: nowMs,
      updatedAt: nowMs
    }
    const otherTag: TagRecord = {
      id: 'tag-other-1',
      name: '历史标签',
      projectId: null,
      projectName: null,
      createdAt: nowMs - 1000,
      updatedAt: nowMs - 1000
    }

    const modalHtml = renderToStaticMarkup(
      createElement(CalendarEventModal, {
        isOpen: true,
        mode: 'edit',
        initialEvent: {
          eventId: 'ev-1',
          baseEventId: 'ev-1',
          title: '任务日程',
          projectName: null,
          calendarName: 'Work',
          calendarType: 'local',
          startAt: nowMs,
          endAt: nowMs + 3_600_000,
          allDay: false,
          notes: '',
          isRecurring: false
        },
        initialAutomation: {
          eventId: 'ev-1',
          projectId: null,
          projectName: null,
          projectPath: null,
          tagId: activeTag.id,
          tagName: activeTag.name,
          priority: 'P0',
          agentTool: null,
          agentModel: null,
          agentEffort: null,
          autoCreateSession: false,
          createWorktree: false,
          baseBranch: null,
          status: 'pending',
          updatedAt: nowMs
        },
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true, isDefault: true }],
        defaultWriteCalendar: 'Work',
        projects: [],
        tags: [otherTag, activeTag],
        agentLaunchOptions: [],
        onPickProjectFolder: vi.fn(),
        onCreateTag: vi.fn(),
        onUpdateTag: vi.fn(),
        onDeleteTag: vi.fn(),
        tagTaskCounts: { [activeTag.id]: 2 },
        onClose: vi.fn(),
        onCreate: vi.fn(),
        onUpdate: vi.fn(),
        onDelete: vi.fn()
      })
    )
    expect(modalHtml).toContain('标签（可选）')
    expect(modalHtml).toContain('data-tag-combobox-trigger')
    expect(modalHtml).toContain('data-tag-manager-trigger')
    expect(modalHtml).toContain('标签管理')
    expect(modalHtml).not.toContain('aria-label="编辑当前标签"')
    expect(modalHtml).not.toContain('aria-label="删除当前标签"')
    expect(modalHtml).toContain('aria-label="清除标签"')
    expect(modalHtml).toContain('优化日历与任务体验')
    expect(modalHtml).toContain('data-task-priority-picker')
    expect(modalHtml).toContain('aria-pressed="true" data-task-priority-option="P0"')
    expect(modalHtml).toContain('data-task-priority-option="P1"')
    expect(modalHtml).toContain('data-task-priority-option="P2"')

    // filterTagOptions groups current project and other tags, and enables inline creation
    const grouped = filterTagOptions(
      [
        { ...activeTag, id: 'a-proj', name: '前端重构', projectId: 'p1' },
        { ...activeTag, id: 'b-other', name: '接口联调', projectId: 'p2' }
      ],
      '',
      'p1',
      new Map([['p1', 'CalCode'], ['p2', 'Infra']])
    )
    expect(grouped.currentProject.map((t) => t.id)).toEqual(['a-proj'])
    expect(grouped.other.map((t) => t.id)).toEqual(['b-other'])
    expect(grouped.canCreateNew).toBe(false)

    const dupSearch = filterTagOptions(
      [{ ...activeTag, id: 'a-proj', name: '前端重构', projectId: 'p1' }],
      '  前端重构 ',
      'p1'
    )
    expect(dupSearch.exactMatch?.id).toBe('a-proj')
    expect(dupSearch.canCreateNew).toBe(false)

    const newSearch = filterTagOptions(
      [{ ...activeTag, id: 'a-proj', name: '前端重构', projectId: 'p1' }],
      '新标签',
      'p1'
    )
    expect(newSearch.canCreateNew).toBe(true)
    expect(newSearch.trimmedQuery).toBe('新标签')

    // Dashboard task & subtask tables unify grouping terminology to 标签 / 无标签
    const [{ DashboardTasks }, { DashboardSubtaskTable }] = await Promise.all([
      vi.importActual<{ DashboardTasks: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/DashboardTasks'
      ),
      vi.importActual<{ DashboardSubtaskTable: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/DashboardView'
      )
    ])

    const dashTasksHtml = renderToStaticMarkup(
      createElement(DashboardTasks, {
        tasks: [
          {
            id: 'tag-1',
            name: '#42 登录鉴权改造',
            status: 'in_progress',
            health: 88,
            onTime: true,
            doneSubtasks: 1,
            totalSubtasks: 2,
            inProgSubtasks: 1,
            todoSubtasks: 0,
            cycleMs: 3_600_000,
            plannedMs: 3_600_000,
            actualSpanMs: 3_600_000,
            actualAiMs: 1_800_000,
            totalTokens: 12_000,
            tokenEstimated: false,
            estimatedCostUsd: 0.12,
            commits: 2,
            risks: []
          },
          {
            id: 'tag-empty',
            name: '',
            status: 'todo',
            health: 100,
            onTime: true,
            doneSubtasks: 0,
            totalSubtasks: 1,
            inProgSubtasks: 0,
            todoSubtasks: 1,
            cycleMs: 0,
            plannedMs: 1_800_000,
            actualSpanMs: 0,
            actualAiMs: 0,
            totalTokens: 0,
            tokenEstimated: false,
            estimatedCostUsd: 0,
            commits: null,
            risks: []
          }
        ],
        selected: '#42 登录鉴权改造',
        onSelect: vi.fn(),
        risksOnly: false,
        onRisksOnly: vi.fn()
      })
    )
    expect(dashTasksHtml).toContain('标签投入与分布')
    expect(dashTasksHtml).toContain('聚焦标签：#42 登录鉴权改造')
    expect(dashTasksHtml).toContain('花费占比 Top 5')
    expect(dashTasksHtml).toContain('关联仓库产出')
    expect(dashTasksHtml).toContain('无标签')
    expect(dashTasksHtml).not.toContain('未分类任务')

    const dashSubtableHtml = renderToStaticMarkup(
      createElement(DashboardSubtaskTable, {
        subtasks: [
          {
            taskKey: 'k-1',
            rowId: 'r-1',
            title: '补齐鉴权单测',
            priority: 'P0',
            taskGroupName: '',
            status: 'answered',
            tool: 'codex',
            sessionId: 's-1',
            bindingSource: 'manual',
            plannedMs: 1_800_000,
            aiMs: 600_000,
            waitMs: 100_000,
            askMs: 0,
            turns: 2,
            totalTokens: 4_000,
            tokenEstimated: false,
            estimatedCostUsd: 0.05,
            overdueMs: 0,
            risks: []
          }
        ],
        busyKey: null
      })
    )
    expect(dashSubtableHtml).toContain('任务 &amp; 标签')
    expect(dashSubtableHtml).toContain('data-task-priority="P0"')
    expect(dashSubtableHtml).toContain('无标签')
    expect(dashSubtableHtml).not.toContain('未分类任务')
    expect(dashSubtableHtml).not.toContain('子任务')
  })
})
