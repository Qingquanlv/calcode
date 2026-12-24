import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { outboxTarget } from '../../shared/outbox-policy'
import type {
  AutomationOutboxPurpose,
  AutomationOutboxRecord,
  AutomationOutboxReviewItem,
  AutomationOutboxStatus,
  AutomationOutboxTargetKind,
  RepositoryProvider,
  TaskPriority,
  ToolType,
  TriageAnalysisResult,
  TriageItemStateRecord,
  TriageQuickOption,
  TriageRiskLevel,
  TriageStateTool
} from '../../shared/types'
import { assertTaskPriority, type RunInTransaction } from './schema'

interface TriageStateRow {
  tool: string
  session_id: string
  priority_override: string | null
  snoozed_until: number | null
  dismissed_message_ts: number | null
  last_replied_message_ts: number | null
  last_replied_at: number | null
  last_reply_error: string | null
  updated_at: number
}

interface OutboxRow {
  id: string
  ticket_key: string
  calendar_event_id: string | null
  trigger_event_id: string | null
  provider: string
  host: string | null
  repo: string
  target_kind: string
  target_number: number
  target_comment_id: string | null
  purpose: string
  body: string
  status: string
  attempts: number
  next_retry_at: number | null
  last_error: string | null
  sent_url: string | null
  created_at: number
  updated_at: number
}

