import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  executeCalCodeTool,
  formatShortRange,
  MANUAL_CHAT_TOOLS,
  type ToolExecutionContext
} from '../src/main/services/calcode-tools'
import { createDeterministicTriggerDispatcher } from '../src/main/services/deterministic-trigger-dispatcher'
import { CALCODE_OUTBOX_MARKER } from '../src/main/services/github-trigger-source'
import { getRepoWorkItem, listRepoWorkItems } from '../src/main/services/repo-work-items'
import { SettingsStore } from '../src/main/services/settings-store'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { WorkTaskService } from '../src/main/services/work-task-service'
import type { ProjectRemoteInfo } from '../src/shared/types'

const BASE_NOW = Date.parse('2026-12-22T10:00:00+08:00')
const GH_SECRET = ['ghp', '1234567890abcdef1234567890abcdef1234'].join('_')

function createTestCtx(
  cache: AppCacheDb,
  overrides: Partial<ToolExecutionContext> = {}
): ToolExecutionContext {
  const settingsStore = new SettingsStore(cache)
  const workTaskService = new WorkTaskService({ cache, now: () => BASE_NOW })
  return {
    cache,
    settingsStore,
    workTaskService,
    defaultWindowStart: BASE_NOW - 86_400_000,
    defaultWindowEnd: BASE_NOW + 7 * 86_400_000,
    nowMs: BASE_NOW,
    getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: BASE_NOW }),
    getSessionDetail: async () => ({ state: null, summary: null }),
    searchSessions: async () => [],
    seenRows: new Map(),
    calendarActions: [],
    undoEntries: [],
    loadedSkill: null,
    createdCalendarEventIds: [],
    ...overrides
  }
}

