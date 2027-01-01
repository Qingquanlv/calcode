import type { AgentLauncherTool, ToolType } from '../agents'
import type { DashboardRange, DashboardTargets, GanttRow, SessionStatus } from './board'
import type {
  AgentEffortLevel,
  CalendarAutomationStatus,
  CalendarEventAutomation,
  ProjectDeliveryMode,
  RepositoryProvider,
  SubtaskRunState,
  TagRecord,
  TaskPriority,
  TaskSourceKind
} from './calendar'

// Work-item trackers decoupled from Git/PR/CI code hosts (ready for Jira, Linear, etc.).
export type WorkItemSourceKind = 'github' | 'gitlab' | 'jira'

export interface RepositorySource {
  /** Older records and callers default to GitHub. */
  provider?: RepositoryProvider
  /** GitLab instance hostname, optionally including a port. */
  host?: string
  /** owner/repo or a GitLab group/subgroup/project path. */
  repo: string
}

export type GithubTrustMode = 'off' | 'observe' | 'auto'
export type GithubReplyMode = 'off' | 'draft' | 'auto'

export type GithubEventKind = 'issue' | 'pull_request' | 'comment' | 'review_comment' | 'ci'

export type GithubEventStatus =
  | 'new'
  | 'evaluating'
  | 'merged'
  | 'interrupted'
  | 'observing'
  | 'scheduled'
  | 'ignored'
  | 'failed'

export interface GithubTriggerRule {
  id: string
  name: string
  instruction: string
  enabled: boolean
}

export interface GithubRuleAssessment {
  ruleId: string
  matched: boolean
  reason: string
}

