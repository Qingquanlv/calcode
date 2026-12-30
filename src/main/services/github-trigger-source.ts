import { t } from '../../shared/i18n'
import { execFile as execFileCb } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  GithubAuthStatus,
  GithubEventKind,
  GithubRepoSummary,
  GithubTriggerBinding
} from '../../shared/types'
import { repositoryKey } from '../../shared/github'
import { buildCliEnv, buildSpawnInvocation, resolveExecutable } from './cli-runtime'
import { redactSecrets } from './secret-redaction'

const execFileAsync = promisify(execFileCb)
const MAX_BUFFER = 2 * 1024 * 1024
const CMD_TIMEOUT_MS = 15_000

export type GhExecFn = (
  file: string,
  args: string[]
) => Promise<{ stdout: string; stderr: string }>

export interface RawGithubPolledEvent {
  externalId: string
  threadId: string
  kind: GithubEventKind
  senderLogin: string
  senderType: 'human' | 'bot' | 'system'
  addressed: boolean
  title: string
  body: string
  url: string
  labels: string[]
  eventAt: number
}

export interface GithubCiSnapshot {
  branch: string
  sha?: string
  failures: string[]
  revision: number
}

export interface PollBindingResult {
  ok: boolean
  events: RawGithubPolledEvent[]
  nextCiStateJson: string | null
  error?: string
}

async function defaultGhExec(file: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
  const invocation = buildSpawnInvocation(file, args)
  const { stdout, stderr } = await execFileAsync(invocation.command, invocation.args, {
    timeout: CMD_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    env: buildCliEnv({ GH_PROMPT_DISABLED: '1' })
  })
  return {
    stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
    stderr: typeof stderr === 'string' ? stderr : String(stderr ?? '')
  }
}

function resolveGhBinary(customPath?: string): string | null {
  const candidate = (customPath ?? '').trim() || 'gh'
  return resolveExecutable(candidate)
}

// Only locally generated poll diagnostics can be shown verbatim. gh errors
// include the command line and stderr, and JSON errors can contain response data.
class PollError extends Error {}

function githubError(err: unknown): string {
  if (err instanceof PollError) return err.message
  if (err instanceof SyntaxError) return t('gh 未返回有效 JSON，请检查 GitHub CLI 版本和登录状态')
  const message = err instanceof Error ? err.message : String(err)
  const status = /\bHTTP\s+([45]\d{2})\b/i.exec(message)?.[1]
  const hint = status === '401' || /not logged/i.test(message) ? t('gh CLI 未登录，请在终端执行 gh auth login')
    : status === '403' || status === '404' ? t('请检查 GitHub 仓库路径和读取权限')
    : status === '429' ? t('请检查请求限额，稍后再试')
    : t('请检查网络并在终端运行 gh auth status')
  return status ? `HTTP ${status} · ${hint}` : hint
}

function parseActor(user: unknown): { senderLogin: string; senderType: 'human' | 'bot' } {
  if (!user || typeof user !== 'object') {
    return { senderLogin: 'ghost', senderType: 'human' }
  }
  const rec = user as { login?: unknown; type?: unknown }
  const login = typeof rec.login === 'string' && rec.login.trim() ? rec.login.trim() : 'ghost'
  const typeStr = typeof rec.type === 'string' ? rec.type : 'User'
  const isBot = /\[bot\]$/i.test(login) || (typeStr !== 'User' && typeStr !== '')
  return {
    senderLogin: login,
    senderType: isBot ? 'bot' : 'human'
  }
}

export const CALCODE_OUTBOX_MARKER = '<!-- calcode:outbox:'

export function hasOutboxMarker(text: string): boolean {
  return Boolean(text && text.includes(CALCODE_OUTBOX_MARKER))
}

export function hasExplicitCalcodeTrigger(text: string): boolean {
  if (!text) return false
  return /(?:^|[\s(>])(?:\/calcode|@calcode)(?=$|[\s:,.)!?，。：])/im.test(text)
}

export interface OutboxPostResult {
  ok: boolean
  url?: string | null
  alreadyExists?: boolean
  permanentGone?: boolean
  error?: string
}

