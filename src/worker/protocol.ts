import type { AgentLauncherTool, ToolType } from '../shared/agents'
import type {
  AgentEffortLevel,
  GitBranchListResult,
  ProjectRemoteInfo,
  RemoteDirectoryListResult,
  SessionIndexItem,
  SessionRuntimeState
} from '../shared/types'
import { WORKER_PROTOCOL_VERSION } from '../shared/types/worker'

/**
 * Every stdout protocol line emitted by `calcode-worker.mjs` starts with this prefix so
 * any unrelated shell MOTD / profile output before startup is cleanly ignored by Primary Host.
 */
export const WORKER_FRAME_PREFIX = '__CALCODE_WORKER__'

export { WORKER_PROTOCOL_VERSION }

export interface WorkerReadyFrame {
  type: 'ready'
  protocolVersion: number
  workerVersion: string
  platform: string
  hostName: string
  nodeVersion: string
  homeDir: string
  detectedTools: ToolType[]
}

export interface WorkerRequestFrame {
  type: 'req'
  id: string
  method: WorkerRpcMethod
  params?: Record<string, unknown>
}

export type WorkerResponseFrame =
  | { type: 'res'; id: string; ok: true; result: unknown }
  | { type: 'res'; id: string; ok: false; error: string; code?: string }

export type WorkerEventName = 'agent.stream' | 'agent.sessionDetected' | 'agent.turnCompleted' | 'sessions.changed'

export interface WorkerEventFrame {
  type: 'event'
  event: WorkerEventName
  payload: unknown
}

export type WorkerOutboundFrame = WorkerReadyFrame | WorkerResponseFrame | WorkerEventFrame

export type WorkerRpcMethod =
  | 'ping'
  | 'capabilities'
  | 'fs.listDir'
  | 'git.inspect'
  | 'git.branches'
  | 'git.createWorktree'
  | 'git.worktreeSummary'
  | 'git.removeWorktree'
  | 'git.commitAndPush'
  | 'sessions.list'
  | 'sessions.getState'
  | 'agent.launch'
  | 'agent.send'
  | 'agent.cancel'
  | 'runs.list'

export interface WorkerRunMeta {
  runId: string
  eventId?: string | null
  tool: ToolType
  sessionId: string | null
  cwd: string
  pid: number | null
  startedAt: number
  finishedAt: number | null
  exitCode: number | null
  timedOut?: boolean
  cancelled?: boolean
  error?: string | null
  outputTail?: string
}

export interface WorkerAgentLaunchParams {
  runId?: string
  eventId?: string | null
  tool: AgentLauncherTool
  title: string
  prompt: string
  systemPrompt?: string | null
  cwd: string
  model?: string | null
  effort?: AgentEffortLevel | null
  extraWritableDirs?: string[]
  customCommand?: string
}

export interface WorkerAgentLaunchResult {
  runId: string
  tool: AgentLauncherTool
  sessionId: string | null
  pid: number | null
}

export interface WorkerAgentSendParams {
  runId?: string
  tool: ToolType
  sessionId: string
  text: string
  cwd: string
  extraWritableDirs?: string[]
  customCommand?: string
}

export interface WorkerAgentStreamPayload {
  runId: string
  tool: ToolType
  sessionId: string | null
  chunk?: string
  done?: boolean
  error?: string
}

export interface WorkerAgentSessionDetectedPayload {
  runId: string
  eventId?: string | null
  tool: ToolType
  sessionId: string
}

export interface WorkerAgentTurnCompletedPayload {
  runId: string
  eventId?: string | null
  tool: ToolType
  sessionId: string | null
  exitCode: number | null
  timedOut: boolean
  cancelled: boolean
  outputText: string
  stderrTail?: string
  error?: string
}

export interface WorkerCapabilitiesResult {
  protocolVersion: number
  workerVersion: string
  platform: string
  hostName: string
  nodeVersion: string
  homeDir: string
  detectedTools: ToolType[]
}

export interface WorkerGitInspectResult {
  isGitRepo: boolean
  remoteSource: ProjectRemoteInfo | null
}

export interface WorkerCreateWorktreeParams {
  repoPath: string
  projectName?: string
  taskTitle: string
  baseBranch: string
  now?: number
  previous?: { worktreePath: string; branchName: string }
  sharedTag?: { tagId: string; tagName?: string | null }
}

export interface WorkerCreateWorktreeResult {
  worktreePath: string
  branchName: string
}

export interface WorkerRemoveWorktreeParams {
  repoPath: string
  worktreePath: string
  branchName?: string | null
  force?: boolean
  deleteBranch?: boolean
  forceDeleteBranch?: boolean
}

export interface WorkerWorktreeSummaryResult {
  exists: boolean
  branch: string | null
  headSha: string | null
  dirtyFiles: number
  aheadCount: number
  behindCount: number
}

export interface WorkerCommitAndPushParams {
  worktreePath: string
  branchName?: string | null
  message: string
}

export interface WorkerSessionsListResult {
  items: SessionIndexItem[]
}

export interface WorkerSessionStateResult {
  state: SessionRuntimeState | null
}

export type WorkerRpcResultMap = {
  ping: { ok: true; serverTime: number; activeRuns: number }
  capabilities: WorkerCapabilitiesResult
  'fs.listDir': RemoteDirectoryListResult
  'git.inspect': WorkerGitInspectResult
  'git.branches': GitBranchListResult
  'git.createWorktree': WorkerCreateWorktreeResult
  'git.worktreeSummary': WorkerWorktreeSummaryResult
  'git.removeWorktree': { ok: boolean; branchDeleted: boolean; error?: string }
  'git.commitAndPush': { ok: boolean; committed: boolean; pushed: boolean; branch: string | null; error?: string }
  'sessions.list': WorkerSessionsListResult
  'sessions.getState': WorkerSessionStateResult
  'agent.launch': WorkerAgentLaunchResult
  'agent.send': { ok: boolean; runId?: string; error?: string }
  'agent.cancel': { ok: boolean }
  'runs.list': { runs: WorkerRunMeta[] }
}

export function encodeWorkerFrame(frame: WorkerOutboundFrame | WorkerRequestFrame): string {
  return `${WORKER_FRAME_PREFIX}${JSON.stringify(frame)}\n`
}

export function decodeWorkerFrame(line: string): WorkerOutboundFrame | WorkerRequestFrame | null {
  const idx = line.indexOf(WORKER_FRAME_PREFIX)
  if (idx < 0) return null
  const jsonText = line.slice(idx + WORKER_FRAME_PREFIX.length).trim()
  if (!jsonText) return null
  try {
    const parsed = JSON.parse(jsonText) as WorkerOutboundFrame | WorkerRequestFrame
    if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
      return null
    }
    return parsed
  } catch {
    return null
  }
}
