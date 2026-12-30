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
  it('discovers skills across project, agents, codex, claude skills/commands/plugins, and gemini plugins with deduplication and priority sorting', () => {
    const home = makeTempDir('calcode-skills-home-')
    const projectRoot = makeTempDir('calcode-skills-proj-')
    const otherProjectRoot = makeTempDir('calcode-skills-other-')

    // Project skill overrides user skill of same ID
    writeFile(
      join(projectRoot, '.agents', 'skills', 'tdd', 'SKILL.md'),
      `---\nname: tdd\ndescription: Project-specific strict TDD workflow.\n---\n# TDD\n`
    )
    writeFile(
      join(home, '.agents', 'skills', 'tdd', 'SKILL.md'),
      `---\nname: tdd\ndescription: User-level TDD workflow.\n---\n`
    )
    // Hidden system dir must be ignored
    writeFile(
      join(home, '.codex', 'skills', '.system', 'SKILL.md'),
      `---\nname: hidden\ndescription: Should never be listed.\n---\n`
    )
    writeFile(
      join(home, '.codex', 'skills', 'browser-harness', 'SKILL.md'),
      `---\nname: browser-harness\ndescription: >-\n  Multi-line description for\n  browser verification.\n---\n`
    )
    writeFile(
      join(home, '.claude', 'commands', 'ship-check.md'),
      `---\ndescription: Run pre-ship checks\n---\nBody text\n`
    )

    // Claude plugins: pstack (user) + superpowers (user) + unrelated project plugin (must be excluded)
    const pstackInstall = join(home, '.claude', 'plugins', 'cache', 'pstack', '1.0.0')
    writeFile(
      join(pstackInstall, 'skills', 'poteto-mode', 'SKILL.md'),
      `---\nname: poteto-mode\ndescription: Rigorous playbook orchestration with parallel subagents.\n---\n`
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
          'pstack@pickleboxer': [
            { scope: 'user', installPath: pstackInstall, installedAt: '2026-12-01T00:00:00Z' }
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

    // Project skill first, then priority plugins (pstack before superpowers), then standalone user skills
    expect(ids[0]).toBe('tdd')
    expect(ids.indexOf('pstack:poteto-mode')).toBeLessThan(ids.indexOf('superpowers:systematic-debugging'))
    expect(ids).not.toContain('.system')
    expect(ids).not.toContain('hidden')
    expect(ids).not.toContain('other:secret-skill')

    const tdd = skills.find((s) => s.id === 'tdd')!
    expect(tdd.scope).toBe('project')
    expect(tdd.description).toBe('Project-specific strict TDD workflow.')
    expect(tdd.sources).toEqual(['project-skill', 'agents-skill'])
    expect(tdd.codexTrigger).toBe('$tdd')
    expect(tdd.claudeCommand).toBe('/tdd')

    const pstack = skills.find((s) => s.id === 'pstack:poteto-mode')!
    expect(pstack.plugin).toBe('pstack')
    expect(pstack.claudeCommand).toBe('/pstack:poteto-mode')
    expect(pstack.nativeTools).toEqual(['claude-code'])
    expect(pstack.requiresSubagents).toBe(true)

    const debug = skills.find((s) => s.id === 'superpowers:systematic-debugging')!
    expect(debug.sources).toEqual(['claude-plugin', 'gemini-plugin'])
    expect(debug.nativeTools).toEqual(['claude-code', 'antigravity', 'agy'])
    expect(debug.pathsByTool['claude-code']).toContain('claude')
    expect(debug.pathsByTool.antigravity).toContain('.gemini')
    expect(debug.requiresSubagents).toBe(false)

    const browserHarness = skills.find((s) => s.id === 'browser-harness')!
    expect(browserHarness.description).toBe('Multi-line description for browser verification.')
    expect(browserHarness.nativeTools).toEqual(['codex'])

    const shipCheck = skills.find((s) => s.id === 'ship-check')!
    expect(shipCheck.claudeCommand).toBe('/ship-check')
    expect(shipCheck.nativeTools).toEqual(['claude-code'])

    // Stripped IPC summary must contain zero host filesystem paths
    const summary = stripExecutionSkillPaths(pstack)
    expect('skillPath' in summary).toBe(false)
    expect('pathsByTool' in summary).toBe(false)
    expect(JSON.stringify(summary)).not.toContain(home)

    // Lookup strips leading / or $ prefixes
    expect(resolveExecutionSkillById('/pstack:poteto-mode', { homeDir: home })?.id).toBe('pstack:poteto-mode')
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
})
