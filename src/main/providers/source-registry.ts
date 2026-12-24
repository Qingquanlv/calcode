import {
  githubThreadKey,
  normalizeGitlabHost,
  repositoryKey,
  repositoryLabel
} from '../../shared/github'
import { t } from '../../shared/i18n'
import type { RepositoryProvider, WorkItemSourceKind } from '../../shared/types'
import {
  checkGithubCliStatus,
  fetchGithubWorkItemDetail,
  fetchGithubWorkItems,
  type RawRepoWorkItemSummary
} from '../services/github-trigger-source'
import {
  checkGitlabCliStatus,
  fetchGitlabWorkItemDetail,
  fetchGitlabWorkItems
} from '../services/gitlab-trigger-source'
import { resolveProjectRemoteSource } from '../services/project-git-service'
import type {
  NormalizedWorkItemSummary,
  WorkItemDetailResult,
  WorkItemListResult,
  WorkItemSource,
  WorkItemSourceDeps,
  WorkItemSourceQuery
} from './work-item-source'

export interface AllowlistedCodeHostRepo {
  canonicalKey: string
  provider: RepositoryProvider
  host: string | null
  repo: string
  projectId: string | null
  projectName: string | null
}

function buildCodeHostSourceRef(input: {
  provider: RepositoryProvider
  host?: string | null
  repo: string
  kind: 'issue' | 'pr'
  number: number
}): string {
  if (input.provider === 'gitlab') {
    const host = normalizeGitlabHost(input.host ?? undefined)
    const key = repositoryKey({ provider: 'gitlab', host, repo: input.repo })
    return `${key}${input.kind === 'pr' ? '!' : '#'}${input.number}`
  }
  return `${repositoryKey({ provider: 'github', repo: input.repo })}#${input.number}`
}

function formatCodeHostItemKey(provider: RepositoryProvider, kind: 'issue' | 'pr', number: number): string {
  if (provider === 'gitlab' && kind === 'pr') return `!${number}`
  return `#${number}`
}

