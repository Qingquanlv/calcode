import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { t } from '../../shared/i18n'
import type { TaskChatImageAttachment, TaskChatImageMimeType } from '../../shared/types'

export const MAX_CHAT_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_CHAT_IMAGES_PER_MESSAGE = 4

const MAX_IMAGE_NAME_LENGTH = 160
const MAX_INLINE_PREVIEW_BYTES = 512 * 1024
const THUMBNAIL_MAX_DIMENSION = 480
const THUMB_DIR_NAME = 'thumbs'
const STORAGE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}\.(png|jpe?g|webp|gif)$/
const THUMB_EXTENSIONS = ['png', 'jpg', 'webp', 'gif'] as const

const MIME_TO_EXT: Record<TaskChatImageMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif'
}

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'"
}

export type ChatImageThumbnailResult =
  | Buffer
  | { buffer: Buffer; mimeType: TaskChatImageMimeType }

export type ChatThumbnailFn = (
  buffer: Buffer,
  mimeType: TaskChatImageMimeType
) => ChatImageThumbnailResult | null | undefined

export interface ChatAttachmentStoreOptions {
  createThumbnailFn?: ChatThumbnailFn
}

export interface SaveChatImageOptions {
  name?: string
  mimeType?: string
}

interface ElectronNativeImage {
  isEmpty(): boolean
  getSize(): { width: number; height: number }
  resize(options: { width?: number; height?: number; quality?: 'good' | 'better' | 'best' }): ElectronNativeImage
  toPNG(): Buffer
  toJPEG(quality: number): Buffer
}

interface ElectronNativeImageModule {
  createFromBuffer(buffer: Buffer): ElectronNativeImage
}

function loadElectronNativeImage(): ElectronNativeImageModule | null {
  if (!process.versions?.electron) return null
  try {
    if (typeof require === 'function') {
      const mod = require('electron') as { nativeImage?: ElectronNativeImageModule } | string
      if (mod && typeof mod === 'object' && typeof mod.nativeImage?.createFromBuffer === 'function') {
        return mod.nativeImage
      }
    }
  } catch {
    // Ignore when Electron runtime is unavailable (e.g. unit tests under plain Node).
  }
  return null
}

function createElectronThumbnail(
  buffer: Buffer,
  mimeType: TaskChatImageMimeType
): ChatImageThumbnailResult | null {
  if (mimeType === 'image/gif') return null
  const nativeImage = loadElectronNativeImage()
  if (!nativeImage) return null
  try {
    const image = nativeImage.createFromBuffer(buffer)
    if (image.isEmpty()) return null
    const { width, height } = image.getSize()
    if (width <= 0 || height <= 0) return null
    if (width <= THUMBNAIL_MAX_DIMENSION && height <= THUMBNAIL_MAX_DIMENSION) {
      return null
    }
    const resized =
      width >= height
        ? image.resize({ width: THUMBNAIL_MAX_DIMENSION, quality: 'better' })
        : image.resize({ height: THUMBNAIL_MAX_DIMENSION, quality: 'better' })
    if (resized.isEmpty()) return null
    if (mimeType === 'image/jpeg') {
      return { buffer: resized.toJPEG(82), mimeType: 'image/jpeg' }
    }
    return { buffer: resized.toPNG(), mimeType: 'image/png' }
  } catch {
    return null
  }
}

export function isValidStorageName(storageName: string): boolean {
  if (typeof storageName !== 'string' || !storageName) return false
  if (storageName.includes('\0') || storageName.includes('/') || storageName.includes('\\')) {
    return false
  }
  if (basename(storageName) !== storageName) return false
  return STORAGE_NAME_RE.test(storageName)
}

export function sniffImageMimeType(buf: Buffer): TaskChatImageMimeType | null {
  if (!Buffer.isBuffer(buf) || buf.length < 3) return null

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png'
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }

  // GIF: GIF87a or GIF89a
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif'
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp'
  }

  return null
}

