import type { ToolType } from '../agents'
import type { HandoffDecisionReceipt } from './automation'
import type { SessionStatus } from './board'
import type { CalendarChatMutationAction, CalendarUndoEntry, RepositoryProvider } from './calendar'

export type ReviewRange = 'yesterday' | 'today' | 'week'

export interface ReviewReportItem {
  sessionId: string
  taskKey: string
  projectName: string
  taskTitle: string
  tool: ToolType
  activeMs: number
  source: 'cached_summary' | 'raw_excerpt'
}

export interface ReviewFactsSnapshot {
  totalTasks: number
  completedCount: number
  reviewPendingCount: number
  blockerCount: number
  answeringCount: number
  unstartedCount: number
  dependencyBlockedCount: number
  cancelledExcluded: number
  highTurnReworkCount: number
  overdueOpenCount: number
  plannedMs: number
  aiMs: number
  waitMs: number
  askMs: number
  flowEfficiencyPct: number | null
  peakAgentConcurrency: number
  totalTokens: number
  estimatedCostUsd: number
}

export interface ReviewReport {
  id?: string
  range: ReviewRange
  dayKey?: string
  startAt: number
  endAt: number
  generatedAt?: number
  markdown: string
  items: ReviewReportItem[]
  facts?: ReviewFactsSnapshot
}

export interface ListReviewReportsInput {
  range?: ReviewRange
  limit?: number
}

export interface SessionChatStreamEvent {
  tool: ToolType
  sessionId: string
  started?: boolean
  chunk?: string
  done?: boolean
  error?: string
}

export interface TaskChatMentionedRow {
  rowId: string
  taskTitle: string
  projectName: string
  tool: ToolType | null
  sessionId: string | null
}

export type TaskChatActiveSkill = 'general' | 'breakdown' | 'planning' | 'summary'

/** One manual conversation, independent of the status of its scheduled tasks. */
export type TaskChatState =
  | 'idle' | 'queued' | 'thinking' | 'compacting' | 'tool' | 'streaming'
  | 'question' | 'answered' | 'stopped' | 'error'

export interface TaskChatToolStep {
  name: string
  label: string
  ok: boolean
}

export interface TaskChatProgressEvent {
  kind:
    | 'skill_selected'
    | 'tool_start'
    | 'tool_done'
    | 'compacting'
    | 'stream_delta'
    | 'stream_reset'
    | 'done'
  skill?: TaskChatActiveSkill
  toolName?: string
  callId?: string
  label?: string
  ok?: boolean
  delta?: string
  threadId?: string
}

export interface TaskChatMemoryStatus {
  sessionId: string
  dayBucket: string
  estimatedTokens: number
  systemTokens: number
  toolTokens: number
  reservedTokens: number
  contextBudgetTokens: number
  usagePct: number
  compactionCount: number
  hasCompactionSummary: boolean
  entryCount: number
  memoryChars: number
  memoryMaxChars: number
  userChars: number
  userMaxChars: number
  dailyFileCount: number
  lastFlushedAt: number | null
}

export interface TaskChatMemoryFiles {
  memoryMd: string
  userMd: string
  todayDailyDate: string
  todayDailyMd: string
  memoryDir: string
  status: TaskChatMemoryStatus
}

export interface TaskChatTriggerSource {
  kind: RepositoryProvider
  repo: string
  eventId: string
  url?: string
  label: string
}

export interface TaskChatHistoryQuery {
  limit?: number
  /** Text-only review cards do not need to read/encode images from disk. */
  includeImagePreviews?: boolean
  /** Exclusive history cursor, including ties at the same millisecond. Takes precedence over beforeCreatedAt. */
  beforeMessageId?: string
  beforeCreatedAt?: number
  includeTriggerReceipts?: boolean
  threadId?: string | null
}

export interface AttachedCalendarEventRef {
  eventId: string
  title: string
  projectName?: string
  startAt: number
  endAt: number
  allDay: boolean
  calendarName: string
  notes?: string
}

export interface AttachedTaskRowRef {
  rowId: string
  projectName: string
  taskTitle: string
  status: SessionStatus
  tool: ToolType | null
  sessionId: string | null
  eventIds: string[]
}

export type TaskChatImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

export interface TaskChatImageAttachment {
  id: string
  name: string
  mimeType: TaskChatImageMimeType
  sizeBytes: number
  width?: number
  height?: number
  storageName: string
  previewDataUrl?: string
}

export interface TaskChatImageBatchResult {
  images: TaskChatImageAttachment[]
  errors: string[]
  hadNonImageFiles?: boolean
}

export interface TaskChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  sessionId?: string
  threadId?: string
  triggerSource?: TaskChatTriggerSource
  model?: string
  skill?: TaskChatActiveSkill
  attachedRowIds?: string[]
  attachedEvents?: AttachedCalendarEventRef[]
  attachedImages?: TaskChatImageAttachment[]
  referencedRows?: TaskChatMentionedRow[]
  toolTrace?: TaskChatToolStep[]
  actions?: CalendarChatMutationAction[]
  undoEntries?: CalendarUndoEntry[]
  undone?: boolean
  handoffReceipt?: HandoffDecisionReceipt
  createdAt: number
}

export interface VoiceInputEvent {
  type: 'ready' | 'partial' | 'commit' | 'final' | 'rms' | 'error' | 'stopped'
  text?: string
  error?: string
  code?: number
  service?: string
  level?: number
}

export type MemoryProvenance = 'user_confirmed' | 'tool_fact' | 'agent_candidate'

export type MemoryEntryStatus = 'active' | 'pending_review' | 'conflict' | 'expired' | 'deleted'

export interface MemoryEntryMeta {
  id: string
  bucket: 'user' | 'memory' | 'daily' | 'candidate'
  targetBucket?: 'user' | 'memory' | 'daily'
  title: string
  content: string
  provenance: MemoryProvenance
  status: MemoryEntryStatus
  sourceThreadId: string | null
  sourceMessageId: string | null
  userQuote: string | null
  conflictWithId: string | null
  expiresAt: number | null
  createdAt: number
  updatedAt: number
}

export type ChiefOfStaffProactivity = 'silent' | 'briefings_only' | 'balanced' | 'proactive'

export interface DeterministicBriefingAction {
  rank: 1 | 2 | 3
  kind: 'unblock' | 'permit' | 'review'
  title: string
  reason: string
  targetKey: string
}

export interface DeterministicBriefing {
  kind: 'morning' | 'nudge' | 'evening' | 'weekly'
  dayBucket: string
  generatedAt: number
  headline: string
  metrics: {
    waitingCount: number
    windowUsedMin: number
    windowTotalMin: number
    flowEfficiencyPct: number | null
    activeConcurrency: number
    pendingMemories: number
  }
  topActions: DeterministicBriefingAction[]
  degradedWithoutLlm: boolean
}
