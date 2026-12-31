import type {
  AgentEffortLevel,
  BoardSnapshot,
  CachedSummary,
  CalendarAutomationSnapshot,
  CalendarChatMutationAction,
  CalendarEventAutomation,
  CalendarUndoEntry,
  DashboardQueryInput,
  DashboardSnapshot,
  GanttRow,
  RepositoryProvider,
  SessionIndexItem,
  SessionRuntimeState,
  TagRecord,
  TaskChatActiveSkill,
  TaskChatMessage,
  ToolType,
  WorktreeMode
} from '../../../shared/types'
import { AGENT_DEFAULT_MODEL_ID, LAUNCHER_TOOLS } from '../../../shared/agents'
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
import { resolveTagSharedDir } from '../tag-shared-dir'
import type { TaskDeliveryVerifier } from '../task-delivery-verifier'
import type { TriageQueueService } from '../triage-queue-service'
import type { WorkTaskService } from '../work-task-service'

export interface ToolExecutionContext {
  cache: AppCacheDb
  settingsStore: SettingsStore
  memoryStore?: MemoryStore
  userMessage?: Pick<TaskChatMessage, 'id' | 'threadId' | 'content'>
  workTaskService?: WorkTaskService
  calendarSessionScheduler?: CalendarSessionScheduler
  taskDeliveryVerifier?: TaskDeliveryVerifier
  outboxService?: AutomationOutboxService
  triageQueueService?: TriageQueueService
  tagSharedBaseDir?: string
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
  delegationResults?: Array<{ request: unknown; result: unknown }>
  onboardingExample?: number
}

export function notifyAutomationSaved(ctx: Pick<ToolExecutionContext, 'onAutomationSaved'>): void {
  try {
    ctx.onAutomationSaved?.()
  } catch {
    // The write has already committed. A closed window must not cause a retry.
  }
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
  if (typeof value === 'number' && Number.isFinite(new Date(value).getTime())) {
    return value
  }
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim()
    // Date.parse silently rolls February 30 into March and treats a bare date as UTC.
    const date = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]|$)/.exec(text)
    if (!date) return null
    const [year, month, day] = date.slice(1).map(Number)
    const local = new Date(year, month - 1, day)
    if (local.getFullYear() !== year || local.getMonth() !== month - 1 || local.getDate() !== day) return null
    if (text.length === 10) return local.getTime()
    const ms = Date.parse(text)
    if (Number.isFinite(ms)) return ms
  }
  return null
}

export const CHAT_AGENT_PARAMETER = {
  type: 'string',
  enum: [...LAUNCHER_TOOLS],
  description: '智能体 ID。Antigravity Client / AGY Client 使用 antigravity，AGY CLI 使用 agy。'
}

export const CHAT_AGENT_MODEL_PARAMETER = {
  type: 'string',
  description: '可选，智能体模型名（传 default 或空字符串恢复默认）'
}

export const CHAT_AGENT_EFFORT_PARAMETER = {
  type: 'string',
  enum: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
  description: '可选，推理强度（传 default 恢复默认）'
}

export const CHAT_WORKTREE_MODE_PARAMETER = {
  type: 'string',
  enum: ['isolated', 'tag_shared'],
  description: '可选，Worktree 模式：isolated 独立分支（默认）或 tag_shared 同标签共享分支'
}

export const CHAT_ALLOW_EARLY_START_PARAMETER = {
  type: 'boolean',
  description: '可选，前置依赖完成且并发空闲时是否允许不等 startAt 提前开始'
}

export const CHAT_DEPENDS_ON_PARAMETER = {
  type: 'array',
  items: { type: 'string' },
  description: '可选，前置依赖日程 eventId 列表（空数组清空依赖）'
}

export function parseDependsOnArg(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
}

export function tryResolveTagSharedDir(
  tagId: string | null | undefined,
  baseDir?: string
): string | undefined {
  if (!tagId) return undefined
  try {
    return resolveTagSharedDir(tagId, baseDir)
  } catch {
    return undefined
  }
}

export function formatAutomationFields(auto: CalendarEventAutomation | null | undefined) {
  return {
    agentTool: auto?.agentTool ?? null,
    agentModel: auto?.agentModel ?? null,
    agentEffort: auto?.agentEffort ?? null,
    autoCreateSession: Boolean(auto?.autoCreateSession),
    launchMode: auto?.launchMode ?? 'scheduled',
    allowEarlyStart: Boolean(auto?.allowEarlyStart),
    dependsOnEventIds: auto?.dependsOnEventIds ?? [],
    createWorktree: Boolean(auto?.createWorktree),
    worktreeMode: auto?.worktreeMode ?? 'isolated',
    baseBranch: auto?.baseBranch ?? null,
    executionSkill: auto?.executionSkill ?? null
  }
}

