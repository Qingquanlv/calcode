import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { executeCalCodeTool, type ToolExecutionContext } from '../src/main/services/calcode-tools'
import { SettingsStore } from '../src/main/services/settings-store'
import { TriageQueueService } from '../src/main/services/triage-queue-service'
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

afterEach(() => {
  vi.useRealTimers()
  setLanguagePreference('system')
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Chief of Staff execution tools & low-risk guardrails', () => {
  it('delegate_tag_goal creates a lightweight Tag with flat dependent tasks and forwards executionSkill', async () => {
    setLanguagePreference('zh-CN')
    const db = createDb()
    const requestTick = vi.fn()
    const onAutomationSaved = vi.fn()
    const ctx = makeToolCtx(db, {
      calendarSessionScheduler: { requestTick } as unknown as ToolExecutionContext['calendarSessionScheduler'],
      onAutomationSaved
    })

    const res = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: 'API 与智能体配额统计',
        goal: '参考 Orca 在底部状态栏展示每个 API 与智能体的配额/用量统计',
        criteria: '支持展示 5h/周用量与重置倒计时，含完整单测',
        executionSkill: 'superpowers:brainstorming',
        steps: [
          {
            title: '步骤 1：调研 Orca 与本机 Provider 配额来源',
            criteria: '输出各 Provider 配额读取方案',
            agentTool: 'codex',
            durationMin: 30,
            after: []
          },
          {
            title: '步骤 2：实现后端统计聚合服务与 IPC',
            criteria: '完成主进程轮询与 IPC 接口及单测',
            agentTool: 'codex',
            executionSkill: 'tdd',
            durationMin: 45,
            after: [1]
          },
          {
            title: '步骤 3：实现底部用量状态栏 UI 并回归验证',
            criteria: '完成 UI 展示与全量 npm run check',
            agentTool: 'codex',
            executionSkill: '',
            durationMin: 45,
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
      steps: Array<{
        launchMode: string
        dispatchState: string
        executionSkill: string | null
        dependsOn: string[]
      }>
    }
    expect(payload.mode).toBe('launched')
    expect(payload.eventIds).toHaveLength(3)
    expect(payload.steps).toMatchObject([
      {
        launchMode: 'immediate',
        dispatchState: 'queued',
        executionSkill: 'superpowers:brainstorming',
        dependsOn: []
      },
      {
        launchMode: 'scheduled',
        dispatchState: 'waiting_dependency',
        executionSkill: 'tdd',
        dependsOn: [payload.eventIds[0]]
      },
      {
        launchMode: 'scheduled',
        dispatchState: 'waiting_dependency',
        executionSkill: null,
        dependsOn: [payload.eventIds[1]]
      }
    ])

    const tag = db.getTag(payload.tagId)!
    expect(tag.name).toBe('API 与智能体配额统计')

    // Dependent steps enable allowEarlyStart so human acceptance of upstream immediately unlocks downstream
    expect(db.getCalendarAutomation(payload.eventIds[0])).toMatchObject({
      allowEarlyStart: false,
      executionSkill: 'superpowers:brainstorming',
      dependsOnEventIds: []
    })
    expect(db.getCalendarAutomation(payload.eventIds[1])).toMatchObject({
      allowEarlyStart: true,
      executionSkill: 'tdd',
      dependsOnEventIds: [payload.eventIds[0]]
    })
    expect(db.getCalendarAutomation(payload.eventIds[2])).toMatchObject({
      allowEarlyStart: true,
      executionSkill: null,
      dependsOnEventIds: [payload.eventIds[1]]
    })

    // Goal context is folded into step notes, and no legacy managed markers or tag:* posts exist
    const events = db.getEffectiveCalendarEvents(new Set(payload.eventIds))
    for (const ev of events) {
      expect(ev.notes ?? '').toContain('参考 Orca')
      expect(ev.notes ?? '').not.toContain('托管串联')
    }
    expect(db.listTaskChatMessages({ limit: 5, threadId: `tag:${tag.id}` })).toHaveLength(0)

    expect(requestTick).toHaveBeenCalledTimes(1)
    expect(onAutomationSaved).toHaveBeenCalledTimes(1)
    expect(ctx.calendarActions).toHaveLength(3)
    expect(ctx.undoEntries).toHaveLength(3)

    db.close()
  })

  it('advance_pending_subsessions lists pending items read-only and rejects non-list mutations', async () => {
    setLanguagePreference('zh-CN')
    const db = createDb()
    const now = new Date('2026-12-29T15:00:00+08:00').getTime()
    const settingsStore = new SettingsStore(db)
    const row = makeQuestioningRow(now)
    const sendSessionMessage = vi.fn().mockReturnValue({ ok: true })

    const triage = new TriageQueueService({
      cache: db,
      settingsStore,
      getBoardRows: () => [row],
      getSessionDetail: async () => ({ state: null }),
      sendSessionMessage,
      now: () => now
    })
    const ctx = makeToolCtx(db, { settingsStore, triageQueueService: triage, nowMs: now })

    const listRes = await executeCalCodeTool('advance_pending_subsessions', { action: 'list' }, ctx)
    expect(listRes.ok).toBe(true)
    const listed = listRes.result as { count: number; items: Array<{ itemId: string }> }
    expect(listed.count).toBe(1)

    const replyRes = await executeCalCodeTool(
      'advance_pending_subsessions',
      {
        action: 'reply',
        itemId: listed.items[0].itemId,
        replyText: '继续执行'
      },
      ctx
    )
    expect(replyRes.ok).toBe(false)
    expect((replyRes.result as { error: string }).error).toContain('待决策卡片')
    expect(sendSessionMessage).not.toHaveBeenCalled()

    db.close()
  })

  it('allows reusing historically closed tags from pre-slimming SQLite databases without throwing', async () => {
    const db = createDb()
    const tag = db.upsertTag({ name: '历史已收口标签', projectId: null })
    // Simulate legacy DB row that still has closed_at / orchestration_state='closed'
    const rawDb = (db as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
    rawDb
      .prepare(`UPDATE tags SET closed_at = ?, orchestration_state = 'closed' WHERE id = ?`)
      .run(Date.now() - 86_400_000, tag.id)

    const ctx = makeToolCtx(db)
    const res = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: '历史已收口标签',
        goal: '验证历史已收口标签仍可作为轻量分组标签继续新建任务',
        steps: [{ title: '步骤 1：回归验证', criteria: '成功建单', agentTool: 'codex', after: [] }]
      },
      ctx
    )
    expect(res.ok).toBe(true)
    const payload = res.result as { tagId: string; eventIds: string[] }
    expect(payload.tagId).toBe(tag.id)
    expect(payload.eventIds).toHaveLength(1)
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

    const explicitRes = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: 'AGY Client 模型透传',
        goal: '验证幕僚长立项能透传 agentModel 和 agentEffort',
        agentTool: 'agy client',
        agentModel: 'gemini-4-neon',
        agentEffort: 'high',
        steps: [
          { title: '步骤 1：实施改动', criteria: '提交改动并验证', after: [] },
          {
            title: '步骤 2：Codex 交叉审查',
            criteria: '独立验收',
            agentTool: 'codex',
            agentModel: 'gpt-6.3-astra',
            agentEffort: 'xhigh',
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

    const inheritedRes = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: 'AGY 继承与跨厂商隔离',
        goal: '验证模型继承且不跨智能体串用模型名',
        steps: [
          { title: '步骤 A：AGY Client', criteria: '执行 A', agentTool: 'antigravity', after: [] },
          { title: '步骤 B：Codex', criteria: '执行 B', agentTool: 'codex', after: [1] }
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

    const invalidRes = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: '非法推理强度',
        goal: '应拒绝非法 effort',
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

  it('does not leak top-level agentModel across mismatched step agentTool and honors explicit default/null reset', async () => {
    const db = createDb()
    const settingsStore = new SettingsStore(db)
    settingsStore.saveSettings({
      activeLlmProviderId: 'agent:agy',
      activeLlmModel: 'gemini-4-neon',
      activeLlmEffort: 'high'
    })
    const ctx = makeToolCtx(db, { settingsStore })

    const noTopAgentRes = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: '无顶层 agentTool 隔离测试',
        goal: '验证顶层模型不会串到显式切换了 agentTool 的步骤',
        agentModel: 'gpt-6.3-astra',
        agentEffort: 'xhigh',
        steps: [
          { title: '步骤 1：沿用默认 agent', criteria: '执行 1', after: [] },
          { title: '步骤 1b：显式写默认 agent', criteria: '执行 1b', agentTool: 'codex', after: [] },
          { title: '步骤 2：显式切换 Claude Code', criteria: '执行 2', agentTool: 'claude-code', after: [1] }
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
      agentTool: 'codex',
      agentModel: 'gpt-6.3-astra',
      agentEffort: 'xhigh'
    })
    expect(db.getCalendarAutomation(noTopIds[2])).toMatchObject({
      agentTool: 'claude-code',
      agentModel: null,
      agentEffort: null
    })

    const resetRes = await executeCalCodeTool(
      'delegate_tag_goal',
      {
        tagName: '显式清空模型测试',
        goal: '验证显式指定 default/null 不会被回填继承模型',
        agentTool: 'antigravity',
        steps: [
          {
            title: '步骤 A：显式 default',
            criteria: '使用智能体默认模型',
            agentModel: 'default',
            agentEffort: 'default',
            after: []
          },
          {
            title: '步骤 B：显式 null',
            criteria: '使用智能体默认模型',
            agentModel: null,
            agentEffort: null,
            after: [1]
          }
        ]
      },
      ctx
    )
    expect(resetRes.ok).toBe(true)
    const resetIds = (resetRes.result as { eventIds: string[] }).eventIds
    expect(db.getCalendarAutomation(resetIds[0])).toMatchObject({
      agentTool: 'antigravity',
      agentModel: null,
      agentEffort: null
    })
    expect(db.getCalendarAutomation(resetIds[1])).toMatchObject({
      agentTool: 'antigravity',
      agentModel: null,
      agentEffort: null
    })
    db.close()
  })
})
