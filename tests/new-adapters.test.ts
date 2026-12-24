import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { createClaudeCodeAdapter } from '../src/main/adapters/claude-code-adapter'
import { createDeepSeekHarnessAdapter } from '../src/main/adapters/deepseek-harness-adapter'
import { createOpenCodeAdapter } from '../src/main/adapters/opencode-adapter'

describe('New Agent Adapters (OpenCode, Claude Code, DeepSeek Harness)', () => {
  const tempDirs: string[] = []
  const openDbs: DatabaseSync[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      try {
        openDbs.pop()?.close()
      } catch {
        // ignore close error
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  describe('OpenCode adapter', () => {
    function createOpenCodeDb(): { dbPath: string; db: DatabaseSync } {
      const dir = makeTempDir('opencode-adapter-test-')
      const dbPath = join(dir, 'opencode.db')
      const db = new DatabaseSync(dbPath)
      openDbs.push(db)

      db.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          parent_id TEXT,
          slug TEXT NOT NULL,
          directory TEXT NOT NULL,
          title TEXT NOT NULL,
          version TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          time_archived INTEGER
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);
        CREATE TABLE part (
          id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          data TEXT NOT NULL
        );
        CREATE INDEX part_session_idx ON part (session_id);
      `)
      return { dbPath, db }
    }

    it('lists non-child sessions including archived (as completed) sorted by time_updated DESC with sinceMs & limit', async () => {
      const { dbPath, db } = createOpenCodeDb()
      const insertSess = db.prepare(`
        INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated, time_archived)
        VALUES (?, 'proj-1', ?, 'slug', ?, ?, '1.0', ?, ?, ?)
      `)

      insertSess.run('ses-1', null, '/repo/a', 'Older session', 1_700_000_000_000, 1_700_000_050_000, null)
      insertSess.run('ses-2', null, '/repo/b', 'Newer session', 1_700_000_100_000, 1_700_000_200_000, null)
      insertSess.run('ses-child', 'ses-2', '/repo/b', 'Child subagent', 1_700_000_150_000, 1_700_000_250_000, null)
      insertSess.run('ses-arch', null, '/repo/c', 'Archived', 1_700_000_150_000, 1_700_000_300_000, 1_700_000_301_000)

      const adapter = createOpenCodeAdapter(dbPath)
      expect(adapter.tool).toBe('opencode')

      const allRes = await adapter.listSessions()
      expect(allRes.warning).toBeUndefined()
      expect(allRes.items.map((i) => i.sessionId)).toEqual(['ses-arch', 'ses-2', 'ses-1'])
      expect(allRes.items[0].archived).toBe(true)
      const archivedState = await adapter.loadSessionState(allRes.items[0], 1_700_000_400_000)
      expect(archivedState?.status).toBe('completed')

      expect(allRes.items[1]).toMatchObject({
        tool: 'opencode',
        sessionId: 'ses-2',
        title: 'Newer session',
        cwd: '/repo/b',
        archived: false,
        createdAt: 1_700_000_100_000,
        updatedAt: 1_700_000_200_000
      })
      expect(adapter.getWatchTarget(allRes.items[1])).toBe(dbPath)

      const filtered = await adapter.listSessions({ sinceMs: 1_700_000_100_000 })
      expect(filtered.items.map((i) => i.sessionId)).toEqual(['ses-arch', 'ses-2'])
    })

    it('looks up an exact OpenCode ID across layouts without reviving legacy copies or child sessions', async () => {
      const { dbPath, db } = createOpenCodeDb()
      db.exec(`
        INSERT INTO session VALUES ('target', 'p', NULL, 'slug', '/old', 'Same', '1', 1, 30, NULL),
          ('child', 'p', NULL, 'slug', '/old', 'Same', '1', 1, 40, NULL),
          ('other', 'p', NULL, 'slug', '/old', 'Same', '1', 1, 50, NULL);
        CREATE TABLE session_v2 AS SELECT * FROM session WHERE id <> 'other';
        UPDATE session_v2 SET directory = '/new', time_updated = 10, time_archived = 12 WHERE id = 'target';
        UPDATE session_v2 SET parent_id = 'target' WHERE id = 'child';
      `)
      const adapter = createOpenCodeAdapter(dbPath)
      const query = { sessionId: 'target', sinceMs: 10, limit: 1 }
      expect((await adapter.listSessions(query)).items).toMatchObject([
        { sessionId: 'target', cwd: '/new', archived: true }
      ])
      expect(await adapter.listSessions({ ...query, sinceMs: 11 })).toEqual({ items: [] })
      expect((await adapter.listSessions({ sessionId: 'other' })).items).toMatchObject([{ sessionId: 'other' }])
      for (const sessionId of ['child', '', 'tar', "target'"]) {
        expect(await adapter.listSessions({ sessionId })).toEqual({ items: [] })
      }
    })

    it('returns graceful empty result and warning when DB is missing or invalid', async () => {
      const dir = makeTempDir('opencode-missing-')
      const missingAdapter = createOpenCodeAdapter(join(dir, 'missing.db'))
      const missingRes = await missingAdapter.listSessions()
      expect(missingRes.items).toEqual([])
      expect(missingRes.warning).toBe('missing')

      const corruptPath = join(dir, 'corrupt.db')
      writeFileSync(corruptPath, 'not a sqlite db')
      const corruptAdapter = createOpenCodeAdapter(corruptPath)
      const corruptRes = await corruptAdapter.listSessions()
      expect(corruptRes.items).toEqual([])
      expect(corruptRes.warning).toBe('unreadable')
      const emptyPath = join(dir, 'empty.db')
      new DatabaseSync(emptyPath).close()
      expect((await createOpenCodeAdapter(emptyPath).listSessions()).warning).toBe('unreadable')
    })

    it.each(['session', 'session_v2'])('keeps progress and the pending question in %s', async (layout) => {
      const { dbPath, db } = createOpenCodeDb()
      db.exec(`
        INSERT INTO session VALUES ('s', 'p', NULL, 'slug', '/repo', 'DB', '1', 1, 4, NULL);
        INSERT INTO message VALUES
          ('m1', 's', 1, 1, '{"role":"user"}'),
          ('m2', 's', 2, 4, '{"role":"assistant","finish":"tool-calls"}');
        INSERT INTO part VALUES
          ('p1', 'm1', 's', 1, 1, '{"type":"text","text":"检查索引"}'),
          ('p2', 'm2', 's', 2, 2, '{"type":"text","text":"正在检查数据库"}'),
          ('p3', 'm2', 's', 3, 4, '{"type":"tool","tool":"question","state":{"status":"waiting","input":{"question":"是否移除旧索引？"}}}');
      `)
      if (layout === 'session_v2') {
        db.exec(`
          ALTER TABLE session RENAME TO session_v2;
          CREATE TABLE session_message AS
            SELECT *, json_extract(data, '$.role') AS type, time_created AS seq FROM message;
          CREATE TABLE session_part AS SELECT *, time_created AS ordinal FROM part;
        `)
      }

      const adapter = createOpenCodeAdapter(dbPath)
      const { items } = await adapter.listSessions()
      const state = await adapter.loadSessionState(items[0], 10_000)
      expect(state?.status).toBe('questioning')
      expect(state?.turns[0]).toMatchObject({
        assistantText: '正在检查数据库\n\n是否移除旧索引？',
        assistantPreview: '是否移除旧索引？',
        waitingPrompt: '是否移除旧索引？',
        isQuestioningBack: true
      })
    })

    it('parses tool-calls, stop, in-progress answering, waiting_approval, aborted, and APIError states via indexed lookups', async () => {
      const { dbPath, db } = createOpenCodeDb()
      const insertSess = db.prepare(`
        INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated, time_archived)
        VALUES (?, 'proj-1', NULL, 'slug', '/repo', ?, '1.0', ?, ?, NULL)
      `)
      const insertMsg = db.prepare(`
        INSERT INTO message (id, session_id, time_created, time_updated, data)
        VALUES (?, ?, ?, ?, ?)
      `)
      const insertPart = db.prepare(`
        INSERT INTO part (id, message_id, session_id, time_created, time_updated, data)
        VALUES (?, ?, ?, ?, ?, ?)
      `)

      // 1. Complete multi-step turn (tool-calls -> stop)
      const T = 1_700_000_000_000
      insertSess.run('ses-done', 'Done Session', T + 1000, T + 5000)
      insertMsg.run('m1', 'ses-done', T + 1000, T + 1000, JSON.stringify({ role: 'user' }))
      insertPart.run('p1', 'm1', 'ses-done', T + 1000, T + 1000, JSON.stringify({ type: 'text', text: 'Fix bug' }))
      insertMsg.run('m2', 'ses-done', T + 1500, T + 2000, JSON.stringify({ role: 'assistant', finish: 'tool-calls' }))
      insertPart.run('p2', 'm2', 'ses-done', T + 1500, T + 1500, JSON.stringify({ type: 'reasoning', text: 'Check files' }))
      insertPart.run('p3', 'm2', 'ses-done', T + 1600, T + 1600, JSON.stringify({ type: 'text', text: 'Inspecting code...' }))
      insertPart.run(
        'p4',
        'm2',
        'ses-done',
        T + 1700,
        T + 2000,
        JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'completed' } })
      )
      insertMsg.run('m3', 'ses-done', T + 3000, T + 5000, JSON.stringify({ role: 'assistant', finish: 'stop' }))
      insertPart.run('p5', 'm3', 'ses-done', T + 3500, T + 5000, JSON.stringify({ type: 'text', text: 'Bug fixed cleanly.' }))

      // 2. Waiting approval (ask tool / state.status === 'waiting')
      insertSess.run('ses-wait', 'Wait Session', T + 1000, T + 4000)
      insertMsg.run('wm1', 'ses-wait', T + 1000, T + 1000, JSON.stringify({ role: 'user' }))
      insertPart.run('wp1', 'wm1', 'ses-wait', T + 1000, T + 1000, JSON.stringify({ type: 'text', text: 'Refactor DB' }))
      insertMsg.run('wm2', 'ses-wait', T + 2000, T + 4000, JSON.stringify({ role: 'assistant', finish: 'tool-calls' }))
      insertPart.run(
        'wp2',
        'wm2',
        'ses-wait',
        T + 2500,
        T + 4000,
        JSON.stringify({
          type: 'tool',
          tool: 'question',
          state: { status: 'waiting', input: { question: 'Drop legacy index?' } }
        })
      )

      // 3. In-progress answering (no finish, no error)
      insertSess.run('ses-run', 'Running Session', T + 1000, T + 3000)
      insertMsg.run('rm1', 'ses-run', T + 1000, T + 1000, JSON.stringify({ role: 'user' }))
      insertPart.run('rp1', 'rm1', 'ses-run', T + 1000, T + 1000, JSON.stringify({ type: 'text', text: 'Explain architecture' }))
      insertMsg.run('rm2', 'ses-run', T + 2000, T + 3000, JSON.stringify({ role: 'assistant' }))
      insertPart.run('rp2', 'rm2', 'ses-run', T + 2200, T + 3000, JSON.stringify({ type: 'reasoning', text: 'Thinking...' }))

      // 4. Aborted
      insertSess.run('ses-abort', 'Aborted Session', T + 1000, T + 2500)
      insertMsg.run('am1', 'ses-abort', T + 1000, T + 1000, JSON.stringify({ role: 'user' }))
      insertPart.run('ap1', 'am1', 'ses-abort', T + 1000, T + 1000, JSON.stringify({ type: 'text', text: 'Run all tests' }))
      insertMsg.run(
        'am2',
        'ses-abort',
        T + 1500,
        T + 2500,
        JSON.stringify({ role: 'assistant', error: { name: 'MessageAbortedError' } })
      )

      // 5. APIError
      insertSess.run('ses-err', 'Error Session', T + 1000, T + 2800)
      insertMsg.run('em1', 'ses-err', T + 1000, T + 1000, JSON.stringify({ role: 'user' }))
      insertPart.run('ep1', 'em1', 'ses-err', T + 1000, T + 1000, JSON.stringify({ type: 'text', text: 'Ping' }))
      insertMsg.run(
        'em2',
        'ses-err',
        T + 1500,
        T + 2800,
        JSON.stringify({
          role: 'assistant',
          error: { name: 'APIError', data: { message: 'Insufficient balance' } }
        })
      )

      const adapter = createOpenCodeAdapter(dbPath)
      const { items } = await adapter.listSessions()
      const byId = new Map(items.map((item) => [item.sessionId, item]))

      const doneState = await adapter.loadSessionState(byId.get('ses-done')!, T + 10_000)
      expect(doneState?.status).toBe('answered')
      expect(doneState?.turns).toHaveLength(1)
      expect(doneState?.turns[0].userText).toBe('Fix bug')
      expect(doneState?.turns[0].assistantText).toContain('Bug fixed cleanly.')
      expect(doneState?.turns[0].assistantReplyAt).toBe(T + 5000)

      const waitState = await adapter.loadSessionState(byId.get('ses-wait')!, T + 10_000)
      expect(waitState?.status).toBe('questioning')
      expect(waitState?.turns[0].assistantText).toContain('Drop legacy index?')

      const runState = await adapter.loadSessionState(byId.get('ses-run')!, T + 10_000)
      expect(runState?.status).toBe('answering')
      expect(runState?.turns[0].assistantReplyAt).toBeNull()

      const abortState = await adapter.loadSessionState(byId.get('ses-abort')!, T + 10_000)
      expect(abortState?.status).toBe('cancelled')

      const errState = await adapter.loadSessionState(byId.get('ses-err')!, T + 10_000)
      expect(errState?.status).toBe('error')
      expect(errState?.turns[0].assistantText).toContain('Insufficient balance')
    })
  })

  it('keeps paths out of Claude Code and DeepSeek Harness scan warnings', async () => {
    const dir = makeTempDir('private-sessions-')
    const projects = join(dir, 'projects')
    const adapters = [createClaudeCodeAdapter(projects), createDeepSeekHarnessAdapter(dir)]
    for (const adapter of adapters) {
      expect(await adapter.listSessions()).toEqual({ items: [], warning: 'missing' })
    }
    writeFileSync(projects, 'not a directory')
    writeFileSync(join(dir, 'sessions'), 'not a directory')
    for (const adapter of adapters) {
      expect(await adapter.listSessions()).toEqual({ items: [], warning: 'unreadable' })
    }
  })

  describe('Claude Code adapter', () => {
    it('scans 1 level skipping subagents/, filters sinceMs before reading, and resolves title priorities', async () => {
      const projectsRoot = makeTempDir('claude-projects-test-')
      const projA = join(projectsRoot, '-Users-dev-projA')
      const subagentsDir = join(projA, 'subagents')
      mkdirSync(subagentsDir, { recursive: true })

      // Subagent file must be ignored
      writeFileSync(
        join(subagentsDir, 'sub-1.jsonl'),
        JSON.stringify({
          type: 'user',
          sessionId: 'sub-1',
          timestamp: '2026-12-17T01:00:00.000Z',
          message: { role: 'user', content: 'Subagent task' }
        })
      )

      // Custom title overrides summary and first user message
      const fileCustom = join(projectsRoot, '-Users-dev-projA', 'sess-custom.jsonl')
      writeFileSync(
        fileCustom,
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'sess-custom',
            cwd: '/Users/dev/projA',
            isMeta: true,
            timestamp: '2026-12-17T01:00:00.000Z',
            message: { role: 'user', content: 'Meta hook injection' }
          }),
          JSON.stringify({
            type: 'user',
            sessionId: 'sess-custom',
            cwd: '/Users/dev/projA',
            timestamp: '2026-12-17T01:00:05.000Z',
            message: { role: 'user', content: 'Initial user prompt' }
          }),
          JSON.stringify({
            type: 'summary',
            summary: 'Summary Title',
            sessionId: 'sess-custom'
          }),
          JSON.stringify({
            type: 'custom-title',
            customTitle: 'Custom Named Session',
            sessionId: 'sess-custom'
          })
        ].join('\n')
      )

      // Summary overrides first user message
      const fileSummary = join(projA, 'sess-summary.jsonl')
      writeFileSync(
        fileSummary,
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'sess-summary',
            cwd: '/Users/dev/projA',
            timestamp: '2026-12-17T02:00:00.000Z',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }]
            }
          }),
          JSON.stringify({
            type: 'user',
            sessionId: 'sess-summary',
            timestamp: '2026-12-17T02:00:10.000Z',
            message: { role: 'user', content: [{ type: 'text', text: 'Real first prompt' }] }
          }),
          JSON.stringify({
            type: 'summary',
            summary: 'Auto Generated Summary'
          })
        ].join('\n')
      )

      // First real user message fallback (skips isMeta & tool_result-only)
      const fileUserFallback = join(projA, 'sess-user.jsonl')
      writeFileSync(
        fileUserFallback,
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'sess-user',
            cwd: '/Users/dev/projA',
            isMeta: true,
            timestamp: '2026-12-17T03:00:00.000Z',
            message: { role: 'user', content: 'Ignored meta prompt' }
          }),
          JSON.stringify({
            type: 'user',
            sessionId: 'sess-user',
            cwd: '/Users/dev/projA',
            timestamp: '2026-12-17T03:00:05.000Z',
            message: { role: 'user', content: 'Build Gantt Timeline' }
          })
        ].join('\n')
      )

      const t1 = new Date('2026-12-17T01:30:00.000Z')
      const t2 = new Date('2026-12-17T02:30:00.000Z')
      const t3 = new Date('2026-12-17T03:30:00.000Z')
      utimesSync(fileCustom, t1, t1)
      utimesSync(fileSummary, t2, t2)
      utimesSync(fileUserFallback, t3, t3)

      const adapter = createClaudeCodeAdapter(projectsRoot)
      expect(adapter.tool).toBe('claude-code')

      const all = await adapter.listSessions()
      expect(all.items.map((i) => i.sessionId)).toEqual([
        'sess-user',
        'sess-summary',
        'sess-custom'
      ])
      expect(all.items.find((i) => i.sessionId === 'sess-custom')?.title).toBe('Custom Named Session')
      expect(all.items.find((i) => i.sessionId === 'sess-summary')?.title).toBe(
        'Auto Generated Summary'
      )
      expect(all.items.find((i) => i.sessionId === 'sess-user')?.title).toBe('Build Gantt Timeline')
      expect(adapter.getWatchTarget(all.items[0])).toBe(fileUserFallback)

      const filtered = await adapter.listSessions({ sinceMs: t2.getTime() + 1000 })
      expect(filtered.items.map((i) => i.sessionId)).toEqual(['sess-user'])
    })

    it('parses tool_use, tool_result-only user entries, AskUserQuestion, thinking, truncated trailing line, and abort/error', async () => {
      const projectsRoot = makeTempDir('claude-states-test-')
      const proj = join(projectsRoot, '-Users-dev-app')
      mkdirSync(proj, { recursive: true })

      // 1. Complete turn with tool_use -> tool_result -> final assistant text
      const completePath = join(proj, 'cc-complete.jsonl')
      writeFileSync(
        completePath,
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'cc-complete',
            isMeta: true,
            timestamp: '2026-12-17T01:00:00.000Z',
            message: { role: 'user', content: 'Ignored meta' }
          }),
          JSON.stringify({
            type: 'user',
            sessionId: 'cc-complete',
            timestamp: '2026-12-17T01:00:05.000Z',
            message: { role: 'user', content: 'Add new adapter' }
          }),
          JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-17T01:00:10.000Z',
            message: {
              role: 'assistant',
              stop_reason: 'tool_use',
              content: [
                { type: 'text', text: 'Let me inspect the repo.' },
                { type: 'tool_use', id: 'tu-1', name: 'Read', input: { path: 'package.json' } }
              ]
            }
          }),
          JSON.stringify({
            type: 'user',
            timestamp: '2026-12-17T01:00:12.000Z',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: '{}' }]
            }
          }),
          JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-17T01:00:20.000Z',
            message: {
              role: 'assistant',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'Added adapter successfully.' }]
            }
          })
        ].join('\n')
      )

      // 2. AskUserQuestion -> waiting_approval -> questioning
      const askPath = join(proj, 'cc-ask.jsonl')
      writeFileSync(
        askPath,
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'cc-ask',
            timestamp: '2026-12-17T01:00:00.000Z',
            message: { role: 'user', content: 'Deploy app' }
          }),
          JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-17T01:00:10.000Z',
            message: {
              role: 'assistant',
              stop_reason: 'tool_use',
              content: [
                {
                  type: 'tool_use',
                  id: 'tu-ask',
                  name: 'AskUserQuestion',
                  input: { questions: [{ question: 'Deploy to production?' }] }
                }
              ]
            }
          })
        ].join('\n')
      )

      // 3. Truncated trailing JSONL line -> answering
      const runningPath = join(proj, 'cc-running.jsonl')
      writeFileSync(
        runningPath,
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'cc-running',
            timestamp: '2026-12-17T01:00:00.000Z',
            message: { role: 'user', content: 'Analyze code' }
          }),
          JSON.stringify({
            type: 'assistant',
            timestamp: '2026-12-17T01:00:05.000Z',
            message: {
              role: 'assistant',
              content: [{ type: 'thinking', thinking: 'Checking...' }]
            }
          }),
          '{"type":"assistant","timestamp":"2026-12-17T01:00:06.000Z","message":{"partial":'
        ].join('\n')
      )

      // 4. Aborted
      const abortedPath = join(proj, 'cc-aborted.jsonl')
      writeFileSync(
        abortedPath,
        [
          JSON.stringify({
            type: 'user',
            sessionId: 'cc-aborted',
            timestamp: '2026-12-17T01:00:00.000Z',
            message: { role: 'user', content: 'Cancel me' }
          }),
          JSON.stringify({
            type: 'system',
            subtype: 'turn_aborted',
            timestamp: '2026-12-17T01:00:08.000Z'
          })
        ].join('\n')
      )

      const adapter = createClaudeCodeAdapter(projectsRoot)
      const { items } = await adapter.listSessions()
      const byId = new Map(items.map((item) => [item.sessionId, item]))

      const completeState = await adapter.loadSessionState(
        byId.get('cc-complete')!,
        Date.parse('2026-12-17T01:05:00.000Z')
      )
      expect(completeState?.status).toBe('answered')
      expect(completeState?.turns).toHaveLength(1)
      expect(completeState?.turns[0].userText).toBe('Add new adapter')
      expect(completeState?.turns[0].assistantText).toContain('Added adapter successfully.')

      const askState = await adapter.loadSessionState(
        byId.get('cc-ask')!,
        Date.parse('2026-12-17T01:05:00.000Z')
      )
      expect(askState?.status).toBe('questioning')
      expect(askState?.turns[0].assistantText).toContain('Deploy to production?')

      const runningState = await adapter.loadSessionState(
        byId.get('cc-running')!,
        Date.parse('2026-12-17T01:05:00.000Z')
      )
      expect(runningState?.status).toBe('answering')
      expect(runningState?.turns[0].assistantReplyAt).toBeNull()

      const abortedState = await adapter.loadSessionState(
        byId.get('cc-aborted')!,
        Date.parse('2026-12-17T01:05:00.000Z')
      )
      expect(abortedState?.status).toBe('cancelled')
    })

    it('parses forked Claude Code transcripts using canonical UUID filename and latest cwd/entrypoint', async () => {
      const projectsRoot = makeTempDir('claude-fork-test-')
      const oldProj = join(projectsRoot, '-Users-dev-old-wt')
      const newProj = join(projectsRoot, '-Users-dev-repo')
      mkdirSync(oldProj, { recursive: true })
      mkdirSync(newProj, { recursive: true })

      const parentId = '11111111-1111-4111-8111-111111111111'
      const forkActiveId = '22222222-2222-4222-8222-222222222222'
      const forkFreshId = '33333333-3333-4333-8333-333333333333'

      const parentHeaderLines = [
        JSON.stringify({
          type: 'custom-title',
          sessionId: parentId,
          customTitle: '[demo] Original Task Title'
        }),
        JSON.stringify({
          type: 'user',
          sessionId: parentId,
          cwd: '/Users/dev/old-wt',
          entrypoint: 'sdk-cli',
          timestamp: '2026-12-22T03:47:33.000Z',
          message: { role: 'user', content: 'Fix completion guard' }
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: parentId,
          cwd: '/Users/dev/old-wt',
          entrypoint: 'sdk-cli',
          timestamp: '2026-12-22T03:48:00.000Z',
          message: {
            role: 'assistant',
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'Investigating.' }]
          }
        })
      ]

      // 1. Original CLI session in deleted worktree
      const parentPath = join(oldProj, `${parentId}.jsonl`)
      writeFileSync(parentPath, parentHeaderLines.join('\n'))

      // 2. Retargeted desktop fork with subsequent turns in the new cwd
      const forkActivePath = join(newProj, `${forkActiveId}.jsonl`)
      writeFileSync(
        forkActivePath,
        [
          ...parentHeaderLines,
          JSON.stringify({
            type: 'user',
            sessionId: forkActiveId,
            cwd: '/Users/dev/repo',
            entrypoint: 'claude-desktop-3p',
            timestamp: '2026-12-23T06:40:40.000Z',
            message: { role: 'user', content: 'Continue in main repo' }
          }),
          JSON.stringify({
            type: 'custom-title',
            sessionId: forkActiveId,
            customTitle: '[demo] Original Task Title (fork)'
          }),
          JSON.stringify({
            type: 'assistant',
            sessionId: forkActiveId,
            cwd: '/Users/dev/repo',
            entrypoint: 'claude-desktop-3p',
            timestamp: '2026-12-23T06:41:00.000Z',
            message: {
              role: 'assistant',
              stop_reason: 'end_turn',
              content: [{ type: 'text', text: 'Checked main repo.' }]
            }
          })
        ].join('\n')
      )

      // 3. Freshly retargeted fork before any new user message (copied parent lines only)
      const forkFreshPath = join(newProj, `${forkFreshId}.jsonl`)
      writeFileSync(forkFreshPath, parentHeaderLines.join('\n'))

      utimesSync(parentPath, new Date('2026-12-22T04:00:00.000Z'), new Date('2026-12-22T04:00:00.000Z'))
      utimesSync(forkActivePath, new Date('2026-12-23T07:00:00.000Z'), new Date('2026-12-23T07:00:00.000Z'))
      utimesSync(forkFreshPath, new Date('2026-12-23T08:00:00.000Z'), new Date('2026-12-23T08:00:00.000Z'))

      const adapter = createClaudeCodeAdapter(projectsRoot)
      const { items } = await adapter.listSessions()

      expect(items.map((item) => item.sessionId)).toEqual([forkFreshId, forkActiveId, parentId])

      const activeItem = items.find((item) => item.sessionId === forkActiveId)!
      expect(activeItem.cwd).toBe('/Users/dev/repo')
      expect(activeItem.sessionMode).toBe('chat')
      expect(activeItem.title).toBe('[demo] Original Task Title (fork)')

      const activeState = await adapter.loadSessionState(
        activeItem,
        Date.parse('2026-12-23T08:05:00.000Z')
      )
      expect(activeState?.cwd).toBe('/Users/dev/repo')
      expect(activeState?.sessionId).toBe(forkActiveId)
      expect(activeState?.turns).toHaveLength(2)

      const parentItem = items.find((item) => item.sessionId === parentId)!
      expect(parentItem.cwd).toBe('/Users/dev/old-wt')
      expect(parentItem.sessionMode).toBe('cli')
    })
  })

  describe('DeepSeek Harness adapter', () => {
    function encodeFrames(frameLines: string[][]): Buffer {
      const compressed = frameLines.map((lines) =>
        zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'))
      )
      return Buffer.concat(compressed)
    }

    it('reads session_projcache.json, prefers session.v4.jsonl.zstd, skips worker-* dirs, and supports fallback metadata', async () => {
      const dshRoot = makeTempDir('dsh-list-test-')
      const storagesDir = join(dshRoot, 'storages')
      const slugDir = join(dshRoot, 'sessions', '--Users-dev-repo--')
      const mainSessDir = join(slugDir, 'session-main-1')
      const v1SessDir = join(slugDir, 'session-v1-2')
      const workerDir = join(slugDir, 'worker-abc123')

      mkdirSync(storagesDir, { recursive: true })
      mkdirSync(mainSessDir, { recursive: true })
      mkdirSync(v1SessDir, { recursive: true })
      mkdirSync(workerDir, { recursive: true })

      writeFileSync(
        join(storagesDir, 'session_projcache.json'),
        JSON.stringify({
          tables: {
            sessions: {
              'session-main-1': {
                identity: { createdAt: 1_786_690_000_000, cwd: '/Users/dev/repo' },
                rows: { title: { val: 'Refactor DSH Adapter' } }
              }
            }
          }
        })
      )

      const v4Path = join(mainSessDir, 'session.v4.jsonl.zstd')
      const legacyPath = join(mainSessDir, 'session.jsonl.zstd')
      writeFileSync(
        v4Path,
        encodeFrames([[JSON.stringify({ type: 'session', id: 'session-main-1', createdAt: 1_786_690_000_000 })]])
      )
      writeFileSync(
        legacyPath,
        encodeFrames([[JSON.stringify({ type: 'session', id: 'session-main-1', createdAt: 1_786_690_000_000 })]])
      )

      const v1OnlyPath = join(v1SessDir, 'session.jsonl.zstd')
      writeFileSync(
        v1OnlyPath,
        encodeFrames([
          [
            JSON.stringify({
              type: 'session',
              id: 'session-v1-2',
              createdAt: 1_786_680_000_000,
              cwd: '/Users/dev/v1-repo'
            }),
            JSON.stringify({
              type: 'session/title',
              time: 1_786_680_000_100,
              data: { title: 'V1 Fallback Title' }
            })
          ]
        ])
      )

      const workerZstdPath = join(workerDir, 'session.v4.jsonl.zstd')
      writeFileSync(
        workerZstdPath,
        encodeFrames([[JSON.stringify({ type: 'session', id: 'worker-abc123', createdAt: 1_786_695_000_000 })]])
      )

      const tOld = new Date(1_786_685_000_000)
      const tNew = new Date(1_786_695_000_000)
      utimesSync(v1OnlyPath, tOld, tOld)
      utimesSync(v4Path, tNew, tNew)

      const adapter = createDeepSeekHarnessAdapter(dshRoot)
      expect(adapter.tool).toBe('deepseek-harness')

      const res = await adapter.listSessions()
      expect(res.warning).toBeUndefined()
      expect(res.items.map((i) => i.sessionId)).toEqual(['session-main-1', 'session-v1-2'])
      expect(res.items[0]).toMatchObject({
        tool: 'deepseek-harness',
        sessionId: 'session-main-1',
        title: 'Refactor DSH Adapter',
        cwd: '/Users/dev/repo',
        rolloutPath: v4Path,
        createdAt: 1_786_690_000_000,
        updatedAt: tNew.getTime()
      })
      expect(res.items[1]).toMatchObject({
        sessionId: 'session-v1-2',
        title: 'V1 Fallback Title',
        cwd: '/Users/dev/v1-repo',
        rolloutPath: v1OnlyPath,
        createdAt: 1_786_680_000_000
      })
      expect(adapter.getWatchTarget(res.items[0])).toBe(v4Path)

      const sinceRes = await adapter.listSessions({ sinceMs: tOld.getTime() + 1000 })
      expect(sinceRes.items.map((i) => i.sessionId)).toEqual(['session-main-1'])
    })

    it('decompresses multi-frame zstd, skips non-user injections, handles ask_user_question, turn/end errors/aborts, and truncated trailing frame', async () => {
      const dshRoot = makeTempDir('dsh-state-test-')
      const slugDir = join(dshRoot, 'sessions', '--Users-dev-repo--')
      const doneDir = join(slugDir, 'dsh-done')
      const askDir = join(slugDir, 'dsh-ask')
      const errDir = join(slugDir, 'dsh-err')
      const truncDir = join(slugDir, 'dsh-trunc')
      for (const d of [doneDir, askDir, errDir, truncDir]) {
        mkdirSync(d, { recursive: true })
      }

      // 1. Multi-frame complete session (skips agent-instructions & runtime-context)
      const T = 1_786_690_000_000
      writeFileSync(
        join(doneDir, 'session.v4.jsonl.zstd'),
        encodeFrames([
          [
            JSON.stringify({
              type: 'session',
              id: 'dsh-done',
              createdAt: T + 1000,
              cwd: '/Users/dev/repo'
            }),
            JSON.stringify({
              type: 'user/message',
              time: T + 1010,
              data: {
                source: { kind: 'user' },
                content: [{ type: 'text', text: 'Inspect graph engine' }]
              }
            }),
            JSON.stringify({
              type: 'user/message',
              time: T + 1011,
              data: {
                source: { kind: 'agent-instructions' },
                content: [{ type: 'text', text: '<system-reminder>AGENTS.md</system-reminder>' }]
              }
            }),
            JSON.stringify({
              type: 'user/message',
              time: T + 1012,
              data: {
                source: { kind: 'runtime-context' },
                content: [{ type: 'text', text: 'Current runtime context...' }]
              }
            })
          ],
          [
            JSON.stringify({
              type: 'assistant/message',
              time: T + 1500,
              data: {
                message: {
                  role: 'assistant',
                  content: [{ type: 'reasoning', text: 'Scanning files' }]
                }
              }
            }),
            JSON.stringify({
              type: 'tool/call',
              time: T + 1600,
              data: { name: 'bash', arguments: '{"command":"ls"}' }
            }),
            JSON.stringify({
              type: 'tool/result',
              time: T + 1700,
              data: { message: { content: [{ type: 'text', text: 'ok' }] } }
            })
          ],
          [
            JSON.stringify({
              type: 'assistant/message',
              time: T + 2000,
              data: {
                message: {
                  role: 'assistant',
                  content: [
                    { type: 'reasoning', text: 'Ready to answer' },
                    { type: 'text', text: 'Inspection complete.' }
                  ]
                }
              }
            }),
            JSON.stringify({
              type: 'turn/end',
              time: T + 2010,
              data: { turn: 1, reason: { kind: 'completed' } }
            })
          ]
        ])
      )

      // 2. Ask user question -> questioning
      writeFileSync(
        join(askDir, 'session.v4.jsonl.zstd'),
        encodeFrames([
          [
            JSON.stringify({
              type: 'user/message',
              time: T + 1000,
              data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Clean repo' }] }
            }),
            JSON.stringify({
              type: 'tool/call',
              time: T + 1500,
              data: {
                name: 'ask_user_question',
                arguments: JSON.stringify({ question: 'Delete unused branches?' })
              }
            })
          ]
        ])
      )

      // 3. Error & abort via turn/end
      writeFileSync(
        join(errDir, 'session.v4.jsonl.zstd'),
        encodeFrames([
          [
            JSON.stringify({
              type: 'user/message',
              time: T + 1000,
              data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 1' }] }
            }),
            JSON.stringify({
              type: 'turn/end',
              time: T + 1500,
              data: {
                turn: 1,
                reason: { kind: 'error', error: { message: 'HTTP 429 Rate Limit' } }
              }
            })
          ],
          [
            JSON.stringify({
              type: 'user/message',
              time: T + 2000,
              data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Turn 2' }] }
            }),
            JSON.stringify({
              type: 'turn/end',
              time: T + 2500,
              data: { turn: 2, reason: { kind: 'aborted' } }
            })
          ]
        ])
      )

      // 4. Truncated trailing zstd frame -> answering
      const validPrefix = encodeFrames([
        [
          JSON.stringify({
            type: 'user/message',
            time: T + 1000,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Streaming now' }] }
          })
        ]
      ])
      const secondFrame = zstdCompressSync(
        Buffer.from(
          `${JSON.stringify({
            type: 'assistant/message',
            time: T + 2000,
            data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Partial' }] } }
          })}\n`,
          'utf8'
        )
      )
      // Keep ZSTD magic header + truncated bytes so trailing frame fails decompression
      const truncatedTail = secondFrame.subarray(0, Math.min(8, secondFrame.length))
      writeFileSync(join(truncDir, 'session.v4.jsonl.zstd'), Buffer.concat([validPrefix, truncatedTail]))

      const adapter = createDeepSeekHarnessAdapter(dshRoot)
      const { items } = await adapter.listSessions()
      const byId = new Map(items.map((item) => [item.sessionId, item]))

      const doneState = await adapter.loadSessionState(byId.get('dsh-done')!, T + 10_000)
      expect(doneState?.status).toBe('answered')
      expect(doneState?.turns).toHaveLength(1)
      expect(doneState?.turns[0].userText).toBe('Inspect graph engine')
      expect(doneState?.turns[0].assistantText).toBe('Inspection complete.')
      expect(doneState?.turns[0].assistantReplyAt).toBe(T + 2000)

      const askState = await adapter.loadSessionState(byId.get('dsh-ask')!, T + 10_000)
      expect(askState?.status).toBe('questioning')
      expect(askState?.turns[0].assistantText).toContain('Delete unused branches?')

      const errState = await adapter.loadSessionState(byId.get('dsh-err')!, T + 10_000)
      expect(errState?.turns).toHaveLength(2)
      expect(errState?.turns[0].assistantText).toContain('HTTP 429 Rate Limit')
      expect(errState?.status).toBe('cancelled')

      const truncState = await adapter.loadSessionState(byId.get('dsh-trunc')!, T + 10_000)
      expect(truncState?.status).toBe('answering')
      expect(truncState?.turns[0].assistantReplyAt).toBeNull()
    })
  })
})