export function resolveChatAgent(value: unknown) {
  if (value == null || value === '') return null
  const name = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (/^(agy|antigravity)[ _-]client$/.test(name)) return 'antigravity'
  if (/^(agy|antigravity)[ _-]cli$/.test(name)) return 'agy'
  const tool = LAUNCHER_TOOLS.find(candidate => candidate === name)
  if (!tool) throw new Error(t('无法识别智能体，请核对 agentTool。'))
  return tool
}

const VALID_CHAT_EFFORTS = new Set<AgentEffortLevel>(['default', 'low', 'medium', 'high', 'xhigh', 'max'])

export function normalizeChatAgentModel(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'string') throw new Error(t('任务参数无效，请检查模型、推理强度或执行技能设置'))
  const trimmed = raw.trim()
  if (!trimmed || trimmed === AGENT_DEFAULT_MODEL_ID) return null
  if (trimmed.length > 128) throw new Error(t('任务参数无效，请检查模型、推理强度或执行技能设置'))
  return trimmed
}

export function normalizeChatAgentEffort(raw: unknown): AgentEffortLevel | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null || raw === '') return null
  if (typeof raw !== 'string') throw new Error(t('任务参数无效，请检查模型、推理强度或执行技能设置'))
  const normalized = raw.trim().toLowerCase() as AgentEffortLevel
  if (!VALID_CHAT_EFFORTS.has(normalized)) {
    throw new Error(t('任务参数无效，请检查模型、推理强度或执行技能设置'))
  }
  return normalized === 'default' ? null : normalized
}

export function normalizeChatExecutionSkill(raw: unknown): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'string') throw new Error(t('任务参数无效，请检查模型、推理强度或执行技能设置'))
  const trimmed = raw.trim()
  return trimmed ? trimmed.slice(0, 128) : null
}

export function normalizeChatWorktreeMode(raw: unknown): WorktreeMode | undefined {
  if (raw === undefined) return undefined
  if (raw === 'isolated' || raw === 'tag_shared') return raw
  throw new Error(t('工作树模式必须是 isolated 或 tag_shared。'))
}

export function snapshotCalendarAutomation(auto: CalendarEventAutomation): CalendarAutomationSnapshot {
  return {
    projectId: auto.projectId ?? null,
    projectName: auto.projectName ?? null,
    projectPath: auto.projectPath ?? null,
    workerId: auto.workerId ?? null,
    tagId: auto.tagId ?? null,
    tagName: auto.tagName ?? null,
    priority: auto.priority,
    ...(auto.sourceKind ? { sourceKind: auto.sourceKind } : {}),
    sourceRef: auto.sourceRef ?? null,
    sourceUrl: auto.sourceUrl ?? null,
    description: auto.description ?? null,
    agentTool: auto.agentTool ?? null,
    agentModel: auto.agentModel ?? null,
    agentEffort: auto.agentEffort ?? null,
    autoCreateSession: Boolean(auto.autoCreateSession),
    allowEarlyStart: Boolean(auto.allowEarlyStart),
    dependsOnEventIds: [...(auto.dependsOnEventIds ?? [])],
    createWorktree: Boolean(auto.createWorktree),
    worktreeMode: auto.worktreeMode,
    baseBranch: auto.baseBranch ?? null,
    launchMode: auto.launchMode ?? 'scheduled',
    bindingId: auto.bindingId ?? null,
    preRunPrompt: auto.preRunPrompt ?? null,
    executionSkill: auto.executionSkill ?? null,
    ...(auto.deliveryMode ? { deliveryMode: auto.deliveryMode } : {}),
    ...(auto.status === 'pending' ||
    auto.status === 'queued' ||
    auto.status === 'missed' ||
    auto.status === 'failed'
      ? { status: auto.status }
      : {})
  }
}

export function resolveChatProject(cache: AppCacheDb, args: Record<string, unknown>, matchName: boolean) {
  const id = typeof args.projectId === 'string' ? args.projectId.trim() : ''
  const name = typeof args.projectName === 'string' ? args.projectName.trim() : ''
  if (id || (args.projectId != null && typeof args.projectId !== 'string')) {
    const project = cache.getProjectById(id)
    if (!project || (name && project.name.toLowerCase() !== name.toLowerCase())) {
      throw new Error(t('项目 ID 无效或与项目名不符，请先查询项目列表。'))
    }
    return project.id
  }
  if (!matchName || !name) return null
  const matches = cache.listProjects().filter(p => p.name.toLowerCase() === name.toLowerCase())
  if (matches.length > 1) throw new Error(t('存在同名项目，请指定 projectId。'))
  if (!matches.length && (args.agentTool || args.autoCreateSession === true || args.createWorktree === true)) {
    throw new Error(t('项目 ID 无效或与项目名不符，请先查询项目列表。'))
  }
  return matches[0]?.id ?? null
}

