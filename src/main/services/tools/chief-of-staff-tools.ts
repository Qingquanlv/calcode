import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { LAUNCHER_TOOLS } from '../../../shared/agents'
import { t } from '../../../shared/i18n'
import type { AgentLauncherTool } from '../../../shared/types'
import type { OpenAiToolDefinition } from '../openai-client'
import { listGitBranches } from '../project-git-service'
import { confirmPlanRevision, DEFAULT_MAX_STEPS_PER_DRAFT, getPlan, proposePlanRevision } from '../tag-plan'
import { saveProfile } from '../workbench'
import { WorkTaskService } from '../work-task-service'
import {
  CHAT_AGENT_PARAMETER,
  clipText,
  formatShortRange,
  notifyAutomationSaved,
  resolveChatAgent,
  resolveChatProject,
  type ToolExecutionContext
} from './tool-context'

export const CHIEF_OF_STAFF_TOOL_DEFINITIONS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'delegate_tag_goal',
      description:
        '幕僚长立项并推进目标：创建标签、目标与验收标准，按托管串联（默认 managed）拆分步骤。gate=auto 自动放行下游，gate=human 留给人工验收。成功仅表示加入调度队列，实际开始取决于预算、并发和前置任务。',
      parameters: {
        type: 'object',
        required: ['tagName', 'goal', 'steps'],
        properties: {
          tagName: {
            type: 'string',
            description: '目标标签名称（简洁明确，如「API 与智能体用量统计」）'
          },
          goal: {
            type: 'string',
            description: '目标背景与期望达成的结果'
          },
          criteria: {
            type: 'string',
            description: '可选，整单最终验收标准'
          },
          projectId: {
            type: 'string',
            description: '可选，关联的本地项目 ID'
          },
          projectName: {
            type: 'string',
            description: '可选，关联的本地项目名称（未传 projectId 时按名称匹配）'
          },
          agentTool: CHAT_AGENT_PARAMETER,
          agentModel: {
            type: 'string',
            description: '可选，各步骤默认使用的智能体模型名（如 gemini-4-neon、gpt-6.3-astra）'
          },
          agentEffort: {
            type: 'string',
            enum: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
            description: '可选，各步骤默认的推理强度'
          },
          handoffMode: {
            type: 'string',
            enum: ['managed', 'step_review'],
            description: '串联策略：默认 managed（托管串联，低风险中间步骤自动推进）；step_review 为每步人工确认'
          },
          autoLaunch: {
            type: 'boolean',
            description:
              '默认 true：直接创建排期并将无前置的入口步骤立即入队。目标模糊或高风险时设 false 仅生成待确认草案'
          },
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: DEFAULT_MAX_STEPS_PER_DRAFT,
            items: {
              type: 'object',
              required: ['title', 'criteria'],
              properties: {
                title: { type: 'string', description: '子任务标题' },
                criteria: { type: 'string', description: '本步交付物、共享文件交接与验收标准' },
                agentTool: CHAT_AGENT_PARAMETER,
                agentModel: {
                  type: 'string',
                  description: '可选，本步使用的智能体模型名（覆盖默认模型）'
                },
                agentEffort: {
                  type: 'string',
                  enum: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
                  description: '可选，本步推理强度（覆盖默认强度）'
                },
                durationMin: { type: 'number', description: '预计时长（分钟），默认 45' },
                priority: { type: 'string', enum: ['P0', 'P1', 'P2'], description: '优先级，默认 P1' },
                gate: {
                  type: 'string',
                  enum: ['auto', 'human'],
                  description: 'auto 表示中间步骤完成后自动放行下游；human 表示关键节点需人工验收'
                },
                after: {
                  type: 'array',
                  items: { type: 'integer' },
                  description: '前置步骤编号（从 1 开始，只能依赖前面的步骤）'
                }
              }
            }
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'advance_pending_subsessions',
      description:
        '查看当前待决策/反问中的子会话列表（list），或直接向可直连的子会话发送明确答复推进执行（reply）。仅允许原样发送托管步骤已评估为低风险的推荐答复，其他决策必须由用户在决策卡确认。',
      parameters: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'reply'],
            description: 'list 查看当前待决策队列；reply 向指定子会话直接发送回复推进'
          },
          itemId: {
            type: 'string',
            description: 'action=reply 时目标待决策条目的 itemId（从 list 返回）'
          },
          sessionId: {
            type: 'string',
            description: 'action=reply 时可选按 sessionId 匹配'
          },
          replyText: {
            type: 'string',
            description: 'action=reply 时发送给子智能体的明确可执行指令'
          },
          reason: {
            type: 'string',
            description: '可选，一句说明为何可由幕僚长直接代答推进'
          }
        }
      }
    }
  }
]

