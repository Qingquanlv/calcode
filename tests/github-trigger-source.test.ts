import { describe, expect, it } from 'vitest'
import { checkGithubCliStatus, listUserGithubRepos, pollGithubBinding } from '../src/main/services/github-trigger-source'
import { setLanguagePreference } from '../src/shared/i18n'
import type { GithubTriggerBinding } from '../src/shared/types'

const baselineAt = Date.parse('2026-12-18T10:00:00Z')
const timestamp = (seconds: number) => new Date(baselineAt + seconds * 1000).toISOString()
const binding: GithubTriggerBinding = {
  id: 'demo', repo: 'Org/Repo', projectId: null, projectName: null, projectPath: null,
  defaultBranch: 'main', enabled: true, trustMode: 'observe',
  listenIssues: true, listenPrs: true, listenComments: true, listenCi: false,
  labels: [], allowedHumans: ['alice'], allowedBots: [], autoCreateSession: true, createWorktree: false,
  agentTool: null, agentModel: null, agentEffort: null, defaultDurationMin: 45, ciUrgent: true,
  pollIntervalSec: 180, baselineAt, lastPollAt: baselineAt + 300_000, lastCiStateJson: null,
  lastError: null, createdAt: baselineAt, updatedAt: baselineAt
}

function poll(overrides: Partial<GithubTriggerBinding>, reply: (path: string, page: number) => unknown) {
  return pollGithubBinding({ ...binding, ...overrides }, {
    ghCliPath: process.execPath,
    nowMs: baselineAt + 450_000,
    execFn: async (_file, args) => {
      const url = new URL(args.at(-1)!, 'https://api.github.test/')
      const path = url.pathname.replace('/repos/Org/Repo/', '')
      return { stdout: JSON.stringify(reply(path, Number(url.searchParams.get('page') ?? 1))), stderr: '' }
    }
  })
}

describe('GitHub issue and comment identities', () => {
  it('limits scope parsing to the current line of auth status output', async () => {
    const status = await checkGithubCliStatus(process.execPath, async (_file, args) => ({
      stdout: args[0] === 'api' ? '{"login":"alice"}' : 'Token scopes:\nToken: private-token',
      stderr: ''
    }))
    expect(status).toMatchObject({ authenticated: true, scopes: [] })
  })

  it.each(['HTTP 403', 'JSON', 'offline'])('keeps private CLI output out of %s errors', async failure => {
    const execFn = async () => {
      if (failure === 'JSON') return { stdout: 'private-repo', stderr: '' }
      throw new Error(`private-repo (${failure}) private-token`)
    }
    setLanguagePreference('en')
    try {
      const results = await Promise.all([
        checkGithubCliStatus(process.execPath, execFn),
        listUserGithubRepos(process.execPath, execFn),
        pollGithubBinding(binding, { ghCliPath: process.execPath, execFn })
      ])
      for (const result of results) {
        expect(result.error).toContain(failure === 'offline' ? 'gh auth' : failure)
        expect(result.error).not.toMatch(/private-|\p{Script=Han}/u)
      }
    } finally {
      setLanguagePreference('system')
    }
  })

  it('uses parent labels for comments and reviews, fetching a missing thread only once', async () => {
    const consulted: string[] = []
    const comment = { body: 'Details', created_at: timestamp(330), user: { login: 'alice' } }
    const result = await poll({ labels: ['bug'] }, path => {
      if (path === 'issues') return [
        { number: 4, title: 'Old', created_at: timestamp(-1), labels: [{ name: 'bug' }] },
        { number: 8, title: 'Closed', state: 'closed', created_at: timestamp(310), labels: [] }
      ]
      if (path === 'issues/comments') return [
        { ...comment, id: 1, issue_url: '/issues/4' },
        { ...comment, id: 2, issue_url: '/issues/5' }
      ]
      if (path === 'pulls/comments') return [{ ...comment, id: 3, pull_request_url: '/pulls/5' }]
      consulted.push(path)
      return { number: 5, labels: [{ name: 'docs' }] }
    })
    expect(result.events.map(e => e.labels)).toEqual([['bug'], ['docs'], ['docs']])
    expect(consulted).toEqual(['issues/5'])
  })

  it('keeps the cursor when parent labels cannot be read in comments-only mode', async () => {
    const result = await poll({ labels: ['bug'], listenIssues: false, listenPrs: false }, path => {
      if (path === 'issues') return []
      if (path === 'issues/comments') return [{ id: 1, body: 'A', issue_url: '/issues/4', created_at: timestamp(320) }]
      if (path === 'pulls/comments') return []
      throw new Error('Could not verify labels')
    })
    expect(result).toMatchObject({ ok: false, events: [], nextCiStateJson: null })
  })

  it('retains post-baseline issues with late activity, without treating comments as new openings', async () => {
    const issue = { number: 5, title: 'Bug', created_at: timestamp(10) }
    const pr = { ...issue, number: 6, pull_request: {} }
    const fetch = (update: number) => poll({}, path => {
      if (path === 'issues') return [
        { ...issue, number: 4, created_at: timestamp(-10), updated_at: timestamp(update) },
        { ...issue, number: 9, created_at: 'invalid', updated_at: timestamp(update) },
        { ...issue, updated_at: timestamp(update) },
        { ...pr, updated_at: timestamp(update) }
      ]
      if (path === 'issues/comments') return [{
        id: 31, issue_url: '/issues/4', body: 'New comment on an old issue', created_at: timestamp(update)
      }]
      return []
    })
    for (const update of [350, 400]) {
      const result = await fetch(update)
      expect(result.events.map(e => e.externalId)).toEqual([
        'Org/Repo:issue:5', 'Org/Repo:pull_request:6', 'Org/Repo:comment:31:' + (baselineAt + update * 1000)
      ])
      expect(result.events[0].eventAt).toBe(baselineAt + 10_000)
    }
  })

  it('keeps one candidate on overlapping pages and versions edits to comments and review comments', async () => {
    const fetch = (updated: number) => poll({ listenIssues: false, listenPrs: false }, (path, page) => {
      const row = { id: 7, body: 'Details', created_at: timestamp(5), updated_at: timestamp(updated) }
      if (path === 'pulls/comments') return [{ ...row, pull_request_url: '/pulls/9', path: 'a.ts', line: 8 }]
      const comment = { ...row, issue_url: '/issues/9' }
      return page === 1 ? Array.from({ length: 50 }, (_, i) => ({ ...comment, id: i + 1 })) : [comment]
    })
    for (const updated of [350, 350, 400]) {
      const result = await fetch(updated)
      expect(result.events).toHaveLength(51)
      const suffix = ':7:' + (baselineAt + updated * 1000)
      expect(result.events.filter(e => e.externalId.endsWith(suffix)).map(e => e.externalId)).toEqual([
        'Org/Repo:comment' + suffix, 'Org/Repo:review_comment' + suffix
      ])
      expect(result.events.every(event => event.threadId === 'Org/Repo#9')).toBe(true)
    }
  })

  it('falls back to creation time for broken edits, never to a changing poll time', async () => {
    const result = await poll({ listenIssues: false, listenPrs: false }, path => path === 'pulls/comments' ? [] : [
      { id: 8, issue_url: '/issues/4', body: 'A', created_at: timestamp(320), updated_at: 'invalid' },
      { id: 9, issue_url: '/issues/4', body: 'B', updated_at: 'invalid' }
    ])
    expect(result.events.map(e => e.eventAt)).toEqual([baselineAt + 320_000])
  })
})

