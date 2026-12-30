// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLDivElement, HTMLInputElement, HTMLSelectElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  ExecutionSkillSummary,
  ProjectRecord
} from '../src/shared/types'

declare const window: Window
const { document } = window

const SAMPLE_SKILLS: ExecutionSkillSummary[] = [
  {
    id: 'repo-audit',
    name: 'repo-audit',
    description: 'Project-specific repository release audit.',
    plugin: null,
    scope: 'project',
    nativeTools: ['codex', 'antigravity', 'agy', 'opencode', 'deepseek-harness'],
    requiresSubagents: false
  },
  {
    id: 'acme:orchestration',
    name: 'orchestration',
    description: 'Multi-agent end-to-end delivery workflow.',
    plugin: 'acme',
    scope: 'user',
    nativeTools: ['claude-code'],
    requiresSubagents: true
  },
  {
    id: 'tdd',
    name: 'tdd',
    description: 'Red-green-refactor test-driven development.',
    plugin: null,
    scope: 'user',
    nativeTools: ['codex', 'antigravity', 'agy', 'opencode', 'deepseek-harness'],
    requiresSubagents: false
  },
  {
    id: 'codex-only',
    name: 'codex-only',
    description: 'Codex local skill.',
    plugin: null,
    scope: 'user',
    nativeTools: ['codex'],
    requiresSubagents: false
  },
  {
    id: 'superpowers:subagent-driven-development',
    name: 'subagent-driven-development',
    description: 'Execute plans using parallel subagents.',
    plugin: 'superpowers',
    scope: 'user',
    nativeTools: ['antigravity', 'agy'],
    requiresSubagents: true
  }
]

const SAMPLE_PROJECT: ProjectRecord = {
  id: 'proj-1',
  name: 'CalCode',
  rootPath: '/tmp/calcode',
  isGitRepo: true,
  executionSkill: 'tdd',
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set
  setter?.call(select, value)
  select.dispatchEvent(new window.Event('change', { bubbles: true }))
}

