import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { executeCalCodeTool, type ToolExecutionContext } from '../src/main/services/calcode-tools'
import { SettingsStore } from '../src/main/services/settings-store'
import {
  evaluateLowRiskAutoReply,
  MAX_CONSECUTIVE_AUTO_REPLIES_PER_SESSION,
  TriageQueueService
} from '../src/main/services/triage-queue-service'
import { WorkTaskService } from '../src/main/services/work-task-service'
import { confirmPlanRevision, getPlan } from '../src/main/services/tag-plan'
import { readProfile, saveProfile } from '../src/main/services/workbench'
import { setLanguagePreference } from '../src/shared/i18n'
import type { GanttRow } from '../src/shared/types'

const tempDirs: string[] = []

function createDb(): AppCacheDb {
  const dir = mkdtempSync(join(tmpdir(), 'calcode-cos-exec-'))
  tempDirs.push(dir)
  return new AppCacheDb(join(dir, 'cache.sqlite'))
}

function makeToolCtx(
  db: AppCacheDb,
  overrides: Partial<ToolExecutionContext> = {}
): ToolExecutionContext {
  const settingsStore = new SettingsStore(db)
  const now = new Date('2026-12-29T15:00:00+08:00').getTime()
  return {
    cache: db,
    settingsStore,
    defaultWindowStart: now - 3600_000,
    defaultWindowEnd: now + 6 * 3600_000,
    nowMs: now,
    getBoard: vi.fn().mockResolvedValue({ rows: [], projects: [], windowStart: now, windowEnd: now }),
    getSessionDetail: vi.fn().mockResolvedValue({ state: null, summary: null }),
    searchSessions: vi.fn().mockResolvedValue([]),
    seenRows: new Map(),
    calendarActions: [],
    undoEntries: [],
    loadedSkill: null,
    createdCalendarEventIds: [],
    ...overrides
  }
}

function makeQuestioningRow(now: number, overrides: Partial<GanttRow> = {}): GanttRow {
  return {
    rowId: 'task-q-1::codex::sess-q-1',
    taskKey: 'task-q-1',
    taskTitle: '调研 Orca API 用量采集',
    projectId: null,
    projectName: 'calcode',
    tool: 'codex',
    sessionId: 'sess-q-1',
    sessionTitle: '调研 Orca API 用量采集',
    status: 'questioning',
    priority: 'P1',
    sourceKind: 'manual',
    startedAt: now - 15 * 60_000,
    endedAt: now - 2 * 60_000,
    plannedBlocks: [],
    turns: [
      {
        turnIndex: 1,
        userSentAt: now - 10 * 60_000,
        assistantReplyAt: now - 2 * 60_000,
        blueEndAt: now - 2 * 60_000,
        userPreview: '调研 Orca 底栏配额统计实现',
        userText: '调研 Orca 底栏配额统计实现',
        assistantPreview: '是否先按现有 Provider 列表补齐 5h 与周配额字段并继续写单测？',
        assistantText: '是否先按现有 Provider 列表补齐 5h 与周配额字段并继续写单测？',
        isQuestioningBack: true
      }
    ],
    bindingSource: 'auto',
    multipleSessions: false,
    ...overrides
  }
}

function linkManagedStep(db: AppCacheDb, row: GanttRow, now: number) {
  const tag = db.upsertTag({ name: 'Managed', projectId: null, handoffMode: 'managed', orchestrationState: 'active' })
  const { event } = new WorkTaskService({ cache: db, now: () => now }).createScheduledTask({
    tagId: tag.id, title: row.taskTitle, agentTool: 'codex', startAt: now - 60_000, endAt: now + 60_000
  }, 'auto')
  db.updateCalendarAutomationRuntime(event.eventId, {
    status: 'created', runState: 'ready', createdSessionId: row.sessionId
  })
}

