import { memo, useEffect, useState, useSyncExternalStore } from 'react'
import { getLanguagePreference, getLocale, subscribeLanguage, t } from '../../../shared/i18n'
import { WorkspaceSearch } from './WorkspaceSearch'
import { useToolbarPopover } from './useToolbarPopover'
import { Plus, SlidersHorizontal, AlertTriangle, ArrowUpDown, Check, ChevronDown, RefreshCw, Search, X } from 'lucide-react'
import { TOOL_LABELS } from '../../../shared/agents'
import type { BoardSnapshot, SessionStatus, TaskPriority, TaskSourceKind } from '../../../shared/types'
import { PRIORITY_META, STATUS_META, TASK_SOURCE_META, TOOL_META } from '../utils/ui-tokens'
import {
  ALL_PRIORITY_VALUES,
  ALL_SORT_OPTIONS,
  ALL_SOURCE_VALUES,
  ALL_STATUS_VALUES,
  ALL_TOOL_VALUES,
  type BoardTagFilterOption,
  type TaskSortBy,
  type ToolOption
} from '../utils/task-filters'

const toolOptions = {
  ...TOOL_META,
  unlinked: { get label() { return t('无关联工具') }, text: '#8F959E' }
}

const SORT_LABELS: Record<TaskSortBy, string> = {
  get default() { return t('默认排序') },
  get priority() { return t('按优先级') },
  get status() { return t('按状态优先') },
  get time() { return t('按开始时间') },
  get recent() { return t('最近活跃') }
}

export interface TopToolbarProps {
  needsMe?: number
  attentionOnly?: boolean
  onToggleAttention?: () => void
  today?: boolean
  onNewTask?: ()=>void
  toolFilter: ToolOption[]
  toolCounts: Partial<Record<ToolOption, number>>
  statusCounts: Partial<Record<SessionStatus, number>>
  priorityFilter?: TaskPriority[]
  priorityCounts?: Partial<Record<TaskPriority, number>>
  onPriorityFilterChange?: (value: TaskPriority[]) => void
  sourceFilter?: TaskSourceKind[]
  sourceCounts?: Partial<Record<TaskSourceKind, number>>
  onSourceFilterChange?: (value: TaskSourceKind[]) => void
  tagFilter?: string[]
  tagOptions?: readonly BoardTagFilterOption[]
  tagCounts?: Partial<Record<string, number>>
  onTagFilterChange?: (value: string[]) => void
  searchQuery?: string
  onSearchQueryChange?: (value: string) => void
  sortBy?: TaskSortBy
  onSortByChange?: (value: TaskSortBy) => void
  onResetFilters: () => void
  onToolFilterChange: (value: ToolOption[]) => void
  statusFilter: SessionStatus[]
  onStatusFilterChange: (value: SessionStatus[]) => void
  lastSyncedAt: number
  isRefreshing: boolean
  warnings: BoardSnapshot['warnings']
  onRefreshSessions: () => void
}

interface FilterProps<T extends string> {
  name: string
  allLabel: string
  values: T[]
  meta: Record<T, { label: string; description?: string; shortLabel?: string; dot?: string; text: string }>
  selected: T[]
  counts: Partial<Record<T, number>>
  onChange: (items: T[]) => void
}

function filterTriggerClass(active: boolean) {
  return `h-7 px-1.5 inline-flex items-center gap-1 text-xs rounded-md transition-colors cursor-pointer aria-expanded:bg-canvas ${
    active ? 'bg-[#EEF3FF] text-primary font-medium' : 'text-text-secondary hover:bg-canvas hover:text-text-primary'
  }`
}

