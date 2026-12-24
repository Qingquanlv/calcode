import { redactSecrets } from './secret-redaction'
import { t } from '../../shared/i18n'
import { sessionKey, TOOL_LABELS } from '../../shared/agents'
import type { GanttRow, SessionRuntimeState, SessionStatus, ToolType } from '../../shared/types'

export interface ReplyNotificationPayload {
  title: string
  body: string
  tool: ToolType
  sessionId: string
  status: Exclude<SessionStatus, 'answering' | 'unlinked'>
}

export interface ReplyNotifierOptions {
  isEnabled: () => boolean
  sendNotification: (payload: ReplyNotificationPayload) => void
}

export function formatNotificationPreview(raw: string): string {
  const cleaned = redactSecrets(raw).trim().replace(/\s+/g, ' ')
  if (!cleaned) return ''
  return cleaned.length > 90 ? `${cleaned.slice(0, 89)}…` : cleaned
}

function formatPreview(state: SessionRuntimeState): string {
  const lastTurn = state.turns[state.turns.length - 1]
  const raw = lastTurn?.assistantText || lastTurn?.assistantPreview || ''
  return formatNotificationPreview(raw)
}

export function buildMainChatNotification(payload: {
  content: string
  isQuestioning: boolean
}): { title: string; body: string } {
  const label = t('主会话')
  const preview = formatNotificationPreview(payload.content)
  if (payload.isQuestioning) {
    return {
      title: t('❓ {0} 正在反问', label),
      body: preview
        ? t('{0} 等待确认：{1}', label, preview)
        : t('{0} 正在等待你的确认或补充信息', label)
    }
  }
  return {
    title: t('✅ {0} 已回答', label),
    body: preview ? t('{0}：{1}', label, preview) : t('{0} 已完成本轮回复', label)
  }
}

/**
 * Tracks session status transitions and emits native notifications strictly when
 * a session transitions from `answering` to a terminal/waiting state (`answered`,
 * `questioning`, `cancelled`, `error`), preventing startup or duplicate spam.
 */
export class ReplyNotifier {
  private readonly isEnabled: () => boolean
  private readonly sendNotification: (payload: ReplyNotificationPayload) => void
  private readonly lastStatusByKey = new Map<string, SessionStatus>()
  private readonly lastNotifiedTsByKey = new Map<string, number>()
  private readonly labelByKey = new Map<string, string>()

  constructor(options: ReplyNotifierOptions) {
    this.isEnabled = options.isEnabled
    this.sendNotification = options.sendNotification
  }

  isTrackingAnswering(tool: ToolType, sessionId: string): boolean {
    return this.lastStatusByKey.get(sessionKey(tool, sessionId)) === 'answering'
  }

  /**
   * Explicitly marks a session as `answering` when CalCode initiates or resumes a turn,
   * ensuring fast turns that settle before the next SessionWatcher poll still notify.
   */
  markAnswering(tool: ToolType, sessionId: string, label?: string): void {
    const key = sessionKey(tool, sessionId)
    const cleanLabel = label?.trim()
    if (cleanLabel) {
      this.labelByKey.set(key, cleanLabel)
    }
    this.lastStatusByKey.set(key, 'answering')
  }

  seedSession(
    tool: ToolType,
    sessionId: string,
    status: SessionStatus,
    options?: { label?: string; lastMessageTs?: number | null }
  ): void {
    const key = sessionKey(tool, sessionId)
    const cleanLabel = options?.label?.trim()
    if (cleanLabel) {
      this.labelByKey.set(key, cleanLabel)
    }
    if (!this.lastStatusByKey.has(key)) {
      this.lastStatusByKey.set(key, status)
      if (status !== 'answering' && options?.lastMessageTs && options.lastMessageTs > 0) {
        this.lastNotifiedTsByKey.set(key, options.lastMessageTs)
      }
    } else if (status === 'answering') {
      this.lastStatusByKey.set(key, 'answering')
    }
  }

  /**
   * Seeds initial/refreshed board state without emitting notifications for
   * already-completed sessions, while recording task labels for richer alerts.
   */
  seedFromRows(rows: GanttRow[]): void {
    for (const row of rows) {
      if (!row.tool || !row.sessionId) continue
      const label = row.projectName ? `[${row.projectName}] ${row.taskTitle}` : row.taskTitle
      this.seedSession(row.tool, row.sessionId, row.status, {
        label,
        lastMessageTs: row.lastMessageTs
      })
    }
  }

  handleSessionUpdate(state: SessionRuntimeState): boolean {
    const key = sessionKey(state.tool, state.sessionId)
    const prevStatus = this.lastStatusByKey.get(key)
    this.lastStatusByKey.set(key, state.status)

    if (prevStatus !== 'answering') {
      return false
    }

    if (state.status === 'answering' || state.status === 'unlinked') {
      return false
    }

    if (
      state.lastMessageTs > 0 &&
      this.lastNotifiedTsByKey.get(key) === state.lastMessageTs
    ) {
      return false
    }

    if (!this.isEnabled()) return false
    if (state.lastMessageTs > 0) {
      this.lastNotifiedTsByKey.set(key, state.lastMessageTs)
    }

    const label = this.labelByKey.get(key) ?? state.title
    const toolLabel = TOOL_LABELS[state.tool]
    const preview = formatPreview(state)

    let title: string
    let body: string
    switch (state.status) {
      case 'answered':
        title = t('✅ {0} 已回答', label)
        body = preview ? t('{0}：{1}', toolLabel, preview) : t('{0} 已完成本轮回复', toolLabel)
        break
      case 'completed':
        title = t('🏁 {0} 已完成', label)
        body = t('{0} 会话已归档完成', toolLabel)
        break
      case 'questioning':
        title = t('❓ {0} 正在反问', label)
        body = preview ? t('{0} 等待确认：{1}', toolLabel, preview) : t('{0} 正在等待你的确认或补充信息', toolLabel)
        break
      case 'cancelled':
        title = t('⏹ {0} 已取消', label)
        body = t('{0} 本轮回答已取消', toolLabel)
        break
      case 'error':
        title = t('⚠️ {0} 执行报错', label)
        body = preview ? t('{0} 报错：{1}', toolLabel, preview) : t('{0} 本轮执行出现异常', toolLabel)
        break
    }

    this.sendNotification({
      title,
      body,
      tool: state.tool,
      sessionId: state.sessionId,
      status: state.status
    })
    return true
  }
}
