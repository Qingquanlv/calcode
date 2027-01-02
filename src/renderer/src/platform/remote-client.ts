import { IPC_EVENTS, IPC_REQUESTS, type IpcEventArgs, type IpcRequest } from '../../../shared/ipc'
import { getLanguagePreference, setLanguagePreference, t, type LanguagePreference } from '../../../shared/i18n'
import { validateRemoteUrl } from '../../../shared/remote-url'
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
import {
  clearAndroidMonitorHostHistory,
  syncMonitorHostToAndroid
} from './decision-notifications'

export const REMOTE_HOSTS_STORAGE_KEY = 'calcode.mobile.remote-hosts.v1'
export const REMOTE_ACTIVE_HOST_KEY = 'calcode.mobile.active-host.v1'
export const REMOTE_LANG_STORAGE_KEY = 'calcode.mobile.language.v1'
export const REMOTE_THEME_STORAGE_KEY = 'calcode.mobile.theme.v1'
export const REMOTE_CHAT_PREFS_STORAGE_KEY = 'calcode.mobile.chat-prefs.v1'

const CONNECT_REQUEST_TIMEOUT_MS = 10_000

async function fetchWithLinkedTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  parentSignal: AbortSignal,
  timeoutMs = CONNECT_REQUEST_TIMEOUT_MS
): Promise<Response> {
  const timeoutController = new AbortController()
  const onParentAbort = () => timeoutController.abort()
  if (parentSignal.aborted) timeoutController.abort()
  else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs)
  try {
    return await fetchImpl(url, { ...init, signal: timeoutController.signal })
  } finally {
    clearTimeout(timer)
    parentSignal.removeEventListener('abort', onParentAbort)
  }
}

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
  isSecureStorageEncrypted?: () => boolean
  getSecureItem?: (key: string) => string | null
  setSecureItem?: (key: string, value: string) => boolean
  removeSecureItem?: (key: string) => boolean
  getDeviceName?: () => string
  openExternalUrl?: (url: string) => boolean
  getNotificationSettings?: () => string
  setNotificationEnabled?: (enabled: boolean) => string
  setBackgroundMonitorEnabled?: (enabled: boolean) => string
  requestNotificationPermissionFromJs?: () => boolean
  openAppNotificationSettings?: () => boolean
  syncMonitorHostConfig?: (hostJson: string) => boolean
  clearMonitorHostHistory?: (hostId: string) => boolean
  reportTriageSnapshot?: (hostId: string, hostLabel: string, itemsJson: string) => number
}

export function isNativeSecureStorageEncrypted(): boolean | null {
  const native = getRuntimeWindow()?.AndroidCalCodeBridge
  if (!native?.isSecureStorageEncrypted) return null
  try {
    return Boolean(native.isSecureStorageEncrypted())
  } catch {
    return false
  }
}

interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

interface EventSourceLike {
  readyState?: number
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

function androidVoiceError(reason?: string, code?: unknown, service?: unknown): string {
  const base = (() => {
    switch (reason) {
      case 'retry-system':
        return t('没听清。再点一次麦克风，用系统默认设置重试。')
      case 'no-match':
        return t('未检测到语音输入，请靠近麦克风重试')
      case 'permission':
        return t('请在系统设置中允许 CalCode 使用麦克风。')
      case 'audio':
        return t('无法打开麦克风录音，请检查音频输入设备')
      case 'busy':
        return t('语音识别正在使用中，请稍后重试。')
      case 'network':
      case 'network-timeout':
        return t('系统语音识别网络异常，请检查网络或改用输入法语音。')
      case 'server':
      case 'server-disconnected':
        return t('系统语音服务返回错误，请重试或改用输入法语音。')
      case 'client':
        return t('系统语音识别客户端异常，请重试或切换默认语音服务。')
      case 'language-unsupported':
      case 'language-unavailable':
        return t('当前系统语音服务缺少中文语音包，请下载离线语音包或改用输入法语音。')
      case 'rate-limit':
        return t('系统语音识别请求过于频繁，请稍后重试。')
      case 'unavailable':
        return t('系统语音识别不可用，请检查语音服务或使用输入法听写。')
      default:
        return t('语音识别异常中断，请重试')
    }
  })()
  const details: string[] = []
  if (typeof code === 'number' && Number.isFinite(code)) {
    details.push(`code ${code}`)
  }
  if (typeof service === 'string' && service.trim()) {
    details.push(service.trim())
  }
  return details.length > 0 ? `${base} (${details.join(' · ')})` : base
}

function getRuntimeWindow() {
  return typeof window === 'undefined' ? undefined : window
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

function normalizeRemoteBaseUrl(raw: string): string | null {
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
        error: t('目标服务不是有效的 CalCode 远程服务 (HTTP {0})', res.status)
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
        error: t('协议版本不兼容（桌面端 v{0}，移动端 v{1}）', payload.protocolVersion, REMOTE_PROTOCOL_VERSION)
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
      error: err instanceof Error ? err.message : t('无法连接到桌面端，请检查网络或电脑是否在线')
    }
  } finally {
    clearTimeout(timeout)
  }
}