export function formatChiefOfStaffToolLabel(
  name: string,
  args: Record<string, unknown>
): string {
  if (name === 'delegate_tag_goal') {
    const tagName = typeof args.tagName === 'string' && args.tagName.trim() ? args.tagName.trim() : ''
    return tagName ? t('立项拆解：{0}', clipText(tagName, 20)) : t('立项拆解目标')
  }
  if (name === 'advance_pending_subsessions') {
    return args.action === 'reply' ? t('代答推进子会话') : t('检查待决策子会话')
  }
  return t('调用 {0}', name)
}

function resolveDefaultLauncherAgent(ctx: ToolExecutionContext): AgentLauncherTool {
  const enabled = ctx.settingsStore.getAgentSettings().enabledAgents
  const preferred: AgentLauncherTool[] = ['codex', 'claude-code', 'antigravity', 'agy', 'opencode', 'deepseek-harness']
  for (const tool of preferred) {
    if (enabled[tool] && LAUNCHER_TOOLS.includes(tool)) return tool
  }
  return 'codex'
}

export async function executeChiefOfStaffTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; result: unknown }> {
  if (ctx.tagId || ctx.previewOnly) {
    return { ok: false, result: { error: t('该操作仅允许在全局主会话中使用') } }
  }
  if (name === 'delegate_tag_goal') {
    return executeDelegateTagGoal(args, ctx)
  }
  if (name === 'advance_pending_subsessions') {
    return executeAdvancePendingSubsessions(args, ctx)
  }
  return { ok: false, result: { error: `Unknown chief-of-staff tool: ${name}` } }
}

function resolveDelegationProject(args: Record<string, unknown>, ctx: ToolExecutionContext) {
  // Models occasionally pass the human project name (e.g. "calcode") in `projectId` before listing projects.
  const normalized: Record<string, unknown> = { ...args }
  if (typeof args.projectId === 'string' && args.projectId.trim() && !ctx.cache.getProjectById(args.projectId.trim())) {
    const byName = ctx.cache
      .listProjects()
      .filter((p) => p.name.toLowerCase() === args.projectId!.toString().trim().toLowerCase())
    if (byName.length === 1) normalized.projectId = byName[0].id
  }
  const projectId = resolveChatProject(ctx.cache, normalized, true)
  const project = projectId ? ctx.cache.getProjectById(projectId) : null
  if (!project && (args.projectName != null || args.projectId != null)) {
    throw new Error(t('项目 ID 无效或与项目名不符，请先查询项目列表。'))
  }
  return project
}