describe('repo work items & deterministic sourceRef calendar dedup', () => {
  let cache: AppCacheDb

  beforeEach(() => {
    cache = new AppCacheDb(':memory:')
    cache.saveGithubAutomationConfig({
      ghCliPath: process.execPath,
      glabCliPath: process.execPath
    })
  })

  afterEach(() => {
    cache.close()
  })

  it('builds allowlist from all bindings (even disabled/observe) plus local projects deduped by repositoryKey', async () => {
    // Disabled observe GitHub binding
    const projA = cache.upsertProjectByPath('/repos/demo-gh', 'DemoGH')
    cache.upsertGithubBinding({
      provider: 'github',
      repo: 'Org/Demo',
      projectId: projA.id,
      projectName: projA.name,
      projectPath: projA.rootPath,
      enabled: false,
      trustMode: 'observe'
    })
    // Local project pointing to same GitHub repo (different casing) -> deduped
    const projADup = cache.upsertProjectByPath('/repos/demo-gh-dup', 'DemoGHDup')
    // Local project pointing to an unbound GitLab repo
    const projGl = cache.upsertProjectByPath('/repos/demo-gl', 'DemoGL')

    const remotes: Record<string, ProjectRemoteInfo | null> = {
      [projA.rootPath]: { provider: 'github', repo: 'org/demo', remoteUrl: 'https://github.com/org/demo.git' },
      [projADup.rootPath]: { provider: 'github', repo: 'ORG/DEMO', remoteUrl: 'https://github.com/ORG/DEMO.git' },
      [projGl.rootPath]: {
        provider: 'gitlab',
        host: 'git.example.test:8443',
        repo: 'team/sub/app',
        remoteUrl: 'https://git.example.test:8443/team/sub/app.git'
      }
    }

    const ghExecFn = vi.fn(async (_file: string, args: string[]) => {
      const target = args.at(-1) ?? ''
      if (target.includes('/pulls?')) return { stdout: '[]', stderr: '' }
      return {
        stdout: JSON.stringify([
          {
            number: 1,
            state: 'open',
            title: 'GH issue',
            body: 'Body text',
            user: { login: 'alice', type: 'User' },
            assignees: [],
            labels: [],
            html_url: 'https://github.com/Org/Demo/issues/1',
            updated_at: '2026-12-22T01:00:00Z'
          }
        ]),
        stderr: ''
      }
    })
    const glabExecFn = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === 'config') {
        return { stdout: 'git.example.test:8443\n', stderr: '' }
      }
      const target = args.at(-1) ?? ''
      if (target.includes('/issues')) {
        return {
          stdout: JSON.stringify([
            {
              iid: 2,
              state: 'opened',
              title: 'GL issue',
              description: 'Desc',
              author: { username: 'bob' },
              assignees: [],
              labels: ['bug'],
              web_url: 'https://git.example.test:8443/team/sub/app/-/issues/2',
              updated_at: '2026-12-22T02:00:00Z'
            }
          ]),
          stderr: ''
        }
      }
      return { stdout: '[]', stderr: '' }
    })

    const res = await listRepoWorkItems(
      {
        cache,
        ghCliPath: process.execPath,
        glabCliPath: process.execPath,
        ghExecFn,
        glabExecFn,
        resolveRemoteSource: async (dir) => remotes[dir] ?? null,
        nowMs: BASE_NOW
      },
      {}
    )

    expect(res.ok).toBe(true)
    expect(res.warnings).toEqual([])
    expect(res.queriedRepos).toEqual([
      'Org/Demo',
      'gitlab:git.example.test:8443/team/sub/app'
    ])
    expect(res.items).toHaveLength(2)
    expect(res.items.find((i) => i.provider === 'gitlab')).toMatchObject({
      projectId: projGl.id,
      projectName: 'DemoGL',
      sourceRef: 'gitlab:git.example.test:8443/team/sub/app#2'
    })
    // GitHub repo queried once even though two local projects + one binding pointed to it
    const ghIssueCalls = ghExecFn.mock.calls.filter(([, args]) => args.at(-1)?.includes('/issues?'))
    expect(ghIssueCalls).toHaveLength(1)
  })

  it('blocks unregistered repos in list_repo_work_items and get_repo_work_item with 0 CLI calls', async () => {
    cache.upsertGithubBinding({
      provider: 'github',
      repo: 'owner/allowed',
      enabled: true,
      trustMode: 'auto'
    })
    const ghExecFn = vi.fn(async () => ({ stdout: '[]', stderr: '' }))
    const glabExecFn = vi.fn(async () => ({ stdout: '[]', stderr: '' }))
    const ctx = createTestCtx(cache, {
      ghExecFn,
      glabExecFn,
      resolveRemoteSource: async () => null
    })

    const listRes = await executeCalCodeTool(
      'list_repo_work_items',
      { repo: 'secret-org/unregistered' },
      ctx
    )
    expect(listRes.ok).toBe(false)
    expect((listRes.result as { error?: string }).error).toBeTruthy()

    const detailGhRes = await executeCalCodeTool(
      'get_repo_work_item',
      { provider: 'github', repo: 'secret-org/unregistered', kind: 'issue', number: 1 },
      ctx
    )
    expect(detailGhRes.ok).toBe(false)
    expect((detailGhRes.result as { error?: string }).error).toBeTruthy()

    const detailGlRes = await executeCalCodeTool(
      'get_repo_work_item',
      {
        provider: 'gitlab',
        host: 'evil.example.test',
        repo: 'secret-org/unregistered',
        kind: 'pr',
        number: 5
      },
      ctx
    )
    expect(detailGlRes.ok).toBe(false)
    expect(ghExecFn).not.toHaveBeenCalled()
    expect(glabExecFn).not.toHaveBeenCalled()
  })

  it('lists GitHub & GitLab items with @me resolution, redaction, <=240 preview, localStatus annotation, and partial warnings', async () => {
    const ghProject = cache.upsertProjectByPath('/repos/gh-app', 'GhApp')
    cache.upsertGithubBinding({
      provider: 'github',
      repo: 'acme/gh-app',
      projectId: ghProject.id,
      projectName: ghProject.name,
      enabled: true,
      trustMode: 'auto'
    })
    const glHost = 'git.example.test:8443'
    cache.upsertGithubBinding({
      provider: 'gitlab',
      host: glHost,
      repo: 'team/gl-app',
      enabled: false,
      trustMode: 'observe'
    })
    cache.upsertGithubBinding({
      provider: 'github',
      repo: 'acme/broken',
      enabled: false,
      trustMode: 'observe'
    })

    // Seed local statuses for 6 distinct states
    const seedTask = (
      num: number,
      sub: {
        status: 'pending' | 'running' | 'failed'
        runState?: 'queued' | 'running' | 'waiting_human' | 'in_review' | 'completed'
        prNumber?: number | null
      }
    ) => {
      const startAt = Date.parse('2026-12-22T14:00:00+08:00')
      const endAt = Date.parse('2026-12-22T15:00:00+08:00')
      const ev = cache.createLocalCalendarEvent({
        projectName: ghProject.name,
        title: `Subtask #${num}`,
        startAt,
        endAt
      })
      cache.upsertCalendarAutomation(ev.eventId, {
        projectId: ghProject.id,
        projectName: ghProject.name,
        sourceKind: 'github',
        sourceRef: `acme/gh-app#${num}`,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })
      cache.updateCalendarAutomationRuntime(ev.eventId, {
        status: sub.status,
        runState: sub.runState ?? null,
        prNumber: sub.prNumber ?? null,
        closedAt: sub.runState === 'completed' ? BASE_NOW : null
      })
    }

    seedTask(10, { status: 'pending', runState: 'queued' }) // scheduled
    seedTask(11, { status: 'running', runState: 'running' }) // running
    seedTask(12, { status: 'failed', runState: 'waiting_human' }) // waiting_human
    seedTask(13, { status: 'pending', runState: 'in_review', prNumber: 99 }) // in_review
    seedTask(14, { status: 'pending', runState: 'completed' }) // completed
    // #15 has no local task -> unscheduled

    const longSecretBody = `Token leak ${GH_SECRET} ` + 'x'.repeat(300)
    const ghExecFn = vi.fn(async (_file: string, args: string[]) => {
      expect(args[0]).toBe('api')
      expect(args[1]).toBe('--method')
      expect(args[2]).toBe('GET')
      const endpoint = args[3] ?? ''
      if (endpoint === 'user') return { stdout: JSON.stringify({ login: 'dev-me' }), stderr: '' }
      if (endpoint.includes('acme/broken')) throw new Error('HTTP 403 forbidden')
      if (endpoint.includes('acme/gh-app/issues?')) {
        expect(endpoint).toContain('assignee=dev-me')
        return {
          stdout: JSON.stringify([
            10, 11, 12, 13, 14, 15
          ].map((num) => ({
            number: num,
            state: 'open',
            title: `Issue ${num}`,
            body: longSecretBody,
            user: { login: 'alice', type: 'User' },
            assignees: [{ login: 'dev-me' }],
            labels: [{ name: 'bug' }],
            html_url: `https://github.com/acme/gh-app/issues/${num}`,
            updated_at: `2026-12-22T0${num - 9}:00:00Z`,
            ...(num === 15 ? { pull_request: {} } : {})
          }))),
          stderr: ''
        }
      }
      if (endpoint.includes('acme/gh-app/pulls?')) {
        return {
          stdout: JSON.stringify([
            {
              number: 15,
              head: { ref: 'feat/chat-items' },
              base: { ref: 'main' },
              draft: true
            }
          ]),
          stderr: ''
        }
      }
      throw new Error(`Unexpected gh endpoint: ${endpoint}`)
    })

    const glabExecFn = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === 'config') {
        expect(args).toEqual(['config', 'get', 'api_host', '--host', 'git.example.test'])
        return { stdout: `${glHost}\n`, stderr: '' }
      }
      expect(args.slice(0, 4)).toEqual(['api', '--hostname', 'git.example.test', '--method'])
      expect(args[4]).toBe('GET')
      const endpoint = args[5] ?? ''
      if (endpoint === 'user') return { stdout: JSON.stringify({ username: 'gl-me' }), stderr: '' }
      if (endpoint.includes('/merge_requests?')) {
        expect(endpoint).toContain('assignee_username=gl-me')
        return {
          stdout: JSON.stringify([
            {
              iid: 7,
              state: 'opened',
              title: 'Refactor MR',
              description: `GL secret ${GH_SECRET}`,
              author: { username: 'carol' },
              assignees: [{ username: 'gl-me' }],
              labels: ['refactor'],
              source_branch: 'refactor/mr',
              target_branch: 'main',
              draft: false,
              web_url: `https://${glHost}/team/gl-app/-/merge_requests/7`,
              updated_at: '2026-12-22T08:00:00Z'
            }
          ]),
          stderr: ''
        }
      }
      if (endpoint.includes('/issues?')) return { stdout: '[]', stderr: '' }
      throw new Error(`Unexpected glab endpoint: ${endpoint}`)
    })

    const res = await listRepoWorkItems(
      {
        cache,
        ghCliPath: process.execPath,
        glabCliPath: process.execPath,
        ghExecFn,
        glabExecFn,
        resolveRemoteSource: async () => null,
        nowMs: BASE_NOW
      },
      { assignee: '@me', state: 'open' }
    )

    expect(res.ok).toBe(true)
    expect(res.warnings).toHaveLength(1)
    expect(res.warnings[0]).toContain('acme/broken')

    const byRef = new Map(res.items.map((item) => [item.sourceRef, item]))
    const expectedRange = formatShortRange(
      Date.parse('2026-12-22T14:00:00+08:00'),
      Date.parse('2026-12-22T15:00:00+08:00')
    )
    expect(byRef.get('acme/gh-app#10')?.localStatus).toBe('scheduled')
    expect(byRef.get('acme/gh-app#10')?.scheduledRange).toBe(expectedRange)
    expect(byRef.get('acme/gh-app#11')?.localStatus).toBe('running')
    expect(byRef.get('acme/gh-app#12')?.localStatus).toBe('waiting_human')
    expect(byRef.get('acme/gh-app#13')?.localStatus).toBe('in_review')
    expect(byRef.get('acme/gh-app#14')?.localStatus).toBe('completed')
    expect(byRef.get('acme/gh-app#15')).toMatchObject({
      kind: 'pr',
      localStatus: 'unscheduled',
      sourceBranch: 'feat/chat-items',
      targetBranch: 'main',
      isDraft: true
    })
    expect(byRef.get(`gitlab:${glHost}/team/gl-app!7`)).toMatchObject({
      provider: 'gitlab',
      host: glHost,
      kind: 'pr',
      sourceBranch: 'refactor/mr',
      targetBranch: 'main',
      isDraft: false,
      localStatus: 'unscheduled'
    })

    for (const item of res.items) {
      expect(item.bodyPreview.length).toBeLessThanOrEqual(240)
      expect(item.bodyPreview).not.toContain(GH_SECRET)
    }
  })

  it('fetches redacted detail (<=6000 chars) and up to 10 recent non-system comments filtering outbox marker', async () => {
    const glHost = 'git.example.test:8443'
    cache.upsertGithubBinding({
      provider: 'gitlab',
      host: glHost,
      repo: 'team/gl-app',
      enabled: false,
      trustMode: 'observe'
    })
    cache.upsertGithubBinding({
      provider: 'github',
      repo: 'acme/gh-app',
      enabled: false,
      trustMode: 'observe'
    })

    const ghExecFn = vi.fn(async (_file: string, args: string[]) => {
      const endpoint = args.at(-1) ?? ''
      if (endpoint.endsWith('/issues/42')) {
        return {
          stdout: JSON.stringify({
            number: 42,
            state: 'open',
            title: 'Long issue',
            body: `Secret ${GH_SECRET}\n` + 'a'.repeat(7000),
            user: { login: 'alice', type: 'User' },
            assignees: [],
            labels: ['bug'],
            html_url: 'https://github.com/acme/gh-app/issues/42',
            updated_at: '2026-12-22T05:00:00Z'
          }),
          stderr: ''
        }
      }
      if (endpoint.includes('/issues/42/comments')) {
        const comments = Array.from({ length: 13 }, (_, idx) => ({
          id: idx + 1,
          body: idx === 11
            ? `Bot echo\n\n${CALCODE_OUTBOX_MARKER}abc -->`
            : `Comment ${idx + 1} ${GH_SECRET}`,
          user: { login: `u${idx + 1}`, type: 'User' },
          created_at: `2026-12-22T01:${String(idx).padStart(2, '0')}:00Z`
        }))
        return { stdout: JSON.stringify(comments), stderr: '' }
      }
      return { stdout: '[]', stderr: '' }
    })

    const glabExecFn = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === 'config') return { stdout: `${glHost}\n`, stderr: '' }
      const endpoint = args.at(-1) ?? ''
      if (endpoint.endsWith('/merge_requests/9')) {
        return {
          stdout: JSON.stringify({
            iid: 9,
            state: 'opened',
            title: 'MR 9',
            description: `MR body ${GH_SECRET} ` + 'b'.repeat(6500),
            author: { username: 'bob' },
            assignees: [],
            labels: ['mr'],
            source_branch: 'feat/mr9',
            target_branch: 'main',
            draft: true,
            web_url: `https://${glHost}/team/gl-app/-/merge_requests/9`,
            updated_at: '2026-12-22T06:00:00Z'
          }),
          stderr: ''
        }
      }
      if (endpoint.includes('/merge_requests/9/notes')) {
        const notes = [
          {
            id: 100,
            system: true,
            body: 'added 1 commit',
            author: { username: 'bob' },
            created_at: '2026-12-22T06:01:00Z'
          },
          {
            id: 101,
            system: false,
            body: `Auto reply ${CALCODE_OUTBOX_MARKER}xyz -->`,
            author: { username: 'bot' },
            created_at: '2026-12-22T06:02:00Z'
          },
          ...Array.from({ length: 12 }, (_, idx) => ({
            id: 200 + idx,
            system: false,
            body: `Note ${idx + 1} ${GH_SECRET}`,
            author: { username: `gl${idx + 1}` },
            created_at: `2026-12-22T06:${String(10 + idx).padStart(2, '0')}:00Z`
          }))
        ]
        return { stdout: JSON.stringify(notes), stderr: '' }
      }
      return { stdout: '[]', stderr: '' }
    })

    const ghDetail = await getRepoWorkItem(
      { cache, ghCliPath: process.execPath, glabCliPath: process.execPath, ghExecFn, glabExecFn, resolveRemoteSource: async () => null },
      { provider: 'github', repo: 'acme/gh-app', kind: 'issue', number: 42 }
    )
    expect(ghDetail.ok).toBe(true)
    expect(ghDetail.item?.body.length).toBeLessThanOrEqual(6000)
    expect(ghDetail.item?.body).not.toContain(GH_SECRET)
    expect(ghDetail.item?.comments).toHaveLength(10)
    expect(ghDetail.item?.comments.every((c) => !c.body.includes(CALCODE_OUTBOX_MARKER))).toBe(true)
    expect(ghDetail.item?.comments.every((c) => !c.body.includes(GH_SECRET))).toBe(true)
    // Kept latest 10 (excluding filtered #12, so #3..#11 and #13)
    expect(ghDetail.item?.comments.map((c) => c.author)).toEqual([
      'u3', 'u4', 'u5', 'u6', 'u7', 'u8', 'u9', 'u10', 'u11', 'u13'
    ])

    const glDetail = await getRepoWorkItem(
      { cache, ghCliPath: process.execPath, glabCliPath: process.execPath, ghExecFn, glabExecFn, resolveRemoteSource: async () => null },
      { provider: 'gitlab', host: glHost, repo: 'team/gl-app', kind: 'pr', number: 9 }
    )
    expect(glDetail.ok).toBe(true)
    expect(glDetail.item?.sourceRef).toBe(`gitlab:${glHost}/team/gl-app!9`)
    expect(glDetail.item?.body.length).toBeLessThanOrEqual(6000)
    expect(glDetail.item?.body).not.toContain(GH_SECRET)
    expect(glDetail.item?.comments).toHaveLength(10)
    expect(glDetail.item?.comments.every((c) => !c.body.includes(CALCODE_OUTBOX_MARKER))).toBe(true)
    expect(glDetail.item?.comments.every((c) => !c.body.includes('added 1 commit'))).toBe(true)
    expect(glDetail.item?.comments.map((c) => c.author)).toEqual([
      'gl3', 'gl4', 'gl5', 'gl6', 'gl7', 'gl8', 'gl9', 'gl10', 'gl11', 'gl12'
    ])
  })

  it('enforces deterministic sourceRef dedup and PR #73 worktree forcing in create_calendar_event', async () => {
    const project = cache.upsertProjectByPath('/repos/pr-proj', 'PrProj')
    cache.upsertGithubBinding({
      provider: 'github',
      repo: 'owner/repo',
      projectId: project.id,
      projectName: project.name,
      defaultBranch: 'develop',
      deliveryMode: 'create_pr',
      enabled: false,
      trustMode: 'observe'
    })

    const ctx = createTestCtx(cache)
    // 1st call creates local calendar event (pendingOps) + automation with forced worktree & binding defaultBranch
    const first = await executeCalCodeTool(
      'create_calendar_event',
      {
        title: 'Fix auth redirect',
        startAt: '2026-12-22T14:00:00+08:00',
        endAt: '2026-12-22T15:00:00+08:00',
        projectId: project.id,
        priority: 'P0',
        sourceKind: 'github',
        sourceRef: 'owner/repo#42',
        sourceUrl: 'https://github.com/owner/repo/issues/42',
        createWorktree: false
      },
      ctx
    )
    expect(first.ok).toBe(true)
    expect(first.result).toMatchObject({
      created: true,
      createWorktree: true,
      baseBranch: 'develop',
      sourceKind: 'github',
      sourceRef: 'owner/repo#42'
    })
    const createdEventId = (first.result as { eventId: string }).eventId
    expect(createdEventId).toBeTruthy()
    expect(cache.getCalendarAutomation(createdEventId)).toMatchObject({
      sourceKind: 'github',
      sourceRef: 'owner/repo#42',
      sourceUrl: 'https://github.com/owner/repo/issues/42',
      priority: 'P0',
      createWorktree: true,
      baseBranch: 'develop'
    })
    expect(cache.getLocalCalendarCache().pendingOps.length).toBe(1)
    expect(cache.getEffectiveCalendarEvents()).toHaveLength(1)

    // 2nd call with case-variant sourceRef and NO taskId -> duplicateBlocked
    ctx.undoEntries = []
    ctx.calendarActions = []
    const second = await executeCalCodeTool(
      'create_calendar_event',
      {
        title: 'Duplicate auth redirect',
        startAt: '2026-12-22T16:00:00+08:00',
        endAt: '2026-12-22T17:00:00+08:00',
        sourceKind: 'github',
        sourceRef: 'OWNER/REPO#42'
      },
      ctx
    )
    expect(second.ok).toBe(true)
    expect(second.result).toMatchObject({
      created: false,
      duplicateBlocked: true
    })
    expect((second.result as { existingScheduledEvents: unknown[] }).existingScheduledEvents).toHaveLength(1)
    expect(cache.getEffectiveCalendarEvents()).toHaveLength(1)
    expect(ctx.undoEntries).toHaveLength(0)

    // 3rd call passing explicit tag ID (via taskId) appends a second block under that Tag and does NOT mark createdTagId
    const tag = cache.upsertTag({ name: 'Auth redirect', projectId: project.id, projectName: project.name })
    const third = await executeCalCodeTool(
      'create_calendar_event',
      {
        title: 'Follow-up auth redirect',
        startAt: '2026-12-22T16:00:00+08:00',
        endAt: '2026-12-22T17:00:00+08:00',
        projectId: project.id,
        taskId: tag.id,
        sourceKind: 'github',
        sourceRef: 'owner/repo#42'
      },
      ctx
    )
    expect(third.ok).toBe(true)
    expect(cache.getEffectiveCalendarEvents()).toHaveLength(2)
    expect(cache.listTags()).toHaveLength(1)
    expect(ctx.undoEntries[0]?.createdTagId).toBeUndefined()

    // Undoing the 3rd message leaves the Tag and 1st block intact
    cache.saveTaskChatMessage({
      id: 'msg-third',
      role: 'assistant',
      content: 'added second block',
      createdAt: BASE_NOW,
      undoEntries: ctx.undoEntries
    })
    const chat = new TaskChatService(ctx)
    const undone = await chat.undoMessage('msg-third')
    expect(undone.ok).toBe(true)
    expect(cache.getEffectiveCalendarEvents()).toHaveLength(1)
    expect(cache.getTag(tag.id)).not.toBeNull()
  })

  it('removes taskType/forceCreate/fuzzy blocking from submit_automation_task and enforces sourceRef dedup', async () => {
    const createSchema = MANUAL_CHAT_TOOLS.find((t) => t.function.name === 'create_calendar_event')!
    const submitSchema = MANUAL_CHAT_TOOLS.find((t) => t.function.name === 'submit_automation_task')!
    const inspectSchema = MANUAL_CHAT_TOOLS.find((t) => t.function.name === 'inspect_automation_status')!

    expect(Object.keys((createSchema.function.parameters as { properties: Record<string, unknown> }).properties))
      .not.toContain('taskType')
    expect(Object.keys((createSchema.function.parameters as { properties: Record<string, unknown> }).properties))
      .toEqual(expect.arrayContaining(['sourceKind', 'sourceRef', 'sourceUrl', 'launchMode']))

    const submitProps = Object.keys(
      (submitSchema.function.parameters as { properties: Record<string, unknown> }).properties
    )
    expect(submitProps).not.toContain('taskType')
    expect(submitProps).not.toContain('forceCreate')
    expect(submitProps).toEqual(expect.arrayContaining(['sourceKind', 'sourceRef', 'sourceUrl']))
    expect(inspectSchema.function.description).not.toContain('Orchestrator')

    const project = cache.upsertProjectByPath('/repos/sub-proj', 'SubProj')
    cache.updateProjectWorkflow(project.id, { deliveryMode: 'push' })
    const ctx = createTestCtx(cache)

    // Two similar manual titles without sourceRef both succeed (no fuzzy blocking)
    const m1 = await executeCalCodeTool(
      'submit_automation_task',
      { title: 'Fix login timeout issue', projectId: project.id, autoCreateSession: false },
      ctx
    )
    const m2 = await executeCalCodeTool(
      'submit_automation_task',
      { title: 'Fix login timeout issue', projectId: project.id, autoCreateSession: false },
      ctx
    )
    expect(m1.result).toMatchObject({ created: true, createWorktree: true })
    expect(m2.result).toMatchObject({ created: true, createWorktree: true })

    // sourceRef dedup works identically in submit_automation_task
    const s1 = await executeCalCodeTool(
      'submit_automation_task',
      {
        title: 'Handle MR #8',
        projectId: project.id,
        sourceKind: 'gitlab',
        sourceRef: 'gitlab:git.example.test/team/app!8',
        sourceUrl: 'https://git.example.test/team/app/-/merge_requests/8',
        autoCreateSession: false
      },
      ctx
    )
    expect(s1.result).toMatchObject({ created: true })
    const s1EventId = (s1.result as { calendarEventId: string }).calendarEventId

    const s2 = await executeCalCodeTool(
      'submit_automation_task',
      {
        title: 'Handle MR #8 duplicate',
        sourceKind: 'gitlab',
        sourceRef: 'gitlab:GIT.EXAMPLE.TEST/TEAM/APP!8',
        autoCreateSession: false
      },
      ctx
    )
    expect(s2.result).toMatchObject({
      created: false,
      duplicateBlocked: true,
      existingScheduledEvents: [expect.objectContaining({ eventId: s1EventId })]
    })

    // inspect_automation_status omits taskType
    const inspect = await executeCalCodeTool('inspect_automation_status', {}, ctx)
    expect(inspect.ok).toBe(true)
    const tasks = (inspect.result as { tasks: Array<Record<string, unknown>> }).tasks
    expect(tasks.length).toBeGreaterThan(0)
    expect('taskType' in tasks[0]).toBe(false)
  })

  it('forwards ghExecFn/glabExecFn/resolveRemoteSource from TaskChatService and guides tool usage in system prompt', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'calcode-repo-items-'))
    const mockSafeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8')
    }
    try {
      const settingsStore = new SettingsStore(cache, mockSafeStorage)
      settingsStore.saveSettings({
        apiKey: 'sk-test-mock',
        baseUrl: 'https://llm.example.test/v1',
        model: 'gpt-test'
      })
      cache.upsertGithubBinding({
        provider: 'github',
        repo: 'owner/repo',
        enabled: false,
        trustMode: 'observe'
      })
      const ghExecFn = vi.fn(async () => ({ stdout: '[]', stderr: '' }))
      const resolveRemoteSource = vi.fn(async () => null)
      let capturedSystemPrompt = ''
      let callIdx = 0
      const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        callIdx += 1
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages?: Array<{ role: string; content?: string }>
        }
        if (callIdx === 1) {
          capturedSystemPrompt = body.messages?.[0]?.content ?? ''
          return Response.json({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'tc-1',
                      type: 'function',
                      function: {
                        name: 'list_repo_work_items',
                        arguments: JSON.stringify({ repo: 'owner/repo' })
                      }
                    }
                  ]
                }
              }
            ]
          })
        }
        return Response.json({
          choices: [{ message: { role: 'assistant', content: '当前没有未关闭工单。' } }]
        })
      })
      const service = new TaskChatService({
        cache,
        settingsStore,
        memoryDir: join(tempDir, 'memory'),
        ghExecFn,
        resolveRemoteSource,
        fetchFn,
        nowFn: () => BASE_NOW,
        getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: BASE_NOW }),
        getSessionDetail: async () => ({ state: null, summary: null }),
        searchSessions: async () => []
      })
      const res = await service.sendMessage({
        text: '拉取一下 owner/repo 的 issue',
        windowStart: BASE_NOW - 86_400_000,
        windowEnd: BASE_NOW + 86_400_000
      })
      expect(res.assistantMessage.content).toContain('当前没有未关闭工单')
      expect(capturedSystemPrompt).toContain('list_repo_work_items')
      expect(capturedSystemPrompt).toContain('get_repo_work_item')
      expect(ghExecFn).toHaveBeenCalledTimes(1)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('uses iids[] without search= for GitLab #iid and !iid queries', async () => {
    const glHost = 'git.example.test:8443'
    cache.upsertGithubBinding({
      provider: 'gitlab',
      host: glHost,
      repo: 'team/gl-app',
      enabled: false,
      trustMode: 'observe'
    })

    const requestedUrls: URL[] = []
    const glabExecFn = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === 'config') return { stdout: `${glHost}\n`, stderr: '' }
      const url = new URL(args.at(-1) ?? '', 'https://api.invalid/')
      requestedUrls.push(url)
      if (url.pathname.endsWith('/issues')) {
        return {
          stdout: JSON.stringify([
            {
              iid: 42,
              state: 'opened',
              title: 'Issue without number in title',
              author: { username: 'alice' },
              updated_at: '2026-12-22T01:00:00Z'
            },
            {
              iid: 7,
              state: 'opened',
              title: 'Issue 7 should not match !7',
              author: { username: 'alice' },
              updated_at: '2026-12-22T01:00:00Z'
            }
          ]),
          stderr: ''
        }
      }
      if (url.pathname.endsWith('/merge_requests')) {
        return {
          stdout: JSON.stringify([
            {
              iid: 7,
              state: 'opened',
              title: 'MR without number in title',
              author: { username: 'bob' },
              source_branch: 'fix/7',
              target_branch: 'main',
              updated_at: '2026-12-22T02:00:00Z'
            }
          ]),
          stderr: ''
        }
      }
      return { stdout: '[]', stderr: '' }
    })

    const issueRes = await listRepoWorkItems(
      { cache, glabCliPath: process.execPath, glabExecFn, resolveRemoteSource: async () => null },
      { repo: 'team/gl-app', query: '#42' }
    )
    expect(issueRes.ok).toBe(true)
    expect(issueRes.items.map((item) => item.sourceRef)).toEqual([
      `gitlab:${glHost}/team/gl-app#42`
    ])
    expect(requestedUrls.length).toBeGreaterThan(0)
    for (const url of requestedUrls) {
      expect(url.searchParams.getAll('iids[]')).toEqual(['42'])
      expect(url.searchParams.has('search')).toBe(false)
    }

    requestedUrls.length = 0
    const mrRes = await listRepoWorkItems(
      { cache, glabCliPath: process.execPath, glabExecFn, resolveRemoteSource: async () => null },
      { repo: 'team/gl-app', query: '!7' }
    )
    expect(mrRes.ok).toBe(true)
    expect(mrRes.items.map((item) => item.sourceRef)).toEqual([
      `gitlab:${glHost}/team/gl-app!7`
    ])
    expect(requestedUrls.length).toBeGreaterThan(0)
    for (const url of requestedUrls) {
      expect(url.searchParams.getAll('iids[]')).toEqual(['7'])
      expect(url.searchParams.has('search')).toBe(false)
    }
  })

  it('inherits binding projectId, listener deliveryMode/preRunPrompt snapshot, worktree forcing, and baseBranch when create_calendar_event schedules after previous task closed', async () => {
    const project = cache.upsertProjectByPath('/repos/reuse-proj', 'ReuseProj')
    const binding = cache.upsertGithubBinding({
      provider: 'github',
      repo: 'owner/repo',
      projectId: project.id,
      projectName: project.name,
      defaultBranch: 'release/v2',
      preRunPrompt: 'Run unit tests before finishing.',
      deliveryMode: 'create_pr',
      enabled: false,
      trustMode: 'observe'
    })

    const ctx = createTestCtx(cache)
    const first = await executeCalCodeTool(
      'create_calendar_event',
      {
        title: 'Initial attempt',
        startAt: '2026-12-22T10:00:00+08:00',
        endAt: '2026-12-22T11:00:00+08:00',
        projectId: project.id,
        sourceKind: 'github',
        sourceRef: 'owner/repo#88'
      },
      ctx
    )
    expect(first.ok).toBe(true)
    const firstEventId = (first.result as { eventId: string }).eventId

    // Close the first task so a retry schedule is permitted
    cache.updateCalendarAutomationRuntime(firstEventId, {
      runState: 'completed',
      closedAt: BASE_NOW
    })
    ctx.undoEntries = []
    ctx.calendarActions = []

    // Reschedule the same sourceRef while omitting projectId, taskId, and passing createWorktree: false
    const second = await executeCalCodeTool(
      'create_calendar_event',
      {
        title: 'Retry attempt',
        startAt: '2026-12-22T14:00:00+08:00',
        endAt: '2026-12-22T15:00:00+08:00',
        sourceKind: 'github',
        sourceRef: 'OWNER/REPO#88',
        createWorktree: false
      },
      ctx
    )
    expect(second.ok).toBe(true)
    expect(second.result).toMatchObject({
      created: true,
      projectId: project.id,
      createWorktree: true,
      baseBranch: 'release/v2'
    })
    const secondEventId = (second.result as { eventId: string }).eventId
    expect(cache.getCalendarAutomation(secondEventId)).toMatchObject({
      projectId: project.id,
      projectPath: project.rootPath,
      bindingId: binding.id,
      preRunPrompt: 'Run unit tests before finishing.',
      deliveryMode: 'create_pr',
      createWorktree: true,
      baseBranch: 'release/v2'
    })
    expect(ctx.undoEntries[0]?.createdTagId).toBeUndefined()
  })

  it('inherits binding.projectId when chat omits projectId so subsequent auto-polling links without duplicates', async () => {
    const ghProj = cache.upsertProjectByPath('/repos/gh-bind-proj', 'GhBindProj')
    const ghBinding = cache.upsertGithubBinding({
      provider: 'github',
      repo: 'owner/repo',
      projectId: ghProj.id,
      projectName: ghProj.name,
      defaultBranch: 'release/v1',
      deliveryMode: 'create_pr',
      enabled: true,
      trustMode: 'auto',
      allowedHumans: ['alice']
    })

    const glHost = 'git.example.test:8443'
    const glProj = cache.upsertProjectByPath('/repos/gl-bind-proj', 'GlBindProj')
    const glBinding = cache.upsertGithubBinding({
      provider: 'gitlab',
      host: glHost,
      repo: 'team/sub/app',
      projectId: glProj.id,
      projectName: glProj.name,
      defaultBranch: 'develop',
      deliveryMode: 'push',
      enabled: true,
      trustMode: 'auto',
      allowedHumans: ['alice']
    })

    const ctx = createTestCtx(cache)
    const chatGh = await executeCalCodeTool(
      'create_calendar_event',
      {
        title: 'Schedule GH #42 without projectId',
        startAt: '2026-12-22T14:00:00+08:00',
        endAt: '2026-12-22T15:00:00+08:00',
        sourceKind: 'github',
        sourceRef: 'owner/repo#42',
        createWorktree: false
      },
      ctx
    )
    expect(chatGh.ok).toBe(true)
    expect(chatGh.result).toMatchObject({
      created: true,
      projectId: ghProj.id,
      createWorktree: true,
      baseBranch: 'release/v1'
    })
    const ghEventId = (chatGh.result as { eventId: string }).eventId
    expect(cache.getCalendarAutomation(ghEventId)?.projectId).toBe(ghProj.id)

    const chatGl = await executeCalCodeTool(
      'submit_automation_task',
      {
        title: 'Schedule GL !7 without projectId',
        sourceKind: 'gitlab',
        sourceRef: `gitlab:${glHost}/team/sub/app!7`,
        autoCreateSession: false
      },
      ctx
    )
    expect(chatGl.ok).toBe(true)
    expect(chatGl.result).toMatchObject({
      created: true,
      createWorktree: true,
      baseBranch: 'develop'
    })
    const glEventId = (chatGl.result as { calendarEventId: string }).calendarEventId
    expect(cache.getCalendarAutomation(glEventId)?.projectId).toBe(glProj.id)
    expect(cache.getEffectiveCalendarEvents()).toHaveLength(2)

    const dispatch = createDeterministicTriggerDispatcher({
      cache,
      workTaskService: ctx.workTaskService!,
      now: () => BASE_NOW
    })
    const ghEv = cache.insertGithubTriggerEventIfNew({
      bindingId: ghBinding.id,
      externalId: 'owner/repo:issue:42',
      provider: 'github',
      repo: ghBinding.repo,
      threadId: 'owner/repo#42',
      kind: 'issue',
      senderLogin: 'alice',
      senderType: 'human',
      addressed: false,
      title: 'Issue 42',
      body: 'Already scheduled from chat',
      url: 'https://github.com/owner/repo/issues/42',
      labels: [],
      status: 'evaluating',
      eventAt: BASE_NOW
    }).event
    const ghPoll = await dispatch({
      events: [ghEv],
      binding: ghBinding,
      config: cache.getGithubAutomationConfig()
    })
    expect(ghPoll).toMatchObject({
      ok: true,
      action: 'linked_existing',
      calendarEventIds: [ghEventId]
    })
    expect(ghPoll.calendarMutated).toBeUndefined()

    const glEv = cache.insertGithubTriggerEventIfNew({
      bindingId: glBinding.id,
      externalId: `gitlab:${glHost}/team/sub/app:mr:7`,
      provider: 'gitlab',
      host: glHost,
      repo: glBinding.repo,
      threadId: `gitlab:${glHost}/team/sub/app!7`,
      kind: 'pull_request',
      senderLogin: 'alice',
      senderType: 'human',
      addressed: false,
      title: 'MR 7',
      body: 'Already scheduled from chat',
      url: `https://${glHost}/team/sub/app/-/merge_requests/7`,
      labels: [],
      status: 'evaluating',
      eventAt: BASE_NOW
    }).event
    const glPoll = await dispatch({
      events: [glEv],
      binding: glBinding,
      config: cache.getGithubAutomationConfig()
    })
    expect(glPoll).toMatchObject({
      ok: true,
      action: 'linked_existing',
      calendarEventIds: [glEventId]
    })
    expect(glPoll.calendarMutated).toBeUndefined()
    expect(cache.getEffectiveCalendarEvents()).toHaveLength(2)
  })

  it('paginates GitHub comments so >100-comment threads return the 10 newest comments', async () => {
    cache.upsertGithubBinding({
      provider: 'github',
      repo: 'acme/long-thread',
      enabled: false,
      trustMode: 'observe'
    })

    const requestedEndpoints: string[] = []
    const makeComment = (num: number) => ({
      id: num,
      body: `Comment #${num}`,
      user: { login: `u${num}`, type: 'User' },
      created_at: new Date(Date.parse('2026-12-22T00:00:00Z') + num * 60_000).toISOString()
    })
    const ghExecFn = vi.fn(async (_file: string, args: string[]) => {
      const endpoint = args.at(-1) ?? ''
      requestedEndpoints.push(endpoint)
      if (endpoint.endsWith('/issues/105')) {
        return {
          stdout: JSON.stringify({
            number: 105,
            state: 'open',
            title: 'Long thread issue',
            body: 'Details',
            user: { login: 'alice', type: 'User' },
            assignees: [],
            labels: [],
            html_url: 'https://github.com/acme/long-thread/issues/105',
            updated_at: '2026-12-22T02:00:00Z'
          }),
          stderr: ''
        }
      }
      if (endpoint.includes('/issues/105/comments?per_page=100&page=1')) {
        return {
          stdout: JSON.stringify(Array.from({ length: 100 }, (_, i) => makeComment(i + 1))),
          stderr: ''
        }
      }
      if (endpoint.includes('/issues/105/comments?per_page=100&page=2')) {
        return {
          stdout: JSON.stringify(Array.from({ length: 5 }, (_, i) => makeComment(101 + i))),
          stderr: ''
        }
      }
      throw new Error(`Unexpected endpoint: ${endpoint}`)
    })

    const detail = await getRepoWorkItem(
      {
        cache,
        ghCliPath: process.execPath,
        ghExecFn,
        resolveRemoteSource: async () => null
      },
      { provider: 'github', repo: 'acme/long-thread', kind: 'issue', number: 105 }
    )
    expect(detail.ok).toBe(true)
    expect(requestedEndpoints).toEqual([
      'repos/acme/long-thread/issues/105',
      'repos/acme/long-thread/issues/105/comments?per_page=100&page=1',
      'repos/acme/long-thread/issues/105/comments?per_page=100&page=2'
    ])
    expect(detail.item?.comments.map((c) => c.body)).toEqual([
      'Comment #96',
      'Comment #97',
      'Comment #98',
      'Comment #99',
      'Comment #100',
      'Comment #101',
      'Comment #102',
      'Comment #103',
      'Comment #104',
      'Comment #105'
    ])
  })
})
