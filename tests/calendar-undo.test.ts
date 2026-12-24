import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { saveCalendarDrafts } from '../src/main/services/calendar-sync'
import {
  pushCalendarHistory,
  type CalendarHistorySnapshot
} from '../src/renderer/src/utils/calendar-shortcuts'
import {
  areAutomationSnapshotsEqual,
  automationInputToSnapshot,
  automationToSnapshot,
  canDisableAutoCreateDirectly,
  canStopSubtaskDirectly,
  describeBlockedAutomationItem,
  executeCalendarHistoryStep
} from '../src/renderer/src/utils/calendar-undo'
import { calendarAutomationForSave } from '../src/shared/calendar-events'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import type {
  CalendarEventAutomation,
  CalendarEventAutomationInput,
  CalendarEventItem,
  PendingCalendarOp
} from '../src/shared/types'

/**
 * In-memory harness mirroring CalendarView's undo/redo + SQLite draft/automation persistence.
 */
function createCalendarUndoHarness(db: AppCacheDb) {
  let pendingOps: PendingCalendarOp[] = db.getLocalCalendarCache().pendingOps
  let automations: Record<string, CalendarEventAutomation> = Object.fromEntries(
    db.listCalendarAutomations().map((a) => [a.eventId, a])
  )
  let undoStack: CalendarHistorySnapshot<() => string>[] = []
  let redoStack: CalendarHistorySnapshot<() => string>[] = []

  const syncFromDb = () => {
    pendingOps = db.getLocalCalendarCache().pendingOps
    automations = Object.fromEntries(
      db.listCalendarAutomations().map((a) => [a.eventId, a])
    )
  }

  const saveDrafts = async (next: PendingCalendarOp[]) => {
    saveCalendarDrafts(db, pendingOps, next)
    pendingOps = next
    return true
  }

  const createLocalEvent = async (
    title: string,
    startAt: number,
    endAt: number,
    automation?: CalendarEventAutomationInput | null,
    tempId = `local-${startAt}`
  ) => {
    const prevOps = pendingOps
    const nextOps: PendingCalendarOp[] = [
      ...prevOps,
      {
        kind: 'create',
        tempId,
        input: { projectName: '', title, startAt, endAt, allDay: false, notes: '' }
      }
    ]
    undoStack = pushCalendarHistory(undoStack, {
      pendingOps: prevOps,
      label: () => `新建「${title}」`,
      automations: automation ? { [tempId]: null } : undefined
    })
    redoStack = []
    await saveDrafts(nextOps)
    if (automation) {
      const saved = db.upsertCalendarAutomation(tempId, automation)
      automations = { ...automations, [tempId]: saved }
    }
    return tempId
  }

  const updateLocalEvent = async (
    eventId: string,
    patch: { title: string; startAt: number; endAt: number; notes?: string },
    automation?: CalendarEventAutomationInput | null
  ) => {
    const prevAuto = automations[eventId] ?? null
    const prevSnap = automationToSnapshot(prevAuto)
    const autoChanged =
      automation !== undefined
        ? !areAutomationSnapshotsEqual(prevSnap, automationInputToSnapshot(automation, prevAuto))
        : false

    const prevOps = pendingOps
    const nextOps: PendingCalendarOp[] = prevOps.map((op) =>
      op.kind === 'create' && op.tempId === eventId
        ? {
            kind: 'create',
            tempId: op.tempId,
            input: {
              ...op.input,
              title: patch.title,
              startAt: patch.startAt,
              endAt: patch.endAt,
              notes: patch.notes ?? op.input.notes
            }
          }
        : op
    )
    undoStack = pushCalendarHistory(undoStack, {
      pendingOps: prevOps,
      label: () => `修改「${patch.title}」`,
      automations: autoChanged ? { [eventId]: prevSnap } : undefined
    })
    redoStack = []
    await saveDrafts(nextOps)

    if (automation !== undefined) {
      if (automation === null) {
        db.deleteCalendarAutomation(eventId)
        const remaining = db.getCalendarAutomation(eventId)
        const nextMap = { ...automations }
        if (remaining) nextMap[eventId] = remaining
        else delete nextMap[eventId]
        automations = nextMap
      } else {
        const saved = db.upsertCalendarAutomation(eventId, automation)
        automations = { ...automations, [eventId]: saved }
      }
    }
  }

  const deleteLocalEvent = async (eventId: string, title: string) => {
    const prevAuto = automations[eventId] ?? null
    const prevOps = pendingOps
    const nextOps = prevOps.filter((op) => !(op.kind === 'create' && op.tempId === eventId))
    undoStack = pushCalendarHistory(undoStack, {
      pendingOps: prevOps,
      label: () => `删除「${title}」`,
      automations: prevAuto ? { [eventId]: automationToSnapshot(prevAuto) } : undefined
    })
    redoStack = []
    await saveDrafts(nextOps)
    db.deleteCalendarAutomation(eventId)
    const remaining = db.getCalendarAutomation(eventId)
    const nextMap = { ...automations }
    if (remaining) nextMap[eventId] = remaining
    else delete nextMap[eventId]
    automations = nextMap
  }

  const step = async (
    direction: 'undo' | 'redo',
    overrides?: {
      saveDrafts?: (next: PendingCalendarOp[]) => Promise<boolean>
      restoreAutomation?: (
        eventId: string,
        snapshot: ReturnType<typeof automationToSnapshot>
      ) => Promise<ReturnType<AppCacheDb['restoreCalendarAutomation']>>
    }
  ) => {
    const sourceStack = direction === 'undo' ? undoStack : redoStack
    const targetStack = direction === 'undo' ? redoStack : undoStack
    const res = await executeCalendarHistoryStep({
      direction,
      sourceStack,
      targetStack,
      currentPendingOps: pendingOps,
      currentAutomations: automations,
      resolveEventTitle: (eventId) =>
        db.getEffectiveCalendarEvents().find((ev) => ev.eventId === eventId)?.title ?? eventId,
      saveDrafts: overrides?.saveDrafts ?? saveDrafts,
      restoreAutomation:
        overrides?.restoreAutomation ??
        (async (eventId, snapshot) => db.restoreCalendarAutomation(eventId, snapshot))
    })
    if (res.status === 'applied') {
      if (direction === 'undo') {
        undoStack = res.nextSourceStack
        redoStack = res.nextTargetStack
      } else {
        redoStack = res.nextSourceStack
        undoStack = res.nextTargetStack
      }
      if (res.automationUpdates.length > 0) {
        const nextMap = { ...automations }
        for (const { eventId, automation } of res.automationUpdates) {
          if (automation) nextMap[eventId] = automation
          else delete nextMap[eventId]
        }
        automations = nextMap
      }
    }
    return res
  }

  return {
    createLocalEvent,
    updateLocalEvent,
    deleteLocalEvent,
    syncFromDb,
    undo: (overrides?: Parameters<typeof step>[1]) => step('undo', overrides),
    redo: (overrides?: Parameters<typeof step>[1]) => step('redo', overrides),
    getPendingOps: () => pendingOps,
    getAutomations: () => automations,
    getUndoDepth: () => undoStack.length,
    getRedoDepth: () => redoStack.length
  }
}

