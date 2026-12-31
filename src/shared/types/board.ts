import type { AgentLauncherTool, ToolType } from '../agents'
import type { AgentEffortLevel, TaskPriority, TaskSourceKind } from './calendar'

export type SessionStatus =
  | 'answering'
  | 'questioning'
  | 'answered'
  | 'completed'
  | 'cancelled'
  | 'error'
  | 'unlinked'

export interface PlannedBlock {
  startAt: number
  endAt: number
  calendarName: string
  eventId: string
}

export interface GanttPlan extends PlannedBlock {
  title: string
  projectName: string
  allDay: boolean
  agentTool: AgentLauncherTool | null
}

export interface CalendarTask {
  taskKey: string
  projectName: string
  taskTitle: string
  plannedBlocks: PlannedBlock[]
  updatedAt: number
}

export interface SessionTurn {
  turnIndex: number
  userSentAt: number
  assistantReplyAt: number | null
  blueEndAt: number | null
  userPreview: string
  assistantPreview: string
  userText: string
  assistantText: string
  /** Explicit question from a waiting tool, separate from the full reply for triage. */
  waitingPrompt?: string
  isQuestioningBack: boolean
}

export type AgentInteractionMode = 'chat' | 'cli'

export interface SessionIndexItem {
  tool: ToolType
  sessionId: string
  title: string
  cwd?: string
  rolloutPath?: string
  /** Detected native session origin when distinguishable on disk ('cli' vs desktop 'chat'). */
  sessionMode?: AgentInteractionMode
  /** Optional remote SSH worker ID (`null`/undefined = local Primary Host). */
  workerId?: string | null
  archived?: boolean
  archivedAt?: number
  createdAt: number
  updatedAt: number
}

export interface SessionTokenUsage {
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens: number
  estimatedCostUsd: number
  isEstimated: boolean
  model?: string
}

export interface SessionTokenSample {
  timestamp: number
  inputTokens: number
  outputTokens: number
  cachedTokens: number
  totalTokens?: number
  model?: string
  /** Optional explicit USD cost reported directly by the agent (e.g. OpenCode). */
  costUsd?: number
}

export interface SessionRuntimeState {
  tool: ToolType
  sessionId: string
  title: string
  status: SessionStatus
  archived?: boolean
  startedAt: number | null
  endedAt: number | null
  lastMessageTs: number
  turns: SessionTurn[]
  cwd?: string
  /** Optional remote SSH worker ID (`null`/undefined = local Primary Host). */
  workerId?: string | null
  tokenUsage?: SessionTokenUsage
  /** Timestamped incremental token deltas (5-min buckets) for accurate windowed analytics. */
  tokenSamples?: SessionTokenSample[]
}

export interface CachedSummary {
  sessionId: string
  tool: ToolType
  lastMessageTs: number
  goal: string
  progress: string
  pendingOrQuestion: string
  statusHint?: SessionStatus
  generatedAt: number
}

export interface GanttRow {
  rowId: string
  /** Last observed revision of this exact session, never a wall-clock fallback. */
  lastMessageTs?: number | null
  completion?: 'local' | 'native'
  needsRebind?: boolean
  multipleSessions?: boolean
  taskKey: string
  projectName: string
  taskTitle: string
  /** Optional lightweight Tag grouping tasks in Calendar, Gantt, and Dashboard */
  tagId?: string | null
  tagName?: string | null
  /** Optional linked local or remote repository Project ID & Name */
  projectId?: string | null
  linkedProjectName?: string | null
  /** Optional remote SSH worker ID & display name owning this task/session */
  workerId?: string | null
  workerName?: string | null
  priority?: TaskPriority
  sourceKind?: TaskSourceKind
  plannedBlocks: PlannedBlock[]
  tool: ToolType | null
  sessionId: string | null
  sessionTitle: string | null
  /** Effective interaction & launch mode for the linked session ('cli' opens in Terminal; 'chat' opens desktop app). */
  sessionMode?: AgentInteractionMode
  /** Whether the tool's macOS desktop .app bundle is detected locally. */
  desktopAppInstalled?: boolean
  /** True when the calendar event's automation record explicitly owns this exact tool + sessionId. */
  automationSessionMatched?: boolean
  /** Non-ready prerequisite state when a scheduled task is queued waiting on or blocked by dependencies. */
  dependencyState?: 'waiting' | 'blocked'
  dependencyReason?: string | null
  bindingSource: 'manual' | 'auto' | 'none' | 'unavailable'
  status: SessionStatus
  startedAt: number | null
  endedAt: number | null
  turns: SessionTurn[]
  summary?: CachedSummary | null
}

