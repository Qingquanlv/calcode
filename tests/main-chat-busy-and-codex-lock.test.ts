// @vitest-environment happy-dom
import type { HTMLButtonElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { MemoryStore } from '../src/main/services/memory-store'
import { SettingsStore, type SafeStorageAdapter } from '../src/main/services/settings-store'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { formatCodexActiveWriterError, isCodexActiveWriterConflict } from '../src/shared/agents'
import { getLanguagePreference, setLanguagePreference, t } from '../src/shared/i18n'
import { IPC_REQUESTS } from '../src/shared/ipc'
import { getRemoteChannelPolicy } from '../src/shared/remote-whitelist'
import {
  buildTriageHandoffOptions,
  isCodexWriterLockedTriageItem,
  resolveTriageDecisionQuestion,
  shouldAutoAnalyzeTriageItem
} from '../src/shared/triage-handoff-options'
import type {
  ElectronAPI,
  SubtaskDeliverySnapshot,
  TaskChatState,
  TriageQueueItem
} from '../src/shared/types'
import { connectChatStates, isChatStateBusy } from '../src/renderer/src/stores/chat-state'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const mockSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
  decryptString: (buf: Buffer) => buf.toString('utf8')
}

async function flushUi() {
  await act(async () => {
    await Promise.resolve()
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

const originalLocale = getLanguagePreference()

afterEach(() => {
  setLanguagePreference(originalLocale)
  vi.restoreAllMocks()
})

describe('Main Chat cross-client / reload busy state synchronization', () => {
  it('classifies active vs settled chat states and whitelists getTaskChatStates for remote clients', () => {
    const busyStates: TaskChatState[] = ['queued', 'thinking', 'compacting', 'tool', 'streaming']
    const settledStates: TaskChatState[] = ['idle', 'question', 'answered', 'stopped', 'error']
    for (const s of busyStates) expect(isChatStateBusy(s), s).toBe(true)
    for (const s of settledStates) expect(isChatStateBusy(s), s).toBe(false)

    expect(getRemoteChannelPolicy(IPC_REQUESTS.getTaskChatStates)).toMatchObject({
      method: 'getTaskChatStates',
      scope: 'read'
    })
  })

  it('publishes thinking immediately when a manual turn starts and resets state on cancelActive', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'calcode-chat-busy-'))
    const cache = new AppCacheDb(':memory:')
    const memoryStore = new MemoryStore(join(tempDir, 'memory'))
    const settingsStore = new SettingsStore(cache, mockSafeStorage)
    settingsStore.saveSettings({
      apiKey: 'sk-test',
      baseUrl: 'https://example.test/v1',
      model: 'mock'
    })

    const observedStates: TaskChatState[] = []
    let releaseFetch!: () => void
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      await new Promise<void>((resolve, reject) => {
        releaseFetch = resolve
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), {
          once: true
        })
      })
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'ok' } }] })
    })

    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      fetchFn,
      onState: (_thread, state) => observedStates.push(state),
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: Date.now() }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    try {
      const pending = service.sendMessage({
        text: 'hello from mobile',
        windowStart: 0,
        windowEnd: Date.now()
      })
      expect(isChatStateBusy(service.getChatStates().main)).toBe(true)
      expect(observedStates[0]).toBe('thinking')

      // Another client attempting to cancel must be able to abort the in-flight turn.
      expect(service.cancelActive()).toEqual({ ok: true })
      await expect(pending).rejects.toThrow()
      expect(isChatStateBusy(service.getChatStates().main)).toBe(false)
      expect(service.getChatStates().main).toBe('stopped')
    } finally {
      releaseFetch?.()
      cache.close()
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('syncs TaskChatPanel stop button and refreshes history when main process holds an in-flight turn', async () => {
    setLanguagePreference('zh-CN')
    let emitState!: (thread: string, state: TaskChatState) => void
    const getTaskChatHistory = vi.fn(async () => [])
    const cancelTaskChatMessage = vi.fn(async () => ({ ok: true }))
    const getTaskChatStates = vi.fn(async () => ({ main: 'thinking' as TaskChatState }))
    const onTaskChatState = vi.fn((cb: (thread: string, state: TaskChatState) => void) => {
      emitState = cb
      return () => {}
    })

    const mockApi: Partial<ElectronAPI> = {
      getSettings: vi.fn(async () => ({
        baseUrl: '',
        model: 'mock-model',
        hasApiKey: true,
        customPrompt: '',
        includedCalendars: [],
        llmProviders: [
          {
            id: 'deepseek',
            presetId: 'deepseek',
            name: 'DeepSeek',
            authMode: 'api-key' as const,
            baseUrl: 'https://example.test/v1',
            models: ['mock-model'],
            hasApiKey: true,
            enabled: true
          }
        ],
        activeLlmProviderId: 'deepseek',
        activeLlmModel: 'mock-model'
      })),
      getAgentLaunchOptions: vi.fn(async () => []),
      getTaskChatHistory,
      getTaskChatMemoryStatus: vi.fn(async () => null as never),
      getTaskChatStates,
      onTaskChatState,
      onTaskChatProgress: vi.fn(() => () => {}),
      onTaskChatUpdated: vi.fn(() => () => {}),
      cancelTaskChatMessage
    }

    const domGlobal = globalThis as unknown as {
      window: Window & { api: Partial<ElectronAPI> }
      document: Window['document']
    }
    domGlobal.window.api = mockApi
    const detach = connectChatStates({
      getTaskChatStates: mockApi.getTaskChatStates!,
      onTaskChatState: mockApi.onTaskChatState!
    })

    const { TaskChatPanel } = await vi.importActual<{
      TaskChatPanel: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/TaskChatPanel')

    const container = domGlobal.document.createElement('div')
    domGlobal.document.body.appendChild(container)
    const root: Root = createRoot(container as unknown as Element)
    try {
      await act(async () => {
        root.render(
          createElement(TaskChatPanel, {
            visible: true,
            activeSection: 'tasks',
            rows: [],
            attachedRows: [],
            attachedEvents: [],
            windowStart: 0,
            windowEnd: Date.now(),
            onSelectRowById: () => {},
            onOpenSettings: () => {}
          })
        )
      })
      await flushUi()

      // Even though this panel did not initiate the turn locally, it must reflect busy state and expose Stop.
      const stopBtn = container.querySelector<HTMLButtonElement>('button[aria-label="停止生成"]')
      expect(stopBtn).not.toBeNull()
      expect(container.querySelector('button[aria-label="发送消息"]')).toBeNull()
      expect(container.textContent).toContain('规划工具调用')

      await act(async () => {
        stopBtn!.click()
      })
      await flushUi()
      expect(cancelTaskChatMessage).toHaveBeenCalledWith(undefined)

      const historyCallsBeforeSettle = getTaskChatHistory.mock.calls.length
      await act(async () => {
        emitState('main', 'stopped')
      })
      await flushUi()

      expect(container.querySelector('button[aria-label="停止生成"]')).toBeNull()
      expect(container.querySelector('button[aria-label="发送消息"]')).not.toBeNull()
      expect(getTaskChatHistory.mock.calls.length).toBeGreaterThan(historyCallsBeforeSettle)
    } finally {
      await act(async () => {
        root.unmount()
      })
      detach()
      container.remove()
    }
  })
})

