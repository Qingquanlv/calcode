import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { setLanguagePreference } from '../src/shared/i18n'
import type { AutomationOutboxActionResult, AutomationOutboxRecord, GithubAutomationSnapshot, GithubTriggerBinding, GithubTriggerEvent } from '../src/shared/types'
import { automationConnections, bindingDraft, bindingInput, changeBindingSource } from '../src/renderer/src/utils/automation-binding'
import { watchAutomationSnapshot } from '../src/renderer/src/utils/automation-snapshot'

describe('single-page AutomationView & ProjectWorkflowSettings', () => {
  const mkBinding = (overrides: Partial<GithubTriggerBinding> = {}): GithubTriggerBinding => ({
    id: 'binding-auto-1',
    provider: 'github',
    repo: 'acme/calcode',
    projectId: 'proj-1',
    projectName: 'calcode',
    projectPath: '/tmp/workspace/calcode',
    defaultBranch: 'main',
    enabled: true,
    trustMode: 'auto',
    replyMode: 'draft',
    listenIssues: true,
    listenPrs: true,
    listenComments: true,
    listenCi: false,
    labels: ['ai-ready'],
    allowedHumans: ['alice'],
    allowedBots: [],
    lastPollAt: 1_766_400_000_000,
    autoCreateSession: true,
    createWorktree: true,
    agentTool: 'codex',
    agentModel: null,
    agentEffort: null,
    defaultDurationMin: 45,
    ciUrgent: true,
    pollIntervalSec: 180,
    baselineAt: 0,
    lastCiStateJson: null,
    lastError: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides
  })

  function automationViewProps() {
    const baseSnapshot: GithubAutomationSnapshot = {
      config: {
        enabled: true,
        ghCliPath: 'gh',
        pollIntervalSec: 180,
        workdayStartHour: 9,
        workdayStartMin: 0,
        workdayEndHour: 18,
        workdayEndMin: 0,
        defaultDurationMin: 45,
        maxGlobalRunning: 3,
        maxPerRepoRunning: 1,
        dispatchPaused: false,
        rules: []
      },
      authStatus: { installed: true, authenticated: true, account: 'alice', ghPath: 'gh', scopes: [] },
      gitlabAuthStatuses: [],
      bindings: [mkBinding({ enabled: false, trustMode: 'off' })],
      events: [],
      tags: [],
      executions: [],
      outbox: [],
      queue: {
        dispatchPaused: false,
        runningGlobal: 0,
        queuedGlobal: 0,
        maxGlobalRunning: 3,
        maxPerRepoRunning: 1
      },
      observingCount: 5,
      lastPollAt: null
    }
    const baseProject = {
      id: 'proj-1',
      name: 'calcode',
      rootPath: '/tmp/workspace/calcode',
      isGitRepo: true,
      prepareCommand: 'pnpm install',
      preRunPrompt: null,
      defaultVerifyCommand: 'npm run check',
      deliveryMode: 'create_pr' as const,
      remoteSource: { provider: 'github' as const, repo: 'acme/calcode', remoteUrl: 'git@github.com:acme/calcode.git' },
      createdAt: 0,
      updatedAt: 0
    }
    return {
      nowMs: 1_766_400_060_000,
      initialSnapshot: baseSnapshot,
      initialProjects: [baseProject],
      onJumpToCalendar: vi.fn(),
      onJumpToTasks: vi.fn(),
      onOpenMainChat: vi.fn(),
      onToast: vi.fn()
    }
  }

  it.each([
    ['en', 'Search repos or projects', 'Slots 0/3'],
    ['zh-CN', '搜索仓库或项目', '并发 0/3']
  ] as const)('reserves space for search when the automation controls wrap in %s', async (language, label, slots) => {
    const { AutomationView } = await vi.importActual<{ AutomationView: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/AutomationView'
    )
    setLanguagePreference(language)
    onTestFinished(() => setLanguagePreference('system'))
    const html = renderToStaticMarkup(createElement(AutomationView, automationViewProps()))
    const header = html.match(/<header\b.*?<\/header>/s)?.[0] ?? ''
    expect(header).toMatch(/^<header [^>]*\bflex-wrap\b/)
    const [titleAndSearch, controls] = header.split('</search>')
    expect(titleAndSearch).toMatch(/<\/h1><\/div><search [^>]*min-w-\[192px\]/)
    expect(titleAndSearch).toContain(`placeholder="${label}"`)
    expect(html.match(/<input\b[^>]*aria-label="(?:搜索|Search )/g)).toHaveLength(1)
    const [toolbar, settings] = controls.split('role="dialog"')
    expect(toolbar).not.toContain(slots)
    expect(toolbar).not.toMatch(/GitHub|GitLab/)
    expect(settings).toContain(slots)
  })

  it('surfaces a disconnected provider without having to open settings', async () => {
    const { AutomationView } = await vi.importActual<{ AutomationView: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/AutomationView'
    )
    setLanguagePreference('zh-CN')
    onTestFinished(() => setLanguagePreference('system'))
    const props = automationViewProps()
    props.initialSnapshot.authStatus.authenticated = false
    const html = renderToStaticMarkup(createElement(AutomationView, props))
    expect(html.split('role="dialog"')[0]).toContain('GitHub 未连接')
  })

  it('renders single page with 0 tab buttons, no CreateWorkTaskModal, and conditional OutboxDraftStrip', async () => {
    const { AutomationView } = await vi.importActual<{ AutomationView: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/AutomationView'
    )
    const props = automationViewProps()
    try {
      setLanguagePreference('zh-CN')
      const html = renderToStaticMarkup(createElement(AutomationView, props))
      expect(html).toContain('>自动化<')
      expect(html).not.toContain('aria-label="自动化视图"')
      expect(html).not.toContain('运行监控')
      expect(html).not.toContain('仓库事件')
      expect(html).not.toContain('调度设置')
      expect(html).not.toContain('新建 Task')
      // Poll now button disabled when no binding has enabled && trustMode === 'auto'
      const pollAll = html.match(/<button\b.*?<\/button>/gs)?.find((button) => button.includes('拉取全部'))
      expect(pollAll).toContain('disabled=""')
      // No draft/failed outbox items -> OutboxDraftStrip absent
      expect(html).not.toContain('待审核 / 重试外部回评')
      // Paused workflow shows clear paused state rather than observing badge spam
      expect(html).toContain('已暂停')
      expect(html).not.toContain('观察中 5')

      const withDraft = renderToStaticMarkup(createElement(AutomationView, {
        ...props,
        initialSnapshot: {
          ...props.initialSnapshot,
          outbox: [{
            id: 'draft-1',
            ticketKey: 'acme/calcode#1',
            calendarEventId: null,
            triggerEventId: null,
            provider: 'github',
            host: null,
            repo: 'acme/calcode',
            targetKind: 'issue_comment',
            targetNumber: 1,
            targetCommentId: null,
            purpose: 'result',
            body: 'Review draft',
            status: 'draft',
            attempts: 0,
            nextRetryAt: null,
            lastError: null,
            sentUrl: null,
            createdAt: 1,
            updatedAt: 1
          }]
        }
      }))
      expect(withDraft).toContain('待审核 / 重试外部回评（1）')
    } finally {
      setLanguagePreference('system')
    }
  })

  it('exposes only maxGlobalRunning and pollIntervalSec in the top-bar popover and slims BindingEditor', async () => {
    const { AutomationView } = await vi.importActual<{ AutomationView: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/AutomationView'
    )
    const { BindingEditor } = await vi.importActual<{ BindingEditor: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/AutomationSettings'
    )
    const snapshot: GithubAutomationSnapshot = {
      config: {
        enabled: true,
        ghCliPath: 'gh',
        pollIntervalSec: 180,
        workdayStartHour: 9,
        workdayStartMin: 0,
        workdayEndHour: 18,
        workdayEndMin: 0,
        defaultDurationMin: 45,
        maxGlobalRunning: 3,
        maxPerRepoRunning: 1,
        dispatchPaused: false,
        rules: [{ id: 'legacy', name: 'Legacy Rule', instruction: 'old', enabled: true }]
      },
      authStatus: { installed: true, authenticated: true, account: 'alice', ghPath: 'gh', scopes: [] },
      gitlabAuthStatuses: [],
      bindings: [mkBinding()],
      events: [],
      tags: [],
      executions: [],
      outbox: [],
      queue: {
        dispatchPaused: false,
        runningGlobal: 1,
        queuedGlobal: 0,
        maxGlobalRunning: 3,
        maxPerRepoRunning: 1
      },
      observingCount: 0,
      lastPollAt: null
    }
    try {
      setLanguagePreference('zh-CN')
      const viewHtml = renderToStaticMarkup(createElement(AutomationView, {
        nowMs: 1_766_400_060_000,
        initialSnapshot: snapshot,
        initialProjects: [],
        initialPopoverOpen: true,
        onJumpToCalendar: vi.fn(),
        onJumpToTasks: vi.fn(),
        onOpenMainChat: vi.fn(),
        onToast: vi.fn()
      }))
      expect(viewHtml).toContain('并发 1/3')
      expect(viewHtml).toContain('全局并行上限')
      expect(viewHtml).toContain('轮询间隔（秒）')
      expect(viewHtml).not.toContain('工作时段开始')
      expect(viewHtml).not.toContain('单仓库并行上限')
      expect(viewHtml).not.toContain('主会话自然语言准入规则')
      expect(viewHtml).not.toContain('Legacy Rule')

      const editorHtml = renderToStaticMarkup(createElement(BindingEditor, {
        binding: mkBinding(),
        bindings: [mkBinding()],
        account: 'alice',
        onClose: vi.fn(),
        onToast: vi.fn(),
        pendingActions: new Set<string>(),
        runAction: vi.fn()
      }))
      expect(editorHtml).toContain('自动在日历上创建日程')
      expect(editorHtml).not.toContain('信任模式')
      expect(editorHtml).not.toContain('ciUrgent')
      expect(editorHtml).not.toContain('默认分支 CI 失败加急插队')
      expect(editorHtml).not.toContain('允许编排器按任务类型')
    } finally {
      setLanguagePreference('system')
    }
  })

  it('maps auto-calendar to enabled + trustMode and shows only the latest ten triggers for the selected workflow', async () => {
    const { buildToggleAutoCalendarInput, ProjectWorkflowSettings } = await vi.importActual<{
      buildToggleAutoCalendarInput: (binding: GithubTriggerBinding, enabled: boolean) => Record<string, unknown>
      ProjectWorkflowSettings: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ProjectWorkflowSettings')
    const binding = mkBinding({
      name: 'Issue triage',
      preRunPrompt: 'Follow the repository guidelines.\nRun the complete test suite before delivery.',
      lastError: 'Repository unavailable'
    })
    const sibling = mkBinding({ id: 'binding-auto-2', name: 'Review comments' })
    expect(buildToggleAutoCalendarInput(binding, true)).toMatchObject({
      id: binding.id,
      repo: binding.repo,
      enabled: true,
      trustMode: 'auto'
    })
    expect(buildToggleAutoCalendarInput(binding, false)).toMatchObject({
      id: binding.id,
      repo: binding.repo,
      enabled: false,
      trustMode: 'off'
    })

    const events = Array.from({ length: 12 }, (_, idx) => ({
      id: `ev-${idx + 1}`,
      bindingId: binding.id,
      externalId: `ext-${idx + 1}`,
      provider: 'github' as const,
      repo: binding.repo,
      kind: 'issue' as const,
      threadId: `${binding.repo}#${idx + 1}`,
      senderLogin: 'alice',
      senderType: 'human' as const,
      addressed: false,
      title: `Trigger item ${idx + 1}`,
      body: 'body',
      url: `https://github.com/acme/calcode/issues/${idx + 1}`,
      labels: [],
      status: 'scheduled' as const,
      decisionOutcome: 'accept' as const,
      decisionReason: '已排入日历',
      ruleAssessments: [],
      calendarEventIds: [`cal-${idx + 1}`],
      chatMessageId: null,
      eventAt: 1_766_400_000_000 + (idx + 1) * 1000,
      createdAt: 1_766_400_000_000 + (idx + 1) * 1000,
      updatedAt: 1_766_400_000_000 + (idx + 1) * 1000
    }))

    const comment: GithubTriggerEvent = {
      ...events[0],
      id: 'comment-123',
      externalId: 'ext-comment-123',
      threadId: `${binding.repo}#123`,
      bindingId: sibling.id,
      kind: 'comment',
      title: '#123 新评论 (alice)',
      url: 'https://github.com/acme/calcode/issues/123#issuecomment-1',
      status: 'ignored',
      decisionOutcome: 'ignore',
      decisionReason: 'Duplicate comment',
      calendarEventIds: [],
      eventAt: 1_766_400_020_000
    }
    const { initialProjects, nowMs } = automationViewProps()
    const render = (selected?: GithubTriggerBinding) =>
      renderToStaticMarkup(createElement(ProjectWorkflowSettings, {
        projects: initialProjects,
        bindings: [binding, sibling],
        events: [...events, comment],
        searchQuery: '',
        nowMs,
        polling: false,
        pendingActions: new Set<string>(),
        initialExpandedLogIds: selected && [selected.id],
        onPickProject: vi.fn(),
        onSaveProjectWorkflow: vi.fn(),
        onDeleteProject: vi.fn(),
        onOpenBindingEditor: vi.fn(),
        onPollNow: vi.fn(),
        onToggleAutoCalendar: vi.fn(),
        onJumpToCalendar: vi.fn()
      }))
    try {
      setLanguagePreference('zh-CN')
      // Project view shows platform tabs & recent record count without dumping raw trigger rows
      const projectHtml = render()
      expect(projectHtml).toContain('项目配置')
      expect(projectHtml).toContain('最近记录 10 条')
      expect(projectHtml).not.toContain('Trigger item 12')

      // Selecting the workflow directly shows the latest 10 trigger records (log-first view)
      const flowHtml = render(binding)
      expect(flowHtml).toContain('最近触发记录')
      expect(flowHtml).toContain('Trigger item 12')
      expect(flowHtml).toContain('Trigger item 3')
      // Only most recent 10 entries shown
      expect(flowHtml).not.toContain('Trigger item 2')
      expect(flowHtml).not.toContain('Trigger item 1<')
      expect(flowHtml).not.toContain('#123')
      expect(flowHtml).toContain('查看日历')
      const panel = flowHtml.match(/<div id="([^"]+)" hidden=""[^>]*>.*?<\/dl>/s)
      expect(panel?.[0]).toContain(binding.preRunPrompt)
      expect(flowHtml).toContain(`aria-controls="${panel?.[1]}" aria-expanded="false"`)
      expect(flowHtml.split(panel![0])[0]).toContain(binding.lastError)

      const commentHtml = render(sibling)
      expect(commentHtml).not.toContain('Trigger item')
      expect(commentHtml).toContain(`href="${comment.url}"`)
      expect(commentHtml).not.toContain('查看日历')
      const text = commentHtml.replace(/<[^>]+>/g, '')
      expect(text).toContain('#123 新评论')
      expect(text).not.toContain(comment.title)
      expect(text).toContain('@alice')
      expect(text).toContain(comment.decisionReason)
    } finally {
      setLanguagePreference('system')
    }
  })

  it('shows crash recovery banner for interrupted automations and routes to HITL inbox', async () => {
    const { AutomationView } = await vi.importActual<{ AutomationView: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/AutomationView'
    )
    const snapshot: GithubAutomationSnapshot = {
      config: {
        enabled: true,
        ghCliPath: 'gh',
        pollIntervalSec: 180,
        workdayStartHour: 9,
        workdayStartMin: 0,
        workdayEndHour: 18,
        workdayEndMin: 0,
        defaultDurationMin: 45,
        maxGlobalRunning: 3,
        maxPerRepoRunning: 1,
        dispatchPaused: false,
        rules: []
      },
      authStatus: { installed: true, authenticated: true, account: 'alice', ghPath: 'gh', scopes: [] },
      gitlabAuthStatuses: [],
      bindings: [],
      events: [],
      tags: [],
      executions: [{
        eventId: 'ev-int-1',
        title: 'Interrupted task',
        projectName: 'calcode',
        projectPath: '/tmp/workspace/calcode',
        tagId: null,
        tagName: null,
        startAt: 1000,
        endAt: 2000,
        sourceTriggerEventId: null,
        sourceUrl: null,
        automation: {
          eventId: 'ev-int-1',
          projectId: null,
          projectName: 'calcode',
          projectPath: null,
          agentTool: 'codex',
          agentModel: null,
          agentEffort: null,
          autoCreateSession: true,
          createWorktree: false,
          baseBranch: null,
          status: 'interrupted',
          updatedAt: 1000
        }
      }],
      outbox: [],
      queue: {
        dispatchPaused: false,
        runningGlobal: 0,
        queuedGlobal: 0,
        maxGlobalRunning: 3,
        maxPerRepoRunning: 1
      },
      observingCount: 0,
      lastPollAt: null
    }
    try {
      setLanguagePreference('zh-CN')
      const html = renderToStaticMarkup(createElement(AutomationView, {
        nowMs: 2000,
        initialSnapshot: snapshot,
        initialProjects: [],
        onJumpToCalendar: vi.fn(),
        onJumpToTasks: vi.fn(),
        onOpenMainChat: vi.fn(),
        onOpenTriageInbox: vi.fn(),
        onToast: vi.fn()
      }))
      expect(html).toContain('上次退出时部分任务可能已经执行')
      expect(html).toContain('前往待办收件箱核查')
    } finally {
      setLanguagePreference('system')
    }
  })
})

describe('automation snapshot subscription', () => {
  it('relabels missing CLI diagnostics from a cached snapshot without another auth check', async () => {
    const { AutomationSettings } = await vi.importActual<{ AutomationSettings: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/AutomationSettings'
    )
    const missing = { installed: false, authenticated: false, scopes: [], error: '旧提示' }
    const snapshot = {
      authStatus: missing, gitlabAuthStatuses: [{ ...missing, host: 'gitlab.com' }],
      bindings: [{ provider: 'gitlab', host: 'gitlab.com' }], config: { rules: [] }
    }
    const render = () => renderToStaticMarkup(createElement(AutomationSettings, {
      active: true, snapshot, visibleBindings: [], pendingActions: new Set(), query: ''
    }))
    try {
      setLanguagePreference('en')
      const html = render()
      expect(html).toContain('GitHub CLI not found')
      expect(html).toContain('GitLab CLI not found')
      expect(html).not.toMatch(/\p{Script=Han}/u)
      setLanguagePreference('zh-CN')
      expect(render()).toContain('未检测到 glab')
    } finally {
      setLanguagePreference('system')
    }
  })

  it('coalesces a burst during a read and publishes only the fresh result', async () => {
    let finish!: (snapshot: GithubAutomationSnapshot) => void
    const first = new Promise<GithubAutomationSnapshot>(resolve => { finish = resolve })
    const stale = { lastPollAt: 1 } as GithubAutomationSnapshot
    const latest = { lastPollAt: 2 } as GithubAutomationSnapshot
    const getAutomationSnapshot = vi.fn().mockReturnValueOnce(first).mockResolvedValue(latest)
    const receive = vi.fn()
    const reportError = vi.fn()
    const subscription = watchAutomationSnapshot({ getAutomationSnapshot }, receive, reportError)
    await Promise.resolve()
    const refresh = subscription.refresh()
    void subscription.refresh()
    void subscription.refresh()
    expect(getAutomationSnapshot).toHaveBeenCalledTimes(1)
    finish(stale)
    await refresh
    expect(getAutomationSnapshot).toHaveBeenCalledTimes(2)
    expect(receive.mock.calls).toEqual([[latest]])
    expect(reportError).not.toHaveBeenCalled()
    subscription.stop()
  })

  it('recovers from a failed refresh and ignores outstanding work after unmount', async () => {
    const getAutomationSnapshot = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({})
    const receive = vi.fn()
    const reportError = vi.fn()
    const unsubscribe = vi.fn()
    const watcher = watchAutomationSnapshot({
      getAutomationSnapshot, onAutomationUpdated: () => unsubscribe, onCalendarAutomationUpdated: () => unsubscribe
    }, receive, reportError)
    await watcher.refresh()
    expect(reportError).toHaveBeenCalledOnce()
    await watcher.refresh()
    expect(receive).toHaveBeenCalledOnce()
    const pending = watcher.refresh()
    await Promise.resolve()
    watcher.stop()
    await pending
    expect(unsubscribe).toHaveBeenCalledTimes(2)
    expect(receive).toHaveBeenCalledOnce()
  })
})

describe('Repository binding editor', () => {
  const saved: GithubTriggerBinding = {
    id: 'binding-1', repo: 'org/repo', projectId: 'local', projectName: 'project', projectPath: '/project',
    enabled: true, trustMode: 'observe', defaultBranch: 'main',
    listenIssues: true, listenPrs: true, listenComments: true, listenCi: false,
    allowedHumans: [], allowedBots: [], labels: ['a'], lastPollAt: 10,
    autoCreateSession: true, createWorktree: true, agentTool: 'codex', agentModel: null, agentEffort: null,
    defaultDurationMin: 45, ciUrgent: true, pollIntervalSec: 60, baselineAt: 0,
    lastCiStateJson: null, lastError: null, createdAt: 0, updatedAt: 0
  }

  it('keeps the saved project and empty allowlist while options load, without writing poll metadata', () => {
    const draft = bindingDraft(saved)
    const input = bindingInput({ ...draft, labelsText: 'a,b，b' }, [saved], [])
    expect(input.allowedHumans).toEqual([])
    expect(input.labels).toEqual(['a', 'b'])
    expect(input).not.toHaveProperty('projectId')
    expect(input).not.toHaveProperty('projectName')
    expect(input).not.toHaveProperty('projectPath')
    expect(input).not.toHaveProperty('lastPollAt')
    expect(input).not.toHaveProperty('labelsText')
  })

  const localProj = { id: 'local', name: 'project', rootPath: '/project', createdAt: 0, updatedAt: 0 }

  it('requires a local project folder and distinguishes a valid replacement from a missing selection', () => {
    const draft = bindingDraft(saved)
    const next = { id: 'next', name: 'new', rootPath: '/new', createdAt: 0, updatedAt: 0 }
    expect(() => bindingInput({ ...draft, projectId: null }, [saved], [localProj])).toThrow(/请绑定本地项目文件夹/)
    expect(bindingInput({ ...draft, projectId: 'next' }, [saved], [localProj, next])).toMatchObject({
      projectId: 'next', projectName: 'new', projectPath: '/new'
    })
    expect(() => bindingInput({ ...draft, projectId: 'next' }, [saved], [localProj])).toThrow(/重新选择/)
  })

  it('separates repositories by platform and GitLab host and permits subgroups only for GitLab', () => {
    const draft = { ...bindingDraft(undefined, localProj.id), provider: 'gitlab' as const, host: 'GitLab.CORP:8443', repo: saved.repo }
    const other = { ...saved, provider: 'gitlab' as const, host: 'gitlab.com', id: 'second' }
    expect(bindingInput(draft, [saved, other], [localProj])).toMatchObject({
      provider: 'gitlab', host: 'gitlab.corp:8443', repo: saved.repo
    })
    expect(() => bindingInput({ ...draft, host: 'GITLAB.COM', repo: 'ORG/REPO' }, [saved, other], [localProj])).toThrow(/已绑定/)
    const nested = { ...draft, repo: 'Org/Team/Repo' }
    expect(bindingInput(nested, [saved, other], [localProj]).repo).toBe('Org/Team/Repo')
    expect(() => bindingInput({ ...nested, provider: 'github' }, [], [localProj])).toThrow(/owner/)
    expect(() => bindingInput({ ...draft, host: 'token@gitlab.corp' }, [], [localProj])).toThrow(/主机名/)
    expect(() => bindingInput({ ...draft, repo: 'org/../repo' }, [], [localProj])).toThrow(/项目路径/)
    expect(bindingInput(bindingDraft(other), [saved, other], [localProj])).toMatchObject({
      provider: 'gitlab', host: 'gitlab.com', allowedHumans: []
    })
  })

  it('resets repo, branch, trust and users on a platform or GitLab instance switch', () => {
    const draft = { ...bindingDraft(undefined, localProj.id), allowedHumansText: 'github-user', repo: 'org/repo', enabled: true, trustMode: 'auto' as const,
      allowedBotsText: 'bot', labelsText: 'critical', defaultBranch: 'production' }
    const gitlab = changeBindingSource(draft, 'gitlab', 'gitlab.com')
    expect(gitlab).toMatchObject({
      provider: 'gitlab', host: 'gitlab.com', repo: '', defaultBranch: 'main', enabled: false, trustMode: 'off',
      allowedHumansText: '', allowedBotsText: '', labelsText: ''
    })
    gitlab.allowedHumansText = 'lab-user'
    expect(changeBindingSource(gitlab, 'gitlab', 'GITLAB.com').allowedHumansText).toBe('lab-user')
    const selfHosted = changeBindingSource(gitlab, 'gitlab', 'gitlab.corp')
    expect(selfHosted.allowedHumansText).toBe('')
    const github = changeBindingSource(selfHosted, 'github', '')
    expect(bindingInput({ ...github, repo: 'org/repo' }, [], [localProj])).not.toHaveProperty('host')
  })

  it('normalizes legacy observe and new OFF bindings to enabled=false, trustMode=off and syncs external toggle changes', async () => {
    const { syncBindingAutoCalendar } = await vi.importActual<{
      syncBindingAutoCalendar: (
        draft: ReturnType<typeof bindingDraft>,
        binding?: Pick<GithubTriggerBinding, 'enabled' | 'trustMode'>
      ) => ReturnType<typeof bindingDraft>
    }>('../src/renderer/src/components/AutomationSettings')
    const { ProjectWorkflowSettings } = await vi.importActual<{
      ProjectWorkflowSettings: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ProjectWorkflowSettings')

    // Legacy observe binding normalizes to enabled=false, trustMode='off'
    const observeDraft = bindingDraft(saved)
    expect(observeDraft).toMatchObject({ enabled: false, trustMode: 'off' })
    expect(bindingInput(observeDraft, [saved], [localProj])).toMatchObject({ enabled: false, trustMode: 'off' })

    // New OFF binding normalizes to enabled=false, trustMode='off' even if stale trustMode='observe' passed in
    const newDraft = bindingDraft(undefined, localProj.id)
    expect(newDraft).toMatchObject({ enabled: false, trustMode: 'off' })
    expect(bindingInput({ ...newDraft, repo: 'org/new', trustMode: 'observe' }, [], [localProj])).toMatchObject({
      enabled: false,
      trustMode: 'off'
    })

    // Enabled auto binding stays enabled=true, trustMode='auto'
    const autoSaved: GithubTriggerBinding = { ...saved, enabled: true, trustMode: 'auto' }
    const autoDraft = bindingDraft(autoSaved)
    expect(autoDraft).toMatchObject({ enabled: true, trustMode: 'auto' })
    expect(bindingInput(autoDraft, [autoSaved], [])).toMatchObject({ enabled: true, trustMode: 'auto' })

    // syncBindingAutoCalendar prevents stale draft from silently reverting row toggle
    const syncedOn = syncBindingAutoCalendar(observeDraft, { enabled: true, trustMode: 'auto' })
    expect(syncedOn).toMatchObject({ enabled: true, trustMode: 'auto' })
    const syncedOff = syncBindingAutoCalendar(syncedOn, { enabled: false, trustMode: 'off' })
    expect(syncedOff).toMatchObject({ enabled: false, trustMode: 'off' })
    expect(syncBindingAutoCalendar(syncedOff, { enabled: true, trustMode: 'observe' })).toBe(syncedOff)

    // When editing a binding in the symmetric detail pane, the embedded editor shows Save/Cancel and the auto-calendar switch
    const editingHtml = renderToStaticMarkup(createElement(ProjectWorkflowSettings, {
      projects: [],
      bindings: [autoSaved],
      events: [],
      searchQuery: '',
      nowMs: 1000,
      polling: false,
      pendingActions: new Set<string>(),
      editingBinding: autoSaved,
      runAction: vi.fn(),
      onToast: vi.fn(),
      onPickProject: vi.fn(),
      onSaveProjectWorkflow: vi.fn(),
      onDeleteProject: vi.fn(),
      onOpenBindingEditor: vi.fn(),
      onCloseBindingEditor: vi.fn(),
      onToggleAutoCalendar: vi.fn(),
      onPollNow: vi.fn()
    }))
    expect(editingHtml).toContain('编辑工作流')
    expect(editingHtml).toContain('>保存<')
    expect(editingHtml).toMatch(/<input[^>]*role="switch"[^>]*checked=""/)
  })

  it('shows only the checked account on each host, including unconfigured GitLab', () => {
    const authStatus = { installed: true, authenticated: true, account: 'hub', ghPath: 'gh', scopes: [] }
    const gitlabAuthStatus = { ...authStatus, account: 'lab', host: 'gitlab.com' }
    const lab = { ...saved, provider: 'gitlab' as const, host: 'gitlab.com' }
    const custom = { ...lab, host: 'code.corp' }
    const snapshot = { bindings: [saved, lab, custom, { ...custom, repo: 'org/other' }], authStatus, gitlabAuthStatuses: [gitlabAuthStatus] }
    expect(automationConnections(snapshot).map(row => row.status?.account)).toEqual(['hub', 'lab', undefined])
    const checked = new Map([['code.corp', { ...authStatus, account: 'local' }]])
    expect(automationConnections(snapshot, checked).map(row => row.status?.account)).toEqual(['hub', 'lab', 'local'])
    expect(automationConnections({ bindings: [], authStatus })[1]).toMatchObject({ host: 'gitlab.com', status: undefined })
  })

  it('cannot revive a removed repository or overwrite a matching binding on create', () => {
    expect(() => bindingInput(bindingDraft(saved), [], [localProj])).toThrow(/已被移除/)
    const draft = { ...bindingDraft(undefined, localProj.id), repo: 'ORG/REPO' }
    expect(() => bindingInput(draft, [saved], [localProj])).toThrow(/已绑定/)
    expect(bindingInput(draft, [], [localProj]).allowedHumans).toEqual([])
    expect(bindingInput({ ...draft, allowedHumansText: 'alice' }, [], [localProj]).allowedHumans).toEqual(['alice'])
  })

  it('shows a loading indicator instead of an error screen while the initial snapshot is pending', async () => {
    const { AutomationView } = await vi.importActual<{ AutomationView: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/AutomationView'
    )
    try {
      setLanguagePreference('zh-CN')
      const html = renderToStaticMarkup(createElement(AutomationView, {
        nowMs: Date.UTC(2026, 11, 21, 1, 30),
        onJumpToCalendar: vi.fn(),
        onJumpToTasks: vi.fn(),
        onOpenMainChat: vi.fn(),
        onToast: vi.fn()
      }))
      expect(html).toContain('正在加载自动化工作台...')
      expect(html).not.toContain('未能加载自动化数据')
    } finally {
      setLanguagePreference('system')
    }
  })
})

describe('OutboxDraftStrip policy gating & explicit withdraw confirmation', () => {
  const baseBinding: GithubTriggerBinding = {
    id: 'binding-outbox',
    provider: 'github',
    repo: 'org/policy-ui',
    projectId: null,
    projectName: null,
    projectPath: null,
    enabled: true,
    trustMode: 'observe',
    replyMode: 'draft',
    defaultBranch: 'main',
    listenIssues: true,
    listenPrs: true,
    listenComments: true,
    listenCi: false,
    allowedHumans: [],
    allowedBots: [],
    labels: [],
    lastPollAt: null,
    autoCreateSession: true,
    createWorktree: true,
    agentTool: 'codex',
    agentModel: null,
    agentEffort: null,
    defaultDurationMin: 45,
    ciUrgent: true,
    pollIntervalSec: 60,
    baselineAt: 0,
    lastCiStateJson: null,
    lastError: null,
    createdAt: 0,
    updatedAt: 0
  }

  const draftItem: AutomationOutboxRecord = {
    id: 'result:ui-47',
    ticketKey: 'org/policy-ui#47',
    calendarEventId: null,
    triggerEventId: null,
    provider: 'github',
    host: null,
    repo: 'org/policy-ui',
    targetKind: 'issue_comment',
    targetNumber: 47,
    targetCommentId: null,
    purpose: 'result',
    body: '待审核回评正文',
    status: 'draft',
    attempts: 0,
    nextRetryAt: null,
    lastError: null,
    sentUrl: null,
    createdAt: 1_766_400_000_000,
    updatedAt: 1_766_400_000_000
  }

  const loadOutboxDraftStrip = () => vi.importActual<{
    OutboxDraftStrip: ComponentType<Record<string, unknown>>
    executeOutboxApprove: (
      item: AutomationOutboxRecord,
      options: {
        body?: string
        bindings?: readonly GithubTriggerBinding[]
        approve: (input: { id: string; body?: string }) => Promise<AutomationOutboxActionResult>
        onToast: (message: string, type?: 'info' | 'success' | 'error') => void
        onUpdated: () => void
      }
    ) => Promise<boolean>
  }>('../src/renderer/src/components/OutboxDraftStrip')

  it('shows distinct GitLab targets for identical drafts and reports the reviewed instance on success and failure', async () => {
    const { AppCacheDb } = await import('../src/main/db/app-cache')
    const { AutomationOutboxService } = await import('../src/main/services/automation-outbox-service')
    const { GithubAutomationService } = await import('../src/main/services/github-automation-service')
    const { OutboxDraftStrip, executeOutboxApprove } = await loadOutboxDraftStrip()
    const db = new AppCacheDb(':memory:')
    const outbox = new AutomationOutboxService({
      cache: db,
      now: () => 1000,
      postGitlabComment: async ({ host }) =>
        host === 'two.example.test' ? { ok: true } : { ok: false, error: 'offline' }
    })
    const automation = new GithubAutomationService({
      cache: db,
      dispatchTriggerBatch: async () => ({ ok: true, action: 'created', calendarEventIds: [] }),
      ghExecFn: async () => ({ stdout: '', stderr: '' }),
      glabExecFn: async () => ({ stdout: '', stderr: '' })
    })
    try {
      setLanguagePreference('zh-CN')
      for (const host of ['one.example.test', 'two.example.test']) {
        const binding = db.upsertGithubBinding({
          provider: 'gitlab', host, repo: 'test/simulation', trustMode: 'auto', replyMode: 'draft'
        })
        outbox.enqueueReply({
          binding, id: `result:${host}`, targetKind: 'issue_comment', targetNumber: 11,
          purpose: 'result', body: 'Same reply'
        })
      }
      const { outbox: items = [], bindings } = await automation.getSnapshot()
      const first = items.find(item => item.host === 'one.example.test')!
      const second = items.find(item => item.host === 'two.example.test')!
      expect(first.ticketKey).not.toBe(second.ticketKey)
      const onToast = vi.fn()
      const onUpdated = vi.fn()
      const html = renderToStaticMarkup(createElement(OutboxDraftStrip, {
        items, bindings, onToast, onUpdated, initialConfirmWithdrawId: first.id
      }))
      expect(html).toContain('>one.example.test/test/simulation #11</span>')
      expect(html).toContain('>two.example.test/test/simulation #11</span>')
      expect(html).toContain('确认撤回发往 one.example.test/test/simulation #11')

      const review = (item: AutomationOutboxRecord) => executeOutboxApprove(item, {
        body: item.body, bindings, onToast, onUpdated,
        approve: ({ id, body }) => outbox.approveAndSend(id, body)
      })
      expect(await review(second)).toBe(true)
      expect(onToast).toHaveBeenLastCalledWith(expect.stringContaining('two.example.test/test/simulation #11'), 'success')
      expect(db.getOutboxItem(second.id)).toMatchObject({ status: 'sent', attempts: 1 })
      expect(db.getOutboxItem(first.id)).toEqual(first)

      expect(await review(first)).toBe(false)
      expect(onToast).toHaveBeenLastCalledWith(expect.stringContaining('one.example.test/test/simulation #11'), 'error')
      expect(onToast.mock.lastCall?.[0]).toContain('offline')
      expect(db.getOutboxItem(first.id)).toMatchObject({ status: 'draft', attempts: 1 })
    } finally {
      setLanguagePreference('system')
      outbox.stop()
      automation.stop()
      db.close()
    }
  })

  it('includes the GitLab MR target in policy rejections and unexpected approval errors', async () => {
    const { executeOutboxApprove } = await loadOutboxDraftStrip()
    const item: AutomationOutboxRecord = {
      ...draftItem, provider: 'gitlab', host: 'lab.example.test:8443', targetKind: 'pr_comment',
      ticketKey: 'gitlab:lab.example.test:8443/org/policy-ui!47'
    }
    const binding = { ...baseBinding, provider: item.provider, host: item.host! }
    const approve = vi.fn().mockRejectedValue(new Error('offline'))
    const onToast = vi.fn()
    const options = { body: item.body, approve, onToast, onUpdated: vi.fn() }
    try {
      setLanguagePreference('en')
      expect(await executeOutboxApprove(item, { ...options, bindings: [binding] })).toBe(false)
      expect(approve).not.toHaveBeenCalled()
      expect(onToast).toHaveBeenLastCalledWith(expect.stringContaining('lab.example.test:8443/org/policy-ui !47'), 'error')
      expect(onToast.mock.lastCall?.[0]).toContain('Observe-only policy')
      expect(await executeOutboxApprove(item, options)).toBe(false)
      expect(onToast).toHaveBeenLastCalledWith(expect.stringContaining('lab.example.test:8443/org/policy-ui !47'), 'error')
      expect(onToast.mock.lastCall?.[0]).toContain('offline')
    } finally {
      setLanguagePreference('system')
    }
  })

  it('disables approve-and-send button with explicit reason in observe mode while keeping textarea editable, and re-enables when switched back to auto', async () => {
    const { OutboxDraftStrip } = await loadOutboxDraftStrip()
    try {
      setLanguagePreference('zh-CN')
      const observeHtml = renderToStaticMarkup(createElement(OutboxDraftStrip, {
        items: [draftItem],
        bindings: [{ ...baseBinding, trustMode: 'observe', replyMode: 'draft' }],
        onUpdated: vi.fn(),
        onToast: vi.fn()
      }))
      expect(observeHtml).toContain('当前策略仅观察，不允许发送外部回评')
      expect(observeHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*?审核发送<\/span><\/button>/)
      expect(observeHtml).toMatch(/<textarea(?![^>]*disabled)[^>]*>待审核回评正文<\/textarea>/)

      setLanguagePreference('en')
      const observeEn = renderToStaticMarkup(createElement(OutboxDraftStrip, {
        items: [{ ...draftItem, body: 'Pending reply body' }],
        bindings: [{ ...baseBinding, trustMode: 'observe', replyMode: 'draft' }],
        onUpdated: vi.fn(),
        onToast: vi.fn()
      }))
      expect(observeEn).toContain('Observe-only policy')
      expect(observeEn).not.toMatch(/\p{Script=Han}/u)

      setLanguagePreference('zh-CN')
      const autoHtml = renderToStaticMarkup(createElement(OutboxDraftStrip, {
        items: [draftItem],
        bindings: [{ ...baseBinding, trustMode: 'auto', replyMode: 'draft' }],
        onUpdated: vi.fn(),
        onToast: vi.fn()
      }))
      expect(autoHtml).not.toContain('当前策略仅观察，不允许发送外部回评')
      expect(autoHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>.*?审核发送<\/span><\/button>/)

      // Also verify replyMode=off, trustMode=off, and enabled=false show explicit reasons
      for (const [patch, expectedReason] of [
        [{ trustMode: 'auto' as const, replyMode: 'off' as const, enabled: true }, '已关闭外部回评'],
        [{ trustMode: 'off' as const, replyMode: 'draft' as const, enabled: true }, '信任模式已关闭'],
        [{ trustMode: 'auto' as const, replyMode: 'draft' as const, enabled: false }, '监听已禁用']
      ] as const) {
        const blockedHtml = renderToStaticMarkup(createElement(OutboxDraftStrip, {
          items: [draftItem],
          bindings: [{ ...baseBinding, ...patch }],
          onUpdated: vi.fn(),
          onToast: vi.fn()
        }))
        expect(blockedHtml).toContain(expectedReason)
        expect(blockedHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*?审核发送<\/span><\/button>/)
      }
    } finally {
      setLanguagePreference('system')
    }
  })

  it('reproduces full switch-to-observe and recovery lifecycle across SQLite, outbox service, automation snapshot, and OutboxDraftStrip', async () => {
    const { AppCacheDb } = await import('../src/main/db/app-cache')
    const { AutomationOutboxService } = await import('../src/main/services/automation-outbox-service')
    const { GithubAutomationService } = await import('../src/main/services/github-automation-service')
    const { OutboxDraftStrip, executeOutboxApprove } = await loadOutboxDraftStrip()

    const db = new AppCacheDb(':memory:')
    const postGithubComment = vi.fn(async () => ({
      ok: true,
      url: 'https://github.com/org/repro-47/issues/47#issuecomment-1'
    }))
    const outbox = new AutomationOutboxService({
      cache: db,
      postGithubComment,
      now: () => 1_766_400_000_000
    })
    const github = new GithubAutomationService({
      cache: db,
      dispatchTriggerBatch: async () => ({ ok: true, action: 'created', calendarEventIds: [] }),
      ghExecFn: async () => ({ stdout: 'Logged in to github.com account alice', stderr: '' })
    })

    try {
      setLanguagePreference('zh-CN')
      // Step 1: Enable auto-dispatch + draft mode and generate a pending draft
      const binding = db.upsertGithubBinding({
        repo: 'org/repro-47',
        trustMode: 'auto',
        replyMode: 'draft'
      })
      const created = outbox.enqueueReply({
        binding,
        id: 'result:repro-47',
        targetKind: 'issue_comment',
        targetNumber: 47,
        purpose: 'result',
        body: '自动化草稿回评'
      })!
      expect(created.status).toBe('draft')

      // Step 2: Switch repository to observe mode -> snapshot & UI disable approve-and-send with clear reason
      db.upsertGithubBinding({ ...binding, trustMode: 'observe' })
      const observeSnapshot = await github.getSnapshot()
      expect(observeSnapshot.outbox?.map((i) => i.id)).toContain(created.id)

      const observeHtml = renderToStaticMarkup(createElement(OutboxDraftStrip, {
        items: observeSnapshot.outbox!,
        bindings: observeSnapshot.bindings,
        onUpdated: vi.fn(),
        onToast: vi.fn()
      }))
      expect(observeHtml).toContain('当前策略仅观察，不允许发送外部回评')
      expect(observeHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*?审核发送<\/span><\/button>/)

      // Guarded frontend handler blocks without calling backend and shows policy reason (not generic send error)
      const toasts: string[] = []
      const approveSpy = vi.fn((input: { id: string; body?: string }) =>
        outbox.approveAndSend(input.id, input.body)
      )
      const okInObserve = await executeOutboxApprove(observeSnapshot.outbox![0], {
        body: '自动化草稿回评',
        bindings: observeSnapshot.bindings,
        approve: approveSpy,
        onToast: (msg) => toasts.push(msg),
        onUpdated: vi.fn()
      })
      expect(okInObserve).toBe(false)
      expect(approveSpy).not.toHaveBeenCalled()
      expect(toasts).toEqual(['当前策略仅观察，不允许发送外部回评'])

      // Even direct backend call is rejected with POLICY_BLOCKED and never auto-withdraws
      const directRes = await outbox.approveAndSend(created.id, '强制尝试')
      expect(directRes.ok).toBe(false)
      expect(directRes.errorCode).toBe('POLICY_BLOCKED')
      expect(db.getOutboxItem(created.id)?.status).toBe('draft')
      expect(postGithubComment).not.toHaveBeenCalled()

      // Step 3: Switch back to auto + draft -> draft still appears, is editable, and can be sent
      db.upsertGithubBinding({ ...binding, trustMode: 'auto', replyMode: 'draft' })
      const restoredSnapshot = await github.getSnapshot()
      const restoredHtml = renderToStaticMarkup(createElement(OutboxDraftStrip, {
        items: restoredSnapshot.outbox!,
        bindings: restoredSnapshot.bindings,
        onUpdated: vi.fn(),
        onToast: vi.fn()
      }))
      expect(restoredHtml).toContain('自动化草稿回评')
      expect(restoredHtml).not.toContain('当前策略仅观察，不允许发送外部回评')
      expect(restoredHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>.*?审核发送<\/span><\/button>/)

      const sent = await executeOutboxApprove(restoredSnapshot.outbox![0], {
        body: '切回原模式后最终正文',
        bindings: restoredSnapshot.bindings,
        approve: (input) => outbox.approveAndSend(input.id, input.body),
        onToast: vi.fn(),
        onUpdated: vi.fn()
      })
      expect(sent).toBe(true)
      expect(db.getOutboxItem(created.id)?.status).toBe('sent')
      expect(postGithubComment).toHaveBeenCalledTimes(1)
    } finally {
      setLanguagePreference('system')
      outbox.stop()
      github.stop()
      db.close()
    }
  })

  async function setupReplyQueue() {
    const { AppCacheDb } = await import('../src/main/db/app-cache')
    const { AutomationOutboxService } = await import('../src/main/services/automation-outbox-service')
    const { GithubAutomationService } = await import('../src/main/services/github-automation-service')
    const { OutboxDraftStrip, executeOutboxApprove } = await loadOutboxDraftStrip()
    const db = new AppCacheDb(':memory:')
    const postGithubComment = vi.fn(async () => ({ ok: true }))
    const outbox = new AutomationOutboxService({ cache: db, postGithubComment, now: () => 1_766_400_000_000 })
    const github = new GithubAutomationService({
      cache: db,
      dispatchTriggerBatch: async () => ({ ok: true, action: 'created', calendarEventIds: [] }),
      ghExecFn: async () => ({ stdout: 'Logged in to github.com account alice', stderr: '' })
    })
    onTestFinished(() => {
      setLanguagePreference('system')
      outbox.stop()
      github.stop()
      db.close()
    })
    setLanguagePreference('zh-CN')
    const binding = db.upsertGithubBinding({ repo: 'org/repro-42', trustMode: 'auto', replyMode: 'draft' })
    const draft = (index: number, targetNumber = index, calendarEventId?: string) => outbox.enqueueReply({
      binding, id: `result:${index}`, targetKind: 'issue_comment', targetNumber, calendarEventId,
      purpose: 'result', body: `reply-${index}`
    })!
    const render = (snapshot: GithubAutomationSnapshot, initialPage?: number, initialConfirmWithdrawId?: string) =>
      renderToStaticMarkup(createElement(OutboxDraftStrip, {
        items: snapshot.outbox, bindings: snapshot.bindings, initialPage, initialConfirmWithdrawId,
        onUpdated: vi.fn(), onToast: vi.fn()
      }))
    return { db, outbox, github, postGithubComment, draft, render, executeOutboxApprove }
  }

  it('keeps a queued approval visible and withdrawable until the earlier reply is handled', async () => {
    const { draft, outbox, github, render, executeOutboxApprove, postGithubComment } = await setupReplyQueue()
    const first = draft(1, 42)
    const later = draft(2, 42)
    const onToast = vi.fn()
    const onUpdated = vi.fn()
    const sent = await executeOutboxApprove(later, {
      body: 'edited second reply',
      approve: input => outbox.approveAndSend(input.id, input.body),
      onToast, onUpdated
    })
    expect(sent).toBe(false)
    expect(onToast).toHaveBeenCalledExactlyOnceWith('回评已排队，正在等待前序回评处理完成', 'info')
    expect(onUpdated).toHaveBeenCalledTimes(1)
    expect(postGithubComment).not.toHaveBeenCalled()

    const snapshot = await github.getSnapshot()
    const html = render(snapshot)
    expect(html).toContain('待审核 / 重试外部回评（1）')
    expect(html).toContain('排队中 1')
    expect(html).toContain('回评已排队，正在等待前序回评处理完成')
    expect(html).toContain('定位前序草稿（org/repro-42 #42，第 1 条）')
    expect(html).toMatch(/<textarea[^>]*readOnly=""[^>]*>edited second reply<\/textarea>/i)
    expect(html.match(/>撤回<\/span>/g)).toHaveLength(2)
    expect(html.match(/>审核发送<\/span>/g)).toHaveLength(1)
    expect(render(snapshot, 1, later.id)).toContain('确认撤回发往 org/repro-42 #42 的排队回评')

    expect((await outbox.approveAndSend(first.id)).ok).toBe(true)
    expect(postGithubComment).toHaveBeenCalledTimes(2)
    expect(postGithubComment).toHaveBeenNthCalledWith(1, expect.objectContaining({ body: first.body }))
    expect(postGithubComment).toHaveBeenNthCalledWith(2, expect.objectContaining({ body: 'edited second reply' }))
    expect(render(await github.getSnapshot())).toBe('')
  })

  it('keeps only the queued reply withdrawable while its predecessor is being sent', async () => {
    const { draft, outbox, github, postGithubComment } = await setupReplyQueue()
    const { AutomationView } = await vi.importActual<{ AutomationView: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/AutomationView'
    )
    const first = draft(1, 42)
    const later = draft(2, 42)
    let finish!: () => void
    postGithubComment.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ ok: true }) }))
    const sending = outbox.approveAndSend(first.id)
    try {
      expect((await outbox.approveAndSend(later.id)).errorCode).toBe('ORDER_BLOCKED')
      const snapshot = await github.getSnapshot()
      expect(snapshot.outbox?.map(item => item.id)).toEqual([later.id])
      const html = renderToStaticMarkup(createElement(AutomationView, {
        initialSnapshot: snapshot, initialProjects: [], onToast: vi.fn(), nowMs: first.createdAt
      }))
      expect(html).toContain('排队中')
      expect(html).toContain(later.body)
      expect(html).not.toContain('审核发送')
      expect(outbox.withdraw(first.id)).toMatchObject({ ok: false, error: '该回评正在发送，无法撤回' })
      expect(outbox.withdraw(later.id).ok).toBe(true)
    } finally {
      finish()
      await sending
    }
    expect(postGithubComment).toHaveBeenCalledTimes(1)
  })

  it('does not announce delivery when approval succeeds but the reply is still pending', async () => {
    const { executeOutboxApprove } = await loadOutboxDraftStrip()
    setLanguagePreference('zh-CN')
    onTestFinished(() => setLanguagePreference('system'))
    const approve = vi.fn(async () => ({ ok: true, item: { ...draftItem, status: 'pending' as const } }))
    const onToast = vi.fn()
    const onUpdated = vi.fn()
    const sent = await executeOutboxApprove(draftItem, { approve, onToast, onUpdated })
    expect(approve).toHaveBeenCalledExactlyOnceWith({ id: draftItem.id })
    expect(onToast).toHaveBeenCalledExactlyOnceWith('回评已排队，正在等待前序回评处理完成', 'info')
    expect(sent).toBe(false)
    expect(onUpdated).toHaveBeenCalledTimes(1)
  })

  it('keeps the first draft reviewable after 79 withdrawals and an 81st reply on the same issue', async () => {
    const { draft, outbox, github, render, executeOutboxApprove, postGithubComment } = await setupReplyQueue()
    const first = draft(1, 42)
    for (let i = 2; i <= 80; i++) expect(outbox.withdraw(draft(i, 100 + i).id).ok).toBe(true)
    const last = draft(81, 42)

    const snapshot = await github.getSnapshot()
    const html = render(snapshot)
    expect(html).toContain('待审核 / 重试外部回评（2）')
    expect(html).toMatch(/<textarea(?![^>]*disabled)[^>]*>reply-1<\/textarea>/)
    expect(html).toContain(last.body)
    expect(snapshot.outbox?.map(item => item.id)).toEqual([first.id, last.id])

    const sent = await executeOutboxApprove(snapshot.outbox![0], {
      bindings: snapshot.bindings,
      body: '审核后的第一条回评',
      approve: input => outbox.approveAndSend(input.id, input.body),
      onToast: vi.fn(), onUpdated: vi.fn()
    })
    expect(sent).toBe(true)
    expect(postGithubComment).toHaveBeenCalledWith(expect.objectContaining({ body: '审核后的第一条回评' }))
    const remaining = (await github.getSnapshot()).outbox!
    expect(remaining.map(item => item.id)).toEqual([last.id])
    expect((await outbox.approveAndSend(remaining[0].id)).ok).toBe(true)
    expect(postGithubComment).toHaveBeenCalledTimes(2)
  })

  it('pages through all 81 drafts in insertion order, even with identical timestamps', async () => {
    const { draft, outbox, github, render, postGithubComment } = await setupReplyQueue()
    const bodies = Array.from({ length: 81 }, (_, i) => draft(i + 1).body)
    const snapshot = await github.getSnapshot()
    const preview = render(snapshot)
    expect(preview).toContain('查看全部 81 条')
    expect(preview).toContain('>reply-1</textarea>')
    expect(preview).not.toContain('>reply-6</textarea>')

    const visible: string[] = []
    for (let page = 1; page <= 9; page++) {
      const html = render(snapshot, page)
      expect(html).toContain('待审核 / 重试外部回评（81）')
      expect(html).toContain(`第 ${page} / 9 页`)
      expect(html).toContain('上一页')
      expect(html).toContain('下一页')
      expect(/<button[^>]*disabled=""[^>]*>上一页<\/button>/.test(html)).toBe(page === 1)
      expect(/<button[^>]*disabled=""[^>]*>下一页<\/button>/.test(html)).toBe(page === 9)
      visible.push(...Array.from(html.matchAll(/<textarea[^>]*>(.*?)<\/textarea>/g), match => match[1]))
    }
    expect(visible).toEqual(bodies)
    expect(postGithubComment).not.toHaveBeenCalled()

    expect(outbox.withdraw(snapshot.outbox![80].id).ok).toBe(true)
    const lastPage = render(await github.getSnapshot(), 9)
    expect(lastPage).toContain('第 8 / 8 页')
    expect(lastPage).toContain('>reply-80</textarea>')
  })

  it('points across pages to the blocking draft per ticketKey without cross-ticket or cross-host false blocking', async () => {
    const { db, draft, outbox, github, render, postGithubComment } = await setupReplyQueue()
    db.updateOutboxItem(draft(1, 42).id, { status: 'failed' })
    const blocker = draft(2, 42, 'task-42')
    for (let i = 3; i <= 10; i++) draft(i)
    const later = draft(11, 42, 'task-42')
    // Different ticket sharing the same calendarEventId must NOT be falsely marked blocked (per #48 / ticket_key FIFO)
    const otherTicketSameTask = draft(12, 100, 'task-42')
    // Separate GitLab host with same repo/number must also queue independently and show host in blocker link
    const gitlabOne = db.upsertGithubBinding({
      provider: 'gitlab', host: 'one.example.test', repo: 'org/repro-42', trustMode: 'auto', replyMode: 'draft'
    })
    const gitlabTwo = db.upsertGithubBinding({
      provider: 'gitlab', host: 'two.example.test', repo: 'org/repro-42', trustMode: 'auto', replyMode: 'draft'
    })
    const glBlocker = outbox.enqueueReply({
      binding: gitlabOne, id: 'result:gl-1', targetKind: 'pr_comment', targetNumber: 42, calendarEventId: 'task-42',
      purpose: 'result', body: 'gl-one-first'
    })!
    const glLater = outbox.enqueueReply({
      binding: gitlabOne, id: 'result:gl-2', targetKind: 'pr_comment', targetNumber: 42, calendarEventId: 'task-42',
      purpose: 'result', body: 'gl-one-second'
    })!
    const glOtherHost = outbox.enqueueReply({
      binding: gitlabTwo, id: 'result:gl-3', targetKind: 'pr_comment', targetNumber: 42, calendarEventId: 'task-42',
      purpose: 'result', body: 'gl-two-independent'
    })!

    const snapshot = await github.getSnapshot()
    expect(render(snapshot)).toContain('重试发送')
    expect(snapshot.outbox?.[1].blockedByDraftId).toBeUndefined()
    expect(snapshot.outbox?.find(i => i.id === later.id)?.blockedByDraftId).toBe(blocker.id)
    expect(snapshot.outbox?.find(i => i.id === otherTicketSameTask.id)?.blockedByDraftId).toBeUndefined()
    expect(snapshot.outbox?.find(i => i.id === glLater.id)?.blockedByDraftId).toBe(glBlocker.id)
    expect(snapshot.outbox?.find(i => i.id === glOtherHost.id)?.blockedByDraftId).toBeUndefined()

    const page2Html = render(snapshot, 2)
    expect(page2Html).toContain('定位前序草稿（org/repro-42 #42，第 2 条）')
    expect(page2Html).toContain('定位前序草稿（one.example.test/org/repro-42 !42，第 13 条）')

    const result = await outbox.approveAndSend(later.id)
    expect(result).toMatchObject({ ok: false, errorCode: 'ORDER_BLOCKED', item: { status: 'pending', attempts: 0 } })
    expect(postGithubComment).not.toHaveBeenCalled()
    const refreshed = await github.getSnapshot()
    expect(refreshed.outbox).toHaveLength(15)
    expect(refreshed.outbox?.[10]).toMatchObject({ id: later.id, status: 'pending', blockedByDraftId: blocker.id })
    expect(render(refreshed, 2)).toContain('定位前序草稿（org/repro-42 #42，第 2 条）')
    expect(render(refreshed)).toContain('有 1 条排队回评等待此草稿处理')
    expect(render(refreshed)).toContain('定位前序草稿（org/repro-42 #42，第 2 条）')

    expect(outbox.withdraw(blocker.id).ok).toBe(true)
    expect((await outbox.flushDue()).sent).toBe(1)
    expect(postGithubComment).toHaveBeenCalledWith(expect.objectContaining({ body: later.body }))
    expect(render(await github.getSnapshot())).not.toContain('定位前序草稿（org/repro-42 #42')
  })

  it('renders explicit withdraw consequence confirmation and only withdraws after explicit confirmation', async () => {
    const { OutboxDraftStrip, executeOutboxWithdraw } = await vi.importActual<{
      OutboxDraftStrip: ComponentType<Record<string, unknown>>
      executeOutboxWithdraw: (
        item: typeof draftItem,
        options: {
          confirmed: boolean
          withdraw: (id: string) => Promise<{ ok: boolean; error?: string }>
          onToast: (message: string, type?: 'info' | 'success' | 'error') => void
          onUpdated: () => void
        }
      ) => Promise<boolean>
    }>('../src/renderer/src/components/OutboxDraftStrip')

    try {
      setLanguagePreference('zh-CN')
      const confirmHtml = renderToStaticMarkup(createElement(OutboxDraftStrip, {
        items: [draftItem],
        bindings: [{ ...baseBinding, trustMode: 'observe', replyMode: 'draft' }],
        initialConfirmWithdrawId: draftItem.id,
        onUpdated: vi.fn(),
        onToast: vi.fn()
      }))
      expect(confirmHtml).toContain('移出待审列表')
      expect(confirmHtml).toContain('不可再编辑')
      expect(confirmHtml).toContain('确认撤回')
      expect(confirmHtml).toContain('取消')

      const withdraw = vi.fn(async () => ({ ok: true }))
      const onToast = vi.fn()
      const onUpdated = vi.fn()

      // Without explicit confirmation: never calls backend withdraw
      expect(await executeOutboxWithdraw(draftItem, { confirmed: false, withdraw, onToast, onUpdated })).toBe(false)
      expect(withdraw).not.toHaveBeenCalled()
      expect(onUpdated).not.toHaveBeenCalled()

      // With explicit confirmation: calls backend withdraw and refreshes
      expect(await executeOutboxWithdraw(draftItem, { confirmed: true, withdraw, onToast, onUpdated })).toBe(true)
      expect(withdraw).toHaveBeenCalledWith(draftItem.id)
      expect(onUpdated).toHaveBeenCalledTimes(1)
    } finally {
      setLanguagePreference('system')
    }
  })
})
