import { useEffect, useMemo, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  CirclePause,
  CornerLeftUp,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Loader2,
  Pencil,
  Plus,
  Save,
  Server,
  Trash2
} from 'lucide-react'
import { providerName, repositoryKey, repositoryLabel, sameRepository } from '../../../shared/github'
import { t } from '../../../shared/i18n'
import type {
  CreateProjectInput,
  GithubAuthStatus,
  GithubAutomationExecutionItem,
  GithubTriggerBinding,
  GithubTriggerBindingInput,
  GithubTriggerEvent,
  ProjectRecord,
  RemoteDirectoryListResult,
  RemoteWorkerSummary,
  SaveProjectWorkflowInput
} from '../../../shared/types'
import {
  deliveryModeLabel,
  formatProjectRemoteBadge,
  workflowDisplayName,
  workflowEventBadges,
  workflowMatchesEventFilter,
  workflowMatchesSearch,
  workflowPlatform,
  workflowQualifier,
  type WorkflowEventFilter,
  type WorkflowPlatformFilter
} from '../utils/project-workflow'
import { BindingEditor } from './AutomationSettings'
import { ExecutionSkillPicker } from './ExecutionSkillPicker'
import { useExecutionSkills } from '../hooks/useExecutionSkills'
import { WorkflowDetails } from './WorkflowDetails'
import type { AutomationActions, AutomationToast } from './useAutomation'

const MAX_RECENT_TRIGGER_LOGS = 10
const EVENT_FILTER_KEYS: ReadonlyArray<Exclude<WorkflowEventFilter, 'all'>> = [
  'issue',
  'pr_mr',
  'comment',
  'ci'
]

export function isAutoCalendarEnabled(binding: Pick<GithubTriggerBinding, 'enabled' | 'trustMode'>): boolean {
  return Boolean(binding.enabled && binding.trustMode === 'auto')
}

export function buildToggleAutoCalendarInput(
  binding: GithubTriggerBinding,
  enabled: boolean
): GithubTriggerBindingInput {
  return {
    id: binding.id,
    allowDuplicateRepo: true,
    provider: binding.provider ?? 'github',
    ...(binding.provider === 'gitlab' ? { host: binding.host } : {}),
    repo: binding.repo,
    enabled,
    trustMode: enabled ? 'auto' : 'off'
  }
}

export type AutomationPanelView =
  | { kind: 'project'; projectId: string; editing: boolean }
  | { kind: 'new_project' }
  | { kind: 'flow'; projectId: string | null; flowId: string; editing: boolean }
  | { kind: 'new_flow'; projectId: string | null }

export interface ProjectWorkflowSettingsProps {
  projects: ProjectRecord[]
  bindings: GithubTriggerBinding[]
  events: GithubTriggerEvent[]
  executions?: GithubAutomationExecutionItem[]
  searchQuery: string
  nowMs: number
  polling: boolean
  pendingActions: Set<string>
  editingBinding?: GithubTriggerBinding | 'new' | null
  newBindingProjectId?: string | null
  account?: string | null
  gitlabAuth?: GithubAuthStatus & { host: string }
  runAction?: AutomationActions['runAction']
  onToast?: AutomationToast
  initialExpandedLogIds?: readonly string[]
  initialExpandedManualProjectIds?: readonly string[]
  initialRemoteWorkers?: RemoteWorkerSummary[]
  initialView?: AutomationPanelView | null
  openNewProjectRequest?: number
  onNewProjectRequestHandled?: () => void
  onPickProject: () => Promise<void>
  onSelectProjectDirectory?: () => Promise<string | null>
  onCreateProject?: (input: CreateProjectInput) => Promise<ProjectRecord | null>
  onSaveProjectWorkflow: (input: SaveProjectWorkflowInput) => Promise<boolean>
  onDeleteProject: (project: ProjectRecord) => Promise<void>
  onOpenBindingEditor: (target?: GithubTriggerBinding | 'new', defaultProjectId?: string | null) => void
  onCloseBindingEditor?: () => void
  onDeleteBinding?: (binding: GithubTriggerBinding) => void | Promise<unknown>
  onToggleAutoCalendar?: (binding: GithubTriggerBinding, enabled: boolean) => void | Promise<unknown>
  onPollNow: (binding: GithubTriggerBinding) => void
  onJumpToCalendar?: (targetMs?: number) => void
}

function folderBasename(dirPath: string): string {
  const cleaned = dirPath.trim().replace(/[\\/]+$/, '')
  const parts = cleaned.split(/[\\/]/)
  return parts[parts.length - 1] || cleaned
}

function eventsForBinding(
  binding: GithubTriggerBinding,
  allBindings: GithubTriggerBinding[],
  events: GithubTriggerEvent[]
): GithubTriggerEvent[] {
  const repoKeyLower = repositoryKey(binding).toLowerCase()
  const sameRepoCount = allBindings.filter(
    (other) => repositoryKey(other).toLowerCase() === repoKeyLower
  ).length
  const matched =
    sameRepoCount > 1
      ? events.filter((ev) => ev.bindingId === binding.id)
      : events.filter((ev) => ev.bindingId === binding.id || sameRepository(ev, binding))
  return [...matched]
    .sort((a, b) => b.eventAt - a.eventAt)
    .slice(0, MAX_RECENT_TRIGGER_LOGS)
}

function normalizeProjectPath(dirPath: string | null | undefined): string {
  return dirPath ? dirPath.trim().replace(/[\\/]+$/, '') : ''
}

function recentExecutionTimestamp(item: GithubAutomationExecutionItem): number {
  return item.automation.triggeredAt ?? item.startAt
}

function manualExecutionsForProject(
  project: ProjectRecord,
  executions: GithubAutomationExecutionItem[],
  nowMs: number
) {
  const recent: GithubAutomationExecutionItem[] = []
  const upcoming: GithubAutomationExecutionItem[] = []
  const projectRoot = normalizeProjectPath(project.rootPath)
  const projectNameLower = project.name.trim().toLowerCase()
  for (const item of executions) {
    const { automation } = item
    // Only exclude runs that already belong to an external trigger event shown under its repo workflow.
    if (item.sourceTriggerEventId) continue
    const matchesProject =
      automation.projectId === project.id ||
      (projectRoot !== '' && normalizeProjectPath(item.projectPath ?? automation.projectPath) === projectRoot) ||
      (projectNameLower !== '' && (item.projectName ?? automation.projectName ?? '').trim().toLowerCase() === projectNameLower)
    if (!matchesProject) continue
    // A future calendar block may already have been run manually or early.
    const state = automation.runState ?? automation.status
    const isUnstartedFuture =
      item.startAt > nowMs &&
      (state === 'pending' || state === 'queued' || state === 'blocked') &&
      automation.triggeredAt == null &&
      !automation.createdSessionId
    if (isUnstartedFuture) {
      upcoming.push(item)
    } else {
      recent.push(item)
    }
  }
  return {
    recent: recent.sort(
      (a, b) => recentExecutionTimestamp(b) - recentExecutionTimestamp(a) || b.startAt - a.startAt
    ),
    upcoming: upcoming.sort((a, b) => a.startAt - b.startAt)
  }
}

