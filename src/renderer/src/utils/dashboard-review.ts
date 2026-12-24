import { sessionKey, TOOL_LABELS } from '../../../shared/agents'
import { getDashboardSubtaskSessions } from '../../../shared/dashboard-completion'
import { t } from '../../../shared/i18n'
import type {
  DashboardKpiItem,
  DashboardSnapshot,
  DashboardSubtaskRow,
  DashboardTaskRow
} from '../../../shared/types'
import { formatDurationChinese as duration } from './gantt-math'
import { extractReviewRecommendations } from '../../../shared/review-recommendations'
import { formatCost, formatFlowEfficiency, formatTokens } from './dashboard-format'
import { filterDashboardSubtasks, isDashboardBlocker } from './dashboard-subtasks'
import { STATUS_META } from './ui-tokens'

export interface DashboardReviewGroup {
  name: string
  displayName: string
  status: DashboardTaskRow['status']
  doneSubtasks: number
  totalSubtasks: number
  plannedMs: number
  actualAiMs: number
  risks: string[]
  subtasks: DashboardSubtaskRow[]
}

export type DashboardOverview = ReturnType<typeof dashboardOverview>

export interface DashboardLocalReview extends DashboardOverview {
  rangeLabel: string
  linkedSessionCount: number
  groups: DashboardReviewGroup[]
  markdown: string
}

export type ReviewHandoffMode = 'ask' | 'diagnose' | 'plan_tomorrow'

