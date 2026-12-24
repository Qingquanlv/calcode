import type { SessionListWarning, SessionIndexItem, SessionRuntimeState, ToolType } from '../../shared/types'

export interface ListSessionsOptions {
  /** Exact lookup on Codex and OpenCode. Callers must still verify the returned identity. */
  sessionId?: string
  sinceMs?: number
  limit?: number
}

// Only pass a reason across the adapter boundary. File paths and raw errors
// must never be part of a board warning.
export interface ListSessionsResult {
  items: SessionIndexItem[]
  warning?: SessionListWarning
}

export interface AgentAdapter {
  readonly tool: ToolType
  listSessions(opts?: ListSessionsOptions): Promise<ListSessionsResult>
  loadSessionState(item: SessionIndexItem, now?: number): Promise<SessionRuntimeState | null>
  getWatchTarget(item: SessionIndexItem): string | null
}
