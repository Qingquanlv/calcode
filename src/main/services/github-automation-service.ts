import { t } from '../../shared/i18n'
import { isSubtaskClosed } from '../../shared/calendar-events'
import { normalizeGitlabHost, providerName, repositoryLabel, sameRepository } from '../../shared/github'
import { checkGitlabCliStatus, listUserGitlabRepos, pollGitlabBinding } from './gitlab-trigger-source'
import type {
  GithubAuthStatus,
  GithubAutomationConfig,
  GithubAutomationExecutionItem,
  GithubAutomationSnapshot,
  GithubRepoSummary,
  GithubTriggerBinding,
  GithubTriggerBindingInput,
  GithubTriggerEvent,
  RepositorySource
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import {
  checkGithubCliStatus,
  listUserGithubRepos,
  pollGithubBinding,
  type GhExecFn,
  type RawGithubPolledEvent
} from './github-trigger-source'
import type {
  DeterministicDispatchBatchInput,
  DeterministicDispatchResult
} from './deterministic-trigger-dispatcher'
import {
  evaluatingConflict, recordDispatchFailure, sameBindingSettings, ticketKey, ticketTask
} from './github-ticket'
import { evaluateHardAdmission, type HardAdmissionOptions } from './trigger-calendar-scheduler'

const stoppedMessage = () => t('仓库自动化服务已停止')

function accountKey(source: Pick<RepositorySource, 'provider' | 'host'>) {
  return source.provider === 'gitlab' ? `gitlab:${normalizeGitlabHost(source.host)}` : 'github'
}

// The UI has only ever set a global interval. SQLite wrote 180 for every
// binding by default, so inherit at read time without rewriting stored values.
const DEFAULT_BINDING_INTERVAL_SEC = 180

export interface GithubAutomationServiceDeps {
  cache: AppCacheDb
  getBackgroundRunningCount?: () => number
  dispatchTriggerBatch: (input: DeterministicDispatchBatchInput) => Promise<DeterministicDispatchResult>
  onUpdated?: () => void
  onCalendarMutated?: () => void
  onDispatchResumed?: () => void
  ghExecFn?: GhExecFn
  glabExecFn?: GhExecFn
  nowFn?: () => number
}

function groupByTicket(events: RawGithubPolledEvent[]) {
  const groups = new Map<string, RawGithubPolledEvent[]>()
  for (const event of events) {
    const key = ticketKey(event)
    const group = groups.get(key)
    if (group) group.push(event)
    else groups.set(key, [event])
  }
  return groups.values()
}

/**
 * Coordinates read-only repository polling, 0-token hard admission gating,
 * routing admitted events into Main Chat's serial dispatch queue, and serving
 * the 6-tab Automation view snapshot.
 */
export class GithubAutomationService {
  private readonly deps: GithubAutomationServiceDeps
  private timer: NodeJS.Timeout | null = null
  private initialCheck: NodeJS.Timeout | null = null
  private lifecycle = new AbortController()
  private pollInFlight = false
  private readonly dispatching = new Set<string>()
  private readonly cachedAuth = new Map<string, { checkedAt: number; status: GithubAuthStatus }>()
  private readonly pollBackoff = new Map<string, { failures: number; nextAttemptAt: number }>()

  constructor(deps: GithubAutomationServiceDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.nowFn ? this.deps.nowFn() : Date.now()
  }

  start(): void {
    if (this.timer) return
    if (this.lifecycle.signal.aborted) this.lifecycle = new AbortController()
    // Check periodically every 30s and respect per-binding pollIntervalSec
    this.timer = setInterval(() => {
      void this.pollNow(undefined, true)
    }, 30_000)
    this.timer.unref?.()

    // Initial silent check 10s after app startup
    this.initialCheck = setTimeout(() => {
      void this.pollNow(undefined, true)
    }, 10_000)
    this.initialCheck.unref?.()
  }

  stop(): void {
    // Old awaits must stay cancelled even if this instance is restarted.
    this.lifecycle.abort()
    if (this.initialCheck) {
      clearTimeout(this.initialCheck)
      this.initialCheck = null
    }
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private async readAuth(key: string, refresh: boolean, read: () => Promise<GithubAuthStatus>) {
    const cached = this.cachedAuth.get(key)
    if (!refresh && cached && this.now() - cached.checkedAt < 60_000) return cached.status
    const status = await read()
    this.cachedAuth.set(key, { checkedAt: this.now(), status })
    return status
  }

  checkAuth(ghCliPath?: string, forceRefresh = true) {
    const path = ghCliPath ?? this.deps.cache.getGithubAutomationConfig().ghCliPath
    return this.readAuth(`github/${path}`, forceRefresh, () => checkGithubCliStatus(path, this.deps.ghExecFn))
  }

  checkGitlabAuth(host?: string, forceRefresh = true) {
    const hostname = normalizeGitlabHost(host)
    const { glabCliPath } = this.deps.cache.getGithubAutomationConfig()
    return this.readAuth(`gitlab:${hostname}/${glabCliPath}`, forceRefresh,
      () => checkGitlabCliStatus(hostname, glabCliPath, this.deps.glabExecFn))
  }

  listGitlabRepos(host?: string) {
    const { glabCliPath } = this.deps.cache.getGithubAutomationConfig()
    return listUserGitlabRepos(normalizeGitlabHost(host), glabCliPath, this.deps.glabExecFn)
  }

  private authFor(source: RepositorySource, refresh: boolean) {
    return source.provider === 'gitlab' ? this.checkGitlabAuth(source.host, refresh) : this.checkAuth(undefined, refresh)
  }

  async listRepos(ghCliPath?: string): Promise<{ ok: boolean; repos: GithubRepoSummary[]; error?: string }> {
    const config = this.deps.cache.getGithubAutomationConfig()
    return listUserGithubRepos(ghCliPath ?? config.ghCliPath, this.deps.ghExecFn)
  }

  saveConfig(patch: Partial<GithubAutomationConfig>): GithubAutomationConfig {
    const prev = this.deps.cache.getGithubAutomationConfig()
    const next = this.deps.cache.saveGithubAutomationConfig(patch)
    if (next.ghCliPath !== prev.ghCliPath || next.glabCliPath !== prev.glabCliPath) this.cachedAuth.clear()
    if (prev.dispatchPaused && !next.dispatchPaused) {
      this.deps.onDispatchResumed?.()
    }
    this.deps.onUpdated?.()
    return next
  }

  async saveBinding(input: GithubTriggerBindingInput): Promise<GithubTriggerBinding> {
    const { signal } = this.lifecycle
    if (signal.aborted) throw new Error(stoppedMessage())
    // A username or trust setting on one host grants no authority on another.
    let existing: GithubTriggerBinding | null = null
    if (input.id) {
      existing = this.deps.cache.getGithubBinding(input.id)
      if (!existing) throw new Error(t('仓库绑定已被移除，请重新添加'))
      if (accountKey(existing) !== accountKey(input)) throw new Error(t('变更平台或实例时请新增绑定，重新设置白名单'))
    }
    const effectiveProjectId =
      input.projectId !== undefined ? input.projectId : (existing?.projectId ?? null)
    const boundProject = effectiveProjectId ? this.deps.cache.getProjectById(effectiveProjectId) : null
    if (!effectiveProjectId || !boundProject) {
      throw new Error(t('请绑定本地项目文件夹'))
    }
    const effectiveDeliveryMode = input.deliveryMode ?? existing?.deliveryMode ?? 'local_only'
    const enforcedCreateWorktree =
      effectiveDeliveryMode === 'push' || effectiveDeliveryMode === 'create_pr'
        ? true
        : input.createWorktree
    let allowedHumans = input.allowedHumans
    if (!input.id && (!allowedHumans || allowedHumans.length === 0)) {
      // A cached account is fine for display, but must not grant dispatch rights.
      const auth = await this.authFor(input, true)
      if (signal.aborted) throw new Error(stoppedMessage())
      if (auth.authenticated && auth.account) {
        allowedHumans = [auth.account]
      }
    }
    const saved = this.deps.cache.upsertGithubBinding({
      ...input,
      projectId: boundProject.id,
      projectName: boundProject.name,
      projectPath: boundProject.rootPath,
      ...(enforcedCreateWorktree !== undefined ? { createWorktree: enforcedCreateWorktree } : {}),
      ...(allowedHumans ? { allowedHumans } : {})
    })
    this.deps.onUpdated?.()
    return saved
  }

  deleteBinding(bindingId: string): void {
    this.deps.cache.deleteGithubBinding(bindingId)
    this.deps.onUpdated?.()
  }

  async getSnapshot(): Promise<GithubAutomationSnapshot> {
    const { signal } = this.lifecycle
    if (signal.aborted) throw new Error(stoppedMessage())
    const config = this.deps.cache.getGithubAutomationConfig()
    const bindings = this.deps.cache.listGithubBindings()
    const hosts = new Set(bindings.filter(b => b.provider === 'gitlab').map(b => normalizeGitlabHost(b.host)))
    const [authStatus, ...gitlabAuthStatuses] = await Promise.all([
      this.checkAuth(config.ghCliPath, false),
      ...Array.from(hosts, async host => ({ ...await this.checkGitlabAuth(host, false), host }))
    ])
    if (signal.aborted) throw new Error(stoppedMessage())
    const events = this.deps.cache.listGithubTriggerEvents(200)
    const tags = this.deps.cache.listTags()
    const outbox = this.deps.cache.listOutboxReviewItems()
    const projects = this.deps.cache.listProjects()
    const projectsByNameLower = new Map(
      projects
        .filter((p) => p.name.trim().length > 0)
        .map((p) => [p.name.trim().toLowerCase(), p])
    )
    const completedManualEventIds = this.deps.cache.listCompletedManualEventIds()
    const automations = this.deps.cache.listCalendarAutomations()
    const effectiveEvents = this.deps.cache.getEffectiveCalendarEvents()
    const eventById = new Map(effectiveEvents.map((e) => [e.eventId, e]))

    // Map calendar eventId -> originating trigger event (for quick source links in Execution tab)
    const triggerByCalEventId = new Map<string, GithubTriggerEvent>()
    for (const tev of events) {
      for (const calId of tev.calendarEventIds) {
        if (!triggerByCalEventId.has(calId)) {
          triggerByCalEventId.set(calId, tev)
        }
      }
    }

    const executions: GithubAutomationExecutionItem[] = []
    const seenEventIds = new Set<string>()
    let runningGlobal = this.deps.getBackgroundRunningCount?.() ?? 0
    let queuedGlobal = 0
    for (const auto of automations) {
      if (!isSubtaskClosed(auto)) {
        if (auto.status === 'preparing' || auto.status === 'running') runningGlobal += 1
        if (auto.status === 'queued') queuedGlobal += 1
      }
      const calEv = eventById.get(auto.eventId)
      if (!calEv) continue
      const resolvedProjectName = auto.projectName ?? calEv.projectName
      const matchedProject = auto.projectId
        ? null
        : resolvedProjectName?.trim()
          ? projectsByNameLower.get(resolvedProjectName.trim().toLowerCase()) ?? null
          : null
      // Exclude ordinary non-project calendar events that only store unrelated metadata.
      if (
        !auto.projectId &&
        !matchedProject &&
        !auto.autoCreateSession &&
        !auto.agentTool &&
        !auto.createdSessionId &&
        !auto.runState &&
        !triggerByCalEventId.has(auto.eventId)
      ) {
        continue
      }
      seenEventIds.add(auto.eventId)
      const trig = triggerByCalEventId.get(auto.eventId) ?? null
      const effectiveAutomation =
        completedManualEventIds.has(auto.eventId) && !isSubtaskClosed(auto)
          ? { ...auto, runState: 'completed' as const }
          : auto
      executions.push({
        eventId: auto.eventId,
        title: calEv.title,
        projectName: auto.projectName ?? calEv.projectName ?? matchedProject?.name ?? null,
        projectPath: auto.projectPath ?? matchedProject?.rootPath ?? null,
        tagId: auto.tagId ?? null,
        tagName: auto.tagName ?? null,
        startAt: calEv.startAt,
        endAt: calEv.endAt,
        automation:
          matchedProject && !effectiveAutomation.projectId
            ? {
                ...effectiveAutomation,
                projectId: matchedProject.id,
                projectName: effectiveAutomation.projectName ?? matchedProject.name,
                projectPath: effectiveAutomation.projectPath ?? matchedProject.rootPath
              }
            : effectiveAutomation,
        sourceTriggerEventId: trig?.id ?? null,
        sourceUrl: trig?.url ?? null,
        sourceProvider: trig?.provider ?? null,
        sourceKind: trig?.kind ?? null
      })
    }

    // Include manual calendar tasks matching a registered project even before an automation row exists.
    for (const calEv of effectiveEvents) {
      if (seenEventIds.has(calEv.eventId)) continue
      const projKey = calEv.projectName?.trim().toLowerCase()
      if (!projKey) continue
      const matchedProject = projectsByNameLower.get(projKey)
      if (!matchedProject) continue
      const isManuallyCompleted = completedManualEventIds.has(calEv.eventId)
      executions.push({
        eventId: calEv.eventId,
        title: calEv.title,
        projectName: matchedProject.name,
        projectPath: matchedProject.rootPath,
        tagId: null,
        tagName: null,
        startAt: calEv.startAt,
        endAt: calEv.endAt,
        automation: {
          eventId: calEv.eventId,
          projectId: matchedProject.id,
          projectName: matchedProject.name,
          projectPath: matchedProject.rootPath,
          sourceKind: 'manual',
          agentTool: null,
          agentModel: null,
          agentEffort: null,
          autoCreateSession: false,
          createWorktree: false,
          baseBranch: null,
          status: 'pending',
          runState: isManuallyCompleted ? 'completed' : null,
          updatedAt: calEv.startAt
        },
        sourceTriggerEventId: null,
        sourceUrl: null,
        sourceProvider: null,
        sourceKind: null
      })
    }

    executions.sort(
      (a, b) =>
        (b.automation.triggeredAt ?? b.startAt) - (a.automation.triggeredAt ?? a.startAt) ||
        b.startAt - a.startAt
    )

    const observingCount = this.deps.cache.countObservingGithubEvents()
    const pollTimes = bindings
      .map((b) => b.lastPollAt)
      .filter((t): t is number => typeof t === 'number' && t > 0)
    const lastPollAt = pollTimes.length > 0 ? Math.max(...pollTimes) : null

    return {
      config,
      authStatus,
      gitlabAuthStatuses,
      bindings,
      events,
      tags,
      executions,
      outbox,
      queue: {
        dispatchPaused: config.dispatchPaused,
        runningGlobal,
        queuedGlobal,
        maxGlobalRunning: config.maxGlobalRunning,
        maxPerRepoRunning: config.maxPerRepoRunning
      },
      observingCount,
      lastPollAt
    }
  }

  async pollNow(
    onlyBindingId?: string,
    onlyDue = false
  ): Promise<{ ok: boolean; newEvents: number; dispatched: number; errors: string[] }> {
    const { signal } = this.lifecycle
    if (signal.aborted) return { ok: false, newEvents: 0, dispatched: 0, errors: [stoppedMessage()] }
    if (this.pollInFlight) {
      return { ok: true, newEvents: 0, dispatched: 0, errors: [] }
    }
    this.pollInFlight = true
    let newEvents = 0
    let dispatched = 0
    const errors: string[] = []
    const stopped = () => ({ ok: false, newEvents, dispatched, errors: [...errors, stoppedMessage()] })

    try {
      const config = this.deps.cache.getGithubAutomationConfig()
      const nowMs = this.now()
      const allBindings = this.deps.cache.listGithubBindings()
      const targets = allBindings.filter((b) => {
        if (!b.enabled || b.trustMode !== 'auto' || (onlyDue && !config.enabled)) return false
        if (onlyBindingId) return b.id === onlyBindingId
        if (!onlyDue) return true
        const backoff = this.pollBackoff.get(b.id)
        if (backoff && nowMs < backoff.nextAttemptAt) return false
        if (b.lastPollAt == null) return true
        const intervalSec = b.pollIntervalSec && b.pollIntervalSec !== DEFAULT_BINDING_INTERVAL_SEC
          ? b.pollIntervalSec
          : config.pollIntervalSec
        return nowMs - b.lastPollAt >= intervalSec * 1000
      })

      if (targets.length === 0) return { ok: true, newEvents, dispatched, errors }

      // One account lookup per instance per poll. A signed-out host must not
      // prevent unrelated repositories from receiving events.
      const accounts = new Map<string, GithubAuthStatus>()
      nextBinding: for (const binding of targets) {
        const isCurrent = () => {
          const saved = this.deps.cache.getGithubBinding(binding.id)
          return !!saved && sameBindingSettings(saved, binding)
        }
        if (!isCurrent()) continue
        const key = accountKey(binding)
        const auth = accounts.get(key) ?? await this.authFor(binding, !onlyDue)
        if (signal.aborted) return stopped()
        accounts.set(key, auth)
        if (!isCurrent()) continue

        const reportError = (error: string) => {
          errors.push(`${repositoryLabel(binding)}: ${error}`)
          const prev = this.pollBackoff.get(binding.id)
          const failures = (prev?.failures ?? 0) + 1
          const delayMs = Math.min(15 * 60_000, 60_000 * Math.pow(2, Math.min(failures - 1, 4)))
          this.pollBackoff.set(binding.id, { failures, nextAttemptAt: nowMs + delayMs })
          this.deps.cache.updateGithubBindingPollState(binding.id, { lastError: error })
        }
        if (!auth.installed || !auth.authenticated) {
          reportError(auth.error || t('{0} CLI 未登录', providerName(binding)))
          continue
        }

        const options = { account: auth.account, nowMs }
        const res = binding.provider === 'gitlab'
          ? await pollGitlabBinding(binding, { ...options, glabCliPath: config.glabCliPath, execFn: this.deps.glabExecFn })
          : await pollGithubBinding(binding, { ...options, ghCliPath: config.ghCliPath, execFn: this.deps.ghExecFn })
        if (signal.aborted) return stopped()
        if (!isCurrent()) continue

        if (!res.ok) {
          reportError(res.error || t('拉取 {0} 事件失败', providerName(binding)))
          continue
        }

        const trackedPrNumbers = this.deps.cache.listTrackedPrNumbersForRepo(
          binding.repo,
          binding.provider ?? 'github'
        )
        const batchPrNumbers = new Set<number>()
        for (const ev of res.events) {
          if (ev.kind === 'pull_request') {
            const match = /[#!](?<num>\d+)$/.exec(ev.threadId)
            const num = Number(match?.groups?.num)
            if (Number.isSafeInteger(num) && num > 0) batchPrNumbers.add(num)
          }
        }
        const admissionOpts: HardAdmissionOptions = {
          selfLogin: auth.account,
          trackedPrNumbers,
          batchPrNumbers
        }

        for (const group of groupByTicket(res.events)) {
          // Polling can take time. Respect pauses and edits made in the meantime.
          const latestConfig = this.deps.cache.getGithubAutomationConfig()
          const { count, events } = this.receiveTicket(group, binding, latestConfig, admissionOpts)
          newEvents += count
          if (events.length > 0) {
            const result = await this.dispatch({ events, binding, config: latestConfig })
            if (signal.aborted) return stopped()
            if (result.ok) {
              if (result.action !== 'ignored' && result.action !== 'parked_busy') dispatched += 1
            } else {
              errors.push(`${repositoryLabel(binding)}: ${result.error}`)
            }
            if (!isCurrent()) continue nextBinding
          }
        }

        // Only advance after all events are durable, including failed ones available for retry.
        this.pollBackoff.delete(binding.id)
        this.deps.cache.updateGithubBindingPollState(binding.id, {
          lastPollAt: nowMs,
          lastCiStateJson: res.nextCiStateJson,
          lastError: null
        })
      }

      this.deps.onUpdated?.()
      return { ok: errors.length === 0, newEvents, dispatched, errors }
    } finally {
      this.pollInFlight = false
    }
  }

  /** One transaction per ticket. The cursor can safely replay any completed group. */
  private receiveTicket(
    group: RawGithubPolledEvent[],
    binding: GithubTriggerBinding,
    config: GithubAutomationConfig,
    admissionOpts?: HardAdmissionOptions
  ) {
    const { cache } = this.deps
    return cache.runInTransaction(() => {
      let count = 0
      const candidates: GithubTriggerEvent[] = []
      for (const raw of group) {
        const gate = evaluateHardAdmission(binding, raw, admissionOpts)
        const paused = gate.action === 'dispatch' && (config.dispatchPaused || !config.enabled)
        const admitted = gate.action === 'dispatch' && !paused
        const ignored = gate.action === 'ignore'
        const { inserted, event } = cache.insertGithubTriggerEventIfNew({
          ...raw, bindingId: binding.id, repo: binding.repo, provider: binding.provider, host: binding.host,
          status: ignored ? 'ignored' : 'observing',
          decisionOutcome: ignored ? 'ignore' : 'observe',
          decisionReason: paused ? t('全局派发已暂停') : gate.reason
        })
        if (!inserted) continue
        count++
        if (admitted) candidates.push(event)
      }

      if (candidates.length === 0) return { count, events: [] as GithubTriggerEvent[] }
      const conflict = this.conflict(candidates[0])
      if (conflict) {
        const openTask = ticketTask(cache, candidates[0], binding)
        for (const candidate of candidates) {
          cache.updateGithubTriggerEvent(candidate.id, {
            decisionReason: conflict.error,
            ...(openTask ? { calendarEventIds: [openTask.eventId] } : {})
          })
        }
        return { count, events: [] as GithubTriggerEvent[] }
      }

      const events = candidates.map((candidate) =>
        cache.updateGithubTriggerEvent(candidate.id, {
          status: 'evaluating',
          decisionOutcome: null,
          decisionReason: t('正在执行 0-Token 确定性路由...')
        })!
      )
      return { count, events }
    })
  }

  private conflict(event: GithubTriggerEvent): { error: string } | null {
    if (this.dispatching.has(ticketKey(event))) {
      return { error: t('同一工单正在评估，请等待结果后再处理这条补充消息。') }
    }
    return evaluatingConflict(this.deps.cache, event)
  }

  private isParkedComment(event: GithubTriggerEvent): boolean {
    return (
      (event.kind === 'comment' || event.kind === 'review_comment') &&
      event.status === 'observing' &&
      event.calendarEventIds.length > 0
    )
  }

  private async dispatch(
    input: DeterministicDispatchBatchInput,
    preserveObserving = false
  ): Promise<DeterministicDispatchResult> {
    const primary = input.events[0]
    if (!primary) return { ok: true, action: 'ignored', calendarEventIds: [] }
    const { signal } = this.lifecycle
    const key = ticketKey(primary)
    this.dispatching.add(key)
    let error: string
    try {
      this.deps.onUpdated?.()
      if (signal.aborted) {
        return { ok: false, action: 'ignored', calendarEventIds: [], error: stoppedMessage() }
      }
      const result = await this.deps.dispatchTriggerBatch(input)
      if (signal.aborted) {
        return { ok: false, action: 'ignored', calendarEventIds: [], error: stoppedMessage() }
      }
      if (result.calendarMutated === true) {
        this.deps.onCalendarMutated?.()
      }
      if (result.ok || result.action === 'parked_busy') return result
      error = result.error || t('确定性路由处理失败')
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
    } finally {
      this.dispatching.delete(key)
    }
    if (!signal.aborted) {
      for (const ev of input.events) {
        recordDispatchFailure(this.deps.cache, ev.id, error, { preserveObserving })
      }
    }
    return { ok: false, action: 'ignored', calendarEventIds: [], error }
  }

  private guardEvent(eventId: string, confirmInterrupted = false): GithubTriggerEvent {
    const event = this.deps.cache.getGithubTriggerEvent(eventId)
    if (!event) throw new Error(t('未找到该触发事件'))
    if (event.mergedIntoEventId || event.status === 'merged') {
      throw new Error(t('该消息已合并，请在主事件上操作'))
    }
    if (this.dispatching.has(ticketKey(event)) || event.status === 'evaluating') {
      throw new Error(t('该事件正在评估，请勿重复操作'))
    }
    if (
      event.status === 'scheduled' ||
      event.decisionOutcome === 'accept' ||
      (event.calendarEventIds.length > 0 && !this.isParkedComment(event))
    ) {
      throw new Error(t('该事件已有日程，请勿重复送交'))
    }
    if (event.status === 'interrupted' && confirmInterrupted !== true) {
      throw new Error(t('上次评估中断，请核对日程和执行记录后确认是否重新送交'))
    }
    return event
  }

  async dispatchEventToChat(
    eventId: string, confirmInterrupted = false
  ): Promise<{ ok: boolean; error?: string; dispatchedEventIds?: string[] }> {
    const { signal } = this.lifecycle
    if (signal.aborted) return { ok: false, error: stoppedMessage() }
    const { cache } = this.deps
    try {
      const claim = cache.runInTransaction(() => {
        const ev = this.guardEvent(eventId, confirmInterrupted)
        const binding = cache.getGithubBinding(ev.bindingId)
        if (!binding || !sameRepository(binding, ev)) {
          throw new Error(t('未找到对应的仓库绑定配置'))
        }
        const parked = this.isParkedComment(ev)
        const batch = parked
          ? cache
              .listGithubThreadEvents(ev.threadId)
              .filter(
                (item) =>
                  item.bindingId === ev.bindingId &&
                  this.isParkedComment(item) &&
                  item.calendarEventIds.some((id) => ev.calendarEventIds.includes(id))
              )
              .sort((a, b) => a.eventAt - b.eventAt || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
          : [ev]
        const candidates = batch.length > 0 ? batch : [ev]
        for (const item of candidates) {
          const gate = evaluateHardAdmission(binding, item, { manual: true })
          if (gate.action === 'ignore') throw new Error(gate.reason)
        }
        const conflict = this.conflict(ev)
        if (conflict) {
          return { blocked: conflict }
        }
        const events = candidates.map((item) =>
          cache.updateGithubTriggerEvent(item.id, {
            status: 'evaluating',
            decisionOutcome: null,
            decisionReason: t('人工确认触发确定性路由...')
          })!
        )
        return {
          events,
          binding,
          config: cache.getGithubAutomationConfig(),
          manual: true,
          preserveObserving: parked
        }
      })
      if (claim.blocked) return { ok: false, ...claim.blocked }
      const result = await this.dispatch(claim, claim.preserveObserving)
      if (!signal.aborted) this.deps.onUpdated?.()
      return result.ok
        ? { ok: true, dispatchedEventIds: claim.events.map((e) => e.id) }
        : { ok: false, error: result.error }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  ignoreEvent(eventId: string, reason = t('人工标记忽略')): { ok: boolean } {
    if (this.lifecycle.signal.aborted) throw new Error(stoppedMessage())
    this.deps.cache.runInTransaction(() => {
      this.guardEvent(eventId)
      this.deps.cache.updateGithubTriggerEvent(eventId, {
        status: 'ignored',
        decisionOutcome: 'ignore',
        decisionReason: reason
      })
    })
    this.deps.onUpdated?.()
    return { ok: true }
  }
}
