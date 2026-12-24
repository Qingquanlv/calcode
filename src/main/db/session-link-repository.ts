import type { DatabaseSync } from 'node:sqlite'
import type { CachedSummary, SessionStatus, ToolType } from '../../shared/types'
import type { RunInTransaction } from './schema'

export interface SessionLink {
  tool: ToolType
  sessionId: string
  needsRebind?: boolean
}

export interface TaskSessionLinks {
  bindings: SessionLink[]
  exclusions: SessionLink[]
}

interface SummaryRow {
  tool: ToolType
  session_id: string
  last_message_ts: number
  goal: string
  progress: string
  pending_or_question: string
  status_hint: SessionStatus | null
  generated_at: number
}

interface SettingRow {
  value: string
}

export class SessionLinkRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly runInTransaction: RunInTransaction
  ) {}

  hasPendingAntigravityBindings(): boolean {
    return Boolean(
      this.db
        .prepare(`
      SELECT 1 FROM task_session_bindings WHERE legacy_antigravity = 'pending' LIMIT 1
    `)
        .get()
    )
  }

  /** A launch receipt proves ownership only for its own event. Manual links wait for both indexes. */
  resolveLegacyAntigravityBindings(sources?: {
    desktop: ReadonlySet<string>
    cli: ReadonlySet<string>
  }): void {
    this.runInTransaction(() => {
      const pending = this.db
        .prepare(`
        SELECT link.task_key, link.session_id, a.event_id IS NOT NULL AS launched,
          EXISTS (SELECT 1 FROM task_session_bindings b
                  WHERE b.task_key = link.task_key AND b.tool = 'agy' AND b.session_id = link.session_id) AS has_agy_binding,
          EXISTS (SELECT 1 FROM task_session_exclusions e
                  WHERE e.task_key = link.task_key AND e.tool = 'agy' AND e.session_id = link.session_id) AS has_agy_exclusion
        FROM task_session_bindings link
        LEFT JOIN calendar_event_automation a ON a.event_id = link.bound_event_id
          AND a.agent_tool = 'agy' AND a.created_session_id = link.session_id
        WHERE link.legacy_antigravity = 'pending'
      `)
        .all() as unknown as Array<{
        task_key: string
        session_id: string
        launched: number
        has_agy_binding: number
        has_agy_exclusion: number
      }>
      const resolve = this.db.prepare(`
        UPDATE task_session_bindings SET tool = ?, legacy_antigravity = ?
        WHERE task_key = ? AND tool = 'antigravity' AND session_id = ?
      `)
      const deleteLegacyBinding = this.db.prepare(`
        DELETE FROM task_session_bindings
        WHERE task_key = ? AND tool = 'antigravity' AND session_id = ?
      `)
      const deleteDuplicateCompletion = this.db.prepare(`
        DELETE FROM gantt_completions
        WHERE task_key = ? AND tool = 'antigravity' AND session_id = ?
          AND EXISTS (
            SELECT 1 FROM gantt_completions existing
            WHERE existing.task_key = gantt_completions.task_key
              AND existing.tool = 'agy'
              AND existing.session_id = gantt_completions.session_id
          )
      `)
      const moveCompletion = this.db.prepare(`
        UPDATE gantt_completions SET tool = 'agy'
        WHERE task_key = ? AND tool = 'antigravity' AND session_id = ?
      `)
      const migrateCompletion = (taskKey: string, id: string) => {
        deleteDuplicateCompletion.run(taskKey, id)
        moveCompletion.run(taskKey, id)
      }
      for (const {
        task_key: taskKey,
        session_id: id,
        launched,
        has_agy_binding,
        has_agy_exclusion
      } of pending) {
        if (launched && has_agy_binding) {
          deleteLegacyBinding.run(taskKey, id)
          migrateCompletion(taskKey, id)
        } else if (has_agy_binding || has_agy_exclusion) {
          resolve.run('antigravity', null, taskKey, id)
        } else if (!launched && sources?.desktop.has(id)) {
          resolve.run('antigravity', sources.cli.has(id) ? 'ambiguous' : null, taskKey, id)
        } else if (launched || sources?.cli.has(id)) {
          resolve.run('agy', null, taskKey, id)
          migrateCompletion(taskKey, id)
        } else if (sources) {
          // Both readable indexes were scanned without finding this session; finalize so refreshes do not rescan forever.
          resolve.run('antigravity', null, taskKey, id)
        }
      }
    })
  }

  /**
   * Adds a manual 1:N session binding for a task and clears any matching exclusion tombstone.
   */
  addManualBinding(taskKey: string, tool: ToolType, sessionId: string, eventId?: string): void {
    const now = Date.now()
    this.runInTransaction(() => {
      this.insertBinding(taskKey, tool, sessionId, now, eventId)
      this.deleteExclusionInternal(taskKey, tool, sessionId)
    })
  }

  /**
   * Replaces an existing or auto-matched session binding with a new manual binding,
   * recording an exclusion tombstone for the old session when applicable.
   */
  replaceManualBinding(
    taskKey: string,
    oldTool: ToolType | null,
    oldSessionId: string | null,
    newTool: ToolType,
    newSessionId: string
  ): void {
    const now = Date.now()
    this.runInTransaction(() => {
      if (oldTool !== null && oldSessionId !== null) {
        this.deleteBindingInternal(taskKey, oldTool, oldSessionId)
        if (oldTool !== newTool || oldSessionId !== newSessionId) {
          this.insertExclusionInternal(taskKey, oldTool, oldSessionId, now)
        }
      }
      this.insertBinding(taskKey, newTool, newSessionId, now)
      this.deleteExclusionInternal(taskKey, newTool, newSessionId)
    })
  }

  /**
   * Removes a manual binding if present and records an exclusion tombstone so auto-matching
   * will not resurrect the unbound session for this task.
   */
  removeBinding(taskKey: string, tool: ToolType, sessionId: string): void {
    const now = Date.now()
    this.runInTransaction(() => {
      this.deleteBindingInternal(taskKey, tool, sessionId)
      this.insertExclusionInternal(taskKey, tool, sessionId, now)
    })
  }

  insertBinding(
    taskKey: string,
    tool: ToolType,
    sessionId: string,
    createdAt: number,
    eventId?: string
  ): void {
    // Record the selected event so migrations never infer ownership from a title.
    this.db
      .prepare(`
      INSERT INTO task_session_bindings (task_key, tool, session_id, created_at, bound_event_id)
      VALUES (?, ?, ?, ?, COALESCE(?, (
        SELECT MIN(event_id) FROM task_planned_blocks WHERE task_key = ? AND removed = 0 HAVING COUNT(*) = 1
      )))
      ON CONFLICT(task_key, tool, session_id) DO UPDATE SET
        bound_event_id = excluded.bound_event_id, legacy_antigravity = NULL
    `)
      .run(taskKey, tool, sessionId, createdAt, eventId ?? null, taskKey)
  }

  private deleteBindingInternal(taskKey: string, tool: ToolType, sessionId: string): void {
    this.db
      .prepare(
        `
        DELETE FROM task_session_bindings
        WHERE task_key = ? AND tool = ? AND session_id = ?
      `
      )
      .run(taskKey, tool, sessionId)
  }

  /** Keep the session visible, but a new owner must confirm it before native writes. */
  requireCalendarRebind(eventId: string): void {
    this.db
      .prepare(`
      UPDATE task_session_bindings SET bound_event_id = NULL
      WHERE task_key = (SELECT task_key FROM task_planned_blocks WHERE event_id = ?) AND bound_event_id = ?
    `)
      .run(eventId, eventId)
    // A committed receipt must still prevent retries, including after a crash
    // between saving the receipt and binding it to the previous owner.
    this.db
      .prepare(`
      UPDATE calendar_event_automation SET status = 'created'
      WHERE event_id = ? AND status = 'running' AND created_session_id IS NOT NULL
    `)
      .run(eventId)
  }

  private insertExclusionInternal(
    taskKey: string,
    tool: ToolType,
    sessionId: string,
    excludedAt: number
  ): void {
    this.db
      .prepare(
        `
        INSERT INTO task_session_exclusions (task_key, tool, session_id, excluded_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(task_key, tool, session_id) DO UPDATE SET
          excluded_at = excluded.excluded_at
      `
      )
      .run(taskKey, tool, sessionId, excludedAt)
  }

  private deleteExclusionInternal(taskKey: string, tool: ToolType, sessionId: string): void {
    this.db
      .prepare(
        `
        DELETE FROM task_session_exclusions
        WHERE task_key = ? AND tool = ? AND session_id = ?
      `
      )
      .run(taskKey, tool, sessionId)
  }

  /** Ownership is independent of the visible window, loaded sessions and title matches. */
  listSessionLinks(taskKey?: string): Map<string, TaskSessionLinks> {
    const filter = taskKey === undefined ? '' : 'WHERE task_key = :taskKey'
    const rows = this.db
      .prepare(`
      SELECT task_key, tool, session_id, 'bindings' AS kind, rowid AS position,
        link.legacy_antigravity IS 'ambiguous' OR
        EXISTS (SELECT 1 FROM task_planned_blocks WHERE task_key = link.task_key AND removed = 0) AND NOT EXISTS (
          SELECT 1 FROM task_planned_blocks b
          WHERE b.event_id = link.bound_event_id AND b.task_key = link.task_key AND b.removed = 0
        ) AS needs_rebind
      FROM task_session_bindings link ${filter}
      UNION ALL
      SELECT task_key, tool, session_id, 'exclusions', NULL, 0
      FROM task_session_exclusions ${filter}
      ORDER BY position, tool, session_id
    `)
      .iterate(taskKey === undefined ? {} : { taskKey }) as unknown as Iterable<{
      task_key: string
      tool: ToolType
      session_id: string
      kind: keyof TaskSessionLinks
      needs_rebind: number
    }>
    const links = new Map<string, TaskSessionLinks>()
    for (const row of rows) {
      let task = links.get(row.task_key)
      if (!task) {
        task = { bindings: [], exclusions: [] }
        links.set(row.task_key, task)
      }
      task[row.kind].push({
        tool: row.tool,
        sessionId: row.session_id,
        ...(row.needs_rebind ? { needsRebind: true } : {})
      })
    }
    return links
  }

  getBindingsForTask(taskKey: string): SessionLink[] {
    return this.listSessionLinks(taskKey).get(taskKey)?.bindings ?? []
  }

  getExclusionsForTask(taskKey: string): SessionLink[] {
    return this.listSessionLinks(taskKey).get(taskKey)?.exclusions ?? []
  }

  /**
   * Returns a cached session summary only when the stored lastMessageTs matches
   * the session's current lastMessageTs; returns null if missing or stale.
   */
  getCachedSummary(
    tool: ToolType,
    sessionId: string,
    lastMessageTs: number
  ): CachedSummary | null {
    const row = this.db
      .prepare(
        `
        SELECT tool, session_id, last_message_ts, goal, progress,
               pending_or_question, status_hint, generated_at
        FROM session_summaries
        WHERE tool = ? AND session_id = ? AND last_message_ts = ?
      `
      )
      .get(tool, sessionId, lastMessageTs) as unknown as SummaryRow | undefined

    if (!row) return null

    const summary: CachedSummary = {
      tool: row.tool,
      sessionId: row.session_id,
      lastMessageTs: row.last_message_ts,
      goal: row.goal,
      progress: row.progress,
      pendingOrQuestion: row.pending_or_question,
      generatedAt: row.generated_at
    }
    if (row.status_hint !== null) {
      summary.statusHint = row.status_hint
    }
    return summary
  }

  /** Persists or updates the cached AI summary for a session. */
  saveCachedSummary(summary: CachedSummary): void {
    this.db
      .prepare(
        `
        INSERT INTO session_summaries (
          tool, session_id, last_message_ts, goal, progress,
          pending_or_question, status_hint, generated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tool, session_id) DO UPDATE SET
          last_message_ts = excluded.last_message_ts,
          goal = excluded.goal,
          progress = excluded.progress,
          pending_or_question = excluded.pending_or_question,
          status_hint = excluded.status_hint,
          generated_at = excluded.generated_at
      `
      )
      .run(
        summary.tool,
        summary.sessionId,
        summary.lastMessageTs,
        summary.goal,
        summary.progress,
        summary.pendingOrQuestion,
        summary.statusHint ?? null,
        summary.generatedAt
      )
  }

  /** Reads a persisted application setting value by key. */
  getSetting(key: string): string | null {
    const row = this.db
      .prepare(
        `
        SELECT value
        FROM app_settings
        WHERE key = ?
      `
      )
      .get(key) as unknown as SettingRow | undefined

    return row ? row.value : null
  }

  /** Upserts a persisted application setting value by key. */
  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
        WHERE app_settings.value <> excluded.value
      `
      )
      .run(key, value, Date.now())
  }

  getLocalCompletion(
    taskKey: string,
    tool: ToolType | null,
    sessionId: string | null
  ): number | undefined {
    return this.db
      .prepare(`
      SELECT completed_at FROM gantt_completions WHERE task_key = ? AND tool = ? AND session_id = ?
    `)
      .get(taskKey, tool ?? '', sessionId ?? '')?.completed_at as number | undefined
  }

  /** Snapshot local overrides once for a complete board read. */
  getLocalCompletions() {
    const times = new Map<string, number>()
    const rows = this.db.prepare('SELECT * FROM gantt_completions').iterate()
    for (const row of rows) {
      times.set(JSON.stringify([row.task_key, row.tool, row.session_id]), Number(row.completed_at))
    }
    return (taskKey: string, tool: ToolType | null, sessionId: string | null) =>
      times.get(JSON.stringify([taskKey, tool ?? '', sessionId ?? '']))
  }

  // Empty identities are reserved for the unlinked row. A future binding must
  // not inherit that row's completion or a sibling session's completion.
  setLocalCompletion(
    taskKey: string,
    tool: ToolType | null,
    sessionId: string | null,
    at: number | null
  ): void {
    if (at === null) {
      this.db
        .prepare('DELETE FROM gantt_completions WHERE task_key = ? AND tool = ? AND session_id = ?')
        .run(taskKey, tool ?? '', sessionId ?? '')
    } else {
      this.db
        .prepare('INSERT OR IGNORE INTO gantt_completions VALUES (?, ?, ?, ?)')
        .run(taskKey, tool ?? '', sessionId ?? '', at)
    }
  }

  /** Marks or clears local completion for all bound sessions of a task (or its unlinked row). */
  setTaskLocalCompletion(taskKey: string, completed: boolean, completedAt?: number): void {
    if (!completed) {
      this.db.prepare('DELETE FROM gantt_completions WHERE task_key = ?').run(taskKey)
      return
    }
    const at = completedAt ?? Date.now()
    const exists = this.db.prepare('SELECT 1 FROM tasks WHERE task_key = ?').get(taskKey)
    if (!exists) return
    const bindings = this.db
      .prepare('SELECT tool, session_id FROM task_session_bindings WHERE task_key = ?')
      .all(taskKey) as unknown as Array<{ tool: ToolType; session_id: string }>
    if (bindings.length === 0) {
      this.setLocalCompletion(taskKey, null, null, at)
      return
    }
    for (const binding of bindings) {
      this.setLocalCompletion(taskKey, binding.tool, binding.session_id, at)
    }
  }

  /**
   * Returns calendar event IDs explicitly marked locally completed in `gantt_completions`
   * (either an unlinked manual block completion or all bound sessions completed).
   */
  listCompletedManualEventIds(): Set<string> {
    const rows = this.db
      .prepare(
        `
        SELECT b.event_id
        FROM task_planned_blocks b
        WHERE b.removed = 0
          AND (
            (
              NOT EXISTS (SELECT 1 FROM task_session_bindings sb WHERE sb.task_key = b.task_key)
              AND EXISTS (
                SELECT 1 FROM gantt_completions gc
                WHERE gc.task_key = b.task_key AND gc.tool = '' AND gc.session_id = ''
              )
            )
            OR (
              EXISTS (SELECT 1 FROM task_session_bindings sb WHERE sb.task_key = b.task_key)
              AND NOT EXISTS (
                SELECT 1 FROM task_session_bindings sb
                WHERE sb.task_key = b.task_key
                  AND NOT EXISTS (
                    SELECT 1 FROM gantt_completions gc
                    WHERE gc.task_key = sb.task_key AND gc.tool = sb.tool AND gc.session_id = sb.session_id
                  )
              )
            )
          )
        `
      )
      .all() as unknown as Array<{ event_id: string }>
    return new Set(rows.map((r) => r.event_id))
  }
}
