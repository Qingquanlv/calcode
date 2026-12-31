import type { IpcMainInvokeEvent } from 'electron'
import type { IpcRequest } from '../../shared/ipc'
import type { CalendarEventAutomation, ElectronAPI } from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import type { ProviderQuotaService } from '../services/provider-quota-service'
import type { AnalyticsService } from '../services/analytics-service'
import type { AutomationOutboxService } from '../services/automation-outbox-service'
import type { BoardOrchestrator } from '../services/board-orchestrator'
import type { CalendarSessionScheduler } from '../services/calendar-session-scheduler'
import type { ChatAttachmentStore } from '../services/chat-attachment-store'
import type { ChiefOfStaffService } from '../services/chief-of-staff-service'
import type { GithubAutomationService } from '../services/github-automation-service'
import type { RemoteAccessService } from '../services/remote-access-service'
import type { SessionChatService } from '../services/session-chat-service'
import type { SettingsStore } from '../services/settings-store'
import type { SpeechService } from '../services/speech-service'
import type { SshWorkerManager } from '../services/ssh-worker-service'
import type { TaskChatService } from '../services/task-chat-service'
import type { TaskDeliveryVerifier } from '../services/task-delivery-verifier'
import type { TriageQueueService } from '../services/triage-queue-service'
import type { WorkTaskService } from '../services/work-task-service'

export interface RegisterIpcDeps {
  systemLanguage: string
  isTrustedSender: (event: IpcMainInvokeEvent) => boolean
  orchestrator: BoardOrchestrator
  helperPath: string
  cache: AppCacheDb
  settingsStore: SettingsStore
  taskChatService: TaskChatService
  sessionChatService: SessionChatService
  calendarSessionScheduler: CalendarSessionScheduler
  quotaService: ProviderQuotaService
  analyticsService: AnalyticsService
  githubAutomationService: GithubAutomationService
  workTaskService?: WorkTaskService
  taskDeliveryVerifier?: TaskDeliveryVerifier
  outboxService?: AutomationOutboxService
  triageQueueService?: TriageQueueService
  chiefOfStaffService?: ChiefOfStaffService
  speechService?: SpeechService
  attachmentStore?: ChatAttachmentStore
  remoteAccessService?: RemoteAccessService
  sshWorkerManager?: SshWorkerManager
  onHandlerRegistered?: (channel: string, handler: (...args: unknown[]) => unknown) => void
  onBoardChanged?: () => void
  onAutomationUpdated?: (automation: CalendarEventAutomation) => void
  onAutomationMutated?: () => void
  pickProjectFolder: () => Promise<string | null>
  pickTaskChatImagePaths?: () => Promise<string[] | null>
  tagSharedBaseDir?: string
  openDirectoryPath?: (dirPath: string) => Promise<string>
}

export type IpcHandleFn = <K extends IpcRequest>(
  method: K,
  handler: (
    ...args: Parameters<ElectronAPI[K]>
  ) => ReturnType<ElectronAPI[K]> | Awaited<ReturnType<ElectronAPI[K]>>
) => void

export interface IpcRegistrarContext {
  deps: RegisterIpcDeps
  handle: IpcHandleFn
}

export type IpcRegistrar = (ctx: IpcRegistrarContext) => void