function parseImageDimensions(
  buf: Buffer,
  mimeType: TaskChatImageMimeType
): { width?: number; height?: number } {
  let width = 0
  let height = 0

  if (mimeType === 'image/png' && buf.length >= 24) {
    const isIhdr =
      buf[12] === 0x49 && buf[13] === 0x48 && buf[14] === 0x44 && buf[15] === 0x52
    if (isIhdr) {
      width = buf.readUInt32BE(16)
      height = buf.readUInt32BE(20)
    }
  } else if (mimeType === 'image/gif' && buf.length >= 10) {
    width = buf.readUInt16LE(6)
    height = buf.readUInt16LE(8)
  } else if (mimeType === 'image/webp' && buf.length >= 16) {
    const chunkType = buf.toString('ascii', 12, 16)
    if (chunkType === 'VP8X' && buf.length >= 30) {
      width = 1 + buf.readUIntLE(24, 3)
      height = 1 + buf.readUIntLE(27, 3)
    } else if (chunkType === 'VP8L' && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21)
      width = (bits & 0x3fff) + 1
      height = ((bits >> 14) & 0x3fff) + 1
    } else if (
      chunkType === 'VP8 ' &&
      buf.length >= 30 &&
      buf[23] === 0x9d &&
      buf[24] === 0x01 &&
      buf[25] === 0x2a
    ) {
      width = buf.readUInt16LE(26) & 0x3fff
      height = buf.readUInt16LE(28) & 0x3fff
    }
  } else if (mimeType === 'image/jpeg') {
    let offset = 2
    while (offset < buf.length) {
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1
      }
      if (offset >= buf.length) break
      const marker = buf[offset]
      offset += 1
      if (marker === 0xd9 || marker === 0xda) break
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue
      if (offset + 2 > buf.length) break
      const segmentLength = buf.readUInt16BE(offset)
      if (segmentLength < 2 || offset + segmentLength > buf.length) break
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && segmentLength >= 7) {
        height = buf.readUInt16BE(offset + 3)
        width = buf.readUInt16BE(offset + 5)
        break
      }
      offset += segmentLength
    }
  }

  return width > 0 && height > 0 ? { width, height } : {}
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    if (entity.startsWith('#x')) {
      const codePoint = parseInt(entity.slice(2), 16)
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match
    }
    if (entity.startsWith('#')) {
      const codePoint = parseInt(entity.slice(1), 10)
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
        ? String.fromCodePoint(codePoint)
        : match
    }
    return XML_ENTITIES[entity] ?? match
  })
}

export function parseMacOsClipboardFilePaths(plistOrUrlText: string): string[] {
  if (typeof plistOrUrlText !== 'string') return []
  const cleaned = plistOrUrlText.replace(/\0/g, '').trim()
  if (!cleaned) return []

  const results: string[] = []
  const seen = new Set<string>()
  const pushUnique = (pathValue: string): void => {
    if (!pathValue || seen.has(pathValue)) return
    seen.add(pathValue)
    results.push(pathValue)
  }

  if (cleaned.includes('<array>') && cleaned.includes('<string>')) {
    const arrayMatch = cleaned.match(/<array>([\s\S]*?)<\/array>/)
    const scope = arrayMatch ? arrayMatch[1] : cleaned
    const stringRe = /<string>([\s\S]*?)<\/string>/g
    let match: RegExpExecArray | null
    while ((match = stringRe.exec(scope)) !== null) {
      const decoded = decodeXmlEntities(match[1])
      if (decoded.trim().length > 0) {
        pushUnique(decoded)
      }
    }
    return results
  }

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!/^file:\/\//i.test(line)) continue
    try {
      const isWindowsFileUrl =
        /^file:\/\/(?:localhost)?\/[a-zA-Z]:/i.test(line) ||
        (/^file:\/\/[^/]/i.test(line) && !/^file:\/\/localhost\//i.test(line))
      pushUnique(fileURLToPath(line, { windows: isWindowsFileUrl }))
    } catch {
      // Ignore malformed file:// URLs.
    }
  }

  return results
}

/**
 * Decodes Windows Explorer `FileNameW` clipboard buffers (null-terminated UTF-16LE file path).
 */
export function parseWindowsClipboardFileNameW(buf: Buffer): string[] {
  if (!buf || buf.length < 2) return []
  const decoded = buf.toString('utf16le')
  const firstNull = decoded.indexOf('\0')
  const rawPath = (firstNull >= 0 ? decoded.slice(0, firstNull) : decoded).trim()
  return rawPath ? [rawPath] : []
}

function sanitizeDisplayName(name: string | undefined, ext: string): string {
  const base = name ? basename(name.trim()).replace(/[\r\n\0]/g, '') : ''
  if (!base) return `image.${ext}`
  return base.length > MAX_IMAGE_NAME_LENGTH ? base.slice(0, MAX_IMAGE_NAME_LENGTH) : base
}

function stripExtension(storageName: string): string {
  const idx = storageName.lastIndexOf('.')
  return idx > 0 ? storageName.slice(0, idx) : storageName
}

function readRegularFileIfSafe(expectedDir: string, filePath: string): Buffer | null {
  if (dirname(filePath) !== expectedDir) return null
  try {
    const st = lstatSync(filePath)
    if (!st.isFile() || st.isSymbolicLink()) return null
    return readFileSync(filePath)
  } catch {
    return null
  }
}

