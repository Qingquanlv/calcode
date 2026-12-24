import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppCacheDb } from '../src/main/db/app-cache'
import { AutomationOutboxService } from '../src/main/services/automation-outbox-service'
import {
  CalendarSessionScheduler,
  MISSED_GRACE_WINDOW_MS
} from '../src/main/services/calendar-session-scheduler'
import { createDeterministicTriggerDispatcher } from '../src/main/services/deterministic-trigger-dispatcher'
import { GithubAutomationService } from '../src/main/services/github-automation-service'
import type { GhExecFn } from '../src/main/services/github-trigger-source'
import { WorkTaskService } from '../src/main/services/work-task-service'
import type { GithubTriggerBinding, GithubTriggerEvent } from '../src/shared/types'

const tempDirs: string[] = []

function makeDb(): { db: AppCacheDb; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'calcode-det-dispatch-'))
  tempDirs.push(dir)
  const db = new AppCacheDb(join(dir, 'app-cache.sqlite'))
  db.saveGithubAutomationConfig({
    enabled: true,
    ghCliPath: process.execPath,
    glabCliPath: process.execPath
  })
  return { db, dir }
}

function insertTriggerEvent(
  db: AppCacheDb,
  binding: GithubTriggerBinding,
  overrides: Partial<GithubTriggerEvent> & {
    externalId: string
    threadId: string
    kind: GithubTriggerEvent['kind']
    title: string
    body: string
    eventAt: number
  }
): GithubTriggerEvent {
  const { event } = db.insertGithubTriggerEventIfNew({
    bindingId: binding.id,
    repo: binding.repo,
    provider: binding.provider,
    host: binding.host,
    senderLogin: overrides.senderLogin ?? 'alice',
    senderType: overrides.senderType ?? 'human',
    addressed: overrides.addressed ?? false,
    url: overrides.url ?? `https://github.com/${binding.repo}/issues/42`,
    labels: overrides.labels ?? [],
    status: overrides.status ?? 'evaluating',
    decisionOutcome: overrides.decisionOutcome ?? null,
    decisionReason: overrides.decisionReason ?? null,
    externalId: overrides.externalId,
    threadId: overrides.threadId,
    kind: overrides.kind,
    title: overrides.title,
    body: overrides.body,
    eventAt: overrides.eventAt
  })
  return event
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('DeterministicTriggerDispatcher (0-token routing)', () => {
  it('creates P1 immediate WorkTask + local calendar event in pendingOps, forces createWorktree for push/create_pr, redacts secrets, and enqueues 1 idempotent Outbox ack', async () => {
    const { db, dir } = makeDb()
    try {
      const nowMs = 1_766_400_000_000
      const project = db.upsertProjectByPath(join(dir, 'repo-gh'), 'repo-gh')
      const binding = db.upsertGithubBinding({
        repo: 'Owner/Repo',
        projectId: project.id,
        projectName: project.name,
        projectPath: project.rootPath,
        trustMode: 'auto',
        replyMode: 'draft',
        allowedHumans: ['alice'],
        autoCreateSession: true,
        createWorktree: false,
        preRunPrompt: 'Run npm run check before finishing.',
        deliveryMode: 'create_pr',
        agentTool: 'codex',
        defaultDurationMin: 30
      })

      const workTaskService = new WorkTaskService({ cache: db, now: () => nowMs })
      const outboxService = new AutomationOutboxService({ cache: db, now: () => nowMs })
      const dispatch = createDeterministicTriggerDispatcher({
        cache: db,
        workTaskService,
        outboxService,
        now: () => nowMs
      })

      const fakeToken = ['ghp', '_', 'B'.repeat(36)].join('')
      const ev = insertTriggerEvent(db, binding, {
        externalId: 'Owner/Repo:issue:101',
        threadId: 'Owner/Repo#101',
        kind: 'issue',
        title: 'Fix login timeout',
        body: `Repro steps with token ${fakeToken}`,
        url: 'https://github.com/Owner/Repo/issues/101',
        eventAt: nowMs - 1000
      })

      const res = await dispatch({
        events: [ev],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(res.ok).toBe(true)
      expect(res.action).toBe('created')
      expect(res.calendarEventIds).toHaveLength(1)

      const calEv = db.getEffectiveCalendarEvents().find((e) => e.eventId === res.calendarEventIds[0])!
      expect(calEv.startAt).toBe(nowMs)
      expect(calEv.endAt).toBe(nowMs + 30 * 60_000)
      expect(calEv.notes).not.toContain(fakeToken)
      expect(db.getLocalCalendarCache().pendingOps).toHaveLength(1)

      const auto = db.getCalendarAutomation(res.calendarEventIds[0])!
      expect(auto.priority).toBe('P1')
      expect(auto.sourceRef).toBe('Owner/Repo#101')
      expect(auto.sourceKind).toBe('github')
      expect(auto.launchMode).toBe('immediate')
      expect(auto.createWorktree).toBe(true)
      expect(auto.bindingId).toBe(binding.id)
      expect(auto.preRunPrompt).toBe('Run npm run check before finishing.')
      expect(auto.deliveryMode).toBe('create_pr')

      const storedEv = db.getGithubTriggerEvent(ev.id)!
      expect(storedEv.status).toBe('scheduled')
      expect(storedEv.calendarEventIds).toEqual([calEv.eventId])

      const outboxItems = db.listOutboxReviewItems()
      expect(outboxItems).toHaveLength(1)
      expect(outboxItems[0].purpose).toBe('acknowledgement')
      expect(outboxItems[0].targetNumber).toBe(101)

      // GitLab MR with replyMode=off enqueues 0 Outbox items
      const labProject = db.upsertProjectByPath(join(dir, 'repo-gl'), 'repo-gl')
      const labBinding = db.upsertGithubBinding({
        provider: 'gitlab',
        host: 'gitlab.corp.com:8443',
        repo: 'team/api',
        projectId: labProject.id,
        projectName: labProject.name,
        projectPath: labProject.rootPath,
        trustMode: 'auto',
        replyMode: 'off',
        allowedHumans: ['alice'],
        autoCreateSession: true,
        createWorktree: false,
        deliveryMode: 'push',
        agentTool: 'codex'
      })
      const mrEv = insertTriggerEvent(db, labBinding, {
        externalId: 'gitlab:gitlab.corp.com:8443/team/api:mr:12',
        threadId: 'gitlab:gitlab.corp.com:8443/team/api!12',
        kind: 'pull_request',
        title: 'Add health check endpoint',
        body: 'MR body',
        url: 'https://gitlab.corp.com:8443/team/api/-/merge_requests/12',
        eventAt: nowMs
      })
      const mrRes = await dispatch({
        events: [mrEv],
        binding: labBinding,
        config: db.getGithubAutomationConfig()
      })
      expect(mrRes).toMatchObject({ ok: true, action: 'created' })
      expect(db.getCalendarAutomation(mrRes.calendarEventIds[0])?.sourceRef).toBe('gitlab:gitlab.corp.com:8443/team/api!12')
      expect(db.getCalendarAutomation(mrRes.calendarEventIds[0])?.createWorktree).toBe(true)
      expect(db.listOutboxReviewItems()).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('links incoming poll events to existing chat-scheduled open WorkTasks across mixed case for GitHub and GitLab (Review Focus #1)', async () => {
    const { db, dir } = makeDb()
    try {
      const nowMs = 1_766_400_000_000
      const ghProj = db.upsertProjectByPath(join(dir, 'gh-proj'), 'gh-proj')
      const ghBinding = db.upsertGithubBinding({
        repo: 'owner/repo',
        projectId: ghProj.id,
        trustMode: 'auto',
        replyMode: 'draft',
        allowedHumans: ['alice']
      })
      const glProj = db.upsertProjectByPath(join(dir, 'gl-proj'), 'gl-proj')
      const glBinding = db.upsertGithubBinding({
        provider: 'gitlab',
        host: 'gitlab.corp.com:8443',
        repo: 'team/api',
        projectId: glProj.id,
        trustMode: 'auto',
        replyMode: 'draft',
        allowedHumans: ['alice']
      })

      const workTaskService = new WorkTaskService({ cache: db, now: () => nowMs })
      const ghExisting = workTaskService.createScheduledTask({
        title: 'Chat scheduled GH #42',
        projectId: ghProj.id,
        sourceKind: 'github',
        sourceRef: 'Owner/Repo#42',
        launchMode: 'scheduled',
        startAt: nowMs + 3600_000,
        endAt: nowMs + 7200_000
      })
      const glExisting = workTaskService.createScheduledTask({
        title: 'Chat scheduled GL !12',
        projectId: glProj.id,
        sourceKind: 'gitlab',
        sourceRef: 'gitlab:GitLab.Corp.Com:8443/Team/API!12',
        launchMode: 'scheduled',
        startAt: nowMs + 3600_000,
        endAt: nowMs + 7200_000
      })
      expect(db.getEffectiveCalendarEvents()).toHaveLength(2)

      const outboxService = new AutomationOutboxService({ cache: db, now: () => nowMs })
      const dispatch = createDeterministicTriggerDispatcher({
        cache: db,
        workTaskService,
        outboxService,
        now: () => nowMs
      })

      const ghEv = insertTriggerEvent(db, ghBinding, {
        externalId: 'owner/repo:issue:42',
        threadId: 'owner/repo#42',
        kind: 'issue',
        title: 'Issue 42',
        body: 'Already scheduled via chat',
        eventAt: nowMs
      })
      const ghRes = await dispatch({ events: [ghEv], binding: ghBinding, config: db.getGithubAutomationConfig() })
      expect(ghRes).toEqual({
        ok: true,
        action: 'linked_existing',
        calendarEventIds: [ghExisting.event.eventId]
      })
      expect(db.getGithubTriggerEvent(ghEv.id)).toMatchObject({
        status: 'scheduled',
        calendarEventIds: [ghExisting.event.eventId]
      })

      const glEv = insertTriggerEvent(db, glBinding, {
        externalId: 'gitlab:gitlab.corp.com:8443/team/api:mr:12',
        threadId: 'gitlab:gitlab.corp.com:8443/team/api!12',
        kind: 'pull_request',
        title: 'MR 12',
        body: 'Already scheduled via chat',
        eventAt: nowMs
      })
      const glRes = await dispatch({ events: [glEv], binding: glBinding, config: db.getGithubAutomationConfig() })
      expect(glRes).toEqual({
        ok: true,
        action: 'linked_existing',
        calendarEventIds: [glExisting.event.eventId]
      })
      expect(db.getGithubTriggerEvent(glEv.id)).toMatchObject({
        status: 'scheduled',
        calendarEventIds: [glExisting.event.eventId]
      })
      expect(db.getEffectiveCalendarEvents()).toHaveLength(2)
      expect(db.listOutboxReviewItems()).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it('combines 3 review_comment events chronologically into 1 attachToSubtask call when idle, and parks all 3 as observing when busy (Review Focus #2)', async () => {
    const { db, dir } = makeDb()
    try {
      const nowMs = 1_766_400_000_000
      const project = db.upsertProjectByPath(join(dir, 'repo'), 'repo')
      const binding = db.upsertGithubBinding({
        repo: 'owner/repo',
        projectId: project.id,
        trustMode: 'auto',
        replyMode: 'draft',
        allowedHumans: ['alice'],
        agentTool: 'codex'
      })

      let sessionBusy = false
      const sendSessionMessage = vi.fn(() =>
        sessionBusy ? { ok: false, error: 'busy' } : { ok: true }
      )
      const workTaskService = new WorkTaskService({
        cache: db,
        now: () => nowMs,
        sendSessionMessage,
        isSessionBusy: () => sessionBusy
      })
      const existing = workTaskService.createScheduledTask({
        title: 'PR #55 feature',
        projectId: project.id,
        sourceKind: 'github',
        sourceRef: 'owner/repo#55',
        agentTool: 'codex',
        autoCreateSession: true
      })
      db.updateCalendarAutomationRuntime(existing.event.eventId, {
        status: 'created',
        runState: 'in_review',
        createdSessionId: 'sess-55',
        prRepo: 'owner/repo',
        prNumber: 55,
        prProvider: 'github',
        prState: 'open'
      })

      const outboxService = new AutomationOutboxService({ cache: db, now: () => nowMs })
      const dispatch = createDeterministicTriggerDispatcher({
        cache: db,
        workTaskService,
        outboxService,
        now: () => nowMs
      })
      const attachSpy = vi.spyOn(workTaskService, 'attachToSubtask')

      const fakeSecret = ['ghp', '_', 'C'.repeat(36)].join('')
      const c3 = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:303:3000',
        threadId: 'owner/repo#55',
        kind: 'review_comment',
        title: '#55 PR Review (alice)',
        body: 'src/c.ts:30\n\nTHIRD_COMMENT',
        eventAt: nowMs + 3000
      })
      const c1 = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:301:1000',
        threadId: 'owner/repo#55',
        kind: 'review_comment',
        title: '#55 PR Review (alice)',
        body: `src/a.ts:10\n\nFIRST_COMMENT ${fakeSecret}`,
        eventAt: nowMs + 1000
      })
      const c2 = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:302:2000',
        threadId: 'owner/repo#55',
        kind: 'review_comment',
        title: '#55 PR Review (alice)',
        body: 'src/b.ts:20\n\nSECOND_COMMENT',
        eventAt: nowMs + 2000
      })

      const idleRes = await dispatch({
        events: [c3, c1, c2],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(idleRes).toEqual({
        ok: true,
        action: 'attached',
        calendarEventIds: [existing.event.eventId],
        calendarMutated: true
      })
      expect(attachSpy).toHaveBeenCalledTimes(1)
      const [eventIdArg, bodyArg, optsArg] = attachSpy.mock.calls[0]
      expect(eventIdArg).toBe(existing.event.eventId)
      expect(optsArg).toMatchObject({ origin: 'automation' })
      expect(bodyArg.indexOf('FIRST_COMMENT')).toBeLessThan(bodyArg.indexOf('SECOND_COMMENT'))
      expect(bodyArg.indexOf('SECOND_COMMENT')).toBeLessThan(bodyArg.indexOf('THIRD_COMMENT'))
      expect(bodyArg).not.toContain(fakeSecret)

      for (const id of [c1.id, c2.id, c3.id]) {
        expect(db.getGithubTriggerEvent(id)?.status).toBe('scheduled')
      }
      expect(db.listGithubTriggerEvents().filter((e) => e.status === 'merged')).toHaveLength(0)
      expect(db.listOutboxReviewItems()).toHaveLength(1)

      // Busy case: 3 new review comments while session is busy
      attachSpy.mockClear()
      sessionBusy = true
      const b1 = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:401:4000',
        threadId: 'owner/repo#55',
        kind: 'review_comment',
        title: '#55 PR Review (alice)',
        body: 'BUSY_1',
        eventAt: nowMs + 4000
      })
      const b2 = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:402:5000',
        threadId: 'owner/repo#55',
        kind: 'review_comment',
        title: '#55 PR Review (alice)',
        body: 'BUSY_2',
        eventAt: nowMs + 5000
      })
      const b3 = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:403:6000',
        threadId: 'owner/repo#55',
        kind: 'review_comment',
        title: '#55 PR Review (alice)',
        body: 'BUSY_3',
        eventAt: nowMs + 6000
      })

      const busyRes = await dispatch({
        events: [b2, b3, b1],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(busyRes).toMatchObject({
        ok: true,
        action: 'parked_busy',
        calendarEventIds: [existing.event.eventId]
      })
      for (const id of [b1.id, b2.id, b3.id]) {
        expect(db.getGithubTriggerEvent(id)).toMatchObject({
          status: 'observing',
          calendarEventIds: [existing.event.eventId],
          decisionReason: expect.stringContaining('原会话正在运行中')
        })
      }
      expect(db.listOutboxReviewItems()).toHaveLength(1)

      // Manual replay via GithubAutomationService once idle replays all 3 parked comments together
      sessionBusy = false
      const service = new GithubAutomationService({
        cache: db,
        dispatchTriggerBatch: dispatch,
        ghExecFn: async () => ({ stdout: '{}', stderr: '' })
      })
      const replayRes = await service.dispatchEventToChat(b1.id)
      expect(replayRes.ok).toBe(true)
      expect(attachSpy).toHaveBeenCalledTimes(2)
      expect(attachSpy.mock.calls[1][1]).toContain('BUSY_1')
      expect(attachSpy.mock.calls[1][1]).toContain('BUSY_2')
      expect(attachSpy.mock.calls[1][1]).toContain('BUSY_3')
      for (const id of [b1.id, b2.id, b3.id]) {
        expect(db.getGithubTriggerEvent(id)?.status).toBe('scheduled')
      }
    } finally {
      db.close()
    }
  })

  it('creates parent before attaching follow-up comments when both arrive in the same poll batch', async () => {
    const { db, dir } = makeDb()
    try {
      const nowMs = 1_766_400_000_000
      const project = db.upsertProjectByPath(join(dir, 'repo'), 'repo')
      const binding = db.upsertGithubBinding({
        repo: 'owner/repo',
        projectId: project.id,
        trustMode: 'auto',
        replyMode: 'draft',
        allowedHumans: ['alice']
      })
      const workTaskService = new WorkTaskService({ cache: db, now: () => nowMs })
      const outboxService = new AutomationOutboxService({ cache: db, now: () => nowMs })
      const dispatch = createDeterministicTriggerDispatcher({
        cache: db,
        workTaskService,
        outboxService,
        now: () => nowMs
      })

      const prEv = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:pull_request:77',
        threadId: 'owner/repo#77',
        kind: 'pull_request',
        title: 'PR 77',
        body: 'Initial PR body',
        eventAt: nowMs
      })
      const commentEv = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:771:1000',
        threadId: 'owner/repo#77',
        kind: 'review_comment',
        title: '#77 PR Review',
        body: 'Please also update tests',
        eventAt: nowMs + 1000
      })

      const res = await dispatch({
        events: [commentEv, prEv],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(res.ok).toBe(true)
      expect(res.action).toBe('created')
      expect(db.listCalendarAutomations()).toHaveLength(1)
      expect(db.getEffectiveCalendarEvents()).toHaveLength(1)
      expect(db.getEffectiveCalendarEvents()[0].notes).toContain('Please also update tests')
      expect(db.getGithubTriggerEvent(prEv.id)?.status).toBe('scheduled')
      expect(db.getGithubTriggerEvent(commentEv.id)?.status).toBe('scheduled')
      expect(db.listOutboxReviewItems()).toHaveLength(1)
    } finally {
      db.close()
    }
  })

  it('ignores comments on closed/unknown tickets unless body contains explicit @calcode trigger', async () => {
    const { db, dir } = makeDb()
    try {
      const nowMs = 1_766_400_000_000
      const project = db.upsertProjectByPath(join(dir, 'repo'), 'repo')
      const binding = db.upsertGithubBinding({
        repo: 'owner/repo',
        projectId: project.id,
        trustMode: 'auto',
        replyMode: 'draft',
        allowedHumans: ['alice']
      })
      const workTaskService = new WorkTaskService({ cache: db, now: () => nowMs })
      const closed = workTaskService.createScheduledTask({
        title: 'Old closed issue',
        projectId: project.id,
        sourceKind: 'github',
        sourceRef: 'owner/repo#88'
      })
      await workTaskService.completeSubtask({ eventId: closed.event.eventId, closedReason: 'manual_accept' })
      expect(db.getCalendarAutomation(closed.event.eventId)?.runState).toBe('completed')

      const outboxService = new AutomationOutboxService({ cache: db, now: () => nowMs })
      const dispatch = createDeterministicTriggerDispatcher({
        cache: db,
        workTaskService,
        outboxService,
        now: () => nowMs
      })

      const normalComment = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:comment:881:1000',
        threadId: 'owner/repo#88',
        kind: 'comment',
        title: '#88 comment',
        body: 'Thanks, looks good!',
        eventAt: nowMs + 1000
      })
      const ignRes = await dispatch({
        events: [normalComment],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(ignRes).toMatchObject({ ok: true, action: 'ignored', calendarEventIds: [] })
      expect(db.getGithubTriggerEvent(normalComment.id)?.status).toBe('ignored')
      expect(db.getCalendarAutomation(closed.event.eventId)?.runState).toBe('completed')
      expect(db.listCalendarAutomations()).toHaveLength(1)

      const explicitComment = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:comment:882:2000',
        threadId: 'owner/repo#88',
        kind: 'comment',
        title: '#88 comment',
        body: '@calcode please re-check edge case',
        eventAt: nowMs + 2000
      })
      const newRes = await dispatch({
        events: [explicitComment],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(newRes).toMatchObject({ ok: true, action: 'created' })
      expect(newRes.calendarEventIds[0]).not.toBe(closed.event.eventId)
      expect(db.getCalendarAutomation(closed.event.eventId)?.runState).toBe('completed')
      expect(db.listCalendarAutomations()).toHaveLength(2)
      expect(db.getCalendarAutomation(newRes.calendarEventIds[0])?.launchMode).toBe('immediate')
    } finally {
      db.close()
    }
  })

  it('creates P0 immediate WorkTask for default-branch CI failure and enqueues 0 Outbox comments', async () => {
    const { db, dir } = makeDb()
    try {
      const nowMs = 1_766_400_000_000
      const project = db.upsertProjectByPath(join(dir, 'repo'), 'repo')
      const binding = db.upsertGithubBinding({
        repo: 'owner/repo',
        projectId: project.id,
        trustMode: 'auto',
        replyMode: 'auto',
        allowedHumans: ['alice'],
        listenCi: true
      })
      const workTaskService = new WorkTaskService({ cache: db, now: () => nowMs })
      const outboxService = new AutomationOutboxService({ cache: db, now: () => nowMs })
      const dispatch = createDeterministicTriggerDispatcher({
        cache: db,
        workTaskService,
        outboxService,
        now: () => nowMs
      })

      const ciEv = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:ci:main:abcdef1234:1',
        threadId: 'owner/repo:ci:main',
        kind: 'ci',
        senderLogin: 'github-ci',
        senderType: 'system',
        title: '[CI 失败] main 分支检查失败 (1 项)',
        body: 'unit-tests failed',
        eventAt: nowMs
      })
      const res = await dispatch({
        events: [ciEv],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(res).toMatchObject({ ok: true, action: 'created' })
      const auto = db.getCalendarAutomation(res.calendarEventIds[0])!
      expect(auto.priority).toBe('P0')
      expect(auto.sourceRef).toBe('owner/repo:ci:main:abcdef1234:1')
      expect(auto.launchMode).toBe('immediate')
      expect(db.listOutboxReviewItems()).toHaveLength(0)
    } finally {
      db.close()
    }
  })

  it('does not let a GitLab Issue #7 comment hijack an active GitLab MR !7 subtask', async () => {
    const { db, dir } = makeDb()
    try {
      const nowMs = 1_766_400_000_000
      const project = db.upsertProjectByPath(join(dir, 'gl-repo'), 'gl-repo')
      const binding = db.upsertGithubBinding({
        provider: 'gitlab',
        host: 'gitlab.corp.com:8443',
        repo: 'team/api',
        projectId: project.id,
        trustMode: 'auto',
        replyMode: 'draft',
        allowedHumans: ['alice'],
        agentTool: 'codex'
      })
      const sendSessionMessage = vi.fn(() => ({ ok: true }))
      const workTaskService = new WorkTaskService({
        cache: db,
        now: () => nowMs,
        sendSessionMessage
      })
      const mrTask = workTaskService.createScheduledTask({
        title: 'MR !7',
        projectId: project.id,
        sourceKind: 'gitlab',
        sourceRef: 'gitlab:gitlab.corp.com:8443/team/api!7',
        agentTool: 'codex',
        autoCreateSession: true
      })
      db.updateCalendarAutomationRuntime(mrTask.event.eventId, {
        status: 'created',
        runState: 'in_review',
        createdSessionId: 'mr-7-sess',
        prRepo: 'team/api',
        prNumber: 7,
        prProvider: 'gitlab',
        prState: 'open'
      })

      const attachSpy = vi.spyOn(workTaskService, 'attachToSubtask')
      const dispatch = createDeterministicTriggerDispatcher({
        cache: db,
        workTaskService,
        now: () => nowMs
      })

      const issueComment = insertTriggerEvent(db, binding, {
        externalId: 'gitlab:gitlab.corp.com:8443/team/api:note:701',
        threadId: 'gitlab:gitlab.corp.com:8443/team/api#7',
        kind: 'comment',
        title: '#7 new comment',
        body: 'Unrelated comment on issue #7',
        url: 'https://gitlab.corp.com:8443/team/api/-/issues/7#note_701',
        eventAt: nowMs + 1000
      })
      const issueRes = await dispatch({
        events: [issueComment],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(issueRes).toMatchObject({ ok: true, action: 'ignored', calendarEventIds: [] })
      expect(attachSpy).not.toHaveBeenCalled()
      expect(db.getGithubTriggerEvent(issueComment.id)?.status).toBe('ignored')

      // MR !7 comment still attaches to MR !7
      const mrComment = insertTriggerEvent(db, binding, {
        externalId: 'gitlab:gitlab.corp.com:8443/team/api:note:702',
        threadId: 'gitlab:gitlab.corp.com:8443/team/api!7',
        kind: 'comment',
        title: '!7 new comment',
        body: 'Please rename helper',
        url: 'https://gitlab.corp.com:8443/team/api/-/merge_requests/7#note_702',
        eventAt: nowMs + 2000
      })
      const mrRes = await dispatch({
        events: [mrComment],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(mrRes).toEqual({
        ok: true,
        action: 'attached',
        calendarEventIds: [mrTask.event.eventId],
        calendarMutated: true
      })
      expect(attachSpy).toHaveBeenCalledTimes(1)
    } finally {
      db.close()
    }
  })

  it('caps combined comments length before attachToSubtask and keeps @calcode trigger intact when long earlier comments precede it', async () => {
    const { db, dir } = makeDb()
    try {
      const nowMs = 1_766_400_000_000
      const project = db.upsertProjectByPath(join(dir, 'repo-cap'), 'repo-cap')
      const binding = db.upsertGithubBinding({
        repo: 'owner/repo',
        projectId: project.id,
        trustMode: 'auto',
        replyMode: 'off',
        allowedHumans: ['alice'],
        agentTool: 'codex'
      })
      const sendSessionMessage = vi.fn(() => ({ ok: true }))
      const workTaskService = new WorkTaskService({
        cache: db,
        now: () => nowMs,
        sendSessionMessage
      })
      const existing = workTaskService.createScheduledTask({
        title: 'PR #90',
        projectId: project.id,
        sourceKind: 'github',
        sourceRef: 'owner/repo#90',
        agentTool: 'codex',
        autoCreateSession: true
      })
      db.updateCalendarAutomationRuntime(existing.event.eventId, {
        status: 'created',
        runState: 'in_review',
        createdSessionId: 'sess-90',
        prRepo: 'owner/repo',
        prNumber: 90,
        prProvider: 'github',
        prState: 'open'
      })

      const attachSpy = vi.spyOn(workTaskService, 'attachToSubtask')
      const dispatch = createDeterministicTriggerDispatcher({
        cache: db,
        workTaskService,
        now: () => nowMs
      })

      const longA = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:901:1000',
        threadId: 'owner/repo#90',
        kind: 'review_comment',
        title: '#90 review A',
        body: `A_START ${'a'.repeat(3500)} A_END`,
        eventAt: nowMs + 1000
      })
      const longB = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:902:2000',
        threadId: 'owner/repo#90',
        kind: 'review_comment',
        title: '#90 review B',
        body: `B_START ${'b'.repeat(3500)} B_END`,
        eventAt: nowMs + 2000
      })
      const shortC = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:903:3000',
        threadId: 'owner/repo#90',
        kind: 'review_comment',
        title: '#90 review C',
        body: 'SHORT_KEEP_ME',
        eventAt: nowMs + 3000
      })

      const attachRes = await dispatch({
        events: [longA, longB, shortC],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(attachRes).toMatchObject({ ok: true, action: 'attached' })
      expect(attachSpy).toHaveBeenCalledTimes(1)
      const combinedArg = attachSpy.mock.calls[0][1]
      expect(combinedArg.length).toBeLessThanOrEqual(4000)
      expect(combinedArg).toContain('A_START')
      expect(combinedArg).toContain('B_START')
      expect(combinedArg).toContain('SHORT_KEEP_ME')

      // Closed/unknown ticket: huge earlier comment must not truncate the later @calcode trigger comment
      const hugeEarlier = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:comment:911:1000',
        threadId: 'owner/repo#91',
        kind: 'comment',
        title: '#91 comment 1',
        body: `EARLY_CONTEXT ${'x'.repeat(4500)}`,
        eventAt: nowMs + 1000
      })
      const triggerComment = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:comment:912:2000',
        threadId: 'owner/repo#91',
        kind: 'comment',
        title: '#91 comment 2',
        body: '@calcode please investigate regression in parser',
        url: 'https://github.com/owner/repo/issues/91#issuecomment-912',
        eventAt: nowMs + 2000
      })

      const createRes = await dispatch({
        events: [hugeEarlier, triggerComment],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(createRes).toMatchObject({ ok: true, action: 'created' })
      const calEv = db.getEffectiveCalendarEvents().find((e) => e.eventId === createRes.calendarEventIds[0])!
      expect(calEv.notes).toContain('@calcode please investigate regression in parser')
      expect(calEv.notes).toContain('EARLY_CONTEXT')
      expect(calEv.notes.length).toBeLessThanOrEqual(4200)
    } finally {
      db.close()
    }
  })

  it('signals calendarMutated accurately across linked_existing, linked_existing+attached, and created+parked_busy batches', async () => {
    const { db, dir } = makeDb()
    try {
      const nowMs = 1_766_400_000_000
      const project = db.upsertProjectByPath(join(dir, 'repo-mut'), 'repo-mut')
      const binding = db.upsertGithubBinding({
        repo: 'owner/repo',
        projectId: project.id,
        trustMode: 'auto',
        replyMode: 'off',
        allowedHumans: ['alice'],
        agentTool: 'codex'
      })

      let sessionBusy = false
      const workTaskService = new WorkTaskService({
        cache: db,
        now: () => nowMs,
        sendSessionMessage: () => (sessionBusy ? { ok: false, error: 'busy' } : { ok: true }),
        isSessionBusy: () => sessionBusy
      })
      const dispatch = createDeterministicTriggerDispatcher({
        cache: db,
        workTaskService,
        now: () => nowMs
      })
      const dispatchSpy = vi.fn(dispatch)
      const onCalendarMutated = vi.fn()
      const service = new GithubAutomationService({
        cache: db,
        dispatchTriggerBatch: dispatchSpy,
        onCalendarMutated,
        ghExecFn: async () => ({ stdout: '[]', stderr: '' })
      })

      // 1) linked_existing alone -> no calendarMutated signal
      const existing = workTaskService.createScheduledTask({
        title: 'Existing issue #120',
        projectId: project.id,
        sourceKind: 'github',
        sourceRef: 'owner/repo#120',
        agentTool: 'codex',
        autoCreateSession: false
      })
      const issueOnly = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:issue:120',
        threadId: 'owner/repo#120',
        kind: 'issue',
        title: 'Issue 120',
        body: 'Body',
        status: 'observing',
        eventAt: nowMs
      })
      const linkedOnlyRes = await service.dispatchEventToChat(issueOnly.id)
      expect(linkedOnlyRes.ok).toBe(true)
      const linkedOnlyDispatch = await dispatchSpy.mock.results[0].value
      expect(linkedOnlyDispatch).toMatchObject({ ok: true, action: 'linked_existing' })
      expect(linkedOnlyDispatch.calendarMutated).toBeUndefined()
      expect(onCalendarMutated).not.toHaveBeenCalled()

      // 2) linked_existing + attached in the same batch -> calendarMutated: true
      const issueMixed = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:issue:120-mixed',
        threadId: 'owner/repo#120',
        kind: 'issue',
        title: 'Issue 120',
        body: 'Body',
        status: 'evaluating',
        eventAt: nowMs + 100
      })
      const commentMixed = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:comment:1201:200',
        threadId: 'owner/repo#120',
        kind: 'comment',
        title: '#120 comment',
        body: 'Please also check timeout',
        status: 'evaluating',
        eventAt: nowMs + 200
      })
      const mixedAttachRes = await (service as unknown as {
        dispatch: (input: { events: GithubTriggerEvent[]; binding: GithubTriggerBinding; config: ReturnType<AppCacheDb['getGithubAutomationConfig']> }) => ReturnType<typeof dispatch>
      }).dispatch({
        events: [issueMixed, commentMixed],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(mixedAttachRes).toMatchObject({
        ok: true,
        action: 'linked_existing',
        calendarEventIds: [existing.event.eventId],
        calendarMutated: true
      })
      expect(onCalendarMutated).toHaveBeenCalledTimes(1)

      // 3) created (PR #121) + parked_busy (review_comment hits busy subtask with prNumber 121) -> calendarMutated: true
      const busySub = workTaskService.createScheduledTask({
        title: 'Earlier PR #121 work',
        projectId: project.id,
        sourceKind: 'github',
        sourceRef: 'owner/repo#999',
        agentTool: 'codex',
        autoCreateSession: true
      })
      db.updateCalendarAutomationRuntime(busySub.event.eventId, {
        status: 'created',
        runState: 'in_review',
        createdSessionId: 'sess-busy-121',
        prRepo: 'owner/repo',
        prNumber: 121,
        prProvider: 'github',
        prState: 'open'
      })
      sessionBusy = true
      const prEv = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:pull_request:121',
        threadId: 'owner/repo#121',
        kind: 'pull_request',
        title: 'PR 121',
        body: 'New PR',
        status: 'evaluating',
        eventAt: nowMs + 300
      })
      const busyComment = insertTriggerEvent(db, binding, {
        externalId: 'owner/repo:review_comment:1211:400',
        threadId: 'owner/repo#121',
        kind: 'review_comment',
        title: '#121 review',
        body: 'Busy comment',
        status: 'evaluating',
        eventAt: nowMs + 400
      })
      const createdBusyRes = await (service as unknown as {
        dispatch: (input: { events: GithubTriggerEvent[]; binding: GithubTriggerBinding; config: ReturnType<AppCacheDb['getGithubAutomationConfig']> }) => ReturnType<typeof dispatch>
      }).dispatch({
        events: [prEv, busyComment],
        binding,
        config: db.getGithubAutomationConfig()
      })
      expect(createdBusyRes).toMatchObject({
        ok: true,
        action: 'parked_busy',
        calendarMutated: true
      })
      expect(onCalendarMutated).toHaveBeenCalledTimes(2)
    } finally {
      db.close()
    }
  })
})

