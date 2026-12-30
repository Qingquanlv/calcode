import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { ExecutionSkillSummary, ToolType } from '../../shared/types'

export interface ResolvedExecutionSkill extends ExecutionSkillSummary {
  /** Preferred canonical SKILL.md / command .md path (main-process only, never exposed over IPC). */
  skillPath: string
  /** Engine-specific preferred SKILL.md path when the same canonical ID is installed in multiple homes. */
  pathsByTool: Partial<Record<ToolType, string>>
  /** Native Claude Code slash command (e.g. '/plugin:skill' or '/skill') when natively registered. */
  claudeCommand: string | null
  /** Native Codex trigger (e.g. '$skill') when installed in a Codex-scanned skill root. */
  codexTrigger: string | null
}

export interface ExecutionSkillDiscoveryOptions {
  projectRootPath?: string | null
  homeDir?: string
  bypassCache?: boolean
}

const MAX_FRONTMATTER_BYTES = 8192
const DISCOVERY_CACHE_TTL_MS = 3000

const SHARED_AGENT_TOOLS: ToolType[] = ['codex', 'antigravity', 'agy', 'opencode', 'deepseek-harness']

const SUBAGENT_SKILL_ID_RE =
  /(?:^|[:/_-])(?:subagent-driven-development|dispatching-parallel-agents|swarm|arena|orchestration|teamwork)(?:$|[:/_-])/i
const SUBAGENT_DESC_RE =
  /\b(?:sub-?agents?|parallel agents?|spawn(?:s|ing)?\s+(?:a\s+)?(?:worker|sub-?agent))\b/i

const discoveryCache = new Map<string, { expiresAt: number; skills: ResolvedExecutionSkill[] }>()

export function clearExecutionSkillDiscoveryCache(): void {
  discoveryCache.clear()
}

function readPrefixUtf8(filePath: string, maxBytes = MAX_FRONTMATTER_BYTES): string | null {
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const buf = Buffer.alloc(maxBytes)
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors
      }
    }
  }
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

function parseFrontmatter(content: string): { name?: string; description?: string; bodyStartIdx: number } {
  const lines = content.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return { bodyStartIdx: 0 }
  const endIdx = lines.findIndex((line, idx) => idx > 0 && line.trim() === '---')
  if (endIdx === -1) return { bodyStartIdx: 0 }

  let name: string | undefined
  let description: string | undefined
  for (let i = 1; i < endIdx; i++) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i])
    if (!match) continue
    const key = match[1].toLowerCase()
    if (key !== 'name' && key !== 'description') continue
    const rest = match[2].trim()

    let value: string
    if (rest === '' || /^[>|][+-]?$/.test(rest)) {
      const block: string[] = []
      let j = i + 1
      while (j < endIdx) {
        const nextLine = lines[j]
        if (nextLine.trim() === '') {
          j++
          continue
        }
        if (!/^[ \t]+/.test(nextLine)) break
        block.push(nextLine.trim())
        j++
      }
      i = j - 1
      value = block.join(' ').trim()
    } else {
      const parts = [rest]
      let j = i + 1
      while (j < endIdx && /^[ \t]+\S/.test(lines[j])) {
        parts.push(lines[j].trim())
        j++
      }
      i = j - 1
      value = unquoteYamlScalar(parts.join(' '))
    }

    if (key === 'name' && value) name = value
    if (key === 'description' && value) description = value
  }
  return { name, description, bodyStartIdx: endIdx + 1 }
}

function parseSkillMarkdown(filePath: string, fallbackName: string): { name: string; description: string } | null {
  const raw = readPrefixUtf8(filePath)
  if (raw === null) return null
  const { name, description, bodyStartIdx } = parseFrontmatter(raw)
  let resolvedDesc = description?.replace(/\s+/g, ' ').trim() ?? ''
  if (!resolvedDesc) {
    const bodyLines = raw.split(/\r?\n/).slice(bodyStartIdx)
    const unclosedFrontmatter = bodyStartIdx === 0 && bodyLines[0]?.trim() === '---'
    let sawHeading = false
    for (const line of bodyLines) {
      const trimmed = line.trim()
      if (!trimmed || trimmed.startsWith('```') || trimmed.startsWith('---')) continue
      if (trimmed.startsWith('#')) {
        sawHeading = true
        continue
      }
      if (unclosedFrontmatter && !sawHeading && /^[A-Za-z0-9_-]+\s*:/.test(trimmed)) continue
      resolvedDesc = trimmed.replace(/\s+/g, ' ')
      break
    }
  }
  return {
    name: (name || fallbackName).trim() || fallbackName,
    description: resolvedDesc.slice(0, 220)
  }
}

