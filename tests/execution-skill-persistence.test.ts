import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { executeCalCodeTool } from '../src/main/services/calcode-tools'
import { WorkTaskService } from '../src/main/services/work-task-service'
import {
  areAutomationSnapshotsEqual,
  automationInputToSnapshot,
  automationToSnapshot
} from '../src/renderer/src/utils/calendar-undo'
import { bindingDraft, bindingInput } from '../src/renderer/src/utils/automation-binding'

describe('Execution skill persistence, inheritance, and undo snapshots', () => {
  it('persists executionSkill across projects, bindings, and calendar automations with Task > Binding > Project inheritance and explicit null override', () => {
    const db = new AppCacheDb(':memory:')
    try {
      const proj = db.upsertProjectByPath('/Users/dev/demo-repo', 'demo-repo')
      const updatedProj = db.updateProjectWorkflow(proj.id, {
        executionSkill: 'superpowers:brainstorming',
        preRunPrompt: 'Run npm test',
        deliveryMode: 'local_only'
      })
      expect(updatedProj?.executionSkill).toBe('superpowers:brainstorming')
      expect(db.getProjectById(proj.id)?.executionSkill).toBe('superpowers:brainstorming')

      // Repository binding can override project default, leave null to inherit, or set '' to explicitly disable
      const bindingOverride = db.upsertGithubBinding({
        provider: 'github',
        repo: 'org/demo-repo',
        projectId: proj.id,
        executionSkill: 'code-review',
        deliveryMode: 'create_pr'
      })
      expect(bindingOverride.executionSkill).toBe('code-review')

      const bindingInherit = db.upsertGithubBinding({
        provider: 'github',
        repo: 'org/demo-repo-2',
        allowDuplicateRepo: true,
        projectId: proj.id,
        executionSkill: null,
        deliveryMode: 'local_only'
      })
      expect(bindingInherit.executionSkill).toBeNull()

      const bindingDisabled = db.upsertGithubBinding({
        provider: 'github',
        repo: 'org/demo-repo-3',
        allowDuplicateRepo: true,
        projectId: proj.id,
        executionSkill: '',
        deliveryMode: 'local_only'
      })
      expect(bindingDisabled.executionSkill).toBe('')

      const workTaskService = new WorkTaskService({ cache: db })
      const now = Date.now() + 60_000

      // 1. Task with undefined executionSkill inherits project default
      const inheritedFromProject = workTaskService.createScheduledTask({
        title: 'Inherit project skill',
        projectId: proj.id,
        agentTool: 'codex',
        startAt: now,
        endAt: now + 3600_000
      })
      expect(inheritedFromProject.automation.executionSkill).toBe('superpowers:brainstorming')

      // 2. Task linked to binding inherits binding override
      const inheritedFromBinding = workTaskService.createScheduledTask({
        title: 'Inherit binding skill',
        projectId: proj.id,
        bindingId: bindingOverride.id,
        agentTool: 'claude-code',
        startAt: now,
        endAt: now + 3600_000
      })
      expect(inheritedFromBinding.automation.executionSkill).toBe('code-review')

      // 3. Task linked to binding with null skill falls back to project default
      const fallbackToProject = workTaskService.createScheduledTask({
        title: 'Binding null falls back to project',
        projectId: proj.id,
        bindingId: bindingInherit.id,
        agentTool: 'codex',
        startAt: now,
        endAt: now + 3600_000
      })
      expect(fallbackToProject.automation.executionSkill).toBe('superpowers:brainstorming')

      // 3b. Task linked to binding with '' explicitly disables project default
      const disabledByBinding = workTaskService.createScheduledTask({
        title: 'Binding empty string disables project skill',
        projectId: proj.id,
        bindingId: bindingDisabled.id,
        agentTool: 'codex',
        startAt: now,
        endAt: now + 3600_000
      })
      expect(disabledByBinding.automation.executionSkill).toBeNull()

      // 4. Task with explicit null disables project default cleanly
      const explicitlyDisabled = workTaskService.createScheduledTask({
        title: 'Explicit disable skill',
        projectId: proj.id,
        agentTool: 'codex',
        executionSkill: null,
        startAt: now,
        endAt: now + 3600_000
      })
      expect(explicitlyDisabled.automation.executionSkill).toBeNull()
      expect(db.getCalendarAutomation(explicitlyDisabled.event.eventId)?.executionSkill).toBeNull()

      // 5. Task with explicit skill overrides both binding and project
      const explicitOverride = workTaskService.createScheduledTask({
        title: 'Explicit override',
        projectId: proj.id,
        bindingId: bindingOverride.id,
        agentTool: 'antigravity',
        executionSkill: 'superpowers:systematic-debugging',
        startAt: now,
        endAt: now + 3600_000
      })
      expect(explicitOverride.automation.executionSkill).toBe('superpowers:systematic-debugging')

      // 6. Undo/redo snapshot preserves executionSkill and detects changes
      const snapA = automationToSnapshot(explicitOverride.automation)
      const snapB = automationInputToSnapshot(
        {
          ...snapA!,
          executionSkill: null
        },
        explicitOverride.automation
      )
      expect(snapA?.executionSkill).toBe('superpowers:systematic-debugging')
      expect(snapB?.executionSkill).toBeNull()
      expect(areAutomationSnapshotsEqual(snapA, snapB)).toBe(false)

      // 7. Automation binding draft/input roundtrip preserves explicit override, inherit (null), and explicit disable ('')
      const draft = bindingDraft(bindingOverride, proj.id)
      expect(draft.executionSkill).toBe('code-review')
      const outInput = bindingInput(
        { ...draft, executionSkill: 'tdd' },
        [bindingOverride],
        [updatedProj!]
      )
      expect(outInput.executionSkill).toBe('tdd')
      const disabledDraft = bindingDraft(bindingDisabled, proj.id)
      expect(disabledDraft.executionSkill).toBe('')
      const disabledInput = bindingInput(
        disabledDraft,
        [bindingDisabled],
        [updatedProj!]
      )
      expect(disabledInput.executionSkill).toBe('')
      // Switching to a project without a default skill normalizes '' back to null so future defaults inherit cleanly
      const projNoDefault = db.upsertProjectByPath('/Users/dev/no-default', 'no-default')
      const normalizedInput = bindingInput(
        { ...disabledDraft, projectId: projNoDefault.id },
        [bindingDisabled],
        [updatedProj!, projNoDefault]
      )
      expect(normalizedInput.executionSkill).toBeNull()
    } finally {
      db.close()
    }
  })

  it('supports list_execution_skills and explicit/inherited/disabled executionSkill in Chief-of-Staff tools', async () => {
    const db = new AppCacheDb(':memory:')
    const tempProject = mkdtempSync(join(tmpdir(), 'calcode-cos-skill-'))
    try {
      mkdirSync(join(tempProject, '.agents', 'skills', 'custom-verify'), { recursive: true })
      writeFileSync(
        join(tempProject, '.agents', 'skills', 'custom-verify', 'SKILL.md'),
        '---\nname: custom-verify\ndescription: Project local verification skill.\n---\n',
        'utf8'
      )
      const proj = db.upsertProjectByPath(tempProject, 'demo-cos')
      db.updateProjectWorkflow(proj.id, { executionSkill: 'custom-verify' })
      const workTaskService = new WorkTaskService({ cache: db })
      const nowMs = Date.now()
      const ctx = {
        cache: db,
        settingsStore: { getSettings: () => ({}), getDefaultWriteCalendar: () => 'Work' } as never,
        workTaskService,
        nowMs,
        calendarActions: [],
        undoEntries: [],
        createdCalendarEventIds: [] as string[]
      }

      const listed = await executeCalCodeTool(
        'list_execution_skills',
        { projectId: proj.id, query: 'custom-verify' },
        ctx as never
      )
      expect(listed.ok).toBe(true)
      const listResult = listed.result as {
        projectDefaultSkill: string | null
        skills: Array<{ id: string; skillPath?: string }>
      }
      expect(listResult.projectDefaultSkill).toBe('custom-verify')
      expect(listResult.skills.some((s) => s.id === 'custom-verify')).toBe(true)
      expect(listResult.skills.every((s) => !('skillPath' in s))).toBe(true)

      // Omitting executionSkill inherits project default
      const inherited = await executeCalCodeTool(
        'submit_automation_task',
        { title: 'Auto inherit task', projectId: proj.id, agentTool: 'codex' },
        ctx as never
      )
      expect(inherited.ok).toBe(true)
      const inheritedId = ctx.createdCalendarEventIds[0]
      expect(db.getCalendarAutomation(inheritedId)?.executionSkill).toBe('custom-verify')

      // Explicit skill overrides project default
      const overridden = await executeCalCodeTool(
        'submit_automation_task',
        {
          title: 'Explicit skill task',
          projectId: proj.id,
          agentTool: 'claude-code',
          executionSkill: 'superpowers:brainstorming'
        },
        ctx as never
      )
      expect(overridden.ok).toBe(true)
      const overriddenId = ctx.createdCalendarEventIds[1]
      expect(db.getCalendarAutomation(overriddenId)?.executionSkill).toBe('superpowers:brainstorming')

      // Empty string in create_calendar_event explicitly disables project default
      const startIso = new Date(nowMs + 3600_000).toISOString()
      const endIso = new Date(nowMs + 7200_000).toISOString()
      const disabled = await executeCalCodeTool(
        'create_calendar_event',
        {
          title: 'Disabled skill event',
          projectId: proj.id,
          agentTool: 'codex',
          startAt: startIso,
          endAt: endIso,
          executionSkill: ''
        },
        ctx as never
      )
      expect(disabled.ok).toBe(true)
      const disabledId = ctx.createdCalendarEventIds[2]
      expect(db.getCalendarAutomation(disabledId)?.executionSkill).toBeNull()
    } finally {
      db.close()
      rmSync(tempProject, { recursive: true, force: true })
    }
  })
})
