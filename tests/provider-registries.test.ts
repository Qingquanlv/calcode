import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLI_AGENT_TOOLS, LAUNCHER_TOOLS, TOOL_ORDER, type ToolType } from '../src/shared/agents'
import { githubThreadKey } from '../src/shared/github'
import type { OpenNativeAppRequest, WorkItemSourceKind } from '../src/shared/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { listRepoWorkItems } from '../src/main/services/repo-work-items'
import { SessionChatService } from '../src/main/services/session-chat-service'
import { SettingsStore } from '../src/main/services/settings-store'
import {
  AgentLauncherService,
  buildLaunchCommandSpec,
  parseSessionIdFromJsonLine
} from '../src/main/services/agent-launcher-service'
import {
  buildCliChatCommand,
  parseCliStdout,
  type CliChatImageInput
} from '../src/main/services/cli-chat-transport'
import { buildLaunchAction } from '../src/main/services/native-launcher'
import {
  AgentProviderRegistry,
  createDefaultAgentRegistry
} from '../src/main/providers/agent-registry'
import type { AgentProvider } from '../src/main/providers/agent-provider'
import {
  createDefaultWorkItemSourceRegistry,
  WorkItemSourceRegistry
} from '../src/main/providers/source-registry'
import type {
  NormalizedWorkItemSummary,
  WorkItemSource
} from '../src/main/providers/work-item-source'

