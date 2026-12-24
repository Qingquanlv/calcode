import { redactSecrets } from './secret-redaction'
import { t } from '../../shared/i18n'
import { isDeepStrictEqual } from 'node:util'
import { githubThreadKey, repositoryKey, sameRepository } from '../../shared/github'
import type {
  CalendarEventAutomation,
  GithubTriggerBinding,
  GithubTriggerEvent
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import type { RawGithubPolledEvent } from './github-trigger-source'

// An issue and its comments share a ticket. CI threads are branches, so a
// distinct failure revision must remain eligible even if the last one is open.
export function ticketRef(event: Pick<RawGithubPolledEvent, 'kind' | 'externalId' | 'threadId'>) {
  return event.kind === 'ci' ? event.externalId : event.threadId
}

export function ticketKey(event: RawGithubPolledEvent) {
  return githubThreadKey(ticketRef(event))
}

export function ticketTask(cache: AppCacheDb, event: GithubTriggerEvent, binding: GithubTriggerBinding) {
  return cache.findOpenTaskBySourceRef(ticketRef(event), binding.projectId, binding.provider)
}

/** Resolve the original ticket before falling back to a PR or local project shared by several hosts. */
export function findSubtaskBinding(
  cache: AppCacheDb,
  automation: CalendarEventAutomation
): GithubTriggerBinding | null {
  if (automation.bindingId) {
    return cache.getGithubBinding(automation.bindingId)
  }
  const bindings = cache.listGithubBindings()
  // Keep the optional GitLab port while stripping #issue, !MR or :ci:revision.
  const source = automation.sourceRef?.toLowerCase().match(/^(?:gitlab:[^/]+\/)?[^#!:]+/)?.[0]
  if (source?.startsWith('gitlab:')) {
    // A removed instance must never redirect a reply to another binding.
    return bindings.find((b) => repositoryKey(b).toLowerCase() === source) ?? null
  }

  const provider =
    automation.sourceKind && automation.sourceKind !== 'manual'
      ? automation.sourceKind
      : automation.prProvider
  const repo = source?.includes('/') ? source : automation.prRepo?.toLowerCase()
  const url = automation.sourceUrl || automation.prUrl
  const host = url && URL.parse(url)?.host
  const candidates = bindings.filter((b) =>
    (!provider || (b.provider ?? 'github') === provider) &&
    (!repo || b.repo.toLowerCase() === repo) &&
    (!host || (b.host ?? 'github.com') === host)
  )
  if (repo && candidates.length === 1) return candidates[0]
  const local = candidates.filter((b) =>
    (automation.projectId && b.projectId === automation.projectId) ||
    (automation.projectPath && b.projectPath?.toLowerCase() === automation.projectPath.toLowerCase())
  )
  return local.length === 1 ? local[0] : null
}

/** Minimal concurrency guard: blocks while another event on the same thread is actively evaluating. */
export function evaluatingConflict(
  cache: AppCacheDb,
  event: GithubTriggerEvent
): { error: string } | null {
  if (event.kind === 'ci') return null
  const history = cache.listGithubThreadEvents(event.threadId)
  const prior = history.filter((item) => item.id !== event.id && !item.mergedIntoEventId)
  if (prior.some((item) => item.status === 'evaluating')) {
    return { error: t('同一工单正在评估，请等待结果后再处理这条补充消息。') }
  }
  return null
}

/** A failed reply does not undo a committed schedule or make it safe to retry. */
export function recordDispatchFailure(
  cache: AppCacheDb,
  eventId: string,
  error: string,
  opts?: { preserveObserving?: boolean }
) {
  const event = cache.getGithubTriggerEvent(eventId)
  if (event?.status !== 'evaluating') return event
  const detail = redactSecrets(error).slice(0, 220)
  if (opts?.preserveObserving) {
    return cache.updateGithubTriggerEvent(eventId, {
      status: 'observing',
      decisionOutcome: 'observe',
      decisionReason: t('主会话分发失败：{0}', detail)
    })
  }
  const count = event.calendarEventIds.length
  return cache.updateGithubTriggerEvent(eventId, {
    status: count ? 'scheduled' : 'failed',
    decisionOutcome: count ? 'accept' : 'failed',
    decisionReason: count
      ? t('已保存 {0} 项日程，主会话后续处理中断：{1}', count, detail)
      : t('主会话分发失败：{0}', detail)
  })
}

// The poll cursor is bookkeeping. Changes to the repository, permissions or
// execution settings do invalidate queued work, even within the same millisecond.
function bindingSettings(binding: GithubTriggerBinding) {
  const { lastPollAt, lastCiStateJson, lastError, updatedAt, ...settings } = binding
  return { ...settings, repo: settings.repo.toLowerCase() }
}

export function sameBindingSettings(a: GithubTriggerBinding, b: GithubTriggerBinding): boolean {
  return isDeepStrictEqual(bindingSettings(a), bindingSettings(b))
}

export function currentTicketBinding(
  cache: AppCacheDb, event: GithubTriggerEvent, binding: GithubTriggerBinding
): GithubTriggerBinding {
  const current = cache.getGithubBinding(event.bindingId)
  if (!current || !sameRepository(current, event) || !sameBindingSettings(current, binding)) {
    throw new Error(t('仓库绑定或准入规则已变更，请核查后重试'))
  }
  return current
}
