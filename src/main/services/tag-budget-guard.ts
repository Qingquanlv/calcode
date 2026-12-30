import { sessionKey, type ToolType } from '../../shared/agents'
import type { SessionRuntimeState } from '../../shared/types'
import { computeTokenUsageInWindow } from './token-pricing'
import { t } from '../../shared/i18n'
import type { AppCacheDb } from '../db/app-cache'

export const DEFAULT_TAG_BUDGET_USD = 5
export const DEFAULT_DAILY_BUDGET_USD = 15

export interface DispatchSpend {
  tagSpentUsd: number | null
  dailySpentUsd: number
  dailyBudgetUsd?: number | null
}

/** Use the dashboard's local token accounting. A session linked to several blocks counts only once. */
export function createDispatchBudgetReader(
  cache: AppCacheDb,
  getRuntime: (tool: ToolType, sessionId: string) => Promise<SessionRuntimeState | null>,
  getDailyBudgetUsd?: () => number | null
) {
  async function measure(now: number) {
    const start = new Date(now).setHours(0, 0, 0, 0)
    const sessions = new Map<string, { tool: ToolType; id: string; tags: Set<string> }>()
    const budgeted = new Set(cache.listTags().filter(tag => (tag.budgetUsd ?? 0) > 0).map(tag => tag.id))
    for (const task of cache.listCalendarAutomations()) {
      const { agentTool: tool, createdSessionId: id, tagId } = task
      if (!tool || !id || (task.closedAt != null && task.closedAt < start && !budgeted.has(tagId ?? ''))) continue
      const key = sessionKey(tool, id)
      const ref = sessions.get(key) ?? { tool, id, tags: new Set<string>() }
      if (tagId) ref.tags.add(tagId)
      sessions.set(key, ref)
    }
    let daily = 0
    const totals = new Map<string, number>()
    const unknown = new Set<string>()
    // Bound simultaneous adapter reads and share one snapshot across all candidates in this tick.
    const queue = sessions.values()
    async function worker() {
      for (const { tool, id, tags } of queue) {
        const state = await getRuntime(tool, id).catch(() => null)
        if (!state || (!state.tokenSamples?.length && !state.tokenUsage && !state.turns.length)) {
          for (const tag of tags) unknown.add(tag)
          continue
        }
        if (state.tokenSamples?.length || state.turns.length || state.lastMessageTs >= start) {
          daily += computeTokenUsageInWindow(tool, state, [], start, now).estimatedCostUsd
        }
        const lifetime = computeTokenUsageInWindow(tool, state, [], 0, now).estimatedCostUsd
        for (const tag of tags) totals.set(tag, (totals.get(tag) ?? 0) + lifetime)
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, sessions.size) }, worker))
    return { daily, totals, unknown }
  }
  let sample: { at: number; data: ReturnType<typeof measure> } | undefined
  return async (tagId: string | null, now: number): Promise<DispatchSpend> => {
    if (sample?.at !== now) sample = { at: now, data: measure(now) }
    const { daily, totals, unknown } = await sample.data
    const dailyBudgetUsd = getDailyBudgetUsd ? getDailyBudgetUsd() : undefined
    return {
      dailySpentUsd: daily,
      tagSpentUsd: tagId && unknown.has(tagId) ? null : totals.get(tagId ?? '') ?? 0,
      ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {})
    }
  }
}

export interface BudgetEvaluation {
  tagSpentUsd: number
  tagBudgetUsd: number | null
  dailySpentUsd: number
  dailyBudgetUsd: number | null
  level: 'ok' | 'warn_80' | 'exceeded_100'
  shouldBlockDispatch: boolean
  blockedBy?: 'tag' | 'daily'
  reason: string | null
}

export function evaluateTagAndDailyBudget(input: {
  cache: AppCacheDb
  tagId: string | null
  tagSpentUsd: number
  dailySpentUsd: number
  dailyBudgetUsd?: number | null
  budgetOverrideApproved?: boolean
}): BudgetEvaluation {
  const tag = input.tagId ? input.cache.getTag(input.tagId) : null
  const tagBudgetUsd = tag ? (tag.budgetUsd ?? null) : null
  const dailyBudgetUsd =
    input.dailyBudgetUsd !== undefined ? input.dailyBudgetUsd : DEFAULT_DAILY_BUDGET_USD

  const tagRatio = tagBudgetUsd && tagBudgetUsd > 0 ? input.tagSpentUsd / tagBudgetUsd : 0
  const dailyRatio = dailyBudgetUsd && dailyBudgetUsd > 0 ? input.dailySpentUsd / dailyBudgetUsd : 0

  if (tagRatio >= 1) {
    return {
      tagSpentUsd: input.tagSpentUsd,
      tagBudgetUsd,
      dailySpentUsd: input.dailySpentUsd,
      dailyBudgetUsd,
      level: 'exceeded_100',
      shouldBlockDispatch: !input.budgetOverrideApproved,
      blockedBy: 'tag',
      reason: t('标签预算已达上限（${0} / ${1}），需人工放行或提高上限', input.tagSpentUsd.toFixed(2), tagBudgetUsd!.toFixed(2))
    }
  }
  if (dailyRatio >= 1) {
    return {
      tagSpentUsd: input.tagSpentUsd,
      tagBudgetUsd,
      dailySpentUsd: input.dailySpentUsd,
      dailyBudgetUsd,
      level: 'exceeded_100',
      shouldBlockDispatch: !input.budgetOverrideApproved,
      blockedBy: 'daily',
      reason: t('今日总预算已达上限（${0} / ${1}），新任务派发已暂停', input.dailySpentUsd.toFixed(2), dailyBudgetUsd!.toFixed(2))
    }
  }
  if (tagRatio >= 0.8 || dailyRatio >= 0.8) {
    return {
      tagSpentUsd: input.tagSpentUsd,
      tagBudgetUsd,
      dailySpentUsd: input.dailySpentUsd,
      dailyBudgetUsd,
      level: 'warn_80',
      shouldBlockDispatch: false,
      reason: t('已接近预设预算上限（≥80%），请注意控制后续拆解规模')
    }
  }
  return {
    tagSpentUsd: input.tagSpentUsd,
    tagBudgetUsd,
    dailySpentUsd: input.dailySpentUsd,
    dailyBudgetUsd,
    level: 'ok',
    shouldBlockDispatch: false,
    reason: null
  }
}
