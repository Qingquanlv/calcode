import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { UncertainAgentLaunchError } from '../src/main/services/agent-launcher-service'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { getLanguagePreference, setLanguagePreference } from '../src/shared/i18n'
import { calendarError, evaluationReason } from '../src/renderer/src/utils/automation-events'

const now = 1_700_000_000_000
const config = {
  projectId: null, projectName: 'Demo', agentTool: 'codex' as const,
  autoCreateSession: true, createWorktree: false
}

describe('automation restart recovery', () => {
  let dir: string
  let db: AppCacheDb
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'calcode-recovery-'))
    db = new AppCacheDb(join(dir, 'test.sqlite'))
  })
  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function restart() {
    db.close()
    db = new AppCacheDb(join(dir, 'test.sqlite'))
    db.recoverInterruptedAutomations()
  }

  function add(title: string) {
    const { eventId } = db.createLocalCalendarEvent({
      projectName: 'Demo', title, startAt: now, endAt: now + 60_000
    })
    db.upsertCalendarAutomation(eventId, config)
    return eventId
  }

  it('recovers only committed work after a process exits mid-transaction', async () => {
    const beforeLaunch = add('Waiting')
    const ambiguous = add('Starting')
    const bound = add('Started')
    const child = spawnSync(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite')
      const [path, waiting, starting, started] = process.argv.slice(1)
      const db = new DatabaseSync(path)
      const save = db.prepare('UPDATE calendar_event_automation SET status = ?, created_session_id = ? WHERE event_id = ?')
      save.run('queued', null, waiting)
      save.run('running', null, starting)
      save.run('running', 'existing', started)
      db.exec('BEGIN IMMEDIATE')
      save.run('running', null, waiting)
      save.run('created', 'existing', started)
      process.exit(73)
    `, join(dir, 'test.sqlite'), beforeLaunch, ambiguous, bound], { encoding: 'utf8' })
    expect(child.status, child.stderr).toBe(73)
    restart()
    const launchSession = vi.fn(async () => ({ tool: 'codex' as const, sessionId: 'resumed' }))
    for (let i = 0; i < 2; i++) {
      await new CalendarSessionScheduler({
        cache: db, now: () => now, createWorktree: vi.fn(), launchSession
      }).tick()
      restart()
    }
    expect(launchSession).toHaveBeenCalledTimes(1)
    expect(launchSession).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringMatching(/^\[Demo\] Waiting · [A-F0-9]{8}$/)
    }))
    expect(db.getCalendarAutomation(ambiguous)?.status).toBe('interrupted')
    expect(db.getBindingsForTask(db.getTaskKeyForEvent(bound)!)).toEqual([{ tool: 'codex', sessionId: 'existing' }])
  })

  it('preserves proven results, leaves uncertain launches for review, and drains the queue once', async () => {
    const unknown = add('Unknown')
    const known = add('Known')
    const waiting = add('Waiting')
    db.updateCalendarAutomationRuntime(unknown, { status: 'running', triggeredAt: now })
    db.updateCalendarAutomationRuntime(known, { status: 'running', createdSessionId: 'existing' })
    db.updateCalendarAutomationRuntime(waiting, { status: 'queued' })
    restart()
    const interrupted = db.getCalendarAutomation(unknown)
    expect(interrupted).toMatchObject({ status: 'interrupted', triggeredAt: now })
    expect(db.getCalendarAutomation(known)?.status).toBe('created')
    expect(db.getBindingsForTask(db.getTaskKeyForEvent(known)!)).toEqual([{ tool: 'codex', sessionId: 'existing' }])
    expect(db.getCalendarAutomation(waiting)?.status).toBe('queued')
    restart()
    expect(db.getCalendarAutomation(unknown)).toEqual(interrupted)
    const launchSession = vi.fn(async () => ({ tool: 'codex' as const, sessionId: 'queued-session' }))
    const scheduler = new CalendarSessionScheduler({
      cache: db, launchSession, now: () => now + 3600_000, createWorktree: vi.fn()
    })
    await Promise.all([scheduler.tick(), scheduler.tick()])
    expect(launchSession).toHaveBeenCalledTimes(1)
    expect(db.getCalendarAutomation(waiting)?.status).toBe('created')
    expect((await scheduler.triggerNow(unknown)).ok).toBe(false)
    await scheduler.triggerNow(known, true)
    expect(launchSession).toHaveBeenCalledTimes(1)
  })

  it('cannot re-arm uncertain executions by editing, disabling, or double-clicking', async () => {
    const id = add('Interrupted')
    db.updateCalendarAutomationRuntime(id, { status: 'running' })
    restart()
    db.deleteCalendarAutomation(id)
    db.upsertCalendarAutomation(id, { ...config, resetStatusToPending: true })
    expect(db.getCalendarAutomation(id)?.status).toBe('interrupted')
    const launchSession = vi.fn(async () => ({ tool: 'codex' as const, sessionId: 'confirmed' }))
    const scheduler = new CalendarSessionScheduler({ cache: db, launchSession, now: () => now, createWorktree: vi.fn() })
    await scheduler.tick()
    expect(launchSession).not.toHaveBeenCalled()
    await Promise.all([scheduler.triggerNow(id, true), scheduler.triggerNow(id, true), scheduler.tick()])
    restart()
    db.deleteCalendarAutomation(id)
    db.upsertCalendarAutomation(id, config)
    await new CalendarSessionScheduler({ cache: db, launchSession, now: () => now, createWorktree: vi.fn() }).tick()
    expect(launchSession).toHaveBeenCalledTimes(1)
    expect(db.getCalendarAutomation(id)?.createdSessionId).toBe('confirmed')
  })

  it('only allows one connection to claim the same revision', () => {
    const id = add('Claim')
    const snapshot = db.getCalendarAutomation(id)!
    const other = new AppCacheDb(join(dir, 'test.sqlite'))
    try {
      expect(db.claimCalendarLaunch(snapshot, now, false)).toBe(true)
      expect(other.claimCalendarLaunch(snapshot, now, false)).toBe(false)
      expect(other.getCalendarAutomation(id)?.status).toBe('running')
    } finally {
      other.close()
    }
  })

  it('shows recovered evaluations and launches in the current language without changing state', ({ onTestFinished }) => {
    const original = getLanguagePreference()
    onTestFinished(() => setLanguagePreference(original))
    const queued = add('Preparing')
    const running = add('Running')
    db.updateCalendarAutomationRuntime(queued, { status: 'preparing' })
    db.updateCalendarAutomationRuntime(running, { status: 'running' })
    const binding = db.upsertGithubBinding({ repo: 'org/repo', trustMode: 'observe' })
    const insert = (externalId: string) => db.insertGithubTriggerEventIfNew({
      bindingId: binding.id, repo: binding.repo, kind: 'issue', externalId, threadId: externalId,
      title: 'Task', body: '', url: '', senderLogin: 'tester', senderType: 'human',
      addressed: false, labels: [], status: 'evaluating', eventAt: now
    }).event.id
    const done = insert('a')
    const uncertain = insert('b')
    db.updateGithubTriggerEvent(done, { calendarEventIds: ['event-1'] })
    setLanguagePreference('en')
    restart()
    restart()
    expect(db.getGithubTriggerEvent(done)).toMatchObject({
      status: 'scheduled', decisionOutcome: 'accept', calendarEventIds: ['event-1']
    })
    expect(db.getGithubTriggerEvent(uncertain)?.status).toBe('interrupted')
    expect(db.listGithubTriggerEvents(0).map(e => e.id)).toContain(uncertain)
    const schedule = db.getGithubTriggerEvent(done)!
    const pending = db.getGithubTriggerEvent(uncertain)!
    const workspace = db.getCalendarAutomation(queued)!
    const launch = db.getCalendarAutomation(running)!
    expect(evaluationReason(schedule)).toContain('Existing events were kept')
    expect(evaluationReason(pending)).toContain('Dispatch paused')
    expect(calendarError(workspace)).toContain('Workspace preparation')
    expect(calendarError(launch)).toContain('Startup was interrupted')
    expect(evaluationReason({ ...schedule, decisionReason: '已完成' })).toBe('已完成')
    expect(calendarError({ status: 'failed', lastError: '已完成' })).toBe('已完成')
    setLanguagePreference('zh-CN')
    expect(evaluationReason(schedule)).toContain('已保留现有排期')
    expect(evaluationReason(pending)).toContain('已暂停自动派发')
    expect(calendarError(workspace)).toContain('工作目录准备中断')
    expect(calendarError(launch)).toContain('上次启动中断')
    expect(db.getCalendarAutomation(running)).toEqual(launch)
    expect(db.getGithubTriggerEvent(uncertain)).toEqual(pending)
  })

  it('resumes the recorded Worktree plan once when interrupted before CLI startup', async () => {
    const id = add('Worktree')
    db.upsertCalendarAutomation(id, { ...config, projectPath: dir, createWorktree: true, baseBranch: 'main' })
    const launchSession = vi.fn(async () => ({ tool: 'codex' as const, sessionId: 'resumed' }))
    const plan = { worktreePath: dir, branchName: 'test' }
    const scheduler = new CalendarSessionScheduler({
      cache: db, now: () => now, launchSession,
      createWorktree: async input => {
        input.onPlanned!(plan)
        scheduler.stop()
        return plan
      }
    })
    await scheduler.tick()
    await scheduler.tick()
    expect(launchSession).not.toHaveBeenCalled()
    restart()
    expect(db.getCalendarAutomation(id)).toMatchObject({
      status: 'queued', worktreePath: dir, worktreeBranch: 'test'
    })
    const createWorktree = vi.fn(async () => plan)
    const resumed = new CalendarSessionScheduler({
      cache: db, now: () => now + 3600_000, launchSession, createWorktree
    })
    await Promise.all([resumed.tick(), resumed.tick(), resumed.triggerNow(id)])
    expect(createWorktree).toHaveBeenCalledWith(expect.objectContaining({ previous: plan }))
    expect(launchSession).toHaveBeenCalledTimes(1)
    expect(db.getCalendarAutomation(id)?.createdSessionId).toBe('resumed')
  })

  it('does not retry a CLI that may have started without reporting an ID', async () => {
    const id = add('No receipt')
    const launchSession = vi.fn().mockRejectedValue(new UncertainAgentLaunchError('超时'))
    const scheduler = new CalendarSessionScheduler({
      cache: db, now: () => now, launchSession, createWorktree: vi.fn()
    })
    await scheduler.tick()
    await scheduler.tick()
    expect((await scheduler.triggerNow(id)).ok).toBe(false)
    restart()
    expect(db.getCalendarAutomation(id)).toMatchObject({ status: 'interrupted', lastError: '超时' })
    expect(launchSession).toHaveBeenCalledTimes(1)
  })

  it('honours a pause during Worktree creation and resumes the same checkout once', async () => {
    const id = add('Paused')
    db.upsertCalendarAutomation(id, { ...config, projectPath: dir, createWorktree: true, baseBranch: 'main' })
    const launchSession = vi.fn(async () => ({ tool: 'codex' as const, sessionId: 'resumed' }))
    const plan = { worktreePath: dir, branchName: 'test' }
    const scheduler = new CalendarSessionScheduler({
      cache: db, now: () => now, launchSession,
      createWorktree: async input => {
        if (!input.previous) {
          input.onPlanned!(plan)
          db.saveGithubAutomationConfig({ dispatchPaused: true })
        } else {
          expect(input.previous).toEqual(plan)
        }
        return plan
      }
    })
    await scheduler.tick()
    expect(launchSession).not.toHaveBeenCalled()
    expect(db.getCalendarAutomation(id)).toMatchObject({ status: 'queued', worktreePath: dir })
    db.saveGithubAutomationConfig({ dispatchPaused: false })
    await Promise.all([scheduler.tick(), scheduler.tick()])
    expect(launchSession).toHaveBeenCalledTimes(1)
    expect(db.getCalendarAutomation(id)?.createdSessionId).toBe('resumed')
  })

  it('discards a stale checkout plan when the source branch changes before launch', () => {
    const id = add('Changed branch')
    const checkout = { ...config, projectPath: dir, createWorktree: true, baseBranch: 'main' }
    db.upsertCalendarAutomation(id, checkout)
    db.updateCalendarAutomationRuntime(id, {
      status: 'queued', worktreePath: dir, worktreeBranch: 'calcode/old'
    })
    expect(db.upsertCalendarAutomation(id, { ...checkout, agentModel: 'new' })).toMatchObject({
      worktreePath: dir, worktreeBranch: 'calcode/old'
    })
    expect(db.upsertCalendarAutomation(id, { ...checkout, baseBranch: 'develop' })).toMatchObject({
      status: 'queued', worktreePath: null, worktreeBranch: null
    })
  })

  it('preserves a long queue wait when the agent changes during checkout', async () => {
    const eventId = add('Long queue')
    const checkout = { ...config, projectPath: dir, createWorktree: true, baseBranch: 'main' }
    db.upsertCalendarAutomation(eventId, checkout)
    db.updateCalendarAutomationRuntime(eventId, { status: 'queued' })
    const launchSession = vi.fn(async () => ({ tool: 'codex' as const, sessionId: 'updated' }))
    const scheduler = new CalendarSessionScheduler({
      cache: db, now: () => now + 3600_000, launchSession,
      createWorktree: async () => {
        db.upsertCalendarAutomation(eventId, { ...checkout, agentModel: 'new' })
        return { worktreePath: dir, branchName: 'test' }
      }
    })
    await scheduler.tick()
    await scheduler.tick()
    expect(launchSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: 'new' }))
  })

  it('rechecks the schedule after Git finishes without blocking an explicit early start', async () => {
    const eventId = add('Moved')
    db.upsertCalendarAutomation(eventId, { ...config, projectPath: dir, createWorktree: true, baseBranch: 'main' })
    const launchSession = vi.fn(async () => ({ tool: 'codex' as const, sessionId: 'manual' }))
    const scheduler = new CalendarSessionScheduler({
      cache: db, now: () => now, launchSession,
      createWorktree: async () => {
        db.updateLocalCalendarEvent({
          projectName: 'Demo', eventId, title: 'Later', startAt: now + 60_000, endAt: now + 120_000
        })
        return { worktreePath: dir, branchName: 'test' }
      }
    })
    await scheduler.tick()
    expect(launchSession).not.toHaveBeenCalled()
    expect(db.getCalendarAutomation(eventId)?.status).toBe('pending')
    expect((await scheduler.triggerNow(eventId)).ok).toBe(true)
    expect(launchSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      title: expect.stringMatching(/^\[Demo\] Later · [A-F0-9]{8}$/)
    }))
  })

  it('distinguishes simultaneous namesakes and keeps each native receipt across restart', async () => {
    const ids = [add('Review'), add('Review')]
    const titles: string[] = []
    const scheduler = new CalendarSessionScheduler({
      cache: db, now: () => now, createWorktree: vi.fn(),
      launchSession: async ({ title, prompt }) => {
        titles.push(title)
        expect(prompt.split('\n')[0]).toBe(title)
        expect(prompt.split('Review')).toHaveLength(2)
        return { tool: 'codex', sessionId: 'native-' + titles.length }
      }
    })
    for (const id of ids) expect((await scheduler.triggerNow(id)).ok).toBe(true)
    expect(new Set(titles).size).toBe(2)
    const keys = ids.map(id => db.getTaskKeyForEvent(id)!)
    expect(new Set(keys).size).toBe(2)
    for (const title of titles) expect(title).toMatch(/^\[Demo\] Review · [A-F0-9]{8}$/)
    restart()
    expect(ids.map(id => db.getTaskKeyForEvent(id))).toEqual(keys)
    expect(keys.map(key => db.getBindingsForTask(key).map(b => b.sessionId))).toEqual([['native-1'], ['native-2']])
    expect(ids.map(id => db.getCalendarAutomation(id)?.createdSessionId)).toEqual(['native-1', 'native-2'])
    expect(db.getEffectiveCalendarEvents().map(event => event.title)).toEqual(['Review', 'Review'])
  })

  it('keeps the original tool on the receipt across edits during and after launch', async () => {
    const id = add('Review')
    const edit = () => db.upsertCalendarAutomation(id, { ...config, agentTool: 'opencode' })
    const scheduler = new CalendarSessionScheduler({
      cache: db, now: () => now, createWorktree: vi.fn(),
      launchSession: async () => {
        edit()
        return { tool: 'codex', sessionId: 'original' }
      }
    })
    expect((await scheduler.triggerNow(id)).ok).toBe(true)
    expect(edit()).toMatchObject({ agentTool: 'codex', createdSessionId: 'original' })
    expect(db.getBindingsForTask(db.getTaskKeyForEvent(id)!)).toEqual([{ tool: 'codex', sessionId: 'original' }])
  })

  it.each(['project', 'name', 'parent', 'tool', 'unbind'])('keeps the receipt without authorizing a late binding after a change to %s', async change => {
    const eventId = add('Review')
    const key = db.getTaskKeyForEvent(eventId)!
    const tool = change === 'tool' ? 'opencode' : 'codex'
    const launchSession = vi.fn(async () => {
      if (change === 'project') db.upsertCalendarAutomation(eventId, { ...config, projectId: 'another' })
      if (change === 'name') db.updateLocalCalendarEvent({
        eventId, title: 'Review', projectName: 'Other', startAt: now, endAt: now + 60_000
      })
      if (change === 'parent') db.upsertCalendarAutomation(eventId, { ...config, tagId: 'another' })
      if (change === 'unbind') db.removeBinding(key, tool, 'session')
      return { tool, sessionId: 'session' } as const
    })
    const scheduler = () => new CalendarSessionScheduler({ cache: db, now: () => now, createWorktree: vi.fn(), launchSession })
    await scheduler().tick()
    restart()
    await scheduler().tick()
    expect(launchSession).toHaveBeenCalledTimes(1)
    expect(db.getCalendarAutomation(eventId)).toMatchObject({ status: 'created', agentTool: tool, createdSessionId: 'session' })
    expect(db.getBindingsForTask(key)).toEqual([])
    if (change === 'unbind') expect(db.getExclusionsForTask(key)).toEqual([{ tool, sessionId: 'session' }])
    db.addManualBinding(key, tool, 'session')
    expect(db.getBindingsForTask(key)).toEqual([{ tool, sessionId: 'session' }])
  })

  it.each(['project', 'unbind'])('respects a change to %s after a receipt was saved but before recovery', change => {
    const eventId = add('Review')
    const key = db.getTaskKeyForEvent(eventId)!
    db.updateCalendarAutomationRuntime(eventId, { status: 'running', createdSessionId: 'saved' })
    if (change === 'unbind') db.removeBinding(key, 'codex', 'saved')
    else db.updateLocalCalendarEvent({ eventId, title: 'Review', projectName: 'Other', startAt: now, endAt: now + 60_000 })
    restart()
    expect(db.getCalendarAutomation(eventId)).toMatchObject({ status: 'created', createdSessionId: 'saved' })
    expect(db.getBindingsForTask(key)).toEqual([])
  })

  it('does not recreate a deleted calendar block when the session receipt arrives', async () => {
    const eventId = add('Removed')
    const scheduler = new CalendarSessionScheduler({
      cache: db, now: () => now, createWorktree: vi.fn(),
      launchSession: async () => {
        db.deleteLocalCalendarEvent({ eventId })
        return { tool: 'codex', sessionId: 'already-launched' }
      }
    })
    await scheduler.tick()
    expect(db.listAllTasks()).toEqual([])
    expect(db.getCalendarAutomation(eventId)).toMatchObject({
      status: 'created', createdSessionId: 'already-launched'
    })
  })

  it('binds a late receipt to the current title and time instead of overwriting an edit', async () => {
    const eventId = add('Old')
    db.upsertCalendarAutomation(eventId, { ...config, projectId: 'same' })
    const scheduler = new CalendarSessionScheduler({
      cache: db, now: () => now, createWorktree: vi.fn(),
      launchSession: async () => {
        db.updateLocalCalendarEvent({
          eventId, projectName: 'Renamed', title: 'Edited', startAt: now + 60_000, endAt: now + 120_000
        })
        db.upsertCalendarAutomation(eventId, { ...config, projectId: 'same', projectName: 'Renamed' })
        return { tool: 'codex', sessionId: 'launched' }
      }
    })
    await scheduler.tick()
    expect(db.getBindingsForTask(db.getTaskKeyForEvent(eventId)!)).toEqual([{ tool: 'codex', sessionId: 'launched' }])
    expect(db.listAllTasks()).toMatchObject([
      { taskTitle: 'Edited', plannedBlocks: [{ eventId, startAt: now + 60_000 }] }
    ])
  })
})
