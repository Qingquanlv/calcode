import { t } from '../../shared/i18n'
import { isSubtaskClosed } from '../../shared/calendar-events'
import { resolveEffectiveExecutionSkill } from '../../shared/execution-skill'
import { extractThreadNumber, repositoryKey } from '../../shared/github'
import type {
  CalendarEventAutomation,
  GithubAutomationConfig,
  GithubTriggerBinding,
  GithubTriggerEvent
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import { buildOutboxId, type AutomationOutboxService } from './automation-outbox-service'
import { currentTicketBinding, ticketRef } from './github-ticket'
import { hasExplicitCalcodeTrigger } from './github-trigger-source'
import { redactSecrets } from './secret-redaction'
import type { WorkTaskService } from './work-task-service'

export interface DeterministicDispatchBatchInput {
  events: GithubTriggerEvent[]
  binding: GithubTriggerBinding
  config: GithubAutomationConfig
  manual?: boolean
}

export interface DeterministicDispatchResult {
  ok: boolean
  action: 'created' | 'linked_existing' | 'attached' | 'parked_busy' | 'ignored'
  calendarEventIds: string[]
  calendarMutated?: boolean
  error?: string
}

export interface DeterministicTriggerDispatcherDeps {
  cache: AppCacheDb
  workTaskService: WorkTaskService
  outboxService?: AutomationOutboxService
  now?: () => number
}

function sortChronologically(events: ReadonlyArray<GithubTriggerEvent>): GithubTriggerEvent[] {
  return [...events].sort(
    (a, b) => a.eventAt - b.eventAt || a.createdAt - b.createdAt || a.id.localeCompare(b.id)
  )
}

const MAX_COMBINED_COMMENTS_CHARS = 4000
const COMMENT_SEPARATOR = '\n\n---\n\n'

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return `${text.slice(0, maxChars - 1).trimEnd()}…`
}

function truncatePreservingCalcodeTrigger(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const truncated = truncateWithEllipsis(text, maxChars)
  if (hasExplicitCalcodeTrigger(truncated)) return truncated
  const match = /(?:\/calcode|@calcode)/i.exec(text)
  if (!match || maxChars < 4) return truncated
  const tailBudget = Math.max(1, maxChars - 1)
  const sliceStart = Math.max(0, Math.min(match.index, text.length - tailBudget))
  return `…${text.slice(sliceStart, sliceStart + tailBudget)}`
}

function formatCombinedComments(
  events: ReadonlyArray<GithubTriggerEvent>,
  opts?: { maxTotalChars?: number; prioritizeFirst?: boolean }
): string {
  const maxTotalChars = opts?.maxTotalChars ?? MAX_COMBINED_COMMENTS_CHARS
  if (events.length === 0 || maxTotalChars <= 0) return ''

  const entries = events.map((ev) => {
    const label =
      ev.kind === 'review_comment'
        ? `[${ev.senderLogin} · Review]`
        : `[${ev.senderLogin}]`
    const urlSuffix = ev.url ? ` (${ev.url})` : ''
    return {
      header: `${label}${urlSuffix}`,
      body: redactSecrets(ev.body).trim()
    }
  })

  const full = entries.map((e) => `${e.header}\n${e.body}`).join(COMMENT_SEPARATOR)
  if (full.length <= maxTotalChars) return full

  const separatorTotal = COMMENT_SEPARATOR.length * Math.max(0, entries.length - 1)
  const headerTotal = entries.reduce((sum, e) => sum + e.header.length + 1, 0)
  let bodyBudget = maxTotalChars - separatorTotal - headerTotal

  if (bodyBudget < 0) {
    // Fallback when headers alone exceed the cap: pack from index 0 up to maxTotalChars.
    const packed: string[] = []
    let used = 0
    for (const entry of entries) {
      const sep = packed.length > 0 ? COMMENT_SEPARATOR.length : 0
      const remain = maxTotalChars - used - sep
      if (remain <= 0) break
      const piece = truncateWithEllipsis(`${entry.header}\n${entry.body}`, remain)
      packed.push(piece)
      used += sep + piece.length
    }
    return packed.join(COMMENT_SEPARATOR).slice(0, maxTotalChars)
  }

  const allocated = new Array<number>(entries.length).fill(0)
  if (opts?.prioritizeFirst) {
    const firstTake = Math.min(entries[0].body.length, bodyBudget)
    allocated[0] = firstTake
    bodyBudget -= firstTake
  }

  // Water-filling allocation: short comments stay intact; long comments share remaining space.
  const startIdx = opts?.prioritizeFirst ? 1 : 0
  const remainingIndices = Array.from(
    { length: Math.max(0, entries.length - startIdx) },
    (_, i) => startIdx + i
  ).sort((a, b) => entries[a].body.length - entries[b].body.length)

  for (let i = 0; i < remainingIndices.length; i += 1) {
    const idx = remainingIndices[i]
    const slotsLeft = remainingIndices.length - i
    const share = Math.floor(bodyBudget / slotsLeft)
    const take = Math.min(entries[idx].body.length, share)
    allocated[idx] = take
    bodyBudget -= take
  }

  return entries
    .map((entry, idx) => {
      const body =
        opts?.prioritizeFirst && idx === 0
          ? truncatePreservingCalcodeTrigger(entry.body, allocated[idx])
          : truncateWithEllipsis(entry.body, allocated[idx])
      return `${entry.header}\n${body}`
    })
    .join(COMMENT_SEPARATOR)
    .slice(0, maxTotalChars)
}