function escapeCell(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/[|\\`[\]*_<>]/g, '\\$&').trim()
}

// The backend retains every task as a filter choice, but already scopes the other metrics.
export function scopeDashboard(snapshot: DashboardSnapshot, selected: string | null): DashboardSnapshot {
  if (selected === null) return snapshot
  return { ...snapshot, tasks: snapshot.tasks.filter(task => task.name === selected) }
}

export function dashboardOverview(snapshot: DashboardSnapshot) {
  const unfinished = filterDashboardSubtasks(snapshot, 'open')
  const completed = snapshot.subtasks.filter(sub => sub.status === 'completed')
  const blockers = unfinished.filter(isDashboardBlocker)
  return {
    taskCount: snapshot.tasks.length,
    subtaskCount: unfinished.length + completed.length,
    completedSubtaskCount: completed.length,
    plannedMs: snapshot.subtasks.reduce((sum, sub) =>
      sub.status === 'cancelled' ? sum : sum + Math.max(0, sub.plannedMs), 0),
    activeAiMs: snapshot.flow.aiMs,
    blockerCount: blockers.length,
    reviewPendingCount: unfinished.filter(sub => sub.status === 'answered').length,
    unlinkedCount: unfinished.filter(sub => sub.status === 'unlinked').length,
    totalTokens: snapshot.tokenBreakdown.totalTokens,
    estimatedCostUsd: snapshot.summary.totalCostUsd,
    blockers,
    unfinished
  }
}

export function buildDashboardLocalReview(snapshot: DashboardSnapshot): DashboardLocalReview {
  const overview = dashboardOverview(snapshot)
  const { plannedMs, activeAiMs, completedSubtaskCount, blockerCount, reviewPendingCount,
    unlinkedCount, blockers, totalTokens, estimatedCostUsd } = overview
  const effectiveSubtasks = [...overview.unfinished, ...snapshot.subtasks.filter(s => s.status === 'completed')]
  const linkedSessions = new Set<string>()

  const subtasksByGroup = new Map<string, DashboardSubtaskRow[]>()
  for (const sub of effectiveSubtasks) {
    for (const sess of getDashboardSubtaskSessions(sub)) {
      if (sess.tool && sess.sessionId) linkedSessions.add(sessionKey(sess.tool, sess.sessionId))
    }
    const list = subtasksByGroup.get(sub.taskGroupName) ?? []
    list.push(sub)
    subtasksByGroup.set(sub.taskGroupName, list)
  }

  const taskByName = new Map(snapshot.tasks.map((task) => [task.name, task]))
  const allGroupNames = new Set<string>([
    ...snapshot.tasks.map((task) => task.name),
    ...subtasksByGroup.keys()
  ])

  const groups: DashboardReviewGroup[] = Array.from(allGroupNames).map((name) => {
    const task = taskByName.get(name)
    const subtasks = subtasksByGroup.get(name) ?? []
    return {
      name,
      displayName: name || t('无标签'),
      status: task?.status ?? (subtasks.every((s) => s.status === 'completed') && subtasks.length > 0 ? 'completed' : 'in_progress'),
      doneSubtasks: task?.doneSubtasks ?? subtasks.filter((s) => s.status === 'completed').length,
      totalSubtasks: task?.totalSubtasks ?? subtasks.length,
      plannedMs: task?.plannedMs ?? subtasks.reduce((sum, s) => sum + Math.max(0, s.plannedMs), 0),
      actualAiMs: task?.actualAiMs ?? subtasks.reduce((sum, s) => sum + Math.max(0, s.aiMs), 0),
      risks: task?.risks ?? [],
      subtasks
    }
  }).sort((a, b) => {
    const aHasBlocker = Number(a.subtasks.some(isDashboardBlocker))
    const bHasBlocker = Number(b.subtasks.some(isDashboardBlocker))
    if (aHasBlocker !== bHasBlocker) return bHasBlocker - aHasBlocker
    if (a.risks.length !== b.risks.length) return b.risks.length - a.risks.length
    const statusOrder = { in_progress: 0, todo: 1, completed: 2 } as const
    if (statusOrder[a.status] !== statusOrder[b.status]) return statusOrder[a.status] - statusOrder[b.status]
    return b.actualAiMs - a.actualAiMs
  })

  const usage = totalTokens || estimatedCostUsd
    ? `${formatTokens(totalTokens)} (${formatCost(estimatedCostUsd)})`
    : t('无用量样本')
  const markdownLines: string[] = []
  if (effectiveSubtasks.length > 0 || snapshot.tasks.length > 0) {
    markdownLines.push(
      `# ${t('工作复盘')} · ${snapshot.rangeLabel}`,
      '',
      `- ${t('纳入标签')}：${snapshot.tasks.length}（${t('任务')} ${completedSubtaskCount}/${effectiveSubtasks.length} ${t('已完成')}）`,
      `- ${t('计划时长')} / ${t('AI 活跃耗时')}：${duration(plannedMs)} / ${duration(activeAiMs)}`,
      `- ${t('阻塞 / 待审')}：${blockerCount} / ${reviewPendingCount} · ${t('未关联会话')}：${unlinkedCount}`,
      `- ${t('Token / 花费')}：${usage} · ${t('流效率')}：${formatFlowEfficiency(snapshot.flow)}`
    )

    if (blockers.length > 0) {
      markdownLines.push('', `## ${t('需重点关注的阻塞与异常')}`)
      for (const item of blockers.slice(0, 8)) {
        const flags: string[] = [STATUS_META[item.status].label]
        if (item.overdueMs > 0) flags.push(t('超期 {0}', duration(item.overdueMs)))
        if (item.waitMs >= 1_800_000) flags.push(t('累计等待 {0}', duration(item.waitMs)))
        markdownLines.push(
          `- **${escapeCell(item.taskGroupName || t('无标签'))}** · ${escapeCell(item.title)}（${flags.join(' · ')}）`
        )
      }
    }

    markdownLines.push(
      '',
      `## ${t('按标签明细')}`,
      `| ${t('标签')} | ${t('任务')} | ${t('状态')} | ${t('工具')} | ${t('计划时长')} | ${t('AI 活跃耗时')} |`,
      '| --- | --- | --- | --- | --- | --- |'
    )
    for (const group of groups) {
      for (const sub of group.subtasks) {
        markdownLines.push(
          `| ${escapeCell(group.displayName)} | ${escapeCell(sub.title)} | ${STATUS_META[sub.status].label} | ${sub.tool ? TOOL_LABELS[sub.tool] : t('未关联')} | ${duration(sub.plannedMs)} | ${duration(sub.aiMs)} |`
        )
      }
    }
  }

  return {
    ...overview,
    rangeLabel: snapshot.rangeLabel,
    linkedSessionCount: linkedSessions.size,
    groups,
    markdown: markdownLines.join('\n')
  }
}

function summarizeKpiLine(card: DashboardKpiItem): string {
  const passText = card.passed === null ? '' : card.passed ? ` [${t('达标')}]` : ` [${t('未达标')}]`
  const unit = card.unit ? ` ${card.unit}` : ''
  return `- ${card.title}：${card.bigVal}${unit}（${card.deltaText}${passText} · ${card.sub}）`
}

