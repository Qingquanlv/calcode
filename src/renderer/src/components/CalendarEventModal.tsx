import { getLocale, t } from '../../../shared/i18n'
import { isMacPlatform } from '../../../shared/platform'
import { TOOL_LABELS } from '../../../shared/agents'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  Bot,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  CornerLeftUp,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Link2,
  Loader2,
  Play,
  Plus,
  Repeat,
  Search,
  Server,
  SlidersHorizontal,
  Sparkles,
  Tag,
  Trash2,
  X
} from 'lucide-react'
import type {
  AgentLaunchOption,
  CalendarEventAutomation,
  CalendarEventAutomationInput,
  CalendarEventItem,
  CalendarMeta,
  CalendarMutationSpan,
  CreateCalendarEventInput,
  DeleteCalendarEventInput,
  DeleteTagResult,
  GitBranchListResult,
  PrerequisiteCandidateItem,
  ProjectDeliveryMode,
  ProjectRecord,
  RemoteDirectoryListResult,
  RemoteWorkerSummary,
  TagRecord,
  TaskPriority,
  UpdateCalendarEventInput,
  WorktreeMode
} from '../../../shared/types'
import {
  buildTagSharedWorktreeNames,
  calendarAutomationForSave,
  hasLaunchedAgent,
  writableCalendarTargets
} from '../../../shared/calendar-events'
import { calendarError } from '../utils/automation-events'
import { parseDateTimeLocal, toDateTimeLocalValue, toDateValue } from '../utils/local-datetime'
import {
  parseDateOnlyEnd,
  parseDateOnlyStart,
  toggleEventAllDay,
  type EventTimeFields
} from '../utils/calendar-event-time'
import { getProjectPillStyle } from '../utils/gantt-math'
import { filterPrerequisiteCandidates, type PrerequisiteCandidate } from '../utils/prerequisite-candidates'
import { filterTagOptions } from '../utils/task-filters'
import { AgentLauncherPicker, type AgentLauncherSelection } from './AgentLauncherPicker'
import { ExecutionSkillPicker } from './ExecutionSkillPicker'
import { useExecutionSkills } from '../hooks/useExecutionSkills'
import { TagDeleteConfirmDialog } from './TagDeleteConfirmDialog'
import { TagManagerDialog } from './TagManagerDialog'
import { deliveryModeRequiresWorktree } from '../utils/project-workflow'

const TASK_PRIORITIES: ReadonlyArray<TaskPriority> = ['P0', 'P1', 'P2']

export interface CalendarEventModalProps {
  isOpen: boolean
  mode: 'create' | 'edit'
  initialEvent?: CalendarEventItem | null
  initialAutomation?: CalendarEventAutomation | null
  initialStartAt?: number
  initialEndAt?: number
  initialAllDay?: boolean
  calendars: CalendarMeta[]
  defaultWriteCalendar: string
  projects: ProjectRecord[]
  tags?: TagRecord[]
  allEvents?: CalendarEventItem[]
  automationsByEventId?: Record<string, CalendarEventAutomation>
  completedManualEventIds?: readonly string[]
  agentLaunchOptions: AgentLaunchOption[]
  initialRemoteWorkers?: RemoteWorkerSummary[]
  onPickProjectFolder: () => Promise<ProjectRecord | null>
  onGoToAddProject?: () => void
  onCreateTag?: (input: {
    name: string
    projectId: string | null
  }) => Promise<TagRecord | null>
  onUpdateTag?: (input: {
    id: string
    name: string
    projectId: string | null
  }) => Promise<TagRecord | null>
  onDeleteTag?: (input: {
    tagId: string
    deleteTasks: boolean
  }) => Promise<DeleteTagResult>
  tagTaskCounts?: Record<string, number>
  onTriggerAutomationNow?: (
    automation: CalendarEventAutomation,
    title: string,
    projectLabel: string
  ) => Promise<{
    ok: boolean
    automation?: CalendarEventAutomation
    error?: string
  } | null>
  onClose: () => void
  onCreate: (
    input: CreateCalendarEventInput,
    automation: CalendarEventAutomationInput | null
  ) => Promise<void>
  onUpdate: (
    input: UpdateCalendarEventInput,
    automation: CalendarEventAutomationInput | null
  ) => Promise<void>
  onDelete: (input: DeleteCalendarEventInput) => Promise<boolean>
}

export function requestCalendarSessionStart(
  automation: CalendarEventAutomation, title: string, projectLabel: string
) {
  const { eventId, status, agentTool, agentModel } = automation
  if (!agentTool) return null
  const target = [
    t('所属项目：{0}', projectLabel),
    t('已关联智能体：{0}', [TOOL_LABELS[agentTool], agentModel].filter(Boolean).join(' · '))
  ].join('\n')
  if (status !== 'interrupted') {
    if (!window.confirm([t('按已保存的配置启动「{0}」？', title), target].join('\n\n'))) return null
    return window.api.triggerCalendarAutomationNow(eventId)
  }
  const confirmed = window.confirm([
    t('重新启动「{0}」？', title),
    target,
    calendarError(automation) || t('上次启动中断，智能体可能已开始执行。'),
    t('请先检查已有会话和工作目录。重复启动可能再次修改文件或创建工作树。'),
    t('仅当你已确认任务尚未执行时，才点击“确定”重新启动。否则请取消。')
  ].join('\n\n'))
  return confirmed ? window.api.triggerCalendarAutomationNow(eventId, true) : null
}

