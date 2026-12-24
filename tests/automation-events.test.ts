import { describe, expect, it, vi } from 'vitest'
import type { ElectronAPI, GithubAutomationExecutionItem, GithubTriggerEvent } from '../src/shared/types'
import {
  canEvaluate,
  executionLiveRank,
  executionStatus,
  executionTriggerInfo,
  formatCountdown,
  formatTriggerDelta,
  groupGithubEvents,
  isExecutionSlotActive,
  matchesExecutionFilter,
  matchesExecutionSearch,
  partitionExecutionQueue,
  repositorySearchText,
  requestGithubEvaluation,
  triggerCalendarTime
} from '../src/renderer/src/utils/automation-events'
import { setLanguagePreference } from '../src/shared/i18n'

function event(id: string, fields: Partial<GithubTriggerEvent> = {}): GithubTriggerEvent {
  return {
    id, bindingId: 'binding', repo: 'Org/Repo', externalId: id, threadId: 'Org/Repo#42', kind: 'comment',
    senderLogin: 'alice', senderType: 'human', addressed: true, title: 'Fix regression', body: 'details',
    url: '', labels: [], status: 'observing', decisionOutcome: 'observe', decisionReason: null,
    ruleAssessments: [], calendarEventIds: [], chatMessageId: null,
    eventAt: 0, createdAt: 0, updatedAt: 0, ...fields
  }
}

type Dispatch = ElectronAPI['dispatchGithubEventToChat']

describe('Automation menu filters', () => {
  it('links a trigger to its scheduled day, falling back to the trigger day for older runs', () => {
    const trigger = event('follow-up', { calendarEventIds: ['old', 'scheduled'], eventAt: 1000 })
    const runs = [{ eventId: 'other', startAt: 2000 }, { eventId: 'scheduled', startAt: 86_400_000 }]
    expect(triggerCalendarTime(trigger, runs)).toBe(86_400_000)
    expect(triggerCalendarTime(trigger, [])).toBe(trigger.eventAt)
  })

  it('filters by the displayed execution status even when auto-start is off', () => {
    expect(executionStatus({ autoCreateSession: false, status: 'pending' })).toBe('manual')
    expect(executionStatus({ autoCreateSession: true, status: 'pending' })).toBe('pending')
    for (const status of ['preparing', 'running', 'created', 'queued', 'failed', 'missed', 'interrupted'] as const) {
      expect(executionStatus({ autoCreateSession: false, status })).toBe(status)
    }
  })

  it('does not find a historical checkout as the target for retry', () => {
    const item = { title: 'Plan', automation: {
      status: 'interrupted', createWorktree: false, worktreeBranch: 'feature/old'
    } } as GithubAutomationExecutionItem
    expect(matchesExecutionSearch(item, 'feature/old')).toBe(false)
    item.automation.createWorktree = true
    expect(matchesExecutionSearch(item, 'feature/old')).toBe(true)
  })

  it('searches source repositories and providers without mixing events from another host', () => {
    const item = { title: 'Fix regression', automation: { agentTool: 'codex' } } as GithubAutomationExecutionItem
    const source = event('lab', { provider: 'gitlab', host: 'lab.example.org', repo: 'Org/Team/Repo' })
    expect(matchesExecutionSearch(item, 'lab.example.org/org/team', source)).toBe(true)
    expect(matchesExecutionSearch(item, 'gitlab', source)).toBe(true)
    expect(matchesExecutionSearch(item, 'gitlab lab.example.org/org/team/repo', source)).toBe(true)
    expect(repositorySearchText(event('hub'), 'Studio')).toBe('GitHub Org/Repo Studio')
    expect(matchesExecutionSearch(item, 'github', source)).toBe(false)
    expect(matchesExecutionSearch(item, 'org/repo', event('hub'))).toBe(true)
    expect(matchesExecutionSearch(item, 'org/repo')).toBe(false)
    expect(matchesExecutionSearch(item, 'codex')).toBe(true)
    item.automation.agentTool = 'claude-code'
    expect(matchesExecutionSearch(item, 'claude code')).toBe(true)
    expect(matchesExecutionSearch(item, 'claude-code')).toBe(true)
  })
})

