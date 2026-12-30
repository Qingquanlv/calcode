import { describe, expect, it } from 'vitest'
import { buildCalendarSession } from '../src/main/services/agent-launcher-service'

const baseEvent = {
  eventId: 'ev-skill-1',
  title: 'Fix login timeout bug',
  projectName: 'demo-app',
  startAt: Date.now(),
  endAt: Date.now() + 3600_000,
  notes: 'Reproduce and fix the 504 timeout on login.'
}

describe('buildCalendarSession cross-engine executionSkill adapter', () => {
  it('places native Claude slash command on line 1, deduplicates preRunPrompt slash line, and enforces worktree + local_only guardrails', () => {
    const out = buildCalendarSession(baseEvent, {
      tool: 'claude-code',
      worktreeBranch: 'fix/login-timeout',
      worktreePath: '/tmp/wt-login',
      baseBranch: 'main',
      preRunPrompt: '/pstack:poteto-mode\nAlways add unit tests.',
      executionSkill: {
        id: 'pstack:poteto-mode',
        claudeCommand: '/pstack:poteto-mode',
        skillPath: '/tmp/plugins/pstack/skills/poteto-mode/SKILL.md',
        nativeTools: ['claude-code']
      },
      deliveryMode: 'local_only'
    })

    const lines = out.prompt.split('\n')
    expect(lines[0]).toBe('/pstack:poteto-mode')
    // Must not duplicate /pstack:poteto-mode when also present in preRunPrompt
    expect(lines.filter((l) => l === '/pstack:poteto-mode')).toHaveLength(1)
    expect(out.systemPrompt).toContain('git worktree add')
    expect(out.systemPrompt).toContain('git push')
    expect(out.systemPrompt).toContain('Always add unit tests.')
  })

  it('falls back to SKILL.md read directive in systemPrompt for Claude when skill has no Claude slash command', () => {
    const out = buildCalendarSession(baseEvent, {
      tool: 'claude-code',
      executionSkill: {
        id: 'browser-harness',
        claudeCommand: null,
        codexTrigger: '$browser-harness',
        skillPath: '/tmp/codex-skills/browser-harness/SKILL.md',
        nativeTools: ['codex']
      }
    })

    expect(out.prompt.startsWith('/')).toBe(false)
    expect(out.systemPrompt).toContain('/tmp/codex-skills/browser-harness/SKILL.md')
    expect(out.systemPrompt).toContain('browser-harness')
  })

  it('preserves Codex title on line 1, places $skill on line 2, and includes SKILL.md fallback', () => {
    const out = buildCalendarSession(baseEvent, {
      tool: 'codex',
      worktreeBranch: 'fix/login-timeout',
      worktreePath: '/tmp/wt-login',
      executionSkill: {
        id: 'tdd',
        codexTrigger: '$tdd',
        skillPath: '/tmp/agents/skills/tdd/SKILL.md',
        nativeTools: ['codex']
      },
      deliveryMode: 'create_pr'
    })

    const lines = out.prompt.split('\n')
    expect(lines[0]).toContain('[demo-app] Fix login timeout bug')
    expect(lines[1]).toBe('$tdd')
    expect(out.prompt).toContain('/tmp/agents/skills/tdd/SKILL.md')
    expect(out.prompt).toContain('git worktree add')
    expect(out.prompt).toContain('CalCode 宿主流水线统一执行')
    expect(out.systemPrompt).toBeNull()
  })

  it('injects explicit SKILL.md directive for AGY Client and cross-engine Codex skills', () => {
    const agyOut = buildCalendarSession(baseEvent, {
      tool: 'antigravity',
      executionSkill: {
        id: 'superpowers:systematic-debugging',
        skillPath: '/tmp/claude/superpowers/SKILL.md',
        pathsByTool: {
          'claude-code': '/tmp/claude/superpowers/SKILL.md',
          antigravity: '/tmp/gemini/superpowers/SKILL.md'
        },
        nativeTools: ['claude-code', 'antigravity', 'agy']
      }
    })
    expect(agyOut.prompt.split('\n')[0]).toContain('superpowers:systematic-debugging')
    expect(agyOut.prompt.split('\n')[0]).toContain('/tmp/gemini/superpowers/SKILL.md')

    // Cross-engine fallback on Codex (Claude-only pstack with codexTrigger: null)
    const codexCross = buildCalendarSession(baseEvent, {
      tool: 'codex',
      executionSkill: {
        id: 'pstack:poteto-mode',
        claudeCommand: '/pstack:poteto-mode',
        codexTrigger: null,
        skillPath: '/tmp/claude/pstack/poteto-mode/SKILL.md',
        nativeTools: ['claude-code']
      }
    })
    const codexLines = codexCross.prompt.split('\n')
    expect(codexLines[0]).toContain('[demo-app] Fix login timeout bug')
    expect(codexLines[1]).toContain('pstack:poteto-mode')
    expect(codexLines[1]).toContain('/tmp/claude/pstack/poteto-mode/SKILL.md')
  })

  it('handles uninstalled/unresolved skill IDs cleanly with a soft directive', () => {
    const out = buildCalendarSession(baseEvent, {
      tool: 'opencode',
      executionSkill: { id: 'pstack:poteto-mode' }
    })
    expect(out.prompt).toContain('pstack:poteto-mode')
  })
})
