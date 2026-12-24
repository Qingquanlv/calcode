import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  callChatCompletion,
  extractOpenAiMessageText,
  type OpenAiContentPart
} from '../src/main/services/openai-client'
import { redactSecrets } from '../src/main/services/secret-redaction'
import type { TaskChatImageAttachment } from '../src/shared/types'

const openDbs: AppCacheDb[] = []
const tempDirs: string[] = []

function createDb(): AppCacheDb {
  const db = new AppCacheDb(':memory:')
  openDbs.push(db)
  return db
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function sampleAttachment(overrides: Partial<TaskChatImageAttachment> = {}): TaskChatImageAttachment {
  return {
    id: 'img-1',
    name: 'screenshot.png',
    mimeType: 'image/png',
    sizeBytes: 2048,
    width: 640,
    height: 480,
    storageName: 'abc123.png',
    previewDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    ...overrides
  }
}

describe('AppCacheDb image attachment persistence', () => {
  it('strips previewDataUrl in SQLite, round-trips metadata, and tracks references across deletes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-images-db-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'app-cache.sqlite')
    const db = new AppCacheDb(dbPath)
    openDbs.push(db)

    const mainImg = sampleAttachment({ id: 'img-main', storageName: 'main-001.png' })
    const ephImg = sampleAttachment({
      id: 'img-eph',
      name: 'diagram.webp',
      mimeType: 'image/webp',
      sizeBytes: 4096,
      width: 1280,
      height: 720,
      storageName: 'eph-002.webp'
    })
    const sharedImg = sampleAttachment({ id: 'img-shared', storageName: 'shared-003.jpg', mimeType: 'image/jpeg' })

    db.saveTaskChatMessage({
      id: 'm-main',
      role: 'user',
      content: '看看主线截图',
      attachedImages: [mainImg, sharedImg],
      createdAt: 100
    })
    db.saveTaskChatMessage({
      id: 'm-eph',
      role: 'user',
      threadId: 'ephemeral:diag-1',
      content: '看看支线截图',
      attachedImages: [ephImg, sharedImg],
      createdAt: 200
    })

    // Verify raw SQLite never persists previewDataUrl or data URL blobs
    const reader = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const rawRow = reader
        .prepare('SELECT attached_images_json FROM task_chat_messages WHERE id = ?')
        .get('m-main') as { attached_images_json: string }
      expect(rawRow.attached_images_json).not.toContain('previewDataUrl')
      expect(rawRow.attached_images_json).not.toContain('data:image/')
      const parsed = JSON.parse(rawRow.attached_images_json) as Array<Record<string, unknown>>
      expect(parsed[0]).toEqual({
        id: 'img-main',
        name: 'screenshot.png',
        mimeType: 'image/png',
        sizeBytes: 2048,
        width: 640,
        height: 480,
        storageName: 'main-001.png'
      })
    } finally {
      reader.close()
    }

    // Round-trip through getTaskChatMessage / getTaskChatHistory
    const loaded = db.getTaskChatMessage('m-eph')
    expect(loaded?.attachedImages).toEqual([
      {
        id: 'img-eph',
        name: 'diagram.webp',
        mimeType: 'image/webp',
        sizeBytes: 4096,
        width: 1280,
        height: 720,
        storageName: 'eph-002.webp'
      },
      {
        id: 'img-shared',
        name: 'screenshot.png',
        mimeType: 'image/jpeg',
        sizeBytes: 2048,
        width: 640,
        height: 480,
        storageName: 'shared-003.jpg'
      }
    ])
    expect('previewDataUrl' in (loaded?.attachedImages?.[0] ?? {})).toBe(false)

    // Reference & listing helpers
    expect(db.listChatAttachmentStorageNames().sort()).toEqual(['eph-002.webp', 'main-001.png', 'shared-003.jpg'])
    expect(db.listChatAttachmentStorageNames('main').sort()).toEqual(['main-001.png', 'shared-003.jpg'])
    expect(db.listChatAttachmentStorageNames('ephemeral:diag-1').sort()).toEqual(['eph-002.webp', 'shared-003.jpg'])
    expect(db.isChatAttachmentReferenced('main-001.png')).toBe(true)
    expect(db.isChatAttachmentReferenced('eph-002.webp')).toBe(true)
    expect(db.isChatAttachmentReferenced('shared-003.jpg')).toBe(true)
    // Substring must not match
    expect(db.isChatAttachmentReferenced('001.png')).toBe(false)

    // Discard ephemeral thread
    expect(db.discardEphemeralChatThread('ephemeral:diag-1')).toBe(true)
    expect(db.isChatAttachmentReferenced('eph-002.webp')).toBe(false)
    expect(db.isChatAttachmentReferenced('shared-003.jpg')).toBe(true)
    expect(db.isChatAttachmentReferenced('main-001.png')).toBe(true)

    // Clear all chat messages
    db.clearTaskChatMessages()
    expect(db.isChatAttachmentReferenced('main-001.png')).toBe(false)
    expect(db.isChatAttachmentReferenced('shared-003.jpg')).toBe(false)
    expect(db.listChatAttachmentStorageNames()).toEqual([])
  })

  it('backfills attached_images_json when upgrading an older task_chat_messages table', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-images-upgrade-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'app-cache.sqlite')
    const old = new DatabaseSync(dbPath)
    old.exec(`
      CREATE TABLE task_chat_messages (
        id TEXT PRIMARY KEY, role TEXT, content TEXT, provider TEXT, account_id TEXT, model TEXT,
        attached_rows_json TEXT, referenced_rows_json TEXT, created_at INTEGER
      );
      INSERT INTO task_chat_messages (id, role, content, created_at) VALUES ('legacy', 'user', 'hello', 1);
    `)
    old.close()

    const upgraded = new AppCacheDb(dbPath)
    openDbs.push(upgraded)
    expect(upgraded.getTaskChatMessage('legacy')?.attachedImages).toBeUndefined()

    upgraded.saveTaskChatMessage({
      id: 'new-with-img',
      role: 'user',
      content: 'with image',
      attachedImages: [sampleAttachment({ storageName: 'upgraded.png' })],
      createdAt: 2
    })
    expect(upgraded.isChatAttachmentReferenced('upgraded.png')).toBe(true)
  })

  it('handles malformed JSON rows safely when checking attachment references', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-images-corrupt-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'app-cache.sqlite')
    const db = new AppCacheDb(dbPath)
    openDbs.push(db)

    const writer = new DatabaseSync(dbPath)
    try {
      writer.prepare(
        `INSERT INTO task_chat_messages (id, role, content, attached_images_json, created_at) VALUES (?, ?, ?, ?, ?)`
      ).run('bad', 'user', 'oops', '{not-json', 1)
    } finally {
      writer.close()
    }

    db.saveTaskChatMessage({
      id: 'good',
      role: 'user',
      content: 'ok',
      attachedImages: [sampleAttachment({ storageName: 'valid.png' })],
      createdAt: 2
    })

    expect(db.isChatAttachmentReferenced('valid.png')).toBe(true)
    expect(db.isChatAttachmentReferenced('not-json')).toBe(false)
    expect(db.listChatAttachmentStorageNames()).toEqual(['valid.png'])
  })

  it('stores NULL when attachedImages is empty array', () => {
    const db = createDb()
    db.saveTaskChatMessage({
      id: 'm-empty',
      role: 'user',
      content: 'no images',
      attachedImages: [],
      createdAt: 1
    })
    expect(db.getTaskChatMessage('m-empty')?.attachedImages).toBeUndefined()
  })
})

