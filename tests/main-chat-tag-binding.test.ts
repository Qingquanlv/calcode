import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  executeCalCodeTool,
  MANUAL_CHAT_TOOLS,
  type ToolExecutionContext
} from '../src/main/services/calcode-tools'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { SettingsStore, type SafeStorageAdapter } from '../src/main/services/settings-store'
import { ensureTagSharedDir, resolveTagSharedDir } from '../src/main/services/tag-shared-dir'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { workSnapshot } from '../src/main/services/workbench'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { MemoryStore } from '../src/main/services/memory-store'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeCtx(
  cache: AppCacheDb,
  opts?: {
    nowMs?: number
    workTaskService?: WorkTaskService
    tagSharedBaseDir?: string
    onAutomationSaved?: () => void
  }
): ToolExecutionContext {
  const nowMs = opts?.nowMs ?? Date.parse('2026-12-31T14:00:00+08:00')
  return {
    cache,
    settingsStore: new SettingsStore(cache),
    workTaskService: opts?.workTaskService ?? new WorkTaskService({ cache, now: () => nowMs }),
    tagSharedBaseDir: opts?.tagSharedBaseDir,
    onAutomationSaved: opts?.onAutomationSaved,
    defaultWindowStart: nowMs - 86_400_000,
    defaultWindowEnd: nowMs + 7 * 86_400_000,
    nowMs,
    getBoard: vi.fn(async () => ({ rows: [], warnings: [], lastSyncedAt: nowMs })),
    getSessionDetail: vi.fn(async () => ({ state: null, summary: null })),
    searchSessions: vi.fn(async () => []),
    seenRows: new Map(),
    calendarActions: [],
    undoEntries: [],
    loadedSkill: null,
    createdCalendarEventIds: []
  }
}

