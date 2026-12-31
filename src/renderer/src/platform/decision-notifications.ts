import { t } from '../../../shared/i18n'
import type { TriageQueueItem } from '../../../shared/types'
import type { RemoteClientController, SavedRemoteHost } from './remote-client'

export interface AndroidNotificationSettings {
  supported: boolean
  sdkInt: number
  requiresRuntimePermission: boolean
  permissionGranted: boolean
  canRequestPermission: boolean
  enabled: boolean
  backgroundMonitorEnabled: boolean
  serviceRunning: boolean
}

export interface DecisionDeepLinkTarget {
  hostId?: string
  itemId?: string
  cardId: string
}

export const DEFAULT_ANDROID_NOTIFICATION_SETTINGS: AndroidNotificationSettings = {
  supported: false,
  sdkInt: 0,
  requiresRuntimePermission: false,
  permissionGranted: false,
  canRequestPermission: false,
  enabled: false,
  backgroundMonitorEnabled: true,
  serviceRunning: false
}

export function parseAndroidNotificationSettings(raw: unknown): AndroidNotificationSettings {
  let obj: Record<string, unknown> | null = null
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object') obj = parsed as Record<string, unknown>
    } catch {
      return DEFAULT_ANDROID_NOTIFICATION_SETTINGS
    }
  } else if (raw && typeof raw === 'object') {
    obj = raw as Record<string, unknown>
  }
  if (!obj || obj.supported !== true) return DEFAULT_ANDROID_NOTIFICATION_SETTINGS
  return {
    supported: true,
    sdkInt: typeof obj.sdkInt === 'number' ? obj.sdkInt : 0,
    requiresRuntimePermission: Boolean(obj.requiresRuntimePermission),
    permissionGranted: Boolean(obj.permissionGranted),
    canRequestPermission: Boolean(obj.canRequestPermission),
    enabled: Boolean(obj.enabled),
    backgroundMonitorEnabled: obj.backgroundMonitorEnabled !== false,
    serviceRunning: Boolean(obj.serviceRunning)
  }
}

export function getAndroidNotificationSettings(): AndroidNotificationSettings {
  const native = typeof window !== 'undefined' ? window.AndroidCalCodeBridge : undefined
  if (!native?.getNotificationSettings) return DEFAULT_ANDROID_NOTIFICATION_SETTINGS
  try {
    return parseAndroidNotificationSettings(native.getNotificationSettings())
  } catch {
    return DEFAULT_ANDROID_NOTIFICATION_SETTINGS
  }
}

export function setAndroidNotificationsEnabled(enabled: boolean): AndroidNotificationSettings {
  const native = typeof window !== 'undefined' ? window.AndroidCalCodeBridge : undefined
  if (!native?.setNotificationEnabled) return DEFAULT_ANDROID_NOTIFICATION_SETTINGS
  try {
    return parseAndroidNotificationSettings(native.setNotificationEnabled(enabled))
  } catch {
    return DEFAULT_ANDROID_NOTIFICATION_SETTINGS
  }
}

export function setAndroidBackgroundMonitorEnabled(enabled: boolean): AndroidNotificationSettings {
  const native = typeof window !== 'undefined' ? window.AndroidCalCodeBridge : undefined
  if (!native?.setBackgroundMonitorEnabled) return DEFAULT_ANDROID_NOTIFICATION_SETTINGS
  try {
    return parseAndroidNotificationSettings(native.setBackgroundMonitorEnabled(enabled))
  } catch {
    return DEFAULT_ANDROID_NOTIFICATION_SETTINGS
  }
}

export function requestAndroidNotificationPermission(): boolean {
  const native = typeof window !== 'undefined' ? window.AndroidCalCodeBridge : undefined
  if (!native?.requestNotificationPermissionFromJs) return false
  try {
    return Boolean(native.requestNotificationPermissionFromJs())
  } catch {
    return false
  }
}

export function openAndroidNotificationSettings(): boolean {
  const native = typeof window !== 'undefined' ? window.AndroidCalCodeBridge : undefined
  if (!native?.openAppNotificationSettings) return false
  try {
    return Boolean(native.openAppNotificationSettings())
  } catch {
    return false
  }
}

export function syncMonitorHostToAndroid(host: SavedRemoteHost | null): void {
  const native = typeof window !== 'undefined' ? window.AndroidCalCodeBridge : undefined
  if (!native?.syncMonitorHostConfig) return
  try {
    if (!host) {
      native.syncMonitorHostConfig('null')
      return
    }
    native.syncMonitorHostConfig(
      JSON.stringify({
        id: host.id,
        label: host.label || host.hostName,
        baseUrl: host.baseUrl,
        token: host.token
      })
    )
  } catch {
    // Ignore native bridge serialization errors
  }
}

