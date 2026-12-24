import type { SessionStatus } from './types'

// Tool results use the Chinese labels directly. UI callers translate them at render time.
export const SESSION_STATUS_LABELS = {
  answering: '回答中',
  questioning: '反问中',
  answered: '已回答',
  completed: '已完成',
  cancelled: '已取消',
  error: '已报错',
  unlinked: '未关联'
} as const satisfies Record<SessionStatus, string>

// A missing binding can override the label without changing the stored session status.
export const UNAVAILABLE_SESSION_LABEL = '不可用'
