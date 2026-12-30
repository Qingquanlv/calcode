import type { RefObject } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, RefreshCw, X, Zap } from 'lucide-react'
import { t } from '../../../shared/i18n'
import type { TriageQueueItem } from '../../../shared/types'

/**
 * Cohesive seam binding Workbench triage state to the docked TriageInboxPanel
 * without drilling 11 separate props through TaskChatPanel.
 */
export interface TriageDockBinding {
  collapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  filterTagId?: string | null
  filterTagName?: string | null
  onClearTagFilter?: () => void
  focusItemKey?: string | null
  onSelectItem?: (item: TriageQueueItem) => void
  reviewWindowLabel?: string | null
  etrByItemId?: ReadonlyMap<string, string>
  onOpenTagChat?: (tagId: string) => void
  onResolved?: (item: TriageQueueItem, action: string, receipt: { ok: boolean }) => void
}

export interface TriageCategoryMeta {
  dot: string
  color: string
  label: string
}

export function formatTriageWaitShort(waitingSinceAt: number): string {
  const mins = Math.max(0, Math.floor((Date.now() - waitingSinceAt) / 60_000))
  if (mins < 1) return t('刚刚')
  if (mins < 60) return `${mins}m`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m > 0 ? `${h}h${m}m` : `${h}h`
}

export function formatTriageCrossDayDate(ts: number | null | undefined): string | null {
  if (!ts || !Number.isFinite(ts)) return null
  const target = new Date(ts)
  const now = new Date()
  if (
    target.getFullYear() === now.getFullYear() &&
    target.getMonth() === now.getMonth() &&
    target.getDate() === now.getDate()
  ) {
    return null
  }
  return `${target.getMonth() + 1}/${target.getDate()}`
}

