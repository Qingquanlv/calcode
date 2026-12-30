import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  discoverExecutionSkills,
  resolveExecutionSkillById,
  stripExecutionSkillPaths
} from '../src/main/services/execution-skill-discovery'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ExecutionSkillDiscoveryService', () => {
  it('discovers skills across project, agents, codex, claude skills/commands/plugins, and gemini plugins with deduplication and deterministic sorting', () => {
    const home = makeTempDir('calcode-skills-home-')
    const projectRoot = makeTempDir('calcode-skills-proj-')
    const otherProjectRoot = makeTempDir('calcode-skills-other-')

    // Project .agents/skills overrides user skill, without falsely assigning a Claude slash command
    writeFile(
      join(projectRoot, '.agents', 'skills', 'tdd', 'SKILL.md'),
      `---\nname: tdd\ndescription: Project-specific strict TDD workflow.\n---\n# TDD\n`
    )
    writeFile(
      join(home, '.agents', 'skills', 'tdd', 'SKILL.md'),
      `---\nname: tdd\ndescription: User-level TDD workflow.\n---\n`
    )
    // Project engine-specific .claude/skills takes precedence over .agents/skills on equal-scope collision
    writeFile(
      join(projectRoot, '.claude', 'skills', 'dual-skill', 'SKILL.md'),
      `---\nname: dual-skill\ndescription: Claude native project skill.\n---\n`
    )
    writeFile(
      join(projectRoot, '.agents', 'skills', 'dual-skill', 'SKILL.md'),
      `---\nname: dual-skill\ndescription: Generic agents copy.\n---\n`
    )
    // Hidden system dir must be ignored
    writeFile(
      join(home, '.codex', 'skills', '.system', 'SKILL.md'),
      `---\nname: hidden\ndescription: Should never be listed.\n---\n`
    )
    writeFile(
      join(home, '.codex', 'skills', 'browser-harness', 'SKILL.md'),
      `---\nname: browser-harness\ndescription: >+\n  Multi-line description for\n  browser verification.\n---\n`
    )
    writeFile(
      join(home, '.claude', 'commands', 'ship-check.MD'),
      `---\ndescription: Run pre-ship checks\n  with indented continuation\n---\nBody text\n`
    )

    // Claude plugins: user plugin + local project plugin + unrelated project plugin (must be excluded)
    const acmeInstall = join(home, '.claude', 'plugins', 'cache', 'acme', '1.0.0')
    writeFile(
      join(acmeInstall, 'skills', 'orchestration', 'SKILL.md'),
      `---\nname: orchestration\ndescription: Rigorous playbook orchestration with parallel subagents.\n---\n`
    )
    const localPluginInstall = join(home, '.claude', 'plugins', 'cache', 'localpack', '1.0.0')
    writeFile(
      join(localPluginInstall, 'skills', 'release-gate', 'SKILL.md'),
      `---\nname: release-gate\ndescription: Local scope project plugin.\n---\n`
    )
    const claudeSuperpowers = join(home, '.claude', 'plugins', 'cache', 'superpowers', '7.0.2')
    writeFile(
      join(claudeSuperpowers, 'skills', 'systematic-debugging', 'SKILL.md'),
      `---\nname: systematic-debugging\ndescription: Root cause investigation before fixing.\n---\n`
    )
    const otherOnlyPlugin = join(home, '.claude', 'plugins', 'cache', 'other', '1.0.0')
    writeFile(
      join(otherOnlyPlugin, 'skills', 'secret-skill', 'SKILL.md'),
      `---\nname: secret-skill\ndescription: Only for another project.\n---\n`
    )
    writeFile(
      join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'acme@example': [
            { scope: 'user', installPath: acmeInstall, installedAt: '2026-12-01T00:00:00Z' }
          ],
          'localpack@example': [
            {
              scope: 'local',
              projectPath: projectRoot,
              installPath: localPluginInstall,
              installedAt: '2026-12-02T00:00:00Z'
            }
          ],
          'superpowers@official': [
            { scope: 'user', installPath: claudeSuperpowers, installedAt: '2026-12-01T00:00:00Z' }
          ],
          'other@local': [
            {
              scope: 'project',
              projectPath: otherProjectRoot,
              installPath: otherOnlyPlugin,
              installedAt: '2026-12-01T00:00:00Z'
            }
          ]
        }
      })
    )

    // Gemini plugin shares superpowers:systematic-debugging ID -> merged across claude + agy
    writeFile(
      join(home, '.gemini', 'config', 'plugins', 'superpowers', 'skills', 'systematic-debugging', 'SKILL.md'),
      `---\nname: systematic-debugging\ndescription: Gemini copy of systematic debugging.\n---\n`
    )

    const skills = discoverExecutionSkills({ homeDir: home, projectRootPath: projectRoot })
    const ids = skills.map((s) => s.id)

    // Project skills first (plugin before standalone), then user plugins alphabetically, then standalone user skills
    expect(ids.slice(0, 3)).toEqual(['localpack:release-gate', 'dual-skill', 'tdd'])
    expect(ids.indexOf('acme:orchestration')).toBeLessThan(ids.indexOf('superpowers:systematic-debugging'))
    expect(ids).not.toContain('.system')
    expect(ids).not.toContain('hidden')
    expect(ids).not.toContain('other:secret-skill')

    // .agents/skills-only project skill must NOT set claudeCommand (so Claude falls back to SKILL.md read)
    const tdd = skills.find((s) => s.id === 'tdd')!
    expect(tdd.scope).toBe('project')
    expect(tdd.description).toBe('Project-specific strict TDD workflow.')
    expect(tdd.codexTrigger).toBe('$tdd')
    expect(tdd.claudeCommand).toBeNull()
    expect(tdd.nativeTools).not.toContain('claude-code')

    // Equal-scope collision: .claude/skills scanned before .agents/skills
    const dual = skills.find((s) => s.id === 'dual-skill')!
    expect(dual.claudeCommand).toBe('/dual-skill')
    expect(dual.codexTrigger).toBe('$dual-skill')
    expect(dual.pathsByTool['claude-code']).toContain('.claude')
    expect(dual.pathsByTool.codex).toContain('.agents')

    const acme = skills.find((s) => s.id === 'acme:orchestration')!
    expect(acme.plugin).toBe('acme')
    expect(acme.claudeCommand).toBe('/acme:orchestration')
    expect(acme.nativeTools).toEqual(['claude-code'])
    expect(acme.requiresSubagents).toBe(true)

    const debug = skills.find((s) => s.id === 'superpowers:systematic-debugging')!
    expect(debug.nativeTools).toEqual(['claude-code', 'antigravity', 'agy'])
    expect(debug.pathsByTool['claude-code']).toContain('claude')
    expect(debug.pathsByTool.antigravity).toContain('.gemini')
    expect(debug.requiresSubagents).toBe(false)

    const browserHarness = skills.find((s) => s.id === 'browser-harness')!
    expect(browserHarness.description).toBe('Multi-line description for browser verification.')
    expect(browserHarness.nativeTools).toEqual(['codex'])

    const shipCheck = skills.find((s) => s.id === 'ship-check')!
    expect(shipCheck.claudeCommand).toBe('/ship-check')
    expect(shipCheck.description).toBe('Run pre-ship checks with indented continuation')
    expect(shipCheck.nativeTools).toEqual(['claude-code'])

    // Stripped IPC summary must contain zero host filesystem paths and omit main-only trigger/source fields
    const summary = stripExecutionSkillPaths(acme)
    expect('skillPath' in summary).toBe(false)
    expect('pathsByTool' in summary).toBe(false)
    expect('claudeCommand' in summary).toBe(false)
    expect('codexTrigger' in summary).toBe(false)
    expect('sources' in summary).toBe(false)
    expect(JSON.stringify(summary)).not.toContain(home)

    // Lookup strips leading / or $ prefixes
    expect(resolveExecutionSkillById('/acme:orchestration', { homeDir: home })?.id).toBe('acme:orchestration')
    expect(resolveExecutionSkillById('$browser-harness', { homeDir: home })?.id).toBe('browser-harness')
  })

  it('gracefully tolerates corrupt installed_plugins.json and malformed frontmatter', () => {
    const home = makeTempDir('calcode-skills-corrupt-')
    writeFile(join(home, '.claude', 'plugins', 'installed_plugins.json'), '{not valid json')
    writeFile(
      join(home, '.agents', 'skills', 'broken-fm', 'SKILL.md'),
      `---\nname: [unterminated\n# Heading\nPlain fallback paragraph.\n`
    )

    const skills = discoverExecutionSkills({ homeDir: home })
    expect(skills).toHaveLength(1)
    expect(skills[0].id).toBe('broken-fm')
    expect(skills[0].name).toBe('broken-fm')
    expect(skills[0].description).toBe('Plain fallback paragraph.')
  })

  it('prevents user ~/.claude/skills claudeCommand from hijacking project .agents/skills override, unquotes multiline quoted scalars, and falls back past stale plugin installPaths', () => {
    const home = makeTempDir('calcode-skills-edge-home-')
    const projectRoot = makeTempDir('calcode-skills-edge-proj-')

    writeFile(
      join(projectRoot, '.agents', 'skills', 'release', 'SKILL.md'),
      `---\nname: release\ndescription: "Project release checklist\n  with continuation"\n---\n`
    )
    writeFile(
      join(home, '.claude', 'skills', 'release', 'SKILL.md'),
      `---\nname: release\ndescription: User-level Claude release skill.\n---\n`
    )

    const validInstall = join(home, '.claude', 'plugins', 'cache', 'validpack', '1.0.0')
    writeFile(
      join(validInstall, 'skills', 'audit', 'SKILL.md'),
      `---\nname: audit\ndescription: Fallback install path.\n---\n`
    )
    writeFile(
      join(home, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        version: 2,
        plugins: {
          'validpack@example': [
            { scope: 'user', installPath: join(home, 'missing-dir'), installedAt: '2026-12-10T00:00:00Z' },
            { scope: 'user', installPath: validInstall, installedAt: '2026-12-01T00:00:00Z' }
          ]
        }
      })
    )

    const skills = discoverExecutionSkills({ homeDir: home, projectRootPath: projectRoot })
    const release = skills.find((s) => s.id === 'release')!
    expect(release.scope).toBe('project')
    expect(release.description).toBe('Project release checklist with continuation')
    expect(release.claudeCommand).toBeNull()
    expect(release.nativeTools).not.toContain('claude-code')
    expect(skills.some((s) => s.id === 'validpack:audit')).toBe(true)
  })
})