describe('Codex active-writer thread lock triage and delivery bar handling', () => {
  function makeLockedCodexItem(overrides?: Partial<TriageQueueItem>): TriageQueueItem {
    return {
      itemId: 'codex:sess-locked-1',
      tool: 'codex',
      sessionId: 'sess-locked-1',
      hasSession: true,
      canDirectReply: true,
      rowId: 'row-locked-1',
      eventId: 'ev-locked-1',
      projectName: 'demo-app',
      taskTitle: 'Demoso continuous test',
      cwd: '/tmp/demo-app',
      category: 'error',
      status: 'error',
      priority: 'P1',
      score: 100,
      lastMessageTs: 1_700_000_000_000,
      waitingSinceAt: 1_700_000_000_000,
      latestPromptSnippet: '',
      lastReplyError: formatCodexActiveWriterError(),
      automation: {
        eventId: 'ev-locked-1',
        lastError:
          'Error: thread/resume: thread/resume failed: thread sess-locked-1 already has an active writer (code -32600)',
        pendingCommentCount: 0,
        canCreatePr: false
      },
      analysis: {
        blockerSummary: 'stale AI summary',
        riskLevel: 'medium',
        riskReason: 'stale',
        recommendedReply: 'retry the command',
        quickOptions: [
          { label: '发报错重试', reply: 'retry the command', action: 'reply', recommended: true }
        ],
        analyzedAt: 1_700_000_000_000,
        model: 'mock'
      },
      ...overrides
    } as TriageQueueItem
  }

  it('detects active writer conflict across raw stderr and localized messages in zh-CN and en', () => {
    expect(isCodexActiveWriterConflict('thread-store conflict: thread abc already has an active writer')).toBe(true)
    setLanguagePreference('zh-CN')
    const zhMsg = formatCodexActiveWriterError()
    expect(zhMsg).toBe('会话正在 Codex 原客户端打开中，请先关闭原窗口或切换会话')
    expect(isCodexActiveWriterConflict(zhMsg)).toBe(true)

    setLanguagePreference('en')
    const enMsg = formatCodexActiveWriterError()
    expect(enMsg).toContain('Codex app')
    expect(isCodexActiveWriterConflict(enMsg)).toBe(true)
    expect(isCodexActiveWriterConflict(zhMsg)).toBe(true)
  })

  it('skips AI analysis, shows writer-lock prompt, and avoids send_error or reply options on locked Codex triage items', () => {
    setLanguagePreference('zh-CN')
    const locked = makeLockedCodexItem()

    expect(isCodexWriterLockedTriageItem(locked)).toBe(true)
    expect(shouldAutoAnalyzeTriageItem(locked)).toBe(false)
    expect(resolveTriageDecisionQuestion(locked)).toBe(
      t('会话正在 Codex 原客户端打开中，请先关闭原窗口或切换会话')
    )

    const options = buildTriageHandoffOptions(locked)
    expect(options.map((o) => o.action)).toEqual(['open_native', 'snooze', 'dismiss'])
    expect(options[0].recommended).toBe(true)
    expect(options.some((o) => o.action === 'send_error' || o.action === 'reply')).toBe(false)
  })

  it('hides the send-error-to-agent button in SubtaskDeliveryBar when lastError is a Codex writer lock', async () => {
    setLanguagePreference('zh-CN')
    const { SubtaskDeliveryBar } = await vi.importActual<{
      SubtaskDeliveryBar: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/SubtaskDeliveryBar')

    const snapshot: SubtaskDeliverySnapshot = {
      eventId: 'ev-locked-delivery',
      isRunning: false,
      deliveryMode: 'local_only',
      remoteSource: null,
      automation: {
        eventId: 'ev-locked-delivery',
        projectId: 'proj-1',
        projectName: 'demo-app',
        projectPath: '/tmp/demo-app',
        agentTool: 'codex',
        agentModel: null,
        agentEffort: null,
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        worktreePath: '/tmp/wt/demo',
        worktreeBranch: 'calcode/demo',
        createdSessionId: 'sess-locked-1',
        status: 'created',
        runState: 'failed',
        ciFixCount: 0,
        lastError: formatCodexActiveWriterError(),
        updatedAt: 2000
      },
      worktree: {
        exists: true,
        path: '/tmp/wt/demo',
        branch: 'calcode/demo',
        dirtyFiles: 0,
        aheadCount: 0,
        behindCount: 0,
        headSha: 'abc1234'
      },
      pr: null,
      repoBinding: null
    }

    const html = renderToStaticMarkup(
      createElement(SubtaskDeliveryBar, {
        eventId: snapshot.eventId,
        visible: true,
        initialSnapshot: snapshot
      })
    )
    expect(html).toContain('会话正在 Codex 原客户端打开中，请先关闭原窗口或切换会话')
    expect(html).not.toContain('发报错给智能体修复')
  })
})
