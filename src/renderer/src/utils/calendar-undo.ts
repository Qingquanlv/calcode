import { TOOL_LABELS } from '../../../shared/agents'
import { isSubtaskClosed } from '../../../shared/calendar-events'
import { t } from '../../../shared/i18n'
import type {
  CalendarAutomationSnapshot,
  CalendarAutomationStatus,
  CalendarAutomationUndoBlockedReason,
  CalendarEventAutomation,
  CalendarEventAutomationInput,
  PendingCalendarOp,
  RestoreCalendarAutomationResult
} from '../../../shared/types'
import { pushCalendarHistory, type CalendarHistorySnapshot } from './calendar-shortcuts'

type UntriggeredAutomationStatus = Extract<
  CalendarAutomationStatus,
  'pending' | 'queued' | 'missed' | 'failed'
>

const UNTRIGGERED_STATUSES = new Set<UntriggeredAutomationStatus>([
  'pending',
  'queued',
  'missed',
  'failed'
])

function isUntriggeredStatus(status: CalendarAutomationStatus): status is UntriggeredAutomationStatus {
  return UNTRIGGERED_STATUSES.has(status as UntriggeredAutomationStatus)
}

export function automationToSnapshot(
  auto: CalendarEventAutomation | null | undefined
): CalendarAutomationSnapshot | null {
  if (!auto) return null
  return {
    projectId: auto.projectId ?? null,
    projectName: auto.projectName ?? null,
    projectPath: auto.projectPath ?? null,
    tagId: auto.tagId ?? null,
    tagName: auto.tagName ?? null,
    priority: auto.priority,
    ...(auto.sourceKind ? { sourceKind: auto.sourceKind } : {}),
    sourceRef: auto.sourceRef ?? null,
    sourceUrl: auto.sourceUrl ?? null,
    description: auto.description ?? null,
    agentTool: auto.agentTool ?? null,
    agentModel: auto.agentModel ?? null,
    agentEffort: auto.agentEffort ?? null,
    autoCreateSession: Boolean(auto.autoCreateSession),
    allowEarlyStart: Boolean(auto.allowEarlyStart),
    dependsOnEventIds: [...(auto.dependsOnEventIds ?? [])],
    createWorktree: Boolean(auto.createWorktree),
    worktreeMode: auto.worktreeMode ?? 'isolated',
    baseBranch: auto.baseBranch ?? null,
    launchMode: auto.launchMode ?? 'scheduled',
    bindingId: auto.bindingId ?? null,
    preRunPrompt: auto.preRunPrompt ?? null,
    executionSkill: auto.executionSkill ?? null,
    ...(auto.deliveryMode ? { deliveryMode: auto.deliveryMode } : {}),
    ...(isUntriggeredStatus(auto.status) ? { status: auto.status } : {})
  }
}

export function automationInputToSnapshot(
  input: CalendarEventAutomationInput | null,
  existing?: CalendarEventAutomation | null
): CalendarAutomationSnapshot | null {
  if (!input) return null
  const nextStatus: UntriggeredAutomationStatus | undefined =
    input.resetStatusToPending || !existing
      ? 'pending'
      : isUntriggeredStatus(existing.status)
        ? (!input.autoCreateSession && existing.status === 'queued' ? 'pending' : existing.status)
        : undefined
  return {
    projectId: input.projectId ?? null,
    projectName: input.projectName ?? null,
    projectPath: input.projectPath ?? null,
    tagId: input.tagId ?? null,
    tagName: input.tagName ?? null,
    priority: input.priority !== undefined ? input.priority ?? 'P1' : existing?.priority ?? 'P1',
    ...(input.sourceKind !== undefined
      ? { sourceKind: input.sourceKind }
      : existing?.sourceKind
        ? { sourceKind: existing.sourceKind }
        : {}),
    sourceRef: input.sourceRef !== undefined ? input.sourceRef ?? null : existing?.sourceRef ?? null,
    sourceUrl: input.sourceUrl !== undefined ? input.sourceUrl ?? null : existing?.sourceUrl ?? null,
    description: input.description !== undefined ? input.description ?? null : existing?.description ?? null,
    agentTool: input.agentTool ?? null,
    agentModel: input.agentModel ?? null,
    agentEffort: input.agentEffort ?? null,
    autoCreateSession: Boolean(input.autoCreateSession),
    allowEarlyStart:
      input.allowEarlyStart !== undefined
        ? Boolean(input.allowEarlyStart)
        : Boolean(existing?.allowEarlyStart),
    dependsOnEventIds:
      input.dependsOnEventIds !== undefined
        ? [...input.dependsOnEventIds]
        : [...(existing?.dependsOnEventIds ?? [])],
    createWorktree: Boolean(input.createWorktree),
    worktreeMode: input.worktreeMode ?? existing?.worktreeMode ?? 'isolated',
    baseBranch: input.baseBranch ?? null,
    launchMode: input.launchMode ?? existing?.launchMode ?? 'scheduled',
    bindingId:
      input.bindingId !== undefined
        ? input.bindingId ?? null
        : existing?.bindingId ?? null,
    preRunPrompt:
      input.preRunPrompt !== undefined
        ? input.preRunPrompt ?? null
        : existing?.preRunPrompt ?? null,
    executionSkill:
      input.executionSkill !== undefined
        ? input.executionSkill ?? null
        : existing?.executionSkill ?? null,
    ...(input.deliveryMode !== undefined
      ? { deliveryMode: input.deliveryMode }
      : existing?.deliveryMode
        ? { deliveryMode: existing.deliveryMode }
        : {}),
    ...(nextStatus ? { status: nextStatus } : {})
  }
}

