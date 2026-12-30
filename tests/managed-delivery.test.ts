import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parseWorkerReport, type FirstTurnOutcome } from '../src/main/services/agent-launcher-service'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { TaskDeliveryVerifier } from '../src/main/services/task-delivery-verifier'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { at, now, step, useFixture } from './orchestration-fixture'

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

describe('CalCode verification, human acceptance & scheduler guards', () => {
  const f = useFixture()
  async function sequence(first = step) {
    const result = await f.delegate({ steps: [first, final] })
    expect(result.ok).toBe(true)
    const [a, b] = (result.result as { eventIds: string[] }).eventIds
    f.db.updateCalendarAutomationRuntime(a, { status: 'created', createdSessionId: 'simulated-first', runState: 'running' })
    return { a, b }
  }
  function pipeline(work = f.work, facts = modified) {
    const verifier = new TaskDeliveryVerifier({
      cache: f.db,
      workTaskService: work,
      now: () => now,
      getWorktreeSummary: async () => facts
    })
    return { verifier }
  }
  const task = (id: string) => f.db.getCalendarAutomation(id)!

  it.each([
    ['failed', null], ['blocked', null], ['waiting_human', null],
    ['ready', false], ['in_review', null]
  ] as const)('status %s and verifyPassed %s cannot mark ready or auto-close a task', async (status, passed) => {
    const { a } = await sequence()
    const { verifier } = pipeline()
    const report = outcome(status, passed)
    expect(parseWorkerReport(report.stdoutTail)).toMatchObject({ status, verifyPassed: passed })
    await verifier.verifySubtaskAfterTurn(a, report)
    expect(task(a).workerSummary).toBe('synthetic ' + status)
    expect(task(a).closedAt).toBeNull()
    expect(task(a).runState).not.toBe('ready')
  })

  it('a nonzero exit marks the task failed and keeps it unclosed', async () => {
    const { a } = await sequence()
    await pipeline().verifier.verifySubtaskAfterTurn(a, { ...outcome(), exitCode: 1 })
    expect(task(a).runState).toBe('failed')
    expect(task(a).closedAt).toBeNull()
  })

  it('a verified ready turn enters ready state for human acceptance and does not auto-close', async () => {
    const { a } = await sequence()
    await pipeline().verifier.verifySubtaskAfterTurn(a, outcome())
    expect(task(a)).toMatchObject({ runState: 'ready', closedAt: null })
  })

  it('a stale worktree inspection cannot accept a newer failed run', async () => {
    const { a } = await sequence()
    let finish!: (facts: typeof modified) => void
    const pending = new Promise<typeof modified>(resolve => { finish = resolve })
    const verifier = new TaskDeliveryVerifier({
      cache: f.db, workTaskService: f.work, now: () => now, getWorktreeSummary: () => pending
    })
    const verifying = verifier.verifySubtaskAfterTurn(a, outcome())
    f.db.updateCalendarAutomationRuntime(a, { runState: 'failed', lastError: 'newer failure' })
    finish(modified)
    await verifying
    expect(task(a)).toMatchObject({ runState: 'failed', lastError: 'newer failure', closedAt: null })
  })

  it('a clean checkout with no new commits enters manual review (waiting_human)', async () => {
    const { a } = await sequence()
    await pipeline(f.work, { ...modified, dirtyFiles: 0 }).verifier.verifySubtaskAfterTurn(a, outcome())
    expect(task(a).runState).toBe('waiting_human')
    expect(task(a).closedAt).toBeNull()
  })

  it('a missing checkout cannot mark the task ready', async () => {
    const { a } = await sequence()
    await pipeline(f.work, { ...modified, exists: false, dirtyFiles: 0 }).verifier.verifySubtaskAfterTurn(a, outcome())
    expect(task(a).runState).not.toBe('ready')
    expect(task(a).closedAt).toBeNull()
  })

  it('a session without a structured worker report stays unclosed for human review', async () => {
    const { a } = await sequence()
    await pipeline().verifier.verifySubtaskAfterTurn(a, { ...outcome(), stdoutTail: '请确认下一步？' })
    expect(task(a).closedAt).toBeNull()
  })

  it('push delivery mode invokes executePublishAction and leaves task open for human acceptance', async () => {
    const tag = f.db.upsertTag({ projectId: f.project.id, name: 'Push mode' })
    const a = f.work.createScheduledTask({
      title: step.title, calendarName: 'Work', tagId: tag.id, projectId: f.project.id,
      agentTool: 'codex', autoCreateSession: true, startAt: at(1), endAt: at(10), deliveryMode: 'push'
    }).event.eventId
    f.db.updateCalendarAutomationRuntime(a, { status: 'created', runState: 'running' })
    const { verifier } = pipeline()
    const publish = vi.spyOn(verifier, 'executePublishAction').mockResolvedValue({ ok: true, pushed: true })
    await verifier.verifySubtaskAfterTurn(a, outcome())
    expect(publish).toHaveBeenCalledTimes(1)
    expect(task(a)).toMatchObject({ runState: 'ready', closedAt: null })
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

  it('runs dependent tasks in order only after explicit human completion of upstream', async () => {
    const res = await f.delegate({ steps: [step, final] })
    const [a, b] = (res.result as { eventIds: string[] }).eventIds
    const { scheduler, titles } = simulatedScheduler()
    const { verifier } = pipeline()
    try {
      await scheduler.tick()
      expect(titles).toEqual([expect.stringContaining(step.title)])
      await verifier.verifySubtaskAfterTurn(a, outcome())
      // Step 1 is ready for human acceptance, NOT auto-closed; step 2 remains blocked
      expect(task(a)).toMatchObject({ runState: 'ready', closedAt: null })
      await scheduler.tick()
      expect(titles).toEqual([expect.stringContaining(step.title)])

      // Human accepts step 1 -> step 2 unlocks immediately via dependsOnEventIds + allowEarlyStart
      await f.work.completeSubtask({ eventId: a, cleanWorktree: false })
      expect(task(a).closedAt).not.toBeNull()
      await scheduler.tick()
      expect(titles).toEqual([expect.stringContaining(step.title), expect.stringContaining(final.title)])
      await verifier.verifySubtaskAfterTurn(b, outcome())
      expect(task(b)).toMatchObject({ runState: 'ready', closedAt: null })
    } finally { scheduler.stop() }
  })

  it('queues tasks when daily spend exceeds daily budget without launching', async () => {
    const res = await f.delegate({ steps: [step, final] })
    const [a] = (res.result as { eventIds: string[] }).eventIds
    const { scheduler, titles } = simulatedScheduler('daily')
    try {
      await scheduler.tick()
      expect(titles).toEqual([])
      expect(task(a)).toMatchObject({ status: 'queued', lastError: expect.stringContaining('$15.00') })
    } finally { scheduler.stop() }
  })

  it('checks pause state again after reading costs and does not double launch on overlapping ticks', async () => {
    await f.delegate()
    const [tag] = f.db.listTags()
    f.db.upsertTag({ id: tag.id, name: tag.name, projectId: tag.projectId, budgetUsd: 5 })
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
    f.db.upsertTag({ id: tag.id, name: tag.name, projectId: tag.projectId, budgetUsd: 5 })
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
    f.db.upsertTag({ id: tag.id, name: tag.name, projectId: tag.projectId, budgetUsd: 5 })
    const { scheduler, titles } = simulatedScheduler(false)
    try {
      await scheduler.tick()
      expect(titles).toHaveLength(0)
    } finally { scheduler.stop() }
  })
})
