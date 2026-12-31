import { getLanguagePreference, subscribeLanguage, t } from '../../../shared/i18n'
import { isMacPlatform, isWindowsPlatform } from '../../../shared/platform'
import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref
} from 'react'
import { ArrowUp, ImageOff, ImagePlus, Loader2, Mic, Plus, Square, X } from 'lucide-react'
import type { TaskChatImageAttachment, ToolType } from '../../../shared/types'
import { useVoiceDictation } from '../hooks/useVoiceDictation'
import { MobileVoiceDictationBar } from './MobileVoiceDictationBar'
import { isRemoteRendererMode } from './useTaskChatImages'
import {
  formatImageSize,
  isImageFileCandidate,
  isSafeDataUrl,
  MAX_STAGED_IMAGES
} from './TaskChatComposer'

function isPathOnlyCliTool(tool: ToolType | null): boolean {
  return tool === 'agy' || tool === 'antigravity' || tool === 'deepseek-harness'
}

export interface SessionDetailComposerHandle {
  getDraftText: () => string
  editDraft: (text: string) => void
  clearDraft: () => void
  stopVoiceDictation: (clearBase?: boolean) => void
  focus: () => void
}

export interface SessionDetailComposerProps {
  ref?: Ref<SessionDetailComposerHandle>
  visible: boolean
  tool: ToolType | null
  draftKey: string
  drafts: Map<string, string>
  cliLabel: string
  agyDesktopSession: boolean
  supportsDirectChat: boolean
  canStopSession: boolean
  cancelling: boolean
  isExternalAnswering: boolean
  stagedImages: TaskChatImageAttachment[]
  chatError: string | null
  chatNotice: string | null
  retryPrompt: string | null
  onSend: () => void | Promise<void>
  onEnqueue: () => void
  onCancel: () => void | Promise<void>
  onPickImages: () => void
  onIngestFiles: (files: File[], initialHadNonImageFiles?: boolean) => void
  onReadClipboardImages: (hadNonImageFiles: boolean) => Promise<boolean>
  onRemoveStagedImage: (storageName: string) => void
  onOpenImage: (image: TaskChatImageAttachment) => void
  onError: (message: string | null) => void
  onDismissError: () => void
  onDismissNotice: () => void
  getPreviousUserPrompt: () => string | null
}