export function clearAndroidMonitorHostHistory(hostId: string): void {
  const native = typeof window !== 'undefined' ? window.AndroidCalCodeBridge : undefined
  if (!native?.clearMonitorHostHistory) return
  try {
    native.clearMonitorHostHistory(hostId)
  } catch {
    // Ignore
  }
}

export function reportTriageSnapshotToAndroid(
  host: SavedRemoteHost | null,
  items: TriageQueueItem[]
): number {
  if (!host) return 0
  const native = typeof window !== 'undefined' ? window.AndroidCalCodeBridge : undefined
  if (!native?.reportTriageSnapshot) return 0
  try {
    return native.reportTriageSnapshot(host.id, host.label || host.hostName || '', JSON.stringify(items))
  } catch {
    return 0
  }
}

export function subscribeAndroidNotificationSettings(
  controller: RemoteClientController,
  onChange: (settings: AndroidNotificationSettings) => void
): () => void {
  if (typeof controller.onNotificationSettingsChanged !== 'function') {
    return () => undefined
  }
  return controller.onNotificationSettingsChanged((raw) => {
    onChange(parseAndroidNotificationSettings(raw))
  })
}

export function buildDecisionSignature(item: TriageQueueItem): string {
  return `${item.category}|${item.lastMessageTs ?? 0}|${item.waitingSinceAt ?? 0}|${item.automation?.pendingCommentCount ?? 0}`
}

export interface DiffDecisionResult {
  newItems: TriageQueueItem[]
  resolvedItemKeys: string[]
}

/**
 * Pure TypeScript mirror of the Kotlin deduplication rule:
 * - When `seeded` is false, records all items as baseline without returning newItems.
 * - When `seeded` is true, returns items whose `(category, lastMessageTs, waitingSinceAt, pendingCommentCount)`
 *   signature has not yet been notified for this host.
 */
export function diffNewDecisionItems(
  seenSignatures: Map<string, string>,
  hostId: string,
  items: TriageQueueItem[],
  seeded: boolean
): DiffDecisionResult {
  const newItems: TriageQueueItem[] = []
  const currentKeys = new Set<string>()
  const prefix = `${hostId}::`

  for (const item of items) {
    if (!item.itemId) continue
    const compoundKey = `${prefix}${item.itemId}`
    currentKeys.add(compoundKey)
    const sig = buildDecisionSignature(item)
    const prev = seenSignatures.get(compoundKey)
    if (prev !== sig) {
      seenSignatures.set(compoundKey, sig)
      if (seeded) {
        newItems.push(item)
      }
    }
  }

  const resolvedItemKeys: string[] = []
  for (const key of seenSignatures.keys()) {
    if (key.startsWith(prefix) && !currentKeys.has(key)) {
      resolvedItemKeys.push(key)
    }
  }

  return { newItems, resolvedItemKeys }
}

export function buildDecisionDeepLink(target: {
  hostId?: string
  itemId: string
  cardId?: string
}): string {
  const params = new URLSearchParams()
  if (target.hostId) params.set('hostId', target.hostId)
  params.set('itemId', target.itemId)
  params.set('cardId', target.cardId || `triage:${target.itemId}`)
  return `calcode://triage?${params.toString()}`
}

export function parseDecisionDeepLink(raw: string): DecisionDeepLinkTarget | null {
  const trimmed = raw.trim()
  if (!trimmed.toLowerCase().startsWith('calcode://')) return null
  try {
    const normalized = trimmed.replace(/^calcode:\/\//i, 'https://')
    const u = new URL(normalized)
    if (u.hostname.toLowerCase() !== 'triage') return null
    const hostId = u.searchParams.get('hostId')?.trim() || undefined
    const itemId = u.searchParams.get('itemId')?.trim() || undefined
    const cardId =
      u.searchParams.get('cardId')?.trim() || (itemId ? `triage:${itemId}` : '')
    if (!cardId && !itemId) return null
    return {
      hostId,
      itemId,
      cardId: cardId || `triage:${itemId}`
    }
  } catch {
    return null
  }
}

export function describeNotificationStatus(settings: AndroidNotificationSettings): string {
  if (!settings.supported) return t('仅 Android 客户端支持')
  if (!settings.enabled) return t('已关闭')
  if (!settings.permissionGranted) return t('缺少通知权限')
  if (settings.backgroundMonitorEnabled) {
    return settings.serviceRunning ? t('后台实时运行中') : t('已开启')
  }
  return t('仅前台提醒')
}
