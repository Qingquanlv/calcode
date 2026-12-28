import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname } from 'node:os'
import { IPC_EVENTS, type IpcEventArgs } from '../../shared/ipc'
import { validateRemoteUrl } from '../../shared/remote-url'
import {
  getRemoteChannelPolicy,
  isRemoteScopeAllowed,
  REMOTE_SSE_EVENT_CHANNELS
} from '../../shared/remote-whitelist'
import {
  DEFAULT_REMOTE_BIND_HOST,
  DEFAULT_REMOTE_PORT,
  MIN_REMOTE_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION,
  type RemoteAccessConfig,
  type RemoteAccessStatus,
  type RemoteAuditEntry,
  type RemoteAuthIdentity,
  type RemoteDeviceRecord,
  type RemoteHealthPayload,
  type RemotePairingCodeInfo,
  type RemotePairingRequest,
  type RemotePermissionScope,
  type RemoteTestConnectionResult
} from '../../shared/types/remote'
import type { AppCacheDb } from '../db/app-cache'
import type { SafeStorageAdapter } from './settings-store'

const KEY_REMOTE_CONFIG = 'remote_access_config_v1'
const KEY_REMOTE_DEVICES = 'remote_access_devices_v1'
const KEY_REMOTE_AUDIT = 'remote_access_audit_v1'

const MAX_BODY_BYTES = 12 * 1024 * 1024 // Allow base64 image attachments
const DEFAULT_PAIRING_TTL_SEC = 300
const MIN_PAIRING_TTL_SEC = 60
const MAX_PAIRING_TTL_SEC = 900
const MAX_PAIRING_ATTEMPTS = 5
const SSE_TICKET_TTL_MS = 30_000
const SSE_HEARTBEAT_MS = 20_000
const SSE_REPLAY_LIMIT = 500
const IDEMPOTENCY_TTL_MS = 5 * 60_000
const MAX_IDEMPOTENCY_ENTRIES = 500
const MAX_AUDIT_ENTRIES = 200
const PERSISTED_AUDIT_LIMIT = 80
const PAIR_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

const DEFAULT_ALLOWED_ORIGINS = new Set([
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
  'https://appassets.androidplatform.net'
])

export type RemoteRpcInvoker = (channel: string, args: unknown[]) => unknown | Promise<unknown>

interface StoredDeviceSecret extends RemoteDeviceRecord {
  tokenSalt: string
  tokenHash: string
}

interface ActivePairingCodeState {
  code: string
  codeHash: string
  createdAt: number
  expiresAt: number
  scope: RemotePermissionScope
  failedAttempts: number
}

interface PendingPairingState extends RemotePairingRequest {
  pollSecretHash: string
  /** Held transiently in memory until the approved mobile client fetches it once. */
  issuedToken: string | null
  issuedDeviceId: string | null
  issuedIdentity: RemoteAuthIdentity | null
}

interface SseTicketEntry {
  deviceId: string
  expiresAt: number
}

interface SseClientEntry {
  res: ServerResponse
  deviceId: string
}

interface BufferedSseEvent {
  seq: number
  channel: string
  payloadJson: string
}

interface IdempotencyRecord {
  expiresAt: number
  statusCode: number
  body: unknown
}

export interface RemoteAccessServiceOptions {
  cache: Pick<AppCacheDb, 'getSetting' | 'setSetting'>
  safeStorage?: SafeStorageAdapter
  invokeChannel: RemoteRpcInvoker
  appVersion?: string
  hostName?: string
  platform?: string
  now?: () => number
  fetchImpl?: typeof fetch
  onStatusChanged?: (status: RemoteAccessStatus) => void
  onPairingRequested?: (request: RemotePairingRequest) => void
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

function hashTokenWithSalt(token: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${token}`, 'utf8').digest('hex')
}

function safeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'utf8')
  const b = Buffer.from(bHex, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function generatePairingCode(length = 6): string {
  let out = ''
  for (let i = 0; i < length; i++) {
    out += PAIR_CODE_ALPHABET[randomInt(0, PAIR_CODE_ALPHABET.length)]
  }
  return out
}

function normalizePairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '')
}

function generateDeviceToken(): string {
  return `ccr_${randomBytes(32).toString('hex')}`
}

function formatTokenPreview(token: string): string {
  if (token.length <= 14) return `${token.slice(0, 4)}...`
  return `${token.slice(0, 8)}...${token.slice(-4)}`
}

export function normalizePublicUrl(raw: string): string {
  const res = validateRemoteUrl(raw)
  return res.ok ? res.baseUrl : ''
}

export function buildPairingPayload(connectUrl: string, code: string): string {
  const cleanCode = normalizePairingCode(code)
  const cleanUrl = normalizePublicUrl(connectUrl)
  if (!cleanUrl) return `calcode://pair?code=${encodeURIComponent(cleanCode)}&v=${REMOTE_PROTOCOL_VERSION}`
  return `calcode://pair?url=${encodeURIComponent(cleanUrl)}&code=${encodeURIComponent(cleanCode)}&v=${REMOTE_PROTOCOL_VERSION}`
}

export function defaultRemoteAccessConfig(): RemoteAccessConfig {
  return {
    enabled: false,
    bindHost: DEFAULT_REMOTE_BIND_HOST,
    port: DEFAULT_REMOTE_PORT,
    publicUrl: '',
    allowedOrigins: [],
    requireDeviceApproval: true,
    defaultDeviceScope: 'operate',
    rateLimitPerMinute: 120
  }
}

function sanitizeBindHost(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_REMOTE_BIND_HOST
  const clean = raw.trim()
  if (!clean) return DEFAULT_REMOTE_BIND_HOST
  if (clean === '127.0.0.1' || clean === 'localhost' || clean === '::1' || clean === '0.0.0.0') {
    return clean === 'localhost' ? '127.0.0.1' : clean
  }
  // Allow explicit IPv4/IPv6 LAN/Tailscale interface binds
  if (/^[0-9a-fA-F.:]+$/.test(clean)) return clean
  return DEFAULT_REMOTE_BIND_HOST
}

function sanitizePort(raw: unknown): number {
  const n = typeof raw === 'number' ? Math.trunc(raw) : Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n)) return DEFAULT_REMOTE_PORT
  if (n === 0) return 0
  if (n < 1024 || n > 65535) return DEFAULT_REMOTE_PORT
  return n
}

function sanitizeScope(raw: unknown): RemotePermissionScope {
  return raw === 'read' ? 'read' : 'operate'
}

function sanitizeRateLimit(raw: unknown): number {
  const n = typeof raw === 'number' ? Math.trunc(raw) : Number.parseInt(String(raw ?? ''), 10)
  if (!Number.isFinite(n)) return 120
  return Math.max(20, Math.min(1000, n))
}