/**
 * Idempotently posts a GitHub issue/PR/review reply via `gh api`:
 * 1. Scans existing comments for `marker` (`<!-- calcode:outbox:<id> -->`) before POSTing
 * 2. Inline PR review replies automatically fall back to top-level PR comments on 404/422
 * 3. Classifies 410/403-locked/404 as permanent `gone` vs transient retryable errors
 */
export async function postGithubOutboxComment(input: {
  repo: string
  targetKind: 'issue_comment' | 'pr_comment' | 'review_reply'
  targetNumber: number
  targetCommentId?: string | null
  marker: string
  body: string
  ghCliPath?: string
  execFn?: GhExecFn
}): Promise<OutboxPostResult> {
  const bin = resolveGhBinary(input.ghCliPath)
  if (!bin) return { ok: false, error: t('未检测到本机 gh CLI') }
  const execFn = input.execFn ?? defaultGhExec
  const repo = input.repo.trim()
  const safeBody = redactSecrets(input.body).trim()
  const fullBody = safeBody.includes(input.marker)
    ? safeBody
    : `${safeBody}\n\n${input.marker}`

  // 1. Pre-POST idempotency check: check recent comments for marker (using `since` to cover >100-comment threads)
  try {
    const sinceIso = encodeURIComponent(new Date(Date.now() - 14 * 24 * 3600_000).toISOString())
    const checkEndpoints = [
      `repos/${repo}/issues/${input.targetNumber}/comments?per_page=100&since=${sinceIso}`,
      ...(input.targetKind === 'review_reply'
        ? [`repos/${repo}/pulls/${input.targetNumber}/comments?per_page=100&since=${sinceIso}`]
        : [])
    ]
    for (const ep of checkEndpoints) {
      const existingRes = await execFn(bin, ['api', '--method', 'GET', ep])
      const rows = JSON.parse(existingRes.stdout) as Array<{ body?: string; html_url?: string }>
      if (Array.isArray(rows)) {
        const hit = rows.find((r) => typeof r?.body === 'string' && r.body.includes(input.marker))
        if (hit) {
          return { ok: true, alreadyExists: true, url: hit.html_url ?? null }
        }
      }
    }
  } catch {
    // Non-fatal: proceed to POST if pre-check failed (e.g. review endpoint unavailable)
  }

  const postTo = async (endpoint: string): Promise<OutboxPostResult> => {
    const res = await execFn(bin, [
      'api',
      '--method',
      'POST',
      endpoint,
      '-f',
      `body=${fullBody}`
    ])
    const parsed = JSON.parse(res.stdout || '{}') as { html_url?: string }
    return { ok: true, url: parsed.html_url ?? null }
  }

  // 2. Try inline review reply first if requested, falling back to top-level PR comment on 404/422
  if (input.targetKind === 'review_reply' && input.targetCommentId) {
    try {
      return await postTo(
        `repos/${repo}/pulls/${input.targetNumber}/comments/${encodeURIComponent(input.targetCommentId)}/replies`
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (!/\b(?:404|422)\b/i.test(msg)) {
        const permanentGone = /\b(?:410)\b|locked|archived/i.test(msg)
        return { ok: false, permanentGone, error: githubError(err) }
      }
      // Fall through to top-level PR comment
    }
  }

  try {
    return await postTo(`repos/${repo}/issues/${input.targetNumber}/comments`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const permanentGone = /\b(?:404|410)\b|locked|archived|Conversation is locked/i.test(msg)
    return { ok: false, permanentGone, error: githubError(err) }
  }
}

export function mentionsAccount(text: string, account: string | null): boolean {
  if (!account || !text) return false
  const escaped = account.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^A-Za-z0-9_@])@${escaped}(?![A-Za-z0-9_-])`, 'i').test(text)
}

function extractLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim())
    } else if (item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string') {
      const name = (item as { name: string }).name.trim()
      if (name) out.push(name)
    }
  }
  return out
}

export function parseIsoMs(raw: unknown): number | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw)
    if (Number.isFinite(ms)) return ms
  }
}

/**
 * Checks local `gh` CLI installation & authentication status without ever reading or exposing tokens.
 */
export async function checkGithubCliStatus(
  ghCliPath?: string,
  execFn: GhExecFn = defaultGhExec
): Promise<GithubAuthStatus> {
  const bin = resolveGhBinary(ghCliPath)
  if (!bin) {
    return {
      installed: false,
      authenticated: false,
      account: null,
      ghPath: null,
      scopes: [],
      error:
        process.platform === 'win32'
          ? t('未检测到本机 gh CLI，请先执行 winget install GitHub.cli && gh auth login')
          : t('未检测到本机 gh CLI，请先执行 brew install gh && gh auth login')
    }
  }

  try {
    const userRes = await execFn(bin, ['api', '--method', 'GET', 'user'])
    const userJson = JSON.parse(userRes.stdout) as { login?: string }
    const account = typeof userJson.login === 'string' && userJson.login.trim() ? userJson.login.trim() : null

    let scopes: string[] = []
    try {
      const statusRes = await execFn(bin, ['auth', 'status'])
      const combined = `${statusRes.stdout}\n${statusRes.stderr}`
      const scopeMatch = combined.match(/Token scopes:[ \t]*([^\r\n]+)/i)
      if (scopeMatch?.[1]) {
        scopes = scopeMatch[1]
          .split(',')
          .map((s) => s.replace(/['"\s]/g, '').trim())
          .filter(Boolean)
      }
    } catch {
      // Non-fatal: `gh api user` already confirmed active auth
    }

    return {
      installed: true,
      authenticated: Boolean(account),
      account,
      ghPath: bin,
      scopes
    }
  } catch (err) {
    return {
      installed: true,
      authenticated: false,
      account: null,
      ghPath: bin,
      scopes: [],
      error: githubError(err)
    }
  }
}

/**
 * Lists GitHub repositories accessible to the authenticated local `gh` account for quick selection.
 */
export async function listUserGithubRepos(
  ghCliPath?: string,
  execFn: GhExecFn = defaultGhExec
): Promise<{ ok: boolean; repos: GithubRepoSummary[]; error?: string }> {
  const bin = resolveGhBinary(ghCliPath)
  if (!bin) {
    return { ok: false, repos: [], error: t('未检测到本机 gh CLI') }
  }
  try {
    const res = await execFn(bin, [
      'repo',
      'list',
      '--limit',
      '50',
      '--json',
      'nameWithOwner,defaultBranchRef,isPrivate,updatedAt'
    ])
    const rows = JSON.parse(res.stdout) as Array<{
      nameWithOwner?: string
      defaultBranchRef?: { name?: string } | null
      isPrivate?: boolean
      updatedAt?: string
    }>
    const repos: GithubRepoSummary[] = (Array.isArray(rows) ? rows : [])
      .filter((r) => typeof r.nameWithOwner === 'string' && r.nameWithOwner.includes('/'))
      .map((r) => ({
        nameWithOwner: r.nameWithOwner!,
        defaultBranch: r.defaultBranchRef?.name?.trim() || 'main',
        isPrivate: Boolean(r.isPrivate),
        updatedAt: r.updatedAt ?? ''
      }))
    return { ok: true, repos }
  } catch (err) {
    return {
      ok: false,
      repos: [],
      error: githubError(err)
    }
  }
}

/**
 * Performs a bounded, read-only (`gh api --method GET`) poll for one bound GitHub repository.
 * Respects `binding.baselineAt` so historical issues/PRs predating activation are never flooded.
 */
export async function pollGithubBinding(
  binding: GithubTriggerBinding,
  opts: {
    ghCliPath?: string
    account?: string | null
    nowMs?: number
    execFn?: GhExecFn
  } = {}
): Promise<PollBindingResult> {
  const bin = resolveGhBinary(opts.ghCliPath)
  if (!bin) {
    return {
      ok: false,
      events: [],
      nextCiStateJson: binding.lastCiStateJson,
      error: t('未检测到本机 gh CLI')
    }
  }

  const execFn = opts.execFn ?? defaultGhExec
  const nowMs = opts.nowMs ?? Date.now()
  const account = opts.account ?? null
  const repo = binding.repo.trim()
  const sinceMs = Math.max(binding.baselineAt, (binding.lastPollAt ?? binding.baselineAt) - 60_000)
  const sinceIso = new Date(sinceMs).toISOString()

  const readJson = async <T>(endpoint: string): Promise<T> => {
    const res = await execFn(bin, ['api', '--method', 'GET', endpoint])
    return JSON.parse(res.stdout) as T
  }

  // Read a complete window or keep the previous cursor. Never silently
  // acknowledge a truncated batch, even if the first page was valid.
  const readPages = async <T>(
    resource: string, query: string, field?: 'check_runs' | 'statuses'
  ): Promise<T[]> => {
    const rows: T[] = []
    const pageSize = field ? 100 : 50
    const prefix = `repos/${repo}/${resource}?${query ? query + '&' : ''}per_page=${pageSize}`
    for (let page = 1; page <= 21; page++) {
      const url = `${prefix}&page=${page}`
      let total: number | undefined
      let batch: T[] | undefined
      if (field) {
        const result = await readJson<{ check_runs?: T[]; statuses?: T[]; total_count?: number }>(url)
        batch = result?.[field]
        total = result?.total_count
      } else {
        batch = await readJson<T[]>(url)
      }
      if (!Array.isArray(batch)) throw new PollError(t('GitHub {0} 返回格式无效', field ?? resource))
      // A full twentieth page can still be the last. Only probe for more rows.
      if (page === 21 && batch.length > 0) {
        throw new PollError(t('GitHub {0} 在本次轮询中达到 20 页上限，尚未更新拉取进度', field ?? resource))
      }
      rows.push(...batch)
      if (typeof total === 'number' ? rows.length >= total : batch.length < pageSize) break
      if (!batch.length) throw new PollError(t('GitHub {0} 分页不完整，尚未更新拉取进度', field ?? resource))
    }
    return rows
  }

  const updates = `sort=updated&direction=desc&since=${encodeURIComponent(sinceIso)}`
  // While paging by update time, activity can move a row onto the next page.
  const collected = new Map<string, RawGithubPolledEvent>()
  const collect = (event: RawGithubPolledEvent) => {
    if (!collected.has(event.externalId)) collected.set(event.externalId, event)
  }
  let nextCiStateJson = binding.lastCiStateJson

  try {
    // 1. Issues & Pull Requests
    const parentLabels = new Map<number, string[]>()
    const filterComments = binding.listenComments && binding.labels.length > 0
    if (binding.listenIssues || binding.listenPrs || filterComments) {
      const issues = await readPages<{
        number?: number
        state?: string
        title?: string
        body?: string | null
        html_url?: string
        created_at?: string
        pull_request?: unknown
        user?: unknown
        labels?: unknown
      }>('issues', `state=${filterComments ? 'all' : 'open'}&${updates}`)
      for (const row of issues) {
        if (!row || typeof row.number !== 'number' || typeof row.title !== 'string') continue
        const labels = extractLabels(row.labels)
        if (filterComments && Array.isArray(row.labels)) parentLabels.set(row.number, labels)
        if (row.state === 'closed') continue
        const isPr = Boolean(row.pull_request)
        if (isPr ? !binding.listenPrs : !binding.listenIssues) continue

        // A comment can bump updated_at without creating a new issue or PR.
        // A late first sighting after activation is still valid.
        const createdAt = parseIsoMs(row.created_at)
        if (createdAt == null || createdAt < binding.baselineAt) continue

        const body = typeof row.body === 'string' ? row.body : ''
        const kind: GithubEventKind = isPr ? 'pull_request' : 'issue'
        collect({
          externalId: `${repo}:${kind}:${row.number}`,
          threadId: `${repo}#${row.number}`,
          kind,
          ...parseActor(row.user),
          addressed: mentionsAccount(`${row.title}\n${body}`, account),
          title: `#${row.number} ${row.title}`,
          body: body.slice(0, 4000),
          url: row.html_url || `https://github.com/${repo}/${isPr ? 'pull' : 'issues'}/${row.number}`,
          labels,
          eventAt: createdAt
        })
      }
    }

    // 2. Issue & PR Comments
    if (binding.listenComments) {
      type Comment = {
        id?: number
        body?: string
        html_url?: string
        issue_url?: string
        pull_request_url?: string
        path?: string
        line?: number | null
        created_at?: string
        updated_at?: string
        user?: unknown
      }
      const [comments, reviews] = await Promise.all([
        readPages<Comment>('issues/comments', updates),
        readPages<Comment>('pulls/comments', updates)
      ])
      let lookups = 0
      for (const [kind, rows] of [['comment', comments], ['review_comment', reviews]] as const) {
        const review = kind === 'review_comment'
        for (const row of rows) {
          if (!row || typeof row.id !== 'number' || typeof row.body !== 'string') continue
          // Anti-echo: drop CalCode's own Outbox comments before persisting or routing.
          if (hasOutboxMarker(row.body)) continue
          // Edits are separate versions. Never manufacture a version from the poll clock.
          const eventAt = parseIsoMs(row.updated_at) ?? parseIsoMs(row.created_at)
          if (eventAt == null || eventAt < binding.baselineAt) continue
          const parent = review ? row.pull_request_url : row.issue_url
          const num = Number(/\/(?:issues|pulls)\/(\d+)$/.exec(parent ?? '')?.[1])
          if (!Number.isSafeInteger(num) || num <= 0) continue
          // GitHub's issues endpoint includes PRs. Comments can also target
          // closed or older threads, or be the only enabled event type.
          if (filterComments && !parentLabels.has(num)) {
            if (++lookups > 100) throw new PollError(t('本轮 GitHub 工单标签查询超过上限，尚未更新拉取进度'))
            const issue = await readJson<{ number: number; labels: unknown }>(`repos/${repo}/issues/${num}`)
            if (issue?.number !== num || !Array.isArray(issue.labels)) {
              throw new PollError(t('无法核对 GitHub 工单 #{0} 的标签，尚未更新拉取进度', num))
            }
            parentLabels.set(num, extractLabels(issue.labels))
          }
          const actor = parseActor(row.user)
          const loc = review && row.path ? `${row.path}${row.line ? `:${row.line}` : ''}\n\n` : ''
          collect({
            externalId: `${repo}:${kind}:${row.id}:${eventAt}`,
            threadId: `${repo}#${num}`,
            kind,
            ...actor,
            addressed: mentionsAccount(row.body, account),
            title: `#${num} ${review ? t('PR Review 评论') : t('新评论')} (${actor.senderLogin})`,
            body: `${loc}${row.body}`.slice(0, 4000),
            url: row.html_url || `https://github.com/${repo}/${review ? 'pull' : 'issues'}/${num}`,
            labels: parentLabels.get(num) ?? [],
            eventAt
          })
        }
      }
    }

    // 3. New failures on the default branch, including regressions on a new commit.
    if (binding.listenCi) {
      const branch = binding.defaultBranch.trim() || 'main'
      const head = await readJson<{ sha?: string }>(
        `repos/${repo}/commits/${encodeURIComponent(branch)}`
      )
      if (head?.sha && /^[0-9a-f]{40,64}$/i.test(head.sha)) {
        const [checks, statuses] = await Promise.all([
          readPages<{ name?: string; status?: string; conclusion?: string | null }>(
            `commits/${head.sha}/check-runs`, 'filter=latest', 'check_runs'
          ),
          readPages<{ context?: string; state?: string }>(
            `commits/${head.sha}/status`, '', 'statuses'
          )
        ])

        const failures: string[] = []
        const running: string[] = []
        for (const c of checks) {
          if (!c.name) continue
          if (c.status !== 'completed') {
            running.push(c.name)
          } else if (!['success', 'neutral', 'skipped'].includes(c.conclusion ?? '')) {
            failures.push(`check:${c.name}:${c.conclusion ?? 'failure'}`)
          }
        }
        for (const s of statuses) {
          if (!s.context) continue
          if (s.state === 'pending') {
            running.push(s.context)
          } else if (s.state !== 'success') {
            failures.push(`status:${s.context}:${s.state ?? 'failure'}`)
          }
        }

        let prev: GithubCiSnapshot | null = null
        if (binding.lastCiStateJson) {
          try {
            prev = JSON.parse(binding.lastCiStateJson) as GithubCiSnapshot
          } catch {
            prev = null
          }
        }

        const dedupedFailures = Array.from(new Set(failures)).sort()
        const previous = prev?.branch === branch && Array.isArray(prev.failures) ? new Set(prev.failures) : null
        // Older snapshots have no SHA. Treat them as the current head on upgrade.
        const newHead = prev?.sha != null && prev.sha !== head.sha
        const newFailure = previous && dedupedFailures.some(f => newHead || !previous.has(f))
        const changed = previous && (newFailure || previous.size !== dedupedFailures.length)
        const revision = (prev?.revision ?? 0) + (changed ? 1 : 0)
        const nextSnap: GithubCiSnapshot = {
          branch,
          sha: head.sha,
          failures: dedupedFailures,
          revision
        }
        nextCiStateJson = JSON.stringify(nextSnap)

        // A partial recovery records the new baseline without scheduling another fix.
        if (newFailure) {
          const url = `https://github.com/${repo}/commit/${head.sha}`
          collect({
            externalId: `${repo}:ci:${branch}:${head.sha.slice(0, 10)}:${revision}`,
            threadId: `${repo}:ci:${branch}`,
            kind: 'ci',
            senderLogin: 'github-ci',
            senderType: 'system',
            addressed: false,
            title: t('[CI 失败] {0} 分支检查失败 ({1} 项)', branch, dedupedFailures.length),
            body: [
              t('默认分支 `{0}` (commit `{1}`) CI 出现失败项：', branch, head.sha.slice(0, 10)),
              ...dedupedFailures.map((f) => `- ${f}`),
              ...(running.length > 0 ? [t('\n进行中检查：{0}', running.join(', '))] : [])
            ].join('\n'),
            url,
            labels: ['ci-failure'],
            eventAt: nowMs
          })
        }
      }
    }

    const events = Array.from(collected.values()).sort((a, b) => a.eventAt - b.eventAt)
    return { ok: true, events, nextCiStateJson }
  } catch (err) {
    return {
      ok: false,
      events: [],
      nextCiStateJson: binding.lastCiStateJson,
      error: githubError(err)
    }
  }
}