describe('AgentProvider & AgentProviderRegistry (Task 3.1)', () => {
  it('registers all 6 built-in tools in TOOL_ORDER and rejects duplicates', () => {
    const registry = createDefaultAgentRegistry()
    expect(registry.list().map((p) => p.tool)).toEqual([...TOOL_ORDER])
    expect(registry.listLauncherProviders().map((p) => p.tool)).toEqual(
      TOOL_ORDER.filter((tool) => (LAUNCHER_TOOLS as readonly ToolType[]).includes(tool))
    )

    const antigravity = registry.require('antigravity')
    expect(antigravity.supportsCliLaunch).toBe(false)
    expect(antigravity.supportsTaskLaunch).toBe(true)
    expect(antigravity.supportsDesktopApp).toBe(true)
    expect(antigravity.buildLaunchCommand).toBeTypeOf('function')
    expect(antigravity.buildResumeCommand).toBeTypeOf('function')
    expect(antigravity.buildChatCommand).toBeUndefined()

    const agy = registry.require('agy')
    expect(agy.supportsCliLaunch).toBe(true)
    expect(agy.supportsDesktopApp).toBe(false)

    expect(() => registry.register(agy)).toThrow(/already registered/i)
    expect(() => new AgentProviderRegistry().require('codex')).toThrow(/not registered/i)
  })

  it('matches buildLaunchCommandSpec, buildCliChatCommand (with multimodal images), parseSessionIdFromJsonLine, parseCliStdout, and buildLaunchAction byte-for-byte', () => {
    const registry = createDefaultAgentRegistry()
    const sampleImages: CliChatImageInput[] = [
      {
        path: '/tmp/screenshot.png',
        name: 'screenshot.png',
        mimeType: 'image/png',
        base64: 'iVBORw0KGgo='
      }
    ]

    for (const tool of LAUNCHER_TOOLS) {
      const provider = registry.require(tool)
      const launchInput = {
        tool,
        title: 'Fix bug #42',
        cwd: '/tmp/repo',
        prompt: 'Fix bug #42',
        model: 'gpt-5',
        effort: 'high' as const,
        predefinedUuid: '11111111-2222-3333-4444-555555555555'
      }
      expect(provider.buildLaunchCommand?.(launchInput)).toEqual(
        buildLaunchCommandSpec(launchInput)
      )
    }

    for (const tool of CLI_AGENT_TOOLS) {
      const provider = registry.require(tool)
      // Plain text chat command parity
      expect(
        provider.buildChatCommand?.({ model: 'gpt-5', prompt: 'Hello' })
      ).toEqual(buildCliChatCommand(tool, 'gpt-5', 'Hello'))

      // Multimodal image chat command parity (Review Focus #6)
      expect(
        provider.buildChatCommand?.({
          model: 'gpt-5',
          prompt: 'Inspect screenshot',
          images: sampleImages
        })
      ).toEqual(buildCliChatCommand(tool, 'gpt-5', 'Inspect screenshot', sampleImages))
    }

    // Explicitly verify Codex -i flag and Claude Code stream-json base64 image block
    const codexChat = registry.require('codex').buildChatCommand!({
      prompt: 'Inspect screenshot',
      images: sampleImages
    })
    expect(codexChat.args).toContain('-i')
    expect(codexChat.args).toContain('/tmp/screenshot.png')

    const claudeChat = registry.require('claude-code').buildChatCommand!({
      prompt: 'Inspect screenshot',
      images: sampleImages
    })
    expect(claudeChat.args).toContain('stream-json')
    expect(claudeChat.stdinPayload).toContain('"media_type":"image/png"')
    expect(claudeChat.stdinPayload).toContain('"data":"iVBORw0KGgo="')

    // Session ID parsing parity
    const codexLine = JSON.stringify({ type: 'thread.started', thread_id: 'thr_123' })
    expect(registry.require('codex').parseSessionIdFromLine?.(codexLine)).toBe(
      parseSessionIdFromJsonLine('codex', codexLine)
    )
    const agyLine = JSON.stringify({ event: 'init', conversation_id: 'conv_abc' })
    expect(registry.require('agy').parseSessionIdFromLine?.(agyLine)).toBe(
      parseSessionIdFromJsonLine('agy', agyLine)
    )

    // parseStdout parity
    expect(registry.require('claude-code').parseStdout?.('hello world', { claudeStreamJson: false })).toEqual(
      parseCliStdout('claude-code', 'hello world', { claudeStreamJson: false })
    )

    // Resume command builder checks
    const agyResume = registry.require('agy').buildResumeCommand!({
      sessionId: 'conv_1',
      text: 'continue please',
      cwd: '/tmp'
    })
    expect(agyResume.args).toContain('--conversation')
    expect(agyResume.args).toContain('conv_1')
    expect(agyResume.stdinPayload).toBe(
      `${JSON.stringify({ event: 'user', message: { content: 'continue please' } })}\n`
    )

    // Resume command multimodal image delivery across all 5 launcher CLIs
    const codexResumeImg = registry.require('codex').buildResumeCommand!({
      sessionId: 'thr_1',
      text: 'check ui',
      cwd: '/tmp',
      images: sampleImages
    })
    expect(codexResumeImg.args).toEqual([
      'exec',
      'resume',
      '--skip-git-repo-check',
      '-i',
      '/tmp/screenshot.png',
      'thr_1',
      '-'
    ])
    expect(codexResumeImg.stdinPayload).toBe('check ui')

    const opencodeResumeImg = registry.require('opencode').buildResumeCommand!({
      sessionId: 'oc_1',
      text: 'check ui',
      cwd: '/tmp',
      images: sampleImages
    })
    expect(opencodeResumeImg.args).toEqual(['run', '--session', 'oc_1', '-f', '/tmp/screenshot.png'])
    expect(opencodeResumeImg.stdinPayload).toBe('check ui')

    const claudeResumeImg = registry.require('claude-code').buildResumeCommand!({
      sessionId: 'cc_1',
      text: 'check ui',
      cwd: '/tmp',
      images: sampleImages
    })
    expect(claudeResumeImg.args).toContain('--resume')
    expect(claudeResumeImg.args).toContain('cc_1')
    expect(claudeResumeImg.args).toContain('--input-format')
    expect(claudeResumeImg.args).toContain('--output-format')
    expect(claudeResumeImg.args).toContain('stream-json')
    expect(claudeResumeImg.stdinPayload).toContain('"media_type":"image/png"')
    expect(claudeResumeImg.stdinPayload).toContain('"data":"iVBORw0KGgo="')

    const agyResumeImg = registry.require('agy').buildResumeCommand!({
      sessionId: 'conv_2',
      text: 'check ui',
      cwd: '/tmp',
      extraWritableDirs: ['/tmp'],
      images: sampleImages
    })
    expect(agyResumeImg.args).toContain('--add-dir')
    expect(agyResumeImg.args).toContain('/tmp')
    expect(agyResumeImg.stdinPayload).toContain('/tmp/screenshot.png')
    expect(agyResumeImg.stdinPayload).toContain('screenshot.png')

    const dshResumeImg = registry.require('deepseek-harness').buildResumeCommand!({
      sessionId: 'dsh_1',
      text: 'check ui',
      cwd: '/tmp',
      images: sampleImages
    })
    expect(dshResumeImg.stdinPayload).toContain('check ui')
    expect(dshResumeImg.stdinPayload).toContain('/tmp/screenshot.png')

    // Native launch plan parity across all 6 tools & modes
    for (const tool of TOOL_ORDER) {
      for (const mode of ['default', 'desktop', 'terminal', 'iterm'] as const) {
        const req: OpenNativeAppRequest = {
          tool,
          sessionId: 'sess-42',
          sessionTitle: 'My Session',
          cwd: '/tmp/repo',
          mode
        }
        expect(registry.require(tool).buildNativeLaunchPlan(req, 'custom-bin')).toEqual(
          buildLaunchAction(req, 'custom-bin')
        )
      }
    }
  })

  it('supports registering a custom synthetic provider into a fresh AgentProviderRegistry', () => {
    const customRegistry = new AgentProviderRegistry()
    const synthetic: AgentProvider = {
      tool: 'codex',
      label: 'Synthetic Codex',
      defaultCliCommand: 'synthetic-codex',
      supportsCliLaunch: true,
      supportsDesktopApp: false,
      createAdapter: () => ({
        tool: 'codex',
        listSessions: async () => ({ items: [] }),
        loadSessionState: async () => null,
        getWatchTarget: () => null
      }),
      buildLaunchCommand: ({ prompt }) => ({
        args: ['run', prompt],
        stdinPayload: ''
      }),
      buildResumeCommand: ({ sessionId, text }) => ({
        args: ['resume', sessionId],
        stdinPayload: text
      }),
      buildNativeLaunchPlan: () => ({
        kind: 'terminal',
        command: 'synthetic-codex',
        copyTitle: false
      })
    }

    customRegistry.register(synthetic)
    expect(customRegistry.list()).toHaveLength(1)
    expect(customRegistry.listLauncherProviders()).toHaveLength(1)
    expect(customRegistry.require('codex').label).toBe('Synthetic Codex')
    expect(customRegistry.createAdapterMap().codex).toBeDefined()
  })
})

