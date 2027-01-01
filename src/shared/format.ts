export function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatTokensCompact(tokens: number): string {
  if (tokens >= 999_950_000) return `${(tokens / 1_000_000_000).toFixed(2)}B`
  if (tokens >= 999_500) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return `${Math.round(tokens)}`
}