afterEach(() => {
  vi.useRealTimers()
  setLanguagePreference('system')
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Chief of Staff execution tools & low-risk auto-reply', () => {
  it('delegate_tag_goal creates a managed Tag and reports queue admission without claiming a session started', async () => {
    setLanguagePreference('zh-CN')
    const db = createDb()
    const requestTick = vi.fn()
    const onAutomationSaved = vi.fn()
    const onTagPlanChanged = vi.fn()
    const ctx = makeToolCtx(db, {
      calendarSessionScheduler: { requestTick } as unknown as ToolExecutionContext['calendarSessionScheduler'],
      onTagPlanChanged,
      onAutomationSaved
    })

    const res = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: 'API 与智能体配额统计',
        goal: '参考 Orca 在底部状态栏展示每个 API 与智能体的配额/用量统计',
        criteria: '支持展示 5h/周用量与重置倒计时，含完整单测',
        handoffMode: 'managed',
        autoLaunch: true,
        steps: [
          {
            title: '步骤 1：调研 Orca 与本机 Provider 配额来源',
            criteria: '输出各 Provider 配额读取方案',
            agentTool: 'codex',
            durationMin: 30,
            gate: 'auto',
            after: []
          },
          {
            title: '步骤 2：实现后端统计聚合服务与 IPC',
            criteria: '完成主进程轮询与 IPC 接口及单测',
            agentTool: 'codex',
            durationMin: 45,
            gate: 'auto',
            after: [1]
          },
          {
            title: '步骤 3：实现底部用量状态栏 UI 并回归验证',
            criteria: '完成 UI 展示与全量 npm run check',
            agentTool: 'codex',
            durationMin: 45,
            gate: 'human',
            after: [2]
          }
        ]
      },
      ctx
    )

    expect(res.ok).toBe(true)
    const payload = res.result as {
      mode: string
      tagId: string
      eventIds: string[]
      steps: Array<{ launchMode: string; gate: string; dependsOn: string[] }>
    }
    expect(payload.mode).toBe('launched')
    expect(res.result).toMatchObject({
      steps: [{ dispatchState: 'queued' }, { dispatchState: 'waiting_dependency' }, { dispatchState: 'waiting_dependency' }]
    })
    expect(onTagPlanChanged).toHaveBeenCalledExactlyOnceWith(payload.tagId)
    expect(payload.eventIds).toHaveLength(3)
    expect(payload.steps[0].launchMode).toBe('immediate')
    expect(payload.steps[0].gate).toBe('auto')
    expect(payload.steps[1].launchMode).toBe('scheduled')
    expect(payload.steps[1].dependsOn).toEqual([payload.eventIds[0]])
    expect(payload.steps[2].gate).toBe('human')
    expect(payload.steps[2].dependsOn).toEqual([payload.eventIds[1]])

    const tag = db.getTag(payload.tagId)!
    expect(tag.name).toBe('API 与智能体配额统计')
    expect(tag.goal).toContain('参考 Orca')
    expect(tag.acceptanceCriteria).toContain('重置倒计时')
    expect(tag.handoffMode).toBe('managed')
    expect(tag.orchestrationState).toBe('active')

    const profile = readProfile(db, `tag:${tag.id}`)
    expect(profile.context).toContain('参考 Orca')
    expect(profile.criteria).toContain('重置倒计时')

    // Verify gate markers stored on calendar event notes so TagChainingCoordinator can auto-advance steps 1 & 2
    const events = db.getEffectiveCalendarEvents(new Set(payload.eventIds))
    const byId = new Map(events.map((e) => [e.eventId, e]))
    expect(byId.get(payload.eventIds[0])?.notes).toContain('[托管串联·主会话自动放行]')
    expect(byId.get(payload.eventIds[1])?.notes).toContain('[托管串联·主会话自动放行]')
    expect(byId.get(payload.eventIds[2])?.notes).toContain('[关键节点·需人工确认]')

    expect(requestTick).toHaveBeenCalledTimes(1)
    expect(onAutomationSaved).toHaveBeenCalledTimes(1)
    expect(ctx.calendarActions).toHaveLength(3)
    expect(ctx.undoEntries).toHaveLength(3)

    const tagHistory = db.listTaskChatMessages({ limit: 5, threadId: `tag:${tag.id}` })
    expect(tagHistory.some((m) => m.content.includes('[幕僚长立项]'))).toBe(true)
    expect(tagHistory[0].content).toContain('等待调度')

    db.close()
  })

  it('advance_pending_subsessions lists pending items, auto-replies safe instructions, and blocks dangerous commands', async () => {
    setLanguagePreference('zh-CN')
    const db = createDb()
    const now = new Date('2026-12-29T15:00:00+08:00').getTime()
    const settingsStore = new SettingsStore(db)
    const row = makeQuestioningRow(now)
    linkManagedStep(db, row, now)
    const sendSessionMessage = vi.fn().mockReturnValue({ ok: true })
    const recordMainChatReceipt = vi.fn().mockReturnValue({ ok: true, messageId: 'rcpt-1' })

    const triage = new TriageQueueService({
      cache: db,
      settingsStore,
      getBoardRows: () => [row],
      getSessionDetail: async () => ({ state: null }),
      sendSessionMessage,
      recordMainChatReceipt,
      now: () => now
    })
    const ctx = makeToolCtx(db, { settingsStore, triageQueueService: triage, nowMs: now })

    const listRes = await executeCalCodeTool('advance_pending_subsessions', { action: 'list' }, ctx)
    expect(listRes.ok).toBe(true)
    const listed = listRes.result as { count: number; items: Array<{ itemId: string }> }
    expect(listed.count).toBe(1)

    const suggested = '先按现有 Provider 列表补齐 5h 与周配额字段并继续补单测，不用停。'
    db.saveTriageAnalysis('codex', 'sess-q-1', triage.listQueue()[0].lastMessageTs, {
      blockerSummary: '等待回复', riskLevel: 'low', riskReason: '本地验证', recommendedReply: suggested,
      quickOptions: [], analyzedAt: now
    })
    // Only the evaluated low-risk recommendation can be relayed.
    const blockedRes = await executeCalCodeTool(
      'advance_pending_subsessions',
      {
        action: 'reply',
        itemId: listed.items[0].itemId,
        replyText: '直接 git push --force 覆盖远端分支'
      },
      ctx
    )
    expect(blockedRes.ok).toBe(false)
    expect(sendSessionMessage).not.toHaveBeenCalled()

    // Safe routine reply dispatches cleanly with decidedBy='auto_orchestrator'
    const okRes = await executeCalCodeTool(
      'advance_pending_subsessions',
      {
        action: 'reply',
        itemId: listed.items[0].itemId,
        replyText: suggested,
        reason: '低风险常规确认'
      },
      ctx
    )
    expect(okRes.ok).toBe(true)
    expect(sendSessionMessage).toHaveBeenCalledTimes(1)
    expect(recordMainChatReceipt).toHaveBeenCalledWith(
      expect.objectContaining({ decidedBy: 'auto_orchestrator' })
    )

    db.close()
  })

  it('TriageQueueService auto-replies low-risk questioning items when enableBackgroundAutoAdvance is enabled, while guarding medium/high risk and cap', async () => {
    setLanguagePreference('zh-CN')
    // Unit-check the pure guardrail matrix first
    const baseItem = {
      category: 'questioning' as const,
      hasSession: true,
      canDirectReply: true,
      tool: 'codex' as const,
      latestPromptSnippet: '是否继续按默认配置补齐单测？',
      lastReplyError: null
    }
    expect(
      evaluateLowRiskAutoReply(baseItem, { riskLevel: 'low', recommendedReply: '按默认配置继续补齐单测。' }, 0)
    ).toEqual({ allowed: true, reason: 'low_risk_auto_reply' })
    expect(
      evaluateLowRiskAutoReply(baseItem, { riskLevel: 'medium', recommendedReply: '继续执行' }, 0).allowed
    ).toBe(false)
    expect(
      evaluateLowRiskAutoReply(
        { ...baseItem, category: 'ready_review' },
        { riskLevel: 'low', recommendedReply: '验收通过' },
        0
      ).allowed
    ).toBe(false)
    expect(
      evaluateLowRiskAutoReply(
        baseItem,
        { riskLevel: 'low', recommendedReply: '执行 git push 发布到线上' },
        0
      ).allowed
    ).toBe(false)
    expect(
      evaluateLowRiskAutoReply(
        baseItem,
        { riskLevel: 'low', recommendedReply: '继续执行' },
        MAX_CONSECUTIVE_AUTO_REPLIES_PER_SESSION
      ).reason
    ).toBe('cap_reached')

    // A background board update, not a user-requested analysis, triggers auto-reply.
    const db = createDb()
    const now = new Date('2026-12-29T15:00:00+08:00').getTime()
    const settingsStore = new SettingsStore(db, {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8')
    })
    settingsStore.saveSettings({
      baseUrl: 'https://api.example.com/v1',
      model: 'gpt-test',
      apiKey: 'sk-test-key'
    })
    const row = makeQuestioningRow(now)
    linkManagedStep(db, row, now)
    const sendSessionMessage = vi.fn().mockReturnValue({ ok: true })
    const sendNotification = vi.fn()
    const recordMainChatReceipt = vi.fn().mockReturnValue({ ok: true, messageId: 'auto-rcpt-1' })

    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                blockerSummary: '子智能体确认是否先补齐 5h/周配额字段并写单测',
                riskLevel: 'low',
                riskReason: '纯本地代码与单测确认',
                recommendedReply: '先按现有 Provider 列表补齐 5h 与周配额字段并继续写单测。',
                quickOptions: [
                  {
                    label: '按默认方案继续',
                    description: '先补字段与单测',
                    reply: '先按现有 Provider 列表补齐 5h 与周配额字段并继续写单测。',
                    recommended: true
                  }
                ]
              })
            }
          }
        ]
      })
    }) as unknown as typeof fetch

    const triage = new TriageQueueService({
      cache: db,
      settingsStore,
      getBoardRows: () => [row],
      getSessionDetail: async () => ({ state: null }),
      sendSessionMessage,
      recordMainChatReceipt,
      sendNotification,
      enableBackgroundAutoAdvance: true,
      fetchFn,
      now: () => now
    })

    vi.useFakeTimers()
    triage.notifyBoardUpdated()
    await vi.advanceTimersByTimeAsync(1500)
    expect(fetchFn).toHaveBeenCalledOnce()
    expect(sendSessionMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'codex',
        sessionId: 'sess-q-1',
        text: '先按现有 Provider 列表补齐 5h 与周配额字段并继续写单测。'
      })
    )
    expect(recordMainChatReceipt).toHaveBeenCalledWith(
      expect.objectContaining({
        decidedBy: 'auto_orchestrator',
        optionKey: 'AUTO'
      })
    )
    expect(sendNotification).toHaveBeenCalledTimes(1)

    db.close()
  })

  it('delegate_tag_goal resolves a project name passed in projectId without failing the first tool call', async () => {
    const db = createDb()
    const proj = db.upsertProjectByPath('/tmp/calcode-proj-test', 'calcode')
    const ctx = makeToolCtx(db)
    const res = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: '项目名容错测试',
        goal: '验证 projectId 传入项目名时不报错',
        projectId: 'calcode',
        autoLaunch: true,
        steps: [{ title: '步骤 1', criteria: '完成验证', agentTool: 'codex', after: [] }]
      },
      ctx
    )
    expect(res.ok).toBe(true)
    const payload = res.result as { projectId: string; projectName: string }
    expect(payload.projectId).toBe(proj.id)
    expect(payload.projectName).toBe('calcode')
    db.close()
  })

  it('delegate_tag_goal propagates explicit and inherited agentModel and agentEffort to scheduled tasks', async () => {
    const db = createDb()
    const settingsStore = new SettingsStore(db)
    settingsStore.saveSettings({
      activeLlmProviderId: 'agent:agy',
      activeLlmModel: 'gemini-4-neon',
      activeLlmEffort: 'high'
    })
    const ctx = makeToolCtx(db, { settingsStore })

    // 1. Explicit top-level & per-step model/effort (including AGY Client alias)
    const explicitRes = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: 'AGY Client 模型透传',
        goal: '验证幕僚长立项能透传 agentModel 和 agentEffort',
        agentTool: 'agy client',
        agentModel: 'gemini-4-neon',
        agentEffort: 'high',
        autoLaunch: true,
        steps: [
          { title: '步骤 1：实施改动', criteria: '提交改动并验证', gate: 'auto', after: [] },
          {
            title: '步骤 2：Codex 交叉审查',
            criteria: '独立验收',
            agentTool: 'codex',
            agentModel: 'gpt-6.3-astra',
            agentEffort: 'xhigh',
            gate: 'human',
            after: [1]
          }
        ]
      },
      ctx
    )
    expect(explicitRes.ok).toBe(true)
    const explicitPayload = explicitRes.result as {
      eventIds: string[]
      steps: Array<{ agentTool: string; agentModel: string | null; agentEffort: string | null }>
    }
    expect(explicitPayload.steps[0]).toMatchObject({
      agentTool: 'antigravity',
      agentModel: 'gemini-4-neon',
      agentEffort: 'high'
    })
    expect(explicitPayload.steps[1]).toMatchObject({
      agentTool: 'codex',
      agentModel: 'gpt-6.3-astra',
      agentEffort: 'xhigh'
    })
    expect(db.getCalendarAutomation(explicitPayload.eventIds[0])).toMatchObject({
      agentTool: 'antigravity',
      agentModel: 'gemini-4-neon',
      agentEffort: 'high'
    })
    expect(db.getCalendarAutomation(explicitPayload.eventIds[1])).toMatchObject({
      agentTool: 'codex',
      agentModel: 'gpt-6.3-astra',
      agentEffort: 'xhigh'
    })

    // 2. Inheritance: AGY Client inherits matching activeLlm (agent:agy), while Codex does NOT inherit AGY model
    const inheritedRes = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: 'AGY 继承与跨厂商隔离',
        goal: '验证模型继承且不跨智能体串用模型名',
        autoLaunch: true,
        steps: [
          { title: '步骤 A：AGY Client', criteria: '执行 A', agentTool: 'antigravity', gate: 'auto', after: [] },
          { title: '步骤 B：Codex', criteria: '执行 B', agentTool: 'codex', gate: 'human', after: [1] }
        ]
      },
      ctx
    )
    expect(inheritedRes.ok).toBe(true)
    const inheritedIds = (inheritedRes.result as { eventIds: string[] }).eventIds
    expect(db.getCalendarAutomation(inheritedIds[0])).toMatchObject({
      agentTool: 'antigravity',
      agentModel: 'gemini-4-neon',
      agentEffort: 'high'
    })
    expect(db.getCalendarAutomation(inheritedIds[1])).toMatchObject({
      agentTool: 'codex',
      agentModel: null,
      agentEffort: null
    })

    // 3. Invalid agentEffort is rejected cleanly
    const invalidRes = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: '非法推理强度',
        goal: '应拒绝非法 effort',
        autoLaunch: true,
        steps: [{ title: '步骤 1', criteria: '验证', agentTool: 'antigravity', agentEffort: 'turbo', after: [] }]
      },
      ctx
    )
    expect(invalidRes.ok).toBe(false)

    db.close()
  })

  it('delegate_tag_goal detects the real Git default branch instead of hardcoding main', async () => {
    const db = createDb()
    const repoDir = mkdtempSync(join(tmpdir(), 'calcode-master-repo-'))
    tempDirs.push(repoDir)
    execFileSync('git', ['init', '-b', 'master'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '--allow-empty', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

    const proj = db.upsertProjectByPath(repoDir, 'master-repo')
    const ctx = makeToolCtx(db)
    const res = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: 'Master 默认分支测试',
        goal: '验证非 main 默认分支的 Git 仓库能正确设置 baseBranch',
        projectId: proj.id,
        autoLaunch: true,
        steps: [{ title: '步骤 1', criteria: '验收', agentTool: 'antigravity', after: [] }]
      },
      ctx
    )
    expect(res.ok).toBe(true)
    const [eventId] = (res.result as { eventIds: string[] }).eventIds
    expect(db.getCalendarAutomation(eventId)).toMatchObject({
      createWorktree: true,
      baseBranch: 'master'
    })
    db.close()
  })

  it('TriageQueueService forwards activeLlmEffort when analyzing via CLI chat transport', async () => {
    const db = createDb()
    const now = new Date('2026-12-29T15:00:00+08:00').getTime()
    const settingsStore = new SettingsStore(db)
    settingsStore.saveSettings({
      activeLlmProviderId: 'agent:agy',
      activeLlmModel: 'gemini-4-neon',
      activeLlmEffort: 'high'
    })
    const row = makeQuestioningRow(now)
    const cliChatCompletionFn = vi.fn().mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              blockerSummary: '等待确认',
              riskLevel: 'low',
              riskReason: '本地测试',
              recommendedReply: '继续执行',
              quickOptions: [{ label: '继续', description: '继续执行', reply: '继续执行', recommended: true }]
            })
          }
        }
      ]
    })

    const triage = new TriageQueueService({
      cache: db,
      settingsStore,
      getBoardRows: () => [row],
      getSessionDetail: async () => ({ state: null }),
      sendSessionMessage: vi.fn().mockReturnValue({ ok: true }),
      cliChatCompletionFn,
      now: () => now
    })
    const res = await triage.analyzeItem({ tool: 'codex', sessionId: row.sessionId! })
    expect(res.ok).toBe(true)
    expect(cliChatCompletionFn).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'agy',
        model: 'gemini-4-neon',
        effort: 'high'
      })
    )
    db.close()
  })

  it('does not leak top-level agentModel across mismatched step agentTool and preserves explicit default/null reset on draft confirm', async () => {
    const db = createDb()
    const settingsStore = new SettingsStore(db)
    settingsStore.saveSettings({
      activeLlmProviderId: 'agent:agy',
      activeLlmModel: 'gemini-4-neon',
      activeLlmEffort: 'high'
    })
    const ctx = makeToolCtx(db, { settingsStore })

    // 1. Top-level agentModel/agentEffort without top-level agentTool must NOT leak into a step that overrides agentTool
    const noTopAgentRes = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: '无顶层 agentTool 隔离测试',
        goal: '验证顶层模型不会串到显式切换了 agentTool 的步骤',
        agentModel: 'gpt-6.3-astra',
        agentEffort: 'xhigh',
        autoLaunch: true,
        steps: [
          { title: '步骤 1：沿用默认 agent', criteria: '执行 1', gate: 'auto', after: [] },
          { title: '步骤 2：显式切换 Claude Code', criteria: '执行 2', agentTool: 'claude-code', gate: 'human', after: [1] }
        ]
      },
      ctx
    )
    expect(noTopAgentRes.ok).toBe(true)
    const noTopIds = (noTopAgentRes.result as { eventIds: string[] }).eventIds
    expect(db.getCalendarAutomation(noTopIds[0])).toMatchObject({
      agentTool: 'codex',
      agentModel: 'gpt-6.3-astra',
      agentEffort: 'xhigh'
    })
    expect(db.getCalendarAutomation(noTopIds[1])).toMatchObject({
      agentTool: 'claude-code',
      agentModel: null,
      agentEffort: null
    })

    // 2. Explicit "default" / null reset in draft must NOT be overwritten by activeLlm on confirmPlanRevision
    const draftRes = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: '显式清空模型草案确认测试',
        goal: '验证草案中显式指定 default/null 后确认排期不会被回填继承模型',
        agentTool: 'antigravity',
        autoLaunch: false,
        steps: [
          {
            title: '步骤 A：显式 default',
            criteria: '使用智能体默认模型',
            agentModel: 'default',
            agentEffort: 'default',
            gate: 'auto',
            after: []
          },
          {
            title: '步骤 B：显式 null',
            criteria: '使用智能体默认模型',
            agentModel: null,
            agentEffort: null,
            gate: 'human',
            after: [1]
          }
        ]
      },
      ctx
    )
    expect(draftRes.ok).toBe(true)
    const draftPayload = draftRes.result as { tagId: string; planId: string }
    const draft = getPlan(db, draftPayload.tagId)
    expect(draft?.steps[0]).toMatchObject({ agentTool: 'antigravity', agentModel: null, agentEffort: null })
    expect(draft?.steps[1]).toMatchObject({ agentTool: 'antigravity', agentModel: null, agentEffort: null })

    const confirmed = confirmPlanRevision(
      db,
      { tagId: draftPayload.tagId, planId: draftPayload.planId, action: 'schedule' },
      'Work',
      ctx.nowMs,
      null,
      {
        activeLlm: {
          activeLlmProviderId: 'agent:agy',
          activeLlmModel: 'gemini-4-neon',
          activeLlmEffort: 'high'
        }
      }
    )
    expect(confirmed.status).toBe('confirmed')
    expect(db.getCalendarAutomation(confirmed.eventIds[0])).toMatchObject({
      agentTool: 'antigravity',
      agentModel: null,
      agentEffort: null
    })
    expect(db.getCalendarAutomation(confirmed.eventIds[1])).toMatchObject({
      agentTool: 'antigravity',
      agentModel: null,
      agentEffort: null
    })
    db.close()
  })

  it('TriageQueueService does not borrow global activeLlmModel or activeLlmEffort when scoped profile targets another CLI provider', async () => {
    const db = createDb()
    const now = new Date('2026-12-29T15:00:00+08:00').getTime()
    const settingsStore = new SettingsStore(db)
    settingsStore.saveSettings({
      activeLlmProviderId: 'agent:agy',
      activeLlmModel: 'gemini-4-neon',
      activeLlmEffort: 'high'
    })
    const tag = db.upsertTag({ name: 'Codex Tag', projectId: null, handoffMode: 'managed', orchestrationState: 'active' })
    saveProfile(db, `tag:${tag.id}`, {
      context: '',
      criteria: '',
      model: { provider: 'agent:codex', name: 'default' }
    })
    const row = makeQuestioningRow(now, { tagId: tag.id, tagName: tag.name })
    const cliChatCompletionFn = vi.fn().mockResolvedValue({
      choices: [
        {
          message: {
            content: JSON.stringify({
              blockerSummary: '等待确认',
              riskLevel: 'low',
              riskReason: '本地测试',
              recommendedReply: '继续执行',
              quickOptions: [{ label: '继续', description: '继续执行', reply: '继续执行', recommended: true }]
            })
          }
        }
      ]
    })

    const triage = new TriageQueueService({
      cache: db,
      settingsStore,
      getBoardRows: () => [row],
      getSessionDetail: async () => ({ state: null }),
      sendSessionMessage: vi.fn().mockReturnValue({ ok: true }),
      cliChatCompletionFn,
      now: () => now
    })
    const res = await triage.analyzeItem({ tool: 'codex', sessionId: row.sessionId! })
    expect(res.ok).toBe(true)
    expect(cliChatCompletionFn).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'codex',
        model: undefined,
        effort: undefined
      })
    )
    db.close()
  })
})
