import { randomUUID } from 'node:crypto'
import { isSubtaskClosed } from '../../shared/calendar-events'
import { t } from '../../shared/i18n'
import { evaluateTaskDependencies } from '../../shared/task-dependencies'
import type { CalendarEventAutomation } from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import type { WorkTaskService } from './work-task-service'

const AUTO_GATE_MARKERS = ['[托管串联·主会话自动放行]', '[Managed chaining · Auto-advance]']
const HUMAN_GATE_MARKERS = ['[关键节点·需人工确认]', '[Key gate · Human review]']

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

export function isManagedAutoGateDescription(description: string | null | undefined): boolean {
  if (!description) return false
  if (HUMAN_GATE_MARKERS.some((marker) => description.includes(marker))) return false
  return AUTO_GATE_MARKERS.some((marker) => description.includes(marker))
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
    if (
      automation.runState !== 'ready' ||
      Boolean(automation.lastError) ||
      isSubtaskClosed(automation)
    ) {
      return { advanced: false, reason: 'not_ready', unlockedEventIds: [] }
    }

    const hasPendingComments = cache
      .listGithubTriggerEvents()
      .some((ev) => ev.status === 'observing' && ev.calendarEventIds.includes(automation.eventId))
    if (hasPendingComments) {
      return { advanced: false, reason: 'has_pending_comments', unlockedEventIds: [] }
    }

    if (!automation.tagId) {
      return { advanced: false, reason: 'no_tag', unlockedEventIds: [] }
    }

    const tag = cache.getTag(automation.tagId)
    if (!tag) {
      return { advanced: false, reason: 'no_tag', unlockedEventIds: [] }
    }
    if (tag.orchestrationState === 'closed' || Boolean(tag.closedAt)) {
      return { advanced: false, reason: 'tag_closed', tagId: tag.id, unlockedEventIds: [] }
    }
    if (tag.handoffMode === 'step_review') {
      return { advanced: false, reason: 'step_review_mode', tagId: tag.id, unlockedEventIds: [] }
    }

    const allTagTasks = cache.listCalendarAutomationsForTag(tag.id)
    const eventIds = new Set(allTagTasks.map((task) => task.eventId))
    eventIds.add(automation.eventId)
    const events = cache.getEffectiveCalendarEvents(eventIds)
    const eventsById = new Map(events.map((ev) => [ev.eventId, ev]))
    const currentEvent = eventsById.get(automation.eventId)

    if (!isManagedAutoGateDescription(currentEvent?.notes)) {
      return { advanced: false, reason: 'human_gate', tagId: tag.id, unlockedEventIds: [] }
    }

    const otherOpenTasks = allTagTasks.filter(
      (task) => task.eventId !== automation.eventId && !isSubtaskClosed(task)
    )
    if (otherOpenTasks.length === 0) {
      return { advanced: false, reason: 'final_open_task', tagId: tag.id, unlockedEventIds: [] }
    }

    const completed = await workTaskService.completeSubtask({
      eventId: automation.eventId,
      closedReason: 'auto_chain_advance',
      autoCleanIfClean: false
    })
    if (!completed.ok) {
      return { advanced: false, reason: 'complete_failed', tagId: tag.id, unlockedEventIds: [] }
    }

    // Re-read tag tasks after completion to evaluate newly unlocked downstream dependents.
    const refreshedTagTasks = cache.listCalendarAutomationsForTag(tag.id)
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
      threadId: `tag:${tag.id}`,
      createdAt: nowMs
    })

    this.deps.onChainAdvanced?.(tag.id, unlockedEventIds)
    return {
      advanced: true,
      reason: 'advanced',
      tagId: tag.id,
      unlockedEventIds
    }
  }
}
