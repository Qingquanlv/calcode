import { t } from '../../../shared/i18n'
import { isWindowsPlatform } from '../../../shared/platform'
import { useEffect, useState } from 'react'
import {
  AlertCircle, CheckCircle2, FolderPlus, RefreshCw, ShieldCheck, Sliders, X
} from 'lucide-react'
import type {
  AgentLaunchOption,
  GithubAuthStatus,
  GithubAutomationConfig,
  GithubAutomationSnapshot,
  GithubReplyMode,
  GithubRepoSummary,
  GithubTriggerBinding,
  GithubTrustMode,
  ProjectDeliveryMode,
  ProjectRecord,
  RepositoryProvider
} from '../../../shared/types'
import { AgentLauncherPicker } from './AgentLauncherPicker'
import { ExecutionSkillPicker } from './ExecutionSkillPicker'
import { useExecutionSkills } from '../hooks/useExecutionSkills'
import { gitlabLoginCommand, normalizeGitlabHost, providerName, repositoryLabel } from '../../../shared/github'
import { automationConnections, bindingDraft, bindingInput, changeBindingSource, type BindingDraft } from '../utils/automation-binding'
import { deliveryModeLabel, deliveryModeRequiresWorktree } from '../utils/project-workflow'
import type { AutomationActions, AutomationToast } from './useAutomation'
import { useSettingsStore } from '../stores/settings-store'

export interface AutomationConnectionsListProps extends AutomationActions {
  snapshot: GithubAutomationSnapshot
  checkedHosts: ReadonlyMap<string, GithubAuthStatus>
  onCheckedHost: (host: string, status: GithubAuthStatus) => void
  onToast: AutomationToast
  compact?: boolean
}

