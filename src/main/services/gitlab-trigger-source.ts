import { t } from '../../shared/i18n'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { gitlabLoginCommand, normalizeGitlabHost, repositoryKey } from '../../shared/github'
import type { GithubAuthStatus, GithubRepoSummary, GithubTriggerBinding } from '../../shared/types'
import { buildSpawnInvocation, EXTENDED_PATH, resolveExecutable } from './cli-runtime'
import { redactSecrets } from './secret-redaction'
import {
  clipWorkItemBody, clipWorkItemPreview, hasOutboxMarker, mentionsAccount, parseIsoMs,
  type GhExecFn, type OutboxPostResult, type PollBindingResult, type RawGithubPolledEvent,
  type RawRepoWorkItemDetail, type RawRepoWorkItemSummary
} from './github-trigger-source'

const exec = promisify(execFile)
const missing = () =>
  process.platform === 'win32'
    ? t('未检测到 glab，请先安装 GitLab CLI（winget install GLab.GLab）')
    : t('未检测到 glab，请先安装 GitLab CLI（brew install glab）')
const defaultExec: GhExecFn = (file, args) => {
  // Use the selected host's glab login, never a global environment token or a project's .git config.
  const env: NodeJS.ProcessEnv = {
    PATH: EXTENDED_PATH, GLAB_NO_PROMPT: '1', GLAB_CHECK_UPDATE: 'false', GLAB_SEND_TELEMETRY: 'false'
  }
  for (const key of [
    'HOME', 'USER', 'XDG_CONFIG_HOME', 'GLAB_CONFIG_DIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
    'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
    'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'SYSTEMROOT', 'COMSPEC',
    'TEMP', 'TMP', 'PATHEXT', 'ProgramFiles', 'PROGRAMFILES'
  ]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const invocation = buildSpawnInvocation(file, args)
  const neutralCwd = process.platform === 'win32' ? (process.env.SystemRoot || 'C:\\') : '/'
  return exec(invocation.command, invocation.args, {
    cwd: neutralCwd,
    env,
    timeout: 15_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments
  })
}

async function verifiedGitlabHostname(bin: string, host: string, run: GhExecFn) {
  // glab keys logins by hostname. A bare-host binding must not silently use
  // another instance's configured API port, or vice versa.
  const [hostname] = host.split(':')
  const configured = await run(bin, ['config', 'get', 'api_host', '--host', hostname]).catch(() => null)
  if (!configured || (configured.stdout.trim().toLowerCase() || hostname) !== host) {
    throw new Error(t('GitLab API 地址与实例不一致，请核对实例主机和端口，或运行 {0}', gitlabLoginCommand(host)))
  }
  return hostname
}

async function gitlabApi(bin: string, host: string, run: GhExecFn = defaultExec) {
  const hostname = await verifiedGitlabHostname(bin, host, run)
  let requests = 0
  const deadline = Date.now() + 60_000
  const read = async <T>(endpoint: string): Promise<T> => {
    if (++requests > 100) throw new Error(t('本轮 GitLab 请求超过上限，尚未更新拉取进度'))
    if (Date.now() >= deadline) throw new Error(t('本轮 GitLab 拉取超时，尚未更新拉取进度'))
    let stdout: string
    try {
      const response = await run(bin, ['api', '--hostname', hostname, '--method', 'GET', endpoint])
      stdout = response.stdout
    } catch (error) {
      // glab errors can include arbitrary response content, headers or tokens.
      const message = error instanceof Error ? error.message : ''
      if (/401|not logged|authenticate/i.test(message)) throw new Error(t('请在终端执行 {0}', gitlabLoginCommand(host)))
      if (/403|404/.test(message)) throw new Error(t('GitLab 未找到项目或没有访问权限，请检查项目路径和读取权限'))
      if (/429/.test(message)) throw new Error(t('GitLab 请求过于频繁，请稍后重试'))
      throw new Error(t('无法读取 {0}，请检查网络和 glab 登录状态', host))
    }
    try { return JSON.parse(stdout) as T } catch { throw new Error(t('GitLab 返回了无效的 JSON')) }
  }

  const list = async <T>(endpoint: string): Promise<T[]> => {
    const rows = await read<T[]>(endpoint)
    if (!Array.isArray(rows)) throw new Error(t('GitLab 列表返回格式无效'))
    return rows
  }
  const pages = async <T>(endpoint: string): Promise<T[]> => {
    const all: T[] = []
    for (let page = 1; page <= 21; page++) {
      const rows = await list<T>(`${endpoint}${endpoint.includes('?') ? '&' : '?'}per_page=50&page=${page}`)
      if (page === 21 && rows.length) throw new Error(t('GitLab 返回超过 20 页，尚未更新拉取进度'))
      all.push(...rows)
      if (rows.length < 50) break
    }
    return all
  }
  return { read, list, pages }
}

export async function checkGitlabCliStatus(
  host?: string, glabCliPath?: string, execFn?: GhExecFn
): Promise<GithubAuthStatus> {
  const bin = resolveExecutable(glabCliPath?.trim() || 'glab')
  const status = { installed: !!bin, ghPath: bin, scopes: [], authenticated: false, account: null }
  if (!bin) return { ...status, error: missing() }
  try {
    const instance = normalizeGitlabHost(host)
    const { read } = await gitlabApi(bin, instance, execFn)
    const user = await read<{ username?: string }>('user')
    const account = typeof user?.username === 'string' && user.username.trim()
    if (!account) return { ...status, error: t('请在终端执行 {0}', gitlabLoginCommand(instance)) }
    return { ...status, authenticated: true, account }
  } catch (error) {
    return { ...status, error: (error as Error).message }
  }
}

export async function listUserGitlabRepos(
  host?: string, glabCliPath?: string, execFn?: GhExecFn
): Promise<{ ok: boolean; repos: GithubRepoSummary[]; error?: string }> {
  const bin = resolveExecutable(glabCliPath?.trim() || 'glab')
  if (!bin) return { ok: false, repos: [], error: missing() }
  try {
    const { pages } = await gitlabApi(bin, normalizeGitlabHost(host), execFn)
    const projects = await pages<{
      path_with_namespace: string; default_branch?: string; visibility?: string; last_activity_at?: string
    }>('projects?membership=true&archived=false&order_by=last_activity_at&sort=desc')
    const repos = new Map<string, GithubRepoSummary>()
    for (const project of projects) {
      const nameWithOwner = project?.path_with_namespace
      if (typeof nameWithOwner !== 'string') continue
      repos.set(nameWithOwner.toLowerCase(), {
        nameWithOwner,
        defaultBranch: project.default_branch?.trim() || 'main',
        isPrivate: project.visibility !== 'public',
        updatedAt: project.last_activity_at ?? ''
      })
    }
    return { ok: true, repos: [...repos.values()] }
  } catch (error) {
    return { ok: false, repos: [], error: (error as Error).message }
  }
}

type Author = { username?: string; bot?: boolean }
function actor(author?: Author) {
  const senderLogin = author?.username?.trim()
  if (!senderLogin) return null
  const bot = author?.bot === true || /^(?:project|group)_\d+_bot(?:_|$)|^gitlab-bot$/i.test(senderLogin)
  return { senderLogin, senderType: bot ? 'bot' : 'human' } as const
}

interface WorkItem {
  iid: number
  title: string
  state: string
  description?: string
  author?: Author
  labels?: string[]
  created_at?: string
  user_notes_count?: number
}

interface Note {
  id: number
  type?: string
  body: string
  system: boolean
  author?: Author
  created_at?: string
  updated_at?: string
  position?: { new_path?: string; old_path?: string; new_line?: number; old_line?: number }
}

interface Pipeline {
  id: number
  status: string
  ref: string
  sha?: string
  updated_at?: string
}

export async function pollGitlabBinding(
  binding: GithubTriggerBinding,
  opts: { glabCliPath?: string; account?: string | null; nowMs?: number; execFn?: GhExecFn } = {}
): Promise<PollBindingResult> {
  const fail = (error: string) => ({ ok: false, events: [], nextCiStateJson: binding.lastCiStateJson, error })
  const bin = resolveExecutable(opts.glabCliPath?.trim() || 'glab')
  if (!bin) return fail(missing())
  try {
    const host = normalizeGitlabHost(binding.host)
    const key = repositoryKey({ ...binding, provider: 'gitlab' })
    const { pages, list } = await gitlabApi(bin, host, opts.execFn)
    const project = `projects/${encodeURIComponent(binding.repo.trim())}`
    const web = `https://${host}/${binding.repo.trim()}/-`
    const since = Math.max(binding.baselineAt, (binding.lastPollAt ?? binding.baselineAt) - 60_000)
    const updated = encodeURIComponent(new Date(since).toISOString())
    const events = new Map<string, RawGithubPolledEvent>()
    const account = opts.account ?? null

    for (const resource of ['issues', 'merge_requests'] as const) {
      const mr = resource === 'merge_requests'
      const listen = mr ? binding.listenPrs : binding.listenIssues
      if (!listen && !binding.listenComments) continue
      const items = await pages<WorkItem>(
        `${project}/${resource}?scope=all&order_by=updated_at&sort=desc&updated_after=${updated}`
      )
      const seen = new Set<number>()
      for (const item of items) {
        if (!Number.isSafeInteger(item?.iid) || item.iid <= 0 || seen.has(item.iid)) continue
        seen.add(item.iid)
        const code = `${mr ? '!' : '#'}${item.iid}`
        const threadId = key + code
        const url = `${web}/${resource}/${item.iid}`
        const createdAt = parseIsoMs(item.created_at)
        const sender = actor(item.author)
        const labels = Array.isArray(item.labels) ? item.labels.filter(label => typeof label === 'string') : []
        if (listen && sender && item.state === 'opened' && typeof item.title === 'string' &&
            createdAt != null && createdAt >= binding.baselineAt) {
          const body = item.description ?? ''
          const externalId = `${key}:${mr ? 'mr' : 'issue'}:${item.iid}`
          events.set(externalId, {
            externalId, threadId, kind: mr ? 'pull_request' : 'issue', ...sender,
            addressed: mentionsAccount(`${item.title}\n${body}`, account),
            title: `${code} ${item.title}`, body: body.slice(0, 4000), labels, url, eventAt: createdAt
          })
        }
        // A discussion includes individual comments, replies and inline diffs. The
        // plain notes and project events endpoints omit some of these messages.
        if (!binding.listenComments || item.user_notes_count === 0) continue
        const discussions = await pages<{ notes: Note[] }>(`${project}/${resource}/${item.iid}/discussions`)
        for (const discussion of discussions) {
          if (!Array.isArray(discussion?.notes)) throw new Error(t('GitLab 讨论返回格式无效'))
          // Only the opening note of a diff thread may have a position.
          const inline = mr && discussion.notes.some(note => note?.type === 'DiffNote' || note?.position)
          for (const note of discussion.notes) {
            if (!note || note.system || !Number.isSafeInteger(note.id) || typeof note.body !== 'string') continue
            // Anti-echo: drop CalCode's own Outbox comments before persisting or routing.
            if (hasOutboxMarker(note.body)) continue
            const author = actor(note.author)
            const eventAt = parseIsoMs(note.updated_at) ?? parseIsoMs(note.created_at)
            if (!author || eventAt == null || eventAt < since) continue
            const pos = note.position
            const path = pos?.new_path || pos?.old_path
            const line = pos?.new_line ?? pos?.old_line
            const location = path ? `${path}${line ? ':' + line : ''}\n\n` : ''
            const externalId = `${key}:note:${note.id}:${eventAt}`
            events.set(externalId, {
              externalId, threadId, kind: inline ? 'review_comment' : 'comment', ...author,
              addressed: mentionsAccount(note.body, account),
              title: `${code} ${inline ? t('MR 行内评论') : t('新评论')} (${author.senderLogin})`,
              body: (location + note.body).slice(0, 4000), labels, url: `${url}#note_${note.id}`, eventAt
            })
          }
        }
      }
    }

    let nextCiStateJson = binding.lastCiStateJson
    if (binding.listenCi) {
      const branch = binding.defaultBranch.trim() || 'main'
      const [latest] = await list<Pipeline>(
        `${project}/pipelines?ref=${encodeURIComponent(branch)}&scope=branches&order_by=id&sort=desc&per_page=1`
      )
      if (latest && (!Number.isSafeInteger(latest.id) || latest.ref !== branch || !latest.status)) {
        throw new Error(t('GitLab 流水线返回格式无效'))
      }
      let prior: { branch: string; pipelineId: number | null; failed: boolean } | null = null
      try { prior = JSON.parse(binding.lastCiStateJson || 'null') } catch { /* reset invalid baseline */ }
      const sameBranch = prior?.branch === branch && typeof prior.failed === 'boolean' &&
        (prior.pipelineId === null || Number.isSafeInteger(prior.pipelineId))
      const failed = latest?.status === 'failed'
      const seenFailure = sameBranch && prior?.pipelineId === latest?.id && prior?.failed
      if (latest && sameBranch && failed && !seenFailure) {
        const externalId = `${key}:ci:${branch}:${latest.id}`
        events.set(externalId, {
          externalId, threadId: `${key}:ci:${branch}`, kind: 'ci',
          senderLogin: 'gitlab-ci', senderType: 'system', addressed: false, labels: ['ci-failure'],
          title: t('[CI 失败] {0} 分支流水线 #{1}', branch, latest.id),
          body: t('默认分支 {0} 的流水线 #{1} 失败。{2}', branch, latest.id,
            latest.sha ? t('提交 {0}', latest.sha.slice(0, 12)) : '').trimEnd(),
          url: `${web}/pipelines/${latest.id}`, eventAt: parseIsoMs(latest.updated_at) ?? opts.nowMs ?? Date.now()
        })
      }
      if (latest || !sameBranch) {
        nextCiStateJson = JSON.stringify({ branch, pipelineId: latest?.id ?? null, failed: failed || !!seenFailure })
      }
    }
    return { ok: true, events: [...events.values()].sort((a, b) => a.eventAt - b.eventAt), nextCiStateJson }
  } catch (error) {
    return fail((error as Error).message)
  }
}

/**
 * Idempotently posts a GitLab issue or MR note via `glab api`:
 * scans existing notes for `marker` before POSTing to prevent duplicate replies.
 */
export async function postGitlabOutboxComment(input: {
  host?: string
  repo: string
  targetKind: 'issue_comment' | 'pr_comment' | 'review_reply'
  targetNumber: number
  marker: string
  body: string
  glabCliPath?: string
  execFn?: GhExecFn
}): Promise<OutboxPostResult> {
  const bin = resolveExecutable((input.glabCliPath ?? '').trim() || 'glab')
  if (!bin) return { ok: false, error: missing() }
  const run = input.execFn ?? defaultExec
  const host = normalizeGitlabHost(input.host)
  let hostname: string
  try {
    hostname = await verifiedGitlabHostname(bin, host, run)
  } catch (error) {
    return { ok: false, error: (error as Error).message }
  }
  const project = `projects/${encodeURIComponent(input.repo.trim())}`
  const resource = input.targetKind === 'issue_comment' ? 'issues' : 'merge_requests'
  const notesEndpoint = `${project}/${resource}/${input.targetNumber}/notes`
  const safeBody = redactSecrets(input.body).trim()
  const fullBody = safeBody.includes(input.marker)
    ? safeBody
    : `${safeBody}\n\n${input.marker}`

  // 1. Pre-POST idempotency check
  try {
    const existingRes = await run(bin, [
      'api',
      '--hostname',
      hostname,
      '--method',
      'GET',
      `${notesEndpoint}?per_page=100`
    ])
    const rows = JSON.parse(existingRes.stdout) as Array<{ id?: number; body?: string }>
    if (Array.isArray(rows)) {
      const hit = rows.find((r) => typeof r?.body === 'string' && r.body.includes(input.marker))
      if (hit) {
        const url = hit.id
          ? `https://${host}/${input.repo.trim()}/-/${resource}/${input.targetNumber}#note_${hit.id}`
          : null
        return { ok: true, alreadyExists: true, url }
      }
    }
  } catch {
    // Non-fatal; continue to POST
  }

  try {
    const res = await run(bin, [
      'api',
      '--hostname',
      hostname,
      '--method',
      'POST',
      notesEndpoint,
      '-f',
      `body=${fullBody}`
    ])
    const parsed = JSON.parse(res.stdout || '{}') as { id?: number }
    const url = parsed.id
      ? `https://${host}/${input.repo.trim()}/-/${resource}/${input.targetNumber}#note_${parsed.id}`
      : null
    return { ok: true, url }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const permanentGone = /\b(?:403|404|410)\b|locked|archived/i.test(msg)
    return { ok: false, permanentGone, error: redactSecrets(msg).slice(0, 240) }
  }
}

interface GitlabWorkItemRow {
  iid?: number
  title?: string
  state?: string
  description?: string | null
  author?: Author
  assignees?: Author[]
  assignee?: Author | null
  labels?: string[]
  web_url?: string
  created_at?: string
  updated_at?: string
  source_branch?: string | null
  target_branch?: string | null
  draft?: boolean
  work_in_progress?: boolean
}

function extractGitlabAssignees(row: GitlabWorkItemRow): string[] {
  const logins: string[] = []
  if (Array.isArray(row.assignees)) {
    for (const a of row.assignees) {
      const username = a?.username?.trim()
      if (username && !logins.includes(username)) logins.push(username)
    }
  }
  if (logins.length === 0 && row.assignee?.username?.trim()) {
    logins.push(row.assignee.username.trim())
  }
  return logins
}

function matchesGitlabQuery(query: string, iid: number, title: string): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return (
    title.toLowerCase().includes(needle) ||
    `#${iid}`.includes(needle) ||
    `!${iid}`.includes(needle) ||
    String(iid) === needle
  )
}

