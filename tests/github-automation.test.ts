import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { GithubAutomationService } from '../src/main/services/github-automation-service'
import { pollGithubBinding, type GhExecFn } from '../src/main/services/github-trigger-source'
import { evaluateHardAdmission } from '../src/main/services/trigger-calendar-scheduler'
import { groupRowsByMode } from '../src/renderer/src/utils/gantt-math'
import type {
  CalendarEventItem,
  GanttRow,
  GithubTriggerBinding
} from '../src/shared/types'

const tempDirs: string[] = []
const openCaches: AppCacheDb[] = []

function createTempDb(): AppCacheDb {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'calcode-gh-auto-test-'))
  tempDirs.push(dir)
  const db = new AppCacheDb(path.join(dir, 'cache.db'))
  openCaches.push(db)
  return db
}

function makeBinding(overrides: Partial<GithubTriggerBinding> = {}): GithubTriggerBinding {
  const now = Date.now()
  return {
    id: 'bind-1',
    repo: 'ExampleOrg/demo-board',
    projectId: 'proj-1',
    projectName: 'demo-board',
    projectPath: '/tmp/demo-board',
    defaultBranch: 'main',
    enabled: true,
    trustMode: 'auto',
    listenIssues: true,
    listenPrs: true,
    listenComments: true,
    listenCi: true,
    labels: [],
    allowedHumans: ['ExampleUser'],
    allowedBots: [],
    autoCreateSession: true,
    createWorktree: true,
    agentTool: 'codex',
    agentModel: null,
    agentEffort: null,
    defaultDurationMin: 45,
    ciUrgent: true,
    pollIntervalSec: 60,
    baselineAt: now - 3600_000,
    lastPollAt: null,
    lastCiStateJson: null,
    lastError: null,
    createdAt: now - 3600_000,
    updatedAt: now - 3600_000,
    ...overrides
  }
}

function makeCalEvent(
  eventId: string,
  startAt: number,
  endAt: number,
  projectName = 'demo-board'
): CalendarEventItem {
  return {
    eventId,
    baseEventId: eventId,
    occurrenceAt: startAt,
    title: `子任务 ${eventId}`,
    projectName,
    startAt,
    endAt,
    allDay: false,
    calendarName: 'Work',
    calendarType: 'caldav',
    notes: '',
    isRecurring: false,
    isReadOnly: false
  }
}

