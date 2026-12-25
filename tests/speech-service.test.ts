import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VoiceInputEvent } from '../src/shared/types'
import { SpeechService } from '../src/main/services/speech-service'

describe('SpeechService', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'speech-service-test-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('rejects cleanly when helper binary is missing or microphone permission is denied', async () => {
    const events: VoiceInputEvent[] = []
    const missing = new SpeechService({
      helperPath: join(tempDir, 'nonexistent-helper'),
      onEvent: (ev) => events.push(ev)
    })
    const res1 = await missing.start('zh-CN')
    expect(res1.ok).toBe(false)
    expect(res1.error).toContain('语音识别辅助程序')

    const fakeHelper = join(tempDir, 'fake-speech.sh')
    writeFileSync(fakeHelper, '#!/bin/sh\nexit 0\n', 'utf8')
    chmodSync(fakeHelper, 0o755)
    const denied = new SpeechService({
      helperPath: fakeHelper,
      onEvent: (ev) => events.push(ev),
      requestMicrophoneAccess: vi.fn(async () => false)
    })
    const res2 = await denied.start('zh-CN')
    expect(res2.ok).toBe(false)
    expect(res2.error).toContain('麦克风权限')
    expect(events).toHaveLength(0)
  })

  it('streams ready, partial, and final transcript on graceful stop via stdin EOF', async () => {
    const fakeHelper = join(tempDir, 'fake-speech-stream.sh')
    writeFileSync(
      fakeHelper,
      [
        '#!/bin/sh',
        'echo "{\\"type\\":\\"ready\\"}"',
        'echo "{\\"type\\":\\"partial\\",\\"text\\":\\"args:$*\\"}"',
        'cat >/dev/null',
        'echo "{\\"type\\":\\"final\\",\\"text\\":\\"你好世界\\"}"'
      ].join('\n') + '\n',
      'utf8'
    )
    chmodSync(fakeHelper, 0o755)

    const events: VoiceInputEvent[] = []
    let resolveReady!: () => void
    let resolveFinal!: () => void
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve
    })
    const finalPromise = new Promise<void>((resolve) => {
      resolveFinal = resolve
    })

    const service = new SpeechService({
      helperPath: fakeHelper,
      onEvent: (ev) => {
        events.push(ev)
        if (ev.type === 'partial') resolveReady()
        if (ev.type === 'final') resolveFinal()
      }
    })

    const started = await service.start('en-US')
    expect(started).toEqual({ ok: true })
    expect(service.isRecording()).toBe(true)

    await readyPromise
    expect(service.stop()).toEqual({ ok: true })
    await finalPromise

    expect(events[0]).toEqual({ type: 'ready' })
    expect(events[1]).toEqual({ type: 'partial', text: 'args:--locale en-US' })
    expect(events[2]).toEqual({ type: 'final', text: '你好世界' })
  })

  it('maps helper permission error codes cleanly and sanitizes invalid locales', async () => {
    const fakeHelper = join(tempDir, 'fake-speech-err.sh')
    writeFileSync(
      fakeHelper,
      [
        '#!/bin/sh',
        'echo "{\\"type\\":\\"partial\\",\\"text\\":\\"$*\\"}"',
        'echo "{\\"type\\":\\"error\\",\\"code\\":\\"SPEECH_DENIED\\"}"',
        'exit 1'
      ].join('\n') + '\n',
      'utf8'
    )
    chmodSync(fakeHelper, 0o755)

    const events: VoiceInputEvent[] = []
    const done = new Promise<void>((resolve) => {
      const service = new SpeechService({
        helperPath: fakeHelper,
        onEvent: (ev) => {
          events.push(ev)
          if (ev.type === 'error') resolve()
        }
      })
      void service.start('bad;locale')
    })

    await done
    expect(events[0]).toEqual({ type: 'partial', text: '--locale zh-CN' })
    expect(events[1].type).toBe('error')
    expect(events[1].error).toContain('语音识别权限')
  })

  it('reports an error when the helper crashes by signal (e.g. SIGKILL) and maps NO_SPEECH cleanly', async () => {
    const abortHelper = join(tempDir, 'fake-speech-abort.sh')
    writeFileSync(abortHelper, '#!/bin/sh\nkill -9 $$\n', 'utf8')
    chmodSync(abortHelper, 0o755)

    const abortEvents: VoiceInputEvent[] = []
    await new Promise<void>((resolve) => {
      const service = new SpeechService({
        helperPath: abortHelper,
        onEvent: (ev) => {
          abortEvents.push(ev)
          if (ev.type === 'error' || ev.type === 'stopped') resolve()
        }
      })
      void service.start('zh-CN')
    })
    expect(abortEvents).toHaveLength(1)
    expect(abortEvents[0].type).toBe('error')
    expect(abortEvents[0].error).toContain('语音识别异常中断')

    const noSpeechHelper = join(tempDir, 'fake-no-speech.sh')
    writeFileSync(
      noSpeechHelper,
      '#!/bin/sh\necho "{\\"type\\":\\"error\\",\\"code\\":\\"NO_SPEECH\\"}"\nexit 1\n',
      'utf8'
    )
    chmodSync(noSpeechHelper, 0o755)

    const noSpeechEvents: VoiceInputEvent[] = []
    await new Promise<void>((resolve) => {
      const service = new SpeechService({
        helperPath: noSpeechHelper,
        onEvent: (ev) => {
          noSpeechEvents.push(ev)
          if (ev.type === 'error') resolve()
        }
      })
      void service.start('zh-CN')
    })
    expect(noSpeechEvents[0]).toEqual({
      type: 'error',
      error: '未检测到语音输入，请靠近麦克风重试'
    })
  })

  it('embeds Info.plist privacy usage descriptions into speech-helper during native build', () => {
    const root = join(import.meta.dirname, '..')
    const script = readFileSync(join(root, 'scripts/build-calendar-helper.sh'), 'utf8')
    expect(script).toContain('__info_plist')
    expect(script).toContain('native/speech-helper/Info.plist')

    const plist = readFileSync(join(root, 'native/speech-helper/Info.plist'), 'utf8')
    expect(plist).toContain('NSMicrophoneUsageDescription')
    expect(plist).toContain('NSSpeechRecognitionUsageDescription')
  })
})