describe('Calendar edit undo/redo with automation configuration snapshots', () => {
  let db: AppCacheDb
  const futureStart = Date.UTC(2026, 11, 25, 14, 0)
  const futureEnd = Date.UTC(2026, 11, 25, 15, 0)

  beforeEach(() => {
    db = new AppCacheDb(':memory:')
    initializeLanguage('zh-CN', 'zh-CN')
  })

  afterEach(() => {
    db.close()
    initializeLanguage('system', 'zh-CN')
  })

  const standalone = {
    projectId: null,
    tagId: null,
    agentTool: null,
    autoCreateSession: false,
    createWorktree: false
  }

  it.each(['P0', 'P2'] as const)('keeps standalone priority %s across a title-only edit (#23)', async priority => {
    const harness = createCalendarUndoHarness(db)
    const event = { title: '整理发布记录', startAt: futureStart, endAt: futureEnd }
    const eventId = await harness.createLocalEvent(event.title, futureStart, futureEnd)

    await harness.updateLocalEvent(eventId, event, calendarAutomationForSave({ ...standalone, priority }))
    const saved = db.getCalendarAutomation(eventId)
    expect(saved?.priority).toBe(priority)

    const renamed = { ...event, title: '整理发布记录 v2' }
    await harness.updateLocalEvent(eventId, renamed, calendarAutomationForSave(standalone, saved))
    expect(db.getEffectiveCalendarEvents()[0].title).toBe(renamed.title)
    const reopened = db.getCalendarAutomation(eventId)
    expect(reopened?.priority).toBe(priority)

    const reset = calendarAutomationForSave({ ...standalone, priority: 'P1' }, reopened)
    await harness.updateLocalEvent(eventId, renamed, reset)
    expect(db.getCalendarAutomation(eventId)?.priority).toBe('P1')
  })

  it('leaves default events unconfigured and preserves task priority when a tag is cleared', () => {
    expect(calendarAutomationForSave(standalone)).toBeNull()
    expect(calendarAutomationForSave(standalone, { priority: 'P1' })).toBeNull()

    const taggedP0 = { tagId: 'parent', priority: 'P0' } as const
    const keptTag = calendarAutomationForSave({ ...standalone, tagId: taggedP0.tagId }, taggedP0)
    expect(keptTag?.tagId).toBe(taggedP0.tagId)
    expect(keptTag?.priority).toBeUndefined()

    const untaggedP0 = calendarAutomationForSave(standalone, taggedP0)
    expect(untaggedP0?.tagId).toBeNull()
    expect(untaggedP0?.priority).toBe('P0')
  })

  it('reverts title, Codex association, and scheduled auto-create together on Ctrl+Z for an untriggered future event (Issue #36)', async () => {
    const harness = createCalendarUndoHarness(db)

    // 1. Create future local event 「测试排期」 with no agent & auto-create off
    const eventId = await harness.createLocalEvent('测试排期', futureStart, futureEnd, null, 'local-issue-36')
    expect(db.getEffectiveCalendarEvents().map((e) => e.title)).toEqual(['测试排期'])
    expect(db.getCalendarAutomation(eventId)).toBeNull()

    // 2. Single edit: rename to 「测试排期已编辑」 + bind Codex + enable auto-create at start time
    await harness.updateLocalEvent(
      eventId,
      { title: '测试排期已编辑', startAt: futureStart, endAt: futureEnd },
      {
        projectId: null,
        agentTool: 'codex',
        agentModel: null,
        agentEffort: null,
        autoCreateSession: true,
        createWorktree: false,
        baseBranch: null
      }
    )

    const editedEvent = db.getEffectiveCalendarEvents().find((e) => e.eventId === eventId)!
    const editedAuto = db.getCalendarAutomation(eventId)!
    expect(editedEvent.title).toBe('测试排期已编辑')
    expect(editedAuto.agentTool).toBe('codex')
    expect(editedAuto.autoCreateSession).toBe(true)
    expect(editedAuto.status).toBe('pending')

    // Confirm modal reflects pending auto-creation before undo
    const { CalendarEventModal } = await vi.importActual<{
      CalendarEventModal: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarEventModal')
    const renderModal = (ev: CalendarEventItem, auto: CalendarEventAutomation | null) =>
      renderToStaticMarkup(
        createElement(CalendarEventModal, {
          isOpen: true,
          mode: 'edit',
          initialEvent: ev,
          initialAutomation: auto,
          calendars: [],
          defaultWriteCalendar: '',
          projects: [],
          tags: [],
          agentLaunchOptions: [
            { tool: 'codex', label: 'Codex', enabled: true, detected: true, models: [] }
          ],
          onPickProjectFolder: vi.fn(),
          onClose: vi.fn(),
          onCreate: vi.fn(),
          onUpdate: vi.fn(),
          onDelete: vi.fn()
        })
      )

    expect(renderModal(editedEvent, editedAuto)).toContain('等待到达开始时间自动创建')

    // 3. Ctrl+Z Undo
    const undoRes = await harness.undo()
    expect(undoRes.status).toBe('applied')
    expect(undoRes.notice).toBeNull()

    // 4. Verify UI state, SQLite persistence, and reopened modal are all completely rolled back
    const revertedEvent = db.getEffectiveCalendarEvents().find((e) => e.eventId === eventId)!
    expect(revertedEvent.title).toBe('测试排期')
    expect(db.getCalendarAutomation(eventId)).toBeNull()
    expect(db.listCalendarAutomations()).toHaveLength(0)
    expect(harness.getAutomations()[eventId]).toBeUndefined()

    const reopenedHtml = renderModal(revertedEvent, harness.getAutomations()[eventId] ?? null)
    expect(reopenedHtml).not.toContain('等待到达开始时间自动创建')

    // 5. Redo restores both title and Codex auto-create cleanly
    const redoRes = await harness.redo()
    expect(redoRes.status).toBe('applied')
    expect(redoRes.notice).toBeNull()
    expect(db.getEffectiveCalendarEvents().find((e) => e.eventId === eventId)?.title).toBe('测试排期已编辑')
    expect(db.getCalendarAutomation(eventId)).toMatchObject({
      agentTool: 'codex',
      autoCreateSession: true,
      status: 'pending'
    })
  })

  it('restores prior automation configuration and resets queued status when undoing an edit', async () => {
    const harness = createCalendarUndoHarness(db)
    const eventId = await harness.createLocalEvent(
      '已有智能体日程',
      futureStart,
      futureEnd,
      {
        projectId: null,
        agentTool: 'claude-code',
        agentModel: 'claude-sonnet',
        agentEffort: 'medium',
        autoCreateSession: false,
        createWorktree: false,
        baseBranch: null
      },
      'local-prior-auto'
    )

    // Edit to Codex + auto-create on, and simulate scheduler queueing it
    await harness.updateLocalEvent(
      eventId,
      { title: '切换为 Codex', startAt: futureStart, endAt: futureEnd },
      {
        projectId: null,
        agentTool: 'codex',
        agentModel: 'gpt-5',
        agentEffort: 'high',
        autoCreateSession: true,
        createWorktree: false,
        baseBranch: null
      }
    )
    db.updateCalendarAutomationRuntime(eventId, { status: 'queued', lastError: '派发已暂停' })
    harness.syncFromDb()

    const undoRes = await harness.undo()
    expect(undoRes.status).toBe('applied')
    expect(undoRes.notice).toBeNull()

    const restored = db.getCalendarAutomation(eventId)!
    expect(restored).toMatchObject({
      agentTool: 'claude-code',
      agentModel: 'claude-sonnet',
      agentEffort: 'medium',
      autoCreateSession: false,
      status: 'pending'
    })
    expect(restored.lastError).toBeNull()
    expect(harness.getAutomations()[eventId]).toEqual(restored)
  })

  it('reports explicit non-undoable items and direct close controls when execution already triggered or has external side effects', async () => {
    const harness = createCalendarUndoHarness(db)
    const eventId = await harness.createLocalEvent('测试排期', futureStart, futureEnd, null, 'local-launched')

    await harness.updateLocalEvent(
      eventId,
      { title: '测试排期已编辑', startAt: futureStart, endAt: futureEnd },
      {
        projectId: null,
        agentTool: 'codex',
        agentModel: null,
        agentEffort: null,
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main'
      }
    )

    // Simulate scheduler already created worktree + launched Codex session before Ctrl+Z
    db.updateCalendarAutomationRuntime(eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'codex-session-001',
      worktreePath: '/tmp/wt/demo',
      worktreeBranch: 'calcode/demo-branch',
      prNumber: 42,
      prUrl: 'https://example.com/org/repo/pull/42'
    })
    harness.syncFromDb()

    const undoRes = await harness.undo()
    expect(undoRes.status).toBe('applied')
    // Title still rolled back
    expect(db.getEffectiveCalendarEvents().find((e) => e.eventId === eventId)?.title).toBe('测试排期')

    // Execution record preserved in SQLite, while autoCreateSession is safely disabled
    const persisted = db.getCalendarAutomation(eventId)!
    expect(persisted.status).toBe('created')
    expect(persisted.createdSessionId).toBe('codex-session-001')
    expect(persisted.agentTool).toBe('codex')
    expect(persisted.autoCreateSession).toBe(false)
    expect(harness.getAutomations()[eventId]).toEqual(persisted)

    // Explicit non-undoable notice & direct close capability
    expect(undoRes.notice).not.toBeNull()
    expect(undoRes.notice!.items).toHaveLength(1)
    const item = undoRes.notice!.items[0]
    expect(item.blockedReasons).toEqual(
      expect.arrayContaining(['session_created', 'worktree_created', 'pr_linked'])
    )
    expect(item.autoCreateDisabled).toBe(true)
    expect(canStopSubtaskDirectly(item)).toBe(true)
    expect(canDisableAutoCreateDirectly(item)).toBe(false)

    const zhDesc = describeBlockedAutomationItem(item)
    expect(zhDesc).toContain('Codex')
    expect(zhDesc).toContain('已创建会话')
    expect(zhDesc).toContain('calcode/demo-branch')
    expect(zhDesc).toContain('PR #42')
    expect(zhDesc).toContain('已自动关闭定时启动')

    setLanguagePreference('en')
    const enDesc = describeBlockedAutomationItem(item)
    expect(enDesc).toContain('Linked to Codex')
    expect(enDesc).toContain('Session created')
    expect(enDesc).toContain('calcode/demo-branch')
    expect(enDesc).toContain('PR #42')
    expect(enDesc).toContain('Scheduled auto-start turned off')
  })

  it.each([
    { status: 'preparing' as const, reason: 'worktree_preparing' as const, zhLabel: '正在准备工作目录' },
    { status: 'running' as const, reason: 'launch_running' as const, zhLabel: '正在创建会话' },
    { status: 'interrupted' as const, reason: 'launch_interrupted' as const, zhLabel: '上次启动中断待核查' }
  ])('preserves $status execution record, disables auto-create, and flags $reason on undo', async ({ status, reason, zhLabel }) => {
    const harness = createCalendarUndoHarness(db)
    const eventId = await harness.createLocalEvent('测试任务', futureStart, futureEnd, null, `local-${status}`)
    await harness.updateLocalEvent(
      eventId,
      { title: '测试任务已编辑', startAt: futureStart, endAt: futureEnd },
      {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      }
    )
    db.updateCalendarAutomationRuntime(eventId, { status })
    harness.syncFromDb()

    const undoRes = await harness.undo()
    expect(undoRes.status).toBe('applied')
    expect(db.getCalendarAutomation(eventId)?.status).toBe(status)
    expect(db.getCalendarAutomation(eventId)?.autoCreateSession).toBe(false)
    expect(undoRes.notice?.items[0].blockedReasons).toContain(reason)
    expect(describeBlockedAutomationItem(undoRes.notice!.items[0])).toContain(zhLabel)
    expect(canStopSubtaskDirectly(undoRes.notice!.items[0])).toBe(true)
  })

  it('keeps UI aligned and offers a direct turn-off entry when automation rollback fails to persist', async () => {
    const harness = createCalendarUndoHarness(db)
    const eventId = await harness.createLocalEvent('测试排期', futureStart, futureEnd, null, 'local-fail')
    await harness.updateLocalEvent(
      eventId,
      { title: '测试排期已编辑', startAt: futureStart, endAt: futureEnd },
      {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      }
    )

    const undoRes = await harness.undo({
      restoreAutomation: async () => {
        throw new Error('SQLite busy')
      }
    })
    expect(undoRes.status).toBe('applied')
    expect(db.getEffectiveCalendarEvents().find((e) => e.eventId === eventId)?.title).toBe('测试排期')
    // Automation stays visible in UI because persistence failed
    expect(harness.getAutomations()[eventId]?.autoCreateSession).toBe(true)
    expect(undoRes.notice).not.toBeNull()
    const item = undoRes.notice!.items[0]
    expect(item.blockedReasons).toEqual(['persist_failed'])
    expect(canDisableAutoCreateDirectly(item)).toBe(true)
    expect(describeBlockedAutomationItem(item)).toContain('定时自动创建仍开启')
    expect(describeBlockedAutomationItem(item)).toContain('SQLite busy')
  })

  it('regressions: title-only undo (even on launched event), repeated undo past empty, and multi-step edit/undo/redo', async () => {
    const harness = createCalendarUndoHarness(db)
    const eventId = await harness.createLocalEvent('初始标题', futureStart, futureEnd, null, 'local-multi')

    // Step 1: title-only edit
    await harness.updateLocalEvent(eventId, { title: '标题 v1', startAt: futureStart, endAt: futureEnd })

    // Step 2: title + Codex + auto-create
    await harness.updateLocalEvent(
      eventId,
      { title: '标题 v2', startAt: futureStart, endAt: futureEnd },
      {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      }
    )

    // Step 3: title + switch to Claude + auto-create off
    await harness.updateLocalEvent(
      eventId,
      { title: '标题 v3', startAt: futureStart, endAt: futureEnd },
      {
        projectId: null,
        agentTool: 'claude-code',
        autoCreateSession: false,
        createWorktree: false
      }
    )

    // Step 4: title-only edit (passing unchanged automation payload, as CalendarEventModal does)
    await harness.updateLocalEvent(
      eventId,
      { title: '标题 v4', startAt: futureStart, endAt: futureEnd },
      {
        projectId: null,
        agentTool: 'claude-code',
        autoCreateSession: false,
        createWorktree: false
      }
    )

    const restoreSpy = vi.fn(async (id: string, snap: ReturnType<typeof automationToSnapshot>) =>
      db.restoreCalendarAutomation(id, snap)
    )

    // Undo Step 4 -> title v3, automation untouched (spy not called!)
    const u4 = await harness.undo({ restoreAutomation: restoreSpy })
    expect(u4.status).toBe('applied')
    expect(u4.notice).toBeNull()
    expect(restoreSpy).not.toHaveBeenCalled()
    expect(db.getEffectiveCalendarEvents()[0].title).toBe('标题 v3')
    expect(db.getCalendarAutomation(eventId)?.agentTool).toBe('claude-code')

    // Undo Step 3 -> title v2 + Codex + autoCreateSession: true
    const u3 = await harness.undo({ restoreAutomation: restoreSpy })
    expect(u3.status).toBe('applied')
    expect(u3.notice).toBeNull()
    expect(db.getEffectiveCalendarEvents()[0].title).toBe('标题 v2')
    expect(db.getCalendarAutomation(eventId)).toMatchObject({
      agentTool: 'codex',
      autoCreateSession: true
    })

    // Undo Step 2 -> title v1 + no automation in DB
    const u2 = await harness.undo({ restoreAutomation: restoreSpy })
    expect(u2.status).toBe('applied')
    expect(u2.notice).toBeNull()
    expect(db.getEffectiveCalendarEvents()[0].title).toBe('标题 v1')
    expect(db.getCalendarAutomation(eventId)).toBeNull()

    // Undo Step 1 -> 初始标题 + no automation
    const u1 = await harness.undo({ restoreAutomation: restoreSpy })
    expect(u1.status).toBe('applied')
    expect(u1.notice).toBeNull()
    expect(db.getEffectiveCalendarEvents()[0].title).toBe('初始标题')
    expect(db.getCalendarAutomation(eventId)).toBeNull()

    // Undo Create -> event removed
    const u0 = await harness.undo({ restoreAutomation: restoreSpy })
    expect(u0.status).toBe('applied')
    expect(db.getEffectiveCalendarEvents()).toHaveLength(0)

    // Repeated undo past empty stack is a safe no-op
    expect((await harness.undo()).status).toBe('empty')
    expect((await harness.undo()).status).toBe('empty')

    // Redo all 5 steps back to v4
    expect((await harness.redo()).status).toBe('applied')
    expect(db.getEffectiveCalendarEvents()[0].title).toBe('初始标题')
    expect((await harness.redo()).status).toBe('applied')
    expect(db.getEffectiveCalendarEvents()[0].title).toBe('标题 v1')
    expect(db.getCalendarAutomation(eventId)).toBeNull()
    expect((await harness.redo()).status).toBe('applied')
    expect(db.getEffectiveCalendarEvents()[0].title).toBe('标题 v2')
    expect(db.getCalendarAutomation(eventId)).toMatchObject({
      agentTool: 'codex',
      autoCreateSession: true
    })
    expect((await harness.redo()).status).toBe('applied')
    expect(db.getEffectiveCalendarEvents()[0].title).toBe('标题 v3')
    expect(db.getCalendarAutomation(eventId)).toMatchObject({
      agentTool: 'claude-code',
      autoCreateSession: false
    })
    expect((await harness.redo()).status).toBe('applied')
    expect(db.getEffectiveCalendarEvents()[0].title).toBe('标题 v4')
    expect((await harness.redo()).status).toBe('empty')

    // Even if this event later launches a session, a title-only edit + undo triggers zero false warnings
    db.updateCalendarAutomationRuntime(eventId, { status: 'created', createdSessionId: 'sess-existing' })
    harness.syncFromDb()
    await harness.updateLocalEvent(
      eventId,
      { title: '标题 v5', startAt: futureStart, endAt: futureEnd },
      {
        projectId: null,
        agentTool: 'claude-code',
        autoCreateSession: false,
        createWorktree: false
      }
    )
    const titleOnlyUndo = await harness.undo()
    expect(titleOnlyUndo.status).toBe('applied')
    expect(titleOnlyUndo.notice).toBeNull()
    expect(db.getEffectiveCalendarEvents()[0].title).toBe('标题 v4')
  })

  it('restores untriggered automation on undo of create and delete, and preserves stack if saveDrafts fails', async () => {
    const harness = createCalendarUndoHarness(db)
    const eventId = await harness.createLocalEvent(
      '带自动化新建',
      futureStart,
      futureEnd,
      {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      },
      'local-create-del'
    )
    expect(db.getCalendarAutomation(eventId)?.agentTool).toBe('codex')

    // Delete event -> automation deleted -> Undo delete -> both event and automation restored
    await harness.deleteLocalEvent(eventId, '带自动化新建')
    expect(db.getEffectiveCalendarEvents()).toHaveLength(0)
    expect(db.getCalendarAutomation(eventId)).toBeNull()

    // Failed saveDrafts leaves stacks and DB untouched
    const depthBefore = harness.getUndoDepth()
    const failedUndo = await harness.undo({ saveDrafts: async () => false })
    expect(failedUndo.status).toBe('failed')
    expect(harness.getUndoDepth()).toBe(depthBefore)
    expect(db.getCalendarAutomation(eventId)).toBeNull()

    // Successful undo restores event and automation
    const restoredDelete = await harness.undo()
    expect(restoredDelete.status).toBe('applied')
    expect(restoredDelete.notice).toBeNull()
    expect(db.getEffectiveCalendarEvents()).toHaveLength(1)
    expect(db.getCalendarAutomation(eventId)).toMatchObject({
      agentTool: 'codex',
      autoCreateSession: true,
      status: 'pending'
    })

    // Undo original creation removes both event and automation
    const undoneCreate = await harness.undo()
    expect(undoneCreate.status).toBe('applied')
    expect(db.getEffectiveCalendarEvents()).toHaveLength(0)
    expect(db.getCalendarAutomation(eventId)).toBeNull()
  })

  it('returns blocked (not partial) when already-created session has autoCreateSession off or is already closed', () => {
    const ev = db.createLocalCalendarEvent({
      title: '已执行任务',
      startAt: futureStart,
      endAt: futureEnd
    })
    db.upsertCalendarAutomation(ev.eventId, {
      projectId: null,
      agentTool: 'codex',
      autoCreateSession: false,
      createWorktree: false
    })
    db.updateCalendarAutomationRuntime(ev.eventId, {
      status: 'created',
      createdSessionId: 'sess-closed',
      runState: 'cancelled',
      closedAt: futureStart
    })

    const res = db.restoreCalendarAutomation(ev.eventId, null)
    expect(res.status).toBe('blocked')
    expect(res.autoCreateDisabled).toBe(false)
    expect(res.blockedReasons).toEqual(expect.arrayContaining(['session_created', 'subtask_closed']))
    expect(res.automation?.createdSessionId).toBe('sess-closed')
    expect(
      canStopSubtaskDirectly({
        eventId: ev.eventId,
        eventTitle: '已执行任务',
        automation: res.automation,
        blockedReasons: res.blockedReasons,
        autoCreateDisabled: false
      })
    ).toBe(false)
  })

  it('preserves allowEarlyStart and dependsOnEventIds across automation snapshots, equality checks, and undo', async () => {
    const preEv = db.createLocalCalendarEvent({
      title: '前置设计',
      startAt: futureStart - 3600_000,
      endAt: futureStart - 1800_000
    })
    const autoInput: CalendarEventAutomationInput = {
      projectId: null,
      agentTool: 'codex',
      autoCreateSession: true,
      allowEarlyStart: true,
      dependsOnEventIds: [preEv.eventId],
      createWorktree: false
    }
    const snapA = automationInputToSnapshot(autoInput)
    const snapB = automationInputToSnapshot({ ...autoInput, allowEarlyStart: false })
    const snapC = automationInputToSnapshot({ ...autoInput, dependsOnEventIds: [] })
    expect(snapA?.allowEarlyStart).toBe(true)
    expect(snapA?.dependsOnEventIds).toEqual([preEv.eventId])
    expect(areAutomationSnapshotsEqual(snapA, snapB)).toBe(false)
    expect(areAutomationSnapshotsEqual(snapA, snapC)).toBe(false)

    const harness = createCalendarUndoHarness(db)
    const childId = await harness.createLocalEvent('后置实现', futureStart, futureEnd, autoInput)
    const saved = db.getCalendarAutomation(childId)!
    const fromRow = automationToSnapshot(saved)
    expect(fromRow?.allowEarlyStart).toBe(true)
    expect(fromRow?.dependsOnEventIds).toEqual([preEv.eventId])

    // Restore from captured snapshot after deletion must keep both fields intact
    db.deleteCalendarAutomation(childId)
    const restored = db.restoreCalendarAutomation(childId, fromRow)
    expect(restored.status).toBe('restored')
    expect(restored.automation?.allowEarlyStart).toBe(true)
    expect(restored.automation?.dependsOnEventIds).toEqual([preEv.eventId])
  })
})
