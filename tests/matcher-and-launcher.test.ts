import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentAdapter } from '../src/main/adapters/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import { buildCalendarSession } from '../src/main/services/agent-launcher-service'
import { isDesktopAppInstalled } from '../src/main/services/cli-runtime'
import { buildLaunchAction, openInNativeApp } from '../src/main/services/native-launcher'
import { buildSessionCommand } from '../src/shared/session-command'
import { CLI_AGENT_TOOLS } from '../src/shared/agents'
import { matchTasksToSessions } from '../src/main/services/session-matcher'
import { SessionWatcher } from '../src/main/services/session-watcher'
import {
  type CalendarTask,
  type SessionIndexItem,
  type SessionRuntimeState,
  type ToolType
} from '../src/shared/types'

function makeTask(projectName: string, taskTitle: string): CalendarTask {
  return {
    taskKey: 'demo-task',
    projectName,
    taskTitle,
    plannedBlocks: [
      {
        eventId: `evt-${projectName}-${taskTitle}`,
        calendarName: 'Work',
        startAt: 1_700_000_000_000,
        endAt: 1_700_003_600_000
      }
    ],
    updatedAt: 1_700_000_000_000
  }
}

function makeSession(
  tool: ToolType,
  sessionId: string,
  title: string,
  updatedAt: number,
  extra: Partial<SessionIndexItem> = {}
): SessionIndexItem {
  return {
    tool,
    sessionId,
    title,
    createdAt: updatedAt - 10_000,
    updatedAt,
    ...extra
  }
}

describe('matchTasksToSessions', () => {
  const caches: AppCacheDb[] = []

  function createCache(): AppCacheDb {
    const cache = new AppCacheDb(':memory:')
    caches.push(cache)
    return cache
  }

  afterEach(() => {
    while (caches.length > 0) {
      caches.pop()?.close()
    }
  })

  it('treats brackets as literal title text and never reconstructs a project-prefixed name', () => {
    const tasks = [makeTask('Core', 'Review'), { ...makeTask('Web', '[UI] Review'), taskKey: 'ui' }]
    const sessions = [
      makeSession('codex', 'other', '[Core] Review', 10),
      makeSession('opencode', 'unrelated', '【Core】Review', 20),
      makeSession('codex', 'literal', '[UI] Review', 1),
      makeSession('codex', 'plain', '  REVIEW  ', 2)
    ]
    const rows = matchTasksToSessions(tasks, sessions, new Map())
    expect(rows.map(row => row.matches.map(m => m.session.sessionId))).toEqual([['plain'], ['literal']])
  })

  it('suppresses ambiguous bare names across projects', () => {
    const tasks = [makeTask('Web', 'Review'), { ...makeTask('Core', 'Review'), taskKey: 'core' }]
    const rows = matchTasksToSessions(tasks, [makeSession('opencode', 'ambiguous', 'Review', 2)], new Map())
    expect(rows.map(row => row.matches)).toEqual([[], []])
  })

  it('matches tasks across all five supported tools including opencode, claude-code, and deepseek-harness', () => {
    const cache = createCache()
    const task = makeTask('Infra', 'Adapter Support')

    const sessions: SessionIndexItem[] = [
      makeSession('codex', 'c1', 'Adapter Support', 1_700_001_000_000),
      makeSession('antigravity', 'a1', 'Adapter Support', 1_700_003_000_000),
      makeSession('opencode', 'o1', 'Adapter Support', 1_700_004_000_000),
      makeSession('claude-code', 'cc1', 'Adapter Support', 1_700_005_000_000),
      makeSession('deepseek-harness', 'd1', 'Adapter Support', 1_700_006_000_000)
    ]

    const result = matchTasksToSessions([task], sessions, cache.listSessionLinks())
    expect(result[0].matches.map((m) => m.session.tool)).toEqual([
      'codex',
      'antigravity',
      'opencode',
      'claude-code',
      'deepseek-harness'
    ])
  })

  it('prefers the unique exact match and never picks between same-tool duplicates by time', () => {
    const cache = createCache()
    const task = makeTask('支付', '订单退款')

    const older = makeSession('codex', 'codex-old', '订单退款', 1_700_001_000_000)
    const newer = makeSession('codex', 'codex-new', '订单退款 - 二次修复', 1_700_005_000_000)

    const result = matchTasksToSessions([task], [older, newer], cache.listSessionLinks())

    expect(result[0].matches).toHaveLength(1)
    expect(result[0].matches[0].source).toBe('auto')
    expect(result[0].matches[0].session.sessionId).toBe('codex-old')
    const duplicate = { ...newer, title: older.title }
    expect(matchTasksToSessions([task], [older, duplicate], cache.listSessionLinks())[0].matches).toEqual([])
  })

  it('produces multiple matches across different tools for the same task', () => {
    const cache = createCache()
    const task = makeTask('支付', '订单退款')

    const codexSession = makeSession('codex', 'codex-1', '订单退款', 1_700_002_000_000)
    const opencodeSession = makeSession('opencode', 'opencode-1', '订单退款', 1_700_003_000_000)

    const result = matchTasksToSessions([task], [codexSession, opencodeSession], cache.listSessionLinks())

    expect(result[0].matches).toHaveLength(2)
    expect(result[0].matches.map((m) => `${m.session.tool}:${m.session.sessionId}`).sort()).toEqual([
      'codex:codex-1',
      'opencode:opencode-1'
    ])
    expect(result[0].matches.every((m) => m.source === 'auto')).toBe(true)
  })

  it('supports manual 1:N bindings overriding auto-match and respects exclusion tombstones per session without affecting other tools', () => {
    const cache = createCache()
    const task = makeTask('支付', '订单退款')

    const codexAuto = makeSession('codex', 'codex-auto', '订单退款', 1_700_004_000_000)
    const codexManual1 = makeSession('codex', 'codex-m1', '手动会话1', 1_700_001_000_000)
    const codexManual2 = makeSession('codex', 'codex-m2', '手动会话2', 1_700_002_000_000)
    const opencodeAuto = makeSession('opencode', 'opencode-auto', '订单退款', 1_700_003_000_000)

    // Unlink codex-auto (creates exclusion tombstone) and manually bind 2 codex sessions (1:N)
    cache.removeBinding(task.taskKey, 'codex', 'codex-auto')
    cache.addManualBinding(task.taskKey, 'codex', 'codex-m1')
    cache.addManualBinding(task.taskKey, 'codex', 'codex-m2')

    const result = matchTasksToSessions(
      [task],
      [codexAuto, codexManual1, codexManual2, opencodeAuto],
      cache.listSessionLinks()
    )

    expect(result[0].matches).toEqual([
      { session: codexManual1, source: 'manual' },
      { session: codexManual2, source: 'manual' },
      { session: opencodeAuto, source: 'auto' }
    ])
  })

  it('does not duplicate a session that is both manually bound and title-matching', () => {
    const cache = createCache()
    const task = makeTask('支付', '订单退款')
    const codexSession = makeSession('codex', 'codex-1', '订单退款', 1_700_002_000_000)

    cache.addManualBinding(task.taskKey, 'codex', 'codex-1')

    const result = matchTasksToSessions([task], [codexSession], cache.listSessionLinks())

    expect(result[0].matches).toEqual([{ session: codexSession, source: 'manual' }])
  })
})