export function stripPreviewDataUrl(images: TaskChatImageAttachment[]): TaskChatImageAttachment[]
export function stripPreviewDataUrl(images: undefined): undefined
export function stripPreviewDataUrl(
  images?: TaskChatImageAttachment[]
): TaskChatImageAttachment[] | undefined
export function stripPreviewDataUrl(
  images?: TaskChatImageAttachment[]
): TaskChatImageAttachment[] | undefined {
  if (images === undefined) return undefined
  return images.map(({ previewDataUrl: _previewDataUrl, ...rest }) => rest)
}

export class ChatAttachmentStore {
  private readonly baseDir: string
  private readonly thumbsDir: string
  private readonly createThumbnailFn: ChatThumbnailFn

  constructor(baseDir: string, options?: ChatAttachmentStoreOptions) {
    this.baseDir = resolve(baseDir)
    this.thumbsDir = join(this.baseDir, THUMB_DIR_NAME)
    this.createThumbnailFn = options?.createThumbnailFn ?? createElectronThumbnail
  }

  saveFromBuffer(buf: Buffer, opts?: SaveChatImageOptions): TaskChatImageAttachment {
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      throw new Error(t('图片文件为空，无法添加'))
    }
    if (buf.length > MAX_CHAT_IMAGE_BYTES) {
      const limitMb = Math.round(MAX_CHAT_IMAGE_BYTES / (1024 * 1024))
      throw new Error(t('单张图片超过 {0} MB 上限，无法添加', limitMb))
    }

    const mimeType = sniffImageMimeType(buf)
    if (!mimeType) {
      throw new Error(t('不支持的图片格式，仅支持 PNG、JPEG、WebP 或 GIF'))
    }

    const id = randomUUID()
    const ext = MIME_TO_EXT[mimeType]
    const storageName = `${id}.${ext}`
    const originalPath = join(this.baseDir, storageName)

    const generated = this.createThumbnailFn(buf, mimeType)
    let thumbBuffer: Buffer | null = null
    let thumbMimeType: TaskChatImageMimeType = mimeType
    if (Buffer.isBuffer(generated) && generated.length > 0) {
      thumbBuffer = generated
      thumbMimeType = sniffImageMimeType(generated) ?? mimeType
    } else if (
      generated &&
      !Buffer.isBuffer(generated) &&
      Buffer.isBuffer(generated.buffer) &&
      generated.buffer.length > 0
    ) {
      thumbBuffer = generated.buffer
      thumbMimeType = sniffImageMimeType(generated.buffer) ?? generated.mimeType
    } else if (buf.length <= MAX_INLINE_PREVIEW_BYTES) {
      thumbBuffer = buf
      thumbMimeType = mimeType
    }

    mkdirSync(this.baseDir, { recursive: true, mode: 0o700 })

    writeFileSync(originalPath, buf, { mode: 0o600 })
    if (thumbBuffer) {
      mkdirSync(this.thumbsDir, { recursive: true, mode: 0o700 })
      const thumbExt = MIME_TO_EXT[thumbMimeType]
      const thumbPath = join(this.thumbsDir, `${id}.thumb.${thumbExt}`)
      try {
        writeFileSync(thumbPath, thumbBuffer, { mode: 0o600 })
      } catch (error) {
        try {
          unlinkSync(originalPath)
        } catch {
          // Ignore rollback failure.
        }
        throw error
      }
    }

