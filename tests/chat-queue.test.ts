import { describe, expect, it } from 'vitest'
import type { AttachedCalendarEventRef, GanttRow, TaskChatImageAttachment } from '../src/shared/types'
import {
  MAIN_QUEUE_KEY,
  MAX_QUEUED_TURNS_PER_THREAD,
  clearThreadQueue,
  collectQueuedStorageNames,
  dequeueNextTurn,
  enqueueTurn,
  getThreadQueue,
  getThreadQueueKey,
  moveQueuedTurnUp,
  prependRecoveredTurn,
  removeQueuedTurn,
  setThreadQueuePaused,
  takeQueuedTurnById,
  type ChatQueuesMap,
  type QueuedChatTurn
} from '../src/renderer/src/utils/chat-queue'

function makeImage(storageName: string, id = `img-${storageName}`): TaskChatImageAttachment {
  return {
    id,
    name: `${storageName}.png`,
    mimeType: 'image/png',
    sizeBytes: 1024,
    storageName
  }
}

function makeTurn(
  id: string,
  overrides: Partial<QueuedChatTurn> = {}
): QueuedChatTurn {
  return {
    id,
    text: `Turn ${id}`,
    attachedRows: [] as GanttRow[],
    attachedEvents: [] as AttachedCalendarEventRef[],
    attachedImages: [],
    createdAt: 1_700_000_000_000,
    ...overrides
  }
}

