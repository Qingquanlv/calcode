import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { createGitWorktree } from '../src/main/services/project-git-service'
import { TaskDeliveryVerifier } from '../src/main/services/task-delivery-verifier'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { partitionExecutionQueue } from '../src/renderer/src/utils/automation-events'
import type { GithubAutomationExecutionItem } from '../src/shared/types'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createTempRepo(): string {
  const repoDir = makeTempDir('calcode-wt-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'README.md'), '# init\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
  return repoDir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('WorkTaskService lifecycle, Worktree cleanup & parent status aggregation', () => {
  it('creates task + subtask in pendingOps, aggregates parent status across multiple subtasks, and cleans clean Worktree while preserving dirty Worktree', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-wt-root-')
    const project = db.upsertProjectByPath(repoDir, 'demo-app')
    db.updateProjectWorkflow(project.id, {
      preRunPrompt: 'Run vitest before finishing.',
      deliveryMode: 'push'
    })

    const nowMs = 1_766_300_000_000
    const service = new WorkTaskService({ cache: db, now: () => nowMs })

    // 1. Create Tag + first immediate scheduled task
    const tag = db.upsertTag({ name: '重构鉴权模块', projectId: project.id })
    const first = service.createScheduledTask({
      title: '后端 Token 刷新',
      tagId: tag.id,
      projectId: project.id,
      priority: 'P0',
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate',
      durationMin: 45
    })
    expect(first.automation.tagId).toBe(tag.id)
    expect(first.automation.preRunPrompt).toBe('Run vitest before finishing.')
    expect(first.automation.deliveryMode).toBe('push')
    expect(first.automation.launchMode).toBe('immediate')
    expect(db.getLocalCalendarCache().pendingOps).toHaveLength(1)

    // 2. Add second scheduled task under the same Tag
    const second = service.createScheduledTask({
      tagId: tag.id,
      title: '前端重试拦截器',
      projectId: project.id,
      priority: 'P1',
      agentTool: 'claude-code',
      autoCreateSession: true,
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate'
    })

    // Simulate real Worktrees created for both subtasks
    const wt1 = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo-app',
      taskTitle: 'sub-1',
      baseBranch: 'main',
      worktreesRoot: wtRoot,
      now: nowMs
    })
    const wt2 = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo-app',
      taskTitle: 'sub-2',
      baseBranch: 'main',
      worktreesRoot: wtRoot,
      now: nowMs + 60_000
    })

    db.updateCalendarAutomationRuntime(first.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'sess-1',
      worktreePath: wt1.worktreePath,
      worktreeBranch: wt1.branchName
    })
    db.updateCalendarAutomationRuntime(second.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'sess-2',
      worktreePath: wt2.worktreePath,
      worktreeBranch: wt2.branchName
    })

    // 3. Complete task 1 (clean worktree -> auto-removed)
    const done1 = await service.completeSubtask({
      eventId: first.event.eventId,
      closedReason: 'pr_merged',
      autoCleanIfClean: true
    })
    expect(done1.ok).toBe(true)
    expect(done1.worktreeCleaned).toBe(true)
    expect(existsSync(wt1.worktreePath)).toBe(false)
    expect(db.getCalendarAutomation(first.event.eventId)?.runState).toBe('completed')

    // 4. Dirty worktree on task 2 -> preserved with warning
    writeFileSync(join(wt2.worktreePath, 'uncommitted.txt'), 'wip\n', 'utf8')
    const done2 = await service.completeSubtask({
      eventId: second.event.eventId,
      closedReason: 'pr_merged',
      autoCleanIfClean: true
    })
    expect(done2.ok).toBe(true)
    expect(done2.worktreeCleaned).toBe(false)
    expect(done2.worktreePreservedReason).toContain('1')
    expect(existsSync(wt2.worktreePath)).toBe(true)
    expect(db.getCalendarAutomation(second.event.eventId)).toMatchObject({
      runState: 'completed',
      closedReason: 'pr_merged',
      closedAt: nowMs
    })
    db.close()
  })

  it('falls back to a fresh continuation session in the same Worktree when direct resume fails, and refuses to resurrect closed subtasks', async () => {
    const db = new AppCacheDb(':memory:')
    const wtDir = makeTempDir('calcode-attach-wt-')
    const sendSessionMessage = vi.fn(() => ({
      ok: false,
      error: '该会话由 AGY Client 创建，无法通过 CLI 直接续写'
    }))
    const launchSession = vi.fn(async () => ({
      tool: 'agy' as const,
      sessionId: 'agy-continuation-2'
    }))
    const service = new WorkTaskService({
      cache: db,
      sendSessionMessage,
      launchSession
    })

    const created = service.createScheduledTask({
      title: 'UI 交互改造',
      agentTool: 'agy',
      autoCreateSession: true,
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'waiting_human',
      createdSessionId: 'agy-desktop-1',
      worktreePath: wtDir,
      worktreeBranch: 'calcode/ui-fix',
      prUrl: 'https://github.com/org/repo/pull/42'
    })

    // Direct resume fails -> spawns fresh continuation session in the SAME Worktree
    const attached = await service.attachToSubtask(created.event.eventId, '请把按钮间距调大 4px')
    expect(attached).toMatchObject({
      ok: true,
      mode: 'new_session_same_worktree',
      sessionId: 'agy-continuation-2'
    })
    expect(launchSession).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'agy',
        cwd: wtDir,
        prompt: expect.stringContaining('https://github.com/org/repo/pull/42')
      })
    )
    expect(db.getCalendarAutomation(created.event.eventId)?.createdSessionId).toBe('agy-continuation-2')

    // Once completed / PR merged, never resurrect
    await service.completeSubtask({ eventId: created.event.eventId, closedReason: 'pr_merged' })
    const rejected = await service.attachToSubtask(created.event.eventId, '再来一个需求')
    expect(rejected).toMatchObject({ ok: false, code: 'SUBTASK_CLOSED' })
    db.close()
  })

  it('rejects attachToSubtask with SESSION_MISMATCH when expectedTool/expectedSessionId do not match or no automation session exists (#40)', async () => {
    const db = new AppCacheDb(':memory:')
    const sendSessionMessage = vi.fn(() => ({ ok: true }))
    const service = new WorkTaskService({ cache: db, sendSessionMessage })

    // Case 1: automation owns Codex A, caller is viewing replaced/additional OpenCode B
    const withAuto = service.createScheduledTask({
      title: '更换绑定测试',
      agentTool: 'codex',
      autoCreateSession: true,
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(withAuto.event.eventId, {
      status: 'created',
      runState: 'ready',
      createdSessionId: 'codex-A'
    })

    const mismatch = await service.attachToSubtask(withAuto.event.eventId, '发给 B 的消息', {
      expectedTool: 'opencode',
      expectedSessionId: 'opencode-B'
    })
    expect(mismatch).toMatchObject({ ok: false, code: 'SESSION_MISMATCH' })
    expect(sendSessionMessage).not.toHaveBeenCalled()

    // Matching tool + sessionId succeeds and routes to Codex A
    const matched = await service.attachToSubtask(withAuto.event.eventId, '发给 A 的消息', {
      expectedTool: 'codex',
      expectedSessionId: 'codex-A'
    })
    expect(matched).toMatchObject({
      ok: true,
      mode: 'resumed',
      tool: 'codex',
      sessionId: 'codex-A'
    })
    expect(sendSessionMessage).toHaveBeenCalledTimes(1)
    expect(sendSessionMessage).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'codex', sessionId: 'codex-A', text: '发给 A 的消息' })
    )

    // Case 2: local-project event without auto-created session, manually bound to OpenCode B
    const manualOnly = service.createScheduledTask({
      title: '手动绑定测试',
      notes: '原始日程备注',
      autoCreateSession: false,
      launchMode: 'immediate'
    })
    const noAutoSession = await service.attachToSubtask(manualOnly.event.eventId, '绝不写入备注', {
      expectedTool: 'opencode',
      expectedSessionId: 'opencode-B'
    })
    expect(noAutoSession).toMatchObject({ ok: false, code: 'SESSION_MISMATCH' })
    const ev = db.getEffectiveCalendarEvents().find((item) => item.eventId === manualOnly.event.eventId)
    expect(ev?.notes).toBe('原始日程备注')
    db.close()
  })

  it('forwards attachedImages on attachToSubtask resume and never falls back to a text-only continuation session when image send fails', async () => {
    const db = new AppCacheDb(':memory:')
    const wtDir = makeTempDir('calcode-attach-img-wt-')
    const sampleImage = {
      id: 'img-sub-1',
      name: 'ui-bug.png',
      mimeType: 'image/png' as const,
      sizeBytes: 1024,
      width: 320,
      height: 240,
      storageName: 'img-sub-1.png'
    }
    const sendSessionMessage = vi
      .fn()
      .mockReturnValueOnce({ ok: true })
      .mockReturnValueOnce({ ok: false, error: '附带的图片文件已丢失或无效，请移除后重试' })
    const launchSession = vi.fn(async () => ({
      tool: 'codex' as const,
      sessionId: 'codex-should-not-spawn'
    }))
    const service = new WorkTaskService({
      cache: db,
      sendSessionMessage,
      launchSession
    })

    const created = service.createScheduledTask({
      title: '子任务图片续聊',
      agentTool: 'codex',
      autoCreateSession: true,
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'waiting_human',
      createdSessionId: 'codex-img-1',
      worktreePath: wtDir
    })

    // Image-only follow-up succeeds and forwards attachedImages
    const okRes = await service.attachToSubtask(created.event.eventId, '   ', {
      expectedTool: 'codex',
      expectedSessionId: 'codex-img-1',
      attachedImages: [sampleImage]
    })
    expect(okRes).toMatchObject({ ok: true, mode: 'resumed', sessionId: 'codex-img-1' })
    expect(sendSessionMessage).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        tool: 'codex',
        sessionId: 'codex-img-1',
        text: '请查看我附上的图片并回复。',
        attachedImages: [sampleImage]
      })
    )

    // When image send fails, fail fast instead of falling back to launchSession (which would drop images)
    const failRes = await service.attachToSubtask(created.event.eventId, '看图修复', {
      expectedTool: 'codex',
      expectedSessionId: 'codex-img-1',
      attachedImages: [sampleImage]
    })
    expect(failRes).toEqual({
      ok: false,
      code: 'SEND_FAILED',
      error: '附带的图片文件已丢失或无效，请移除后重试'
    })
    expect(launchSession).not.toHaveBeenCalled()
    db.close()
  })
})

