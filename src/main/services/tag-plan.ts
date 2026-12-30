import { WorkTaskService } from './work-task-service'
import { randomUUID } from 'node:crypto'
import type { AppCacheDb } from '../db/app-cache'
import type { TagPlanRevision } from '../db/tag-plan-repository'
import { AGENT_DEFAULT_MODEL_ID, parseAgentProviderId } from '../../shared/agents'
import { isSubtaskClosed } from '../../shared/calendar-events'
import { detectDependencyCycle } from '../../shared/task-dependencies'
import { isTaskPriority, type AgentEffortLevel, type AgentLauncherTool, type TagRecord } from '../../shared/types'
import type { Breakdown, WorkProfile } from '../../shared/workbench'
import { t } from '../../shared/i18n'
import { CHAT_AGENT_PARAMETER, parseTimestampArg, resolveChatAgent } from './tools/tool-context'
import type { OpenAiToolDefinition } from './openai-client'
import { scopedProfile } from './workbench'

export type { TagPlanRevision }

export interface PlanModelFallback {
  activeLlmProviderId?: string | null
  activeLlmModel?: string | null
  activeLlmEffort?: AgentEffortLevel | null
}

const VALID_PLAN_EFFORTS = new Set<AgentEffortLevel>(['default', 'low', 'medium', 'high', 'xhigh', 'max'])

function matchesAgentProvider(providerId: string | null | undefined, tool: AgentLauncherTool): boolean {
  const cliTool = parseAgentProviderId(providerId)
  return Boolean(cliTool && (cliTool === tool || (cliTool === 'agy' && tool === 'antigravity')))
}

function normalizeModelValue(raw: unknown, invalid: () => Error): string | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'string') throw invalid()
  const trimmed = raw.trim()
  if (!trimmed || trimmed === AGENT_DEFAULT_MODEL_ID) return null
  if (trimmed.length > 128) throw invalid()
  return trimmed
}

function normalizeEffortValue(raw: unknown, invalid: () => Error): AgentEffortLevel | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null || raw === '') return null
  if (typeof raw !== 'string') throw invalid()
  const normalized = raw.trim().toLowerCase() as AgentEffortLevel
  if (!VALID_PLAN_EFFORTS.has(normalized)) throw invalid()
  return normalized === 'default' ? null : normalized
}

function resolveInheritedModelAndEffort(
  tool: AgentLauncherTool | null,
  scopedModel: WorkProfile['model'] | undefined,
  activeLlm?: PlanModelFallback | null
): { agentModel: string | null; agentEffort: AgentEffortLevel | null } {
  if (!tool) return { agentModel: null, agentEffort: null }
  if (scopedModel && matchesAgentProvider(scopedModel.provider, tool)) {
    const m = scopedModel.name.trim()
    const e = scopedModel.effort && scopedModel.effort !== 'default' ? scopedModel.effort : null
    return {
      agentModel: m && m !== AGENT_DEFAULT_MODEL_ID ? m : null,
      agentEffort: e
    }
  }
  if (activeLlm && matchesAgentProvider(activeLlm.activeLlmProviderId, tool)) {
    const m = (activeLlm.activeLlmModel ?? '').trim()
    const e = activeLlm.activeLlmEffort && activeLlm.activeLlmEffort !== 'default' ? activeLlm.activeLlmEffort : null
    return {
      agentModel: m && m !== AGENT_DEFAULT_MODEL_ID ? m : null,
      agentEffort: e
    }
  }
  return { agentModel: null, agentEffort: null }
}

export interface TagGoalGuardrails {
  maxActiveTasks: number
  maxRevisions: number
  maxStepsPerDraft: number
  maxDagDepth: number
  budgetUsd: number | null
}

export const DEFAULT_MAX_STEPS_PER_DRAFT = 10
const DEFAULT_MAX_DAG_DEPTH = 4

