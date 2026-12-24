import { CheckCircle2, GitBranch, Loader2, Sparkles, XCircle } from 'lucide-react'
import { t } from '../../../shared/i18n'
import { CHAT_SKILLS, displaySlash } from '../../../shared/chat-commands'
import type { TaskChatMessage } from '../../../shared/types'
import { isLlmConfigError } from '../utils/ui-tokens'
import { MarkdownContent, STREAMDOWN_CLASS_NAME } from './MarkdownRenderer'
import { STARTER_PROMPTS } from './TaskChatMessageList'

interface TaskChatHeaderProps {
  activeThreadId: string | null
  latestEphemeralAssistant: TaskChatMessage | undefined
  sending: boolean
  onExitEphemeralThread: (takeaway?: string) => void
}

/**
 * Pure render function (no hooks) so lightweight element-tree tests can traverse
 * directly into the ephemeral branch banner buttons without mounting a separate fiber.
 */
export function TaskChatHeader({
  activeThreadId,
  latestEphemeralAssistant,
  sending,
  onExitEphemeralThread
}: TaskChatHeaderProps) {
  if (!activeThreadId) return null

  return (
    <div className="px-3 py-1.5 bg-[#F0F4FF] border-b border-[#D4E4FF] flex items-center justify-between gap-2 text-[12px] shrink-0">
      <div className="inline-flex items-center gap-1.5 text-[#245BDB] font-medium min-w-0">
        <GitBranch className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate">{t('临时支线 · 独立上下文（不污染主会话）')}</span>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {latestEphemeralAssistant && !sending && (
          <button
            type="button"
            onClick={() =>
              onExitEphemeralThread(
                t('基于刚才临时支线的分析结论，请帮我推进落地：\n\n{0}', latestEphemeralAssistant.content.slice(0, 1200))
              )
            }
            className="px-2 py-0.5 rounded bg-[#245BDB] hover:bg-[#1D4ED8] text-white font-medium cursor-pointer transition-colors"
          >
            {t('带结论回主线')}
          </button>
        )}
        <button
          type="button"
          disabled={sending}
          onClick={() => onExitEphemeralThread()}
          className="px-2 py-0.5 rounded bg-white hover:bg-[#EAECEF] text-[#4E5969] border border-[#C9DCFF] cursor-pointer disabled:opacity-50 transition-colors"
        >
          {t('结束支线')}
        </button>
      </div>
    </div>
  )
}

interface TaskChatEmptyStateProps {
  sending: boolean
  onSelectStarter: (text: string) => void
}

export function TaskChatEmptyState({
  sending,
  onSelectStarter
}: TaskChatEmptyStateProps) {
  return (
    <div className="pt-6 px-1 text-center space-y-3">
      <div className="w-9 h-9 mx-auto rounded-xl bg-[#F0F4FF] text-[#245BDB] flex items-center justify-center">
        <Sparkles className="w-4 h-4" />
      </div>
      <div className="space-y-1">
        <div className="text-[14px] font-semibold text-[#1F2329]">
          {t('主会话 · 参谋长助理')}
        </div>
        <div className="text-[12px] text-[#8F959E]">
          {t('模型按需调用本地工具与 Agent Skills，也可在输入框敲')} <code className="px-1 py-0.5 rounded bg-[#EAECEF] text-[#1F2329] font-mono">/</code> {t('手动指定')}
        </div>
      </div>
      <div className="space-y-1.5 text-left">
        {STARTER_PROMPTS.map((item) => (
          <button
            key={item.skill}
            type="button"
            disabled={sending}
            onClick={() => onSelectStarter(item.text)}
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
  activeThreadId: string | null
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
  activeThreadId,
  hasOlderInDb,
  hiddenMessageCount,
  ignoredReceiptCount,
  loadingOlder,
  loadMoreStep,
  showIgnoredReceipts,
  onLoadOlder,
  onToggleIgnoredReceipts
}: TaskChatHistoryControlsProps) {
  if (!((!activeThreadId && hasOlderInDb) || hiddenMessageCount > 0 || ignoredReceiptCount > 0)) {
    return null
  }

  return (
    <div className="flex flex-wrap items-center justify-center gap-1.5">
      {(hiddenMessageCount > 0 || (!activeThreadId && hasOlderInDb)) && (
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
  sending,
  streamingText,
  liveStage,
  liveSkill,
  liveSteps,
  apiModel,
  error,
  onOpenSettings
}: TaskChatLiveStatusProps) {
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
              {liveStage === 'compacting' ? t('正在总结较早的对话…')
                : liveStage === 'reading' ? t('正在读取本地会话…')
                : <>
                  {liveSkill && t('「{0}」', t(CHAT_SKILLS[liveSkill].label))}
                  {liveSteps.length > 0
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
                  <span className="truncate">{step.label}</span>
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
