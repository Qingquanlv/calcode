import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeFakeNodeCli } from './helpers/fake-cli'
import { AppCacheDb } from '../src/main/db/app-cache'
import { SettingsStore } from '../src/main/services/settings-store'
import {
  AgentLauncherService,
  UncertainAgentLaunchError,
  extractCliFailureDetail,
  getAgentLaunchOptions,
  buildCalendarSession,
  buildLaunchCommandSpec,
  parseSessionIdFromJsonLine
} from '../src/main/services/agent-launcher-service'
import {
  CalendarSessionScheduler,
  MISSED_GRACE_WINDOW_MS
} from '../src/main/services/calendar-session-scheduler'
import {
  createGitWorktree,
  isGitRepository,
  listGitBranches,
  removeGitWorktree,
  type CreateWorktreeResult
} from '../src/main/services/project-git-service'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Projects & Calendar Automation SQLite persistence', () => {
  it('registers projects by folder path, migrates temp eventId, and resolves unsynced local events', () => {
    const cache = new AppCacheDb(':memory:')
    const repoDir = makeTempDir('asg-proj-')

    const p1 = cache.upsertProjectByPath(repoDir)
    expect(p1.rootPath).toBe(repoDir)
    expect(cache.listProjects()).toHaveLength(1)

    // Re-upserting same path updates existing project without duplicating
    const p2 = cache.upsertProjectByPath(repoDir, 'custom-proj')
    expect(p2.id).toBe(p1.id)
    expect(p2.name).toBe('custom-proj')
    expect(cache.listProjects()).toHaveLength(1)
    expect(cache.listKnownProjectNames()).toContain('custom-proj')

    const tempId = 'local-1700000000-abc'
    const saved = cache.upsertCalendarAutomation(tempId, {
      projectId: p1.id,
      agentTool: 'codex',
      agentModel: 'gpt-6.3-astra',
      agentEffort: 'xhigh',
      autoCreateSession: true,
      createWorktree: true,
      baseBranch: 'main'
    })
    expect(saved.projectPath).toBe(repoDir)
    expect(saved.status).toBe('pending')

    // Save unsynced local create op and verify getEffectiveCalendarEvents surfaces it
    cache.saveLocalCalendarCache({
      events: [],
      calendars: [],
      defaultCalendarName: '个人',
      pendingOps: [
        {
          kind: 'create',
          tempId,
          input: {
            projectName: 'custom-proj',
            title: '实现工作流',
            startAt: 1_700_000_000_000,
            endAt: 1_700_003_600_000,
            notes: '注意边界条件'
          }
        }
      ],
      updatedAt: 1_700_000_000_000
    })

    const effective = cache.getEffectiveCalendarEvents()
    expect(effective).toHaveLength(1)
    expect(effective[0].eventId).toBe(tempId)
    expect(effective[0].notes).toBe('注意边界条件')

    // Migrate tempId -> EventKit real ID
    cache.migrateCalendarAutomationEventId(tempId, 'ek-real-999')
    expect(cache.getCalendarAutomation(tempId)).toBeNull()
    const migrated = cache.getCalendarAutomation('ek-real-999')
    expect(migrated?.agentTool).toBe('codex')
    expect(migrated?.baseBranch).toBe('main')
    cache.close()
  })
})

