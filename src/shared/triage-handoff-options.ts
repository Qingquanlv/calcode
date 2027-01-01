import { formatCodexActiveWriterError, isCodexActiveWriterConflict } from './agents'
import { t } from './i18n'
import type { HandoffOptionAction, TriageQueueItem } from './types'

export interface HandoffOptionCardItem {
  key: string
  label: string
  description?: string
  action: HandoffOptionAction
  replyText?: string
  recommended?: boolean
}

const OPTION_KEYS = ['A', 'B', 'C', 'D', 'E'] as const

function assignKeys(
  raw: Array<Omit<HandoffOptionCardItem, 'key'>>,
  opts?: { allowNoRecommended?: boolean }
): HandoffOptionCardItem[] {
  const limited = raw.slice(0, OPTION_KEYS.length)
  const hasRecommended = limited.some((item) => item.recommended)
  return limited.map((item, idx) => ({
    ...item,
    key: OPTION_KEYS[idx],
    recommended: hasRecommended
      ? Boolean(item.recommended)
      : opts?.allowNoRecommended
        ? false
        : idx === 0
  }))
}

function isMissingDiff(item: TriageQueueItem) {
  return (
    item.category === 'waiting_human' &&
    item.automation?.lastError === t('智能体已正常退出，但 Worktree 无新提交或文件改动，请人工核查会话输出')
  )
}

export function isCodexWriterLockedTriageItem(item: TriageQueueItem): boolean {
  return (
    item.tool === 'codex' &&
    (isCodexActiveWriterConflict(item.automation?.lastError) ||
      isCodexActiveWriterConflict(item.lastReplyError))
  )
}

export function shouldAutoAnalyzeTriageItem(item: TriageQueueItem): boolean {
  if (!item.hasSession || item.tool === 'event') return false
  if (isCodexWriterLockedTriageItem(item)) return false
  return (
    item.category === 'questioning' ||
    item.category === 'error' ||
    item.category === 'waiting_human' ||
    item.category === 'ready_review' ||
    item.category === 'answered'
  )
}

function buildReadyReviewCloseOptions(item: TriageQueueItem): HandoffOptionCardItem[] {
  const auto = item.automation ?? null
  const list: Array<Omit<HandoffOptionCardItem, 'key'>> = []

  if (auto && auto.pendingCommentCount > 0) {
    list.push({
      label: t('补发 {0} 条新评论继续执行', auto.pendingCommentCount),
      description: t('将排队的新外部评论补发给当前子会话继续处理'),
      action: 'replay_comments',
      recommended: true
    })
  }

  if (auto?.worktreePath && auto.prState !== 'merged') {
    list.push({
      label: t('仅验收完成，保留 Worktree'),
      description: t('关闭子任务但保留本地分支与目录方便二次核对'),
      action: 'complete_keep_worktree',
      recommended: list.length === 0
    })
    list.push({
      label: t('验收完成并清理 Worktree'),
      description: t('标记完成并自动清理干净的隔离 Worktree 与已合分支'),
      action: 'complete'
    })
  } else {
    list.push({
      label: auto?.worktreePath ? t('验收完成并清理 Worktree') : t('验收完成'),
      description: auto?.worktreePath
        ? t('标记完成并自动清理干净的隔离 Worktree 与已合分支')
        : t('标记本轮任务已验收完成'),
      action: 'complete',
      recommended: list.length === 0
    })
  }

  if (auto?.canCreatePr) {
    list.push({
      label: t('推送并创建 PR/MR'),
      description: t('在当前独立 Worktree 分支上推送并创建远端 PR/MR'),
      action: 'create_pr'
    })
  }

  return assignKeys(list)
}

/**
 * Resolves the concise AGY/Cursor-style decision question shown directly above A/B/C options.
 */
