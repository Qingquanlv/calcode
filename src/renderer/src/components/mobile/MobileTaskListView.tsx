import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  CalendarDays,
  ChartGantt,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Folder,
  MessageSquare,
  Plus,
  Search,
  SlidersHorizontal,
  Tag,
  X
} from 'lucide-react'
import { getLocale, t } from '../../../../shared/i18n'
import type { CalendarEventItem, GanttRow, PlannedBlock } from '../../../../shared/types'
import { MobileBottomSheet } from './MobileBottomSheet'
import type { MobileTasksSubView } from './MobileAppShell'
import {
  clock,
  dayLabel,
  defaultStatuses,
  emptyFilters,
  filterTasks,
  formatStatusSelectionLabel,
  isAllStatusesSelected,
  isDefaultStatusSelection,
  localDay,
  overlaps,
  projectLabel,
  statuses,
  taskSlots,
  taskStyles,
  taskWeek,
  toggleStatusFilter,
  toolLabel,
  weekSpan,
  type TaskFilters
} from './mobile-tasks'

interface MobileTaskListViewProps {
  toolbar?: ReactNode
  rows: GanttRow[]
  nowMs: number
  events: CalendarEventItem[]
  day: number
  onDay: (ms: number) => void
  view: MobileTasksSubView
  onView: (view: MobileTasksSubView) => void
  filters: TaskFilters
  onFilters: (next: TaskFilters) => void
  focusId?: string | null
  openUnscheduledKey?: number
  isReadOnly?: boolean
  onQuickCreate?: () => void
  onSchedule?: (row: GanttRow) => void
  onSelectRow: (row: GanttRow, eventId?: string) => void
  onOpenSession: (rowId: string) => void
  renderAdvanced: (rows: GanttRow[], ganttGroupBy?: 'tag' | 'project') => ReactNode
}

export function TaskViewButtons({ view, onView }: Pick<MobileTaskListViewProps, 'view' | 'onView'>) {
  return (
    <div className="views">
      {(
        [
          ['calendar', CalendarDays, t('日历')],
          ['gantt', ChartGantt, t('甘特图')]
        ] as const
      ).map(([id, Icon, label]) => (
        <button
          type="button"
          key={id}
          data-mobile-tasks-view={id}
          aria-pressed={view === id}
          onClick={() => onView(id)}
        >
          <Icon size={16} />
          {label}
        </button>
      ))}
    </div>
  )
}