export class TriageOutboxRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly runInTransaction: RunInTransaction
  ) {}

  // ==================== Triage Queue Cache & State (Phase 1 Agent Inbox) ====================

  getTriageAnalysis(
    tool: ToolType,
    sessionId: string,
    lastMessageTs: number
  ): TriageAnalysisResult | null {
    const row = this.db
      .prepare(
        `
        SELECT blocker_summary, risk_level, risk_reason, recommended_reply, quick_options_json, model, created_at
        FROM triage_analysis_cache
        WHERE tool = ? AND session_id = ? AND last_message_ts = ?
        `
      )
      .get(tool, sessionId, lastMessageTs) as
      | {
          blocker_summary: string
          risk_level: string
          risk_reason: string
          recommended_reply: string
          quick_options_json: string
          model: string | null
          created_at: number
        }
      | undefined
    if (!row) return null
    let quickOptions: TriageQuickOption[] = []
    try {
      const parsed = JSON.parse(row.quick_options_json)
      if (Array.isArray(parsed)) {
        quickOptions = parsed.filter(
          (o): o is TriageQuickOption =>
            Boolean(o && typeof o.label === 'string' && typeof o.reply === 'string')
        )
      }
    } catch {
      quickOptions = []
    }
    const riskLevel: TriageRiskLevel =
      row.risk_level === 'high' || row.risk_level === 'medium' || row.risk_level === 'low'
        ? row.risk_level
        : 'medium'
    return {
      blockerSummary: row.blocker_summary,
      riskLevel,
      riskReason: row.risk_reason,
      recommendedReply: row.recommended_reply,
      quickOptions,
      analyzedAt: row.created_at,
      model: row.model ?? undefined
    }
  }

  saveTriageAnalysis(
    tool: ToolType,
    sessionId: string,
    lastMessageTs: number,
    analysis: TriageAnalysisResult
  ): void {
    this.runInTransaction(() => {
      const latest = this.db
        .prepare(
          `
          SELECT last_message_ts, created_at
          FROM triage_analysis_cache
          WHERE tool = ? AND session_id = ?
          ORDER BY last_message_ts DESC, created_at DESC
          LIMIT 1
          `
        )
        .get(tool, sessionId) as { last_message_ts: number; created_at: number } | undefined

      if (
        latest &&
        (latest.last_message_ts > lastMessageTs ||
          (latest.last_message_ts === lastMessageTs && latest.created_at >= analysis.analyzedAt))
      ) {
        return
      }

      this.db
        .prepare(`DELETE FROM triage_analysis_cache WHERE tool = ? AND session_id = ?`)
        .run(tool, sessionId)

      this.db
        .prepare(
          `
          INSERT INTO triage_analysis_cache (
            tool, session_id, last_message_ts,
            blocker_summary, risk_level, risk_reason,
            recommended_reply, quick_options_json, model, created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `
        )
        .run(
          tool,
          sessionId,
          lastMessageTs,
          analysis.blockerSummary,
          analysis.riskLevel,
          analysis.riskReason,
          analysis.recommendedReply,
          JSON.stringify(analysis.quickOptions ?? []),
          analysis.model ?? null,
          analysis.analyzedAt
        )
    })
  }

  private mapTriageStateRow(row: TriageStateRow): TriageItemStateRecord {
    const p = row.priority_override
    return {
      tool: row.tool as TriageStateTool,
      sessionId: row.session_id,
      priorityOverride: p === 'P0' || p === 'P1' || p === 'P2' ? p : null,
      snoozedUntil: row.snoozed_until,
      dismissedMessageTs: row.dismissed_message_ts,
      lastRepliedMessageTs: row.last_replied_message_ts,
      lastRepliedAt: row.last_replied_at,
      lastReplyError: row.last_reply_error,
      updatedAt: row.updated_at
    }
  }

  getTriageItemState(tool: TriageStateTool, sessionId: string): TriageItemStateRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM triage_item_state WHERE tool = ? AND session_id = ?`)
      .get(tool, sessionId) as unknown as TriageStateRow | undefined
    return row ? this.mapTriageStateRow(row) : null
  }

  listTriageItemStates(): TriageItemStateRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM triage_item_state`)
      .all() as unknown as TriageStateRow[]
    return rows.map((r) => this.mapTriageStateRow(r))
  }

  upsertTriageItemState(
    tool: TriageStateTool,
    sessionId: string,
    patch: Partial<{
      priorityOverride: TaskPriority | null
      snoozedUntil: number | null
      dismissedMessageTs: number | null
      lastRepliedMessageTs: number | null
      lastRepliedAt: number | null
      lastReplyError: string | null
    }>
  ): TriageItemStateRecord {
    if (patch.priorityOverride !== undefined && patch.priorityOverride !== null) {
      assertTaskPriority(patch.priorityOverride)
    }

    const existing = this.getTriageItemState(tool, sessionId)
    const now = Date.now()
    const priorityOverride =
      patch.priorityOverride !== undefined
        ? patch.priorityOverride
        : (existing?.priorityOverride ?? null)
    const snoozedUntil =
      patch.snoozedUntil !== undefined ? patch.snoozedUntil : (existing?.snoozedUntil ?? null)

    // Ignore stale dismissal writes (explicit null still resets)
    let dismissedMessageTs = existing?.dismissedMessageTs ?? null
    if (patch.dismissedMessageTs === null) {
      dismissedMessageTs = null
    } else if (patch.dismissedMessageTs !== undefined) {
      if (dismissedMessageTs === null || patch.dismissedMessageTs > dismissedMessageTs) {
        dismissedMessageTs = patch.dismissedMessageTs
      }
    }

    // Ignore stale reply writes (explicit null still resets)
    let lastRepliedMessageTs = existing?.lastRepliedMessageTs ?? null
    let lastRepliedAt = existing?.lastRepliedAt ?? null
    let lastReplyError = existing?.lastReplyError ?? null
    let isStaleReply = false
    if (patch.lastRepliedMessageTs !== undefined && patch.lastRepliedMessageTs !== null) {
      if (
        lastRepliedMessageTs !== null &&
        (patch.lastRepliedMessageTs < lastRepliedMessageTs ||
          (patch.lastRepliedMessageTs === lastRepliedMessageTs &&
            (patch.lastRepliedAt ?? 0) <= (lastRepliedAt ?? 0)))
      ) {
        isStaleReply = true
      }
    }

    if (!isStaleReply) {
      if (patch.lastRepliedMessageTs !== undefined) {
        lastRepliedMessageTs = patch.lastRepliedMessageTs
      }
      if (patch.lastRepliedAt !== undefined) {
        lastRepliedAt = patch.lastRepliedAt
      }
      if (patch.lastReplyError !== undefined) {
        lastReplyError = patch.lastReplyError
      }
    }

    if (
      existing &&
      existing.priorityOverride === priorityOverride &&
      existing.snoozedUntil === snoozedUntil &&
      existing.dismissedMessageTs === dismissedMessageTs &&
      existing.lastRepliedMessageTs === lastRepliedMessageTs &&
      existing.lastRepliedAt === lastRepliedAt &&
      existing.lastReplyError === lastReplyError
    ) {
      return existing
    }

    this.db
      .prepare(
        `
        INSERT INTO triage_item_state (
          tool, session_id, priority_override, snoozed_until,
          dismissed_message_ts, last_replied_message_ts, last_replied_at, last_reply_error, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tool, session_id) DO UPDATE SET
          priority_override = excluded.priority_override,
          snoozed_until = excluded.snoozed_until,
          dismissed_message_ts = excluded.dismissed_message_ts,
          last_replied_message_ts = excluded.last_replied_message_ts,
          last_replied_at = excluded.last_replied_at,
          last_reply_error = excluded.last_reply_error,
          updated_at = excluded.updated_at
        `
      )
      .run(
        tool,
        sessionId,
        priorityOverride,
        snoozedUntil,
        dismissedMessageTs,
        lastRepliedMessageTs,
        lastRepliedAt,
        lastReplyError,
        now
      )
    return this.getTriageItemState(tool, sessionId)!
  }

  // ==================== Automation Outbox (Idempotent Ordered External Replies) ====================

  private mapOutboxRow(row: OutboxRow): AutomationOutboxRecord {
    return {
      id: row.id,
      ticketKey: row.ticket_key,
      calendarEventId: row.calendar_event_id,
      triggerEventId: row.trigger_event_id,
      provider: row.provider === 'gitlab' ? 'gitlab' : 'github',
      host: row.host,
      repo: row.repo,
      targetKind:
        row.target_kind === 'pr_comment' || row.target_kind === 'review_reply'
          ? (row.target_kind as AutomationOutboxTargetKind)
          : 'issue_comment',
      targetNumber: row.target_number,
      targetCommentId: row.target_comment_id,
      purpose:
        row.purpose === 'attention' || row.purpose === 'result'
          ? (row.purpose as AutomationOutboxPurpose)
          : 'acknowledgement',
      body: row.body,
      status:
        row.status === 'draft' ||
        row.status === 'sent' ||
        row.status === 'gone' ||
        row.status === 'failed' ||
        row.status === 'withdrawn'
          ? (row.status as AutomationOutboxStatus)
          : 'pending',
      attempts: row.attempts,
      nextRetryAt: row.next_retry_at,
      lastError: row.last_error,
      sentUrl: row.sent_url,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  enqueueOutboxItemIfNew(input: {
    id: string
    calendarEventId?: string | null
    triggerEventId?: string | null
    provider: RepositoryProvider
    host?: string | null
    repo: string
    targetKind: AutomationOutboxTargetKind
    targetNumber: number
    targetCommentId?: string | null
    purpose: AutomationOutboxPurpose
    body: string
    status: 'draft' | 'pending'
    nowMs?: number
  }): { inserted: boolean; item: AutomationOutboxRecord } {
    const now = input.nowMs ?? Date.now()
    return this.runInTransaction(() => {
      const { host, repo, ticketKey } = outboxTarget(input, input.targetNumber, input.targetKind)
      // Keep legacy markers stable. A caller's event ID is only idempotent on its own ticket.
      let id = input.id
      let existing = this.getOutboxItem(id)
      while (existing && existing.ticketKey !== ticketKey) {
        id = `${id}:${createHash('sha256').update(ticketKey).digest('hex').slice(0, 16)}`
        existing = this.getOutboxItem(id)
      }
      if (existing) return { inserted: false, item: existing }
      this.db
        .prepare(
          `
          INSERT INTO automation_outbox (
            id, ticket_key, calendar_event_id, trigger_event_id,
            provider, host, repo, target_kind, target_number, target_comment_id,
            purpose, body, status, attempts, next_retry_at, last_error, sent_url,
            created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, ?, ?)
          `
        )
        .run(
          id,
          ticketKey,
          input.calendarEventId ?? null,
          input.triggerEventId ?? null,
          input.provider,
          host ?? null,
          repo,
          input.targetKind,
          input.targetNumber,
          input.targetCommentId ?? null,
          input.purpose,
          input.body,
          input.status,
          now,
          now
        )
      return { inserted: true, item: this.getOutboxItem(id)! }
    })
  }

  getOutboxItem(id: string): AutomationOutboxRecord | null {
    const row = this.db
      .prepare('SELECT * FROM automation_outbox WHERE id = ?')
      .get(id) as unknown as OutboxRow | undefined
    return row ? this.mapOutboxRow(row) : null
  }

  listOutboxItems(opts?: {
    status?: AutomationOutboxStatus | AutomationOutboxStatus[]
    calendarEventId?: string
    limit?: number
  }): AutomationOutboxRecord[] {
    const limit = Math.max(1, Math.min(200, opts?.limit ?? 100))
    const conditions: string[] = []
    const params: Array<string | number> = []
    if (opts?.calendarEventId) {
      conditions.push('calendar_event_id = ?')
      params.push(opts.calendarEventId)
    }
    if (opts?.status) {
      const statuses = Array.isArray(opts.status) ? opts.status : [opts.status]
      if (statuses.length > 0) {
        conditions.push(`status IN (${statuses.map(() => '?').join(',')})`)
        params.push(...statuses)
      }
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = this.db
      .prepare(`SELECT * FROM automation_outbox ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(...params, limit) as unknown as OutboxRow[]
    return rows.map((r) => this.mapOutboxRow(r))
  }

  /** The review queue must stay reachable in send order, independent of recent history. */
  listOutboxReviewItems(): AutomationOutboxReviewItem[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM automation_outbox
        WHERE status IN ('draft', 'failed', 'pending')
        ORDER BY created_at ASC, rowid ASC
      `)
      .iterate() as unknown as Iterable<OutboxRow>

    // Mirror hasEarlierUnsentOutbox in a single pass strictly per canonical ticket_key.
    // Only drafts require manual action to unblock later replies on the same ticket.
    const review: AutomationOutboxReviewItem[] = []
    const firstDraft = new Map<string, AutomationOutboxReviewItem>()
    const pendingTickets = new Set<string>()
    for (const row of rows) {
      const blocker = firstDraft.get(row.ticket_key)
      if (row.status === 'pending') {
        // Keep replies waiting on another reply, but omit ordinary background sends.
        const behindPending = pendingTickets.has(row.ticket_key)
        pendingTickets.add(row.ticket_key)
        if (!blocker && !behindPending) continue
        if (blocker) {
          blocker.blockedPendingCount = (blocker.blockedPendingCount ?? 0) + 1
        }
      }
      const item: AutomationOutboxReviewItem = this.mapOutboxRow(row)
      if (blocker) item.blockedByDraftId = blocker.id
      review.push(item)
      if (row.status === 'draft' && !blocker) {
        firstDraft.set(row.ticket_key, item)
      }
    }
    return review
  }

  listDueOutboxItems(nowMs = Date.now(), limit = 50, afterId?: string, ticketKey?: string): AutomationOutboxRecord[] {
    const cursor =
      afterId === undefined
        ? ''
        : 'AND (created_at, rowid) > (SELECT created_at, rowid FROM automation_outbox WHERE id = ?)'
    const params: Array<number | string> = [nowMs]
    if (ticketKey) params.push(ticketKey)
    if (afterId !== undefined) params.push(afterId)
    const rows = this.db
      .prepare(
        `
        SELECT * FROM automation_outbox
        WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
        ${ticketKey ? 'AND ticket_key = ?' : ''}
        ${cursor}
        ORDER BY created_at ASC, rowid ASC
        LIMIT ?
        `
      )
      .all(...params, limit) as unknown as OutboxRow[]
    return rows.map((r) => this.mapOutboxRow(r))
  }

  /** Strict ordering check: true if an earlier unsent item exists on the same ticket/thread. */
  hasEarlierUnsentOutbox(item: AutomationOutboxRecord): boolean {
    const row = this.db
      .prepare(
        `
        SELECT 1 FROM automation_outbox
        WHERE ticket_key = ?
          AND status IN ('draft', 'pending')
          AND (created_at, rowid) < (SELECT created_at, rowid FROM automation_outbox WHERE id = ?)
        LIMIT 1
        `
      )
      .get(item.ticketKey, item.id)
    return Boolean(row)
  }

  updateOutboxItem(
    id: string,
    patch: {
      body?: string
      status?: AutomationOutboxStatus
      attempts?: number
      nextRetryAt?: number | null
      lastError?: string | null
      sentUrl?: string | null
      nowMs?: number
    }
  ): AutomationOutboxRecord | null {
    const existing = this.getOutboxItem(id)
    if (!existing) return null
    const now = patch.nowMs ?? Date.now()
    this.db
      .prepare(
        `
        UPDATE automation_outbox
        SET body = ?,
            status = ?,
            attempts = ?,
            next_retry_at = ?,
            last_error = ?,
            sent_url = ?,
            updated_at = ?
        WHERE id = ?
        `
      )
      .run(
        patch.body !== undefined ? patch.body : existing.body,
        patch.status ?? existing.status,
        patch.attempts !== undefined ? patch.attempts : existing.attempts,
        patch.nextRetryAt !== undefined ? patch.nextRetryAt : existing.nextRetryAt,
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        patch.sentUrl !== undefined ? patch.sentUrl : existing.sentUrl,
        now,
        id
      )
    return this.getOutboxItem(id)
  }
}
