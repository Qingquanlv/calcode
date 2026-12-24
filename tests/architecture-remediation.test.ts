import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AppCacheDb } from '../src/main/db/app-cache'
import { SettingsStore } from '../src/main/services/settings-store'
import { migrateLegacyUserData } from '../src/main/services/user-data-migration'
import { callChatCompletion } from '../src/main/services/openai-client'
import { AutomationOutboxService } from '../src/main/services/automation-outbox-service'
import { createDeterministicTriggerDispatcher } from '../src/main/services/deterministic-trigger-dispatcher'
import { TaskDeliveryVerifier } from '../src/main/services/task-delivery-verifier'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { inspectRemotePrByBranch } from '../src/main/services/project-git-service'

function createMemorySettingsStore(cache: AppCacheDb): SettingsStore {
  return new SettingsStore(cache, {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(plain, 'utf8'),
    decryptString: (buf) => buf.toString('utf8')
  })
}

describe('Architecture remediation regressions', () => {
  let tempDir: string
  let cache: AppCacheDb

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'calcode-arch-reg-'))
    cache = new AppCacheDb(join(tempDir, 'app-cache.sqlite'))
  })

  afterEach(() => {
    cache.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('falls back to enabled HTTP provider in resolveLlmCredentials when activeLlmProviderId is a local CLI agent', () => {
    const store = createMemorySettingsStore(cache)
    const savedSettings = store.saveLlmProvider({
      presetId: 'custom',
      authMode: 'api-key',
      name: 'Fallback OpenAI',
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'demo-key-value',
      models: ['gpt-4o-mini'],
      enabled: true
    })
    const savedId = savedSettings.llmProviders?.find((p) => p.name === 'Fallback OpenAI')?.id
    store.saveSettings({
      activeLlmProviderId: 'agent:codex',
      activeLlmModel: 'default'
    })

    const resolved = store.resolveLlmCredentials()
    expect(resolved).toMatchObject({
      providerId: savedId,
      baseUrl: 'https://api.example.test/v1',
      model: 'gpt-4o-mini',
      apiKey: 'demo-key-value'
    })
    // Explicit agent:* preferredProviderId still returns null (caller explicitly asked for CLI)
    expect(store.resolveLlmCredentials('agent:codex')).toBeNull()
  })

  it('migrates only allowlisted CalCode files and ignores Chromium databases, journals and caches', async () => {
    const legacyDir = join(tempDir, 'legacy')
    const currentDir = join(tempDir, 'current')
    mkdirSync(join(legacyDir, 'memory'), { recursive: true })
    mkdirSync(join(legacyDir, 'Cache'), { recursive: true })
    const legacyDb = new AppCacheDb(join(legacyDir, 'app-cache.sqlite'))
    legacyDb.upsertTag({ name: 'Migrated Tag' })
    legacyDb.close()

    writeFileSync(join(legacyDir, '.local-secret.key'), 'secret-key-bytes', 'utf8')
    writeFileSync(join(legacyDir, 'memory', 'MEMORY.md'), '# Notes\n', 'utf8')
    writeFileSync(join(legacyDir, 'Cookies'), 'chromium-cookie-db', 'utf8')
    writeFileSync(join(legacyDir, 'Cookies-journal'), 'journal', 'utf8')
    writeFileSync(join(legacyDir, 'Cache', 'blob'), 'cache-blob', 'utf8')

    await migrateLegacyUserData(legacyDir, currentDir)

    expect(existsSync(join(currentDir, 'app-cache.sqlite'))).toBe(true)
    expect(existsSync(join(currentDir, '.local-secret.key'))).toBe(true)
    expect(existsSync(join(currentDir, 'memory', 'MEMORY.md'))).toBe(true)
    expect(existsSync(join(currentDir, 'Cookies'))).toBe(false)
    expect(existsSync(join(currentDir, 'Cookies-journal'))).toBe(false)
    expect(existsSync(join(currentDir, 'Cache'))).toBe(false)
  })

  it('strips internal _toolName from wire messages in callChatCompletion', async () => {
    let capturedBody = ''
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      capturedBody = String(init?.body ?? '')
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'ok' } }]
      })
    })

    await callChatCompletion({
      baseUrl: 'https://api.example.test/v1',
      model: 'demo-model',
      apiKey: 'demo-key',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'tool', tool_call_id: 'call_1', content: '{}', _toolName: 'list_tasks' } as unknown as {
          role: 'tool'
          tool_call_id: string
          content: string
        }
      ],
      fetchFn
    })

    const parsed = JSON.parse(capturedBody) as { messages: Array<Record<string, unknown>> }
    expect(parsed.messages[1]).not.toHaveProperty('_toolName')
    expect(parsed.messages[1]).toMatchObject({ role: 'tool', tool_call_id: 'call_1', content: '{}' })
  })

  it('redacts secrets in outbox, holds pending replies as draft on binding downgrade, and preserves draft on transient send failure', async () => {
    const binding = cache.upsertGithubBinding({
      repo: 'org/repo',
      trustMode: 'auto',
      replyMode: 'auto',
      allowedHumans: ['alice']
    })
    const postedBodies: string[] = []
    let shouldFail = false
    const outbox = new AutomationOutboxService({
      cache,
      postGithubComment: async (input) => {
        postedBodies.push(input.body)
        if (shouldFail) return { ok: false, permanentGone: false, error: 'rate limited' }
        return { ok: true, url: 'https://github.com/org/repo/issues/1#issuecomment-1' }
      }
    })

    try {
      const syntheticToken = ['ghp', '_'.repeat(1), 'A'.repeat(36)].join('')
      const enq = outbox.enqueueReply({
        binding,
        id: 'result:secret-test',
        targetKind: 'issue_comment',
        targetNumber: 1,
        purpose: 'result',
        body: `Leak check: ${syntheticToken}`
      })
      expect(enq).not.toBeNull()
      expect(enq!.body).not.toContain(syntheticToken)

      // Downgrade binding to observe before flushDue runs -> must never post, and hold as draft rather than auto-withdrawing
      cache.upsertGithubBinding({ ...binding, trustMode: 'observe' })
      await outbox.flushDue()
      expect(postedBodies).toHaveLength(0)
      expect(cache.getOutboxItem('result:secret-test')?.status).toBe('draft')

      // Re-enable auto and verify approveAndSend returns ok=false on transient failure while keeping draft reviewable
      const autoBinding = cache.upsertGithubBinding({ ...binding, trustMode: 'auto', replyMode: 'draft' })
      const draft = outbox.enqueueReply({
        binding: autoBinding,
        id: 'result:draft-fail',
        targetKind: 'issue_comment',
        targetNumber: 2,
        purpose: 'result',
        body: 'Ready to post'
      })
      expect(draft?.status).toBe('draft')

      shouldFail = true
      const res = await outbox.approveAndSend('result:draft-fail')
      expect(res.ok).toBe(false)
      expect(res.errorCode).toBe('SEND_FAILED')
      expect(res.item?.status).toBe('draft')
      expect(res.item?.lastError).toBe('rate limited')

      // Deleting binding cascades to withdraw remaining unsent outbox items
      cache.deleteGithubBinding(autoBinding.id)
      expect(cache.getOutboxItem('result:draft-fail')?.status).toBe('withdrawn')
    } finally {
      outbox.stop()
    }
  })

  it('scopes deterministic trigger routing strictly to the bound repository and project', async () => {
    const projA = cache.upsertProjectByPath(join(tempDir, 'repo-a'), 'repo-a')
    const projB = cache.upsertProjectByPath(join(tempDir, 'repo-b'), 'repo-b')
    const bindingA = cache.upsertGithubBinding({
      repo: 'org/repo-a',
      projectId: projA.id,
      projectName: projA.name,
      projectPath: projA.rootPath,
      trustMode: 'auto',
      allowedHumans: ['alice']
    })

    // Active PR subtask belonging to unrelated repo B with the same PR number
    const workTaskService = new WorkTaskService({ cache })
    const foreign = workTaskService.createScheduledTask({
      title: 'Repo B subtask',
      tagName: 'Repo B secret task',
      projectId: projB.id,
      sourceKind: 'github',
      sourceRef: 'org/repo-a#10',
      autoCreateSession: false
    })
    cache.updateCalendarAutomationRuntime(foreign.event.eventId, {
      status: 'created',
      runState: 'in_review',
      createdSessionId: 'foreign-sess',
      prRepo: 'org/repo-a',
      prNumber: 10,
      prProvider: 'github',
      prState: 'open'
    })

    const { event } = cache.insertGithubTriggerEventIfNew({
      bindingId: bindingA.id,
      repo: bindingA.repo,
      externalId: 'org/repo-a:comment:10:1',
      threadId: 'org/repo-a#10',
      kind: 'comment',
      senderLogin: 'alice',
      senderType: 'human',
      addressed: true,
      title: 'Comment on repo A #10',
      body: 'Follow-up for repo A',
      url: 'https://github.com/org/repo-a/issues/10',
      labels: [],
      status: 'evaluating',
      decisionOutcome: null,
      decisionReason: null,
      eventAt: Date.now()
    })

    const attachSpy = vi.spyOn(workTaskService, 'attachToSubtask')
    const dispatch = createDeterministicTriggerDispatcher({ cache, workTaskService })
    const result = await dispatch({
      events: [event],
      binding: bindingA,
      config: cache.getGithubAutomationConfig()
    })

    expect(result).toMatchObject({ ok: true, action: 'ignored', calendarEventIds: [] })
    expect(attachSpy).not.toHaveBeenCalled()
    expect(cache.getCalendarAutomation(foreign.event.eventId)?.runState).toBe('in_review')
    expect(cache.getCalendarAutomation(foreign.event.eventId)?.closedAt).toBeNull()
  })

  it('blocks commit_and_push/create_pr without isolated worktree and preserves running state during CI self-heal', async () => {
    const projectDir = join(tempDir, 'main-repo')
    mkdirSync(projectDir, { recursive: true })
    const proj = cache.upsertProjectByPath(projectDir, 'main-repo')
    const binding = cache.upsertGithubBinding({
      repo: 'org/main-repo',
      projectId: proj.id,
      projectName: proj.name,
      projectPath: projectDir,
      trustMode: 'auto',
      allowedHumans: ['alice']
    })

    const workTaskService = new WorkTaskService({ cache })
    const created = workTaskService.createScheduledTask({
      title: 'No worktree subtask',
      tagName: 'Main repo task',
      projectId: proj.id,
      sourceKind: 'github',
      sourceRef: 'org/main-repo#55',
      createWorktree: false,
      autoCreateSession: false
    })

    const commitAndPush = vi.fn()
    const createPr = vi.fn()
    const verifier = new TaskDeliveryVerifier({
      cache,
      workTaskService,
      commitAndPush,
      createPr
    })

    const pushRes = await verifier.executePublishAction({
      eventId: created.event.eventId,
      action: 'commit_and_push'
    })
    expect(pushRes.ok).toBe(false)
    expect(commitAndPush).not.toHaveBeenCalled()

    const prRes = await verifier.executePublishAction({
      eventId: created.event.eventId,
      action: 'create_pr'
    })
    expect(prRes.ok).toBe(false)
    expect(createPr).not.toHaveBeenCalled()

    // Case C2: CI self-heal in progress on same headSha must keep runState === 'running'
    const wtDir = join(tempDir, 'wt-ci')
    mkdirSync(wtDir, { recursive: true })
    const wtTask = workTaskService.createScheduledTask({
      title: 'Fix feature',
      tagName: 'PR CI heal',
      projectId: proj.id,
      sourceKind: 'github',
      sourceRef: 'org/main-repo#56',
      agentTool: 'codex',
      createWorktree: true,
      baseBranch: 'main',
      autoCreateSession: false
    })
    cache.updateCalendarAutomationRuntime(wtTask.event.eventId, {
      status: 'created',
      runState: 'running',
      worktreePath: wtDir,
      worktreeBranch: 'calcode/fix-56',
      createdSessionId: 'sess-56',
      prNumber: 56,
      prUrl: 'https://github.com/org/main-repo/pull/56',
      prState: 'open',
      ciFixCount: 1,
      lastCiFailureSha: 'deadbeef1234'
    })

    const ciVerifier = new TaskDeliveryVerifier({
      cache,
      workTaskService,
      getWorktreeSummary: async () => ({
        exists: true,
        branch: 'calcode/fix-56',
        headSha: 'deadbeef1234',
        dirtyFiles: 0,
        aheadCount: 1,
        behindCount: 0
      }),
      inspectRemotePr: async () => ({
        found: true,
        number: 56,
        url: 'https://github.com/org/main-repo/pull/56',
        state: 'open',
        headSha: 'deadbeef1234',
        ciStatus: 'failing',
        failedChecks: ['unit-tests']
      })
    })

    const refreshed = await ciVerifier.reconcileSubtaskDelivery(wtTask.event.eventId)
    expect(refreshed?.runState).toBe('running')
    expect(binding.id).toBeTruthy()
  })

  it('rejects mismatched headRefName in inspectRemotePrByBranch to prevent spoofed PR numbers', async () => {
    const fact = await inspectRemotePrByBranch({
      provider: 'github',
      repo: 'org/repo',
      branchName: 'calcode/real-branch',
      prNumber: 99,
      execFn: async () => ({
        stdout: JSON.stringify({
          number: 99,
          url: 'https://github.com/org/repo/pull/99',
          state: 'MERGED',
          headRefName: 'someone-elses-merged-branch',
          headRefOid: 'abc123',
          statusCheckRollup: []
        }),
        stderr: ''
      })
    })
    expect(fact.found).toBe(false)
    expect(fact.number).toBeNull()
  })

  it('cancels active Turn 1 launch and marks tagged subtask cancelled on stopTagTasks', async () => {
    const cancelLaunchSession = vi.fn(() => ({ ok: true }))
    const onTurnCompleted = vi.fn()
    const service = new WorkTaskService({
      cache,
      cancelLaunchSession,
      onTurnCompleted
    })

    const created = service.createScheduledTask({
      title: 'Queued subtask',
      tagName: 'Cancellable Tag',
      agentTool: 'codex',
      autoCreateSession: true
    })
    cache.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'queued',
      runState: 'queued',
      createdSessionId: 'turn1-sess'
    })

    const stopRes = await service.stopTagTasks(created.tag!.id, 'cancelled by user')
    expect(stopRes.ok).toBe(true)
    expect(stopRes.stoppedSubtasks).toBe(1)
    expect(cancelLaunchSession).toHaveBeenCalledWith({ tool: 'codex', sessionId: 'turn1-sess' })
    expect(cache.getCalendarAutomation(created.event.eventId)).toMatchObject({
      status: 'pending',
      runState: 'cancelled',
      closedReason: 'cancelled by user'
    })
  })
})