export function resolveTriageDecisionQuestion(item: TriageQueueItem): string {
  if (isCodexWriterLockedTriageItem(item)) {
    return formatCodexActiveWriterError()
  }

  const analyzedSummary = item.analysis?.blockerSummary?.trim()
  if (analyzedSummary) return analyzedSummary

  const snippet = item.latestPromptSnippet?.trim()
  const hasDistinctSnippet = Boolean(snippet && snippet !== item.taskTitle.trim())

  switch (item.category) {
    case 'questioning':
      return hasDistinctSnippet ? snippet : t('子智能体正在等待你的确认，请选择处理方式：')
    case 'waiting_human':
      if (isMissingDiff(item)) return t('没有检测到代码变更。交付物是否在会话或共享目录中？')
      if (!item.automation?.lastError && hasDistinctSnippet) return snippet
      return t('该任务需要人工介入，请选择下一步处理方式：')
    case 'error':
      if (!item.automation?.lastError && hasDistinctSnippet) return snippet
      return t('该任务执行遇到报错，请选择下一步处理方式：')
    case 'interrupted':
      return t('上次启动中断，核查原客户端与工作目录后请选择处理方式：')
    case 'missed':
      return t('已超过排期开始时间 15 分钟未自动启动，是否立即启动？')
    case 'ready_review':
    case 'answered': {
      if (item.automation && item.automation.pendingCommentCount > 0) {
        return t('收到 {0} 条新外部评论，下一步如何处理？', item.automation.pendingCommentCount)
      }
      const summary = item.automation?.workerSummary?.trim() || (hasDistinctSnippet ? snippet : '')
      if (summary) {
        return summary.length > 160 ? `${summary.slice(0, 159)}…` : summary
      }
      return item.automation
        ? t('本轮执行已完成，请选择验收或后续处理方式：')
        : t('子会话已完成本轮回复，请选择下一步处理方式：')
    }
  }
}

/**
 * Builds the deterministic + AI-analyzed Cursor-style A/B/C option list for a triage item.
 * Shared between Main Process (`TaskChatService` ephemeral `<turn_context>` digest) and Renderer
 * (`TriageInboxPanel`) so A/B/C keys and labels match 1-to-1.
 */