export function TriageDockHeader({
  collapsed,
  onToggleCollapsed,
  headerItem,
  activeItem,
  activeIndex,
  allCount,
  visibleCount,
  blockerCount,
  blockersOnly,
  onToggleBlockersOnly,
  onSelectAll,
  filterTagId,
  filterTagName,
  firstVisibleTagName,
  onClearTagFilter,
  hasAnyBounceError,
  reviewWindowLabel,
  showQueueList,
  onToggleQueueList,
  onStep,
  onRefresh,
  getCategoryMeta
}: {
  collapsed: boolean
  onToggleCollapsed: () => void
  headerItem: TriageQueueItem
  activeItem: TriageQueueItem | null
  activeIndex: number
  allCount: number
  visibleCount: number
  blockerCount: number
  blockersOnly: boolean
  onToggleBlockersOnly: () => void
  onSelectAll: () => void
  filterTagId?: string | null
  filterTagName?: string | null
  firstVisibleTagName?: string | null
  onClearTagFilter?: () => void
  hasAnyBounceError: boolean
  reviewWindowLabel?: string | null
  showQueueList: boolean
  onToggleQueueList: () => void
  onStep: (delta: -1 | 1) => void
  onRefresh: () => void
  getCategoryMeta: (item: TriageQueueItem) => TriageCategoryMeta
}) {
  const headerMeta = getCategoryMeta(headerItem)
  const toggleLabel = collapsed ? t('展开待决策卡片') : t('收起待决策卡片')
  return (
    <div
      data-triage-header=""
      className={`min-h-[36px] px-3 py-1.5 flex items-center justify-between gap-2 transition-colors ${
        collapsed ? 'bg-[#EEF4FF] hover:bg-[#E4EEFF]' : 'bg-[#F2F5FB] border-b border-[#E2E8F4]'
      }`}
    >
      <div className="flex items-center gap-1.5 min-w-0 flex-1 flex-wrap">
        <button
          type="button"
          onClick={onToggleCollapsed}
          title={toggleLabel}
          aria-expanded={!collapsed}
          className="inline-flex items-center gap-1 text-[12px] font-semibold text-[#1F2329] hover:text-[#245BDB] cursor-pointer shrink-0"
        >
          <Zap className="w-3.5 h-3.5 text-[#D97706] shrink-0" />
          <span>{t('待决策')}</span>
        </button>

        <span data-triage-count="" className="px-1.5 py-0 rounded-full text-[10.5px] font-semibold bg-[#245BDB] text-white tabular-nums shrink-0">
          {activeItem ? `${activeIndex + 1}/${visibleCount}` : `0/${allCount}`}
        </span>

        {hasAnyBounceError && collapsed && <span className="w-2 h-2 rounded-full bg-[#DC2626] shrink-0" />}

        {collapsed ? (
          <button
            type="button"
            onClick={onToggleCollapsed}
            className="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer group text-[12px]"
          >
            <span style={{ backgroundColor: headerMeta.dot }} className="w-1.5 h-1.5 rounded-full shrink-0" />
            <span data-triage-preview="" className="text-[#1F2329] group-hover:text-[#245BDB] truncate font-medium">
              {headerItem.taskTitle}
            </span>
            <span className="text-[#C2C6CE] shrink-0">·</span>
            <span style={{ color: headerMeta.color }} className="text-[11px] shrink-0">
              {headerMeta.label}
            </span>
          </button>
        ) : (
          <div className="inline-flex items-center gap-1 ml-0.5 text-[11px] flex-wrap">
            <button
              type="button"
              onClick={onSelectAll}
              className={`px-1.5 py-0.5 rounded transition-colors cursor-pointer ${
                !blockersOnly && !filterTagId
                  ? 'bg-[#245BDB] text-white font-medium'
                  : 'bg-white border border-[#DCE3F1] text-[#646A73] hover:text-[#1F2329]'
              }`}
            >
              {t('全部 ({0})', allCount)}
            </button>
            <button
              type="button"
              onClick={onToggleBlockersOnly}
              className={`px-1.5 py-0.5 rounded transition-colors cursor-pointer ${
                blockersOnly
                  ? 'bg-[#245BDB] text-white font-medium'
                  : 'bg-white border border-[#DCE3F1] text-[#646A73] hover:text-[#1F2329]'
              }`}
            >
              {t('只看阻塞 ({0})', blockerCount)}
            </button>
            {filterTagId && (
              <span
                data-triage-tag-filter={filterTagId}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 font-medium"
              >
                <span className="truncate max-w-[110px]">
                  #{filterTagName || firstVisibleTagName || filterTagId}
                </span>
                <span className="tabular-nums">({visibleCount})</span>
                {onClearTagFilter && (
                  <button
                    type="button"
                    aria-label={t('清除标签筛选')}
                    onClick={onClearTagFilter}
                    className="hover:text-amber-950 cursor-pointer"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="flex items-center gap-1 shrink-0">
        {!collapsed && reviewWindowLabel && (
          <span className="px-1.5 py-0.5 rounded bg-[#F0EBFF] text-[#6B3FD1] text-[10.5px] font-medium tabular-nums">
            {reviewWindowLabel}
          </span>
        )}

        {!collapsed && visibleCount > 1 && (
          <>
            <button
              type="button"
              onClick={() => onStep(-1)}
              title={t('上一条')}
              className="p-0.5 rounded hover:bg-[#E4E9F4] text-[#646A73] hover:text-[#1F2329] cursor-pointer"
            >
              <ChevronLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => onStep(1)}
              title={t('下一条')}
              className="p-0.5 rounded hover:bg-[#E4E9F4] text-[#646A73] hover:text-[#1F2329] cursor-pointer"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onToggleQueueList}
              title={showQueueList ? t('仅看单卡') : t('显示队列')}
              className="px-1.5 py-0.5 rounded text-[11px] text-[#646A73] hover:text-[#1F2329] hover:bg-[#E4E9F4] cursor-pointer transition-colors"
            >
              {showQueueList ? t('仅看单卡') : t('显示队列')}
            </button>
          </>
        )}

        {!collapsed && (
          <button
            type="button"
            onClick={onRefresh}
            title={t('刷新待决策队列')}
            className="p-1 rounded hover:bg-[#E4E9F4] text-[#646A73] hover:text-[#1F2329] cursor-pointer"
          >
            <RefreshCw className="w-3 h-3" />
          </button>
        )}

        <button
          type="button"
          onClick={onToggleCollapsed}
          data-triage-toggle=""
          title={toggleLabel}
          aria-label={toggleLabel}
          aria-expanded={!collapsed}
          className={`inline-flex items-center gap-0.5 rounded cursor-pointer transition-colors ${
            collapsed
              ? 'px-1.5 py-0.5 text-[11px] font-medium text-[#245BDB] hover:bg-[#DCE8FF]'
              : 'p-1 text-[#646A73] hover:text-[#1F2329] hover:bg-[#E4E9F4]'
          }`}
        >
          {collapsed && <span>{t('展开决策卡')}</span>}
          {collapsed ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
        </button>
      </div>
    </div>
  )
}

export function TriageQueueStrip({
  items,
  activeItemId,
  expandAll,
  onToggleExpandAll,
  etrByItemId,
  activeRowRef,
  onSelect,
  getCategoryMeta
}: {
  items: TriageQueueItem[]
  activeItemId: string | null
  expandAll: boolean
  onToggleExpandAll: () => void
  etrByItemId?: ReadonlyMap<string, string>
  activeRowRef: RefObject<HTMLButtonElement | null>
  onSelect: (item: TriageQueueItem) => void
  getCategoryMeta: (item: TriageQueueItem) => TriageCategoryMeta
}) {
  return (
    <div data-triage-queue-strip="" className="bg-[#FAFBFD]">
      <div className={`${expandAll ? 'max-h-[240px]' : 'max-h-[116px]'} overflow-y-auto px-2 py-1.5 space-y-1`}>
        {items.map((item) => {
          const isSelected = activeItemId === item.itemId
          const catMeta = getCategoryMeta(item)
          const crossDay = formatTriageCrossDayDate(item.startAt ?? item.waitingSinceAt)
          const itemEtr = etrByItemId?.get(item.itemId)
          return (
            <button
              key={item.itemId}
              ref={isSelected ? activeRowRef : undefined}
              type="button"
              data-triage-queue-item={item.itemId}
              aria-pressed={isSelected}
              onClick={() => onSelect(item)}
              className={`w-full px-2 py-1 rounded-lg flex items-center gap-1.5 text-left text-[11.5px] border cursor-pointer transition-colors ${
                isSelected
                  ? 'bg-[#EDF3FF] border-[#93B4FF] text-[#1F2329] font-semibold shadow-[inset_3px_0_0_#245BDB]'
                  : 'bg-white border-transparent hover:border-[#E2E5EC] text-[#4E5969]'
              }`}
            >
              <span style={{ backgroundColor: catMeta.dot }} className="w-1.5 h-1.5 rounded-full shrink-0" />
              <span className="flex-1 min-w-0 truncate">{item.taskTitle}</span>
              {item.lastReplyError && (
                <span
                  title={t('上次发送失败：{0}', item.lastReplyError)}
                  className="w-1.5 h-1.5 rounded-full bg-[#DC2626] shrink-0"
                />
              )}
              {crossDay && (
                <span
                  data-cross-day-date={crossDay}
                  className="px-1 py-0 rounded bg-[#F2F3F5] text-[#646A73] text-[10px] tabular-nums shrink-0"
                >
                  {crossDay}
                </span>
              )}
              <span className="text-[10.5px] text-[#8F959E] tabular-nums shrink-0">
                {itemEtr ?? formatTriageWaitShort(item.waitingSinceAt)}
              </span>
            </button>
          )
        })}
      </div>
      {items.length > 3 && (
        <button
          type="button"
          onClick={onToggleExpandAll}
          className="w-full py-1 px-2.5 border-t border-[#EEF0F4] bg-[#F5F7FB] hover:bg-[#ECF1FA] text-[10.5px] text-[#4E5969] hover:text-[#245BDB] flex items-center justify-center gap-1 cursor-pointer transition-colors"
        >
          {expandAll ? (
            <>
              <ChevronUp className="w-3 h-3" />
              <span>{t('收起列表')}</span>
            </>
          ) : (
            <>
              <ChevronDown className="w-3 h-3" />
              <span>{t('展开全部 {0} 项（可滚动查看剩余 {1} 项）', items.length, items.length - 3)}</span>
            </>
          )}
        </button>
      )}
    </div>
  )
}
