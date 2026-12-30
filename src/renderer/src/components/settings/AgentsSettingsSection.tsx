import { ConnectionTest } from './ConnectionTest'
import type { Dispatch, SetStateAction } from 'react'
import { ChevronDown, ChevronRight, RefreshCw } from 'lucide-react'
import { t } from '../../../../shared/i18n'
import { supportsCli, supportsDesktopApp } from '../../../../shared/agents'
import { isWindowsPlatform } from '../../../../shared/platform'
import type { AgentInteractionMode, AgentStatusInfo, ToolType } from '../../../../shared/types'
import { TOOL_META } from '../../utils/ui-tokens'

interface AgentsSettingsSectionProps {
  agentStatuses: AgentStatusInfo[]
  enabledAgents: Record<ToolType, boolean>
  agentCommands: Partial<Record<ToolType, string>>
  agentModes: Record<ToolType, AgentInteractionMode>
  expandedAgent: ToolType | null
  refreshingAgents: boolean
  onRefreshAgentDetection: () => void
  onSetExpandedAgent: (tool: ToolType | null) => void
  onSetEnabledAgents: Dispatch<SetStateAction<Record<ToolType, boolean>>>
  onSetAgentCommands: Dispatch<SetStateAction<Partial<Record<ToolType, string>>>>
  onSetAgentModes: Dispatch<SetStateAction<Record<ToolType, AgentInteractionMode>>>
}

