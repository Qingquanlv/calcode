import { describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { executeCalCodeTool, type ToolExecutionContext } from '../src/main/services/calcode-tools'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { mapRawEventToCalendarItem } from '../src/shared/calendar-events'
import { mergeRangeEventsIntoCache } from '../src/shared/calendar-cache'
import { SettingsStore } from '../src/main/services/settings-store'

describe('calendar event fields', () => {
  const raw = {
    eventId: 'mac', title: '[UI] 埋点', calendarName: '工作', calendarType: 'local', startAt: 10, endAt: 20
  }

  it('keeps bracketed titles literal even when they start with the selected project name', () => {
    expect(mapRawEventToCalendarItem(raw)).toMatchObject({ title: raw.title, projectName: null })
    expect(mapRawEventToCalendarItem({ ...raw, projectName: 'UI' })).toMatchObject({
      title: raw.title, projectName: 'UI'
    })
  })

  it('keeps a local project on pull by event ID even after a rename, never by title', () => {
    const old = mapRawEventToCalendarItem({ ...raw, projectName: '支付' })
    const renamed = mapRawEventToCalendarItem({ ...raw, title: '【增长】 新标题', startAt: 5 })
    const other = mapRawEventToCalendarItem({ ...raw, eventId: 'another' })
    expect(mergeRangeEventsIntoCache([old], 0, 30, [other, renamed])).toEqual([
      { ...renamed, projectName: '支付' }, other
    ])
  })

  it('preserves the identity of individual occurrences', () => {
    const occurrence = mapRawEventToCalendarItem({
      ...raw, eventId: 'series::10', isRecurring: true, occurrenceAt: 10
    })
    expect(occurrence).toMatchObject({
      eventId: 'series::10', baseEventId: 'series', isRecurring: true, occurrenceAt: 10
    })
  })
})

describe('AppCacheDb main chat persistence & SettingsStore agent config', () => {
  it('keeps the exact configured or explicitly selected calendar name in chat drafts', async () => {
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache)
    const ctx = { cache, settingsStore, calendarActions: [], undoEntries: [], nowMs: 1 } as unknown as ToolExecutionContext
    try {
      cache.mergeCalendarEventsCache(0, 4000, [], { calendars: [], defaultCalendarName: 'Work' })
      settingsStore.saveSettings({ defaultWriteCalendar: 'Work ' })
      const input = { title: 'Draft', startAt: 1000, endAt: 2000 }
      expect(await executeCalCodeTool('create_calendar_event', input, ctx)).toMatchObject({ ok: true })
      expect(await executeCalCodeTool('create_calendar_event', {
        ...input, calendarName: ' Work', startAt: 3000, endAt: 4000
      }, ctx)).toMatchObject({ ok: true })
      settingsStore.saveSettings({ defaultWriteCalendar: '' })
      expect(cache.getEffectiveCalendarEvents().map(e => e.calendarName)).toEqual(['Work ', ' Work'])
    } finally {
      cache.close()
    }
  })

  it('keeps bracketed titles and project selection through chat edits, deletions and undo', async () => {
    const cache = new AppCacheDb(':memory:')
    const ctx: ToolExecutionContext = {
      cache, settingsStore: new SettingsStore(cache),
      getBoard: vi.fn(), getSessionDetail: vi.fn(), searchSessions: vi.fn(),
      nowMs: 0, defaultWindowStart: 0, defaultWindowEnd: 5000,
      seenRows: new Map(), calendarActions: [], undoEntries: [], loadedSkill: null
    }
    const chat = new TaskChatService(ctx)
    const run = async (name: string, args: Record<string, unknown>) => {
      ctx.undoEntries = []
      expect(await executeCalCodeTool(name, args, ctx)).toMatchObject({ ok: true })
      cache.saveTaskChatMessage({
        id: name, role: 'assistant', content: name, createdAt: 1, undoEntries: ctx.undoEntries
      })
    }
    const title = '[UI] 重构'
    await run('create_calendar_event', { title, startAt: 1000, endAt: 2000 })
    const [{ eventId }] = cache.getEffectiveCalendarEvents()
    const unassigned = { eventId, title, projectName: null }
    expect(cache.getEffectiveCalendarEvents()).toMatchObject([unassigned])
    await run('update_calendar_event', { eventId, projectName: '支付' })
    const assigned = { eventId, title, projectName: '支付' }
    expect(cache.getEffectiveCalendarEvents()).toMatchObject([assigned])
    await run('delete_calendar_event', { eventId })
    expect(cache.getEffectiveCalendarEvents()).toEqual([])
    expect((await chat.undoMessage('delete_calendar_event')).ok).toBe(true)
    expect(cache.getEffectiveCalendarEvents()).toMatchObject([assigned])
    expect((await chat.undoMessage('update_calendar_event')).ok).toBe(true)
    expect(cache.getEffectiveCalendarEvents()).toMatchObject([unassigned])
    const project = cache.upsertProjectByPath('/example/ui', 'Design')
    await run('create_calendar_event', { title, projectId: project.id, startAt: 3000, endAt: 4000 })
    expect(cache.getEffectiveCalendarEvents()).toMatchObject([unassigned, { title, projectName: 'Design' }])
    expect(cache.listAllTasks()).toMatchObject([{ taskTitle: title, projectName: 'Design' }])
    cache.close()
  })

  it.each([
    { saved: {}, expected: true },
    { saved: { antigravity: true }, expected: true },
    { saved: { antigravity: false }, expected: false },
    { saved: { antigravity: false, agy: true }, expected: true },
    { saved: { antigravity: true, agy: false }, expected: false }
  ])('uses the legacy Antigravity switch only when AGY is unset ($saved)', ({ saved, expected }) => {
    const cache = new AppCacheDb(':memory:')
    try {
      cache.setSetting('settings_enabled_agents', JSON.stringify(saved))
      const store = new SettingsStore(cache)
      expect(store.getAgentSettings().enabledAgents.agy).toBe(expected)
    } finally {
      cache.close()
    }
  })

  it('persists chat messages, undo flags, and agent/provider settings', () => {
    const cache = new AppCacheDb(':memory:')
    const store = new SettingsStore(cache)

    const saved = store.saveSettings({
      defaultWriteCalendar: '个人',
      enabledAgents: {
        codex: true,
        antigravity: true,
        agy: true,
        opencode: false,
        'claude-code': true,
        'deepseek-harness': false
      },
      agentCommands: { codex: '/opt/homebrew/bin/codex' }
    })

    expect(saved.defaultWriteCalendar).toBe('个人')
    expect(saved.enabledAgents?.opencode).toBe(false)
    expect(saved.enabledAgents?.['deepseek-harness']).toBe(false)
    expect(saved.agentCommands?.codex).toBe('/opt/homebrew/bin/codex')

    cache.saveTaskChatMessage({ id: 'm0', role: 'user', content: '添加测试', createdAt: 100 })
    cache.saveTaskChatMessage({
      id: 'm1',
      role: 'assistant',
      content: '已创建',
      sessionId: 'chat',
      triggerSource: { kind: 'github', eventId: 'trigger', repo: 'demo/sample', label: 'Issue' },
      model: 'gpt-5.4',
      actions: [{ kind: 'create', summary: '新增「测试」', title: '测试', ok: true }],
      undoEntries: [{ kind: 'delete_created', eventId: 'evt-99' }],
      undone: false,
      createdAt: 100
    })

    expect(cache.listTaskChatMessages().map(m => m.id)).toEqual(['m0', 'm1'])
    expect(cache.listTaskChatMessages(1)).toEqual([cache.getTaskChatMessage('m1')])
    expect(cache.getTaskChatMessage('m1')).toMatchObject({
      sessionId: 'chat', triggerSource: { eventId: 'trigger' }, undoEntries: [{ eventId: 'evt-99' }]
    })
    cache.markTaskChatMessageUndone('m1')
    expect(cache.getTaskChatMessage('m1')?.undone).toBe(true)

    cache.clearTaskChatMessages()
    expect(cache.listTaskChatMessages()).toHaveLength(0)
    cache.close()
  })

  it('supports allowEarlyStart, dependsOnEventIds, cycle rejection, and tagSharedDir in create/update_calendar_event tools', async () => {
    const { executeCalCodeTool } = await import('../src/main/services/calcode-tools')
    const cache = new AppCacheDb(':memory:')
    try {
      const settingsStore = new SettingsStore(cache)
      const tag = cache.upsertTag({ name: 'Checkout' })
      const ctx = {
        cache,
        settingsStore,
        orchestrator: {} as never,
        calendarActions: [],
        undoEntries: []
      }

      const first = await executeCalCodeTool(
        'create_calendar_event',
        {
          title: 'Checkout design',
          startAt: '2026-12-25T10:00:00+08:00',
          endAt: '2026-12-25T10:30:00+08:00',
          tagId: tag.id
        },
        ctx as never
      )
      expect(first.ok).toBe(true)
      const firstId = String((first.result as Record<string, unknown>).eventId)
      expect(String((first.result as Record<string, unknown>).tagSharedDir)).toContain(tag.id)

      const second = await executeCalCodeTool(
        'create_calendar_event',
        {
          title: 'Checkout impl',
          startAt: '2026-12-25T11:00:00+08:00',
          endAt: '2026-12-25T12:00:00+08:00',
          tagId: tag.id,
          agentTool: 'codex',
          autoCreateSession: true,
          allowEarlyStart: true,
          dependsOnEventIds: [firstId]
        },
        ctx as never
      )
      expect(second.ok).toBe(true)
      const secondId = String((second.result as Record<string, unknown>).eventId)
      expect(cache.getCalendarAutomation(secondId)?.allowEarlyStart).toBe(true)
      expect(cache.getCalendarAutomation(secondId)?.dependsOnEventIds).toEqual([firstId])

      // Updating first to depend on second must fail cleanly due to cycle
      const cyclic = await executeCalCodeTool(
        'update_calendar_event',
        {
          eventId: firstId,
          title: 'Checkout design',
          startAt: '2026-12-25T10:00:00+08:00',
          endAt: '2026-12-25T10:30:00+08:00',
          dependsOnEventIds: [secondId]
        },
        ctx as never
      )
      expect(cyclic.ok).toBe(false)

      // Valid update toggling allowEarlyStart on first succeeds
      const updated = await executeCalCodeTool(
        'update_calendar_event',
        {
          eventId: firstId,
          title: 'Checkout design v2',
          startAt: '2026-12-25T10:00:00+08:00',
          endAt: '2026-12-25T10:30:00+08:00',
          allowEarlyStart: true
        },
        ctx as never
      )
      expect(updated.ok).toBe(true)
      expect(cache.getCalendarAutomation(firstId)?.allowEarlyStart).toBe(true)
    } finally {
      cache.close()
    }
  })

  it('restores allowEarlyStart and dependsOnEventIds when undoing update_calendar_event from main chat', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const ctx: ToolExecutionContext = {
        cache,
        settingsStore: new SettingsStore(cache),
        getBoard: vi.fn(),
        getSessionDetail: vi.fn(),
        searchSessions: vi.fn(),
        nowMs: 0,
        defaultWindowStart: 0,
        defaultWindowEnd: 5000,
        seenRows: new Map(),
        calendarActions: [],
        undoEntries: [],
        loadedSkill: null
      }
      const chat = new TaskChatService(ctx)
      const pre = cache.createLocalCalendarEvent({ title: 'Design', startAt: 1000, endAt: 2000 })
      const child = cache.createLocalCalendarEvent({ title: 'Impl', startAt: 2000, endAt: 3000 })
      cache.upsertCalendarAutomation(child.eventId, {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        allowEarlyStart: false,
        dependsOnEventIds: [],
        createWorktree: false
      })

      ctx.undoEntries = []
      const res = await executeCalCodeTool(
        'update_calendar_event',
        {
          eventId: child.eventId,
          title: 'Impl updated',
          startAt: 2000,
          endAt: 3000,
          allowEarlyStart: true,
          dependsOnEventIds: [pre.eventId]
        },
        ctx
      )
      expect(res.ok).toBe(true)
      expect(cache.getCalendarAutomation(child.eventId)?.allowEarlyStart).toBe(true)
      expect(cache.getCalendarAutomation(child.eventId)?.dependsOnEventIds).toEqual([pre.eventId])

      cache.saveTaskChatMessage({
        id: 'undo-dep-update',
        role: 'assistant',
        content: 'updated',
        createdAt: 10,
        undoEntries: ctx.undoEntries
      })
      const undone = await chat.undoMessage('undo-dep-update')
      expect(undone.ok).toBe(true)
      expect(cache.getCalendarAutomation(child.eventId)?.allowEarlyStart).toBe(false)
      expect(cache.getCalendarAutomation(child.eventId)?.dependsOnEventIds).toEqual([])
    } finally {
      cache.close()
    }
  })

  it('defaults manual create_calendar_event deliveryMode to local_only even when project defaults to create_pr', async () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const proj = cache.upsertProjectByPath('/tmp/calcode-manual-default', 'CalCode')
      cache.updateProjectWorkflow(proj.id, { deliveryMode: 'create_pr' })
      const ctx = {
        cache,
        settingsStore: new SettingsStore(cache),
        calendarActions: [],
        undoEntries: []
      }
      const res = await executeCalCodeTool(
        'create_calendar_event',
        {
          title: '开源评估',
          startAt: '2026-12-25T13:00:00+08:00',
          endAt: '2026-12-25T14:00:00+08:00',
          projectId: proj.id,
          agentTool: 'codex',
          autoCreateSession: true
        },
        ctx as never
      )
      expect(res.ok).toBe(true)
      const eventId = String((res.result as Record<string, unknown>).eventId)
      expect(cache.getCalendarAutomation(eventId)?.deliveryMode).toBe('local_only')
      expect(cache.getCalendarAutomation(eventId)?.createWorktree).toBe(false)
    } finally {
      cache.close()
    }
  })
})
