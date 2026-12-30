import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Check, ChevronDown, Info, Search, Sparkles, X } from 'lucide-react'
import type { ToolType } from '../../../shared/agents'
import { t } from '../../../shared/i18n'
import type { ExecutionSkillSummary } from '../../../shared/types'

const RECENT_SKILLS_STORAGE_KEY = 'calcode.recent-execution-skills.v1'
const MAX_RECENT_SKILLS = 5

function readRecentSkillIds(): string[] {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return []
    const raw = window.localStorage.getItem(RECENT_SKILLS_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, MAX_RECENT_SKILLS)
  } catch {
    return []
  }
}

function recordRecentSkillId(skillId: string): string[] {
  const trimmed = skillId.trim()
  if (!trimmed) return readRecentSkillIds()
  const next = [trimmed, ...readRecentSkillIds().filter((item) => item !== trimmed)].slice(0, MAX_RECENT_SKILLS)
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(RECENT_SKILLS_STORAGE_KEY, JSON.stringify(next))
    }
  } catch {
    // Ignore storage write errors in restricted environments.
  }
  return next
}

function engineBadgesForSkill(skill: ExecutionSkillSummary): string[] {
  if (skill.nativeTools.length >= 4) {
    return [t('通用')]
  }
  const labels: string[] = []
  const add = (label: string) => {
    if (!labels.includes(label)) labels.push(label)
  }
  for (const tool of skill.nativeTools) {
    if (tool === 'claude-code') add('Claude')
    else if (tool === 'codex') add('Codex')
    else if (tool === 'antigravity' || tool === 'agy') add('AGY')
    else if (tool === 'opencode') add('OpenCode')
    else if (tool === 'deepseek-harness') add('DSH')
  }
  return labels
}

interface SkillGroup {
  key: string
  label: string
  items: ExecutionSkillSummary[]
  fallback?: boolean
}

export interface ExecutionSkillInheritOption {
  active: boolean
  label: string
  resolvedSkillId: string | null
  onSelect: () => void
}

export interface ExecutionSkillPickerProps {
  value: string | null
  onChange: (next: string | null) => void
  skills: readonly ExecutionSkillSummary[]
  loading?: boolean
  disabled?: boolean
  /** Bound engine tool for compatibility grouping & hints; null/undefined = unbound. */
  agentTool?: ToolType | null
  emptyLabel?: string
  inheritOption?: ExecutionSkillInheritOption | null
  compact?: boolean
  ariaLabel?: string
}

