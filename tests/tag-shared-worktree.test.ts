import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { createGitWorktree, removeGitWorktree } from '../src/main/services/project-git-service'
import { WorkTaskService } from '../src/main/services/work-task-service'
import {
  buildTagSharedWorktreeNames,
  canReuseCalendarWorktree
} from '../src/shared/calendar-events'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import type { CalendarEventAutomation, CalendarEventItem, ProjectRecord, TagRecord } from '../src/shared/types'

const tempDirs: string[] = []

afterEach(() => {
  initializeLanguage('system', 'zh-CN')
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // Ignore cleanup errors on transient temp dirs.
    }
  }
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

function createTempGitRepo(): { baseDir: string; repoPath: string; worktreesRoot: string } {
  const baseDir = mkdtempSync(join(tmpdir(), 'calcode-tag-wt-'))
  tempDirs.push(baseDir)
  const repoPath = join(baseDir, 'demo-repo')
  const worktreesRoot = join(baseDir, 'worktrees')
  execFileSync('git', ['init', '-b', 'main', repoPath], { stdio: 'ignore' })
  git(repoPath, ['config', 'user.name', 'Test User'])
  git(repoPath, ['config', 'user.email', 'test@example.com'])
  git(repoPath, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(repoPath, 'README.md'), 'hello\n', 'utf8')
  git(repoPath, ['add', '.'])
  git(repoPath, ['commit', '-m', 'init'])
  return { baseDir, repoPath, worktreesRoot }
}

describe('tag-shared worktree deterministic naming & Git lifecycle', () => {
  it('computes deterministic tag-<slug>-<tagIdShort> names for mixed, Chinese-only, and English tags', () => {
    expect(
      buildTagSharedWorktreeNames({
        tagId: 'tag-c6169a7a-428',
        tagName: 'calcode多端测试',
        projectName: 'calcode'
      })
    ).toEqual({
      branchLeaf: 'tag-calcode-a7a428',
      branchName: 'calcode/tag-calcode-a7a428',
      projectSlug: 'calcode'
    })

    expect(
      buildTagSharedWorktreeNames({
        tagId: 'tag-e60fa6f9-c23',
        tagName: '架构沉淀',
        projectName: 'calcode'
      })
    ).toEqual({
      branchLeaf: 'tag-6f9c23',
      branchName: 'calcode/tag-6f9c23',
      projectSlug: 'calcode'
    })

    expect(
      buildTagSharedWorktreeNames({
        tagId: 'tag-abc12345',
        tagName: 'Release v2',
        projectName: 'My App'
      })
    ).toEqual({
      branchLeaf: 'tag-release-v2-c12345',
      branchName: 'calcode/tag-release-v2-c12345',
      projectSlug: 'my-app'
    })
  })

  it('creates on first launch, reuses existing worktree with uncommitted edits, handles concurrent launches, and remounts existing branch', async () => {
    const { repoPath, worktreesRoot } = createTempGitRepo()
    const sharedTag = { tagId: 'tag-c6169a7a-428', tagName: 'calcode多端测试' }

    // 1. First launch creates the deterministic worktree & branch
    const first = await createGitWorktree({
      repoPath,
      projectName: 'calcode',
      taskTitle: 'Task 1',
      baseBranch: 'main',
      worktreesRoot,
      sharedTag
    })
    expect(first.branchName).toBe('calcode/tag-calcode-a7a428')
    expect(existsSync(first.worktreePath)).toBe(true)

    // Write uncommitted work & a commit inside the shared worktree
    writeFileSync(join(first.worktreePath, 'feature.txt'), 'v1\n', 'utf8')
    git(first.worktreePath, ['add', 'feature.txt'])
    git(first.worktreePath, ['commit', '-m', 'add feature'])
    writeFileSync(join(first.worktreePath, 'draft.txt'), 'unsaved draft\n', 'utf8')

    // 2. Second task & concurrent third task reuse the exact same worktree without losing uncommitted edits
    const [second, third] = await Promise.all([
      createGitWorktree({
        repoPath,
        projectName: 'calcode',
        taskTitle: 'Task 2',
        baseBranch: 'main',
        worktreesRoot,
        sharedTag
      }),
      createGitWorktree({
        repoPath,
        projectName: 'calcode',
        taskTitle: 'Task 3',
        baseBranch: 'main',
        worktreesRoot,
        sharedTag
      })
    ])
    expect(second).toEqual(first)
    expect(third).toEqual(first)
    expect(readFileSync(join(first.worktreePath, 'draft.txt'), 'utf8').trim()).toBe('unsaved draft')

    // 3. Remove the worktree directory while preserving the local branch -> next launch remounts existing branch with prior commit intact
    const removed = await removeGitWorktree({
      repoPath,
      worktreePath: first.worktreePath,
      branchName: first.branchName,
      force: true,
      deleteBranch: false
    })
    expect(removed.ok).toBe(true)
    expect(existsSync(first.worktreePath)).toBe(false)

    const remounted = await createGitWorktree({
      repoPath,
      projectName: 'calcode',
      taskTitle: 'Task 4',
      baseBranch: 'main',
      worktreesRoot,
      sharedTag
    })
    expect(remounted).toEqual(first)
    expect(existsSync(remounted.worktreePath)).toBe(true)
    expect(readFileSync(join(remounted.worktreePath, 'feature.txt'), 'utf8').trim()).toBe('v1')
  })
})

