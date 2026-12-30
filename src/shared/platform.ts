export type RuntimePlatform =
  | 'aix'
  | 'android'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'openbsd'
  | 'sunos'
  | 'win32'
  | 'cygwin'
  | 'netbsd'
  | 'unknown'

/**
 * Detects the current platform safely in both Node (main/preload/tests) and
 * browser (renderer) environments without requiring Node global types in web builds.
 */
export function detectPlatform(platformOverride?: RuntimePlatform): RuntimePlatform {
  if (platformOverride) return platformOverride
  const nodePlatform = (globalThis as { process?: { platform?: unknown } }).process?.platform
  if (typeof nodePlatform === 'string') {
    return nodePlatform as RuntimePlatform
  }
  if (typeof navigator !== 'undefined') {
    const navPlatform = typeof navigator.platform === 'string' ? navigator.platform : ''
    const ua = typeof navigator.userAgent === 'string' ? navigator.userAgent : ''
    const combined = `${navPlatform} ${ua}`
    if (/win/i.test(combined)) return 'win32'
    if (/mac/i.test(combined)) return 'darwin'
    if (/linux/i.test(combined)) return 'linux'
  }
  return 'unknown'
}

export function isWindowsPlatform(platformOverride?: RuntimePlatform): boolean {
  return detectPlatform(platformOverride) === 'win32'
}

export function isMacPlatform(platformOverride?: RuntimePlatform): boolean {
  return detectPlatform(platformOverride) === 'darwin'
}

export function isLinuxPlatform(platformOverride?: RuntimePlatform): boolean {
  return detectPlatform(platformOverride) === 'linux'
}

/**
 * Strips Windows extended-length path prefixes (`\\?\` and `\\?\UNC\`)
 * for display, comparison, and cross-tool interop.
 */
export function stripWindowsLongPathPrefix(value: string): string {
  if (value.startsWith('\\\\?\\UNC\\') || value.startsWith('\\\\?\\unc\\')) {
    return `\\\\${value.slice(8)}`
  }
  if (value.startsWith('\\\\?\\')) {
    return value.slice(4)
  }
  return value
}

/**
 * Converts long Windows absolute paths (>= 240 chars) to extended-length `\\?\` syntax
 * to avoid MAX_PATH (260) failures in Win32 file APIs.
 */
export function toWindowsLongPath(
  value: string,
  platformOverride?: RuntimePlatform,
  threshold = 240
): string {
  if (!isWindowsPlatform(platformOverride)) return value
  const trimmed = value.trim()
  if (!trimmed || trimmed.length < threshold || trimmed.startsWith('\\\\?\\') || trimmed.startsWith('\\\\.\\')) {
    return trimmed
  }
  const winSlashes = trimmed.replace(/\//g, '\\')
  if (winSlashes.startsWith('\\\\')) {
    return `\\\\?\\UNC\\${winSlashes.slice(2)}`
  }
  if (/^[a-zA-Z]:\\/.test(winSlashes)) {
    return `\\\\?\\${winSlashes}`
  }
  return trimmed
}

/** True for Windows drive-letter (`C:\...`, `C:/...`), UNC (`\\server\share`), or extended-length (`\\?\...`) paths. */
export function isWindowsAbsolutePath(value: string): boolean {
  const clean = stripWindowsLongPathPrefix(value)
  return /^[a-zA-Z]:[\\/]/.test(clean) || clean.startsWith('\\\\')
}

/**
 * Normalizes a filesystem path for equality comparison.
 * On Windows, Git outputs forward slashes while Node's `realpathSync` returns backslashes
 * and drive/folder casing or `\\?\` prefixes may differ.
 */
export function normalizePathForCompare(
  pathValue: string,
  platformOverride?: RuntimePlatform
): string {
  const trimmed = pathValue.trim()
  if (!trimmed) return ''
  if (isWindowsPlatform(platformOverride)) {
    const unwrapped = stripWindowsLongPathPrefix(trimmed)
    const slashes = unwrapped.replace(/\\/g, '/')
    if (/^[a-zA-Z]:\/+$/.test(slashes)) {
      return `${slashes[0].toLowerCase()}:/`
    }
    if (slashes.startsWith('//')) {
      const uncBody = slashes.slice(2).replace(/\/+$/, '')
      return `//${uncBody}`.toLowerCase()
    }
    const withoutTrailing = slashes.length > 1 ? slashes.replace(/\/+$/, '') : slashes
    return withoutTrailing.toLowerCase()
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
}

/** Primary command modifier symbol/label (`⌘` on macOS, `Ctrl` on Windows/Linux). */
export function getPrimaryModLabel(platformOverride?: RuntimePlatform): string {
  return isMacPlatform(platformOverride) ? '⌘' : 'Ctrl'
}

/** Secondary/Alt modifier symbol/label (`⌥` on macOS, `Alt` on Windows/Linux). */
export function getAltModLabel(platformOverride?: RuntimePlatform): string {
  return isMacPlatform(platformOverride) ? '⌥' : 'Alt'
}

/** Formats a platform-appropriate shortcut combo such as `⌘C` / `Ctrl+C` or `⌘+⇧+T` / `Ctrl+Shift+T`. */
export function formatPrimaryShortcut(
  key: string,
  options?: { shift?: boolean; alt?: boolean; platform?: RuntimePlatform }
): string {
  const mac = isMacPlatform(options?.platform)
  if (mac) {
    return `${options?.alt ? '⌥' : ''}${options?.shift ? '⇧' : ''}⌘${key}`
  }
  const parts = ['Ctrl']
  if (options?.alt) parts.push('Alt')
  if (options?.shift) parts.push('Shift')
  parts.push(key)
  return parts.join('+')
}

/** Formats an Alt/Option shortcut combo such as `⌥↑` / `Alt+↑`. */
export function formatAltShortcut(
  key: string,
  options?: { shift?: boolean; platform?: RuntimePlatform }
): string {
  const mac = isMacPlatform(options?.platform)
  if (mac) {
    return `⌥${options?.shift ? '⇧' : ''}${key}`
  }
  return options?.shift ? `Alt+Shift+${key}` : `Alt+${key}`
}
