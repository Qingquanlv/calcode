import { t } from '../../shared/i18n'
import { TOOL_LABELS } from '../../shared/agents'
import { isSubtaskClosed } from '../../shared/calendar-events'
import { outboxTarget } from '../../shared/outbox-policy'
import type {
  CalendarEventAutomation,
  GithubTriggerBinding,
  ProjectDeliveryMode,
  ProjectRemoteInfo,
  RepositoryProvider,
  SubtaskDeliverySnapshot,
  SubtaskPublishActionInput,
  SubtaskPublishActionResult,
  SubtaskRunState
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import {
  extractCliFailureDetail,
  parseWorkerReport,
  type FirstTurnOutcome
} from './agent-launcher-service'
import { buildOutboxId, type AutomationOutboxService } from './automation-outbox-service'
import { findSubtaskBinding } from './github-ticket'
import type { GhExecFn } from './github-trigger-source'
import {
  commitAndPushWorktree,
  createRemotePr,
  getWorktreeSummary,
  inspectRemotePrByBranch,
  resolveProjectRemoteSource,
  type RemotePrFact,
  type WorktreeSummary
} from './project-git-service'
import type { WorkTaskService } from './work-task-service'

export type DeliveryTurnOrigin = 'automation' | 'manual_chat'

export interface TaskDeliveryVerifierDeps {
  cache: AppCacheDb
  workTaskService: WorkTaskService
  outboxService?: AutomationOutboxService
  inspectRemotePr?: typeof inspectRemotePrByBranch
  resolveRemoteSource?: (dirPath: string, workerId?: string | null) => Promise<ProjectRemoteInfo | null>
  getWorktreeSummary?: (
    worktreePath: string,
    baseBranch?: string | null,
    workerId?: string | null
  ) => Promise<WorktreeSummary>
  commitAndPush?: (input: {
    worktreePath: string
    branchName?: string | null
    message: string
    workerId?: string | null
  }) => Promise<{ ok: boolean; committed: boolean; pushed: boolean; branch: string | null; error?: string }>
  createPr?: typeof createRemotePr
  ghExecFn?: GhExecFn
  glabExecFn?: GhExecFn
  onAutomationUpdated?: (automation: CalendarEventAutomation) => void
  sendNotification?: (payload: { title: string; body: string }) => void
  now?: () => number
}

function extractIssueNumber(sourceRef?: string | null): number | null {
  if (!sourceRef) return null
  const match = /#(\d+)$/.exec(sourceRef.trim())
  const num = Number(match?.[1])
  return Number.isSafeInteger(num) && num > 0 ? num : null
}

/**
 * Deterministic Post-Run Delivery Pipeline:
 * - Zero hidden retries, zero remote CI auto-heal, zero background PR-merge auto-close
 * - On automated turn exit:
 *     1. Fail fast if Worker exited non-zero / timed out or left zero Worktree changes
 *     2. Execute subtask `deliveryMode` (`local_only` | `push` | `create_pr`), stopping at PR creation
 * - Interactive manual chat turns (`origin === 'manual_chat'`) never auto-push or auto-create PRs
 * - Tasks & subtasks are always closed explicitly by the user
 */
export class TaskDeliveryVerifier {
  private readonly deps: TaskDeliveryVerifierDeps
  private readonly deliveringEventIds = new Set<string>()
  private stopped = false

  constructor(deps: TaskDeliveryVerifierDeps) {
    this.deps = deps
  }

  isDelivering(eventId: string): boolean {
    return this.deliveringEventIds.has(eventId)
  }

  /** Kept for lifecycle symmetry; background remote PR polling is intentionally disabled. */
  start(): void {
    this.stopped = false
  }

  stop(): void {
    this.stopped = true
  }

  private resolveReplyTarget(
    automation: CalendarEventAutomation,
    binding: GithubTriggerBinding | null
  ): { targetKind: 'issue_comment' | 'pr_comment'; targetNumber: number } | null {
    if (!binding || !binding.enabled) return null
    if (automation.sourceKind === 'manual' && !automation.sourceRef) return null
    if (automation.sourceRef) {
      const match = /([#!])(\d+)$/.exec(automation.sourceRef.trim())
      if (match) {
        const num = Number(match[2])
        if (Number.isSafeInteger(num) && num > 0) {
          const isPr = match[1] === '!' || Boolean(automation.sourceUrl?.includes('/pull/'))
          return { targetKind: isPr ? 'pr_comment' : 'issue_comment', targetNumber: num }
        }
      }
    }
    if (automation.prNumber && automation.prNumber > 0) {
      return { targetKind: 'pr_comment', targetNumber: automation.prNumber }
    }
    return null
  }

  private enqueueOutboxNotification(
    automation: CalendarEventAutomation,
    binding: GithubTriggerBinding | null,
    purpose: 'attention' | 'result',
    idSuffix: Array<string | number>,
    body: string
  ): void {
    if (!this.deps.outboxService || !binding) return
    const target = this.resolveReplyTarget(automation, binding)
    if (!target) return
    const existingForSubtask = this.deps.cache.listOutboxItems({
      calendarEventId: automation.eventId,
      limit: 50
    })
    const cleanBody = body.trim()
    const { ticketKey } = outboxTarget(binding, target.targetNumber, target.targetKind)
    if (
      existingForSubtask.some(
        (item) =>
          item.purpose === purpose &&
          item.ticketKey === ticketKey &&
          item.status !== 'withdrawn' &&
          item.body.trim() === cleanBody
      )
    ) {
      return
    }
    this.deps.outboxService.enqueueReply({
      binding,
      id: buildOutboxId(purpose, [automation.eventId, ...idSuffix]),
      calendarEventId: automation.eventId,
      targetKind: target.targetKind,
      targetNumber: target.targetNumber,
      purpose,
      body
    })
  }

  private async resolveRemoteTarget(
    automation: CalendarEventAutomation,
    binding: GithubTriggerBinding | null
  ): Promise<{ provider: RepositoryProvider; host?: string; repo: string; defaultBranch: string } | null> {
    if (binding) {
      return {
        provider: binding.provider ?? 'github',
        host: binding.host,
        repo: binding.repo,
        defaultBranch: binding.defaultBranch || 'main'
      }
    }
    if (automation.prRepo) {
      return {
        provider: automation.prProvider ?? 'github',
        repo: automation.prRepo,
        defaultBranch: automation.baseBranch || 'main'
      }
    }
    const workDir = automation.worktreePath || automation.projectPath || ''
    if (!workDir) return null
    const project = automation.projectId ? this.deps.cache.getProjectById(automation.projectId) : null
    const effectiveWorkerId = automation.workerId ?? project?.workerId ?? null
    const resolveRemote = this.deps.resolveRemoteSource ?? resolveProjectRemoteSource
    const parsed: ProjectRemoteInfo | null = await resolveRemote(workDir, effectiveWorkerId)
    if (!parsed) return null
    return {
      provider: parsed.provider,
      host: parsed.host,
      repo: parsed.repo,
      defaultBranch: automation.baseBranch || 'main'
    }
  }

  private async readRemotePr(
    automation: CalendarEventAutomation,
    binding: GithubTriggerBinding | null
  ): Promise<RemotePrFact | null> {
    const target = await this.resolveRemoteTarget(automation, binding)
    if (!target) return null
    if (!automation.prNumber && !automation.worktreeBranch) return null

    const config = this.deps.cache.getGithubAutomationConfig()
    const inspect = this.deps.inspectRemotePr ?? inspectRemotePrByBranch
    return inspect({
      provider: target.provider,
      host: target.host,
      repo: target.repo,
      branchName: automation.worktreeBranch,
      prNumber: automation.prNumber,
      ghCliPath: config.ghCliPath,
      glabCliPath: config.glabCliPath,
      execFn: target.provider === 'gitlab' ? this.deps.glabExecFn : this.deps.ghExecFn
    })
  }

  private async formatWorkerFailureMessage(
    automation: CalendarEventAutomation,
    binding: GithubTriggerBinding | null,
    outcome: FirstTurnOutcome
  ): Promise<string> {
    if (outcome.timeoutReason) {
      const baseMsg =
        outcome.timeoutReason === 'idle'
          ? t('智能体超过 10 分钟无输出已超时中断')
          : t('智能体已达 45 分钟最大执行时长上限并中断')
      if (automation.worktreePath) {
        const project = automation.projectId ? this.deps.cache.getProjectById(automation.projectId) : null
        const effectiveWorkerId = automation.workerId ?? project?.workerId ?? null
        const inspectWt = this.deps.getWorktreeSummary ?? getWorktreeSummary
        const wt = await inspectWt(
          automation.worktreePath,
          automation.baseBranch ?? binding?.defaultBranch,
          effectiveWorkerId
        )
        if (wt.exists && wt.aheadCount > 0) {
          return t('{0}；当前 Worktree 已有 {1} 个本地提交，可在交付栏一键推送并创建 PR', baseMsg, wt.aheadCount)
        }
        if (wt.exists && wt.dirtyFiles > 0) {
          return t('{0}；当前 Worktree 保留了 {1} 处未提交改动，可继续续聊或人工接管', baseMsg, wt.dirtyFiles)
        }
      }
      return baseMsg
    }

    const detail = extractCliFailureDetail(outcome.stderrTail ?? '', outcome.stdoutTail ?? '')
    if (detail?.isAuthError) {
      const toolLabel = automation.agentTool ? TOOL_LABELS[automation.agentTool] : 'CLI'
      return t('{0} 登录态已失效或认证失败，请在终端重新登录后重试（{1}）', toolLabel, detail.summary)
    }
    if (detail?.summary) {
      return t('智能体执行异常退出 (exit {0})：{1}', outcome.exitCode ?? outcome.signal ?? '—', detail.summary)
    }
    if (outcome.signal && (outcome.exitCode === null || outcome.exitCode === undefined)) {
      return t('智能体进程被信号中断 ({0})', outcome.signal)
    }
    return t('智能体执行异常退出 (exit {0})', outcome.exitCode ?? '—')
  }

  private commitRunState(
    eventId: string,
    nextState: SubtaskRunState,
    lastError: string | null
  ): CalendarEventAutomation | null {
    const { cache } = this.deps
    const latest = cache.getCalendarAutomation(eventId)
    if (!latest || isSubtaskClosed(latest) || latest.runState === 'stopping') return latest
    const updated = cache.updateCalendarAutomationRuntime(eventId, {
      runState: nextState,
      lastError
    })
    if (updated) this.deps.onAutomationUpdated?.(updated)
    return updated
  }

  /**
   * Called right after a Worker turn exits:
   * - Finalizes `stopping` -> `cancelled` cleanly
   * - For `manual_chat` interactive turns, updates runState without running auto push/PR
   * - For `automation` turns, executes deterministic Hook 3 (verify) -> Hook 4 (delivery), fail-fast on any error
   */
  async verifySubtaskAfterTurn(
    eventId: string,
    outcome?: FirstTurnOutcome,
    opts?: { origin?: DeliveryTurnOrigin }
  ): Promise<CalendarEventAutomation | null> {
    if (this.stopped) return null
    const { cache } = this.deps
    let automation = cache.getCalendarAutomation(eventId)
    if (!automation || isSubtaskClosed(automation)) return automation

    if (automation.runState === 'stopping') {
      const nowMs = this.deps.now ? this.deps.now() : Date.now()
      const finalized = cache.updateCalendarAutomationRuntime(eventId, {
        ...(automation.status === 'running' || automation.status === 'preparing' || automation.status === 'queued'
          ? { status: automation.createdSessionId ? 'created' : 'pending' }
          : {}),
        runState: 'cancelled',
        autoCreateSession: false,
        closedReason: automation.closedReason ?? 'stopped',
        closedAt: automation.closedAt ?? nowMs,
        lastError: null
      })
      if (finalized) this.deps.onAutomationUpdated?.(finalized)
      return finalized
    }

    const report = outcome?.stdoutTail && !outcome.resultError ? parseWorkerReport(outcome.stdoutTail) : null
    if (outcome || report) {
      automation =
        cache.updateCalendarAutomationRuntime(eventId, {
          ...(outcome ? { exitCode: outcome.exitCode } : {}),
          ...(report?.summary ? { workerSummary: report.summary } : {})
        }) ?? automation
    }

    const binding = findSubtaskBinding(cache, automation)
    const turnOrigin: DeliveryTurnOrigin = opts?.origin ?? 'automation'
    const failedExit = Boolean(
      outcome &&
        (outcome.timeoutReason ||
          (outcome.exitCode !== null && outcome.exitCode !== undefined && outcome.exitCode !== 0) ||
          outcome.signal)
    )

    if (failedExit && outcome) {
      const message = await this.formatWorkerFailureMessage(automation, binding, outcome)
      return this.commitRunState(eventId, 'failed', message)
    }
    if (outcome?.resultError) {
      return this.commitRunState(eventId, 'failed', outcome.resultError)
    }

    // A successful process exit cannot override an explicit failure or a review request.
    if (report && (report.status !== 'ready' || report.verifyPassed === false || report.needsHumanReason)) {
      const state = report.status === 'ready'
        ? (report.verifyPassed === false ? 'failed' : 'waiting_human')
        : report.status
      const reason = report.needsHumanReason || report.summary || t('执行报告未通过验收，请人工核查')
      return this.commitRunState(eventId, state, state === 'in_review' ? null : reason)
    }

    // Interactive manual chat turns in SessionDetailDrawer never auto-push or auto-create PRs.
    if (turnOrigin === 'manual_chat') {
      const targetState: SubtaskRunState = automation.prNumber ? 'in_review' : 'ready'
      return this.commitRunState(eventId, targetState, null)
    }

    if (!outcome) return automation

    // Inspect local or remote Worktree facts before running Hook 3 / Hook 4
    const project = automation.projectId ? cache.getProjectById(automation.projectId) : null
    const effectiveWorkerId = automation.workerId ?? project?.workerId ?? null
    const workDir = automation.worktreePath || project?.rootPath || automation.projectPath || ''
    if (workDir) {
      const inspectWt = this.deps.getWorktreeSummary ?? getWorktreeSummary
      const wt = await inspectWt(
        workDir,
        automation.baseBranch ?? binding?.defaultBranch,
        effectiveWorkerId
      ).catch(() => null)
      // A completed probe belongs to the run that started it. Never publish or
      // approve an earlier result over a failure, cancellation, or a newer run.
      if (this.stopped || cache.isClosed) return null
      const current = cache.getCalendarAutomation(eventId)
      if (!current || current.updatedAt !== automation.updatedAt || current.runState !== automation.runState ||
          current.activeRunId !== automation.activeRunId || current.createdSessionId !== automation.createdSessionId ||
          current.status !== automation.status || isSubtaskClosed(current)) return current
      if (!wt?.exists) return this.commitRunState(eventId, 'waiting_human', t('无法检查工作目录，请人工核查交付结果'))
      if (wt.aheadCount === 0 && wt.dirtyFiles === 0) {
        return this.commitRunState(
          eventId,
          'waiting_human',
          t('智能体已正常退出，但 Worktree 无新提交或文件改动，请人工核查会话输出')
        )
      }
    }

    // Post-run delivery action bound to this subtask (fallback to binding / project for legacy rows)
    const deliveryMode: ProjectDeliveryMode =
      automation.deliveryMode ?? binding?.deliveryMode ?? project?.deliveryMode ?? 'local_only'
    if (deliveryMode === 'local_only') {
      const committed = this.commitRunState(eventId, automation.prNumber ? 'in_review' : 'ready', null)
      return cache.getCalendarAutomation(eventId) ?? committed
    }

    const finalizeStoppingIfRequested = (): CalendarEventAutomation | null => {
      const latest = cache.getCalendarAutomation(eventId)
      if (!latest || latest.runState !== 'stopping') return null
      const nowMs = this.deps.now ? this.deps.now() : Date.now()
      const finalized = cache.updateCalendarAutomationRuntime(eventId, {
        ...(latest.status === 'running' || latest.status === 'preparing' || latest.status === 'queued'
          ? { status: latest.createdSessionId ? 'created' : 'pending' }
          : {}),
        runState: 'cancelled',
        autoCreateSession: false,
        closedReason: latest.closedReason ?? 'stopped',
        closedAt: latest.closedAt ?? nowMs,
        lastError: null
      })
      if (finalized) this.deps.onAutomationUpdated?.(finalized)
      return finalized ?? latest
    }

    const shouldPushOnly = deliveryMode === 'push' || Boolean(automation.prNumber)
    this.deliveringEventIds.add(eventId)
    try {
      if (shouldPushOnly) {
        const pushing = cache.updateCalendarAutomationRuntime(eventId, {
          runState: 'running',
          lastError: t('正在提交并推送分支…')
        })
        if (pushing) this.deps.onAutomationUpdated?.(pushing)

        const pushRes = await this.executePublishAction({
          eventId,
          action: 'commit_and_push'
        })
        const stoppedAfterPush = finalizeStoppingIfRequested()
        if (stoppedAfterPush) return stoppedAfterPush
        if (!pushRes.ok) {
          return this.commitRunState(
            eventId,
            'waiting_human',
            t('自动推送分支失败：{0}', pushRes.error || t('操作失败'))
          )
        }
      } else {
        // deliveryMode === 'create_pr' and no PR yet
        const creating = cache.updateCalendarAutomationRuntime(eventId, {
          runState: 'running',
          lastError: t('正在推送并创建 PR/MR…')
        })
        if (creating) this.deps.onAutomationUpdated?.(creating)

        const prRes = await this.executePublishAction({
          eventId,
          action: 'create_pr',
          prBody: report?.summary || undefined
        })
        const stoppedAfterPr = finalizeStoppingIfRequested()
        if (stoppedAfterPr) return stoppedAfterPr
        if (!prRes.ok) {
          return this.commitRunState(
            eventId,
            'waiting_human',
            t('自动创建 PR/MR 失败：{0}', prRes.error || t('操作失败'))
          )
        }
        const updatedAuto = prRes.automation ?? cache.getCalendarAutomation(eventId)
        if (prRes.prNumber && !prRes.existed) {
          this.deps.sendNotification?.({
            title: t('已自动创建 PR #{0}', prRes.prNumber),
            body: prRes.prUrl || t('已提交改动并创建远端 PR/MR，等待人工确认关闭任务')
          })
        }
        return updatedAuto
      }
    } catch (err) {
      const stoppedOnErr = finalizeStoppingIfRequested()
      if (stoppedOnErr) return stoppedOnErr
      const msg = err instanceof Error ? err.message : t('操作失败')
      return this.commitRunState(
        eventId,
        'waiting_human',
        shouldPushOnly ? t('自动推送分支失败：{0}', msg) : t('自动创建 PR/MR 失败：{0}', msg)
      )
    } finally {
      this.deliveringEventIds.delete(eventId)
    }

    const committed = this.commitRunState(eventId, automation.prNumber ? 'in_review' : 'ready', null)
    return cache.getCalendarAutomation(eventId) ?? committed
  }

  /**
   * Manual read-only refresh of remote PR/CI display facts.
   * Never auto-closes tasks on PR merge and never auto-wakes Workers on remote CI failures.
   */
  async reconcileSubtaskDelivery(eventId: string): Promise<CalendarEventAutomation | null> {
    const { cache } = this.deps
    const automation = cache.getCalendarAutomation(eventId)
    if (!automation) return null

    const binding = findSubtaskBinding(cache, automation)
    const target = await this.resolveRemoteTarget(automation, binding)
    const pr = await this.readRemotePr(automation, binding)
    if (!pr?.found) return automation

    const updated = cache.updateCalendarAutomationRuntime(eventId, {
      prProvider: target?.provider ?? automation.prProvider ?? 'github',
      prRepo: target?.repo ?? automation.prRepo ?? null,
      prNumber: pr.number,
      prUrl: pr.url ?? automation.prUrl ?? null,
      prState: pr.state,
      prCiStatus: pr.ciStatus ?? automation.prCiStatus ?? null
    })
    if (updated) this.deps.onAutomationUpdated?.(updated)
    return updated ?? automation
  }

  /** 0-Token delivery inspection for UI Delivery Bar & Main Chat `publish_automation_task`. */
  async inspectDelivery(eventId: string): Promise<SubtaskDeliverySnapshot | null> {
    const automation = this.deps.cache.getCalendarAutomation(eventId)
    if (!automation) return null
    const project = automation.projectId ? this.deps.cache.getProjectById(automation.projectId) : null
    const effectiveWorkerId = automation.workerId ?? project?.workerId ?? null
    const binding = findSubtaskBinding(this.deps.cache, automation)
    const workDir = automation.worktreePath || project?.rootPath || automation.projectPath || ''
    const inspectWt = this.deps.getWorktreeSummary ?? getWorktreeSummary
    const worktree = workDir ? await inspectWt(workDir, automation.baseBranch, effectiveWorkerId) : null
    const resolveRemote = this.deps.resolveRemoteSource ?? resolveProjectRemoteSource
    const remoteSource = !binding && workDir ? await resolveRemote(workDir, effectiveWorkerId) : null
    const pr = await this.readRemotePr(automation, binding)
    const isRunning = await this.deps.workTaskService.isSubtaskRunning(automation)

    return {
      eventId: automation.eventId,
      automation,
      isRunning,
      deliveryMode: automation.deliveryMode ?? binding?.deliveryMode ?? project?.deliveryMode ?? 'local_only',
      remoteSource,
      worktree: worktree
        ? {
            exists: worktree.exists,
            path: workDir,
            branch: worktree.branch,
            headSha: worktree.headSha,
            dirtyFiles: worktree.dirtyFiles,
            aheadCount: worktree.aheadCount,
            behindCount: worktree.behindCount
          }
        : null,
      pr: pr?.found
        ? {
            provider: automation.prProvider ?? binding?.provider ?? remoteSource?.provider ?? 'github',
            repo: automation.prRepo ?? binding?.repo ?? remoteSource?.repo ?? '',
            number: pr.number!,
            url: pr.url,
            state: pr.state!,
            headSha: pr.headSha,
            ciStatus: pr.ciStatus,
            failedChecks: pr.failedChecks
          }
        : null,
      repoBinding: binding
        ? {
            id: binding.id,
            provider: binding.provider ?? 'github',
            repo: binding.repo,
            defaultBranch: binding.defaultBranch
          }
        : null
    }
  }

  /** Explicit delivery actions callable from UI Delivery Bar or Main Chat `publish_automation_task`. */
  async executePublishAction(input: SubtaskPublishActionInput): Promise<SubtaskPublishActionResult> {
    const { cache } = this.deps
    const automation = cache.getCalendarAutomation(input.eventId)
    if (!automation) {
      return { ok: false, error: t('未找到对应的任务记录') }
    }
    const project = automation.projectId ? cache.getProjectById(automation.projectId) : null
    const effectiveWorkerId = automation.workerId ?? project?.workerId ?? null
    const workDir = automation.worktreePath || project?.rootPath || automation.projectPath || ''
    const binding = findSubtaskBinding(cache, automation)

    if (input.action === 'verify_delivery') {
      const updated = await this.reconcileSubtaskDelivery(input.eventId)
      const snapshot = await this.inspectDelivery(input.eventId)
      return { ok: true, automation: updated, snapshot }
    }

    if (input.action === 'commit_and_push') {
      if (!automation.worktreePath) {
        return {
          ok: false,
          error: t('该任务未启用独立 Worktree，禁止直接在主仓库目录执行自动推送或创建 PR')
        }
      }
      const pushFn = this.deps.commitAndPush ?? commitAndPushWorktree
      const ev = cache.getEffectiveCalendarEvent(input.eventId)
      const msg = input.commitMessage?.trim() || `${ev?.title || automation.tagName || automation.worktreeBranch || 'deliver task'}`
      const res = await pushFn({
        worktreePath: automation.worktreePath,
        branchName: automation.worktreeBranch,
        message: msg,
        workerId: effectiveWorkerId
      })
      return { ok: res.ok, branch: res.branch, committed: res.committed, pushed: res.pushed, error: res.error }
    }

    if (input.action === 'create_pr') {
      if (!automation.worktreePath) {
        return {
          ok: false,
          error: t('该任务未启用独立 Worktree，禁止直接在主仓库目录执行自动推送或创建 PR')
        }
      }
      const remoteTarget = await this.resolveRemoteTarget(automation, binding)
      if (!remoteTarget) {
        return { ok: false, error: t('未识别到 GitHub/GitLab 远端仓库，无法创建 PR/MR') }
      }
      const inspectWt = this.deps.getWorktreeSummary ?? getWorktreeSummary
      const wt = await inspectWt(
        automation.worktreePath,
        automation.baseBranch ?? remoteTarget.defaultBranch,
        effectiveWorkerId
      )
      const branchName = automation.worktreeBranch || wt.branch
      if (!branchName) {
        return { ok: false, error: t('无法确定当前 Git 分支') }
      }
      if (wt.dirtyFiles > 0 || wt.aheadCount > 0) {
        const pushFn = this.deps.commitAndPush ?? commitAndPushWorktree
        const ev = cache.getEffectiveCalendarEvent(input.eventId)
        const pushRes = await pushFn({
          worktreePath: automation.worktreePath,
          branchName,
          message: input.commitMessage?.trim() || `${ev?.title || automation.tagName || branchName}`,
          workerId: effectiveWorkerId
        })
        if (!pushRes.ok) {
          return { ok: false, error: pushRes.error }
        }
      }

      if (automation.prNumber && automation.prUrl && automation.prState === 'open') {
        const updated = cache.updateCalendarAutomationRuntime(input.eventId, {
          runState: 'in_review',
          lastError: null
        })
        if (updated) this.deps.onAutomationUpdated?.(updated)
        return {
          ok: true,
          automation: updated ?? automation,
          prNumber: automation.prNumber,
          prUrl: automation.prUrl,
          existed: true
        }
      }

      const ev = cache.getEffectiveCalendarEvent(input.eventId)
      const issueNum = extractIssueNumber(automation.sourceRef)
      const prTitle = input.prTitle?.trim() || ev?.title || automation.tagName || branchName
      const baseBody = input.prBody?.trim() || automation.workerSummary || ev?.notes || ''
      const prBody =
        issueNum && !new RegExp(`(?:closes|fixes|resolves)\\s+#${issueNum}\\b`, 'i').test(baseBody)
          ? `${baseBody ? `${baseBody}\n\n` : ''}Closes #${issueNum}`
          : baseBody

      const beforeCreatePr = cache.getCalendarAutomation(input.eventId)
      if (beforeCreatePr && (isSubtaskClosed(beforeCreatePr) || beforeCreatePr.runState === 'stopping')) {
        return { ok: false, error: t('该任务正在停止中，请等待停止确认后再操作') }
      }

      const config = cache.getGithubAutomationConfig()
      const createPrFn = this.deps.createPr ?? createRemotePr
      const created = await createPrFn({
        provider: remoteTarget.provider,
        host: remoteTarget.host,
        repo: remoteTarget.repo,
        cwd: workDir,
        branchName,
        baseBranch: automation.baseBranch || remoteTarget.defaultBranch || 'main',
        title: prTitle,
        body: prBody,
        ghCliPath: config.ghCliPath,
        glabCliPath: config.glabCliPath,
        execFn: remoteTarget.provider === 'gitlab' ? this.deps.glabExecFn : this.deps.ghExecFn
      })
      if (!created.ok) {
        return { ok: false, error: created.error }
      }
      const latestAfterPr = cache.getCalendarAutomation(input.eventId)
      const stoppedDuringPr = Boolean(
        latestAfterPr && (isSubtaskClosed(latestAfterPr) || latestAfterPr.runState === 'stopping')
      )
      const updated = cache.updateCalendarAutomationRuntime(input.eventId, {
        prProvider: remoteTarget.provider,
        prRepo: remoteTarget.repo,
        prNumber: created.number,
        prUrl: created.url,
        prState: 'open',
        ...(stoppedDuringPr ? {} : { runState: 'in_review', lastError: null })
      })
      if (updated) this.deps.onAutomationUpdated?.(updated)
      if (created.number && !created.existed && !stoppedDuringPr) {
        this.enqueueOutboxNotification(
          updated ?? automation,
          binding,
          'result',
          ['pr-open', created.number],
          t(
            '已提交改动并创建 PR #{0}，请查收并 Review。{1}',
            created.number,
            created.url ? `\n\n${created.url}` : ''
          )
        )
      }
      return {
        ok: true,
        automation: updated,
        prNumber: created.number,
        prUrl: created.url,
        ...(created.existed ? { existed: true } : {})
      }
    }

    return { ok: false, error: t('不支持的交付操作') }
  }
}
