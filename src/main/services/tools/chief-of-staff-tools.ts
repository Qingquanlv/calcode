import { existsSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { AGENT_DEFAULT_MODEL_ID, LAUNCHER_TOOLS, parseAgentProviderId } from '../../../shared/agents'
import { t } from '../../../shared/i18n'
import {
  isTaskPriority,
  type AgentEffortLevel,
  type AgentLauncherTool,
  type TaskPriority,
  type WorktreeMode
} from '../../../shared/types'
import type { OpenAiToolDefinition } from '../openai-client'
import { listGitBranches } from '../project-git-service'
import { resolveTagSharedDir } from '../tag-shared-dir'
import { WorkTaskService } from '../work-task-service'
import {
  CHAT_AGENT_PARAMETER,
  clipText,
  formatShortRange,
  normalizeChatAgentEffort,
  normalizeChatAgentModel,
  normalizeChatExecutionSkill,
  normalizeChatWorktreeMode,
  notifyAutomationSaved,
  parseChatTagArgs,
  resolveChatAgent,
  resolveChatProject,
  resolveOrCreateChatTag,
  type ToolExecutionContext
} from './tool-context'

const MAX_STEPS_PER_DELEGATION = 10

function matchesAgentProvider(providerId: string | null | undefined, tool: AgentLauncherTool): boolean {
  const cliTool = parseAgentProviderId(providerId)
  return Boolean(cliTool && (cliTool === tool || (cliTool === 'agy' && tool === 'antigravity')))
}

function resolveInheritedModelAndEffort(
  tool: AgentLauncherTool | null,
  activeLlm: {
    activeLlmProviderId?: string | null
    activeLlmModel?: string | null
    activeLlmEffort?: AgentEffortLevel | null
  }
): { agentModel: string | null; agentEffort: AgentEffortLevel | null } {
  if (!tool || !matchesAgentProvider(activeLlm.activeLlmProviderId, tool)) {
    return { agentModel: null, agentEffort: null }
  }
  const m = (activeLlm.activeLlmModel ?? '').trim()
  const e = activeLlm.activeLlmEffort && activeLlm.activeLlmEffort !== 'default' ? activeLlm.activeLlmEffort : null
  return {
    agentModel: m && m !== AGENT_DEFAULT_MODEL_ID ? m : null,
    agentEffort: e
  }
}

export const CHIEF_OF_STAFF_TOOL_DEFINITIONS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'delegate_tag_goal',
      description:
        '批量创建同一轻量分组标签（Tag）下的一组平铺任务，通过任务级前置依赖（after → dependsOnEventIds）串联执行。无前置的入口任务立即入队，下游任务在前置完成且验收后自动解锁提前启动。仅在用户明确指定技能时传入 executionSkill，否则省略以继承项目默认技能。成功仅表示加入调度队列，实际启动取决于预算、并发和前置任务。',
      parameters: {
        type: 'object',
        required: ['tagName', 'goal', 'steps'],
        properties: {
          tagName: {
            type: 'string',
            description: '轻量分组标签名称（简洁明确，如「API 与智能体用量统计」）'
          },
          goal: {
            type: 'string',
            description: '整体背景与期望达成的结果'
          },
          criteria: {
            type: 'string',
            description: '可选，整体补充验收说明'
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
          executionSkill: {
            type: 'string',
            description: '可选，各步骤默认执行技能 ID（如 superpowers:brainstorming、tdd）。仅在用户明确要求时传入。'
          },
          worktreeMode: {
            type: 'string',
            enum: ['isolated', 'tag_shared'],
            description: '可选，各步骤默认 Worktree 模式：isolated 独立分支（默认）或 tag_shared 同标签共享分支'
          },
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_STEPS_PER_DELEGATION,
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
                executionSkill: {
                  type: 'string',
                  description: '可选，本步执行技能 ID（覆盖默认技能；传空字符串禁用技能）'
                },
                worktreeMode: {
                  type: 'string',
                  enum: ['isolated', 'tag_shared'],
                  description: '可选，本步 Worktree 模式（覆盖默认模式）'
                },
                durationMin: { type: 'number', description: '预计时长（分钟），默认 45' },
                priority: { type: 'string', enum: ['P0', 'P1', 'P2'], description: '优先级，默认 P1' },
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
        '查看当前待决策/反问中/待验收的子会话队列（action=list），供幕僚长汇总卡点并辅助起草回复；实际回复与验收须由用户在待决策卡片中确认执行。',
      parameters: {
        type: 'object',
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['list'],
            description: 'list 查看当前待决策队列'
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
    return tagName ? t('批量建单：{0}', clipText(tagName, 20)) : t('批量创建任务')
  }
  if (name === 'advance_pending_subsessions') {
    return t('检查待决策子会话')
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

interface NormalizedDelegationStep {
  title: string
  criteria: string
  agentTool: AgentLauncherTool | null
  agentModel: string | null
  agentEffort: AgentEffortLevel | null
  executionSkill: string | null | undefined
  worktreeMode: WorktreeMode | undefined
  durationMin: number
  priority: TaskPriority
  after: number[]
}

function parseDelegationSteps(
  rawSteps: unknown,
  options: {
    defaultAgent: AgentLauncherTool
    defaultModel: string | null | undefined
    defaultEffort: AgentEffortLevel | null | undefined
    defaultSkill: string | null | undefined
    defaultWorktreeMode: WorktreeMode | undefined
    activeLlm: {
      activeLlmProviderId?: string | null
      activeLlmModel?: string | null
      activeLlmEffort?: AgentEffortLevel | null
    }
  }
): NormalizedDelegationStep[] {
  if (!Array.isArray(rawSteps) || rawSteps.length === 0 || rawSteps.length > MAX_STEPS_PER_DELEGATION) {
    throw new Error(t('请提供至少 1 个拆解步骤'))
  }
  const steps: NormalizedDelegationStep[] = []
  for (let i = 0; i < rawSteps.length; i += 1) {
    const raw = rawSteps[i]
    if (!raw || typeof raw !== 'object') {
      throw new Error(t('请检查拆解任务的标题、验收标准、未来时段和前置依赖'))
    }
    const obj = raw as Record<string, unknown>
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 120) : ''
    const criteria = typeof obj.criteria === 'string' ? obj.criteria.trim().slice(0, 2000) : ''
    if (!title || !criteria) {
      throw new Error(t('请检查拆解任务的标题、验收标准、未来时段和前置依赖'))
    }
    const explicitStepAgent = resolveChatAgent(obj.agentTool)
    const agentTool = explicitStepAgent ?? options.defaultAgent
    const rawStepModel = normalizeChatAgentModel(obj.agentModel)
    const rawStepEffort = normalizeChatAgentEffort(obj.agentEffort)
    const sameAsDefaultTool = !explicitStepAgent || explicitStepAgent === options.defaultAgent
    const inherited = resolveInheritedModelAndEffort(agentTool, options.activeLlm)
    const agentModel =
      rawStepModel !== undefined
        ? rawStepModel
        : sameAsDefaultTool && options.defaultModel !== undefined
          ? options.defaultModel
          : inherited.agentModel
    const agentEffort =
      rawStepEffort !== undefined
        ? rawStepEffort
        : sameAsDefaultTool && options.defaultEffort !== undefined
          ? options.defaultEffort
          : inherited.agentEffort
    const stepSkill = normalizeChatExecutionSkill(obj.executionSkill)
    const executionSkill = stepSkill !== undefined ? stepSkill : options.defaultSkill
    const stepWorktreeMode = normalizeChatWorktreeMode(obj.worktreeMode)
    const worktreeMode = stepWorktreeMode ?? options.defaultWorktreeMode

    const rawDuration = typeof obj.durationMin === 'number' && Number.isFinite(obj.durationMin)
      ? Math.round(obj.durationMin)
      : 45
    const durationMin = Math.max(15, Math.min(240, rawDuration))
    const priority: TaskPriority = isTaskPriority(obj.priority) ? obj.priority : 'P1'

    const after: number[] = []
    if (obj.after !== undefined) {
      if (!Array.isArray(obj.after)) {
        throw new Error(t('拆解步骤的前置编号无效，只能依赖前面的步骤'))
      }
      for (const dep of obj.after) {
        if (typeof dep !== 'number' || !Number.isInteger(dep) || dep < 1 || dep >= i + 1) {
          throw new Error(t('拆解步骤的前置编号无效，只能依赖前面的步骤'))
        }
        if (!after.includes(dep)) after.push(dep)
      }
    }

    steps.push({
      title,
      criteria,
      agentTool,
      agentModel,
      agentEffort,
      executionSkill,
      worktreeMode,
      durationMin,
      priority,
      after
    })
  }
  return steps
}

async function executeDelegateTagGoal(args: Record<string, unknown>, ctx: ToolExecutionContext) {
  const tagName = typeof args.tagName === 'string' ? args.tagName.trim().slice(0, 80) : ''
  const goal = typeof args.goal === 'string' ? args.goal.trim().slice(0, 2000) : ''
  const criteria = typeof args.criteria === 'string' ? args.criteria.trim().slice(0, 2000) : ''
  if (!tagName) throw new Error(t('目标标签名称不能为空'))
  if (!goal) throw new Error(t('目标描述不能为空'))

  const { cache, nowMs: now } = ctx
  const project = resolveDelegationProject(args, ctx)
  const projectId = project?.id ?? null
  const projectName = project?.name ?? null
  const explicitDefaultAgent = resolveChatAgent(args.agentTool)
  const defaultAgent = explicitDefaultAgent ?? resolveDefaultLauncherAgent(ctx)
  const defaultModel = normalizeChatAgentModel(args.agentModel)
  const defaultEffort = normalizeChatAgentEffort(args.agentEffort)
  const defaultSkill = normalizeChatExecutionSkill(args.executionSkill)
  const defaultWorktreeMode = normalizeChatWorktreeMode(args.worktreeMode)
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
    executionSkill: args.executionSkill,
    worktreeMode: args.worktreeMode,
    steps: args.steps
  }
  const previous = ctx.delegationResults?.find((entry) => isDeepStrictEqual(entry.request, request))
  if (previous) return { ok: true, result: previous.result }

  const normalizedSteps = parseDelegationSteps(args.steps, {
    defaultAgent,
    defaultModel,
    defaultEffort,
    defaultSkill,
    defaultWorktreeMode,
    activeLlm
  })

  let base: string | null = null
  if (project) {
    const bindingBranch = cache.listGithubBindings().find((b) => b.projectId === project.id)?.defaultBranch ?? null
    if (bindingBranch) {
      base = bindingBranch
    } else if (existsSync(project.rootPath)) {
      const gitInfo = await listGitBranches(project.rootPath).catch(() => null)
      base = gitInfo?.isGitRepo ? gitInfo.defaultBranch : null
    } else {
      base = 'main'
    }
  }

  const calendar =
    ctx.settingsStore.getDefaultWriteCalendar() ||
    cache.getLocalCalendarCache().defaultCalendarName ||
    'Work'
  const service = ctx.workTaskService ?? new WorkTaskService({ cache, now: () => now })

  let createdTagId: string | undefined
  const result = cache.runInTransaction(() => {
    const resolvedTag = resolveOrCreateChatTag(cache, parseChatTagArgs({ tagName }), {
      projectId,
      projectName
    })
    const tag = resolvedTag.tag!
    createdTagId = resolvedTag.createdTagId

    const eventIds: string[] = []
    const stepEndAt: number[] = []
    const createdSteps: Array<{
      step: number
      eventId: string
      title: string
      agentTool: AgentLauncherTool | null
      agentModel: string | null
      agentEffort: AgentEffortLevel | null
      executionSkill: string | null
      worktreeMode: WorktreeMode
      dispatchState: 'queued' | 'waiting_dependency'
      launchMode: 'immediate' | 'scheduled'
      dependsOn: string[]
    }> = []

    for (let i = 0; i < normalizedSteps.length; i += 1) {
      const step = normalizedSteps[i]
      const dependsOnEventIds = step.after.map((depIdx) => eventIds[depIdx - 1])
      const hasDeps = dependsOnEventIds.length > 0
      const startAt = hasDeps
        ? Math.max(...step.after.map((depIdx) => stepEndAt[depIdx - 1]))
        : now
      const endAt = startAt + step.durationMin * 60_000
      const launchMode: 'immediate' | 'scheduled' = hasDeps ? 'scheduled' : 'immediate'
      const notes = [
        step.criteria,
        goal ? `整体目标：${goal}` : '',
        criteria ? `整体验收说明：${criteria}` : ''
      ]
        .filter(Boolean)
        .join('\n\n')
      const created = service.createScheduledTask({
        title: step.title,
        description: notes,
        notes,
        tagId: tag.id,
        tagName: tag.name,
        projectId,
        projectName,
        priority: step.priority,
        agentTool: step.agentTool,
        agentModel: step.agentModel,
        agentEffort: step.agentEffort,
        ...(step.executionSkill !== undefined ? { executionSkill: step.executionSkill } : {}),
        autoCreateSession: Boolean(step.agentTool),
        allowEarlyStart: hasDeps,
        createWorktree: Boolean(project && base && step.agentTool),
        worktreeMode: step.worktreeMode,
        baseBranch: project && base && step.agentTool ? base : null,
        dependsOnEventIds,
        launchMode,
        durationMin: step.durationMin,
        startAt,
        endAt,
        calendarName: calendar
      })
      eventIds.push(created.event.eventId)
      stepEndAt.push(endAt)
      createdSteps.push({
        step: i + 1,
        eventId: created.event.eventId,
        title: step.title,
        agentTool: step.agentTool,
        agentModel: step.agentModel,
        agentEffort: step.agentEffort,
        executionSkill: created.automation.executionSkill ?? null,
        worktreeMode: created.automation.worktreeMode ?? 'isolated',
        dispatchState: hasDeps ? 'waiting_dependency' : 'queued',
        launchMode,
        dependsOn: dependsOnEventIds
      })
    }

    let tagSharedDir: string | undefined
    try {
      tagSharedDir = resolveTagSharedDir(tag.id, ctx.tagSharedBaseDir)
    } catch {
      tagSharedDir = undefined
    }

    return {
      tagId: tag.id,
      tagName: tag.name,
      ...(tagSharedDir ? { tagSharedDir } : {}),
      projectId,
      projectName,
      mode: 'launched' as const,
      eventIds,
      steps: createdSteps
    }
  })

  ctx.delegationResults ??= []
  ctx.delegationResults.push({ request, result })
  const createdEvents = cache.getEffectiveCalendarEvents(new Set(result.eventIds))
  for (let i = 0; i < createdEvents.length; i += 1) {
    const event = createdEvents[i]
    ctx.createdCalendarEventIds?.push(event.eventId)
    ctx.calendarActions.push({
      kind: 'create',
      eventId: event.eventId,
      title: event.title,
      projectName,
      summary: t('新增「{0}」({1})', event.title, formatShortRange(event.startAt, event.endAt, false)),
      startAt: event.startAt,
      endAt: event.endAt,
      ok: true
    })
    ctx.undoEntries.push({
      kind: 'delete_created',
      eventId: event.eventId,
      ...(i === 0 && createdTagId ? { createdTagId } : {})
    })
  }
  ctx.calendarSessionScheduler?.requestTick(150)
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

  if (args.action !== 'list') {
    return { ok: false, result: { error: t('请在待决策卡片中人工确认回复或操作') } }
  }

  const queue = triage.listQueue()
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
