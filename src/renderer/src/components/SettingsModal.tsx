import { moveMenuFocus } from '../utils/menu-keyboard'
import { getLanguagePreference, setLanguagePreference, t, type LanguagePreference } from '../../../shared/i18n'
import { isMacPlatform } from '../../../shared/platform'
import { agentDefaults, TOOL_ORDER } from '../../../shared/agents'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Bell,
  CircleHelp,
  Bot,
  Calendar,
  Server,
  Settings,
  Smartphone,
  UserCog,
  Wallet,
  X
} from 'lucide-react'
import { providerEndpoint } from '../../../shared/llm-provider-presets'
import type {
  AgentInteractionMode,
  AgentStatusInfo,
  AppSettings,
  CalendarMeta,
  LlmProviderConfig,
  ToolType
} from '../../../shared/types'
import { useSettingsStore, type SettingsSection } from '../stores/settings-store'
import { AgentsSettingsSection } from './settings/AgentsSettingsSection'
import {
  parseModelIds,
  ProvidersSettingsSection,
  type ProviderEditorState
} from './settings/ProvidersSettingsSection'
import { GeneralAndCalendarSettingsSection } from './settings/GeneralAndCalendarSettingsSection'
import { RemoteAccessSettingsSection } from './settings/RemoteAccessSettingsSection'
import { RemoteWorkersSettingsSection } from './settings/RemoteWorkersSettingsSection'

export type { SettingsSection }

export interface SettingsModalProps {
  isOpen: boolean
  initialSection?: SettingsSection
  onClose: () => void
  onReplayGuide?: () => void
  onSaved: (settings: AppSettings, shouldRefreshBoard: boolean) => void
}

const SETTINGS_NAV_ITEMS: ReadonlyArray<{
  id: SettingsSection
  label: string
  description: string
  icon: typeof Bot
}> = [
  {
    id: 'agents',
    get label() { return t('任务执行智能体') },
    get description() { return t('任务页拉取与监听的 AI 工具') },
    icon: Bot
  },
  {
    id: 'providers',
    get label() { return t('AI 提供商账户') },
    get description() { return t('API Key 与 Coding Plan') },
    icon: UserCog
  },
  {
    id: 'budget',
    get label() { return t('派发预算') },
    get description() { return t('每日自动派发总预算上限') },
    icon: Wallet
  },
  {
    id: 'notification',
    get label() { return t('系统通知') },
    get description() { return t('回答完成提醒开关') },
    icon: Bell
  },
  {
    id: 'calendar',
    get label() { return t('日历同步') },
    get description() { return t('读写目标与同步筛选') },
    icon: Calendar
  },
  {
    id: 'workers',
    get label() { return t('远程工作机') },
    get description() { return t('SSH 自动部署轻量 Worker 节点') },
    icon: Server
  },
  {
    id: 'remote',
    get label() { return t('远程访问') },
    get description() { return t('Android 远程客户端与安全配对') },
    icon: Smartphone
  }
]

