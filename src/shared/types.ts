import type { LanguagePreference } from './i18n'
import type {
  RemoteAccessConfig,
  RemoteAccessStatus,
  RemoteDeviceRecord,
  RemotePairingCodeInfo,
  RemotePermissionScope,
  RemoteTestConnectionResult
} from './types/remote'
import type {
  RemoteDirectoryListResult,
  RemoteWorkerInput,
  RemoteWorkerSummary,
  RemoteWorkerTestResult,
  SshConfigHostCandidate
} from './types/worker'

export * from './types/remote'
export * from './types/worker'
import type { ConnectionResult, LocalAgent, ModelProbe, OnboardingAction } from './onboarding'
import type { ToolType } from './agents'
import type {
  AutomationOutboxActionResult,
  DashboardQueryInput,
  DashboardSnapshot,
  GithubAuthStatus,
  GithubAutomationConfig,
  GithubAutomationSnapshot,
  GithubRepoSummary,
  GithubTriggerBinding,
  GithubTriggerBindingInput,
  HandoffDecisionReceipt,
  HandoffOptionAction,
  SetSubtaskCompletionInput,
  SetSubtaskCompletionResult,
  TriageAnalysisResult,
  TriageQueueItem,
  TriageStateTool
} from './types/automation'
import type {
  AgentStatusInfo,
  AppSection,
  AppSettings,
  BoardSnapshot,
  BoardUpdate,
  CachedSummary,
  DiscoverLlmModelsResult,
  GanttCompletionInput,
  GanttPlan,
  LaunchResult,
  OpenNativeAppRequest,
  SaveLlmProviderInput,
  SessionIndexItem,
  SessionRuntimeState,
  SettingsPatch
} from './types/board'
import type {
  AgentEffortLevel,
  AgentLaunchOption,
  AttachSubtaskFollowupResult,
  CalendarAutomationSnapshot,
  CalendarEventAutomation,
  CalendarEventAutomationInput,
  CalendarEventsResult,
  CalendarMeta,
  CompleteSubtaskInput,
  CompleteSubtaskResult,
  CreateProjectInput,
  CreateScheduledTaskInput,
  CreateScheduledTaskResult,
  DeleteTagInput,
  DeleteTagResult,
  GitBranchListResult,
  LocalCalendarCache,
  PendingCalendarOp,
  ProjectRecord,
  ScheduleExistingTaskInput,
  ScheduleExistingTaskResult,
  RescheduleCalendarEventInput,
  RescheduleCalendarEventResult,
  QueryPrerequisiteCandidatesInput,
  QueryPrerequisiteCandidatesResult,
  QueryTagsInput,
  QueryTagsResult,
  RestoreCalendarAutomationResult,
  SaveProjectWorkflowInput,
  ExecutionSkillSummary,
  StopSubtaskResult,
  SubtaskDeliverySnapshot,
  SubtaskPublishActionInput,
  SubtaskPublishActionResult,
  TagRecord,
  TagSharedFileEntry,
  TaskPriority,
  UpsertTagInput
} from './types/calendar'
import type {
  AttachedCalendarEventRef,
  AttachedTaskRowRef,
  ChiefOfStaffProactivity,
  DeterministicBriefing,
  ListReviewReportsInput,
  MemoryEntryMeta,
  MemoryEntryStatus,
  ReviewRange,
  ReviewReport,
  SessionChatStreamEvent,
  TaskChatHistoryQuery,
  TaskChatImageAttachment,
  TaskChatImageBatchResult,
  TaskChatMemoryFiles,
  TaskChatMemoryStatus,
  TaskChatMessage,
  TaskChatProgressEvent,
  TaskChatState,
  VoiceInputEvent
} from './types/chat'

export type { ToolType, AgentLauncherTool } from './agents'
export * from './types/board'
export * from './types/calendar'
export * from './types/chat'
export * from './types/automation'

