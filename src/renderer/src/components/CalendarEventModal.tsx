import { getLocale, t } from '../../../shared/i18n'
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
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Link2,
  Loader2,
  Play,
  Plus,
  Repeat,
  Search,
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
  ExecutionSkillSummary,
  GitBranchListResult,
  ProjectDeliveryMode,
  ProjectRecord,
  TagRecord,
  TaskPriority,
  UpdateCalendarEventInput
} from '../../../shared/types'
import {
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
  const savedPriority: TaskPriority = savedAutomation?.priority ?? 'P1'
  // Preserves plain-text projectName for existing synced events whose project folder hasn't been linked yet
  const savedUnlinkedName = savedProjectId ? null : savedEvent?.projectName || savedAutomation?.projectName || null
  const savedAgent: AgentLauncherSelection = {
    agentTool: savedAutomation?.agentTool ?? null,
    agentModel: savedAutomation?.agentModel ?? null,
    agentEffort: savedAutomation?.agentEffort ?? null
  }
  const [selectedProjectId, setSelectedProjectId] = useState(savedProjectId)
  const [unlinkedProjectName, setUnlinkedProjectName] = useState(savedUnlinkedName)
  const [projectMenuOpen, setProjectMenuOpen] = useState(false)
  const [pickingFolder, setPickingFolder] = useState(false)

  const [selectedTagId, setSelectedTagId] = useState(savedAutomation?.tagId ?? null)
  const [fallbackTagName, setFallbackTagName] = useState<string | null>(null)
  const [tagMenuOpen, setTagMenuOpen] = useState(false)
  const [tagSearch, setTagSearch] = useState('')
  const [tagDialogOpen, setTagDialogOpen] = useState(false)
  const [tagDialogPrefill, setTagDialogPrefill] = useState('')
  const [deleteTargetTagId, setDeleteTargetTagId] = useState<string | null>(null)
  const tagDialogBusyRef = useRef(false)
  const deleteDialogBusyRef = useRef(false)

  const [title, setTitle] = useState(savedEvent?.title ?? '')
  const [priority, setPriority] = useState<TaskPriority>(savedPriority)
  const [reviewScope, setReviewScope] = useState('')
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
  const [preRunPromptSnapshot, setPreRunPromptSnapshot] = useState<string>(
    savedAutomation?.preRunPrompt ?? ''
  )
  const [executionSkillTouched, setExecutionSkillTouched] = useState<boolean>(
    Boolean(savedAutomation?.deliveryMode)
  )
  const [executionSkillDraft, setExecutionSkillDraft] = useState<string | null>(
    savedAutomation?.executionSkill ?? null
  )
  const [executionSkillsState, setExecutionSkillsState] = useState<{
    loading: boolean
    items: ExecutionSkillSummary[]
  }>({ loading: false, items: [] })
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

  const selectedTag = useMemo(
    () => (isOpen && selectedTagId ? tags.find((tag) => tag.id === selectedTagId) ?? null : null),
    [isOpen, tags, selectedTagId]
  )

  const deleteTargetTag = useMemo(
    () => (isOpen && deleteTargetTagId ? tags.find((tag) => tag.id === deleteTargetTagId) ?? null : null),
    [isOpen, tags, deleteTargetTagId]
  )

  const projectNamesById = useMemo(
    () => (isOpen ? new Map(projects.map((p) => [p.id, p.name])) : new Map<string, string>()),
    [isOpen, projects]
  )

  const tagGroups = useMemo(
    () =>
      isOpen && tagMenuOpen
        ? filterTagOptions(tags, tagSearch, selectedProjectId, projectNamesById)
        : { currentProject: [], other: [], exactMatch: null, canCreateNew: false, trimmedQuery: '' },
    [isOpen, tagMenuOpen, tags, tagSearch, selectedProjectId, projectNamesById]
  )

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
      isOpen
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
        options={agentLaunchOptions}
        value={agentSelection}
        disabled={agentPickerDisabled}
        onChange={handleAgentChange}
      />
    ),
    [agentLaunchOptions, agentSelection, agentPickerDisabled, handleAgentChange]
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
    setTagDialogOpen(false)
    setTagDialogPrefill('')
    setDeleteTargetTagId(null)
    tagDialogBusyRef.current = false
    deleteDialogBusyRef.current = false
    setSpan('thisEvent')
    setTriggeringNow(false)
    setSelectedProjectId(savedProjectId)
    setUnlinkedProjectName(savedUnlinkedName)
    setSelectedTagId(savedAutomation?.tagId ?? null)
    setFallbackTagName(savedAutomation?.tagName ?? null)
    setReviewScope(savedEvent?.reviewScope || '')
    setTitle(savedEvent?.title ?? '')
    setPriority(savedAutomation?.priority ?? 'P1')
    setNotes(savedEvent?.notes ?? '')
    setAgentSelection(savedAgent)
    setAutoCreateSession(Boolean(savedAutomation?.autoCreateSession))
    setAllowEarlyStart(Boolean(savedAutomation?.allowEarlyStart))
    setDependsOnEventIds(savedAutomation?.dependsOnEventIds ?? NO_DEPENDENCIES)
    setCreateWorktree(Boolean(savedAutomation?.createWorktree))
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

  // Load Git branches when a project is selected
  useEffect(() => {
    if (!isOpen) return
    const listSkills = window.api?.listExecutionSkills
    if (!listSkills) {
      setExecutionSkillsState({ loading: false, items: [] })
      return
    }
    let cancelled = false
    setExecutionSkillsState((prev) => ({ ...prev, loading: true }))
    void listSkills(selectedProjectId ?? null)
      .then((items) => {
        if (!cancelled) setExecutionSkillsState({ loading: false, items })
      })
      .catch(() => {
        if (!cancelled) setExecutionSkillsState({ loading: false, items: [] })
      })
    return () => {
      cancelled = true
    }
  }, [isOpen, selectedProjectId])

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
  }

  const handleTagUpdated = (saved: TagRecord) => {
    if (selectedTagId === saved.id) {
      setFallbackTagName(saved.name)
    }
  }

  const handleTagDeleted = (targetId: string, res: DeleteTagResult) => {
    if (selectedTagId === targetId) {
      setSelectedTagId(null)
      setFallbackTagName(null)
    }
    setDeleteTargetTagId(null)
    if (savedEvent && res.deletedEventIds.includes(savedEvent.eventId)) {
      onClose()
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
      projectPath: selectedProject?.rootPath ?? null,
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
    if (reviewScope && (endAt <= startAt || allDay || initialAutomation)) {
      setError(t('集中验收仅适用于不含自动化任务的分时日程'))
      return
    }
    if (!reviewScope && effectiveCreateWorktree && !baseBranch.trim()) {
      setError(t('已勾选新增 Worktree，请选择源分支'))
      return
    }

    const automationInput = reviewScope ? null : buildAutomationPayload(startAt)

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
            ...(reviewScope || savedEvent?.reviewScope ? { reviewScope: reviewScope || null } : {}),
            projectName: reviewScope ? undefined : effectiveProjectName,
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
            ...(reviewScope || savedEvent?.reviewScope ? { reviewScope: reviewScope || null } : {}),
            projectName: reviewScope ? undefined : effectiveProjectName,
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

          {!reviewScope && <>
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
                    <div className="max-h-[168px] overflow-y-auto space-y-0.5 pt-0.5">
                      {projects.map((proj) => {
                        const style = getProjectPillStyle(proj.name)
                        const isSelected = selectedProjectId === proj.id
                        return (
                          <button
                            key={proj.id}
                            type="button"
                            onClick={() => {
                              setSelectedProjectId(proj.id)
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

                  <div className="max-h-[208px] overflow-y-auto space-y-0.5">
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

                    {tagGroups.currentProject.length === 0 &&
                      tagGroups.other.length === 0 &&
                      !tagGroups.canCreateNew && (
                        <div className="px-2.5 py-3 text-center text-[11px] text-[#8F959E]">
                          {t('暂无匹配标签')}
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

          </>}
          {/* Event Title & Task Priority */}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <label className="block font-medium text-[#646A73]">{t('日程标题')}</label>
              <div
                role="group"
                aria-label={t('优先级')}
                hidden={!!reviewScope}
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

          {!initialAutomation && !allDay && (
            <label className="flex items-center justify-between gap-2 text-xs text-[#646A73]">
              {t('日程用途')}
              <select className="min-w-0 max-w-3/4 rounded-md px-2 py-1.5 border border-[#DEE0E3] text-violet-700"
                value={reviewScope} disabled={isReadOnly} onChange={e => {
                  setReviewScope(e.target.value)
                  if (e.target.value && !title.trim()) setTitle(t('集中验收'))
                }}>
                <option value="">{t('普通日程或任务')}</option>
                <option value="all">{t('集中验收 · 全部任务')}</option>
                {projects.map(project => <option key={project.id} value={`project:${project.id}`}>
                  {t('集中验收 · 项目 {0}',project.name)}</option>)}
                {tags.map(tag => <option key={tag.id} value={`tag:${tag.id}`}>
                  {t('集中验收 · 标签 {0}',[tag.projectName,tag.name].filter(Boolean).join(' / '))}</option>)}
              </select>
            </label>
          )}
          {/* All-day toggle */}
          <label className="inline-flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              disabled={isReadOnly || !!reviewScope}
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
          {!reviewScope && <div className="p-3 rounded-xl bg-[#FAFBFD] border border-[#EBEDF0] space-y-3">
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
                skills={executionSkillsState.items}
                loading={executionSkillsState.loading}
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
                      const depAuto = automationsByEventId[depId]
                      const isCompleted =
                        depAuto?.runState === 'completed' || completedManualSet.has(depId)
                      const isMissing = !depEv && !isCompleted
                      const isCancelledOrFailed =
                        depAuto?.runState === 'cancelled' ||
                        depAuto?.runState === 'dropped' ||
                        depAuto?.runState === 'failed' ||
                        depAuto?.status === 'failed' ||
                        depAuto?.status === 'interrupted'
                      const label = depEv?.title || depId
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

                {!isReadOnly && prerequisiteCandidates.length > 0 && (
                  <PrerequisitePicker
                    candidates={prerequisiteCandidates}
                    onChange={setDependsOnEventIds}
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

              {/* Base Branch Dropdown (Screenshot 5) */}
              {effectiveCreateWorktree && (
                <div className="pl-5 pt-1 space-y-1">
                  <label className="text-[11px] font-medium text-[#646A73] inline-flex items-center gap-1">
                    <GitBranch className="w-3 h-3 text-[#8F959E]" />
                    <span>{t('源分支')}</span>
                  </label>
                  <select
                    disabled={isReadOnly || gitBranchesState.loading}
                    value={baseBranch}
                    onChange={(e) => setBaseBranch(e.target.value)}
                    className="w-full h-[34px] px-3 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] disabled:bg-[#F5F6F7]"
                  >
                    {gitBranchesState.loading ? (
                      <option value="">{t('正在加载分支...')}</option>
                    ) : (gitBranchesState.result?.branches.length ?? 0) === 0 ? (
                      <option value="">{t('未检测到可用分支')}</option>
                    ) : (
                      branchOptionNodes
                    )}
                  </select>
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
          </div>}

          {/* Target Calendar */}
          <div className="space-y-1">
            <label className="block font-medium text-[#646A73]">{t('所属 macOS 日历')}</label>
            <select
              disabled={isReadOnly}
              value={calendarName}
              onChange={(e) => setCalendarName(e.target.value)}
              className="w-full h-[34px] px-2.5 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] disabled:bg-[#F5F6F7]"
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
          </div>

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


// Keep the native select and its keyboard behavior. Large option trees are only
// needed when the picker itself receives focus or a pointer press.
const PrerequisitePicker = memo(function PrerequisitePicker({
  candidates, onChange
}: {
  candidates: PrerequisiteCandidate[]
  onChange: React.Dispatch<React.SetStateAction<string[]>>
  locale: string
}) {
  const [expanded, setExpanded] = useState(false)
  const prepare = () => setExpanded(true)
  return (
    <select
      aria-label={t('添加前置依赖')}
      value=""
      onPointerDown={prepare}
      onFocus={prepare}
      onChange={(e) => {
        const nextId = e.target.value
        if (nextId) onChange(prev => prev.includes(nextId) ? prev : [...prev, nextId])
      }}
      className="w-full h-[30px] px-2 bg-white border border-[#DEE0E3] rounded-lg text-[11.5px] text-[#1F2329] outline-none focus:border-[#3370FF]"
    >
      <option value="">{t('+ 添加前置任务...')}</option>
      {(expanded || candidates.length <= 100) && candidates.map(cand => (
        <option key={cand.eventId} value={cand.eventId}>
          {cand.completed ? `✓ ${cand.title}` : cand.title}
        </option>
      ))}
    </select>
  )
})
