import { AGENT_DEFAULT_MODEL_ID, parseAgentProviderId } from '../../shared/agents'
import { reviewTotals } from '../../shared/review-totals'
import { redactSecrets } from './secret-redaction'
import { t } from '../../shared/i18n'
import type { AppCacheDb } from '../db/app-cache'
import { formatReviewAnchorDayKey } from '../db/review-report-repository'
import type { SettingsStore } from './settings-store'
import { callCliChatCompletion } from './cli-chat-transport'
import { callChatCompletion, extractChoiceText, parseJsonFromModel, type OpenAiChatMessage } from './openai-client'
import type { ReviewFactsBundle, ReviewTaskFact } from './review-facts-service'
import { computeActiveMsInWindow } from './turn-analyzer'
import type {
  CachedSummary,
  ReviewRange,
  ReviewReport,
  ReviewReportItem,
  SessionRuntimeState,
  SessionStatus,
  SessionTurn
} from '../../shared/types'

const MAX_TRANSCRIPT_CHARS = 18_000
const MAX_REVIEW_PROMPT_CHARS = 18_000
const LLM_REQUEST_TIMEOUT_MS = 60_000
const CLI_REVIEW_TIMEOUT_MS = 120_000
const VALID_STATUS_HINTS = new Set<SessionStatus>([
  'answering',
  'questioning',
  'answered',
  'cancelled',
  'error',
  'unlinked'
])

function requireLlmCredentials(settings: SettingsStore) {
  const creds = settings.resolveLlmCredentials()
  if (!creds) {
    throw new Error(t('API Key 未配置，请先在「设置 → AI 提供商账户」中配置'))
  }
  return creds
}

function formatTurnBlock(turn: SessionTurn): string {
  const userPart = turn.userText.trim() || turn.userPreview.trim() || '(empty)'
  const assistantPart =
    turn.assistantText.trim() || turn.assistantPreview.trim() || '(no reply yet)'
  return `[Turn ${turn.turnIndex + 1}]\nUser: ${userPart}\nAssistant: ${assistantPart}`
}

function sliceTextToBudget(text: string, budget: number): string {
  if (budget <= 0) return ''
  text = redactSecrets(text)
  if (text.length <= budget) return text
  if (budget <= 12) return text.slice(0, budget)
  return `${text.slice(0, budget - 11)}\n...(已截断)`
}

/**
 * Formats session turns into a transcript capped at `maxChars`, always preserving
 * the initial turn (task goal) and as many of the most recent turns as fit.
 */
function buildCondensedTranscript(
  turns: SessionTurn[],
  title: string,
  maxChars = MAX_TRANSCRIPT_CHARS
): string {
  if (turns.length === 0) {
    return sliceTextToBudget(`Session Title: ${title}\n(暂无对话轮次记录)`, maxChars)
  }

  const blocks = turns.map(formatTurnBlock)
  const fullText = blocks.join('\n\n')
  if (fullText.length <= maxChars) {
    return fullText
  }

  const firstBlock = blocks[0]
  if (blocks.length === 1) {
    return sliceTextToBudget(firstBlock, maxChars)
  }

  const lastBlock = blocks[blocks.length - 1]
  const minMarker = `\n\n[... 中间省略 ${blocks.length - 2} 轮对话 ...]\n\n`
  const minBudget = firstBlock.length + minMarker.length + lastBlock.length

  // If even first + last exceed budget, allocate roughly 35% to first turn and 65% to latest turn
  if (minBudget > maxChars) {
    const remainingForTurns = Math.max(0, maxChars - minMarker.length)
    const firstBudget = Math.floor(remainingForTurns * 0.35)
    const lastBudget = remainingForTurns - firstBudget
    return `${sliceTextToBudget(firstBlock, firstBudget)}${minMarker}${sliceTextToBudget(lastBlock, lastBudget)}`
  }

  // Keep first turn, then greedily prepend recent turns from the tail while budget allows
  const tailBlocks: string[] = [lastBlock]
  let tailLength = lastBlock.length

  for (let i = blocks.length - 2; i >= 1; i -= 1) {
    const candidate = blocks[i]
    const omittedCount = i - 1
    const marker =
      omittedCount > 0 ? `\n\n[... 中间省略 ${omittedCount} 轮对话 ...]\n\n` : '\n\n'
    const projectedLength =
      firstBlock.length + marker.length + candidate.length + 2 + tailLength
    if (projectedLength > maxChars) {
      break
    }
    tailBlocks.unshift(candidate)
    tailLength += 2 + candidate.length
  }

  const omittedCount = blocks.length - 1 - tailBlocks.length
  const separator =
    omittedCount > 0 ? `\n\n[... 中间省略 ${omittedCount} 轮对话 ...]\n\n` : '\n\n'
  return `${firstBlock}${separator}${tailBlocks.join('\n\n')}`
}

