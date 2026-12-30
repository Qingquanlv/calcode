import { linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { executeCalCodeTool, type ToolExecutionContext } from '../src/main/services/calcode-tools'
import { redactSecrets } from '../src/main/services/secret-redaction'
import { MemoryStore, USER_MD_MAX_CHARS } from '../src/main/services/memory-store'
import { getLanguagePreference, setLanguagePreference } from '../src/shared/i18n'

const nowMs = new Date(2026, 11, 20, 2, 30).getTime()
let dir: string
let store: MemoryStore

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'calcode-memory-'))
  store = new MemoryStore(join(dir, 'memory'))
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function tool(name: string, args: Record<string, unknown>) {
  return executeCalCodeTool(name, args, { memoryStore: store, nowMs } as ToolExecutionContext)
}

describe('local Markdown memory', () => {
  it('localizes editor errors without rewriting Markdown or exposing rejected text', ({ onTestFinished }) => {
    const original = getLanguagePreference()
    onTestFinished(() => setLanguagePreference(original))
    const save = (content: string) => store.writeMemory({
      target: 'user', content, mode: 'replace', bypassValidation: true
    })
    const note = '已完成 {0} $&'
    const long = '文'.repeat(USER_MD_MAX_CHARS + 1)
    expect(save(note).ok).toBe(true)
    setLanguagePreference('en')
    expect(save(long).error).toContain(`USER.md contains ${long.length} characters`)
    const rejected = store.writeMemory({ target: 'memory', content: 'Bearer ' + 'a'.repeat(32) })
    expect(rejected.error).toContain('Possible bearer token')
    expect(rejected.error).not.toContain('aaaa')
    setLanguagePreference('zh-CN')
    expect(save(long).error).toContain(`USER.md 共 ${long.length} 字符`)
    expect(store.getUserMd()).toBe(note)
  })

  it.each(['user', 'memory', 'daily'] as const)('deduplicates plain, formatted and repeated %s entries', target => {
    const save = (content: string, time = nowMs) => store.writeMemory({ target, content, nowMs: time })
    const first = save('用中文汇报\n- 用中文汇报')
    expect(first).toMatchObject({ ok: true, changed: true })
    expect(save('用中文汇报', nowMs + 60_000)).toMatchObject({ ok: true, changed: false })
    expect(save('- 用中文汇报')).toMatchObject({ ok: true, changed: false })
    expect(save('用中文汇报\n新增约定')).toMatchObject({ ok: true, changed: true })
    const saved = readFileSync(join(store.rootDir, first.file), 'utf8')
    expect(saved.match(/用中文汇报/g)).toHaveLength(1)
    expect(saved).toContain('新增约定')
    if (target === 'daily') expect(first.file).toBe('daily/2026-12-19.md')
  })

  it('refuses oversized replacements without truncation, allowing a manual clear and exact-limit saves', () => {
    const save = (content: string) => store.writeMemory({
      target: 'user', content, bypassValidation: true, mode: 'replace'
    })
    const exact = '中'.repeat(USER_MD_MAX_CHARS)
    expect(save(exact).ok).toBe(true)
    expect(save(exact + '超')).toMatchObject({ ok: false, error: expect.stringContaining(String(USER_MD_MAX_CHARS)) })
    expect(store.getUserMd()).toBe(exact)
    expect(save('').ok).toBe(true)
    expect(store.getUserMd()).toBe('')
  })

  it('rejects malformed tool calls without clearing history or redirecting an invalid date to today', async () => {
    store.writeMemory({ target: 'memory', content: '原有记录' })
    for (const args of [
      { target: 'memory', mode: 'replace' },
      { target: 'memory', mode: 'replace', content: '  ' },
      { target: 'memory', mode: 'other', content: '新增' },
      { target: 'daily', dateStr: '2026-02-29', content: '新增' },
      { target: 'daily', dateStr: 'not-a-date', content: '新增' }
    ]) expect((await tool('memory_write', args)).ok).toBe(false)
    expect(store.getMemoryMd()).toContain('原有记录')
    expect(store.getDailyMd(undefined, nowMs).content).toBe('')
  })

  it('keeps memory paths and symlinked files inside the store boundary', () => {
    const outside = join(dir, 'outside.md')
    writeFileSync(outside, 'private')
    mkdirSync(store.rootDir)
    symlinkSync(outside, join(store.rootDir, 'USER.md'))
    linkSync(outside, join(store.rootDir, 'MEMORY.md'))
    symlinkSync(dir, join(store.rootDir, 'daily'))
    writeFileSync(join(dir, '2026-12-19.md'), 'private')
    for (const path of ['USER.md', 'MEMORY.md', 'daily/2026-12-19.md', '/USER.md', 'daily/../MEMORY.md']) {
      expect(store.readMemoryFile(path).ok).toBe(false)
    }
    for (const target of ['user', 'memory', 'daily'] as const) {
      expect(store.writeMemory({ target, content: '替换', mode: 'replace', nowMs }).ok).toBe(false)
    }
    expect(store.searchMemory('private')).toEqual([])
    expect(store.buildFrozenSnapshot(nowMs)).not.toContain('private')
    expect(readFileSync(outside, 'utf8')).toBe('private')
  })

  it('preserves manually formatted text when appending and restricts file access', () => {
    const content = '    缩进文本\n\n'
    store.writeMemory({ target: 'memory', content, bypassValidation: true, mode: 'replace' })
    store.writeMemory({ target: 'memory', content: '新增' })
    expect(store.getMemoryMd()).toBe(content + '- 新增\n')
    if (process.platform !== 'win32') {
      expect(statSync(join(store.rootDir, 'MEMORY.md')).mode & 0o077).toBe(0)
    }
  })

  it('keeps original editor content but hides credentials on every model-facing read', async () => {
    const original = [
      '项目约定', 'sk-' + 'a'.repeat(32), 'Bearer ' + 'x'.repeat(32),
      '-----BEGIN ' + 'RSA PRIVATE KEY-----', 'private-segment', '-----END RSA PRIVATE KEY-----',
      '另一条约定'
    ].join('\n')
    store.writeMemory({ target: 'memory', mode: 'replace', content: original, bypassValidation: true })
    expect(store.getMemoryMd()).toBe(original)
    for (const text of [
      redactSecrets(original), store.buildFrozenSnapshot(nowMs),
      JSON.stringify(await tool('memory_get', { path: 'MEMORY.md' })),
      JSON.stringify(store.searchMemory('项目约定')), JSON.stringify(store.searchMemory(''))
    ]) {
      expect(text).not.toMatch(/aaaaaa|xxxxxx|private-segment|PRIVATE KEY/)
      expect(text).toContain('项目约定')
    }
    expect(store.searchMemory('private-segment')).toEqual([])
    expect(store.readMemoryFile('MEMORY.md').content).toContain('另一条约定')
    expect((await tool('memory_write', { target: 'memory', mode: 'replace', content: '覆盖' })).ok).toBe(false)
    expect(store.getMemoryMd()).toBe(original)
  })

  it('reads allowed memory files with secret redaction, truncates oversized daily logs safely, and keeps recent tail in snapshots', async () => {
    const content = '开头\n' + '🙂'.repeat(6500) + '检索目标\n结尾'
    const { file } = store.writeMemory({ target: 'daily', content, mode: 'replace', nowMs, bypassValidation: true })
    const res = await tool('memory_get', { path: file })
    expect(res.ok).toBe(true)
    const result = res.result as { content: string; truncated?: boolean; totalLines: number }
    expect(result.truncated).toBe(true)
    expect(result.totalLines).toBe(3)
    expect(result.content).not.toMatch(/[\uD800-\uDFFF]/u)
    expect(store.searchMemory('检索目标')[0]?.snippet).toContain('检索目标')
    const snapshot = store.buildFrozenSnapshot(nowMs)
    expect(snapshot).toContain('结尾')
    expect(snapshot).not.toContain('开头')
    expect((await tool('memory_get', { path: '../secret.txt' })).ok).toBe(false)
  })
})