export function AgentsSettingsSection({
  agentStatuses,
  enabledAgents,
  agentCommands,
  agentModes,
  expandedAgent,
  refreshingAgents,
  onRefreshAgentDetection,
  onSetExpandedAgent,
  onSetEnabledAgents,
  onSetAgentCommands,
  onSetAgentModes
}: AgentsSettingsSectionProps) {
  const isWindows = isWindowsPlatform()
  const detectedCount = agentStatuses.filter(a =>
    a.detected && a.customCommand === (agentCommands[a.tool]?.trim() || '')).length

  return (
    <section className="space-y-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex items-center gap-2">
            <span className="text-[13px] font-semibold text-[#1F2329]">
              {t('任务执行智能体')}
            </span>
            <span className="text-xs text-text-secondary tabular-nums">
              {t('已检测到 {0} 个', detectedCount)}
            </span>
          </div>
          <p className="text-xs text-text-secondary">
            {t('选择要在任务页同步的本地会话。关闭后将停止扫描该工具。')}
          </p>
        </div>
        <button
          type="button"
          onClick={onRefreshAgentDetection}
          disabled={refreshingAgents}
          className="shrink-0 h-7 px-2.5 inline-flex items-center gap-1 text-[11px] text-[#646A73] hover:text-[#1F2329] bg-[#F5F6F7] hover:bg-[#EBEDF0] rounded-md cursor-pointer"
        >
          <RefreshCw
            className={`w-3 h-3 ${refreshingAgents ? 'animate-spin' : ''}`}
          />
          <span>{t('刷新')}</span>
        </button>
      </div>

      <div className="border border-[#EBEDF0] rounded-xl divide-y divide-[#F0F1F4] overflow-hidden bg-white">
        {agentStatuses.map((agent) => {
          const meta = TOOL_META[agent.tool]
          const enabled = enabledAgents[agent.tool] !== false
          const hasCli = supportsCli(agent.tool)
          const hasDesktop = supportsDesktopApp(agent.tool)
          const mode: AgentInteractionMode = !hasCli
            ? 'chat'
            : !hasDesktop
              ? 'cli'
              : (agentModes[agent.tool] ?? 'chat')
          const isExpanded = hasCli && expandedAgent === agent.tool
          const command = hasCli ? (agentCommands[agent.tool]?.trim() || '') : ''
          const pendingCheck = hasCli && command !== agent.customCommand
          const toggleExpanded = () => {
            if (!hasCli) return
            onSetExpandedAgent(isExpanded ? null : agent.tool)
          }
          return (
            <div key={agent.tool} className="bg-white">
              <div className="px-3.5 py-3 flex items-center justify-between gap-3 hover:bg-[#FAFBFD]">
                <button type="button" aria-expanded={hasCli ? isExpanded : undefined} onClick={toggleExpanded}
                  className={`flex items-center gap-2.5 min-w-0 text-left ${hasCli ? 'cursor-pointer' : 'cursor-default'}`}>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-[#1F2329]">{meta.label}</span>
                      {hasCli ? (
                        <span
                          className={`px-1.5 py-0.2 rounded text-[10px] font-medium ${
                            !pendingCheck && agent.detected
                              ? 'bg-[#E6F4EA] text-[#16794C]'
                              : 'bg-[#F2F3F5] text-[#8F959E]'
                          }`}
                        >
                          {pendingCheck ? t('待检测') : agent.detected ? t('已检测') : t('未检测到 CLI')}
                        </span>
                      ) : (
                        <span
                          className={`px-1.5 py-0.2 rounded text-[10px] font-medium ${
                            agent.desktopAppInstalled
                              ? 'bg-[#E6F4EA] text-[#16794C]'
                              : 'bg-[#F2F3F5] text-[#8F959E]'
                          }`}
                        >
                          {agent.desktopAppInstalled ? t('桌面端已安装') : t('未安装客户端')}
                        </span>
                      )}
                      {hasCli && hasDesktop && agent.desktopAppInstalled === false && (
                        <span
                          title={t('未安装 {0} 桌面客户端，请先安装应用或切换为终端打开', meta.label)}
                          className="px-1.5 py-0.2 rounded text-[10px] font-medium bg-[#F2F3F5] text-[#8F959E]"
                        >
                          {t('未安装客户端')}
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-text-secondary font-mono truncate mt-0.5">
                      {!hasCli
                        ? t('通过官方 Sidecar 桥接在桌面端创建会话（首次需在 Automations 启用）')
                        : `${pendingCheck ? command || agent.defaultCommand : agent.resolvedPath || agent.customCommand || agent.defaultCommand}${!pendingCheck && agent.version ? ` · ${agent.version}` : ''}`}
                    </div>
                  </div>
                </button>

                <div className="flex items-center gap-2.5 shrink-0">
                  {/* External open preference: fixed badge for single-surface tools, toggle for dual-surface tools */}
                  {!hasCli || !hasDesktop ? (
                    <span className="px-2.5 py-0.5 rounded-full border border-[#E2E4E8] bg-[#F5F6F7] text-[11px] text-[#646A73] font-medium">
                      {!hasCli ? t('仅桌面端') : t('仅终端')}
                    </span>
                  ) : (
                    <div
                      role="radiogroup"
                      aria-label={t('{0} 外部打开方式', meta.label)}
                      className="inline-flex items-center rounded-full border border-[#E2E4E8] bg-[#F5F6F7] p-0.5 text-[11px]"
                    >
                      {(
                        [
                          {
                            id: 'chat' as const,
                            label: t('桌面端'),
                            title:
                              agent.desktopAppInstalled === false
                                ? t('未安装 {0} 桌面客户端，请先安装应用或切换为终端打开', meta.label)
                                : t('点击「在外部打开」时唤起桌面客户端（CLI 来源会话仍以终端打开）')
                          },
                          {
                            id: 'cli' as const,
                            label: t('终端'),
                            title: t('点击「在外部打开」时直接用终端 CLI 恢复会话')
                          }
                        ] as const
                      ).map((opt) => {
                        const selected = mode === opt.id
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            title={opt.title}
                            onClick={() => onSetAgentModes(prev => ({ ...prev, [agent.tool]: opt.id }))}
                            className={`px-2.5 py-0.5 rounded-full transition-colors cursor-pointer leading-snug ${
                              selected
                                ? 'bg-white text-[#1F2329] font-medium shadow-2xs'
                                : 'text-[#8F959E] hover:text-[#4E5969]'
                            }`}
                          >
                            {opt.label}
                          </button>
                        )
                      })}
                    </div>
                  )}

                  <button
                    type="button"
                    role="switch"
                    aria-label={t('启用 {0}', meta.label)}
                    aria-checked={enabled}
                    onClick={() =>
                      onSetEnabledAgents((prev) => ({
                        ...prev,
                        [agent.tool]: !enabled
                      }))
                    }
                    className={`w-9 h-5 rounded-full transition-colors p-0.5 cursor-pointer ${
                      enabled ? 'bg-[#1F2329]' : 'bg-[#D0D3D8]'
                    }`}
                  >
                    <span
                      className={`block w-4 h-4 rounded-full bg-white shadow-xs transition-transform ${
                        enabled ? 'translate-x-4' : 'translate-x-0'
                      }`}
                    />
                  </button>

                  {hasCli ? (
                    <button
                      type="button"
                      onClick={toggleExpanded}
                      aria-expanded={isExpanded}
                      aria-label={isExpanded ? t('收起 {0} 配置', meta.label) : t('展开 {0} 配置', meta.label)}
                      className="p-1 rounded text-[#8F959E] hover:text-[#1F2329] hover:bg-[#F2F3F5] cursor-pointer"
                    >
                      {isExpanded ? (
                        <ChevronDown className="w-4 h-4" />
                      ) : (
                        <ChevronRight className="w-4 h-4" />
                      )}
                    </button>
                  ) : (
                    <span className="w-6 shrink-0" aria-hidden="true" />
                  )}
                </div>
              </div>

              {isWindows && !agent.detected && (agent.tool === 'antigravity' || agent.tool === 'deepseek-harness') && (
                <p className="px-3.5 pb-2.5 -mt-1 text-[11px] leading-relaxed text-[#646A73]">
                  {agent.tool === 'antigravity'
                    ? t('Windows 端需要官方 AGY Client 桌面端支持；若尚未发布或未启用 Sidecar 桥接，可先使用 AGY CLI 或其他已安装智能体。')
                    : t('Windows 端需安装原生 dsh 可执行文件（或填写自定义 .exe / .cmd 路径）；若仅在 WSL 中使用，WSL 适配将在后续版本提供。')}
                </p>
              )}

              {isExpanded && (
                <div className="px-4 pb-3.5 pt-2 bg-[#FAFBFD] border-t border-[#F0F1F4] space-y-2">
                  <label className="block text-[11px] font-medium text-[#646A73]">
                    {t('自定义命令 / 可执行文件完整路径（可选）')}
                  </label>
                  <input
                    type="text"
                    aria-label={t('{0} 自定义命令', meta.label)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.metaKey && !e.ctrlKey) {
                        e.preventDefault()
                        if (!refreshingAgents) void onRefreshAgentDetection()
                      }
                    }}
                    value={agentCommands[agent.tool] ?? ''}
                    onChange={(e) =>
                      onSetAgentCommands((prev) => ({
                        ...prev,
                        [agent.tool]: e.target.value
                      }))
                    }
                    placeholder={
                      isWindows
                        ? t('留空使用默认命令，或填写完整路径（支持 .exe / .cmd / .bat，如 C:\\...\\{0}.cmd）', agent.defaultCommand)
                        : agent.defaultCommand
                    }
                    className="w-full h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-md font-mono text-xs outline-none focus:border-[#3370FF]"
                  />
                  <p className="text-[10px] text-[#8F959E]">
                    {t('按 Enter 检测路径，留空使用默认命令。修改在保存设置后生效。')}
                  </p>
                  {hasCli && <ConnectionTest tool={agent.tool} disabled={
                    !enabled || !agent.enabled || !agent.detected || Boolean(pendingCheck)
                  } />}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </section>
  )
}
