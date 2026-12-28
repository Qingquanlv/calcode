import { IPC_EVENTS, IPC_REQUESTS, type IpcEventArgs, type IpcRequest } from '../../../shared/ipc'
import { getLanguagePreference, setLanguagePreference, type LanguagePreference } from '../../../shared/i18n'
import { detectRendererPlatform, type RuntimeMode } from '../../../shared/platform'
import {
  isTrustedPrivateHost,
  validateRemoteUrl,
  type RemoteUrlValidationResult
} from '../../../shared/remote-url'
import { getRemoteChannelPolicy, REMOTE_SSE_EVENT_CHANNELS } from '../../../shared/remote-whitelist'
import {
  MIN_REMOTE_PROTOCOL_VERSION,
  REMOTE_PROTOCOL_VERSION,
  type RemoteAuthIdentity,
  type RemoteHealthPayload,
  type RemotePermissionScope,
  type RemoteTestConnectionResult
} from '../../../shared/types/remote'
import type { ElectronAPI, VoiceInputEvent } from '../../../shared/types'

export const REMOTE_HOSTS_STORAGE_KEY = 'calcode.mobile.remote-hosts.v1'
export const REMOTE_ACTIVE_HOST_KEY = 'calcode.mobile.active-host.v1'
export const REMOTE_LANG_STORAGE_KEY = 'calcode.mobile.language.v1'
export const REMOTE_THEME_STORAGE_KEY = 'calcode.mobile.theme.v1'

export type MobileThemeMode = 'system' | 'light' | 'dark'

export type RemoteConnectionStatus =
  | 'unpaired'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'offline'
  | 'revoked'
  | 'protocol_mismatch'

export interface SavedRemoteHost {
  id: string
  label: string
  baseUrl: string
  deviceId: string
  token: string
  scope: RemotePermissionScope
  hostName: string
  platform: string
  createdAt: number
  lastConnectedAt: number | null
}

export interface RemoteClientSnapshot {
  status: RemoteConnectionStatus
  activeHost: SavedRemoteHost | null
  hosts: SavedRemoteHost[]
  identity: RemoteAuthIdentity | null
  lastSyncAt: number | null
  lastEventSeq: number
  lastError: string | null
  reconnectAttempt: number
  networkOnline: boolean
  isInsecureHttp: boolean
}

export interface AndroidNativeShellBridge {
  setDarkTheme?: (dark: boolean) => void
  invoke?: (channel: string, argsJson: string) => Promise<string> | string
  getSecureItem?: (key: string) => string | null
  setSecureItem?: (key: string, value: string) => boolean
  removeSecureItem?: (key: string) => boolean
  getDeviceName?: () => string
  openExternalUrl?: (url: string) => boolean
}

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

interface EventSourceLike {
  addEventListener(type: string, listener: (event: { data?: string; lastEventId?: string }) => void): void
  removeEventListener(type: string, listener: (event: { data?: string; lastEventId?: string }) => void): void
  onerror: ((err: unknown) => void) | null
  onopen: (() => void) | null
  close(): void
}

interface WebSpeechRecognitionLike {
  lang: string
  continuous: boolean
  interimResults: boolean
  onstart: (() => void) | null
  onresult: ((event: {
    results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }>
  }) => void) | null
  onerror: ((event: { error?: string }) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
}

type WebSpeechCtor = new () => WebSpeechRecognitionLike
type SubscriptionKey = keyof typeof IPC_EVENTS
type EventListener = (...args: unknown[]) => void

interface BridgeWindowLike {
  api?: ElectronAPI
  AndroidCalCodeBridge?: AndroidNativeShellBridge
  __calcodeBridgeMode?: RuntimeMode
  __calcodeRemoteController?: RemoteClientController
  __calcodeDispatchNativeEvent?: (channel: string, payloadJson: string) => void
  __calcodeHandleAndroidBack?: () => boolean
  __calcodePendingPairingLink?: string
  SpeechRecognition?: WebSpeechCtor
  webkitSpeechRecognition?: WebSpeechCtor
}

function getRuntimeWindow(): BridgeWindowLike | undefined {
  return (globalThis as unknown as { window?: BridgeWindowLike }).window
}

function getSafeStorage(override?: StorageLike): StorageLike | null {
  if (override) return override
  try {
    if (
      typeof localStorage !== 'undefined' &&
      localStorage !== null &&
      typeof localStorage.getItem === 'function' &&
      typeof localStorage.setItem === 'function' &&
      typeof localStorage.removeItem === 'function'
    ) {
      return localStorage
    }
  } catch {
    // Ignore storage access errors
  }
  return null
}

function getSecureStorage(override?: StorageLike): StorageLike | null {
  if (override) return override
  const native = getRuntimeWindow()?.AndroidCalCodeBridge
  if (native?.getSecureItem && native?.setSecureItem && native?.removeSecureItem) {
    return {
      getItem: (key) => native.getSecureItem?.(key) ?? null,
      setItem: (key, val) => {
        native.setSecureItem?.(key, val)
      },
      removeItem: (key) => {
        native.removeSecureItem?.(key)
      }
    }
  }
  return getSafeStorage()
}

export {
  isTrustedPrivateHost,
  validateRemoteUrl,
  validateRemoteUrl as validateRemoteServerUrl,
  type RemoteUrlValidationResult
}