function shortenPath(fullPath: string): string {
  return fullPath.replace(/^\/Users\/[^/]+/, '~')
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

const NO_DEPENDENCIES: string[] = []
const PICKER_PAGE_SIZE = 20

export function CalendarEventModal({
  isOpen,
  mode,
  initialEvent,
  initialAutomation,
  initialStartAt,
  initialEndAt,
  initialAllDay = false,
  calendars,
  defaultWriteCalendar,
  projects,
  tags = [],
  allEvents = [],
  automationsByEventId = {},
  completedManualEventIds = [],
  agentLaunchOptions,
  initialRemoteWorkers,
  onPickProjectFolder,
  onGoToAddProject,
  onCreateTag,
  onUpdateTag,
  onDeleteTag,
  tagTaskCounts,
  onTriggerAutomationNow,
  onClose,
  onCreate,
  onUpdate,
  onDelete
}: CalendarEventModalProps) {
  const savedEvent = mode === 'edit' ? initialEvent : null
  const savedDates = savedEvent?.allDay ? {
    start: toDateValue(savedEvent.startAt),
    end: toDateValue(Math.max(savedEvent.startAt, savedEvent.endAt - 1))
  } : null
  const savedAutomation = savedEvent ? initialAutomation : null
  const savedProjectId = savedAutomation?.projectId ?? null
  const savedInitialProj = savedProjectId ? projects.find((p) => p.id === savedProjectId) ?? null : null
  const savedWorkerId = savedInitialProj ? (savedInitialProj.workerId ?? null) : (savedAutomation?.workerId ?? null)
  const savedRemoteCwd = !savedProjectId && savedWorkerId ? (savedAutomation?.projectPath ?? '') : ''
  const savedPriority: TaskPriority = savedAutomation?.priority ?? 'P1'
  // Preserves plain-text projectName for existing synced events whose project folder hasn't been linked yet
  const savedUnlinkedName = savedProjectId ? null : savedEvent?.projectName || savedAutomation?.projectName || null
  const savedAgent: AgentLauncherSelection = {
    agentTool: savedAutomation?.agentTool ?? null,
    agentModel: savedAutomation?.agentModel ?? null,
    agentEffort: savedAutomation?.agentEffort ?? null
  }
  const [remoteWorkers, setRemoteWorkers] = useState<RemoteWorkerSummary[]>(initialRemoteWorkers ?? [])
  const [selectedWorkerId, setSelectedWorkerId] = useState<string | null>(savedWorkerId)
  const [remoteCwdDraft, setRemoteCwdDraft] = useState<string>(savedRemoteCwd)
  const [remoteDirListing, setRemoteDirListing] = useState<RemoteDirectoryListResult | null>(null)
  const [loadingRemoteDir, setLoadingRemoteDir] = useState(false)
  const [selectedProjectId, setSelectedProjectId] = useState(savedProjectId)
  const [unlinkedProjectName, setUnlinkedProjectName] = useState(savedUnlinkedName)
  const [projectMenuOpen, setProjectMenuOpen] = useState(false)
  const [pickingFolder, setPickingFolder] = useState(false)

  const [selectedTagId, setSelectedTagId] = useState(savedAutomation?.tagId ?? null)
  const [fallbackTagName, setFallbackTagName] = useState<string | null>(null)
  const [tagMenuOpen, setTagMenuOpen] = useState(false)
  const [tagSearch, setTagSearch] = useState('')
  const [localTagVisibleCount, setLocalTagVisibleCount] = useState(PICKER_PAGE_SIZE)
  const [tagRefreshNonce, setTagRefreshNonce] = useState(0)
  const [loadedTagsById, setLoadedTagsById] = useState<Map<string, TagRecord>>(() => new Map())
  const [remoteTagState, setRemoteTagState] = useState<{
    items: TagRecord[]
    total: number
    hasMore: boolean
    nextOffset: number
    exactMatch: TagRecord | null
    loading: boolean
    loadingMore: boolean
  }>({
    items: [],
    total: 0,
    hasMore: false,
    nextOffset: 0,
    exactMatch: null,
    loading: false,
    loadingMore: false
  })
  const tagQuerySeqRef = useRef(0)
  const [tagDialogOpen, setTagDialogOpen] = useState(false)
  const [tagDialogPrefill, setTagDialogPrefill] = useState('')
  const [deleteTargetTagId, setDeleteTargetTagId] = useState<string | null>(null)
  const tagDialogBusyRef = useRef(false)
  const deleteDialogBusyRef = useRef(false)
  const [selectedDepDetails, setSelectedDepDetails] = useState<
    Map<string, { title: string; completed: boolean }>
  >(() => new Map())

  const [title, setTitle] = useState(savedEvent?.title ?? '')
  const [priority, setPriority] = useState<TaskPriority>(savedPriority)
  const [allDay, setAllDay] = useState(false)
  const [startStr, setStartStr] = useState('')
  const [endStr, setEndStr] = useState('')
  const timedRange = useRef<EventTimeFields['timed']>(undefined)
  const [calendarName, setCalendarName] = useState('')
  const [notes, setNotes] = useState(savedEvent?.notes ?? '')
  const [span, setSpan] = useState<CalendarMutationSpan>('thisEvent')

  const [agentSelection, setAgentSelection] = useState(savedAgent)
  const [autoCreateSession, setAutoCreateSession] = useState(Boolean(savedAutomation?.autoCreateSession))
  const [allowEarlyStart, setAllowEarlyStart] = useState(Boolean(savedAutomation?.allowEarlyStart))
  const [dependsOnEventIds, setDependsOnEventIds] = useState<string[]>(
    savedAutomation?.dependsOnEventIds ?? NO_DEPENDENCIES
  )
  const [createWorktree, setCreateWorktree] = useState(Boolean(savedAutomation?.createWorktree))
  const [worktreeMode, setWorktreeMode] = useState<WorktreeMode>(
    savedAutomation?.worktreeMode === 'tag_shared' ? 'tag_shared' : 'isolated'
  )
  const [preRunPromptSnapshot, setPreRunPromptSnapshot] = useState<string>(
    savedAutomation?.preRunPrompt ?? ''
  )
  const [executionSkillTouched, setExecutionSkillTouched] = useState<boolean>(
    Boolean(savedAutomation?.deliveryMode)
  )
  const [executionSkillDraft, setExecutionSkillDraft] = useState<string | null>(
    savedAutomation?.executionSkill ?? null
  )
  const [baseBranch, setBaseBranch] = useState(savedAutomation?.baseBranch ?? '')
  const [gitBranchesState, setGitBranchesState] = useState<{
    projectId: string | null
    loading: boolean
    result: GitBranchListResult | null
  }>({ projectId: null, loading: false, result: null })

  const [submitting, setSubmitting] = useState(false)
  const [triggeringNow, setTriggeringNow] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const projectMenuRef = useRef<HTMLDivElement | null>(null)
  const tagMenuRef = useRef<HTMLDivElement | null>(null)
  const tagSearchInputRef = useRef<HTMLInputElement | null>(null)
  const titleRef = useRef<HTMLInputElement | null>(null)

  const writableCalendars = useMemo(
    () => (isOpen ? writableCalendarTargets(calendars) : []),
    [isOpen, calendars]
  )

  const selectedProject = useMemo(
    () => (isOpen && selectedProjectId ? projects.find((p) => p.id === selectedProjectId) ?? null : null),
    [isOpen, projects, selectedProjectId]
  )

  const selectedWorker = useMemo(
    () => (isOpen && selectedWorkerId ? remoteWorkers.find((w) => w.id === selectedWorkerId) ?? null : null),
    [isOpen, remoteWorkers, selectedWorkerId]
  )

  const hostMatchingProjects = useMemo(
    () => (isOpen ? projects.filter((p) => (p.workerId ?? null) === selectedWorkerId) : []),
    [isOpen, projects, selectedWorkerId]
  )

  const otherHostProjects = useMemo(
    () => (isOpen ? projects.filter((p) => (p.workerId ?? null) !== selectedWorkerId) : []),
    [isOpen, projects, selectedWorkerId]
  )

  const effectiveAgentLaunchOptions = useMemo(() => {
    if (!selectedWorker) return agentLaunchOptions
    const hasRemoteTools =
      selectedWorker.runtime.status === 'connected' || selectedWorker.runtime.detectedTools.length > 0
    return agentLaunchOptions.map((opt) => {
      if (opt.tool === 'antigravity') {
        return { ...opt, detected: false }
      }
      if (!hasRemoteTools) return opt
      return { ...opt, detected: selectedWorker.runtime.detectedTools.includes(opt.tool) }
    })
  }, [agentLaunchOptions, selectedWorker])

  const useRemoteTagQuery =
    typeof window !== 'undefined' && typeof window.api?.queryTags === 'function'
  const useRemotePrereqQuery =
    typeof window !== 'undefined' && typeof window.api?.queryPrerequisiteCandidates === 'function'

  const selectedTag = useMemo(
    () =>
      isOpen && selectedTagId
        ? loadedTagsById.get(selectedTagId) ?? tags.find((tag) => tag.id === selectedTagId) ?? null
        : null,
    [isOpen, loadedTagsById, tags, selectedTagId]
  )

  const deleteTargetTag = useMemo(
    () =>
      isOpen && deleteTargetTagId
        ? loadedTagsById.get(deleteTargetTagId) ??
          tags.find((tag) => tag.id === deleteTargetTagId) ??
          null
        : null,
    [isOpen, loadedTagsById, tags, deleteTargetTagId]
  )

  const projectNamesById = useMemo(
    () => (isOpen ? new Map(projects.map((p) => [p.id, p.name])) : new Map<string, string>()),
    [isOpen, projects]
  )

  const localTagGroups = useMemo(
    () =>
      isOpen && tagMenuOpen && !useRemoteTagQuery
        ? filterTagOptions(tags, tagSearch, selectedProjectId, projectNamesById)
        : { currentProject: [], other: [], exactMatch: null, canCreateNew: false, trimmedQuery: '' },
    [isOpen, tagMenuOpen, useRemoteTagQuery, tags, tagSearch, selectedProjectId, projectNamesById]
  )

  const tagGroups = useMemo(() => {
    if (!isOpen || !tagMenuOpen) {
      return {
        currentProject: [] as TagRecord[],
        other: [] as TagRecord[],
        exactMatch: null as TagRecord | null,
        canCreateNew: false,
        trimmedQuery: '',
        total: 0,
        loadedCount: 0,
        hasMore: false
      }
    }
    if (!useRemoteTagQuery) {
      const combined = [...localTagGroups.currentProject, ...localTagGroups.other]
      const visible = combined.slice(0, localTagVisibleCount)
      const currentProject = visible.filter((tag) => selectedProjectId && tag.projectId === selectedProjectId)
      const other = visible.filter((tag) => !(selectedProjectId && tag.projectId === selectedProjectId))
      return {
        currentProject,
        other,
        exactMatch: localTagGroups.exactMatch,
        canCreateNew: localTagGroups.canCreateNew,
        trimmedQuery: localTagGroups.trimmedQuery,
        total: combined.length,
        loadedCount: visible.length,
        hasMore: visible.length < combined.length
      }
    }
    const trimmedQuery = tagSearch.trim()
    const currentProject: TagRecord[] = []
    const other: TagRecord[] = []
    for (const tag of remoteTagState.items) {
      if (selectedProjectId && tag.projectId === selectedProjectId) currentProject.push(tag)
      else other.push(tag)
    }
    return {
      currentProject,
      other,
      exactMatch: remoteTagState.exactMatch,
      canCreateNew: Boolean(trimmedQuery) && !remoteTagState.exactMatch && !remoteTagState.loading,
      trimmedQuery,
      total: remoteTagState.total,
      loadedCount: remoteTagState.items.length,
      hasMore: remoteTagState.hasMore
    }
  }, [
    isOpen,
    tagMenuOpen,
    useRemoteTagQuery,
    localTagGroups,
    localTagVisibleCount,
    selectedProjectId,
    tagSearch,
    remoteTagState
  ])

  const eventsById = useMemo(
    () => (isOpen && dependsOnEventIds.length > 0 ? new Map(allEvents.map((ev) => [ev.eventId, ev])) : new Map<string, CalendarEventItem>()),
    [isOpen, dependsOnEventIds.length, allEvents]
  )
  const completedManualSet = useMemo(
    () => (isOpen ? new Set(completedManualEventIds) : new Set<string>()),
    [isOpen, completedManualEventIds]
  )

  const prerequisiteCandidates = useMemo(
    () =>
      isOpen && !useRemotePrereqQuery
        ? filterPrerequisiteCandidates({
            currentEventId: initialEvent?.eventId ?? null,
            selectedDepIds: dependsOnEventIds,
            selectedTagId,
            selectedProjectId,
            events: allEvents,
            automationsByEventId,
            completedManualEventIds: completedManualSet
          })
        : [],
    [
      isOpen,
      useRemotePrereqQuery,
      initialEvent?.eventId,
      dependsOnEventIds,
      selectedTagId,
      selectedProjectId,
      allEvents,
      automationsByEventId,
      completedManualSet
    ]
  )

  const savedNotesTrimmed = useMemo(
    () => (savedEvent?.notes ?? '').trim(),
    [savedEvent?.notes]
  )

  const calendarOptionNodes = useMemo(
    () =>
      writableCalendars.map((cal) => (
        <option key={cal.name} value={cal.name}>
          {cal.name}
          {cal.isDefault ? t('（默认）') : ''}
        </option>
      )),
    [writableCalendars]
  )

  const branchOptionNodes = useMemo(() => {
    const branches = gitBranchesState.result?.branches ?? []
    const defaultBranch = gitBranchesState.result?.defaultBranch
    return branches.map((branch) => (
      <option key={branch} value={branch}>
        {branch}
        {branch === defaultBranch ? t('（默认）') : ''}
      </option>
    ))
  }, [gitBranchesState.result])

  const handleAgentChange = useCallback((next: AgentLauncherSelection) => {
    setAgentSelection(next)
    if (!next.agentTool) {
      setAutoCreateSession(false)
    }
  }, [])

  const isReadOnly = mode === 'edit' && Boolean(initialEvent?.isReadOnly)
  const agentPickerDisabled = isReadOnly || hasLaunchedAgent(initialAutomation)

  const agentLauncherPickerElement = useMemo(
    () => (
      <AgentLauncherPicker
        options={effectiveAgentLaunchOptions}
        value={agentSelection}
        disabled={agentPickerDisabled}
        onChange={handleAgentChange}
      />
    ),
    [effectiveAgentLaunchOptions, agentSelection, agentPickerDisabled, handleAgentChange]
  )

  const effectiveProjectName = selectedProject?.name ?? unlinkedProjectName ?? ''

  // Initialize form state when modal opens
  useEffect(() => {
    if (!isOpen) return
    timedRange.current = undefined
    setError(null)
    setProjectMenuOpen(false)
    setTagMenuOpen(false)
    setTagSearch('')
    setLocalTagVisibleCount(PICKER_PAGE_SIZE)
    setSelectedDepDetails(new Map())
    setTagDialogOpen(false)
    setTagDialogPrefill('')
    setDeleteTargetTagId(null)
    tagDialogBusyRef.current = false
    deleteDialogBusyRef.current = false
    setSpan('thisEvent')
    setTriggeringNow(false)
    setSelectedProjectId(savedProjectId)
    setSelectedWorkerId(savedWorkerId)
    setRemoteCwdDraft(savedRemoteCwd)
    setRemoteDirListing(null)
    setUnlinkedProjectName(savedUnlinkedName)
    setSelectedTagId(savedAutomation?.tagId ?? null)
    setFallbackTagName(savedAutomation?.tagName ?? null)
    setTitle(savedEvent?.title ?? '')
    setPriority(savedAutomation?.priority ?? 'P1')
    setNotes(savedEvent?.notes ?? '')
    setAgentSelection(savedAgent)
    setAutoCreateSession(Boolean(savedAutomation?.autoCreateSession))
    setAllowEarlyStart(Boolean(savedAutomation?.allowEarlyStart))
    setDependsOnEventIds(savedAutomation?.dependsOnEventIds ?? NO_DEPENDENCIES)
    setCreateWorktree(Boolean(savedAutomation?.createWorktree))
    setWorktreeMode(savedAutomation?.worktreeMode === 'tag_shared' ? 'tag_shared' : 'isolated')
    const initialProj = savedProjectId ? projects.find((p) => p.id === savedProjectId) ?? null : null
    const hasSavedSnapshot = Boolean(savedAutomation?.deliveryMode)
    setPreRunPromptSnapshot(
      hasSavedSnapshot ? (savedAutomation?.preRunPrompt ?? '') : (initialProj?.preRunPrompt ?? '')
    )
    setExecutionSkillTouched(hasSavedSnapshot)
    setExecutionSkillDraft(
      hasSavedSnapshot ? (savedAutomation?.executionSkill ?? null) : (initialProj?.executionSkill ?? null)
    )
    setBaseBranch(savedAutomation?.baseBranch ?? '')

    if (mode === 'edit' && initialEvent) {
      setAllDay(initialEvent.allDay)
      setStartStr(savedDates?.start ?? toDateTimeLocalValue(initialEvent.startAt))
      setEndStr(savedDates?.end ?? toDateTimeLocalValue(initialEvent.endAt))
      setCalendarName(initialEvent.calendarName)
    } else {
      const now = Date.now()
      const start = initialStartAt ?? now
      const end = initialEndAt ?? start + 3600_000
      setAllDay(initialAllDay)
      setStartStr(initialAllDay ? toDateValue(start) : toDateTimeLocalValue(start))
      setEndStr(initialAllDay ? toDateValue(end) : toDateTimeLocalValue(end))
      setCalendarName(defaultWriteCalendar)
    }
  }, [
    isOpen,
    mode,
    initialEvent?.eventId,
    initialStartAt,
    initialEndAt,
    initialAllDay
  ])

  const { skills: executionSkills, loading: loadingExecutionSkills } = useExecutionSkills(
    selectedProjectId,
    isOpen
  )

  // Load remote workers whenever modal opens
  useEffect(() => {
    if (!isOpen || initialRemoteWorkers !== undefined || typeof window === 'undefined') return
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
  }, [isOpen, initialRemoteWorkers])

  // Load Git branches when a project is selected
  useEffect(() => {
    if (!isOpen || !selectedProjectId) {
      setGitBranchesState({ projectId: null, loading: false, result: null })
      return
    }
    let cancelled = false
    setGitBranchesState({ projectId: selectedProjectId, loading: true, result: null })
    void window.api
      .listProjectGitBranches(selectedProjectId)
      .then((res) => {
        if (cancelled) return
        setGitBranchesState({ projectId: selectedProjectId, loading: false, result: res })
        if (!res.isGitRepo) {
          setCreateWorktree(false)
          setBaseBranch('')
        } else {
          setBaseBranch((prev) =>
            prev && res.branches.includes(prev) ? prev : res.defaultBranch ?? res.branches[0] ?? ''
          )
        }
      })
      .catch(() => {
        if (!cancelled) {
          setGitBranchesState({
            projectId: selectedProjectId,
            loading: false,
            result: { isGitRepo: false, defaultBranch: null, branches: [] }
          })
        }
      })
    return () => {
      cancelled = true
    }
  }, [isOpen, selectedProjectId])

  // Close project dropdown on outside click
  useEffect(() => {
    if (!projectMenuOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (projectMenuRef.current && !projectMenuRef.current.contains(e.target as Node)) {
        setProjectMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [projectMenuOpen])

  // Close tag combobox on outside click
  useEffect(() => {
    if (!tagMenuOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (tagMenuRef.current && !tagMenuRef.current.contains(e.target as Node)) {
        setTagMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [tagMenuOpen])

  // Paginated backend tag search (max 20 per page) when the tag dropdown is open
  useEffect(() => {
    if (!isOpen || !tagMenuOpen) return
    if (!useRemoteTagQuery) {
      setLocalTagVisibleCount(PICKER_PAGE_SIZE)
      return
    }
    const seq = ++tagQuerySeqRef.current
    const query = tagSearch.trim()
    const timer = setTimeout(() => {
      setRemoteTagState((prev) => ({ ...prev, loading: true, loadingMore: false }))
      void window.api
        .queryTags({
          query,
          projectId: selectedProjectId,
          limit: PICKER_PAGE_SIZE,
          offset: 0
        })
        .then((res) => {
          if (seq !== tagQuerySeqRef.current) return
          setRemoteTagState({
            items: res.items,
            total: res.total,
            hasMore: res.hasMore,
            nextOffset: res.nextOffset,
            exactMatch: res.exactMatch,
            loading: false,
            loadingMore: false
          })
          if (res.items.length > 0) {
            setLoadedTagsById((prev) => {
              const next = new Map(prev)
              for (const item of res.items) next.set(item.id, item)
              return next
            })
          }
        })
        .catch(() => {
          if (seq !== tagQuerySeqRef.current) return
          setRemoteTagState((prev) => ({ ...prev, loading: false, loadingMore: false }))
        })
    }, query ? 120 : 0)
    return () => {
      clearTimeout(timer)
      tagQuerySeqRef.current++
    }
  }, [isOpen, tagMenuOpen, useRemoteTagQuery, tagSearch, selectedProjectId, tagRefreshNonce])

  const loadMoreTags = useCallback(async () => {
    if (!useRemoteTagQuery) {
      setLocalTagVisibleCount((prev) => prev + PICKER_PAGE_SIZE)
      return
    }
    if (!remoteTagState.hasMore || remoteTagState.loading || remoteTagState.loadingMore) return
    const seq = tagQuerySeqRef.current
    setRemoteTagState((prev) => ({ ...prev, loadingMore: true }))
    try {
      const res = await window.api.queryTags({
        query: tagSearch.trim(),
        projectId: selectedProjectId,
        limit: PICKER_PAGE_SIZE,
        offset: remoteTagState.nextOffset
      })
      if (seq !== tagQuerySeqRef.current) return
      setRemoteTagState((prev) => {
        const seen = new Set(prev.items.map((item) => item.id))
        const appended = res.items.filter((item) => !seen.has(item.id))
        return {
          items: [...prev.items, ...appended],
          total: res.total,
          hasMore: res.hasMore,
          nextOffset: res.nextOffset,
          exactMatch: prev.exactMatch ?? res.exactMatch,
          loading: false,
          loadingMore: false
        }
      })
      if (res.items.length > 0) {
        setLoadedTagsById((prev) => {
          const next = new Map(prev)
          for (const item of res.items) next.set(item.id, item)
          return next
        })
      }
    } catch {
      if (seq === tagQuerySeqRef.current) {
        setRemoteTagState((prev) => ({ ...prev, loadingMore: false }))
      }
    }
  }, [
    useRemoteTagQuery,
    remoteTagState.hasMore,
    remoteTagState.loading,
    remoteTagState.loadingMore,
    remoteTagState.nextOffset,
    tagSearch,
    selectedProjectId
  ])

  if (!isOpen) return null

  const isRecurring = mode === 'edit' && Boolean(initialEvent?.isRecurring)
  const isSelectedProjectGit =
    gitBranchesState.projectId === selectedProjectId && gitBranchesState.result
      ? gitBranchesState.result.isGitRepo
      : selectedProject?.isGitRepo ?? Boolean(selectedProjectId === savedProjectId && savedAutomation?.createWorktree)

  const canAutoCreate = Boolean(agentSelection.agentTool) && !allDay
  const canUseWorktree = Boolean(selectedProjectId) && isSelectedProjectGit
  const effectiveDeliveryMode: ProjectDeliveryMode = savedAutomation?.deliveryMode ?? 'local_only'
  const effectivePreRunPrompt = savedAutomation?.deliveryMode
    ? preRunPromptSnapshot
    : (selectedProject?.preRunPrompt ?? '')
  const projectDefaultExecutionSkill = selectedProject?.executionSkill?.trim() || null
  const effectiveExecutionSkill = executionSkillTouched
    ? (executionSkillDraft?.trim() || null)
    : projectDefaultExecutionSkill
  const worktreeLockedByDelivery = canUseWorktree && deliveryModeRequiresWorktree(effectiveDeliveryMode)
  const effectiveCreateWorktree = canUseWorktree && (worktreeLockedByDelivery || createWorktree)
  const effectiveWorktreeMode: WorktreeMode =
    effectiveCreateWorktree && worktreeMode === 'tag_shared' && Boolean(selectedTagId)
      ? 'tag_shared'
      : 'isolated'
  const tagSharedWorktreePreview = (() => {
    if (effectiveWorktreeMode !== 'tag_shared' || !selectedTagId) return null
    const existingPeer = Object.values(automationsByEventId).find(
      (auto) =>
        auto.tagId === selectedTagId &&
        auto.worktreeMode === 'tag_shared' &&
        Boolean(auto.worktreeBranch) &&
        auto.worktreeCleanedAt == null &&
        (auto.workerId ?? null) === selectedWorkerId &&
        ((selectedProjectId && auto.projectId === selectedProjectId) ||
          (selectedProject?.rootPath && auto.projectPath === selectedProject.rootPath))
    )
    if (existingPeer?.worktreeBranch) {
      return { branchName: existingPeer.worktreeBranch, existing: true }
    }
    const planned = buildTagSharedWorktreeNames({
      tagId: selectedTagId,
      tagName: selectedTag?.name ?? fallbackTagName ?? null,
      projectName: effectiveProjectName || selectedProject?.name || null
    })
    return { branchName: planned.branchName, existing: false }
  })()

  const handleEditorKey = (e: React.KeyboardEvent<HTMLFormElement>) => {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.currentTarget.closest('[inert]')) return
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      if (projectMenuOpen) setProjectMenuOpen(false)
      else if (tagMenuOpen) setTagMenuOpen(false)
      else if (deleteTargetTagId) {
        if (!deleteDialogBusyRef.current) setDeleteTargetTagId(null)
      } else if (tagDialogOpen) {
        if (!tagDialogBusyRef.current) {
          setTagDialogOpen(false)
          titleRef.current?.focus()
        }
      } else if (!submitting) onClose()
    } else if ((e.metaKey || e.ctrlKey) && (e.key === 'Enter' || e.key.toLowerCase() === 's')) {
      e.preventDefault()
      if (!submitting && !isReadOnly && !e.repeat) e.currentTarget.requestSubmit()
    } else if (e.key === 'Tab') {
      const controls = e.currentTarget.querySelectorAll<HTMLElement>(
        'button:enabled, input:enabled, select:enabled, textarea:enabled'
      )
      const first = controls[0]
      const last = controls[controls.length - 1]
      if (e.target === (e.shiftKey ? first : last)) {
        e.preventDefault()
        ;(e.shiftKey ? last : first)?.focus()
      }
    }
  }

  const originalStart = initialEvent?.startAt ?? initialStartAt
  const originalEnd = initialEvent?.endAt ?? initialEndAt

  // Move the end with the start, preserving the duration the user chose.
  const changeStart = (value: string) => {
    const parse = allDay ? parseDateOnlyStart : parseDateTimeLocal
    const from = parse(startStr, originalStart)
    const to = parse(value, originalStart)
    const end = parse(endStr, originalEnd)
    setStartStr(value)
    if (from === null || to === null || end === null || end < from) return
    if (allDay) {
      const date = new Date(to)
      date.setDate(date.getDate() + Math.round((end - from) / 86_400_000))
      setEndStr(toDateValue(date.getTime()))
    } else {
      setEndStr(toDateTimeLocalValue(to + end - from))
    }
  }

  const handleToggleAllDay = () => {
    const next = toggleEventAllDay({ allDay, start: startStr, end: endStr, timed: timedRange.current })
    if (next.allDay) setAutoCreateSession(false)
    timedRange.current = next.timed
    setAllDay(next.allDay)
    setStartStr(next.start)
    setEndStr(next.end)
  }

  const handleAddProjectAction = async () => {
    setProjectMenuOpen(false)
    if (onGoToAddProject) {
      onGoToAddProject()
      return
    }
    if (pickingFolder) return
    setPickingFolder(true)
    try {
      const picked = await onPickProjectFolder()
      if (picked) {
        setSelectedProjectId(picked.id)
        setUnlinkedProjectName(null)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setPickingFolder(false)
    }
  }

  const selectTagOption = (tag: TagRecord | null) => {
    setSelectedTagId(tag?.id ?? null)
    setFallbackTagName(tag?.name ?? null)
    setTagMenuOpen(false)
    setTagSearch('')
    if (tag) {
      if (!selectedProjectId && !unlinkedProjectName && tag.projectId) {
        const matchedProject = projects.find((p) => p.id === tag.projectId)
        if (matchedProject) {
          setSelectedProjectId(matchedProject.id)
          setUnlinkedProjectName(null)
        }
      }
    }
  }

  const openCreateTagDialog = (prefillName = '') => {
    setTagMenuOpen(false)
    setTagSearch('')
    setTagDialogPrefill(prefillName)
    setTagDialogOpen(true)
  }

  const handleTagCreated = (saved: TagRecord) => {
    setSelectedTagId(saved.id)
    setFallbackTagName(saved.name)
    setLoadedTagsById((prev) => {
      const next = new Map(prev)
      next.set(saved.id, saved)
      return next
    })
    setTagRefreshNonce((n) => n + 1)
  }

  const handleTagUpdated = (saved: TagRecord) => {
    if (selectedTagId === saved.id) {
      setFallbackTagName(saved.name)
    }
    setLoadedTagsById((prev) => {
      const next = new Map(prev)
      next.set(saved.id, saved)
      return next
    })
    setTagRefreshNonce((n) => n + 1)
  }

  const handleTagDeleted = (targetId: string, res: DeleteTagResult) => {
    if (selectedTagId === targetId) {
      setSelectedTagId(null)
      setFallbackTagName(null)
    }
    setLoadedTagsById((prev) => {
      if (!prev.has(targetId)) return prev
      const next = new Map(prev)
      next.delete(targetId)
      return next
    })
    setTagRefreshNonce((n) => n + 1)
    setDeleteTargetTagId(null)
    if (savedEvent && res.deletedEventIds.includes(savedEvent.eventId)) {
      onClose()
    }
  }

  const handleSelectWorkerHost = (nextWorkerId: string | null) => {
    setSelectedWorkerId(nextWorkerId)
    setRemoteDirListing(null)
    if (selectedProject && (selectedProject.workerId ?? null) !== nextWorkerId) {
      setSelectedProjectId(null)
      setUnlinkedProjectName(null)
      setCreateWorktree(false)
      setBaseBranch('')
    }
    if (!nextWorkerId) {
      setRemoteCwdDraft('')
    }
  }

  const handleBrowseRemoteDirectory = async (dirPath?: string | null) => {
    if (!selectedWorkerId || !window.api?.listRemoteWorkerDirectory) return
    setLoadingRemoteDir(true)
    try {
      const res = await window.api.listRemoteWorkerDirectory({
        workerId: selectedWorkerId,
        dirPath: dirPath ?? (remoteCwdDraft.trim() || null)
      })
      setRemoteDirListing(res)
      if (!res.ok && res.error) {
        setError(res.error)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : t('无法浏览远程目录'))
    } finally {
      setLoadingRemoteDir(false)
    }
  }

  const buildAutomationPayload = (startAt: number): CalendarEventAutomationInput | null => {
    const shouldResetStatus =
      Boolean(initialAutomation) &&
      (initialAutomation?.status === 'missed' || initialAutomation?.status === 'failed') &&
      autoCreateSession &&
      startAt > Date.now() - 15 * 60_000

    return calendarAutomationForSave({
      projectId: selectedProjectId,
      projectName: effectiveProjectName || null,
      projectPath: selectedProject?.rootPath ?? (selectedWorkerId ? remoteCwdDraft.trim() || null : null),
      workerId: selectedWorkerId,
      tagId: selectedTagId,
      tagName: selectedTag?.name ?? fallbackTagName ?? null,
      priority: priority !== 'P1' || savedAutomation ? priority : undefined,
      agentTool: agentSelection.agentTool,
      agentModel: agentSelection.agentModel,
      agentEffort: agentSelection.agentEffort,
      autoCreateSession: canAutoCreate ? autoCreateSession : false,
      allowEarlyStart: canAutoCreate && autoCreateSession ? allowEarlyStart : false,
      dependsOnEventIds,
      createWorktree: effectiveCreateWorktree,
      worktreeMode: effectiveWorktreeMode,
      baseBranch: effectiveCreateWorktree ? baseBranch.trim() || null : null,
      bindingId: savedAutomation?.bindingId ?? null,
      preRunPrompt: effectivePreRunPrompt.trim() || null,
      executionSkill: effectiveExecutionSkill,
      deliveryMode: effectiveDeliveryMode,
      resetStatusToPending: shouldResetStatus
    }, initialAutomation)
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isReadOnly || submitting) return
    const cleanTitle = title.trim()
    if (!cleanTitle) {
      setError(t('请填写日程标题'))
      titleRef.current?.focus()
      return
    }
    // Date fields lose the exact boundaries of legacy drafts and exclusive midnight ends.
    const keepDates = allDay && savedDates?.start === startStr && savedDates.end === endStr
    const { startAt, endAt } = keepDates && savedEvent ? savedEvent : {
      startAt: allDay ? parseDateOnlyStart(startStr) : parseDateTimeLocal(startStr, originalStart),
      endAt: allDay ? parseDateOnlyEnd(endStr) : parseDateTimeLocal(endStr, originalEnd)
    }
    if (startAt === null || endAt === null) {
      setError(t('请选择有效的开始和结束时间'))
      return
    }
    if (endAt < startAt) {
      setError(t('结束时间不能早于开始时间'))
      return
    }
    if (effectiveCreateWorktree && !baseBranch.trim()) {
      setError(t('已勾选新增 Worktree，请选择源分支'))
      return
    }

    const automationInput = buildAutomationPayload(startAt)

    setSubmitting(true)
    setError(null)
    try {
      if (mode === 'edit' && initialEvent) {
        await onUpdate(
          {
            eventId: initialEvent.eventId,
            baseEventId: initialEvent.baseEventId,
            occurrenceAt: initialEvent.occurrenceAt,
            span: isRecurring ? span : 'thisEvent',
            projectName: effectiveProjectName,
            title: cleanTitle,
            startAt,
            endAt,
            allDay,
            notes,
            calendarName: calendarName || undefined
          },
          automationInput
        )
      } else {
        await onCreate(
          {
            projectName: effectiveProjectName,
            title: cleanTitle,
            startAt,
            endAt,
            allDay,
            notes,
            calendarName: calendarName || undefined
          },
          automationInput
        )
      }
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const handleDelete = async () => {
    if (!initialEvent || isReadOnly || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const removed = await onDelete({
        eventId: initialEvent.eventId,
        baseEventId: initialEvent.baseEventId,
        occurrenceAt: initialEvent.occurrenceAt,
        span: isRecurring ? span : 'thisEvent'
      })
      if (removed) onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  // Manual launch sends only the event ID. The scheduler reads the saved event and automation.
  const savedEffectiveExecutionSkill = savedAutomation?.deliveryMode
    ? (savedAutomation?.executionSkill?.trim() || null)
    : projectDefaultExecutionSkill
  const launchChanged =
    selectedProjectId !== savedProjectId ||
    selectedWorkerId !== savedWorkerId ||
    (!selectedProjectId && (remoteCwdDraft.trim() || '') !== savedRemoteCwd.trim()) ||
    unlinkedProjectName !== savedUnlinkedName ||
    selectedTagId !== (savedAutomation?.tagId ?? null) ||
    priority !== savedPriority ||
    title.trim() !== (savedEvent?.title ?? '').trim() ||
    notes.trim() !== savedNotesTrimmed ||
    agentSelection.agentTool !== savedAgent.agentTool ||
    agentSelection.agentModel !== savedAgent.agentModel ||
    (agentSelection.agentEffort ?? 'default') !== (savedAgent.agentEffort ?? 'default') ||
    effectiveExecutionSkill !== savedEffectiveExecutionSkill ||
    autoCreateSession !== Boolean(savedAutomation?.autoCreateSession) ||
    (canAutoCreate && autoCreateSession ? allowEarlyStart : false) !== Boolean(savedAutomation?.allowEarlyStart) ||
    !sameStringArray(dependsOnEventIds, savedAutomation?.dependsOnEventIds ?? NO_DEPENDENCIES) ||
    effectiveCreateWorktree !== Boolean(savedAutomation?.createWorktree) ||
    (effectiveCreateWorktree &&
      effectiveWorktreeMode !== (savedAutomation?.worktreeMode ?? 'isolated')) ||
    (effectiveCreateWorktree && baseBranch.trim() !== (savedAutomation?.baseBranch ?? '').trim())
  const canStartManually = savedAutomation?.agentTool &&
    !['created', 'running', 'preparing'].includes(savedAutomation.status)
  const launchDisabled = !canStartManually || !agentSelection.agentTool || launchChanged || triggeringNow || submitting
  const addingAgent = savedEvent && !savedAgent.agentTool && agentSelection.agentTool
  const launchHint = (addingAgent || (canStartManually && launchChanged)) && (
    <div role="status" className="text-[11px] text-[#92400E]">
      {agentSelection.agentTool ? t('启动设置已更改，请先保存日程。') : t('已清空智能体，保存后解除关联。')}
    </div>
  )
  const handleTriggerNowClick = async () => {
    if (!savedEvent || !savedAutomation || !onTriggerAutomationNow || launchDisabled) return
    setTriggeringNow(true)
    setError(null)
    try {
      const projectName = selectedProject?.name || savedEvent.projectName || savedAutomation.projectName
      const projectPath = selectedProject?.rootPath ?? savedAutomation.projectPath
      const projectLabel = [projectName, projectPath && shortenPath(projectPath)].filter(Boolean).join(' · ')
      const res = await onTriggerAutomationNow(savedAutomation, savedEvent.title, projectLabel || t('未关联项目'))
      if (res && !res.ok && res.error) {
        setError(res.error)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setTriggeringNow(false)
    }
  }

  const projectPill = effectiveProjectName ? getProjectPillStyle(effectiveProjectName) : null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        onClick={submitting ? undefined : onClose}
        className="fixed inset-0 bg-[#1F2329]/25"
      />

      <form
        role="dialog"
        lang={getLocale()}
        aria-modal="true"
        aria-labelledby="calendar-editor-title"
        onKeyDown={handleEditorKey}
        onSubmit={handleSubmit}
        className="relative z-10 w-full max-w-[500px] bg-white border border-[#DEE0E3] rounded-xl shadow-2xl overflow-hidden flex flex-col"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#EBEDF0] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Calendar className="w-4 h-4 text-[#245BDB]" />
            <h3 id="calendar-editor-title" className="text-[14px] font-semibold text-[#1F2329]">
              {isReadOnly ? t('查看日程') : mode === 'edit' ? t('编辑日程') : t('新建日程')}
            </h3>
            {isRecurring && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#F2F3F5] text-[#646A73] text-[10px]">
                <Repeat className="w-3 h-3" />
                {t('重复日程')}
              </span>
            )}
          </div>
          <button
            type="button"
            autoFocus={isReadOnly}
            disabled={submitting}
            onClick={onClose}
            aria-label={t('关闭日程弹框')}
            className="p-1 rounded-md text-[#646A73] hover:text-[#1F2329] hover:bg-[#F5F6F7] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-3.5 text-xs max-h-[76vh] overflow-y-auto">
          {error && (
            <div className="p-2.5 rounded-md bg-[#FEF3F2] border border-[#FECDCA] text-[#B42318]">
              {error}
            </div>
          )}

          {isReadOnly && (
            <div className="p-2.5 rounded-md bg-[#FFFBEB] border border-[#FDE68A] text-[#92400E]">
              {t('该日程属于只读日历（{0}），不支持直接修改或删除。', initialEvent?.calendarName ?? '')}
            </div>
          )}

          {/* Execution Host Selector (Local Primary vs Remote SSH Workers) */}
          {(remoteWorkers.length > 0 || selectedWorkerId) && (
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="calendar-task-worker-host" className="font-medium text-[#646A73] inline-flex items-center gap-1.5">
                  <Server className="w-3.5 h-3.5 text-[#8F959E]" />
                  <span>{t('执行主机')}</span>
                </label>
                {selectedWorker && selectedWorker.runtime.status === 'connected' && selectedWorker.runtime.detectedTools.length > 0 && (
                  <span className="text-[10.5px] text-[#047857] truncate max-w-[260px]">
                    {t(
                      '可用智能体：{0}',
                      selectedWorker.runtime.detectedTools.map((tool) => TOOL_LABELS[tool] ?? tool).join(' / ')
                    )}
                  </span>
                )}
              </div>
              <div className="relative">
                <select
                  id="calendar-task-worker-host"
                  data-task-worker-select=""
                  disabled={agentPickerDisabled}
                  value={selectedWorkerId ?? ''}
                  onChange={(e) => handleSelectWorkerHost(e.target.value || null)}
                  className="w-full h-[36px] appearance-none pl-3 pr-9 rounded-lg border border-[#DEE0E3] bg-white hover:border-[#C2C6CE] text-xs text-[#1F2329] outline-none focus:border-[#3370FF] focus:ring-2 focus:ring-[#3370FF]/15 disabled:bg-[#F5F6F7] disabled:text-[#646A73] disabled:hover:border-[#DEE0E3] disabled:cursor-not-allowed cursor-pointer transition-colors"
                >
                  <option value="">{t('本机（主控）')}</option>
                  {selectedWorkerId && !remoteWorkers.some((w) => w.id === selectedWorkerId) && (
                    <option value={selectedWorkerId}>
                      {savedAutomation?.workerName || selectedWorkerId}
                    </option>
                  )}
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
              {selectedWorker && selectedWorker.runtime.status !== 'connected' && (
                <p className="text-[10.5px] text-[#B45309]">
                  {t('该工作机当前未连接，任务触发时将尝试自动重连。')}
                </p>
              )}
            </div>
          )}

          {/* Project Selector (Orca-inspired) */}
          <div className="space-y-1" ref={projectMenuRef}>
            <div className="flex items-center justify-between">
              <label className="font-medium text-[#646A73]">{t('项目（可选）')}</label>
              {!isReadOnly && (
                <button
                  type="button"
                  disabled={pickingFolder}
                  onClick={() => void handleAddProjectAction()}
                  title={t('前往自动化页面添加本地项目')}
                  className="inline-flex items-center gap-1 text-[11px] text-[#245BDB] hover:underline font-medium transition-colors cursor-pointer disabled:opacity-50"
                >
                  <FolderPlus className="w-3.5 h-3.5" />
                  <span>{pickingFolder ? t('选择中...') : t('去添加')}</span>
                </button>
              )}
            </div>

            <div className="relative">
              <button
                type="button"
                disabled={isReadOnly}
                onClick={() => setProjectMenuOpen((v) => !v)}
                className={`w-full h-[36px] px-3 rounded-lg border text-xs flex items-center justify-between gap-2 transition-colors ${
                  projectMenuOpen
                    ? 'border-[#3370FF] ring-2 ring-[#3370FF]/15 bg-white'
                    : 'border-[#DEE0E3] bg-white hover:border-[#C2C6CE]'
                } disabled:bg-[#F5F6F7] disabled:cursor-not-allowed cursor-pointer`}
              >
                <div className="flex items-center gap-2 min-w-0 truncate">
                  {projectPill ? (
                    <>
                      <span
                        style={{ backgroundColor: projectPill.bg, color: projectPill.text, borderColor: projectPill.border }}
                        className="w-5 h-5 rounded-md border text-[10px] font-semibold inline-flex items-center justify-center shrink-0 uppercase"
                      >
                        {effectiveProjectName.slice(0, 1)}
                      </span>
                      <span className="font-medium text-[#1F2329] shrink-0">{effectiveProjectName}</span>
                      {selectedProject?.workerId && (
                        <span className="px-1 py-0 rounded bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] text-[10px] font-medium shrink-0 max-w-[84px] truncate">
                          {selectedProject.workerName || 'SSH'}
                        </span>
                      )}
                      <span className="text-[11px] text-[#8F959E] truncate">
                        {selectedProject ? shortenPath(selectedProject.rootPath) : t('未关联本地文件夹')}
                      </span>
                    </>
                  ) : (
                    <>
                      <Folder className="w-3.5 h-3.5 text-[#8F959E] shrink-0" />
                      <span className="text-[#8F959E]">{t('无（不关联项目）')}</span>
                    </>
                  )}
                </div>
                <ChevronDown
                  className={`w-3.5 h-3.5 text-[#8F959E] shrink-0 transition-transform ${
                    projectMenuOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {projectMenuOpen && !isReadOnly && (
                <div className="absolute left-0 right-0 top-[40px] z-30 bg-white border border-[#DEE0E3] rounded-xl shadow-xl p-1.5 space-y-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedProjectId(null)
                      setUnlinkedProjectName(null)
                      setCreateWorktree(false)
                      setBaseBranch('')
                      setProjectMenuOpen(false)
                    }}
                    className={`w-full px-2.5 py-2 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer ${
                      !effectiveProjectName
                        ? 'bg-[#EEF3FF] text-[#245BDB] font-medium'
                        : 'text-[#646A73] hover:bg-[#F5F6F7]'
                    }`}
                  >
                    <span className="inline-flex items-center gap-2">
                      <Folder className="w-3.5 h-3.5" />
                      <span>{t('无（不关联项目）')}</span>
                    </span>
                    {!effectiveProjectName && <Check className="w-3.5 h-3.5" />}
                  </button>

                  {projects.length > 0 && (
                    <div className="max-h-[196px] overflow-y-auto space-y-0.5 pt-0.5">
                      {remoteWorkers.length > 0 && hostMatchingProjects.length > 0 && otherHostProjects.length > 0 && (
                        <div className="px-2 py-0.5 text-[10px] font-medium text-[#8F959E]">
                          {t('当前主机项目')}
                        </div>
                      )}
                      {hostMatchingProjects.map((proj) => {
                        const style = getProjectPillStyle(proj.name)
                        const isSelected = selectedProjectId === proj.id
                        return (
                          <button
                            key={proj.id}
                            type="button"
                            onClick={() => {
                              setSelectedProjectId(proj.id)
                              setSelectedWorkerId(proj.workerId ?? null)
                              setRemoteCwdDraft('')
                              setRemoteDirListing(null)
                              setUnlinkedProjectName(null)
                              setProjectMenuOpen(false)
                            }}
                            className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer ${
                              isSelected
                                ? 'bg-[#F0F2F5] text-[#1F2329] font-medium'
                                : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                            }`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                style={{
                                  backgroundColor: style.bg,
                                  color: style.text,
                                  borderColor: style.border
                                }}
                                className="w-5 h-5 rounded-md border text-[10px] font-semibold inline-flex items-center justify-center shrink-0 uppercase"
                              >
                                {proj.name.slice(0, 1)}
                              </span>
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="truncate">{proj.name}</span>
                                  {proj.workerId && (
                                    <span className="px-1 py-0 rounded bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] text-[9px] shrink-0 max-w-[72px] truncate">
                                      {proj.workerName || 'SSH'}
                                    </span>
                                  )}
                                  {proj.isGitRepo && (
                                    <span className="px-1 py-0.2 rounded bg-[#F2F3F5] text-[9px] text-[#646A73] shrink-0">
                                      Git
                                    </span>
                                  )}
                                </div>
                                <div className="text-[10px] text-[#8F959E] truncate">
                                  {shortenPath(proj.rootPath)}
                                </div>
                              </div>
                            </div>
                            {isSelected && <Check className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />}
                          </button>
                        )
                      })}
                      {otherHostProjects.length > 0 && (
                        <>
                          {remoteWorkers.length > 0 && (
                            <div className="px-2 pt-1.5 pb-0.5 text-[10px] font-medium text-[#8F959E]">
                              {t('其他主机项目')}
                            </div>
                          )}
                          {otherHostProjects.map((proj) => {
                            const style = getProjectPillStyle(proj.name)
                            const isSelected = selectedProjectId === proj.id
                            return (
                              <button
                                key={proj.id}
                                type="button"
                                disabled={agentPickerDisabled && (proj.workerId ?? null) !== selectedWorkerId}
                                onClick={() => {
                                  setSelectedProjectId(proj.id)
                                  setSelectedWorkerId(proj.workerId ?? null)
                                  setRemoteCwdDraft('')
                                  setRemoteDirListing(null)
                                  setUnlinkedProjectName(null)
                                  setProjectMenuOpen(false)
                                }}
                                className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                                  isSelected
                                    ? 'bg-[#F0F2F5] text-[#1F2329] font-medium'
                                    : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                                }`}
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <span
                                    style={{
                                      backgroundColor: style.bg,
                                      color: style.text,
                                      borderColor: style.border
                                    }}
                                    className="w-5 h-5 rounded-md border text-[10px] font-semibold inline-flex items-center justify-center shrink-0 uppercase"
                                  >
                                    {proj.name.slice(0, 1)}
                                  </span>
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-1.5">
                                      <span className="truncate">{proj.name}</span>
                                      <span className="px-1 py-0 rounded bg-[#EFF6FF] text-[#1D4ED8] border border-[#BFDBFE] text-[9px] shrink-0 max-w-[72px] truncate">
                                        {proj.workerId ? (proj.workerName || 'SSH') : t('本机')}
                                      </span>
                                      {proj.isGitRepo && (
                                        <span className="px-1 py-0.2 rounded bg-[#F2F3F5] text-[9px] text-[#646A73] shrink-0">
                                          Git
                                        </span>
                                      )}
                                    </div>
                                    <div className="text-[10px] text-[#8F959E] truncate">
                                      {shortenPath(proj.rootPath)}
                                    </div>
                                  </div>
                                </div>
                                {isSelected && <Check className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />}
                              </button>
                            )
                          })}
                        </>
                      )}
                    </div>
                  )}

                  <div className="border-t border-[#EBEDF0] my-1" />
                  <button
                    type="button"
                    onClick={() => void handleAddProjectAction()}
                    className="w-full px-2.5 py-2 rounded-lg flex items-center gap-2 text-[#245BDB] hover:bg-[#EEF3FF] font-medium cursor-pointer"
                  >
                    <FolderPlus className="w-3.5 h-3.5 text-[#245BDB]" />
                    <span>{t('去添加')}</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Direct remote working directory picker when a remote host is chosen without binding a project */}
          {selectedWorkerId && !selectedProjectId && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="calendar-task-remote-cwd" className="font-medium text-[#646A73]">
                  {t('远端工作目录（可选）')}
                </label>
                {!agentPickerDisabled && (
                  <button
                    type="button"
                    disabled={loadingRemoteDir}
                    onClick={() => void handleBrowseRemoteDirectory()}
                    className="inline-flex items-center gap-1 text-[11px] text-[#245BDB] hover:underline font-medium cursor-pointer disabled:opacity-50"
                  >
                    {loadingRemoteDir ? <Loader2 className="w-3 h-3 animate-spin" /> : <FolderOpen className="w-3 h-3" />}
                    <span>{t('浏览远端目录')}</span>
                  </button>
                )}
              </div>
              <input
                id="calendar-task-remote-cwd"
                data-task-remote-cwd=""
                type="text"
                disabled={agentPickerDisabled}
                value={remoteCwdDraft}
                onChange={(e) => setRemoteCwdDraft(e.target.value)}
                placeholder={t('留空则默认在远端用户主目录执行（如 /workspace/repo）')}
                className="w-full h-[34px] px-2.5 rounded-lg border border-[#DEE0E3] bg-white font-mono text-[11.5px] text-[#1F2329] outline-none focus:border-[#3370FF] focus:ring-2 focus:ring-[#3370FF]/15 disabled:bg-[#F5F6F7]"
              />
              {remoteDirListing && (
                <div className="rounded-lg border border-[#DEE0E3] bg-[#FAFBFC] p-2.5 space-y-2 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[#1F2329] truncate" title={remoteDirListing.currentPath}>
                      {remoteDirListing.currentPath || '~'}
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      {remoteDirListing.parentPath && (
                        <button
                          type="button"
                          disabled={loadingRemoteDir}
                          onClick={() => void handleBrowseRemoteDirectory(remoteDirListing.parentPath)}
                          className="h-6 px-1.5 rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#4E5969] inline-flex items-center gap-0.5 cursor-pointer"
                        >
                          <CornerLeftUp className="w-3 h-3" />
                          <span>{t('上一级')}</span>
                        </button>
                      )}
                      {remoteDirListing.ok && remoteDirListing.currentPath && (
                        <button
                          type="button"
                          onClick={() => {
                            setRemoteCwdDraft(remoteDirListing.currentPath)
                            setRemoteDirListing(null)
                          }}
                          className="h-6 px-2 rounded bg-[#245BDB] hover:bg-[#1E4EC2] text-white font-medium cursor-pointer"
                        >
                          {t('选择当前目录')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setRemoteDirListing(null)}
                        className="h-6 px-1.5 rounded text-[#646A73] hover:text-[#1F2329] cursor-pointer"
                      >
                        {t('关闭')}
                      </button>
                    </div>
                  </div>
                  {remoteDirListing.error ? (
                    <div className="text-[#B42318]">{remoteDirListing.error}</div>
                  ) : remoteDirListing.entries.length === 0 ? (
                    <div className="text-[#8F959E] py-1">{t('当前目录下没有子文件夹')}</div>
                  ) : (
                    <div className="max-h-36 overflow-y-auto divide-y divide-[#EBEDF0] rounded border border-[#EBEDF0] bg-white">
                      {remoteDirListing.entries.map((entry) => (
                        <div key={entry.path} className="flex items-center justify-between gap-2 px-2 py-1 hover:bg-[#F5F8FF]">
                          <button
                            type="button"
                            disabled={loadingRemoteDir}
                            onClick={() => void handleBrowseRemoteDirectory(entry.path)}
                            className="min-w-0 flex-1 flex items-center gap-1.5 text-left text-[#1F2329] cursor-pointer"
                          >
                            {entry.isGitRepo ? (
                              <FolderGit2 className="w-3 h-3 text-[#245BDB] shrink-0" />
                            ) : (
                              <Folder className="w-3 h-3 text-[#8F959E] shrink-0" />
                            )}
                            <span className="truncate font-mono">{entry.name}</span>
                            {entry.isGitRepo && (
                              <span className="px-1 rounded bg-[#EFF6FF] text-[#1D4ED8] text-[9.5px] shrink-0">
                                Git
                              </span>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setRemoteCwdDraft(entry.path)
                              setRemoteDirListing(null)
                            }}
                            className="text-[#245BDB] hover:underline shrink-0 cursor-pointer"
                          >
                            {t('选择')}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Lightweight Tag Selector (backed by tags) */}
          <div className="space-y-1 relative" ref={tagMenuRef}>
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <label className="font-medium text-[#646A73] inline-flex items-center gap-1.5">
                <Tag className="w-3.5 h-3.5 text-[#8F959E]" />
                <span>{t('标签（可选）')}</span>
              </label>
              <div className="flex items-center gap-1.5 flex-wrap">
                {!isReadOnly && (onCreateTag || onUpdateTag || onDeleteTag) && (
                  <button
                    type="button"
                    data-tag-manager-trigger=""
                    onClick={() => openCreateTagDialog()}
                    className="h-6 px-2 rounded-md border border-[#C9DCFF] bg-[#F0F4FF] hover:bg-[#E2EBFF] text-[#245BDB] inline-flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer"
                  >
                    <SlidersHorizontal className="size-3" />
                    <span>{t('标签管理')}</span>
                  </button>
                )}
              </div>
            </div>

            <div className="relative">
              <div
                className={`w-full min-h-[34px] px-2.5 py-1 rounded-lg border text-xs flex items-center justify-between gap-2 transition-colors ${
                  tagMenuOpen
                    ? 'border-[#3370FF] ring-2 ring-[#3370FF]/15 bg-white'
                    : 'border-[#DEE0E3] bg-white hover:border-[#C2C6CE]'
                } ${isReadOnly ? 'bg-[#F5F6F7]' : ''}`}
              >
                <button
                  type="button"
                  data-tag-combobox-trigger
                  disabled={isReadOnly}
                  aria-expanded={tagMenuOpen}
                  aria-haspopup="listbox"
                  aria-label={t('选择标签')}
                  onClick={() => {
                    setTagMenuOpen((open) => {
                      const next = !open
                      if (next && typeof requestAnimationFrame === 'function') {
                        requestAnimationFrame(() => tagSearchInputRef.current?.focus())
                      }
                      return next
                    })
                  }}
                  className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer disabled:cursor-not-allowed"
                >
                  {selectedTag || (selectedTagId && fallbackTagName) ? (
                    <span className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
                      <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-[#F2F4F7] border border-[#E5E7EB] text-[#1F2329] font-medium truncate max-w-full">
                        <Tag className="size-3 text-[#646A73] shrink-0" />
                        <span className="truncate">{selectedTag?.name ?? fallbackTagName}</span>
                      </span>
                    </span>
                  ) : (
                    <span className="text-[#8F959E] truncate">{t('无标签（点击搜索或选择）')}</span>
                  )}
                </button>

                <div className="flex items-center gap-1 shrink-0">
                  {!isReadOnly && (selectedTagId || fallbackTagName) && (
                    <button
                      type="button"
                      aria-label={t('清除标签')}
                      title={t('清除标签')}
                      onClick={(e) => {
                        e.stopPropagation()
                        selectTagOption(null)
                      }}
                      className="size-5 rounded inline-flex items-center justify-center text-[#8F959E] hover:text-[#1F2329] hover:bg-[#F2F3F5] cursor-pointer"
                    >
                      <X className="size-3" />
                    </button>
                  )}
                  <ChevronDown
                    className={`w-3.5 h-3.5 text-[#8F959E] shrink-0 pointer-events-none transition-transform ${
                      tagMenuOpen ? 'rotate-180' : ''
                    }`}
                  />
                </div>
              </div>

              {tagMenuOpen && !isReadOnly && (
                <div
                  data-tag-combobox-menu
                  role="listbox"
                  aria-label={t('标签列表')}
                  className="absolute left-0 right-0 top-[38px] z-30 bg-white border border-[#DEE0E3] rounded-xl shadow-xl p-1.5 space-y-1"
                >
                  <div className="relative">
                    <Search className="size-3.5 text-[#8F959E] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      ref={tagSearchInputRef}
                      type="text"
                      value={tagSearch}
                      onChange={(e) => setTagSearch(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing) return
                        if (e.key === 'Enter') {
                          e.preventDefault()
                          e.stopPropagation()
                          if (tagGroups.exactMatch) {
                            selectTagOption(tagGroups.exactMatch)
                          } else {
                            const matches = [
                              ...tagGroups.currentProject,
                              ...tagGroups.other
                            ]
                            if (matches.length === 1) {
                              selectTagOption(matches[0])
                            } else if (tagGroups.canCreateNew && onCreateTag) {
                              openCreateTagDialog(tagGroups.trimmedQuery)
                            }
                          }
                        } else if (e.key === 'Escape') {
                          e.preventDefault()
                          e.stopPropagation()
                          setTagMenuOpen(false)
                        }
                      }}
                      aria-label={t('搜索标签')}
                      placeholder={t('搜索标签…')}
                      className="w-full h-[30px] pl-8 pr-6 text-xs bg-[#F5F6F7] focus:bg-white border border-transparent focus:border-[#3370FF] rounded-lg outline-none"
                    />
                    {tagSearch && (
                      <button
                        type="button"
                        aria-label={t('清空搜索')}
                        onClick={() => {
                          setTagSearch('')
                          tagSearchInputRef.current?.focus()
                        }}
                        className="absolute right-1.5 top-1/2 -translate-y-1/2 size-4 rounded inline-flex items-center justify-center text-[#8F959E] hover:text-[#1F2329] cursor-pointer"
                      >
                        <X className="size-3" />
                      </button>
                    )}
                  </div>

                  <div
                    className="max-h-[208px] overflow-y-auto space-y-0.5"
                    onScroll={(e) => {
                      const el = e.currentTarget
                      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 28) {
                        void loadMoreTags()
                      }
                    }}
                  >
                    {!tagGroups.trimmedQuery && (
                      <button
                        type="button"
                        role="option"
                        data-tag-option=""
                        aria-selected={!selectedTagId}
                        onClick={() => selectTagOption(null)}
                        className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer ${
                          !selectedTagId
                            ? 'bg-[#EEF3FF] text-[#245BDB] font-medium'
                            : 'text-[#646A73] hover:bg-[#F5F6F7]'
                        }`}
                      >
                        <span>{t('无标签（归入甘特图「无标签」）')}</span>
                        {!selectedTagId && <Check className="size-3.5 shrink-0" />}
                      </button>
                    )}

                    {tagGroups.currentProject.length > 0 && (
                      <div className="pt-1">
                        <div className="px-2 py-0.5 text-[10px] font-medium text-[#8F959E]">
                          {t('当前项目')}
                        </div>
                        {tagGroups.currentProject.map((tag) => {
                          const isSelected = selectedTagId === tag.id
                          return (
                            <button
                              key={tag.id}
                              type="button"
                              role="option"
                              data-tag-option={tag.id}
                              aria-selected={isSelected}
                              onClick={() => selectTagOption(tag)}
                              className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer ${
                                isSelected
                                  ? 'bg-[#EEF3FF] text-[#245BDB] font-medium'
                                  : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                              }`}
                            >
                              <span className="flex items-center gap-1.5 min-w-0">
                                <Tag className="size-3 text-[#8F959E] shrink-0" />
                                <span className="truncate">{tag.name}</span>
                              </span>
                              {isSelected && <Check className="size-3.5 shrink-0" />}
                            </button>
                          )
                        })}
                      </div>
                    )}

                    {tagGroups.other.length > 0 && (
                      <div className="pt-1">
                        {tagGroups.currentProject.length > 0 && (
                          <div className="px-2 py-0.5 text-[10px] font-medium text-[#8F959E]">
                            {t('其他标签')}
                          </div>
                        )}
                        {tagGroups.other.map((tag) => {
                          const isSelected = selectedTagId === tag.id
                          const projName = tag.projectId ? projectNamesById.get(tag.projectId) ?? tag.projectName : tag.projectName
                          return (
                            <button
                              key={tag.id}
                              type="button"
                              role="option"
                              data-tag-option={tag.id}
                              aria-selected={isSelected}
                              onClick={() => selectTagOption(tag)}
                              className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer ${
                                isSelected
                                  ? 'bg-[#EEF3FF] text-[#245BDB] font-medium'
                                  : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                              }`}
                            >
                              <span className="flex items-center gap-1.5 min-w-0">
                                <Tag className="size-3 text-[#8F959E] shrink-0" />
                                {projName && (
                                  <span className="text-[10.5px] text-[#646A73] shrink-0">
                                    [{projName}]
                                  </span>
                                )}
                                <span className="truncate">{tag.name}</span>
                              </span>
                              {isSelected && <Check className="size-3.5 shrink-0" />}
                            </button>
                          )
                        })}
                      </div>
                    )}

                    {useRemoteTagQuery && remoteTagState.loading && tagGroups.loadedCount === 0 && (
                      <div className="px-2.5 py-3 text-center text-[11px] text-[#8F959E]">
                        {t('加载中…')}
                      </div>
                    )}

                    {!(useRemoteTagQuery && remoteTagState.loading) &&
                      tagGroups.currentProject.length === 0 &&
                      tagGroups.other.length === 0 &&
                      !tagGroups.canCreateNew && (
                        <div className="px-2.5 py-3 text-center text-[11px] text-[#8F959E]">
                          {t('暂无匹配标签')}
                        </div>
                      )}

                    {tagGroups.hasMore && (
                      <div className="pt-1 text-center">
                        <button
                          type="button"
                          data-tag-load-more=""
                          disabled={useRemoteTagQuery && remoteTagState.loadingMore}
                          onClick={() => void loadMoreTags()}
                          className="w-full px-2.5 py-1.5 rounded-lg text-[11px] text-[#245BDB] hover:bg-[#EEF3FF] font-medium cursor-pointer disabled:opacity-50"
                        >
                          {useRemoteTagQuery && remoteTagState.loadingMore
                            ? t('加载中…')
                            : t('加载更多（还有 {0} 条）', Math.max(0, tagGroups.total - tagGroups.loadedCount))}
                        </button>
                      </div>
                    )}
                  </div>

                  {onCreateTag && (
                    <div className="pt-1 border-t border-[#EBEDF0]">
                      <button
                        type="button"
                        data-tag-create
                        onClick={() => openCreateTagDialog(tagGroups.canCreateNew ? tagGroups.trimmedQuery : '')}
                        className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 text-left text-[#245BDB] hover:bg-[#EEF3FF] font-medium cursor-pointer"
                      >
                        <Plus className="size-3.5 shrink-0" />
                        <span className="truncate">
                          {tagGroups.canCreateNew
                            ? t('新建标签「{0}」', tagGroups.trimmedQuery)
                            : t('新建标签')}
                        </span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {tagDialogOpen && !isReadOnly && (
              <TagManagerDialog
                tags={tags}
                selectedProjectId={selectedProjectId}
                selectedTagId={selectedTagId}
                projectNamesById={projectNamesById}
                initialNewTagName={tagDialogPrefill}
                onCreateTag={onCreateTag}
                onUpdateTag={onUpdateTag}
                onDeleteTag={onDeleteTag}
                onTagCreated={handleTagCreated}
                onTagUpdated={handleTagUpdated}
                onRequestDeleteTag={setDeleteTargetTagId}
                onBusyChange={(busy) => {
                  tagDialogBusyRef.current = busy
                }}
                onClose={(focusTitle) => {
                  setTagDialogOpen(false)
                  if (focusTitle) titleRef.current?.focus()
                }}
              />
            )}

            {deleteTargetTag && !isReadOnly && onDeleteTag && (
              <TagDeleteConfirmDialog
                key={deleteTargetTag.id}
                tag={deleteTargetTag}
                linkedTaskCount={tagTaskCounts?.[deleteTargetTag.id] ?? 0}
                onDeleteTag={onDeleteTag}
                onDeleted={handleTagDeleted}
                onBusyChange={(busy) => {
                  deleteDialogBusyRef.current = busy
                }}
                onClose={() => setDeleteTargetTagId(null)}
              />
            )}

            {selectedTagId && (
              <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[#FAFBFD] border border-[#EBEDF0] text-[11px]">
                <span className="inline-flex items-center gap-1.5 min-w-0 text-[#646A73]">
                  <FolderOpen className="w-3.5 h-3.5 shrink-0 text-[#245BDB]" />
                  <span className="truncate font-mono" title={`~/.calcode/shared/${selectedTagId}`}>
                    {`~/.calcode/shared/${selectedTagId}`}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    if (!window.api?.openTagSharedDir) return
                    try {
                      const res = await window.api.openTagSharedDir(selectedTagId)
                      if (!res.ok) {
                        setError(res.error || t('无法打开共享目录'))
                      }
                    } catch (err) {
                      setError(err instanceof Error ? err.message : t('无法打开共享目录'))
                    }
                  }}
                  className="shrink-0 px-2 py-0.5 rounded border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#1F2329] font-medium cursor-pointer"
                >
                  {t('打开共享目录')}
                </button>
              </div>
            )}
          </div>

          {/* Event Title & Task Priority */}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label className="block font-medium text-[#646A73]">{t('日程标题')}</label>
              <div
                role="group"
                aria-label={t('优先级')}
                data-task-priority-picker=""
                className="inline-flex items-center gap-0.5 rounded-lg border border-[#E5E7EB] bg-[#F5F6F7] p-0.5"
              >
                {TASK_PRIORITIES.map((level) => {
                  const selected = priority === level
                  const activeColor =
                    level === 'P0'
                      ? 'text-[#B42318]'
                      : level === 'P1'
                        ? 'text-[#245BDB]'
                        : 'text-[#4E5969]'
                  return (
                    <button
                      key={level}
                      type="button"
                      disabled={isReadOnly}
                      aria-pressed={selected}
                      data-task-priority-option={level}
                      onClick={() => setPriority(level)}
                      className={`h-[22px] px-2 rounded-md text-[11px] leading-none transition-colors cursor-pointer disabled:cursor-not-allowed ${
                        selected
                          ? `bg-white ${activeColor} font-semibold shadow-2xs`
                          : 'text-[#646A73] hover:text-[#1F2329]'
                      }`}
                    >
                      {level}
                    </button>
                  )
                })}
              </div>
            </div>
            <input
              type="text"
              ref={titleRef}
              aria-label={t('日程标题')}
              autoFocus
              disabled={isReadOnly}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('输入任务名或日程标题...')}
              className="w-full h-[34px] px-3 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] disabled:bg-[#F5F6F7]"
            />
          </div>

          {/* All-day toggle */}
          <label className="inline-flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              disabled={isReadOnly}
              checked={allDay}
              onChange={handleToggleAllDay}
              className="rounded border-[#DEE0E3] text-[#245BDB]"
            />
            <span className="text-[#1F2329] font-medium">{t('全天日程')}</span>
          </label>

          {/* Start / End Time */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="block font-medium text-[#646A73]">{t('开始时间')}</label>
              <input
                type={allDay ? 'date' : 'datetime-local'}
                disabled={isReadOnly}
                value={startStr}
                aria-label={t('开始时间')}
                onChange={(e) => changeStart(e.target.value)}
                className="w-full h-[34px] px-2.5 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] disabled:bg-[#F5F6F7]"
              />
            </div>
            <div className="space-y-1">
              <label className="block font-medium text-[#646A73]">{t('结束时间')}</label>
              <input
                type={allDay ? 'date' : 'datetime-local'}
                disabled={isReadOnly}
                value={endStr}
                aria-label={t('结束时间')}
                onChange={(e) => setEndStr(e.target.value)}
                className="w-full h-[34px] px-2.5 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] disabled:bg-[#F5F6F7]"
              />
            </div>
          </div>

          {/* Agent & Automation Section */}
          <div className="p-3 rounded-xl bg-[#FAFBFD] border border-[#EBEDF0] space-y-3">
            <div className="space-y-1">
              <label className="font-medium text-[#646A73] inline-flex items-center gap-1.5">
                <Bot className="w-3.5 h-3.5 text-[#8F959E]" />
                <span>{hasLaunchedAgent(initialAutomation) ? t('启动会话的智能体') : t('智能体（可选）')}</span>
              </label>
              {agentLauncherPickerElement}
              {agentSelection.agentTool === 'antigravity' && (
                <p className="text-[11px] text-[#646A73] leading-relaxed pt-0.5">
                  {t('首次在该项目使用 AGY Client 时，请先在 AGY Client「Automations」中启用一次对应的 CalCode 桥接项。')}
                </p>
              )}
            </div>

            <div className="space-y-1">
              <label className="font-medium text-[#646A73] inline-flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-[#8F959E]" />
                <span>{t('执行技能（可选）')}</span>
              </label>
              <ExecutionSkillPicker
                compact
                value={effectiveExecutionSkill}
                onChange={(next) => {
                  setExecutionSkillTouched(true)
                  setExecutionSkillDraft(next)
                }}
                skills={executionSkills}
                loading={loadingExecutionSkills}
                disabled={agentPickerDisabled}
                agentTool={agentSelection.agentTool}
                inheritOption={
                  projectDefaultExecutionSkill
                    ? {
                        active: !executionSkillTouched,
                        label: t('跟随项目默认（{0}）', projectDefaultExecutionSkill),
                        resolvedSkillId: projectDefaultExecutionSkill,
                        onSelect: () => {
                          setExecutionSkillTouched(false)
                          setExecutionSkillDraft(projectDefaultExecutionSkill)
                        }
                      }
                    : null
                }
                ariaLabel={t('执行技能（可选）')}
              />
            </div>

            {/* Two checkboxes (Screenshot 4) */}
            <div className="space-y-2 pt-0.5">
              <label
                className={`flex items-start gap-2 select-none ${
                  !canAutoCreate || isReadOnly ? 'opacity-55 cursor-not-allowed' : 'cursor-pointer'
                }`}
              >
                <input
                  type="checkbox"
                  disabled={isReadOnly || !canAutoCreate}
                  checked={canAutoCreate && autoCreateSession}
                  onChange={(e) => setAutoCreateSession(e.target.checked)}
                  className="mt-0.5 rounded border-[#DEE0E3] text-[#245BDB]"
                />
                <span className="leading-snug">
                  <span className="text-[#1F2329] font-medium block">
                    {t('在任务开始时间自动创建会话')}
                  </span>
                  <span className="text-[11px] text-[#8F959E] block mt-0.5">
                    {!agentSelection.agentTool
                      ? t('请先在上方选择一个已配置的智能体')
                      : allDay
                        ? t('全天日程不支持按开始时间自动触发')
                        : t('到点自动将日程标题与备注传入对应智能体并启动执行')}
                  </span>
                </span>
              </label>

              <label
                className={`flex items-start gap-2 pl-5 select-none ${
                  !canAutoCreate || !autoCreateSession || isReadOnly
                    ? 'opacity-55 cursor-not-allowed'
                    : 'cursor-pointer'
                }`}
              >
                <input
                  type="checkbox"
                  disabled={isReadOnly || !canAutoCreate || !autoCreateSession}
                  checked={canAutoCreate && autoCreateSession && allowEarlyStart}
                  onChange={(e) => setAllowEarlyStart(e.target.checked)}
                  className="mt-0.5 rounded border-[#DEE0E3] text-[#245BDB]"
                />
                <span className="leading-snug">
                  <span className="text-[#1F2329] font-medium block">
                    {t('允许提前开始')}
                  </span>
                  <span className="text-[11px] text-[#8F959E] block mt-0.5">
                    {t('前置依赖全部完成且并发名额空闲时，可不等预定开始时间提前启动')}
                  </span>
                </span>
              </label>

              {/* Prerequisite Dependencies */}
              <div className="pt-1 space-y-1.5">
                <label className="text-[11px] font-medium text-[#646A73] inline-flex items-center gap-1">
                  <Link2 className="w-3 h-3 text-[#8F959E]" />
                  <span>{t('前置依赖（前置完成后才可启动）')}</span>
                </label>

                {dependsOnEventIds.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {dependsOnEventIds.map((depId) => {
                      const depEv = eventsById.get(depId)
                      const cachedDep = selectedDepDetails.get(depId)
                      const depAuto = automationsByEventId[depId]
                      const isCompleted =
                        depAuto?.runState === 'completed' ||
                        completedManualSet.has(depId) ||
                        Boolean(cachedDep?.completed)
                      const isMissing = !depEv && !cachedDep && !isCompleted
                      const isCancelledOrFailed =
                        depAuto?.runState === 'cancelled' ||
                        depAuto?.runState === 'dropped' ||
                        depAuto?.runState === 'failed' ||
                        depAuto?.status === 'failed' ||
                        depAuto?.status === 'interrupted'
                      const label = depEv?.title || cachedDep?.title || depId
                      return (
                        <span
                          key={depId}
                          data-prerequisite-chip={depId}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] max-w-full ${
                            isMissing || isCancelledOrFailed
                              ? 'border-[#FECACA] bg-[#FEF2F2] text-[#B91C1C]'
                              : isCompleted
                                ? 'border-[#BBF7D0] bg-[#F0FDF4] text-[#15803D]'
                                : 'border-[#DEE0E3] bg-white text-[#1F2329]'
                          }`}
                        >
                          <span className="truncate max-w-[200px]" title={label}>
                            {isMissing ? t('已删除：{0}', label) : label}
                          </span>
                          {isCompleted && <Check className="w-3 h-3 shrink-0" />}
                          {!isReadOnly && (
                            <button
                              type="button"
                              aria-label={t('移除前置依赖')}
                              onClick={() =>
                                setDependsOnEventIds((prev) => prev.filter((id) => id !== depId))
                              }
                              className="ml-0.5 text-current opacity-65 hover:opacity-100 cursor-pointer"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          )}
                        </span>
                      )
                    })}
                  </div>
                )}

                {!isReadOnly && (useRemotePrereqQuery || prerequisiteCandidates.length > 0) && (
                  <PrerequisitePicker
                    currentEventId={initialEvent?.eventId ?? null}
                    selectedDepIds={dependsOnEventIds}
                    selectedTagId={selectedTagId}
                    selectedProjectId={selectedProjectId}
                    localCandidates={prerequisiteCandidates}
                    useRemoteQuery={useRemotePrereqQuery}
                    onSelect={(cand) => {
                      setSelectedDepDetails((prev) => {
                        const next = new Map(prev)
                        next.set(cand.eventId, { title: cand.title, completed: cand.completed })
                        return next
                      })
                      setDependsOnEventIds((prev) =>
                        prev.includes(cand.eventId) ? prev : [...prev, cand.eventId]
                      )
                    }}
                    locale={getLocale()}
                  />
                )}
              </div>

              <label
                className={`flex items-start gap-2 select-none ${
                  !canUseWorktree || isReadOnly || worktreeLockedByDelivery ? 'opacity-70 cursor-not-allowed' : 'cursor-pointer'
                }`}
              >
                <input
                  type="checkbox"
                  disabled={isReadOnly || !canUseWorktree || worktreeLockedByDelivery}
                  checked={effectiveCreateWorktree}
                  onChange={(e) => setCreateWorktree(e.target.checked)}
                  className="mt-0.5 rounded border-[#DEE0E3] text-[#245BDB]"
                />
                <span className="leading-snug">
                  <span className="text-[#1F2329] font-medium inline-flex items-center gap-1.5">
                    <span>{t('新增 Worktree')}</span>
                    {worktreeLockedByDelivery && (
                      <span className="px-1.5 py-0.5 rounded bg-[#EEF3FF] text-[#245BDB] text-[10px] font-medium">
                        {t('已由执行后补充动作锁定')}
                      </span>
                    )}
                  </span>
                  <span className="text-[11px] text-[#8F959E] block mt-0.5">
                    {!selectedProjectId
                      ? t('请先关联一个本地 Git 项目文件夹')
                      : gitBranchesState.loading
                        ? t('正在读取 Git 仓库分支...')
                        : !isSelectedProjectGit
                          ? t('当前所选文件夹不是 Git 仓库')
                          : worktreeLockedByDelivery
                            ? t('该任务已配置自动推送或创建 PR/MR，强制使用独立隔离 Worktree')
                            : t('从指定源分支新建隔离 Worktree（~/.calcode/worktrees）')}
                  </span>
                </span>
              </label>

              {/* Worktree Mode + Base Branch */}
              {effectiveCreateWorktree && (
                <div className="pl-5 pt-1 space-y-2">
                  <div className="space-y-1">
                    <div
                      role="group"
                      aria-label={t('使用标签内共用 Worktree')}
                      className="inline-flex w-full rounded-lg bg-[#F2F3F5] p-0.5 border border-[#E5E6EB]"
                    >
                      <button
                        type="button"
                        data-worktree-mode="isolated"
                        aria-pressed={effectiveWorktreeMode === 'isolated'}
                        disabled={agentPickerDisabled}
                        onClick={() => setWorktreeMode('isolated')}
                        className={`flex-1 h-[28px] px-2 rounded-md text-[11px] font-medium transition-colors cursor-pointer disabled:cursor-not-allowed ${
                          effectiveWorktreeMode === 'isolated'
                            ? 'bg-white text-[#1F2329] shadow-2xs'
                            : 'text-[#646A73] hover:text-[#1F2329]'
                        }`}
                      >
                        {t('独立 Worktree')}
                      </button>
                      <button
                        type="button"
                        data-worktree-mode="tag_shared"
                        aria-pressed={effectiveWorktreeMode === 'tag_shared'}
                        disabled={agentPickerDisabled || !selectedTagId}
                        title={
                          !selectedTagId
                            ? t('请先在上方选择标签，才可使用标签内共用 Worktree')
                            : undefined
                        }
                        onClick={() => setWorktreeMode('tag_shared')}
                        className={`flex-1 h-[28px] px-2 rounded-md text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                          effectiveWorktreeMode === 'tag_shared'
                            ? 'bg-white text-[#245BDB] shadow-2xs'
                            : 'text-[#646A73] hover:text-[#1F2329]'
                        }`}
                      >
                        {t('使用标签内共用 Worktree')}
                      </button>
                    </div>
                    {!selectedTagId && (
                      <p className="text-[10.5px] text-[#8F959E]">
                        {t('请先在上方选择标签，才可使用标签内共用 Worktree')}
                      </p>
                    )}
                    {tagSharedWorktreePreview && (
                      <div
                        data-tag-shared-worktree-preview=""
                        className="rounded-lg border border-[#D8E1F0] bg-[#F7FAFF] px-2.5 py-2 space-y-1"
                      >
                        <div className="flex items-center justify-between gap-2 min-w-0">
                          <span className="inline-flex items-center gap-1 text-[11px] font-mono font-medium text-[#1F2329] truncate">
                            <GitBranch className="w-3 h-3 text-[#245BDB] shrink-0" />
                            <span className="truncate">{tagSharedWorktreePreview.branchName}</span>
                          </span>
                          <span
                            className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium ${
                              tagSharedWorktreePreview.existing
                                ? 'bg-[#ECFDF3] text-[#15803D]'
                                : 'bg-[#EEF3FF] text-[#245BDB]'
                            }`}
                          >
                            {tagSharedWorktreePreview.existing
                              ? t('已存在，将复用')
                              : t('启动时自动创建')}
                          </span>
                        </div>
                        <p className="text-[10.5px] text-[#646A73] leading-relaxed">
                          {t('同标签下使用相同规则定位 Worktree 与分支；未创建时从下方源分支自动创建，已存在则直接复用。')}
                        </p>
                      </div>
                    )}
                  </div>

                  <div className="space-y-1">
                    <label className="text-[11px] font-medium text-[#646A73] inline-flex items-center gap-1">
                      <GitBranch className="w-3 h-3 text-[#8F959E]" />
                      <span>{t('源分支')}</span>
                    </label>
                    <div className="relative">
                      <select
                        disabled={isReadOnly || gitBranchesState.loading}
                        value={baseBranch}
                        onChange={(e) => setBaseBranch(e.target.value)}
                        className="w-full h-[34px] appearance-none pl-3 pr-9 bg-white hover:border-[#C2C6CE] border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] focus:ring-2 focus:ring-[#3370FF]/15 disabled:bg-[#F5F6F7] disabled:cursor-not-allowed cursor-pointer transition-colors"
                      >
                        {gitBranchesState.loading ? (
                          <option value="">{t('正在加载分支...')}</option>
                        ) : (gitBranchesState.result?.branches.length ?? 0) === 0 ? (
                          <option value="">{t('未检测到可用分支')}</option>
                        ) : (
                          branchOptionNodes
                        )}
                      </select>
                      <ChevronDown
                        aria-hidden="true"
                        className="w-3.5 h-3.5 text-[#8F959E] pointer-events-none absolute right-3 top-1/2 -translate-y-1/2"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Live execution status bar in edit mode */}
            {mode === 'edit' && initialAutomation && initialAutomation.agentTool && (
              <div className="pt-2 border-t border-[#EBEDF0] flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0 text-[11px]">
                  {initialAutomation.status === 'created' ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5 text-[#15803D] shrink-0" />
                      <span className="text-[#15803D] font-medium truncate">
                        {t('已创建会话')}
                        {initialAutomation.worktreeBranch
                          ? ` · ${initialAutomation.worktreeBranch}`
                          : ''}
                      </span>
                    </>
                  ) : initialAutomation.status === 'running' || initialAutomation.status === 'preparing' ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 text-[#245BDB] animate-spin shrink-0" />
                      <span className="text-[#245BDB] font-medium">
                        {initialAutomation.status === 'preparing' ? t('正在准备工作目录…') : t('正在创建会话…')}
                      </span>
                    </>
                  ) : initialAutomation.status === 'interrupted' ? (
                    <>
                      <AlertCircle className="w-3.5 h-3.5 text-[#B45309] shrink-0" />
                      <span className="text-[#92400E] leading-relaxed">
                        <strong>{t('中断待核查')}</strong> · {calendarError(initialAutomation) || t('上次可能已启动，请先检查已有会话。')}
                      </span>
                    </>
                  ) : initialAutomation.status === 'queued' ? (
                    <>
                      <Clock className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
                      <span className="text-[#B45309] font-medium truncate">
                        {calendarError(initialAutomation) || t('排队中，等待自动启动')}
                      </span>
                    </>
                  ) : initialAutomation.status === 'missed' ? (
                    <>
                      <Clock className="w-3.5 h-3.5 text-[#B45309] shrink-0" />
                      <span className="text-[#B45309] truncate">
                        {t('已错过开始时间（超过 15 分钟）')}
                      </span>
                    </>
                  ) : initialAutomation.status === 'failed' ? (
                    <>
                      <AlertCircle className="w-3.5 h-3.5 text-[#B42318] shrink-0" />
                      <span
                        title={initialAutomation.lastError ?? ''}
                        className="text-[#B42318] truncate"
                      >
                        {t('创建失败：{0}', initialAutomation.lastError || t('未知错误'))}
                      </span>
                    </>
                  ) : launchChanged ? (
                    launchHint
                  ) : initialAutomation.autoCreateSession ? (
                    <>
                      <Clock className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />
                      <span className="text-[#646A73] truncate">{t('等待到达开始时间自动创建')}</span>
                    </>
                  ) : (
                    <span className="text-[#8F959E] truncate">{t('已关联智能体（未开启定时触发）')}</span>
                  )}
                </div>

                {onTriggerAutomationNow &&
                  canStartManually && (
                    <button
                      type="button"
                      disabled={launchDisabled}
                      onClick={handleTriggerNowClick}
                      className="shrink-0 h-[26px] px-2.5 rounded-md bg-white hover:bg-[#EEF3FF] border border-[#D0D7DE] text-[#245BDB] font-medium text-[11px] inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {triggeringNow ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Play className="w-3 h-3" />
                      )}
                      <span>
                        {initialAutomation.status === 'interrupted' ? t('核查后重试') :
                          initialAutomation.status === 'failed' ? t('重试启动') : t('立即启动')}
                      </span>
                    </button>
                  )}
              </div>
            )}
            {/* Preserve retry warnings and queue status alongside unsaved edits. */}
            {(!initialAutomation?.agentTool || initialAutomation.status !== 'pending') && launchHint}
          </div>

          {/* Target Calendar (macOS EventKit only; non-macOS stores events locally in SQLite) */}
          {isMacPlatform() && (
            <div className="space-y-1">
              <label className="block font-medium text-[#646A73]">{t('所属 macOS 日历')}</label>
              <div className="relative">
                <select
                  disabled={isReadOnly}
                  value={calendarName}
                  onChange={(e) => setCalendarName(e.target.value)}
                  className="w-full h-[34px] appearance-none pl-3 pr-9 bg-white hover:border-[#C2C6CE] border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] focus:ring-2 focus:ring-[#3370FF]/15 disabled:bg-[#F5F6F7] disabled:cursor-not-allowed cursor-pointer transition-colors"
                >
                  {(mode === 'create' || initialEvent?.eventId.startsWith('local-') || !calendarName) && (
                    <option value="">{t('跟随 macOS 系统默认日历')}</option>
                  )}
                  {calendarName && !writableCalendars.some(cal => cal.name === calendarName) && (
                    <option disabled value={calendarName}>
                      {calendars.length && !isReadOnly ? t('{0}（请核对目标日历）', calendarName) : calendarName}
                    </option>
                  )}
                  {calendarOptionNodes}
                </select>
                <ChevronDown
                  aria-hidden="true"
                  className="w-3.5 h-3.5 text-[#8F959E] pointer-events-none absolute right-3 top-1/2 -translate-y-1/2"
                />
              </div>
            </div>
          )}

          {/* Notes */}
          <div className="space-y-1">
            <label className="block font-medium text-[#646A73]">{t('备注')}</label>
            <textarea
              rows={3}
              disabled={isReadOnly}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder={t('可选备注信息（自动创建会话时将一并作为任务说明传入）...')}
              className="w-full p-2.5 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] resize-y disabled:bg-[#F5F6F7]"
            />
          </div>

          {/* Recurring Span Choice */}
          {isRecurring && !isReadOnly && (
            <div className="p-2.5 rounded-lg bg-[#FAFBFD] border border-[#EBEDF0] space-y-1.5">
              <div className="text-[11px] font-medium text-[#646A73]">
                {t('重复日程生效范围（保存或删除时生效）')}
              </div>
              <div className="flex items-center gap-4">
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name="recurringSpan"
                    checked={span === 'thisEvent'}
                    onChange={() => setSpan('thisEvent')}
                  />
                  <span>{t('仅此日程')}</span>
                </label>
                <label className="inline-flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="radio"
                    name="recurringSpan"
                    checked={span === 'futureEvents'}
                    onChange={() => setSpan('futureEvents')}
                  />
                  <span>{t('此日程及将来所有')}</span>
                </label>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 bg-[#FAFBFD] border-t border-[#EBEDF0] flex items-center justify-between gap-2">
          <div>
            {mode === 'edit' && !isReadOnly && (
              <button
                type="button"
                disabled={submitting}
                onClick={handleDelete}
                className="h-[32px] px-3 inline-flex items-center gap-1.5 text-xs font-medium text-[#B42318] bg-white hover:bg-[#FEF3F2] border border-[#FECDCA] rounded-md cursor-pointer disabled:opacity-50"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{t('删除')}</span>
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={onClose}
              className="h-[32px] px-3.5 text-xs font-medium text-[#646A73] bg-white hover:bg-[#F5F6F7] border border-[#DEE0E3] rounded-md cursor-pointer"
            >
              {t('取消')}
            </button>
            {!isReadOnly && (
              <button
                type="submit"
                disabled={submitting}
                className="h-[32px] px-4 text-xs font-medium text-white bg-[#245BDB] hover:bg-[#3370FF] disabled:opacity-60 rounded-md cursor-pointer"
              >
                {submitting ? t('保存中...') : t('保存')}
              </button>
            )}
          </div>
        </div>
      </form>
    </div>
  )
}


// Searchable, paginated (20 items per page) prerequisite combobox backed by
// main-process `queryPrerequisiteCandidates` (with client-side fallback for pure SSR tests).
const PrerequisitePicker = memo(function PrerequisitePicker({
  currentEventId,
  selectedDepIds,
  selectedTagId,
  selectedProjectId,
  localCandidates,
  useRemoteQuery,
  onSelect
}: {
  currentEventId: string | null
  selectedDepIds: readonly string[]
  selectedTagId: string | null
  selectedProjectId: string | null
  localCandidates: PrerequisiteCandidate[]
  useRemoteQuery: boolean
  onSelect: (candidate: { eventId: string; title: string; completed: boolean }) => void
  locale: string
}) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const [localVisibleCount, setLocalVisibleCount] = useState(PICKER_PAGE_SIZE)
  const [remoteState, setRemoteState] = useState<{
    items: PrerequisiteCandidateItem[]
    total: number
    hasMore: boolean
    nextOffset: number
    loading: boolean
    loadingMore: boolean
  }>({
    items: [],
    total: 0,
    hasMore: false,
    nextOffset: 0,
    loading: false,
    loadingMore: false
  })
  const containerRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const querySeqRef = useRef(0)
  const selectedDepKey = selectedDepIds.join(',')

  useEffect(() => {
    if (!open) return
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [open])

  useEffect(() => {
    if (!open) return
    if (!useRemoteQuery) {
      setLocalVisibleCount(PICKER_PAGE_SIZE)
      return
    }
    const seq = ++querySeqRef.current
    const query = search.trim()
    const timer = setTimeout(() => {
      setRemoteState((prev) => ({ ...prev, loading: true, loadingMore: false }))
      void window.api
        .queryPrerequisiteCandidates({
          currentEventId,
          selectedDepIds,
          selectedTagId,
          selectedProjectId,
          query,
          limit: PICKER_PAGE_SIZE,
          offset: 0
        })
        .then((res) => {
          if (seq !== querySeqRef.current) return
          setRemoteState({
            items: res.items,
            total: res.total,
            hasMore: res.hasMore,
            nextOffset: res.nextOffset,
            loading: false,
            loadingMore: false
          })
        })
        .catch(() => {
          if (seq !== querySeqRef.current) return
          setRemoteState((prev) => ({ ...prev, loading: false, loadingMore: false }))
        })
    }, query ? 120 : 0)
    return () => {
      clearTimeout(timer)
      querySeqRef.current++
    }
  }, [
    open,
    useRemoteQuery,
    currentEventId,
    selectedDepKey,
    selectedTagId,
    selectedProjectId,
    search
  ])

  const loadMore = useCallback(async () => {
    if (!useRemoteQuery) {
      setLocalVisibleCount((prev) => prev + PICKER_PAGE_SIZE)
      return
    }
    if (!remoteState.hasMore || remoteState.loading || remoteState.loadingMore) return
    const seq = querySeqRef.current
    setRemoteState((prev) => ({ ...prev, loadingMore: true }))
    try {
      const res = await window.api.queryPrerequisiteCandidates({
        currentEventId,
        selectedDepIds,
        selectedTagId,
        selectedProjectId,
        query: search.trim(),
        limit: PICKER_PAGE_SIZE,
        offset: remoteState.nextOffset
      })
      if (seq !== querySeqRef.current) return
      setRemoteState((prev) => {
        const seen = new Set(prev.items.map((item) => item.eventId))
        const appended = res.items.filter((item) => !seen.has(item.eventId))
        return {
          items: [...prev.items, ...appended],
          total: res.total,
          hasMore: res.hasMore,
          nextOffset: res.nextOffset,
          loading: false,
          loadingMore: false
        }
      })
    } catch {
      if (seq === querySeqRef.current) {
        setRemoteState((prev) => ({ ...prev, loadingMore: false }))
      }
    }
  }, [
    useRemoteQuery,
    remoteState.hasMore,
    remoteState.loading,
    remoteState.loadingMore,
    remoteState.nextOffset,
    currentEventId,
    selectedDepIds,
    selectedTagId,
    selectedProjectId,
    search
  ])

  const filteredLocal = useMemo(() => {
    if (useRemoteQuery || !open) return []
    const needle = search.trim().toLowerCase()
    if (!needle) return localCandidates
    return localCandidates.filter((cand) => cand.title.toLowerCase().includes(needle))
  }, [useRemoteQuery, open, localCandidates, search])

  const visibleItems: Array<{
    eventId: string
    title: string
    projectName?: string | null
    completed: boolean
  }> = useRemoteQuery ? remoteState.items : filteredLocal.slice(0, localVisibleCount)
  const totalCount = useRemoteQuery ? remoteState.total : filteredLocal.length
  const hasMore = useRemoteQuery ? remoteState.hasMore : localVisibleCount < filteredLocal.length

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        data-prerequisite-combobox-trigger=""
        aria-label={t('添加前置依赖')}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => {
          setOpen((prev) => {
            const next = !prev
            if (next && typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => searchInputRef.current?.focus())
            }
            return next
          })
        }}
        className={`w-full h-[30px] pl-2.5 pr-8 rounded-lg border text-[11.5px] flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
          open
            ? 'border-[#3370FF] ring-2 ring-[#3370FF]/15 bg-white text-[#1F2329]'
            : 'border-[#DEE0E3] bg-white hover:border-[#C2C6CE] text-[#646A73]'
        }`}
      >
        <span className="truncate">{t('+ 添加前置任务...')}</span>
        <ChevronDown
          aria-hidden="true"
          className={`w-3.5 h-3.5 text-[#8F959E] pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && (
        <div
          data-prerequisite-combobox-menu=""
          role="listbox"
          aria-label={t('前置任务列表')}
          className="absolute left-0 right-0 top-[34px] z-30 bg-white border border-[#DEE0E3] rounded-xl shadow-xl p-1.5 space-y-1"
        >
          <div className="relative">
            <Search className="size-3.5 text-[#8F959E] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="text"
              data-prerequisite-search=""
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setOpen(false)
                }
              }}
              aria-label={t('搜索前置任务')}
              placeholder={t('搜索前置任务…')}
              className="w-full h-[30px] pl-8 pr-6 text-xs bg-[#F5F6F7] focus:bg-white border border-transparent focus:border-[#3370FF] rounded-lg outline-none"
            />
            {search && (
              <button
                type="button"
                aria-label={t('清空搜索')}
                onClick={() => {
                  setSearch('')
                  searchInputRef.current?.focus()
                }}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 size-4 rounded inline-flex items-center justify-center text-[#8F959E] hover:text-[#1F2329] cursor-pointer"
              >
                <X className="size-3" />
              </button>
            )}
          </div>

          <div
            className="max-h-[208px] overflow-y-auto space-y-0.5"
            onScroll={(e) => {
              const el = e.currentTarget
              if (el.scrollTop + el.clientHeight >= el.scrollHeight - 28) {
                void loadMore()
              }
            }}
          >
            {useRemoteQuery && remoteState.loading && visibleItems.length === 0 ? (
              <div className="px-2.5 py-3 text-center text-[11px] text-[#8F959E]">
                {t('加载中…')}
              </div>
            ) : visibleItems.length === 0 ? (
              <div className="px-2.5 py-3 text-center text-[11px] text-[#8F959E]">
                {t('暂无匹配的前置任务')}
              </div>
            ) : (
              visibleItems.map((cand) => (
                <button
                  key={cand.eventId}
                  type="button"
                  role="option"
                  data-prerequisite-option={cand.eventId}
                  aria-selected={false}
                  onClick={() => {
                    onSelect(cand)
                    if (useRemoteQuery) {
                      setRemoteState((prev) => ({
                        ...prev,
                        items: prev.items.filter((item) => item.eventId !== cand.eventId),
                        total: Math.max(0, prev.total - 1)
                      }))
                    }
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 text-left text-xs text-[#1F2329] hover:bg-[#F5F6F7] cursor-pointer"
                >
                  {cand.completed ? (
                    <Check className="size-3.5 text-[#15803D] shrink-0" />
                  ) : (
                    <span className="size-1.5 mx-1 rounded-full bg-[#94A3B8] shrink-0" />
                  )}
                  {cand.projectName && (
                    <span className="text-[10.5px] text-[#646A73] shrink-0">
                      [{cand.projectName}]
                    </span>
                  )}
                  <span className="truncate" title={cand.title}>
                    {cand.title}
                  </span>
                </button>
              ))
            )}

            {hasMore && (
              <div className="pt-1 text-center">
                <button
                  type="button"
                  data-prerequisite-load-more=""
                  disabled={useRemoteQuery && remoteState.loadingMore}
                  onClick={() => void loadMore()}
                  className="w-full px-2.5 py-1.5 rounded-lg text-[11px] text-[#245BDB] hover:bg-[#EEF3FF] font-medium cursor-pointer disabled:opacity-50"
                >
                  {useRemoteQuery && remoteState.loadingMore
                    ? t('加载中…')
                    : t('加载更多（还有 {0} 条）', Math.max(0, totalCount - visibleItems.length))}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
})
