import { getLocale } from './i18n'

// Command metadata is shared by the composer and the main process. Skill
// instructions and filesystem access remain in the main process.
export const CHAT_SKILLS = {
  summary: {
    id: 'summary', slash: '/总结', label: '参谋长总结',
    aliases: ['/summary', '/简报', '/复盘', '/日报', '/周报', '/review', '/brief'],
    description: '复盘进展、生成日报或周报，找出阻塞与待验收任务'
  },
  planning: {
    id: 'planning', slash: '/规划', label: '任务规划',
    aliases: ['/plan', '/planning', '/排期', '/日程'],
    description: '查看空档、安排时间、调整冲突和未完成的日程'
  },
  breakdown: {
    id: 'breakdown', slash: '/拆解', label: '工作拆分',
    aliases: ['/breakdown', '/wbs', '/拆分'],
    description: '拆分工作，区分可并行的智能体任务与需要人工验收的步骤'
  }
} as const

export const CHAT_CONTROLS = [
  {
    id: 'context', slash: '/上下文', aliases: ['/context'], label: '查看上下文',
    description: '本地查看提示、工具与对话占用，无需请求模型'
  },
  {
    id: 'compact', slash: '/压缩', aliases: ['/compact'], label: '压缩上下文',
    description: '调用模型总结早期对话为交接摘要，保留最近一轮上下文'
  },
  {
    id: 'new', slash: '/新段', aliases: ['/new', '/新会话'], label: '开启新上下文段',
    description: '保留聊天记录，重新加载记忆，从空白上下文开始'
  }
] as const

// Keep the parser and skill prompts on their canonical commands. Each
// command's first alias is the English shortcut shown in the composer.
export function displaySlash(command: (typeof CHAT_SKILLS)[keyof typeof CHAT_SKILLS] | (typeof CHAT_CONTROLS)[number]) {
  return getLocale() === 'en' ? command.aliases[0] : command.slash
}

export function parseChatControl(text: string) {
  const key = text.trim().toLowerCase()
  return CHAT_CONTROLS.find(c => c.slash === key || c.aliases.some(alias => key === alias))?.id
}
