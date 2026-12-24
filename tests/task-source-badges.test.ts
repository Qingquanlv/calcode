import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { groupRowsByMode } from '../src/renderer/src/utils/gantt-math'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import {
  isTaskSourceKind,
  resolveTaskSourceKind,
  type GanttRow,
  type TaskSourceKind,
  type TriageQueueItem
} from '../src/shared/types'

afterEach(() => initializeLanguage('system', 'zh-CN'))

function makeRow(overrides: Partial<GanttRow> = {}): GanttRow {
  return {
    rowId: 'row-1',
    taskKey: 'calcode::task-1',
    projectName: 'calcode',
    taskTitle: '展示任务来源标签',
    tagId: null,
    tagName: null,
    priority: 'P1',
    plannedBlocks: [],
    tool: null,
    sessionId: null,
    sessionTitle: null,
    bindingSource: 'none',
    status: 'unlinked',
    startedAt: null,
    endedAt: null,
    turns: [],
    summary: null,
    ...overrides
  }
}

function makeTriageItem(overrides: Partial<TriageQueueItem> = {}): TriageQueueItem {
  return {
    itemId: 'codex:sess-1',
    rowId: 'row-1',
    taskKey: 'calcode::task-1',
    eventId: 'ev-1',
    tagId: 'tag-1',
    tagName: '标签',
    projectName: 'calcode',
    taskTitle: '排查来源展示',
    tool: 'codex',
    sessionId: 'sess-1',
    hasSession: true,
    status: 'questioning',
    category: 'questioning',
    priority: 'P0',
    score: 100,
    reasons: ['等待确认'],
    waitingSinceAt: 1_700_000_000_000,
    lastMessageTs: 1_700_000_000_000,
    startAt: 1_700_000_000_000,
    plannedEndAt: 1_700_003_600_000,
    canDirectReply: true,
    latestPromptSnippet: '请确认方案',
    lastReplyError: null,
    analysis: null,
    analyzing: false,
    automation: null,
    ...overrides
  }
}

