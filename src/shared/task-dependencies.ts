import { isSubtaskClosed } from './calendar-events'
import { t } from './i18n'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  PrerequisiteCandidateItem
} from './types'

export type DependencyState = 'ready' | 'waiting' | 'blocked'

export interface DependencyEvaluation {
  state: DependencyState
  waitingIds: string[]
  blockedIds: string[]
  reason: string | null
}

export interface DependencyEvaluationContext {
  automationsByEventId: ReadonlyMap<string, CalendarEventAutomation>
  eventsById: ReadonlyMap<string, CalendarEventItem>
  completedManualEventIds: ReadonlySet<string>
}

export function normalizeDependsOnEventIds(
  eventId: string,
  raw: readonly string[] | null | undefined
): string[] {
  if (!raw || raw.length === 0) return []
  const selfId = eventId.trim()
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim()
    if (!clean || clean === selfId || seen.has(clean)) continue
    seen.add(clean)
    result.push(clean)
  }
  return result
}

export function wouldCreateDependencyCycle(
  eventId: string,
  nextDeps: readonly string[],
  depsByEventId: ReadonlyMap<string, readonly string[]>
): boolean {
  const selfId = eventId.trim()
  if (!selfId) return false
  const stack: string[] = []
  const visited = new Set<string>()
  for (const rawDep of nextDeps) {
    const dep = typeof rawDep === 'string' ? rawDep.trim() : ''
    if (!dep) continue
    if (dep === selfId) return true
    if (!visited.has(dep)) {
      visited.add(dep)
      stack.push(dep)
    }
  }
  while (stack.length > 0) {
    const current = stack.pop()!
    const upstream = depsByEventId.get(current)
    if (!upstream || upstream.length === 0) continue
    for (const rawParent of upstream) {
      const parent = typeof rawParent === 'string' ? rawParent.trim() : ''
      if (!parent) continue
      if (parent === selfId) return true
      if (!visited.has(parent)) {
        visited.add(parent)
        stack.push(parent)
      }
    }
  }
  return false
}

function isBlockedAutomation(auto: CalendarEventAutomation): boolean {
  return (
    auto.runState === 'failed' ||
    auto.runState === 'cancelled' ||
    auto.runState === 'dropped' ||
    auto.status === 'failed' ||
    auto.status === 'interrupted'
  )
}

function labelForEvent(
  depId: string,
  ctx: DependencyEvaluationContext
): string {
  const title = ctx.eventsById.get(depId)?.title?.trim()
  return title || depId
}

export function evaluateTaskDependencies(
  eventId: string,
  deps: readonly string[] | null | undefined,
  ctx: DependencyEvaluationContext
): DependencyEvaluation {
  const normalized = normalizeDependsOnEventIds(eventId, deps)
  if (normalized.length === 0) {
    return { state: 'ready', waitingIds: [], blockedIds: [], reason: null }
  }

  const waitingIds: string[] = []
  const blockedIds: string[] = []
  let firstBlockedReason: string | null = null

  for (const depId of normalized) {
    const auto = ctx.automationsByEventId.get(depId)
    const ev = ctx.eventsById.get(depId)

    if (auto) {
      if (auto.runState === 'completed') continue
      if (isBlockedAutomation(auto)) {
        blockedIds.push(depId)
        if (!firstBlockedReason) {
          const label = labelForEvent(depId, ctx)
          if (auto.runState === 'cancelled' || auto.runState === 'dropped') {
            firstBlockedReason = t('前置任务已取消：{0}（需手动处理或解除依赖）', label)
          } else {
            firstBlockedReason = t('前置任务执行异常：{0}（需手动处理或解除依赖）', label)
          }
        }
        continue
      }
      if (!ev) {
        blockedIds.push(depId)
        if (!firstBlockedReason) {
          firstBlockedReason = t('前置任务已删除：{0}（需手动解除依赖）', labelForEvent(depId, ctx))
        }
        continue
      }
      if (!isSubtaskClosed(auto) && ctx.completedManualEventIds.has(depId)) continue
      waitingIds.push(depId)
      continue
    }

    if (!ev) {
      blockedIds.push(depId)
      if (!firstBlockedReason) {
        firstBlockedReason = t('前置任务已删除：{0}（需手动解除依赖）', depId)
      }
      continue
    }

    if (ctx.completedManualEventIds.has(depId)) continue
    waitingIds.push(depId)
  }

  if (blockedIds.length > 0) {
    return {
      state: 'blocked',
      waitingIds,
      blockedIds,
      reason: firstBlockedReason
    }
  }

  if (waitingIds.length > 0) {
    const firstLabel = labelForEvent(waitingIds[0], ctx)
    const reason =
      waitingIds.length === 1
        ? t('等待前置任务完成：{0}', firstLabel)
        : t('等待前置任务完成：{0} 等 {1} 项', firstLabel, waitingIds.length)
    return {
      state: 'waiting',
      waitingIds,
      blockedIds: [],
      reason
    }
  }

  return { state: 'ready', waitingIds: [], blockedIds: [], reason: null }
}

