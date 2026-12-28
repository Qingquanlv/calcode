import type { Workbench } from './Workbench'
import { ChatStateBadge } from './ChatStateBadge'
import { ganttWindow, layoutGanttGroups, type GanttWindow } from '../utils/gantt-window'
import { useId } from 'react'
import { t } from '../../../shared/i18n'
import {
  AtSign,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Folder,
  FolderOpen,
  Link2,
  Loader2,
  MessageSquareText,
  Tag
} from 'lucide-react'
import { isTaskPriority, resolveTaskSourceKind, type GanttRow } from '../../../shared/types'
import { ExternalOpenSplitButton, type ExternalOpenMode } from './ExternalOpenSplitButton'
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
        style={{ width: 38, height: BOARD_HEADER_HEIGHT }}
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

export function GroupHeader({ group, collapsed, onToggle, workbench }: {
  workbench?: Workbench
  group: ProjectGroup
  collapsed: boolean
  onToggle: (key: string) => void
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
  const waiting = tagId && workbench?.index.byTag.get(tagId)
  return (
    <div className="@container/group flex items-center bg-[#F6F8FC]">
    <button
      type="button"
      aria-expanded={!collapsed}
      data-gantt-group-kind={isTagGroup ? 'tag' : 'project'}
      title={group.projectName}
      onClick={() => onToggle(group.groupKey)}
      style={{ height: GROUP_HEADER_HEIGHT }}
      className="min-w-0 flex-1 pl-2.5 pr-2 flex items-center gap-1.5 hover:bg-black/5 transition-colors cursor-pointer text-left focus-visible:-outline-offset-2 focus-visible:outline-primary"
    >
      {collapsed ? (
        <ChevronRight className="w-4 h-4 text-[#8F959E] shrink-0" />
      ) : (
        <ChevronDown className="w-4 h-4 text-[#8F959E] shrink-0" />
      )}
      <Icon aria-hidden="true" className="size-4 shrink-0" style={{ color: group.pillStyle.text }} />
      <span className={withChat ? 'min-w-0 flex-1' : 'contents'}>
        <span className="block truncate text-sm font-semibold leading-[18px] text-text-primary">
          {workbench && group.isUnassigned ? t('独立任务') : group.projectName}
        </span>
        <span className={withChat ? 'flex items-center gap-1.5 text-[11px] leading-[14px] text-text-secondary' : 'contents'}>
          {group.taskProjectName && (
            <span title={group.taskProjectName} className={withChat ? 'truncate' : 'truncate max-w-[40%] border-l border-border pl-2 ml-0.5 text-[11px] text-text-secondary'}>
              {group.taskProjectName}
            </span>
          )}
          {group.hint && <span className="truncate text-[11px] text-text-secondary">{group.hint}</span>}
          <span className={`${withChat ? '' : 'ml-auto'} text-[11px] text-text-secondary tabular-nums shrink-0 whitespace-nowrap`}>
            {withChat && group.taskProjectName ? '· ' : ''}{count}
          </span>
          {waiting && waiting.length > 0 && (
            <span title={waiting.map(entry => entry.title).join('\n')} className="shrink-0 font-medium text-amber-700">
              {t('需要我')} {waiting.length}
            </span>
          )}
        </span>
      </span>
    </button>
    {workbench && tagId && <>
      <button type="button" className="inline-flex items-center gap-0.5 text-[11px] text-primary shrink-0 hover:underline cursor-pointer"
        title={t('打开标签主会话')} onClick={()=>workbench.open(`tag:${tagId}`)}>
        <MessageSquareText aria-hidden="true" className="size-3.5 @min-[290px]/group:hidden" />
        <span className="@max-[290px]/group:sr-only">{t('主会话')}</span>
        <ChatStateBadge thread={`tag:${tagId}`} />
      </button>
      <button type="button" className="p-1.5 mr-1 text-[#646A73] cursor-pointer hover:text-primary" title={t('打开共享目录')}
        onClick={()=>void window.api.openTagSharedDir(tagId).then(res=>{
          if(!res.ok) workbench.toast(res.error || t('无法打开共享目录'),'error')
        }).catch(err=>workbench.toast(String(err),'error'))}><FolderOpen size={14}/></button>
    </>}
    </div>
  )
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
  const visible = rowWindow ?? ganttWindow(layoutGanttGroups(groups, collapsedProjects))
  const rowClick = useTaskRowClick({
    autoAttachOnClick,
    attachedRowIds,
    onAttachRowToChat,
    onSelectRow
  })

  if (isCollapsed) {
    return (
      <div
        style={{ width: 38 }}
        className="shrink-0 flex flex-col items-center pt-3 pb-6 select-none"
      >
        <button
          type="button"
          onClick={onToggleExpandPanel}
          className="px-1.5 py-3 rounded-md bg-white border border-[#DEE0E3] text-[#646A73] hover:text-[#245BDB] hover:border-[#B8C7F0] text-xs shadow-2xs cursor-pointer"
          style={{ writingMode: 'vertical-rl' }}
        >
          {t('展开任务表 ({0})', groups.reduce((acc, g) => acc + g.rows.length, 0))}
        </button>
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
              <GroupHeader workbench={workbench} group={group} collapsed={isGroupCollapsed} onToggle={onToggleProject} />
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
                return (
                  <div
                    key={row.rowId}
                    onMouseEnter={() => onHoverRow(row.rowId)}
                    onMouseLeave={() => onHoverRow(null)}
                    onClick={(e) => rowClick.handleClick(row, e.detail)}
                    onDoubleClick={() => rowClick.handleDoubleClick(row)}
                    style={{ height: TASK_ROW_HEIGHT }}
                    className={`group ${rowPadding} border-t first:border-t-0 border-[#F0F1F4] flex items-center transition-colors cursor-pointer ${
                      locatedRows?.has(row.rowId)
                        ? 'bg-[#78A6FF]'
                        : isSelected
                          ? 'bg-[#EDF3FF] shadow-[inset_3px_0_0_#245BDB]'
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
                          title={`[${projectLabel}] ${row.taskTitle}${tagHint}${sessionHint}${clickHint}`}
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
                        {workbench && ['ready_review','answered'].includes(workbench.byRow.get(row.rowId)?.category ?? '')
                          ? <span className="text-[10px] text-emerald-700">{t('待验收')}</span>
                          : <TaskStatusBadge
                          status={row.status}
                          unavailable={row.bindingSource === 'unavailable'}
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
                            {TASK_SOURCE_META[source].shortLabel}
                          </span>
                          {toolMeta && (
                            <span title={toolMeta.label} className="truncate">{toolMeta.shortLabel}</span>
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

                        {onJumpToCalendar && row.plannedBlocks.length > 0 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              onJumpToCalendar(row)
                            }}
                            onDoubleClick={(e) => e.stopPropagation()}
                            title={t('在日历中查看')}
                            aria-label={t('在日历中查看')}
                            className="shrink-0 h-5 w-0 overflow-hidden group-hover:w-6 group-focus-within:w-6 inline-flex items-center justify-center rounded text-text-secondary hover:text-primary hover:bg-black/5 cursor-pointer"
                          >
                            <Calendar className="w-3 h-3" />
                          </button>
                        )}

                        {onAttachRowToChat && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              rowClick.cancel(row.rowId)
                              onAttachRowToChat(row, { openMainChat: true, toggle: true })
                            }}
                            onDoubleClick={(e) => e.stopPropagation()}
                            title={isAttached ? t('已引入主会话（点击移出）') : t('引入到主会话')}
                            aria-label={isAttached ? t('移出主会话引用') : t('引入到主会话')}
                            className={`shrink-0 inline-flex items-center justify-center h-5 rounded cursor-pointer ${
                              isAttached
                                ? 'w-6 bg-[#EBF2FF] text-primary'
                                : 'w-0 overflow-hidden group-hover:w-6 group-focus-within:w-6 text-text-secondary hover:text-primary hover:bg-black/5'
                            }`}
                          >
                            <AtSign className="w-3 h-3" />
                          </button>
                        )}

                        <div className="shrink-0 inline-flex items-center [&>div]:h-5 [&_button:not([role])]:h-5 [&_button:not([role])]:border-transparent [&_button:not([role])]:bg-transparent [&_button:not([role]):hover]:bg-black/5">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              rowClick.cancel()
                              onSelectRow(row)
                            }}
                            onDoubleClick={(e) => e.stopPropagation()}
                            title={t('打开子会话')}
                            aria-label={t('打开子会话')}
                            className="w-6 inline-flex items-center justify-center rounded text-text-secondary hover:text-primary cursor-pointer"
                          >
                            <MessageSquareText className="w-3 h-3" />
                            <span className="sr-only">{t('打开子会话')}</span>
                          </button>

                          {canOpenNativeSession(row) && (
                            <ExternalOpenSplitButton
                              row={row}
                              onOpenNative={onOpenNative}
                              size="sm"
                              hideLabel
                            />
                          )}
                          {!isLinked && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation()
                                onOpenBindModal(row)
                              }}
                              onDoubleClick={(e) => e.stopPropagation()}
                              title={t('绑定')}
                              aria-label={t('绑定')}
                              className="px-1.5 inline-flex items-center gap-1 text-[11px] font-medium text-primary rounded cursor-pointer"
                            >
                              <Link2 className="w-3 h-3" />
                              <span className={compact ? 'sr-only' : undefined}>{t('绑定')}</span>
                            </button>
                          )}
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
    </div>
  )
}
