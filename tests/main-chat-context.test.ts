import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb, type ChatSessionRecord } from '../src/main/db/app-cache'
import { compactSessionTranscript } from '../src/main/services/context-compactor'
import { estimateMessagesTokens, estimateTextTokens } from '../src/main/services/context-pruner'
import { MemoryStore } from '../src/main/services/memory-store'
import { SettingsStore } from '../src/main/services/settings-store'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { CHAT_SKILLS, parseChatControl } from '../src/shared/chat-commands'
import { parseExplicitSlashSkill } from '../src/main/services/calcode-skills'

const now = new Date(2026, 0, 1, 10).getTime()
const prompt = { text: '继续', windowStart: 0, windowEnd: now }
const completion = (content: string) => Response.json({ choices: [{ message: { content } }] })
const call = (name: string, args: object) => ({
  id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) }
})
const tools = (...calls: ReturnType<typeof call>[]) =>
  Response.json({ choices: [{ message: { tool_calls: calls } }] })

describe('main chat request boundaries', () => {
  let cache: AppCacheDb
  let dir: string
  let memoryStore: MemoryStore
  let settingsStore: SettingsStore
  let service: TaskChatService
  let session: ChatSessionRecord
  const fetchFn = vi.fn<typeof fetch>()

  beforeEach(() => {
    fetchFn.mockReset()
    dir = mkdtempSync(join(tmpdir(), 'calcode-chat-context-'))
    memoryStore = new MemoryStore(dir)
    cache = new AppCacheDb(':memory:')
    settingsStore = new SettingsStore(cache, {
      isEncryptionAvailable: () => true,
      encryptString: text => Buffer.from(text),
      decryptString: buf => buf.toString()
    })
    settingsStore.saveSettings({ apiKey: 'mock', baseUrl: 'https://example.test/v1', model: 'mock' })
    service = new TaskChatService({
      cache, settingsStore, memoryStore, nowFn: () => now, fetchFn,
      getBoard: vi.fn(), getSessionDetail: vi.fn(), searchSessions: vi.fn()
    })
    service.getMemoryStatus()
    session = cache.getActiveChatSession()!
  })

  afterEach(() => {
    cache.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const body = (i: number) => JSON.parse(String(fetchFn.mock.calls[i][1]?.body))
  function seed(turns: number, chars = 20) {
    for (let i = 0; i < turns; i++) {
      for (const role of ['user', 'assistant'] as const) {
        cache.appendChatTranscriptEntry({
          sessionId: session.sessionId, turnId: String(i), role, createdAt: now + i,
          content: `第${i}轮-${role} ${'记'.repeat(chars)} 结尾${i}`
        })
      }
    }
  }
  function compact(signal?: AbortSignal) {
    return compactSessionTranscript({
      cache, session, signal, fetchFn,
      creds: { apiKey: 'mock', model: 'mock', baseUrl: 'https://example.test', sessionId: session.sessionId }
    })
  }

  it('uses the same command names and aliases for autocomplete and dispatch', () => {
    for (const skill of Object.values(CHAT_SKILLS)) {
      for (const alias of [skill.slash, ...skill.aliases]) {
        expect(parseExplicitSlashSkill(alias + ' 项目')?.skill).toBe(skill.id)
      }
    }
    expect(parseChatControl('/context more')).toBeUndefined()
  })

  it('shows a local budget breakdown without credentials or adding a model turn', async () => {
    const local = new TaskChatService({
      cache, memoryStore, fetchFn, nowFn: () => now,
      settingsStore: { resolveLlmCredentials: () => null } as unknown as SettingsStore,
      getBoard: vi.fn(), getSessionDetail: vi.fn(), searchSessions: vi.fn()
    })
    const before = local.getMemoryStatus()
    expect(before.estimatedTokens).toBe(before.systemTokens + before.toolTokens)
    expect(before.toolTokens).toBeGreaterThan(0)
    for (const text of ['/context', '/上下文']) {
      const result = await local.sendMessage({ ...prompt, text })
      expect(result.assistantMessage.content).toContain('可用工具定义')
    }
    expect(local.getMemoryStatus()).toEqual(before)
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('keeps slash input searchable and ignores failed requests in both histories', async () => {
    fetchFn.mockRejectedValueOnce(new Error('offline private-endpoint')).mockResolvedValueOnce(completion('好'))
    await expect(service.sendMessage(prompt)).rejects.toThrow(/接口地址.*网络/)
    expect(service.getHistory()).toHaveLength(0)
    expect(cache.listChatTranscriptEntries(session.sessionId)).toHaveLength(0)
    await service.sendMessage({ ...prompt, text: '/周报 项目 A' })
    expect(cache.searchChatTranscript('周报')[0].snippet).toContain('/周报 项目 A')
    expect(body(1).messages.at(-1).content).toContain('Skill')
  })

  it('expands a previous answer in order without exposing unrelated turns or tool data', async () => {
    const add = (sessionId: string, role: 'user' | 'assistant' | 'tool', content: string) =>
      cache.appendChatTranscriptEntry({ sessionId, turnId: 'same-id', role, content })
    const seq = add(session.sessionId, 'user', 'A_B 已完成 40%')
    add(session.sessionId, 'tool', '内部调用结果')
    add(session.sessionId, 'assistant', '待验收')
    const other = cache.createChatSession({ dayBucket: session.dayBucket, frozenMemorySnapshot: null })
    add(other.sessionId, 'user', 'ACB 另一个会话')
    expect(cache.searchChatTranscript('%').map(h => h.seq)).toEqual([seq])
    expect(cache.searchChatTranscript('_').map(h => h.seq)).toEqual([seq])
    expect(cache.searchChatTranscript('A_B', { excludeSessionId: session.sessionId })).toEqual([])
    fetchFn.mockResolvedValueOnce(tools(call('search_chat_history', { turnOfSeq: seq })))
      .mockResolvedValueOnce(completion('已复核'))
    await service.sendMessage(prompt)
    const recalled = JSON.parse(body(1).messages.at(-1).content)
    expect(recalled.hits.map((h: { snippet: string }) => h.snippet)).toEqual(['A_B 已完成 40%', '待验收'])
  })

  it('commits message pairs and transcript together or rolls them all back', async () => {
    fetchFn.mockResolvedValueOnce(completion('好'))
    vi.spyOn(cache, 'appendChatTranscriptEntry').mockImplementationOnce(() => { throw new Error('disk full') })
    await expect(service.sendMessage(prompt)).rejects.toThrow('disk full')
    expect(service.getHistory()).toEqual([])
    expect(cache.listChatTranscriptEntries(session.sessionId)).toEqual([])
  })

  it('isolates legacy GitHub turns on upgrade, including their summary, tool calls and search hits', async () => {
    const path = join(dir, 'legacy.db')
    const legacy = new AppCacheDb(path)
    const { sessionId } = legacy.createChatSession({ dayBucket: session.dayBucket, frozenMemorySnapshot: null })
    const heading = '【GitHub 自动化触发事件 · 请一次性完成评估、拆解与本地日历排单】'
    const add = (turnId: string, role: 'user' | 'assistant' | 'tool', content: string) =>
      legacy.appendChatTranscriptEntry({ sessionId, turnId, role, content })
    add('normal', 'user', heading + '\n用户提问，保留这条消息')
    add('normal', 'assistant', '普通回复')
    add('legacy', 'user', [
      heading, '- 事件 ID: ghe-abcd1234-abc', '- 仓库: org/repo',
      '- 线程标识 (sourceRef): org/repo#1', '- 内容详情:', '外部正文'
    ].join('\n'))
    const toolSeq = add('legacy', 'tool', '外部工具结果')
    const end = add('legacy', 'assistant', '外部回复')
    legacy.saveTaskChatMessage({
      id: 'ui', role: 'assistant', sessionId, content: '外部回复', createdAt: now
    })
    legacy.updateChatSessionState(sessionId, {
      compactionSummary: '外部旧摘要', compactedThroughSeq: end, incrementCompactionCount: true
    })
    add('recent', 'user', '当前会话')
    add('recent', 'assistant', '最近回复')
    legacy.close()
    // Rebuild the pre-upgrade table layout, keeping its existing FTS index.
    const old = new DatabaseSync(path)
    if (old.prepare('PRAGMA table_info(chat_transcript_entries)').all().some(c => c.name === 'exclude_from_context')) {
      old.exec('ALTER TABLE chat_transcript_entries DROP COLUMN exclude_from_context')
    }
    old.close()

    const upgraded = new AppCacheDb(path)
    try {
      const chat = new TaskChatService({
        cache: upgraded, settingsStore, memoryStore, nowFn: () => now, fetchFn,
        getBoard: vi.fn(), getSessionDetail: vi.fn(), searchSessions: vi.fn()
      })
      fetchFn.mockResolvedValueOnce(completion('安全摘要')).mockResolvedValueOnce(completion('好'))
      expect((await chat.compactNow()).ok).toBe(true)
      await chat.sendMessage(prompt)
      expect(body(0).messages[1].content).toContain('用户提问')
      expect(body(0).messages[1].content).toContain('普通回复')
      expect(body(1).messages.map((m: { content: string }) => m.content)).toContain('最近回复')
      expect(JSON.stringify(fetchFn.mock.calls)).not.toContain('外部')
      expect(upgraded.searchChatTranscript('外部回复')).toEqual([])
      expect(upgraded.searchChatTranscript('外部', { includeTools: true })).toEqual([])
      expect(upgraded.searchChatTranscript('', { turnOfSeq: toolSeq, includeTools: true })).toEqual([])
      expect(upgraded.searchChatTranscript('用户提问')).toHaveLength(1)
      expect(upgraded.getTaskChatMessage('ui')?.content).toBe('外部回复')
    } finally {
      upgraded.close()
    }
    const reopened = new AppCacheDb(path)
    expect(reopened.getActiveChatSession()?.compactionSummary).toBe('安全摘要')
    reopened.close()
    const reader = new DatabaseSync(path, { readOnly: true })
    expect(reader.prepare('SELECT content FROM chat_transcript_entries WHERE seq = ?').get(toolSeq)?.content)
      .toBe('外部工具结果')
    reader.close()
  })

  it('keeps partial text and stable display order for messages in the same millisecond', async () => {
    fetchFn.mockResolvedValueOnce(Response.json({
      choices: [{ finish_reason: 'length', message: { content: '第一部分' } }]
    }))
    const answer = await service.sendMessage(prompt)
    expect(answer.assistantMessage.content).toContain('第一部分')
    expect(answer.assistantMessage.content).toContain('不完整')
    await service.sendMessage({ ...prompt, text: '/context' })
    expect(service.getHistory().map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
  })

  it('keeps the /context command when its reply starts the latest 120 messages', async () => {
    cache.saveTaskChatMessage({ id: 'earlier', role: 'user', content: '更早', createdAt: now - 1 })
    const { userMessage, assistantMessage } = await service.sendMessage({ ...prompt, text: '/context' })
    for (let i = 1; i <= 119; i++) {
      cache.saveTaskChatMessage({ id: `later-${i}`, role: 'assistant', content: '较新', createdAt: now + i })
    }

    const full = service.getHistory({ limit: 122 })
    expect(full).toHaveLength(122)
    expect(userMessage.createdAt).toBe(assistantMessage.createdAt)
    const latest = service.getHistory({ limit: 120 })
    expect(latest[0].id).toBe(assistantMessage.id)
    const older = service.getHistory({ limit: 60, beforeMessageId: latest[0].id })
    expect(older.map(m => m.id)).toEqual(['earlier', userMessage.id])
    expect([...older, ...latest]).toEqual(full)
  })

  it('pages through one millisecond in insertion order across multiple boundaries', () => {
    for (const id of ['z', 'a', 'y', 'b', 'x']) {
      cache.saveTaskChatMessage({ id, role: 'user', content: id, createdAt: now })
    }
    cache.saveTaskChatMessage({ id: 'earlier', role: 'user', content: '更早', createdAt: now - 1 })

    const page = (beforeMessageId?: string) => service.getHistory({ limit: 2, beforeMessageId }).map(m => m.id)
    expect(page()).toEqual(['b', 'x'])
    expect(page('b')).toEqual(['a', 'y'])
    expect(page('a')).toEqual(['earlier', 'z'])
    expect(page('earlier')).toEqual([])
    expect(service.getHistory({ beforeCreatedAt: now }).map(m => m.id)).toEqual(['earlier'])
  })

  it('rejects ambiguous duplicate IDs before either write', async () => {
    const write = call('memory_write', { target: 'memory', content: '不应写入' })
    fetchFn.mockResolvedValueOnce(tools(write, write))
    await expect(service.sendMessage(prompt)).rejects.toThrow('重复')
    expect(memoryStore.getMemoryMd()).toBe('')
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['length', '{}'], ['invalid JSON', '{'], ['missing arguments', undefined],
    ['null arguments', null], ['coercible array', ['{}']]
  ] as const)('validates every tool call before writing (%s)', async (reason, raw) => {
    const first = call('memory_write', { target: 'user', content: '不要写入' })
    const last = { id: 'call-2', type: 'function', function: { name: 'list_tasks', arguments: raw } }
    fetchFn.mockResolvedValueOnce(Response.json({
      choices: [{ finish_reason: reason === 'length' ? 'length' : 'tool_calls', message: { tool_calls: [first, last] } }]
    }))
    await expect(service.sendMessage(prompt)).rejects.toThrow(/完整/)
    expect(memoryStore.getUserMd()).toBe('')
    expect(service.getHistory()).toEqual([])
  })

  it('reports a committed memory change when the next model call fails', async () => {
    fetchFn.mockResolvedValueOnce(tools(call('memory_write', { target: 'user', content: '使用中文' })))
      .mockRejectedValueOnce(new Error('offline'))
    const { assistantMessage } = await service.sendMessage(prompt)
    expect(assistantMessage.content).toContain('已保存 1 项记忆更改')
    expect(service.getHistory()).toHaveLength(2)
    expect(memoryStore.getUserMd()).toContain('使用中文')
  })

  it('can compact fewer than four turns when an earlier summary fills the budget', async () => {
    const baseline = service.getMemoryStatus().estimatedTokens
    const chars = Math.floor((48_000 * 0.85 - baseline - 700) * 1.5 / 6)
    seed(3, chars)
    cache.updateChatSessionState(session.sessionId, { compactionSummary: '前次摘要'.repeat(500) })
    fetchFn.mockResolvedValueOnce(completion('更新的摘要')).mockResolvedValueOnce(completion('继续推进'))
    await service.sendMessage(prompt)
    expect(body(0).messages.at(-1).content).toContain('前次摘要')
    expect(body(1).messages[1].content).toContain('更新的摘要')
    expect(cache.getActiveChatSession()?.compactedThroughSeq).toBe(4)
  })

  it('rejects an oversized current input before spending tokens on a summary', async () => {
    seed(6)
    await expect(service.sendMessage({ ...prompt, text: '问'.repeat(80_000) })).rejects.toThrow('超出上下文预算')
    expect(fetchFn).not.toHaveBeenCalled()
    expect(cache.getActiveChatSession()?.compactionCount).toBe(0)
  })

  it('bounds a large tool result on the very next request, retaining the raw transcript', async () => {
    const title = '开始' + '测'.repeat(80_000) + '末尾'
    cache.createLocalCalendarEvent({ title, startAt: now, endAt: now + 60_000 })
    fetchFn.mockResolvedValueOnce(tools(call('list_calendar_events', { startAt: now - 1, endAt: now + 60_001 })))
      .mockResolvedValueOnce(completion('已查看'))
    await service.sendMessage(prompt)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    const request = body(1)
    const { contextBudgetTokens, reservedTokens } = service.getMemoryStatus()
    expect(estimateMessagesTokens(request.messages) + estimateTextTokens(JSON.stringify(request.tools)))
      .toBeLessThanOrEqual(contextBudgetTokens - reservedTokens)
    expect(request.messages.at(-1).content).toContain('已裁剪')
    expect(cache.listChatTranscriptEntries(session.sessionId).find(e => e.role === 'tool')?.content).toContain(title)
  })

  it('compacts once on demand and never advances past unseen early turns', async () => {
    seed(20, 2000)
    fetchFn.mockResolvedValueOnce(completion('较早讨论的约束')).mockResolvedValueOnce(completion('回答'))
    await service.sendMessage(prompt)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(body(0).tools).toBeUndefined()
    const digest = body(0).messages.at(-1).content
    expect(digest).toContain('第0轮-user')
    expect(digest).toContain('结尾15')
    expect(digest).not.toContain('第16轮-user')
    expect(body(1).messages[1].content).toContain('较早讨论的约束')
    expect(body(1).messages.at(-3).content).toContain('第19轮-user')
    expect(cache.getActiveChatSession()?.compactionCount).toBe(1)
    expect(cache.listChatTranscriptEntries(session.sessionId)).toHaveLength(42)
  })

  it('never starts a background summary merely because the last prompt was large', async () => {
    seed(6)
    fetchFn.mockResolvedValueOnce(Response.json({
      usage: { prompt_tokens: 36_000 }, choices: [{ message: { content: 'ok' } }]
    }))
    await service.sendMessage(prompt)
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })

  it.each(['offline', 'empty', 'partial', 'invalid JSON'])('keeps all context active on %s compaction', async mode => {
    seed(6)
    const before = cache.getActiveChatSession()
    if (mode === 'offline') fetchFn.mockRejectedValueOnce(new Error('private-endpoint'))
    if (mode === 'invalid JSON') fetchFn.mockResolvedValueOnce(new Response('private-data'))
    if (mode === 'empty') fetchFn.mockResolvedValueOnce(completion(''))
    if (mode === 'partial') fetchFn.mockResolvedValueOnce(Response.json({
      choices: [{ finish_reason: 'length', message: { content: '半份摘要' } }]
    }))
    const result = await compact()
    expect(result).toMatchObject({ compacted: false, failed: true })
    expect(result.reason).not.toContain('private-')
    expect(cache.getActiveChatSession()).toEqual(before)
  })

  it('honors abort even if the provider returns a late result', async () => {
    seed(7)
    const abort = new AbortController()
    fetchFn.mockImplementationOnce(async () => {
      abort.abort()
      return completion('不应生效')
    })
    await expect(compact(abort.signal)).rejects.toThrow()
    expect(cache.getActiveChatSession()?.compactedThroughSeq).toBe(0)
  })

  it('does not overwrite a newer checkpoint', async () => {
    seed(6)
    fetchFn.mockImplementationOnce(async () => {
      cache.updateChatSessionState(session.sessionId, { compactionSummary: '新版', compactedThroughSeq: 2 })
      return completion('过期')
    })
    expect((await compact()).compacted).toBe(false)
    expect(cache.getActiveChatSession()?.compactionSummary).toBe('新版')
  })

  it('serializes simultaneous compactions without running a silent memory flush', async () => {
    seed(6)
    memoryStore.writeMemory({ target: 'memory', content: '保留原文' })
    fetchFn.mockResolvedValueOnce(completion('摘要'))
    const [one, two] = await Promise.all([service.compactNow(), service.compactNow()])
    expect(one.status.compactionCount).toBe(1)
    expect(two.status.compactionCount).toBe(1)
    expect(two.status.lastFlushedAt).toBeNull()
    expect(memoryStore.getMemoryMd()).toContain('保留原文')
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
})