describe('tag-shared worktree SQLite persistence, rename continuity, and peer cleanup guard', () => {
  it('persists worktreeMode, reuses shared worktree across tag rename, and preserves worktree until last peer completes', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const { repoPath, worktreesRoot } = createTempGitRepo()
      const project = cache.upsertProjectByPath(repoPath, 'calcode')
      const tag = cache.upsertTag({ name: 'multi-host', projectId: project.id, projectName: project.name })
      const now = 1_760_000_000_000

      const ev1: CalendarEventItem = {
        eventId: 'ev-shared-1',
        baseEventId: 'ev-shared-1',
        title: 'Part 1',
        projectName: project.name,
        calendarName: 'Work',
        calendarType: 'local',
        startAt: now,
        endAt: now + 3600_000,
        allDay: false,
        notes: '',
        isRecurring: false,
        isReadOnly: false
      }
      const ev2: CalendarEventItem = {
        ...ev1,
        eventId: 'ev-shared-2',
        baseEventId: 'ev-shared-2',
        title: 'Part 2',
        startAt: now + 3600_000,
        endAt: now + 7200_000
      }
      cache.saveLocalCalendarCache({
        events: [ev1, ev2],
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: now
      })

      const auto1 = cache.upsertCalendarAutomation('ev-shared-1', {
        projectId: project.id,
        projectName: project.name,
        projectPath: repoPath,
        tagId: tag.id,
        tagName: tag.name,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: true,
        worktreeMode: 'tag_shared',
        baseBranch: 'main'
      })
      expect(auto1.worktreeMode).toBe('tag_shared')

      // Switching mode from tag_shared -> isolated invalidates reuse
      expect(
        canReuseCalendarWorktree(auto1, {
          projectId: project.id,
          projectPath: repoPath,
          tagId: tag.id,
          agentTool: 'codex',
          autoCreateSession: false,
          createWorktree: true,
          worktreeMode: 'isolated',
          baseBranch: 'main'
        })
      ).toBe(false)

      // Create the shared worktree for Task 1
      const wt = await createGitWorktree({
        repoPath,
        projectName: project.name,
        taskTitle: ev1.title,
        baseBranch: 'main',
        worktreesRoot,
        sharedTag: { tagId: tag.id, tagName: tag.name }
      })
      cache.updateCalendarAutomationRuntime('ev-shared-1', {
        status: 'created',
        createdSessionId: 'sess-1',
        runState: 'ready',
        worktreePath: wt.worktreePath,
        worktreeBranch: wt.branchName
      })

      // Rename the tag -> Task 2 still discovers the existing active shared worktree by tagId
      cache.upsertTag({ id: tag.id, name: 'renamed-tag', projectId: project.id, projectName: project.name })
      const found = cache.findExistingTagSharedWorktree({
        tagId: tag.id,
        projectPath: repoPath,
        excludeEventId: 'ev-shared-2'
      })
      expect(found).toEqual(wt)

      // Configure Task 2 as tag_shared (not started yet, worktreePath still null)
      cache.upsertCalendarAutomation('ev-shared-2', {
        projectId: project.id,
        projectName: project.name,
        projectPath: repoPath,
        tagId: tag.id,
        tagName: 'renamed-tag',
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: true,
        worktreeMode: 'tag_shared',
        baseBranch: 'main'
      })

      const removeSpy = vi.fn(removeGitWorktree)
      const workTaskService = new WorkTaskService({
        cache,
        now: () => now + 1000,
        removeGitWorktree: removeSpy
      })

      // Completing Task 1 with autoCleanIfClean must PRESERVE the worktree because Task 2 is still open
      const firstComplete = await workTaskService.completeSubtask({
        eventId: 'ev-shared-1',
        closedReason: 'manual_accept',
        autoCleanIfClean: true
      })
      expect(firstComplete.ok).toBe(true)
      expect(firstComplete.worktreeCleaned).toBe(false)
      expect(firstComplete.worktreePreservedReason).toContain('1')
      expect(removeSpy).not.toHaveBeenCalled()
      expect(existsSync(wt.worktreePath)).toBe(true)

      // Task 2 runs on the same shared worktree, then finishes as the last open task -> now cleans cleanly
      cache.updateCalendarAutomationRuntime('ev-shared-2', {
        status: 'created',
        createdSessionId: 'sess-2',
        runState: 'ready',
        worktreePath: wt.worktreePath,
        worktreeBranch: wt.branchName
      })
      const secondComplete = await workTaskService.completeSubtask({
        eventId: 'ev-shared-2',
        closedReason: 'manual_accept',
        autoCleanIfClean: true
      })
      expect(secondComplete.ok).toBe(true)
      expect(secondComplete.worktreeCleaned).toBe(true)
      expect(removeSpy).toHaveBeenCalledTimes(1)
      expect(existsSync(wt.worktreePath)).toBe(false)
      expect(cache.getCalendarAutomation('ev-shared-1')?.worktreeCleanedAt).not.toBeNull()
      expect(cache.getCalendarAutomation('ev-shared-2')?.worktreeCleanedAt).not.toBeNull()
    } finally {
      cache.close()
    }
  })
})