export interface RawRepoWorkItemSummary {
  kind: 'issue' | 'pr'
  number: number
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
}

export interface RawRepoWorkItemDetail extends Omit<RawRepoWorkItemSummary, 'bodyPreview'> {
  body: string
  comments: Array<{ author: string; createdAt: string; body: string }>
}

export function clipWorkItemPreview(raw: string | null | undefined, maxLen = 240): string {
  if (!raw) return ''
  const compact = redactSecrets(raw).replace(/\s+/g, ' ').trim()
  if (compact.length <= maxLen) return compact
  return `${compact.slice(0, maxLen - 1)}…`
}

export function clipWorkItemBody(raw: string | null | undefined, maxLen = 6000): string {
  if (!raw) return ''
  const clean = redactSecrets(raw).trim()
  if (clean.length <= maxLen) return clean
  return `${clean.slice(0, maxLen - 1)}…`
}

function extractGithubAssignees(assignees: unknown, single?: unknown): string[] {
  const logins: string[] = []
  if (Array.isArray(assignees)) {
    for (const item of assignees) {
      if (item && typeof item === 'object' && typeof (item as { login?: unknown }).login === 'string') {
        const login = (item as { login: string }).login.trim()
        if (login && !logins.includes(login)) logins.push(login)
      }
    }
  }
  if (logins.length === 0 && single && typeof single === 'object' && typeof (single as { login?: unknown }).login === 'string') {
    const login = (single as { login: string }).login.trim()
    if (login) logins.push(login)
  }
  return logins
}

