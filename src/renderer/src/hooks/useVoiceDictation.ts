import { useCallback, useEffect, useRef, useState } from 'react'
import { getLocale, t } from '../../../shared/i18n'
import type { VoiceInputEvent } from '../../../shared/types'

export type VoiceDictationState = 'idle' | 'starting' | 'listening'

const WAVE_BAR_COUNT = 14
const INITIAL_LEVELS = Array.from({ length: WAVE_BAR_COUNT }, () => 0.16)

export function appendVoiceSegment(base: string, spoken: string): string {
  const cleanSpoken = spoken.trim()
  if (!cleanSpoken) return base
  if (!base) return cleanSpoken
  const sep = !/\s$/.test(base) ? ' ' : ''
  return `${base}${sep}${cleanSpoken}`
}

export function formatVoiceElapsed(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds))
  const m = Math.floor(safe / 60)
  const s = String(safe % 60).padStart(2, '0')
  return `${m}:${s}`
}

export interface UseVoiceDictationOptions {
  getText: () => string
  setText: (nextText: string) => void
  continuous?: boolean
  onError?: (message: string | null) => void
  onStart?: () => void
  onReady?: () => void
  onFinalized?: () => void
  onVoiceUpdate?: () => void
}

export function useVoiceDictation({
  getText,
  setText,
  continuous = false,
  onError,
  onStart,
  onReady,
  onFinalized,
  onVoiceUpdate
}: UseVoiceDictationOptions) {
  const [voiceState, setVoiceState] = useState<VoiceDictationState>('idle')
  const [audioLevels, setAudioLevels] = useState<number[]>(INITIAL_LEVELS)
  const [elapsedSec, setElapsedSec] = useState(0)

  const voiceBaseTextRef = useRef<string | null>(null)
  const preVoiceTextRef = useRef<string | null>(null)
  const voiceActiveRef = useRef(false)
  const voiceStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastRmsAtRef = useRef(0)

  const getTextRef = useRef(getText)
  getTextRef.current = getText
  const setTextRef = useRef(setText)
  setTextRef.current = setText
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const onStartRef = useRef(onStart)
  onStartRef.current = onStart
  const onReadyRef = useRef(onReady)
  onReadyRef.current = onReady
  const onFinalizedRef = useRef(onFinalized)
  onFinalizedRef.current = onFinalized
  const onVoiceUpdateRef = useRef(onVoiceUpdate)
  onVoiceUpdateRef.current = onVoiceUpdate

  const clearVoiceStopTimer = useCallback(() => {
    if (voiceStopTimerRef.current) {
      clearTimeout(voiceStopTimerRef.current)
      voiceStopTimerRef.current = null
    }
  }, [])

  const resetVisuals = useCallback(() => {
    setAudioLevels(INITIAL_LEVELS)
    setElapsedSec(0)
  }, [])

  // Elapsed timer & ambient fallback pulse when listening without RMS callbacks
  useEffect(() => {
    if (voiceState === 'idle') {
      resetVisuals()
      return
    }
    const secInterval = setInterval(() => {
      setElapsedSec((prev) => prev + 1)
    }, 1000)

    const waveInterval = setInterval(() => {
      if (voiceState !== 'listening') return
      if (Date.now() - lastRmsAtRef.current < 350) return
      const phase = Date.now() / 220
      setAudioLevels((prev) => {
        const nextLevel = 0.22 + 0.22 * (0.5 + 0.5 * Math.sin(phase))
        return [...prev.slice(1), nextLevel]
      })
    }, 160)

    return () => {
      clearInterval(secInterval)
      clearInterval(waveInterval)
    }
  }, [voiceState, resetVisuals])

  const stopVoiceDictation = useCallback(
    (clearBase = false) => {
      if (clearBase) {
        clearVoiceStopTimer()
        voiceBaseTextRef.current = null
        preVoiceTextRef.current = null
      }
      if (voiceActiveRef.current) {
        voiceActiveRef.current = false
        setVoiceState('idle')
        void window.api.stopVoiceInput?.()
      }
    },
    [clearVoiceStopTimer]
  )

  const cancelVoiceDictation = useCallback(async () => {
    const original = preVoiceTextRef.current
    clearVoiceStopTimer()
    voiceActiveRef.current = false
    voiceBaseTextRef.current = null
    preVoiceTextRef.current = null
    setVoiceState('idle')
    if (original !== null) {
      setTextRef.current(original)
    }
    await window.api.stopVoiceInput?.()
    onFinalizedRef.current?.()
  }, [clearVoiceStopTimer])

  const confirmVoiceDictation = useCallback(async () => {
    if (!voiceActiveRef.current && voiceState === 'idle') return
    voiceActiveRef.current = false
    preVoiceTextRef.current = null
    setVoiceState('idle')
    clearVoiceStopTimer()
    // Keep voiceBaseTextRef alive briefly so the flushed final transcript after stopVoiceInput() is applied.
    voiceStopTimerRef.current = setTimeout(() => {
      voiceStopTimerRef.current = null
      if (!voiceActiveRef.current) {
        voiceBaseTextRef.current = null
      }
    }, 2_500)
    await window.api.stopVoiceInput?.()
    onFinalizedRef.current?.()
  }, [clearVoiceStopTimer, voiceState])

  const notifyManualTextChange = useCallback(
    (nextText: string) => {
      if (voiceBaseTextRef.current === null) return
      if (continuous && voiceActiveRef.current) {
        // Keep continuous listening alive and rebase onto the user's manual edits.
        voiceBaseTextRef.current = nextText
        return
      }
      stopVoiceDictation(true)
    },
    [continuous, stopVoiceDictation]
  )

  useEffect(() => {
    const unsubVoice = window.api.onVoiceInputEvent?.((ev: VoiceInputEvent) => {
      if (ev.type === 'rms') {
        if (!voiceActiveRef.current) return
        const level = typeof ev.level === 'number' && Number.isFinite(ev.level)
          ? Math.max(0.08, Math.min(1, ev.level))
          : 0.2
        lastRmsAtRef.current = Date.now()
        setAudioLevels((prev) => [...prev.slice(1), level])
        return
      }
      if (voiceBaseTextRef.current === null) return
      if (ev.type === 'ready') {
        if (voiceActiveRef.current) {
          setVoiceState('listening')
          onReadyRef.current?.()
        }
        return
      }
      if (ev.type === 'partial') {
        const spoken = (ev.text ?? '').trim()
        if (spoken) {
          setTextRef.current(appendVoiceSegment(voiceBaseTextRef.current, spoken))
          onVoiceUpdateRef.current?.()
        }
        return
      }
      if (ev.type === 'commit') {
        const spoken = (ev.text ?? '').trim()
        if (spoken) {
          const committed = appendVoiceSegment(voiceBaseTextRef.current, spoken)
          voiceBaseTextRef.current = committed
          setTextRef.current(committed)
          onVoiceUpdateRef.current?.()
        }
        return
      }
      if (ev.type === 'final') {
        const spoken = (ev.text ?? '').trim()
        if (spoken) {
          const finalText = appendVoiceSegment(voiceBaseTextRef.current, spoken)
          setTextRef.current(finalText)
          onVoiceUpdateRef.current?.()
        }
        clearVoiceStopTimer()
        voiceActiveRef.current = false
        voiceBaseTextRef.current = null
        preVoiceTextRef.current = null
        setVoiceState('idle')
        onFinalizedRef.current?.()
        return
      }
      if (ev.type === 'error') {
        clearVoiceStopTimer()
        voiceActiveRef.current = false
        voiceBaseTextRef.current = null
        preVoiceTextRef.current = null
        setVoiceState('idle')
        if (ev.error) onErrorRef.current?.(ev.error)
        return
      }
      if (ev.type === 'stopped') {
        clearVoiceStopTimer()
        voiceActiveRef.current = false
        voiceBaseTextRef.current = null
        preVoiceTextRef.current = null
        setVoiceState('idle')
      }
    })
    return () => {
      unsubVoice?.()
      clearVoiceStopTimer()
      voiceBaseTextRef.current = null
      preVoiceTextRef.current = null
      if (voiceActiveRef.current) {
        voiceActiveRef.current = false
        void window.api.stopVoiceInput?.()
      }
    }
  }, [clearVoiceStopTimer])

  const toggleVoiceInput = useCallback(async () => {
    if (voiceActiveRef.current || voiceState !== 'idle') {
      await confirmVoiceDictation()
      return
    }

    onErrorRef.current?.(null)
    clearVoiceStopTimer()
    const currentText = getTextRef.current()
    preVoiceTextRef.current = currentText
    voiceBaseTextRef.current = currentText.trimEnd()
    voiceActiveRef.current = true
    lastRmsAtRef.current = 0
    setElapsedSec(0)
    setAudioLevels(INITIAL_LEVELS)
    setVoiceState('starting')
    onStartRef.current?.()
    const speechLocale = getLocale().startsWith('en') ? 'en-US' : 'zh-CN'
    try {
      const res = await window.api.startVoiceInput?.(
        speechLocale,
        continuous ? { continuous: true } : undefined
      )
      if (voiceBaseTextRef.current === null || !voiceActiveRef.current) {
        if (res?.ok) void window.api.stopVoiceInput?.()
        return
      }
      if (!res?.ok) {
        voiceActiveRef.current = false
        voiceBaseTextRef.current = null
        preVoiceTextRef.current = null
        setVoiceState('idle')
        onErrorRef.current?.(res?.error || t('无法启动语音输入'))
      }
    } catch {
      if (voiceBaseTextRef.current === null) return
      voiceActiveRef.current = false
      voiceBaseTextRef.current = null
      preVoiceTextRef.current = null
      setVoiceState('idle')
      onErrorRef.current?.(t('无法启动语音输入'))
    }
  }, [clearVoiceStopTimer, confirmVoiceDictation, continuous, voiceState])

  return {
    voiceState,
    audioLevels,
    elapsedSec,
    toggleVoiceInput,
    cancelVoiceDictation,
    confirmVoiceDictation,
    stopVoiceDictation,
    notifyManualTextChange
  }
}