describe('CalendarEventModal tag-shared worktree UI', () => {
  it('shows mode toggle, deterministic branch preview, and reuse badge when sibling already created shared worktree', async () => {
    setLanguagePreference('zh-CN')
    const { CalendarEventModal } = await vi.importActual<{
      CalendarEventModal: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarEventModal')

    const project: ProjectRecord = {
      id: 'proj-1',
      name: 'calcode',
      rootPath: '/workspace/calcode',
      isGitRepo: true,
      createdAt: 1,
      updatedAt: 1
    }
    const tag: TagRecord = {
      id: 'tag-c6169a7a-428',
      name: 'calcode多端测试',
      projectId: 'proj-1',
      projectName: 'calcode',
      createdAt: 1,
      updatedAt: 1
    }
    const ev: CalendarEventItem = {
      eventId: 'ev-ui-1',
      baseEventId: 'ev-ui-1',
      title: '测试共享 worktree',
      projectName: 'calcode',
      calendarName: 'Work',
      calendarType: 'local',
      startAt: 1_760_000_000_000,
      endAt: 1_760_003_600_000,
      allDay: false,
      notes: '',
      isRecurring: false,
      isReadOnly: false
    }
    const initialAutomation: CalendarEventAutomation = {
      eventId: 'ev-ui-1',
      projectId: 'proj-1',
      projectName: 'calcode',
      projectPath: '/workspace/calcode',
      tagId: tag.id,
      tagName: tag.name,
      agentTool: 'codex',
      agentModel: null,
      agentEffort: null,
      autoCreateSession: false,
      createWorktree: true,
      worktreeMode: 'tag_shared',
      baseBranch: 'main',
      status: 'pending',
      updatedAt: 1
    }

    const baseProps = {
      isOpen: true,
      mode: 'edit',
      initialEvent: ev,
      initialAutomation,
      calendars: [{ name: 'Work', type: 'local', allowsModifications: true, isDefault: true }],
      projects: [project],
      tags: [tag],
      allEvents: [ev],
      agentLaunchOptions: [{ tool: 'codex', label: 'Codex', detected: true, models: [] }],
      onClose: vi.fn(),
      onCreate: vi.fn(),
      onUpdate: vi.fn(),
      onDelete: vi.fn()
    }

    // 1. No sibling created yet -> previews deterministic branch + 启动时自动创建
    const createPreviewHtml = renderToStaticMarkup(
      createElement(CalendarEventModal, {
        ...baseProps,
        automationsByEventId: { 'ev-ui-1': initialAutomation }
      })
    )
    expect(createPreviewHtml).toContain('使用标签内共用 Worktree')
    expect(createPreviewHtml).toContain('calcode/tag-calcode-a7a428')
    expect(createPreviewHtml).toContain('启动时自动创建')

    // 2. Sibling already created shared worktree -> previews sibling branch + 已存在，将复用
    const siblingAuto: CalendarEventAutomation = {
      ...initialAutomation,
      eventId: 'ev-ui-sibling',
      status: 'created',
      createdSessionId: 'sess-sib',
      worktreePath: '/workspace/worktrees/calcode/tag-legacy-a7a428',
      worktreeBranch: 'calcode/tag-legacy-a7a428'
    }
    const reusePreviewHtml = renderToStaticMarkup(
      createElement(CalendarEventModal, {
        ...baseProps,
        automationsByEventId: {
          'ev-ui-1': initialAutomation,
          'ev-ui-sibling': siblingAuto
        }
      })
    )
    expect(reusePreviewHtml).toContain('calcode/tag-legacy-a7a428')
    expect(reusePreviewHtml).toContain('已存在，将复用')
  })
})
