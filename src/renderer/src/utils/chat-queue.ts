import type { AttachedCalendarEventRef, GanttRow, TaskChatImageAttachment } from '../../../shared/types'

export const MAIN_QUEUE_KEY = 'main'
export const MAX_QUEUED_TURNS_PER_THREAD = 10

export interface QueuedChatTurn {
  id: string
  text: string
  attachedRows: GanttRow[]
  attachedEvents: AttachedCalendarEventRef[]
  attachedImages: TaskChatImageAttachment[]
  createdAt: number
}

export interface ThreadQueueState {
  items: QueuedChatTurn[]
  paused: boolean
}

export type ChatQueuesMap = Record<string, ThreadQueueState>

/** Resolve the queue map key for a main (`null`) or ephemeral thread ID. */
export function getThreadQueueKey(threadId: string | null): string {
  return threadId && threadId.trim().length > 0 ? threadId : MAIN_QUEUE_KEY
}

/** Return the queue state for a thread key, or an empty unpaused state if absent. */
export function getThreadQueue(map: ChatQueuesMap, key: string): ThreadQueueState {
  return Object.hasOwn(map, key) ? map[key] : { items: [], paused: false }
}

/** Append a turn to the thread queue unless it has already reached `MAX_QUEUED_TURNS_PER_THREAD`. */
export function enqueueTurn(
  map: ChatQueuesMap,
  key: string,
  turn: QueuedChatTurn
): { map: ChatQueuesMap; ok: boolean } {
  const current = getThreadQueue(map, key)
  if (current.items.length >= MAX_QUEUED_TURNS_PER_THREAD) {
    return { map, ok: false }
  }
  return {
    map: {
      ...map,
      [key]: {
        items: [...current.items, turn],
        paused: current.paused
      }
    },
    ok: true
  }
}

/** Prepend a failed or stopped turn at index 0 and pause the queue, bypassing the cap. */
export function prependRecoveredTurn(
  map: ChatQueuesMap,
  key: string,
  turn: QueuedChatTurn
): ChatQueuesMap {
  const current = getThreadQueue(map, key)
  return {
    ...map,
    [key]: {
      items: [turn, ...current.items],
      paused: true
    }
  }
}

/** Pop the FIFO head turn when the thread queue is active and non-empty. */
export function dequeueNextTurn(
  map: ChatQueuesMap,
  key: string
): { map: ChatQueuesMap; next: QueuedChatTurn | null } {
  const current = getThreadQueue(map, key)
  if (current.paused || current.items.length === 0) {
    return { map, next: null }
  }
  const [next, ...rest] = current.items
  return {
    map: {
      ...map,
      [key]: {
        items: rest,
        paused: rest.length === 0 ? false : current.paused
      }
    },
    next
  }
}

function extractQueuedTurnById(
  map: ChatQueuesMap,
  key: string,
  id: string
): { map: ChatQueuesMap; item: QueuedChatTurn | null } {
  const current = getThreadQueue(map, key)
  const index = current.items.findIndex((item) => item.id === id)
  if (index === -1) {
    return { map, item: null }
  }
  const item = current.items[index]
  const nextItems = [...current.items.slice(0, index), ...current.items.slice(index + 1)]
  return {
    map: {
      ...map,
      [key]: {
        items: nextItems,
        paused: nextItems.length === 0 ? false : current.paused
      }
    },
    item
  }
}

/** Remove and return a specific queued turn for editing or immediate dispatch. */
export function takeQueuedTurnById(
  map: ChatQueuesMap,
  key: string,
  id: string
): { map: ChatQueuesMap; taken: QueuedChatTurn | null } {
  const { map: nextMap, item } = extractQueuedTurnById(map, key, id)
  return { map: nextMap, taken: item }
}

/** Remove and return a specific queued turn for deletion and attachment cleanup. */
export function removeQueuedTurn(
  map: ChatQueuesMap,
  key: string,
  id: string
): { map: ChatQueuesMap; removed: QueuedChatTurn | null } {
  const { map: nextMap, item } = extractQueuedTurnById(map, key, id)
  return { map: nextMap, removed: item }
}

/** Move the queued turn with `id` one slot earlier; no-op if missing or already first. */
export function moveQueuedTurnUp(
  map: ChatQueuesMap,
  key: string,
  id: string
): ChatQueuesMap {
  const current = getThreadQueue(map, key)
  const index = current.items.findIndex((item) => item.id === id)
  if (index <= 0) {
    return map
  }
  const nextItems = [...current.items]
  ;[nextItems[index - 1], nextItems[index]] = [nextItems[index], nextItems[index - 1]]
  return {
    ...map,
    [key]: {
      items: nextItems,
      paused: current.paused
    }
  }
}

/** Set the paused flag for a thread queue. */
export function setThreadQueuePaused(
  map: ChatQueuesMap,
  key: string,
  paused: boolean
): ChatQueuesMap {
  const current = getThreadQueue(map, key)
  if (current.paused === paused) {
    return map
  }
  return {
    ...map,
    [key]: {
      items: current.items,
      paused
    }
  }
}

/** Clear all queued turns for a thread, reset `paused` to `false`, and return removed turns. */
export function clearThreadQueue(
  map: ChatQueuesMap,
  key: string
): { map: ChatQueuesMap; removed: QueuedChatTurn[] } {
  const current = getThreadQueue(map, key)
  if (current.items.length === 0 && !current.paused) {
    return { map, removed: [] }
  }
  return {
    map: {
      ...map,
      [key]: {
        items: [],
        paused: false
      }
    },
    removed: current.items
  }
}

/** Collect all image `storageName` values referenced by queued turns across all threads. */
export function collectQueuedStorageNames(
  map: ChatQueuesMap,
  excludeTurnId?: string
): Set<string> {
  const storageNames = new Set<string>()
  for (const queue of Object.values(map)) {
    for (const item of queue.items) {
      if (excludeTurnId !== undefined && item.id === excludeTurnId) {
        continue
      }
      for (const image of item.attachedImages) {
        storageNames.add(image.storageName)
      }
    }
  }
  return storageNames
}
