import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  createDeterministicTriggerDispatcher,
  type DeterministicDispatchBatchInput
} from '../src/main/services/deterministic-trigger-dispatcher'
import { GithubAutomationService } from '../src/main/services/github-automation-service'
import type { GhExecFn } from '../src/main/services/github-trigger-source'
import { WorkTaskService } from '../src/main/services/work-task-service'
import type { GithubTriggerBinding } from '../src/shared/types'

const author = { login: 'alice', type: 'User' }
const repo = 'Team/Calendar'

describe('Repository ticket admission, receipts and retries (0-token deterministic dispatcher)', () => {
  let dir: string
  let db: AppCacheDb
  let binding: GithubTriggerBinding
  let issues: object[]
  let comments: object[]

  function at(n: number) {
    return new Date(binding.baselineAt + n).toISOString()
  }

  function comment(id: number, body: string, number = 7, user = author) {
    return {
      id,
      issue_url: `https://api.github.com/repos/${repo}/issues/${number}`,
      user,
      body,
      created_at: at(id)
    }
  }

  function setup(glabExecFn?: GhExecFn) {
    const workTaskService = new WorkTaskService({ cache: db })
    const rawDispatch = createDeterministicTriggerDispatcher({
      cache: db,
      workTaskService
    })
    const dispatch = vi.fn((input: DeterministicDispatchBatchInput) => rawDispatch(input))
    const service = new GithubAutomationService({
      cache: db,
      dispatchTriggerBatch: dispatch,
      glabExecFn,
      ghExecFn: async (_bin, args) => {
        const endpoint = args.at(-1)!
        const rows = endpoint.includes('/issues?')
          ? issues
          : endpoint.includes('/issues/comments?')
            ? comments
            : endpoint.includes('/pulls/comments?')
              ? []
              : { login: 'calcode-owner', type: 'User' }
        return { stdout: JSON.stringify(rows), stderr: '' }
      }
    })
    return { service, workTaskService, dispatch }
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'calcode-ticket-'))
    db = new AppCacheDb(join(dir, 'db.sqlite'))
    db.saveGithubAutomationConfig({ enabled: true, ghCliPath: process.execPath })
    binding = db.upsertGithubBinding({
      repo,
      trustMode: 'auto',
      allowedHumans: ['alice'],
      listenCi: false
    })
    issues = [{ number: 7, title: 'Original', user: author, created_at: at(1) }]
    comments = []
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('admits each sender separately, batches same-thread issue + comment without creating merged rows, and stays idempotent', async () => {
    const { service, dispatch } = setup()
    comments = [
      comment(3, 'More context'),
      comment(2, 'excluded-body', 7, { login: 'untrusted', type: 'User' })
    ]
    expect(await service.pollNow()).toMatchObject({ ok: true, newEvents: 3, dispatched: 1 })
    const events = db.listGithubTriggerEvents()
    expect(events.filter((e) => e.status === 'merged')).toHaveLength(0)
    const issueEv = events.find((e) => e.kind === 'issue')!
    const trustedComment = events.find((e) => e.body === 'More context')!
    const excluded = events.find((e) => e.body === 'excluded-body')!
    expect(issueEv.status).toBe('scheduled')
    expect(trustedComment.status).toBe('scheduled')
    expect(excluded.status).toBe('ignored')
    expect(db.getEffectiveCalendarEvents()).toHaveLength(1)
    expect(db.getEffectiveCalendarEvents()[0].notes).toContain('More context')
    expect(db.getEffectiveCalendarEvents()[0].notes).not.toContain('excluded-body')
    expect(db.listCalendarAutomations()).toHaveLength(1)
    expect(db.listCalendarAutomations()[0]).toMatchObject({
      sourceKind: 'github',
      sourceRef: `${repo}#7`
    })
    expect(await service.pollNow()).toMatchObject({ newEvents: 0, dispatched: 0 })
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('attaches follow-up comments to the existing open task without overwriting its edited title', async () => {
    const { service, dispatch } = setup()
    await service.pollNow()
    const [ev] = db.getEffectiveCalendarEvents()
    db.updateLocalCalendarEvent({
      eventId: ev.eventId,
      baseEventId: ev.baseEventId,
      occurrenceAt: ev.occurrenceAt,
      projectName: ev.projectName ?? undefined,
      title: 'My edited title',
      startAt: ev.startAt,
      endAt: ev.endAt,
      allDay: ev.allDay,
      notes: ev.notes,
      calendarName: ev.calendarName
    })
    comments = [comment(2, 'Add documentation'), comment(3, 'Update examples')]
    expect(await service.pollNow()).toMatchObject({ ok: true, newEvents: 2, dispatched: 1 })
    expect(db.getEffectiveCalendarEvents()).toMatchObject([{ eventId: ev.eventId, title: 'My edited title' }])
    expect(db.getEffectiveCalendarEvents()[0].notes).toContain('Add documentation')
    expect(db.getEffectiveCalendarEvents()[0].notes).toContain('Update examples')
    expect(dispatch).toHaveBeenCalledTimes(2)
  })

  it('retains linked trigger event calendar IDs after EventKit assigns the real ID', async () => {
    const { service } = setup()
    expect(await service.pollNow()).toMatchObject({ ok: true, dispatched: 1 })
    const [draft] = db.getEffectiveCalendarEvents()
    const saved = { ...draft, eventId: 'mac-id', baseEventId: 'mac-id' }
    db.saveLocalCalendarCache(
      { ...db.getLocalCalendarCache(), events: [saved], pendingOps: [] },
      { from: draft.eventId, to: saved.eventId }
    )
    expect(db.getEffectiveCalendarEvents()).toMatchObject([
      { eventId: 'mac-id', title: '#7 Original', projectName: 'Calendar' }
    ])
    expect(db.listGithubTriggerEvents()[0].calendarEventIds).toEqual(['mac-id'])
  })

  it('binds follow-up routing strictly to the bound project even when another project shares the same name', async () => {
    const bound = db.upsertProjectByPath(join(dir, 'bound'), 'Calendar')
    const other = db.upsertProjectByPath(join(dir, 'other'), 'Calendar')
    binding = db.upsertGithubBinding({ ...binding, projectId: bound.id })
    const { service } = setup()
    await service.pollNow()
    const [original] = db.listCalendarAutomations()
    expect(original.projectId).toBe(bound.id)
    db.upsertCalendarAutomation(original.eventId, { ...original, projectId: other.id })
    comments = [comment(2, 'Also investigate the bound project')]
    expect(await service.pollNow()).toMatchObject({ ok: true, dispatched: 0 })
    const commentEv = db.listGithubTriggerEvents().find((e) => e.kind === 'comment')!
    expect(commentEv.status).toBe('ignored')
  })

  it('recovers interrupted events on restart and enforces current allowlist on manual retry', async () => {
    const first = setup()
    first.dispatch.mockRejectedValueOnce(new Error('offline'))
    await first.service.pollNow()
    const primary = db.listGithubTriggerEvents().find((e) => e.kind === 'issue')!
    db.updateGithubTriggerEvent(primary.id, { status: 'evaluating' })
    db.close()
    db = new AppCacheDb(join(dir, 'db.sqlite'))
    db.recoverInterruptedAutomations()
    const { service, dispatch } = setup()
    db.upsertGithubBinding({ ...binding, allowedHumans: [] })
    expect((await service.dispatchEventToChat(primary.id, true)).ok).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
    db.upsertGithubBinding(binding)
    expect((await service.dispatchEventToChat(primary.id)).ok).toBe(false)
    expect((await service.dispatchEventToChat(primary.id, true)).ok).toBe(true)
    expect(db.getEffectiveCalendarEvents()).toHaveLength(1)
  })

  it('does not truncate large batches, evaluate excluded commentary, or mix unrelated threads', async () => {
    comments = [
      ...Array.from({ length: 8 }, (_, i) => comment(i + 2, `message-${i}`)),
      comment(10, 'unrelated', 8)
    ]
    const { service, dispatch } = setup()
    expect(await service.pollNow()).toMatchObject({ ok: true, newEvents: 10, dispatched: 1 })
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(db.listGithubTriggerEvents().filter((e) => e.status === 'merged')).toHaveLength(0)
    const notes = db.getEffectiveCalendarEvents()[0].notes
    for (let i = 0; i < 8; i++) expect(notes).toContain(`message-${i}`)
    expect(notes).not.toContain('unrelated')
    expect(db.listGithubTriggerEvents().find((e) => e.body === 'unrelated')?.status).toBe('ignored')
  })

  it('serializes two manual events on the same ticket while keeping both actionable', async () => {
    db.saveGithubAutomationConfig({ dispatchPaused: true })
    comments = [comment(2, 'More work')]
    const { service, dispatch } = setup()
    await service.pollNow()
    const [first, second] = db.listGithubTriggerEvents()
    let releaseFirst!: () => void
    dispatch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseFirst = () =>
            resolve({ ok: true, action: 'ignored', calendarEventIds: [] })
        })
    )
    const running = service.dispatchEventToChat(first.id)
    const blocked = await service.dispatchEventToChat(second.id)
    expect(blocked.ok).toBe(false)
    releaseFirst()
    expect((await running).ok).toBe(true)
    expect(db.getGithubTriggerEvent(second.id)?.status).toBe('observing')
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('keeps failures retryable when dispatch errors before committing a task', async () => {
    const { service, dispatch } = setup()
    dispatch.mockRejectedValueOnce(new Error('temporary outage'))
    expect(await service.pollNow()).toMatchObject({ ok: false, dispatched: 0 })
    const [failed] = db.listGithubTriggerEvents()
    expect(failed).toMatchObject({ status: 'failed', decisionOutcome: 'failed', calendarEventIds: [] })
    expect((await service.dispatchEventToChat(failed.id)).ok).toBe(true)
    expect(db.getEffectiveCalendarEvents()).toHaveLength(1)
  })

  it('links manually scheduled open tasks beyond the 200-row UI feed without creating duplicates', async () => {
    const { service } = setup()
    const item = db.createLocalCalendarEvent({ title: 'Manual block', startAt: 500, endAt: 1500 })
    db.upsertCalendarAutomation(item.eventId, {
      projectId: null,
      sourceKind: 'github',
      sourceRef: 'team/Calendar#7',
      agentTool: null,
      autoCreateSession: false,
      createWorktree: false
    })
    for (let i = 0; i < 201; i++) {
      db.insertGithubTriggerEventIfNew({
        repo,
        bindingId: binding.id,
        threadId: repo + '#99',
        externalId: 'extra-' + i,
        kind: 'issue',
        senderLogin: 'alice',
        senderType: 'human',
        addressed: false,
        title: 'noise',
        body: '',
        url: '',
        labels: [],
        status: 'ignored',
        eventAt: binding.baselineAt + 200 + i
      })
    }
    expect(await service.pollNow()).toMatchObject({ newEvents: 1, dispatched: 1 })
    expect(db.getEffectiveCalendarEvents()).toHaveLength(1)
    expect(db.listCalendarAutomations()).toHaveLength(1)
    const issueEv = db.listGithubThreadEvents(repo + '#7')[0]
    expect(issueEv).toMatchObject({
      status: 'scheduled',
      calendarEventIds: [item.eventId]
    })
  })

  it('ignores normal comments on completed tasks and starts fresh only on explicit @calcode trigger', async () => {
    const { service, workTaskService } = setup()
    await service.pollNow()
    const [firstAuto] = db.listCalendarAutomations()
    await workTaskService.completeSubtask({ eventId: firstAuto.eventId, closedReason: 'manual_accept' })
    comments = [comment(2, 'Just checking in'), comment(3, '@calcode follow up request')]
    await service.pollNow()
    const taskList = db.listCalendarAutomations()
    expect(taskList).toHaveLength(2)
    expect(db.getCalendarAutomation(firstAuto.eventId)?.runState).toBe('completed')
  })

  it('checks auto dispatch again when dispatcher runs after a mid-poll pause', async () => {
    const { service, dispatch } = setup()
    const realImpl = dispatch.getMockImplementation()!
    dispatch.mockImplementationOnce((input) => {
      db.saveGithubAutomationConfig({ dispatchPaused: true })
      return realImpl(input)
    })
    expect(await service.pollNow()).toMatchObject({ ok: false, newEvents: 1, dispatched: 0 })
    const [event] = db.listGithubTriggerEvents()
    expect(event.status).toBe('observing')
    expect(event.decisionReason).toContain('暂停')
    expect(db.getEffectiveCalendarEvents()).toHaveLength(0)
    expect(await service.pollNow()).toMatchObject({ newEvents: 0, dispatched: 0 })
  })

  it('does not reuse an old repository cursor or commit work when a binding changes during dispatch', async () => {
    const { service, dispatch } = setup()
    const realImpl = dispatch.getMockImplementation()!
    dispatch.mockImplementationOnce(async (input) => {
      db.upsertGithubBinding({ ...binding, repo: 'Team/Different' })
      return realImpl(input)
    })
    await service.pollNow()
    expect(db.getGithubBinding(binding.id)).toMatchObject({
      repo: 'Team/Different',
      lastPollAt: null,
      lastCiStateJson: null
    })
    expect(db.listCalendarAutomations()).toHaveLength(0)
    expect(db.getEffectiveCalendarEvents()).toHaveLength(0)
  })

  it('keeps GitHub #7, GitLab #7 and !7 independent and attaches only allowed MR replies', async () => {
    const host = 'git.example.test:8443'
    const prefix = `gitlab:${host}/${repo}`
    db.saveGithubAutomationConfig({ glabCliPath: process.execPath })
    const labAuthor = { username: 'lin' }
    const replies: object[] = []
    const glab = vi.fn<GhExecFn>(async (_, args) => {
      if (args[0] === 'config') return { stdout: host, stderr: '' }
      expect(args.slice(0, 5)).toEqual(['api', '--hostname', 'git.example.test', '--method', 'GET'])
      const path = args.at(-1)!.split('?')[0]
      const item = {
        iid: 7,
        title: 'API change',
        state: 'opened',
        author: labAuthor,
        user_notes_count: 1,
        created_at: at(30000)
      }
      const rows =
        path === 'user'
          ? labAuthor
          : path.endsWith('/merge_requests/7/discussions')
            ? [{ notes: replies }]
            : path.endsWith('/discussions')
              ? []
              : [item]
      return { stdout: JSON.stringify(rows), stderr: '' }
    })
    const { service, dispatch } = setup(glab)
    const labProj = db.upsertProjectByPath('/tmp/gitlab-proj', 'gitlab-proj')
    const lab = await service.saveBinding({
      provider: 'gitlab',
      host,
      repo,
      projectId: labProj.id,
      listenCi: false,
      trustMode: 'auto'
    })
    expect(lab.allowedHumans).toEqual(['lin'])
    const reply = {
      id: 123,
      type: 'DiffNote',
      body: 'Inline details',
      author: labAuthor,
      created_at: at(31000)
    }
    replies.push(reply, { ...reply, id: 124, author: { username: 'alice' }, body: 'Rejected content' })
    expect(await service.pollNow()).toMatchObject({ ok: true, newEvents: 5, dispatched: 3 })
    const refs = db.listCalendarAutomations().map((t) => [t.sourceKind, t.sourceRef])
    expect(refs).toHaveLength(3)
    expect(refs).toEqual(
      expect.arrayContaining([
        ['github', repo + '#7'],
        ['gitlab', prefix + '#7'],
        ['gitlab', prefix + '!7']
      ])
    )
    expect(db.listGithubTriggerEvents().filter((e) => e.status === 'merged')).toHaveLength(0)
    const mrEvent = db.getEffectiveCalendarEvents().find((e) => e.notes.includes('Inline details'))
    expect(mrEvent).toBeTruthy()
    expect(mrEvent!.notes).not.toContain('Rejected content')
    expect(db.getEffectiveCalendarEvents()).toHaveLength(3)
    expect(await service.pollNow()).toMatchObject({ newEvents: 0, dispatched: 0 })
    replies.push({ ...reply, id: 125, body: 'Additional task', created_at: at(32000) })
    expect(await service.pollNow(lab.id)).toMatchObject({ newEvents: 1, dispatched: 1 })
    expect(db.getEffectiveCalendarEvents().find((e) => e.notes.includes('Additional task'))).toBeTruthy()
    expect(dispatch).toHaveBeenCalledTimes(4)
  })

  it('polls healthy auto instances when gh and a second glab account are unavailable', async () => {
    db.saveGithubAutomationConfig({ ghCliPath: '/nonexistent/gh', glabCliPath: process.execPath })
    const glab = vi.fn<GhExecFn>(async (_, args) => {
      if (args[0] === 'config') return { stdout: '', stderr: '' }
      const host = args[2]
      if (host === 'unavailable.test') throw new Error('401')
      const rows =
        args.at(-1) === 'user'
          ? { username: 'lin' }
          : [{ iid: 9, title: 'Fix tests', state: 'opened', author: { username: 'lin' }, created_at: at(30000) }]
      return { stdout: JSON.stringify(rows), stderr: '' }
    })
    const { service } = setup(glab)
    const labProj = db.upsertProjectByPath('/tmp/gitlab-multi-proj', 'gitlab-multi-proj')
    const opts = {
      provider: 'gitlab' as const,
      repo,
      projectId: labProj.id,
      allowedHumans: ['lin'],
      trustMode: 'auto' as const,
      listenPrs: false,
      listenComments: false,
      listenCi: false
    }
    const offline = await service.saveBinding({ ...opts, host: 'unavailable.test' })
    const healthy = await service.saveBinding({ ...opts, host: 'internal.test' })
    const other = await service.saveBinding({ ...opts, host: 'internal.test', repo: 'g/sub/other' })
    expect(await service.pollNow()).toMatchObject({ ok: false, newEvents: 2, dispatched: 2 })
    expect(glab.mock.calls.filter(([, args]) => args.at(-1) === 'user')).toHaveLength(2)
    expect(db.getGithubBinding(binding.id)?.lastPollAt).toBeNull()
    expect(db.getGithubBinding(offline.id)).toMatchObject({
      lastPollAt: null,
      lastError: expect.stringContaining('unavailable.test')
    })
    for (const b of [healthy, other]) expect(db.getGithubBinding(b.id)?.lastPollAt).toBeTruthy()
    const snapshot = await service.getSnapshot()
    expect(snapshot.gitlabAuthStatuses).toHaveLength(2)
    expect(snapshot.gitlabAuthStatuses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ host: 'unavailable.test', authenticated: false }),
        expect.objectContaining({ host: 'internal.test', authenticated: true, account: 'lin' })
      ])
    )
    expect(await service.pollNow(healthy.id)).toMatchObject({ ok: true, newEvents: 0 })
    await expect(service.saveBinding({ ...healthy, host: 'different.test' })).rejects.toThrow('实例')
  })

  it('keeps different CI failure revisions on the same branch independent', async () => {
    binding = db.upsertGithubBinding({ ...binding, listenCi: true })
    const { service } = setup()
    for (const revision of [1, 2]) {
      const { event } = db.insertGithubTriggerEventIfNew({
        repo,
        bindingId: binding.id,
        externalId: repo + ':ci:main:aaa:' + revision,
        threadId: repo + ':ci:main',
        title: 'CI failure',
        url: '',
        labels: [],
        kind: 'ci',
        senderLogin: 'github-ci',
        senderType: 'system',
        addressed: false,
        body: 'lint',
        status: 'observing',
        eventAt: revision
      })
      expect((await service.dispatchEventToChat(event.id)).ok).toBe(true)
    }
    expect(db.listCalendarAutomations()).toHaveLength(2)
    expect(db.getEffectiveCalendarEvents()).toHaveLength(2)
    expect(db.listCalendarAutomations().every((t) => t.priority === 'P0')).toBe(true)
  })
})
