import { describe, expect, it, vi } from 'vitest'
import { checkGitlabCliStatus, listUserGitlabRepos, pollGitlabBinding } from '../src/main/services/gitlab-trigger-source'
import type { GithubTriggerBinding } from '../src/shared/types'

const baselineAt = Date.parse('2026-12-18T10:00:00Z')
const at = (seconds: number) => new Date(baselineAt + seconds * 1000).toISOString()
const host = 'git.example.test:8443'
const repo = 'Team/Apps/Calendar'
const key = `gitlab:${host}/${repo}`
const binding: GithubTriggerBinding = {
  id: 'demo', provider: 'gitlab', host, repo, projectId: null, projectName: null, projectPath: null,
  defaultBranch: 'main', enabled: true, trustMode: 'observe',
  listenIssues: true, listenPrs: true, listenComments: true, listenCi: false,
  labels: [], allowedHumans: ['alice'], allowedBots: [], autoCreateSession: false, createWorktree: false,
  agentTool: null, agentModel: null, agentEffort: null, defaultDurationMin: 45, ciUrgent: false,
  pollIntervalSec: 180, baselineAt, lastPollAt: baselineAt + 300_000, lastCiStateJson: null,
  lastError: null, createdAt: baselineAt, updatedAt: baselineAt
}
const author = { username: 'alice' }
const item = { iid: 7, state: 'opened', author, title: 'Work', created_at: at(330), labels: ['bug'] }
type Reply = (resource: string, query: URLSearchParams) => unknown
function mockApi(reply: Reply, instance = host) {
  return vi.fn(async (file: string, args: string[]) => {
    expect(file).toBe(process.execPath)
    const hostname = instance.split(':')[0]
    if (args[0] === 'config') {
      expect(args).toEqual(['config', 'get', 'api_host', '--host', hostname])
      return { stdout: instance + '\n', stderr: '' }
    }
    expect(args.slice(0, -1)).toEqual(['api', '--hostname', hostname, '--method', 'GET'])
    const url = new URL(args.at(-1)!, 'https://api.invalid/')
    const path = url.pathname.slice(1).replace('projects/Team%2FApps%2FCalendar/', '')
    return { stdout: JSON.stringify(reply(path, url.searchParams)), stderr: '' }
  })
}
function poll(overrides: Partial<GithubTriggerBinding>, reply: Reply) {
  return pollGitlabBinding({ ...binding, ...overrides }, {
    glabCliPath: process.execPath, account: 'alice', nowMs: baselineAt + 450_000, execFn: mockApi(reply)
  })
}

describe('GitLab read-only CLI', () => {
  it('selects the requested host and lists nested projects with their default branches', async () => {
    const api = mockApi((path, query) => {
      if (path === 'user') return author
      expect(path).toBe('projects')
      expect(query.get('membership')).toBe('true')
      const project = { path_with_namespace: repo, default_branch: 'dev', visibility: 'private', last_activity_at: at(2) }
      return query.get('page') === '1' ? Array(50).fill(project) : [project]
    })
    expect(await checkGitlabCliStatus(host, process.execPath, api)).toMatchObject({
      authenticated: true, account: 'alice', ghPath: process.execPath
    })
    expect(await listUserGitlabRepos(host, process.execPath, api)).toEqual({
      ok: true, repos: [{ nameWithOwner: repo, defaultBranch: 'dev', isPrivate: true, updatedAt: at(2) }]
    })
    expect(api.mock.calls.map(([, args]) => args[0])).toEqual(['config', 'api', 'config', 'api', 'api'])
    expect(await checkGitlabCliStatus(undefined, process.execPath, mockApi(() => author, 'gitlab.com')))
      .toMatchObject({ authenticated: true })
  })

  it('does not reuse a custom-port login under a bare host binding', async () => {
    const api = mockApi(() => [])
    const result = await pollGitlabBinding({ ...binding, host: 'git.example.test' }, {
      glabCliPath: process.execPath, execFn: api
    })
    expect(result).toMatchObject({ ok: false, events: [] })
    expect(api.mock.calls.map(([, args]) => args[0])).toEqual(['config'])
  })

  it('supports a default host when glab has no explicit api_host', async () => {
    const api = vi.fn(async (_file: string, args: string[]) => ({
      stdout: args[0] === 'config' ? '\n' : JSON.stringify(author), stderr: ''
    }))
    expect((await checkGitlabCliStatus(undefined, process.execPath, api)).authenticated).toBe(true)
  })

  it('requires the configured API endpoint to match before polling a custom port', async () => {
    const api = vi.fn(async () => ({ stdout: 'git.example.test:9443', stderr: '' }))
    const result = await pollGitlabBinding(binding, { glabCliPath: process.execPath, execFn: api })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('glab auth login --hostname git.example.test --api-host git.example.test:8443')
    expect(api).toHaveBeenCalledTimes(1)
  })

  it('fails before dispatch on invalid hosts or missing CLI and never returns CLI stderr', async () => {
    const api = mockApi(() => { throw new Error('401 EXAMPLE_PRIVATE_TOKEN') })
    expect((await checkGitlabCliStatus('--hostname bad', process.execPath, api)).authenticated).toBe(false)
    expect((await checkGitlabCliStatus(host, '/nonexistent/calcode-glab', api)).installed).toBe(false)
    expect(api).not.toHaveBeenCalled()
    const auth = await checkGitlabCliStatus(host, process.execPath, api)
    expect(auth.error).toContain('glab auth login')
    const repos = await listUserGitlabRepos(host, process.execPath, api)
    expect(repos.ok).toBe(false)
    expect(JSON.stringify([auth, repos])).not.toContain('EXAMPLE_PRIVATE_TOKEN')
  })
})

