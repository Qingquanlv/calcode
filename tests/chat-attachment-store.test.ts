import { mkdtempSync, existsSync, rmSync, writeFileSync, readdirSync, readFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import {
  ChatAttachmentStore,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  isValidStorageName,
  parseMacOsClipboardFilePaths,
  sniffImageMimeType,
  stripPreviewDataUrl
} from '../src/main/services/chat-attachment-store'

// Valid 1x1 transparent PNG (67 bytes)
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64'
)

// Valid 1x1 GIF89a (42 bytes)
const TINY_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
)

// Minimal valid JPEG with SOF0 header indicating 2x3 dimensions
const TINY_JPEG_HEADER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10,
  0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x03, 0x00, 0x02, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
  0xff, 0xd9
])

// Minimal WebP VP8L header indicating 4x5 dimensions (lossless bitstream header)
function buildTinyWebpVp8l(width: number, height: number): Buffer {
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  const payload = Buffer.alloc(5)
  payload[0] = 0x2f
  payload.writeUInt32LE(bits >>> 0, 1)
  const riffSize = 4 + 8 + payload.length
  const buf = Buffer.alloc(8 + riffSize)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(riffSize, 4)
  buf.write('WEBP', 8, 'ascii')
  buf.write('VP8L', 12, 'ascii')
  buf.writeUInt32LE(payload.length, 16)
  payload.copy(buf, 20)
  return buf
}

