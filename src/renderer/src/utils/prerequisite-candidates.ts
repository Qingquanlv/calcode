import { wouldCreateDependencyCycle } from '../../../shared/task-dependencies'
import type { CalendarEventAutomation, CalendarEventItem } from '../../../shared/types'

export interface PrerequisiteCandidate {
  eventId: string
  title: string
  startAt: number
  tagId: string | null
  projectId: string | null
  completed: boolean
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
  const depsGraph = new Map<string, readonly string[]>()
  for (const [id, auto] of Object.entries(input.automationsByEventId)) {
    depsGraph.set(id, auto.dependsOnEventIds ?? [])
  }

  const candidates: PrerequisiteCandidate[] = []
  for (const ev of input.events) {
    if (!ev.eventId || ev.eventId === selfId) continue
    if (selectedSet.has(ev.eventId)) continue
    const auto = input.automationsByEventId[ev.eventId]
    if (ev.allDay && !auto) continue
    if (selfId && wouldCreateDependencyCycle(selfId, [...input.selectedDepIds, ev.eventId], depsGraph)) {
      continue
    }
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

  candidates.sort((a, b) => rankOf(a) - rankOf(b) || b.startAt - a.startAt || a.title.localeCompare(b.title))
  return candidates
}