export function MobileTaskListView({
  toolbar,
  rows,
  events = [],
  nowMs = Date.now(),
  day = nowMs,
  onDay,
  view = 'calendar',
  onView,
  filters = emptyFilters,
  onFilters,
  onSchedule,
  onSelectRow,
  onOpenSession,
  renderAdvanced,
  focusId,
  openUnscheduledKey,
  isReadOnly = false,
  onQuickCreate
}: MobileTaskListViewProps) {
  const [sheet, setSheet] = useState<'project' | 'filter' | 'unscheduled' | null>(null)
  useEffect(() => {
    if (openUnscheduledKey) setSheet('unscheduled')
  }, [openUnscheduledKey])
  const [search, setSearch] = useState(false)
  const [advanced, setAdvanced] = useState(false)
  const [ganttGroupBy, setGanttGroupBy] = useState<'tag' | 'project'>('tag')
  const [folded, setFolded] = useState<Record<string, boolean>>({})
  const scroller = useRef<HTMLDivElement>(null)
  const matching = useMemo(() => filterTasks(rows, filters), [rows, filters])
  const firstDay = localDay(day)
  const days = taskWeek(firstDay)
  const end = localDay(firstDay, 1)
  const weekEnd = localDay(days[6], 1)
  const today = localDay(nowMs)
  const unscheduled = matching.filter((row) => !row.plannedBlocks?.length)
  const allDay = new Set(events.filter((e) => e.allDay).map((e) => e.eventId))
  const scheduled = matching.filter((row) =>
    row.plannedBlocks?.some((block) => overlaps(block, days[0], weekEnd))
  )
  const slots = view === 'calendar' ? taskSlots(scheduled, firstDay, end) : []
  const update = (changes: Partial<TaskFilters>) => onFilters({ ...filters, ...changes })
  const projectCounts = new Map<string, number>()
  for (const r of rows) projectCounts.set(projectLabel(r), (projectCounts.get(projectLabel(r)) ?? 0) + 1)
  const selectedStatuses = filters.statuses ?? defaultStatuses
  const allStatusesSelected = isAllStatusesSelected(selectedStatuses)
  const statusChanged = !isDefaultStatusSelection(selectedStatuses)
  const filterActive = !!(statusChanged || filters.priority || filters.tag)
  const switchView = (next: MobileTasksSubView) => {
    setAdvanced(false)
    onView(next)
  }
  const close = () => setSheet(null)
  const open = (row: GanttRow, block?: PlannedBlock) => {
    close()
    onSelectRow(row, block?.eventId)
  }
  useEffect(() => {
    const el = scroller.current
    if (!el) return
    el.scrollTop = 0
    const target = focusId ? el.querySelector('.focusrow') : null
    if (target && target.getBoundingClientRect().bottom > el.getBoundingClientRect().bottom)
      target.scrollIntoView({ block: 'center' })
  }, [view, firstDay, focusId, filters, advanced])

  const session = (row: GanttRow) =>
    row.sessionId && (
      <button
        className="square"
        aria-label={t('查看会话') + ' · ' + row.taskTitle}
        onClick={() => {
          close()
          onOpenSession(row.rowId)
        }}
      >
        <MessageSquare size={18} />
      </button>
    )
  const focus = (row: GanttRow) => (row.rowId === focusId ? ' focusrow' : '')
  const listItem = (row: GanttRow) => {
    const { tone, icon: Icon, label } = taskStyles[row.status]
    const block = row.plannedBlocks?.find((b) => overlaps(b, firstDay, end)) ?? row.plannedBlocks?.[0]
    const when = block
      ? [
          localDay(block.startAt) === today ? t('今天') : dayLabel(block.startAt),
          allDay.has(block.eventId) ? t('全天') : clock(block.startAt)
        ].join(' ')
      : t('未排期')
    return (
      <div key={row.rowId} className={'task' + focus(row)} data-tone={tone}>
        <button className="row" onClick={() => open(row, block)}>
          <Icon size={18} />
          <span className="lines">
            <b>{row.taskTitle}</b>
            <small>
              <em>{label()}</em>
              {[toolLabel(row), when].filter(Boolean).join(' · ')}
            </small>
          </span>
        </button>
        {!block && onSchedule && (
          <button
            type="button"
            className="schedule-btn"
            aria-label={t('安排时间') + ' · ' + row.taskTitle}
            onClick={() => {
              close()
              onSchedule(row)
            }}
          >
            {t('排期')}
          </button>
        )}
        {(block || !onSchedule) && session(row)}
      </div>
    )
  }
  const ganttItem = (row: GanttRow) => {
    const blocks = row.plannedBlocks.filter((b) => overlaps(b, days[0], weekEnd))
    const block = blocks.find((b) => overlaps(b, firstDay, end)) ?? blocks[0]
    const { tone, label } = taskStyles[row.status]
    return (
      <button
        key={row.rowId}
        className={'tableline' + focus(row)}
        data-tone={tone}
        aria-label={[
          row.taskTitle,
          label(),
          dayLabel(block.startAt),
          clock(block.startAt),
          dayLabel(block.endAt),
          clock(block.endAt)
        ].join(' ')}
        onClick={() => open(row, block)}
      >
        <span className="gtitle">{row.taskTitle}</span>
        <span className="axis">
          {blocks.map((b) => {
            const span = weekSpan(b, days)
            return (
              span && (
                <span
                  key={b.eventId}
                  className="spanbar"
                  style={{ gridColumn: span.start + ' / span ' + span.length }}
                />
              )
            )
          })}
        </span>
      </button>
    )
  }
  const groups: Array<{
    key: string
    name: string
    kind: 'project' | 'tag' | 'standalone'
    items: GanttRow[]
  }> = []
  if (view === 'gantt') {
    if (ganttGroupBy === 'tag') {
      const byTag = new Map<string, { name: string; items: GanttRow[] }>()
      const standalone: GanttRow[] = []
      for (const row of scheduled) {
        const tagName = row.tagName?.trim()
        if (!row.tagId && !tagName) {
          standalone.push(row)
          continue
        }
        const tagKey = row.tagId ? 'tag:' + row.tagId : 'tagname:' + tagName!
        const entry = byTag.get(tagKey)
        if (entry) entry.items.push(row)
        else byTag.set(tagKey, { name: tagName || t('未命名标签'), items: [row] })
      }
      for (const [key, { name, items }] of byTag) {
        groups.push({ key, name, kind: 'tag', items })
      }
      if (standalone.length > 0) {
        groups.push({ key: 'tag:__standalone__', name: t('独立任务'), kind: 'standalone', items: standalone })
      }
    } else {
      const byProject = new Map<string, GanttRow[]>()
      for (const row of scheduled) {
        const name = projectLabel(row)
        const list = byProject.get(name)
        if (list) list.push(row)
        else byProject.set(name, [row])
      }
      for (const [name, items] of byProject) {
        groups.push({ key: 'project:' + name, name, kind: 'project', items })
      }
    }
  }
  const group = ({ key, name, kind, items }: (typeof groups)[number]) => {
    const collapsed = folded[key] ?? false
    const tone = kind === 'tag' ? 'violet' : kind === 'standalone' ? 'sub' : 'brand'
    return (
      <div key={key} className="branch">
        <button
          className="groupname"
          aria-expanded={!collapsed}
          onClick={() => setFolded({ ...folded, [key]: !collapsed })}
        >
          <span className="gicon" data-tone={tone}>
            {kind === 'project' ? <Folder size={18} /> : <Tag size={17} />}
          </span>
          <b className="truncate">{name}</b>
          <span className="count">{items.length}</span>
          {collapsed ? <ChevronRight size={15} /> : <ChevronDown size={15} />}
        </button>
        {!collapsed && items.map(ganttItem)}
      </div>
    )
  }
  const tools = (
    <div className="tools">
      <TaskViewButtons view={view} onView={switchView} />
      <button
        aria-label={t('搜索任务、项目、标签...')}
        aria-expanded={search}
        className={'square' + (search || filters.query ? ' mark' : '')}
        onClick={() => setSearch(!search)}
      >
        <Search size={19} />
      </button>
      <button
        aria-label={t('更多筛选条件')}
        aria-expanded={sheet === 'filter'}
        className={'square' + (filterActive || advanced ? ' mark' : '')}
        onClick={() => setSheet('filter')}
      >
        <SlidersHorizontal size={19} />
      </button>
      {onQuickCreate && (
        <button
          type="button"
          data-mobile-quick-create=""
          disabled={isReadOnly}
          aria-label={t('快速新建任务')}
          className="create-btn"
          onClick={onQuickCreate}
        >
          <Plus size={19} />
        </button>
      )}
    </div>
  )
  const chips = (
    <div className="filters">
      {filters.query && !search && (
        <button className="clear" onClick={() => update({ query: '' })}>
          <span>{filters.query}</span>
          <X size={15} />
        </button>
      )}
      {filterActive && (
        <button className="clear" onClick={() => update({ statuses: defaultStatuses, priority: '', tag: '' })}>
          <span>
            {[statusChanged && formatStatusSelectionLabel(selectedStatuses), filters.priority, filters.tag]
              .filter(Boolean)
              .join(' · ')}
          </span>
          <X size={15} />
        </button>
      )}
      {advanced && (
        <button className="clear" onClick={() => setAdvanced(false)}>
          {t('返回简洁视图')}
          <X size={15} />
        </button>
      )}
    </div>
  )
  const searchField = search && (
    <div className="sectionwrap">
      <input
        type="search"
        autoFocus
        className="mobile-search-field px-3"
        value={filters.query}
        placeholder={t('搜索任务、项目、标签...')}
        onChange={(e) => update({ query: e.target.value })}
      />
    </div>
  )
  const calendar = view === 'calendar'
  const title = calendar
    ? dayLabel(firstDay)
    : [new Date(days[0]), new Date(days[6])].map((d) => d.getMonth() + 1 + '/' + d.getDate()).join(' – ')
  const empty = <p className="empty">{t('没有符合筛选条件的任务')}</p>
  return (
    <>
      <div
        ref={scroller}
        data-work-view={advanced ? undefined : view}
        className={'mw ' + (advanced ? 'shrink-0' : 'flex-1 min-h-0 mobile-scroll-y pb-4')}
      >
        {toolbar}
        {!advanced && (
          <div className="subbar">
            <button type="button" className="scope-pill" onClick={() => setSheet('project')}>
              <span>
                {filters.project || t('全部项目')} · {t('{0} 项', matching.length)}
              </span>
              <ChevronDown size={14} />
            </button>
          </div>
        )}
        {tools}
        {searchField}
        {chips}
        {!advanced && (
          <div className="dayline">
            <button className="step" aria-label={t('上一周')} onClick={() => onDay(localDay(firstDay, -7))}>
              <ChevronLeft size={16} />
            </button>
            <strong>{title}</strong>
            <button className="step" aria-label={t('下一周')} onClick={() => onDay(localDay(firstDay, 7))}>
              <ChevronRight size={16} />
            </button>
            <span className="count">
              {t('{0} 项', calendar ? new Set(slots.map((s) => s.row.rowId)).size : scheduled.length)}
            </span>
            <button className="link" onClick={() => onDay(today)}>
              {t('今天')}
            </button>
            {unscheduled.length > 0 && (
              <button className="uns" onClick={() => setSheet('unscheduled')}>
                {t('未排期')} {unscheduled.length}
                <ChevronRight size={13} />
              </button>
            )}
          </div>
        )}
        {!advanced &&
          (calendar ? (
            <>
              <div className="week">
                {days.map((d) => {
                  const count = scheduled.filter((row) =>
                    row.plannedBlocks.some((b) => overlaps(b, d, localDay(d, 1)))
                  ).length
                  return (
                    <button
                      key={d}
                      className={count ? '' : 'noevents'}
                      aria-pressed={firstDay === d}
                      aria-label={dayLabel(d) + ' · ' + t('{0} 项', count)}
                      onClick={() => onDay(d)}
                    >
                      {new Date(d).toLocaleDateString(getLocale(), { weekday: 'narrow' })}
                      <b>{new Date(d).getDate()}</b>
                      <i />
                    </button>
                  )
                })}
              </div>
              <div className="schedule">
                {slots.length
                  ? slots.map(({ row, block }) => {
                      const state = taskStyles[row.status]
                      return (
                        <div
                          key={row.rowId + ':' + block.eventId}
                          className={'slot' + focus(row)}
                          data-tone={state.tone}
                        >
                          <time>
                            {allDay.has(block.eventId) ? (
                              t('全天')
                            ) : (
                              <>
                                {block.startAt < firstDay ? t('跨日') : clock(block.startAt)}
                                <small>
                                  {block.endAt > end
                                    ? t('跨日')
                                    : block.endAt === end
                                      ? '24:00'
                                      : clock(block.endAt)}
                                </small>
                              </>
                            )}
                          </time>
                          <span className="rail" />
                          <div className="slotcard">
                            <button className="mainline" onClick={() => open(row, block)}>
                              <span className="lines">
                                <b>{row.taskTitle}</b>
                                <small>
                                  <em>{state.label()}</em>
                                  {[projectLabel(row), toolLabel(row)].filter(Boolean).join(' · ')}
                                </small>
                              </span>
                            </button>
                            {session(row)}
                          </div>
                        </div>
                      )
                    })
                  : empty}
              </div>
            </>
          ) : (
            <div className="sectionwrap" style={{ '--col': days.indexOf(firstDay) } as CSSProperties}>
              {view === 'gantt' && (
                <>
                  <div className="gtoolbar">
                    <div className="mobile-segments" role="group">
                      {(
                        [
                          ['tag', t('按标签')],
                          ['project', t('按项目')]
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          type="button"
                          key={id}
                          data-mobile-gantt-group={id}
                          aria-pressed={ganttGroupBy === id}
                          onClick={() => setGanttGroupBy(id)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="tableline">
                    <strong className="sub">{t('任务名称')}</strong>
                    <div className="axis">
                      {days.map((d) => (
                        <button
                          className="daypick"
                          key={d}
                          aria-pressed={d === firstDay}
                          onClick={() => {
                            onDay(d)
                            switchView('calendar')
                          }}
                        >
                          <span>
                            {new Date(d).toLocaleDateString(getLocale(), { weekday: 'narrow' })}
                            <b>{new Date(d).getDate()}</b>
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="glegend">
                    {statuses
                      .filter((status) => scheduled.some((r) => r.status === status))
                      .map((status) => (
                        <span data-tone={taskStyles[status].tone} key={status}>
                          <i />
                          {taskStyles[status].label()}
                        </span>
                      ))}
                  </div>
                </>
              )}
              {groups.map(group)}
              {!groups.length && empty}
            </div>
          ))}
      </div>
      {advanced && renderAdvanced(matching, ganttGroupBy)}
      <MobileBottomSheet
        isOpen={!!sheet}
        title={sheet === 'filter' ? t('更多筛选条件') : sheet === 'project' ? t('全部项目') : t('未排期')}
        onClose={close}
      >
        <div className="mw">
          {sheet === 'project' &&
            ['', ...projectCounts.keys()].map((name) => (
              <button
                className="pick"
                key={name}
                aria-pressed={name === filters.project}
                onClick={() => {
                  update({ project: name })
                  close()
                }}
              >
                {name || t('全部项目')}
                <small>{name ? projectCounts.get(name) : rows.length}</small>
              </button>
            ))}
          {sheet === 'unscheduled' && <div className="sectionwrap">{unscheduled.map(listItem)}</div>}
          {sheet === 'filter' && (
            <>
              <button
                className="pick"
                onClick={() => {
                  setAdvanced(!advanced)
                  close()
                }}
              >
                {advanced ? t('返回简洁视图') : calendar ? t('时间网格') : t('高级甘特图')}
                <ChevronRight size={16} />
              </button>
              <div className="grid grid-cols-2 gap-2 my-2">
                <select
                  className="mobile-search-field px-2"
                  aria-label={t('全部优先级')}
                  value={filters.priority}
                  onChange={(e) => update({ priority: e.target.value as TaskFilters['priority'] })}
                >
                  <option value="">{t('全部优先级')}</option>
                  {['P0', 'P1', 'P2'].map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
                <select
                  className="mobile-search-field px-2"
                  aria-label={t('全部标签')}
                  value={filters.tag}
                  onChange={(e) => update({ tag: e.target.value })}
                >
                  <option value="">{t('全部标签')}</option>
                  {[...new Set(rows.map((r) => r.tagName))].map(
                    (tag) => tag && <option key={tag}>{tag}</option>
                  )}
                </select>
              </div>
              <button
                type="button"
                role="checkbox"
                className="pick"
                aria-checked={allStatusesSelected}
                onClick={() => update({ statuses: allStatusesSelected ? [] : [...statuses] })}
              >
                <span
                  aria-hidden="true"
                  className={
                    'size-4 shrink-0 rounded border flex items-center justify-center ' +
                    (allStatusesSelected
                      ? 'bg-[var(--brand)] border-[var(--brand)] text-white'
                      : 'border-[var(--m-border)]')
                  }
                >
                  {allStatusesSelected && <Check size={12} />}
                </span>
                <span>{t('全部状态')}</span>
                <small>
                  {selectedStatuses.length}/{statuses.length}
                </small>
              </button>
              {statuses.map((status) => {
                const checked = selectedStatuses.includes(status)
                return (
                  <button
                    type="button"
                    role="checkbox"
                    className="pick"
                    key={status}
                    aria-checked={checked}
                    onClick={() => update({ statuses: toggleStatusFilter(selectedStatuses, status) })}
                  >
                    <span
                      aria-hidden="true"
                      className={
                        'size-4 shrink-0 rounded border flex items-center justify-center ' +
                        (checked
                          ? 'bg-[var(--brand)] border-[var(--brand)] text-white'
                          : 'border-[var(--m-border)]')
                      }
                    >
                      {checked && <Check size={12} />}
                    </span>
                    <span>{taskStyles[status].label()}</span>
                  </button>
                )
              })}
              <button
                type="button"
                className="pick"
                onClick={() => {
                  onFilters(emptyFilters)
                  close()
                }}
              >
                {t('重置筛选')}
              </button>
            </>
          )}
        </div>
      </MobileBottomSheet>
    </>
  )
}
