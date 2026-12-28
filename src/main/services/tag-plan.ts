import { WorkTaskService } from './work-task-service'
import { randomUUID } from 'node:crypto'
import type { AppCacheDb } from '../db/app-cache'
import type { TagPlanRevision } from '../db/tag-plan-repository'
import { isSubtaskClosed } from '../../shared/calendar-events'
import { detectDependencyCycle } from '../../shared/task-dependencies'
import type { Breakdown } from '../../shared/workbench'
import { t } from '../../shared/i18n'
import { CHAT_AGENT_PARAMETER, parseTimestampArg, resolveChatAgent } from './tools/tool-context'
import type { OpenAiToolDefinition } from './openai-client'

export type { TagPlanRevision }

export interface TagGoalGuardrails {
  maxActiveTasks: number
  maxRevisions: number
  maxStepsPerDraft: number
  maxDagDepth: number
  budgetUsd: number | null
}

const DEFAULT_MAX_STEPS_PER_DRAFT = 10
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
  maxSteps: number,
  maxDagDepth: number,
  handoffMode: 'managed' | 'step_review' = 'managed'
): Breakdown['steps'] {
  const invalid = () => new Error(t('请检查拆解任务的标题、验收标准、未来时段和前置依赖'))
  if (!Array.isArray(steps) || !steps.length) throw invalid()
  if (steps.length > maxSteps) {
    throw new Error(t('单次拆解步骤不能超过 {0} 项', maxSteps))
  }
  const normalized: Breakdown['steps'] = []
  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx] as Record<string, unknown> | null | undefined
    const startAt = parseTimestampArg(step?.startAt)
    const endAt = parseTimestampArg(step?.endAt)
    const rawAfter = step?.after ?? []
    if (
      !startAt ||
      !endAt ||
      startAt <= now ||
      endAt <= startAt ||
      typeof step?.title !== 'string' ||
      !step.title.trim() ||
      step.title.length > 160 ||
      typeof step?.criteria !== 'string' ||
      !step.criteria.trim() ||
      step.criteria.length > 2000 ||
      !Array.isArray(rawAfter)
    ) {
      throw invalid()
    }
    const after = [...new Set<number>(rawAfter as number[])]
    if (
      after.some(
        (n) => !Number.isInteger(n) || n <= 0 || n > normalized.length || normalized[n - 1].endAt > startAt
      ) ||
      normalized.some((s) => s.title === (step.title as string).trim())
    ) {
      throw invalid()
    }
    const defaultGate: 'auto' | 'human' =
      handoffMode === 'step_review' ? 'human' : idx === steps.length - 1 ? 'human' : 'auto'
    const gate: 'auto' | 'human' =
      step.gate === 'auto' || step.gate === 'human' ? step.gate : defaultGate
    normalized.push({
      title: (step.title as string).trim(),
      criteria: (step.criteria as string).trim(),
      startAt,
      endAt,
      after,
      agentTool: resolveChatAgent(step.agentTool),
      gate
    })
  }
  const dag = detectDependencyCycle(normalized)
  if (dag.hasCycle) {
    throw new Error(t('拆解步骤存在循环依赖，请重新调整'))
  }
  if (dag.maxDepth > maxDagDepth) {
    throw new Error(t('拆解依赖层级不能超过 {0} 层', maxDagDepth))
  }
  return normalized
}

export function proposePlanRevision(
  cache: AppCacheDb,
  input: {
    tagId: string
    summary?: string | null
    steps: unknown
    now: number
    sourceMessageId?: string | null
  }
): TagPlanRevision {
  const tag = cache.getTag(input.tagId)
  if (!tag) throw new Error(t('未找到指定的标签'))

  const maxRevisions = tag.maxRevisions ?? 5
  const maxActiveTasks = tag.maxActiveTasks ?? 12
  const currentRevisions = cache.countTagPlanRevisions(input.tagId)
  if (currentRevisions >= maxRevisions) {
    throw new Error(t('已达单标签拆解修订上限（{0} 次），请先收口现有任务', maxRevisions))
  }

  const normalized = validateAndNormalizeSteps(
    input.steps,
    input.now,
    DEFAULT_MAX_STEPS_PER_DRAFT,
    DEFAULT_MAX_DAG_DEPTH,
    tag.handoffMode ?? 'managed'
  )

  const openCount = cache
    .listCalendarAutomationsForTag(input.tagId)
    .filter((a) => !isSubtaskClosed(a)).length
  if (openCount + normalized.length > maxActiveTasks) {
    throw new Error(t('活跃任务数将超过该标签上限（{0} 项），请精简步骤或先收口', maxActiveTasks))
  }

  const revision = cache.createTagPlanDraftRevision({
    id: randomUUID(),
    tagId: input.tagId,
    projectId: tag.projectId,
    revision: currentRevisions + 1,
    summary: input.summary?.trim() || null,
    steps: normalized,
    sourceMessageId: input.sourceMessageId ?? null,
    createdAt: input.now
  })
  cache.updateTagGoalState(input.tagId, { orchestrationState: 'plan_pending' })
  // Keep legacy setting pointer in sync for existing consumers
  const legacyPlan: Breakdown = {
    id: revision.id,
    tagId: revision.tagId,
    projectId: revision.projectId,
    steps: revision.steps
  }
  cache.setSetting(`plan:${input.tagId}`, JSON.stringify(legacyPlan))
  return revision
}

