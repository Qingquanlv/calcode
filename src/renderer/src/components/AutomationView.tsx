import { useCallback, useEffect, useState } from 'react'
import {
  AlertTriangle,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  SlidersHorizontal
} from 'lucide-react'
import { repositoryLabel } from '../../../shared/github'
import { t } from '../../../shared/i18n'
import type {
  CreateProjectInput,
  GithubAuthStatus,
  GithubAutomationSnapshot,
  GithubTriggerBinding,
  ProjectRecord,
  SaveProjectWorkflowInput
} from '../../../shared/types'
import { AutomationConnectionsList, GlobalRuntimeConfigForm } from './AutomationSettings'
import { OutboxDraftStrip } from './OutboxDraftStrip'
import {
  buildToggleAutoCalendarInput,
  isAutoCalendarEnabled,
  ProjectWorkflowSettings
} from './ProjectWorkflowSettings'
import { type AutomationToast, useAutomation } from './useAutomation'
import { WorkspaceSearch } from './WorkspaceSearch'
import { useToolbarPopover } from './useToolbarPopover'

export interface AutomationViewProps {
  nowMs: number
  onJumpToCalendar: (targetMs?: number) => void
  onJumpToTasks: (targetMs?: number) => void
  onOpenSession?: (sessionId: string, startAt?: number) => void
  onOpenMainChat: () => void
  onOpenTriageInbox?: () => void
  onToast: AutomationToast
  initialSnapshot?: GithubAutomationSnapshot | null
  initialProjects?: ProjectRecord[]
  initialPopoverOpen?: boolean
  initialExpandedLogIds?: readonly string[]
  openNewProjectRequest?: number
  onNewProjectRequestHandled?: () => void
}