export type QuotaWindow = { usedPct: number; resetAt: number | null }
export type QuotaReason = 'unsupported' | 'not_signed_in' | 'missing_key' | 'no_sample'
  | 'missing_window' | 'invalid_data' | 'permission_denied' | 'timeout'
  | 'read_failed' | 'expired' | 'outdated'
export interface QuotaGroup {
  id: string
  label: string
  window5h: QuotaWindow | null
  windowWeek: QuotaWindow | null
}
export interface QuotaBalanceEntry {
  currency: string
  total: number
  granted: number
  toppedUp: number
}
export interface QuotaPrepaidBalance {
  available: boolean
  entries: QuotaBalanceEntry[]
}
export interface QuotaItem {
  id: string
  kind: 'agent' | 'api'
  label?: string
  presetId?: string
  usedPct: number | null
  window5h: QuotaWindow | null
  windowWeek: QuotaWindow | null
  resetAt: number | null
  status: 'ok' | 'partial' | 'unavailable' | 'stale' | 'error'
  unavailableReason: QuotaReason | null
  observedAt: number | null
  localUsage: { tokens5h: number | null; tokens7d: number | null; partial: boolean } | null
  groups?: QuotaGroup[] | null
  prepaidBalance?: QuotaPrepaidBalance | null
}
export type QuotaSnapshot = { checkedAt: number; items: QuotaItem[] }

