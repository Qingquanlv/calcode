import {
  AtSign,
  ChartGantt,
  Check,
  ClipboardPaste,
  Copy,
  CopyPlus,
  MessageSquare,
  Pencil,
  Plus,
  Scissors,
  Trash2,
  X
} from 'lucide-react'
import { t } from '../../../shared/i18n'
import { formatPrimaryShortcut, isMacPlatform } from '../../../shared/platform'
import type {
  CalendarEventAutomation,
  CalendarEventItem,
  GanttRow,
  SessionStatus,
  TriageQueueItem
} from '../../../shared/types'
import { endOfDay } from '../utils/calendar-range'
import { resolveCalendarEventCompletionControl } from '../utils/gantt-completion'

export type CalendarContextMenuState =
  | { kind: 'event'; x: number; y: number; event: CalendarEventItem }
  | { kind: 'slot'; x: number; y: number; startAt: number; allDay?: boolean }

export interface CalendarBatchActionBarProps {
  selectedCount: number
  getSelectedEvents: () => CalendarEventItem[]
  onAttachEventToChat?: (
    event: CalendarEventItem,
    options?: { openMainChat?: boolean; toggle?: boolean }
  ) => void
  onDuplicateEvents: (targets: CalendarEventItem[]) => void
  onRemoveEvents: (targets: CalendarEventItem[]) => void
  onClearSelection: () => void
}