describe('WorkItemSource & WorkItemSourceRegistry (Task 3.2)', () => {
  const openDbs: AppCacheDb[] = []

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close()
    }
    vi.restoreAllMocks()
  })

  function createCache(): AppCacheDb {
    const db = new AppCacheDb(':memory:')
    openDbs.push(db)
    return db
  }

  it('registers github and gitlab by default, rejects duplicates, and deduplicates 1:N multi-workflow bindings on the same repo', async () => {
    const cache = createCache()
    // Two separate workflow bindings targeting the exact same GitHub repo (#137 1:N bindings)
    cache.upsertGithubBinding({
      id: 'bind-wf-1',
      name: 'Bug triage',
      provider: 'github',
      repo: 'acme/calcode',
      projectId: null,
      enabled: true,
      trustMode: 'observe',
      agentTool: 'codex'
    })
    cache.upsertGithubBinding({
      id: 'bind-wf-2',
      name: 'PR auto review',
      allowDuplicateRepo: true,
      provider: 'github',
      repo: 'acme/calcode',
      projectId: null,
      enabled: true,
      trustMode: 'auto',
      agentTool: 'agy'
    })

    cache.saveGithubAutomationConfig({
      ghCliPath: process.execPath,
      glabCliPath: process.execPath
    })

    const ghExecFn = vi.fn(async (_bin: string, args: string[]) => {
      const target = args.at(-1) ?? ''
      if (target.includes('/issues/42/comments')) {
        return { stdout: '[]', stderr: '' }
      }
      if (target.includes('/issues/42')) {
        return {
          stdout: JSON.stringify({
            number: 42,
            title: 'Detached CLI runner',
            state: 'open',
            user: { login: 'alice', type: 'User' },
            assignees: [{ login: 'bob' }],
            labels: [{ name: 'bug' }],
            html_url: 'https://github.com/acme/calcode/issues/42',
            updated_at: '2026-12-23T10:00:00Z',
            body: 'Full issue body'
          }),
          stderr: ''
        }
      }
      if (target.includes('/issues?')) {
        return {
          stdout: JSON.stringify([
            {
              number: 42,
              title: 'Detached CLI runner',
              state: 'open',
              user: { login: 'alice', type: 'User' },
              assignees: [{ login: 'bob' }],
              labels: [{ name: 'bug' }],
              html_url: 'https://github.com/acme/calcode/issues/42',
              updated_at: '2026-12-23T10:00:00Z',
              body: 'Survive restart'
            }
          ]),
          stderr: ''
        }
      }
      return { stdout: '[]', stderr: '' }
    })

    const registry = createDefaultWorkItemSourceRegistry({
      cache,
      ghExecFn,
      resolveRemoteSource: async () => null
    })

    expect(registry.list().map((s) => s.kind)).toEqual(['github', 'gitlab'])
    expect(() => registry.register(registry.get('github')!)).toThrow(/already registered/i)

    const ghSource = registry.get('github')!
    expect(ghSource.supportsPullRequests).toBe(true)
    expect(ghSource.supportsCi).toBe(true)

    const listed = await ghSource.listWorkItems({ kind: 'issue', state: 'open' })
    expect(listed.ok).toBe(true)
    expect(listed.items).toHaveLength(1)
    expect(listed.items[0]).toMatchObject({
      sourceKind: 'github',
      scope: 'acme/calcode',
      kind: 'issue',
      itemKey: '#42',
      number: 42,
      sourceRef: 'acme/calcode#42',
      title: 'Detached CLI runner'
    })
    // Crucially: despite 2 bindings for acme/calcode, gh api issues list ran ONLY ONCE!
    const issueListCalls = ghExecFn.mock.calls.filter(([, args]) =>
      (args.at(-1) ?? '').includes('/issues?')
    )
    expect(issueListCalls).toHaveLength(1)

    const detail = await ghSource.getWorkItem({
      scope: 'acme/calcode',
      kind: 'issue',
      itemKey: '#42'
    })
    expect(detail.ok).toBe(true)
    expect(detail.item?.itemKey).toBe('#42')
    expect(detail.item?.body).toBe('Full issue body')
  })

  it('supports registering a non-numeric Jira WorkItemSource without colliding with githubThreadKey (Review Focus #5)', async () => {
    const registry = new WorkItemSourceRegistry()
    const jiraItems: NormalizedWorkItemSummary[] = [
      {
        sourceKind: 'jira',
        host: 'acme.atlassian.net',
        scope: 'PROJ',
        kind: 'issue',
        itemKey: 'PROJ-123',
        sourceRef: 'jira:acme.atlassian.net/PROJ-123',
        title: 'Migrate auth service',
        state: 'open',
        author: 'alice',
        assignees: ['bob'],
        labels: ['backend'],
        url: 'https://acme.atlassian.net/browse/PROJ-123',
        updatedAt: '2026-12-23T12:00:00Z',
        bodyPreview: 'Move OAuth token storage'
      }
    ]

    const jiraSource: WorkItemSource = {
      kind: 'jira' as WorkItemSourceKind,
      displayName: 'Jira',
      supportsPullRequests: false,
      supportsCi: false,
      normalizeSourceRef: (raw: string) => {
        const clean = raw.trim()
        const upperKey = clean.replace(/^jira:/i, '')
        return `jira:${upperKey.toUpperCase()}`
      },
      checkAuth: async () => ({
        installed: true,
        authenticated: true,
        account: 'alice',
        ghPath: null,
        scopes: []
      }),
      listWorkItems: async (query) => ({
        ok: true,
        items: query.scope
          ? jiraItems.filter((item) => item.scope === query.scope)
          : jiraItems,
        warnings: []
      }),
      getWorkItem: async ({ itemKey }) => {
        const hit = jiraItems.find((i) => i.itemKey === itemKey)
        return hit
          ? { ok: true, item: { ...hit, body: hit.bodyPreview, comments: [] } }
          : { ok: false, error: 'Not found' }
      }
    }

    registry.register(jiraSource)
    expect(registry.get('jira')?.supportsPullRequests).toBe(false)
    expect(registry.get('jira')?.supportsCi).toBe(false)

    const normalizedJiraRef = registry.normalizeSourceRef('jira', 'jira:acme.atlassian.net/proj-123')
    expect(normalizedJiraRef).toBe('jira:ACME.ATLASSIAN.NET/PROJ-123')
    // Must not collide with GitHub numeric thread keys
    expect(normalizedJiraRef).not.toBe(githubThreadKey('acme/calcode#123'))

    const listed = await registry.get('jira')!.listWorkItems({ scope: 'PROJ' })
    expect(listed.ok).toBe(true)
    expect(listed.items).toHaveLength(1)
    expect(listed.items[0].itemKey).toBe('PROJ-123')
    expect(listed.items[0].number).toBeUndefined()
    expect(listed.items[0].sourceRef).toBe('jira:acme.atlassian.net/PROJ-123')
  })
})

