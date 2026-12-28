export type PlatformOS = 'macos' | 'windows' | 'linux' | 'android' | 'web'

export type ViewportClass = 'mobile' | 'tablet' | 'desktop'

/**
 * Runtime execution surface.
 * Android runs strictly as a remote management client connected to a user-hosted
 * macOS or Windows CalCode desktop instance (no local CLI, Git, or standalone DB).
 */
export type RuntimeMode = 'electron' | 'android-remote' | 'web-remote'

export interface PlatformCapabilities {
  platform: PlatformOS
  runtimeMode: RuntimeMode
  nativeCalendarSync: boolean
  nativeSpeechHelper: boolean
  webSpeechFallback: boolean
  localCliAgents: boolean
  desktopAppLaunch: boolean
  filesystemPicker: boolean
  nativeNotifications: boolean
  remoteClient: boolean
  touchPrimary: boolean
}

export const MOBILE_BREAKPOINT_PX = 768
export const DESKTOP_BREAKPOINT_PX = 1024

export function classifyViewport(width: number): ViewportClass {
  if (!Number.isFinite(width) || width <= 0) return 'desktop'
  if (width < MOBILE_BREAKPOINT_PX) return 'mobile'
  if (width < DESKTOP_BREAKPOINT_PX) return 'tablet'
  return 'desktop'
}

export function isMobileWidth(width: number): boolean {
  return classifyViewport(width) === 'mobile'
}

export function normalizeNodePlatform(nodePlatform: string): PlatformOS {
  switch (nodePlatform) {
    case 'darwin':
      return 'macos'
    case 'win32':
      return 'windows'
    case 'android':
      return 'android'
    case 'linux':
      return 'linux'
    default:
      return 'web'
  }
}

export interface RendererPlatformEnv {
  userAgent?: string
  hasElectronApi?: boolean
  hasAndroidNativeBridge?: boolean
  hasCapacitorAndroid?: boolean
  coarsePointer?: boolean
}

interface BrowserGlobalLike {
  api?: unknown
  __calcodeBridgeMode?: unknown
  AndroidCalCodeBridge?: unknown
  Capacitor?: { getPlatform?: () => string }
  matchMedia?: (query: string) => { matches: boolean }
}

function getBrowserWindow(): BrowserGlobalLike | undefined {
  return (globalThis as unknown as { window?: BrowserGlobalLike }).window
}

export function detectRendererPlatform(env?: RendererPlatformEnv): {
  platform: PlatformOS
  runtimeMode: RuntimeMode
  touchPrimary: boolean
} {
  const win = getBrowserWindow()
  const nav = (globalThis as unknown as { navigator?: { userAgent?: string } }).navigator
  const ua = env?.userAgent ?? nav?.userAgent ?? ''
  const hasElectronApi =
    env?.hasElectronApi ?? Boolean(win?.api && !win.__calcodeBridgeMode)
  const hasAndroidNativeBridge =
    env?.hasAndroidNativeBridge ?? Boolean(win?.AndroidCalCodeBridge)
  const hasCapacitorAndroid =
    env?.hasCapacitorAndroid ?? Boolean(win?.Capacitor?.getPlatform?.() === 'android')
  const isAndroidUa = /Android/i.test(ua)
  const isAndroid = hasAndroidNativeBridge || hasCapacitorAndroid || isAndroidUa
  const isMac = !isAndroid && /Macintosh|Mac OS X/i.test(ua)
  const isWindows = !isAndroid && /Windows/i.test(ua)
  const isLinux = !isAndroid && /Linux/i.test(ua)

  const platform: PlatformOS = isAndroid
    ? 'android'
    : isMac
      ? 'macos'
      : isWindows
        ? 'windows'
        : isLinux
          ? 'linux'
          : 'web'

  let runtimeMode: RuntimeMode
  if (hasElectronApi) {
    runtimeMode = 'electron'
  } else if (isAndroid) {
    runtimeMode = 'android-remote'
  } else {
    runtimeMode = 'web-remote'
  }

  const coarsePointer =
    env?.coarsePointer ??
    (typeof win?.matchMedia === 'function'
      ? win.matchMedia('(pointer: coarse)').matches
      : isAndroid)

  return {
    platform,
    runtimeMode,
    touchPrimary: isAndroid || Boolean(coarsePointer)
  }
}

export function getPlatformCapabilities(
  platform: PlatformOS,
  runtimeMode: RuntimeMode,
  touchPrimary = platform === 'android'
): PlatformCapabilities {
  const isDesktopElectron = runtimeMode === 'electron'
  const isMacElectron = platform === 'macos' && isDesktopElectron
  const isRemote = runtimeMode === 'android-remote' || runtimeMode === 'web-remote'

  return {
    platform,
    runtimeMode,
    nativeCalendarSync: isMacElectron || isRemote,
    nativeSpeechHelper: isMacElectron || runtimeMode === 'android-remote',
    webSpeechFallback: isRemote,
    localCliAgents: isDesktopElectron,
    desktopAppLaunch: isDesktopElectron,
    filesystemPicker: isDesktopElectron,
    nativeNotifications: isDesktopElectron,
    remoteClient: isRemote,
    touchPrimary
  }
}