const sha = 'a'.repeat(40)
const ciBinding = { listenIssues: false, listenPrs: false, listenComments: false, listenCi: true }
const failure = (name: string) => ({ name, status: 'completed', conclusion: 'failure' })

describe('GitHub CI snapshots', () => {
  it('does not alert on baseline, replay or partial recovery, and detects regression after recovery', async () => {
    let lastCiStateJson: string | null = null
    const check = async (failed: string[], head = sha) => {
      const result = await poll({ ...ciBinding, lastCiStateJson }, path => {
        if (path === 'commits/main') return { sha: head }
        if (path.endsWith('/check-runs')) return { check_runs: failed.map(failure) }
        return { statuses: [] }
      })
      expect(result.ok).toBe(true)
      lastCiStateJson = result.nextCiStateJson
      return result.events.map(e => e.externalId)
    }
    expect(await check(['build'])).toEqual([])
    const first = await check(['build', 'lint'])
    expect(first).toHaveLength(1)
    expect(await check(['lint', 'build'])).toEqual([])
    expect(await check(['build'])).toEqual([])
    expect(await check([])).toEqual([])
    const again = await check(['build', 'lint'])
    expect(again).toHaveLength(1)
    expect(again).not.toEqual(first)
    expect(await check(['build', 'lint'], 'b'.repeat(40))).toHaveLength(1)
  })

  it('reads all check and status pages and preserves the old snapshot on partial results', async () => {
    const lastCiStateJson = JSON.stringify({ branch: 'main', revision: 2, failures: [] })
    const fetch = (fail: boolean) => poll({ ...ciBinding, lastCiStateJson }, (path, page) => {
      if (path === 'commits/main') return { sha }
      if (path.endsWith('/check-runs')) return {
        check_runs: page === 1 ? Array(100).fill({ name: 'ok', status: 'completed', conclusion: 'success' }) : [failure('build')]
      }
      if (page === 2 && fail) throw new Error('Page unavailable')
      return {
        total_count: 2,
        statuses: page === 1 ? [{ context: 'ok', state: 'success' }] : [{ context: 'lint', state: 'error' }]
      }
    })
    const result = await fetch(false)
    expect(result.events).toHaveLength(1)
    expect(result.events[0].body).toContain('check:build:failure')
    expect(result.events[0].body).toContain('status:lint:error')
    expect(await fetch(true)).toMatchObject({ ok: false, events: [], nextCiStateJson: lastCiStateJson })
  })

  it('upgrades a legacy snapshot without repeating the same failure or accepting a truncated page', async () => {
    const lastCiStateJson = JSON.stringify({ branch: 'main', revision: 4, failures: ['check:build:failure'] })
    const fetch = (total: number) => poll({ ...ciBinding, lastCiStateJson }, (path, page) => {
      if (path === 'commits/main') return { sha }
      if (path.endsWith('/check-runs')) return { total_count: total, check_runs: page === 1 ? [failure('build')] : [] }
      return { statuses: [] }
    })
    const result = await fetch(1)
    expect(result).toMatchObject({ ok: true, events: [] })
    expect(JSON.parse(result.nextCiStateJson!)).toMatchObject({ revision: 4, sha })
    expect(await fetch(2)).toMatchObject({ ok: false, events: [], nextCiStateJson: lastCiStateJson })
  })
})