export function normalizeRemoteBaseUrl(raw: string): string | null {
  const result = validateRemoteUrl(raw)
  return result.ok ? result.baseUrl : null
}

export interface ParsedPairingPayload {
  url?: string
  code?: string
  protocolVersion?: number
}

export function parsePairingPayload(raw: string): ParsedPairingPayload {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  if (trimmed.startsWith('calcode://') || trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    try {
      const normalized = trimmed.startsWith('calcode://')
        ? trimmed.replace(/^calcode:\/\//, 'https://calcode.local/')
        : trimmed
      const u = new URL(normalized)
      const urlParam = u.searchParams.get('url')?.trim() || undefined
      const codeParam = u.searchParams.get('code')?.trim().toUpperCase() || undefined
      const vParam = Number.parseInt(u.searchParams.get('v') ?? '', 10)
      return {
        url: urlParam ? normalizeRemoteBaseUrl(urlParam) ?? urlParam : undefined,
        code: codeParam,
        protocolVersion: Number.isFinite(vParam) ? vParam : undefined
      }
    } catch {
      // Fall through to plain code parser
    }
  }
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as { url?: unknown; code?: unknown; v?: unknown }
      return {
        url: typeof obj.url === 'string' ? normalizeRemoteBaseUrl(obj.url) ?? obj.url : undefined,
        code: typeof obj.code === 'string' ? obj.code.trim().toUpperCase() : undefined,
        protocolVersion: typeof obj.v === 'number' ? obj.v : undefined
      }
    } catch {
      return {}
    }
  }
  const cleanCode = trimmed.toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (cleanCode.length >= 4 && cleanCode.length <= 12) {
    return { code: cleanCode }
  }
  return {}
}

export function loadSavedHosts(storageOverride?: StorageLike): SavedRemoteHost[] {
  const storage = getSecureStorage(storageOverride)
  if (!storage) return []
  try {
    const raw = storage.getItem(REMOTE_HOSTS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as SavedRemoteHost[]
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (h) =>
        h &&
        typeof h.id === 'string' &&
        typeof h.baseUrl === 'string' &&
        typeof h.token === 'string' &&
        h.token.trim().length > 0 &&
        validateRemoteUrl(h.baseUrl).ok
    )
  } catch {
    return []
  }
}

export function saveHostsList(hosts: SavedRemoteHost[], storageOverride?: StorageLike): void {
  const storage = getSecureStorage(storageOverride)
  try {
    storage?.setItem(REMOTE_HOSTS_STORAGE_KEY, JSON.stringify(hosts))
  } catch {
    // Ignore quota failures
  }
}

export function getSavedActiveHostId(storageOverride?: StorageLike): string | null {
  const storage = getSafeStorage(storageOverride)
  return storage?.getItem(REMOTE_ACTIVE_HOST_KEY) ?? null
}

export function setSavedActiveHostId(hostId: string | null, storageOverride?: StorageLike): void {
  const storage = getSafeStorage(storageOverride)
  if (!storage) return
  if (hostId) storage.setItem(REMOTE_ACTIVE_HOST_KEY, hostId)
  else storage.removeItem(REMOTE_ACTIVE_HOST_KEY)
}

export function getSavedThemeMode(storageOverride?: StorageLike): MobileThemeMode {
  const raw = getSafeStorage(storageOverride)?.getItem(REMOTE_THEME_STORAGE_KEY)
  if (raw === 'light' || raw === 'dark' || raw === 'system') return raw
  return 'system'
}

export function applyThemeMode(mode: MobileThemeMode, storageOverride?: StorageLike): void {
  getSafeStorage(storageOverride)?.setItem(REMOTE_THEME_STORAGE_KEY, mode)
  if (typeof document === 'undefined') return
  const prefersDark =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  const resolved = mode === 'system' ? (prefersDark ? 'dark' : 'light') : mode
  document.documentElement.dataset.theme = resolved
  getRuntimeWindow()?.AndroidCalCodeBridge?.setDarkTheme?.(resolved === 'dark')
}

export async function probeRemoteHost(
  rawUrl: string,
  fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis)
): Promise<RemoteTestConnectionResult> {
  const validation = validateRemoteUrl(rawUrl)
  if (!validation.ok) {
    return {
      ok: false,
      targetUrl: rawUrl,
      error: validation.error
    }
  }
  const normalized = validation.baseUrl
  const startedAt = Date.now()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 8_000)
  try {
    const res = await fetchImpl(`${normalized}/api/health`, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
      },
      redirect: 'error',
      signal: controller.signal
    })
    const payload = (await res.json().catch(() => null)) as RemoteHealthPayload | null
    if (!res.ok || !payload || payload.service !== 'calcode-remote') {
      return {
        ok: false,
        targetUrl: normalized,
        error: `目标服务不是有效的 CalCode 远程服务 (HTTP ${res.status})`
      }
    }
    if (
      payload.protocolVersion < MIN_REMOTE_PROTOCOL_VERSION ||
      payload.minClientProtocolVersion > REMOTE_PROTOCOL_VERSION
    ) {
      return {
        ok: false,
        targetUrl: normalized,
        protocolVersion: payload.protocolVersion,
        error: `协议版本不兼容（桌面端 v${payload.protocolVersion}，移动端 v${REMOTE_PROTOCOL_VERSION}）`
      }
    }
    return {
      ok: true,
      targetUrl: normalized,
      latencyMs: Math.max(0, Date.now() - startedAt),
      protocolVersion: payload.protocolVersion,
      hostName: payload.hostName,
      platform: payload.platform,
      pairingActive: payload.pairingActive
    }
  } catch (err) {
    return {
      ok: false,
      targetUrl: normalized,
      error: err instanceof Error ? err.message : '无法连接到桌面端，请检查网络或电脑是否在线'
    }
  } finally {
    clearTimeout(timeout)
  }
}

