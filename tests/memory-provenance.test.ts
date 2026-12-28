import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { MemoryStore } from '../src/main/services/memory-store'
import { executeMemoryAndSkillTool } from '../src/main/services/tools/memory-and-skill-tools'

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
    // Snapshot also excludes expired tracked entries
    expect(store.buildFrozenSnapshot(NOW)).not.toContain('这周只安排上午验收')
  })

  it('approves staged USER.md candidates into USER.md, replaces superseded line on keep_new conflict resolution, and stages unconfirmed memory_write tool calls', () => {
    // 1. Staged user preference must approve into USER.md (not MEMORY.md)
    const stagedUser = store.proposeOrWriteTrackedMemory({
      target: 'user',
      title: '工作时段习惯',
      content: '上午 10:30 前只做深度 coding',
      provenance: 'agent_candidate',
      explicitUserCommand: false,
      sourceThreadId: 'main',
      nowMs: NOW
    })
    expect(stagedUser.entry.targetBucket).toBe('user')
    const approvedUser = store.approveCandidateMemory(stagedUser.entry.id, NOW + 1_000)
    expect(approvedUser.ok).toBe(true)
    expect(store.getUserMd()).toContain('上午 10:30 前只做深度 coding')
    expect(store.getMemoryMd()).not.toContain('上午 10:30 前只做深度 coding')

    // 2. Resolving conflict with keep_new removes the old superseded line from USER.md
    const conflictingUser = store.proposeOrWriteTrackedMemory({
      target: 'user',
      title: '工作时段习惯',
      content: '上午 11:00 后集中验收',
      provenance: 'user_confirmed',
      explicitUserCommand: true,
      userQuote: '以后改为上午 11:00 后集中验收',
      nowMs: NOW + 2_000
    })
    expect(conflictingUser.conflict).toBe(true)
    const keptNew = store.resolveMemoryConflict(conflictingUser.entry.id, 'keep_new', NOW + 3_000)
    expect(keptNew.ok).toBe(true)
    expect(store.getUserMd()).toContain('上午 11:00 后集中验收')
    expect(store.getUserMd()).not.toContain('上午 10:30 前只做深度 coding')

    // 3. Tool-level memory_write without explicit user confirmation stages to candidate instead of mutating MEMORY.md
    const toolRes = executeMemoryAndSkillTool(
      'memory_write',
      {
        target: 'memory',
        mode: 'append',
        title: '推测的部署策略',
        content: '也许下周切到新集群',
        userConfirmed: false
      },
      {
        memoryStore: store,
        cache: db,
        threadId: 'main'
      } as unknown as Parameters<typeof executeMemoryAndSkillTool>[2]
    )
    expect(toolRes.ok).toBe(true)
    expect((toolRes.result as { staged?: boolean }).staged).toBe(true)
    expect(store.getMemoryMd()).not.toContain('也许下周切到新集群')
  })
})
