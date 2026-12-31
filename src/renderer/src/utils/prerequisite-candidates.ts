import { filterPrerequisiteCandidates as filterSharedPrerequisiteCandidates } from '../../../shared/task-dependencies'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  PrerequisiteCandidateItem
} from '../../../shared/types'

export type PrerequisiteCandidate = PrerequisiteCandidateItem

export function filterPrerequisiteCandidates(input: {
  currentEventId?: string | null
  selectedDepIds: readonly string[]
  selectedTagId: string | null
  selectedProjectId: string | null
  events: readonly CalendarEventItem[]
  automationsByEventId: Record<string, CalendarEventAutomation>
  completedManualEventIds?: ReadonlySet<string>
  query?: string
}): PrerequisiteCandidate[] {
  return filterSharedPrerequisiteCandidates({
    currentEventId: input.currentEventId,
    selectedDepIds: input.selectedDepIds,
    selectedTagId: input.selectedTagId,
    selectedProjectId: input.selectedProjectId,
    events: input.events,
    automations: input.automationsByEventId,
    completedManualEventIds: input.completedManualEventIds,
    query: input.query
  })
}
