import { TOOL_LABELS } from '../../../shared/agents'
import { providerName, repositoryLabel, sameRepository } from '../../../shared/github'
import { t } from '../../../shared/i18n'
import type {
  GithubTriggerBinding,
  ProjectDeliveryMode,
  ProjectRecord,
  ProjectRemoteInfo
} from '../../../shared/types'
import { repositorySearchText } from './automation-events'

export type WorkflowPlatformFilter = 'all' | 'manual' | 'github' | 'gitlab'
export type WorkflowEventFilter = 'all' | 'issue' | 'pr_mr' | 'comment' | 'ci'

export function deliveryModeRequiresWorktree(
  mode: ProjectDeliveryMode | null | undefined
): boolean {
  return mode === 'push' || mode === 'create_pr'
}

export function projectRequiresWorktree(
  target: Pick<ProjectRecord, 'deliveryMode'> | null | undefined
): boolean {
  return deliveryModeRequiresWorktree(target?.deliveryMode)
}

export function deliveryModeLabel(mode: ProjectDeliveryMode | null | undefined): string {
  if (mode === 'push') return t('自动 Commit & Push')
  if (mode === 'create_pr') return t('自动推送并创建 PR/MR')
  return t('无（仅保留本地改动）')
}

export function formatProjectRemoteBadge(remote: ProjectRemoteInfo | null | undefined): string | null {
  if (!remote) return null
  if (remote.provider === 'gitlab' && remote.host && remote.host !== 'gitlab.com') {
    return `GitLab (${remote.host}) · ${remote.repo}`
  }
  return `${remote.provider === 'gitlab' ? 'GitLab' : 'GitHub'} · ${remote.repo}`
}

export function summarizeProjectWorkflow(
  config: Pick<ProjectRecord, 'preRunPrompt' | 'executionSkill' | 'deliveryMode'> | null | undefined
): string[] {
  if (!config) return []
  const items: string[] = []
  if (config.executionSkill?.trim()) {
    items.push(t('技能：{0}', config.executionSkill.trim()))
  }
  if (config.preRunPrompt?.trim()) {
    items.push(t('含执行前补充 Prompt'))
  }
  items.push(t('执行后：{0}', deliveryModeLabel(config.deliveryMode)))
  return items
}

export function workflowDisplayName(binding: Pick<GithubTriggerBinding, 'name' | 'provider' | 'host' | 'repo'>): string {
  return binding.name?.trim() || repositoryLabel(binding)
}

export function workflowPlatform(binding: Pick<GithubTriggerBinding, 'provider'>): 'github' | 'gitlab' {
  return binding.provider === 'gitlab' ? 'gitlab' : 'github'
}

export function workflowEventBadges(
  binding: Pick<GithubTriggerBinding, 'provider' | 'listenIssues' | 'listenPrs' | 'listenComments' | 'listenCi'>
): string[] {
  const tags: string[] = []
  if (binding.listenIssues) tags.push('Issue')
  if (binding.listenPrs) tags.push(binding.provider === 'gitlab' ? 'MR' : 'PR')
  if (binding.listenComments) tags.push(t('评论'))
  if (binding.listenCi) tags.push(t('CI 失败'))
  return tags
}

/** Use the full project group so searching never changes an action's target label. */
export function workflowQualifier(binding: GithubTriggerBinding, siblings: readonly GithubTriggerBinding[]): string {
  const name = workflowDisplayName(binding)
  const matches = siblings.filter((other) => workflowDisplayName(other) === name)
  if (matches.length < 2) return ''

  const platform = matches.filter((other) => workflowPlatform(other) === workflowPlatform(binding))
  const repo = platform.filter((other) => sameRepository(other, binding))
  const parts: string[] = []
  if (platform.length < matches.length) parts.push(providerName(binding))
  if (repo.length < platform.length) parts.push(repositoryLabel(binding))
  if (repo.length > 1) {
    const triggers = workflowEventBadges(binding).join(' / ')
    parts.push(triggers || providerName(binding))
    const identical = repo.filter((other) => workflowEventBadges(other).join(' / ') === triggers)
    if (identical.length > 1) parts.push(`#${identical.findIndex((other) => other.id === binding.id) + 1}`)
  }
  return parts.join(' · ')
}

export function workflowMatchesEventFilter(
  binding: Pick<GithubTriggerBinding, 'listenIssues' | 'listenPrs' | 'listenComments' | 'listenCi'>,
  filter: WorkflowEventFilter
): boolean {
  if (filter === 'all') return true
  if (filter === 'issue') return Boolean(binding.listenIssues)
  if (filter === 'pr_mr') return Boolean(binding.listenPrs)
  if (filter === 'comment') return Boolean(binding.listenComments)
  return Boolean(binding.listenCi)
}

export function workflowMatchesSearch(binding: GithubTriggerBinding, query: string): boolean {
  return !query || [
    repositorySearchText(binding, binding.projectName),
    binding.name,
    binding.preRunPrompt,
    binding.executionSkill,
    binding.agentTool,
    binding.agentTool && TOOL_LABELS[binding.agentTool]
  ].some((text) => text?.toLowerCase().includes(query))
}