export const proposePlanTool: OpenAiToolDefinition = {
  type: 'function',
  function: {
    name: 'propose_tag_plan',
    description:
      '将当前标签的目标拆解成可确认的定时任务草案，覆盖旧草案，不写日历。先查空档，避开集中验收时间。独立任务可并行。',
    parameters: {
      type: 'object',
      required: ['steps'],
      properties: {
        summary: { type: 'string', description: '一句草案说明' },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: DEFAULT_MAX_STEPS_PER_DRAFT,
          items: {
            type: 'object',
            required: ['title', 'criteria', 'startAt', 'endAt'],
            properties: {
              title: { type: 'string' },
              criteria: { type: 'string', description: '交付物、共享文件交接与验收标准' },
              startAt: { type: 'string', description: '未来的 ISO 8601 时间，含时区' },
              endAt: { type: 'string' },
              agentTool: CHAT_AGENT_PARAMETER,
              agentModel: { type: 'string', description: '可选，智能体模型名（如 gemini-4-neon、gpt-6.3-astra）' },
              agentEffort: {
                type: 'string',
                enum: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
                description: '可选，推理强度'
              },
              priority: { type: 'string', enum: ['P0', 'P1', 'P2'] },
              gate: {
                type: 'string',
                enum: ['auto', 'human'],
                description: '托管串联策略：auto 表示低风险中间步骤完成后由主会话初审自动放行下游；human 表示关键节点需人工确认'
              },
              after: {
                type: 'array',
                items: { type: 'integer' },
                description: '直接前置任务编号，从 1 开始，只能依赖前面的任务'
              }
            }
          }
        }
      }
    }
  }
}

function validateAndNormalizeSteps(
  steps: unknown,
  now: number,
  handoffMode: 'managed' | 'step_review',
  opts?: {
    defaultAgent?: AgentLauncherTool
    explicitDefaultAgent?: AgentLauncherTool | null
    defaultAgentModel?: unknown
    defaultAgentEffort?: unknown
    scopedModel?: WorkProfile['model']
    activeLlm?: PlanModelFallback | null
  }
): Breakdown['steps'] {
  const invalid = () => new Error(t('请检查拆解任务的标题、验收标准、未来时段和前置依赖'))
  const defaultAgent = opts?.defaultAgent
  const defaultModel = normalizeModelValue(opts?.defaultAgentModel, invalid)
  const defaultEffort = normalizeEffortValue(opts?.defaultAgentEffort, invalid)
  if (!Array.isArray(steps) || !steps.length) throw invalid()
  if (steps.length > DEFAULT_MAX_STEPS_PER_DRAFT) {
    throw new Error(t('单次拆解步骤不能超过 {0} 项', DEFAULT_MAX_STEPS_PER_DRAFT))
  }
  const normalized: Breakdown['steps'] = []
  for (const raw of steps) {
    const step = raw as Record<string, unknown> | null
    if (!step || typeof step.title !== 'string' || typeof step.criteria !== 'string') throw invalid()
    const title = step.title.trim()
    const criteria = step.criteria.trim()
    const deps = step.after === undefined ? [] : step.after
    if (
      !title || title.length > 160 || !criteria || criteria.length > 2000 ||
      !Array.isArray(deps) || normalized.some(s => s.title === title) ||
      (step.priority !== undefined && !isTaskPriority(step.priority)) ||
      (step.gate !== undefined && step.gate !== 'auto' && step.gate !== 'human')
    ) throw invalid()

    const after = [...new Set<number>(deps)]
    if (after.some(n => !Number.isInteger(n) || n < 1 || n > normalized.length)) throw invalid()
    const readyAt = Math.max(0, ...after.map(n => normalized[n - 1].endAt))
    let startAt = parseTimestampArg(step.startAt)
    let endAt = parseTimestampArg(step.endAt)
    if (defaultAgent) {
      const minutes = step.durationMin ?? 45
      if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) throw invalid()
      startAt = after.length ? readyAt + 5 * 60_000 : now + 60_000
      endAt = startAt + Math.max(15, Math.min(240, Math.round(minutes))) * 60_000
    }
    if (!startAt || !endAt || startAt <= now || startAt < readyAt || endAt <= startAt) throw invalid()
    const explicitStepAgent = resolveChatAgent(step.agentTool)
    const agentTool = explicitStepAgent ?? defaultAgent ?? null
    const explicitStepModel = normalizeModelValue(step.agentModel, invalid)
    const explicitStepEffort = normalizeEffortValue(step.agentEffort, invalid)
    const canApplyTopDefaults = Boolean(
      agentTool &&
      (opts?.explicitDefaultAgent
        ? agentTool === opts.explicitDefaultAgent
        : !explicitStepAgent)
    )
    const inherited = resolveInheritedModelAndEffort(agentTool, opts?.scopedModel, opts?.activeLlm)
    const hasExplicitModel = Boolean(
      agentTool && (explicitStepModel !== undefined || (canApplyTopDefaults && defaultModel !== undefined))
    )
    const hasExplicitEffort = Boolean(
      agentTool && (explicitStepEffort !== undefined || (canApplyTopDefaults && defaultEffort !== undefined))
    )
    const agentModel = agentTool
      ? (explicitStepModel !== undefined
          ? explicitStepModel
          : (canApplyTopDefaults && defaultModel !== undefined ? defaultModel : inherited.agentModel))
      : null
    const agentEffort = agentTool
      ? (explicitStepEffort !== undefined
          ? explicitStepEffort
          : (canApplyTopDefaults && defaultEffort !== undefined ? defaultEffort : inherited.agentEffort))
      : null
    const defaultGate = handoffMode === 'step_review' || normalized.length === steps.length - 1 ? 'human' : 'auto'
    normalized.push({
      title, criteria, startAt, endAt, after,
      agentTool,
      ...(agentModel !== null ? { agentModel } : hasExplicitModel ? { agentModel: null } : {}),
      ...(agentEffort !== null ? { agentEffort } : hasExplicitEffort ? { agentEffort: null } : {}),
      gate: defaultAgent && handoffMode === 'step_review' ? 'human' : step.gate ?? defaultGate,
      priority: step.priority ?? 'P1',
      ...(defaultAgent ? { relativeTime: true } : {})
    })
  }
  const dag = detectDependencyCycle(normalized)
  if (dag.hasCycle) throw new Error(t('拆解步骤存在循环依赖，请重新调整'))
  if (dag.maxDepth > DEFAULT_MAX_DAG_DEPTH) {
    throw new Error(t('拆解依赖层级不能超过 {0} 层', DEFAULT_MAX_DAG_DEPTH))
  }
  return normalized
}

