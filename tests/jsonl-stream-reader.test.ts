import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { BoundedLruCache, streamJsonlFromOffset } from '../src/main/adapters/jsonl-stream-reader'

describe('jsonl-stream-reader', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'jsonl-stream-test-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('streams complete lines and incrementally picks up trailing partial lines once completed', async () => {
    const filePath = join(tempDir, 'rollout.jsonl')
    writeFileSync(filePath, '{"n":1}\n{"n":2}\n{"n":3', 'utf8')

    const pass1Complete: string[] = []
    const pass1Trailing: string[] = []
    const res1 = await streamJsonlFromOffset(filePath, 0, (line, isTrailing) => {
      if (isTrailing) {
        pass1Trailing.push(line)
      } else {
        pass1Complete.push(line)
      }
    })

    expect(pass1Complete).toEqual(['{"n":1}', '{"n":2}'])
    expect(pass1Trailing).toEqual(['{"n":3'])
    expect(res1.hasTrailingPartialLine).toBe(true)
    expect(res1.committedByteOffset).toBe(Buffer.byteLength('{"n":1}\n{"n":2}\n', 'utf8'))

    // Append the rest of line 3 + a new line 4
    appendFileSync(filePath, '}\n{"n":4}\n', 'utf8')

    const pass2Complete: string[] = []
    const pass2Trailing: string[] = []
    const res2 = await streamJsonlFromOffset(
      filePath,
      res1.committedByteOffset,
      (line, isTrailing) => {
        if (isTrailing) {
          pass2Trailing.push(line)
        } else {
          pass2Complete.push(line)
        }
      }
    )

    expect(pass2Complete).toEqual(['{"n":3}', '{"n":4}'])
    expect(pass2Trailing).toEqual([])
    expect(res2.hasTrailingPartialLine).toBe(false)
  })

  it('preserves split UTF-8 characters and CRLF offsets, and rejects callback failures', async () => {
    const file = join(tempDir, 'large.jsonl')
    const line = 'x'.repeat(256 * 1024 - 1) + '日' + 'y'.repeat(256 * 1024)
    writeFileSync(file, line + '\r\n尾')
    const lines: string[] = []
    const result = await streamJsonlFromOffset(file, 0, (s) => lines.push(s))
    expect(lines).toEqual([line, '尾'])
    expect(result.committedByteOffset).toBe(Buffer.byteLength(line) + 2)
    await expect(streamJsonlFromOffset(file, 0, () => {
      throw new Error('line parse failed')
    })).rejects.toThrow('line parse failed')
  })

  it('enforces bounded LRU eviction', () => {
    const cache = new BoundedLruCache<string, number>(2)
    cache.set('a', 1)
    cache.set('b', 2)
    // Touch 'a' so 'b' becomes oldest
    expect(cache.get('a')).toBe(1)
    cache.set('c', 3)
    expect(cache.get('b')).toBeUndefined()
    expect(cache.get('a')).toBe(1)
    expect(cache.get('c')).toBe(3)
  })
})