afterEach(() => {
  for (const db of openCaches.splice(0, openCaches.length)) {
    try {
      db.close()
    } catch {
      // Ignore already-closed test DB
    }
  }
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('GitHub Read-Only Trigger Source (pollGithubBinding)', () => {
  it('filters out historical issues before baselineAt, captures new issues/PRs/comments/CI failures, and preserves cursor on error', async () => {
    const baselineAt = Date.parse('2026-12-19T10:00:00Z')
    const headSha = 'a'.repeat(40)
    const binding = makeBinding({
      baselineAt,
      lastPollAt: null,
      lastCiStateJson: JSON.stringify({ branch: 'main', failures: [], revision: 0 })
    })

    const mockGh: GhExecFn = async (_bin, args) => {
      const endpoint = args.find((a) => a.startsWith('repos/')) ?? ''
      if (endpoint.includes('/issues/comments')) {
        return {
          ok: true,
          stdout: JSON.stringify([
            {
              id: 9001,
              body: '请帮我排查这个问题',
              html_url: 'https://github.com/ExampleOrg/demo-board/issues/12#issuecomment-9001',
              issue_url: 'https://api.github.com/repos/ExampleOrg/demo-board/issues/12',
              created_at: '2026-12-19T10:05:00Z',
              updated_at: '2026-12-19T10:05:00Z',
              user: { login: 'ExampleUser', type: 'User' }
            }
          ]),
          stderr: ''
        }
      }
      if (endpoint.includes('/pulls/comments')) {
        return { ok: true, stdout: '[]', stderr: '' }
      }
      if (endpoint.includes('/issues')) {
        return {
          ok: true,
          stdout: JSON.stringify([
            {
              id: 1001,
              number: 11,
              title: 'Historical Issue before enable',
              body: 'old',
              html_url: 'https://github.com/ExampleOrg/demo-board/issues/11',
              created_at: '2026-12-18T08:00:00Z',
              updated_at: '2026-12-18T09:00:00Z',
              user: { login: 'ExampleUser', type: 'User' },
              labels: []
            },
            {
              id: 1002,
              number: 12,
              title: 'New Bug after enable',
              body: 'steps to reproduce',
              html_url: 'https://github.com/ExampleOrg/demo-board/issues/12',
              created_at: '2026-12-19T10:02:00Z',
              updated_at: '2026-12-19T10:02:00Z',
              user: { login: 'ExampleUser', type: 'User' },
              labels: [{ name: 'bug' }]
            },
            {
              id: 1003,
              number: 13,
              title: 'New PR',
              body: 'fix pr',
              html_url: 'https://github.com/ExampleOrg/demo-board/pull/13',
              pull_request: { url: 'https://api.github.com/repos/ExampleOrg/demo-board/pulls/13' },
              created_at: '2026-12-19T10:03:00Z',
              updated_at: '2026-12-19T10:03:00Z',
              user: { login: 'ExampleUser', type: 'User' },
              labels: []
            }
          ]),
          stderr: ''
        }
      }
      if (endpoint.endsWith('/commits/main')) {
        return { ok: true, stdout: JSON.stringify({ sha: headSha }), stderr: '' }
      }
      if (endpoint.includes(`/commits/${headSha}/check-runs`)) {
        return {
          ok: true,
          stdout: JSON.stringify({
            check_runs: [
              {
                id: 5001,
                name: 'CI / unit-tests',
                status: 'completed',
                conclusion: 'failure'
              }
            ]
          }),
          stderr: ''
        }
      }
      if (endpoint.includes(`/commits/${headSha}/status`)) {
        return { ok: true, stdout: JSON.stringify({ statuses: [] }), stderr: '' }
      }
      return { ok: true, stdout: '{}', stderr: '' }
    }

    const res = await pollGithubBinding(binding, { ghCliPath: process.execPath, execFn: mockGh })
    expect(res.ok).toBe(true)
    expect(res.error).toBeUndefined()
    const kinds = res.events.map((e) => e.kind)
    expect(kinds).toContain('issue')
    expect(kinds).toContain('pull_request')
    expect(kinds).toContain('comment')
    expect(kinds).toContain('ci')
    // Historical issue #11 must NOT be emitted
    expect(res.events.some((e) => e.title.includes('Historical Issue'))).toBe(false)

    // Subsequent poll with failing gh API should return ok=false so cursor is NOT advanced
    const failingGh: GhExecFn = async () => ({
      ok: false,
      stdout: '',
      stderr: 'HTTP 502 Bad Gateway'
    })
    const errRes = await pollGithubBinding(binding, { ghCliPath: process.execPath, execFn: failingGh })
    expect(errRes.ok).toBe(false)
    expect(errRes.error).toBeTruthy()
  })

  it('reads every issue page and rejects a partial response if the next page fails', async () => {
    const binding = makeBinding({ listenComments: false, listenCi: false })
    const issues = Array.from({ length: 51 }, (_, i) => ({
      number: i + 1, title: String(i), created_at: new Date().toISOString()
    }))
    let fail = false
    const execFn: GhExecFn = async (_bin, args) => {
      const page = new URL(args.at(-1)!, 'https://api.github.com/').searchParams.get('page')
      if (page === '2' && fail) throw new Error('second page failed')
      return { stdout: JSON.stringify(page === '2' ? issues.slice(50) : issues.slice(0, 50)), stderr: '' }
    }
    const options = { ghCliPath: process.execPath, execFn }
    expect((await pollGithubBinding(binding, options)).events).toHaveLength(51)
    fail = true
    const failure = await pollGithubBinding(binding, options)
    expect(failure).toMatchObject({ ok: false, events: [], error: expect.stringContaining('gh auth status') })
    expect(failure.error).not.toContain('second page failed')
  })
})

describe('0-Token Hard Admission Gate (evaluateHardAdmission)', () => {
  const baseEvent = {
    externalId: 'issue:1',
    threadId: 'ExampleOrg/demo-board#1',
    kind: 'issue' as const,
    senderLogin: 'ExampleUser',
    senderType: 'human' as const,
    addressed: false,
    title: 'Test issue',
    body: 'Body',
    url: 'https://github.com/ExampleOrg/demo-board/issues/1',
    labels: ['bug'],
    eventAt: Date.now()
  }

  it.each(['github', 'gitlab'] as const)('checks parent labels for %s comments and reviews', provider => {
    const binding = makeBinding({ provider, trustMode: 'auto', labels: ['bug'] })
    for (const kind of ['comment', 'review_comment'] as const) {
      expect(evaluateHardAdmission(binding, { ...baseEvent, kind, labels: [] }).action).toBe('ignore')
      expect(evaluateHardAdmission(binding, { ...baseEvent, kind }).action).toBe('dispatch')
    }
  })

  it('enforces trustMode, sender whitelist, bot blocking, and label matching at 0 tokens', () => {
    const binding = makeBinding({
      trustMode: 'auto',
      allowedHumans: ['ExampleUser'],
      allowedBots: [],
      labels: ['bug']
    })

    // Whitelisted human + matching label -> dispatch
    expect(evaluateHardAdmission(binding, baseEvent).action).toBe('dispatch')

    // Unknown external human -> ignored (prevents prompt injection)
    expect(
      evaluateHardAdmission(binding, { ...baseEvent, senderLogin: 'random-stranger' }).action
    ).toBe('ignore')

    // Bot not in bot whitelist -> ignored
    expect(
      evaluateHardAdmission(binding, {
        ...baseEvent,
        senderLogin: 'dependabot[bot]',
        senderType: 'bot'
      }).action
    ).toBe('ignore')

    // Missing required label -> ignored
    expect(evaluateHardAdmission(binding, { ...baseEvent, labels: ['docs'] }).action).toBe('ignore')

    // Observe mode -> ignore for automatic background gate, allowed for explicit manual replay
    expect(
      evaluateHardAdmission(makeBinding({ trustMode: 'observe' }), baseEvent).action
    ).toBe('ignore')
    expect(
      evaluateHardAdmission(makeBinding({ trustMode: 'observe' }), baseEvent, { manual: true }).action
    ).toBe('dispatch')

    // Off mode -> ignore
    expect(evaluateHardAdmission(makeBinding({ trustMode: 'off' }), baseEvent).action).toBe('ignore')
  })
})

describe('GithubAutomationService polling and dispatch', () => {
  function setupPolling() {
    const cache = createTempDb()
    cache.saveGithubAutomationConfig({ ghCliPath: process.execPath })
    const binding = cache.upsertGithubBinding({
      repo: 'org/demo', trustMode: 'auto', allowedHumans: ['alice'],
      listenComments: false, listenCi: false
    })
    const issues = [1, 2].map((number) => ({
      number, title: String(number), user: { login: 'alice', type: 'User' },
      created_at: new Date(binding.baselineAt + number).toISOString()
    }))
    const ghExecFn: GhExecFn = async (_bin, args) => ({
      stdout: JSON.stringify(args.at(-1)?.includes('/issues?') ? issues : { login: 'alice' }),
      stderr: ''
    })
    return { cache, binding, ghExecFn }
  }

  it('uses the current CLI login when a new binding defaults to the signed-in user', async () => {
    const { cache } = setupPolling()
    let login = 'alice'
    const service = new GithubAutomationService({
      cache, dispatchTriggerBatch: vi.fn(),
      ghExecFn: async () => ({ stdout: JSON.stringify({ login }), stderr: '' })
    })
    try {
      const proj = cache.upsertProjectByPath('/tmp/demo-save-binding', 'demo-save-binding')
      expect((await service.checkAuth()).account).toBe('alice')
      login = 'bob'
      await expect(service.saveBinding({ repo: 'org/missing-project' })).rejects.toThrow('请绑定本地项目文件夹')
      expect((await service.saveBinding({ repo: 'org/other', projectId: proj.id })).allowedHumans).toEqual(['bob'])
    } finally {
      cache.close()
    }
  })

  it('drops a stale poll when a same-millisecond edit revokes the sender', async () => {
    const { cache, binding, ghExecFn } = setupPolling()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(binding.updatedAt)
    const dispatchTriggerBatch = vi.fn()
    const service = new GithubAutomationService({
      cache, dispatchTriggerBatch,
      ghExecFn: async (bin, args) => {
        if (args.at(-1)?.includes('/issues?')) cache.upsertGithubBinding({ ...binding, allowedHumans: [] })
        return ghExecFn(bin, args)
      }
    })
    try {
      expect((await service.pollNow()).newEvents).toBe(0)
      expect(dispatchTriggerBatch).not.toHaveBeenCalled()
      expect(cache.getGithubBinding(binding.id)?.lastPollAt).toBeNull()
    } finally {
      clock.mockRestore()
      cache.close()
    }
  })

  it('uses the current global interval for default bindings and preserves custom repository intervals', async () => {
    const { cache, binding, ghExecFn } = setupPolling()
    const custom = cache.upsertGithubBinding({
      repo: 'org/custom', trustMode: 'auto', pollIntervalSec: 120, listenComments: false, listenCi: false
    })
    const start = custom.baselineAt
    let now = start
    const service = new GithubAutomationService({
      cache, nowFn: () => now, dispatchTriggerBatch: vi.fn(),
      ghExecFn: async (bin, args) => args.at(-1)?.includes('/issues?')
        ? { stdout: '[]', stderr: '' }
        : ghExecFn(bin, args)
    })
    const cursors = () => [binding, custom].map(b => cache.getGithubBinding(b.id)?.lastPollAt)
    await service.pollNow()
    expect(cursors()).toEqual([start, start])

    service.saveConfig({ pollIntervalSec: 60 })
    now += 60_000
    await service.pollNow(undefined, true)
    expect(cursors()).toEqual([now, start])

    service.saveConfig({ pollIntervalSec: 600 })
    now += 240_000
    await service.pollNow(undefined, true)
    expect(cursors()).toEqual([start + 60_000, now])
    expect(cache.getGithubBinding(binding.id)?.pollIntervalSec).toBe(180)
    expect(cache.getGithubBinding(custom.id)?.pollIntervalSec).toBe(120)

    // A manual refresh is independent of both timer settings.
    await service.pollNow()
    expect(cursors()).toEqual([now, now])
    cache.close()
  })

  it.each(['auth', 'fetch', 'dispatch', 'rejection'])('does not touch a closed cache after stopping during %s', async (phase) => {
    const { cache, ghExecFn } = setupPolling()
    const stop = () => {
      service.stop()
      cache.close()
    }
    const onCalendarMutated = vi.fn()
    const dispatchTriggerBatch = vi.fn(async () => {
      stop()
      if (phase === 'rejection') throw new Error('offline')
      return { ok: true, action: 'created' as const, calendarEventIds: ['saved'] }
    })
    const service = new GithubAutomationService({
      cache, onCalendarMutated, dispatchTriggerBatch,
      ghExecFn: async (bin, args) => {
        const res = await ghExecFn(bin, args)
        if ((phase === 'auth' && args.at(-1) === 'user') ||
            (phase === 'fetch' && args.at(-1)?.includes('/issues?'))) stop()
        return res
      }
    })
    await expect(service.pollNow()).resolves.toMatchObject({ dispatched: 0 })
    await expect(service.pollNow()).resolves.toMatchObject({ newEvents: 0 })
    expect((await service.dispatchEventToChat('event')).ok).toBe(false)
    expect(dispatchTriggerBatch).toHaveBeenCalledTimes(phase === 'dispatch' || phase === 'rejection' ? 1 : 0)
    expect(onCalendarMutated).not.toHaveBeenCalled()
  })

  it('counts preparation, launching and background work as occupied slots', async () => {
    const { cache, ghExecFn } = setupPolling()
    const service = new GithubAutomationService({
      cache, ghExecFn, dispatchTriggerBatch: vi.fn(), getBackgroundRunningCount: () => 1
    })
    for (const status of ['preparing', 'running', 'queued'] as const) {
      cache.upsertCalendarAutomation(status, {
        projectId: null, projectName: 'Demo', agentTool: 'codex',
        autoCreateSession: true, createWorktree: false
      })
      cache.updateCalendarAutomationRuntime(status, { status })
    }
    expect((await service.getSnapshot()).queue).toMatchObject({ runningGlobal: 3, queuedGlobal: 1 })
    cache.close()
  })

  it.each([1000, 1001])('distinguishes a full final page from overflow (%i issues)', async (count) => {
    const { cache, binding, ghExecFn } = setupPolling()
    const now = binding.baselineAt + 2000_000
    let reads = 0
    const service = new GithubAutomationService({
      cache, nowFn: () => now, dispatchTriggerBatch: vi.fn(),
      ghExecFn: async (bin, args) => {
        if (!args.at(-1)?.includes('/issues?')) return ghExecFn(bin, args)
        const offset = reads++ * 50
        const rows = Array.from({ length: Math.min(50, count - offset) }, (_, i) => ({
          number: offset + i + 1, title: 'Issue', created_at: new Date(now).toISOString()
        }))
        return { stdout: JSON.stringify(rows), stderr: '' }
      }
    })
    const result = await service.pollNow()
    expect(reads).toBe(21)
    expect(result.ok).toBe(count === 1000)
    expect(result.newEvents).toBe(count === 1000 ? 1000 : 0)
    expect(cache.getGithubBinding(binding.id)?.lastPollAt).toBe(count === 1000 ? now : null)
    if (count > 1000) expect(result.errors[0]).toContain('20 页上限')
    cache.close()
  })

  it('keeps the cursor until events are handled, reports failed dispatches and honors a pause mid-poll', async () => {
    const { cache, binding, ghExecFn } = setupPolling()
    const dispatchTriggerBatch = vi.fn(async () => {
      expect(cache.getGithubBinding(binding.id)?.lastPollAt).toBeNull()
      cache.saveGithubAutomationConfig({ dispatchPaused: true })
      return { ok: false, action: 'ignored' as const, error: '主会话不可用', calendarEventIds: [] }
    })
    const service = new GithubAutomationService({ cache, dispatchTriggerBatch, ghExecFn })
    const result = await service.pollNow()
    expect(result).toMatchObject({ ok: false, newEvents: 2, dispatched: 0 })
    expect(result.errors[0]).toContain('主会话不可用')
    expect(dispatchTriggerBatch).toHaveBeenCalledTimes(1)
    expect(cache.getGithubBinding(binding.id)?.lastPollAt).toBeTruthy()
    expect(cache.listGithubTriggerEvents().map(e => e.status)).toEqual(['observing', 'failed'])
    await service.pollNow()
    expect(dispatchTriggerBatch).toHaveBeenCalledTimes(1)
    cache.close()
  })

  it('records a rejected dispatch, continues the batch and guards against duplicate manual submission', async () => {
    const { cache, ghExecFn } = setupPolling()
    const dispatchTriggerBatch = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ ok: true, action: 'created', calendarEventIds: [] })
    const service = new GithubAutomationService({ cache, dispatchTriggerBatch, ghExecFn })
    const result = await service.pollNow()
    expect(result).toMatchObject({ ok: false, newEvents: 2, dispatched: 1 })
    const failed = cache.listGithubTriggerEvents().find(e => e.status === 'failed')!
    expect(failed.decisionReason).toContain('offline')
    const retry = service.dispatchEventToChat(failed.id)
    expect((await service.dispatchEventToChat(failed.id)).ok).toBe(false)
    expect((await retry).ok).toBe(true)
    expect(dispatchTriggerBatch).toHaveBeenCalledTimes(3)
    cache.close()
  })

  it('requires explicit confirmation after interruption and prevents bypassing the dispatch guard', async () => {
    const { cache, binding, ghExecFn } = setupPolling()
    cache.saveGithubAutomationConfig({ dispatchPaused: true })
    const dispatchTriggerBatch = vi.fn(async ({ events }: { events: Array<{ id: string }> }) => {
      cache.updateGithubTriggerEvent(events[0].id, { status: 'ignored', decisionOutcome: 'ignore' })
      return { ok: true, action: 'ignored' as const, calendarEventIds: [] }
    })
    const service = new GithubAutomationService({ cache, dispatchTriggerBatch, ghExecFn })
    await service.pollNow()
    const [interrupted, scheduled] = cache.listGithubTriggerEvents()
    cache.updateGithubTriggerEvent(interrupted.id, { status: 'interrupted' })
    cache.updateGithubTriggerEvent(scheduled.id, { status: 'failed', calendarEventIds: ['real'] })
    cache.saveGithubAutomationConfig({ dispatchPaused: false })
    cache.updateGithubBindingPollState(binding.id, { lastPollAt: null })
    const restarted = new GithubAutomationService({ cache, dispatchTriggerBatch, ghExecFn })
    await restarted.pollNow(undefined, true)
    expect((await restarted.dispatchEventToChat(interrupted.id)).ok).toBe(false)
    expect(() => restarted.ignoreEvent(interrupted.id)).toThrow()
    expect((await restarted.dispatchEventToChat(scheduled.id, true)).ok).toBe(false)
    expect(() => restarted.ignoreEvent(scheduled.id)).toThrow()
    expect(dispatchTriggerBatch).not.toHaveBeenCalled()
    const retry = restarted.dispatchEventToChat(interrupted.id, true)
    expect(cache.getGithubTriggerEvent(interrupted.id)?.status).toBe('ignored')
    expect(() => restarted.ignoreEvent(interrupted.id)).toThrow()
    const duplicate = restarted.dispatchEventToChat(interrupted.id, true)
    expect((await duplicate).ok).toBe(false)
    expect((await retry).ok).toBe(true)
    expect(dispatchTriggerBatch).toHaveBeenCalledTimes(1)
    cache.close()
  })

  it('treats committed schedules as terminal when dispatch fails before returning', async () => {
    const { cache, ghExecFn } = setupPolling()
    const service = new GithubAutomationService({
      cache, ghExecFn,
      dispatchTriggerBatch: async ({ events }) => {
        cache.updateGithubTriggerEvent(events[0].id, { calendarEventIds: ['real'] })
        throw new Error('reply failed')
      }
    })
    await service.pollNow()
    expect(cache.listGithubTriggerEvents()).toHaveLength(2)
    for (const event of cache.listGithubTriggerEvents()) {
      expect(event).toMatchObject({ status: 'scheduled', calendarEventIds: ['real'] })
      expect(() => service.ignoreEvent(event.id)).toThrow()
      expect((await service.dispatchEventToChat(event.id, true)).ok).toBe(false)
    }
    cache.close()
  })
})