export function confirmPlanRevision(
  cache: AppCacheDb,
  input: {
    tagId: string
    planId: string
    action: 'schedule' | 'discard' | 'launch'
    selectedStepIndices?: number[]
    idempotencyKey?: string
  },
  calendarName: string,
  now: number,
  baseBranch: string | null = null
): { status: 'confirmed' | 'discarded' | 'already_confirmed'; eventIds: string[] } {
  const tasks = new WorkTaskService({ cache, now: () => now })
  return cache.runInTransaction(() => {
    const rev = cache.getTagPlanRevision(input.planId)
    const tag = cache.getTag(input.tagId)
    if (!rev || rev.tagId !== input.tagId || !tag || rev.projectId !== tag.projectId) {
      throw new Error(t('草案已变更或已处理，请刷新'))
    }
    if (rev.status === 'confirmed') {
      return { status: 'already_confirmed', eventIds: rev.createdEventIds }
    }
    if (rev.status !== 'draft' || !['schedule', 'discard', 'launch'].includes(input.action)) {
      throw new Error(t('草案已变更或已处理，请刷新'))
    }

    cache.setSetting(`plan:${input.tagId}`, '')
    if (input.action === 'discard') {
      cache.markTagPlanRevisionDecided(rev.id, 'discarded', now, [])
      const hasOpen = cache
        .listCalendarAutomationsForTag(input.tagId)
        .some((a) => !isSubtaskClosed(a))
      cache.updateTagGoalState(input.tagId, { orchestrationState: hasOpen ? 'active' : 'idle' })
      return { status: 'discarded', eventIds: [] }
    }

    const selectedSet = input.selectedStepIndices
      ? new Set(input.selectedStepIndices.filter((i) => Number.isInteger(i) && i >= 0 && i < rev.steps.length))
      : null
    const chosenIndices = rev.steps
      .map((_, idx) => idx)
      .filter((idx) => (selectedSet ? selectedSet.has(idx) : true))
    if (chosenIndices.length === 0) {
      throw new Error(t('请至少勾选一项要排期的步骤'))
    }

    const chosenSet = new Set(chosenIndices)
    for (const stepIdx of chosenIndices) {
      const step = rev.steps[stepIdx]
      const missingDep = step.after.some((n) => !chosenSet.has(n - 1))
      if (missingDep) {
        throw new Error(t('所选步骤依赖了未勾选的前置任务，请同时勾选或调整顺序'))
      }
    }

    const project = tag.projectId ? cache.getProjectById(tag.projectId) : null
    const existing = new Set(cache.listCalendarAutomationsForTag(input.tagId).map((a) => a.eventId))
    const events = cache.getEffectiveCalendarEvents().filter((e) => existing.has(e.eventId))
    const indexToEventId = new Map<number, string>()
    const createdIds: string[] = []

    for (const stepIdx of chosenIndices) {
      const step = rev.steps[stepIdx]
      const { startAt, endAt, title, criteria, agentTool } = step
      if (startAt <= now || events.some((e) => e.title === title && e.startAt < endAt && startAt < e.endAt)) {
        throw new Error(t('时段已过或存在重复任务，请重新拆解'))
      }
      if (input.action === 'launch' && project && agentTool && !baseBranch) {
        throw new Error(t('未找到可用源分支，请仅排入日历并检查项目配置'))
      }
      const mappedDeps = step.after
        .map((n) => indexToEventId.get(n - 1))
        .filter((id): id is string => Boolean(id))
      const gateTag = step.gate === 'human' ? `[${t('关键节点·需人工确认')}]` : `[${t('托管串联·主会话自动放行')}]`
      const { event } = tasks.createScheduledTask({
        title,
        startAt,
        endAt,
        description: `${gateTag}\n${criteria}`,
        calendarName,
        projectId: tag.projectId,
        tagId: input.tagId,
        agentTool,
        dependsOnEventIds: mappedDeps,
        autoCreateSession: input.action === 'launch' && !!agentTool,
        launchMode: 'scheduled',
        createWorktree: !!project && !!agentTool && !!baseBranch,
        baseBranch: project && agentTool ? baseBranch : null,
        deliveryMode: 'local_only'
      })
      indexToEventId.set(stepIdx, event.eventId)
      createdIds.push(event.eventId)
    }

    cache.markTagPlanRevisionDecided(rev.id, 'confirmed', now, createdIds)
    cache.updateTagGoalState(input.tagId, { orchestrationState: 'active' })
    return { status: 'confirmed', eventIds: createdIds }
  })
}