describe.skipIf(process.platform === 'win32')('buildLaunchAction & openInNativeApp', () => {
  it.each(CLI_AGENT_TOOLS)('uses the same escaped command when copying or launching %s', tool => {
    const cwd = "/tmp/a'b;echo"
    const sessionId = 'id;$(echo)'
    const customCommand = '~/Local Tools/cli'
    const preview = buildSessionCommand(tool, sessionId, cwd, customCommand)
    const plan = buildLaunchAction({ tool, sessionId, sessionTitle: '', mode: 'terminal', cwd }, customCommand)
    expect(plan).toMatchObject({ kind: 'terminal', command: preview })
    expect(preview).toContain('"$HOME"/\'Local Tools/cli\'')
    expect(preview).toContain("'/tmp/a'\\''b;echo'")
    expect(preview).toContain("'id;$(echo)'")
  })

  it('keeps Antigravity desktop-only and AGY CLI-only regardless of mode override', () => {
    expect(buildSessionCommand('antigravity', 'desk-1', '/tmp/repo')).toBe('')
    expect(
      buildLaunchAction({ tool: 'antigravity', sessionId: 'desk-1', sessionTitle: 'Desk', mode: 'terminal' })
    ).toMatchObject({ kind: 'url', url: 'antigravity://conversation/desk-1' })
    expect(
      buildLaunchAction({ tool: 'agy', sessionId: 'cli-1', sessionTitle: 'CLI', mode: 'desktop' })
    ).toMatchObject({ kind: 'terminal', command: "agy --resume 'cli-1'" })
  })

  it('reports a failed deep link accurately and falls back to Codex itself', async () => {
    const execFile = vi.fn(async () => {})
    const result = await openInNativeApp({ tool: 'codex', sessionId: 'abc', sessionTitle: 'test' }, {
      openExternal: vi.fn().mockRejectedValue(new Error('unavailable')),
      execFile
    })
    expect(execFile).toHaveBeenCalledWith('open', ['-a', 'Codex'])
    expect(result.message).toContain('未能直接定位会话')
  })

  it('builds launch plans for Codex default, Codex iTerm2, and Antigravity', () => {
    expect(
      buildLaunchAction({
        tool: 'codex',
        sessionId: 'thread-123',
        sessionTitle: '订单退款'
      })
    ).toEqual({
      kind: 'url',
      url: 'codex://threads/thread-123',
      fallbackApp: 'Codex',
      copyTitle: false
    })

    expect(
      buildLaunchAction({
        tool: 'codex',
        sessionId: 'thread-123',
        sessionTitle: '订单退款',
        cwd: "/Users/dev/my'repo",
        mode: 'iterm'
      })
    ).toEqual({
      kind: 'iterm',
      command: "cd '/Users/dev/my'\\''repo' && codex resume 'thread-123'",
      copyTitle: false
    })

    expect(
      buildLaunchAction({
        tool: 'codex',
        sessionId: 'thread-123',
        sessionTitle: '订单退款',
        mode: 'iterm'
      })
    ).toEqual({
      kind: 'iterm',
      command: "codex resume 'thread-123'",
      copyTitle: false
    })

    const antigravity = buildLaunchAction({
      tool: 'antigravity',
      sessionId: 'conv-42',
      sessionTitle: '架构梳理'
    })
    expect(antigravity.kind).toBe('url')
    if (antigravity.kind === 'url') {
      expect(antigravity.url).toBe('antigravity://conversation/conv-42')
      expect(antigravity.fallbackApp).toBe('Antigravity')
      expect(antigravity.copyTitle).toBe(true)
    }
  })

  it('falls back to open -a fallbackApp when openExternal fails', async () => {
    const openExternal = vi.fn(async () => {
      throw new Error('scheme not registered')
    })
    const execFile = vi.fn(async () => {})
    const writeClipboard = vi.fn()

    const result = await openInNativeApp(
      {
        tool: 'antigravity',
        sessionId: 'conv-42',
        sessionTitle: '架构梳理'
      },
      { openExternal, execFile, writeClipboard }
    )

    expect(result.ok).toBe(true)
    expect(result.copiedTitle).toBe(true)
    expect(writeClipboard).toHaveBeenCalledWith('架构梳理')
    expect(openExternal).toHaveBeenCalledWith('antigravity://conversation/conv-42')
    expect(execFile).toHaveBeenCalledWith('open', ['-a', 'Antigravity'])
  })

  it('strips control chars in iTerm commands and awaits writeClipboard truthfully', async () => {
    const itermPlan = buildLaunchAction({
      tool: 'codex',
      sessionId: 'sess\r\n-1\0',
      sessionTitle: 'Title',
      cwd: '/Users/dev/proj\n"evil',
      mode: 'iterm'
    })
    expect(itermPlan.kind).toBe('iterm')
    if (itermPlan.kind === 'iterm') {
      expect(itermPlan.command).toBe(`cd '/Users/dev/proj"evil' && codex resume 'sess-1'`)
      expect(itermPlan.command).not.toMatch(/[\r\n\0]/)
    }

    const resultWithFailedClipboard = await openInNativeApp(
      {
        tool: 'antigravity',
        sessionId: 'conv-1',
        sessionTitle: 'Title',
        cwd: '/Users/dev/app'
      },
      {
        openExternal: vi.fn(async () => {}),
        execFile: vi.fn(async () => {}),
        writeClipboard: vi.fn(async () => {
          throw new Error('clipboard unavailable')
        })
      }
    )
    expect(resultWithFailedClipboard.ok).toBe(true)
    expect(resultWithFailedClipboard.copiedTitle).toBe(false)
  })

  it('builds and executes launch plans for opencode, claude-code, and deepseek-harness', async () => {
    const ocDefault = buildLaunchAction({
      tool: 'opencode',
      sessionId: 'ses_abc',
      sessionTitle: 'OpenCode Task',
      cwd: '/Users/dev/repo'
    })
    expect(ocDefault).toEqual({
      kind: 'app',
      appName: 'OpenCode',
      copyTitle: true,
      toastMessage: '已复制会话标题，请在 OpenCode 中搜索定位'
    })

    const ocIterm = buildLaunchAction({
      tool: 'opencode',
      sessionId: "ses_'1",
      sessionTitle: 'OpenCode Task',
      cwd: "/Users/dev/my'app",
      mode: 'iterm'
    })
    expect(ocIterm).toEqual({
      kind: 'iterm',
      command: "cd '/Users/dev/my'\\''app' && opencode --session 'ses_'\\''1'",
      copyTitle: false
    })

    const claudeDefault = buildLaunchAction({
      tool: 'claude-code',
      sessionId: 'cc-123',
      sessionTitle: 'Claude Task',
      cwd: '/Users/dev/repo'
    })
    expect(claudeDefault).toEqual({
      kind: 'url',
      url: 'claude://resume?session=cc-123',
      fallbackApp: 'Claude',
      copyTitle: true,
      toastMessage: '已复制会话标题，若未自动定位请在 Claude 中搜索'
    })
    expect(
      buildLaunchAction({
        tool: 'claude-code',
        sessionId: 'cc-123',
        sessionTitle: 'Claude Task',
        cwd: '/Users/dev/repo',
        mode: 'terminal'
      })
    ).toEqual({
      kind: 'terminal',
      command: "cd '/Users/dev/repo' && claude --resume 'cc-123'",
      copyTitle: false
    })
    expect(
      buildLaunchAction({
        tool: 'claude-code',
        sessionId: 'cc-123',
        sessionTitle: 'Claude Task',
        mode: 'iterm'
      })
    ).toEqual({
      kind: 'iterm',
      command: "claude --resume 'cc-123'",
      copyTitle: false
    })

    const dshDefault = buildLaunchAction({
      tool: 'deepseek-harness',
      sessionId: 'session-1',
      sessionTitle: 'DSH Task',
      cwd: '/Users/dev/repo'
    })
    expect(dshDefault).toEqual({
      kind: 'app',
      appName: 'DeepSeek Harness',
      copyTitle: true,
      toastMessage: '已复制会话标题，请在 DeepSeek Harness 中搜索定位'
    })

    const dshIterm = buildLaunchAction({
      tool: 'deepseek-harness',
      sessionId: 'session-1\n',
      sessionTitle: 'DSH Task',
      cwd: '/Users/dev/repo\r',
      mode: 'iterm'
    })
    expect(dshIterm).toEqual({
      kind: 'iterm',
      command: "cd '/Users/dev/repo' && dsh tui --resume 'session-1'",
      copyTitle: false
    })

    const execFile = vi.fn(async () => {})
    const writeClipboard = vi.fn()
    const ocRes = await openInNativeApp(
      {
        tool: 'opencode',
        sessionId: 'ses_abc',
        sessionTitle: 'OpenCode Task'
      },
      { execFile, writeClipboard }
    )
    expect(ocRes.ok).toBe(true)
    expect(ocRes.copiedTitle).toBe(true)
    expect(writeClipboard).toHaveBeenCalledWith('OpenCode Task')
    expect(execFile).toHaveBeenCalledWith('open', ['-a', 'OpenCode'])

    const dshRes = await openInNativeApp(
      {
        tool: 'deepseek-harness',
        sessionId: 'session-1',
        sessionTitle: 'DSH Task'
      },
      { execFile, writeClipboard }
    )
    expect(dshRes.ok).toBe(true)
    expect(dshRes.copiedTitle).toBe(true)
    expect(execFile).toHaveBeenCalledWith('open', ['-a', 'DeepSeek Harness'])

    const openExternal = vi.fn(async () => {})
    const claudeRes = await openInNativeApp(
      {
        tool: 'claude-code',
        sessionId: 'cc-123',
        sessionTitle: 'Claude Task',
        cwd: '/Users/dev/repo'
      },
      { openExternal, execFile, writeClipboard }
    )
    expect(claudeRes.ok).toBe(true)
    expect(claudeRes.copiedTitle).toBe(true)
    expect(openExternal).toHaveBeenCalledWith('claude://resume?session=cc-123')

    const claudeTermRes = await openInNativeApp(
      {
        tool: 'claude-code',
        sessionId: 'cc-123',
        sessionTitle: 'Claude Task',
        cwd: '/Users/dev/repo',
        mode: 'terminal'
      },
      { openExternal, execFile, writeClipboard }
    )
    expect(claudeTermRes.ok).toBe(true)
    expect(claudeTermRes.copiedTitle).toBe(false)
    expect(execFile).toHaveBeenCalledWith(
      'osascript',
      ['-e', expect.stringContaining("cd '/Users/dev/repo' && claude --resume 'cc-123'")]
    )
  })

  it('redirects Claude Desktop launches to the latest live retargeted fork when the original cwd is missing', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'claude-fork-redirect-'))
    try {
      const liveRepo = join(tempRoot, 'live-repo')
      const missingWt = join(tempRoot, 'deleted-wt')
      const missingMidWt = join(tempRoot, 'deleted-mid-wt')
      mkdirSync(liveRepo, { recursive: true })

      const claudeSupport = join(tempRoot, 'Claude-3p')
      const sessionsDir = join(claudeSupport, 'claude-code-sessions', 'org-1', 'ws-1')
      mkdirSync(sessionsDir, { recursive: true })

      const parentId = '11111111-1111-4111-8111-111111111111'
      const archivedForkId = '22222222-2222-4222-8222-222222222222'
      const deadMidForkId = '33333333-3333-4333-8333-333333333333'
      const liveOlderForkId = '44444444-4444-4444-8444-444444444444'
      const liveLatestForkId = '55555555-5555-4555-8555-555555555555'

      const writeMeta = (record: Record<string, unknown>) => {
        writeFileSync(join(sessionsDir, `${String(record.sessionId)}.json`), JSON.stringify(record))
      }

      writeMeta({
        sessionId: `local_${parentId}`,
        cliSessionId: parentId,
        cwd: missingWt,
        isArchived: true,
        forkedFromSessionId: null,
        lastActivityAt: 1000
      })
      writeMeta({
        sessionId: `local_${archivedForkId}`,
        cliSessionId: archivedForkId,
        cwd: liveRepo,
        isArchived: true,
        forkedFromSessionId: `local_${parentId}`,
        lastActivityAt: 9000
      })
      writeMeta({
        sessionId: `local_${deadMidForkId}`,
        cliSessionId: deadMidForkId,
        cwd: missingMidWt,
        isArchived: false,
        forkedFromSessionId: `local_${parentId}`,
        lastActivityAt: 5000
      })
      writeMeta({
        sessionId: `local_${liveOlderForkId}`,
        cliSessionId: liveOlderForkId,
        cwd: liveRepo,
        isArchived: false,
        forkedFromSessionId: `local_${parentId}`,
        lastActivityAt: 3000
      })
      // Multi-hop retargeted descendant (parent -> deadMidFork -> liveLatestFork)
      writeMeta({
        sessionId: `local_${liveLatestForkId}`,
        cliSessionId: liveLatestForkId,
        cwd: liveRepo,
        isArchived: false,
        forkedFromSessionId: `local_${deadMidForkId}`,
        lastActivityAt: 6000
      })

      const openExternal = vi.fn(async () => {})
      const execFile = vi.fn(async () => {})
      const writeClipboard = vi.fn()

      // 1. Missing cwd + live retargeted fork -> redirect directly to latest non-archived live descendant
      const redirected = await openInNativeApp(
        {
          tool: 'claude-code',
          sessionId: parentId,
          sessionTitle: 'Forked Task',
          cwd: missingWt
        },
        { openExternal, execFile, writeClipboard, claudeAppSupportRoots: [claudeSupport] }
      )
      expect(redirected.ok).toBe(true)
      expect(openExternal).toHaveBeenCalledWith(`claude://resume?session=${liveLatestForkId}`)
      expect(redirected.message).toContain('原工作目录已不存在')
      expect(redirected.message).toContain('重定向')

      // 2. When cwd is omitted from request, still reads missing cwd from Claude Desktop metadata and redirects
      openExternal.mockClear()
      const redirectedWithoutCwd = await openInNativeApp(
        {
          tool: 'claude-code',
          sessionId: parentId,
          sessionTitle: 'Forked Task'
        },
        { openExternal, execFile, writeClipboard, claudeAppSupportRoots: [claudeSupport] }
      )
      expect(redirectedWithoutCwd.ok).toBe(true)
      expect(openExternal).toHaveBeenCalledWith(`claude://resume?session=${liveLatestForkId}`)

      // 3. When cwd still exists on disk, open original session directly without redirecting
      openExternal.mockClear()
      const intact = await openInNativeApp(
        {
          tool: 'claude-code',
          sessionId: parentId,
          sessionTitle: 'Intact Task',
          cwd: liveRepo
        },
        { openExternal, execFile, writeClipboard, claudeAppSupportRoots: [claudeSupport] }
      )
      expect(intact.ok).toBe(true)
      expect(openExternal).toHaveBeenCalledWith(`claude://resume?session=${parentId}`)

      // 4. Missing cwd with no live fork yet -> still opens original session with guidance toast
      openExternal.mockClear()
      const orphanId = '66666666-6666-4666-8666-666666666666'
      const firstMissing = await openInNativeApp(
        {
          tool: 'claude-code',
          sessionId: orphanId,
          sessionTitle: 'Orphan Task',
          cwd: missingWt
        },
        { openExternal, execFile, writeClipboard, claudeAppSupportRoots: [claudeSupport] }
      )
      expect(firstMissing.ok).toBe(true)
      expect(openExternal).toHaveBeenCalledWith(`claude://resume?session=${orphanId}`)
      expect(firstMissing.message).toContain('原工作目录已不存在')
      expect(firstMissing.message).toContain('选择新目录')

      // 5. Terminal mode does not run Claude Desktop fork redirect
      execFile.mockClear()
      const termRes = await openInNativeApp(
        {
          tool: 'claude-code',
          sessionId: parentId,
          sessionTitle: 'Forked Task',
          cwd: missingWt,
          mode: 'terminal'
        },
        { openExternal, execFile, writeClipboard, claudeAppSupportRoots: [claudeSupport] }
      )
      expect(termRes.ok).toBe(true)
      expect(execFile).toHaveBeenCalledWith(
        'osascript',
        ['-e', expect.stringContaining(`claude --resume '${parentId}'`)]
      )
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})

