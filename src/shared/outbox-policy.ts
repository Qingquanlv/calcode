import { parseRepositoryKey, repositoryKey, repositoryLabel } from './github'
import { t } from './i18n'
import type {
  AutomationOutboxRecord, AutomationOutboxTargetKind, GithubTriggerBinding, RepositorySource
} from './types'

type OutboxSource = Omit<RepositorySource, 'host'> & { host?: string | null }

function outboxRepository(source: OutboxSource): RepositorySource {
  return { provider: source.provider, host: source.host ?? undefined, repo: source.repo }
}

// GitLab issues and merge requests have separate number spaces. GitHub shares one.
function ticketSuffix(source: OutboxSource, targetNumber: number, kind: AutomationOutboxTargetKind) {
  return (source.provider === 'gitlab' && kind !== 'issue_comment' ? '!' : '#') + targetNumber
}

/** Derive the posting address and FIFO key from the same validated repository identity. */
export function outboxTarget(
  source: OutboxSource,
  targetNumber: number,
  targetKind: AutomationOutboxTargetKind
) {
  const key = repositoryKey(outboxRepository(source))
  return {
    ...parseRepositoryKey(key),
    ticketKey: key.toLowerCase() + ticketSuffix(source, targetNumber, targetKind)
  }
}

export function outboxTargetLabel(
  item: Pick<AutomationOutboxRecord, 'provider' | 'host' | 'repo' | 'targetNumber' | 'targetKind'>
): string {
  const label = repositoryLabel(outboxRepository(item))
  return `${label} ${ticketSuffix(item, item.targetNumber, item.targetKind)}`
}

export type OutboxPolicyBlockReason =
  | 'invalid_target'
  | 'binding_disabled'
  | 'trust_mode_observe'
  | 'trust_mode_off'
  | 'reply_mode_off'

export type OutboxSendPolicyResult =
  | {
      allowed: true
      binding: GithubTriggerBinding | null
    }
  | {
      allowed: false
      binding: GithubTriggerBinding | null
      reasonCode: OutboxPolicyBlockReason
      reason: string
    }

function findOutboxBinding(
  item: Pick<AutomationOutboxRecord, 'provider' | 'host' | 'repo'>,
  bindings: readonly GithubTriggerBinding[]
): GithubTriggerBinding | undefined {
  const key = repositoryKey(outboxRepository(item)).toLowerCase()
  return bindings.find((binding) => repositoryKey(binding).toLowerCase() === key)
}

export function evaluateOutboxSendPolicy(
  item: Pick<AutomationOutboxRecord, 'provider' | 'host' | 'repo'>,
  bindings: readonly GithubTriggerBinding[]
): OutboxSendPolicyResult {
  let binding: GithubTriggerBinding | undefined
  try {
    binding = findOutboxBinding(item, bindings)
  } catch (error) {
    return { allowed: false, binding: null, reasonCode: 'invalid_target', reason: (error as Error).message }
  }
  if (!binding) return { allowed: true, binding: null }

  if (!binding.enabled) {
    return {
      allowed: false,
      binding,
      reasonCode: 'binding_disabled',
      reason: t('当前仓库监听已禁用，不允许发送外部回评')
    }
  }
  if (binding.trustMode === 'observe') {
    return {
      allowed: false,
      binding,
      reasonCode: 'trust_mode_observe',
      reason: t('当前策略仅观察，不允许发送外部回评')
    }
  }
  if (binding.trustMode === 'off') {
    return {
      allowed: false,
      binding,
      reasonCode: 'trust_mode_off',
      reason: t('当前仓库信任模式已关闭，不允许发送外部回评')
    }
  }
  if ((binding.replyMode ?? 'draft') === 'off') {
    return {
      allowed: false,
      binding,
      reasonCode: 'reply_mode_off',
      reason: t('当前仓库已关闭外部回评，不允许发送外部回评')
    }
  }
  return { allowed: true, binding }
}
