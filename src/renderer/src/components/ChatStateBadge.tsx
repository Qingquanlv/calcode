import { t } from '../../../shared/i18n'
import type { TagRecord, TaskChatState } from '../../../shared/types'
import { useChatState } from '../stores/chat-state'

function label(state: TaskChatState): string {
  switch (state) {
    case 'idle': return t('空闲')
    case 'queued': return t('排队中')
    case 'thinking': return t('思考中')
    case 'compacting': return t('压缩中')
    case 'tool': return t('调用工具')
    case 'streaming': return t('生成中')
    case 'question': return t('待答复')
    case 'plan': return t('待确认')
    case 'answered': return t('已回复')
    case 'stopped': return t('已停止')
    case 'error': return t('已报错')
  }
}

function tone(state: TaskChatState) {
  switch (state) {
    case 'idle': case 'stopped': return 'text-[#646A73]'
    case 'answered': return 'text-[#087A52]'
    case 'question': case 'plan': return 'text-[#AE4B00] bg-[#FFF2DD]'
    case 'error': return 'text-[#C12828] bg-[#FFEEEE]'
    default: return 'text-[#245BDB] bg-[#EBF2FF]'
  }
}

export function ChatStateBadge({ thread = 'main' }: { thread?: string }) {
  const state = useChatState(thread)
  const text = label(state)
  return (
    <span className={`inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[11px] leading-4 font-medium whitespace-nowrap ${tone(state)}`}
      title={state === 'plan' ? t('拆解草案等待确认') : t('主会话 · {0}', text)}>
      <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
      {text}
    </span>
  )
}

export function TagChatOption({ tag }: { tag: TagRecord }) {
  const state = useChatState(`tag:${tag.id}`)
  return <option value={tag.id}>{[tag.name, label(state), tag.projectName].filter(Boolean).join(' · ')}</option>
}