const isReadableFile = (p: string) => { try { return statSync(p).isFile() } catch { return false } }
const isReadableDir = (p: string) => { try { return statSync(p).isDirectory() } catch { return false } }

function normalizePathSafe(p: string): string {
  try {
    return realpathSync(p).replace(/[\\/]+$/, '')
  } catch {
    try {
      return resolve(p).replace(/[\\/]+$/, '')
    } catch {
      return p.trim().replace(/[\\/]+$/, '')
    }
  }
}

function inferRequiresSubagents(id: string, name: string, description: string): boolean {
  return (
    SUBAGENT_SKILL_ID_RE.test(id) ||
    SUBAGENT_SKILL_ID_RE.test(name) ||
    SUBAGENT_DESC_RE.test(description)
  )
}

interface CandidateSkill {
  id: string
  name: string
  description: string
  plugin: string | null
  scope: 'project' | 'user'
  nativeTools: ToolType[]
  claudeCommand: string | null
  codexTrigger: string | null
  skillPath: string
}

interface RootScanSpec {
  dir: string
  kind: 'skills' | 'commands'
  plugin: string | null
  scope: 'project' | 'user'
  nativeTools: ToolType[]
  buildClaudeCommand?: (slug: string) => string | null
  buildCodexTrigger?: (slug: string) => string | null
}

function scanRoot(spec: RootScanSpec, out: CandidateSkill[]): void {
  if (!isReadableDir(spec.dir)) return
  let entries: string[]
  try {
    entries = readdirSync(spec.dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry || entry.startsWith('.')) continue
    let slug: string
    let filePath: string
    if (spec.kind === 'skills') {
      const skillDir = join(spec.dir, entry)
      if (!isReadableDir(skillDir)) continue
      filePath = join(skillDir, 'SKILL.md')
      slug = entry.trim()
    } else {
      if (!entry.toLowerCase().endsWith('.md')) continue
      filePath = join(spec.dir, entry)
      slug = entry.replace(/\.md$/i, '').trim()
    }
    if (!slug || !isReadableFile(filePath)) continue
    const parsed = parseSkillMarkdown(filePath, slug)
    if (!parsed) continue
    const id = spec.plugin ? `${spec.plugin}:${slug}` : slug
    out.push({
      id,
      name: parsed.name,
      description: parsed.description,
      plugin: spec.plugin,
      scope: spec.scope,
      nativeTools: spec.nativeTools,
      claudeCommand:
        spec.kind === 'commands'
          ? `/${id}`
          : spec.buildClaudeCommand
            ? spec.buildClaudeCommand(slug)
            : null,
      codexTrigger: spec.buildCodexTrigger ? spec.buildCodexTrigger(slug) : null,
      skillPath: filePath
    })
  }
}

interface InstalledPluginEntry {
  scope?: string
  projectPath?: string
  installPath?: string
  installedAt?: string
  lastUpdated?: string
}