function resolveOutboxTarget(event: GithubTriggerEvent): {
  targetKind: 'issue_comment' | 'pr_comment' | 'review_reply'
  targetNumber: number
  targetCommentId: string | null
} | null {
  const targetNumber = extractThreadNumber(event.threadId)
  if (!targetNumber) return null
  const isReview = event.kind === 'review_comment'
  const targetCommentId = isReview
    ? /:review_comment:(\d+):/.exec(event.externalId)?.[1] ?? null
    : null
  const targetKind = isReview
    ? 'review_reply'
    : event.kind === 'pull_request' || event.threadId.includes('!')
      ? 'pr_comment'
      : 'issue_comment'
  return { targetKind, targetNumber, targetCommentId }
}

function isSubtaskInBindingScope(
  binding: GithubTriggerBinding,
  sub: CalendarEventAutomation | null
): sub is CalendarEventAutomation {
  if (!sub || isSubtaskClosed(sub)) return false
  const provider = binding.provider ?? 'github'
  if (sub.prProvider && sub.prProvider !== provider) return false
  if (sub.projectId && binding.projectId && sub.projectId !== binding.projectId) return false
  if (sub.sourceKind && sub.sourceKind !== 'manual' && sub.sourceKind !== provider) return false
  if (provider === 'gitlab' && sub.sourceRef?.toLowerCase().startsWith('gitlab:')) {
    const expectedPrefix = repositoryKey(binding).toLowerCase()
    const refLower = sub.sourceRef.toLowerCase()
    if (!refLower.startsWith(`${expectedPrefix}#`) && !refLower.startsWith(`${expectedPrefix}!`)) {
      return false
    }
  }
  return true
}

/**
 * Pure 0-token deterministic trigger dispatcher (Spec §5.1).
 * Replaces `AutomationOrchestrator` with direct ticket/PR/CI routing:
 * - Case 1 (`issue | pull_request`): link open task by normalized `sourceRef`, or create P1 immediate task + calendar event.
 * - Case 2 (`comment | review_comment`): combine batch chronologically and attach to active subtask (or park as `observing` if busy);
 *   ignore closed/unknown tickets unless body contains explicit `@calcode` / `/calcode`.
 * - Case 3 (`ci`): create P0 immediate task keyed by `event.externalId` with 0 Outbox replies.
 */
