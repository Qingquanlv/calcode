import type { RefObject } from 'react'
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Keyboard,
  Plus,
  RefreshCw,
  Upload
} from 'lucide-react'
import { t } from '../../../shared/i18n'
import { isMacPlatform } from '../../../shared/platform'
import type { CalendarEventAutomation, CalendarEventItem } from '../../../shared/types'
import type { CalendarRange, CalendarViewMode } from '../utils/calendar-range'
import { CALENDAR_SHORTCUT_ITEMS } from '../utils/calendar-shortcuts'
import {
  ALL_CALENDAR_STATUS_BUCKETS,
  calendarStatusBucketLabel,
  type CalendarTaskStatusBucket
} from '../utils/calendar-task-status'
import { moveMenuFocus } from '../utils/menu-keyboard'
import type { AgendaItem } from '../utils/mini-calendar'
import type { TimeRange } from '../utils/time-range'
import { TimeRangePicker } from './TimeRangePicker'
import { WorkspaceSearch } from './WorkspaceSearch'
import { useToolbarPopover } from './useToolbarPopover'

export interface CalendarToolbarProps {
  sidebar: HTMLDivElement | null
  ready: boolean
  disabled: boolean
  anchorMs: number
  todayDate: Date
  range: CalendarRange
  viewMode: CalendarViewMode
  matchingEvents: CalendarEventItem[]
  automationsMap: Record<string, CalendarEventAutomation>
  hasCache: boolean
  searchQuery: string
  onSearchQueryChange: (value: string) => void
  onSearchEscape: () => void
  searchInputRef: RefObject<HTMLInputElement | null>
  activeStatusFilters?: ReadonlySet<CalendarTaskStatusBucket>
  statusCounts?: Record<CalendarTaskStatusBucket, number>
  onToggleStatusFilter?: (bucket: CalendarTaskStatusBucket) => void
  pendingOpsCount: number
  loading: boolean
  syncing: boolean
  onOpenNewEvent: () => void
  onOpenPreviewDay: (dayMs: number) => void
  onLocateEvent: (day: number, event: AgendaItem) => void
  onApplyRange: (next: TimeRange) => void
  onSwitchView: (next: CalendarViewMode) => void
  onNavigate: (direction: -1 | 1) => void
  onGoToToday: () => void
  onPushToMac: () => void
  onPullFromMac: () => void
}