function resolveInitialView(props: ProjectWorkflowSettingsProps): AutomationPanelView | null {
  if (props.initialView !== undefined) return props.initialView
  if (props.openNewProjectRequest && props.openNewProjectRequest > 0) {
    return { kind: 'new_project' }
  }
  if (props.editingBinding === 'new') {
    return {
      kind: 'new_flow',
      projectId: props.newBindingProjectId ?? props.projects[0]?.id ?? null
    }
  }
  if (props.editingBinding) {
    return {
      kind: 'flow',
      projectId: props.editingBinding.projectId,
      flowId: props.editingBinding.id,
      editing: true
    }
  }
  if (props.initialExpandedManualProjectIds && props.initialExpandedManualProjectIds.length > 0) {
    return {
      kind: 'flow',
      projectId: props.initialExpandedManualProjectIds[0],
      flowId: 'manual',
      editing: true
    }
  }
  if (props.initialExpandedLogIds && props.initialExpandedLogIds.length > 0) {
    const targetId = props.initialExpandedLogIds[0]
    const targetBinding = props.bindings.find((b) => b.id === targetId)
    if (targetBinding) {
      return {
        kind: 'flow',
        projectId: targetBinding.projectId,
        flowId: targetBinding.id,
        editing: false
      }
    }
  }
  if (props.projects.length > 0) {
    return { kind: 'project', projectId: props.projects[0].id, editing: false }
  }
  if (props.bindings.length > 0) {
    return {
      kind: 'flow',
      projectId: props.bindings[0].projectId,
      flowId: props.bindings[0].id,
      editing: false
    }
  }
  return null
}

function ProjectWorkflows({ project, workflows, bindings, events, executions, nowMs, onSelect }: {
  project: ProjectRecord
  workflows: GithubTriggerBinding[]
  bindings: GithubTriggerBinding[]
  events: GithubTriggerEvent[]
  executions: GithubAutomationExecutionItem[]
  nowMs: number
  onSelect: (projectId: string, flowId: string) => void
}) {
  const [source, setSource] = useState<WorkflowPlatformFilter>('all')
  const [eventFilter, setEventFilter] = useState<WorkflowEventFilter>('all')
  const showFilters = workflows.length > 1
  const sources = new Set(workflows.map(workflowPlatform))
  const platform = showFilters && (source === 'manual' || source === 'all' || sources.has(source)) ? source : 'all'
  const bySource = workflows.filter((b) => platform === 'all' || workflowPlatform(b) === platform)
  const filter = showFilters && platform !== 'manual' ? eventFilter : 'all'
  const showManual = (platform === 'manual' || platform === 'all') && filter === 'all'
  const filtered = bySource.filter((b) => workflowMatchesEventFilter(b, filter))
  const labels = {
    issue: 'Issue',
    pr_mr: platform === 'gitlab' ? 'MR' : platform === 'github' ? 'PR' : 'PR / MR',
    comment: t('评论'),
    ci: t('CI 失败')
  }
  const selectClass = 'h-7 max-w-full px-1 bg-transparent rounded text-xs text-text-secondary cursor-pointer hover:bg-canvas'
  const row = (binding: GithubTriggerBinding | null) => {
    const id = binding?.id ?? 'manual'
    const name = binding ? workflowDisplayName(binding) : t('手动任务')
    const count = binding
      ? eventsForBinding(binding, bindings, events).length
      : manualExecutionsForProject(project, executions, nowMs).recent.length
    const description = binding
      ? [
          providerName(binding),
          name !== repositoryLabel(binding) && repositoryLabel(binding),
          ...workflowEventBadges(binding),
          binding.executionSkill?.trim() && t('技能：{0}', binding.executionSkill.trim())
        ].filter(Boolean).join(' · ')
      : [
          deliveryModeLabel('local_only'),
          project.executionSkill?.trim() && t('技能：{0}', project.executionSkill.trim()),
          project.preRunPrompt?.trim() && t('含执行前补充 Prompt')
        ].filter(Boolean).join(' · ')
    return (
      <button
        key={id}
        type="button"
        onClick={() => onSelect(project.id, id)}
        className="group w-full flex items-center justify-between gap-4 py-3 text-left text-[13px] cursor-pointer hover:bg-[#FAFBFC]"
      >
        <span className="min-w-0 flex flex-wrap items-baseline gap-x-3 gap-y-1 [overflow-wrap:anywhere]">
          <span className="font-medium">{name}</span>
          {binding && !isAutoCalendarEnabled(binding) && <span className="text-xs text-text-secondary">{t('已暂停')}</span>}
          <span className="text-xs text-text-secondary">{description}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1 text-xs text-text-secondary group-hover:text-primary">
          {t('最近记录 {0} 条', count)} <ChevronRight className="size-3.5" />
        </span>
      </button>
    )
  }
  return (
    <section className="border-t border-[#EBEDF0] pt-4 pb-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
        <h3 className="text-xs font-medium text-text-secondary">{t('工作流')}</h3>
        {showFilters && (
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={t('触发来源')}
              value={platform}
              className={selectClass}
              onChange={(e) => {
                setSource(e.target.value as WorkflowPlatformFilter)
                setEventFilter('all')
              }}
            >
              <option value="all">{t('全部来源')}</option>
              <option value="manual">{t('手动任务')}</option>
              {sources.has('github') && <option value="github">GitHub</option>}
              {sources.has('gitlab') && <option value="gitlab">GitLab</option>}
            </select>
            {platform !== 'manual' && (
              <select
                aria-label={t('事件类型')}
                value={filter}
                className={selectClass}
                onChange={(e) => setEventFilter(e.target.value as WorkflowEventFilter)}
              >
                <option value="all">{t('全部事件')}</option>
                {EVENT_FILTER_KEYS.map((key) => {
                  const count = bySource.filter((b) => workflowMatchesEventFilter(b, key)).length
                  return <option key={key} value={key} disabled={!count}>{labels[key]} ({count})</option>
                })}
              </select>
            )}
          </div>
        )}
      </div>
      <div className="divide-y divide-[#EBEDF0]">
        {showManual && row(null)}
        {filtered.map(row)}
        {!showManual && !filtered.length && (
          <p className="py-10 text-center text-xs text-text-secondary">{t('当前分类下暂无工作流')}</p>
        )}
      </div>
    </section>
  )
}