describe('ExecutionSkillPicker & Mobile execution skill UI', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLanguagePreference('zh-CN')
    window.localStorage.clear()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    setLanguagePreference('system')
    delete (window as unknown as { api?: unknown }).api
    vi.unstubAllGlobals()
  })

  it('groups native skills first, places non-native skills in fallback group, filters by keyword, and records recents', async () => {
    const { ExecutionSkillPicker } = await vi.importActual<{
      ExecutionSkillPicker: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ExecutionSkillPicker')

    const onChange = vi.fn()
    await act(async () => {
      root.render(
        createElement(ExecutionSkillPicker, {
          value: null,
          onChange,
          skills: SAMPLE_SKILLS,
          agentTool: 'codex'
        })
      )
    })

    const trigger = host.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement
    expect(trigger.textContent).toContain('不使用技能（标准直跑）')

    await act(async () => {
      trigger.click()
    })

    const listbox = host.querySelector('[role="listbox"]')!
    expect(listbox.textContent).toContain('项目技能')
    expect(listbox.textContent).toContain('本地技能')
    expect(listbox.textContent).toContain('其他引擎技能（将降级读取 SKILL.md）')
    // Native group appears before fallback group
    expect(listbox.textContent!.indexOf('codex-only')).toBeLessThan(
      listbox.textContent!.indexOf('其他引擎技能（将降级读取 SKILL.md）')
    )
    expect(listbox.textContent!.indexOf('其他引擎技能（将降级读取 SKILL.md）')).toBeLessThan(
      listbox.textContent!.indexOf('acme:orchestration')
    )

    // Filter by description keyword
    const searchInput = listbox.querySelector('input[type="text"]') as HTMLInputElement
    await act(async () => {
      setInputValue(searchInput, 'orchestration')
    })
    expect(listbox.textContent).toContain('acme:orchestration')
    expect(listbox.textContent).not.toContain('codex-only')

    // Click matched option -> updates onChange and localStorage recents
    const option = Array.from(listbox.querySelectorAll('button[role="option"]')).find((btn) =>
      btn.textContent?.includes('acme:orchestration')
    ) as HTMLButtonElement
    await act(async () => {
      option.click()
    })
    expect(onChange).toHaveBeenCalledWith('acme:orchestration')
    expect(JSON.parse(window.localStorage.getItem('calcode.recent-execution-skills.v1') || '[]')).toEqual([
      'acme:orchestration'
    ])
  })

  it('shows cross-engine fallback hint, headless agy multi-subagent warning, and preserves unknown stored skills', async () => {
    const { ExecutionSkillPicker } = await vi.importActual<{
      ExecutionSkillPicker: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ExecutionSkillPicker')

    await act(async () => {
      root.render(
        createElement(ExecutionSkillPicker, {
          value: 'acme:orchestration',
          onChange: vi.fn(),
          skills: SAMPLE_SKILLS,
          agentTool: 'codex'
        })
      )
    })
    expect(host.textContent).toContain('自动降级为读取其 SKILL.md 执行')
    expect(host.textContent).not.toContain('AGY CLI 无头模式')

    // Headless agy + requiresSubagents -> amber warning
    await act(async () => {
      root.render(
        createElement(ExecutionSkillPicker, {
          value: 'superpowers:subagent-driven-development',
          onChange: vi.fn(),
          skills: SAMPLE_SKILLS,
          agentTool: 'agy'
        })
      )
    })
    expect(host.textContent).toContain('AGY CLI 无头模式可能无法展开子智能体')
    expect(host.textContent).not.toContain('自动降级为读取其 SKILL.md 执行')

    // While loading, unknown badge and hint must NOT flash
    await act(async () => {
      root.render(
        createElement(ExecutionSkillPicker, {
          value: 'custom:deleted-skill',
          onChange: vi.fn(),
          skills: [],
          loading: true,
          agentTool: 'claude-code'
        })
      )
    })
    expect(host.textContent).not.toContain('未检测到')
    expect(host.textContent).not.toContain('未在本机扫描目录中检测到')

    // Unknown stored skill ID preserved visibly once loading completes
    await act(async () => {
      root.render(
        createElement(ExecutionSkillPicker, {
          value: 'custom:deleted-skill',
          onChange: vi.fn(),
          skills: SAMPLE_SKILLS,
          loading: false,
          agentTool: 'claude-code'
        })
      )
    })
    expect(host.textContent).toContain('custom:deleted-skill')
    expect(host.textContent).toContain('未检测到')
    expect(host.textContent).toContain('未在本机扫描目录中检测到')

    // WorkflowDetails distinguishes explicit disable ('') from inherit (null)
    const { WorkflowDetails } = await vi.importActual<{
      WorkflowDetails: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/WorkflowDetails')
    await act(async () => {
      root.render(
        createElement(WorkflowDetails, {
          project: SAMPLE_PROJECT,
          binding: {
            id: 'b-1',
            provider: 'github',
            repo: 'org/calcode',
            projectId: SAMPLE_PROJECT.id,
            defaultBranch: 'main',
            enabled: true,
            trustMode: 'auto',
            listenIssues: true,
            listenPrs: false,
            listenComments: false,
            listenCi: false,
            labels: [],
            allowedHumans: [],
            allowedBots: [],
            autoCreateSession: true,
            createWorktree: true,
            executionSkill: '',
            deliveryMode: 'local_only',
            agentTool: 'codex',
            agentModel: null,
            agentEffort: null,
            defaultDurationMin: 45,
            ciUrgent: false,
            pollIntervalSec: 60,
            replyMode: 'draft',
            replyOnAccept: false,
            replyOnAttention: false,
            replyOnReady: false,
            autoSelectAgent: false,
            createdAt: 1,
            updatedAt: 1
          },
          events: [],
          executions: [],
          pendingActions: new Set(),
          onEdit: vi.fn(),
          onToggleEnabled: vi.fn(),
          onPollNow: vi.fn(),
          onDeleteBinding: vi.fn(),
          onOpenEvent: vi.fn()
        })
      )
    })
    expect(host.textContent).toContain('不使用技能（标准直跑）')
    expect(host.textContent).not.toContain('跟随项目默认（tdd）')
  })

  it('wires MobileQuickCreateSheet skill selection (inherit, explicit none, override) and MobileTaskDetailSheet read-only display', async () => {
    const { MobileQuickCreateSheet } = await vi.importActual<{
      MobileQuickCreateSheet: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileQuickCreateSheet')
    const { MobileTaskDetailSheet } = await vi.importActual<{
      MobileTaskDetailSheet: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/mobile/MobileTaskDetailSheet')

    const projectB: ProjectRecord = {
      id: 'proj-2',
      name: 'OtherRepo',
      rootPath: '/tmp/other',
      isGitRepo: true,
      executionSkill: null,
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000
    }
    const createScheduledTask = vi.fn().mockResolvedValue({ eventId: 'ev-1' })
    const listExecutionSkills = vi.fn(async (pid: string | null) =>
      pid === 'proj-2' ? SAMPLE_SKILLS.filter((s) => s.scope !== 'project') : SAMPLE_SKILLS
    )
    ;(window as unknown as { api: unknown }).api = {
      listExecutionSkills,
      createScheduledTask,
      onVoiceInputEvent: () => () => undefined,
      inspectSubtaskDelivery: vi.fn().mockResolvedValue(null)
    }

    await act(async () => {
      root.render(
        createElement(MobileQuickCreateSheet, {
          isOpen: true,
          projects: [SAMPLE_PROJECT, projectB],
          tags: [],
          agentOptions: [
            {
              tool: 'codex',
              label: 'Codex',
              enabled: true,
              detected: true,
              models: ['gpt-6.3-astra'],
              defaultModel: 'gpt-6.3-astra'
            },
            {
              tool: 'agy',
              label: 'AGY CLI',
              enabled: true,
              detected: true,
              models: [],
              defaultModel: null
            }
          ],
          onClose: vi.fn(),
          onCreated: vi.fn(),
          onToast: vi.fn()
        })
      )
    })
    expect(listExecutionSkills).toHaveBeenCalledWith(null)

    // Pick project -> fetches project-scoped skills and shows inherit option
    const selects = host.querySelectorAll('select')
    const projectSelect = selects[0] as HTMLSelectElement
    await act(async () => {
      setSelectValue(projectSelect, 'proj-1')
    })
    expect(listExecutionSkills).toHaveBeenCalledWith('proj-1')

    const titleInput = host.querySelector('#mobile-task-title') as HTMLInputElement
    await act(async () => {
      setInputValue(titleInput, 'Run TDD refactor')
    })

    // Find skill select (contains '跟随项目默认（tdd）')
    const skillSelect = Array.from(host.querySelectorAll('select')).find((sel) =>
      sel.textContent?.includes('跟随项目默认（tdd）')
    ) as HTMLSelectElement
    expect(skillSelect).toBeTruthy()
    const optgroupLabels = Array.from(skillSelect.querySelectorAll('optgroup')).map((g) => g.getAttribute('label'))
    expect(optgroupLabels).toEqual(['可用技能', '其他引擎技能（将降级读取 SKILL.md）'])

    // Case 0: inherit project default -> executionSkill omitted so WorkTaskService inherits project default
    const submitBtn = host.querySelector('button.solid') as HTMLButtonElement
    await act(async () => {
      submitBtn.click()
    })
    const inheritPayload = createScheduledTask.mock.calls[0]?.[0] as Record<string, unknown>
    expect(inheritPayload.title).toBe('Run TDD refactor')
    expect('executionSkill' in inheritPayload).toBe(false)

    // Case 1: explicit disable -> sends executionSkill: null
    await act(async () => {
      setInputValue(titleInput, 'Run without skill')
      setSelectValue(skillSelect, '__none__')
    })
    await act(async () => {
      submitBtn.click()
    })
    expect(createScheduledTask).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Run without skill', executionSkill: null })
    )

    // Case 2: explicit skill override -> sends executionSkill: 'codex-only'
    await act(async () => {
      setInputValue(titleInput, 'Run Codex Skill')
      setSelectValue(skillSelect, 'codex-only')
    })
    await act(async () => {
      submitBtn.click()
    })
    expect(createScheduledTask).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: 'Run Codex Skill', executionSkill: 'codex-only' })
    )

    // Case 3: cross-engine fallback notice on Mobile when picking Claude-only skill with Codex
    await act(async () => {
      setSelectValue(skillSelect, 'acme:orchestration')
    })
    expect(host.textContent).toContain('自动降级为读取其 SKILL.md 执行')

    // Case 3b: headless AGY CLI + subagent-heavy skill shows inline amber warning on Mobile
    const agentSelect = Array.from(host.querySelectorAll('select')).find((sel) =>
      sel.textContent?.includes('AGY CLI')
    ) as HTMLSelectElement
    expect(agentSelect).toBeTruthy()
    await act(async () => {
      setSelectValue(agentSelect, 'agy')
      setSelectValue(skillSelect, 'superpowers:subagent-driven-development')
    })
    expect(host.textContent).toContain('AGY CLI 无头模式可能无法展开子智能体')
    await act(async () => {
      setSelectValue(agentSelect, 'codex')
    })

    // Case 4: switching from Project A (with project-local skill 'repo-audit') to Project B resets stale executionSkill
    await act(async () => {
      setSelectValue(skillSelect, 'repo-audit')
    })
    await act(async () => {
      setSelectValue(projectSelect, 'proj-2')
    })
    await act(async () => {
      setInputValue(titleInput, 'Project B task')
    })
    await act(async () => {
      submitBtn.click()
    })
    const projBPayload = createScheduledTask.mock.calls.at(-1)?.[0] as Record<string, unknown>
    expect(projBPayload.title).toBe('Project B task')
    expect('executionSkill' in projBPayload).toBe(false)

    // MobileTaskDetailSheet read-only display
    const ev: CalendarEventItem = {
      eventId: 'ev-99',
      baseEventId: 'ev-99',
      occurrenceAt: 1_700_000_000_000,
      isRecurring: false,
      title: 'Inspect detail',
      startAt: 1_700_000_000_000,
      endAt: 1_700_003_600_000,
      calendarName: 'Work',
      calendarType: 'local',
      isReadOnly: false,
      allDay: false,
      projectName: 'CalCode',
      notes: ''
    }
    const auto: CalendarEventAutomation = {
      eventId: 'ev-99',
      projectId: 'proj-1',
      projectName: 'CalCode',
      projectPath: '/tmp/calcode',
      agentTool: 'claude-code',
      agentModel: null,
      agentEffort: null,
      executionSkill: 'acme:orchestration',
      autoCreateSession: true,
      createWorktree: false,
      baseBranch: null,
      status: 'pending',
      runState: null,
      updatedAt: 1_700_000_000_000
    }
    await act(async () => {
      root.render(
        createElement(MobileTaskDetailSheet, {
          view: 'calendar',
          onSchedule: vi.fn(),
          onUnschedule: vi.fn(),
          onShowInView: vi.fn(),
          target: { event: ev, automation: auto },
          isReadOnly: false,
          onClose: vi.fn(),
          onOpenSession: vi.fn(),
          onTriggerNow: vi.fn(),
          onStopTask: vi.fn(),
          onAcceptTask: vi.fn(),
          onSendFollowup: vi.fn(),
          onRescheduleEvent: vi.fn()
        })
      )
    })
    expect(host.textContent).toContain('执行技能：acme:orchestration')
  })
})