async function callChatCompletions(params: {
  baseUrl: string
  model: string
  apiKey: string
  messages: OpenAiChatMessage[]
  sessionId?: string
  fetchFn?: typeof fetch
}): Promise<string> {
  const payload = await callChatCompletion({
    baseUrl: params.baseUrl,
    model: params.model,
    apiKey: params.apiKey,
    messages: params.messages,
    temperature: 0.2,
    sessionId: params.sessionId,
    timeoutMs: LLM_REQUEST_TIMEOUT_MS,
    fetchFn: params.fetchFn
  })
  const content = extractChoiceText(payload)
  if (!content) throw new Error(t('LLM 返回内容为空'))
  return content
}

function parseSummaryPayload(
  rawContent: string,
  fallbackTitle: string
): {
  goal: string
  progress: string
  pendingOrQuestion: string
  statusHint?: SessionStatus
} {
  const record = parseJsonFromModel(rawContent)
  if (!record) {
    throw new Error(t('LLM 返回的会话总结不是有效的 JSON 对象'))
  }

  const goal =
    typeof record.goal === 'string' && record.goal.trim()
      ? record.goal.trim()
      : fallbackTitle || t('未提取到明确目标')
  const progress =
    typeof record.progress === 'string' && record.progress.trim()
      ? record.progress.trim()
      : t('暂无进展说明')
  const pendingOrQuestion =
    typeof record.pendingOrQuestion === 'string' && record.pendingOrQuestion.trim()
      ? record.pendingOrQuestion.trim()
      : t('无')

  const rawHint = typeof record.statusHint === 'string' ? record.statusHint.trim() : ''
  const statusHint = VALID_STATUS_HINTS.has(rawHint as SessionStatus)
    ? (rawHint as SessionStatus)
    : undefined

  return {
    goal,
    progress,
    pendingOrQuestion,
    ...(statusHint ? { statusHint } : {})
  }
}

// The weekly report covers today and six previous local calendar dates, including DST changes.
export function computeReviewWindow(range: ReviewRange, now: number) {
  const start = new Date(now)
  if (range === 'yesterday') {
    start.setDate(start.getDate() - 1)
    const startAt = start.setHours(0, 0, 0, 0)
    const endAt = new Date(startAt).setHours(23, 59, 59, 999)
    return { startAt, endAt }
  }
  if (range === 'week') start.setDate(start.getDate() - 6)
  return { startAt: start.setHours(0, 0, 0, 0), endAt: now }
}

function formatDuration(ms: number): string {
  if (ms === 0) return '0m'
  const totalMinutes = Math.round(ms / 60_000)
  if (totalMinutes < 1) return '<1m'
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours === 0) return `${minutes}m`
  if (minutes === 0) return `${hours}h`
  return `${hours}h ${minutes}m`
}

/**
 * Generates or retrieves a cached structured summary for a single AI session.
 * Cache entries are reused when `lastMessageTs` is unchanged unless `force` is true.
 */
