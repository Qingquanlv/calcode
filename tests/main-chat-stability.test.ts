import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeFakeNodeCli } from './helpers/fake-cli'
import type { TaskChatProgressEvent } from '../src/shared/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import { MemoryStore } from '../src/main/services/memory-store'
import { SettingsStore, type SafeStorageAdapter } from '../src/main/services/settings-store'
import { parseCliStdout } from '../src/main/services/cli-chat-transport'
import { TaskChatService } from '../src/main/services/task-chat-service'

const mockSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
  decryptString: (buf: Buffer) => buf.toString('utf8')
}

const completion = (content: string) =>
  Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] })

describe('Main Chat context isolation, memory delta, and cross-window attachments', () => {
  let tempDir: string
  let cache: AppCacheDb
  let memoryStore: MemoryStore
  let settingsStore: SettingsStore
  let nowMs: number
  const fetchFn = vi.fn<typeof fetch>()

  beforeEach(() => {
    fetchFn.mockReset()
    tempDir = mkdtempSync(join(tmpdir(), 'calcode-main-stability-'))
    cache = new AppCacheDb(':memory:')
    memoryStore = new MemoryStore(join(tempDir, 'memory'))
    settingsStore = new SettingsStore(cache, mockSafeStorage)
    settingsStore.saveSettings({
      apiKey: 'sk-test',
      baseUrl: 'https://example.test/v1',
      model: 'mock'
    })
    nowMs = new Date(2026, 11, 22, 10, 0, 0).getTime()
  })

  afterEach(() => {
    cache.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('scopes /context and /compact to the active ephemeral thread without mutating main session', async () => {
    const progressEvents: TaskChatProgressEvent[] = []
    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      nowFn: () => nowMs,
      fetchFn,
      onProgress: (ev) => progressEvents.push(ev),
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: nowMs }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    // Populate main session with 3 turns
    for (let i = 1; i <= 3; i += 1) {
      fetchFn.mockResolvedValueOnce(completion(`主线回复 ${i} ${'详'.repeat(120)}`))
      await service.sendMessage({
        text: `主线问题 ${i} ${'问'.repeat(120)}`,
        windowStart: 0,
        windowEnd: nowMs
      })
    }
    const mainSessionBefore = cache.getActiveChatSession('main')!
    const mainStatusBefore = service.getMemoryStatus()

    // Populate ephemeral thread with 2 turns
    const threadId = 'ephemeral:scope-test'
    for (let i = 1; i <= 2; i += 1) {
      fetchFn.mockResolvedValueOnce(completion(`支线回复 ${i}`))
      await service.sendMessage({
        text: `支线问题 ${i}`,
        threadId,
        windowStart: 0,
        windowEnd: nowMs
      })
    }
    const threadSessionBefore = cache.getActiveChatSession(threadId)!
    expect(threadSessionBefore.sessionId).not.toBe(mainSessionBefore.sessionId)

    // /context inside ephemeral thread must report the thread's smaller history, not main's
    const ctxReply = await service.sendMessage({
      text: '/context',
      threadId,
      windowStart: 0,
      windowEnd: nowMs
    })
    expect(ctxReply.assistantMessage.threadId).toBe(threadId)
    expect(ctxReply.assistantMessage.content).not.toContain(
      mainStatusBefore.estimatedTokens.toLocaleString('zh-CN')
    )

    // /compact inside ephemeral thread must compact ONLY the ephemeral thread and tag progress events with threadId
    progressEvents.length = 0
    fetchFn.mockResolvedValueOnce(completion('## 当前目标 (Goal)\n支线压缩摘要'))
    const compactReply = await service.sendMessage({
      text: '/compact',
      threadId,
      windowStart: 0,
      windowEnd: nowMs
    })
    expect(compactReply.assistantMessage.threadId).toBe(threadId)
    expect(compactReply.assistantMessage.content).toContain('已折叠')

    const mainSessionAfter = cache.getActiveChatSession('main')!
    const threadSessionAfter = cache.getActiveChatSession(threadId)!
    expect(mainSessionAfter.compactionCount).toBe(0)
    expect(mainSessionAfter.compactionSummary).toBeNull()
    expect(threadSessionAfter.compactionCount).toBe(1)
    expect(threadSessionAfter.compactionSummary).toContain('支线压缩摘要')
    expect(progressEvents.some((e) => e.kind === 'compacting' && e.threadId === threadId)).toBe(true)
    expect(progressEvents.some((e) => e.kind === 'done' && e.threadId === threadId)).toBe(true)
  })

  it('delivers <memory_live_updates> when trailing lines are removed or a memory file is cleared', () => {
    memoryStore.writeMemory({
      target: 'memory',
      content: '- 规则一：使用 SQLite\n- 规则二：禁用 Redis\n',
      mode: 'replace'
    })
    memoryStore.writeMemory({
      target: 'user',
      content: '- 总是用英文回复\n',
      mode: 'replace'
    })
    const frozen = memoryStore.buildFrozenSnapshot(nowMs)

    // Unchanged -> null delta
    expect(memoryStore.buildLiveMemoryDelta(frozen)).toBeNull()

    // Removing trailing lines from MEMORY.md must NOT be fooled by prefix substring match
    memoryStore.writeMemory({
      target: 'memory',
      content: '- 规则一：使用 SQLite\n',
      mode: 'replace'
    })
    const trimmedDelta = memoryStore.buildLiveMemoryDelta(frozen)
    expect(trimmedDelta).not.toBeNull()
    expect(trimmedDelta).toContain('MEMORY.md')
    expect(trimmedDelta).toContain('规则一：使用 SQLite')
    expect(trimmedDelta).not.toContain('规则二')

    // Clearing USER.md completely must notify the model that USER.md was cleared
    memoryStore.writeMemory({
      target: 'user',
      content: '',
      mode: 'replace',
      bypassValidation: true
    })
    const clearedDelta = memoryStore.buildLiveMemoryDelta(frozen)
    expect(clearedDelta).not.toBeNull()
    expect(clearedDelta).toContain('USER.md')
    expect(clearedDelta).toContain('已清空')
  })

  it('preserves @attached task context when the attached row falls outside the current date window', async () => {
    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      nowFn: () => nowMs,
      fetchFn,
      // Simulate navigating to another day where the attached Monday row is not in getBoard()
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: nowMs }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })

    fetchFn.mockResolvedValueOnce(completion('已看到周一的鉴权重构任务。'))

    await service.sendMessage({
      text: '把这个任务挪到今天下午',
      attachedRowIds: ['calcode::auth-mon::codex::sess-mon-1'],
      attachedRowRefs: [
        {
          rowId: 'calcode::auth-mon::codex::sess-mon-1',
          projectName: 'calcode',
          taskTitle: '周一鉴权重构',
          status: 'answered',
          tool: 'codex',
          sessionId: 'sess-mon-1',
          eventIds: ['evt-mon-1']
        }
      ],
      windowStart: nowMs,
      windowEnd: nowMs + 86_400_000
    })

    const sentBody = JSON.parse(String(fetchFn.mock.calls[0]?.[1]?.body ?? '{}')) as {
      messages: Array<{ role: string; content: string }>
    }
    const userPrompt = sentBody.messages.at(-1)?.content ?? ''
    expect(userPrompt).toContain('周一鉴权重构')
    expect(userPrompt).toContain('sessionId=sess-mon-1')
    expect(userPrompt).toContain('eventIds=evt-mon-1')

    // Transcript anchor also persists the cross-window reference for Turn 2+ coreference
    const activeSession = cache.getActiveChatSession('main')!
    const transcriptUser = cache
      .listChatTranscriptEntries(activeSession.sessionId)
      .find((e) => e.role === 'user')
    expect(transcriptUser?.content).toContain('sessionId=sess-mon-1')
    expect(transcriptUser?.content).toContain('eventIds=evt-mon-1')
  })
})

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' }
  })
}