describe('Unified Scheduler: P0>P1>P2 FIFO, Worktree parallelism, immediate non-missed & restart recovery', () => {
  it('dequeues P0 before P1 before P2 (FIFO within same priority) and runs same-repo isolated Worktrees in parallel', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = makeTempDir('calcode-sched-repo-')
    const project = db.upsertProjectByPath(repoDir, 'monorepo')
    const baseTime = 1_766_300_000_000
    db.saveGithubAutomationConfig({ maxGlobalRunning: 2, maxPerRepoRunning: 1 })

    const service = new WorkTaskService({ cache: db, now: () => baseTime })
    const p2 = service.createScheduledTask({
      title: 'Low P2',
      projectId: project.id,
      priority: 'P2',
      agentTool: 'codex',
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate',
      startAt: baseTime,
      endAt: baseTime + 3600_000
    })
    const p1Early = service.createScheduledTask({
      title: 'P1 Early',
      projectId: project.id,
      priority: 'P1',
      agentTool: 'codex',
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate',
      startAt: baseTime + 1_000,
      endAt: baseTime + 3601_000
    })
    const p0 = service.createScheduledTask({
      title: 'Urgent P0',
      projectId: project.id,
      priority: 'P0',
      agentTool: 'codex',
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate',
      startAt: baseTime + 5_000,
      endAt: baseTime + 3605_000
    })

    const launchedOrder: string[] = []
    let releaseFirstBatch!: () => void
    const firstTurnDone = new Promise<void>((r) => { releaseFirstBatch = r })

    const scheduler = new CalendarSessionScheduler({
      cache: db,
      now: () => baseTime + 30 * 60_000, // 30 minutes later (> 15m grace window!): immediate must NOT miss!
      createWorktree: vi.fn(async (input) => ({
        worktreePath: join(repoDir, '.wt', input.taskTitle.replace(/\s+/g, '-')),
        branchName: `calcode/${input.taskTitle.replace(/\s+/g, '-').toLowerCase()}`
      })),
      launchSession: vi.fn(async (input) => {
        launchedOrder.push(input.title)
        return { tool: 'codex' as const, sessionId: `sess-${launchedOrder.length}`, firstTurnDone }
      })
    })

    await scheduler.tick()
    // Both P0 and P1 Early run IN PARALLEL in the same repo because they use isolated Worktrees!
    expect(launchedOrder).toHaveLength(2)
    expect(launchedOrder[0]).toContain('Urgent P0')
    expect(launchedOrder[1]).toContain('P1 Early')
    // P2 waits in queue (never marked missed!)
    expect(db.getCalendarAutomation(p2.event.eventId)?.status).toBe('queued')
    // P0 calendar block start time was aligned to actual launch time (+30m)
    const alignedP0 = db.getEffectiveCalendarEvents().find((e) => e.eventId === p0.event.eventId)
    expect(alignedP0?.startAt).toBe(baseTime + 30 * 60_000)

    // Release slots -> P2 launches next
    releaseFirstBatch()
    await firstTurnDone
    await scheduler.tick()
    expect(launchedOrder).toHaveLength(3)
    expect(launchedOrder[2]).toContain('Low P2')
    expect(db.getCalendarAutomation(p1Early.event.eventId)?.status).toBe('created')
    db.close()
  })

  it('returns actively running sessions with createdSessionId on restart recovery and sends recovery follow-up', async () => {
    const dir = makeTempDir('calcode-restart-')
    const dbPath = join(dir, 'cache.sqlite')
    let db = new AppCacheDb(dbPath)
    const service1 = new WorkTaskService({ cache: db })
    const runningWithSession = service1.createScheduledTask({
      title: 'In-flight with session',
      agentTool: 'codex',
      launchMode: 'immediate'
    })
    const runningWithoutSession = service1.createScheduledTask({
      title: 'In-flight without session',
      agentTool: 'codex',
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(runningWithSession.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'codex-live-99'
    })
    db.updateCalendarAutomationRuntime(runningWithoutSession.event.eventId, {
      status: 'running',
      runState: 'running'
    })
    db.close()

    // Simulate process restart
    db = new AppCacheDb(dbPath)
    const { recoveredRunningSessions } = db.recoverInterruptedAutomations()
    expect(recoveredRunningSessions.map((s) => s.eventId)).toEqual([runningWithSession.event.eventId])
    expect(db.getCalendarAutomation(runningWithoutSession.event.eventId)?.status).toBe('interrupted')

    const sendSessionMessage = vi.fn(() => ({ ok: true }))
    const service2 = new WorkTaskService({ cache: db, sendSessionMessage })
    const count = await service2.recoverRunningSessions(recoveredRunningSessions)
    expect(count).toBe(1)
    expect(sendSessionMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'codex',
        sessionId: 'codex-live-99',
        text: expect.stringContaining('git status')
      })
    )
    db.close()
  })
})

