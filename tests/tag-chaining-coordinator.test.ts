import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { TagChainingCoordinator } from '../src/main/services/tag-chaining-coordinator'
import { TaskDeliveryVerifier } from '../src/main/services/task-delivery-verifier'
import { confirmPlanRevision, proposePlanRevision } from '../src/main/services/tag-plan'
import { WorkTaskService } from '../src/main/services/work-task-service'
import type { FirstTurnOutcome } from '../src/main/services/agent-launcher-service'
import { setLanguagePreference } from '../src/shared/i18n'

const tempDirs: string[] = []

function createDb(): AppCacheDb {
  const dir = mkdtempSync(join(tmpdir(), 'calcode-chain-'))
  tempDirs.push(dir)
  return new AppCacheDb(join(dir, 'cache.sqlite'))
}

afterEach(() => {
  setLanguagePreference('system')
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('TagChainingCoordinator (managed chaining auto-advance)', () => {
  it('auto-advances an intermediate gate=auto step, unlocks downstream with allowEarlyStart, and logs an audit note in Tag chat', async () => {
    setLanguagePreference('zh-CN')
    const db = createDb()
    const now = new Date('2026-12-29T10:00:00+08:00').getTime()
    const tag = db.upsertTag({ name: 'demoso上线', projectId: null, handoffMode: 'managed' })
    const rev = proposePlanRevision(db, {
      tagId: tag.id,
      now,
      steps: [
        {
          title: '步骤 1：更新配置',
          criteria: '生成配置 diff',
          startAt: '2026-12-29T11:00:00+08:00',
          endAt: '2026-12-29T11:30:00+08:00',
          agentTool: 'codex',
          gate: 'auto',
          after: []
        },
        {
          title: '步骤 2：发布验收',
          criteria: '完成最终核对',
          startAt: '2026-12-29T11:40:00+08:00',
          endAt: '2026-12-29T12:10:00+08:00',
          agentTool: 'codex',
          gate: 'human',
          after: [1]
        }
      ]
    })

    const confirmed = confirmPlanRevision(
      db,
      { tagId: tag.id, planId: rev.id, action: 'launch' },
      'Work',
      now
    )
    expect(confirmed.eventIds).toHaveLength(2)
    const [step1Id, step2Id] = confirmed.eventIds

    // Simulate step 1 finishing cleanly and step 2 waiting on step 1
    db.updateCalendarAutomationRuntime(step1Id, { status: 'created', runState: 'ready', lastError: null })
    db.updateCalendarAutomationRuntime(step2Id, { status: 'queued', runState: 'queued', lastError: '等待前置' })

    const workTaskService = new WorkTaskService({ cache: db, now: () => now + 60_000 })
    const onChainAdvanced = vi.fn()
    const coordinator = new TagChainingCoordinator({
      cache: db,
      workTaskService,
      onChainAdvanced,
      now: () => now + 60_000
    })

    const step1 = db.getCalendarAutomation(step1Id)!
    const res = await coordinator.tryAutoAdvance(step1)
    expect(res).toEqual({
      advanced: true,
      reason: 'advanced',
      tagId: tag.id,
      unlockedEventIds: [step2Id]
    })

    const updated1 = db.getCalendarAutomation(step1Id)!
    expect(updated1.runState).toBe('completed')
    expect(updated1.closedReason).toBe('auto_chain_advance')

    const updated2 = db.getCalendarAutomation(step2Id)!
    expect(updated2.status).toBe('pending')
    expect(updated2.allowEarlyStart).toBe(true)
    expect(updated2.lastError).toBeNull()

    expect(onChainAdvanced).toHaveBeenCalledWith(tag.id, [step2Id])

    const tagHistory = db.listTaskChatMessages({ limit: 10, threadId: `tag:${tag.id}` })
    expect(tagHistory.some((m) => m.content.includes('[托管串联]') && m.content.includes('步骤 2：发布验收'))).toBe(true)

    // Final step (gate: human + last open task) must NOT auto-advance
    db.updateCalendarAutomationRuntime(step2Id, { status: 'created', runState: 'ready', lastError: null })
    const step2Res = await coordinator.tryAutoAdvance(db.getCalendarAutomation(step2Id)!)
    expect(step2Res.advanced).toBe(false)
    expect(step2Res.reason).toBe('human_gate')
    expect(db.getCalendarAutomation(step2Id)!.runState).toBe('ready')

    db.close()
  })

  it('respects step_review handoff mode and never auto-closes the final open task even if marked gate=auto', async () => {
    setLanguagePreference('zh-CN')
    const db = createDb()
    const now = new Date('2026-12-29T10:00:00+08:00').getTime()
    const tag = db.upsertTag({ name: '人工逐项核对', projectId: null, handoffMode: 'step_review' })
    const rev = proposePlanRevision(db, {
      tagId: tag.id,
      now,
      steps: [
        {
          title: '步骤 A',
          criteria: '输出报告',
          startAt: '2026-12-29T11:00:00+08:00',
          endAt: '2026-12-29T11:30:00+08:00',
          agentTool: 'codex',
          gate: 'auto',
          after: []
        },
        {
          title: '步骤 B',
          criteria: '收尾',
          startAt: '2026-12-29T11:40:00+08:00',
          endAt: '2026-12-29T12:10:00+08:00',
          agentTool: 'codex',
          gate: 'auto',
          after: [1]
        }
      ]
    })
    const confirmed = confirmPlanRevision(
      db,
      { tagId: tag.id, planId: rev.id, action: 'launch' },
      'Work',
      now
    )
    const [stepAId, stepBId] = confirmed.eventIds
    db.updateCalendarAutomationRuntime(stepAId, { status: 'created', runState: 'ready', lastError: null })

    const workTaskService = new WorkTaskService({ cache: db, now: () => now + 60_000 })
    const coordinator = new TagChainingCoordinator({ cache: db, workTaskService })

    // Blocked by step_review mode
    const res1 = await coordinator.tryAutoAdvance(db.getCalendarAutomation(stepAId)!)
    expect(res1.advanced).toBe(false)
    expect(res1.reason).toBe('step_review_mode')

    // Switch tag to managed, close step A manually, then test step B as final open task -> must stay ready
    db.updateTagGoalState(tag.id, { handoffMode: 'managed' })
    await workTaskService.completeSubtask({ eventId: stepAId, closedReason: 'manual_accept' })
    db.updateCalendarAutomationRuntime(stepBId, { status: 'created', runState: 'ready', lastError: null })

    const res2 = await coordinator.tryAutoAdvance(db.getCalendarAutomation(stepBId)!)
    expect(res2.advanced).toBe(false)
    expect(res2.reason).toBe('final_open_task')
    expect(db.getCalendarAutomation(stepBId)!.runState).toBe('ready')

    db.close()
  })

  it('triggers onAutomationReady only on automated turns in TaskDeliveryVerifier, never on manual_chat', async () => {
    setLanguagePreference('zh-CN')
    const db = createDb()
    const now = new Date('2026-12-29T10:00:00+08:00').getTime()
    const tag = db.upsertTag({ name: '自动串联验证', projectId: null, handoffMode: 'managed' })
    const rev = proposePlanRevision(db, {
      tagId: tag.id,
      now,
      steps: [
        {
          title: '自动步骤 1',
          criteria: '生成代码',
          startAt: '2026-12-29T11:00:00+08:00',
          endAt: '2026-12-29T11:30:00+08:00',
          agentTool: 'codex',
          gate: 'auto',
          after: []
        },
        {
          title: '人工收口 2',
          criteria: '人工核对',
          startAt: '2026-12-29T11:40:00+08:00',
          endAt: '2026-12-29T12:10:00+08:00',
          agentTool: 'codex',
          gate: 'human',
          after: [1]
        }
      ]
    })
    const { eventIds } = confirmPlanRevision(
      db,
      { tagId: tag.id, planId: rev.id, action: 'launch' },
      'Work',
      now
    )
    const [step1Id, step2Id] = eventIds
    db.updateCalendarAutomationRuntime(step1Id, { status: 'created', runState: 'running' })

    const workTaskService = new WorkTaskService({ cache: db, now: () => now + 60_000 })
    const onChainAdvanced = vi.fn()
    const coordinator = new TagChainingCoordinator({ cache: db, workTaskService, onChainAdvanced })
    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      onAutomationReady: async (auto) => {
        await coordinator.tryAutoAdvance(auto)
      }
    })

    // Manual chat turn settles to ready without triggering auto-advance
    await verifier.verifySubtaskAfterTurn(
      step1Id,
      { exitCode: 0, signal: null, stdoutTail: '', stderrTail: '', isTransientError: false },
      { origin: 'manual_chat' }
    )
    expect(onChainAdvanced).not.toHaveBeenCalled()
    expect(db.getCalendarAutomation(step1Id)!.runState).toBe('ready')

    // Automated turn settles to ready and triggers managed chaining auto-advance
    db.updateCalendarAutomationRuntime(step1Id, { runState: 'running' })
    await verifier.verifySubtaskAfterTurn(
      step1Id,
      { exitCode: 0, signal: null, stdoutTail: '', stderrTail: '', isTransientError: false },
      { origin: 'automation' }
    )
    expect(onChainAdvanced).toHaveBeenCalledWith(tag.id, [step2Id])
    expect(db.getCalendarAutomation(step1Id)!.runState).toBe('completed')
    expect(db.getCalendarAutomation(step2Id)!.allowEarlyStart).toBe(true)

    db.close()
  })

  it('end-to-end: Scheduler launches Step 1 -> Verifier + Coordinator auto-advance -> Scheduler immediately launches Step 2 early -> Step 2 stops in ready for human acceptance', async () => {
    setLanguagePreference('zh-CN')
    const db = createDb()
    const planNow = new Date('2026-12-29T10:00:00+08:00').getTime()
    // Clock is 11:02 (Step 1 is due at 11:00; Step 2 is NOT due until 11:40!)
    const runNow = new Date('2026-12-29T11:02:00+08:00').getTime()

    const tag = db.upsertTag({ name: '全链路托管串联测试', projectId: null, handoffMode: 'managed' })
    const rev = proposePlanRevision(db, {
      tagId: tag.id,
      now: planNow,
      steps: [
        {
          title: '步骤 1：自动执行生成报告',
          criteria: '输出验证报告',
          startAt: '2026-12-29T11:00:00+08:00',
          endAt: '2026-12-29T11:30:00+08:00',
          agentTool: 'codex',
          gate: 'auto',
          after: []
        },
        {
          title: '步骤 2：关键节点人工收口',
          criteria: '等待人工核对交付',
          startAt: '2026-12-29T11:40:00+08:00',
          endAt: '2026-12-29T12:10:00+08:00',
          agentTool: 'codex',
          gate: 'human',
          after: [1]
        }
      ]
    })
    const { eventIds } = confirmPlanRevision(
      db,
      { tagId: tag.id, planId: rev.id, action: 'launch' },
      'Work',
      planNow
    )
    const [step1Id, step2Id] = eventIds

    const launchedTitles: string[] = []
    let releaseStep1!: (outcome: FirstTurnOutcome) => void
    let releaseStep2!: (outcome: FirstTurnOutcome) => void
    let resolveStep2Persisted!: () => void
    const step2Persisted = new Promise<void>((r) => {
      resolveStep2Persisted = r
    })
    let resolveStep2Verified!: () => void
    const step2Verified = new Promise<void>((r) => {
      resolveStep2Verified = r
    })

    const workTaskService = new WorkTaskService({ cache: db, now: () => runNow })
    let schedulerRef: CalendarSessionScheduler | null = null
    const coordinator = new TagChainingCoordinator({
      cache: db,
      workTaskService,
      now: () => runNow,
      onChainAdvanced: () => {
        void schedulerRef?.tick()
      }
    })
    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      now: () => runNow,
      onAutomationReady: async (auto) => {
        await coordinator.tryAutoAdvance(auto)
      }
    })

    const scheduler = new CalendarSessionScheduler({
      cache: db,
      tagSharedBaseDir: join(tempDirs.at(-1)!, 'shared'),
      now: () => runNow,
      onAutomationUpdated: (automation) => {
        if (automation.eventId === step2Id && automation.createdSessionId === 'sess-chain-2') {
          resolveStep2Persisted()
        }
      },
      launchSession: async (input) => {
        launchedTitles.push(input.title)
        if (launchedTitles.length === 1) {
          return {
            ok: true,
            tool: 'codex',
            sessionId: 'sess-chain-1',
            firstTurnOutcome: new Promise<FirstTurnOutcome>((r) => {
              releaseStep1 = r
            })
          }
        }
        return {
          ok: true,
          tool: 'codex',
          sessionId: 'sess-chain-2',
          firstTurnOutcome: new Promise<FirstTurnOutcome>((r) => {
            releaseStep2 = r
          })
        }
      },
      onFirstTurnCompleted: (automation, outcome) => {
        void verifier.verifySubtaskAfterTurn(automation.eventId, outcome).then(() => {
          if (automation.eventId === step2Id) resolveStep2Verified()
        })
      }
    })
    schedulerRef = scheduler

    // Tick 1 at 11:02: Step 1 launches; Step 2 is queued waiting on Step 1
    await scheduler.tick()
    expect(launchedTitles).toHaveLength(1)
    expect(launchedTitles[0]).toContain('步骤 1：自动执行生成报告')
    expect(db.getCalendarAutomation(step1Id)!.createdSessionId).toBe('sess-chain-1')
    expect(db.getCalendarAutomation(step2Id)!.status).toBe('queued')

    // Step 1 finishes cleanly -> Verifier + Coordinator auto-complete Step 1 & immediately launch Step 2 at 11:02 (38m early!)
    releaseStep1({ exitCode: 0, signal: null, stdoutTail: '', stderrTail: '', isTransientError: false })
    await step2Persisted

    expect(launchedTitles).toHaveLength(2)
    expect(launchedTitles[1]).toContain('步骤 2：关键节点人工收口')
    expect(db.getCalendarAutomation(step1Id)!.runState).toBe('completed')
    expect(db.getCalendarAutomation(step1Id)!.closedReason).toBe('auto_chain_advance')
    expect(db.getCalendarAutomation(step2Id)!.createdSessionId).toBe('sess-chain-2')
    expect(db.getCalendarAutomation(step2Id)!.allowEarlyStart).toBe(true)

    // Step 2 finishes cleanly -> gate: human stops in `ready` waiting for human acceptance
    releaseStep2({ exitCode: 0, signal: null, stdoutTail: '', stderrTail: '', isTransientError: false })
    await step2Verified

    expect(db.getCalendarAutomation(step2Id)!.runState).toBe('ready')
    expect(db.getCalendarAutomation(step2Id)!.closedAt).toBeNull()

    const auditMsgs = db.listTaskChatMessages({ limit: 10, threadId: `tag:${tag.id}` })
    expect(auditMsgs).toHaveLength(1)
    expect(auditMsgs[0].content).toContain('[托管串联]')
    expect(auditMsgs[0].content).toContain('步骤 2：关键节点人工收口')

    scheduler.stop()
    db.close()
  })
})