export function areAutomationSnapshotsEqual(
  a: CalendarAutomationSnapshot | null,
  b: CalendarAutomationSnapshot | null
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const depsA = a.dependsOnEventIds ?? []
  const depsB = b.dependsOnEventIds ?? []
  const depsEqual = depsA.length === depsB.length && depsA.every((id, idx) => id === depsB[idx])
  return (
    (a.projectId ?? null) === (b.projectId ?? null) &&
    (a.projectName ?? null) === (b.projectName ?? null) &&
    (a.projectPath ?? null) === (b.projectPath ?? null) &&
    (a.tagId ?? null) === (b.tagId ?? null) &&
    (a.tagName ?? null) === (b.tagName ?? null) &&
    (a.priority ?? 'P1') === (b.priority ?? 'P1') &&
    (a.sourceKind ?? 'manual') === (b.sourceKind ?? 'manual') &&
    (a.sourceRef ?? null) === (b.sourceRef ?? null) &&
    (a.sourceUrl ?? null) === (b.sourceUrl ?? null) &&
    (a.description ?? null) === (b.description ?? null) &&
    (a.agentTool ?? null) === (b.agentTool ?? null) &&
    (a.agentModel ?? null) === (b.agentModel ?? null) &&
    (a.agentEffort ?? null) === (b.agentEffort ?? null) &&
    Boolean(a.autoCreateSession) === Boolean(b.autoCreateSession) &&
    Boolean(a.allowEarlyStart) === Boolean(b.allowEarlyStart) &&
    depsEqual &&
    Boolean(a.createWorktree) === Boolean(b.createWorktree) &&
    (a.worktreeMode ?? 'isolated') === (b.worktreeMode ?? 'isolated') &&
    (a.baseBranch ?? null) === (b.baseBranch ?? null) &&
    (a.launchMode ?? 'scheduled') === (b.launchMode ?? 'scheduled') &&
    (a.bindingId ?? null) === (b.bindingId ?? null) &&
    (a.preRunPrompt ?? null) === (b.preRunPrompt ?? null) &&
    (a.executionSkill ?? null) === (b.executionSkill ?? null) &&
    (a.deliveryMode ?? null) === (b.deliveryMode ?? null) &&
    (a.status ?? 'pending') === (b.status ?? 'pending')
  )
}

export interface CalendarUndoBlockedItem {
  eventId: string
  eventTitle: string
  automation: CalendarEventAutomation | null
  blockedReasons: CalendarAutomationUndoBlockedReason[]
  autoCreateDisabled: boolean
  errorMessage?: string
}

export interface CalendarUndoNotice {
  direction: 'undo' | 'redo'
  actionLabel: string
  items: CalendarUndoBlockedItem[]
}

export function canDisableAutoCreateDirectly(item: CalendarUndoBlockedItem): boolean {
  return Boolean(item.automation?.autoCreateSession)
}

export function canStopSubtaskDirectly(item: CalendarUndoBlockedItem): boolean {
  const auto = item.automation
  if (!auto || isSubtaskClosed(auto)) return false
  return (
    auto.status === 'preparing' ||
    auto.status === 'running' ||
    auto.status === 'created' ||
    auto.status === 'interrupted' ||
    Boolean(auto.createdSessionId) ||
    Boolean(auto.worktreePath || auto.worktreeBranch)
  )
}

