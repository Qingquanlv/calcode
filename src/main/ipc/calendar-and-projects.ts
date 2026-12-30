import { workSnapshot, saveProfile } from '../services/workbench'
import { confirmPlan, getPlan } from '../services/tag-plan'
import { resolveReopenedRunState } from '../../shared/calendar-events'
import { isSubtaskSessionAcceptable, isSubtaskSessionUnfinished } from '../../shared/dashboard-completion'
import { t } from '../../shared/i18n'
import type {
  DashboardSubtaskSession,
  GanttRow,
  SessionStatus,
  SubtaskCompletionTarget,
  ToolType
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import { getAgentLaunchOptions } from '../services/agent-launcher-service'
import {
  discoverExecutionSkills,
  stripExecutionSkillPaths
} from '../services/execution-skill-discovery'
import { ensureAntigravityClientSidecar } from '../services/antigravity-client-bridge'
import { isDesktopAppInstalled } from '../services/cli-runtime'
import {
  createCalendarEvent,
  deleteCalendarEvent,
  fetchCalendarEventsWindow,
  listCalendars,
  updateCalendarEvent
} from '../services/calendar-service'
import {
  pushCalendarChanges,
  rescheduleCalendarEventAtomic,
  saveCalendarDrafts
} from '../services/calendar-sync'
import {
  isGitRepository,
  listGitBranches,
  resolveProjectRemoteSource
} from '../services/project-git-service'
import {
  ensureTagSharedDir,
  listTagSharedFiles,
  readTagSharedFilePreview
} from '../services/tag-shared-dir'
import type { IpcRegistrar } from './context'

export const registerCalendarAndProjectsIpc: IpcRegistrar = ({ deps, handle }) => {
  const {
    orchestrator,
    helperPath,
    cache,
    settingsStore,
    sessionChatService,
    calendarSessionScheduler,
    analyticsService,
    workTaskService,
    taskDeliveryVerifier,
    triageQueueService,
    pickProjectFolder
  } = deps

  handle('listCalendars', async () => {
    const res = await listCalendars(helperPath)
    return res.ok ? res.calendars : []
  })

  // Keep EventKit reads and writes ordered across renderer remounts. A late
  // pull must not replace the snapshot acknowledged by a newer push.
  let calendarSync = Promise.resolve()
  function syncCalendar<T>(operation: () => Promise<T>): Promise<T> {
    const result = calendarSync.then(operation)
    calendarSync = result.then(() => undefined, () => undefined)
    return result
  }

  handle('listCalendarEvents', (startAt, endAt) => syncCalendar(async () => {
    const settings = settingsStore.getSettings()
    const res = await fetchCalendarEventsWindow({
      helperPath,
      startAt,
      endAt,
      includedCalendars: settings.includedCalendars
    })
    if (res.ok) {
      cache.mergeCalendarEventsCache(startAt, endAt, res.events, {
        calendars: res.calendars,
        defaultCalendarName: res.defaultCalendarName
      })
    }
    return res
  }))

  handle('getCalendarRevision', () => cache.getCalendarRevision())
  handle('getCalendarCache', () => ({
    ...cache.getLocalCalendarCache(),
    defaultWriteCalendar: settingsStore.getDefaultWriteCalendar(),
    completedManualEventIds: Array.from(cache.listCompletedManualEventIds())
  }))
  handle('saveCalendarDrafts', (previous, next) => {
    saveCalendarDrafts(cache, previous, next)
  })
  handle('createUnscheduledTask', input => {
    if (!workTaskService) throw new Error(t('任务生命周期服务未初始化'))
    const result = workTaskService.createUnscheduledTask(input)
    deps.onBoardChanged?.()
    return result
  })
  handle('unscheduleTask', input => {
    if (!workTaskService) throw new Error(t('任务生命周期服务未初始化'))
    workTaskService.unscheduleTask(input)
    deps.onBoardChanged?.()
    triageQueueService?.notifyBoardUpdated()
    deps.onAutomationMutated?.()
  })
  handle('scheduleExistingTask', input => {
    if (!workTaskService) return { ok: false, error: t('任务生命周期服务未初始化') }
    const result = workTaskService.scheduleExistingTask(input)
    if (result.ok) {
      deps.onBoardChanged?.()
      triageQueueService?.notifyBoardUpdated()
      deps.onAutomationMutated?.()
    }
    return result
  })
  handle('rescheduleCalendarEvent', (input) => {
    const res = rescheduleCalendarEventAtomic(cache, input)
    if (res.ok) {
      calendarSessionScheduler?.requestTick?.()
      triageQueueService?.notifyBoardUpdated()
      deps.onBoardChanged?.()
    }
    return res
  })

  let pushingCalendar = false
  handle('pushCalendarChanges', async ops => {
    if (pushingCalendar) throw new Error(t('正在推送日程，请稍后重试'))
    pushingCalendar = true
    try {
      return await syncCalendar(() => pushCalendarChanges(cache, ops, async (op) => {
        // An unnamed draft follows macOS, never a preference changed after creation.
        if (op.kind === 'create') {
          const { reviewScope: _local, ...input } = op.input
          return createCalendarEvent(helperPath, input)
        }
        if (op.kind === 'update') {
          const { reviewScope: _local, ...input } = op.input
          return updateCalendarEvent(helperPath, input)
        }
        await deleteCalendarEvent(helperPath, op.input)
        return null
      }))
    } finally {
      pushingCalendar = false
    }
  })

  // Calendar and automation can request the same paths concurrently. Share
  // only pending Git probes, never the caller's project metadata or settled results.
  const pending = new Map<string, ReturnType<typeof inspectGit>>()
  const waiting: Array<() => void> = []
  let available = 4
  async function inspectGit(path: string, includeRemote: boolean, key: string) {
    if (available) available--
    else await new Promise<void>(resolve => waiting.push(resolve))
    try {
      const isGitRepo = await isGitRepository(path)
      const remoteSource = isGitRepo && includeRemote ? await resolveProjectRemoteSource(path) : null
      return { isGitRepo, remoteSource }
    } finally {
      pending.delete(key)
      const next = waiting.shift()
      if (next) next()
      else available++
    }
  }

  const enrichProject = async (item: ReturnType<AppCacheDb['listProjects']>[number], includeRemote = true) => {
    const path = item.rootPath
    // A full check can satisfy the calendar's local-only request, never vice versa.
    const key = includeRemote ? path : 'local\0' + path
    let probe = pending.get(path) ?? pending.get(key)
    if (!probe) {
      probe = inspectGit(path, includeRemote, key)
      pending.set(key, probe)
    }
    return { ...item, ...(await probe) }
  }

  handle('listProjects', async options => {
    const items = cache.listProjects()
    if (options?.metadataOnly === true) return items
    return Promise.all(items.map(item => enrichProject(item, options?.includeRemote !== false)))
  })

  const maybeProvisionAgySidecar = (proj: { name: string; rootPath: string }) => {
    if (process.env.VITEST) return
    if (!isDesktopAppInstalled('antigravity')) return
    try {
      ensureAntigravityClientSidecar({ cwd: proj.rootPath, projectName: proj.name })
    } catch {
      // Best-effort sidecar provisioning
    }
  }

  handle('pickProjectFolder', async () => {
    const picked = await pickProjectFolder()
    if (!picked) return null
    const record = cache.upsertProjectByPath(picked)
    maybeProvisionAgySidecar(record)
    return enrichProject(record)
  })

  handle('selectProjectDirectory', async () => {
    return pickProjectFolder()
  })

  handle('createProject', async (input) => {
    const rawPath = (input.rootPath ?? '').trim()
    if (!rawPath) throw new Error(t('请绑定本地项目文件夹'))
    const record = cache.upsertProjectByPath(rawPath, input.name)
    maybeProvisionAgySidecar(record)
    deps.onBoardChanged?.()
    return enrichProject(record)
  })

  handle('saveProjectWorkflow', async (input) => {
    const updated = cache.updateProjectWorkflow(input.projectId, {
      name: input.name,
      rootPath: input.rootPath,
      preRunPrompt: input.preRunPrompt,
      executionSkill: input.executionSkill,
      deliveryMode: input.deliveryMode
    })
    if (!updated) return null
    maybeProvisionAgySidecar(updated)
    deps.onBoardChanged?.()
    return enrichProject(updated)
  })

  handle('deleteProject', (projectId) => {
    const ok = cache.deleteProject(projectId)
    if (ok) deps.onBoardChanged?.()
    return { ok }
  })

  handle('listProjectGitBranches', async projectId => {
    const project = cache.getProjectById(projectId)
    if (!project) {
      return { isGitRepo: false, defaultBranch: null, branches: [] }
    }
    return listGitBranches(project.rootPath)
  })

  handle('listExecutionSkills', (projectId) => {
    const project = projectId ? cache.getProjectById(projectId) : null
    return discoverExecutionSkills({ projectRootPath: project?.rootPath ?? null }).map(
      stripExecutionSkillPaths
    )
  })

  handle('getAgentLaunchOptions', () => getAgentLaunchOptions(settingsStore))
  handle('listCalendarAutomations', () => cache.listCalendarAutomations())
  handle('saveCalendarAutomation', (eventId, input) => {
    const saved = cache.upsertCalendarAutomation(eventId, input)
    if (saved.autoCreateSession && (saved.status === 'pending' || saved.status === 'queued')) {
      calendarSessionScheduler?.requestTick?.()
    }
    deps.onBoardChanged?.()
    triageQueueService?.notifyBoardUpdated()
    return saved
  })
  handle('deleteCalendarAutomation', eventId => {
    cache.deleteCalendarAutomation(eventId)
    const automation = cache.getCalendarAutomation(eventId)
    calendarSessionScheduler?.requestTick?.()
    deps.onAutomationMutated?.()
    deps.onBoardChanged?.()
    triageQueueService?.notifyBoardUpdated()
    return { ok: true, automation }
  })
  handle('restoreCalendarAutomation', (eventId, snapshot) => {
    const result = cache.restoreCalendarAutomation(eventId, snapshot)
    if (
      result.automation &&
      result.automation.autoCreateSession &&
      (result.automation.status === 'pending' || result.automation.status === 'queued')
    ) {
      calendarSessionScheduler?.requestTick?.()
    }
    deps.onBoardChanged?.()
    triageQueueService?.notifyBoardUpdated()
    return result
  })
  handle('triggerCalendarAutomationNow', async (eventId, confirmed) => {
    const res = await calendarSessionScheduler.triggerNow(eventId, confirmed === true)
    triageQueueService?.notifyBoardUpdated()
    return res
  })

  handle('getDashboardSnapshot', input => analyticsService.getDashboardSnapshot(input))
  handle('setSubtaskCompletion', async input => {
    const nowMs = Date.now()
    const targetId = (tool: ToolType | null, sessionId: string | null) =>
      JSON.stringify([tool ?? '', sessionId ?? ''])

    if (!input.completed) {
      const reopenLinkedAutomation = () => {
        const task = cache.getCalendarTask(input.taskKey)
        const eventIds = Array.from(new Set((task?.plannedBlocks ?? []).map((b) => b.eventId)))
        for (const evId of eventIds) {
          const auto = cache.getCalendarAutomation(evId)
          if (!auto) continue
          if (auto.closedAt != null || auto.runState === 'completed') {
            const reopened = cache.updateCalendarAutomationRuntime(evId, {
              runState: resolveReopenedRunState(auto),
              closedReason: null,
              closedAt: null
            })
            if (reopened) deps.onAutomationUpdated?.(reopened)
          }
        }
      }
      const reopenTargets: SubtaskCompletionTarget[] =
        input.sessions && input.sessions.length > 0
          ? input.sessions.map((s) => ({ tool: s.tool ?? null, sessionId: s.sessionId ?? null }))
          : input.tool !== undefined || input.sessionId !== undefined
            ? [{ tool: input.tool ?? null, sessionId: input.sessionId ?? null }]
            : []

      if (reopenTargets.length > 0) {
        const seen = new Set<string>()
        let updatedCount = 0
        const updatedSessions: SubtaskCompletionTarget[] = []
        for (const target of reopenTargets) {
          const key = targetId(target.tool, target.sessionId)
          if (seen.has(key)) continue
          seen.add(key)
          if (cache.getLocalCompletion(input.taskKey, target.tool, target.sessionId) !== undefined) {
            cache.setLocalCompletion(input.taskKey, target.tool, target.sessionId, null)
            updatedCount += 1
            updatedSessions.push(target)
          }
        }
        if (updatedCount > 0) {
          cache.setLocalCompletion(input.taskKey, null, null, null)
          reopenLinkedAutomation()
          calendarSessionScheduler?.requestTick?.()
          deps.onAutomationMutated?.()
          deps.onBoardChanged?.()
          triageQueueService?.notifyBoardUpdated()
        }
        return { ok: true, status: 'reopened', updatedCount, updatedSessions }
      }

      cache.setTaskLocalCompletion(input.taskKey, false, nowMs)
      reopenLinkedAutomation()
      calendarSessionScheduler?.requestTick?.()
      deps.onAutomationMutated?.()
      deps.onBoardChanged?.()
      triageQueueService?.notifyBoardUpdated()
      return { ok: true, status: 'reopened' }
    }

    const hasListTaskRows = typeof orchestrator?.listTaskRows === 'function'
    let taskRows: GanttRow[] | null = null
    let taskRowsScanFailed = false
    if (hasListTaskRows) {
      try {
        const rows = await orchestrator.listTaskRows(input.taskKey)
        if (Array.isArray(rows)) {
          taskRows = rows
        } else {
          taskRowsScanFailed = true
        }
      } catch {
        taskRowsScanFailed = true
      }
    }

    const task = cache.getCalendarTask(input.taskKey)
    const eventId = task?.plannedBlocks[0]?.eventId
    const linkedAutomation = eventId ? cache.getCalendarAutomation(eventId) : null
    const liveRowByKey = new Map<string, DashboardSubtaskSession>()
    if (taskRows) {
      for (const row of taskRows) {
        liveRowByKey.set(targetId(row.tool, row.sessionId), row)
      }
      // A partial index can omit a bound session while still returning its siblings.
      // Keep those bindings pending until their state can be verified.
      const bindings = cache.getBindingsForTask(input.taskKey)
      if (linkedAutomation?.agentTool && linkedAutomation.createdSessionId) {
        bindings.push({ tool: linkedAutomation.agentTool, sessionId: linkedAutomation.createdSessionId })
      }
      for (const { tool, sessionId } of bindings) {
        const key = targetId(tool, sessionId)
        if (liveRowByKey.has(key)) continue
        liveRowByKey.set(key, {
          rowId: `${input.taskKey}::${tool}::${sessionId}`,
          tool,
          sessionId,
          status: 'unlinked',
          bindingSource: 'unavailable',
          startedAt: null,
          endedAt: null
        })
      }
    }

    let requestedTargets: SubtaskCompletionTarget[]
    if (input.sessions) {
      requestedTargets = input.sessions.map((s) => ({
        tool: s.tool ?? null,
        sessionId: s.sessionId ?? null
      }))
    } else if (input.tool && input.sessionId) {
      requestedTargets = [{ tool: input.tool, sessionId: input.sessionId }]
    } else if (input.tool === null && input.sessionId === null) {
      requestedTargets = [{ tool: null, sessionId: null }]
    } else if (taskRows && taskRows.length > 0) {
      const scopedRows = input.scopeTool
        ? taskRows.filter((r) => r.tool === input.scopeTool)
        : taskRows
      const acceptable = scopedRows.filter((r) =>
        isSubtaskSessionAcceptable({ status: r.status, bindingSource: r.bindingSource })
      )
      requestedTargets = (acceptable.length > 0 ? acceptable : scopedRows).map((r) => ({
        tool: r.tool,
        sessionId: r.sessionId
      }))
    } else {
      const bindings = cache.getBindingsForTask(input.taskKey)
      requestedTargets =
        bindings.length > 0
          ? bindings.map((b) => ({ tool: b.tool, sessionId: b.sessionId }))
          : [{ tool: null, sessionId: null }]
    }

    const linkedAutomationRunning =
      linkedAutomation && workTaskService?.isSubtaskRunning
        ? await workTaskService.isSubtaskRunning(linkedAutomation).catch(() => false)
        : false

    const seen = new Set<string>()
    let alreadyCompletedCount = 0
    const targetsToApprove: SubtaskCompletionTarget[] = []
    const runningTargets: SubtaskCompletionTarget[] = []

    for (const target of requestedTargets) {
      if (input.scopeTool && target.tool !== input.scopeTool) continue
      const key = targetId(target.tool, target.sessionId)
      if (seen.has(key)) continue
      seen.add(key)

      const liveRow = liveRowByKey.get(key)
      // A filtered approval requires a current row, even if the scan failed.
      if (!liveRow && (taskRows !== null || input.scopeTool != null)) continue
      const alreadyLocal =
        cache.getLocalCompletion(input.taskKey, target.tool, target.sessionId) !== undefined
      const alreadyDone = alreadyLocal || liveRow?.status === 'completed'
      if (alreadyDone) {
        alreadyCompletedCount += 1
        continue
      }

      const targetBusy = Boolean(
        target.tool &&
          target.sessionId &&
          (sessionChatService?.isSending(target.tool, target.sessionId) ||
            calendarSessionScheduler?.isStartingSession(target.tool, target.sessionId))
      )
      const targetAutomationRunning = Boolean(
        linkedAutomationRunning &&
          linkedAutomation &&
          ((linkedAutomation.createdSessionId
            ? linkedAutomation.agentTool === target.tool &&
              linkedAutomation.createdSessionId === target.sessionId
            : target.tool === null || linkedAutomation.agentTool === target.tool) ||
            (target.tool === null && target.sessionId === null))
      )
      let targetAnswering = liveRow?.status === 'answering'
      if (
        !targetBusy &&
        !targetAutomationRunning &&
        !targetAnswering &&
        target.tool &&
        target.sessionId &&
        !liveRow
      ) {
        const runtimeState = await orchestrator
          ?.getSessionRuntimeState?.(target.tool, target.sessionId)
          .catch(() => null)
        if (runtimeState?.status === 'answering') {
          targetAnswering = true
        }
      }

      if (targetBusy || targetAutomationRunning || targetAnswering) {
        runningTargets.push(target)
        continue
      }

      if (liveRow && !isSubtaskSessionAcceptable(liveRow)) continue

      targetsToApprove.push(target)
    }

    const approvedKeySet = new Set(
      targetsToApprove.map((target) => targetId(target.tool, target.sessionId))
    )
    const runningKeySet = new Set(
      runningTargets.map((target) => targetId(target.tool, target.sessionId))
    )
    const localCompletions = cache.getLocalCompletions()
    const allRemainingPending: DashboardSubtaskSession[] = []
    const remainingKeys = new Set<string>()
    if (taskRows) {
      for (const [rowKey, row] of liveRowByKey) {
        const isRowRunning = runningKeySet.has(rowKey)
        const done =
          !isRowRunning &&
          (row.status === 'completed' ||
            localCompletions(input.taskKey, row.tool, row.sessionId) !== undefined ||
            approvedKeySet.has(rowKey))
        const effStatus: SessionStatus = isRowRunning
          ? 'answering'
          : done
            ? 'completed'
            : row.status
        if (isSubtaskSessionUnfinished({ status: effStatus })) {
          remainingKeys.add(rowKey)
          allRemainingPending.push({
            rowId: row.rowId,
            tool: row.tool,
            sessionId: row.sessionId,
            status: effStatus,
            startedAt: row.startedAt,
            endedAt: row.endedAt,
            sessionTitle: row.sessionTitle ?? null,
            bindingSource: row.bindingSource
          })
        }
      }
    }
    for (const rt of runningTargets) {
      const rk = targetId(rt.tool, rt.sessionId)
      if (remainingKeys.has(rk)) continue
      remainingKeys.add(rk)
      allRemainingPending.push({
        rowId:
          rt.tool && rt.sessionId
            ? `${input.taskKey}::${rt.tool}::${rt.sessionId}`
            : `${input.taskKey}::unlinked`,
        tool: rt.tool,
        sessionId: rt.sessionId,
        status: 'answering',
        startedAt: null,
        endedAt: null,
        sessionTitle: null
      })
    }
    if (targetsToApprove.length === 0) {
      if (runningTargets.length > 0) {
        return {
          ok: false,
          status: 'running',
          updatedCount: 0,
          alreadyCompletedCount,
          updatedSessions: [],
          remainingPending: allRemainingPending,
          error: t('会话仍在运行，请等待回答结束后再操作')
        }
      }
      if (alreadyCompletedCount > 0) {
        return {
          ok: false,
          status: allRemainingPending.length > 0 ? 'remaining_pending' : 'already_completed',
          updatedCount: 0,
          alreadyCompletedCount,
          updatedSessions: [],
          remainingPending: allRemainingPending
        }
      }
      return {
        ok: false,
        status: 'not_acceptable',
        updatedCount: 0,
        alreadyCompletedCount: 0,
        updatedSessions: [],
        remainingPending: allRemainingPending,
        error: t('所选会话当前状态不可验收，请刷新后重试')
      }
    }

    // Closing the last session must not expand the approval to other bindings.
    if (
      workTaskService &&
      eventId &&
      linkedAutomation &&
      !taskRowsScanFailed &&
      allRemainingPending.length === 0 &&
      runningTargets.length === 0
    ) {
      const res = await workTaskService.completeSubtask(
        { eventId, closedReason: 'manual_accept', autoCleanIfClean: false },
        targetsToApprove
      )
      if (!res.ok) {
        throw new Error(res.error || t('关闭任务失败'))
      }
    } else {
      for (const target of targetsToApprove) {
        cache.setLocalCompletion(input.taskKey, target.tool, target.sessionId, nowMs)
      }
      if (
        !linkedAutomation &&
        !taskRowsScanFailed &&
        allRemainingPending.length === 0 &&
        runningTargets.length === 0 &&
        targetsToApprove.some((target) => target.tool !== null || target.sessionId !== null)
      ) {
        cache.setLocalCompletion(input.taskKey, null, null, nowMs)
      }
    }

    calendarSessionScheduler?.requestTick?.()
    deps.onAutomationMutated?.()
    deps.onBoardChanged?.()
    triageQueueService?.notifyBoardUpdated()

    return {
      ok: true,
      status: allRemainingPending.length > 0 ? 'partial' : 'completed',
      updatedCount: targetsToApprove.length,
      alreadyCompletedCount,
      updatedSessions: targetsToApprove,
      remainingPending: allRemainingPending
    }
  })

  handle('listTags', () => cache.listTags())
  handle('upsertTag', input => {
    const tag = cache.upsertTag(input)
    deps.onBoardChanged?.()
    triageQueueService?.notifyBoardUpdated()
    return tag
  })
  handle('deleteTag', async input => {
    if (!workTaskService) {
      return {
        ok: false,
        detachedEventIds: [],
        deletedEventIds: [],
        skippedReadOnlyEventIds: [],
        error: t('任务生命周期服务未初始化')
      }
    }
    const res = await workTaskService.deleteTag(input)
    triageQueueService?.notifyBoardUpdated()
    return res
  })
  handle('getWorkbench', () => ({
    ...workSnapshot(cache),
    dailyBudgetReviews: calendarSessionScheduler?.dailyBudgetReviews?.() ?? []
  }))
  handle('approveDailyBudgetOnce', input => calendarSessionScheduler?.approveDailyBudgetOnce(input) ?? false)
  handle('saveWorkProfile', (scope,patch) => saveProfile(cache,scope,patch))
  handle('getTagPlan', tagId => getPlan(cache,tagId))
  handle('confirmTagPlan', async input => {
    const plan = getPlan(cache,input.tagId)
    const project = plan?.projectId && plan.id===input.id && input.action!=='discard' && plan.steps.some(step=>step.agentTool)
      ? cache.getProjectById(plan.projectId) : null
    const baseBranch = project ? (await listGitBranches(project.rootPath)).defaultBranch : null
    const settings = settingsStore.getSettings()
    const ids = confirmPlan(cache, input, settingsStore.getDefaultWriteCalendar(), Date.now(), baseBranch, {
      activeLlmProviderId: settings.activeLlmProviderId,
      activeLlmModel: settings.activeLlmModel,
      activeLlmEffort: settings.activeLlmEffort
    })
    deps.taskChatService.planResolved(input.tagId)
    if (ids.length) {
      calendarSessionScheduler?.requestTick?.()
      triageQueueService?.notifyBoardUpdated()
    }
    return ids
  })
  handle('previewCloseTagGoal', async tagId => {
    if (!workTaskService) {
      return { tagId, unfinishedTaskIds: [], cleanWorktrees: [], dirtyWorktrees: [], sharedFileCount: 0 }
    }
    return workTaskService.previewCloseTagGoal(tagId)
  })
  handle('closeTagGoal', async input => {
    if (!workTaskService) {
      return { ok: false, cleanedWorktrees: 0, preservedDirtyWorktrees: 0, error: t('任务生命周期服务未初始化') }
    }
    const res = await workTaskService.closeTagGoal(input)
    if (res.ok) deps.taskChatService.planResolved(input.tagId)
    triageQueueService?.notifyBoardUpdated()
    return res
  })
  handle('openTagSharedDir', async tagId => {
    const cleanId = typeof tagId === 'string' ? tagId.trim() : ''
    if (!cleanId || !cache.getTag(cleanId)) {
      return { ok: false, error: t('未找到指定的标签') }
    }
    try {
      const dirPath = ensureTagSharedDir(cleanId, deps.tagSharedBaseDir)
      if (deps.openDirectoryPath) {
        const err = await deps.openDirectoryPath(dirPath)
        if (err) {
          return { ok: false, error: t('无法打开共享目录：{0}', err) }
        }
      }
      return { ok: true, path: dirPath }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : t('无法打开共享目录') }
    }
  })
  handle('listTagSharedFiles', tagId => {
    const cleanId = typeof tagId === 'string' ? tagId.trim() : ''
    if (!cleanId || !cache.getTag(cleanId)) return { dirPath: '', files: [] }
    try {
      return listTagSharedFiles(cleanId, deps.tagSharedBaseDir)
    } catch {
      return { dirPath: '', files: [] }
    }
  })
  handle('readTagSharedFile', input => {
    const cleanId = typeof input?.tagId === 'string' ? input.tagId.trim() : ''
    const fileName = typeof input?.fileName === 'string' ? input.fileName : ''
    if (!cleanId || !fileName || !cache.getTag(cleanId)) {
      return { ok: false, error: t('无效的共享文件名') }
    }
    return readTagSharedFilePreview(cleanId, fileName, { baseDir: deps.tagSharedBaseDir })
  })
  handle('createScheduledTask', input => {
    if (!workTaskService) throw new Error(t('任务生命周期服务未初始化'))
    const res = workTaskService.createScheduledTask(input, null)
    deps.onBoardChanged?.()
    triageQueueService?.notifyBoardUpdated()
    return res
  })
  handle('completeSubtask', async input => {
    if (!workTaskService) return { ok: false, error: t('任务生命周期服务未初始化') }
    const res = await workTaskService.completeSubtask(input)
    triageQueueService?.notifyBoardUpdated()
    return res
  })
  handle('stopSubtask', async input => {
    if (!workTaskService) return { ok: false, error: t('任务生命周期服务未初始化') }
    const res = await workTaskService.stopSubtask(input.eventId, input.reason)
    triageQueueService?.notifyBoardUpdated()
    return res
  })
  handle('attachSubtaskFollowup', async input => {
    if (!workTaskService) return { ok: false, code: 'SEND_FAILED', error: t('任务生命周期服务未初始化') }
    return workTaskService.attachToSubtask(input.eventId, input.prompt, {
      expectedTool: input.expectedTool,
      expectedSessionId: input.expectedSessionId,
      attachedImages: input.attachedImages,
      origin: 'manual_chat'
    })
  })
  handle('inspectSubtaskDelivery', async eventId => {
    if (!taskDeliveryVerifier) return null
    return taskDeliveryVerifier.inspectDelivery(eventId)
  })
  handle('publishSubtaskAction', async input => {
    if (!taskDeliveryVerifier) return { ok: false, error: t('交付核验服务未初始化') }
    const res = await taskDeliveryVerifier.executePublishAction(input)
    triageQueueService?.notifyBoardUpdated()
    return res
  })
}
