import type { AgentLauncherTool, ToolType } from '../agents'

// Repository automation code host provider. Existing GitHub bindings and IPC names stay compatible.
export type RepositoryProvider = 'github' | 'gitlab'

export type CalendarMutationSpan = 'thisEvent' | 'futureEvents'

export interface CalendarMeta {
  name: string
  type: string
  allowsModifications: boolean
  color?: string
  isDefault?: boolean
}

export type AgentEffortLevel = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type ProjectDeliveryMode = 'local_only' | 'push' | 'create_pr'

export function isProjectDeliveryMode(value: unknown): value is ProjectDeliveryMode {
  return value === 'local_only' || value === 'push' || value === 'create_pr'
}

export interface ProjectRemoteInfo {
  provider: RepositoryProvider
  host?: string
  repo: string
  remoteUrl: string
}

export interface ExecutionSkillSummary {
  /** Canonical ID: '<name>' or '<plugin>:<skill>' (e.g. 'tdd', 'superpowers:brainstorming'). */
  id: string
  name: string
  description: string
  plugin: string | null
  scope: 'project' | 'user'
  /** Engines with native discovery/trigger support for this skill. */
  nativeTools: ToolType[]
  /** Heuristic hint for subagent-heavy playbooks when paired with headless AGY CLI. */
  requiresSubagents: boolean
}

export interface SaveProjectWorkflowInput {
  projectId: string
  name?: string
  rootPath?: string
  workerId?: string | null
  preRunPrompt?: string | null
  executionSkill?: string | null
  deliveryMode?: ProjectDeliveryMode
}

export interface CreateProjectInput {
  name?: string
  rootPath: string
  workerId?: string | null
}

export interface ProjectRecord {
  id: string
  name: string
  rootPath: string
  /** Optional remote SSH worker ID (`null`/undefined means local Primary Host). */
  workerId?: string | null
  workerName?: string | null
  isGitRepo?: boolean
  remoteSource?: ProjectRemoteInfo | null
  /** Manual-task pre-run prompt override for this project. */
  preRunPrompt?: string | null
  /** Optional default canonical execution skill ID (e.g. 'superpowers:brainstorming', 'tdd'). */
  executionSkill?: string | null
  /** Manual-task post-run action for this project. */
  deliveryMode?: ProjectDeliveryMode
  createdAt: number
  updatedAt: number
}

export interface GitBranchListResult {
  isGitRepo: boolean
  defaultBranch: string | null
  branches: string[]
}

export interface AgentLaunchOption {
  tool: AgentLauncherTool
  label: string
  enabled: boolean
  detected: boolean
  models: string[]
  defaultModel: string
  supportsEffort: boolean
  effortLevels: AgentEffortLevel[]
  /** Optional per-model effort overrides when specific models support a subset of `effortLevels`. */
  modelEffortLevels?: Record<string, AgentEffortLevel[]>
}

export type TaskPriority = 'P0' | 'P1' | 'P2'

export function isTaskPriority(value: unknown): value is TaskPriority {
  return value === 'P0' || value === 'P1' || value === 'P2'
}

export const TASK_PRIORITY_RANK: Record<TaskPriority, number> = {
  P0: 0,
  P1: 1,
  P2: 2
}

export function taskPriorityRank(priority: TaskPriority | null | undefined): number {
  return priority === 'P0' ? 0 : priority === 'P2' ? 2 : 1
}

export type TaskSourceKind = 'github' | 'gitlab' | 'manual'

export function isTaskSourceKind(value: unknown): value is TaskSourceKind {
  return value === 'github' || value === 'gitlab' || value === 'manual'
}

export function resolveTaskSourceKind(value: unknown): TaskSourceKind {
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === 'github' || normalized === 'gitlab' || normalized === 'manual') {
      return normalized
    }
  }
  return 'manual'
}

export interface TagRecord {
  id: string
  name: string
  projectId: string | null
  projectName: string | null
  budgetUsd?: number | null
  createdAt: number
  updatedAt: number
}

export interface TagSharedFileEntry {
  name: string
  sizeBytes: number
  updatedAt: number
  isMarkdown: boolean
}

