import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeFakeNodeCli } from './helpers/fake-cli'
import { AppCacheDb } from '../src/main/db/app-cache'
import { SessionChatService } from '../src/main/services/session-chat-service'
import { SettingsStore } from '../src/main/services/settings-store'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { TaskDeliveryVerifier } from '../src/main/services/task-delivery-verifier'
import { WorkTaskService } from '../src/main/services/work-task-service'
import type { SessionChatStreamEvent } from '../src/shared/types'

const delta = '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"正在分析…"}}'
const failure = '{"event":"result","result":{"status":"ERROR","error":"fixture: connection closed"}}'
const cases = [
  { name: 'ERROR after progress', lines: [delta, failure], exitCode: 1 },
  { name: 'ERROR despite a clean exit', lines: [delta, failure], exitCode: 0 },
  {
    name: 'ERROR without a message',
    lines: [delta, '{"event":"result","result":{"status":"ERROR","error":""}}'],
    exitCode: 0
  },
  { name: 'abnormal exit without a result', lines: [delta], exitCode: 7 },
  { name: 'external termination', lines: [delta], exitCode: null },
  { name: 'ERROR without progress', lines: [failure], exitCode: 1 }
]

describe('AGY chat interruptions', () => {
  let dir: string
  let cache: AppCacheDb
  let settingsStore: SettingsStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'calcode-agy-'))
    cache = new AppCacheDb(':memory:')
    settingsStore = new SettingsStore(cache)
    const cli = writeFakeNodeCli(dir, 'agy', '')
    settingsStore.saveSettings({ agentCommands: { agy: cli } })
  })

  afterEach(() => {
    cache.close()
    rmSync(dir, { recursive: true, force: true })
  })

  function writeCli(lines: string[], exitCode: number | null) {
    // Leave the final JSON line unterminated to exercise the close handler.
    const payload = JSON.stringify(lines.join('\n'))
    const finish = exitCode === null ? "process.kill(process.pid, 'SIGTERM')" : `process.exit(${exitCode})`
    writeFakeNodeCli(
      dir,
      'agy',
      [
        'process.stdin.resume();',
        'process.stdin.on("end", () => {',
        `  process.stdout.write(${payload}, () => { ${finish}; });`,
        '});'
      ].join('\n')
    )
  }

  const mainCases = [
    ...cases,
    { name: 'ERROR beyond the output limit', lines: [delta, ' '.repeat(4 * 1024 * 1024), failure], exitCode: 0 }
  ]

  it.each(mainCases)('keeps $name out of both main chat histories and allows retry', async ({ lines, exitCode }) => {
    writeCli(lines, exitCode)
    const service = new TaskChatService({
      cache, settingsStore, memoryDir: dir,
      getBoard: vi.fn(), getSessionDetail: vi.fn(), searchSessions: vi.fn()
    })
    const prompt = { text: '继续', providerId: 'agent:agy', windowStart: 0, windowEnd: 1000 }
    const { sessionId } = service.getMemoryStatus()
    await expect(service.sendMessage(prompt)).rejects.toThrow(/AGY CLI.*中断/)
    expect(service.getHistory()).toEqual([])
    expect(cache.listChatTranscriptEntries(sessionId)).toEqual([])

    writeCli(['{"event":"result","result":{"status":"SUCCESS","response":"分析完成"}}'], 0)
    await service.sendMessage(prompt)
    expect(service.getHistory().map(m => m.content)).toEqual(['继续', '分析完成'])
  })

  it.each(cases)('reports $name to the resumed session and its subtask', async ({ lines, exitCode }) => {
    writeCli(lines, exitCode)
    const session = { tool: 'agy', sessionId: 'agy-1' } as const
    const workTaskService = new WorkTaskService({ cache })
    const { event } = workTaskService.createScheduledTask({ title: '分析', agentTool: 'agy', launchMode: 'immediate' })
    cache.updateCalendarAutomationRuntime(event.eventId, {
      status: 'created', runState: 'running', createdSessionId: session.sessionId
    })
    const verifier = new TaskDeliveryVerifier({ cache, workTaskService })
    let verification: ReturnType<typeof verifier.verifySubtaskAfterTurn> | undefined
    const events: SessionChatStreamEvent[] = []
    const service = new SessionChatService({
      settingsStore,
      onStream: ev => events.push(ev),
      onTurnCompleted: (_tool, _id, outcome, origin) => {
        verification = verifier.verifySubtaskAfterTurn(event.eventId, outcome, { origin })
      }
    })
    expect(service.sendMessage({ ...session, text: '继续', cwd: dir })).toEqual({ ok: true })
    expect(await service.waitForSendDone(session.tool, session.sessionId)).toBe(true)
    expect(events).toEqual([
      { ...session, started: true },
      ...(lines.includes(delta) ? [{ ...session, chunk: '正在分析…' }] : []),
      { ...session, done: true, error: expect.stringMatching(/AGY CLI.*中断/) }
    ])
    const verified = await verification
    if (process.platform === 'win32' && exitCode === null) {
      // Windows terminates self-signaled processes with a non-zero exit code instead of POSIX signal=SIGTERM.
      expect(verified).toMatchObject({ runState: 'failed' })
      expect(verified?.exitCode).not.toBe(0)
    } else {
      expect(verified).toMatchObject({ exitCode, runState: 'failed' })
    }
  })

  it('invokes AGY main chat without --print and surfaces stderr diagnostic when CLI exits non-zero', async () => {
    // Reject --print when passed with --input-format stream-json (mirrors real agy >= 1.6.4 behavior).
    writeFakeNodeCli(
      dir,
      'agy',
      [
        'for (const arg of process.argv.slice(2)) {',
        '  if (arg === "--print" || arg === "-p") {',
        '    process.stderr.write("Error: --print took next flag as its prompt\\n");',
        '    process.exit(2);',
        '  }',
        '}',
        'process.stdin.resume();',
        'process.stdin.on("end", () => {',
        '  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "主会话回复正常" } }) + "\\n", () => process.exit(0));',
        '});'
      ].join('\n')
    )

    const service = new TaskChatService({
      cache, settingsStore, memoryDir: dir,
      getBoard: vi.fn(), getSessionDetail: vi.fn(), searchSessions: vi.fn()
    })
    const res = await service.sendMessage({
      text: '你好',
      providerId: 'agent:agy',
      model: 'gemini-4-neon',
      effort: 'high',
      windowStart: 0,
      windowEnd: 1000
    })
    expect(res.assistantMessage.content).toBe('主会话回复正常')

    // When AGY exits 2 with a stderr error, surface the diagnostic reason in the thrown error.
    writeFakeNodeCli(
      dir,
      'agy',
      [
        'process.stdin.resume();',
        'process.stdin.on("end", () => {',
        '  process.stderr.write("Error: invalid model selection\\n", () => process.exit(2));',
        '});'
      ].join('\n')
    )
    await expect(
      service.sendMessage({
        text: '再次测试',
        providerId: 'agent:agy',
        windowStart: 0,
        windowEnd: 1000
      })
    ).rejects.toThrow(/AGY CLI 回复已中断（exit 2）：Error: invalid model selection/)
  })
})
