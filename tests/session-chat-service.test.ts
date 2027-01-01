import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeFakeNodeCli } from './helpers/fake-cli'
import type { SessionChatStreamEvent } from '../src/shared/types'
import { AppCacheDb } from '../src/main/db/app-cache'
import { ChatAttachmentStore } from '../src/main/services/chat-attachment-store'
import { DetachedCliRunner, type DetachedRunMeta } from '../src/main/services/detached-cli-runner'
import { WorkTaskService } from '../src/main/services/work-task-service'
import {
  isAntigravityDesktopOnlySession,
  SessionChatService
} from '../src/main/services/session-chat-service'
import { SettingsStore } from '../src/main/services/settings-store'

describe('SessionChatService', () => {
  let tempDir: string
  let cache: AppCacheDb
  let settingsStore: SettingsStore

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'session-chat-test-'))
    cache = new AppCacheDb(join(tempDir, 'cache.sqlite'))
    settingsStore = new SettingsStore(cache)
  })

  afterEach(() => {
    cache.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('rejects empty messages and read-only tools', () => {
    const events: SessionChatStreamEvent[] = []
    const service = new SessionChatService({
      cache,
      settingsStore,
      onStream: (ev) => events.push(ev)
    })

    expect(
      service.sendMessage({ tool: 'codex', sessionId: 's1', text: '   ' })
    ).toEqual({ ok: false, error: '请输入要发送的消息' })

    const res = service.sendMessage({ tool: 'unknown' as never, sessionId: 's1', text: 'hello' })
    expect(res.ok).toBe(false)
    expect(res.error).toContain('只读')
    expect(events).toHaveLength(0)
  })

  it('streams stdout from official CLI resume command and enforces per-session lock', async () => {
    const fakeCodexPath = writeFakeNodeCli(
      tempDir,
      'fake-codex',
      [
        'const fs = require("node:fs");',
        'const prompt = fs.readFileSync(0, "utf8");',
        'console.log("ARGS:" + process.argv.slice(2).join(" "));',
        'console.log("PROMPT:" + prompt);'
      ].join('\n')
    )
    settingsStore.saveSettings({ agentCommands: { codex: fakeCodexPath } })

    const events: SessionChatStreamEvent[] = []
    let resolveDone!: () => void
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    const service = new SessionChatService({
      cache,
      settingsStore,
      onStream: (ev) => {
        events.push(ev)
        if (ev.done) resolveDone()
      }
    })

    const res = service.sendMessage({
      tool: 'codex',
      sessionId: 'sess-123',
      text: 'continue please'
    })
    expect(res).toEqual({ ok: true })

    // Duplicate send while active is rejected
    const dup = service.sendMessage({
      tool: 'codex',
      sessionId: 'sess-123',
      text: 'second'
    })
    expect(dup.ok).toBe(false)

    await donePromise

    const combined = events
      .filter((e) => e.chunk)
      .map((e) => e.chunk)
      .join('')
    expect(combined).toContain('ARGS:exec resume --skip-git-repo-check sess-123 -')
    expect(combined).toContain('PROMPT:continue please')
    expect(events.at(-1)).toEqual({
      tool: 'codex',
      sessionId: 'sess-123',
      done: true
    })
  })

  it('passes the OpenCode prompt through stdin and does not echo CLI diagnostics', async () => {
    const cli = writeFakeNodeCli(
      tempDir,
      'fixture-opencode',
      [
        'const fs = require("node:fs");',
        'const input = fs.readFileSync(0, "utf8");',
        'if (process.argv.slice(2).length !== 3 || input !== "private prompt") process.exit(6);',
        'process.stderr.write("sensitive fixture\\n", () => process.exit(7));'
      ].join('\n')
    )
    settingsStore.saveSettings({ agentCommands: { opencode: cli } })
    const done = await new Promise<SessionChatStreamEvent>(resolve => {
      const service = new SessionChatService({
        cache, settingsStore, onStream: event => { if (event.done) resolve(event) }
      })
      expect(service.sendMessage({ tool: 'opencode', sessionId: 's1', text: 'private prompt' }).ok).toBe(true)
    })
    expect(done.error).toContain('exit 7')
    expect(done.error).not.toMatch(/private prompt|sensitive fixture|fixture-opencode/)
  })

  it('supports cancelling an in-flight resume process', async () => {
    const slowCliPath = writeFakeNodeCli(tempDir, 'slow-claude', 'setTimeout(() => {}, 10000);')
    settingsStore.saveSettings({ agentCommands: { 'claude-code': slowCliPath } })

    const events: SessionChatStreamEvent[] = []
    let resolveDone!: () => void
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    const service = new SessionChatService({
      cache,
      settingsStore,
      onStream: (ev) => {
        events.push(ev)
        if (ev.done) resolveDone()
      }
    })

    expect(
      service.sendMessage({ tool: 'claude-code', sessionId: 'c1', text: 'hi' })
    ).toEqual({ ok: true })
    expect(service.cancelMessage('claude-code', 'c1')).toEqual({ ok: true })

    await donePromise

    expect(events[0]).toEqual({ tool: 'claude-code', sessionId: 'c1', started: true })
    expect(events.at(-1)?.done).toBe(true)
    expect(events.at(-1)?.error).toContain('已手动停止')
  })

  it('escalates cancelMessage to SIGKILL when a CLI ignores SIGTERM', async () => {
    const stubbornCliPath = writeFakeNodeCli(
      tempDir,
      'stubborn-claude',
      [
        'process.on("SIGTERM", () => {});',
        'process.stdout.write("READY\\n");',
        'setTimeout(() => {}, 20000);'
      ].join('\n')
    )
    settingsStore.saveSettings({ agentCommands: { 'claude-code': stubbornCliPath } })

    const events: SessionChatStreamEvent[] = []
    let resolveReady!: () => void
    let resolveDone!: () => void
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve
    })

    const service = new SessionChatService({
      cache,
      settingsStore,
      onStream: (ev) => {
        events.push(ev)
        if (ev.chunk?.includes('READY')) resolveReady()
        if (ev.done) resolveDone()
      }
    })

    expect(
      service.sendMessage({ tool: 'claude-code', sessionId: 'c-stubborn', text: 'hi' })
    ).toEqual({ ok: true })
    await readyPromise

    expect(service.cancelMessage('claude-code', 'c-stubborn')).toEqual({ ok: true })
    await donePromise

    expect(service.isSending('claude-code', 'c-stubborn')).toBe(false)
    expect(events.at(-1)?.done).toBe(true)
    expect(events.at(-1)?.error).toContain('已手动停止')
  }, 15_000)

  it('streams Antigravity CLI stream-json agent_response deltas via stdin JSON', async () => {
    const fakeAgyPath = writeFakeNodeCli(
      tempDir,
      'fake-agy',
      [
        'process.stdin.resume();',
        'console.log(JSON.stringify({ event: "init", conversation_id: "agy-1" }));',
        'console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "ARGS:" + process.argv.slice(2).join(" ") + " | " } }));',
        'console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "DONE" } }));',
        'console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "FALLBACK" } }));'
      ].join('\n')
    )
    settingsStore.saveSettings({ agentCommands: { agy: fakeAgyPath } })

    const events: SessionChatStreamEvent[] = []
    const done = new Promise<void>((resolve) => {
      const service = new SessionChatService({
        cache,
        settingsStore,
        onStream: (ev) => {
          events.push(ev)
          if (ev.done) resolve()
        }
      })
      // Desktop-only Antigravity refuses CLI resume immediately
      expect(
        service.sendMessage({ tool: 'antigravity', sessionId: 'desk-1', text: 'proceed now' })
      ).toMatchObject({ ok: false })
      expect(
        service.sendMessage({ tool: 'agy', sessionId: 'agy-1', text: 'proceed now' })
      ).toEqual({ ok: true })
    })

    await done
    const combined = events.filter((e) => e.chunk).map((e) => e.chunk).join('')
    expect(combined).toContain('--conversation agy-1 --mode auto --input-format stream-json --output-format stream-json')
    expect(combined).toContain('DONE')
    expect(combined).not.toContain('FALLBACK')
    expect(events.at(-1)).toEqual({ tool: 'agy', sessionId: 'agy-1', done: true })
  })

  it('distinguishes Antigravity Desktop-only conversations from agy CLI conversations', () => {
    const appDir = join(tempDir, 'antigravity')
    const cliDir = join(tempDir, 'antigravity-cli')
    mkdirSync(join(appDir, 'conversations'), { recursive: true })
    mkdirSync(join(cliDir, 'conversations'), { recursive: true })
    writeFileSync(join(appDir, 'conversations', 'desktop-1.db'), '')
    writeFileSync(join(cliDir, 'conversations', 'cli-1.db'), '')
    writeFileSync(join(appDir, 'conversations', 'both-1.db'), '')
    writeFileSync(join(cliDir, 'conversations', 'both-1.db'), '')

    expect(isAntigravityDesktopOnlySession('desktop-1', { appDir, cliDir })).toBe(true)
    expect(isAntigravityDesktopOnlySession('cli-1', { appDir, cliDir })).toBe(false)
    expect(isAntigravityDesktopOnlySession('both-1', { appDir, cliDir })).toBe(false)
    expect(isAntigravityDesktopOnlySession('missing-1', { appDir, cliDir })).toBe(false)
  })

  it('surfaces friendly Antigravity not-found error instead of opaque exit 1', async () => {
    const fakeAgyPath = writeFakeNodeCli(
      tempDir,
      'fake-agy-not-found',
      [
        'process.stdin.resume();',
        'process.stderr.write("error: conversation \\"agy-missing\\" not found\\n");',
        'console.log(JSON.stringify({ event: "result", result: { status: "ERROR", error: "conversation \\"agy-missing\\" not found" } }));',
        'process.exit(1);'
      ].join('\n')
    )
    settingsStore.saveSettings({ agentCommands: { agy: fakeAgyPath } })

    const events: SessionChatStreamEvent[] = []
    const done = new Promise<void>((resolve) => {
      const service = new SessionChatService({
        cache,
        settingsStore,
        onStream: (ev) => {
          events.push(ev)
          if (ev.done) resolve()
        }
      })
      expect(
        service.sendMessage({ tool: 'agy', sessionId: 'agy-missing', text: 'hello' })
      ).toEqual({ ok: true })
    })

    await done
    expect(events.at(-1)?.done).toBe(true)
    expect(events.at(-1)?.error).toContain('未在 AGY CLI 中找到该会话（可能由 AGY Client 创建）')
  })

  it('survives disconnectAll() with DetachedCliRunner and streams remaining output after reattachActiveRuns()', async () => {
    const releaseFile = join(tempDir, 'release-detached-1')
    const fakeAgyPath = writeFakeNodeCli(
      tempDir,
      'fake-agy-detached',
      [
        'const fs = require("node:fs");',
        `const releaseFile = ${JSON.stringify(releaseFile)};`,
        'process.stdin.resume();',
        'process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "第一段" } }) + "\\n");',
        'const deadline = Date.now() + 12000;',
        'const timer = setInterval(() => {',
        '  if (!fs.existsSync(releaseFile) && Date.now() < deadline) return;',
        '  clearInterval(timer);',
        '  process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "第二段" } }) + "\\n");',
        '  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "第一段第二段" } }) + "\\n");',
        '  process.exit(0);',
        '}, 25);'
      ].join('\n')
    )
    settingsStore.saveSettings({ agentCommands: { agy: fakeAgyPath } })
    const runsDir = join(tempDir, 'runs')

    const runner1 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const events1: SessionChatStreamEvent[] = []
    let sawFirstChunk!: () => void
    const firstChunkPromise = new Promise<void>((resolve) => {
      sawFirstChunk = resolve
    })
    const service1 = new SessionChatService({
      cache,
      settingsStore,
      detachedRunner: runner1,
      onStream: (ev) => {
        events1.push(ev)
        if (ev.chunk?.includes('第一段')) sawFirstChunk()
      }
    })
    expect(service1.sendMessage({ tool: 'agy', sessionId: 'agy-det-1', text: '继续' })).toEqual({ ok: true })
    expect(events1[0]).toEqual({ tool: 'agy', sessionId: 'agy-det-1', started: true })
    await firstChunkPromise

    // Disconnect without killing child
    service1.disconnectAll()
    expect(service1.isSending('agy', 'agy-det-1')).toBe(false)

    // Reattach in fresh service instance
    const runner2 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const events2: SessionChatStreamEvent[] = []
    let turnCompletedCode: number | null = null
    let doneResolve!: () => void
    const donePromise = new Promise<void>((resolve) => {
      doneResolve = resolve
    })
    const service2 = new SessionChatService({
      cache,
      settingsStore,
      detachedRunner: runner2,
      onStream: (ev) => {
        events2.push(ev)
        if (ev.done) doneResolve()
      },
      onTurnCompleted: (_tool, _sessionId, outcome) => {
        turnCompletedCode = outcome.exitCode
      }
    })
    expect(service2.reattachActiveRuns()).toBe(1)
    expect(service2.isSending('agy', 'agy-det-1')).toBe(true)
    expect(events2[0]).toEqual({ tool: 'agy', sessionId: 'agy-det-1', started: true })

    // Release the detached worker only after reattach has succeeded
    writeFileSync(releaseFile, 'go', 'utf8')
    await donePromise
    const combined = events2.filter((e) => e.chunk).map((e) => e.chunk).join('')
    expect(combined).toContain('第二段')
    expect(events2.at(-1)).toEqual({ tool: 'agy', sessionId: 'agy-det-1', done: true })
    expect(turnCompletedCode).toBe(0)
  })

  it('stops a detached resume run on explicit cancelMessage() with manual-stop error', async () => {
    const fakeCodexPath = writeFakeNodeCli(
      tempDir,
      'fake-codex-hang',
      'process.stdin.resume();\nprocess.stdout.write("ready\\n");\nsetInterval(() => {}, 1000);\n'
    )
    settingsStore.saveSettings({ agentCommands: { codex: fakeCodexPath } })

    const runner = new DetachedCliRunner({ runsDir: join(tempDir, 'runs-cancel'), nodeExecPath: process.execPath })
    const events: SessionChatStreamEvent[] = []
    let sawReady!: () => void
    const readyPromise = new Promise<void>((resolve) => {
      sawReady = resolve
    })
    let doneResolve!: () => void
    const donePromise = new Promise<void>((resolve) => {
      doneResolve = resolve
    })
    const service = new SessionChatService({
      cache,
      settingsStore,
      detachedRunner: runner,
      onStream: (ev) => {
        events.push(ev)
        if (ev.chunk?.includes('ready')) sawReady()
        if (ev.done) doneResolve()
      }
    })

    expect(service.sendMessage({ tool: 'codex', sessionId: 'codex-stop-1', text: 'go' })).toEqual({ ok: true })
    await readyPromise
    expect(service.cancelMessage('codex', 'codex-stop-1')).toEqual({ ok: true })
    await donePromise
    expect(events.at(-1)).toEqual({
      tool: 'codex',
      sessionId: 'codex-stop-1',
      done: true,
      error: '已手动停止本轮发送'
    })
  })

  it('preserves origin=automation across disconnectAll and reattachActiveRuns (Important #3)', async () => {
    const releaseFile = join(tempDir, 'release-origin-1')
    const fakeAgyPath = writeFakeNodeCli(
      tempDir,
      'fake-agy-origin',
      [
        'import fs from "node:fs"',
        `const releaseFile = ${JSON.stringify(releaseFile)}`,
        'process.stdin.resume()',
        'process.stdin.on("end", () => {',
        '  console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "auto-start" } }))',
        '  const deadline = Date.now() + 12000',
        '  const timer = setInterval(() => {',
        '    if (!fs.existsSync(releaseFile) && Date.now() < deadline) return',
        '    clearInterval(timer)',
        '    console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "auto-done" } }))',
        '    console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "auto-done" } }))',
        '  }, 25)',
        '})'
      ].join('\n'),
      { cjs: false }
    )
    settingsStore.saveSettings({ agentCommands: { agy: fakeAgyPath } })

    const runsDir = join(tempDir, 'runs-origin')
    const runner1 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    let sawFirstChunk!: () => void
    const firstChunkPromise = new Promise<void>((resolve) => {
      sawFirstChunk = resolve
    })
    const service1 = new SessionChatService({
      cache,
      settingsStore,
      detachedRunner: runner1,
      onStream: (ev) => {
        if (ev.chunk?.includes('auto-start')) sawFirstChunk()
      }
    })
    expect(
      service1.sendMessage({
        tool: 'agy',
        sessionId: 'conv-origin-auto-1',
        text: 'fix CI',
        cwd: tempDir,
        origin: 'automation'
      })
    ).toEqual({ ok: true })
    await firstChunkPromise
    service1.disconnectAll()

    const runner2 = new DetachedCliRunner({ runsDir, nodeExecPath: process.execPath })
    const onTurnCompleted = vi.fn()
    const service2 = new SessionChatService({
      cache,
      settingsStore,
      detachedRunner: runner2,
      onStream: () => {},
      onTurnCompleted
    })
    expect(service2.reattachActiveRuns()).toBe(1)
    writeFileSync(releaseFile, 'go', 'utf8')
    await service2.waitForSendDone('agy', 'conv-origin-auto-1', 10_000)

    expect(onTurnCompleted).toHaveBeenCalledTimes(1)
    expect(onTurnCompleted.mock.calls[0][3]).toBe('automation')
  })

  it('passes the bound automation Tag shared directory in extraWritableDirs when resuming a session', async () => {
    const baseDir = tempDir
    const tagSharedRoot = join(baseDir, 'shared')
    const tag = cache.upsertTag({ name: 'Auth Flow' })
    cache.upsertCalendarAutomation('ev-design-1', {
      projectId: null,
      tagId: tag.id,
      agentTool: 'claude-code',
      autoCreateSession: false,
      createWorktree: false
    })
    cache.updateCalendarAutomationRuntime('ev-design-1', {
      status: 'created',
      createdSessionId: 'claude-sess-tag-1'
    })

    const stubSettingsStore = {
      getAgentSettings: () => ({
        agentCommands: { 'claude-code': process.execPath },
        enabledAgents: { 'claude-code': true }
      })
    } as never

    const capturedResumeInputs: Array<{ extraWritableDirs?: string[] }> = []
    const customRegistry = {
      require: () => ({
        buildResumeCommand: (input: { extraWritableDirs?: string[] }) => {
          capturedResumeInputs.push(input)
          return { args: ['-e', 'process.stdout.write("ok")'], stdinPayload: '' }
        }
      })
    } as never

    const service = new SessionChatService({
      cache,
      settingsStore: stubSettingsStore,
      agentRegistry: customRegistry,
      tagSharedBaseDir: tagSharedRoot,
      onStream: () => {}
    })

    const res = service.sendMessage({
      tool: 'claude-code',
      sessionId: 'claude-sess-tag-1',
      text: 'write plan to shared dir',
      cwd: baseDir
    })
    expect(res.ok).toBe(true)
    await service.waitForSendDone('claude-code', 'claude-sess-tag-1', 12_000)

    expect(capturedResumeInputs).toHaveLength(1)
    expect(capturedResumeInputs[0].extraWritableDirs).toEqual([join(tagSharedRoot, tag.id)])
  })

  it('resolves subtask attachedImages, supports image-only sends, grants attachment dir, and protects files from sweepOrphans', async () => {
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
      'base64'
    )
    const attachmentsDir = join(tempDir, 'chat-attachments')
    const attachmentStore = new ChatAttachmentStore(attachmentsDir)
    const saved = attachmentStore.saveFromBuffer(TINY_PNG, { name: 'bug.png', mimeType: 'image/png' })

    const fakeAgyPath = writeFakeNodeCli(
      tempDir,
      'fake-agy-img',
      [
        'const fs = require("node:fs");',
        'const prompt = fs.readFileSync(0, "utf8");',
        'const args = process.argv.slice(2).join(" ");',
        'console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "ARGS:" + args + "|IN:" } }));',
        'console.log(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: prompt } }));',
        'console.log(JSON.stringify({ event: "result", result: { status: "OK" } }));'
      ].join('\n')
    )
    settingsStore.saveSettings({ agentCommands: { agy: fakeAgyPath } })

    const events: SessionChatStreamEvent[] = []
    const service = new SessionChatService({
      cache,
      settingsStore,
      attachmentStore,
      onStream: (ev) => events.push(ev)
    })

    // Missing image storageName fails fast without spawning
    const missing = service.sendMessage({
      tool: 'agy',
      sessionId: 'conv-img-1',
      text: 'inspect',
      attachedImages: [{ ...saved, storageName: 'does-not-exist.png' }]
    })
    expect(missing.ok).toBe(false)
    expect(missing.error).toContain('图片')

    // Image-only send succeeds with fallback prompt, passes attachment dir via --add-dir, and protects file from orphan sweep
    const res = service.sendMessage({
      tool: 'agy',
      sessionId: 'conv-img-1',
      text: '   ',
      attachedImages: [saved]
    })
    expect(res).toEqual({ ok: true })
    await service.waitForSendDone('agy', 'conv-img-1', 12_000)

    const output = events.filter((e) => e.chunk).map((e) => e.chunk).join('')
    expect(output).toContain(`--add-dir ${attachmentsDir}`)
    expect(output).toContain('请查看我附上的图片并回复。')
    expect(output).toContain(saved.storageName)
    expect(cache.isChatAttachmentReferenced(saved.storageName)).toBe(true)
    expect(attachmentStore.sweepOrphans((name) => cache.isChatAttachmentReferenced(name))).toBe(0)
    expect(attachmentStore.resolveImagePath(saved.storageName)).not.toBeNull()
  })

  it('parses Claude Code stream-json deltas cleanly when resuming with attached images (both spawn and detached)', async () => {
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
      'base64'
    )
    const attachmentStore = new ChatAttachmentStore(join(tempDir, 'chat-attachments-cc'))
    const saved = attachmentStore.saveFromBuffer(TINY_PNG, { name: 'ui.png', mimeType: 'image/png' })

    const fakeClaudePath = writeFakeNodeCli(
      tempDir,
      'fake-claude-stream',
      [
        'process.stdin.resume();',
        'process.stdin.on("end", () => {',
        '  console.log(JSON.stringify({ type: "system", subtype: "init" }));',
        '  console.log(JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "Hello " } }));',
        '  console.log(JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "World" } }));',
        '  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Hello World" }] } }));',
        '  console.log(JSON.stringify({ type: "result", result: "Hello World" }));',
        '});'
      ].join('\n')
    )
    settingsStore.saveSettings({ agentCommands: { 'claude-code': fakeClaudePath } })

    const spawnEvents: SessionChatStreamEvent[] = []
    const service = new SessionChatService({
      cache,
      settingsStore,
      attachmentStore,
      onStream: (ev) => spawnEvents.push(ev)
    })
    expect(
      service.sendMessage({
        tool: 'claude-code',
        sessionId: 'cc-img-1',
        text: 'look at this',
        attachedImages: [saved]
      })
    ).toEqual({ ok: true })
    await service.waitForSendDone('claude-code', 'cc-img-1', 12_000)

    const spawnText = spawnEvents.filter((e) => e.chunk).map((e) => e.chunk).join('')
    expect(spawnText).toBe('Hello World')
    expect(spawnEvents.at(-1)).toEqual({ tool: 'claude-code', sessionId: 'cc-img-1', done: true })

    // Detached mode parses the same stream-json cleanly without raw JSON or duplicate text
    const runner = new DetachedCliRunner({
      runsDir: join(tempDir, 'runs-cc'),
      nodeExecPath: process.execPath
    })
    const detachedEvents: SessionChatStreamEvent[] = []
    const detachedService = new SessionChatService({
      cache,
      settingsStore,
      attachmentStore,
      detachedRunner: runner,
      onStream: (ev) => detachedEvents.push(ev)
    })
    expect(
      detachedService.sendMessage({
        tool: 'claude-code',
        sessionId: 'cc-img-2',
        text: 'look again',
        attachedImages: [saved]
      })
    ).toEqual({ ok: true })
    await detachedService.waitForSendDone('claude-code', 'cc-img-2', 12_000)

    const detachedText = detachedEvents.filter((e) => e.chunk).map((e) => e.chunk).join('')
    expect(detachedText).toBe('Hello World')
    expect(detachedEvents.at(-1)).toEqual({ tool: 'claude-code', sessionId: 'cc-img-2', done: true })
  })

  it('forwards attachedImages through WorkTaskService.attachToSubtask including image-only follow-ups', async () => {
    cache.upsertCalendarAutomation('ev-img-1', {
      projectId: null,
      agentTool: 'codex',
      autoCreateSession: false,
      createWorktree: false
    })
    cache.updateCalendarAutomationRuntime('ev-img-1', {
      status: 'created',
      createdSessionId: 'codex-img-sess-1'
    })
    const sendSpy = vi.fn(() => ({ ok: true }))
    const workTask = new WorkTaskService({
      cache,
      sendSessionMessage: sendSpy
    })
    const img = {
      id: 'img-1',
      name: 'shot.png',
      mimeType: 'image/png' as const,
      sizeBytes: 68,
      storageName: 'abc.png'
    }
    const res = await workTask.attachToSubtask('ev-img-1', '', {
      expectedTool: 'codex',
      expectedSessionId: 'codex-img-sess-1',
      attachedImages: [img]
    })
    expect(res.ok).toBe(true)
    expect(sendSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tool: 'codex',
        sessionId: 'codex-img-sess-1',
        attachedImages: [img]
      })
    )
  })

  it('resets resume idle timer on streaming AGY CLI output with no total-duration cap, while killing silent hangs', async () => {
    settingsStore.saveSettings({ agentCommands: { agy: process.execPath } })
    const runner = new DetachedCliRunner({ runsDir: join(tempDir, 'cli-runs-idle') })
    const stop = vi.fn(() => ({ ok: true }))
    let emit!: (line: string) => void
    let finish!: () => void

    // Drive the real watchdog independently of process startup and filesystem polling.
    vi.spyOn(runner, 'startRun').mockImplementation(({ purpose, tool, cwd, sessionId }) => {
      const meta: DetachedRunMeta = {
        runId: String(sessionId), purpose, tool, cwd, sessionId, startedAt: Date.now(),
        runnerPid: 0, childPid: null, lockToken: 'fixture', finishedAt: null, exitCode: null, signal: null
      }
      return {
        runId: meta.runId,
        meta,
        done: new Promise<DetachedRunMeta>((resolve) => {
          finish = () => resolve({ ...meta, finishedAt: Date.now(), exitCode: 0 })
        }),
        onStdoutLine: (listener) => {
          emit = listener
          return () => {}
        },
        onStderrChunk: () => () => {},
        disconnect: () => {},
        stop
      }
    })
    const events: SessionChatStreamEvent[] = []
    const start = (sessionId: string, idleTimeoutMs: number) => {
      const service = new SessionChatService({
        cache, settingsStore, detachedRunner: runner, idleTimeoutMs,
        onStream: (event) => events.push(event)
      })
      expect(service.sendMessage({ tool: 'agy', sessionId, text: 'continue', cwd: tempDir })).toEqual({ ok: true })
      return service
    }

    vi.useFakeTimers()
    try {
      const service = start('agy-active-long', 900)
      for (let i = 1; i <= 6; i++) {
        if (i > 1) vi.advanceTimersByTime(250)
        emit(JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: 'p' + i } }))
      }
      emit(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'done' } }))
      finish()
      await service.waitForSendDone('agy', 'agy-active-long')
      expect(stop).not.toHaveBeenCalled()
      expect(events.map(e => e.chunk).join('')).toBe('p1p2p3p4p5p6')
      expect(events.at(-1)).toEqual({ tool: 'agy', sessionId: 'agy-active-long', done: true })

      start('agy-hang-silent', 350)
      // Detached runs get a one-second minimum watchdog on startup.
      vi.advanceTimersByTime(1_000)
      expect(stop).toHaveBeenCalledTimes(1)
      expect(events.at(-1)).toMatchObject({
        tool: 'agy', sessionId: 'agy-hang-silent', done: true, error: expect.stringContaining('响应超时')
      })
      finish()
      await vi.advanceTimersByTimeAsync(0)
      expect(events.filter(e => e.sessionId === 'agy-hang-silent' && e.done)).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('surfaces a dedicated writer-lock message when Codex thread/resume hits an active writer conflict', async () => {
    const stderrConflict =
      'ERROR codex_core::session::session: failed to initialize thread persistence: thread-store conflict: thread sess-locked-demo already has an active writer\n' +
      'Error: thread/resume: thread/resume failed: thread sess-locked-demo already has an active writer (code -32600)\n'
    const fakeCodexPath = writeFakeNodeCli(
      tempDir,
      'fake-codex-writer-lock',
      [
        `process.stderr.write(${JSON.stringify(stderrConflict)}, () => process.exit(1));`
      ].join('\n')
    )
    settingsStore.saveSettings({ agentCommands: { codex: fakeCodexPath } })

    const directEvents: SessionChatStreamEvent[] = []
    let resolveDirect!: () => void
    const directDone = new Promise<void>((resolve) => { resolveDirect = resolve })
    const directService = new SessionChatService({
      cache,
      settingsStore,
      onStream: (ev) => {
        directEvents.push(ev)
        if (ev.done) resolveDirect()
      }
    })
    expect(
      directService.sendMessage({ tool: 'codex', sessionId: 'sess-locked-demo', text: 'continue' })
    ).toEqual({ ok: true })
    await directDone
    expect(directEvents.at(-1)).toEqual({
      tool: 'codex',
      sessionId: 'sess-locked-demo',
      done: true,
      error: '会话正在 Codex 原客户端打开中，请先关闭原窗口或切换会话'
    })

    // Detached runner path must also translate the same stderr conflict cleanly.
    const emitStderr: Array<(chunk: string) => void> = []
    let resolveMeta!: (meta: DetachedRunMeta) => void
    const detachedRunner = new DetachedCliRunner({ runsDir: join(tempDir, 'detached-lock-runs') })
    vi.spyOn(detachedRunner, 'startRun').mockImplementation((input) => ({
      runId: 'run-lock-1',
      meta: {
        runId: 'run-lock-1',
        purpose: input.purpose,
        tool: input.tool,
        origin: input.origin ?? 'manual_chat',
        eventId: input.eventId ?? null,
        sessionId: input.sessionId ?? null,
        runnerPid: 123,
        childPid: 456,
        cwd: input.cwd,
        startedAt: Date.now(),
        finishedAt: null,
        exitCode: null,
        signal: null,
        lockToken: 'tok-lock-1'
      },
      done: new Promise<DetachedRunMeta>((resolve) => { resolveMeta = resolve }),
      onStdoutLine: () => () => {},
      onStdoutChunk: () => () => {},
      onStderrChunk: (listener) => {
        emitStderr.push(listener)
        return () => {}
      },
      disconnect: () => {},
      stop: () => ({ ok: true })
    }))

    const detachedEvents: SessionChatStreamEvent[] = []
    const detachedService = new SessionChatService({
      cache,
      settingsStore,
      detachedRunner,
      onStream: (ev) => detachedEvents.push(ev)
    })
    expect(
      detachedService.sendMessage({ tool: 'codex', sessionId: 'sess-locked-detached', text: 'continue', cwd: tempDir })
    ).toEqual({ ok: true })
    for (const listener of emitStderr) listener(stderrConflict)
    resolveMeta({
      runId: 'run-lock-1',
      purpose: 'resume',
      tool: 'codex',
      origin: 'manual_chat',
      eventId: null,
      sessionId: 'sess-locked-detached',
      runnerPid: 123,
      childPid: 456,
      cwd: tempDir,
      startedAt: Date.now(),
      finishedAt: Date.now(),
      exitCode: 1,
      signal: null,
      lockToken: 'tok-lock-1'
    })
    await detachedService.waitForSendDone('codex', 'sess-locked-detached')
    expect(detachedEvents.at(-1)).toEqual({
      tool: 'codex',
      sessionId: 'sess-locked-detached',
      done: true,
      error: '会话正在 Codex 原客户端打开中，请先关闭原窗口或切换会话'
    })
  })
})
