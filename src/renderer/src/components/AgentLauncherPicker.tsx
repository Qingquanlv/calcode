import { t } from '../../../shared/i18n'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Ban, Check, ChevronDown, ChevronRight, Search } from 'lucide-react'
import type {
  AgentEffortLevel,
  AgentLaunchOption,
  AgentLauncherTool
} from '../../../shared/types'
import { ProviderBrandIcon } from './ProviderBrandIcon'

export interface AgentLauncherSelection {
  agentTool: AgentLauncherTool | null
  agentModel: string | null
  agentEffort: AgentEffortLevel | null
}

export interface AgentLauncherPickerProps {
  options: AgentLaunchOption[]
  value: AgentLauncherSelection
  disabled?: boolean
  onChange: (next: AgentLauncherSelection) => void
}

const AGENT_BRANDS: Record<AgentLauncherTool, { presetId: string; color: string }> = {
  codex: { presetId: 'openai', color: 'text-[#1F2329]' },
  'claude-code': { presetId: 'anthropic', color: 'text-[#D97757]' },
  antigravity: { presetId: 'agy', color: 'text-[#0E7490]' },
  agy: { presetId: 'agy', color: 'text-[#0E7490]' },
  opencode: { presetId: 'opencode', color: 'text-[#245BDB]' },
  'deepseek-harness': { presetId: 'deepseek', color: 'text-[#3B63F6]' }
}

const EFFORT_LABELS: Record<AgentEffortLevel, string> = {
  get default() { return t('默认') },
  get low() { return t('低') },
  get medium() { return t('中') },
  get high() { return t('高') },
  get xhigh() { return t('极高') },
  get max() { return t('最高') }
}

const EFFORT_SUFFIX_RE = /^(.+)-(none|low|medium|high|xhigh|max)$/i

export function resolveOptionEffortLevels(
  opt: AgentLaunchOption | null | undefined,
  model: string | null | undefined
): AgentEffortLevel[] {
  if (!opt?.supportsEffort) return []
  const rawModel = (model ?? '').trim()
  const cleanModel = !rawModel || rawModel === 'default' ? (opt.defaultModel ?? '').trim() : rawModel
  if (cleanModel && opt.modelEffortLevels) {
    const exact = opt.modelEffortLevels[cleanModel]
    if (exact) return exact
    const lower = cleanModel.toLowerCase()
    const base = EFFORT_SUFFIX_RE.exec(lower)?.[1]
    for (const [key, levels] of Object.entries(opt.modelEffortLevels)) {
      const k = key.toLowerCase()
      if (k === lower || (base && k === base)) return levels
    }
  }
  return opt.effortLevels
}

export function AgentLogo({ tool, size }: { tool: AgentLauncherTool; size: string }) {
  const brand = AGENT_BRANDS[tool]
  if (!brand) return <ProviderBrandIcon presetId={tool} className={size} />
  return <ProviderBrandIcon presetId={brand.presetId} className={`${size} ${brand.color}`} />
}