export function AutomationView({
  nowMs,
  onJumpToCalendar,
  onOpenTriageInbox,
  onToast,
  initialSnapshot,
  initialProjects,
  initialPopoverOpen = false,
  initialExpandedLogIds,
  openNewProjectRequest = 0,
  onNewProjectRequestHandled
}: AutomationViewProps) {
  const hook = useAutomation(onToast)
  const snapshot = initialSnapshot !== undefined ? initialSnapshot : hook.snapshot
  const loading = initialSnapshot !== undefined ? false : hook.loading
  const { pendingActions, runAction, refresh, retry } = hook
  const [searchQuery, setSearchQuery] = useState('')
  const [editingBinding, setEditingBinding] = useState<GithubTriggerBinding | 'new' | null>(null)
  const [newBindingProjectId, setNewBindingProjectId] = useState<string | null>(null)
  const [projects, setProjects] = useState<ProjectRecord[]>(initialProjects ?? [])
  const [checkedHosts, setCheckedHosts] = useState(new Map<string, GithubAuthStatus>())
  const runtimePopover = useToolbarPopover<HTMLDivElement>('right')

  const bindings = snapshot?.bindings ?? []
  const events = snapshot?.events ?? []
  const gitlabInstances = snapshot?.gitlabAuthStatuses ?? []
  const gitlabCom = checkedHosts.get('gitlab.com')
  const gitlabAuth = gitlabInstances[0] ?? (gitlabCom && { ...gitlabCom, host: 'gitlab.com' })
  const polling = pendingActions.has('poll')
  const togglingPause = pendingActions.has('pause')

  const refreshProjects = useCallback(async () => {
    if (initialProjects !== undefined) return
    try {
      const list = await window.api.listProjects()
      setProjects(list)
    } catch {
      // Keep last known projects list if IPC is unavailable or transient.
    }
  }, [initialProjects])

  useEffect(() => {
    void refreshProjects()
  }, [refreshProjects, snapshot?.lastPollAt, bindings.length])

  const handlePickProject = async () => {
    try {
      const picked = await window.api.pickProjectFolder()
      if (!picked) return
      setProjects((prev) => [picked, ...prev.filter((p) => p.id !== picked.id)])
      onToast(t('已添加本地项目：{0}', picked.name), 'success')
    } catch (err) {
      onToast(t('添加本地项目失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
    }
  }

  const handleSelectProjectDirectory = async (): Promise<string | null> => {
    try {
      return await window.api.selectProjectDirectory()
    } catch (err) {
      onToast(t('选择文件夹失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
      return null
    }
  }

  const handleCreateProject = async (input: CreateProjectInput): Promise<ProjectRecord | null> => {
    try {
      const created = await window.api.createProject(input)
      setProjects((prev) => [created, ...prev.filter((p) => p.id !== created.id)])
      onToast(t('已添加本地项目：{0}', created.name), 'success')
      return created
    } catch (err) {
      onToast(t('添加本地项目失败：{0}', err instanceof Error ? err.message : String(err)), 'error')
      return null
    }
  }

  const handleSaveProjectWorkflow = (input: SaveProjectWorkflowInput) =>
    runAction(`save-project:${input.projectId}`, async () => {
      const updated = await window.api.saveProjectWorkflow(input)
      if (!updated) throw new Error(t('未找到对应本地项目'))
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? updated : p)))
      onToast(t('已保存「{0}」的工作流配置', updated.name), 'success')
    })

  const handleDeleteProject = async (project: ProjectRecord) => {
    if (!window.confirm(t('确定移除本地项目「{0}」？已关联的外部仓库监听会保留但解除项目绑定，本地代码目录不会被删除。', project.name))) {
      return
    }
    await runAction(`delete-project:${project.id}`, async () => {
      const res = await window.api.deleteProject(project.id)
      if (!res.ok) throw new Error(t('移除本地项目失败'))
      setProjects((prev) => prev.filter((p) => p.id !== project.id))
      onToast(t('已移除本地项目：{0}', project.name), 'info')
    })
  }

  const handlePollNow = (binding?: GithubTriggerBinding) => runAction('poll', async () => {
    const res = await window.api.pollGithubNow(binding?.id)
    const source = binding ? repositoryLabel(binding) : t('仓库')
    if (res.errors.length > 0) {
      onToast(t('{0} 拉取异常（新增 {1} 条）· {2}', source, res.newEvents, res.errors[0]), 'info')
    } else {
      onToast(
        res.newEvents > 0
          ? t('{0} 拉取完成，发现 {1} 条新事件（已确定性路由 {2} 次）', source, res.newEvents, res.dispatched)
          : t('{0} 拉取完成，暂无新事件', source),
        'success'
      )
    }
  })

  const handleTogglePause = () => runAction('pause', async () => {
    if (!snapshot) return false
    const config = await window.api.saveAutomationConfig({ dispatchPaused: !snapshot.config.dispatchPaused })
    onToast(config.dispatchPaused ? t('已暂停自动派发（已排期任务将保持排队等待）') : t('已恢复自动派发'), 'info')
  })

  const handleToggleAutoCalendar = (binding: GithubTriggerBinding, enabled: boolean) =>
    runAction(`toggle:${binding.id}`, async () => {
      await window.api.saveGithubBinding(buildToggleAutoCalendarInput(binding, enabled))
      onToast(
        enabled
          ? t('已开启「{0}」自动在日历上创建日程', repositoryLabel(binding))
          : t('已关闭「{0}」自动建日程，可在主会话聊天中随时拉取排期', repositoryLabel(binding)),
        'info'
      )
    })

  const handleDeleteBinding = async (binding: GithubTriggerBinding) => {
    if (!window.confirm(t('移除「{0}」的绑定并停止监听新事件？', repositoryLabel(binding)))) return
    await runAction(`delete:${binding.id}`, async () => {
      await window.api.deleteGithubBinding(binding.id)
      setEditingBinding((prev) => (prev && prev !== 'new' && prev.id === binding.id ? null : prev))
      onToast(t('已移除仓库绑定：{0}', repositoryLabel(binding)), 'info')
    })
  }

  const autoEnabledBindingCount = bindings.filter(isAutoCalendarEnabled).length
  const interruptedExecutions = (snapshot?.executions ?? []).filter(
    (ex) => ex.automation.status === 'interrupted'
  ).length
  const activeSlotCount = snapshot?.queue.runningGlobal ?? 0
  const maxSlotCount = Math.max(1, snapshot?.queue.maxGlobalRunning ?? 3)

  const disconnected = [
    !snapshot?.authStatus.authenticated && bindings.some((b) => b.provider !== 'gitlab') && 'GitHub',
    gitlabInstances.some((s) => !s.authenticated) && 'GitLab'
  ].filter(Boolean).join(' / ')
  const settingsLabel = t('连接状态与全局并发设置')

  return (
    <div className="@container flex-1 flex flex-col min-w-0 h-full overflow-hidden bg-white rounded-tl-xl border-t border-l border-[#E2E4E8]">
      <header className="shrink-0 min-h-12 px-3 py-2 border-b border-[#EBEDF0] bg-white flex flex-wrap items-center gap-x-3 gap-y-2 select-none">
        <div className="shrink-0">
          <h1 className="text-[15px] font-semibold tracking-tight text-text-primary">{t('自动化')}</h1>
        </div>

        <WorkspaceSearch
          className="flex-1 min-w-[192px] max-w-[220px]"
          label={t('搜索仓库或项目')}
          value={searchQuery}
          onChange={setSearchQuery}
        />

        <div className="flex flex-wrap items-center justify-end gap-1 ml-auto [&>button]:shrink-0">
          <button
            type="button"
            disabled={togglingPause || !snapshot}
            onClick={() => void handleTogglePause()}
            className={`h-7 px-2 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 ${
              snapshot?.config.dispatchPaused
                ? 'bg-[#FFF7ED] text-[#C2410C] hover:bg-[#FFEDD5]'
                : 'text-text-secondary hover:text-text-primary hover:bg-canvas'
            }`}
          >
            {snapshot?.config.dispatchPaused ? (
              <>
                <Play className="w-3 h-3" />
                <span>{t('恢复派发')}</span>
              </>
            ) : (
              <>
                <Pause className="w-3 h-3" />
                <span>{t('暂停派发')}</span>
              </>
            )}
          </button>

          <button
            type="button"
            disabled={polling || autoEnabledBindingCount === 0}
            title={snapshot && autoEnabledBindingCount === 0 ? t('请先开启至少一个仓库的「自动在日历上创建日程」') : undefined}
            onClick={() => void handlePollNow()}
            className="h-7 px-2 rounded-md text-xs font-medium text-text-secondary hover:text-text-primary hover:bg-canvas inline-flex items-center gap-1.5 transition-colors cursor-pointer disabled:cursor-default disabled:text-text-muted"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${polling ? 'animate-spin' : ''}`} />
            <span>{polling ? t('拉取中...') : t('拉取全部')}</span>
          </button>

          {snapshot && (
            <div className="relative shrink-0">
              <button
                {...runtimePopover.trigger}
                aria-expanded={initialPopoverOpen || runtimePopover.open}
                aria-label={settingsLabel}
                aria-description={disconnected ? t('{0} 未连接', disconnected) : undefined}
                aria-haspopup="dialog"
                title={settingsLabel}
                className="h-7 px-1.5 rounded-md text-xs text-text-secondary hover:bg-canvas inline-flex items-center gap-1.5 cursor-pointer aria-expanded:bg-canvas"
              >
                {disconnected && (
                  <span className="inline-flex items-center gap-1 text-[#9A3412]">
                    <AlertTriangle className="size-3.5" />
                    {t('{0} 未连接', disconnected)}
                  </span>
                )}
                <SlidersHorizontal className="size-4" />
              </button>

              <div
                {...runtimePopover.panel}
                role="dialog"
                aria-label={settingsLabel}
                className={`${initialPopoverOpen ? 'block mt-2' : ''} fixed inset-auto m-0 w-[340px] max-w-[calc(100vw-16px)] max-h-[calc(100vh-16px)] overflow-y-auto bg-white border border-[#DEE0E3] rounded-xl shadow-xl p-3.5 space-y-3.5 text-xs`}
              >
                <div className="space-y-2">
                  <div className="font-semibold text-[#1F2329]">{t('代码平台连接')}</div>
                  <AutomationConnectionsList
                    snapshot={snapshot}
                    checkedHosts={checkedHosts}
                    onCheckedHost={(host, status) =>
                      setCheckedHosts((prev) => new Map(prev).set(host, status))
                    }
                    onToast={onToast}
                    pendingActions={pendingActions}
                    runAction={runAction}
                    compact
                  />
                </div>
                <div className="pt-2.5 border-t border-[#F0F1F4] space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-text-primary">{t('并发上限与轮询周期')}</span>
                    <span className="tabular-nums text-text-secondary">{t('并发 {0}/{1}', activeSlotCount, maxSlotCount)}</span>
                  </div>
                  <GlobalRuntimeConfigForm
                    config={snapshot.config}
                    onToast={onToast}
                    pendingActions={pendingActions}
                    runAction={runAction}
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </header>

      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {loading ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2.5 text-xs text-text-secondary">
            <Loader2 className="size-5 animate-spin text-primary" />
            <span>{t('正在加载自动化工作台...')}</span>
          </div>
        ) : !snapshot ? (
          <div className="flex flex-col items-center justify-center gap-2 py-20 text-xs text-[#646A73]">
            <AlertTriangle className="size-5 text-[#B45309]" />
            <span>{t('未能加载自动化数据')}</span>
            <button
              type="button"
              onClick={retry}
              className="mt-1 h-[30px] px-3.5 rounded-lg bg-[#245BDB] text-white font-medium hover:bg-[#3370FF] cursor-pointer"
            >
              {t('重新加载')}
            </button>
          </div>
        ) : (
          <>
            {/* Contextual Alerts Strip (only rendered when paused / interrupted / draft outbox exists) */}
            {(snapshot.config.dispatchPaused || interruptedExecutions > 0 || (snapshot.outbox ?? []).length > 0) && (
              <div className="shrink-0 max-h-[40%] overflow-y-auto border-b border-[#EBEDF0] p-2 space-y-2">
                {snapshot.config.dispatchPaused && (
                  <div className="flex items-center justify-between gap-3 px-4 py-2 rounded-md bg-[#FFF7ED] border border-[#FED7AA] text-xs text-[#9A3412]">
                    <div className="flex items-center gap-2">
                      <Pause className="size-4 shrink-0" />
                      <span>{t('自动派发已暂停。到点任务会排队等待恢复，新事件不会自动建日程。')}</span>
                    </div>
                    <button
                      type="button"
                      disabled={togglingPause}
                      onClick={() => void handleTogglePause()}
                      className="shrink-0 h-7 px-3 rounded-lg bg-[#EA580C] hover:bg-[#C2410C] text-white font-medium cursor-pointer disabled:opacity-50"
                    >
                      {t('立即恢复')}
                    </button>
                  </div>
                )}

                {interruptedExecutions > 0 && (
                  <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 rounded-md bg-[#FFFBEB] border border-[#FDE68A] text-xs text-[#92400E]">
                    <div className="flex items-center gap-2">
                      <AlertTriangle className="size-4 shrink-0" />
                      <span>{t('上次退出时部分任务可能已经执行，系统未自动重试。')}</span>
                    </div>
                    {onOpenTriageInbox && (
                      <button
                        type="button"
                        onClick={onOpenTriageInbox}
                        className="font-medium underline cursor-pointer"
                      >
                        {t('前往待办收件箱核查（{0}）', interruptedExecutions)}
                      </button>
                    )}
                  </div>
                )}

                <OutboxDraftStrip
                  items={snapshot.outbox ?? []}
                  bindings={snapshot.bindings}
                  onUpdated={refresh}
                  onToast={onToast}
                />
              </div>
            )}

            <ProjectWorkflowSettings
              projects={projects}
              bindings={bindings}
              events={events}
              executions={snapshot.executions}
              searchQuery={searchQuery}
              nowMs={nowMs}
              polling={polling}
              pendingActions={pendingActions}
              editingBinding={editingBinding}
              newBindingProjectId={newBindingProjectId}
              account={snapshot.authStatus.authenticated ? snapshot.authStatus.account : null}
              gitlabAuth={gitlabAuth}
              runAction={runAction}
              onToast={onToast}
              initialExpandedLogIds={initialExpandedLogIds}
              openNewProjectRequest={openNewProjectRequest}
              onNewProjectRequestHandled={onNewProjectRequestHandled}
              onPickProject={handlePickProject}
              onSelectProjectDirectory={handleSelectProjectDirectory}
              onCreateProject={handleCreateProject}
              onSaveProjectWorkflow={handleSaveProjectWorkflow}
              onDeleteProject={handleDeleteProject}
              onOpenBindingEditor={(target = 'new', defaultProjectId = null) => {
                setNewBindingProjectId(target === 'new' ? defaultProjectId : null)
                setEditingBinding(target)
              }}
              onCloseBindingEditor={() => {
                setNewBindingProjectId(null)
                setEditingBinding(null)
              }}
              onDeleteBinding={handleDeleteBinding}
              onToggleAutoCalendar={handleToggleAutoCalendar}
              onPollNow={(b) => void handlePollNow(b)}
              onJumpToCalendar={onJumpToCalendar}
            />
          </>
        )}
      </div>
    </div>
  )
}