export function ExecutionSkillPicker({
  value,
  onChange,
  skills,
  loading = false,
  disabled = false,
  agentTool = null,
  emptyLabel,
  inheritOption = null,
  compact = false,
  ariaLabel
}: ExecutionSkillPickerProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [recentIds, setRecentIds] = useState<string[]>(() => readRecentSkillIds())
  const containerRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  const resolvedEmptyLabel = emptyLabel ?? t('不使用技能（标准直跑）')
  const effectiveSkillId = (inheritOption?.active ? inheritOption.resolvedSkillId : value)?.trim() || null

  const skillsById = useMemo(() => new Map(skills.map((skill) => [skill.id, skill])), [skills])
  const selectedSkill = effectiveSkillId ? skillsById.get(effectiveSkillId) ?? null : null
  const isUnknownStoredValue = Boolean(!inheritOption?.active && value?.trim() && !skillsById.has(value.trim()))

  useEffect(() => {
    if (!open) return
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleKey, true)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleKey, true)
    }
  }, [open])

  useEffect(() => {
    if (open) {
      setRecentIds(readRecentSkillIds())
      requestAnimationFrame(() => searchInputRef.current?.focus())
    } else {
      setQuery('')
    }
  }, [open])

  const groups = useMemo<SkillGroup[]>(() => {
    const trimmedQuery = query.trim().toLowerCase()
    const matches = (skill: ExecutionSkillSummary) => {
      if (!trimmedQuery) return true
      return (
        skill.id.toLowerCase().includes(trimmedQuery) ||
        skill.name.toLowerCase().includes(trimmedQuery) ||
        (skill.plugin?.toLowerCase().includes(trimmedQuery) ?? false) ||
        skill.description.toLowerCase().includes(trimmedQuery)
      )
    }

    const filtered = skills.filter(matches)
    const primary = agentTool
      ? filtered.filter((skill) => skill.nativeTools.includes(agentTool))
      : filtered
    const fallback = agentTool
      ? filtered.filter((skill) => !skill.nativeTools.includes(agentTool))
      : []

    const result: SkillGroup[] = []
    const primaryById = new Map(primary.map((skill) => [skill.id, skill]))
    const shownInRecent = new Set<string>()

    if (!trimmedQuery) {
      const recentList = recentIds
        .map((id) => primaryById.get(id))
        .filter((skill): skill is ExecutionSkillSummary => Boolean(skill))
      if (recentList.length > 0) {
        result.push({ key: 'recent', label: t('最近常用'), items: recentList })
        for (const item of recentList) shownInRecent.add(item.id)
      }
    }

    const remainingPrimary = primary.filter((skill) => !shownInRecent.has(skill.id))
    const projectSkills = remainingPrimary.filter((skill) => skill.scope === 'project')
    const pluginSkills = remainingPrimary.filter((skill) => skill.scope === 'user' && skill.plugin !== null)
    const localSkills = remainingPrimary.filter((skill) => skill.scope === 'user' && skill.plugin === null)

    if (projectSkills.length > 0) {
      result.push({ key: 'project', label: t('项目技能'), items: projectSkills })
    }
    if (pluginSkills.length > 0) {
      result.push({ key: 'plugin', label: t('插件工作流'), items: pluginSkills })
    }
    if (localSkills.length > 0) {
      result.push({ key: 'local', label: t('本地技能'), items: localSkills })
    }
    if (fallback.length > 0) {
      result.push({
        key: 'fallback',
        label: t('其他引擎技能（将降级读取 SKILL.md）'),
        items: fallback,
        fallback: true
      })
    }
    return result
  }, [skills, query, agentTool, recentIds])

  const handleSelectSkill = (skillId: string | null) => {
    if (skillId) {
      setRecentIds(recordRecentSkillId(skillId))
    }
    onChange(skillId)
    setOpen(false)
  }

  const handleSelectInherit = () => {
    inheritOption?.onSelect()
    setOpen(false)
  }

  const triggerDisplay = inheritOption?.active
    ? inheritOption.label
    : value?.trim()
      ? value.trim()
      : resolvedEmptyLabel

  const showAgySubagentWarning = Boolean(agentTool === 'agy' && selectedSkill?.requiresSubagents)
  const showCrossEngineHint = Boolean(agentTool && selectedSkill && !selectedSkill.nativeTools.includes(agentTool))
  const showUnknownHint = Boolean(!loading && effectiveSkillId && !selectedSkill)

  const buttonHeight = compact ? 'h-[32px]' : 'h-[34px]'

  return (
    <div ref={containerRef} className="relative space-y-1.5">
      <div className="relative flex items-center">
        <button
          type="button"
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={ariaLabel ?? t('选择执行技能')}
          onClick={() => !disabled && setOpen((prev) => !prev)}
          className={`w-full ${buttonHeight} px-2.5 bg-white border border-[#DEE0E3] rounded-lg text-left text-[12.5px] flex items-center justify-between gap-2 outline-none focus:border-[#3370FF] disabled:bg-[#F5F6F7] disabled:cursor-not-allowed cursor-pointer`}
        >
          <span className="min-w-0 flex items-center gap-1.5 truncate">
            <Sparkles className={`w-3.5 h-3.5 shrink-0 ${effectiveSkillId ? 'text-[#245BDB]' : 'text-[#8F959E]'}`} />
            <span className={`truncate ${effectiveSkillId ? 'text-[#1F2329] font-medium' : 'text-[#646A73]'}`}>
              {triggerDisplay}
            </span>
            {isUnknownStoredValue && (
              <span className="shrink-0 px-1.5 py-0.5 rounded bg-[#FEF3C7] text-[#92400E] text-[10px] font-medium leading-none">
                {t('未检测到')}
              </span>
            )}
          </span>
          <span className="shrink-0 flex items-center gap-1">
            {!disabled && !inheritOption?.active && value && (
              <span
                role="button"
                tabIndex={-1}
                aria-label={t('清除执行技能')}
                onClick={(e) => {
                  e.stopPropagation()
                  handleSelectSkill(null)
                }}
                className="p-0.5 rounded text-[#8F959E] hover:text-[#1F2329] hover:bg-[#F0F1F4]"
              >
                <X className="w-3 h-3" />
              </span>
            )}
            <ChevronDown className={`w-3.5 h-3.5 text-[#8F959E] transition-transform ${open ? 'rotate-180' : ''}`} />
          </span>
        </button>
      </div>

      {open && (
        <div
          role="listbox"
          aria-label={ariaLabel ?? t('执行技能列表')}
          className="absolute z-50 mt-1 left-0 right-0 bg-white border border-[#DEE0E3] rounded-xl shadow-lg overflow-hidden"
        >
          <div className="p-2 border-b border-[#F0F1F4]">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#8F959E] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    const first = groups[0]?.items[0]
                    if (first) handleSelectSkill(first.id)
                  }
                }}
                placeholder={t('搜索技能名、插件或描述...')}
                className="w-full h-[30px] pl-8 pr-7 bg-[#F5F6F7] border border-transparent focus:border-[#3370FF] focus:bg-white rounded-lg text-[12px] text-[#1F2329] outline-none"
              />
              {query && (
                <button
                  type="button"
                  aria-label={t('清空搜索')}
                  onClick={() => setQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-[#8F959E] hover:text-[#1F2329] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>
          </div>

          <div className="max-h-[268px] overflow-y-auto py-1">
            {!query.trim() && (
              <div className="px-1 pb-1 border-b border-[#F0F1F4] space-y-0.5">
                {inheritOption && (
                  <button
                    type="button"
                    role="option"
                    aria-selected={inheritOption.active}
                    onClick={handleSelectInherit}
                    className={`w-full px-2.5 py-1.5 rounded-lg text-left text-[12px] flex items-center justify-between gap-2 cursor-pointer ${
                      inheritOption.active
                        ? 'bg-[#EEF3FF] text-[#245BDB] font-medium'
                        : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                    }`}
                  >
                    <span className="truncate">{inheritOption.label}</span>
                    {inheritOption.active && <Check className="w-3.5 h-3.5 shrink-0" />}
                  </button>
                )}

                <button
                  type="button"
                  role="option"
                  aria-selected={!inheritOption?.active && value === null}
                  onClick={() => handleSelectSkill(null)}
                  className={`w-full px-2.5 py-1.5 rounded-lg text-left text-[12px] flex items-center justify-between gap-2 cursor-pointer ${
                    !inheritOption?.active && value === null
                      ? 'bg-[#EEF3FF] text-[#245BDB] font-medium'
                      : 'text-[#4E5969] hover:bg-[#F5F6F7]'
                  }`}
                >
                  <span className="truncate">{resolvedEmptyLabel}</span>
                  {!inheritOption?.active && value === null && <Check className="w-3.5 h-3.5 shrink-0" />}
                </button>
              </div>
            )}

            {isUnknownStoredValue && !query.trim() && value && (
              <div className="px-1 py-1 border-b border-[#F0F1F4]">
                <div className="px-2.5 py-1 text-[10.5px] font-medium text-[#92400E]">
                  {t('当前已保存（本机未检测到）')}
                </div>
                <button
                  type="button"
                  role="option"
                  aria-selected={true}
                  onClick={() => setOpen(false)}
                  className="w-full px-2.5 py-1.5 rounded-lg bg-[#FFFBEB] text-[#92400E] text-left text-[12px] flex items-center justify-between gap-2 cursor-pointer"
                >
                  <span className="font-mono truncate">{value}</span>
                  <Check className="w-3.5 h-3.5 shrink-0" />
                </button>
              </div>
            )}

            {loading ? (
              <div className="px-3 py-5 text-center text-[12px] text-[#8F959E]">
                {t('正在扫描本机技能...')}
              </div>
            ) : groups.length === 0 ? (
              <div className="px-3 py-5 text-center text-[12px] text-[#8F959E]">
                {query.trim() ? t('未找到匹配的技能') : t('本机暂未检测到可用技能')}
              </div>
            ) : (
              groups.map((group) => (
                <div key={group.key} className="px-1 py-1">
                  <div
                    className={`px-2.5 py-1 text-[10.5px] font-medium ${
                      group.fallback ? 'text-[#8F959E] border-t border-[#F0F1F4] mt-1 pt-2' : 'text-[#646A73]'
                    }`}
                  >
                    {group.label}
                  </div>
                  <div className="space-y-0.5">
                    {group.items.map((skill) => {
                      const isSelected = !inheritOption?.active && value === skill.id
                      const badges = !agentTool || group.fallback ? engineBadgesForSkill(skill) : []
                      return (
                        <button
                          key={`${group.key}:${skill.id}`}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          onClick={() => handleSelectSkill(skill.id)}
                          className={`w-full px-2.5 py-1.5 rounded-lg text-left transition-colors cursor-pointer ${
                            isSelected
                              ? 'bg-[#EEF3FF] text-[#245BDB]'
                              : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="min-w-0 flex items-center gap-1.5 truncate">
                              <span className="font-mono text-[12px] font-medium truncate">{skill.id}</span>
                              {badges.map((badge) => (
                                <span
                                  key={badge}
                                  className="shrink-0 px-1.5 py-0.5 rounded bg-[#F0F1F4] text-[#646A73] text-[10px] leading-none"
                                >
                                  {badge}
                                </span>
                              ))}
                              {skill.requiresSubagents && (
                                <span className="shrink-0 px-1.5 py-0.5 rounded bg-[#EEF3FF] text-[#245BDB] text-[10px] leading-none">
                                  {t('多智能体')}
                                </span>
                              )}
                            </span>
                            {isSelected && <Check className="w-3.5 h-3.5 shrink-0 text-[#245BDB]" />}
                          </div>
                          {skill.description && (
                            <p className="mt-0.5 text-[11px] text-[#646A73] truncate">{skill.description}</p>
                          )}
                        </button>
                      )
                    })}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {showAgySubagentWarning && (
        <p className="flex items-start gap-1.5 text-[11px] text-[#B45309] leading-relaxed">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>
            {t('该技能依赖多子智能体编排，AGY CLI 无头模式可能无法展开子智能体，建议改用 AGY Client / Claude Code / Codex。')}
          </span>
        </p>
      )}
      {showCrossEngineHint && (
        <p className="flex items-start gap-1.5 text-[11px] text-[#646A73] leading-relaxed">
          <Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#245BDB]" />
          <span>{t('该技能非当前引擎原生格式，启动时将自动降级为读取其 SKILL.md 执行。')}</span>
        </p>
      )}
      {showUnknownHint && (
        <p className="flex items-start gap-1.5 text-[11px] text-[#92400E] leading-relaxed">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
          <span>{t('当前技能「{0}」未在本机扫描目录中检测到，启动时将仅按名称提示智能体遵循。', effectiveSkillId!)}</span>
        </p>
      )}
    </div>
  )
}
