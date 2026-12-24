import { t } from '../../shared/i18n'
import { extractThreadNumber } from '../../shared/github'
import type { GithubTriggerBinding } from '../../shared/types'
import {
  hasExplicitCalcodeTrigger,
  hasOutboxMarker,
  type RawGithubPolledEvent
} from './github-trigger-source'

export interface HardAdmissionDecision {
  action: 'dispatch' | 'observe' | 'ignore'
  reason: string
}

export interface HardAdmissionOptions {
  selfLogin?: string | null
  trackedPrNumbers?: ReadonlySet<number>
  batchPrNumbers?: ReadonlySet<number>
  manual?: boolean
}

function sameCaseInsensitive(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase()
}

/**
 * Deterministic 0-token Hard Admission Gate (Stage 1).
 * Runs BEFORE any event ever reaches Orchestrator/Main Chat so untrusted senders,
 * CalCode's own Outbox replies, or casual self-comments never burn tokens or hijack discussions.
 */
export function evaluateHardAdmission(
  binding: GithubTriggerBinding,
  event: RawGithubPolledEvent,
  opts?: HardAdmissionOptions
): HardAdmissionDecision {
  if (!binding.enabled || binding.trustMode === 'off') {
    return {
      action: 'ignore',
      reason: !binding.enabled ? t('该仓库监听已关闭') : t('该仓库监听已关闭（trustMode=off）')
    }
  }
  if (binding.trustMode !== 'auto' && !opts?.manual) {
    return {
      action: 'ignore',
      reason: t('未开启「自动在日历上创建日程」，已跳过后台自动处理')
    }
  }

  // 0. Anti-echo guard (belt-and-suspenders in case a comment bypassed poll filter)
  if (hasOutboxMarker(event.body)) {
    return { action: 'ignore', reason: t('跳过 CalCode 自动回评（防回声标记）') }
  }

  // 1. Event type toggle check
  if (event.kind === 'issue' && !binding.listenIssues) {
    return { action: 'ignore', reason: t('未开启 Issue 监听开关') }
  }
  if (event.kind === 'pull_request' && !binding.listenPrs) {
    return { action: 'ignore', reason: binding.provider === 'gitlab' ? t('未开启 MR 监听开关') : t('未开启 PR 监听开关') }
  }
  if ((event.kind === 'comment' || event.kind === 'review_comment') && !binding.listenComments) {
    return { action: 'ignore', reason: t('未开启评论监听开关') }
  }
  if (event.kind === 'ci' && !binding.listenCi) {
    return { action: 'ignore', reason: t('未开启默认分支 CI 失败监听开关') }
  }

  // Both sources attach parent labels to comments, including inline reviews.
  if (event.kind !== 'ci' && binding.labels.length > 0) {
    const matchedAll = binding.labels.every((reqLabel) =>
      event.labels.some((evLabel) => sameCaseInsensitive(evLabel, reqLabel))
    )
    if (!matchedAll) {
      return {
        action: 'ignore',
        reason: t('标签未全部匹配要求（需包含：{0}）', binding.labels.join(', '))
      }
    }
  }

  // 3. Sender whitelist check (CI system events pass when listenCi is enabled)
  if (event.kind !== 'ci') {
    if (event.senderType === 'bot') {
      const allowed = binding.allowedBots.some((b) => sameCaseInsensitive(b, event.senderLogin))
      if (!allowed) {
        return {
          action: 'ignore',
          reason: t('Bot 发送者 {0} 不在白名单中', event.senderLogin)
        }
      }
    } else {
      const allowed = binding.allowedHumans.some((h) => sameCaseInsensitive(h, event.senderLogin))
      if (!allowed) {
        return {
          action: 'ignore',
          reason: t('发送者 {0} 不在人工白名单中（已防外部注入）', event.senderLogin)
        }
      }
    }
  }

  // 3.5 Personal-account anti-hijack:
  // Casual self-authored comments on issues/PRs do NOT auto-trigger unless:
  // (a) body contains explicit `/calcode` or `@calcode` command prefix, OR
  // (b) comment targets a tracked active PR/MR (so user can review PRs directly to drive agents).
  if (
    opts?.selfLogin &&
    (event.kind === 'comment' || event.kind === 'review_comment') &&
    sameCaseInsensitive(event.senderLogin, opts.selfLogin)
  ) {
    const num = extractThreadNumber(event.threadId)
    const isTrackedPr = num != null && Boolean(opts.trackedPrNumbers?.has(num))
    const isBatchPrReview =
      event.kind === 'review_comment' && num != null && Boolean(opts.batchPrNumbers?.has(num))
    if (!hasExplicitCalcodeTrigger(event.body) && !isTrackedPr && !isBatchPrReview) {
      return {
        action: 'ignore',
        reason: t('本人普通评论默认不触发自动建单（如需触发请使用 /calcode 或 @calcode 前缀）')
      }
    }
  }

  return {
    action: 'dispatch',
    reason: t('通过硬门禁校验，交由 0-Token 确定性路由器处理')
  }
}