export interface UpsertTagInput {
  id?: string
  name: string
  projectId?: string | null
  projectName?: string | null
  budgetUsd?: number | null
}

export interface DeleteTagInput {
  tagId: string
  /** When true, also delete linked non-running writable local calendar event blocks. */
  deleteTasks?: boolean
}

export interface DeleteTagResult {
  ok: boolean
  deletedTagId?: string
  detachedEventIds: string[]
  deletedEventIds: string[]
  skippedReadOnlyEventIds: string[]
  error?: string
}

export type CalendarAutomationStatus =
  | 'pending'
  | 'queued'
  | 'preparing'
  | 'interrupted'
  | 'running'
  | 'created'
  | 'missed'
  | 'failed'

export type CalendarLaunchMode = 'immediate' | 'scheduled'

export type SubtaskRunState =
  | 'queued'
  | 'running'
  | 'stopping'
  | 'waiting_human'
  | 'in_review'
  | 'ready'
  | 'blocked'
  | 'failed'
  | 'dropped'
  | 'completed'
  | 'cancelled'

export type SubtaskPrState = 'open' | 'merged' | 'closed'
export type SubtaskPrCiStatus = 'pending' | 'passing' | 'failing'
export type WorktreeMode = 'isolated' | 'tag_shared'

export interface QueryTagsInput {
  query?: string
  projectId?: string | null
  limit?: number
  offset?: number
}

export interface QueryTagsResult {
  items: TagRecord[]
  total: number
  hasMore: boolean
  nextOffset: number
  exactMatch: TagRecord | null
}

export interface PrerequisiteCandidateItem {
  eventId: string
  title: string
  startAt: number
  tagId: string | null
  projectId: string | null
  projectName: string | null
  completed: boolean
}

export interface QueryPrerequisiteCandidatesInput {
  currentEventId?: string | null
  selectedDepIds?: readonly string[]
  selectedTagId?: string | null
  selectedProjectId?: string | null
  query?: string
  limit?: number
  offset?: number
}

export interface QueryPrerequisiteCandidatesResult {
  items: PrerequisiteCandidateItem[]
  total: number
  hasMore: boolean
  nextOffset: number
}

export interface CalendarEventAutomation {
  eventId: string
  projectId: string | null
  projectName: string | null
  projectPath: string | null
  tagId?: string | null
  tagName?: string | null
  priority?: TaskPriority
  sourceKind?: TaskSourceKind
  sourceRef?: string | null
  sourceUrl?: string | null
  description?: string | null
  agentTool: AgentLauncherTool | null
  agentModel: string | null
  agentEffort: AgentEffortLevel | null
  autoCreateSession: boolean
  allowEarlyStart?: boolean
  dependsOnEventIds?: string[]
  createWorktree: boolean
  worktreeMode?: WorktreeMode
  baseBranch: string | null
  worktreePath?: string | null
  worktreeBranch?: string | null
  launchMode?: CalendarLaunchMode
  runState?: SubtaskRunState | null
  /** Matched external repository listener ID (null for manual tasks). */
  bindingId?: string | null
  /** Snapshotted pre-run prompt bound to this subtask. */
  preRunPrompt?: string | null
  /** Snapshotted canonical execution skill ID (explicit null disables inherited default). */
  executionSkill?: string | null
  /** Snapshotted post-run action bound to this subtask. */
  deliveryMode?: ProjectDeliveryMode | null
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
  /** Optional remote SSH worker ID owning this task execution (`null` = local host). */
  workerId?: string | null
  workerName?: string | null
  status: CalendarAutomationStatus
  createdSessionId?: string | null
  activeRunId?: string | null
  lastError?: string | null
  triggeredAt?: number | null
  updatedAt: number
}

export interface CalendarEventAutomationInput {
  projectId: string | null
  projectName?: string | null
  projectPath?: string | null
  workerId?: string | null
  tagId?: string | null
  tagName?: string | null
  priority?: TaskPriority | null
  sourceKind?: TaskSourceKind
  sourceRef?: string | null
  sourceUrl?: string | null
  description?: string | null
  agentTool: AgentLauncherTool | null
  agentModel?: string | null
  agentEffort?: AgentEffortLevel | null
  autoCreateSession: boolean
  allowEarlyStart?: boolean
  dependsOnEventIds?: string[]
  createWorktree: boolean
  worktreeMode?: WorktreeMode
  baseBranch?: string | null
  launchMode?: CalendarLaunchMode
  bindingId?: string | null
  preRunPrompt?: string | null
  executionSkill?: string | null
  deliveryMode?: ProjectDeliveryMode | null
  /** Optional explicit status reset (e.g. when user reschedules a missed event into the future). */
  resetStatusToPending?: boolean
}

