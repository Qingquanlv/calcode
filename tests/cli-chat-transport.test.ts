import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  buildCliChatCommand,
  callCliChatCompletion,
  formatCliChatPrompt,
  parseCalCodeToolCallsFromText,
  parseCliStdout,
  type CliChatImageInput
} from '../src/main/services/cli-chat-transport'

const spawnMock = vi.hoisted(() => vi.fn())
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock
}))
import { SettingsStore, type SafeStorageAdapter } from '../src/main/services/settings-store'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { MANUAL_CHAT_TOOLS } from '../src/main/services/calcode-tools'
import { parseAgentProviderId, toAgentProviderId } from '../src/shared/agents'

const mockSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
  decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/, '')
}

describe('CLI Chat Transport (BYOS Local Agents in Main Chat)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true })
    }
  })

  it('builds session-isolated non-polluting commands for all 5 local CLI agents', () => {
    const codex = buildCliChatCommand('codex', 'gpt-5.4', 'hello')
    expect(codex.args).toEqual([
      'exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only', '--json', '-m', 'gpt-5.4', '-'
    ])
    expect(codex.stdinPayload).toBe('hello')

    const claude = buildCliChatCommand('claude-code', 'sonnet', 'hello')
    expect(claude.args).toEqual([
      '-p', '--no-session-persistence', '--tools', '', '--disable-slash-commands', '--output-format', 'text', '--model', 'sonnet'
    ])

    const agy = buildCliChatCommand('agy', 'gemini-4-neon-high', 'hello')
    expect(agy.args).not.toContain('--print')
    expect(agy.args).not.toContain('-p')
    expect(agy.args).toContain('--disable-slash-commands')
    expect(agy.args).toContain('--input-format')
    expect(agy.args).toContain('--mode')
    expect(agy.args).toContain('plan')
    expect(agy.args).toContain('gemini-4-neon-high')
    expect(JSON.parse(agy.stdinPayload)).toEqual({ event: 'user', message: { content: 'hello' } })

    const opencode = buildCliChatCommand('opencode', 'provider/model', 'hello')
    expect(opencode.args).toEqual(['run', '--archived', '--format', 'json', '-m', 'provider/model'])

    const dsh = buildCliChatCommand('deepseek-harness', 'default', 'hello')
    expect(dsh.args).toEqual(['--profile', 'headless', '--json', '-'])
  })

  it('parses Codex, Antigravity, OpenCode, Claude Code, and DSH stdout accurately', () => {
    const codexOut = [
      '{"type":"thread.started","thread_id":"t-1"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"最终答案","phase":"final_answer"}}',
      '{"type":"turn.completed","usage":{"input_tokens":1234,"output_tokens":10}}'
    ].join('\n')
    expect(parseCliStdout('codex', codexOut)).toEqual({
      text: '最终答案',
      promptTokens: 1234,
      errorText: undefined
    })

    const agyOut = [
      '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"你好，"}}',
      '{"event":"step_update","step_update":{"step_type":"agent_response","text_delta":"世界"}}',
      '{"event":"result","result":{"status":"OK"}}'
    ].join('\n')
    expect(parseCliStdout('agy', agyOut).text).toBe('你好，世界')

    const ocOut = [
      '{"type":"step_start","sessionID":"ses_1","part":{"type":"step-start","sessionID":"ses_1"}}',
      '{"type":"text","sessionID":"ses_1","part":{"type":"text","sessionID":"ses_1","text":"OpenCode 回复"}}'
    ].join('\n')
    expect(parseCliStdout('opencode', ocOut).text).toBe('OpenCode 回复')

    expect(parseCliStdout('claude-code', '  Claude 回复  ').text).toBe('Claude 回复')
  })

  it('parses valid <calcode_tool_calls> blocks and rejects unknown tools', () => {
    const allowed = new Set(['list_tasks', 'get_dashboard_metrics'])
    const raw = `<calcode_tool_calls>\n[{"name":"list_tasks","arguments":{"status":"answering"}},{"name":"shell_exec","arguments":{}}]\n</calcode_tool_calls>`
    const calls = parseCalCodeToolCallsFromText(raw, allowed, 0)
    expect(calls).toHaveLength(1)
    expect(calls?.[0]).toMatchObject({
      type: 'function',
      function: { name: 'list_tasks', arguments: '{"status":"answering"}' }
    })

    expect(parseCalCodeToolCallsFromText('普通回复，无工具调用', allowed, 0)).toBeNull()
    expect(parseCalCodeToolCallsFromText('<calcode_tool_calls>not-json</calcode_tool_calls>', allowed, 0)).toBeNull()
    // Quoted tags embedded inside normal prose must not hijack parsing
    expect(
      parseCalCodeToolCallsFromText(
        '说明：协议示例为 <calcode_tool_calls>[{"name":"list_tasks","arguments":{}}]</calcode_tool_calls> 仅作文档展示。',
        allowed,
        0
      )
    ).toBeNull()
  })

  it('persists agent:<tool> provider selection in SettingsStore with zero API keys configured', () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-cli-settings-'))
    tempDirs.push(dir)
    const cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    try {
      const store = new SettingsStore(cache, mockSafeStorage)
      const saved = store.saveSettings({
        activeLlmProviderId: toAgentProviderId('codex'),
        activeLlmModel: 'gpt-5.4'
      })
      expect(parseAgentProviderId(saved.activeLlmProviderId)).toBe('codex')
      expect(saved.activeLlmProviderId).toBe('agent:codex')
      expect(saved.activeLlmModel).toBe('gpt-5.4')
      expect(saved.hasApiKey).toBe(false)

      // Disabling Codex clears the agent selection gracefully
      const disabled = store.saveSettings({
        enabledAgents: { ...saved.enabledAgents!, codex: false }
      })
      expect(disabled.activeLlmProviderId).toBeUndefined()
    } finally {
      cache.close()
    }
  })

  it('runs a full Main Chat tool-calling turn through a local CLI agent without any API key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-cli-chat-'))
    tempDirs.push(dir)
    const cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    try {
      const settingsStore = new SettingsStore(cache, mockSafeStorage)
      settingsStore.saveSettings({
        activeLlmProviderId: 'agent:codex',
        activeLlmModel: 'gpt-5.4'
      })

      const cliChatCompletionFn = vi
        .fn()
        .mockResolvedValueOnce({
          usage: { prompt_tokens: 500 },
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'cli-call-0-0',
                    type: 'function',
                    function: { name: 'list_tasks', arguments: '{}' }
                  }
                ]
              }
            }
          ]
        })
        .mockResolvedValueOnce({
          usage: { prompt_tokens: 720 },
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: '当前有 1 项任务正在回答中。'
              }
            }
          ]
        })

      const service = new TaskChatService({
        cache,
        settingsStore,
        memoryDir: join(dir, 'memory'),
        getBoard: async () => ({
          rows: [
            {
              rowId: 'r1',
              taskKey: 't1',
              projectName: 'CalCode',
              taskTitle: '测试 CLI 主会话',
              plannedBlocks: [],
              tool: 'codex',
              sessionId: 's1',
              sessionTitle: '测试 CLI 主会话',
              bindingSource: 'manual',
              status: 'answering',
              startedAt: 1000,
              endedAt: null,
              turns: []
            }
          ],
          warnings: [],
          lastSyncedAt: 2000
        }),
        getSessionDetail: async () => ({ state: null, summary: null }),
        searchSessions: async () => [],
        cliChatCompletionFn
      })

      const res = await service.sendMessage({
        text: '看看当前有什么任务',
        providerId: 'agent:codex',
        model: 'gpt-5.4',
        windowStart: 0,
        windowEnd: 10_000
      })

      expect(cliChatCompletionFn).toHaveBeenCalledTimes(2)
      expect(cliChatCompletionFn.mock.calls[0][0]).toMatchObject({
        tool: 'codex',
        model: 'gpt-5.4',
        toolChoice: 'auto'
      })
      expect(res.assistantMessage.model).toBe('Codex · gpt-5.4')
      expect(res.assistantMessage.content).toBe('当前有 1 项任务正在回答中。')
      expect(res.assistantMessage.toolTrace).toEqual([
        expect.objectContaining({ name: 'list_tasks', ok: true })
      ])

      const promptSample = formatCliChatPrompt({
        messages: [{ role: 'user', content: 'hi' }],
        tools: MANUAL_CHAT_TOOLS,
        toolChoice: 'auto'
      })
      expect(promptSample).toContain('<calcode_tool_calls>')
      expect(promptSample).toContain('list_tasks')
    } finally {
      cache.close()
    }
  })

  it('inserts -i <path> before - for codex and appends -f <path> for opencode when images are attached', () => {
    const images: CliChatImageInput[] = [
      { path: '/tmp/a.png', name: 'a.png', mimeType: 'image/png' },
      { path: '/tmp/b.webp', name: 'b.webp', mimeType: 'image/webp' }
    ]

    const codex = buildCliChatCommand('codex', 'gpt-5.4', 'inspect images', images)
    expect(codex.args).toEqual([
      'exec',
      '--ephemeral',
      '--skip-git-repo-check',
      '-s',
      'read-only',
      '--json',
      '-m',
      'gpt-5.4',
      '-i',
      '/tmp/a.png',
      '-i',
      '/tmp/b.webp',
      '-'
    ])
    expect(codex.stdinPayload).toBe('inspect images')

    const opencode = buildCliChatCommand('opencode', 'provider/model', 'inspect images', images)
    expect(opencode.args).toEqual([
      'run',
      '--archived',
      '--format',
      'json',
      '-m',
      'provider/model',
      '-f',
      '/tmp/a.png',
      '-f',
      '/tmp/b.webp'
    ])
    expect(opencode.stdinPayload).toBe('inspect images')
  })

  it('uses stream-json multimodal envelope for claude-code with images and preserves text mode without images', () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-cli-img-'))
    tempDirs.push(dir)
    const imgPath = join(dir, 'sample.png')
    const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    writeFileSync(imgPath, imgBytes)

    const withImages = buildCliChatCommand('claude-code', 'sonnet', 'describe this', [
      { path: imgPath, name: 'sample.png', mimeType: 'image/png' },
      { path: '/unused/inline.jpg', name: 'inline.jpg', mimeType: 'image/jpeg', base64: 'QUJD' }
    ])
    expect(withImages.args).toEqual([
      '-p',
      '--no-session-persistence',
      '--tools',
      '',
      '--disable-slash-commands',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'sonnet'
    ])
    expect(withImages.stdinPayload.endsWith('\n')).toBe(true)
    expect(withImages.stdinPayload.trim().split('\n')).toHaveLength(1)
    expect(JSON.parse(withImages.stdinPayload)).toEqual({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: imgBytes.toString('base64')
            }
          },
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/jpeg',
              data: 'QUJD'
            }
          }
        ]
      }
    })

    const withoutImages = buildCliChatCommand('claude-code', 'sonnet', 'plain turn', [])
    expect(withoutImages.args).toEqual([
      '-p',
      '--no-session-persistence',
      '--tools',
      '',
      '--disable-slash-commands',
      '--output-format',
      'text',
      '--model',
      'sonnet'
    ])
    expect(withoutImages.stdinPayload).toBe('plain turn')
  })

  it('parses claude-code stream-json assistant, content_block_delta, result, is_error, and plain text', () => {
    const assistantStream = [
      '{"type":"system","subtype":"init","session_id":"s1"}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"看到一张"},{"type":"text","text":"截图。"}]}}',
      '{"type":"result","subtype":"success","is_error":false,"result":"看到一张截图。"}'
    ].join('\n')
    expect(parseCliStdout('claude-code', assistantStream)).toEqual({
      text: '看到一张截图。',
      promptTokens: undefined,
      errorText: undefined
    })

    const deltaStream = [
      '{"type":"content_block_delta","delta":{"type":"text_delta","text":"第一段"}}',
      '{"type":"content_block_delta","delta":{"type":"text_delta","text":"第二段"}}'
    ].join('\n')
    expect(parseCliStdout('claude-code', deltaStream).text).toBe('第一段第二段')

    const resultFallback = [
      '{"type":"system","subtype":"init"}',
      '{"type":"result","subtype":"success","is_error":false,"result":"仅来自 result 的文本"}'
    ].join('\n')
    expect(parseCliStdout('claude-code', resultFallback).text).toBe('仅来自 result 的文本')

    const errorStream = [
      '{"type":"system","subtype":"init"}',
      '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"401 authentication_failed"}'
    ].join('\n')
    expect(parseCliStdout('claude-code', errorStream)).toEqual({
      text: '',
      promptTokens: undefined,
      errorText: '401 authentication_failed'
    })

    expect(parseCliStdout('claude-code', '  普通文本回复  ').text).toBe('普通文本回复')
    expect(parseCliStdout('claude-code', '{"answer":42}').text).toBe('{"answer":42}')
  })

  it('keeps valid CLI args for agy and deepseek-harness and extracts text cleanly in formatCliChatPrompt', () => {
    const images: CliChatImageInput[] = [
      { path: '/tmp/a.png', name: 'a.png', mimeType: 'image/png' }
    ]
    const agy = buildCliChatCommand('agy', 'gemini-4-neon-high', 'hello', images)
    expect(agy.args).toEqual([
      '--disable-slash-commands',
      '--mode',
      'plan',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--model',
      'gemini-4-neon-high'
    ])
    expect(JSON.parse(agy.stdinPayload)).toEqual({ event: 'user', message: { content: 'hello' } })

    const dsh = buildCliChatCommand('deepseek-harness', 'default', 'hello', images)
    expect(dsh.args).toEqual(['--profile', 'headless', '--json', '-'])
    expect(dsh.stdinPayload).toBe('hello')

    const prompt = formatCliChatPrompt({
      messages: [
        { role: 'system', content: [{ type: 'text', text: '系统提示' }] },
        { role: 'system', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: '看看图' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } }
          ]
        },
        { role: 'assistant', content: [{ type: 'text', text: '好的，我看到了' }] },
        { role: 'tool', _toolName: 'list_tasks', tool_call_id: 'c1', content: [{ type: 'text', text: '{"ok":true}' }] }
      ],
      tools: [],
      toolChoice: 'none'
    })
    expect(prompt).toContain('系统提示')
    expect(prompt).toContain('看看图')
    expect(prompt).toContain('好的，我看到了')
    expect(prompt).toContain('{"ok":true}')
    expect(prompt).not.toContain('[object Object]')
    expect(prompt).not.toContain('data:image/png;base64')
    expect(prompt.match(/<system_instructions>/g)).toHaveLength(1)
  })

  it('streams claude-code stream-json deltas without duplicating assistant text after content_block_delta', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-cli-stream-'))
    tempDirs.push(dir)
    const cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    const imgPath = join(dir, 'snap.png')
    writeFileSync(imgPath, Buffer.from('png'))
    try {
      const settingsStore = new SettingsStore(cache, mockSafeStorage)
      settingsStore.saveSettings({
        agentCommands: { 'claude-code': process.execPath }
      })

      const streamLines = [
        '{"type":"system","subtype":"init"}',
        '{"type":"content_block_delta","delta":{"type":"text_delta","text":"你"}}',
        '{"type":"content_block_delta","delta":{"type":"text_delta","text":"好"}}',
        '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"你好"}]}}',
        '{"type":"result","subtype":"success","is_error":false,"result":"你好"}'
      ].join('\n') + '\n'

      let capturedArgs: string[] = []
      let capturedStdin = ''
      spawnMock.mockImplementationOnce((_cmd: string, args: string[]) => {
        capturedArgs = args
        const stdin = new PassThrough()
        stdin.on('data', (chunk: Buffer) => {
          capturedStdin += chunk.toString('utf8')
        })
        const stdout = Readable.from([Buffer.from(streamLines)], { objectMode: false })
        const stderr = Readable.from([], { objectMode: false })
        const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr })
        void Promise.all([finished(stdout), finished(stderr)]).then(() => child.emit('close', 0, null))
        return child
      })

      let streamed = ''
      const res = await callCliChatCompletion({
        tool: 'claude-code',
        model: 'sonnet',
        settingsStore,
        messages: [{ role: 'user', content: [{ type: 'text', text: '看图说话' }] }],
        tools: [],
        toolChoice: 'none',
        round: 0,
        signal: new AbortController().signal,
        images: [{ path: imgPath, name: 'snap.png', mimeType: 'image/png' }],
        onTextDelta: (delta) => {
          streamed += delta
        }
      })

      expect(capturedArgs).toContain('--input-format')
      expect(capturedArgs).toContain('--output-format')
      expect(capturedArgs).toContain('stream-json')
      expect(capturedArgs).toContain('--verbose')
      expect(JSON.parse(capturedStdin).message.content[1]).toEqual({
        type: 'image',
        source: {
          type: 'base64',
          media_type: 'image/png',
          data: Buffer.from('png').toString('base64')
        }
      })
      expect(streamed).toBe('你好')
      expect(res.choices?.[0]?.message?.content).toBe('你好')
    } finally {
      cache.close()
    }
  })

  it('preserves plain-text claude-code replies containing quoted JSON event lines', async () => {
    const quotedReply = [
      '示例 JSON 事件如下：',
      '{"type":"user","id":1}',
      '{"type":"result","result":"ok"}',
      '以上仅作文档说明。'
    ].join('\n')

    expect(parseCliStdout('claude-code', quotedReply)).toEqual({ text: quotedReply })
    expect(
      parseCliStdout('claude-code', '{"type":"user","id":1}', { claudeStreamJson: false })
    ).toEqual({ text: '{"type":"user","id":1}' })

    const dir = mkdtempSync(join(tmpdir(), 'calcode-cli-plain-json-'))
    tempDirs.push(dir)
    const cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    try {
      const settingsStore = new SettingsStore(cache, mockSafeStorage)
      settingsStore.saveSettings({
        agentCommands: { 'claude-code': process.execPath }
      })

      spawnMock.mockImplementationOnce(() => {
        const stdin = new PassThrough()
        const stdout = Readable.from([Buffer.from(quotedReply)], { objectMode: false })
        const stderr = Readable.from([], { objectMode: false })
        const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr })
        void Promise.all([finished(stdout), finished(stderr)]).then(() => child.emit('close', 0, null))
        return child
      })

      const res = await callCliChatCompletion({
        tool: 'claude-code',
        model: 'sonnet',
        settingsStore,
        messages: [{ role: 'user', content: '给个 JSON 示例' }],
        tools: [],
        toolChoice: 'none',
        round: 0,
        signal: new AbortController().signal
      })

      expect(res.choices?.[0]?.message?.content).toBe(quotedReply)
    } finally {
      cache.close()
    }
  })

  it('surfaces claude-code stream-json result.is_error even when assistant text is also present', async () => {
    const authErrorStream = [
      '{"type":"system","subtype":"init"}',
      '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Failed to authenticate"}]}}',
      '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"401 authentication_failed"}'
    ].join('\n')

    expect(parseCliStdout('claude-code', authErrorStream, { claudeStreamJson: true })).toEqual({
      text: '',
      promptTokens: undefined,
      errorText: '401 authentication_failed'
    })

    const dir = mkdtempSync(join(tmpdir(), 'calcode-cli-auth-err-'))
    tempDirs.push(dir)
    const cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    const imgPath = join(dir, 'snap.png')
    writeFileSync(imgPath, Buffer.from('png'))
    try {
      const settingsStore = new SettingsStore(cache, mockSafeStorage)
      settingsStore.saveSettings({
        agentCommands: { 'claude-code': process.execPath }
      })

      spawnMock.mockImplementationOnce(() => {
        const stdin = new PassThrough()
        const stdout = Readable.from([Buffer.from(`${authErrorStream}\n`)], { objectMode: false })
        const stderr = Readable.from([], { objectMode: false })
        const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr })
        void Promise.all([finished(stdout), finished(stderr)]).then(() => child.emit('close', 0, null))
        return child
      })

      await expect(
        callCliChatCompletion({
          tool: 'claude-code',
          model: 'sonnet',
          settingsStore,
          messages: [{ role: 'user', content: '看图' }],
          tools: [],
          toolChoice: 'none',
          round: 0,
          signal: new AbortController().signal,
          images: [{ path: imgPath, name: 'snap.png', mimeType: 'image/png' }]
        })
      ).rejects.toThrow(/claude auth login/)
    } finally {
      cache.close()
    }
  })

  it('wraps missing claude-code image read errors without leaking filesystem paths and skips disk reads when base64 is pre-encoded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-cli-missing-img-'))
    tempDirs.push(dir)
    const missingPath = join(dir, 'vanished-secret-name.png')
    const expectedError = '附带的图片文件已丢失或无效，请移除后重试'

    // Direct buildCliChatCommand call (including empty base64 fallback) hides raw ENOENT paths.
    for (const img of [
      { path: missingPath, name: 'vanished.png', mimeType: 'image/png' as const },
      { path: missingPath, name: 'vanished.png', mimeType: 'image/png' as const, base64: '' }
    ]) {
      let thrown: unknown
      try {
        buildCliChatCommand('claude-code', 'sonnet', 'describe', [img])
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(Error)
      expect((thrown as Error).message).toBe(expectedError)
      expect((thrown as Error).message).not.toContain(missingPath)
    }

    const cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    try {
      const settingsStore = new SettingsStore(cache, mockSafeStorage)
      settingsStore.saveSettings({
        agentCommands: { 'claude-code': process.execPath }
      })

      spawnMock.mockClear()
      let callErr: unknown
      try {
        await callCliChatCompletion({
          tool: 'claude-code',
          model: 'sonnet',
          settingsStore,
          messages: [{ role: 'user', content: '看图' }],
          tools: [],
          toolChoice: 'none',
          round: 0,
          signal: new AbortController().signal,
          images: [{ path: missingPath, name: 'vanished.png', mimeType: 'image/png', base64: '' }]
        })
      } catch (err) {
        callErr = err
      }
      expect(callErr).toBeInstanceOf(Error)
      expect((callErr as Error).message).toBe(expectedError)
      expect((callErr as Error).message).not.toContain(missingPath)
      expect(spawnMock).not.toHaveBeenCalled()

      // When base64 is already present, callCliChatCompletion succeeds even if path does not exist.
      spawnMock.mockImplementationOnce(() => {
        const stdin = new PassThrough()
        const stdout = Readable.from(
          [Buffer.from('{"type":"result","subtype":"success","is_error":false,"result":"已收到"}\n')],
          { objectMode: false }
        )
        const stderr = Readable.from([], { objectMode: false })
        const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr })
        void Promise.all([finished(stdout), finished(stderr)]).then(() => child.emit('close', 0, null))
        return child
      })
      const res = await callCliChatCompletion({
        tool: 'claude-code',
        model: 'sonnet',
        settingsStore,
        messages: [{ role: 'user', content: '看图' }],
        tools: [],
        toolChoice: 'none',
        round: 0,
        signal: new AbortController().signal,
        images: [{ path: missingPath, name: 'inline.png', mimeType: 'image/png', base64: 'QUJD' }]
      })
      expect(res.choices?.[0]?.message?.content).toBe('已收到')
    } finally {
      cache.close()
    }
  })

  it('passes reasoning effort flags for codex, claude-code, and agy chat commands and persists activeLlmEffort in SettingsStore', async () => {
    const codexHigh = buildCliChatCommand('codex', 'gpt-6.3-astra', 'check effort', undefined, undefined, 'high')
    expect(codexHigh.args).toContain('-c')
    expect(codexHigh.args).toContain('model_reasoning_effort=high')

    const codexDefault = buildCliChatCommand('codex', 'gpt-6.3-astra', 'check default', undefined, undefined, 'default')
    expect(codexDefault.args).not.toContain('-c')

    const claudeMax = buildCliChatCommand('claude-code', 'sonnet', 'check effort', undefined, undefined, 'max')
    expect(claudeMax.args).toEqual(expect.arrayContaining(['--model', 'sonnet', '--effort', 'max']))

    const agyNeonXhigh = buildCliChatCommand('agy', 'gemini-4-neon', 'check effort', undefined, undefined, 'xhigh')
    expect(agyNeonXhigh.args).toEqual(expect.arrayContaining(['--model', 'gemini-4-neon', '--effort', 'xhigh']))

    // gemini-4-carbon caps effort at high, clamping xhigh -> high
    const agyCarbonClamped = buildCliChatCommand('agy', 'gemini-4-carbon', 'check clamp', undefined, undefined, 'xhigh')
    expect(agyCarbonClamped.args).toEqual(expect.arrayContaining(['--model', 'gemini-4-carbon', '--effort', 'high']))

    const dir = mkdtempSync(join(tmpdir(), 'calcode-cli-effort-'))
    tempDirs.push(dir)
    const cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    try {
      const settingsStore = new SettingsStore(cache, mockSafeStorage)
      const saved = settingsStore.saveSettings({
        activeLlmProviderId: 'agent:codex',
        activeLlmModel: 'gpt-6.3-astra',
        activeLlmEffort: 'xhigh'
      })
      expect(saved.activeLlmEffort).toBe('xhigh')
      expect(settingsStore.getSettings().activeLlmEffort).toBe('xhigh')

      const cliChatCompletionFn = vi.fn().mockResolvedValue({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'done' } }]
      })
      const service = new TaskChatService({
        cache,
        settingsStore,
        memoryDir: join(dir, 'memory'),
        getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
        getSessionDetail: async () => ({ state: null, summary: null }),
        searchSessions: async () => [],
        cliChatCompletionFn
      })

      // Uses persisted activeLlmEffort when input.effort is omitted
      await service.sendMessage({
        text: '测试持久化 effort',
        providerId: 'agent:codex',
        model: 'gpt-6.3-astra',
        windowStart: 0,
        windowEnd: 1000
      })
      expect(cliChatCompletionFn.mock.calls[0][0]).toMatchObject({
        tool: 'codex',
        model: 'gpt-6.3-astra',
        effort: 'xhigh'
      })

      // Explicit input.effort overrides persisted setting, and 'default' omits effort
      await service.sendMessage({
        text: '测试显式 effort',
        providerId: 'agent:codex',
        model: 'gpt-6.3-astra',
        effort: 'low',
        windowStart: 0,
        windowEnd: 1000
      })
      expect(cliChatCompletionFn.mock.calls[1][0]).toMatchObject({ effort: 'low' })

      await service.sendMessage({
        text: '测试 default effort',
        providerId: 'agent:codex',
        model: 'gpt-6.3-astra',
        effort: 'default',
        windowStart: 0,
        windowEnd: 1000
      })
      expect(cliChatCompletionFn.mock.calls[2][0].effort).toBeUndefined()
    } finally {
      cache.close()
    }
  })

  it('surfaces sanitized AGY stderr diagnostics on non-zero exit while ignoring benign warning lines', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-cli-agy-stderr-'))
    tempDirs.push(dir)
    const cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    try {
      const settingsStore = new SettingsStore(cache, mockSafeStorage)
      settingsStore.saveSettings({
        agentCommands: { agy: process.execPath }
      })

      const fakeToken = 'sk-' + '0'.repeat(24)
      spawnMock.mockImplementationOnce(() => {
        const stdin = new PassThrough()
        const stdout = Readable.from([], { objectMode: false })
        const stderr = Readable.from(
          [
            Buffer.from(
              'warning: --mode plan has no effect while slash command expansion is disabled.\n' +
              `Error: unknown flag --bad-flag (token=${fakeToken})\n`
            )
          ],
          { objectMode: false }
        )
        const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr })
        void Promise.all([finished(stdout), finished(stderr)]).then(() => child.emit('close', 2, null))
        return child
      })

      let thrown: unknown
      try {
        await callCliChatCompletion({
          tool: 'agy',
          model: 'gemini-4-neon',
          settingsStore,
          messages: [{ role: 'user', content: 'hi' }],
          tools: [],
          toolChoice: 'none',
          round: 0,
          signal: new AbortController().signal
        })
      } catch (err) {
        thrown = err
      }
      expect(thrown).toBeInstanceOf(Error)
      const msg = (thrown as Error).message
      expect(msg).toContain('AGY CLI 回复已中断（exit 2）')
      expect(msg).toContain('Error: unknown flag --bad-flag')
      expect(msg).not.toContain('warning: --mode plan')
      expect(msg).not.toContain(fakeToken)
    } finally {
      cache.close()
    }
  })

  it('uses activity-reset idle timeout for main-chat CLI turns so active AGY streams never time out early', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-cli-idle-'))
    tempDirs.push(dir)
    const cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    try {
      const settingsStore = new SettingsStore(cache, mockSafeStorage)
      settingsStore.saveSettings({ agentCommands: { agy: process.execPath } })

      // 1. Active output every 80ms for ~400ms exceeds timeoutMs=200 but succeeds because each chunk resets idle timer
      spawnMock.mockImplementationOnce(() => {
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const child = Object.assign(new EventEmitter(), {
          stdin,
          stdout,
          stderr,
          kill: vi.fn(() => {
            stdout.end()
            stderr.end()
            child.emit('close', null, 'SIGTERM')
            return true
          })
        })
        let i = 0
        const iv = setInterval(() => {
          i++
          stdout.write(
            `${JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: `chunk-${i}-ok ` } })}\n`
          )
          if (i >= 5) {
            clearInterval(iv)
            stdout.write(
              `${JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'chunk-1-ok chunk-2-ok chunk-3-ok chunk-4-ok chunk-5-ok ' } })}\n`
            )
            stdout.end()
            stderr.end()
            child.emit('close', 0, null)
          }
        }, 80)
        return child
      })

      const deltas: string[] = []
      const res = await callCliChatCompletion({
        tool: 'agy',
        model: 'default',
        settingsStore,
        messages: [{ role: 'user', content: 'long stream' }],
        tools: [],
        toolChoice: 'none',
        round: 0,
        signal: new AbortController().signal,
        timeoutMs: 200,
        onTextDelta: (d) => {
          deltas.push(d)
        }
      })
      expect(deltas.join('')).toBe('chunk-1-ok chunk-2-ok chunk-3-ok chunk-4-ok chunk-5-ok ')
      expect(res.choices?.[0]?.message?.content).toBe('chunk-1-ok chunk-2-ok chunk-3-ok chunk-4-ok chunk-5-ok')

      // 2. Silent hang still times out after timeoutMs
      spawnMock.mockImplementationOnce(() => {
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        const stderr = new PassThrough()
        const child = Object.assign(new EventEmitter(), {
          stdin,
          stdout,
          stderr,
          kill: vi.fn(() => {
            stdout.end()
            stderr.end()
            child.emit('close', null, 'SIGTERM')
            return true
          })
        })
        return child
      })

      await expect(
        callCliChatCompletion({
          tool: 'agy',
          model: 'default',
          settingsStore,
          messages: [{ role: 'user', content: 'hang' }],
          tools: [],
          toolChoice: 'none',
          round: 0,
          signal: new AbortController().signal,
          timeoutMs: 120
        })
      ).rejects.toThrow(/响应超时/)
    } finally {
      cache.close()
    }
  })
})