function sanitizeAllowedOrigins(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed) continue
    try {
      const origin = new URL(trimmed).origin
      if (!seen.has(origin)) {
        seen.add(origin)
        out.push(origin)
      }
    } catch {
      // Ignore malformed origins
    }
  }
  return out
}

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function extractClientIp(req: IncomingMessage): string {
  const remote = req.socket?.remoteAddress || '127.0.0.1'
  if (isLoopbackAddress(remote)) {
    const cfIp = req.headers['cf-connecting-ip']
    if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim()
    const xff = req.headers['x-forwarded-for']
    if (typeof xff === 'string' && xff.trim()) {
      const first = xff.split(',')[0]?.trim()
      if (first) return first
    }
    const realIp = req.headers['x-real-ip']
    if (typeof realIp === 'string' && realIp.trim()) return realIp.trim()
  }
  return remote.replace(/^::ffff:/, '')
}

function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  const data = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION),
    ...extraHeaders
  })
  res.end(data)
}

async function readJsonBody(
  req: IncomingMessage
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; status: number; error: string }> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      return { ok: false, status: 413, error: 'Request payload too large' }
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return { ok: true, value: {} }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: 'JSON body must be an object' }
    }
    return { ok: true, value: parsed as Record<string, unknown> }
  } catch {
    return { ok: false, status: 400, error: 'Invalid JSON request body' }
  }
}

/**
 * Shared cross-platform (macOS + Windows) desktop remote access service.
 * Exposes strictly whitelisted business RPCs and SSE real-time events over local HTTP
 * meant to sit behind the user's own HTTPS reverse proxy or tunnel.
 */
export class RemoteAccessService {
  private readonly cache: Pick<AppCacheDb, 'getSetting' | 'setSetting'>
  private readonly safeStorage?: SafeStorageAdapter
  private readonly invokeChannel: RemoteRpcInvoker
  private readonly appVersion: string
  private readonly hostName: string
  private readonly platform: string
  private readonly now: () => number
  private readonly fetchImpl: typeof fetch
  private readonly onStatusChanged?: (status: RemoteAccessStatus) => void
  private readonly onPairingRequested?: (request: RemotePairingRequest) => void

  private config: RemoteAccessConfig
  private devices = new Map<string, StoredDeviceSecret>()
  private activePairingCode: ActivePairingCodeState | null = null
  private pendingPairings = new Map<string, PendingPairingState>()
  private sseTickets = new Map<string, SseTicketEntry>()
  private sseClients = new Set<SseClientEntry>()
  private eventSeq = 0
  private eventBuffer: BufferedSseEvent[] = []
  private rateBuckets = new Map<string, number[]>()
  private idempotencyCache = new Map<string, IdempotencyRecord>()
  private idempotencyInFlight = new Map<string, Promise<{ statusCode: number; body: unknown }>>()
  private auditLog: RemoteAuditEntry[] = []

  private server: Server | null = null
  private listeningHost: string | null = null
  private listeningPort: number | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private lastError: string | null = null

  constructor(options: RemoteAccessServiceOptions) {
    this.cache = options.cache
    this.safeStorage = options.safeStorage
    this.invokeChannel = options.invokeChannel
    this.appVersion = options.appVersion ?? '1.0.0'
    this.hostName = options.hostName ?? hostname()
    const hostPlatforms: Partial<Record<NodeJS.Platform, string>> = {
      darwin: 'macos', win32: 'windows', linux: 'linux', android: 'android'
    }
    this.platform = options.platform ?? hostPlatforms[process.platform] ?? 'web'
    this.now = options.now ?? (() => Date.now())
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.onStatusChanged = options.onStatusChanged
    this.onPairingRequested = options.onPairingRequested

    this.config = this.loadConfig()
    this.loadDevices()
    this.loadAudit()
  }

  private loadConfig(): RemoteAccessConfig {
    const defaults = defaultRemoteAccessConfig()
    const raw = this.cache.getSetting(KEY_REMOTE_CONFIG)
    if (!raw) return defaults
    try {
      const parsed = JSON.parse(raw) as Partial<RemoteAccessConfig>
      return {
        enabled: Boolean(parsed.enabled),
        bindHost: sanitizeBindHost(parsed.bindHost),
        port: sanitizePort(parsed.port),
        publicUrl: typeof parsed.publicUrl === 'string' ? normalizePublicUrl(parsed.publicUrl) : '',
        allowedOrigins: sanitizeAllowedOrigins(parsed.allowedOrigins),
        requireDeviceApproval: parsed.requireDeviceApproval !== false,
        defaultDeviceScope: sanitizeScope(parsed.defaultDeviceScope),
        rateLimitPerMinute: sanitizeRateLimit(parsed.rateLimitPerMinute)
      }
    } catch {
      return defaults
    }
  }

  private saveConfigToDb(): void {
    this.cache.setSetting(KEY_REMOTE_CONFIG, JSON.stringify(this.config))
  }

  private loadDevices(): void {
    const raw = this.cache.getSetting(KEY_REMOTE_DEVICES)
    if (!raw) return
    try {
      let jsonStr = raw
      if (raw.startsWith('enc:') && this.safeStorage?.isEncryptionAvailable()) {
        jsonStr = this.safeStorage.decryptString(Buffer.from(raw.slice(4), 'base64'))
      }
      const list = JSON.parse(jsonStr) as StoredDeviceSecret[]
      if (!Array.isArray(list)) return
      for (const item of list) {
        if (item && typeof item.deviceId === 'string' && typeof item.tokenHash === 'string') {
          this.devices.set(item.deviceId, item)
        }
      }
    } catch {
      // Ignore corrupt device store
    }
  }

  private persistDevices(): void {
    const json = JSON.stringify(Array.from(this.devices.values()))
    if (this.safeStorage?.isEncryptionAvailable()) {
      try {
        const enc = this.safeStorage.encryptString(json).toString('base64')
        this.cache.setSetting(KEY_REMOTE_DEVICES, `enc:${enc}`)
        return
      } catch {
        // Fallback to hashed JSON storage (plaintext tokens are never stored)
      }
    }
    this.cache.setSetting(KEY_REMOTE_DEVICES, json)
  }

  private loadAudit(): void {
    const raw = this.cache.getSetting(KEY_REMOTE_AUDIT)
    if (!raw) return
    try {
      const list = JSON.parse(raw) as RemoteAuditEntry[]
      if (Array.isArray(list)) {
        this.auditLog = list.slice(0, MAX_AUDIT_ENTRIES)
      }
    } catch {
      // Ignore corrupt audit store
    }
  }

