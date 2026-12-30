import { ALL_REVIEWS, AttentionChips, clockTime, groupAttention, shortDate, type Workbench } from './Workbench'
import { ganttWindow, layoutGanttGroups, type GanttWindow } from '../utils/gantt-window'
import { t } from '../../../shared/i18n'
import { memo, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { ArrowLeft, ArrowRight, Tag } from 'lucide-react'
import type { GanttRow, PlannedBlock, SessionTurn } from '../../../shared/types'
import {
  computeBarGeometry,
  computeRowOffscreenState,
  computeTurnBarPairGeometry,
  findJumpTargetTimestamp,
  formatDateTimeShort,
  formatDurationChinese,
  rowProjectName,
  type ProjectGroup,
  type TimeColumn
} from '../utils/gantt-math'
import {
  BOARD_HEADER_HEIGHT,
  CARD_GAP_PX,
  GROUP_HEADER_HEIGHT,
  TASK_ROW_HEIGHT
} from '../utils/ui-tokens'
import { GroupHeader } from './ProjectGroupTable'
import { TaskMetaBadges } from './TaskMetaBadges'
import { useTaskRowClick } from './useTaskRowClick'

export interface GanttTimelineHeaderProps {
  columns: TimeColumn[]
  totalWidthPx: number
  rangeStart: number
  rangeEnd: number
  nowMs: number
  headerScrollRef: RefObject<HTMLDivElement | null>
  bodyScrollRef: RefObject<HTMLDivElement | null>
  viewportWidth: number
}

export const GanttTimelineHeader = memo(function GanttTimelineHeader({
  columns,
  totalWidthPx,
  rangeStart,
  rangeEnd,
  nowMs,
  headerScrollRef,
  bodyScrollRef,
  viewportWidth
}: GanttTimelineHeaderProps) {
  const drag = useRef({ x: 0, left: 0 })
  const nowGeo = computeBarGeometry(nowMs, nowMs, rangeStart, rangeEnd, totalWidthPx, 1)

  return (
    <div
      ref={headerScrollRef}
      style={{ height: BOARD_HEADER_HEIGHT, maxWidth: viewportWidth }}
      title={t('拖动刻度平移时间轴，按住 ⌘ 或 Ctrl 滚动缩放')}
      onPointerDown={e => {
        if (e.button !== 0 || !bodyScrollRef.current) return
        drag.current = { x: e.clientX, left: bodyScrollRef.current.scrollLeft }
        e.currentTarget.setPointerCapture(e.pointerId)
      }}
      onPointerMove={e => {
        if (bodyScrollRef.current && e.currentTarget.hasPointerCapture(e.pointerId)) {
          bodyScrollRef.current.scrollLeft = drag.current.left + drag.current.x - e.clientX
        }
      }}
      className="flex-1 min-w-0 pr-3 bg-white border-b border-[#DEE0E3] overflow-hidden select-none touch-none cursor-grab active:cursor-grabbing"
    >
      <div
        style={{ width: totalWidthPx, height: BOARD_HEADER_HEIGHT }}
        className="relative flex items-stretch"
      >
        {columns.map(col => {
          const width = (col.endAt - col.startAt) / (rangeEnd - rangeStart) * totalWidthPx
          const compact = width < 42
          return (
            <div
              key={col.key}
              style={{ width }}
              title={compact ? [col.label, col.subLabel].filter(Boolean).join(' · ') : undefined}
              className={`shrink-0 overflow-hidden whitespace-nowrap border-r border-[#EBEDF0] flex flex-col items-center justify-center text-xs ${
                col.isToday
                  ? 'bg-[#F0F5FF] text-[#245BDB] font-semibold'
                  : col.isWeekend
                    ? 'bg-[#F2F3F5] text-[#646A73]'
                    : 'bg-white text-[#646A73]'
              }`}
            >
              {!compact && <span className="leading-tight tabular-nums">{col.label}</span>}
              {!compact && col.subLabel && (
                <span className={`text-[10px] leading-tight mt-0.5 ${col.isToday ? 'text-[#3370FF]' : 'text-[#8F959E]'}`}>
                  {col.subLabel}
                </span>
              )}
            </div>
          )
        })}

        {nowGeo.visible && <span style={{left:nowGeo.left}} className="absolute z-20 top-2.5 -translate-x-1/2 rounded-md bg-[#245BDB] px-1.5 py-0.5 text-xs tabular-nums text-white pointer-events-none">{clockTime(nowMs)}</span>}
        {/* Top circular dot of today/now vertical indicator */}
        {nowGeo.visible && (
          <div
            style={{ left: nowGeo.left - 3.5 }}
            className="absolute bottom-0 w-[7px] h-[7px] rounded-full bg-[#3370FF] z-20 pointer-events-none"
          />
        )}
      </div>
    </div>
  )
})

export interface GanttTimelineProps {
  workbench?: Workbench
  groups: ProjectGroup[]
  rowWindow?: GanttWindow
  listCollapsed: boolean
  onToggleProject: (key: string) => void
  columns: TimeColumn[]
  totalWidthPx: number
  viewportWidth: number
  scrollLeft: number
  rangeStart: number
  rangeEnd: number
  nowMs: number
  collapsedProjects: ReadonlySet<string>
  selectedRowId: string | null
  locatedRows?: ReadonlySet<string>
  hoveredRowId: string | null
  onHoverRow: (rowId: string | null) => void
  bodyScrollRef: RefObject<HTMLDivElement | null>
  onHorizontalScroll: (scrollLeft: number) => void
  onSelectRow: (row: GanttRow) => void
  attachedRowIds?: ReadonlySet<string>
  autoAttachOnClick?: boolean
  onAttachRowToChat?: (
    row: GanttRow,
    options?: { openMainChat?: boolean; toggle?: boolean }
  ) => void
  onJumpToTimestamp: (targetMs: number, row: GanttRow) => void
}

type TooltipState =
  | {
      kind: 'turn'
      x: number
      y: number
      row: GanttRow
      turn: SessionTurn
      isQuestioning: boolean
    }
  | {
      kind: 'planned'
      x: number
      y: number
      row: GanttRow
      block: PlannedBlock
    }

export function GanttTimeline({
  workbench,
  groups,
  rowWindow,
  listCollapsed,
  onToggleProject,
  columns,
  totalWidthPx,
  viewportWidth,
  scrollLeft,
  rangeStart,
  rangeEnd,
  nowMs,
  collapsedProjects,
  selectedRowId,
  locatedRows,
  hoveredRowId,
  onHoverRow,
  bodyScrollRef,
  onHorizontalScroll,
  onSelectRow,
  attachedRowIds,
  autoAttachOnClick = false,
  onAttachRowToChat,
  onJumpToTimestamp
}: GanttTimelineProps) {
  const visible = rowWindow ?? ganttWindow(layoutGanttGroups(groups, collapsedProjects))
  const rowClick = useTaskRowClick({
    autoAttachOnClick,
    attachedRowIds,
    onAttachRowToChat,
    onSelectRow
  })
  const [tooltip, setTooltip] = useState<TooltipState | null>(null)
  const tooltipOpen = tooltip !== null
  useEffect(() => {
    if (!tooltipOpen) return
    const dismiss = () => setTooltip(null)
    window.addEventListener('scroll', dismiss, true)
    return () => window.removeEventListener('scroll', dismiss, true)
  }, [tooltipOpen])
  const msPerPixel = (rangeEnd - rangeStart) / totalWidthPx
  const visibleStart = rangeStart + scrollLeft * msPerPixel
  const visibleEnd = Math.min(rangeEnd, visibleStart + viewportWidth * msPerPixel)
  const nowGeo = computeBarGeometry(nowMs, nowMs, rangeStart, rangeEnd, totalWidthPx, 1)

  const dependencyLines = useMemo(()=>{
    const selected = workbench?.selected
    if (!selected || !workbench?.affected.size) return null
    const mark = workbench.marks.get(selected.key)
    if (!mark) return null
    let sourceY: number | undefined
    const targets: {x:number;y:number;key:string}[] = []
    for (const card of visible.cards) {
      card.rows.forEach((row,index)=>{
        const y = card.rowsTop + card.beforeRows + (index+0.5)*TASK_ROW_HEIGHT
        for (const block of row.plannedBlocks) {
          if (block.eventId===selected.key) sourceY=y
          if (workbench.affected.has(block.eventId)) {
            targets.push({x:(block.startAt-rangeStart)/msPerPixel,y,key:block.eventId})
          }
        }
      })
    }
    const x = (mark.at+mark.minutes*60000-rangeStart)/msPerPixel
    if (sourceY===undefined || x<0 || x>totalWidthPx) return null
    return targets.filter(target=>target.x>=x && target.x<=totalWidthPx).map(target=>
      <path key={target.key} d={`M${x} ${sourceY} V${target.y} H${target.x} l-4 -3 m4 3 l-4 3`}
        fill="none" stroke="#9464DC" strokeWidth={1.25} />)
  },[visible,workbench?.selected,workbench?.affected,workbench?.marks,rangeStart,msPerPixel,totalWidthPx])
  const gridBackdrop = useMemo(() => {
    // A midnight cut can shorten even the first slot. Restart the repeating
    // background after each partial slot so its lines still match the ruler.
    const stepMs = columns.reduce((max, col) => Math.max(max, col.endAt - col.startAt), 0)
    const dense = columns.length > 60 && stepMs <= 3_600_000
    const bands = dense
      ? columns.filter((col, i) => {
          const prev = columns[i - 1]
          return !prev || col.isWeekend !== prev.isWeekend || prev.endAt - prev.startAt !== stepMs
        })
      : columns
    const step = stepMs / msPerPixel
    const backgroundImage = dense
      ? `repeating-linear-gradient(to right, transparent 0 ${step - 1}px, #EBEDF0 ${step - 1}px ${step}px)`
      : undefined
    return (
      <div className="absolute inset-0 flex pointer-events-none">
        {bands.map((col, i) => (
          <div
            key={col.key}
            className={`shrink-0 h-full border-r border-[#EBEDF0] ${
              col.isWeekend ? 'bg-[#F2F3F5]/80' : ''
            }`}
            style={{ width: ((bands[i + 1]?.startAt ?? rangeEnd) - col.startAt) / msPerPixel, backgroundImage }}
          />
        ))}
      </div>
    )
  }, [columns, msPerPixel, rangeEnd])

  return (
    <div
      ref={bodyScrollRef}
      role="region"
      aria-label={t('任务时间轴')}
      tabIndex={0}
      onMouseLeave={() => setTooltip(null)}
      onScroll={(e) => onHorizontalScroll(e.currentTarget.scrollLeft)}
      className="flex-1 min-w-0 overflow-x-auto overflow-y-hidden pr-3 pt-3 pb-6 relative"
    >
      <div style={{ width: totalWidthPx }} className="relative">
        {dependencyLines && <svg aria-hidden="true" className="absolute inset-0 h-full w-full pointer-events-none z-20">{dependencyLines}</svg>}
        {/* Continuous #3370FF Today/Now Vertical Indicator Line */}
        {nowGeo.visible && (
          <div
            style={{ left: nowGeo.left }}
            className="absolute top-0 bottom-[12px] w-[1.5px] bg-[#3370FF] z-20 pointer-events-none opacity-85"
          />
        )}

        {visible.before > 0 && <div style={{ height: visible.before }} />}
        {visible.cards.map(({ group, rows, beforeRows, afterRows }) => {
          const isGroupCollapsed = group.hasHeader && collapsedProjects.has(group.groupKey)
          const waiting = workbench ? groupAttention(group, workbench) : []
          const first = waiting[0]
          const showChips = isGroupCollapsed && !!first
          const tagId = group.groupKind === 'tag' ? group.rows[0]?.tagId : undefined
          const progress = tagId ? workbench?.index.tagProgress.get(tagId) : undefined
          const running = progress?.running ?? group.rows.filter(row => row.status === 'answering' && !row.completion).length

          return (
            <div
              key={group.groupKey}
              style={{ marginBottom: CARD_GAP_PX, paddingBottom: afterRows }}
              className="bg-white border border-[#DEE0E3] rounded-lg overflow-hidden shadow-[0_1px_2px_rgba(31,35,41,0.03)]"
            >
              {/* Group Header Row matching left table height */}
              {group.hasHeader && (
                <div
                  style={{ height: GROUP_HEADER_HEIGHT }}
                  className="relative bg-muted flex items-center"
                >
                  {gridBackdrop}
                  <div className="absolute z-20 flex items-center gap-2 px-2 text-[11px] text-text-secondary"
                    style={{ left: scrollLeft, width: Math.max(0, viewportWidth - 14) }}>
                    {listCollapsed && <div className={showChips ? 'shrink-0 w-[45%] max-w-[330px]' : 'flex-1'}>
                      <GroupHeader workbench={workbench} group={group} collapsed={isGroupCollapsed} onToggle={onToggleProject} />
                    </div>}
                    {workbench && showChips && (
                      <AttentionChips entries={waiting} work={workbench} compact={group.groupKind === 'tag'} />
                    )}
                    {workbench && !listCollapsed && (
                      <div className="ml-auto shrink-0 flex items-center gap-2 whitespace-nowrap">
                        {(!showChips || viewportWidth > 470) && <span>{t('{0} 项执行中', running)}</span>}
                        {first && <button
                          type="button"
                          title={waiting.map(entry => entry.title).join('\n')}
                          onClick={() => workbench.open('review', first.windowId ?? ALL_REVIEWS, first.key)}
                          className="cursor-pointer font-medium text-amber-700 hover:underline">
                          {t('需要我')} {waiting.length}
                          {!showChips && first.at && <span className="ml-2 text-violet-700" title={shortDate(first.at)}>{clockTime(first.at)}</span>}
                        </button>}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {beforeRows > 0 && <div style={{ height: beforeRows }} />}
              {!isGroupCollapsed &&
                rows.map((row) => {
                  const isSelected =
                    selectedRowId === row.rowId ||
                    (selectedRowId === null &&
                      (workbench?.panel === 'review' ||
                        (workbench?.panel === 'main' && workbench.triageExpanded)) &&
                      workbench.selected?.item?.rowId === row.rowId)
                  const isAttached = Boolean(attachedRowIds?.has(row.rowId))
                  const offscreen = computeRowOffscreenState(row, visibleStart, visibleEnd, nowMs)
                  const lastTurnIdx = row.turns.length - 1
                  const decision = workbench?.byRow.get(row.rowId)
                  const waitStart = decision && Math.max(decision.waitingSinceAt, row.turns[lastTurnIdx]?.assistantReplyAt ?? 0)
                  const waitBar = waitStart && waitStart < nowMs
                    ? computeBarGeometry(waitStart,nowMs,rangeStart,rangeEnd,totalWidthPx) : null

                  return (
                    <div
                      key={row.rowId}
                      title={listCollapsed ? row.taskTitle : undefined}
                      data-gantt-selected={isSelected || undefined}
                      data-gantt-located={locatedRows?.has(row.rowId) || undefined}
                      onMouseEnter={() => onHoverRow(row.rowId)}
                      onMouseLeave={() => onHoverRow(null)}
                      onClick={(e) => rowClick.handleClick(row, e.detail)}
                      onDoubleClick={() => rowClick.handleDoubleClick(row)}
                      style={{ height: TASK_ROW_HEIGHT }}
                      className={`relative border-t first:border-t-0 border-[#F0F1F4] cursor-pointer transition-colors ${
                        locatedRows?.has(row.rowId)
                          ? 'bg-[#78A6FF]/90'
                          : isSelected
                            ? 'bg-[#EDF3FF]'
                            : isAttached
                              ? 'bg-[#E2ECFF]/80'
                              : hoveredRowId === row.rowId
                                ? 'bg-[#F7F9FC]/80'
                                : ''
                      }`}
                    >
                      {gridBackdrop}
                      {listCollapsed && (
                        <span
                          data-collapsed-track-title={row.rowId}
                          style={{ left: scrollLeft + 8, maxWidth: Math.max(120, viewportWidth - 24) }}
                          className={`absolute z-40 top-1 px-1.5 py-0.5 text-[11px] leading-none truncate rounded bg-white/90 border border-[#E6E9EF] shadow-2xs pointer-events-none ${
                            row.status === 'completed' ? 'text-[#646A73] line-through' : 'text-[#1F2329]'
                          }`}
                        >
                          {row.taskTitle}
                        </span>
                      )}

                      {workbench && row.plannedBlocks.some(b => workbench.affected.has(b.eventId)) &&
                        <div className="absolute inset-0 pointer-events-none bg-amber-100/50"/>}
                      {workbench?.agenda.windows.map(w => {
                        const geo = computeBarGeometry(w.startAt,w.endAt,rangeStart,rangeEnd,totalWidthPx)
                        return geo.visible && <span key={w.eventId} style={{left:geo.left,width:geo.width}}
                          className="absolute inset-y-0 bg-violet-400/10 pointer-events-none" />
                      })}
                      {row.plannedBlocks.map(block => {
                        const mark = workbench?.marks.get(block.eventId)
                        if (!workbench || !mark) return null
                        const geo = computeBarGeometry(mark.at,mark.at+60000*mark.minutes,rangeStart,rangeEnd,totalWidthPx,6)
                        return geo.visible && <button type="button" key={block.eventId} title={t('集中验收')}
                          style={{left:geo.left,width:geo.width,background:mark.item?'#B7A2ED':'repeating-linear-gradient(135deg,#B7A2ED 0 3px,#F1ECFF 3px 6px)'}}
                          className="absolute z-30 h-4 top-1/2 -translate-y-1/2 rounded-sm cursor-pointer hover:ring-2 ring-violet-500"
                          onClick={e=>{e.stopPropagation();workbench.open('review',mark.windowId,mark.key)}}>
                          <span className="absolute text-[10px] text-violet-700 left-full pl-1 top-0 whitespace-nowrap">{t('{0} 分',mark.minutes)}</span>
                        </button>
                      })}
                      {/* Layer 1: Calendar Planned Blocks (dashed light blue) */}
                      {row.plannedBlocks.map((block) => {
                        const geo = computeBarGeometry(
                          block.startAt,
                          block.endAt,
                          rangeStart,
                          rangeEnd,
                          totalWidthPx,
                          6
                        )
                        if (!geo.visible) return null

                        return (
                          <div
                            key={block.eventId}
                            data-guide-plan={block.eventId}
                            style={{
                              left: geo.left,
                              width: geo.width,
                              backgroundColor: 'rgba(36, 91, 219, 0.08)',
                              border: '1px dashed #B8C7F0'
                            }}
                            onMouseEnter={(e) =>
                              setTooltip({
                                kind: 'planned',
                                x: e.clientX,
                                y: e.clientY,
                                row,
                                block
                              })
                            }
                            onMouseMove={(e) =>
                              setTooltip((prev) =>
                                prev?.kind === 'planned'
                                  ? { ...prev, x: e.clientX, y: e.clientY }
                                  : prev
                              )
                            }
                            onMouseLeave={() => setTooltip(null)}
                            className={`absolute top-[6px] h-[28px] z-10 ${
                              geo.clampedLeft ? 'rounded-l-none border-l-0' : 'rounded-l-[6px]'
                            } ${
                              geo.clampedRight ? 'rounded-r-none border-r-0' : 'rounded-r-[6px]'
                            }`}
                          />
                        )
                      })}

                      {/* Layer 2: Actual AI Session Turn Pairs colored by status */}
                      {row.turns.map((turn, idx) => {
                        const isCompletedRow = row.status === 'completed'
                        const effectiveCapMs =
                          isCompletedRow && row.endedAt !== null
                            ? Math.min(nowMs, row.endedAt)
                            : nowMs
                        const clampedTurn: SessionTurn =
                          isCompletedRow && row.endedAt !== null
                            ? {
                                ...turn,
                                assistantReplyAt:
                                  turn.assistantReplyAt !== null
                                    ? Math.min(turn.assistantReplyAt, effectiveCapMs)
                                    : null,
                                blueEndAt:
                                  turn.blueEndAt !== null
                                    ? Math.min(turn.blueEndAt, effectiveCapMs)
                                    : null
                              }
                            : turn

                        const isLastTurn = idx === lastTurnIdx
                        const nextTurnStartMs =
                          !isLastTurn ? row.turns[idx + 1].userSentAt : null
                        const turnNowCapMs =
                          nextTurnStartMs !== null
                            ? Math.min(effectiveCapMs, Math.max(turn.userSentAt, nextTurnStartMs))
                            : row.status !== 'answering' &&
                                turn.assistantReplyAt === null &&
                                row.endedAt !== null
                              ? Math.min(effectiveCapMs, Math.max(turn.userSentAt, row.endedAt))
                              : effectiveCapMs

                        const pair = computeTurnBarPairGeometry(
                          clampedTurn,
                          rangeStart,
                          rangeEnd,
                          totalWidthPx,
                          turnNowCapMs
                        )
                        if (!pair.grey.visible && !pair.blue?.visible) return null
                        const isTurnActive =
                          isLastTurn && row.status === 'answering' && turn.assistantReplyAt === null
                        const isTurnQuestioning =
                          (isLastTurn && row.status === 'questioning') ||
                          (!isLastTurn && turn.isQuestioningBack)

                        // Phase 1 (AI thinking / answering): Answering Blue (#3370FF)
                        // Phase 2 (AI reply outcome): Soft Yellow (#FACC15) for answered,
                        // Orange (#FF8800) for questioning, Gray (#8F959E) for cancelled, Red (#E53935) for error.
                        // Completed (archived) rows stop at endedAt (archive time) with a green completion marker, leaving space after blank.
                        const thinkingBgColor = row.status==='completed' ? '#9BAAC1' : '#3370FF'
                        let replyBgColor = '#FACC15' // answered (soft yellow)
                        if (isLastTurn && row.status === 'cancelled') {
                          replyBgColor = '#8F959E'
                        } else if (isLastTurn && row.status === 'error') {
                          replyBgColor = '#E53935'
                        } else if (isTurnQuestioning) {
                          replyBgColor = '#FF8800'
                        }

                        const handleTurnEnter = (e: React.MouseEvent) => {
                          setTooltip({
                            kind: 'turn',
                            x: e.clientX,
                            y: e.clientY,
                            row,
                            turn,
                            isQuestioning: isTurnQuestioning
                          })
                        }

                        const handleTurnMove = (e: React.MouseEvent) => {
                          setTooltip((prev) =>
                            prev?.kind === 'turn'
                              ? { ...prev, x: e.clientX, y: e.clientY }
                              : prev
                          )
                        }

                        // The phases share one hit target and meet at the reply timestamp.
                        // A hard color stop keeps both durations without two extra nodes per turn.
                        const reply = pair.blue?.visible ? pair.blue : null
                        const first = pair.grey.visible ? pair.grey : reply!
                        const last = reply ?? pair.grey
                        const background = pair.grey.visible && reply
                          ? `linear-gradient(to right, ${thinkingBgColor} ${pair.grey.width}px, ${replyBgColor} ${pair.grey.width}px)`
                          : reply ? replyBgColor : thinkingBgColor
                        return (
                          <div
                            key={`turn-${row.rowId}-${turn.turnIndex}`}
                            style={{ left: first.left, width: last.left + last.width - first.left, background }}
                            onMouseEnter={handleTurnEnter}
                            onMouseMove={handleTurnMove}
                            onMouseLeave={() => setTooltip(null)}
                            className={`absolute top-[11px] h-[18px] z-20 ${
                              first.clampedLeft ? 'rounded-l-none' : 'rounded-l-[4px]'
                            } ${last.clampedRight ? 'rounded-r-none' : 'rounded-r-[4px]'} ${
                              isTurnActive ? 'thinking-active-bar' : ''
                            }`}
                          >
                            {isLastTurn && reply && !reply.clampedRight &&
                              (row.status === 'answered' || row.status === 'questioning') && (
                                <span
                                  className={`gantt-tail-ping-dot ${
                                    row.status === 'questioning'
                                      ? 'gantt-tail-ping-dot--questioning'
                                      : 'gantt-tail-ping-dot--answered'
                                  }`}
                                />
                              )}
                          </div>
                        )
                      })}

                      {waitBar?.visible && <span className="absolute top-[11px] h-[18px] z-20 pointer-events-none rounded-r"
                        style={{left:waitBar.left,width:waitBar.width,background:'repeating-linear-gradient(135deg,#FFD198 0 3px,#FFF5E6 3px 6px)'}}/>}
                      {/* Green completion cap at archive time (after this point the timeline stays blank) */}
                      {row.status === 'completed' &&
                        row.endedAt !== null &&
                        (() => {
                          const capGeo = computeBarGeometry(
                            row.endedAt,
                            row.endedAt,
                            rangeStart,
                            rangeEnd,
                            totalWidthPx,
                            4
                          )
                          if (!capGeo.visible) return null
                          return (
                            <div
                              title={t('已完成 · {0}', formatDateTimeShort(row.endedAt))}
                              style={{ left: capGeo.left }}
                              className="absolute top-[9px] h-[22px] w-[4px] rounded-full bg-[#22A06B] z-30 shadow-xs"
                            />
                          )
                        })()}

                      {/* Off-screen Jump Button (`←` / `→`) */}
                      {offscreen === 'left' && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            const target = findJumpTargetTimestamp(row, 'left', visibleStart, visibleEnd)
                            if (target !== null) onJumpToTimestamp(target, row)
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                          style={{ left: scrollLeft + 10 }}
                          className="absolute top-1/2 -translate-y-1/2 z-30 h-[24px] px-2.5 rounded-full bg-white/95 hover:bg-[#F0F5FF] text-[#245BDB] border border-[#B8C7F0] shadow-xs inline-flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer"
                        >
                          <ArrowLeft className="w-3 h-3" />
                          <span>{t('定位至已有记录')}</span>
                        </button>
                      )}

                      {offscreen === 'right' && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            const target = findJumpTargetTimestamp(row, 'right', visibleStart, visibleEnd)
                            if (target !== null) onJumpToTimestamp(target, row)
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                          style={{
                            left: Math.max(
                              scrollLeft + 10,
                              Math.min(totalWidthPx, scrollLeft + viewportWidth) - 128
                            )
                          }}
                          className="absolute top-1/2 -translate-y-1/2 z-30 h-[24px] px-2.5 rounded-full bg-white/95 hover:bg-[#F0F5FF] text-[#245BDB] border border-[#B8C7F0] shadow-xs inline-flex items-center gap-1 text-[11px] font-medium transition-colors cursor-pointer"
                        >
                          <span>{t('定位至后续排期')}</span>
                          <ArrowRight className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  )
                })}
            </div>
          )
        })}
        {visible.after > 0 && <div style={{ height: visible.after }} />}
      </div>

      {/* Hover Rich Tooltip */}
      {tooltip && (
        <div
          style={{
            top: Math.max(8, Math.min(tooltip.y + 14, window.innerHeight - 180)),
            left: Math.max(8, Math.min(tooltip.x + 12, window.innerWidth - 310))
          }}
          className="fixed z-50 w-[290px] bg-[#1F2329]/95 text-white rounded-lg shadow-xl p-3 text-xs pointer-events-none backdrop-blur-xs"
        >
          {tooltip.kind === 'planned' ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <div className="font-medium text-[#93B4FF] truncate">
                  {t('日历计划 · {0}', tooltip.block.calendarName || t('默认日历'))}
                </div>
                <TaskMetaBadges
                  priority={tooltip.row.priority}
                  sourceKind={tooltip.row.sourceKind}
                  size="xs"
                  inverted
                />
              </div>
              <div className="text-[#DEE0E3] tabular-nums">
                {formatDateTimeShort(tooltip.block.startAt)} ~{' '}
                {formatDateTimeShort(tooltip.block.endAt)}
              </div>
              <div className="text-[#8F959E] truncate">
                [{rowProjectName(tooltip.row) || t('未关联项目')}] {tooltip.row.taskTitle}
              </div>
              {tooltip.row.tagName?.trim() && (
                <div className="inline-flex items-center gap-1 max-w-full text-[11px] text-[#C9CDD4]">
                  <Tag aria-hidden="true" className="w-2.5 h-2.5 shrink-0 text-[#93B4FF]" />
                  <span className="truncate">{tooltip.row.tagName.trim()}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-white">
                  {t('第 {0} 轮', tooltip.turn.turnIndex + 1)}
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                    tooltip.turn.assistantReplyAt === null
                      ? 'bg-[#3370FF]/30 text-[#93B4FF]'
                      : tooltip.isQuestioning
                        ? 'bg-[#FF8800]/25 text-[#FFB74D]'
                        : 'bg-[#22A06B]/25 text-[#6EE7B7]'
                  }`}
                >
                  {tooltip.turn.assistantReplyAt === null
                    ? t('AI 思考中')
                    : tooltip.isQuestioning
                      ? t('反问待确认')
                      : t('已回答')}
                </span>
              </div>
              <div className="text-[11px] text-[#C9CDD4] tabular-nums space-y-0.5">
                <div>
                  {t('思考耗时：')}
                  {formatDurationChinese(
                    (tooltip.turn.assistantReplyAt ?? nowMs) - tooltip.turn.userSentAt
                  )}
                </div>
                <div>
                  {t('提问：{0} · 回答：', formatDateTimeShort(tooltip.turn.userSentAt))}
                  {tooltip.turn.assistantReplyAt
                    ? formatDateTimeShort(tooltip.turn.assistantReplyAt)
                    : t('生成中...')}
                </div>
              </div>
              {tooltip.turn.userPreview && (
                <div className="pt-1 border-t border-white/10 text-[11px] text-[#E5E7EB] line-clamp-2">
                  <span className="text-[#8F959E]">{t('问：')}</span>
                  {tooltip.turn.userPreview}
                </div>
              )}
              {(tooltip.turn.assistantPreview || tooltip.turn.assistantReplyAt === null) && (
                <div className="text-[11px] text-[#D1D5DB] line-clamp-2">
                  <span className="text-[#8F959E]">{t('答：')}</span>
                  {tooltip.turn.assistantPreview || t('正在生成回复...')}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
