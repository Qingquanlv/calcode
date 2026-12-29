import { randomUUID } from 'node:crypto'
import { isSubtaskClosed } from '../../shared/calendar-events'
import { t } from '../../shared/i18n'
import { evaluateTaskDependencies } from '../../shared/task-dependencies'
import type { CalendarEventAutomation } from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import type { WorkTaskService } from './work-task-service'

export interface TagChainAdvanceResult {
  advanced: boolean
  reason:
    | 'not_ready'
    | 'no_tag'
    | 'tag_closed'
    | 'step_review_mode'
    | 'human_gate'
    | 'has_pending_comments'
    | 'final_open_task'
    | 'complete_failed'
    | 'advanced'
  tagId?: string
  unlockedEventIds: string[]
}

export interface TagChainingCoordinatorDeps {
  cache: AppCacheDb
  workTaskService: WorkTaskService
  onChainAdvanced?: (tagId: string, unlockedEventIds: string[]) => void
  onAutomationUpdated?: (automation: CalendarEventAutomation) => void
  now?: () => number
}

// Also called inside WorkTaskService's completion transaction, after the asynchronous
// runtime probe. Two branches finishing together must leave one task for final review.
export function autoAdvanceBlock(
  cache: AppCacheDb,
  expected: CalendarEventAutomation
): TagChainAdvanceResult['reason'] | null {
  const current = cache.getCalendarAutomation(expected.eventId)
  if (!current || current.updatedAt !== expected.updatedAt || current.tagId !== expected.tagId ||
      current.createdSessionId !== expected.createdSessionId || current.runState !== 'ready' ||
      current.lastError || isSubtaskClosed(current)) return 'not_ready'
  const tag = current.tagId ? cache.getTag(current.tagId) : null
  if (!tag || tag.projectId !== current.projectId) return 'no_tag'
  if (tag.orchestrationState === 'closed' || tag.closedAt != null) return 'tag_closed'
  if (tag.handoffMode !== 'managed') return 'step_review_mode'
  if (current.handoffGate !== 'auto') return 'human_gate'
  if (cache.listGithubTriggerEvents().some(ev =>
    ev.status === 'observing' && ev.calendarEventIds.includes(current.eventId))) return 'has_pending_comments'
  if (!cache.listCalendarAutomationsForTag(tag.id).some(task =>
    task.eventId !== current.eventId && !isSubtaskClosed(task))) return 'final_open_task'
  return null
}

/**
 * Deterministic Tag Managed-Chaining Coordinator:
 * - Only advances intermediate low-risk `gate: 'auto'` steps after a clean automated turn (`runState === 'ready'`).
 * - Never auto-closes `human` gates, failed/waiting_human/in_review steps, tasks with pending external comments,
 *   tags in `step_review` mode, or the final open task of a tag (final acceptance always stays with the human).
 * - Preserves worktrees (`autoCleanIfClean: false`) and records a transparent 1-line audit message in the Tag main chat.
 */
export class TagChainingCoordinator {
  private readonly deps: TagChainingCoordinatorDeps

  constructor(deps: TagChainingCoordinatorDeps) {
    this.deps = deps
  }

  async tryAutoAdvance(automation: CalendarEventAutomation): Promise<TagChainAdvanceResult> {
    const { cache, workTaskService } = this.deps
    const blocked = autoAdvanceBlock(cache, automation)
    if (blocked) return { advanced: false, reason: blocked, tagId: automation.tagId ?? undefined, unlockedEventIds: [] }
    const tagId = automation.tagId!

    const completed = await workTaskService.completeSubtask({
      eventId: automation.eventId,
      closedReason: 'auto_chain_advance',
      autoCleanIfClean: false
    })
    if (!completed.ok) {
      return { advanced: false, reason: 'complete_failed', tagId, unlockedEventIds: [] }
    }

    // Re-read tag tasks after completion to evaluate newly unlocked downstream dependents.
    const refreshedTagTasks = cache.listCalendarAutomationsForTag(tagId)
    const events = cache.getEffectiveCalendarEvents(new Set(refreshedTagTasks.map(task => task.eventId)))
    const eventsById = new Map(events.map(event => [event.eventId, event]))
    const currentEvent = eventsById.get(automation.eventId)
    const otherOpenTasks = refreshedTagTasks.filter(task => !isSubtaskClosed(task))
    const depCtx = {
      automationsByEventId: new Map(refreshedTagTasks.map((task) => [task.eventId, task])),
      eventsById,
      completedManualEventIds: cache.listCompletedManualEventIds()
    }

    const unlockedEventIds: string[] = []
    const unlockedTitles: string[] = []
    for (const candidate of refreshedTagTasks) {
      if (candidate.eventId === automation.eventId || isSubtaskClosed(candidate)) continue
      if (!candidate.dependsOnEventIds?.includes(automation.eventId)) continue
      const depEval = evaluateTaskDependencies(candidate.eventId, candidate.dependsOnEventIds, depCtx)
      if (depEval.state !== 'ready') continue

      unlockedEventIds.push(candidate.eventId)
      unlockedTitles.push(eventsById.get(candidate.eventId)?.title?.trim() || candidate.eventId)

      if (
        candidate.autoCreateSession &&
        !candidate.createdSessionId &&
        (candidate.status === 'pending' || candidate.status === 'queued')
      ) {
        const updated = cache.updateCalendarAutomationRuntime(candidate.eventId, {
          status: 'pending',
          runState: null,
          allowEarlyStart: true,
          lastError: null
        })
        if (updated) this.deps.onAutomationUpdated?.(updated)
      }
    }

    const nowMs = (this.deps.now ?? Date.now)()
    const currentTitle = currentEvent?.title?.trim() || automation.eventId
    const auditContent =
      unlockedTitles.length > 0
        ? t('[托管串联] 「{0}」已通过自动初审并放行下游：{1}', currentTitle, unlockedTitles.join('、'))
        : t('[托管串联] 「{0}」已通过自动初审（标签仍有 {1} 项待收口）', currentTitle, otherOpenTasks.length)

    cache.saveTaskChatMessage({
      id: `chain-${randomUUID()}`,
      role: 'assistant',
      content: auditContent,
      threadId: `tag:${tagId}`,
      createdAt: nowMs
    })

    this.deps.onChainAdvanced?.(tagId, unlockedEventIds)
    return {
      advanced: true,
      reason: 'advanced',
      tagId,
      unlockedEventIds
    }
  }
}