describe('task source badges (github / gitlab / manual + fallback)', () => {
  it('resolves valid task sources and falls back to manual when missing or invalid', () => {
    expect(isTaskSourceKind('github')).toBe(true)
    expect(isTaskSourceKind('gitlab')).toBe(true)
    expect(isTaskSourceKind('manual')).toBe(true)
    expect(isTaskSourceKind('jira')).toBe(false)
    expect(isTaskSourceKind(null)).toBe(false)

    expect(resolveTaskSourceKind('github')).toBe('github')
    expect(resolveTaskSourceKind('  GitLab  ')).toBe('gitlab')
    expect(resolveTaskSourceKind('manual')).toBe('manual')
    expect(resolveTaskSourceKind(undefined)).toBe('manual')
    expect(resolveTaskSourceKind(null)).toBe('manual')
    expect(resolveTaskSourceKind('')).toBe('manual')
    expect(resolveTaskSourceKind('unknown-source')).toBe('manual')
  })

  it('propagates task sourceKind through AppCacheDb, WorkTaskService, and BoardOrchestrator with manual fallback', async () => {
    const cache = new AppCacheDb(':memory:')
    const nowMs = 1_700_000_000_000
    try {
      const workTaskService = new WorkTaskService({ cache, now: () => nowMs })
      const gh = workTaskService.createScheduledTask({
        title: '实现 GitHub 来源透传',
        tagName: 'GitHub Issue 同步',
        sourceKind: 'github',
        sourceRef: 'acme/calcode#42',
        priority: 'P0',
        startAt: nowMs,
        endAt: nowMs + 3_600_000,
        autoCreateSession: false
      })
      const gl = workTaskService.createScheduledTask({
        title: '实现 GitLab 来源透传',
        tagName: 'GitLab MR 评审',
        sourceKind: 'gitlab',
        sourceRef: 'acme/calcode!17',
        priority: 'P1',
        startAt: nowMs,
        endAt: nowMs + 3_600_000,
        autoCreateSession: false
      })
      const manual = workTaskService.createScheduledTask({
        title: '实现手动来源兜底',
        tagName: '本地手动任务',
        sourceKind: 'manual',
        priority: 'P2',
        startAt: nowMs,
        endAt: nowMs + 3_600_000,
        autoCreateSession: false
      })

      // Unlinked calendar event (no automation record) must fall back to 'manual'
      const standaloneEvent = cache.createLocalCalendarEvent({
        projectName: 'calcode',
        title: '无标签独立日程',
        startAt: nowMs,
        endAt: nowMs + 1_800_000
      })

      expect(cache.getCalendarAutomation(gh.event.eventId)?.sourceKind).toBe('github')
      expect(cache.getCalendarAutomation(gl.event.eventId)?.sourceKind).toBe('gitlab')
      expect(cache.getCalendarAutomation(manual.event.eventId)?.sourceKind).toBe('manual')
      expect(cache.listCalendarAutomationsForTag(gh.tag!.id)[0]?.sourceKind).toBe('github')

      const orchestrator = new BoardOrchestrator({
        cache,
        settingsStore: {
          getAgentSettings: () => ({ enabledAgents: {}, agentModes: {} })
        } as never,
        adapters: {} as never,
        now: () => nowMs
      })
      const board = await orchestrator.queryBoard(nowMs - 60_000, nowMs + 7_200_000)

      const byTitle = new Map(board.rows.map((r) => [r.taskTitle, r]))
      expect(byTitle.get('实现 GitHub 来源透传')?.sourceKind).toBe('github')
      expect(byTitle.get('实现 GitLab 来源透传')?.sourceKind).toBe('gitlab')
      expect(byTitle.get('实现手动来源兜底')?.sourceKind).toBe('manual')
      expect(byTitle.get(standaloneEvent.title)?.sourceKind).toBe('manual')

      const listed = await orchestrator.listTaskRows(byTitle.get('实现 GitLab 来源透传')!.taskKey)
      expect(listed[0]?.sourceKind).toBe('gitlab')
    } finally {
      cache.close()
    }
  })

  it('renders task source alongside priority in TaskMetaBadges, task list, group cards, and triage card', async () => {
    const [
      { TaskMetaBadges, TaskSourceBadge },
      { GroupHeader, ProjectGroupTable },
      { TriageInboxPanel }
    ] = await Promise.all([
      vi.importActual<{
        TaskMetaBadges: ComponentType<Record<string, unknown>>
        TaskSourceBadge: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/TaskMetaBadges'),
      vi.importActual<{
        GroupHeader: ComponentType<Record<string, unknown>>
        ProjectGroupTable: ComponentType<Record<string, unknown>>
      }>('../src/renderer/src/components/ProjectGroupTable'),
      vi.importActual<{ TriageInboxPanel: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/TriageInboxPanel'
      )
    ])

    // 1. TaskMetaBadges & TaskSourceBadge cover github, gitlab, manual, and missing fallback
    const sources: Array<[TaskSourceKind | undefined, string, string]> = [
      ['github', 'GitHub', 'github'],
      ['gitlab', 'GitLab', 'gitlab'],
      ['manual', '手动', 'manual'],
      [undefined, '手动', 'manual']
    ]
    for (const [sourceKind, expectedText, expectedAttr] of sources) {
      const html = renderToStaticMarkup(
        createElement(TaskMetaBadges, { priority: 'P0', sourceKind })
      )
      expect(html).toContain(`data-task-source="${expectedAttr}"`)
      expect(html).toContain(`>${expectedText}<`)
      expect(html).toContain('>P0<')
    }

    // English localization for manual & missing fallback
    setLanguagePreference('en')
    const enFallbackHtml = renderToStaticMarkup(
      createElement(TaskSourceBadge, { sourceKind: null })
    )
    expect(enFallbackHtml).toContain('data-task-source="manual"')
    expect(enFallbackHtml).toContain('>Manual<')
    expect(enFallbackHtml).toContain('Task source: Manual')
    setLanguagePreference('zh-CN')

    // 2. Task list rows & group cards (both tag mode and project mode)
    const rows: GanttRow[] = [
      makeRow({
        rowId: 'r-gh',
        taskKey: 'calcode::gh',
        tagId: 'tag-gh',
        tagName: 'GitHub 标签',
        taskTitle: 'GitHub 子任务',
        priority: 'P0',
        sourceKind: 'github'
      }),
      makeRow({
        rowId: 'r-gl',
        taskKey: 'calcode::gl',
        taskTitle: 'GitLab 独立任务',
        priority: 'P1',
        sourceKind: 'gitlab'
      }),
      makeRow({
        rowId: 'r-missing',
        taskKey: 'calcode::missing',
        taskTitle: '缺省来源任务',
        priority: 'P2',
        sourceKind: undefined
      })
    ]

    const taskGroups = groupRowsByMode(rows, 'task')
    expect(taskGroups[0]?.groupKind).toBe('tag')
    expect(taskGroups[0]?.projectName).toBe('GitHub 标签')
    expect(taskGroups[1]?.isUnassigned).toBe(true)
    expect(taskGroups[1]?.rows.map((r) => r.rowId)).toEqual(['r-gl', 'r-missing'])

    // Group card header renders clean tag pill (priority and source live on individual task rows)
    const ghHeaderHtml = renderToStaticMarkup(
      createElement(GroupHeader, {
        group: taskGroups[0]!,
        collapsed: false,
        onToggle: vi.fn()
      })
    )
    expect(ghHeaderHtml).toContain('data-gantt-group-kind="tag"')
    expect(ghHeaderHtml).toContain('GitHub 标签')
    expect(ghHeaderHtml).not.toContain('data-task-source=')
    expect(ghHeaderHtml).not.toContain('data-task-priority=')

    // Full task list renders GitHub (row), GitLab (row), and fallback 手动 (row) alongside task priorities
    const tableHtml = renderToStaticMarkup(
      createElement(ProjectGroupTable, {
        groups: taskGroups,
        width: 460,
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
    expect(tableHtml).toContain('data-task-source="github"')
    expect(tableHtml).toContain('>GitHub<')
    expect(tableHtml).toContain('>P0<')
    expect(tableHtml).toContain('data-task-source="gitlab"')
    expect(tableHtml).toContain('>GitLab<')
    expect(tableHtml).toContain('data-task-source="manual"')
    expect(tableHtml).toContain('>手动<')

    // 3. Triage decision card shows source + priority (and fallback when missing)
    const triageGithubHtml = renderToStaticMarkup(
      createElement(TriageInboxPanel, {
        visible: true,
        items: [makeTriageItem({ sourceKind: 'github', priority: 'P0' })],
        onRefresh: vi.fn(),
        onOpenTaskTab: vi.fn(),
        onOpenNativeByRowId: vi.fn(),
        onDeepDiveInMainChat: vi.fn(),
        onBoardChanged: vi.fn(),
        onToast: vi.fn()
      })
    )
    expect(triageGithubHtml).toContain('data-task-source="github"')
    expect(triageGithubHtml).toContain('>GitHub<')
    expect(triageGithubHtml).toContain('>P0<')

    const triageFallbackHtml = renderToStaticMarkup(
      createElement(TriageInboxPanel, {
        visible: true,
        items: [makeTriageItem({ sourceKind: undefined, priority: 'P2' })],
        onRefresh: vi.fn(),
        onOpenTaskTab: vi.fn(),
        onOpenNativeByRowId: vi.fn(),
        onDeepDiveInMainChat: vi.fn(),
        onBoardChanged: vi.fn(),
        onToast: vi.fn()
      })
    )
    expect(triageFallbackHtml).toContain('data-task-source="manual"')
    expect(triageFallbackHtml).toContain('>手动<')
    expect(triageFallbackHtml).toContain('>P2<')
  })
})