export async function generateSessionSummary(
  state: SessionRuntimeState,
  opts: {
    force?: boolean
    settings: SettingsStore
    cache: AppCacheDb
    fetchFn?: typeof fetch
  }
): Promise<CachedSummary> {
  if (!opts.force) {
    const cached = opts.cache.getCachedSummary(state.tool, state.sessionId, state.lastMessageTs)
    if (cached) {
      // Only an explicit completion record can mark a task complete, including for older caches.
      return cached.statusHint === 'completed' ? { ...cached, statusHint: undefined } : cached
    }
  }

  const creds = requireLlmCredentials(opts.settings)
  const appSettings = opts.settings.getSettings()
  const transcript = buildCondensedTranscript(state.turns, state.title, MAX_TRANSCRIPT_CHARS)

  const systemParts = [
    '你是一个研发工作流助手，负责把 AI 编码会话记录提炼为清晰的结构化总结。',
    t('默认用中文撰写正文。如用户在附加提示词中明确指定语言，请遵从其要求。'),
    '请严格输出一个 JSON 对象，不要包含额外解释文本，包含以下字段：',
    '- goal: string（任务目标：该会话要解决的核心需求与目标）',
    '- progress: string（执行上下文总结：已完成的关键改动、技术决策、涉及模块与当前上下文状态）',
    '- pendingOrQuestion: string（推荐下一步：接下来建议执行的具体步骤、待确认问题或阻塞项）',
    '- statusHint: string（可选，仅允许 "answering" | "questioning" | "answered" | "cancelled" | "error" | "unlinked"）'
  ]
  if (appSettings.customPrompt.trim()) {
    systemParts.push(`用户附加提示词：${appSettings.customPrompt.trim()}`)
  }

  const userContent = [
    `工具: ${state.tool}`,
    `会话标题: ${state.title}`,
    `当前状态: ${state.status}`,
    '',
    '对话记录:',
    transcript
  ].join('\n')

  const rawReply = await callChatCompletions({
    baseUrl: creds.baseUrl,
    model: creds.model,
    apiKey: creds.apiKey,
    sessionId: `calcode-summary-${state.tool}-${state.sessionId}`,
    messages: [
      { role: 'system', content: systemParts.join('\n') },
      { role: 'user', content: userContent }
    ],
    fetchFn: opts.fetchFn
  })

  const parsed = parseSummaryPayload(rawReply, state.title)
  const summary: CachedSummary = {
    tool: state.tool,
    sessionId: state.sessionId,
    lastMessageTs: state.lastMessageTs,
    goal: parsed.goal,
    progress: parsed.progress,
    pendingOrQuestion: parsed.pendingOrQuestion,
    ...(parsed.statusHint ? { statusHint: parsed.statusHint } : {}),
    generatedAt: Date.now()
  }

  opts.cache.saveCachedSummary(summary)
  return summary
}

function formatTaskDiagnosticLine(task: ReviewTaskFact): string {
  const details: string[] = [
    `状态=${task.status}`,
    ...(task.tagName ? [`标签=${task.tagName}`] : []),
    ...(task.projectName ? [`项目=${task.projectName}`] : []),
    ...(task.plannedMs > 0 ? [`计划=${formatDuration(task.plannedMs)}`] : []),
    ...(task.aiMs > 0 ? [`AI活跃=${formatDuration(task.aiMs)}`] : []),
    ...(task.waitMs > 0 ? [`人工等待=${formatDuration(task.waitMs)}`] : []),
    ...(task.askMs > 0 ? [`反问阻塞=${formatDuration(task.askMs)}`] : []),
    ...(task.turns > 0 ? [`轮次=${task.turns}`] : []),
    ...(task.overdueMs > 0 ? [`超期=${formatDuration(task.overdueMs)}`] : []),
    ...(task.retryCount > 0 ? [`重试=${task.retryCount}`] : []),
    ...(task.ciFixCount > 0 ? [`CI自愈=${task.ciFixCount}`] : []),
    ...(task.dependencyReason ? [`依赖=${task.dependencyReason}`] : []),
    ...(task.lastError ? [`报错=${task.lastError.slice(0, 120)}`] : [])
  ]
  return `- ${task.title}（${details.join(' | ')}）`
}