describe('Repository message grouping and manual evaluation', () => {
  it('groups issue and PR comments across repo casing but keeps branch casing and ordering', () => {
    const events = [
      event('newest', { status: 'merged', mergedIntoEventId: 'older' }),
      event('other', { threadId: 'org/repo#43' }),
      event('older', { kind: 'pull_request', threadId: 'org/repo#42', status: 'failed' }),
      event('ci1', { kind: 'ci', threadId: 'Org/Repo:ci:Fix' }),
      event('ci2', { kind: 'ci', threadId: 'org/repo:ci:fix' }),
      event('ci3', { kind: 'ci', threadId: 'ORG/REPO:ci:Fix' })
    ]
    const groups = groupGithubEvents(events)
    expect(groups.map(g => g.items.map(item => item.id))).toEqual([
      ['newest', 'older'], ['other'], ['ci1', 'ci3'], ['ci2']
    ])
    expect(groups[0].latest).toBe(events[0])
    expect(groups[0].primary).toBe(events[2])
    expect(groupGithubEvents([events[0]])[0].primary).toBe(events[0])
    expect(groups[0].items.map(canEvaluate)).toEqual([false, true])
  })

  it('keeps GitLab issues and merge requests with matching numbers separate across hosts', async () => {
    const lab = { provider: 'gitlab' as const, host: 'lab.corp:8443', repo: 'Org/Team/Repo' }
    const issue = 'gitlab:lab.corp:8443/Org/Team/Repo#42'
    const mr = 'gitlab:lab.corp:8443/Org/Team/Repo!42'
    const events = [
      event('issue', { ...lab, threadId: issue, kind: 'issue' }),
      event('mr', { ...lab, threadId: mr, kind: 'pull_request' }),
      event('review', { ...lab, threadId: mr.toLowerCase(), kind: 'review_comment' }),
      event('other', { ...lab, host: 'gitlab.com', threadId: issue.replace(lab.host, 'gitlab.com') }),
      event('github')
    ]
    expect(groupGithubEvents(events).map(g => g.items.map(item => item.id))).toEqual([
      ['issue'], ['mr', 'review'], ['other'], ['github']
    ])
    const confirm = vi.fn().mockReturnValue(false)
    await requestGithubEvaluation(
      { ...events[1], status: 'interrupted' },
      vi.fn<Dispatch>().mockResolvedValue({ ok: true }),
      confirm
    )
    expect(confirm.mock.calls[0][0]).toContain('lab.corp:8443/Org/Team/Repo')
  })

  it('never offers or dispatches a merged, evaluating or already scheduled message', async () => {
    const dispatch = vi.fn<Dispatch>()
    const confirm = vi.fn()
    for (const fields of [
      { status: 'merged' }, { mergedIntoEventId: 'other' }, { status: 'evaluating' },
      { status: 'scheduled' }, { decisionOutcome: 'accept' }, { calendarEventIds: ['planned'] }
    ] satisfies Partial<GithubTriggerEvent>[]) {
      const item = event('blocked', fields)
      expect(canEvaluate(item)).toBe(false)
      expect(await requestGithubEvaluation(item, dispatch, confirm)).toBeNull()
    }
    expect(dispatch).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
  })

  it('dispatches the chosen older observing message directly without extra confirmation', async () => {
    const dispatch = vi.fn<Dispatch>().mockResolvedValueOnce({ ok: true })
    const confirm = vi.fn()
    const [, older] = groupGithubEvents([event('new'), event('older')])[0].items
    expect(await requestGithubEvaluation(older, dispatch, confirm)).toEqual({ ok: true })
    expect(dispatch.mock.calls).toEqual([['older']])
    expect(confirm).not.toHaveBeenCalled()
  })

  it('surfaces dispatch errors without retrying', async () => {
    const refused = { ok: false, error: '正在评估' }
    const dispatch = vi.fn<Dispatch>().mockResolvedValueOnce(refused)
    const confirm = vi.fn()
    expect(await requestGithubEvaluation(event('b', { status: 'ignored' }), dispatch, confirm)).toEqual(refused)
    expect(dispatch.mock.calls).toEqual([['b']])
    expect(confirm).not.toHaveBeenCalled()
  })

  it('requires explicit confirmation before retrying an interrupted event', async () => {
    const dispatch = vi.fn<Dispatch>().mockResolvedValueOnce({ ok: true })
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
    const item = event('retry', { status: 'interrupted' })
    expect(await requestGithubEvaluation(item, dispatch, confirm)).toBeNull()
    expect(dispatch).not.toHaveBeenCalled()
    expect(await requestGithubEvaluation(item, dispatch, confirm)).toEqual({ ok: true })
    expect(dispatch.mock.calls).toEqual([['retry', true]])
    expect(confirm).toHaveBeenCalledTimes(2)
    expect(confirm.mock.calls[1][0]).toContain('上次评估中断')
  })
})

