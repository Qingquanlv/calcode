import type { Workbench } from './Workbench'
import { ganttWindow, layoutGanttGroups, type GanttWindow } from '../utils/gantt-window'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { t } from '../../../shared/i18n'
import {
  AtSign,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  ExternalLink,
  Folder,
  FolderOpen,
  Link2,
  Loader2,
  MessageSquareText,
  Tag
} from 'lucide-react'
import { isTaskPriority, resolveTaskSourceKind, type GanttRow } from '../../../shared/types'
import { deriveTagRollupStatus, type TagRollupStatus, type WorkTask } from '../../../shared/workbench'
import { type ExternalOpenMode } from './ExternalOpenSplitButton'
import { ProviderBrandIcon, toolToBrandPreset } from './ProviderBrandIcon'
import { TaskStatusBadge } from './TaskMetaBadges'
import { useTaskRowClick } from './useTaskRowClick'
import { resolveRowCompletionControl } from '../utils/gantt-completion'
import { canOpenNativeSession, endJumpTimestamp, formatDateTimeShort, rowProjectName, type ProjectGroup } from '../utils/gantt-math'
import {
  BOARD_HEADER_HEIGHT,
  CARD_GAP_PX,
  GROUP_HEADER_HEIGHT,
  PRIORITY_META,
  TASK_ROW_HEIGHT,
  TASK_SOURCE_META,
  TOOL_META
} from '../utils/ui-tokens'

const TIME_COLUMNS_MIN_WIDTH = 520
export const COLLAPSED_LEFT_WIDTH = 46

export interface ProjectTableHeaderProps {
  width: number
  isCollapsed: boolean
  onToggleCollapse: () => void
  allCollapsed: boolean
  onToggleAll?: () => void
}

