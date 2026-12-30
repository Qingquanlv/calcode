import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { t } from '../../shared/i18n'
import {
  DEFAULT_TRIGGER_RULES,
  githubThreadKey,
  parseRepositoryKey,
  repositoryKey
} from '../../shared/github'
import {
  isProjectDeliveryMode,
  type AgentEffortLevel,
  type AgentLauncherTool,
  type GithubAutomationConfig,
  type GithubEventKind,
  type GithubEventStatus,
  type GithubReplyMode,
  type GithubRuleAssessment,
  type GithubTriggerBinding,
  type GithubTriggerBindingInput,
  type GithubTriggerEvent,
  type GithubTriggerRule,
  type GithubTrustMode,
  type ProjectDeliveryMode,
  type ProjectRecord,
  type RepositorySource
} from '../../shared/types'
import type { RunInTransaction } from './schema'

export interface AutomationRepositoryDeps {
  runInTransaction: RunInTransaction
  getSetting: (key: string) => string | null
  setSetting: (key: string, value: string) => void
  getProjectById: (id: string) => ProjectRecord | null
}

interface GithubBindingRow {
  id: string
  name?: string | null
  repo: string
  project_id: string | null
  project_name: string | null
  project_path: string | null
  default_branch: string
  enabled: number
  trust_mode: string
  listen_issues: number
  listen_prs: number
  listen_comments: number
  listen_ci: number
  labels_json: string
  allowed_humans_json: string
  allowed_bots_json: string
  auto_create_session: number
  create_worktree: number
  pre_run_prompt?: string | null
  execution_skill?: string | null
  delivery_mode?: string | null
  agent_tool: string | null
  agent_model: string | null
  agent_effort: string | null
  default_duration_min: number
  ci_urgent: number
  poll_interval_sec: number
  reply_mode?: string | null
  reply_on_accept?: number | null
  reply_on_attention?: number | null
  reply_on_ready?: number | null
  auto_select_agent?: number | null
  baseline_at: number
  last_poll_at: number | null
  last_ci_state_json: string | null
  last_error: string | null
  created_at: number
  updated_at: number
}

interface GithubEventRow {
  id: string
  binding_id: string
  repo: string | null
  external_id: string
  thread_id: string
  kind: string
  sender_login: string
  sender_type: string
  addressed: number
  title: string
  body: string
  url: string
  labels_json: string
  status: string
  decision_outcome: string | null
  decision_reason: string | null
  rule_assessments_json: string
  work_task_id: string | null
  calendar_event_ids_json: string
  chat_message_id: string | null
  merged_into_event_id: string | null
  event_at: number
  created_at: number
  updated_at: number
}

