import { t } from '../../shared/i18n'
import type { AppCacheDb } from '../db/app-cache'

export const DEFAULT_TAG_BUDGET_USD = 5
export const DEFAULT_DAILY_BUDGET_USD = 15

export interface BudgetEvaluation {
  tagSpentUsd: number
  tagBudgetUsd: number | null
  dailySpentUsd: number
  dailyBudgetUsd: number | null
  level: 'ok' | 'warn_80' | 'exceeded_100'
  shouldBlockDispatch: boolean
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
