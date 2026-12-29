import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { AppCacheDb } from '../src/main/db/app-cache'
import { describe, expect, it, vi } from 'vitest'
import { parseWorkerReport, type FirstTurnOutcome } from '../src/main/services/agent-launcher-service'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { TaskDeliveryVerifier } from '../src/main/services/task-delivery-verifier'
import { TagChainingCoordinator } from '../src/main/services/tag-chaining-coordinator'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { at, now, step, useFixture } from './orchestration-fixture'

const auto = { ...step, gate: 'auto' }
const final = { ...step, title: 'Human acceptance', after: [1] }
const modified = { exists: true, branch: 'test', headSha: null, dirtyFiles: 1, aheadCount: 0, behindCount: 0 }
function outcome(status = 'ready', verifyPassed: boolean | null = true): FirstTurnOutcome {
  return {
    exitCode: 0, signal: null, stderrTail: '', isTransientError: false,
    stdoutTail: '<calcode_worker_report>' +
      JSON.stringify({ status, verifyPassed, summary: 'synthetic ' + status }) +
      '</calcode_worker_report>'
  }
}

describe('CalCode verification and chaining', () => {
  const f = useFixture()
  async function sequence(first = auto) {
    const result = await f.delegate({ steps: [first, final] })
    expect(result.ok).toBe(true)
    const [a, b] = (result.result as { eventIds: string[] }).eventIds
    f.db.updateCalendarAutomationRuntime(a, { status: 'created', createdSessionId: 'simulated-first', runState: 'running' })
    return { a, b }
  }
  function pipeline(work = f.work, facts = modified) {
    const opts = { cache: f.db, workTaskService: work, now: () => now }
    const coordinator = new TagChainingCoordinator(opts)
    const advance = vi.spyOn(coordinator, 'tryAutoAdvance')
    const verifier = new TaskDeliveryVerifier({
      ...opts,
      getWorktreeSummary: async () => facts,
      onAutomationReady: async a => { await coordinator.tryAutoAdvance(a) }
    })
    return { coordinator, advance, verifier }
  }
  const task = (id: string) => f.db.getCalendarAutomation(id)!
  const result = (a: string, b: string) => ({
    closed: !!task(a).closedAt, early: !!task(b).allowEarlyStart
  })

  it.each([
    ['failed', null], ['blocked', null], ['waiting_human', null],
    ['ready', false], ['in_review', null]
  ] as const)('status %s and verifyPassed %s cannot auto-complete and unlock a dependent', async (status, passed) => {
    const { a, b } = await sequence()
    const { verifier } = pipeline()
    const report = outcome(status, passed)
    expect(parseWorkerReport(report.stdoutTail)).toMatchObject({ status, verifyPassed: passed })
    await verifier.verifySubtaskAfterTurn(a, report)
    expect(task(a).workerSummary).toBe('synthetic ' + status)
    expect(result(a, b)).toEqual({ closed: false, early: false })
  })

  it('a nonzero exit prevents automatic completion', async () => {
    const { a, b } = await sequence()
    await pipeline().verifier.verifySubtaskAfterTurn(a, { ...outcome(), exitCode: 1 })
    expect(task(a).runState).toBe('failed')
    expect(result(a, b)).toEqual({ closed: false, early: false })
  })

  it('a human gate is not bypassed on a successful automated turn', async () => {
    const { a, b } = await sequence(step)
    await pipeline().verifier.verifySubtaskAfterTurn(a, outcome())
    expect(task(a).runState).toBe('ready')
    expect(result(a, b)).toEqual({ closed: false, early: false })
  })

  it('migrates only legacy first-line gate markers once, without trusting later description edits', () => {
    const path = join(f.root, 'legacy.sqlite')
    const before = new AppCacheDb(path)
    const tag = before.upsertTag({ name: 'Legacy', projectId: null, handoffMode: 'managed' })
    const create = (description: string) => {
      const ev = before.createLocalCalendarEvent({ title: 'Migration', startAt: at(5), endAt: at(10) })
      before.upsertCalendarAutomation(ev.eventId, {
        description, projectId: null, tagId: tag.id, agentTool: 'codex', autoCreateSession: true, createWorktree: false
      })
      return ev.eventId
    }
    const explicit = create('[Managed chaining · Auto-advance]\nCriteria')
    const human = create('[关键节点·需人工确认]\n[托管串联·主会话自动放行]')
    const other = create('Note\n[托管串联·主会话自动放行]')
    before.close()
    const legacy = new DatabaseSync(path)
    legacy.exec('ALTER TABLE calendar_event_automation DROP COLUMN handoff_gate')
    legacy.close()
    const after = new AppCacheDb(path)
    try {
      expect(after.getCalendarAutomation(explicit)?.handoffGate).toBe('auto')
      expect(after.getCalendarAutomation(human)?.handoffGate).toBe('human')
      expect(after.getCalendarAutomation(other)?.handoffGate).toBeNull()
      after.upsertCalendarAutomation(human, {
        projectId: null, tagId: tag.id, agentTool: 'codex', description: '[托管串联·主会话自动放行]',
        autoCreateSession: true, createWorktree: false
      })
    } finally { after.close() }
    const reopened = new AppCacheDb(path)
    try {
      expect(reopened.getCalendarAutomation(human)?.handoffGate).toBe('human')
      reopened.upsertCalendarAutomation(explicit, {
        projectId: null, tagId: null, agentTool: 'codex', autoCreateSession: true, createWorktree: false
      })
      expect(reopened.getCalendarAutomation(explicit)?.handoffGate).toBeNull()
    } finally { reopened.close() }
  })

  it.each(['human', 'auto'] as const)('preserves a trusted %s gate when calendar notes are edited', async gate => {
    const { a, b } = await sequence({ ...auto, gate })
    const { title, startAt, endAt } = f.db.getEffectiveCalendarEvent(a)!
    const notes = gate === 'human' ? '[托管串联·主会话自动放行]' : '[关键节点·需人工确认]'
    f.db.updateLocalCalendarEvent({ eventId: a, title, startAt, endAt, notes })
    expect(task(a).handoffGate).toBe(gate)
    await pipeline().verifier.verifySubtaskAfterTurn(a, outcome())
    expect(result(a, b)).toEqual({ closed: gate === 'auto', early: gate === 'auto' })
  })

  it('does not treat a failed runtime check as an affirmative answer', async () => {
    const { a, b } = await sequence()
    const work = new WorkTaskService({
      cache: f.db, now: () => now,
      getSessionRuntimeState: async () => { throw new Error('read failed') }
    })
    await pipeline(work).verifier.verifySubtaskAfterTurn(a, outcome())
    expect(result(a, b)).toEqual({ closed: false, early: false })
  })

  it('a stale worktree inspection cannot accept a newer failed run', async () => {
    const { a, b } = await sequence()
    let finish!: (facts: typeof modified) => void
    const pending = new Promise<typeof modified>(resolve => { finish = resolve })
    const onAutomationReady = vi.fn()
    const verifier = new TaskDeliveryVerifier({
      cache: f.db, workTaskService: f.work, now: () => now, getWorktreeSummary: () => pending, onAutomationReady
    })
    const verifying = verifier.verifySubtaskAfterTurn(a, outcome())
    f.db.updateCalendarAutomationRuntime(a, { runState: 'failed', lastError: 'newer failure' })
    finish(modified)
    await verifying
    expect(onAutomationReady).not.toHaveBeenCalled()
    expect(task(a)).toMatchObject({ runState: 'failed', lastError: 'newer failure' })
    expect(result(a, b)).toEqual({ closed: false, early: false })
  })

  it('a clean checkout with no new commits enters manual review', async () => {
    const { a, b } = await sequence()
    await pipeline(f.work, { ...modified, dirtyFiles: 0 }).verifier.verifySubtaskAfterTurn(a, outcome())
    expect(task(a).runState).toBe('waiting_human')
    expect(result(a, b)).toEqual({ closed: false, early: false })
  })

  it('manual turns do not trigger automatic chaining', async () => {
    const { a, b } = await sequence()
    await pipeline().verifier.verifySubtaskAfterTurn(a, outcome(), { origin: 'manual_chat' })
    expect(task(a).runState).toBe('ready')
    expect(result(a, b)).toEqual({ closed: false, early: false })
  })

  it('a missing checkout cannot count as evidence for automatic acceptance', async () => {
    const { a, b } = await sequence()
    await pipeline(f.work, { ...modified, exists: false, dirtyFiles: 0 }).verifier.verifySubtaskAfterTurn(a, outcome())
    expect(result(a, b)).toEqual({ closed: false, early: false })
  })

  it('a session still asking a question stays open', async () => {
    const { a, b } = await sequence()
    const work = new WorkTaskService({
      cache: f.db, now: () => now,
      getSessionRuntimeState: async (tool, sessionId) => ({
        tool, sessionId, title: step.title, status: 'questioning', startedAt: at(-2), endedAt: now,
        lastMessageTs: now, turns: []
      })
    })
    await pipeline(work).verifier.verifySubtaskAfterTurn(a, { ...outcome(), stdoutTail: '请确认下一步？' })
    expect(result(a, b)).toEqual({ closed: false, early: false })
  })

  async function independentPair() {
    const res = await f.delegate({ steps: [auto, { ...auto, title: 'Parallel check' }] })
    const ids = (res.result as { eventIds: string[] }).eventIds
    const work = new WorkTaskService({
      cache: f.db, now: () => now, getSessionRuntimeState: async () => null
    })
    const rows = ids.map((id, i) => f.db.updateCalendarAutomationRuntime(id, {
      status: 'created', runState: 'ready', createdSessionId: 'simulated-' + i
    })!)
    return { rows, coordinator: pipeline(work).coordinator, open: () => ids.filter(id => !task(id).closedAt).length }
  }

  it('sequential completion preserves the last open task for final review', async () => {
    const { rows, coordinator, open } = await independentPair()
    expect((await coordinator.tryAutoAdvance(rows[0])).advanced).toBe(true)
    expect((await coordinator.tryAutoAdvance(rows[1])).reason).toBe('final_open_task')
    expect(open()).toBe(1)
  })

  it('concurrent automatic completion must also preserve the last task for final review', async () => {
    const { rows, coordinator, open } = await independentPair()
    const replies = await Promise.all(rows.map(row => coordinator.tryAutoAdvance(row)))
    expect({ advanced: replies.filter(r => r.advanced).length, open: open() }).toEqual({ advanced: 1, open: 1 })
  })

  it('the push-success callback should be able to advance without its own busy flag', async () => {
    const tag = f.db.upsertTag({ projectId: f.project.id, name: 'Push mode', handoffMode: 'managed' })
    const common = {
      description: '[托管串联·主会话自动放行]', calendarName: 'Work', tagId: tag.id,
      projectId: f.project.id, agentTool: 'codex' as const, autoCreateSession: true
    }
    const a = f.work.createScheduledTask({
      ...common, title: step.title, startAt: at(1), endAt: at(10), deliveryMode: 'push'
    }).event.eventId
    const b = f.work.createScheduledTask({
      ...common, title: 'Next', startAt: at(11), endAt: at(25), dependsOnEventIds: [a]
    }).event.eventId
    f.db.updateCalendarAutomationRuntime(a, { status: 'created', runState: 'running' })
    let ref: TaskDeliveryVerifier
    const work = new WorkTaskService({ cache: f.db, now: () => now, isSubtaskDelivering: id => ref.isDelivering(id) })
    const { verifier, advance } = pipeline(work)
    ref = verifier
    const publish = vi.spyOn(verifier, 'executePublishAction').mockResolvedValue({ ok: true, pushed: true })
    await verifier.verifySubtaskAfterTurn(a, outcome())
    expect(publish).toHaveBeenCalledTimes(1)
    expect(advance).toHaveBeenCalledTimes(1)
    expect((await advance.mock.results[0].value).reason).toBe('advanced')
    expect(result(a, b)).toEqual({ closed: true, early: true })
  })

  function simulatedScheduler(withSpend: boolean | 'daily' = false, clock = () => now) {
    const titles: string[] = []
    let serial = 0
    const scheduler = new CalendarSessionScheduler({
      cache: f.db, now: clock, tagSharedBaseDir: join(f.root, 'shared'),
      getBudgetSpent: withSpend ? () => ({ tagSpentUsd: 6, dailySpentUsd: withSpend === 'daily' ? 21 : 6, dailyBudgetUsd: 15 }) : undefined,
      createWorktree: async input => {
        const n = ++serial
        const plan = { worktreePath: join(f.root, 'checkout-' + n), branchName: 'simulated/' + n }
        input.onPlanned?.(plan)
        return plan
      },
      launchSession: async input => {
        titles.push(input.title)
        return { ok: true, tool: 'codex', sessionId: 'fake-' + titles.length }
      }
    })
    return { scheduler, titles }
  }

  it('releases just the reviewed plan once, keeping dependencies, concurrency and the last human gate', async () => {
    const res = await f.delegate({ steps: [auto, final] })
    const [a, b] = (res.result as { eventIds: string[] }).eventIds
    const other = await f.delegate({ tagName: 'Separate goal', steps: [{ ...auto, title: 'Not approved' }] })
    const [c] = (other.result as { eventIds: string[] }).eventIds
    const { scheduler, titles } = simulatedScheduler('daily')
    const { verifier } = pipeline()
    try {
      await scheduler.tick()
      expect(titles).toEqual([])
      const review = scheduler.dailyBudgetReviews().find(r => r.tagId === task(a).tagId)!
      expect(review.titles).toEqual([auto.title, final.title])
      expect(review.reason).toContain('$15.00')
      expect(scheduler.approveDailyBudgetOnce({ ...review, tagId: task(c).tagId! })).toBe(false)
      expect(scheduler.approveDailyBudgetOnce(review)).toBe(true)
      expect(scheduler.approveDailyBudgetOnce(review)).toBe(false)
      f.db.saveGithubAutomationConfig({ dispatchPaused: true })
      await scheduler.tick()
      expect(titles).toEqual([])
      f.db.saveGithubAutomationConfig({ dispatchPaused: false })
      await Promise.all([scheduler.tick(), scheduler.tick()])
      expect(titles).toEqual([expect.stringContaining(auto.title)])
      await verifier.verifySubtaskAfterTurn(a, outcome())
      expect(result(a, b)).toEqual({ closed: true, early: true })
      await scheduler.tick()
      expect(titles).toEqual([expect.stringContaining(auto.title), expect.stringContaining(final.title)])
      await verifier.verifySubtaskAfterTurn(b, outcome())
      expect(task(b)).toMatchObject({ runState: 'ready', closedAt: null })
      expect(task(c)).toMatchObject({ status: 'queued', lastError: expect.stringContaining('$15.00') })
    } finally { scheduler.stop() }
  })

  it.each(['edit', 'day', 'stop', 'tag limit'] as const)('a daily approval cannot override a later %s', async change => {
    const res = await f.delegate()
    const [id] = (res.result as { eventIds: string[] }).eventIds
    let time = now
    const { scheduler, titles } = simulatedScheduler('daily', () => time)
    try {
      await scheduler.tick()
      const [review] = scheduler.dailyBudgetReviews()
      expect(scheduler.approveDailyBudgetOnce(review)).toBe(true)
      if (change === 'edit') {
        const { startAt, endAt } = f.db.getEffectiveCalendarEvent(id)!
        f.db.updateLocalCalendarEvent({ eventId: id, title: 'Different scope', startAt, endAt })
      }
      if (change === 'day') time = at(1440)
      if (change === 'stop') { scheduler.stop(); scheduler.start() }
      if (change === 'tag limit') f.db.updateTagGoalState(review.tagId, { budgetUsd: 5 })
      await scheduler.tick()
      expect(titles).toEqual([])
      expect(task(id).lastError).toContain(change === 'tag limit' ? '$5.00' : '$15.00')
      expect(scheduler.approveDailyBudgetOnce(review)).toBe(false)
    } finally { scheduler.stop() }
  })

  it('delegated goal runs two simulated launches in order and waits at the final human gate', async () => {
    const res = await f.delegate({ steps: [auto, final] })
    const [a, b] = (res.result as { eventIds: string[] }).eventIds
    const { scheduler, titles } = simulatedScheduler()
    const { verifier } = pipeline()
    try {
      await scheduler.tick()
      expect(titles).toEqual([expect.stringContaining(auto.title)])
      await verifier.verifySubtaskAfterTurn(a, outcome())
      expect(result(a, b)).toEqual({ closed: true, early: true })
      await scheduler.tick()
      expect(titles).toEqual([expect.stringContaining(auto.title), expect.stringContaining(final.title)])
      await verifier.verifySubtaskAfterTurn(b, outcome())
      expect(task(b)).toMatchObject({ runState: 'ready', closedAt: null })
    } finally { scheduler.stop() }
  })

  it('does not launch a new unrelated goal that appeared while the daily spend was being read', async () => {
    await f.delegate()
    let finish!: () => void
    const reading = new Promise<void>(resolve => { finish = resolve })
    const launchSession = vi.fn(async () => ({ ok: true, tool: 'codex' as const, sessionId: 'unapproved' }))
    const scheduler = new CalendarSessionScheduler({
      cache: f.db, now: () => now, tagSharedBaseDir: join(f.root, 'shared'), launchSession,
      createWorktree: async () => ({ worktreePath: join(f.root, 'checkout'), branchName: 'test' }),
      getBudgetSpent: async () => { await reading; return { dailySpentUsd: 30, tagSpentUsd: 0 } }
    })
    try {
      const tick = scheduler.tick()
      await f.delegate({ tagName: 'New during spend read' })
      finish()
      await tick
      expect(launchSession).not.toHaveBeenCalled()
      await scheduler.tick()
      expect(scheduler.dailyBudgetReviews()).toHaveLength(2)
      expect(launchSession).not.toHaveBeenCalled()
    } finally { scheduler.stop() }
  })

  it('rejects an outdated review when the task changes before the click', async () => {
    const res = await f.delegate()
    const [id] = (res.result as { eventIds: string[] }).eventIds
    const { scheduler, titles } = simulatedScheduler('daily')
    try {
      await scheduler.tick()
      const [review] = scheduler.dailyBudgetReviews()
      const { startAt, endAt } = f.db.getEffectiveCalendarEvent(id)!
      f.db.updateLocalCalendarEvent({ eventId: id, startAt, endAt, title: 'Changed before click' })
      expect(scheduler.approveDailyBudgetOnce(review)).toBe(false)
      await scheduler.tick()
      expect(titles).toEqual([])
      expect(scheduler.dailyBudgetReviews()[0].titles).toEqual(['Changed before click'])
    } finally { scheduler.stop() }
  })

  it('checks pause state again after reading costs and does not double launch on overlapping ticks', async () => {
    await f.delegate()
    const [tag] = f.db.listTags()
    f.db.updateTagGoalState(tag.id, { budgetUsd: 5 })
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const getBudgetSpent = vi.fn(async () => {
      await pending
      return { tagSpentUsd: 0, dailySpentUsd: 0 }
    })
    const launchSession = vi.fn(async () => ({ ok: true, tool: 'codex' as const, sessionId: 'test' }))
    const scheduler = new CalendarSessionScheduler({
      cache: f.db, now: () => now, tagSharedBaseDir: join(f.root, 'shared'), getBudgetSpent, launchSession,
      createWorktree: async () => ({ worktreePath: join(f.root, 'checkout'), branchName: 'test' })
    })
    try {
      const tick = scheduler.tick()
      expect(getBudgetSpent).toHaveBeenCalledTimes(1)
      f.db.saveGithubAutomationConfig({ dispatchPaused: true })
      release()
      await tick
      expect(launchSession).not.toHaveBeenCalled()
      expect(f.db.listCalendarAutomations()[0].status).toBe('queued')
      f.db.saveGithubAutomationConfig({ dispatchPaused: false })
      await Promise.all([scheduler.tick(), scheduler.tick()])
      expect(launchSession).toHaveBeenCalledTimes(1)
    } finally { scheduler.stop() }
  })

  it('the scheduler queues an over-budget task when the spend hook is supplied', async () => {
    await f.delegate()
    const [tag] = f.db.listTags()
    f.db.updateTagGoalState(tag.id, { budgetUsd: 5 })
    const { scheduler, titles } = simulatedScheduler(true)
    try {
      await scheduler.tick()
      expect(titles).toHaveLength(0)
      expect(f.db.listCalendarAutomations()[0].status).toBe('queued')
    } finally { scheduler.stop() }
  })

  it('with an explicit tag budget the production missing-spend configuration should not silently start work', async () => {
    await f.delegate()
    const [tag] = f.db.listTags()
    f.db.updateTagGoalState(tag.id, { budgetUsd: 5 })
    const { scheduler, titles } = simulatedScheduler(false)
    try {
      await scheduler.tick()
      expect(titles).toHaveLength(0)
    } finally { scheduler.stop() }
  })
})