describe('Project Git service & centralized Worktree creation', () => {
  async function createRepo() {
    const repoDir = makeTempDir('asg-git-repo-')
    expect(await isGitRepository(repoDir)).toBe(false)

    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'README.md'), '# hello\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
    return repoDir
  }

  it('lists branches and creates a worktree from the chosen base branch', async () => {
    const repoDir = await createRepo()
    const wtRoot = makeTempDir('asg-wt-root-')
    execFileSync('git', ['checkout', '-b', 'develop'], { cwd: repoDir })
    writeFileSync(join(repoDir, 'dev.txt'), 'dev\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'dev commit'], { cwd: repoDir })
    execFileSync('git', ['checkout', 'main'], { cwd: repoDir })

    const branchInfo = await listGitBranches(repoDir)
    expect(branchInfo.isGitRepo).toBe(true)
    expect(branchInfo.defaultBranch).toBe('main')
    expect(branchInfo.branches).toEqual(expect.arrayContaining(['main', 'develop']))

    const wt = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'demo-app',
      taskTitle: 'Fix login flow',
      baseBranch: 'develop',
      worktreesRoot: wtRoot,
      now: Date.UTC(2026, 11, 19, 10, 30)
    })

    expect(wt.worktreePath.startsWith(join(wtRoot, 'demo-app'))).toBe(true)
    expect(existsSync(join(wt.worktreePath, 'dev.txt'))).toBe(true)
    expect(wt.branchName).toMatch(/^calcode\/fix-login-flow-/)
  })

  it('persists a plan before Git runs, resumes it, and reuses the checkout without changing local work', async () => {
    const input = {
      repoPath: await createRepo(), projectName: 'demo', baseBranch: 'main',
      worktreesRoot: makeTempDir('calcode-recover-'), taskTitle: 'Recover'
    }
    let previous!: CreateWorktreeResult
    await expect(createGitWorktree({
      ...input,
      onPlanned(plan) {
        previous = plan
        throw new Error('interrupted')
      }
    })).rejects.toThrow('interrupted')
    expect(existsSync(previous.worktreePath)).toBe(false)
    const onPlanned = vi.fn()
    expect(await createGitWorktree({ ...input, previous, onPlanned })).toEqual(previous)
    expect(onPlanned).toHaveBeenCalledExactlyOnceWith(previous)
    const note = join(previous.worktreePath, 'notes.txt')
    writeFileSync(note, 'unfinished')
    expect(await createGitWorktree({ ...input, previous, onPlanned })).toEqual(previous)
    expect(onPlanned).toHaveBeenCalledTimes(1)
    expect(readFileSync(note, 'utf8')).toBe('unfinished')

    const otherRepo = await createRepo()
    await expect(createGitWorktree({ ...input, previous, repoPath: otherRepo })).rejects.toThrow()
    execFileSync('git', ['checkout', '-b', 'other'], { cwd: previous.worktreePath })
    await expect(createGitWorktree({ ...input, previous })).rejects.toThrow()
    expect(readFileSync(note, 'utf8')).toBe('unfinished')
  })

  it('refuses a branch conflict or an untrusted destination without creating a second worktree', async () => {
    const repoPath = await createRepo()
    const worktreesRoot = makeTempDir('calcode-wt-root-')
    const input = { repoPath, projectName: 'demo', taskTitle: 'Fix', baseBranch: 'main', worktreesRoot }
    const previous = { worktreePath: join(worktreesRoot, 'demo', 'fix'), branchName: 'calcode/fix' }
    const other = makeTempDir('calcode-wt-other-')
    await expect(createGitWorktree({
      ...input, previous: { ...previous, worktreePath: join(other, 'demo', 'fix') }
    })).rejects.toThrow()
    symlinkSync(other, join(worktreesRoot, 'demo'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(createGitWorktree({ ...input, previous })).rejects.toThrow()
    expect(existsSync(join(other, 'fix'))).toBe(false)
    execFileSync('git', ['branch', previous.branchName], { cwd: repoPath })
    const conflicting = { ...previous, worktreePath: join(other, 'demo', 'fix') }
    await expect(createGitWorktree({ ...input, worktreesRoot: other, previous: conflicting })).rejects.toThrow()
    expect(existsSync(conflicting.worktreePath)).toBe(false)
    expect(execFileSync('git', ['branch', '--list', previous.branchName], { cwd: repoPath, encoding: 'utf8' }))
      .toContain(previous.branchName)
  })

  it('serializes concurrent createGitWorktree and removeGitWorktree calls on the same repo without git lock collisions', async () => {
    const bareOrigin = makeTempDir('asg-bare-origin-')
    execFileSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareOrigin })
    const repoDir = await createRepo()
    execFileSync('git', ['remote', 'add', 'origin', bareOrigin], { cwd: repoDir })
    execFileSync('git', ['push', '-u', 'origin', 'main'], { cwd: repoDir })
    const wtRoot = makeTempDir('asg-wt-parallel-')

    // Verify all 4 concurrent creations on the same repo serialize strictly in FIFO order
    // without triggering git .lock collisions on fetch / worktree add.
    const plannedOrder: string[] = []
    const completedOrder: string[] = []
    const trackedCreate = async (title: string) => {
      const res = await createGitWorktree({
        repoPath: repoDir,
        projectName: 'calcode',
        taskTitle: title,
        baseBranch: 'main',
        worktreesRoot: wtRoot,
        onPlanned() {
          plannedOrder.push(title)
        }
      })
      completedOrder.push(title)
      return res
    }

    const results = await Promise.all([
      trackedCreate('issue-31'),
      trackedCreate('issue-32'),
      trackedCreate('issue-33'),
      trackedCreate('issue-34')
    ])

    expect(plannedOrder).toHaveLength(4)
    expect(completedOrder).toEqual(plannedOrder)
    expect(new Set(results.map((r) => r.branchName)).size).toBe(4)
    expect(new Set(results.map((r) => r.worktreePath)).size).toBe(4)
    for (const wt of results) {
      expect(existsSync(join(wt.worktreePath, 'README.md'))).toBe(true)
    }

    // Concurrent create + remove on the same repository also serialize safely
    const [created5, removed1, removed2] = await Promise.all([
      createGitWorktree({
        repoPath: repoDir,
        projectName: 'calcode',
        taskTitle: 'issue-35',
        baseBranch: 'main',
        worktreesRoot: wtRoot
      }),
      removeGitWorktree({
        repoPath: repoDir,
        worktreePath: results[0].worktreePath,
        branchName: results[0].branchName
      }),
      removeGitWorktree({
        repoPath: repoDir,
        worktreePath: results[1].worktreePath,
        branchName: results[1].branchName
      })
    ])

    expect(existsSync(join(created5.worktreePath, 'README.md'))).toBe(true)
    expect(removed1.ok).toBe(true)
    expect(removed2.ok).toBe(true)
  })

  it('releases the per-repo worktree lock after a failed creation so subsequent creations succeed', async () => {
    const repoDir = await createRepo()
    const wtRoot = makeTempDir('asg-wt-fail-')

    await expect(
      createGitWorktree({
        repoPath: repoDir,
        projectName: 'calcode',
        taskTitle: 'bad-base',
        baseBranch: 'non-existent-branch',
        worktreesRoot: wtRoot
      })
    ).rejects.toThrow(/创建 Git Worktree 失败/)

    const recovered = await createGitWorktree({
      repoPath: repoDir,
      projectName: 'calcode',
      taskTitle: 'good-base',
      baseBranch: 'main',
      worktreesRoot: wtRoot
    })
    expect(existsSync(join(recovered.worktreePath, 'README.md'))).toBe(true)
  })
})