  private recordAudit(entry: Omit<RemoteAuditEntry, 'id' | 'ts'>): void {
    const full: RemoteAuditEntry = {
      id: randomUUID(),
      ts: this.now(),
      ...entry
    }
    this.auditLog.unshift(full)
    if (this.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.auditLog.length = MAX_AUDIT_ENTRIES
    }
    try {
      this.cache.setSetting(KEY_REMOTE_AUDIT, JSON.stringify(this.auditLog.slice(0, PERSISTED_AUDIT_LIMIT)))
    } catch {
      // Best-effort audit persistence
    }
  }

  private emitStatusChanged(): void {
    this.onStatusChanged?.(this.getStatus())
  }

  private pruneExpiredState(): void {
    const ts = this.now()
    if (this.activePairingCode && this.activePairingCode.expiresAt <= ts) {
      this.activePairingCode = null
    }
    for (const [id, req] of this.pendingPairings) {
      if (req.status === 'pending' && req.expiresAt <= ts) {
        req.status = 'expired'
      }
      if (ts - req.createdAt > 15 * 60_000) {
        this.pendingPairings.delete(id)
      }
    }
    for (const [ticket, entry] of this.sseTickets) {
      if (entry.expiresAt <= ts) this.sseTickets.delete(ticket)
    }
    for (const [key, entry] of this.idempotencyCache) {
      if (entry.expiresAt <= ts) this.idempotencyCache.delete(key)
    }
    const rateWindowStart = ts - 60_000
    for (const [bucketKey, timestamps] of this.rateBuckets) {
      const recent = timestamps.filter((t) => t > rateWindowStart)
      if (recent.length === 0) this.rateBuckets.delete(bucketKey)
      else if (recent.length !== timestamps.length) this.rateBuckets.set(bucketKey, recent)
    }
  }

  getLocalUrl(): string | null {
    if (!this.server || !this.listeningHost || !this.listeningPort) return null
    const host = this.listeningHost === '0.0.0.0' ? '127.0.0.1' : this.listeningHost
    return `http://${host}:${this.listeningPort}`
  }

  getStatus(): RemoteAccessStatus {
    this.pruneExpiredState()
    const localUrl = this.getLocalUrl()
    const connectUrl = this.config.publicUrl || localUrl || ''
    const activePairingCode: RemotePairingCodeInfo | null = this.activePairingCode
      ? {
          code: this.activePairingCode.code,
          createdAt: this.activePairingCode.createdAt,
          expiresAt: this.activePairingCode.expiresAt,
          connectUrl,
          qrPayload: buildPairingPayload(connectUrl, this.activePairingCode.code),
          scope: this.activePairingCode.scope
        }
      : null

    const pendingPairings: RemotePairingRequest[] = Array.from(this.pendingPairings.values())
      .filter((item) => item.status === 'pending')
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((item) => ({
        requestId: item.requestId,
        deviceName: item.deviceName,
        devicePlatform: item.devicePlatform,
        requestedScope: item.requestedScope,
        remoteIp: item.remoteIp,
        createdAt: item.createdAt,
        expiresAt: item.expiresAt,
        status: item.status
      }))

    const devices: RemoteDeviceRecord[] = Array.from(this.devices.values())
      .sort((a, b) => (b.lastSeenAt ?? b.createdAt) - (a.lastSeenAt ?? a.createdAt))
      .map(({ tokenHash: _h, tokenSalt: _s, ...pub }) => pub)

    return {
      config: { ...this.config, allowedOrigins: [...this.config.allowedOrigins] },
      running: Boolean(this.server),
      listeningHost: this.listeningHost,
      listeningPort: this.listeningPort,
      localUrl,
      publicUrl: this.config.publicUrl,
      hostName: this.hostName,
      platform: this.platform,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      connectedSseClients: this.sseClients.size,
      activePairingCode,
      pendingPairings,
      devices,
      recentAudit: this.auditLog.slice(0, 50),
      lastError: this.lastError
    }
  }

  async startIfEnabled(): Promise<RemoteAccessStatus> {
    if (!this.config.enabled) return this.getStatus()
    try {
      await this.start()
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.emitStatusChanged()
    }
    return this.getStatus()
  }

  async start(): Promise<{ host: string; port: number; localUrl: string }> {
    if (this.server && this.listeningHost && this.listeningPort !== null) {
      return {
        host: this.listeningHost,
        port: this.listeningPort,
        localUrl: this.getLocalUrl()!
      }
    }

    const srv = createServer((req, res) => {
      void this.dispatchHttp(req, res)
    })

    try {
      await new Promise<void>((resolve, reject) => {
        srv.once('error', reject)
        srv.listen(this.config.port, this.config.bindHost, () => {
          srv.off('error', reject)
          resolve()
        })
      })
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      throw err
    }

    const addr = srv.address() as AddressInfo
    this.server = srv
    this.listeningHost = this.config.bindHost
    this.listeningPort = addr.port
    this.lastError = null

    this.heartbeatTimer = setInterval(() => {
      const ts = this.now()
      const ping = `: ping ${ts}\n\n`
      for (const client of [...this.sseClients]) {
        if (client.res.destroyed || client.res.writableEnded) {
          this.sseClients.delete(client)
          continue
        }
        try {
          client.res.write(ping)
        } catch {
          this.sseClients.delete(client)
        }
      }
    }, SSE_HEARTBEAT_MS)
    this.heartbeatTimer.unref?.()

    this.recordAudit({
      deviceId: null,
      deviceName: null,
      ip: this.listeningHost,
      action: 'server:start',
      ok: true,
      detail: `${this.listeningHost}:${this.listeningPort}`
    })
    this.emitStatusChanged()
    return {
      host: this.listeningHost,
      port: this.listeningPort,
      localUrl: this.getLocalUrl()!
    }
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    for (const client of [...this.sseClients]) {
      try {
        client.res.end()
      } catch {
        // Ignore teardown errors
      }
    }
    this.sseClients.clear()
    this.sseTickets.clear()
    this.eventBuffer.length = 0
    this.pendingPairings.clear()
    this.activePairingCode = null

    const srv = this.server
    this.server = null
    this.listeningHost = null
    this.listeningPort = null
    if (!srv) return

    await new Promise<void>((resolve) => {
      srv.close(() => resolve())
    })
    this.recordAudit({
      deviceId: null,
      deviceName: null,
      ip: '127.0.0.1',
      action: 'server:stop',
      ok: true
    })
    this.emitStatusChanged()
  }

