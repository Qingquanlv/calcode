import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  AutomationOutboxRecord,
  AutomationOutboxReviewItem,
  CachedSummary,
  CalendarAutomationSnapshot,
  CalendarEventAutomation,
  CalendarEventAutomationInput,
  CalendarEventItem,
  CalendarMeta,
  CalendarTask,
  CreateCalendarEventInput,
  DeleteCalendarEventInput,
  GanttPlan,
  GithubAutomationConfig,
  GithubTriggerBinding,
  GithubTriggerBindingInput,
  GithubTriggerEvent,
  ListReviewReportsInput,
  LocalCalendarCache,
  MemoryEntryMeta,
  ProjectRecord,
  QueryPrerequisiteCandidatesInput,
  QueryPrerequisiteCandidatesResult,
  QueryTagsInput,
  QueryTagsResult,
  RemoteWorkerInput,
  RemoteWorkerRecord,
  RepositoryProvider,
  RestoreCalendarAutomationResult,
  ReviewRange,
  ReviewReport,
  TagRecord,
  TaskChatHistoryQuery,
  TaskChatMessage,
  TaskPriority,
  ToolType,
  TriageAnalysisResult,
  TriageItemStateRecord,
  TriageStateTool,
  UpdateCalendarEventInput,
  UpsertTagInput
} from '../../shared/types'
import { assertTaskPriority, initSchema, type RunInTransaction } from './schema'
import {
  ChatRepository,
  type ChatHistorySearchHit,
  type ChatSessionRecord,
  type ChatTranscriptEntry
} from './chat-repository'
import { AutomationRepository } from './automation-repository'
import { TriageOutboxRepository } from './triage-outbox-repository'
import { MemoryMetaRepository } from './memory-meta-repository'
import { ReviewReportRepository } from './review-report-repository'
import {
  SessionLinkRepository,
  type SessionLink,
  type TaskSessionLinks
} from './session-link-repository'
import { ProjectTagRepository } from './project-tag-repository'
import { RemoteWorkerRepository } from './remote-worker-repository'
import {
  CalendarCacheRepository,
  type CalendarAutomationRuntimePatch
} from './calendar-cache-repository'

export { assertTaskPriority }
export type { ChatHistorySearchHit, ChatSessionRecord, ChatTranscriptEntry, TaskSessionLinks }

/**
 * Local SQLite persistence for synced calendar tasks, 1:N manual bindings,
 * auto-match exclusion tombstones, incremental AI summaries, and app settings.
 */
