import { proposePlan } from './tag-plan'
import { t } from '../../shared/i18n'
import type { OpenAiToolDefinition } from './openai-client'
import {
  AUTOMATION_CONTROL_TOOL_DEFINITIONS,
  executeAutomationControlTool,
  formatAutomationControlToolLabel
} from './tools/automation-control-tools'
import {
  BOARD_AND_SESSION_TOOL_DEFINITIONS,
  executeBoardAndSessionTool,
  formatBoardAndSessionToolLabel
} from './tools/board-and-session-tools'
import {
  CALENDAR_TOOL_DEFINITIONS,
  executeCalendarTool,
  formatCalendarToolLabel
} from './tools/calendar-tools'
import {
  CHIEF_OF_STAFF_TOOL_DEFINITIONS,
  executeChiefOfStaffTool,
  formatChiefOfStaffToolLabel
} from './tools/chief-of-staff-tools'
import {
  MEMORY_AND_SKILL_TOOL_DEFINITIONS,
  executeMemoryAndSkillTool,
  formatMemoryAndSkillToolLabel
} from './tools/memory-and-skill-tools'
import {
  formatLocalIso,
  formatShortRange,
  parseSafeSourceUrl,
  parseTimestampArg,
  resolveOrBlockSourceRefTask,
  type SourceRefDedupResult,
  type ToolExecutionContext
} from './tools/tool-context'

export type { OpenAiToolDefinition, SourceRefDedupResult, ToolExecutionContext }
export { formatLocalIso, formatShortRange, parseSafeSourceUrl, parseTimestampArg, resolveOrBlockSourceRefTask }

export const MANUAL_CHAT_TOOLS: OpenAiToolDefinition[] = [
  ...MEMORY_AND_SKILL_TOOL_DEFINITIONS,
  ...BOARD_AND_SESSION_TOOL_DEFINITIONS,
  ...CALENDAR_TOOL_DEFINITIONS,
  ...AUTOMATION_CONTROL_TOOL_DEFINITIONS,
  ...CHIEF_OF_STAFF_TOOL_DEFINITIONS
]

// Keep preview permissions fail-closed when new tools are added.
const TAG_PREVIEW_TOOLS = new Set([
  'load_skill', 'list_execution_skills', 'memory_search', 'memory_get', 'list_calendar_events', 'inspect_automation_status',
  'list_tasks', 'get_session_turns', 'search_sessions', 'search_chat_history', 'get_dashboard_metrics',
  'list_repo_work_items', 'get_repo_work_item', 'propose_tag_plan'
])

export function isTagPreviewTool(name: string): boolean {
  return TAG_PREVIEW_TOOLS.has(name)
}

export function formatToolDisplayLabel(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'propose_tag_plan': return t('拆解任务')
    case 'load_skill':
    case 'list_execution_skills':
    case 'memory_search':
    case 'memory_get':
    case 'memory_write':
      return formatMemoryAndSkillToolLabel(name, args)
    case 'list_tasks':
    case 'get_session_turns':
    case 'search_sessions':
    case 'search_chat_history':
    case 'get_dashboard_metrics':
    case 'list_repo_work_items':
    case 'get_repo_work_item':
      return formatBoardAndSessionToolLabel(name, args)
    case 'list_calendar_events':
    case 'create_calendar_event':
    case 'update_calendar_event':
    case 'delete_calendar_event':
      return formatCalendarToolLabel(name, args)
    case 'inspect_automation_status':
    case 'submit_automation_task':
    case 'control_automation_task':
    case 'publish_automation_task':
      return formatAutomationControlToolLabel(name, args)
    case 'delegate_tag_goal':
    case 'advance_pending_subsessions':
      return formatChiefOfStaffToolLabel(name, args)
    default:
      return t('调用 {0}', name)
  }
}

