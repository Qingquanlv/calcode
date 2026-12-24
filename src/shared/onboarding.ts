import { applyPendingOpsToEvents } from './calendar-cache'
import { t } from './i18n'
import { agentDefaults, parseAgentProviderId, toAgentProviderId } from './agents'
import type { AgentLauncherTool, AppSettings, LocalCalendarCache, SettingsPatch, ToolType } from './types'

export type OnboardingAction = 'claim' | 'completed' | 'skipped'
export type AgentLogin = 'missing' | 'signed-in' | 'signed-out' | 'unknown' | 'timeout' | 'desktop'
export interface LocalAgent {
  tool: ToolType
  login: AgentLogin
  enabled: boolean
}
export interface ModelProbe {
  providerId?: string
  model: string
  baseUrl: string
  apiKey?: string
}
export interface ConnectionResult {
  ok: boolean
  error?: string
}

export function linkPatch(
  settings: AppSettings, selected: ToolType[], primary?: AgentLauncherTool, detected: ToolType[] = selected
): SettingsPatch {
  const enabledAgents = { ...agentDefaults(false), ...settings.enabledAgents }
  // A replay can change the visible choices, while preserving sources absent from this scan.
  for (const tool of detected) enabledAgents[tool] = selected.includes(tool)
  const current = parseAgentProviderId(settings.activeLlmProviderId)
  const keep = current ? enabledAgents[current] : Boolean(settings.activeLlmProviderId)
  return {
    enabledAgents,
    ...(!keep && primary && selected.includes(primary)
      ? { activeLlmProviderId: toAgentProviderId(primary), activeLlmModel: '' }
      : {})
  }
}

export function exampleSchedule(now: Date) {
  const start = new Date(now)
  start.setSeconds(0, 0)
  start.setMinutes((Math.floor(start.getMinutes() / 30) + 1) * 30)
  const end = new Date(start.getTime() + 30 * 60_000)
  const localTime = (date: Date) => {
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
  }
  return {
    startAt: start.getTime(),
    endAt: end.getTime(),
    text: t('请在 {0} 到 {1} 安排「梳理本周计划」，只添加到本地日历，不启动任务。', localTime(start), localTime(end))
  }
}

export function findCreatedEvent(cache: LocalCalendarCache, ids: readonly string[]) {
  const events = applyPendingOpsToEvents(cache.events, cache.pendingOps, cache.calendars, cache.defaultCalendarName)
  return events.find(event => ids.includes(event.eventId))
}
