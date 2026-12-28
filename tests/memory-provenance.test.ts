import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { MemoryStore } from '../src/main/services/memory-store'

const NOW = Date.UTC(2026, 11, 28, 2, 40)

describe('Task 5: Chief of Staff tracked memory provenance, staging, conflict & TTL', () => {
  let root: string
  let db: AppCacheDb
  let store: MemoryStore

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'calcode-mem-prov-'))
    db = new AppCacheDb(':memory:')
    store = new MemoryStore(root, db)
  })

  afterEach(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('routes unconfirmed model inference to candidate staging instead of mutating MEMORY.md', () => {
    const res = store.proposeOrWriteTrackedMemory({
      target: 'memory',
      title: '首轮推广渠道',
      content: '优先测试 GitHub 示例仓库',
      provenance: 'agent_candidate',
      explicitUserCommand: false,
      sourceThreadId: 'main',
      sourceMessageId: 'msg-42',
      nowMs: NOW
    })
    expect(res.ok).toBe(true)
    expect(res.staged).toBe(true)
    expect(res.entry.bucket).toBe('candidate')
    expect(res.entry.status).toBe('pending_review')
    expect(store.getMemoryMd()).not.toContain('GitHub 示例仓库')
  })

  it('writes MEMORY.md only after explicit approval, flags conflicts without silent overwrite, and excludes expired entries from snapshot', () => {
    const staged = store.proposeOrWriteTrackedMemory({
      target: 'memory',
      title: '品牌兼容策略',
      content: '保留历史会话中的旧品牌原文',
      provenance: 'agent_candidate',
      explicitUserCommand: false,
      sourceThreadId: 'main',
      sourceMessageId: 'msg-1',
      nowMs: NOW
    })
    const approved = store.approveCandidateMemory(staged.entry.id, NOW + 1_000)
    expect(approved.ok).toBe(true)
    expect(approved.entry?.status).toBe('active')
    expect(approved.entry?.provenance).toBe('user_confirmed')
    expect(store.getMemoryMd()).toContain('保留历史会话中的旧品牌原文')

    // Conflicting proposal with same title must NOT silently overwrite active entry
    const conflictRes = store.proposeOrWriteTrackedMemory({
      target: 'memory',
      title: '品牌兼容策略',
      content: '全库强行替换所有历史品牌名',
      provenance: 'user_confirmed',
      explicitUserCommand: true,
      sourceThreadId: 'main',
      sourceMessageId: 'msg-2',
      userQuote: '试试全库替换？',
      nowMs: NOW + 2_000
    })
    expect(conflictRes.conflict).toBe(true)
    expect(conflictRes.entry.status).toBe('conflict')
    expect(conflictRes.entry.conflictWithId).toBe(staged.entry.id)
    expect(store.getMemoryMd()).not.toContain('全库强行替换')

    // Resolving conflict with keep_old preserves existing memory
    const resolved = store.resolveMemoryConflict(conflictRes.entry.id, 'keep_old', NOW + 3_000)
    expect(resolved.ok).toBe(true)
    expect(db.getMemoryEntryMeta(conflictRes.entry.id)?.status).toBe('deleted')
    expect(db.getMemoryEntryMeta(staged.entry.id)?.status).toBe('active')

    // Expired tracked entry is excluded from active tracked list & snapshot
    const exp = store.proposeOrWriteTrackedMemory({
      target: 'user',
      title: '本周临时偏好',
      content: '这周只安排上午验收',
      provenance: 'user_confirmed',
      explicitUserCommand: true,
      userQuote: '这周只安排上午验收',
      expiresAt: NOW - 1_000,
      nowMs: NOW
    })
    expect(exp.ok).toBe(true)
    const activeEntries = store.listActiveTrackedMemories(NOW)
    expect(activeEntries.some((e) => e.id === exp.entry.id)).toBe(false)
  })
})