export const SessionDetailComposer = memo(function SessionDetailComposer({
  ref,
  visible,
  tool,
  draftKey,
  drafts,
  cliLabel,
  agyDesktopSession,
  supportsDirectChat,
  canStopSession,
  cancelling,
  isExternalAnswering,
  stagedImages,
  chatError,
  chatNotice,
  retryPrompt,
  onSend,
  onEnqueue,
  onCancel,
  onPickImages,
  onIngestFiles,
  onReadClipboardImages,
  onRemoveStagedImage,
  onOpenImage,
  onError,
  onDismissError,
  onDismissNotice,
  getPreviousUserPrompt
}: SessionDetailComposerProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const [chatInput, setChatInput] = useState(() => drafts.get(draftKey) ?? '')
  const inputRef = useRef(chatInput)
  inputRef.current = chatInput
  const draftKeyRef = useRef(draftKey)
  draftKeyRef.current = draftKey
  const draftsRef = useRef(drafts)
  draftsRef.current = drafts
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const [isDraggingOver, setIsDraggingOver] = useState(false)
  const dragDepthRef = useRef(0)
  const mobileInputMode = isRemoteRendererMode()

  useEffect(() => {
    const stored = drafts.get(draftKey) ?? ''
    if (stored !== inputRef.current) {
      inputRef.current = stored
      setChatInput(stored)
    }
  }, [draftKey, drafts])

  const syncDraft = useCallback((next: string) => {
    inputRef.current = next
    if (next) draftsRef.current.set(draftKeyRef.current, next)
    else draftsRef.current.delete(draftKeyRef.current)
    setChatInput(next)
  }, [])

  const ensureVoiceTextareaFocus = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    if (typeof document === 'undefined' || document.activeElement !== el) {
      el.focus({ preventScroll: true })
      const end = el.value.length
      el.setSelectionRange?.(end, end)
    }
    el.scrollTop = el.scrollHeight
  }, [])

  const {
    voiceState,
    audioLevels,
    elapsedSec,
    toggleVoiceInput,
    cancelVoiceDictation,
    confirmVoiceDictation,
    stopVoiceDictation,
    notifyManualTextChange
  } = useVoiceDictation({
    getText: () => inputRef.current,
    setText: syncDraft,
    continuous: mobileInputMode,
    onError: (msg) => onErrorRef.current(msg),
    onStart: ensureVoiceTextareaFocus,
    onReady: ensureVoiceTextareaFocus,
    onFinalized: () => textareaRef.current?.focus({ preventScroll: true }),
    onVoiceUpdate: () => {
      const el = textareaRef.current
      if (el) el.scrollTop = el.scrollHeight
    }
  })

  const focus = useCallback(() => {
    textareaRef.current?.focus({ preventScroll: true })
  }, [])

  const editDraft = useCallback(
    (text: string) => {
      stopVoiceDictation(true)
      syncDraft(text)
      textareaRef.current?.focus({ preventScroll: true })
    },
    [stopVoiceDictation, syncDraft]
  )

  const clearDraft = useCallback(() => {
    stopVoiceDictation(true)
    syncDraft('')
    textareaRef.current?.focus({ preventScroll: true })
  }, [stopVoiceDictation, syncDraft])

  useEffect(() => {
    if (!visible) {
      stopVoiceDictation(true)
    }
  }, [visible, stopVoiceDictation])

  useEffect(() => {
    stopVoiceDictation(true)
  }, [draftKey, stopVoiceDictation])

  useImperativeHandle(
    ref,
    () => ({
      getDraftText: () => inputRef.current,
      editDraft,
      clearDraft,
      stopVoiceDictation,
      focus
    }),
    [clearDraft, editDraft, focus, stopVoiceDictation]
  )

  const handleComposerPaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const cd = e.clipboardData
    if (!cd) return
    const itemImageFiles: File[] = []
    let hadNonImageFiles = false
    for (const item of Array.from(cd.items ?? [])) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (!file) continue
      if (isImageFileCandidate(file) || item.type.startsWith('image/')) {
        itemImageFiles.push(file)
      } else {
        hadNonImageFiles = true
      }
    }
    const imageFiles =
      itemImageFiles.length > 0
        ? itemImageFiles
        : Array.from(cd.files ?? []).filter((file) => {
            if (isImageFileCandidate(file)) return true
            hadNonImageFiles = true
            return false
          })

    if (imageFiles.length > 0) {
      e.preventDefault()
      onIngestFiles(imageFiles, hadNonImageFiles)
      return
    }

    if (Array.from(cd.types ?? []).includes('Files')) {
      const plainText = cd.getData('text/plain')
      const selStart = e.currentTarget.selectionStart ?? inputRef.current.length
      const selEnd = e.currentTarget.selectionEnd ?? inputRef.current.length
      e.preventDefault()
      const restorePlainText = () => {
        if (!plainText) return
        const current = inputRef.current
        const start = Math.min(selStart, current.length)
        const end = Math.min(selEnd, current.length)
        const nextText = `${current.slice(0, start)}${plainText}${current.slice(end)}`
        syncDraft(nextText)
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            const el = textareaRef.current
            if (!el) return
            const caret = start + plainText.length
            el.focus({ preventScroll: true })
            el.setSelectionRange(caret, caret)
          })
        }
      }
      void onReadClipboardImages(hadNonImageFiles).then(
        (handled) => {
          if (!handled) restorePlainText()
        },
        () => {
          restorePlainText()
        }
      )
    }
  }

  const handleComposerDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
    e.preventDefault()
    dragDepthRef.current += 1
    setIsDraggingOver(true)
  }

  const handleComposerDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!isDraggingOver) setIsDraggingOver(true)
  }

  const handleComposerDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDraggingOver(false)
  }

  const handleComposerDrop = (e: React.DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0
    setIsDraggingOver(false)
    const files = Array.from(e.dataTransfer?.files ?? [])
    if (files.length === 0) return
    e.preventDefault()
    onIngestFiles(files)
  }

  const isBusy = canStopSession || isExternalAnswering
  const hasDraftContent = chatInput.trim().length > 0 || stagedImages.length > 0
  const submitPrimary = useCallback(() => {
    if (voiceState !== 'idle') stopVoiceDictation(true)
    if (isBusy) onEnqueue()
    else void onSend()
  }, [isBusy, onEnqueue, onSend, stopVoiceDictation, voiceState])

  return (
    <div className="space-y-2">
      {chatError && (
        <div className="px-2.5 py-1.5 rounded-md bg-[#FEF3F2] border border-[#FECDCA] text-[11px] text-[#B42318] flex items-center justify-between gap-2">
          <span role="alert" className="break-words">{chatError}</span>
          {retryPrompt && (
            <button
              type="button"
              className="shrink-0 text-[#245BDB] hover:underline cursor-pointer"
              onClick={() => {
                const current = inputRef.current
                syncDraft(current ? `${current}\n${retryPrompt}` : retryPrompt)
                textareaRef.current?.focus()
                onDismissError()
              }}
            >
              {chatInput ? t('追加原提问') : t('重新编辑')}
            </button>
          )}
          <button
            type="button"
            onClick={onDismissError}
            aria-label={t('关闭错误提示')}
            className="text-[#B42318]/70 hover:text-[#B42318] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {chatNotice && (
        <div className="px-2.5 py-1.5 rounded-md bg-[#F0F4FF] border border-[#C9DCFF] text-[11px] text-[#245BDB] flex items-center justify-between gap-2">
          <span role="status" className="break-words">{chatNotice}</span>
          <button
            type="button"
            onClick={onDismissNotice}
            aria-label={t('关闭提示')}
            className="text-[#245BDB]/70 hover:text-[#245BDB] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {agyDesktopSession && (
        <div
          role="status"
          className="rounded-lg border border-[#E5E7EB] bg-[#FAFBFD] px-3 py-2.5 text-xs text-[#646A73]"
        >
          {t('该会话由 AGY Client 创建，请点击顶部「打开桌面端」继续对话')}
        </div>
      )}

      {supportsDirectChat && (
        <div
          data-mobile-gpt-composer={mobileInputMode ? 'true' : undefined}
          data-voice-active={voiceState !== 'idle' ? 'true' : undefined}
          onDragEnter={handleComposerDragEnter}
          onDragOver={handleComposerDragOver}
          onDragLeave={handleComposerDragLeave}
          onDrop={handleComposerDrop}
          className={`chat-composer-box @container relative border rounded-xl px-3 py-2 transition-colors ${
            isDraggingOver
              ? 'border-dashed border-[#3370FF] bg-[#F5F8FF]'
              : 'border-[#DEE0E3] focus-within:border-[#3370FF] bg-white'
          }`}
        >
          {isDraggingOver && (
            <div className="pointer-events-none absolute inset-0 rounded-xl bg-[#F5F8FF]/85 flex items-center justify-center z-30">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white border border-[#C9DCFF] text-[12px] font-medium text-[#245BDB] shadow-xs">
                <ImagePlus className="w-3.5 h-3.5" />
                {t('松开以添加图片')}
              </span>
            </div>
          )}

          {stagedImages.length > 0 && (
            <div className="mb-2 space-y-1.5">
              <div className="flex flex-wrap gap-1.5">
                {stagedImages.map((img) => {
                  const safeSrc = isSafeDataUrl(img.previewDataUrl) ? img.previewDataUrl : null
                  return (
                    <div
                      key={img.storageName}
                      title={`${img.name} · ${formatImageSize(img.sizeBytes)}`}
                      className="relative size-14 @max-[260px]:size-11 rounded-md overflow-hidden border border-[#DEE0E3] bg-[#FAFBFD] shrink-0"
                    >
                      {safeSrc ? (
                        <button
                          type="button"
                          onClick={() => onOpenImage(img)}
                          aria-label={t('查看原图')}
                          className="w-full h-full block cursor-pointer"
                        >
                          <img src={safeSrc} alt={img.name} className="w-full h-full object-cover" />
                        </button>
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-[#8F959E]">
                          <ImageOff className="w-4 h-4" />
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => onRemoveStagedImage(img.storageName)}
                        aria-label={t('移除 {0}', img.name)}
                        className="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/65 hover:bg-black/85 text-white flex items-center justify-center cursor-pointer transition-colors"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </div>
                  )
                })}
              </div>
              {isPathOnlyCliTool(tool) && (
                <div className="text-[11px] text-[#9A6700] bg-[#FFFAEB] border border-[#FEEFC6] rounded-md px-2 py-1 leading-snug">
                  {t('当前本地 CLI 不支持原生图片输入，将仅附带本地图片路径供其参考')}
                </div>
              )}
            </div>
          )}

          <textarea
            ref={textareaRef}
            aria-label={t('继续当前任务会话')}
            enterKeyHint={mobileInputMode ? 'enter' : 'send'}
            title={
              mobileInputMode
                ? undefined
                : t('通过本机官方 {0} 继续此会话（Enter 发送，Shift+Enter 换行）...', cliLabel)
            }
            rows={2}
            value={chatInput}
            onChange={(e) => {
              notifyManualTextChange(e.target.value)
              syncDraft(e.target.value)
            }}
            onPaste={handleComposerPaste}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
              if (e.key === 'Escape' && voiceState !== 'idle') {
                e.preventDefault()
                if (!e.repeat) void toggleVoiceInput()
              } else if (e.key === 'Escape' && canStopSession) {
                e.preventDefault()
                if (!e.repeat) void onCancel()
              } else if (
                e.key === 'ArrowUp' &&
                !inputRef.current &&
                !e.shiftKey &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey
              ) {
                const previous = getPreviousUserPrompt()
                if (previous) {
                  e.preventDefault()
                  syncDraft(previous)
                }
              } else if (!mobileInputMode && e.key === 'Enter' && !e.shiftKey && !e.altKey) {
                e.preventDefault()
                if (!e.repeat) {
                  submitPrimary()
                }
              }
            }}
            placeholder={
              isBusy
                ? mobileInputMode
                  ? t('正在回答，可继续输入并点击加入排队…')
                  : t('正在回答，按 Enter 加入排队…')
                : mobileInputMode
                  ? t('问点什么，或点击话筒持续口述…')
                  : t('继续当前任务会话')
            }
            className="chat-composer w-full bg-transparent text-xs text-[#1F2329] placeholder:text-[#8F959E] outline-none resize-none leading-relaxed disabled:cursor-not-allowed"
          />

          {mobileInputMode && voiceState !== 'idle' ? (
            <MobileVoiceDictationBar
              voiceState={voiceState}
              audioLevels={audioLevels}
              elapsedSec={elapsedSec}
              canSend={hasDraftContent}
              isQueueMode={isBusy}
              onCancel={() => void cancelVoiceDictation()}
              onConfirm={() => void confirmVoiceDictation()}
              onSend={submitPrimary}
            />
          ) : (
          <div className="mt-1.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              {mobileInputMode ? (
                <>
                  <button
                    type="button"
                    disabled={stagedImages.length >= MAX_STAGED_IMAGES}
                    onClick={() => onPickImages()}
                    aria-label={t('添加图片')}
                    title={
                      stagedImages.length >= MAX_STAGED_IMAGES
                        ? t('单条消息最多附带 {0} 张图片', MAX_STAGED_IMAGES)
                        : t('添加图片')
                    }
                    className="mobile-composer-plus-btn w-9 h-9 rounded-full inline-flex items-center justify-center shrink-0 cursor-pointer touch-manipulation disabled:opacity-45"
                  >
                    <Plus className="w-4 h-4" />
                  </button>
                  <span
                    className="mobile-composer-pill-badge text-xs truncate px-2.5 py-1 rounded-full"
                    title={t('调用官方 {0} 续聊原会话 · 复用本机登录态', cliLabel)}
                  >
                    {cliLabel}
                  </span>
                </>
              ) : (
                <>
                  <span
                    className="text-[11px] text-[#646A73] truncate"
                    title={t('调用官方 {0} 续聊原会话 · 复用本机登录态', cliLabel)}
                  >
                    {cliLabel}
                  </span>
                  <button
                    type="button"
                    disabled={stagedImages.length >= MAX_STAGED_IMAGES}
                    onClick={() => onPickImages()}
                    aria-label={t('添加图片')}
                    title={
                      stagedImages.length >= MAX_STAGED_IMAGES
                        ? t('单条消息最多附带 {0} 张图片', MAX_STAGED_IMAGES)
                        : t('添加图片')
                    }
                    className={`w-6 h-6 rounded-md inline-flex items-center justify-center transition-colors shrink-0 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                      stagedImages.length > 0
                        ? 'bg-[#EBF2FF] text-[#245BDB]'
                        : 'text-[#8F959E] hover:text-[#1F2329] hover:bg-[#F2F3F5]'
                    }`}
                  >
                    <ImagePlus className="w-3.5 h-3.5" />
                  </button>
                </>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {!mobileInputMode && voiceState !== 'idle' && (
                <button
                  type="button"
                  role="status"
                  onClick={() => void toggleVoiceInput()}
                  className="@max-[340px]:sr-only inline-flex items-center gap-1 text-[11px] text-[#D92D20] font-medium select-none cursor-pointer"
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-[#D92D20] animate-pulse" />
                  {voiceState === 'starting' ? t('启动语音…') : t('聆听中…')}
                </button>
              )}
              <button
                type="button"
                data-voice-state={voiceState}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void toggleVoiceInput()}
                aria-label={voiceState === 'idle' ? t('语音输入') : t('停止语音输入')}
                aria-pressed={voiceState !== 'idle'}
                title={
                  voiceState === 'idle'
                    ? isMacPlatform()
                      ? t('语音输入（macOS 原生识别）')
                      : isWindowsPlatform()
                        ? t('语音输入（Windows 可使用系统听写 Win+H）')
                        : t('语音输入')
                    : t('点击停止语音输入 (Esc)')
                }
                className={`w-7 h-7 rounded-full flex items-center justify-center transition-colors shrink-0 cursor-pointer ${
                  mobileInputMode
                    ? 'mobile-composer-mic-btn'
                    : voiceState !== 'idle'
                      ? 'bg-[#FEE4E2] text-[#D92D20] ring-2 ring-[#D92D20]/20 hover:bg-[#FECDCA]'
                      : 'text-[#8F959E] hover:text-[#1F2329] hover:bg-[#F2F3F5]'
                }`}
              >
                {voiceState === 'starting' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Mic className="w-4 h-4" />
                )}
              </button>

              {canStopSession ? (
                <>
                  {hasDraftContent && (
                    <button
                      type="button"
                      onClick={() => {
                        if (voiceState !== 'idle') stopVoiceDictation(true)
                        onEnqueue()
                      }}
                      aria-label={t('加入排队')}
                      title={mobileInputMode ? t('加入排队') : t('加入排队 (Enter)')}
                      className="h-7 px-2.5 rounded-full bg-[#245BDB] hover:bg-[#1D4ED8] text-white inline-flex items-center gap-1 text-[11px] font-medium transition-colors shrink-0 cursor-pointer"
                    >
                      <ArrowUp className="w-3 h-3" />
                      <span>{t('加入排队')}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={cancelling}
                    onClick={() => void onCancel()}
                    title={t('停止发送 (Esc)')}
                    className="h-7 px-2.5 rounded-full bg-[#E53935] hover:bg-[#C62828] disabled:opacity-60 text-white inline-flex items-center gap-1 text-[11px] font-medium cursor-pointer disabled:cursor-not-allowed shrink-0"
                  >
                    {cancelling ? (
                      <Loader2 className="w-2.5 h-2.5 animate-spin" />
                    ) : (
                      <Square className="w-2.5 h-2.5 fill-current" />
                    )}
                    <span>{cancelling ? t('停止中') : t('停止')}</span>
                  </button>
                </>
              ) : isExternalAnswering ? (
                <button
                  type="button"
                  disabled={!hasDraftContent}
                  onClick={() => {
                    if (voiceState !== 'idle') stopVoiceDictation(true)
                    onEnqueue()
                  }}
                  aria-label={t('加入排队')}
                  title={mobileInputMode ? t('加入排队') : t('加入排队 (Enter)')}
                  className="h-7 px-2.5 rounded-full bg-[#245BDB] hover:bg-[#1D4ED8] disabled:bg-[#D0D3D8] text-white inline-flex items-center gap-1 text-[11px] font-medium transition-colors shrink-0 cursor-pointer disabled:cursor-not-allowed"
                >
                  <ArrowUp className="w-3 h-3" />
                  <span>{t('加入排队')}</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!hasDraftContent}
                  onClick={() => {
                    if (voiceState !== 'idle') stopVoiceDictation(true)
                    void onSend()
                  }}
                  aria-label={t('发送消息')}
                  className="w-7 h-7 rounded-full bg-[#1F2329] hover:bg-[#245BDB] disabled:bg-[#D0D3D8] text-white flex items-center justify-center transition-colors shrink-0 cursor-pointer"
                >
                  <ArrowUp className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
          )}
        </div>
      )}
    </div>
  )
})
