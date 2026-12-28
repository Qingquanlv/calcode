import { WorkTaskService } from './work-task-service'
import { randomUUID } from 'node:crypto'
import type { AppCacheDb } from '../db/app-cache'
import type { Breakdown } from '../../shared/workbench'
import { t } from '../../shared/i18n'
import { CHAT_AGENT_PARAMETER, parseTimestampArg, resolveChatAgent } from './tools/tool-context'
import type { OpenAiToolDefinition } from './openai-client'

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
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 12,
          items: {
            type: 'object',
            required: ['title', 'criteria', 'startAt', 'endAt'],
            properties: {
              title: { type: 'string' },
              criteria: { type: 'string', description: '交付物、共享文件交接与验收标准' },
              startAt: { type: 'string', description: '未来的 ISO 8601 时间，含时区' },
              endAt: { type: 'string' },
              agentTool: CHAT_AGENT_PARAMETER,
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

export function proposePlan(cache: AppCacheDb, tagId: string, steps: unknown, now: number) {
  const tag = cache.getTag(tagId)
  if (!tag) throw new Error(t('未找到指定的标签'))
  const invalid = () => new Error(t('请检查拆解任务的标题、验收标准、未来时段和前置依赖'))
  if (!Array.isArray(steps) || !steps.length || steps.length > 12) throw invalid()
  const plan: Breakdown = { id: randomUUID(), tagId, projectId: tag.projectId, steps: [] }
  for (const step of steps) {
    const startAt = parseTimestampArg(step?.startAt)
    const endAt = parseTimestampArg(step?.endAt)
    const after = step?.after ?? []
    if (
      !startAt ||
      !endAt ||
      startAt <= now ||
      endAt <= startAt ||
      typeof step.title !== 'string' ||
      !step.title.trim() ||
      step.title.length > 160 ||
      typeof step.criteria !== 'string' ||
      !step.criteria.trim() ||
      step.criteria.length > 2000 ||
      !Array.isArray(after) ||
      after.some(
        (n) => !Number.isInteger(n) || n <= 0 || n > plan.steps.length || plan.steps[n - 1].endAt > startAt
      ) ||
      plan.steps.some((s) => s.title === step.title.trim())
    )
      throw invalid()
    plan.steps.push({
      title: step.title.trim(),
      criteria: step.criteria.trim(),
      startAt,
      endAt,
      after: [...new Set<number>(after)],
      agentTool: resolveChatAgent(step.agentTool)
    })
  }
  cache.setSetting(`plan:${tagId}`, JSON.stringify(plan))
  return {
    ok: true,
    result: { draft: plan.id, count: plan.steps.length, created: false, requiresConfirmation: true }
  }
}

export function getPlan(cache: AppCacheDb, tagId: string): Breakdown | null {
  if (!cache.getTag(tagId)) return null
  return JSON.parse(cache.getSetting(`plan:${tagId}`) || 'null')
}

export function confirmPlan(
  cache: AppCacheDb,
  input: { tagId: string; id: string; action: 'schedule' | 'discard' | 'launch' },
  calendarName: string,
  now: number,
  baseBranch: string | null = null
) {
  // Batch writes share a transaction. Dispatch and board notifications happen once, after commit.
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
