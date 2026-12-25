import type { CalendarEventAutomation, CalendarEventItem } from '../../../shared/types'

export interface PrerequisiteCandidate {
  eventId: string
  title: string
  startAt: number
  tagId: string | null
  projectId: string | null
  completed: boolean
}

const titleCollator = new Intl.Collator()

/**
 * Collect every node that already depends on `selfId` (directly or transitively).
 * Adding any such node as a prerequisite of `selfId` would introduce a cycle.
 */
function collectCycleCreatingCandidates(
  selfId: string,
  automationsByEventId: Record<string, CalendarEventAutomation>
): Set<string> {
  const blocked = new Set<string>([selfId])
  if (!selfId) return blocked

  const dependentsByDep = new Map<string, string[]>()
  for (const [eventId, auto] of Object.entries(automationsByEventId)) {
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
      list.push(eventId)
    }
  }

  const stack = [selfId]
  while (stack.length > 0) {
    const current = stack.pop()!
    const dependents = dependentsByDep.get(current)
    if (!dependents) continue
    for (const nextId of dependents) {
      if (blocked.has(nextId)) continue
      blocked.add(nextId)
      stack.push(nextId)
    }
  }
  return blocked
}

export function filterPrerequisiteCandidates(input: {
  currentEventId?: string | null
  selectedDepIds: readonly string[]
  selectedTagId: string | null
  selectedProjectId: string | null
  events: readonly CalendarEventItem[]
  automationsByEventId: Record<string, CalendarEventAutomation>
  completedManualEventIds?: ReadonlySet<string>
}): PrerequisiteCandidate[] {
  const selfId = input.currentEventId?.trim() || ''
  const selectedSet = new Set(input.selectedDepIds)
  const blockedByCycle = selfId
    ? collectCycleCreatingCandidates(selfId, input.automationsByEventId)
    : null

  const candidates: PrerequisiteCandidate[] = []
  for (const ev of input.events) {
    if (!ev.eventId || ev.eventId === selfId) continue
    if (selectedSet.has(ev.eventId)) continue
    if (blockedByCycle?.has(ev.eventId)) continue
    const auto = input.automationsByEventId[ev.eventId]
    if (ev.allDay && !auto) continue
    candidates.push({
      eventId: ev.eventId,
      title: ev.title,
      startAt: ev.startAt,
      tagId: auto?.tagId ?? null,
      projectId: auto?.projectId ?? null,
      completed:
        auto?.runState === 'completed' || Boolean(input.completedManualEventIds?.has(ev.eventId))
    })
  }

  const rankOf = (c: PrerequisiteCandidate): number => {
    if (input.selectedTagId && c.tagId === input.selectedTagId) return 0
    if (input.selectedProjectId && c.projectId === input.selectedProjectId) return 1
    return 2
  }

  candidates.sort(
    (a, b) => rankOf(a) - rankOf(b) || b.startAt - a.startAt || titleCollator.compare(a.title, b.title)
  )
  return candidates
}
