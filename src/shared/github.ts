import { t } from './i18n'
import type { GithubTriggerRule, RepositorySource } from './types'

export const EVALUATION_RECOVERY = {
  scheduled: '上次评估中断，已保留现有排期，请检查是否有未排入的任务。',
  interrupted: '上次评估中断，已暂停自动派发。请检查主会话和日历，确认未排期后再重试。'
} as const

export function normalizeGitlabHost(input = 'gitlab.com'): string {
  const host = input.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/$/, '')
  const match = /^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/.exec(host)
  if (!match || match[1].length > 253 ||
      match[1].split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      (match[2] && (Number(match[2]) < 1 || Number(match[2]) > 65535))) {
    throw new Error(t('请输入有效的 GitLab 主机名，可带端口，如 gitlab.example.com:8443'))
  }
  return match[2] ? `${match[1]}:${Number(match[2])}` : match[1]
}

export function gitlabLoginCommand(host?: string): string {
  const server = normalizeGitlabHost(host)
  const [hostname, port] = server.split(':')
  return `glab auth login --hostname ${hostname}${port ? ` --api-host ${server}` : ''}`
}

/** Keep all historical GitHub keys unchanged and namespace GitLab by instance. */
export function repositoryKey(source: RepositorySource): string {
  const repo = source.repo.trim()
  const parts = repo.split('/')
  const gitlab = source.provider === 'gitlab'
  if (source.provider !== undefined && source.provider !== 'github' && !gitlab) throw new Error(t('未知仓库来源'))
  if (parts.length < 2 || (!gitlab && parts.length !== 2) ||
      parts.some(part => !/^[a-zA-Z0-9_.-]+$/.test(part) || part === '..' || part === '.')) {
    throw new Error(gitlab ? t('GitLab 项目路径需为 group/project，可包含子组') : t('仓库名称格式须为 owner/repo'))
  }
  return gitlab ? `gitlab:${normalizeGitlabHost(source.host)}/${repo}` : repo
}

export function parseRepositoryKey(value: string): RepositorySource {
  if (!value.startsWith('gitlab:')) return { provider: 'github', repo: value }
  const separator = value.indexOf('/')
  return { provider: 'gitlab', host: value.slice(7, separator), repo: value.slice(separator + 1) }
}

export function providerName(source: Pick<RepositorySource, 'provider'>) {
  return source.provider === 'gitlab' ? 'GitLab' : 'GitHub'
}

export function repositoryLabel(source: RepositorySource) {
  return source.provider === 'gitlab' ? `${source.host ?? 'gitlab.com'}/${source.repo}` : source.repo
}

export function sameRepository(a: RepositorySource, b: RepositorySource) {
  return repositoryKey(a).toLowerCase() === repositoryKey(b).toLowerCase()
}

/** Fold only the repository prefix. CI branch names and revisions remain case sensitive. */
export function githubThreadKey(threadId: string): string {
  return threadId.trim().replace(/^(?:gitlab:[^/]+\/[^#!:]+|[^/#:]+\/[^/#:]+)(?=[#!:])/, repo => repo.toLowerCase())
}

// Keep rule text stable for dispatch and persistence. Translate only unchanged built-ins for display.
export const DEFAULT_TRIGGER_RULES = [
  {
    id: 'rule-ci-fix',
    name: '默认分支 CI 失败修复',
    instruction: '默认分支 CI 检查失败时，优先接单并拆解为诊断与修复任务。',
    enabled: true
  },
  {
    id: 'rule-actionable-work',
    name: '明确开发/修复需求',
    instruction: '对明确提出代码修复、功能开发或评审修改意见的 Issue、PR 和 MR 接单。忽略纯寒暄或无明确执行目标的讨论。',
    enabled: true
  }
] as const satisfies readonly GithubTriggerRule[]

export function displayTriggerRule(rule: GithubTriggerRule): GithubTriggerRule {
  const builtin = DEFAULT_TRIGGER_RULES.find(item => item.id === rule.id)
  if (!builtin || builtin.name !== rule.name || builtin.instruction !== rule.instruction) return rule
  return { ...rule, name: t(builtin.name), instruction: t(builtin.instruction) }
}

export function extractThreadNumber(threadId: string): number | null {
  const match = /[#!](?<num>\d+)$/.exec(threadId.trim())
  const num = Number(match?.groups?.num)
  return Number.isSafeInteger(num) && num > 0 ? num : null
}
