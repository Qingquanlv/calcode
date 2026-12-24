import { getLocale, t } from '../../shared/i18n'
import { pad2 } from '../../shared/format'
import { isSubtaskClosed } from '../../shared/calendar-events'
import {
  githubThreadKey,
  normalizeGitlabHost,
  repositoryKey
} from '../../shared/github'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  RepositoryProvider
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import {
  createDefaultWorkItemSourceRegistry,
  type WorkItemSourceRegistry
} from '../providers/source-registry'
import type { GhExecFn } from './github-trigger-source'
import { resolveProjectRemoteSource } from './project-git-service'

export type RepoWorkItemLocalStatus =
  | 'unscheduled'
  | 'scheduled'
  | 'running'
  | 'waiting_human'
  | 'in_review'
  | 'completed'

export interface RepoWorkItemSummary {
  provider: RepositoryProvider
  host: string | null
  repo: string
  kind: 'issue' | 'pr'
  number: number
  sourceRef: string
  title: string
  state: 'open' | 'closed'
  author: string
  assignees: string[]
  labels: string[]
  url: string
  updatedAt: string
  bodyPreview: string
  sourceBranch?: string | null
  targetBranch?: string | null
  isDraft?: boolean
  localStatus: RepoWorkItemLocalStatus
  tagId: string | null
  calendarEventId: string | null
  scheduledRange: string | null
  projectId: string | null
  projectName: string | null
}

export interface RepoWorkItemDetail extends Omit<RepoWorkItemSummary, 'bodyPreview'> {
  body: string
  comments: Array<{ author: string; createdAt: string; body: string }>
}

export interface RepoWorkItemsDeps {
  cache: AppCacheDb
  ghCliPath?: string
  glabCliPath?: string
  ghExecFn?: GhExecFn
  glabExecFn?: GhExecFn
  resolveRemoteSource?: typeof resolveProjectRemoteSource
  sourceRegistry?: WorkItemSourceRegistry
  nowMs?: number
}

interface LocalStatusTarget {
  provider: RepositoryProvider
  projectId: string | null
  projectName: string | null
}

function formatScheduledRange(ev: CalendarEventItem): string {
  const s = new Date(ev.startAt)
  const e = new Date(ev.endAt)
  const datePart = s.toLocaleDateString(getLocale(), { month: 'numeric', day: 'numeric' })
  if (ev.allDay) return `${datePart} ${t('全天')}`
  return `${datePart} ${pad2(s.getHours())}:${pad2(s.getMinutes())}-${pad2(e.getHours())}:${pad2(e.getMinutes())}`
}

interface LocalStatusIndex {
  automationsByThreadKey: Map<string, CalendarEventAutomation[]>
  eventsById: Map<string, CalendarEventItem>
}

function buildLocalStatusIndex(cache: AppCacheDb): LocalStatusIndex {
  const automationsByThreadKey = new Map<string, CalendarEventAutomation[]>()
  for (const auto of cache.listCalendarAutomations()) {
    if (!auto.sourceRef || (auto.sourceKind !== 'github' && auto.sourceKind !== 'gitlab')) continue
    const key = `${auto.sourceKind}:${githubThreadKey(auto.sourceRef)}`
    const list = automationsByThreadKey.get(key) ?? []
    list.push(auto)
    automationsByThreadKey.set(key, list)
  }

  const eventsById = new Map(cache.getEffectiveCalendarEvents().map((ev) => [ev.eventId, ev]))
  return { automationsByThreadKey, eventsById }
}

function pickLocalStatusForSubtasks(openSubtasks: CalendarEventAutomation[]): RepoWorkItemLocalStatus {
  if (openSubtasks.length === 0) return 'unscheduled'
  if (openSubtasks.some((s) => s.status === 'running' || s.status === 'preparing' || s.runState === 'running')) {
    return 'running'
  }
  if (
    openSubtasks.some(
      (s) =>
        s.runState === 'waiting_human' ||
        s.status === 'failed' ||
        s.status === 'interrupted' ||
        s.runState === 'failed'
    )
  ) {
    return 'waiting_human'
  }
  if (
    openSubtasks.some(
      (s) => s.runState === 'in_review' || s.runState === 'ready' || s.prUrl != null || s.prNumber != null
    )
  ) {
    return 'in_review'
  }
  return 'scheduled'
}

