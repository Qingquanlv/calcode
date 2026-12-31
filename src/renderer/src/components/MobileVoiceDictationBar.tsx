import { ArrowUp, Check, Loader2, X } from 'lucide-react'
import { t } from '../../../shared/i18n'
import { formatVoiceElapsed, type VoiceDictationState } from '../hooks/useVoiceDictation'

export interface MobileVoiceDictationBarProps {
  voiceState: Exclude<VoiceDictationState, 'idle'>
  audioLevels: number[]
  elapsedSec: number
  canSend: boolean
  isQueueMode?: boolean
  onCancel: () => void
  onConfirm: () => void
  onSend: () => void
}

/**
 * ChatGPT-style continuous voice dictation control row rendered inside mobile
 * composers while listening: [✕ Cancel] · [● waveform + timer] · [✓ Keep] · [↑ Send].
 */
export function MobileVoiceDictationBar({
  voiceState,
  audioLevels,
  elapsedSec,
  canSend,
  isQueueMode = false,
  onCancel,
  onConfirm,
  onSend
}: MobileVoiceDictationBarProps) {
  return (
    <div
      data-mobile-voice-bar=""
      data-voice-state={voiceState}
      className="mobile-voice-bar mt-2 pt-2 border-t flex items-center justify-between gap-2"
    >
      <button
        type="button"
        data-mobile-voice-cancel=""
        onClick={onCancel}
        aria-label={t('取消语音输入')}
        title={t('取消语音输入')}
        className="mobile-voice-icon-btn w-9 h-9 rounded-full flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
      >
        <X className="w-4 h-4" />
      </button>

      <div
        role="status"
        aria-live="polite"
        className="flex-1 min-w-0 flex items-center justify-center gap-2 select-none"
      >
        {voiceState === 'starting' ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#D92D20]">
            <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            <span>{t('启动语音…')}</span>
          </span>
        ) : (
          <>
            <span className="w-2 h-2 rounded-full bg-[#D92D20] animate-pulse shrink-0" />
            <div className="flex items-center gap-[3px] h-5" aria-hidden="true">
              {audioLevels.map((lvl, idx) => {
                const heightPx = Math.max(4, Math.min(20, Math.round(4 + lvl * 16)))
                return (
                  <span
                    key={idx}
                    className="mobile-voice-wave-bar"
                    style={{ height: `${heightPx}px` }}
                  />
                )
              })}
            </div>
            <span className="text-xs font-mono tabular-nums text-[#D92D20] shrink-0">
              {formatVoiceElapsed(elapsedSec)}
            </span>
          </>
        )}
      </div>

      <div className="flex items-center gap-1.5 shrink-0">
        <button
          type="button"
          data-mobile-voice-confirm=""
          data-voice-state={voiceState}
          onClick={onConfirm}
          aria-label={t('停止语音输入')}
          title={t('完成语音输入并保留文字')}
          className="mobile-voice-icon-btn mobile-voice-confirm-btn w-9 h-9 rounded-full flex items-center justify-center shrink-0 cursor-pointer touch-manipulation"
        >
          <Check className="w-4 h-4" />
        </button>

        <button
          type="button"
          disabled={!canSend}
          onClick={onSend}
          aria-label={isQueueMode ? t('加入排队') : t('发送消息')}
          className="w-9 h-9 rounded-full bg-[#1F2329] hover:bg-[#3370FF] disabled:bg-[#D0D3D8] text-white flex items-center justify-center transition-colors shrink-0 cursor-pointer touch-manipulation"
        >
          <ArrowUp className="w-4 h-4" />
        </button>
      </div>
    </div>
  )
}
