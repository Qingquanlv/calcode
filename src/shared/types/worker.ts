import type { ToolType } from '../agents'

export const WORKER_PROTOCOL_VERSION = 1

export type RemoteWorkerConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'bootstrapping'
  | 'connected'
  | 'offline'
  | 'timeout'
  | 'auth_failed'
  | 'error'

export interface RemoteWorkerRecord {
  id: string
  name: string
  note?: string | null
  /** Hostname, IP, or ~/.ssh/config host alias. */
  sshHost: string
  sshPort?: number | null
  sshUser?: string | null
  identityFile?: string | null
  enabled: boolean
  lastPlatform?: string | null
  lastHostName?: string | null
  lastNodeVersion?: string | null
  lastWorkerVersion?: string | null
  lastConnectedAt?: number | null
  createdAt: number
  updatedAt: number
}

export interface RemoteWorkerInput {
  id?: string
  name: string
  note?: string | null
  sshHost: string
  sshPort?: number | null
  sshUser?: string | null
  identityFile?: string | null
  enabled?: boolean
}

export interface RemoteWorkerRuntimeStatus {
  workerId: string
  status: RemoteWorkerConnectionStatus
  platform: string | null
  hostName: string | null
  nodeVersion: string | null
  workerVersion: string | null
  homeDir: string | null
  latencyMs: number | null
  detectedTools: ToolType[]
  activeRuns: number
  lastConnectedAt: number | null
  lastCheckedAt: number | null
  lastError: string | null
}

export interface RemoteWorkerSummary extends RemoteWorkerRecord {
  runtime: RemoteWorkerRuntimeStatus
}

export interface RemoteWorkerTestResult {
  ok: boolean
  workerId?: string
  latencyMs?: number
  platform?: string
  hostName?: string
  nodeVersion?: string
  workerVersion?: string
  detectedTools?: ToolType[]
  bootstrapped?: boolean
  error?: string
  errorCode?: 'AUTH_FAILED' | 'TIMEOUT' | 'NODE_MISSING' | 'SSH_FAILED' | 'BOOTSTRAP_FAILED' | 'INVALID_CONFIG'
}

export interface SshConfigHostCandidate {
  alias: string
  hostName?: string
  user?: string
  port?: number
  identityFile?: string
}

export interface RemoteDirectoryEntry {
  name: string
  path: string
  isDir: boolean
  isGitRepo?: boolean
}

export interface RemoteDirectoryListResult {
  ok: boolean
  currentPath: string
  parentPath: string | null
  entries: RemoteDirectoryEntry[]
  error?: string
}