export type PairingRequestResult =
  | {
      ok: true
      status: 'approved'
      deviceId: string
      token: string
      identity: RemoteAuthIdentity
    }
  | {
      ok: true
      status: 'pending'
      requestId: string
      pollSecret: string
      expiresAt: number
    }
  | {
      ok: false
      code?: string
      error: string
    }

export async function submitPairingRequest(input: {
  baseUrl: string
  code: string
  deviceName: string
  devicePlatform?: string
  fetchImpl?: typeof fetch
}): Promise<PairingRequestResult> {
  const validation = validateRemoteUrl(input.baseUrl)
  if (!validation.ok) return { ok: false, error: validation.error }
  const normalized = validation.baseUrl
  const fetchFn = input.fetchImpl ?? globalThis.fetch.bind(globalThis)
  try {
    const res = await fetchFn(`${normalized}/api/pair/request`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
      },
      redirect: 'error',
      body: JSON.stringify({
        code: input.code.trim(),
        deviceName: input.deviceName.trim() || 'Android Device',
        devicePlatform: input.devicePlatform ?? 'android'
      })
    })
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!res.ok || !data || data.ok !== true) {
      return {
        ok: false,
        code: typeof data?.code === 'string' ? data.code : undefined,
        error: typeof data?.error === 'string' ? data.error : `配对失败 (HTTP ${res.status})`
      }
    }
    if (data.status === 'approved' && typeof data.token === 'string' && data.identity) {
      return {
        ok: true,
        status: 'approved',
        deviceId: String(data.deviceId ?? ''),
        token: data.token,
        identity: data.identity as RemoteAuthIdentity
      }
    }
    return {
      ok: true,
      status: 'pending',
      requestId: String(data.requestId ?? ''),
      pollSecret: String(data.pollSecret ?? ''),
      expiresAt: Number(data.expiresAt ?? Date.now() + 180_000)
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : '网络异常，无法发起配对'
    }
  }
}

export async function pollPairingRequest(input: {
  baseUrl: string
  requestId: string
  pollSecret: string
  fetchImpl?: typeof fetch
}): Promise<
  | { ok: true; status: 'pending' | 'rejected' | 'expired' }
  | { ok: true; status: 'approved'; deviceId: string; token: string; identity: RemoteAuthIdentity }
  | { ok: false; error: string }
> {
  const validation = validateRemoteUrl(input.baseUrl)
  if (!validation.ok) return { ok: false, error: validation.error }
  const normalized = validation.baseUrl
  const fetchFn = input.fetchImpl ?? globalThis.fetch.bind(globalThis)
  try {
    const res = await fetchFn(`${normalized}/api/pair/poll`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
      },
      redirect: 'error',
      body: JSON.stringify({
        requestId: input.requestId,
        pollSecret: input.pollSecret
      })
    })
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!res.ok || !data || data.ok !== true) {
      return { ok: false, error: typeof data?.error === 'string' ? data.error : '查询配对状态失败' }
    }
    if (data.status === 'approved' && typeof data.token === 'string' && data.identity) {
      return {
        ok: true,
        status: 'approved',
        deviceId: String(data.deviceId ?? ''),
        token: data.token,
        identity: data.identity as RemoteAuthIdentity
      }
    }
    const status = data.status === 'rejected' || data.status === 'expired' ? data.status : 'pending'
    return { ok: true, status }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : '轮询配对失败' }
  }
}

export interface RemoteClientControllerOptions {
  storage?: StorageLike
  secureStorage?: StorageLike
  fetchImpl?: typeof fetch
  createEventSource?: (url: string) => EventSourceLike
  speechRecognitionCtor?: WebSpeechCtor | null
  confirmSensitiveAction?: (channel: string, args: unknown[]) => Promise<boolean> | boolean
}

export class RemoteClientError extends Error {
  readonly status: number
  readonly code: string
  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'RemoteClientError'
    this.status = status
    this.code = code
  }
}