describe('ChatAttachmentStore', () => {
  let dir: string
  let store: ChatAttachmentStore

  beforeEach(() => {
    initializeLanguage('zh-CN', 'zh-CN')
    dir = mkdtempSync(join(tmpdir(), 'calcode-chat-img-'))
    store = new ChatAttachmentStore(dir)
  })

  afterEach(() => {
    initializeLanguage('system', 'zh-CN')
    rmSync(dir, { recursive: true, force: true })
  })

  it('exports expected limits', () => {
    expect(MAX_CHAT_IMAGE_BYTES).toBe(10 * 1024 * 1024)
    expect(MAX_CHAT_IMAGES_PER_MESSAGE).toBe(4)
  })

  it('saves a valid 1x1 PNG buffer with thumbnail and metadata', () => {
    const saved = store.saveFromBuffer(TINY_PNG, { name: '/some/private/path/shot.png' })

    expect(saved.mimeType).toBe('image/png')
    expect(saved.name).toBe('shot.png')
    expect(saved.sizeBytes).toBe(TINY_PNG.length)
    expect(saved.width).toBe(1)
    expect(saved.height).toBe(1)
    expect(saved.storageName).toMatch(/^[0-9a-f-]{36}\.png$/)
    expect(isValidStorageName(saved.storageName)).toBe(true)
    expect(saved.previewDataUrl).toMatch(/^data:image\/png;base64,/)

    const originalPath = store.resolveImagePath(saved.storageName)
    expect(originalPath).not.toBeNull()
    expect(existsSync(originalPath!)).toBe(true)
    expect(readFileSync(originalPath!).equals(TINY_PNG)).toBe(true)

    const thumbsDir = join(dir, 'thumbs')
    expect(existsSync(thumbsDir)).toBe(true)
    expect(readdirSync(thumbsDir)).toHaveLength(1)

    const dataUrl = store.readImageDataUrl(saved.storageName)
    expect(dataUrl).toBe(`data:image/png;base64,${TINY_PNG.toString('base64')}`)

    const stripped = stripPreviewDataUrl([saved])
    expect(stripped).toHaveLength(1)
    expect('previewDataUrl' in stripped[0]).toBe(false)
    expect(saved.previewDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(stripPreviewDataUrl(undefined)).toBeUndefined()
  })

  it('uses custom createThumbnailFn when provided', () => {
    const customThumb = Buffer.from(TINY_GIF)
    const customStore = new ChatAttachmentStore(dir, {
      createThumbnailFn: () => ({ buffer: customThumb, mimeType: 'image/gif' })
    })
    const saved = customStore.saveFromBuffer(TINY_PNG, { name: 'custom.png' })
    expect(saved.previewDataUrl).toBe(`data:image/gif;base64,${customThumb.toString('base64')}`)
    expect(customStore.readPreviewDataUrl(saved.storageName)).toBe(saved.previewDataUrl)
  })

  it('sniffs MIME types and parses dimensions for PNG, JPEG, GIF, and WebP', () => {
    expect(sniffImageMimeType(TINY_PNG)).toBe('image/png')
    expect(sniffImageMimeType(TINY_JPEG_HEADER)).toBe('image/jpeg')
    expect(sniffImageMimeType(TINY_GIF)).toBe('image/gif')
    const webp = buildTinyWebpVp8l(4, 5)
    expect(sniffImageMimeType(webp)).toBe('image/webp')

    const jpegSaved = store.saveFromBuffer(TINY_JPEG_HEADER, { name: 'photo.jpg' })
    expect(jpegSaved.mimeType).toBe('image/jpeg')
    expect(jpegSaved.width).toBe(2)
    expect(jpegSaved.height).toBe(3)

    const gifSaved = store.saveFromBuffer(TINY_GIF, { name: 'anim.gif' })
    expect(gifSaved.mimeType).toBe('image/gif')
    expect(gifSaved.width).toBe(1)
    expect(gifSaved.height).toBe(1)

    const webpSaved = store.saveFromBuffer(webp, { name: 'ui.webp' })
    expect(webpSaved.mimeType).toBe('image/webp')
    expect(webpSaved.width).toBe(4)
    expect(webpSaved.height).toBe(5)
  })

  it('rejects a spoofed .png containing plain UTF-8 text without writing any file', () => {
    const fakePng = Buffer.from('not really a png image', 'utf8')
    expect(sniffImageMimeType(fakePng)).toBeNull()

    expect(() => store.saveFromBuffer(fakePng, { name: 'fake.png', mimeType: 'image/png' })).toThrow(
      '不支持的图片格式，仅支持 PNG、JPEG、WebP 或 GIF'
    )
    expect(readdirSync(dir)).toEqual([])
  })

  it('rejects buffers exceeding MAX_CHAT_IMAGE_BYTES with a localized size error', () => {
    const oversized = Buffer.alloc(MAX_CHAT_IMAGE_BYTES + 1)
    TINY_PNG.copy(oversized, 0)

    expect(() => store.saveFromBuffer(oversized, { name: 'huge.png' })).toThrow('10 MB')
    setLanguagePreference('en')
    expect(() => store.saveFromBuffer(oversized, { name: 'huge.png' })).toThrow(
      'Image exceeds the 10 MB limit and cannot be attached'
    )
    expect(readdirSync(dir)).toEqual([])
  })

  it('saves from a valid local file path and rejects missing or spoofed files', () => {
    const samplePath = join(dir, 'sample-input.png')
    writeFileSync(samplePath, TINY_PNG)
    const saved = store.saveFromFilePath(samplePath)
    expect(saved.name).toBe('sample-input.png')
    expect(saved.mimeType).toBe('image/png')

    const missingPath = join(dir, 'does-not-exist.png')
    expect(() => store.saveFromFilePath(missingPath)).toThrow('图片文件不存在或无法读取')

    const spoofPath = join(dir, 'spoof.png')
    writeFileSync(spoofPath, 'hello world')
    expect(() => store.saveFromFilePath(spoofPath)).toThrow(
      '不支持的图片格式，仅支持 PNG、JPEG、WebP 或 GIF'
    )
  })

  it('validates storageName strictly and returns null for invalid or missing files without throwing', () => {
    expect(isValidStorageName('../secret.png')).toBe(false)
    expect(isValidStorageName('/etc/passwd')).toBe(false)
    expect(isValidStorageName('a/b.png')).toBe(false)
    expect(isValidStorageName('a\\b.png')).toBe(false)
    expect(isValidStorageName('file.svg')).toBe(false)
    expect(isValidStorageName('.hidden.png')).toBe(false)
    expect(isValidStorageName('bad\0name.png')).toBe(false)
    expect(isValidStorageName('')).toBe(false)
    expect(isValidStorageName('123e4567-e89b-12d3-a456-426614174000.png')).toBe(true)

    for (const invalid of ['../secret.png', '/etc/passwd', 'a/b.png', 'file.svg']) {
      expect(store.resolveImagePath(invalid)).toBeNull()
      expect(store.readImageDataUrl(invalid)).toBeNull()
      expect(store.readPreviewDataUrl(invalid)).toBeNull()
    }

    const missingValid = '123e4567-e89b-12d3-a456-426614174000.png'
    expect(store.resolveImagePath(missingValid)).toBeNull()
    expect(store.readImageDataUrl(missingValid)).toBeNull()
    expect(store.readPreviewDataUrl(missingValid)).toBeNull()

    // Symlink placed inside store dir must be rejected
    const outsideTarget = join(dir, 'outside.tmp')
    writeFileSync(outsideTarget, TINY_PNG)
    const linkName = '00000000-0000-4000-8000-000000000001.png'
    symlinkSync(outsideTarget, join(dir, linkName))
    expect(store.resolveImagePath(linkName)).toBeNull()
    expect(store.readImageDataUrl(linkName)).toBeNull()
  })

  it('hydrates previewDataUrl when present and omits it cleanly when files are deleted', () => {
    const present = store.saveFromBuffer(TINY_PNG, { name: 'keep.png' })
    const deleted = store.saveFromBuffer(TINY_PNG, { name: 'gone.png' })

    const deletedOriginal = store.resolveImagePath(deleted.storageName)!
    rmSync(deletedOriginal, { force: true })
    rmSync(join(dir, 'thumbs'), { recursive: true, force: true })

    // Pass stale previewDataUrl on the deleted attachment to verify it gets omitted cleanly
    const messages = [
      { id: 'm1', attachedImages: [stripPreviewDataUrl([present])[0]] },
      { id: 'm2', attachedImages: [{ ...deleted, previewDataUrl: 'data:image/png;base64,STALE' }] },
      { id: 'm3' }
    ]

    const hydrated = store.hydrateMessageImages(messages)
    expect(hydrated[0].attachedImages?.[0].previewDataUrl).toMatch(/^data:image\/png;base64,/)
    expect(hydrated[1].attachedImages?.[0].previewDataUrl).toBeUndefined()
    expect('previewDataUrl' in hydrated[1].attachedImages![0]).toBe(false)
    expect(hydrated[2].attachedImages).toBeUndefined()
  })

  it('deletes original and thumbnail only when unreferenced', () => {
    const saved = store.saveFromBuffer(TINY_PNG, { name: 'draft.png' })
    const originalPath = store.resolveImagePath(saved.storageName)!
    const thumbFiles = () => readdirSync(join(dir, 'thumbs'))
    expect(thumbFiles()).toHaveLength(1)

    const kept = store.deleteIfUnreferenced(saved.storageName, () => true)
    expect(kept).toBe(false)
    expect(existsSync(originalPath)).toBe(true)
    expect(thumbFiles()).toHaveLength(1)

    const removed = store.deleteIfUnreferenced(saved.storageName, () => false)
    expect(removed).toBe(true)
    expect(existsSync(originalPath)).toBe(false)
    expect(thumbFiles()).toHaveLength(0)

    expect(store.deleteIfUnreferenced('../escape.png', () => false)).toBe(false)
  })

  it('parses macOS NSFilenamesPboardType plists and file:// URLs', () => {
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<array>
  <string>/tmp/Screenshots/Clean Shot &amp; Notes.png</string>
  <string>/tmp/截图&#x20;测试.jpg</string>
  <string>/tmp/Screenshots/Clean Shot &amp; Notes.png</string>
</array>
</plist>`

    expect(parseMacOsClipboardFilePaths(plist)).toEqual([
      '/tmp/Screenshots/Clean Shot & Notes.png',
      '/tmp/截图 测试.jpg'
    ])

    const fileUrls =
      'file:///tmp/my%20screenshot.png\0\nfile:///tmp/%E6%88%AA%E5%9B%BE.webp\nnot-a-url\nfile://localhost/tmp/local%20file.gif\n'
    expect(parseMacOsClipboardFilePaths(fileUrls)).toEqual([
      '/tmp/my screenshot.png',
      '/tmp/截图.webp',
      '/tmp/local file.gif'
    ])

    const windowsFileUrls =
      'file:///C:/Users/dev/my%20shot.png\r\nfile://localhost/D:/images/pic.jpg\r\nfile://fileserver/share/shot.png\r\n'
    expect(parseMacOsClipboardFilePaths(windowsFileUrls)).toEqual([
      'C:\\Users\\dev\\my shot.png',
      'D:\\images\\pic.jpg',
      '\\\\fileserver\\share\\shot.png'
    ])

    expect(parseMacOsClipboardFilePaths('')).toEqual([])
    expect(parseMacOsClipboardFilePaths('   \0  ')).toEqual([])
  })

  it('skips thumbnail duplication and inline previewDataUrl for large unresized images', () => {
    const largeGif = Buffer.alloc(600 * 1024)
    TINY_GIF.copy(largeGif, 0)
    const noThumbStore = new ChatAttachmentStore(dir, {
      createThumbnailFn: () => null
    })
    const saved = noThumbStore.saveFromBuffer(largeGif, { name: 'large.gif' })
    expect(saved.mimeType).toBe('image/gif')
    expect(saved.previewDataUrl).toBeUndefined()
    expect(noThumbStore.readPreviewDataUrl(saved.storageName)).toBeNull()
    expect(noThumbStore.readImageMimeType(saved.storageName)).toBe('image/gif')
    expect(noThumbStore.readImageDataUrl(saved.storageName)).toMatch(/^data:image\/gif;base64,/)
    expect(existsSync(join(dir, 'thumbs'))).toBe(false)
  })

  it('sweeps orphaned original and thumbnail files while keeping referenced ones', () => {
    const kept = store.saveFromBuffer(TINY_PNG, { name: 'kept.png' })
    const orphan = store.saveFromBuffer(TINY_PNG, { name: 'orphan.png' })
    const orphanThumbOnly = '00000000-0000-4000-8000-000000000099.thumb.png'
    writeFileSync(join(dir, 'thumbs', orphanThumbOnly), TINY_PNG)

    const removed = store.sweepOrphans((storageName) => storageName === kept.storageName)
    expect(removed).toBe(2)
    expect(store.resolveImagePath(kept.storageName)).not.toBeNull()
    expect(store.resolveImagePath(orphan.storageName)).toBeNull()
    expect(existsSync(join(dir, 'thumbs', orphanThumbOnly))).toBe(false)
  })

  it('does not load the electron package under plain Node when creating default thumbnails', async () => {
    const mod = await import('node:module')
    const internalModule = mod.Module as unknown as {
      _load: (request: string, parent: unknown, isMain: boolean) => unknown
    }
    const origLoad = internalModule._load
    const loadedRequests: string[] = []
    internalModule._load = (request: string, parent: unknown, isMain: boolean) => {
      loadedRequests.push(request)
      return origLoad(request, parent, isMain)
    }
    try {
      const defaultStore = new ChatAttachmentStore(join(dir, 'plain-node'))
      const saved = defaultStore.saveFromBuffer(TINY_PNG, { name: 'plain.png' })
      expect(saved.mimeType).toBe('image/png')
      expect(loadedRequests).not.toContain('electron')
    } finally {
      internalModule._load = origLoad
    }
  })
})