async function executeDelegateTagGoal(args: Record<string, unknown>, ctx: ToolExecutionContext) {
  const tagName = typeof args.tagName === 'string' ? args.tagName.trim().slice(0, 80) : ''
  const goal = typeof args.goal === 'string' ? args.goal.trim().slice(0, 2000) : ''
  const criteria = typeof args.criteria === 'string' ? args.criteria.trim().slice(0, 2000) : ''
  if (!tagName) throw new Error(t('目标标签名称不能为空'))
  if (!goal) throw new Error(t('目标描述不能为空'))
  if (args.autoLaunch !== undefined && typeof args.autoLaunch !== 'boolean') {
    throw new Error(t('参数 {0} 必须是布尔值。', 'autoLaunch'))
  }
  if (args.handoffMode !== undefined && args.handoffMode !== 'managed' && args.handoffMode !== 'step_review') {
    throw new Error(t('请检查拆解任务的标题、验收标准、未来时段和前置依赖'))
  }

  const { cache, nowMs: now } = ctx
  const project = resolveDelegationProject(args, ctx)
  const projectId = project?.id ?? null
  const projectName = project?.name ?? null
  const autoLaunch = args.autoLaunch !== false
  const explicitDefaultAgent = resolveChatAgent(args.agentTool)
  const defaultAgent = explicitDefaultAgent ?? resolveDefaultLauncherAgent(ctx)
  const settings = ctx.settingsStore.getSettings()
  const activeLlm = {
    activeLlmProviderId: settings.activeLlmProviderId,
    activeLlmModel: settings.activeLlmModel,
    activeLlmEffort: settings.activeLlmEffort
  }
  // A transport retry may reorder JSON properties. The cache is local to this user turn.
  const request = {
    projectId,
    tagName,
    goal,
    criteria,
    agentTool: explicitDefaultAgent,
    agentModel: args.agentModel,
    agentEffort: args.agentEffort,
    handoffMode: args.handoffMode,
    autoLaunch,
    steps: args.steps
  }
  const previous = ctx.delegationResults?.find(entry => isDeepStrictEqual(entry.request, request))
  if (previous) return { ok: true, result: previous.result }

  let base: string | null = null
  if (project) {
    const bindingBranch = cache.listGithubBindings().find(b => b.projectId === project.id)?.defaultBranch ?? null
    if (bindingBranch) {
      base = bindingBranch
    } else if (existsSync(project.rootPath)) {
      const gitInfo = await listGitBranches(project.rootPath).catch(() => null)
      base = gitInfo?.isGitRepo ? gitInfo.defaultBranch : null
    } else {
      base = 'main'
    }
  }

  const result = cache.runInTransaction(() => {
    const existing = cache.findDuplicateTag(tagName, projectId)
    if (existing && (existing.orchestrationState === 'closed' || existing.closedAt != null)) {
      throw new Error(t('项目或标签已失效'))
    }
    if (existing && autoLaunch && getPlan(cache, existing.id)) {
      throw new Error(t('请先确认或丢弃该标签的现有草案'))
    }
    // A model cannot relax an existing human approval policy.
    const handoffMode = existing?.handoffMode === 'step_review' || args.handoffMode === 'step_review'
      ? 'step_review' : 'managed'
    const tag = cache.upsertTag({
      id: existing?.id, name: tagName, projectId, goal, handoffMode,
      acceptanceCriteria: criteria || existing?.acceptanceCriteria || null
    })
    saveProfile(cache, `tag:${tag.id}`, { context: goal, ...(criteria ? { criteria } : {}) })
    const rev = proposePlanRevision(cache, {
      tagId: tag.id, steps: args.steps, now, summary: goal,
      sourceMessageId: ctx.userMessage?.id,
      defaultAgent,
      explicitDefaultAgent,
      defaultAgentModel: args.agentModel,
      defaultAgentEffort: args.agentEffort,
      activeLlm
    })
    const common = { tagId: tag.id, tagName: tag.name, projectId, projectName, handoffMode }
    cache.afterCommit(() => ctx.onTagPlanChanged?.(tag.id))
    if (!autoLaunch) {
      return { ...common, mode: 'draft' as const, planId: rev.id, stepCount: rev.steps.length }
    }

    const calendar = ctx.settingsStore.getDefaultWriteCalendar() || cache.getLocalCalendarCache().defaultCalendarName || 'Work'
    const service = ctx.workTaskService ?? new WorkTaskService({ cache, now: () => now })
    const { eventIds } = confirmPlanRevision(cache, {
      tagId: tag.id, planId: rev.id, action: 'launch'
    }, calendar, now, base, { service, launchImmediate: true, activeLlm })
    const steps = rev.steps.map((step, idx) => ({
      step: idx + 1, eventId: eventIds[idx], title: step.title, gate: step.gate, agentTool: step.agentTool,
      agentModel: step.agentModel ?? null, agentEffort: step.agentEffort ?? null,
      dispatchState: step.after.length ? 'waiting_dependency' : 'queued',
      launchMode: step.after.length ? 'scheduled' : 'immediate', dependsOn: step.after.map(n => eventIds[n - 1])
    }))
    cache.saveTaskChatMessage({
      id: `delegate-${randomUUID()}`, role: 'assistant', threadId: `tag:${tag.id}`, createdAt: now,
      content: t(
        '[幕僚长立项] 目标「{0}」已拆解为 {1} 步（{2}），入口任务已入队，等待调度。',
        tag.name, steps.length, handoffMode === 'managed' ? t('托管串联') : t('逐项人工确认')
      )
    })
    return { ...common, mode: 'launched' as const, eventIds, steps }
  })

  ctx.delegationResults ??= []
  ctx.delegationResults.push({ request, result })
  if (result.mode === 'launched') {
    for (const event of cache.getEffectiveCalendarEvents(new Set(result.eventIds))) {
      ctx.createdCalendarEventIds?.push(event.eventId)
      ctx.calendarActions.push({
        kind: 'create', eventId: event.eventId, title: event.title, projectName,
        summary: t('新增「{0}」({1})', event.title, formatShortRange(event.startAt, event.endAt, false)),
        startAt: event.startAt, endAt: event.endAt, ok: true
      })
      ctx.undoEntries.push({ kind: 'delete_created', eventId: event.eventId })
    }
    ctx.calendarSessionScheduler?.requestTick(150)
  }
  notifyAutomationSaved(ctx)
  return { ok: true, result }
}