function requireOpenTag(cache: AppCacheDb, id: string): TagRecord {
  const tag = cache.getTag(id)
  if (!tag || tag.closedAt != null || tag.orchestrationState === 'closed') {
    throw new Error(t('项目或标签已失效'))
  }
  return tag
}

function checkCapacity(cache: AppCacheDb, tag: TagRecord, count: number) {
  const max = tag.maxActiveTasks ?? 12
  const open = cache.listCalendarAutomationsForTag(tag.id).filter(a => !isSubtaskClosed(a))
  if (open.length + count > max) {
    throw new Error(t('活跃任务数将超过该标签上限（{0} 项），请精简步骤或先收口', max))
  }
}

export function proposePlanRevision(
  cache: AppCacheDb,
  input: {
    tagId: string
    summary?: string | null
    steps: unknown
    now: number
    sourceMessageId?: string | null
    /** Only the global delegation tool supplies duration-based steps. */
    defaultAgent?: AgentLauncherTool
    explicitDefaultAgent?: AgentLauncherTool | null
    defaultAgentModel?: unknown
    defaultAgentEffort?: unknown
    activeLlm?: PlanModelFallback | null
  }
): TagPlanRevision {
  return cache.runInTransaction(() => {
    const tag = requireOpenTag(cache, input.tagId)
    const max = tag.maxRevisions ?? 5
    const count = cache.countTagPlanRevisions(tag.id)
    if (count >= max) {
      throw new Error(t('已达单标签拆解修订上限（{0} 次），请先收口现有任务', max))
    }
    const profile = scopedProfile(cache, tag.id, tag.projectId)
    const steps = validateAndNormalizeSteps(input.steps, input.now, tag.handoffMode ?? 'managed', {
      defaultAgent: input.defaultAgent,
      explicitDefaultAgent: input.explicitDefaultAgent,
      defaultAgentModel: input.defaultAgentModel,
      defaultAgentEffort: input.defaultAgentEffort,
      scopedModel: profile.model,
      activeLlm: input.activeLlm
    })
    checkCapacity(cache, tag, steps.length)
    const revision = cache.createTagPlanDraftRevision({
      id: randomUUID(), tagId: tag.id, projectId: tag.projectId, revision: count + 1,
      summary: input.summary?.trim() || null, steps,
      sourceMessageId: input.sourceMessageId ?? null, createdAt: input.now
    })
    cache.updateTagGoalState(tag.id, { orchestrationState: 'plan_pending' })
    const legacyPlan: Breakdown = { id: revision.id, tagId: tag.id, projectId: tag.projectId, steps }
    cache.setSetting(`plan:${tag.id}`, JSON.stringify(legacyPlan))
    return revision
  })
}

