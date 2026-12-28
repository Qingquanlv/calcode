export const REMOTE_PROTOCOL_VERSION = 1
export const MIN_REMOTE_PROTOCOL_VERSION = 1
export const DEFAULT_REMOTE_PORT = 18420
export const DEFAULT_REMOTE_BIND_HOST = '127.0.0.1'

export type RemotePermissionScope = 'read' | 'operate'

export interface RemoteAccessConfig {
  enabled: boolean
  bindHost: string
  port: number
  /** User-provided HTTPS base URL (via Nginx/Caddy/Cloudflare Tunnel/Tailscale/FRP). */
  publicUrl: string
  allowedOrigins: string[]
  requireDeviceApproval: boolean
  defaultDeviceScope: RemotePermissionScope
  rateLimitPerMinute: number
}

export interface RemotePairingCodeInfo {
  code: string
  createdAt: number
  expiresAt: number
  connectUrl: string
  qrPayload: string
  scope: RemotePermissionScope
}

export type RemotePairingRequestStatus = 'pending' | 'approved' | 'rejected' | 'expired'

export interface RemotePairingRequest {
  requestId: string
  deviceName: string
  devicePlatform: string
  requestedScope: RemotePermissionScope
  remoteIp: string
  createdAt: number
  expiresAt: number
  status: RemotePairingRequestStatus
}

export interface RemoteDeviceRecord {
  deviceId: string
  deviceName: string
  devicePlatform: string
  scope: RemotePermissionScope
  tokenPreview: string
  createdAt: number
  lastSeenAt: number | null
  lastIp: string | null
  revokedAt: number | null
}

export interface RemoteAuditEntry {
  id: string
  ts: number
  deviceId: string | null
  deviceName: string | null
  ip: string
  action: string
  channel?: string
  ok: boolean
  detail?: string
}

export interface RemoteAccessStatus {
  config: RemoteAccessConfig
  running: boolean
  listeningHost: string | null
  listeningPort: number | null
  localUrl: string | null
  publicUrl: string
  hostName: string
  platform: string
  protocolVersion: number
  connectedSseClients: number
  activePairingCode: RemotePairingCodeInfo | null
  pendingPairings: RemotePairingRequest[]
  devices: RemoteDeviceRecord[]
  recentAudit: RemoteAuditEntry[]
  lastError: string | null
}

export interface RemoteTestConnectionResult {
  ok: boolean
  targetUrl: string
  latencyMs?: number
  protocolVersion?: number
  hostName?: string
  platform?: string
  pairingActive?: boolean
  error?: string
}

export interface RemoteHealthPayload {
  ok: true
  service: 'calcode-remote'
  protocolVersion: number
  minClientProtocolVersion: number
  appVersion: string
  platform: string
  hostName: string
  pairingActive: boolean
  serverTime: number
}

export interface RemoteAuthIdentity {
  deviceId: string
  deviceName: string
  devicePlatform: string
  scope: RemotePermissionScope
  protocolVersion: number
  hostName: string
  platform: string
  serverTime: number
}