describe('GitLab issue, merge request and discussion intake', () => {
  it('separates equal IIDs, includes replies and diff notes and ignores system activity', async () => {
    const result = await poll({}, (path, query) => {
      if (path === 'issues' || path === 'merge_requests') {
        expect(query.get('updated_after')).toBe(at(240))
        return [item]
      }
      const note = { author, body: '@alice fix', system: false, created_at: at(331) }
      if (path === 'issues/7/discussions') return [{ notes: [
        { ...note, id: 5, system: true },
        { ...note, id: 6, type: 'DiscussionNote' },
        { ...note, id: 7, author: null }
      ] }]
      if (path === 'merge_requests/7/discussions') return [{ notes: [
        { ...note, id: 8, author: { username: 'builder', bot: true }, type: 'DiffNote',
          position: { new_path: 'a.ts', new_line: 12 } },
        { ...note, id: 9, type: 'DiscussionNote' }
      ] }]
      throw new Error(path)
    })
    expect(result.ok).toBe(true)
    expect(result.events).toMatchObject([
      { threadId: key + '#7', kind: 'issue', labels: ['bug'], senderLogin: 'alice' },
      { threadId: key + '!7', kind: 'pull_request', labels: ['bug'] },
      { threadId: key + '#7', kind: 'comment', addressed: true, url: `https://${host}/${repo}/-/issues/7#note_6` },
      { threadId: key + '!7', kind: 'review_comment', senderType: 'bot', body: 'a.ts:12\n\n@alice fix' },
      { threadId: key + '!7', kind: 'review_comment', senderType: 'human', body: '@alice fix' }
    ])
    expect(new Set(result.events.map(e => e.externalId)).size).toBe(5)
  })

  it('listens to comments independently on old items and treats edits as versions', async () => {
    const note = { id: 22, author, body: 'change', created_at: at(-10) }
    for (const edit of [310, 310, 345]) {
      const result = await poll({ listenIssues: false, listenPrs: false }, path => {
        if (path === 'issues') return [{ ...item, state: 'closed', created_at: at(-30) }]
        if (path === 'issues/7/discussions') return [{ notes: [
          { ...note, id: 21, updated_at: at(220) },
          { ...note, updated_at: at(edit) },
          { ...note, updated_at: at(edit) }
        ] }]
        return []
      })
      expect(result.events.map(event => event.externalId)).toEqual([key + ':note:22:' + (baselineAt + edit * 1000)])
    }
  })

  it('bounds pagination, handles overlap, and keeps the cursor on incomplete responses', async () => {
    const page = Array.from({ length: 50 }, (_, i) => ({ ...item, iid: i + 1 }))
    const options = { listenPrs: false, listenComments: false, lastCiStateJson: '{"branch":"main"}' }
    const success = await poll(options, (_, query) => query.get('page') === '1' ? page : [item, { ...item, iid: 51 }])
    expect(success.events).toHaveLength(51)
    for (const second of [page, { message: 'invalid' }, new Error('PRIVATE_TOKEN')]) {
      const failed = await poll(options, (_, query) => {
        if (query.get('page') === '1') return page
        if (second instanceof Error) throw second
        return second
      })
      expect(failed).toMatchObject({ ok: false, events: [], nextCiStateJson: options.lastCiStateJson })
      expect(failed.error).not.toContain('PRIVATE_TOKEN')
    }
  })

  it('does not advance the cursor if discussion fan-out exceeds the per-poll budget', async () => {
    const api = mockApi((path, query) => path === 'issues'
      ? Array.from({ length: query.get('page') === '1' ? 50 : 49 },
          (_, i) => ({ ...item, iid: Number(query.get('page')) * 50 + i }))
      : [])
    const result = await pollGitlabBinding(binding, { glabCliPath: process.execPath, execFn: api })
    expect(api.mock.calls.filter(([, args]) => args[0] === 'api')).toHaveLength(100)
    expect(result).toMatchObject({ ok: false, events: [], nextCiStateJson: null })
    expect(result.error).toContain('上限')
  })
})

describe('GitLab default-branch CI', () => {
  it('baselines once, detects new failures and never replays an already failed pipeline', async () => {
    let lastCiStateJson: string | null = null
    const check = async (id: number, status: string, branch = 'Release/stable') => {
      const result = await poll({
        defaultBranch: branch, listenIssues: false, listenPrs: false, listenComments: false, listenCi: true, lastCiStateJson
      }, (path, query) => {
        expect(path).toBe('pipelines')
        expect(query.get('ref')).toBe(branch)
        expect(query.get('scope')).toBe('branches')
        return id ? [{ id, status, ref: branch, sha: 'abbc' }] : []
      })
      expect(result.ok).toBe(true)
      lastCiStateJson = result.nextCiStateJson
      return result.events
    }
    expect(await check(8, 'failed')).toEqual([])
    expect(await check(8, 'failed')).toEqual([])
    expect(await check(9, 'running')).toEqual([])
    expect(await check(9, 'failed')).toMatchObject([{
      kind: 'ci', senderType: 'system', externalId: key + ':ci:Release/stable:9',
      url: `https://${host}/${repo}/-/pipelines/9`
    }])
    expect(await check(9, 'running')).toEqual([])
    expect(await check(9, 'failed')).toEqual([])
    expect(await check(10, 'failed')).toHaveLength(1)
    expect(await check(11, 'failed', 'main')).toEqual([])
    expect(await check(0, '', 'dev')).toEqual([])
    expect(await check(12, 'failed', 'dev')).toHaveLength(1)
    lastCiStateJson = JSON.stringify({ branch: 'dev' })
    expect(await check(13, 'failed', 'dev')).toEqual([])
  })
})
