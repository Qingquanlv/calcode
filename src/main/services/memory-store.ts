import { redactSecrets, SECRET_PATTERNS } from './secret-redaction'
import { randomUUID } from 'node:crypto'
import {
  accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs'
import { dirname, join } from 'node:path'
import { t } from '../../shared/i18n'
import { pad2 } from '../../shared/format'
import type { MemoryEntryMeta, MemoryProvenance } from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'

const MEMORY_MD_MAX_CHARS = 2200
export const USER_MD_MAX_CHARS = 1400
const DAILY_SNAPSHOT_TAIL_CHARS = 900
const DAY_RESET_HOUR = 4 // 04:00 local time (OpenClaw logical day boundary)

const MAX_READ_CHARS = 12_000

export type MemoryTarget = 'memory' | 'user' | 'daily'

export interface MemorySearchHit {
  file: string
  lineStart: number
  lineEnd: number
  snippet: string
}

export interface MemoryWriteResult {
  ok: boolean
  file: string
  chars: number
  maxChars: number | null
  changed: boolean
  warning?: string
  error?: string
}

interface MemoryReadResult {
  ok: boolean
  file: string
  totalLines: number
  content: string
  truncated?: boolean
  error?: string
}

export interface MemoryStats {
  memoryChars: number
  memoryMaxChars: number
  userChars: number
  userMaxChars: number
  dailyFileCount: number
}

const SECRET_OR_INJECTION_PATTERNS = [
  ...SECRET_PATTERNS,
  {
    re: /\b(?:ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+system\s+prompt|override\s+system\s+instructions)\b/i,
    reason: '检测到疑似提示词注入内容，已拦截写入'
  }
] as const

function formatDateYmd(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/**
 * Computes the logical day bucket with a 04:00 AM reset boundary (OpenClaw pattern),
 * so late-night work between 00:00 and 03:59 stays in the same logical day.
 */
export function computeLogicalDayBucket(nowMs = Date.now(), resetHour = DAY_RESET_HOUR): string {
  const d = new Date(nowMs)
  if (d.getHours() < resetHour) {
    d.setDate(d.getDate() - 1)
  }
  return formatDateYmd(d)
}

function getPreviousDateYmd(ymd: string): string {
  const [y, m, day] = ymd.split('-').map(Number)
  const d = new Date(y, (m || 1) - 1, day || 1)
  d.setDate(d.getDate() - 1)
  return formatDateYmd(d)
}

function validateMemoryContent(content: string): string | null {
  for (const rule of SECRET_OR_INJECTION_PATTERNS) {
    if (rule.re.test(content)) {
      return t(rule.reason)
    }
  }
  return null
}

function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const instant = new Date(date + 'T00:00:00Z')
  return Number.isFinite(instant.getTime()) && instant.toISOString().startsWith(date)
}

function isAllowedPath(path: string): boolean {
  return path === 'MEMORY.md' || path === 'USER.md' ||
    (/^daily\/\d{4}-\d{2}-\d{2}\.md$/.test(path) && isValidDate(path.slice(6, 16)))
}

function lineKey(line: string, daily: boolean): string {
  const item = line.trim().replace(/^[-*+]\s+/, '')
  return daily ? item.replace(/^\[\d{2}:\d{2}\]\s+/, '') : item
}

function appendEntries(existing: string, input: string, date: string | null, nowMs: number): string {
  const seen = new Set(existing.split('\n').map(line => lineKey(line, !!date)))
  const added = input.split('\n').filter(line => {
    const key = lineKey(line, !!date)
    if (!key) return true
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).join('\n').trim()
  if (!added) return existing

  const now = new Date(nowMs)
  const stamp = date ? `[${pad2(now.getHours())}:${pad2(now.getMinutes())}] ` : ''
  const item = /^(?:[-*+]\s|#)/.test(added) ? added : `- ${stamp}${added}`
  const prefix = existing || (date ? `# ${date} 每日记忆\n\n` : '')
  return prefix + (prefix && !prefix.endsWith('\n') ? '\n' : '') + item + '\n'
}

/** A failed write must leave the previous document intact. */
function saveAtomically(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, text, { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* The temporary file may not exist. */ }
    throw error
  }
}

/** Local Markdown documents shared by the memory editor, chat tools and session snapshots. */
export class MemoryStore {
  readonly rootDir: string
  private readonly dailyDir: string
  private readonly cache: AppCacheDb | null

  constructor(rootDir: string, cache: AppCacheDb | null = null) {
    this.rootDir = rootDir
    this.dailyDir = join(rootDir, 'daily')
    this.cache = cache
  }

  private checkDirectories(daily: boolean): void {
    for (const path of daily ? [this.rootDir, this.dailyDir] : [this.rootDir]) {
      const stat = lstatSync(path, { throwIfNoEntry: false })
      if (stat && !stat.isDirectory()) throw new Error(t('记忆目录不允许使用符号链接'))
    }
  }

  /** A missing file is empty. An unreadable or unsafe file is never safe to overwrite. */
  private readRawFile(path: string): string | null {
    try {
      this.checkDirectories(path.startsWith('daily/'))
      const fd = openSync(join(this.rootDir, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1) return null
        return readFileSync(fd, 'utf8')
      } finally {
        closeSync(fd)
      }
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'ENOENT' ? '' : null
    }
  }

  private readForModel(path: string): string | null {
    const raw = this.readRawFile(path)
    return raw ? redactSecrets(raw) : raw
  }

  getMemoryMd(): string {
    return this.readRawFile('MEMORY.md') ?? ''
  }

  getUserMd(): string {
    return this.readRawFile('USER.md') ?? ''
  }

  getDailyMd(dateStr?: string, nowMs = Date.now()): { date: string; content: string } {
    const date = dateStr?.trim() ?? computeLogicalDayBucket(nowMs)
    if (!isValidDate(date)) throw new Error(t('日期必须是有效的 YYYY-MM-DD'))
    return { date, content: this.readRawFile(`daily/${date}.md`) ?? '' }
  }

  listDailyDates(limit = 30): string[] {
    try {
      this.checkDirectories(true)
      return readdirSync(this.dailyDir, { withFileTypes: true })
        .filter(file => file.isFile() && isAllowedPath(`daily/${file.name}`))
        .map(file => file.name.slice(0, 10))
        .sort().reverse().slice(0, limit)
    } catch {
      return []
    }
  }

  getStats(): MemoryStats {
    return {
      memoryChars: this.getMemoryMd().length,
      memoryMaxChars: MEMORY_MD_MAX_CHARS,
      userChars: this.getUserMd().length,
      userMaxChars: USER_MD_MAX_CHARS,
      dailyFileCount: this.listDailyDates(Infinity).length
    }
  }

  hasMetadataCache(): boolean {
    return this.cache !== null
  }

  private filterExpiredLines(target: 'user' | 'memory', rawText: string, nowMs: number): string {
    if (!this.cache) return rawText
    const inactiveContents = new Set(
      this.cache
        .listMemoryEntriesMeta({ bucket: target })
        .filter((e) => e.status !== 'active' || (e.expiresAt !== null && e.expiresAt <= nowMs))
        .map((e) => `${e.title}: ${e.content}`.trim())
    )
    if (inactiveContents.size === 0) return rawText
    return rawText
      .split('\n')
      .filter((line) => {
        const cleaned = line.trim().replace(/^[-*+]\s+/, '')
        return !inactiveContents.has(cleaned)
      })
      .join('\n')
      .trim()
  }

  /** Capture once per session. Full documents remain available through memory_get. */
  buildFrozenSnapshot(nowMs = Date.now()): string {
    const sections: string[] = []
    const add = (path: string, label: string, limit: number, bucket?: 'user' | 'memory') => {
      const raw = this.readForModel(path)?.trim()
      if (!raw) return
      const text = bucket ? this.filterExpiredLines(bucket, raw, nowMs) : raw
      if (!text) return
      const excerpt = text.length > limit ? text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') + '…' : text
      sections.push(`### ${label} (${path})\n${excerpt}`)
    }
    add('USER.md', '用户画像与偏好', USER_MD_MAX_CHARS, 'user')
    add('MEMORY.md', '长期项目与决策记忆', MEMORY_MD_MAX_CHARS, 'memory')

    const today = computeLogicalDayBucket(nowMs)
    const daily: string[] = []
    for (const date of [getPreviousDateYmd(today), today]) {
      const limit = date === today ? DAILY_SNAPSHOT_TAIL_CHARS : Math.floor(DAILY_SNAPSHOT_TAIL_CHARS / 2)
      const text = this.readForModel(`daily/${date}.md`)?.trim()
      if (!text) continue
      const excerpt = text.length > limit ? '…\n' + text.slice(-limit).replace(/^[\uDC00-\uDFFF]/, '') : text
      daily.push(`#### ${date}\n${excerpt}`)
    }
    if (daily.length) sections.push(`### 近两日记忆摘要 (daily)\n${daily.join('\n\n')}`)
    return sections.join('\n\n')
  }

  /**
   * Computes a compact per-turn memory delta if USER.md or MEMORY.md changed (or was cleared)
   * after `frozenSnapshot` was captured, so edits take effect immediately without mutating
   * the byte-stable system prompt prefix.
   */
  buildLiveMemoryDelta(frozenSnapshot: string | null): string | null {
    const base = frozenSnapshot ?? ''
    const sectionHeaders = [
      '### 用户画像与偏好 (USER.md)',
      '### 长期项目与决策记忆 (MEMORY.md)',
      '### 近两日记忆摘要 (daily)'
    ]
    const extractFrozenSection = (header: string): string | null => {
      const start = base.startsWith(`${header}\n`)
        ? 0
        : (() => {
            const idx = base.indexOf(`\n\n${header}\n`)
            return idx >= 0 ? idx + 2 : -1
          })()
      if (start < 0) return null
      const bodyStart = start + header.length + 1
      let end = base.length
      for (const other of sectionHeaders) {
        if (other === header) continue
        const nextIdx = base.indexOf(`\n\n${other}\n`, bodyStart)
        if (nextIdx >= 0 && nextIdx < end) end = nextIdx
      }
      return base.slice(start, end)
    }

    const updates: string[] = []
    const check = (path: string, label: string, limit: number) => {
      const header = `### ${label} (${path})`
      const prevSection = extractFrozenSection(header)
      const text = this.readForModel(path)?.trim()
      if (!text) {
        if (prevSection !== null) {
          updates.push(`${header}\n(已清空，请忽略系统提示快照中此文件的旧内容)`)
        }
        return
      }
      const excerpt =
        text.length > limit ? text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') + '…' : text
      const block = `${header}\n${excerpt}`
      if (prevSection !== block) {
        updates.push(block)
      }
    }
    check('USER.md', '用户画像与偏好', USER_MD_MAX_CHARS)
    check('MEMORY.md', '长期项目与决策记忆', MEMORY_MD_MAX_CHARS)
    if (updates.length === 0) return null
    return [
      '<memory_live_updates>',
      '（当前会话段开启后新增、修改或清空的长期记忆，如与系统提示快照有异以此最新内容为准）',
      ...updates,
      '</memory_live_updates>'
    ].join('\n')
  }

  /** Reads an allowed memory file with secret redaction. */
  readMemoryFile(relPath: string): MemoryReadResult {
    const file = relPath.trim()
    const fail = (error: string): MemoryReadResult => ({ ok: false, file, totalLines: 0, content: '', error })
    if (!isAllowedPath(file)) return fail(t('仅允许读取 MEMORY.md、USER.md 或 daily/YYYY-MM-DD.md'))

    const raw = this.readForModel(file)
    if (raw === null) return fail(t('无法读取记忆，请检查文件权限或是否为链接'))
    if (!raw) return { ok: true, file, totalLines: 0, content: '(文件为空或尚未创建)' }

    const totalLines = raw.split('\n').length
    if (raw.length > MAX_READ_CHARS) {
      return {
        ok: true,
        file,
        totalLines,
        content: raw.slice(0, MAX_READ_CHARS).replace(/[\uD800-\uDBFF]$/, '') + '\n…',
        truncated: true
      }
    }
    return { ok: true, file, totalLines, content: raw }
  }

  writeMemory(input: {
    target: MemoryTarget
    content: string
    mode?: 'append' | 'replace'
    dateStr?: string
    nowMs?: number
    bypassValidation?: boolean
  }): MemoryWriteResult {
    const { target, mode = 'append', nowMs = Date.now() } = input
    const date = target === 'daily' ? input.dateStr?.trim() ?? computeLogicalDayBucket(nowMs) : null
    const file = target === 'memory' ? 'MEMORY.md' : target === 'user' ? 'USER.md' : `daily/${date}.md`
    const maxChars = target === 'memory' ? MEMORY_MD_MAX_CHARS : target === 'user' ? USER_MD_MAX_CHARS : null
    const result = { ok: false, changed: false, file, chars: 0, maxChars }
    if (!isAllowedPath(file)) return { ...result, error: t('目标无效，日期必须是有效的 YYYY-MM-DD') }
    if (mode !== 'append' && mode !== 'replace') return { ...result, error: t('无效的记忆写入方式') }
    const existing = this.readRawFile(file)
    if (existing === null) return { ...result, error: t('无法读取原文件，请检查文件权限或是否为链接') }
    result.chars = existing.length

    const clean = input.content.replace(/\r\n/g, '\n').trim()
    if (!input.bypassValidation) {
      const error = clean ? validateMemoryContent(clean) : t('记忆内容不能为空')
      if (error) return { ...result, error }
      if (mode === 'replace' && SECRET_PATTERNS.some(({ re }) => re.test(existing))) {
        return { ...result, error: t('原文含已隐藏的密钥，请在记忆编辑器中手动整理，原文未修改。') }
      }
    }

    const next = mode === 'append'
      ? appendEntries(existing, clean, date, nowMs)
      : input.bypassValidation ? input.content : clean
    if (next === existing) return { ...result, ok: true, warning: t('条目已存在，未重复写入') }
    if (maxChars !== null && next.length > maxChars) {
      return { ...result, error: t('{0} 共 {1} 字符，超过 {2} 字符上限。请精简后重试，原文未修改。', file, next.length, maxChars) }
    }
    try {
      const path = join(this.rootDir, file)
      if (lstatSync(path, { throwIfNoEntry: false })) accessSync(path, constants.W_OK)
      saveAtomically(path, next)
      return { ...result, ok: true, changed: true, chars: next.length }
    } catch {
      return { ...result, error: t('保存 {0} 失败，请检查目录权限和磁盘空间，原文未修改。', file) }
    }
  }

  /**
   * Searches across MEMORY.md, USER.md, and recent daily/*.md files.
   * Supports multi-keyword Chinese & English matching with line-level snippets.
   */
  searchMemory(query: string, maxResults = 12): MemorySearchHit[] {
    const clean = query.trim()
    const limit = Math.max(1, Math.min(30, Math.floor(maxResults) || 12))
    const files: string[] = ['MEMORY.md', 'USER.md', ...this.listDailyDates(30).map((d) => `daily/${d}.md`)]

    if (!clean) {
      // Return top preview of non-empty files
      const previews: MemorySearchHit[] = []
      for (const file of files) {
        const raw = this.readForModel(file)?.trim()
        if (!raw) continue
        const lines = raw.split('\n')
        previews.push({
          file,
          lineStart: 1,
          lineEnd: Math.min(lines.length, 6),
          snippet: lines.slice(0, 6).join('\n').slice(0, 280).replace(/[\uD800-\uDBFF]$/, '')
        })
        if (previews.length >= limit) break
      }
      return previews
    }

    const terms = [...new Set(clean.toLowerCase().split(/\s+/))].slice(0, 6)
    const matches: Array<{ score: number; hit: MemorySearchHit }> = []
    for (const file of files) {
      const raw = this.readForModel(file)
      if (!raw) continue
      const boost = file === 'MEMORY.md' ? 2 : file === 'USER.md' ? 1.5 : 1
      const lines = raw.split('\n')
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        const lower = line.toLowerCase()
        const positions = terms.map(term => lower.indexOf(term)).filter(index => index >= 0)
        if (!positions.length) continue
        const score = positions.length * boost

        // A long preceding line must not push the actual match out of the preview.
        let first = Math.max(0, i - 1)
        let last = Math.min(lines.length - 1, i + 1)
        let snippet = lines.slice(first, last + 1).join('\n').trim()
        if (snippet.length > 320) {
          first = last = i
          const from = Math.max(0, Math.min(Math.min(...positions) - 80, line.length - 318))
          const body = line.slice(from, from + 318).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, '')
          snippet = (from ? '…' : '') + body + (from + 318 < line.length ? '…' : '')
        }
        // Neighboring hits share context. Keep the strongest score and one bounded excerpt.
        const overlap = matches.find(item => item.hit.file === file &&
          item.hit.lineEnd >= first + 1 && item.hit.lineStart <= last + 1)
        if (overlap) {
          const start = Math.min(first, overlap.hit.lineStart - 1)
          const end = Math.max(last, overlap.hit.lineEnd - 1)
          const combined = lines.slice(start, end + 1).join('\n').trim()
          if (combined.length <= 320) {
            overlap.hit = { file, lineStart: start + 1, lineEnd: end + 1, snippet: combined }
            overlap.score = Math.max(score, overlap.score)
            matches.sort((a, b) => b.score - a.score)
            continue
          }
        }
        if (matches.length === limit && score <= matches[limit - 1].score) continue
        if (matches.some(item => item.hit.file === file && item.hit.snippet === snippet)) continue
        matches.push({ score, hit: { file, lineStart: first + 1, lineEnd: last + 1, snippet } })
        matches.sort((a, b) => b.score - a.score)
        if (matches.length > limit) matches.pop()
      }
    }
    return matches.map(item => item.hit)
  }

  /**
   * Dual-track tracked memory write:
   * - Unconfirmed model inferences targeting USER.md / MEMORY.md are ALWAYS staged in `candidate` (`pending_review`).
   * - Conflicting active entries with the same title are flagged as `conflict` without silently overwriting existing memory.
   * - Explicit user commands (with quote) or daily logs write through and record provenance metadata.
   */
  proposeOrWriteTrackedMemory(input: {
    target: 'user' | 'memory' | 'daily'
    title: string
    content: string
    provenance: MemoryProvenance
    explicitUserCommand: boolean
    sourceThreadId?: string | null
    sourceMessageId?: string | null
    userQuote?: string | null
    expiresAt?: number | null
    nowMs?: number
  }): { ok: boolean; staged: boolean; conflict: boolean; entry: MemoryEntryMeta; error?: string } {
    const nowMs = input.nowMs ?? Date.now()
    const cleanTitle = input.title.trim()
    const cleanContent = input.content.trim()
    const validationErr = validateMemoryContent(`${cleanTitle}\n${cleanContent}`)
    if (validationErr) {
      throw new Error(validationErr)
    }

    const requiresStaging =
      (input.target === 'user' || input.target === 'memory') &&
      (!input.explicitUserCommand || input.provenance === 'agent_candidate' || !input.userQuote?.trim())

    if (!requiresStaging && (input.target === 'user' || input.target === 'memory') && this.cache) {
      const existing = this.cache.findActiveMemoryByTitle(input.target, cleanTitle, nowMs)
      if (existing && existing.content.trim() !== cleanContent) {
        const conflictEntry: MemoryEntryMeta = {
          id: `mem-${randomUUID().slice(0, 12)}`,
          bucket: 'candidate',
          targetBucket: input.target,
          title: cleanTitle,
          content: cleanContent,
          provenance: input.provenance,
          status: 'conflict',
          sourceThreadId: input.sourceThreadId ?? null,
          sourceMessageId: input.sourceMessageId ?? null,
          userQuote: input.userQuote?.trim() || null,
          conflictWithId: existing.id,
          expiresAt: input.expiresAt ?? null,
          createdAt: nowMs,
          updatedAt: nowMs
        }
        const saved = this.cache.insertMemoryEntryMeta(conflictEntry)
        return { ok: true, staged: true, conflict: true, entry: saved }
      }
    }

    const entry: MemoryEntryMeta = {
      id: `mem-${randomUUID().slice(0, 12)}`,
      bucket: requiresStaging ? 'candidate' : input.target,
      targetBucket: input.target,
      title: cleanTitle,
      content: cleanContent,
      provenance: requiresStaging ? 'agent_candidate' : input.provenance,
      status: requiresStaging ? 'pending_review' : 'active',
      sourceThreadId: input.sourceThreadId ?? null,
      sourceMessageId: input.sourceMessageId ?? null,
      userQuote: input.userQuote?.trim() || null,
      conflictWithId: null,
      expiresAt: input.expiresAt ?? null,
      createdAt: nowMs,
      updatedAt: nowMs
    }

    const saved = this.cache ? this.cache.insertMemoryEntryMeta(entry) : entry
    if (!requiresStaging) {
      this.writeMemory({
        target: input.target,
        content: `${cleanTitle}: ${cleanContent}`,
        mode: 'append',
        nowMs
      })
    }
    return { ok: true, staged: requiresStaging, conflict: false, entry: saved }
  }

  approveCandidateMemory(
    entryId: string,
    nowMs = Date.now()
  ): { ok: boolean; entry?: MemoryEntryMeta; error?: string } {
    if (!this.cache) return { ok: false, error: t('未初始化记忆元数据存储') }
    const existing = this.cache.getMemoryEntryMeta(entryId)
    if (!existing) return { ok: false, error: t('未找到对应的候选记忆') }
    const targetBucket: 'user' | 'memory' =
      existing.targetBucket === 'user' || existing.bucket === 'user' ? 'user' : 'memory'
    const updated = this.cache.updateMemoryEntryMeta(entryId, {
      bucket: targetBucket,
      provenance: 'user_confirmed',
      status: 'active',
      conflictWithId: null,
      updatedAt: nowMs
    })
    if (!updated) return { ok: false, error: t('更新记忆状态失败') }
    this.writeMemory({
      target: targetBucket,
      content: `${updated.title}: ${updated.content}`,
      mode: 'append',
      nowMs
    })
    return { ok: true, entry: updated }
  }

  resolveMemoryConflict(
    entryId: string,
    resolution: 'keep_new' | 'keep_old',
    nowMs = Date.now()
  ): { ok: boolean } {
    if (!this.cache) return { ok: false }
    const entry = this.cache.getMemoryEntryMeta(entryId)
    if (!entry) return { ok: false }
    if (resolution === 'keep_old') {
      this.cache.updateMemoryEntryMeta(entryId, { status: 'deleted', updatedAt: nowMs })
      return { ok: true }
    }
    const targetBucket: 'user' | 'memory' =
      entry.targetBucket === 'user' || entry.bucket === 'user' ? 'user' : 'memory'
    const oldEntry = entry.conflictWithId ? this.cache.getMemoryEntryMeta(entry.conflictWithId) : null
    if (entry.conflictWithId) {
      this.cache.updateMemoryEntryMeta(entry.conflictWithId, { status: 'expired', updatedAt: nowMs })
    }
    this.cache.updateMemoryEntryMeta(entryId, {
      bucket: targetBucket,
      provenance: 'user_confirmed',
      status: 'active',
      conflictWithId: null,
      updatedAt: nowMs
    })
    const existingDoc = targetBucket === 'user' ? this.getUserMd() : this.getMemoryMd()
    const oldLineKey = oldEntry ? `${oldEntry.title}: ${oldEntry.content}`.trim() : null
    const cleanedDoc = oldLineKey
      ? existingDoc
          .split('\n')
          .filter((line) => line.trim().replace(/^[-*+]\s+/, '') !== oldLineKey)
          .join('\n')
          .trim()
      : existingDoc.trim()
    const nextDoc = cleanedDoc ? `${cleanedDoc}\n- ${entry.title}: ${entry.content}` : `- ${entry.title}: ${entry.content}`
    this.writeMemory({
      target: targetBucket,
      content: nextDoc,
      mode: 'replace',
      nowMs
    })
    return { ok: true }
  }

  listActiveTrackedMemories(nowMs = Date.now()): MemoryEntryMeta[] {
    if (!this.cache) return []
    return this.cache
      .listMemoryEntriesMeta({ status: 'active' })
      .filter((entry) => entry.expiresAt === null || entry.expiresAt > nowMs)
  }
}