export async function executeCalCodeTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<{ ok: boolean; result: unknown }> {
  try {
    // Also enforce the example scope at dispatch. A provider can return unadvertised calls.
    if (ctx.onboardingExample !== undefined && name !== 'list_calendar_events') {
      const startAt = ctx.onboardingExample
      if (name !== 'create_calendar_event' || ctx.createdCalendarEventIds?.length ||
          !Number.isSafeInteger(startAt) || startAt <= ctx.nowMs || startAt > ctx.nowMs + 30 * 60_000) {
        return { ok: false, result: { error: t('示例仅允许新增一条未来的本地日程，请核对日历') } }
      }
      // Discard all automation, worktree, external source and project parameters.
      // The timeline indexes events with a project label. This is a local label only, never a directory.
      args = { projectName: t('个人计划'), title: t('梳理本周计划'), startAt, endAt: startAt + 30 * 60_000 }
    }
    // Enforce the same scope even if a model returns a tool that was not advertised.
    if (ctx.tagId && (ctx.previewOnly || ctx.loadedSkill === 'breakdown')) {
      ctx.previewOnly = true
      if (!isTagPreviewTool(name)) {
        throw new Error(t('拆解阶段仅允许生成草案，请使用 propose_tag_plan'))
      }
    }
    if (name === 'propose_tag_plan') {
      if (!ctx.tagId) throw new Error(t('未找到指定的标签'))
      ctx.previewOnly = true
      const settings = ctx.settingsStore.getSettings()
      return proposePlan(ctx.cache, ctx.tagId, args.steps, ctx.nowMs, {
        activeLlmProviderId: settings.activeLlmProviderId,
        activeLlmModel: settings.activeLlmModel,
        activeLlmEffort: settings.activeLlmEffort
      })
    }
    if (ctx.tagId && (name === 'submit_automation_task' || (name === 'create_calendar_event' && !args.reviewScope))) {
      const tag = ctx.cache.getTag(ctx.tagId)
      if (!tag || (args.tagId && args.tagId !== ctx.tagId) ||
          (tag.projectId && args.projectId && args.projectId !== tag.projectId)) throw new Error(t('项目或标签已失效'))
      args = { ...args, tagId:tag.id, projectId:tag.projectId ?? args.projectId }
    }
    if (name === 'create_calendar_event' || name === 'update_calendar_event' || name === 'submit_automation_task') {
      for (const field of ['startAt', 'endAt']) {
        if (args[field] !== undefined && parseTimestampArg(args[field]) === null) {
          return { ok: false, result: { error: t('时间参数 {0} 无效，请使用带时区的 ISO 8601 时间。', field) } }
        }
      }
      if (args.launchMode !== undefined && args.launchMode !== 'scheduled' && args.launchMode !== 'immediate') {
        return { ok: false, result: { error: t('启动模式必须是 scheduled 或 immediate。') } }
      }
      if (name === 'submit_automation_task') {
        for (const flag of ['autoCreateSession', 'createWorktree']) {
          if (args[flag] !== undefined && typeof args[flag] !== 'boolean') {
            return { ok: false, result: { error: t('参数 {0} 必须是布尔值。', flag) } }
          }
        }
      }
      if (args.title !== undefined && (typeof args.title !== 'string' || !args.title.trim())) {
        return { ok: false, result: { error: t('日程标题不能为空') } }
      }
    }
    switch (name) {
      case 'load_skill':
      case 'list_execution_skills':
      case 'memory_search':
      case 'memory_get':
      case 'memory_write':
        return executeMemoryAndSkillTool(name, args, ctx)
      case 'list_tasks':
      case 'get_session_turns':
      case 'search_sessions':
      case 'search_chat_history':
      case 'get_dashboard_metrics':
      case 'list_repo_work_items':
      case 'get_repo_work_item':
        return await executeBoardAndSessionTool(name, args, ctx)
      case 'list_calendar_events':
      case 'create_calendar_event':
      case 'update_calendar_event':
      case 'delete_calendar_event':
        return executeCalendarTool(name, args, ctx)
      case 'inspect_automation_status':
      case 'submit_automation_task':
      case 'control_automation_task':
      case 'publish_automation_task':
        return await executeAutomationControlTool(name, args, ctx)
      case 'delegate_tag_goal':
      case 'advance_pending_subsessions':
        return await executeChiefOfStaffTool(name, args, ctx)
      default:
        return { ok: false, result: { error: `未知工具: ${name}` } }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, result: { error: msg } }
  }
}
