import { createHash, randomUUID } from 'node:crypto'
import type { AppCacheDb } from '../db/app-cache'
import type { CalendarEventAutomation, CalendarEventItem } from '../../shared/types'
import type { DailyBudgetReview } from '../../shared/workbench'
import { scopedProfile } from './workbench'

const day = (at: number) => new Date(at).setHours(0, 0, 0, 0)
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** A queue update or an early start after a dependency closes does not change the job. */
function identity(cache: AppCacheDb, task: CalendarEventAutomation, event: CalendarEventItem, at: number) {
  if (!task.tagId || !task.autoCreateSession || !task.agentTool || task.deliveryMode !== 'local_only' ||
      task.triggeredAt != null || task.closedAt != null || task.createdSessionId || task.activeRunId ||
      (task.status !== 'queued' && task.status !== 'pending') || (task.runState && task.runState !== 'queued')) return null
  const tag = cache.getTag(task.tagId)
  if (!tag || tag.handoffMode !== 'managed' || tag.closedAt || tag.orchestrationState === 'closed') return null
  return digest([
    day(at), event.eventId, event.title, event.notes, event.startAt, event.endAt, event.allDay,
    task.tagId, task.projectId, task.projectPath, task.agentTool, task.agentModel, task.agentEffort,
    task.createWorktree, task.worktreePath, task.worktreeBranch, task.baseBranch, task.launchMode,
    task.dependsOnEventIds, task.handoffGate, task.preRunPrompt, task.executionSkill, task.description,
    scopedProfile(cache, task.tagId, task.projectId)
  ])
}

/** Volatile, single-claim allowances. Only the local UI can approve a reviewed set. */
export class DailyBudgetApprovals {
  private readonly granted = new Map<string, string>()
  private readonly holds = new Map<string, { tagId: string; reason: string; day: number; nonce: string }>()

  constructor(private readonly cache: AppCacheDb) {}

  clear() {
    this.granted.clear()
    this.holds.clear()
  }

  prune(candidates: CalendarEventAutomation[]) {
    const pending = new Set(candidates.map(c => c.eventId))
    for (const id of this.granted.keys()) if (!pending.has(id)) this.granted.delete(id)
    for (const id of this.holds.keys()) if (!pending.has(id)) this.holds.delete(id)
  }

  hold(task: CalendarEventAutomation, reason: string | null, at: number) {
    if (!reason || !task.tagId) return this.holds.delete(task.eventId)
    const prev = this.holds.get(task.eventId)
    const changed = !prev || prev.day !== day(at) || prev.tagId !== task.tagId
    this.holds.set(task.eventId, { tagId: task.tagId, reason, day: day(at), nonce: changed ? randomUUID() : prev.nonce })
    return changed
  }

  private proposals(at: number) {
    const proposals: Array<{ review: DailyBudgetReview; jobs: Map<string, string> }> = []
    const seen = new Set<string>()
    for (const [id, hold] of this.holds) {
      if (hold.day !== day(at)) continue
      const plan = this.cache.listTagPlanRevisions(hold.tagId)
        .find(p => p.status === 'confirmed' && p.createdEventIds.includes(id))
      if (!plan || seen.has(plan.id)) continue
      const jobs = new Map<string, string>()
      const titles: string[] = []
      for (const eventId of plan.createdEventIds) {
        const task = this.cache.getCalendarAutomation(eventId)
        if (task?.tagId !== hold.tagId || this.granted.has(eventId)) continue
        const event = this.cache.getEffectiveCalendarEvent(eventId)
        const key = event && identity(this.cache, task, event, at)
        if (!event || !key) continue
        jobs.set(eventId, key)
        titles.push(event.title)
      }
      if (!jobs.has(id)) continue
      seen.add(plan.id)
      const key = digest([hold.nonce, plan.id, ...jobs])
      proposals.push({ review: { tagId: hold.tagId, key, titles, reason: hold.reason }, jobs })
    }
    return proposals
  }

  reviews(at: number) {
    return this.proposals(at).map(p => p.review)
  }

  approve(input: Pick<DailyBudgetReview, 'tagId' | 'key'>, at: number) {
    const match = this.proposals(at).find(p => p.review.tagId === input?.tagId && p.review.key === input.key)
    if (!match) return false
    for (const [id, identity] of match.jobs) {
      this.granted.set(id, identity)
      this.holds.delete(id)
    }
    return true
  }

  allows(task: CalendarEventAutomation, event: CalendarEventItem, at: number) {
    const key = this.granted.get(task.eventId)
    if (!key) return false
    if (identity(this.cache, task, event, at) === key) return true
    this.granted.delete(task.eventId)
    return false
  }

  consume(eventId: string) {
    this.granted.delete(eventId)
    this.holds.delete(eventId)
  }
}
