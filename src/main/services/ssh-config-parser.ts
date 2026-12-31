import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { SshConfigHostCandidate } from '../../shared/types'

export function expandTilde(filePath: string, homeDir = homedir()): string {
  if (filePath === '~') return homeDir
  if (filePath.startsWith('~/') || filePath.startsWith('~\\')) {
    return join(homeDir, filePath.slice(2))
  }
  return filePath
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function isWildcardPattern(pattern: string): boolean {
  return pattern.includes('*') || pattern.includes('?') || pattern.startsWith('!')
}

function matchGlobFilename(pattern: string, filename: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`).test(filename)
}

function resolveIncludeFiles(rawPattern: string, baseDir: string, homeDir: string): string[] {
  const expanded = expandTilde(unquote(rawPattern), homeDir)
  const absPattern = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded)
  if (!absPattern.includes('*') && !absPattern.includes('?')) {
    return existsSync(absPattern) ? [absPattern] : []
  }
  const dir = dirname(absPattern)
  const filePattern = absPattern.slice(dir.length + 1)
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
      .filter((name) => matchGlobFilename(filePattern, name))
      .sort()
      .map((name) => join(dir, name))
  } catch {
    return []
  }
}

export interface ParseSshConfigOptions {
  baseDir?: string
  homeDir?: string
  maxIncludeDepth?: number
}

/**
 * Parses OpenSSH config text into concrete host candidates (skipping pure wildcard entries
 * like `Host *` or `Host *.internal`) while preserving the first matching directive per alias.
 */
export function parseSshConfigContent(
  content: string,
  options?: ParseSshConfigOptions
): SshConfigHostCandidate[] {
  const homeDir = options?.homeDir ?? homedir()
  const baseDir = options?.baseDir ?? join(homeDir, '.ssh')
  const maxDepth = options?.maxIncludeDepth ?? 3
  const byAlias = new Map<string, SshConfigHostCandidate>()
  const visited = new Set<string>()

  const parseText = (text: string, currentDir: string, depth: number): void => {
    let activeAliases: string[] = []
    const lines = text.split(/\r?\n/)
    for (const rawLine of lines) {
      // Strip inline comments only outside quotes (simple SSH config convention)
      const trimmed = rawLine.trim()
      if (!trimmed || trimmed.startsWith('#')) continue
      const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(trimmed)
      if (!match) continue
      const keyword = match[1].toLowerCase()
      const rawValue = match[2].replace(/\s+#.*$/, '').trim()
      if (!rawValue) continue

      if (keyword === 'include') {
        if (depth >= maxDepth) continue
        const patterns = rawValue.split(/\s+/).filter(Boolean)
        for (const pat of patterns) {
          for (const filePath of resolveIncludeFiles(pat, currentDir, homeDir)) {
            if (visited.has(filePath)) continue
            visited.add(filePath)
            try {
              const incContent = readFileSync(filePath, 'utf8')
              parseText(incContent, dirname(filePath), depth + 1)
            } catch {
              // Ignore unreadable included files
            }
          }
        }
        continue
      }

      if (keyword === 'match') {
        activeAliases = []
        continue
      }

      if (keyword === 'host') {
        const tokens = rawValue
          .split(/\s+/)
          .map(unquote)
          .filter((tok) => Boolean(tok) && !isWildcardPattern(tok))
        activeAliases = tokens
        for (const alias of activeAliases) {
          if (!byAlias.has(alias)) {
            byAlias.set(alias, { alias })
          }
        }
        continue
      }

      if (activeAliases.length === 0) continue

      for (const alias of activeAliases) {
        const entry = byAlias.get(alias)
        if (!entry) continue
        if (keyword === 'hostname' && !entry.hostName) {
          entry.hostName = unquote(rawValue)
        } else if (keyword === 'user' && !entry.user) {
          entry.user = unquote(rawValue)
        } else if (keyword === 'port' && entry.port === undefined) {
          const parsedPort = Number.parseInt(unquote(rawValue), 10)
          if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
            entry.port = parsedPort
          }
        } else if (keyword === 'identityfile' && !entry.identityFile) {
          entry.identityFile = unquote(rawValue)
        }
      }
    }
  }

  parseText(content, baseDir, 0)
  return Array.from(byAlias.values())
}

/** Reads and parses the current user's `~/.ssh/config` (returns empty list if absent). */
export function readLocalSshConfigHosts(sshConfigPath?: string): SshConfigHostCandidate[] {
  const home = homedir()
  const configPath = sshConfigPath ?? join(home, '.ssh', 'config')
  if (!existsSync(configPath)) return []
  try {
    const content = readFileSync(configPath, 'utf8')
    return parseSshConfigContent(content, {
      baseDir: dirname(configPath),
      homeDir: home
    })
  } catch {
    return []
  }
}