interface PlanDecision {
  tagId: string
  planId: string
  action: 'schedule' | 'discard' | 'launch'
  selectedStepIndices?: number[]
  idempotencyKey?: string
}

function selectSteps(plan: Breakdown, indices?: number[]) {
  if (indices !== undefined && (!Array.isArray(indices) ||
    indices.some(i => !Number.isInteger(i) || i < 0 || i >= plan.steps.length))) {
    throw new Error(t('草案已变更或已处理，请刷新'))
  }
  const chosen = plan.steps.map((_, idx) => idx).filter(idx => !indices || indices.includes(idx))
  if (!chosen.length) throw new Error(t('请至少勾选一项要排期的步骤'))
  for (const idx of chosen) {
    if (plan.steps[idx].after.some(n => !chosen.includes(n - 1) || n > idx || n < 1)) {
      throw new Error(t('所选步骤依赖了未勾选的前置任务，请同时勾选或调整顺序'))
    }
  }
  return chosen
}

export function confirmPlanRevision(
  cache: AppCacheDb,
  input: PlanDecision,
  calendarName: string,
  now: number,
  baseBranch: string | null = null,
  immediate?: { service?: WorkTaskService; launchImmediate?: boolean; activeLlm?: PlanModelFallback | null }
): { status: 'confirmed' | 'discarded' | 'already_confirmed'; eventIds: string[] } {
  const tasks = immediate?.service ?? new WorkTaskService({ cache, now: () => now })
  const launchImmediate = immediate?.launchImmediate ?? Boolean(immediate?.service)
  return cache.runInTransaction(() => {
    const tag = requireOpenTag(cache, input.tagId)
    const revision = cache.getTagPlanRevision(input.planId)
    // Setting-only drafts use the same selection, dependency and capacity checks.
    const plan = revision ?? getPlan(cache, tag.id)
    if (!plan || plan.id !== input.planId || plan.tagId !== tag.id || plan.projectId !== tag.projectId ||
        !['schedule', 'discard', 'launch'].includes(input.action)) {
      throw new Error(t('草案已变更或已处理，请刷新'))
    }
    if (revision?.status === 'confirmed') {
      return { status: 'already_confirmed', eventIds: revision.createdEventIds }
    }
    if (revision && revision.status !== 'draft') throw new Error(t('草案已变更或已处理，请刷新'))

    cache.setSetting(`plan:${tag.id}`, '')
    if (input.action === 'discard') {
      if (revision) cache.markTagPlanRevisionDecided(plan.id, 'discarded', now)
      const hasOpen = cache.listCalendarAutomationsForTag(tag.id).some(a => !isSubtaskClosed(a))
      cache.updateTagGoalState(tag.id, { orchestrationState: hasOpen ? 'active' : 'idle' })
      return { status: 'discarded', eventIds: [] }
    }

    const chosen = selectSteps(plan, input.selectedStepIndices)
    checkCapacity(cache, tag, chosen.length)
    const project = tag.projectId ? cache.getProjectById(tag.projectId) : null
    if (tag.projectId && !project) throw new Error(t('项目或标签已失效'))
    // Shift a late duration-based plan as one unit. Never move a specified wall-clock time.
    const shift = revision && plan.steps.every(s => s.relativeTime) && plan.steps.some(s => s.startAt <= now)
      ? Math.max(0, now - revision.createdAt) : 0
    const existing = new Set(cache.listCalendarAutomationsForTag(tag.id).map(a => a.eventId))
    const events = cache.getEffectiveCalendarEvents(existing)
    const created = new Map<number, string>()
    for (const idx of chosen) {
      const step = plan.steps[idx]
      const { title, criteria, agentTool } = step
      const startAt = step.startAt + shift
      const endAt = step.endAt + shift
      if (startAt <= now || events.some(e => e.title === title && e.startAt < endAt && startAt < e.endAt)) {
        throw new Error(t('时段已过或存在重复任务，请重新拆解'))
      }
      if (input.action === 'launch' && project && agentTool && !baseBranch) {
        throw new Error(t('未找到可用源分支，请仅排入日历并检查项目配置'))
      }
      const dependsOnEventIds = step.after.map(n => created.get(n - 1)!)
      const gate = step.gate === 'auto' ? 'auto' : 'human'
      const marker = gate === 'auto' ? t('托管串联·主会话自动放行') : t('关键节点·需人工确认')
      const inherited = resolveInheritedModelAndEffort(
        agentTool,
        scopedProfile(cache, tag.id, tag.projectId).model,
        immediate?.activeLlm
      )
      const rawStepModel = typeof step.agentModel === 'string' ? step.agentModel.trim() : ''
      const resolvedModel = agentTool
        ? (rawStepModel && rawStepModel !== AGENT_DEFAULT_MODEL_ID
            ? rawStepModel
            : (step.agentModel === undefined ? inherited.agentModel : null))
        : null
      const resolvedEffort = agentTool
        ? (step.agentEffort !== undefined
            ? (step.agentEffort && step.agentEffort !== 'default' ? step.agentEffort : null)
            : inherited.agentEffort)
        : null
      const { event } = tasks.createScheduledTask({
        title, startAt, endAt, calendarName,
        description: `[${marker}]\n${criteria}`,
        projectId: tag.projectId, tagId: tag.id, priority: step.priority,
        agentTool, agentModel: resolvedModel, agentEffort: resolvedEffort, dependsOnEventIds,
        autoCreateSession: input.action === 'launch' && !!agentTool,
        launchMode: launchImmediate && !dependsOnEventIds.length ? 'immediate' : 'scheduled',
        createWorktree: !!project && !!agentTool && !!baseBranch,
        baseBranch: project && agentTool ? baseBranch : null,
        deliveryMode: 'local_only'
      }, gate)
      created.set(idx, event.eventId)
    }

    const eventIds = [...created.values()]
    if (revision) cache.markTagPlanRevisionDecided(plan.id, 'confirmed', now, eventIds)
    cache.updateTagGoalState(tag.id, { orchestrationState: 'active' })
    return { status: 'confirmed', eventIds }
  })
}

