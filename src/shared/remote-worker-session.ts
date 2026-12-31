const REMOTE_SESSION_PREFIX = 'rw:'

export interface ParsedRemoteSessionId {
  workerId: string
  nativeSessionId: string
}

/**
 * Encodes a remote worker's native session ID into a globally unique Primary Host session ID.
 * Local sessions never use the `rw:` prefix so all existing local bindings and IPCs stay untouched.
 */
export function encodeRemoteSessionId(workerId: string, nativeSessionId: string): string {
  const cleanWorker = workerId.trim()
  const cleanSession = nativeSessionId.trim()
  if (!cleanWorker) return cleanSession
  if (cleanSession.startsWith(`${REMOTE_SESSION_PREFIX}${cleanWorker}:`)) {
    return cleanSession
  }
  return `${REMOTE_SESSION_PREFIX}${cleanWorker}:${cleanSession}`
}

/** Parses `rw:<workerId>:<nativeSessionId>` back into its worker ID and native session ID. */
export function parseRemoteSessionId(sessionId: string | null | undefined): ParsedRemoteSessionId | null {
  if (!sessionId || !sessionId.startsWith(REMOTE_SESSION_PREFIX)) return null
  const rest = sessionId.slice(REMOTE_SESSION_PREFIX.length)
  const sepIdx = rest.indexOf(':')
  if (sepIdx <= 0 || sepIdx === rest.length - 1) return null
  const workerId = rest.slice(0, sepIdx).trim()
  const nativeSessionId = rest.slice(sepIdx + 1).trim()
  if (!workerId || !nativeSessionId) return null
  return { workerId, nativeSessionId }
}

export function isRemoteSessionId(sessionId: string | null | undefined): boolean {
  return parseRemoteSessionId(sessionId) !== null
}

/** Returns the native session ID on the execution machine (strips `rw:<workerId>:` if present). */
export function unwrapNativeSessionId(sessionId: string): string {
  return parseRemoteSessionId(sessionId)?.nativeSessionId ?? sessionId
}

/** Resolves the effective execution worker ID for a task automation and its optional project. */
export function resolveEffectiveWorkerId(
  automation?: { workerId?: string | null } | null,
  project?: { workerId?: string | null } | null
): string | null {
  return automation?.workerId ?? project?.workerId ?? null
}
