import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { t } from '../../shared/i18n'
import type { TagSharedFileEntry } from '../../shared/types'

const SAFE_TAG_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const DEFAULT_PREVIEW_MAX_BYTES = 64 * 1024

export function DEFAULT_TAG_SHARED_ROOT(): string {
  return join(homedir(), '.calcode', 'shared')
}

function isInsideRoot(rootPath: string, targetPath: string): boolean {
  const rel = relative(rootPath, targetPath)
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

function assertValidTagId(tagId: string): string {
  const clean = typeof tagId === 'string' ? tagId.trim() : ''
  if (!clean || clean === '.' || clean === '..' || !SAFE_TAG_ID_RE.test(clean)) {
    throw new Error(t('无效的标签标识'))
  }
  return clean
}

function isValidSingleFileName(fileName: string): boolean {
  if (!fileName || fileName === '.' || fileName === '..') return false
  if (fileName.startsWith('.')) return false
  if (fileName.includes('/') || fileName.includes('\\') || fileName.includes('\0')) return false
  return true
}

function isMarkdownFile(name: string): boolean {
  const lower = name.toLowerCase()
  return lower.endsWith('.md') || lower.endsWith('.markdown')
}

export function resolveTagSharedDir(tagId: string, baseDir?: string): string {
  const cleanId = assertValidTagId(tagId)
  const resolvedBase = resolve(baseDir ?? DEFAULT_TAG_SHARED_ROOT())
  const target = resolve(resolvedBase, cleanId)
  if (!isInsideRoot(resolvedBase, target)) {
    throw new Error(t('无效的标签标识'))
  }
  return target
}

function resolveContainedRealDir(dirPath: string, baseDir?: string): string | null {
  try {
    const resolvedBase = resolve(baseDir ?? DEFAULT_TAG_SHARED_ROOT())
    const realBase = realpathSync(resolvedBase)
    const realDir = realpathSync(dirPath)
    if (!isInsideRoot(realBase, realDir)) {
      return null
    }
    return realDir
  } catch {
    return null
  }
}

export function ensureTagSharedDir(tagId: string, baseDir?: string): string {
  const resolvedBase = resolve(baseDir ?? DEFAULT_TAG_SHARED_ROOT())
  const dirPath = resolveTagSharedDir(tagId, resolvedBase)
  mkdirSync(resolvedBase, { recursive: true })
  try {
    lstatSync(dirPath)
    if (!resolveContainedRealDir(dirPath, resolvedBase)) {
      throw new Error(t('共享文件路径超出允许范围'))
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err
    }
  }
  mkdirSync(dirPath, { recursive: true })
  if (!resolveContainedRealDir(dirPath, resolvedBase)) {
    throw new Error(t('共享文件路径超出允许范围'))
  }
  return dirPath
}

export function listTagSharedFiles(
  tagId: string,
  baseDir?: string
): { dirPath: string; files: TagSharedFileEntry[] } {
  const dirPath = resolveTagSharedDir(tagId, baseDir)
  if (!existsSync(dirPath)) {
    return { dirPath, files: [] }
  }

  const realDir = resolveContainedRealDir(dirPath, baseDir)
  if (!realDir) {
    return { dirPath, files: [] }
  }

  const entries: TagSharedFileEntry[] = []
  let names: string[]
  try {
    names = readdirSync(realDir)
  } catch {
    return { dirPath, files: [] }
  }

  for (const name of names) {
    if (!isValidSingleFileName(name)) continue
    const fullPath = join(realDir, name)
    try {
      const lstat = lstatSync(fullPath)
      const realFile = realpathSync(fullPath)
      if (!isInsideRoot(realDir, realFile)) continue
      const stat = lstat.isSymbolicLink() ? statSync(realFile) : lstat
      if (!stat.isFile()) continue
      entries.push({
        name,
        sizeBytes: stat.size,
        updatedAt: Math.round(stat.mtimeMs),
        isMarkdown: isMarkdownFile(name)
      })
    } catch {
      continue
    }
  }

  entries.sort((a, b) => b.updatedAt - a.updatedAt || a.name.localeCompare(b.name))
  return { dirPath, files: entries }
}

export function readTagSharedFilePreview(
  tagId: string,
  fileName: string,
  options?: { baseDir?: string; maxBytes?: number }
): { ok: true; content: string; truncated: boolean } | { ok: false; error: string } {
  let dirPath: string
  try {
    dirPath = resolveTagSharedDir(tagId, options?.baseDir)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : t('无效的标签标识') }
  }

  if (!isValidSingleFileName(fileName)) {
    return { ok: false, error: t('无效的共享文件名') }
  }
  if (!existsSync(dirPath)) {
    return { ok: false, error: t('共享目录不存在') }
  }

  const fullPath = resolve(dirPath, fileName)
  if (!isInsideRoot(dirPath, fullPath)) {
    return { ok: false, error: t('无效的共享文件名') }
  }

  const realDir = resolveContainedRealDir(dirPath, options?.baseDir)
  if (!realDir) {
    return { ok: false, error: t('共享文件路径超出允许范围') }
  }

  let realFile: string
  try {
    lstatSync(fullPath)
    realFile = realpathSync(fullPath)
  } catch {
    return { ok: false, error: t('共享文件不存在或无法读取') }
  }

  if (!isInsideRoot(realDir, realFile)) {
    return { ok: false, error: t('共享文件路径超出允许范围') }
  }

  const maxBytes = Math.max(1, Math.floor(options?.maxBytes ?? DEFAULT_PREVIEW_MAX_BYTES))
  let fd: number | null = null
  try {
    fd = openSync(realFile, 'r')
    const stat = fstatSync(fd)
    if (!stat.isFile()) {
      return { ok: false, error: t('仅支持预览文件内容') }
    }
    const toRead = Math.min(stat.size, maxBytes)
    const buf = Buffer.alloc(toRead)
    let offset = 0
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, offset)
      if (n <= 0) break
      offset += n
    }
    return {
      ok: true,
      content: buf.subarray(0, offset).toString('utf8'),
      truncated: stat.size > maxBytes
    }
  } catch {
    return { ok: false, error: t('共享文件不存在或无法读取') }
  } finally {
    if (fd !== null) closeSync(fd)
  }
}