async function executeAdvancePendingSubsessions(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; result: unknown }> {
  const triage = ctx.triageQueueService
  if (!triage) {
    return { ok: false, result: { error: t('待决策队列服务暂不可用') } }
  }

  const queue = triage.listQueue()
  if (args.action === 'list') {
    return {
      ok: true,
      result: {
        count: queue.length,
        items: queue.slice(0, 20).map((item) => ({
          itemId: item.itemId,
          eventId: item.eventId,
          tool: item.tool,
          sessionId: item.sessionId,
          taskTitle: item.taskTitle,
          tagName: item.tagName,
          projectName: item.projectName,
          category: item.category,
          priority: item.priority,
          canDirectReply: item.canDirectReply,
          latestPromptSnippet: clipText(item.latestPromptSnippet, 220),
          riskLevel: item.analysis?.riskLevel ?? null,
          recommendedReply: item.analysis?.recommendedReply ?? null
        }))
      }
    }
  }

  const itemId = typeof args.itemId === 'string' ? args.itemId.trim() : ''
  const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
  const replyText = typeof args.replyText === 'string' ? args.replyText.trim() : ''
  if (args.action !== 'reply' || args.confirmedByUser !== undefined) {
    return { ok: false, result: { error: t('仅可代答已评估为低风险的托管步骤，请在决策卡确认其他操作') } }
  }

  if (!replyText) {
    return { ok: false, result: { error: t('回复内容不能为空') } }
  }
  const matches = queue.filter(item =>
    (itemId || sessionId) && (!itemId || item.itemId === itemId) && (!sessionId || item.sessionId === sessionId))
  const target = matches.length === 1 ? matches[0] : null
  if (!target) {
    return { ok: false, result: { error: t('未找到对应的待处理子会话，可能已被处理') } }
  }
  if (!target.hasSession || !target.canDirectReply || target.tool === 'event') {
    return {
      ok: false,
      result: { error: t('该任务不支持后台直发回复，请在待决策卡片或原客户端中操作') }
    }
  }
  const reason = typeof args.reason === 'string' && args.reason.trim()
    ? t('幕僚长代答：{0}', clipText(args.reason.trim(), 24))
    : t('幕僚长代答推进')
  const res = await triage.replyToManagedQuestion(target, replyText, reason)

  if (!res.ok) {
    return { ok: false, result: { error: res.error || t('发送回复失败') } }
  }
  return {
    ok: true,
    result: {
      itemId: target.itemId,
      taskTitle: target.taskTitle,
      tool: target.tool,
      sessionId: target.sessionId,
      dispatchedReply: replyText
    }
  }
}
