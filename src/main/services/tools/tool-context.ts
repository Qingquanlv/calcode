import type {
  BoardSnapshot,
  CachedSummary,
  CalendarChatMutationAction,
  CalendarUndoEntry,
  DashboardQueryInput,
  DashboardSnapshot,
  GanttRow,
  RepositoryProvider,
  SessionIndexItem,
  SessionRuntimeState,
  TagRecord,
  TaskChatActiveSkill,
  ToolType
} from '../../../shared/types'
import { getLocale, t } from '../../../shared/i18n'
import { pad2 } from '../../../shared/format'
import { isSubtaskClosed } from '../../../shared/calendar-events'
import { githubThreadKey, repositoryKey } from '../../../shared/github'
import type { AppCacheDb } from '../../db/app-cache'
import type { AutomationOutboxService } from '../automation-outbox-service'
import type { CalendarSessionScheduler } from '../calendar-session-scheduler'
import type { GhExecFn } from '../github-trigger-source'
import type { MemoryStore } from '../memory-store'
import type { resolveProjectRemoteSource } from '../project-git-service'
import { redactSecrets } from '../secret-redaction'
import type { SettingsStore } from '../settings-store'
import type { TaskDeliveryVerifier } from '../task-delivery-verifier'
import type { WorkTaskService } from '../work-task-service'

export interface ToolExecutionContext {
  cache: AppCacheDb
  settingsStore: SettingsStore
  memoryStore?: MemoryStore
  workTaskService?: WorkTaskService
  calendarSessionScheduler?: CalendarSessionScheduler
  taskDeliveryVerifier?: TaskDeliveryVerifier
  outboxService?: AutomationOutboxService
  defaultWindowStart: number
  defaultWindowEnd: number
  nowMs: number
  getBoard: (windowStart: number, windowEnd: number) => Promise<BoardSnapshot>
  getSessionDetail: (
    tool: ToolType,
    sessionId: string
  ) => Promise<{ state: SessionRuntimeState | null; summary: CachedSummary | null }>
  searchSessions: (query: string, tool?: ToolType) => Promise<SessionIndexItem[]>
  getDashboardSnapshot?: (input: DashboardQueryInput) => Promise<DashboardSnapshot>
  ghExecFn?: GhExecFn
  glabExecFn?: GhExecFn
  resolveRemoteSource?: typeof resolveProjectRemoteSource
  // Collectors populated during a turn
  seenRows: Map<string, GanttRow>
  calendarActions: CalendarChatMutationAction[]
  undoEntries: CalendarUndoEntry[]
  loadedSkill: TaskChatActiveSkill | null
  onSkillLoaded?: (skill: TaskChatActiveSkill) => void
  onAutomationSaved?: () => void
  createdCalendarEventIds?: string[]
  onboardingExample?: number
}

export function clipText(raw: string | undefined | null, maxLen: number): string {
  if (!raw) return ''
  const compact = redactSecrets(raw).replace(/\s+/g, ' ').trim()
  if (compact.length <= maxLen) return compact
  return `${compact.slice(0, maxLen)}…`
}