export class AppCacheDb {
  private readonly db: DatabaseSync
  private readonly calendarIdListeners = new Set<(from: string, saved: CalendarEventItem) => void>()
  private readonly afterCommitCallbacks: Array<() => void> = []
  private readonly pendingIdChanges: Array<{ from: string; saved: CalendarEventItem }> = []
  private readonly sessionLinkRepo: SessionLinkRepository
  private readonly projectTagRepo: ProjectTagRepository
  private readonly calendarCacheRepo: CalendarCacheRepository
  private readonly chatRepo: ChatRepository
  private readonly automationRepo: AutomationRepository
  private readonly triageOutboxRepo: TriageOutboxRepository
  private readonly memoryMetaRepo: MemoryMetaRepository
  private readonly reviewReportRepo: ReviewReportRepository
  private readonly remoteWorkerRepo: RemoteWorkerRepository

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true })
    }
    this.db = new DatabaseSync(dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    const runInTransaction: RunInTransaction = (fn) => this.runInTransaction(fn)
    this.sessionLinkRepo = new SessionLinkRepository(this.db, runInTransaction)
    const { ftsEnabled } = this.runInTransaction(() =>
      initSchema(this.db, runInTransaction, () => this.resolveLegacyAntigravityBindings())
    )
    this.chatRepo = new ChatRepository(this.db, runInTransaction, ftsEnabled)
    this.projectTagRepo = new ProjectTagRepository(this.db, {
      runInTransaction,
      requireCalendarRebind: (eventId) => this.sessionLinkRepo.requireCalendarRebind(eventId),
      refreshCalendarTask: (eventId) => this.calendarCacheRepo.refreshCalendarTask(eventId)
    })
    this.automationRepo = new AutomationRepository(this.db, {
      runInTransaction,
      getSetting: (key) => this.getSetting(key),
      setSetting: (key, value) => this.setSetting(key, value),
      getProjectById: (id) => this.getProjectById(id)
    })
    this.calendarCacheRepo = new CalendarCacheRepository(this.db, {
      runInTransaction,
      getSetting: (key) => this.getSetting(key),
      setSetting: (key, value) => this.setSetting(key, value),
      getProjectById: (id) => this.getProjectById(id),
      getTag: (id) => this.getTag(id),
      getGithubBinding: (id) => this.getGithubBinding(id),
      getGithubTriggerEvent: (id) => this.getGithubTriggerEvent(id),
      updateGithubTriggerEvent: (id, patch) => this.updateGithubTriggerEvent(id, patch),
      requireCalendarRebind: (eventId) => this.sessionLinkRepo.requireCalendarRebind(eventId),
      listSessionLinks: (taskKey) => this.listSessionLinks(taskKey),
      insertBinding: (taskKey, tool, sessionId, createdAt, eventId) =>
        this.sessionLinkRepo.insertBinding(taskKey, tool, sessionId, createdAt, eventId),
      queueCalendarIdChange: (from, saved) => {
        if (this.calendarIdListeners.size) {
          this.pendingIdChanges.push({ from, saved })
        }
      },
      deleteCalendarAutomation: (eventId) => this.deleteCalendarAutomation(eventId)
    })
    this.triageOutboxRepo = new TriageOutboxRepository(this.db, runInTransaction)
    this.memoryMetaRepo = new MemoryMetaRepository(this.db, runInTransaction)
    this.reviewReportRepo = new ReviewReportRepository(this.db, runInTransaction)
    this.remoteWorkerRepo = new RemoteWorkerRepository(this.db, runInTransaction)
  }

  /** Keep observers outside the outermost transaction, including nested task creations. */
  afterCommit(callback: () => void): void {
    if (this.db.isTransaction) this.afterCommitCallbacks.push(callback)
    else callback()
  }

  /** Synchronous operations join the caller's transaction. Errors roll back the outer change. */
  runInTransaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn()
    this.db.exec('BEGIN IMMEDIATE;')
    let result: T
    try {
      result = fn()
      this.db.exec('COMMIT;')
    } catch (err) {
      this.afterCommitCallbacks.length = 0
      this.pendingIdChanges.length = 0
      if (this.db.isTransaction) this.db.exec('ROLLBACK;')
      throw err
    }
    const committed = this.afterCommitCallbacks.splice(0)
    // Nested calendar saves must not change an in-flight chat's IDs on rollback.
    if (this.pendingIdChanges.length) {
      for (const { from, saved } of this.pendingIdChanges.splice(0)) {
        for (const listener of this.calendarIdListeners) {
          try {
            listener(from, saved)
          } catch {
            // A failed UI notification cannot make a committed EventKit write retryable.
            console.warn('Calendar ID listener failed')
          }
        }
      }
    }
    for (const callback of committed) {
      try { callback() } catch { console.warn('Post-commit notification failed') }
    }
    return result
  }

  // ==================== Calendar Tasks & Gantt Plans ====================

  upsertCalendarTasks(tasks: CalendarTask[]): void {
    this.calendarCacheRepo.upsertCalendarTasks(tasks)
  }
  listTasksInWindow(startAt: number, endAt: number): CalendarTask[] {
    return this.calendarCacheRepo.listTasksInWindow(startAt, endAt)
  }
  listAllTasks(): CalendarTask[] {
    return this.calendarCacheRepo.listAllTasks()
  }
  listGanttPlans(): GanttPlan[] {
    return this.calendarCacheRepo.listGanttPlans()
  }
  getCalendarTask(taskKey: string): CalendarTask | undefined {
    return this.calendarCacheRepo.getCalendarTask(taskKey)
  }

  // ==================== Session Links, Summaries, Settings & Completions ====================

  hasPendingAntigravityBindings(): boolean {
    return this.sessionLinkRepo.hasPendingAntigravityBindings()
  }
  resolveLegacyAntigravityBindings(sources?: {
    desktop: ReadonlySet<string>
    cli: ReadonlySet<string>
  }): void {
    this.sessionLinkRepo.resolveLegacyAntigravityBindings(sources)
  }
  addManualBinding(taskKey: string, tool: ToolType, sessionId: string, eventId?: string): void {
    this.sessionLinkRepo.addManualBinding(taskKey, tool, sessionId, eventId)
  }
  replaceManualBinding(
    taskKey: string,
    oldTool: ToolType | null,
    oldSessionId: string | null,
    newTool: ToolType,
    newSessionId: string
  ): void {
    this.sessionLinkRepo.replaceManualBinding(taskKey, oldTool, oldSessionId, newTool, newSessionId)
  }
  removeBinding(taskKey: string, tool: ToolType, sessionId: string): void {
    this.sessionLinkRepo.removeBinding(taskKey, tool, sessionId)
  }
  listSessionLinks(taskKey?: string): Map<string, TaskSessionLinks> {
    return this.sessionLinkRepo.listSessionLinks(taskKey)
  }
  getBindingsForTask(taskKey: string): SessionLink[] {
    return this.sessionLinkRepo.getBindingsForTask(taskKey)
  }
  getExclusionsForTask(taskKey: string): SessionLink[] {
    return this.sessionLinkRepo.getExclusionsForTask(taskKey)
  }
  getCachedSummary(tool: ToolType, sessionId: string, lastMessageTs: number): CachedSummary | null {
    return this.sessionLinkRepo.getCachedSummary(tool, sessionId, lastMessageTs)
  }
  saveCachedSummary(summary: CachedSummary): void {
    this.sessionLinkRepo.saveCachedSummary(summary)
  }
  getSetting(key: string): string | null {
    return this.sessionLinkRepo.getSetting(key)
  }
  setSetting(key: string, value: string): void {
    this.sessionLinkRepo.setSetting(key, value)
  }
  getLocalCompletion(
    taskKey: string,
    tool: ToolType | null,
    sessionId: string | null
  ): number | undefined {
    return this.sessionLinkRepo.getLocalCompletion(taskKey, tool, sessionId)
  }
  getLocalCompletions() {
    return this.sessionLinkRepo.getLocalCompletions()
  }
  setLocalCompletion(
    taskKey: string,
    tool: ToolType | null,
    sessionId: string | null,
    at: number | null
  ): void {
    this.sessionLinkRepo.setLocalCompletion(taskKey, tool, sessionId, at)
  }
  setTaskLocalCompletion(taskKey: string, completed: boolean, completedAt?: number): void {
    this.sessionLinkRepo.setTaskLocalCompletion(taskKey, completed, completedAt)
  }
  listCompletedManualEventIds(): Set<string> {
    return this.sessionLinkRepo.listCompletedManualEventIds()
  }

  // ==================== Task Chat Messages & Long-Chat Transcripts ====================

  listTaskChatMessages(opts: number | TaskChatHistoryQuery = 100): TaskChatMessage[] {
    return this.chatRepo.listTaskChatMessages(opts)
  }
  getTaskChatMessage(id: string): TaskChatMessage | null {
    return this.chatRepo.getTaskChatMessage(id)
  }
  saveTaskChatMessage(msg: TaskChatMessage): void {
    this.chatRepo.saveTaskChatMessage(msg)
  }
  updateTaskChatHandoffReceiptStatus(
    messageId: string,
    patch: { status: 'ok' | 'failed'; error?: string | null }
  ): boolean {
    return this.chatRepo.updateTaskChatHandoffReceiptStatus(messageId, patch)
  }
  recordSessionChatAttachments(tool: string, sessionId: string, storageNames: string[]): void {
    this.chatRepo.recordSessionChatAttachments(tool, sessionId, storageNames)
  }
  isChatAttachmentReferenced(storageName: string): boolean {
    return this.chatRepo.isChatAttachmentReferenced(storageName)
  }
  listChatAttachmentStorageNames(threadId?: string): string[] {
    return this.chatRepo.listChatAttachmentStorageNames(threadId)
  }
  markTaskChatMessageUndone(id: string): void {
    this.chatRepo.markTaskChatMessageUndone(id)
  }
  clearTaskChatMessages(): void {
    this.chatRepo.clearTaskChatMessages()
  }
  getActiveChatSession(sessionKey = 'main'): ChatSessionRecord | null {
    return this.chatRepo.getActiveChatSession(sessionKey)
  }
  createChatSession(
    ...args: Parameters<ChatRepository['createChatSession']>
  ): ChatSessionRecord {
    return this.chatRepo.createChatSession(...args)
  }
  discardEphemeralChatThread(threadId: string): boolean {
    return this.chatRepo.discardEphemeralChatThread(threadId)
  }
  cleanupOrphanEphemeralThreads(): number {
    return this.chatRepo.cleanupOrphanEphemeralThreads()
  }
  archiveActiveChatSessions(sessionKey = 'main', nowMs = Date.now()): void {
    this.chatRepo.archiveActiveChatSessions(sessionKey, nowMs)
  }
  updateChatSessionState(
    ...args: Parameters<ChatRepository['updateChatSessionState']>
  ): void {
    this.chatRepo.updateChatSessionState(...args)
  }
  appendChatTranscriptEntry(
    ...args: Parameters<ChatRepository['appendChatTranscriptEntry']>
  ): number {
    return this.chatRepo.appendChatTranscriptEntry(...args)
  }
  listChatTranscriptEntries(sessionId: string, afterSeq = 0): ChatTranscriptEntry[] {
    return this.chatRepo.listChatTranscriptEntries(sessionId, afterSeq)
  }
  searchChatTranscript(
    ...args: Parameters<ChatRepository['searchChatTranscript']>
  ): ChatHistorySearchHit[] {
    return this.chatRepo.searchChatTranscript(...args)
  }

  // ==================== Projects & Lightweight Tags ====================

  listKnownProjectNames(): string[] {
    return this.projectTagRepo.listKnownProjectNames()
  }
  listProjects(): ProjectRecord[] {
    return this.projectTagRepo.listProjects()
  }
  getProjectById(id: string): ProjectRecord | null {
    return this.projectTagRepo.getProjectById(id)
  }
  upsertProjectByPath(rawPath: string, customName?: string, workerId?: string | null): ProjectRecord {
    return this.projectTagRepo.upsertProjectByPath(rawPath, customName, workerId)
  }
  updateProjectWorkflow(
    ...args: Parameters<ProjectTagRepository['updateProjectWorkflow']>
  ): ProjectRecord | null {
    return this.projectTagRepo.updateProjectWorkflow(...args)
  }
  deleteProject(projectId: string): boolean {
    return this.projectTagRepo.deleteProject(projectId)
  }

  // ==================== Remote SSH Workers ====================

  listRemoteWorkers(): RemoteWorkerRecord[] {
    return this.remoteWorkerRepo.listWorkers()
  }
  getRemoteWorkerById(workerId: string): RemoteWorkerRecord | null {
    return this.remoteWorkerRepo.getWorkerById(workerId)
  }
  upsertRemoteWorker(input: RemoteWorkerInput): RemoteWorkerRecord {
    return this.remoteWorkerRepo.upsertWorker(input)
  }
  updateRemoteWorkerMetadata(
    ...args: Parameters<RemoteWorkerRepository['updateWorkerMetadata']>
  ): RemoteWorkerRecord | null {
    return this.remoteWorkerRepo.updateWorkerMetadata(...args)
  }
  deleteRemoteWorker(workerId: string): boolean {
    return this.remoteWorkerRepo.deleteWorker(workerId)
  }
  listTags(): TagRecord[] {
    return this.projectTagRepo.listTags()
  }
  queryTags(input?: QueryTagsInput): QueryTagsResult {
    return this.projectTagRepo.queryTags(input)
  }
  queryPrerequisiteCandidates(
    input: QueryPrerequisiteCandidatesInput
  ): QueryPrerequisiteCandidatesResult {
    return this.calendarCacheRepo.queryPrerequisiteCandidates(
      input,
      this.listCompletedManualEventIds()
    )
  }
  getTag(id: string): TagRecord | null {
    return this.projectTagRepo.getTag(id)
  }
  findDuplicateTag(
    name: string,
    projectId: string | null,
    excludeId?: string | null
  ): TagRecord | null {
    return this.projectTagRepo.findDuplicateTag(name, projectId, excludeId)
  }
  upsertTag(input: UpsertTagInput): TagRecord {
    return this.projectTagRepo.upsertTag(input)
  }
  deleteTag(tagId: string): { deleted: boolean; detachedEventIds: string[] } {
    return this.projectTagRepo.deleteTag(tagId)
  }

  // ==================== Chief of Staff Memory Provenance & Briefing Runs ====================

  insertMemoryEntryMeta(entry: MemoryEntryMeta): MemoryEntryMeta {
    return this.memoryMetaRepo.insert(entry)
  }
  getMemoryEntryMeta(id: string): MemoryEntryMeta | null {
    return this.memoryMetaRepo.get(id)
  }
  listMemoryEntriesMeta(
    filter?: Parameters<MemoryMetaRepository['list']>[0]
  ): MemoryEntryMeta[] {
    return this.memoryMetaRepo.list(filter)
  }
  findActiveMemoryByTitle(
    bucket: 'user' | 'memory',
    title: string,
    nowMs: number
  ): MemoryEntryMeta | null {
    return this.memoryMetaRepo.findActiveByTitle(bucket, title, nowMs)
  }
  updateMemoryEntryMeta(
    id: string,
    patch: Parameters<MemoryMetaRepository['update']>[1]
  ): MemoryEntryMeta | null {
    return this.memoryMetaRepo.update(id, patch)
  }
  countPendingMemoryReviews(): number {
    return this.memoryMetaRepo.countPendingReview()
  }
  recordCosBriefingRun(
    input: Parameters<MemoryMetaRepository['recordCosBriefingRun']>[0]
  ): void {
    this.memoryMetaRepo.recordCosBriefingRun(input)
  }
  getLastDeliveredCosRun(kind?: string): { id: string; createdAt: number; fingerprint: string } | null {
    return this.memoryMetaRepo.getLastDeliveredCosRun(kind)
  }

  // ==================== Calendar Event Automation & Local Calendar Cache ====================

  listCalendarAutomations(
    scope?: Parameters<CalendarCacheRepository['listCalendarAutomations']>[0]
  ): CalendarEventAutomation[] {
    return this.calendarCacheRepo.listCalendarAutomations(scope)
  }
  listCalendarAutomationsForSession(tool: ToolType, sessionId: string): CalendarEventAutomation[] {
    return this.calendarCacheRepo.listCalendarAutomationsForSession(tool, sessionId)
  }
  listCalendarAutomationsForTag(tagId: string): CalendarEventAutomation[] {
    return this.calendarCacheRepo.listCalendarAutomationsForTag(tagId)
  }
  findOpenTasksBySourceRef(
    sourceRef: string,
    projectId: string | null,
    provider: RepositoryProvider = 'github'
  ): CalendarEventAutomation[] {
    return this.calendarCacheRepo.findOpenTasksBySourceRef(sourceRef, projectId, provider)
  }
  findOpenTaskBySourceRef(
    sourceRef: string,
    projectId: string | null,
    provider: RepositoryProvider = 'github'
  ): CalendarEventAutomation | null {
    return this.calendarCacheRepo.findOpenTaskBySourceRef(sourceRef, projectId, provider)
  }
  getCalendarAutomation(eventId: string): CalendarEventAutomation | null {
    return this.calendarCacheRepo.getCalendarAutomation(eventId)
  }
  findExistingTagSharedWorktree(input: {
    tagId: string
    projectPath: string
    workerId?: string | null
    excludeEventId?: string
  }): { worktreePath: string; branchName: string } | null {
    return this.calendarCacheRepo.findExistingTagSharedWorktree(input)
  }
  countActiveSharedWorktreePeers(
    target: Pick<
      CalendarEventAutomation,
      'eventId' | 'worktreePath' | 'worktreeMode' | 'tagId' | 'projectId' | 'projectPath' | 'workerId'
    >
  ): number {
    return this.calendarCacheRepo.countActiveSharedWorktreePeers(target)
  }
  markSharedWorktreeCleaned(
    worktreePath: string,
    workerId: string | null | undefined,
    cleanedAt: number
  ): void {
    this.calendarCacheRepo.markSharedWorktreeCleaned(worktreePath, workerId, cleanedAt)
  }
  upsertCalendarAutomation(
    eventId: string,
    input: CalendarEventAutomationInput
  ): CalendarEventAutomation {
    return this.calendarCacheRepo.upsertCalendarAutomation(eventId, input)
  }
  recoverInterruptedAutomations(opts?: {
    keepEventIds?: ReadonlySet<string>
  }): { recoveredRunningSessions: CalendarEventAutomation[] } {
    return this.calendarCacheRepo.recoverInterruptedAutomations(opts)
  }
  claimCalendarLaunch(automation: CalendarEventAutomation, now: number, confirmed: boolean): boolean {
    return this.calendarCacheRepo.claimCalendarLaunch(automation, now, confirmed)
  }
  bindCalendarLaunch(event: CalendarEventItem, receipt: CalendarEventAutomation): void {
    this.calendarCacheRepo.bindCalendarLaunch(event, receipt)
  }
  updateCalendarAutomationRuntime(
    eventId: string,
    patch: CalendarAutomationRuntimePatch
  ): CalendarEventAutomation | null {
    return this.calendarCacheRepo.updateCalendarAutomationRuntime(eventId, patch)
  }
  findActiveSubtaskByPrNumber(repo: string, prNumber: number): CalendarEventAutomation | null {
    return this.calendarCacheRepo.findActiveSubtaskByPrNumber(repo, prNumber)
  }
  listTrackedPrNumbersForRepo(repo: string, provider: RepositoryProvider = 'github'): Set<number> {
    return this.calendarCacheRepo.listTrackedPrNumbersForRepo(repo, provider)
  }
  deleteCalendarAutomation(eventId: string): void {
    this.calendarCacheRepo.deleteCalendarAutomation(eventId)
  }
  restoreCalendarAutomation(
    eventId: string,
    snapshot: CalendarAutomationSnapshot | null
  ): RestoreCalendarAutomationResult {
    return this.calendarCacheRepo.restoreCalendarAutomation(eventId, snapshot)
  }
  trackCalendarLaunch(eventId: string, triggeredAt: number): () => string | null {
    return this.calendarCacheRepo.trackCalendarLaunch(eventId, triggeredAt)
  }
  onCalendarEventIdChanged(listener: (from: string, saved: CalendarEventItem) => void): () => void {
    this.calendarIdListeners.add(listener)
    return () => this.calendarIdListeners.delete(listener)
  }
  hasCalendarEventLinks(eventId: string): boolean {
    return this.calendarCacheRepo.hasCalendarEventLinks(eventId)
  }
  migrateCalendarAutomationEventId(oldEventId: string, newEventId: string): void {
    this.calendarCacheRepo.migrateCalendarAutomationEventId(oldEventId, newEventId)
  }
  updateCalendarAutomationPriority(eventId: string, priority: TaskPriority | null): void {
    this.calendarCacheRepo.updateCalendarAutomationPriority(eventId, priority)
  }
  getEffectiveCalendarEvent(eventId: string): CalendarEventItem | undefined {
    return this.getEffectiveCalendarEvents(new Set([eventId]))[0]
  }
  getEffectiveCalendarEvents(eventIds?: ReadonlySet<string>): CalendarEventItem[] {
    return this.calendarCacheRepo.getEffectiveCalendarEvents(eventIds)
  }
  listEffectiveCalendarEventsInWindow(startAt: number, endAt: number): CalendarEventItem[] {
    return this.calendarCacheRepo.listEffectiveCalendarEventsInWindow(startAt, endAt)
  }
  createLocalCalendarEvent(input: CreateCalendarEventInput, existingTaskKey?: string): CalendarEventItem {
    return this.calendarCacheRepo.createLocalCalendarEvent(input, existingTaskKey)
  }
  updateLocalCalendarEvent(input: UpdateCalendarEventInput): CalendarEventItem | null {
    return this.calendarCacheRepo.updateLocalCalendarEvent(input)
  }
  deleteLocalCalendarEvent(input: DeleteCalendarEventInput): boolean {
    return this.calendarCacheRepo.deleteLocalCalendarEvent(input)
  }
  restoreDeletedLocalCalendarEvent(
    eventId: string | undefined,
    fallbackInput?: CreateCalendarEventInput
  ): void {
    this.calendarCacheRepo.restoreDeletedLocalCalendarEvent(eventId, fallbackInput)
  }
  // Both values are connection-local. total_changes covers our own writes
  // (including triggers), data_version covers commits from other connections.
  // Unrelated writes can cause a cache miss, never a stale calendar hit.
  getCalendarRevision(): string {
    const row = this.db.prepare(
      'SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version'
    ).get()!
    // All-day drafts are decoded at local midnight.
    return `${row.writes}/${row.external}/${Intl.DateTimeFormat().resolvedOptions().timeZone}`
  }

  // Compare on the same connection. Unlike total_changes(), this doesn't turn
  // the desktop's own session-cache writes into a board refresh loop.
  trackExternalChanges(): () => boolean {
    const version = this.db.prepare('PRAGMA data_version')
    let previous = version.get()!.data_version
    return () => {
      const current = version.get()!.data_version
      if (current === previous) return false
      previous = current
      return true
    }
  }

  getLocalCalendarCache(): LocalCalendarCache {
    return this.calendarCacheRepo.getLocalCalendarCache()
  }
  getTaskKeyForEvent(eventId: string): string | undefined {
    return this.calendarCacheRepo.getTaskKeyForEvent(eventId)
  }
  saveLocalCalendarCache(cache: LocalCalendarCache, migration?: { from: string; to: string }): void {
    this.calendarCacheRepo.saveLocalCalendarCache(cache, migration)
  }
  mergeCalendarEventsCache(
    rangeStartAt: number,
    rangeEndAt: number,
    incomingEvents: CalendarEventItem[],
    meta?: { calendars?: CalendarMeta[]; defaultCalendarName?: string }
  ): LocalCalendarCache {
    return this.calendarCacheRepo.mergeCalendarEventsCache(
      rangeStartAt,
      rangeEndAt,
      incomingEvents,
      meta
    )
  }

  // ==================== Repository Automation Config, Bindings & Events ====================

  getGithubAutomationConfig(): GithubAutomationConfig {
    return this.automationRepo.getGithubAutomationConfig()
  }
  saveGithubAutomationConfig(patch: Partial<GithubAutomationConfig>): GithubAutomationConfig {
    return this.automationRepo.saveGithubAutomationConfig(patch)
  }
  listGithubBindings(): GithubTriggerBinding[] {
    return this.automationRepo.listGithubBindings()
  }
  getGithubBinding(id: string): GithubTriggerBinding | null {
    return this.automationRepo.getGithubBinding(id)
  }
  upsertGithubBinding(input: GithubTriggerBindingInput): GithubTriggerBinding {
    return this.automationRepo.upsertGithubBinding(input)
  }
  updateGithubBindingPollState(
    ...args: Parameters<AutomationRepository['updateGithubBindingPollState']>
  ): void {
    this.automationRepo.updateGithubBindingPollState(...args)
  }
  deleteGithubBinding(bindingId: string): void {
    this.automationRepo.deleteGithubBinding(bindingId)
  }
  countObservingGithubEvents(): number {
    return this.automationRepo.countObservingGithubEvents()
  }
  listGithubTriggerEvents(historyLimit = 200): GithubTriggerEvent[] {
    return this.automationRepo.listGithubTriggerEvents(historyLimit)
  }
  getGithubTriggerEvent(id: string): GithubTriggerEvent | null {
    return this.automationRepo.getGithubTriggerEvent(id)
  }
  listMergedGithubEvents(eventId: string): GithubTriggerEvent[] {
    return this.automationRepo.listMergedGithubEvents(eventId)
  }
  listTriggerEventsForSubtask(eventId: string): GithubTriggerEvent[] {
    return this.automationRepo.listTriggerEventsForSubtask(eventId)
  }
  listGithubThreadEvents(threadId: string): GithubTriggerEvent[] {
    return this.automationRepo.listGithubThreadEvents(threadId)
  }
  insertGithubTriggerEventIfNew(
    ...args: Parameters<AutomationRepository['insertGithubTriggerEventIfNew']>
  ): { inserted: boolean; event: GithubTriggerEvent } {
    return this.automationRepo.insertGithubTriggerEventIfNew(...args)
  }
  updateGithubTriggerEvent(
    ...args: Parameters<AutomationRepository['updateGithubTriggerEvent']>
  ): GithubTriggerEvent | null {
    return this.automationRepo.updateGithubTriggerEvent(...args)
  }

  // ==================== Triage Queue & Automation Outbox ====================

  getTriageAnalysis(
    tool: ToolType,
    sessionId: string,
    lastMessageTs: number
  ): TriageAnalysisResult | null {
    return this.triageOutboxRepo.getTriageAnalysis(tool, sessionId, lastMessageTs)
  }
  saveTriageAnalysis(
    tool: ToolType,
    sessionId: string,
    lastMessageTs: number,
    analysis: TriageAnalysisResult
  ): void {
    this.triageOutboxRepo.saveTriageAnalysis(tool, sessionId, lastMessageTs, analysis)
  }
  getTriageItemState(tool: TriageStateTool, sessionId: string): TriageItemStateRecord | null {
    return this.triageOutboxRepo.getTriageItemState(tool, sessionId)
  }
  listTriageItemStates(): TriageItemStateRecord[] {
    return this.triageOutboxRepo.listTriageItemStates()
  }
  upsertTriageItemState(
    ...args: Parameters<TriageOutboxRepository['upsertTriageItemState']>
  ): TriageItemStateRecord {
    return this.triageOutboxRepo.upsertTriageItemState(...args)
  }
  enqueueOutboxItemIfNew(
    ...args: Parameters<TriageOutboxRepository['enqueueOutboxItemIfNew']>
  ): { inserted: boolean; item: AutomationOutboxRecord } {
    return this.triageOutboxRepo.enqueueOutboxItemIfNew(...args)
  }
  getOutboxItem(id: string): AutomationOutboxRecord | null {
    return this.triageOutboxRepo.getOutboxItem(id)
  }
  listOutboxItems(
    ...args: Parameters<TriageOutboxRepository['listOutboxItems']>
  ): AutomationOutboxRecord[] {
    return this.triageOutboxRepo.listOutboxItems(...args)
  }
  listOutboxReviewItems(): AutomationOutboxReviewItem[] {
    return this.triageOutboxRepo.listOutboxReviewItems()
  }
  listDueOutboxItems(
    nowMs = Date.now(),
    limit = 50,
    afterId?: string,
    ticketKey?: string
  ): AutomationOutboxRecord[] {
    return this.triageOutboxRepo.listDueOutboxItems(nowMs, limit, afterId, ticketKey)
  }
  hasEarlierUnsentOutbox(item: AutomationOutboxRecord): boolean {
    return this.triageOutboxRepo.hasEarlierUnsentOutbox(item)
  }
  updateOutboxItem(
    ...args: Parameters<TriageOutboxRepository['updateOutboxItem']>
  ): AutomationOutboxRecord | null {
    return this.triageOutboxRepo.updateOutboxItem(...args)
  }

  // ==================== Persisted Review Reports ====================

  saveReviewReport(report: ReviewReport): ReviewReport {
    return this.reviewReportRepo.saveReviewReport(report)
  }
  getReviewReportById(id: string): ReviewReport | null {
    return this.reviewReportRepo.getReviewReportById(id)
  }
  getLatestReviewReport(range: ReviewRange, dayKey?: string): ReviewReport | null {
    return this.reviewReportRepo.getLatestReviewReport(range, dayKey)
  }
  listReviewReports(input?: ListReviewReportsInput): ReviewReport[] {
    return this.reviewReportRepo.listReviewReports(input)
  }

  private closed = false

  get isClosed(): boolean {
    return this.closed
  }

  /** Closes the underlying SQLite database connection. */
  close(): void {
    this.closed = true
    this.db.close()
  }
}
