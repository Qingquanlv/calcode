import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { t } from '../../shared/i18n'
import { EVALUATION_RECOVERY, githubThreadKey } from '../../shared/github'
import { localMidnight } from '../../shared/day-range'
import {
  applyPendingOpsToEvents,
  checkSeriesDeletes,
  filterEventsInRange,
  mergeRangeEventsIntoCache,
  pendingEventId
} from '../../shared/calendar-cache'
import {
  CALENDAR_RECOVERY,
  canReuseCalendarWorktree,
  getAutomationUndoBlockedReasons,
  hasLaunchedAgent,
  isSubtaskClosed
} from '../../shared/calendar-events'
import { normalizeDependsOnEventIds, wouldCreateDependencyCycle } from '../../shared/task-dependencies'
import { resolveEffectiveExecutionSkill } from '../../shared/execution-skill'
import { normalizePathForCompare } from '../../shared/platform'
import {
  isProjectDeliveryMode,
  isTaskPriority,
  resolveTaskSourceKind,
  type AgentEffortLevel,
  type AgentLauncherTool,
  type CalendarAutomationSnapshot,
  type CalendarAutomationStatus,
  type CalendarEventAutomation,
  type CalendarEventAutomationInput,
  type CalendarEventItem,
  type CalendarLaunchMode,
  type CalendarMeta,
  type CalendarTask,
  type CreateCalendarEventInput,
  type DeleteCalendarEventInput,
  type GanttPlan,
  type GithubEventStatus,
  type GithubTriggerBinding,
  type GithubTriggerEvent,
  type LocalCalendarCache,
  type PendingCalendarOp,
  type PrerequisiteCandidateItem,
  type ProjectDeliveryMode,
  type ProjectRecord,
  type QueryPrerequisiteCandidatesInput,
  type QueryPrerequisiteCandidatesResult,
  type RepositoryProvider,
  type RestoreCalendarAutomationResult,
  type SubtaskPrCiStatus,
  type SubtaskPrState,
  type SubtaskRunState,
  type TagRecord,
  type TaskPriority,
  type TaskSourceKind,
  type ToolType,
  type WorktreeMode,
  type UpdateCalendarEventInput
} from '../../shared/types'
import { assertTaskPriority, OPEN_AUTOMATION_SQL, type RunInTransaction } from './schema'
import type { SessionLink, TaskSessionLinks } from './session-link-repository'

interface TaskRow {
  task_key: string
  project_name: string
  task_title: string
  updated_at: number
}

interface PlannedBlockRow {
  event_id: string
  start_at: number
  end_at: number
  calendar_name: string
}

interface AutomationRow {
  event_id: string
  project_id: string | null
  project_name: string | null
  project_path: string | null
  tag_id?: string | null
  tag_name?: string | null
  joined_tag_name?: string | null
  priority?: string | null
  source_kind?: string | null
  source_ref?: string | null
  source_url?: string | null
  description?: string | null
  agent_tool: string | null
  agent_model: string | null
  agent_effort: string | null
  auto_create_session: number
  allow_early_start?: number | null
  depends_on_event_ids_json?: string | null
  create_worktree: number
  worktree_mode?: string | null
  base_branch: string | null
  worktree_path: string | null
  worktree_branch: string | null
  launch_mode?: string | null
  run_state?: string | null
  binding_id?: string | null
  pre_run_prompt?: string | null
  execution_skill?: string | null
  delivery_mode?: string | null
  worker_summary?: string | null
  exit_code?: number | null
  retry_count?: number | null
  ci_fix_count?: number | null
  last_ci_failure_sha?: string | null
  pr_provider?: string | null
  pr_repo?: string | null
  pr_number?: number | null
  pr_url?: string | null
  pr_state?: string | null
  pr_ci_status?: string | null
  closed_reason?: string | null
  closed_at?: number | null
  worktree_cleaned_at?: number | null
  worker_id?: string | null
  joined_worker_name?: string | null
  status: string
  created_session_id: string | null
  active_run_id?: string | null
  last_error: string | null
  triggered_at: number | null
  updated_at: number
}

interface CalendarEventCacheRow {
  event_id: string
  base_event_id: string
  title: string
  project_name: string | null
  calendar_name: string
  calendar_type: string
  calendar_color: string | null
  start_at: number
  end_at: number
  all_day: number
  notes: string
  is_recurring: number
  occurrence_at: number | null
  review_scope: string | null
  is_read_only: number
}

// Only the SQLite copy carries civil dates. The renderer, conflict checks and
// EventKit all use the same pending operation with timestamps in the current zone.
type LocalDate = [year: number, monthIndex: number, day: number]
type StoredCalendarOp = PendingCalendarOp & {
  allDayDates?: { start: LocalDate; end: LocalDate; endsAtMidnight: boolean }
}

function localDate(ms: number): LocalDate {
  const date = new Date(ms)
  return [date.getFullYear(), date.getMonth(), date.getDate()]
}

function storeCalendarOp(op: PendingCalendarOp): StoredCalendarOp {
  const input = op.kind === 'delete' ? op.previousUpdate : op.input
  if (!input?.allDay) return op
  const { startAt, endAt } = input
  // The editor uses the last millisecond of the day. An existing event can
  // instead end at the next midnight. Leave non-calendar boundaries untouched.
  const endsAtMidnight = endAt === localMidnight(endAt)
  if (
    startAt !== localMidnight(startAt) ||
    (!endsAtMidnight && endAt + 1 !== localMidnight(endAt, 1))
  ) {
    return op
  }
  return {
    ...op,
    allDayDates: { start: localDate(startAt), end: localDate(endAt), endsAtMidnight }
  }
}

function loadCalendarOp({ allDayDates, ...op }: StoredCalendarOp): PendingCalendarOp {
  const input = op.kind === 'delete' ? op.previousUpdate : op.input
  if (input?.allDay && allDayDates) {
    const { start, end, endsAtMidnight } = allDayDates
    if (![start, end].every((d) => Array.isArray(d) && d.length === 3 && d.every(Number.isInteger))) {
      return op
    }
    input.startAt = +new Date(...start)
    input.endAt = endsAtMidnight ? +new Date(...end) : +new Date(...end, 23, 59, 59, 999)
  }
  return op
}

export interface CalendarAutomationRuntimePatch {
  status?: CalendarAutomationStatus
  agentTool?: AgentLauncherTool
  createdSessionId?: string | null
  activeRunId?: string | null
  worktreePath?: string | null
  worktreeBranch?: string | null
  launchMode?: CalendarLaunchMode
  runState?: SubtaskRunState | null
  workerSummary?: string | null
  exitCode?: number | null
  retryCount?: number
  ciFixCount?: number
  lastCiFailureSha?: string | null
  prProvider?: RepositoryProvider | null
  prRepo?: string | null
  prNumber?: number | null
  prUrl?: string | null
  prState?: SubtaskPrState | null
  prCiStatus?: SubtaskPrCiStatus | null
  closedReason?: string | null
  closedAt?: number | null
  worktreeCleanedAt?: number | null
  autoCreateSession?: boolean
  allowEarlyStart?: boolean
  lastError?: string | null
  triggeredAt?: number | null
}

export interface CalendarCacheRepositoryDeps {
  runInTransaction: RunInTransaction
  getSetting: (key: string) => string | null
  setSetting: (key: string, value: string) => void
  getProjectById: (id: string) => ProjectRecord | null
  getTag: (id: string) => TagRecord | null
  getGithubBinding: (id: string) => GithubTriggerBinding | null
  getGithubTriggerEvent: (id: string) => GithubTriggerEvent | null
  updateGithubTriggerEvent: (
    id: string,
    patch: {
      status?: GithubEventStatus
      decisionOutcome?: 'accept' | 'ignore' | 'observe' | 'failed' | null
      decisionReason?: string | null
    }
  ) => GithubTriggerEvent | null
  requireCalendarRebind: (eventId: string) => void
  listSessionLinks: (taskKey?: string) => Map<string, TaskSessionLinks>
  insertBinding: (
    taskKey: string,
    tool: ToolType,
    sessionId: string,
    createdAt: number,
    eventId?: string
  ) => void
  queueCalendarIdChange: (from: string, saved: CalendarEventItem) => void
  deleteCalendarAutomation: (eventId: string) => void
}