function matchesWorkItemQuery(
  query: string,
  number: number,
  title: string
): boolean {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return (
    title.toLowerCase().includes(needle) ||
    `#${number}`.includes(needle) ||
    `!${number}`.includes(needle) ||
    String(number) === needle
  )
}

/**
 * Read-only query for GitHub issues and PRs via parameterized `gh api --method GET`.
 * Enforces secret redaction and bounded length truncation on all external text.
 */
export async function fetchGithubWorkItems(opts: {
  repo: string
  kind?: 'all' | 'issue' | 'pr'
  state?: 'open' | 'closed' | 'all'
  labels?: string[]
  assignee?: string
  query?: string
  limit?: number
  ghCliPath?: string
  execFn?: GhExecFn
}): Promise<{ ok: boolean; items: RawRepoWorkItemSummary[]; error?: string }> {
  const bin = resolveGhBinary(opts.ghCliPath)
  if (!bin) return { ok: false, items: [], error: t('未检测到本机 gh CLI') }

  let repo: string
  try {
    repo = repositoryKey({ provider: 'github', repo: opts.repo })
  } catch (err) {
    return { ok: false, items: [], error: (err as Error).message }
  }

  const execFn = opts.execFn ?? defaultGhExec
  const kind = opts.kind ?? 'all'
  const state = opts.state === 'closed' || opts.state === 'all' ? opts.state : 'open'
  const limit = Math.max(1, Math.min(50, Math.round(opts.limit ?? 20)))
  const perPage = Math.min(100, Math.max(limit * 2, 30))

  let resolvedAssignee = (opts.assignee ?? '').trim()
  if (resolvedAssignee === '@me') {
    const auth = await checkGithubCliStatus(opts.ghCliPath, execFn)
    if (!auth.authenticated || !auth.account) {
      return { ok: false, items: [], error: auth.error || t('gh CLI 未登录，请在终端执行 gh auth login') }
    }
    resolvedAssignee = auth.account
  }

  const params = new URLSearchParams({
    state,
    sort: 'updated',
    direction: 'desc',
    per_page: String(perPage)
  })
  const cleanLabels = (opts.labels ?? []).map((l) => l.trim()).filter(Boolean)
  if (cleanLabels.length > 0) params.set('labels', cleanLabels.join(','))
  if (resolvedAssignee) params.set('assignee', resolvedAssignee)

  try {
    const res = await execFn(bin, ['api', '--method', 'GET', `repos/${repo}/issues?${params.toString()}`])
    const rows = JSON.parse(res.stdout) as Array<{
      number?: number
      state?: string
      title?: string
      body?: string | null
      html_url?: string
      created_at?: string
      updated_at?: string
      pull_request?: unknown
      user?: unknown
      assignees?: unknown
      assignee?: unknown
      labels?: unknown
    }>
    if (!Array.isArray(rows)) {
      throw new PollError(t('GitHub {0} 返回格式无效', 'issues'))
    }

    const filtered: RawRepoWorkItemSummary[] = []
    let hasPr = false
    for (const row of rows) {
      if (!row || typeof row.number !== 'number' || typeof row.title !== 'string') continue
      const isPr = Boolean(row.pull_request)
      if (kind === 'issue' && isPr) continue
      if (kind === 'pr' && !isPr) continue
      if (opts.query && !matchesWorkItemQuery(opts.query, row.number, row.title)) continue
      if (isPr) hasPr = true
      filtered.push({
        kind: isPr ? 'pr' : 'issue',
        number: row.number,
        title: redactSecrets(row.title).trim(),
        state: row.state === 'open' ? 'open' : 'closed',
        author: parseActor(row.user).senderLogin,
        assignees: extractGithubAssignees(row.assignees, row.assignee),
        labels: extractLabels(row.labels),
        url: row.html_url || `https://github.com/${repo}/${isPr ? 'pull' : 'issues'}/${row.number}`,
        updatedAt: row.updated_at || row.created_at || '',
        bodyPreview: clipWorkItemPreview(row.body, 240)
      })
      if (filtered.length >= limit) break
    }

    if (kind !== 'issue' && hasPr) {
      try {
        const prParams = new URLSearchParams({
          state,
          sort: 'updated',
          direction: 'desc',
          per_page: String(perPage)
        })
        const prRes = await execFn(bin, ['api', '--method', 'GET', `repos/${repo}/pulls?${prParams.toString()}`])
        const prs = JSON.parse(prRes.stdout) as Array<{
          number?: number
          draft?: boolean
          head?: { ref?: string | null }
          base?: { ref?: string | null }
        }>
        if (Array.isArray(prs)) {
          const prMap = new Map(prs.filter((p) => typeof p?.number === 'number').map((p) => [p.number!, p]))
          for (const item of filtered) {
            if (item.kind !== 'pr') continue
            const pr = prMap.get(item.number)
            if (pr) {
              item.sourceBranch = pr.head?.ref ?? null
              item.targetBranch = pr.base?.ref ?? null
              item.isDraft = Boolean(pr.draft)
            }
          }
        }
      } catch {
        // Non-fatal: keep PR summaries even if branch enrichment fails
      }
    }

    return { ok: true, items: filtered }
  } catch (err) {
    return { ok: false, items: [], error: githubError(err) }
  }
}

