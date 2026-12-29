import { randomUUID } from 'node:crypto'
import { LAUNCHER_TOOLS } from '../../../shared/agents'
import { t } from '../../../shared/i18n'
import { detectDependencyCycle } from '../../../shared/task-dependencies'
import {
  isTaskPriority,
  type AgentLauncherTool,
  type TagHandoffMode,
  type TaskPriority
} from '../../../shared/types'
import type { OpenAiToolDefinition } from '../openai-client'
import { proposePlanRevision } from '../tag-plan'
import { saveProfile } from '../workbench'
import { WorkTaskService } from '../work-task-service'
import {
  CHAT_AGENT_PARAMETER,
  clipText,
  formatLocalIso,
  formatShortRange,
  notifyAutomationSaved,
  resolveChatAgent,
  resolveChatProject,
  type ToolExecutionContext
} from './tool-context'

const MAX_DELEGATED_STEPS = 10
const MAX_DELEGATED_DAG_DEPTH = 6
const DANGEROUS_AUTO_REPLY_RE =
  /\b(git\s+push|force\s+push|--force|rm\s+-rf|drop\s+table|delete\s+branch|merge\s+pr|deploy\s+prod|publish\s+npm)\b|强推|强制推送|删除分支|合并\s*PR|发布生产|线上发布|扣费|清空数据库/i