describe('Main chat Tag creation and binding across calendar & automation tools', () => {
  it('exposes tagId and tagName in schemas while preserving 22 orthogonal tools', () => {
    expect(MANUAL_CHAT_TOOLS).toHaveLength(22)

    const createProps = MANUAL_CHAT_TOOLS.find((t) => t.function.name === 'create_calendar_event')!
      .function.parameters.properties as Record<string, unknown>
    const updateProps = MANUAL_CHAT_TOOLS.find((t) => t.function.name === 'update_calendar_event')!
      .function.parameters.properties as Record<string, unknown>
    const submitProps = MANUAL_CHAT_TOOLS.find((t) => t.function.name === 'submit_automation_task')!
      .function.parameters.properties as Record<string, unknown>

    expect(createProps).toHaveProperty('tagId')
    expect(createProps).toHaveProperty('tagName')
    expect(updateProps).toHaveProperty('tagId')
    expect(updateProps).toHaveProperty('tagName')
    expect(submitProps).toHaveProperty('tagId')
    expect(submitProps).toHaveProperty('tagName')
  })

  it('creates a Tag for an existing scheduled task, reuses it for new scheduled tasks, syncs views & shared dir, and never triggers premature launch', async () => {
    const cache = new AppCacheDb(':memory:')
    const sharedBase = makeTempDir('calcode-tag-shared-')
    const nowMs = Date.parse('2026-12-31T14:00:00+08:00')
    const onAutomationSaved = vi.fn()
    try {
      const project = cache.upsertProjectByPath('/tmp/calcode-tag-fix', 'calcode')
      const workTaskService = new WorkTaskService({ cache, now: () => nowMs })
      const ctx = makeCtx(cache, { nowMs, workTaskService, tagSharedBaseDir: sharedBase, onAutomationSaved })

      // Seed an existing future scheduled task with NO tag yet
      const existing = workTaskService.createScheduledTask({
        title: '已有定时任务 A',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        launchMode: 'scheduled',
        startAt: Date.parse('2026-12-31T16:00:00+08:00'),
        endAt: Date.parse('2026-12-31T17:00:00+08:00')
      })
      expect(existing.automation.tagId).toBeNull()

      // 1. Create & bind a new Tag on the existing scheduled task via update_calendar_event
      const bindRes = await executeCalCodeTool(
        'update_calendar_event',
        {
          eventId: existing.event.eventId,
          tagName: 'Tag修复专项'
        },
        ctx
      )
      expect(bindRes.ok).toBe(true)
      const bindData = bindRes.result as Record<string, unknown>
      const createdTagId = String(bindData.tagId ?? '')
      expect(createdTagId).toMatch(/^tag-/)
      expect(bindData.tagName).toBe('Tag修复专项')
      expect(bindData.tagSharedDir).toBe(resolveTagSharedDir(createdTagId, sharedBase))

      const updatedExistingAuto = cache.getCalendarAutomation(existing.event.eventId)
      expect(updatedExistingAuto?.tagId).toBe(createdTagId)
      expect(updatedExistingAuto?.tagName).toBe('Tag修复专项')
      expect(updatedExistingAuto?.launchMode).toBe('scheduled')
      expect(updatedExistingAuto?.status).toBe('pending')

      // 2. Create a second scheduled task via submit_automation_task referencing the same tagName
      const submitRes = await executeCalCodeTool(
        'submit_automation_task',
        {
          title: '新建定时任务 B',
          projectId: project.id,
          tagName: '  tag修复专项  ',
          agentTool: 'codex',
          launchMode: 'scheduled',
          startAt: '2026-12-31T18:00:00+08:00',
          endAt: '2026-12-31T19:00:00+08:00'
        },
        ctx
      )
      expect(submitRes.ok).toBe(true)
      const submitData = submitRes.result as Record<string, unknown>
      expect(submitData.tagId).toBe(createdTagId)
      expect(submitData.tagName).toBe('Tag修复专项')
      expect(submitData.tagSharedDir).toBe(resolveTagSharedDir(createdTagId, sharedBase))
      expect(submitData.launchMode).toBe('scheduled')
      expect(cache.listTags()).toHaveLength(1)

      // 3. Create a third scheduled task via create_calendar_event referencing the same tagName (omitting projectId)
      const createRes = await executeCalCodeTool(
        'create_calendar_event',
        {
          title: '新建排期任务 C',
          tagName: 'Tag修复专项',
          startAt: '2026-12-31T20:00:00+08:00',
          endAt: '2026-12-31T21:00:00+08:00'
        },
        ctx
      )
      expect(createRes.ok).toBe(true)
      const createData = createRes.result as Record<string, unknown>
      expect(createData.tagId).toBe(createdTagId)
      expect(createData.tagName).toBe('Tag修复专项')
      expect(createData.tagSharedDir).toBe(resolveTagSharedDir(createdTagId, sharedBase))
      expect(createData.launchMode).toBe('scheduled')
      expect(cache.listTags()).toHaveLength(1)

      // 4. Scheduler tick before startAt must NOT launch any of the scheduled tasks
      const launchSession = vi.fn()
      const scheduler = new CalendarSessionScheduler({
        cache,
        now: () => nowMs,
        tagSharedBaseDir: sharedBase,
        launchSession
      })
      await scheduler.tick()
      expect(launchSession).not.toHaveBeenCalled()
      expect(cache.getCalendarAutomation(existing.event.eventId)?.status).toBe('pending')
      expect(cache.getCalendarAutomation(String(submitData.eventId))?.status).toBe('pending')
      expect(cache.getCalendarAutomation(String(createData.eventId))?.status).toBe('pending')

      // 5. Cross-view consistency: list_calendar_events, Workbench snapshot, Gantt calendar_tasks, shared dir
      const listed = await executeCalCodeTool('list_calendar_events', {}, ctx)
      expect(listed.ok).toBe(true)
      const listedEvents = (listed.result as { events: Array<Record<string, unknown>> }).events
      for (const id of [existing.event.eventId, String(submitData.eventId), String(createData.eventId)]) {
        const item = listedEvents.find((e) => e.eventId === id)
        expect(item?.tagId).toBe(createdTagId)
        expect(item?.tagName).toBe('Tag修复专项')
      }

      const wb = workSnapshot(cache)
      expect(wb.tags).toHaveLength(1)
      expect(wb.tags[0]).toMatchObject({ id: createdTagId, name: 'Tag修复专项', projectId: project.id })
      expect(wb.tasks.filter((t) => t.tagId === createdTagId && t.tagName === 'Tag修复专项')).toHaveLength(3)

      const ganttTasks = cache.listAllTasks()
      expect(ganttTasks.some((t) => t.taskTitle === '已有定时任务 A')).toBe(true)
      expect(ganttTasks.some((t) => t.taskTitle === '新建定时任务 B')).toBe(true)
      expect(ganttTasks.some((t) => t.taskTitle === '新建排期任务 C')).toBe(true)

      const ensuredDir = ensureTagSharedDir(createdTagId, sharedBase)
      expect(ensuredDir).toBe(bindData.tagSharedDir)
      expect(existsSync(ensuredDir)).toBe(true)
      expect(onAutomationSaved).toHaveBeenCalledTimes(3)
    } finally {
      cache.close()
    }
  })

  it('supports binding, switching, preserving, and clearing tags on plain calendar events via update_calendar_event', async () => {
    const cache = new AppCacheDb(':memory:')
    const sharedBase = makeTempDir('calcode-tag-plain-')
    const nowMs = Date.parse('2026-12-31T14:00:00+08:00')
    try {
      const ctx = makeCtx(cache, { nowMs, tagSharedBaseDir: sharedBase })
      const plain = cache.createLocalCalendarEvent({
        title: '纯日历事件',
        startAt: Date.parse('2026-12-31T15:00:00+08:00'),
        endAt: Date.parse('2026-12-31T16:00:00+08:00')
      })
      expect(cache.getCalendarAutomation(plain.eventId)).toBeNull()

      // Bind new tag by tagName
      const bound = await executeCalCodeTool(
        'update_calendar_event',
        { eventId: plain.eventId, tagName: '个人排期' },
        ctx
      )
      expect(bound.ok).toBe(true)
      const tag1Id = String((bound.result as Record<string, unknown>).tagId)
      expect(tag1Id).toMatch(/^tag-/)
      expect((bound.result as Record<string, unknown>).tagName).toBe('个人排期')
      expect(cache.getCalendarAutomation(plain.eventId)).toMatchObject({
        tagId: tag1Id,
        tagName: '个人排期',
        autoCreateSession: false,
        launchMode: 'scheduled'
      })
      expect(cache.listAllTasks().some((t) => t.taskTitle === '纯日历事件')).toBe(true)

      // Update title only -> preserves tag
      const renamed = await executeCalCodeTool(
        'update_calendar_event',
        { eventId: plain.eventId, title: '纯日历事件 v2' },
        ctx
      )
      expect(renamed.ok).toBe(true)
      expect((renamed.result as Record<string, unknown>).tagId).toBe(tag1Id)
      expect((renamed.result as Record<string, unknown>).tagName).toBe('个人排期')

      // Switch to a second tag via tagName
      const switched = await executeCalCodeTool(
        'update_calendar_event',
        { eventId: plain.eventId, tagName: '第二阶段' },
        ctx
      )
      expect(switched.ok).toBe(true)
      const tag2Id = String((switched.result as Record<string, unknown>).tagId)
      expect(tag2Id).not.toBe(tag1Id)
      expect(cache.getCalendarAutomation(plain.eventId)).toMatchObject({
        tagId: tag2Id,
        tagName: '第二阶段'
      })

      // Clear tag via empty tagId
      const cleared = await executeCalCodeTool(
        'update_calendar_event',
        { eventId: plain.eventId, tagId: '' },
        ctx
      )
      expect(cleared.ok).toBe(true)
      expect((cleared.result as Record<string, unknown>).tagId).toBeNull()
      expect((cleared.result as Record<string, unknown>).tagName).toBeNull()
      expect((cleared.result as Record<string, unknown>).tagSharedDir).toBeUndefined()
      expect(cache.getCalendarAutomation(plain.eventId)?.tagId).toBeNull()
    } finally {
      cache.close()
    }
  })

  it('validates tag conflicts, reuses global tags across projects, and rolls back newly created tags on errors or dedup blocks', async () => {
    const cache = new AppCacheDb(':memory:')
    const nowMs = Date.parse('2026-12-31T14:00:00+08:00')
    try {
      const projA = cache.upsertProjectByPath('/tmp/proj-a', 'ProjA')
      const projB = cache.upsertProjectByPath('/tmp/proj-b', 'ProjB')
      const ctx = makeCtx(cache, { nowMs })

      // 1. Global tag created on plain create_calendar_event is reused by project-scoped submit_automation_task
      const globalCreate = await executeCalCodeTool(
        'create_calendar_event',
        {
          title: '跨项目文档准备',
          tagName: '上线清单',
          startAt: '2026-12-31T15:00:00+08:00',
          endAt: '2026-12-31T16:00:00+08:00'
        },
        ctx
      )
      expect(globalCreate.ok).toBe(true)
      const globalTagId = String((globalCreate.result as Record<string, unknown>).tagId)
      expect(globalTagId).toMatch(/^tag-/)

      const projSubmit = await executeCalCodeTool(
        'submit_automation_task',
        {
          title: '项目 A 发版脚本',
          projectId: projA.id,
          tagName: '上线清单',
          launchMode: 'scheduled',
          startAt: '2026-12-31T16:30:00+08:00',
          endAt: '2026-12-31T17:30:00+08:00'
        },
        ctx
      )
      expect(projSubmit.ok).toBe(true)
      expect((projSubmit.result as Record<string, unknown>).tagId).toBe(globalTagId)
      expect(cache.listTags()).toHaveLength(1)

      // 2. Non-existent tagId rejected
      const badId = await executeCalCodeTool(
        'update_calendar_event',
        { eventId: String((globalCreate.result as Record<string, unknown>).eventId), tagId: 'tag-missing' },
        ctx
      )
      expect(badId.ok).toBe(false)

      // 3. Project-scoped tag cannot be bound to another project's task
      const projATag = cache.upsertTag({ name: '仅A项目', projectId: projA.id })
      const wrongProj = await executeCalCodeTool(
        'submit_automation_task',
        {
          title: '项目 B 任务',
          projectId: projB.id,
          tagId: projATag.id,
          launchMode: 'scheduled',
          startAt: '2026-12-31T18:00:00+08:00',
          endAt: '2026-12-31T19:00:00+08:00'
        },
        ctx
      )
      expect(wrongProj.ok).toBe(false)

      // 4. Conflicting tagId + tagName rejected
      const conflict = await executeCalCodeTool(
        'create_calendar_event',
        {
          title: '冲突参数',
          tagId: projATag.id,
          tagName: '完全不同的标签名',
          startAt: '2026-12-31T19:00:00+08:00',
          endAt: '2026-12-31T20:00:00+08:00'
        },
        ctx
      )
      expect(conflict.ok).toBe(false)

      // 5. Dependency cycle rolls back newly created tag (zero orphan tag)
      const evA = cache.createLocalCalendarEvent({
        title: '循环 A',
        startAt: Date.parse('2026-12-31T20:00:00+08:00'),
        endAt: Date.parse('2026-12-31T20:30:00+08:00')
      })
      const evB = cache.createLocalCalendarEvent({
        title: '循环 B',
        startAt: Date.parse('2026-12-31T20:30:00+08:00'),
        endAt: Date.parse('2026-12-31T21:00:00+08:00')
      })
      cache.upsertCalendarAutomation(evB.eventId, {
        projectId: null,
        agentTool: null,
        autoCreateSession: false,
        dependsOnEventIds: [evA.eventId],
        createWorktree: false
      })
      const tagsBeforeCycle = cache.listTags().length
      const cycleRes = await executeCalCodeTool(
        'update_calendar_event',
        {
          eventId: evA.eventId,
          tagName: '不应残留的标签',
          dependsOnEventIds: [evB.eventId]
        },
        ctx
      )
      expect(cycleRes.ok).toBe(false)
      expect(cache.listTags()).toHaveLength(tagsBeforeCycle)

      // 6. sourceRef dedup blocks before creating a brand new tag
      const firstIssue = await executeCalCodeTool(
        'submit_automation_task',
        {
          title: '处理 Issue #99',
          projectId: projA.id,
          sourceKind: 'github',
          sourceRef: 'acme/app#99',
          launchMode: 'scheduled',
          startAt: '2026-12-31T21:00:00+08:00',
          endAt: '2026-12-31T22:00:00+08:00'
        },
        ctx
      )
      expect(firstIssue.ok).toBe(true)
      const tagsBeforeDedup = cache.listTags().length
      const dupIssue = await executeCalCodeTool(
        'submit_automation_task',
        {
          title: '重复 Issue #99',
          projectId: projA.id,
          sourceKind: 'github',
          sourceRef: 'acme/app#99',
          tagName: '不应因防重残留的新标签',
          launchMode: 'scheduled',
          startAt: '2026-12-31T22:00:00+08:00',
          endAt: '2026-12-31T23:00:00+08:00'
        },
        ctx
      )
      expect(dupIssue.ok).toBe(true)
      expect((dupIssue.result as Record<string, unknown>).duplicateBlocked).toBe(true)
      expect(cache.listTags()).toHaveLength(tagsBeforeDedup)
    } finally {
      cache.close()
    }
  })

  it('supports one-click Undo in TaskChatService for tag creation on update_calendar_event + submit_automation_task', async () => {
    const cache = new AppCacheDb(':memory:')
    const sharedBase = makeTempDir('calcode-tag-undo-shared-')
    const memDir = makeTempDir('calcode-tag-undo-mem-')
    const nowMs = Date.parse('2026-12-31T14:00:00+08:00')
    try {
      const mockSafeStorage: SafeStorageAdapter = {
        isEncryptionAvailable: () => true,
        encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
        decryptString: (buf: Buffer) => buf.toString('utf8')
      }
      const settingsStore = new SettingsStore(cache, mockSafeStorage)
      settingsStore.saveSettings({
        baseUrl: 'https://example.invalid/v1',
        model: 'gpt-test',
        apiKey: 'sk-test-123456'
      })
      const workTaskService = new WorkTaskService({ cache, now: () => nowMs })
      const project = cache.upsertProjectByPath('/tmp/undo-tag-proj', 'UndoProj')
      const existing = workTaskService.createScheduledTask({
        title: '已有任务',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        launchMode: 'scheduled',
        startAt: Date.parse('2026-12-31T16:00:00+08:00'),
        endAt: Date.parse('2026-12-31T17:00:00+08:00')
      })

      const fetchFn = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            choices: [
              {
                message: {
                  content: null,
                  tool_calls: [
                    {
                      id: 'call-bind-existing',
                      type: 'function',
                      function: {
                        name: 'update_calendar_event',
                        arguments: JSON.stringify({
                          eventId: existing.event.eventId,
                          tagName: '联动新标签'
                        })
                      }
                    },
                    {
                      id: 'call-submit-next',
                      type: 'function',
                      function: {
                        name: 'submit_automation_task',
                        arguments: JSON.stringify({
                          title: '新建关联定时任务',
                          projectId: project.id,
                          tagName: '联动新标签',
                          agentTool: 'codex',
                          launchMode: 'scheduled',
                          startAt: '2026-12-31T18:00:00+08:00',
                          endAt: '2026-12-31T19:00:00+08:00'
                        })
                      }
                    }
                  ]
                }
              }
            ]
          })
        )
        .mockResolvedValueOnce(
          Response.json({
            choices: [{ message: { content: '已创建「联动新标签」并关联两条定时任务。' } }]
          })
        )

      const chat = new TaskChatService({
        cache,
        settingsStore,
        memoryStore: new MemoryStore(memDir, cache),
        workTaskService,
        tagSharedBaseDir: sharedBase,
        nowFn: () => nowMs,
        fetchFn,
        getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: nowMs }),
        getSessionDetail: async () => ({ state: null, summary: null }),
        searchSessions: async () => []
      })

      const reply = await chat.sendMessage({
        text: '给已有任务建一个「联动新标签」，并新建一条定时任务关联进去',
        windowStart: nowMs - 86_400_000,
        windowEnd: nowMs + 7 * 86_400_000
      })

      expect(reply.assistantMessage.undoEntries?.length).toBe(2)
      const tags = cache.listTags()
      expect(tags).toHaveLength(1)
      expect(tags[0].name).toBe('联动新标签')
      const linkedAutomations = cache.listCalendarAutomationsForTag(tags[0].id)
      expect(linkedAutomations).toHaveLength(2)

      // One-click Undo must delete the new event, restore existing event's tagId=null, and clean up the created tag
      const undone = await chat.undoMessage(reply.assistantMessage.id)
      expect(undone.ok).toBe(true)
      expect(cache.getCalendarAutomation(existing.event.eventId)?.tagId).toBeNull()
      expect(cache.getCalendarAutomation(existing.event.eventId)?.tagName).toBeNull()
      expect(cache.listTags()).toHaveLength(0)
      expect(cache.getEffectiveCalendarEvents()).toHaveLength(1)

      // Also verify undoing a turn that reused a PRE-EXISTING tag preserves that tag
      const preExistingTag = cache.upsertTag({ name: '历史常驻标签', projectId: project.id })
      const ctx = makeCtx(cache, { nowMs, workTaskService, tagSharedBaseDir: sharedBase })
      const reuseRes = await executeCalCodeTool(
        'update_calendar_event',
        { eventId: existing.event.eventId, tagName: '历史常驻标签' },
        ctx
      )
      expect(reuseRes.ok).toBe(true)
      expect(cache.getCalendarAutomation(existing.event.eventId)?.tagId).toBe(preExistingTag.id)
      cache.saveTaskChatMessage({
        id: 'undo-reuse-existing-tag',
        role: 'assistant',
        content: 'bound',
        createdAt: nowMs + 1000,
        undoEntries: ctx.undoEntries
      })
      const undoneReuse = await chat.undoMessage('undo-reuse-existing-tag')
      expect(undoneReuse.ok).toBe(true)
      expect(cache.getCalendarAutomation(existing.event.eventId)?.tagId).toBeNull()
      expect(cache.getTag(preExistingTag.id)).not.toBeNull()
    } finally {
      cache.close()
    }
  })

  it('exposes full task field parity across create/update/submit/delegate schemas', () => {
    const propsOf = (name: string) =>
      MANUAL_CHAT_TOOLS.find((t) => t.function.name === name)!.function.parameters
        .properties as Record<string, unknown>

    const createProps = propsOf('create_calendar_event')
    expect(createProps).toHaveProperty('worktreeMode')

    const updateProps = propsOf('update_calendar_event')
    for (const key of [
      'projectId',
      'tagId',
      'tagName',
      'agentTool',
      'agentModel',
      'agentEffort',
      'autoCreateSession',
      'launchMode',
      'allowEarlyStart',
      'dependsOnEventIds',
      'createWorktree',
      'worktreeMode',
      'baseBranch',
      'executionSkill'
    ]) {
      expect(updateProps).toHaveProperty(key)
    }

    const submitProps = propsOf('submit_automation_task')
    for (const key of [
      'tagId',
      'tagName',
      'agentModel',
      'agentEffort',
      'allowEarlyStart',
      'dependsOnEventIds',
      'worktreeMode',
      'executionSkill'
    ]) {
      expect(submitProps).toHaveProperty(key)
    }

    const delegateProps = propsOf('delegate_tag_goal')
    expect(delegateProps).toHaveProperty('worktreeMode')
    const stepProps = (
      (delegateProps.steps as { items: { properties: Record<string, unknown> } }).items.properties
    )
    expect(stepProps).toHaveProperty('worktreeMode')
  })

  it('forwards and returns agentModel, agentEffort, allowEarlyStart, dependsOnEventIds, worktreeMode, and executionSkill in submit_automation_task and create_calendar_event', async () => {
    const cache = new AppCacheDb(':memory:')
    const sharedBase = makeTempDir('calcode-fields-shared-')
    const nowMs = Date.parse('2026-12-31T14:00:00+08:00')
    try {
      const project = cache.upsertProjectByPath('/tmp/fields-proj', 'FieldsProj')
      const ctx = makeCtx(cache, { nowMs, tagSharedBaseDir: sharedBase })

      // 1. create_calendar_event with worktreeMode=tag_shared, agentModel, agentEffort=default, executionSkill
      const ev1Res = await executeCalCodeTool(
        'create_calendar_event',
        {
          title: '前置设计任务',
          projectId: project.id,
          tagName: '字段齐备测试',
          agentTool: 'codex',
          agentModel: 'gpt-5.4',
          agentEffort: 'default',
          autoCreateSession: true,
          createWorktree: true,
          worktreeMode: 'tag_shared',
          baseBranch: 'main',
          executionSkill: 'superpowers:brainstorming',
          launchMode: 'scheduled',
          startAt: '2026-12-31T16:00:00+08:00',
          endAt: '2026-12-31T17:00:00+08:00'
        },
        ctx
      )
      expect(ev1Res.ok).toBe(true)
      const ev1 = ev1Res.result as Record<string, unknown>
      expect(ev1).toMatchObject({
        agentTool: 'codex',
        agentModel: 'gpt-5.4',
        agentEffort: null,
        createWorktree: true,
        worktreeMode: 'tag_shared',
        baseBranch: 'main',
        executionSkill: 'superpowers:brainstorming'
      })
      const ev1Id = String(ev1.eventId)

      // 2. submit_automation_task depending on ev1 with full fields
      const ev2Res = await executeCalCodeTool(
        'submit_automation_task',
        {
          title: '下游实现任务',
          projectId: project.id,
          tagName: '字段齐备测试',
          agentTool: 'claude-code',
          agentModel: 'claude-opus-4-6',
          agentEffort: 'high',
          autoCreateSession: true,
          allowEarlyStart: true,
          dependsOnEventIds: [ev1Id],
          createWorktree: true,
          worktreeMode: 'tag_shared',
          baseBranch: 'main',
          executionSkill: 'tdd',
          launchMode: 'scheduled',
          startAt: '2026-12-31T17:00:00+08:00',
          endAt: '2026-12-31T18:00:00+08:00'
        },
        ctx
      )
      expect(ev2Res.ok).toBe(true)
      const ev2 = ev2Res.result as Record<string, unknown>
      expect(ev2).toMatchObject({
        tagId: ev1.tagId,
        tagName: '字段齐备测试',
        agentTool: 'claude-code',
        agentModel: 'claude-opus-4-6',
        agentEffort: 'high',
        autoCreateSession: true,
        allowEarlyStart: true,
        dependsOnEventIds: [ev1Id],
        createWorktree: true,
        worktreeMode: 'tag_shared',
        baseBranch: 'main',
        executionSkill: 'tdd',
        launchMode: 'scheduled'
      })

      const ev2Auto = cache.getCalendarAutomation(String(ev2.eventId))
      expect(ev2Auto).toMatchObject({
        agentTool: 'claude-code',
        agentModel: 'claude-opus-4-6',
        agentEffort: 'high',
        allowEarlyStart: true,
        dependsOnEventIds: [ev1Id],
        worktreeMode: 'tag_shared',
        executionSkill: 'tdd'
      })

      // 3. inspect_automation_status & list_calendar_events expose these fields
      const inspected = await executeCalCodeTool('inspect_automation_status', { eventId: String(ev2.eventId) }, ctx)
      expect(inspected.ok).toBe(true)
      const inspectedTask = (inspected.result as { tasks: Array<Record<string, unknown>> }).tasks[0]
      expect(inspectedTask).toMatchObject({
        agentModel: 'claude-opus-4-6',
        agentEffort: 'high',
        allowEarlyStart: true,
        dependsOnEventIds: [ev1Id],
        worktreeMode: 'tag_shared',
        executionSkill: 'tdd',
        launchMode: 'scheduled'
      })

      const listed = await executeCalCodeTool('list_calendar_events', {}, ctx)
      const listedEv2 = (listed.result as { events: Array<Record<string, unknown>> }).events.find(
        (e) => e.eventId === String(ev2.eventId)
      )
      expect(listedEv2).toMatchObject({
        projectId: project.id,
        agentTool: 'claude-code',
        agentModel: 'claude-opus-4-6',
        agentEffort: 'high',
        allowEarlyStart: true,
        dependsOnEventIds: [ev1Id],
        worktreeMode: 'tag_shared',
        executionSkill: 'tdd',
        launchMode: 'scheduled'
      })

      // 4. Rejects malformed effort, worktreeMode, and non-boolean allowEarlyStart
      const badEffort = await executeCalCodeTool(
        'submit_automation_task',
        {
          title: '非法推理强度',
          agentTool: 'codex',
          agentEffort: 'turbo',
          launchMode: 'scheduled',
          startAt: '2026-12-31T19:00:00+08:00'
        },
        ctx
      )
      expect(badEffort.ok).toBe(false)

      const badWtMode = await executeCalCodeTool(
        'create_calendar_event',
        {
          title: '非法 worktreeMode',
          worktreeMode: 'shared_all',
          startAt: '2026-12-31T19:00:00+08:00',
          endAt: '2026-12-31T20:00:00+08:00'
        },
        ctx
      )
      expect(badWtMode.ok).toBe(false)

      const badBool = await executeCalCodeTool(
        'submit_automation_task',
        {
          title: '非法布尔值',
          allowEarlyStart: 'true',
          launchMode: 'scheduled',
          startAt: '2026-12-31T19:00:00+08:00'
        },
        ctx
      )
      expect(badBool.ok).toBe(false)
    } finally {
      cache.close()
    }
  })

  it('supports editing all automation fields via update_calendar_event with lossless Undo and preserves worktreeMode/workerId on delete Undo', async () => {
    const cache = new AppCacheDb(':memory:')
    const sharedBase = makeTempDir('calcode-update-all-fields-')
    const nowMs = Date.parse('2026-12-31T14:00:00+08:00')
    try {
      const projA = cache.upsertProjectByPath('/tmp/upd-proj-a', 'UpdProjA')
      const projB = cache.upsertProjectByPath('/tmp/upd-proj-b', 'UpdProjB')
      const ctx = makeCtx(cache, { nowMs, tagSharedBaseDir: sharedBase })
      const chat = new TaskChatService({
        cache,
        settingsStore: ctx.settingsStore,
        workTaskService: ctx.workTaskService,
        tagSharedBaseDir: sharedBase,
        nowFn: () => nowMs,
        getBoard: ctx.getBoard,
        getSessionDetail: ctx.getSessionDetail,
        searchSessions: ctx.searchSessions
      })

      const created = ctx.workTaskService!.createScheduledTask({
        title: '可编辑任务',
        description: '旧备注',
        notes: '旧备注',
        projectId: projA.id,
        agentTool: 'codex',
        agentModel: 'gpt-5.4',
        agentEffort: 'medium',
        autoCreateSession: false,
        createWorktree: false,
        baseBranch: 'main',
        executionSkill: 'superpowers:brainstorming',
        launchMode: 'scheduled',
        startAt: Date.parse('2026-12-31T16:00:00+08:00'),
        endAt: Date.parse('2026-12-31T17:00:00+08:00')
      })

      ctx.undoEntries = []
      const updated = await executeCalCodeTool(
        'update_calendar_event',
        {
          eventId: created.event.eventId,
          notes: '新备注说明',
          projectId: projB.id,
          tagName: '全字段编辑标签',
          agentTool: 'claude-code',
          agentModel: 'claude-opus-4-6',
          agentEffort: 'xhigh',
          autoCreateSession: true,
          createWorktree: true,
          worktreeMode: 'tag_shared',
          baseBranch: 'develop',
          executionSkill: 'tdd',
          launchMode: 'immediate',
          priority: 'P0'
        },
        ctx
      )
      expect(updated.ok).toBe(true)
      const resData = updated.result as Record<string, unknown>
      const newTagId = String(resData.tagId)
      expect(resData).toMatchObject({
        projectId: projB.id,
        projectName: 'UpdProjB',
        tagId: newTagId,
        tagName: '全字段编辑标签',
        agentTool: 'claude-code',
        agentModel: 'claude-opus-4-6',
        agentEffort: 'xhigh',
        autoCreateSession: true,
        createWorktree: true,
        worktreeMode: 'tag_shared',
        baseBranch: 'develop',
        executionSkill: 'tdd',
        launchMode: 'immediate',
        priority: 'P0'
      })

      expect(cache.getCalendarAutomation(created.event.eventId)).toMatchObject({
        projectId: projB.id,
        description: '新备注说明',
        tagId: newTagId,
        agentTool: 'claude-code',
        agentModel: 'claude-opus-4-6',
        agentEffort: 'xhigh',
        autoCreateSession: true,
        createWorktree: true,
        worktreeMode: 'tag_shared',
        baseBranch: 'develop',
        executionSkill: 'tdd',
        launchMode: 'immediate',
        priority: 'P0'
      })

      // Delete & Undo must preserve worktreeMode='tag_shared'
      const updateUndoEntries = [...ctx.undoEntries]
      ctx.undoEntries = []
      const deleted = await executeCalCodeTool('delete_calendar_event', { eventId: created.event.eventId }, ctx)
      expect(deleted.ok).toBe(true)
      cache.saveTaskChatMessage({
        id: 'undo-delete-wt-mode',
        role: 'assistant',
        content: 'deleted',
        createdAt: nowMs + 100,
        undoEntries: ctx.undoEntries
      })
      expect((await chat.undoMessage('undo-delete-wt-mode')).ok).toBe(true)
      expect(cache.getCalendarAutomation(created.event.eventId)?.worktreeMode).toBe('tag_shared')

      // Undo the update must restore EVERY original field and clean up the created tag
      cache.saveTaskChatMessage({
        id: 'undo-full-update',
        role: 'assistant',
        content: 'updated',
        createdAt: nowMs + 200,
        undoEntries: updateUndoEntries
      })
      expect((await chat.undoMessage('undo-full-update')).ok).toBe(true)
      expect(cache.getCalendarAutomation(created.event.eventId)).toMatchObject({
        projectId: projA.id,
        projectName: 'UpdProjA',
        description: '旧备注',
        tagId: null,
        tagName: null,
        agentTool: 'codex',
        agentModel: 'gpt-5.4',
        agentEffort: 'medium',
        autoCreateSession: false,
        createWorktree: false,
        worktreeMode: 'isolated',
        baseBranch: 'main',
        executionSkill: 'superpowers:brainstorming',
        launchMode: 'scheduled',
        priority: 'P1'
      })
      expect(cache.getTag(newTagId)).toBeNull()
    } finally {
      cache.close()
    }
  })

  it('supports worktreeMode, tagSharedDir, and createdTagId cleanup on undo in delegate_tag_goal', async () => {
    const cache = new AppCacheDb(':memory:')
    const sharedBase = makeTempDir('calcode-delegate-wt-')
    const nowMs = Date.parse('2026-12-31T14:00:00+08:00')
    try {
      const project = cache.upsertProjectByPath('/tmp/delegate-wt-proj', 'DelegateWt')
      const ctx = makeCtx(cache, { nowMs, tagSharedBaseDir: sharedBase })
      const chat = new TaskChatService({
        cache,
        settingsStore: ctx.settingsStore,
        workTaskService: ctx.workTaskService,
        tagSharedBaseDir: sharedBase,
        nowFn: () => nowMs,
        getBoard: ctx.getBoard,
        getSessionDetail: ctx.getSessionDetail,
        searchSessions: ctx.searchSessions
      })

      const res = await executeCalCodeTool(
        'delegate_tag_goal',
        {
          tagName: '共享Worktree目标',
          goal: '两步串行共享分支开发',
          projectId: project.id,
          agentTool: 'codex',
          worktreeMode: 'tag_shared',
          steps: [
            { title: '步骤 1', criteria: '完成后端' },
            { title: '步骤 2', criteria: '完成前端', after: [1] }
          ]
        },
        ctx
      )
      expect(res.ok).toBe(true)
      const data = res.result as {
        tagId: string
        tagName: string
        tagSharedDir?: string
        eventIds: string[]
        steps: Array<{ worktreeMode: string }>
      }
      expect(data.tagSharedDir).toBe(resolveTagSharedDir(data.tagId, sharedBase))
      expect(data.steps.map((s) => s.worktreeMode)).toEqual(['tag_shared', 'tag_shared'])
      for (const eventId of data.eventIds) {
        expect(cache.getCalendarAutomation(eventId)?.worktreeMode).toBe('tag_shared')
      }

      // Undoing delegate_tag_goal removes both events AND cleans up the newly created tag
      cache.saveTaskChatMessage({
        id: 'undo-delegate-goal',
        role: 'assistant',
        content: 'delegated',
        createdAt: nowMs + 100,
        undoEntries: ctx.undoEntries
      })
      expect((await chat.undoMessage('undo-delegate-goal')).ok).toBe(true)
      expect(cache.getEffectiveCalendarEvents()).toHaveLength(0)
      expect(cache.getTag(data.tagId)).toBeNull()
    } finally {
      cache.close()
    }
  })
})