describe('Agent launcher command specs & JSON session ID parsing', () => {
  it('does not claim a Claude session from a local UUID on failure or a silent exit', async () => {
    const dir = makeTempDir('calcode-claude-')
    const stub = writeFakeNodeCli(
      dir,
      'fake claude',
      'setTimeout(() => { process.stderr.write("login failed\\n", () => process.exit(1)); }, 500);'
    )
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache)
    settingsStore.saveSettings({ agentCommands: { 'claude-code': stub } })
    const launcher = new AgentLauncherService({ cache, settingsStore })
    try {
      const firstErr = await launcher
        .launchSession({ tool: 'claude-code', title: 'test', prompt: 'test' })
        .catch((err) => err)
      expect(firstErr).toBeInstanceOf(UncertainAgentLaunchError)
      expect(firstErr.message).toContain('login failed')
      writeFakeNodeCli(
        dir,
        'fake claude',
        'console.log(JSON.stringify({ type: "result", is_error: true, session_id: "draft" }));'
      )
      await expect(launcher.launchSession({ tool: 'claude-code', title: 'test', prompt: 'test' }))
        .rejects.toBeInstanceOf(UncertainAgentLaunchError)
      writeFakeNodeCli(
        dir,
        'fake claude',
        [
          'console.log(JSON.stringify({ type: "system", session_id: "other" }));',
          'process.stdout.write(JSON.stringify({ type: "system", session_id: process.argv[4] }));'
        ].join('\n')
      )
      const result = await launcher.launchSession({ tool: 'claude-code', title: 'test', prompt: 'test' })
      expect(result.sessionId).toMatch(/^[a-f0-9-]{36}$/)
      writeFakeNodeCli(dir, 'fake claude', 'process.exit(0);')
      await expect(launcher.launchSession({ tool: 'claude-code', title: 'test', prompt: 'test' }))
        .rejects.toBeInstanceOf(UncertainAgentLaunchError)

      // AGY NDJSON error envelope is surfaced in launch errors when CLI exits before init
      const agyStub = writeFakeNodeCli(
        dir,
        'fake-agy',
        [
          'process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "", status: "ERROR", error: "invalid model selection: conflicts with --effort=medium" } }) + "\\n", () => process.exit(1));'
        ].join('\n')
      )
      settingsStore.saveSettings({ agentCommands: { agy: agyStub } })
      const agyErr = await launcher
        .launchSession({ tool: 'agy', title: 'test', prompt: 'test' })
        .catch((err) => err)
      expect(agyErr).toBeInstanceOf(UncertainAgentLaunchError)
      expect(agyErr.message).toContain('invalid model selection: conflicts with --effort=medium')
      expect(
        extractCliFailureDetail(
          '',
          '{"event":"result","result":{"conversation_id":"","status":"ERROR","error":"--effort is not supported for model"}}'
        )?.summary
      ).toContain('--effort is not supported for model')
    } finally {
      launcher.stopAll()
      cache.close()
    }
  }, 15_000)

  it('builds the picker without running version checks or disabled commands', async () => {
    const dir = makeTempDir('calcode-options-')
    const marker = join(dir, 'called')
    const binary = writeFakeNodeCli(
      dir,
      'fake CLI',
      `require("node:fs").appendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(" ") + "\\n");`
    )
    const cache = new AppCacheDb(':memory:')
    const settings = new SettingsStore(cache)
    const enabledAgents = settings.getSettings().enabledAgents!
    const agentCommands = Object.fromEntries(Object.keys(enabledAgents).map(tool => [tool, binary]))
    settings.saveSettings({ enabledAgents: { ...enabledAgents, opencode: false }, agentCommands })
    try {
      vi.stubEnv('HOME', dir)
      if (process.platform === 'win32') vi.stubEnv('USERPROFILE', dir)
      expect(homedir()).toBe(dir)
      mkdirSync(join(dir, '.codex'))
      writeFileSync(join(dir, '.codex', 'config.toml'), 'model = "fixture-codex"')
      mkdirSync(join(dir, '.claude'))
      writeFileSync(join(dir, '.claude', 'settings.json'), '{"model":"fixture-claude"}')
      mkdirSync(join(dir, '.gemini', 'antigravity-cli'), { recursive: true })
      writeFileSync(join(dir, '.gemini', 'antigravity-cli', 'settings.json'), '{"model":"fixture-agy"}')
      const options = await getAgentLaunchOptions(settings, { isDesktopInstalled: () => false })
      expect(options.map(option => option.tool)).toEqual(['codex', 'claude-code', 'agy', 'deepseek-harness'])
      expect(options.slice(0, 3).map(option => option.defaultModel)).toEqual([
        'fixture-codex',
        'fixture-claude',
        'fixture-agy'
      ])
      const withDesktop = await getAgentLaunchOptions(settings, { isDesktopInstalled: (t) => t === 'antigravity' })
      expect(withDesktop.map(option => option.tool)).toEqual([
        'codex',
        'claude-code',
        'antigravity',
        'agy',
        'deepseek-harness'
      ])
      const agyOption = options.find(option => option.tool === 'agy')
      expect(agyOption?.models).toContain('gemini-4-neon')
      expect(agyOption?.models).toContain('gemini-4-carbon')
      expect(agyOption?.models).toContain('claude-opus-5-5')
      expect(agyOption?.models).not.toContain('gemini-4-neon-high')
      expect(agyOption?.effortLevels).toEqual(['default', 'low', 'medium', 'high', 'xhigh'])
      expect(agyOption?.modelEffortLevels?.['gemini-4-carbon']).toEqual(['default', 'low', 'medium', 'high'])
      expect(agyOption?.modelEffortLevels?.['gemini-pro-orchestrator-neon']).toEqual(['default'])
      expect(existsSync(marker)).toBe(false)
    } finally {
      vi.unstubAllEnvs()
      cache.close()
    }
  })

  it('rejects a missing working directory and tracks completion after a CLI returns its ID', async () => {
    const dir = makeTempDir('calcode-cli-')
    const stub = writeFakeNodeCli(
      dir,
      'fake-agent',
      [
        'console.log(JSON.stringify({ type: "item.started", thread_id: "child" }));',
        'console.log(JSON.stringify({ session_id: "not-the-thread" }));',
        'console.log(JSON.stringify({ thread_id: "untyped" }));',
        'console.log(JSON.stringify({ type: "thread.started", thread_id: "test-session" }));'
      ].join('\n')
    )
    const cache = new AppCacheDb(':memory:')
    const settingsStore = new SettingsStore(cache)
    settingsStore.saveSettings({ agentCommands: { codex: stub } })
    const launcher = new AgentLauncherService({ cache, settingsStore })
    const input = { tool: 'codex' as const, title: 'test', prompt: 'test' }
    await expect(launcher.launchSession({ ...input, cwd: join(dir, 'gone') })).rejects.toThrow('项目目录')
    const result = await launcher.launchSession({ ...input, cwd: dir })
    expect(result.sessionId).toBe('test-session')
    expect(result.firstTurnDone).toBeInstanceOf(Promise)
    await result.firstTurnDone
    cache.close()
  })

  it('builds workspace-writable non-interactive CLI args for all 4 tools', () => {
    const codex = buildLaunchCommandSpec({
      tool: 'codex',
      title: 'Test',
      prompt: 'Do X',
      cwd: '/tmp/repo',
      model: 'gpt-6.3-astra',
      effort: 'xhigh'
    })
    expect(codex.args).toEqual([
      'exec',
      '--skip-git-repo-check',
      '--json',
      '-s',
      'workspace-write',
      '-C',
      '/tmp/repo',
      '-m',
      'gpt-6.3-astra',
      '-c',
      'model_reasoning_effort=xhigh',
      '-'
    ])
    expect(codex.stdinPayload).toBe('Do X')

    const claude = buildLaunchCommandSpec({
      tool: 'claude-code',
      title: 'My Task',
      prompt: 'Do Y',
      model: 'opus',
      effort: 'high',
      predefinedUuid: '11111111-1111-1111-1111-111111111111'
    })
    expect(claude.args.slice(1, 3)).toEqual(['--session-id', '11111111-1111-1111-1111-111111111111'])
    expect(claude.args).toContain('--permission-mode')
    expect(claude.args).toContain('acceptEdits')
    expect(claude.args).toContain('--effort')
    expect(claude.args).toContain('high')

    const agy = buildLaunchCommandSpec({
      tool: 'agy',
      title: 'AGY Task',
      prompt: 'Do AGY',
      model: 'gemini-4-neon',
      effort: 'medium'
    })
    expect(agy.args).toEqual([
      '--mode',
      'auto',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-4-neon',
      '--effort',
      'medium'
    ])
    expect(JSON.parse(agy.stdinPayload)).toEqual({
      event: 'user',
      message: { content: 'Do AGY' }
    })

    // Legacy effort-suffixed AGY model + explicit effort normalizes to base alias + --effort
    const agyLegacyConflict = buildLaunchCommandSpec({
      tool: 'agy',
      title: 'Legacy AGY',
      prompt: 'Do AGY',
      model: 'gemini-4-neon-high',
      effort: 'medium'
    })
    expect(agyLegacyConflict.args).toEqual([
      '--mode',
      'auto',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-4-neon',
      '--effort',
      'medium'
    ])

    // Legacy effort-suffixed AGY model without explicit effort stays exact without --effort
    const agyLegacyExact = buildLaunchCommandSpec({
      tool: 'agy',
      title: 'Legacy Exact',
      prompt: 'Do AGY',
      model: 'gemini-4-neon-high',
      effort: 'default'
    })
    expect(agyLegacyExact.args).toEqual([
      '--mode',
      'auto',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-4-neon-high'
    ])

    // Unsupported AGY effort combinations are safely clamped or omitted
    const agyOrchestrator = buildLaunchCommandSpec({
      tool: 'agy',
      title: 'Orchestrator',
      prompt: 'Do AGY',
      model: 'gemini-pro-orchestrator-neon',
      effort: 'medium'
    })
    expect(agyOrchestrator.args).not.toContain('--effort')
    expect(agyOrchestrator.args).toContain('gemini-pro-orchestrator-neon')

    const agyCarbonClamp = buildLaunchCommandSpec({
      tool: 'agy',
      title: 'Carbon Clamp',
      prompt: 'Do AGY',
      model: 'gemini-4-carbon',
      effort: 'xhigh'
    })
    expect(agyCarbonClamp.args).toContain('--model')
    expect(agyCarbonClamp.args).toContain('gemini-4-carbon')
    expect(agyCarbonClamp.args.slice(-2)).toEqual(['--effort', 'high'])

    const agyNeonMaxClamp = buildLaunchCommandSpec({
      tool: 'agy',
      title: 'Neon Max Clamp',
      prompt: 'Do AGY',
      model: 'gemini-4-neon',
      effort: 'max'
    })
    expect(agyNeonMaxClamp.args.slice(-2)).toEqual(['--effort', 'xhigh'])

    // Git Worktree `.git` pointer file automatically grants `--add-dir <mainRepoRoot>` for `agy`
    const fakeMainRepo = makeTempDir('calcode-agy-main-')
    const fakeWorktree = makeTempDir('calcode-agy-wt-')
    const gitWorktreeMeta = join(fakeMainRepo, '.git', 'worktrees', 'demo-wt')
    mkdirSync(gitWorktreeMeta, { recursive: true })
    writeFileSync(join(fakeWorktree, '.git'), `gitdir: ${gitWorktreeMeta}\n`, 'utf8')
    const agyWt = buildLaunchCommandSpec({
      tool: 'agy',
      title: 'AGY WT Task',
      prompt: 'Do WT',
      cwd: fakeWorktree
    })
    const addDirIdx = agyWt.args.indexOf('--add-dir')
    expect(addDirIdx).toBeGreaterThan(-1)
    expect(agyWt.args[addDirIdx + 1]).toBe(fakeMainRepo)

    const opencode = buildLaunchCommandSpec({
      tool: 'opencode',
      title: 'My Task',
      prompt: 'Do Z',
      model: 'openai/gpt-6.3-astra'
    })
    expect(opencode.args).toEqual([
      'run',
      '--title',
      'My Task',
      '--auto',
      '--format',
      'json',
      '-m',
      'openai/gpt-6.3-astra'
    ])
    expect(opencode.stdinPayload).toBe('Do Z')

    const dsh = buildLaunchCommandSpec({
      tool: 'deepseek-harness',
      title: 'DSH Task',
      prompt: 'Do W'
    })
    expect(dsh.args).toEqual(['--profile', 'headless', '--json', '-'])
    expect(dsh.stdinPayload).toBe('Do W')
  })

  it('parses session IDs from JSONL lines for codex, claude-code, opencode, and dsh', () => {
    expect(
      parseSessionIdFromJsonLine('codex', '{"type":"thread.started","thread_id":"thr_123"}')
    ).toBe('thr_123')
    expect(
      parseSessionIdFromJsonLine('claude-code', '{"type":"system","session_id":"uuid-abc"}')
    ).toBe('uuid-abc')
    expect(
      parseSessionIdFromJsonLine(
        'agy',
        '{"event":"init","conversation_id":"agy-conv-123","init":{"cwd":"/tmp"}}'
      )
    ).toBe('agy-conv-123')
    expect(
      parseSessionIdFromJsonLine(
        'agy',
        '{"event":"step_update","step_update":{"conversation_id":"agy-conv-123"}}'
      )
    ).toBeNull()
    const sessionID = 'ses_' + 'a'.repeat(26)
    for (const [type, partType] of [['step_start', 'step-start'], ['text', 'text'], ['step_finish', 'step-finish']]) {
      const part = { type: partType, sessionID, messageID: 'msg_1' }
      expect(parseSessionIdFromJsonLine('opencode', JSON.stringify({ type, sessionID, part }))).toBe(sessionID)
    }
    expect(
      parseSessionIdFromJsonLine(
        'deepseek-harness',
        '{"type":"session","sessionId":"session-dsh-42","cwd":"/tmp"}'
      )
    ).toBe('session-dsh-42')
  })

  it('ignores OpenCode tool events and ambiguous IDs even with a top-level sessionID', () => {
    const sessionID = 'ses_' + 'a'.repeat(26)
    const other = 'ses_' + 'a'.repeat(25) + 'b'
    const part = { type: 'step-start', sessionID }
    const start = { type: 'step_start', sessionID, part }
    for (const event of [
      { sessionID },
      { type: 'step_start', sessionId: sessionID, part },
      { type: 'tool_use', sessionID, part: { ...part, type: 'tool' } },
      { ...start, parentID: other },
      { ...start, session_id: other },
      { ...start, part: undefined },
      { ...start, part: { ...part, type: 'tool' } },
      { ...start, part: { ...part, sessionID: other } }
    ]) {
      expect(parseSessionIdFromJsonLine('opencode', JSON.stringify(event))).toBeNull()
    }
  })

  it('ignores unrelated events and nested IDs before binding a launch', () => {
    expect(parseSessionIdFromJsonLine('codex', '{"type":"thread.started","session_id":"shared"}')).toBeNull()
    expect(parseSessionIdFromJsonLine('codex', '{"type":"item.completed","thread_id":"child"}')).toBeNull()
    for (const field of ['part', 'info', 'properties']) {
      expect(parseSessionIdFromJsonLine('opencode', JSON.stringify({ [field]: { sessionID: 'child' } }))).toBeNull()
    }
    expect(parseSessionIdFromJsonLine('deepseek-harness', '{"type":"tool","sessionId":"child"}')).toBeNull()
  })

  it('builds prompt including title, project, schedule, worktree branch, and notes', () => {
    const { title, prompt } = buildCalendarSession(
      {
        eventId: 'occurrence-1',
        title: '补齐自动化测试',
        projectName: 'asg',
        startAt: new Date(2026, 11, 19, 10, 0).getTime(),
        endAt: new Date(2026, 11, 19, 11, 0).getTime(),
        notes: '覆盖 worktree 与超时逻辑'
      },
      { tool: 'opencode', worktreeBranch: 'asg/test-branch', baseBranch: 'main' }
    )
    expect(title).toMatch(/^\[asg\] 补齐自动化测试 · [A-F0-9]{8}$/)
    expect(prompt).not.toContain(title)
    expect(prompt).toContain('任务标题：补齐自动化测试')
    expect(prompt).toContain('所属项目：asg')
    expect(prompt).toContain('当前工作分支：asg/test-branch（基于 main 新建 Worktree）')
    expect(prompt).toContain('覆盖 worktree 与超时逻辑')
  })

  it.each(['codex', 'claude-code', 'agy', 'opencode', 'deepseek-harness'] as const)(
    'keeps the event suffix and unabridged instructions for long %s titles', tool => {
      const event = {
        eventId: 'series::1', projectName: '工具'.repeat(80), title: '测试🚀'.repeat(80),
        startAt: 1000, endAt: 2000, notes: '完整要求'
      }
      const { title, prompt } = buildCalendarSession(event, { tool })
      expect(title.length).toBeLessThanOrEqual(80)
      expect(title).toMatch(/^\[工具.+\] 测试🚀.+ · [A-F0-9]{8}$/)
      expect(Buffer.from(title).toString()).toBe(title)
      expect(prompt).toContain(event.projectName)
      expect(prompt).toContain(event.title)
      expect(prompt).toContain(event.notes)
      expect(buildCalendarSession(event, { tool }).title).toBe(title)
      const { args, stdinPayload } = buildLaunchCommandSpec({ tool, title, prompt })
      expect(args).not.toContain(prompt)
      const effectivePrompt =
        tool === 'agy'
          ? (JSON.parse(stdinPayload) as { message: { content: string } }).message.content
          : stdinPayload
      expect(effectivePrompt).toBe(prompt)
      if (tool === 'codex' || tool === 'agy' || tool === 'deepseek-harness') {
        expect(effectivePrompt?.split('\n')[0]).toBe(title)
      } else {
        expect(args[args.indexOf(tool === 'opencode' ? '--title' : '--name') + 1]).toBe(title)
        expect(prompt).not.toContain(title)
      }
    }
  )
})

