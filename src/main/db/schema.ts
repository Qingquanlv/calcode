import type { DatabaseSync } from 'node:sqlite'
import { t } from '../../shared/i18n'
import { outboxTarget } from '../../shared/outbox-policy'
import {
  isTaskPriority,
  type AutomationOutboxTargetKind,
  type RepositoryProvider,
  type TaskPriority
} from '../../shared/types'

export type RunInTransaction = <T>(fn: () => T) => T

// Keep this predicate in sync with isSubtaskClosed, including legacy NULL states.
export const OPEN_AUTOMATION_SQL = `closed_at IS NULL AND
  (run_state IS NULL OR run_state NOT IN ('completed', 'cancelled', 'dropped'))`

export function assertTaskPriority(value: unknown): asserts value is TaskPriority {
  if (!isTaskPriority(value)) {
    throw new Error(t('无效的任务优先级，仅支持 P0 / P1 / P2'))
  }
}

export function initSchema(
  db: DatabaseSync,
  runInTransaction: RunInTransaction,
  resolveLegacyAntigravityBindings?: () => void
): { ftsEnabled: boolean } {
  db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        task_key TEXT PRIMARY KEY,
        project_name TEXT NOT NULL,
        task_title TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_planned_blocks (
        event_id TEXT PRIMARY KEY,
        task_key TEXT NOT NULL REFERENCES tasks(task_key) ON DELETE CASCADE,
        start_at INTEGER NOT NULL,
        end_at INTEGER NOT NULL,
        calendar_name TEXT NOT NULL,
        removed INTEGER NOT NULL DEFAULT 0,
        explicit_task INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_planned_blocks_task_key
        ON task_planned_blocks(task_key);

      DROP INDEX IF EXISTS idx_planned_blocks_window;

      CREATE TABLE IF NOT EXISTS task_session_bindings (
        task_key TEXT NOT NULL,
        tool TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        bound_event_id TEXT,
        legacy_antigravity TEXT,
        PRIMARY KEY (task_key, tool, session_id)
      );

      CREATE INDEX IF NOT EXISTS idx_bindings_bound_event_id
        ON task_session_bindings(bound_event_id);

      CREATE TABLE IF NOT EXISTS task_session_exclusions (
        task_key TEXT NOT NULL,
        tool TEXT NOT NULL,
        session_id TEXT NOT NULL,
        excluded_at INTEGER NOT NULL,
        PRIMARY KEY (task_key, tool, session_id)
      );

      CREATE TABLE IF NOT EXISTS session_summaries (
        tool TEXT NOT NULL,
        session_id TEXT NOT NULL,
        last_message_ts INTEGER NOT NULL,
        goal TEXT NOT NULL,
        progress TEXT NOT NULL,
        pending_or_question TEXT NOT NULL,
        status_hint TEXT,
        generated_at INTEGER NOT NULL,
        PRIMARY KEY (tool, session_id)
      );

      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_chat_messages (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        session_id TEXT,
        thread_id TEXT,
        trigger_source_json TEXT,
        provider TEXT,
        account_id TEXT,
        model TEXT,
        skill_id TEXT,
        attached_rows_json TEXT,
        attached_events_json TEXT,
        attached_images_json TEXT,
        referenced_rows_json TEXT,
        tool_trace_json TEXT,
        actions_json TEXT,
        undo_json TEXT,
        undone INTEGER NOT NULL DEFAULT 0,
        handoff_receipt_json TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_task_chat_created_at
        ON task_chat_messages(created_at ASC);

      CREATE TABLE IF NOT EXISTS session_chat_attachments (
        storage_name TEXT PRIMARY KEY,
        tool TEXT NOT NULL,
        session_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS calendar_events_cache (
        event_id TEXT PRIMARY KEY,
        base_event_id TEXT NOT NULL,
        title TEXT NOT NULL,
        project_name TEXT,
        calendar_name TEXT NOT NULL,
        calendar_type TEXT NOT NULL,
        calendar_color TEXT,
        start_at INTEGER NOT NULL,
        end_at INTEGER NOT NULL,
        all_day INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT '',
        is_recurring INTEGER NOT NULL DEFAULT 0,
        occurrence_at INTEGER,
        is_read_only INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      DROP INDEX IF EXISTS idx_calendar_events_cache_range;

      CREATE TABLE IF NOT EXISTS remote_workers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        note TEXT,
        ssh_host TEXT NOT NULL,
        ssh_port INTEGER,
        ssh_user TEXT,
        identity_file TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_platform TEXT,
        last_hostname TEXT,
        last_node_version TEXT,
        last_worker_version TEXT,
        last_connected_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_remote_workers_name
        ON remote_workers(name);

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        worker_id TEXT,
        pre_run_prompt TEXT,
        execution_skill TEXT,
        delivery_mode TEXT NOT NULL DEFAULT 'local_only',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_projects_name
        ON projects(name);

      CREATE TABLE IF NOT EXISTS calendar_event_automation (
        event_id TEXT PRIMARY KEY,
        project_id TEXT,
        project_name TEXT,
        project_path TEXT,
        tag_id TEXT,
        tag_name TEXT,
        priority TEXT NOT NULL DEFAULT 'P1',
        source_kind TEXT NOT NULL DEFAULT 'manual',
        source_ref TEXT,
        source_url TEXT,
        description TEXT,
        agent_tool TEXT,
        agent_model TEXT,
        agent_effort TEXT,
        auto_create_session INTEGER NOT NULL DEFAULT 0,
        create_worktree INTEGER NOT NULL DEFAULT 0,
        worktree_mode TEXT NOT NULL DEFAULT 'isolated',
        base_branch TEXT,
        worktree_path TEXT,
        worktree_branch TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_session_id TEXT,
        last_error TEXT,
        triggered_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      DROP INDEX IF EXISTS idx_calendar_automation_status;
      DROP INDEX IF EXISTS idx_session_owner;
      DROP INDEX IF EXISTS idx_launch_owner;

      CREATE TABLE IF NOT EXISTS gantt_completions (
        task_key TEXT NOT NULL REFERENCES tasks(task_key) ON DELETE CASCADE,
        tool TEXT NOT NULL,
        session_id TEXT NOT NULL,
        completed_at INTEGER NOT NULL,
        PRIMARY KEY (task_key, tool, session_id)
      );

      CREATE TABLE IF NOT EXISTS tags (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        project_id TEXT,
        project_name TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_tags_updated
        ON tags(updated_at DESC);

      CREATE TABLE IF NOT EXISTS github_trigger_bindings (
        id TEXT PRIMARY KEY,
        name TEXT,
        repo TEXT NOT NULL,
        project_id TEXT,
        project_name TEXT,
        project_path TEXT,
        default_branch TEXT NOT NULL DEFAULT 'main',
        enabled INTEGER NOT NULL DEFAULT 1,
        trust_mode TEXT NOT NULL DEFAULT 'observe',
        listen_issues INTEGER NOT NULL DEFAULT 1,
        listen_prs INTEGER NOT NULL DEFAULT 1,
        listen_comments INTEGER NOT NULL DEFAULT 1,
        listen_ci INTEGER NOT NULL DEFAULT 1,
        labels_json TEXT NOT NULL DEFAULT '[]',
        allowed_humans_json TEXT NOT NULL DEFAULT '[]',
        allowed_bots_json TEXT NOT NULL DEFAULT '[]',
        auto_create_session INTEGER NOT NULL DEFAULT 1,
        create_worktree INTEGER NOT NULL DEFAULT 1,
        agent_tool TEXT,
        agent_model TEXT,
        agent_effort TEXT,
        default_duration_min INTEGER NOT NULL DEFAULT 45,
        ci_urgent INTEGER NOT NULL DEFAULT 1,
        poll_interval_sec INTEGER NOT NULL DEFAULT 180,
        baseline_at INTEGER NOT NULL,
        last_poll_at INTEGER,
        last_ci_state_json TEXT,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS github_trigger_events (
        id TEXT PRIMARY KEY,
        binding_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        external_id TEXT NOT NULL UNIQUE,
        thread_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        sender_login TEXT NOT NULL DEFAULT '',
        sender_type TEXT NOT NULL DEFAULT 'human',
        addressed INTEGER NOT NULL DEFAULT 0,
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        labels_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'new',
        decision_outcome TEXT,
        decision_reason TEXT,
        rule_assessments_json TEXT NOT NULL DEFAULT '[]',
        work_task_id TEXT,
        calendar_event_ids_json TEXT NOT NULL DEFAULT '[]',
        chat_message_id TEXT,
        merged_into_event_id TEXT,
        event_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      DROP INDEX IF EXISTS idx_github_events_binding_time;

      CREATE INDEX IF NOT EXISTS idx_github_events_status_time
        ON github_trigger_events(status, updated_at DESC);

      CREATE INDEX IF NOT EXISTS idx_github_events_external_nocase
        ON github_trigger_events(external_id COLLATE NOCASE);

      CREATE INDEX IF NOT EXISTS idx_github_events_thread_time
        ON github_trigger_events(thread_id COLLATE NOCASE, event_at);

      CREATE TABLE IF NOT EXISTS chat_sessions (
        session_id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL DEFAULT 'main',
        status TEXT NOT NULL DEFAULT 'active',
        day_bucket TEXT NOT NULL,
        compaction_summary TEXT,
        compacted_through_seq INTEGER NOT NULL DEFAULT 0,
        compaction_count INTEGER NOT NULL DEFAULT 0,
        last_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        frozen_memory_snapshot TEXT,
        memory_flushed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_sessions_key_status
        ON chat_sessions(session_key, status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS chat_transcript_entries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT,
        tool_calls_json TEXT,
        tool_call_id TEXT,
        tool_name TEXT,
        exclude_from_context INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chat_transcript_session_seq
        ON chat_transcript_entries(session_id, seq ASC);

      CREATE INDEX IF NOT EXISTS idx_chat_transcript_created_at
        ON chat_transcript_entries(created_at DESC);

      CREATE TABLE IF NOT EXISTS triage_analysis_cache (
        tool TEXT NOT NULL,
        session_id TEXT NOT NULL,
        last_message_ts INTEGER NOT NULL,
        blocker_summary TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        risk_reason TEXT NOT NULL DEFAULT '',
        recommended_reply TEXT NOT NULL DEFAULT '',
        quick_options_json TEXT NOT NULL DEFAULT '[]',
        model TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tool, session_id, last_message_ts)
      );

      CREATE TABLE IF NOT EXISTS triage_item_state (
        tool TEXT NOT NULL,
        session_id TEXT NOT NULL,
        priority_override TEXT,
        snoozed_until INTEGER,
        dismissed_message_ts INTEGER,
        last_replied_message_ts INTEGER,
        last_replied_at INTEGER,
        last_reply_error TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (tool, session_id)
      );
    `)

  // Native SQLite FTS5 with trigram tokenizer (built into Electron 45 / Node 24 SQLite 3.54+)
  let ftsEnabled = false
  try {
    db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS chat_transcript_fts USING fts5(
          content,
          session_id UNINDEXED,
          role UNINDEXED,
          entry_seq UNINDEXED,
          tokenize = 'trigram'
        );
        CREATE TRIGGER IF NOT EXISTS trg_chat_transcript_fts_delete
        AFTER DELETE ON chat_transcript_entries
        BEGIN
          DELETE FROM chat_transcript_fts WHERE entry_seq = OLD.seq;
        END;
      `)
    ftsEnabled = true
  } catch {
    ftsEnabled = false
  }

  const hasLegacyTaskMeta = Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'task_meta'`).get()
  )
  if (hasLegacyTaskMeta) {
    db.exec(`
        INSERT OR IGNORE INTO gantt_completions (task_key, tool, session_id, completed_at)
        SELECT tm.task_key, sb.tool, sb.session_id, COALESCE(tm.completed_at, tm.updated_at)
        FROM task_meta tm
        JOIN tasks t ON t.task_key = tm.task_key
        JOIN task_session_bindings sb ON sb.task_key = tm.task_key
        WHERE tm.manual_status = 'completed';

        INSERT OR IGNORE INTO gantt_completions (task_key, tool, session_id, completed_at)
        SELECT tm.task_key, '', '', COALESCE(tm.completed_at, tm.updated_at)
        FROM task_meta tm
        JOIN tasks t ON t.task_key = tm.task_key
        WHERE tm.manual_status = 'completed'
          AND NOT EXISTS (SELECT 1 FROM task_session_bindings sb WHERE sb.task_key = tm.task_key);

        DROP TABLE task_meta;
      `)
  }

  // Backfill new columns on existing task_chat_messages tables cleanly
  const taskChatCols = db
    .prepare(`PRAGMA table_info(task_chat_messages)`)
    .all() as unknown as Array<{ name: string }>
  const colNames = new Set(taskChatCols.map((c) => c.name))
  if (!colNames.has('actions_json')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN actions_json TEXT;`)
  }
  if (!colNames.has('undo_json')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN undo_json TEXT;`)
  }
  if (!colNames.has('undone')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN undone INTEGER NOT NULL DEFAULT 0;`)
  }
  if (!colNames.has('tool_trace_json')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN tool_trace_json TEXT;`)
  }
  if (!colNames.has('skill_id')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN skill_id TEXT;`)
  }
  if (!colNames.has('session_id')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN session_id TEXT;`)
  }
  if (!colNames.has('trigger_source_json')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN trigger_source_json TEXT;`)
  }
  if (!colNames.has('attached_events_json')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN attached_events_json TEXT;`)
  }
  if (!colNames.has('thread_id')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN thread_id TEXT;`)
  }
  if (!colNames.has('attached_images_json')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN attached_images_json TEXT;`)
  }
  if (!colNames.has('handoff_receipt_json')) {
    db.exec(`ALTER TABLE task_chat_messages ADD COLUMN handoff_receipt_json TEXT;`)
  }
  db.exec(`
      CREATE INDEX IF NOT EXISTS idx_task_chat_thread_created
        ON task_chat_messages(thread_id, created_at DESC);
    `)

  const events = db.prepare('PRAGMA table_info(calendar_events_cache)').all()
  if (!events.some((c) => c.name === 'review_scope')) {
    db.exec('ALTER TABLE calendar_events_cache ADD COLUMN review_scope TEXT')
  }
  if (events.some((c) => c.name === 'display_title')) {
    db.exec('ALTER TABLE calendar_events_cache DROP COLUMN display_title')
  }

  const blocks = db.prepare('PRAGMA table_info(task_planned_blocks)').all()
  if (!blocks.some((c) => c.name === 'removed')) {
    db.exec('ALTER TABLE task_planned_blocks ADD COLUMN removed INTEGER NOT NULL DEFAULT 0')
  }

  if (!blocks.some((c) => c.name === 'explicit_task')) {
    db.exec('ALTER TABLE task_planned_blocks ADD COLUMN explicit_task INTEGER NOT NULL DEFAULT 0')
  }

  const bindings = db.prepare('PRAGMA table_info(task_session_bindings)').all()
  if (!bindings.some((c) => c.name === 'bound_event_id')) {
    db.exec('ALTER TABLE task_session_bindings ADD COLUMN bound_event_id TEXT')
  }

  const transcriptCols = db.prepare('PRAGMA table_info(chat_transcript_entries)').all()
  if (!transcriptCols.some((c) => c.name === 'exclude_from_context')) {
    // Older versions saved the full GitHub prompt, tool calls and reply in the
    // private transcript. Identify the generated header even after UI history
    // was cleared. Keep the original rows and rebuild only affected summaries.
    const legacyHeader = [
      '【GitHub 自动化触发事件 · 请一次性完成评估、拆解与本地日历排单】',
      '- 事件 ID: ghe-????????-???',
      '- 仓库: *',
      '- 线程标识 (sourceRef): *'
    ].join('\n')
    db.exec('ALTER TABLE chat_transcript_entries ADD COLUMN exclude_from_context INTEGER NOT NULL DEFAULT 0')
    db.prepare(`
        UPDATE chat_transcript_entries SET exclude_from_context = 1
        WHERE (session_id, turn_id) IN (
          SELECT session_id, turn_id FROM chat_transcript_entries WHERE role = 'user' AND content GLOB ?
        )
      `).run(legacyHeader)
    db.exec(`
        UPDATE chat_sessions SET compaction_summary = NULL, compacted_through_seq = 0,
          compaction_count = 0, last_prompt_tokens = 0
        WHERE status = 'active' AND EXISTS (
          SELECT 1 FROM chat_transcript_entries e
          WHERE e.session_id = chat_sessions.session_id AND e.seq <= chat_sessions.compacted_through_seq
            AND e.exclude_from_context = 1
        )
      `)
  }

  const autoCols = db
    .prepare(`PRAGMA table_info(calendar_event_automation)`)
    .all() as unknown as Array<{ name: string }>
  const autoColNames = new Set(autoCols.map((c) => c.name))
  const addAutoCol = (name: string, ddl: string) => {
    if (!autoColNames.has(name)) {
      db.exec(`ALTER TABLE calendar_event_automation ADD COLUMN ${name} ${ddl};`)
    }
  }
  addAutoCol('tag_id', 'TEXT')
  addAutoCol('tag_name', 'TEXT')
  addAutoCol('priority', `TEXT NOT NULL DEFAULT 'P1'`)
  addAutoCol('source_kind', `TEXT NOT NULL DEFAULT 'manual'`)
  addAutoCol('source_ref', 'TEXT')
  addAutoCol('source_url', 'TEXT')
  addAutoCol('description', 'TEXT')
  addAutoCol('launch_mode', `TEXT NOT NULL DEFAULT 'scheduled'`)
  addAutoCol('run_state', 'TEXT')
  addAutoCol('binding_id', 'TEXT')
  addAutoCol('pre_run_prompt', 'TEXT')
  addAutoCol('execution_skill', 'TEXT')
  addAutoCol('delivery_mode', 'TEXT')
  addAutoCol('worker_summary', 'TEXT')
  addAutoCol('exit_code', 'INTEGER')
  addAutoCol('retry_count', 'INTEGER NOT NULL DEFAULT 0')
  addAutoCol('ci_fix_count', 'INTEGER NOT NULL DEFAULT 0')
  addAutoCol('last_ci_failure_sha', 'TEXT')
  addAutoCol('pr_provider', 'TEXT')
  addAutoCol('active_run_id', 'TEXT')
  addAutoCol('pr_repo', 'TEXT')
  addAutoCol('pr_number', 'INTEGER')
  addAutoCol('pr_url', 'TEXT')
  addAutoCol('pr_state', 'TEXT')
  addAutoCol('pr_ci_status', 'TEXT')
  addAutoCol('closed_reason', 'TEXT')
  addAutoCol('closed_at', 'INTEGER')
  addAutoCol('worktree_cleaned_at', 'INTEGER')
  addAutoCol('worker_id', 'TEXT')
  addAutoCol('allow_early_start', 'INTEGER NOT NULL DEFAULT 0')
  if (!autoColNames.has('handoff_gate')) {
    addAutoCol('handoff_gate', "TEXT CHECK (handoff_gate IN ('auto', 'human'))")
    // Only the original plan description's first line is a legacy marker. Never parse editable event notes.
    db.exec(`
      UPDATE calendar_event_automation SET handoff_gate =
        CASE rtrim(substr(description, 1, instr(description || char(10), char(10)) - 1), char(13))
          WHEN '[托管串联·主会话自动放行]' THEN 'auto'
          WHEN '[Managed chaining · Auto-advance]' THEN 'auto'
          WHEN '[关键节点·需人工确认]' THEN 'human'
          WHEN '[Key gate · Human review]' THEN 'human'
        END
      WHERE tag_id IS NOT NULL AND description IS NOT NULL AND source_kind = 'manual'
    `)
  }
  addAutoCol('depends_on_event_ids_json', `TEXT NOT NULL DEFAULT '[]'`)
  addAutoCol('worktree_mode', `TEXT NOT NULL DEFAULT 'isolated'`)

  // One-time migration from legacy work_tasks -> flat calendar_event_automation + lightweight tags
  const hasLegacyWorkTasks = Boolean(
    db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'work_tasks'`)
      .get()
  )
  if (hasLegacyWorkTasks) {
    db.exec(`
        INSERT OR IGNORE INTO tags (id, name, project_id, project_name, created_at, updated_at)
        SELECT id, title, project_id, project_name, created_at, updated_at
        FROM work_tasks
        WHERE trim(COALESCE(title, '')) != '';
      `)
    if (autoColNames.has('task_id')) {
      db.exec(`
          UPDATE calendar_event_automation
          SET
            tag_id = COALESCE(tag_id, task_id),
            tag_name = COALESCE(
              tag_name,
              (SELECT wt.title FROM work_tasks wt WHERE wt.id = calendar_event_automation.task_id),
              ${autoColNames.has('task_title') ? 'task_title' : 'NULL'}
            ),
            source_kind = CASE
              WHEN source_kind IS NULL OR source_kind = 'manual'
              THEN COALESCE((SELECT wt.source_kind FROM work_tasks wt WHERE wt.id = calendar_event_automation.task_id), 'manual')
              ELSE source_kind
            END,
            source_ref = COALESCE(
              source_ref,
              (SELECT wt.source_ref FROM work_tasks wt WHERE wt.id = calendar_event_automation.task_id)
            ),
            source_url = COALESCE(
              source_url,
              (SELECT wt.source_url FROM work_tasks wt WHERE wt.id = calendar_event_automation.task_id)
            ),
            description = COALESCE(
              description,
              (SELECT NULLIF(wt.description, '') FROM work_tasks wt WHERE wt.id = calendar_event_automation.task_id)
            ),
            priority = CASE
              WHEN priority IS NULL OR priority = '' OR priority = 'P1'
              THEN COALESCE(
                ${autoColNames.has('priority_override') ? "NULLIF(priority_override, '')," : ''}
                (SELECT wt.priority FROM work_tasks wt WHERE wt.id = calendar_event_automation.task_id),
                'P1'
              )
              ELSE priority
            END
          WHERE task_id IS NOT NULL;
        `)
    }
    if (autoColNames.has('priority_override')) {
      db.exec(`
          UPDATE calendar_event_automation
          SET
            priority = CASE
              WHEN priority_override IN ('P0', 'P1', 'P2') AND (priority IS NULL OR priority = '' OR priority = 'P1')
              THEN priority_override
              ELSE priority
            END,
            priority_override = NULL
          WHERE priority_override IS NOT NULL;
        `)
    }
    db.exec(`
        DROP INDEX IF EXISTS idx_work_tasks_source_ref;
        DROP INDEX IF EXISTS idx_open_github_tasks;
        DROP INDEX IF EXISTS idx_open_repository_tasks;
        DROP INDEX IF EXISTS idx_work_tasks_updated;
        DROP TABLE IF EXISTS work_tasks;
      `)
  } else if (autoColNames.has('priority_override')) {
    db.exec(`
        UPDATE calendar_event_automation
        SET
          priority = CASE
            WHEN priority_override IN ('P0', 'P1', 'P2') AND (priority IS NULL OR priority = '' OR priority = 'P1')
            THEN priority_override
            ELSE priority
          END,
          priority_override = NULL
        WHERE priority_override IS NOT NULL;
      `)
  }

  db.exec(`
      CREATE INDEX IF NOT EXISTS idx_calendar_automation_open
        ON calendar_event_automation(event_id) WHERE ${OPEN_AUTOMATION_SQL};
      CREATE INDEX IF NOT EXISTS idx_calendar_automation_session
        ON calendar_event_automation(agent_tool, created_session_id, updated_at DESC)
        WHERE created_session_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_calendar_automation_source_ref
        ON calendar_event_automation(source_kind, source_ref COLLATE NOCASE, project_id, updated_at)
        WHERE source_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_calendar_automation_tag_id
        ON calendar_event_automation(tag_id)
        WHERE tag_id IS NOT NULL;
    `)

  const projectCols = db
    .prepare(`PRAGMA table_info(projects)`)
    .all() as unknown as Array<{ name: string }>
  const projectColNames = new Set(projectCols.map((c) => c.name))
  if (!projectColNames.has('pre_run_prompt')) {
    db.exec(`ALTER TABLE projects ADD COLUMN pre_run_prompt TEXT;`)
  }
  if (!projectColNames.has('execution_skill')) {
    db.exec(`ALTER TABLE projects ADD COLUMN execution_skill TEXT;`)
  }
  if (!projectColNames.has('delivery_mode')) {
    db.exec(`ALTER TABLE projects ADD COLUMN delivery_mode TEXT NOT NULL DEFAULT 'local_only';`)
  }
  if (!projectColNames.has('worker_id')) {
    db.exec(`ALTER TABLE projects ADD COLUMN worker_id TEXT;`)
  }
  // Drop legacy single-column UNIQUE(root_path) so local & different remote SSH workers
  // can bind identical paths without colliding while preserving every existing local project.
  const projectTableSql = (
    db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'projects'`)
      .get() as { sql?: string } | undefined
  )?.sql
  if (projectTableSql && /root_path\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(projectTableSql)) {
    db.exec(`
      CREATE TABLE projects_v2 (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        worker_id TEXT,
        pre_run_prompt TEXT,
        execution_skill TEXT,
        delivery_mode TEXT NOT NULL DEFAULT 'local_only',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO projects_v2 (
        id, name, root_path, worker_id, pre_run_prompt, execution_skill, delivery_mode, created_at, updated_at
      )
      SELECT
        id, name, root_path, worker_id, pre_run_prompt, execution_skill, COALESCE(delivery_mode, 'local_only'), created_at, updated_at
      FROM projects;
      DROP TABLE projects;
      ALTER TABLE projects_v2 RENAME TO projects;
      CREATE INDEX IF NOT EXISTS idx_projects_name ON projects(name);
    `)
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_worker_root
      ON projects(COALESCE(worker_id, ''), root_path);
  `)

  const bindingCols = db
    .prepare(`PRAGMA table_info(github_trigger_bindings)`)
    .all() as unknown as Array<{ name: string }>
  const bindingColNames = new Set(bindingCols.map((c) => c.name))
  const hadBindingPreRunPrompt = bindingColNames.has('pre_run_prompt')
  const hadBindingDeliveryMode = bindingColNames.has('delivery_mode')
  const addBindingCol = (name: string, ddl: string) => {
    if (!bindingColNames.has(name)) {
      db.exec(`ALTER TABLE github_trigger_bindings ADD COLUMN ${name} ${ddl};`)
    }
  }
  addBindingCol('reply_mode', `TEXT NOT NULL DEFAULT 'auto'`)
  addBindingCol('reply_on_accept', 'INTEGER NOT NULL DEFAULT 1')
  addBindingCol('reply_on_attention', 'INTEGER NOT NULL DEFAULT 1')
  addBindingCol('reply_on_ready', 'INTEGER NOT NULL DEFAULT 1')
  addBindingCol('allow_auto_merge', 'INTEGER NOT NULL DEFAULT 0')
  addBindingCol('delivery_rules', `TEXT NOT NULL DEFAULT ''`)
  addBindingCol('auto_select_agent', 'INTEGER NOT NULL DEFAULT 1')
  addBindingCol('pre_run_prompt', 'TEXT')
  addBindingCol('execution_skill', 'TEXT')
  addBindingCol('delivery_mode', `TEXT NOT NULL DEFAULT 'local_only'`)
  addBindingCol('name', 'TEXT')
  // Allow multiple independent trigger workflows per repository by dropping legacy UNIQUE on repo.
  const bindingTableMeta = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'github_trigger_bindings'`)
    .get() as { sql?: string } | undefined
  if (bindingTableMeta?.sql && /\brepo\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/i.test(bindingTableMeta.sql)) {
    const rebuiltSql = bindingTableMeta.sql.replace(/\brepo\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/i, 'repo TEXT NOT NULL')
    runInTransaction(() => {
      db.exec(`ALTER TABLE github_trigger_bindings RENAME TO github_trigger_bindings_legacy;`)
      db.exec(`${rebuiltSql};`)
      db.exec(`INSERT INTO github_trigger_bindings SELECT * FROM github_trigger_bindings_legacy;`)
      db.exec(`DROP TABLE github_trigger_bindings_legacy;`)
    })
  }
  db.exec(`
      CREATE INDEX IF NOT EXISTS idx_github_bindings_repo
        ON github_trigger_bindings(repo COLLATE NOCASE);
    `)
  // Backfill existing listeners once from their linked project workflow so upgrades preserve behavior.
  if (!hadBindingPreRunPrompt) {
    db.exec(`
        UPDATE github_trigger_bindings
        SET pre_run_prompt = (
          SELECT p.pre_run_prompt FROM projects p WHERE p.id = github_trigger_bindings.project_id
        )
        WHERE project_id IS NOT NULL AND pre_run_prompt IS NULL
      `)
  }
  if (!hadBindingDeliveryMode) {
    db.exec(`
        UPDATE github_trigger_bindings
        SET delivery_mode = COALESCE(
          (SELECT p.delivery_mode FROM projects p WHERE p.id = github_trigger_bindings.project_id),
          'local_only'
        )
        WHERE project_id IS NOT NULL
      `)
  }

  const githubColumns = db.prepare('PRAGMA table_info(github_trigger_events)').all()
  if (!githubColumns.some((column) => column.name === 'merged_into_event_id')) {
    db.exec('ALTER TABLE github_trigger_events ADD COLUMN merged_into_event_id TEXT')
  }
  db.exec(`
      CREATE TABLE IF NOT EXISTS automation_outbox (
        id TEXT PRIMARY KEY,
        ticket_key TEXT NOT NULL,
        work_task_id TEXT,
        calendar_event_id TEXT,
        trigger_event_id TEXT,
        provider TEXT NOT NULL,
        host TEXT,
        repo TEXT NOT NULL,
        target_kind TEXT NOT NULL,
        target_number INTEGER NOT NULL,
        target_comment_id TEXT,
        purpose TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER,
        last_error TEXT,
        sent_url TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_automation_outbox_due
        ON automation_outbox(status, next_retry_at);
      DROP INDEX IF EXISTS idx_automation_outbox_task;
      CREATE INDEX IF NOT EXISTS idx_github_events_merged
        ON github_trigger_events(merged_into_event_id, event_at) WHERE merged_into_event_id IS NOT NULL;
      DROP INDEX IF EXISTS idx_calendar_automation_task;
      CREATE INDEX IF NOT EXISTS idx_calendar_automation_pr
        ON calendar_event_automation(pr_repo, pr_number) WHERE pr_number IS NOT NULL;
    `)
  if (!bindings.some((c) => c.name === 'legacy_antigravity')) {
    // Smooth one-time migration from unified pre-split antigravity CLI launcher records to dedicated agy CLI tool.
    db.exec(`
        UPDATE calendar_event_automation SET agent_tool = 'agy' WHERE agent_tool = 'antigravity';
        UPDATE github_trigger_bindings SET agent_tool = 'agy' WHERE agent_tool = 'antigravity';
      `)
    // The merged reader stored no source. Only pre-upgrade links need disambiguation.
    db.exec(`
        ALTER TABLE task_session_bindings ADD COLUMN legacy_antigravity TEXT;
        UPDATE task_session_bindings SET legacy_antigravity = 'pending' WHERE tool = 'antigravity';
      `)
    resolveLegacyAntigravityBindings?.()
    // Older upgrades (before legacy_antigravity) moved launched bindings to 'agy' without
    // migrating gantt_completions. Repair orphaned launch completions once, without touching
    // tasks that still have an antigravity binding for the same session.
    const orphanedLaunchCompletion = `
        tool = 'antigravity'
        AND EXISTS (
          SELECT 1 FROM calendar_event_automation a
          JOIN task_planned_blocks b ON b.event_id = a.event_id
          WHERE b.task_key = gantt_completions.task_key
            AND a.agent_tool = 'agy'
            AND a.created_session_id = gantt_completions.session_id
        )
        AND NOT EXISTS (
          SELECT 1 FROM task_session_bindings sb
          WHERE sb.task_key = gantt_completions.task_key
            AND sb.tool = 'antigravity'
            AND sb.session_id = gantt_completions.session_id
        )`
    db.exec(`
        DELETE FROM gantt_completions
        WHERE ${orphanedLaunchCompletion}
          AND EXISTS (
            SELECT 1 FROM gantt_completions existing
            WHERE existing.task_key = gantt_completions.task_key
              AND existing.tool = 'agy'
              AND existing.session_id = gantt_completions.session_id
          );
        UPDATE gantt_completions SET tool = 'agy' WHERE ${orphanedLaunchCompletion};
      `)
  }
  const outboxColumns = db.prepare('PRAGMA table_info(automation_outbox)').all()
  const hasTicketKey = outboxColumns.some((column) => column.name === 'ticket_key')
  const hasBlankTicketKey =
    hasTicketKey &&
    Boolean(db.prepare("SELECT 1 FROM automation_outbox WHERE ticket_key = '' LIMIT 1").get())
  if (!hasTicketKey || hasBlankTicketKey) {
    runInTransaction(() => {
      // Retain IDs (external comment markers), timestamps and rowids (FIFO tie-breakers).
      if (!outboxColumns.some((column) => column.name === 'host')) {
        db.exec('ALTER TABLE automation_outbox ADD COLUMN host TEXT')
      }
      if (!hasTicketKey) {
        db.exec("ALTER TABLE automation_outbox ADD COLUMN ticket_key TEXT NOT NULL DEFAULT ''")
      }
      const rows = db
        .prepare(`
          SELECT id, provider, host, repo, target_number, target_kind
          FROM automation_outbox
          WHERE ticket_key = ''
        `)
        .all() as unknown as Array<{
        id: string
        provider: RepositoryProvider
        host: string | null
        repo: string
        target_number: number
        target_kind: AutomationOutboxTargetKind
      }>
      const update = db.prepare('UPDATE automation_outbox SET host = ?, ticket_key = ? WHERE id = ?')
      for (const row of rows) {
        let host = row.host
        let ticketKey: string
        try {
          const target = outboxTarget(row, row.target_number, row.target_kind)
          ticketKey = target.ticketKey
          host = target.host ?? null
        } catch {
          // Keep malformed legacy targets isolated and reviewable. Send policy rejects them.
          ticketKey = `invalid:${row.id}`
        }
        update.run(host, ticketKey, row.id)
      }
    })
  }
  db.exec(`
      CREATE INDEX IF NOT EXISTS idx_automation_outbox_ticket
        ON automation_outbox(ticket_key, created_at) WHERE status IN ('draft', 'pending');

      CREATE TABLE IF NOT EXISTS review_reports (
        id TEXT PRIMARY KEY,
        range TEXT NOT NULL,
        day_key TEXT NOT NULL,
        start_at INTEGER NOT NULL,
        end_at INTEGER NOT NULL,
        generated_at INTEGER NOT NULL,
        markdown TEXT NOT NULL,
        items_json TEXT NOT NULL DEFAULT '[]',
        facts_json TEXT,
        UNIQUE(range, day_key)
      );

      CREATE INDEX IF NOT EXISTS idx_review_reports_range_generated
        ON review_reports(range, generated_at DESC);

      CREATE TABLE IF NOT EXISTS tag_plan_revisions (
        id TEXT PRIMARY KEY,
        tag_id TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        project_id TEXT,
        revision INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'draft',
        summary TEXT,
        steps_json TEXT NOT NULL,
        created_event_ids_json TEXT NOT NULL DEFAULT '[]',
        source_message_id TEXT,
        created_at INTEGER NOT NULL,
        decided_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_tag_plan_revisions_tag
        ON tag_plan_revisions(tag_id, revision DESC);

      CREATE TABLE IF NOT EXISTS memory_entries_meta (
        id TEXT PRIMARY KEY,
        bucket TEXT NOT NULL,
        target_bucket TEXT,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        provenance TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        source_thread_id TEXT,
        source_message_id TEXT,
        user_quote TEXT,
        conflict_with_id TEXT,
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memory_entries_meta_status
        ON memory_entries_meta(status, bucket, updated_at DESC);

      CREATE TABLE IF NOT EXISTS cos_briefing_runs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        day_bucket TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        summary_markdown TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cos_briefing_runs_kind_time
        ON cos_briefing_runs(kind, delivered, created_at DESC);
    `)

  // Backwards-compatible migrations for enhanced goal-bearing Tag columns
  const tagCols = db.prepare(`PRAGMA table_info(tags)`).all() as unknown as Array<{ name: string }>
  const tagColNames = new Set(tagCols.map((c) => c.name))
  if (!tagColNames.has('goal')) db.exec(`ALTER TABLE tags ADD COLUMN goal TEXT;`)
  if (!tagColNames.has('acceptance_criteria')) db.exec(`ALTER TABLE tags ADD COLUMN acceptance_criteria TEXT;`)
  if (!tagColNames.has('constraints_text')) db.exec(`ALTER TABLE tags ADD COLUMN constraints_text TEXT;`)
  if (!tagColNames.has('handoff_mode')) db.exec(`ALTER TABLE tags ADD COLUMN handoff_mode TEXT NOT NULL DEFAULT 'managed';`)
  if (!tagColNames.has('orchestration_state')) db.exec(`ALTER TABLE tags ADD COLUMN orchestration_state TEXT NOT NULL DEFAULT 'idle';`)
  if (!tagColNames.has('max_active_tasks')) db.exec(`ALTER TABLE tags ADD COLUMN max_active_tasks INTEGER NOT NULL DEFAULT 12;`)
  if (!tagColNames.has('max_revisions')) db.exec(`ALTER TABLE tags ADD COLUMN max_revisions INTEGER NOT NULL DEFAULT 5;`)
  if (!tagColNames.has('budget_usd')) db.exec(`ALTER TABLE tags ADD COLUMN budget_usd REAL;`)
  if (!tagColNames.has('closed_at')) db.exec(`ALTER TABLE tags ADD COLUMN closed_at INTEGER;`)

  const memMetaCols = db
    .prepare(`PRAGMA table_info(memory_entries_meta)`)
    .all() as unknown as Array<{ name: string }>
  if (memMetaCols.length > 0 && !memMetaCols.some((c) => c.name === 'target_bucket')) {
    db.exec(`ALTER TABLE memory_entries_meta ADD COLUMN target_bucket TEXT;`)
  }

  return { ftsEnabled }
}