export class CalendarCacheRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly deps: CalendarCacheRepositoryDeps
  ) {}

  /**
   * Upserts calendar tasks and merges their planned blocks by eventId without
   * deleting previously persisted tasks or blocks outside the current sync.
   */
  upsertCalendarTasks(tasks: CalendarTask[]): void {
    if (tasks.length === 0) return

    this.deps.runInTransaction(() => {
      this.upsertCalendarTasksInternal(tasks)
    })
  }

  private deleteOrphanTasks(keys: Set<string>): void {
    if (!keys.size) return
    const remove = this.db.prepare(`
      DELETE FROM tasks
      WHERE task_key = ? AND NOT EXISTS (
        SELECT 1 FROM task_planned_blocks b WHERE b.task_key = tasks.task_key AND b.removed = 0
      )
      AND NOT EXISTS (
        SELECT 1 FROM task_session_bindings sb WHERE sb.task_key = tasks.task_key
      )
      AND NOT EXISTS (
        SELECT 1 FROM task_session_exclusions se WHERE se.task_key = tasks.task_key
      )
      AND NOT EXISTS (SELECT 1 FROM gantt_completions WHERE task_key = tasks.task_key)
    `)
    for (const key of keys) remove.run(key)
  }

  private upsertCalendarTasksInternal(tasks: CalendarTask[]): void {
    if (!tasks.length) return
    const upsertTaskStmt = this.db.prepare(`
      INSERT INTO tasks (task_key, project_name, task_title, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(task_key) DO UPDATE SET
        project_name = excluded.project_name,
        task_title = excluded.task_title,
        updated_at = MAX(tasks.updated_at, excluded.updated_at)
    `)

    const upsertBlockStmt = this.db.prepare(`
      INSERT INTO task_planned_blocks (event_id, task_key, start_at, end_at, calendar_name)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO UPDATE SET
        task_key = excluded.task_key,
        start_at = excluded.start_at,
        end_at = excluded.end_at,
        calendar_name = excluded.calendar_name, removed = 0
    `)

    for (const task of tasks) {
      upsertTaskStmt.run(task.taskKey, task.projectName, task.taskTitle, task.updatedAt)
      for (const block of task.plannedBlocks) {
        upsertBlockStmt.run(
          block.eventId,
          task.taskKey,
          block.startAt,
          block.endAt,
          block.calendarName
        )
      }
    }
  }

  /**
   * Returns all tasks that have at least one planned block overlapping [startAt, endAt]
   * or were updated within [startAt, endAt].
   */
  listTasksInWindow(startAt: number, endAt: number): CalendarTask[] {
    return this.readTasks({ startAt, endAt })
  }

  /** Returns all persisted calendar tasks with their planned blocks. */
  listAllTasks(): CalendarTask[] {
    return this.readTasks()
  }

  // The indexed block still has the timestamps from the last write. Use the
  // current zone for all-day drafts in both the mini calendar and its task rows.
  private draftBlocks() {
    type DraftBlock = Partial<Pick<GanttPlan, 'allDay' | 'startAt' | 'endAt'>>
    const drafts: Record<string, DraftBlock> = Object.create(null)
    for (const op of this.getCalendarCacheMeta().pendingOps) {
      if (op.kind === 'delete' || op.input.allDay === undefined) continue
      const { allDay, startAt, endAt } = op.input
      drafts[pendingEventId(op)] = allDay ? { allDay, startAt, endAt } : { allDay }
    }
    return drafts
  }

  /** One active block per occurrence, independent of session matches and the watched board window. */
  listGanttPlans(): GanttPlan[] {
    const drafts = this.draftBlocks()
    const rows = this.db
      .prepare(`
      SELECT b.event_id AS eventId, b.calendar_name AS calendarName, b.start_at AS startAt, b.end_at AS endAt,
             t.task_title AS title, COALESCE(NULLIF(TRIM(a.project_name), ''), TRIM(t.project_name)) AS projectName,
             a.agent_tool AS agentTool, c.all_day AS allDay
      FROM task_planned_blocks b JOIN tasks t ON t.task_key = b.task_key
      LEFT JOIN calendar_event_automation a ON a.event_id = b.event_id
      LEFT JOIN calendar_events_cache c ON c.event_id = b.event_id
      WHERE b.removed = 0
      ORDER BY b.event_id
    `)
      .all() as unknown as Array<Omit<GanttPlan, 'allDay'> & { allDay: number | null }>
    return rows
      .map((row) => ({ ...row, allDay: Boolean(row.allDay), ...drafts[row.eventId] }))
      .sort((a, b) => a.startAt - b.startAt)
  }

  getCalendarTask(taskKey: string): CalendarTask | undefined {
    return this.readTasks({ taskKey })[0]
  }

  private readTasks(range?: { startAt: number; endAt: number } | { taskKey: string }): CalendarTask[] {
    const drafts = this.draftBlocks()
    // Filter tasks separately so a matching task retains its out-of-window blocks.
    const filter =
      range && 'taskKey' in range
        ? 'WHERE t.task_key = :taskKey'
        : range
          ? `
      WHERE t.updated_at BETWEEN :startAt AND :endAt OR EXISTS (
        SELECT 1 FROM (
          SELECT p.task_key, COALESCE(d.value ->> 'startAt', p.start_at) AS start_at,
                 COALESCE(d.value ->> 'endAt', p.end_at) AS end_at
          FROM task_planned_blocks p LEFT JOIN json_each(:draftDates) d ON d.key = p.event_id
          WHERE p.removed = 0
        ) w WHERE w.task_key = t.task_key AND (
          (w.start_at < :endAt AND w.end_at > :startAt) OR
          (w.start_at = w.end_at AND w.start_at BETWEEN :startAt AND :endAt)
        )
      )`
          : ''
    const params =
      range && 'startAt' in range ? { ...range, draftDates: JSON.stringify(drafts) } : range ?? {}
    const rows = this.db
      .prepare(`
      SELECT t.task_key, t.project_name, t.task_title, t.updated_at,
             b.event_id, b.start_at, b.end_at, b.calendar_name
      FROM tasks t LEFT JOIN task_planned_blocks b ON b.task_key = t.task_key AND b.removed = 0
      ${filter}
      ORDER BY t.updated_at DESC, t.task_key, b.event_id
    `)
      .iterate(params) as unknown as Iterable<TaskRow & (PlannedBlockRow | { event_id: null })>

    const tasks: CalendarTask[] = []
    for (const row of rows) {
      let task = tasks.at(-1)
      if (task?.taskKey !== row.task_key) {
        task = {
          taskKey: row.task_key,
          projectName: row.project_name,
          taskTitle: row.task_title,
          updatedAt: row.updated_at,
          plannedBlocks: []
        }
        tasks.push(task)
      }
      if (row.event_id !== null) {
        const draft = drafts[row.event_id]
        task.plannedBlocks.push({
          eventId: row.event_id,
          calendarName: row.calendar_name,
          startAt: draft?.startAt ?? row.start_at,
          endAt: draft?.endAt ?? row.end_at
        })
      }
    }
    for (const task of tasks) task.plannedBlocks.sort((a, b) => a.startAt - b.startAt)
    return tasks
  }

  // ==================== Calendar Event Automation ====================

  private parseDependsOnEventIds(eventId: string, raw: string | null | undefined): string[] {
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? normalizeDependsOnEventIds(eventId, parsed) : []
    } catch {
      return []
    }
  }

  private mapAutomationRow(row: AutomationRow): CalendarEventAutomation {
    return {
      eventId: row.event_id,
      projectId: row.project_id,
      projectName: row.project_name,
      projectPath: row.project_path,
      tagId: row.tag_id ?? null,
      tagName: row.joined_tag_name ?? row.tag_name ?? null,
      priority: isTaskPriority(row.priority) ? row.priority : 'P1',
      sourceKind: resolveTaskSourceKind(row.source_kind),
      sourceRef: row.source_ref ?? null,
      sourceUrl: row.source_url ?? null,
      description: row.description ?? null,
      agentTool: (row.agent_tool as AgentLauncherTool | null) ?? null,
      agentModel: row.agent_model,
      agentEffort: (row.agent_effort as AgentEffortLevel | null) ?? null,
      autoCreateSession: Boolean(row.auto_create_session),
      allowEarlyStart: Boolean(row.allow_early_start),
      dependsOnEventIds: this.parseDependsOnEventIds(row.event_id, row.depends_on_event_ids_json),
      createWorktree: Boolean(row.create_worktree),
      worktreeMode: row.worktree_mode === 'tag_shared' ? 'tag_shared' : 'isolated',
      baseBranch: row.base_branch,
      worktreePath: row.worktree_path,
      worktreeBranch: row.worktree_branch,
      launchMode: row.launch_mode === 'immediate' ? 'immediate' : 'scheduled',
      runState: (row.run_state as SubtaskRunState | null) ?? null,
      bindingId: row.binding_id ?? null,
      preRunPrompt: row.pre_run_prompt?.trim() || null,
      executionSkill: row.execution_skill?.trim() || null,
      deliveryMode: isProjectDeliveryMode(row.delivery_mode) ? row.delivery_mode : null,
      workerSummary: row.worker_summary ?? null,
      exitCode: row.exit_code ?? null,
      retryCount: Number(row.retry_count ?? 0),
      ciFixCount: Number(row.ci_fix_count ?? 0),
      lastCiFailureSha: row.last_ci_failure_sha ?? null,
      prProvider:
        row.pr_provider === 'github' || row.pr_provider === 'gitlab' ? row.pr_provider : null,
      prRepo: row.pr_repo ?? null,
      prNumber: row.pr_number ?? null,
      prUrl: row.pr_url ?? null,
      prState:
        row.pr_state === 'open' || row.pr_state === 'merged' || row.pr_state === 'closed'
          ? row.pr_state
          : null,
      prCiStatus:
        row.pr_ci_status === 'pending' ||
        row.pr_ci_status === 'passing' ||
        row.pr_ci_status === 'failing'
          ? row.pr_ci_status
          : null,
      closedReason: row.closed_reason ?? null,
      closedAt: row.closed_at ?? null,
      worktreeCleanedAt: row.worktree_cleaned_at ?? null,
      workerId: row.worker_id ?? null,
      workerName: row.joined_worker_name ?? null,
      status: (row.status as CalendarAutomationStatus) || 'pending',
      createdSessionId: row.created_session_id,
      activeRunId: row.active_run_id ?? null,
      lastError: row.last_error,
      triggeredAt: row.triggered_at,
      updatedAt: row.updated_at
    }
  }

  /** Include explicit occurrences even when closed. Background readers also need
   * open work outside the foreground window. Bind the IDs as one SQLite parameter. */
  listCalendarAutomations(scope?: {
    eventIds?: readonly string[]
    includeOpen?: 'all' | 'sessions' | 'runs' | 'schedule'
  }): CalendarEventAutomation[] {
    if (!scope) return this.readAutomations('')
    const extra = {
      sessions: 'AND agent_tool IS NOT NULL AND created_session_id IS NOT NULL',
      runs: 'AND active_run_id IS NOT NULL',
      schedule: `AND (status IN ('running', 'preparing') OR (
        auto_create_session <> 0 AND status IN ('pending', 'queued', '')
        AND (created_session_id IS NULL OR created_session_id = '')
      ))`,
      all: ''
    }
    const open = scope.includeOpen
      ? `UNION ALL SELECT event_id FROM calendar_event_automation WHERE ${OPEN_AUTOMATION_SQL} ${extra[scope.includeOpen]}`
      : ''
    return this.readAutomations(
      `WHERE a.event_id IN (SELECT value FROM json_each(?) ${open})`,
      JSON.stringify(scope.eventIds ?? [])
    )
  }

  private readAutomations(filter: string, ...params: string[]): CalendarEventAutomation[] {
    const rows = this.db
      .prepare(
        `
        SELECT a.*, tg.name AS joined_tag_name, rw.name AS joined_worker_name
        FROM calendar_event_automation a
        LEFT JOIN tags tg ON tg.id = a.tag_id
        LEFT JOIN remote_workers rw ON rw.id = a.worker_id
        ${filter}
        ORDER BY a.updated_at DESC, a.rowid ASC
        `
      )
      .all(...params) as unknown as AutomationRow[]
    return rows.map((row) => this.mapAutomationRow(row))
  }

  listCalendarAutomationsForSession(tool: ToolType, sessionId: string): CalendarEventAutomation[] {
    return this.readAutomations('WHERE a.agent_tool = ? AND a.created_session_id = ?', tool, sessionId)
  }

  listCalendarAutomationsForTag(tagId: string): CalendarEventAutomation[] {
    const rows = this.db
      .prepare(
        `
        SELECT a.*, tg.name AS joined_tag_name, rw.name AS joined_worker_name
        FROM calendar_event_automation a
        LEFT JOIN tags tg ON tg.id = a.tag_id
        LEFT JOIN remote_workers rw ON rw.id = a.worker_id
        WHERE a.tag_id = ?
        ORDER BY a.updated_at DESC, a.rowid DESC
        `
      )
      .all(tagId) as unknown as AutomationRow[]
    return rows.map((row) => this.mapAutomationRow(row))
  }

  findOpenTasksBySourceRef(
    sourceRef: string,
    projectId: string | null,
    provider: RepositoryProvider = 'github'
  ): CalendarEventAutomation[] {
    const key = githubThreadKey(sourceRef)
    if (!key) return []
    const rows = this.db
      .prepare(
        `
        SELECT a.*, tg.name AS joined_tag_name
        FROM calendar_event_automation a
        LEFT JOIN tags tg ON tg.id = a.tag_id
        WHERE a.source_ref = ? COLLATE NOCASE
          AND a.project_id IS ?
          AND a.source_kind = ?
          AND a.closed_at IS NULL
          AND COALESCE(a.run_state, '') NOT IN ('completed', 'cancelled', 'dropped')
          AND COALESCE(a.pr_state, '') != 'merged'
        ORDER BY a.updated_at DESC, a.rowid DESC
        `
      )
      .all(key, projectId, provider) as unknown as AutomationRow[]
    return rows
      .filter((r) => githubThreadKey(r.source_ref ?? '') === key)
      .map((r) => this.mapAutomationRow(r))
  }

  findOpenTaskBySourceRef(
    sourceRef: string,
    projectId: string | null,
    provider: RepositoryProvider = 'github'
  ): CalendarEventAutomation | null {
    return this.findOpenTasksBySourceRef(sourceRef, projectId, provider)[0] ?? null
  }

  getCalendarAutomation(eventId: string): CalendarEventAutomation | null {
    const row = this.db
      .prepare(
        `
        SELECT a.*, tg.name AS joined_tag_name, rw.name AS joined_worker_name
        FROM calendar_event_automation a
        LEFT JOIN tags tg ON tg.id = a.tag_id
        LEFT JOIN remote_workers rw ON rw.id = a.worker_id
        WHERE a.event_id = ?
        `
      )
      .get(eventId) as unknown as AutomationRow | undefined
    return row ? this.mapAutomationRow(row) : null
  }

  /**
   * Finds a previously created, non-cleaned tag-shared worktree for the same tag, repo path, and worker
   * so renaming a tag does not fork or orphan its active shared worktree.
   */
  findExistingTagSharedWorktree(input: {
    tagId: string
    projectPath: string
    workerId?: string | null
    excludeEventId?: string
  }): { worktreePath: string; branchName: string } | null {
    const cleanTagId = input.tagId.trim()
    const targetProjectPath = input.projectPath.trim()
    if (!cleanTagId || !targetProjectPath) return null
    const workerKey = input.workerId?.trim() || ''
    const normalizedRepo = normalizePathForCompare(targetProjectPath)
    const candidates = this.readAutomations(
      `WHERE a.tag_id = ? AND a.worktree_mode = 'tag_shared'
         AND a.worktree_path IS NOT NULL AND a.worktree_path <> ''
         AND a.worktree_branch IS NOT NULL AND a.worktree_branch <> ''
         AND a.worktree_cleaned_at IS NULL
         AND COALESCE(a.worker_id, '') = ?`,
      cleanTagId,
      workerKey
    )
    for (const candidate of candidates) {
      if (input.excludeEventId && candidate.eventId === input.excludeEventId) continue
      const candidateRepo = candidate.projectPath?.trim()
      if (!candidateRepo) continue
      if (normalizePathForCompare(candidateRepo) === normalizedRepo) {
        return {
          worktreePath: candidate.worktreePath!,
          branchName: candidate.worktreeBranch!
        }
      }
    }
    return null
  }

  /**
   * Counts other unclosed tasks that share the same worktree path or are configured to share
   * the same tag worktree on the same project & worker, preventing premature cleanup.
   */
  countActiveSharedWorktreePeers(
    target: Pick<
      CalendarEventAutomation,
      'eventId' | 'worktreePath' | 'worktreeMode' | 'tagId' | 'projectId' | 'projectPath' | 'workerId'
    >
  ): number {
    const workerKey = target.workerId?.trim() || ''
    const targetWt = target.worktreePath ? normalizePathForCompare(target.worktreePath) : null
    const targetProjPath = target.projectPath ? normalizePathForCompare(target.projectPath) : null
    const openPeers = this.readAutomations(
      `WHERE a.event_id <> ?
         AND a.closed_at IS NULL
         AND (a.run_state IS NULL OR a.run_state NOT IN ('completed', 'cancelled', 'dropped'))
         AND COALESCE(a.worker_id, '') = ?`,
      target.eventId,
      workerKey
    )
    let count = 0
    for (const peer of openPeers) {
      if (targetWt && peer.worktreePath && normalizePathForCompare(peer.worktreePath) === targetWt) {
        count += 1
        continue
      }
      if (
        target.worktreeMode === 'tag_shared' &&
        target.tagId &&
        peer.createWorktree &&
        peer.worktreeMode === 'tag_shared' &&
        peer.tagId === target.tagId
      ) {
        const sameProject =
          (Boolean(target.projectId) && peer.projectId === target.projectId) ||
          (Boolean(targetProjPath) &&
            Boolean(peer.projectPath) &&
            normalizePathForCompare(peer.projectPath!) === targetProjPath)
        if (sameProject) count += 1
      }
    }
    return count
  }

  /** Marks `worktree_cleaned_at` on all rows sharing a removed worktree path on the same worker. */
  markSharedWorktreeCleaned(
    worktreePath: string,
    workerId: string | null | undefined,
    cleanedAt: number
  ): void {
    const targetWt = normalizePathForCompare(worktreePath)
    const workerKey = workerId?.trim() || ''
    const rows = this.readAutomations(
      `WHERE a.worktree_path IS NOT NULL AND a.worktree_path <> ''
         AND a.worktree_cleaned_at IS NULL
         AND COALESCE(a.worker_id, '') = ?`,
      workerKey
    )
    const stmt = this.db.prepare(
      'UPDATE calendar_event_automation SET worktree_cleaned_at = ?, updated_at = ? WHERE event_id = ?'
    )
    const now = Date.now()
    for (const row of rows) {
      if (row.worktreePath && normalizePathForCompare(row.worktreePath) === targetWt) {
        stmt.run(cleanedAt, now, row.eventId)
      }
    }
  }

  /**
   * Paginated, searchable prerequisite candidate query (capped at 20 items per page)
   * with full transitive cycle exclusion in the main process.
   */
  queryPrerequisiteCandidates(
    input: QueryPrerequisiteCandidatesInput,
    completedManualEventIds: ReadonlySet<string>
  ): QueryPrerequisiteCandidatesResult {
    const limit = Math.max(1, Math.min(20, Math.floor(input.limit ?? 20)))
    const offset = Math.max(0, Math.floor(input.offset ?? 0))
    const selfId = input.currentEventId?.trim() || ''
    const selectedSet = new Set((input.selectedDepIds ?? []).map((id) => id.trim()).filter(Boolean))
    const selectedTagId = input.selectedTagId?.trim() || null
    const selectedProjectId = input.selectedProjectId?.trim() || null
    const needle = (input.query ?? '').trim().toLowerCase()

    const automations = this.listCalendarAutomations()
    const autoById = new Map<string, CalendarEventAutomation>()
    const dependentsByDep = new Map<string, string[]>()
    for (const auto of automations) {
      autoById.set(auto.eventId, auto)
      const deps = auto.dependsOnEventIds
      if (!deps || deps.length === 0) continue
      for (const rawDep of deps) {
        const depId = rawDep?.trim()
        if (!depId) continue
        let list = dependentsByDep.get(depId)
        if (!list) {
          list = []
          dependentsByDep.set(depId, list)
        }
        list.push(auto.eventId)
      }
    }

    const blockedByCycle = new Set<string>()
    if (selfId) {
      blockedByCycle.add(selfId)
      const stack = [selfId]
      while (stack.length > 0) {
        const cur = stack.pop()!
        const dependents = dependentsByDep.get(cur)
        if (!dependents) continue
        for (const nextId of dependents) {
          if (blockedByCycle.has(nextId)) continue
          blockedByCycle.add(nextId)
          stack.push(nextId)
        }
      }
    }

    const events = this.getEffectiveCalendarEvents()
    const candidates: PrerequisiteCandidateItem[] = []
    for (const ev of events) {
      if (!ev.eventId || ev.eventId === selfId) continue
      if (selectedSet.has(ev.eventId)) continue
      if (blockedByCycle.has(ev.eventId)) continue
      const auto = autoById.get(ev.eventId)
      if (ev.allDay && !auto) continue
      const projName = auto?.projectName ?? ev.projectName ?? null
      const tagName = auto?.tagName ?? null
      if (needle) {
        const matches =
          ev.title.toLowerCase().includes(needle) ||
          (projName ? projName.toLowerCase().includes(needle) : false) ||
          (tagName ? tagName.toLowerCase().includes(needle) : false)
        if (!matches) continue
      }
      candidates.push({
        eventId: ev.eventId,
        title: ev.title,
        startAt: ev.startAt,
        tagId: auto?.tagId ?? null,
        projectId: auto?.projectId ?? null,
        projectName: projName,
        completed: auto?.runState === 'completed' || completedManualEventIds.has(ev.eventId)
      })
    }

    const collator = new Intl.Collator()
    const rankOf = (c: PrerequisiteCandidateItem): number => {
      if (selectedTagId && c.tagId === selectedTagId) return 0
      if (selectedProjectId && c.projectId === selectedProjectId) return 1
      return 2
    }
    candidates.sort(
      (a, b) => rankOf(a) - rankOf(b) || b.startAt - a.startAt || collator.compare(a.title, b.title)
    )

    const total = candidates.length
    const items = candidates.slice(offset, offset + limit)
    const nextOffset = offset + items.length
    return {
      items,
      total,
      hasMore: nextOffset < total,
      nextOffset
    }
  }

  /** Upserts user-editable automation settings for a calendar event while preserving execution history unless reset. */
  upsertCalendarAutomation(
    eventId: string,
    input: CalendarEventAutomationInput
  ): CalendarEventAutomation {
    return this.deps.runInTransaction(() => this.saveCalendarAutomation(eventId, input))
  }

  private saveCalendarAutomation(
    eventId: string,
    input: CalendarEventAutomationInput
  ): CalendarEventAutomation {
    if (input.priority !== undefined && input.priority !== null) {
      assertTaskPriority(input.priority)
    }
    const now = Date.now()
    const existing = this.getCalendarAutomation(eventId)
    const agent = existing && hasLaunchedAgent(existing) ? existing : input
    const project = input.projectId ? this.deps.getProjectById(input.projectId) : null
    const projectName = project?.name ?? input.projectName ?? null
    const projectPath = project?.rootPath ?? input.projectPath ?? null
    const nextWorkerId =
      project !== null
        ? (project.workerId ?? null)
        : input.workerId !== undefined
          ? (input.workerId?.trim() || null)
          : (existing?.workerId ?? null)
    const linkedTag = input.tagId ? this.deps.getTag(input.tagId) : null
    const tagId =
      input.tagId === undefined ? (existing?.tagId ?? null) : (linkedTag?.id ?? input.tagId ?? null)
    const tagName =
      input.tagId === undefined && input.tagName === undefined
        ? (existing?.tagName ?? null)
        : (linkedTag?.name ?? input.tagName?.trim() ?? null)
    const priority: TaskPriority =
      input.priority === undefined ? (existing?.priority ?? 'P1') : (input.priority ?? 'P1')
    const sourceKind: TaskSourceKind =
      input.sourceKind !== undefined
        ? resolveTaskSourceKind(input.sourceKind)
        : (existing?.sourceKind ?? 'manual')
    const sourceRef: string | null =
      input.sourceRef !== undefined ? input.sourceRef?.trim() || null : (existing?.sourceRef ?? null)
    const sourceUrl: string | null =
      input.sourceUrl !== undefined ? input.sourceUrl?.trim() || null : (existing?.sourceUrl ?? null)
    const description: string | null =
      input.description !== undefined
        ? input.description?.trim() || null
        : (existing?.description ?? null)

    // Disabling/re-enabling a trigger or editing its time is not consent to repeat a launch.
    const rearm =
      (existing?.status === 'missed' || existing?.status === 'failed') &&
      (input.resetStatusToPending || (!existing.autoCreateSession && input.autoCreateSession))
    const nextSessionId = existing?.createdSessionId ?? null
    const nextStatus = nextSessionId ? 'created' : rearm ? 'pending' : existing?.status ?? 'pending'
    const nextWorktreeMode: WorktreeMode =
      input.createWorktree && input.worktreeMode === 'tag_shared' && tagId
        ? 'tag_shared'
        : 'isolated'
    // A prepared checkout belongs to its original repository and base branch.
    // Invalidate only unused plans. Never remove files or erase launch history.
    const discardPlan =
      existing &&
      !nextSessionId &&
      !['running', 'created', 'interrupted'].includes(existing.status) &&
      !canReuseCalendarWorktree(existing, {
        ...input,
        projectPath,
        workerId: nextWorkerId,
        tagId,
        worktreeMode: nextWorktreeMode
      })
    const nextWorktreePath = discardPlan ? null : existing?.worktreePath ?? null
    const nextWorktreeBranch = discardPlan ? null : existing?.worktreeBranch ?? null
    const nextLastError = rearm ? null : existing?.lastError ?? null
    const nextTriggeredAt = existing?.triggeredAt ?? null
    const nextLaunchMode: CalendarLaunchMode =
      input.launchMode ?? existing?.launchMode ?? 'scheduled'
    const nextBindingId: string | null =
      input.bindingId !== undefined ? input.bindingId || null : (existing?.bindingId ?? null)
    const boundListener = nextBindingId ? this.deps.getGithubBinding(nextBindingId) : null
    const nextPreRunPrompt: string | null =
      input.preRunPrompt !== undefined
        ? (input.preRunPrompt ?? '').trim() || null
        : existing
          ? (existing.preRunPrompt ?? null)
          : ((boundListener ? boundListener.preRunPrompt : project?.preRunPrompt) ?? null)
    const nextExecutionSkill: string | null =
      input.executionSkill !== undefined
        ? (input.executionSkill ?? '').trim() || null
        : existing
          ? (existing.executionSkill ?? null)
          : resolveEffectiveExecutionSkill({
              bindingSkill: boundListener?.executionSkill,
              projectSkill: project?.executionSkill
            })
    const nextDeliveryMode: ProjectDeliveryMode | null =
      input.deliveryMode !== undefined
        ? isProjectDeliveryMode(input.deliveryMode)
          ? input.deliveryMode
          : 'local_only'
        : existing
          ? (existing.deliveryMode ?? null)
          : (boundListener?.deliveryMode ?? project?.deliveryMode ?? 'local_only')
    const nextAllowEarlyStart =
      input.allowEarlyStart !== undefined
        ? Boolean(input.allowEarlyStart)
        : Boolean(existing?.allowEarlyStart)
    const nextDependsOnEventIds =
      input.dependsOnEventIds !== undefined
        ? normalizeDependsOnEventIds(eventId, input.dependsOnEventIds)
        : normalizeDependsOnEventIds(eventId, existing?.dependsOnEventIds)
    if (nextDependsOnEventIds.length > 0) {
      const existingDepsRows = this.db
        .prepare('SELECT event_id, depends_on_event_ids_json FROM calendar_event_automation')
        .all() as unknown as Array<{ event_id: string; depends_on_event_ids_json?: string | null }>
      const depsByEventId = new Map<string, readonly string[]>()
      for (const depRow of existingDepsRows) {
        depsByEventId.set(
          depRow.event_id,
          this.parseDependsOnEventIds(depRow.event_id, depRow.depends_on_event_ids_json)
        )
      }
      if (wouldCreateDependencyCycle(eventId, nextDependsOnEventIds, depsByEventId)) {
        throw new Error(t('前置依赖存在循环，请调整依赖关系'))
      }
    }

    this.db
      .prepare(
        `
        INSERT INTO calendar_event_automation (
          event_id, project_id, project_name, project_path, worker_id,
          tag_id, tag_name, priority, source_kind, source_ref, source_url, description,
          agent_tool, agent_model, agent_effort,
          auto_create_session, allow_early_start, depends_on_event_ids_json, create_worktree, worktree_mode, base_branch,
          worktree_path, worktree_branch, launch_mode,
          binding_id, pre_run_prompt, execution_skill, delivery_mode, status,
          created_session_id, last_error, triggered_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(event_id) DO UPDATE SET
          project_id = excluded.project_id,
          project_name = excluded.project_name,
          project_path = excluded.project_path,
          worker_id = excluded.worker_id,
          tag_id = excluded.tag_id,
          tag_name = excluded.tag_name,
          priority = excluded.priority,
          source_kind = excluded.source_kind,
          source_ref = excluded.source_ref,
          source_url = excluded.source_url,
          description = excluded.description,
          agent_tool = excluded.agent_tool,
          agent_model = excluded.agent_model,
          agent_effort = excluded.agent_effort,
          auto_create_session = excluded.auto_create_session,
          allow_early_start = excluded.allow_early_start,
          depends_on_event_ids_json = excluded.depends_on_event_ids_json,
          create_worktree = excluded.create_worktree,
          worktree_mode = excluded.worktree_mode,
          base_branch = excluded.base_branch,
          worktree_path = excluded.worktree_path,
          worktree_branch = excluded.worktree_branch,
          launch_mode = excluded.launch_mode,
          binding_id = excluded.binding_id,
          pre_run_prompt = excluded.pre_run_prompt,
          execution_skill = excluded.execution_skill,
          delivery_mode = excluded.delivery_mode,
          status = excluded.status,
          created_session_id = excluded.created_session_id,
          last_error = excluded.last_error,
          triggered_at = excluded.triggered_at,
          updated_at = excluded.updated_at
        `
      )
      .run(
        eventId,
        project?.id ?? input.projectId ?? null,
        projectName,
        projectPath,
        nextWorkerId,
        tagId,
        tagName,
        priority,
        sourceKind,
        sourceRef,
        sourceUrl,
        description,
        agent.agentTool ?? null,
        agent.agentModel ?? null,
        agent.agentEffort ?? null,
        input.autoCreateSession ? 1 : 0,
        nextAllowEarlyStart ? 1 : 0,
        JSON.stringify(nextDependsOnEventIds),
        input.createWorktree ? 1 : 0,
        nextWorktreeMode,
        input.baseBranch ?? null,
        nextWorktreePath,
        nextWorktreeBranch,
        nextLaunchMode,
        nextBindingId,
        nextPreRunPrompt,
        nextExecutionSkill,
        nextDeliveryMode,
        nextStatus,
        nextSessionId,
        nextLastError,
        nextTriggeredAt,
        now
      )

    if (
      (existing?.projectId ?? null) !== input.projectId ||
      (existing?.tagId ?? null) !== tagId ||
      (existing && !input.projectId && existing.projectName !== projectName)
    ) {
      this.deps.requireCalendarRebind(eventId)
    }
    if (
      existing?.projectId !== input.projectId ||
      existing?.projectName !== projectName ||
      existing?.tagId !== tagId ||
      existing?.agentTool !== agent.agentTool
    ) {
      this.refreshCalendarTask(eventId)
    }
    return this.getCalendarAutomation(eventId)!
  }

  /** Only the primary instance may run recovery, once, before either scheduler starts. */
  recoverInterruptedAutomations(opts?: {
    keepEventIds?: ReadonlySet<string>
  }): { recoveredRunningSessions: CalendarEventAutomation[] } {
    const keepEventIds = opts?.keepEventIds
    const recoveredRunningSessions: CalendarEventAutomation[] = []
    this.deps.runInTransaction(() => {
      // Recovery also repairs closed rows with a late session receipt.
      const unfinished = this.readAutomations(`
        WHERE a.status IN ('preparing', 'running') OR a.run_state = 'stopping'
           OR (a.created_session_id <> '' AND (a.status <> 'created' OR a.run_state = 'running'))
      `).filter(a => !keepEventIds?.has(a.eventId))
      const bindingIds = new Set(
        unfinished.filter(a => a.status === 'running' && a.createdSessionId).map(a => a.eventId)
      )
      const events = new Map(this.getEffectiveCalendarEvents(bindingIds).map(ev => [ev.eventId, ev]))

      for (const automation of unfinished) {
        const { eventId, createdSessionId, agentTool } = automation
        if (automation.runState === 'stopping' || isSubtaskClosed(automation)) {
          this.updateCalendarAutomationRuntime(eventId, {
            status: createdSessionId ? 'created' : 'pending',
            runState: isSubtaskClosed(automation) ? automation.runState : 'cancelled',
            autoCreateSession: false,
            activeRunId: null,
            closedReason: automation.closedReason ?? 'stopped',
            closedAt: automation.closedAt ?? Date.now(),
            lastError: null
          })
          continue
        }
        if (createdSessionId) {
          const event = events.get(eventId)
          if (event && agentTool && automation.status === 'running') {
            this.bindCalendarLaunch(event, automation)
          }
          const wasActivelyRunning =
            automation.status === 'running' || automation.runState === 'running'
          // If Turn 1 already exited cleanly (`exitCode === 0`), only post-turn delivery was
          // interrupted; settle runState immediately instead of trapping the task in `running`.
          const alreadyExitedCleanly =
            automation.status === 'created' &&
            automation.runState === 'running' &&
            automation.exitCode === 0
          const updated = this.updateCalendarAutomationRuntime(eventId, {
            status: 'created',
            ...(alreadyExitedCleanly
              ? { runState: automation.prNumber ? 'in_review' : 'ready' }
              : {}),
            activeRunId: null,
            lastError: null
          })
          if (wasActivelyRunning && !alreadyExitedCleanly && updated) {
            recoveredRunningSessions.push(updated)
          }
        } else if (automation.status === 'preparing') {
          // Only the worktree may exist. The CLI boundary has never been crossed.
          this.updateCalendarAutomationRuntime(eventId, {
            status: automation.autoCreateSession ? 'queued' : 'pending',
            runState: automation.autoCreateSession ? 'queued' : null,
            activeRunId: null,
            lastError: automation.autoCreateSession ? CALENDAR_RECOVERY.workspace : null
          })
        } else {
          this.updateCalendarAutomationRuntime(eventId, {
            status: 'interrupted',
            activeRunId: null,
            lastError: CALENDAR_RECOVERY.launch
          })
        }
      }

      // An evaluation may have created one or more subtasks before the app closed.
      // Keep those exact IDs. Never ask the model to repeat the same dispatch on startup.
      const rows = this.db
        .prepare(`
        SELECT id FROM github_trigger_events WHERE status IN ('evaluating', 'new')
      `)
        .all()
      for (const row of rows) {
        const event = this.deps.getGithubTriggerEvent(String(row.id))!
        const scheduled = event.calendarEventIds.length > 0
        this.deps.updateGithubTriggerEvent(event.id, {
          status: scheduled ? 'scheduled' : 'interrupted',
          decisionOutcome: scheduled ? 'accept' : null,
          decisionReason: scheduled ? EVALUATION_RECOVERY.scheduled : EVALUATION_RECOVERY.interrupted
        })
      }
    })
    return { recoveredRunningSessions }
  }

  /** Claim before touching Git or spawning a CLI, even when two ticks saw the same row. */
  claimCalendarLaunch(automation: CalendarEventAutomation, now: number, confirmed: boolean): boolean {
    if (automation.status === 'interrupted' && !confirmed) return false
    const result = this.db
      .prepare(`
      UPDATE calendar_event_automation
      SET status = ?, triggered_at = ?, updated_at = ?, last_error = NULL
      WHERE event_id = ? AND status = ? AND updated_at = ?
        AND status IN ('pending', 'queued', 'missed', 'failed', 'interrupted')
        AND COALESCE(run_state, '') != 'stopping'
        AND COALESCE(created_session_id, '') = ''
    `)
      .run(
        automation.createWorktree ? 'preparing' : 'running',
        now,
        Date.now(),
        automation.eventId,
        automation.status,
        automation.updatedAt
      )
    return result.changes === 1
  }

  bindCalendarLaunch(event: CalendarEventItem, receipt: CalendarEventAutomation): void {
    if (receipt.eventId !== event.eventId || !receipt.agentTool || !receipt.createdSessionId) {
      throw new Error(t('会话回执与日程不符'))
    }
    const taskKey = this.getTaskKeyForEvent(event.eventId)
    if (!taskKey) throw new Error(t('日程已移除，未绑定会话'))
    // A late receipt (including startup recovery) must never undo an explicit unlink.
    const links = this.deps.listSessionLinks(taskKey).get(taskKey)
    const matches = (link: SessionLink) =>
      link.tool === receipt.agentTool && link.sessionId === receipt.createdSessionId
    if (links?.exclusions.some(matches) || links?.bindings.some(matches)) return
    this.deps.insertBinding(
      taskKey,
      receipt.agentTool,
      receipt.createdSessionId,
      Date.now(),
      event.eventId
    )
  }

  /** Updates runtime execution state for a scheduled automation record. */
  updateCalendarAutomationRuntime(
    eventId: string,
    patch: CalendarAutomationRuntimePatch
  ): CalendarEventAutomation | null {
    const existing = this.getCalendarAutomation(eventId)
    if (!existing) return null
    const now = Date.now()
    this.db
      .prepare(
        `
        UPDATE calendar_event_automation
        SET status = ?,
            agent_tool = ?,
            created_session_id = ?,
            active_run_id = ?,
            worktree_path = ?,
            worktree_branch = ?,
            launch_mode = ?,
            run_state = ?,
            worker_summary = ?,
            exit_code = ?,
            retry_count = ?,
            ci_fix_count = ?,
            last_ci_failure_sha = ?,
            pr_provider = ?,
            pr_repo = ?,
            pr_number = ?,
            pr_url = ?,
            pr_state = ?,
            pr_ci_status = ?,
            closed_reason = ?,
            closed_at = ?,
            worktree_cleaned_at = ?,
            auto_create_session = ?,
            allow_early_start = ?,
            last_error = ?,
            triggered_at = ?,
            updated_at = ?
        WHERE event_id = ?
        `
      )
      .run(
        patch.status ?? existing.status,
        patch.agentTool ?? existing.agentTool,
        patch.createdSessionId !== undefined ? patch.createdSessionId : existing.createdSessionId ?? null,
        patch.activeRunId !== undefined ? patch.activeRunId : existing.activeRunId ?? null,
        patch.worktreePath !== undefined ? patch.worktreePath : existing.worktreePath ?? null,
        patch.worktreeBranch !== undefined ? patch.worktreeBranch : existing.worktreeBranch ?? null,
        patch.launchMode ?? existing.launchMode ?? 'scheduled',
        patch.runState !== undefined ? patch.runState : existing.runState ?? null,
        patch.workerSummary !== undefined ? patch.workerSummary : existing.workerSummary ?? null,
        patch.exitCode !== undefined ? patch.exitCode : existing.exitCode ?? null,
        patch.retryCount !== undefined ? patch.retryCount : existing.retryCount ?? 0,
        patch.ciFixCount !== undefined ? patch.ciFixCount : existing.ciFixCount ?? 0,
        patch.lastCiFailureSha !== undefined ? patch.lastCiFailureSha : existing.lastCiFailureSha ?? null,
        patch.prProvider !== undefined ? patch.prProvider : existing.prProvider ?? null,
        patch.prRepo !== undefined ? patch.prRepo : existing.prRepo ?? null,
        patch.prNumber !== undefined ? patch.prNumber : existing.prNumber ?? null,
        patch.prUrl !== undefined ? patch.prUrl : existing.prUrl ?? null,
        patch.prState !== undefined ? patch.prState : existing.prState ?? null,
        patch.prCiStatus !== undefined ? patch.prCiStatus : existing.prCiStatus ?? null,
        patch.closedReason !== undefined ? patch.closedReason : existing.closedReason ?? null,
        patch.closedAt !== undefined ? patch.closedAt : existing.closedAt ?? null,
        patch.worktreeCleanedAt !== undefined ? patch.worktreeCleanedAt : existing.worktreeCleanedAt ?? null,
        patch.autoCreateSession !== undefined
          ? patch.autoCreateSession
            ? 1
            : 0
          : existing.autoCreateSession
            ? 1
            : 0,
        patch.allowEarlyStart !== undefined
          ? patch.allowEarlyStart
            ? 1
            : 0
          : existing.allowEarlyStart
            ? 1
            : 0,
        patch.lastError !== undefined ? patch.lastError : existing.lastError ?? null,
        patch.triggeredAt !== undefined ? patch.triggeredAt : existing.triggeredAt ?? null,
        now,
        eventId
      )
    return this.getCalendarAutomation(eventId)
  }

  /** Finds an active (unclosed) task linked to a specific repository PR/MR number. */
  findActiveSubtaskByPrNumber(repo: string, prNumber: number): CalendarEventAutomation | null {
    const row = this.db
      .prepare(
        `
        SELECT a.*, tg.name AS joined_tag_name
        FROM calendar_event_automation a
        LEFT JOIN tags tg ON tg.id = a.tag_id
        WHERE a.pr_repo = ? COLLATE NOCASE
          AND a.pr_number = ?
          AND COALESCE(a.run_state, '') NOT IN ('completed', 'cancelled')
          AND COALESCE(a.pr_state, '') != 'merged'
          AND a.closed_at IS NULL
        ORDER BY a.updated_at DESC
        LIMIT 1
        `
      )
      .get(repo, prNumber) as unknown as AutomationRow | undefined
    return row ? this.mapAutomationRow(row) : null
  }

  /** Returns PR/MR numbers currently tracked by active tasks for a repository. */
  listTrackedPrNumbersForRepo(repo: string, provider: RepositoryProvider = 'github'): Set<number> {
    const tracked = new Set<number>()
    const subRows = this.db
      .prepare(
        `
        SELECT pr_number FROM calendar_event_automation
        WHERE pr_repo = ? COLLATE NOCASE
          AND pr_number IS NOT NULL
          AND COALESCE(run_state, '') NOT IN ('completed', 'cancelled')
          AND COALESCE(pr_state, '') != 'merged'
          AND closed_at IS NULL
        `
      )
      .all(repo) as unknown as Array<{ pr_number: number }>
    for (const row of subRows) {
      if (Number.isSafeInteger(row.pr_number) && row.pr_number > 0) tracked.add(row.pr_number)
    }

    const prefix = provider === 'gitlab' ? `${repo.toLowerCase()}!` : `${repo.toLowerCase()}#`
    const taskRows = this.db
      .prepare(
        `
        SELECT source_ref, source_url FROM calendar_event_automation
        WHERE source_kind = ?
          AND source_ref IS NOT NULL
          AND closed_at IS NULL
          AND COALESCE(run_state, '') NOT IN ('completed', 'cancelled', 'dropped')
          AND COALESCE(pr_state, '') != 'merged'
        `
      )
      .all(provider) as unknown as Array<{ source_ref: string; source_url: string | null }>
    for (const row of taskRows) {
      const refLower = row.source_ref.toLowerCase()
      const isPrUrl =
        provider === 'gitlab'
          ? refLower.includes('!') || Boolean(row.source_url?.includes('/merge_requests/'))
          : Boolean(row.source_url?.includes('/pull/'))
      if (!isPrUrl) continue
      if (
        refLower.startsWith(prefix) ||
        refLower.endsWith(prefix.slice(prefix.lastIndexOf('/')))
      ) {
        const match = /[#!](?<num>\d+)$/.exec(row.source_ref)
        const num = Number(match?.groups?.num)
        if (Number.isSafeInteger(num) && num > 0) tracked.add(num)
      }
    }
    return tracked
  }

  deleteCalendarAutomation(eventId: string): void {
    this.deps.runInTransaction(() => {
      // Keep the execution record across configuration changes, deletion and undo.
      const preserved = this.db
        .prepare(`
        UPDATE calendar_event_automation SET auto_create_session = 0, updated_at = ?
        WHERE event_id = ? AND
          (status IN ('preparing', 'running', 'created', 'interrupted') OR created_session_id IS NOT NULL)
      `)
        .run(Date.now(), eventId)
      if (!preserved.changes) {
        const deleted = this.db
          .prepare('DELETE FROM calendar_event_automation WHERE event_id = ? RETURNING project_id, tag_id')
          .get(eventId)
        if (deleted?.project_id || deleted?.tag_id) this.deps.requireCalendarRebind(eventId)
        if (deleted) this.refreshCalendarTask(eventId)
      }
    })
  }

  /**
   * Restores a calendar event's automation configuration to a captured snapshot (used by undo/redo).
   * Untriggered configs roll back cleanly (delete or upsert); already-triggered executions or external
   * side effects (sessions, worktrees, PRs, closed subtasks) preserve history and report blocked reasons.
   */
  restoreCalendarAutomation(
    eventId: string,
    snapshot: CalendarAutomationSnapshot | null
  ): RestoreCalendarAutomationResult {
    return this.deps.runInTransaction(() => {
      const existing = this.getCalendarAutomation(eventId)
      const blockedReasons = getAutomationUndoBlockedReasons(existing)
      if (blockedReasons.length > 0 && existing) {
        const shouldDisableAutoCreate =
          existing.autoCreateSession && (!snapshot || !snapshot.autoCreateSession)
        if (shouldDisableAutoCreate) {
          this.db
            .prepare('UPDATE calendar_event_automation SET auto_create_session = 0, updated_at = ? WHERE event_id = ?')
            .run(Date.now(), eventId)
          return {
            status: 'partial',
            automation: this.getCalendarAutomation(eventId),
            blockedReasons,
            autoCreateDisabled: true
          }
        }
        return {
          status: 'blocked',
          automation: existing,
          blockedReasons,
          autoCreateDisabled: false
        }
      }

      if (snapshot === null) {
        const deleted = this.db
          .prepare('DELETE FROM calendar_event_automation WHERE event_id = ? RETURNING project_id, tag_id')
          .get(eventId)
        if (deleted?.project_id || deleted?.tag_id) this.deps.requireCalendarRebind(eventId)
        if (deleted) this.refreshCalendarTask(eventId)
        return {
          status: 'restored',
          automation: null,
          blockedReasons: []
        }
      }

      const saved = this.saveCalendarAutomation(eventId, snapshot)
      const desiredStatus =
        snapshot.status ?? (!snapshot.autoCreateSession && saved.status === 'queued' ? 'pending' : null)
      if (desiredStatus && saved.status !== desiredStatus) {
        this.db
          .prepare(
            'UPDATE calendar_event_automation SET status = ?, last_error = ?, updated_at = ? WHERE event_id = ?'
          )
          .run(desiredStatus, desiredStatus === 'pending' ? null : saved.lastError ?? null, Date.now(), eventId)
        return {
          status: 'restored',
          automation: this.getCalendarAutomation(eventId),
          blockedReasons: []
        }
      }

      return {
        status: 'restored',
        automation: saved,
        blockedReasons: []
      }
    })
  }

  /** EventKit can replace the event ID while the CLI starts. The rowid survives
   * that UPDATE, and the launch timestamp guards against reusing a deleted row. */
  trackCalendarLaunch(eventId: string, triggeredAt: number): () => string | null {
    const row = this.db
      .prepare('SELECT rowid FROM calendar_event_automation WHERE event_id = ?')
      .get(eventId)
    return () => {
      if (!row) return null
      const current = this.db
        .prepare('SELECT event_id FROM calendar_event_automation WHERE rowid = ? AND triggered_at = ?')
        .get(row.rowid, triggeredAt)
      return typeof current?.event_id === 'string' ? current.event_id : null
    }
  }

  hasCalendarEventLinks(eventId: string): boolean {
    return Boolean(
      this.db
        .prepare(`
      SELECT 1 FROM task_planned_blocks WHERE event_id = ?
      UNION ALL SELECT 1 FROM calendar_event_automation WHERE event_id = ?
      LIMIT 1
    `)
        .get(eventId, eventId)
    )
  }

  /** Move the task, automation, and all structured references together or leave them in place. */
  migrateCalendarAutomationEventId(oldEventId: string, newEventId: string): void {
    if (!oldEventId || !newEventId || oldEventId === newEventId) return
    const migrate = () => {
      if (this.hasCalendarEventLinks(newEventId)) return
      // Preserve updated_at so EventKit key migration does not invalidate dismissed/snoozed triage timestamps.
      this.db
        .prepare('UPDATE calendar_event_automation SET event_id = ? WHERE event_id = ?')
        .run(newEventId, oldEventId)
      const existingTriage = this.db
        .prepare("SELECT 1 FROM triage_item_state WHERE tool = 'event' AND session_id = ?")
        .get(newEventId)
      if (!existingTriage) {
        this.db
          .prepare("UPDATE triage_item_state SET session_id = ? WHERE tool = 'event' AND session_id = ?")
          .run(newEventId, oldEventId)
      } else {
        this.db
          .prepare("DELETE FROM triage_item_state WHERE tool = 'event' AND session_id = ?")
          .run(oldEventId)
      }
      this.db
        .prepare('UPDATE automation_outbox SET calendar_event_id = ?, updated_at = ? WHERE calendar_event_id = ?')
        .run(newEventId, Date.now(), oldEventId)
      const moved = this.db
        .prepare('UPDATE task_planned_blocks SET event_id = ? WHERE event_id = ?')
        .run(newEventId, oldEventId)
      if (moved.changes === 1) {
        this.db
          .prepare(`
        UPDATE task_session_bindings SET bound_event_id = ? WHERE bound_event_id = ?
      `)
          .run(newEventId, oldEventId)
      }
      const quotedId = JSON.stringify(oldEventId)
      const quotedNewId = JSON.stringify(newEventId)
      this.db
        .prepare(`
        UPDATE calendar_event_automation
        SET depends_on_event_ids_json = replace(depends_on_event_ids_json, ?, ?), updated_at = ?
        WHERE depends_on_event_ids_json IS NOT NULL AND instr(depends_on_event_ids_json, ?) > 0
      `)
        .run(quotedId, quotedNewId, Date.now(), quotedId)
      this.db
        .prepare(`
        UPDATE github_trigger_events
        SET calendar_event_ids_json = replace(calendar_event_ids_json, ?, ?)
        WHERE instr(calendar_event_ids_json, ?) > 0
      `)
        .run(quotedId, quotedNewId, quotedId)

      // Also migrate attached_events_json references in task_chat_messages so @event chips stay valid after EventKit push.
      this.db
        .prepare(`
        UPDATE task_chat_messages
        SET attached_events_json = replace(attached_events_json, ?, ?)
        WHERE attached_events_json IS NOT NULL AND instr(attached_events_json, ?) > 0
      `)
        .run(quotedId, JSON.stringify(newEventId), quotedId)

      // IDs may also appear verbatim in titles, summaries or previous payloads.
      // Only rewrite structured targets, in the same transaction as the EventKit result.
      const messages = this.db
        .prepare(`
        SELECT id, actions_json, undo_json FROM task_chat_messages
        WHERE instr(actions_json, ?) > 0 OR instr(undo_json, ?) > 0
      `)
        .all(quotedId, quotedId)
      if (!messages.length) return
      const saved = this.db
        .prepare('SELECT base_event_id, occurrence_at FROM calendar_events_cache WHERE event_id = ?')
        .get(newEventId)
      const remap = (raw: unknown, undo: boolean) => {
        if (typeof raw !== 'string') return null
        let entries: unknown
        try {
          entries = JSON.parse(raw)
        } catch {
          return raw
        }
        if (!Array.isArray(entries)) return raw
        for (const entry of entries) {
          if (entry?.eventId !== oldEventId) continue
          entry.eventId = newEventId
          if (undo) {
            entry.baseEventId = saved?.base_event_id ?? newEventId
            if (saved) entry.occurrenceAt = saved.occurrence_at ?? undefined
          }
        }
        return JSON.stringify(entries)
      }
      const update = this.db.prepare(
        'UPDATE task_chat_messages SET actions_json = ?, undo_json = ? WHERE id = ?'
      )
      for (const row of messages) {
        update.run(remap(row.actions_json, false), remap(row.undo_json, true), row.id)
      }
    }
    this.deps.runInTransaction(migrate)
  }

  updateCalendarAutomationPriority(eventId: string, priority: TaskPriority | null): void {
    const resolved: TaskPriority = priority ?? 'P1'
    assertTaskPriority(resolved)
    this.db
      .prepare(`UPDATE calendar_event_automation SET priority = ?, updated_at = ? WHERE event_id = ?`)
      .run(resolved, Date.now(), eventId)
  }

  // ==================== Local Calendar Cache & Pending Ops ====================

  /**
   * Returns all effective local calendar events (synced cache merged with unsynced local pendingOps).
   * Used by background automation scheduler so newly created local events also fire on time.
   */
  getEffectiveCalendarEvents(eventIds?: ReadonlySet<string>): CalendarEventItem[] {
    if (eventIds?.size === 0) return []
    const { pendingOps, calendars, defaultCalendarName } = this.getCalendarCacheMeta()
    // Series deletes can depend on an anchor outside the requested IDs.
    const scoped = eventIds && !pendingOps.some(op =>
      op.kind === 'delete' && op.input.span === 'futureEvents'
    )
    const events = applyPendingOpsToEvents(
      this.readCalendarEvents(scoped ? eventIds : undefined),
      scoped ? pendingOps.filter(op => eventIds.has(pendingEventId(op))) : pendingOps,
      calendars,
      defaultCalendarName
    )
    return eventIds && !scoped ? events.filter(ev => eventIds.has(ev.eventId)) : events
  }

  /**
   * Lists effective local SQLite calendar events overlapping `[startAt, endAt]`,
   * merging synced cache and unsynced `pendingOps` with zero macOS EventKit calls.
   */
  listEffectiveCalendarEventsInWindow(startAt: number, endAt: number): CalendarEventItem[] {
    return filterEventsInRange(this.getEffectiveCalendarEvents(), startAt, endAt).sort(
      (a, b) => a.startAt - b.startAt || a.endAt - b.endAt
    )
  }

  /** Drafts change the pending queue and board, leaving synced event rows untouched. */
  private savePendingOps(local: LocalCalendarCache, pendingOps: PendingCalendarOp[]) {
    checkSeriesDeletes(local.events, pendingOps)
    const next = { ...local, pendingOps, updatedAt: Date.now() }
    return this.deps.runInTransaction(() => this.saveCalendarMetadataAndTasks(next, local))
  }

  /** Creates a calendar event in the local SQLite pending queue (synced to macOS Calendar manually). */
  createLocalCalendarEvent(input: CreateCalendarEventInput, existingTaskKey?: string): CalendarEventItem {
    const local = this.getLocalCalendarCache()
    const tempId = `local-${Date.now()}-${randomUUID().slice(0, 8)}`
    const cleanProj = input.projectName?.trim()
    const cleanTitle = input.title.trim()
    const normalizedInput: CreateCalendarEventInput = {
      projectName: cleanProj,
      title: cleanTitle,
      startAt: input.startAt,
      endAt: input.endAt,
      allDay: Boolean(input.allDay),
      notes: input.notes ?? '',
      calendarName: input.calendarName || undefined
    }
    return this.deps.runInTransaction(() => {
      if (existingTaskKey) {
        // Seed the durable key before indexing the draft. An explicit task remains a
        // task even without a project prefix, including after EventKit replaces tempId.
        this.db.prepare(`
          INSERT INTO task_planned_blocks (event_id, task_key, start_at, end_at, calendar_name, explicit_task)
          VALUES (?, ?, ?, ?, ?, 1)
        `).run(tempId, existingTaskKey, input.startAt, input.endAt, input.calendarName ?? '')
      }
      const events = this.savePendingOps(local, [
        ...local.pendingOps,
        { kind: 'create', tempId, input: normalizedInput }
      ])
      return events.find((ev) => ev.eventId === tempId)!
    })
  }

  /** Updates a calendar event in the local SQLite cache / pending queue. */
  updateLocalCalendarEvent(input: UpdateCalendarEventInput): CalendarEventItem | null {
    const local = this.getLocalCalendarCache()
    const { eventId } = input
    if (local.pendingOps.some((op) => op.kind === 'delete' && op.eventId === eventId)) return null
    const draft = local.pendingOps.find((op) => op.kind === 'create' && op.tempId === eventId)
    const cleanProj = input.projectName?.trim()
    const cleanTitle = input.title.trim()
    let nextOps: PendingCalendarOp[]
    if (draft?.kind === 'create') {
      const edited: CreateCalendarEventInput = {
        projectName: cleanProj,
        title: cleanTitle,
        startAt: input.startAt,
        endAt: input.endAt,
        allDay: Boolean(input.allDay),
        notes: input.notes ?? '',
        calendarName: input.calendarName || draft.input.calendarName
      }
      nextOps = local.pendingOps.map((op) => (op === draft ? { ...draft, input: edited } : op))
    } else {
      if (!local.events.some((ev) => ev.eventId === eventId)) return null
      nextOps = local.pendingOps.filter((op) => !(op.kind === 'update' && op.eventId === eventId))
      nextOps.push({
        kind: 'update',
        eventId,
        input: { ...input, projectName: cleanProj, title: cleanTitle }
      })
    }

    const events = this.savePendingOps(local, nextOps)
    return events.find((ev) => ev.eventId === input.eventId) ?? null
  }

  /** Deletes a calendar event in the local SQLite cache / pending queue. */
  deleteLocalCalendarEvent(input: DeleteCalendarEventInput): boolean {
    const local = this.getLocalCalendarCache()
    const { eventId } = input
    const previous = local.pendingOps.find((op) => pendingEventId(op) === eventId)
    if (previous?.kind === 'delete') return true
    const nextOps = local.pendingOps.filter((op) => pendingEventId(op) !== eventId)
    if (previous?.kind !== 'create') {
      if (!local.events.some((ev) => ev.eventId === eventId)) return false
      // A delete supersedes an unsynced update. Keep the exact draft (including
      // recurrence scope) for undo without exposing it to the EventKit helper.
      nextOps.push({ kind: 'delete', eventId, input, previousUpdate: previous?.input })
    }

    this.deps.runInTransaction(() => {
      this.savePendingOps(local, nextOps)
      this.deps.deleteCalendarAutomation(eventId)
    })
    return true
  }

  /** Undoes a local SQLite delete operation (removes pending delete op or recreates event). */
  restoreDeletedLocalCalendarEvent(
    eventId: string | undefined,
    fallbackInput?: CreateCalendarEventInput
  ): void {
    const local = this.getLocalCalendarCache()
    const pending = local.pendingOps.find((op) => pendingEventId(op) === eventId)
    if (pending?.kind === 'delete') {
      const next = local.pendingOps.filter((op) => op !== pending)
      if (pending.previousUpdate) {
        next.push({ kind: 'update', eventId: pending.eventId, input: pending.previousUpdate })
      }
      this.savePendingOps(local, next)
      return
    }
    if (pending || local.events.some((ev) => ev.eventId === eventId)) {
      throw new Error(t('日程已恢复或更改，请刷新日历后重试'))
    }
    if (!fallbackInput) return
    if (eventId?.startsWith('local-')) {
      // Earlier chat actions and any in-flight create still refer to this ID.
      this.savePendingOps(local, [
        ...local.pendingOps,
        { kind: 'create', tempId: eventId, input: fallbackInput }
      ])
    } else {
      this.createLocalCalendarEvent(fallbackInput)
    }
  }

  /** Reads the full local calendar cache (all dates + metadata + unsynced local ops) from SQLite. */
  getLocalCalendarCache(): LocalCalendarCache {
    return { events: this.readCalendarEvents(), ...this.getCalendarCacheMeta() }
  }

  private readCalendarEvents(eventIds?: ReadonlySet<string>): CalendarEventItem[] {
    const rows = this.db
      .prepare(
        `
        SELECT
          event_id, base_event_id, title, project_name,
          calendar_name, calendar_type, calendar_color, start_at, end_at,
          all_day, notes, is_recurring, occurrence_at, review_scope, is_read_only
        FROM calendar_events_cache
        ${eventIds ? 'WHERE event_id IN (SELECT value FROM json_each(?))' : ''}
        ORDER BY start_at ASC, end_at ASC
      `
      )
      .all(...(eventIds ? [JSON.stringify([...eventIds])] : [])) as unknown as CalendarEventCacheRow[]

    return rows.map((row) => ({
      eventId: row.event_id,
      baseEventId: row.base_event_id,
      title: row.title,
      projectName: row.project_name,
      calendarName: row.calendar_name,
      calendarType: row.calendar_type,
      calendarColor: row.calendar_color ?? undefined,
      startAt: row.start_at,
      endAt: row.end_at,
      allDay: Boolean(row.all_day),
      notes: row.notes,
      isRecurring: Boolean(row.is_recurring),
      occurrenceAt: row.occurrence_at ?? undefined,
      isReadOnly: Boolean(row.is_read_only)
    }))
  }

  private getCalendarCacheMeta(): Omit<LocalCalendarCache, 'events'> {
    let calendars: CalendarMeta[] = []
    let defaultCalendarName = ''
    let pendingOps: PendingCalendarOp[] = []
    let updatedAt = 0

    const metaRaw = this.deps.getSetting('calendar_cache_meta')
    if (metaRaw) {
      try {
        const meta = JSON.parse(metaRaw) as Partial<{
          calendars: CalendarMeta[]
          defaultCalendarName: string
          pendingOps: StoredCalendarOp[]
          updatedAt: number
        }>
        if (Array.isArray(meta.calendars)) calendars = meta.calendars
        if (typeof meta.defaultCalendarName === 'string') {
          defaultCalendarName = meta.defaultCalendarName
        }
        if (Array.isArray(meta.pendingOps)) pendingOps = meta.pendingOps.map(loadCalendarOp)
        if (typeof meta.updatedAt === 'number') updatedAt = meta.updatedAt
      } catch {
        // Ignore malformed metadata JSON
      }
    }

    return { calendars, defaultCalendarName, pendingOps, updatedAt }
  }

  /** Only the event/occurrence ID joins a calendar entry to a task. EventKit
   * can replace that ID on push without changing the durable local task key. */
  getTaskKeyForEvent(eventId: string): string | undefined {
    return this.db
      .prepare('SELECT task_key FROM task_planned_blocks WHERE event_id = ? AND removed = 0')
      .get(eventId)?.task_key as string | undefined
  }

  refreshCalendarTask(eventId: string): void {
    const event = this.getEffectiveCalendarEvents(new Set([eventId]))[0]
    if (event) this.indexCalendarEvents([event], new Set())
  }

  private indexCalendarEvents(events: CalendarEventItem[], removed: Set<string>): void {
    const now = Date.now()
    const tasks: CalendarTask[] = []
    const findKey = this.db.prepare('SELECT task_key, explicit_task FROM task_planned_blocks WHERE event_id = ?')
    const project = this.db.prepare(`
      SELECT a.project_id, COALESCE(p.name, a.project_name) AS name, a.tag_id, a.agent_tool, a.created_session_id
      FROM calendar_event_automation a LEFT JOIN projects p ON p.id = a.project_id WHERE a.event_id = ?
    `)
    for (const event of events) {
      const auto = project.get(event.eventId)
      const projectName = (auto?.project_id && auto.name) || event.projectName || auto?.name || ''
      // A display placeholder must never become a project name or a matching key.
      const previous = findKey.get(event.eventId)
      const linked = previous?.explicit_task || auto?.tag_id || auto?.agent_tool || auto?.created_session_id
      if ((!projectName && !linked) || !event.title.trim()) {
        removed.add(event.eventId)
        continue
      }
      const { eventId, calendarName, startAt, endAt } = event
      tasks.push({
        taskKey: String(previous?.task_key ?? randomUUID()),
        projectName: String(projectName),
        taskTitle: event.title,
        updatedAt: now,
        plannedBlocks: [{ eventId, calendarName, startAt, endAt }]
      })
    }
    this.upsertCalendarTasksInternal(tasks)
    // Undo can restore an event with bindings or completion data. Keep its ID
    // while hiding its block. A new event with the same name cannot claim it.
    const detach = this.db.prepare(
      'UPDATE task_planned_blocks SET removed = 1 WHERE event_id = ? RETURNING task_key'
    )
    const keys = new Set<string>()
    for (const id of removed) {
      const key = detach.get(id)?.task_key
      if (key) keys.add(String(key))
    }
    this.deleteOrphanTasks(keys)
  }

  /** Update only the planned blocks owned by changed or removed calendar events. */
  private syncCachedCalendarTasks(
    cache: LocalCalendarCache,
    previous: LocalCalendarCache
  ): CalendarEventItem[] {
    const effective = (source: LocalCalendarCache) =>
      applyPendingOpsToEvents(
        source.events,
        source.pendingOps,
        source.calendars,
        source.defaultCalendarName
      )
    const before = new Map(effective(previous).map((ev) => [ev.eventId, ev]))
    const current = effective(cache)
    const changed = current.filter((ev) => {
      const old = before.get(ev.eventId)
      before.delete(ev.eventId)
      if (
        old &&
        old.projectName !== ev.projectName &&
        !this.getCalendarAutomation(ev.eventId)?.projectId
      ) {
        this.deps.requireCalendarRebind(ev.eventId)
        this.db
          .prepare('UPDATE calendar_event_automation SET project_name = ? WHERE event_id = ?')
          .run(ev.projectName, ev.eventId)
      }
      return (
        !old ||
        old.projectName !== ev.projectName ||
        old.title !== ev.title ||
        old.calendarName !== ev.calendarName ||
        old.startAt !== ev.startAt ||
        old.endAt !== ev.endAt
      )
    })
    if (changed.length || before.size) this.indexCalendarEvents(changed, new Set(before.keys()))
    return current
  }

  private saveCalendarMetadataAndTasks(cache: LocalCalendarCache, previous: LocalCalendarCache) {
    const effective = this.syncCachedCalendarTasks(cache, previous)
    this.deps.setSetting(
      'calendar_cache_meta',
      JSON.stringify({
        calendars: cache.calendars,
        defaultCalendarName: cache.defaultCalendarName,
        pendingOps: cache.pendingOps.map(storeCalendarOp),
        updatedAt: cache.updatedAt || Date.now()
      })
    )
    return effective
  }

  /** Save the calendar, pending edits and derived board in one transaction. */
  saveLocalCalendarCache(cache: LocalCalendarCache, migration?: { from: string; to: string }): void {
    this.saveCalendarSnapshot(cache, migration)
  }

  private saveCalendarSnapshot(
    cache: LocalCalendarCache,
    migration?: { from: string; to: string },
    before?: LocalCalendarCache
  ): void {
    const now = cache.updatedAt || Date.now()
    this.deps.runInTransaction(() => {
      const previous = before ?? this.getLocalCalendarCache()
      const existing = new Map(previous.events.map((ev) => [ev.eventId, ev]))
      const insertStmt = this.db.prepare(`
        INSERT OR REPLACE INTO calendar_events_cache (
          event_id, base_event_id, title, project_name,
          calendar_name, calendar_type, calendar_color, start_at, end_at,
          all_day, notes, is_recurring, occurrence_at, review_scope, is_read_only, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const ev of cache.events) {
        const old = existing.get(ev.eventId)
        existing.delete(ev.eventId)
        if (old && isDeepStrictEqual(old, ev)) continue
        insertStmt.run(
          ev.eventId,
          ev.baseEventId,
          ev.title,
          ev.projectName ?? null,
          ev.calendarName,
          ev.calendarType,
          ev.calendarColor ?? null,
          ev.startAt,
          ev.endAt,
          ev.allDay ? 1 : 0,
          ev.notes ?? '',
          ev.isRecurring ? 1 : 0,
          ev.occurrenceAt ?? null,
          null,
          ev.isReadOnly ? 1 : 0,
          now
        )
      }

      // A range pull cannot tell a deletion from a move into another week.
      // Keep only the local project link. This never schedules an agent.
      if (before && existing.size) {
        const keepProject = this.db.prepare(`
          INSERT OR IGNORE INTO calendar_event_automation (event_id, project_name, updated_at)
          VALUES (?, ?, ?)
        `)
        for (const event of existing.values()) {
          if (event.projectName) keepProject.run(event.eventId, event.projectName, now)
        }
      }
      const remove = this.db.prepare('DELETE FROM calendar_events_cache WHERE event_id = ?')
      for (const id of existing.keys()) remove.run(id)
      if (migration) {
        this.migrateCalendarAutomationEventId(migration.from, migration.to)
        const saved = cache.events.find((event) => event.eventId === migration.to)
        if (saved) this.deps.queueCalendarIdChange(migration.from, saved)
      }
      this.saveCalendarMetadataAndTasks(cache, previous)
    })
  }

  /**
   * Merges a freshly fetched macOS Calendar range into SQLite cache while preserving
   * cached events outside `[rangeStartAt, rangeEndAt]`.
   */
  mergeCalendarEventsCache(
    rangeStartAt: number,
    rangeEndAt: number,
    incomingEvents: CalendarEventItem[],
    meta?: {
      calendars?: CalendarMeta[]
      defaultCalendarName?: string
    }
  ): LocalCalendarCache {
    const current = this.getLocalCalendarCache()
    const mergedEvents = mergeRangeEventsIntoCache(
      current.events,
      rangeStartAt,
      rangeEndAt,
      incomingEvents,
      current.pendingOps
    )
    const known = new Set(current.events.map((event) => event.eventId))
    const projects = new Map(
      this.db
        .prepare('SELECT event_id, project_name FROM calendar_event_automation WHERE project_name IS NOT NULL')
        .all()
        .map((row) => [row.event_id, row.project_name])
    )
    for (const [i, event] of mergedEvents.entries()) {
      if (event.projectName || known.has(event.eventId)) continue
      const name = projects.get(event.eventId)
      if (typeof name === 'string' && name) mergedEvents[i] = { ...event, projectName: name }
    }
    const nextCache: LocalCalendarCache = {
      events: mergedEvents,
      calendars: meta?.calendars ?? current.calendars,
      defaultCalendarName: meta?.defaultCalendarName ?? current.defaultCalendarName,
      pendingOps: current.pendingOps,
      updatedAt: Date.now()
    }
    this.saveCalendarSnapshot(nextCache, undefined, current)
    return nextCache
  }
}