    const dimensions = parseImageDimensions(buf, mimeType)
    return {
      id,
      name: sanitizeDisplayName(opts?.name, ext),
      mimeType,
      sizeBytes: buf.length,
      ...(dimensions.width !== undefined ? { width: dimensions.width } : {}),
      ...(dimensions.height !== undefined ? { height: dimensions.height } : {}),
      storageName,
      ...(thumbBuffer && thumbBuffer.length <= MAX_INLINE_PREVIEW_BYTES
        ? { previewDataUrl: `data:${thumbMimeType};base64,${thumbBuffer.toString('base64')}` }
        : {})
    }
  }

  saveFromFilePath(filePath: string): TaskChatImageAttachment {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new Error(t('所选路径不是有效的图片文件'))
    }
    let st
    try {
      st = statSync(filePath)
    } catch {
      throw new Error(t('图片文件不存在或无法读取'))
    }
    if (!st.isFile()) {
      throw new Error(t('所选路径不是有效的图片文件'))
    }
    if (st.size === 0) {
      throw new Error(t('图片文件为空，无法添加'))
    }
    if (st.size > MAX_CHAT_IMAGE_BYTES) {
      const limitMb = Math.round(MAX_CHAT_IMAGE_BYTES / (1024 * 1024))
      throw new Error(t('单张图片超过 {0} MB 上限，无法添加', limitMb))
    }

    let buf: Buffer
    try {
      buf = readFileSync(filePath)
    } catch {
      throw new Error(t('图片文件不存在或无法读取'))
    }
    return this.saveFromBuffer(buf, { name: basename(filePath) })
  }

  resolveImagePath(storageName: string): string | null {
    if (!isValidStorageName(storageName)) return null
    const candidate = resolve(this.baseDir, storageName)
    if (dirname(candidate) !== this.baseDir) return null
    try {
      const st = lstatSync(candidate)
      if (!st.isFile() || st.isSymbolicLink()) return null
      return candidate
    } catch {
      return null
    }
  }

  readImageMimeType(storageName: string): TaskChatImageMimeType | null {
    const filePath = this.resolveImagePath(storageName)
    if (!filePath) return null
    const buf = readRegularFileIfSafe(this.baseDir, filePath)
    if (!buf) return null
    return sniffImageMimeType(buf)
  }

  readImageDataUrl(storageName: string): string | null {
    const filePath = this.resolveImagePath(storageName)
    if (!filePath) return null
    const buf = readRegularFileIfSafe(this.baseDir, filePath)
    if (!buf) return null
    const mimeType = sniffImageMimeType(buf)
    if (!mimeType) return null
    return `data:${mimeType};base64,${buf.toString('base64')}`
  }

  readPreviewDataUrl(storageName: string): string | null {
    if (!isValidStorageName(storageName)) return null
    const stem = stripExtension(storageName)
    for (const ext of THUMB_EXTENSIONS) {
      const thumbPath = resolve(this.thumbsDir, `${stem}.thumb.${ext}`)
      const buf = readRegularFileIfSafe(this.thumbsDir, thumbPath)
      if (!buf || buf.length > MAX_INLINE_PREVIEW_BYTES) continue
      const mimeType = sniffImageMimeType(buf)
      if (!mimeType) continue
      return `data:${mimeType};base64,${buf.toString('base64')}`
    }
    const filePath = this.resolveImagePath(storageName)
    if (!filePath) return null
    try {
      const st = lstatSync(filePath)
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_INLINE_PREVIEW_BYTES) return null
    } catch {
      return null
    }
    return this.readImageDataUrl(storageName)
  }

  hydrateMessageImages<T extends { attachedImages?: TaskChatImageAttachment[] }>(
    messages: T[]
  ): T[] {
    return messages.map(message => {
      if (!message.attachedImages || message.attachedImages.length === 0) {
        return message
      }
      const hydrated = message.attachedImages.map(image => {
        const { previewDataUrl: _stalePreview, ...rest } = image
        const previewDataUrl = this.readPreviewDataUrl(image.storageName)
        return previewDataUrl ? { ...rest, previewDataUrl } : rest
      })
      return { ...message, attachedImages: hydrated }
    })
  }

  deleteIfUnreferenced(
    storageName: string,
    isReferenced: (storageName: string) => boolean
  ): boolean {
    if (!isValidStorageName(storageName)) return false
    if (isReferenced(storageName)) return false

    let deleted = false
    const originalPath = resolve(this.baseDir, storageName)
    if (dirname(originalPath) === this.baseDir) {
      try {
        unlinkSync(originalPath)
        deleted = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }

    const stem = stripExtension(storageName)
    for (const ext of THUMB_EXTENSIONS) {
      const thumbPath = resolve(this.thumbsDir, `${stem}.thumb.${ext}`)
      if (dirname(thumbPath) !== this.thumbsDir) continue
      try {
        unlinkSync(thumbPath)
        deleted = true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }

    return deleted
  }

  /** Removes orphaned attachment and thumbnail files not referenced by any persisted message. */
  sweepOrphans(isReferenced: (storageName: string) => boolean): number {
    let removed = 0
    let entries: string[] = []
    try {
      entries = readdirSync(this.baseDir)
    } catch {
      return 0
    }
    const referencedStems = new Set<string>()
    for (const entry of entries) {
      if (!isValidStorageName(entry)) continue
      if (isReferenced(entry)) {
        referencedStems.add(stripExtension(entry))
        continue
      }
      if (this.deleteIfUnreferenced(entry, isReferenced)) {
        removed += 1
      }
    }
    try {
      for (const thumbEntry of readdirSync(this.thumbsDir)) {
        const match = /^([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})\.thumb\.(png|jpg|webp|gif)$/.exec(thumbEntry)
        if (!match) continue
        if (referencedStems.has(match[1])) continue
        const thumbPath = resolve(this.thumbsDir, thumbEntry)
        if (dirname(thumbPath) !== this.thumbsDir) continue
        try {
          unlinkSync(thumbPath)
          removed += 1
        } catch {
          // Ignore best-effort cleanup failure.
        }
      }
    } catch {
      // Ignore missing thumbs directory.
    }
    return removed
  }
}
