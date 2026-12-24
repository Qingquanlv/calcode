import { createReadStream } from 'node:fs'

const READ_CHUNK_SIZE = 256 * 1024

export interface StreamJsonlResult {
  /** Byte offset immediately after the last complete newline-terminated line. */
  committedByteOffset: number
  /** Whether a trailing non-empty line without a trailing newline was encountered. */
  hasTrailingPartialLine: boolean
}

/**
 * Streams a UTF-8 JSONL file starting from `startOffset` in 256 KB chunks so
 * multi-hundred-MB logs never allocate a single giant Buffer/String in V8.
 *
 * Complete `\n`-terminated lines advance `committedByteOffset`. Any trailing
 * line without a terminating `\n` is still yielded with `isTrailing = true`,
 * leaving `committedByteOffset` at the start of that line so a subsequent
 * incremental read cleanly re-parses it once finished.
 */
export async function streamJsonlFromOffset(
  filePath: string,
  startOffset: number,
  onLine: (trimmedLine: string, isTrailing: boolean) => void
): Promise<StreamJsonlResult> {
  const stream = createReadStream(filePath, { start: startOffset, highWaterMark: READ_CHUNK_SIZE })
  let offset = startOffset
  let committedByteOffset = startOffset
  const fragments: Buffer[] = []

  // Buffer fragments until the next newline, joining each long line only once.
  // Decoding after the join also handles UTF-8 characters split across chunks.
  for await (const chunk of stream) {
    let start = 0
    while (start < chunk.length) {
      const end = chunk.indexOf(0x0a, start)
      if (end === -1) {
        fragments.push(chunk.subarray(start))
        break
      }
      const part = chunk.subarray(start, end)
      const line = (fragments.length ? Buffer.concat([...fragments, part]) : part)
        .toString('utf8').trim()
      fragments.length = 0
      start = end + 1
      committedByteOffset = offset + start
      if (line) onLine(line, false)
    }
    offset += chunk.length
  }

  const trailing = Buffer.concat(fragments).toString('utf8').trim()
  if (trailing) onLine(trailing, true)
  return { committedByteOffset, hasTrailingPartialLine: Boolean(trailing) }
}

/**
 * Simple bounded Map-based LRU cache for adapter parsed-file state.
 */
export class BoundedLruCache<K, V> {
  private readonly maxEntries: number
  private readonly map = new Map<K, V>()

  constructor(maxEntries = 64) {
    this.maxEntries = maxEntries
  }

  get(key: K): V | undefined {
    const val = this.map.get(key)
    if (val !== undefined) {
      this.map.delete(key)
      this.map.set(key, val)
    }
    return val
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key)
    }
    this.map.set(key, value)
    if (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value
      if (oldestKey !== undefined) {
        this.map.delete(oldestKey)
      }
    }
  }
}
