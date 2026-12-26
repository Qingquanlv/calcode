import { sessionKey } from '../../shared/agents'
import type { SessionChatStreamEvent, TaskChatProgressEvent } from '../../shared/types'

/** Merge text produced in one event-loop turn before Electron clones it.
 * Control events are barriers only for their own stream. */
export function createChatStreamSender(
  sendProgress: (event: TaskChatProgressEvent) => void,
  sendSession: (event: SessionChatStreamEvent) => void
) {
  const pending = new Map<string, { text: string; send: (text: string) => void }>()
  let scheduled: NodeJS.Immediate | undefined
  let stopped = false

  function flush(key: string) {
    const entry = pending.get(key)
    if (!entry) return
    pending.delete(key)
    entry.send(entry.text)
  }

  function append(key: string, text: string, send: (text: string) => void) {
    const entry = pending.get(key)
    if (entry) entry.text += text
    else pending.set(key, { text, send })
    scheduled ??= setImmediate(() => {
      scheduled = undefined
      for (const key of pending.keys()) flush(key)
    })
  }

  return {
    progress(event: TaskChatProgressEvent) {
      if (stopped) return
      const key = 'task:' + (event.threadId ?? '')
      if (event.kind === 'stream_delta' && event.delta) {
        append(key, event.delta, delta => sendProgress({ ...event, delta }))
      } else {
        flush(key)
        sendProgress(event)
      }
    },
    session(event: SessionChatStreamEvent) {
      if (stopped) return
      const key = sessionKey(event.tool, event.sessionId)
      if (event.chunk && !event.started && !event.done && !event.error) {
        append(key, event.chunk, chunk => sendSession({ ...event, chunk }))
      } else {
        flush(key)
        sendSession(event)
      }
    },
    stop() {
      stopped = true
      if (scheduled) clearImmediate(scheduled)
      pending.clear()
    }
  }
}
