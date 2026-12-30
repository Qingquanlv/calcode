import { t } from '../../shared/i18n'
import {
  chmodSync, cpSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync
} from 'node:fs'
import { basename, join, relative } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'

const DB = 'app-cache.sqlite'
const SIDECARS = [DB + '-wal', DB + '-shm', DB + '-journal']
const KEY = '.local-secret.key'
// Only migrate CalCode's own userData files; never copy Chromium caches, sockets, or internal DB journals.
const ALLOWED_MIGRATION_ENTRIES = new Set([KEY, 'memory'])

export class MigrationConflict extends Error {}

// Electron may already own the destination directory and its lock. Merge only
// missing entries, never replacing a user's files or following destination links.
function mergeMissing(from: string, to: string): void {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name)
    const target = join(to, entry.name)
    const existing = lstatSync(target, { throwIfNoEntry: false })
    if (!existing) renameSync(source, target)
    else if (entry.isDirectory() && existing.isDirectory()) mergeMissing(source, target)
  }
}

/** The final database name is the migration commit point. Never open a new DB on failure. */
export async function migrateLegacyUserData(legacy: string, current: string): Promise<void> {
  // Protect the database, sidecars, memory and local key together, including existing installs.
  mkdirSync(current, { recursive: true, mode: 0o700 })
  const profile = lstatSync(current)
  if (!profile.isDirectory()) throw new Error('Invalid CalCode profile directory')
  if (process.platform !== 'win32' && (profile.mode & 0o077)) chmodSync(current, 0o700)
  const source = join(legacy, DB)
  const target = join(current, DB)
  if (lstatSync(target, { throwIfNoEntry: false }) || !lstatSync(source, { throwIfNoEntry: false })) return

  const stage = mkdtempSync(join(current, '.migration-'))
  try {
    // SQLite takes a consistent snapshot including committed pages still in the WAL.
    const snapshot = join(stage, DB)
    const db = new DatabaseSync(source, { readOnly: true })
    try {
      await backup(db, snapshot)
    } finally {
      db.close()
    }
    if (process.platform !== 'win32') chmodSync(snapshot, 0o600)
    if (lstatSync(target, { throwIfNoEntry: false })) return
    if (SIDECARS.some(file => lstatSync(join(current, file), { throwIfNoEntry: false }))) {
      throw new MigrationConflict(t('目标目录存在独立的数据库日志，请先备份并检查。'))
    }

    const files = join(stage, 'files')
    cpSync(legacy, files, {
      recursive: true,
      filter(path) {
        const rel = relative(legacy, path)
        if (!rel) return true
        const topLevel = rel.split(/[\\/]/)[0]
        return ALLOWED_MIGRATION_ENTRIES.has(topLevel)
      }
    })
    const key = join(current, KEY)
    const oldKey = join(files, KEY)
    if (
      lstatSync(key, { throwIfNoEntry: false }) && lstatSync(oldKey, { throwIfNoEntry: false }) &&
      !readFileSync(key).equals(readFileSync(oldKey))
    ) {
      throw new MigrationConflict(t('两个目录的本地加密密钥不同，已保留原文件，请先备份并检查。'))
    }
    mergeMissing(files, current)
    // A hard link publishes the complete file atomically and fails if another DB appeared.
    try {
      linkSync(snapshot, target)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (process.platform === 'win32' && (code === 'EXDEV' || code === 'EPERM' || code === 'EACCES')) {
        if (lstatSync(target, { throwIfNoEntry: false })) throw err
        renameSync(snapshot, target)
      } else {
        throw err
      }
    }
  } finally {
    try {
      rmSync(stage, { recursive: true, force: true })
    } catch {
      // Cleanup must not mask the original failure or report a committed migration as failed.
      console.warn('[calcode] Could not remove temporary migration files.')
    }
  }
}
