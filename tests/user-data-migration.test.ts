import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { migrateLegacyUserData } from '../src/main/services/user-data-migration'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, cpSync: vi.fn(fs.cpSync) }
})

describe('first launch user data migration', () => {
  let root: string
  let legacy: string
  let current: string
  let source: DatabaseSync
  const db = 'app-cache.sqlite'
  const key = '.local-secret.key'

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'calcode-migration-'))
    legacy = join(root, 'old')
    current = join(root, 'current')
    mkdirSync(legacy)
    mkdirSync(current)
    source = new DatabaseSync(join(legacy, db))
    source.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE prefs (value TEXT);
      INSERT INTO prefs (rowid, value) VALUES (42, 'committed');
    `)
    writeFileSync(join(legacy, key), 'ab'.repeat(32), { mode: 0o600 })
  })

  afterEach(() => {
    source.close()
    rmSync(root, { force: true, recursive: true })
  })

  it('does not initialize a database for a fresh installation', async () => {
    if (process.platform !== 'win32') chmodSync(current, 0o755)
    await migrateLegacyUserData(join(root, 'missing'), current)
    if (process.platform !== 'win32') expect(statSync(current).mode & 0o777).toBe(0o700)
    expect(readdirSync(current)).toEqual([])
  })

  it('includes committed WAL pages and merges missing files without replacing local data or locks', async () => {
    expect(existsSync(join(legacy, db + '-wal'))).toBe(true)
    source.exec("BEGIN; INSERT INTO prefs VALUES ('uncommitted')")
    writeFileSync(join(legacy, 'SingletonCookie'), 'old')
    writeFileSync(join(current, 'SingletonLock'), 'in use')
    for (const dir of [legacy, current]) mkdirSync(join(dir, 'memory'))
    writeFileSync(join(legacy, 'memory', 'USER.md'), 'old')
    writeFileSync(join(legacy, 'memory', 'MEMORY.md'), 'import')
    writeFileSync(join(current, 'memory', 'USER.md'), 'current')
    await migrateLegacyUserData(legacy, current)
    expect(readdirSync(current).sort()).toEqual([key, 'SingletonLock', db, 'memory'])
    if (process.platform !== 'win32') expect(statSync(join(current, db)).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(current, key))).toEqual(readFileSync(join(legacy, key)))
    expect(readFileSync(join(current, 'SingletonLock'), 'utf8')).toBe('in use')
    expect(readFileSync(join(current, 'memory', 'USER.md'), 'utf8')).toBe('current')
    expect(readFileSync(join(current, 'memory', 'MEMORY.md'), 'utf8')).toBe('import')
    const migrated = new DatabaseSync(join(current, db), { readOnly: true })
    try {
      expect(migrated.prepare('SELECT rowid, value FROM prefs').all()).toEqual([{ rowid: 42, value: 'committed' }])
    } finally {
      migrated.close()
    }
  })

  it('leaves no destination database on copy failure and retries on the next launch', async () => {
    vi.mocked(cpSync).mockImplementationOnce(() => { throw new Error('disk full') })
    await expect(migrateLegacyUserData(legacy, current)).rejects.toThrow('disk full')
    expect(readdirSync(current)).toEqual([])
    expect(source.prepare('SELECT value FROM prefs').get()?.value).toBe('committed')
    await migrateLegacyUserData(legacy, current)
    expect(readdirSync(current).sort()).toEqual([key, db])
  })

  it('preserves a target database created before or during backup', async () => {
    const pending = migrateLegacyUserData(legacy, current)
    writeFileSync(join(current, db), 'new installation')
    await pending
    await migrateLegacyUserData(legacy, current)
    expect(readdirSync(current)).toEqual([db])
    expect(readFileSync(join(current, db), 'utf8')).toBe('new installation')
  })

  it.each([key, db + '-wal'])('never pairs the old database with a conflicting %s', async name => {
    writeFileSync(join(current, name), 'current')
    await expect(migrateLegacyUserData(legacy, current)).rejects.toThrow()
    expect(readdirSync(current)).toEqual([name])
    expect(readFileSync(join(current, name), 'utf8')).toBe('current')
  })
})
