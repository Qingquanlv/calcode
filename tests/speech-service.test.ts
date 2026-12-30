import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VoiceInputEvent } from '../src/shared/types'
import { SpeechService, VoiceTranscriptAccumulator } from '../src/main/services/speech-service'

describe('VoiceTranscriptAccumulator', () => {
  it('preserves pre-pause speech across recognizer resets without duplicating normal revisions', () => {
    let clock = 1_000
    const acc = new VoiceTranscriptAccumulator(() => clock)

    // Utterance 1 with mid-sentence phonetic & punctuation revisions (must NOT duplicate)
    expect(acc.ingest('帮我修')).toBe('帮我修')
    clock += 150
    expect(acc.ingest('帮我修复与音问题')).toBe('帮我修复与音问题')
    clock += 200
    expect(acc.ingest('帮我修复语音问题。')).toBe('帮我修复语音问题。')

    // Pause 1.2s, recognizer resets bestTranscription to only the new short utterance
    clock += 1_200
    expect(acc.ingest('然后')).toBe('帮我修复语音问题。然后')
    clock += 200
    expect(acc.ingest('然后再看一下日历')).toBe('帮我修复语音问题。然后再看一下日历')

    // Second pause 1.5s, recognizer resets again to same-length unrelated utterance
    clock += 1_500
    expect(acc.ingest('顺便把颜色调深一点')).toBe('帮我修复语音问题。然后再看一下日历 顺便把颜色调深一点')
  })

  it('avoids duplicating when recognizer self-heals and re-emits the prior utterance', () => {
    let clock = 1_000
    const acc = new VoiceTranscriptAccumulator(() => clock)

    expect(acc.ingest('先看一下今天日历')).toBe('先看一下今天日历')
    clock += 1_000
    // Temporary reset to only the second clause
    expect(acc.ingest('再修语音')).toBe('先看一下今天日历 再修语音')
    clock += 200
    // Recognizer self-heals and sends the full combined string
    expect(acc.ingest('先看一下今天日历，再修语音问题')).toBe('先看一下今天日历，再修语音问题')
  })
})

describe.skipIf(process.platform === 'win32')('SpeechService', () => {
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
        'echo "{\\"type\\":\\"final\\",\\"text\\":\\"args:$* 你好世界\\"}"'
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
    expect(events[2]).toEqual({ type: 'final', text: 'args:--locale en-US 你好世界' })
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

  it('maps NO_SPEECH, DICTATION_DISABLED, detailed RECOGNITION_FAILED, and unexpected signal exits cleanly', async () => {
    const helper = join(tempDir, 'fake-speech-cases.sh')
    writeFileSync(
      helper,
      [
        '#!/bin/sh',
        'case "$2" in',
        '  en-nospeech) echo \'{"type":"error","code":"NO_SPEECH"}\'; exit 1 ;;',
        '  en-dict) echo \'{"type":"error","code":"DICTATION_DISABLED"}\'; exit 1 ;;',
        '  en-detail) echo \'{"type":"error","code":"RECOGNITION_FAILED","detail":"kAFAssistantErrorDomain (1101): asset missing"}\'; exit 1 ;;',
        '  en-sigterm) kill -TERM $$ ;;',
        '  en-sigkill) kill -9 $$ ;;',
        'esac'
      ].join('\n') + '\n',
      'utf8'
    )
    chmodSync(helper, 0o755)

    const runCase = async (locale: string): Promise<VoiceInputEvent[]> => {
      const events: VoiceInputEvent[] = []
      await new Promise<void>((resolve) => {
        const service = new SpeechService({
          helperPath: helper,
          onEvent: (ev) => {
            events.push(ev)
            if (ev.type === 'error' || ev.type === 'stopped' || ev.type === 'final') resolve()
          }
        })
        void service.start(locale)
      })
      return events
    }

    const [noSpeech, dictationOff, detailedFail, sigTerm, sigKill] = await Promise.all([
      runCase('en-nospeech'),
      runCase('en-dict'),
      runCase('en-detail'),
      runCase('en-sigterm'),
      runCase('en-sigkill')
    ])

    expect(noSpeech[0]?.type).toBe('error')
    expect(noSpeech[0]?.error).toContain('未检测到语音')

    expect(dictationOff[0]?.type).toBe('error')
    expect(dictationOff[0]?.error).toContain('系统听写')

    expect(detailedFail[0]?.type).toBe('error')
    expect(detailedFail[0]?.error).toContain('kAFAssistantErrorDomain (1101)')

    expect(sigTerm[0]?.type).toBe('error')
    expect(sigTerm[0]?.error).toContain('SIGTERM')

    expect(sigKill[0]?.type).toBe('error')
    expect(sigKill[0]?.error).toContain('SIGKILL')
  }, 15_000)

  it('accumulates multi-pause transcripts emitted by a resetting speech helper end-to-end', async () => {
    const fakeHelper = join(tempDir, 'fake-speech-pause-reset.sh')
    writeFileSync(
      fakeHelper,
      [
        '#!/bin/sh',
        'echo "{\\"type\\":\\"ready\\"}"',
        'echo "{\\"type\\":\\"partial\\",\\"text\\":\\"先检查一下今天的日历任务\\"}"',
        'echo "{\\"type\\":\\"partial\\",\\"text\\":\\"然后\\"}"',
        'echo "{\\"type\\":\\"partial\\",\\"text\\":\\"然后再修一下语音停顿\\"}"',
        'echo "{\\"type\\":\\"final\\",\\"text\\":\\"然后再修一下语音停顿。\\"}"'
      ].join('\n') + '\n',
      'utf8'
    )
    chmodSync(fakeHelper, 0o755)

    const events: VoiceInputEvent[] = []
    await new Promise<void>((resolve) => {
      const service = new SpeechService({
        helperPath: fakeHelper,
        onEvent: (ev) => {
          events.push(ev)
          if (ev.type === 'final' || ev.type === 'error') resolve()
        }
      })
      void service.start('zh-CN')
    })

    expect(events).toEqual([
      { type: 'ready' },
      { type: 'partial', text: '先检查一下今天的日历任务' },
      { type: 'partial', text: '先检查一下今天的日历任务 然后' },
      { type: 'partial', text: '先检查一下今天的日历任务 然后再修一下语音停顿' },
      { type: 'final', text: '先检查一下今天的日历任务 然后再修一下语音停顿。' }
    ])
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