export function ProjectWorkflowSettings(props: ProjectWorkflowSettingsProps) {
  const {
    projects,
    bindings,
    events,
    executions = [],
    searchQuery,
    nowMs,
    polling,
    pendingActions,
    editingBinding = null,
    newBindingProjectId = null,
    account = null,
    gitlabAuth,
    runAction,
    onToast,
    openNewProjectRequest = 0,
    onNewProjectRequestHandled,
    onPickProject,
    onSelectProjectDirectory,
    onCreateProject,
    onSaveProjectWorkflow,
    onDeleteProject,
    onOpenBindingEditor,
    onCloseBindingEditor,
    onDeleteBinding,
    onToggleAutoCalendar,
    onPollNow,
    onJumpToCalendar
  } = props

  const [projectExpansion, setProjectExpansion] = useState<Map<string, boolean>>(() => new Map())
  const [collapsedMatches, setCollapsedMatches] = useState<Set<string>>(() => new Set())
  const [navigationOpen, setNavigationOpen] = useState(Boolean(searchQuery.trim()))
  const [view, setView] = useState<AutomationPanelView | null>(() => resolveInitialView(props))
  const [projNameDraft, setProjNameDraft] = useState('')
  const [projPathDraft, setProjPathDraft] = useState('')
  const [projWorkerIdDraft, setProjWorkerIdDraft] = useState<string>('')
  const [savingNewProject, setSavingNewProject] = useState(false)
  const [remoteWorkers, setRemoteWorkers] = useState<RemoteWorkerSummary[]>(props.initialRemoteWorkers ?? [])
  const [remoteDirListing, setRemoteDirListing] = useState<RemoteDirectoryListResult | null>(null)
  const [loadingRemoteDir, setLoadingRemoteDir] = useState(false)

  const [manualPromptDraft, setManualPromptDraft] = useState('')
  const [manualSkillDraft, setManualSkillDraft] = useState<string | null>(null)

  useEffect(() => {
    if (props.initialRemoteWorkers !== undefined) return
    let cancelled = false
    void window.api?.listRemoteWorkers?.()
      .then((list) => {
        if (!cancelled) setRemoteWorkers(list)
      })
      .catch(() => undefined)
    const unsub = window.api?.onRemoteWorkersUpdated?.((list) => {
      if (!cancelled) setRemoteWorkers(list)
    })
    return () => {
      cancelled = true
      unsub?.()
    }
  }, [props.initialRemoteWorkers])

  useEffect(() => {
    if (!openNewProjectRequest) return
    onCloseBindingEditor?.()
    setProjNameDraft('')
    setProjPathDraft('')
    setProjWorkerIdDraft('')
    setRemoteDirListing(null)
    setView({ kind: 'new_project' })
    onNewProjectRequestHandled?.()
  }, [openNewProjectRequest])

  useEffect(() => {
    if (editingBinding === 'new') {
      setView({
        kind: 'new_flow',
        projectId: newBindingProjectId ?? projects[0]?.id ?? null
      })
    } else if (editingBinding) {
      setView({
        kind: 'flow',
        projectId: editingBinding.projectId,
        flowId: editingBinding.id,
        editing: true
      })
    }
  }, [editingBinding, newBindingProjectId])

  useEffect(() => {
    if (!view) {
      if (projects.length > 0) {
        setView({ kind: 'project', projectId: projects[0].id, editing: false })
      } else if (bindings.length > 0) {
        setView({ kind: 'flow', projectId: bindings[0].projectId, flowId: bindings[0].id, editing: false })
      }
      return
    }
    if (view.kind === 'project' && !projects.some((p) => p.id === view.projectId)) {
      setView(projects[0] ? { kind: 'project', projectId: projects[0].id, editing: false } : null)
    } else if (view.kind === 'flow') {
      if (view.flowId === 'manual') {
        if (!view.projectId || !projects.some((p) => p.id === view.projectId)) {
          setView(projects[0] ? { kind: 'project', projectId: projects[0].id, editing: false } : null)
        }
      } else if (!bindings.some((b) => b.id === view.flowId)) {
        if (view.projectId && projects.some((p) => p.id === view.projectId)) {
          setView({ kind: 'project', projectId: view.projectId, editing: false })
        } else {
          setView(projects[0] ? { kind: 'project', projectId: projects[0].id, editing: false } : null)
        }
      }
    }
  }, [projects, bindings, view])

  const projectIds = useMemo(() => new Set(projects.map((p) => p.id)), [projects])

  const bindingsByProjectId = useMemo(() => {
    const map = new Map<string, GithubTriggerBinding[]>()
    for (const b of bindings) {
      if (!b.projectId || !projectIds.has(b.projectId)) continue
      const list = map.get(b.projectId) ?? []
      list.push(b)
      map.set(b.projectId, list)
    }
    return map
  }, [bindings, projectIds])

  const query = searchQuery.trim().toLowerCase()
  useEffect(() => {
    setNavigationOpen(Boolean(query))
    setCollapsedMatches(new Set())
  }, [query])

  const manualLabel = t('手动任务')
  // Filter navigation only. An open editor must retain its project and unsaved values.
  const filteredProjects = useMemo(() => projects.flatMap((project) => {
    const linked = bindingsByProjectId.get(project.id) ?? []
    const matchesProject = !query || [project.name, project.rootPath, project.remoteSource?.repo, project.preRunPrompt, project.executionSkill]
      .some((text) => text?.toLowerCase().includes(query))
    const workflows = matchesProject ? linked : linked.filter((b) => workflowMatchesSearch(b, query))
    const manual = matchesProject || manualLabel.toLowerCase().includes(query)
    return manual || workflows.length ? [{ project, workflows, manual }] : []
  }), [projects, bindingsByProjectId, query, manualLabel])

  const unlinked = useMemo(() => bindings.filter((b) =>
    !b.projectId || !projectIds.has(b.projectId)
  ), [bindings, projectIds])
  const unlinkedBindings = unlinked.filter((b) => workflowMatchesSearch(b, query))

  const qualifierFor = (binding: GithubTriggerBinding) => {
    const siblings = binding.projectId ? bindingsByProjectId.get(binding.projectId) : null
    return workflowQualifier(binding, siblings ?? unlinked)
  }

  const selectedManualProject =
    view?.kind === 'flow' && view.flowId === 'manual' && view.projectId
      ? projects.find((p) => p.id === view.projectId) ?? null
      : null

  useEffect(() => {
    if (view?.kind === 'flow' && view.flowId === 'manual' && view.editing && selectedManualProject) {
      setManualPromptDraft(selectedManualProject.preRunPrompt ?? '')
      setManualSkillDraft(selectedManualProject.executionSkill ?? null)
    }
  }, [
    view?.kind,
    view?.kind === 'flow' ? view.flowId : null,
    view?.kind === 'flow' ? view.editing : null,
    selectedManualProject?.id
  ])

  const isEditingManualFlow = Boolean(
    view?.kind === 'flow' && view.flowId === 'manual' && view.editing && selectedManualProject
  )
  const { skills: manualSkills, loading: loadingManualSkills } = useExecutionSkills(
    selectedManualProject?.id ?? null,
    isEditingManualFlow
  )

  // The current project opens automatically. Respect explicit disclosure choices
  // separately from search results, which open on every new query.
  const setProjectExpanded = (id: string, expanded: boolean) => {
    if (query) {
      setCollapsedMatches((prev) => {
        const next = new Set(prev)
        if (expanded) next.delete(id)
        else next.add(id)
        return next
      })
    } else {
      setProjectExpansion((prev) => new Map(prev).set(id, expanded))
    }
  }

  const revealProject = (id: string) => {
    setProjectExpansion((prev) => {
      if (prev.get(id) !== false) return prev
      const next = new Map(prev)
      next.delete(id)
      return next
    })
    if (query) setProjectExpanded(id, true)
  }

  const selectProjectNode = (project: ProjectRecord) => {
    onCloseBindingEditor?.()
    setNavigationOpen(false)
    revealProject(project.id)
    setView({ kind: 'project', projectId: project.id, editing: false })
  }

  const selectFlowNode = (projectId: string | null, flowId: string) => {
    onCloseBindingEditor?.()
    setNavigationOpen(false)
    if (projectId) revealProject(projectId)
    setView({ kind: 'flow', projectId, flowId, editing: false })
  }

  const startNewProject = () => {
    setNavigationOpen(false)
    onCloseBindingEditor?.()
    if (!onCreateProject) {
      void onPickProject()
      return
    }
    setProjNameDraft('')
    setProjPathDraft('')
    setProjWorkerIdDraft('')
    setRemoteDirListing(null)
    setView({ kind: 'new_project' })
  }

  const startEditProject = (project: ProjectRecord) => {
    setProjNameDraft(project.name)
    setProjPathDraft(project.rootPath)
    setProjWorkerIdDraft(project.workerId ?? '')
    setRemoteDirListing(null)
    setView({ kind: 'project', projectId: project.id, editing: true })
  }

  const handleBrowseDirectory = async () => {
    if (!onSelectProjectDirectory) return
    const picked = await onSelectProjectDirectory()
    if (!picked) return
    setProjPathDraft(picked)
    if (!projNameDraft.trim()) {
      setProjNameDraft(folderBasename(picked))
    }
  }

  const handleBrowseRemoteDirectory = async (dirPath?: string | null) => {
    if (!projWorkerIdDraft || !window.api?.listRemoteWorkerDirectory) return
    setLoadingRemoteDir(true)
    try {
      const res = await window.api.listRemoteWorkerDirectory({
        workerId: projWorkerIdDraft,
        dirPath: dirPath ?? (projPathDraft.trim() || null)
      })
      setRemoteDirListing(res)
      if (!res.ok && res.error) {
        onToast?.(res.error, 'error')
      }
    } catch (err) {
      onToast?.(err instanceof Error ? err.message : t('无法浏览远程目录'), 'error')
    } finally {
      setLoadingRemoteDir(false)
    }
  }

  const handlePickRemoteDir = (selectedPath: string) => {
    setProjPathDraft(selectedPath)
    if (!projNameDraft.trim()) {
      setProjNameDraft(folderBasename(selectedPath))
    }
    setRemoteDirListing(null)
  }

  const handleSaveNewProject = async () => {
    if (!onCreateProject) return
    const trimmedPath = projPathDraft.trim()
    if (!trimmedPath) {
      onToast?.(projWorkerIdDraft ? t('请输入或选择远端代码目录') : t('请绑定本地项目文件夹'), 'error')
      return
    }
    setSavingNewProject(true)
    try {
      const created = await onCreateProject({
        name: projNameDraft.trim() || undefined,
        rootPath: trimmedPath,
        workerId: projWorkerIdDraft || null
      })
      if (created) {
        revealProject(created.id)
        setView({ kind: 'project', projectId: created.id, editing: false })
      }
    } finally {
      setSavingNewProject(false)
    }
  }

  const handleSaveEditedProject = async (project: ProjectRecord) => {
    const trimmedPath = projPathDraft.trim()
    if (!trimmedPath) {
      onToast?.(projWorkerIdDraft ? t('请输入或选择远端代码目录') : t('请绑定本地项目文件夹'), 'error')
      return
    }
    const ok = await onSaveProjectWorkflow({
      projectId: project.id,
      name: projNameDraft.trim() || project.name,
      rootPath: trimmedPath,
      workerId: projWorkerIdDraft || null
    })
    if (ok) {
      setView({ kind: 'project', projectId: project.id, editing: false })
    }
  }

  const renderRemoteDirBrowser = () => {
    if (!projWorkerIdDraft || !remoteDirListing) return null
    return (
      <div className="rounded-xl border border-[#DEE0E3] bg-[#FAFBFC] p-3 space-y-2 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-[11.5px] text-[#1F2329] truncate" title={remoteDirListing.currentPath}>
            {remoteDirListing.currentPath || '~'}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            {remoteDirListing.parentPath && (
              <button
                type="button"
                disabled={loadingRemoteDir}
                onClick={() => void handleBrowseRemoteDirectory(remoteDirListing.parentPath)}
                className="h-6 px-2 rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#4E5969] inline-flex items-center gap-1 cursor-pointer"
              >
                <CornerLeftUp className="w-3 h-3" />
                <span>{t('上一级')}</span>
              </button>
            )}
            {remoteDirListing.ok && remoteDirListing.currentPath && (
              <button
                type="button"
                onClick={() => handlePickRemoteDir(remoteDirListing.currentPath)}
                className="h-6 px-2.5 rounded bg-[#245BDB] hover:bg-[#1E4EC2] text-white font-medium cursor-pointer"
              >
                {t('选择当前目录')}
              </button>
            )}
            <button
              type="button"
              onClick={() => setRemoteDirListing(null)}
              className="h-6 px-2 rounded text-[#646A73] hover:text-[#1F2329] cursor-pointer"
            >
              {t('关闭')}
            </button>
          </div>
        </div>
        {remoteDirListing.error ? (
          <div className="text-[#B42318]">{remoteDirListing.error}</div>
        ) : remoteDirListing.entries.length === 0 ? (
          <div className="text-[#8F959E] py-2">{t('当前目录下没有子文件夹')}</div>
        ) : (
          <div className="max-h-48 overflow-y-auto divide-y divide-[#EBEDF0] rounded-lg border border-[#EBEDF0] bg-white">
            {remoteDirListing.entries.map((entry) => (
              <div key={entry.path} className="flex items-center justify-between gap-2 px-2.5 py-1.5 hover:bg-[#F5F8FF]">
                <button
                  type="button"
                  disabled={loadingRemoteDir}
                  onClick={() => void handleBrowseRemoteDirectory(entry.path)}
                  className="min-w-0 flex-1 flex items-center gap-1.5 text-left text-[#1F2329] cursor-pointer"
                >
                  {entry.isGitRepo ? (
                    <FolderGit2 className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />
                  ) : (
                    <Folder className="w-3.5 h-3.5 text-[#8F959E] shrink-0" />
                  )}
                  <span className="truncate font-mono text-[12px]">{entry.name}</span>
                  {entry.isGitRepo && (
                    <span className="px-1 py-0 text-[10px] rounded bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] shrink-0">
                      Git
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => handlePickRemoteDir(entry.path)}
                  className="text-[11px] text-[#245BDB] hover:underline shrink-0 cursor-pointer"
                >
                  {t('选择')}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    )
  }

  const handleSaveManualFlow = async (project: ProjectRecord) => {
    const ok = await onSaveProjectWorkflow({
      projectId: project.id,
      preRunPrompt: manualPromptDraft.trim() || null,
      executionSkill: manualSkillDraft?.trim() || null,
      deliveryMode: 'local_only'
    })
    if (ok) {
      setView({ kind: 'flow', projectId: project.id, flowId: 'manual', editing: false })
    }
  }

  const startNewWorkflow = (projectId: string | null) => {
    onOpenBindingEditor('new', projectId)
    setView({ kind: 'new_flow', projectId })
  }

  const renderRightPanel = () => {
    // 1. New Project Form
    if (view?.kind === 'new_project') {
      return (
        <div className="flex-1 min-h-0 flex flex-col min-w-0">
          <div className="shrink-0 px-6 @max-[620px]:px-4 py-3 border-b border-[#EBEDF0] flex flex-wrap items-center justify-between gap-2 bg-white">
            <div className="flex items-center gap-2 min-w-0">
              <span className="text-[13px] text-[#8F959E]">{t('新建项目')}</span>
              <span className="text-[#D0D3D8]">/</span>
              <h2 className="text-[16px] font-semibold tracking-[-0.015em] text-[#1F2329] truncate">
                {t('配置本地项目基本信息')}
              </h2>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={savingNewProject}
                onClick={() =>
                  setView(
                    projects[0] ? { kind: 'project', projectId: projects[0].id, editing: false } : null
                  )
                }
                className="h-[32px] px-3.5 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#F5F6F7] text-[#4E5969] text-[13px] cursor-pointer disabled:opacity-50"
              >
                {t('取消')}
              </button>
              <button
                type="button"
                disabled={savingNewProject || !projPathDraft.trim()}
                onClick={() => void handleSaveNewProject()}
                className="h-[32px] px-4 rounded-lg bg-[#245BDB] hover:bg-[#1E4EC2] text-white text-[13px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed"
              >
                {savingNewProject ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                <span>{savingNewProject ? t('保存中...') : t('保存')}</span>
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto px-6 @max-[620px]:px-4 py-5">
            <div className="max-w-[580px] space-y-5 text-[13px]">
              <div className="space-y-1.5">
                <label className="block font-medium text-[#4E5969]">{t('项目名称')}</label>
                <input
                  type="text"
                  value={projNameDraft}
                  onChange={(e) => setProjNameDraft(e.target.value)}
                  placeholder={t('留空则默认使用文件夹名称')}
                  className="w-full h-[38px] px-3.5 bg-white border border-[#DEE0E3] rounded-xl text-[13px] text-[#1F2329] outline-none focus:border-[#245BDB]"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="project-worker-host" className="block font-medium text-[#4E5969]">
                  {t('执行主机')}
                </label>
                <div className="relative">
                  <select
                    id="project-worker-host"
                    value={projWorkerIdDraft}
                    onChange={(e) => {
                      setProjWorkerIdDraft(e.target.value)
                      setRemoteDirListing(null)
                    }}
                    className="w-full h-[38px] appearance-none pl-3.5 pr-9 bg-white hover:border-[#C2C6CE] border border-[#DEE0E3] rounded-xl text-[13px] text-[#1F2329] outline-none focus:border-[#245BDB] cursor-pointer transition-colors"
                  >
                    <option value="">{t('本机（主控）')}</option>
                    {remoteWorkers.map((worker) => (
                      <option key={worker.id} value={worker.id}>
                        {worker.name} ({worker.sshHost} · {worker.runtime.status === 'connected' ? t('在线') : t('离线')})
                      </option>
                    ))}
                  </select>
                  <ChevronDown
                    aria-hidden="true"
                    className="w-3.5 h-3.5 text-[#8F959E] pointer-events-none absolute right-3 top-1/2 -translate-y-1/2"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="project-root-path" className="font-medium text-[#4E5969]">
                    {projWorkerIdDraft ? t('远端代码目录') : t('本地代码目录')}
                    <span className="text-[#DC2626] ml-0.5">*</span>
                  </label>
                  {projWorkerIdDraft ? (
                    <button
                      type="button"
                      disabled={loadingRemoteDir}
                      onClick={() => void handleBrowseRemoteDirectory()}
                      className="inline-flex items-center gap-1 text-xs text-[#245BDB] hover:underline font-medium cursor-pointer disabled:opacity-50"
                    >
                      {loadingRemoteDir ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FolderOpen className="w-3.5 h-3.5" />}
                      <span>{t('浏览远端目录')}</span>
                    </button>
                  ) : onSelectProjectDirectory ? (
                    <button
                      type="button"
                      onClick={() => void handleBrowseDirectory()}
                      className="inline-flex items-center gap-1 text-xs text-[#245BDB] hover:underline font-medium cursor-pointer"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                      <span>{t('选择文件夹')}</span>
                    </button>
                  ) : null}
                </div>
                <input
                  id="project-root-path"
                  type="text"
                  value={projPathDraft}
                  onChange={(e) => setProjPathDraft(e.target.value)}
                  placeholder={
                    projWorkerIdDraft
                      ? t('点击「浏览远端目录」或输入远端主机绝对路径（如 /workspace/repo）')
                      : t('点击「选择文件夹」或输入本地代码绝对路径')
                  }
                  className="w-full h-[38px] px-3.5 bg-white border border-[#DEE0E3] rounded-xl text-[13px] font-mono text-[#1F2329] outline-none focus:border-[#245BDB]"
                />
                {renderRemoteDirBrowser()}
              </div>

              <p className="text-xs text-[#8F959E] leading-relaxed">
                {t('创建项目后会自动生成一条内置「手动任务」工作流（不可删除），之后可再添加多条 GitHub / GitLab 工作流。')}
              </p>
            </div>
          </div>
        </div>
      )
    }

    // 2. New Workflow Form
    if (view?.kind === 'new_flow') {
      if (runAction && onToast) {
        return (
          <BindingEditor
            key={`new:${view.projectId ?? ''}`}
            embedded
            allowDuplicateRepo
            defaultProjectId={view.projectId}
            bindings={bindings}
            account={account}
            gitlabAuth={gitlabAuth}
            initialProjects={projects}
            onSaved={(saved) => {
              onCloseBindingEditor?.()
              if (saved.projectId) {
                revealProject(saved.projectId)
              }
              setView({
                kind: 'flow',
                projectId: saved.projectId,
                flowId: saved.id,
                editing: false
              })
            }}
            onClose={() => {
              onCloseBindingEditor?.()
              if (view.projectId && projects.some((p) => p.id === view.projectId)) {
                setView({ kind: 'project', projectId: view.projectId, editing: false })
              } else {
                setView(projects[0] ? { kind: 'project', projectId: projects[0].id, editing: false } : null)
              }
            }}
            onToast={onToast}
            pendingActions={pendingActions}
            runAction={runAction}
          />
        )
      }
      return null
    }

    // 3. Project Detail / Project Edit View
    if (view?.kind === 'project') {
      const project = projects.find((p) => p.id === view.projectId)
      if (!project) return null
      const savingProject = pendingActions.has(`save-project:${project.id}`)
      const deletingProject = pendingActions.has(`delete-project:${project.id}`)
      const remoteBadge = formatProjectRemoteBadge(project.remoteSource)
      const linkedBindings = bindingsByProjectId.get(project.id) ?? []

      if (view.editing) {
        return (
          <div className="flex-1 min-h-0 flex flex-col min-w-0">
            <div className="shrink-0 px-6 @max-[620px]:px-4 py-3 border-b border-[#EBEDF0] flex flex-wrap items-center justify-between gap-2 bg-white">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-[13px] text-[#8F959E]">{t('编辑项目')}</span>
                <span className="text-[#D0D3D8]">/</span>
                <h2 className="text-[16px] font-semibold tracking-[-0.015em] text-[#1F2329] truncate">
                  {project.name}
                </h2>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={savingProject}
                  onClick={() => setView({ kind: 'project', projectId: project.id, editing: false })}
                  className="h-[32px] px-3.5 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#F5F6F7] text-[#4E5969] text-[13px] cursor-pointer disabled:opacity-50"
                >
                  {t('取消')}
                </button>
                <button
                  type="button"
                  disabled={savingProject || !projPathDraft.trim()}
                  onClick={() => void handleSaveEditedProject(project)}
                  className="h-[32px] px-4 rounded-lg bg-[#245BDB] hover:bg-[#1E4EC2] text-white text-[13px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                >
                  {savingProject ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                  <span>{savingProject ? t('保存中...') : t('保存')}</span>
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto px-6 @max-[620px]:px-4 py-5">
              <div className="max-w-[580px] space-y-5 text-[13px]">
                <div className="space-y-1.5">
                  <label className="block font-medium text-[#4E5969]">{t('项目名称')}</label>
                  <input
                    type="text"
                    value={projNameDraft}
                    onChange={(e) => setProjNameDraft(e.target.value)}
                    className="w-full h-[38px] px-3.5 bg-white border border-[#DEE0E3] rounded-xl text-[13px] text-[#1F2329] outline-none focus:border-[#245BDB]"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="edit-project-worker-host" className="block font-medium text-[#4E5969]">
                    {t('执行主机')}
                  </label>
                  <div className="relative">
                    <select
                      id="edit-project-worker-host"
                      value={projWorkerIdDraft}
                      onChange={(e) => {
                        setProjWorkerIdDraft(e.target.value)
                        setRemoteDirListing(null)
                      }}
                      className="w-full h-[38px] appearance-none pl-3.5 pr-9 bg-white hover:border-[#C2C6CE] border border-[#DEE0E3] rounded-xl text-[13px] text-[#1F2329] outline-none focus:border-[#245BDB] cursor-pointer transition-colors"
                    >
                      <option value="">{t('本机（主控）')}</option>
                      {remoteWorkers.map((worker) => (
                        <option key={worker.id} value={worker.id}>
                          {worker.name} ({worker.sshHost} · {worker.runtime.status === 'connected' ? t('在线') : t('离线')})
                        </option>
                      ))}
                    </select>
                    <ChevronDown
                      aria-hidden="true"
                      className="w-3.5 h-3.5 text-[#8F959E] pointer-events-none absolute right-3 top-1/2 -translate-y-1/2"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="edit-project-root-path" className="font-medium text-[#4E5969]">
                      {projWorkerIdDraft ? t('远端代码目录') : t('本地代码目录')}
                      <span className="text-[#DC2626] ml-0.5">*</span>
                    </label>
                    {projWorkerIdDraft ? (
                      <button
                        type="button"
                        disabled={loadingRemoteDir}
                        onClick={() => void handleBrowseRemoteDirectory()}
                        className="inline-flex items-center gap-1 text-xs text-[#245BDB] hover:underline font-medium cursor-pointer disabled:opacity-50"
                      >
                        {loadingRemoteDir ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <FolderOpen className="w-3.5 h-3.5" />}
                        <span>{t('浏览远端目录')}</span>
                      </button>
                    ) : onSelectProjectDirectory ? (
                      <button
                        type="button"
                        onClick={() => void handleBrowseDirectory()}
                        className="inline-flex items-center gap-1 text-xs text-[#245BDB] hover:underline font-medium cursor-pointer"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                        <span>{t('选择文件夹')}</span>
                      </button>
                    ) : null}
                  </div>
                  <input
                    id="edit-project-root-path"
                    type="text"
                    value={projPathDraft}
                    onChange={(e) => setProjPathDraft(e.target.value)}
                    className="w-full h-[38px] px-3.5 bg-white border border-[#DEE0E3] rounded-xl text-[13px] font-mono text-[#1F2329] outline-none focus:border-[#245BDB]"
                  />
                  {renderRemoteDirBrowser()}
                </div>
              </div>
            </div>
          </div>
        )
      }

      return (
        <div className="flex-1 min-h-0 flex flex-col min-w-0">
          <div className="shrink-0 px-6 @max-[620px]:px-4 py-3 border-b border-[#EBEDF0] flex flex-wrap items-center justify-between gap-2 bg-white">
            <h2 className="text-[16px] font-semibold tracking-tight truncate" title={project.name}>
              {project.name}
            </h2>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={savingProject || deletingProject}
                onClick={() => startNewWorkflow(project.id)}
                className="h-7 px-2.5 rounded-md border border-border hover:bg-canvas text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{t('新建工作流')}</span>
              </button>
              <button
                type="button"
                disabled={savingProject || deletingProject}
                onClick={() => startEditProject(project)}
                className="h-7 px-2 rounded-md text-[#4E5969] hover:bg-canvas text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 transition-colors"
              >
                <Pencil className="w-3.5 h-3.5 text-[#646A73]" />
                <span>{t('项目配置')}</span>
              </button>
              <button
                type="button"
                disabled={savingProject || deletingProject}
                title={t('移除项目')}
                aria-label={t('移除项目')}
                onClick={() => void onDeleteProject(project)}
                className="size-7 justify-center rounded-md text-text-secondary hover:bg-[#FEF2F2] hover:text-[#B91C1C] text-[13px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 transition-colors"
              >
                {deletingProject ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Trash2 className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto px-6 @max-[620px]:px-4">
            <dl className="py-3 grid grid-cols-[max-content_minmax(0,1fr)] gap-y-2 gap-x-5 text-xs leading-5 [overflow-wrap:anywhere]">
              <dt className="text-text-secondary">{t('执行主机')}</dt>
              <dd className="flex items-center gap-1.5">
                {project.workerId ? (
                  <span className="inline-flex items-center gap-1 px-1.5 py-[1px] rounded bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] font-medium">
                    <Server className="w-3 h-3" />
                    <span>{project.workerName || project.workerId}</span>
                  </span>
                ) : (
                  <span>{t('本机（主控）')}</span>
                )}
              </dd>
              <dt className="text-text-secondary">{project.workerId ? t('远端代码目录') : t('本地代码目录')}</dt>
              <dd className="font-mono break-all">{project.rootPath}</dd>
              <dt className="text-text-secondary">{t('代码平台')}</dt>
              <dd>{remoteBadge || (project.isGitRepo === false ? t('非 Git 目录') : t('本地 Git 仓库'))}</dd>
            </dl>

            <ProjectWorkflows
              key={project.id}
              project={project}
              workflows={linkedBindings}
              bindings={bindings}
              events={events}
              executions={executions}
              nowMs={nowMs}
              onSelect={selectFlowNode}
            />
          </div>
        </div>
      )
    }

    // 4. Flow Detail / Flow Edit View
    if (view?.kind === 'flow') {
      // 4a. Built-in Manual Flow
      if (view.flowId === 'manual') {
        const project = view.projectId ? projects.find((p) => p.id === view.projectId) ?? null : null
        if (!project) return null
        const savingManual = pendingActions.has(`save-project:${project.id}`)
        const manualRuns = manualExecutionsForProject(project, executions, nowMs)

        if (view.editing) {
          return (
            <div className="flex-1 min-h-0 flex flex-col min-w-0">
              <div className="shrink-0 px-6 @max-[620px]:px-4 py-3 border-b border-[#EBEDF0] flex flex-wrap items-center justify-between gap-2 bg-white">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="truncate text-[13px] text-text-secondary" title={project.name}>{project.name}</span>
                  <ChevronRight className="size-3.5 shrink-0 text-text-muted" />
                  <h2 className="shrink-0 text-[16px] font-semibold tracking-tight">{t('任务设置')}</h2>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={savingManual}
                    onClick={() =>
                      setView({ kind: 'flow', projectId: project.id, flowId: 'manual', editing: false })
                    }
                    className="h-[32px] px-3.5 rounded-lg border border-[#E5E7EB] bg-white hover:bg-[#F5F6F7] text-[#4E5969] text-[13px] cursor-pointer disabled:opacity-50"
                  >
                    {t('取消')}
                  </button>
                  <button
                    type="button"
                    disabled={savingManual}
                    onClick={() => void handleSaveManualFlow(project)}
                    className="h-[32px] px-4 rounded-lg bg-[#245BDB] hover:bg-[#1E4EC2] text-white text-[13px] font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-45"
                  >
                    {savingManual ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                    <span>{savingManual ? t('保存中...') : t('保存')}</span>
                  </button>
                </div>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto px-6 @max-[620px]:px-4 py-5">
                <div className="max-w-[700px] space-y-5 text-[13px]">
                  <p className="text-xs leading-relaxed text-text-secondary">
                    {t('适用于本项目中手动创建、从主会话派发或通过日历排期的任务。')}
                  </p>

                  <div className="space-y-1.5">
                    <span className="block font-medium text-[#4E5969]">{t('默认执行技能（可选）')}</span>
                    <ExecutionSkillPicker
                      value={manualSkillDraft}
                      onChange={setManualSkillDraft}
                      skills={manualSkills}
                      loading={loadingManualSkills}
                      disabled={savingManual}
                      ariaLabel={t('默认执行技能（可选）')}
                    />
                    <p className="text-[11px] text-[#8F959E] leading-relaxed">
                      {t('新建手动任务、日历排期任务或未单独指定技能的仓库监听将默认继承此技能。')}
                    </p>
                  </div>

                  <label className="block space-y-1.5">
                    <span className="block font-medium text-[#4E5969]">{t('执行前提示词')}</span>
                    <textarea
                      rows={5}
                      value={manualPromptDraft}
                      onChange={(e) => setManualPromptDraft(e.target.value)}
                      placeholder={t('可选：补充手动新建与日历排期任务的构建方式、自检要求或提交规范')}
                      className="w-full px-3.5 py-2.5 bg-white border border-[#DEE0E3] rounded-xl text-[13px] text-[#1F2329] leading-relaxed outline-none focus:border-[#245BDB] resize-y"
                    />
                  </label>
                </div>
              </div>
            </div>
          )
        }

        return (
          <WorkflowDetails
            key={project.id}
            project={project}
            runs={manualRuns.recent}
            upcoming={manualRuns.upcoming}
            onSelectProject={selectProjectNode}
            onEdit={() => setView({ ...view, editing: true })}
            onJumpToCalendar={onJumpToCalendar}
          />
        )
      }

      // 4b. External Workflow (GitHub / GitLab)
      const binding = bindings.find((b) => b.id === view.flowId)
      if (!binding) return null
      const parentProject = binding.projectId
        ? projects.find((p) => p.id === binding.projectId) ?? null
        : null

      if (view.editing && runAction && onToast) {
        return (
          <BindingEditor
            key={binding.id}
            embedded
            allowDuplicateRepo
            binding={binding}
            bindings={bindings}
            account={account}
            gitlabAuth={gitlabAuth}
            initialProjects={projects}
            onSaved={(saved) => {
              onCloseBindingEditor?.()
              setView({
                kind: 'flow',
                projectId: saved.projectId,
                flowId: saved.id,
                editing: false
              })
            }}
            onClose={() => {
              onCloseBindingEditor?.()
              setView({
                kind: 'flow',
                projectId: binding.projectId,
                flowId: binding.id,
                editing: false
              })
            }}
            onToast={onToast}
            pendingActions={pendingActions}
            runAction={runAction}
          />
        )
      }

      return (
        <WorkflowDetails
          key={binding.id}
          project={parentProject}
          binding={binding}
          qualifier={qualifierFor(binding)}
          events={eventsForBinding(binding, bindings, events)}
          runs={executions}
          enabled={isAutoCalendarEnabled(binding)}
          nowMs={nowMs}
          polling={polling}
          pendingActions={pendingActions}
          onSelectProject={selectProjectNode}
          onEdit={() => {
            onOpenBindingEditor(binding)
            setView({ ...view, editing: true })
          }}
          onToggleAutoCalendar={onToggleAutoCalendar}
          onPollNow={onPollNow}
          onDeleteBinding={onDeleteBinding}
          onJumpToCalendar={onJumpToCalendar}
        />
      )
    }

    // Empty State when no project is selected / created yet
    return (
      <div className="flex-1 min-h-0 overflow-y-auto p-10 flex flex-col items-center justify-center text-center space-y-3">
        <FolderGit2 className="w-9 h-9 text-[#C2C6CE]" />
        <div className="space-y-1">
          <div className="text-[15px] font-semibold text-[#1F2329]">{t('尚未添加任何本地项目')}</div>
          <p className="text-[13px] text-[#8F959E] max-w-md mx-auto">
            {t('点击左侧「新建项目」绑定本地代码目录，即可配置手动任务及多条 GitHub / GitLab 自动化工作流。')}
          </p>
        </div>
        <button
          type="button"
          onClick={startNewProject}
          className="h-[34px] px-4 rounded-lg bg-[#245BDB] hover:bg-[#1E4EC2] text-white text-[13px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
        >
          <FolderPlus className="w-4 h-4" />
          <span>{t('新建项目')}</span>
        </button>
      </div>
    )
  }

  const itemClass = (selected: boolean) =>
    `flex min-h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-[13px] cursor-pointer ${
      selected ? 'bg-[#E6EAF2] text-primary font-medium' : 'text-[#454D59] hover:bg-[#EFF1F4]'
    }`

  const renderBinding = (binding: GithubTriggerBinding) => {
    const selected = view?.kind === 'flow' && view.flowId === binding.id
    const enabled = isAutoCalendarEnabled(binding)
    const name = workflowDisplayName(binding)
    const qualifier = qualifierFor(binding)
    const triggers = workflowEventBadges(binding).join(' / ')
    const description = [providerName(binding), triggers, enabled ? t('运行中') : t('已暂停')].filter(Boolean).join(' · ')
    return (
      <button
        key={binding.id}
        type="button"
        aria-current={selected || undefined}
        aria-description={description}
        title={`${name} · ${description}`}
        onClick={() => selectFlowNode(binding.projectId, binding.id)}
        className={itemClass(selected)}
      >
        <span className="min-w-0 flex-1 flex flex-wrap items-baseline gap-x-2 py-1">
          <span className="truncate">{name}</span>
          {qualifier && (
            <span className="text-[11px] text-text-secondary [overflow-wrap:anywhere]">
              {qualifier}
            </span>
          )}
        </span>
        {!enabled && <CirclePause className="ml-auto size-3.5 shrink-0 text-text-secondary" />}
      </button>
    )
  }

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col @min-[680px]:flex-row">
      <aside className="shrink-0 flex flex-col min-h-0 bg-[#FAFBFC] border-[#EBEDF0] @min-[680px]:w-[180px] @min-[760px]:w-[204px] @min-[1060px]:w-[228px] @min-[680px]:border-r @max-[680px]:border-b @max-[680px]:max-h-[36%]">
        <div className="shrink-0 flex items-center justify-between gap-2 pl-4 pr-2 h-11 @max-[680px]:h-9 text-xs font-medium text-text-secondary">
          <span className="hidden @min-[680px]:block">{t('项目')}</span>
          <button
            type="button"
            aria-expanded={navigationOpen}
            onClick={() => setNavigationOpen(!navigationOpen)}
            className="flex items-center gap-1 h-full cursor-pointer @min-[680px]:hidden"
          >
            <ChevronRight className={`size-3.5 ${navigationOpen ? 'rotate-90' : ''}`} />
            {t('项目')}
          </button>
          <button
            type="button"
            onClick={startNewProject}
            title={t('新建项目')}
            aria-label={t('新建项目')}
            className="size-7 grid place-items-center rounded-md hover:bg-[#E9ECF1] hover:text-text-primary cursor-pointer"
          >
            <Plus className="size-4" />
          </button>
        </div>
        <nav
          aria-label={t('项目与工作流')}
          className={`min-h-0 overflow-y-auto px-2 pb-3 space-y-1 [&_button:focus-visible]:outline-1 [&_button:focus-visible]:-outline-offset-1 [&_button:focus-visible]:outline-primary ${navigationOpen ? '' : '@max-[680px]:hidden'}`}
        >
          {filteredProjects.length === 0 && unlinkedBindings.length === 0 && (
            <div className="px-2 py-4 text-center text-xs text-text-secondary">
              {query ? t('没有匹配的项目或仓库') : t('尚未添加任何本地项目')}
            </div>
          )}
          {filteredProjects.map(({ project, workflows, manual }) => {
            const current = view && view.kind !== 'new_project' && view.projectId === project.id
            const expanded = query ? !collapsedMatches.has(project.id) : projectExpansion.get(project.id) ?? Boolean(current)
            const selected = view?.kind === 'project' && view.projectId === project.id
            const manualSelected = view?.kind === 'flow' && view.projectId === project.id && view.flowId === 'manual'
            return (
              <div key={project.id}>
                <div className={`flex items-center rounded-md ${selected ? 'bg-[#E6EAF2] text-primary' : 'hover:bg-[#EFF1F4]'}`}>
                  <button
                    type="button"
                    aria-expanded={expanded}
                    aria-label={expanded ? t('收起项目') : t('展开项目')}
                    aria-description={project.name}
                    onClick={() => setProjectExpanded(project.id, !expanded)}
                    className="grid place-items-center size-7 shrink-0 rounded text-text-secondary hover:bg-black/5 cursor-pointer"
                  >
                    <ChevronRight className={`size-3.5 ${expanded ? 'rotate-90' : ''}`} />
                  </button>
                  <button
                    type="button"
                    aria-current={selected || undefined}
                    title={project.name}
                    onClick={() => selectProjectNode(project)}
                    className="flex-1 min-w-0 h-8 pr-2 flex items-center gap-2 text-left cursor-pointer"
                  >
                    <span className="truncate text-[13px] font-medium">{project.name}</span>
                    {project.workerId && (
                      <span
                        title={t('远端工作机：{0}', project.workerName || project.workerId)}
                        className="ml-auto shrink-0 px-1 py-0 text-[10px] rounded bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] max-w-[72px] truncate"
                      >
                        {project.workerName || 'SSH'}
                      </span>
                    )}
                  </button>
                </div>
                {expanded && (
                  <div className="ml-5 border-l border-[#E2E5EA] pl-1.5 space-y-0.5">
                    {manual && (
                      <button
                        type="button"
                        aria-current={manualSelected || undefined}
                        onClick={() => selectFlowNode(project.id, 'manual')}
                        className={itemClass(manualSelected)}
                      >
                        {t('手动任务')}
                      </button>
                    )}
                    {workflows.map(renderBinding)}
                  </div>
                )}
              </div>
            )
          })}
          {unlinkedBindings.length > 0 && (
            <div className="space-y-0.5">
              <div className="px-2 py-1.5 text-xs font-medium text-text-secondary">{t('未关联项目的外部工作流')}</div>
              {unlinkedBindings.map(renderBinding)}
            </div>
          )}
        </nav>
      </aside>
      <section className="@container flex-1 min-h-0 min-w-0 overflow-hidden flex flex-col">
        {renderRightPanel()}
      </section>
    </div>
  )
}