function createEventHub() {
  const listenersByChannel = new Map<string, Set<EventListener>>()
  return {
    add(channel: string, listener: EventListener): () => void {
      let set = listenersByChannel.get(channel)
      if (!set) {
        set = new Set()
        listenersByChannel.set(channel, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
        if (set && set.size === 0) listenersByChannel.delete(channel)
      }
    },
    emit(channel: string, args: unknown[]): void {
      const set = listenersByChannel.get(channel)
      if (!set) return
      for (const listener of [...set]) {
        try {
          listener(...args)
        } catch {
          // Isolate listener errors
        }
      }
    }
  }
}

function randomKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `idem_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Manages authenticated remote connection state, multi-host profiles,
 * SSE real-time subscriptions with Last-Event-ID compensation,
 * network-switch reconnection, idempotency, and sensitive-action confirmation.
 */
export class RemoteClientController {
  private readonly storage?: StorageLike
  private readonly secureStorage?: StorageLike
  private readonly fetchImpl: typeof fetch
  private readonly createEventSourceImpl?: (url: string) => EventSourceLike
  private readonly speechCtorOverride?: WebSpeechCtor | null
  private confirmHandler?: (channel: string, args: unknown[]) => Promise<boolean> | boolean

  private readonly hub = createEventHub()
  private readonly stateListeners = new Set<() => void>()
  private readonly resyncListeners = new Set<() => void>()

  private hosts: SavedRemoteHost[] = []
  private activeHostId: string | null = null
  private status: RemoteConnectionStatus = 'unpaired'
  private identity: RemoteAuthIdentity | null = null
  private lastSyncAt: number | null = null
  private lastEventSeq = 0
  private lastError: string | null = null
  private reconnectAttempt = 0
  private networkOnline = typeof navigator === 'undefined' ? true : navigator.onLine !== false

  private eventSource: EventSourceLike | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private activeSpeech: WebSpeechRecognitionLike | null = null
  private recentIdemKeys = new Map<string, { key: string; expiresAt: number }>()
  private preConfirmedChannels = new Set<string>()
  private snapshotCache: RemoteClientSnapshot | null = null
  private disposed = false

  readonly api: Required<ElectronAPI>

  constructor(options: RemoteClientControllerOptions = {}) {
    this.storage = options.storage
    this.secureStorage = options.secureStorage ?? options.storage
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis)
    this.createEventSourceImpl = options.createEventSource
    this.speechCtorOverride = options.speechRecognitionCtor
    this.confirmHandler = options.confirmSensitiveAction

    this.hosts = loadSavedHosts(this.secureStorage)
    const savedActive = getSavedActiveHostId(this.storage)
    this.activeHostId =
      (savedActive && this.hosts.some((h) => h.id === savedActive) ? savedActive : this.hosts[0]?.id) ??
      null
    this.status = this.activeHostId ? 'connecting' : 'unpaired'

    this.api = this.buildElectronApi()
    this.installWindowLifecycleListeners()
  }

  setConfirmSensitiveHandler(
    handler: ((channel: string, args: unknown[]) => Promise<boolean> | boolean) | undefined
  ): void {
    this.confirmHandler = handler
  }

  /**
   * Marks the next call to a sensitive channel as explicitly confirmed by the user in a custom UI modal.
   */
  async runWithConfirmation<T>(channel: string, fn: () => Promise<T>): Promise<T> {
    this.preConfirmedChannels.add(channel)
    try {
      return await fn()
    } finally {
      this.preConfirmedChannels.delete(channel)
    }
  }

  getActiveHost(): SavedRemoteHost | null {
    if (!this.activeHostId) return null
    return this.hosts.find((h) => h.id === this.activeHostId) ?? null
  }

  getSnapshot = (): RemoteClientSnapshot => {
    if (!this.snapshotCache) {
      const activeHost = this.getActiveHost()
      const activeUrlCheck = activeHost ? validateRemoteUrl(activeHost.baseUrl) : null
      this.snapshotCache = {
        status: this.status,
        activeHost,
        hosts: [...this.hosts],
        identity: this.identity,
        lastSyncAt: this.lastSyncAt,
        lastEventSeq: this.lastEventSeq,
        lastError: this.lastError,
        reconnectAttempt: this.reconnectAttempt,
        networkOnline: this.networkOnline,
        isInsecureHttp: activeUrlCheck?.ok ? activeUrlCheck.isInsecureHttp : false
      }
    }
    return this.snapshotCache
  }

  subscribe = (listener: () => void): (() => void) => {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  onResyncRequired = (listener: () => void): (() => void) => {
    this.resyncListeners.add(listener)
    return () => {
      this.resyncListeners.delete(listener)
    }
  }

  onDeepLink = (listener: (url: string) => void): (() => void) => {
    return this.hub.add('android:deep-link', (raw) => {
      if (typeof raw === 'string' && raw.trim()) {
        listener(raw.trim())
      }
    })
  }

  private notifyStateChanged(): void {
    this.snapshotCache = null
    for (const listener of [...this.stateListeners]) {
      try {
        listener()
      } catch {
        // Ignore subscriber error
      }
    }
  }

  private notifyResync(): void {
    for (const listener of [...this.resyncListeners]) {
      try {
        listener()
      } catch {
        // Ignore subscriber error
      }
    }
  }

  private installWindowLifecycleListeners(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
    window.addEventListener('online', this.handleNetworkOnline)
    window.addEventListener('offline', this.handleNetworkOffline)
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange)
    }
    const win = getRuntimeWindow()
    if (win) {
      win.__calcodeDispatchNativeEvent = (channel: string, payloadJson: string) => {
        try {
          const parsed: unknown = payloadJson ? JSON.parse(payloadJson) : []
          this.hub.emit(channel, Array.isArray(parsed) ? parsed : [parsed])
        } catch {
          // Ignore malformed native event
        }
      }
    }
  }

  private handleNetworkOnline = (): void => {
    this.networkOnline = true
    if (this.getActiveHost() && this.status !== 'revoked' && this.status !== 'protocol_mismatch') {
      this.reconnectAttempt = 0
      void this.connectActiveHost({ isReconnect: true })
    } else {
      this.notifyStateChanged()
    }
  }

  private handleNetworkOffline = (): void => {
    this.networkOnline = false
    this.closeSse()
    if (this.getActiveHost()) {
      this.status = 'offline'
      this.lastError = '当前设备已断开网络连接'
    }
    this.notifyStateChanged()
  }

  private handleVisibilityChange = (): void => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return
    if (this.getActiveHost() && (this.status === 'offline' || this.status === 'reconnecting' || !this.eventSource)) {
      void this.connectActiveHost({ isReconnect: true })
    }
  }

  async addOrSelectHost(input: {
    baseUrl: string
    label?: string
    deviceId: string
    token: string
    identity: RemoteAuthIdentity
  }): Promise<SavedRemoteHost> {
    const validation = validateRemoteUrl(input.baseUrl)
    if (!validation.ok) throw new Error(validation.error)
    const normalized = validation.baseUrl
    const now = Date.now()
    const existing = this.hosts.find((h) => h.baseUrl === normalized)
    const nextHost: SavedRemoteHost = {
      id: existing?.id ?? `host_${randomKey().slice(0, 10)}`,
      label: input.label?.trim() || input.identity.hostName || new URL(normalized).host,
      baseUrl: normalized,
      deviceId: input.deviceId,
      token: input.token,
      scope: input.identity.scope,
      hostName: input.identity.hostName,
      platform: input.identity.platform,
      createdAt: existing?.createdAt ?? now,
      lastConnectedAt: now
    }
    this.hosts = [nextHost, ...this.hosts.filter((h) => h.id !== nextHost.id)]
    this.activeHostId = nextHost.id
    saveHostsList(this.hosts, this.secureStorage)
    setSavedActiveHostId(this.activeHostId, this.storage)
    this.identity = input.identity
    this.lastEventSeq = 0
    this.lastError = null
    this.reconnectAttempt = 0
    await this.connectActiveHost({ isReconnect: false })
    return nextHost
  }

  async switchHost(hostId: string): Promise<void> {
    if (!this.hosts.some((h) => h.id === hostId)) return
    this.closeSse()
    this.activeHostId = hostId
    setSavedActiveHostId(hostId, this.storage)
    this.identity = null
    this.lastEventSeq = 0
    this.lastError = null
    this.reconnectAttempt = 0
    await this.connectActiveHost({ isReconnect: false })
  }

  updateHostLabelOrUrl(hostId: string, patch: { label?: string; baseUrl?: string }): void {
    const idx = this.hosts.findIndex((h) => h.id === hostId)
    if (idx < 0) return
    const target = this.hosts[idx]
    let nextUrl = target.baseUrl
    if (patch.baseUrl !== undefined) {
      const validation = validateRemoteUrl(patch.baseUrl)
      if (!validation.ok) {
        throw new Error(validation.error)
      }
      nextUrl = validation.baseUrl
    }
    this.hosts[idx] = {
      ...target,
      label: patch.label !== undefined ? patch.label.trim() || target.label : target.label,
      baseUrl: nextUrl
    }
    saveHostsList(this.hosts, this.secureStorage)
    this.notifyStateChanged()
    if (hostId === this.activeHostId && patch.baseUrl !== undefined) {
      void this.connectActiveHost({ isReconnect: true })
    }
  }

  async unbindHost(hostId: string): Promise<void> {
    const target = this.hosts.find((h) => h.id === hostId)
    if (target) {
      // Best-effort remote logout so desktop marks the device revoked
      try {
        await this.fetchImpl(`${target.baseUrl}/api/auth/logout`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${target.token}`,
            'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
          },
          redirect: 'error'
        })
      } catch {
        // Offline unbind still clears local credentials
      }
    }
    this.hosts = this.hosts.filter((h) => h.id !== hostId)
    saveHostsList(this.hosts, this.secureStorage)

    if (this.activeHostId === hostId) {
      this.closeSse()
      this.activeHostId = this.hosts[0]?.id ?? null
      setSavedActiveHostId(this.activeHostId, this.storage)
      this.identity = null
      this.lastEventSeq = 0
      if (this.activeHostId) {
        await this.connectActiveHost({ isReconnect: false })
      } else {
        this.status = 'unpaired'
        this.lastError = null
        this.notifyStateChanged()
      }
    } else {
      this.notifyStateChanged()
    }
  }

  async connectActiveHost(opts?: { isReconnect?: boolean }): Promise<boolean> {
    if (this.disposed) return false
    const host = this.getActiveHost()
    if (!host) {
      this.status = 'unpaired'
      this.notifyStateChanged()
      return false
    }

    this.clearReconnectTimer()
    this.status = opts?.isReconnect ? 'reconnecting' : 'connecting'
    this.notifyStateChanged()

    try {
      const res = await this.fetchImpl(`${host.baseUrl}/api/auth/me`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${host.token}`,
          'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
        },
        redirect: 'error'
      })
      const payload = (await res.json().catch(() => null)) as
        | { ok?: boolean; code?: string; error?: string; identity?: RemoteAuthIdentity }
        | null

      if (res.status === 401) {
        this.closeSse()
        this.status = 'revoked'
        this.lastError =
          payload?.code === 'DEVICE_REVOKED'
            ? '当前设备授权已在电脑端撤销，请重新配对。'
            : payload?.error || '认证已失效，请重新配对。'
        this.notifyStateChanged()
        return false
      }
      if (res.status === 426) {
        this.closeSse()
        this.status = 'protocol_mismatch'
        this.lastError = payload?.error || '客户端与桌面端协议版本不兼容，请更新应用。'
        this.notifyStateChanged()
        return false
      }
      if (!res.ok || !payload?.ok || !payload.identity) {
        throw new Error(payload?.error || `连接桌面端失败 (HTTP ${res.status})`)
      }

      this.identity = payload.identity
      this.status = 'connected'
      this.lastSyncAt = Date.now()
      this.lastError = null
      this.reconnectAttempt = 0
      host.scope = payload.identity.scope
      host.hostName = payload.identity.hostName
      host.platform = payload.identity.platform
      host.lastConnectedAt = this.lastSyncAt
      saveHostsList(this.hosts, this.secureStorage)
      this.notifyStateChanged()

      await this.openSseStream(host)
      if (opts?.isReconnect) {
        this.notifyResync()
      }
      return true
    } catch (err) {
      this.closeSse()
      this.status = 'offline'
      this.lastError = err instanceof Error ? err.message : '桌面端当前离线或网络不可达'
      this.notifyStateChanged()
      this.scheduleReconnect()
      return false
    }
  }

  private async openSseStream(host: SavedRemoteHost): Promise<void> {
    this.closeSse()
    const factory =
      this.createEventSourceImpl ??
      (typeof EventSource !== 'undefined'
        ? (url: string) => new EventSource(url) as unknown as EventSourceLike
        : null)
    if (!factory) return

    // Request short-lived single-use SSE ticket so long-lived Bearer token never hits URL logs
    let ticket = ''
    try {
      const ticketRes = await this.fetchImpl(`${host.baseUrl}/api/events/ticket`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${host.token}`,
          'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
        },
        redirect: 'error'
      })
      const ticketJson = (await ticketRes.json().catch(() => null)) as { ok?: boolean; ticket?: string } | null
      if (ticketRes.ok && ticketJson?.ok && ticketJson.ticket) {
        ticket = ticketJson.ticket
      } else if (ticketRes.status === 401) {
        this.status = 'revoked'
        this.lastError = '设备凭证已撤销，请重新配对。'
        this.notifyStateChanged()
        return
      }
    } catch {
      this.scheduleReconnect()
      return
    }

    if (!ticket) {
      this.scheduleReconnect()
      return
    }

    const streamUrl = new URL(`${host.baseUrl}/api/events`)
    streamUrl.searchParams.set('ticket', ticket)
    if (this.lastEventSeq > 0) {
      streamUrl.searchParams.set('lastEventId', String(this.lastEventSeq))
    }

    const source = factory(streamUrl.toString())
    source.onopen = () => {
      if (this.status !== 'connected') {
        this.status = 'connected'
        this.lastError = null
        this.reconnectAttempt = 0
        this.notifyStateChanged()
      }
    }
    source.addEventListener('calcode:connected', (evt) => {
      try {
        const data = evt.data ? (JSON.parse(evt.data) as { seq?: number }) : null
        if (typeof data?.seq === 'number' && data.seq > this.lastEventSeq) {
          this.lastEventSeq = data.seq
        }
      } catch {
        // Ignore
      }
      this.lastSyncAt = Date.now()
      this.notifyStateChanged()
    })
    source.addEventListener('calcode:resync', () => {
      this.notifyResync()
    })
    source.addEventListener('calcode:revoked', () => {
      this.closeSse()
      this.status = 'revoked'
      this.lastError = '该设备授权已在桌面端撤销，请重新配对。'
      this.notifyStateChanged()
    })

    for (const channel of REMOTE_SSE_EVENT_CHANNELS) {
      source.addEventListener(channel, (evt) => {
        if (evt.lastEventId) {
          const seq = Number.parseInt(evt.lastEventId, 10)
          if (Number.isFinite(seq) && seq > this.lastEventSeq) {
            this.lastEventSeq = seq
          }
        }
        this.lastSyncAt = Date.now()
        try {
          const parsed: unknown = evt.data ? JSON.parse(evt.data) : []
          this.hub.emit(channel, Array.isArray(parsed) ? parsed : [parsed])
        } catch {
          // Ignore malformed event data
        }
      })
    }

    source.onerror = () => {
      this.closeSse()
      if (this.status === 'revoked' || this.status === 'protocol_mismatch' || this.status === 'unpaired') {
        return
      }
      this.status = this.networkOnline ? 'reconnecting' : 'offline'
      this.lastError = this.networkOnline ? '实时连接中断，正在自动重连并补偿消息...' : '网络已断开'
      this.notifyStateChanged()
      this.scheduleReconnect()
    }

    this.eventSource = source
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer || !this.getActiveHost()) return
    if (this.status === 'revoked' || this.status === 'protocol_mismatch') return
    const attempt = ++this.reconnectAttempt
    const baseDelay = Math.min(15_000, 1_000 * Math.pow(2, Math.min(attempt - 1, 4)))
    const jitter = Math.round(Math.random() * 400)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.disposed && this.getActiveHost()) {
        void this.connectActiveHost({ isReconnect: true })
      }
    }, baseDelay + jitter)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private closeSse(): void {
    if (this.eventSource) {
      try {
        this.eventSource.close()
      } catch {
        // Ignore close errors
      }
      this.eventSource = null
    }
  }

  dispose(): void {
    this.disposed = true
    this.clearReconnectTimer()
    this.closeSse()
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', this.handleNetworkOnline)
      window.removeEventListener('offline', this.handleNetworkOffline)
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this.handleVisibilityChange)
    }
  }

  private resolveIdempotencyKey(channel: string, args: unknown[]): string {
    const now = Date.now()
    for (const [k, v] of this.recentIdemKeys) {
      if (v.expiresAt <= now) this.recentIdemKeys.delete(k)
    }
    const signature = `${channel}:${JSON.stringify(args)}`
    const existing = this.recentIdemKeys.get(signature)
    if (existing && existing.expiresAt > now) {
      return existing.key
    }
    const key = randomKey()
    // 4-second deduplication window prevents accidental double-tap duplicates while allowing intentional repeats later
    this.recentIdemKeys.set(signature, { key, expiresAt: now + 4_000 })
    return key
  }

  async invokeRpc<T = unknown>(
    channel: string,
    args: unknown[],
    options?: { confirmed?: boolean; idempotencyKey?: string }
  ): Promise<T> {
    const host = this.getActiveHost()
    if (!host) {
      throw new RemoteClientError('尚未连接桌面端电脑，请先完成配对。', 401, 'UNPAIRED')
    }
    const policy = getRemoteChannelPolicy(channel)
    if (!policy) {
      throw new RemoteClientError(`远程客户端不支持调用桌面内部接口：${channel}`, 403, 'CHANNEL_NOT_ALLOWED')
    }

    let confirmed = Boolean(options?.confirmed || this.preConfirmedChannels.has(channel))
    if (policy.sensitive && !confirmed) {
      if (this.confirmHandler) {
        confirmed = await this.confirmHandler(channel, args)
      } else if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        confirmed = window.confirm(`确认执行敏感操作 (${channel})？`)
      }
      if (!confirmed) {
        throw new RemoteClientError('已取消敏感操作', 428, 'USER_CANCELLED')
      }
    }

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${host.token}`,
      'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
    }
    if (confirmed) {
      headers['x-calcode-confirm'] = 'confirmed'
    }
    if (policy.idempotent || options?.idempotencyKey) {
      headers['x-idempotency-key'] = options?.idempotencyKey ?? this.resolveIdempotencyKey(channel, args)
    }

    let response: Response
    try {
      response = await this.fetchImpl(`${host.baseUrl}/api/rpc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers,
        redirect: 'error',
        body: JSON.stringify({ args })
      })
    } catch (err) {
      this.status = 'offline'
      this.lastError = '桌面端离线或网络异常，请检查电脑是否保持运行。'
      this.notifyStateChanged()
      this.scheduleReconnect()
      throw new RemoteClientError(
        err instanceof Error ? err.message : '桌面端不可达',
        0,
        'NETWORK_ERROR'
      )
    }

    const payload = (await response.json().catch(() => null)) as
      | { ok?: boolean; result?: T; error?: string; code?: string }
      | null

    if (response.status === 401) {
      this.closeSse()
      this.status = 'revoked'
      this.lastError =
        payload?.code === 'DEVICE_REVOKED'
          ? '设备凭证已在电脑端撤销，请重新配对。'
          : payload?.error || '认证失效，请重新配对。'
      this.notifyStateChanged()
      throw new RemoteClientError(this.lastError, 401, payload?.code || 'UNAUTHORIZED')
    }
    if (response.status === 426) {
      this.status = 'protocol_mismatch'
      this.lastError = payload?.error || '协议版本不兼容'
      this.notifyStateChanged()
      throw new RemoteClientError(this.lastError, 426, 'PROTOCOL_MISMATCH')
    }
    if (!response.ok || (payload && payload.ok === false)) {
      throw new RemoteClientError(
        payload?.error || `远程请求失败 (HTTP ${response.status})`,
        response.status,
        payload?.code || 'RPC_FAILED'
      )
    }

    if (this.status !== 'connected') {
      this.status = 'connected'
      this.lastError = null
      this.notifyStateChanged()
    }
    this.lastSyncAt = Date.now()
    return payload?.result as T
  }

  private resolveSpeechCtor(): WebSpeechCtor | null {
    if (this.speechCtorOverride !== undefined) return this.speechCtorOverride
    const win = getRuntimeWindow()
    return win?.SpeechRecognition ?? win?.webkitSpeechRecognition ?? null
  }

  private async startLocalVoiceInput(locale?: string): Promise<{ ok: boolean; error?: string }> {
    const native = getRuntimeWindow()?.AndroidCalCodeBridge
    if (native?.invoke) {
      try {
        const raw = await native.invoke(IPC_REQUESTS.startVoiceInput, JSON.stringify([locale]))
        const parsed = JSON.parse(raw) as { ok?: boolean; result?: { ok: boolean; error?: string }; error?: string }
        if (parsed.ok && parsed.result) return parsed.result
        if (!parsed.ok && parsed.error) return { ok: false, error: parsed.error }
      } catch {
        // Fallback to Web Speech API
      }
    }

    const SpeechCtor = this.resolveSpeechCtor()
    if (!SpeechCtor) {
      return { ok: false, error: '当前设备或浏览器不支持语音识别，请直接输入文字。' }
    }
    if (this.activeSpeech) {
      try {
        this.activeSpeech.stop()
      } catch {
        // Ignore
      }
    }
    const rec = new SpeechCtor()
    rec.lang = locale || 'zh-CN'
    rec.continuous = false
    rec.interimResults = true
    const emit = (ev: VoiceInputEvent) => this.hub.emit(IPC_EVENTS.onVoiceInputEvent, [ev])
    rec.onstart = () => emit({ type: 'ready' })
    rec.onresult = (evt) => {
      let text = ''
      let isFinal = false
      for (let i = 0; i < evt.results.length; i++) {
        text += evt.results[i]?.[0]?.transcript ?? ''
        if (evt.results[i]?.isFinal) isFinal = true
      }
      emit(isFinal ? { type: 'final', text } : { type: 'partial', text })
    }
    rec.onerror = (evt) => {
      this.activeSpeech = null
      emit({ type: 'error', error: evt.error || '语音识别失败' })
    }
    rec.onend = () => {
      this.activeSpeech = null
      emit({ type: 'stopped' })
    }
    this.activeSpeech = rec
    rec.start()
    return { ok: true }
  }

  private async stopLocalVoiceInput(): Promise<{ ok: boolean }> {
    const native = getRuntimeWindow()?.AndroidCalCodeBridge
    if (native?.invoke) {
      try {
        await native.invoke(IPC_REQUESTS.stopVoiceInput, '[]')
      } catch {
        // Ignore
      }
    }
    if (this.activeSpeech) {
      try {
        this.activeSpeech.stop()
      } catch {
        // Ignore
      }
      this.activeSpeech = null
    }
    return { ok: true }
  }

  private buildElectronApi(): Required<ElectronAPI> {
    const api: Record<string, unknown> = {}
    const systemLang =
      typeof navigator !== 'undefined' && navigator.language ? navigator.language : 'zh-CN'

    for (const [method, channel] of Object.entries(IPC_REQUESTS) as Array<[IpcRequest, string]>) {
      if (method === 'language') {
        api[method] = async (preference?: LanguagePreference) => {
          const storage = getSafeStorage(this.storage)
          if (preference) {
            setLanguagePreference(preference)
            storage?.setItem(REMOTE_LANG_STORAGE_KEY, preference)
            return { preference, system: systemLang }
          }
          const saved = storage?.getItem(REMOTE_LANG_STORAGE_KEY) as LanguagePreference | null
          return { preference: saved ?? getLanguagePreference(), system: systemLang }
        }
        continue
      }
      if (method === 'startVoiceInput') {
        api[method] = (locale?: string) => this.startLocalVoiceInput(locale)
        continue
      }
      if (method === 'stopVoiceInput') {
        api[method] = () => this.stopLocalVoiceInput()
        continue
      }
      if (method === 'openNativeApp') {
        api[method] = async (req?: { url?: string }) => {
          const url = typeof req?.url === 'string' ? req.url : ''
          if (url && /^https?:\/\//i.test(url)) {
            const native = getRuntimeWindow()?.AndroidCalCodeBridge
            if (native?.openExternalUrl?.(url)) {
              return { ok: true, copiedTitle: false, message: 'Opened external URL' }
            }
            if (typeof window !== 'undefined' && typeof window.open === 'function') {
              window.open(url, '_blank', 'noopener,noreferrer')
              return { ok: true, copiedTitle: false, message: 'Opened external URL' }
            }
          }
          return { ok: false, copiedTitle: false, message: '桌面应用唤起仅在电脑端可用' }
        }
        continue
      }
      if (method === 'guideState') {
        api[method] = async () => true
        continue
      }
      if (method === 'getSettings') {
        // Desktop settings are intentionally NOT exposed over remote whitelist.
        // Return a safe read-only stub for shared renderer components (like TaskChatPanel).
        api[method] = async () => ({
          baseUrl: '',
          model: '',
          hasApiKey: true,
          customPrompt: '',
          includedCalendars: [],
          defaultWriteCalendar: '',
          notifyOnReplyComplete: false,
          enabledAgents: {
            codex: true,
            antigravity: true,
            agy: true,
            opencode: true,
            'claude-code': true,
            'deepseek-harness': true
          },
          agentCommands: {},
          llmProviders: [],
          activeLlmProviderId: '',
          activeLlmModel: ''
        })
        continue
      }

      api[method] = (...args: unknown[]) => this.invokeRpc(channel, args)
    }

    for (const [method, channel] of Object.entries(IPC_EVENTS) as Array<[SubscriptionKey, string]>) {
      api[method] = (callback: (...args: IpcEventArgs<typeof method>) => void) =>
        this.hub.add(channel, callback as EventListener)
    }

    return api as unknown as Required<ElectronAPI>
  }
}

export function installRemoteClientBridgeIfNeeded(): {
  mode: RuntimeMode
  controller: RemoteClientController | null
} {
  const win = getRuntimeWindow()
  const detected = detectRendererPlatform()
  if (win?.api && !win.__calcodeBridgeMode) {
    return { mode: 'electron', controller: null }
  }
  if (win?.__calcodeRemoteController) {
    return { mode: detected.runtimeMode, controller: win.__calcodeRemoteController }
  }
  const controller = new RemoteClientController()
  if (win) {
    win.api = controller.api
    win.__calcodeBridgeMode = detected.runtimeMode
    win.__calcodeRemoteController = controller
  }
  applyThemeMode(getSavedThemeMode())
  if (controller.getActiveHost()) {
    void controller.connectActiveHost({ isReconnect: false })
  }
  return { mode: detected.runtimeMode, controller }
}

export function getRemoteClientController(): RemoteClientController | null {
  return getRuntimeWindow()?.__calcodeRemoteController ?? null
}
