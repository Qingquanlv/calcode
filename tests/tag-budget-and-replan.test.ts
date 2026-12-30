import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { SettingsStore } from '../src/main/services/settings-store'
import { createDispatchBudgetReader, DEFAULT_DAILY_BUDGET_USD, evaluateTagAndDailyBudget } from '../src/main/services/tag-budget-guard'
import { proposePlanRevision } from '../src/main/services/tag-plan'
import {
  probeApprovalCapability,
  SingleRunApprovalCoordinator
} from '../src/main/services/executor-approval-service'
import type { TriageQueueItem } from '../src/shared/types'

const NOW = Date.UTC(2026, 11, 28, 2, 40)
const at = (mins: number) => NOW + mins * 60_000

describe('Tasks 8-9: Tag/daily budget guard, controlled replan & executor single-run approval probe', () => {
  let db: AppCacheDb
  let tagId: string

  beforeEach(() => {
    db = new AppCacheDb(':memory:')
    tagId = db.upsertTag({ name: '预算测试', projectId: null }).id
    db.updateTagGoalState(tagId, { budgetUsd: 5 })
  })

  afterEach(() => db.close())

  it('evaluates Tag and daily budget levels: ok (<80%), warn_80 (80-99%), exceeded_100 (>=100%) without blocking standalone tasks', () => {
    const ok = evaluateTagAndDailyBudget({
      cache: db,
      tagId,
      tagSpentUsd: 2.5,
      dailySpentUsd: 5.0,
      dailyBudgetUsd: 15
    })
    expect(ok).toMatchObject({ level: 'ok', shouldBlockDispatch: false })

    const warn = evaluateTagAndDailyBudget({
      cache: db,
      tagId,
      tagSpentUsd: 4.1,
      dailySpentUsd: 6.0,
      dailyBudgetUsd: 15
    })
    expect(warn).toMatchObject({ level: 'warn_80', shouldBlockDispatch: false })

    const exceeded = evaluateTagAndDailyBudget({
      cache: db,
      tagId,
      tagSpentUsd: 5.0,
      dailySpentUsd: 6.0,
      dailyBudgetUsd: 15
    })
    expect(exceeded).toMatchObject({ level: 'exceeded_100', shouldBlockDispatch: true })
    expect(exceeded.reason).toBeTruthy()

    // Standalone task (tagId = null) is unaffected by Tag budget as long as daily budget is OK
    const standalone = evaluateTagAndDailyBudget({
      cache: db,
      tagId: null,
      tagSpentUsd: 0,
      dailySpentUsd: 6.0,
      dailyBudgetUsd: 15
    })
    expect(standalone).toMatchObject({ level: 'ok', shouldBlockDispatch: false })
  })

  it('accounts once per session, across a tag lifetime and within the local calendar day', async () => {
    const today = new Date(NOW).setHours(0, 0, 0, 0)
    const sample = (timestamp: number, costUsd: number) => ({
      timestamp, costUsd, inputTokens: 10, cachedTokens: 0, outputTokens: 0
    })
    const load = vi.fn(async (tool: 'codex', sessionId: string) => ({
      tool, sessionId, title: 'Example', status: 'answered' as const, startedAt: today - 1, endedAt: NOW,
      lastMessageTs: NOW, turns: [], tokenSamples: [sample(today - 1, 4), sample(today, 2)]
    }))
    for (const title of ['A', 'B']) {
      const ev = db.createLocalCalendarEvent({ title, startAt: at(-5), endAt: NOW })
      db.upsertCalendarAutomation(ev.eventId, {
        tagId, agentTool: 'codex', autoCreateSession: true, createWorktree: false, projectId: null
      })
      db.updateCalendarAutomationRuntime(ev.eventId, {
        status: 'created', runState: 'completed', createdSessionId: 'shared', closedAt: NOW
      })
    }
    const read = createDispatchBudgetReader(db, (tool, id) => tool === 'codex' ? load(tool, id) : Promise.resolve(null))
    const [tag, standalone] = await Promise.all([read(tagId, NOW), read(null, NOW)])
    expect(load).toHaveBeenCalledTimes(1)
    expect(tag).toMatchObject({ tagSpentUsd: 6, dailySpentUsd: 2 })
    expect(standalone).toMatchObject({ tagSpentUsd: 0, dailySpentUsd: 2 })
    const missing = createDispatchBudgetReader(db, async () => null)
    expect((await missing(tagId, NOW)).tagSpentUsd).toBeNull()
  })

  it('creates only a draft Revision+1 on replan without writing any calendar events', () => {
    const rev = proposePlanRevision(db, {
      tagId,
      summary: '失败回流触发增量补充草案',
      steps: [{ title: '补充边界测试', criteria: '全部单测通过', startAt: at(30), endAt: at(60), after: [] }],
      now: NOW
    })
    expect(rev.status).toBe('draft')
    expect(db.getEffectiveCalendarEvents()).toHaveLength(0)
  })

  it('honestly returns supported=false and CAPABILITY_UNSUPPORTED for executors without live single-run approval protocol, and enforces version + idempotency for supported ones', async () => {
    const item = {
      itemId: 'codex:s-1',
      eventId: 'ev-1',
      rowId: 'row-1',
      tool: 'codex',
      sessionId: 's-1',
      lastMessageTs: NOW
    } as TriageQueueItem

    // Default probe returns unsupported (honest degradation to native client)
    const unsupportedCap = await probeApprovalCapability(item)
    expect(unsupportedCap.supported).toBe(false)

    const execSpy = vi.fn()
    const coordinator = new SingleRunApprovalCoordinator({
      probe: async (target) =>
        target.sessionId === 's-supported'
          ? { supported: true, requestId: 'req-1', command: 'npm test', cwd: '/tmp/wt', expiresAt: NOW + 60_000 }
          : { supported: false },
      getCurrentVersion: () => ({ lastMessageTs: NOW, runVersion: 2 }),
      dispatchApproval: execSpy,
      now: () => NOW
    })

    // 1. Unsupported executor -> CAPABILITY_UNSUPPORTED, 0 calls
    const resUnsupported = await coordinator.submitSingleRunApproval({
      item,
      requestId: 'req-1',
      expectedVersion: { itemId: item.itemId, eventId: 'ev-1', rowId: 'row-1', lastMessageTs: NOW, runVersion: 2 },
      decision: 'allow_once',
      idempotencyKey: 'idem-1'
    })
    expect(resUnsupported).toMatchObject({ ok: false, code: 'CAPABILITY_UNSUPPORTED' })
    expect(execSpy).toHaveBeenCalledTimes(0)

    // 2. Stale version -> STALE_VERSION, 0 calls
    const supportedItem = { ...item, sessionId: 's-supported', itemId: 'codex:s-supported' } as TriageQueueItem
    const resStale = await coordinator.submitSingleRunApproval({
      item: supportedItem,
      requestId: 'req-1',
      expectedVersion: { itemId: supportedItem.itemId, eventId: 'ev-1', rowId: 'row-1', lastMessageTs: NOW - 10, runVersion: 1 },
      decision: 'allow_once',
      idempotencyKey: 'idem-2'
    })
    expect(resStale).toMatchObject({ ok: false, code: 'STALE_VERSION' })
    expect(execSpy).toHaveBeenCalledTimes(0)

    // 3. Supported + matching version -> executes once; duplicate idempotencyKey returns cached without re-executing
    execSpy.mockResolvedValue({ ok: true, receiptId: 'rcpt-approval-1' })
    const resOk = await coordinator.submitSingleRunApproval({
      item: supportedItem,
      requestId: 'req-1',
      expectedVersion: { itemId: supportedItem.itemId, eventId: 'ev-1', rowId: 'row-1', lastMessageTs: NOW, runVersion: 2 },
      decision: 'allow_once',
      idempotencyKey: 'idem-3'
    })
    expect(resOk).toMatchObject({ ok: true, receiptId: 'rcpt-approval-1' })
    expect(execSpy).toHaveBeenCalledTimes(1)

    const resDup = await coordinator.submitSingleRunApproval({
      item: supportedItem,
      requestId: 'req-1',
      expectedVersion: { itemId: supportedItem.itemId, eventId: 'ev-1', rowId: 'row-1', lastMessageTs: NOW, runVersion: 2 },
      decision: 'allow_once',
      idempotencyKey: 'idem-3'
    })
    expect(resDup).toMatchObject({ ok: true, code: 'DUPLICATE', receiptId: 'rcpt-approval-1' })
    expect(execSpy).toHaveBeenCalledTimes(1)
  })

  it('holds over-budget Tag tasks in CalendarSessionScheduler while still dispatching standalone tasks', async () => {
    const launchedEventIds: string[] = []
    const proj = db.upsertProjectByPath('/tmp/budget-repo', 'budget-repo')
    const tagEvent = db.createLocalCalendarEvent({
      title: '超预算标签任务',
      startAt: NOW - 10_000,
      endAt: NOW + 30 * 60_000
    })
    db.upsertCalendarAutomation(tagEvent.eventId, {
      projectId: proj.id,
      projectPath: '/tmp/budget-repo',
      tagId,
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: false
    })

    const standaloneEvent = db.createLocalCalendarEvent({
      title: '独立任务正常派发',
      startAt: NOW - 10_000,
      endAt: NOW + 30 * 60_000
    })
    db.upsertCalendarAutomation(standaloneEvent.eventId, {
      projectId: proj.id,
      projectPath: '/tmp/budget-repo',
      tagId: null,
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: false
    })

    const scheduler = new CalendarSessionScheduler({
      cache: db,
      now: () => NOW,
      getConcurrencyConfig: () => ({ dispatchPaused: false, maxGlobalRunning: 4 }),
      getBudgetSpent: (tid) => ({
        tagSpentUsd: tid === tagId ? 6.0 : 0,
        dailySpentUsd: 6.0,
        dailyBudgetUsd: 20
      }),
      launchSession: vi.fn(async (input) => {
        launchedEventIds.push(input.eventId ?? '')
        return { ok: true, tool: 'codex' as const, sessionId: `sess-${input.eventId}`, command: 'codex' }
      })
    })

    await scheduler.tick()
    expect(launchedEventIds).toEqual([standaloneEvent.eventId])
    const tagAuto = db.getCalendarAutomation(tagEvent.eventId)!
    expect(tagAuto.status).toBe('queued')
    expect(tagAuto.lastError).toContain('$6.00')
  })

  it('persists configurable dailyDispatchBudgetUsd (default, custom, and unlimited) and honors it in dispatch budget reader', async () => {
    const store = new SettingsStore(db)
    expect(store.getSettings().dailyDispatchBudgetUsd).toBe(DEFAULT_DAILY_BUDGET_USD)

    const today = new Date(NOW).setHours(0, 0, 0, 0)
    const ev = db.createLocalCalendarEvent({ title: '高消耗任务', startAt: at(-10), endAt: NOW })
    db.upsertCalendarAutomation(ev.eventId, {
      tagId: null,
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: false,
      projectId: null
    })
    db.updateCalendarAutomationRuntime(ev.eventId, {
      status: 'created',
      runState: 'completed',
      createdSessionId: 'expensive-sess',
      closedAt: NOW
    })

    const read = createDispatchBudgetReader(
      db,
      async () => ({
        tool: 'codex',
        sessionId: 'expensive-sess',
        title: '高消耗任务',
        status: 'answered',
        startedAt: today,
        endedAt: NOW,
        lastMessageTs: NOW,
        turns: [],
        tokenSamples: [{ timestamp: today + 1000, costUsd: 103.57, inputTokens: 100, cachedTokens: 0, outputTokens: 0 }]
      }),
      () => store.getDailyDispatchBudgetUsd()
    )

    // Default ($15): blocks dispatch at $103.57
    const defaultSpend = await read(null, NOW)
    expect(defaultSpend.dailyBudgetUsd).toBe(15)
    expect(
      evaluateTagAndDailyBudget({
        cache: db,
        tagId: null,
        tagSpentUsd: 0,
        dailySpentUsd: defaultSpend.dailySpentUsd,
        dailyBudgetUsd: defaultSpend.dailyBudgetUsd
      })
    ).toMatchObject({ level: 'exceeded_100', shouldBlockDispatch: true, blockedBy: 'daily' })

    // Raised to $200: unblocks dispatch
    const raised = store.saveSettings({ dailyDispatchBudgetUsd: 200 })
    expect(raised.dailyDispatchBudgetUsd).toBe(200)
    const raisedSpend = await read(null, NOW)
    expect(raisedSpend.dailyBudgetUsd).toBe(200)
    expect(
      evaluateTagAndDailyBudget({
        cache: db,
        tagId: null,
        tagSpentUsd: 0,
        dailySpentUsd: raisedSpend.dailySpentUsd,
        dailyBudgetUsd: raisedSpend.dailyBudgetUsd
      })
    ).toMatchObject({ level: 'ok', shouldBlockDispatch: false })

    // Set to unlimited (null): unblocks dispatch at any spend
    const unlimited = store.saveSettings({ dailyDispatchBudgetUsd: null })
    expect(unlimited.dailyDispatchBudgetUsd).toBeNull()
    const unlimitedSpend = await read(null, NOW)
    expect(unlimitedSpend.dailyBudgetUsd).toBeNull()
    expect(
      evaluateTagAndDailyBudget({
        cache: db,
        tagId: null,
        tagSpentUsd: 0,
        dailySpentUsd: unlimitedSpend.dailySpentUsd,
        dailyBudgetUsd: unlimitedSpend.dailyBudgetUsd
      })
    ).toMatchObject({ level: 'ok', shouldBlockDispatch: false })
  })
})
