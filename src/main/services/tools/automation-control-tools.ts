import { t } from '../../../shared/i18n'
import { isSubtaskClosed } from '../../../shared/calendar-events'
import { resolveEffectiveExecutionSkill } from '../../../shared/execution-skill'
import { evaluateOutboxSendPolicy } from '../../../shared/outbox-policy'
import { TOOL_LABELS } from '../../../shared/agents'
import {
  isTaskPriority,
  taskPriorityRank,
  type CalendarLaunchMode,
  type TaskPriority
} from '../../../shared/types'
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
  formatLocalIso,
  formatShortRange,
  parseSafeSourceUrl,
  parseTimestampArg,
  resolveOrBlockSourceRefTask,
  type ToolExecutionContext
} from './tool-context'
import { findSubtaskBinding } from '../github-ticket'
import { redactSecrets } from '../secret-redaction'

export const AUTOMATION_CONTROL_TOOL_DEFINITIONS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'inspect_automation_status',
      description:
        '查看自动化并发槽位占用、按 P0>P1>P2 FIFO 排序的排队列表、近期触发记录，以及各任务的 Worktree/PR/CI 状态。',
      parameters: {
        type: 'object',
        properties: {
          projectId: {
            type: 'string',
            description: '可选，按本地项目 ID 筛选'
          },
          eventId: {
            type: 'string',
            description: '按日程 ID 精确查询任务，包含已关闭任务'
          },
          status: {
            type: 'string',
            enum: ['open', 'in_progress', 'archived', 'pending', 'queued', 'preparing', 'running',
              'stopping', 'waiting_human', 'in_review', 'ready', 'blocked', 'failed', 'interrupted',
              'created', 'missed', 'completed', 'cancelled', 'dropped'],
            description: '可选，按任务状态筛选'
          },
          includeCompleted: {
            type: 'boolean',
            description: '是否包含已完成的任务，默认 false'
          },
          limit: {
            type: 'number',
            description: '返回的任务/事件数量上限，默认 20，最大 50'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'submit_automation_task',
      description:
        '创建本地任务并排期，默认立即入队。同一 sourceRef 已有未关闭任务时跳过创建，显式追加到 tagId 时除外。',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '任务标题'
          },
          subtaskTitle: {
            type: 'string',
            description: '可选，任务标题（留空同 title）'
          },
          description: {
            type: 'string',
            description: '任务目标、验收标准与详细背景'
          },
          projectId: {
            type: 'string',
            description: '可选，本地项目 ID（可通过 inspect_automation_status 查看）'
          },
          projectName: {
            type: 'string',
            description: '可选，项目名称（若未提供 projectId 将按名称匹配已注册项目）'
          },
          tagId: {
            type: 'string',
            description: '可选，已有标签 ID（同标签任务共用 ~/.calcode/shared/<tagId>/ 共享目录）'
          },
          tagName: {
            type: 'string',
            description: '可选，标签名称；未传 tagId 时自动复用同名标签或新建标签并绑定（配合 launchMode=scheduled 与 startAt 仅按定时排期，不会提前启动）'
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
          priority: {
            type: 'string',
            enum: ['P0', 'P1', 'P2'],
            description: '优先级，默认 P1'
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
          createWorktree: {
            type: 'boolean',
            description: '是否创建独立 Git Worktree，默认 true（当关联本地 Git 项目时）'
          },
          worktreeMode: {
            type: 'string',
            enum: ['isolated', 'tag_shared'],
            description: '可选，Worktree 模式：isolated 独立分支（默认）或 tag_shared 同标签共享分支（需关联 Tag 且开启 createWorktree）'
          },
          baseBranch: {
            type: 'string',
            description: '可选，Worktree 源分支（如 main）'
          },
          launchMode: {
            type: 'string',
            enum: ['immediate', 'scheduled'],
            description: '默认 immediate（立即入队受全局并发管控）；scheduled 按 startAt 排期'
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
          durationMin: {
            type: 'number',
            description: '预计时长（分钟），默认 45'
          },
          startAt: {
            type: 'string',
            description: '可选，显式指定开始时间（ISO8601 带时区）；不传则取当前时间'
          },
          endAt: {
            type: 'string',
            description: '可选，显式指定结束时间（ISO8601 带时区）'
          },
          autoCreateSession: {
            type: 'boolean',
            description: '可选，是否自动启动智能体会话（默认：指定了 agentTool 时为 true）'
          },
          executionSkill: {
            type: 'string',
            description: '可选，规范执行技能 ID（如 superpowers:brainstorming、tdd）。仅在用户明确要求使用某技能时传入（先用 list_execution_skills 核实精确 ID）；传空字符串显式禁用项目默认；用户未提技能时请省略以继承项目默认。'
          }
        },
        required: ['title']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'control_automation_task',
      description:
        '控制自动化任务与调度器：立即启动（trigger_now）、向活跃任务续聊（attach_followup）、失败重试（retry）、停止（stop）、关闭任务并可清理干净 Worktree（close_subtask）、停止同一标签下的全部任务（close_task）、暂停/恢复全局派发（pause_dispatch / resume_dispatch）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: [
              'trigger_now',
              'attach_followup',
              'retry',
              'stop',
              'close_subtask',
              'close_task',
              'pause_dispatch',
              'resume_dispatch'
            ],
            description: '控制动作'
          },
          eventId: {
            type: 'string',
            description: '任务对应的日历 eventId（trigger_now / attach_followup / retry / stop / close_subtask 需要）'
          },
          workTaskId: {
            type: 'string',
            description: '标签 ID（close_task / stop 需要）'
          },
          prompt: {
            type: 'string',
            description: 'action=attach_followup 时的续聊指令'
          },
          reason: {
            type: 'string',
            description: '可选，关闭或停止的原因说明'
          },
          cleanWorktree: {
            type: 'boolean',
            description: 'action=close_subtask 时是否自动清理无未提交改动的 Worktree，默认 true'
          },
          confirmInterrupted: {
            type: 'boolean',
            description: 'action=trigger_now/retry 遇到 interrupted 状态时确认继续启动'
          }
        },
        required: ['action']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'publish_automation_task',
      description:
        '对自动化任务执行兜底交付操作：inspect_git（0-Token 核查 Worktree 脏文件、分支提交数与远端 PR/CI 状态）、commit_and_push（提交并推送分支）、create_pr（创建 PR/MR 并自动附 Closes #N）、verify_delivery（触发一次完整的远端 PR/CI 事实核验与自动收口检查）、approve_outbox（审核并发送待发送草稿回评）、send_reply（通过幂等 Outbox 向原 Issue/PR 发送一条人工定制回评）。',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['inspect_git', 'commit_and_push', 'create_pr', 'verify_delivery', 'approve_outbox', 'send_reply'],
            description: '交付动作'
          },
          eventId: {
            type: 'string',
            description: '任务对应的日历 eventId（approve_outbox 时可留空）'
          },
          outboxId: {
            type: 'string',
            description: 'action=approve_outbox 时必填：Outbox 条目 ID'
          },
          body: {
            type: 'string',
            description: 'action=send_reply 时必填（approve_outbox 时可选覆盖草稿正文）'
          },
          asDraft: {
            type: 'boolean',
            description: 'action=send_reply 时是否仅保存为草稿而不立即发送，默认 false'
          },
          command: {
            type: 'string',
            description: '（保留字段，安全策略仅允许执行任务/项目预先配置的验收命令）'
          },
          commitMessage: {
            type: 'string',
            description: 'action=commit_and_push 或 create_pr 时的提交说明'
          },
          prTitle: {
            type: 'string',
            description: 'action=create_pr 时的 PR/MR 标题'
          },
          prBody: {
            type: 'string',
            description: 'action=create_pr 时的 PR/MR 正文说明'
          }
        },
        required: ['action']
      }
    }
  }
]