function buildDiagnosticFactsSection(bundle: ReviewFactsBundle): string {
  const { facts, bottlenecks, unstartedOrBlocked } = bundle
  const flowEffLabel =
    facts.flowEfficiencyPct !== null ? `${facts.flowEfficiencyPct}%` : '—'
  const lines: string[] = [
    '统一诊断事实摘要（基于 AnalyticsService，已排除已取消任务）：',
    `- 有效任务总数: ${facts.totalTasks}（已完成: ${facts.completedCount} | 待验收 answered: ${facts.reviewPendingCount} | 阻塞 error/questioning: ${facts.blockerCount} | 执行中 answering: ${facts.answeringCount} | 未启动 unlinked: ${facts.unstartedCount} | 前置依赖未解锁: ${facts.dependencyBlockedCount}）`,
    `- 已排除已取消任务: ${facts.cancelledExcluded}`,
    `- 效率与返工: 流效率: ${flowEffLabel}（AI 活跃 ${formatDuration(facts.aiMs)} / 人工等待 ${formatDuration(facts.waitMs)} / 反问阻塞 ${formatDuration(facts.askMs)}）| 峰值并行: ${facts.peakAgentConcurrency} | 超期未完成: ${facts.overdueOpenCount} | 高轮返工: ${facts.highTurnReworkCount}`,
    `- 资源消耗: Tokens ${facts.totalTokens} | 预估花费 $${facts.estimatedCostUsd.toFixed(2)}`
  ]

  if (bottlenecks.length > 0) {
    lines.push('', '重点瓶颈与返工任务：')
    for (const item of bottlenecks.slice(0, 10)) {
      lines.push(formatTaskDiagnosticLine(item))
    }
  }

  if (unstartedOrBlocked.length > 0) {
    lines.push('', '已排期但未启动 / 前置依赖卡点任务：')
    for (const item of unstartedOrBlocked.slice(0, 10)) {
      lines.push(formatTaskDiagnosticLine(item))
    }
  }

  return lines.join('\n')
}

async function completeReviewWithActiveProvider(params: {
  settings: SettingsStore
  range: ReviewRange
  startAt: number
  messages: OpenAiChatMessage[]
  fetchFn?: typeof fetch
  cliCompletionFn?: typeof callCliChatCompletion
}): Promise<string> {
  const appSettings = params.settings.getSettings()
  const cliTool = parseAgentProviderId(appSettings.activeLlmProviderId)
  if (cliTool) {
    const rawModel = appSettings.activeLlmModel?.trim() || ''
    const model = rawModel && rawModel !== AGENT_DEFAULT_MODEL_ID ? rawModel : undefined
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), CLI_REVIEW_TIMEOUT_MS)
    try {
      const payload = await (params.cliCompletionFn ?? callCliChatCompletion)({
        tool: cliTool,
        model,
        effort: appSettings.activeLlmEffort ?? undefined,
        settingsStore: params.settings,
        messages: params.messages,
        tools: [],
        toolChoice: 'none',
        round: 1,
        signal: controller.signal,
        timeoutMs: CLI_REVIEW_TIMEOUT_MS
      })
      const content = extractChoiceText(payload)
      if (!content) throw new Error(t('LLM 返回内容为空'))
      return content
    } finally {
      clearTimeout(timer)
    }
  }

  const creds = requireLlmCredentials(params.settings)
  return callChatCompletions({
    baseUrl: creds.baseUrl,
    model: creds.model,
    apiKey: creds.apiKey,
    sessionId: `calcode-review-${params.range}-${params.startAt}`,
    messages: params.messages,
    fetchFn: params.fetchFn
  })
}

export interface PreviousReviewContext {
  dayKey: string
  recommendations: string
}

/**
 * Generates a daily or weekly Markdown review report in a single LLM request,
 * reusing cached session summaries where available and falling back to condensed turn excerpts.
 * Supports both OpenAI-compatible HTTP providers and local CLI agents.
 */
