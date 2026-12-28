import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC_EVENTS, IPC_REQUESTS, type IpcEventArgs, type IpcRequest } from '../shared/ipc'
import type { ElectronAPI } from '../shared/types'

// Bind each channel in preload. The renderer can supply arguments, never a channel name.
function request<K extends IpcRequest>(method: K) {
  const channel = IPC_REQUESTS[method]
  return (...args: Parameters<ElectronAPI[K]>) =>
    ipcRenderer.invoke(channel, ...args) as ReturnType<ElectronAPI[K]>
}

function subscribe<K extends keyof typeof IPC_EVENTS>(method: K) {
  const channel = IPC_EVENTS[method]
  return (callback: (...args: IpcEventArgs<K>) => void) => {
    // Never pass the Electron event (or its sender) across the bridge.
    const listener = (_event: IpcRendererEvent, ...args: IpcEventArgs<K>) => callback(...args)
    ipcRenderer.on(channel, listener)
    return () => {
      ipcRenderer.removeListener(channel, listener)
    }
  }
}

const api: Required<ElectronAPI> = {
  setGanttCompletion: request('setGanttCompletion'),
  listGanttPlans: request('listGanttPlans'),
  getBoard: request('getBoard'),
  refreshSessions: request('refreshSessions'),
  getSessionDetail: request('getSessionDetail'),
  searchSessions: request('searchSessions'),
  bindSession: request('bindSession'),
  replaceBinding: request('replaceBinding'),
  unbindSession: request('unbindSession'),
  openNativeApp: request('openNativeApp'),
  generateSummary: request('generateSummary'),
  generateReview: request('generateReview'),
  listReviewReports: request('listReviewReports'),
  language: request('language'),
  getSettings: request('getSettings'),
  saveSettings: request('saveSettings'),
  saveLlmProvider: request('saveLlmProvider'),
  deleteLlmProvider: request('deleteLlmProvider'),
  discoverLlmModels: request('discoverLlmModels'),
  listCalendars: request('listCalendars'),
  listCalendarEvents: request('listCalendarEvents'),
  getCalendarRevision: request('getCalendarRevision'),
  getCalendarCache: request('getCalendarCache'),
  saveCalendarDrafts: request('saveCalendarDrafts'),
  pushCalendarChanges: request('pushCalendarChanges'),
  listProjects: request('listProjects'),
  pickProjectFolder: request('pickProjectFolder'),
  selectProjectDirectory: request('selectProjectDirectory'),
  createProject: request('createProject'),
  saveProjectWorkflow: request('saveProjectWorkflow'),
  deleteProject: request('deleteProject'),
  listProjectGitBranches: request('listProjectGitBranches'),
  getAgentLaunchOptions: request('getAgentLaunchOptions'),
  listCalendarAutomations: request('listCalendarAutomations'),
  saveCalendarAutomation: request('saveCalendarAutomation'),
  deleteCalendarAutomation: request('deleteCalendarAutomation'),
  restoreCalendarAutomation: request('restoreCalendarAutomation'),
  triggerCalendarAutomationNow: request('triggerCalendarAutomationNow'),
  getDashboardSnapshot: request('getDashboardSnapshot'),
  setSubtaskCompletion: request('setSubtaskCompletion'),
  listTags: request('listTags'),
  upsertTag: request('upsertTag'),
  deleteTag: request('deleteTag'),
  getWorkbench: request('getWorkbench'),
  saveWorkProfile: request('saveWorkProfile'),
  getTagPlan: request('getTagPlan'),
  confirmTagPlan: request('confirmTagPlan'),
  openTagSharedDir: request('openTagSharedDir'),
  listTagSharedFiles: request('listTagSharedFiles'),
  readTagSharedFile: request('readTagSharedFile'),
  createScheduledTask: request('createScheduledTask'),
  completeSubtask: request('completeSubtask'),
  stopSubtask: request('stopSubtask'),
  attachSubtaskFollowup: request('attachSubtaskFollowup'),
  inspectSubtaskDelivery: request('inspectSubtaskDelivery'),
  publishSubtaskAction: request('publishSubtaskAction'),
  getOutboxReviewBody: request('getOutboxReviewBody'),
  approveOutboxItem: request('approveOutboxItem'),
  withdrawOutboxItem: request('withdrawOutboxItem'),
  getAutomationActionCount: request('getAutomationActionCount'),
  getAutomationObservingCount: request('getAutomationObservingCount'),
  getAutomationSnapshot: request('getAutomationSnapshot'),
  checkGithubAuth: request('checkGithubAuth'),
  listGithubRepos: request('listGithubRepos'),
  checkGitlabAuth: request('checkGitlabAuth'),
  listGitlabRepos: request('listGitlabRepos'),
  saveAutomationConfig: request('saveAutomationConfig'),
  saveGithubBinding: request('saveGithubBinding'),
  deleteGithubBinding: request('deleteGithubBinding'),
  pollGithubNow: request('pollGithubNow'),
  dispatchGithubEventToChat: request('dispatchGithubEventToChat'),
  ignoreGithubEvent: request('ignoreGithubEvent'),
  getAgentStatuses: request('getAgentStatuses'),
  guideState: request('guideState'),
  scanAgents: request('scanAgents'),
  verifyAgent: request('verifyAgent'),
  testModel: request('testModel'),
  getTaskChatHistory: request('getTaskChatHistory'),
  getTaskChatStates: request('getTaskChatStates'),
  sendTaskChatMessage: request('sendTaskChatMessage'),
  pickTaskChatImages: request('pickTaskChatImages'),
  ingestTaskChatImages: request('ingestTaskChatImages'),
  readClipboardTaskChatImages: request('readClipboardTaskChatImages'),
  getTaskChatImageDataUrl: request('getTaskChatImageDataUrl'),
  deleteTaskChatDraftImage: request('deleteTaskChatDraftImage'),
  cancelTaskChatMessage: request('cancelTaskChatMessage'),
  discardTaskChatThread: request('discardTaskChatThread'),
  undoTaskChatMessage: request('undoTaskChatMessage'),
  getTaskChatMemoryStatus: request('getTaskChatMemoryStatus'),
  getTaskChatMemoryFiles: request('getTaskChatMemoryFiles'),
  saveTaskChatMemoryFile: request('saveTaskChatMemoryFile'),
  compactTaskChatNow: request('compactTaskChatNow'),
  rotateTaskChatSession: request('rotateTaskChatSession'),
  sendSessionMessage: request('sendSessionMessage'),
  cancelSessionMessage: request('cancelSessionMessage'),
  listTriageQueue: request('listTriageQueue'),
  analyzeTriageItem: request('analyzeTriageItem'),
  replyTriageItem: request('replyTriageItem'),
  snoozeTriageItem: request('snoozeTriageItem'),
  dismissTriageItem: request('dismissTriageItem'),
  recordHandoffReceipt: request('recordHandoffReceipt'),
  setTriagePriority: request('setTriagePriority'),
  startVoiceInput: request('startVoiceInput'),
  stopVoiceInput: request('stopVoiceInput'),

  onVoiceInputEvent: subscribe('onVoiceInputEvent'),
  onTriageUpdated: subscribe('onTriageUpdated'),
  onAutomationUpdated: subscribe('onAutomationUpdated'),
  onTaskChatUpdated: subscribe('onTaskChatUpdated'),
  onCalendarAutomationUpdated: subscribe('onCalendarAutomationUpdated'),
  onTaskChatProgress: subscribe('onTaskChatProgress'),
  onTaskChatState: subscribe('onTaskChatState'),
  onSessionChatStream: subscribe('onSessionChatStream'),
  onSessionUpdated: subscribe('onSessionUpdated'),
  onBoardUpdated: subscribe('onBoardUpdated'),
  onOpenSettings: subscribe('onOpenSettings')
}

contextBridge.exposeInMainWorld('api', api)
