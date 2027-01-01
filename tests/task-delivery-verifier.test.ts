import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFakeNodeCli } from './helpers/fake-cli'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  AgentLauncherService,
  buildCalendarSession,
  buildLaunchCommandSpec,
  extractCliFailureDetail,
  isTransientCliError,
  parseWorkerReport
} from '../src/main/services/agent-launcher-service'
import { AutomationOutboxService } from '../src/main/services/automation-outbox-service'
import { executeCalCodeTool, type ToolExecutionContext } from '../src/main/services/calcode-tools'
import { CalendarSessionScheduler } from '../src/main/services/calendar-session-scheduler'
import { findSubtaskBinding } from '../src/main/services/github-ticket'
import {
  commitAndPushWorktree,
  createGitWorktree,
  createRemotePr,
  getWorktreeSummary,
  inspectRemotePrByBranch
} from '../src/main/services/project-git-service'
import { SettingsStore } from '../src/main/services/settings-store'
import { TaskDeliveryVerifier } from '../src/main/services/task-delivery-verifier'
import { WorkTaskService } from '../src/main/services/work-task-service'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createTempRepo(): string {
  const repoDir = makeTempDir('calcode-m2-repo-')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'README.md'), '# m2\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
  return repoDir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  }
})

describe('Worker delivery protocol, report parsing & transient error classifier', () => {
  it('injects objective worktree, preRunPrompt, deliveryMode, sourceTriggers, and tiered claude-code --append-system-prompt without auto-merge or report schema', () => {
    const built = buildCalendarSession(
      {
        eventId: 'ev-1',
        title: '修复超时重试',
        projectName: 'demo',
        startAt: 1_766_300_000_000,
        endAt: 1_766_303_600_000,
        notes: '请补充单元测试'
      },
      {
        tool: 'codex',
        worktreeBranch: 'calcode/fix-timeout-1234',
        worktreePath: '/tmp/wt/fix-timeout',
        baseBranch: 'main',
        preRunPrompt: '请保持改动最小化并严格遵守项目规范，完成后执行 npm test 自检',
        deliveryMode: 'create_pr',
        sourceTriggers: [
          {
            kind: 'issue',
            senderLogin: 'alice',
            title: 'Timeout retry fails',
            body: 'Stack: Error at retry.ts:42',
            url: 'https://github.com/org/demo/issues/42',
            threadId: 'org/demo#42'
          }
        ]
      }
    )
    expect(built.systemPrompt).toBeNull()
    expect(built.prompt).toContain('请保持改动最小化并严格遵守项目规范')
    expect(built.prompt).toContain('不要自行执行 `git push`')
    expect(built.prompt).toContain('Stack: Error at retry.ts:42')
    expect(built.prompt).not.toContain('计划时间：')
    expect(built.prompt).not.toContain('gh pr merge --auto')
    expect(built.prompt).not.toContain('<calcode_worker_report>')

    // claude-code uses native --append-system-prompt instead of embedding runtime instructions in user stdin
    const claudeBuilt = buildCalendarSession(
      {
        eventId: 'ev-2',
        title: '修复筛选漏项',
        projectName: 'demo',
        startAt: 1_766_300_000_000,
        endAt: 1_766_303_600_000,
        notes: ''
      },
      {
        tool: 'claude-code',
        worktreeBranch: 'calcode/fix-filter-1234',
        worktreePath: '/tmp/wt/fix-filter',
        baseBranch: 'main',
        preRunPrompt: '禁止修改 native/ 目录',
        deliveryMode: 'push'
      }
    )
    expect(claudeBuilt.systemPrompt).toContain('禁止修改 native/ 目录')
    expect(claudeBuilt.prompt).not.toContain('禁止修改 native/ 目录')
    const spec = buildLaunchCommandSpec({
      tool: 'claude-code',
      title: claudeBuilt.title,
      prompt: claudeBuilt.prompt,
      systemPrompt: claudeBuilt.systemPrompt
    })
    const sysIdx = spec.args.indexOf('--append-system-prompt')
    expect(sysIdx).toBeGreaterThan(-1)
    expect(spec.args[sysIdx + 1]).toContain('禁止修改 native/ 目录')
  })

  it('parses the last valid <calcode_worker_report> block and classifies transient CLI errors', () => {
    const raw = [
      'Running tests...',
      '<calcode_worker_report>invalid json</calcode_worker_report>',
      '<calcode_worker_report>{"status":"in_review","summary":"All 42 tests passed","prUrl":"https://github.com/org/repo/pull/9","prNumber":9,"verifyPassed":true}</calcode_worker_report>'
    ].join('\n')
    expect(parseWorkerReport(raw)).toEqual({
      status: 'in_review',
      summary: 'All 42 tests passed',
      prUrl: 'https://github.com/org/repo/pull/9',
      prNumber: 9,
      verifyPassed: true,
      needsHumanReason: null
    })
    expect(isTransientCliError(1, 'HTTP 429 Too Many Requests')).toBe(true)
    expect(isTransientCliError(1, 'connect ETIMEDOUT 1.2.3.4:443')).toBe(true)
    expect(isTransientCliError(1, 'SyntaxError: unexpected token')).toBe(false)
    expect(isTransientCliError(0, 'HTTP 429')).toBe(false)
  })

  it('parses <calcode_worker_report> embedded inside JSON-escaped NDJSON streams (Codex / Claude / AGY)', () => {
    const codexNdjson = [
      JSON.stringify({ type: 'thread.started', thread_id: '01999999-aaaa-7bbb-8ccc-dddddddddddd' }),
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'item_1',
          type: 'agent_message',
          text: 'Done!\n<calcode_worker_report>{"status":"ready","summary":"已创建 hello.txt 并通过验证","prUrl":null,"prNumber":null,"verifyPassed":true,"needsHumanReason":null}</calcode_worker_report>'
        }
      })
    ].join('\n')

    expect(parseWorkerReport(codexNdjson)).toEqual({
      status: 'ready',
      summary: '已创建 hello.txt 并通过验证',
      prUrl: null,
      prNumber: null,
      verifyPassed: true,
      needsHumanReason: null
    })

    const claudeNdjson = JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'text',
            text: '<calcode_worker_report>{"status":"in_review","summary":"Opened PR #42","prUrl":"https://github.com/org/repo/pull/42","prNumber":42,"verifyPassed":true}</calcode_worker_report>'
          }
        ]
      }
    })
    expect(parseWorkerReport(claudeNdjson)).toEqual({
      status: 'in_review',
      summary: 'Opened PR #42',
      prUrl: 'https://github.com/org/repo/pull/42',
      prNumber: 42,
      verifyPassed: true,
      needsHumanReason: null
    })
  })

  it('retries inspectRemotePrByBranch once on transient GraphQL EOF errors', async () => {
    let calls = 0
    const res = await inspectRemotePrByBranch({
      provider: 'github',
      repo: 'org/repo',
      branchName: 'calcode/demo',
      ghCliPath: process.execPath,
      execFn: async () => {
        calls++
        if (calls === 1) throw new Error('Post "https://api.github.com/graphql": EOF')
        return {
          stdout: JSON.stringify([
            {
              number: 19,
              url: 'https://github.com/org/repo/pull/19',
              state: 'OPEN',
              mergedAt: null,
              headRefOid: 'abc1234',
              statusCheckRollup: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }]
            }
          ]),
          stderr: ''
        }
      }
    })
    expect(calls).toBe(2)
    expect(res).toMatchObject({ found: true, number: 19, state: 'open', ciStatus: 'passing' })
  })
})