export function buildTriageHandoffOptions(item: TriageQueueItem): HandoffOptionCardItem[] {
  const auto = item.automation ?? null
  const isSessionItem = item.hasSession && item.tool !== 'event'
  const list: Array<Omit<HandoffOptionCardItem, 'key'>> = []

  // 1. Pre-launch event-only recovery (no live session yet)
  if (!isSessionItem && auto) {
    list.push({
      label: auto.status === 'missed' ? t('立即启动') : t('重试启动'),
      description:
        item.category === 'interrupted'
          ? t('确认原客户端未在运行后重新启动该排期任务')
          : auto.status === 'missed'
            ? t('立即按原配置拉起子智能体开始执行')
            : t('按当前配置重新尝试启动子智能体'),
      action: 'trigger_start',
      recommended: true
    })
    list.push({
      label: t('取消任务'),
      description: t('关闭该待执行排期，不再自动拉起'),
      action: 'stop_subtask'
    })
    return assignKeys(list)
  }

  // 1.5 Codex thread locked by another active writer (e.g. Codex desktop app):
  // Never bait the user into resending/retrying into the same locked thread.
  if (isCodexWriterLockedTriageItem(item)) {
    return assignKeys([
      {
        label: t('打开 Codex 原客户端处理'),
        description: t('前往占用该线程的 Codex 窗口继续操作，或关闭原窗口释放写锁'),
        action: 'open_native',
        recommended: true
      },
      {
        label: t('30 分钟后再提醒'),
        description: t('先延后提醒，待原客户端关闭后再从 CalCode 续跑'),
        action: 'snooze'
      },
      {
        label: t('暂不自动处理，保留现场'),
        description: t('忽略本轮提醒，保留当前改动与子会话待人工接管'),
        action: 'dismiss'
      }
    ])
  }

  // 2. Ready for acceptance / review (AI contextual options when analyzed, deterministic fallback otherwise)
  if (item.category === 'ready_review' || item.category === 'answered') {
    if (item.analysis?.quickOptions.length) {
      const readyToAccept = item.analysis.readyToAccept === true
      return assignKeys(
        item.analysis.quickOptions.map((opt) => ({
          label: opt.label,
          description: opt.description,
          action: opt.action ?? 'reply',
          replyText: opt.reply,
          recommended: readyToAccept ? false : opt.recommended
        })),
        { allowNoRecommended: readyToAccept }
      )
    }

    const closeOptions = buildReadyReviewCloseOptions(item)
    if (
      auto?.worktreePath &&
      !auto.pendingCommentCount &&
      auto.prState !== 'merged' &&
      auto.prCiStatus === 'failing'
    ) {
      return assignKeys([
        {
          label: t('核对交付物'),
          description: t('请智能体列出结果、文件位置及尚未完成的验收项'),
          action: 'reply',
          replyText: t(
            '请只核对本轮已有交付物，列出结果、文件位置、验证证据和未完成项。不要修改文件、重跑或推送。'
          ),
          recommended: true
        },
        ...closeOptions.map(({ key: _key, ...rest }) => ({ ...rest, recommended: false }))
      ])
    }
    return closeOptions
  }

  if (isMissingDiff(item) && !item.analysis) {
    return assignKeys([
      {
        label: t('核对交付物'),
        description: t('请智能体列出结果、文件位置及尚未完成的验收项'),
        action: 'reply',
        replyText: t(
          '请只核对本轮已有交付物，列出结果、文件位置、验证证据和未完成项。不要修改文件、重跑或推送。'
        ),
        recommended: true
      },
      {
        label: t('暂不自动处理，保留现场'),
        description: t('忽略本轮提醒，保留当前改动与子会话待人工接管'),
        action: 'dismiss'
      }
    ])
  }

  // 3. Open blocker / questioning / error / waiting_human (AI-analyzed options first, deterministic fallback)
  if (item.analysis && item.analysis.quickOptions.length > 0) {
    for (const opt of item.analysis.quickOptions) {
      list.push({
        label: opt.label,
        description: opt.description,
        action: opt.action ?? 'reply',
        replyText: opt.reply,
        recommended: opt.recommended
      })
    }
    if (auto && auto.pendingCommentCount > 0 && list.length < OPTION_KEYS.length) {
      list.push({
        label: t('补发 {0} 条新评论续聊', auto.pendingCommentCount),
        description: t('将排队的新外部评论一并带回子会话处理'),
        action: 'replay_comments'
      })
    }
    return assignKeys(list)
  }

  if (item.analysis?.recommendedReply) {
    list.push({
      label: t('采纳建议并带回执行'),
      description: item.analysis.recommendedReply.slice(0, 64),
      action: 'reply',
      replyText: item.analysis.recommendedReply,
      recommended: true
    })
  }

  if (
    (item.category === 'error' || item.category === 'waiting_human' || item.category === 'interrupted') &&
    auto?.eventId &&
    auto.lastError
  ) {
    list.push({
      label: t('发报错给智能体修复'),
      description: t('将最近报错信息带回子会话自动排查并修复'),
      action: 'send_error',
      recommended: list.length === 0
    })
  } else if (list.length === 0) {
    list.push({
      label: t('请说明选择的影响'),
      description: t('补充各方案的风险和建议依据，等待确认'),
      action: 'reply',
      replyText: t('请列出可选方案、各自影响和推荐依据，先等我确认，不执行变更。'),
      recommended: true
    })
  }

  if (auto && auto.pendingCommentCount > 0) {
    list.push({
      label: t('补发 {0} 条新评论续聊', auto.pendingCommentCount),
      description: t('将排队的新外部评论带回子会话处理'),
      action: 'replay_comments'
    })
  }

  list.push({
    label: t('暂不自动处理，保留现场'),
    description: t('忽略本轮提醒，保留当前改动与子会话待人工接管'),
    action: 'dismiss'
  })

  return assignKeys(list)
}