export type CalendarAutomationUndoBlockedReason =
  | 'session_created'
  | 'launch_running'
  | 'worktree_preparing'
  | 'launch_interrupted'
  | 'worktree_created'
  | 'pr_linked'
  | 'subtask_closed'
  | 'persist_failed'

export interface CalendarAutomationSnapshot extends CalendarEventAutomationInput {
  /** Preserves untriggered status (e.g. missed vs pending) when restoring across undo/redo. */
  status?: Extract<CalendarAutomationStatus, 'pending' | 'queued' | 'missed' | 'failed'>
}

export interface RestoreCalendarAutomationResult {
  status: 'restored' | 'partial' | 'blocked'
  automation: CalendarEventAutomation | null
  blockedReasons: CalendarAutomationUndoBlockedReason[]
  autoCreateDisabled?: boolean
}

export interface CreateScheduledTaskInput {
  dependsOnEventIds?: string[]
  tagId?: string | null
  tagName?: string | null
  title: string
  description?: string
  notes?: string
  projectId?: string | null
  projectName?: string | null
  projectPath?: string | null
  workerId?: string | null
  sourceKind?: TaskSourceKind
  sourceRef?: string | null
  sourceUrl?: string | null
  priority?: TaskPriority
  agentTool?: AgentLauncherTool | null
  agentModel?: string | null
  agentEffort?: AgentEffortLevel | null
  autoCreateSession?: boolean
  allowEarlyStart?: boolean
  createWorktree?: boolean
  worktreeMode?: WorktreeMode
  baseBranch?: string | null
  launchMode?: CalendarLaunchMode
  durationMin?: number
  startAt?: number
  endAt?: number
  bindingId?: string | null
  preRunPrompt?: string | null
  executionSkill?: string | null
  deliveryMode?: ProjectDeliveryMode | null
  calendarName?: string
}

export interface CreateScheduledTaskResult {
  tag?: TagRecord | null
  event: CalendarEventItem
  automation: CalendarEventAutomation
}

export interface CompleteSubtaskInput {
  eventId: string
  closedReason?: string
  cleanWorktree?: boolean
  autoCleanIfClean?: boolean
  forceCleanWorktree?: boolean
  /** When true, cancel any active session and wait for slot release before marking completed. */
  stopBeforeComplete?: boolean
}

export interface CompleteSubtaskResult {
  ok: boolean
  automation?: CalendarEventAutomation | null
  worktreeCleaned?: boolean
  worktreePreservedReason?: string | null
  error?: string
}

export interface AttachSubtaskFollowupResult {
  ok: boolean
  mode?: 'resumed' | 'new_session_same_worktree' | 'appended_notes'
  tool?: ToolType | null
  sessionId?: string | null
  code?: 'NOT_FOUND' | 'SESSION_MISMATCH' | 'SUBTASK_CLOSED' | 'NO_WORKTREE' | 'SEND_FAILED'
  error?: string
}

export interface SubtaskDeliverySnapshot {
  eventId: string
  automation: CalendarEventAutomation
  /** Whether the subtask's backing session/launch is currently running (aligned with Gantt guard). */
  isRunning?: boolean
  worktree: {
    exists: boolean
    path: string
    branch: string | null
    headSha: string | null
    dirtyFiles: number
    aheadCount: number
    behindCount: number
  } | null
  pr: {
    provider: RepositoryProvider
    repo: string
    number: number
    url: string | null
    state: SubtaskPrState
    headSha: string | null
    ciStatus: SubtaskPrCiStatus | null
    failedChecks: string[]
  } | null
  deliveryMode?: ProjectDeliveryMode
  remoteSource?: ProjectRemoteInfo | null
  repoBinding: {
    id: string
    provider: RepositoryProvider
    repo: string
    defaultBranch: string
  } | null
}