export function proposePlan(cache: AppCacheDb, tagId: string, steps: unknown, now: number) {
  const rev = proposePlanRevision(cache, { tagId, steps, now })
  return {
    ok: true,
    result: { draft: rev.id, count: rev.steps.length, created: false, requiresConfirmation: true }
  }
}

export function getPlan(cache: AppCacheDb, tagId: string): Breakdown | null {
  if (!cache.getTag(tagId)) return null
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
  input: {
    tagId: string
    id: string
    action: 'schedule' | 'discard' | 'launch'
    selectedStepIndices?: number[]
    idempotencyKey?: string
  },
  calendarName: string,
  now: number,
  baseBranch: string | null = null
) {
  const rev = cache.getTagPlanRevision(input.id)
  if (rev) {
    if (rev.status === 'confirmed' && input.idempotencyKey) {
      return rev.createdEventIds
    }
    if (rev.status !== 'draft') {
      throw new Error(t('草案已变更或已处理，请刷新'))
    }
    const res = confirmPlanRevision(
      cache,
      {
        tagId: input.tagId,
        planId: input.id,
        action: input.action,
        selectedStepIndices: input.selectedStepIndices,
        idempotencyKey: input.idempotencyKey
      },
      calendarName,
      now,
      baseBranch
    )
    return res.eventIds
  }
  // Fallback for legacy setting-only drafts
  const tasks = new WorkTaskService({ cache, now: () => now })
  return cache.runInTransaction(() => {
    const { tagId, id, action } = input
    const plan = getPlan(cache, tagId)
    const tag = cache.getTag(tagId)
    if (
      !plan ||
      plan.id !== id ||
      !tag ||
      plan.projectId !== tag.projectId ||
      !['schedule', 'discard', 'launch'].includes(action)
    ) {
      throw new Error(t('草案已变更或已处理，请刷新'))
    }
    cache.setSetting(`plan:${tagId}`, '')
    const ids: string[] = []
    if (action === 'discard') return ids
    const project = tag.projectId ? cache.getProjectById(tag.projectId) : null
    const existing = new Set(cache.listCalendarAutomationsForTag(tagId).map((a) => a.eventId))
    const events = cache.getEffectiveCalendarEvents().filter((e) => existing.has(e.eventId))
    for (const step of plan.steps) {
      const { startAt, endAt, title, criteria, agentTool } = step
      if (startAt <= now || events.some((e) => e.title === title && e.startAt < endAt && startAt < e.endAt)) {
        throw new Error(t('时段已过或存在重复任务，请重新拆解'))
      }
      if (action === 'launch' && project && agentTool && !baseBranch) {
        throw new Error(t('未找到可用源分支，请仅排入日历并检查项目配置'))
      }
      const { event } = tasks.createScheduledTask({
        title,
        startAt,
        endAt,
        description: criteria,
        calendarName,
        projectId: tag.projectId,
        tagId,
        agentTool,
        dependsOnEventIds: step.after.map((n) => ids[n - 1]),
        autoCreateSession: action === 'launch' && !!agentTool,
        launchMode: 'scheduled',
        createWorktree: !!project && !!agentTool && !!baseBranch,
        baseBranch: project && agentTool ? baseBranch : null,
        deliveryMode: 'local_only'
      })
      ids.push(event.eventId)
    }
    return ids
  })
}