function scanClaudePlugins(
  claudePluginsDir: string,
  normalizedProjectRoot: string | null,
  out: CandidateSkill[]
): void {
  const manifestPath = join(claudePluginsDir, 'installed_plugins.json')
  if (!existsSync(manifestPath)) return
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch {
    return
  }
  const pluginsObj = parsed && typeof parsed === 'object' ? (parsed as { plugins?: unknown }).plugins : null
  if (!pluginsObj || typeof pluginsObj !== 'object') return

  for (const [pluginKey, rawEntries] of Object.entries(pluginsObj as Record<string, unknown>)) {
    if (!Array.isArray(rawEntries)) continue
    const pluginName = pluginKey.split('@')[0]?.trim()
    if (!pluginName || pluginName.startsWith('.')) continue

    const applicable: Array<{ entry: InstalledPluginEntry; scope: 'project' | 'user'; ts: number }> = []
    for (const raw of rawEntries) {
      if (!raw || typeof raw !== 'object') continue
      const entry = raw as InstalledPluginEntry
      if (typeof entry.installPath !== 'string' || !entry.installPath.trim()) continue
      if (entry.scope === 'project' || entry.scope === 'local') {
        if (!normalizedProjectRoot || typeof entry.projectPath !== 'string') continue
        if (normalizePathSafe(entry.projectPath) !== normalizedProjectRoot) continue
        const ts = Date.parse(entry.lastUpdated ?? entry.installedAt ?? '') || 0
        applicable.push({ entry, scope: 'project', ts })
      } else if (entry.scope === 'user' || !entry.scope) {
        const ts = Date.parse(entry.lastUpdated ?? entry.installedAt ?? '') || 0
        applicable.push({ entry, scope: 'user', ts })
      }
    }
    if (applicable.length === 0) continue

    applicable.sort((a, b) => (a.scope !== b.scope ? (a.scope === 'project' ? -1 : 1) : b.ts - a.ts))
    const chosen = applicable.find((item) => isReadableDir(item.entry.installPath!.trim()))
    if (!chosen) continue
    const installPath = chosen.entry.installPath!.trim()
    scanRoot(
      {
        dir: join(installPath, 'skills'),
        kind: 'skills',
        plugin: pluginName,
        scope: chosen.scope,
        nativeTools: ['claude-code'],
        buildClaudeCommand: (slug) => `/${pluginName}:${slug}`
      },
      out
    )
    scanRoot(
      {
        dir: join(installPath, 'commands'),
        kind: 'commands',
        plugin: pluginName,
        scope: chosen.scope,
        nativeTools: ['claude-code']
      },
      out
    )
  }
}

function scanGeminiPlugins(geminiPluginsDir: string, out: CandidateSkill[]): void {
  if (!isReadableDir(geminiPluginsDir)) return
  let entries: string[]
  try {
    entries = readdirSync(geminiPluginsDir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry || entry.startsWith('.')) continue
    const pluginDir = join(geminiPluginsDir, entry)
    if (!isReadableDir(pluginDir)) continue
    scanRoot(
      {
        dir: join(pluginDir, 'skills'),
        kind: 'skills',
        plugin: entry.trim(),
        scope: 'user',
        nativeTools: ['antigravity', 'agy']
      },
      out
    )
  }
}

function mergeCandidates(candidates: CandidateSkill[]): ResolvedExecutionSkill[] {
  const byId = new Map<string, ResolvedExecutionSkill>()

  for (const item of candidates) {
    const existing = byId.get(item.id)
    const reqSubagents = inferRequiresSubagents(item.id, item.name, item.description)
    if (!existing) {
      const pathsByTool: Partial<Record<ToolType, string>> = {}
      for (const tool of item.nativeTools) pathsByTool[tool] = item.skillPath
      byId.set(item.id, {
        id: item.id,
        name: item.name,
        description: item.description,
        plugin: item.plugin,
        scope: item.scope,
        nativeTools: [...item.nativeTools],
        claudeCommand: item.claudeCommand,
        codexTrigger: item.codexTrigger,
        requiresSubagents: reqSubagents,
        skillPath: item.skillPath,
        pathsByTool
      })
      continue
    }

    const preferIncoming = item.scope === 'project' && existing.scope !== 'project'
    if (preferIncoming) {
      existing.scope = 'project'
      existing.name = item.name
      if (item.description) existing.description = item.description
      existing.skillPath = item.skillPath
      existing.nativeTools = [...item.nativeTools]
      existing.claudeCommand = item.claudeCommand
      existing.codexTrigger = item.codexTrigger
      existing.pathsByTool = {}
      for (const tool of item.nativeTools) existing.pathsByTool[tool] = item.skillPath
      existing.requiresSubagents = reqSubagents
    } else if (item.scope === existing.scope) {
      if (!existing.description && item.description) {
        existing.description = item.description
      }
      for (const tool of item.nativeTools) {
        if (!existing.nativeTools.includes(tool)) existing.nativeTools.push(tool)
        if (!existing.pathsByTool[tool]) {
          existing.pathsByTool[tool] = item.skillPath
        }
      }
      if (!existing.claudeCommand && item.claudeCommand) existing.claudeCommand = item.claudeCommand
      if (!existing.codexTrigger && item.codexTrigger) existing.codexTrigger = item.codexTrigger
      if (reqSubagents) existing.requiresSubagents = true
    }
  }

  return [...byId.values()].sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1
    if (Boolean(a.plugin) !== Boolean(b.plugin)) return a.plugin ? -1 : 1
    return a.id.localeCompare(b.id)
  })
}