type PairingInput =
  | { code: string; deviceName: string; devicePlatform: string }
  | { requestId: string; pollSecret: string }

export type PairingResult =
  | { status: 'approved'; deviceId: string; token: string; identity: RemoteAuthIdentity }
  | { status: 'pending'; requestId: string; pollSecret: string; expiresAt?: number }
  | { status: 'rejected' | 'expired' }
  | { status: 'error'; error: string }

// Both immediate approval and desktop approval return the same device credential.
export async function requestPairing(baseUrl: string, input: PairingInput): Promise<PairingResult> {
  const url = validateRemoteUrl(baseUrl)
  if (!url.ok) return { status: 'error', error: url.error }
  const polling = 'requestId' in input
  try {
    const res = await fetch(`${url.baseUrl}/api/pair/${polling ? 'poll' : 'request'}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
      },
      redirect: 'error',
      body: JSON.stringify(input)
    })
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (polling && data?.code === 'PAIRING_NOT_FOUND') return { status: 'expired' }
    if (!res.ok || data?.ok !== true) {
      return {
        status: 'error',
        error: typeof data?.error === 'string' ? data.error : t('配对失败 (HTTP {0})', res.status)
      }
    }
    if (data.status === 'approved' && typeof data.token === 'string' && data.identity) {
      return {
        status: 'approved',
        deviceId: String(data.deviceId ?? ''),
        token: data.token,
        identity: data.identity as RemoteAuthIdentity
      }
    }
    if (data.status === 'rejected' || data.status === 'expired') return { status: data.status }
    if (data.status === 'pending') {
      if (polling) return { status: 'pending', ...input }
      if (typeof data.requestId === 'string' && typeof data.pollSecret === 'string') {
        return {
          status: 'pending', requestId: data.requestId, pollSecret: data.pollSecret,
          expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : undefined
        }
      }
    }
    return { status: 'error', error: t('配对失败 (HTTP {0})', res.status) }
  } catch (err) {
    return { status: 'error', error: err instanceof Error ? err.message : t('网络异常，无法发起配对') }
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

  private connection?: AbortController
  private hostRevision = 0
  private eventSource: EventSourceLike | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private activeSpeech: WebSpeechRecognitionLike | null = null
  private recentIdemKeys = new Map<string, { key: string; expiresAt: number }>()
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
    syncMonitorHostToAndroid(this.getActiveHost())
  }

  setConfirmSensitiveHandler(
    handler: ((channel: string, args: unknown[]) => Promise<boolean> | boolean) | undefined
  ): void {
    this.confirmHandler = handler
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

  onNotificationSettingsChanged = (listener: (raw: unknown) => void): (() => void) => {
    return this.hub.add('android:notification-settings', (raw) => {
      listener(raw)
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
    window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', this.handleSystemTheme)
    window.addEventListener('online', this.handleNetworkOnline)
    window.addEventListener('offline', this.handleNetworkOffline)
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange)
    }
    window.__calcodeDispatchNativeEvent = (channel: string, payloadJson: string) => {
      try {
        const parsed: unknown = payloadJson ? JSON.parse(payloadJson) : []
        const args = Array.isArray(parsed) ? parsed : [parsed]
        if (channel === IPC_EVENTS.onVoiceInputEvent && args[0]?.type === 'error') {
          args[0] = {
            type: 'error',
            error: androidVoiceError(args[0].error, args[0].code, args[0].service)
          }
        }
        this.hub.emit(channel, args)
      } catch {
        // Ignore malformed native event
      }
    }
  }

  private handleSystemTheme = (): void => {
    if (getSavedThemeMode(this.storage) === 'system') applyThemeMode('system', this.storage)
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
    this.closeConnection()
    if (this.getActiveHost()) {
      this.status = 'offline'
      this.lastError = t('当前设备已断开网络连接')
    }
    this.notifyStateChanged()
  }

  private handleVisibilityChange = (): void => {
    if (typeof document === 'undefined' || document.visibilityState !== 'visible') return
    const streamClosed = (this.eventSource as { readyState?: number } | null)?.readyState === 2
    if (
      this.getActiveHost() &&
      (this.status === 'offline' || this.status === 'reconnecting' || !this.eventSource || streamClosed)
    ) {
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
    saveHostsList(this.hosts, this.secureStorage)
    await this.switchHost(nextHost.id)
    return nextHost
  }

  async switchHost(hostId: string | null): Promise<void> {
    if (hostId && !this.hosts.some((h) => h.id === hostId)) return
    this.hostRevision++
    this.activeHostId = hostId
    setSavedActiveHostId(hostId, this.storage)
    this.identity = null
    this.lastEventSeq = 0
    this.lastSyncAt = null
    this.lastError = null
    this.reconnectAttempt = 0
    this.recentIdemKeys.clear()
    syncMonitorHostToAndroid(this.getActiveHost())
    await this.connectActiveHost()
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
    if (hostId === this.activeHostId) {
      syncMonitorHostToAndroid(this.getActiveHost())
    }
    if (hostId === this.activeHostId && nextUrl !== target.baseUrl) {
      void this.switchHost(hostId)
    } else {
      this.notifyStateChanged()
    }
  }

  async unbindHost(hostId: string): Promise<void> {
    const target = this.hosts.find(h => h.id === hostId)
    if (!target) return
    // Local credentials and subscriptions must be removed even if logout is offline.
    this.hosts = this.hosts.filter(h => h.id !== hostId)
    saveHostsList(this.hosts, this.secureStorage)
    clearAndroidMonitorHostHistory(hostId)
    const reconnect = this.activeHostId === hostId
      ? this.switchHost(this.hosts[0]?.id ?? null)
      : this.notifyStateChanged()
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
      // Best-effort remote revocation.
    }
    await reconnect
  }

  async connectActiveHost(opts?: { isReconnect?: boolean }): Promise<boolean> {
    if (this.disposed) return false
    this.closeConnection()
    const host = this.getActiveHost()
    if (!host) {
      this.status = 'unpaired'
      this.notifyStateChanged()
      return false
    }

    this.connection = new AbortController()
    const { signal } = this.connection
    this.status = opts?.isReconnect ? 'reconnecting' : 'connecting'
    this.notifyStateChanged()

    try {
      const res = await fetchWithLinkedTimeout(
        this.fetchImpl,
        `${host.baseUrl}/api/auth/me`,
        {
          method: 'GET',
          headers: {
            authorization: `Bearer ${host.token}`,
            'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
          },
          redirect: 'error'
        },
        signal
      )
      const payload = (await res.json().catch(() => null)) as
        | { ok?: boolean; code?: string; error?: string; identity?: RemoteAuthIdentity }
        | null

      if (signal.aborted) return false
      if (res.status === 401) {
        this.closeConnection()
        this.status = 'revoked'
        this.lastError =
          payload?.code === 'DEVICE_REVOKED'
            ? t('设备授权已撤销，请重新配对')
            : payload?.error || t('认证失效，请重新配对。')
        this.notifyStateChanged()
        return false
      }
      if (res.status === 426) {
        this.closeConnection()
        this.status = 'protocol_mismatch'
        this.lastError = payload?.error || t('客户端与桌面端协议版本不兼容，请更新应用。')
        this.notifyStateChanged()
        return false
      }
      if (!res.ok || !payload?.ok || !payload.identity) {
        throw new Error(payload?.error || t('连接桌面端失败 (HTTP {0})', res.status))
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

      await this.openSseStream(host, signal)
      if (signal.aborted) return false
      if (opts?.isReconnect) {
        this.notifyResync()
      }
      return true
    } catch (err) {
      if (signal.aborted) return false
      this.closeConnection()
      this.status = 'offline'
      this.lastError = err instanceof Error ? err.message : t('桌面端当前离线或网络不可达')
      this.notifyStateChanged()
      this.scheduleReconnect()
      return false
    }
  }

  private async openSseStream(host: SavedRemoteHost, signal: AbortSignal): Promise<void> {
    const factory =
      this.createEventSourceImpl ??
      (typeof EventSource !== 'undefined'
        ? (url: string) => new EventSource(url) as unknown as EventSourceLike
        : null)
    if (!factory) return

    // Request short-lived single-use SSE ticket so long-lived Bearer token never hits URL logs
    let ticket = ''
    try {
      const ticketRes = await fetchWithLinkedTimeout(
        this.fetchImpl,
        `${host.baseUrl}/api/events/ticket`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${host.token}`,
            'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
          },
          redirect: 'error'
        },
        signal
      )
      const ticketJson = (await ticketRes.json().catch(() => null)) as { ok?: boolean; ticket?: string } | null
      if (signal.aborted) return
      if (ticketRes.ok && ticketJson?.ok && ticketJson.ticket) {
        ticket = ticketJson.ticket
      } else if (ticketRes.status === 401) {
        this.closeConnection()
        this.status = 'revoked'
        this.lastError = t('设备授权已撤销，请重新配对')
        this.notifyStateChanged()
        return
      }
    } catch {
      if (signal.aborted) return
    }

    if (!ticket) {
      this.status = this.networkOnline ? 'reconnecting' : 'offline'
      this.lastError = this.networkOnline ? t('实时连接中断，正在自动重连并补偿消息...') : t('网络已断开')
      this.notifyStateChanged()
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
      if (signal.aborted) return
      if (this.status !== 'connected') {
        this.status = 'connected'
        this.lastError = null
        this.reconnectAttempt = 0
        this.notifyStateChanged()
      }
    }
    source.addEventListener('calcode:connected', (evt) => {
      if (signal.aborted) return
      try {
        const data = evt.data ? (JSON.parse(evt.data) as { seq?: number }) : null
        if (typeof data?.seq === 'number') {
          this.lastEventSeq = data.seq
        }
      } catch {
        // Ignore
      }
      this.lastSyncAt = Date.now()
      this.notifyStateChanged()
    })
    source.addEventListener('calcode:resync', () => {
      if (signal.aborted) return
      this.notifyResync()
    })
    source.addEventListener('calcode:revoked', () => {
      if (signal.aborted) return
      this.closeConnection()
      this.status = 'revoked'
      this.lastError = t('设备授权已撤销，请重新配对')
      this.notifyStateChanged()
    })

    for (const channel of REMOTE_SSE_EVENT_CHANNELS) {
      source.addEventListener(channel, (evt) => {
        if (signal.aborted) return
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
      if (signal.aborted) return
      this.closeConnection()
      if (this.status === 'revoked' || this.status === 'protocol_mismatch' || this.status === 'unpaired') {
        return
      }
      this.status = this.networkOnline ? 'reconnecting' : 'offline'
      this.lastError = this.networkOnline ? t('实时连接中断，正在自动重连并补偿消息...') : t('网络已断开')
      this.notifyStateChanged()
      this.scheduleReconnect()
    }

    this.eventSource = source
  }

  private scheduleReconnect(): void {
    if (this.disposed || !this.networkOnline || this.reconnectTimer || !this.getActiveHost()) return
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

  private closeConnection(): void {
    this.clearReconnectTimer()
    this.connection?.abort()
    this.connection = undefined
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
    this.closeConnection()
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.matchMedia?.('(prefers-color-scheme: dark)').removeEventListener?.('change', this.handleSystemTheme)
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

  private async invokeRpc(channel: string, args: unknown[], retryHistory = true): Promise<unknown> {
    const host = this.getActiveHost()
    if (!host) {
      throw new RemoteClientError(t('尚未连接桌面端电脑，请先完成配对。'), 401, 'UNPAIRED')
    }
    const policy = getRemoteChannelPolicy(channel)
    if (!policy) {
      throw new RemoteClientError(t('远程客户端不支持调用桌面内部接口：{0}', channel), 403, 'CHANNEL_NOT_ALLOWED')
    }

    // RPCs may outlive a stream reconnect, but never a change of desktop or credentials.
    const revision = this.hostRevision
    const assertCurrent = () => {
      if (this.disposed || this.hostRevision !== revision) {
        throw new RemoteClientError(t('连接或任务状态已变化，操作已取消'), 0, 'HOST_CHANGED')
      }
    }
    if (policy.sensitive) {
      let confirmed = false
      if (this.confirmHandler) {
        confirmed = await this.confirmHandler(channel, args)
      } else if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
        confirmed = window.confirm(t('确认执行此敏感操作？'))
      }
      if (!confirmed) {
        throw new RemoteClientError(t('已取消敏感操作'), 428, 'USER_CANCELLED')
      }
    }

    assertCurrent()
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      authorization: `Bearer ${host.token}`,
      'x-calcode-protocol': String(REMOTE_PROTOCOL_VERSION)
    }
    if (policy.sensitive) headers['x-calcode-confirm'] = 'confirmed'
    if (policy.idempotent) {
      headers['x-idempotency-key'] = this.resolveIdempotencyKey(channel, args)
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
      assertCurrent()
      this.status = 'offline'
      this.lastError = t('桌面端离线或网络异常，请检查电脑是否保持运行。')
      this.notifyStateChanged()
      this.scheduleReconnect()
      throw new RemoteClientError(
        err instanceof Error ? err.message : t('桌面端不可达'),
        0,
        'NETWORK_ERROR'
      )
    }

    const payload = (await response.json().catch(() => null)) as
      | { ok?: boolean; result?: unknown; error?: string; code?: string }
      | null

    assertCurrent()
    if (response.status === 401) {
      this.closeConnection()
      this.status = 'revoked'
      this.lastError =
        payload?.code === 'DEVICE_REVOKED'
          ? t('设备授权已撤销，请重新配对')
          : payload?.error || t('认证失效，请重新配对。')
      this.notifyStateChanged()
      throw new RemoteClientError(this.lastError, 401, payload?.code || 'UNAUTHORIZED')
    }
    if (response.status === 426) {
      this.closeConnection()
      this.status = 'protocol_mismatch'
      this.lastError = payload?.error || t('协议版本不兼容')
      this.notifyStateChanged()
      throw new RemoteClientError(this.lastError, 426, 'PROTOCOL_MISMATCH')
    }
    if (retryHistory && channel === IPC_REQUESTS.getTaskChatHistory &&
        response.status === 429 && payload?.code === 'RATE_LIMITED') {
      // The desktop's per-device window is one minute. Never replay a send.
      const seconds = Number(response.headers.get('retry-after'))
      if (Number.isInteger(seconds) && seconds > 0 && seconds <= 60) {
        await new Promise(resolve => setTimeout(resolve, seconds * 1000))
        assertCurrent()
        return this.invokeRpc(channel, args, false)
      }
    }
    if (!response.ok || payload?.ok !== true) {
      throw new RemoteClientError(
        payload?.error || t('远程请求失败 (HTTP {0})', response.status),
        response.status,
        payload?.code || 'RPC_FAILED'
      )
    }

    this.lastSyncAt = Date.now()
    return payload?.result
  }

  private resolveSpeechCtor(): WebSpeechCtor | null {
    if (this.speechCtorOverride !== undefined) return this.speechCtorOverride
    const win = getRuntimeWindow() as {
      SpeechRecognition?: WebSpeechCtor
      webkitSpeechRecognition?: WebSpeechCtor
    } | undefined
    return win?.SpeechRecognition ?? win?.webkitSpeechRecognition ?? null
  }

  private async startLocalVoiceInput(
    locale?: string,
    options?: { continuous?: boolean }
  ): Promise<{ ok: boolean; error?: string }> {
    const continuous = Boolean(options?.continuous)
    const native = getRuntimeWindow()?.AndroidCalCodeBridge
    if (native?.invoke) {
      try {
        const argsPayload = continuous ? [locale, { continuous: true }] : [locale]
        const raw = await native.invoke(IPC_REQUESTS.startVoiceInput, JSON.stringify(argsPayload))
        const parsed = JSON.parse(raw) as { ok?: boolean; result?: { ok: boolean; error?: string }; error?: string }
        if (parsed.ok && parsed.result) return parsed.result
        if (!parsed.ok && parsed.error) return { ok: false, error: parsed.error }
      } catch {
        // Fallback to Web Speech API
      }
    }

    const SpeechCtor = this.resolveSpeechCtor()
    if (!SpeechCtor) {
      return { ok: false, error: t('当前设备或浏览器不支持语音识别，请直接输入文字。') }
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
    rec.continuous = continuous
    rec.interimResults = true
    const emit = (ev: VoiceInputEvent) => this.hub.emit(IPC_EVENTS.onVoiceInputEvent, [ev])
    let committedLen = 0
    rec.onstart = () => emit({ type: 'ready' })
    rec.onresult = (evt) => {
      if (continuous) {
        let interim = ''
        let newlyFinal = ''
        for (let i = committedLen; i < evt.results.length; i++) {
          const item = evt.results[i]
          const chunk = item?.[0]?.transcript ?? ''
          if (item?.isFinal) {
            newlyFinal += chunk
            committedLen = i + 1
          } else {
            interim += chunk
          }
        }
        if (newlyFinal.trim()) {
          emit({ type: 'commit', text: newlyFinal })
        }
        if (interim.trim()) {
          emit({ type: 'partial', text: interim })
        }
        return
      }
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
      emit({ type: 'error', error: evt.error || t('语音识别失败') })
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
        api[method] = (locale?: string, options?: { continuous?: boolean }) =>
          this.startLocalVoiceInput(locale, options)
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
          return { ok: false, copiedTitle: false, message: t('桌面应用唤起仅在电脑端可用') }
        }
        continue
      }
      if (method === 'guideState') {
        api[method] = async () => true
        continue
      }
      if (method === 'getSettings' || method === 'saveSettings') {
        // Desktop settings are intentionally NOT exposed over remote whitelist.
        // Persist only non-secret mobile Main Chat model/effort choices locally.
        const buildStubSettings = (patch?: {
          activeLlmProviderId?: string
          activeLlmModel?: string
          activeLlmEffort?: string
        }) => {
          const storage = getSafeStorage(this.storage)
          let saved: { activeLlmProviderId?: string; activeLlmModel?: string; activeLlmEffort?: string } = {}
          try {
            const raw = storage?.getItem(REMOTE_CHAT_PREFS_STORAGE_KEY)
            if (raw) {
              const parsed = JSON.parse(raw) as unknown
              if (parsed && typeof parsed === 'object') saved = parsed as typeof saved
            }
          } catch {
            // Ignore malformed local chat prefs
          }
          if (patch) {
            const nextPrefs = {
              ...(typeof patch.activeLlmProviderId === 'string'
                ? { activeLlmProviderId: patch.activeLlmProviderId }
                : saved.activeLlmProviderId !== undefined
                  ? { activeLlmProviderId: saved.activeLlmProviderId }
                  : {}),
              ...(typeof patch.activeLlmModel === 'string'
                ? { activeLlmModel: patch.activeLlmModel }
                : saved.activeLlmModel !== undefined
                  ? { activeLlmModel: saved.activeLlmModel }
                  : {}),
              ...(typeof patch.activeLlmEffort === 'string'
                ? { activeLlmEffort: patch.activeLlmEffort }
                : saved.activeLlmEffort !== undefined
                  ? { activeLlmEffort: saved.activeLlmEffort }
                  : {})
            }
            saved = nextPrefs
            try {
              storage?.setItem(REMOTE_CHAT_PREFS_STORAGE_KEY, JSON.stringify(nextPrefs))
            } catch {
              // Ignore quota errors
            }
          }
          return {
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
            activeLlmProviderId: saved.activeLlmProviderId ?? '',
            activeLlmModel: saved.activeLlmModel ?? '',
            ...(saved.activeLlmEffort ? { activeLlmEffort: saved.activeLlmEffort } : {})
          }
        }
        api[method] =
          method === 'getSettings'
            ? async () => buildStubSettings()
            : async (patch?: {
                activeLlmProviderId?: string
                activeLlmModel?: string
                activeLlmEffort?: string
              }) => buildStubSettings(patch)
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

export function installRemoteClientBridgeIfNeeded(): RemoteClientController | null {
  // Electron already supplies its own preload API. Reuse a previously installed mobile bridge.
  if (window.api) return window.__calcodeRemoteController ?? null
  const controller = new RemoteClientController()
  window.api = controller.api
  window.__calcodeRemoteController = controller
  applyThemeMode(getSavedThemeMode())
  if (controller.getActiveHost()) void controller.connectActiveHost()
  return controller
}
