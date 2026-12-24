import type { TaskChatMessage } from '../../../shared/types'

/**
 * Merges a freshly fetched latest history window into existing UI messages.
 * Preserves already-paginated older messages when the fresh window overlaps the current list,
 * and preserves any in-flight optimistic `temp-` user message until its committed copy arrives.
 */
function attachedImageKey(msg: Pick<TaskChatMessage, 'attachedImages'>): string {
  if (!msg.attachedImages || msg.attachedImages.length === 0) return ''
  return msg.attachedImages.map((img) => img.storageName).join(',')
}

export function mergeRefreshedChatHistory(
  previous: ReadonlyArray<TaskChatMessage>,
  latest: ReadonlyArray<TaskChatMessage>
): { messages: TaskChatMessage[]; preservedOlder: boolean } {
  const pending = previous.find((m) => m.id.startsWith('temp-'))
  const pendingImagesKey = pending ? attachedImageKey(pending) : ''
  const hasPendingCommitted =
    pending !== undefined &&
    latest.some(
      (m) =>
        m.role === 'user' &&
        !m.triggerSource &&
        m.createdAt >= pending.createdAt &&
        m.content === pending.content &&
        attachedImageKey(m) === pendingImagesKey
    )

  if (latest.length === 0) {
    return {
      messages: pending ? [pending] : [],
      preservedOlder: false
    }
  }

  const latestIds = new Set(latest.map((m) => m.id))
  const overlaps = previous.some((m) => !m.id.startsWith('temp-') && latestIds.has(m.id))
  const oldestLatestTs = latest[0].createdAt

  let preservedOlder = false
  let merged: TaskChatMessage[]
  if (overlaps) {
    const olderPrefix = previous.filter(
      (m) => !m.id.startsWith('temp-') && !latestIds.has(m.id) && m.createdAt <= oldestLatestTs
    )
    preservedOlder = olderPrefix.length > 0
    merged = preservedOlder ? [...olderPrefix, ...latest] : [...latest]
  } else {
    merged = [...latest]
  }

  if (pending && !hasPendingCommitted) {
    merged.push(pending)
  }

  return { messages: merged, preservedOlder }
}

/** Finds the oldest persisted (non-optimistic) message ID for cursor pagination. */
export function findOldestPersistedMessageId(messages: ReadonlyArray<TaskChatMessage>): string | null {
  const found = messages.find((m) => !m.id.startsWith('temp-'))
  return found ? found.id : null
}

/** Computes the anchored scrollTop after older messages are prepended above the current viewport. */
export function computePrependedScrollTop(
  prevScrollTop: number,
  prevScrollHeight: number,
  nextScrollHeight: number
): number {
  const delta = Math.max(0, nextScrollHeight - prevScrollHeight)
  return Math.max(0, prevScrollTop + delta)
}
