import { t } from '../../shared/i18n'

export const SECRET_PATTERNS = [
  {
    re: /(?:gh[pousr]_[A-Za-z0-9]{26,}|github_pat_[A-Za-z0-9_]{28,}|glpat-[A-Za-z0-9_-]{18,}|npm_[A-Za-z0-9]{30,}|(?:AKIA|ASIA)[A-Z0-9]{16})/,
    reason: '检测到疑似访问令牌，禁止写入长期记忆'
  },
  { re: /\bsk-[A-Za-z0-9_-]{20,}/, reason: '检测到疑似 API Key（sk-...），禁止写入长期记忆' },
  {
    re: /\bBearer\s+[A-Za-z0-9._-]{24,}/i,
    reason: '检测到疑似 Bearer Token，禁止写入长期记忆'
  },
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/,
    reason: '检测到私钥内容，禁止写入长期记忆'
  }
] as const

/** Mask before clipping or serialization. Preserve line numbers without modifying stored text. */
export function redactSecrets(text: string): string {
  for (const { re } of SECRET_PATTERNS) {
    text = text.replace(new RegExp(re.source, re.flags + 'g'), match =>
      match.replace(/[^\r\n]+/g, t('[已隐藏密钥]')))
  }
  return text
}
