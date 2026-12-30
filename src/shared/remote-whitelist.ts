import { IPC_EVENTS, IPC_REQUESTS, type IpcRequest } from './ipc'
import type { RemotePermissionScope } from './types/remote'

interface RemoteChannelPolicy {
  method: IpcRequest
  scope: RemotePermissionScope
  sensitive?: boolean
  idempotent?: boolean
}

/**
 * Explicit remote business API whitelist exposed by the desktop RemoteAccessService.
 *
 * Security invariants:
 * - Never expose raw Electron IPC, arbitrary command execution, local filesystem pickers,
 *   local file readers, API key / LLM provider management, or remote-server admin endpoints.
 * - Read-only devices (`scope: 'read'`) may only invoke `read` channels.
 * - Sensitive mutations require an explicit `X-CalCode-Confirm: confirmed` header.
 * - Non-idempotent creation/message mutations support `X-Idempotency-Key` deduplication.
 */
const REMOTE_WHITELIST_ENTRIES: readonly RemoteChannelPolicy[] = [
  // Read-only business data
  { method: 'listGanttPlans', scope: 'read' },
  { method: 'getBoard', scope: 'read' },
  { method: 'getSessionDetail', scope: 'read' },
  { method: 'searchSessions', scope: 'read' },
  { method: 'getDashboardSnapshot', scope: 'read' },
  { method: 'listReviewReports', scope: 'read' },
  { method: 'listCalendars', scope: 'read' },
  { method: 'listCalendarEvents', scope: 'read' },
  { method: 'getCalendarRevision', scope: 'read' },
  { method: 'getCalendarCache', scope: 'read' },
  { method: 'listProjects', scope: 'read' },
  { method: 'listProjectGitBranches', scope: 'read' },
  { method: 'listExecutionSkills', scope: 'read' },
  { method: 'getAgentLaunchOptions', scope: 'read' },
  { method: 'listCalendarAutomations', scope: 'read' },
  { method: 'listTags', scope: 'read' },
  { method: 'listTagSharedFiles', scope: 'read' },
  { method: 'inspectSubtaskDelivery', scope: 'read' },
  { method: 'getOutboxReviewBody', scope: 'read' },
  { method: 'getAutomationActionCount', scope: 'read' },
  { method: 'getAutomationObservingCount', scope: 'read' },
  { method: 'getAutomationSnapshot', scope: 'read' },
  { method: 'getTaskChatHistory', scope: 'read' },
  { method: 'getTaskChatImageDataUrl', scope: 'read' },
  { method: 'getTaskChatMemoryStatus', scope: 'read' },
  { method: 'listMemoryEntriesMeta', scope: 'read' },
  { method: 'getChiefOfStaffBriefing', scope: 'read' },
  { method: 'getWorkbench', scope: 'read' },
  { method: 'getTagPlan', scope: 'read' },
  { method: 'previewCloseTagGoal', scope: 'read' },
  { method: 'probeApprovalCapability', scope: 'read' },
  { method: 'listTriageQueue', scope: 'read' },
  { method: 'getQuotaSnapshot', scope: 'read' },
  { method: 'refreshQuota', scope: 'read' },

  // Operational business mutations
  { method: 'setGanttCompletion', scope: 'operate', sensitive: true, idempotent: true },
  { method: 'setSubtaskCompletion', scope: 'operate', idempotent: true },
  { method: 'bindSession', scope: 'operate' },
  { method: 'replaceBinding', scope: 'operate' },
  { method: 'unbindSession', scope: 'operate', sensitive: true },
  { method: 'generateSummary', scope: 'operate' },
  { method: 'generateReview', scope: 'operate' },
  { method: 'pushCalendarChanges', scope: 'operate', idempotent: true },
  { method: 'createUnscheduledTask', scope: 'operate', idempotent: true },
  { method: 'unscheduleTask', scope: 'operate', sensitive: true, idempotent: true },
  { method: 'scheduleExistingTask', scope: 'operate', idempotent: true },
  { method: 'rescheduleCalendarEvent', scope: 'operate', idempotent: true },
  { method: 'saveCalendarAutomation', scope: 'operate' },
  { method: 'deleteCalendarAutomation', scope: 'operate', sensitive: true },
  { method: 'restoreCalendarAutomation', scope: 'operate' },
  { method: 'triggerCalendarAutomationNow', scope: 'operate', idempotent: true },
  { method: 'upsertTag', scope: 'operate' },
  { method: 'deleteTag', scope: 'operate', sensitive: true },
  { method: 'confirmTagPlan', scope: 'operate', idempotent: true },
  { method: 'closeTagGoal', scope: 'operate', sensitive: true, idempotent: true },
  { method: 'createScheduledTask', scope: 'operate', idempotent: true },
  { method: 'completeSubtask', scope: 'operate', sensitive: true, idempotent: true },
  { method: 'stopSubtask', scope: 'operate', sensitive: true, idempotent: true },
  { method: 'attachSubtaskFollowup', scope: 'operate', idempotent: true },
  { method: 'publishSubtaskAction', scope: 'operate', sensitive: true, idempotent: true },
  { method: 'approveOutboxItem', scope: 'operate', sensitive: true, idempotent: true },
  { method: 'withdrawOutboxItem', scope: 'operate', sensitive: true },
  { method: 'pollGithubNow', scope: 'operate' },
  { method: 'dispatchGithubEventToChat', scope: 'operate', idempotent: true },
  { method: 'ignoreGithubEvent', scope: 'operate' },
  { method: 'sendTaskChatMessage', scope: 'operate', idempotent: true },
  { method: 'sendSideChatMessage', scope: 'operate', idempotent: true },
  { method: 'approveCandidateMemory', scope: 'operate' },
  { method: 'resolveMemoryConflict', scope: 'operate' },
  { method: 'ingestTaskChatImages', scope: 'operate' },
  { method: 'deleteTaskChatDraftImage', scope: 'operate' },
  { method: 'cancelTaskChatMessage', scope: 'operate' },
  { method: 'discardTaskChatThread', scope: 'operate', sensitive: true },
  { method: 'undoTaskChatMessage', scope: 'operate' },
  { method: 'sendSessionMessage', scope: 'operate', idempotent: true },
  { method: 'cancelSessionMessage', scope: 'operate' },
  { method: 'analyzeTriageItem', scope: 'operate' },
  { method: 'replyTriageItem', scope: 'operate', idempotent: true },
  { method: 'snoozeTriageItem', scope: 'operate' },
  { method: 'dismissTriageItem', scope: 'operate' },
  { method: 'recordHandoffReceipt', scope: 'operate' },
  { method: 'setTriagePriority', scope: 'operate' },
  { method: 'submitSingleRunApproval', scope: 'operate', sensitive: true, idempotent: true }
]

const REMOTE_RPC_WHITELIST = new Map<string, RemoteChannelPolicy>(
  REMOTE_WHITELIST_ENTRIES.map(entry => [
    IPC_REQUESTS[entry.method],
    { sensitive: false, idempotent: false, ...entry }
  ])
)

export const REMOTE_SSE_EVENT_CHANNELS: ReadonlySet<string> = new Set([
  IPC_EVENTS.onTriageUpdated,
  IPC_EVENTS.onAutomationUpdated,
  IPC_EVENTS.onTaskChatUpdated,
  IPC_EVENTS.onTaskChatState,
  IPC_EVENTS.onCalendarAutomationUpdated,
  IPC_EVENTS.onTaskChatProgress,
  IPC_EVENTS.onSessionChatStream,
  IPC_EVENTS.onSessionUpdated,
  IPC_EVENTS.onBoardUpdated
])

export function getRemoteChannelPolicy(channel: string): RemoteChannelPolicy | null {
  return REMOTE_RPC_WHITELIST.get(channel) ?? null
}

export function isRemoteScopeAllowed(
  deviceScope: RemotePermissionScope,
  requiredScope: RemotePermissionScope
): boolean {
  if (requiredScope === 'read') return true
  return deviceScope === 'operate'
}