/**
 * Read-only detail fetch for a single GitHub issue or PR plus up to 10 recent non-outbox comments.
 */
export async function fetchGithubWorkItemDetail(opts: {
  repo: string
  kind: 'issue' | 'pr'
  number: number
  ghCliPath?: string
  execFn?: GhExecFn
}): Promise<{ ok: boolean; item?: RawRepoWorkItemDetail; error?: string }> {
  const bin = resolveGhBinary(opts.ghCliPath)
  if (!bin) return { ok: false, error: t('未检测到本机 gh CLI') }
  if (!Number.isSafeInteger(opts.number) || opts.number <= 0) {
    return { ok: false, error: t('无效的工单编号') }
  }

  let repo: string
  try {
    repo = repositoryKey({ provider: 'github', repo: opts.repo })
  } catch (err) {
    return { ok: false, error: (err as Error).message }
  }

  const execFn = opts.execFn ?? defaultGhExec
  const resource = opts.kind === 'pr' ? 'pulls' : 'issues'
  try {
    const itemRes = await execFn(bin, ['api', '--method', 'GET', `repos/${repo}/${resource}/${opts.number}`])
    const row = JSON.parse(itemRes.stdout) as {
      number?: number
      state?: string
      title?: string
      body?: string | null
      html_url?: string
      created_at?: string
      updated_at?: string
      draft?: boolean
      head?: { ref?: string | null }
      base?: { ref?: string | null }
      user?: unknown
      assignees?: unknown
      assignee?: unknown
      labels?: unknown
    }
    if (!row || typeof row.number !== 'number' || typeof row.title !== 'string') {
      throw new PollError(t('GitHub {0} 返回格式无效', resource))
    }

    type RawComment = { body?: string | null; created_at?: string; user?: unknown }
    const allComments: Array<{ author: string; createdAt: string; body: string; ts: number }> = []
    const collectComments = (rows: unknown) => {
      if (!Array.isArray(rows)) return
      for (const c of rows as RawComment[]) {
        if (!c || typeof c.body !== 'string' || hasOutboxMarker(c.body)) continue
        const createdAt = c.created_at || ''
        allComments.push({
          author: parseActor(c.user).senderLogin,
          createdAt,
          body: clipWorkItemBody(c.body, 2000),
          ts: parseIsoMs(createdAt) ?? 0
        })
      }
    }

    const MAX_COMMENT_PAGES = 10
    const fetchAllCommentPages = async (path: string, nonFatal = false) => {
      for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
        try {
          const res = await execFn(bin, [
            'api', '--method', 'GET', `${path}?per_page=100&page=${page}`
          ])
          const parsed = JSON.parse(res.stdout) as unknown
          collectComments(parsed)
          if (!Array.isArray(parsed) || parsed.length < 100) break
        } catch (err) {
          if (nonFatal) break
          throw err
        }
      }
    }

    await fetchAllCommentPages(`repos/${repo}/issues/${opts.number}/comments`)
    if (opts.kind === 'pr') {
      await fetchAllCommentPages(`repos/${repo}/pulls/${opts.number}/comments`, true)
    }

    const comments = allComments
      .sort((a, b) => a.ts - b.ts)
      .slice(-10)
      .map(({ author, createdAt, body }) => ({ author, createdAt, body }))

    return {
      ok: true,
      item: {
        kind: opts.kind,
        number: row.number,
        title: redactSecrets(row.title).trim(),
        state: row.state === 'open' ? 'open' : 'closed',
        author: parseActor(row.user).senderLogin,
        assignees: extractGithubAssignees(row.assignees, row.assignee),
        labels: extractLabels(row.labels),
        url: row.html_url || `https://github.com/${repo}/${opts.kind === 'pr' ? 'pull' : 'issues'}/${row.number}`,
        updatedAt: row.updated_at || row.created_at || '',
        body: clipWorkItemBody(row.body, 6000),
        ...(opts.kind === 'pr'
          ? {
              sourceBranch: row.head?.ref ?? null,
              targetBranch: row.base?.ref ?? null,
              isDraft: Boolean(row.draft)
            }
          : {}),
        comments
      }
    }
  } catch (err) {
    return { ok: false, error: githubError(err) }
  }
}
