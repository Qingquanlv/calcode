export type RemoteUrlValidationResult =
  | { ok: true; baseUrl: string; isInsecureHttp: boolean }
  | { ok: false; error: string }

const PUBLIC_HTTP_ERROR =
  '公网地址必须使用 HTTPS 协议（仅回环/局域网/Tailscale 私有网段允许 HTTP）'

const NON_HTTP_SCHEME_RE = /^(?:javascript|data|vbscript|file|mailto|tel|blob):/i

function parseStrictIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null

  const octets: number[] = []
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null
    const value = Number(part)
    if (!Number.isInteger(value) || value < 0 || value > 255) return null
    octets.push(value)
  }

  return [octets[0], octets[1], octets[2], octets[3]]
}

export function isTrustedPrivateHost(hostname: string): boolean {
  let host = hostname.trim().toLowerCase()
  if (!host) return false

  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }

  if (host === 'localhost' || host === '::1') {
    return true
  }

  const octets = parseStrictIpv4Octets(host)
  if (!octets) return false

  const [a, b, c, d] = octets
  // Loopback (127.0.0.1) & Android emulator host alias (10.0.2.2)
  if (a === 127 && b === 0 && c === 0 && d === 1) return true
  if (a === 10 && b === 0 && c === 2 && d === 2) return true

  // RFC1918 private IPv4: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
  if (a === 10) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true

  // Tailscale CGNAT: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
  if (a === 100 && b >= 64 && b <= 127) return true

  return false
}

export function validateRemoteUrl(raw: string): RemoteUrlValidationResult {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, error: '请输入远程服务地址' }
  }

  const hasExplicitScheme =
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) || NON_HTTP_SCHEME_RE.test(trimmed)
  const candidate = hasExplicitScheme ? trimmed : `https://${trimmed}`

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return { ok: false, error: '无效的远程服务 URL' }
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, error: '仅支持 HTTP 或 HTTPS 协议' }
  }

  if (parsed.username !== '' || parsed.password !== '') {
    return { ok: false, error: '远程服务地址不允许包含用户名或密码' }
  }

  if (!parsed.hostname) {
    return { ok: false, error: '无效的远程服务主机名' }
  }

  const isInsecureHttp = parsed.protocol === 'http:'
  if (isInsecureHttp && !isTrustedPrivateHost(parsed.hostname)) {
    return { ok: false, error: PUBLIC_HTTP_ERROR }
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  return {
    ok: true,
    baseUrl: `${parsed.origin}${normalizedPath}`,
    isInsecureHttp
  }
}