  async updateConfig(patch: Partial<RemoteAccessConfig>): Promise<RemoteAccessStatus> {
    const prev = this.config
    let nextPublicUrl = prev.publicUrl
    let validationError: string | null = null
    if (patch.publicUrl !== undefined) {
      const trimmedPublic = patch.publicUrl.trim()
      if (!trimmedPublic) {
        nextPublicUrl = ''
      } else {
        const urlCheck = validateRemoteUrl(trimmedPublic)
        if (!urlCheck.ok) {
          validationError = urlCheck.error
        } else {
          nextPublicUrl = urlCheck.baseUrl
        }
      }
    }

    const next: RemoteAccessConfig = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled,
      bindHost: patch.bindHost !== undefined ? sanitizeBindHost(patch.bindHost) : prev.bindHost,
      port: patch.port !== undefined ? sanitizePort(patch.port) : prev.port,
      publicUrl: nextPublicUrl,
      allowedOrigins:
        patch.allowedOrigins !== undefined
          ? sanitizeAllowedOrigins(patch.allowedOrigins)
          : prev.allowedOrigins,
      requireDeviceApproval:
        patch.requireDeviceApproval !== undefined
          ? Boolean(patch.requireDeviceApproval)
          : prev.requireDeviceApproval,
      defaultDeviceScope:
        patch.defaultDeviceScope !== undefined
          ? sanitizeScope(patch.defaultDeviceScope)
          : prev.defaultDeviceScope,
      rateLimitPerMinute:
        patch.rateLimitPerMinute !== undefined
          ? sanitizeRateLimit(patch.rateLimitPerMinute)
          : prev.rateLimitPerMinute
    }

    const needsRestart =
      next.enabled &&
      Boolean(this.server) &&
      (next.bindHost !== prev.bindHost || next.port !== prev.port)

    this.config = next
    this.saveConfigToDb()
    this.lastError = validationError