describe('Issue #44: unified completion guard and stop-before-complete consistency', () => {
  function toExecutionItem(db: AppCacheDb, eventId: string): GithubAutomationExecutionItem {
    const ev = db.getEffectiveCalendarEvents().find((e) => e.eventId === eventId)!
    const auto = db.getCalendarAutomation(eventId)!
    return {
      eventId,
      title: ev.title,
      projectName: auto.projectName,
      projectPath: auto.projectPath,
      tagId: auto.tagId ?? null,
      tagName: auto.tagName ?? null,
      startAt: ev.startAt,
      endAt: ev.endAt,
      automation: auto,
      sourceTriggerEventId: null,
      sourceUrl: null,
      sourceProvider: null,
      sourceKind: null
    }
  }

  it('blocks completion on both clean and dirty isolated Worktrees while Turn 1 is still answering, preserving task status, stop eligibility, and running slot', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-i44-wt-')
    const project = db.upsertProjectByPath(repoDir, 'demo-i44')
    const baseTime = 1_766_400_000_000

    let resolveTurn1!: (outcome: {
      exitCode: number | null
      signal: NodeJS.Signals | null
      stdoutTail: string
      stderrTail: string
      isTransientError: boolean
    }) => void
    const firstTurnOutcome = new Promise<{
      exitCode: number | null
      signal: NodeJS.Signals | null
      stdoutTail: string
      stderrTail: string
      isTransientError: boolean
    }>((resolve) => {
      resolveTurn1 = resolve
    })

    const cancelSessionMessage = vi.fn(() => ({ ok: false }))
    const cancelLaunchSession = vi.fn(() => {
      resolveTurn1({
        exitCode: null,
        signal: 'SIGTERM',
        stdoutTail: '',
        stderrTail: '',
        isTransientError: false
      })
      return { ok: true }
    })

    let schedulerRef!: CalendarSessionScheduler
    const workTaskService = new WorkTaskService({
      cache: db,
      now: () => baseTime,
      cancelSessionMessage,
      cancelLaunchSession,
      isSessionBusy: (tool, id) => schedulerRef.isStartingSession(tool, id),
      waitForSessionIdle: (tool, id, timeoutMs) =>
        schedulerRef.waitForStartingSession(tool, id, timeoutMs)
    })
    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService
    })
    let verification: ReturnType<typeof verifier.verifySubtaskAfterTurn> | undefined
    schedulerRef = new CalendarSessionScheduler({
      cache: db,
      now: () => baseTime,
      createWorktree: (input) => createGitWorktree({ ...input, worktreesRoot: wtRoot }),
      launchSession: vi.fn(async () => ({
        tool: 'codex' as const,
        sessionId: 'codex-turn1-live',
        firstTurnOutcome
      })),
      onFirstTurnCompleted: (auto, outcome) => {
        verification = verifier.verifySubtaskAfterTurn(auto.eventId, outcome)
      }
    })

    const created = workTaskService.createScheduledTask({
      title: 'Turn 1 Active Subtask',
      projectId: project.id,
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate',
      startAt: baseTime,
      endAt: baseTime + 3_600_000
    })

    await schedulerRef.tick()

    const activeAuto = db.getCalendarAutomation(created.event.eventId)!
    expect(activeAuto.status).toBe('created')
    expect(activeAuto.runState).toBe('running')
    expect(activeAuto.createdSessionId).toBe('codex-turn1-live')
    expect(activeAuto.worktreePath).toBeTruthy()
    expect(schedulerRef.backgroundRunningCount).toBe(1)
    expect(schedulerRef.isStartingSession('codex', 'codex-turn1-live')).toBe(true)

    // 1) Clean Worktree path (Delivery bar 「收口完成」 -> autoCleanIfClean: true) MUST be blocked!
    const cleanAttempt = await workTaskService.completeSubtask({
      eventId: created.event.eventId,
      closedReason: 'manual_accept',
      autoCleanIfClean: true
    })
    expect(cleanAttempt.ok).toBe(false)
    expect(cleanAttempt.error).toContain('会话仍在运行')
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'running',
      closedAt: null
    })
    expect(schedulerRef.backgroundRunningCount).toBe(1)
    expect(schedulerRef.isStartingSession('codex', 'codex-turn1-live')).toBe(true)
    expect(cancelLaunchSession).toHaveBeenCalledTimes(0)
    expect(cancelSessionMessage).toHaveBeenCalledTimes(0)
    expect(existsSync(activeAuto.worktreePath!)).toBe(true)
    expect(partitionExecutionQueue([toExecutionItem(db, created.event.eventId)], baseTime).active).toHaveLength(1)

    // 2) Dirty Worktree path (Delivery bar 「保留目录并标记完成」 -> autoCleanIfClean: false) MUST be blocked identically!
    writeFileSync(join(activeAuto.worktreePath!, 'wip.txt'), 'uncommitted change\n', 'utf8')
    const deliveryWhileRunning = await verifier.inspectDelivery(created.event.eventId)
    expect(deliveryWhileRunning?.worktree?.dirtyFiles).toBe(1)
    expect(deliveryWhileRunning?.isRunning).toBe(true)

    const dirtyAttempt = await workTaskService.completeSubtask({
      eventId: created.event.eventId,
      closedReason: 'manual_accept',
      autoCleanIfClean: false
    })
    expect(dirtyAttempt.ok).toBe(false)
    expect(dirtyAttempt.error).toBe(cleanAttempt.error)
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'running',
      closedAt: null
    })
    expect(schedulerRef.backgroundRunningCount).toBe(1)
    expect(schedulerRef.isStartingSession('codex', 'codex-turn1-live')).toBe(true)
    expect(cancelLaunchSession).toHaveBeenCalledTimes(0)
    expect(cancelSessionMessage).toHaveBeenCalledTimes(0)

    // 3) After Turn 1 finishes naturally, slot is released and dirty completion succeeds while preserving directory
    resolveTurn1({
      exitCode: 0,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
      isTransientError: false
    })
    await schedulerRef.waitForStartingSession('codex', 'codex-turn1-live')
    // Await the scheduler's verification before closing the database, without starting a second one.
    expect(verification).toBeDefined()
    await verification

    expect(schedulerRef.backgroundRunningCount).toBe(0)
    expect(schedulerRef.isStartingSession('codex', 'codex-turn1-live')).toBe(false)
    const doneAfterFinish = await workTaskService.completeSubtask({
      eventId: created.event.eventId,
      closedReason: 'manual_accept',
      autoCleanIfClean: false
    })
    expect(doneAfterFinish.ok).toBe(true)
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'completed',
      closedReason: 'manual_accept'
    })
    expect(existsSync(activeAuto.worktreePath!)).toBe(true)
    expect(partitionExecutionQueue([toExecutionItem(db, created.event.eventId)], baseTime).active).toHaveLength(0)
    db.close()
  })

  it('waits for cancellation and running-slot release BEFORE switching parent/subtask state on stop-before-complete and refuses to complete if stop fails', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-i44-stop-')
    const project = db.upsertProjectByPath(repoDir, 'demo-stop-order')
    const baseTime = 1_766_400_000_000

    let resolveTurn1!: (outcome: {
      exitCode: number | null
      signal: NodeJS.Signals | null
      stdoutTail: string
      stderrTail: string
      isTransientError: boolean
    }) => void
    const firstTurnOutcome = new Promise<{
      exitCode: number | null
      signal: NodeJS.Signals | null
      stdoutTail: string
      stderrTail: string
      isTransientError: boolean
    }>((resolve) => {
      resolveTurn1 = resolve
    })

    const timeline: string[] = []
    let allowCancel = false
    const cancelLaunchSession = vi.fn(() => {
      timeline.push('cancelLaunchSession')
      if (!allowCancel) return { ok: false }
      setTimeout(() => {
        timeline.push('processExited')
        resolveTurn1({
          exitCode: null,
          signal: 'SIGTERM',
          stdoutTail: '',
          stderrTail: '',
          isTransientError: false
        })
      }, 20)
      return { ok: true }
    })

    let schedulerRef!: CalendarSessionScheduler
    const workTaskService = new WorkTaskService({
      cache: db,
      now: () => baseTime,
      cancelLaunchSession,
      isSessionBusy: (tool, id) => schedulerRef.isStartingSession(tool, id),
      waitForSessionIdle: (tool, id, timeoutMs) =>
        schedulerRef.waitForStartingSession(tool, id, timeoutMs),
      onAutomationUpdated: (auto) => {
        if (auto.runState === 'completed') timeline.push('subtaskCompleted')
      }
    })
    schedulerRef = new CalendarSessionScheduler({
      cache: db,
      now: () => baseTime,
      createWorktree: (input) => createGitWorktree({ ...input, worktreesRoot: wtRoot }),
      launchSession: vi.fn(async () => ({
        tool: 'codex' as const,
        sessionId: 'codex-stop-order-1',
        firstTurnOutcome
      }))
    })

    const created = workTaskService.createScheduledTask({
      title: 'Stop Before Complete Task',
      projectId: project.id,
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate',
      startAt: baseTime,
      endAt: baseTime + 3_600_000
    })

    await schedulerRef.tick()
    expect(schedulerRef.backgroundRunningCount).toBe(1)

    // 1) If stopping fails, task MUST remain in running state and slot stays occupied
    const failedStopComplete = await workTaskService.completeSubtask({
      eventId: created.event.eventId,
      closedReason: 'manual_accept',
      autoCleanIfClean: true,
      stopBeforeComplete: true
    })
    expect(failedStopComplete.ok).toBe(false)
    expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('running')
    expect(schedulerRef.backgroundRunningCount).toBe(1)

    // 2) When cancel succeeds, state transition MUST happen strictly AFTER process exit & slot release
    timeline.length = 0
    allowCancel = true
    const okComplete = await workTaskService.completeSubtask({
      eventId: created.event.eventId,
      closedReason: 'manual_accept',
      autoCleanIfClean: true,
      stopBeforeComplete: true
    })
    expect(okComplete.ok).toBe(true)
    expect(okComplete.worktreeCleaned).toBe(true)
    expect(timeline).toEqual(['cancelLaunchSession', 'processExited', 'subtaskCompleted'])
    expect(cancelLaunchSession).toHaveBeenCalledTimes(2)
    expect(schedulerRef.backgroundRunningCount).toBe(0)
    expect(schedulerRef.isStartingSession('codex', 'codex-stop-order-1')).toBe(false)
    expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('completed')
    expect(partitionExecutionQueue([toExecutionItem(db, created.event.eventId)], baseTime).active).toHaveLength(0)
    db.close()
  })

  it('blocks manual completion when session runtime state reports answering even if automation runState is idle', async () => {
    const db = new AppCacheDb(':memory:')
    const service = new WorkTaskService({
      cache: db,
      getSessionRuntimeState: async () => ({
        tool: 'codex',
        sessionId: 'codex-ext-1',
        title: 'External Answering Task',
        status: 'answering',
        startedAt: 1000,
        endedAt: null,
        lastMessageTs: 2000,
        turns: []
      })
    })

    const created = service.createScheduledTask({
      title: 'External Answering Task',
      agentTool: 'codex',
      autoCreateSession: true,
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'ready',
      createdSessionId: 'codex-ext-1'
    })

    const res = await service.completeSubtask({
      eventId: created.event.eventId,
      closedReason: 'manual_accept',
      autoCleanIfClean: false
    })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('会话仍在运行')
    expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('ready')
    expect(db.getCalendarAutomation(created.event.eventId)?.closedAt).toBeNull()
    db.close()
  })

  it('blocks pr_merged completion while session runtime state reports answering even without a tracked busy process', async () => {
    const db = new AppCacheDb(':memory:')
    let sessionStatus: 'answering' | 'answered' = 'answering'
    const service = new WorkTaskService({
      cache: db,
      isSessionBusy: () => false,
      getSessionRuntimeState: async () => ({
        tool: 'codex',
        sessionId: 'codex-ext-merged-1',
        title: 'External Answering PR Merged Task',
        status: sessionStatus,
        startedAt: 1000,
        endedAt: sessionStatus === 'answered' ? 3000 : null,
        lastMessageTs: 2000,
        turns: []
      })
    })

    const created = service.createScheduledTask({
      title: 'External Answering PR Merged Task',
      agentTool: 'codex',
      autoCreateSession: true,
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'ready',
      createdSessionId: 'codex-ext-merged-1'
    })

    const blocked = await service.completeSubtask({
      eventId: created.event.eventId,
      closedReason: 'pr_merged',
      autoCleanIfClean: true
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.error).toContain('会话仍在运行')
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'ready',
      closedAt: null
    })

    sessionStatus = 'answered'
    const completed = await service.completeSubtask({
      eventId: created.event.eventId,
      closedReason: 'pr_merged',
      autoCleanIfClean: true
    })
    expect(completed.ok).toBe(true)
    expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('completed')
    db.close()
  })

  it('does not report stop success while an untracked answering session is still running', async () => {
    const db = new AppCacheDb(':memory:')
    let sessionStatus: 'answering' | 'answered' = 'answering'
    const cancelSessionMessage = vi.fn(() => ({ ok: false }))
    const cancelLaunchSession = vi.fn(() => ({ ok: false }))
    const service = new WorkTaskService({
      cache: db,
      isSessionBusy: () => false,
      cancelSessionMessage,
      cancelLaunchSession,
      waitForSessionIdle: async () => true,
      getSessionRuntimeState: async () => ({
        tool: 'codex',
        sessionId: 'codex-ext-stop-1',
        title: 'External Answering Stop Task',
        status: sessionStatus,
        startedAt: 1000,
        endedAt: sessionStatus === 'answered' ? 3000 : null,
        lastMessageTs: 2000,
        turns: []
      })
    })

    const created = service.createScheduledTask({
      title: 'External Answering Stop Task',
      agentTool: 'codex',
      autoCreateSession: true,
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'ready',
      createdSessionId: 'codex-ext-stop-1'
    })

    const failedStop = await service.stopSubtask(created.event.eventId, 'manual_stop')
    expect(failedStop).toMatchObject({
      ok: false,
      state: 'stopping',
      cancelRequested: false,
      confirmed: false
    })
    expect(failedStop.error).toContain('未能停止')
    expect(cancelSessionMessage).toHaveBeenCalledTimes(1)
    expect(cancelLaunchSession).toHaveBeenCalledTimes(1)
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'stopping',
      closedAt: null
    })

    sessionStatus = 'answered'
    const retriedStop = await service.stopSubtask(created.event.eventId, 'manual_stop')
    expect(retriedStop).toMatchObject({
      ok: true,
      state: 'cancelled',
      cancelRequested: false,
      confirmed: true
    })
    expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('cancelled')
    expect(db.getCalendarAutomation(created.event.eventId)?.closedAt).not.toBeNull()
    db.close()
  })

  it('stopSubtask waits for running session termination and slot release before marking cancelled', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-i44-stop-sub-')
    const project = db.upsertProjectByPath(repoDir, 'demo-stop-sub')
    const baseTime = 1_766_400_000_000

    let resolveTurn1!: (outcome: {
      exitCode: number | null
      signal: NodeJS.Signals | null
      stdoutTail: string
      stderrTail: string
      isTransientError: boolean
    }) => void
    const firstTurnOutcome = new Promise<{
      exitCode: number | null
      signal: NodeJS.Signals | null
      stdoutTail: string
      stderrTail: string
      isTransientError: boolean
    }>((resolve) => {
      resolveTurn1 = resolve
    })

    const timeline: string[] = []
    const cancelLaunchSession = vi.fn(() => {
      timeline.push('cancelLaunchSession')
      setTimeout(() => {
        timeline.push('processExited')
        resolveTurn1({
          exitCode: null,
          signal: 'SIGTERM',
          stdoutTail: '',
          stderrTail: '',
          isTransientError: false
        })
      }, 20)
      return { ok: true }
    })

    let schedulerRef!: CalendarSessionScheduler
    const service = new WorkTaskService({
      cache: db,
      now: () => baseTime,
      cancelLaunchSession,
      isSessionBusy: (tool, id) => schedulerRef.isStartingSession(tool, id),
      waitForSessionIdle: (tool, id, timeoutMs) =>
        schedulerRef.waitForStartingSession(tool, id, timeoutMs),
      onAutomationUpdated: (auto) => {
        if (auto.runState === 'cancelled') timeline.push('subtaskCancelled')
      }
    })
    schedulerRef = new CalendarSessionScheduler({
      cache: db,
      now: () => baseTime,
      createWorktree: (input) => createGitWorktree({ ...input, worktreesRoot: wtRoot }),
      launchSession: vi.fn(async () => ({
        tool: 'codex' as const,
        sessionId: 'codex-stop-sub-1',
        firstTurnOutcome
      }))
    })

    const created = service.createScheduledTask({
      title: 'Stop Subtask Wait',
      projectId: project.id,
      agentTool: 'codex',
      autoCreateSession: true,
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate',
      startAt: baseTime,
      endAt: baseTime + 3_600_000
    })

    await schedulerRef.tick()
    expect(schedulerRef.backgroundRunningCount).toBe(1)

    const stopped = await service.stopSubtask(created.event.eventId, 'manual_stop')
    expect(stopped.ok).toBe(true)
    expect(timeline).toEqual(['cancelLaunchSession', 'processExited', 'subtaskCancelled'])
    expect(cancelLaunchSession).toHaveBeenCalledTimes(1)
    expect(schedulerRef.backgroundRunningCount).toBe(0)
    expect(schedulerRef.isStartingSession('codex', 'codex-stop-sub-1')).toBe(false)
    expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('cancelled')
    expect(partitionExecutionQueue([toExecutionItem(db, created.event.eventId)], baseTime).active).toHaveLength(0)
    db.close()
  })

  it('settles orphaned running states across startup recovery, paused dispatch, failed resume, and stale completion checks', async () => {
    const db = new AppCacheDb(':memory:')
    const baseTime = 1_766_500_000_000
    const service = new WorkTaskService({
      cache: db,
      now: () => baseTime,
      isSessionBusy: () => false,
      getSessionRuntimeState: async (_tool, sessionId) => ({
        tool: 'agy',
        sessionId,
        title: sessionId,
        status: 'answered',
        startedAt: baseTime - 60_000,
        endedAt: baseTime - 10_000,
        lastMessageTs: baseTime - 10_000,
        turns: []
      }),
      sendSessionMessage: () => ({ ok: false, error: 'cli missing' })
    })

    // 1. Cleanly exited task (exitCode === 0) interrupted mid-delivery settles directly to ready on recoverInterruptedAutomations
    const exitedClean = service.createScheduledTask({
      title: 'Clean Exit Interrupted',
      agentTool: 'agy',
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(exitedClean.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'agy-exited-0',
      activeRunId: null,
      exitCode: 0
    })

    // 2. Crashed task (no exitCode) under dispatchPaused settles to waiting_human instead of staying running forever
    const pausedOrphan = service.createScheduledTask({
      title: 'Paused Orphan',
      agentTool: 'agy',
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(pausedOrphan.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'agy-paused-orphan',
      activeRunId: null
    })

    const { recoveredRunningSessions } = db.recoverInterruptedAutomations()
    expect(db.getCalendarAutomation(exitedClean.event.eventId)?.runState).toBe('ready')
    expect(recoveredRunningSessions.map((r) => r.eventId)).toEqual([pausedOrphan.event.eventId])

    db.saveGithubAutomationConfig({ dispatchPaused: true })
    const pausedCount = await service.recoverRunningSessions(recoveredRunningSessions)
    expect(pausedCount).toBe(0)
    expect(db.getCalendarAutomation(pausedOrphan.event.eventId)?.runState).toBe('waiting_human')

    // 3. Stale `status=created, runState=running` with no activeRunId, no busy process, and answered disk state does not block completion
    const staleTask = service.createScheduledTask({
      title: 'Stale Running Subtask',
      agentTool: 'agy',
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(staleTask.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'agy-stale-1',
      activeRunId: null
    })
    expect(await service.isSubtaskRunning(db.getCalendarAutomation(staleTask.event.eventId)!)).toBe(false)
    const done = await service.completeSubtask({
      eventId: staleTask.event.eventId,
      closedReason: 'manual_accept',
      autoCleanIfClean: false
    })
    expect(done.ok).toBe(true)
    expect(db.getCalendarAutomation(staleTask.event.eventId)?.runState).toBe('completed')
    db.close()
  })
})
