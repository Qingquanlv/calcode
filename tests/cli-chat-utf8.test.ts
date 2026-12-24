import { EventEmitter } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { SessionChatService } from '../src/main/services/session-chat-service'
import { SettingsStore } from '../src/main/services/settings-store'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { toAgentProviderId } from '../src/shared/agents'
import type { SessionChatStreamEvent } from '../src/shared/types'

const spawn = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn
}))

const diagnostic = '诊断：中文🚀'

// Control the exact byte boundaries without relying on OS pipe timing.
const cases = [
  { mode: 'whole', text: '结果：中文🚀', chunks: (bytes: Buffer) => [bytes] },
  {
    mode: 'split inside 中',
    text: '结果：中文🚀',
    chunks(bytes: Buffer) {
      const split = bytes.indexOf('中') + 1
      return [bytes.subarray(0, split), bytes.subarray(split)]
    }
  },
  {
    mode: 'byte by byte',
    text: '中文・かな・한글🚀',
    chunks: (bytes: Buffer) => Array.from(bytes, byte => Buffer.from([byte]))
  }
]

describe.each(['claude-code', 'agy'] as const)('%s UTF-8 output', tool => {
  let cache: AppCacheDb
  let settingsStore: SettingsStore

  beforeEach(() => {
    cache = new AppCacheDb(':memory:')
    settingsStore = new SettingsStore(cache)
    settingsStore.saveSettings({ agentCommands: { [tool]: process.execPath } })
  })

  afterEach(() => cache.close())

  function mockCli({ chunks, text }: typeof cases[number]) {
    const output = tool === 'claude-code' ? text : JSON.stringify({
      event: 'step_update', step_update: { step_type: 'agent_response', text_delta: text }
    }) + '\n'
    const stream = (value: string) => Readable.from(chunks(Buffer.from(value)), { objectMode: false })
    spawn.mockImplementationOnce(() => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: stream(output),
        stderr: stream(diagnostic)
      })
      void Promise.all([finished(child.stdout), finished(child.stderr)])
        .then(() => child.emit('close', 0, null))
      return child
    })
  }

  it.each(cases)('preserves main chat deltas, reply and SQLite history ($mode)', async sample => {
    mockCli(sample)
    let streamed = ''
    const service = new TaskChatService({
      cache, settingsStore,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      onProgress: event => {
        if (event.kind === 'stream_delta' && event.delta) streamed += event.delta
      }
    })
    const { assistantMessage } = await service.sendMessage({
      providerId: toAgentProviderId(tool), text: '测试', windowStart: 0, windowEnd: 1
    })
    expect(streamed).toBe(sample.text)
    expect(assistantMessage.content).toBe(sample.text)
    expect(service.getHistory().at(-1)?.content).toBe(sample.text)
    expect(cache.listChatTranscriptEntries(assistantMessage.sessionId!).at(-1)?.content).toBe(sample.text)
  })

  it.each(cases)('preserves resumed session deltas and output tails ($mode)', async sample => {
    mockCli(sample)
    const events: SessionChatStreamEvent[] = []
    const onTurnCompleted = vi.fn()
    const service = new SessionChatService({
      settingsStore, onStream: event => events.push(event), onTurnCompleted
    })
    const sessionId = 'test-session'
    expect(service.sendMessage({ tool, sessionId, text: '继续' })).toEqual({ ok: true })
    expect(await service.waitForSendDone(tool, sessionId)).toBe(true)
    expect(events.at(-1)).toEqual({ tool, sessionId, done: true })
    expect(events.map(event => event.chunk).join('')).toBe(sample.text)
    expect(onTurnCompleted).toHaveBeenCalledWith(
      tool, sessionId, expect.objectContaining({ stdoutTail: sample.text, stderrTail: diagnostic }), 'manual_chat'
    )
  })
})