export class AutomationRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly deps: AutomationRepositoryDeps
  ) {}

  getGithubAutomationConfig(): GithubAutomationConfig {
    const defaults: GithubAutomationConfig = {
      enabled: true,
      ghCliPath: 'gh',
      glabCliPath: 'glab',
      pollIntervalSec: 180,
      workdayStartHour: 9,
      workdayStartMin: 30,
      workdayEndHour: 21,
      workdayEndMin: 0,
      defaultDurationMin: 45,
      maxGlobalRunning: 3,
      maxPerRepoRunning: 1,
      dispatchPaused: false,
      rules: DEFAULT_TRIGGER_RULES.map((rule) => ({ ...rule }))
    }
    const raw = this.deps.getSetting('settings_github_automation_v1')
    if (!raw) return defaults
    try {
      const parsed = JSON.parse(raw) as Partial<GithubAutomationConfig>
      const rules = Array.isArray(parsed.rules)
        ? parsed.rules
            .filter((r): r is GithubTriggerRule =>
              Boolean(r && typeof r.id === 'string' && typeof r.instruction === 'string')
            )
            .map((r) => ({
              id: r.id,
              name: typeof r.name === 'string' && r.name.trim() ? r.name.trim() : t('自定义规则'),
              instruction: r.instruction.trim(),
              enabled: r.enabled !== false
            }))
        : defaults.rules
      return {
        enabled: parsed.enabled !== false,
        ghCliPath:
          typeof parsed.ghCliPath === 'string' && parsed.ghCliPath.trim()
            ? parsed.ghCliPath.trim()
            : defaults.ghCliPath,
        glabCliPath:
          typeof parsed.glabCliPath === 'string' && parsed.glabCliPath.trim()
            ? parsed.glabCliPath.trim()
            : defaults.glabCliPath,
        pollIntervalSec: Math.max(30, Math.min(3600, Number(parsed.pollIntervalSec) || defaults.pollIntervalSec)),
        workdayStartHour: Math.max(0, Math.min(23, Number(parsed.workdayStartHour ?? defaults.workdayStartHour))),
        workdayStartMin: Math.max(0, Math.min(59, Number(parsed.workdayStartMin ?? defaults.workdayStartMin))),
        workdayEndHour: Math.max(0, Math.min(23, Number(parsed.workdayEndHour ?? defaults.workdayEndHour))),
        workdayEndMin: Math.max(0, Math.min(59, Number(parsed.workdayEndMin ?? defaults.workdayEndMin))),
        defaultDurationMin: Math.max(
          15,
          Math.min(240, Number(parsed.defaultDurationMin) || defaults.defaultDurationMin)
        ),
        maxGlobalRunning: Math.max(1, Math.min(10, Number(parsed.maxGlobalRunning) || defaults.maxGlobalRunning)),
        maxPerRepoRunning: Math.max(1, Math.min(5, Number(parsed.maxPerRepoRunning) || defaults.maxPerRepoRunning)),
        dispatchPaused: Boolean(parsed.dispatchPaused),
        rules
      }
    } catch {
      return defaults
    }
  }

  saveGithubAutomationConfig(patch: Partial<GithubAutomationConfig>): GithubAutomationConfig {
    const current = this.getGithubAutomationConfig()
    const next: GithubAutomationConfig = {
      ...current,
      ...patch,
      rules: patch.rules !== undefined ? patch.rules : current.rules
    }
    this.deps.setSetting('settings_github_automation_v1', JSON.stringify(next))
    return this.getGithubAutomationConfig()
  }

  private mapGithubBindingRow(row: GithubBindingRow): GithubTriggerBinding {
    const parseArr = (raw: string): string[] => {
      try {
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === 'string') : []
      } catch {
        return []
      }
    }
    return {
      id: row.id,
      ...(row.name?.trim() ? { name: row.name.trim() } : {}),
      ...parseRepositoryKey(row.repo),
      projectId: row.project_id,
      projectName: row.project_name,
      projectPath: row.project_path,
      defaultBranch: row.default_branch || 'main',
      enabled: Boolean(row.enabled),
      trustMode:
        row.trust_mode === 'auto' || row.trust_mode === 'off'
          ? (row.trust_mode as GithubTrustMode)
          : 'observe',
      listenIssues: Boolean(row.listen_issues),
      listenPrs: Boolean(row.listen_prs),
      listenComments: Boolean(row.listen_comments),
      listenCi: Boolean(row.listen_ci),
      labels: parseArr(row.labels_json),
      allowedHumans: parseArr(row.allowed_humans_json),
      allowedBots: parseArr(row.allowed_bots_json),
      autoCreateSession: Boolean(row.auto_create_session),
      createWorktree: Boolean(row.create_worktree),
      preRunPrompt: row.pre_run_prompt?.trim() || null,
      executionSkill:
        row.execution_skill === ''
          ? ''
          : (row.execution_skill?.trim() || null),
      deliveryMode: isProjectDeliveryMode(row.delivery_mode) ? row.delivery_mode : 'local_only',
      agentTool: (row.agent_tool as AgentLauncherTool | null) ?? null,
      agentModel: row.agent_model,
      agentEffort: (row.agent_effort as AgentEffortLevel | null) ?? null,
      defaultDurationMin: row.default_duration_min || 45,
      ciUrgent: Boolean(row.ci_urgent),
      pollIntervalSec: row.poll_interval_sec || 180,
      replyMode:
        row.reply_mode === 'off' || row.reply_mode === 'draft'
          ? (row.reply_mode as GithubReplyMode)
          : 'auto',
      replyOnAccept: row.reply_on_accept !== 0,
      replyOnAttention: row.reply_on_attention !== 0,
      replyOnReady: row.reply_on_ready !== 0,
      autoSelectAgent: row.auto_select_agent !== 0,
      baselineAt: row.baseline_at,
      lastPollAt: row.last_poll_at,
      lastCiStateJson: row.last_ci_state_json,
      lastError: row.last_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  listGithubBindings(): GithubTriggerBinding[] {
    const rows = this.db
      .prepare(`SELECT * FROM github_trigger_bindings ORDER BY created_at ASC`)
      .all() as unknown as GithubBindingRow[]
    return rows.map((r) => this.mapGithubBindingRow(r))
  }

  getGithubBinding(id: string): GithubTriggerBinding | null {
    const row = this.db
      .prepare(`SELECT * FROM github_trigger_bindings WHERE id = ?`)
      .get(id) as unknown as GithubBindingRow | undefined
    return row ? this.mapGithubBindingRow(row) : null
  }

  upsertGithubBinding(input: GithubTriggerBindingInput): GithubTriggerBinding {
    return this.deps.runInTransaction(() => this.saveGithubBinding(input))
  }

  private saveGithubBinding(input: GithubTriggerBindingInput): GithubTriggerBinding {
    const now = Date.now()
    // GitHub retains its legacy owner/repo keys, while GitLab keys include the instance and port.
    const repo = repositoryKey(input)
    const allowDuplicate = Boolean(input.allowDuplicateRepo)
    const existingById = input.id ? this.getGithubBinding(input.id) : null
    const match = this.db
      .prepare('SELECT * FROM github_trigger_bindings WHERE repo = ? COLLATE NOCASE')
      .get(repo) as unknown as GithubBindingRow | undefined
    if (
      !allowDuplicate &&
      input.id &&
      match &&
      input.id !== match.id &&
      (!existingById || repositoryKey(existingById).toLowerCase() !== repo.toLowerCase())
    ) {
      throw new Error(t('该仓库已绑定，请编辑已有的绑定'))
    }
    const existing = existingById ?? (!allowDuplicate && !input.id && match ? this.mapGithubBindingRow(match) : null)

    const id = existing?.id ?? input.id ?? `ghb-${randomUUID().slice(0, 10)}`
    const nextName =
      input.name !== undefined
        ? (input.name ?? '').trim() || null
        : (existing?.name?.trim() || null)
    const project = input.projectId ? this.deps.getProjectById(input.projectId) : null
    const projectId =
      input.projectId !== undefined ? (project?.id ?? input.projectId ?? null) : (existing?.projectId ?? null)
    const projectName =
      project?.name ?? (input.projectName !== undefined ? input.projectName : existing?.projectName ?? null)
    const projectPath =
      project?.rootPath ?? (input.projectPath !== undefined ? input.projectPath : existing?.projectPath ?? null)

    const cleanList = (arr: string[] | undefined, fallback: string[]) =>
      Array.from(
        new Set(
          (arr ?? fallback)
            .map((s) => s.trim())
            .filter(Boolean)
        )
      )

    const nextPreRunPrompt =
      input.preRunPrompt !== undefined
        ? (input.preRunPrompt ?? '').trim() || null
        : (existing?.preRunPrompt ?? null)
    const nextExecutionSkill =
      input.executionSkill === undefined
        ? (existing?.executionSkill ?? null)
        : input.executionSkill === null
          ? null
          : input.executionSkill.trim()
    const nextDeliveryMode: ProjectDeliveryMode =
      input.deliveryMode !== undefined
        ? isProjectDeliveryMode(input.deliveryMode)
          ? input.deliveryMode
          : 'local_only'
        : (existing?.deliveryMode ?? 'local_only')

    this.db
      .prepare(
        `
        INSERT INTO github_trigger_bindings (
          id, name, repo, project_id, project_name, project_path, default_branch,
          enabled, trust_mode, listen_issues, listen_prs, listen_comments, listen_ci,
          labels_json, allowed_humans_json, allowed_bots_json,
          auto_create_session, create_worktree, pre_run_prompt, execution_skill, delivery_mode,
          agent_tool, agent_model, agent_effort,
          default_duration_min, ci_urgent, poll_interval_sec,
          reply_mode, reply_on_accept, reply_on_attention, reply_on_ready,
          auto_select_agent,
          baseline_at, last_poll_at, last_ci_state_json, last_error, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          repo = excluded.repo,
          project_id = excluded.project_id,
          project_name = excluded.project_name,
          project_path = excluded.project_path,
          default_branch = excluded.default_branch,
          enabled = excluded.enabled,
          trust_mode = excluded.trust_mode,
          listen_issues = excluded.listen_issues,
          listen_prs = excluded.listen_prs,
          listen_comments = excluded.listen_comments,
          listen_ci = excluded.listen_ci,
          labels_json = excluded.labels_json,
          allowed_humans_json = excluded.allowed_humans_json,
          allowed_bots_json = excluded.allowed_bots_json,
          auto_create_session = excluded.auto_create_session,
          create_worktree = excluded.create_worktree,
          pre_run_prompt = excluded.pre_run_prompt,
          execution_skill = excluded.execution_skill,
          delivery_mode = excluded.delivery_mode,
          agent_tool = excluded.agent_tool,
          agent_model = excluded.agent_model,
          agent_effort = excluded.agent_effort,
          default_duration_min = excluded.default_duration_min,
          ci_urgent = excluded.ci_urgent,
          poll_interval_sec = excluded.poll_interval_sec,
          reply_mode = excluded.reply_mode,
          reply_on_accept = excluded.reply_on_accept,
          reply_on_attention = excluded.reply_on_attention,
          reply_on_ready = excluded.reply_on_ready,
          auto_select_agent = excluded.auto_select_agent,
          -- Cursors belong to the repository. Preserve the latest committed poll
          -- on edits, and start a fresh baseline on a real repository switch.
          baseline_at = CASE WHEN repo = excluded.repo COLLATE NOCASE THEN baseline_at ELSE excluded.baseline_at END,
          last_poll_at = CASE WHEN repo = excluded.repo COLLATE NOCASE THEN last_poll_at END,
          last_ci_state_json = CASE WHEN repo = excluded.repo COLLATE NOCASE THEN last_ci_state_json END,
          last_error = CASE WHEN repo = excluded.repo COLLATE NOCASE THEN last_error END,
          updated_at = excluded.updated_at
        `
      )
      .run(
        id,
        nextName,
        repo,
        projectId,
        projectName,
        projectPath,
        (input.defaultBranch ?? existing?.defaultBranch ?? 'main').trim() || 'main',
        (input.enabled ?? existing?.enabled ?? true) ? 1 : 0,
        input.trustMode ?? existing?.trustMode ?? 'observe',
        (input.listenIssues ?? existing?.listenIssues ?? true) ? 1 : 0,
        (input.listenPrs ?? existing?.listenPrs ?? true) ? 1 : 0,
        (input.listenComments ?? existing?.listenComments ?? true) ? 1 : 0,
        (input.listenCi ?? existing?.listenCi ?? true) ? 1 : 0,
        JSON.stringify(cleanList(input.labels, existing?.labels ?? [])),
        JSON.stringify(cleanList(input.allowedHumans, existing?.allowedHumans ?? [])),
        JSON.stringify(cleanList(input.allowedBots, existing?.allowedBots ?? [])),
        (input.autoCreateSession ?? existing?.autoCreateSession ?? true) ? 1 : 0,
        (input.createWorktree ?? existing?.createWorktree ?? true) ? 1 : 0,
        nextPreRunPrompt,
        nextExecutionSkill,
        nextDeliveryMode,
        input.agentTool !== undefined ? input.agentTool : (existing?.agentTool ?? null),
        input.agentModel !== undefined ? input.agentModel : (existing?.agentModel ?? null),
        input.agentEffort !== undefined ? input.agentEffort : (existing?.agentEffort ?? null),
        Math.max(15, Math.min(240, Number(input.defaultDurationMin ?? existing?.defaultDurationMin ?? 45))),
        (input.ciUrgent ?? existing?.ciUrgent ?? true) ? 1 : 0,
        Math.max(30, Math.min(3600, Number(input.pollIntervalSec ?? existing?.pollIntervalSec ?? 180))),
        input.replyMode ?? existing?.replyMode ?? 'draft',
        (input.replyOnAccept ?? existing?.replyOnAccept ?? true) ? 1 : 0,
        (input.replyOnAttention ?? existing?.replyOnAttention ?? true) ? 1 : 0,
        (input.replyOnReady ?? existing?.replyOnReady ?? true) ? 1 : 0,
        (input.autoSelectAgent ?? existing?.autoSelectAgent ?? true) ? 1 : 0,
        now,
        null,
        null,
        null,
        existing?.createdAt ?? now,
        now
      )

    return this.getGithubBinding(id)!
  }

  updateGithubBindingPollState(
    bindingId: string,
    patch: {
      lastPollAt?: number | null
      lastCiStateJson?: string | null
      lastError?: string | null
    }
  ): void {
    const existing = this.getGithubBinding(bindingId)
    if (!existing) return
    this.db
      .prepare(
        `
        UPDATE github_trigger_bindings
        SET last_poll_at = ?,
            last_ci_state_json = ?,
            last_error = ?,
            updated_at = ?
        WHERE id = ?
        `
      )
      .run(
        patch.lastPollAt !== undefined ? patch.lastPollAt : existing.lastPollAt,
        patch.lastCiStateJson !== undefined ? patch.lastCiStateJson : existing.lastCiStateJson,
        patch.lastError !== undefined ? patch.lastError : existing.lastError,
        Date.now(),
        bindingId
      )
  }

  deleteGithubBinding(bindingId: string): void {
    const existing = this.getGithubBinding(bindingId)
    this.deps.runInTransaction(() => {
      this.db.prepare(`DELETE FROM github_trigger_events WHERE binding_id = ?`).run(bindingId)
      if (existing) {
        this.db
          .prepare(
            `UPDATE automation_outbox
             SET status = 'withdrawn', next_retry_at = NULL, updated_at = ?
             WHERE provider = ? AND lower(repo) = lower(?) AND COALESCE(host, '') = COALESCE(?, '')
               AND status IN ('draft', 'pending')`
          )
          .run(Date.now(), existing.provider ?? 'github', existing.repo, existing.host ?? null)
      }
      this.db.prepare(`DELETE FROM github_trigger_bindings WHERE id = ?`).run(bindingId)
    })
  }

  private mapGithubEventRow(row: GithubEventRow): GithubTriggerEvent {
    const parseJson = <T>(raw: string, fallback: T): T => {
      try {
        return JSON.parse(raw) as T
      } catch {
        return fallback
      }
    }
    return {
      id: row.id,
      bindingId: row.binding_id,
      // Some early GitHub databases allowed a null repo. Its thread still
      // identifies the original owner/repo even after the binding has changed.
      ...parseRepositoryKey(row.repo ?? row.thread_id.split(/[#:]/, 1)[0]),
      externalId: row.external_id,
      threadId: row.thread_id,
      kind: (row.kind as GithubEventKind) || 'issue',
      senderLogin: row.sender_login,
      senderType:
        row.sender_type === 'bot' || row.sender_type === 'system' ? row.sender_type : 'human',
      addressed: Boolean(row.addressed),
      title: row.title,
      body: row.body,
      url: row.url,
      labels: parseJson<string[]>(row.labels_json, []),
      status: (row.status as GithubEventStatus) || 'new',
      decisionOutcome:
        row.decision_outcome === 'accept' ||
        row.decision_outcome === 'ignore' ||
        row.decision_outcome === 'observe' ||
        row.decision_outcome === 'failed'
          ? row.decision_outcome
          : null,
      decisionReason: row.decision_reason,
      ruleAssessments: parseJson<GithubRuleAssessment[]>(row.rule_assessments_json, []),
      calendarEventIds: parseJson<string[]>(row.calendar_event_ids_json, []),
      chatMessageId: row.chat_message_id,
      mergedIntoEventId: row.merged_into_event_id,
      eventAt: row.event_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  countObservingGithubEvents(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM github_trigger_events WHERE status = 'observing'")
      .get()
    return Number(row?.count ?? 0)
  }

  /** Show the recent history plus every event still awaiting a user decision. */
  listGithubTriggerEvents(historyLimit = 200): GithubTriggerEvent[] {
    const rows = this.db
      .prepare(
        `
        WITH recent AS (
          SELECT COALESCE(merged_into_event_id, id) AS root FROM github_trigger_events
          ORDER BY event_at DESC, created_at DESC, rowid DESC
          LIMIT ?
        ), visible AS (
          SELECT root FROM recent
          UNION SELECT id FROM github_trigger_events
          WHERE status IN ('observing', 'interrupted', 'evaluating')
        )
        SELECT * FROM github_trigger_events
        WHERE id IN (SELECT root FROM visible) OR merged_into_event_id IN (SELECT root FROM visible)
        ORDER BY event_at DESC, created_at DESC, rowid DESC
        `
      )
      .all(historyLimit) as unknown as GithubEventRow[]
    return rows.map((r) => this.mapGithubEventRow(r))
  }

  getGithubTriggerEvent(id: string): GithubTriggerEvent | null {
    const row = this.db
      .prepare(`SELECT * FROM github_trigger_events WHERE id = ?`)
      .get(id) as unknown as GithubEventRow | undefined
    return row ? this.mapGithubEventRow(row) : null
  }

  listMergedGithubEvents(eventId: string): GithubTriggerEvent[] {
    const rows = this.db
      .prepare(`
      SELECT * FROM github_trigger_events
      WHERE merged_into_event_id = ? ORDER BY event_at, rowid
    `)
      .all(eventId) as unknown as GithubEventRow[]
    return rows.map((row) => this.mapGithubEventRow(row))
  }

  /** Lists chronological raw external trigger events (primary + merged children) linked to a task. */
  listTriggerEventsForSubtask(eventId: string): GithubTriggerEvent[] {
    const rows = this.db
      .prepare(
        `
        SELECT * FROM github_trigger_events
        WHERE calendar_event_ids_json LIKE ?
        ORDER BY event_at ASC, rowid ASC
        `
      )
      .all(`%${eventId}%`) as unknown as GithubEventRow[]

    const allMapped = rows.map((row) => this.mapGithubEventRow(row))
    const directMatches = allMapped.filter((ev) => ev.calendarEventIds.includes(eventId))
    const primaries = directMatches.length > 0 ? directMatches : allMapped

    const byId = new Map<string, GithubTriggerEvent>()
    for (const primary of primaries) {
      byId.set(primary.id, primary)
      for (const merged of this.listMergedGithubEvents(primary.id)) {
        byId.set(merged.id, merged)
      }
    }
    return Array.from(byId.values()).sort((a, b) => a.eventAt - b.eventAt || a.createdAt - b.createdAt)
  }

  listGithubThreadEvents(threadId: string): GithubTriggerEvent[] {
    const key = githubThreadKey(threadId)
    const rows = this.db
      .prepare(`
      SELECT * FROM github_trigger_events
      WHERE thread_id = ? COLLATE NOCASE ORDER BY event_at DESC, rowid DESC
    `)
      .all(key) as unknown as GithubEventRow[]
    return rows
      .filter((row) => githubThreadKey(row.thread_id) === key)
      .map((row) => this.mapGithubEventRow(row))
  }

  insertGithubTriggerEventIfNew(
    input: RepositorySource & {
      bindingId: string
      externalId: string
      threadId: string
      kind: GithubEventKind
      senderLogin: string
      senderType: 'human' | 'bot' | 'system'
      addressed: boolean
      title: string
      body: string
      url: string
      labels: string[]
      status: GithubEventStatus
      decisionOutcome?: 'accept' | 'ignore' | 'observe' | 'failed' | null
      decisionReason?: string | null
      eventAt: number
    }
  ): { inserted: boolean; event: GithubTriggerEvent } {
    const repo = repositoryKey(input)
    const key = githubThreadKey(input.externalId)
    const thread = githubThreadKey(input.threadId)
    // GitHub has legacy opaque IDs. New GitLab records must carry the full
    // instance and project namespace in both unique event and thread keys.
    if (input.provider === 'gitlab') {
      const prefix = repo.toLowerCase()
      if (
        !key.startsWith(prefix + ':') ||
        !(
          thread.startsWith(prefix + '#') ||
          thread.startsWith(prefix + '!') ||
          thread.startsWith(prefix + ':ci:')
        )
      ) {
        throw new Error(t('GitLab 事件与仓库来源不匹配'))
      }
    } else if (key.startsWith('gitlab:') || thread.startsWith('gitlab:')) {
      throw new Error(t('GitHub 事件不能使用 GitLab 仓库标识'))
    }
    // BEGIN IMMEDIATE serializes lookup and insert. A unique NOCASE index would
    // conflate CI branches and fail on historical rows with mixed repo casing.
    return this.deps.runInTransaction(() => {
      const matches = this.db
        .prepare(`
        SELECT * FROM github_trigger_events WHERE external_id = ? COLLATE NOCASE ORDER BY rowid
      `)
        .all(key) as unknown as GithubEventRow[]
      const existing = matches.find((row) => githubThreadKey(row.external_id) === key)
      if (existing) return { inserted: false, event: this.mapGithubEventRow(existing) }

      const now = Date.now()
      const row = this.db
        .prepare(`
        INSERT INTO github_trigger_events (
          id, binding_id, repo, external_id, thread_id, kind,
          sender_login, sender_type, addressed, title, body, url, labels_json,
          status, decision_outcome, decision_reason, event_at, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        RETURNING *
      `)
        .get(
          `ghe-${randomUUID().slice(0, 12)}`,
          input.bindingId,
          repo,
          input.externalId.trim(),
          input.threadId.trim(),
          input.kind,
          input.senderLogin,
          input.senderType,
          input.addressed ? 1 : 0,
          input.title,
          input.body,
          input.url,
          JSON.stringify(input.labels),
          input.status,
          input.decisionOutcome ?? null,
          input.decisionReason ?? null,
          input.eventAt,
          now,
          now
        ) as unknown as GithubEventRow
      return { inserted: true, event: this.mapGithubEventRow(row) }
    })
  }

  updateGithubTriggerEvent(
    id: string,
    patch: {
      status?: GithubEventStatus
      decisionOutcome?: 'accept' | 'ignore' | 'observe' | 'failed' | null
      decisionReason?: string | null
      ruleAssessments?: GithubRuleAssessment[]
      calendarEventIds?: string[]
      chatMessageId?: string | null
      mergedIntoEventId?: string | null
    }
  ): GithubTriggerEvent | null {
    const existing = this.getGithubTriggerEvent(id)
    if (!existing) return null
    // Only the primary event receives decisions and receipts, including on recovery.
    if (existing.mergedIntoEventId && patch.mergedIntoEventId === undefined) return existing
    if (patch.mergedIntoEventId) {
      if (
        patch.mergedIntoEventId === id ||
        existing.status === 'scheduled' ||
        existing.calendarEventIds.length ||
        existing.chatMessageId
      ) {
        throw new Error(t('已有任务或排期的事件不能合并，也不能合并到自身'))
      }
      const target = this.getGithubTriggerEvent(patch.mergedIntoEventId)
      if (
        !target ||
        target.mergedIntoEventId ||
        target.bindingId !== existing.bindingId ||
        githubThreadKey(target.threadId) !== githubThreadKey(existing.threadId) ||
        target.kind === 'ci' ||
        existing.kind === 'ci' ||
        this.listMergedGithubEvents(id).length
      ) {
        throw new Error(t('只能合并同一仓库工单的独立消息'))
      }
      patch = {
        status: 'merged',
        mergedIntoEventId: patch.mergedIntoEventId,
        decisionReason: patch.decisionReason,
        decisionOutcome: null
      }
    }
    const row = this.db
      .prepare(`
      UPDATE github_trigger_events
      SET status = ?,
          decision_outcome = ?,
          decision_reason = ?,
          rule_assessments_json = ?,
          calendar_event_ids_json = ?,
          chat_message_id = ?,
          merged_into_event_id = ?,
          updated_at = ?
      WHERE id = ?
      RETURNING *
    `)
      .get(
        patch.status ?? existing.status,
        patch.decisionOutcome !== undefined ? patch.decisionOutcome : existing.decisionOutcome,
        patch.decisionReason !== undefined ? patch.decisionReason : existing.decisionReason,
        JSON.stringify(patch.ruleAssessments ?? existing.ruleAssessments),
        JSON.stringify(patch.calendarEventIds ?? existing.calendarEventIds),
        patch.chatMessageId !== undefined ? patch.chatMessageId : existing.chatMessageId,
        patch.mergedIntoEventId ?? null,
        Date.now(),
        id
      ) as unknown as GithubEventRow | undefined
    return row ? this.mapGithubEventRow(row) : null
  }
}