function normalizeChatTagName(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ').toLowerCase()
}

export interface ParsedChatTagArgs {
  tagId: string | null
  tagName: string | null
  explicitClear: boolean
}

export function parseChatTagArgs(
  args: Record<string, unknown>,
  opts?: { allowLegacyTaskId?: boolean; allowClear?: boolean }
): ParsedChatTagArgs {
  const hasTagIdKey =
    args.tagId !== undefined || (opts?.allowLegacyTaskId === true && args.taskId !== undefined)
  const rawTagIdValue =
    args.tagId !== undefined
      ? args.tagId
      : opts?.allowLegacyTaskId === true
        ? args.taskId
        : undefined
  if (rawTagIdValue !== undefined && rawTagIdValue !== null && typeof rawTagIdValue !== 'string') {
    throw new Error(t('未找到指定的标签'))
  }
  const tagId = typeof rawTagIdValue === 'string' && rawTagIdValue.trim() ? rawTagIdValue.trim() : null

  const hasTagNameKey = args.tagName !== undefined
  if (args.tagName !== undefined && args.tagName !== null && typeof args.tagName !== 'string') {
    throw new Error(t('标签名称不能为空'))
  }
  const tagName =
    typeof args.tagName === 'string' && args.tagName.trim()
      ? args.tagName.trim().slice(0, 80)
      : null

  const explicitClear = Boolean(opts?.allowClear && !tagId && !tagName && (hasTagIdKey || hasTagNameKey))
  return { tagId, tagName, explicitClear }
}

/**
 * Read-only lookup for a chat tool's tag arguments. Validates `tagId`, rejects
 * tagId/tagName or cross-project conflicts, and reuses an existing tag by normalized
 * name without writing to SQLite.
 */
export function findExistingChatTag(
  cache: AppCacheDb,
  parsed: ParsedChatTagArgs,
  projectId: string | null
): TagRecord | null {
  if (parsed.tagId) {
    const existing = cache.getTag(parsed.tagId)
    if (!existing) throw new Error(t('未找到指定的标签'))
    if (
      parsed.tagName &&
      normalizeChatTagName(parsed.tagName) !== normalizeChatTagName(existing.name)
    ) {
      throw new Error(t('标签 ID 无效或与标签名不符，请先核对标签列表。'))
    }
    if (existing.projectId && projectId && existing.projectId !== projectId) {
      throw new Error(t('项目或标签已失效'))
    }
    return existing
  }
  if (!parsed.tagName) return null

  const sameScope = cache.findDuplicateTag(parsed.tagName, projectId)
  if (sameScope) return sameScope

  if (projectId !== null) {
    const globalMatch = cache.findDuplicateTag(parsed.tagName, null)
    if (globalMatch) return globalMatch
    return null
  }

  const normalized = normalizeChatTagName(parsed.tagName)
  const allMatches = cache
    .listTags()
    .filter((tag) => normalizeChatTagName(tag.name) === normalized)
  return allMatches.length === 1 ? allMatches[0] : null
}

/**
 * Resolves an existing Tag or creates a new one inside the caller's SQLite transaction.
 * Never mutates scheduling or launch state.
 */
export function resolveOrCreateChatTag(
  cache: AppCacheDb,
  parsed: ParsedChatTagArgs,
  scope: { projectId: string | null; projectName?: string | null }
): { tag: TagRecord | null; createdTagId?: string; explicitClear: boolean } {
  const existing = findExistingChatTag(cache, parsed, scope.projectId)
  if (existing) {
    return { tag: existing, explicitClear: false }
  }
  if (!parsed.tagName) {
    return { tag: null, explicitClear: parsed.explicitClear }
  }
  const created = cache.upsertTag({
    name: parsed.tagName,
    projectId: scope.projectId,
    projectName: scope.projectName ?? null
  })
  return { tag: created, createdTagId: created.id, explicitClear: false }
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
  if (input.tagId && !existingTag) throw new Error(t('未找到指定的标签'))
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
    const events = cache.getEffectiveCalendarEvents(new Set(openMatches.map(task => task.eventId)))
    const eventById = new Map(events.map(e => [e.eventId, e]))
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
