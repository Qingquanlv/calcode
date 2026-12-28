import { useEffect, useState } from 'react'
import { CheckCircle2, Loader2, Sparkles, XCircle } from 'lucide-react'
import { t } from '../../../shared/i18n'
import { CHAT_SKILLS, displaySlash } from '../../../shared/chat-commands'
import type { DeterministicBriefing } from '../../../shared/types'
import { isLlmConfigError } from '../utils/ui-tokens'
import { MarkdownContent, STREAMDOWN_CLASS_NAME } from './MarkdownRenderer'
import { STARTER_PROMPTS } from './TaskChatMessageList'
import { useChatState } from '../stores/chat-state'

interface TaskChatEmptyStateProps {
  tagChat?: boolean
  sending: boolean
  onSelectStarter: (text: string) => void
}

export function TaskChatEmptyState({
  tagChat,
  sending,
  onSelectStarter
 }: TaskChatEmptyStateProps) {
  const [briefing, setBriefing] = useState<DeterministicBriefing | null>(null)
  useEffect(() => {
    if (tagChat) return
    let active = true
    void window.api
      ?.getChiefOfStaffBriefing?.({ kind: 'morning' })
      .then((res) => {
        if (active && res) setBriefing(res)
      })
      .catch(() => {
        // Optional deterministic briefing card
      })
    return () => {
      active = false
    }
  }, [tagChat])
  const starters: typeof STARTER_PROMPTS = tagChat ? [
    { skill:'breakdown', text:t('根据本标签目标和验收标准生成拆解草案') },
    { skill:'summary', text:t('核对本标签各任务的交付证据和未完成项') },
    { skill:'planning', text:t('按集中验收时段倒排本标签任务，先给出建议') }
  ] : STARTER_PROMPTS
  return (
    <div className="chat-starters pt-6 px-1 text-center space-y-3">
      <div className="w-9 h-9 mx-auto rounded-xl bg-[#F0F4FF] text-[#245BDB] flex items-center justify-center">
        <Sparkles className="w-4 h-4" />
      </div>
      <div className="space-y-1">
        <div className="text-[14px] font-semibold text-[#1F2329]">
          {tagChat ? t('标签主会话') : t('主会话 · 参谋长助理')}
        </div>
        <div className="text-[12px] text-[#8F959E]">
          {tagChat ? t('本标签的目标、验收标准、任务进度和共享文件名会随消息提供给模型。') : <>{t('模型按需调用本地工具与 Agent Skills，也可在输入框敲')} <code className="px-1 py-0.5 rounded bg-[#EAECEF] text-[#1F2329] font-mono">/</code> {t('手动指定')}</>}
        </div>
      </div>
      {!tagChat && briefing && (
        <div className="text-left rounded-xl border border-[#DCE3F1] bg-[#FAFBFD] p-3 space-y-1.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-[#1F2329]">{t('幕僚长今日简报')}</span>
            <span className="text-[11px] text-[#646A73] tabular-nums">
              {t('待处理 {0} · 并发 {1} · 候选记忆 {2}', briefing.metrics.waitingCount, briefing.metrics.activeConcurrency, briefing.metrics.pendingMemories)}
            </span>
          </div>
          <p className="text-[11.5px] text-[#4E5969]">{briefing.headline}</p>
          {briefing.topActions.slice(0, 3).map((act) => (
            <div key={act.targetKey} className="text-[11px] text-[#1F2329] flex items-center justify-between gap-2 bg-white rounded-md border border-[#EAEEF5] px-2 py-1">
              <span className="truncate font-medium">{act.title}</span>
              <span className="shrink-0 text-[#245BDB]">{act.reason}</span>
            </div>
          ))}
        </div>
      )}
      <div className="space-y-1.5 text-left">
        {starters.map((item) => (
          <button
            key={item.skill}
            type="button"
            disabled={sending}
            onClick={() => onSelectStarter(tagChat ? `${CHAT_SKILLS[item.skill].slash} ${item.text}` : item.text)}
            className="w-full text-left text-[13px] text-[#4E5969] hover:text-[#245BDB] bg-white hover:bg-[#F0F4FF] border border-[#EBEDF0] hover:border-[#C9DCFF] rounded-lg px-3 py-2 transition-colors cursor-pointer disabled:opacity-50 space-y-1"
          >
            <div className="inline-flex items-center gap-1 text-[11px] font-mono font-medium text-[#245BDB] bg-[#EBF2FF] px-1.5 py-0.5 rounded">
              <span>{displaySlash(CHAT_SKILLS[item.skill])}</span>
            </div>
            <div className="leading-snug">{item.text}</div>
          </button>
        ))}
      </div>
    </div>
  )
}

interface TaskChatHistoryControlsProps {
  hasOlderInDb: boolean
  hiddenMessageCount: number
  ignoredReceiptCount: number
  loadingOlder: boolean
  loadMoreStep: number
  showIgnoredReceipts: boolean
  onLoadOlder: () => void
  onToggleIgnoredReceipts: () => void
}

