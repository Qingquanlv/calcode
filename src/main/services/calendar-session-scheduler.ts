import { scopedProfile } from './workbench'
import { randomUUID } from 'node:crypto'
import { t } from '../../shared/i18n'
import { sessionKey, TOOL_LABELS, type AgentLauncherTool, type ToolType } from '../../shared/agents'
import {
  CALENDAR_RECOVERY,
  canReuseCalendarWorktree,
  isSubtaskClosed
} from '../../shared/calendar-events'
import {
  evaluateTaskDependencies,
  type DependencyEvaluation,
  type DependencyEvaluationContext
} from '../../shared/task-dependencies'
import {
  taskPriorityRank,
  type CalendarEventAutomation,
  type CalendarEventItem,
  type GithubAutomationConfig
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import {
  AgentLaunchCancelledError,
  buildCalendarSession,
  UncertainAgentLaunchError,
  type AttachedAgentRun,
  type FirstTurnOutcome,
  type LaunchAgentSessionInput,
  type LaunchAgentSessionResult
} from './agent-launcher-service'
import { resolveExecutionSkillById } from './execution-skill-discovery'
import type { DetachedCliRunner } from './detached-cli-runner'
import {
  type CreateWorktreeInput,
  type CreateWorktreeResult
} from './project-git-service'
import { ensureTagSharedDir, listTagSharedFiles } from './tag-shared-dir'
import { evaluateTagAndDailyBudget, type DispatchSpend } from './tag-budget-guard'
import { DailyBudgetApprovals } from './daily-budget-approvals'
import type { DailyBudgetReview } from '../../shared/workbench'

export const MISSED_GRACE_WINDOW_MS = 15 * 60_000
const DEFAULT_TICK_INTERVAL_MS = 15_000
const pausedReason = () => t('自动派发已暂停，等待恢复')

function workDirKeyOf(automation: CalendarEventAutomation): string {
  // Isolated per-subtask Worktrees run in parallel without blocking each other;
  // only executions sharing the same working directory serialize.
  if (automation.createWorktree) {
    return automation.worktreePath
      ? automation.worktreePath.toLowerCase()
      : `worktree:${automation.eventId}`
  }
  return (
    automation.worktreePath ||
    automation.projectPath ||
    automation.projectId ||
    automation.projectName ||
    '__global__'
  ).toLowerCase()
}

export interface CalendarSessionSchedulerDeps {
  cache: AppCacheDb
  detachedRunner?: DetachedCliRunner
  launchSession: (input: LaunchAgentSessionInput) => Promise<LaunchAgentSessionResult>
  attachRun?: (input: { runId: string; tool: AgentLauncherTool; sessionId?: string | null }) => AttachedAgentRun | null
  createWorktree?: (input: CreateWorktreeInput) => Promise<CreateWorktreeResult>
  cancelPendingLaunch?: (input: {
    eventId: string
    launchKey: string
    tool?: ToolType | null
    worktreePath?: string | null
    reason?: string
  }) => { ok: boolean; confirmed?: boolean }
  cancelLaunchSession?: (input: { tool: ToolType; sessionId: string }) => { ok: boolean }
  cancelSessionMessage?: (input: { tool: ToolType; sessionId: string }) => { ok: boolean }
  onAutomationUpdated?: (automation: CalendarEventAutomation) => void
  onSubtaskStateChanged?: (taskId: string | null | undefined) => void
  onFirstTurnCompleted?: (automation: CalendarEventAutomation, outcome?: FirstTurnOutcome) => void
  sendNotification?: (payload: { title: string; body: string }) => void
  getConcurrencyConfig?: () => Pick<
    GithubAutomationConfig,
    'dispatchPaused' | 'maxGlobalRunning'
  >
  getBudgetSpent?: (tagId: string | null, now: number) => DispatchSpend | Promise<DispatchSpend>
  now?: () => number
  tickIntervalMs?: number
  tagSharedBaseDir?: string
}

/**
 * Periodically scans scheduled calendar automations and automatically creates worktrees
 * and agent sessions at each event's start time (with a 15-minute grace window).
 */
export class CalendarSessionScheduler {
  private readonly deps: CalendarSessionSchedulerDeps
  private readonly dailyApprovals: DailyBudgetApprovals
  private stopped = false
  private timer: NodeJS.Timeout | null = null
  private pendingCheck: NodeJS.Timeout | null = null
  private readonly backgroundRepos = new Map<string, string>()
  private readonly startingSessions = new Set<string>()
  private readonly startingPromises = new Map<string, Promise<void>>()
  private readonly activeLaunches = new Map<
    string,
    {
      initialEventId: string
      currentId: () => string | null
      launchKey: string
      stage: 'preparing' | 'launching'
      tool: ToolType | null
      worktreePath: string | null
      cancelRequested: boolean
      reason?: string
    }
  >()
  private readonly activeTurnSessions = new Map<
    string,
    {
      initialEventId: string
      currentId: () => string | null
      tool: ToolType
      sessionId: string
    }
  >()
  private readonly cancelledLaunches = new Set<string>()
  private readonly reattachedRunsByEventId = new Map<string, string>()

  isStartingSession(tool: ToolType, sessionId: string) {
    return this.startingSessions.has(sessionKey(tool, sessionId))
  }

  /** Stops an active Turn 1 session tracked by the scheduler for `(tool, sessionId)`. */
  cancelStartingSession(tool: ToolType, sessionId: string): { ok: boolean } {
    const key = sessionKey(tool, sessionId)
    if (!this.startingSessions.has(key)) return { ok: false }
    const res = this.deps.cancelLaunchSession?.({ tool, sessionId })
    return { ok: Boolean(res?.ok) }
  }

  /**
   * Warm-reattaches any detached Turn 1 runs recorded with `activeRunId` after a CalCode restart,
   * re-registering `startingSessions` for `cancelStartingSession` and wiring `onFirstTurnCompleted`.
   */
  reattachActiveRuns(): { reattachedCount: number; reattachedEventIds: Set<string> } {
    const runner = this.deps.detachedRunner
    const attach = this.deps.attachRun
    const reattachedEventIds = new Set<string>()
    if (!runner || !attach) return { reattachedCount: 0, reattachedEventIds }

    const { cache } = this.deps
    let reattachedCount = 0
    for (const automation of cache.listCalendarAutomations({ includeOpen: 'runs' })) {
      if (!automation.activeRunId || !automation.agentTool) continue
      if (automation.runState === 'stopping' || isSubtaskClosed(automation)) continue
      const meta = runner.readMeta(automation.activeRunId)
      if (!meta || (!runner.isAlive(meta) && meta.finishedAt === null)) continue

      const attached = attach({
        runId: automation.activeRunId,
        tool: automation.agentTool,
        sessionId: automation.createdSessionId
      })
      if (!attached) continue

      const eventId = automation.eventId
      const activeRunId = automation.activeRunId
      const tool = automation.agentTool
      const trackByRow =
        automation.triggeredAt != null
          ? cache.trackCalendarLaunch(eventId, automation.triggeredAt)
          : null
      const resolveCurrentEventId = (): string | null => {
        const tracked = trackByRow?.()
        if (tracked) return tracked
        const byRun = cache.listCalendarAutomations().find((a) => a.activeRunId === activeRunId)
        if (byRun) return byRun.eventId
        return cache.getCalendarAutomation(eventId)?.eventId ?? null
      }
      reattachedEventIds.add(eventId)
      reattachedCount += 1
      this.backgroundRepos.set(eventId, workDirKeyOf(automation))
      this.reattachedRunsByEventId.set(eventId, activeRunId)

      let trackedKey: string | null = null
      let resolveDonePromise!: () => void
      const donePromise = new Promise<void>((resolve) => {
        resolveDonePromise = resolve
      })
      const registerSessionKey = (sid: string) => {
        if (trackedKey) return
        trackedKey = sessionKey(tool, sid)
        this.startingSessions.add(trackedKey)
        this.activeTurnSessions.set(trackedKey, {
          initialEventId: eventId,
          currentId: resolveCurrentEventId,
          tool,
          sessionId: sid
        })
        const keyRef = trackedKey
        const wrapped = donePromise.finally(() => {
          if (this.startingPromises.get(keyRef) === wrapped) {
            this.startingPromises.delete(keyRef)
          }
        })
        this.startingPromises.set(keyRef, wrapped)
      }

      if (automation.createdSessionId) {
        registerSessionKey(automation.createdSessionId)
      } else {
        void attached.sessionIdPromise.then((harvestedId) => {
          if (this.stopped || !harvestedId) return
          const currentEventId = resolveCurrentEventId() ?? eventId
          registerSessionKey(harvestedId)
          const saved = cache.getEffectiveCalendarEvent(currentEventId)
          const receipt = cache.updateCalendarAutomationRuntime(currentEventId, {
            status: 'running',
            runState: 'running',
            createdSessionId: harvestedId
          })
          const created = cache.runInTransaction(() => {
            if (saved && receipt) cache.bindCalendarLaunch(saved, receipt)
            return cache.updateCalendarAutomationRuntime(currentEventId, {
              status: 'created',
              runState: 'running',
              lastError: null
            })
          })
          if (created) {
            this.deps.onAutomationUpdated?.(created)
            this.deps.onSubtaskStateChanged?.(created.tagId)
          }
        })
      }

      const release = async (outcome?: FirstTurnOutcome) => {
        try {
          const harvestedId = await attached.sessionIdPromise.catch(() => null)
          const currentEventId = resolveCurrentEventId() ?? eventId
          if (!this.stopped && harvestedId) {
            const cur = cache.getCalendarAutomation(currentEventId)
            if (cur && !cur.createdSessionId && cur.runState !== 'stopping' && !isSubtaskClosed(cur)) {
              const saved = cache.getEffectiveCalendarEvent(currentEventId)
              const receipt = cache.updateCalendarAutomationRuntime(currentEventId, {
                status: 'running',
                runState: 'running',
                createdSessionId: harvestedId
              })
              cache.runInTransaction(() => {
                if (saved && receipt) cache.bindCalendarLaunch(saved, receipt)
                cache.updateCalendarAutomationRuntime(currentEventId, {
                  status: 'created',
                  runState: 'running',
                  lastError: null
                })
              })
            }
          }
          if (trackedKey) {
            this.startingSessions.delete(trackedKey)
            this.activeTurnSessions.delete(trackedKey)
          }
          this.backgroundRepos.delete(eventId)
          if (currentEventId !== eventId) this.backgroundRepos.delete(currentEventId)
          this.reattachedRunsByEventId.delete(eventId)
          if (currentEventId !== eventId) this.reattachedRunsByEventId.delete(currentEventId)
          if (this.stopped) return

          const beforeClear = cache.getCalendarAutomation(currentEventId)
          if (beforeClear && (beforeClear.runState === 'stopping' || isSubtaskClosed(beforeClear))) {
            const nowMs = (this.deps.now ?? Date.now)()
            const stopPatch: Parameters<AppCacheDb['updateCalendarAutomationRuntime']>[1] = isSubtaskClosed(beforeClear)
              ? { activeRunId: null }
              : {
                  ...(beforeClear.status === 'running' || beforeClear.status === 'preparing' || beforeClear.status === 'queued'
                    ? { status: beforeClear.createdSessionId ? 'created' : 'pending' }
                    : {}),
                  runState: 'cancelled',
                  autoCreateSession: false,
                  activeRunId: null,
                  closedReason: beforeClear.closedReason ?? 'stopped',
                  closedAt: beforeClear.closedAt ?? nowMs,
                  lastError: null
                }
            const cleared = cache.updateCalendarAutomationRuntime(currentEventId, stopPatch)
            const current = cleared ?? beforeClear
            this.deps.onAutomationUpdated?.(current)
            this.deps.onSubtaskStateChanged?.(current.tagId)
            if (this.timer) void this.tick()
            return
          }

          const exitedWithoutSession =
            !harvestedId &&
            Boolean(
              beforeClear &&
                !beforeClear.createdSessionId &&
                (beforeClear.status === 'running' || beforeClear.status === 'preparing')
            )
          const patch: Parameters<AppCacheDb['updateCalendarAutomationRuntime']>[1] = exitedWithoutSession
            ? {
                activeRunId: null,
                status: outcome?.exitCode === null ? 'interrupted' : 'failed',
                runState: 'failed',
                lastError:
                  beforeClear?.lastError ??
                  (outcome?.stderrTail?.trim() || CALENDAR_RECOVERY.launch)
              }
            : { activeRunId: null }

          const cleared = cache.updateCalendarAutomationRuntime(currentEventId, patch)
          const current = cleared ?? cache.getCalendarAutomation(currentEventId)
          if (current) {
            this.deps.onAutomationUpdated?.(current)
            if (exitedWithoutSession) {
              this.deps.onSubtaskStateChanged?.(current.tagId)
            } else {
              this.deps.onFirstTurnCompleted?.(current, outcome)
            }
          }
          if (this.timer) void this.tick()
        } finally {
          resolveDonePromise()
        }
      }

      void attached.firstTurnOutcome.then(release, () => release(undefined))
    }

    return { reattachedCount, reattachedEventIds }
  }

  /** Waits until a tracked Turn 1 session exits and releases its running slot, or times out. */
  async waitForStartingSession(tool: ToolType, sessionId: string, timeoutMs = 5_000): Promise<boolean> {
    const key = sessionKey(tool, sessionId)
    const pending = this.startingPromises.get(key)
    if (!pending) return !this.startingSessions.has(key)
    let timer: NodeJS.Timeout | null = null
    try {
      await Promise.race([
        pending,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    return !this.startingSessions.has(key)
  }

  private findActiveLaunch(eventId: string) {
    const direct = this.activeLaunches.get(eventId)
    if (direct) return direct
    for (const entry of this.activeLaunches.values()) {
      if (entry.currentId() === eventId) return entry
    }
    return null
  }

  private findActiveTurnSession(eventId: string) {
    for (const entry of this.activeTurnSessions.values()) {
      if (entry.initialEventId === eventId || entry.currentId() === eventId) return entry
    }
    return null
  }

  /**
   * Dispatches a cancellation request for an in-flight launch (preparing worktree or awaiting CLI
   * session ID) or an active Turn 1 session tracked by the scheduler.
   */
  cancelPendingLaunch(
    eventId: string,
    reason = 'stopped'
  ): { ok: boolean; cancelRequested: boolean; confirmed: boolean } {
    const active = this.findActiveLaunch(eventId)
    if (active) {
      active.cancelRequested = true
      active.reason = reason
      this.cancelledLaunches.add(active.initialEventId)
      const latestId = active.currentId()
      if (latestId) this.cancelledLaunches.add(latestId)
      this.cancelledLaunches.add(eventId)

      console.info(
        `[calcode] CalendarSessionScheduler.cancelPendingLaunch: eventId=${eventId} stage=${active.stage} tool=${active.tool ?? 'unknown'} reason=${reason}`
      )

      const cancelRes =
        active.stage === 'launching'
          ? this.deps.cancelPendingLaunch?.({
              eventId: latestId ?? eventId,
              launchKey: active.launchKey,
              tool: active.tool,
              worktreePath: active.worktreePath,
              reason
            })
          : undefined

      return {
        ok: true,
        cancelRequested: true,
        confirmed: Boolean(cancelRes?.confirmed)
      }
    }

    const turn = this.findActiveTurnSession(eventId)
    if (turn) {
      const key = sessionKey(turn.tool, turn.sessionId)
      console.info(
        `[calcode] CalendarSessionScheduler.cancelPendingLaunch: stopping Turn 1 session eventId=${eventId} tool=${turn.tool} sessionId=${turn.sessionId} reason=${reason}`
      )
      const launchRes = this.deps.cancelLaunchSession?.({ tool: turn.tool, sessionId: turn.sessionId })
      const msgRes = this.deps.cancelSessionMessage?.({ tool: turn.tool, sessionId: turn.sessionId })
      const cancelRequested = Boolean(launchRes?.ok || msgRes?.ok)
      return {
        ok: true,
        cancelRequested,
        confirmed: !this.startingSessions.has(key)
      }
    }

    const reattachedRunId =
      this.reattachedRunsByEventId.get(eventId) ??
      this.deps.cache.getCalendarAutomation(eventId)?.activeRunId ??
      null
    if (reattachedRunId && this.deps.detachedRunner) {
      const stopRes = this.deps.detachedRunner.stopRun(reattachedRunId)
      if (stopRes.ok) {
        console.info(
          `[calcode] CalendarSessionScheduler.cancelPendingLaunch: stopped reattached detached run eventId=${eventId} runId=${reattachedRunId} reason=${reason}`
        )
        return {
          ok: true,
          cancelRequested: true,
          confirmed: false
        }
      }
    }

    const automation = this.deps.cache.getCalendarAutomation(eventId)
    console.info(
      `[calcode] CalendarSessionScheduler.cancelPendingLaunch: no active launch entry eventId=${eventId} status=${automation?.status ?? 'none'} reason=${reason}`
    )
    return {
      ok: false,
      cancelRequested: false,
      confirmed: true
    }
  }

  constructor(deps: CalendarSessionSchedulerDeps) {
    this.deps = deps
    this.dailyApprovals = new DailyBudgetApprovals(deps.cache)
  }

  dailyBudgetReviews() {
    return this.dailyApprovals.reviews((this.deps.now ?? Date.now)())
  }

  approveDailyBudgetOnce(input: Pick<DailyBudgetReview, 'tagId' | 'key'>) {
    if (this.stopped || this.deps.cache.isClosed ||
        !this.dailyApprovals.approve(input, (this.deps.now ?? Date.now)())) return false
    this.requestTick(0)
    return true
  }

  start(): void {
    if (this.timer) return
    this.stopped = false
    const interval = this.deps.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        if (this.stopped || this.deps.cache.isClosed) return
        console.error('[calcode] CalendarSessionScheduler.tick failed:', err)
      })
    }, interval)
    this.timer.unref?.()
    this.requestTick(2_000)
  }

  /** Multiple saves in a burst share one check. A save can advance the startup check. */
  requestTick(delayMs = 300): void {
    if (this.stopped || this.deps.cache.isClosed) return
    if (this.pendingCheck) clearTimeout(this.pendingCheck)
    this.pendingCheck = setTimeout(() => {
      this.pendingCheck = null
      void this.tick().catch((err) => {
        if (this.stopped || this.deps.cache.isClosed) return
        console.error('[calcode] CalendarSessionScheduler.tick failed:', err)
      })
    }, delayMs)
    this.pendingCheck.unref?.()
  }

  stop(): void {
    this.stopped = true
    this.dailyApprovals.clear()
    if (this.pendingCheck) clearTimeout(this.pendingCheck)
    this.pendingCheck = null
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  get backgroundRunningCount(): number {
    return this.backgroundRepos.size
  }

  private get dispatchConfig() {
    return this.deps.getConcurrencyConfig?.() ?? this.deps.cache.getGithubAutomationConfig()
  }

  private capacity(automations: CalendarEventAutomation[], spend?: Map<string | null, DispatchSpend>) {
    const config = this.dispatchConfig
    const running = [...this.backgroundRepos.values()]
    for (const auto of automations) {
      if (isSubtaskClosed(auto)) continue
      if (auto.status === 'running' || auto.status === 'preparing') running.push(workDirKeyOf(auto))
    }
    const maxGlobal = Math.max(1, config.maxGlobalRunning || 3)
    const sameDirReason = (automation: CalendarEventAutomation): string | null => {
      const key = workDirKeyOf(automation)
      return running.includes(key) ? t('等待同目录并发任务释放') : null
    }
    const checkBudget = (automation: CalendarEventAutomation, dailyApproved: boolean) => {
      const spent = spend?.get(automation.tagId ?? null)
      const hasLimit = automation.tagId && (this.deps.cache.getTag(automation.tagId)?.budgetUsd ?? 0) > 0
      if (hasLimit && (!spent || spent.tagSpentUsd == null || !Number.isFinite(spent.tagSpentUsd) ||
          !Number.isFinite(spent.dailySpentUsd))) {
        return { reason: t('无法核实标签支出，等待预算数据或人工启动'), daily: false }
      }
      // A tag may have joined the queue while another tag's spend was loading.
      // It must wait for its own measurement, even without a separate tag cap.
      if (this.deps.getBudgetSpent && (!spent || !Number.isFinite(spent.dailySpentUsd))) {
        return { reason: t('无法核实今日支出，等待下一次预算检查'), daily: false }
      }
      if (!spent) return null
      const evalRes = evaluateTagAndDailyBudget({
        cache: this.deps.cache,
        tagId: automation.tagId ?? null,
        tagSpentUsd: spent.tagSpentUsd ?? 0,
        dailySpentUsd: spent.dailySpentUsd,
        dailyBudgetUsd: dailyApproved ? null : spent.dailyBudgetUsd
      })
      return evalRes.shouldBlockDispatch ? { reason: evalRes.reason, daily: evalRes.blockedBy === 'daily' } : null
    }
    return {
      sameDirReason,
      wait(automation: CalendarEventAutomation, dailyApproved: boolean) {
        if (config.dispatchPaused) return { reason: pausedReason(), daily: false }
        const budget = checkBudget(automation, dailyApproved)
        if (budget) return budget
        const reason = running.length >= maxGlobal
          ? t('等待全局并发名额释放 ({0}/{1})', running.length, maxGlobal)
          : sameDirReason(automation)
        return { reason, daily: false }
      },
      reserve(automation: CalendarEventAutomation) {
        running.push(workDirKeyOf(automation))
      }
    }
  }

  private buildDependencyContext(
    ids: ReadonlySet<string>,
    events = this.deps.cache.getEffectiveCalendarEvents(ids)
  ): DependencyEvaluationContext {
    const automations = this.deps.cache.listCalendarAutomations({ eventIds: [...ids] })
    return {
      automationsByEventId: new Map(automations.map((a) => [a.eventId, a])),
      eventsById: new Map(events.map((e) => [e.eventId, e])),
      completedManualEventIds: this.deps.cache.listCompletedManualEventIds()
    }
  }

  private evaluateDependencies(
    automation: CalendarEventAutomation,
    ctx?: DependencyEvaluationContext
  ): DependencyEvaluation {
    if (!automation.dependsOnEventIds || automation.dependsOnEventIds.length === 0) {
      return { state: 'ready', waitingIds: [], blockedIds: [], reason: null }
    }
    return evaluateTaskDependencies(
      automation.eventId,
      automation.dependsOnEventIds,
      ctx ?? this.buildDependencyContext(new Set(automation.dependsOnEventIds))
    )
  }

  private dispatchQueue() {
    const automations = this.deps.cache.listCalendarAutomations({ includeOpen: 'schedule' })
    const candidates = automations.filter(a =>
      a.autoCreateSession && !a.createdSessionId && !isSubtaskClosed(a) && a.runState !== 'stopping' &&
      (a.status === 'pending' || a.status === 'queued') && !this.backgroundRepos.has(a.eventId)
    )
    this.dailyApprovals.prune(candidates)
    if (!candidates.length) return null
    const dependencies = new Set(candidates.flatMap(a => a.dependsOnEventIds ?? []))
    const eventIds = new Set([...dependencies, ...candidates.map(a => a.eventId)])
    const events = this.deps.cache.getEffectiveCalendarEvents(eventIds)
    const eventById = new Map(events.map(ev => [ev.eventId, ev]))
    return { automations, candidates, dependencies, events, eventById }
  }

  /** Reserve all available slots synchronously before awaiting any CLI startup. */
  async tick(): Promise<void> {
    const { cache, getBudgetSpent } = this.deps
    if (this.stopped || cache.isClosed) return
    let queue = this.dispatchQueue()
    if (!queue) return
    const spend = new Map<string | null, DispatchSpend>()
    if (getBudgetSpent && !this.dispatchConfig.dispatchPaused) {
      const at = (this.deps.now ?? Date.now)()
      const tags = new Set<string | null>()
      for (const task of queue.candidates) {
        const event = queue.eventById.get(task.eventId)
        if (event && !event.allDay && (task.launchMode === 'immediate' || task.allowEarlyStart || event.startAt <= at)) {
          tags.add(task.tagId ?? null)
        }
      }
      if (tags.size) {
        await Promise.all([...tags].map(async id => {
          try {
            spend.set(id, await getBudgetSpent(id, at))
          } catch {
            // Leave the sample absent. checkBudget will hold dispatch until the next tick.
          }
        }))
        if (this.stopped || cache.isClosed) return
        // Another tick, a cancellation or a pause may have occurred during the cost read.
        queue = this.dispatchQueue()
        if (!queue) return
      }
    }
    const { automations, candidates, dependencies, events, eventById } = queue
    const now = (this.deps.now ?? Date.now)()
    // Completed and cancelled prerequisites are absent from the open-work query.
    const depCtx = dependencies.size
      ? this.buildDependencyContext(dependencies, events)
      : undefined
    const capacity = this.capacity(automations, spend)
    // Priority (P0 > P1 > P2) then FIFO (earliest startAt / creation)
    candidates.sort((a, b) => {
      const pDiff = taskPriorityRank(a.priority) - taskPriorityRank(b.priority)
      if (pDiff !== 0) return pDiff
      const startDiff = (eventById.get(a.eventId)?.startAt ?? Infinity) - (eventById.get(b.eventId)?.startAt ?? Infinity)
      if (startDiff !== 0) return startDiff
      return a.updatedAt - b.updatedAt
    })

    const launches = []
    for (const automation of candidates) {
      const ev = eventById.get(automation.eventId)
      if (!ev || ev.allDay) continue
      const dailyApproved = this.dailyApprovals.allows(automation, ev, now)

      const depEval = this.evaluateDependencies(automation, depCtx)
      if (depEval.state !== 'ready') {
        this.dailyApprovals.hold(automation, null, now)
        if (
          automation.status !== 'queued' ||
          automation.runState !== 'queued' ||
          automation.lastError !== depEval.reason
        ) {
          const queued = this.deps.cache.updateCalendarAutomationRuntime(automation.eventId, {
            status: 'queued',
            runState: 'queued',
            lastError: depEval.reason
          })
          if (queued) this.deps.onAutomationUpdated?.(queued)
        }
        continue
      }

      const isImmediate = automation.launchMode === 'immediate'
      const isEarly = Boolean(automation.allowEarlyStart)
      if (!isImmediate && !isEarly && now < ev.startAt) {
        this.dailyApprovals.hold(automation, null, now)
        if (automation.status === 'queued') {
          const reset = this.deps.cache.updateCalendarAutomationRuntime(automation.eventId, {
            status: 'pending',
            runState: null,
            lastError: null
          })
          if (reset) this.deps.onAutomationUpdated?.(reset)
        }
        continue
      }

      if (!isImmediate && !isEarly && automation.status === 'pending' && now - ev.startAt > MISSED_GRACE_WINDOW_MS) {
        const missed = this.deps.cache.updateCalendarAutomationRuntime(automation.eventId, {
          status: 'missed',
          lastError: t('已超过开始时间 15 分钟，未自动启动（可手动点「立即启动」）')
        })
        if (missed) this.deps.onAutomationUpdated?.(missed)
        continue
      }

      const { reason: waitReason, daily } = capacity.wait(automation, dailyApproved)
      const holdChanged = this.dailyApprovals.hold(automation, daily ? waitReason : null, now)
      if (waitReason !== null) {
        // Only the queue message is localized. Capacity and pause state decide admission.
        if (automation.status !== 'queued' || automation.lastError !== waitReason) {
          const queued = this.deps.cache.updateCalendarAutomationRuntime(automation.eventId, {
            status: 'queued',
            runState: 'queued',
            lastError: waitReason
          })
          if (queued) this.deps.onAutomationUpdated?.(queued)
        } else if (holdChanged) {
          this.deps.onAutomationUpdated?.(automation)
        }
        continue
      }

      capacity.reserve(automation)
      launches.push(this.executeAutomation(ev, automation, now))
    }
    await Promise.all(launches)
  }

  /** Manually triggers session creation immediately for a calendar event (e.g. missed/failed/pending). */
  async triggerNow(eventId: string, confirmInterrupted = false): Promise<{
    ok: boolean
    automation?: CalendarEventAutomation
    error?: string
  }> {
    if (this.stopped) return { ok: false, error: t('调度器已停止') }
    const automation = this.deps.cache.getCalendarAutomation(eventId)
    if (!automation) {
      return { ok: false, error: t('该日程未配置智能体自动创建信息') }
    }
    if (!automation.agentTool) {
      return { ok: false, error: t('请先在日程中关联一个智能体') }
    }
    if (automation.status === 'created' || automation.createdSessionId) {
      return { ok: true, automation }
    }
    if (automation.status === 'interrupted' && !confirmInterrupted) {
      return { ok: false, error: t('上次启动结果不明，请先核查已有会话，确认未执行后再重试') }
    }
    if (automation.runState === 'stopping') {
      return { ok: false, error: t('该任务正在停止中，请等待停止确认后再操作') }
    }
    if (automation.status === 'preparing' || automation.status === 'running' || this.backgroundRepos.has(eventId)) {
      return { ok: false, error: t('正在创建会话，请稍候') }
    }
    const depEval = this.evaluateDependencies(automation)
    if (depEval.state !== 'ready') {
      return { ok: false, error: depEval.reason ?? t('前置任务尚未完成') }
    }
    const capacity = this.capacity(this.deps.cache.listCalendarAutomations({ includeOpen: 'schedule' }))
    const waitReason = capacity.sameDirReason(automation)
    if (waitReason !== null) return { ok: false, error: waitReason }

    const ev = this.deps.cache.getEffectiveCalendarEvent(eventId)
    if (!ev) {
      return { ok: false, error: t('未找到对应的日程记录') }
    }

    let targetAutomation = automation
    if (automation.runState === 'cancelled') {
      const reopened = this.deps.cache.runInTransaction(() => {
        const nextAuto = this.deps.cache.updateCalendarAutomationRuntime(eventId, {
          status: 'pending',
          runState: null,
          closedAt: null,
          closedReason: null,
          lastError: null
        })
        return nextAuto
      })
      if (reopened) targetAutomation = reopened
    }

    const now = (this.deps.now ?? Date.now)()
    return this.executeAutomation(ev, targetAutomation, now, { confirmInterrupted })
  }

  private async executeAutomation(
    ev: CalendarEventItem,
    automation: CalendarEventAutomation,
    now: number,
    manual?: { confirmInterrupted: boolean }
  ): Promise<{ ok: boolean; automation?: CalendarEventAutomation; error?: string }> {
    const eventId = automation.eventId
    if (!automation.agentTool) {
      const failed = this.deps.cache.updateCalendarAutomationRuntime(eventId, {
        status: 'failed',
        lastError: t('未选择要创建的智能体'),
        triggeredAt: now
      })
      if (failed) this.deps.onAutomationUpdated?.(failed)
      return { ok: false, automation: failed ?? undefined, error: t('未选择要创建的智能体') }
    }

    const { cache } = this.deps
    if (!cache.claimCalendarLaunch(automation, now, manual?.confirmInterrupted ?? false)) {
      return { ok: false, error: t('任务已变更或正在启动，请刷新后查看') }
    }
    this.dailyApprovals.consume(eventId)
    this.cancelledLaunches.delete(eventId)
    const running = cache.getCalendarAutomation(eventId)!
    const currentId = cache.trackCalendarLaunch(eventId, now)
    const launchKey = `${eventId}:${now}`
    const launchEntry = {
      initialEventId: eventId,
      currentId,
      launchKey,
      stage: (automation.createWorktree ? 'preparing' : 'launching') as 'preparing' | 'launching',
      tool: automation.agentTool as ToolType | null,
      worktreePath: automation.worktreePath ?? null,
      cancelRequested: false,
      reason: undefined as string | undefined
    }
    this.activeLaunches.set(eventId, launchEntry)

    const checkCancelled = (savedId: string | null): { cancelled: boolean; reason: string } => {
      const latest = savedId ? cache.getCalendarAutomation(savedId) : null
      const flagHit =
        launchEntry.cancelRequested ||
        this.cancelledLaunches.has(eventId) ||
        (savedId ? this.cancelledLaunches.has(savedId) : false)
      const stateHit =
        latest?.runState === 'stopping' ||
        (latest ? isSubtaskClosed(latest) : false)
      return {
        cancelled: flagHit || stateHit,
        reason: launchEntry.reason || latest?.closedReason || 'stopped'
      }
    }

    const finalizeCancelled = (
      savedId: string | null,
      reason: string,
      extra?: { worktreePath?: string | null; worktreeBranch?: string | null }
    ): CalendarEventAutomation | null => {
      if (!savedId) return null
      const latest = cache.getCalendarAutomation(savedId)
      if (!latest) return null
      const nowMs = (this.deps.now ?? Date.now)()
      const nextStatus = latest.createdSessionId ? 'created' : 'pending'
      const updated = cache.updateCalendarAutomationRuntime(savedId, {
        status: nextStatus,
        runState: 'cancelled',
        autoCreateSession: false,
        closedReason: latest.closedReason || reason,
        closedAt: latest.closedAt ?? nowMs,
        lastError: null,
        ...(extra?.worktreePath !== undefined ? { worktreePath: extra.worktreePath } : {}),
        ...(extra?.worktreeBranch !== undefined ? { worktreeBranch: extra.worktreeBranch } : {})
      })
      if (updated) {
        this.deps.onAutomationUpdated?.(updated)
        this.deps.onSubtaskStateChanged?.(updated.tagId)
      }
      return updated
    }

    const ownerChanged = (latest: CalendarEventAutomation, current: CalendarEventItem) =>
      latest.projectId !== automation.projectId || latest.tagId !== automation.tagId ||
      (!latest.projectId && (latest.projectName !== automation.projectName || current.projectName !== ev.projectName))
    let launched: LaunchAgentSessionResult | undefined
    let abortedByCancellation = false
    try {
      // For `immediate` subtasks that waited in queue, align calendar block start to actual launch time
      if (automation.launchMode === 'immediate' && now > ev.startAt + 60_000) {
        const durationMs = Math.max(15 * 60_000, ev.endAt - ev.startAt)
        const aligned = cache.updateLocalCalendarEvent({
          eventId: ev.eventId,
          baseEventId: ev.baseEventId,
          occurrenceAt: ev.occurrenceAt,
          projectName: ev.projectName ?? undefined,
          title: ev.title,
          startAt: now,
          endAt: now + durationMs,
          allDay: ev.allDay,
          notes: ev.notes,
          calendarName: ev.calendarName
        })
        if (aligned) ev = aligned
      }
      this.deps.onAutomationUpdated?.(running)
      this.deps.onSubtaskStateChanged?.(running.tagId)
      const project = automation.projectId
        ? this.deps.cache.getProjectById(automation.projectId)
        : null
      let workingDir = project?.rootPath ?? automation.projectPath ?? null
      const agentTool = automation.agentTool
      let worktreeBranch: string | null = null

      if (automation.createWorktree) {
        if (!workingDir) {
          throw new Error(t('已勾选新增 Worktree，但未关联本地项目文件夹'))
        }
        if (!automation.baseBranch?.trim()) {
          throw new Error(t('已勾选新增 Worktree，但未指定源分支'))
        }
        if (Boolean(automation.worktreePath) !== Boolean(automation.worktreeBranch)) {
          throw new Error(t('原 Worktree 记录不完整，请先检查工作目录和分支'))
        }
        if (!this.deps.createWorktree) {
          throw new Error(t('工作树服务未初始化'))
        }
        const wt = await this.deps.createWorktree({
          repoPath: workingDir,
          projectName: project?.name ?? ev.projectName ?? automation.projectName ?? undefined,
          taskTitle: ev.title,
          baseBranch: automation.baseBranch.trim(),
          now,
          previous: automation.worktreePath && automation.worktreeBranch
            ? { worktreePath: automation.worktreePath, branchName: automation.worktreeBranch }
            : undefined,
          onPlanned: plan => {
            if (this.stopped) throw new Error(t('调度器已停止'))
            const id = currentId()
            if (checkCancelled(id).cancelled) {
              throw new AgentLaunchCancelledError(t('已取消启动'))
            }
            const latest = id && cache.getCalendarAutomation(id)
            if (!latest || latest.status !== 'preparing' || !canReuseCalendarWorktree(automation, latest)) {
              throw new Error(t('工作目录配置已变更，未创建 Worktree'))
            }
            launchEntry.worktreePath = plan.worktreePath
            cache.updateCalendarAutomationRuntime(latest.eventId, {
              status: 'preparing', worktreePath: plan.worktreePath, worktreeBranch: plan.branchName
            })
          }
        })
        if (this.stopped) return { ok: false, error: t('调度器已停止') }
        const id = currentId()
        const cancelAfterWt = checkCancelled(id)
        if (cancelAfterWt.cancelled) {
          abortedByCancellation = true
          const finalized = finalizeCancelled(id, cancelAfterWt.reason, {
            worktreePath: wt.worktreePath,
            worktreeBranch: wt.branchName
          })
          return { ok: false, automation: finalized ?? undefined, error: t('任务已取消，已中止启动') }
        }
        const latest = id && cache.getCalendarAutomation(id)
        if (!latest || latest.status !== 'preparing' || latest.createdSessionId) {
          return { ok: false, error: t('日程自动化配置已变更') }
        }
        // Git may take seconds. Only launch if the current event still authorizes
        // this checkout. Manual starts may intentionally run early or while paused.
        const current = cache.getEffectiveCalendarEvent(latest.eventId)
        const changedCheckout = !canReuseCalendarWorktree(automation, latest)
        const changedAgent = latest.agentTool !== automation.agentTool ||
          latest.agentModel !== automation.agentModel || latest.agentEffort !== automation.agentEffort
        const disabled = automation.autoCreateSession && !latest.autoCreateSession
        const due =
          current &&
          !current.allDay &&
          (latest.launchMode === 'immediate' || Boolean(latest.allowEarlyStart) || current.startAt <= now)
        const depEval = this.evaluateDependencies(latest)
        const paused = !manual && this.dispatchConfig.dispatchPaused
        if (
          !current ||
          ownerChanged(latest, current) ||
          changedCheckout ||
          changedAgent ||
          disabled ||
          depEval.state !== 'ready' ||
          (!manual && !due) ||
          paused
        ) {
          const depBlocked = depEval.state !== 'ready'
          const queued = depBlocked || (due && latest.autoCreateSession && (paused || automation.status === 'queued'))
          const updated = cache.updateCalendarAutomationRuntime(latest.eventId, {
            status: queued ? 'queued' : 'pending',
            runState: depBlocked ? 'queued' : latest.runState,
            lastError: depBlocked ? depEval.reason : queued && paused ? pausedReason() : null,
            worktreePath: changedCheckout ? null : wt.worktreePath,
            worktreeBranch: changedCheckout ? null : wt.branchName
          })
          if (updated) this.deps.onAutomationUpdated?.(updated)
          return {
            ok: false,
            error: depBlocked
              ? depEval.reason ?? t('前置任务尚未完成')
              : paused
                ? pausedReason()
                : t('日程或自动化配置已变更，未启动会话')
          }
        }
        ev = current
        automation = latest
        worktreeBranch = wt.branchName
        workingDir = wt.worktreePath
        launchEntry.worktreePath = wt.worktreePath
        const cancelBeforeSpawn = checkCancelled(currentId())
        if (cancelBeforeSpawn.cancelled) {
          abortedByCancellation = true
          const finalized = finalizeCancelled(currentId(), cancelBeforeSpawn.reason, {
            worktreePath: wt.worktreePath,
            worktreeBranch
          })
          return { ok: false, automation: finalized ?? undefined, error: t('任务已取消，已中止启动') }
        }
        // Persist before spawn. After this point a crash may leave a live CLI.
        launchEntry.stage = 'launching'
        const updatedBeforeSpawn = cache.updateCalendarAutomationRuntime(latest.eventId, {
          status: 'running', worktreePath: wt.worktreePath, worktreeBranch
        })
        if (updatedBeforeSpawn) this.deps.onAutomationUpdated?.(updatedBeforeSpawn)
      } else {
        launchEntry.stage = 'launching'
        launchEntry.worktreePath = workingDir
      }

      const cancelRightBeforeLaunch = checkCancelled(currentId())
      if (cancelRightBeforeLaunch.cancelled) {
        abortedByCancellation = true
        const finalized = finalizeCancelled(currentId(), cancelRightBeforeLaunch.reason, {
          ...(worktreeBranch ? { worktreePath: workingDir, worktreeBranch } : {})
        })
        return { ok: false, automation: finalized ?? undefined, error: t('任务已取消，已中止启动') }
      }

      const projectName = project?.name || ev.projectName || automation.projectName
      const sourceTriggers = cache
        .listTriggerEventsForSubtask(ev.eventId)
        .map((item) => ({
          kind: item.kind,
          senderLogin: item.senderLogin,
          title: item.title,
          body: item.body,
          url: item.url,
          threadId: item.threadId
        }))
      const boundListener = automation.bindingId ? cache.getGithubBinding(automation.bindingId) : null
      const hasSubtaskSnapshot = Boolean(automation.deliveryMode)
      const effectivePreRunPrompt = hasSubtaskSnapshot
        ? (automation.preRunPrompt ?? null)
        : ((boundListener ? boundListener.preRunPrompt : project?.preRunPrompt) ?? null)
      const effectiveExecutionSkillId = hasSubtaskSnapshot
        ? (automation.executionSkill ?? null)
        : ((boundListener
            ? (boundListener.executionSkill ?? project?.executionSkill)
            : project?.executionSkill) ?? null)
      const resolvedExecutionSkill = effectiveExecutionSkillId
        ? (resolveExecutionSkillById(effectiveExecutionSkillId, {
            projectRootPath: project?.rootPath ?? workingDir
          }) ?? { id: effectiveExecutionSkillId })
        : null
      const effectiveDeliveryMode =
        automation.deliveryMode ?? boundListener?.deliveryMode ?? project?.deliveryMode ?? 'local_only'

      const preallocatedRunId = this.deps.detachedRunner ? randomUUID() : undefined
      if (preallocatedRunId) {
        cache.updateCalendarAutomationRuntime(currentId() ?? ev.eventId, { activeRunId: preallocatedRunId })
      }
      let sharedTagDir: { tagName: string; dirPath: string; existingFiles?: string[] } | null = null
      const extraWritableDirs: string[] = []
      if (automation.tagId) {
        try {
          const dirPath = ensureTagSharedDir(automation.tagId, this.deps.tagSharedBaseDir)
          const existingFiles = listTagSharedFiles(automation.tagId, this.deps.tagSharedBaseDir)
            .files.slice(0, 10)
            .map((f) => f.name)
          const tag = cache.getTag(automation.tagId)
          sharedTagDir = {
            tagName: tag?.name ?? automation.tagName ?? '',
            dirPath,
            existingFiles
          }
          extraWritableDirs.push(dirPath)
        } catch {
          sharedTagDir = null
        }
      }
      const completedPrerequisites: Array<{ title: string }> = []
      if (automation.dependsOnEventIds && automation.dependsOnEventIds.length > 0) {
        const eventsById = new Map(
          cache.getEffectiveCalendarEvents(new Set(automation.dependsOnEventIds)).map((item) => [item.eventId, item])
        )
        for (const depId of automation.dependsOnEventIds) {
          const depTitle = eventsById.get(depId)?.title?.trim()
          if (depTitle) completedPrerequisites.push({ title: depTitle })
        }
      }
      launched = await this.deps.launchSession({
        ...buildCalendarSession({ ...ev, projectName }, {
          tool: agentTool,
          worktreeBranch,
          worktreePath: worktreeBranch ? workingDir : null,
          baseBranch: automation.baseBranch,
          preRunPrompt: [effectivePreRunPrompt,scopedProfile(cache,automation.tagId,automation.projectId).context]
            .filter(Boolean).join('\n\n') || null,
          executionSkill: resolvedExecutionSkill,
          deliveryMode: effectiveDeliveryMode,
          sourceTriggers,
          sharedTagDir,
          completedPrerequisites
        }),
        cwd: workingDir,
        model: automation.agentModel,
        effort: automation.agentEffort,
        launchKey,
        eventId: ev.eventId,
        runId: preallocatedRunId,
        ...(extraWritableDirs.length > 0 ? { extraWritableDirs } : {})
      })

      if (this.stopped) return { ok: false, error: t('调度器已停止') }
      const savedId = currentId()
      const cancelAfterLaunch = checkCancelled(savedId)
      if (cancelAfterLaunch.cancelled) {
        abortedByCancellation = true
        console.info(
          `[calcode] CalendarSessionScheduler: late session receipt arrived after cancellation eventId=${savedId ?? eventId} tool=${launched.tool} sessionId=${launched.sessionId} reason=${cancelAfterLaunch.reason}`
        )
        this.deps.cancelLaunchSession?.({ tool: launched.tool, sessionId: launched.sessionId })
        this.deps.cancelSessionMessage?.({ tool: launched.tool, sessionId: launched.sessionId })
        const finalized = finalizeCancelled(savedId, cancelAfterLaunch.reason)
        return {
          ok: false,
          automation: finalized ?? undefined,
          error: t('任务已取消，已自动停止迟到的会话')
        }
      }
      if (!savedId) return { ok: false, error: t('会话已启动，但对应的日程自动化配置已删除') }
      const { sessionId } = launched
      const latest = cache.getCalendarAutomation(savedId)
      const saved = cache.getEffectiveCalendarEvent(savedId)
      // A stale launch is still recorded as created by the catch below. Never
      // leave it in the recoverable "running + receipt" state under a new owner.
      if (!saved || launched.tool !== automation.agentTool || latest?.agentTool !== launched.tool ||
          ownerChanged(latest, saved)) {
        throw new Error(t('智能体或日程归属已变化，请核对会话后手动绑定'))
      }
      // Commit the receipt separately so interruption during binding is recoverable.
      const receipt = cache.updateCalendarAutomationRuntime(savedId, {
        status: 'running',
        runState: 'running',
        createdSessionId: sessionId,
        activeRunId: launched.runId ?? preallocatedRunId ?? null
      })
      const created = cache.runInTransaction(() => {
        // A delayed receipt must not recreate a deleted block or undo an edit.
        if (receipt) cache.bindCalendarLaunch(saved, receipt)
        return cache.updateCalendarAutomationRuntime(savedId, { status: 'created', runState: 'running', lastError: null })
      })

      if (created) {
        this.deps.onAutomationUpdated?.(created)
        this.deps.onSubtaskStateChanged?.(created.tagId)
      }

      const toolLabel = TOOL_LABELS[launched.tool] || launched.tool
      const title = saved?.title ?? ev.title
      this.deps.sendNotification?.({
        title: t('已自动创建 {0} 会话', toolLabel),
        body: worktreeBranch ? t('{0}（分支 {1}）', title, worktreeBranch) : title
      })

      return { ok: true, automation: created ?? undefined }
    } catch (err) {
      if (this.stopped) return { ok: false, error: t('调度器已停止') }
      const savedId = currentId()
      const cancelOnErr = checkCancelled(savedId)
      if (err instanceof AgentLaunchCancelledError || cancelOnErr.cancelled) {
        abortedByCancellation = true
        if (launched) {
          console.info(
            `[calcode] CalendarSessionScheduler: stopping late session on cancelled launch error eventId=${savedId ?? eventId} tool=${launched.tool} sessionId=${launched.sessionId}`
          )
          this.deps.cancelLaunchSession?.({ tool: launched.tool, sessionId: launched.sessionId })
          this.deps.cancelSessionMessage?.({ tool: launched.tool, sessionId: launched.sessionId })
        }
        const finalized = finalizeCancelled(savedId, cancelOnErr.reason)
        return { ok: false, automation: finalized ?? undefined, error: t('任务已取消') }
      }
      const msg = err instanceof Error ? err.message : String(err)
      if (!savedId) return { ok: false, error: msg }
      // A binding or notification failure must not make an existing session retryable.
      const uncertain = err instanceof UncertainAgentLaunchError
      const updated = cache.updateCalendarAutomationRuntime(savedId, {
        status: launched ? 'created' : uncertain ? 'interrupted' : 'failed',
        runState: launched ? 'running' : uncertain ? 'waiting_human' : 'failed',
        agentTool: launched?.tool,
        createdSessionId: launched?.sessionId,
        activeRunId: launched?.runId ?? null,
        lastError: launched ? t('会话已创建，后续处理失败：{0}', msg) : msg,
        triggeredAt: now
      })
      if (updated) {
        this.deps.onAutomationUpdated?.(updated)
        this.deps.onSubtaskStateChanged?.(updated.tagId)
      }
      return { ok: Boolean(launched), automation: updated ?? undefined, error: msg }
    } finally {
      const latestId = currentId()
      const cancelBeforeSlot = abortedByCancellation ? null : checkCancelled(latestId)
      this.activeLaunches.delete(eventId)
      this.cancelledLaunches.delete(eventId)
      if (latestId) this.cancelledLaunches.delete(latestId)

      if (abortedByCancellation) {
        if (launched) {
          const key = sessionKey(launched.tool, launched.sessionId)
          this.startingSessions.delete(key)
          this.activeTurnSessions.delete(key)
        }
        this.backgroundRepos.delete(eventId)
        if (latestId) this.backgroundRepos.delete(latestId)
        if (this.timer) void this.tick()
      } else if (!this.stopped && (launched?.firstTurnOutcome || launched?.firstTurnDone)) {
        if (cancelBeforeSlot?.cancelled) {
          this.deps.cancelLaunchSession?.({ tool: launched.tool, sessionId: launched.sessionId })
          this.deps.cancelSessionMessage?.({ tool: launched.tool, sessionId: launched.sessionId })
          finalizeCancelled(latestId, cancelBeforeSlot.reason)
          this.startingSessions.delete(sessionKey(launched.tool, launched.sessionId))
          this.backgroundRepos.delete(eventId)
          if (latestId) this.backgroundRepos.delete(latestId)
          if (this.timer) void this.tick()
        } else {
          const key = sessionKey(launched.tool, launched.sessionId)
          const latestForKey = cache.getCalendarAutomation(latestId ?? eventId) ?? automation
          this.startingSessions.add(key)
          this.backgroundRepos.set(eventId, workDirKeyOf(latestForKey))
          this.activeTurnSessions.set(key, {
            initialEventId: eventId,
            currentId,
            tool: launched.tool,
            sessionId: launched.sessionId
          })
          const release = (outcome?: FirstTurnOutcome) => {
            this.startingSessions.delete(key)
            this.backgroundRepos.delete(eventId)
            this.activeTurnSessions.delete(key)
            if (this.stopped) return
            const id = currentId()
            if (id && id !== eventId) this.backgroundRepos.delete(id)
            const current =
              (id ? this.deps.cache.updateCalendarAutomationRuntime(id, { activeRunId: null }) : null) ??
              (id ? this.deps.cache.getCalendarAutomation(id) : null)
            if (current) {
              this.deps.onAutomationUpdated?.(current)
              this.deps.onFirstTurnCompleted?.(current, outcome)
            }
            if (!this.timer) return
            void this.tick()
          }
          const rawDone = launched.firstTurnOutcome
            ? launched.firstTurnOutcome.then(release, () => release(undefined))
            : launched.firstTurnDone!.then(() => release(undefined), () => release(undefined))
          const done = rawDone.finally(() => {
            if (this.startingPromises.get(key) === done) {
              this.startingPromises.delete(key)
            }
          })
          this.startingPromises.set(key, done)
        }
      }
    }
  }
}
