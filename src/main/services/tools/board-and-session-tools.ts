import type {
  DashboardRange,
  DashboardSnapshot,
  RepositoryProvider,
  ReviewRange,
  SessionStatus,
  ToolType
} from '../../../shared/types'
import { t } from '../../../shared/i18n'
import { SESSION_STATUS_LABELS, UNAVAILABLE_SESSION_LABEL } from '../../../shared/session-status'
import { computeActiveMsInWindow } from '../../../shared/active-time'
import { computeReviewWindow } from '../llm-service'
import type { OpenAiToolDefinition } from '../openai-client'
import { getRepoWorkItem, listRepoWorkItems } from '../repo-work-items'
import { summarizeDashboardBottlenecks } from '../review-facts-service'
import { redactSecrets } from '../secret-redaction'
import {
  clipText,
  formatLocalIso,
  parseTimestampArg,
  type ToolExecutionContext
} from './tool-context'

export const BOARD_AND_SESSION_TOOL_DEFINITIONS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_tasks',
      description:
        '查询甘特图中的任务、会话标识、状态、计划和进度摘要。默认取当前看板范围。',
      parameters: {
        type: 'object',
        properties: {
          startAt: {
            type: 'string',
            description: 'ISO8601 起点'
          },
          endAt: {
            type: 'string',
            description: 'ISO8601 终点'
          },
          status: {
            type: 'string',
            enum: ['answering', 'questioning', 'answered', 'completed', 'cancelled', 'error', 'unlinked'],
            description: '可选，按状态筛选'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_session_turns',
      description:
        '根据 list_tasks 或 search_sessions 的 tool、sessionId 读取近期问答和总结。',
      parameters: {
        type: 'object',
        properties: {
          tool: {
            type: 'string',
            enum: ['codex', 'antigravity', 'agy', 'opencode', 'claude-code', 'deepseek-harness'],
            description: '智能体工具类型'
          },
          sessionId: {
            type: 'string',
            description: '会话 ID'
          },
          limit: {
            type: 'number',
            description: '返回最近多少轮对话，默认 15，最大 30'
          }
        },
        required: ['tool', 'sessionId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_sessions',
      description: '搜索本机智能体会话，返回 tool、sessionId 和标题。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '搜索关键词（可为空字符串以列出最近会话）'
          },
          tool: {
            type: 'string',
            enum: ['codex', 'antigravity', 'agy', 'opencode', 'claude-code', 'deepseek-harness'],
            description: '可选，限定智能体工具'
          }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_chat_history',
      description:
        '跨天检索主会话历史。先用 query 搜索，需要核对上下文时再传命中记录的 seq。历史仅作参考。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '检索关键词（支持 1-2 字中文短词或完整短语）'
          },
          turnOfSeq: {
            type: 'integer',
            description: '传入搜索命中的 seq，仅查看该次问答，按时间顺序返回较长摘录'
          },
          limit: {
            type: 'number',
            description: '最大返回条数，默认 10，最大 25'
          },
          includeTools: {
            type: 'boolean',
            description: '是否同时检索历史工具输出，默认 false'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_dashboard_metrics',
      description:
        '查询交付、流效率、阻塞与返工瓶颈、并行度、用量与预估花费，以及最近持久化复盘摘要，支持按标签/项目筛选。',
      parameters: {
        type: 'object',
        properties: {
          range: {
            type: 'string',
            enum: ['yesterday', 'today', 'week', 'month'],
            description: '统计时间窗，默认 week；传 yesterday 可查完整昨日指标'
          },
          taskGroupName: {
            type: 'string',
            description: '可选，按指定任务（项目）名聚焦筛选'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'list_repo_work_items',
      description:
        '只读拉取已登记 GitHub / GitLab 仓库中的 Issue 与 PR/MR 列表，并自动标注 CalCode 本地排期与执行状态。仅限白名单仓库。',
      parameters: {
        type: 'object',
        properties: {
          repo: {
            type: 'string',
            description: '可选，按仓库名、项目名或完整路径在白名单内筛选；留空查询全部已登记仓库'
          },
          kind: {
            type: 'string',
            enum: ['all', 'issue', 'pr'],
            description: '筛选类型（all / issue / pr，GitLab 下 pr 对应 MR），默认 all'
          },
          state: {
            type: 'string',
            enum: ['open', 'closed', 'all'],
            description: '状态筛选，默认 open'
          },
          labels: {
            type: 'array',
            items: { type: 'string' },
            description: '可选，按标签筛选'
          },
          assignee: {
            type: 'string',
            description: '可选，按经办人筛选，支持 @me 自动解析当前登录账号'
          },
          query: {
            type: 'string',
            description: '可选，按标题或编号过滤'
          },
          limit: {
            type: 'number',
            description: '返回上限，默认 20，最大 50'
          }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_repo_work_item',
      description:
        '只读读取已登记仓库中单条 Issue 或 PR/MR 的脱敏正文详情、分支信息与最近 10 条非系统评论（过滤 CalCode 回评标记）。',
      parameters: {
        type: 'object',
        properties: {
          provider: {
            type: 'string',
            enum: ['github', 'gitlab'],
            description: '代码托管平台'
          },
          host: {
            type: 'string',
            description: '可选，GitLab 实例主机名（可带端口）'
          },
          repo: {
            type: 'string',
            description: '仓库路径（owner/repo 或 group/project）'
          },
          kind: {
            type: 'string',
            enum: ['issue', 'pr'],
            description: '条目类型（issue 或 pr/MR）'
          },
          number: {
            type: 'number',
            description: 'Issue / PR / MR 编号'
          }
        },
        required: ['provider', 'repo', 'kind', 'number']
      }
    }
  }
]

export function formatBoardAndSessionToolLabel(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'list_tasks': {
      if (!args.status) return t('读取看板任务列表')
      const status = String(args.status)
      const label = Object.hasOwn(SESSION_STATUS_LABELS, status) ? t(SESSION_STATUS_LABELS[status as SessionStatus]) : status
      return t('查询「{0}」任务', label)
    }
    case 'get_session_turns':
      return t('读取会话对话 ({0})', args.tool ?? '')
    case 'search_sessions':
      return args.query ? t('搜索会话「{0}」', clipText(String(args.query), 18)) : t('搜索历史会话')
    case 'search_chat_history':
      return args.query ? t('召回历史对话「{0}」', clipText(String(args.query), 16)) : t('查询主会话历史')
    case 'get_dashboard_metrics': {
      const range =
        args.range === 'yesterday'
          ? t('昨天')
          : args.range === 'today'
            ? t('今日')
            : args.range === 'month'
              ? t('本月')
              : t('本周')
      return t('读取效能看板指标 ({0})', range)
    }
    case 'list_repo_work_items':
      return args.repo
        ? t('拉取仓库工单「{0}」', clipText(String(args.repo), 20))
        : t('拉取仓库 Issue/PR 列表')
    case 'get_repo_work_item': {
      const repoLabel = clipText(String(args.repo ?? ''), 24)
      const num = Number(args.number) || 0
      return args.provider === 'gitlab' && args.kind === 'pr'
        ? t('读取工单详情 {0}!{1}', repoLabel, num)
        : t('读取工单详情 {0}#{1}', repoLabel, num)
    }
    default:
      return t('调用 {0}', name)
  }
}

export async function executeBoardAndSessionTool(
  name: string,
  rawArgs: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; result: unknown }> {
  if (name === 'list_tasks') {
    const startAt = parseTimestampArg(rawArgs.startAt) ?? ctx.defaultWindowStart
    const endAt = parseTimestampArg(rawArgs.endAt) ?? ctx.defaultWindowEnd
    const statusFilter = typeof rawArgs.status === 'string' ? rawArgs.status : null

    const snapshot = await ctx.getBoard(startAt, endAt)
    for (const row of snapshot.rows) {
      ctx.seenRows.set(row.rowId, row)
    }
    const rows = statusFilter
      ? snapshot.rows.filter((r) => r.status === statusFilter)
      : snapshot.rows

    return {
      ok: true,
      result: {
        total: rows.length,
        tasks: rows.slice(0, 80).map((r) => {
          const lastTurn = r.turns.at(-1)
          const lastActivityMs =
            r.endedAt ?? lastTurn?.assistantReplyAt ?? lastTurn?.userSentAt ?? r.startedAt ?? null
          const aiActiveMs = computeActiveMsInWindow(r.turns, startAt, endAt, ctx.nowMs, {
            lastActivityAt: lastActivityMs
          })
          const needsHumanAction =
            r.status === 'questioning' || r.status === 'error' || r.status === 'answered'
          const waitingForHumanMinutes =
            needsHumanAction && lastActivityMs !== null
              ? Math.max(0, Math.round((ctx.nowMs - lastActivityMs) / 60_000))
              : null

          return {
            rowId: r.rowId,
            projectName: r.projectName,
            taskTitle: r.taskTitle,
            priority: r.priority ?? 'P1',
            tool: r.tool,
            sessionId: r.sessionId,
            status: r.status,
            statusLabel: r.bindingSource === 'unavailable' ? UNAVAILABLE_SESSION_LABEL : SESSION_STATUS_LABELS[r.status],
            needsHumanAction,
            turnCount: r.turns.length,
            startedAt: r.startedAt ? formatLocalIso(r.startedAt) : null,
            lastActivityAt: lastActivityMs ? formatLocalIso(lastActivityMs) : null,
            completedAt:
              r.status === 'completed' && r.endedAt ? formatLocalIso(r.endedAt) : null,
            aiActiveMinutes: Math.round(aiActiveMs / 60_000),
            waitingForHumanMinutes,
            plannedBlocks: r.plannedBlocks.map((b) => ({
              startAt: formatLocalIso(b.startAt),
              endAt: formatLocalIso(b.endAt),
              durationMinutes: Math.max(0, Math.round((b.endAt - b.startAt) / 60_000))
            })),
            summary: r.summary
              ? {
                  goal: r.summary.goal,
                  progress: r.summary.progress,
                  pendingOrQuestion: r.summary.pendingOrQuestion
                }
              : null,
            lastTurn: lastTurn
              ? {
                  sentAt: formatLocalIso(lastTurn.userSentAt),
                  user: clipText(lastTurn.userPreview || lastTurn.userText, 160),
                  assistant: clipText(lastTurn.assistantText || lastTurn.assistantPreview, 200)
                }
              : null
          }
        })
      }
    }
  }

  if (name === 'get_session_turns') {
    const tool = rawArgs.tool as ToolType
    const sessionId = String(rawArgs.sessionId ?? '').trim()
    if (!tool || !sessionId) {
      return { ok: false, result: { error: '缺少 tool 或 sessionId' } }
    }
    const limit = Math.max(1, Math.min(30, Number(rawArgs.limit) || 15))
    const detail = await ctx.getSessionDetail(tool, sessionId)
    if (!detail.state) {
      return { ok: false, result: { error: `未找到会话 ${tool}:${sessionId}` } }
    }
    const allTurns = detail.state.turns
    const recent = allTurns.slice(-limit)
    const startIndex = Math.max(1, allTurns.length - recent.length + 1)

    return {
      ok: true,
      result: {
        tool: detail.state.tool,
        sessionId: detail.state.sessionId,
        title: detail.state.title,
        status: detail.state.status,
        statusLabel: SESSION_STATUS_LABELS[detail.state.status],
        totalTurns: allTurns.length,
        summary: detail.summary
          ? {
              goal: detail.summary.goal,
              progress: detail.summary.progress,
              pendingOrQuestion: detail.summary.pendingOrQuestion
            }
          : null,
        turns: recent.map((turn, i) => ({
          turnNo: startIndex + i,
          sentAt: formatLocalIso(turn.userSentAt),
          repliedAt: turn.assistantReplyAt ? formatLocalIso(turn.assistantReplyAt) : null,
          isQuestioningBack: turn.isQuestioningBack,
          user: clipText(turn.userText || turn.userPreview, 600),
          assistant: clipText(turn.assistantText || turn.assistantPreview, 800)
        }))
      }
    }
  }

  if (name === 'search_sessions') {
    const query = String(rawArgs.query ?? '')
    const tool = typeof rawArgs.tool === 'string' ? (rawArgs.tool as ToolType) : undefined
    const items = await ctx.searchSessions(query, tool)
    return {
      ok: true,
      result: {
        total: items.length,
        sessions: items.slice(0, 40).map((s) => ({
          tool: s.tool,
          sessionId: s.sessionId,
          title: s.title,
          archived: Boolean(s.archived),
          updatedAt: formatLocalIso(s.updatedAt)
        }))
      }
    }
  }

  if (name === 'search_chat_history') {
    const query = String(rawArgs.query ?? '').trim()
    const turnOfSeq = rawArgs.turnOfSeq === undefined ? undefined : Number(rawArgs.turnOfSeq)
    if (turnOfSeq !== undefined && (!Number.isSafeInteger(turnOfSeq) || turnOfSeq <= 0)) {
      return { ok: false, result: { error: '请提供搜索结果中的有效 seq' } }
    }
    if (!query && turnOfSeq === undefined) {
      return { ok: false, result: { error: '请提供检索关键词或要展开的 turnOfSeq' } }
    }
    const hits = ctx.cache.searchChatTranscript(query, {
      turnOfSeq,
      limit: Math.min(25, Number(rawArgs.limit) || 10),
      includeTools: rawArgs.includeTools === true
    })
    return {
      ok: true,
      result: {
        query,
        total: hits.length,
        hits: hits.map((h) => ({
          seq: h.seq,
          dayBucket: h.dayBucket,
          role: h.role,
          toolName: h.toolName,
          createdAt: formatLocalIso(h.createdAt),
          snippet: redactSecrets(h.snippet)
        }))
      }
    }
  }

  if (name === 'get_dashboard_metrics') {
    if (!ctx.getDashboardSnapshot) {
      return { ok: false, result: { error: '当前环境未挂载效能看板统计服务' } }
    }
    const rawRange = String(rawArgs.range ?? 'week')
    const taskGroupName =
      typeof rawArgs.taskGroupName === 'string' && rawArgs.taskGroupName.trim()
        ? rawArgs.taskGroupName.trim()
        : null
    let snap: DashboardSnapshot
    if (rawRange === 'yesterday') {
      const { startAt, endAt } = computeReviewWindow('yesterday', ctx.nowMs)
      snap = await ctx.getDashboardSnapshot({
        range: 'custom',
        customStartAt: startAt,
        customEndAt: endAt,
        taskGroupName,
        now: ctx.nowMs
      })
    } else {
      const range: DashboardRange =
        rawRange === 'today' || rawRange === 'month' ? rawRange : 'week'
      snap = await ctx.getDashboardSnapshot({
        range,
        taskGroupName,
        now: ctx.nowMs
      })
    }
    const formatKpi = (k: DashboardSnapshot['taskKpis'][number]) => ({
      title: k.title,
      value: `${k.bigVal}${k.unit ?? ''}`,
      passed: k.passed,
      delta: k.deltaText,
      detail: k.sub
    })
    const scopedTasks =
      taskGroupName !== null
        ? snap.tasks.filter((task) => task.name === taskGroupName)
        : snap.tasks
    const flowTotalMs = snap.flow.aiMs + snap.flow.waitMs + snap.flow.askMs
    const bottlenecks = summarizeDashboardBottlenecks(snap)
    const reviewRange: ReviewRange =
      rawRange === 'yesterday' ? 'yesterday' : rawRange === 'today' ? 'today' : 'week'
    const latestReview = ctx.cache.getLatestReviewReport(reviewRange)
    return {
      ok: true,
      result: {
        range: rawRange === 'yesterday' ? 'yesterday' : snap.range,
        rangeLabel: snap.rangeLabel,
        flow: {
          aiMs: snap.flow.aiMs,
          waitMs: snap.flow.waitMs,
          askMs: snap.flow.askMs,
          flowEfficiencyPct: flowTotalMs > 0 ? snap.flow.flowEfficiencyPct : null,
          peakAgentConcurrency: snap.flow.peakAgentConcurrency,
          lowTurnPassRatePct: snap.flow.lowTurnPassRatePct
        },
        bottlenecks,
        latestReview: latestReview
          ? {
              dayKey: latestReview.dayKey,
              generatedAt: latestReview.generatedAt,
              facts: latestReview.facts ?? null
            }
          : null,
        taskKpis: snap.taskKpis.map(formatKpi),
        subtaskKpis: snap.subtaskKpis.map(formatKpi),
        tokenKpis: snap.tokenKpis.map(formatKpi),
        topTasks: scopedTasks.slice(0, 10).map((task) => ({
          name: task.name,
          health: task.health,
          status: task.status,
          onTime: task.onTime,
          subtasks: `${task.doneSubtasks}/${task.totalSubtasks}`,
          totalTokens: task.totalTokens,
          costUsd: Number(task.estimatedCostUsd.toFixed(2)),
          risks: task.risks
        })),
        agents: snap.agents.map((a) => ({
          label: a.label,
          sessions: a.sessions,
          completedRatePct: a.completedRate,
          askRatePct: a.askRate,
          totalTokens: a.totalTokens,
          costUsd: Number(a.estimatedCostUsd.toFixed(2)),
          profile: a.profile
        }))
      }
    }
  }

  if (name === 'list_repo_work_items') {
    const config = ctx.cache.getGithubAutomationConfig()
    const res = await listRepoWorkItems(
      {
        cache: ctx.cache,
        ghCliPath: config.ghCliPath,
        glabCliPath: config.glabCliPath,
        ghExecFn: ctx.ghExecFn,
        glabExecFn: ctx.glabExecFn,
        resolveRemoteSource: ctx.resolveRemoteSource,
        nowMs: ctx.nowMs
      },
      {
        repo: typeof rawArgs.repo === 'string' ? rawArgs.repo : undefined,
        kind: rawArgs.kind === 'issue' || rawArgs.kind === 'pr' ? rawArgs.kind : 'all',
        state: rawArgs.state === 'closed' || rawArgs.state === 'all' ? rawArgs.state : 'open',
        labels: Array.isArray(rawArgs.labels)
          ? rawArgs.labels.filter((l): l is string => typeof l === 'string')
          : undefined,
        assignee: typeof rawArgs.assignee === 'string' ? rawArgs.assignee : undefined,
        query: typeof rawArgs.query === 'string' ? rawArgs.query : undefined,
        limit: typeof rawArgs.limit === 'number' ? rawArgs.limit : undefined
      }
    )
    return { ok: res.ok, result: res }
  }

  if (name === 'get_repo_work_item') {
    const config = ctx.cache.getGithubAutomationConfig()
    const res = await getRepoWorkItem(
      {
        cache: ctx.cache,
        ghCliPath: config.ghCliPath,
        glabCliPath: config.glabCliPath,
        ghExecFn: ctx.ghExecFn,
        glabExecFn: ctx.glabExecFn,
        resolveRemoteSource: ctx.resolveRemoteSource,
        nowMs: ctx.nowMs
      },
      {
        provider: rawArgs.provider as RepositoryProvider,
        host: typeof rawArgs.host === 'string' ? rawArgs.host : null,
        repo: String(rawArgs.repo ?? ''),
        kind: rawArgs.kind as 'issue' | 'pr',
        number: Number(rawArgs.number)
      }
    )
    return { ok: res.ok, result: res }
  }

  return { ok: false, result: { error: `未知看板/会话工具: ${name}` } }
}
