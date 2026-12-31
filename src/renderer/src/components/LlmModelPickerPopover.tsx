import { getLocale, subscribeLanguage, t } from '../../../shared/i18n'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import {
  Check,
  ChevronDown,
  Clock,
  KeyRound,
  Plus,
  Search,
  Star
} from 'lucide-react'
import {
  AGENT_DEFAULT_MODEL_ID,
  parseAgentProviderId,
  supportsCli,
  toAgentProviderId,
  type CliAgentTool
} from '../../../shared/agents'
import { findLlmPresetById } from '../../../shared/llm-provider-presets'
import type { AgentLaunchOption, AgentLauncherTool, LlmProviderConfig } from '../../../shared/types'
import { TOOL_META } from '../utils/ui-tokens'
import { AgentLogo } from './AgentLauncherPicker'
import { ProviderBrandIcon } from './ProviderBrandIcon'

export interface LlmModelPickerPopoverProps {
  providers: LlmProviderConfig[]
  agentOptions?: AgentLaunchOption[]
  selectedProviderId: string
  selectedModel: string
  loading?: boolean
  hideAddProvider?: boolean
  onSelect: (providerId: string, model: string) => void
  onAddProvider: () => void
}

interface ModelRowItem {
  id: string
  sectionId: string
  providerId: string
  presetId?: string
  agentTool?: AgentLauncherTool
  providerName: string
  model: string
  displayModel: string
  showProviderIcon: boolean
}

const FAVORITES_KEY = 'calcode.llm-model-picker.favorites.v1'
const RECENTS_KEY = 'calcode.llm-model-picker.recents.v1'
const MAX_RECENTS = 4

function readSavedKeys(storageKey: string): string[] {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

function writeSavedKeys(storageKey: string, keys: string[]): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(keys))
  } catch {
    // Ignore storage error
  }
}

function toModelKey(providerId: string, model: string): string {
  return `${providerId}::${model}`
}

function getProviderRailLabel(provider: LlmProviderConfig): string {
  const preset = findLlmPresetById(provider.presetId)
  if (preset && preset.id !== 'custom') {
    return preset.shortLabel
  }
  return provider.name.slice(0, 4)
}

function formatAgentModelLabel(model: string): string {
  return !model || model === AGENT_DEFAULT_MODEL_ID ? t('默认模型') : model
}

function agentModelsList(agent: AgentLaunchOption): string[] {
  return agent.models.length > 0 ? agent.models : [AGENT_DEFAULT_MODEL_ID]
}

interface PopoverGeometry {
  left: number
  bottom: number
  width: number
  maxHeight: number
}

function computeModelPopoverGeometry(trigger: HTMLElement | null): PopoverGeometry {
  const vw = window.innerWidth || 1024
  const vh = window.innerHeight || 768
  const margin = 12
  const width = Math.min(390, Math.max(240, vw - margin * 2))
  if (!trigger) {
    return { left: margin, bottom: margin, width, maxHeight: Math.max(240, vh - margin * 2) }
  }
  const rect = trigger.getBoundingClientRect()
  const left = Math.max(margin, Math.min(rect.left, vw - width - margin))
  const bottom = Math.max(margin, vh - rect.top + 8)
  const availableAbove = rect.top > 0 ? rect.top - margin - 8 : vh - margin * 2
  const maxHeight = Math.max(220, Math.min(440, availableAbove))
  return { left, bottom, width, maxHeight }
}

/**
 * Scroll `child` within `container` only, avoiding `Element.scrollIntoView()` which
 * propagates up ancestor `overflow: hidden` containers in Chromium and shifts the page.
 */