export interface GithubTriggerBinding extends RepositorySource {
  id: string
  /** Optional workflow display name when a repository hosts multiple trigger flows. */
  name?: string | null
  projectId: string | null
  projectName: string | null
  projectPath: string | null
  defaultBranch: string
  enabled: boolean
  trustMode: GithubTrustMode
  listenIssues: boolean
  listenPrs: boolean
  listenComments: boolean
  listenCi: boolean
  labels: string[]
  allowedHumans: string[]
  allowedBots: string[]
  autoCreateSession: boolean
  createWorktree: boolean
  preRunPrompt?: string | null
  executionSkill?: string | null
  deliveryMode?: ProjectDeliveryMode
  agentTool: AgentLauncherTool | null
  agentModel: string | null
  agentEffort: AgentEffortLevel | null
  defaultDurationMin: number
  ciUrgent: boolean
  pollIntervalSec: number
  replyMode?: GithubReplyMode
  replyOnAccept?: boolean
  replyOnAttention?: boolean
  replyOnReady?: boolean
  autoSelectAgent?: boolean
  baselineAt: number
  lastPollAt: number | null
  lastCiStateJson: string | null
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export interface GithubTriggerBindingInput extends RepositorySource {
  id?: string
  /** Optional workflow display name (e.g. "Issue auto-fix", "PR review & merge"). */
  name?: string | null
  /** Allow creating/editing multiple independent workflows targeting the same repository. */
  allowDuplicateRepo?: boolean
  projectId?: string | null
  projectName?: string | null
  projectPath?: string | null
  defaultBranch?: string
  enabled?: boolean
  trustMode?: GithubTrustMode
  listenIssues?: boolean
  listenPrs?: boolean
  listenComments?: boolean
  listenCi?: boolean
  labels?: string[]
  allowedHumans?: string[]
  allowedBots?: string[]
  autoCreateSession?: boolean
  createWorktree?: boolean
  preRunPrompt?: string | null
  executionSkill?: string | null
  deliveryMode?: ProjectDeliveryMode
  agentTool?: AgentLauncherTool | null
  agentModel?: string | null
  agentEffort?: AgentEffortLevel | null
  defaultDurationMin?: number
  ciUrgent?: boolean
  pollIntervalSec?: number
  replyMode?: GithubReplyMode
  replyOnAccept?: boolean
  replyOnAttention?: boolean
  replyOnReady?: boolean
  autoSelectAgent?: boolean
}

export type AutomationOutboxTargetKind = 'issue_comment' | 'pr_comment' | 'review_reply'
export type AutomationOutboxPurpose = 'acknowledgement' | 'attention' | 'result'
export type AutomationOutboxStatus = 'draft' | 'pending' | 'sent' | 'gone' | 'failed' | 'withdrawn'
export type AutomationOutboxErrorCode =
  | 'NOT_FOUND'
  | 'VALIDATION_FAILED'
  | 'POLICY_BLOCKED'
  | 'ORDER_BLOCKED'
  | 'SEND_FAILED'
  | 'ALREADY_SENT'
  | 'SERVICE_UNAVAILABLE'

export interface AutomationOutboxActionResult {
  ok: boolean
  item: AutomationOutboxRecord | null
  error?: string
  errorCode?: AutomationOutboxErrorCode
}

export interface AutomationOutboxRecord {
  id: string
  /** Canonical FIFO group, e.g. gitlab:host/group/project#11. */
  ticketKey: string
  calendarEventId: string | null
  triggerEventId: string | null
  provider: RepositoryProvider
  host: string | null
  repo: string
  targetKind: AutomationOutboxTargetKind
  targetNumber: number
  targetCommentId: string | null
  purpose: AutomationOutboxPurpose
  body: string
  status: AutomationOutboxStatus
  attempts: number
  nextRetryAt: number | null
  lastError: string | null
  sentUrl: string | null
  createdAt: number
  updatedAt: number
}

/** FIFO dependencies computed for the review queue, never stored on the reply. */
export interface AutomationOutboxReviewItem extends AutomationOutboxRecord {
  blockedByDraftId?: string
  blockedPendingCount?: number
}

export interface GithubTriggerEvent extends RepositorySource {
  id: string
  /** The primary trigger owns the decision, retry and all calendar receipts. */
  mergedIntoEventId?: string | null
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
  decisionOutcome: 'accept' | 'ignore' | 'observe' | 'failed' | null
  decisionReason: string | null
  ruleAssessments: GithubRuleAssessment[]
  calendarEventIds: string[]
  chatMessageId: string | null
  eventAt: number
  createdAt: number
  updatedAt: number
}

export interface GithubAutomationConfig {
  enabled: boolean
  ghCliPath: string
  glabCliPath?: string
  pollIntervalSec: number
  workdayStartHour: number
  workdayStartMin: number
  workdayEndHour: number
  workdayEndMin: number
  defaultDurationMin: number
  maxGlobalRunning: number
  maxPerRepoRunning: number
  dispatchPaused: boolean
  rules: GithubTriggerRule[]
}

export interface GithubAuthStatus {
  installed: boolean
  authenticated: boolean
  account: string | null
  ghPath: string | null
  scopes: string[]
  error?: string
}

export interface GithubRepoSummary {
  nameWithOwner: string
  defaultBranch: string
  isPrivate: boolean
  updatedAt: string
}

export interface GithubAutomationExecutionItem {
  eventId: string
  title: string
  projectName: string | null
  projectPath: string | null
  tagId: string | null
  tagName: string | null
  startAt: number
  endAt: number
  automation: CalendarEventAutomation
  sourceTriggerEventId: string | null
  sourceUrl: string | null
  sourceProvider?: RepositoryProvider | null
  sourceKind?: GithubEventKind | null
}

export interface GithubAutomationSnapshot {
  config: GithubAutomationConfig
  authStatus: GithubAuthStatus
  gitlabAuthStatuses?: Array<GithubAuthStatus & { host: string }>
  bindings: GithubTriggerBinding[]
  events: GithubTriggerEvent[]
  tags: TagRecord[]
  executions: GithubAutomationExecutionItem[]
  outbox?: AutomationOutboxReviewItem[]
  queue: {
    dispatchPaused: boolean
    runningGlobal: number
    queuedGlobal: number
    maxGlobalRunning: number
    maxPerRepoRunning: number
  }
  observingCount: number
  lastPollAt: number | null
}

export interface DashboardQueryInput {
  range: DashboardRange
  /** Optional custom range start timestamp (ms), used when range === 'custom' (max 31 days). */
  customStartAt?: number | null
  /** Optional custom range end timestamp (ms), used when range === 'custom' (max 31 days). */
  customEndAt?: number | null
  /** Optional Task (formerly project) filter */
  /** Empty string selects ungrouped tasks. Null or omitted includes all groups. */
  taskGroupName?: string | null
  /** Optional Agent tool filter */
  tool?: ToolType | null
  now?: number
}

export interface DashboardKpiItem {
  id: string
  title: string
  bigVal: string
  unit?: string
  deltaText: string
  deltaGood: boolean | null
  passed: boolean | null
  sub: string
}

export interface DashboardTaskRow {
  id: string
  name: string
  status: 'completed' | 'in_progress' | 'todo'
  onTime: boolean
  health: number
  cycleMs: number
  doneSubtasks: number
  totalSubtasks: number
  inProgSubtasks: number
  todoSubtasks: number
  plannedMs: number
  actualAiMs: number
  actualSpanMs: number
  totalTokens: number
  estimatedCostUsd: number
  tokenEstimated: boolean
  commits: number | null
  lastActiveAt: number | null
  risks: string[]
  /** Unfinished tasks currently blocked by error or questioning. */
  activeBlockedCount?: number
  /** Unfinished tasks currently overdue past deadline (+15m grace). */
  activeOverdueCount?: number
  /** Unfinished tasks awaiting human review (answered). */
  activeReviewCount?: number
}

export interface DashboardProjectRow {
  id: string
  name: string
  commits: number | null
  totalSubtasks: number
  doneSubtasks: number
  totalTokens: number
  estimatedCostUsd: number
  tokenEstimated: boolean
}

export interface DashboardSubtaskSession {
  rowId: string
  tool: ToolType | null
  sessionId: string | null
  status: SessionStatus
  startedAt: number | null
  endedAt: number | null
  sessionTitle?: string | null
  bindingSource?: GanttRow['bindingSource']
}

export interface SubtaskCompletionTarget {
  tool: ToolType | null
  sessionId: string | null
}

export interface SetSubtaskCompletionInput {
  taskKey?: string
  eventId?: string
  tool?: ToolType | null
  sessionId?: string | null
  sessions?: SubtaskCompletionTarget[]
  scopeTool?: ToolType | null
  completed: boolean
}

export interface SetSubtaskCompletionResult {
  ok: boolean
  status?:
    | 'completed'
    | 'partial'
    | 'already_completed'
    | 'remaining_pending'
    | 'not_acceptable'
    | 'running'
    | 'reopened'
  updatedCount?: number
  alreadyCompletedCount?: number
  updatedSessions?: SubtaskCompletionTarget[]
  remainingPending?: DashboardSubtaskSession[]
  error?: string
}

export interface DashboardSubtaskRow {
  taskKey: string
  taskGroupName: string
  title: string
  priority?: TaskPriority
  status: SessionStatus
  tool: ToolType | null
  sessionId: string | null
  rowId: string | null
  plannedMs: number
  plannedStartAt?: number | null
  plannedEndAt: number | null
  startedAt: number | null
  endedAt: number | null
  completedAt: number | null
  aiMs: number
  waitMs: number
  askMs: number
  turns: number
  overdueMs: number
  totalTokens: number
  estimatedCostUsd: number
  tokenEstimated: boolean
  isManuallyCompleted: boolean
  sessions?: DashboardSubtaskSession[]
}

export interface DashboardAgentRow {
  tool: ToolType
  label: string
  sessions: number
  completedRate: number
  p50TurnMs: number
  askRate: number
  avgCloseTurns: number
  errorRate: number
  totalTokens: number
  estimatedCostUsd: number
  avgTokensPerSession: number
  tokenEstimated: boolean
  profile: string
}

export interface DashboardTrendPoint {
  label: string
  added: number
  done: number
  aiMinutes: number
}

export interface DashboardTokenUsageEntry {
  tool: ToolType
  model: string
  sessions: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  estimatedCostUsd: number
  cacheSavedUsd: number
  isEstimated: boolean
}

export type DashboardMetricId =
  | 'task_delivery'
  | 'task_ontime'
  | 'task_cycle'
  | 'subtask_delivery'
  | 'subtask_avg_duration'
  | 'subtask_concurrency'
  | 'total_tokens'
  | 'est_cost'
  | 'avg_tokens_per_task'

export interface DashboardMetricBucket {
  startAt: number
  endAt: number
  label: string
  values: Record<DashboardMetricId, number>
}

export interface DashboardSnapshot {
  range: DashboardRange
  rangeLabel: string
  prevLabel: string
  startAt: number
  endAt: number
  generatedAt: number
  summary: {
    prevStartAt: number
    prevEndAt: number
    targets: DashboardTargets
    taskDone?: number
    taskInProg?: number
    taskTodo?: number
    taskOnTimeDone: number
    taskTotalCycleMs: number
    /** Deliveries attributed to the selected period, distinct from current completion status. */
    subDone: number
    subInProg?: number
    subTodo?: number
    /** Delivered tasks completed within planned deadline (+15m grace). */
    subOnTimeDone?: number
    subOnTimePct?: number
    subTotalDurMs: number
    subActiveCount: number
    subTokenActiveCount?: number
    subConcurrencyPeak?: number
    avgTokensPerSubtask: number
    /** Deduplicated by tool and session across all subtasks in scope. */
    totalCostUsd: number
  }
  taskKpis: DashboardKpiItem[]
  subtaskKpis: DashboardKpiItem[]
  tokenKpis: DashboardKpiItem[]
  tasks: DashboardTaskRow[]
  subtasks: DashboardSubtaskRow[]
  projects?: DashboardProjectRow[]
  agents: DashboardAgentRow[]
  trend: DashboardTrendPoint[]
  flow: {
    aiMs: number
    waitMs: number
    askMs: number
    flowEfficiencyPct: number
    p50HumanLatencyMs: number
    peakAgentConcurrency: number
    lowTurnPassRatePct: number
  }
  tokenBreakdown: {
    inputTokens: number
    outputTokens: number
    cachedTokens: number
    totalTokens: number
    inputSharePct: number
    outputSharePct: number
    cacheHitPct: number
    cacheSavedUsd: number
    hasEstimated: boolean
    byToolModel?: DashboardTokenUsageEntry[]
  }
  automation: {
    created: number
    missed: number
    failed: number
    pending: number
    successRatePct: number | null
  }
  metricSeries?: {
    hourly: DashboardMetricBucket[]
    daily: DashboardMetricBucket[]
  }
}

export type TriageRiskLevel = 'low' | 'medium' | 'high'

export type HandoffOptionAction =
  | 'reply'
  | 'complete'
  | 'complete_keep_worktree'
  | 'send_error'
  | 'create_pr'
  | 'replay_comments'
  | 'trigger_start'
  | 'stop_subtask'
  | 'open_native'
  | 'snooze'
  | 'dismiss'

export interface TriageQuickOption {
  id?: string
  label: string
  description?: string
  reply: string
  action?: HandoffOptionAction
  recommended?: boolean
}

export type TriageStateTool = ToolType | 'event'

export interface HandoffDecisionReceipt {
  itemId: string
  rowId: string | null
  tool: TriageStateTool
  sessionId: string
  taskTitle: string
  projectName?: string | null
  optionKey?: string | null
  optionLabel: string
  action: HandoffOptionAction
  dispatchedReply?: string | null
  resumed?: boolean
  decidedBy: 'human'
  parentRunId?: string | null
  status: 'ok' | 'failed'
  error?: string | null
}

export interface TriageAnalysisResult {
  blockerSummary: string
  readyToAccept?: boolean
  riskLevel: TriageRiskLevel
  riskReason: string
  recommendedReply: string
  quickOptions: TriageQuickOption[]
  analyzedAt: number
  model?: string
}

export type TriageItemCategory =
  | 'questioning'
  | 'error'
  | 'waiting_human'
  | 'interrupted'
  | 'missed'
  | 'ready_review'
  | 'answered'

export interface TriageAutomationMeta {
  workerSummary?: string | null
  updatedAt?: number
  eventId: string
  status: CalendarAutomationStatus
  runState: SubtaskRunState | null
  lastError: string | null
  worktreePath: string | null
  worktreeBranch: string | null
  prNumber: number | null
  prUrl: string | null
  prState: string | null
  prCiStatus: string | null
  deliveryMode: ProjectDeliveryMode | null
  canCreatePr: boolean
  pendingCommentEventIds: string[]
  pendingCommentCount: number
  pendingOutboxItems: AutomationOutboxReviewItem[]
}

export interface TriageItemStateRecord {
  tool: TriageStateTool
  sessionId: string
  priorityOverride: TaskPriority | null
  snoozedUntil: number | null
  dismissedMessageTs: number | null
  lastRepliedMessageTs: number | null
  lastRepliedAt: number | null
  lastReplyError: string | null
  updatedAt: number
}

export interface TriageQueueItem {
  itemId: string
  rowId: string
  taskKey: string
  eventId: string | null
  tagId: string | null
  tagName: string | null
  projectName: string
  taskTitle: string
  tool: TriageStateTool
  sessionId: string
  hasSession: boolean
  cwd?: string
  status: 'questioning' | 'error' | 'answered'
  category: TriageItemCategory
  priority: TaskPriority
  sourceKind?: TaskSourceKind
  score: number
  reasons: string[]
  waitingSinceAt: number
  lastMessageTs: number
  startAt: number | null
  plannedEndAt: number | null
  canDirectReply: boolean
  latestPromptSnippet: string
  lastReplyError: string | null
  analysis: TriageAnalysisResult | null
  analyzing: boolean
  automation?: TriageAutomationMeta | null
}