export function AgentLauncherPicker({
  options,
  value,
  disabled = false,
  onChange
}: AgentLauncherPickerProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeTool, setActiveTool] = useState<AgentLauncherTool | null>(
    value.agentTool ?? options[0]?.tool ?? null
  )
  const [showMoreModels, setShowMoreModels] = useState(false)
  const [popoverPos, setPopoverPos] = useState<{
    top: number
    left: number
    width: number
  } | null>(null)

  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!open) return
    setQuery('')
    setShowMoreModels(false)
    setActiveTool(value.agentTool ?? options[0]?.tool ?? null)
    const timer = setTimeout(() => searchInputRef.current?.focus(), 20)
    return () => clearTimeout(timer)
  }, [open, value.agentTool, options])

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return
    const updatePosition = () => {
      if (!triggerRef.current) return
      const rect = triggerRef.current.getBoundingClientRect()
      const desiredWidth = Math.max(rect.width, 430)
      const maxWidth = window.innerWidth - 24
      const width = Math.min(desiredWidth, maxWidth)
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
      const spaceBelow = window.innerHeight - rect.bottom - 12
      const estimatedHeight = 320
      const top =
        spaceBelow >= 230
          ? rect.bottom + 6
          : Math.max(12, rect.top - Math.min(estimatedHeight, rect.top - 12) - 6)
      setPopoverPos({ top, left, width })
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
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return
      }
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  const selectedOption = useMemo(
    () => (value.agentTool ? options.find((o) => o.tool === value.agentTool) ?? null : null),
    [options, value.agentTool]
  )

  const activeOption = useMemo(
    () => (activeTool ? options.find((o) => o.tool === activeTool) ?? options[0] ?? null : null),
    [options, activeTool]
  )

  const searchMatches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return null
    const matches: Array<{ option: AgentLaunchOption; model: string | null }> = []
    for (const opt of options) {
      if (opt.label.toLowerCase().includes(q) || opt.tool.toLowerCase().includes(q)) {
        matches.push({ option: opt, model: null })
      }
      for (const model of opt.models) {
        if (model.toLowerCase().includes(q) || `${opt.label} ${model}`.toLowerCase().includes(q)) {
          matches.push({ option: opt, model })
        }
      }
    }
    return matches
  }, [options, query])

  const checkedMatch = searchMatches?.find(
    ({ option, model }) => option.tool === value.agentTool && model === (value.agentModel ?? null)
  )

  const handleSelectNone = () => {
    onChange({ agentTool: null, agentModel: null, agentEffort: null })
    setOpen(false)
  }

  const handleSelectModel = (opt: AgentLaunchOption, model: string | null) => {
    const allowedEfforts = resolveOptionEffortLevels(opt, model)
    const currentEffort =
      value.agentTool === opt.tool ? value.agentEffort ?? 'default' : 'default'
    const nextEffort = opt.supportsEffort
      ? allowedEfforts.includes(currentEffort)
        ? currentEffort
        : 'default'
      : null
    onChange({
      agentTool: opt.tool,
      agentModel: model,
      agentEffort: nextEffort
    })
    if (searchMatches !== null || !opt.supportsEffort || allowedEfforts.length <= 1) {
      setOpen(false)
    }
  }

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || e.metaKey || e.ctrlKey) return
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return

    // Even an empty search must consume Enter to prevent implicit form submission.
    e.preventDefault()
    e.stopPropagation()
    const match = searchMatches?.length === 1 ? searchMatches[0] : checkedMatch
    if (match && !e.repeat) handleSelectModel(match.option, match.model)
  }

  const handleSelectEffort = (opt: AgentLaunchOption, effort: AgentEffortLevel) => {
    onChange({
      agentTool: opt.tool,
      agentModel: value.agentTool === opt.tool ? value.agentModel : null,
      agentEffort: effort
    })
    setOpen(false)
  }

  const selectedEffortLevels = useMemo(
    () => resolveOptionEffortLevels(selectedOption, value.agentModel),
    [selectedOption, value.agentModel]
  )

  const activeEffortLevels = useMemo(
    () =>
      resolveOptionEffortLevels(
        activeOption,
        activeOption && value.agentTool === activeOption.tool ? value.agentModel : null
      ),
    [activeOption, value.agentTool, value.agentModel]
  )

  const summaryEffort =
    value.agentTool &&
    selectedOption?.supportsEffort &&
    value.agentEffort &&
    value.agentEffort !== 'default' &&
    selectedEffortLevels.includes(value.agentEffort)
      ? EFFORT_LABELS[value.agentEffort]
      : null

  const visibleModels = useMemo(() => {
    if (!activeOption) return []
    return showMoreModels ? activeOption.models : activeOption.models.slice(0, 6)
  }, [activeOption, showMoreModels])

  const extraModelCount = activeOption
    ? Math.max(0, activeOption.models.length - visibleModels.length)
    : 0

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        aria-expanded={open}
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={`w-full h-[36px] px-3 rounded-lg border text-xs flex items-center justify-between gap-2 transition-colors ${
          open
            ? 'border-[#3370FF] ring-2 ring-[#3370FF]/15 bg-white'
            : 'border-[#DEE0E3] bg-white hover:border-[#C2C6CE]'
        } disabled:bg-[#F5F6F7] disabled:cursor-not-allowed cursor-pointer`}
      >
        <div className="flex items-center gap-2 min-w-0 truncate">
          {value.agentTool ? (
            <>
              <AgentLogo tool={value.agentTool} size="size-4.5" />
              <span className="font-medium text-[#1F2329] shrink-0">
                {selectedOption?.label ?? value.agentTool}
              </span>
              <span className="text-[#C2C6CE]">·</span>
              <span className="text-[#646A73] truncate">
                {value.agentModel || t('默认模型')}
              </span>
              {summaryEffort && (
                <>
                  <span className="text-[#C2C6CE]">·</span>
                  <span className="text-[#646A73] shrink-0">{summaryEffort}</span>
                </>
              )}
            </>
          ) : (
            <>
              <Ban className="w-3.5 h-3.5 text-[#8F959E] shrink-0" />
              <span className="text-[#8F959E]">{t('无（不关联智能体）')}</span>
            </>
          )}
        </div>
        <ChevronDown
          className={`w-3.5 h-3.5 text-[#8F959E] shrink-0 transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && popoverPos && (
        <div
          ref={popoverRef}
          style={{
            position: 'fixed',
            top: popoverPos.top,
            left: popoverPos.left,
            width: popoverPos.width,
            zIndex: 80
          }}
          className="bg-white border border-[#DEE0E3] rounded-xl shadow-2xl overflow-hidden text-xs"
        >
          {/* Search bar */}
          <div className="px-3 py-2 border-b border-[#EBEDF0] flex items-center gap-2 bg-[#FAFBFD]">
            <Search className="w-3.5 h-3.5 text-[#8F959E] shrink-0" />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder={t('搜索智能体或模型...')}
              aria-label={t('搜索智能体或模型...')}
              className="w-full bg-transparent text-xs text-[#1F2329] placeholder:text-[#8F959E] outline-none"
            />
          </div>

          {options.length === 0 ? (
            <div className="p-4 text-center space-y-2">
              <div className="text-[#646A73]">
                {t('暂无可用的本地智能体 CLI（请在「应用设置 → 任务执行智能体」启用并检测）')}
              </div>
              <button
                type="button"
                onClick={handleSelectNone}
                className="px-3 py-1 rounded-md bg-[#F5F6F7] hover:bg-[#EBEDF0] text-[#1F2329] cursor-pointer"
              >
                {t('保持为「无」')}
              </button>
            </div>
          ) : searchMatches ? (
            <div className="max-h-[240px] overflow-y-auto p-1.5 space-y-0.5">
              <button
                type="button"
                onClick={handleSelectNone}
                className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-left cursor-pointer ${
                  value.agentTool === null
                    ? 'bg-[#EEF3FF] text-[#245BDB] font-medium'
                    : 'text-[#646A73] hover:bg-[#F5F6F7]'
                }`}
              >
                <span className="inline-flex items-center gap-2">
                  <Ban className="w-3.5 h-3.5" />
                  <span>{t('无（不关联智能体）')}</span>
                </span>
                {value.agentTool === null && <Check className="w-3.5 h-3.5" />}
              </button>
              {searchMatches.length === 0 ? (
                <div className="px-3 py-4 text-center text-[#8F959E]">{t('未找到匹配的智能体或模型')}</div>
              ) : (
                searchMatches.map((item) => {
                  const isSelected = item === checkedMatch
                  return (
                    <button
                      key={`${item.option.tool}:${item.model ?? 'default'}`}
                      type="button"
                      onClick={() => handleSelectModel(item.option, item.model)}
                      className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer ${
                        isSelected
                          ? 'bg-[#EEF3FF] text-[#245BDB] font-medium'
                          : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                      }`}
                    >
                      <span className="inline-flex items-center gap-2 min-w-0 truncate">
                        <AgentLogo tool={item.option.tool} size="size-4" />
                        <span className="text-[#8F959E] shrink-0">{item.option.label}</span>
                        <span className="truncate">{item.model ?? t('默认（跟随 CLI 配置）')}</span>
                      </span>
                      {isSelected && <Check className="w-3.5 h-3.5 shrink-0" />}
                    </button>
                  )
                })
              )}
            </div>
          ) : (
            <div className="flex min-h-[220px] max-h-[268px]">
              {/* Left rail: None + Enabled Agents */}
              <div className="w-[46px] shrink-0 border-r border-[#EBEDF0] bg-[#FAFBFD] py-1.5 px-1.5 flex flex-col items-center gap-1">
                <button
                  type="button"
                  title={t('无（不关联智能体）')}
                  aria-pressed={value.agentTool === null}
                  onClick={handleSelectNone}
                  className={`w-8 h-8 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${
                    value.agentTool === null
                      ? 'bg-[#EEF3FF] text-[#245BDB]'
                      : 'text-[#8F959E] hover:bg-[#EBEDF0] hover:text-[#1F2329]'
                  }`}
                >
                  <Ban className="w-4 h-4" />
                </button>
                <div className="w-5 h-px bg-[#EBEDF0] my-0.5" />
                {options.map((opt) => {
                  const isFocused = activeOption?.tool === opt.tool
                  const isSelected = value.agentTool === opt.tool
                  return (
                    <button
                      key={opt.tool}
                      type="button"
                      title={opt.label}
                      aria-label={opt.label}
                      aria-pressed={isSelected}
                      onClick={() => {
                        setActiveTool(opt.tool)
                        setShowMoreModels(false)
                        if (value.agentTool !== opt.tool) {
                          onChange({
                            agentTool: opt.tool,
                            agentModel: null,
                            agentEffort: opt.supportsEffort ? 'default' : null
                          })
                        }
                      }}
                      className={`relative w-8 h-8 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${
                        isFocused
                          ? 'bg-[#E8EEF9] ring-1 ring-[#3370FF]/30'
                          : 'hover:bg-[#EBEDF0]'
                      }`}
                    >
                      <AgentLogo tool={opt.tool} size="size-5" />
                      {isSelected && (
                        <span className="absolute -right-0.5 -bottom-0.5 w-2 h-2 rounded-full bg-[#245BDB] ring-2 ring-white" />
                      )}
                    </button>
                  )
                })}
              </div>

              {/* Middle column: Models */}
              <div className="flex-1 min-w-0 overflow-y-auto p-1.5 space-y-0.5">
                {activeOption && (
                  <>
                    <div className="px-2 py-1 text-[11px] font-semibold text-[#8F959E] flex items-center justify-between">
                      <span>{activeOption.label}</span>
                      {activeOption.defaultModel && (
                        <span className="font-normal text-[10px] truncate max-w-[140px]">
                          {t('CLI 默认: {0}', activeOption.defaultModel)}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => handleSelectModel(activeOption, null)}
                      className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer ${
                        value.agentTool === activeOption.tool && !value.agentModel
                          ? 'bg-[#F0F2F5] text-[#1F2329] font-medium'
                          : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                      }`}
                    >
                      <span className="truncate">{t('默认（跟随 CLI 配置）')}</span>
                      {value.agentTool === activeOption.tool && !value.agentModel && (
                        <Check className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />
                      )}
                    </button>

                    {visibleModels.map((model) => {
                      const isSelected =
                        value.agentTool === activeOption.tool && value.agentModel === model
                      return (
                        <button
                          key={model}
                          type="button"
                          onClick={() => handleSelectModel(activeOption, model)}
                          className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer ${
                            isSelected
                              ? 'bg-[#F0F2F5] text-[#1F2329] font-medium'
                              : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                          }`}
                        >
                          <span className="truncate">{model}</span>
                          {isSelected && (
                            <Check className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />
                          )}
                        </button>
                      )
                    })}

                    {extraModelCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowMoreModels(true)}
                        className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-[#646A73] hover:bg-[#F5F6F7] cursor-pointer"
                      >
                        <span>{t('更多模型 ({0})', extraModelCount)}</span>
                        <ChevronRight className="w-3.5 h-3.5 text-[#8F959E]" />
                      </button>
                    )}
                  </>
                )}
              </div>

              {/* Right column: Reasoning Effort (when supported) */}
              {activeOption?.supportsEffort && (
                <div className="w-[122px] shrink-0 border-l border-[#EBEDF0] p-1.5 space-y-0.5 overflow-y-auto bg-[#FCFDFF]">
                  <div className="px-2 py-1 text-[11px] font-medium text-[#8F959E]">{t('推理强度')}</div>
                  {activeEffortLevels.map((level) => {
                    const currentEffort =
                      value.agentTool === activeOption.tool
                        ? value.agentEffort ?? 'default'
                        : 'default'
                    const isSelected =
                      value.agentTool === activeOption.tool &&
                      (currentEffort === level ||
                        (level === 'default' && !activeEffortLevels.includes(currentEffort)))
                    return (
                      <button
                        key={level}
                        type="button"
                        onClick={() => handleSelectEffort(activeOption, level)}
                        className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-left cursor-pointer ${
                          isSelected
                            ? 'bg-[#F0F2F5] text-[#1F2329] font-medium'
                            : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                        }`}
                      >
                        <span>{EFFORT_LABELS[level]}</span>
                        {isSelected && <Check className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />}
                      </button>
                    )
                  })}
                  {activeEffortLevels.length <= 1 && (
                    <div className="px-2 pt-1 text-[10.5px] leading-snug text-[#8F959E]">
                      {t('该模型不支持调整推理强度')}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