export function proposePlan(
  cache: AppCacheDb,
  tagId: string,
  steps: unknown,
  now: number,
  activeLlm?: PlanModelFallback | null
) {
  const rev = proposePlanRevision(cache, { tagId, steps, now, activeLlm })
  return {
    ok: true,
    result: { draft: rev.id, count: rev.steps.length, created: false, requiresConfirmation: true }
  }
}

export function getPlan(cache: AppCacheDb, tagId: string): Breakdown | null {
  const tag = cache.getTag(tagId)
  if (!tag || tag.closedAt != null || tag.orchestrationState === 'closed') return null
  const draft = cache.getLatestTagPlanDraft(tagId)
  if (draft) {
    return {
      id: draft.id,
      tagId: draft.tagId,
      projectId: draft.projectId,
      steps: draft.steps
    }
  }
  return JSON.parse(cache.getSetting(`plan:${tagId}`) || 'null')
}

export function confirmPlan(
  cache: AppCacheDb,
  input: Omit<PlanDecision, 'planId'> & { id: string },
  calendarName: string,
  now: number,
  baseBranch: string | null = null,
  activeLlm?: PlanModelFallback | null
) {
  const { id, ...decision } = input
  if (!input.idempotencyKey && cache.getTagPlanRevision(id)?.status === 'confirmed') {
    throw new Error(t('草案已变更或已处理，请刷新'))
  }
  return confirmPlanRevision(
    cache,
    { ...decision, planId: id },
    calendarName,
    now,
    baseBranch,
    activeLlm ? { launchImmediate: false, activeLlm } : undefined
  ).eventIds
}
