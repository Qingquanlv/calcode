import { describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { TriageQueueService } from '../src/main/services/triage-queue-service'
import {
  buildReviewAgenda,
  checkReviewVersionToken,
  computeNextReviewKey,
  estimateHumanReviewRange,
  type ReviewEntry,
  type ReviewVersionToken
} from '../src/shared/workbench'
import type { GanttRow } from '../src/shared/types'

function makeEntry(key: string, overrides: Partial<ReviewEntry> = {}): ReviewEntry {
  return {
    key,
    title: `Task ${key}`,
    minutes: 5,
    readyAt: 1_000,
    impact: 0,
    ...overrides
  }
}

describe('Task 2: review version verification, safe queue advance, and ETR range calibration', () => {
  it('advances to nextReviewKey only on confirmed ok receipt when autoNext is true and action is not reject', () => {
    const e1 = makeEntry('ev-1')
    const e2 = makeEntry('ev-2')
    const e3 = makeEntry('ev-3')

    // Stale version: never advance
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2, e3],
        queueAfter: [e1, e2, e3],
        resolvedKey: e1.key,
        autoNext: true,
        result: { ok: false, code: 'STALE_VERSION', latestVersion: 5 },
        action: 'decide',
        sameWindowAndSelection: true
      })
    ).toBeNull()

    // Timeout: never advance
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2],
        queueAfter: [e1, e2],
        resolvedKey: e1.key,
        autoNext: true,
        result: { ok: false, code: 'TIMEOUT' },
        action: 'decide',
        sameWindowAndSelection: true
      })
    ).toBeNull()

    // Reject action: stay on receipt, never auto-advance
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2],
        queueAfter: [e2],
        resolvedKey: e1.key,
        autoNext: true,
        result: { ok: true, receiptId: 'rcpt-1' },
        action: 'reject',
        sameWindowAndSelection: true
      })
    ).toBeNull()

    // User already switched away from selection: never hijack selection
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2],
        queueAfter: [e2],
        resolvedKey: e1.key,
        autoNext: true,
        result: { ok: true, receiptId: 'rcpt-2' },
        action: 'decide',
        sameWindowAndSelection: false
      })
    ).toBeNull()

    // Happy path: confirmed ok receipt advances to e2
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2, e3],
        queueAfter: [e2, e3],
        resolvedKey: e1.key,
        autoNext: true,
        result: { ok: true, receiptId: 'rcpt-3' },
        action: 'decide',
        sameWindowAndSelection: true
      })
    ).toBe('ev-2')

    // Wrap around when resolving last item in queue
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2, e3],
        queueAfter: [e1, e2],
        resolvedKey: e3.key,
        autoNext: true,
        result: { ok: true, receiptId: 'rcpt-4' },
        action: 'decide',
        sameWindowAndSelection: true
      })
    ).toBe('ev-1')
  })

  it('rejects mismatched lastMessageTs or runVersion via checkReviewVersionToken', () => {
    const expected: ReviewVersionToken = {
      itemId: 'item-1',
      eventId: 'ev-1',
      rowId: 'row-1',
      lastMessageTs: 1_000,
      runVersion: 2
    }
    expect(checkReviewVersionToken(expected, { lastMessageTs: 1_000, runVersion: 2 })).toEqual({ ok: true })
    expect(checkReviewVersionToken(expected, { lastMessageTs: 2_000, runVersion: 3 })).toMatchObject({
      ok: false,
      code: 'STALE_VERSION',
      latestVersion: 3
    })
  })

  it('estimates honest ETR ranges from artifact metrics, flags >400 LOC diffs, and applies personal history calibration', () => {
    const permit = estimateHumanReviewRange({ kind: 'permit' })
    expect(permit.minMinutes).toBeGreaterThanOrEqual(2)
    expect(permit.maxMinutes).toBeLessThanOrEqual(5)

    const smallGreenDiff = estimateHumanReviewRange({
      kind: 'code_review',
      diffLines: 60,
      changedFiles: 3,
      testsPassed: true
    })
    const largeNoTestsDiff = estimateHumanReviewRange({
      kind: 'code_review',
      diffLines: 480,
      changedFiles: 12,
      testsPassed: false
    })
    expect(smallGreenDiff.minMinutes).toBeLessThan(smallGreenDiff.maxMinutes)
    expect(largeNoTestsDiff.maxMinutes).toBeGreaterThan(smallGreenDiff.maxMinutes)
    expect(largeNoTestsDiff.splitSuggested).toBe(true)

    const calibrated = estimateHumanReviewRange(
      { kind: 'code_review', diffLines: 60, changedFiles: 3, testsPassed: true },
      { p50Ratio: 1.25, p75Ratio: 1.5, sampleCount: 10 }
    )
    expect(calibrated.maxMinutes).toBeGreaterThanOrEqual(smallGreenDiff.maxMinutes)

    const planDraft = estimateHumanReviewRange({ kind: 'plan_draft', stepCount: 3 })
    expect(planDraft.minMinutes).toBeGreaterThanOrEqual(5)
    expect(planDraft.maxMinutes).toBeGreaterThanOrEqual(8)
  })

  it('populates honest range estimates and 20% window buffers in buildReviewAgenda', () => {
    const now = Date.UTC(2026, 11, 28, 10, 0)
    const agenda = buildReviewAgenda(
      {
        events: [
          {
            eventId: 'win-1',
            title: '集中验收',
            startAt: now,
            endAt: now + 60 * 60_000,
            reviewScope: 'all'
          }
        ],
        tasks: [],
        tags: [],
        profiles: {}
      },
      [],
      now,
      { main: 'question' }
    )
    expect(agenda.windows[0].bufferMinutes).toBe(12)
    expect(agenda.attention[0].range).toBeDefined()
    expect(agenda.attention[0].range!.minMinutes).toBeLessThan(agenda.attention[0].range!.maxMinutes)
  })

  it('rejects stale runVersion in TriageQueueService.replyItem and exposes single-run approval probe on TriageQueueService', async () => {
    const db = new AppCacheDb(':memory:')
    const now = Date.UTC(2026, 11, 28, 10, 0)
    const ev = db.createLocalCalendarEvent({
      title: '版本令牌校验任务',
      startAt: now,
      endAt: now + 30 * 60_000
    })
    db.upsertCalendarAutomation(ev.eventId, {
      projectId: null,
      projectPath: '/tmp/demo',
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: false
    })
    db.updateCalendarAutomationRuntime(ev.eventId, {
      status: 'created',
      runState: 'waiting_human',
      createdSessionId: 'sess-ver-1'
    })
    const autoBefore = db.getCalendarAutomation(ev.eventId)!
    const row: GanttRow = {
      rowId: 'codex:sess-ver-1',
      taskKey: 'task:sess-ver-1',
      taskTitle: '版本令牌校验任务',
      projectId: null,
      projectName: 'demo',
      tool: 'codex',
      sessionId: 'sess-ver-1',
      sessionTitle: '版本令牌校验任务',
      status: 'questioning',
      startedAt: now,
      endedAt: null,
      lastMessageTs: now + 1_000,
      bindingSource: 'manual',
      turns: [],
      plannedBlocks: [{ eventId: ev.eventId, startAt: ev.startAt, endAt: ev.endAt, calendarName: ev.calendarName }]
    }
    const sendSpy = vi.fn(() => ({ ok: true }))
    const service = new TriageQueueService({
      cache: db,
      settingsStore: {
        get: () => ({ llmProviders: [] }),
        getAgentSettings: () => ({ enabledAgents: { codex: true } }),
        getGithubAutomationConfig: () => ({ repoListeners: [] })
      } as never,
      getBoardRows: () => [row],
      getSessionDetail: async () => ({ state: null }),
      sendSessionMessage: sendSpy
    })

    // Simulate stale runVersion (client holds older updatedAt than DB)
    const res = await service.replyItem({
      tool: 'codex',
      sessionId: 'sess-ver-1',
      text: '确认继续',
      cwd: '/tmp/demo',
      lastMessageTs: now + 1_000,
      rowId: row.rowId,
      expectedVersion: {
        itemId: 'codex:sess-ver-1',
        eventId: ev.eventId,
        rowId: row.rowId,
        lastMessageTs: now + 1_000,
        runVersion: autoBefore.updatedAt - 5_000
      }
    })
    expect(res.ok).toBe(false)
    expect(res.code).toBe('STALE_VERSION')
    expect(sendSpy).not.toHaveBeenCalled()

    // Single-run approval capability probe returns honest supported=false for codex
    const queuedItem = service.listQueue().find((item) => item.itemId === 'codex:sess-ver-1')!
    expect(queuedItem).toBeDefined()
    const cap = await service.probeApprovalCapability(queuedItem)
    expect(cap.supported).toBe(false)
    const approvalRes = await service.submitSingleRunApproval({
      item: queuedItem,
      requestId: 'req-1',
      expectedVersion: {
        itemId: 'codex:sess-ver-1',
        eventId: ev.eventId,
        rowId: row.rowId,
        lastMessageTs: now + 1_000,
        runVersion: autoBefore.updatedAt
      },
      decision: 'allow_once',
      idempotencyKey: 'idem-svc-1'
    })
    expect(approvalRes).toMatchObject({ ok: false, code: 'CAPABILITY_UNSUPPORTED' })
    db.close()
  })
})