function scrollChildInContainer(
  container: HTMLElement | null,
  child: HTMLElement | null,
  mode: 'start' | 'nearest',
  behavior: ScrollBehavior = 'auto'
): void {
  if (!container || !child) return
  const cRect = container.getBoundingClientRect()
  const elRect = child.getBoundingClientRect()
  const relTop = elRect.top - cRect.top + container.scrollTop
  if (mode === 'start') {
    const targetTop = Math.max(0, relTop - 4)
    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top: targetTop, behavior })
    } else {
      container.scrollTop = targetTop
    }
    return
  }
  const relBottom = relTop + elRect.height
  const viewTop = container.scrollTop
  const viewBottom = viewTop + container.clientHeight
  if (relTop < viewTop) {
    container.scrollTop = Math.max(0, relTop)
  } else if (relBottom > viewBottom) {
    container.scrollTop = Math.max(0, relBottom - container.clientHeight)
  }
}

export const LlmModelPickerPopover = memo(function LlmModelPickerPopover({
  providers,
  agentOptions = [],
  selectedProviderId,
  selectedModel,
  loading = false,
  hideAddProvider = false,
  onSelect,
  onAddProvider
}: LlmModelPickerPopoverProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [favorites, setFavorites] = useState<string[]>(() => readSavedKeys(FAVORITES_KEY))
  const [recents, setRecents] = useState<string[]>(() => readSavedKeys(RECENTS_KEY))
  const [cursorIndex, setCursorIndex] = useState(0)
  const [activeSectionId, setActiveSectionId] = useState('')

  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const sectionNodesRef = useRef<Record<string, HTMLDivElement | null>>({})
  const [popoverGeom, setPopoverGeom] = useState<PopoverGeometry>(() =>
    computeModelPopoverGeometry(null)
  )

  const configuredProviders = useMemo(
    () => providers.filter((p) => p.enabled && p.models.length > 0),
    [providers]
  )

  const detectedAgents = useMemo(
    () =>
      agentOptions.filter(
        (a): a is AgentLaunchOption & { tool: CliAgentTool } =>
          a.enabled && a.detected && supportsCli(a.tool)
      ),
    [agentOptions]
  )

  const activeAgent = useMemo(() => {
    const tool = parseAgentProviderId(selectedProviderId)
    if (!tool) return null
    return detectedAgents.find((a) => a.tool === tool) ?? null
  }, [detectedAgents, selectedProviderId])

  const activeProvider = useMemo(() => {
    if (activeAgent) return null
    return (
      configuredProviders.find((p) => p.id === selectedProviderId) ??
      configuredProviders.find((p) => p.hasApiKey) ??
      configuredProviders[0] ??
      null
    )
  }, [activeAgent, configuredProviders, selectedProviderId])

  const fallbackAgent = useMemo(
    () => (!activeAgent && !activeProvider ? detectedAgents[0] ?? null : null),
    [activeAgent, activeProvider, detectedAgents]
  )

  const effectiveAgent = activeAgent ?? fallbackAgent
  const effectiveSelectedProviderId = effectiveAgent
    ? toAgentProviderId(effectiveAgent.tool)
    : activeProvider?.id ?? ''
  const effectiveSelectedModel = effectiveAgent
    ? selectedModel || effectiveAgent.defaultModel || agentModelsList(effectiveAgent)[0]
    : selectedModel || activeProvider?.models[0] || ''

  const hasMissingKeyProviders = useMemo(
    () => configuredProviders.some((p) => !p.hasApiKey),
    [configuredProviders]
  )

  useLayoutEffect(() => {
    if (!open) return
    const updatePosition = () => {
      setPopoverGeom(computeModelPopoverGeometry(triggerRef.current))
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (rootRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return
      }
      setOpen(false)
    }
    const onDocKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener('mousedown', onOutsideClick)
    document.addEventListener('keydown', onDocKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onOutsideClick)
      document.removeEventListener('keydown', onDocKeyDown, true)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    setQuery('')
    setCursorIndex(0)
    const raf = requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(raf)
  }, [open])

  const locale = useSyncExternalStore(subscribeLanguage, getLocale, getLocale)
  const { groupedSections, flatRows, railSections } = useMemo(() => {
    const keyword = query.trim().toLowerCase()
    const favSet = new Set(favorites)

    const resolveKeyedRow = (compositeKey: string, sectionId: string): ModelRowItem | null => {
      const sepIdx = compositeKey.indexOf('::')
      if (sepIdx === -1) return null
      const provId = compositeKey.slice(0, sepIdx)
      const model = compositeKey.slice(sepIdx + 2)

      const agentTool = parseAgentProviderId(provId)
      if (agentTool) {
        const matchedAgent = detectedAgents.find((a) => a.tool === agentTool)
        if (!matchedAgent) return null
        const models = agentModelsList(matchedAgent)
        if (!models.includes(model)) return null
        const displayModel = formatAgentModelLabel(model)
        if (
          keyword &&
          !model.toLowerCase().includes(keyword) &&
          !displayModel.toLowerCase().includes(keyword) &&
          !matchedAgent.label.toLowerCase().includes(keyword) &&
          !matchedAgent.tool.toLowerCase().includes(keyword)
        ) {
          return null
        }
        return {
          id: `${sectionId}::${compositeKey}`,
          sectionId,
          providerId: provId,
          agentTool,
          providerName: matchedAgent.label,
          model,
          displayModel,
          showProviderIcon: true
        }
      }

      const matched = configuredProviders.find((p) => p.id === provId)
      if (!matched || !matched.models.includes(model)) return null
      if (
        keyword &&
        !model.toLowerCase().includes(keyword) &&
        !matched.name.toLowerCase().includes(keyword) &&
        !matched.presetId.toLowerCase().includes(keyword)
      ) {
        return null
      }
      return {
        id: `${sectionId}::${compositeKey}`,
        sectionId,
        providerId: matched.id,
        presetId: matched.presetId,
        providerName: matched.name,
        model,
        displayModel: model,
        showProviderIcon: true
      }
    }

    const sections: Array<{
      id: string
      title: string
      provider?: LlmProviderConfig
      agent?: AgentLaunchOption
      items: ModelRowItem[]
    }> = []

    const recentItems = recents
      .filter((k) => !favSet.has(k))
      .map((k) => resolveKeyedRow(k, 'recents'))
      .filter((r): r is ModelRowItem => Boolean(r))
    if (recentItems.length > 0) {
      sections.push({ id: 'recents', title: t('最近'), items: recentItems })
    }

    const favItems = favorites
      .map((k) => resolveKeyedRow(k, 'favorites'))
      .filter((r): r is ModelRowItem => Boolean(r))
    if (favItems.length > 0) {
      sections.push({ id: 'favorites', title: t('收藏'), items: favItems })
    }

    for (const provider of configuredProviders) {
      const items = provider.models
        .filter((model) => {
          if (!keyword) return true
          return (
            model.toLowerCase().includes(keyword) ||
            provider.name.toLowerCase().includes(keyword) ||
            provider.presetId.toLowerCase().includes(keyword)
          )
        })
        .map<ModelRowItem>((model) => ({
          id: `${provider.id}::${model}`,
          sectionId: provider.id,
          providerId: provider.id,
          presetId: provider.presetId,
          providerName: provider.name,
          model,
          displayModel: model,
          showProviderIcon: false
        }))
      if (items.length > 0) {
        sections.push({
          id: provider.id,
          title: provider.name,
          provider,
          items
        })
      }
    }

    for (const agent of detectedAgents) {
      const providerId = toAgentProviderId(agent.tool)
      const toolMeta = TOOL_META[agent.tool]
      const items = agentModelsList(agent)
        .filter((model) => {
          if (!keyword) return true
          const displayModel = formatAgentModelLabel(model)
          return (
            model.toLowerCase().includes(keyword) ||
            displayModel.toLowerCase().includes(keyword) ||
            agent.label.toLowerCase().includes(keyword) ||
            (toolMeta?.shortLabel.toLowerCase().includes(keyword) ?? false) ||
            agent.tool.toLowerCase().includes(keyword) ||
            'cli'.includes(keyword)
          )
        })
        .map<ModelRowItem>((model) => ({
          id: `${providerId}::${model}`,
          sectionId: providerId,
          providerId,
          agentTool: agent.tool,
          providerName: agent.label,
          model,
          displayModel: formatAgentModelLabel(model),
          showProviderIcon: false
        }))
      if (items.length > 0) {
        sections.push({
          id: providerId,
          title: agent.label,
          agent,
          items
        })
      }
    }

    const flat = sections.flatMap((s) => s.items)
    const rail = sections.map((s) => ({
      id: s.id,
      title: s.title,
      provider: s.provider,
      agent: s.agent
    }))
    return { groupedSections: sections, flatRows: flat, railSections: rail }
  }, [configuredProviders, detectedAgents, favorites, query, recents, locale])

  useEffect(() => {
    setCursorIndex((prev) => {
      if (flatRows.length === 0) return 0
      return Math.min(prev, flatRows.length - 1)
    })
  }, [flatRows.length])

  useEffect(() => {
    if (railSections.length > 0 && !railSections.some((s) => s.id === activeSectionId)) {
      setActiveSectionId(railSections[0].id)
    }
  }, [activeSectionId, railSections])

  const rowIndex = useMemo(() => new Map(flatRows.map((row, i) => [row.id, i])), [flatRows])

  const handleChoose = (providerId: string, model: string) => {
    const isAgent = Boolean(parseAgentProviderId(providerId))
    if (!isAgent && !configuredProviders.find(p => p.id === providerId)?.hasApiKey) {
      setOpen(false)
      onAddProvider()
      return
    }
    const composite = toModelKey(providerId, model)
    const nextRecents = [composite, ...recents.filter((k) => k !== composite)].slice(0, MAX_RECENTS)
    setRecents(nextRecents)
    writeSavedKeys(RECENTS_KEY, nextRecents)
    onSelect(providerId, model)
    setOpen(false)
  }

  const toggleFavorite = (e: React.MouseEvent, providerId: string, model: string) => {
    e.stopPropagation()
    const composite = toModelKey(providerId, model)
    const nextFavs = favorites.includes(composite)
      ? favorites.filter((k) => k !== composite)
      : [composite, ...favorites]
    setFavorites(nextFavs)
    writeSavedKeys(FAVORITES_KEY, nextFavs)
  }

  const jumpToSection = (sectionId: string) => {
    setActiveSectionId(sectionId)
    const node = sectionNodesRef.current[sectionId]
    scrollChildInContainer(listRef.current, node, 'start', 'smooth')
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      setOpen(false)
      triggerRef.current?.focus({ preventScroll: true })
      return
    }
    if (e.target !== inputRef.current || flatRows.length === 0) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = (cursorIndex + (e.key === 'ArrowDown' ? 1 : -1) + flatRows.length) % flatRows.length
      setCursorIndex(next)
      const targetRow = popoverRef.current?.querySelector<HTMLElement>(`[data-model-index="${next}"]`) ?? null
      scrollChildInContainer(listRef.current, targetRow, 'nearest')
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const row = flatRows[cursorIndex]
      if (row) handleChoose(row.providerId, row.model)
    }
  }

  if (configuredProviders.length === 0 && detectedAgents.length === 0) {
    if (loading) {
      return (
        <span className="h-7 px-2.5 rounded-lg text-[11.5px] font-medium inline-flex items-center bg-[#F2F4F7] text-[#646A73] min-w-0">
          <span className="truncate">{t('加载中…')}</span>
        </span>
      )
    }
    return (
      <button
        type="button"
        onClick={onAddProvider}
        title={t('点击前往「应用设置 → AI 提供商账户」添加 API Key 或 Coding Plan')}
        className="h-7 px-2.5 rounded-lg text-[11.5px] font-medium inline-flex items-center gap-1.5 bg-[#F2F4F7] hover:bg-[#EBF2FF] text-[#4E5969] hover:text-[#245BDB] border border-[#E5E7EB] hover:border-[#C9DCFF] transition-colors cursor-pointer min-w-0"
      >
        <KeyRound className="w-3 h-3 shrink-0" />
        <span className="truncate">{t('添加 AI 提供商')}</span>
      </button>
    )
  }

  return (
    <div ref={rootRef} className="relative min-w-0">
      <button
        type="button"
        ref={triggerRef}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className={`h-7 max-w-[min(270px,100%)] px-2 rounded-lg text-[12px] font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
          open
            ? 'bg-[#EBF2FF] text-[#245BDB]'
            : 'bg-[#F2F4F7] hover:bg-[#E6EAF2] text-[#1F2329]'
        }`}
        title={
          effectiveAgent
            ? `${effectiveAgent.label} (${t('本地 CLI')}) · ${formatAgentModelLabel(effectiveSelectedModel)}`
            : activeProvider
              ? activeProvider.hasApiKey
                ? `${activeProvider.name} · ${effectiveSelectedModel}`
                : t('{0} 需重新填写一次 API Key（已停用旧钥匙串）', activeProvider.name)
              : t('选择模型')
        }
      >
        {effectiveAgent ? (
          <AgentLogo tool={effectiveAgent.tool} size="w-3.5 h-3.5" />
        ) : activeProvider ? (
          <span className="shrink-0 text-[#4E5969]">
            <ProviderBrandIcon presetId={activeProvider.presetId} className="w-3.5 h-3.5" />
          </span>
        ) : null}
        <span className="truncate">
          {effectiveAgent
            ? formatAgentModelLabel(effectiveSelectedModel)
            : effectiveSelectedModel || t('选择模型')}
        </span>
        {activeProvider && !activeProvider.hasApiKey && (
          <span className="px-1 py-0 rounded text-[10.5px] font-medium bg-[#FEF3F2] text-[#B42318] border border-[#FECDCA] shrink-0">
            {t('需重填 Key')}
          </span>
        )}
        <ChevronDown
          className={`w-3 h-3 shrink-0 text-[#8F959E] transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={popoverRef}
            data-model-picker-popover=""
            onKeyDown={handleKeyDown}
            style={{
              position: 'fixed',
              left: popoverGeom.left,
              bottom: popoverGeom.bottom,
              width: popoverGeom.width,
              maxHeight: popoverGeom.maxHeight
            }}
            className="flex flex-col rounded-xl bg-white border border-[#DEE0E3] shadow-[0_14px_38px_-10px_rgba(31,35,41,0.2)] overflow-hidden z-[80]"
          >
            {/* Top Search Bar + Add New Provider */}
            <div className="h-[42px] px-3 border-b border-[#EBEDF0] flex items-center gap-2 bg-[#FAFBFD] shrink-0">
            <Search className="w-3.5 h-3.5 text-[#8F959E] shrink-0" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setCursorIndex(0)
              }}
              aria-label={t('搜索模型')}
              placeholder={t('搜索模型或本地智能体')}
              className="flex-1 min-w-0 bg-transparent text-[12px] text-[#1F2329] placeholder:text-[#8F959E] outline-none"
            />
            {!hideAddProvider && (
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  onAddProvider()
                }}
                className="shrink-0 inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[#4E5969] hover:text-[#245BDB] hover:bg-[#EBF2FF] transition-colors cursor-pointer"
              >
                <Plus className="w-3 h-3" />
                <span>{t('添加新提供商')}</span>
              </button>
            )}
          </div>

          {hasMissingKeyProviders && (
            <div className="px-3 py-2 bg-[#FEF3F2] border-b border-[#FECDCA] flex items-center justify-between gap-2 text-[11px] text-[#B42318]">
              <span className="truncate">
                {t('部分模型提供商尚未填写 API Key，请补充后启用')}
              </span>
              <button
                type="button"
                onClick={() => {
                  setOpen(false)
                  onAddProvider()
                }}
                className="shrink-0 px-2 py-0.5 rounded bg-white border border-[#FECDCA] text-[#B42318] hover:bg-[#FEE4E2] font-medium cursor-pointer"
              >
                {t('去填写')}
              </button>
            </div>
          )}

          {/* Two-column Body: Left Provider & Local Agent Rail + Right Model List */}
          <div className="flex flex-1 min-h-0 h-[320px] max-h-[39vh]">
            <div className="w-[56px] shrink-0 border-r border-[#EBEDF0] bg-[#F5F6F7] py-2 px-1 flex flex-col items-center gap-1 overflow-y-auto overscroll-contain">
              {railSections.map((sec, idx) => {
                const isActive = activeSectionId === sec.id
                const prev = idx > 0 ? railSections[idx - 1] : null
                const showAgentDivider = Boolean(sec.agent && prev && !prev.agent)
                const agentMeta = sec.agent ? TOOL_META[sec.agent.tool] : null

                return (
                  <div key={sec.id} className="w-full flex flex-col items-center">
                    {showAgentDivider && (
                      <div className="w-7 h-px bg-[#DEE0E3] my-1" />
                    )}
                    <button
                      type="button"
                      onClick={() => jumpToSection(sec.id)}
                      title={sec.agent ? `${sec.title} · ${t('本地 CLI')}` : sec.title}
                      className={`w-[44px] py-1.5 rounded-lg flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-[#E6EAF2] text-[#1F2329] shadow-2xs'
                          : 'text-[#646A73] hover:text-[#1F2329] hover:bg-[#EAECEF]'
                      }`}
                    >
                      {sec.id === 'recents' ? (
                        <Clock className="w-3.5 h-3.5" />
                      ) : sec.id === 'favorites' ? (
                        <Star className="w-3.5 h-3.5" />
                      ) : sec.provider ? (
                        <>
                          <ProviderBrandIcon
                            presetId={sec.provider.presetId}
                            className="w-3.5 h-3.5"
                          />
                          <span className="text-[9.5px] leading-tight font-medium truncate max-w-[40px]">
                            {getProviderRailLabel(sec.provider)}
                          </span>
                        </>
                      ) : sec.agent && agentMeta ? (
                        <>
                          <AgentLogo tool={sec.agent.tool} size="w-4 h-4" />
                          <span className="text-[9px] leading-tight font-medium truncate max-w-[42px]">
                            {agentMeta.shortLabel}
                          </span>
                        </>
                      ) : null}
                    </button>
                  </div>
                )
              })}
            </div>

            <div ref={listRef} className="flex-1 overflow-y-auto overscroll-contain py-1.5 px-1.5 bg-white">
              {groupedSections.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-[11.5px] text-[#8F959E] gap-2">
                  <span>{t('未找到匹配的模型')}</span>
                </div>
              ) : (
                groupedSections.map((section) => {
                  return (
                    <div
                      key={section.id}
                      ref={(el) => {
                        sectionNodesRef.current[section.id] = el
                      }}
                      className="mb-2 last:mb-0"
                    >
                      <div className="px-2 py-1 flex items-center justify-between gap-2 text-[11px] font-medium text-[#646A73]">
                        <span className="inline-flex items-center gap-1.5 min-w-0">
                          {section.id === 'recents' ? (
                            <Clock className="w-3 h-3 shrink-0" />
                          ) : section.id === 'favorites' ? (
                            <Star className="w-3 h-3 shrink-0" />
                          ) : section.provider ? (
                            <ProviderBrandIcon
                              presetId={section.provider.presetId}
                              className="w-3.5 h-3.5 shrink-0 text-[#4E5969]"
                            />
                          ) : section.agent ? (
                            <AgentLogo tool={section.agent.tool} size="w-3.5 h-3.5" />
                          ) : null}
                          <span className="truncate">{section.title}</span>
                        </span>
                        {section.provider ? (
                          <span
                            className={`text-[9.5px] px-1.5 py-0.2 rounded shrink-0 ${
                              section.provider.authMode === 'coding-plan'
                                ? 'bg-[#EBF2FF] text-[#245BDB]'
                                : 'bg-[#F2F3F5] text-[#646A73]'
                            }`}
                          >
                            {section.provider.authMode === 'coding-plan' ? 'Coding Plan' : 'API Key'}
                          </span>
                        ) : section.agent ? (
                          <span className="text-[9.5px] px-1.5 py-0.2 rounded shrink-0 bg-[#E6F4EA] text-[#16794C]">
                            {t('本地 CLI')}
                          </span>
                        ) : null}
                      </div>

                      <div className="space-y-0.5">
                        {section.items.map((row) => {
                          const flatIdx = rowIndex.get(row.id) ?? -1
                          const isCursor = flatIdx === cursorIndex
                          const isSelected =
                            row.providerId === effectiveSelectedProviderId &&
                            row.model === effectiveSelectedModel
                          const isFav = favorites.includes(toModelKey(row.providerId, row.model))

                          return (
                            <div
                              key={row.id}
                              data-model-index={flatIdx}
                              onMouseEnter={() => {
                                if (flatIdx >= 0) setCursorIndex(flatIdx)
                              }}
                              onClick={() => handleChoose(row.providerId, row.model)}
                              className={`group px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                                isSelected
                                  ? 'bg-[#EBF2FF] text-[#245BDB]'
                                  : isCursor
                                    ? 'bg-[#F2F4F7] text-[#1F2329]'
                                    : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                              }`}
                            >
                              <div className="flex items-center gap-2 min-w-0 flex-1">
                                {row.showProviderIcon && row.presetId && (
                                  <span className="shrink-0 text-[#4E5969]">
                                    <ProviderBrandIcon
                                      presetId={row.presetId}
                                      className="w-3.5 h-3.5"
                                    />
                                  </span>
                                )}
                                {row.showProviderIcon && row.agentTool && (
                                  <span className="shrink-0 inline-flex items-center" title={row.providerName}>
                                    <AgentLogo tool={row.agentTool} size="w-3.5 h-3.5" />
                                  </span>
                                )}
                                <span
                                  className={`text-[12px] truncate ${
                                    isSelected ? 'font-semibold' : 'font-normal'
                                  }`}
                                >
                                  {row.displayModel}
                                </span>
                              </div>

                              <div className="flex items-center gap-1 shrink-0">
                                {isSelected && <Check className="w-3.5 h-3.5 text-[#245BDB]" />}
                                <button
                                  type="button"
                                  aria-label={isFav ? t('取消收藏 {0}', row.displayModel) : t('收藏 {0}', row.displayModel)}
                                  onClick={(e) => toggleFavorite(e, row.providerId, row.model)}
                                  title={isFav ? t('取消收藏') : t('收藏模型')}
                                  className={`p-0.5 rounded transition-opacity cursor-pointer ${
                                    isFav
                                      ? 'text-[#D97706] opacity-100'
                                      : 'text-[#8F959E] opacity-0 focus-visible:opacity-100 group-hover:opacity-100 hover:text-[#1F2329]'
                                  }`}
                                >
                                  <Star className={`w-3 h-3 ${isFav ? 'fill-current' : ''}`} />
                                </button>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  )
                })
              )}
            </div>
          </div>

          {/* Bottom Shortcut Hint Bar (OpenChamber style) */}
          {!hideAddProvider && (
            <div className="h-[30px] px-3 border-t border-[#EBEDF0] bg-[#FAFBFD] flex items-center gap-4 text-[10.5px] text-[#8F959E] select-none shrink-0">
              <span>{t('↑↓ 导航')}</span>
              <span>{t('Enter 选择')}</span>
              <span>{t('Esc 关闭')}</span>
            </div>
          )}
          </div>,
          document.body
        )}
    </div>
  )
})
