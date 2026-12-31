import type {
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
  findExistingChatTag,
  normalizeChatAgentEffort,
  normalizeChatAgentModel,
  normalizeChatExecutionSkill,
  normalizeChatWorktreeMode,
  notifyAutomationSaved,
  parseChatTagArgs,
  resolveChatAgent,
  resolveChatProject,
  resolveOrCreateChatTag,
  snapshotCalendarAutomation,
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
            description: '可选，关联的已有标签 ID（同标签任务共用 ~/.calcode/shared/<tagId>/ 共享目录）'
          },
          tagName: {
            type: 'string',
            description: '可选，关联的标签名称；未传 tagId 时自动复用同名标签或新建标签并绑定（不改变 scheduled 排期模式，也不会提前入队执行）'
          },
          createWorktree: {
            type: 'boolean',
            description: '可选，是否基于源分支自动创建独立 Git Worktree'
          },
          worktreeMode: {
            type: 'string',
            enum: ['isolated', 'tag_shared'],
            description: '可选，Worktree 模式：isolated 独立分支（默认）或 tag_shared 同标签共享分支（需关联 Tag 且开启 createWorktree）'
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
        '修改本地 SQLite 日历中已存在的一条日程（需先通过 list_calendar_events 获取 eventId），支持补挂、修改或清空 Tag（不会触发立即入队执行）。',
      parameters: {
        type: 'object',
        properties: {
          eventId: {
            type: 'string',
            description: '来自 list_calendar_events 的 eventId'
          },
          projectName: {
            type: 'string',
            description: '可选项目名'
          },
          projectId: {
            type: 'string',
            description: '可选，绑定或修改本地执行项目 ID；传空字符串或 null 可解绑项目'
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
          tagId: {
            type: 'string',
            description: '可选，关联的已有标签 ID；传空字符串或 null 可取消标签关联'
          },
          tagName: {
            type: 'string',
            description: '可选，标签名称；未传 tagId 时自动复用同名标签或新建标签并绑定到该日程（不触发立即入队执行）'
          },
          priority: {
            type: 'string',
            enum: ['P0', 'P1', 'P2'],
            description: '可选，更新任务优先级（P0 最高，P1 默认，P2 较低）'
          },
          agentTool: CHAT_AGENT_PARAMETER,
          agentModel: {
            type: 'string',
            description: '可选，更新智能体模型名（传 default 或空字符串恢复默认）'
          },
          agentEffort: {
            type: 'string',
            enum: ['default', 'low', 'medium', 'high', 'xhigh', 'max'],
            description: '可选，更新推理强度（传 default 恢复默认）'
          },
          autoCreateSession: {
            type: 'boolean',
            description: '可选，是否在开始时间自动拉起智能体会话'
          },
          launchMode: {
            type: 'string',
            enum: ['scheduled', 'immediate'],
            description: '可选，启动模式：scheduled 按时间排期或 immediate 立即入队'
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
          createWorktree: {
            type: 'boolean',
            description: '可选，是否创建独立 Git Worktree'
          },
          worktreeMode: {
            type: 'string',
            enum: ['isolated', 'tag_shared'],
            description: '可选，Worktree 模式：isolated 独立分支或 tag_shared 同标签共享分支'
          },
          baseBranch: {
            type: 'string',
            description: '可选，创建 Worktree 时的源分支名（如 main）'
          },
          executionSkill: {
            type: 'string',
            description: '可选，更新执行技能 ID（传空字符串显式禁用项目默认）'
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
        events: events.slice(0, 120).map((ev) => {
          const auto = automationsByEventId.get(ev.eventId)
          return {
            eventId: ev.eventId,
            projectId: auto?.projectId ?? null,
            projectName: ev.projectName,
            title: ev.title,
            priority: auto?.priority ?? 'P1',
            tagId: auto?.tagId ?? null,
            tagName: auto?.tagName ?? null,
            ...(auto
              ? {
                  agentTool: auto.agentTool,
                  agentModel: auto.agentModel,
                  agentEffort: auto.agentEffort,
                  autoCreateSession: auto.autoCreateSession,
                  launchMode: auto.launchMode ?? 'scheduled',
                  allowEarlyStart: Boolean(auto.allowEarlyStart),
                  dependsOnEventIds: auto.dependsOnEventIds ?? [],
                  createWorktree: auto.createWorktree,
                  worktreeMode: auto.worktreeMode ?? 'isolated',
                  baseBranch: auto.baseBranch,
                  executionSkill: auto.executionSkill ?? null,
                  status: auto.status
                }
              : {}),
            startAt: formatLocalIso(ev.startAt),
            endAt: formatLocalIso(ev.endAt),
            allDay: ev.allDay,
            calendarName: ev.calendarName,
            isRecurring: ev.isRecurring,
            isReadOnly: ev.isReadOnly,
            notes: clipText(ev.notes, 200)
          }
        })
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
    const parsedTag = parseChatTagArgs(rawArgs, { allowLegacyTaskId: true })
    const priority = isTaskPriority(rawArgs.priority) ? rawArgs.priority : undefined
    const allowEarlyStart = rawArgs.allowEarlyStart === true
    const dependsOnEventIds = Array.isArray(rawArgs.dependsOnEventIds)
      ? rawArgs.dependsOnEventIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : []
    const agentTool = resolveChatAgent(rawArgs.agentTool)
    // A plain calendar label must not opt the user into project automation.
    const projectId = resolveChatProject(ctx.cache, rawArgs,
      Boolean(agentTool || rawArgs.autoCreateSession === true || rawArgs.createWorktree === true))
    const preMatchedTag = findExistingChatTag(ctx.cache, parsedTag, projectId)
    const sourceUrl = parseSafeSourceUrl(rawArgs.sourceUrl)

    const dedup = resolveOrBlockSourceRefTask(ctx.cache, {
      sourceKind: rawArgs.sourceKind,
      sourceRef: rawArgs.sourceRef,
      tagId: preMatchedTag?.id ?? null,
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

    const effectiveProjectId = projectId ?? dedup.resolvedProjectId ?? preMatchedTag?.projectId ?? null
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
    const parsedExecutionSkill = normalizeChatExecutionSkill(rawArgs.executionSkill)
    const effectiveExecutionSkill = resolveEffectiveExecutionSkill({
      taskSkill: hasExplicitExecutionSkill ? parsedExecutionSkill : undefined,
      bindingSkill: resolvedBinding?.executionSkill,
      projectSkill: project?.executionSkill
    })
    const requiresWorktree =
      Boolean(effectiveProjectId) &&
      (effectiveDeliveryMode === 'push' || effectiveDeliveryMode === 'create_pr')
    const createWorktree = requiresWorktree ? true : rawArgs.createWorktree === true
    const worktreeMode = normalizeChatWorktreeMode(rawArgs.worktreeMode)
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
    const agentModel = normalizeChatAgentModel(rawArgs.agentModel) ?? null
    const agentEffort = normalizeChatAgentEffort(rawArgs.agentEffort) ?? null

    const hasTagIntent = Boolean(parsedTag.tagId || parsedTag.tagName || dedup.existingTagId)

    const hasAutomation = Boolean(
      hasTagIntent ||
        dedup.normalizedSourceRef ||
        effectiveProjectId ||
        priority ||
        agentTool ||
        agentModel ||
        agentEffort ||
        autoCreateSession ||
        allowEarlyStart ||
        dependsOnEventIds.length > 0 ||
        createWorktree ||
        worktreeMode !== undefined ||
        rawArgs.launchMode ||
        hasExplicitExecutionSkill
    )
    let created: ReturnType<typeof ctx.cache.createLocalCalendarEvent>
    let effectiveTagId: string | null = dedup.existingTagId ?? null
    let effectiveTagName: string | null = dedup.existingTagName ?? null
    let createdTagId: string | undefined
    try {
      created = ctx.cache.runInTransaction(() => {
        if (parsedTag.tagId || parsedTag.tagName) {
          const resolvedTag = resolveOrCreateChatTag(ctx.cache, parsedTag, {
            projectId: effectiveProjectId,
            projectName: project?.name ?? null
          })
          effectiveTagId = resolvedTag.tag?.id ?? null
          effectiveTagName = resolvedTag.tag?.name ?? null
          createdTagId = resolvedTag.createdTagId
        }
        const item = ctx.cache.createLocalCalendarEvent({
          projectName, title, startAt, endAt, allDay, notes, calendarName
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
            worktreeMode,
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
    const createdAuto = hasAutomation ? ctx.cache.getCalendarAutomation(created.eventId) : null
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
      occurrenceAt: created.occurrenceAt,
      ...(createdTagId ? { createdTagId } : {})
    })
    if (autoCreateSession && agentTool) action.summary += t(' · 自动拉起 {0}', TOOL_LABELS[agentTool])
    if (hasAutomation) notifyAutomationSaved(ctx)

    let tagSharedDir: string | undefined
    if (effectiveTagId) {
      try {
        tagSharedDir = resolveTagSharedDir(effectiveTagId, ctx.tagSharedBaseDir)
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
        title: created.title,
        projectName: created.projectName,
        priority: priority ?? 'P1',
        tagId: effectiveTagId,
        tagName: effectiveTagName,
        ...(tagSharedDir ? { tagSharedDir } : {}),
        projectId: effectiveProjectId,
        sourceKind: dedup.normalizedSourceRef ? dedup.effectiveSourceKind : undefined,
        sourceRef: dedup.normalizedSourceRef,
        agentTool,
        agentModel: createdAuto?.agentModel ?? agentModel,
        agentEffort: createdAuto?.agentEffort ?? agentEffort,
        autoCreateSession,
        allowEarlyStart,
        dependsOnEventIds,
        createWorktree,
        worktreeMode: createdAuto?.worktreeMode ?? 'isolated',
        baseBranch,
        executionSkill: createdAuto?.executionSkill ?? (hasAutomation ? effectiveExecutionSkill : null),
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
        ? snapshotCalendarAutomation(existingAuto)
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
    const allDay = typeof rawArgs.allDay === 'boolean' ? rawArgs.allDay : existing.allDay
    if (!allDay && endAt <= startAt) {
      return { ok: false, result: { error: '结束时间必须晚于开始时间' } }
    }
    const notes = typeof rawArgs.notes === 'string' ? rawArgs.notes : existing.notes
    const existingAuto = ctx.cache.getCalendarAutomation(existing.eventId)
    const nextPriority = isTaskPriority(rawArgs.priority) ? rawArgs.priority : undefined
    const hasAgentToolUpdate = rawArgs.agentTool !== undefined
    const nextAgentTool = hasAgentToolUpdate ? resolveChatAgent(rawArgs.agentTool) : undefined
    const nextAgentModel = normalizeChatAgentModel(rawArgs.agentModel)
    const nextAgentEffort = normalizeChatAgentEffort(rawArgs.agentEffort)
    const nextAutoCreateSession =
      typeof rawArgs.autoCreateSession === 'boolean' ? rawArgs.autoCreateSession : undefined
    const nextLaunchMode: CalendarLaunchMode | undefined =
      rawArgs.launchMode === 'scheduled' || rawArgs.launchMode === 'immediate'
        ? rawArgs.launchMode
        : undefined
    const nextAllowEarlyStart =
      typeof rawArgs.allowEarlyStart === 'boolean' ? rawArgs.allowEarlyStart : undefined
    const nextDependsOnEventIds = Array.isArray(rawArgs.dependsOnEventIds)
      ? rawArgs.dependsOnEventIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : undefined
    const nextCreateWorktree =
      typeof rawArgs.createWorktree === 'boolean' ? rawArgs.createWorktree : undefined
    const nextWorktreeMode = normalizeChatWorktreeMode(rawArgs.worktreeMode)
    const hasBaseBranchUpdate = rawArgs.baseBranch !== undefined
    const nextBaseBranch = hasBaseBranchUpdate
      ? (typeof rawArgs.baseBranch === 'string' && rawArgs.baseBranch.trim()
          ? rawArgs.baseBranch.trim()
          : null)
      : undefined
    const nextExecutionSkill = normalizeChatExecutionSkill(rawArgs.executionSkill)

    const hasExplicitProjectId = rawArgs.projectId !== undefined
    const explicitProjectClear =
      hasExplicitProjectId &&
      (rawArgs.projectId === null || (typeof rawArgs.projectId === 'string' && !rawArgs.projectId.trim()))
    const hasAutomationProjectIntent = Boolean(
      nextAgentTool || nextAutoCreateSession === true || nextCreateWorktree === true
    )
    let hasProjectUpdate = false
    let nextProjectId: string | null = existingAuto?.projectId ?? null
    if (hasExplicitProjectId) {
      hasProjectUpdate = true
      nextProjectId = explicitProjectClear ? null : resolveChatProject(ctx.cache, rawArgs, false)
    } else if (
      hasAutomationProjectIntent &&
      typeof rawArgs.projectName === 'string' &&
      rawArgs.projectName.trim()
    ) {
      const matchedProjectId = resolveChatProject(ctx.cache, rawArgs, true)
      if (matchedProjectId) {
        hasProjectUpdate = true
        nextProjectId = matchedProjectId
      }
    }
    const boundProject = nextProjectId ? ctx.cache.getProjectById(nextProjectId) : null
    const projectName =
      typeof rawArgs.projectName === 'string'
        ? rawArgs.projectName
        : hasProjectUpdate
          ? (boundProject?.name ?? '')
          : (existing.projectName ?? '')

    const parsedTag = parseChatTagArgs(rawArgs, { allowClear: true })
    const tagProjectId = nextProjectId
    const tagProjectName = nextProjectId
      ? (boundProject?.name ?? existingAuto?.projectName ?? (projectName || null))
      : null
    const hasTagUpdate = Boolean(parsedTag.tagId || parsedTag.tagName || parsedTag.explicitClear)
    if (hasTagUpdate) {
      findExistingChatTag(ctx.cache, parsedTag, tagProjectId)
    } else if (hasProjectUpdate && existingAuto?.tagId) {
      const currentTag = ctx.cache.getTag(existingAuto.tagId)
      if (currentTag?.projectId && nextProjectId && currentTag.projectId !== nextProjectId) {
        throw new Error(t('项目或标签已失效'))
      }
    }

    const hasNotesAutomationSync = rawArgs.notes !== undefined && Boolean(existingAuto)
    const hasAutomationUpdate =
      nextPriority !== undefined ||
      hasAgentToolUpdate ||
      nextAgentModel !== undefined ||
      nextAgentEffort !== undefined ||
      nextAutoCreateSession !== undefined ||
      nextLaunchMode !== undefined ||
      nextAllowEarlyStart !== undefined ||
      nextDependsOnEventIds !== undefined ||
      nextCreateWorktree !== undefined ||
      nextWorktreeMode !== undefined ||
      hasBaseBranchUpdate ||
      nextExecutionSkill !== undefined ||
      hasProjectUpdate ||
      hasTagUpdate ||
      hasNotesAutomationSync

    let updated: ReturnType<typeof ctx.cache.updateLocalCalendarEvent>
    let createdTagId: string | undefined
    try {
      updated = ctx.cache.runInTransaction(() => {
        let nextTagId: string | null | undefined = undefined
        let nextTagName: string | null | undefined = undefined
        if (hasTagUpdate) {
          const resolvedTag = resolveOrCreateChatTag(ctx.cache, parsedTag, {
            projectId: tagProjectId,
            projectName: tagProjectName
          })
          nextTagId = resolvedTag.tag?.id ?? null
          nextTagName = resolvedTag.tag?.name ?? null
          createdTagId = resolvedTag.createdTagId
        }
        const item = ctx.cache.updateLocalCalendarEvent({
          eventId: existing.eventId,
          baseEventId: existing.baseEventId,
          occurrenceAt: existing.occurrenceAt,
          span,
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
          const effectiveCreateWorktree = nextCreateWorktree ?? existingAuto?.createWorktree ?? false
          const effectiveBaseBranch = hasBaseBranchUpdate
            ? nextBaseBranch
            : existingAuto
              ? existingAuto.baseBranch
              : effectiveCreateWorktree && nextProjectId
                ? (ctx.cache.listGithubBindings().find((b) => b.projectId === nextProjectId)?.defaultBranch ?? null)
                : null
          if (existingAuto) {
            ctx.cache.upsertCalendarAutomation(item.eventId, {
              projectId: hasProjectUpdate ? nextProjectId : existingAuto.projectId,
              projectName: hasProjectUpdate
                ? (boundProject?.name ?? (item.projectName || null))
                : existingAuto.projectName,
              projectPath: hasProjectUpdate
                ? (boundProject?.rootPath ?? null)
                : existingAuto.projectPath,
              tagId: hasTagUpdate ? nextTagId : existingAuto.tagId,
              tagName: hasTagUpdate ? nextTagName : existingAuto.tagName,
              priority: nextPriority ?? existingAuto.priority,
              description: rawArgs.notes !== undefined ? (notes.trim() || null) : existingAuto.description,
              agentTool: hasAgentToolUpdate ? (nextAgentTool ?? null) : existingAuto.agentTool,
              agentModel: nextAgentModel !== undefined ? nextAgentModel : existingAuto.agentModel,
              agentEffort: nextAgentEffort !== undefined ? nextAgentEffort : existingAuto.agentEffort,
              autoCreateSession: nextAutoCreateSession ?? existingAuto.autoCreateSession,
              allowEarlyStart: nextAllowEarlyStart ?? existingAuto.allowEarlyStart,
              dependsOnEventIds: nextDependsOnEventIds ?? existingAuto.dependsOnEventIds,
              createWorktree: effectiveCreateWorktree,
              worktreeMode: nextWorktreeMode ?? existingAuto.worktreeMode,
              baseBranch: effectiveBaseBranch,
              launchMode: nextLaunchMode ?? existingAuto.launchMode,
              bindingId: existingAuto.bindingId,
              preRunPrompt: existingAuto.preRunPrompt,
              executionSkill:
                nextExecutionSkill !== undefined ? nextExecutionSkill : existingAuto.executionSkill,
              deliveryMode: existingAuto.deliveryMode
            })
          } else if (
            (hasTagUpdate && nextTagId !== null) ||
            nextProjectId !== null ||
            (hasAgentToolUpdate && nextAgentTool !== null) ||
            (nextAgentModel !== undefined && nextAgentModel !== null) ||
            (nextAgentEffort !== undefined && nextAgentEffort !== null) ||
            nextAutoCreateSession === true ||
            nextLaunchMode !== undefined ||
            nextCreateWorktree === true ||
            nextWorktreeMode !== undefined ||
            (hasBaseBranchUpdate && nextBaseBranch !== null) ||
            nextExecutionSkill !== undefined ||
            (nextPriority !== undefined && nextPriority !== 'P1') ||
            nextAllowEarlyStart === true ||
            (nextDependsOnEventIds?.length ?? 0) > 0
          ) {
            const effectiveSkill = resolveEffectiveExecutionSkill({
              taskSkill: nextExecutionSkill,
              projectSkill: boundProject?.executionSkill
            })
            ctx.cache.upsertCalendarAutomation(item.eventId, {
              projectId: nextProjectId,
              projectName: boundProject?.name ?? (item.projectName || null),
              projectPath: boundProject?.rootPath ?? null,
              tagId: hasTagUpdate ? nextTagId : null,
              tagName: hasTagUpdate ? nextTagName : null,
              priority: nextPriority ?? 'P1',
              description: notes.trim() || null,
              agentTool: nextAgentTool ?? null,
              agentModel: nextAgentModel ?? null,
              agentEffort: nextAgentEffort ?? null,
              autoCreateSession: nextAutoCreateSession ?? false,
              allowEarlyStart: nextAllowEarlyStart ?? false,
              dependsOnEventIds: nextDependsOnEventIds ?? [],
              createWorktree: effectiveCreateWorktree,
              worktreeMode: nextWorktreeMode,
              baseBranch: effectiveBaseBranch,
              launchMode: nextLaunchMode ?? 'scheduled',
              executionSkill: effectiveSkill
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
        updatedTagSharedDir = resolveTagSharedDir(updatedAuto.tagId, ctx.tagSharedBaseDir)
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
      ...(createdTagId ? { createdTagId } : {}),
      ...(hasAutomationUpdate
        ? {
            hadAutomation: Boolean(existingAuto),
            previousAutomation: existingAuto ? snapshotCalendarAutomation(existingAuto) : null,
            previousTagId: existingAuto?.tagId ?? null,
            previousTagName: existingAuto?.tagName ?? null,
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
        title: updated.title,
        projectId: updatedAuto?.projectId ?? null,
        projectName: updated.projectName,
        priority: effectivePriority,
        tagId: updatedAuto?.tagId ?? null,
        tagName: updatedAuto?.tagName ?? null,
        agentTool: updatedAuto?.agentTool ?? null,
        agentModel: updatedAuto?.agentModel ?? null,
        agentEffort: updatedAuto?.agentEffort ?? null,
        autoCreateSession: Boolean(updatedAuto?.autoCreateSession),
        launchMode: updatedAuto?.launchMode ?? 'scheduled',
        allowEarlyStart: Boolean(updatedAuto?.allowEarlyStart),
        dependsOnEventIds: updatedAuto?.dependsOnEventIds ?? [],
        createWorktree: Boolean(updatedAuto?.createWorktree),
        worktreeMode: updatedAuto?.worktreeMode ?? 'isolated',
        baseBranch: updatedAuto?.baseBranch ?? null,
        executionSkill: updatedAuto?.executionSkill ?? null,
        ...(updatedTagSharedDir ? { tagSharedDir: updatedTagSharedDir } : {}),
        startAt: formatLocalIso(updated.startAt),
        endAt: formatLocalIso(updated.endAt)
      }
    }
  }

  return { ok: false, result: { error: `未知日历工具: ${name}` } }
}