export const CHIEF_OF_STAFF_TOOL_DEFINITIONS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'delegate_tag_goal',
      description:
        '幕僚长立项并推进目标：一步创建目标标签（Tag）、写入目标与验收标准、按托管串联（默认 managed）拆分带前置依赖的步骤，并可立即启动入口子任务执行（中间 gate=auto 步骤完成后自动放行下游，最终 gate=human 步骤留给人工验收）。',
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
          handoffMode: {
            type: 'string',
            enum: ['managed', 'step_review'],
            description: '串联策略：默认 managed（托管串联，低风险中间步骤自动推进）；step_review 为每步人工确认'
          },
          autoLaunch: {
            type: 'boolean',
            description:
              '默认 true：直接创建排期并立即启动无前置的入口步骤；目标模糊或高风险时设 false 仅生成待确认草案'
          },
          steps: {
            type: 'array',
            minItems: 1,
            maxItems: MAX_DELEGATED_STEPS,
            items: {
              type: 'object',
              required: ['title', 'criteria'],
              properties: {
                title: { type: 'string', description: '子任务标题' },
                criteria: { type: 'string', description: '本步交付物、共享文件交接与验收标准' },
                agentTool: CHAT_AGENT_PARAMETER,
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
        '查看当前待决策/反问中的子会话列表（list），或直接向可直连的子会话发送明确答复推进执行（reply）。仅对低风险常规反问或用户明确授权的指示代答，高风险拍板必须交回用户确认。',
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
          },
          confirmedByUser: {
            type: 'boolean',
            description: '仅当用户在当前对话中明确批准了高风险操作时传 true，默认 false'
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
  if (name === 'delegate_tag_goal') {
    return executeDelegateTagGoal(args, ctx)
  }
  if (name === 'advance_pending_subsessions') {
    return executeAdvancePendingSubsessions(args, ctx)
  }
  return { ok: false, result: { error: `Unknown chief-of-staff tool: ${name}` } }
}

function executeDelegateTagGoal(
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): { ok: boolean; result: unknown } {
  const tagName = typeof args.tagName === 'string' ? args.tagName.trim().slice(0, 80) : ''
  const goal = typeof args.goal === 'string' ? args.goal.trim().slice(0, 2000) : ''
  const criteria = typeof args.criteria === 'string' ? args.criteria.trim().slice(0, 2000) : ''
  if (!tagName) return { ok: false, result: { error: t('目标标签名称不能为空') } }
  if (!goal) return { ok: false, result: { error: t('目标描述不能为空') } }
  if (!Array.isArray(args.steps) || args.steps.length === 0) {
    return { ok: false, result: { error: t('请提供至少 1 个拆解步骤') } }
  }
  if (args.steps.length > MAX_DELEGATED_STEPS) {
    return { ok: false, result: { error: t('单次拆解步骤不能超过 {0} 项', MAX_DELEGATED_STEPS) } }
  }

  const handoffMode: TagHandoffMode = args.handoffMode === 'step_review' ? 'step_review' : 'managed'
  const autoLaunch = args.autoLaunch !== false
  // Models occasionally pass the human project name (e.g. "calcode") in `projectId` before listing projects.
  const normalizedProjectArgs: Record<string, unknown> = { ...args }
  if (typeof args.projectId === 'string' && args.projectId.trim() && !ctx.cache.getProjectById(args.projectId.trim())) {
    const byName = ctx.cache
      .listProjects()
      .filter((p) => p.name.toLowerCase() === args.projectId!.toString().trim().toLowerCase())
    if (byName.length === 1) {
      normalizedProjectArgs.projectId = byName[0].id
    }
  }
  const resolvedProjectId = resolveChatProject(ctx.cache, normalizedProjectArgs, true)
  const project = resolvedProjectId ? ctx.cache.getProjectById(resolvedProjectId) : null
  const fallbackAgent = resolveDefaultLauncherAgent(ctx)

  const parsedSteps: Array<{
    title: string
    criteria: string
    agentTool: AgentLauncherTool
    durationMin: number
    priority: TaskPriority
    gate: 'auto' | 'human'
    after: number[]
  }> = []

  for (let idx = 0; idx < args.steps.length; idx++) {
    const raw = args.steps[idx] as Record<string, unknown> | null | undefined
    const title = typeof raw?.title === 'string' ? raw.title.trim().slice(0, 160) : ''
    const stepCriteria = typeof raw?.criteria === 'string' ? raw.criteria.trim().slice(0, 2000) : ''
    if (!title || !stepCriteria) {
      return { ok: false, result: { error: t('请检查拆解任务的标题、验收标准、未来时段和前置依赖') } }
    }
    const rawAfter = Array.isArray(raw?.after) ? raw.after : []
    const after = [
      ...new Set<number>(
        rawAfter
          .map((n) => (typeof n === 'string' && /^\d+$/.test(n.trim()) ? Number(n.trim()) : n))
          .filter((n): n is number => Number.isInteger(n))
      )
    ]
    if (after.some((n) => n <= 0 || n > idx)) {
      return { ok: false, result: { error: t('拆解步骤的前置编号无效，只能依赖前面的步骤') } }
    }
    const durationMin =
      typeof raw?.durationMin === 'number' && Number.isFinite(raw.durationMin)
        ? Math.min(240, Math.max(15, Math.round(raw.durationMin)))
        : 45
    const priority: TaskPriority = isTaskPriority(raw?.priority) ? raw.priority : 'P1'
    const resolvedAgent = resolveChatAgent(raw?.agentTool) ?? fallbackAgent
    const defaultGate: 'auto' | 'human' =
      handoffMode === 'step_review' ? 'human' : idx === args.steps.length - 1 ? 'human' : 'auto'
    const gate: 'auto' | 'human' =
      handoffMode === 'step_review'
        ? 'human'
        : raw?.gate === 'auto' || raw?.gate === 'human'
          ? raw.gate
          : defaultGate
    parsedSteps.push({
      title,
      criteria: stepCriteria,
      agentTool: resolvedAgent,
      durationMin,
      priority,
      gate,
      after
    })
  }

  const dag = detectDependencyCycle(parsedSteps)
  if (dag.hasCycle) {
    return { ok: false, result: { error: t('拆解步骤存在循环依赖，请重新调整') } }
  }
  if (dag.maxDepth > MAX_DELEGATED_DAG_DEPTH) {
    return { ok: false, result: { error: t('拆解依赖层级不能超过 {0} 层', MAX_DELEGATED_DAG_DEPTH) } }
  }

  // Create or reuse Tag (preserving existing ID if same name + project already exists) and persist goal/criteria
  const existingTag = ctx.cache
    .listTags()
    .find(
      (item) =>
        item.name.trim().toLowerCase() === tagName.toLowerCase() &&
        (item.projectId ?? null) === (project?.id ?? null) &&
        item.orchestrationState !== 'closed'
    )
  const tag = ctx.cache.upsertTag({
    id: existingTag?.id,
    name: tagName,
    projectId: project?.id ?? null,
    goal,
    acceptanceCriteria: criteria || null,
    handoffMode
  })
  saveProfile(ctx.cache, `tag:${tag.id}`, {
    context: goal,
    ...(criteria ? { criteria } : {})
  })

  // Compute non-overlapping dependency-ordered time slots starting 1 minute from now
  const stepStarts: number[] = []
  const stepEnds: number[] = []
  const baseStart = ctx.nowMs + 60_000
  for (let i = 0; i < parsedSteps.length; i++) {
    const step = parsedSteps[i]
    const earliestFromDeps =
      step.after.length > 0
        ? Math.max(...step.after.map((n) => stepEnds[n - 1])) + 5 * 60_000
        : baseStart
    stepStarts.push(earliestFromDeps)
    stepEnds.push(earliestFromDeps + step.durationMin * 60_000)
  }

  if (!autoLaunch) {
    const rev = proposePlanRevision(ctx.cache, {
      tagId: tag.id,
      now: ctx.nowMs,
      summary: goal,
      steps: parsedSteps.map((s, idx) => ({
        title: s.title,
        criteria: s.criteria,
        startAt: formatLocalIso(stepStarts[idx]),
        endAt: formatLocalIso(stepEnds[idx]),
        agentTool: s.agentTool,
        gate: s.gate,
        after: s.after
      }))
    })
    notifyAutomationSaved(ctx)
    return {
      ok: true,
      result: {
        mode: 'draft',
        tagId: tag.id,
        tagName: tag.name,
        projectId: project?.id ?? null,
        projectName: project?.name ?? null,
        handoffMode,
        planId: rev.id,
        stepCount: rev.steps.length
      }
    }
  }

  const workTasks = ctx.workTaskService ?? new WorkTaskService({ cache: ctx.cache, now: () => ctx.nowMs })
  const calendarName =
    ctx.settingsStore.getDefaultWriteCalendar() ||
    ctx.cache.getLocalCalendarCache().defaultCalendarName ||
    'Work'
  const createdEventIds: string[] = []
  const createdSummaries: Array<{
    step: number
    eventId: string
    title: string
    agentTool: AgentLauncherTool
    gate: 'auto' | 'human'
    launchMode: 'immediate' | 'scheduled'
    dependsOn: string[]
  }> = []

  const repoBindingForProject = project
    ? ctx.cache.listGithubBindings().find((b) => b.projectId === project.id) ?? null
    : null
  const baseBranch = repoBindingForProject?.defaultBranch ?? (project ? 'main' : null)

  for (let i = 0; i < parsedSteps.length; i++) {
    const step = parsedSteps[i]
    const mappedDeps = step.after
      .map((n) => createdEventIds[n - 1])
      .filter((id): id is string => Boolean(id))
    const gateTag =
      step.gate === 'human' ? `[${t('关键节点·需人工确认')}]` : `[${t('托管串联·主会话自动放行')}]`
    const launchMode: 'immediate' | 'scheduled' = mappedDeps.length === 0 ? 'immediate' : 'scheduled'
    const { event } = workTasks.createScheduledTask({
      title: step.title,
      startAt: stepStarts[i],
      endAt: stepEnds[i],
      description: `${gateTag}\n${step.criteria}`,
      calendarName,
      projectId: project?.id ?? null,
      tagId: tag.id,
      priority: step.priority,
      agentTool: step.agentTool,
      dependsOnEventIds: mappedDeps,
      autoCreateSession: true,
      launchMode,
      createWorktree: Boolean(project),
      baseBranch,
      deliveryMode: 'local_only'
    })
    createdEventIds.push(event.eventId)
    ctx.createdCalendarEventIds?.push(event.eventId)
    ctx.calendarActions.push({
      kind: 'create',
      summary: t('新增「{0}」({1})', event.title, formatShortRange(event.startAt, event.endAt, false)),
      eventId: event.eventId,
      projectName: project?.name ?? null,
      title: event.title,
      startAt: event.startAt,
      endAt: event.endAt,
      ok: true
    })
    ctx.undoEntries.push({
      kind: 'delete_created',
      eventId: event.eventId
    })
    createdSummaries.push({
      step: i + 1,
      eventId: event.eventId,
      title: event.title,
      agentTool: step.agentTool,
      gate: step.gate,
      launchMode,
      dependsOn: mappedDeps
    })
  }

  ctx.cache.updateTagGoalState(tag.id, { orchestrationState: 'active' })
  ctx.cache.saveTaskChatMessage({
    id: `delegate-${randomUUID()}`,
    role: 'assistant',
    content: t(
      '[幕僚长立项] 目标「{0}」已拆解为 {1} 步（{2}），入口任务已立即入队启动。',
      tag.name,
      createdSummaries.length,
      handoffMode === 'managed' ? t('托管串联') : t('逐项人工确认')
    ),
    threadId: `tag:${tag.id}`,
    createdAt: ctx.nowMs
  })

  notifyAutomationSaved(ctx)
  ctx.calendarSessionScheduler?.requestTick(150)

  return {
    ok: true,
    result: {
      mode: 'launched',
      tagId: tag.id,
      tagName: tag.name,
      projectId: project?.id ?? null,
      projectName: project?.name ?? null,
      handoffMode,
      eventIds: createdEventIds,
      steps: createdSummaries
    }
  }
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
  const confirmedByUser = args.confirmedByUser === true

  if (!replyText) {
    return { ok: false, result: { error: t('回复内容不能为空') } }
  }
  const target = queue.find(
    (item) => (itemId && item.itemId === itemId) || (sessionId && item.sessionId === sessionId)
  )
  if (!target) {
    return { ok: false, result: { error: t('未找到对应的待处理子会话，可能已被处理') } }
  }
  if (!target.hasSession || !target.canDirectReply || target.tool === 'event') {
    return {
      ok: false,
      result: { error: t('该任务不支持后台直发回复，请在待决策卡片或原客户端中操作') }
    }
  }
  if (!confirmedByUser && DANGEROUS_AUTO_REPLY_RE.test(replyText)) {
    return {
      ok: false,
      result: { error: t('回复内容涉及高风险操作，需用户明确确认后再发送') }
    }
  }
  if (!confirmedByUser && target.analysis?.riskLevel === 'high') {
    return {
      ok: false,
      result: { error: t('该条目为高风险决策，请交由用户在上方决策卡确认') }
    }
  }

  const res = await triage.replyItem({
    tool: target.tool,
    sessionId: target.sessionId,
    text: replyText,
    cwd: target.cwd,
    lastMessageTs: target.lastMessageTs,
    rowId: target.rowId,
    projectName: target.projectName,
    taskTitle: target.taskTitle,
    priority: target.priority,
    optionKey: 'COS',
    optionLabel: typeof args.reason === 'string' && args.reason.trim()
      ? t('幕僚长代答：{0}', clipText(args.reason.trim(), 24))
      : t('幕僚长代答推进'),
    action: 'reply',
    decidedBy: 'auto_orchestrator'
  })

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