/**
 * Read-only query for GitLab issues and MRs via `gitlabApi` (enforces `verifiedGitlabHostname`).
 */
export async function fetchGitlabWorkItems(opts: {
  host?: string | null
  repo: string
  kind?: 'all' | 'issue' | 'pr'
  state?: 'open' | 'closed' | 'all'
  labels?: string[]
  assignee?: string
  query?: string
  limit?: number
  glabCliPath?: string
  execFn?: GhExecFn
}): Promise<{ ok: boolean; items: RawRepoWorkItemSummary[]; error?: string }> {
  const bin = resolveExecutable(opts.glabCliPath?.trim() || 'glab')
  if (!bin) return { ok: false, items: [], error: missing() }

  let host: string
  let repo: string
  try {
    host = normalizeGitlabHost(opts.host ?? undefined)
    repositoryKey({ provider: 'gitlab', host, repo: opts.repo })
    repo = opts.repo.trim()
  } catch (err) {
    return { ok: false, items: [], error: (err as Error).message }
  }

  const kind = opts.kind ?? 'all'
  const glState = opts.state === 'closed' ? 'closed' : opts.state === 'all' ? 'all' : 'opened'
  const limit = Math.max(1, Math.min(50, Math.round(opts.limit ?? 20)))
  const perPage = Math.min(100, Math.max(limit * 2, 20))
  const project = `projects/${encodeURIComponent(repo)}`
  const web = `https://${host}/${repo}/-`

  try {
    const { read, list } = await gitlabApi(bin, host, opts.execFn)

    let resolvedAssignee = (opts.assignee ?? '').trim()
    if (resolvedAssignee === '@me') {
      const user = await read<{ username?: string }>('user')
      const account = typeof user?.username === 'string' && user.username.trim()
      if (!account) return { ok: false, items: [], error: t('请在终端执行 {0}', gitlabLoginCommand(host)) }
      resolvedAssignee = account
    }

    const params = new URLSearchParams({
      state: glState,
      scope: 'all',
      order_by: 'updated_at',
      sort: 'desc',
      per_page: String(perPage)
    })
    const cleanLabels = (opts.labels ?? []).map((l) => l.trim()).filter(Boolean)
    if (cleanLabels.length > 0) params.set('labels', cleanLabels.join(','))
    if (resolvedAssignee) params.set('assignee_username', resolvedAssignee)
    const trimmedQuery = (opts.query ?? '').trim()
    const iidMatch = /^[#!]?(\d+)$/.exec(trimmedQuery)
    const targetIid = iidMatch ? Number(iidMatch[1]) : null
    if (targetIid !== null && Number.isSafeInteger(targetIid) && targetIid > 0) {
      params.append('iids[]', String(targetIid))
    }

    const collected: RawRepoWorkItemSummary[] = []
    const resources: Array<'issues' | 'merge_requests'> = []
    if (kind === 'all' || kind === 'issue') resources.push('issues')
    if (kind === 'all' || kind === 'pr') resources.push('merge_requests')

    for (const resource of resources) {
      const isMr = resource === 'merge_requests'
      const rows = await list<GitlabWorkItemRow>(`${project}/${resource}?${params.toString()}`)
      for (const row of rows) {
        if (!Number.isSafeInteger(row?.iid) || row.iid! <= 0 || typeof row.title !== 'string') continue
        if (targetIid !== null) {
          if (row.iid !== targetIid) continue
          if (trimmedQuery.startsWith('!') && !isMr) continue
        } else if (trimmedQuery && !matchesGitlabQuery(trimmedQuery, row.iid!, row.title)) {
          continue
        }
        collected.push({
          kind: isMr ? 'pr' : 'issue',
          number: row.iid!,
          title: redactSecrets(row.title).trim(),
          state: row.state === 'opened' ? 'open' : 'closed',
          author: row.author?.username?.trim() || 'ghost',
          assignees: extractGitlabAssignees(row),
          labels: Array.isArray(row.labels) ? row.labels.filter((l) => typeof l === 'string') : [],
          url: row.web_url || `${web}/${resource}/${row.iid}`,
          updatedAt: row.updated_at || row.created_at || '',
          bodyPreview: clipWorkItemPreview(row.description, 240),
          ...(isMr
            ? {
                sourceBranch: row.source_branch ?? null,
                targetBranch: row.target_branch ?? null,
                isDraft: Boolean(row.draft ?? row.work_in_progress)
              }
            : {})
        })
      }
    }

    collected.sort((a, b) => (parseIsoMs(b.updatedAt) ?? 0) - (parseIsoMs(a.updatedAt) ?? 0))
    return { ok: true, items: collected.slice(0, limit) }
  } catch (err) {
    return { ok: false, items: [], error: (err as Error).message }
  }
}

/**
 * Read-only detail fetch for a single GitLab issue or MR plus up to 10 recent non-system, non-outbox notes.
 */
export async function fetchGitlabWorkItemDetail(opts: {
  host?: string | null
  repo: string
  kind: 'issue' | 'pr'
  number: number
  glabCliPath?: string
  execFn?: GhExecFn
}): Promise<{ ok: boolean; item?: RawRepoWorkItemDetail; error?: string }> {
  const bin = resolveExecutable(opts.glabCliPath?.trim() || 'glab')
  if (!bin) return { ok: false, error: missing() }
  if (!Number.isSafeInteger(opts.number) || opts.number <= 0) {
    return { ok: false, error: t('无效的工单编号') }
  }

  let host: string
  let repo: string
  try {
    host = normalizeGitlabHost(opts.host ?? undefined)
    repositoryKey({ provider: 'gitlab', host, repo: opts.repo })
    repo = opts.repo.trim()
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }

  const project = `projects/${encodeURIComponent(repo)}`
  const resource = opts.kind === 'pr' ? 'merge_requests' : 'issues'
  const web = `https://${host}/${repo}/-`

  try {
    const { read, list } = await gitlabApi(bin, host, opts.execFn)
    const row = await read<GitlabWorkItemRow>(`${project}/${resource}/${opts.number}`)
    if (!Number.isSafeInteger(row?.iid) || typeof row.title !== 'string') {
      throw new Error(t('GitLab 列表返回格式无效'))
    }
    const notes = await list<Note>(`${project}/${resource}/${opts.number}/notes?per_page=20&sort=desc`)
    const comments = notes
      .filter((note) => note && !note.system && typeof note.body === 'string' && !hasOutboxMarker(note.body))
      .map((note) => ({
        author: note.author?.username?.trim() || 'ghost',
        createdAt: note.created_at || note.updated_at || '',
        body: clipWorkItemBody(note.body, 2000),
        ts: parseIsoMs(note.created_at ?? note.updated_at) ?? 0
      }))
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 10)
      .reverse()
      .map(({ author, createdAt, body }) => ({ author, createdAt, body }))

    return {
      ok: true,
      item: {
        kind: opts.kind,
        number: row.iid!,
        title: redactSecrets(row.title).trim(),
        state: row.state === 'opened' ? 'open' : 'closed',
        author: row.author?.username?.trim() || 'ghost',
        assignees: extractGitlabAssignees(row),
        labels: Array.isArray(row.labels) ? row.labels.filter((l) => typeof l === 'string') : [],
        url: row.web_url || `${web}/${resource}/${row.iid}`,
        updatedAt: row.updated_at || row.created_at || '',
        body: clipWorkItemBody(row.description, 6000),
        ...(opts.kind === 'pr'
          ? {
              sourceBranch: row.source_branch ?? null,
              targetBranch: row.target_branch ?? null,
              isDraft: Boolean(row.draft ?? row.work_in_progress)
            }
          : {}),
        comments
      }
    }
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }
}