describe('chat-queue', () => {
  it('resolves thread queue keys and returns empty default state for missing queues', () => {
    expect(MAIN_QUEUE_KEY).toBe('main')
    expect(MAX_QUEUED_TURNS_PER_THREAD).toBe(10)
    expect(getThreadQueueKey(null)).toBe('main')
    expect(getThreadQueueKey('')).toBe('main')
    expect(getThreadQueueKey('ephemeral:1')).toBe('ephemeral:1')
    expect(getThreadQueue({}, 'main')).toEqual({ items: [], paused: false })
  })

  it('enqueues up to MAX_QUEUED_TURNS_PER_THREAD (10) turns and rejects the 11th without mutating the map', () => {
    let map: ChatQueuesMap = {}
    for (let i = 1; i <= MAX_QUEUED_TURNS_PER_THREAD; i++) {
      const res = enqueueTurn(map, MAIN_QUEUE_KEY, makeTurn(`t-${i}`))
      expect(res.ok).toBe(true)
      expect(res.map).not.toBe(map)
      map = res.map
    }

    expect(getThreadQueue(map, MAIN_QUEUE_KEY).items).toHaveLength(10)

    const snapshot = structuredClone(map)
    const eleventh = enqueueTurn(map, MAIN_QUEUE_KEY, makeTurn('t-11'))
    expect(eleventh.ok).toBe(false)
    expect(eleventh.map).toBe(map)
    expect(map).toEqual(snapshot)
    expect(getThreadQueue(eleventh.map, MAIN_QUEUE_KEY).items).toHaveLength(10)
  })

  it('dequeues FIFO head when not paused and returns next: null when paused', () => {
    const t1 = makeTurn('t-1')
    const t2 = makeTurn('t-2')
    let map: ChatQueuesMap = {}
    map = enqueueTurn(map, MAIN_QUEUE_KEY, t1).map
    map = enqueueTurn(map, MAIN_QUEUE_KEY, t2).map

    const pausedMap = setThreadQueuePaused(map, MAIN_QUEUE_KEY, true)
    expect(getThreadQueue(pausedMap, MAIN_QUEUE_KEY).paused).toBe(true)

    const pausedDequeue = dequeueNextTurn(pausedMap, MAIN_QUEUE_KEY)
    expect(pausedDequeue.next).toBeNull()
    expect(pausedDequeue.map).toBe(pausedMap)

    const resumedMap = setThreadQueuePaused(pausedMap, MAIN_QUEUE_KEY, false)
    const firstDequeue = dequeueNextTurn(resumedMap, MAIN_QUEUE_KEY)
    expect(firstDequeue.next).toEqual(t1)
    expect(getThreadQueue(firstDequeue.map, MAIN_QUEUE_KEY).items).toEqual([t2])

    const secondDequeue = dequeueNextTurn(firstDequeue.map, MAIN_QUEUE_KEY)
    expect(secondDequeue.next).toEqual(t2)
    expect(getThreadQueue(secondDequeue.map, MAIN_QUEUE_KEY)).toEqual({ items: [], paused: false })

    const emptyDequeue = dequeueNextTurn(secondDequeue.map, MAIN_QUEUE_KEY)
    expect(emptyDequeue.next).toBeNull()
  })

  it('prepends recovered image-only turn onto a full 10-item queue and sets paused: true', () => {
    let map: ChatQueuesMap = {}
    for (let i = 1; i <= MAX_QUEUED_TURNS_PER_THREAD; i++) {
      map = enqueueTurn(map, MAIN_QUEUE_KEY, makeTurn(`q-${i}`)).map
    }

    const recoveredTurn = makeTurn('recovered-1', {
      text: '',
      attachedImages: [makeImage('recovered.png')]
    })

    const nextMap = prependRecoveredTurn(map, MAIN_QUEUE_KEY, recoveredTurn)
    const queue = getThreadQueue(nextMap, MAIN_QUEUE_KEY)

    expect(queue.paused).toBe(true)
    expect(queue.items).toHaveLength(11)
    expect(queue.items[0]).toEqual(recoveredTurn)
    expect(queue.items[1].id).toBe('q-1')
    expect(queue.items[10].id).toBe('q-10')
    // Original map remains untouched
    expect(getThreadQueue(map, MAIN_QUEUE_KEY).items).toHaveLength(10)
    expect(getThreadQueue(map, MAIN_QUEUE_KEY).paused).toBe(false)
  })

  it('moves a queued turn up by swapping index i with i - 1 and is a no-op at index 0', () => {
    let map: ChatQueuesMap = {}
    map = enqueueTurn(map, MAIN_QUEUE_KEY, makeTurn('a')).map
    map = enqueueTurn(map, MAIN_QUEUE_KEY, makeTurn('b')).map
    map = enqueueTurn(map, MAIN_QUEUE_KEY, makeTurn('c')).map

    const movedMap = moveQueuedTurnUp(map, MAIN_QUEUE_KEY, 'c')
    expect(getThreadQueue(movedMap, MAIN_QUEUE_KEY).items.map((t) => t.id)).toEqual(['a', 'c', 'b'])

    const noopAtZero = moveQueuedTurnUp(movedMap, MAIN_QUEUE_KEY, 'a')
    expect(noopAtZero).toBe(movedMap)
    expect(getThreadQueue(noopAtZero, MAIN_QUEUE_KEY).items.map((t) => t.id)).toEqual(['a', 'c', 'b'])

    const noopMissing = moveQueuedTurnUp(movedMap, MAIN_QUEUE_KEY, 'missing')
    expect(noopMissing).toBe(movedMap)
  })

  it('resets paused to false when takeQueuedTurnById, removeQueuedTurn, or clearThreadQueue removes the last item and returns removed items', () => {
    const img1 = makeImage('one.png')
    const img2 = makeImage('two.png')
    const t1 = makeTurn('t-1', { attachedImages: [img1] })
    const t2 = makeTurn('t-2', { attachedImages: [img2] })

    // 1. takeQueuedTurnById
    let mapA: ChatQueuesMap = {}
    mapA = enqueueTurn(mapA, MAIN_QUEUE_KEY, t1).map
    mapA = enqueueTurn(mapA, MAIN_QUEUE_KEY, t2).map
    mapA = setThreadQueuePaused(mapA, MAIN_QUEUE_KEY, true)

    const takenFirst = takeQueuedTurnById(mapA, MAIN_QUEUE_KEY, 't-1')
    expect(takenFirst.taken).toEqual(t1)
    expect(getThreadQueue(takenFirst.map, MAIN_QUEUE_KEY)).toEqual({ items: [t2], paused: true })

    const takenLast = takeQueuedTurnById(takenFirst.map, MAIN_QUEUE_KEY, 't-2')
    expect(takenLast.taken).toEqual(t2)
    expect(getThreadQueue(takenLast.map, MAIN_QUEUE_KEY)).toEqual({ items: [], paused: false })

    // Missing id is a no-op
    const takenMissing = takeQueuedTurnById(mapA, MAIN_QUEUE_KEY, 'missing')
    expect(takenMissing.taken).toBeNull()
    expect(takenMissing.map).toBe(mapA)

    // 2. removeQueuedTurn
    let mapB: ChatQueuesMap = {}
    mapB = enqueueTurn(mapB, MAIN_QUEUE_KEY, t1).map
    mapB = setThreadQueuePaused(mapB, MAIN_QUEUE_KEY, true)

    const removedLast = removeQueuedTurn(mapB, MAIN_QUEUE_KEY, 't-1')
    expect(removedLast.removed).toEqual(t1)
    expect(getThreadQueue(removedLast.map, MAIN_QUEUE_KEY)).toEqual({ items: [], paused: false })

    // 3. clearThreadQueue
    let mapC: ChatQueuesMap = {}
    mapC = enqueueTurn(mapC, MAIN_QUEUE_KEY, t1).map
    mapC = enqueueTurn(mapC, MAIN_QUEUE_KEY, t2).map
    mapC = setThreadQueuePaused(mapC, MAIN_QUEUE_KEY, true)

    const cleared = clearThreadQueue(mapC, MAIN_QUEUE_KEY)
    expect(cleared.removed).toEqual([t1, t2])
    expect(getThreadQueue(cleared.map, MAIN_QUEUE_KEY)).toEqual({ items: [], paused: false })
  })

  it('keeps main thread ("main") and ephemeral thread ("ephemeral:1") queues completely isolated', () => {
    const mainKey = getThreadQueueKey(null)
    const ephemeralKey = getThreadQueueKey('ephemeral:1')
    const mainTurn = makeTurn('main-1')
    const ephTurn = makeTurn('eph-1')

    let map: ChatQueuesMap = {}
    map = enqueueTurn(map, mainKey, mainTurn).map
    map = enqueueTurn(map, ephemeralKey, ephTurn).map
    map = setThreadQueuePaused(map, ephemeralKey, true)

    expect(getThreadQueue(map, mainKey)).toEqual({ items: [mainTurn], paused: false })
    expect(getThreadQueue(map, ephemeralKey)).toEqual({ items: [ephTurn], paused: true })

    const clearedEph = clearThreadQueue(map, ephemeralKey)
    expect(clearedEph.removed).toEqual([ephTurn])
    expect(getThreadQueue(clearedEph.map, ephemeralKey)).toEqual({ items: [], paused: false })
    expect(getThreadQueue(clearedEph.map, mainKey)).toEqual({ items: [mainTurn], paused: false })
  })

  it('collects storageNames of images still referenced by other queued items across threads', () => {
    let map: ChatQueuesMap = {}
    map = enqueueTurn(
      map,
      MAIN_QUEUE_KEY,
      makeTurn('m-1', {
        attachedImages: [makeImage('shared.png', 'i1'), makeImage('only-m1.png', 'i2')]
      })
    ).map
    map = enqueueTurn(
      map,
      MAIN_QUEUE_KEY,
      makeTurn('m-2', {
        attachedImages: [makeImage('only-m2.png', 'i3')]
      })
    ).map
    map = enqueueTurn(
      map,
      'ephemeral:1',
      makeTurn('e-1', {
        attachedImages: [makeImage('shared.png', 'i4'), makeImage('only-e1.png', 'i5')]
      })
    ).map

    expect(collectQueuedStorageNames(map)).toEqual(
      new Set(['shared.png', 'only-m1.png', 'only-m2.png', 'only-e1.png'])
    )

    expect(collectQueuedStorageNames(map, 'm-1')).toEqual(
      new Set(['shared.png', 'only-m2.png', 'only-e1.png'])
    )
  })
})
