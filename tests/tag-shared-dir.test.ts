import { existsSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_TAG_SHARED_ROOT,
  ensureTagSharedDir,
  listTagSharedFiles,
  readTagSharedFilePreview,
  resolveTagSharedDir
} from '../src/main/services/tag-shared-dir'

const tempDirs: string[] = []

function makeTempBase(): string {
  const dir = mkdtempSync(join(tmpdir(), 'calcode-tag-shared-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('tag-shared-dir service', () => {
  it('resolves default root under ~/.calcode/shared and creates tag dir idempotently', () => {
    expect(DEFAULT_TAG_SHARED_ROOT()).toMatch(/\.calcode[/\\]shared$/)

    const baseDir = makeTempBase()
    const resolved = resolveTagSharedDir('tag-payments', baseDir)
    expect(resolved).toBe(join(baseDir, 'tag-payments'))
    expect(existsSync(resolved)).toBe(false)

    const created1 = ensureTagSharedDir('tag-payments', baseDir)
    const created2 = ensureTagSharedDir('tag-payments', baseDir)
    expect(created1).toBe(resolved)
    expect(created2).toBe(resolved)
    expect(existsSync(created1)).toBe(true)
  })

  it('lists non-hidden files sorted by updatedAt DESC without auto-creating missing dir', () => {
    const baseDir = makeTempBase()
    const empty = listTagSharedFiles('tag-missing', baseDir)
    expect(empty.files).toEqual([])
    expect(existsSync(empty.dirPath)).toBe(false)

    const dir = ensureTagSharedDir('tag-1', baseDir)
    const older = join(dir, 'draft.txt')
    const newer = join(dir, 'plan.md')
    const hidden = join(dir, '.secret.md')
    writeFileSync(older, 'old', 'utf8')
    writeFileSync(newer, '# Plan\nhello', 'utf8')
    writeFileSync(hidden, 'hidden', 'utf8')
    utimesSync(older, new Date(1_700_000_000_000), new Date(1_700_000_000_000))
    utimesSync(newer, new Date(1_700_000_100_000), new Date(1_700_000_100_000))

    const listed = listTagSharedFiles('tag-1', baseDir)
    expect(listed.dirPath).toBe(dir)
    expect(listed.files.map((f) => ({ name: f.name, isMarkdown: f.isMarkdown }))).toEqual([
      { name: 'plan.md', isMarkdown: true },
      { name: 'draft.txt', isMarkdown: false }
    ])
  })

  it('reads UTF-8 preview and truncates cleanly when exceeding maxBytes', () => {
    const baseDir = makeTempBase()
    const dir = ensureTagSharedDir('tag-2', baseDir)
    writeFileSync(join(dir, 'plan.md'), 'hello world', 'utf8')
    writeFileSync(join(dir, 'large.md'), 'a'.repeat(200), 'utf8')

    const small = readTagSharedFilePreview('tag-2', 'plan.md', { baseDir, maxBytes: 100 })
    expect(small).toEqual({ ok: true, content: 'hello world', truncated: false })

    const large = readTagSharedFilePreview('tag-2', 'large.md', { baseDir, maxBytes: 50 })
    expect(large.ok).toBe(true)
    if (large.ok) {
      expect(large.truncated).toBe(true)
      expect(large.content.length).toBe(50)
    }
  })

  it('fails closed on path traversal, invalid tagId/fileName, and escaping symlinks', () => {
    const baseDir = makeTempBase()
    for (const badTag of ['', '.', '..', '../evil', 'a/b', 'a\\b', 'tag with spaces']) {
      expect(() => resolveTagSharedDir(badTag, baseDir)).toThrow()
    }

    const dir = ensureTagSharedDir('tag-safe', baseDir)
    const outsideFile = join(baseDir, 'outside-secret.md')
    writeFileSync(outsideFile, 'TOP_SECRET', 'utf8')
    symlinkSync(outsideFile, join(dir, 'escape.md'))

    for (const badFile of ['', '.', '..', '../outside-secret.md', 'sub/plan.md', '.hidden.md', 'escape.md']) {
      const res = readTagSharedFilePreview('tag-safe', badFile, { baseDir })
      expect(res.ok).toBe(false)
    }

    // Escaping symlink must also not leak via listing
    const listed = listTagSharedFiles('tag-safe', baseDir)
    expect(listed.files.map((f) => f.name)).not.toContain('escape.md')
  })

  it('rejects directory-level symlink at <baseDir>/<tagId> pointing outside baseDir', () => {
    const baseDir = makeTempBase()
    const outsideDir = makeTempBase()
    writeFileSync(join(outsideDir, 'secret.md'), 'OUTSIDE_SECRET', 'utf8')
    symlinkSync(outsideDir, join(baseDir, 'tag-escape'))

    expect(() => ensureTagSharedDir('tag-escape', baseDir)).toThrow()
    expect(listTagSharedFiles('tag-escape', baseDir).files).toEqual([])
    const readRes = readTagSharedFilePreview('tag-escape', 'secret.md', { baseDir })
    expect(readRes.ok).toBe(false)
  })
})
