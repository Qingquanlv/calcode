import { IPC_EVENTS, IPC_REQUESTS, type IpcRequest } from './ipc'
import type { RemotePermissionScope } from './types/remote'

export interface RemoteChannelPolicy {
  method: IpcRequest
  channel: string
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
const REMOTE_WHITELIST_ENTRIES: ReadonlyArray<{
  method: IpcRequest
  scope: RemotePermissionScope
  sensitive?: boolean
  idempotent?: boolean
}> = [
  // Read-only business data
  { method: 'language', scope: 'read' },
  { method: 'listGanttPlans', scope: 'read' },
  { method: 'getBoard', scope: 'read' },
  { method: 'refreshSessions', scope: 'read' },
  { method: 'getSessionDetail', scope: 'read' },
  { method: 'searchSessions', scope: 'read' },
  { method: 'listReviewReports', scope: 'read' },
  { method: 'listCalendars', scope: 'read' },
  { method: 'listCalendarEvents', scope: 'read' },
  { method: 'getCalendarRevision', scope: 'read' },
  { method: 'getCalendarCache', scope: 'read' },
  { method: 'listProjects', scope: 'read' },
  { method: 'listProjectGitBranches', scope: 'read' },
  { method: 'getAgentLaunchOptions', scope: 'read' },
  { method: 'getAgentStatuses', scope: 'read' },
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
  { method: 'listTriageQueue', scope: 'read' },

  // Operational business mutations
  { method: 'setGanttCompletion', scope: 'operate', idempotent: true },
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
  { method: 'setTriagePriority', scope: 'operate' }
]

export const REMOTE_RPC_WHITELIST: ReadonlyMap<string, RemoteChannelPolicy> = new Map(
  REMOTE_WHITELIST_ENTRIES.map((entry) => {
    const channel = IPC_REQUESTS[entry.method]
    return [
      channel,
      {
        method: entry.method,
        channel,
        scope: entry.scope,
        sensitive: Boolean(entry.sensitive),
        idempotent: Boolean(entry.idempotent)
      }
    ]
  })
)

export const REMOTE_SSE_EVENT_CHANNELS: ReadonlySet<string> = new Set([
  IPC_EVENTS.onTriageUpdated,
  IPC_EVENTS.onAutomationUpdated,
  IPC_EVENTS.onTaskChatUpdated,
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