describe('SessionWatcher', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    vi.useRealTimers()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('debounces file watcher updates for Codex/Antigravity, throttles OpenCode WAL updates, and pauses/resumes on window visibility', async () => {
    vi.useFakeTimers()

    const dir = mkdtempSync(join(tmpdir(), 'watcher-test-'))
    tempDirs.push(dir)
    const codexFile = join(dir, 'codex-1.jsonl')
    const opencodeDb = join(dir, 'opencode.db')
    writeFileSync(codexFile, '')
    writeFileSync(opencodeDb, '')

    const listeners = new Map<string, (eventType: string, filename: string | null) => void>()
    const closeSpies: Array<ReturnType<typeof vi.fn>> = []

    const fakeWatch = vi.fn(
      (targetPath: string, listener: (eventType: string, filename: string | null) => void) => {
        listeners.set(targetPath, listener)
        const close = vi.fn()
        closeSpies.push(close)
        return {
          close,
          on: vi.fn().mockReturnThis()
        } as unknown as ReturnType<typeof import('node:fs').watch>
      }
    )

    const makeState = (item: SessionIndexItem): SessionRuntimeState => ({
      tool: item.tool,
      sessionId: item.sessionId,
      title: item.title,
      status: 'answered',
      startedAt: 1000,
      endedAt: 2000,
      lastMessageTs: 2000,
      turns: []
    })

    const codexAdapter: AgentAdapter = {
      tool: 'codex',
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn(async (item) => makeState(item)),
      getWatchTarget: () => codexFile
    }
    const opencodeAdapter: AgentAdapter = {
      tool: 'opencode',
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn(async (item) => makeState(item)),
      getWatchTarget: () => opencodeDb
    }
    const antigravityAdapter: AgentAdapter = {
      tool: 'antigravity',
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn(async (item) => makeState(item)),
      getWatchTarget: () => null
    }

    const noopAdapter = (tool: ToolType): AgentAdapter => ({
      tool,
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn(async () => null),
      getWatchTarget: () => null
    })

    const updated: SessionRuntimeState[] = []
    const watcher = new SessionWatcher({
      adapters: {
        codex: codexAdapter,
        antigravity: antigravityAdapter,
        agy: noopAdapter('agy'),
        opencode: opencodeAdapter,
        'claude-code': noopAdapter('claude-code'),
        'deepseek-harness': noopAdapter('deepseek-harness')
      },
      onSessionUpdated: (state) => updated.push(state),
      fileDebounceMs: 500,
      walThrottleMs: 1500,
      fallbackIntervalMs: 10_000,
      watchFn: fakeWatch as unknown as typeof import('node:fs').watch
    })

    const codexItem = makeSession('codex', 'c1', 'Codex 1', 1000)
    const opencodeItem1 = makeSession('opencode', 'u1', 'OpenCode 1', 1000)
    const opencodeItem2 = makeSession('opencode', 'u2', 'OpenCode 2', 1000)
    const unwatchedOpenCodeItem = makeSession('opencode', 'u-unwatched', 'OpenCode Unwatched', 1000)
    watcher.setWatchedSessions([codexItem, opencodeItem1, opencodeItem2])
    watcher.start()

    // Trigger 3 rapid codex file events -> debounced to 1 load after 500ms
    const codexListener = listeners.get(codexFile)
    expect(codexListener).toBeDefined()
    codexListener?.('change', 'codex-1.jsonl')
    watcher.setWatchedSessions([opencodeItem2, codexItem, opencodeItem1])
    expect(listeners.get(codexFile)).toBe(codexListener)
    expect(closeSpies.every(close => !close.mock.calls.length)).toBe(true)
    codexListener?.('change', 'codex-1.jsonl')
    codexListener?.('change', 'codex-1.jsonl')

    await vi.advanceTimersByTimeAsync(499)
    expect(codexAdapter.loadSessionState).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(codexAdapter.loadSessionState).toHaveBeenCalledTimes(1)

    // Trigger rapid OpenCode WAL events -> leading-edge refresh for watched OpenCode sessions only,
    // throttled during the 1500ms window, then trailing-edge refresh at 1500ms
    const walListener = listeners.get(dir)
    expect(walListener).toBeDefined()
    walListener?.('change', 'unrelated.txt')
    await vi.advanceTimersByTimeAsync(100)
    expect(opencodeAdapter.loadSessionState).toHaveBeenCalledTimes(0)

    walListener?.('change', 'opencode.db-wal')
    walListener?.('change', 'opencode.db-wal')
    await vi.advanceTimersByTimeAsync(10)
    expect(opencodeAdapter.loadSessionState).toHaveBeenCalledTimes(2)
    expect(
      (opencodeAdapter.loadSessionState as ReturnType<typeof vi.fn>).mock.calls.map(
        (call) => (call[0] as SessionIndexItem).sessionId
      )
    ).toEqual(['u1', 'u2'])
    expect(
      (opencodeAdapter.loadSessionState as ReturnType<typeof vi.fn>).mock.calls.some(
        (call) => (call[0] as SessionIndexItem).sessionId === unwatchedOpenCodeItem.sessionId
      )
    ).toBe(false)

    // Still inside 1500ms throttle window -> no extra calls yet
    await vi.advanceTimersByTimeAsync(1480)
    expect(opencodeAdapter.loadSessionState).toHaveBeenCalledTimes(2)

    // Advance past 1500ms -> trailing-edge refresh fires once for watched OpenCode sessions
    await vi.advanceTimersByTimeAsync(20)
    expect(opencodeAdapter.loadSessionState).toHaveBeenCalledTimes(4)

    // Pause when window is hidden
    watcher.setWindowVisible(false)
    expect(closeSpies.every((spy) => spy.mock.calls.length === 1)).toBe(true)

    // Resume when window becomes visible -> immediate lightweight sync
    watcher.setWindowVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(codexAdapter.loadSessionState).toHaveBeenCalledTimes(2)
    expect(opencodeAdapter.loadSessionState).toHaveBeenCalledTimes(6)

    watcher.stop()
  })

  it('runs the 10s foreground fallback interval while visible, pauses while hidden, and drops stale in-flight emissions', async () => {
    vi.useFakeTimers()

    const inFlightResolvers: Array<(state: SessionRuntimeState | null) => void> = []
    let deferNext = false

    const codexAdapter: AgentAdapter = {
      tool: 'codex',
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn((item: SessionIndexItem): Promise<SessionRuntimeState | null> => {
        if (deferNext) {
          deferNext = false
          return new Promise<SessionRuntimeState | null>((resolve) => {
            inFlightResolvers.push(resolve)
          })
        }
        return Promise.resolve({
          tool: item.tool,
          sessionId: item.sessionId,
          title: item.title,
          status: 'answered',
          startedAt: 1000,
          endedAt: 2000,
          lastMessageTs: 2000,
          turns: []
        })
      }),
      getWatchTarget: () => null
    }
    const noopAdapter = (tool: ToolType): AgentAdapter => ({
      tool,
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn(async () => null),
      getWatchTarget: () => null
    })

    const emitted: SessionRuntimeState[] = []
    const watcher = new SessionWatcher({
      adapters: {
        codex: codexAdapter,
        antigravity: noopAdapter('antigravity'),
        agy: noopAdapter('agy'),
        opencode: noopAdapter('opencode'),
        'claude-code': noopAdapter('claude-code'),
        'deepseek-harness': noopAdapter('deepseek-harness')
      },
      onSessionUpdated: (state) => emitted.push(state),
      fallbackIntervalMs: 10_000
    })

    const codexItem = makeSession('codex', 'c1', 'Codex 1', 1000)
    watcher.setWatchedSessions([codexItem])
    watcher.start()

    // Fallback interval fires at 10s while visible
    await vi.advanceTimersByTimeAsync(9_999)
    expect(codexAdapter.loadSessionState).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(codexAdapter.loadSessionState).toHaveBeenCalledTimes(1)
    expect(emitted).toHaveLength(1)

    // Hide window -> fallback interval pauses (no calls after 30s)
    watcher.setWindowVisible(false)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(codexAdapter.loadSessionState).toHaveBeenCalledTimes(1)

    // Show window -> immediate sync runs, then next 10s interval triggers an in-flight load
    watcher.setWindowVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(codexAdapter.loadSessionState).toHaveBeenCalledTimes(2)
    expect(emitted).toHaveLength(2)

    // Start an in-flight load via 10s fallback, then remove session before it resolves
    deferNext = true
    await vi.advanceTimersByTimeAsync(10_000)
    expect(codexAdapter.loadSessionState).toHaveBeenCalledTimes(3)
    expect(inFlightResolvers).toHaveLength(1)

    watcher.setWatchedSessions([])
    inFlightResolvers[0]({
      tool: 'codex',
      sessionId: 'c1',
      title: 'Codex 1',
      status: 'answered',
      startedAt: 1000,
      endedAt: 3000,
      lastMessageTs: 3000,
      turns: []
    })
    await vi.advanceTimersByTimeAsync(0)

    // Stale in-flight emission must be dropped
    expect(emitted).toHaveLength(2)

    // A slow foreground read must not block the next show or arrive after its newer result.
    watcher.setWatchedSessions([codexItem])
    deferNext = true
    await vi.advanceTimersByTimeAsync(10_000)
    expect(inFlightResolvers).toHaveLength(2)
    watcher.setWindowVisible(false)
    watcher.setWindowVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(emitted).toHaveLength(3)
    inFlightResolvers[1]({ ...emitted[0], lastMessageTs: 1000 })
    await vi.advanceTimersByTimeAsync(0)
    expect(emitted.map((s) => s.lastMessageTs)).toEqual([2000, 2000, 2000])

    watcher.stop()
  })

  it('watches transcript JSONL directly as a file target and triggers onFallbackTick on interval and foreground resume', async () => {
    vi.useFakeTimers()

    const dir = mkdtempSync(join(tmpdir(), 'watcher-jsonl-test-'))
    tempDirs.push(dir)
    const transcriptFile = join(dir, 'transcript.jsonl')
    writeFileSync(transcriptFile, '')

    const listeners = new Map<string, (eventType: string, filename: string | null) => void>()
    const fakeWatch = vi.fn(
      (targetPath: string, listener: (eventType: string, filename: string | null) => void) => {
        listeners.set(targetPath, listener)
        return {
          close: vi.fn(),
          on: vi.fn().mockReturnThis()
        } as unknown as ReturnType<typeof import('node:fs').watch>
      }
    )

    const antigravityAdapter: AgentAdapter = {
      tool: 'antigravity',
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn(async (item): Promise<SessionRuntimeState | null> => ({
        tool: item.tool,
        sessionId: item.sessionId,
        title: item.title,
        status: 'answered',
        startedAt: 1000,
        endedAt: 2000,
        lastMessageTs: 2000,
        turns: []
      })),
      getWatchTarget: () => transcriptFile
    }
    const noopAdapter = (tool: ToolType): AgentAdapter => ({
      tool,
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn(async () => null),
      getWatchTarget: () => null
    })

    const onFallbackTick = vi.fn(async () => {})
    const watcher = new SessionWatcher({
      adapters: {
        codex: noopAdapter('codex'),
        antigravity: antigravityAdapter,
        agy: noopAdapter('agy'),
        opencode: noopAdapter('opencode'),
        'claude-code': noopAdapter('claude-code'),
        'deepseek-harness': noopAdapter('deepseek-harness')
      },
      onSessionUpdated: vi.fn(),
      onFallbackTick,
      fileDebounceMs: 500,
      fallbackIntervalMs: 10_000,
      watchFn: fakeWatch as unknown as typeof import('node:fs').watch
    })

    watcher.setWatchedSessions([makeSession('antigravity', 'ag-1', 'AGY 1', 1000)])
    watcher.start()

    const listener = listeners.get(transcriptFile)
    expect(listener).toBeDefined()
    listener?.('change', 'transcript.jsonl')
    await vi.advanceTimersByTimeAsync(500)
    expect(antigravityAdapter.loadSessionState).toHaveBeenCalledTimes(1)

    // 10s fallback tick fires onFallbackTick even when watchedByKey is empty
    watcher.setWatchedSessions([])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(onFallbackTick).toHaveBeenCalledTimes(1)

    // Foreground resume triggers onFallbackTick
    watcher.setWindowVisible(false)
    watcher.setWindowVisible(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(onFallbackTick).toHaveBeenCalledTimes(2)

    watcher.stop()
  })

  it('independently watches OpenCode opencode.db WAL directory while debouncing Claude Code and DSH files', async () => {
    vi.useFakeTimers()

    const base = mkdtempSync(join(tmpdir(), 'watcher-multi-wal-'))
    tempDirs.push(base)
    const opencodeDir = join(base, 'opencode')
    mkdirSync(opencodeDir, { recursive: true })

    const opencodeDb = join(opencodeDir, 'opencode.db')
    const claudeFile = join(base, 'cc-1.jsonl')
    const dshFile = join(base, 'session.v4.jsonl.zstd')
    writeFileSync(opencodeDb, '')
    writeFileSync(claudeFile, '')
    writeFileSync(dshFile, '')

    const listeners = new Map<string, (eventType: string, filename: string | null) => void>()
    const fakeWatch = vi.fn(
      (targetPath: string, listener: (eventType: string, filename: string | null) => void) => {
        listeners.set(targetPath, listener)
        return {
          close: vi.fn(),
          on: vi.fn().mockReturnThis()
        } as unknown as ReturnType<typeof import('node:fs').watch>
      }
    )

    const makeAdapter = (tool: ToolType, target: string | null): AgentAdapter => ({
      tool,
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn(async (item): Promise<SessionRuntimeState> => ({
        tool: item.tool,
        sessionId: item.sessionId,
        title: item.title,
        status: 'answered',
        startedAt: 1000,
        endedAt: 2000,
        lastMessageTs: 2000,
        turns: []
      })),
      getWatchTarget: () => target
    })

    const adapters: Record<ToolType, AgentAdapter> = {
      codex: makeAdapter('codex', null),
      antigravity: makeAdapter('antigravity', null),
      agy: makeAdapter('agy', null),
      opencode: makeAdapter('opencode', opencodeDb),
      'claude-code': makeAdapter('claude-code', claudeFile),
      'deepseek-harness': makeAdapter('deepseek-harness', dshFile)
    }

    const watcher = new SessionWatcher({
      adapters,
      onSessionUpdated: vi.fn(),
      fileDebounceMs: 500,
      walThrottleMs: 1500,
      fallbackIntervalMs: 10_000,
      watchFn: fakeWatch as unknown as typeof import('node:fs').watch
    })

    watcher.setWatchedSessions([
      makeSession('opencode', 'o1', 'OpenCode 1', 1000),
      makeSession('claude-code', 'cc1', 'Claude 1', 1000),
      makeSession('deepseek-harness', 'd1', 'DSH 1', 1000)
    ])
    watcher.start()

    // WAL DB watches its parent directory, not the raw DB file
    expect(listeners.has(opencodeDir)).toBe(true)
    expect(listeners.has(opencodeDb)).toBe(false)
    expect(listeners.has(claudeFile)).toBe(true)
    expect(listeners.has(dshFile)).toBe(true)

    // OpenCode WAL write refreshes OpenCode
    listeners.get(opencodeDir)?.('change', 'opencode.db-wal')
    await vi.advanceTimersByTimeAsync(10)
    expect(adapters.opencode.loadSessionState).toHaveBeenCalledTimes(1)

    // Unrelated file in OpenCode dir is ignored
    listeners.get(opencodeDir)?.('change', 'other.txt')
    await vi.advanceTimersByTimeAsync(1500)
    expect(adapters.opencode.loadSessionState).toHaveBeenCalledTimes(1)

    // Claude Code & DSH files use 500ms debounce
    listeners.get(claudeFile)?.('change', 'cc-1.jsonl')
    listeners.get(dshFile)?.('change', 'session.v4.jsonl.zstd')
    await vi.advanceTimersByTimeAsync(499)
    expect(adapters['claude-code'].loadSessionState).toHaveBeenCalledTimes(0)
    expect(adapters['deepseek-harness'].loadSessionState).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(adapters['claude-code'].loadSessionState).toHaveBeenCalledTimes(1)
    expect(adapters['deepseek-harness'].loadSessionState).toHaveBeenCalledTimes(1)

    watcher.stop()
  })

  it('preserves pending file debounce across refreshed SessionIndexItem clones and attaches fs.watch once a new file appears', async () => {
    vi.useFakeTimers()

    const dir = mkdtempSync(join(tmpdir(), 'watcher-reconcile-'))
    tempDirs.push(dir)
    const existingFile = join(dir, 'existing.jsonl')
    const lateFile = join(dir, 'late.jsonl')
    writeFileSync(existingFile, '')

    const listeners = new Map<string, (eventType: string, filename: string | null) => void>()
    const closeByPath = new Map<string, ReturnType<typeof vi.fn>>()
    const fakeWatch = vi.fn(
      (targetPath: string, listener: (eventType: string, filename: string | null) => void) => {
        listeners.set(targetPath, listener)
        const close = vi.fn()
        closeByPath.set(targetPath, close)
        return {
          close,
          on: vi.fn().mockReturnThis()
        } as unknown as ReturnType<typeof import('node:fs').watch>
      }
    )

    let loadCount = 0
    const agyAdapter: AgentAdapter = {
      tool: 'agy',
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn(async (item): Promise<SessionRuntimeState | null> => {
        if (item.sessionId === 'late-1' && !existsSync(lateFile)) return null
        loadCount += 1
        return {
          tool: item.tool,
          sessionId: item.sessionId,
          title: item.title,
          status: 'answered',
          startedAt: 1000,
          endedAt: 2000 + loadCount,
          lastMessageTs: 2000 + loadCount,
          turns: []
        }
      }),
      getWatchTarget: (item) => (item.sessionId === 'late-1' ? lateFile : existingFile)
    }
    const noopAdapter = (tool: ToolType): AgentAdapter => ({
      tool,
      listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: vi.fn(async () => null),
      getWatchTarget: () => null
    })

    const watcher = new SessionWatcher({
      adapters: {
        codex: noopAdapter('codex'),
        antigravity: noopAdapter('antigravity'),
        agy: agyAdapter,
        opencode: noopAdapter('opencode'),
        'claude-code': noopAdapter('claude-code'),
        'deepseek-harness': noopAdapter('deepseek-harness')
      },
      onSessionUpdated: vi.fn(),
      fileDebounceMs: 500,
      fallbackIntervalMs: 10_000,
      watchFn: fakeWatch as unknown as typeof import('node:fs').watch
    })

    watcher.setWatchedSessions([
      makeSession('agy', 'existing-1', 'Existing', 1000),
      makeSession('agy', 'late-1', 'Late', 1000)
    ])
    watcher.start()

    // Only the existing file can be watched initially
    expect(listeners.has(existingFile)).toBe(true)
    expect(listeners.has(lateFile)).toBe(false)

    // Queue a debounced refresh, then replace with cloned SessionIndexItems (as refreshSessions does)
    listeners.get(existingFile)?.('change', 'existing.jsonl')
    await vi.advanceTimersByTimeAsync(250)
    watcher.setWatchedSessions([
      makeSession('agy', 'existing-1', 'Existing Updated', 1500),
      makeSession('agy', 'late-1', 'Late', 1500)
    ])
    expect(closeByPath.get(existingFile)).not.toHaveBeenCalled()

    // Pending debounce must still fire at 500ms without being cancelled
    await vi.advanceTimersByTimeAsync(250)
    expect(agyAdapter.loadSessionState).toHaveBeenCalledTimes(1)

    // Once the late transcript appears on disk, fallback sync loads it and attaches fs.watch
    writeFileSync(lateFile, '{"type":"USER_INPUT"}\n')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(listeners.has(lateFile)).toBe(true)

    // Subsequent writes to the newly created file now trigger real-time debounced refreshes
    const callsBefore = (agyAdapter.loadSessionState as ReturnType<typeof vi.fn>).mock.calls.length
    listeners.get(lateFile)?.('change', 'late.jsonl')
    await vi.advanceTimersByTimeAsync(500)
    expect(agyAdapter.loadSessionState).toHaveBeenCalledTimes(callsBefore + 1)

    watcher.stop()
  })
})