describe('CalendarSessionScheduler Concurrency Guard & Never-Miss Queued Rule', () => {
  function setupQueue(repos: string[]) {
    const cache = createTempDb()
    const now = Date.now()
    const events = repos.map((repo, i) => makeCalEvent(String(i), now + i, now + 3600_000, repo))
    cache.saveLocalCalendarCache({
      events, calendars: [], defaultCalendarName: 'Work',
      pendingOps: [], updatedAt: now
    })
    for (const ev of events) {
      cache.upsertCalendarAutomation(ev.eventId, {
        projectId: ev.projectName,
        agentTool: 'codex', autoCreateSession: true, createWorktree: false
      })
    }
    return { cache, now: now + events.length }
  }

  it('keeps due events queued during a long pause and starts them once resumed', async () => {
    const { cache, now } = setupQueue(['a'])
    let clock = now
    const launchSession = vi.fn(async () => ({ tool: 'codex' as const, sessionId: 's' }))
    const scheduler = new CalendarSessionScheduler({
      cache, launchSession, createWorktree: vi.fn(), now: () => clock
    })
    cache.saveGithubAutomationConfig({ dispatchPaused: true })
    await scheduler.tick()
    expect(cache.getCalendarAutomation('0')?.status).toBe('queued')
    expect(launchSession).not.toHaveBeenCalled()
    clock += 30 * 60_000
    cache.saveGithubAutomationConfig({ dispatchPaused: false })
    await scheduler.tick()
    expect(launchSession).toHaveBeenCalledTimes(1)
    expect(cache.getCalendarAutomation('0')?.status).toBe('created')
    cache.close()
  })

  it('finishes on the migrated EventKit ID when a local event syncs during startup', async () => {
    const { cache, now } = setupQueue(['a'])
    const launchSession = vi.fn(async () => {
      const local = cache.getLocalCalendarCache()
      cache.saveLocalCalendarCache({
        ...local, events: [{ ...local.events[0], eventId: 'real', baseEventId: 'real' }]
      }, { from: '0', to: 'real' })
      return { tool: 'codex' as const, sessionId: 's' }
    })
    const scheduler = new CalendarSessionScheduler({
      cache, launchSession, createWorktree: vi.fn(), now: () => now
    })
    await scheduler.tick()
    expect(cache.getCalendarAutomation('real')).toMatchObject({
      status: 'created', createdSessionId: 's'
    })
    expect(cache.listAllTasks()[0].plannedBlocks).toMatchObject([{ eventId: 'real' }])
    cache.close()
  })

  it('does not repeat a successful launch if a notification fails', async () => {
    const { cache, now } = setupQueue(['a'])
    const launchSession = vi.fn(async () => ({ tool: 'codex' as const, sessionId: 's' }))
    const scheduler = new CalendarSessionScheduler({
      cache, launchSession, createWorktree: vi.fn(), now: () => now,
      sendNotification: () => { throw new Error('notification failed') }
    })
    await scheduler.tick()
    await scheduler.triggerNow('0')
    expect(cache.getCalendarAutomation('0')).toMatchObject({ status: 'created', createdSessionId: 's' })
    expect(launchSession).toHaveBeenCalledTimes(1)
    cache.close()
  })

  it('starts independent repos together, holding slots until the first turn finishes', async () => {
    const { cache, now } = setupQueue(['a', 'a', 'b', 'c'])
    cache.saveGithubAutomationConfig({ maxGlobalRunning: 2, maxPerRepoRunning: 1 })
    let finish!: () => void
    const firstTurnDone = new Promise<void>((resolve) => { finish = resolve })
    const launchSession = vi.fn(async ({ title }: { title: string }) => ({
      tool: 'codex' as const, sessionId: title, firstTurnDone
    }))
    const scheduler = new CalendarSessionScheduler({
      cache, launchSession, createWorktree: vi.fn(), now: () => now
    })
    const tick = scheduler.tick()
    expect(launchSession.mock.calls.map(([input]) => input.title)).toEqual([
      expect.stringMatching(/^\[a\] 子任务 0 · [A-F0-9]{8}$/),
      expect.stringMatching(/^\[b\] 子任务 2 · [A-F0-9]{8}$/)
    ])
    await tick
    expect(cache.getCalendarAutomation('0')?.status).toBe('created')
    expect(cache.getCalendarAutomation('1')?.status).toBe('queued')
    expect(cache.getCalendarAutomation('3')?.status).toBe('queued')
    expect((await scheduler.triggerNow('1')).ok).toBe(false)
    await scheduler.tick()
    expect(launchSession).toHaveBeenCalledTimes(2)
    finish()
    await firstTurnDone
    await scheduler.tick()
    expect(launchSession).toHaveBeenCalledTimes(4)
    cache.close()
  })

  it('queues tasks when concurrency cap is hit, NEVER marks queued tasks as missed after >15m, and launches once capacity frees', async () => {
    const db = createTempDb()
    let currentTime = new Date(2026, 11, 19, 10, 0, 0, 0).getTime()

    const ev1 = makeCalEvent('ev-run', currentTime - 60_000, currentTime + 3600_000, 'repo-a')
    const ev2 = makeCalEvent('ev-queued', currentTime, currentTime + 3600_000, 'repo-a')
    db.saveLocalCalendarCache({
      events: [ev1, ev2],
      calendars: [],
      defaultCalendarName: 'Work',
      pendingOps: [],
      updatedAt: currentTime
    })

    // ev1 is currently running on repo-a
    db.upsertCalendarAutomation('ev-run', {
      projectId: 'proj-a',
      projectName: 'repo-a',
      projectPath: '/tmp/repo-a',
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: false
    })
    db.updateCalendarAutomationRuntime('ev-run', { status: 'running' })

    // ev2 is due now on the same repo (maxPerRepoRunning=1)
    db.upsertCalendarAutomation('ev-queued', {
      projectId: 'proj-a',
      projectName: 'repo-a',
      projectPath: '/tmp/repo-a',
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: false
    })

    const launchSession = vi.fn(async () => ({
      ok: true,
      tool: 'codex' as const,
      sessionId: 'sess-2',
      message: 'started'
    }))

    const scheduler = new CalendarSessionScheduler({
      cache: db,
      launchSession,
      createWorktree: vi.fn(async () => ({
        ok: true,
        worktreePath: '/tmp/wt',
        branchName: 'calcode/test'
      })),
      getConcurrencyConfig: () => ({
        dispatchPaused: false,
        maxGlobalRunning: 3
      }),
      now: () => currentTime
    })

    // First tick: ev-queued hits per-repo limit -> becomes 'queued'
    await scheduler.tick()
    expect(launchSession).not.toHaveBeenCalled()
    expect(db.getCalendarAutomation('ev-queued')?.status).toBe('queued')

    // Advance clock by 30 minutes (> 15m grace window!)
    currentTime += 30 * 60_000
    await scheduler.tick()
    // MUST remain 'queued', NEVER 'missed'!
    expect(db.getCalendarAutomation('ev-queued')?.status).toBe('queued')
    expect(launchSession).not.toHaveBeenCalled()

    // Release ev-run -> ev-queued launches immediately on next tick!
    db.updateCalendarAutomationRuntime('ev-run', { status: 'created' })
    await scheduler.tick()
    expect(launchSession).toHaveBeenCalledTimes(1)
    expect(db.getCalendarAutomation('ev-queued')?.status).toBe('created')
  })
})

