import { describe, it, expect, vi } from 'vitest'
import { join } from 'node:path'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { at, goal, now, step, tagName, useFixture } from './orchestration-fixture'

describe('CalCode flat batch task delegation', () => {
  const f = useFixture()
  const window = { windowStart: at(-60), windowEnd: at(300) }
  const send = (text: string, threadId?: string) => f.chat().sendMessage({ text, threadId, ...window })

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
    f.mockTurn('delegate_tag_goal', goal, {
      ...goal,
      steps: [Object.fromEntries(Object.entries(step).reverse())]
    })
    await send('Create exactly one task')
    expect(f.db.listTags()).toHaveLength(1)
    expect(f.db.getEffectiveCalendarEvents().map(e => e.title)).toHaveLength(1)
  })

  it('malformed dependencies must not become parallel immediate launches', async () => {
    const res = await f.delegate({ steps: [step, { ...step, title: 'Review', after: ['Step 1'] }] })
    expect({ accepted: res.ok, immediate: f.db.listCalendarAutomations().filter(a => a.launchMode === 'immediate').length })
      .toEqual({ accepted: false, immediate: 0 })
  })

  it('failure on step two must roll back the tag, tasks and pending calendar edits', async () => {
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

  it('preserves priority, executionSkill, and dependency chain across batch creation', async () => {
    const res = await f.delegate({
      executionSkill: 'superpowers:brainstorming',
      steps: [
        { ...step, priority: 'P0' },
        { ...step, title: 'Review', priority: 'P2', executionSkill: 'tdd', after: [1] }
      ]
    })
    expect(res.ok).toBe(true)
    const [a, b] = (res.result as { eventIds: string[] }).eventIds
    expect(f.db.getCalendarAutomation(a)).toMatchObject({
      priority: 'P0',
      executionSkill: 'superpowers:brainstorming',
      launchMode: 'immediate',
      allowEarlyStart: false,
      dependsOnEventIds: []
    })
    expect(f.db.getCalendarAutomation(b)).toMatchObject({
      priority: 'P2',
      executionSkill: 'tdd',
      launchMode: 'scheduled',
      allowEarlyStart: true,
      dependsOnEventIds: [a]
    })
  })

  it('rejects sends to retired tag:* threads cleanly without mutating calendar or main history', async () => {
    const tag = f.db.upsertTag({ name: tagName, projectId: f.project.id })
    await expect(send('尝试向已退役的标签主会话发消息', `tag:${tag.id}`)).rejects.toThrow('不支持的会话线程')
    expect(f.db.getEffectiveCalendarEvents()).toHaveLength(0)
    expect(f.chat().getHistory()).toEqual([])
  })
})
