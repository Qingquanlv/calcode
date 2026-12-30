import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { t } from '../../shared/i18n'
import type { VoiceInputEvent } from '../../shared/types'
import { killChildProcessTree } from './cli-runtime'

const MAX_RECORDING_MS = 120_000
const STOP_KILL_FALLBACK_MS = 1_500
const LOCALE_PATTERN = /^[a-z]{2,3}(?:-[a-z0-9]{2,8}){0,2}$/i

export interface SpeechServiceDeps {
  helperPath: string
  onEvent: (event: VoiceInputEvent) => void
  requestMicrophoneAccess?: () => Promise<boolean>
  now?: () => number
  platform?: NodeJS.Platform
}

const FULL_WIDTH_PUNCTUATION = new Set(['。', '！', '？', '，', '、', '；', '：'])

function joinTranscriptSegments(leftRaw: string, rightRaw: string): string {
  const left = leftRaw.trim()
  const right = rightRaw.trim()
  if (!left) return right
  if (!right) return left
  const lastChar = left[left.length - 1]
  if (lastChar && FULL_WIDTH_PUNCTUATION.has(lastChar)) {
    return `${left}${right}`
  }
  return `${left} ${right}`
}

function normalizeForCompare(text: string): string[] {
  return [...text.toLowerCase()].filter((ch) => /[\p{L}\p{N}]/u.test(ch))
}

function hasPrefixChars(full: string[], prefix: string[]): boolean {
  if (prefix.length === 0 || full.length < prefix.length) return false
  for (let i = 0; i < prefix.length; i += 1) {
    if (full[i] !== prefix[i]) return false
  }
  return true
}

function commonPrefixCount(a: string[], b: string[]): number {
  const limit = Math.min(a.length, b.length)
  let count = 0
  while (count < limit && a[count] === b[count]) count += 1
  return count
}

function diceCharSimilarity(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const counts = new Map<string, number>()
  for (const ch of a) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let shared = 0
  for (const ch of b) {
    const remaining = counts.get(ch) ?? 0
    if (remaining > 0) {
      shared += 1
      counts.set(ch, remaining - 1)
    }
  }
  return (2 * shared) / (a.length + b.length)
}

/**
 * Defense-in-depth accumulator that protects against SFSpeechRecognizer
 * resetting `bestTranscription` to only the new utterance after a pause.
 */
export class VoiceTranscriptAccumulator {
  private committedText = ''
  private activeText = ''
  private lastUpdateAtMs: number | null = null
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  ingest(rawText: string): string {
    const text = rawText.trim()
    if (!text) return this.currentText()

    const nowMs = this.now()
    const newNorm = normalizeForCompare(text)

    if (this.committedText) {
      const committedNorm = normalizeForCompare(this.committedText)
      if (hasPrefixChars(newNorm, committedNorm) && newNorm.length >= committedNorm.length) {
        this.committedText = ''
        this.activeText = text
        this.lastUpdateAtMs = nowMs
        return this.currentText()
      }
    }

    if (!this.activeText) {
      this.activeText = text
      this.lastUpdateAtMs = nowMs
      return this.currentText()
    }

    const prevNorm = normalizeForCompare(this.activeText)
    const isExtension = hasPrefixChars(newNorm, prevNorm)
    const commonPrefix = commonPrefixCount(prevNorm, newNorm)
    const minLen = Math.min(prevNorm.length, newNorm.length)
    const prefixRatio = minLen > 0 ? commonPrefix / minLen : 0
    const similarity = diceCharSimilarity(prevNorm, newNorm)
    const elapsedMs = this.lastUpdateAtMs !== null ? nowMs - this.lastUpdateAtMs : 0

    const sharpDropReset = prevNorm.length >= 4 && newNorm.length * 2 <= prevNorm.length && prefixRatio < 0.5
    const pauseDivergenceReset =
      elapsedMs >= 700 &&
      prevNorm.length >= 2 &&
      !isExtension &&
      prefixRatio < 0.4 &&
      similarity < 0.5

    if (sharpDropReset || pauseDivergenceReset) {
      this.committedText = joinTranscriptSegments(this.committedText, this.activeText)
    }

    this.activeText = text
    this.lastUpdateAtMs = nowMs
    return this.currentText()
  }