function annotateLocalStatus(
  index: LocalStatusIndex,
  entry: LocalStatusTarget,
  sourceRef: string
): Pick<
  RepoWorkItemSummary,
  'localStatus' | 'tagId' | 'calendarEventId' | 'scheduledRange' | 'projectId' | 'projectName'
> {
  const candidates = (
    index.automationsByThreadKey.get(`${entry.provider}:${githubThreadKey(sourceRef)}`) ?? []
  ).filter(
    (item) => item.projectId === entry.projectId || item.projectId === null || entry.projectId === null
  )
  const sorted = [...candidates].sort((a, b) => {
    const aProj = a.projectId === entry.projectId ? 0 : a.projectId === null ? 1 : 2
    const bProj = b.projectId === entry.projectId ? 0 : b.projectId === null ? 1 : 2
    if (aProj !== bProj) return aProj - bProj
    const aOpen = !isSubtaskClosed(a) ? 0 : a.runState === 'completed' ? 1 : 2
    const bOpen = !isSubtaskClosed(b) ? 0 : b.runState === 'completed' ? 1 : 2
    if (aOpen !== bOpen) return aOpen - bOpen
    return b.updatedAt - a.updatedAt
  })

  if (sorted.length === 0) {
    return {
      localStatus: 'unscheduled',
      tagId: null,
      calendarEventId: null,
      scheduledRange: null,
      projectId: entry.projectId,
      projectName: entry.projectName
    }
  }

  const openSubtasks = sorted.filter((s) => !isSubtaskClosed(s))
  let localStatus: RepoWorkItemLocalStatus = 'unscheduled'
  if (openSubtasks.length > 0) {
    localStatus = pickLocalStatusForSubtasks(openSubtasks)
  } else if (sorted.some((s) => s.runState === 'completed')) {
    localStatus = 'completed'
  }

  const primary = openSubtasks[0] ?? sorted[0]!
  const primaryEvent = index.eventsById.get(primary.eventId) ?? null

  return {
    localStatus,
    tagId: primary.tagId ?? null,
    calendarEventId: primary.eventId,
    scheduledRange: primaryEvent ? formatScheduledRange(primaryEvent) : null,
    projectId: primary.projectId ?? entry.projectId,
    projectName: primary.projectName ?? entry.projectName
  }
}