export async function generateReviewReport(input: {
  range: ReviewRange
  now: number
  rows: Array<{
    taskKey: string
    projectName: string
    taskTitle: string
    state: SessionRuntimeState
  }>
  factsBundle?: ReviewFactsBundle
  previousReviewContext?: PreviousReviewContext | null
  settings: SettingsStore
  cache: AppCacheDb
  fetchFn?: typeof fetch
  cliCompletionFn?: typeof callCliChatCompletion
}): Promise<ReviewReport> {
  const { startAt, endAt } = computeReviewWindow(input.range, input.now)
  const appSettings = input.settings.getSettings()
  const cancelledTaskKeys = input.factsBundle?.cancelledTaskKeys
  const filteredRows = cancelledTaskKeys
    ? input.rows.filter((row) => !cancelledTaskKeys.has(row.taskKey))
    : input.rows

  const resolvedRows = filteredRows.map((row) => {
    const activeMs = computeActiveMsInWindow(row.state.turns, startAt, endAt, input.now)
    // A task on today's calendar may be linked to months of unrelated conversation.
    // Filter each side independently for questions and replies straddling midnight.
    const { state } = row
    const inRange = (ts: number | null) => ts !== null && ts >= startAt && ts <= endAt
    let wholeSession = inRange(state.startedAt) && inRange(state.lastMessageTs) && state.turns.length > 0
    const turns = state.turns.flatMap(turn => {
      const user = inRange(turn.userSentAt)
      const reply = inRange(turn.assistantReplyAt)
      if (user && reply) return [turn]
      wholeSession = false
      if (!user && !reply) return []
      return [{
        ...turn,
        ...(!user && { userText: '', userPreview: '' }),
        ...(!reply && { assistantText: '', assistantPreview: '' })
      }]
    })
    const cached = wholeSession
      ? input.cache.getCachedSummary(state.tool, state.sessionId, state.lastMessageTs)
      : null
    const source: ReviewReportItem['source'] = cached ? 'cached_summary' : 'raw_excerpt'
    return { row, activeMs, cached, source, turns }
  })

  const rawCount = resolvedRows.filter((entry) => entry.source === 'raw_excerpt').length
  const perRawBudget = Math.max(400, Math.floor(12_000 / Math.max(1, rawCount)))

  const groupedByProject = new Map<string, string[]>()
  const items: ReviewReportItem[] = []

  for (const entry of resolvedRows) {
    const { row, activeMs, cached, source, turns } = entry
    items.push({
      sessionId: row.state.sessionId,
      taskKey: row.taskKey,
      projectName: row.projectName,
      taskTitle: row.taskTitle,
      tool: row.state.tool,
      activeMs,
      source
    })

    const detailBlock = cached
      ? [
          `  - 数据来源: 已缓存总结 (cached_summary)`,
          `  - 目标: ${cached.goal}`,
          `  - 进展: ${cached.progress}`,
          `  - 待办/提问: ${cached.pendingOrQuestion}`
        ].join('\n')
      : [
          `  - 数据来源: 原始对话节选 (raw_excerpt)`,
          `  - 对话节选:\n${buildCondensedTranscript(turns, row.taskTitle, perRawBudget)
            .split('\n')
            .map((line) => `    ${line}`)
            .join('\n')}`
        ].join('\n')

    const taskEntry = [
      `- 任务: ${row.taskTitle} (taskKey: ${row.taskKey})`,
      `  - 工具: ${row.state.tool} | 状态: ${row.state.status} | 窗口内 AI 活跃时长: ${formatDuration(activeMs)}`,
      detailBlock
    ].join('\n')

    const list = groupedByProject.get(row.projectName) ?? []
    list.push(taskEntry)
    groupedByProject.set(row.projectName, list)
  }

  const projectSections =
    groupedByProject.size > 0
      ? Array.from(groupedByProject.entries())
          .map(([projectName, entries]) => `### 项目: ${projectName}\n${entries.join('\n')}`)
          .join('\n\n')
      : '(当前时间范围内暂无关联任务的 AI 会话记录)'

  const totals = reviewTotals(items)
  const rangeLabel =
    input.range === 'yesterday'
      ? '昨日日报'
      : input.range === 'today'
        ? '今日当前时段汇总'
        : '近 7 天周报'
  const systemParts = input.factsBundle
    ? [
        '你是一个面向多 Agent 研发工作流的工程效能复盘专家，融合 Garry Tan gstack `/retro`（硬数据刺穿体感、拒绝虚词）与 Matt Pocock `/retro`（将每次卡顿/返工视作工作流环境 Harness 缺陷并路由到具体改造层）两派精髓，输出高信噪比、直击提效杠杆的 Markdown 复盘报告。',
        t('默认用中文撰写正文。如用户在附加提示词中明确指定语言，请遵从其要求。'),
        '铁律：1) 严格遵守给出的统一诊断事实数字；2) 严格区分「已完成」「待验收（已回复）」「阻塞」与「已排期未启动/前置阻塞」，绝不把已回复当已完成，绝不纳入已取消任务，不输出内部标识（如 taskKey / sessionId）；3) 绝不写按项目罗列的流水账，绝不写「下次注意/更细心」等不改变行为的废话（no-op prose），绝不把具体业务 Todo 当作提效建议。',
        '报告必须严格采用以下 3 个小节结构：',
        '1) `### 1. 效率诊断`：开篇用 1 句硬核结论定性本期状态（如吞吐 vs 流效率、AI 活跃 vs 人工等待+反问、峰值并行、高轮返工占比与花费），直指唯一核心瓶颈；如输入提供了上期提效实验，用 1 行做「上期实验回检」对照本期数据变化；最后用 1–2 条「Keep（值得固化）」保留本期真正高杠杆的好做法。',
        '2) `### 2. 摩擦成本账本`：把本期卡点按系统缺陷维度聚合（如「并发超载与同仓撞车」「开工前无边界与验收清单」「环境/认证/会话归属未预检」），而非按项目逐条流水账；用紧凑 Markdown 表格（列：摩擦类型（系统缺陷） | 量化损耗 | 典型触发点 | 对应改造层）算清时间和成本到底流失在哪。无显著摩擦时简写 1 行即可。',
        '3) `### 3. 提效改进实验`：严格输出 2–3 条（最多 3 条）未来 1–3 天可执行的「改系统/改机制」提效实验（**严禁写具体业务待办清单**，例如禁止写「花 60 分钟测某功能 / 15 分钟审某素材」）。每条按优先级编号，开头标明提效杠杆层：`[节拍]`（并行上限、固定集中 Review 窗、前置依赖串行）、`[拆解]`（单块时间盒上限、开工前写死边界与验收命令 DoD、N 轮未收敛止损重拆）或 `[环境]`（启动前模型/认证/会话预检、报错熔断或自动化门禁）；每条必须写清固定 3 要素：**怎么改**（硬动作）、**落到哪**（带入主会话重排日历机制 or 经确认写入 `MEMORY.md`）、**验证靶点**（可量化的下期前后指标对比，如流效率、人工等待、高轮返工占比）。'
      ]
    : [
        '你是一个工程效率助手，负责根据多项目 AI 会话进展与活跃耗时，生成按项目分组的清晰 Markdown 总结报告。',
        t('默认用中文撰写正文。如用户在附加提示词中明确指定语言，请遵从其要求。'),
        '使用给出的去重统计。同一任务可能关联多个会话。只总结有证据的进展，区分已回复和已完成，不要把计划当作产出。不要输出内部标识。',
        '报告应包含：1) 整体概览（任务数与主要产出）；2) 按项目分组的进度详情、AI 活跃投入与待跟进/阻塞事项；3) 下一步建议。'
      ]
  if (appSettings.customPrompt.trim()) {
    systemParts.push(`用户附加提示词：${appSettings.customPrompt.trim()}`)
  }

  const promptSections = [
    `报告类型: ${rangeLabel} (${input.range})`,
    `时间窗口: ${new Date(startAt).toISOString()} ~ ${new Date(endAt).toISOString()}`,
    ''
  ]
  if (input.factsBundle) {
    promptSections.push(buildDiagnosticFactsSection(input.factsBundle), '')
  }
  if (input.previousReviewContext?.recommendations.trim()) {
    promptSections.push(
      `上期复盘参考建议（${input.previousReviewContext.dayKey}，用于本期 1 行「上期改进回检」）：`,
      sliceTextToBudget(input.previousReviewContext.recommendations.trim(), 900),
      ''
    )
  }
  promptSections.push(
    `去重统计: ${totals.taskCount} 项任务，${totals.sessionCount} 个会话，AI 活跃耗时 ${formatDuration(totals.activeMs)}`,
    '任务与会话上下文（按项目分组）：',
    projectSections
  )

  const userPrompt = sliceTextToBudget(promptSections.join('\n'), MAX_REVIEW_PROMPT_CHARS)

  const markdown = await completeReviewWithActiveProvider({
    settings: input.settings,
    range: input.range,
    startAt,
    messages: [
      { role: 'system', content: systemParts.join('\n') },
      { role: 'user', content: userPrompt }
    ],
    fetchFn: input.fetchFn,
    cliCompletionFn: input.cliCompletionFn
  })

  const dayKey = input.factsBundle?.dayKey ?? formatReviewAnchorDayKey(input.range, startAt, endAt)
  return {
    range: input.range,
    dayKey,
    startAt,
    endAt,
    generatedAt: input.now,
    markdown,
    items,
    ...(input.factsBundle ? { facts: input.factsBundle.facts } : {})
  }
}