export function describeBlockedAutomationItem(item: CalendarUndoBlockedItem): string {
  const parts: string[] = []
  const auto = item.automation
  const reasons = new Set(item.blockedReasons)

  if (auto?.agentTool) {
    const label = TOOL_LABELS[auto.agentTool] ?? auto.agentTool
    parts.push(t('已关联 {0}', label))
  }

  if (reasons.has('session_created')) {
    parts.push(t('已创建会话'))
  } else if (reasons.has('launch_running')) {
    parts.push(t('正在创建会话'))
  } else if (reasons.has('worktree_preparing')) {
    parts.push(t('正在准备工作目录'))
  } else if (reasons.has('launch_interrupted')) {
    parts.push(t('上次启动中断待核查'))
  }

  if (reasons.has('worktree_created')) {
    parts.push(
      auto?.worktreeBranch
        ? t('Worktree 分支 {0}', auto.worktreeBranch)
        : t('已创建 Worktree')
    )
  }

  if (reasons.has('pr_linked')) {
    parts.push(
      auto?.prNumber != null ? t('关联 PR #{0}', auto.prNumber) : t('已关联远端 PR/MR')
    )
  }

  if (reasons.has('subtask_closed')) {
    parts.push(t('任务已结束'))
  }

  if (auto?.autoCreateSession) {
    parts.push(t('定时自动创建仍开启'))
  } else if (item.autoCreateDisabled) {
    parts.push(t('已自动关闭定时启动'))
  }

  if (reasons.has('persist_failed')) {
    parts.push(
      item.errorMessage ? t('配置回滚失败：{0}', item.errorMessage) : t('配置回滚失败')
    )
  }

  return parts.join(t('、'))
}

export interface ExecuteCalendarHistoryStepParams {
  direction: 'undo' | 'redo'
  sourceStack: CalendarHistorySnapshot<() => string>[]
  targetStack: CalendarHistorySnapshot<() => string>[]
  currentPendingOps: PendingCalendarOp[]
  currentAutomations: Record<string, CalendarEventAutomation>
  resolveEventTitle: (eventId: string, pendingOps: PendingCalendarOp[]) => string
  saveDrafts: (nextPendingOps: PendingCalendarOp[]) => Promise<boolean>
  restoreAutomation: (
    eventId: string,
    snapshot: CalendarAutomationSnapshot | null
  ) => Promise<RestoreCalendarAutomationResult>
}

export interface ExecuteCalendarHistoryStepResult {
  status: 'empty' | 'failed' | 'applied'
  nextSourceStack: CalendarHistorySnapshot<() => string>[]
  nextTargetStack: CalendarHistorySnapshot<() => string>[]
  label: string
  automationUpdates: Array<{ eventId: string; automation: CalendarEventAutomation | null }>
  notice: CalendarUndoNotice | null
}

export async function executeCalendarHistoryStep({
  direction,
  sourceStack,
  targetStack,
  currentPendingOps,
  currentAutomations,
  resolveEventTitle,
  saveDrafts,
  restoreAutomation
}: ExecuteCalendarHistoryStepParams): Promise<ExecuteCalendarHistoryStepResult> {
  if (sourceStack.length === 0) {
    return {
      status: 'empty',
      nextSourceStack: sourceStack,
      nextTargetStack: targetStack,
      label: '',
      automationUpdates: [],
      notice: null
    }
  }

  const snapshot = sourceStack[sourceStack.length - 1]
  const trackedEventIds = snapshot.automations ? Object.keys(snapshot.automations) : []
  const reverseAutomations =
    trackedEventIds.length > 0
      ? Object.fromEntries(
          trackedEventIds.map((eventId) => [
            eventId,
            automationToSnapshot(currentAutomations[eventId] ?? null)
          ])
        )
      : undefined

  const saved = await saveDrafts(snapshot.pendingOps)
  if (!saved) {
    return {
      status: 'failed',
      nextSourceStack: sourceStack,
      nextTargetStack: targetStack,
      label: '',
      automationUpdates: [],
      notice: null
    }
  }

  const nextSourceStack = sourceStack.slice(0, -1)
  const nextTargetStack = pushCalendarHistory(targetStack, {
    pendingOps: currentPendingOps,
    label: snapshot.label,
    automations: reverseAutomations
  })

  const automationUpdates: Array<{ eventId: string; automation: CalendarEventAutomation | null }> = []
  const blockedItems: CalendarUndoBlockedItem[] = []

  if (snapshot.automations) {
    for (const [eventId, targetSnapshot] of Object.entries(snapshot.automations)) {
      const eventTitle = resolveEventTitle(eventId, snapshot.pendingOps)
      try {
        const res = await restoreAutomation(eventId, targetSnapshot)
        automationUpdates.push({ eventId, automation: res.automation })
        if (res.status !== 'restored') {
          blockedItems.push({
            eventId,
            eventTitle,
            automation: res.automation,
            blockedReasons: res.blockedReasons,
            autoCreateDisabled: Boolean(res.autoCreateDisabled)
          })
        }
      } catch (err) {
        const fallbackAuto = currentAutomations[eventId] ?? null
        automationUpdates.push({ eventId, automation: fallbackAuto })
        blockedItems.push({
          eventId,
          eventTitle,
          automation: fallbackAuto,
          blockedReasons: ['persist_failed'],
          autoCreateDisabled: false,
          errorMessage: err instanceof Error ? err.message : String(err)
        })
      }
    }
  }

  const actionLabel = snapshot.label()
  return {
    status: 'applied',
    nextSourceStack,
    nextTargetStack,
    label: actionLabel,
    automationUpdates,
    notice:
      blockedItems.length > 0
        ? { direction, actionLabel, items: blockedItems }
        : null
  }
}
