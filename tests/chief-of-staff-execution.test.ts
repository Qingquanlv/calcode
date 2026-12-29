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
import { readProfile } from '../src/main/services/workbench'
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
})