    if (!next.enabled) {
      await this.stop()
    } else if (needsRestart) {
      await this.stop()
      try {
        await this.start()
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err)
      }
    } else if (!this.server) {
      try {
        await this.start()
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err)
      }
    }

    this.emitStatusChanged()
    return this.getStatus()
  }

  generatePairingCode(input?: {
    scope?: RemotePermissionScope
    ttlSeconds?: number
  }): RemotePairingCodeInfo {
    const ts = this.now()
    const ttlSec = Math.max(
      MIN_PAIRING_TTL_SEC,
      Math.min(MAX_PAIRING_TTL_SEC, Math.trunc(input?.ttlSeconds ?? DEFAULT_PAIRING_TTL_SEC))
    )
    const scope = input?.scope ? sanitizeScope(input.scope) : this.config.defaultDeviceScope
    const code = generatePairingCode(6)
    const expiresAt = ts + ttlSec * 1000
    this.activePairingCode = {
      code,
      codeHash: sha256Hex(code),
      createdAt: ts,
      expiresAt,
      scope,
      failedAttempts: 0
    }
    const connectUrl = this.config.publicUrl || this.getLocalUrl() || ''
    this.recordAudit({
      deviceId: null,
      deviceName: null,
      ip: '127.0.0.1',
      action: 'pair:code-generated',
      ok: true,
      detail: `scope=${scope}, ttl=${ttlSec}s`
    })
    this.emitStatusChanged()
    return {
      code,
      createdAt: ts,
      expiresAt,
      connectUrl,
      qrPayload: buildPairingPayload(connectUrl, code),
      scope
    }
  }

  revokePairingCode(): RemoteAccessStatus {
    this.activePairingCode = null
    this.emitStatusChanged()
    return this.getStatus()
  }

  approvePairingRequest(
    requestId: string,
    scopeOverride?: RemotePermissionScope
  ): { ok: boolean; device?: RemoteDeviceRecord; error?: string } {
    this.pruneExpiredState()
    const pending = this.pendingPairings.get(requestId)
    if (!pending) return { ok: false, error: 'Pairing request not found' }
    if (pending.status !== 'pending') {
      return { ok: false, error: `Pairing request is already ${pending.status}` }
    }
    const scope = scopeOverride ? sanitizeScope(scopeOverride) : pending.requestedScope
    const { device, token, identity } = this.issueDeviceCredential({
      deviceName: pending.deviceName,
      devicePlatform: pending.devicePlatform,
      scope,
      ip: pending.remoteIp
    })
    pending.status = 'approved'
    pending.issuedToken = token
    pending.issuedDeviceId = device.deviceId
    pending.issuedIdentity = identity
    this.recordAudit({
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      ip: pending.remoteIp,
      action: 'pair:approved',
      ok: true,
      detail: `scope=${scope}`
    })
    this.emitStatusChanged()
    return { ok: true, device }
  }

  rejectPairingRequest(requestId: string): { ok: boolean } {
    const pending = this.pendingPairings.get(requestId)
    if (!pending || pending.status !== 'pending') return { ok: false }
    pending.status = 'rejected'
    this.recordAudit({
      deviceId: null,
      deviceName: pending.deviceName,
      ip: pending.remoteIp,
      action: 'pair:rejected',
      ok: false
    })
    this.emitStatusChanged()
    return { ok: true }
  }

  updateDeviceScope(
    deviceId: string,
    scope: RemotePermissionScope
  ): { ok: boolean; device?: RemoteDeviceRecord; error?: string } {
    const existing = this.devices.get(deviceId)
    if (!existing || existing.revokedAt !== null) {
      return { ok: false, error: 'Authorized device not found' }
    }
    existing.scope = sanitizeScope(scope)
    // Force a new identity handshake so an online phone picks up the changed permissions.
    this.disconnectDeviceStreams(deviceId, false)
    this.persistDevices()
    this.recordAudit({
      deviceId: existing.deviceId,
      deviceName: existing.deviceName,
      ip: '127.0.0.1',
      action: 'device:scope-updated',
      ok: true,
      detail: `scope=${existing.scope}`
    })
    this.emitStatusChanged()
    const { tokenHash: _h, tokenSalt: _s, ...pub } = existing
    return { ok: true, device: pub }
  }

  revokeDevice(deviceId: string, actorIp = '127.0.0.1'): { ok: boolean } {
    const existing = this.devices.get(deviceId)
    if (!existing) return { ok: false }
    existing.revokedAt = this.now()
    this.persistDevices()
    this.disconnectDeviceStreams(deviceId)
    for (const [ticket, entry] of this.sseTickets) {
      if (entry.deviceId === deviceId) this.sseTickets.delete(ticket)
    }
    this.recordAudit({
      deviceId: existing.deviceId,
      deviceName: existing.deviceName,
      ip: actorIp,
      action: 'device:revoked',
      ok: true
    })
    this.emitStatusChanged()
    return { ok: true }
  }

  revokeAllDevices(actorIp = '127.0.0.1'): { ok: boolean; revokedCount: number } {
    const ts = this.now()
    const revokedIds: string[] = []
    for (const device of this.devices.values()) {
      if (device.revokedAt !== null) continue
      device.revokedAt = ts
      revokedIds.push(device.deviceId)
    }
    if (revokedIds.length === 0) {
      return { ok: true, revokedCount: 0 }
    }
    this.persistDevices()
    for (const deviceId of revokedIds) {
      this.disconnectDeviceStreams(deviceId)
    }
    this.sseTickets.clear()
    this.recordAudit({
      deviceId: null,
      deviceName: null,
      ip: actorIp,
      action: 'device:revoked-all',
      ok: true,
      detail: `revokedCount=${revokedIds.length}`
    })
    this.emitStatusChanged()
    return { ok: true, revokedCount: revokedIds.length }
  }

  private disconnectDeviceStreams(deviceId: string, revoked = true): void {
    for (const client of [...this.sseClients]) {
      if (client.deviceId !== deviceId) continue
      this.sseClients.delete(client)
      try {
        if (revoked) client.res.write(`event: calcode:revoked\ndata: {"reason":"DEVICE_REVOKED"}\n\n`)
        client.res.end()
      } catch {
        // Ignore write failures
      }
    }
  }

  async testConnection(targetUrl?: string): Promise<RemoteTestConnectionResult> {
    const rawTarget = (targetUrl?.trim() || this.config.publicUrl || this.getLocalUrl() || '').trim()
    const validation = validateRemoteUrl(rawTarget)
    if (!validation.ok) {
      return {
        ok: false,
        targetUrl: rawTarget,
        error: validation.error
      }
    }
    const normalized = validation.baseUrl

    const startedAt = this.now()
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 8_000)
    try {
      const response = await this.fetchImpl(`${normalized}/api/health`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
        },
        signal: controller.signal
      })
      const payload = (await response.json().catch(() => null)) as RemoteHealthPayload | null
      if (!response.ok || !payload || payload.service !== 'calcode-remote') {
        return {
          ok: false,
          targetUrl: normalized,
          error: `Unexpected health response (HTTP ${response.status})`
        }
      }
      return {
        ok: true,
        targetUrl: normalized,
        latencyMs: Math.max(0, this.now() - startedAt),
        protocolVersion: payload.protocolVersion,
        hostName: payload.hostName,
        platform: payload.platform,
        pairingActive: payload.pairingActive
      }
    } catch (err) {
      return {
        ok: false,
        targetUrl: normalized,
        error: err instanceof Error ? err.message : String(err)
      }
    } finally {
      clearTimeout(timeout)
    }
  }

  broadcastEvent<K extends keyof typeof IPC_EVENTS>(eventName: K, args: IpcEventArgs<K>): void {
    if (!this.server && !this.sseClients.size) return
    if (!REMOTE_SSE_EVENT_CHANNELS.has(IPC_EVENTS[eventName])) return
    const seq = ++this.eventSeq
    // The desktop snapshot omits the phone's backlog. Invalidate instead of retaining 500 snapshots.
    const refreshBoard = eventName === 'onBoardUpdated'
    const channel = refreshBoard ? 'calcode:resync' : IPC_EVENTS[eventName]
    const payloadJson = refreshBoard ? '{"reason":"BOARD_UPDATED"}' : JSON.stringify(args)
    this.eventBuffer.push({ seq, channel, payloadJson })
    if (this.eventBuffer.length > SSE_REPLAY_LIMIT) {
      this.eventBuffer.splice(0, this.eventBuffer.length - SSE_REPLAY_LIMIT)
    }

    const frame = `id: ${seq}\nevent: ${channel}\ndata: ${payloadJson}\n\n`
    for (const client of [...this.sseClients]) {
      if (client.res.destroyed || client.res.writableEnded) {
        this.sseClients.delete(client)
        continue
      }
      try {
        client.res.write(frame)
      } catch {
        this.sseClients.delete(client)
      }
    }
  }

  private issueDeviceCredential(input: {
    deviceName: string
    devicePlatform: string
    scope: RemotePermissionScope
    ip: string
  }): { device: RemoteDeviceRecord; token: string; identity: RemoteAuthIdentity } {
    const ts = this.now()
    const deviceId = `dev_${randomUUID().slice(0, 12)}`
    const token = generateDeviceToken()
    const tokenSalt = randomBytes(16).toString('hex')
    const tokenHash = hashTokenWithSalt(token, tokenSalt)
    const record: StoredDeviceSecret = {
      deviceId,
      deviceName: input.deviceName.slice(0, 64) || 'Android Client',
      devicePlatform: input.devicePlatform.slice(0, 32) || 'android',
      scope: input.scope,
      tokenPreview: formatTokenPreview(token),
      createdAt: ts,
      lastSeenAt: ts,
      lastIp: input.ip,
      revokedAt: null,
      tokenSalt,
      tokenHash
    }
    this.devices.set(deviceId, record)
    this.persistDevices()
    const { tokenHash: _h, tokenSalt: _s, ...pub } = record
    return {
      device: pub,
      token,
      identity: this.buildIdentity(record)
    }
  }

  private buildIdentity(device: StoredDeviceSecret): RemoteAuthIdentity {
    return {
      deviceId: device.deviceId,
      deviceName: device.deviceName,
      devicePlatform: device.devicePlatform,
      scope: device.scope,
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      hostName: this.hostName,
      platform: this.platform,
      serverTime: this.now()
    }
  }

  private isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return true
    if (DEFAULT_ALLOWED_ORIGINS.has(origin)) return true
    if (this.config.allowedOrigins.includes(origin)) return true
    if (this.config.publicUrl) {
      try {
        if (new URL(this.config.publicUrl).origin === origin) return true
      } catch {
        // Ignore invalid configured publicUrl
      }
    }
    try {
      const parsed = new URL(origin)
      return (
        (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
      )
    } catch {
      return false
    }
  }

  private applyCors(req: IncomingMessage, res: ServerResponse): boolean {
    const origin = req.headers.origin
    if (!this.isOriginAllowed(origin)) {
      writeJson(res, 403, { ok: false, code: 'ORIGIN_FORBIDDEN', error: 'Origin not allowed' })
      return false
    }
    if (origin) {
      res.setHeader('access-control-allow-origin', origin)
      res.setHeader('vary', 'Origin')
    }
    if (req.headers['access-control-request-private-network'] === 'true') {
      res.setHeader('access-control-allow-private-network', 'true')
    }
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS')
    res.setHeader(
      'access-control-allow-headers',
      'authorization, content-type, last-event-id, x-calcode-protocol, x-calcode-confirm, x-idempotency-key'
    )
    res.setHeader('access-control-expose-headers', 'x-calcode-protocol, retry-after')
    return true
  }

  private checkRateLimit(bucketKey: string, limitOverride?: number): { allowed: boolean; retryAfterSec: number } {
    const ts = this.now()
    const windowStart = ts - 60_000
    const limit = limitOverride ?? this.config.rateLimitPerMinute
    const list = this.rateBuckets.get(bucketKey) ?? []
    const recent = list.filter((t) => t > windowStart)
    if (recent.length >= limit) {
      this.rateBuckets.set(bucketKey, recent)
      const oldest = recent[0] ?? ts
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((oldest + 60_000 - ts) / 1000))
      }
    }
    recent.push(ts)
    this.rateBuckets.set(bucketKey, recent)
    return { allowed: true, retryAfterSec: 0 }
  }

  private checkProtocolHeader(req: IncomingMessage): { ok: true } | { ok: false; error: string } {
    const header = req.headers['x-calcode-protocol']
    if (header === undefined) return { ok: true }
    const raw = Array.isArray(header) ? header[0] : header
    const version = Number.parseInt(String(raw ?? '').trim(), 10)
    if (
      !Number.isFinite(version) ||
      version < MIN_REMOTE_PROTOCOL_VERSION ||
      version > REMOTE_PROTOCOL_VERSION
    ) {
      return {
        ok: false,
        error: `Incompatible protocol version (${raw}). Desktop supports v${MIN_REMOTE_PROTOCOL_VERSION}..v${REMOTE_PROTOCOL_VERSION}.`
      }
    }
    return { ok: true }
  }

  private authenticateBearer(
    req: IncomingMessage
  ): { ok: true; device: StoredDeviceSecret } | { ok: false; code: string; error: string } {
    const authHeader = req.headers.authorization
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return { ok: false, code: 'UNAUTHORIZED', error: 'Missing bearer token' }
    }
    const token = authHeader.slice('Bearer '.length).trim()
    if (!token) {
      return { ok: false, code: 'UNAUTHORIZED', error: 'Empty bearer token' }
    }
    for (const device of this.devices.values()) {
      const candidateHash = hashTokenWithSalt(token, device.tokenSalt)
      if (safeHexEqual(device.tokenHash, candidateHash)) {
        if (device.revokedAt !== null) {
          return { ok: false, code: 'DEVICE_REVOKED', error: 'Device authorization has been revoked' }
        }
        return { ok: true, device }
      }
    }
    return { ok: false, code: 'UNAUTHORIZED', error: 'Invalid device token' }
  }

  /**
   * Direct HTTP request entry point used by both the live `node:http` listener and in-process tests.
   */
  async dispatchHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.routeRequest(req, res)
    } catch (err) {
      if (res.destroyed || res.writableEnded) return
      if (res.headersSent) return void res.end()
      if (err instanceof URIError || (err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_URL') {
        writeJson(res, 400, { ok: false, code: 'BAD_REQUEST', error: 'Invalid request URL' })
      } else {
        writeJson(res, 500, { ok: false, code: 'SERVER_ERROR', error: 'Request failed' })
      }
    }
  }

  private async routeRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.pruneExpiredState()
    if (!this.applyCors(req, res)) return

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const ip = extractClientIp(req)
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost')
    const path = parsedUrl.pathname

    // 1. Public Health Probe
    if (req.method === 'GET' && path === '/api/health') {
      const rl = this.checkRateLimit(`health:${ip}`, 60)
      if (!rl.allowed) {
        writeJson(
          res,
          429,
          { ok: false, code: 'RATE_LIMITED', error: 'Too many requests' },
          { 'retry-after': String(rl.retryAfterSec) }
        )
        return
      }
      const payload: RemoteHealthPayload = {
        ok: true,
        service: 'calcode-remote',
        protocolVersion: REMOTE_PROTOCOL_VERSION,
        minClientProtocolVersion: MIN_REMOTE_PROTOCOL_VERSION,
        appVersion: this.appVersion,
        platform: this.platform,
        hostName: this.hostName,
        pairingActive: Boolean(this.activePairingCode),
        serverTime: this.now()
      }
      writeJson(res, 200, payload)
      return
    }

    // 2. Pairing Request (one-time code exchange)
    if (req.method === 'POST' && path === '/api/pair/request') {
      await this.handlePairRequest(req, res, ip)
      return
    }

    // 3. Pairing Status Poll (for desktop-approval flow)
    if (req.method === 'POST' && path === '/api/pair/poll') {
      await this.handlePairPoll(req, res, ip)
      return
    }

    // Protocol check for all authenticated endpoints
    const proto = this.checkProtocolHeader(req)
    if (!proto.ok) {
      writeJson(res, 426, { ok: false, code: 'PROTOCOL_MISMATCH', error: proto.error })
      return
    }

    // 4. SSE Event Stream (supports Bearer header OR single-use ticket)
    if (req.method === 'GET' && path === '/api/events') {
      this.handleSseConnect(req, res, parsedUrl, ip)
      return
    }

    // All remaining endpoints require Bearer device authentication
    const auth = this.authenticateBearer(req)
    if (!auth.ok) {
      this.recordAudit({
        deviceId: null,
        deviceName: null,
        ip,
        action: 'auth:rejected',
        channel: path,
        ok: false,
        detail: auth.code
      })
      writeJson(res, 401, { ok: false, code: auth.code, error: auth.error })
      return
    }

    const device = auth.device
    device.lastSeenAt = this.now()
    device.lastIp = ip

    const rl = this.checkRateLimit(`device:${device.deviceId}`)
    if (!rl.allowed) {
      this.recordAudit({
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        ip,
        action: 'rate:limited',
        channel: path,
        ok: false
      })
      writeJson(
        res,
        429,
        { ok: false, code: 'RATE_LIMITED', error: 'Rate limit exceeded' },
        { 'retry-after': String(rl.retryAfterSec) }
      )
      return
    }

    // 5. Auth Identity Verification
    if (req.method === 'GET' && path === '/api/auth/me') {
      writeJson(res, 200, { ok: true, identity: this.buildIdentity(device) })
      return
    }

    // 6. Device Self-Unbind
    if (req.method === 'POST' && path === '/api/auth/logout') {
      this.revokeDevice(device.deviceId, ip)
      writeJson(res, 200, { ok: true })
      return
    }

    // 7. Short-Lived Single-Use SSE Ticket
    if (req.method === 'POST' && path === '/api/events/ticket') {
      const ticket = randomBytes(24).toString('hex')
      const expiresAt = this.now() + SSE_TICKET_TTL_MS
      this.sseTickets.set(ticket, { deviceId: device.deviceId, expiresAt })
      writeJson(res, 200, { ok: true, ticket, expiresAt })
      return
    }

    // 8. Whitelisted Business JSON-RPC
    if (req.method === 'POST' && path.startsWith('/api/rpc/')) {
      const channel = decodeURIComponent(path.slice('/api/rpc/'.length))
      await this.handleRpcCall(req, res, device, channel, ip)
      return
    }

    writeJson(res, 404, { ok: false, code: 'NOT_FOUND', error: 'Not found' })
  }

  private async handlePairRequest(
    req: IncomingMessage,
    res: ServerResponse,
    ip: string
  ): Promise<void> {
    const rl = this.checkRateLimit(`pair:${ip}`, 20)
    if (!rl.allowed) {
      writeJson(
        res,
        429,
        { ok: false, code: 'RATE_LIMITED', error: 'Too many pairing attempts' },
        { 'retry-after': String(rl.retryAfterSec) }
      )
      return
    }

    const parsed = await readJsonBody(req)
    if (!parsed.ok) {
      writeJson(res, parsed.status, { ok: false, code: 'BAD_REQUEST', error: parsed.error })
      return
    }

    const active = this.activePairingCode
    if (!active || active.expiresAt <= this.now()) {
      this.activePairingCode = null
      this.recordAudit({
        deviceId: null,
        deviceName: String(parsed.value.deviceName ?? ''),
        ip,
        action: 'pair:failed',
        ok: false,
        detail: 'no_active_code'
      })
      writeJson(res, 403, {
        ok: false,
        code: 'PAIRING_INACTIVE',
        error: 'No active pairing code on desktop. Generate a new code in Settings.'
      })
      return
    }

    const submittedCode = normalizePairingCode(String(parsed.value.code ?? ''))
    const submittedHash = sha256Hex(submittedCode)
    if (!submittedCode || !safeHexEqual(active.codeHash, submittedHash)) {
      active.failedAttempts += 1
      if (active.failedAttempts >= MAX_PAIRING_ATTEMPTS) {
        this.activePairingCode = null
      }
      this.recordAudit({
        deviceId: null,
        deviceName: String(parsed.value.deviceName ?? ''),
        ip,
        action: 'pair:invalid-code',
        ok: false,
        detail: `attempts=${active.failedAttempts}`
      })
      this.emitStatusChanged()
      writeJson(res, 401, {
        ok: false,
        code: 'INVALID_PAIRING_CODE',
        error: 'Invalid or expired pairing code'
      })
      return
    }

    // Consume one-time pairing code immediately
    const grantedScope = active.scope
    this.activePairingCode = null

    const deviceName = String(parsed.value.deviceName ?? 'Android Client').trim().slice(0, 64) || 'Android Client'
    const devicePlatform = String(parsed.value.devicePlatform ?? 'android').trim().slice(0, 32) || 'android'

    if (!this.config.requireDeviceApproval) {
      const { device, token, identity } = this.issueDeviceCredential({
        deviceName,
        devicePlatform,
        scope: grantedScope,
        ip
      })
      this.recordAudit({
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        ip,
        action: 'pair:auto-approved',
        ok: true,
        detail: `scope=${grantedScope}`
      })
      this.emitStatusChanged()
      writeJson(res, 200, {
        ok: true,
        status: 'approved',
        deviceId: device.deviceId,
        token,
        identity
      })
      return
    }

    const ts = this.now()
    const requestId = `pr_${randomUUID().slice(0, 12)}`
    const pollSecret = randomBytes(24).toString('hex')
    const pending: PendingPairingState = {
      requestId,
      deviceName,
      devicePlatform,
      requestedScope: grantedScope,
      remoteIp: ip,
      createdAt: ts,
      expiresAt: ts + 3 * 60_000,
      status: 'pending',
      pollSecretHash: sha256Hex(pollSecret),
      issuedToken: null,
      issuedDeviceId: null,
      issuedIdentity: null
    }
    this.pendingPairings.set(requestId, pending)
    this.recordAudit({
      deviceId: null,
      deviceName,
      ip,
      action: 'pair:pending-approval',
      ok: true,
      detail: requestId
    })
    this.onPairingRequested?.({
      requestId: pending.requestId,
      deviceName: pending.deviceName,
      devicePlatform: pending.devicePlatform,
      requestedScope: pending.requestedScope,
      remoteIp: pending.remoteIp,
      createdAt: pending.createdAt,
      expiresAt: pending.expiresAt,
      status: pending.status
    })
    this.emitStatusChanged()
    writeJson(res, 202, {
      ok: true,
      status: 'pending',
      requestId,
      pollSecret,
      expiresAt: pending.expiresAt
    })
  }

  private async handlePairPoll(
    req: IncomingMessage,
    res: ServerResponse,
    ip: string
  ): Promise<void> {
    const rl = this.checkRateLimit(`pair-poll:${ip}`, 90)
    if (!rl.allowed) {
      writeJson(res, 429, { ok: false, code: 'RATE_LIMITED', error: 'Too many poll requests' })
      return
    }
    const parsed = await readJsonBody(req)
    if (!parsed.ok) {
      writeJson(res, parsed.status, { ok: false, code: 'BAD_REQUEST', error: parsed.error })
      return
    }
    const requestId = String(parsed.value.requestId ?? '').trim()
    const pollSecret = String(parsed.value.pollSecret ?? '').trim()
    const pending = this.pendingPairings.get(requestId)
    if (!pending || !pollSecret || !safeHexEqual(pending.pollSecretHash, sha256Hex(pollSecret))) {
      writeJson(res, 404, { ok: false, code: 'PAIRING_NOT_FOUND', error: 'Pairing request not found' })
      return
    }
    if (pending.status === 'approved' && pending.issuedToken && pending.issuedIdentity) {
      const token = pending.issuedToken
      const deviceId = pending.issuedDeviceId
      const identity = pending.issuedIdentity
      // Wipe transient plaintext token immediately after single delivery
      pending.issuedToken = null
      this.pendingPairings.delete(requestId)
      writeJson(res, 200, {
        ok: true,
        status: 'approved',
        deviceId,
        token,
        identity
      })
      return
    }
    writeJson(res, 200, {
      ok: true,
      status: pending.status
    })
  }

  private handleSseConnect(
    req: IncomingMessage,
    res: ServerResponse,
    parsedUrl: URL,
    ip: string
  ): void {
    const rl = this.checkRateLimit(`sse:${ip}`, 30)
    if (!rl.allowed) {
      writeJson(
        res,
        429,
        { ok: false, code: 'RATE_LIMITED', error: 'Too many SSE connection attempts' },
        { 'retry-after': String(rl.retryAfterSec) }
      )
      return
    }
    let device: StoredDeviceSecret | null = null
    const auth = this.authenticateBearer(req)
    if (auth.ok) {
      device = auth.device
    } else {
      const ticket = parsedUrl.searchParams.get('ticket')?.trim() ?? ''
      if (ticket) {
        const entry = this.sseTickets.get(ticket)
        this.sseTickets.delete(ticket) // single-use
        if (entry && entry.expiresAt > this.now()) {
          const candidate = this.devices.get(entry.deviceId)
          if (candidate && candidate.revokedAt === null) {
            device = candidate
          }
        }
      }
    }

    if (!device) {
      writeJson(res, 401, { ok: false, code: 'UNAUTHORIZED', error: 'Unauthorized SSE connection' })
      return
    }

    device.lastSeenAt = this.now()
    device.lastIp = ip

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
    })
    res.write(`retry: 3000\n`)
    res.write(`event: calcode:connected\ndata: ${JSON.stringify({ serverTime: this.now(), seq: this.eventSeq })}\n\n`)

    // Replay missed events for reconnect message compensation
    const rawLastId =
      (typeof req.headers['last-event-id'] === 'string' ? req.headers['last-event-id'] : null) ??
      parsedUrl.searchParams.get('lastEventId')
    if (rawLastId) {
      const lastId = Number.parseInt(rawLastId.trim(), 10)
      if (Number.isFinite(lastId) && lastId >= 0 && lastId < this.eventSeq) {
        const oldestBuffered = this.eventBuffer[0]?.seq ?? this.eventSeq + 1
        if (lastId + 1 < oldestBuffered) {
          res.write(`event: calcode:resync\ndata: ${JSON.stringify({ reason: 'GAP', latestSeq: this.eventSeq })}\n\n`)
        } else {
          for (const item of this.eventBuffer) {
            if (item.seq > lastId) {
              res.write(`id: ${item.seq}\nevent: ${item.channel}\ndata: ${item.payloadJson}\n\n`)
            }
          }
        }
      }
    }

    const clientEntry: SseClientEntry = { res, deviceId: device.deviceId }
    this.sseClients.add(clientEntry)
    this.emitStatusChanged()

    req.on('close', () => {
      this.sseClients.delete(clientEntry)
      this.emitStatusChanged()
    })
  }

  private async handleRpcCall(
    req: IncomingMessage,
    res: ServerResponse,
    device: StoredDeviceSecret,
    channel: string,
    ip: string
  ): Promise<void> {
    const policy = getRemoteChannelPolicy(channel)
    if (!policy) {
      this.recordAudit({
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        ip,
        action: 'rpc:blocked',
        channel,
        ok: false,
        detail: 'not_whitelisted'
      })
      writeJson(res, 403, {
        ok: false,
        code: 'CHANNEL_NOT_ALLOWED',
        error: `Channel "${channel}" is not exposed for remote access`
      })
      return
    }

    if (!isRemoteScopeAllowed(device.scope, policy.scope)) {
      this.recordAudit({
        deviceId: device.deviceId,
        deviceName: device.deviceName,
        ip,
        action: 'rpc:forbidden',
        channel,
        ok: false,
        detail: `required=${policy.scope}, device=${device.scope}`
      })
      writeJson(res, 403, {
        ok: false,
        code: 'SCOPE_FORBIDDEN',
        error: 'This device only has read-only permission'
      })
      return
    }

    if (policy.sensitive) {
      const confirmHeader = req.headers['x-calcode-confirm']
      const confirmed =
        (Array.isArray(confirmHeader) ? confirmHeader[0] : confirmHeader)?.trim() === 'confirmed'
      if (!confirmed) {
        this.recordAudit({
          deviceId: device.deviceId,
          deviceName: device.deviceName,
          ip,
          action: 'rpc:confirm-required',
          channel,
          ok: false
        })
        writeJson(res, 428, {
          ok: false,
          code: 'CONFIRMATION_REQUIRED',
          error: `Sensitive action "${channel}" requires explicit user confirmation`
        })
        return
      }
    }

    const parsedBody = await readJsonBody(req)
    if (!parsedBody.ok) {
      writeJson(res, parsedBody.status, { ok: false, code: 'BAD_REQUEST', error: parsedBody.error })
      return
    }
    // Authorization may have changed while the client was uploading the request.
    if (device.revokedAt !== null || !isRemoteScopeAllowed(device.scope, policy.scope)) {
      writeJson(res, 403, { ok: false, code: 'FORBIDDEN', error: 'Device permission changed' })
      return
    }
    const args = Array.isArray(parsedBody.value.args) ? parsedBody.value.args : []
    if (policy.method === 'getBoard') args[2] = { background: true }

    const rawIdemKey = req.headers['x-idempotency-key']
    const idemHeader = (Array.isArray(rawIdemKey) ? rawIdemKey[0] : rawIdemKey)?.trim() ?? ''
    const idemCacheKey = policy.idempotent && idemHeader ? `${device.deviceId}:${channel}:${idemHeader.slice(0, 128)}` : ''

    if (idemCacheKey) {
      const cached = this.idempotencyCache.get(idemCacheKey)
      if (cached && cached.expiresAt > this.now()) {
        writeJson(res, cached.statusCode, cached.body, { 'x-idempotent-replay': '1' })
        return
      }
      const inFlight = this.idempotencyInFlight.get(idemCacheKey)
      if (inFlight) {
        const outcome = await inFlight
        writeJson(res, outcome.statusCode, outcome.body, { 'x-idempotent-replay': '1' })
        return
      }
    }

    const execute = async (): Promise<{ statusCode: number; body: unknown }> => {
      try {
        const result = await this.invokeChannel(channel, args)
        if (policy.scope === 'operate' || policy.sensitive) {
          this.recordAudit({
            deviceId: device.deviceId,
            deviceName: device.deviceName,
            ip,
            action: 'rpc:ok',
            channel,
            ok: true
          })
        }
        return { statusCode: 200, body: { ok: true, result } }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'RPC handler failed'
        this.recordAudit({
          deviceId: device.deviceId,
          deviceName: device.deviceName,
          ip,
          action: 'rpc:error',
          channel,
          ok: false,
          detail: msg.slice(0, 160)
        })
        return { statusCode: 500, body: { ok: false, code: 'RPC_ERROR', error: msg } }
      }
    }

    if (idemCacheKey) {
      const promise = execute()
      this.idempotencyInFlight.set(idemCacheKey, promise)
      try {
        const outcome = await promise
        if (outcome.statusCode === 200) {
          if (this.idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES) {
            const firstKey = this.idempotencyCache.keys().next().value
            if (firstKey) this.idempotencyCache.delete(firstKey)
          }
          this.idempotencyCache.set(idemCacheKey, {
            expiresAt: this.now() + IDEMPOTENCY_TTL_MS,
            statusCode: outcome.statusCode,
            body: outcome.body
          })
        }
        writeJson(res, outcome.statusCode, outcome.body)
      } finally {
        this.idempotencyInFlight.delete(idemCacheKey)
      }
      return
    }

    const outcome = await execute()
    writeJson(res, outcome.statusCode, outcome.body)
  }
}