export function SettingsModal({
  isOpen,
  initialSection = 'agents',
  onClose,
  onReplayGuide,
  onSaved
}: SettingsModalProps) {
  const [activeSection, setActiveSection] = useState<SettingsSection>(initialSection)
  const [customPrompt, setCustomPrompt] = useState('')
  const [showCustomPrompt, setShowCustomPrompt] = useState(false)

  const [calendars, setCalendars] = useState<CalendarMeta[]>([])
  const [calendarsLoaded, setCalendarsLoaded] = useState(false)
  const [includedCalendars, setIncludedCalendars] = useState<string[]>([])
  const [initial, setInitial] = useState<AppSettings | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const paneRef = useRef<HTMLDivElement>(null)
  const discoveryRequest = useRef(0)
  const [modelFilter, setModelFilter] = useState('')
  const [defaultWriteCalendar, setDefaultWriteCalendar] = useState('')
  const [notifyOnReplyComplete, setNotifyOnReplyComplete] = useState(true)
  const [closeToTrayOnClose, setCloseToTrayOnClose] = useState(true)
  const [dailyBudgetLimited, setDailyBudgetLimited] = useState(true)
  const [dailyBudgetInput, setDailyBudgetInput] = useState('15')

  // Task execution agents config
  const [agentStatuses, setAgentStatuses] = useState<AgentStatusInfo[]>([])
  const [agentsLoaded, setAgentsLoaded] = useState(false)
  const [enabledAgents, setEnabledAgents] = useState<Record<ToolType, boolean>>(
    () => agentDefaults(true)
  )
  const [agentCommands, setAgentCommands] = useState<Partial<Record<ToolType, string>>>({})
  const [agentModes, setAgentModes] = useState<Record<ToolType, AgentInteractionMode>>(
    () => agentDefaults<AgentInteractionMode>('chat')
  )
  const [expandedAgent, setExpandedAgent] = useState<ToolType | null>(null)
  const [refreshingAgents, setRefreshingAgents] = useState(false)
  const detectionRequest = useRef(0)

  // Unified AI Providers (API Key + Coding Plan)
  const [llmProviders, setLlmProviders] = useState<LlmProviderConfig[]>([])
  const [defaultModel, setDefaultModel] = useState<{ providerId: string; model: string } | null>(null)
  const [pickingPreset, setPickingPreset] = useState(false)
  const [editor, setEditor] = useState<ProviderEditorState | null>(null)
  const [discoveringModels, setDiscoveringModels] = useState(false)
  const [discoveredModels, setDiscoveredModels] = useState<string[]>([])
  const [providerNotice, setProviderNotice] = useState<Parameters<typeof t> | null>(null)

  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | Parameters<typeof t> | null>(null)

  const editingProvider = activeSection === 'providers' && editor !== null
  const savedProvider = editor?.id ? llmProviders.find((p) => p.id === editor.id) : undefined
  const originChanged = Boolean(
    editor && savedProvider?.hasApiKey &&
    URL.parse(savedProvider.baseUrl)?.origin !== URL.parse(editor.baseUrl)?.origin
  )
  const canReuseKey = Boolean(savedProvider?.hasApiKey && !originChanged)
  const needsNewKey = originChanged && !editor?.apiKeyInput.trim()

  const calendarsChanged = Boolean(initial &&
    (includedCalendars.length !== initial.includedCalendars.length ||
      includedCalendars.some(name => !initial.includedCalendars.includes(name))))
  const agentsChanged = Boolean(initial && TOOL_ORDER.some(tool =>
    enabledAgents[tool] !== (initial.enabledAgents?.[tool] ?? true) ||
    (agentCommands[tool]?.trim() || '') !== (initial.agentCommands?.[tool] || '')))
  const modelChanged = defaultModel && (initial?.activeLlmProviderId !== defaultModel.providerId ||
    initial?.activeLlmModel !== defaultModel.model)
  const agentModesChanged = Boolean(
    initial && TOOL_ORDER.some(tool => agentModes[tool] !== (initial.agentModes?.[tool] ?? 'chat'))
  )
  const initialDailyBudget = initial ? (initial.dailyDispatchBudgetUsd === undefined ? 15 : initial.dailyDispatchBudgetUsd) : 15
  const parsedDailyBudget = dailyBudgetLimited ? Number(dailyBudgetInput.trim()) : null
  const normalizedDailyBudget =
    parsedDailyBudget === null
      ? null
      : Number.isFinite(parsedDailyBudget)
        ? Number(parsedDailyBudget.toFixed(2))
        : Number.NaN
  const dailyBudgetChanged = Boolean(
    initial && (
      (initialDailyBudget === null) !== !dailyBudgetLimited ||
      (dailyBudgetLimited && normalizedDailyBudget !== initialDailyBudget)
    )
  )
  const dirty = Boolean(initial && (calendarsChanged || agentsChanged || modelChanged || agentModesChanged ||
    dailyBudgetChanged ||
    customPrompt !== initial.customPrompt || defaultWriteCalendar !== (initial.defaultWriteCalendar ?? '') ||
    notifyOnReplyComplete !== (initial.notifyOnReplyComplete ?? true) ||
    closeToTrayOnClose !== (initial.closeToTrayOnClose ?? true)))

  const editorStart = useRef<ProviderEditorState | null>(null)
  const editorDirty = editor && editorStart.current && (
    editor.name !== editorStart.current.name || editor.authMode !== editorStart.current.authMode ||
    editor.baseUrl !== editorStart.current.baseUrl || editor.apiKeyInput || editor.modelDraft ||
    JSON.stringify(editor.models) !== JSON.stringify(editorStart.current.models)
  )

  const clearDiscovery = () => {
    discoveryRequest.current += 1
    setDiscoveringModels(false)
    setDiscoveredModels([])
    setModelFilter('')
    setProviderNotice(null)
  }

  const handleClose = () => {
    if (saving) return
    if ((dirty || editorDirty) && !window.confirm(t('放弃尚未保存的设置并关闭？'))) return
    onClose()
  }

  const handleCancel = () => {
    if (saving) return
    if (editingProvider) {
      if (editorDirty && !window.confirm(t('放弃本次提供商编辑？'))) return
      setEditor(null)
      clearDiscovery()
      setError(null)
    } else if (activeSection === 'providers' && pickingPreset) {
      setPickingPreset(false)
    } else {
      handleClose()
    }
  }

  const onCancelRef = useRef(handleCancel)
  onCancelRef.current = handleCancel

  useLayoutEffect(() => {
    if (!isOpen) return
    const opener = document.activeElement
    formRef.current?.querySelector<HTMLButtonElement>(`[data-settings-section="${initialSection}"]`)?.focus()
    return () => {
      if (opener instanceof HTMLElement) opener.focus({ preventScroll: true })
    }
  }, [isOpen, initialSection])

  useEffect(() => {
    setEditor(null)
    if (!isOpen) {
      editorStart.current = null
      return
    }
    let cancelled = false
    setActiveSection(initialSection)
    setInitial(null)
    setDefaultModel(null)
    setAgentStatuses([])
    setCalendars([])
    setExpandedAgent(null)
    setLoading(true)
    setError(null)
    setProviderNotice(null)
    setPickingPreset(false)
    clearDiscovery()
    setCalendarsLoaded(false)
    setAgentsLoaded(false)

    void window.api
      .getSettings()
      .then((settings) => {
        if (cancelled) return
        setCustomPrompt(settings.customPrompt)
        setShowCustomPrompt(Boolean(settings.customPrompt.trim()))
        setIncludedCalendars(settings.includedCalendars)
        setInitial(settings)
        setDefaultWriteCalendar(settings.defaultWriteCalendar ?? '')
        setNotifyOnReplyComplete(settings.notifyOnReplyComplete ?? true)
        setCloseToTrayOnClose(settings.closeToTrayOnClose ?? true)
        const savedBudget = settings.dailyDispatchBudgetUsd === undefined ? 15 : settings.dailyDispatchBudgetUsd
        setDailyBudgetLimited(savedBudget !== null)
        setDailyBudgetInput(String(savedBudget ?? 15))
        const nextEnabled = { ...agentDefaults(true), ...(settings.enabledAgents ?? {}) }
        setEnabledAgents(nextEnabled)
        setAgentCommands(settings.agentCommands ?? {})
        setAgentModes({ ...agentDefaults<AgentInteractionMode>('chat'), ...(settings.agentModes ?? {}) })
        setLlmProviders(settings.llmProviders ?? [])
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
      discoveryRequest.current += 1
      detectionRequest.current += 1
    }
  }, [isOpen, initialSection])

  // Lazy-load agent CLI detection only when viewing the "任务执行智能体" tab
  useEffect(() => {
    if (!isOpen || !initial || activeSection !== 'agents' || agentsLoaded) return
    let cancelled = false
    setRefreshingAgents(true)
    void window.api
      .getAgentStatuses()
      .then((statuses) => {
        if (!cancelled) setAgentStatuses(statuses)
      })
      .catch(err => {
        if (!cancelled) setError(err instanceof Error ? err.message : t('检测失败，请重试'))
      })
      .finally(() => {
        // Mark loaded last. It triggers this effect's cleanup.
        if (!cancelled) {
          setRefreshingAgents(false)
          setAgentsLoaded(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [isOpen, activeSection, agentsLoaded, initial])

  // Lazy-load macOS calendars (EventKit) ONLY when the user opens the "日历同步" tab
  useEffect(() => {
    if (!isOpen || !initial || activeSection !== 'calendar' || calendarsLoaded) return
    let cancelled = false
    void window.api
      .listCalendars()
      .then((calendars) => {
        if (!cancelled) {
          setCalendars(calendars)
          setCalendarsLoaded(true)
        }
      })
      .catch(() => {
        if (!cancelled) setCalendarsLoaded(true)
      })
    return () => {
      cancelled = true
    }
  }, [isOpen, activeSection, calendarsLoaded, initial])

  useEffect(() => {
    if (!isOpen) return
    const handleEsc = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) onCancelRef.current()
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        e.stopPropagation()
        if (!e.repeat) formRef.current?.requestSubmit()
      }
    }
    // Settings opened via the native menu can sit above another drawer's window shortcuts.
    document.addEventListener('keydown', handleEsc)
    return () => document.removeEventListener('keydown', handleEsc)
  }, [isOpen])

  useEffect(() => {
    if (isOpen && (error || providerNotice)) paneRef.current?.scrollTo({ top: 0 })
  }, [error, providerNotice, isOpen])

  if (!isOpen) return null

  const toggleCalendar = (name: string) => {
    setIncludedCalendars((prev) =>
      prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]
    )
  }

  const handleRefreshAgentDetection = async () => {
    const request = ++detectionRequest.current
    setRefreshingAgents(true)
    setError(null)
    try {
      const statuses = await window.api.getAgentStatuses(agentCommands)
      if (request === detectionRequest.current) setAgentStatuses(statuses)
    } catch (err) {
      if (request === detectionRequest.current) setError(err instanceof Error ? err.message : t('未能检测智能体'))
    } finally {
      if (request === detectionRequest.current) setRefreshingAgents(false)
    }
  }

  const startEditing = (draft: ProviderEditorState) => {
    clearDiscovery()
    setError(null)
    setPickingPreset(false)
    editorStart.current = draft
    setEditor(draft)
    // Returning to a draft via the sidebar must not steal focus from its arrow keys.
    const field = draft.id || !draft.name ? '#provider-name' : '#provider-key'
    requestAnimationFrame(() => formRef.current?.querySelector<HTMLInputElement>(field)?.focus())
  }

  const handleDiscoverModels = async () => {
    if (!editor) return
    clearDiscovery()
    const request = discoveryRequest.current
    setDiscoveringModels(true)
    setError(null)
    setProviderNotice(null)
    try {
      const res = await window.api.discoverLlmModels({
        providerId: editor.id,
        baseUrl: editor.baseUrl,
        apiKey: editor.apiKeyInput.trim() || undefined
      })
      if (request !== discoveryRequest.current) return
      if (!res.ok) {
        setError(res.error || t('未能拉取到模型列表'))
      } else {
        setDiscoveredModels(res.models)
        if (!res.models.length) setError(['接口未返回模型，可手动输入模型 ID'])
        else requestAnimationFrame(() => paneRef.current?.querySelector('[data-discovered-models]')?.scrollIntoView({ block: 'nearest' }))
      }
    } catch (err) {
      if (request === discoveryRequest.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (request === discoveryRequest.current) setDiscoveringModels(false)
    }
  }

  const applyProviderChanges = (saved: AppSettings) => {
    const providers = saved.llmProviders ?? []
    setLlmProviders(providers)
    setInitial(prev => prev && {
      ...prev, activeLlmProviderId: saved.activeLlmProviderId, activeLlmModel: saved.activeLlmModel
    })
    if (defaultModel && !providers.some(p => p.id === defaultModel.providerId && p.enabled &&
      p.hasApiKey && p.models.includes(defaultModel.model))) setDefaultModel(null)
    useSettingsStore.getState().applySettingsUpdate(saved)
  }

  const handleSaveProvider = async () => {
    if (!editor) return
    setError(null)
    setProviderNotice(null)

    const cleanName = editor.name.trim()
    const cleanBaseUrl = editor.baseUrl.trim()
    const finalModels = [...new Set([...editor.models, ...parseModelIds(editor.modelDraft)])]

    if (!cleanName) {
      formRef.current?.querySelector<HTMLInputElement>('#provider-name')?.focus()
      setError(['请填写提供商名称'])
      return
    }
    if (!providerEndpoint(cleanBaseUrl)) {
      formRef.current?.querySelector<HTMLInputElement>('#provider-url')?.focus()
      setError(['请使用不含账号、密码、查询参数或片段的 HTTP 或 HTTPS 接口地址'])
      return
    }
    if (!canReuseKey && !editor.apiKeyInput.trim()) {
      formRef.current?.querySelector<HTMLInputElement>('#provider-key')?.focus()
      setError(['请填写 API Key / Coding Plan 密钥'])
      return
    }
    if (finalModels.length === 0) {
      setError(['请至少添加一个模型 ID（可手动输入或点击「自动拉取模型」）'])
      return
    }

    setSaving(true)
    discoveryRequest.current += 1
    setDiscoveringModels(false)
    try {
      const updated = await window.api.saveLlmProvider({
        id: editor.id,
        presetId: editor.presetId,
        name: cleanName,
        authMode: editor.authMode,
        baseUrl: cleanBaseUrl,
        models: finalModels,
        apiKey: editor.apiKeyInput.trim() ? editor.apiKeyInput.trim() : undefined,
        enabled: editor.enabled
      })
      applyProviderChanges(updated)
      setEditor(null)
      clearDiscovery()
      setProviderNotice(['已保存提供商「{0}」（{1} 个模型）', cleanName, finalModels.length])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleToggleProviderEnabled = async (prov: LlmProviderConfig) => {
    if (saving) return
    setSaving(true)
    setProviderNotice(null)
    setError(null)
    try {
      const updated = await window.api.saveLlmProvider({
        id: prov.id,
        presetId: prov.presetId,
        name: prov.name,
        authMode: prov.authMode,
        baseUrl: prov.baseUrl,
        models: prov.models,
        enabled: !prov.enabled
      })
      applyProviderChanges(updated)
      setProviderNotice([prov.enabled ? '已停用「{0}」' : '已启用「{0}」', prov.name])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleDeleteProvider = async (prov: LlmProviderConfig) => {
    if (saving || !window.confirm(t('删除提供商「{0}」及其本地密钥？此操作无法撤销。', prov.name))) return
    setSaving(true)
    setError(null)
    setProviderNotice(null)
    try {
      const updated = await window.api.deleteLlmProvider(prov.id)
      applyProviderChanges(updated)
      setProviderNotice(['已移除提供商「{0}」', prov.name])
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving || loading || !initial) return
    if (editingProvider) {
      await handleSaveProvider()
      return
    }
    if (editorDirty) {
      setActiveSection('providers')
      setError(['请先保存或取消正在编辑的提供商，其他设置会保留。'])
      return
    }
    if (dailyBudgetLimited && (!Number.isFinite(normalizedDailyBudget) || normalizedDailyBudget! < 1 || normalizedDailyBudget! > 100_000)) {
      setActiveSection('budget')
      setError(['每日预算上限需为 1 至 100000 之间的数字'])
      return
    }
    setSaving(true)
    setError(null)
    try {
      const saved = await useSettingsStore.getState().saveSettings({
        customPrompt,
        includedCalendars,
        defaultWriteCalendar,
        notifyOnReplyComplete,
        closeToTrayOnClose,
        ...(dailyBudgetChanged ? { dailyDispatchBudgetUsd: normalizedDailyBudget } : {}),
        ...(agentsChanged ? { enabledAgents, agentCommands } : {}),
        agentModes,
        ...(modelChanged && defaultModel ? {
          activeLlmProviderId: defaultModel.providerId,
          activeLlmModel: defaultModel.model
        } : {})
      })

      onSaved(saved, calendarsChanged || agentsChanged || agentModesChanged)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 bg-black/35 flex items-center justify-center p-4"
      onClick={handleClose}
    >
      <form
        ref={formRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('应用设置')}
        onSubmit={handleSubmit}
        onKeyDown={e => {
          if (e.key !== 'Tab') return
          const controls = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(
            'button:enabled, input:enabled, select:enabled, textarea:enabled'
          )).filter(el => !el.closest('[inert]') && el.checkVisibility())
          const first = controls[0]
          const last = controls.at(-1)
          if (e.target === (e.shiftKey ? first : last)) {
            e.preventDefault()
            ;(e.shiftKey ? last : first)?.focus()
          }
        }}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-[780px] h-[590px] max-h-[90vh] bg-white rounded-xl shadow-2xl border border-[#DEE0E3] flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 py-3.5 border-b border-[#DEE0E3] flex items-center justify-between shrink-0">
          <div className="flex items-center gap-2">
            <Settings className="w-4 h-4 text-[#245BDB]" />
            <h2 className="text-[14px] font-semibold text-[#1F2329]">{t('应用设置')}</h2>
          </div>
          <label className="ml-auto mr-3 flex items-center gap-2 text-xs text-[#646A73]">
            {t('语言')}
            <select
              value={getLanguagePreference()}
              onChange={async e => {
                try {
                  const result = await window.api.language(e.currentTarget.value as LanguagePreference)
                  setLanguagePreference(result.preference)
                } catch {
                  setError(['无法保存语言设置'])
                }
              }}
              className="h-7 px-2 bg-white border border-[#DEE0E3] rounded-md text-[#1F2329] outline-none focus:border-[#3370FF] cursor-pointer"
            >
              <option value="system">{t('跟随系统')}</option>
              <option lang="zh-CN" value="zh-CN">简体中文</option>
              <option lang="en" value="en">English</option>
            </select>
          </label>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('关闭设置')}
            className="p-1 text-[#646A73] hover:text-[#1F2329] hover:bg-[#F5F6F7] rounded-md cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body: Left Menu + Right Content */}
        <div inert={saving} className="flex-1 flex min-h-0 overflow-hidden">
          {/* Left Navigation */}
          <nav
            aria-label={t('设置分类')}
            onKeyDown={e => moveMenuFocus(e, 'vertical')?.click()}
            className="w-[172px] shrink-0 overflow-y-auto bg-[#FAFBFC] border-r border-[#EBEDF0] px-2 py-3 space-y-0.5">
            {SETTINGS_NAV_ITEMS.map((item) => {
              const Icon = item.icon
              const active = activeSection === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  data-settings-section={item.id}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => {
                    if (active) return
                    if (editingProvider) {
                      discoveryRequest.current += 1
                      setDiscoveringModels(false)
                    }
                    paneRef.current?.scrollTo({ top: 0 })
                    setActiveSection(item.id)
                    if (initial) setError(null)
                    setProviderNotice(null)
                  }}
                  title={item.description}
                  aria-description={item.description}
                  className={`w-full h-9 text-left px-2.5 rounded-md flex items-center gap-2.5 text-[13px] font-medium transition-colors cursor-pointer ${
                    active ? 'bg-[#E6EAF2] text-primary' : 'text-[#4E5969] hover:bg-[#EFF1F4] hover:text-text-primary'
                  }`}
                >
                  <Icon className="size-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </button>
              )
            })}
            {onReplayGuide && <button type="button"
              className="mt-4 w-full px-2.5 py-2 flex items-center gap-2 rounded-md text-left text-[12px] text-primary hover:bg-[#EBF2FF]"
              onClick={() => {
                if (saving || ((dirty || editorDirty) && !window.confirm(t('放弃尚未保存的更改并关闭？')))) return
                onReplayGuide()
              }}>
              <CircleHelp size={16} className="shrink-0" />{t('重新查看新手引导')}
            </button>}
          </nav>

          {/* Right Pane */}
          <div ref={paneRef} className="flex-1 overflow-y-auto p-5 text-xs">
            {error && (
              <div role="alert" className="mb-4 p-2.5 rounded-md bg-[#FEF3F2] border border-[#FECDCA] text-[#B42318]">
                {typeof error === 'string' ? error : t(...error)}
              </div>
            )}

            {providerNotice && (
              <div role="status" className="mb-4 p-2.5 rounded-md bg-[#EBF2FF] border border-[#C9DCFF] text-[#245BDB]">
                {t(...providerNotice)}
              </div>
            )}

            {loading ? (
              <div className="h-full flex items-center justify-center text-[#8F959E]">
                {t('加载设置中...')}
              </div>
            ) : !initial ? null : activeSection === 'agents' ? (
              <AgentsSettingsSection
                agentStatuses={agentStatuses}
                enabledAgents={enabledAgents}
                agentCommands={agentCommands}
                agentModes={agentModes}
                expandedAgent={expandedAgent}
                refreshingAgents={refreshingAgents}
                onRefreshAgentDetection={() => void handleRefreshAgentDetection()}
                onSetExpandedAgent={setExpandedAgent}
                onSetEnabledAgents={setEnabledAgents}
                onSetAgentCommands={setAgentCommands}
                onSetAgentModes={setAgentModes}
              />
            ) : activeSection === 'providers' ? (
              <ProvidersSettingsSection
                initial={initial}
                llmProviders={llmProviders}
                defaultModel={defaultModel}
                onSetDefaultModel={setDefaultModel}
                pickingPreset={pickingPreset}
                onSetPickingPreset={setPickingPreset}
                editor={editor}
                onSetEditor={setEditor}
                editingProvider={editingProvider}
                originChanged={originChanged}
                canReuseKey={canReuseKey}
                needsNewKey={needsNewKey}
                discoveringModels={discoveringModels}
                discoveredModels={discoveredModels}
                modelFilter={modelFilter}
                onSetModelFilter={setModelFilter}
                customPrompt={customPrompt}
                onSetCustomPrompt={setCustomPrompt}
                showCustomPrompt={showCustomPrompt}
                onSetShowCustomPrompt={setShowCustomPrompt}
                onClearDiscovery={clearDiscovery}
                onClearError={() => setError(null)}
                onSetProviderNotice={setProviderNotice}
                onStartEditing={startEditing}
                onDiscoverModels={() => void handleDiscoverModels()}
                onToggleProviderEnabled={(prov) => void handleToggleProviderEnabled(prov)}
                onDeleteProvider={(prov) => void handleDeleteProvider(prov)}
              />
            ) : activeSection === 'workers' ? (
              <RemoteWorkersSettingsSection />
            ) : activeSection === 'remote' ? (
              <RemoteAccessSettingsSection />
            ) : (
              <GeneralAndCalendarSettingsSection
                section={activeSection}
                notifyOnReplyComplete={notifyOnReplyComplete}
                onChangeNotifyOnReplyComplete={setNotifyOnReplyComplete}
                closeToTrayOnClose={closeToTrayOnClose}
                onChangeCloseToTrayOnClose={setCloseToTrayOnClose}
                dailyBudgetLimited={dailyBudgetLimited}
                dailyBudgetInput={dailyBudgetInput}
                onChangeDailyBudgetLimited={setDailyBudgetLimited}
                onChangeDailyBudgetInput={setDailyBudgetInput}
                calendars={calendars}
                calendarsLoaded={calendarsLoaded}
                includedCalendars={includedCalendars}
                initialIncludedCalendars={initial.includedCalendars}
                defaultWriteCalendar={defaultWriteCalendar}
                onChangeDefaultWriteCalendar={setDefaultWriteCalendar}
                onChangeIncludedCalendars={setIncludedCalendars}
                onToggleCalendar={toggleCalendar}
                onRetryLoadCalendars={() => setCalendarsLoaded(false)}
              />
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 bg-[#FAFBFD] border-t border-[#DEE0E3] flex items-center justify-end gap-2 shrink-0">
          <button
            type="button"
            onClick={handleCancel}
            className="h-[32px] px-3.5 text-xs font-medium text-[#646A73] bg-white hover:bg-[#F5F6F7] border border-[#DEE0E3] rounded-md cursor-pointer"
          >
            {editingProvider ? t('取消编辑') : activeSection === 'providers' && pickingPreset ? t('返回') : dirty ? t('取消') : t('关闭')}
          </button>
          <button
            type="submit"
            title={isMacPlatform() ? t('保存 (⌘S)') : t('保存 (Ctrl+S)')}
            disabled={!initial || loading || saving || (editingProvider && needsNewKey)}
            className="h-[32px] px-4 text-xs font-medium text-white bg-[#245BDB] hover:bg-[#3370FF] disabled:opacity-60 rounded-md transition-colors cursor-pointer"
          >
            {saving ? t('保存中...') : editingProvider ? t('保存提供商') : t('保存设置')}
          </button>
        </div>
      </form>
    </div>
  )
}
