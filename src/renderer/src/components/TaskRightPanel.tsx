import { getLanguagePreference, subscribeLanguage, t } from '../../../shared/i18n'
import { memo, useCallback, useEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react'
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
import { buildDraftKey } from '../utils/composer-scope'
import { STATUS_META } from '../utils/ui-tokens'
import { clampPanelWidth, createInitialPanelState, reducePanel } from '../utils/workbench-panel'
import { SessionDetailDrawer } from './SessionDetailDrawer'
import { TaskChatPanel } from './TaskChatPanel'
import { ALL_REVIEWS, ReviewList, type Workbench } from './Workbench'
import { TagChat } from './TagChat'
import { ChatStateBadge, TagChatOption } from './ChatStateBadge'
import { TriageInboxPanel } from './TriageInboxPanel'
import type { ChatGuide } from './WorkspaceTips'

export interface TaskRightPanelProps {
  workbench?: Workbench
  onDeepDive?: (text:string)=>void
  onOpenWorkCalendar?: ()=>void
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
  workbench, onDeepDive, onOpenWorkCalendar,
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
  const [addingTag,setAddingTag] = useState(false)
  const [creating,setCreating] = useState(false)
  const panel = workbench?.panel ?? 'main'
  const main = activeTabId === 'main' && panel === 'main'
  const reviewing = activeTabId === 'main' && panel === 'review'
  const lastViewed = useRef<Pick<TriageQueueItem,'itemId'|'lastMessageTs'|'eventId'|'tagId'> | null>(null)
  const selectedDecision = workbench?.selected?.item
  useEffect(()=>{
    if (visible && reviewing) lastViewed.current = selectedDecision ?? null
  },[visible,reviewing,selectedDecision])
  const viewed = lastViewed.current
  const decisionRef = viewed ? { itemId:viewed.itemId, eventId:viewed.eventId, lastMessageTs:viewed.lastMessageTs } : undefined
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
  const [panelState, dispatchPanel] = useReducer(
    reducePanel,
    undefined,
    () => createInitialPanelState({ open: visible, viewportWidth: window.innerWidth })
  )
  const [customWidth, setCustomWidth] = useState<number | null>(() => {
    try {
      const saved = Number(localStorage.getItem(WIDTH_STORAGE_KEY))
      if (Number.isFinite(saved) && saved >= MIN_WIDTH) return clampPanelWidth(saved, window.innerWidth)
    } catch { /* Use the default size. */ }
    return null
  })
  const width = customWidth ?? clampPanelWidth(Math.round(viewportWidth / 4), viewportWidth)
  const activeDraftScopeKey = buildDraftKey({
    threadId: activeTabId === 'main' ? panel : `task:${activeTabId}`,
    reviewKey: reviewing ? workbench?.selected?.key ?? null : null,
    reviewVersion: reviewing ? workbench?.selected?.item?.lastMessageTs ?? null : null
  })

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
    const clamped = Math.min(maxWidth, clampPanelWidth(requested, viewportWidth))
    setCustomWidth(clamped)
    dispatchPanel({ type: 'set_width', widthPx: clamped, viewportWidth })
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
      data-draft-scope={activeDraftScopeKey}
      data-panel-tab={panelState.current.tab}
      style={{ width, maxWidth, display: visible ? 'flex' : 'none' }}
      className="shrink-0 h-full bg-canvas border-t border-l border-[#E2E4E8] flex-col relative select-none overflow-clip"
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
        className="h-[48px] px-2 pt-1.5 overflow-x-auto [scrollbar-width:none] bg-[#F5F6F7] border-b border-[#E2E4E8] flex items-end gap-1 shrink-0">
        {/* Pinned Main Assistant Tab (hosts floating Triage approval card inside) */}
        <button
          type="button"
          aria-pressed={main}
          onClick={() => workbench ? workbench.open('main') : onSelectTab('main')}
          className={`h-[34px] px-2.5 rounded-t-lg text-xs inline-flex items-center gap-1.5 shrink-0 transition-colors cursor-pointer border border-b-0 ${
            main
              ? 'bg-white text-[#1F2329] font-semibold border-[#E2E4E8] -mb-px pb-px'
              : 'bg-transparent text-[#646A73] hover:text-[#1F2329] hover:bg-[#EAECEF] border-transparent'
          }`}
        >
          <Sparkles className="w-3.5 h-3.5 text-[#245BDB] shrink-0" />
          <span>{t('主会话')}</span>
          {workbench && <ChatStateBadge />}
          {!workbench && triageItems.length > 0 && (
            <span
              title={t('待决策')}
              className="px-1.5 py-0 rounded-full text-[10px] font-semibold bg-[#245BDB] text-white tabular-nums"
            >
              {triageItems.length}
            </span>
          )}
        </button>

        {workbench && <>
          <button type="button" aria-pressed={reviewing} onClick={()=>workbench.open('review', workbench.agenda.windows.length > 1 || workbench.agenda.pending.length ? ALL_REVIEWS : undefined)}
            className="shrink-0 h-[34px] px-2 text-xs text-text-secondary rounded-t-lg cursor-pointer aria-pressed:bg-white aria-pressed:text-primary aria-pressed:font-semibold">
            {t('待决策')} {workbench.count>0 && <span className="text-white bg-primary rounded-full px-1.5">{workbench.count}</span>}
          </button>
          <select title={t('打开标签主会话')} aria-label={t('打开标签主会话')}
            className="max-w-[28%] min-w-12 text-xs h-[34px] text-primary cursor-pointer"
            onChange={e=>{
              const id = e.target.value
              setAddingTag(id==='new')
              if (id==='new') workbench.open('main')
              else if (id) workbench.open(`tag:${id}`)
            }}
            value={activeTabId==='main' && panel.startsWith('tag:') ? panel.slice(4) : ''}>
            <option disabled value="">{t('标签')}</option>
            <option value="new">＋ {t('新建标签主会话')}</option>
            {workbench.snapshot.tags.map(tag => <TagChatOption key={tag.id} tag={tag} />)}
          </select>
        </>}
        {/* Dynamic Task Session Tabs */}
        <div className="min-w-max flex items-end gap-1 overflow-x-auto overflow-y-hidden [scrollbar-width:none]">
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
      <div className="flex-1 min-h-0 flex flex-col overflow-clip">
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
        {workbench && <>
          {main && addingTag && <form className="space-y-2 p-3 text-xs border-b bg-white border-[#E1E4EA]" onSubmit={async e=>{
            e.preventDefault()
            if (creating) return
            const data = new FormData(e.currentTarget)
            setCreating(true)
            try {
              await workbench.addTag(String(data.get('name')).trim(),String(data.get('project')||'')||null)
              setAddingTag(false)
              onBoardChanged()
            } catch(err) {onToast(String(err),'error')} finally {setCreating(false)}
          }}>
            <strong>{t('新建标签主会话')}</strong>
            <input name="name" autoFocus required maxLength={80} placeholder={t('输入标签名称')} className="block w-full px-2 py-1.5 border border-[#DEE0E3] rounded-md"/>
            <select name="project" className="max-w-1/2 cursor-pointer">
              <option value="">{t('未关联项目')}</option>
              {workbench.snapshot.projects?.map(p=><option value={p.id} key={p.id}>{p.name}</option>)}
            </select>
            <button type="submit" disabled={creating} className="ml-3 text-primary cursor-pointer">{t('新建')}</button>
            <button type="button" className="ml-3 cursor-pointer" onClick={()=>setAddingTag(false)}>{t('取消')}</button>
          </form>}
          <div className={reviewing ? 'flex-1 min-h-0 overflow-y-auto bg-white' : 'hidden'}>
            <ReviewList work={workbench} openCalendar={onOpenWorkCalendar ?? (()=>{})} rows={rows} openRow={onSelectRowById}
              onRefresh={onRefreshTriage} onSummary={onDeepDive}>
            <TriageInboxPanel embedded visible={visible && reviewing}
              items={workbench.selected?.item ? [workbench.selected.item] : []}
              onRefresh={onRefreshTriage} onOpenTaskTab={onSelectRowById} onOpenCalendarDate={onOpenCalendarDate}
              onOpenNativeByRowId={handleOpenNativeByRowId} onDeepDiveInMainChat={onDeepDive}
              onResolved={(item, action, receipt) => {
                const resolvedKey = workbench.selected?.key ?? item.eventId ?? item.rowId
                workbench.advanceAfterReceipt(resolvedKey, action, receipt)
              }}
              onBoardChanged={onBoardChanged} onToast={onToast}/>
            </ReviewList>
          </div>
          {workbench.snapshot.tags.filter(tag=>workbench.opened.includes(`tag:${tag.id}`)).map(tag=>{
            const active = activeTabId==='main' && panel===`tag:${tag.id}`
            return <TagChat decisionRef={viewed?.tagId === tag.id ? decisionRef : undefined} key={tag.id} tag={tag} work={workbench} visible={visible && active} tabHidden={!active}
              activeSection={activeSection} rows={rows} windowStart={windowStart} windowEnd={windowEnd}
              maxAttachments={maxAttachments} onBoardChanged={onBoardChanged} onToast={onToast}
              onSelectRowById={onSelectRowById} onCalendarMutated={onCalendarMutated} onOpenSettings={onOpenSettings}/>
          })}
        </>}
        <TaskChatPanel
          decisionRef={decisionRef}
          threadTitle={t('全局主会话')}
          hasPendingDecision={Boolean(workbench ? workbench.count > 0 : triageItems.length > 0)}
          chatGuide={chatGuide}
          visible={visible && main}
          tabHidden={!main}
          activeSection={activeSection}
          rows={rows}
          windowStart={windowStart}
          windowEnd={windowEnd}
          triageItems={workbench ? undefined : triageItems}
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