export interface StopSubtaskResult {
  ok: boolean
  state?: 'stopping' | 'cancelled'
  cancelRequested?: boolean
  confirmed?: boolean
  error?: string
}

export interface SubtaskPublishActionInput {
  eventId: string
  action: 'commit_and_push' | 'create_pr' | 'verify_delivery'
  commitMessage?: string
  prTitle?: string
  prBody?: string
}

export interface SubtaskPublishActionResult {
  ok: boolean
  automation?: CalendarEventAutomation | null
  snapshot?: SubtaskDeliverySnapshot | null
  branch?: string | null
  committed?: boolean
  pushed?: boolean
  prNumber?: number | null
  prUrl?: string | null
  existed?: boolean
  stdout?: string
  stderr?: string
  error?: string
}

export interface CalendarEventItem {
  eventId: string
  baseEventId: string
  title: string
  projectName: string | null
  calendarName: string
  calendarType: string
  calendarColor?: string
  startAt: number
  endAt: number
  allDay: boolean
  notes: string
  isRecurring: boolean
  occurrenceAt?: number
  isReadOnly?: boolean
}

export interface CreateCalendarEventInput {
  projectName?: string
  title: string
  startAt: number
  endAt: number
  allDay?: boolean
  notes?: string
  calendarName?: string
}

export interface UpdateCalendarEventInput {
  eventId: string
  baseEventId?: string
  occurrenceAt?: number
  span?: CalendarMutationSpan
  projectName?: string
  title: string
  startAt: number
  endAt: number
  allDay?: boolean
  notes?: string
  calendarName?: string
}

export interface DeleteCalendarEventInput {
  eventId: string
  baseEventId?: string
  occurrenceAt?: number
  span?: CalendarMutationSpan
}

export type CalendarEventsResult =
  | {
      ok: true
      events: CalendarEventItem[]
      calendars: CalendarMeta[]
      defaultCalendarName: string
    }
  | {
      ok: false
      errorCode: 'PERMISSION_DENIED' | 'HELPER_FAILED'
      message: string
    }

export interface ScheduleExistingTaskInput {
  taskKey: string
  startAt: number
  endAt: number
}

export type ScheduleExistingTaskResult =
  | { ok: true; event: CalendarEventItem }
  | { ok: false; error: string; conflict?: boolean }

export interface RescheduleCalendarEventInput {
  eventId: string
  startAt: number
  endAt: number
  allDay?: boolean
  title?: string
  notes?: string
  priority?: TaskPriority
}

export type RescheduleCalendarEventResult =
  | { ok: true; event: CalendarEventItem }
  | { ok: false; error: string }

export type PendingCalendarOp =
  | { kind: 'create'; tempId: string; input: CreateCalendarEventInput }
  | { kind: 'update'; eventId: string; input: UpdateCalendarEventInput }
  | { kind: 'delete'; eventId: string; input: DeleteCalendarEventInput; previousUpdate?: UpdateCalendarEventInput }

export interface LocalCalendarCache {
  events: CalendarEventItem[]
  calendars: CalendarMeta[]
  defaultCalendarName: string
  pendingOps: PendingCalendarOp[]
  updatedAt: number
}

export interface CalendarChatMutationAction {
  kind: 'create' | 'update' | 'delete'
  summary: string
  eventId?: string
  projectName?: string | null
  title: string
  startAt?: number
  endAt?: number
  ok: boolean
  error?: string
}

export interface CalendarUndoEntry {
  kind: 'delete_created' | 'restore_updated' | 'recreate_deleted'
  eventId?: string
  baseEventId?: string
  occurrenceAt?: number
  createdTagId?: string
  hadAutomation?: boolean
  previousAutomation?: CalendarAutomationSnapshot | null
  previousTagId?: string | null
  previousTagName?: string | null
  previousPriority?: TaskPriority | null
  previousAllowEarlyStart?: boolean
  previousDependsOnEventIds?: string[]
  previousPayload?: {
    title: string
    projectName?: string
    startAt: number
    endAt: number
    allDay: boolean
    notes: string
    calendarName: string
  }
}
