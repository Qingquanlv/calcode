import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clipboard, contextBridge, ipcMain, ipcRenderer, type IpcMainInvokeEvent, type IpcRendererEvent } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { registerIpcHandlers, type RegisterIpcDeps } from '../src/main/ipc'
import { AppCacheDb } from '../src/main/db/app-cache'
import { AutomationOutboxService } from '../src/main/services/automation-outbox-service'
import { ChatAttachmentStore } from '../src/main/services/chat-attachment-store'
import { createCalendarEvent, deleteCalendarEvent, fetchCalendarEventsWindow, listCalendars } from '../src/main/services/calendar-service'
import { getLocale, initializeLanguage } from '../src/shared/i18n'
import { IPC_EVENTS, IPC_REQUESTS, type IpcRequest } from '../src/shared/ipc'
import type { ElectronAPI } from '../src/shared/types'
import '../src/preload'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
)

vi.mock('electron', () => ({
  clipboard: {
    read: vi.fn(async () => [])
  },
  contextBridge: { exposeInMainWorld: vi.fn() },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() }
}))
vi.mock('../src/main/services/calendar-service', () => ({
  listCalendars: vi.fn(), fetchCalendarEventsWindow: vi.fn(), createCalendarEvent: vi.fn(), deleteCalendarEvent: vi.fn()
}))

const api = vi.mocked(contextBridge.exposeInMainWorld).mock.calls[0][1] as Required<ElectronAPI>
const registered = vi.mocked(ipcMain.handle)