describe('Runtime monitor telemetry and queue helpers', () => {
  it('classifies trigger sources across GitHub, GitLab, scheduled, and manual runs', () => {
    setLanguagePreference('zh-CN')
    try {
      expect(executionTriggerInfo({
        automation: { autoCreateSession: true } as GithubAutomationExecutionItem['automation'],
        sourceTriggerEventId: null,
        sourceUrl: null
      })).toEqual({ type: 'schedule', label: '日历定时', detail: null })

      expect(executionTriggerInfo({
        automation: { autoCreateSession: false } as GithubAutomationExecutionItem['automation'],
        sourceTriggerEventId: null,
        sourceUrl: null
      })).toEqual({ type: 'manual', label: '手动触发', detail: null })

      expect(executionTriggerInfo({
        automation: { autoCreateSession: true } as GithubAutomationExecutionItem['automation'],
        sourceTriggerEventId: 'ev-1',
        sourceUrl: 'https://gitlab.example.com/org/repo/-/merge_requests/9',
        sourceProvider: 'gitlab',
        sourceKind: 'pull_request'
      })).toEqual({ type: 'gitlab', label: 'GitLab', detail: 'MR' })

      expect(executionTriggerInfo({
        automation: { autoCreateSession: true } as GithubAutomationExecutionItem['automation'],
        sourceTriggerEventId: 'ev-2',
        sourceUrl: 'https://github.com/org/repo/issues/1'
      }, event('ev-2', { provider: 'github', kind: 'ci' }))).toEqual({
        type: 'github', label: 'GitHub', detail: 'CI 失败'
      })
    } finally {
      setLanguagePreference('system')
    }
  })

  it('computes trigger timing deltas, countdowns, queue partitions, and ops filters', () => {
    setLanguagePreference('en')
    try {
      const now = 1_000_000
      expect(formatCountdown(now + 30_000, now)).toBe('Starting soon')
      expect(formatCountdown(now + 12 * 60_000, now)).toBe('in 12m')
      expect(formatCountdown(now + 135 * 60_000, now)).toBe('in 2h 15m')

      expect(formatTriggerDelta(now, now + 30_000)).toEqual({ label: 'On time', tone: 'ontime' })
      expect(formatTriggerDelta(now, now + 5 * 60_000)).toEqual({ label: '+5 min late', tone: 'late' })
      expect(formatTriggerDelta(now, now - 3 * 60_000)).toEqual({ label: '3 min early', tone: 'early' })

      const makeRun = (
        id: string,
        status: GithubAutomationExecutionItem['automation']['status'],
        startAt: number,
        autoCreateSession = true
      ): GithubAutomationExecutionItem => ({
        eventId: id,
        title: id,
        projectName: 'demo',
        projectPath: '/tmp/demo',
        tagId: null,
        tagName: null,
        startAt,
        endAt: startAt + 1800_000,
        sourceTriggerEventId: null,
        sourceUrl: null,
        automation: {
          eventId: id,
          autoCreateSession,
          status,
          agentTool: 'codex',
          agentModel: null,
          agentEffort: null,
          createWorktree: false,
          baseBranch: null,
          worktreeBranch: null,
          worktreePath: null,
          projectId: null,
          projectName: 'demo',
          projectPath: '/tmp/demo',
          tagId: null,
          tagName: null,
          createdSessionId: null,
          triggeredAt: null,
          lastError: null,
          updatedAt: now
        }
      })

      const runs = [
        makeRun('prep', 'preparing', now - 10_000),
        makeRun('run', 'running', now - 20_000),
        makeRun('q2', 'queued', now - 5_000),
        makeRun('q1', 'queued', now - 15_000),
        makeRun('up2', 'pending', now + 30 * 60_000),
        makeRun('up1', 'pending', now + 10 * 60_000),
        makeRun('manual', 'pending', now + 5 * 60_000, false),
        makeRun('missed', 'missed', now - 3600_000)
      ]

      const partition = partitionExecutionQueue(runs, now)
      expect(partition.active.map(r => r.eventId)).toEqual(['run', 'prep'])
      expect(partition.queued.map(r => r.eventId)).toEqual(['q1', 'q2'])
      expect(partition.upcoming.map(r => r.eventId)).toEqual(['up1', 'up2'])
      expect(partition.nextUpcoming?.eventId).toBe('up1')

      expect(runs.filter(r => matchesExecutionFilter(r, 'active')).map(r => r.eventId)).toEqual([
        'prep', 'run', 'q2', 'q1', 'up2', 'up1'
      ])
      expect(runs.filter(r => matchesExecutionFilter(r, 'attention')).map(r => r.eventId)).toEqual(['missed'])
      expect(runs.filter(r => matchesExecutionFilter(r, 'manual')).map(r => r.eventId)).toEqual(['manual'])
    } finally {
      setLanguagePreference('system')
    }
  })

  it('includes slot-occupying created+running executions in active filter and excludes non-running, failed, and closed records', () => {
    const now = 2_000_000
    const makeRun = (
      id: string,
      overrides: Partial<GithubAutomationExecutionItem['automation']> = {},
      startAt = now - 60_000
    ): GithubAutomationExecutionItem => ({
      eventId: id,
      title: id,
      projectName: 'calcode',
      projectPath: '/tmp/calcode',
      tagId: null,
      tagName: null,
      startAt,
      endAt: startAt + 1800_000,
      sourceTriggerEventId: null,
      sourceUrl: null,
      automation: {
        eventId: id,
        autoCreateSession: true,
        status: 'created',
        runState: null,
        closedAt: null,
        agentTool: 'codex',
        agentModel: null,
        agentEffort: null,
        createWorktree: false,
        baseBranch: null,
        worktreeBranch: null,
        worktreePath: null,
        projectId: null,
        projectName: 'calcode',
        projectPath: '/tmp/calcode',
        tagId: null,
        tagName: null,
        createdSessionId: 'session-1',
        triggeredAt: startAt,
        lastError: null,
        updatedAt: now,
        ...overrides
      }
    })

    const runs = [
      makeRun('prep', { status: 'preparing', createdSessionId: null }, now - 30_000),
      makeRun('created-running', { status: 'created', runState: 'running' }, now - 10_000),
      makeRun('launching', { status: 'running', runState: 'running', createdSessionId: null }, now - 20_000),
      makeRun('queued-live', { status: 'queued', runState: 'queued', createdSessionId: null }, now - 15_000),
      makeRun('pending-auto', { status: 'pending', runState: 'queued', createdSessionId: null }, now + 10 * 60_000),
      makeRun('created-idle', { status: 'created', runState: null }),
      makeRun('created-ready', { status: 'created', runState: 'ready' }),
      makeRun('created-in-review', { status: 'created', runState: 'in_review' }),
      makeRun('created-waiting-human', { status: 'created', runState: 'waiting_human' }),
      makeRun('created-blocked', { status: 'created', runState: 'blocked' }),
      makeRun('created-failed', { status: 'created', runState: 'failed' }),
      makeRun('created-completed', { status: 'created', runState: 'completed', closedAt: now - 1_000 }),
      makeRun('created-cancelled', { status: 'created', runState: 'cancelled', closedAt: now - 1_000 }),
      makeRun('created-dropped', { status: 'created', runState: 'dropped' }),
      makeRun('created-running-closed', { status: 'created', runState: 'running', closedAt: now - 1_000 }),
      makeRun('running-cancelled-closed', { status: 'running', runState: 'cancelled', closedAt: now - 1_000 }),
      makeRun('queued-cancelled-closed', { status: 'queued', runState: 'cancelled', closedAt: now - 1_000 }),
      makeRun('pending-completed-closed', { status: 'pending', runState: 'completed', closedAt: now - 1_000 }, now + 5 * 60_000),
      makeRun('launch-failed', { status: 'failed', runState: 'failed', createdSessionId: null }),
      makeRun('manual-pending', { status: 'pending', autoCreateSession: false, runState: null, createdSessionId: null }, now + 5 * 60_000)
    ]

    const partition = partitionExecutionQueue(runs, now)
    // Live queue active list contains launching and created+running ahead of preparing, excluding closed records
    expect(partition.active.map(r => r.eventId)).toEqual(['launching', 'created-running', 'prep'])
    expect(partition.queued.map(r => r.eventId)).toEqual(['queued-live'])
    expect(partition.upcoming.map(r => r.eventId)).toEqual(['pending-auto'])

    // Slot-active predicate and live ranking treat created+running the same as running
    expect(runs.filter(r => isExecutionSlotActive(r.automation)).map(r => r.eventId)).toEqual([
      'prep', 'created-running', 'launching'
    ])
    const byId = new Map(runs.map(r => [r.eventId, r]))
    expect(executionLiveRank(byId.get('launching')!.automation)).toBe(0)
    expect(executionLiveRank(byId.get('created-running')!.automation)).toBe(0)
    expect(executionLiveRank(byId.get('prep')!.automation)).toBe(1)
    expect(executionLiveRank(byId.get('queued-live')!.automation)).toBe(2)
    expect(executionLiveRank(byId.get('created-idle')!.automation)).toBe(3)
    expect(executionLiveRank(byId.get('created-running-closed')!.automation)).toBe(3)

    // 'active' filter includes every item in the live queue (including created+running) and excludes non-running/failed/closed
    const activeIds = runs.filter(r => matchesExecutionFilter(r, 'active')).map(r => r.eventId)
    expect(activeIds).toEqual(['prep', 'created-running', 'launching', 'queued-live', 'pending-auto'])
    for (const liveItem of [...partition.active, ...partition.queued, ...partition.upcoming]) {
      expect(matchesExecutionFilter(liveItem, 'active')).toBe(true)
    }

    // created+running still matches 'created' filter as well
    expect(matchesExecutionFilter(byId.get('created-running')!, 'created')).toBe(true)
    // closed queued record must not appear in 'queued' filter
    expect(runs.filter(r => matchesExecutionFilter(r, 'queued')).map(r => r.eventId)).toEqual(['queued-live'])
    // failed and waiting_human still match 'attention' filter
    expect(runs.filter(r => matchesExecutionFilter(r, 'attention')).map(r => r.eventId)).toEqual([
      'created-waiting-human', 'created-failed', 'launch-failed'
    ])
  })
})
