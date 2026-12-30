import { randomUUID } from 'node:crypto'
import { autoAdvanceBlock } from './tag-chaining-coordinator'
import { existsSync } from 'node:fs'
import { t } from '../../shared/i18n'
import { BACKLOG_PREFIX, canReturnToBacklog, isScheduleTime, isSubtaskClosed } from '../../shared/calendar-events'
import type {
  AgentLauncherTool,
  AttachSubtaskFollowupResult,
  CalendarEventAutomation,
  CalendarLaunchMode,
  CompleteSubtaskInput,
  CompleteSubtaskResult,
  CreateScheduledTaskInput,
  CreateScheduledTaskResult,
  DeleteTagInput,
  DeleteTagResult,
  ScheduleExistingTaskInput,
  ScheduleExistingTaskResult,
  SessionRuntimeState,
  StopSubtaskResult,
  SubtaskCompletionTarget,
  SubtaskRunState,
  TagClosePreview,
  TagRecord,
  TaskChatImageAttachment,
  TaskPriority,
  ToolType
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import type { FirstTurnOutcome, LaunchAgentSessionInput, LaunchAgentSessionResult } from './agent-launcher-service'
import {
  getWorktreeSummary,
  removeGitWorktree,
  type WorktreeSummary
} from './project-git-service'
import { listTagSharedFiles } from './tag-shared-dir'

export interface WorkTaskServiceDeps {
  cache: AppCacheDb
  sendSessionMessage?: (input: {
    tool: ToolType
    sessionId: string
    text: string
    cwd?: string
    attachedImages?: TaskChatImageAttachment[]
    origin?: 'automation' | 'manual_chat'
  }) => { ok: boolean; error?: string }
  cancelSessionMessage?: (input: { tool: ToolType; sessionId: string }) => { ok: boolean }
  cancelLaunchSession?: (input: { tool: ToolType; sessionId: string }) => { ok: boolean }
  cancelPendingLaunch?: (input: {
    eventId: string
    tool?: ToolType | null
    worktreePath?: string | null
    reason?: string
  }) => { ok: boolean; cancelRequested?: boolean; confirmed?: boolean }
  isSessionBusy?: (tool: ToolType, sessionId: string) => boolean
  isSubtaskDelivering?: (eventId: string) => boolean
  waitForSessionIdle?: (tool: ToolType, sessionId: string, timeoutMs?: number) => Promise<boolean>
  getSessionRuntimeState?: (tool: ToolType, sessionId: string) => Promise<SessionRuntimeState | null>
  launchSession?: (input: LaunchAgentSessionInput) => Promise<LaunchAgentSessionResult>
  onTurnCompleted?: (
    eventId: string,
    outcome: FirstTurnOutcome,
    origin?: 'automation' | 'manual_chat'
  ) => void
  getWorktreeSummary?: (worktreePath: string, baseBranch?: string | null) => Promise<WorktreeSummary>
  removeGitWorktree?: typeof removeGitWorktree
  removeWorktree?: (repoRoot: string, worktreePath: string) => Promise<{ ok: boolean; branchDeleted: boolean; error?: string }>
  getDefaultWriteCalendar?: () => string | undefined
  onAutomationMutated?: () => void
  onAutomationUpdated?: (automation: CalendarEventAutomation) => void
  onBoardChanged?: () => void
  now?: () => number
}

export class WorkTaskService {
  private readonly deps: WorkTaskServiceDeps

  constructor(deps: WorkTaskServiceDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  createUnscheduledTask(input: { title: string; projectId?: string | null }) {
    const title = typeof input?.title === 'string' ? input.title.trim() : ''
    if (!title) throw new Error(t('任务标题不能为空'))
    const project = input.projectId ? this.deps.cache.getProjectById(input.projectId) : null
    if (input.projectId && !project) throw new Error(t('未找到对应的项目'))
    const taskKey = BACKLOG_PREFIX + randomUUID()
    this.deps.cache.upsertCalendarTasks([{
      taskKey, taskTitle: title, projectName: project?.name ?? '', updatedAt: this.now(), plannedBlocks: []
    }])
    return { taskKey }
  }

  // Only withdraw a pending, passive block created for this backlog item.
  // Never delete an EventKit event or discard a configured automation to simulate unscheduling.
  unscheduleTask({ taskKey, eventId }: { taskKey: string; eventId: string }) {
    const { cache } = this.deps
    cache.runInTransaction(() => {
      const task = cache.getCalendarTask(taskKey)
      const automation = cache.getCalendarAutomation(eventId)
      const draft = cache.getLocalCalendarCache().pendingOps.find(op => op.kind === 'create' && op.tempId === eventId)
      if (!task || task.plannedBlocks.length !== 1 || task.plannedBlocks[0].eventId !== eventId ||
          !canReturnToBacklog(taskKey, eventId, automation) || draft?.kind !== 'create' || draft.input.notes ||
          cache.getBindingsForTask(taskKey).length || !cache.deleteLocalCalendarEvent({ eventId })) {
        throw new Error(t('排期已变化，无法移入未排期'))
      }
      // Removing the last block also removes orphan rows. Restore the same durable key.
      cache.upsertCalendarTasks([{ ...task, plannedBlocks: [], updatedAt: this.now() }])
    })
  }

  /** Give a task its first active block. Scheduling alone never launches an agent. */
  scheduleExistingTask(input: ScheduleExistingTaskInput): ScheduleExistingTaskResult {
    const { cache } = this.deps
    const { taskKey, startAt, endAt } = input ?? {}
    if (typeof taskKey !== 'string' || !taskKey.trim()) {
      return { ok: false, error: t('未找到对应的任务记录') }
    }
    if (!isScheduleTime(startAt) || !isScheduleTime(endAt)) {
      return { ok: false, error: t('请选择有效的开始和结束时间') }
    }
    if (endAt <= startAt) return { ok: false, error: t('结束时间必须晚于开始时间') }

    // Read under the same write lock as the draft insert, including on an RPC retry.
    return cache.runInTransaction<ScheduleExistingTaskResult>(() => {
      const task = cache.getCalendarTask(taskKey)
      if (!task) return { ok: false, conflict: true, error: t('未找到对应的任务记录') }
      if (task.plannedBlocks.length) {
        const [block] = task.plannedBlocks
        if (task.plannedBlocks.length === 1 && block.startAt === startAt && block.endAt === endAt) {
          const event = cache.getEffectiveCalendarEvent(block.eventId)
          if (event) return { ok: true, event }
        }
        return { ok: false, conflict: true, error: t('任务已有排期，请刷新后调整时间') }
      }
      const event = cache.createLocalCalendarEvent({
        title: task.taskTitle,
        projectName: task.projectName,
        startAt,
        endAt,
        allDay: false,
        calendarName: this.deps.getDefaultWriteCalendar?.()
      }, taskKey)
      cache.upsertCalendarAutomation(event.eventId, {
        projectId: null,
        projectName: task.projectName || null,
        agentTool: null,
        autoCreateSession: false,
        createWorktree: false,
        launchMode: 'scheduled'
      })
      if (cache.getTaskKeyForEvent(event.eventId) !== taskKey) {
        throw new Error(t('更新排期失败'))
      }
      return { ok: true, event }
    })
  }

  /**
   * Atomically creates a calendar task block + automation row (optionally attached to a lightweight Tag).
   * The calendar block enters `pendingOps` so the user pushes to macOS Calendar via 「同步到 Mac」.
   */
  createScheduledTask(
    input: CreateScheduledTaskInput,
    handoffGate?: CalendarEventAutomation['handoffGate']
  ): CreateScheduledTaskResult {
    const { cache } = this.deps
    const nowMs = this.now()
    const cleanTitle = input.title.trim()
    if (!cleanTitle) {
      throw new Error(t('任务标题不能为空'))
    }
    const namedTag = input.tagId ? cache.getTag(input.tagId) : null
    const projectId = input.projectId ?? namedTag?.projectId ?? null
    const project = projectId ? cache.getProjectById(projectId) : null
    if (projectId && !project) throw new Error(t('项目或标签已失效'))
    const projectName = project?.name ?? input.projectName?.trim() ?? null
    const priority: TaskPriority = input.priority ?? 'P1'
    const launchMode: CalendarLaunchMode = input.launchMode ?? 'immediate'
    const config = cache.getGithubAutomationConfig()
    const durationMin = Math.max(15, Math.min(240, Math.round(input.durationMin ?? config.defaultDurationMin ?? 45)))

    let startAt = input.startAt
    let endAt = input.endAt
    if (startAt == null || endAt == null) {
      startAt = nowMs
      endAt = nowMs + durationMin * 60_000
    }

    if (!isScheduleTime(startAt) || !isScheduleTime(endAt)) throw new Error(t('请选择有效的开始和结束时间'))
    if (endAt <= startAt) throw new Error(t('结束时间必须晚于开始时间'))

    const calendarName = input.calendarName || this.deps.getDefaultWriteCalendar?.() || undefined
    const autoCreateSession = input.autoCreateSession ?? Boolean(input.agentTool)
    const boundListener = input.bindingId ? cache.getGithubBinding(input.bindingId) : null
    const deliveryMode =
      input.deliveryMode ?? boundListener?.deliveryMode ?? project?.deliveryMode ?? 'local_only'
    const preRunPrompt =
      input.preRunPrompt !== undefined
        ? (input.preRunPrompt?.trim() || null)
        : ((boundListener ? boundListener.preRunPrompt : project?.preRunPrompt) ?? null)
    const executionSkill =
      input.executionSkill !== undefined
        ? (input.executionSkill?.trim() || null)
        : ((boundListener
            ? (boundListener.executionSkill ?? project?.executionSkill)
            : project?.executionSkill) ?? null)
    const requiresWorktree =
      Boolean(projectId) && (deliveryMode === 'push' || deliveryMode === 'create_pr')
    const baseBranch = input.baseBranch?.trim() || null
    const createWorktree = requiresWorktree
      ? true
      : (input.createWorktree ?? Boolean(projectId && baseBranch))

    const result = cache.runInTransaction(() => {
      let tag: TagRecord | null = null
      if (input.tagId) {
        if (!namedTag) throw new Error(t('未找到指定的标签'))
        tag = namedTag
      } else if (input.tagName?.trim()) {
        const existingDup = cache.findDuplicateTag(input.tagName.trim(), projectId)
        tag =
          existingDup ??
          cache.upsertTag({
            name: input.tagName.trim(),
            projectId,
            projectName
          })
      }

      if (tag && (tag.closedAt != null || tag.orchestrationState === 'closed' ||
          (tag.projectId && tag.projectId !== projectId))) throw new Error(t('项目或标签已失效'))

      // Standalone tasks have no project, tag or agent for the calendar index to infer a task from.
      const standaloneKey = !projectName && !tag && !input.agentTool
        ? this.createUnscheduledTask({ title: cleanTitle }).taskKey
        : undefined
      const event = cache.createLocalCalendarEvent({
        projectName: projectName ?? undefined,
        title: cleanTitle,
        startAt: startAt!,
        endAt: endAt!,
        allDay: false,
        notes: input.notes ?? input.description ?? '',
        calendarName
      }, standaloneKey)

      // Pre-versioned host callers passed only the exact marker. IPC and model tools
      // pass null explicitly. Editing notes or descriptions cannot grant a gate.
      const legacyAuto = handoffGate === undefined && input.tagId && !input.notes && !input.sourceKind &&
        (input.description === '[托管串联·主会话自动放行]' || input.description === '[Managed chaining · Auto-advance]')
      let automation = cache.upsertCalendarAutomation(event.eventId, {
        projectId,
        projectName,
        projectPath: project?.rootPath ?? null,
        tagId: tag?.id ?? null,
        tagName: tag?.name ?? null,
        priority,
        sourceKind: input.sourceKind ?? 'manual',
        sourceRef: input.sourceRef ?? null,
        sourceUrl: input.sourceUrl ?? null,
        description: input.description ?? null,
        dependsOnEventIds: input.dependsOnEventIds,
        agentTool: input.agentTool ?? null,
        agentModel: input.agentModel ?? null,
        agentEffort: input.agentEffort ?? null,
        autoCreateSession,
        createWorktree,
        baseBranch,
        launchMode,
        bindingId: input.bindingId ?? null,
        preRunPrompt,
        executionSkill,
        deliveryMode
      }, legacyAuto ? 'auto' : handoffGate)

      if (autoCreateSession) {
        automation =
          cache.updateCalendarAutomationRuntime(event.eventId, {
            runState: 'queued'
          }) ?? automation
      }

      return { tag, event, automation }
    })

    cache.afterCommit(() => {
      this.deps.onAutomationUpdated?.(result.automation)
      this.deps.onAutomationMutated?.()
    })
    return result
  }

  /**
   * Routes a follow-up prompt to an existing subtask:
   * 1. Rejects closed/merged/cleaned subtasks (never resurrects).
   * 2. If not started yet, appends follow-up instructions to notes.
   * 3. Tries direct CLI session resume first; if resume fails (e.g. AGY Client desktop-only session)
   *    while the Worktree still exists on disk, spawns a fresh continuation session in the SAME Worktree.
   */
  async attachToSubtask(
    eventId: string,
    followupPrompt: string,
    opts?: {
      contextHeader?: string
      fallbackTool?: AgentLauncherTool
      expectedTool?: ToolType
      expectedSessionId?: string
      attachedImages?: TaskChatImageAttachment[]
      origin?: 'automation' | 'manual_chat'
    }
  ): Promise<AttachSubtaskFollowupResult> {
    const attachedImages = Array.isArray(opts?.attachedImages) && opts.attachedImages.length > 0
      ? opts.attachedImages
      : undefined
    const cleanPrompt = followupPrompt.trim() || (attachedImages ? '请查看我附上的图片并回复。' : '')
    if (!cleanPrompt) {
      return { ok: false, code: 'SEND_FAILED', error: t('请输入续聊内容') }
    }
    const { cache } = this.deps
    const automation = cache.getCalendarAutomation(eventId)
    if (!automation) {
      return { ok: false, code: 'NOT_FOUND', error: t('未找到对应的任务记录') }
    }
    if (opts?.expectedTool || opts?.expectedSessionId) {
      if (
        !automation.createdSessionId ||
        !automation.agentTool ||
        (opts.expectedTool && automation.agentTool !== opts.expectedTool) ||
        (opts.expectedSessionId && automation.createdSessionId !== opts.expectedSessionId)
      ) {
        return {
          ok: false,
          code: 'SESSION_MISMATCH',
          error: t('当前会话与任务自动化会话不一致')
        }
      }
    }
    if (isSubtaskClosed(automation)) {
      return {
        ok: false,
        code: 'SUBTASK_CLOSED',
        error: t('该任务已关闭或 PR 已合并回收，不再复活旧会话')
      }
    }
    if (automation.runState === 'stopping') {
      return {
        ok: false,
        code: 'SEND_FAILED',
        error: t('该任务正在停止中，暂不可继续发送消息')
      }
    }

    // Subtask has not launched a CLI session yet: fold follow-up directly into its calendar notes
    if (!automation.createdSessionId) {
      const ev = cache.getEffectiveCalendarEvent(eventId)
      if (!ev) {
        return { ok: false, code: 'NOT_FOUND', error: t('未找到对应的日程记录') }
      }
      const nextNotes = ev.notes?.trim()
        ? `${ev.notes.trim()}\n\n[补充上下文]\n${cleanPrompt}`
        : cleanPrompt
      cache.updateLocalCalendarEvent({
        eventId: ev.eventId,
        baseEventId: ev.baseEventId,
        occurrenceAt: ev.occurrenceAt,
        projectName: ev.projectName ?? undefined,
        title: ev.title,
        startAt: ev.startAt,
        endAt: ev.endAt,
        allDay: ev.allDay,
        notes: nextNotes,
        calendarName: ev.calendarName
      })
      this.deps.onAutomationMutated?.()
      return { ok: true, mode: 'appended_notes', sessionId: null }
    }

    const workingDir = automation.worktreePath || automation.projectPath || undefined
    const promptWithHeader = opts?.contextHeader
      ? `${opts.contextHeader}\n\n${cleanPrompt}`
      : cleanPrompt

    // Prevent spawning a second concurrent CLI process while Turn 1 or a prior resume is still running.
    if (automation.agentTool && this.deps.isSessionBusy?.(automation.agentTool, automation.createdSessionId)) {
      return {
        ok: false,
        code: 'SEND_FAILED',
        error: t('当前会话已有消息正在发送中，请等待完成或先停止')
      }
    }

    // Try direct resume on existing CLI session
    const turnOrigin = opts?.origin ?? 'automation'
    let resumeError: string | undefined
    if (automation.agentTool && this.deps.sendSessionMessage) {
      const sent = this.deps.sendSessionMessage({
        tool: automation.agentTool,
        sessionId: automation.createdSessionId,
        text: promptWithHeader,
        cwd: workingDir,
        ...(attachedImages ? { attachedImages } : {}),
        origin: turnOrigin
      })
      if (sent.ok) {
        const updated = cache.updateCalendarAutomationRuntime(eventId, {
          runState: 'running',
          lastError: null
        })
        if (updated) this.deps.onAutomationUpdated?.(updated)
        return {
          ok: true,
          mode: 'resumed',
          tool: automation.agentTool,
          sessionId: automation.createdSessionId
        }
      }
      resumeError = sent.error
      if (attachedImages && attachedImages.length > 0) {
        return {
          ok: false,
          code: 'SEND_FAILED',
          error: resumeError || t('发送失败')
        }
      }
    }

    // Fallback: if the original Worktree still exists on disk, spawn a fresh continuation session in the same Worktree
    const continuationTool = opts?.fallbackTool ?? automation.agentTool
    if (workingDir && existsSync(workingDir) && continuationTool && this.deps.launchSession) {
      const ev = cache.getEffectiveCalendarEvent(eventId)
      const contextLines = [
        t('【续作上下文 · 复用已有 Worktree】'),
        ev ? t('任务标题：{0}', ev.title) : null,
        automation.worktreeBranch ? t('当前工作分支：{0}', automation.worktreeBranch) : null,
        automation.prUrl ? t('关联 PR/MR：{0}', automation.prUrl) : null,
        t('原会话不可直接续聊，你已接管同一 Worktree。请先检查 git status / git log / 当前 PR 状态后再继续处理以下补充要求：'),
        '',
        promptWithHeader
      ].filter((line): line is string => line !== null)

      const launched = await this.deps.launchSession({
        tool: continuationTool,
        title: ev ? `${ev.title} (续作)` : t('续作子会话'),
        prompt: contextLines.join('\n'),
        cwd: workingDir,
        model: automation.agentModel,
        effort: automation.agentEffort
      })

      const updated = cache.runInTransaction(() => {
        const next = cache.updateCalendarAutomationRuntime(eventId, {
          status: 'created',
          runState: 'running',
          agentTool: launched.tool,
          createdSessionId: launched.sessionId,
          lastError: null
        })
        if (ev && next) {
          try {
            cache.bindCalendarLaunch(ev, next)
          } catch {
            // Non-fatal if calendar task block was removed
          }
        }
        return next
      })
      if (updated) this.deps.onAutomationUpdated?.(updated)
      this.deps.onBoardChanged?.()
      if (launched.firstTurnOutcome) {
        void launched.firstTurnOutcome.then((outcome) => {
          this.deps.onTurnCompleted?.(eventId, outcome, turnOrigin)
        })
      }
      return {
        ok: true,
        mode: 'new_session_same_worktree',
        tool: launched.tool,
        sessionId: launched.sessionId
      }
    }

    return {
      ok: false,
      code: workingDir && !existsSync(workingDir) ? 'NO_WORKTREE' : 'SEND_FAILED',
      error: resumeError || t('无法续聊该任务会话且原 Worktree 不可用')
    }
  }

  /**
   * Single source of truth for whether a subtask (or its backing session) is still running.
   * Mirrors Gantt's completion guard (`answering` / busy session / active launch) so
   * Delivery Bar, Dashboard, and Gantt share identical completion preconditions.
   */
  async isSubtaskRunning(automation: CalendarEventAutomation): Promise<boolean> {
    if (isSubtaskClosed(automation)) return false
    if (
      automation.status === 'preparing' ||
      automation.status === 'running' ||
      automation.runState === 'stopping' ||
      Boolean(this.deps.isSubtaskDelivering?.(automation.eventId))
    ) {
      return true
    }
    const busy = Boolean(
      automation.agentTool &&
        automation.createdSessionId &&
        this.deps.isSessionBusy?.(automation.agentTool, automation.createdSessionId)
    )
    if (busy) return true
    const runtimeState =
      automation.agentTool && automation.createdSessionId && this.deps.getSessionRuntimeState
        ? await this.deps
            .getSessionRuntimeState(automation.agentTool, automation.createdSessionId)
            .catch(() => null)
        : null
    if (runtimeState?.status === 'answering') return true
    if (automation.runState === 'running') {
      // A `created` automation with no active run, no busy process, and a settled session on disk
      // is a stale/orphaned `runState` and must not permanently block completion.
      const provenStale =
        automation.status === 'created' &&
        !automation.activeRunId &&
        Boolean(this.deps.isSessionBusy) &&
        runtimeState !== null
      return !provenStale
    }
    return false
  }

  private async stopActiveSessionAndWait(tool: ToolType, sessionId: string): Promise<boolean> {
    const msgCancel = this.deps.cancelSessionMessage?.({ tool, sessionId })
    const launchCancel = this.deps.cancelLaunchSession?.({ tool, sessionId })
    const cancelDispatched = Boolean(msgCancel?.ok || launchCancel?.ok)

    if (this.deps.waitForSessionIdle) {
      if (!cancelDispatched && this.deps.isSessionBusy?.(tool, sessionId)) {
        return false
      }
      const becameIdle = await this.deps.waitForSessionIdle(tool, sessionId)
      if (!becameIdle || this.deps.isSessionBusy?.(tool, sessionId)) {
        return false
      }
      return true
    }
    return cancelDispatched
  }

  /**
   * Marks a subtask completed, optionally reclaims its clean Worktree & merged `calcode/*` branch,
   * and auto-aggregates parent `WorkTask.status` to `completed` when all subtasks are done.
   */
  async completeSubtask(
    input: CompleteSubtaskInput,
    approvedSessions?: readonly SubtaskCompletionTarget[]
  ): Promise<CompleteSubtaskResult> {
    const { cache } = this.deps
    const existing = cache.getCalendarAutomation(input.eventId)
    if (!existing) {
      return { ok: false, error: t('未找到对应的任务记录') }
    }

    const nowMs = this.now()
    let worktreeCleaned = false
    let worktreePreservedReason: string | null = null
    let worktreeCleanedAt = existing.worktreeCleanedAt ?? null

    const automatic = input.closedReason === 'auto_chain_advance'
    let sessionRuntimeState: SessionRuntimeState | null = null
    if (existing.agentTool && existing.createdSessionId && this.deps.getSessionRuntimeState) {
      try {
        sessionRuntimeState = await this.deps.getSessionRuntimeState(existing.agentTool, existing.createdSessionId)
      } catch {
        if (automatic) return { ok: false, error: t('无法核实子会话状态，请人工验收') }
      }
    }
    const sessionIsBusy = Boolean(
      existing.agentTool &&
        existing.createdSessionId &&
        this.deps.isSessionBusy?.(existing.agentTool, existing.createdSessionId)
    )
    if (automatic && sessionRuntimeState && !['answered', 'completed'].includes(sessionRuntimeState.status)) {
      return { ok: false, error: t('请先处理子会话中的待决问题或错误') }
    }
    const sessionIsAnswering = sessionRuntimeState?.status === 'answering'
    const automationPreparingOrLaunching =
      !isSubtaskClosed(existing) &&
      (existing.status === 'preparing' || existing.status === 'running')
    const automationStopping =
      !isSubtaskClosed(existing) && existing.runState === 'stopping'
    const automationDelivering =
      !isSubtaskClosed(existing) && Boolean(this.deps.isSubtaskDelivering?.(existing.eventId))
    const staleRunningState =
      existing.status === 'created' &&
      existing.runState === 'running' &&
      !existing.activeRunId &&
      !automationDelivering &&
      Boolean(this.deps.isSessionBusy) &&
      !sessionIsBusy &&
      sessionRuntimeState !== null &&
      sessionRuntimeState.status !== 'answering'
    const automationRunStateRunning =
      !isSubtaskClosed(existing) && existing.runState === 'running' && !staleRunningState
    const isRunning =
      automationPreparingOrLaunching ||
      automationStopping ||
      automationDelivering ||
      automationRunStateRunning ||
      sessionIsBusy ||
      sessionIsAnswering

    const allowStopBeforeComplete =
      input.closedReason === 'pr_merged' || input.stopBeforeComplete === true

    if (isRunning) {
      if (automationStopping) {
        return {
          ok: false,
          error: t('该任务正在停止中，请等待停止确认后再操作')
        }
      }
      if (!allowStopBeforeComplete) {
        return {
          ok: false,
          error: t('会话仍在运行，请等待回答结束后再操作')
        }
      }
      if (automationPreparingOrLaunching) {
        return {
          ok: false,
          error: t('会话仍在运行，请等待回答结束后再操作')
        }
      }
      if (sessionIsBusy && existing.agentTool && existing.createdSessionId) {
        const stopped = await this.stopActiveSessionAndWait(
          existing.agentTool,
          existing.createdSessionId
        )
        if (!stopped) {
          return {
            ok: false,
            error: t('未能停止运行中的会话，暂不可标记完成')
          }
        }
      } else if (sessionIsAnswering) {
        return {
          ok: false,
          error: t('会话仍在运行，请等待回答结束后再操作')
        }
      }
    }

    const shouldAttemptClean =
      Boolean(input.autoCleanIfClean || input.cleanWorktree) &&
      Boolean(existing.worktreePath) &&
      worktreeCleanedAt == null

    if (shouldAttemptClean && existing.worktreePath) {
      if (sessionIsAnswering && !sessionIsBusy) {
        worktreePreservedReason = t('会话仍在运行，已保留工作目录')
      } else {
        const inspect = this.deps.getWorktreeSummary ?? getWorktreeSummary
        const summary = await inspect(existing.worktreePath, existing.baseBranch)
        if (!summary.exists) {
          worktreeCleanedAt = nowMs
        } else if (summary.dirtyFiles === 0 || input.forceCleanWorktree) {
          const project = existing.projectId ? cache.getProjectById(existing.projectId) : null
          const repoPath = project?.rootPath ?? existing.projectPath
          if (repoPath) {
            const removeFn = this.deps.removeGitWorktree ?? removeGitWorktree
            const rmRes = await removeFn({
              repoPath,
              worktreePath: existing.worktreePath,
              branchName: existing.worktreeBranch,
              force: Boolean(input.forceCleanWorktree),
              deleteBranch: true,
              forceDeleteBranch: input.closedReason === 'pr_merged'
            })
            if (rmRes.ok) {
              worktreeCleaned = true
              worktreeCleanedAt = nowMs
            } else {
              worktreePreservedReason = rmRes.error ?? t('清理 Worktree 失败，已保留工作目录')
            }
          }
        } else {
          worktreePreservedReason = t(
            'Worktree 中仍有 {0} 个未提交改动，已保留工作目录',
            summary.dirtyFiles
          )
        }
      }
    }

    const resetStatus =
      existing.status === 'queued'
        ? 'pending'
        : existing.status === 'preparing' || existing.status === 'running'
          ? (existing.createdSessionId ? 'created' : 'pending')
          : undefined

    const committed = cache.runInTransaction(() => {
      if (automatic && autoAdvanceBlock(cache, existing)) return null
      const taskKey = cache.getTaskKeyForEvent(input.eventId)
      if (taskKey && approvedSessions) {
        // Dashboard approvals cover only the sessions verified by the IPC handler.
        for (const { tool, sessionId } of approvedSessions) {
          cache.setLocalCompletion(taskKey, tool, sessionId, nowMs)
        }
      } else if (taskKey) {
        if (existing.agentTool && existing.createdSessionId) {
          cache.setLocalCompletion(taskKey, existing.agentTool, existing.createdSessionId, nowMs)
        }
        cache.setTaskLocalCompletion(taskKey, true, nowMs)
      }
      const nextAuto = cache.updateCalendarAutomationRuntime(input.eventId, {
        ...(resetStatus ? { status: resetStatus } : {}),
        runState: 'completed',
        autoCreateSession: false,
        closedReason: input.closedReason ?? 'manual_accept',
        closedAt: existing.closedAt ?? nowMs,
        worktreeCleanedAt
      })
      return { automation: nextAuto }
    })
    if (!committed) return { ok: false, error: t('该待决策项已更新，请刷新后核对再提交') }
    const { automation } = committed

    if (automation) this.deps.onAutomationUpdated?.(automation)
    this.deps.onAutomationMutated?.()
    this.deps.onBoardChanged?.()
    return {
      ok: true,
      automation,
      worktreeCleaned,
      worktreePreservedReason
    }
  }

  /** Stops a single subtask (cancels active CLI send or in-flight launch and waits for slot release) and re-aggregates parent task status. */
  async stopSubtask(eventId: string, reason = 'stopped'): Promise<StopSubtaskResult> {
    const { cache } = this.deps
    const existing = cache.getCalendarAutomation(eventId)
    if (!existing) {
      return { ok: false, error: t('未找到对应的任务记录') }
    }

    if (this.deps.isSubtaskDelivering?.(eventId)) {
      const updated = cache.runInTransaction(() => {
        return cache.updateCalendarAutomationRuntime(eventId, {
          runState: 'stopping',
          autoCreateSession: false,
          closedReason: reason,
          closedAt: null
        })
      })
      if (updated) this.deps.onAutomationUpdated?.(updated)
      this.deps.onAutomationMutated?.()
      this.deps.onBoardChanged?.()
      return {
        ok: true,
        state: 'stopping',
        cancelRequested: true,
        confirmed: false
      }
    }

    const isStartingWithoutSession =
      !existing.createdSessionId &&
      (existing.status === 'preparing' ||
        existing.status === 'running' ||
        existing.runState === 'stopping')

    let cancelRequested = false
    let confirmed = true

    if (existing.agentTool && existing.createdSessionId) {
      const trackedBusy = Boolean(
        this.deps.isSessionBusy?.(existing.agentTool, existing.createdSessionId)
      )
      const runtimeState = this.deps.getSessionRuntimeState
        ? await this.deps
            .getSessionRuntimeState(existing.agentTool, existing.createdSessionId)
            .catch(() => null)
        : null
      const runtimeAnswering = runtimeState?.status === 'answering'
      const wasBusy = trackedBusy || runtimeAnswering
      console.info(
        `[calcode] WorkTaskService.stopSubtask: cancelling session eventId=${eventId} tool=${existing.agentTool} sessionId=${existing.createdSessionId} busy=${wasBusy} reason=${reason}`
      )
      if (wasBusy) {
        // Persist `stopping` before dispatching cancellation and awaiting exit so concurrent
        // TaskDeliveryVerifier turn-completion hooks immediately see `stopping`.
        const stoppingAuto = cache.runInTransaction(() => {
          return cache.updateCalendarAutomationRuntime(eventId, {
            runState: 'stopping',
            autoCreateSession: false,
            closedReason: reason,
            closedAt: null
          })
        })
        if (stoppingAuto) this.deps.onAutomationUpdated?.(stoppingAuto)
        this.deps.onAutomationMutated?.()
        this.deps.onBoardChanged?.()
      }
      const msgRes = this.deps.cancelSessionMessage?.({
        tool: existing.agentTool,
        sessionId: existing.createdSessionId
      })
      const launchRes = this.deps.cancelLaunchSession?.({
        tool: existing.agentTool,
        sessionId: existing.createdSessionId
      })
      cancelRequested = Boolean(msgRes?.ok || launchRes?.ok)
      if (wasBusy && this.deps.waitForSessionIdle) {
        const becameIdle = await this.deps.waitForSessionIdle(
          existing.agentTool,
          existing.createdSessionId
        )
        if (!becameIdle || this.deps.isSessionBusy?.(existing.agentTool, existing.createdSessionId)) {
          return {
            ok: false,
            state: 'stopping',
            cancelRequested,
            confirmed: false,
            error: t('停止会话超时，会话仍在运行，请稍后重试')
          }
        }
      }
      if (runtimeAnswering && !trackedBusy) {
        const latestState = this.deps.getSessionRuntimeState
          ? await this.deps
              .getSessionRuntimeState(existing.agentTool, existing.createdSessionId)
              .catch(() => null)
          : null
        if (latestState?.status === 'answering') {
          return {
            ok: false,
            state: 'stopping',
            cancelRequested,
            confirmed: false,
            error: t('未能停止运行中的会话，暂不可标记完成')
          }
        }
      }
      confirmed = true
    } else if (isStartingWithoutSession) {
      console.info(
        `[calcode] WorkTaskService.stopSubtask: requesting stop for starting subtask eventId=${eventId} status=${existing.status} tool=${existing.agentTool ?? 'unknown'} worktree=${existing.worktreePath ?? '-'} reason=${reason}`
      )
      const pendingRes = this.deps.cancelPendingLaunch?.({
        eventId,
        tool: existing.agentTool ?? null,
        worktreePath: existing.worktreePath ?? null,
        reason
      })
      const hasInFlightLaunch = Boolean(pendingRes?.ok || pendingRes?.cancelRequested)
      cancelRequested = Boolean(pendingRes?.cancelRequested ?? pendingRes?.ok)
      confirmed = hasInFlightLaunch ? Boolean(pendingRes?.confirmed) : true
    }

    const nowMs = this.now()
    if (!confirmed) {
      const updated = cache.runInTransaction(() => {
        return cache.updateCalendarAutomationRuntime(eventId, {
          runState: 'stopping',
          autoCreateSession: false,
          closedReason: reason,
          closedAt: null
        })
      })
      if (updated) this.deps.onAutomationUpdated?.(updated)
      this.deps.onAutomationMutated?.()
      this.deps.onBoardChanged?.()
      return {
        ok: true,
        state: 'stopping',
        cancelRequested,
        confirmed: false
      }
    }

    const updated = cache.runInTransaction(() => {
      const current = cache.getCalendarAutomation(eventId) ?? existing
      const nextStatus =
        current.status === 'queued'
          ? 'pending'
          : current.status === 'preparing' || current.status === 'running'
            ? (current.createdSessionId ? 'created' : 'pending')
            : current.status
      const next = cache.updateCalendarAutomationRuntime(eventId, {
        ...(nextStatus !== current.status ? { status: nextStatus } : {}),
        runState: 'cancelled',
        autoCreateSession: false,
        closedReason: reason,
        closedAt: current.closedAt ?? nowMs
      })
      return next
    })
    if (updated) this.deps.onAutomationUpdated?.(updated)
    this.deps.onAutomationMutated?.()
    this.deps.onBoardChanged?.()
    return {
      ok: true,
      state: 'cancelled',
      cancelRequested,
      confirmed: true
    }
  }

  /** Stops all unfinished tasks associated with a Tag. */
  async stopTagTasks(
    tagId: string,
    reason = 'stopped'
  ): Promise<{ ok: boolean; stoppedSubtasks: number; stoppingSubtasks: number; error?: string }> {
    const { cache } = this.deps
    const tag = cache.getTag(tagId)
    if (!tag) {
      return { ok: false, stoppedSubtasks: 0, stoppingSubtasks: 0, error: t('未找到指定的标签') }
    }
    const tasks = cache.listCalendarAutomationsForTag(tagId)
    let stoppedSubtasks = 0
    let stoppingSubtasks = 0
    let firstError: string | undefined

    for (const sub of tasks) {
      if (isSubtaskClosed(sub)) continue
      const res = await this.stopSubtask(sub.eventId, reason)
      if (res.state === 'stopping' || res.confirmed === false) {
        stoppingSubtasks += 1
        if (!res.ok && !firstError) firstError = res.error
      } else if (res.ok) {
        stoppedSubtasks += 1
      } else {
        stoppingSubtasks += 1
        if (!firstError) firstError = res.error
      }
    }

    this.deps.onAutomationMutated?.()
    this.deps.onBoardChanged?.()
    return {
      ok: !firstError,
      stoppedSubtasks,
      stoppingSubtasks,
      ...(firstError ? { error: firstError } : {})
    }
  }

  /**
   * Deletes a Tag, either safely detaching its tasks (default) or
   * cascading deletion to linked writable non-running local calendar event blocks.
   */
  async deleteTag(input: DeleteTagInput): Promise<DeleteTagResult> {
    const { cache } = this.deps
    const existing = cache.getTag(input.tagId)
    if (!existing) {
      return {
        ok: false,
        detachedEventIds: [],
        deletedEventIds: [],
        skippedReadOnlyEventIds: [],
        error: t('未找到指定的标签')
      }
    }

    const tasks = cache.listCalendarAutomationsForTag(input.tagId)
    for (const sub of tasks) {
      if (await this.isSubtaskRunning(sub)) {
        return {
          ok: false,
          detachedEventIds: [],
          deletedEventIds: [],
          skippedReadOnlyEventIds: [],
          error: t('该标签下仍有运行中的任务，请先停止后再删除')
        }
      }
    }

    const deletedEventIds: string[] = []
    const skippedReadOnlyEventIds: string[] = []

    const removed = cache.runInTransaction(() => {
      if (input.deleteTasks) {
        const eventsById = new Map(
          cache.getEffectiveCalendarEvents().map((ev) => [ev.eventId, ev])
        )
        for (const sub of tasks) {
          const ev = eventsById.get(sub.eventId)
          if (!ev) continue
          if (ev.isReadOnly) {
            skippedReadOnlyEventIds.push(ev.eventId)
            continue
          }
          const deleted = cache.deleteLocalCalendarEvent({
            eventId: ev.eventId,
            baseEventId: ev.baseEventId,
            occurrenceAt: ev.occurrenceAt,
            span: 'thisEvent'
          })
          if (deleted) deletedEventIds.push(ev.eventId)
        }
      }
      return cache.deleteTag(input.tagId)
    })
    this.deps.onAutomationMutated?.()
    this.deps.onBoardChanged?.()
    return {
      ok: removed.deleted,
      deletedTagId: input.tagId,
      detachedEventIds: removed.detachedEventIds,
      deletedEventIds,
      skippedReadOnlyEventIds
    }
  }

  /**
   * Sends a safe recovery follow-up to subtasks that already had a `createdSessionId`
   * and were actively running when the host exited/restarted (Decision #11).
   */
  async recoverRunningSessions(sessions: ReadonlyArray<CalendarEventAutomation>): Promise<number> {
    const settleOrphaned = (
      eventId: string,
      runState: SubtaskRunState,
      lastError: string | null
    ) => {
      const latest = this.deps.cache.getCalendarAutomation(eventId)
      if (!latest || isSubtaskClosed(latest) || latest.runState !== 'running') return
      const updated = this.deps.cache.updateCalendarAutomationRuntime(eventId, {
        runState,
        activeRunId: null,
        lastError
      })
      if (updated) this.deps.onAutomationUpdated?.(updated)
    }

    if (this.deps.cache.getGithubAutomationConfig().dispatchPaused) {
      for (const sub of sessions) {
        if (!sub.createdSessionId || isSubtaskClosed(sub)) continue
        settleOrphaned(sub.eventId, 'waiting_human', t('自动派发已暂停，等待恢复'))
      }
      return 0
    }
    let recovered = 0
    for (const sub of sessions) {
      if (!sub.createdSessionId || isSubtaskClosed(sub)) continue
      if (sub.agentTool && this.deps.getSessionRuntimeState) {
        const state = await this.deps
          .getSessionRuntimeState(sub.agentTool, sub.createdSessionId)
          .catch(() => null)
        if (state && state.status !== 'answering') {
          settleOrphaned(sub.eventId, sub.prNumber ? 'in_review' : 'ready', null)
          continue
        }
      }
      const res = await this.attachToSubtask(
        sub.eventId,
        t('宿主刚重启，请先核查当前 Worktree 的 git status、提交历史和 GitHub/GitLab PR 状态，避免重复外部操作后继续完成任务。')
      )
      if (res.ok) {
        recovered += 1
      } else {
        settleOrphaned(sub.eventId, 'waiting_human', res.error || t('恢复运行失败，请人工核查'))
      }
    }
    return recovered
  }

  /** Previews whether a goal-bearing Tag can be closed and which Worktrees are clean vs dirty. */
  async previewCloseTagGoal(tagId: string): Promise<TagClosePreview> {
    const { cache } = this.deps
    const automations = cache.listCalendarAutomationsForTag(tagId)
    const unfinishedTaskIds = automations
      .filter((a) => !isSubtaskClosed(a))
      .map((a) => a.eventId)
    const cleanWorktrees: string[] = []
    const dirtyWorktrees: Array<{ eventId: string; path: string; dirtyFiles: number }> = []
    const seenPaths = new Set<string>()
    const inspectSummary = this.deps.getWorktreeSummary ?? getWorktreeSummary

    for (const auto of automations) {
      const wtPath = auto.worktreePath?.trim()
      if (!wtPath || seenPaths.has(wtPath) || auto.worktreeCleanedAt) continue
      seenPaths.add(wtPath)
      try {
        const summary = await inspectSummary(wtPath, auto.baseBranch ?? null)
        if (summary.dirtyFiles > 0) {
          dirtyWorktrees.push({ eventId: auto.eventId, path: wtPath, dirtyFiles: summary.dirtyFiles })
        } else {
          cleanWorktrees.push(wtPath)
        }
      } catch {
        // Conservatively treat uninspectable worktrees as dirty so we never delete user work
        dirtyWorktrees.push({ eventId: auto.eventId, path: wtPath, dirtyFiles: 1 })
      }
    }

    const sharedFileCount = listTagSharedFiles(tagId).files.length
    return {
      tagId,
      unfinishedTaskIds,
      cleanWorktrees,
      dirtyWorktrees,
      sharedFileCount
    }
  }

  /** Closes a Tag goal after verifying all child tasks are finished; removes ONLY clean worktrees. */
  async closeTagGoal(input: {
    tagId: string
    cleanCleanWorktrees: boolean
  }): Promise<{
    ok: boolean
    cleanedWorktrees: number
    preservedDirtyWorktrees: number
    error?: string
  }> {
    const { cache } = this.deps
    const tag = cache.getTag(input.tagId)
    if (!tag) {
      return { ok: false, cleanedWorktrees: 0, preservedDirtyWorktrees: 0, error: t('未找到指定的标签') }
    }
    const preview = await this.previewCloseTagGoal(input.tagId)
    if (preview.unfinishedTaskIds.length > 0) {
      return {
        ok: false,
        cleanedWorktrees: 0,
        preservedDirtyWorktrees: preview.dirtyWorktrees.length,
        error: t('仍有 {0} 项未完成任务，请先验收闭环后再关闭目标', preview.unfinishedTaskIds.length)
      }
    }

    // Recheck after asynchronous inspection. Invalidate every outstanding confirmation
    // before cleanup yields control to another request.
    const nowMs = this.now()
    const closed = cache.runInTransaction(() => {
      const current = cache.getTag(tag.id)
      if (!current || current.projectId !== tag.projectId ||
          cache.listCalendarAutomationsForTag(tag.id).some(task => !isSubtaskClosed(task))) return false
      const draft = cache.getLatestTagPlanDraft(tag.id)
      if (draft) cache.markTagPlanRevisionDecided(draft.id, 'discarded', nowMs)
      cache.setSetting(`plan:${tag.id}`, '')
      cache.updateTagGoalState(tag.id, { orchestrationState: 'closed', closedAt: current.closedAt ?? nowMs })
      return true
    })
    if (!closed) {
      return { ok: false, cleanedWorktrees: 0, preservedDirtyWorktrees: preview.dirtyWorktrees.length,
        error: t('仍有 {0} 项未完成任务，请先验收闭环后再关闭目标', cache.listCalendarAutomationsForTag(tag.id).filter(a => !isSubtaskClosed(a)).length) }
    }

    let cleanedWorktrees = 0
    const project = tag.projectId ? cache.getProjectById(tag.projectId) : null
    if (input.cleanCleanWorktrees && project?.rootPath) {
      const remover = this.deps.removeWorktree
        ? (repo: string, wt: string) => this.deps.removeWorktree!(repo, wt)
        : (repo: string, wt: string) =>
            (this.deps.removeGitWorktree ?? removeGitWorktree)({
              repoPath: repo,
              worktreePath: wt,
              force: false,
              deleteBranch: false
            })
      for (const wtPath of preview.cleanWorktrees) {
        const res = await remover(project.rootPath, wtPath).catch(() => ({ ok: false, branchDeleted: false }))
        if (res.ok) cleanedWorktrees += 1
      }
    }

    this.deps.onBoardChanged?.()
    return {
      ok: true,
      cleanedWorktrees,
      preservedDirtyWorktrees: preview.dirtyWorktrees.length
    }
  }
}
