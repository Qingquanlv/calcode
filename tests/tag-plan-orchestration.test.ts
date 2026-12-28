import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { detectDependencyCycle } from '../src/shared/task-dependencies'
import { deriveTagRollupStatus } from '../src/shared/workbench'
import {
  confirmPlan,
  confirmPlanRevision,
  proposePlan,
  proposePlanRevision
} from '../src/main/services/tag-plan'
import { WorkTaskService } from '../src/main/services/work-task-service'

const NOW = Date.UTC(2026, 11, 28, 2, 40)
const at = (mins: number) => NOW + mins * 60_000

describe('Tasks 3-4: Tag goal orchestration, managed chaining guardrails & goal close', () => {
  let db: AppCacheDb
  let tagId: string

  beforeEach(() => {
    db = new AppCacheDb(':memory:')
    tagId = db.upsertTag({ name: '产品推广', projectId: null }).id
  })

  afterEach(() => db.close())

  it('detects dependency cycles and computes DAG depth accurately', () => {
    expect(detectDependencyCycle([{ after: [2] }, { after: [1] }]).hasCycle).toBe(true)
    expect(detectDependencyCycle([{ after: [1] }]).hasCycle).toBe(true)

    const chain5 = detectDependencyCycle([
      { after: [] },
      { after: [1] },
      { after: [2] },
      { after: [3] },
      { after: [4] }
    ])
    expect(chain5.hasCycle).toBe(false)
    expect(chain5.maxDepth).toBe(5)

    const diamond = detectDependencyCycle([
      { after: [] },
      { after: [1] },
      { after: [1] },
      { after: [2, 3] }
    ])
    expect(diamond).toEqual({ hasCycle: false, maxDepth: 3 })
  })

  it('derives single auto-bubbled rollup status for Tag parent rows by urgency priority', () => {
    const baseTag = db.getTag(tagId)!
    expect(deriveTagRollupStatus(baseTag, [], [])).toBe('idle')
    expect(
      deriveTagRollupStatus(
        { ...baseTag, orchestrationState: 'plan_pending' },
        [{ status: 'running', runState: 'running', closedAt: null }],
        []
      )
    ).toBe('plan_pending')
    expect(
      deriveTagRollupStatus(
        baseTag,
        [
          { status: 'running', runState: 'waiting_human', closedAt: null },
          { status: 'running', runState: 'running', closedAt: null }
        ],
        []
      )
    ).toBe('waiting_reply')
    expect(
      deriveTagRollupStatus(
        baseTag,
        [
          { status: 'launched', runState: 'completed', closedAt: NOW },
          { status: 'launched', runState: 'completed', closedAt: NOW }
        ],
        []
      )
    ).toBe('ready_to_close')
    expect(
      deriveTagRollupStatus(
        { ...baseTag, orchestrationState: 'closed', closedAt: NOW },
        [],
        []
      )
    ).toBe('closed')
  })

  it('enforces maxStepsPerDraft=10, DAG depth<=4, maxRevisions=5, discard zero-write, partial selection, and idempotent double-confirm', () => {
    // 1. >10 steps rejected
    const eleven = Array.from({ length: 11 }, (_, i) => ({
      title: `Step ${i + 1}`,
      criteria: 'Done',
      startAt: at(10 + i * 20),
      endAt: at(25 + i * 20),
      after: []
    }))
    expect(() => proposePlanRevision(db, { tagId, steps: eleven, now: NOW })).toThrow()

    // 2. Depth > 4 rejected
    const deep5 = Array.from({ length: 5 }, (_, i) => ({
      title: `Deep ${i + 1}`,
      criteria: 'Done',
      startAt: at(10 + i * 30),
      endAt: at(25 + i * 30),
      after: i === 0 ? [] : [i]
    }))
    expect(() => proposePlanRevision(db, { tagId, steps: deep5, now: NOW })).toThrow()

    // 3. Standalone task remains completely unaffected
    const standalone = db.createLocalCalendarEvent({
      title: '每日巡检',
      startAt: at(5),
      endAt: at(15)
    })

    // 4. Draft -> discard writes 0 new calendar events
    const d1 = proposePlanRevision(db, {
      tagId,
      summary: '首版拆解',
      steps: [
        { title: '调研', criteria: '输出文档', startAt: at(30), endAt: at(50), after: [], gate: 'auto' },
        { title: '草稿', criteria: '人工审阅', startAt: at(55), endAt: at(75), after: [1], gate: 'human' }
      ],
      now: NOW
    })
    expect(d1.revision).toBe(1)
    expect(d1.status).toBe('draft')
    const discarded = confirmPlanRevision(
      db,
      { tagId, planId: d1.id, action: 'discard' },
      'Work',
      NOW
    )
    expect(discarded).toEqual({ status: 'discarded', eventIds: [] })
    expect(db.getEffectiveCalendarEvents().map((e) => e.eventId)).toEqual([standalone.eventId])

    // 5. Revision 2 with partial selection + idempotent double confirm
    const d2 = proposePlanRevision(db, {
      tagId,
      summary: '二版拆解',
      steps: [
        { title: '示例仓库', criteria: 'README 就绪', startAt: at(30), endAt: at(60), after: [], gate: 'auto' },
        { title: '埋点口径', criteria: '文档就绪', startAt: at(30), endAt: at(55), after: [], gate: 'auto' },
        { title: '社区帖草稿', criteria: '待人拍板', startAt: at(65), endAt: at(90), after: [1], gate: 'human' }
      ],
      now: NOW
    })
    expect(d2.revision).toBe(2)

    const firstConfirm = confirmPlanRevision(
      db,
      { tagId, planId: d2.id, action: 'schedule', selectedStepIndices: [0, 2] },
      'Work',
      NOW
    )
    expect(firstConfirm.status).toBe('confirmed')
    expect(firstConfirm.eventIds).toHaveLength(2)

    // Double confirm same planId returns idempotently without duplicating events
    const secondConfirm = confirmPlanRevision(
      db,
      { tagId, planId: d2.id, action: 'schedule', selectedStepIndices: [0, 2] },
      'Work',
      NOW
    )
    expect(secondConfirm).toEqual({
      status: 'already_confirmed',
      eventIds: firstConfirm.eventIds
    })
    expect(db.listCalendarAutomationsForTag(tagId)).toHaveLength(2)

    // 6. Revisions 3, 4, 5 succeed; 6th exceeds maxRevisions=5
    for (let r = 3; r <= 5; r++) {
      const rev = proposePlanRevision(db, {
        tagId,
        steps: [{ title: `增补 ${r}`, criteria: '完成', startAt: at(120 + r * 20), endAt: at(135 + r * 20), after: [] }],
        now: NOW
      })
      expect(rev.revision).toBe(r)
    }
    expect(() =>
      proposePlanRevision(db, {
        tagId,
        steps: [{ title: '超限 6', criteria: '完成', startAt: at(300), endAt: at(320), after: [] }],
        now: NOW
      })
    ).toThrow()
  })

  it('blocks closing a tag goal with unfinished tasks and cleans only clean worktrees on close', async () => {
    const cleanRemoved: string[] = []
    const service = new WorkTaskService({
      cache: db,
      now: () => NOW,
      getWorktreeSummary: vi.fn(async (wtPath: string) => ({
        exists: true,
        branch: 'feat/test',
        headSha: 'abc1234',
        dirtyFiles: wtPath.includes('dirty') ? 2 : 0,
        aheadCount: 0,
        behindCount: 0
      })),
      removeWorktree: vi.fn(async (_repo: string, wtPath: string) => {
        cleanRemoved.push(wtPath)
        return { ok: true, branchDeleted: true }
      })
    })

    const proj = db.upsertProjectByPath('/tmp/demo-repo', 'demo')
    const goalTag = db.upsertTag({ name: '收口测试', projectId: proj.id })
    const t1 = service.createScheduledTask({
      title: '子任务 1',
      startAt: at(10),
      endAt: at(30),
      calendarName: 'Work',
      projectId: proj.id,
      tagId: goalTag.id,
      autoCreateSession: false
    })
    const t2 = service.createScheduledTask({
      title: '子任务 2',
      startAt: at(35),
      endAt: at(55),
      calendarName: 'Work',
      projectId: proj.id,
      tagId: goalTag.id,
      autoCreateSession: false
    })
    db.updateCalendarAutomationRuntime(t1.automation.eventId, { worktreePath: '/tmp/wt-clean' })
    db.updateCalendarAutomationRuntime(t2.automation.eventId, { worktreePath: '/tmp/wt-dirty' })

    // Still unfinished -> close rejected
    const blocked = await service.closeTagGoal({ tagId: goalTag.id, cleanCleanWorktrees: true })
    expect(blocked.ok).toBe(false)

    // Complete both subtasks -> preview & close
    db.updateCalendarAutomationRuntime(t1.automation.eventId, { runState: 'completed', closedAt: NOW })
    db.updateCalendarAutomationRuntime(t2.automation.eventId, { runState: 'completed', closedAt: NOW })

    const preview = await service.previewCloseTagGoal(goalTag.id)
    expect(preview.unfinishedTaskIds).toHaveLength(0)
    expect(preview.cleanWorktrees).toEqual(['/tmp/wt-clean'])
    expect(preview.dirtyWorktrees).toHaveLength(1)
    expect(preview.dirtyWorktrees[0].dirtyFiles).toBe(2)

    const closed = await service.closeTagGoal({ tagId: goalTag.id, cleanCleanWorktrees: true })
    expect(closed).toMatchObject({ ok: true, cleanedWorktrees: 1, preservedDirtyWorktrees: 1 })
    expect(cleanRemoved).toEqual(['/tmp/wt-clean'])
    expect(db.getTag(goalTag.id)).toMatchObject({ orchestrationState: 'closed', closedAt: NOW })
  })

  it('persists all enhanced Tag goal fields via upsertTag, validates unchecked prerequisites, persists gate tags, and enforces confirmPlan idempotencyKey', () => {
    const saved = db.upsertTag({
      name: '完整目标持久化',
      projectId: null,
      goal: '打通端到端目标编排',
      acceptanceCriteria: '全量 check 通过',
      constraintsText: '禁止自动 push',
      handoffMode: 'step_review',
      orchestrationState: 'active',
      maxActiveTasks: 8,
      maxRevisions: 4,
      budgetUsd: 12.5
    })
    const loaded = db.getTag(saved.id)!
    expect(loaded).toMatchObject({
      goal: '打通端到端目标编排',
      acceptanceCriteria: '全量 check 通过',
      constraintsText: '禁止自动 push',
      handoffMode: 'step_review',
      orchestrationState: 'active',
      maxActiveTasks: 8,
      maxRevisions: 4,
      budgetUsd: 12.5
    })

    // Unchecked prerequisite on selectedStepIndices throws cleanly and writes 0 events
    const rev = proposePlanRevision(db, {
      tagId: saved.id,
      steps: [
        { title: '前置步骤', criteria: 'OK', startAt: at(10), endAt: at(30), after: [], gate: 'auto' },
        { title: '后续步骤', criteria: 'OK', startAt: at(35), endAt: at(55), after: [1], gate: 'human' }
      ],
      now: NOW
    })
    expect(() =>
      confirmPlanRevision(
        db,
        { tagId: saved.id, planId: rev.id, action: 'schedule', selectedStepIndices: [1] },
        'Work',
        NOW
      )
    ).toThrow()
    expect(db.listCalendarAutomationsForTag(saved.id)).toHaveLength(0)

    // Confirming via confirmPlan with idempotencyKey persists gate tag and is idempotent on repeat
    const draftRes = proposePlan(
      db,
      saved.id,
      [
        { title: '低风险步骤', criteria: 'OK', startAt: at(10), endAt: at(30), after: [], gate: 'auto' },
        { title: '关键节点', criteria: '人工核对', startAt: at(35), endAt: at(55), after: [1], gate: 'human' }
      ],
      NOW
    )
    const draftId = draftRes.result.draft
    const ids1 = confirmPlan(
      db,
      {
        tagId: saved.id,
        id: draftId,
        action: 'schedule',
        selectedStepIndices: [0, 1],
        idempotencyKey: 'idem-plan-1'
      },
      'Work',
      NOW
    )
    expect(ids1).toHaveLength(2)
    const events = db.getEffectiveCalendarEvents()
    expect(events.some((e) => e.notes?.includes('[托管串联·主会话自动放行]'))).toBe(true)
    expect(events.some((e) => e.notes?.includes('[关键节点·需人工确认]'))).toBe(true)

    const ids2 = confirmPlan(
      db,
      {
        tagId: saved.id,
        id: draftId,
        action: 'schedule',
        selectedStepIndices: [0, 1],
        idempotencyKey: 'idem-plan-1'
      },
      'Work',
      NOW
    )
    expect(ids2).toEqual(ids1)
    expect(db.listCalendarAutomationsForTag(saved.id)).toHaveLength(2)
  })
})