describe('TaskDeliveryVerifier: Pure-CI 4-Hook Pipeline (fail-fast verify, stop-at-PR, manual closure)', () => {
  it('routes read-only delivery refresh and manual replies to the original GitLab host without auto-closing', async () => {
    const db = new AppCacheDb(':memory:')
    const workTaskService = new WorkTaskService({ cache: db })
    const outboxService = new AutomationOutboxService({ cache: db, now: () => 10 })
    try {
      const project = db.upsertProjectByPath('/tmp/simulation', 'simulation')
      const repo = 'test/simulation'
      const provider = 'gitlab'
      const host = 'two.example.test:8443'
      for (const instance of ['one.example.test', host]) {
        db.upsertGithubBinding({
          provider, host: instance, repo, projectId: project.id, trustMode: 'auto', replyMode: 'draft'
        })
      }
      const sourceRef = `gitlab:${host}/${repo}#11`
      const { event: { eventId } } = workTaskService.createScheduledTask({
        title: 'Check delivery', projectId: project.id, sourceKind: provider, sourceRef
      })
      db.updateCalendarAutomationRuntime(eventId, { prProvider: provider, prRepo: repo, prNumber: 44 })
      const body = '已提交改动并创建 PR #44，请查收并 Review。'
      outboxService.enqueueManualReply({
        provider, host: 'one.example.test', repo, calendarEventId: eventId, targetKind: 'issue_comment',
        targetNumber: 11, body, asDraft: true
      })
      const inspectRemotePr = vi.fn(async () => ({
        found: true, number: 44, url: null, state: 'open' as const, headSha: null,
        ciStatus: 'passing' as const, failedChecks: []
      }))
      const verifier = new TaskDeliveryVerifier({ cache: db, workTaskService, outboxService, inspectRemotePr })
      await verifier.reconcileSubtaskDelivery(eventId)
      expect(inspectRemotePr).toHaveBeenCalledWith(expect.objectContaining({ host, repo }))
      expect(db.getCalendarAutomation(eventId)?.prCiStatus).toBe('passing')

      const target = { provider, host, repo, ticketKey: sourceRef, targetNumber: 11 }
      const ctx = { cache: db, workTaskService, outboxService } as ToolExecutionContext
      const manual = await executeCalCodeTool('publish_automation_task', {
        action: 'send_reply', eventId, body: 'Follow-up', asDraft: true
      }, ctx)
      expect(manual).toMatchObject({ ok: true, result: { item: { ...target, body: 'Follow-up' } } })
      const status = await executeCalCodeTool('inspect_automation_status', {}, ctx)
      expect(status.result).toMatchObject({
        outbox: { items: [target, { host: 'one.example.test' }] }
      })
    } finally {
      outboxService.stop()
      db.close()
    }
  })

  it('uses legacy ticket URLs to disambiguate bindings and never redirects a missing GitLab instance', () => {
    const db = new AppCacheDb(':memory:')
    try {
      const source = { provider: 'gitlab' as const, repo: 'test/simulation' }
      const { automation } = new WorkTaskService({ cache: db }).createScheduledTask({
        title: 'Legacy ticket', sourceKind: 'gitlab', sourceRef: 'test/simulation!11'
      })
      db.upsertGithubBinding({ ...source, host: 'one.example.test' })
      expect(findSubtaskBinding(db, automation)?.host).toBe('one.example.test')
      expect(findSubtaskBinding(db, {
        ...automation, sourceRef: 'gitlab:two.example.test/test/simulation!11'
      })).toBeNull()

      db.upsertGithubBinding({ ...source, host: 'two.example.test' })
      expect(findSubtaskBinding(db, automation)).toBeNull()
      expect(findSubtaskBinding(db, {
        ...automation, sourceUrl: 'https://two.example.test/test/simulation/-/merge_requests/11'
      })?.host).toBe('two.example.test')
    } finally {
      db.close()
    }
  })

  it('fails fast on non-zero CLI exit without hidden background retries', async () => {
    const db = new AppCacheDb(':memory:')
    const sendSessionMessage = vi.fn(() => ({ ok: true }))
    const workTaskService = new WorkTaskService({ cache: db, sendSessionMessage })
    const created = workTaskService.createScheduledTask({
      title: '失败即停测试',
      agentTool: 'codex',
      launchMode: 'immediate'
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'codex-1'
    })

    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService
    })

    await verifier.verifySubtaskAfterTurn(created.event.eventId, {
      exitCode: 1,
      signal: null,
      stdoutTail: '',
      stderrTail: 'HTTP 429 rate_limit_exceeded',
      isTransientError: true
    })
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'failed',
      lastError: expect.stringContaining('429')
    })
    expect(sendSessionMessage).not.toHaveBeenCalled()
    db.close()
  })

  it('keeps manual reconcileSubtaskDelivery strictly read-only (never auto-closes merged PR or auto-wakes failing CI)', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-m2-wt-')
    const project = db.upsertProjectByPath(repoDir, 'demo')
    db.upsertGithubBinding({ repo: 'org/demo', projectId: project.id, trustMode: 'auto' })

    const sendSessionMessage = vi.fn(() => ({ ok: true }))
    const workTaskService = new WorkTaskService({ cache: db, sendSessionMessage })
    const mergedTask = workTaskService.createScheduledTask({
      title: '手动关闭任务测试',
      projectId: project.id,
      agentTool: 'codex',
      createWorktree: true,
      baseBranch: 'main'
    })
    const wtClean = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo',
      taskTitle: 'merged-manual-close',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    db.updateCalendarAutomationRuntime(mergedTask.event.eventId, {
      status: 'created',
      runState: 'in_review',
      createdSessionId: 'sess-merged',
      worktreePath: wtClean.worktreePath,
      worktreeBranch: wtClean.branchName,
      prProvider: 'github',
      prRepo: 'org/demo',
      prNumber: 77
    })

    const failingCiTask = workTaskService.createScheduledTask({
      title: '远端 CI 失败不自动唤醒测试',
      projectId: project.id,
      agentTool: 'codex',
      createWorktree: true,
      baseBranch: 'main'
    })
    db.updateCalendarAutomationRuntime(failingCiTask.event.eventId, {
      status: 'created',
      runState: 'in_review',
      createdSessionId: 'sess-ci',
      worktreeBranch: 'calcode/ci-only-read',
      prProvider: 'github',
      prRepo: 'org/demo',
      prNumber: 78
    })

    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      inspectRemotePr: async (input) =>
        input.prNumber === 77
          ? { found: true, number: 77, url: 'https://github.com/org/demo/pull/77', state: 'merged', headSha: 'aaa', ciStatus: 'passing', failedChecks: [] }
          : { found: true, number: 78, url: 'https://github.com/org/demo/pull/78', state: 'open', headSha: 'bbb', ciStatus: 'failing', failedChecks: ['unit-tests'] }
    })

    await verifier.reconcileSubtaskDelivery(mergedTask.event.eventId)
    await verifier.reconcileSubtaskDelivery(failingCiTask.event.eventId)

    // PR #77 merged -> updates prState display ONLY, never auto-closes subtask or deletes worktree!
    expect(db.getCalendarAutomation(mergedTask.event.eventId)).toMatchObject({
      runState: 'in_review',
      prState: 'merged',
      closedAt: null
    })
    expect(existsSync(wtClean.worktreePath)).toBe(true)

    // PR #78 failing CI -> updates prCiStatus display ONLY, never auto-wakes Worker!
    expect(db.getCalendarAutomation(failingCiTask.event.eventId)).toMatchObject({
      runState: 'in_review',
      prCiStatus: 'failing'
    })
    expect(sendSessionMessage).not.toHaveBeenCalled()
    db.close()
  })

  it('supports Main Chat publish_automation_task (create_pr appends Closes #N) and injects subtask listener preRunPrompt on fresh worktree', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-m2-prep-')
    const project = db.upsertProjectByPath(repoDir, 'demo')
    const binding = db.upsertGithubBinding({
      repo: 'org/demo',
      projectId: project.id,
      trustMode: 'auto',
      preRunPrompt: 'Run npm run check before finishing.',
      deliveryMode: 'create_pr'
    })

    const workTaskService = new WorkTaskService({ cache: db })
    const created = workTaskService.createScheduledTask({
      title: '支持监听快照注入与兜底提 PR',
      projectId: project.id,
      bindingId: binding.id,
      sourceKind: 'github',
      sourceRef: 'org/demo#99',
      agentTool: 'codex',
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate'
    })

    // Scheduler creates plain git worktree and injects subtask snapshotted preRunPrompt
    const launchSession = vi.fn(async () => ({ tool: 'codex' as const, sessionId: 'codex-prep' }))
    const scheduler = new CalendarSessionScheduler({
      cache: db,
      createWorktree: (input) => createGitWorktree({ ...input, worktreesRoot: wtRoot }),
      launchSession
    })
    await scheduler.tick()
    const afterLaunch = db.getCalendarAutomation(created.event.eventId)!
    expect(afterLaunch.worktreePath).toBeTruthy()
    expect(afterLaunch.bindingId).toBe(binding.id)
    expect(afterLaunch.preRunPrompt).toBe('Run npm run check before finishing.')
    expect(afterLaunch.deliveryMode).toBe('create_pr')
    expect(launchSession).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('Run npm run check before finishing.')
      })
    )
    writeFileSync(join(afterLaunch.worktreePath!, 'change.txt'), 'ok\n', 'utf8')

    // Test publish_automation_task tool: create_pr (auto-commits dirty worktree & appends Closes #99)
    const commitAndPush = vi.fn(async ({ branchName }: { branchName?: string | null }) => ({
      ok: true,
      committed: true,
      pushed: true,
      branch: branchName ?? 'calcode/test'
    }))
    const createPr = vi.fn(async () => ({
      ok: true,
      number: 123,
      url: 'https://github.com/org/demo/pull/123'
    }))
    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      commitAndPush,
      createPr
    })
    const settingsStore = new SettingsStore(db)
    const ctx: ToolExecutionContext = {
      cache: db,
      settingsStore,
      workTaskService,
      taskDeliveryVerifier: verifier,
      defaultWindowStart: Date.now() - 3600_000,
      defaultWindowEnd: Date.now() + 3600_000,
      nowMs: Date.now(),
      getBoard: vi.fn(),
      getSessionDetail: vi.fn(),
      searchSessions: vi.fn(),
      seenRows: new Map(),
      calendarActions: [],
      undoEntries: [],
      loadedSkill: null
    }

    const prRes = await executeCalCodeTool(
      'publish_automation_task',
      { action: 'create_pr', eventId: created.event.eventId, prBody: '实现完成并通过验证' },
      ctx
    )
    expect(prRes.ok).toBe(true)
    expect(commitAndPush).toHaveBeenCalledTimes(1)
    expect(createPr).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: 'org/demo',
        body: expect.stringContaining('Closes #99')
      })
    )
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      prNumber: 123,
      prState: 'open',
      runState: 'in_review'
    })
    db.close()
  })

  it('executes post-run deliveryMode (create_pr / push / local_only), supports unbound git origin remotes, and skips auto-delivery for manual_chat', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-autopr-wt-')
    const project = db.upsertProjectByPath(repoDir, 'demo')
    db.updateProjectWorkflow(project.id, {
      deliveryMode: 'create_pr'
    })

    const workTaskService = new WorkTaskService({ cache: db })
    const created = workTaskService.createScheduledTask({
      title: '执行后补充动作交付测试',
      projectId: project.id,
      sourceKind: 'github',
      sourceRef: 'org/demo#49',
      agentTool: 'codex',
      baseBranch: 'main',
      launchMode: 'immediate'
    })
    // Subtask inheriting deliveryMode='create_pr' enforces createWorktree=true
    expect(created.automation.createWorktree).toBe(true)
    expect(created.automation.deliveryMode).toBe('create_pr')

    const wt = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo',
      taskTitle: 'auto-pr',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    writeFileSync(join(wt.worktreePath, 'fix.txt'), 'done\n', 'utf8')
    execFileSync('git', ['add', 'fix.txt'], { cwd: wt.worktreePath })
    execFileSync('git', ['commit', '-m', 'fix: issue 49'], { cwd: wt.worktreePath })

    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'codex-autopr',
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branchName
    })

    const commitAndPush = vi.fn(async ({ branchName }: { branchName?: string | null }) => ({
      ok: true,
      committed: false,
      pushed: true,
      branch: branchName ?? wt.branchName
    }))
    const createPr = vi.fn(async () => ({
      ok: true,
      number: 55,
      url: 'https://github.com/org/demo/pull/55'
    }))

    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      resolveRemoteSource: async () => ({
        provider: 'github',
        repo: 'org/demo',
        remoteUrl: 'https://github.com/org/demo.git'
      }),
      commitAndPush,
      createPr
    })

    // 1. Interactive manual_chat turn must NOT auto-push or auto-create PR
    await verifier.verifySubtaskAfterTurn(
      created.event.eventId,
      { exitCode: 0, signal: null, stdoutTail: 'ok', stderrTail: '', isTransientError: false },
      { origin: 'manual_chat' }
    )
    expect(commitAndPush).not.toHaveBeenCalled()
    expect(createPr).not.toHaveBeenCalled()
    expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('ready')

    // 2. Automated turn -> creates PR via unbound origin remote with Closes #49!
    db.updateCalendarAutomationRuntime(created.event.eventId, { runState: 'running', lastError: null })
    await verifier.verifySubtaskAfterTurn(created.event.eventId, {
      exitCode: 0,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
      isTransientError: false
    })
    expect(commitAndPush).toHaveBeenCalledTimes(1)
    expect(createPr).toHaveBeenCalledTimes(1)
    expect(createPr).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: 'org/demo',
        branchName: wt.branchName,
        body: expect.stringContaining('Closes #49')
      })
    )
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'in_review',
      prNumber: 55,
      prUrl: 'https://github.com/org/demo/pull/55',
      prState: 'open',
      lastError: null
    })

    // 3. Subsequent automated turn when PR #55 already exists -> push-only (never opens a duplicate PR!)
    db.updateCalendarAutomationRuntime(created.event.eventId, { runState: 'running', lastError: null })
    await verifier.verifySubtaskAfterTurn(created.event.eventId, {
      exitCode: 0,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
      isTransientError: false
    })
    expect(commitAndPush).toHaveBeenCalledTimes(2)
    expect(createPr).toHaveBeenCalledTimes(1)
    expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('in_review')
    db.close()
  })

  it('halts at waiting_human when Hook 4 push or create_pr fails and stops at ready when deliveryMode=local_only', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-autopr-fail-')
    const project = db.upsertProjectByPath(repoDir, 'demo')
    db.updateProjectWorkflow(project.id, { deliveryMode: 'create_pr' })
    db.upsertGithubBinding({
      repo: 'org/demo',
      projectId: project.id,
      trustMode: 'auto'
    })

    const workTaskService = new WorkTaskService({ cache: db })
    const created = workTaskService.createScheduledTask({
      title: '交付失败即停测试',
      projectId: project.id,
      sourceKind: 'github',
      sourceRef: 'org/demo#50',
      agentTool: 'codex',
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate'
    })
    const wt = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo',
      taskTitle: 'auto-pr-fail',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    writeFileSync(join(wt.worktreePath, 'fix.txt'), 'done\n', 'utf8')
    execFileSync('git', ['add', 'fix.txt'], { cwd: wt.worktreePath })
    execFileSync('git', ['commit', '-m', 'fix: issue 50'], { cwd: wt.worktreePath })

    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'codex-fail',
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branchName
    })

    const createPr = vi.fn(async () => ({
      ok: false,
      number: null,
      url: null,
      error: 'gh auth expired'
    }))
    const commitAndPush = vi.fn(async ({ branchName }: { branchName?: string | null }) => ({
      ok: true,
      committed: false,
      pushed: true,
      branch: branchName ?? wt.branchName
    }))
    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      commitAndPush,
      createPr
    })

    // 1. create_pr fails -> halts at waiting_human with exact error
    await verifier.verifySubtaskAfterTurn(created.event.eventId, {
      exitCode: 0,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
      isTransientError: false
    })
    expect(createPr).toHaveBeenCalledTimes(1)
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'waiting_human',
      lastError: expect.stringContaining('gh auth expired')
    })

    // 2. Subtask snapshot with deliveryMode=local_only -> stops at ready without pushing or opening PR
    const existingAuto = db.getCalendarAutomation(created.event.eventId)!
    db.upsertCalendarAutomation(created.event.eventId, {
      ...existingAuto,
      deliveryMode: 'local_only'
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, { runState: 'running', lastError: null })
    await verifier.verifySubtaskAfterTurn(created.event.eventId, {
      exitCode: 0,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
      isTransientError: false
    })
    expect(createPr).toHaveBeenCalledTimes(1)
    expect(commitAndPush).toHaveBeenCalledTimes(1)
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'ready',
      lastError: null
    })
    db.close()
  })

  it('marks waiting_human instead of ready when exitCode=0 without worker report, without remote PR, and with 0 worktree changes', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-zero-change-')
    const project = db.upsertProjectByPath(repoDir, 'demo')
    const workTaskService = new WorkTaskService({ cache: db })
    const created = workTaskService.createScheduledTask({
      title: '零改动防误标 ready 测试',
      projectId: project.id,
      agentTool: 'codex',
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate'
    })
    const wt = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo',
      taskTitle: 'zero-change',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'codex-empty',
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branchName
    })

    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      inspectRemotePr: vi.fn(async () => ({
        found: false,
        number: null,
        url: null,
        state: null,
        headSha: null,
        ciStatus: null,
        failedChecks: []
      }))
    })

    await verifier.verifySubtaskAfterTurn(created.event.eventId, {
      exitCode: 0,
      signal: null,
      stdoutTail: 'Just prose without report or code edits.',
      stderrTail: '',
      isTransientError: false
    })
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'waiting_human',
      lastError: expect.stringContaining('Worktree')
    })

    // Once there is a real edit in the worktree, exitCode=0 without report transitions to ready.
    writeFileSync(join(wt.worktreePath, 'real-edit.txt'), 'hello\n', 'utf8')
    db.updateCalendarAutomationRuntime(created.event.eventId, { runState: 'running', lastError: null })
    await verifier.verifySubtaskAfterTurn(created.event.eventId, {
      exitCode: 0,
      signal: null,
      stdoutTail: 'Edited file without structured report.',
      stderrTail: '',
      isTransientError: false
    })
    expect(db.getCalendarAutomation(created.event.eventId)?.runState).toBe('ready')
    db.close()
  })

  it('never stages or commits node_modules symlinks in commitAndPushWorktree and ignores untracked node_modules symlinks in getWorktreeSummary', async () => {
    const bareRemote = makeTempDir('calcode-bare-remote-')
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareRemote })
    const repoDir = createTempRepo()
    // Simulate a repository whose .gitignore still uses trailing-slash `node_modules/`
    writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8')
    execFileSync('git', ['add', '.gitignore'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'chore: gitignore with trailing slash'], { cwd: repoDir })
    execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: repoDir })
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repoDir })

    const wtRoot = makeTempDir('calcode-symlink-wt-')
    const targetNm = makeTempDir('calcode-fake-nm-')
    const wt = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo',
      taskTitle: 'symlink-guard',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    symlinkSync(targetNm, join(wt.worktreePath, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')

    // Untracked node_modules symlink alone must not count as dirty files
    const cleanSummary = await getWorktreeSummary(wt.worktreePath, 'main')
    expect(cleanSummary.dirtyFiles).toBe(0)

    // Pre-staged node_modules symlink alongside a real file change must be excluded from commit
    writeFileSync(join(wt.worktreePath, 'feature.ts'), 'export const ok = true\n', 'utf8')
    // On POSIX, a trailing-slash `node_modules/` rule does not ignore a symlink so git add stages it;
    // on Windows, NTFS directory junctions are matched by `node_modules/` and rejected by git add.
    if (process.platform !== 'win32') {
      execFileSync('git', ['add', 'node_modules'], { cwd: wt.worktreePath })
    }
    const res = await commitAndPushWorktree({
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      message: 'feat: safe commit'
    })
    expect(res).toMatchObject({ ok: true, committed: true, pushed: true, branch: wt.branchName })

    const committedFiles = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], {
      cwd: wt.worktreePath,
      encoding: 'utf8'
    })
      .split('\n')
      .filter(Boolean)
    expect(committedFiles).toContain('feature.ts')
    expect(committedFiles).not.toContain('node_modules')

    // Also verify repositories whose .gitignore ignores bare `node_modules` (no trailing slash)
    // do not fail `git add -A` when a `node_modules` symlink is present.
    writeFileSync(join(wt.worktreePath, '.gitignore'), 'node_modules\n', 'utf8')
    writeFileSync(join(wt.worktreePath, 'feature2.ts'), 'export const ok2 = true\n', 'utf8')
    const res2 = await commitAndPushWorktree({
      worktreePath: wt.worktreePath,
      branchName: wt.branchName,
      message: 'feat: safe commit with bare node_modules gitignore'
    })
    expect(res2).toMatchObject({ ok: true, committed: true, pushed: true, branch: wt.branchName })
    const committedFiles2 = execFileSync('git', ['ls-tree', '-r', '--name-only', 'HEAD'], {
      cwd: wt.worktreePath,
      encoding: 'utf8'
    })
      .split('\n')
      .filter(Boolean)
    expect(committedFiles2).toContain('feature2.ts')
    expect(committedFiles2).not.toContain('node_modules')
  })

  it('creates PR on listener deliveryMode=create_pr and enqueues Outbox when bound, isolated from project manual config', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-noreport-autopr-')
    const project = db.upsertProjectByPath(repoDir, 'demo')
    // Project manual config stays local_only while the GitHub listener uses create_pr
    db.updateProjectWorkflow(project.id, { deliveryMode: 'local_only' })
    const binding = db.upsertGithubBinding({
      repo: 'org/demo',
      projectId: project.id,
      trustMode: 'auto',
      replyMode: 'auto',
      deliveryMode: 'create_pr'
    })

    const posted: Array<{ targetNumber: number; body: string }> = []
    const outboxService = new AutomationOutboxService({
      cache: db,
      postGithubComment: async ({ targetNumber, body }) => {
        posted.push({ targetNumber, body })
        return { ok: true }
      }
    })
    const workTaskService = new WorkTaskService({ cache: db })
    const created = workTaskService.createScheduledTask({
      title: '监听维度自动提 PR 测试',
      projectId: project.id,
      bindingId: binding.id,
      sourceKind: 'github',
      sourceRef: 'org/demo#46',
      agentTool: 'agy',
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate'
    })
    expect(created.automation.bindingId).toBe(binding.id)
    expect(created.automation.deliveryMode).toBe('create_pr')
    const wt = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo',
      taskTitle: 'noreport-autopr',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    writeFileSync(join(wt.worktreePath, 'fix46.ts'), 'export const fixed = true\n', 'utf8')
    execFileSync('git', ['add', 'fix46.ts'], { cwd: wt.worktreePath })
    execFileSync('git', ['commit', '-m', 'fix: issue 46'], { cwd: wt.worktreePath })

    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'agy-46',
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branchName
    })

    const commitAndPush = vi.fn(async ({ branchName }: { branchName?: string | null }) => ({
      ok: true,
      committed: false,
      pushed: true,
      branch: branchName ?? wt.branchName
    }))
    const createPr = vi.fn(async () => ({
      ok: true,
      number: 56,
      url: 'https://github.com/org/demo/pull/56'
    }))

    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      outboxService,
      commitAndPush,
      createPr
    })

    await verifier.verifySubtaskAfterTurn(created.event.eventId, {
      exitCode: 0,
      signal: null,
      stdoutTail: 'Committed fix locally',
      stderrTail: '',
      isTransientError: false
    })
    expect(commitAndPush).toHaveBeenCalledTimes(1)
    expect(createPr).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: 'org/demo',
        branchName: wt.branchName,
        body: expect.stringContaining('Closes #46')
      })
    )
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'in_review',
      prNumber: 56,
      prState: 'open',
      lastError: null
    })
    expect(db.listOutboxItems({ calendarEventId: created.event.eventId }).some((i) => i.purpose === 'result')).toBe(true)
    outboxService.stop()
    db.close()
  })

  it('extracts actionable auth/stderr diagnostics and surfaces timeout commit preservation details', async () => {
    const claudeAuthStdout = [
      JSON.stringify({
        type: 'assistant',
        error: 'authentication_failed',
        message: {
          content: [
            {
              type: 'text',
              text: 'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token."}}'
            }
          ]
        }
      }),
      JSON.stringify({
        type: 'result',
        is_error: true,
        result:
          'Failed to authenticate. API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired. Please obtain a new token."}}'
      })
    ].join('\n')

    const parsedAuth = extractCliFailureDetail('', claudeAuthStdout)
    expect(parsedAuth).toMatchObject({
      isAuthError: true,
      summary: expect.stringContaining('OAuth token has expired')
    })

    const fakeToken = ['sk', '1234567890abcdefghij'].join('-')
    const parsedStderr = extractCliFailureDetail(`\x1b[31mError: ENOENT config missing ${fakeToken}\x1b[0m`, '')
    expect(parsedStderr).toMatchObject({
      isAuthError: false,
      summary: expect.stringContaining('ENOENT config missing')
    })
    expect(parsedStderr?.summary).not.toContain(fakeToken)

    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-diag-wt-')
    const project = db.upsertProjectByPath(repoDir, 'demo')
    const workTaskService = new WorkTaskService({ cache: db })
    const created = workTaskService.createScheduledTask({
      title: '诊断信息与超时保留提示测试',
      projectId: project.id,
      agentTool: 'claude-code',
      createWorktree: true,
      baseBranch: 'main',
      launchMode: 'immediate'
    })
    const wt = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo',
      taskTitle: 'diag-wt',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    writeFileSync(join(wt.worktreePath, 'work.ts'), 'export const v = 1\n', 'utf8')
    execFileSync('git', ['add', 'work.ts'], { cwd: wt.worktreePath })
    execFileSync('git', ['commit', '-m', 'feat: saved work before timeout'], { cwd: wt.worktreePath })

    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'claude-43',
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branchName
    })

    const verifier = new TaskDeliveryVerifier({ cache: db, workTaskService })

    // 1. Auth error from Claude Code NDJSON -> clear re-authentication hint
    await verifier.verifySubtaskAfterTurn(created.event.eventId, {
      exitCode: 1,
      signal: null,
      stdoutTail: claudeAuthStdout,
      stderrTail: '',
      isTransientError: false
    })
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'failed',
      lastError: expect.stringContaining('登录态已失效')
    })

    // 2. Timeout with SIGTERM (exitCode=null) and local commit present -> surfaces timeout + 1 local commit!
    db.updateCalendarAutomationRuntime(created.event.eventId, { runState: 'running', lastError: null })
    await verifier.verifySubtaskAfterTurn(created.event.eventId, {
      exitCode: null,
      signal: 'SIGTERM',
      stdoutTail: '',
      stderrTail: '',
      isTransientError: false,
      timeoutReason: 'idle'
    })
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      runState: 'failed',
      lastError: expect.stringContaining('1 个本地提交')
    })
    db.close()
  })

  it('uses an idle-activity watchdog plus max-duration cap in AgentLauncherService instead of killing active workers early', async () => {
    const dir = makeTempDir('calcode-watchdog-')
    const db = new AppCacheDb(join(dir, 'cache.sqlite'))
    const settingsStore = new SettingsStore(db)
    const fakeCli = writeFakeNodeCli(
      dir,
      'fake-codex',
      `const mode = process.env.WATCHDOG_MODE || 'active'
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'wd-session-1' }))
if (mode === 'active') {
  let count = 0
  const iv = setInterval(() => {
    count += 1
    console.log(JSON.stringify({ type: 'tick', count }))
    if (count >= 5) {
      clearInterval(iv)
      process.exit(0)
    }
  }, 90)
} else if (mode === 'idle') {
  setTimeout(() => process.exit(0), 5000)
} else if (mode === 'max') {
  setInterval(() => {
    console.log(JSON.stringify({ type: 'tick' }))
  }, 70)
}
`
    )
    settingsStore.saveSettings({
      agentCommands: { codex: fakeCli }
    })

    const launcher = new AgentLauncherService({
      settingsStore,
      idleTimeoutMs: 280,
      maxTurnTimeoutMs: 950
    })
    const launcherIdleOnly = new AgentLauncherService({
      settingsStore,
      idleTimeoutMs: 280
    })

    const prevMode = process.env.WATCHDOG_MODE
    try {
      // 1. Default idle-only launcher (no maxTurnTimeoutMs cap) keeps active workers alive past idleTimeoutMs
      process.env.WATCHDOG_MODE = 'active'
      const idleOnlyActive = await launcherIdleOnly.launchSession({
        tool: 'codex',
        title: 'idle-only active test',
        prompt: 'work',
        cwd: dir
      })
      const idleOnlyOutcome = await idleOnlyActive.firstTurnOutcome!
      expect(idleOnlyOutcome.exitCode).toBe(0)
      expect(idleOnlyOutcome.timeoutReason).toBeNull()

      // 2. Active worker prints every 90ms for ~450ms (> 280ms idleTimeoutMs, < 950ms max) -> succeeds cleanly!
      process.env.WATCHDOG_MODE = 'active'
      const activeLaunch = await launcher.launchSession({
        tool: 'codex',
        title: 'active test',
        prompt: 'work',
        cwd: dir
      })
      const activeOutcome = await activeLaunch.firstTurnOutcome!
      expect(activeOutcome.exitCode).toBe(0)
      expect(activeOutcome.timeoutReason).toBeNull()

      // 3. Silent hung worker -> terminated by idle watchdog
      process.env.WATCHDOG_MODE = 'idle'
      const idleLaunch = await launcher.launchSession({
        tool: 'codex',
        title: 'idle test',
        prompt: 'hang',
        cwd: dir
      })
      const idleOutcome = await idleLaunch.firstTurnOutcome!
      expect(idleOutcome.timeoutReason).toBe('idle')
      expect(idleOutcome.isTransientError).toBe(false)

      // 4. Endlessly chatty worker -> terminated when opt-in maxTurnTimeoutMs is set
      process.env.WATCHDOG_MODE = 'max'
      const maxLaunch = await launcher.launchSession({
        tool: 'codex',
        title: 'max test',
        prompt: 'loop',
        cwd: dir
      })
      const maxOutcome = await maxLaunch.firstTurnOutcome!
      expect(maxOutcome.timeoutReason).toBe('max_duration')
      expect(maxOutcome.isTransientError).toBe(false)
    } finally {
      if (prevMode === undefined) delete process.env.WATCHDOG_MODE
      else process.env.WATCHDOG_MODE = prevMode
      launcherIdleOnly.stopAll()
      launcher.stopAll()
      db.close()
    }
  }, 15_000)

  it('cancels obsolete busy sessions and reclaims clean worktrees with untracked node_modules symlinks on pr_merged', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8')
    execFileSync('git', ['add', '.gitignore'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'chore: trailing slash gitignore'], { cwd: repoDir })

    const wtRoot = makeTempDir('calcode-merged-cleanup-')
    const targetNm = makeTempDir('calcode-merged-nm-')
    const project = db.upsertProjectByPath(repoDir, 'demo')
    const cancelSessionMessage = vi.fn(() => ({ ok: true }))
    const cancelLaunchSession = vi.fn(() => ({ ok: true }))
    const workTaskService = new WorkTaskService({
      cache: db,
      isSessionBusy: () => true,
      cancelSessionMessage,
      cancelLaunchSession
    })

    const created = workTaskService.createScheduledTask({
      title: '合并后取消过时会话并清理软链目录',
      projectId: project.id,
      agentTool: 'agy',
      createWorktree: true,
      baseBranch: 'main'
    })
    const wt = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo',
      taskTitle: 'merged-symlink-busy',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    symlinkSync(targetNm, join(wt.worktreePath, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir')
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'agy-self-heal-1',
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branchName
    })

    const done = await workTaskService.completeSubtask({
      eventId: created.event.eventId,
      closedReason: 'pr_merged',
      autoCleanIfClean: true
    })

    expect(done.ok).toBe(true)
    expect(done.worktreeCleaned).toBe(true)
    expect(cancelSessionMessage).toHaveBeenCalledWith({ tool: 'agy', sessionId: 'agy-self-heal-1' })
    expect(cancelLaunchSession).toHaveBeenCalledWith({ tool: 'agy', sessionId: 'agy-self-heal-1' })
    expect(existsSync(wt.worktreePath)).toBe(false)
    expect(existsSync(targetNm)).toBe(true)
    db.close()
  })

  it('uses neutral task titles without fix:/feat: prefixes on commit_and_push and create_pr', async () => {
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-neutral-msg-')
    const project = db.upsertProjectByPath(repoDir, 'demo')
    db.updateProjectWorkflow(project.id, { deliveryMode: 'create_pr' })
    const workTaskService = new WorkTaskService({ cache: db })
    const created = workTaskService.createScheduledTask({
      title: 'Stabilize retry backoff timer',
      projectId: project.id,
      agentTool: 'codex',
      createWorktree: true,
      baseBranch: 'main',
      sourceKind: 'github',
      sourceRef: 'acme/demo#77'
    })
    const wt = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo',
      taskTitle: 'neutral-commit',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    writeFileSync(join(wt.worktreePath, 'change.txt'), 'hello\n', 'utf8')
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'waiting_human',
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branchName
    })

    const commitAndPush = vi.fn(async (opts: { message: string; branchName?: string | null }) => ({
      ok: true,
      branch: opts.branchName ?? wt.branchName,
      committed: true,
      pushed: true
    }))
    const createPr = vi.fn(async () => ({
      ok: true,
      number: 88,
      url: 'https://github.com/acme/demo/pull/88'
    }))
    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      commitAndPush,
      createPr
    })
    db.upsertGithubBinding({
      provider: 'github',
      repo: 'acme/demo',
      projectId: project.id,
      trustMode: 'auto',
      replyMode: 'off'
    })

    const pushRes = await verifier.executePublishAction({
      eventId: created.event.eventId,
      action: 'commit_and_push'
    })
    expect(pushRes.ok).toBe(true)
    expect(commitAndPush).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Stabilize retry backoff timer'
    }))
    expect(commitAndPush.mock.calls[0]?.[0].message).not.toMatch(/^(fix|feat):/)

    commitAndPush.mockClear()
    const prRes = await verifier.executePublishAction({
      eventId: created.event.eventId,
      action: 'create_pr'
    })
    expect(prRes.ok).toBe(true)
    expect(commitAndPush).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Stabilize retry backoff timer'
    }))
    expect(commitAndPush.mock.calls[0]?.[0].message).not.toMatch(/^(fix|feat):/)

    db.close()
  })

  it('idempotently links an existing GitHub PR or GitLab MR on already-exists errors and strips raw command dumps from failures', async () => {
    // 1. GitHub `gh pr create` fails because PR already exists -> parses existing PR URL/number and returns existed=true
    const ghExistsExec = vi.fn(async () => {
      const err = new Error(
        'Command failed: /opt/homebrew/bin/gh pr create --repo acme/demo --head calcode/task-1 --base main --title Demo --body Long body\n' +
          'a pull request for branch "calcode/task-1" into branch "main" already exists:\n' +
          'https://github.com/acme/demo/pull/154'
      )
      throw err
    })
    const ghReused = await createRemotePr({
      provider: 'github',
      repo: 'acme/demo',
      cwd: tmpdir(),
      branchName: 'calcode/task-1',
      baseBranch: 'main',
      title: 'Demo',
      body: 'Long body',
      execFn: ghExistsExec
    })
    expect(ghReused).toEqual({
      ok: true,
      number: 154,
      url: 'https://github.com/acme/demo/pull/154',
      existed: true
    })

    // 2. GitLab `glab mr create` says already exists without a URL -> falls back to inspectRemotePrByBranch
    const glabExec = vi.fn(async (_bin: string, args: string[]) => {
      if (args[0] === 'mr' && args[1] === 'create') {
        throw new Error('Command failed: glab mr create ...\nAnother open merge request already exists for this source branch')
      }
      return {
        stdout: JSON.stringify([
          {
            iid: 42,
            web_url: 'https://gitlab.example.com/acme/demo/-/merge_requests/42',
            state: 'opened',
            source_branch: 'calcode/task-2',
            sha: 'abc123'
          }
        ]),
        stderr: ''
      }
    })
    const gitlabReused = await createRemotePr({
      provider: 'gitlab',
      host: 'gitlab.example.com',
      repo: 'acme/demo',
      cwd: tmpdir(),
      branchName: 'calcode/task-2',
      baseBranch: 'main',
      title: 'Demo GL',
      body: 'Body',
      execFn: glabExec
    })
    expect(gitlabReused).toEqual({
      ok: true,
      number: 42,
      url: 'https://gitlab.example.com/acme/demo/-/merge_requests/42',
      existed: true
    })

    // 3. Genuine CLI error strips the `Command failed: ... --body ...` line
    const ghFailExec = vi.fn(async () => {
      const err = Object.assign(
        new Error('Command failed: /opt/homebrew/bin/gh pr create --body secret-verbose-body\nNo commits between main and calcode/task-3'),
        { stderr: 'No commits between main and calcode/task-3' }
      )
      throw err
    })
    const ghFailed = await createRemotePr({
      provider: 'github',
      repo: 'acme/demo',
      cwd: tmpdir(),
      branchName: 'calcode/task-3',
      baseBranch: 'main',
      title: 'Empty',
      body: 'secret-verbose-body',
      execFn: ghFailExec
    })
    expect(ghFailed.ok).toBe(false)
    expect(ghFailed.error).toBe('No commits between main and calcode/task-3')
    expect(ghFailed.error).not.toContain('Command failed:')
    expect(ghFailed.error).not.toContain('secret-verbose-body')

    // 4. TaskDeliveryVerifier backfills existing PR into SQLite without enqueuing duplicate outbox comment
    const db = new AppCacheDb(':memory:')
    const repoDir = createTempRepo()
    const wtRoot = makeTempDir('calcode-pr-reuse-')
    const project = db.upsertProjectByPath(repoDir, 'demo')
    const binding = db.upsertGithubBinding({
      provider: 'github',
      repo: 'acme/demo',
      projectId: project.id,
      trustMode: 'auto',
      replyMode: 'auto'
    })
    const workTaskService = new WorkTaskService({ cache: db })
    const outboxService = new AutomationOutboxService({ cache: db })
    const created = workTaskService.createScheduledTask({
      title: '开源评估',
      projectId: project.id,
      bindingId: binding.id,
      sourceKind: 'github',
      sourceRef: 'acme/demo#55',
      agentTool: 'agy',
      createWorktree: true,
      baseBranch: 'main'
    })
    const wt = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo',
      taskTitle: 'oss-eval',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'ready',
      worktreePath: wt.worktreePath,
      worktreeBranch: wt.branchName
    })

    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      outboxService,
      ghExecFn: ghExistsExec
    })
    const res = await verifier.executePublishAction({
      eventId: created.event.eventId,
      action: 'create_pr'
    })
    expect(res).toMatchObject({
      ok: true,
      existed: true,
      prNumber: 154,
      prUrl: 'https://github.com/acme/demo/pull/154'
    })
    expect(db.getCalendarAutomation(created.event.eventId)).toMatchObject({
      prNumber: 154,
      prUrl: 'https://github.com/acme/demo/pull/154',
      prState: 'open',
      runState: 'in_review'
    })
    expect(db.listOutboxItems({ calendarEventId: created.event.eventId })).toHaveLength(0)

    db.close()
  })

  it('getWorktreeSummary compares against origin/<base> when local <base> is stale behind origin/<base>', async () => {
    const bareRemote = makeTempDir('calcode-stale-remote-')
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareRemote, stdio: 'ignore' })

    const workRepo = makeTempDir('calcode-stale-local-')
    execFileSync('git', ['init', '-b', 'main'], { cwd: workRepo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workRepo, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workRepo, stdio: 'ignore' })
    writeFileSync(join(workRepo, 'README.md'), 'v1\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: workRepo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'v1'], { cwd: workRepo, stdio: 'ignore' })
    execFileSync('git', ['remote', 'add', 'origin', bareRemote], { cwd: workRepo, stdio: 'ignore' })
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: workRepo, stdio: 'ignore' })

    const otherClone = makeTempDir('calcode-stale-other-')
    execFileSync('git', ['clone', bareRemote, otherClone], { stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'other@example.com'], { cwd: otherClone, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Other'], { cwd: otherClone, stdio: 'ignore' })
    writeFileSync(join(otherClone, 'README.md'), 'v2\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: otherClone, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'v2'], { cwd: otherClone, stdio: 'ignore' })
    execFileSync('git', ['push', 'origin', 'main'], { cwd: otherClone, stdio: 'ignore' })

    const wtRoot = makeTempDir('calcode-stale-wt-')
    const { worktreePath } = await createGitWorktree({
      repoPath: workRepo,
      projectName: 'demo',
      taskTitle: 'stale-base-check',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })

    const untouched = await getWorktreeSummary(worktreePath, 'main')
    expect(untouched.aheadCount).toBe(0)
    expect(untouched.dirtyFiles).toBe(0)

    writeFileSync(join(worktreePath, 'feature.txt'), 'ok\n', 'utf8')
    execFileSync('git', ['add', 'feature.txt'], { cwd: worktreePath, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'worker commit'], { cwd: worktreePath, stdio: 'ignore' })
    const afterCommit = await getWorktreeSummary(worktreePath, 'main')
    expect(afterCommit.aheadCount).toBe(1)
  }, 15_000)

  it('records a friendly Codex active-writer lock error instead of raw thread-store conflict stderr', async () => {
    const db = new AppCacheDb(':memory:')
    const workTaskService = new WorkTaskService({ cache: db })
    const created = workTaskService.createScheduledTask({
      title: 'Resume locked Codex thread',
      agentTool: 'codex',
      autoCreateSession: true,
      startAt: Date.now(),
      endAt: Date.now() + 45 * 60_000
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'sess-codex-locked-1'
    })

    const verifier = new TaskDeliveryVerifier({ cache: db, workTaskService })
    const updated = await verifier.verifySubtaskAfterTurn(
      created.event.eventId,
      {
        exitCode: 1,
        signal: null,
        stdoutTail: '',
        stderrTail:
          'ERROR codex_core::session::session: failed to initialize thread persistence: thread-store conflict: thread sess-codex-locked-1 already has an active writer\n' +
          'Error: thread/resume: thread/resume failed: thread sess-codex-locked-1 already has an active writer (code -32600)',
        isTransientError: false
      },
      { origin: 'manual_chat' }
    )

    expect(updated?.runState).toBe('failed')
    expect(updated?.lastError).toBe('会话正在 Codex 原客户端打开中，请先关闭原窗口或切换会话')
    db.close()
  })
})