export type LlmProviderAuthMode = 'api-key' | 'coding-plan'

export interface LlmProviderConfig {
  id: string
  presetId: string
  name: string
  authMode: LlmProviderAuthMode
  baseUrl: string
  models: string[]
  hasApiKey: boolean
  enabled: boolean
}

export interface SaveLlmProviderInput {
  id?: string
  presetId: string
  name: string
  authMode: LlmProviderAuthMode
  baseUrl: string
  models: string[]
  /** Omit to keep existing key; empty string clears key; non-empty encrypts and stores key. */
  apiKey?: string
  enabled?: boolean
}

export interface DiscoverLlmModelsResult {
  ok: boolean
  models: string[]
  error?: string
}

export type AppSection = 'calendar' | 'tasks' | 'dashboard' | 'automation'

export type DashboardRange = 'today' | 'week' | 'month' | 'custom'

export interface DashboardTargets {
  taskDelivery: number
  taskOnTimePct: number
  taskMedianCycleHours: number
  cycleInDays: boolean
  subtaskDelivery: number
  subtaskAvgMin: number
  subtaskConcurrencyMin: number
  subtaskConcurrencyMax: number
  costBudgetUsd: number
}

export type DashboardTargetOverrides = Partial<Omit<DashboardTargets, 'cycleInDays'>>
export type DashboardTargetsByRange = Partial<Record<DashboardRange, DashboardTargetOverrides>>
export type DashboardTargetPatch = {
  [K in keyof DashboardTargetOverrides]?: number | null
}
export type DashboardTargetsPatchByRange = Partial<Record<DashboardRange, DashboardTargetPatch | null>>

export interface AppSettings {
  baseUrl: string
  model: string
  hasApiKey: boolean
  customPrompt: string
  includedCalendars: string[]
  defaultWriteCalendar?: string
  notifyOnReplyComplete?: boolean
  closeToTrayOnClose?: boolean
  /** Daily auto-dispatch budget limit in USD. `null` disables the global daily cap; defaults to 15. */
  dailyDispatchBudgetUsd?: number | null
  enabledAgents?: Record<ToolType, boolean>
  agentCommands?: Partial<Record<ToolType, string>>
  /** Per-agent interaction mode matching Orca's 聊天 / CLI toggle. Defaults to 'chat'. */
  agentModes?: Record<ToolType, AgentInteractionMode>
  llmProviders?: LlmProviderConfig[]
  activeLlmProviderId?: string
  activeLlmModel?: string
  activeLlmEffort?: AgentEffortLevel
  dashboardTargets?: DashboardTargetsByRange
}

export type SettingsPatch = Omit<Partial<AppSettings>, 'agentModes' | 'dashboardTargets'> & {
  apiKey?: string
  agentModes?: Partial<Record<ToolType, AgentInteractionMode>>
  dashboardTargets?: DashboardTargetsPatchByRange
}

export interface AgentStatusInfo {
  tool: ToolType
  enabled: boolean
  detected: boolean
  resolvedPath: string | null
  version: string | null
  defaultCommand: string
  customCommand: string
  desktopAppInstalled?: boolean
}

export interface GanttCompletionInput {
  taskKey: string
  tool: ToolType | null
  sessionId: string | null
  bindingSource: GanttRow['bindingSource']
  lastMessageTs: number | null
  eventId: string | null
  previous: 'native' | 'local' | null
  confirmed?: boolean
}

export type SessionListWarning = 'missing' | 'unreadable'

export interface BoardSnapshot {
  rows: GanttRow[]
  warnings: { tool: ToolType; reason: SessionListWarning }[]
  lastSyncedAt: number
}

/** A background push must identify the window it was built for. */
export interface BoardUpdate extends BoardSnapshot {
  window: { start: number; end: number }
}

export interface OpenNativeAppRequest {
  tool: ToolType
  sessionId: string
  sessionTitle: string
  cwd?: string
  mode?: 'default' | 'desktop' | 'iterm' | 'terminal'
  /** Skip overwriting the clipboard with sessionTitle (e.g. when caller already copied a reply). */
  preserveClipboard?: boolean
}

export interface LaunchResult {
  ok: boolean
  copiedTitle: boolean
  message: string
}
