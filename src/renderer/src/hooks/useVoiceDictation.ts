import { useCallback, useEffect, useRef, useState } from 'react'
import { getLocale, t } from '../../../shared/i18n'
import type { VoiceInputEvent } from '../../../shared/types'

export type VoiceDictationState = 'idle' | 'starting' | 'listening'

export function appendVoiceSegment(base: string, spoken: string): string {
  const cleanSpoken = spoken.trim()
  if (!cleanSpoken) return base
  if (!base) return cleanSpoken
  const sep = !/\s$/.test(base) ? ' ' : ''
  return `${base}${sep}${cleanSpoken}`
}

export interface UseVoiceDictationOptions {
  getText: () => string
  setText: (nextText: string) => void
  continuous?: boolean
  onError?: (message: string | null) => void
  onFinalized?: () => void
  onVoiceUpdate?: () => void
}

export function useVoiceDictation({
  getText,
  setText,
  continuous = false,
  onError,
  onFinalized,
  onVoiceUpdate
}: UseVoiceDictationOptions) {
  const [voiceState, setVoiceState] = useState<VoiceDictationState>('idle')
  const voiceBaseTextRef = useRef<string | null>(null)
  const voiceActiveRef = useRef(false)
  const voiceStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const getTextRef = useRef(getText)
  getTextRef.current = getText
  const setTextRef = useRef(setText)
  setTextRef.current = setText
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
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

  const stopVoiceDictation = useCallback(
    (clearBase = false) => {
      if (clearBase) {
        clearVoiceStopTimer()
        voiceBaseTextRef.current = null
      }
      if (voiceActiveRef.current) {
        voiceActiveRef.current = false
        setVoiceState('idle')
        void window.api.stopVoiceInput?.()
      }
    },
    [clearVoiceStopTimer]
  )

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
      if (voiceBaseTextRef.current === null) return
      if (ev.type === 'ready') {
        if (voiceActiveRef.current) setVoiceState('listening')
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
        setVoiceState('idle')
        onFinalizedRef.current?.()
        return
      }
      if (ev.type === 'error') {
        clearVoiceStopTimer()
        voiceActiveRef.current = false
        voiceBaseTextRef.current = null
        setVoiceState('idle')
        if (ev.error) onErrorRef.current?.(ev.error)
        return
      }
      if (ev.type === 'stopped') {
        clearVoiceStopTimer()
        voiceActiveRef.current = false
        voiceBaseTextRef.current = null
        setVoiceState('idle')
      }
    })
    return () => {
      unsubVoice?.()
      clearVoiceStopTimer()
      voiceBaseTextRef.current = null
      if (voiceActiveRef.current) {
        voiceActiveRef.current = false
        void window.api.stopVoiceInput?.()
      }
    }
  }, [clearVoiceStopTimer])

  const toggleVoiceInput = useCallback(async () => {
    if (voiceActiveRef.current || voiceState !== 'idle') {
      voiceActiveRef.current = false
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
      return
    }

    onErrorRef.current?.(null)
    clearVoiceStopTimer()
    voiceBaseTextRef.current = getTextRef.current().trimEnd()
    voiceActiveRef.current = true
    setVoiceState('starting')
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
        setVoiceState('idle')
        onErrorRef.current?.(res?.error || t('无法启动语音输入'))
      }
    } catch {
      if (voiceBaseTextRef.current === null) return
      voiceActiveRef.current = false
      voiceBaseTextRef.current = null
      setVoiceState('idle')
      onErrorRef.current?.(t('无法启动语音输入'))
    }
  }, [clearVoiceStopTimer, continuous, voiceState])

  return {
    voiceState,
    toggleVoiceInput,
    stopVoiceDictation,
    notifyManualTextChange
  }
}