export function createDeterministicTriggerDispatcher(
  deps: DeterministicTriggerDispatcherDeps
): (input: DeterministicDispatchBatchInput) => Promise<DeterministicDispatchResult> {
  const now = deps.now ?? Date.now

  return async function dispatchTriggerBatch(
    input: DeterministicDispatchBatchInput
  ): Promise<DeterministicDispatchResult> {
    const { cache, workTaskService, outboxService } = deps
    if (input.events.length === 0) {
      return { ok: true, action: 'ignored', calendarEventIds: [] }
    }

    const sortedInput = sortChronologically(input.events)
    const liveEvents = sortedInput
      .map((ev) => cache.getGithubTriggerEvent(ev.id))
      .filter((ev): ev is GithubTriggerEvent => Boolean(ev && ev.status === 'evaluating' && !ev.mergedIntoEventId))

    if (liveEvents.length === 0) {
      return {
        ok: false,
        action: 'ignored',
        calendarEventIds: [],
        error: t('该工单已不在待处理状态')
      }
    }

    const binding = currentTicketBinding(cache, liveEvents[0], input.binding)
    const liveConfig = input.manual ? input.config : cache.getGithubAutomationConfig()
    if (!input.manual && (!liveConfig.enabled || liveConfig.dispatchPaused)) {
      cache.runInTransaction(() => {
        for (const ev of liveEvents) {
          cache.updateGithubTriggerEvent(ev.id, {
            status: 'observing',
            decisionOutcome: 'observe',
            decisionReason: t('全局派发已暂停')
          })
        }
      })
      return {
        ok: false,
        action: 'ignored',
        calendarEventIds: [],
        error: t('自动派发已暂停，未开始评估，请核查后重试')
      }
    }

    const project = binding.projectId ? cache.getProjectById(binding.projectId) : null
    const hasProject = Boolean(project)
    const deliveryMode = binding.deliveryMode ?? 'local_only'
    const requiresWorktree =
      hasProject && (deliveryMode === 'push' || deliveryMode === 'create_pr')
    const effectiveCreateWorktree = requiresWorktree || (hasProject && binding.createWorktree)
    const effectiveAutoStart = hasProject && Boolean(binding.agentTool) && binding.autoCreateSession
    const durationMin = binding.defaultDurationMin || liveConfig.defaultDurationMin || 45
    const nowMs = now()
    let enqueuedAck = false

    const enqueueAckOnce = (
      ev: GithubTriggerEvent,
      calendarEventId: string | null,
      body: string
    ) => {
      if (enqueuedAck || !outboxService || ev.kind === 'ci') return
      const target = resolveOutboxTarget(ev)
      if (!target) return
      outboxService.enqueueReply({
        binding,
        id: buildOutboxId('acknowledgement', [ev.id]),
        calendarEventId,
        triggerEventId: ev.id,
        targetKind: target.targetKind,
        targetNumber: target.targetNumber,
        targetCommentId: target.targetCommentId,
        purpose: 'acknowledgement',
        body
      })
      enqueuedAck = true
    }

    const createTaskForEvent = (
      ev: GithubTriggerEvent,
      opts: { priority: 'P0' | 'P1'; sourceRef: string; notesBody?: string; title?: string }
    ) => {
      const safeTitle = redactSecrets(opts.title ?? ev.title).trim() || ev.threadId
      const safeBody = redactSecrets(opts.notesBody ?? ev.body).trim()
      const notes = [ev.url ? t('来源：{0}', ev.url) : '', safeBody.slice(0, 4000)]
        .filter(Boolean)
        .join('\n\n')
      return workTaskService.createScheduledTask({
        title: safeTitle,
        description: safeBody.slice(0, 600),
        notes,
        projectId: project?.id ?? binding.projectId,
        projectName: project?.name ?? binding.projectName ?? binding.repo.split('/').at(-1),
        sourceKind: binding.provider ?? 'github',
        sourceRef: opts.sourceRef,
        sourceUrl: ev.url,
        priority: opts.priority,
        agentTool: binding.agentTool ?? null,
        agentModel: binding.agentModel,
        agentEffort: binding.agentEffort,
        autoCreateSession: effectiveAutoStart,
        createWorktree: effectiveCreateWorktree,
        baseBranch: binding.defaultBranch,
        launchMode: 'immediate',
        bindingId: binding.id,
        preRunPrompt: binding.preRunPrompt ?? null,
        executionSkill: resolveEffectiveExecutionSkill({
          bindingSkill: binding.executionSkill,
          projectSkill: project?.executionSkill
        }),
        deliveryMode,
        durationMin,
        startAt: nowMs,
        endAt: nowMs + durationMin * 60_000
      })
    }

    const ciEvents = liveEvents.filter((ev) => ev.kind === 'ci')
    const primaryEvents = liveEvents.filter((ev) => ev.kind === 'issue' || ev.kind === 'pull_request')
    const commentEvents = liveEvents.filter(
      (ev) => ev.kind === 'comment' || ev.kind === 'review_comment'
    )

    let lastAction: DeterministicDispatchResult['action'] = 'ignored'
    let activeCalendarEventIds: string[] = []
    let calendarMutated = false

    // Case 3: Default-branch CI failures (P0, keyed by externalId, 0 Outbox comments)
    if (ciEvents.length > 0) {
      for (const ciEv of ciEvents) {
        const result = cache.runInTransaction(() => {
          const existing = cache.findOpenTasksBySourceRef(
            ciEv.externalId,
            binding.projectId,
            binding.provider
          )
          if (existing.length > 0) {
            const calIds = existing.map((s) => s.eventId)
            cache.updateGithubTriggerEvent(ciEv.id, {
              status: 'scheduled',
              decisionOutcome: 'accept',
              decisionReason: t('已关联已有排期任务，跳过重复建单'),
              calendarEventIds: calIds
            })
            return {
              action: 'linked_existing' as const,
              calendarEventIds: calIds
            }
          }
          const created = createTaskForEvent(ciEv, {
            priority: 'P0',
            sourceRef: ciEv.externalId
          })
          const updated = cache.updateGithubTriggerEvent(ciEv.id, {
            status: 'scheduled',
            decisionOutcome: 'accept',
            decisionReason: t('默认分支 CI 失败，已按 P0 自动排入立即执行队列'),
            calendarEventIds: [created.event.eventId]
          })
          if (!updated) throw new Error(t('无法保存工单排期记录'))
          return {
            action: 'created' as const,
            calendarEventIds: [created.event.eventId]
          }
        })
        lastAction = result.action
        activeCalendarEventIds = result.calendarEventIds
        if (result.action === 'created') calendarMutated = true
      }
    }

    // Case 1: New Issue / PR·MR (runs BEFORE follow-up comments in the same batch)
    if (primaryEvents.length > 0) {
      const primary = primaryEvents[0]
      const result = cache.runInTransaction(() => {
        const existing = cache.findOpenTasksBySourceRef(
          ticketRef(primary),
          binding.projectId,
          binding.provider
        )
        if (existing.length > 0) {
          const calIds = existing.map((s) => s.eventId)
          for (const ev of primaryEvents) {
            cache.updateGithubTriggerEvent(ev.id, {
              status: 'scheduled',
              decisionOutcome: 'accept',
              decisionReason: t('已关联已有排期任务，跳过重复建单'),
              calendarEventIds: calIds
            })
          }
          return {
            action: 'linked_existing' as const,
            calendarEventIds: calIds
          }
        }
        const created = createTaskForEvent(primary, {
          priority: 'P1',
          sourceRef: ticketRef(primary)
        })
        for (const ev of primaryEvents) {
          const updated = cache.updateGithubTriggerEvent(ev.id, {
            status: 'scheduled',
            decisionOutcome: 'accept',
            decisionReason: t('已自动创建任务与立即执行日程'),
            calendarEventIds: [created.event.eventId]
          })
          if (!updated) throw new Error(t('无法保存工单排期记录'))
        }
        return {
          action: 'created' as const,
          calendarEventIds: [created.event.eventId]
        }
      })

      lastAction = result.action
      activeCalendarEventIds = result.calendarEventIds
      if (result.action === 'created') {
        calendarMutated = true
        enqueueAckOnce(
          primary,
          result.calendarEventIds[0] ?? null,
          t('已接单并排入自动化执行队列，稍后完成后会在此同步进展与 PR 链接。')
        )
      }
    }

    // Case 2: Comments & PR/MR inline review comments
    if (commentEvents.length > 0) {
      const firstComment = commentEvents[0]
      const threadNum = extractThreadNumber(firstComment.threadId)
      // On GitLab, Issue #N and MR !N have separate number spaces; only match active MR tasks on `!N` threads.
      const canMatchPrNumber =
        threadNum != null &&
        (binding.provider !== 'gitlab' || firstComment.threadId.includes('!'))
      const prSubtask = canMatchPrNumber
        ? cache.findActiveSubtaskByPrNumber(binding.repo, threadNum)
        : null

      let targetSubtask: CalendarEventAutomation | null = isSubtaskInBindingScope(
        binding,
        prSubtask
      )
        ? prSubtask
        : null

      if (!targetSubtask && activeCalendarEventIds.length > 0) {
        const activeSub = cache.getCalendarAutomation(activeCalendarEventIds[0]!)
        if (isSubtaskInBindingScope(binding, activeSub)) {
          targetSubtask = activeSub
        }
      }

      if (!targetSubtask) {
        const openMatches = cache
          .findOpenTasksBySourceRef(ticketRef(firstComment), binding.projectId, binding.provider)
          .filter((sub) => isSubtaskInBindingScope(binding, sub))
        targetSubtask = openMatches[0] ?? null
      }

      if (!targetSubtask) {
        for (const linkedId of firstComment.calendarEventIds) {
          const candidate = cache.getCalendarAutomation(linkedId)
          if (isSubtaskInBindingScope(binding, candidate)) {
            targetSubtask = candidate
            break
          }
        }
      }

      if (targetSubtask) {
        const combinedBody = formatCombinedComments(commentEvents)
        const attachRes = await workTaskService.attachToSubtask(
          targetSubtask.eventId,
          combinedBody,
          { origin: 'automation' }
        )
        const linkedCalIds = [targetSubtask.eventId]

        if (attachRes.ok) {
          const reason =
            attachRes.mode === 'appended_notes'
              ? t('已将 {0} 条评论追加到日程备注', commentEvents.length)
              : t('已将 {0} 条评论合发续聊原会话', commentEvents.length)
          cache.runInTransaction(() => {
            for (const ev of commentEvents) {
              cache.updateGithubTriggerEvent(ev.id, {
                status: 'scheduled',
                decisionOutcome: 'accept',
                decisionReason: reason,
                calendarEventIds: linkedCalIds
              })
            }
          })
          enqueueAckOnce(
            firstComment,
            targetSubtask.eventId,
            t('已收到补充反馈，正在原工作分支上继续跟进处理。')
          )
          activeCalendarEventIds = linkedCalIds
          calendarMutated = true
          if (primaryEvents.length === 0) lastAction = 'attached'
        } else if (attachRes.code === 'SEND_FAILED') {
          const busyReason = t('原会话正在运行中，可稍后一键补发')
          cache.runInTransaction(() => {
            for (const ev of commentEvents) {
              cache.updateGithubTriggerEvent(ev.id, {
                status: 'observing',
                decisionOutcome: 'observe',
                decisionReason: busyReason,
                calendarEventIds: linkedCalIds
              })
            }
          })
          return {
            ok: !input.manual,
            action: 'parked_busy',
            calendarEventIds: linkedCalIds,
            ...(calendarMutated ? { calendarMutated: true } : {}),
            ...(input.manual ? { error: busyReason } : {})
          }
        } else if (attachRes.code !== 'SUBTASK_CLOSED') {
          throw new Error(attachRes.error || t('无法续聊目标任务'))
        } else {
          // Task closed concurrently; fall through to explicit trigger check below.
          targetSubtask = null
        }
      }

      if (!targetSubtask) {
        const triggerComment = commentEvents.find((ev) => hasExplicitCalcodeTrigger(ev.body))
        if (triggerComment) {
          const prioritizedComments = [
            triggerComment,
            ...commentEvents.filter((ev) => ev.id !== triggerComment.id)
          ]
          const combinedBody = formatCombinedComments(prioritizedComments, {
            prioritizeFirst: true
          })
          const created = cache.runInTransaction(() => {
            const res = createTaskForEvent(triggerComment, {
              priority: 'P1',
              sourceRef: ticketRef(triggerComment),
              notesBody: combinedBody
            })
            for (const ev of commentEvents) {
              const updated = cache.updateGithubTriggerEvent(ev.id, {
                status: 'scheduled',
                decisionOutcome: 'accept',
                decisionReason: t('收到显式 @calcode 指令，已自动创建新任务与日程'),
                calendarEventIds: [res.event.eventId]
              })
              if (!updated) throw new Error(t('无法保存工单排期记录'))
            }
            return res
          })
          enqueueAckOnce(
            triggerComment,
            created.event.eventId,
            t('已接单并排入自动化执行队列，稍后完成后会在此同步进展与 PR 链接。')
          )
          lastAction = 'created'
          activeCalendarEventIds = [created.event.eventId]
          calendarMutated = true
        } else {
          cache.runInTransaction(() => {
            for (const ev of commentEvents) {
              cache.updateGithubTriggerEvent(ev.id, {
                status: 'ignored',
                decisionOutcome: 'ignore',
                decisionReason: t('无关联活跃任务且未显式 @calcode，跳过')
              })
            }
          })
          if (primaryEvents.length === 0 && ciEvents.length === 0) {
            lastAction = 'ignored'
          }
        }
      }
    }

    return {
      ok: true,
      action: lastAction,
      calendarEventIds: activeCalendarEventIds,
      ...(calendarMutated ? { calendarMutated: true } : {})
    }
  }
}
