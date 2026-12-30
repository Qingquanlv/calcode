const IPC_REMOTE_METHOD_ERROR_PREFIX_RE = /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/

export function stripIpcErrorPrefix(raw: string): string {
  return raw.replace(IPC_REMOTE_METHOD_ERROR_PREFIX_RE, '').trim() || raw
}

export function formatIpcError(err: unknown, fallback?: string): string {
  const raw = err instanceof Error ? err.message : (fallback ?? String(err))
  return stripIpcErrorPrefix(raw)
}
