import { validScope } from '../workbench'
import type {
  AgentEffortLevel,
  CalendarAutomationSnapshot,
  CalendarChatMutationAction,
  CalendarLaunchMode,
  CalendarMutationSpan
} from '../../../shared/types'
import { isTaskPriority } from '../../../shared/types'
import { resolveEffectiveExecutionSkill } from '../../../shared/execution-skill'
import { t } from '../../../shared/i18n'
import { TOOL_LABELS } from '../../../shared/agents'
import type { OpenAiToolDefinition } from '../openai-client'
import { resolveTagSharedDir } from '../tag-shared-dir'
import {
  CHAT_AGENT_PARAMETER,
  notifyAutomationSaved,
  resolveChatAgent,
  resolveChatProject,
  clipText,
  formatLocalIso,
  formatShortRange,
  parseSafeSourceUrl,
  parseTimestampArg,
  resolveOrBlockSourceRefTask,
  type ToolExecutionContext
} from './tool-context'

export const CALENDAR_TOOL_DEFINITIONS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_calendar_events',
      description:
        '查询本地日程和空档，修改或删除前先获取 eventId。',
      parameters: {
        type: 'object',
        properties: {
          startAt: {
            type: 'string',
            description: 'ISO8601 带时区的起始时间'
          },
          endAt: {
            type: 'string',
            description: 'ISO8601 带时区的结束时间'
          }
        },
        required: ['startAt', 'endAt']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_calendar_event',
      description:
        '创建一条本地日程，可关联项目和智能体。同步到系统日历由用户操作。',
      parameters: {
        type: 'object',
        properties: {
          reviewScope: { type:'string', description:'仅集中验收日程使用，跨标签为 all，指定范围为 tag:ID 或 project:ID。勿同时指定自动化任务。' },
          projectName: {
            type: 'string',
            description: '项目名，无则留空'
          },
          title: {
            type: 'string',
            description: '日程标题（项目请另填 projectName）'
          },
          startAt: {
            type: 'string',
            description: 'ISO8601 带时区开始时间'
          },
          endAt: {
            type: 'string',
            description: 'ISO8601 带时区结束时间'
          },
          allDay: {
            type: 'boolean',
            description: '是否全天日程，默认 false'
          },
          notes: {
            type: 'string',
            description: '可选备注'
          },
          calendarName: {
            type: 'string',
            description: '可选目标日历名，留空使用默认写入日历'
          },
          sourceKind: {
            type: 'string',
            enum: ['manual', 'github', 'gitlab'],
            description: '可选，任务来源（manual / github / gitlab）'
          },
          sourceRef: {
            type: 'string',
            description: '可选，规范化仓库工单引用（如 owner/repo#42 或 gitlab:host/group/project!7），用于精确防重'
          },
          sourceUrl: {
            type: 'string',
            description: '可选，来源 Issue / PR / MR 链接'
          },
          launchMode: {
            type: 'string',
            enum: ['scheduled', 'immediate'],
            description: '可选，scheduled 按 startAt 排期（默认），immediate 立即入队执行'
          },
          priority: {
            type: 'string',
            enum: ['P0', 'P1', 'P2'],
            description: '可选，日程/任务优先级（P0 最高，默认 P1）'
          },
          projectId: {
            type: 'string',
            description: '可选，本地执行项目 ID（用于自动建 Worktree 和拉起 Agent）'
          },
          agentTool: CHAT_AGENT_PARAMETER,
          agentModel: {
            type: 'string',
            description: '可选，智能体模型名'
          },
          agentEffort: {
            type: 'string',
            enum: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
            description: '可选，推理强度'
          },
          autoCreateSession: {
            type: 'boolean',
            description: '可选，是否在开始时间自动拉起智能体会话'
          },
          allowEarlyStart: {
            type: 'boolean',
            description: '可选，前置依赖完成且并发空闲时是否允许不等 startAt 提前开始'
          },
          dependsOnEventIds: {
            type: 'array',
            items: { type: 'string' },
            description: '可选，前置依赖日程 eventId 列表（所有前置显式完成后才解锁）'
          },
          tagId: {
            type: 'string',
            description: '可选，关联的标签 ID（同标签任务共用 ~/.calcode/shared/<tagId>/ 共享目录）'
          },
          createWorktree: {
            type: 'boolean',
            description: '可选，是否基于源分支自动创建独立 Git Worktree'
          },
          baseBranch: {
            type: 'string',
            description: '可选，创建 Worktree 时的源分支名（如 main）'
          },
          executionSkill: {
            type: 'string',
            description: '可选，规范执行技能 ID（如 superpowers:brainstorming、tdd）。仅在用户明确要求使用某技能时传入（先调用 list_execution_skills 核实精确 ID）；传空字符串显式禁用项目默认；用户未提技能时请省略以继承项目默认。'
          }
        },
        required: ['title', 'startAt', 'endAt']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'update_calendar_event',
      description:
        '修改本地 SQLite 日历中已存在的一条日程（需先通过 list_calendar_events 获取 eventId）。',
      parameters: {
        type: 'object',
        properties: {
          eventId: {
            type: 'string',
            description: '来自 list_calendar_events 的 eventId'
          },
          reviewScope: { type:'string', description:'集中验收范围 all、tag:ID 或 project:ID，传空字符串取消集中验收，省略则保持。' },
          projectName: {
            type: 'string',
            description: '可选项目名'
          },
          title: {
            type: 'string',
            description: '新标题（项目请另填 projectName）'
          },
          startAt: {
            type: 'string',
            description: 'ISO8601 带时区新开始时间'
          },
          endAt: {
            type: 'string',
            description: 'ISO8601 带时区新结束时间'
          },
          allDay: {
            type: 'boolean',
            description: '是否全天'
          },
          notes: {
            type: 'string',
            description: '备注'
          },
          priority: {
            type: 'string',
            enum: ['P0', 'P1', 'P2'],
            description: '可选，更新任务优先级（P0 最高，P1 默认，P2 较低）'
          },
          allowEarlyStart: {
            type: 'boolean',
            description: '可选，是否允许在前置完成且并发空闲时提前开始'
          },
          dependsOnEventIds: {
            type: 'array',
            items: { type: 'string' },
            description: '可选，更新前置依赖日程 eventId 列表（空数组清空依赖）'
          },
          span: {
            type: 'string',
            enum: ['thisEvent', 'futureEvents'],
            description: '重复日程修改范围，默认 thisEvent'
          }
        },
        required: ['eventId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'delete_calendar_event',
      description:
        '删除本地 SQLite 日历中的一条日程（需先通过 list_calendar_events 获取 eventId）。',
      parameters: {
        type: 'object',
        properties: {
          eventId: {
            type: 'string',
            description: '来自 list_calendar_events 的 eventId'
          },
          span: {
            type: 'string',
            enum: ['thisEvent', 'futureEvents'],
            description: '重复日程删除范围，默认 thisEvent'
          }
        },
        required: ['eventId']
      }
    }
  }
]

export function formatCalendarToolLabel(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'list_calendar_events':
      return t('查询本地日历日程 (SQLite)')
    case 'create_calendar_event':
      return t('新增日程「{0}」', clipText(String(args.title ?? ''), 18))
    case 'update_calendar_event':
      return t('修改日程「{0}」', clipText(String(args.title ?? ''), 18))
    case 'delete_calendar_event':
      return t('删除日历日程')
    default:
      return t('调用 {0}', name)
  }
}

