import { describe, expect, it, vi } from 'vitest'
import { createChatStreamSender } from '../src/main/services/chat-stream-sender'

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve))

describe('chat stream IPC batching', () => {
  it('coalesces concurrent output independently while retaining all text in order', async () => {
    const progress = vi.fn()
    const session = vi.fn()
    const sender = createChatStreamSender(progress, session)
    const tools = ['codex', 'claude-code', 'opencode'] as const
    const chunks = Array.from({ length: 100 }, (_, i) => `文本 ${i} 🌱\n`)
    for (let burst = 0; burst < 10; burst++) {
      for (const text of chunks) {
        sender.progress({ kind: 'stream_delta', delta: text })
        for (const tool of tools) {
          for (let id = 0; id < 4; id++) sender.session({ tool, sessionId: String(id), chunk: text })
        }
      }
      await nextTurn()
    }
    expect(progress).toHaveBeenCalledTimes(10)
    expect(session).toHaveBeenCalledTimes(120)
    for (const [event] of progress.mock.calls) expect(event.delta).toBe(chunks.join(''))
    for (const [event] of session.mock.calls) expect(event.chunk).toBe(chunks.join(''))
  })

  it('delivers pending text before resets, tools, completion or errors and cancels on shutdown', async () => {
    const progress = vi.fn()
    const session = vi.fn()
    const sender = createChatStreamSender(progress, session)
    const target = { tool: 'codex', sessionId: 'one' } as const
    sender.progress({ kind: 'stream_delta', threadId: 'other', delta: 'later' })
    sender.progress({ kind: 'stream_delta', delta: 'before' })
    sender.progress({ kind: 'stream_reset' })
    sender.progress({ kind: 'stream_delta', delta: 'after' })
    sender.progress({ kind: 'tool_start', label: 'read' })
    sender.progress({ kind: 'done' })
    sender.session({ ...target, started: true })
    sender.session({ ...target, chunk: 'partial' })
    sender.session({ ...target, done: true, error: 'interrupted' })
    expect(progress.mock.calls.map(([e]) => e.delta ?? e.kind)).toEqual(['before', 'stream_reset', 'after', 'tool_start', 'done'])
    expect(session.mock.calls.map(([e]) => e.chunk ?? e.error ?? e.started)).toEqual([true, 'partial', 'interrupted'])
    await nextTurn()
    expect(progress).toHaveBeenLastCalledWith({ kind: 'stream_delta', threadId: 'other', delta: 'later' })
    sender.session({ ...target, chunk: 'pending' })
    sender.stop()
    sender.progress({ kind: 'done' })
    await nextTurn()
    expect(session).toHaveBeenCalledTimes(3)
    expect(progress).toHaveBeenCalledTimes(6)
  })
})
