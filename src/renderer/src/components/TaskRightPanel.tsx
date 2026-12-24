import { getLanguagePreference, subscribeLanguage, t } from '../../../shared/i18n'
import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Copy, Sparkles, X } from 'lucide-react'
import type {
  AppSection,
  AttachedCalendarEventRef,
  CachedSummary,
  GanttRow,
  TaskChatImageAttachment,
  TriageQueueItem
} from '../../../shared/types'
import type { ThreadQueueState } from '../utils/chat-queue'
import { STATUS_META } from '../utils/ui-tokens'
import { SessionDetailDrawer } from './SessionDetailDrawer'
import { TaskChatPanel } from './TaskChatPanel'
import type { ChatGuide } from './WorkspaceTips'

export interface TaskRightPanelProps {
  chatGuide?: ChatGuide | null
  visible: boolean
  activeSection: AppSection
  rows: GanttRow[]
  triageItems: TriageQueueItem[]
  attachedRows: GanttRow[]
  attachedEvents: AttachedCalendarEventRef[]
  draftInjection?: { text: string; nonce: number; ephemeral?: boolean } | null
  onDraftInjectionConsumed?: () => void
  maxAttachments: number
  onToggleAttachRow: (row: GanttRow) => void
  onRemoveAttachedRow: (rowId: string) => void
  onRemoveAttachedEvent: (eventId: string) => void
  onClearChatAttachments: () => void
  onRestoreChatAttachments?: (rows: GanttRow[], events: AttachedCalendarEventRef[]) => void
  openTaskTabs: GanttRow[]
  activeTabId: string
  onSelectTab: (tabId: string) => void
  onCloseTaskTab: (rowId: string) => void
  windowStart: number
  windowEnd: number
  nowMs: number
  onSelectRowById: (rowId: string) => void
  onOpenCalendarDate?: (startAt: number, eventId: string) => void
  onRefreshTriage: () => void
  onBoardChanged: () => void
  onCalendarMutated: () => void
  onOpenNative: (
    row: GanttRow,
    mode?: 'default' | 'desktop' | 'terminal',
    options?: { preserveClipboard?: boolean }
  ) => void
  onOpenBindModal: (row: GanttRow, mode?: 'add' | 'replace') => void
  onUnbind: (row: GanttRow) => Promise<void>
  onOpenSettings: () => void
  onSummaryUpdated: (row: GanttRow, summary: CachedSummary) => void
  onToast: (message: string, type?: 'info' | 'success' | 'error') => void
}

const WIDTH_STORAGE_KEY = 'calcode.task-right-panel-width'
const MIN_WIDTH = 256 // A quarter of the minimum 1024px app window.