describe.skipIf(process.platform === 'win32')('isDesktopAppInstalled', () => {
  it('detects Codex when packaged as ChatGPT.app with com.openai.codex bundle ID, and ignores legacy ChatGPT.app', () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-apps-'))
    try {
      expect(isDesktopAppInstalled('codex', [dir])).toBe(false)

      // Legacy ChatGPT.app without Codex bundle ID or codex:// scheme must not match
      const legacyPlistDir = join(dir, 'ChatGPT.app', 'Contents')
      mkdirSync(legacyPlistDir, { recursive: true })
      writeFileSync(
        join(legacyPlistDir, 'Info.plist'),
        '<plist><dict><key>CFBundleIdentifier</key><string>com.openai.chat</string></dict></plist>'
      )
      expect(isDesktopAppInstalled('codex', [dir])).toBe(false)

      // Rebranded Codex desktop app (ChatGPT.app with com.openai.codex) must match
      writeFileSync(
        join(legacyPlistDir, 'Info.plist'),
        '<plist><dict><key>CFBundleIdentifier</key><string>com.openai.codex</string><key>CFBundleURLSchemes</key><array><string>codex</string></array></dict></plist>'
      )
      expect(isDesktopAppInstalled('codex', [dir])).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to open -b bundleId when open -a fallbackApp fails', async () => {
    const execFile = vi
      .fn()
      .mockRejectedValueOnce(new Error('Unable to find application named Codex'))
      .mockResolvedValueOnce(undefined)

    const result = await openInNativeApp(
      { tool: 'codex', sessionId: 'abc', sessionTitle: 'test' },
      {
        openExternal: vi.fn().mockRejectedValue(new Error('unavailable')),
        execFile
      }
    )

    expect(execFile).toHaveBeenNthCalledWith(1, 'open', ['-a', 'Codex'])
    expect(execFile).toHaveBeenNthCalledWith(2, 'open', ['-b', 'com.openai.codex'])
    expect(result.ok).toBe(true)
  })
})