export function executeCalendarTool(
  name: string,
  rawArgs: Record<string, unknown>,
  ctx: ToolExecutionContext
): { ok: boolean; result: unknown } {
  if (name === 'list_calendar_events') {
    const startAt = parseTimestampArg(rawArgs.startAt) ?? ctx.defaultWindowStart
    const endAt = parseTimestampArg(rawArgs.endAt) ?? ctx.defaultWindowEnd
    const localCache = ctx.cache.getLocalCalendarCache()
    const events = ctx.cache.listEffectiveCalendarEventsInWindow(startAt, endAt)
    const automationsByEventId = new Map(
      ctx.cache.listCalendarAutomations({ eventIds: events.slice(0, 120).map(ev => ev.eventId) }).map((a) => [a.eventId, a])
    )
    return {
      ok: true,
      result: {
        source: 'local_sqlite',
        defaultCalendarName: ctx.settingsStore.getDefaultWriteCalendar() || localCache.defaultCalendarName,
        projectSuggestions: ctx.cache.listKnownProjectNames(),
        pendingLocalOpsCount: localCache.pendingOps.length,
        total: events.length,
        truncated: events.length > 120,
        events: events.slice(0, 120).map((ev) => ({
          eventId: ev.eventId,
          reviewScope: ev.reviewScope,
          projectName: ev.projectName,
          title: ev.title,
          priority: automationsByEventId.get(ev.eventId)?.priority ?? 'P1',
          startAt: formatLocalIso(ev.startAt),
          endAt: formatLocalIso(ev.endAt),
          allDay: ev.allDay,
          calendarName: ev.calendarName,
          isRecurring: ev.isRecurring,
          isReadOnly: ev.isReadOnly,
          notes: clipText(ev.notes, 200)
        }))
      }
    }
  }

  if (name === 'create_calendar_event') {
    const title = String(rawArgs.title ?? '').trim()
    const allDay = rawArgs.allDay === true
    const startAt = parseTimestampArg(rawArgs.startAt)
    const endAt = parseTimestampArg(rawArgs.endAt) ?? (startAt !== null ? startAt + 3600_000 : null)
    if (!title || startAt === null || endAt === null) {
      return { ok: false, result: { error: '缺少有效 title / startAt / endAt' } }
    }
    if (!allDay && endAt <= startAt) {
      return { ok: false, result: { error: '结束时间必须晚于开始时间' } }
    }
    const calendarName =
      (typeof rawArgs.calendarName === 'string' && rawArgs.calendarName) ||
      ctx.settingsStore.getDefaultWriteCalendar() ||
      undefined
    const notes = typeof rawArgs.notes === 'string' ? rawArgs.notes : undefined

    // Optional Tag / Project / Agent / Worktree automation attachment
    const tagId =
      (typeof rawArgs.tagId === 'string' && rawArgs.tagId.trim()) ||
      (typeof rawArgs.taskId === 'string' && rawArgs.taskId.trim()) ||
      null
    const priority = isTaskPriority(rawArgs.priority) ? rawArgs.priority : undefined
    const allowEarlyStart = rawArgs.allowEarlyStart === true
    const dependsOnEventIds = Array.isArray(rawArgs.dependsOnEventIds)
      ? rawArgs.dependsOnEventIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : []
    const agentTool = resolveChatAgent(rawArgs.agentTool)
    // A plain calendar label must not opt the user into project automation.
    const projectId = resolveChatProject(ctx.cache, rawArgs,
      Boolean(agentTool || rawArgs.autoCreateSession === true || rawArgs.createWorktree === true))
    const sourceUrl = parseSafeSourceUrl(rawArgs.sourceUrl)

    const dedup = resolveOrBlockSourceRefTask(ctx.cache, {
      sourceKind: rawArgs.sourceKind,
      sourceRef: rawArgs.sourceRef,
      tagId,
      projectId
    })
    if (dedup.blocked) {
      return {
        ok: true,
        result: {
          created: false,
          duplicateBlocked: true,
          existingScheduledEvents: dedup.existingScheduledEvents,
          message: t('该工单已有未关闭的排期任务，已跳过重复创建。如需为同一标签追加新时段，请传入 tagId 重试。')
        }
      }
    }

    const effectiveProjectId = projectId ?? dedup.resolvedProjectId ?? null
    const project = effectiveProjectId ? ctx.cache.getProjectById(effectiveProjectId) : null
    const projectName = project?.name ||
      (typeof rawArgs.projectName === 'string' ? rawArgs.projectName.trim() : '')
    // Only an explicit JSON boolean may enable operations on the user's machine.
    const autoCreateSession = rawArgs.autoCreateSession === true
    const resolvedBinding = dedup.resolvedBindingId
      ? ctx.cache.getGithubBinding(dedup.resolvedBindingId)
      : null
    const repoBindingForProject =
      resolvedBinding ??
      (effectiveProjectId
        ? ctx.cache.listGithubBindings().find((b) => b.projectId === effectiveProjectId) ?? null
        : null)
    const effectiveDeliveryMode = resolvedBinding?.deliveryMode ?? 'local_only'
    const effectivePreRunPrompt =
      (resolvedBinding ? resolvedBinding.preRunPrompt : project?.preRunPrompt) ?? null
    const hasExplicitExecutionSkill = rawArgs.executionSkill !== undefined
    const effectiveExecutionSkill = resolveEffectiveExecutionSkill({
      taskSkill: hasExplicitExecutionSkill
        ? (typeof rawArgs.executionSkill === 'string' ? rawArgs.executionSkill : null)
        : undefined,
      bindingSkill: resolvedBinding?.executionSkill,
      projectSkill: project?.executionSkill
    })
    const requiresWorktree =
      Boolean(effectiveProjectId) &&
      (effectiveDeliveryMode === 'push' || effectiveDeliveryMode === 'create_pr')
    const createWorktree = requiresWorktree ? true : rawArgs.createWorktree === true
    const rawBaseBranch =
      typeof rawArgs.baseBranch === 'string' && rawArgs.baseBranch.trim()
        ? rawArgs.baseBranch.trim()
        : null
    const baseBranch =
      rawBaseBranch ??
      (requiresWorktree
        ? (repoBindingForProject?.defaultBranch ?? 'main')
        : createWorktree
          ? (repoBindingForProject?.defaultBranch ?? null)
          : null)
    const launchMode: CalendarLaunchMode = rawArgs.launchMode === 'immediate' ? 'immediate' : 'scheduled'
    const agentModel =
      typeof rawArgs.agentModel === 'string' && rawArgs.agentModel.trim()
        ? rawArgs.agentModel.trim()
        : null
    const agentEffort =
      typeof rawArgs.agentEffort === 'string' && rawArgs.agentEffort.trim()
        ? (rawArgs.agentEffort.trim() as AgentEffortLevel)
        : null

    const effectiveTagId: string | null = tagId ?? dedup.existingTagId ?? null
    const effectiveTagName: string | null = dedup.existingTagName ?? null

    const hasAutomation = Boolean(
      effectiveTagId ||
        dedup.normalizedSourceRef ||
        effectiveProjectId ||
        priority ||
        agentTool ||
        autoCreateSession ||
        allowEarlyStart ||
        dependsOnEventIds.length > 0 ||
        createWorktree ||
        rawArgs.launchMode ||
        hasExplicitExecutionSkill
    )
    const reviewScope = typeof rawArgs.reviewScope === 'string' ? rawArgs.reviewScope : undefined
    if (rawArgs.reviewScope != null && (!reviewScope || allDay || hasAutomation ||
        (reviewScope !== 'all' && !validScope(ctx.cache,reviewScope)))) throw new Error(t('集中验收仅适用于不含自动化任务的分时日程'))
    let created: ReturnType<typeof ctx.cache.createLocalCalendarEvent>
    try {
      created = ctx.cache.runInTransaction(() => {
        const item = ctx.cache.createLocalCalendarEvent({
          projectName, title, startAt, endAt, allDay, notes, calendarName, reviewScope
        })
        if (hasAutomation) {
          ctx.cache.upsertCalendarAutomation(item.eventId, {
            projectId: effectiveProjectId,
            projectName: projectName || null,
            projectPath: project?.rootPath ?? null,
            tagId: effectiveTagId,
            tagName: effectiveTagName,
            priority,
            sourceKind: dedup.normalizedSourceRef ? dedup.effectiveSourceKind : 'manual',
            sourceRef: dedup.normalizedSourceRef,
            sourceUrl,
            description: notes ?? null,
            agentTool,
            agentModel,
            agentEffort,
            autoCreateSession,
            allowEarlyStart,
            dependsOnEventIds,
            createWorktree,
            baseBranch,
            launchMode,
            bindingId: resolvedBinding?.id ?? null,
            preRunPrompt: effectivePreRunPrompt,
            executionSkill: effectiveExecutionSkill,
            deliveryMode: effectiveDeliveryMode
          })
        }
        return item
      })
    } catch (err) {
      return { ok: false, result: { error: err instanceof Error ? err.message : String(err) } }
    }
    ctx.createdCalendarEventIds?.push(created.eventId)
    const action: CalendarChatMutationAction = {
      kind: 'create',
      eventId: created.eventId,
      title: created.title,
      projectName: created.projectName,
      summary: t('新增「{0}」({1})', created.title, formatShortRange(created.startAt, created.endAt, created.allDay)),
      ok: true
    }
    ctx.calendarActions.push(action)
    ctx.undoEntries.push({
      kind: 'delete_created',
      eventId: created.eventId,
      baseEventId: created.baseEventId,
      occurrenceAt: created.occurrenceAt
    })
    if (autoCreateSession && agentTool) action.summary += t(' · 自动拉起 {0}', TOOL_LABELS[agentTool])
    if (hasAutomation) notifyAutomationSaved(ctx)

    let tagSharedDir: string | undefined
    if (effectiveTagId) {
      try {
        tagSharedDir = resolveTagSharedDir(effectiveTagId)
      } catch {
        tagSharedDir = undefined
      }
    }
    return {
      ok: true,
      result: {
        created: true,
        source: 'local_sqlite',
        eventId: created.eventId,
        reviewScope,
        title: created.title,
        projectName: created.projectName,
        priority: priority ?? 'P1',
        tagId: effectiveTagId,
        ...(tagSharedDir ? { tagSharedDir } : {}),
        projectId: effectiveProjectId,
        sourceKind: dedup.normalizedSourceRef ? dedup.effectiveSourceKind : undefined,
        sourceRef: dedup.normalizedSourceRef,
        agentTool,
        autoCreateSession,
        allowEarlyStart,
        dependsOnEventIds,
        createWorktree,
        baseBranch,
        launchMode,
        startAt: formatLocalIso(created.startAt),
        endAt: formatLocalIso(created.endAt),
        calendarName: created.calendarName
      }
    }
  }

  if (name === 'update_calendar_event' || name === 'delete_calendar_event') {
    // A user may edit a draft while the model is responding. Only an exact
    // occurrence ID is safe here: multiple events can share one baseEventId.
    const eventId = String(rawArgs.eventId ?? '').trim()
    const existing = ctx.cache.getEffectiveCalendarEvent(eventId)
    if (!existing) {
      return {
        ok: false,
        result: { error: `未找到 eventId="${eventId}"，请先调用 list_calendar_events 获取准确的 eventId` }
      }
    }
    if (existing.isReadOnly) {
      return {
        ok: false,
        result: { error: '该日程属于只读日历，不允许修改或删除' }
      }
    }
    const span: CalendarMutationSpan =
      rawArgs.span === 'futureEvents' ? 'futureEvents' : 'thisEvent'
    const previousPayload = {
      ...(existing.reviewScope || rawArgs.reviewScope !== undefined ? {reviewScope:existing.reviewScope ?? null} : {}),
      projectName: existing.projectName ?? '',
      title: existing.title,
      startAt: existing.startAt,
      endAt: existing.endAt,
      allDay: existing.allDay,
      notes: existing.notes,
      calendarName: existing.calendarName
    }
    if (name === 'delete_calendar_event') {
      const existingAuto = ctx.cache.getCalendarAutomation(existing.eventId)
      const previousAutomation: CalendarAutomationSnapshot | undefined = existingAuto
        ? {
            projectId: existingAuto.projectId ?? null,
            projectName: existingAuto.projectName ?? null,
            projectPath: existingAuto.projectPath ?? null,
            tagId: existingAuto.tagId ?? null,
            tagName: existingAuto.tagName ?? null,
            priority: existingAuto.priority,
            ...(existingAuto.sourceKind ? { sourceKind: existingAuto.sourceKind } : {}),
            sourceRef: existingAuto.sourceRef ?? null,
            sourceUrl: existingAuto.sourceUrl ?? null,
            description: existingAuto.description ?? null,
            agentTool: existingAuto.agentTool ?? null,
            agentModel: existingAuto.agentModel ?? null,
            agentEffort: existingAuto.agentEffort ?? null,
            autoCreateSession: Boolean(existingAuto.autoCreateSession),
            allowEarlyStart: Boolean(existingAuto.allowEarlyStart),
            dependsOnEventIds: [...(existingAuto.dependsOnEventIds ?? [])],
            createWorktree: Boolean(existingAuto.createWorktree),
            baseBranch: existingAuto.baseBranch ?? null,
            launchMode: existingAuto.launchMode ?? 'scheduled',
            bindingId: existingAuto.bindingId ?? null,
            preRunPrompt: existingAuto.preRunPrompt ?? null,
            executionSkill: existingAuto.executionSkill ?? null,
            ...(existingAuto.deliveryMode ? { deliveryMode: existingAuto.deliveryMode } : {}),
            ...(existingAuto.status === 'pending' ||
            existingAuto.status === 'queued' ||
            existingAuto.status === 'missed' ||
            existingAuto.status === 'failed'
              ? { status: existingAuto.status }
              : {})
          }
        : undefined
      const deleted = ctx.cache.deleteLocalCalendarEvent({
        eventId: existing.eventId,
        baseEventId: existing.baseEventId,
        occurrenceAt: existing.occurrenceAt,
        span
      })
      if (!deleted) return { ok: false, result: { error: '日程已不存在，请刷新后重试' } }
      if (existingAuto) notifyAutomationSaved(ctx)
      ctx.calendarActions.push({
        kind: 'delete',
        eventId: existing.eventId,
        title: existing.title,
        summary: t('删除「{0}」({1})', existing.title, formatShortRange(existing.startAt, existing.endAt, existing.allDay)),
        ok: true
      })
      ctx.undoEntries.push({
        kind: 'recreate_deleted',
        eventId: existing.eventId,
        previousPayload,
        ...(previousAutomation ? { previousAutomation } : {})
      })
      return {
        ok: true,
        result: { source: 'local_sqlite', deleted: true, eventId: existing.eventId, title: existing.title }
      }
    }

    const title = String(rawArgs.title ?? existing.title).trim()
    const startAt = parseTimestampArg(rawArgs.startAt) ?? existing.startAt
    const endAt = parseTimestampArg(rawArgs.endAt) ?? existing.endAt
    const projectName =
      typeof rawArgs.projectName === 'string' ? rawArgs.projectName : existing.projectName ?? ''
    const allDay = typeof rawArgs.allDay === 'boolean' ? rawArgs.allDay : existing.allDay
    if (!allDay && endAt <= startAt) {
      return { ok: false, result: { error: '结束时间必须晚于开始时间' } }
    }
    const notes = typeof rawArgs.notes === 'string' ? rawArgs.notes : existing.notes
    const nextPriority = isTaskPriority(rawArgs.priority) ? rawArgs.priority : undefined
    const nextAllowEarlyStart =
      typeof rawArgs.allowEarlyStart === 'boolean' ? rawArgs.allowEarlyStart : undefined
    const nextDependsOnEventIds = Array.isArray(rawArgs.dependsOnEventIds)
      ? rawArgs.dependsOnEventIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : undefined
    const existingAuto = ctx.cache.getCalendarAutomation(existing.eventId)
    const hasAutomationUpdate =
      nextPriority !== undefined ||
      nextAllowEarlyStart !== undefined ||
      nextDependsOnEventIds !== undefined

    const reviewScope = rawArgs.reviewScope === undefined ? existing.reviewScope : rawArgs.reviewScope || null
    if (reviewScope != null && (typeof reviewScope !== 'string' || hasAutomationUpdate || existingAuto || allDay ||
      (reviewScope !== 'all' && !validScope(ctx.cache,reviewScope)))) throw new Error(t('集中验收仅适用于不含自动化任务的分时日程'))
    let updated: ReturnType<typeof ctx.cache.updateLocalCalendarEvent>
    try {
      updated = ctx.cache.runInTransaction(() => {
        const item = ctx.cache.updateLocalCalendarEvent({
          eventId: existing.eventId,
          baseEventId: existing.baseEventId,
          occurrenceAt: existing.occurrenceAt,
          span,
          reviewScope,
          projectName,
          title,
          startAt,
          endAt,
          allDay,
          notes,
          calendarName: existing.calendarName
        })
        if (!item) return null
        if (hasAutomationUpdate) {
          if (existingAuto) {
            ctx.cache.upsertCalendarAutomation(item.eventId, {
              projectId: existingAuto.projectId,
              projectName: existingAuto.projectName,
              projectPath: existingAuto.projectPath,
              tagId: existingAuto.tagId,
              tagName: existingAuto.tagName,
              priority: nextPriority ?? existingAuto.priority,
              agentTool: existingAuto.agentTool,
              agentModel: existingAuto.agentModel,
              agentEffort: existingAuto.agentEffort,
              autoCreateSession: existingAuto.autoCreateSession,
              allowEarlyStart: nextAllowEarlyStart ?? existingAuto.allowEarlyStart,
              dependsOnEventIds: nextDependsOnEventIds ?? existingAuto.dependsOnEventIds,
              createWorktree: existingAuto.createWorktree,
              baseBranch: existingAuto.baseBranch,
              launchMode: existingAuto.launchMode,
              bindingId: existingAuto.bindingId,
              preRunPrompt: existingAuto.preRunPrompt,
              executionSkill: existingAuto.executionSkill,
              deliveryMode: existingAuto.deliveryMode
            })
          } else if (
            (nextPriority !== undefined && nextPriority !== 'P1') ||
            nextAllowEarlyStart === true ||
            (nextDependsOnEventIds?.length ?? 0) > 0
          ) {
            ctx.cache.upsertCalendarAutomation(item.eventId, {
              projectId: null,
              projectName: item.projectName || null,
              priority: nextPriority ?? 'P1',
              agentTool: null,
              autoCreateSession: false,
              allowEarlyStart: nextAllowEarlyStart ?? false,
              dependsOnEventIds: nextDependsOnEventIds ?? [],
              createWorktree: false
            })
          }
        }
        return item
      })
    } catch (err) {
      return { ok: false, result: { error: err instanceof Error ? err.message : String(err) } }
    }
    if (!updated) {
      return { ok: false, result: { error: `本地更新日程失败: ${existing.eventId}` } }
    }
    if (hasAutomationUpdate) notifyAutomationSaved(ctx)
    const updatedAuto = ctx.cache.getCalendarAutomation(updated.eventId)
    const effectivePriority = updatedAuto?.priority ?? 'P1'
    let updatedTagSharedDir: string | undefined
    if (updatedAuto?.tagId) {
      try {
        updatedTagSharedDir = resolveTagSharedDir(updatedAuto.tagId)
      } catch {
        updatedTagSharedDir = undefined
      }
    }
    ctx.calendarActions.push({
      kind: 'update',
      eventId: updated.eventId,
      title: updated.title,
      projectName: updated.projectName,
      summary: t('修改「{0}」→ {1}', updated.title, formatShortRange(updated.startAt, updated.endAt, updated.allDay)),
      ok: true
    })
    ctx.undoEntries.push({
      kind: 'restore_updated',
      eventId: existing.eventId,
      baseEventId: existing.baseEventId,
      occurrenceAt: existing.occurrenceAt,
      ...(hasAutomationUpdate
        ? {
            hadAutomation: Boolean(existingAuto),
            previousPriority: existingAuto?.priority ?? null,
            previousAllowEarlyStart: existingAuto ? Boolean(existingAuto.allowEarlyStart) : undefined,
            previousDependsOnEventIds: existingAuto
              ? [...(existingAuto.dependsOnEventIds ?? [])]
              : undefined
          }
        : {}),
      previousPayload
    })
    return {
      ok: true,
      result: {
        source: 'local_sqlite',
        eventId: updated.eventId,
        reviewScope,
        title: updated.title,
        projectName: updated.projectName,
        priority: effectivePriority,
        allowEarlyStart: Boolean(updatedAuto?.allowEarlyStart),
        dependsOnEventIds: updatedAuto?.dependsOnEventIds ?? [],
        ...(updatedTagSharedDir ? { tagSharedDir: updatedTagSharedDir } : {}),
        startAt: formatLocalIso(updated.startAt),
        endAt: formatLocalIso(updated.endAt)
      }
    }
  }

  return { ok: false, result: { error: `未知日历工具: ${name}` } }
}