export const TaskRightPanel = memo(function TaskRightPanel({
  chatGuide,
  visible,
  activeSection,
  rows,
  triageItems,
  attachedRows,
  attachedEvents,
  draftInjection,
  onDraftInjectionConsumed,
  maxAttachments,
  onToggleAttachRow,
  onRemoveAttachedRow,
  onRemoveAttachedEvent,
  onClearChatAttachments,
  onRestoreChatAttachments,
  openTaskTabs,
  activeTabId,
  onSelectTab,
  onCloseTaskTab,
  windowStart,
  windowEnd,
  nowMs,
  onSelectRowById,
  onOpenCalendarDate,
  onRefreshTriage,
  onBoardChanged,
  onCalendarMutated,
  onOpenNative,
  onOpenBindModal,
  onUnbind,
  onOpenSettings,
  onSummaryUpdated,
  onToast
}: TaskRightPanelProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const panelRef = useRef<HTMLElement>(null)
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const triageItemsRef = useRef(triageItems)
  triageItemsRef.current = triageItems
  // A date change can temporarily remove a task from the board. Keep drafts, staged images, and queues in memory only.
  const drafts = useRef(new Map<string, string>())
  const sessionQueues = useRef(new Map<string, ThreadQueueState>())
  const sessionStagedImages = useRef(new Map<string, TaskChatImageAttachment[]>())
  const activeTaskTabRef = useRef<HTMLDivElement>(null)
  const tabContextMenuRef = useRef<HTMLDivElement>(null)
  const [tabContextMenu, setTabContextMenu] = useState<{ x: number; y: number; title: string } | null>(null)
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  const [maxWidth, setMaxWidth] = useState(viewportWidth)
  const [customWidth, setCustomWidth] = useState<number | null>(() => {
    try {
      const saved = Number(localStorage.getItem(WIDTH_STORAGE_KEY))
      if (Number.isFinite(saved) && saved >= MIN_WIDTH) return saved
    } catch { /* Use the default size. */ }
    return null
  })
  const width = customWidth ?? Math.max(MIN_WIDTH, Math.round(viewportWidth / 4))

  useEffect(() => {
    const parent = panelRef.current?.parentElement
    if (!parent) return
    const observer = new ResizeObserver(() => {
      setViewportWidth(window.innerWidth)
      setMaxWidth(Math.max(MIN_WIDTH, parent.clientWidth - 520))
    })
    observer.observe(parent)
    observer.observe(document.documentElement)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (visible) {
      activeTaskTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }, [activeTabId, visible, width, maxWidth, openTaskTabs.length])

  useEffect(() => {
    if (!tabContextMenu) return
    const close = () => setTabContextMenu(null)
    const onMouseDown = (e: MouseEvent) => {
      if (tabContextMenuRef.current?.contains(e.target as Node)) return
      close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [tabContextMenu])

  const handleTabContextMenu = useCallback((e: React.MouseEvent, title: string) => {
    e.preventDefault()
    const menuWidth = 152
    const menuHeight = 40
    const maxX = Math.max(8, (window.innerWidth || 1024) - menuWidth - 8)
    const maxY = Math.max(8, (window.innerHeight || 800) - menuHeight - 8)
    setTabContextMenu({
      x: Math.max(8, Math.min(e.clientX, maxX)),
      y: Math.max(8, Math.min(e.clientY, maxY)),
      title
    })
  }, [])

  const handleCopyTabTitle = useCallback(
    (title: string) => {
      setTabContextMenu(null)
      void navigator.clipboard
        ?.writeText(title)
        .then(() => onToast(t('已复制标题'), 'success'))
        .catch(() => {
          // Ignore clipboard failure
        })
    },
    [onToast]
  )

  const handleOpenNativeByRowId = useCallback((rowId: string, options?: { preserveClipboard?: boolean }) => {
    const target = rowsRef.current.find((r) => r.rowId === rowId)
    if (target) {
      onOpenNative(target, 'default', options)
      return
    }
    const triageItem = triageItemsRef.current.find((item) => item.rowId === rowId)
    if (!triageItem || triageItem.tool === 'event') return
    void window.api
      .openNativeApp({
        tool: triageItem.tool,
        sessionId: triageItem.sessionId,
        sessionTitle: triageItem.taskTitle,
        mode: 'default',
        preserveClipboard: options?.preserveClipboard
      })
      .then((res) => {
        if (!res.ok) {
          onToast(t('打开失败：{0}', res.message || t('请确认已安装对应客户端')), 'error')
        } else if (!options?.preserveClipboard) {
          onToast(res.message, res.copiedTitle ? 'info' : 'success')
        }
      })
      .catch((err) => {
        onToast(
          t('打开客户端出错：{0}', err instanceof Error ? err.message : String(err)),
          'error'
        )
      })
  }, [onOpenNative, onToast])

  const resize = (requested: number) => {
    setCustomWidth(Math.max(MIN_WIDTH, Math.min(maxWidth, Math.round(requested))))
  }

  const saveWidth = (value = customWidth) => {
    try {
      if (value === null) localStorage.removeItem(WIDTH_STORAGE_KEY)
      else localStorage.setItem(WIDTH_STORAGE_KEY, String(value))
    } catch { /* Resizing still works without storage. */ }
  }

  return (
    <section
      ref={panelRef}
      data-assistant
      style={{ width, maxWidth, display: visible ? 'flex' : 'none' }}
      className="shrink-0 h-full bg-canvas border-t border-l border-[#E2E4E8] flex-col relative select-none overflow-hidden"
    >
      <div
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label={t('调整右侧面板宽度')}
        aria-valuenow={Math.min(width, maxWidth)}
        aria-valuemin={MIN_WIDTH}
        aria-valuemax={maxWidth}
        onPointerDown={e => {
          if (e.button === 0) e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onDoubleClick={() => {
          setCustomWidth(null)
          saveWidth(null)
        }}
        onPointerMove={e => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) {
            resize((panelRef.current?.getBoundingClientRect().right ?? window.innerWidth) - e.clientX)
          }
        }}
        onLostPointerCapture={() => saveWidth()}
        onKeyDown={e => {
          if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
            e.preventDefault()
            resize((panelRef.current?.clientWidth ?? width) + (e.key === 'ArrowLeft' ? 24 : -24))
          }
        }}
        onKeyUp={() => saveWidth()}
        title={t('拖动或用方向键调整宽度，双击恢复默认')}
        className="absolute top-0 left-0 bottom-0 w-1.5 z-30 touch-none cursor-col-resize hover:bg-primary-bright/35 focus-visible:bg-primary-bright/35"
      />

      {/* Unified Top Tab Bar: 主会话 + Opened Task Session Tabs */}
      <div
        onKeyDown={e => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key) || e.metaKey || e.altKey || e.ctrlKey) return
          const tabs = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'))
          const index = tabs.indexOf(e.target as HTMLButtonElement)
          if (index < 0) return
          e.preventDefault()
          const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 :
            (index + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
          tabs[next].focus()
          tabs[next].click()
        }}
        className="h-[42px] px-2 pt-1.5 bg-[#F5F6F7] border-b border-[#E2E4E8] flex items-end gap-1 shrink-0">
        {/* Pinned Main Assistant Tab (hosts floating Triage approval card inside) */}
        <button
          type="button"
          aria-pressed={activeTabId === 'main'}
          onClick={() => onSelectTab('main')}
          className={`h-[34px] px-2.5 rounded-t-lg text-xs inline-flex items-center gap-1.5 shrink-0 transition-colors cursor-pointer border border-b-0 ${
            activeTabId === 'main'
              ? 'bg-white text-[#1F2329] font-semibold border-[#E2E4E8] -mb-px pb-px'
              : 'bg-transparent text-[#646A73] hover:text-[#1F2329] hover:bg-[#EAECEF] border-transparent'
          }`}
        >
          <Sparkles className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />
          <span>{t('主会话')}</span>
          {triageItems.length > 0 && (
            <span
              title={t('待决策')}
              className="px-1.5 py-0 rounded-full text-[10px] font-semibold bg-[#245BDB] text-white tabular-nums"
            >
              {triageItems.length}
            </span>
          )}
        </button>

        {/* Dynamic Task Session Tabs */}
        <div className="min-w-0 flex items-end gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:none]">
          {openTaskTabs.map((tabRow) => {
            const isActive = activeTabId === tabRow.rowId
            const statusMeta = STATUS_META[tabRow.status]
            return (
              <div
                key={tabRow.rowId}
                ref={isActive ? activeTaskTabRef : undefined}
                data-task-tab={tabRow.rowId}
                onContextMenu={(e) => handleTabContextMenu(e, tabRow.taskTitle)}
                title={`[${tabRow.projectName || t('未关联项目')}] ${tabRow.taskTitle}`}
                className={`group h-[34px] max-w-[min(168px,100%)] pl-2.5 pr-1.5 rounded-t-lg text-xs inline-flex items-center gap-1.5 shrink-0 transition-colors cursor-pointer border border-b-0 ${
                  isActive
                    ? 'bg-white text-[#1F2329] font-semibold border-[#E2E4E8] -mb-px pb-px'
                    : 'bg-transparent text-[#646A73] hover:text-[#1F2329] hover:bg-[#EAECEF] border-transparent'
                }`}
              >
                <button
                  type="button"
                  aria-pressed={isActive}
                  className="inline-flex items-center gap-1.5 min-w-0 h-full cursor-pointer"
                  onClick={() => onSelectTab(tabRow.rowId)}
                >
                  <span
                    style={{ backgroundColor: statusMeta.dot }}
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                  />
                  <span className="truncate flex-1">{tabRow.taskTitle}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onCloseTaskTab(tabRow.rowId)}
                  aria-label={t('关闭 {0}', tabRow.taskTitle)}
                  className={`p-0.5 rounded hover:bg-[#E2E4E8] text-[#8F959E] hover:text-[#1F2329] transition-opacity cursor-pointer shrink-0 ${
                    isActive ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
                  }`}
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            )
          })}
        </div>
      </div>

      {tabContextMenu && (
        <div
          ref={tabContextMenuRef}
          role="menu"
          data-tab-context-menu=""
          style={{ position: 'fixed', left: tabContextMenu.x, top: tabContextMenu.y }}
          className="z-[90] min-w-[144px] rounded-lg bg-white border border-[#DEE0E3] shadow-lg p-1 text-xs"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => handleCopyTabTitle(tabContextMenu.title)}
            className="w-full px-2.5 py-1.5 rounded-md flex items-center gap-2 text-left text-[#1F2329] hover:bg-[#F2F4F7] cursor-pointer whitespace-nowrap"
          >
            <Copy className="w-3.5 h-3.5 text-[#646A73] shrink-0" />
            <span>{t('复制标题文本')}</span>
          </button>
        </div>
      )}

      {/* Active Tab Content */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {openTaskTabs.map(row => (
          <SessionDetailDrawer
            key={JSON.stringify([row.rowId, row.tool, row.sessionId])}
            drafts={drafts.current}
            sessionQueues={sessionQueues.current}
            sessionStagedImages={sessionStagedImages.current}
            visible={visible && activeTabId === row.rowId}
            compact={Math.min(width, maxWidth) < 440}
            row={row}
            nowMs={nowMs}
            onOpenNative={onOpenNative}
            onOpenBindModal={onOpenBindModal}
            onUnbind={onUnbind}
            onOpenSettings={onOpenSettings}
            onSummaryUpdated={onSummaryUpdated}
            onToast={onToast}
          />
        ))}
        <TaskChatPanel
          chatGuide={chatGuide}
          visible={visible && activeTabId === 'main'}
          tabHidden={activeTabId !== 'main'}
          activeSection={activeSection}
          rows={rows}
          windowStart={windowStart}
          windowEnd={windowEnd}
          triageItems={triageItems}
          attachedRows={attachedRows}
          attachedEvents={attachedEvents}
          draftInjection={draftInjection}
          onDraftInjectionConsumed={onDraftInjectionConsumed}
          maxAttachments={maxAttachments}
          onToggleAttachRow={onToggleAttachRow}
          onRemoveAttachedRow={onRemoveAttachedRow}
          onRemoveAttachedEvent={onRemoveAttachedEvent}
          onClearChatAttachments={onClearChatAttachments}
          onRestoreChatAttachments={onRestoreChatAttachments}
          onRefreshTriage={onRefreshTriage}
          onOpenNativeByRowId={handleOpenNativeByRowId}
          onBoardChanged={onBoardChanged}
          onToast={onToast}
          onSelectRowById={onSelectRowById}
          onOpenCalendarDate={onOpenCalendarDate}
          onCalendarMutated={onCalendarMutated}
          onOpenSettings={onOpenSettings}
        />
      </div>
    </section>
  )
})