const prerequisiteTitleCollator = new Intl.Collator()

export interface FilterPrerequisiteCandidatesInput {
  currentEventId?: string | null
  selectedDepIds?: readonly string[]
  selectedTagId?: string | null
  selectedProjectId?: string | null
  events: readonly CalendarEventItem[]
  automations: Iterable<CalendarEventAutomation> | Record<string, CalendarEventAutomation>
  completedManualEventIds?: ReadonlySet<string>
  query?: string
}

/**
 * Ranks and filters prerequisite task candidates with full transitive cycle exclusion.
 * Shared by SQLite paginated queries (`CalendarCacheRepository`) and renderer fallback paths.
 */
export function filterPrerequisiteCandidates(
  input: FilterPrerequisiteCandidatesInput
): PrerequisiteCandidateItem[] {
  const selfId = input.currentEventId?.trim() || ''
  const selectedSet = new Set(
    (input.selectedDepIds ?? []).map((id) => id.trim()).filter(Boolean)
  )
  const selectedTagId = input.selectedTagId?.trim() || null
  const selectedProjectId = input.selectedProjectId?.trim() || null
  const needle = (input.query ?? '').trim().toLowerCase()

  const autoList: Iterable<CalendarEventAutomation> =
    Symbol.iterator in input.automations
      ? (input.automations as Iterable<CalendarEventAutomation>)
      : Object.values(input.automations)

  const autoById = new Map<string, CalendarEventAutomation>()
  const dependentsByDep = new Map<string, string[]>()
  for (const auto of autoList) {
    autoById.set(auto.eventId, auto)
    const deps = auto.dependsOnEventIds
    if (!deps || deps.length === 0) continue
    for (const rawDep of deps) {
      const depId = rawDep?.trim()
      if (!depId) continue
      let list = dependentsByDep.get(depId)
      if (!list) {
        list = []
        dependentsByDep.set(depId, list)
      }
      list.push(auto.eventId)
    }
  }

  const blockedByCycle = new Set<string>()
  if (selfId) {
    blockedByCycle.add(selfId)
    const stack = [selfId]
    while (stack.length > 0) {
      const cur = stack.pop()!
      const dependents = dependentsByDep.get(cur)
      if (!dependents) continue
      for (const nextId of dependents) {
        if (blockedByCycle.has(nextId)) continue
        blockedByCycle.add(nextId)
        stack.push(nextId)
      }
    }
  }

  const candidates: PrerequisiteCandidateItem[] = []
  for (const ev of input.events) {
    if (!ev.eventId || ev.eventId === selfId) continue
    if (selectedSet.has(ev.eventId)) continue
    if (blockedByCycle.has(ev.eventId)) continue
    const auto = autoById.get(ev.eventId)
    if (ev.allDay && !auto) continue
    const projectName = auto?.projectName ?? ev.projectName ?? null
    const tagName = auto?.tagName ?? null
    if (needle) {
      const matches =
        ev.title.toLowerCase().includes(needle) ||
        (projectName ? projectName.toLowerCase().includes(needle) : false) ||
        (tagName ? tagName.toLowerCase().includes(needle) : false)
      if (!matches) continue
    }
    candidates.push({
      eventId: ev.eventId,
      title: ev.title,
      startAt: ev.startAt,
      tagId: auto?.tagId ?? null,
      projectId: auto?.projectId ?? null,
      projectName,
      completed:
        auto?.runState === 'completed' || Boolean(input.completedManualEventIds?.has(ev.eventId))
    })
  }

  const rankOf = (c: PrerequisiteCandidateItem): number => {
    if (selectedTagId && c.tagId === selectedTagId) return 0
    if (selectedProjectId && c.projectId === selectedProjectId) return 1
    return 2
  }
  candidates.sort(
    (a, b) =>
      rankOf(a) - rankOf(b) ||
      b.startAt - a.startAt ||
      prerequisiteTitleCollator.compare(a.title, b.title)
  )
  return candidates
}
