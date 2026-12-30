import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import type { ExecutionSkillSource, ExecutionSkillSummary, ToolType } from '../../shared/types'

export interface ResolvedExecutionSkill extends ExecutionSkillSummary {
  /** Preferred canonical SKILL.md / command .md path (main-process only, never exposed over IPC). */
  skillPath: string
  /** Engine-specific preferred SKILL.md path when the same canonical ID is installed in multiple homes. */
  pathsByTool: Partial<Record<ToolType, string>>
}

export interface ExecutionSkillDiscoveryOptions {
  projectRootPath?: string | null
  homeDir?: string
}

const MAX_FRONTMATTER_BYTES = 8192

const PROJECT_AGENT_TOOLS: ToolType[] = [
  'codex',
  'antigravity',
  'agy',
  'claude-code',
  'opencode',
  'deepseek-harness'
]
const SHARED_AGENT_TOOLS: ToolType[] = ['codex', 'antigravity', 'agy', 'opencode', 'deepseek-harness']

const SUBAGENT_SKILL_ID_RE =
  /(?:^|[:/_-])(?:poteto-mode|subagent-driven-development|dispatching-parallel-agents|swarm|arena|orchestration|teamwork)(?:$|[:/_-])/i
const SUBAGENT_DESC_RE =
  /\b(?:sub-?agents?|parallel agents?|spawn(?:s|ing)?\s+(?:a\s+)?(?:worker|sub-?agent))\b/i

const PRIORITY_PLUGIN_RANK: Record<string, number> = {
  pstack: 0,
  gstack: 1,
  superpowers: 2
}

interface ParsedSkillFile {
  name: string
  description: string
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
  if (trimmed.length >= 2) {
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1).trim()
    }
  }
  return trimmed
}

function parseFrontmatter(content: string): { name?: string; description?: string; bodyStartIdx: number } {
  const lines = content.split(/\r?\n/)
  if (lines.length === 0 || lines[0].trim() !== '---') {
    return { bodyStartIdx: 0 }
  }
  let endIdx = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIdx = i
      break
    }
  }
  if (endIdx === -1) return { bodyStartIdx: 0 }

  let name: string | undefined
  let description: string | undefined
  for (let i = 1; i < endIdx; i++) {
    const line = lines[i]
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const rest = match[2].trim()
    if (key !== 'name' && key !== 'description') continue

    let value: string
    if (rest === '>' || rest === '>-' || rest === '|' || rest === '|-') {
      const blockLines: string[] = []
      let j = i + 1
      while (j < endIdx) {
        const nextLine = lines[j]
        if (nextLine.trim() === '') {
          blockLines.push('')
          j++
          continue
        }
        if (!/^[ \t]+/.test(nextLine)) break
        blockLines.push(nextLine.trim())
        j++
      }
      i = j - 1
      value = blockLines.filter(Boolean).join(' ').trim()
    } else {
      value = unquoteYamlScalar(rest)
    }

    if (key === 'name' && value) name = value
    if (key === 'description' && value) description = value
  }

  return { name, description, bodyStartIdx: endIdx + 1 }
}

function parseSkillMarkdown(filePath: string, fallbackName: string): ParsedSkillFile | null {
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
      if (!trimmed || trimmed.startsWith('```') || trimmed.startsWith('---')) {
        continue
      }
      if (trimmed.startsWith('#')) {
        sawHeading = true
        continue
      }
      if (unclosedFrontmatter && !sawHeading && /^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
        continue
      }
      resolvedDesc = trimmed.replace(/\s+/g, ' ')
      break
    }
  }
  return {
    name: (name || fallbackName).trim() || fallbackName,
    description: resolvedDesc.slice(0, 220)
  }
}

function isReadableFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isReadableDir(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

function normalizePathSafe(p: string): string {
  try {
    return resolve(p).replace(/[\\/]+$/, '')
  } catch {
    return p.trim().replace(/[\\/]+$/, '')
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
  source: ExecutionSkillSource
  nativeTools: ToolType[]
  claudeCommand: string | null
  codexTrigger: string | null
  skillPath: string
}

function scanSkillSubdirs(
  rootDir: string,
  opts: {
    plugin: string | null
    scope: 'project' | 'user'
    source: ExecutionSkillSource
    nativeTools: ToolType[]
    buildClaudeCommand?: (slug: string) => string | null
    buildCodexTrigger?: (slug: string) => string | null
  },
  out: CandidateSkill[]
): void {
  if (!isReadableDir(rootDir)) return
  let entries: string[]
  try {
    entries = readdirSync(rootDir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry || entry.startsWith('.')) continue
    const skillDir = join(rootDir, entry)
    if (!isReadableDir(skillDir)) continue
    const skillFile = join(skillDir, 'SKILL.md')
    if (!isReadableFile(skillFile)) continue
    const parsed = parseSkillMarkdown(skillFile, entry)
    if (!parsed) continue
    const slug = entry.trim()
    const id = opts.plugin ? `${opts.plugin}:${slug}` : slug
    out.push({
      id,
      name: parsed.name,
      description: parsed.description,
      plugin: opts.plugin,
      scope: opts.scope,
      source: opts.source,
      nativeTools: opts.nativeTools,
      claudeCommand: opts.buildClaudeCommand ? opts.buildClaudeCommand(slug) : null,
      codexTrigger: opts.buildCodexTrigger ? opts.buildCodexTrigger(slug) : null,
      skillPath: skillFile
    })
  }
}

function scanCommandFiles(
  commandsDir: string,
  opts: {
    plugin: string | null
    scope: 'project' | 'user'
    source: ExecutionSkillSource
    nativeTools: ToolType[]
  },
  out: CandidateSkill[]
): void {
  if (!isReadableDir(commandsDir)) return
  let entries: string[]
  try {
    entries = readdirSync(commandsDir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry || entry.startsWith('.') || !entry.toLowerCase().endsWith('.md')) continue
    const cmdFile = join(commandsDir, entry)
    if (!isReadableFile(cmdFile)) continue
    const slug = basename(entry, '.md').trim()
    if (!slug) continue
    const parsed = parseSkillMarkdown(cmdFile, slug)
    if (!parsed) continue
    const id = opts.plugin ? `${opts.plugin}:${slug}` : slug
    out.push({
      id,
      name: parsed.name,
      description: parsed.description,
      plugin: opts.plugin,
      scope: opts.scope,
      source: opts.source,
      nativeTools: opts.nativeTools,
      claudeCommand: `/${id}`,
      codexTrigger: null,
      skillPath: cmdFile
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
  if (!parsed || typeof parsed !== 'object') return
  const pluginsObj = (parsed as { plugins?: unknown }).plugins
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
      if (entry.scope === 'project') {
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

    applicable.sort((a, b) => {
      if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1
      return b.ts - a.ts
    })

    const chosen = applicable[0]
    const installPath = chosen.entry.installPath!.trim()
    scanSkillSubdirs(
      join(installPath, 'skills'),
      {
        plugin: pluginName,
        scope: chosen.scope,
        source: 'claude-plugin',
        nativeTools: ['claude-code'],
        buildClaudeCommand: (slug) => `/${pluginName}:${slug}`
      },
      out
    )
    scanCommandFiles(
      join(installPath, 'commands'),
      {
        plugin: pluginName,
        scope: chosen.scope,
        source: 'claude-plugin',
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
    scanSkillSubdirs(
      join(pluginDir, 'skills'),
      {
        plugin: entry.trim(),
        scope: 'user',
        source: 'gemini-plugin',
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
      for (const tool of item.nativeTools) {
        pathsByTool[tool] = item.skillPath
      }
      byId.set(item.id, {
        id: item.id,
        name: item.name,
        description: item.description,
        plugin: item.plugin,
        scope: item.scope,
        sources: [item.source],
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
    } else if (!existing.description && item.description) {
      existing.description = item.description
    }

    if (!existing.sources.includes(item.source)) {
      existing.sources.push(item.source)
    }
    for (const tool of item.nativeTools) {
      if (!existing.nativeTools.includes(tool)) {
        existing.nativeTools.push(tool)
      }
      if (preferIncoming || !existing.pathsByTool[tool]) {
        existing.pathsByTool[tool] = item.skillPath
      }
    }
    if (!existing.claudeCommand && item.claudeCommand) {
      existing.claudeCommand = item.claudeCommand
    }
    if (!existing.codexTrigger && item.codexTrigger) {
      existing.codexTrigger = item.codexTrigger
    }
    if (reqSubagents) {
      existing.requiresSubagents = true
    }
  }

  return [...byId.values()].sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1
    const aPluginRank = a.plugin
      ? (PRIORITY_PLUGIN_RANK[a.plugin.toLowerCase()] ?? 10)
      : 100
    const bPluginRank = b.plugin
      ? (PRIORITY_PLUGIN_RANK[b.plugin.toLowerCase()] ?? 10)
      : 100
    if (aPluginRank !== bPluginRank) return aPluginRank - bPluginRank
    return a.id.localeCompare(b.id)
  })
}

export function discoverExecutionSkills(
  opts: ExecutionSkillDiscoveryOptions = {}
): ResolvedExecutionSkill[] {
  const home = opts.homeDir ?? homedir()
  const projectRoot = opts.projectRootPath?.trim() ? normalizePathSafe(opts.projectRootPath) : null
  const candidates: CandidateSkill[] = []

  // 1. Project-local skills (highest precedence on ID collision)
  if (projectRoot && isReadableDir(projectRoot)) {
    scanSkillSubdirs(
      join(projectRoot, '.agents', 'skills'),
      {
        plugin: null,
        scope: 'project',
        source: 'project-skill',
        nativeTools: PROJECT_AGENT_TOOLS,
        buildClaudeCommand: (slug) => `/${slug}`,
        buildCodexTrigger: (slug) => `$${slug}`
      },
      candidates
    )
    scanSkillSubdirs(
      join(projectRoot, '.claude', 'skills'),
      {
        plugin: null,
        scope: 'project',
        source: 'project-skill',
        nativeTools: ['claude-code'],
        buildClaudeCommand: (slug) => `/${slug}`
      },
      candidates
    )
    scanCommandFiles(
      join(projectRoot, '.claude', 'commands'),
      {
        plugin: null,
        scope: 'project',
        source: 'project-skill',
        nativeTools: ['claude-code']
      },
      candidates
    )
  }

  // 2. User-level shared and engine-specific skills & plugins
  scanSkillSubdirs(
    join(home, '.agents', 'skills'),
    {
      plugin: null,
      scope: 'user',
      source: 'agents-skill',
      nativeTools: SHARED_AGENT_TOOLS,
      buildCodexTrigger: (slug) => `$${slug}`
    },
    candidates
  )
  scanSkillSubdirs(
    join(home, '.codex', 'skills'),
    {
      plugin: null,
      scope: 'user',
      source: 'codex-skill',
      nativeTools: ['codex'],
      buildCodexTrigger: (slug) => `$${slug}`
    },
    candidates
  )
  scanSkillSubdirs(
    join(home, '.claude', 'skills'),
    {
      plugin: null,
      scope: 'user',
      source: 'claude-skill',
      nativeTools: ['claude-code'],
      buildClaudeCommand: (slug) => `/${slug}`
    },
    candidates
  )
  scanCommandFiles(
    join(home, '.claude', 'commands'),
    {
      plugin: null,
      scope: 'user',
      source: 'claude-skill',
      nativeTools: ['claude-code']
    },
    candidates
  )
  scanClaudePlugins(join(home, '.claude', 'plugins'), projectRoot, candidates)
  scanGeminiPlugins(join(home, '.gemini', 'config', 'plugins'), candidates)

  return mergeCandidates(candidates)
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
    sources: [...skill.sources],
    nativeTools: [...skill.nativeTools],
    claudeCommand: skill.claudeCommand,
    codexTrigger: skill.codexTrigger,
    requiresSubagents: skill.requiresSubagents
  }
}