function parseNumericItemKey(raw: string): number | null {
  const clean = raw.trim().replace(/^[#!]/, '')
  if (!/^\d+$/.test(clean)) return null
  const n = Number(clean)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

async function resolveAllowlistedCodeHostRepos(
  deps: WorkItemSourceDeps,
  providerFilter?: RepositoryProvider
): Promise<AllowlistedCodeHostRepo[]> {
  const { cache } = deps
  const resolveRemote = deps.resolveRemoteSource ?? resolveProjectRemoteSource
  const byKey = new Map<string, AllowlistedCodeHostRepo>()

  const projects = cache.listProjects()
  const projectById = new Map(projects.map((p) => [p.id, p]))

  // 1. All configured bindings (deduplicated by canonical repo key so 1:N workflow bindings query once)
  for (const binding of cache.listGithubBindings()) {
    const provider: RepositoryProvider = binding.provider === 'gitlab' ? 'gitlab' : 'github'
    if (providerFilter && provider !== providerFilter) continue
    let host: string | null = null
    let key: string
    try {
      host = provider === 'gitlab' ? normalizeGitlabHost(binding.host ?? undefined) : null
      key = repositoryKey({ provider, host: host ?? undefined, repo: binding.repo })
    } catch {
      continue
    }
    const canonicalKey = key.toLowerCase()
    const linkedProject = binding.projectId ? projectById.get(binding.projectId) : undefined
    const existing = byKey.get(canonicalKey)
    if (existing) {
      if (!existing.projectId && binding.projectId) {
        existing.projectId = binding.projectId
        existing.projectName = linkedProject?.name ?? binding.projectName ?? existing.projectName
      }
      continue
    }
    byKey.set(canonicalKey, {
      canonicalKey,
      provider,
      host,
      repo: binding.repo.trim(),
      projectId: binding.projectId ?? null,
      projectName: linkedProject?.name ?? binding.projectName ?? null
    })
  }

  // 2. Local projects whose git origin resolves to GitHub or GitLab
  const resolvedRemotes = await Promise.all(
    projects.map(async (project) => {
      try {
        const remote = await resolveRemote(project.rootPath)
        return { project, remote }
      } catch {
        return { project, remote: null }
      }
    })
  )

  for (const { project, remote } of resolvedRemotes) {
    if (!remote || (remote.provider !== 'github' && remote.provider !== 'gitlab')) continue
    if (providerFilter && remote.provider !== providerFilter) continue
    let host: string | null = null
    let key: string
    try {
      host = remote.provider === 'gitlab' ? normalizeGitlabHost(remote.host ?? undefined) : null
      key = repositoryKey({ provider: remote.provider, host: host ?? undefined, repo: remote.repo })
    } catch {
      continue
    }
    const canonicalKey = key.toLowerCase()
    const existing = byKey.get(canonicalKey)
    if (existing) {
      if (!existing.projectId) {
        existing.projectId = project.id
        existing.projectName = project.name
      }
      continue
    }
    byKey.set(canonicalKey, {
      canonicalKey,
      provider: remote.provider,
      host,
      repo: remote.repo.trim(),
      projectId: project.id,
      projectName: project.name
    })
  }

  return Array.from(byKey.values())
}

function repoScopeMatches(entry: AllowlistedCodeHostRepo, needle: string): boolean {
  return (
    entry.canonicalKey === needle ||
    entry.repo.toLowerCase() === needle ||
    entry.projectName?.toLowerCase() === needle ||
    repositoryLabel({
      provider: entry.provider,
      host: entry.host ?? undefined,
      repo: entry.repo
    }).toLowerCase() === needle
  )
}

function resolveCliPaths(deps: WorkItemSourceDeps): { ghCliPath?: string; glabCliPath?: string } {
  const config = deps.cache.getGithubAutomationConfig()
  return {
    ghCliPath: deps.ghCliPath ?? config.ghCliPath,
    glabCliPath: deps.glabCliPath ?? config.glabCliPath
  }
}

function createCodeHostWorkItemSource(
  provider: RepositoryProvider,
  deps: WorkItemSourceDeps
): WorkItemSource {
  const isGitlab = provider === 'gitlab'
  return {
    kind: provider,
    displayName: isGitlab ? 'GitLab' : 'GitHub',
    supportsPullRequests: true,
    supportsCi: true,

    normalizeSourceRef(raw: string): string {
      return `${provider}:${githubThreadKey(raw)}`
    },

    async checkAuth(opts?: { host?: string }) {
      const { ghCliPath, glabCliPath } = resolveCliPaths(deps)
      if (isGitlab) {
        return checkGitlabCliStatus(opts?.host, glabCliPath, deps.glabExecFn)
      }
      return checkGithubCliStatus(ghCliPath, deps.ghExecFn)
    },

    async listWorkItems(query: WorkItemSourceQuery): Promise<WorkItemListResult> {
      const allowlist = await resolveAllowlistedCodeHostRepos(deps, provider)
      const rawScope = (query.scope ?? '').trim()
      let targets: AllowlistedCodeHostRepo[]
      if (rawScope) {
        const needle = rawScope.toLowerCase()
        targets = allowlist.filter((entry) => repoScopeMatches(entry, needle))
        if (targets.length === 0) {
          return {
            ok: false,
            items: [],
            queriedScopes: [],
            warnings: [],
            error: t(
              '仓库「{0}」未在 CalCode 白名单中，请先在「自动化 → 项目与仓库」添加绑定或本地项目',
              rawScope
            )
          }
        }
      } else {
        targets = allowlist
        if (targets.length === 0) {
          return {
            ok: true,
            items: [],
            queriedScopes: [],
            warnings: []
          }
        }
      }

      const limit = Math.max(1, Math.min(50, Math.round(query.limit ?? 20)))
      const { ghCliPath, glabCliPath } = resolveCliPaths(deps)
      const warnings: string[] = []
      const queriedScopes: string[] = []
      const items: NormalizedWorkItemSummary[] = []

      const results = await Promise.all(
        targets.map(async (entry) => {
          const displayKey = repositoryKey({
            provider: entry.provider,
            host: entry.host ?? undefined,
            repo: entry.repo
          })
          const fetched: { ok: boolean; items: RawRepoWorkItemSummary[]; error?: string } = isGitlab
            ? await fetchGitlabWorkItems({
                host: entry.host,
                repo: entry.repo,
                kind: query.kind,
                state: query.state,
                labels: query.labels,
                assignee: query.assignee,
                query: query.query,
                limit,
                glabCliPath,
                execFn: deps.glabExecFn
              })
            : await fetchGithubWorkItems({
                repo: entry.repo,
                kind: query.kind,
                state: query.state,
                labels: query.labels,
                assignee: query.assignee,
                query: query.query,
                limit,
                ghCliPath,
                execFn: deps.ghExecFn
              })
          return { entry, displayKey, fetched }
        })
      )

      for (const { entry, displayKey, fetched } of results) {
        queriedScopes.push(displayKey)
        if (!fetched.ok) {
          warnings.push(`${displayKey}: ${fetched.error || t('请求失败')}`)
          continue
        }
        for (const raw of fetched.items) {
          const sourceRef = buildCodeHostSourceRef({
            provider: entry.provider,
            host: entry.host,
            repo: entry.repo,
            kind: raw.kind,
            number: raw.number
          })
          items.push({
            sourceKind: entry.provider,
            host: entry.host,
            scope: entry.repo,
            kind: raw.kind,
            itemKey: formatCodeHostItemKey(entry.provider, raw.kind, raw.number),
            number: raw.number,
            sourceRef,
            title: raw.title,
            state: raw.state,
            author: raw.author,
            assignees: raw.assignees,
            labels: raw.labels,
            url: raw.url,
            updatedAt: raw.updatedAt,
            bodyPreview: raw.bodyPreview,
            sourceBranch: raw.sourceBranch,
            targetBranch: raw.targetBranch,
            isDraft: raw.isDraft,
            projectId: entry.projectId,
            projectName: entry.projectName
          })
        }
      }

      items.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      return {
        ok: true,
        items: items.slice(0, limit),
        queriedScopes,
        warnings
      }
    },

    async getWorkItem(input): Promise<WorkItemDetailResult> {
      const number = parseNumericItemKey(input.itemKey)
      if (!input.scope?.trim() || number === null) {
        return { ok: false, error: t('缺少有效 repo / number') }
      }
      if (input.kind !== 'issue' && input.kind !== 'pr') {
        return { ok: false, error: t('provider 必须为 github 或 gitlab，kind 必须为 issue 或 pr') }
      }

      let requestedHost: string | null
      let requestedKey: string
      try {
        requestedHost = isGitlab ? normalizeGitlabHost(input.host ?? undefined) : null
        requestedKey = repositoryKey({
          provider,
          host: requestedHost ?? undefined,
          repo: input.scope
        }).toLowerCase()
      } catch (err) {
        return { ok: false, error: (err as Error).message }
      }

      const allowlist = await resolveAllowlistedCodeHostRepos(deps, provider)
      const entry = allowlist.find((item) => item.canonicalKey === requestedKey)
      if (!entry) {
        return {
          ok: false,
          error: t(
            '仓库「{0}」未在 CalCode 白名单中，请先在「自动化 → 项目与仓库」添加绑定或本地项目',
            repositoryLabel({
              provider,
              host: requestedHost ?? undefined,
              repo: input.scope
            })
          )
        }
      }

      const { ghCliPath, glabCliPath } = resolveCliPaths(deps)
      const fetched = isGitlab
        ? await fetchGitlabWorkItemDetail({
            host: entry.host,
            repo: entry.repo,
            kind: input.kind,
            number,
            glabCliPath,
            execFn: deps.glabExecFn
          })
        : await fetchGithubWorkItemDetail({
            repo: entry.repo,
            kind: input.kind,
            number,
            ghCliPath,
            execFn: deps.ghExecFn
          })

      if (!fetched.ok || !fetched.item) {
        return { ok: false, error: fetched.error || t('请求失败') }
      }

      const sourceRef = buildCodeHostSourceRef({
        provider: entry.provider,
        host: entry.host,
        repo: entry.repo,
        kind: input.kind,
        number: fetched.item.number
      })

      return {
        ok: true,
        item: {
          sourceKind: entry.provider,
          host: entry.host,
          scope: entry.repo,
          kind: fetched.item.kind,
          itemKey: formatCodeHostItemKey(entry.provider, fetched.item.kind, fetched.item.number),
          number: fetched.item.number,
          sourceRef,
          title: fetched.item.title,
          state: fetched.item.state,
          author: fetched.item.author,
          assignees: fetched.item.assignees,
          labels: fetched.item.labels,
          url: fetched.item.url,
          updatedAt: fetched.item.updatedAt,
          sourceBranch: fetched.item.sourceBranch,
          targetBranch: fetched.item.targetBranch,
          isDraft: fetched.item.isDraft,
          body: fetched.item.body,
          comments: fetched.item.comments,
          projectId: entry.projectId,
          projectName: entry.projectName
        }
      }
    }
  }
}

export class WorkItemSourceRegistry {
  private readonly sources = new Map<WorkItemSourceKind, WorkItemSource>()

  register(source: WorkItemSource): void {
    if (this.sources.has(source.kind)) {
      throw new Error(`WorkItemSource for kind "${source.kind}" is already registered`)
    }
    this.sources.set(source.kind, source)
  }

  get(kind: WorkItemSourceKind): WorkItemSource | undefined {
    return this.sources.get(kind)
  }

  require(kind: WorkItemSourceKind): WorkItemSource {
    const source = this.sources.get(kind)
    if (!source) {
      throw new Error(`WorkItemSource for kind "${kind}" is not registered`)
    }
    return source
  }

  list(): WorkItemSource[] {
    return Array.from(this.sources.values())
  }

  normalizeSourceRef(kind: WorkItemSourceKind, raw: string): string {
    const source = this.sources.get(kind)
    if (source) return source.normalizeSourceRef(raw)
    return `${kind}:${raw.trim().toLowerCase()}`
  }
}

export function createDefaultWorkItemSourceRegistry(
  deps: WorkItemSourceDeps
): WorkItemSourceRegistry {
  const registry = new WorkItemSourceRegistry()
  registry.register(createCodeHostWorkItemSource('github', deps))
  registry.register(createCodeHostWorkItemSource('gitlab', deps))
  return registry
}