export interface ElectronAPI {
  getQuotaSnapshot(): Promise<QuotaSnapshot>
  refreshQuota(): Promise<QuotaSnapshot>
  guideState(action: OnboardingAction): Promise<boolean>
  scanAgents(): Promise<LocalAgent[]>
  verifyAgent(tool: ToolType): Promise<ConnectionResult>
  testModel(input: ModelProbe): Promise<ConnectionResult>
  setGanttCompletion(input: GanttCompletionInput): Promise<{ synced: boolean; message: string }>
  listGanttPlans(): Promise<GanttPlan[]>
  getBoard(windowStart: number, windowEnd: number, options?: { background?: boolean }): Promise<BoardSnapshot>
  refreshSessions(windowStart: number, windowEnd: number): Promise<BoardSnapshot>
  getSessionDetail(
    tool: ToolType,
    sessionId: string
  ): Promise<{ state: SessionRuntimeState | null; summary: CachedSummary | null; isSending?: boolean }>
  searchSessions(query: string, tool?: ToolType): Promise<SessionIndexItem[]>
  bindSession(input: { taskKey: string; tool: ToolType; sessionId: string }): Promise<void>
  replaceBinding(input: {
    taskKey: string
    oldTool: ToolType | null
    oldSessionId: string | null
    newTool: ToolType
    newSessionId: string
  }): Promise<void>
  unbindSession(input: { taskKey: string; tool: ToolType; sessionId: string }): Promise<void>
  openNativeApp(req: OpenNativeAppRequest): Promise<LaunchResult>
  generateSummary(input: {
    tool: ToolType
    sessionId: string
    force?: boolean
  }): Promise<CachedSummary>
  generateReview(input: { range: ReviewRange; now?: number }): Promise<ReviewReport>
  listReviewReports(input?: ListReviewReportsInput): Promise<ReviewReport[]>
  language(preference?: LanguagePreference): Promise<{ preference: LanguagePreference; system: string }>
  getSettings(): Promise<AppSettings>
  saveSettings(patch: SettingsPatch): Promise<AppSettings>
  saveLlmProvider(input: SaveLlmProviderInput): Promise<AppSettings>
  deleteLlmProvider(providerId: string): Promise<AppSettings>
  discoverLlmModels(input: {
    providerId?: string
    baseUrl: string
    apiKey?: string
  }): Promise<DiscoverLlmModelsResult>
  listCalendars(): Promise<CalendarMeta[]>
  listCalendarEvents(startAt: number, endAt: number): Promise<CalendarEventsResult>
  getCalendarRevision(): Promise<string>
  getCalendarCache(): Promise<
    LocalCalendarCache &
      Pick<AppSettings, 'defaultWriteCalendar'> & { completedManualEventIds?: string[] }
  >
  saveCalendarDrafts(previous: PendingCalendarOp[], next: PendingCalendarOp[]): Promise<void>
  createUnscheduledTask(input: { title: string; projectId?: string | null }): Promise<{ taskKey: string }>
  unscheduleTask(input: { taskKey: string; eventId: string }): Promise<void>
  scheduleExistingTask(input: ScheduleExistingTaskInput): Promise<ScheduleExistingTaskResult>
  rescheduleCalendarEvent(input: RescheduleCalendarEventInput): Promise<RescheduleCalendarEventResult>
  pushCalendarChanges(ops: PendingCalendarOp[]): Promise<{ succeeded: number; errors: string[] }>
  getAgentStatuses(commands?: AppSettings['agentCommands']): Promise<AgentStatusInfo[]>
  getTaskChatHistory(query?: TaskChatHistoryQuery): Promise<TaskChatMessage[]>
  sendTaskChatMessage(input: {
    text: string
    onboardingExample?: number
    providerId?: string
    model?: string
    effort?: AgentEffortLevel
    windowStart: number
    windowEnd: number
    attachedRowIds?: string[]
    attachedRowRefs?: AttachedTaskRowRef[]
    attachedEvents?: AttachedCalendarEventRef[]
    attachedImages?: TaskChatImageAttachment[]
    activeSection?: AppSection
    threadId?: string
    decisionRef?: { itemId: string; lastMessageTs: number; eventId: string | null }
  }): Promise<{
    userMessage: TaskChatMessage
    assistantMessage: TaskChatMessage
    createdCalendarEventIds?: string[]
  }>
  pickTaskChatImages(): Promise<TaskChatImageBatchResult>
  ingestTaskChatImages(input: {
    items: Array<{ base64: string; name?: string; mimeType?: string }>
  }): Promise<TaskChatImageBatchResult>
  readClipboardTaskChatImages(): Promise<TaskChatImageBatchResult>
  getTaskChatImageDataUrl(storageName: string): Promise<string | null>
  deleteTaskChatDraftImage(storageName: string): Promise<{ ok: boolean }>
  cancelTaskChatMessage(threadId?: string): Promise<{ ok: boolean }>
  discardTaskChatThread(threadId: string): Promise<{ ok: boolean }>
  onTaskChatProgress?(cb: (event: TaskChatProgressEvent) => void): () => void
  getTaskChatStates(): Promise<Record<string, TaskChatState>>
  onTaskChatState(cb: (thread: string, state: TaskChatState) => void): () => void
  undoTaskChatMessage(messageId: string): Promise<{
    ok: boolean
    message: TaskChatMessage | null
    error?: string
  }>
  getTaskChatMemoryStatus(threadId?: string): Promise<TaskChatMemoryStatus>
  getTaskChatMemoryFiles(): Promise<TaskChatMemoryFiles>
  saveTaskChatMemoryFile(input: {
    target: 'memory' | 'user' | 'daily'
    content: string
    dateStr?: string
  }): Promise<TaskChatMemoryFiles>
  listMemoryEntriesMeta(filter?: {
    status?: MemoryEntryStatus
    bucket?: MemoryEntryMeta['bucket']
  }): Promise<MemoryEntryMeta[]>
  approveCandidateMemory(entryId: string): Promise<{ ok: boolean; entry?: MemoryEntryMeta; error?: string }>
  resolveMemoryConflict(input: {
    entryId: string
    resolution: 'keep_new' | 'keep_old'
  }): Promise<{ ok: boolean; error?: string }>
  deleteMemoryEntryMeta(entryId: string): Promise<{ ok: boolean }>
  getChiefOfStaffBriefing(input: {
    kind: DeterministicBriefing['kind']
  }): Promise<DeterministicBriefing>
  evaluateChiefOfStaffTick(input: {
    proactivity: ChiefOfStaffProactivity
  }): Promise<{
    action: 'NO_ACTION' | 'DELIVER'
    suppressedReason?: 'silent_mode' | 'focus_block' | 'cooldown' | 'no_high_leverage'
    briefing?: DeterministicBriefing
  }>
  sendSideChatMessage(input: {
    parentThreadId: string
    reviewKey: string
    reviewVersion: number
    text: string
    selectedContext: string
  }): Promise<{ ok: boolean; content: string; discarded: boolean; error?: string }>
  compactTaskChatNow(input?: {
    providerId?: string
    model?: string
  }): Promise<{ ok: boolean; message: string; status: TaskChatMemoryStatus }>
  rotateTaskChatSession(): Promise<{
    ok: boolean
    sessionId: string
    status: TaskChatMemoryStatus
  }>
  sendSessionMessage(input: {
    tool: ToolType
    sessionId: string
    text: string
    cwd?: string
    attachedImages?: TaskChatImageAttachment[]
  }): Promise<{ ok: boolean; error?: string }>
  cancelSessionMessage(input: { tool: ToolType; sessionId: string }): Promise<{ ok: boolean }>
  onSessionChatStream?(cb: (event: SessionChatStreamEvent) => void): () => void
  listProjects(options?: { includeRemote?: boolean; metadataOnly?: boolean }): Promise<ProjectRecord[]>
  pickProjectFolder(): Promise<ProjectRecord | null>
  selectProjectDirectory(): Promise<string | null>
  createProject(input: CreateProjectInput): Promise<ProjectRecord>
  saveProjectWorkflow(input: SaveProjectWorkflowInput): Promise<ProjectRecord | null>
  deleteProject(projectId: string): Promise<{ ok: boolean }>
  listProjectGitBranches(projectId: string): Promise<GitBranchListResult>
  listExecutionSkills(projectId?: string | null): Promise<ExecutionSkillSummary[]>
  getAgentLaunchOptions(): Promise<AgentLaunchOption[]>
  listCalendarAutomations(): Promise<CalendarEventAutomation[]>
  saveCalendarAutomation(
    eventId: string,
    input: CalendarEventAutomationInput
  ): Promise<CalendarEventAutomation>
  deleteCalendarAutomation(eventId: string): Promise<{
    ok: boolean
    automation?: CalendarEventAutomation | null
  }>
  restoreCalendarAutomation(
    eventId: string,
    snapshot: CalendarAutomationSnapshot | null
  ): Promise<RestoreCalendarAutomationResult>
  triggerCalendarAutomationNow(eventId: string, confirmInterrupted?: boolean): Promise<{
    ok: boolean
    automation?: CalendarEventAutomation
    error?: string
  }>
  getDashboardSnapshot(input: DashboardQueryInput): Promise<DashboardSnapshot>
  setSubtaskCompletion(input: SetSubtaskCompletionInput): Promise<SetSubtaskCompletionResult>
  listTags(): Promise<TagRecord[]>
  queryTags(input?: QueryTagsInput): Promise<QueryTagsResult>
  queryPrerequisiteCandidates(
    input: QueryPrerequisiteCandidatesInput
  ): Promise<QueryPrerequisiteCandidatesResult>
  upsertTag(input: UpsertTagInput): Promise<TagRecord>
  deleteTag(input: DeleteTagInput): Promise<DeleteTagResult>
  getWorkbench(): Promise<import('./workbench').WorkSnapshot>
  openTagSharedDir(tagId: string): Promise<{ ok: boolean; path?: string; error?: string }>
  listTagSharedFiles(tagId: string): Promise<{ dirPath: string; files: TagSharedFileEntry[] }>
  readTagSharedFile(input: {
    tagId: string
    fileName: string
  }): Promise<{ ok: boolean; content?: string; truncated?: boolean; error?: string }>
  createScheduledTask(input: CreateScheduledTaskInput): Promise<CreateScheduledTaskResult>
  completeSubtask(input: CompleteSubtaskInput): Promise<CompleteSubtaskResult>
  stopSubtask(input: { eventId: string; reason?: string }): Promise<StopSubtaskResult>
  attachSubtaskFollowup(input: {
    eventId: string
    prompt: string
    expectedTool?: ToolType
    expectedSessionId?: string
    attachedImages?: TaskChatImageAttachment[]
  }): Promise<AttachSubtaskFollowupResult>
  inspectSubtaskDelivery(eventId: string): Promise<SubtaskDeliverySnapshot | null>
  publishSubtaskAction(input: SubtaskPublishActionInput): Promise<SubtaskPublishActionResult>
  getOutboxReviewBody(id: string): Promise<string | null>
  approveOutboxItem(input: { id: string; body?: string; reviewedBody?: string }): Promise<AutomationOutboxActionResult>
  withdrawOutboxItem(id: string): Promise<AutomationOutboxActionResult>
  getAutomationActionCount(): Promise<number>
  getAutomationObservingCount(): Promise<number>
  getAutomationSnapshot(): Promise<GithubAutomationSnapshot>
  checkGithubAuth(ghCliPath?: string): Promise<GithubAuthStatus>
  listGithubRepos(ghCliPath?: string): Promise<{ ok: boolean; repos: GithubRepoSummary[]; error?: string }>
  checkGitlabAuth(host?: string): Promise<GithubAuthStatus>
  listGitlabRepos(host?: string): Promise<{ ok: boolean; repos: GithubRepoSummary[]; error?: string }>
  saveAutomationConfig(patch: Partial<GithubAutomationConfig>): Promise<GithubAutomationConfig>
  saveGithubBinding(input: GithubTriggerBindingInput): Promise<GithubTriggerBinding>
  deleteGithubBinding(bindingId: string): Promise<{ ok: boolean }>
  pollGithubNow(bindingId?: string): Promise<{ ok: boolean; newEvents: number; dispatched: number; errors: string[] }>
  dispatchGithubEventToChat(eventId: string, confirmInterrupted?: boolean): Promise<{
    ok: boolean
    error?: string
    dispatchedEventIds?: string[]
  }>
  ignoreGithubEvent(eventId: string, reason?: string): Promise<{ ok: boolean }>
  listTriageQueue(): Promise<TriageQueueItem[]>
  analyzeTriageItem(input: {
    tool: ToolType
    sessionId: string
    force?: boolean
  }): Promise<{ ok: boolean; analysis?: TriageAnalysisResult | null; error?: string; fallback?: boolean }>
  replyTriageItem(input: {
    tool: ToolType
    sessionId: string
    text: string
    cwd?: string
    lastMessageTs: number
    rowId?: string
    projectName?: string
    taskTitle?: string
    priority?: TaskPriority
    optionKey?: string
    optionLabel?: string
    action?: HandoffOptionAction
    decidedBy?: 'human'
    expectedVersion?: import('./workbench').ReviewVersionToken
    idempotencyKey?: string
  }): Promise<{
    ok: boolean
    error?: string
    code?: import('./workbench').ReviewSubmitResult['code']
    receiptMessageId?: string
  }>
  probeApprovalCapability(item: TriageQueueItem): Promise<{
    supported: boolean
    requestId?: string
    command?: string
    cwd?: string
    expiresAt?: number
  }>
  submitSingleRunApproval(input: {
    item: TriageQueueItem
    requestId: string
    expectedVersion: import('./workbench').ReviewVersionToken
    decision: 'allow_once' | 'reject'
    idempotencyKey: string
  }): Promise<import('./workbench').ReviewSubmitResult>
  snoozeTriageItem(input: {
    tool: TriageStateTool
    sessionId: string
    minutes: number
  }): Promise<{ ok: boolean }>
  dismissTriageItem(input: {
    tool: TriageStateTool
    sessionId: string
    lastMessageTs: number
    eventId?: string | null
    rowId?: string
    projectName?: string
    taskKey?: string
    taskTitle?: string
    priority?: TaskPriority
    markCompleted?: boolean
    optionKey?: string
    optionLabel?: string
    action?: HandoffOptionAction
    dispatchedReply?: string
    decidedBy?: 'human'
  }): Promise<{ ok: boolean; receiptMessageId?: string }>
  recordHandoffReceipt(input: HandoffDecisionReceipt): Promise<{ ok: boolean; messageId?: string }>
  setTriagePriority(input: {
    tool: TriageStateTool
    sessionId: string
    priority: TaskPriority
    eventId?: string | null
  }): Promise<{ ok: boolean }>
  startVoiceInput(locale?: string, options?: { continuous?: boolean }): Promise<{ ok: boolean; error?: string }>
  stopVoiceInput(): Promise<{ ok: boolean }>
  getRemoteAccessStatus(): Promise<RemoteAccessStatus>
  saveRemoteAccessConfig(patch: Partial<RemoteAccessConfig>): Promise<RemoteAccessStatus>
  testRemoteAccessConnection(targetUrl?: string): Promise<RemoteTestConnectionResult>
  generateRemotePairingCode(input?: {
    scope?: RemotePermissionScope
    ttlSeconds?: number
  }): Promise<RemotePairingCodeInfo>
  revokeRemotePairingCode(): Promise<RemoteAccessStatus>
  approveRemotePairing(input: {
    requestId: string
    scope?: RemotePermissionScope
  }): Promise<{ ok: boolean; device?: RemoteDeviceRecord; error?: string }>
  rejectRemotePairing(requestId: string): Promise<{ ok: boolean }>
  updateRemoteDeviceScope(input: {
    deviceId: string
    scope: RemotePermissionScope
  }): Promise<{ ok: boolean; device?: RemoteDeviceRecord; error?: string }>
  revokeRemoteDevice(deviceId: string): Promise<{ ok: boolean }>
  revokeAllRemoteDevices(): Promise<{ ok: boolean; revokedCount: number }>
  listRemoteWorkers(): Promise<RemoteWorkerSummary[]>
  saveRemoteWorker(input: RemoteWorkerInput): Promise<RemoteWorkerSummary>
  deleteRemoteWorker(workerId: string): Promise<{ ok: boolean }>
  testRemoteWorkerConnection(input: RemoteWorkerInput | { workerId: string }): Promise<RemoteWorkerTestResult>
  connectRemoteWorker(workerId: string): Promise<RemoteWorkerSummary | null>
  disconnectRemoteWorker(workerId: string): Promise<RemoteWorkerSummary | null>
  listSshConfigHosts(): Promise<SshConfigHostCandidate[]>
  listRemoteWorkerDirectory(input: { workerId: string; dirPath?: string | null }): Promise<RemoteDirectoryListResult>
  onVoiceInputEvent?(cb: (event: VoiceInputEvent) => void): () => void
  onTriageUpdated?(cb: () => void): () => void
  onAutomationUpdated?(cb: () => void): () => void
  onTaskChatUpdated?(cb: (threadId?: string) => void): () => void
  onCalendarAutomationUpdated?(cb: (automation: CalendarEventAutomation) => void): () => void
  onSessionUpdated(cb: (state: SessionRuntimeState) => void): () => void
  onBoardUpdated?(cb: (snapshot: BoardUpdate) => void): () => void
  onOpenSettings?(cb: () => void): () => void
  onRemoteAccessUpdated?(cb: (status: RemoteAccessStatus) => void): () => void
  onRemoteWorkersUpdated?(cb: (workers: RemoteWorkerSummary[]) => void): () => void
}