export function ProjectTableHeader({
  width,
  isCollapsed,
  onToggleCollapse,
  allCollapsed,
  onToggleAll
}: ProjectTableHeaderProps) {
  if (isCollapsed) {
    return (
      <div
        style={{ width: COLLAPSED_LEFT_WIDTH, height: BOARD_HEADER_HEIGHT }}
        className="shrink-0 bg-white border-b border-[#DEE0E3] flex items-center justify-center"
      >
        <button
          type="button"
          onClick={onToggleCollapse}
          title={t('展开任务列表')}
          className="p-1.5 rounded hover:bg-[#F2F3F5] text-[#646A73] hover:text-[#1F2329] transition-colors cursor-pointer"
        >
          <ChevronsRight className="w-4 h-4" />
        </button>
      </div>
    )
  }

  const showTimeCols = width >= TIME_COLUMNS_MIN_WIDTH

  return (
    <div
      style={{ width, height: BOARD_HEADER_HEIGHT }}
      className="shrink-0 bg-white border-b border-[#DEE0E3] pl-5 pr-[19px] flex items-center text-xs font-medium text-[#646A73] select-none"
    >
      <div className="flex-1 min-w-0 flex items-center justify-between pr-2">
        {onToggleAll ? (
          <button
            type="button"
            title={allCollapsed ? t('展开全部分组') : t('收起全部分组')}
            aria-label={allCollapsed ? t('展开全部分组') : t('收起全部分组')}
            aria-expanded={!allCollapsed}
            onClick={onToggleAll}
            className="inline-flex items-center gap-1 hover:text-[#245BDB] cursor-pointer"
          >
            {allCollapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            {t('任务树')}
          </button>
        ) : <span>{t('任务树')}</span>}
        <button
          type="button"
          onClick={onToggleCollapse}
          title={t('折叠任务列表 («)')}
          className="p-1 rounded hover:bg-[#F2F3F5] text-[#8F959E] hover:text-[#1F2329] transition-colors cursor-pointer"
        >
          <ChevronsLeft className="w-4 h-4" />
        </button>
      </div>
      {showTimeCols && (
        <>
          <div className="w-[76px] shrink-0 text-left pl-2 border-l border-[#EBEDF0]">
            {t('开始时间')}
          </div>
          <div className="w-[76px] shrink-0 text-left pl-2 border-l border-[#EBEDF0]">
            {t('结束时间')}
          </div>
        </>
      )}
    </div>
  )
}

export interface ProjectGroupTableProps {
  workbench?: Workbench
  groups: ProjectGroup[]
  rowWindow?: GanttWindow
  width: number
  isCollapsed: boolean
  collapsedProjects: ReadonlySet<string>
  selectedRowId: string | null
  locatedRows?: ReadonlySet<string>
  hoveredRowId: string | null
  onHoverRow: (rowId: string | null) => void
  onJumpToTimestamp: (time: number, row: GanttRow, displayTime?: number) => void
  onToggleExpandPanel: () => void
  onToggleProject: (groupKey: string) => void
  onSelectRow: (row: GanttRow) => void
  attachedRowIds?: ReadonlySet<string>
  autoAttachOnClick?: boolean
  onAttachRowToChat?: (
    row: GanttRow,
    options?: { openMainChat?: boolean; toggle?: boolean }
  ) => void
  onToggleCompletion: (row: GanttRow) => void
  pendingCompletionId: string | null
  onOpenNative: (row: GanttRow, mode?: ExternalOpenMode) => void
  onOpenBindModal: (row: GanttRow) => void
  onJumpToCalendar?: (row: GanttRow) => void
}

export function CompletionButton({ row, pendingCompletionId, onToggleCompletion }: {
  row: GanttRow
  pendingCompletionId: string | null
  onToggleCompletion: (row: GanttRow) => void
}) {
  const tooltipId = useId()
  const control = resolveRowCompletionControl(row)
  const pending = pendingCompletionId === row.rowId
  const busy = pendingCompletionId !== null || control.disabled
  const isGuidanceOnly = !control.disabled && !control.canReopenLocally && !control.canCompleteLocally

  return (
    <button
      type="button"
      aria-label={control.ariaLabel}
      title={control.ariaLabel}
      aria-describedby={!pending ? tooltipId : undefined}
      aria-pressed={control.completed}
      aria-busy={pending}
      aria-disabled={busy}
      disabled={control.disabled}
      onClick={e => {
        e.stopPropagation()
        if (!busy && e.detail <= 1) onToggleCompletion(row)
      }}
      onDoubleClick={e => e.stopPropagation()}
      onKeyDown={e => {
        if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault()
      }}
      className={`group/complete relative -mx-1 size-6 shrink-0 grid place-items-center rounded-full aria-disabled:cursor-wait focus-visible:outline-2 focus-visible:outline-[#3370FF] ${
        isGuidanceOnly ? 'cursor-default' : 'cursor-pointer'
      }`}
    >
      {pending ? (
        <Loader2 aria-hidden="true" className="size-4 text-[#245BDB] animate-spin" />
      ) : (
        <span
          className={`grid place-items-center size-4 rounded-full border-[1.5px] transition-colors ${
            control.completed
              ? 'border-[#22A06B] bg-[#22A06B] text-white'
              : 'border-[#B7BDC7] text-transparent group-hover:border-[#8F959E] group-hover/complete:border-[#22A06B] group-hover/complete:bg-[#ECFDF3] group-hover/complete:text-[#16794C] group-focus-visible/complete:border-[#22A06B] group-focus-visible/complete:bg-[#ECFDF3] group-focus-visible/complete:text-[#16794C]'
          }`}
        >
          <Check aria-hidden="true" className="size-3" strokeWidth={3} />
        </span>
      )}
      {!pending && (
        <span
          id={tooltipId}
          role="tooltip"
          className="pointer-events-none absolute left-full ml-1.5 top-1/2 -translate-y-1/2 z-30 px-1.5 py-0.5 rounded bg-[#1F2329] text-white text-[10px] font-medium whitespace-nowrap shadow-md opacity-0 -translate-x-0.5 group-hover/complete:opacity-100 group-hover/complete:translate-x-0 group-focus-visible/complete:opacity-100 group-focus-visible/complete:translate-x-0 transition-all duration-150"
        >
          {control.tooltipText}
        </span>
      )}
    </button>
  )
}

export function GroupHeader({ group, collapsed, onToggle, workbench, onContextMenu }: {
  workbench?: Workbench
  group: ProjectGroup
  collapsed: boolean
  onToggle: (key: string) => void
  onContextMenu?: (e: React.MouseEvent) => void
}) {
  const isTagGroup = group.groupKind === 'tag' || group.groupKey.startsWith('task:')
  const Icon = isTagGroup ? Tag : Folder
  const tagId = isTagGroup && group.rows[0]?.tagId
  const progress = tagId ? workbench?.index.tagProgress.get(tagId) : undefined
  const completed = progress?.completed ?? group.completedCount ?? 0
  const total = progress?.total ?? group.rows.length
  const count = !group.isUnassigned && completed > 0
    ? t('{0}/{1} 完成', completed, total)
    : t('{0} 项', total)
  const withChat = Boolean(workbench && tagId)
  const waiting = tagId ? workbench?.index.byTag.get(tagId) : undefined
  const tagRecord = tagId ? workbench?.snapshot.tags.find((item) => item.id === tagId) : undefined
  const rollupBadge = (() => {
    if (!withChat) return null
    const childTasks = group.rows.map((r) => ({
      status: r.status === 'answering' ? 'running' : r.status === 'error' ? 'failed' : r.status,
      runState:
        r.completion || r.status === 'completed'
          ? 'completed'
          : r.status === 'answering'
            ? 'running'
            : r.status === 'questioning'
              ? 'waiting_human'
              : r.status === 'error'
                ? 'failed'
                : undefined,
      closedAt: r.completion ? 1 : null
    }))
    const rollup: TagRollupStatus = deriveTagRollupStatus(
      tagRecord ?? {},
      childTasks,
      waiting ?? []
    )
    const waitingCount = waiting?.length ?? 0
    const waitingTitle = waitingCount > 0 && tagId
      ? `${t('点击在主会话停靠舱筛选「{0}」待处理项', group.projectName)}${waiting?.length ? `\n${waiting.map((entry) => entry.title).join('\n')}` : ''}`
      : waiting?.map((entry) => entry.title).join('\n')
    const handleOpenTagTriage = (e: React.MouseEvent) => {
      e.stopPropagation()
      if (tagId && workbench) workbench.openTriage({ tagId })
    }
    switch (rollup) {
      case 'closed':
        return (
          <span data-tag-rollup-status="closed" className="inline-flex items-center gap-1 shrink-0 text-[11px] text-[#646A73]">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-[#8F959E]" />
            {t('已收口')}
          </span>
        )
      case 'plan_pending':
        return (
          <button
            type="button"
            data-tag-rollup-status="plan_pending"
            title={waitingTitle}
            onClick={handleOpenTagTriage}
            className="inline-flex items-center gap-1 shrink-0 px-1.5 py-0.5 rounded hover:bg-amber-100/80 text-[11px] font-medium text-amber-700 cursor-pointer transition-colors"
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-500" />
            {t('草案待确认')}
          </button>
        )
      case 'waiting_reply':
      case 'waiting_review':
        return (
          <button
            type="button"
            data-tag-rollup-status={rollup}
            title={waitingTitle}
            onClick={handleOpenTagTriage}
            className="inline-flex items-center gap-1 shrink-0 px-1.5 py-0.5 rounded hover:bg-amber-100/80 text-[11px] font-medium text-amber-700 cursor-pointer transition-colors"
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-500" />
            {waitingCount > 0 ? t('{0} 项待处理', waitingCount) : rollup === 'waiting_reply' ? t('待答复') : t('待验收')}
          </button>
        )
      case 'error':
        return (
          <button
            type="button"
            data-tag-rollup-status="error"
            title={waitingTitle}
            onClick={handleOpenTagTriage}
            className="inline-flex items-center gap-1 shrink-0 px-1.5 py-0.5 rounded hover:bg-red-100/80 text-[11px] font-medium text-red-700 cursor-pointer transition-colors"
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-red-500" />
            {waitingCount > 0 ? t('{0} 项待处理', waitingCount) : t('已报错')}
          </button>
        )
      case 'ready_to_close':
        return (
          <span data-tag-rollup-status="ready_to_close" className="inline-flex items-center gap-1 shrink-0 text-[11px] text-emerald-700">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-emerald-500" />
            {t('待整单收口')}
          </span>
        )
      case 'running':
        return (
          <span data-tag-rollup-status="running" className="inline-flex items-center gap-1 shrink-0 text-[11px] text-[#245BDB]">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-[#245BDB]" />
            {count}
          </span>
        )
      default:
        return (
          <span data-tag-rollup-status="idle" className="shrink-0 text-[11px] text-text-secondary tabular-nums">
            {count}
          </span>
        )
    }
  })()

  return (
    <div
      onContextMenu={onContextMenu}
      style={{ height: GROUP_HEADER_HEIGHT }}
      className="@container/group flex items-center bg-[#F6F8FC] pl-2 pr-2.5 gap-1"
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        aria-label={collapsed ? t('展开分组') : t('收起分组')}
        onClick={() => onToggle(group.groupKey)}
        className="size-5 shrink-0 inline-flex items-center justify-center rounded hover:bg-black/5 text-[#8F959E] cursor-pointer"
      >
        {collapsed ? <ChevronRight className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
      </button>
      <button
        type="button"
        data-gantt-group-kind={isTagGroup ? 'tag' : 'project'}
        title={withChat ? t('点击打开「{0}」主会话（右键更多操作）', group.projectName) : group.projectName}
        onClick={() => (withChat && tagId ? workbench!.open(`tag:${tagId}`) : onToggle(group.groupKey))}
        className="min-w-0 flex-1 h-full flex items-center gap-1.5 hover:bg-black/5 rounded px-1 transition-colors cursor-pointer text-left focus-visible:-outline-offset-2 focus-visible:outline-primary"
      >
        <Icon aria-hidden="true" className="size-4 shrink-0" style={{ color: group.pillStyle.text }} />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold leading-[18px] text-text-primary">
          {workbench && group.isUnassigned ? t('独立任务') : group.projectName}
        </span>
        {group.taskProjectName && (
          <span title={group.taskProjectName} className="truncate max-w-[30%] text-[11px] text-text-secondary">
            {group.taskProjectName}
          </span>
        )}
      </button>
      {rollupBadge ?? (
        <span className="text-[11px] text-text-secondary tabular-nums shrink-0 whitespace-nowrap">
          {count}
        </span>
      )}
    </div>
  )
}

function dispatchLabel(task: WorkTask) {
  if (task.runState === 'stopping') return t('停止中')
  if (!task.autoCreateSession || task.closedAt) return null
  switch (task.status) {
    case 'pending': return t('待启动')
    case 'queued': return t('排队中')
    case 'preparing': return t('准备工作目录')
    case 'running': return t('启动中')
    case 'interrupted': return t('启动中断')
    case 'missed': return t('已错过')
    case 'failed': return t('启动失败')
    default: return null
  }
}

export function ProjectGroupTable({
  workbench,
  groups,
  rowWindow,
  width,
  isCollapsed,
  collapsedProjects,
  selectedRowId,
  locatedRows,
  hoveredRowId,
  onHoverRow,
  onJumpToTimestamp,
  onToggleExpandPanel,
  onToggleProject,
  onSelectRow,
  attachedRowIds,
  autoAttachOnClick = false,
  onAttachRowToChat,
  onToggleCompletion,
  pendingCompletionId,
  onOpenNative,
  onOpenBindModal,
  onJumpToCalendar
}: ProjectGroupTableProps) {
  const tableId = useId()
  const snapshot = workbench?.snapshot
  const tasks = useMemo(() => new Map(snapshot?.tasks?.map(task => [task.eventId, task])), [snapshot?.tasks])
  const managed = useMemo(() => new Set(
    snapshot?.tags?.filter(tag => tag.handoffMode === 'managed').map(tag => tag.id)
  ), [snapshot?.tags])
  const visible = rowWindow ?? ganttWindow(layoutGanttGroups(groups, collapsedProjects))
  const rowClick = useTaskRowClick({
    autoAttachOnClick,
    attachedRowIds,
    onAttachRowToChat,
    onSelectRow
  })
  const [contextMenu, setContextMenu] = useState<
    | { kind: 'row'; x: number; y: number; row: GanttRow }
    | { kind: 'group'; x: number; y: number; group: ProjectGroup; tagId: string }
    | null
  >(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current?.contains(e.target as Node)) return
      close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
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
  }, [contextMenu])

  const openRowMenu = (e: React.MouseEvent, row: GanttRow) => {
    e.preventDefault()
    e.stopPropagation()
    setContextMenu({ kind: 'row', x: e.clientX, y: e.clientY, row })
  }

  const openGroupMenu = (e: React.MouseEvent, group: ProjectGroup, tagId: string) => {
    e.preventDefault()
    e.stopPropagation()
    setContextMenu({ kind: 'group', x: e.clientX, y: e.clientY, group, tagId })
  }

  const renderContextMenu = () => {
    if (!contextMenu) return null
    const maxX = Math.max(8, (typeof window !== 'undefined' ? window.innerWidth : 1024) - 210)
    const maxY = Math.max(8, (typeof window !== 'undefined' ? window.innerHeight : 800) - 240)
    const left = Math.max(8, Math.min(contextMenu.x, maxX))
    const top = Math.max(8, Math.min(contextMenu.y, maxY))
    if (contextMenu.kind === 'group') {
      const { tagId } = contextMenu
      return (
        <div
          ref={menuRef}
          role="menu"
          style={{ left, top }}
          className="fixed z-50 w-[196px] bg-white border border-[#DEE0E3] rounded-xl shadow-xl py-1.5 px-1 text-xs select-none"
        >
          {workbench && (
            <button
              type="button"
              onClick={() => {
                setContextMenu(null)
                workbench.open(`tag:${tagId}`)
              }}
              className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center gap-2 text-[#1F2329] cursor-pointer"
            >
              <MessageSquareText className="w-3.5 h-3.5 text-[#646A73]" />
              <span>{t('打开标签主会话')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setContextMenu(null)
              void window.api.openTagSharedDir(tagId).then((res) => {
                if (!res.ok) workbench?.toast(res.error || t('无法打开共享目录'), 'error')
              }).catch((err) => workbench?.toast(String(err), 'error'))
            }}
            className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center gap-2 text-[#1F2329] cursor-pointer"
          >
            <FolderOpen className="w-3.5 h-3.5 text-[#646A73]" />
            <span>{t('打开共享目录')}</span>
          </button>
        </div>
      )
    }
    const { row } = contextMenu
    const isLinked = row.tool !== null && row.sessionId !== null
    const isAttached = Boolean(attachedRowIds?.has(row.rowId))
    const completion = resolveRowCompletionControl(row)
    return (
      <div
        ref={menuRef}
        role="menu"
        style={{ left, top }}
        className="fixed z-50 w-[196px] bg-white border border-[#DEE0E3] rounded-xl shadow-xl py-1.5 px-1 text-xs select-none"
      >
        <button
          type="button"
          onClick={() => {
            setContextMenu(null)
            onSelectRow(row)
          }}
          className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center gap-2 text-[#1F2329] cursor-pointer"
        >
          <MessageSquareText className="w-3.5 h-3.5 text-[#646A73]" />
          <span>{t('打开子会话')}</span>
        </button>
        {canOpenNativeSession(row) && (
          <button
            type="button"
            onClick={() => {
              setContextMenu(null)
              onOpenNative(row, 'default')
            }}
            className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center gap-2 text-[#1F2329] cursor-pointer"
          >
            <ExternalLink className="w-3.5 h-3.5 text-[#646A73]" />
            <span>{t('在外部客户端打开')}</span>
          </button>
        )}
        {!isLinked && (
          <button
            type="button"
            onClick={() => {
              setContextMenu(null)
              onOpenBindModal(row)
            }}
            className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center gap-2 text-[#1F2329] cursor-pointer"
          >
            <Link2 className="w-3.5 h-3.5 text-[#646A73]" />
            <span>{t('绑定会话')}</span>
          </button>
        )}
        {onAttachRowToChat && (
          <button
            type="button"
            onClick={() => {
              setContextMenu(null)
              onAttachRowToChat(row, { openMainChat: true, toggle: true })
            }}
            className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center gap-2 text-[#1F2329] cursor-pointer"
          >
            <AtSign className="w-3.5 h-3.5 text-[#646A73]" />
            <span>{isAttached ? t('移出主会话引用') : t('引入到主会话')}</span>
          </button>
        )}
        {onJumpToCalendar && row.plannedBlocks.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setContextMenu(null)
              onJumpToCalendar(row)
            }}
            className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center gap-2 text-[#1F2329] cursor-pointer"
          >
            <Calendar className="w-3.5 h-3.5 text-[#646A73]" />
            <span>{t('在日历中查看')}</span>
          </button>
        )}
        {!completion.disabled && (completion.canCompleteLocally || completion.canReopenLocally) && (
          <>
            <div className="my-1 border-t border-[#EBEDF0]" />
            <button
              type="button"
              onClick={() => {
                setContextMenu(null)
                onToggleCompletion(row)
              }}
              className="w-full px-2.5 py-1.5 rounded-md hover:bg-[#F5F6F7] flex items-center gap-2 text-[#1F2329] cursor-pointer"
            >
              <Check className="w-3.5 h-3.5 text-[#646A73]" />
              <span>{completion.completed ? t('重新打开任务') : t('标记完成')}</span>
            </button>
          </>
        )}
      </div>
    )
  }

  if (isCollapsed) {
    return (
      <div
        style={{ width: COLLAPSED_LEFT_WIDTH }}
        className="shrink-0 px-1 pt-3 pb-6 select-none"
      >
        {visible.before > 0 && <div style={{ height: visible.before }} />}
        {visible.cards.map(({ group, rows, beforeRows, afterRows }) => {
          const isGroupCollapsed = group.hasHeader && collapsedProjects.has(group.groupKey)
          const isTagGroup = group.groupKind === 'tag' || group.groupKey.startsWith('task:')
          const GroupIcon = isTagGroup ? Tag : Folder
          const tagId = isTagGroup ? group.rows[0]?.tagId : null
          return (
            <div
              key={group.groupKey}
              style={{ marginBottom: CARD_GAP_PX, paddingBottom: afterRows }}
              className="bg-muted border border-[#DEE0E3] rounded-lg overflow-hidden shadow-[0_1px_2px_rgba(31,35,41,0.03)]"
            >
              {group.hasHeader && (
                <button
                  type="button"
                  data-collapsed-group={group.groupKey}
                  title={group.projectName}
                  aria-label={group.projectName}
                  onClick={() => (workbench && tagId ? workbench.open(`tag:${tagId}`) : onToggleProject(group.groupKey))}
                  onContextMenu={tagId ? (e) => openGroupMenu(e, group, tagId) : undefined}
                  style={{ height: GROUP_HEADER_HEIGHT }}
                  className="w-full bg-[#F6F8FC] hover:bg-black/5 flex items-center justify-center cursor-pointer transition-colors"
                >
                  <GroupIcon aria-hidden="true" className="size-4 shrink-0" style={{ color: group.pillStyle.text }} />
                </button>
              )}
              {beforeRows > 0 && <div style={{ height: beforeRows }} />}
              {!isGroupCollapsed &&
                rows.map((row) => {
                  const isSelected =
                    selectedRowId === row.rowId ||
                    (workbench?.panel === 'review' && workbench.selected?.item?.rowId === row.rowId)
                  const isAttached = Boolean(attachedRowIds?.has(row.rowId))
                  const brandPreset = toolToBrandPreset(row.tool)
                  const toolMeta = row.tool ? TOOL_META[row.tool] : null
                  return (
                    <button
                      key={row.rowId}
                      type="button"
                      data-collapsed-row={row.rowId}
                      title={`${row.taskTitle}${toolMeta ? ` · ${toolMeta.label}` : ''}`}
                      aria-label={row.taskTitle}
                      onMouseEnter={() => onHoverRow(row.rowId)}
                      onMouseLeave={() => onHoverRow(null)}
                      onClick={(e) => rowClick.handleClick(row, e.detail)}
                      onDoubleClick={() => rowClick.handleDoubleClick(row)}
                      onContextMenu={(e) => openRowMenu(e, row)}
                      style={{ height: TASK_ROW_HEIGHT }}
                      className={`w-full border-t first:border-t-0 border-[#F0F1F4] flex items-center justify-center transition-colors cursor-pointer ${
                        isSelected
                          ? 'bg-[#93B8FF] shadow-[inset_4px_0_0_#1E40AF] text-[#1F2329]'
                          : isAttached
                            ? 'bg-[#E2ECFF] shadow-[inset_2px_0_0_#60A5FA] text-[#1F2329]'
                            : hoveredRowId === row.rowId
                              ? 'bg-[#F7F9FC] text-[#1F2329]'
                              : 'bg-white text-[#4E5969]'
                      }`}
                    >
                      {brandPreset ? (
                        <ProviderBrandIcon presetId={brandPreset} className="size-4" />
                      ) : (
                        <Calendar aria-hidden="true" className="size-3.5 text-[#8F959E]" />
                      )}
                    </button>
                  )
                })}
            </div>
          )
        })}
        {visible.after > 0 && <div style={{ height: visible.after }} />}
        {renderContextMenu()}
      </div>
    )
  }

  const showTimeCols = width >= TIME_COLUMNS_MIN_WIDTH
  const compact = width < 385

  return (
    <div style={{ width }} className="shrink-0 pl-3 pr-2 pt-3 pb-6 select-none">
      {visible.before > 0 && <div style={{ height: visible.before }} />}
      {visible.cards.map(({ group, index: groupIndex, first, rows, beforeRows, afterRows }) => {
        const isGroupCollapsed = group.hasHeader && collapsedProjects.has(group.groupKey)
        const rowPadding = group.hasHeader && !compact ? 'pl-8 pr-2.5' : 'px-2.5'

        return (
          <div
            key={group.groupKey}
            style={{ marginBottom: CARD_GAP_PX, paddingBottom: afterRows }}
            className="bg-muted border border-[#DEE0E3] rounded-lg overflow-hidden shadow-[0_1px_2px_rgba(31,35,41,0.03)]"
          >
            {/* Group Header Row */}
            {group.hasHeader && (
              <GroupHeader
                workbench={workbench}
                group={group}
                collapsed={isGroupCollapsed}
                onToggle={onToggleProject}
                onContextMenu={
                  (group.groupKind === 'tag' || group.groupKey.startsWith('task:')) && group.rows[0]?.tagId
                    ? (e) => openGroupMenu(e, group, group.rows[0].tagId!)
                    : undefined
                }
              />
            )}

            {beforeRows > 0 && <div style={{ height: beforeRows }} />}
            {!isGroupCollapsed &&
              rows.map((row, rowIndex) => {
                const metadataId = `${tableId}-metadata-${groupIndex}-${first + rowIndex}`
                const source = resolveTaskSourceKind(row.sourceKind)
                const priority = isTaskPriority(row.priority) ? row.priority : 'P1'
                const toolMeta = row.tool ? TOOL_META[row.tool] : null
                const isSelected = selectedRowId === row.rowId || (workbench?.panel==='review' && workbench.selected?.item?.rowId===row.rowId)
                const affected = workbench && row.plannedBlocks.some(b=>workbench.affected.has(b.eventId))
                const task = row.plannedBlocks.length === 1 ? tasks.get(row.plannedBlocks[0].eventId) : undefined
                const dispatch = task && !row.sessionId && !row.completion && dispatchLabel(task)
                const managedTask = task?.handoffGate && task.tagId && managed.has(task.tagId)
                const isLinked = row.tool !== null && row.sessionId !== null
                const project = rowProjectName(row)
                const isTagGroup = group.groupKind === 'tag' || group.groupKey.startsWith('task:')
                const rowTagTitle = row.tagName?.trim() || ''
                const showProjectSubtitle = Boolean(
                  project &&
                    (!group.hasHeader ||
                      group.isUnassigned ||
                      (isTagGroup && project !== group.taskProjectName))
                )
                const showRowTagChip = Boolean(!isTagGroup && rowTagTitle)
                const projectLabel = project || t('未关联项目')
                const tagHint = rowTagTitle ? t(' · 标签: {0}', rowTagTitle) : ''
                const skillHint = task?.executionSkill?.trim() ? t(' · 技能: {0}', task.executionSkill.trim()) : ''
                const sessionHint = row.sessionTitle && row.sessionTitle !== row.taskTitle
                  ? t(' · 会话: {0}', row.sessionTitle)
                  : ''
                const clickHint = autoAttachOnClick ? `\n${t('单击引入主会话，双击打开详情')}` : ''

                const plannedStart = row.plannedBlocks[0]?.startAt ?? null
                const plannedEnd =
                  row.plannedBlocks.length > 0
                    ? row.plannedBlocks[row.plannedBlocks.length - 1].endAt
                    : null
                const isPlannedFallback = !isLinked || row.startedAt === null
                const displayStart = isPlannedFallback ? plannedStart : row.startedAt
                const displayEnd = isPlannedFallback
                  ? plannedEnd
                  : row.status === 'answering' && row.endedAt === null
                    ? null
                    : row.endedAt

                const isAttached = Boolean(attachedRowIds?.has(row.rowId))
                const brandPreset = toolToBrandPreset(row.tool)
                return (
                  <div
                    key={row.rowId}
                    onMouseEnter={() => onHoverRow(row.rowId)}
                    onMouseLeave={() => onHoverRow(null)}
                    onClick={(e) => rowClick.handleClick(row, e.detail)}
                    onDoubleClick={() => rowClick.handleDoubleClick(row)}
                    onContextMenu={(e) => openRowMenu(e, row)}
                    style={{ height: TASK_ROW_HEIGHT }}
                    className={`group ${rowPadding} border-t first:border-t-0 border-[#F0F1F4] flex items-center transition-colors cursor-pointer ${
                      locatedRows?.has(row.rowId)
                        ? 'bg-[#78A6FF]'
                        : isSelected
                          ? 'bg-[#93B8FF] shadow-[inset_4px_0_0_#1E40AF]'
                          : affected ? 'bg-amber-50' : isAttached
                            ? 'bg-[#E2ECFF] shadow-[inset_2px_0_0_#60A5FA]'
                            : hoveredRowId === row.rowId
                              ? 'bg-[#F7F9FC]'
                              : 'bg-white'
                    }`}
                  >
                    <CompletionButton row={row} pendingCompletionId={pendingCompletionId} onToggleCompletion={onToggleCompletion} />
                    <div className="flex-1 min-w-0 flex flex-col h-full ml-1.5 not-last:mr-1.5">
                      {/* The action strip only shares space with metadata, never with the title. */}
                      <div className={`flex items-center h-[19px] pt-0.5 ${compact ? 'gap-1' : 'gap-2'}`}>
                        <button
                          type="button"
                          aria-pressed={isSelected}
                          aria-describedby={metadataId}
                          title={`[${projectLabel}] ${row.taskTitle}${tagHint}${skillHint}${sessionHint}${clickHint}`}
                          className={`flex-1 min-w-0 truncate text-left text-[13px] leading-4 cursor-pointer focus-visible:outline-primary ${
                            row.completion ? 'text-text-secondary line-through' : 'text-text-primary'
                          }`}
                        >
                          {row.taskTitle}
                        </button>
                        {row.multipleSessions && row.sessionId && (
                          <span className="shrink-0 font-mono text-[10px] text-text-secondary" title={row.sessionId}>
                            …{row.sessionId.slice(-5)}
                          </span>
                        )}
                        {dispatch
                          ? <span className="shrink-0 text-[10px] text-amber-700" title={task?.queueReason}>{dispatch}</span>
                          : <TaskStatusBadge
                              status={row.status}
                              unavailable={row.bindingSource === 'unavailable'}
                              readyReview={Boolean(
                                workbench && ['ready_review', 'answered'].includes(workbench.byRow.get(row.rowId)?.category ?? '')
                              )}
                              size={compact ? 'xs' : 'sm'}
                            />}
                        {row.dependencyState === 'waiting' && (
                          <span
                            data-dependency-badge="waiting"
                            title={row.dependencyReason ?? undefined}
                            className="shrink-0 px-1.5 py-0.5 rounded bg-[#FEF3C7] text-[#92400E] text-[10px] font-medium leading-none"
                          >
                            {t('等待前置')}
                          </span>
                        )}
                        {row.dependencyState === 'blocked' && (
                          <span
                            data-dependency-badge="blocked"
                            title={row.dependencyReason ?? undefined}
                            className="shrink-0 px-1.5 py-0.5 rounded bg-[#FEE2E2] text-[#B91C1C] text-[10px] font-medium leading-none"
                          >
                            {t('前置阻塞')}
                          </span>
                        )}
                      </div>

                      <div className="flex items-center flex-1 min-h-0">
                        <div
                          id={metadataId}
                          className={`flex-1 min-w-0 overflow-hidden flex items-center gap-2 pr-1 text-[11px] leading-3.5 ${
                            isSelected ? 'text-[#1E293B]/80' : 'text-text-secondary'
                          }`}
                        >
                          <span
                            data-task-priority={priority}
                            title={t('优先级：{0}', PRIORITY_META[priority].label)}
                            className="shrink-0 tabular-nums font-medium"
                            style={priority === 'P0' ? { color: PRIORITY_META[priority].text } : undefined}
                          >
                            {priority}
                          </span>
                          <span data-task-source={source} title={t('任务来源：{0}', TASK_SOURCE_META[source].label)} className="shrink-0">
                            {managedTask ? t('托管串联') : TASK_SOURCE_META[source].shortLabel}
                          </span>
                          {toolMeta && (
                            <span title={toolMeta.label} className="inline-flex min-w-0 items-center gap-1">
                              {brandPreset && (
                                <ProviderBrandIcon presetId={brandPreset} className="size-3 shrink-0 text-[#1F2329]" />
                              )}
                              <span className="truncate">{toolMeta.shortLabel}</span>
                            </span>
                          )}
                          {showProjectSubtitle && (
                            <span title={project} className="truncate">{project}</span>
                          )}
                          {showRowTagChip && (
                            <span data-row-tag-chip="" title={rowTagTitle} className="inline-flex min-w-0 items-center gap-1">
                              <Tag aria-hidden="true" className="size-2.5 shrink-0" />
                              <span className="truncate">{rowTagTitle}</span>
                            </span>
                          )}
                          <span className="sr-only">
                            {!showProjectSubtitle && projectLabel}
                            {!showRowTagChip && tagHint}
                            {sessionHint}
                            {clickHint}
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Start & End Time Columns */}
                    {showTimeCols && (
                      <>
                        <button
                          type="button"
                          disabled={displayStart === null}
                          title={t('定位至{0}开始时间 {1}', isPlannedFallback ? t('日历计划') : t('会话'), formatDateTimeShort(displayStart))}
                          onClick={e => {
                            e.stopPropagation()
                            if (displayStart !== null) onJumpToTimestamp(displayStart, row)
                          }}
                          onDoubleClick={e => e.stopPropagation()}
                          className={`w-[76px] text-left enabled:hover:underline enabled:cursor-pointer shrink-0 pl-2 border-l border-[#F0F1F4] text-[11px] tabular-nums truncate ${
                            isPlannedFallback ? 'text-[#A6ABB3]' : 'text-[#646A73]'
                          }`}
                        >
                          {formatDateTimeShort(displayStart)}
                        </button>
                        <button
                          type="button"
                          disabled={displayEnd === null && row.status !== 'answering'}
                          title={displayEnd === null ? t('定位至当前时间') :
                            t('定位至{0}结束时间 {1}', isPlannedFallback ? t('日历计划') : t('会话'), formatDateTimeShort(displayEnd))}
                          onClick={e => {
                            e.stopPropagation()
                            if (displayEnd === null) onJumpToTimestamp(Date.now(), row)
                            else onJumpToTimestamp(endJumpTimestamp(displayStart, displayEnd), row, displayEnd)
                          }}
                          onDoubleClick={e => e.stopPropagation()}
                          className={`w-[76px] text-left enabled:hover:underline enabled:cursor-pointer shrink-0 pl-2 border-l border-[#F0F1F4] text-[11px] tabular-nums truncate ${
                            isPlannedFallback
                              ? 'text-[#A6ABB3]'
                              : row.status === 'answering' && row.endedAt === null
                                ? 'text-[#245BDB] font-medium'
                                : 'text-[#646A73]'
                          }`}
                        >
                          {!isPlannedFallback && row.status === 'answering' && row.endedAt === null
                            ? t('进行中')
                            : formatDateTimeShort(displayEnd)}
                        </button>
                      </>
                    )}
                  </div>
                )
              })}
          </div>
        )
      })}
      {visible.after > 0 && <div style={{ height: visible.after }} />}
      {renderContextMenu()}
    </div>
  )
}