export function CalendarToolbar({
  sidebar,
  ready,
  disabled,
  anchorMs,
  todayDate,
  range,
  viewMode,
  matchingEvents,
  automationsMap,
  hasCache,
  searchQuery,
  onSearchQueryChange,
  onSearchEscape,
  searchInputRef,
  activeStatusFilters,
  statusCounts,
  onToggleStatusFilter,
  pendingOpsCount,
  loading,
  syncing,
  onOpenNewEvent,
  onOpenPreviewDay,
  onLocateEvent,
  onApplyRange,
  onSwitchView,
  onNavigate,
  onGoToToday,
  onPushToMac,
  onPullFromMac
}: CalendarToolbarProps) {
  const syncMenu = useToolbarPopover<HTMLDivElement>('right')
  const shortcuts = useToolbarPopover<HTMLDivElement>('right')

  return (
    <header className="min-h-12 px-3 py-2 @max-[640px]:px-2.5 @max-[640px]:py-1.5 border-b border-[#EBEDF0] flex flex-wrap items-center justify-between gap-2 @max-[640px]:gap-1.5 shrink-0 select-none bg-white whitespace-nowrap">
      {/* Left: Create + Month Title */}
      <div className="flex items-center gap-2 @max-[640px]:gap-1.5 min-w-0 max-w-full">
        <button
          type="button"
          onClick={onOpenNewEvent}
          title={t('新建日程')}
          aria-label={t('新建日程')}
          className="shrink-0 size-[30px] @max-[640px]:size-[28px] rounded-full border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#1F2329] flex items-center justify-center cursor-pointer"
        >
          <Plus className="size-4 @max-[640px]:size-3.5" />
        </button>

        <h2 className="min-w-0">
          <TimeRangePicker
            variant="calendar"
            preview={ready ? {
              sidebar, disabled, anchor: anchorMs, today: +todayDate,
              events: matchingEvents, automations: automationsMap,
              emptyMessage:
                searchQuery.trim() ||
                (activeStatusFilters &&
                  activeStatusFilters.size < ALL_CALENDAR_STATUS_BUCKETS.length)
                  ? t('当天没有匹配的日程')
                  : hasCache
                    ? t('本地暂无记录')
                    : t('本地日历还没有同步记录'),
              onOpenDay: onOpenPreviewDay,
              onLocate: onLocateEvent
            } : undefined}
            range={range.selection}
            label={range.title}
            custom={range.custom}
            onApply={onApplyRange}
          />
        </h2>
      </div>

      {/* Center: Day / Week / Month Switcher + Task Status Toggle Pills */}
      <div className="flex flex-wrap items-center gap-2 @max-[640px]:gap-1.5 no-drag">
        <div onKeyDown={e => moveMenuFocus(e, 'horizontal')}
          className="inline-flex h-[30px] @max-[640px]:h-[28px] items-center bg-[#F2F3F5] p-0.5 rounded-lg border border-[#E5E6EB]">
          {(
            [
              { id: 'day', label: t('日') },
              { id: 'week', label: t('周') },
              { id: 'month', label: t('月') }
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              aria-pressed={!range.custom && viewMode === tab.id}
              onClick={() => onSwitchView(tab.id)}
              className={`h-full px-3 @max-[640px]:px-2.5 text-xs rounded-[6px] inline-flex items-center transition-colors cursor-pointer ${
                !range.custom && viewMode === tab.id
                  ? 'bg-white text-[#1F2329] font-semibold shadow-2xs'
                  : 'text-[#646A73] hover:text-[#1F2329]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {activeStatusFilters && onToggleStatusFilter && (
          <div
            role="group"
            aria-label={t('按任务状态筛选')}
            className="inline-flex h-[30px] @max-[640px]:h-[28px] items-center gap-1"
          >
            {ALL_CALENDAR_STATUS_BUCKETS.map((bucket) => {
              const active = activeStatusFilters.has(bucket)
              const count = statusCounts?.[bucket]
              const dotClass =
                bucket === 'in_progress'
                  ? 'bg-[#245BDB]'
                  : bucket === 'completed'
                    ? 'bg-[#15803D]'
                    : 'bg-[#8F959E]'
              const activeClass =
                bucket === 'in_progress'
                  ? 'bg-[#EEF3FF] border-[#C9DCFF] text-[#245BDB] font-medium'
                  : bucket === 'completed'
                    ? 'bg-[#ECFDF3] border-[#B7EBCE] text-[#15803D] font-medium'
                    : 'bg-[#F5F6F7] border-[#D0D3D9] text-[#1F2329] font-medium'
              return (
                <button
                  key={bucket}
                  type="button"
                  data-calendar-status-filter={bucket}
                  aria-pressed={active}
                  onClick={() => onToggleStatusFilter(bucket)}
                  className={`h-full px-2.5 @max-[640px]:px-2 rounded-full border text-[11.5px] inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                    active
                      ? activeClass
                      : 'bg-white border-[#EBEDF0] text-[#8F959E] hover:text-[#646A73] hover:border-[#DEE0E3]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`size-1.5 rounded-full shrink-0 ${active ? dotClass : 'bg-[#C9CDD4]'}`}
                  />
                  <span>{calendarStatusBucketLabel(bucket)}</span>
                  {count !== undefined && (
                    <span className="text-[10.5px] tabular-nums opacity-75">{count}</span>
                  )}
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* Right: Search + < Today > + Refresh */}
      <div className="flex items-center gap-1.5 @max-[640px]:gap-1 no-drag @max-[800px]:w-full">
        <WorkspaceSearch
          className="w-[168px] @max-[800px]:flex-1 min-w-0"
          inputRef={searchInputRef}
          label={t('搜索日程或项目')}
          placeholder={isMacPlatform() ? t('搜索日程/项目... (⌘F)') : t('搜索日程/项目... (Ctrl+F)')}
          value={searchQuery}
          onChange={onSearchQueryChange}
          onEscape={onSearchEscape}
        />

        <div>
          <button
            {...shortcuts.trigger}
            title={t('查看日历快捷键')}
            aria-label={t('查看日历快捷键')}
            className={`size-[30px] @max-[640px]:size-[28px] rounded-md border flex items-center justify-center transition-colors cursor-pointer ${
              shortcuts.open
                ? 'bg-[#EBF2FF] border-[#C9DCFF] text-[#245BDB]'
                : 'bg-white border-[#DEE0E3] text-[#646A73] hover:text-[#1F2329] hover:bg-[#F5F6F7]'
            }`}
          >
            <Keyboard className="size-3.5" />
          </button>

          <div
            {...shortcuts.panel}
            role="region"
            aria-label={isMacPlatform() ? t('日历快捷键（macOS 风格）') : t('日历快捷键')}
            tabIndex={-1}
            onToggle={event => {
              if (event.newState === 'open') event.currentTarget.focus({ preventScroll: true })
            }}
            className="fixed inset-auto m-0 w-[290px] max-h-[calc(100vh-160px)] overflow-y-auto bg-white border border-[#DEE0E3] rounded-xl shadow-xl p-3"
          >
            <div className="text-[12px] font-semibold text-[#1F2329] mb-2">
              {isMacPlatform() ? t('日历快捷键（macOS 风格）') : t('日历快捷键')}
            </div>
            <div className="space-y-1.5">
              {CALENDAR_SHORTCUT_ITEMS.map((item) => (
                <div
                  key={item.keys}
                  className="flex items-center justify-between gap-2 text-[11px]"
                >
                  <span className="text-[#4E5969] whitespace-normal">{item.description}</span>
                  <kbd className="px-1.5 py-0.5 rounded bg-[#F2F4F7] border border-[#E5E7EB] text-[#1F2329] font-mono text-[10px] shrink-0">
                    {item.keys}
                  </kbd>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="inline-flex h-[30px] @max-[640px]:h-[28px] items-stretch border border-[#DEE0E3] rounded-md overflow-hidden bg-white">
          <button
            type="button"
            onClick={() => onNavigate(-1)}
            aria-label={t('上一周期')}
            className="w-[28px] @max-[640px]:w-[26px] inline-flex items-center justify-center hover:bg-[#F5F6F7] text-[#4E5969] cursor-pointer"
          >
            <ChevronLeft className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={onGoToToday}
            className="px-2.5 @max-[640px]:px-2 text-xs font-medium text-[#1F2329] hover:bg-[#F5F6F7] border-x border-[#EBEDF0] cursor-pointer"
          >
            {t('今天')}
          </button>
          <button
            type="button"
            onClick={() => onNavigate(1)}
            aria-label={t('下一周期')}
            className="w-[28px] @max-[640px]:w-[26px] inline-flex items-center justify-center hover:bg-[#F5F6F7] text-[#4E5969] cursor-pointer"
          >
            <ChevronRight className="size-3.5" />
          </button>
        </div>

        {/* Directional Sync Split Button (macOS EventKit only; local calendar on Windows/Linux) */}
        {isMacPlatform() ? (
          <div className="inline-flex items-center">
          <button
            type="button"
            onClick={() => (pendingOpsCount ? onPushToMac() : onPullFromMac())}
            disabled={loading || syncing}
            title={
              pendingOpsCount > 0
                ? t('将本地 {0} 项改动同步到 Mac 日历', pendingOpsCount)
                : t('从 Mac 日历拉取当前视图')
            }
            className={`h-[30px] @max-[640px]:h-[28px] pl-2.5 pr-2 @max-[640px]:pl-2 @max-[640px]:pr-1.5 rounded-l-md inline-flex items-center gap-1.5 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 ${
              pendingOpsCount > 0
                ? 'bg-[#245BDB] hover:bg-[#3370FF] text-white shadow-2xs'
                : 'border border-r-0 border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#1F2329]'
            }`}
          >
            <RefreshCw
              className={`size-3.5 shrink-0 ${loading || syncing ? 'animate-spin' : ''}`}
            />
            <span>
              {syncing
                ? t('同步中...')
                : pendingOpsCount > 0
                  ? t('同步到 Mac ({0})', pendingOpsCount)
                  : t('从 Mac 拉取')}
            </span>
          </button>

          <button
            {...syncMenu.trigger}
            onKeyDown={syncMenu.navigate}
            disabled={loading || syncing}
            aria-label={t('选择同步方向')}
            title={t('选择同步方向')}
            className={`h-[30px] @max-[640px]:h-[28px] w-[26px] @max-[640px]:w-[24px] rounded-r-md inline-flex items-center justify-center transition-colors cursor-pointer disabled:opacity-50 ${
              pendingOpsCount > 0
                ? 'bg-[#245BDB] hover:bg-[#3370FF] text-white border-l border-white/25'
                : 'border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[#646A73]'
            }`}
          >
            <ChevronDown
              className={`size-3.5 transition-transform ${syncMenu.open ? 'rotate-180' : ''}`}
            />
          </button>

          <div
            {...syncMenu.panel}
            onKeyDown={syncMenu.navigate}
            role="group"
            aria-label={t('选择同步方向')}
            className="fixed inset-auto m-0 w-[236px] max-h-[calc(100vh-16px)] overflow-y-auto bg-white border border-[#DEE0E3] rounded-xl shadow-xl p-1.5 text-xs whitespace-normal space-y-0.5"
          >
            <button
              type="button"
              disabled={!pendingOpsCount || loading || syncing}
              onClick={() => {
                syncMenu.close()
                onPushToMac()
              }}
              className="w-full px-2.5 py-2 rounded-lg enabled:hover:bg-[#F5F8FF] text-left flex items-start gap-2.5 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-default"
            >
              <Upload className="w-3.5 h-3.5 text-[#245BDB] shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="font-medium text-[#1F2329] flex items-center gap-1.5">
                  <span>{t('当前日历 → Mac 日历')}</span>
                  {pendingOpsCount > 0 && (
                    <span className="px-1.5 py-0.2 rounded-full text-[10px] font-semibold bg-[#EBF2FF] text-[#245BDB]">
                      {pendingOpsCount}
                    </span>
                  )}
                </div>
                <div className="text-[10px] text-[#8F959E] mt-0.5">
                  {pendingOpsCount ? t('同步日程变更，项目关联仅保存在本机') : t('没有待推送的改动')}
                </div>
              </div>
            </button>
            <button
              type="button"
              disabled={loading || syncing}
              onClick={() => {
                syncMenu.close()
                onPullFromMac()
              }}
              className="w-full px-2.5 py-2 rounded-lg hover:bg-[#F5F6F7] text-left flex items-start gap-2.5 transition-colors cursor-pointer"
            >
              <Download className="w-3.5 h-3.5 text-[#16794C] shrink-0 mt-0.5" />
              <div className="min-w-0">
                <div className="font-medium text-[#1F2329]">{t('Mac 日历 → 当前日历')}</div>
                <div className="text-[10px] text-[#8F959E] mt-0.5">
                  {t('更新当前视图，保留本地待推送改动')}
                </div>
              </div>
            </button>
          </div>
        </div>
        ) : (
          <span
            title={t('日程保存在本地 SQLite，不依赖外部日历服务')}
            className="h-[30px] @max-[640px]:h-[28px] px-2.5 rounded-md border border-[#EBEDF0] bg-[#FAFBFD] text-[#646A73] text-xs font-medium inline-flex items-center select-none"
          >
            {t('本地日历')}
          </span>
        )}
      </div>
    </header>
  )
}