describe('IPC bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('exposes exactly the approved methods and binds requests to fixed channels', async () => {
    expect(Object.keys(api).sort()).toEqual([...Object.keys(IPC_REQUESTS), ...Object.keys(IPC_EVENTS)].sort())
    for (const [method, channel] of Object.entries(IPC_REQUESTS)) {
      await Reflect.apply(api[method as IpcRequest], api, [])
      expect(ipcRenderer.invoke).toHaveBeenLastCalledWith(channel)
    }
    await api.searchSessions('other:channel', 'codex')
    expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('session:search', 'other:channel', 'codex')
    for (const removed of ['refreshAll', 'hasCalendarCacheEvents', 'clearTaskChatHistory']) {
      expect(api).not.toHaveProperty(removed)
    }
  })

  it('excludes Electron events from callbacks and unsubscribes the exact listener', () => {
    const event = { sender: ipcRenderer } as IpcRendererEvent
    for (const [method, channel] of Object.entries(IPC_EVENTS)) {
      const callback = vi.fn()
      const unsubscribe = api[method as keyof typeof IPC_EVENTS](callback)
      const [registeredChannel, listener] = vi.mocked(ipcRenderer.on).mock.calls.at(-1)!
      expect(registeredChannel).toBe(channel)
      const noPayload = ['onOpenSettings', 'onAutomationUpdated', 'onTaskChatUpdated'].includes(method)
      const args = noPayload ? [] : [{ id: 'synthetic' }]
      listener(event, ...args)
      expect(callback).toHaveBeenCalledWith(...args)
      unsubscribe()
      expect(ipcRenderer.removeListener).toHaveBeenLastCalledWith(channel, listener)
    }
  })

  it('registers every request once, checks the sender before dispatch and removes all handlers', () => {
    const cleanup = registerIpcHandlers({ isTrustedSender: () => false } as unknown as RegisterIpcDeps)
    const channels = registered.mock.calls.map(([channel]) => channel)
    expect(channels.sort()).toEqual(Object.values(IPC_REQUESTS).sort())
    const all = [...channels, ...Object.values(IPC_EVENTS)]
    expect(new Set(all).size).toBe(all.length)
    for (const [, handler] of registered.mock.calls) {
      expect(() => handler({} as IpcMainInvokeEvent)).toThrow('非应用窗口')
    }
    cleanup()
    expect(vi.mocked(ipcMain.removeHandler).mock.calls.map(([name]) => name).sort()).toEqual(channels)
  })

  it('lists each task plan once without exposing notes, session data or moving the board watcher', async () => {
    const cache = new AppCacheDb(':memory:')
    const cleanup = registerIpcHandlers({ isTrustedSender: () => true, cache } as unknown as RegisterIpcDeps)
    try {
      const input = { title: 'Review', startAt: 0, endAt: 86400000, calendarName: 'Work', allDay: true }
      cache.createLocalCalendarEvent(input)
      const { eventId } = cache.createLocalCalendarEvent({ ...input, projectName: 'Demo', notes: 'private' })
      cache.upsertCalendarAutomation(eventId, {
        projectId: null, projectName: 'Demo', agentTool: 'codex', autoCreateSession: false, createWorktree: false
      })
      const key = cache.getTaskKeyForEvent(eventId)!
      cache.addManualBinding(key, 'codex', 'session-a')
      cache.addManualBinding(key, 'codex', 'session-b')

      const read = new Map(registered.mock.calls).get(IPC_REQUESTS.listGanttPlans)!
      expect(await read({} as IpcMainInvokeEvent)).toEqual([{ ...input, eventId, projectName: 'Demo', agentTool: 'codex' }])
      expect(fetchCalendarEventsWindow).not.toHaveBeenCalled()
    } finally {
      cleanup()
      cache.close()
    }
  })

  it('does not submit assessments when the renderer re-reads the localized queue', () => {
    const listQueue = vi.fn(() => [])
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true, triageQueueService: { listQueue }
    } as unknown as RegisterIpcDeps)
    try {
      const read = new Map(registered.mock.calls).get(IPC_REQUESTS.listTriageQueue)!
      read({} as IpcMainInvokeEvent)
      expect(listQueue).toHaveBeenCalledOnce()
    } finally {
      cleanup()
    }
  })

  it('persists only valid language choices and keeps the current locale if saving fails', () => {
    initializeLanguage('system', 'zh-Hans')
    const setSetting = vi.fn()
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true, systemLanguage: 'zh-Hans', cache: { setSetting }
    } as unknown as RegisterIpcDeps)
    const [, language] = registered.mock.calls.find(([name]) => name === IPC_REQUESTS.language)!
    const event = {} as IpcMainInvokeEvent
    try {
      expect(language(event)).toEqual({ preference: 'system', system: 'zh-Hans' })
      expect(() => language(event, 'auto')).toThrow()
      expect(setSetting).not.toHaveBeenCalled()
      expect(language(event, 'en').preference).toBe('en')
      expect(setSetting).toHaveBeenCalledWith('language', 'en')
      expect(getLocale()).toBe('en')
      setSetting.mockImplementationOnce(() => { throw new Error('disk full') })
      expect(() => language(event, 'zh-CN')).toThrow('disk full')
      expect(language(event).preference).toBe('en')
    } finally {
      cleanup()
      initializeLanguage('system', 'zh-CN')
    }
  })

  it('requires a literal confirmation to restart automation after an interruption', () => {
    const triggerNow = vi.fn()
    const dispatchEventToChat = vi.fn()
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true,
      calendarSessionScheduler: { triggerNow },
      githubAutomationService: { dispatchEventToChat }
    } as unknown as RegisterIpcDeps)
    for (const [channel, start] of [
      [IPC_REQUESTS.triggerCalendarAutomationNow, triggerNow],
      [IPC_REQUESTS.dispatchGithubEventToChat, dispatchEventToChat]
    ] as const) {
      const handler = registered.mock.calls.find(([name]) => name === channel)![1]
      handler({} as IpcMainInvokeEvent, 'event', 'true')
      expect(start).toHaveBeenLastCalledWith('event', false)
      handler({} as IpcMainInvokeEvent, 'event', true)
      expect(start).toHaveBeenLastCalledWith('event', true)
    }
    cleanup()
  })

  it('notifies triage only after agent settings are successfully saved', async () => {
    const saveSettings = vi.fn().mockResolvedValue({ enabledAgents: {} })
    const notifyBoardUpdated = vi.fn()
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true, orchestrator: { saveSettings }, triageQueueService: { notifyBoardUpdated }
    } as unknown as RegisterIpcDeps)
    try {
      const save = new Map(registered.mock.calls).get(IPC_REQUESTS.saveSettings)!
      const event = {} as IpcMainInvokeEvent
      await save(event, { defaultWriteCalendar: 'Work' })
      saveSettings.mockRejectedValueOnce(new Error('disk full'))
      await expect(save(event, { enabledAgents: {} })).rejects.toThrow('disk full')
      expect(notifyBoardUpdated).not.toHaveBeenCalled()
      expect(await save(event, { enabledAgents: {} })).toEqual({ enabledAgents: {} })
      expect(notifyBoardUpdated).toHaveBeenCalledTimes(1)
    } finally {
      cleanup()
    }
  })

  it('refreshes the preferred calendar without redirecting explicit or system-default drafts', async () => {
    const cache = new AppCacheDb(':memory:')
    let preferred = 'Private '
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true, cache, settingsStore: { getDefaultWriteCalendar: () => preferred }
    } as unknown as RegisterIpcDeps)
    try {
      cache.mergeCalendarEventsCache(0, 300, [], { calendars: [], defaultCalendarName: 'System' })
      const handlers = new Map(registered.mock.calls)
      const event = {} as IpcMainInvokeEvent
      const read = () => handlers.get(IPC_REQUESTS.getCalendarCache)!(event)
      const snapshot = await read()
      expect(snapshot).toMatchObject({ defaultCalendarName: 'System', defaultWriteCalendar: 'Private ' })
      const input = { title: 'Test', startAt: 100, endAt: 200 }
      const named = cache.createLocalCalendarEvent({ ...input, calendarName: snapshot.defaultWriteCalendar })
      const unnamed = cache.createLocalCalendarEvent(input)
      preferred = 'Shared'
      const current = await read()
      expect(current.defaultWriteCalendar).toBe('Shared')
      vi.mocked(createCalendarEvent)
        .mockResolvedValueOnce({ ...named, eventId: 'saved-1' })
        .mockResolvedValueOnce({ ...unnamed, eventId: 'saved-2', calendarName: 'System' })
      const result = await handlers.get(IPC_REQUESTS.pushCalendarChanges)!(event, current.pendingOps)
      expect(result).toEqual({ succeeded: 2, errors: [] })
      expect(vi.mocked(createCalendarEvent).mock.calls.map(([, draft]) => draft.calendarName)).toEqual(['Private ', undefined])
    } finally {
      cleanup()
      cache.close()
    }
  })

  it('never resurrects a deleted event when a previous renderer pull completes late', async () => {
    const cache = new AppCacheDb(':memory:')
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true, cache, settingsStore: { getSettings: () => ({}) }
    } as unknown as RegisterIpcDeps)
    const handlers = new Map(registered.mock.calls)
    const event = {} as IpcMainInvokeEvent
    const remote = {
      eventId: 'id', baseEventId: 'id', title: 'Old', startAt: 100, endAt: 200,
      allDay: false, isRecurring: false, projectName: null, notes: '', calendarName: 'Work', calendarType: 'local'
    }
    try {
      cache.mergeCalendarEventsCache(0, 300, [remote])
      cache.deleteLocalCalendarEvent({ eventId: remote.eventId })
      const ops = cache.getLocalCalendarCache().pendingOps
      let release!: () => void
      const reading = new Promise<void>(resolve => { release = resolve })
      vi.mocked(fetchCalendarEventsWindow).mockImplementationOnce(async () => {
        await reading
        return { ok: true, events: [remote], calendars: [], defaultCalendarName: '' }
      })
      vi.mocked(deleteCalendarEvent).mockResolvedValueOnce({ ok: true })
      const pull = handlers.get(IPC_REQUESTS.listCalendarEvents)!(event, 0, 300)
      const push = handlers.get(IPC_REQUESTS.pushCalendarChanges)!(event, ops)
      await new Promise(resolve => setImmediate(resolve))
      release()
      const [, result] = await Promise.all([pull, push])
      expect(result).toEqual({ succeeded: 1, errors: [] })
      expect(cache.getEffectiveCalendarEvents()).toEqual([])
      expect(cache.getLocalCalendarCache().pendingOps).toEqual([])
    } finally {
      cleanup()
      cache.close()
    }
  })

  it('lists calendars directly and schedules a check only for pending automatic sessions', async () => {
    const requestTick = vi.fn()
    const upsertCalendarAutomation = vi.fn()
    const restoreCalendarAutomation = vi.fn()
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true,
      helperPath: 'mock-helper',
      cache: { upsertCalendarAutomation, restoreCalendarAutomation },
      calendarSessionScheduler: { requestTick }
    } as unknown as RegisterIpcDeps)
    const handlers = new Map(registered.mock.calls)
    const event = {} as IpcMainInvokeEvent
    const calendars = [{ name: 'Work', type: 'local', allowsModifications: false }]
    vi.mocked(listCalendars)
      .mockResolvedValueOnce({ ok: true, calendars })
      .mockResolvedValueOnce({ ok: false, errorCode: 'PERMISSION_DENIED', message: 'denied' })
    const list = handlers.get(IPC_REQUESTS.listCalendars)!
    expect(await list(event)).toEqual(calendars)
    expect(listCalendars).toHaveBeenCalledWith('mock-helper')
    expect(await list(event)).toEqual([])

    const save = handlers.get(IPC_REQUESTS.saveCalendarAutomation)!
    for (const [status, autoCreateSession] of [['running', true], ['pending', false], ['pending', true]]) {
      const saved = { status, autoCreateSession }
      upsertCalendarAutomation.mockReturnValueOnce(saved)
      expect(save(event, 'event', {})).toEqual(saved)
    }
    expect(requestTick).toHaveBeenCalledTimes(1)

    const restore = handlers.get(IPC_REQUESTS.restoreCalendarAutomation)!
    restoreCalendarAutomation
      .mockReturnValueOnce({ status: 'restored', automation: null, blockedReasons: [] })
      .mockReturnValueOnce({
        status: 'restored',
        automation: { status: 'pending', autoCreateSession: true },
        blockedReasons: []
      })
    expect(restore(event, 'event', null)).toEqual({
      status: 'restored',
      automation: null,
      blockedReasons: []
    })
    expect(requestTick).toHaveBeenCalledTimes(1)
    expect(restore(event, 'event', { autoCreateSession: true })).toEqual({
      status: 'restored',
      automation: { status: 'pending', autoCreateSession: true },
      blockedReasons: []
    })
    expect(requestTick).toHaveBeenCalledTimes(2)
    cleanup()
  })

  it('rejects setSubtaskCompletion without writing local completion when the linked subtask is still running (#44)', async () => {
    const cache = new AppCacheDb(':memory:')
    const completeSubtask = vi.fn(async () => ({
      ok: false,
      error: '会话仍在运行，请等待回答结束后再操作'
    }))
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true,
      cache,
      workTaskService: { completeSubtask },
      sessionChatService: { isSending: () => false },
      calendarSessionScheduler: { isStartingSession: () => false },
      orchestrator: { getSessionRuntimeState: async () => null }
    } as unknown as RegisterIpcDeps)
    try {
      const ev = cache.createLocalCalendarEvent({
        title: 'Running Subtask',
        startAt: 1000,
        endAt: 2000,
        calendarName: 'Work',
        allDay: false
      })
      cache.upsertCalendarAutomation(ev.eventId, {
        projectId: null,
        projectName: null,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false
      })
      const taskKey = cache.getTaskKeyForEvent(ev.eventId)!
      const handler = new Map(registered.mock.calls).get(IPC_REQUESTS.setSubtaskCompletion)!
      await expect(
        handler({} as IpcMainInvokeEvent, {
          taskKey,
          tool: 'codex',
          sessionId: 'sess-running-1',
          completed: true
        })
      ).rejects.toThrow('会话仍在运行')
      expect(completeSubtask).toHaveBeenCalledTimes(1)
      expect(cache.getLocalCompletion(taskKey, 'codex', 'sess-running-1')).toBeUndefined()
    } finally {
      cleanup()
      cache.close()
    }
  })

  it('notifies triageQueueService after automation trigger, comment dispatch/ignore, and outbox review actions', async () => {
    const notifyBoardUpdated = vi.fn()
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true,
      calendarSessionScheduler: { triggerNow: vi.fn(async () => ({ ok: true })) },
      githubAutomationService: {
        dispatchEventToChat: vi.fn(async () => ({ ok: true })),
        ignoreEvent: vi.fn(() => ({ ok: true }))
      },
      outboxService: {
        approveAndSend: vi.fn(async () => ({ ok: true, item: null })),
        withdraw: vi.fn(() => ({ ok: true, item: null }))
      },
      triageQueueService: {
        notifyBoardUpdated,
        snoozeItem: vi.fn(() => ({ ok: true }))
      }
    } as unknown as RegisterIpcDeps)
    try {
      const handlers = new Map(registered.mock.calls)
      const event = {} as IpcMainInvokeEvent
      await handlers.get(IPC_REQUESTS.triggerCalendarAutomationNow)!(event, 'ev-1', false)
      await handlers.get(IPC_REQUESTS.dispatchGithubEventToChat)!(event, 'ghe-1', false)
      handlers.get(IPC_REQUESTS.ignoreGithubEvent)!(event, 'ghe-2', 'skip')
      await handlers.get(IPC_REQUESTS.approveOutboxItem)!(event, { id: 'ob-1' })
      handlers.get(IPC_REQUESTS.withdrawOutboxItem)!(event, 'ob-2')
      handlers.get(IPC_REQUESTS.snoozeTriageItem)!(event, { tool: 'event', sessionId: 'ev-1', minutes: 30 })
      expect(notifyBoardUpdated).toHaveBeenCalledTimes(5)
    } finally {
      cleanup()
    }
  })

  it('rejects a stale confirmation when only the text beyond the triage preview has changed', async () => {
    const cache = new AppCacheDb(':memory:')
    const postGithubComment = vi.fn(async () => ({ ok: true }))
    const outboxService = new AutomationOutboxService({ cache, postGithubComment })
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true, cache, outboxService
    } as unknown as RegisterIpcDeps)
    try {
      const handlers = new Map(registered.mock.calls)
      const event = {} as IpcMainInvokeEvent
      const read = handlers.get(IPC_REQUESTS.getOutboxReviewBody)!
      const approve = handlers.get(IPC_REQUESTS.approveOutboxItem)!
      const id = 'reply-under-review'
      const prefix = 'A'.repeat(650) + '\n'
      const secret = 'ghp_' + 'x'.repeat(36)
      cache.enqueueOutboxItemIfNew({
        id, provider: 'github', repo: 'demo/app', targetKind: 'pr_comment', targetNumber: 12,
        purpose: 'attention', status: 'draft', body: prefix + secret + ' Hold'
      })
      const reviewedBody = await read(event, id)
      expect(reviewedBody).toBe(prefix + '[已隐藏密钥] Hold')
      expect(postGithubComment).not.toHaveBeenCalled()

      const body = prefix + 'Publish'
      cache.updateOutboxItem(id, { body })
      expect(await approve(event, { id, reviewedBody })).toMatchObject({ ok: false, errorCode: 'VALIDATION_FAILED' })
      expect(cache.getOutboxItem(id)).toMatchObject({ body, status: 'draft', attempts: 0 })
      expect(postGithubComment).not.toHaveBeenCalled()
      const updated = await read(event, id)
      expect(updated).toBe(body)
      expect(await approve(event, { id, reviewedBody: updated })).toMatchObject({ ok: true })
      expect(postGithubComment).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        repo: 'demo/app', targetNumber: 12, body
      }))
      expect(await read(event, id)).toBeNull()
    } finally {
      cleanup()
      outboxService.stop()
      cache.close()
    }
  })

  it('counts only draft and failed outbox review items in getAutomationActionCount', () => {
    const cache = new AppCacheDb(':memory:')
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true,
      cache
    } as unknown as RegisterIpcDeps)
    try {
      const getCount = new Map(registered.mock.calls).get(IPC_REQUESTS.getAutomationActionCount)!
      const event = {} as IpcMainInvokeEvent
      expect(getCount(event)).toBe(0)

      cache.enqueueOutboxItemIfNew({
        id: 'ob-draft',
        provider: 'github',
        repo: 'acme/demo',
        targetKind: 'issue_comment',
        targetNumber: 1,
        purpose: 'result',
        body: 'draft reply',
        status: 'draft'
      })
      cache.enqueueOutboxItemIfNew({
        id: 'ob-failed',
        provider: 'github',
        repo: 'acme/demo',
        targetKind: 'issue_comment',
        targetNumber: 2,
        purpose: 'result',
        body: 'failed reply',
        status: 'draft'
      })
      cache.updateOutboxItem('ob-failed', { status: 'failed' })
      cache.enqueueOutboxItemIfNew({
        id: 'ob-pending',
        provider: 'github',
        repo: 'acme/demo',
        targetKind: 'issue_comment',
        targetNumber: 3,
        purpose: 'result',
        body: 'pending reply',
        status: 'pending'
      })
      cache.enqueueOutboxItemIfNew({
        id: 'ob-sent',
        provider: 'github',
        repo: 'acme/demo',
        targetKind: 'issue_comment',
        targetNumber: 4,
        purpose: 'result',
        body: 'sent reply',
        status: 'pending'
      })
      cache.updateOutboxItem('ob-sent', { status: 'sent' })
      expect(getCount(event)).toBe(2)

      cache.updateOutboxItem('ob-draft', { status: 'withdrawn' })
      expect(getCount(event)).toBe(1)
      cache.updateOutboxItem('ob-failed', { status: 'sent' })
      expect(getCount(event)).toBe(0)
    } finally {
      cleanup()
      cache.close()
    }
  })

  it('routes deleteTag through WorkTaskService and deletes linked calendar blocks', async () => {
    const cache = new AppCacheDb(':memory:')
    const onBoardChanged = vi.fn()
    const notifyBoardUpdated = vi.fn()
    const { WorkTaskService } = await import('../src/main/services/work-task-service')
    const workTaskService = new WorkTaskService({ cache, onBoardChanged })
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true,
      cache,
      workTaskService,
      triageQueueService: { notifyBoardUpdated },
      onBoardChanged
    } as unknown as RegisterIpcDeps)
    try {
      const handlers = new Map(registered.mock.calls)
      const event = {} as IpcMainInvokeEvent
      const tag = cache.upsertTag({ name: 'IPC Delete Linked Tag' })
      const created = workTaskService.createScheduledTask({
        title: 'Linked Block',
        tagId: tag.id,
        autoCreateSession: false,
        startAt: 1_700_000_000_000,
        endAt: 1_700_003_600_000
      })

      const deleteTag = handlers.get(IPC_REQUESTS.deleteTag)!
      const res = await deleteTag(event, { tagId: tag.id, deleteTasks: true })
      expect(res).toMatchObject({
        ok: true,
        deletedTagId: tag.id,
        deletedEventIds: [created.event.eventId]
      })
      expect(cache.getTag(tag.id)).toBeNull()
      expect(cache.getEffectiveCalendarEvents()).toHaveLength(0)
      expect(notifyBoardUpdated).toHaveBeenCalled()
    } finally {
      cleanup()
      cache.close()
    }
  })

  it('handles task chat image IPCs including macOS clipboard plist/file-url parsing, non-image signaling, PNG fallback, and safe draft deletion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ipc-img-test-'))
    const cache = new AppCacheDb(':memory:')
    const attachmentStore = new ChatAttachmentStore(join(dir, 'store'), {
      createThumbnailFn: () => null
    })
    const imgPath = join(dir, 'picked.png')
    const pdfPath = join(dir, 'notes.pdf')
    writeFileSync(imgPath, TINY_PNG)
    writeFileSync(pdfPath, '%PDF-1.4')

    const pickTaskChatImagePaths = vi.fn(async () => [imgPath])
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true,
      cache,
      attachmentStore,
      pickTaskChatImagePaths
    } as unknown as RegisterIpcDeps)
    const handlers = new Map(registered.mock.calls)
    const event = {} as IpcMainInvokeEvent

    try {
      // pickTaskChatImages
      const picked = await handlers.get(IPC_REQUESTS.pickTaskChatImages)!(event)
      expect(picked.images).toHaveLength(1)
      expect(picked.errors).toEqual([])
      const pickedName = picked.images[0].storageName

      // getTaskChatImageDataUrl
      expect(await handlers.get(IPC_REQUESTS.getTaskChatImageDataUrl)!(event, pickedName)).toBe(
        `data:image/png;base64,${TINY_PNG.toString('base64')}`
      )

      // ingestTaskChatImages
      const ingested = await handlers.get(IPC_REQUESTS.ingestTaskChatImages)!(event, {
        items: [{ base64: TINY_PNG.toString('base64'), name: 'drop.png', mimeType: 'image/png' }]
      })
      expect(ingested.images).toHaveLength(1)
      expect(ingested.errors).toEqual([])

      const makeClipboardItem = (entries: Record<string, Blob>) =>
        ({
          types: Object.keys(entries),
          getType: async (type: string) => entries[type]
        }) as unknown as Electron.ClipboardItem

      // readClipboardTaskChatImages: NSFilenamesPboardType with image
      vi.mocked(clipboard.read).mockResolvedValueOnce([
        makeClipboardItem({
          'electron application/osclipboard;format="NSFilenamesPboardType"': new Blob(
            [`<plist><array><string>${imgPath}</string></array></plist>`],
            { type: 'text/plain' }
          )
        })
      ])
      const clipPlist = await handlers.get(IPC_REQUESTS.readClipboardTaskChatImages)!(event)
      expect(clipPlist.images).toHaveLength(1)
      expect(clipPlist.hadNonImageFiles).toBeUndefined()

      // readClipboardTaskChatImages: public.file-url with non-image only sets hadNonImageFiles and does NOT fall back to image blob
      vi.mocked(clipboard.read).mockResolvedValueOnce([
        makeClipboardItem({
          'electron application/osclipboard;format="public.file-url"': new Blob(
            [`file://${pdfPath}\n`],
            { type: 'text/plain' }
          ),
          'image/png': new Blob([TINY_PNG], { type: 'image/png' })
        })
      ])
      const clipNonImage = await handlers.get(IPC_REQUESTS.readClipboardTaskChatImages)!(event)
      expect(clipNonImage.images).toEqual([])
      expect(clipNonImage.hadNonImageFiles).toBe(true)

      // readClipboardTaskChatImages: text/uri-list works cleanly too
      vi.mocked(clipboard.read).mockResolvedValueOnce([
        makeClipboardItem({
          'text/uri-list': new Blob([`# comment\r\nfile://${imgPath}\r\n`], {
            type: 'text/uri-list'
          })
        })
      ])
      const clipUriList = await handlers.get(IPC_REQUESTS.readClipboardTaskChatImages)!(event)
      expect(clipUriList.images).toHaveLength(1)

      // readClipboardTaskChatImages: falls back to image blob when no file paths exist
      vi.mocked(clipboard.read).mockResolvedValueOnce([
        makeClipboardItem({
          'image/png': new Blob([TINY_PNG], { type: 'image/png' })
        })
      ])
      const clipFallback = await handlers.get(IPC_REQUESTS.readClipboardTaskChatImages)!(event)
      expect(clipFallback.images).toHaveLength(1)
      expect(clipFallback.images[0].name).toBe('clipboard.png')

      // deleteTaskChatDraftImage refuses to delete referenced images, deletes unreferenced ones
      cache.saveTaskChatMessage({
        id: 'm1',
        role: 'user',
        content: '',
        attachedImages: picked.images,
        createdAt: Date.now()
      })
      expect(await handlers.get(IPC_REQUESTS.deleteTaskChatDraftImage)!(event, pickedName)).toEqual({
        ok: false
      })
      expect(
        await handlers.get(IPC_REQUESTS.deleteTaskChatDraftImage)!(event, ingested.images[0].storageName)
      ).toEqual({ ok: true })
    } finally {
      cleanup()
      cache.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports live isSending state from getSessionDetail and falls back cancelSessionMessage to Turn 1 scheduler', async () => {
    const getSessionDetail = vi.fn(async () => ({ state: null, summary: null }))
    const isSending = vi.fn(() => false)
    const cancelMessage = vi.fn(() => ({ ok: false }))
    const isStartingSession = vi.fn(() => true)
    const cancelStartingSession = vi.fn(() => ({ ok: true }))
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true,
      orchestrator: { getSessionDetail },
      sessionChatService: { isSending, cancelMessage },
      calendarSessionScheduler: { isStartingSession, cancelStartingSession }
    } as unknown as RegisterIpcDeps)
    try {
      const handlers = new Map(registered.mock.calls)
      const event = {} as IpcMainInvokeEvent

      const detail = await handlers.get(IPC_REQUESTS.getSessionDetail)!(event, 'agy', 'sess-live-1')
      expect(detail).toEqual({ state: null, summary: null, isSending: true })

      const cancelRes = await handlers.get(IPC_REQUESTS.cancelSessionMessage)!(event, {
        tool: 'agy',
        sessionId: 'sess-live-1'
      })
      expect(cancelRes).toEqual({ ok: true })
      expect(cancelMessage).toHaveBeenCalledWith('agy', 'sess-live-1')
      expect(cancelStartingSession).toHaveBeenCalledWith('agy', 'sess-live-1')
    } finally {
      cleanup()
    }
  })

  it('registers and validates openTagSharedDir, listTagSharedFiles, and readTagSharedFile IPC handlers', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const { AppCacheDb } = await import('../src/main/db/app-cache')
    const tempBase = mkdtempSync(join(tmpdir(), 'calcode-ipc-tag-shared-'))
    const cache = new AppCacheDb(':memory:')
    const openDirectoryPath = vi.fn(async () => '')
    const tag = cache.upsertTag({ name: 'Payment Flow' })
    const cleanup = registerIpcHandlers({
      isTrustedSender: () => true,
      cache,
      tagSharedBaseDir: tempBase,
      openDirectoryPath
    } as unknown as RegisterIpcDeps)
    try {
      const handlers = new Map(registered.mock.calls)
      const event = {} as IpcMainInvokeEvent

      // Unknown tag rejected cleanly on open
      const missingOpen = await handlers.get(IPC_REQUESTS.openTagSharedDir)!(event, 'tag-nonexistent')
      expect(missingOpen).toMatchObject({ ok: false })
      expect(openDirectoryPath).not.toHaveBeenCalled()

      // Known tag creates dir and opens in Finder
      const opened = await handlers.get(IPC_REQUESTS.openTagSharedDir)!(event, tag.id)
      const expectedDir = join(tempBase, tag.id)
      expect(opened).toEqual({ ok: true, path: expectedDir })
      expect(openDirectoryPath).toHaveBeenCalledWith(expectedDir)

      // Write a plan file and list/read via IPC
      writeFileSync(join(expectedDir, 'plan.md'), '# Shared Plan', 'utf8')
      const listed = await handlers.get(IPC_REQUESTS.listTagSharedFiles)!(event, tag.id)
      expect(listed).toMatchObject({
        dirPath: expectedDir,
        files: [expect.objectContaining({ name: 'plan.md', isMarkdown: true })]
      })

      const preview = await handlers.get(IPC_REQUESTS.readTagSharedFile)!(event, {
        tagId: tag.id,
        fileName: 'plan.md'
      })
      expect(preview).toEqual({ ok: true, content: '# Shared Plan', truncated: false })

      // Invalid path traversal rejected cleanly
      const badPreview = await handlers.get(IPC_REQUESTS.readTagSharedFile)!(event, {
        tagId: tag.id,
        fileName: '../secret.md'
      })
      expect(badPreview).toMatchObject({ ok: false })
    } finally {
      cleanup()
      cache.close()
      rmSync(tempBase, { recursive: true, force: true })
    }
  })
})