describe('buildCalendarSession preRunPrompt slash command splitting', () => {
  const baseEvent = {
    eventId: 'evt-slash-1',
    title: 'Implement auth fix',
    projectName: 'CalCode',
    startAt: 1_700_000_000_000,
    endAt: 1_700_003_600_000,
    notes: 'Fix token refresh edge case'
  }

  it('places leading slash commands on line 1 of prompt for claude-code and keeps remaining rules in systemPrompt', () => {
    const result = buildCalendarSession(baseEvent, {
      tool: 'claude-code',
      preRunPrompt: '/pstack:poteto-mode\nAlways run unit tests.'
    })

    expect(result.prompt.split('\n')[0]).toBe('/pstack:poteto-mode')
    expect(result.systemPrompt).toContain('Always run unit tests.')
    expect(result.systemPrompt).not.toContain('/pstack:poteto-mode')
  })

  it('sets systemPrompt to null for claude-code when preRunPrompt has only leading slash commands and no other runtime rules', () => {
    const result = buildCalendarSession(baseEvent, {
      tool: 'claude-code',
      preRunPrompt: '/pstack:poteto-mode'
    })

    expect(result.prompt.split('\n')[0]).toBe('/pstack:poteto-mode')
    expect(result.systemPrompt).toBeNull()
  })

  it('keeps non-leading slash lines in systemPrompt for claude-code', () => {
    const result = buildCalendarSession(baseEvent, {
      tool: 'claude-code',
      preRunPrompt: 'Keep diff small\n/not-leading'
    })

    expect(result.prompt).not.toMatch(/^\/not-leading/m)
    expect(result.prompt.split('\n')[0]).not.toBe('/not-leading')
    expect(result.systemPrompt).toContain('Keep diff small\n/not-leading')
  })

  it('keeps task title on line 1 for codex and places slash commands at top of 【执行约束与补充要求】', () => {
    const result = buildCalendarSession(baseEvent, {
      tool: 'codex',
      preRunPrompt: '/pstack:poteto-mode\nRule A'
    })

    expect(result.prompt.split('\n')[0]).toBe(result.title)
    expect(result.systemPrompt).toBeNull()
    expect(result.prompt).toContain('【执行约束与补充要求】\n/pstack:poteto-mode\nRule A')
  })

  it('injects Tag shared directory path, existing files, and completed prerequisite titles when provided', () => {
    const withShared = buildCalendarSession(baseEvent, {
      tool: 'codex',
      sharedTagDir: {
        tagName: '支付重构',
        dirPath: '/tmp/calcode-shared/tag-pay',
        existingFiles: ['plan.md', 'api.md']
      },
      completedPrerequisites: [{ title: '支付模块设计' }]
    })

    expect(withShared.prompt).toContain('/tmp/calcode-shared/tag-pay')
    expect(withShared.prompt).toContain('支付重构')
    expect(withShared.prompt).toContain('plan.md')
    expect(withShared.prompt).toContain('api.md')
    expect(withShared.prompt).toContain('支付模块设计')

    const withoutShared = buildCalendarSession(baseEvent, { tool: 'codex' })
    expect(withoutShared.prompt).not.toContain('共享目录')
    expect(withoutShared.prompt).not.toContain('已完成前置任务')
  })
})