export function discoverExecutionSkills(
  opts: ExecutionSkillDiscoveryOptions = {}
): ResolvedExecutionSkill[] {
  const home = opts.homeDir ?? homedir()
  const projectRoot = opts.projectRootPath?.trim() ? normalizePathSafe(opts.projectRootPath) : null
  const useCache = !opts.bypassCache && !opts.homeDir
  const cacheKey = `${home}|${projectRoot ?? ''}`
  const now = Date.now()
  if (useCache) {
    const cached = discoveryCache.get(cacheKey)
    if (cached && cached.expiresAt > now) {
      return cached.skills
    }
  }

  const candidates: CandidateSkill[] = []

  // Scan engine-specific directories before shared .agents/skills within each scope so engine-native
  // skill files are never shadowed on equal-scope ID collisions.
  const roots: RootScanSpec[] = []
  if (projectRoot && isReadableDir(projectRoot)) {
    roots.push(
      {
        dir: join(projectRoot, '.claude', 'skills'),
        kind: 'skills',
        plugin: null,
        scope: 'project',
        nativeTools: ['claude-code'],
        buildClaudeCommand: (slug) => `/${slug}`
      },
      {
        dir: join(projectRoot, '.claude', 'commands'),
        kind: 'commands',
        plugin: null,
        scope: 'project',
        nativeTools: ['claude-code']
      },
      {
        dir: join(projectRoot, '.agents', 'skills'),
        kind: 'skills',
        plugin: null,
        scope: 'project',
        nativeTools: SHARED_AGENT_TOOLS,
        buildCodexTrigger: (slug) => `$${slug}`
      }
    )
  }

  roots.push(
    {
      dir: join(home, '.claude', 'skills'),
      kind: 'skills',
      plugin: null,
      scope: 'user',
      nativeTools: ['claude-code'],
      buildClaudeCommand: (slug) => `/${slug}`
    },
    {
      dir: join(home, '.claude', 'commands'),
      kind: 'commands',
      plugin: null,
      scope: 'user',
      nativeTools: ['claude-code']
    },
    {
      dir: join(home, '.codex', 'skills'),
      kind: 'skills',
      plugin: null,
      scope: 'user',
      nativeTools: ['codex'],
      buildCodexTrigger: (slug) => `$${slug}`
    },
    {
      dir: join(home, '.agents', 'skills'),
      kind: 'skills',
      plugin: null,
      scope: 'user',
      nativeTools: SHARED_AGENT_TOOLS,
      buildCodexTrigger: (slug) => `$${slug}`
    }
  )

  for (const root of roots) scanRoot(root, candidates)
  scanClaudePlugins(join(home, '.claude', 'plugins'), projectRoot, candidates)
  scanGeminiPlugins(join(home, '.gemini', 'config', 'plugins'), candidates)

  const merged = mergeCandidates(candidates)
  if (useCache) {
    if (discoveryCache.size > 32) discoveryCache.clear()
    discoveryCache.set(cacheKey, { expiresAt: now + DISCOVERY_CACHE_TTL_MS, skills: merged })
  }
  return merged
}

export function resolveExecutionSkillById(
  skillId: string | null | undefined,
  opts: ExecutionSkillDiscoveryOptions = {}
): ResolvedExecutionSkill | null {
  const clean = skillId?.trim()
  if (!clean) return null
  const normalized = clean.replace(/^[/|$]+/, '')
  const all = discoverExecutionSkills(opts)
  return (
    all.find((item) => item.id === normalized) ??
    all.find((item) => item.id.toLowerCase() === normalized.toLowerCase()) ??
    null
  )
}

export function stripExecutionSkillPaths(skill: ResolvedExecutionSkill): ExecutionSkillSummary {
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    plugin: skill.plugin,
    scope: skill.scope,
    nativeTools: [...skill.nativeTools],
    requiresSubagents: skill.requiresSubagents
  }
}