export function CalendarBatchActionBar({
  selectedCount,
  getSelectedEvents,
  onAttachEventToChat,
  onDuplicateEvents,
  onRemoveEvents,
  onClearSelection
}: CalendarBatchActionBarProps) {
  if (selectedCount < 2) return null

  return (
    <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-40 flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white/95 backdrop-blur border border-[#D8E1F0] shadow-[0_6px_20px_rgba(31,35,41,0.14)] text-[11.5px] select-none">
      <span className="px-1.5 font-semibold text-[#245BDB] tabular-nums">
        {t('已选中 {0} 项', selectedCount)}
      </span>
      <div className="h-3.5 w-px bg-[#E5E7EB] mx-0.5" />
      {onAttachEventToChat && (
        <button
          type="button"
          onClick={() => {
            const targets = getSelectedEvents()
            for (const item of targets) {
              onAttachEventToChat(item, { openMainChat: true })
            }
          }}
          className="px-2 py-1 rounded-lg hover:bg-[#EEF3FF] text-[#245BDB] font-medium inline-flex items-center gap-1 cursor-pointer transition-colors"
        >
          <AtSign className="w-3.5 h-3.5" />
          <span>{t('引入到主会话')}</span>
        </button>
      )}
      <button
        type="button"
        onClick={() => onDuplicateEvents(getSelectedEvents())}
        className="px-2 py-1 rounded-lg hover:bg-[#F5F6F7] text-[#1F2329] inline-flex items-center gap-1 cursor-pointer transition-colors"
      >
        <CopyPlus className="w-3.5 h-3.5 text-[#646A73]" />
        <span>{t('副本')}</span>
      </button>
      <button
        type="button"
        onClick={() => onRemoveEvents(getSelectedEvents())}
        className="px-2 py-1 rounded-lg hover:bg-[#FEF3F2] text-[#B42318] inline-flex items-center gap-1 cursor-pointer transition-colors"
      >
        <Trash2 className="w-3.5 h-3.5" />
        <span>{t('删除')}</span>
      </button>
      <button
        type="button"
        onClick={onClearSelection}
        title={t('取消选中 / 关闭菜单')}
        aria-label={t('取消选中 / 关闭菜单')}
        className="p-1 rounded-lg hover:bg-[#F2F3F5] text-[#8F959E] hover:text-[#1F2329] cursor-pointer transition-colors ml-0.5"
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}

export interface CalendarContextMenuProps {
  contextMenu: CalendarContextMenuState | null
  rangeEndAt: number
  automationsMap?: Record<string, CalendarEventAutomation>
  completedManualEventIds?: ReadonlySet<string>
  liveRowStatusByEventId?: ReadonlyMap<string, SessionStatus>
  boardRowsByEventId?: ReadonlyMap<string, readonly GanttRow[]>
  triageCategoryByEventId?: ReadonlyMap<string, TriageQueueItem['category']>
  triageByRowId?: ReadonlyMap<string, Pick<TriageQueueItem, 'category'>>
  selectedEventIdsCount: number
  selectedEventIdSet: ReadonlySet<string>
  attachedEventIds?: ReadonlySet<string>
  clipboardEvents: CalendarEventItem[]
  getSelectedEvents: () => CalendarEventItem[]
  onClose: () => void
  onEditEvent: (event: CalendarEventItem) => void
  onCreateEventAtSlot: (slot: { startAt: number; endAt: number; allDay?: boolean }) => void
  onOpenSubsession?: (event: CalendarEventItem, automation?: CalendarEventAutomation | null) => void
  onJumpToGantt?: (event?: CalendarEventItem) => void
  onAttachEventToChat?: (
    event: CalendarEventItem,
    options?: { openMainChat?: boolean; toggle?: boolean }
  ) => void
  onToggleEventCompletion?: (
    event: CalendarEventItem,
    options?: {
      automation?: CalendarEventAutomation | null
      completedManualEventIds?: ReadonlySet<string>
    }
  ) => void
  onCopyEvents: (targets: CalendarEventItem[]) => void
  onRemoveEvent: (ev: CalendarEventItem) => void
  onRemoveEvents: (targets: CalendarEventItem[], cut?: boolean) => void
  onDuplicateEvents: (targets: CalendarEventItem[]) => void
  onPasteEvents: (targetSlot: { startAt: number; allDay?: boolean }) => void
}

export function CalendarContextMenu({
  contextMenu,
  rangeEndAt,
  automationsMap,
  completedManualEventIds,
  liveRowStatusByEventId,
  boardRowsByEventId,
  triageCategoryByEventId,
  triageByRowId,
  selectedEventIdsCount,
  selectedEventIdSet,
  attachedEventIds,
  clipboardEvents,
  getSelectedEvents,
  onClose,
  onEditEvent,
  onCreateEventAtSlot,
  onOpenSubsession,
  onJumpToGantt,
  onAttachEventToChat,
  onToggleEventCompletion,
  onCopyEvents,
  onRemoveEvent,
  onRemoveEvents,
  onDuplicateEvents,
  onPasteEvents
}: CalendarContextMenuProps) {
  if (!contextMenu) return null

  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 800

  return (
    <div
      onMouseDown={(e) => e.stopPropagation()}
      style={{
        left: Math.max(8, Math.min(contextMenu.x, viewportWidth - 210)),
        top: Math.max(8, Math.min(contextMenu.y, viewportHeight - 310))
      }}
      className="fixed z-50 w-[196px] bg-white border border-[#DEE0E3] rounded-xl shadow-xl py-1.5 px-1 text-xs select-none"
    >
      {contextMenu.kind === 'event' ? (
        <>
          <button
            type="button"
            onClick={() => {
              const ev = contextMenu.event
              onClose()
              onEditEvent(ev)
            }}
            className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center justify-between text-[#1F2329] cursor-pointer"
          >
            <span className="inline-flex items-center gap-2">
              <Pencil className="w-3.5 h-3.5 text-[#646A73]" />
              <span>{contextMenu.event.isReadOnly ? t('查看日程') : t('编辑日程')}</span>
            </span>
          </button>

          {onOpenSubsession && (() => {
            const ev = contextMenu.event
            const auto = automationsMap?.[ev.eventId] ?? null
            if (!(ev.projectName || auto?.agentTool || auto?.createdSessionId || auto?.tagId)) {
              return null
            }
            return (
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onOpenSubsession(ev, auto)
                }}
                className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center justify-between text-[#1F2329] cursor-pointer"
              >
                <span className="inline-flex items-center gap-2">
                  <MessageSquare className="w-3.5 h-3.5 text-[#245BDB]" />
                  <span>{t('打开子会话')}</span>
                </span>
              </button>
            )
          })()}

          {onJumpToGantt && (
            <button
              type="button"
              onClick={() => {
                const ev = contextMenu.event
                onClose()
                onJumpToGantt(ev)
              }}
              className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center justify-between text-[#1F2329] cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <ChartGantt className="w-3.5 h-3.5 text-[#245BDB]" />
                <span>{t('在甘特图中查看')}</span>
              </span>
            </button>
          )}

          {onAttachEventToChat && (() => {
            const ev = contextMenu.event
            const multiSelected =
              selectedEventIdSet.has(ev.eventId) && selectedEventIdsCount > 1
                ? getSelectedEvents()
                : []
            if (multiSelected.length > 1) {
              return (
                <button
                  type="button"
                  onClick={() => {
                    onClose()
                    for (const item of multiSelected) {
                      onAttachEventToChat(item, { openMainChat: true })
                    }
                  }}
                  className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center justify-between text-[#1F2329] cursor-pointer"
                >
                  <span className="inline-flex items-center gap-2">
                    <AtSign className="w-3.5 h-3.5 text-[#245BDB]" />
                    <span>{t('引入已选 {0} 条到主会话', multiSelected.length)}</span>
                  </span>
                </button>
              )
            }
            const isAttached = Boolean(attachedEventIds?.has(ev.eventId))
            return (
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onAttachEventToChat(ev, { openMainChat: true, toggle: isAttached })
                }}
                className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center justify-between text-[#1F2329] cursor-pointer"
              >
                <span className="inline-flex items-center gap-2">
                  <AtSign className={`w-3.5 h-3.5 ${isAttached ? 'text-[#15803D]' : 'text-[#245BDB]'}`} />
                  <span>{isAttached ? t('移出主会话引用') : t('引入到主会话')}</span>
                </span>
              </button>
            )
          })()}

          <button
            type="button"
            onClick={() => {
              const ev = contextMenu.event
              const targets =
                selectedEventIdSet.has(ev.eventId) && selectedEventIdsCount > 1
                  ? getSelectedEvents()
                  : [ev]
              onClose()
              onCopyEvents(targets)
            }}
            className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center justify-between text-[#1F2329] cursor-pointer"
          >
            <span className="inline-flex items-center gap-2">
              <Copy className="w-3.5 h-3.5 text-[#646A73]" />
              <span>{t('复制')}</span>
            </span>
            <span className="text-[10px] text-[#8F959E]">{formatPrimaryShortcut('C')}</span>
          </button>

          {!contextMenu.event.isReadOnly && (
            <button
              type="button"
              onClick={() => {
                const ev = contextMenu.event
                const targets =
                  selectedEventIdSet.has(ev.eventId) && selectedEventIdsCount > 1
                    ? getSelectedEvents()
                    : [ev]
                onClose()
                onRemoveEvents(targets, true)
              }}
              className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center justify-between text-[#1F2329] cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <Scissors className="w-3.5 h-3.5 text-[#646A73]" />
                <span>{t('剪切')}</span>
              </span>
              <span className="text-[10px] text-[#8F959E]">{formatPrimaryShortcut('X')}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => {
              const ev = contextMenu.event
              const targets =
                selectedEventIdSet.has(ev.eventId) && selectedEventIdsCount > 1
                  ? getSelectedEvents()
                  : [ev]
              onClose()
              onDuplicateEvents(targets)
            }}
            className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center justify-between text-[#1F2329] cursor-pointer"
          >
            <span className="inline-flex items-center gap-2">
              <CopyPlus className="w-3.5 h-3.5 text-[#646A73]" />
              <span>{t('创建副本')}</span>
            </span>
            <span className="text-[10px] text-[#8F959E]">{formatPrimaryShortcut('D')}</span>
          </button>

          {onToggleEventCompletion && (() => {
            const ev = contextMenu.event
            const auto = automationsMap?.[ev.eventId] ?? null
            const completion = resolveCalendarEventCompletionControl({
              event: ev,
              automation: auto,
              completedManualEventIds,
              liveRowStatus: liveRowStatusByEventId?.get(ev.eventId) ?? null,
              matchedRows: boardRowsByEventId?.get(ev.eventId),
              triageCategory: triageCategoryByEventId?.get(ev.eventId) ?? null,
              triageByRowId
            })
            if (!completion.visible) return null
            return (
              <>
                <div className="my-1 border-t border-[#F0F1F4]" />
                <button
                  type="button"
                  onClick={() => {
                    onClose()
                    onToggleEventCompletion(ev, {
                      automation: auto,
                      completedManualEventIds
                    })
                  }}
                  className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center justify-between text-[#1F2329] cursor-pointer"
                >
                  <span className="inline-flex items-center gap-2">
                    <Check className="w-3.5 h-3.5 text-[#646A73]" />
                    <span>{completion.completed ? t('重新打开任务') : t('标记完成')}</span>
                  </span>
                </button>
              </>
            )
          })()}

          {(() => {
            const ev = contextMenu.event
            const multiSelected =
              selectedEventIdSet.has(ev.eventId) && selectedEventIdsCount > 1
                ? getSelectedEvents().filter((item) => !item.isReadOnly)
                : []
            if (multiSelected.length > 1) {
              return (
                <>
                  <div className="my-1 border-t border-[#F0F1F4]" />
                  <button
                    type="button"
                    onClick={() => {
                      onClose()
                      onRemoveEvents(multiSelected)
                    }}
                    className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#FEF3F2] flex items-center justify-between text-[#B42318] cursor-pointer"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>{t('删除已选 ({0})', multiSelected.length)}</span>
                    </span>
                    <span className="text-[10px] text-[#B42318]/70">{isMacPlatform() ? '⌫' : 'Del'}</span>
                  </button>
                </>
              )
            }
            if (ev.isReadOnly) return null
            return (
              <>
                <div className="my-1 border-t border-[#F0F1F4]" />
                <button
                  type="button"
                  onClick={() => {
                    onClose()
                    onRemoveEvent(ev)
                  }}
                  className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#FEF3F2] flex items-center justify-between text-[#B42318] cursor-pointer"
                >
                  <span className="inline-flex items-center gap-2">
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{t('删除')}</span>
                  </span>
                  <span className="text-[10px] text-[#B42318]/70">⌫</span>
                </button>
              </>
            )
          })()}
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={() => {
              const slot = contextMenu
              onClose()
              onCreateEventAtSlot({
                startAt: slot.startAt,
                endAt: slot.allDay
                  ? endOfDay(slot.startAt).getTime()
                  : Math.min(slot.startAt + 3600_000, rangeEndAt),
                allDay: slot.allDay
              })
            }}
            className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center gap-2 text-[#1F2329] cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5 text-[#245BDB]" />
            <span>{t('在此处新建日程')}</span>
          </button>

          <button
            type="button"
            disabled={clipboardEvents.length === 0}
            onClick={() => {
              const slot = contextMenu
              onClose()
              onPasteEvents({ startAt: slot.startAt, allDay: slot.allDay })
            }}
            className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] disabled:opacity-40 flex items-center justify-between gap-2 text-[#1F2329] cursor-pointer disabled:cursor-default"
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              <ClipboardPaste className="w-3.5 h-3.5 text-[#646A73] shrink-0" />
              <span className="truncate">
                {clipboardEvents.length === 1
                  ? t('粘贴「{0}」', clipboardEvents[0].title)
                  : clipboardEvents.length > 1
                    ? t('粘贴 {0} 条日程', clipboardEvents.length)
                    : t('粘贴日程')}
              </span>
            </span>
            <span className="text-[10px] text-[#8F959E] shrink-0">{formatPrimaryShortcut('V')}</span>
          </button>
        </>
      )}
    </div>
  )
}
