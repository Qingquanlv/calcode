import type { GithubAuthStatus, WorkItemSourceKind } from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import type { GhExecFn } from '../services/github-trigger-source'
import type { resolveProjectRemoteSource } from '../services/project-git-service'

export interface WorkItemSourceQuery {
  /** Repository path (`owner/repo`, `gitlab.example.com/group/repo`) or tracker project key (`PROJ`). */
  scope?: string
  kind?: 'all' | 'issue' | 'pr'
  state?: 'open' | 'closed' | 'all'
  labels?: string[]
  /** Supports `'@me'` where the source CLI/API recognizes it. */
  assignee?: string
  query?: string
  limit?: number
}

export interface NormalizedWorkItemSummary {
  sourceKind: WorkItemSourceKind
  host: string | null
  /** Repository path or tracker project key. */
  scope: string
  kind: 'issue' | 'pr'
  /** Display/lookup key such as `'#42'`, `'!7'`, or `'PROJ-123'`. */
  itemKey: string
  /** Numeric issue/PR/MR number for code-host trackers (omitted for non-numeric trackers like Jira). */
  number?: number
  /** Canonical deduplication key, e.g. `'owner/repo#42'` or `'jira:acme.atlassian.net/PROJ-123'`. */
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
  /** Optional linked CalCode local project metadata when resolved from bindings/remotes. */
  projectId?: string | null
  projectName?: string | null
}

export interface NormalizedWorkItemDetail extends Omit<NormalizedWorkItemSummary, 'bodyPreview'> {
  body: string
  comments: Array<{ author: string; createdAt: string; body: string }>
}

export interface WorkItemListResult {
  ok: boolean
  items: NormalizedWorkItemSummary[]
  queriedScopes?: string[]
  warnings: string[]
  error?: string
}

export interface WorkItemDetailResult {
  ok: boolean
  item?: NormalizedWorkItemDetail
  error?: string
}

export interface WorkItemSource {
  readonly kind: WorkItemSourceKind
  readonly displayName: string
  readonly supportsPullRequests: boolean
  readonly supportsCi: boolean
  normalizeSourceRef(raw: string): string
  checkAuth(opts?: { host?: string }): Promise<GithubAuthStatus>
  listWorkItems(query: WorkItemSourceQuery): Promise<WorkItemListResult>
  getWorkItem(input: {
    host?: string | null
    scope: string
    kind: 'issue' | 'pr'
    itemKey: string
  }): Promise<WorkItemDetailResult>
}

export interface WorkItemSourceDeps {
  cache: AppCacheDb
  ghCliPath?: string
  glabCliPath?: string
  ghExecFn?: GhExecFn
  glabExecFn?: GhExecFn
  resolveRemoteSource?: typeof resolveProjectRemoteSource
}