function clipText(text: string, maxChars: number): string {
  const trimmed = text.trim()
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, maxChars).trimEnd()}\n…`
}

export function buildKpiDiagnosisPrompt(
  snapshot: DashboardSnapshot,
  focusCard?: DashboardKpiItem
): string {
  const local = dashboardOverview(snapshot)
  const riskLines = snapshot.tasks
    .filter((task) => task.risks.length > 0)
    .slice(0, 5)
    .map((task) => `- ${task.name || t('无标签')}（${task.doneSubtasks}/${task.totalSubtasks}）：${task.risks.join('、')}`)

  if (focusCard) {
    const lines = [
      t('请帮我诊断效能看板中的这项指标（{0} · {1}）：', snapshot.rangeLabel, snapshot.prevLabel),
      summarizeKpiLine(focusCard),
      '',
      t('当前上下文：流效率 {0}（AI 活跃 {1} / 人工等待 {2} / 反问阻塞 {3}），阻塞 {4} 项，待审 {5} 项。',
        formatFlowEfficiency(snapshot.flow),
        duration(snapshot.flow.aiMs),
        duration(snapshot.flow.waitMs),
        duration(snapshot.flow.askMs),
        local.blockerCount,
        local.reviewPendingCount
      )
    ]
    if (riskLines.length > 0) {
      lines.push('', `${t('主要风险任务：')}`, ...riskLines)
    }
    lines.push('', t('请结合本地任务与会话记录分析背后的核心原因，并给出 2–3 条可执行改进建议。'))
    return lines.join('\n')
  }

  const allCards = [
    ...(snapshot.subtaskKpis ?? []),
    ...(snapshot.taskKpis[1] ? [snapshot.taskKpis[1]] : []),
    ...(snapshot.tokenKpis ?? [])
  ]
  const lines = [
    t('请基于当前研发效能看板（{0} · {1}）做一次瓶颈诊断：', snapshot.rangeLabel, snapshot.prevLabel),
    ...allCards.map(summarizeKpiLine),
    '',
    t('流效率：{0}（AI 活跃 {1} / 人工等待 {2} / 反问阻塞 {3} / 峰值并行 {4}）',
      formatFlowEfficiency(snapshot.flow),
      duration(snapshot.flow.aiMs),
      duration(snapshot.flow.waitMs),
      duration(snapshot.flow.askMs),
      snapshot.flow.peakAgentConcurrency
    )
  ]
  if (riskLines.length > 0) {
    lines.push('', `${t('风险任务：')}`, ...riskLines)
  }
  lines.push('', t('请帮我指出最影响交付效率的 1–2 个瓶颈点，并给出具体可执行的调整建议。'))
  return lines.join('\n')
}

export function buildReviewHandoffPrompt(
  mode: ReviewHandoffMode,
  params: {
    rangeLabel: string
    markdown: string
    snapshot: DashboardSnapshot
  }
): string {
  const { rangeLabel, markdown, snapshot } = params
  const local = buildDashboardLocalReview(snapshot)
  const reportSnippet = clipText(markdown || local.markdown, 2200)

  if (mode === 'ask') {
    return [
      t('以下是我刚查看的「{0}」工作复盘：', rangeLabel),
      '',
      reportSnippet,
      '',
      t('请先帮我提炼最值得关注的 3 个结论，方便我继续追问：')
    ].join('\n')
  }

  if (mode === 'diagnose') {
    const blockerLines = local.blockers.slice(0, 8).map((item) => {
      const details: string[] = [STATUS_META[item.status].label]
      if (item.overdueMs > 0) details.push(t('超期 {0}', duration(item.overdueMs)))
      if (item.waitMs > 0) details.push(t('累计等待 {0}', duration(item.waitMs)))
      if (item.turns > 0) details.push(t('{0} 轮对话', item.turns))
      return `- [${item.taskGroupName || t('无标签')}] ${item.title}（${details.join(' · ')}）`
    })

    return [
      t('请结合这份「{0}」工作复盘，深入分析阻塞、人工等待和返工原因：', rangeLabel),
      '',
      reportSnippet,
      ...(blockerLines.length > 0 ? ['', t('当前看板（{0}）的重点异常与阻塞任务', snapshot.rangeLabel), ...blockerLines] : []),
      '',
      t('请归类根本原因（需求不清 / 人工 Review 延迟 / 拆解过大 / 工具异常），并给出明天可直接避免返工的做法。')
    ].join('\n')
  }

  // plan_tomorrow
  const unfinishedLines = local.unfinished.slice(0, 10).map((item) => {
    const details: string[] = [STATUS_META[item.status].label]
    if (item.plannedMs > 0) details.push(`${t('计划时长')} ${duration(item.plannedMs)}`)
    if (item.overdueMs > 0) details.push(t('超期 {0}', duration(item.overdueMs)))
    return `- [${item.taskGroupName || t('未分类任务')}] ${item.title}（${details.join(' · ')}）`
  })

  return [
    t('请基于这份「{0}」复盘结论和当前未闭环任务，帮我优化明天的排期方案：', rangeLabel),
    '',
    reportSnippet,
    ...(unfinishedLines.length > 0 ? ['', t('当前看板（{0}）的未完成任务', snapshot.rangeLabel), ...unfinishedLines] : []),
    '',
    t('请先查看我明天的日历空档，结合当前看板时段的并发度（峰值 {0}）与流效率（{1}），给出不过载的明天时间盒排期建议、优先级顺序以及建议延后的事项。确认前先让我预览方案。',
      snapshot.flow.peakAgentConcurrency,
      formatFlowEfficiency(snapshot.flow)
    )
  ].join('\n')
}

/**
 * Builds a lean, main-thread-safe handoff draft containing only distilled
 * actionable recommendations (not raw progress tables) so Main Chat can schedule
 * upcoming calendar blocks directly in the main thread.
 */
export function buildReviewRecommendationsHandoffPrompt(params: {
  rangeLabel: string
  markdown: string
  snapshot: DashboardSnapshot
}): string {
  const { rangeLabel, markdown, snapshot } = params
  const local = buildDashboardLocalReview(snapshot)
  const unfinishedLines = local.unfinished.slice(0, 8).map((item) => {
    const details: string[] = [STATUS_META[item.status].label]
    if (item.plannedMs > 0) details.push(`${t('计划时长')} ${duration(item.plannedMs)}`)
    if (item.overdueMs > 0) details.push(t('超期 {0}', duration(item.overdueMs)))
    if (item.turns >= 8) details.push(t('{0} 轮对话', item.turns))
    return `- [${item.taskGroupName || t('未分类任务')}] ${item.title}（${details.join(' · ')}）`
  })

  const closingInstruction = t(
    '请把以上提效改进建议落地到我接下来的工作流：先查看接下来日历安排与空档，结合当前并发度（峰值 {0}）与流效率（{1}），按这些方法帮我调整后续日历（例如拆小超长块、控制并行数、插入集中验收窗口、为冲突任务补前置依赖）；其中适合长期复用的协作规矩请单独列出，等我确认后再写入记忆。修改日历前先让我预览方案。',
    snapshot.flow.peakAgentConcurrency,
    formatFlowEfficiency(snapshot.flow)
  )

  const trimmedMd = markdown.trim()
  if (trimmedMd) {
    const extracted = extractReviewRecommendations(trimmedMd)
    const fallbackSnippet = trimmedMd
      .split('\n')
      .filter((line) => !/^\s*\|.*\|\s*$/.test(line))
      .join('\n')
      .trim()
    const recommendationsBlock = clipText(extracted || fallbackSnippet || trimmedMd, 1400)
    return [
      t('以下是「{0}」复盘提炼的参考建议：', rangeLabel),
      '',
      recommendationsBlock,
      ...(unfinishedLines.length > 0
        ? ['', t('当前看板（{0}）的未完成任务', snapshot.rangeLabel), ...unfinishedLines]
        : []),
      '',
      closingInstruction
    ].join('\n')
  }

  const blockerLines = local.blockers.slice(0, 6).map((item) => {
    const details: string[] = [STATUS_META[item.status].label]
    if (item.overdueMs > 0) details.push(t('超期 {0}', duration(item.overdueMs)))
    if (item.waitMs > 0) details.push(t('累计等待 {0}', duration(item.waitMs)))
    if (item.turns > 0) details.push(t('{0} 轮对话', item.turns))
    return `- [${item.taskGroupName || t('无标签')}] ${item.title}（${details.join(' · ')}）`
  })

  const snapshotBody =
    blockerLines.length > 0
      ? [
          t('当前看板（{0}）的重点异常与阻塞任务', snapshot.rangeLabel),
          ...blockerLines,
          ...(unfinishedLines.length > 0
            ? ['', t('当前看板（{0}）的未完成任务', snapshot.rangeLabel), ...unfinishedLines]
            : [])
        ]
      : unfinishedLines.length > 0
        ? [t('当前看板（{0}）的未完成任务', snapshot.rangeLabel), ...unfinishedLines]
        : [clipText(local.markdown, 900)]

  return [
    t('以下是「{0}」本地快照梳理的待处理事项与阻塞点：', snapshot.rangeLabel),
    '',
    ...snapshotBody,
    '',
    closingInstruction
  ].join('\n')
}