describe('GithubAutomationService.pollNow skips non-auto / disabled bindings (Review Focus #5)', () => {
  it('performs 0 CLI calls for observe, off, and disabled bindings', async () => {
    const { db } = makeDb()
    try {
      const ghExecFn = vi.fn<GhExecFn>(async () => ({ stdout: '[]', stderr: '' }))
      const glabExecFn = vi.fn<GhExecFn>(async () => ({ stdout: '[]', stderr: '' }))
      const dispatchTriggerBatch = vi.fn()

      const observeB = db.upsertGithubBinding({
        repo: 'owner/observe',
        enabled: true,
        trustMode: 'observe',
        allowedHumans: ['alice']
      })
      const offB = db.upsertGithubBinding({
        repo: 'owner/off',
        enabled: true,
        trustMode: 'off',
        allowedHumans: ['alice']
      })
      const disabledB = db.upsertGithubBinding({
        provider: 'gitlab',
        host: 'gitlab.corp.com',
        repo: 'team/disabled',
        enabled: false,
        trustMode: 'auto',
        allowedHumans: ['alice']
      })

      const service = new GithubAutomationService({
        cache: db,
        dispatchTriggerBatch,
        ghExecFn,
        glabExecFn
      })

      expect(await service.pollNow()).toEqual({ ok: true, newEvents: 0, dispatched: 0, errors: [] })
      expect(await service.pollNow(observeB.id)).toEqual({ ok: true, newEvents: 0, dispatched: 0, errors: [] })
      expect(await service.pollNow(offB.id)).toEqual({ ok: true, newEvents: 0, dispatched: 0, errors: [] })
      expect(await service.pollNow(disabledB.id)).toEqual({ ok: true, newEvents: 0, dispatched: 0, errors: [] })
      expect(ghExecFn).not.toHaveBeenCalled()
      expect(glabExecFn).not.toHaveBeenCalled()
      expect(dispatchTriggerBatch).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  })
})

describe('CalendarSessionScheduler slim-down', () => {
  it('runs 2 independent Worktree subtasks on the same project concurrently even when legacy maxPerRepoRunning=1', async () => {
    const { db, dir } = makeDb()
    try {
      const nowMs = 1_766_400_000_000
      const project = db.upsertProjectByPath(join(dir, 'repo'), 'repo')
      db.saveGithubAutomationConfig({ maxGlobalRunning: 2, maxPerRepoRunning: 1 })
      const workTaskService = new WorkTaskService({ cache: db, now: () => nowMs })
      const t1 = workTaskService.createScheduledTask({
        title: 'WT 1',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate'
      })
      const t2 = workTaskService.createScheduledTask({
        title: 'WT 2',
        projectId: project.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        launchMode: 'immediate'
      })
      const launchSession = vi.fn(async (input) => ({
        tool: input.tool,
        sessionId: `sess-${Math.random()}`
      }))
      const scheduler = new CalendarSessionScheduler({
        cache: db,
        now: () => nowMs,
        createWorktree: vi.fn(async (input) => ({
          worktreePath: join(dir, 'wt', input.taskTitle.replace(/\s+/g, '-')),
          branchName: `calcode/${input.taskTitle.replace(/\s+/g, '-').toLowerCase()}`
        })),
        launchSession
      })
      await scheduler.tick()
      expect(launchSession).toHaveBeenCalledTimes(2)
      expect(db.getCalendarAutomation(t1.event.eventId)?.status).toBe('created')
      expect(db.getCalendarAutomation(t2.event.eventId)?.status).toBe('created')
    } finally {
      db.close()
    }
  })

  it('serializes non-Worktree subtasks sharing the same project directory, preserves 15m missed window for scheduled only, and allows manual triggerNow to bypass maxGlobalRunning', async () => {
    const { db, dir } = makeDb()
    try {
      let nowMs = 1_766_400_000_000
      const projectA = db.upsertProjectByPath(join(dir, 'repo-a'), 'repo-a')
      const projectB = db.upsertProjectByPath(join(dir, 'repo-b'), 'repo-b')
      db.saveGithubAutomationConfig({ maxGlobalRunning: 1, maxPerRepoRunning: 1 })
      const workTaskService = new WorkTaskService({ cache: db, now: () => nowMs })

      const a1 = workTaskService.createScheduledTask({
        title: 'A1',
        projectId: projectA.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false,
        launchMode: 'immediate',
        startAt: nowMs,
        endAt: nowMs + 30 * 60_000
      })
      const a2 = workTaskService.createScheduledTask({
        title: 'A2 same dir',
        projectId: projectA.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false,
        launchMode: 'immediate',
        startAt: nowMs + 1000,
        endAt: nowMs + 30 * 60_000
      })
      const b1 = workTaskService.createScheduledTask({
        title: 'B1 different dir',
        projectId: projectB.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false,
        launchMode: 'immediate',
        startAt: nowMs + 2000,
        endAt: nowMs + 30 * 60_000
      })
      const scheduledLate = workTaskService.createScheduledTask({
        title: 'Scheduled late',
        projectId: projectB.id,
        agentTool: 'codex',
        autoCreateSession: true,
        createWorktree: false,
        launchMode: 'scheduled',
        startAt: nowMs - MISSED_GRACE_WINDOW_MS - 1_000,
        endAt: nowMs + 30 * 60_000
      })

      let releaseA1!: () => void
      const a1Done = new Promise<void>((resolve) => { releaseA1 = resolve })
      const launchSession = vi.fn(async (input) => ({
        tool: input.tool,
        sessionId: `sess-${launchSession.mock.calls.length}`,
        firstTurnDone: input.title.includes('A1') ? a1Done : Promise.resolve()
      }))
      const scheduler = new CalendarSessionScheduler({
        cache: db,
        now: () => nowMs,
        createWorktree: vi.fn(),
        launchSession
      })

      await scheduler.tick()
      // A1 starts, A2 queued (global full / same dir), B1 queued (global full), scheduledLate missed
      expect(db.getCalendarAutomation(a1.event.eventId)?.status).toBe('created')
      expect(db.getCalendarAutomation(a2.event.eventId)?.status).toBe('queued')
      expect(db.getCalendarAutomation(b1.event.eventId)?.status).toBe('queued')
      expect(db.getCalendarAutomation(scheduledLate.event.eventId)?.status).toBe('missed')

      // Manual triggerNow on same non-Worktree dir (A2) MUST still be rejected
      expect((await scheduler.triggerNow(a2.event.eventId)).ok).toBe(false)

      // Manual triggerNow on different dir (B1) MUST bypass maxGlobalRunning=1 and launch immediately
      const manualB1 = await scheduler.triggerNow(b1.event.eventId)
      expect(manualB1.ok).toBe(true)
      expect(db.getCalendarAutomation(b1.event.eventId)?.status).toBe('created')

      // Even after advancing > 15m, immediate queued task A2 never becomes missed
      nowMs += MISSED_GRACE_WINDOW_MS + 60_000
      await scheduler.tick()
      expect(db.getCalendarAutomation(a2.event.eventId)?.status).toBe('queued')

      releaseA1()
      await a1Done
    } finally {
      db.close()
    }
  })
})