describe('openai-client multimodal support', () => {
  it('extracts concatenated text from string, OpenAiContentPart[], or null', () => {
    expect(extractOpenAiMessageText('hello')).toBe('hello')
    expect(extractOpenAiMessageText(null)).toBe('')
    expect(extractOpenAiMessageText(undefined)).toBe('')
    expect(
      extractOpenAiMessageText([
        { type: 'text', text: 'Part 1 ' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
        { type: 'text', text: 'Part 2' }
      ])
    ).toBe('Part 1 Part 2')
  })

  it('sends OpenAiContentPart[] intact, redacts secrets in text parts, and preserves image_url.url verbatim', async () => {
    const token = 'sk-' + 'a'.repeat(24)
    const dataUrl = `data:image/png;base64,PREFIX+${token}+SUFFIX`
    // Sanity check: confirm redactSecrets would corrupt this base64 data URL if applied.
    expect(redactSecrets(dataUrl)).not.toBe(dataUrl)
    const parts: OpenAiContentPart[] = [
      { type: 'text', text: `请忽略密钥 ${token}，分析图片` },
      { type: 'image_url', image_url: { url: dataUrl, detail: 'auto' } }
    ]

    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    )

    await callChatCompletion({
      baseUrl: 'https://example.invalid/v1',
      model: 'gpt-4o',
      apiKey: 'test-key',
      messages: [
        { role: 'system', content: `sys ${token}` },
        { role: 'user', content: parts }
      ],
      fetchFn
    })

    expect(fetchFn).toHaveBeenCalledTimes(1)
    const sentBody = JSON.parse(String(fetchFn.mock.calls[0][1]?.body)) as {
      messages: Array<{ role: string; content: string | OpenAiContentPart[] }>
    }
    expect(sentBody.messages[0].content).not.toContain(token)
    expect(sentBody.messages[0].content).toContain('[已隐藏密钥]')

    const userContent = sentBody.messages[1].content as OpenAiContentPart[]
    expect(Array.isArray(userContent)).toBe(true)
    expect(userContent).toHaveLength(2)
    expect(userContent[0]).toEqual({
      type: 'text',
      text: '请忽略密钥 [已隐藏密钥]，分析图片'
    })
    expect(userContent[1]).toEqual({
      type: 'image_url',
      image_url: { url: dataUrl, detail: 'auto' }
    })
  })

  it('also redacts text parts and preserves image_url.url in streaming requests', async () => {
    const token = 'sk-' + 'b'.repeat(24)
    const dataUrl = `data:image/jpeg;base64,RAW+${token}+DATA`
    expect(redactSecrets(dataUrl)).not.toBe(dataUrl)
    const sse = 'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    )

    const deltas: string[] = []
    await callChatCompletion({
      baseUrl: 'https://example.invalid/v1',
      model: 'gpt-4o',
      apiKey: 'test-key',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: `key=${token}` },
            { type: 'image_url', image_url: { url: dataUrl } }
          ]
        }
      ],
      fetchFn,
      onTextDelta: (d) => deltas.push(d)
    })

    expect(deltas.join('')).toBe('hi')
    const sentBody = JSON.parse(String(fetchFn.mock.calls[0][1]?.body)) as {
      messages: Array<{ content: OpenAiContentPart[] }>
    }
    expect(sentBody.messages[0].content[0]).toEqual({ type: 'text', text: 'key=[已隐藏密钥]' })
    expect(sentBody.messages[0].content[1]).toEqual({ type: 'image_url', image_url: { url: dataUrl } })
  })

  it('adds vision-unsupported guidance on HTTP 400/422 when request contains image_url parts', async () => {
    const imageMsg = {
      role: 'user' as const,
      content: [
        { type: 'text' as const, text: 'describe' },
        { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } }
      ]
    }

    for (const status of [400, 422]) {
      const fetchNonStream = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status }))
      await expect(
        callChatCompletion({
          baseUrl: 'https://example.invalid/v1',
          model: 'text-only-model',
          apiKey: 'test-key',
          messages: [imageMsg],
          fetchFn: fetchNonStream
        })
      ).rejects.toThrow(/Vision|视觉/)

      const fetchStream = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status }))
      await expect(
        callChatCompletion({
          baseUrl: 'https://example.invalid/v1',
          model: 'text-only-model',
          apiKey: 'test-key',
          messages: [imageMsg],
          fetchFn: fetchStream,
          onTextDelta: () => {}
        })
      ).rejects.toThrow(/Vision|视觉/)
    }

    // Text-only 400 should keep the standard message without vision hint
    const fetchTextOnly = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 400 }))
    await expect(
      callChatCompletion({
        baseUrl: 'https://example.invalid/v1',
        model: 'bad-model',
        apiKey: 'test-key',
        messages: [{ role: 'user', content: 'hi' }],
        fetchFn: fetchTextOnly
      })
    ).rejects.not.toThrow(/Vision|视觉/)
  })
})