describe('Main services consume AgentProviderRegistry & WorkItemSourceRegistry (Task 3.3)', () => {
  const openDbs: AppCacheDb[] = []

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close()
    }
    vi.restoreAllMocks()
  })

  function createCache(): AppCacheDb {
    const db = new AppCacheDb(':memory:')
    openDbs.push(db)
    return db
  }

  it('BoardOrchestrator builds adapters from injected agentRegistry without explicit adapters map', async () => {
    const cache = createCache()
    const settingsStore = new SettingsStore(cache)
    const listSessionsSpy = vi.fn(async () => ({ items: [] }))

    const customRegistry = new AgentProviderRegistry()
    for (const builtin of createDefaultAgentRegistry().list()) {
      customRegistry.register({
        ...builtin,
        createAdapter: () => ({
          tool: builtin.tool,
          listSessions: builtin.tool === 'codex' ? listSessionsSpy : async () => ({ items: [] }),
          loadSessionState: async () => null,
          getWatchTarget: () => null
        })
      })
    }

    const orchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      agentRegistry: customRegistry,
      isDesktopAppInstalled: () => false
    })

    const snap = await orchestrator.getBoard(1000, 2000)
    expect(snap.rows).toEqual([])
    expect(listSessionsSpy).toHaveBeenCalled()

    // Partial registry + saveSettings(enabledAgents) must NOT activate unregistered tools (Important #5)
    const partialRegistry = new AgentProviderRegistry()
    partialRegistry.register({
      ...createDefaultAgentRegistry().require('codex'),
      createAdapter: () => ({
        tool: 'codex',
        listSessions: listSessionsSpy,
        loadSessionState: async () => null,
        getWatchTarget: () => null
      })
    })
    const partialOrchestrator = new BoardOrchestrator({
      cache,
      settingsStore,
      agentRegistry: partialRegistry,
      isDesktopAppInstalled: () => false
    })
    await partialOrchestrator.saveSettings({
      enabledAgents: {
        codex: true,
        'claude-code': true,
        agy: true,
        antigravity: true,
        opencode: true,
        'deepseek-harness': true
      }
    })
    const partialSnap = await partialOrchestrator.getBoard(1000, 2000)
    expect(partialSnap.rows).toEqual([])
  })

  it('listRepoWorkItems delegates to an injected WorkItemSourceRegistry without hardcoded switch branches', async () => {
    const cache = createCache()
    const customListSpy = vi.fn(async () => ({
      ok: true,
      items: [
        {
          sourceKind: 'github' as const,
          host: null,
          scope: 'custom/repo',
          kind: 'issue' as const,
          itemKey: '#77',
          number: 77,
          sourceRef: 'custom/repo#77',
          title: 'From custom source registry',
          state: 'open' as const,
          author: 'alice',
          assignees: [],
          labels: [],
          url: 'https://github.com/custom/repo/issues/77',
          updatedAt: '2026-12-23T12:00:00Z',
          bodyPreview: 'Registry injected',
          projectId: null,
          projectName: null
        }
      ],
      queriedScopes: ['custom/repo'],
      warnings: []
    }))

    const customSources = new WorkItemSourceRegistry()
    customSources.register({
      kind: 'github',
      displayName: 'Custom GitHub',
      supportsPullRequests: true,
      supportsCi: true,
      normalizeSourceRef: (raw) => `github:${raw.toLowerCase()}`,
      checkAuth: async () => ({
        installed: true,
        authenticated: true,
        account: 'alice',
        ghPath: null,
        scopes: []
      }),
      listWorkItems: customListSpy,
      getWorkItem: async () => ({ ok: false, error: 'unused' })
    })

    const result = await listRepoWorkItems(
      {
        cache,
        sourceRegistry: customSources
      },
      { kind: 'issue', state: 'open' }
    )

    expect(customListSpy).toHaveBeenCalledTimes(1)
    expect(result.ok).toBe(true)
    expect(result.items).toHaveLength(1)
    expect(result.items[0].title).toBe('From custom source registry')
    expect(result.items[0].number).toBe(77)
    expect(result.queriedRepos).toEqual(['custom/repo'])
  })

  it('buildLaunchAction, AgentLauncherService, and SessionChatService accept injected AgentProviderRegistry', async () => {
    const cache = createCache()
    const settingsStore = new SettingsStore(cache)

    const buildNativeSpy = vi.fn(() => ({
      kind: 'terminal' as const,
      command: 'custom-open-cmd',
      copyTitle: false as const
    }))
    const buildLaunchSpy = vi.fn(() => ({
      args: ['-e', 'console.log(JSON.stringify({ custom_id: "sess-from-registry" }))'],
      stdinPayload: ''
    }))
    const parseSessionSpy = vi.fn((line: string) => {
      try {
        const parsed = JSON.parse(line) as { custom_id?: string }
        return parsed.custom_id ?? null
      } catch {
        return null
      }
    })
    const buildResumeSpy = vi.fn(() => ({
      args: ['-e', 'process.stdout.write("resumed-via-registry")'],
      stdinPayload: ''
    }))

    const customRegistry = new AgentProviderRegistry()
    for (const builtin of createDefaultAgentRegistry().list()) {
      if (builtin.tool === 'codex') {
        customRegistry.register({
          ...builtin,
          buildNativeLaunchPlan: buildNativeSpy,
          buildLaunchCommand: buildLaunchSpy,
          parseSessionIdFromLine: parseSessionSpy,
          buildResumeCommand: buildResumeSpy
        })
      } else {
        customRegistry.register(builtin)
      }
    }

    // 1. buildLaunchAction delegates to injected registry
    const plan = buildLaunchAction(
      { tool: 'codex', sessionId: 's1', sessionTitle: 'T', mode: 'default' },
      undefined,
      customRegistry
    )
    expect(buildNativeSpy).toHaveBeenCalledTimes(1)
    expect(plan).toEqual({ kind: 'terminal', command: 'custom-open-cmd', copyTitle: false })

    // 2. AgentLauncherService delegates launch command & sessionId parsing to injected registry
    settingsStore.saveSettings({ agentCommands: { codex: process.execPath } })
    const launcher = new AgentLauncherService({
      settingsStore,
      agentRegistry: customRegistry
    })
    const launched = await launcher.launchSession({
      tool: 'codex',
      title: 'Test',
      prompt: 'hi',
      cwd: process.cwd()
    })
    expect(buildLaunchSpy).toHaveBeenCalledTimes(1)
    expect(parseSessionSpy).toHaveBeenCalled()
    expect(launched.sessionId).toBe('sess-from-registry')
    await launched.firstTurnDone

    // 3. SessionChatService delegates resume command to injected registry
    const chunks: string[] = []
    const chatService = new SessionChatService({
      settingsStore,
      agentRegistry: customRegistry,
      onStream: (ev) => {
        if (ev.chunk) chunks.push(ev.chunk)
      }
    })
    const sent = await chatService.sendMessage({
      tool: 'codex',
      sessionId: 'sess-from-registry',
      text: 'follow up',
      cwd: process.cwd()
    })
    expect(sent.ok).toBe(true)
    await chatService.waitForSendDone('codex', 'sess-from-registry')
    expect(buildResumeSpy).toHaveBeenCalledTimes(1)
    expect(chunks.join('')).toContain('resumed-via-registry')
  })

  it('passes --add-dir for extraWritableDirs on codex launch, claude-code launch/resume, and agy launch/resume, but NEVER on codex resume', () => {
    const registry = createDefaultAgentRegistry()
    const sharedDir = '/tmp/calcode-shared/tag-demo'

    const codexLaunch = registry.require('codex').buildLaunchCommand!({
      tool: 'codex',
      title: 'Demo',
      prompt: 'hi',
      cwd: '/tmp/repo',
      extraWritableDirs: [sharedDir, sharedDir, '  ']
    })
    expect(codexLaunch.args.filter((a) => a === '--add-dir')).toHaveLength(1)
    expect(codexLaunch.args).toContain(sharedDir)

    const codexResume = registry.require('codex').buildResumeCommand!({
      sessionId: 'codex-1',
      text: 'continue',
      cwd: '/tmp/repo',
      extraWritableDirs: [sharedDir]
    })
    expect(codexResume.args).not.toContain('--add-dir')

    const claudeLaunch = registry.require('claude-code').buildLaunchCommand!({
      tool: 'claude-code',
      title: 'Demo',
      prompt: 'hi',
      cwd: '/tmp/repo',
      extraWritableDirs: [sharedDir]
    })
    expect(claudeLaunch.args).toContain('--add-dir')
    expect(claudeLaunch.args).toContain(sharedDir)

    const claudeResume = registry.require('claude-code').buildResumeCommand!({
      sessionId: 'claude-1',
      text: 'continue',
      cwd: '/tmp/repo',
      extraWritableDirs: [sharedDir]
    })
    expect(claudeResume.args).toContain('--add-dir')
    expect(claudeResume.args).toContain(sharedDir)

    const agyLaunch = registry.require('agy').buildLaunchCommand!({
      tool: 'agy',
      title: 'Demo',
      prompt: 'hi',
      cwd: '/tmp/repo',
      extraWritableDirs: [sharedDir, sharedDir]
    })
    expect(agyLaunch.args.filter((a) => a === '--add-dir')).toHaveLength(1)
    expect(agyLaunch.args).toContain(sharedDir)

    const agyResume = registry.require('agy').buildResumeCommand!({
      sessionId: 'agy-1',
      text: 'continue',
      cwd: '/tmp/repo',
      extraWritableDirs: [sharedDir]
    })
    expect(agyResume.args).toContain('--add-dir')
    expect(agyResume.args).toContain(sharedDir)
  })
})
