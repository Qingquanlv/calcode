import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AttachedCalendarEventRef,
  TaskChatHistoryQuery,
  TaskChatImageAttachment,
  TaskChatMessage
} from '../../shared/types'
import { redactSecrets } from '../services/secret-redaction'
import type { RunInTransaction } from './schema'

interface TaskChatRow {
  id: string
  role: TaskChatMessage['role']
  content: string
  session_id: string | null
  thread_id: string | null
  trigger_source_json: string | null
  provider: string | null
  account_id: string | null
  model: string | null
  skill_id: TaskChatMessage['skill'] | null
  attached_rows_json: string | null
  attached_events_json: string | null
  attached_images_json: string | null
  referenced_rows_json: string | null
  tool_trace_json: string | null
  actions_json: string | null
  undo_json: string | null
  undone: number
  handoff_receipt_json: string | null
  created_at: number
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function stripAttachmentPreviewDataUrls(
  images: TaskChatImageAttachment[] | undefined
): TaskChatImageAttachment[] | undefined {
  if (!images || images.length === 0) return undefined
  return images.map(({ previewDataUrl: _ignored, ...meta }) => meta)
}

function mapTaskChatRow(row: TaskChatRow): TaskChatMessage {
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    sessionId: row.session_id ?? undefined,
    threadId: row.thread_id ?? undefined,
    triggerSource: safeJsonParse(row.trigger_source_json, undefined),
    model: row.model ?? undefined,
    skill: row.skill_id ?? undefined,
    attachedRowIds: safeJsonParse(row.attached_rows_json, undefined),
    attachedEvents: safeJsonParse<AttachedCalendarEventRef[] | undefined>(
      row.attached_events_json,
      undefined
    ),
    attachedImages: safeJsonParse<TaskChatImageAttachment[] | undefined>(
      row.attached_images_json,
      undefined
    ),
    referencedRows: safeJsonParse(row.referenced_rows_json, undefined),
    toolTrace: safeJsonParse(row.tool_trace_json, undefined),
    actions: safeJsonParse(row.actions_json, undefined),
    undoEntries: safeJsonParse(row.undo_json, undefined),
    undone: Boolean(row.undone),
    handoffReceipt: safeJsonParse(row.handoff_receipt_json, undefined),
    createdAt: row.created_at
  }
}