export function AutomationConnectionsList({
  snapshot,
  checkedHosts,
  onCheckedHost,
  onToast,
  pendingActions,
  runAction,
  compact = false
}: AutomationConnectionsListProps) {
  const handleRefreshAuth = (host: string) => runAction(`auth:${host}`, async () => {
    const status = host ? await window.api.checkGitlabAuth(host) : await window.api.checkGithubAuth()
    if (host) onCheckedHost(host, status)
    const name = host || 'GitHub'
    onToast(
      status.authenticated
        ? t('{0} 已登录（@{1}）', name, status.account)
        : status.error || t('{0} 未连接', name),
      status.authenticated ? 'success' : 'error'
    )
  })

  return (
    <div className="space-y-2">
      {automationConnections(snapshot, checkedHosts).map(({ host, name, cli, status }) => {
        const checking = pendingActions.has(`auth:${host}`)
        const login = host ? gitlabLoginCommand(host) : 'gh auth login'
        const isWin = isWindowsPlatform()
        const connectionError = status?.installed === false
          ? host
            ? isWin
              ? t('未检测到 glab，请先安装 GitLab CLI（winget install GLab.GLab）')
              : t('未检测到 glab，请先安装 GitLab CLI（brew install glab）')
            : isWin
              ? t('未检测到本机 gh CLI，请先执行 winget install GitHub.cli && gh auth login')
              : t('未检测到本机 gh CLI，请先执行 brew install gh && gh auth login')
          : status?.error
        return (
          <div
            key={cli + host}
            className={`text-xs text-[#4E5969] bg-[#FAFBFD] border border-[#EBEDF0] rounded-lg flex items-center justify-between gap-2 ${
              compact ? 'p-2.5' : 'p-3'
            }`}
          >
            <div className="min-w-0 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                <strong className="text-[#1F2329]">{name}</strong>
                {host && <span className="text-[#646A73]">{host}</span>}
                {status?.authenticated && (
                  <span className="inline-flex items-center gap-1 text-[#15803D]">
                    <CheckCircle2 className="w-3.5 h-3.5" />@{status.account}
                  </span>
                )}
              </div>
              {!status?.authenticated && (
                <div className="text-[11px]">
                  {connectionError && (
                    <p className="flex items-center gap-1 text-[#B45309]">
                      <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                      <span className="break-words">{connectionError}</span>
                    </p>
                  )}
                  {!connectionError?.includes(login) && (
                    <span>{t('在终端运行')} <code>{login}</code> {t('后检测连接')}</span>
                  )}
                </div>
              )}
              {!compact && !!status?.scopes.length && (
                <div className="text-[11px] text-[#8F959E]">{t('权限 {0}', status.scopes.join(', '))}</div>
              )}
            </div>
            <button
              type="button"
              disabled={checking}
              onClick={() => void handleRefreshAuth(host)}
              aria-label={t('检测 {0} 的 {1} 登录状态', host || name, cli)}
              className="shrink-0 h-[26px] px-2 rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[11px] text-[#4E5969] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`w-3 h-3 ${checking ? 'animate-spin' : ''}`} />
              <span>{status ? t('重新检测') : t('检测连接')}</span>
            </button>
          </div>
        )
      })}
    </div>
  )
}

export interface GlobalRuntimeConfigFormProps extends AutomationActions {
  config: GithubAutomationConfig
  onToast: AutomationToast
  onSaved?: () => void
}

export function GlobalRuntimeConfigForm({
  config,
  onToast,
  pendingActions,
  runAction,
  onSaved
}: GlobalRuntimeConfigFormProps) {
  const savingConfig = pendingActions.has('config')
  const [draft, setDraft] = useState<Pick<Partial<GithubAutomationConfig>, 'maxGlobalRunning' | 'pollIntervalSec'>>({})
  const maxGlobalRunning = draft.maxGlobalRunning ?? config.maxGlobalRunning
  const pollIntervalSec = draft.pollIntervalSec ?? config.pollIntervalSec
  const dirty = Object.keys(draft).length > 0

  const handleSubmit = async () => {
    if (!dirty || savingConfig) return
    const saved = await runAction('config', async () => {
      await window.api.saveAutomationConfig({
        maxGlobalRunning: Math.max(1, Math.min(10, Math.round(maxGlobalRunning || 1))),
        pollIntervalSec: Math.max(30, Math.min(3600, Math.round(pollIntervalSec || 30)))
      })
      onToast(t('自动化配置已保存'), 'success')
    })
    if (saved) {
      setDraft({})
      onSaved?.()
    }
  }

  return (
    <form
      className="space-y-3 text-xs"
      onSubmit={(e) => {
        e.preventDefault()
        void handleSubmit()
      }}
    >
      <fieldset disabled={savingConfig} className="grid min-w-0 grid-cols-2 gap-2.5">
        <label className="space-y-1">
          <span className="font-medium text-[#646A73] block">{t('全局并行上限')}</span>
          <input
            type="number"
            min={1}
            max={10}
            required
            value={maxGlobalRunning || ''}
            onChange={(e) => setDraft((prev) => ({ ...prev, maxGlobalRunning: Number(e.target.value) }))}
            className="w-full h-[32px] px-2.5 bg-white border border-[#DEE0E3] rounded-lg tabular-nums"
          />
        </label>
        <label className="space-y-1">
          <span className="font-medium text-[#646A73] block">{t('轮询间隔（秒）')}</span>
          <input
            type="number"
            min={30}
            max={3600}
            required
            value={pollIntervalSec || ''}
            onChange={(e) => setDraft((prev) => ({ ...prev, pollIntervalSec: Number(e.target.value) }))}
            className="w-full h-[32px] px-2.5 bg-white border border-[#DEE0E3] rounded-lg tabular-nums"
          />
        </label>
      </fieldset>
      <div className="flex items-center justify-between gap-2 pt-2 border-t border-[#F0F1F4]">
        <span className="text-[11px] text-[#8F959E]">
          {t('达到并发上限后，任务会排队等待可用名额。')}
        </span>
        <div className="flex items-center gap-2 shrink-0">
          {dirty && (
            <button
              type="button"
              disabled={savingConfig}
              onClick={() => setDraft({})}
              className="text-[#646A73] hover:text-[#245BDB] cursor-pointer"
            >
              {t('撤销修改')}
            </button>
          )}
          <button
            type="submit"
            disabled={savingConfig || !dirty}
            className="h-[28px] px-3 rounded-md bg-[#245BDB] hover:bg-[#3370FF] text-white font-medium cursor-pointer disabled:opacity-50"
          >
            {savingConfig ? t('保存中...') : t('保存全局配置')}
          </button>
        </div>
      </div>
    </form>
  )
}

interface AutomationSettingsProps extends AutomationActions {
  active: boolean
  snapshot: GithubAutomationSnapshot
  query: string
  visibleBindings: GithubTriggerBinding[]
  editing: GithubTriggerBinding | 'new' | null
  onEdit: (target: GithubTriggerBinding | 'new' | null) => void
  clearSearch: () => void
  onToast: AutomationToast
}

export function AutomationSettings({
  active,
  snapshot,
  editing,
  onEdit,
  onToast,
  pendingActions,
  runAction
}: AutomationSettingsProps) {
  const [checkedHosts, setCheckedHosts] = useState(new Map<string, GithubAuthStatus>())
  const gitlabCom = checkedHosts.get('gitlab.com')
  const gitlabAuth = snapshot.gitlabAuthStatuses?.[0] ?? (gitlabCom && { ...gitlabCom, host: 'gitlab.com' })

  if (!active && !editing) return null
  return (
    <div hidden={!active} className="space-y-4">
      <section className="bg-white border border-[#E5E7EB] rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldCheck className="w-4 h-4 text-[#245BDB]" />
          <h3 className="text-[13px] font-semibold text-[#1F2329]">{t('代码平台连接')}</h3>
          <span className="text-[11px] text-[#8F959E]">
            {t('使用本机已登录的 CLI 访问仓库（开启自动建日程后按配置发起 PR 或外部回评）')}
          </span>
        </div>
        <AutomationConnectionsList
          snapshot={snapshot}
          checkedHosts={checkedHosts}
          onCheckedHost={(host, status) => setCheckedHosts((prev) => new Map(prev).set(host, status))}
          onToast={onToast}
          pendingActions={pendingActions}
          runAction={runAction}
        />
      </section>

      {editing && (
        <BindingEditor
          key={editing === 'new' ? 'new' : editing.id}
          binding={editing === 'new' ? undefined : editing}
          bindings={snapshot.bindings}
          account={snapshot.authStatus.authenticated ? snapshot.authStatus.account : null}
          gitlabAuth={gitlabAuth}
          onClose={() => onEdit(null)}
          onToast={onToast}
          pendingActions={pendingActions}
          runAction={runAction}
        />
      )}

      <section className="bg-white border border-[#E5E7EB] rounded-xl p-4 space-y-3">
        <div className="flex items-center gap-2">
          <Sliders className="w-4 h-4 text-[#245BDB]" />
          <h3 className="text-[13px] font-semibold text-[#1F2329]">{t('并发上限与轮询周期')}</h3>
        </div>
        <GlobalRuntimeConfigForm
          config={snapshot.config}
          onToast={onToast}
          pendingActions={pendingActions}
          runAction={runAction}
        />
      </section>
    </div>
  )
}

const DELIVERY_MODES: ReadonlyArray<ProjectDeliveryMode> = ['local_only', 'push', 'create_pr']

export interface BindingEditorProps extends AutomationActions {
  binding?: GithubTriggerBinding
  defaultProjectId?: string | null
  bindings: GithubTriggerBinding[]
  account: string | null
  gitlabAuth?: GithubAuthStatus & { host: string }
  initialProjects?: ProjectRecord[]
  embedded?: boolean
  allowDuplicateRepo?: boolean
  onSaved?: (saved: GithubTriggerBinding) => void
  onClose: () => void
  onToast: AutomationToast
}

export function syncBindingAutoCalendar(
  draft: BindingDraft,
  binding?: Pick<GithubTriggerBinding, 'enabled' | 'trustMode'>
): BindingDraft {
  if (!binding) return draft
  const enabled = Boolean(binding.enabled && binding.trustMode === 'auto')
  const trustMode: GithubTrustMode = enabled ? 'auto' : 'off'
  if (draft.enabled === enabled && draft.trustMode === trustMode) return draft
  return { ...draft, enabled, trustMode }
}

export function BindingEditor({
  binding,
  defaultProjectId = null,
  bindings,
  account,
  gitlabAuth,
  initialProjects = [],
  embedded = false,
  allowDuplicateRepo = false,
  onSaved,
  onClose,
  onToast,
  pendingActions,
  runAction
}: BindingEditorProps) {
  const [editingBinding, setEditingBinding] = useState(() => {
    const draft = bindingDraft(binding, defaultProjectId)
    if (!binding) {
      const targetProject = defaultProjectId
        ? initialProjects.find((p) => p.id === defaultProjectId)
        : undefined
      if (targetProject?.remoteSource) {
        const remote = targetProject.remoteSource
        const seeded = changeBindingSource(
          draft,
          remote.provider,
          remote.provider === 'gitlab' ? (remote.host || 'gitlab.com') : ''
        )
        return { ...seeded, repo: remote.repo, enabled: true, trustMode: 'auto' as const }
      }
      if (!account && gitlabAuth?.authenticated) {
        return changeBindingSource(draft, 'gitlab', gitlabAuth.host)
      }
    }
    return draft
  })
  useEffect(() => {
    if (!binding) return
    setEditingBinding((prev) => syncBindingAutoCalendar(prev, binding))
  }, [binding?.id, binding?.enabled, binding?.trustMode])
  const [projects, setProjects] = useState<ProjectRecord[]>(initialProjects)
  const [agentOptions, setAgentOptions] = useState<AgentLaunchOption[]>([])
  const { skills, loading: loadingSkills } = useExecutionSkills(editingBinding.projectId ?? null, true)
  const [repos, setRepos] = useState<GithubRepoSummary[]>([])
  const [loadingRepos, setLoadingRepos] = useState(false)
  const savingBinding = pendingActions.has('save-binding')
  const autoCalendarEnabled = Boolean(editingBinding.enabled && editingBinding.trustMode === 'auto')

  const settingsRevision = useSettingsStore((s) => s.settingsRevision)

  useEffect(() => {
    let active = true
    void window.api.listProjects()
      .then((items) => {
        if (active) setProjects((prev) => [...prev, ...items.filter((item) => !prev.some((p) => p.id === item.id))])
      })
      .catch(() => { if (active) onToast(t('未能加载本地项目，已保留当前绑定'), 'error') })
    return () => {
      active = false
    }
  }, [onToast])

  useEffect(() => {
    let active = true
    void window.api.getAgentLaunchOptions()
      .then((options) => { if (active) setAgentOptions(options) })
      .catch(() => { if (active) onToast(t('未能加载智能体选项'), 'error') })
    return () => {
      active = false
    }
  }, [settingsRevision, onToast])

  const selectedBindingProject = editingBinding.projectId
    ? projects.find((p) => p.id === editingBinding.projectId) ?? null
    : null
  const bindingProjectDefaultSkill = selectedBindingProject?.executionSkill?.trim() || null
  const inheritingBindingSkill = Boolean(bindingProjectDefaultSkill && editingBinding.executionSkill === null)

  const { provider, host } = editingBinding
  const worktreeLockedByDelivery = deliveryModeRequiresWorktree(editingBinding.deliveryMode)
  const gitlab = provider === 'gitlab'
  const platform = providerName(editingBinding)
  let loginCommand = ''
  if (gitlab) {
    try { loginCommand = gitlabLoginCommand(host) } catch { /* Host is still being typed. */ }
  }
  const [repoRefresh, setRepoRefresh] = useState(0)

  function selectSource(next: RepositoryProvider, server = '') {
    setRepoRefresh(0)
    setRepos([])
    setEditingBinding((prev) => changeBindingSource(prev, next, server))
  }

  useEffect(() => {
    if (!repoRefresh && (binding || gitlab || !account)) {
      setLoadingRepos(false)
      return
    }
    let active = true
    setLoadingRepos(true)
    setRepos([])
    const load = async () => {
      const server = gitlab ? normalizeGitlabHost(host) : undefined
      if (server) {
        const status = await window.api.checkGitlabAuth(server)
        if (!active) return
        if (!status.authenticated) {
          onToast(status.error || t('请先登录该 GitLab 实例'), 'error')
          return
        }
        const login = status.account
        if (!binding && login) {
          setEditingBinding((prev) =>
            prev.host === host && prev.provider === 'gitlab' && !prev.allowedHumansText
              ? { ...prev, allowedHumansText: login }
              : prev
          )
        }
      }
      const res = server ? await window.api.listGitlabRepos(server) : await window.api.listGithubRepos()
      if (!active) return
      setRepos(res.repos)
      if (!res.ok || !res.repos.length) {
        onToast(res.error || t('未拉取到 {0} 仓库，也可手动输入路径', platform), res.ok ? 'info' : 'error')
      }
    }
    void load().catch((err) => {
      if (active) onToast(t('获取仓库列表失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
    }).finally(() => {
      if (active) setLoadingRepos(false)
    })
    return () => { active = false }
  }, [binding, account, repoRefresh, onToast, gitlab, host, platform])

  const handlePickProjectFolderForBinding = async () => {
    try {
      const picked = await window.api.pickProjectFolder()
      if (!picked) return
      setProjects((prev) => [picked, ...prev.filter((p) => p.id !== picked.id)])
      setEditingBinding((prev) =>
        prev === editingBinding
          ? {
              ...prev,
              projectId: picked.id,
              executionSkill:
                prev.executionSkill === '' && !picked.executionSkill?.trim()
                  ? null
                  : prev.executionSkill
            }
          : prev
      )
    } catch (err) {
      onToast(t('选择项目失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
    }
  }

  const handleSaveBinding = async () => {
    let savedResult: GithubTriggerBinding | null = null
    const saved = await runAction('save-binding', async () => {
      const input = bindingInput(editingBinding, bindings, projects, {
        allowDuplicateRepo: allowDuplicateRepo || embedded
      })
      const savedBinding = await window.api.saveGithubBinding(input)
      savedResult = savedBinding
      if (!input.id && !savedBinding.allowedHumans.length) {
        onToast(t('工作流已保存，尚未获取登录账号。当前拦截所有用户消息，请登录后编辑白名单。'), 'info')
        return
      }
      onToast(t('已保存工作流：{0}', savedBinding.name || repositoryLabel(input)), 'success')
    })
    if (saved) {
      if (savedResult) onSaved?.(savedResult)
      else onClose()
    }
  }

  const applyWorkflowPreset = (preset: 'issue_fix' | 'pr_review_merge' | 'ci_heal') => {
    if (preset === 'issue_fix') {
      setEditingBinding((prev) => ({
        ...prev,
        name: t('Issue 自动修复并提 PR'),
        enabled: true,
        trustMode: 'auto',
        listenIssues: true,
        listenPrs: false,
        listenComments: false,
        listenCi: false,
        deliveryMode: 'create_pr',
        createWorktree: true,
        preRunPrompt: prev.preRunPrompt || t('在独立 Worktree 分支中精准修复该 Issue 并补充回归测试，本地自检通过后再交付。')
      }))
    } else if (preset === 'pr_review_merge') {
      setEditingBinding((prev) => ({
        ...prev,
        name: gitlab ? t('MR 自动 Review 并合并') : t('PR 自动 Review 并合并'),
        enabled: true,
        trustMode: 'auto',
        listenIssues: false,
        listenPrs: true,
        listenComments: false,
        listenCi: false,
        deliveryMode: 'local_only',
        preRunPrompt: prev.preRunPrompt || t('检出目标 PR/MR 深度审查 diff、边界条件与单测覆盖；本地校验通过且无阻断问题时执行合并，有问题则仅留评指出。')
      }))
    } else {
      setEditingBinding((prev) => ({
        ...prev,
        name: t('CI 失败自动修复'),
        enabled: true,
        trustMode: 'auto',
        listenIssues: false,
        listenPrs: false,
        listenComments: false,
        listenCi: true,
        deliveryMode: 'push',
        createWorktree: true,
        preRunPrompt: prev.preRunPrompt || t('拉取失败 CI 日志定位根因，做最小必要修复并跑通测试后推送回原分支。')
      }))
    }
  }

  return (
    <fieldset
      disabled={savingBinding}
      className={
        embedded
          ? 'flex-1 min-h-0 flex flex-col min-w-0 text-xs'
          : 'min-w-0 p-4 rounded-xl bg-[#FAFBFD] border border-[#DEE0E3] space-y-3.5 text-xs'
      }
    >
      {embedded ? (
        <div className="shrink-0 h-[62px] px-7 border-b border-[#F0F1F4] flex items-center justify-between gap-3 bg-white">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-[13px] text-[#8F959E]">
              {binding ? t('编辑工作流') : t('新建工作流')}
            </span>
            <span className="text-[#D0D3D8]">/</span>
            <h2 className="text-[16px] font-semibold tracking-[-0.015em] text-[#1F2329] truncate">
              {binding ? (binding.name || repositoryLabel(binding)) : t('配置触发来源与执行动作')}
            </h2>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="h-[32px] px-3.5 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#F5F6F7] text-[#4E5969] text-[13px] cursor-pointer"
            >
              {t('取消')}
            </button>
            <button
              type="button"
              disabled={savingBinding || !editingBinding.projectId}
              onClick={() => void handleSaveBinding()}
              className="h-[32px] px-4 rounded-lg bg-[#245BDB] hover:bg-[#1E4EC2] text-white text-[13px] font-medium cursor-pointer disabled:opacity-45"
            >
              {savingBinding ? t('保存中...') : t('保存')}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-between">
          <span className="font-semibold text-[#1F2329]">
            {binding ? t('编辑工作流 · {0}', binding.name || repositoryLabel(binding)) : t('新建工作流')}
          </span>
          <button
            type="button"
            aria-label={t('取消编辑仓库绑定')}
            onClick={onClose}
            className="text-[#8F959E] hover:text-[#1F2329] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      <div className={embedded ? 'flex-1 min-h-0 overflow-y-auto px-7 py-6 space-y-5 max-w-[820px]' : 'space-y-3.5'}>
      {!binding && (
        <div className="p-3 rounded-lg bg-[#FAFBFD] border border-[#EBEDF0] space-y-2">
          <span className="block text-[11px] font-medium text-[#646A73]">{t('快捷工作流模板（可选）')}</span>
          <div className="flex flex-wrap gap-1.5">
            <button
              type="button"
              onClick={() => applyWorkflowPreset('issue_fix')}
              className="h-[26px] px-2.5 rounded-md border border-[#DEE0E3] bg-white hover:border-[#245BDB] hover:text-[#245BDB] text-[11px] text-[#4E5969] cursor-pointer"
            >
              {t('Issue 自动修复并提 PR')}
            </button>
            <button
              type="button"
              onClick={() => applyWorkflowPreset('pr_review_merge')}
              className="h-[26px] px-2.5 rounded-md border border-[#DEE0E3] bg-white hover:border-[#245BDB] hover:text-[#245BDB] text-[11px] text-[#4E5969] cursor-pointer"
            >
              {gitlab ? t('MR 自动 Review 并合并') : t('PR 自动 Review 并合并')}
            </button>
            <button
              type="button"
              onClick={() => applyWorkflowPreset('ci_heal')}
              className="h-[26px] px-2.5 rounded-md border border-[#DEE0E3] bg-white hover:border-[#245BDB] hover:text-[#245BDB] text-[11px] text-[#4E5969] cursor-pointer"
            >
              {t('CI 失败自动修复')}
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 @min-[680px]:grid-cols-2 gap-3">
        <label className="space-y-1">
          <span className="block font-medium text-[#646A73]">{t('工作流名称（可选）')}</span>
          <input
            type="text"
            value={editingBinding.name}
            onChange={(e) => setEditingBinding({ ...editingBinding, name: e.target.value })}
            placeholder={t('例如：Issue 自动修复并提 PR / PR 自动 Review 并合并')}
            className="w-full h-[34px] px-3 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF]"
          />
        </label>
        <div className="space-y-1">
          <span className="block font-medium text-[#646A73]">{t('代码平台')}</span>
          <div className="inline-flex items-center gap-1 rounded-lg border border-[#E5E7EB] bg-[#F5F6F7] p-0.5">
            {(['github', 'gitlab'] as const).map((plat) => {
              const selected = provider === plat
              return (
                <button
                  key={plat}
                  type="button"
                  disabled={!!binding}
                  aria-pressed={selected}
                  onClick={() =>
                    plat === 'gitlab'
                      ? selectSource('gitlab', gitlabAuth?.host ?? 'gitlab.com')
                      : selectSource('github')
                  }
                  className={`h-[28px] px-3 rounded-md text-xs transition-colors cursor-pointer disabled:cursor-not-allowed ${
                    selected
                      ? 'bg-white text-[#245BDB] font-semibold shadow-2xs'
                      : 'text-[#646A73] hover:text-[#1F2329]'
                  }`}
                >
                  {plat === 'gitlab' ? 'GitLab' : 'GitHub'}
                </button>
              )
            })}
          </div>
        </div>
      </div>
      {gitlab && (
        <label className="block space-y-1">
          <span className="block font-medium text-[#646A73]">{t('GitLab 实例（主机名，可带端口）')}</span>
          <input
            type="text"
            value={host}
            placeholder={t('gitlab.com 或 gitlab.example.com:8443')}
            disabled={!!binding}
            onChange={(e) => selectSource('gitlab', e.target.value)}
            className="w-full h-[34px] px-3 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] disabled:bg-[#F5F6F7]"
          />
        </label>
      )}
      {binding && <p className="text-[11px] text-[#8F959E]">{t('如需切换平台或实例，请新增仓库绑定。')}</p>}
      {gitlab && !binding && (
        <p className="text-[11px] text-[#646A73]">
          {loginCommand
            ? <>{t('首次使用请运行')} <code>{loginCommand}</code> {t('登录，再拉取仓库或手动输入项目路径。')}</>
            : t('请输入 GitLab 主机名，可包含端口号。')}
        </p>
      )}
      <div className="grid grid-cols-1 @min-[680px]:grid-cols-2 gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <label htmlFor="automation-repo" className="font-medium text-[#646A73]">
              {gitlab ? t('GitLab 项目路径（支持子组）') : t('GitHub 仓库 (owner/repo)')}
            </label>
            <button
              type="button"
              disabled={loadingRepos}
              onClick={() => setRepoRefresh((prev) => prev + 1)}
              className="text-[11px] text-[#245BDB] hover:underline cursor-pointer"
            >
              {loadingRepos ? t('拉取中...') : t('从 {0} 拉取我的仓库', gitlab ? 'glab' : 'gh')}
            </button>
          </div>
          <input
            type="text"
            id="automation-repo"
            autoFocus
            value={editingBinding.repo}
            onChange={(e) => setEditingBinding({ ...editingBinding, repo: e.target.value })}
            placeholder={gitlab ? t('例如 team/platform/calcode') : t('例如 example-org/sample-app')}
            className="w-full h-[34px] px-3 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF]"
          />
          {repos.length > 0 && (
            <select
              value=""
              onChange={(e) => {
                const found = repos.find((r) => r.nameWithOwner === e.target.value)
                if (found) {
                  setEditingBinding({
                    ...editingBinding,
                    repo: found.nameWithOwner,
                    defaultBranch: found.defaultBranch || 'main'
                  })
                }
              }}
              className="w-full h-[30px] px-2 bg-white border border-[#E5E7EB] rounded-md text-[11px] text-[#4E5969]"
            >
              <option value="">{t('从 {0} 仓库选择…', platform)}</option>
              {repos.map((r) => (
                <option key={r.nameWithOwner} value={r.nameWithOwner}>
                  {r.nameWithOwner} {r.isPrivate ? '(Private)' : ''}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between">
            <label className="font-medium text-[#646A73]">
              {t('绑定本地项目文件夹')}
              <span className="text-[#DC2626] ml-0.5">*</span>
            </label>
            <button
              type="button"
              onClick={() => void handlePickProjectFolderForBinding()}
              className="inline-flex items-center gap-1 text-[11px] text-[#245BDB] hover:underline cursor-pointer"
            >
              <FolderPlus className="w-3 h-3" />
              <span>{t('从文件夹新增')}</span>
            </button>
          </div>
          <select
            required
            value={editingBinding.projectId ?? ''}
            onChange={(e) => {
              const nextProjectId = e.target.value || null
              const nextProject = nextProjectId ? projects.find((p) => p.id === nextProjectId) ?? null : null
              setEditingBinding({
                ...editingBinding,
                projectId: nextProjectId,
                executionSkill:
                  editingBinding.executionSkill === '' && !nextProject?.executionSkill?.trim()
                    ? null
                    : editingBinding.executionSkill
              })
            }}
            className="w-full h-[34px] px-2.5 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF]"
          >
            <option value="" disabled>{t('请选择本地项目文件夹')}</option>
            {binding?.projectId && !projects.some((p) => p.id === binding.projectId) && (
              <option value={binding.projectId}>
                {t('{0}（已保留）', binding.projectName || binding.projectPath || t('已绑定项目'))}
              </option>
            )}
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name} ({p.rootPath})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Single binary auto-calendar toggle */}
      <div className="p-3 rounded-lg bg-white border border-[#E5E7EB] space-y-1.5">
        <label className="inline-flex items-center gap-2.5 cursor-pointer select-none">
          <input
            type="checkbox"
            role="switch"
            aria-checked={autoCalendarEnabled}
            checked={autoCalendarEnabled}
            onChange={(e) => {
              const nextEnabled = e.target.checked
              setEditingBinding({
                ...editingBinding,
                enabled: nextEnabled,
                trustMode: nextEnabled ? 'auto' : 'off'
              })
            }}
            className="accent-[#245BDB] size-4"
          />
          <span className="font-semibold text-[#1F2329]">{t('自动在日历上创建日程')}</span>
          <span className="text-[11px] text-[#8F959E]">{t('开启后台 0-Token 轮询')}</span>
        </label>
        {!autoCalendarEnabled && (
          <p className="text-[11px] text-[#646A73] pl-6.5">
            {t('未开启自动建日程，可在主会话聊天中随时拉取 Issue/PR 排期')}
          </p>
        )}
      </div>

      <div className="grid grid-cols-1 @min-[680px]:grid-cols-2 gap-3">
        <div className="space-y-1">
          <label className="font-medium text-[#646A73]">{t('默认分支（Worktree / CI）')}</label>
          <input
            type="text"
            value={editingBinding.defaultBranch}
            onChange={(e) => setEditingBinding({ ...editingBinding, defaultBranch: e.target.value })}
            placeholder="main"
            className="w-full h-[34px] px-3 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF]"
          />
        </div>

        <div className="space-y-1">
          <label className="font-medium text-[#646A73]">{t('默认任务时长（分钟）')}</label>
          <input
            type="number"
            min={15}
            max={240}
            value={editingBinding.defaultDurationMin || ''}
            onChange={(e) =>
              setEditingBinding({
                ...editingBinding,
                defaultDurationMin: Number(e.target.value)
              })
            }
            className="w-full h-[34px] px-3 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF]"
          />
        </div>
      </div>

      <div className="space-y-1.5">
        <label className="font-medium text-[#646A73] block">{t('监听事件类型')}</label>
        <div className="flex flex-wrap gap-4">
          {([
            ['listenIssues', 'Issues'],
            ['listenPrs', gitlab ? 'Merge Requests' : 'Pull Requests'],
            ['listenComments', t('评论与行内评审意见')],
            ['listenCi', gitlab ? t('默认分支流水线失败') : t('默认分支 CI 失败')]
          ] as const).map(([key, label]) => (
            <label key={key} className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={editingBinding[key]}
                onChange={(e) => setEditingBinding({ ...editingBinding, [key]: e.target.checked })}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 @min-[680px]:grid-cols-3 gap-3">
        {([
          ['allowedHumansText', t('人类作者白名单（逗号分隔）'), editingBinding.id ? t('留空拦截全部用户') : t('留空默认仅本人')],
          ['allowedBotsText', t('Bot 白名单（留空默认拦截全部）'), gitlab ? t('如 project_123_bot') : t('如 dependabot[bot]')],
          ['labelsText', t('标签白名单（留空不限）'), t('如 bug, ai-ready')]
        ] as const).map(([key, label, placeholder]) => (
          <label key={key} className="space-y-1">
            <span className="font-medium text-[#646A73]">{label}</span>
            <input
              type="text"
              value={editingBinding[key]}
              onChange={(e) => setEditingBinding({ ...editingBinding, [key]: e.target.value })}
              placeholder={placeholder}
              className="w-full h-[34px] px-2.5 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF]"
            />
          </label>
        ))}
      </div>

      <div className="grid grid-cols-1 @min-[680px]:grid-cols-2 gap-3 pt-1">
        <div className="space-y-1">
          <label className="font-medium text-[#646A73]">{t('默认执行智能体')}</label>
          <AgentLauncherPicker
            options={agentOptions}
            value={editingBinding.agentSelection}
            onChange={(next) => setEditingBinding({ ...editingBinding, agentSelection: next })}
          />
          {editingBinding.agentSelection.agentTool === 'antigravity' && (
            <p className="text-[11px] text-[#646A73] leading-relaxed pt-0.5">
              {t('首次在该项目使用 AGY Client 时，请先在 AGY Client「Automations」中启用一次对应的 CalCode 桥接项。')}
            </p>
          )}
        </div>
        <div className="space-y-2 pt-5">
          {([
            ['autoCreateSession', t('到点自动创建智能体会话')],
            ['createWorktree', t('自动基于默认分支创建隔离 Worktree')]
          ] as const).map(([key, label]) => {
            const locked = key === 'createWorktree' && worktreeLockedByDelivery
            return (
              <label key={key} className={`flex items-center gap-2 ${locked ? 'cursor-not-allowed text-[#646A73]' : 'cursor-pointer'}`}>
                <input
                  type="checkbox"
                  disabled={locked}
                  checked={locked ? true : editingBinding[key]}
                  onChange={(e) => setEditingBinding({ ...editingBinding, [key]: e.target.checked })}
                />
                <span>{label}</span>
                {locked && (
                  <span className="px-1.5 py-0.5 rounded bg-[#EEF3FF] text-[#245BDB] text-[10px]">
                    {t('已由执行后补充动作锁定')}
                  </span>
                )}
              </label>
            )
          })}
        </div>
      </div>

      {/* Listener-scoped Execution Skill, Pre-run Prompt & Post-run Action */}
      <div className="p-3 rounded-lg bg-white border border-[#E5E7EB] space-y-3">
        <div className="space-y-1">
          <span className="block font-medium text-[#4E5969]">{t('执行技能（可选）')}</span>
          <ExecutionSkillPicker
            value={editingBinding.executionSkill === '' ? null : editingBinding.executionSkill}
            onChange={(next) =>
              setEditingBinding({
                ...editingBinding,
                executionSkill: next === null && bindingProjectDefaultSkill ? '' : next
              })
            }
            skills={skills}
            loading={loadingSkills}
            disabled={savingBinding}
            agentTool={editingBinding.agentSelection.agentTool}
            inheritOption={
              bindingProjectDefaultSkill
                ? {
                    active: inheritingBindingSkill,
                    label: t('跟随项目默认（{0}）', bindingProjectDefaultSkill),
                    resolvedSkillId: bindingProjectDefaultSkill,
                    onSelect: () => setEditingBinding({ ...editingBinding, executionSkill: null })
                  }
                : null
            }
            ariaLabel={t('执行技能（可选）')}
          />
        </div>

        <label className="block space-y-1">
          <span className="block font-medium text-[#4E5969]">{t('执行前补充 Prompt')}</span>
          <textarea
            rows={2}
            value={editingBinding.preRunPrompt}
            onChange={(e) => setEditingBinding({ ...editingBinding, preRunPrompt: e.target.value })}
            placeholder={t('可选：补充该监听来源的构建方式、自检要求或提交规范，将随运行时约束一起注入智能体')}
            className="w-full px-2.5 py-2 bg-white border border-[#DEE0E3] rounded-lg text-xs text-[#1F2329] outline-none focus:border-[#3370FF] resize-y"
          />
        </label>

        <div className="space-y-1.5">
          <span className="block font-medium text-[#4E5969]">{t('执行后补充动作')}</span>
          <div className="inline-flex flex-wrap items-center gap-1 rounded-lg border border-[#E5E7EB] bg-[#F5F6F7] p-0.5">
            {DELIVERY_MODES.map((mode) => {
              const selected = editingBinding.deliveryMode === mode
              return (
                <button
                  key={mode}
                  type="button"
                  aria-pressed={selected}
                  onClick={() =>
                    setEditingBinding({
                      ...editingBinding,
                      deliveryMode: mode,
                      createWorktree: deliveryModeRequiresWorktree(mode) ? true : editingBinding.createWorktree
                    })
                  }
                  className={`h-[28px] px-2.5 rounded-md text-[11.5px] transition-colors cursor-pointer ${
                    selected
                      ? 'bg-white text-[#245BDB] font-semibold shadow-2xs'
                      : 'text-[#646A73] hover:text-[#1F2329]'
                  }`}
                >
                  {deliveryModeLabel(mode)}
                </button>
              )
            })}
          </div>
          {worktreeLockedByDelivery && (
            <p className="text-[11px] text-[#646A73]">
              {t('开启自动推送或创建 PR/MR 后，该来源的新建任务将强制使用独立 Git Worktree，失败时停下等待人工处理。')}
            </p>
          )}
        </div>
      </div>

      <div className="p-3 rounded-lg bg-[#F8FAFC] border border-[#E5E7EB] space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="font-medium text-[#1F2329]">{t('外部 Issue / PR 回评策略（Outbox）')}</label>
          <select
            value={editingBinding.replyMode}
            onChange={(e) =>
              setEditingBinding({ ...editingBinding, replyMode: e.target.value as GithubReplyMode })
            }
            disabled={!autoCalendarEnabled}
            className="h-[30px] px-2.5 bg-white border border-[#DEE0E3] rounded-md text-xs text-[#1F2329] outline-none focus:border-[#3370FF] disabled:opacity-50"
          >
            <option value="auto">{t('自动发送（带幂等防重标记）')}</option>
            <option value="draft">{t('生成草稿（需人工审核点击发送）')}</option>
            <option value="off">{t('关闭外部回评')}</option>
          </select>
        </div>
        {!autoCalendarEnabled ? (
          <p className="text-[11px] text-[#8F959E]">
            {t('未开启「自动在日历上创建日程」，系统绝不会自动向外部仓库发表任何评论。')}
          </p>
        ) : (
          <div className="flex flex-wrap gap-4 text-[11px] text-[#4E5969]">
            {([
              ['replyOnAccept', t('接单确认回评')],
              ['replyOnAttention', t('需决策提问 / CI 熔断回评')],
              ['replyOnReady', t('交付 PR / 合并结果回评')]
            ] as const).map(([key, label]) => (
              <label key={key} className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={editingBinding[key]}
                  disabled={editingBinding.replyMode === 'off'}
                  onChange={(e) => setEditingBinding({ ...editingBinding, [key]: e.target.checked })}
                />
                <span>{label}</span>
              </label>
            ))}
          </div>
        )}
      </div>

      {!embedded && (
        <div className="pt-2 border-t border-[#EBEDF0] flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-[30px] px-3 rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#646A73] cursor-pointer"
          >
            {t('取消')}
          </button>
          <button
            type="button"
            disabled={savingBinding || !editingBinding.projectId}
            onClick={() => void handleSaveBinding()}
            className="h-[30px] px-4 rounded-md bg-[#245BDB] hover:bg-[#3370FF] text-white font-medium cursor-pointer disabled:opacity-50"
          >
            {savingBinding ? t('保存中...') : t('保存仓库绑定')}
          </button>
        </div>
      )}
      </div>
    </fieldset>
  )
}