export function formatAutomationControlToolLabel(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'inspect_automation_status':
      return t('查看自动化队列与任务状态')
    case 'submit_automation_task':
      return t('提交自动化任务「{0}」', String(args.title ?? '').slice(0, 18))
    case 'control_automation_task':
      return t('控制自动化任务 ({0})', String(args.action ?? ''))
    case 'publish_automation_task':
      return t('交付自动化任务 ({0})', String(args.action ?? ''))
    default:
      return t('调用 {0}', name)
  }
}

export async function executeAutomationControlTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; result: unknown }> {
  const { cache } = ctx

  if (name === 'inspect_automation_status') {
    const projectId = typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : null
    const statusFilter = typeof args.status === 'string' && args.status.trim() ? args.status.trim() : null
    const eventId = typeof args.eventId === 'string' ? args.eventId.trim() : ''
    const includeCompleted = args.includeCompleted === true || Boolean(eventId)
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 20))
    const config = cache.getGithubAutomationConfig()
    const automations = cache.listCalendarAutomations()
    const events = cache.getEffectiveCalendarEvents(new Set(automations.map(a => a.eventId)))
    const eventById = new Map(events.map((e) => [e.eventId, e]))
    const projects = cache.listProjects()

    const runningAutomations = automations.filter(
      (a) => !isSubtaskClosed(a) && (a.status === 'preparing' || a.status === 'running')
    )
    const queuedAutomations = automations
      .filter((a) => !isSubtaskClosed(a) && a.status === 'queued' && (!projectId || a.projectId === projectId))
      .sort((a, b) => {
        const pDiff = taskPriorityRank(a.priority) - taskPriorityRank(b.priority)
        if (pDiff !== 0) return pDiff
        const aStart = eventById.get(a.eventId)?.startAt ?? a.updatedAt
        const bStart = eventById.get(b.eventId)?.startAt ?? b.updatedAt
        return aStart - bStart
      })

    const tags = cache
      .listTags()
      .filter((tag) => !projectId || tag.projectId === projectId)
      .slice(0, limit)

    const recentDecisions = cache
      .listGithubTriggerEvents(limit)
      .slice(0, limit)
      .map((ev) => ({
        id: ev.id,
        repo: ev.repo,
        threadId: ev.threadId,
        kind: ev.kind,
        title: redactSecrets(ev.title).slice(0, 100),
        status: ev.status,
        outcome: ev.decisionOutcome,
        reason: ev.decisionReason ? redactSecrets(ev.decisionReason).slice(0, 140) : null,
        calendarEventIds: ev.calendarEventIds
      }))

    const outboxItems = cache.listOutboxItems({ limit: 20 })
    const backgroundRunning = ctx.calendarSessionScheduler?.backgroundRunningCount ?? 0
    return {
      ok: true,
      result: {
        queue: {
          dispatchPaused: config.dispatchPaused,
          runningGlobal: runningAutomations.length + backgroundRunning,
          maxGlobalRunning: config.maxGlobalRunning,
          queuedCount: queuedAutomations.length
        },
        outbox: {
          draftCount: outboxItems.filter((i) => i.status === 'draft').length,
          pendingCount: outboxItems.filter((i) => i.status === 'pending').length,
          failedCount: outboxItems.filter((i) => i.status === 'failed').length,
          items: outboxItems.slice(0, 10).map((i) => ({
            id: i.id,
            provider: i.provider,
            host: i.host,
            repo: i.repo,
            ticketKey: i.ticketKey,
            targetKind: i.targetKind,
            targetNumber: i.targetNumber,
            purpose: i.purpose,
            status: i.status,
            bodyPreview: redactSecrets(i.body).slice(0, 140),
            sentUrl: i.sentUrl,
            lastError: i.lastError ? redactSecrets(i.lastError) : null
          }))
        },
        projects: projects.map((p) => ({
          id: p.id,
          name: p.name,
          rootPath: p.rootPath,
          deliveryMode: p.deliveryMode ?? 'local_only'
        })),
        queuedSubtasks: queuedAutomations.slice(0, limit).map((a, idx) => ({
          position: idx + 1,
          eventId: a.eventId,
          title: redactSecrets(eventById.get(a.eventId)?.title ?? a.tagName ?? a.eventId),
          priority: a.priority ?? 'P1',
          projectName: a.projectName,
          agentTool: a.agentTool,
          launchMode: a.launchMode ?? 'scheduled',
          waitReason: a.lastError ? redactSecrets(a.lastError) : null
        })),
        tags: tags.map((tag) => ({
          id: tag.id,
          name: redactSecrets(tag.name),
          projectId: tag.projectId,
          projectName: tag.projectName
        })),
        tasks: automations
          .filter((s) => {
            if (projectId && s.projectId !== projectId) return false
            if (eventId && s.eventId !== eventId) return false
            if (statusFilter === 'open') return !isSubtaskClosed(s)
            if (statusFilter === 'archived') return isSubtaskClosed(s)
            if (statusFilter === 'in_progress') {
              return !isSubtaskClosed(s) &&
                (s.runState === 'running' || s.status === 'preparing' || s.status === 'running')
            }
            if (statusFilter) return s.runState === statusFilter || s.status === statusFilter
            return includeCompleted || !isSubtaskClosed(s)
          })
          .slice(0, limit)
          .map((s) => ({
            eventId: s.eventId,
            title: redactSecrets(eventById.get(s.eventId)?.title ?? s.tagName ?? s.eventId),
            tagId: s.tagId ?? null,
            tagName: s.tagName ? redactSecrets(s.tagName) : null,
            status: s.status,
            runState: s.runState ?? null,
            lastError: s.lastError ? redactSecrets(s.lastError).slice(0, 200) : null,
            priority: s.priority ?? 'P1',
            projectId: s.projectId,
            projectName: s.projectName,
            sourceKind: s.sourceKind ?? 'manual',
            sourceRef: s.sourceRef ?? null,
            agentTool: s.agentTool,
            agentModel: s.agentModel ?? null,
            agentEffort: s.agentEffort ?? null,
            autoCreateSession: Boolean(s.autoCreateSession),
            launchMode: s.launchMode ?? 'scheduled',
            allowEarlyStart: Boolean(s.allowEarlyStart),
            dependsOnEventIds: s.dependsOnEventIds ?? [],
            createWorktree: Boolean(s.createWorktree),
            worktreeMode: s.worktreeMode ?? 'isolated',
            baseBranch: s.baseBranch ?? null,
            executionSkill: s.executionSkill ?? null,
            sessionId: s.createdSessionId ?? null,
            worktreeBranch: s.worktreeBranch ?? null,
            prNumber: s.prNumber ?? null,
            prState: s.prState ?? null,
            prCiStatus: s.prCiStatus ?? null,
            prUrl: s.prUrl ?? null
          })),
        recentDecisions
      }
    }
  }

  if (name === 'submit_automation_task') {
    if (!ctx.workTaskService) {
      return { ok: false, result: { error: t('任务生命周期服务未初始化') } }
    }
    const title = String(args.title ?? '').trim()
    if (!title) {
      return { ok: false, result: { error: t('标签名称不能为空') } }
    }

    const projectId = resolveChatProject(cache, args, true)
    const requestedName = typeof args.projectName === 'string' ? args.projectName.trim() : ''
    const parsedTag = parseChatTagArgs(args, { allowLegacyTaskId: true })
    const preMatchedTag = findExistingChatTag(cache, parsedTag, projectId)
    const sourceUrl = parseSafeSourceUrl(args.sourceUrl)
    const dedup = resolveOrBlockSourceRefTask(cache, {
      sourceKind: args.sourceKind,
      sourceRef: args.sourceRef,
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
    const matchedProject = effectiveProjectId ? cache.getProjectById(effectiveProjectId) : null
    const projectName = matchedProject?.name || requestedName || null
    const description = typeof args.description === 'string' ? args.description.trim() : ''
    const agentTool = resolveChatAgent(args.agentTool)
    const agentModel = normalizeChatAgentModel(args.agentModel) ?? null
    const agentEffort = normalizeChatAgentEffort(args.agentEffort) ?? null
    const priority: TaskPriority = isTaskPriority(args.priority) ? args.priority : 'P1'
    const launchMode: CalendarLaunchMode = args.launchMode === 'scheduled' ? 'scheduled' : 'immediate'
    const allowEarlyStart = args.allowEarlyStart === true
    const dependsOnEventIds = Array.isArray(args.dependsOnEventIds)
      ? args.dependsOnEventIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : []
    const worktreeMode = normalizeChatWorktreeMode(args.worktreeMode)
    const rawBaseBranch =
      typeof args.baseBranch === 'string' && args.baseBranch.trim() ? args.baseBranch.trim() : null
    const resolvedBinding = dedup.resolvedBindingId
      ? cache.getGithubBinding(dedup.resolvedBindingId)
      : null
    const repoBindingForProject =
      resolvedBinding ??
      (effectiveProjectId
        ? cache.listGithubBindings().find((b) => b.projectId === effectiveProjectId) ?? null
        : null)
    const baseBranch = rawBaseBranch ?? repoBindingForProject?.defaultBranch ?? (effectiveProjectId ? 'main' : null)
    const effectiveDeliveryMode =
      resolvedBinding?.deliveryMode ?? matchedProject?.deliveryMode ?? 'local_only'
    const effectivePreRunPrompt =
      (resolvedBinding ? resolvedBinding.preRunPrompt : matchedProject?.preRunPrompt) ?? null
    const parsedExecutionSkill = normalizeChatExecutionSkill(args.executionSkill)
    const effectiveExecutionSkill = resolveEffectiveExecutionSkill({
      taskSkill: args.executionSkill !== undefined ? parsedExecutionSkill : undefined,
      bindingSkill: resolvedBinding?.executionSkill,
      projectSkill: matchedProject?.executionSkill
    })
    const requiresWorktree =
      Boolean(effectiveProjectId) &&
      (effectiveDeliveryMode === 'push' || effectiveDeliveryMode === 'create_pr')
    const createWorktree = requiresWorktree
      ? true
      : typeof args.createWorktree === 'boolean'
        ? args.createWorktree
        : Boolean(effectiveProjectId)
    const durationMin = args.durationMin === undefined ? undefined : Number(args.durationMin)
    if (durationMin !== undefined && (!Number.isFinite(durationMin) || durationMin <= 0)) {
      return { ok: false, result: { error: t('预计时长必须为正数') } }
    }
    if (args.startAt === undefined && (launchMode === 'scheduled' || args.endAt !== undefined)) {
      return { ok: false, result: { error: t('排期任务需要开始时间') } }
    }
    const explicitStartAt = parseTimestampArg(args.startAt)
    const explicitEndAt =
      parseTimestampArg(args.endAt) ??
      (explicitStartAt !== null ? explicitStartAt + (durationMin ?? 45) * 60_000 : null)
    if (explicitStartAt !== null && explicitEndAt !== null && explicitEndAt <= explicitStartAt) {
      return { ok: false, result: { error: t('结束时间必须晚于开始时间') } }
    }
    const autoCreateSession =
      typeof args.autoCreateSession === 'boolean' ? args.autoCreateSession : Boolean(agentTool)
    const taskTitle =
      typeof args.subtaskTitle === 'string' && args.subtaskTitle.trim()
        ? args.subtaskTitle.trim()
        : title

    let createdTagId: string | undefined
    const created = cache.runInTransaction(() => {
      let resolvedTagId: string | null = dedup.existingTagId ?? null
      let resolvedTagName: string | null = dedup.existingTagName ?? null
      if (parsedTag.tagId || parsedTag.tagName) {
        const resolvedTag = resolveOrCreateChatTag(cache, parsedTag, {
          projectId: effectiveProjectId,
          projectName: matchedProject?.name ?? null
        })
        resolvedTagId = resolvedTag.tag?.id ?? null
        resolvedTagName = resolvedTag.tag?.name ?? null
        createdTagId = resolvedTag.createdTagId
      }
      return ctx.workTaskService!.createScheduledTask({
        tagId: resolvedTagId,
        tagName: resolvedTagName,
        title: taskTitle,
        description,
        notes: description,
        projectId: effectiveProjectId,
        projectName,
        sourceKind: dedup.effectiveSourceKind,
        sourceRef: dedup.normalizedSourceRef,
        sourceUrl,
        priority,
        agentTool,
        agentModel,
        agentEffort,
        autoCreateSession,
        allowEarlyStart,
        dependsOnEventIds,
        createWorktree,
        worktreeMode,
        baseBranch,
        launchMode: explicitStartAt !== null ? 'scheduled' : launchMode,
        bindingId: resolvedBinding?.id ?? null,
        preRunPrompt: effectivePreRunPrompt,
        executionSkill: effectiveExecutionSkill,
        deliveryMode: effectiveDeliveryMode,
        durationMin,
        ...(explicitStartAt !== null && explicitEndAt !== null
          ? { startAt: explicitStartAt, endAt: explicitEndAt }
          : {})
      })
    })

    ctx.createdCalendarEventIds?.push(created.event.eventId)
    const displayTitle = created.event.projectName
      ? `[${created.event.projectName}] ${created.event.title}`
      : created.event.title
    const agentBadge =
      created.automation.autoCreateSession && created.automation.agentTool
        ? t(' · 自动拉起 {0}', TOOL_LABELS[created.automation.agentTool])
        : ''
    ctx.calendarActions.push({
      kind: 'create',
      eventId: created.event.eventId,
      title: displayTitle,
      summary: `${t('新增「{0}」({1})', displayTitle, formatShortRange(created.event.startAt, created.event.endAt, created.event.allDay))}${agentBadge}`,
      ok: true
    })
    ctx.undoEntries.push({
      kind: 'delete_created',
      eventId: created.event.eventId,
      baseEventId: created.event.baseEventId,
      ...(createdTagId ? { createdTagId } : {})
    })
    notifyAutomationSaved(ctx)

    const effectiveTagId = created.tag?.id ?? created.automation.tagId ?? null
    const effectiveTagName = created.tag?.name ?? created.automation.tagName ?? null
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
        tagId: effectiveTagId,
        tagName: effectiveTagName,
        ...(tagSharedDir ? { tagSharedDir } : {}),
        calendarEventId: created.event.eventId,
        eventId: created.event.eventId,
        projectId: created.automation.projectId,
        startAt: formatLocalIso(created.event.startAt),
        endAt: formatLocalIso(created.event.endAt),
        title: created.event.title,
        sourceKind: created.automation.sourceKind,
        sourceRef: created.automation.sourceRef,
        priority: created.automation.priority,
        agentTool: created.automation.agentTool,
        agentModel: created.automation.agentModel ?? null,
        agentEffort: created.automation.agentEffort ?? null,
        autoCreateSession: Boolean(created.automation.autoCreateSession),
        allowEarlyStart: Boolean(created.automation.allowEarlyStart),
        dependsOnEventIds: created.automation.dependsOnEventIds ?? [],
        launchMode: created.automation.launchMode,
        createWorktree: created.automation.createWorktree,
        worktreeMode: created.automation.worktreeMode ?? 'isolated',
        baseBranch: created.automation.baseBranch,
        executionSkill: created.automation.executionSkill ?? null
      }
    }
  }

  if (name === 'control_automation_task') {
    const action = String(args.action ?? '').trim()
    const eventId = typeof args.eventId === 'string' && args.eventId.trim() ? args.eventId.trim() : ''
    const workTaskId =
      typeof args.workTaskId === 'string' && args.workTaskId.trim() ? args.workTaskId.trim() : ''

    if (action === 'pause_dispatch' || action === 'resume_dispatch') {
      const paused = action === 'pause_dispatch'
      cache.saveGithubAutomationConfig({ dispatchPaused: paused })
      if (!paused) ctx.calendarSessionScheduler?.requestTick(100)
      notifyAutomationSaved(ctx)
      return { ok: true, result: { action, dispatchPaused: paused } }
    }

    if (action === 'trigger_now' || action === 'retry') {
      if (!eventId) return { ok: false, result: { error: t('缺少目标任务 eventId') } }
      if (!ctx.calendarSessionScheduler) {
        return { ok: false, result: { error: t('调度器未初始化') } }
      }
      if (action === 'retry') {
        const auto = cache.getCalendarAutomation(eventId)
        if (auto?.runState === 'stopping') {
          return {
            ok: false,
            result: { error: t('该任务正在停止中，请等待停止确认后再操作') }
          }
        }
        if (auto && (auto.runState === 'completed' || auto.runState === 'dropped')) {
          return {
            ok: false,
            result: { error: t('该任务已关闭或 PR 已合并回收，不再复活旧会话') }
          }
        }
        if (auto && auto.status === 'created' && auto.createdSessionId) {
          if (isSubtaskClosed(auto)) {
            return {
              ok: false,
              result: { error: t('该任务已关闭或 PR 已合并回收，不再复活旧会话') }
            }
          }
          if (!ctx.workTaskService) {
            return { ok: false, result: { error: t('任务生命周期服务未初始化') } }
          }
          const retryRes = await ctx.workTaskService.attachToSubtask(
            eventId,
            t('用户手动触发重试，请先检查当前 Worktree 状态和上次错误后继续完成任务。')
          )
          if (retryRes.ok) {
            cache.updateCalendarAutomationRuntime(eventId, {
              retryCount: 0,
              lastError: null
            })
          }
          return { ok: retryRes.ok, result: retryRes }
        }
        if (auto && (auto.status === 'failed' || auto.status === 'missed')) {
          cache.updateCalendarAutomationRuntime(eventId, {
            status: 'queued',
            runState: 'queued',
            retryCount: 0,
            lastError: null,
            ...(auto.runState === 'cancelled' || auto.closedAt != null
              ? { closedAt: null, closedReason: null }
              : {})
          })
        }
      }
      const res = await ctx.calendarSessionScheduler.triggerNow(eventId, args.confirmInterrupted === true)
      return { ok: res.ok, result: res }
    }

    if (!ctx.workTaskService) {
      return { ok: false, result: { error: t('任务生命周期服务未初始化') } }
    }

    if (action === 'attach_followup') {
      if (!eventId) return { ok: false, result: { error: t('缺少目标任务 eventId') } }
      const prompt = String(args.prompt ?? '').trim()
      if (!prompt) return { ok: false, result: { error: t('请输入续聊内容') } }
      const res = await ctx.workTaskService.attachToSubtask(eventId, prompt)
      return { ok: res.ok, result: res }
    }

    if (action === 'close_subtask') {
      if (!eventId) return { ok: false, result: { error: t('缺少目标任务 eventId') } }
      const res = await ctx.workTaskService.completeSubtask({
        eventId,
        closedReason: typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'manual_accept',
        autoCleanIfClean: args.cleanWorktree !== false
      })
      return { ok: res.ok, result: res }
    }

    if (action === 'stop') {
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'stopped'
      if (eventId) {
        const res = await ctx.workTaskService.stopSubtask(eventId, reason)
        return { ok: res.ok, result: res }
      }
      if (workTaskId) {
        const res = await ctx.workTaskService.stopTagTasks(workTaskId, reason)
        return { ok: res.ok, result: res }
      }
      return { ok: false, result: { error: t('请提供要停止的 eventId 或 workTaskId') } }
    }

    if (action === 'close_task') {
      if (!workTaskId) return { ok: false, result: { error: t('缺少目标标签 workTaskId') } }
      const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'manual_close'
      const res = await ctx.workTaskService.stopTagTasks(workTaskId, reason)
      return { ok: res.ok, result: res }
    }

    return { ok: false, result: { error: `不支持的控制动作: ${action}` } }
  }

  if (name === 'publish_automation_task') {
    const action = String(args.action ?? '').trim()

    if (action === 'approve_outbox') {
      if (!ctx.outboxService) {
        return { ok: false, result: { error: t('外发回评服务未初始化') } }
      }
      const outboxId = typeof args.outboxId === 'string' ? args.outboxId.trim() : ''
      if (!outboxId) return { ok: false, result: { error: t('缺少 outboxId') } }
      const editedBody = typeof args.body === 'string' ? args.body : undefined
      const res = await ctx.outboxService.approveAndSend(outboxId, editedBody)
      return { ok: res.ok, result: res }
    }

    if (action === 'send_reply') {
      if (!ctx.outboxService) {
        return { ok: false, result: { error: t('外发回评服务未初始化') } }
      }
      const eventId = typeof args.eventId === 'string' ? args.eventId.trim() : ''
      const body = typeof args.body === 'string' ? args.body.trim() : ''
      if (!eventId || !body) {
        return { ok: false, result: { error: t('发送回评必须提供 eventId 与回复正文') } }
      }
      const auto = cache.getCalendarAutomation(eventId)
      if (!auto) return { ok: false, result: { error: t('未找到对应的任务记录') } }
      const binding = findSubtaskBinding(cache, auto)
      const refMatch = auto.sourceRef ? /([#!])(\d+)$/.exec(auto.sourceRef.trim()) : null
      const targetNumber = refMatch ? Number(refMatch[2]) : auto.prNumber ?? 0
      if (!binding || !targetNumber) {
        return { ok: false, result: { error: t('未找到关联的外部 Issue 或 PR 编号') } }
      }
      const asDraft = args.asDraft === true
      if (!asDraft) {
        const policy = evaluateOutboxSendPolicy(
          {
            provider: binding.provider ?? 'github',
            host: binding.host ?? null,
            repo: binding.repo
          },
          [binding]
        )
        if (!policy.allowed) {
          return {
            ok: false,
            result: {
              errorCode: 'POLICY_BLOCKED',
              error: policy.reason
            }
          }
        }
      }
      const targetKind =
        refMatch && refMatch[1] === '#' && !auto.sourceUrl?.includes('/pull/')
          ? 'issue_comment'
          : 'pr_comment'
      const item = ctx.outboxService.enqueueManualReply({
        provider: binding.provider ?? 'github',
        host: binding.host ?? null,
        repo: binding.repo,
        targetKind,
        targetNumber,
        calendarEventId: auto.eventId,
        body,
        asDraft
      })
      return { ok: true, result: { item } }
    }

    if (!ctx.taskDeliveryVerifier) {
      return { ok: false, result: { error: t('交付核验服务未初始化') } }
    }
    const eventId = typeof args.eventId === 'string' && args.eventId.trim() ? args.eventId.trim() : ''
    if (!eventId) return { ok: false, result: { error: t('缺少目标任务 eventId') } }

    if (action === 'inspect_git') {
      const snap = await ctx.taskDeliveryVerifier.inspectDelivery(eventId)
      if (!snap) return { ok: false, result: { error: t('未找到对应的任务记录') } }
      return { ok: true, result: snap }
    }
    if (
      action === 'commit_and_push' ||
      action === 'create_pr' ||
      action === 'verify_delivery'
    ) {
      const res = await ctx.taskDeliveryVerifier.executePublishAction({
        eventId,
        action,
        commitMessage: typeof args.commitMessage === 'string' ? args.commitMessage : undefined,
        prTitle: typeof args.prTitle === 'string' ? args.prTitle : undefined,
        prBody: typeof args.prBody === 'string' ? args.prBody : undefined
      })
      return { ok: res.ok, result: res }
    }
    return { ok: false, result: { error: t('不支持的交付操作') } }
  }

  return { ok: false, result: { error: `未知自动化控制工具: ${name}` } }
}