export interface ChatSessionRecord {
  sessionId: string
  sessionKey: string
  status: 'active' | 'archived'
  dayBucket: string
  compactionSummary: string | null
  compactedThroughSeq: number
  compactionCount: number
  lastPromptTokens: number
  frozenMemorySnapshot: string | null
  memoryFlushedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ChatTranscriptEntry {
  seq: number
  sessionId: string
  turnId: string
  role: 'user' | 'assistant' | 'tool'
  content: string | null
  toolCallsJson: string | null
  toolCallId: string | null
  toolName: string | null
  createdAt: number
}

export interface ChatHistorySearchHit {
  seq: number
  sessionId: string
  dayBucket: string | null
  role: 'user' | 'assistant' | 'tool'
  toolName: string | null
  snippet: string
  createdAt: number
}

function escapeFtsPhrase(raw: string): string {
  return `"${raw.replace(/"/g, '""')}"`
}

function buildMatchSnippet(text: string, query: string, maxLen = 280): string {
  const clean = redactSecrets(text).replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  const idx = clean.toLowerCase().indexOf(query.toLowerCase())
  if (idx < 0) return `${clean.slice(0, maxLen)}…`
  const half = Math.max(0, Math.floor((maxLen - query.length) / 2))
  const start = Math.max(0, idx - half)
  const end = Math.min(clean.length, start + maxLen)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < clean.length ? '…' : ''
  return `${prefix}${clean.slice(start, end)}${suffix}`
}

export class ChatRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly runInTransaction: RunInTransaction,
    private readonly ftsEnabled: boolean
  ) {}

  /** Read newest rows first so SQLite can stop at the history limit, supporting cursor pagination & thread/receipt filters. */
  listTaskChatMessages(opts: number | TaskChatHistoryQuery = 100): TaskChatMessage[] {
    const query: TaskChatHistoryQuery = typeof opts === 'number' ? { limit: opts } : opts
    const limit = Math.max(1, Math.min(500, Math.trunc(query.limit ?? 120)))
    const conditions: string[] = []
    const params: Array<string | number> = []

    if (typeof query.threadId === 'string' && query.threadId.trim()) {
      conditions.push('thread_id = ?')
      params.push(query.threadId.trim())
    } else {
      conditions.push('thread_id IS NULL')
    }

    if (typeof query.beforeMessageId === 'string' && query.beforeMessageId) {
      conditions.push('(created_at, rowid) < (SELECT created_at, rowid FROM task_chat_messages WHERE id = ?)')
      params.push(query.beforeMessageId)
    } else if (typeof query.beforeCreatedAt === 'number' && Number.isFinite(query.beforeCreatedAt)) {
      conditions.push('created_at < ?')
      params.push(query.beforeCreatedAt)
    }

    if (query.includeTriggerReceipts === false) {
      conditions.push('trigger_source_json IS NULL')
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM task_chat_messages ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit) as unknown as TaskChatRow[]
    return rows.reverse().map(mapTaskChatRow)
  }

  getTaskChatMessage(id: string): TaskChatMessage | null {
    const row = this.db
      .prepare('SELECT * FROM task_chat_messages WHERE id = ?')
      .get(id) as unknown as TaskChatRow | undefined
    return row ? mapTaskChatRow(row) : null
  }

  /** Persists or updates a task assistant chat message. */
  saveTaskChatMessage(msg: TaskChatMessage): void {
    const storedImages = stripAttachmentPreviewDataUrls(msg.attachedImages)
    this.db
      .prepare(
        `
        INSERT INTO task_chat_messages (
          id, role, content, session_id, thread_id, trigger_source_json, provider, account_id, model, skill_id, attached_rows_json, attached_events_json, attached_images_json, referenced_rows_json, tool_trace_json, actions_json, undo_json, undone, handoff_receipt_json, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          content = excluded.content,
          session_id = excluded.session_id,
          thread_id = excluded.thread_id,
          trigger_source_json = excluded.trigger_source_json,
          skill_id = excluded.skill_id,
          attached_rows_json = excluded.attached_rows_json,
          attached_events_json = excluded.attached_events_json,
          attached_images_json = excluded.attached_images_json,
          referenced_rows_json = excluded.referenced_rows_json,
          tool_trace_json = excluded.tool_trace_json,
          actions_json = excluded.actions_json,
          undo_json = excluded.undo_json,
          undone = excluded.undone,
          handoff_receipt_json = excluded.handoff_receipt_json
      `
      )
      .run(
        msg.id,
        msg.role,
        msg.content,
        msg.sessionId ?? null,
        msg.threadId ?? null,
        msg.triggerSource ? JSON.stringify(msg.triggerSource) : null,
        null,
        null,
        msg.model ?? null,
        msg.skill ?? null,
        msg.attachedRowIds ? JSON.stringify(msg.attachedRowIds) : null,
        msg.attachedEvents ? JSON.stringify(msg.attachedEvents) : null,
        storedImages ? JSON.stringify(storedImages) : null,
        msg.referencedRows ? JSON.stringify(msg.referencedRows) : null,
        msg.toolTrace ? JSON.stringify(msg.toolTrace) : null,
        msg.actions ? JSON.stringify(msg.actions) : null,
        msg.undoEntries ? JSON.stringify(msg.undoEntries) : null,
        msg.undone ? 1 : 0,
        msg.handoffReceipt ? JSON.stringify(msg.handoffReceipt) : null,
        msg.createdAt
      )
  }

  /** Updates the status/error of an existing persisted handoff receipt message (e.g. on async CLI bounce-back). */
  updateTaskChatHandoffReceiptStatus(
    messageId: string,
    patch: { status: 'ok' | 'failed'; error?: string | null }
  ): boolean {
    const existing = this.getTaskChatMessage(messageId)
    if (!existing?.handoffReceipt) return false
    const updated: TaskChatMessage = {
      ...existing,
      handoffReceipt: {
        ...existing.handoffReceipt,
        status: patch.status,
        error: patch.error ?? null
      }
    }
    this.saveTaskChatMessage(updated)
    return true
  }

  /** Records attachment storageNames sent to a subtask CLI session so orphan sweeps keep them intact. */
  recordSessionChatAttachments(tool: string, sessionId: string, storageNames: string[]): void {
    const cleanNames = Array.from(new Set(storageNames.map((n) => n.trim()).filter(Boolean)))
    if (!tool || !sessionId || cleanNames.length === 0) return
    const now = Date.now()
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO session_chat_attachments (storage_name, tool, session_id, created_at)
      VALUES (?, ?, ?, ?)
    `)
    this.runInTransaction(() => {
      for (const name of cleanNames) {
        stmt.run(name, tool, sessionId, now)
      }
    })
  }

  /** Returns whether any persisted chat message or subtask session attachment still references the given storageName. */
  isChatAttachmentReferenced(storageName: string): boolean {
    if (!storageName) return false
    const sessionHit = this.db
      .prepare(`SELECT 1 FROM session_chat_attachments WHERE storage_name = ? LIMIT 1`)
      .get(storageName)
    if (sessionHit) return true
    const rows = this.db
      .prepare(
        `SELECT attached_images_json FROM task_chat_messages WHERE attached_images_json IS NOT NULL AND instr(attached_images_json, ?) > 0`
      )
      .all(storageName) as unknown as Array<{ attached_images_json: string }>
    for (const row of rows) {
      const parsed = safeJsonParse<unknown>(row.attached_images_json, null)
      if (!Array.isArray(parsed)) continue
      for (const item of parsed) {
        if (item && typeof item === 'object' && (item as { storageName?: unknown }).storageName === storageName) {
          return true
        }
      }
    }
    return false
  }

  /** Lists distinct attachment storageNames referenced across all chat messages or within a specific thread. */
  listChatAttachmentStorageNames(threadId?: string): string[] {
    let rows: Array<{ attached_images_json: string }>
    if (threadId === undefined) {
      rows = this.db
        .prepare(`SELECT attached_images_json FROM task_chat_messages WHERE attached_images_json IS NOT NULL`)
        .all() as unknown as Array<{ attached_images_json: string }>
    } else {
      const clean = threadId.trim()
      if (!clean || clean === 'main') {
        rows = this.db
          .prepare(
            `SELECT attached_images_json FROM task_chat_messages WHERE thread_id IS NULL AND attached_images_json IS NOT NULL`
          )
          .all() as unknown as Array<{ attached_images_json: string }>
      } else {
        rows = this.db
          .prepare(
            `SELECT attached_images_json FROM task_chat_messages WHERE thread_id = ? AND attached_images_json IS NOT NULL`
          )
          .all(clean) as unknown as Array<{ attached_images_json: string }>
      }
    }
    const names = new Set<string>()
    for (const row of rows) {
      const parsed = safeJsonParse<unknown>(row.attached_images_json, null)
      if (!Array.isArray(parsed)) continue
      for (const item of parsed) {
        const storageName =
          item && typeof item === 'object' ? (item as { storageName?: unknown }).storageName : undefined
        if (typeof storageName === 'string' && storageName.length > 0) {
          names.add(storageName)
        }
      }
    }
    return Array.from(names)
  }

  /** Marks a unified main chat message's calendar mutations as undone. */
  markTaskChatMessageUndone(id: string): void {
    this.db
      .prepare(`UPDATE task_chat_messages SET undone = 1 WHERE id = ?`)
      .run(id)
  }

  /** Clears all persisted task assistant chat messages. */
  clearTaskChatMessages(): void {
    this.db.prepare(`DELETE FROM task_chat_messages WHERE thread_id IS NULL`).run()
  }

  // ==================== Long-Chat Sessions & FTS5 Transcript ====================

  private hydrateChatSession(row: {
    session_id: string
    session_key: string
    status: string
    day_bucket: string
    compaction_summary: string | null
    compacted_through_seq: number
    compaction_count: number
    last_prompt_tokens: number
    frozen_memory_snapshot: string | null
    memory_flushed_at: number | null
    created_at: number
    updated_at: number
  }): ChatSessionRecord {
    return {
      sessionId: row.session_id,
      sessionKey: row.session_key,
      status: row.status === 'archived' ? 'archived' : 'active',
      dayBucket: row.day_bucket,
      compactionSummary: row.compaction_summary,
      compactedThroughSeq: row.compacted_through_seq,
      compactionCount: row.compaction_count,
      lastPromptTokens: row.last_prompt_tokens,
      frozenMemorySnapshot: row.frozen_memory_snapshot,
      memoryFlushedAt: row.memory_flushed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  /** Returns the currently active chat session for a logical sessionKey (e.g. 'main'), if any. */
  getActiveChatSession(sessionKey = 'main'): ChatSessionRecord | null {
    const row = this.db
      .prepare(
        `
        SELECT session_id, session_key, status, day_bucket, compaction_summary,
               compacted_through_seq, compaction_count, last_prompt_tokens,
               frozen_memory_snapshot, memory_flushed_at, created_at, updated_at
        FROM chat_sessions
        WHERE session_key = ? AND status = 'active'
        ORDER BY updated_at DESC
        LIMIT 1
        `
      )
      .get(sessionKey) as unknown as
      | {
          session_id: string
          session_key: string
          status: string
          day_bucket: string
          compaction_summary: string | null
          compacted_through_seq: number
          compaction_count: number
          last_prompt_tokens: number
          frozen_memory_snapshot: string | null
          memory_flushed_at: number | null
          created_at: number
          updated_at: number
        }
      | undefined
    return row ? this.hydrateChatSession(row) : null
  }

  /** Creates a new active chat session and archives any previous active sessions for the same key. */
  createChatSession(input: {
    sessionKey?: string
    dayBucket: string
    frozenMemorySnapshot: string | null
    initialCompactionSummary?: string | null
    nowMs?: number
  }): ChatSessionRecord {
    const sessionKey = input.sessionKey ?? 'main'
    const now = input.nowMs ?? Date.now()
    const sessionId = `calcode-main-${randomUUID()}`
    const initialSummary =
      typeof input.initialCompactionSummary === 'string' && input.initialCompactionSummary.trim()
        ? input.initialCompactionSummary.trim()
        : null

    this.runInTransaction(() => {
      this.archiveActiveChatSessions(sessionKey, now)

      this.db
        .prepare(
          `
          INSERT INTO chat_sessions (
            session_id, session_key, status, day_bucket, compaction_summary,
            compacted_through_seq, compaction_count, last_prompt_tokens,
            frozen_memory_snapshot, memory_flushed_at, created_at, updated_at
          )
          VALUES (?, ?, 'active', ?, ?, 0, 0, 0, ?, NULL, ?, ?)
          `
        )
        .run(sessionId, sessionKey, input.dayBucket, initialSummary, input.frozenMemorySnapshot, now, now)
    })

    return this.getActiveChatSession(sessionKey)!
  }

  /** Discards an ephemeral scoped thread and removes its temporary messages & transcripts. */
  discardEphemeralChatThread(threadId: string): boolean {
    const clean = threadId.trim()
    if (!clean || clean === 'main' || !clean.startsWith('ephemeral:')) return false
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM chat_sessions WHERE session_key = ?').run(clean)
      this.db.prepare('DELETE FROM task_chat_messages WHERE thread_id = ?').run(clean)
    })
    return true
  }

  /** Removes orphaned ephemeral threads left behind by an unclean exit or restart. */
  cleanupOrphanEphemeralThreads(): number {
    return this.runInTransaction(() => {
      const sessionsRemoved = Number(
        this.db.prepare(`DELETE FROM chat_sessions WHERE session_key LIKE 'ephemeral:%'`).run().changes
      )
      const messagesRemoved = Number(
        this.db.prepare(`DELETE FROM task_chat_messages WHERE thread_id LIKE 'ephemeral:%'`).run().changes
      )
      return sessionsRemoved + messagesRemoved
    })
  }

  /** Archives all currently active sessions for a sessionKey without deleting their transcripts. */
  archiveActiveChatSessions(sessionKey = 'main', nowMs = Date.now()): void {
    this.db
      .prepare(
        `UPDATE chat_sessions SET status = 'archived', updated_at = ? WHERE session_key = ? AND status = 'active'`
      )
      .run(nowMs, sessionKey)
  }

  /** Updates compaction state or prompt token watermark on a chat session. */
  updateChatSessionState(
    sessionId: string,
    patch: {
      compactionSummary?: string | null
      compactedThroughSeq?: number
      incrementCompactionCount?: boolean
      lastPromptTokens?: number
      memoryFlushedAt?: number | null
      updatedAt?: number
    }
  ): void {
    // Missing fields keep their stored values. An explicit null clears nullable fields.
    this.db
      .prepare(`
      UPDATE chat_sessions SET
        compaction_summary = CASE WHEN ? THEN ? ELSE compaction_summary END,
        compacted_through_seq = COALESCE(?, compacted_through_seq),
        compaction_count = compaction_count + ?,
        last_prompt_tokens = COALESCE(?, last_prompt_tokens),
        memory_flushed_at = CASE WHEN ? THEN ? ELSE memory_flushed_at END,
        updated_at = ?
      WHERE session_id = ?
    `)
      .run(
        Number(patch.compactionSummary !== undefined),
        patch.compactionSummary ?? null,
        patch.compactedThroughSeq ?? null,
        patch.incrementCompactionCount ? 1 : 0,
        patch.lastPromptTokens ?? null,
        Number(patch.memoryFlushedAt !== undefined),
        patch.memoryFlushedAt ?? null,
        patch.updatedAt ?? Date.now(),
        sessionId
      )
  }

  /** Appends an ordered LLM transcript entry (user, assistant, tool) and indexes it into FTS5. */
  appendChatTranscriptEntry(input: {
    sessionId: string
    turnId: string
    role: 'user' | 'assistant' | 'tool'
    content: string | null
    toolCallsJson?: string | null
    toolCallId?: string | null
    toolName?: string | null
    createdAt?: number
  }): number {
    const now = input.createdAt ?? Date.now()
    const info = this.db
      .prepare(
        `
        INSERT INTO chat_transcript_entries (
          session_id, turn_id, role, content, tool_calls_json, tool_call_id, tool_name, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `
      )
      .run(
        input.sessionId,
        input.turnId,
        input.role,
        input.content ?? null,
        input.toolCallsJson ?? null,
        input.toolCallId ?? null,
        input.toolName ?? null,
        now
      )
    const seq = Number(info.lastInsertRowid)

    this.db
      .prepare(`UPDATE chat_sessions SET updated_at = ? WHERE session_id = ?`)
      .run(now, input.sessionId)

    // Index non-empty user/assistant/tool text into FTS5 for zero-token on-demand recall
    if (this.ftsEnabled && input.content && input.content.trim().length > 0) {
      try {
        // Keep FTS index compact: cap huge tool payloads at 8000 chars
        const indexable =
          input.role === 'tool' ? input.content.slice(0, 8000) : input.content
        this.db
          .prepare(
            `INSERT INTO chat_transcript_fts (content, session_id, role, entry_seq) VALUES (?, ?, ?, ?)`
          )
          .run(indexable, input.sessionId, input.role, seq)
      } catch {
        // Non-fatal: LIKE fallback remains available
      }
    }

    return seq
  }

  /** Lists transcript entries for a session strictly after `afterSeq` in chronological order. */
  listChatTranscriptEntries(sessionId: string, afterSeq = 0): ChatTranscriptEntry[] {
    const rows = this.db
      .prepare(
        `
        SELECT seq, session_id, turn_id, role, content, tool_calls_json, tool_call_id, tool_name, created_at
        FROM chat_transcript_entries
        WHERE session_id = ? AND seq > ? AND exclude_from_context = 0
        ORDER BY seq ASC
        `
      )
      .all(sessionId, afterSeq) as unknown as Array<{
      seq: number
      session_id: string
      turn_id: string
      role: 'user' | 'assistant' | 'tool'
      content: string | null
      tool_calls_json: string | null
      tool_call_id: string | null
      tool_name: string | null
      created_at: number
    }>

    return rows.map((r) => ({
      seq: r.seq,
      sessionId: r.session_id,
      turnId: r.turn_id,
      role: r.role,
      content: r.content,
      toolCallsJson: r.tool_calls_json,
      toolCallId: r.tool_call_id,
      toolName: r.tool_name,
      createdAt: r.created_at
    }))
  }

  /** Find literal matches, or expand one match to the same turn in the same session. */
  searchChatTranscript(
    query: string,
    opts?: { limit?: number; includeTools?: boolean; excludeSessionId?: string; turnOfSeq?: number; tagId?:string }
  ): ChatHistorySearchHit[] {
    const clean = query.trim()
    const limit = Math.max(1, Math.min(30, Math.trunc(opts?.limit ?? 10)))
    const exclude = opts?.excludeSessionId ?? ''
    const turn = opts?.turnOfSeq
    const read = (condition: string, params: Array<string | number>, needle: string, fts = false) => {
      const rows = this.db
        .prepare(`
        SELECT e.seq, e.session_id, s.day_bucket, e.role, e.tool_name, e.content, e.created_at
        FROM chat_transcript_entries e
        ${fts ? 'JOIN chat_transcript_fts ON e.seq = chat_transcript_fts.entry_seq' : ''}
        LEFT JOIN chat_sessions s ON s.session_id = e.session_id
        WHERE e.exclude_from_context = 0 AND e.content IS NOT NULL AND length(trim(e.content)) > 0
          AND COALESCE(s.session_key,'main') = ?
          AND (${condition})
          AND (? = 1 OR e.role != 'tool')
          AND (? = '' OR e.session_id != ?)
        ORDER BY ${turn === undefined ? 'e.created_at DESC, e.seq DESC' : 'e.seq ASC'}
        LIMIT ?
      `)
        .all(opts?.tagId ? `tag:${opts.tagId}` : 'main', ...params, opts?.includeTools ? 1 : 0, exclude, exclude, limit) as unknown as Array<{
        seq: number
        session_id: string
        day_bucket: string | null
        role: ChatTranscriptEntry['role']
        tool_name: string | null
        content: string
        created_at: number
      }>
      return rows.map((r) => ({
        seq: r.seq,
        sessionId: r.session_id,
        dayBucket: r.day_bucket,
        role: r.role,
        toolName: r.tool_name,
        snippet: buildMatchSnippet(r.content, needle, turn === undefined ? 280 : 1200),
        createdAt: r.created_at
      }))
    }

    if (turn !== undefined) {
      return read(
        `(e.session_id, e.turn_id) = (
        SELECT session_id, turn_id FROM chat_transcript_entries WHERE seq = ?
      )`,
        [turn],
        clean
      )
    }
    if (!clean) return read('1', [], '')
    if (this.ftsEnabled && clean.replace(/\s+/g, '').length >= 3) {
      try {
        const hits = read('chat_transcript_fts MATCH ?', [escapeFtsPhrase(clean)], clean, true)
        if (hits.length && !opts?.includeTools) return hits
        // The trigram index only contains the first 8,000 characters of tool replies.
        // Merge literal tail hits with FTS results using the same stable ordering.
        if (opts?.includeTools && hits.length) {
          const extra = read(
            "e.role = 'tool' AND length(e.content) > 8000 AND instr(lower(e.content), lower(?)) > 0",
            [clean], clean
          )
          return [...new Map([...hits, ...extra].map(hit => [hit.seq, hit])).values()]
            .sort((a, b) => b.createdAt - a.createdAt || b.seq - a.seq).slice(0, limit)
        }
      } catch {
        // Queries unsupported by the local trigram tokenizer use the literal fallback.
      }
    }
    // LIKE would treat identifiers containing "_" and "%" as wildcards.
    const terms = clean.split(/\s+/).slice(0, 4)
    return read(terms.map(() => 'instr(lower(e.content), lower(?)) > 0').join(' AND '), terms, terms[0])
  }
}