export function formatLocalIso(ms: number): string {
  const d = new Date(ms)
  const tzOffsetMin = -d.getTimezoneOffset()
  const sign = tzOffsetMin >= 0 ? '+' : '-'
  const absMin = Math.abs(tzOffsetMin)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}${sign}${pad2(Math.floor(absMin / 60))}:${pad2(absMin % 60)}`
}

export function formatShortRange(startAt: number, endAt: number, allDay?: boolean): string {
  const s = new Date(startAt)
  const e = new Date(endAt)
  const datePart = s.toLocaleDateString(getLocale(), { month: 'numeric', day: 'numeric' })
  if (allDay) return `${datePart} ${t('全天')}`
  return `${datePart} ${pad2(s.getHours())}:${pad2(s.getMinutes())}-${pad2(e.getHours())}:${pad2(e.getMinutes())}`
}

export function parseTimestampArg(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value.trim())
    if (Number.isFinite(ms)) return ms
  }
  return null
}

export type SourceRefDedupResult =
  | {
      blocked: true
      existingScheduledEvents: Array<{
        eventId: string
        title: string
        startAt: string | null
        endAt: string | null
        status: string
        runState: string | null
      }>
    }
  | {
      blocked: false
      existingTagId: string | null
      existingTagName: string | null
      effectiveSourceKind: 'manual' | RepositoryProvider
      normalizedSourceRef: string | null
      resolvedProjectId: string | null
      resolvedBindingId: string | null
    }

function extractSourceRefRepoPrefix(normalizedSourceRef: string): string | null {
  const match = /^(?<repo>.+?)(?:[#!]\d+|:ci:.+)$/.exec(normalizedSourceRef)
  return match?.groups?.repo ? match.groups.repo.toLowerCase() : null
}

function findBindingForSourceRef(
  cache: AppCacheDb,
  sourceKind: RepositoryProvider,
  normalizedSourceRef: string
) {
  const repoPrefix = extractSourceRefRepoPrefix(normalizedSourceRef)
  if (!repoPrefix) return null
  for (const binding of cache.listGithubBindings()) {
    if ((binding.provider ?? 'github') !== sourceKind) continue
    try {
      if (repositoryKey(binding).toLowerCase() === repoPrefix) {
        return binding
      }
    } catch {
      // Ignore malformed legacy binding rows
    }
  }
  return null
}

export function parseSafeSourceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  return /^https?:\/\//i.test(trimmed) ? trimmed : null
}

/**
 * Deterministic sourceRef deduplication shared by `create_calendar_event` and `submit_automation_task`.
 * Blocks creating another calendar task when an open task for the same normalized `sourceRef`
 * already exists and `tagId` was not explicitly passed.
 */
export function resolveOrBlockSourceRefTask(
  cache: AppCacheDb,
  input: {
    sourceKind?: unknown
    sourceRef?: unknown
    tagId?: string | null
    projectId?: string | null
  }
): SourceRefDedupResult {
  const rawKind = input.sourceKind
  const trimmedRef = typeof input.sourceRef === 'string' ? input.sourceRef.trim() : ''
  const existingTag: TagRecord | null = input.tagId ? cache.getTag(input.tagId) : null
  if (!trimmedRef) {
    return {
      blocked: false,
      existingTagId: existingTag?.id ?? null,
      existingTagName: existingTag?.name ?? null,
      effectiveSourceKind: rawKind === 'github' || rawKind === 'gitlab' ? rawKind : 'manual',
      normalizedSourceRef: null,
      resolvedProjectId: input.projectId ?? existingTag?.projectId ?? null,
      resolvedBindingId: null
    }
  }

  const normalizedSourceRef = githubThreadKey(trimmedRef)
  const effectiveSourceKind: 'manual' | RepositoryProvider =
    rawKind === 'github' || rawKind === 'gitlab' || rawKind === 'manual'
      ? rawKind
      : normalizedSourceRef.startsWith('gitlab:')
        ? 'gitlab'
        : 'github'

  const matchedBinding =
    effectiveSourceKind === 'github' || effectiveSourceKind === 'gitlab'
      ? findBindingForSourceRef(cache, effectiveSourceKind, normalizedSourceRef)
      : null

  if (input.tagId) {
    return {
      blocked: false,
      existingTagId: existingTag?.id ?? input.tagId,
      existingTagName: existingTag?.name ?? null,
      effectiveSourceKind,
      normalizedSourceRef,
      resolvedProjectId: input.projectId ?? existingTag?.projectId ?? matchedBinding?.projectId ?? null,
      resolvedBindingId: matchedBinding?.id ?? null
    }
  }

  const resolvedProjectId = input.projectId ?? matchedBinding?.projectId ?? null

  let openMatches =
    effectiveSourceKind === 'github' || effectiveSourceKind === 'gitlab'
      ? cache.findOpenTasksBySourceRef(normalizedSourceRef, resolvedProjectId, effectiveSourceKind)
      : cache
          .listCalendarAutomations()
          .filter(
            (a) =>
              !isSubtaskClosed(a) &&
              a.sourceKind === 'manual' &&
              githubThreadKey(a.sourceRef ?? '') === normalizedSourceRef
          )

  if (openMatches.length === 0 && !input.projectId && (effectiveSourceKind === 'github' || effectiveSourceKind === 'gitlab')) {
    openMatches = cache
      .listCalendarAutomations()
      .filter(
        (a) =>
          !isSubtaskClosed(a) &&
          a.sourceKind === effectiveSourceKind &&
          githubThreadKey(a.sourceRef ?? '') === normalizedSourceRef
      )
  }

  if (openMatches.length >= 1) {
    const eventById = new Map(cache.getEffectiveCalendarEvents().map((e) => [e.eventId, e]))
    return {
      blocked: true,
      existingScheduledEvents: openMatches.map((sub) => {
        const ev = eventById.get(sub.eventId)
        return {
          eventId: sub.eventId,
          title: ev?.title ?? sub.tagName ?? sub.eventId,
          startAt: ev ? formatLocalIso(ev.startAt) : null,
          endAt: ev ? formatLocalIso(ev.endAt) : null,
          status: sub.status,
          runState: sub.runState ?? null
        }
      })
    }
  }

  return {
    blocked: false,
    existingTagId: null,
    existingTagName: null,
    effectiveSourceKind,
    normalizedSourceRef,
    resolvedProjectId,
    resolvedBindingId: matchedBinding?.id ?? null
  }
}