function FilterMenu<T extends string>({ name, allLabel, values, meta, selected, counts, onChange }: FilterProps<T>) {
  const { trigger, panel, open, navigate, close } = useToolbarPopover<HTMLDivElement>('right')
  const all = selected.length === values.length
  const label = all ? allLabel
    : !selected.length ? t('无选择')
    : selected.length === 1 ? meta[selected[0]].shortLabel ?? meta[selected[0]].label
    : selected.length === values.length - 1
      ? t('除{0}外', meta[values.find(item => !selected.includes(item))!].label)
      : `${name} · ${selected.length}`

  return (
    <div onKeyDown={event => navigate(event,
      (event.target as HTMLElement).hasAttribute('data-only') ? '[data-only]' : '[role="checkbox"]'
    )}>
      <button
        {...trigger}
        aria-label={t('{0}筛选', name)}
        aria-description={label}
        title={label}
        className={filterTriggerClass(!all)}
      >
        <span className="max-w-[120px] truncate">{all ? name : label}</span>
        <ChevronDown className={`size-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <div
        {...panel}
        role="group"
        aria-label={t('筛选{0}', name)}
        className="fixed inset-auto m-0 w-[246px] max-h-[calc(100vh-16px)] overflow-y-auto bg-white border border-border rounded-xl shadow-xl p-1.5 text-xs"
      >
        <div className="px-2 pb-1.5 flex items-center justify-between border-b border-[#F0F1F4] mb-1">
          <span className="font-medium text-text-secondary">{t('筛选{0}', name)}</span>
          <button type="button" onClick={() => onChange(all ? [] : [...values])}
            className="cursor-pointer text-primary hover:underline py-1">
            {all ? t('全不选') : t('全选')}
          </button>
        </div>
        {values.map(value => {
          const active = selected.includes(value)
          return (
            <div key={value} className="group flex items-center rounded-md hover:bg-canvas focus-within:bg-canvas">
              <button
                type="button"
                role="checkbox"
                aria-checked={active}
                aria-label={meta[value].label}
                title={meta[value].description}
                aria-description={t('共 {0} 条', counts[value] ?? 0)}
                onClick={() => onChange(active ? selected.filter(item => item !== value) : [...selected, value])}
                className="min-w-0 flex-1 px-2 py-2 flex items-center gap-2 text-left cursor-pointer"
              >
                <span className={`w-3.5 h-3.5 shrink-0 rounded border flex items-center justify-center ${active ? 'bg-primary border-primary text-white' : 'border-[#C9CDD4]'}`}>
                  {active && <Check className="w-3 h-3" />}
                </span>
                <span className="flex-1 truncate">{meta[value].label}</span>
                <span className="text-[11px] tabular-nums text-text-secondary">{counts[value] ?? 0}</span>
              </button>
              <button
                type="button"
                data-only
                aria-label={t('仅选{0}', meta[value].label)}
                onClick={() => { onChange([value]); close() }}
                className="relative w-10 py-2 text-[11px] text-primary cursor-pointer hover:underline"
              >
                <span className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">{t('仅选')}</span>
                <span className="absolute inset-0 m-auto size-2 rounded-full group-hover:hidden group-focus-within:hidden" style={{ backgroundColor: meta[value].dot ?? meta[value].text }} />
              </button>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function TagFilterMenu({
  options,
  selected,
  counts,
  onChange
}: {
  options: readonly BoardTagFilterOption[]
  selected: string[]
  counts: Partial<Record<string, number>>
  onChange: (items: string[]) => void
}) {
  const { trigger, panel, open, navigate, close } = useToolbarPopover<HTMLDivElement>('right')
  const [query, setQuery] = useState('')
  useEffect(() => {
    if (!open) setQuery('')
  }, [open])

  const all = selected.length === 0
  const selectedLabel =
    selected.length === 1
      ? options.find((o) => o.id === selected[0])?.label ?? t('标签 · 1')
      : t('标签 · {0}', selected.length)
  const label = all ? t('全部标签') : selectedLabel
  const normalizedQuery = query.trim().toLowerCase()
  const visibleOptions = normalizedQuery
    ? options.filter((opt) => opt.label.toLowerCase().includes(normalizedQuery))
    : options

  return (
    <div onKeyDown={event => {
      if ((event.target as HTMLElement).tagName === 'INPUT') return
      navigate(event, (event.target as HTMLElement).hasAttribute('data-only') ? '[data-only]' : '[role="checkbox"]')
    }}>
      <button
        {...trigger}
        data-tag-filter-trigger=""
        aria-label={t('标签筛选')}
        aria-description={label}
        title={label}
        className={filterTriggerClass(!all)}
      >
        <span className="max-w-[104px] @max-[840px]:max-w-[76px] truncate">{all ? t('标签') : label}</span>
        <ChevronDown className={`size-3.5 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <div
        {...panel}
        role="group"
        aria-label={t('筛选标签')}
        className="fixed inset-auto m-0 w-[256px] max-h-[calc(100vh-16px)] overflow-y-auto bg-white border border-border rounded-xl shadow-xl p-1.5 text-xs"
      >
        <div className="px-2 pb-1.5 flex items-center justify-between border-b border-[#F0F1F4] mb-1">
          <span className="font-medium text-text-secondary">{t('筛选标签')}</span>
          {!all && (
            <button
              type="button"
              onClick={() => onChange([])}
              className="cursor-pointer text-primary hover:underline py-1"
            >
              {t('全部显示')}
            </button>
          )}
        </div>
        {options.length > 5 && (
          <div className="px-1.5 pb-1.5">
            <div className="relative">
              <Search className="w-3 h-3 text-[#8F959E] absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label={t('搜索标签')}
                placeholder={t('搜索标签…')}
                className="w-full h-[26px] pl-6 pr-2 text-xs bg-[#F5F6F7] focus:bg-white border border-transparent focus:border-[#3370FF] rounded-md outline-none"
              />
            </div>
          </div>
        )}
        {visibleOptions.length === 0 ? (
          <div className="px-2 py-3 text-center text-[11px] text-[#8F959E]">{t('暂无匹配标签')}</div>
        ) : (
          visibleOptions.map((option) => {
            const active = selected.includes(option.id)
            return (
              <div key={option.id} className="group flex items-center rounded-md hover:bg-canvas focus-within:bg-canvas">
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={active}
                  aria-label={option.label}
                  aria-description={t('共 {0} 条', counts[option.id] ?? 0)}
                  onClick={() =>
                    onChange(
                      active
                        ? selected.filter((item) => item !== option.id)
                        : [...selected, option.id]
                    )
                  }
                  className="min-w-0 flex-1 px-2 py-2 flex items-center gap-2 text-left cursor-pointer"
                >
                  <span className={`w-3.5 h-3.5 shrink-0 rounded border flex items-center justify-center ${active ? 'bg-primary border-primary text-white' : 'border-[#C9CDD4]'}`}>
                    {active && <Check className="w-3 h-3" />}
                  </span>
                  <span className={`flex-1 truncate ${option.isUntagged ? 'text-[#646A73]' : ''}`}>
                    {option.label}
                  </span>
                  <span className="text-[11px] tabular-nums text-text-secondary">{counts[option.id] ?? 0}</span>
                </button>
                <button
                  type="button"
                  data-only
                  aria-label={t('仅选{0}', option.label)}
                  onClick={() => { onChange([option.id]); close() }}
                  className="relative w-10 py-2 text-[11px] text-primary cursor-pointer hover:underline"
                >
                  <span className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100">{t('仅选')}</span>
                </button>
              </div>
            )
          })
        )}
      </div>
    </div>
  )
}

function SortMenu({
  value,
  onChange
}: {
  value: TaskSortBy
  onChange: (next: TaskSortBy) => void
}) {
  const { trigger, panel, open, navigate, close } = useToolbarPopover<HTMLDivElement>('right')
  const isCustom = value !== 'default'
  return (
    <div onKeyDown={event => navigate(event, '[role="menuitemradio"]')}>
      <button
        {...trigger}
        aria-label={t('任务排序')}
        aria-description={SORT_LABELS[value]}
        title={SORT_LABELS[value]}
        className={filterTriggerClass(isCustom)}
      >
        <ArrowUpDown className="size-3.5 shrink-0" />
        <span className="@max-[980px]:sr-only">{SORT_LABELS[value]}</span>
      </button>
      <div
        {...panel}
        role="menu"
        aria-label={t('任务排序')}
        className="fixed inset-auto m-0 w-[168px] bg-white border border-border rounded-xl shadow-xl p-1 text-xs"
      >
        {ALL_SORT_OPTIONS.map((option) => {
          const active = value === option
          return (
            <button
              key={option}
              type="button"
              role="menuitemradio"
              aria-checked={active}
              onClick={() => {
                onChange(option)
                close()
              }}
              className={`w-full px-2.5 py-1.5 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer ${
                active ? 'bg-[#F0F4FF] text-primary font-medium' : 'text-text-primary hover:bg-canvas'
              }`}
            >
              <span>{SORT_LABELS[option]}</span>
              {active && <Check className="w-3.5 h-3.5 shrink-0" />}
            </button>
          )
        })}
      </div>
    </div>
  )
}

export const TopToolbar = memo(function TopToolbar({
  needsMe, attentionOnly, onToggleAttention, today, onNewTask,
  toolFilter,
  toolCounts,
  onToolFilterChange,
  statusFilter,
  statusCounts,
  onStatusFilterChange,
  priorityFilter = ALL_PRIORITY_VALUES,
  priorityCounts = {},
  onPriorityFilterChange = () => {},
  sourceFilter = ALL_SOURCE_VALUES,
  sourceCounts = {},
  onSourceFilterChange,
  tagFilter = [],
  tagOptions = [],
  tagCounts = {},
  onTagFilterChange,
  searchQuery = '',
  onSearchQueryChange,
  sortBy = 'default',
  onSortByChange,
  onResetFilters,
  lastSyncedAt,
  isRefreshing,
  warnings,
  onRefreshSessions
}: TopToolbarProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const [advanced,setAdvanced] = useState(false)
  const syncTime = lastSyncedAt ? t('刷新于 {0}', new Date(lastSyncedAt).toLocaleTimeString(getLocale(), { hour12: false })) : t('尚未刷新')
  const warning = warnings.map(({ tool, reason }) => reason === 'missing'
    ? t('未找到 {0} 的本地会话数据', TOOL_LABELS[tool])
    : t('无法读取 {0} 的本地会话数据', TOOL_LABELS[tool])
  ).join(getLocale() === 'en' ? ' · ' : '；')
  const hasActiveFilters =
    toolFilter.length !== ALL_TOOL_VALUES.length ||
    statusFilter.length !== ALL_STATUS_VALUES.length ||
    priorityFilter.length !== ALL_PRIORITY_VALUES.length ||
    sourceFilter.length !== ALL_SOURCE_VALUES.length ||
    tagFilter.length > 0 ||
    searchQuery.trim().length > 0 ||
    sortBy !== 'default'
  const showTagFilter = Boolean(
    onTagFilterChange && (tagOptions.some((o) => !o.isUntagged) || tagFilter.length > 0)
  )

  return (
    <header className="@container shrink-0 bg-white border-b border-[#EBEDF0]">
      <div className="min-h-12 py-2 px-3 flex flex-wrap items-center gap-x-3 @max-[800px]:gap-x-2 gap-y-1.5 select-none">
        <h1 className="text-[15px] font-semibold tracking-tight shrink-0">{today?t('今日任务'):t('任务')}</h1>
        {onSearchQueryChange && (
          <WorkspaceSearch
            className="flex-1 min-w-[136px] max-w-[220px]"
            label={t('搜索任务/标签/项目')}
            placeholder={t('搜索任务/标签/项目…')}
            value={searchQuery}
            onChange={onSearchQueryChange}
          />
        )}
        {onNewTask && <div className="flex items-center rounded-md bg-[#F1F3F6] p-0.5 text-xs text-text-secondary">
          {([
            [t('全部'),[...ALL_STATUS_VALUES]],
            [t('需要我'),['questioning','error','answered']],
            [t('执行中'),['answering']],
            [t('有风险'),['error']]
          ] as [string,SessionStatus[]][]).map(([name,values],i)=>
            <button type="button" key={name} aria-pressed={i === 1 && onToggleAttention ? attentionOnly : !attentionOnly && statusFilter.length===values.length && values.every(s=>statusFilter.includes(s))}
              className="cursor-pointer rounded px-2 py-1 hover:text-primary aria-pressed:bg-white aria-pressed:text-text-primary aria-pressed:font-medium aria-pressed:shadow-xs"
              onClick={i === 1 && onToggleAttention ? onToggleAttention : ()=>onStatusFilterChange(values)}>{name}{i===1 ? ` ${needsMe}` : ''}</button>)}
        </div>}
        <div className="flex flex-wrap items-center max-w-full ml-auto gap-0.5 @max-[800px]:gap-0 whitespace-nowrap @max-[620px]:w-full">
          {onNewTask && <button type="button" aria-expanded={advanced} onClick={()=>setAdvanced(v=>!v)}
            className="text-xs text-text-secondary hover:text-primary aria-expanded:text-primary cursor-pointer px-2 py-1">
            <SlidersHorizontal size={14} className="inline mr-1"/>{t('筛选')}</button>}
          {(!onNewTask || advanced) && <FilterMenu
            name={t('状态')}
            allLabel={t('全部状态')}
            values={ALL_STATUS_VALUES}
            selected={statusFilter}
            counts={statusCounts}
            meta={STATUS_META}
            onChange={onStatusFilterChange}
          />}
          {showTagFilter && onTagFilterChange && (
            <TagFilterMenu
              options={tagOptions}
              selected={tagFilter}
              counts={tagCounts}
              onChange={onTagFilterChange}
            />
          )}

          {(!onNewTask || advanced) && <>
          {onSourceFilterChange && (
            <FilterMenu
              name={t('来源')}
              allLabel={t('全部来源')}
              values={ALL_SOURCE_VALUES}
              selected={sourceFilter}
              counts={sourceCounts}
              meta={TASK_SOURCE_META}
              onChange={onSourceFilterChange}
            />
          )}
          <FilterMenu name={t('优先级')} allLabel={t('全部优先级')} values={ALL_PRIORITY_VALUES} selected={priorityFilter} counts={priorityCounts} meta={PRIORITY_META} onChange={onPriorityFilterChange} />
          <FilterMenu name={t('工具')} allLabel={t('全部工具')} values={ALL_TOOL_VALUES} selected={toolFilter} counts={toolCounts} meta={toolOptions} onChange={onToolFilterChange} />
          {onSortByChange && <SortMenu value={sortBy} onChange={onSortByChange} />}
          </>}
          {hasActiveFilters && (
            <button type="button" title={t('清除筛选条件')} aria-label={t('清除筛选条件')} onClick={onResetFilters}
              className="size-7 shrink-0 grid place-items-center rounded-md text-text-secondary hover:bg-canvas hover:text-primary cursor-pointer">
              <X className="size-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onRefreshSessions}
            disabled={isRefreshing}
            aria-label={isRefreshing ? t('刷新中…') : t('刷新会话')}
            title={isRefreshing ? t('刷新中…') : [t('刷新会话'), syncTime].join(' · ')}
            className="h-7 px-2 inline-flex items-center gap-1.5 text-text-secondary hover:bg-canvas hover:text-text-primary text-xs font-medium rounded-md cursor-pointer disabled:opacity-60"
          >
            <RefreshCw className={`size-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
            <span className={onNewTask?"sr-only":"@max-[800px]:sr-only"}>{isRefreshing ? t('刷新中…') : t('刷新会话')}</span>
          </button>
          {onNewTask && <button type="button" className="flex gap-1 items-center ml-1 rounded-md py-1.5 px-2.5 bg-primary text-white text-xs cursor-pointer"
            onClick={onNewTask}><Plus size={14}/>{t('新建')}</button>}
        </div>
      </div>
      {warning && (
        <div role="status" className="px-3 py-2 bg-[#FFF7E6] flex items-center gap-2 text-xs text-[#9A4E00]">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span className="truncate flex-1" title={warning}>{warning}</span>
        </div>
      )}
    </header>
  )
})
