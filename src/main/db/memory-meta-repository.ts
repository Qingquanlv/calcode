import type { DatabaseSync } from 'node:sqlite'
import type { MemoryEntryMeta, MemoryEntryStatus, MemoryProvenance } from '../../shared/types'
import type { RunInTransaction } from './schema'

interface MemoryMetaRow {
  id: string
  bucket: MemoryEntryMeta['bucket']
  target_bucket?: 'user' | 'memory' | 'daily' | null
  title: string
  content: string
  provenance: MemoryProvenance
  status: MemoryEntryStatus
  source_thread_id: string | null
  source_message_id: string | null
  user_quote: string | null
  conflict_with_id: string | null
  expires_at: number | null
  created_at: number
  updated_at: number
}

export class MemoryMetaRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly runInTransaction: RunInTransaction
  ) {}

  private mapRow(row: MemoryMetaRow): MemoryEntryMeta {
    return {
      id: row.id,
      bucket: row.bucket,
      targetBucket: row.target_bucket ?? (row.bucket === 'candidate' ? 'memory' : row.bucket),
      title: row.title,
      content: row.content,
      provenance: row.provenance,
      status: row.status,
      sourceThreadId: row.source_thread_id,
      sourceMessageId: row.source_message_id,
      userQuote: row.user_quote,
      conflictWithId: row.conflict_with_id,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  insert(entry: MemoryEntryMeta): MemoryEntryMeta {
    this.db
      .prepare(
        `INSERT INTO memory_entries_meta (
          id, bucket, target_bucket, title, content, provenance, status,
          source_thread_id, source_message_id, user_quote, conflict_with_id,
          expires_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.id,
        entry.bucket,
        entry.targetBucket ?? (entry.bucket === 'candidate' ? 'memory' : entry.bucket),
        entry.title,
        entry.content,
        entry.provenance,
        entry.status,
        entry.sourceThreadId,
        entry.sourceMessageId,
        entry.userQuote,
        entry.conflictWithId,
        entry.expiresAt,
        entry.createdAt,
        entry.updatedAt
      )
    return this.get(entry.id)!
  }

  get(id: string): MemoryEntryMeta | null {
    const row = this.db
      .prepare(`SELECT * FROM memory_entries_meta WHERE id = ?`)
      .get(id) as unknown as MemoryMetaRow | undefined
    return row ? this.mapRow(row) : null
  }

  list(filter?: { status?: MemoryEntryStatus; bucket?: MemoryEntryMeta['bucket'] }): MemoryEntryMeta[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filter?.status) {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    if (filter?.bucket) {
      clauses.push('bucket = ?')
      params.push(filter.bucket)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM memory_entries_meta ${where} ORDER BY updated_at DESC, created_at DESC`)
      .all(...params) as unknown as MemoryMetaRow[]
    return rows.map((r) => this.mapRow(r))
  }

  findActiveByTitle(bucket: 'user' | 'memory', title: string, nowMs: number): MemoryEntryMeta | null {
    const normalized = title.trim().toLowerCase()
    if (!normalized) return null
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_entries_meta
         WHERE bucket = ? AND status = 'active'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY updated_at DESC`
      )
      .all(bucket, nowMs) as unknown as MemoryMetaRow[]
    const hit = rows.find((r) => r.title.trim().toLowerCase() === normalized)
    return hit ? this.mapRow(hit) : null
  }

  update(
    id: string,
    patch: Partial<
      Pick<
        MemoryEntryMeta,
        'bucket' | 'title' | 'content' | 'provenance' | 'status' | 'conflictWithId' | 'expiresAt' | 'updatedAt'
      >
    >
  ): MemoryEntryMeta | null {
    return this.runInTransaction(() => {
      const existing = this.get(id)
      if (!existing) return null
      this.db
        .prepare(
          `UPDATE memory_entries_meta
           SET bucket = ?, title = ?, content = ?, provenance = ?, status = ?,
               conflict_with_id = ?, expires_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          patch.bucket ?? existing.bucket,
          patch.title ?? existing.title,
          patch.content ?? existing.content,
          patch.provenance ?? existing.provenance,
          patch.status ?? existing.status,
          patch.conflictWithId !== undefined ? patch.conflictWithId : existing.conflictWithId,
          patch.expiresAt !== undefined ? patch.expiresAt : existing.expiresAt,
          patch.updatedAt ?? Date.now(),
          id
        )
      return this.get(id)
    })
  }

  countPendingReview(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM memory_entries_meta WHERE status IN ('pending_review', 'conflict')`)
      .get() as { cnt: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  recordCosBriefingRun(input: {
    id: string
    kind: string
    dayBucket: string
    fingerprint: string
    delivered: boolean
    summaryMarkdown?: string | null
    createdAt: number
  }): void {
    this.db
      .prepare(
        `INSERT INTO cos_briefing_runs (id, kind, day_bucket, fingerprint, delivered, summary_markdown, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.id,
        input.kind,
        input.dayBucket,
        input.fingerprint,
        input.delivered ? 1 : 0,
        input.summaryMarkdown ?? null,
        input.createdAt
      )
  }

  getLastDeliveredCosRun(kind?: string): { id: string; createdAt: number; fingerprint: string } | null {
    const row = (
      kind
        ? this.db
            .prepare(
              `SELECT id, created_at, fingerprint FROM cos_briefing_runs WHERE delivered = 1 AND kind = ? ORDER BY created_at DESC LIMIT 1`
            )
            .get(kind)
        : this.db
            .prepare(
              `SELECT id, created_at, fingerprint FROM cos_briefing_runs WHERE delivered = 1 ORDER BY created_at DESC LIMIT 1`
            )
            .get()
    ) as { id: string; created_at: number; fingerprint: string } | undefined
    return row ? { id: row.id, createdAt: row.created_at, fingerprint: row.fingerprint } : null
  }
}
