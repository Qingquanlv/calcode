import { describe, it, expect, vi } from 'vitest'
import { join } from 'node:path'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { confirmPlan, getPlan, proposePlanRevision } from '../src/main/services/tag-plan'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { at, goal, minute, now, reference, step, tagName, useFixture } from './orchestration-fixture'

describe('CalCode goal, preview and handoff', () => {
  const f = useFixture()
  const window = { windowStart: at(-60), windowEnd: at(300) }
  const send = (text: string, threadId?: string) => f.chat().sendMessage({ text, threadId, ...window })
  const createTag = () => f.db.upsertTag({ name: tagName, projectId: f.project.id, handoffMode: 'step_review' })

  it('main chat draft, passive scheduling and a repeat confirmation produce one inert task', async () => {
    f.mockTurn('delegate_tag_goal', { ...goal, handoffMode: 'step_review', autoLaunch: false })
    await send('仅创建一个草案，不执行。' + step.title)
    const [tag] = f.db.listTags()
    expect(tag).toMatchObject({ name: tagName, projectId: f.project.id, orchestrationState: 'plan_pending' })
    expect(f.db.getEffectiveCalendarEvents()).toHaveLength(0)
    const draft = getPlan(f.db, tag.id)!
    expect(f.onState).toHaveBeenCalledWith('tag:' + tag.id, 'plan')
    expect(f.db.getTagPlanRevision(draft.id)?.sourceMessageId).toBeTruthy()
    expect(draft.steps[0].criteria).toContain(reference)
    expect(draft.steps[0].gate).toBe('human')
    const inert = proposePlanRevision(f.db, {
      tagId: tag.id, now,
      steps: [{ ...draft.steps[0], startAt: at(30), endAt: at(45), agentTool: null }]
    })
    const input = { tagId: tag.id, id: inert.id, action: 'schedule' as const, idempotencyKey: 'one' }
    const ids = confirmPlan(f.db, input, 'Work', now)
    expect(confirmPlan(f.db, input, 'Work', now)).toEqual(ids)
    expect(f.db.getLocalCalendarCache().pendingOps).toHaveLength(1)
    expect(f.db.getCalendarAutomation(ids[0])).toMatchObject({
      projectId: f.project.id, autoCreateSession: false, createWorktree: false, agentTool: null, status: 'pending'
    })
    const launchSession = vi.fn()
    const scheduler = new CalendarSessionScheduler({
      cache: f.db, now: () => at(31), launchSession, tagSharedBaseDir: join(f.root, 'tags')
    })
    await scheduler.tick()
    scheduler.stop()
    expect(launchSession).not.toHaveBeenCalled()
  })

  it('the pre-existing calendar tool cannot mutate the calendar inside a tag preview', async () => {
    const tag = createTag()
    f.mockTurn('create_calendar_event', { title: step.title, startAt: at(15), endAt: at(45) })
    await send('/breakdown 仅生成草案', 'tag:' + tag.id)
    expect(f.fetchFn).toHaveBeenCalledTimes(2)
    expect(f.db.getEffectiveCalendarEvents()).toHaveLength(0)
    expect(String(f.fetchFn.mock.calls[1][1]?.body)).toContain('拆解阶段仅允许生成草案')
  })

  it('the same tag preview cannot start work for a different project through delegation', async () => {
    const other = f.db.upsertProjectByPath(join(f.root, 'different'), 'Source project')
    const tag = f.db.upsertTag({ name: 'Source', projectId: other.id })
    f.mockTurn('delegate_tag_goal', goal)
    await send('/breakdown 仅生成草案，等待人工确认', 'tag:' + tag.id)
    expect(f.fetchFn).toHaveBeenCalledTimes(2)
    expect(f.db.listCalendarAutomations().map(x => [x.projectName, x.autoCreateSession])).toEqual([])
  })

  it('a non-existent named project cannot fall through to a launcher without a working directory', async () => {
    const res = await f.delegate({ projectName: 'Unknown project' })
    const launchSession = vi.fn(async (_input: { cwd?: string | null }) => ({
      ok: true, tool: 'codex' as const, sessionId: 'mock'
    }))
    const scheduler = new CalendarSessionScheduler({
      cache: f.db, now: () => now, launchSession, tagSharedBaseDir: join(f.root, 'tags')
    })
    await scheduler.tick()
    scheduler.stop()
    const launches = launchSession.mock.calls.map(([input]) => input.cwd ? 'bound' : 'no working directory')
    expect({ accepted: res.ok, launches, rows: f.db.listCalendarAutomations().length })
      .toEqual({ accepted: false, launches: [], rows: 0 })
  })

  it('repeated identical calls inside a single model response cannot queue duplicate work', async () => {
    f.mockTurn('delegate_tag_goal', goal, goal)
    await send('Create exactly one task')
    expect(f.db.listTags()).toHaveLength(1)
    expect(f.db.getEffectiveCalendarEvents().map(e => e.title)).toHaveLength(1)
  })

  it('repeated model calls with reordered fields consume one draft revision per user turn', async () => {
    const draft = { ...goal, autoLaunch: false }
    f.mockTurn('delegate_tag_goal', draft, {
      ...draft, steps: [Object.fromEntries(Object.entries(step).reverse())]
    })
    await send('先起草方案')
    const [tag] = f.db.listTags()
    expect(f.db.countTagPlanRevisions(tag.id)).toBe(1)
    expect(f.db.getEffectiveCalendarEvents()).toHaveLength(0)
  })

  it('an immediate launch cannot exceed the existing tag cap', async () => {
    const tag = createTag()
    f.db.updateTagGoalState(tag.id, { maxActiveTasks: 1 })
    const res = await f.delegate({ steps: [step, { ...step, title: 'Review', after: [1] }] })
    expect({ accepted: res.ok, tasks: f.db.listCalendarAutomationsForTag(tag.id).length })
      .toEqual({ accepted: false, tasks: 0 })
  })

  it('omitting handoffMode must preserve an existing manual-review policy', async () => {
    const tag = createTag()
    await f.delegate({ handoffMode: undefined })
    expect(f.db.getTag(tag.id)?.handoffMode).toBe('step_review')
  })

  it('malformed dependencies must not become parallel immediate launches', async () => {
    const res = await f.delegate({ steps: [step, { ...step, title: 'Review', after: ['Step 1'] }] })
    expect({ accepted: res.ok, immediate: f.db.listCalendarAutomations().filter(a => a.launchMode === 'immediate').length })
      .toEqual({ accepted: false, immediate: 0 })
  })

  it('a string flag cannot silently convert a draft into an immediate launch', async () => {
    const res = await f.delegate({ autoLaunch: 'false' })
    expect({ accepted: res.ok, scheduled: f.db.listCalendarAutomations().length })
      .toEqual({ accepted: false, scheduled: 0 })
  })

  it('failure on step two must roll back the goal, tasks and pending calendar edits', async () => {
    const observed = vi.fn()
    const work = new WorkTaskService({ cache: f.db, now: () => now, onAutomationUpdated: observed })
    const original = work.createScheduledTask.bind(work)
    vi.spyOn(work, 'createScheduledTask').mockImplementationOnce(original)
      .mockImplementationOnce(() => { throw new Error('synthetic second-step failure') })
    const res = await f.call('delegate_tag_goal', {
      ...goal, steps: [step, { ...step, title: 'Review', after: [1] }]
    }, { workTaskService: work })
    expect(res.ok).toBe(false)
    expect(observed).not.toHaveBeenCalled()
    expect([f.db.listTags().length, f.db.listCalendarAutomations().length, f.db.getLocalCalendarCache().pendingOps.length])
      .toEqual([0, 0, 0])
  })

  it('a draft awaiting confirmation stays usable after a 61-second read', async () => {
    const res = await f.delegate({ autoLaunch: false })
    expect(res.ok).toBe(true)
    const [tag] = f.db.listTags()
    const plan = getPlan(f.db, tag.id)!
    expect(plan.steps[0].startAt - now).toBeGreaterThan(0)
    expect(() => confirmPlan(f.db, { tagId: tag.id, id: plan.id, action: 'schedule' }, 'Work', now + minute + 1000))
      .not.toThrow()
  })

  it('closing a goal invalidates its outstanding draft and prevents reopening by old confirmation', async () => {
    const tag = createTag()
    const rev = proposePlanRevision(f.db, {
      tagId: tag.id, now, steps: [{ ...step, startAt: at(45), endAt: at(60) }]
    })
    const result = await f.work.closeTagGoal({ tagId: tag.id, cleanCleanWorktrees: false })
    expect(result.ok).toBe(true)
    expect(f.db.getTagPlanRevision(rev.id)?.status).toBe('discarded')
    expect(f.chat().getChatStates()['tag:' + tag.id]).not.toBe('plan')
    try {
      confirmPlan(f.db, { tagId: tag.id, id: rev.id, action: 'launch' }, 'Work', at(1), 'main')
    } catch { /* rejecting a stale draft is expected */ }
    const after = f.db.getTag(tag.id)!
    expect({ state: after.orchestrationState, closed: !!after.closedAt, tasks: f.db.listCalendarAutomations().length })
      .toEqual({ state: 'closed', closed: true, tasks: 0 })
  })

  it('a rejected draft cannot overwrite a saved goal or switch review policy', async () => {
    const tag = createTag()
    f.db.updateTagGoalState(tag.id, { maxRevisions: 0, goal: 'Keep this' })
    const res = await f.delegate({ autoLaunch: false })
    expect(res.ok).toBe(false)
    expect(f.db.getTag(tag.id)).toMatchObject({ goal: 'Keep this', handoffMode: 'step_review' })
  })

  it('confirming a draft retains the priority chosen by the planner', async () => {
    const res = await f.delegate({ autoLaunch: false, steps: [{ ...step, priority: 'P0' }] })
    expect(res.ok).toBe(true)
    const [tag] = f.db.listTags()
    const draft = getPlan(f.db, tag.id)!
    const [id] = confirmPlan(f.db, { tagId: tag.id, id: draft.id, action: 'schedule' }, 'Work', now)
    expect(f.db.getCalendarAutomation(id)?.priority).toBe('P0')
  })

  it('a versioned draft rejects a selection missing its prerequisite and stays open', async () => {
    const res = await f.delegate({ autoLaunch: false, steps: [step, { ...step, title: 'Test', after: [1] }] })
    expect(res.ok).toBe(true)
    const [tag] = f.db.listTags()
    const plan = getPlan(f.db, tag.id)!
    expect(() => confirmPlan(f.db, {
      id: plan.id, tagId: tag.id, action: 'schedule', selectedStepIndices: [1]
    }, 'Work', now)).toThrow(/前置/)
    expect(f.db.listCalendarAutomations()).toHaveLength(0)
    expect(getPlan(f.db, tag.id)?.id).toBe(plan.id)
  })

  it('confirmation rechecks the active cap after an additional task filled it', () => {
    const tag = createTag()
    f.db.updateTagGoalState(tag.id, { maxActiveTasks: 1 })
    const draft = proposePlanRevision(f.db, {
      tagId: tag.id, now, steps: [{ ...step, startAt: at(60), endAt: at(75) }]
    })
    f.work.createScheduledTask({
      title: 'Other task', projectId: tag.projectId, tagId: tag.id,
      startAt: at(15), endAt: at(30), autoCreateSession: false
    })
    expect(f.db.listCalendarAutomationsForTag(tag.id)).toHaveLength(1)
    try {
      confirmPlan(f.db, { tagId: tag.id, id: draft.id, action: 'schedule' }, 'Work', now)
    } catch { /* rejecting this confirmation is expected */ }
    expect(f.db.listCalendarAutomationsForTag(tag.id)).toHaveLength(1)
  })

  it('the legacy setting-only draft path also honors the selected indices', () => {
    const tag = createTag()
    const data = {
      tagId: tag.id, projectId: f.project.id, id: 'legacy-plan', steps: [
        { ...step, startAt: at(30), endAt: at(45) },
        { ...step, title: 'Not selected', startAt: at(60), endAt: at(75) }
      ]
    }
    f.db.setSetting('plan:' + tag.id, JSON.stringify(data))
    expect(getPlan(f.db, tag.id)?.id).toBe(data.id)
    confirmPlan(f.db, { id: data.id, tagId: tag.id, action: 'schedule', selectedStepIndices: [0] }, 'Work', now)
    expect(f.db.getEffectiveCalendarEvents().map(e => e.title)).toEqual([step.title])
  })
})