  currentText(): string {
    return joinTranscriptSegments(this.committedText, this.activeText)
  }
}

function mapSpeechError(code: unknown, detail?: unknown): string {
  const cleanDetail =
    typeof detail === 'string'
      ? detail.replace(/\s+/g, ' ').trim().slice(0, 160)
      : ''
  switch (code) {
    case 'MIC_DENIED':
      return t('未获得麦克风权限，请在「系统设置 → 隐私与安全性 → 麦克风」允许 CalCode')
    case 'SPEECH_DENIED':
      return t('未获得语音识别权限，请在「系统设置 → 隐私与安全性 → 语音识别」允许 CalCode')
    case 'DICTATION_DISABLED':
      return t('系统听写未开启或离线语音包不可用，请在「系统设置 → 键盘 → 听写」中开启')
    case 'NO_SPEECH':
      return t('未检测到语音输入，请靠近麦克风重试')
    case 'UNAVAILABLE':
      return t('当前系统语音识别暂不可用，请检查网络连接或系统听写设置')
    case 'AUDIO_FAILED':
      return t('无法打开麦克风录音，请检查音频输入设备')
    default:
      return cleanDetail
        ? t('语音识别异常中断：{0}', cleanDetail)
        : t('语音识别异常中断，请重试')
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

    const platform = this.deps.platform ?? process.platform
    if (!existsSync(this.deps.helperPath)) {
      return {
        ok: false,
        error:
          platform === 'win32'
            ? t('当前系统暂不支持原生语音输入，可使用 Windows 快捷键 Win+H 进行系统听写')
            : platform !== 'darwin'
              ? t('当前系统暂不支持原生语音输入')
              : t('未找到语音识别辅助程序，请重新构建应用')
      }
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
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true
      })
    } catch {
      return { ok: false, error: t('无法启动语音识别程序') }
    }

    this.activeChild = child
    this.stopping = false
    let stdoutBuf = ''
    let stderrBuf = ''
    let receivedTerminal = false
    const accumulator = new VoiceTranscriptAccumulator(this.deps.now)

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
          detail?: unknown
        }
        if (parsed.type === 'ready') {
          this.deps.onEvent({ type: 'ready' })
          return
        }
        if (parsed.type === 'partial' && typeof parsed.text === 'string') {
          const merged = accumulator.ingest(parsed.text)
          if (merged) {
            this.deps.onEvent({ type: 'partial', text: merged })
          }
          return
        }
        if (parsed.type === 'final') {
          receivedTerminal = true
          const merged = typeof parsed.text === 'string'
            ? accumulator.ingest(parsed.text)
            : accumulator.currentText()
          this.deps.onEvent({
            type: 'final',
            text: merged
          })
          return
        }
        if (parsed.type === 'error') {
          receivedTerminal = true
          if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
            console.warn(`[calcode] speech-helper error (${String(parsed.code ?? 'UNKNOWN')}): ${parsed.detail.trim()}`)
          }
          this.deps.onEvent({ type: 'error', error: mapSpeechError(parsed.code, parsed.detail) })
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

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderrBuf.length < 1024) {
        stderrBuf += chunk.slice(0, 1024 - stderrBuf.length)
      }
    })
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
        const abnormalExit = !wasStopping && ((code !== null && code !== 0) || Boolean(signal))
        if (abnormalExit) {
          const stderrDetail = stderrBuf.replace(/\s+/g, ' ').trim()
          const detail = signal
            ? (stderrDetail ? `${signal}: ${stderrDetail}` : signal)
            : stderrDetail || undefined
          if (detail) {
            console.warn(`[calcode] speech-helper exited abnormally (code=${String(code)}, signal=${String(signal)}): ${detail}`)
          }
          this.deps.onEvent({ type: 'error', error: mapSpeechError('RECOGNITION_FAILED', detail) })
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
        killChildProcessTree(child, 'SIGTERM')
        const hardKill = setTimeout(() => {
          if (child.exitCode === null && !child.killed) killChildProcessTree(child, 'SIGKILL')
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
    killChildProcessTree(child, 'SIGTERM')
    const hardKill = setTimeout(() => {
      if (child.exitCode === null && !child.killed) killChildProcessTree(child, 'SIGKILL')
    }, 1_000)
    hardKill.unref?.()
  }
}
