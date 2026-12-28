import { isSubtaskClosed } from './calendar-events'
import { t } from './i18n'
import type { CalendarEventAutomation, CalendarEventItem } from './types'

export type DependencyState = 'ready' | 'waiting' | 'blocked'

export interface DependencyEvaluation {
  state: DependencyState
  waitingIds: string[]
  blockedIds: string[]
  reason: string | null
}

export interface DependencyEvaluationContext {
  automationsByEventId: ReadonlyMap<string, CalendarEventAutomation>
  eventsById: ReadonlyMap<string, CalendarEventItem>
  completedManualEventIds: ReadonlySet<string>
}

export function normalizeDependsOnEventIds(
  eventId: string,
  raw: readonly string[] | null | undefined
): string[] {
  if (!raw || raw.length === 0) return []
  const selfId = eventId.trim()
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = item.trim()
    if (!clean || clean === selfId || seen.has(clean)) continue
    seen.add(clean)
    result.push(clean)
  }
  return result
}

export function detectDependencyCycle(
  steps: ReadonlyArray<{ after?: readonly number[] }>
): { hasCycle: boolean; maxDepth: number } {
  const n = steps.length
  if (n === 0) return { hasCycle: false, maxDepth: 0 }
  // 0 = unvisited, 1 = visiting, 2 = visited
  const state = new Uint8Array(n)
  const depth = new Int32Array(n)
  let hasCycle = false

  const dfs = (idx: number): number => {
    if (state[idx] === 1) {
      hasCycle = true
      return 0
    }
    if (state[idx] === 2) return depth[idx]
    state[idx] = 1
    let maxParent = 0
    for (const rawDep of steps[idx].after ?? []) {
      if (!Number.isInteger(rawDep) || rawDep < 1 || rawDep > n) continue
      const depIdx = rawDep - 1
      if (depIdx === idx) {
        hasCycle = true
        continue
      }
      const d = dfs(depIdx)
      if (d > maxParent) maxParent = d
    }
    state[idx] = 2
    depth[idx] = maxParent + 1
    return depth[idx]
  }

  let maxDepth = 0
  for (let i = 0; i < n; i++) {
    const d = dfs(i)
    if (d > maxDepth) maxDepth = d
  }
  return { hasCycle, maxDepth }
}

export function wouldCreateDependencyCycle(
  eventId: string,
  nextDeps: readonly string[],
  depsByEventId: ReadonlyMap<string, readonly string[]>
): boolean {
  const selfId = eventId.trim()
  if (!selfId) return false
  const stack: string[] = []
  const visited = new Set<string>()
  for (const rawDep of nextDeps) {
    const dep = typeof rawDep === 'string' ? rawDep.trim() : ''
    if (!dep) continue
    if (dep === selfId) return true
    if (!visited.has(dep)) {
      visited.add(dep)
      stack.push(dep)
    }
  }
  while (stack.length > 0) {
    const current = stack.pop()!
    const upstream = depsByEventId.get(current)
    if (!upstream || upstream.length === 0) continue
    for (const rawParent of upstream) {
      const parent = typeof rawParent === 'string' ? rawParent.trim() : ''
      if (!parent) continue
      if (parent === selfId) return true
      if (!visited.has(parent)) {
        visited.add(parent)
        stack.push(parent)
      }
    }
  }
  return false
}

function isBlockedAutomation(auto: CalendarEventAutomation): boolean {
  return (
    auto.runState === 'failed' ||
    auto.runState === 'cancelled' ||
    auto.runState === 'dropped' ||
    auto.status === 'failed' ||
    auto.status === 'interrupted'
  )
}

function labelForEvent(
  depId: string,
  ctx: DependencyEvaluationContext
): string {
  const title = ctx.eventsById.get(depId)?.title?.trim()
  return title || depId
}

export function evaluateTaskDependencies(
  eventId: string,
  deps: readonly string[] | null | undefined,
  ctx: DependencyEvaluationContext
): DependencyEvaluation {
  const normalized = normalizeDependsOnEventIds(eventId, deps)
  if (normalized.length === 0) {
    return { state: 'ready', waitingIds: [], blockedIds: [], reason: null }
  }

  const waitingIds: string[] = []
  const blockedIds: string[] = []
  let firstBlockedReason: string | null = null

  for (const depId of normalized) {
    const auto = ctx.automationsByEventId.get(depId)
    const ev = ctx.eventsById.get(depId)

    if (auto) {
      if (auto.runState === 'completed') continue
      if (isBlockedAutomation(auto)) {
        blockedIds.push(depId)
        if (!firstBlockedReason) {
          const label = labelForEvent(depId, ctx)
          if (auto.runState === 'cancelled' || auto.runState === 'dropped') {
            firstBlockedReason = t('前置任务已取消：{0}（需手动处理或解除依赖）', label)
          } else {
            firstBlockedReason = t('前置任务执行异常：{0}（需手动处理或解除依赖）', label)
          }
        }
        continue
      }
      if (!ev) {
        blockedIds.push(depId)
        if (!firstBlockedReason) {
          firstBlockedReason = t('前置任务已删除：{0}（需手动解除依赖）', labelForEvent(depId, ctx))
        }
        continue
      }
      if (!isSubtaskClosed(auto) && ctx.completedManualEventIds.has(depId)) continue
      waitingIds.push(depId)
      continue
    }

    if (!ev) {
      blockedIds.push(depId)
      if (!firstBlockedReason) {
        firstBlockedReason = t('前置任务已删除：{0}（需手动解除依赖）', depId)
      }
      continue
    }

    if (ctx.completedManualEventIds.has(depId)) continue
    waitingIds.push(depId)
  }

  if (blockedIds.length > 0) {
    return {
      state: 'blocked',
      waitingIds,
      blockedIds,
      reason: firstBlockedReason
    }
  }

  if (waitingIds.length > 0) {
    const firstLabel = labelForEvent(waitingIds[0], ctx)
    const reason =
      waitingIds.length === 1
        ? t('等待前置任务完成：{0}', firstLabel)
        : t('等待前置任务完成：{0} 等 {1} 项', firstLabel, waitingIds.length)
    return {
      state: 'waiting',
      waitingIds,
      blockedIds: [],
      reason
    }
  }

  return { state: 'ready', waitingIds: [], blockedIds: [], reason: null }
}