export function TaskChatHistoryControls({
  hasOlderInDb,
  hiddenMessageCount,
  ignoredReceiptCount,
  loadingOlder,
  loadMoreStep,
  showIgnoredReceipts,
  onLoadOlder,
  onToggleIgnoredReceipts
}: TaskChatHistoryControlsProps) {
  if (!(hasOlderInDb || hiddenMessageCount > 0 || ignoredReceiptCount > 0)) {
    return null
  }

  return (
    <div className="flex flex-wrap items-center justify-center gap-1.5">
      {(hiddenMessageCount > 0 || hasOlderInDb) && (
        <button
          type="button"
          disabled={loadingOlder}
          onClick={onLoadOlder}
          className="px-2.5 py-1 rounded-full text-[12px] text-[#646A73] hover:text-[#1F2329] bg-[#F5F6F7] hover:bg-[#EAECEF] border border-[#E5E7EB] transition-colors cursor-pointer disabled:opacity-50"
        >
          {loadingOlder
            ? t('正在加载更早记录…')
            : hiddenMessageCount > 0
              ? t('显示更早的 {0} 条消息', Math.min(loadMoreStep, hiddenMessageCount))
              : t('加载更早历史记录')}
        </button>
      )}
      {ignoredReceiptCount > 0 && (
        <button
          type="button"
          onClick={onToggleIgnoredReceipts}
          className="px-2.5 py-1 rounded-full text-[12px] text-[#646A73] hover:text-[#1F2329] bg-[#FAFBFD] hover:bg-[#EAECEF] border border-[#E5E7EB] transition-colors cursor-pointer"
        >
          {showIgnoredReceipts
            ? t('隐藏自动忽略回执 ({0})', ignoredReceiptCount)
            : t('已折叠 {0} 条自动忽略回执', ignoredReceiptCount)}
        </button>
      )}
    </div>
  )
}

interface TaskChatLiveStatusProps {
  threadId?: string
  sending: boolean
  streamingText: string
  liveStage: 'compacting' | 'reading' | null
  liveSkill: keyof typeof CHAT_SKILLS | null
  liveSteps: Array<{ label: string; status: 'running' | 'ok' | 'err' }>
  apiModel: string
  error: string | null
  onOpenSettings: () => void
}

export function TaskChatLiveStatus({
  threadId,
  sending,
  streamingText,
  liveStage,
  liveSkill,
  liveSteps,
  apiModel,
  error,
  onOpenSettings
}: TaskChatLiveStatusProps) {
  const chatState = useChatState(threadId)
  return (
    <>
      {sending && streamingText && (
        <div className="space-y-1.5 text-[#1F2329]">
          <MarkdownContent mode="streaming" isAnimating={sending} className={STREAMDOWN_CLASS_NAME}>
            {streamingText}
          </MarkdownContent>
        </div>
      )}

      {sending && (
        <div className="rounded-lg border border-[#E5E7EB] bg-white p-2.5 space-y-1.5 text-[12.5px]">
          <div className="flex items-center gap-2 text-[#646A73]">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-[#245BDB] shrink-0" />
            <span className="truncate">
              {chatState === 'queued' ? t('已排队，等待上一轮处理完成…')
                : chatState === 'compacting' || (liveStage === 'compacting' && chatState === 'idle') ? t('正在总结较早的对话…')
                : liveStage === 'reading' ? t('正在读取本地会话…')
                : <>
                  {liveSkill && t('「{0}」', t(CHAT_SKILLS[liveSkill].label))}
                  {streamingText
                    ? t('正在生成回复…')
                    : liveSteps.some(step => step.status === 'running')
                      ? t('正在通过本地工具查询与执行...')
                      : t('正在请求 {0} 规划工具调用...', apiModel || 'API')}
                </>}
            </span>
          </div>
          {liveSteps.length > 0 && (
            <div className="pl-5 space-y-1 text-[12px] text-[#4E5969]">
              {liveSteps.map((step, idx) => (
                <div key={`live-${idx}`} className="flex items-center gap-1.5">
                  {step.status === 'running' ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#245BDB] shrink-0" />
                  ) : step.status === 'ok' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#22A06B] shrink-0" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-[#E53935] shrink-0" />
                  )}
                  <span className="truncate" title={step.label}>{step.label}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="p-2.5 rounded-lg bg-[#FEF3F2] border border-[#FECDCA] text-[12.5px] text-[#B42318] space-y-1.5">
          <div className="break-words">{error}</div>
          {isLlmConfigError(error) && (
            <button type="button" onClick={onOpenSettings} className="text-[#245BDB] hover:underline cursor-pointer">
              {t('检查提供商配置 →')}
            </button>
          )}
        </div>
      )}
    </>
  )
}
