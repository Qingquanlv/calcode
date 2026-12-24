import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { createAntigravityAdapter } from '../src/main/adapters/antigravity-adapter'
import { createCodexAdapter } from '../src/main/adapters/codex-adapter'

describe('Agent Adapters (Codex, Antigravity)', () => {
  const tempDirs: string[] = []
  const openDbs: DatabaseSync[] = []

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop()
      try {
        db?.close()
      } catch {
        // ignore cleanup error
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  describe('Codex adapter', () => {
    it('does not duplicate new turns when the watcher and dashboard read the same append', async () => {
      const { baseDir, rolloutA } = createCodexFixture()
      const adapter = createCodexAdapter(baseDir)
      const item = (await adapter.listSessions()).items.find((s) => s.sessionId === 'codex-1')!
      await adapter.loadSessionState(item)
      appendFileSync(rolloutA, JSON.stringify({
        timestamp: '2026-12-17T01:02:00.000Z',
        type: 'event_msg', payload: { type: 'user_message', message: 'Next' }
      }) + '\n')
      await Promise.all([adapter.loadSessionState(item), adapter.loadSessionState(item)])
      const current = await adapter.loadSessionState(item)
      expect(current?.turns.map((turn) => turn.userText)).toEqual(['Implement adapter tests', 'Next'])
    })

    it('reparses a same-size rewritten rollout instead of appending from the previous EOF', async () => {
      const { baseDir, rolloutA } = createCodexFixture()
      const adapter = createCodexAdapter(baseDir)
      const item = (await adapter.listSessions()).items.find((s) => s.sessionId === 'codex-1')!
      const write = (message: string) => writeFileSync(rolloutA, JSON.stringify({
        timestamp: '2026-12-17T01:02:00.000Z',
        type: 'event_msg', payload: { type: 'user_message', message }
      }) + '\n')
      write('One')
      await adapter.loadSessionState(item)
      write('Two')
      utimesSync(rolloutA, 1_700_000_000, 1_700_000_000)
      const current = await adapter.loadSessionState(item)
      expect(current?.turns.map((turn) => turn.userText)).toEqual(['Two'])
    })

    function createCodexFixture(): { baseDir: string; rolloutA: string; rolloutB: string } {
      const baseDir = makeTempDir('codex-adapter-test-')
      const sessionsDir = join(baseDir, 'sessions', '2026', '12', '17')
      mkdirSync(sessionsDir, { recursive: true })

      const rolloutA = join(sessionsDir, 'rollout-a.jsonl')
      const rolloutB = join(sessionsDir, 'rollout-b.jsonl')

      writeFileSync(
        rolloutA,
        [
          JSON.stringify({
            timestamp: '2026-12-17T01:00:00.000Z',
            type: 'response_item',
            payload: { role: 'developer', content: [{ type: 'input_text', text: 'System prompt' }] }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T01:00:01.000Z',
            type: 'event_msg',
            payload: { type: 'user_message', message: 'Implement adapter tests' }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T01:00:01.200Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Implement adapter tests' }]
            }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T01:00:05.000Z',
            type: 'response_item',
            payload: { type: 'reasoning', summary: [{ text: 'Thinking...' }] }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T01:00:10.000Z',
            type: 'response_item',
            payload: { type: 'function_call', name: 'shell', arguments: '{}' }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T01:00:15.000Z',
            type: 'response_item',
            payload: { type: 'function_call_output', output: 'ok' }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T01:01:00.000Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'All adapter tests are ready.' }]
            }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T01:01:00.100Z',
            type: 'event_msg',
            payload: { type: 'agent_message', message: 'All adapter tests are ready.' }
          })
        ].join('\n') + '\n',
        'utf8'
      )

      // rolloutB has a completed turn followed by a truncated trailing JSONL line (mid-write)
      writeFileSync(
        rolloutB,
        [
          JSON.stringify({
            timestamp: '2026-12-17T02:00:00.000Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Check build status' }]
            }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T02:00:30.000Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Build succeeded.' }]
            }
          }),
          '{"timestamp":"2026-12-17T02:01:00.000Z","type":"response_item","payload":{"type":"rea'
        ].join('\n'),
        'utf8'
      )

      const db = new DatabaseSync(join(baseDir, 'state_5.sqlite'))
      openDbs.push(db)
      db.exec(`
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          rollout_path TEXT,
          created_at INTEGER,
          updated_at INTEGER,
          created_at_ms INTEGER,
          updated_at_ms INTEGER,
          cwd TEXT,
          title TEXT,
          name TEXT,
          first_user_message TEXT,
          preview TEXT,
          archived INTEGER DEFAULT 0
        );
      `)
      const insert = db.prepare(`
        INSERT INTO threads (
          id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms,
          cwd, title, name, first_user_message, preview, archived
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      // Priority: name > title > first_user_message
      insert.run(
        'codex-1',
        rolloutA,
        1765933200,
        1765933260,
        1765933200000,
        1765933260000,
        '/Users/dev/project-a',
        'Fallback Title',
        'Custom Named Thread',
        'First user msg',
        'Preview',
        0
      )
      // Fallback to title when name is empty, and created_at*1000 when *_ms is NULL
      insert.run(
        'codex-2',
        rolloutB,
        1765936800,
        1765936860,
        null,
        null,
        '/Users/dev/project-b',
        'Title Only Thread',
        '   ',
        'First user msg 2',
        null,
        0
      )
      // Fallback to first_user_message when name & title are empty; missing rollout file
      insert.run(
        'codex-3',
        join(sessionsDir, 'does-not-exist.jsonl'),
        1765930000,
        1765930060,
        1765930000000,
        1765930060000,
        '/Users/dev/project-c',
        '',
        null,
        'From first user message',
        null,
        0
      )
      // Archived thread should be excluded
      insert.run(
        'codex-archived',
        rolloutA,
        1765940000,
        1765940060,
        1765940000000,
        1765940060000,
        '/Users/dev/project-archived',
        'Archived Thread',
        'Archived Name',
        'Archived msg',
        null,
        1
      )
      db.close()

      return { baseDir, rolloutA, rolloutB }
    }

    it('lists threads including archived (marked archived=true) with title priority name > title > first_user_message and parses rollout turns', async () => {
      const { baseDir, rolloutA } = createCodexFixture()
      const adapter = createCodexAdapter(baseDir)

      expect(adapter.tool).toBe('codex')
      const { items, warning } = await adapter.listSessions()
      expect(warning).toBeUndefined()
      expect(items.map((item) => item.sessionId)).toEqual([
        'codex-archived',
        'codex-2',
        'codex-1',
        'codex-3'
      ])
      expect(items.find((i) => i.sessionId === 'codex-archived')?.archived).toBe(true)
      expect(items.find((i) => i.sessionId === 'codex-1')?.archived).toBe(false)
      expect(items.find((i) => i.sessionId === 'codex-1')?.title).toBe('Custom Named Thread')
      expect(items.find((i) => i.sessionId === 'codex-2')?.title).toBe('Title Only Thread')
      expect(items.find((i) => i.sessionId === 'codex-2')?.updatedAt).toBe(1765936860 * 1000)
      expect(items.find((i) => i.sessionId === 'codex-3')?.title).toBe('From first user message')

      const itemArchived = items.find((i) => i.sessionId === 'codex-archived')!
      const archivedState = await adapter.loadSessionState(itemArchived, Date.parse('2026-12-17T01:05:00.000Z'))
      expect(archivedState?.status).toBe('completed')

      const itemA = items.find((i) => i.sessionId === 'codex-1')!
      expect(adapter.getWatchTarget(itemA)).toBe(rolloutA)

      const now = Date.parse('2026-12-17T01:05:00.000Z')
      const state = await adapter.loadSessionState(itemA, now)
      expect(state).not.toBeNull()
      expect(state!.status).toBe('answered')
      expect(state!.turns).toHaveLength(1)
      expect(state!.turns[0].userText).toBe('Implement adapter tests')
      expect(state!.turns[0].assistantText).toBe('All adapter tests are ready.')
      expect(state!.cwd).toBe('/Users/dev/project-a')
    })

    it('filters Codex by exact thread ID before applying the time window and limit', async () => {
      const { baseDir } = createCodexFixture()
      const adapter = createCodexAdapter(baseDir)
      const query = { sessionId: 'codex-2', sinceMs: 1765936860000, limit: 1 }
      expect((await adapter.listSessions(query)).items).toMatchObject([{ sessionId: 'codex-2', archived: false }])
      expect(await adapter.listSessions({ ...query, sinceMs: query.sinceMs + 1 })).toEqual({ items: [] })
      expect((await adapter.listSessions({ sessionId: 'codex-archived' })).items).toMatchObject([{ archived: true }])
      for (const sessionId of ['', 'codex-', "codex-2'"]) {
        expect(await adapter.listSessions({ sessionId })).toEqual({ items: [] })
      }
    })

    it('skips a truncated trailing JSONL line without throwing and classifies as answering', async () => {
      const { baseDir } = createCodexFixture()
      const adapter = createCodexAdapter(baseDir)
      const { items } = await adapter.listSessions()
      const itemB = items.find((i) => i.sessionId === 'codex-2')!

      const now = Date.parse('2026-12-17T02:10:00.000Z')
      const state = await adapter.loadSessionState(itemB, now)
      expect(state).not.toBeNull()
      expect(state!.turns).toHaveLength(1)
      expect(state!.status).toBe('answering')
    })

    it('returns null safely if rollout_path is missing on disk', async () => {
      const { baseDir } = createCodexFixture()
      const adapter = createCodexAdapter(baseDir)
      const { items } = await adapter.listSessions()
      const itemC = items.find((i) => i.sessionId === 'codex-3')!

      const state = await adapter.loadSessionState(itemC)
      expect(state).toBeNull()
    })

    it('returns empty items with warning when state_5.sqlite is missing', async () => {
      const baseDir = makeTempDir('codex-missing-db-')
      const adapter = createCodexAdapter(baseDir)

      const result = await adapter.listSessions()
      expect(result.items).toEqual([])
      expect(result.warning).toBe('missing')
    })

    it('skips synthetic user wrappers and closes aborted turns on event_msg turn_aborted', async () => {
      const baseDir = makeTempDir('codex-boilerplate-aborted-')
      const sessionsDir = join(baseDir, 'sessions', '2026', '12', '17')
      mkdirSync(sessionsDir, { recursive: true })
      const rollout = join(sessionsDir, 'rollout-aborted.jsonl')

      writeFileSync(
        rollout,
        [
          JSON.stringify({
            timestamp: '2026-12-17T03:00:00.000Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: '# AGENTS.md instructions for /tmp/repo\n<INSTRUCTIONS>...' }]
            }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T03:00:01.000Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/tmp/repo</cwd>\n</environment_context>' }]
            }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T03:00:02.000Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: '<permissions instructions>\nallow\n</permissions instructions>' }]
            }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T03:00:05.000Z',
            type: 'response_item',
            payload: {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Real user prompt here' }]
            }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T03:00:10.000Z',
            type: 'response_item',
            payload: { type: 'function_call', name: 'shell', arguments: '{}' }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T03:00:25.000Z',
            type: 'event_msg',
            payload: { type: 'turn_aborted', reason: 'interrupted' }
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const db = new DatabaseSync(join(baseDir, 'state_5.sqlite'))
      openDbs.push(db)
      db.exec(`
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          rollout_path TEXT,
          created_at INTEGER,
          updated_at INTEGER,
          created_at_ms INTEGER,
          updated_at_ms INTEGER,
          cwd TEXT,
          title TEXT,
          archived INTEGER DEFAULT 0
        );
      `)
      db.prepare(
        'INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, cwd, title, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)'
      ).run(
        'codex-aborted',
        rollout,
        1765940400,
        1765940425,
        1765940400000,
        1765940425000,
        '/tmp/repo',
        'Aborted Test'
      )
      db.close()

      const adapter = createCodexAdapter(baseDir)
      const { items } = await adapter.listSessions()
      const item = items.find((i) => i.sessionId === 'codex-aborted')!
      const state = await adapter.loadSessionState(item, Date.parse('2026-12-17T03:05:00.000Z'))

      expect(state).not.toBeNull()
      expect(state!.turns).toHaveLength(1)
      expect(state!.turns[0].userText).toBe('Real user prompt here')
      expect(state!.turns[0].userSentAt).toBe(Date.parse('2026-12-17T03:00:05.000Z'))
      expect(state!.turns[0].assistantReplyAt).toBe(Date.parse('2026-12-17T03:00:25.000Z'))
      expect(state!.status).toBe('cancelled')
    })

    it('does not double-count reasoning_output_tokens on top of output_tokens in Codex token_count events', async () => {
      const baseDir = makeTempDir('codex-token-count-')
      const rollout = join(baseDir, 'rollout-tokens.jsonl')
      writeFileSync(
        rollout,
        [
          JSON.stringify({
            timestamp: '2026-12-17T03:00:05.000Z',
            type: 'event_msg',
            payload: { type: 'user_message', message: 'Check reasoning tokens' }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T03:00:10.000Z',
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: {
                  input_tokens: 1000,
                  cached_input_tokens: 400,
                  output_tokens: 500,
                  reasoning_output_tokens: 200,
                  total_tokens: 1500
                }
              }
            }
          }),
          JSON.stringify({
            timestamp: '2026-12-17T03:00:12.000Z',
            type: 'event_msg',
            payload: { type: 'agent_message', message: 'Done.' }
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const db = new DatabaseSync(join(baseDir, 'state_5.sqlite'))
      db.exec(`
        CREATE TABLE threads (
          id TEXT PRIMARY KEY,
          rollout_path TEXT,
          created_at INTEGER,
          updated_at INTEGER,
          created_at_ms INTEGER,
          updated_at_ms INTEGER,
          cwd TEXT,
          title TEXT,
          archived INTEGER DEFAULT 0
        );
      `)
      db.prepare(
        'INSERT INTO threads (id, rollout_path, created_at, updated_at, created_at_ms, updated_at_ms, cwd, title, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)'
      ).run('codex-tok', rollout, 1765940400, 1765940412, 1765940400000, 1765940412000, '/tmp/repo', 'Token Test')
      db.close()

      const adapter = createCodexAdapter(baseDir)
      const { items } = await adapter.listSessions()
      const state = await adapter.loadSessionState(items[0], Date.parse('2026-12-17T03:05:00.000Z'))

      expect(state?.tokenUsage?.inputTokens).toBe(1000)
      expect(state?.tokenUsage?.outputTokens).toBe(500)
      expect(state?.tokenUsage?.cachedTokens).toBe(400)
      expect(state?.tokenUsage?.totalTokens).toBe(1500)
      expect(state?.tokenSamples?.[0]?.outputTokens).toBe(500)
    })
  })

  describe('Antigravity adapter', () => {
    it('does not expose paths when the session directory is missing or invalid', async () => {
      const dir = makeTempDir('antigravity-private-')
      const adapter = createAntigravityAdapter(dir)
      expect(await adapter.listSessions()).toEqual({ items: [], warning: 'missing' })
      writeFileSync(join(dir, 'brain'), 'not a directory')
      expect(await adapter.listSessions()).toEqual({ items: [], warning: 'unreadable' })
    })

    function createAntigravityFixture(): { baseDir: string } {
      const baseDir = makeTempDir('antigravity-adapter-test-')
      const annotationsDir = join(baseDir, 'annotations')
      const conv1LogsDir = join(baseDir, 'brain', 'conv-1', '.system_generated', 'logs')
      const conv2LogsDir = join(baseDir, 'brain', 'conv-2', '.system_generated', 'logs')
      mkdirSync(annotationsDir, { recursive: true })
      mkdirSync(conv1LogsDir, { recursive: true })
      mkdirSync(conv2LogsDir, { recursive: true })

      writeFileSync(
        join(annotationsDir, 'conv-1.pbtxt'),
        [
          'title:"Build \\"AI Session\\" Gantt"',
          'last_user_view_time:{seconds:1765935000 nanos:500000000}'
        ].join('\n'),
        'utf8'
      )

      writeFileSync(
        join(conv1LogsDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            created_at: '2026-12-17T01:00:00.000Z',
            content: 'Session started'
          }),
          JSON.stringify({
            step_index: 1,
            source: 'USER',
            type: 'USER_INPUT',
            created_at: '2026-12-17T01:00:01.000Z',
            content: 'Create the Antigravity adapter'
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'COMPLETED',
            created_at: '2026-12-17T01:00:10.000Z',
            thinking: 'Reading transcript schema',
            tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a' } }]
          }),
          JSON.stringify({
            step_index: 3,
            source: 'TOOL',
            type: 'TOOL_RESULT',
            created_at: '2026-12-17T01:00:12.000Z',
            content: 'file contents'
          }),
          JSON.stringify({
            step_index: 4,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'COMPLETED',
            created_at: '2026-12-17T01:00:30.000Z',
            content: 'Done! The Antigravity adapter is implemented.'
          })
        ].join('\n') + '\n',
        'utf8'
      )

      // conv-2 has no .pbtxt annotation and ends with a truncated trailing JSONL line
      writeFileSync(
        join(conv2LogsDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER',
            type: 'USER_INPUT',
            created_at: '2026-12-17T02:00:00.000Z',
            content: 'Fallback title from first user message'
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'COMPLETED',
            created_at: '2026-12-17T02:00:20.000Z',
            content: 'Initial response.'
          }),
          '{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","content":"partial'
        ].join('\n'),
        'utf8'
      )

      return { baseDir }
    }

    it('parses .pbtxt annotations, falls back to first user message when absent, and loads transcript turns', async () => {
      const { baseDir } = createAntigravityFixture()
      const adapter = createAntigravityAdapter(baseDir)

      expect(adapter.tool).toBe('antigravity')
      const { items, warning } = await adapter.listSessions()
      expect(warning).toBeUndefined()
      expect(items).toHaveLength(2)

      const conv1 = items.find((i) => i.sessionId === 'conv-1')!
      expect(conv1.title).toBe('Build "AI Session" Gantt')
      expect(conv1.updatedAt).toBeGreaterThanOrEqual(1765935000500)
      expect(adapter.getWatchTarget(conv1)).toContain(
        join('brain', 'conv-1', '.system_generated', 'logs', 'transcript.jsonl')
      )

      const conv2 = items.find((i) => i.sessionId === 'conv-2')!
      expect(conv2.title).toBe('Fallback title from first user message')

      const state1 = await adapter.loadSessionState(conv1, Date.parse('2026-12-17T01:05:00.000Z'))
      expect(state1).not.toBeNull()
      expect(state1!.status).toBe('answered')
      expect(state1!.turns).toHaveLength(1)
      expect(state1!.turns[0].userText).toBe('Create the Antigravity adapter')
      expect(state1!.turns[0].assistantText).toBe('Done! The Antigravity adapter is implemented.')
    })

    it('tolerates a truncated trailing JSONL line without throwing and classifies as answering', async () => {
      const { baseDir } = createAntigravityFixture()
      const adapter = createAntigravityAdapter(baseDir)
      const { items } = await adapter.listSessions()
      const conv2 = items.find((i) => i.sessionId === 'conv-2')!

      const state2 = await adapter.loadSessionState(conv2, Date.parse('2026-12-17T02:10:00.000Z'))
      expect(state2).not.toBeNull()
      expect(state2!.turns).toHaveLength(1)
      expect(state2!.status).toBe('answering')
    })

    it('classifies completed PLANNER_RESPONSE with both narration text and tool_calls as answering', async () => {
      const baseDir = makeTempDir('antigravity-narration-tool-')
      const logsDir = join(baseDir, 'brain', 'conv-tool', '.system_generated', 'logs')
      mkdirSync(logsDir, { recursive: true })
      writeFileSync(
        join(logsDir, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER',
            type: 'USER_INPUT',
            created_at: '2026-12-17T03:00:00.000Z',
            content: 'Check package.json'
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'COMPLETED',
            created_at: '2026-12-17T03:00:05.000Z',
            content: 'I will read package.json now.',
            tool_calls: [{ name: 'read_file', args: { Path: '/tmp/package.json' } }]
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const adapter = createAntigravityAdapter(baseDir)
      const { items } = await adapter.listSessions()
      const item = items.find((i) => i.sessionId === 'conv-tool')!
      const state = await adapter.loadSessionState(item, Date.parse('2026-12-17T03:01:00.000Z'))

      expect(state).not.toBeNull()
      expect(state!.status).toBe('answering')
      expect(state!.turns).toHaveLength(1)
      expect(state!.turns[0].assistantReplyAt).toBeNull()
      expect(state!.turns[0].assistantText).toBe('I will read package.json now.')
    })

    it('returns null safely when transcript.jsonl is missing', async () => {
      const baseDir = makeTempDir('antigravity-missing-transcript-')
      const adapter = createAntigravityAdapter(baseDir)

      const state = await adapter.loadSessionState({
        tool: 'antigravity',
        sessionId: 'non-existent',
        title: 'Missing',
        createdAt: 0,
        updatedAt: 0
      })
      expect(state).toBeNull()
    })

    it('handles GENERIC (DONE/CANCELED) and trailing ERROR_MESSAGE without staying stuck in answering or false questioning', async () => {
      const baseDir = makeTempDir('antigravity-generic-error-')
      const logsCanceled = join(baseDir, 'brain', 'conv-canceled', '.system_generated', 'logs')
      const logsError = join(baseDir, 'brain', 'conv-error', '.system_generated', 'logs')
      mkdirSync(logsCanceled, { recursive: true })
      mkdirSync(logsError, { recursive: true })

      writeFileSync(
        join(logsCanceled, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER',
            type: 'USER_INPUT',
            created_at: '2026-12-17T04:00:00.000Z',
            content: 'Run long command'
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-17T04:00:05.000Z',
            tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 10' } }]
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'CANCELED',
            created_at: '2026-12-17T04:00:10.000Z',
            content: 'Step was canceled'
          })
        ].join('\n') + '\n',
        'utf8'
      )

      writeFileSync(
        join(logsError, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER',
            type: 'USER_INPUT',
            created_at: '2026-12-17T05:00:00.000Z',
            content: 'Call model API'
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-17T05:00:05.000Z',
            tool_calls: [{ name: 'read_file', args: { Path: '/tmp/a' } }]
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-12-17T05:00:08.000Z',
            content: 'done'
          }),
          JSON.stringify({
            step_index: 3,
            source: 'SYSTEM',
            type: 'ERROR_MESSAGE',
            status: 'DONE',
            error: 'API error: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
            created_at: '2026-12-17T05:00:15.000Z'
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const adapter = createAntigravityAdapter(baseDir)
      const { items } = await adapter.listSessions()

      const canceledItem = items.find((i) => i.sessionId === 'conv-canceled')!
      const canceledState = await adapter.loadSessionState(
        canceledItem,
        Date.parse('2026-12-17T04:01:00.000Z')
      )
      expect(canceledState).not.toBeNull()
      expect(canceledState!.status).toBe('cancelled')
      expect(canceledState!.turns[0].assistantReplyAt).toBe(
        Date.parse('2026-12-17T04:00:10.000Z')
      )

      const errorItem = items.find((i) => i.sessionId === 'conv-error')!
      const errorState = await adapter.loadSessionState(
        errorItem,
        Date.parse('2026-12-17T05:01:00.000Z')
      )
      expect(errorState).not.toBeNull()
      expect(errorState!.status).toBe('error')
      expect(errorState!.turns[0].isQuestioningBack).toBe(false)
      expect(errorState!.turns[0].assistantReplyAt).toBe(
        Date.parse('2026-12-17T05:00:15.000Z')
      )
    })

    it('keeps status as answering while waiting for a dispatched subagent or background task, then transitions to answered once completed', async () => {
      const baseDir = makeTempDir('antigravity-subagent-wait-')
      const brainDir = join(baseDir, 'brain', 'conv-wait', '.system_generated', 'logs')
      mkdirSync(brainDir, { recursive: true })
      const transcriptPath = join(brainDir, 'transcript.jsonl')

      const baseLines = [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: '2026-12-17T07:00:00.000Z',
          content: '<USER_REQUEST> 适配三个新工具 </USER_REQUEST>'
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-17T07:00:02.000Z',
          content: '',
          tool_calls: [{ name: 'invoke_subagent', args: {} }]
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          created_at: '2026-12-17T07:00:03.000Z',
          content:
            'Created the following subagent:\n{\n  "conversationId": "sub-1234"\n}'
        }),
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-17T07:00:04.000Z',
          content: '正在派发子 Agent 执行中。'
        })
      ]
      writeFileSync(transcriptPath, baseLines.join('\n') + '\n', 'utf8')

      const adapter = createAntigravityAdapter(baseDir)
      const { items } = await adapter.listSessions()
      const item = items.find((i) => i.sessionId === 'conv-wait')!

      // While waiting for subagent sub-1234, status must remain 'answering'
      const waitingState = await adapter.loadSessionState(
        item,
        Date.parse('2026-12-17T07:05:00.000Z')
      )
      expect(waitingState).not.toBeNull()
      expect(waitingState!.status).toBe('answering')
      expect(waitingState!.turns[0].userText).toBe('适配三个新工具')

      // Once SYSTEM_MESSAGE from sender=sub-1234 arrives and parent replies, status becomes 'answered'
      const completedLines = [
        ...baseLines,
        JSON.stringify({
          step_index: 4,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          created_at: '2026-12-17T07:06:00.000Z',
          content: '<SYSTEM_MESSAGE>\n[Message] sender=sub-1234 content=DONE\n</SYSTEM_MESSAGE>'
        }),
        JSON.stringify({
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-12-17T07:06:05.000Z',
          content: '三个新工具已全部适配完成。'
        })
      ]
      writeFileSync(transcriptPath, completedLines.join('\n') + '\n', 'utf8')

      const doneState = await adapter.loadSessionState(
        item,
        Date.parse('2026-12-17T07:07:00.000Z')
      )
      expect(doneState).not.toBeNull()
      expect(doneState!.status).toBe('answered')
    })

    it('keeps status as answering during recent transient API retry errors (attempt N) and marks error only after retry window expires', async () => {
      const baseDir = makeTempDir('antigravity-retry-')
      const brainDir = join(baseDir, 'brain', 'conv-retry', '.system_generated', 'logs')
      mkdirSync(brainDir, { recursive: true })
      const transcriptPath = join(brainDir, 'transcript.jsonl')

      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-17T09:10:00.000Z',
            content: '优化 workflow 版本'
          }),
          JSON.stringify({
            step_index: 1,
            source: 'SYSTEM',
            type: 'ERROR_MESSAGE',
            status: 'DONE',
            created_at: '2026-12-17T09:13:00.000Z',
            error: 'API error (attempt 2): stream reading failed: EOF',
            content: ''
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const adapter = createAntigravityAdapter(baseDir)
      const { items } = await adapter.listSessions()
      const item = items.find((i) => i.sessionId === 'conv-retry')!

      // 15 seconds after transient attempt 2 -> still answering (retrying)
      const retryingState = await adapter.loadSessionState(
        item,
        Date.parse('2026-12-17T09:13:15.000Z')
      )
      expect(retryingState).not.toBeNull()
      expect(retryingState!.status).toBe('answering')

      // 4m30s later (within Antigravity's 5m single-stream + backoff retry window) -> still answering
      const longRetryingState = await adapter.loadSessionState(
        item,
        Date.parse('2026-12-17T09:17:30.000Z')
      )
      expect(longRetryingState).not.toBeNull()
      expect(longRetryingState!.status).toBe('answering')

      // 6m30s later with no further progress or live conversation DB writes -> terminal error
      const failedState = await adapter.loadSessionState(
        item,
        Date.parse('2026-12-17T09:19:30.000Z')
      )
      expect(failedState).not.toBeNull()
      expect(failedState!.status).toBe('error')

      // When conversations/<sessionId>.db-wal is actively written after the error, keep answering
      const convDir = join(baseDir, 'conversations')
      mkdirSync(convDir, { recursive: true })
      const walPath = join(convDir, 'conv-retry.db-wal')
      writeFileSync(walPath, 'live-wal-frame')
      const walMtime = new Date('2026-12-17T09:19:45.000Z')
      utimesSync(walPath, walMtime, walMtime)

      const liveWalState = await adapter.loadSessionState(
        item,
        Date.parse('2026-12-17T09:20:05.000Z')
      )
      expect(liveWalState).not.toBeNull()
      expect(liveWalState!.status).toBe('answering')

      // Once the conversation WAL also stops updating past the liveness window -> terminal error
      const staleWalState = await adapter.loadSessionState(
        item,
        Date.parse('2026-12-17T09:22:00.000Z')
      )
      expect(staleWalState).not.toBeNull()
      expect(staleWalState!.status).toBe('error')
    })

    it('clears pending background task id when cancelled so finished session does not stay answering', async () => {
      const baseDir = makeTempDir('antigravity-bg-cancel-')
      const brainDir = join(baseDir, 'brain', 'conv-bg-cancel', '.system_generated', 'logs')
      mkdirSync(brainDir, { recursive: true })
      const transcriptPath = join(brainDir, 'transcript.jsonl')

      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-18T03:50:00.000Z',
            content: '各种测试效果review'
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'RUNNING',
            created_at: '2026-12-18T03:56:25.000Z',
            content: 'Tool is running as a background task with task id: conv-bg-cancel/task-119'
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-12-18T03:56:41.000Z',
            content: 'Task "conv-bg-cancel/task-119" cancelled.'
          }),
          JSON.stringify({
            step_index: 3,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-18T03:57:00.000Z',
            content: '已完成各种测试效果 review，结果如下。'
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const adapter = createAntigravityAdapter(baseDir)
      const { items } = await adapter.listSessions()
      const item = items.find((i) => i.sessionId === 'conv-bg-cancel')!
      const state = await adapter.loadSessionState(item, Date.parse('2026-12-18T04:00:00.000Z'))

      expect(state).not.toBeNull()
      expect(state!.status).toBe('answered')
    })

    it('merges sessions across App and CLI root directories and strips agy XML wrappers from fallback titles', async () => {
      const appDir = makeTempDir('antigravity-app-root-')
      const cliDir = makeTempDir('antigravity-cli-root-')
      const appLogs = join(appDir, 'brain', 'app-conv', '.system_generated', 'logs')
      const cliLogs = join(cliDir, 'brain', 'cli-conv', '.system_generated', 'logs')
      mkdirSync(appLogs, { recursive: true })
      mkdirSync(cliLogs, { recursive: true })

      writeFileSync(
        join(appLogs, 'transcript.jsonl'),
        JSON.stringify({
          step_index: 0,
          source: 'USER',
          type: 'USER_INPUT',
          created_at: '2026-12-20T01:00:00.000Z',
          content: 'Desktop app conversation'
        }) + '\n',
        'utf8'
      )

      writeFileSync(
        join(cliLogs, 'transcript.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            created_at: '2026-12-20T02:00:00.000Z',
            content:
              '<USER_REQUEST>\n[CalCode] 自动化集成 · 1234ABCD\n计划时间：2026-12-20 10:00 ~ 11:00\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-20.\n</ADDITIONAL_METADATA>\n<USER_SETTINGS_CHANGE>\nModel changed.\n</USER_SETTINGS_CHANGE>'
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-20T02:00:05.000Z',
            content: '已完成'
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const adapter = createAntigravityAdapter([appDir, cliDir])
      const { items, warning } = await adapter.listSessions()
      expect(warning).toBeUndefined()
      expect(items.map((i) => i.sessionId).sort()).toEqual(['app-conv', 'cli-conv'])

      const cliItem = items.find((i) => i.sessionId === 'cli-conv')!
      expect(cliItem.title).toBe('[CalCode] 自动化集成 · 1234ABCD')
      const state = await adapter.loadSessionState(cliItem, Date.parse('2026-12-20T02:05:00.000Z'))
      expect(state?.status).toBe('answered')
      expect(state?.turns[0].userText).toBe('[CalCode] 自动化集成 · 1234ABCD\n计划时间：2026-12-20 10:00 ~ 11:00')
    })

    it('does not keep completed session answering when only daemon/local-server tasks remain running or subagent messages parent', async () => {
      const baseDir = makeTempDir('antigravity-daemon-done-')
      const brainDir = join(baseDir, 'brain', 'conv-daemon', '.system_generated', 'logs')
      mkdirSync(brainDir, { recursive: true })
      const transcriptPath = join(brainDir, 'transcript.jsonl')

      writeFileSync(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-21T09:50:00.000Z',
            content: '启动本地开发服务并跑完测试'
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-21T09:53:08.000Z',
            content: '',
            tool_calls: [
              {
                name: 'run_command',
                args: {
                  CommandLine: '"cd /repo/web && npm run dev"',
                  IsDaemon: 'true'
                }
              }
            ]
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'RUNNING',
            created_at: '2026-12-21T09:53:17.000Z',
            content:
              'Created At: 2026-12-21T17:53:17+08:00\nTool is running as a background task with task id: conv-daemon/task-1051\nTask Description: cd /repo/web && npm run dev'
          }),
          JSON.stringify({
            step_index: 3,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            created_at: '2026-12-21T09:55:00.000Z',
            content: 'Created At: 2026-12-21T17:55:00+08:00\nMessage sent to "parent-conv-id"'
          }),
          JSON.stringify({
            step_index: 4,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-21T10:02:00.000Z',
            content: '本地服务已启动，全量门禁复核已完成并 100% 全绿。'
          })
        ].join('\n') + '\n',
        'utf8'
      )

      const adapter = createAntigravityAdapter(baseDir)
      const { items } = await adapter.listSessions()
      const item = items.find((i) => i.sessionId === 'conv-daemon')!
      const state = await adapter.loadSessionState(item, Date.parse('2026-12-21T10:04:00.000Z'))

      expect(state).not.toBeNull()
      expect(state!.status).toBe('answered')
    })
  })
})