describe('Main Chat stream, CLI interruption, and restart recovery', () => {
  let tempDir: string
  let cache: AppCacheDb
  let memoryStore: MemoryStore
  let settingsStore: SettingsStore
  const fetchFn = vi.fn<typeof fetch>()

  beforeEach(() => {
    fetchFn.mockReset()
    tempDir = mkdtempSync(join(tmpdir(), 'calcode-main-recovery-'))
    cache = new AppCacheDb(':memory:')
    memoryStore = new MemoryStore(join(tempDir, 'memory'))
    settingsStore = new SettingsStore(cache, mockSafeStorage)
    settingsStore.saveSettings({
      apiKey: 'sk-test',
      baseUrl: 'https://example.test/v1',
      model: 'mock'
    })
  })

  afterEach(() => {
    cache.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('rejects HTTP SSE mid-stream errors and premature EOF without persisting partial replies', async () => {
    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      fetchFn,
      onProgress: () => undefined,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })
    const { sessionId } = service.getMemoryStatus()

    // Case 1: In-stream error after partial text
    fetchFn.mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"先看第一步"}}]}\n\n',
        'data: {"error":{"message":"private-upstream-secret-token overloaded"}}\n\n'
      ])
    )
    const err1 = await service.sendMessage({ text: '分析', windowStart: 0, windowEnd: 1 }).catch((e) => e)
    expect(err1).toBeInstanceOf(Error)
    expect(err1.message).not.toContain('private-upstream-secret-token')
    expect(service.getHistory()).toEqual([])
    expect(cache.listChatTranscriptEntries(sessionId)).toEqual([])

    // Case 2: Premature EOF (no [DONE] and no finish_reason) after partial text
    fetchFn.mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"半截未说完的"}}]}\n\n'
      ])
    )
    await expect(service.sendMessage({ text: '继续', windowStart: 0, windowEnd: 1 })).rejects.toThrow(/中断/)
    expect(service.getHistory()).toEqual([])
    expect(cache.listChatTranscriptEntries(sessionId)).toEqual([])

    // Case 3: Legitimate SSE stream with finish_reason="stop" (even without [DONE]) succeeds
    fetchFn.mockResolvedValueOnce(
      makeSseResponse([
        'data: {"choices":[{"delta":{"content":"完整回答"},"finish_reason":"stop"}]}\n\n'
      ])
    )
    const ok = await service.sendMessage({ text: '重试', windowStart: 0, windowEnd: 1 })
    expect(ok.assistantMessage.content).toBe('完整回答')
  })

  it('rejects non-AGY CLI runs that emit partial progress before failing or exiting non-zero', async () => {
    const fakeCodex = writeFakeNodeCli(
      tempDir,
      'fake-codex',
      [
        'process.stdin.resume();',
        'process.stdin.on("end", () => {',
        '  const out = [',
        '    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "正在分析第一步…" } }),',
        '    JSON.stringify({ type: "turn.failed", error: { message: "rate limit" } })',
        '  ].join("\\n") + "\\n";',
        '  process.stdout.write(out, () => process.exit(1));',
        '});'
      ].join('\n')
    )
    settingsStore.saveSettings({ agentCommands: { codex: fakeCodex } })

    const service = new TaskChatService({
      cache,
      settingsStore,
      memoryStore,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => []
    })
    const { sessionId } = service.getMemoryStatus()

    await expect(
      service.sendMessage({
        text: '总结进展',
        providerId: 'agent:codex',
        windowStart: 0,
        windowEnd: 1
      })
    ).rejects.toThrow(/执行失败/)
    expect(service.getHistory()).toEqual([])
    expect(cache.listChatTranscriptEntries(sessionId)).toEqual([])

    // Clean exit with structured error event must also fail closed even when partial text was emitted
    writeFakeNodeCli(
      tempDir,
      'fake-codex',
      [
        'process.stdin.resume();',
        'process.stdin.on("end", () => {',
        '  const out = [',
        '    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "半截输出" } }),',
        '    JSON.stringify({ type: "error", message: "stream aborted" })',
        '  ].join("\\n") + "\\n";',
        '  process.stdout.write(out, () => process.exit(0));',
        '});'
      ].join('\n')
    )
    await expect(
      service.sendMessage({
        text: '再试一次',
        providerId: 'agent:codex',
        windowStart: 0,
        windowEnd: 1
      })
    ).rejects.toThrow(/执行失败/)
    expect(service.getHistory()).toEqual([])
  })

  it('cleans up orphaned ephemeral threads on startup without touching main history or transcript', () => {
    const mainSession = cache.createChatSession({
      sessionKey: 'main',
      dayBucket: '2026-12-22',
      frozenMemorySnapshot: null
    })
    cache.saveTaskChatMessage({
      id: 'main-1',
      role: 'user',
      content: '主线保留消息',
      sessionId: mainSession.sessionId,
      createdAt: 1000
    })
    cache.appendChatTranscriptEntry({
      sessionId: mainSession.sessionId,
      turnId: 't-main',
      role: 'user',
      content: '主线保留消息'
    })

    const ephSession = cache.createChatSession({
      sessionKey: 'ephemeral:abandoned-1',
      dayBucket: '2026-12-22',
      frozenMemorySnapshot: null
    })
    cache.saveTaskChatMessage({
      id: 'eph-1',
      role: 'user',
      content: '支线遗留消息',
      sessionId: ephSession.sessionId,
      threadId: 'ephemeral:abandoned-1',
      createdAt: 2000
    })
    cache.appendChatTranscriptEntry({
      sessionId: ephSession.sessionId,
      turnId: 't-eph',
      role: 'user',
      content: '支线遗留消息'
    })

    const cleaned = cache.cleanupOrphanEphemeralThreads()
    expect(cleaned).toBeGreaterThanOrEqual(1)
    expect(cache.getActiveChatSession('ephemeral:abandoned-1')).toBeNull()
    expect(cache.listTaskChatMessages({ threadId: 'ephemeral:abandoned-1' })).toEqual([])
    expect(cache.listChatTranscriptEntries(ephSession.sessionId)).toEqual([])
    expect(cache.getActiveChatSession('main')?.sessionId).toBe(mainSession.sessionId)
    expect(cache.listTaskChatMessages().map((m) => m.id)).toEqual(['main-1'])
    expect(cache.listChatTranscriptEntries(mainSession.sessionId)).toHaveLength(1)
  })

  it('clears earlier Codex transient reconnect error when a subsequent turn.completed succeeds', () => {
    const ndjson = [
      JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }),
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', phase: 'final_answer', text: '恢复成功后的最终回答' }
      }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 123 } })
    ].join('\n')
    const parsed = parseCliStdout('codex', ndjson)
    expect(parsed.text).toBe('恢复成功后的最终回答')
    expect(parsed.errorText).toBeUndefined()
    expect(parsed.promptTokens).toBe(123)
  })
})