export async function listRepoWorkItems(
  deps: RepoWorkItemsDeps,
  args: {
    repo?: string
    kind?: 'all' | 'issue' | 'pr'
    state?: 'open' | 'closed' | 'all'
    labels?: string[]
    assignee?: string
    query?: string
    limit?: number
  }
): Promise<{
  ok: boolean
  items: RepoWorkItemSummary[]
  queriedRepos: string[]
  warnings: string[]
  error?: string
}> {
  const registry = deps.sourceRegistry ?? createDefaultWorkItemSourceRegistry(deps)
  const rawRepo = (args.repo ?? '').trim()
  const limit = Math.max(1, Math.min(50, Math.round(args.limit ?? 20)))
  const sources = registry.list()

  const sourceResults = await Promise.all(
    sources.map((source) =>
      source.listWorkItems({
        scope: rawRepo || undefined,
        kind: args.kind,
        state: args.state,
        labels: args.labels,
        assignee: args.assignee,
        query: args.query,
        limit
      })
    )
  )

  const queriedRepos: string[] = []
  const warnings: string[] = []
  const items: RepoWorkItemSummary[] = []
  const index = buildLocalStatusIndex(deps.cache)
  let anyMatchedScope = false

  for (const res of sourceResults) {
    if (!res.ok) continue
    const scopes = res.queriedScopes ?? []
    if (scopes.length > 0 || res.items.length > 0) {
      anyMatchedScope = true
    }
    queriedRepos.push(...scopes)
    warnings.push(...res.warnings)

    for (const item of res.items) {
      if (item.sourceKind !== 'github' && item.sourceKind !== 'gitlab') continue
      if (typeof item.number !== 'number') continue
      items.push({
        provider: item.sourceKind,
        host: item.host,
        repo: item.scope,
        kind: item.kind,
        number: item.number,
        sourceRef: item.sourceRef,
        title: item.title,
        state: item.state,
        author: item.author,
        assignees: item.assignees,
        labels: item.labels,
        url: item.url,
        updatedAt: item.updatedAt,
        bodyPreview: item.bodyPreview,
        sourceBranch: item.sourceBranch,
        targetBranch: item.targetBranch,
        isDraft: item.isDraft,
        ...annotateLocalStatus(
          index,
          {
            provider: item.sourceKind,
            projectId: item.projectId ?? null,
            projectName: item.projectName ?? null
          },
          item.sourceRef
        )
      })
    }
  }

  if (!anyMatchedScope) {
    if (rawRepo) {
      return {
        ok: false,
        items: [],
        queriedRepos: [],
        warnings: [],
        error: t(
          '仓库「{0}」未在 CalCode 白名单中，请先在「自动化 → 项目与仓库」添加绑定或本地项目',
          rawRepo
        )
      }
    }
    return {
      ok: false,
      items: [],
      queriedRepos: [],
      warnings: [],
      error: t(
        '当前暂无已登记的 GitHub 或 GitLab 仓库，请先在「自动化 → 项目与仓库」添加绑定或本地项目'
      )
    }
  }

  items.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))

  return {
    ok: true,
    items: items.slice(0, limit),
    queriedRepos,
    warnings
  }
}

export async function getRepoWorkItem(
  deps: RepoWorkItemsDeps,
  args: {
    provider: RepositoryProvider
    host?: string | null
    repo: string
    kind: 'issue' | 'pr'
    number: number
  }
): Promise<{ ok: boolean; item?: RepoWorkItemDetail; error?: string }> {
  if (args.provider !== 'github' && args.provider !== 'gitlab') {
    return { ok: false, error: t('provider 必须为 github 或 gitlab，kind 必须为 issue 或 pr') }
  }
  if (args.kind !== 'issue' && args.kind !== 'pr') {
    return { ok: false, error: t('provider 必须为 github 或 gitlab，kind 必须为 issue 或 pr') }
  }
  if (!args.repo?.trim() || !Number.isSafeInteger(args.number) || args.number <= 0) {
    return { ok: false, error: t('缺少有效 repo / number') }
  }

  const registry = deps.sourceRegistry ?? createDefaultWorkItemSourceRegistry(deps)
  const source = registry.get(args.provider)
  if (!source) {
    return { ok: false, error: t('provider 必须为 github 或 gitlab，kind 必须为 issue 或 pr') }
  }

  const fetched = await source.getWorkItem({
    host: args.host,
    scope: args.repo,
    kind: args.kind,
    itemKey: `${args.provider === 'gitlab' && args.kind === 'pr' ? '!' : '#'}${args.number}`
  })

  if (!fetched.ok || !fetched.item) {
    return { ok: false, error: fetched.error || t('请求失败') }
  }

  const detail = fetched.item
  const index = buildLocalStatusIndex(deps.cache)
  return {
    ok: true,
    item: {
      provider: args.provider,
      host: detail.host,
      repo: detail.scope,
      kind: detail.kind,
      number: detail.number ?? args.number,
      sourceRef: detail.sourceRef,
      title: detail.title,
      state: detail.state,
      author: detail.author,
      assignees: detail.assignees,
      labels: detail.labels,
      url: detail.url,
      updatedAt: detail.updatedAt,
      sourceBranch: detail.sourceBranch,
      targetBranch: detail.targetBranch,
      isDraft: detail.isDraft,
      body: detail.body,
      comments: detail.comments,
      ...annotateLocalStatus(
        index,
        {
          provider: args.provider,
          projectId: detail.projectId ?? null,
          projectName: detail.projectName ?? null
        },
        detail.sourceRef
      )
    }
  }
}
