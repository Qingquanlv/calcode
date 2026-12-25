import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { t } from '../../shared/i18n'
import type { VoiceInputEvent } from '../../shared/types'

const MAX_RECORDING_MS = 120_000
const STOP_KILL_FALLBACK_MS = 1_500
const LOCALE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i

export interface SpeechServiceDeps {
  helperPath: string
  onEvent: (event: VoiceInputEvent) => void
  requestMicrophoneAccess?: () => Promise<boolean>
}

function mapSpeechError(code: unknown): string {
  switch (code) {
    case 'MIC_DENIED':
      return t('未获得麦克风权限，请在「系统设置 → 隐私与安全性 → 麦克风」允许 CalCode')
    case 'SPEECH_DENIED':
      return t('未获得语音识别权限，请在「系统设置 → 隐私与安全性 → 语音识别」允许 CalCode')
    case 'UNAVAILABLE':
      return t('当前系统语音识别暂不可用，请检查网络连接或系统听写设置')
    case 'AUDIO_FAILED':
      return t('无法打开麦克风录音，请检查音频输入设备')
    case 'NO_SPEECH':
      return t('未检测到语音输入，请靠近麦克风重试')
    default:
      return t('语音识别异常中断，请重试')
  }
}

export class SpeechService {
  private readonly deps: SpeechServiceDeps
  private activeChild: ChildProcess | null = null
  private stopping = false
  private startSeq = 0
  private autoStopTimer: ReturnType<typeof setTimeout> | null = null
  private killTimer: ReturnType<typeof setTimeout> | null = null

  constructor(deps: SpeechServiceDeps) {
    this.deps = deps
  }

  isRecording(): boolean {
    return this.activeChild !== null
  }

  async start(locale?: string): Promise<{ ok: boolean; error?: string }> {
    const seq = ++this.startSeq
    if (this.activeChild) {
      this.stopAll(true)
    }

    if (!existsSync(this.deps.helperPath)) {
      return { ok: false, error: t('未找到语音识别辅助程序，请重新构建应用') }
    }

    if (this.deps.requestMicrophoneAccess) {
      try {
        const granted = await this.deps.requestMicrophoneAccess()
        if (seq !== this.startSeq) {
          return { ok: false }
        }
        if (!granted) {
          return { ok: false, error: mapSpeechError('MIC_DENIED') }
        }
      } catch {
        if (seq !== this.startSeq) {
          return { ok: false }
        }
        return { ok: false, error: mapSpeechError('MIC_DENIED') }
      }
    }

    if (seq !== this.startSeq) {
      return { ok: false }
    }

    const cleanLocale =
      typeof locale === 'string' && LOCALE_PATTERN.test(locale.trim())
        ? locale.trim()
        : 'zh-CN'

    let child: ChildProcess
    try {
      child = spawn(this.deps.helperPath, ['--locale', cleanLocale], {
        stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch {
      return { ok: false, error: t('无法启动语音识别程序') }
    }

    this.activeChild = child
    this.stopping = false
    let stdoutBuf = ''
    let receivedTerminal = false

    const clearTimers = () => {
      if (this.autoStopTimer) {
        clearTimeout(this.autoStopTimer)
        this.autoStopTimer = null
      }
      if (this.killTimer) {
        clearTimeout(this.killTimer)
        this.killTimer = null
      }
    }

    const handleLine = (rawLine: string) => {
      const trimmed = rawLine.trim()
      if (!trimmed.startsWith('{')) return
      try {
        const parsed = JSON.parse(trimmed) as {
          type?: unknown
          text?: unknown
          code?: unknown
        }
        if (parsed.type === 'ready') {
          this.deps.onEvent({ type: 'ready' })
          return
        }
        if (parsed.type === 'partial' && typeof parsed.text === 'string') {
          this.deps.onEvent({ type: 'partial', text: parsed.text })
          return
        }
        if (parsed.type === 'final') {
          receivedTerminal = true
          this.deps.onEvent({
            type: 'final',
            text: typeof parsed.text === 'string' ? parsed.text : ''
          })
          return
        }
        if (parsed.type === 'error') {
          receivedTerminal = true
          this.deps.onEvent({ type: 'error', error: mapSpeechError(parsed.code) })
        }
      } catch {
        // Ignore malformed NDJSON lines
      }
    }

    this.autoStopTimer = setTimeout(() => {
      if (this.activeChild === child) {
        this.stop()
      }
    }, MAX_RECORDING_MS)

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (this.activeChild !== child) return
      stdoutBuf += chunk
      let idx = stdoutBuf.indexOf('\n')
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx)
        stdoutBuf = stdoutBuf.slice(idx + 1)
        handleLine(line)
        idx = stdoutBuf.indexOf('\n')
      }
    })

    child.stderr?.resume()
    child.stdin?.on('error', () => {
      // Ignore EPIPE when helper exits early
    })

    child.on('error', () => {
      if (this.activeChild !== child) return
      clearTimers()
      this.activeChild = null
      this.stopping = false
      if (!receivedTerminal) {
        receivedTerminal = true
        this.deps.onEvent({ type: 'error', error: t('无法启动语音识别程序') })
      }
    })

    child.on('close', (code, signal) => {
      if (this.activeChild !== child) return
      clearTimers()
      this.activeChild = null
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf)
        stdoutBuf = ''
      }
      const wasStopping = this.stopping
      this.stopping = false
      if (!receivedTerminal) {
        if (!wasStopping && ((code !== null && code !== 0) || signal !== null)) {
          this.deps.onEvent({ type: 'error', error: mapSpeechError('RECOGNITION_FAILED') })
        } else {
          this.deps.onEvent({ type: 'stopped' })
        }
      }
    })

    return { ok: true }
  }

  stop(): { ok: boolean } {
    this.startSeq++
    const child = this.activeChild
    if (!child) return { ok: true }
    if (this.stopping) return { ok: true }
    this.stopping = true

    try {
      child.stdin?.end()
    } catch {
      // Ignore
    }

    if (this.killTimer) clearTimeout(this.killTimer)
    this.killTimer = setTimeout(() => {
      if (this.activeChild === child) {
        try {
          child.kill('SIGTERM')
        } catch {
          // Ignore
        }
        const hardKill = setTimeout(() => {
          try {
            if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
          } catch {
            // Ignore
          }
        }, 1_000)
        hardKill.unref?.()
      }
    }, STOP_KILL_FALLBACK_MS)
    this.killTimer.unref?.()

    return { ok: true }
  }

  stopAll(notifyStopped = false): void {
    this.startSeq++
    if (this.autoStopTimer) {
      clearTimeout(this.autoStopTimer)
      this.autoStopTimer = null
    }
    if (this.killTimer) {
      clearTimeout(this.killTimer)
      this.killTimer = null
    }
    const child = this.activeChild
    this.activeChild = null
    this.stopping = false
    if (!child) return
    if (notifyStopped) {
      this.deps.onEvent({ type: 'stopped' })
    }
    try {
      child.kill('SIGTERM')
      const hardKill = setTimeout(() => {
        try {
          if (child.exitCode === null && !child.killed) child.kill('SIGKILL')
        } catch {
          // Ignore
        }
      }, 1_000)
      hardKill.unref?.()
    } catch {
      // Ignore
    }
  }
}
