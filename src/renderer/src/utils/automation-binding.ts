import { t } from '../../../shared/i18n'
import type {
  GithubAuthStatus, GithubAutomationSnapshot, GithubTriggerBinding, GithubTriggerBindingInput, ProjectRecord, RepositoryProvider
} from '../../../shared/types'
import { normalizeGitlabHost, repositoryKey } from '../../../shared/github'
import { deliveryModeRequiresWorktree } from './project-workflow'

export function automationConnections(
  snapshot: Pick<GithubAutomationSnapshot, 'bindings' | 'authStatus' | 'gitlabAuthStatuses'>,
  checkedHosts?: ReadonlyMap<string, GithubAuthStatus>
) {
  const hosts = new Set(snapshot.bindings.filter(b => b.provider === 'gitlab').map(b => normalizeGitlabHost(b.host)))
  if (!hosts.size) hosts.add('gitlab.com')
  return [
    { host: '', name: 'GitHub', cli: 'gh', status: snapshot.authStatus },
    ...Array.from(hosts, host => ({
      host, name: 'GitLab', cli: 'glab',
      status: snapshot.gitlabAuthStatuses?.find(status => status.host === host) ?? checkedHosts?.get(host)
    }))
  ]
}

/** Only fields available in the editor. Poll cursors and history stay in the main process. */
export function bindingDraft(binding?: GithubTriggerBinding, defaultProjectId?: string | null) {
  const enabled = binding ? Boolean(binding.enabled && binding.trustMode === 'auto') : false
  return {
    id: binding?.id,
    name: binding?.name ?? '',
    provider: binding?.provider ?? 'github',
    host: binding?.provider === 'gitlab' ? normalizeGitlabHost(binding.host) : '',
    repo: binding?.repo ?? '',
    projectId: binding?.projectId ?? defaultProjectId ?? null,
    defaultBranch: binding?.defaultBranch || 'main',
    enabled,
    trustMode: (enabled ? 'auto' : 'off') as GithubTriggerBinding['trustMode'],
    listenIssues: binding?.listenIssues ?? true,
    listenPrs: binding?.listenPrs ?? true,
    listenComments: binding?.listenComments ?? true,
    listenCi: binding?.listenCi ?? true,
    labelsText: binding?.labels.join(', ') ?? '',
    // An empty new allowlist resolves the current CLI account at save time.
    allowedHumansText: binding?.allowedHumans.join(', ') ?? '',
    allowedBotsText: binding?.allowedBots.join(', ') ?? '',
    agentSelection: {
      agentTool: binding?.agentTool ?? null,
      agentModel: binding?.agentModel ?? null,
      agentEffort: binding?.agentEffort ?? null
    },
    autoCreateSession: binding?.autoCreateSession ?? true,
    createWorktree: binding?.createWorktree ?? true,
    preRunPrompt: binding?.preRunPrompt ?? '',
    executionSkill: binding?.executionSkill === '' ? '' : (binding?.executionSkill?.trim() || null),
    deliveryMode: binding?.deliveryMode ?? 'local_only',
    defaultDurationMin: binding?.defaultDurationMin ?? 45,
    ciUrgent: binding?.ciUrgent ?? true,
    autoSelectAgent: binding?.autoSelectAgent ?? true,
    replyMode: binding?.replyMode ?? 'draft',
    replyOnAccept: binding?.replyOnAccept ?? true,
    replyOnAttention: binding?.replyOnAttention ?? true,
    replyOnReady: binding?.replyOnReady ?? true
  }
}

export type BindingDraft = ReturnType<typeof bindingDraft>

/** A login and an allowlist are only meaningful on their original server. */
export function changeBindingSource(
  draft: BindingDraft,
  provider: RepositoryProvider,
  host: string
): BindingDraft {
  if (provider === draft.provider && host.trim().toLowerCase() === draft.host.trim().toLowerCase()) {
    return { ...draft, host }
  }
  return {
    ...draft, provider, host, repo: '', defaultBranch: 'main', enabled: false, trustMode: 'off',
    replyMode: 'draft',
    allowedHumansText: '', allowedBotsText: '', labelsText: ''
  }
}

function parseList(raw: string) {
  return [...new Set(raw.split(/[,，\n]/).map(value => value.trim()).filter(Boolean))]
}

export function bindingInput(
  draft: BindingDraft,
  bindings: GithubTriggerBinding[],
  projects: ProjectRecord[],
  options?: { allowDuplicateRepo?: boolean }
): GithubTriggerBindingInput {
  const { name, projectId, labelsText, allowedHumansText, allowedBotsText, agentSelection, host, preRunPrompt, executionSkill, deliveryMode, ...fields } = draft
  const repo = draft.repo.trim()
  const source = draft.provider === 'gitlab' ? { host: normalizeGitlabHost(host) } : {}
  const key = repositoryKey({ ...source, provider: draft.provider, repo }).toLowerCase()
  const existing = bindings.find(b => b.id === draft.id)
  if (draft.id && !existing) throw new Error(t('此仓库绑定已被移除，请取消编辑后重新添加'))
  if (!options?.allowDuplicateRepo && bindings.some(b => b.id !== draft.id && repositoryKey(b).toLowerCase() === key)) {
    throw new Error(t('该仓库已绑定，请编辑已有绑定'))
  }
  if (!Number.isInteger(draft.defaultDurationMin) || draft.defaultDurationMin < 15 || draft.defaultDurationMin > 240) {
    throw new Error(t('请输入 15 到 240 分钟之间的整数时长'))
  }
  if (!projectId) {
    throw new Error(t('请绑定本地项目文件夹'))
  }
  const selectedProject = projects.find(p => p.id === projectId) ?? null
  if (projectId !== existing?.projectId && !selectedProject) {
    throw new Error(t('项目目录已变化，请重新选择本地项目'))
  }
  const enabled = Boolean(fields.enabled)
  const input: GithubTriggerBindingInput = {
    ...fields,
    ...source,
    ...agentSelection,
    ...(name.trim() ? { name: name.trim() } : draft.id ? { name: null } : {}),
    ...(options?.allowDuplicateRepo ? { allowDuplicateRepo: true } : {}),
    enabled,
    trustMode: enabled ? 'auto' : 'off',
    createWorktree: deliveryModeRequiresWorktree(deliveryMode) ? true : fields.createWorktree,
    preRunPrompt: preRunPrompt.trim() || null,
    executionSkill:
      executionSkill === ''
        ? (selectedProject?.executionSkill?.trim() ? '' : null)
        : (executionSkill?.trim() || null),
    deliveryMode,
    repo,
    defaultBranch: draft.defaultBranch.trim() || 'main',
    labels: parseList(labelsText),
    allowedHumans: parseList(allowedHumansText),
    allowedBots: parseList(allowedBotsText)
  }

  if (projectId !== existing?.projectId || !existing) {
    if (!selectedProject) throw new Error(t('项目目录已变化，请重新选择本地项目'))
    input.projectId = selectedProject.id
    input.projectName = selectedProject.name
    input.projectPath = selectedProject.rootPath
  }
  return input
}
