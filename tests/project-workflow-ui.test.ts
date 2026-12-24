import { describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { setLanguagePreference } from '../src/shared/i18n'
import type {
  GithubTriggerBinding,
  ProjectRecord,
  SubtaskDeliverySnapshot
} from '../src/shared/types'
import { bindingDraft, bindingInput } from '../src/renderer/src/utils/automation-binding'
import {
  deliveryModeLabel,
  formatProjectRemoteBadge,
  projectRequiresWorktree,
  summarizeProjectWorkflow
} from '../src/renderer/src/utils/project-workflow'

const baseProject: ProjectRecord = {
  id: 'proj-1',
  name: 'calcode',
  rootPath: '/tmp/workspace/calcode',
  isGitRepo: true,
  preRunPrompt: 'Keep PRs focused and small.',
  deliveryMode: 'create_pr',
  remoteSource: {
    provider: 'github',
    repo: 'acme/calcode',
    remoteUrl: 'git@github.com:acme/calcode.git'
  },
  createdAt: 1000,
  updatedAt: 2000
}

const baseBinding: GithubTriggerBinding = {
  id: 'ghb-1',
  provider: 'github',
  repo: 'acme/calcode',
  projectId: 'proj-1',
  projectName: 'calcode',
  projectPath: '/tmp/workspace/calcode',
  defaultBranch: 'main',
  enabled: true,
  trustMode: 'auto',
  listenIssues: true,
  listenPrs: true,
  listenComments: true,
  listenCi: false,
  labels: [],
  allowedHumans: ['alice'],
  allowedBots: [],
  autoCreateSession: true,
  createWorktree: true,
  preRunPrompt: 'Run npm run check before finishing.',
  deliveryMode: 'create_pr',
  agentTool: 'codex',
  agentModel: null,
  agentEffort: null,
  defaultDurationMin: 45,
  ciUrgent: true,
  pollIntervalSec: 180,
  baselineAt: 1000,
  lastPollAt: 1500,
  lastCiStateJson: null,
  lastError: null,
  createdAt: 1000,
  updatedAt: 2000
}

describe('project workflow UI & Pure-CI 4-hook controls', () => {
  it('computes worktree lock, remote badges, and read-only workflow summaries', () => {
    try {
      setLanguagePreference('zh-CN')
      expect(projectRequiresWorktree({ deliveryMode: 'local_only' })).toBe(false)
      expect(projectRequiresWorktree({ deliveryMode: 'push' })).toBe(true)
      expect(projectRequiresWorktree({ deliveryMode: 'create_pr' })).toBe(true)
      expect(deliveryModeLabel('local_only')).toBe('无（仅保留本地改动）')
      expect(deliveryModeLabel('push')).toBe('自动 Commit & Push')
      expect(deliveryModeLabel('create_pr')).toBe('自动推送并创建 PR/MR')
      expect(formatProjectRemoteBadge(baseProject.remoteSource)).toBe('GitHub · acme/calcode')
      expect(
        formatProjectRemoteBadge({
          provider: 'gitlab',
          host: 'gitlab.corp.internal',
          repo: 'team/app',
          remoteUrl: 'git@gitlab.corp.internal:team/app.git'
        })
      ).toBe('GitLab (gitlab.corp.internal) · team/app')

      expect(summarizeProjectWorkflow(baseProject)).toEqual([
        '含执行前补充 Prompt',
        '执行后：自动推送并创建 PR/MR'
      ])
    } finally {
      setLanguagePreference('system')
    }
  })

  it('requires projectId and enforces createWorktree=true in bindingInput based on binding deliveryMode', () => {
    expect(() =>
      bindingInput({ ...bindingDraft(), repo: 'acme/calcode', projectId: null }, [], [baseProject])
    ).toThrow('请绑定本地项目文件夹')

    const draft = {
      ...bindingDraft(),
      repo: 'acme/calcode',
      projectId: baseProject.id,
      deliveryMode: 'create_pr' as const,
      preRunPrompt: '  Follow AGENTS.md  ',
      createWorktree: false
    }
    const input = bindingInput(draft, [], [baseProject])
    expect(input.createWorktree).toBe(true)
    expect(input.deliveryMode).toBe('create_pr')
    expect(input.preRunPrompt).toBe('Follow AGENTS.md')
    expect(input).not.toHaveProperty('allowAutoMerge')
    expect(input).not.toHaveProperty('deliveryRules')

    const localInput = bindingInput(
      {
        ...bindingDraft(),
        repo: 'acme/local',
        projectId: baseProject.id,
        deliveryMode: 'local_only',
        createWorktree: false
      },
      [],
      [baseProject]
    )
    expect(localInput.createWorktree).toBe(false)
    expect(localInput.deliveryMode).toBe('local_only')
  })

  const unlinkedBinding: GithubTriggerBinding = {
    ...baseBinding,
    id: 'ghb-unlinked',
    repo: 'acme/external-only',
    projectId: null,
    projectName: null,
    projectPath: null
  }

  async function workflowRenderer() {
    const { ProjectWorkflowSettings } = await vi.importActual<{
      ProjectWorkflowSettings: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ProjectWorkflowSettings')

    return (extra?: Record<string, unknown>) =>
      renderToStaticMarkup(
        createElement(ProjectWorkflowSettings, {
          projects: [baseProject],
          bindings: [baseBinding, unlinkedBinding],
          events: [],
          searchQuery: '',
          nowMs: 2500,
          polling: false,
          pendingActions: new Set<string>(),
          initialExpandedManualProjectIds: [baseProject.id],
          onPickProject: vi.fn(),
          onSaveProjectWorkflow: vi.fn(),
          onDeleteProject: vi.fn(),
          onOpenBindingEditor: vi.fn(),
          onPollNow: vi.fn(),
          onToggleAutoCalendar: vi.fn(),
          onJumpToCalendar: vi.fn(),
          ...extra
        })
      )
  }

  it('filters linked and unlinked workflows without replacing the open editor or workflow details', async () => {
    const render = await workflowRenderer()
    const linked = { ...baseBinding, name: 'Issue triage' }
    const unlinked = {
      ...unlinkedBinding,
      name: 'Release review',
      agentTool: 'claude-code',
      preRunPrompt: 'Update the changelog.'
    } satisfies GithubTriggerBinding
    const search = (searchQuery: string) => {
      const html = render({ searchQuery, bindings: [linked, unlinked] })
      const nav = html.match(/<nav\b.*?<\/nav>/s)?.[0] ?? ''
      const editor = html.replace(nav, '')
      expect(editor).toContain('<textarea')
      expect(editor).toContain(baseProject.name)
      return nav
    }
    for (const query of ['workspace', 'focused']) {
      expect(search(query)).toContain(baseProject.name)
    }
    for (const query of [' TRIAGE ', 'acme/calcode', 'Codex', 'npm run check']) {
      const nav = search(query)
      expect(nav).toContain(linked.name)
      expect(nav).not.toContain(unlinked.name)
    }
    for (const query of ['release review', 'acme/external-only', 'Claude Code', 'changelog']) {
      const nav = search(query)
      expect(nav).toContain(unlinked.name)
      expect(nav).not.toContain(baseProject.name)
    }
    const details = render({
      bindings: [linked, unlinked],
      searchQuery: 'no matching workflow',
      initialView: { kind: 'flow', projectId: baseProject.id, flowId: linked.id, editing: false }
    })
    expect(details.replace(/<nav\b.*?<\/nav>/s, '')).toContain(linked.name)
  })

  it('distinguishes unnamed workflows on one repository by their event types', async () => {
    const render = await workflowRenderer()
    const issue = { ...baseBinding, listenPrs: false, listenComments: false }
    const review = { ...issue, id: 'review', listenIssues: false, listenPrs: true }
    const html = render({ bindings: [issue, review] })
    const nav = html.match(/<nav\b.*?<\/nav>/s)?.[0] ?? ''
    const labels = nav.match(/<button\b.*?<\/button>/gs)?.map((button) => button.replace(/<[^>]*>/g, ''))
    expect(labels).toContain('acme/calcodeIssue')
    expect(labels).toContain('acme/calcodePR')
  })

  it('keeps same-name workflow identities visible in navigation and the collapsed header after filtering', async () => {
    const render = await workflowRenderer()
    const github = { ...baseBinding, name: 'Repair', listenPrs: false, listenComments: false }
    const gitlab = { ...github, id: 'gitlab', provider: 'gitlab' as const, host: 'gitlab.com' }
    const check = (bindings: GithubTriggerBinding[], selected: GithubTriggerBinding, expected: string, searchQuery = '') => {
      const html = render({
        bindings, searchQuery,
        initialView: { kind: 'flow', projectId: selected.projectId, flowId: selected.id, editing: false }
      })
      const nav = html.match(/<nav\b.*?<\/nav>/s)?.[0] ?? ''
      const current = nav.match(/<button\b[^>]*aria-current="true".*?<\/button>/s)?.[0] ?? ''
      const heading = html.match(/<h2\b.*?<\/h2>/s)?.[0] ?? ''
      for (const element of [current, heading]) {
        expect(element.replace(/<[^>]*>/g, '')).toBe(selected.name + expected)
      }
    }
    check([github, gitlab], github, 'GitHub')
    check([github, gitlab], gitlab, 'GitLab', 'gitlab')
    check([github, { ...github, id: 'mirror', repo: 'acme/mirror' }], github, github.repo)
    check([gitlab, { ...gitlab, id: 'local', host: 'git.example.com' }], gitlab, 'gitlab.com/acme/calcode')
    check([github, { ...github, id: 'pr', listenPrs: true, listenIssues: false }], github, 'Issue')
    check([github, { ...github, id: 'twin' }], github, 'Issue · #1')
    check([github, { ...gitlab, projectId: null }], github, '')
    const orphan = { ...gitlab, projectId: null }
    check([{ ...github, projectId: 'removed' }, orphan], orphan, 'GitLab', 'gitlab')
  })

  it('opens only the active project by default and puts manual task settings behind one action', async () => {
    const render = await workflowRenderer()
    const projects = [baseProject, { ...baseProject, id: 'proj-2', name: 'notes' }]
    const initialView = { kind: 'flow', projectId: baseProject.id, flowId: 'manual', editing: false }
    try {
      setLanguagePreference('zh-CN')
      const html = render({
        projects, initialView,
        executions: [{
          eventId: 'manual-run',
          title: 'Release notes',
          startAt: 1_700_000_000_000,
          automation: { projectId: baseProject.id, runState: 'completed' }
        }]
      })
      const nav = html.match(/<nav\b.*?<\/nav>/s)?.[0] ?? ''
      expect(nav).toContain('notes')
      expect(nav.match(/>手动任务</g)).toHaveLength(1)
      expect(nav).toContain('aria-expanded="false"')
      expect(html).toContain('任务设置')
      expect(html).toContain('最近运行')
      expect(html).not.toContain('内置 · 不可删除')
      expect(html).not.toContain(baseProject.preRunPrompt)
      const row = html.match(/<li\b.*?<\/li>/s)?.[0] ?? ''
      expect(row).toContain('Release notes')
      expect(row).toContain('已完成')
      expect(row.match(/title="查看日历"/g)).toHaveLength(1)

      const matches = render({ projects, initialView, searchQuery: 'notes' })
      const filtered = matches.match(/<nav\b.*?<\/nav>/s)?.[0] ?? ''
      expect(filtered).toContain('aria-expanded="true"')
      expect(filtered).toContain('手动任务')
    } finally {
      setLanguagePreference('system')
    }
  })

  it('renders ProjectWorkflowSettings with listener-scoped Manual + external configs in zh-CN and en', async () => {
    const render = await workflowRenderer()
    try {
      setLanguagePreference('zh-CN')
      const zhManualEditHtml = render()
      expect(zhManualEditHtml).toContain('项目与工作流')
      expect(zhManualEditHtml).toContain('新建项目')
      expect(zhManualEditHtml).toContain('手动任务')
      expect(zhManualEditHtml).not.toContain('>Manual<')
      expect(zhManualEditHtml).toContain('任务设置')
      expect(zhManualEditHtml).toContain('执行前提示词')
      expect(zhManualEditHtml).not.toContain('>交付<')
      expect(zhManualEditHtml).not.toContain('自动推送并创建 PR/MR')
      expect(zhManualEditHtml).not.toContain('Worktree 初始化命令')
      expect(zhManualEditHtml).not.toContain('执行后本地快筛命令')
      expect(zhManualEditHtml).not.toContain('门禁通过后交付动作')
      expect(zhManualEditHtml).toContain('acme/external-only')
      expect(zhManualEditHtml).toContain('未关联项目的外部工作流')

      const zhProjectHtml = render({
        initialExpandedManualProjectIds: undefined,
        initialView: { kind: 'project', projectId: baseProject.id, editing: false }
      })
      expect(zhProjectHtml).toContain('项目配置')
      expect(zhProjectHtml).toContain('新建工作流')
      expect(zhProjectHtml).toContain('GitHub · acme/calcode')
      expect(zhProjectHtml).toContain('无（仅保留本地改动） · 含执行前补充 Prompt')
      expect(zhProjectHtml).not.toContain('自动推送并创建 PR/MR')
      expect(zhProjectHtml).not.toContain('全部事件')
      expect(zhProjectHtml).not.toContain('全部来源')
      const multi = render({
        bindings: [baseBinding, { ...baseBinding, id: 'other', provider: 'gitlab', repo: 'other/demo' }],
        initialView: { kind: 'project', projectId: baseProject.id, editing: false }
      })
      expect(multi).toContain('全部来源')
      expect(multi).toContain('全部事件')
      expect(multi).toContain('GitLab')
      expect(multi).toContain('other/demo')

      setLanguagePreference('en')
      const enHtml = render()
      expect(enHtml).toContain('Projects &amp; Workflows')
      expect(enHtml).toContain('Manual tasks')
      expect(enHtml).toContain('Task settings')
      expect(enHtml).toContain('Pre-run prompt')
      expect(enHtml).not.toContain('>Delivery<')
      expect(enHtml).not.toMatch(/\p{Script=Han}/u)

      const enProjectHtml = render({
        initialExpandedManualProjectIds: undefined,
        initialView: { kind: 'project', projectId: baseProject.id, editing: false }
      })
      expect(enProjectHtml).toContain('Project config')
      expect(enProjectHtml).toContain('New workflow')
      expect(enProjectHtml).not.toMatch(/\p{Script=Han}/u)

      const pausedHtml = render({
        bindings: [{ ...baseBinding, provider: 'gitlab', enabled: false, trustMode: 'off' }],
        initialView: { kind: 'flow', projectId: baseProject.id, flowId: baseBinding.id, editing: false }
      })
      expect(pausedHtml).toContain('GitLab · Issue / MR / Comment')
      expect(pausedHtml).toContain('Paused')
      expect(pausedHtml).toContain('Workflow settings')
      expect(pausedHtml).not.toMatch(/\p{Script=Han}/u)
      const fetch = pausedHtml.match(/<button\b.*?<\/button>/gs)?.find((button) => button.includes('Fetch'))
      expect(fetch).toContain('disabled=""')
    } finally {
      setLanguagePreference('system')
    }
  })

  it('renders single-page AutomationView with 0 tabs and omits retired allowAutoMerge from AutomationSettings', async () => {
    const { AutomationView } = await vi.importActual<{
      AutomationView: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/AutomationView')
    const { AutomationSettings } = await vi.importActual<{
      AutomationSettings: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/AutomationSettings')

    try {
      setLanguagePreference('zh-CN')
      const viewHtml = renderToStaticMarkup(
        createElement(AutomationView, {
          nowMs: Date.UTC(2026, 11, 22, 10, 0),
          onJumpToCalendar: vi.fn(),
          onJumpToTasks: vi.fn(),
          onOpenMainChat: vi.fn(),
          onToast: vi.fn()
        })
      )
      expect(viewHtml).toContain('>自动化<')
      expect(viewHtml).not.toContain('运行监控')
      expect(viewHtml).not.toContain('事件流')
      expect(viewHtml).not.toContain('调度设置')
      expect(viewHtml).not.toContain('仓库来源')

      const settingsHtml = renderToStaticMarkup(
        createElement(AutomationSettings, {
          active: true,
          snapshot: {
            authStatus: { installed: true, authenticated: true, account: 'alice', ghPath: 'gh', scopes: [] },
            gitlabAuthStatuses: [],
            bindings: [baseBinding],
            events: [],
            executions: [],
            observingCount: 0,
            queue: { runningGlobal: 0, maxGlobalRunning: 3, queuedGlobal: 0 },
            config: {
              rules: [],
              dispatchPaused: false,
              workdayStartHour: 9,
              workdayStartMin: 30,
              workdayEndHour: 21,
              workdayEndMin: 0,
              defaultDurationMin: 45,
              maxGlobalRunning: 3,
              maxPerRepoRunning: 1
            },
            lastPollAt: null
          },
          visibleBindings: [baseBinding],
          editing: baseBinding,
          onEdit: vi.fn(),
          clearSearch: vi.fn(),
          runAction: vi.fn(),
          pendingActions: new Set<string>(),
          query: '',
          onToast: vi.fn()
        })
      )
      expect(settingsHtml).not.toContain('auto-merge')
      expect(settingsHtml).not.toContain('仓库交付与合并规则')
      expect(settingsHtml).toContain('执行前补充 Prompt')
      expect(settingsHtml).toContain('执行后补充动作')
      expect(settingsHtml).toContain('请选择本地项目文件夹')
      expect(settingsHtml).not.toContain('暂不绑定本地文件夹')
    } finally {
      setLanguagePreference('system')
    }
  })

  it('locks createWorktree for saved create_pr flow subtasks without rendering post-run deliveryMode picker in CalendarEventModal', async () => {
    const { CalendarEventModal } = await vi.importActual<{
      CalendarEventModal: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarEventModal')

    try {
      setLanguagePreference('zh-CN')
      const html = renderToStaticMarkup(
        createElement(CalendarEventModal, {
          isOpen: true,
          mode: 'edit',
          initialEvent: {
            eventId: 'ev-1',
            title: 'Implement hooks',
            startAt: Date.UTC(2026, 11, 22, 10, 0),
            endAt: Date.UTC(2026, 11, 22, 11, 0),
            allDay: false,
            notes: '',
            calendarName: 'Work',
            projectName: 'calcode',
            isReadOnly: false,
            isRecurring: false
          },
          initialAutomation: {
            eventId: 'ev-1',
            projectId: baseProject.id,
            projectName: baseProject.name,
            projectPath: baseProject.rootPath,
            agentTool: 'codex',
            autoCreateSession: true,
            createWorktree: false,
            baseBranch: 'main',
            deliveryMode: 'create_pr',
            preRunPrompt: 'Keep PRs focused and small.',
            status: 'pending'
          },
          projects: [baseProject],
          calendars: [{ name: 'Work', isWritable: true, color: '#245BDB' }],
          defaultWriteCalendar: 'Work',
          workTasks: [],
          agentLaunchOptions: [],
          onPickProjectFolder: vi.fn(),
          onClose: vi.fn(),
          onCreate: vi.fn(),
          onUpdate: vi.fn(),
          onDelete: vi.fn()
        })
      )
      expect(html).toContain('去添加')
      expect(html).not.toContain('从文件夹添加')
      expect(html).toContain('已由执行后补充动作锁定')
      expect(html).not.toContain('>执行后补充动作<')
      expect(html).not.toContain('自动推送并创建 PR/MR')
    } finally {
      setLanguagePreference('system')
    }
  })

  it('renders SubtaskDeliveryBar unbound remote PR button, inline error box, and send-error-to-agent action without local check button', async () => {
    const { SubtaskDeliveryBar } = await vi.importActual<{
      SubtaskDeliveryBar: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/SubtaskDeliveryBar')

    const snapshot: SubtaskDeliverySnapshot = {
      eventId: 'ev-delivery-1',
      isRunning: false,
      deliveryMode: 'create_pr',
      remoteSource: {
        provider: 'github',
        repo: 'acme/calcode',
        remoteUrl: 'git@github.com:acme/calcode.git'
      },
      automation: {
        eventId: 'ev-delivery-1',
        projectId: baseProject.id,
        projectName: baseProject.name,
        projectPath: baseProject.rootPath,
        agentTool: 'codex',
        agentModel: null,
        agentEffort: null,
        autoCreateSession: true,
        createWorktree: true,
        baseBranch: 'main',
        worktreePath: '/tmp/wt/ev-delivery-1',
        worktreeBranch: 'calcode/task-123',
        createdSessionId: 'sess-123',
        status: 'created',
        runState: 'waiting_human',
        ciFixCount: 1,
        prCiStatus: 'failing',
        lastError: '自动创建 PR/MR 失败：gh auth expired',
        updatedAt: 2000
      },
      worktree: {
        exists: true,
        path: '/tmp/wt/ev-delivery-1',
        branch: 'calcode/task-123',
        dirtyFiles: 0,
        aheadCount: 1,
        behindCount: 0,
        headSha: 'abc1234'
      },
      pr: null,
      repoBinding: null
    }

    try {
      setLanguagePreference('zh-CN')
      const zhHtml = renderToStaticMarkup(
        createElement(SubtaskDeliveryBar, {
          eventId: snapshot.eventId,
          visible: true,
          initialSnapshot: snapshot
        })
      )
      expect(zhHtml).not.toContain('运行快筛')
      expect(zhHtml).toContain('创建 PR')
      expect(zhHtml).toContain('发报错给智能体修复')
      expect(zhHtml).toContain('gh auth expired')
      expect(zhHtml).toContain('CI: failing')
      expect(zhHtml).not.toContain('(1/2)')

      setLanguagePreference('en')
      const enHtml = renderToStaticMarkup(
        createElement(SubtaskDeliveryBar, {
          eventId: snapshot.eventId,
          visible: true,
          initialSnapshot: {
            ...snapshot,
            automation: {
              ...snapshot.automation,
              lastError: 'Automatic PR/MR creation failed: gh auth expired'
            }
          }
        })
      )
      expect(enHtml).not.toContain('Run check')
      expect(enHtml).toContain('Create PR')
      expect(enHtml).toContain('Send error to agent')
      expect(enHtml).not.toMatch(/\p{Script=Han}/u)
    } finally {
      setLanguagePreference('system')
    }
  })
})
