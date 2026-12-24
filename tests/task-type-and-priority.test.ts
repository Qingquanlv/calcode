import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { executeCalCodeTool } from '../src/main/services/calcode-tools'
import { SettingsStore } from '../src/main/services/settings-store'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { groupRowsByMode } from '../src/renderer/src/utils/gantt-math'
import {
  ALL_PRIORITY_VALUES,
  ALL_STATUS_VALUES,
  ALL_TOOL_VALUES
} from '../src/renderer/src/utils/task-filters'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import type { GanttRow } from '../src/shared/types'

afterEach(() => initializeLanguage('system', 'zh-CN'))

describe('flat Task + Tag migration & priority integration', () => {
  it('migrates legacy work_tasks SQLite schemas into tags + calendar_event_automation and drops work_tasks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-task-type-'))
    const dbPath = join(dir, 'legacy.sqlite')
    try {
      // Simulate legacy work_tasks + calendar_event_automation schema
      const raw = new DatabaseSync(dbPath)
      raw.exec(`
        CREATE TABLE work_tasks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          project_id TEXT,
          project_name TEXT,
          source_kind TEXT NOT NULL DEFAULT 'manual',
          source_ref TEXT,
          source_url TEXT,
          description TEXT NOT NULL DEFAULT '',
          priority TEXT NOT NULL DEFAULT 'P1',
          status TEXT NOT NULL DEFAULT 'open',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE calendar_event_automation (
          event_id TEXT PRIMARY KEY,
          project_id TEXT,
          project_name TEXT,
          project_path TEXT,
          task_id TEXT,
          task_title TEXT,
          priority_override TEXT,
          agent_tool TEXT,
          agent_model TEXT,
          agent_effort TEXT,
          auto_create_session INTEGER NOT NULL DEFAULT 0,
          create_worktree INTEGER NOT NULL DEFAULT 0,
          base_branch TEXT,
          worktree_branch TEXT,
          worktree_path TEXT,
          launch_mode TEXT NOT NULL DEFAULT 'scheduled',
          status TEXT NOT NULL DEFAULT 'pending',
          created_session_id TEXT,
          triggered_at INTEGER,
          last_error TEXT,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO work_tasks (id, title, source_kind, source_ref, source_url, description, priority, status, created_at, updated_at)
        VALUES ('task-legacy', '旧版任务', 'github', 'acme/repo#12', 'https://github.com/acme/repo/issues/12', 'legacy desc', 'P0', 'open', 1000, 1000);
        INSERT INTO calendar_event_automation (event_id, task_id, task_title, priority_override, agent_tool, auto_create_session, create_worktree, status, updated_at)
        VALUES ('ev-legacy', 'task-legacy', '旧版任务', 'P0', 'codex', 0, 0, 'pending', 1000);
      `)
      raw.close()

      const cache = new AppCacheDb(dbPath)
      try {
        // work_tasks table is migrated into tags and dropped
        const migratedTag = cache.getTag('task-legacy')
        expect(migratedTag).toMatchObject({ id: 'task-legacy', name: '旧版任务' })

        // calendar_event_automation inherits source/priority/description/tag directly
        const migratedAuto = cache.getCalendarAutomation('ev-legacy')
        expect(migratedAuto).toMatchObject({
          tagId: 'task-legacy',
          tagName: '旧版任务',
          priority: 'P0',
          sourceKind: 'github',
          sourceRef: 'acme/repo#12',
          sourceUrl: 'https://github.com/acme/repo/issues/12',
          description: 'legacy desc'
        })

        const ev = cache.createLocalCalendarEvent({
          title: '定位并补齐回归测试',
          startAt: 10_000,
          endAt: 70_000
        })
        const saved = cache.upsertCalendarAutomation(ev.eventId, {
          projectId: null,
          tagId: migratedTag!.id,
          tagName: migratedTag!.name,
          priority: 'P2',
          agentTool: 'codex',
          autoCreateSession: false,
          createWorktree: false
        })
        expect(saved.tagId).toBe(migratedTag!.id)
        expect(saved.tagName).toBe('旧版任务')
        expect(saved.priority).toBe('P2')

        // Lowering migrated P0 back to P1 must persist across subsequent AppCacheDb restarts
        cache.updateCalendarAutomationPriority('ev-legacy', 'P1')
        expect(cache.getCalendarAutomation('ev-legacy')?.priority).toBe('P1')
      } finally {
        cache.close()
      }

      const reopened = new AppCacheDb(dbPath)
      try {
        expect(reopened.getCalendarAutomation('ev-legacy')?.priority).toBe('P1')
      } finally {
        reopened.close()
      }

      // Verify legacy work_tasks table was dropped
      const verifyRaw = new DatabaseSync(dbPath)
      const tableRow = verifyRaw
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_tasks'")
        .get()
      verifyRaw.close()
      expect(tableRow).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('propagates priority through WorkTaskService, Gantt grouping, TopToolbar filters, and TaskMetaBadges without static taskType UI', async () => {
    const [{ GroupHeader }, { TaskMetaBadges }, { TopToolbar }] = await Promise.all([
      vi.importActual<{ GroupHeader: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/ProjectGroupTable'
      ),
      vi.importActual<{ TaskMetaBadges: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/TaskMetaBadges'
      ),
      vi.importActual<{ TopToolbar: ComponentType<Record<string, unknown>> }>(
        '../src/renderer/src/components/TopToolbar'
      )
    ])
    const cache = new AppCacheDb(':memory:')
    try {
      const workTaskService = new WorkTaskService({ cache, now: () => 1_700_000_000_000 })
      const tag = cache.upsertTag({ name: '修复甘特图筛选计数联动' })
      const created = workTaskService.createScheduledTask({
        title: '保留优先级筛选器',
        tagId: tag.id,
        priority: 'P0',
        agentTool: 'codex',
        autoCreateSession: false
      })
      expect(created.automation.priority).toBe('P0')
      expect(created.automation.tagId).toBe(tag.id)

      // Gantt tag-mode group header carries clean Tag label without static taskType
      const ganttRow: GanttRow = {
        rowId: 'r-1',
        taskKey: 'calcode::fix-filter',
        projectName: 'calcode',
        taskTitle: created.event.title,
        tagId: tag.id,
        tagName: tag.name,
        priority: created.automation.priority,
        plannedBlocks: [],
        tool: 'codex',
        sessionId: 'sess-1',
        sessionTitle: created.event.title,
        bindingSource: 'manual',
        status: 'answered',
        startedAt: 1_700_000_000_000,
        endedAt: 1_700_000_060_000,
        turns: [],
        summary: null
      }
      const groups = groupRowsByMode([ganttRow], 'task')
      expect(groups[0]).not.toHaveProperty('taskType')
      expect(groups[0]?.projectName).toBe(tag.name)

      const groupHtml = renderToStaticMarkup(
        createElement(GroupHeader, {
          group: groups[0]!,
          collapsed: false,
          onToggle: vi.fn()
        })
      )
      expect(groupHtml).not.toContain('bug-fix')
      expect(groupHtml).not.toContain('feature')
      expect(groupHtml).toContain(`>${tag.name}<`)

      // TopToolbar renders All priorities without a Type filter menu
      const renderToolbar = (priorityFilter = ALL_PRIORITY_VALUES) =>
        renderToStaticMarkup(
          createElement(TopToolbar, {
            toolFilter: ALL_TOOL_VALUES,
            toolCounts: { codex: 1 },
            onToolFilterChange: vi.fn(),
            statusFilter: ALL_STATUS_VALUES,
            statusCounts: { answered: 1 },
            onStatusFilterChange: vi.fn(),
            priorityFilter,
            priorityCounts: { P0: 1, P1: 2 },
            onPriorityFilterChange: vi.fn(),
            onResetFilters: vi.fn(),
            lastSyncedAt: 0,
            isRefreshing: false,
            warnings: [],
            onRefreshSessions: vi.fn()
          })
        )

      expect(renderToolbar()).not.toContain('全部类型')
      expect(renderToolbar()).toContain('全部优先级')
      expect(renderToolbar(['P0'])).toContain('aria-description="P0"')

      setLanguagePreference('en')
      expect(renderToolbar()).not.toContain('All types')
      expect(renderToolbar()).toContain('All priorities')

      // TaskMetaBadges renders only priority (and optional source badge if passed) without bug-fix/feature pills
      const invertedHtml = renderToStaticMarkup(
        createElement(TaskMetaBadges, {
          priority: 'P0',
          sourceLabel: 'GitHub',
          size: 'xs',
          inverted: true
        })
      )
      expect(invertedHtml).toContain('bg-white/20')
      expect(invertedHtml).not.toContain('bug-fix')
      expect(invertedHtml).not.toContain('feature')
      expect(invertedHtml).toContain('GitHub')
      expect(invertedHtml).toContain('P0')
    } finally {
      cache.close()
    }
  })

  it('exposes and updates task priority in Main Chat calendar and board tools', async () => {
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache)
    try {
      const startAt = Date.parse('2026-12-23T10:00:00+08:00')
      const endAt = startAt + 3_600_000
      const createdEv = cache.createLocalCalendarEvent({
        title: '验证 AI 工具优先级读写',
        startAt,
        endAt
      })
      const ctx = {
        cache,
        settingsStore,
        defaultWindowStart: startAt - 3_600_000,
        defaultWindowEnd: endAt + 3_600_000,
        nowMs: startAt,
        getBoard: async () => ({
          window: { start: startAt - 3_600_000, end: endAt + 3_600_000 },
          rows: [
            {
              rowId: 'r-tool-prio',
              taskKey: 't-tool-prio',
              projectName: 'calcode',
              taskTitle: '验证 AI 工具优先级读写',
              priority: 'P0' as const,
              plannedBlocks: [],
              tool: 'codex' as const,
              sessionId: 's-1',
              sessionTitle: '验证 AI 工具优先级读写',
              bindingSource: 'manual' as const,
              status: 'answered' as const,
              startedAt: startAt,
              endedAt: endAt,
              turns: [],
              summary: null
            }
          ],
          warnings: [],
          lastSyncedAt: startAt
        }),
        getSessionDetail: async () => ({ state: null, summary: null }),
        searchSessions: async () => [],
        seenRows: new Map(),
        calendarActions: [],
        undoEntries: [],
        loadedSkill: null
      }

      const listedTasks = await executeCalCodeTool('list_tasks', {}, ctx)
      expect(listedTasks.ok).toBe(true)
      expect((listedTasks.result as { tasks: Array<{ priority: string }> }).tasks[0]?.priority).toBe('P0')

      const updated = await executeCalCodeTool(
        'update_calendar_event',
        {
          eventId: createdEv.eventId,
          title: '验证 AI 工具优先级读写',
          startAt: '2026-12-23T10:00:00+08:00',
          endAt: '2026-12-23T11:00:00+08:00',
          priority: 'P0'
        },
        ctx
      )
      expect(updated.ok).toBe(true)
      expect((updated.result as { priority: string }).priority).toBe('P0')
      expect(cache.getCalendarAutomation(createdEv.eventId)?.priority).toBe('P0')
      expect(ctx.undoEntries.at(-1)).toMatchObject({
        kind: 'restore_updated',
        eventId: createdEv.eventId,
        hadAutomation: false,
        previousPriority: null
      })

      const listedEvents = await executeCalCodeTool('list_calendar_events', {}, ctx)
      expect(listedEvents.ok).toBe(true)
      expect(
        (listedEvents.result as { events: Array<{ eventId: string; priority: string }> }).events.find(
          (e) => e.eventId === createdEv.eventId
        )?.priority
      ).toBe('P0')
    } finally {
      cache.close()
    }
  })
})