describe('CalendarSessionScheduler', () => {
  it('merges startup and save checks and cancels delayed work before closing the database', async () => {
    vi.useFakeTimers()
    const cache = new AppCacheDb(':memory:')
    const scheduler = new CalendarSessionScheduler({ cache, launchSession: vi.fn(), createWorktree: vi.fn() })
    const tick = vi.spyOn(scheduler, 'tick')
    try {
      scheduler.start()
      scheduler.requestTick()
      scheduler.requestTick()
      await vi.advanceTimersByTimeAsync(2100)
      expect(tick).toHaveBeenCalledTimes(1)
      scheduler.requestTick()
      scheduler.stop()
      scheduler.requestTick()
      await vi.advanceTimersByTimeAsync(20000)
      expect(tick).toHaveBeenCalledTimes(1)
    } finally {
      scheduler.stop()
      cache.close()
      vi.useRealTimers()
    }
  })

  it('fires due event within 15m grace window, creates worktree, launches session, and binds task', async () => {
    const cache = new AppCacheDb(':memory:')
    const repoDir = makeTempDir('asg-sched-proj-')
    const proj = cache.upsertProjectByPath(repoDir, 'demo')

    const startAt = 1_700_000_000_000
    const now = startAt + 2 * 60_000 // 2 minutes past start

    cache.saveLocalCalendarCache({
      events: [
        {
          eventId: 'ev-due',
          baseEventId: 'ev-due',
          projectName: '外部项目',
          title: '实现调度器',
          calendarName: '个人',
          calendarType: 'local',
          startAt,
          endAt: startAt + 3600_000,
          allDay: false,
          notes: '请先写单测再实现',
          isRecurring: false
        }
      ],
      calendars: [],
      defaultCalendarName: '个人',
      pendingOps: [],
      updatedAt: startAt
    })

    cache.upsertCalendarAutomation('ev-due', {
      projectId: proj.id,
      agentTool: 'codex',
      agentModel: 'gpt-6.3-astra',
      agentEffort: 'high',
      autoCreateSession: true,
      createWorktree: true,
      baseBranch: 'main'
    })

    const createWorktree = vi.fn().mockResolvedValue({
      worktreePath: '/tmp/wt/demo/branch-1',
      branchName: 'asg/branch-1'
    })
    const launchSession = vi.fn().mockResolvedValue({
      tool: 'codex',
      sessionId: 'thr-new-99'
    })
    const sendNotification = vi.fn()

    const scheduler = new CalendarSessionScheduler({
      cache,
      createWorktree,
      launchSession,
      sendNotification,
      now: () => now
    })

    await scheduler.tick()

    expect(createWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        repoPath: repoDir,
        baseBranch: 'main'
      })
    )
    expect(launchSession).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'codex',
        title: expect.stringMatching(/^\[demo\] 实现调度器 · [A-F0-9]{8}$/),
        cwd: '/tmp/wt/demo/branch-1',
        model: 'gpt-6.3-astra',
        effort: 'high',
        prompt: expect.stringContaining('请先写单测再实现')
      })
    )
    expect(sendNotification).toHaveBeenCalledTimes(1)

    const updated = cache.getCalendarAutomation('ev-due')
    expect(updated?.status).toBe('created')
    expect(updated?.createdSessionId).toBe('thr-new-99')
    expect(updated?.worktreeBranch).toBe('asg/branch-1')

    const bindings = cache.getBindingsForTask(cache.getTaskKeyForEvent('ev-due')!)
    expect(bindings).toEqual([{ tool: 'codex', sessionId: 'thr-new-99' }])

    // Second tick must not re-fire
    await scheduler.tick()
    expect(launchSession).toHaveBeenCalledTimes(1)
    cache.close()
  })

  it('marks events older than 15 minutes as missed and allows manual triggerNow', async () => {
    const cache = new AppCacheDb(':memory:')
    const startAt = 1_700_000_000_000
    const now = startAt + MISSED_GRACE_WINDOW_MS + 60_000 // 16 minutes late

    cache.saveLocalCalendarCache({
      events: [
        {
          eventId: 'ev-late',
          baseEventId: 'ev-late',
          title: '迟到的任务',
          projectName: null,
          calendarName: '个人',
          calendarType: 'local',
          startAt,
          endAt: startAt + 3600_000,
          allDay: false,
          notes: '详情',
          isRecurring: false
        }
      ],
      calendars: [],
      defaultCalendarName: '个人',
      pendingOps: [],
      updatedAt: startAt
    })

    cache.upsertCalendarAutomation('ev-late', {
      projectId: null,
      agentTool: 'deepseek-harness',
      autoCreateSession: true,
      createWorktree: false
    })

    const launchSession = vi.fn().mockResolvedValue({
      tool: 'deepseek-harness',
      sessionId: 'session-dsh-manual'
    })

    const scheduler = new CalendarSessionScheduler({
      cache,
      createWorktree: vi.fn(),
      launchSession,
      now: () => now
    })

    await scheduler.tick()
    expect(launchSession).not.toHaveBeenCalled()
    expect(cache.getCalendarAutomation('ev-late')?.status).toBe('missed')

    // Manual trigger works on missed event
    const res = await scheduler.triggerNow('ev-late')
    expect(res.ok).toBe(true)
    expect(launchSession).toHaveBeenCalledTimes(1)
    expect(cache.getCalendarAutomation('ev-late')?.status).toBe('created')
    expect(cache.getCalendarAutomation('ev-late')?.createdSessionId).toBe('session-dsh-manual')
    cache.close()
  })
})