describe('Tag Model & Gantt Task/Project Grouping', () => {
  it('persists tags, deduplicates github trigger events, and groups Gantt rows by Tag (default) or Project', () => {
    const db = createTempDb()
    const tag = db.upsertTag({
      name: '#42 登录鉴权改造',
      projectId: 'proj-1'
    })
    expect(db.listTags().some((t) => t.id === tag.id)).toBe(true)

    const binding = db.upsertGithubBinding({
      repo: 'ExampleOrg/demo-board',
      trustMode: 'observe',
      allowedHumans: ['ExampleUser']
    })

    const inserted1 = db.insertGithubTriggerEventIfNew({
      bindingId: binding.id,
      repo: binding.repo,
      externalId: 'issue:42',
      threadId: 'ExampleOrg/demo-board#42',
      kind: 'issue',
      senderLogin: 'ExampleUser',
      senderType: 'human',
      addressed: false,
      title: '登录鉴权改造',
      body: '详情',
      url: 'https://github.com/ExampleOrg/demo-board/issues/42',
      labels: ['feat'],
      status: 'observing',
      eventAt: Date.now()
    })
    const inserted2 = db.insertGithubTriggerEventIfNew({
      bindingId: binding.id,
      repo: binding.repo,
      externalId: 'issue:42',
      threadId: 'ExampleOrg/demo-board#42',
      kind: 'issue',
      senderLogin: 'ExampleUser',
      senderType: 'human',
      addressed: false,
      title: '登录鉴权改造',
      body: '详情',
      url: 'https://github.com/ExampleOrg/demo-board/issues/42',
      labels: ['feat'],
      status: 'observing',
      eventAt: Date.now()
    })
    expect(inserted1.inserted).toBe(true)
    expect(inserted2.inserted).toBe(false)
    expect(db.countObservingGithubEvents()).toBe(1)
    expect(db.listGithubTriggerEvents(0).map(e => e.id)).toEqual([inserted1.event.id])
    db.updateGithubTriggerEvent(inserted1.event.id, { status: 'ignored' })
    expect(db.countObservingGithubEvents()).toBe(0)

    // Gantt grouping by Task vs Project
    const mockRows: GanttRow[] = [
      {
        rowId: 'r1',
        taskKey: 'asg::sub1',
        projectName: 'asg',
        taskTitle: '后端接口',
        tagId: tag.id,
        tagName: '#42 登录鉴权改造',
        projectId: 'proj-1',
        linkedProjectName: 'demo-board',
        tool: 'codex',
        sessionId: 's1',
        sessionTitle: '后端接口',
        bindingSource: 'manual',
        status: 'answering',
        plannedBlocks: [],
        turns: [],
        startedAt: null,
        endedAt: null,
        summary: null
      },
      {
        rowId: 'r2',
        taskKey: 'asg::sub2',
        projectName: 'asg',
        taskTitle: '前端联调',
        tagId: tag.id,
        tagName: '#42 登录鉴权改造',
        projectId: 'proj-1',
        linkedProjectName: 'demo-board',
        tool: 'codex',
        sessionId: 's2',
        sessionTitle: '前端联调',
        bindingSource: 'manual',
        status: 'answered',
        plannedBlocks: [],
        turns: [],
        startedAt: null,
        endedAt: null,
        summary: null
      }
    ]

    const byTask = groupRowsByMode(mockRows, 'task')
    expect(byTask).toHaveLength(1)
    expect(byTask[0].projectName).toBe('#42 登录鉴权改造')
    expect(byTask[0].rows).toHaveLength(2)

    const byProject = groupRowsByMode(mockRows, 'project')
    expect(byProject).toHaveLength(1)
    expect(byProject[0].projectName).toBe('demo-board')
  })

  it('includes project-linked manual calendar tasks without autoCreateSession in getSnapshot().executions while excluding unrelated meetings', async () => {
    const cache = createTempDb()
    const now = new Date(2026, 11, 24, 16, 0).getTime()
    const proj = cache.upsertProjectByPath('/tmp/calcode-manual-proj', 'calcode')

    // 1. Manual project task with autoCreateSession=false and no agentTool (created via CalendarEventModal)
    const manualProjEv = cache.createLocalCalendarEvent({
      projectName: 'calcode',
      title: '今天的手动项目任务',
      startAt: now - 30 * 60_000,
      endAt: now,
      allDay: false,
      notes: '',
      calendarName: 'Work'
    })
    cache.upsertCalendarAutomation(manualProjEv.eventId, {
      projectId: proj.id,
      projectName: proj.name,
      projectPath: proj.rootPath,
      agentTool: null,
      autoCreateSession: false,
      createWorktree: false
    })

    // 2. Calendar task matching registered project by case-insensitive projectName without an automation row
    const plainProjectEv = cache.createLocalCalendarEvent({
      projectName: 'CalCode',
      title: '仅带项目名的日历任务',
      startAt: now - 15 * 60_000,
      endAt: now + 15 * 60_000,
      allDay: false,
      notes: '',
      calendarName: 'Work'
    })
    const plainTaskKey = cache.getTaskKeyForEvent(plainProjectEv.eventId)
    expect(plainTaskKey).toBeTruthy()
    cache.setLocalCompletion(plainTaskKey!, null, null, now)

    // 3. Unrelated calendar meeting (no projectId and unregistered projectName) -> must stay excluded
    cache.createLocalCalendarEvent({
      title: '普通周会',
      startAt: now - 60 * 60_000,
      endAt: now - 30 * 60_000,
      allDay: false,
      notes: '',
      calendarName: 'Work'
    })

    const service = new GithubAutomationService({
      cache,
      dispatchTriggerBatch: async () => ({ ok: true, action: 'ignored', calendarEventIds: [] }),
      ghExecFn: async () => ({ stdout: '{"login":"alice"}', stderr: '' })
    })
    const snap = await service.getSnapshot()
    const titles = snap.executions.map((e) => e.title)
    expect(titles).toContain('今天的手动项目任务')
    expect(titles).toContain('仅带项目名的日历任务')
    expect(titles).not.toContain('普通周会')

    const plainExec = snap.executions.find((e) => e.title === '仅带项目名的日历任务')
    expect(plainExec?.automation.projectId).toBe(proj.id)
    expect(plainExec?.automation.runState).toBe('completed')
    cache.close()
  })
})
