import { createElement, type ComponentType, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import type { GanttRow } from '../src/shared/types'
import { groupRowsByMode, UNASSIGNED_TASK_GROUP_KEY, type ProjectGroup } from '../src/renderer/src/utils/gantt-math'
import { ganttRowTop, ganttWindow, layoutGanttGroups } from '../src/renderer/src/utils/gantt-window'
import { formatIpcError, stripIpcErrorPrefix } from '../src/renderer/src/utils/ipc-error'
import { CARD_GAP_PX, GROUP_HEADER_HEIGHT, TASK_ROW_HEIGHT } from '../src/renderer/src/utils/ui-tokens'

afterEach(() => initializeLanguage('system', 'zh-CN'))

const row: GanttRow = {
  rowId: 'one', projectName: 'Demo', taskKey: 'demo::draft', taskTitle: 'Draft',
  tool: 'codex', sessionId: 'original', sessionTitle: 'Original', bindingSource: 'manual',
  status: 'answered', startedAt: 1000, endedAt: 2000,
  plannedBlocks: [], turns: []
}

async function renderTable(item: GanttRow, groups = groupRowsByMode([item]), collapsedProjects = new Set<string>()) {
  const { ProjectGroupTable } = await vi.importActual<{
    ProjectGroupTable: ComponentType<{ groups: ProjectGroup[]; width: number; collapsedProjects: Set<string>; pendingCompletionId: null }>
  }>('../src/renderer/src/components/ProjectGroupTable')
  return renderToStaticMarkup(createElement(ProjectGroupTable, {
    groups, width: 440, collapsedProjects, pendingCompletionId: null
  }))
}

async function renderTimeline(groups: ProjectGroup[], collapsedProjects: Set<string>, listCollapsed = false) {
  const { GanttTimeline } = await vi.importActual<{ GanttTimeline: ComponentType<Record<string, unknown>> }>(
    '../src/renderer/src/components/GanttTimeline'
  )
  return renderToStaticMarkup(createElement(GanttTimeline, {
    groups, collapsedProjects, listCollapsed, columns: [], totalWidthPx: 500, viewportWidth: 500, scrollLeft: 0,
    rangeStart: 0, rangeEnd: 5000, nowMs: 3000, selectedRowId: row.rowId
  }))
}

async function renderDrawer(item: GanttRow, drafts = new Map<string, string>()) {
  const { SessionDetailDrawer } = await vi.importActual<{
    SessionDetailDrawer: ComponentType<{ row: GanttRow; drafts: Map<string, string>; nowMs: number; visible: boolean }>
  }>('../src/renderer/src/components/SessionDetailDrawer')
  return renderToStaticMarkup(createElement(SessionDetailDrawer, { row: item, drafts, nowMs: 3000, visible: true }))
}

describe('Gantt grouping', () => {
  it.each([
    ['queued', '排队中'], ['preparing', '准备工作目录'], ['running', '启动中']
  ])('shows %s for a managed task while the session is still unlinked', async (status, label) => {
    setLanguagePreference('zh-CN')
    const { ProjectGroupTable } = await vi.importActual<{
      ProjectGroupTable: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ProjectGroupTable')
    const item: GanttRow = {
      ...row, sessionId: null, sessionTitle: null, tool: null, status: 'unlinked', bindingSource: 'none',
      plannedBlocks: [{ eventId: 'job', startAt: 1000, endAt: 2000, calendarName: 'Work' }]
    }
    const task = { status, eventId: 'job', autoCreateSession: true, tagId: 'one', handoffGate: 'human',
      queueReason: status === 'queued' ? 'Daily dispatch limit' : undefined }
    const workbench = {
      snapshot: { tasks: [task], tags: [{ id: 'one', handoffMode: 'managed' }] },
      affected: new Set(), byRow: new Map(), index: { tagProgress: new Map(), byTag: new Map() }
    }
    const table = renderToStaticMarkup(createElement(ProjectGroupTable, {
      groups: groupRowsByMode([item]), width: 440, collapsedProjects: new Set(), pendingCompletionId: null, workbench
    }))
    expect(table).toContain(label)
    expect(table).not.toContain('data-task-status="unlinked"')
    if (status === 'queued') expect(table).toContain('Daily dispatch limit')
    expect(table).toContain('托管串联')
  })

  it('preserves card heights and absolute positions across collapsed groups and distant scrolls', () => {
    const groups = groupRowsByMode(Array.from({ length: 10000 }, (_, i) => ({
      ...row, rowId: String(i), tagId: String(Math.floor(i / 100))
    })))
    const layout = layoutGanttGroups(groups, new Set([groups[0].groupKey]))
    const shell = GROUP_HEADER_HEIGHT + 2 + CARD_GAP_PX
    expect(layout.height).toBe(100 * shell + 9900 * TASK_ROW_HEIGHT)
    expect(ganttRowTop(layout, id => id === '0')).toBeUndefined()
    expect(ganttRowTop(layout, id => id === '100')).toBe(12 + shell + 1 + GROUP_HEADER_HEIGHT)
    for (const y of [0, 5000, 200000, layout.height + 10000]) {
      const { cards, before, after } = ganttWindow(layout, y, 640)
      expect(cards.flatMap(card => card.rows).length).toBeLessThan(36)
      expect(before + after + cards.reduce((sum, card) =>
        sum + shell + card.beforeRows + card.afterRows + card.rows.length * TASK_ROW_HEIGHT, 0
      )).toBe(layout.height)
    }
    expect(ganttWindow(layout, layout.height, 640).cards.at(-1)?.rows.at(-1)?.rowId).toBe('9999')
  })


  it.each([['zh-CN', '已报错', '不可用'], ['en', 'Error', 'Unavailable']] as const)(
    'highlights execution errors without flagging unavailable sessions in %s', async (language, error, unavailable) => {
      setLanguagePreference(language)
      const failed = { ...row, status: 'error' as const }
      const table = await renderTable(failed)
      expect(table).toMatch(/data-task-status="error"[^>]*><svg\b[^>]*aria-hidden="true"/)
      expect(table).toContain('data-status-style="alert"')
      expect(table).toContain(`>${error}</span>`)

      const missing = await renderTable({ ...failed, bindingSource: 'unavailable' })
      expect(missing).toContain('data-task-status="unavailable"')
      expect(missing).toContain(`>${unavailable}</span>`)
      expect(missing).not.toContain('data-status-style="alert"')
    }
  )

  it.each([['zh-CN', '手动'], ['en', 'Manual']] as const)(
    'describes same-title task buttons with their own metadata in %s', async (language, manual) => {
      setLanguagePreference(language)
      const shared = { ...row, tagId: 'release', tagName: 'Release' }
      const groups = groupRowsByMode([
        { ...shared, priority: 'P0', sourceKind: 'github' },
        { ...shared, rowId: 'two', priority: 'P2', sourceKind: 'manual', tool: 'opencode' }
      ])
      const table = await renderTable(row, groups)
      const titles = [...table.matchAll(/<button\b([^>]*)>Draft<\/button>/g)]
      expect(titles).toHaveLength(2)
      const descriptions = titles.map(([, attrs]) => {
        const id = attrs.match(/aria-describedby="([^"]+)"/)?.[1]
        expect(id).toBeTruthy()
        const metadata = table.split(`id="${id}"`)
        expect(metadata).toHaveLength(2)
        return metadata[1].split('</div>')[0].replace(/<[^>]+>/g, ' ')
      })
      expect(descriptions[0]).toMatch(/P0.*GitHub.*Codex/)
      expect(descriptions[1]).toMatch(new RegExp(`P2.*${manual}.*OpenCode`))
      for (const description of descriptions) {
        expect(description).toContain('Demo')
        expect(description).toContain('Release')
        expect(description).toContain('Original')
      }
    }
  )

  it.each([270, 440, 519, 520, 560])('keeps the task title separate from metadata and row actions at %i px', async width => {
    const { ProjectGroupTable, ProjectTableHeader } = await vi.importActual<{
      ProjectGroupTable: ComponentType<Record<string, unknown>>
      ProjectTableHeader: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/ProjectGroupTable')
    const item: GanttRow = {
      ...row, taskTitle: 'Check the calendar on a narrow screen', priority: 'P0', sourceKind: 'github',
      plannedBlocks: [{ eventId: 'event', calendarName: 'Work', startAt: 1000, endAt: 2000 }]
    }
    const header = renderToStaticMarkup(createElement(ProjectTableHeader, { width }))
    const table = renderToStaticMarkup(createElement(ProjectGroupTable, {
      groups: groupRowsByMode([item]), width, collapsedProjects: new Set(), pendingCompletionId: null,
      onJumpToCalendar: vi.fn(), onAttachRowToChat: vi.fn()
    }))
    expect(table).toContain(`>${item.taskTitle}</button>`)
    expect(table).toContain('data-task-priority="P0"')
    expect(table).toContain('data-task-source="github"')
    expect(table).toContain('data-task-status="answered"')
    expect(table).toContain('data-provider-brand="openai"')
    for (const label of ['在日历中查看', '引入到主会话', '打开子会话', '选择打开方式']) {
      expect(table).not.toContain(`aria-label="${label}"`)
    }
    expect(table).toContain(`<div style="height:${TASK_ROW_HEIGHT}px"`)
    expect(header.includes('开始时间')).toBe(width >= 520)
    expect(table.includes('定位至会话开始时间')).toBe(width >= 520)
    expect(header.includes('结束时间')).toBe(width >= 520)
    expect(table.includes('定位至会话结束时间')).toBe(width >= 520)
  })

  it('preserves the reply boundary, clipping and status in one timeline bar per turn', async () => {
    const turn = {
      turnIndex: 0, userSentAt: 1000, assistantReplyAt: 1200, blueEndAt: 2000,
      userPreview: '', assistantPreview: '', userText: '', assistantText: '', isQuestioningBack: false
    }
    const draw = (times: Partial<typeof turn>) => renderTimeline(
      groupRowsByMode([{ ...row, status: 'questioning', turns: [{ ...turn, ...times }] }]), new Set()
    )
    const both = await draw({})
    expect(both).toContain('left:100px;width:100px;background:linear-gradient(to right, #3370FF 20px, #FF8800 20px)')
    expect(both).toContain('gantt-tail-ping-dot--questioning')
    const reply = await draw({ userSentAt: -2000, assistantReplyAt: -1000 })
    expect(reply).toContain('left:0;width:200px;background:#FF8800')
    expect(reply).toContain('rounded-l-none')
    const thinking = await draw({ assistantReplyAt: 6000, blueEndAt: 7000 })
    expect(thinking).toContain('left:100px;width:400px;background:#3370FF')
    expect(thinking).not.toContain('gantt-tail-ping-dot')
  })

  it('keeps collapsed projects identifiable and expandable when the task list is hidden', async () => {
    const groups = groupRowsByMode([row], 'project')
    const folded = new Set([groups[0].groupKey])
    expect(await renderTimeline(groups, folded)).not.toContain('title="Demo"')
    const hidden = await renderTimeline(groups, folded, true)
    expect(hidden).toContain('title="Demo"')
    expect(hidden).toContain('aria-expanded="false"')
    expect(hidden).toContain('1 项')
    expect(await renderTimeline(groups, new Set(), true)).toContain('aria-expanded="true"')
  })

  it('consolidates standalone subtasks under one collapsible bottom unassigned group while keeping project view separate', async () => {
    const a = { ...row, projectId: 'repo', linkedProjectName: 'Workspace' }
    const b = { ...a, rowId: 'two', taskKey: 'another-event', priority: 'P0' as const }
    const tasks = groupRowsByMode([a, b], 'task')
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      groupKey: UNASSIGNED_TASK_GROUP_KEY,
      hasHeader: true,
      isUnassigned: true,
      projectName: '无标签',
      rows: [a, b]
    })
    expect(tasks[0]).not.toHaveProperty('priority')
    expect(tasks[0].taskProjectName).toBeUndefined()
    const html = await renderTable(a, tasks)
    expect(html).toContain('aria-expanded="true"')
    expect(html).toContain('无标签')
    expect(html.match(/>Workspace</g)).toHaveLength(2)
    expect(html).toContain('>P0<')
    const projects = groupRowsByMode([a, b], 'project')
    expect(projects).toMatchObject([{ projectName: 'Workspace', hasHeader: true, rows: [a, b] }])
    expect(await renderTable(a, projects)).toContain('aria-expanded="true"')
  })

  it('pins the unassigned group at the bottom after real parent tasks and shows project and completion progress on parent headers', async () => {
    const unassigned = { ...row, rowId: 'unassigned', taskKey: 'solo', linkedProjectName: 'SoloProj' }
    const childDone = {
      ...row, rowId: 'child-1', taskKey: 'child-1',
      tagId: 'wt-1', tagName: 'Plan Alpha',
      linkedProjectName: 'Workspace', status: 'completed' as const, completion: 'local' as const
    }
    const childActive = {
      ...row, rowId: 'child-2', taskKey: 'child-2',
      tagId: 'wt-1', tagName: 'Plan Alpha',
      linkedProjectName: 'Workspace', status: 'answered' as const
    }
    const groups = groupRowsByMode([unassigned, childDone, childActive], 'task')
    expect(groups).toMatchObject([
      {
        groupKey: 'task:wt-1',
        hasHeader: true,
        projectName: 'Plan Alpha',
        taskProjectName: 'Workspace',
        completedCount: 1,
        rows: [childDone, childActive]
      },
      {
        groupKey: UNASSIGNED_TASK_GROUP_KEY,
        hasHeader: true,
        isUnassigned: true,
        projectName: '无标签',
        rows: [unassigned]
      }
    ])
    expect(groups[0].hint).toBeUndefined()
    const html = await renderTable(childActive, groups)
    expect(html).toContain('Plan Alpha')
    expect(html).toContain('1/2 完成')
    // Parent header shows shared project once without repeating it on child rows
    expect(html.match(/>Workspace</g)).toHaveLength(1)
    // Unassigned child row still shows its own project subtitle
    expect(html).toContain('>SoloProj<')
  })

  it('keeps multi-session unassigned rows together inside the unassigned group and respects collapse state', async () => {
    const sibling = { ...row, rowId: 'two', sessionId: 'another', multipleSessions: true }
    const groups = groupRowsByMode([row, sibling])
    expect(groups).toMatchObject([{
      groupKey: UNASSIGNED_TASK_GROUP_KEY,
      hasHeader: true,
      isUnassigned: true,
      projectName: '无标签',
      rows: [row, sibling]
    }])
    const collapsed = new Set([groups[0].groupKey])
    expect(await renderTable(row, groups, collapsed)).not.toContain('在 CalCode 标记完成')
    expect(await renderTimeline(groups, collapsed)).not.toContain('data-gantt-selected')
    const filtered = groupRowsByMode([row])
    expect(await renderTable(row, filtered, collapsed)).not.toContain('在 CalCode 标记完成')
    expect(await renderTable(row, filtered, new Set())).toContain('在 CalCode 标记完成')
    expect(await renderTimeline(filtered, new Set())).toContain('data-gantt-selected="true"')
  })

  it('shows a plain task header without a collapse-all action when no group is collapsible', async () => {
    const { ProjectTableHeader } = await vi.importActual<{ ProjectTableHeader: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/ProjectGroupTable'
    )
    const html = renderToStaticMarkup(createElement(ProjectTableHeader, { width: 440, allCollapsed: false }))
    expect(html).toContain('任务')
    expect(html).not.toContain('收起全部分组')
    expect(html).not.toContain('aria-expanded')
  })

  it.each(['project', 'task'] as const)('keeps same-name %s groups and their collapse state independent', async mode => {
    const a = { ...row, projectId: 'p1', tagId: 't1', tagName: 'Release' }
    const b = { ...a, rowId: 'two', projectId: 'p2', tagId: 't2', taskTitle: 'Publish' }
    const groups = groupRowsByMode([a, b], mode)
    expect(groups).toHaveLength(2)
    expect(groups[0].groupKey).not.toBe(groups[1].groupKey)
    expect(groups[0].hint).not.toBe(groups[1].hint)
    const html = await renderTable(a, groups, new Set([groups[0].groupKey]))
    expect(html).not.toContain('Draft')
    expect(html).toContain('Publish')
    const renamed = { ...a, rowId: 'three', tagName: 'Revised', projectName: 'Changed' }
    expect(groupRowsByMode([a, renamed], mode)).toHaveLength(1)
    expect(groupRowsByMode([renamed], mode)[0].groupKey).toBe(groups[0].groupKey)
  })

  it('groups unlinked rows by label without folding them into a linked project', () => {
    const groups = groupRowsByMode([
      row, { ...row, rowId: 'second', projectName: ' Demo ' },
      { ...row, rowId: 'third', projectId: 'p', linkedProjectName: ' Demo ' }
    ], 'project')
    expect(groups.map(g => g.rows.length)).toEqual([2, 1])
    expect(groups.map(g => g.projectName)).toEqual(['Demo', 'Demo'])
    expect(groups[0].hint).not.toBe(groups[1].hint)
  })
})

describe('Gantt completion controls', () => {
  it('distinguishes sibling IDs and lets a title suggestion be explicitly bound', async () => {
    const item: GanttRow = {
      ...row, bindingSource: 'auto', multipleSessions: true, needsRebind: true,
      plannedBlocks: [{ eventId: 'event', calendarName: 'Work', startAt: 1000, endAt: 2000 }]
    }
    expect(await renderTable(item)).toContain('在 CalCode 标记完成')
    expect(await renderTable({ ...row, multipleSessions: true })).toContain('…ginal')
    expect(await renderTable(row)).not.toContain('…ginal')
    const drawer = await renderDrawer(item)
    expect(drawer).toContain('确认绑定')
  })

  it('does not show a checkmark for a status without a completion record', async () => {
    const html = await renderTable({ ...row, status: 'completed' })
    expect(html).toContain('在 CalCode 标记完成')
    expect(html).toContain('group/complete')
    expect(html).toContain('group-hover/complete:text-[#16794C]')
    expect(html).toContain('点击标记完成')
    expect(html).not.toContain('aria-pressed="true"')
    expect(html).not.toContain('line-through')
  })

  it.each(['native', 'local'] as const)('keeps %s completions read-only until reopened', async completion => {
    const drafts = new Map([[JSON.stringify([row.tool, row.sessionId]), 'Unsent draft']])
    const item: GanttRow = {
      ...row, status: 'completed', completion
    }
    const table = await renderTable(item)
    expect(table).toContain('aria-pressed="true"')
    expect(table).toContain('line-through')
    expect(table).toContain(completion === 'native' ? '请在原生客户端恢复后刷新' : '在 CalCode 重新打开')
    if (completion === 'native') {
      expect(table).not.toContain('点击重新打开')
    } else {
      expect(table).toContain('点击重新打开')
    }
    const html = await renderDrawer(item, drafts)
    expect(html).not.toContain('aria-label="发送消息"')
    expect(html).not.toContain('切换外部打开方式')
    expect(html).toContain('打开桌面端')
    expect(html).toContain(completion === 'native' ? '原生客户端恢复' : '重新打开')
    expect(html).toContain('草稿已保留')
    const reopened = await renderDrawer(row, drafts)
    expect(reopened).toContain('Unsent draft')
    expect(reopened).toContain('aria-label="发送消息"')
  })

  it('disables completion for an unavailable binding instead of offering an unlinked completion', async () => {
    const html = await renderTable({
      ...row, tool: null, sessionId: null, sessionTitle: null,
      status: 'unlinked', bindingSource: 'unavailable'
    })
    expect(html).toContain('会话不可用')
    expect(html).toContain('>不可用</span>')
    expect(html).toContain('aria-disabled="true"')
    expect(html).not.toContain('在 CalCode 标记完成')
  })

  it('avoids the CLI-only launcher for completed Claude Code sessions', async () => {
    const item: GanttRow = {
      ...row, tool: 'claude-code', status: 'completed', completion: 'local'
    }
    expect(await renderTable(item)).not.toContain('中打开')
    expect(await renderDrawer(item)).not.toContain('打开桌面端')
  })

  it('defaults split button to desktop when app is installed and falls back to terminal when app is missing', async () => {
    const installedRow: GanttRow = { ...row, tool: 'codex', desktopAppInstalled: true }
    const missingAppRow: GanttRow = { ...row, tool: 'codex', desktopAppInstalled: false }
    const completedMissingApp: GanttRow = {
      ...row, tool: 'codex', status: 'completed', completion: 'local', desktopAppInstalled: false
    }

    const installedTable = await renderTable(installedRow)
    expect(installedTable).toContain('data-provider-brand="openai"')
    expect(installedTable).not.toContain('aria-label="打开子会话"')

    const installedDrawer = await renderDrawer(installedRow)
    expect(installedDrawer).toContain('打开桌面端')
    expect(installedDrawer).toContain('aria-haspopup="menu"')

    const missingTable = await renderTable(missingAppRow)
    expect(missingTable).toContain('data-provider-brand="openai"')
    expect(missingTable).not.toContain('aria-label="打开子会话"')

    const missingDrawer = await renderDrawer(missingAppRow)
    expect(missingDrawer).toContain('打开终端')
    expect(missingDrawer).toContain('aria-haspopup="menu"')
    expect(missingDrawer).toContain('aria-label="发送消息"')

    const completedDrawer = await renderDrawer(completedMissingApp)
    expect(completedDrawer).toContain('打开桌面端')
    expect(completedDrawer).toContain('桌面端未安装，请先安装 Codex 应用')
    expect(completedDrawer).toContain('disabled=""')
  })

  it('blocks CLI direct chat composer for AGY Client desktop sessions while keeping AGY CLI and other tools interactive', async () => {
    const agyDesktopUndefined: GanttRow = { ...row, tool: 'antigravity', desktopAppInstalled: true }
    const agyDesktopChat: GanttRow = { ...row, tool: 'antigravity', sessionMode: 'chat', desktopAppInstalled: true }
    const agyCli: GanttRow = { ...row, tool: 'agy', sessionMode: 'cli', desktopAppInstalled: false }
    const opencodeRow: GanttRow = { ...row, tool: 'opencode', sessionMode: 'chat', desktopAppInstalled: true }

    for (const desktopRow of [agyDesktopUndefined, agyDesktopChat]) {
      const html = await renderDrawer(desktopRow)
      expect(html).toContain('该会话由 AGY Client 创建，请点击顶部「打开桌面端」继续对话')
      expect(html).toContain('AGY Client')
      expect(html).not.toContain('Antigravity')
      expect(html).toContain('只读')
      expect(html).not.toContain('aria-label="发送消息"')
      expect(html).not.toContain('aria-label="继续当前任务会话"')
    }

    const agySidecarLaunched: GanttRow = {
      ...row,
      tool: 'antigravity',
      sessionMode: 'chat',
      desktopAppInstalled: true,
      automationSessionMatched: true
    }
    const sidecarHtml = await renderDrawer(agySidecarLaunched)
    expect(sidecarHtml).toContain('AGY Client')
    expect(sidecarHtml).toContain('可续聊')
    expect(sidecarHtml).toContain('aria-label="发送消息"')
    expect(sidecarHtml).toContain('aria-label="继续当前任务会话"')
    expect(sidecarHtml).not.toContain('该会话由 AGY Client 创建')

    const cliHtml = await renderDrawer(agyCli)
    expect(cliHtml).toContain('aria-label="发送消息"')
    expect(cliHtml).toContain('可续聊')
    expect(cliHtml).toContain('通过本机官方 AGY CLI 继续此会话')
    expect(cliHtml).toContain('调用官方 AGY CLI 续聊原会话')
    expect(cliHtml).not.toContain('AGY CLI CLI')
    expect(cliHtml).not.toContain('该会话由 AGY Client 创建')

    const opencodeHtml = await renderDrawer(opencodeRow)
    expect(opencodeHtml).toContain('aria-label="发送消息"')
    expect(opencodeHtml).toContain('可续聊')
    expect(opencodeHtml).toContain('通过本机官方 OpenCode CLI 继续此会话')
  })

  it('renders single-surface buttons for Antigravity (desktop-only) and AGY (CLI-only), while keeping Codex split menu', async () => {
    const { ExternalOpenSplitButton } = await vi.importActual<{
      ExternalOpenSplitButton: ComponentType<{
        row: GanttRow
        onOpenNative: (r: GanttRow, mode?: string) => void
        initialOpen?: boolean
      }>
    }>('../src/renderer/src/components/ExternalOpenSplitButton')

    const desktopOnlyRow: GanttRow = {
      ...row,
      tool: 'antigravity',
      sessionMode: 'chat',
      desktopAppInstalled: true
    }
    const desktopHtml = renderToStaticMarkup(
      createElement(ExternalOpenSplitButton, {
        row: desktopOnlyRow,
        onOpenNative: vi.fn(),
        initialOpen: true
      })
    )
    expect(desktopHtml).toContain('打开桌面端')
    expect(desktopHtml).not.toContain('打开终端')
    expect(desktopHtml).not.toContain('aria-haspopup="menu"')

    const agyCliRow: GanttRow = {
      ...row,
      tool: 'agy',
      sessionMode: 'cli',
      desktopAppInstalled: false
    }
    const agyHtml = renderToStaticMarkup(
      createElement(ExternalOpenSplitButton, {
        row: agyCliRow,
        onOpenNative: vi.fn(),
        initialOpen: true
      })
    )
    expect(agyHtml).toContain('打开终端')
    expect(agyHtml).not.toContain('打开桌面端')
    expect(agyHtml).not.toContain('aria-haspopup="menu"')

    const codexCliRow: GanttRow = {
      ...row,
      tool: 'codex',
      sessionMode: 'cli',
      desktopAppInstalled: true
    }
    const codexCollapsedHtml = renderToStaticMarkup(
      createElement(ExternalOpenSplitButton, {
        row: codexCliRow,
        onOpenNative: vi.fn(),
        initialOpen: false
      })
    )
    expect(codexCollapsedHtml).toContain('打开桌面端')
    expect(codexCollapsedHtml).not.toContain('打开终端')
    expect(codexCollapsedHtml).toContain('aria-haspopup="menu"')

    const codexMenuHtml = renderToStaticMarkup(
      createElement(ExternalOpenSplitButton, {
        row: codexCliRow,
        onOpenNative: vi.fn(),
        initialOpen: true
      })
    )
    expect(codexMenuHtml).toContain('打开终端')
    expect(codexMenuHtml).toContain('打开桌面端')
    expect(codexMenuHtml).not.toContain('disabled=""')
    // Desktop client option should be marked default ahead of Terminal
    expect(codexMenuHtml.indexOf('打开桌面端')).toBeLessThan(codexMenuHtml.indexOf('打开终端'))
    expect(codexMenuHtml.indexOf('默认')).toBeLessThan(codexMenuHtml.indexOf('打开终端'))
  })

  it('routes SessionDetailDrawer follow-up strictly to the currently opened tool+session and handles same-worktree continuation without spinning forever (#40)', async () => {
    const { dispatchSessionChatFollowup } = await vi.importActual<{
      dispatchSessionChatFollowup: (input: {
        row: Pick<GanttRow, 'tool' | 'sessionId' | 'plannedBlocks' | 'automationSessionMatched'>
        text: string
        cwd?: string
        api: {
          sendSessionMessage: ReturnType<typeof vi.fn>
          attachSubtaskFollowup?: ReturnType<typeof vi.fn>
        }
      }) => Promise<{ kind: string; sessionId?: string | null; tool?: string | null }>
    }>('../src/renderer/src/components/SessionDetailDrawer')

    const plannedBlocks = [{ eventId: 'ev-1', calendarName: 'Work', startAt: 1000, endAt: 2000 }]

    // 1. Replaced/manually bound session where BoardOrchestrator marks automationSessionMatched=false -> skips attachSubtaskFollowup
    const attachSkipped = vi.fn()
    const sendDirect = vi.fn(async () => ({ ok: true }))
    const r1 = await dispatchSessionChatFollowup({
      row: { tool: 'opencode', sessionId: 'opencode-B', plannedBlocks, automationSessionMatched: false },
      text: '发给 B',
      cwd: '/tmp/repo',
      api: { attachSubtaskFollowup: attachSkipped, sendSessionMessage: sendDirect }
    })
    expect(r1).toEqual({ kind: 'streaming' })
    expect(attachSkipped).not.toHaveBeenCalled()
    expect(sendDirect).toHaveBeenCalledWith({
      tool: 'opencode',
      sessionId: 'opencode-B',
      text: '发给 B',
      cwd: '/tmp/repo'
    })

    // 2. Stale row (automationSessionMatched undefined) -> passes expectedTool & expectedSessionId; backend SESSION_MISMATCH falls back to sendSessionMessage(B)
    const attachMismatch = vi.fn(async () => ({ ok: false, code: 'SESSION_MISMATCH', error: 'mismatch' }))
    const sendDirect2 = vi.fn(async () => ({ ok: true }))
    const r2 = await dispatchSessionChatFollowup({
      row: { tool: 'opencode', sessionId: 'opencode-B', plannedBlocks },
      text: '仍然发给 B',
      api: { attachSubtaskFollowup: attachMismatch, sendSessionMessage: sendDirect2 }
    })
    expect(r2).toEqual({ kind: 'streaming' })
    expect(attachMismatch).toHaveBeenCalledWith({
      eventId: 'ev-1',
      prompt: '仍然发给 B',
      expectedTool: 'opencode',
      expectedSessionId: 'opencode-B'
    })
    expect(sendDirect2).toHaveBeenCalledWith({
      tool: 'opencode',
      sessionId: 'opencode-B',
      text: '仍然发给 B',
      cwd: undefined
    })

    // 3. Same-worktree continuation fallback -> returns explicit new_session_same_worktree outcome (no infinite spinner)
    const attachContinuation = vi.fn(async () => ({
      ok: true,
      mode: 'new_session_same_worktree',
      tool: 'codex',
      sessionId: 'codex-new-2'
    }))
    const sendDirect3 = vi.fn()
    const r3 = await dispatchSessionChatFollowup({
      row: { tool: 'codex', sessionId: 'codex-A', plannedBlocks, automationSessionMatched: true },
      text: '在同工作树继续',
      api: { attachSubtaskFollowup: attachContinuation, sendSessionMessage: sendDirect3 }
    })
    expect(r3).toEqual({
      kind: 'new_session_same_worktree',
      sessionId: 'codex-new-2',
      tool: 'codex'
    })
    expect(sendDirect3).not.toHaveBeenCalled()
  })

  it('aligns SubtaskDeliveryBar completion guard with Gantt answering state for both clean and dirty worktrees (#44)', async () => {
    const mod = await vi.importActual<{
      getSubtaskDeliveryCompletionState?: (input: {
        snapshot: {
          automation: { status: string; runState?: string | null; closedAt?: number | null }
          isRunning?: boolean
          worktree?: { dirtyFiles: number } | null
        }
        sessionRunning?: boolean
      }) => {
        isClosed: boolean
        isRunning: boolean
        canStop: boolean
        dirtyFiles: number
        completeBlockedReason: string | null
      }
      resolveDeliveryCompleteAction?: (input: {
        isRunning: boolean
        dirtyFiles: number
      }) => { kind: 'blocked'; error: string } | { kind: 'confirm_dirty' } | { kind: 'complete_clean' }
    }>('../src/renderer/src/components/SubtaskDeliveryBar')

    expect(typeof mod.getSubtaskDeliveryCompletionState).toBe('function')
    expect(typeof mod.resolveDeliveryCompleteAction).toBe('function')

    // 1. Running Turn 1 (clean worktree): blocked with Gantt-consistent message, stop remains visible
    const runningClean = mod.getSubtaskDeliveryCompletionState!({
      snapshot: {
        automation: { status: 'created', runState: 'running', closedAt: null },
        isRunning: true,
        worktree: { dirtyFiles: 0 }
      },
      sessionRunning: true
    })
    expect(runningClean).toMatchObject({
      isClosed: false,
      isRunning: true,
      canStop: true,
      dirtyFiles: 0,
      completeBlockedReason: '回答中，暂不可完成'
    })
    expect(mod.resolveDeliveryCompleteAction!({ isRunning: runningClean.isRunning, dirtyFiles: 0 })).toEqual({
      kind: 'blocked',
      error: '会话仍在运行，请等待回答结束后再操作'
    })

    // 2. Running Turn 1 (dirty worktree): MUST NOT open dirty-confirm bypass; same block reason as clean path
    const runningDirty = mod.getSubtaskDeliveryCompletionState!({
      snapshot: {
        automation: { status: 'created', runState: 'ready', closedAt: null },
        isRunning: false,
        worktree: { dirtyFiles: 3 }
      },
      sessionRunning: true
    })
    expect(runningDirty).toMatchObject({
      isClosed: false,
      isRunning: true,
      canStop: true,
      dirtyFiles: 3,
      completeBlockedReason: '回答中，暂不可完成'
    })
    expect(mod.resolveDeliveryCompleteAction!({ isRunning: runningDirty.isRunning, dirtyFiles: 3 })).toEqual({
      kind: 'blocked',
      error: '会话仍在运行，请等待回答结束后再操作'
    })

    // 3. Idle after Turn 1 finishes: clean -> complete_clean, dirty -> confirm_dirty, stop hidden
    const idleDirty = mod.getSubtaskDeliveryCompletionState!({
      snapshot: {
        automation: { status: 'created', runState: 'ready', closedAt: null },
        isRunning: false,
        worktree: { dirtyFiles: 2 }
      },
      sessionRunning: false
    })
    expect(idleDirty).toMatchObject({
      isClosed: false,
      isRunning: false,
      canStop: false,
      completeBlockedReason: null
    })
    expect(mod.resolveDeliveryCompleteAction!({ isRunning: false, dirtyFiles: 2 })).toEqual({
      kind: 'confirm_dirty'
    })
    expect(mod.resolveDeliveryCompleteAction!({ isRunning: false, dirtyFiles: 0 })).toEqual({
      kind: 'complete_clean'
    })
  })

  it('aligns tooltip, aria-describedby, aria-label, title, and click outcome for native archived vs locally completed rows (#50)', async () => {
    const { executeRowCompletionToggle, resolveRowCompletionControl } = await vi.importActual<{
      resolveRowCompletionControl: (item: GanttRow) => {
        mode: string
        completed: boolean
        canReopenLocally: boolean
        canCompleteLocally: boolean
        disabled: boolean
        actionLabel: string
        tooltipText: string
        ariaLabel: string
        blockedToastMessage: string | null
      }
      executeRowCompletionToggle: (
        item: GanttRow,
        deps: {
          setGanttCompletion: ReturnType<typeof vi.fn>
          confirmQuestioning: ReturnType<typeof vi.fn>
          updateRows: (updater: (items: GanttRow[]) => GanttRow[]) => void
          showToast: ReturnType<typeof vi.fn>
          invalidateBoard: ReturnType<typeof vi.fn>
          setPendingCompletionId: ReturnType<typeof vi.fn>
        }
      ) => Promise<{ kind: string; mode?: string; message?: string }>
    }>('../src/renderer/src/utils/gantt-completion')

    const nativeArchivedRow: GanttRow = {
      ...row,
      rowId: 'archived-row',
      taskTitle: '点击重新打开-不要靠文案判定',
      status: 'completed',
      completion: 'native'
    }
    const localCompletedRow: GanttRow = {
      ...row,
      rowId: 'local-row',
      taskTitle: '已归档-本地完成可撤销',
      status: 'completed',
      completion: 'local'
    }

    // 1. Capability resolution strictly follows source data (completion: 'native' vs 'local'), not title text
    const nativeCtrl = resolveRowCompletionControl(nativeArchivedRow)
    expect(nativeCtrl.mode).toBe('native_archived')
    expect(nativeCtrl.canReopenLocally).toBe(false)
    expect(nativeCtrl.disabled).toBe(false)
    expect(nativeCtrl.tooltipText).toBe('请在原生客户端恢复后刷新')
    expect(nativeCtrl.ariaLabel).toContain('请在原生客户端恢复后刷新')
    expect(nativeCtrl.blockedToastMessage).toBe('请在原生客户端恢复该会话后刷新')

    const localCtrl = resolveRowCompletionControl(localCompletedRow)
    expect(localCtrl.mode).toBe('local_completed')
    expect(localCtrl.canReopenLocally).toBe(true)
    expect(localCtrl.disabled).toBe(false)
    expect(localCtrl.tooltipText).toBe('点击重新打开')
    expect(localCtrl.ariaLabel).toContain('在 CalCode 重新打开')
    expect(localCtrl.blockedToastMessage).toBeNull()

    // 2. Rendered markup for native archived row: tooltip, aria-describedby, aria-label, title unified; no '点击重新打开'
    const nativeHtml = await renderTable({ ...row, status: 'completed', completion: 'native' })
    const nativeDescribedBy = nativeHtml.match(/aria-describedby="([^"]+)"/)
    expect(nativeDescribedBy).not.toBeNull()
    const nativeTooltipId = nativeDescribedBy![1]
    expect(nativeHtml).toContain(`id="${nativeTooltipId}" role="tooltip"`)
    expect(nativeHtml).toContain(`role="tooltip"`)
    expect(nativeHtml).toContain('>请在原生客户端恢复后刷新</span>')
    expect(nativeHtml).toMatch(/aria-label="请在原生客户端恢复后刷新「Draft」[^"]*"/)
    expect(nativeHtml).toMatch(/title="请在原生客户端恢复后刷新「Draft」[^"]*"/)
    expect(nativeHtml).not.toContain('点击重新打开')
    expect(nativeHtml).not.toContain('disabled=""')

    // 3. Rendered markup for locally completed row: tooltip stays '点击重新打开' and links via aria-describedby
    const localHtml = await renderTable({ ...row, status: 'completed', completion: 'local' })
    const localDescribedBy = localHtml.match(/aria-describedby="([^"]+)"/)
    expect(localDescribedBy).not.toBeNull()
    const localTooltipId = localDescribedBy![1]
    expect(localHtml).toContain(`id="${localTooltipId}" role="tooltip"`)
    expect(localHtml).toContain('>点击重新打开</span>')
    expect(localHtml).toMatch(/aria-label="在 CalCode 重新打开「Draft」[^"]*"/)
    expect(localHtml).toMatch(/title="在 CalCode 重新打开「Draft」[^"]*"/)
    expect(localHtml).not.toContain('disabled=""')

    // 4. English locale consistency for both branches
    setLanguagePreference('en')
    const nativeEnHtml = await renderTable({ ...row, status: 'completed', completion: 'native' })
    expect(nativeEnHtml).toContain('>Restore in native app, then refresh</span>')
    expect(nativeEnHtml).toContain('aria-label="Restore in native app, then refresh')
    expect(nativeEnHtml).not.toContain('Click to reopen')

    const localEnHtml = await renderTable({ ...row, status: 'completed', completion: 'local' })
    expect(localEnHtml).toContain('>Click to reopen</span>')
    expect(localEnHtml).toContain('aria-label="Reopen in CalCode')
    setLanguagePreference('zh-CN')

    // 5. Clicking / keyboard-activating native archived row: guidance toast only, no API mutation, row stays completed
    let nativeRows = [nativeArchivedRow]
    const nativeApi = vi.fn()
    const nativeToast = vi.fn()
    const nativeInvalidate = vi.fn()
    const nativePending = vi.fn()
    const nativeOutcome = await executeRowCompletionToggle(nativeArchivedRow, {
      setGanttCompletion: nativeApi,
      confirmQuestioning: vi.fn(() => true),
      updateRows: updater => { nativeRows = updater(nativeRows) },
      showToast: nativeToast,
      invalidateBoard: nativeInvalidate,
      setPendingCompletionId: nativePending
    })
    expect(nativeOutcome).toEqual({
      kind: 'blocked',
      mode: 'native_archived',
      message: '请在原生客户端恢复该会话后刷新'
    })
    expect(nativeApi).not.toHaveBeenCalled()
    expect(nativeInvalidate).not.toHaveBeenCalled()
    expect(nativePending).not.toHaveBeenCalled()
    expect(nativeToast).toHaveBeenCalledWith('请在原生客户端恢复该会话后刷新', 'info')
    expect(nativeRows[0]).toMatchObject({ completion: 'native', status: 'completed' })

    // 6. Clicking / keyboard-activating locally completed row: calls API with previous='local', rolls back state, refreshes board
    let localRows = [localCompletedRow]
    const localApi = vi.fn(async () => ({ synced: false, message: '已重新打开任务' }))
    const localToast = vi.fn()
    const localInvalidate = vi.fn()
    const localPending = vi.fn()
    const localOutcome = await executeRowCompletionToggle(localCompletedRow, {
      setGanttCompletion: localApi,
      confirmQuestioning: vi.fn(() => true),
      updateRows: updater => { localRows = updater(localRows) },
      showToast: localToast,
      invalidateBoard: localInvalidate,
      setPendingCompletionId: localPending
    })
    expect(localOutcome).toEqual({ kind: 'reopened', message: '已重新打开任务' })
    expect(localApi).toHaveBeenCalledWith({
      taskKey: localCompletedRow.taskKey,
      tool: localCompletedRow.tool,
      sessionId: localCompletedRow.sessionId,
      bindingSource: localCompletedRow.bindingSource,
      lastMessageTs: null,
      eventId: null,
      previous: 'local',
      confirmed: false
    })
    expect(localRows[0].completion).toBeUndefined()
    expect(localRows[0].status).toBe('answered')
    expect(localToast).toHaveBeenCalledWith('已重新打开任务', 'success')
    expect(localInvalidate).toHaveBeenCalledTimes(1)
    expect(localPending.mock.calls).toEqual([[localCompletedRow.rowId], [null]])

    // 7. Unlinked locally completed row rolls back to 'unlinked'
    const unlinkedLocal: GanttRow = {
      ...row,
      rowId: 'unlinked-local',
      tool: null,
      sessionId: null,
      sessionTitle: null,
      bindingSource: 'none',
      status: 'completed',
      completion: 'local'
    }
    let unlinkedRows = [unlinkedLocal]
    await executeRowCompletionToggle(unlinkedLocal, {
      setGanttCompletion: vi.fn(async () => ({ synced: false, message: '已重新打开任务' })),
      confirmQuestioning: vi.fn(() => true),
      updateRows: updater => { unlinkedRows = updater(unlinkedRows) },
      showToast: vi.fn(),
      invalidateBoard: vi.fn(),
      setPendingCompletionId: vi.fn()
    })
    expect(unlinkedRows[0].completion).toBeUndefined()
    expect(unlinkedRows[0].status).toBe('unlinked')
  })

  it('supports keyboard activation (Enter/Space) and prevents repeat/double-click toggles on CompletionButton (#50)', async () => {
    const { CompletionButton } = await vi.importActual<{
      CompletionButton: (props: {
        row: GanttRow
        pendingCompletionId: string | null
        onToggleCompletion: (item: GanttRow) => void
      }) => ReactElement<{
        'aria-label': string
        title: string
        'aria-describedby'?: string
        disabled?: boolean
        onClick: (e: { detail: number; stopPropagation: () => void }) => void
        onKeyDown: (e: { key: string; repeat: boolean; preventDefault: () => void }) => void
      }>
    }>('../src/renderer/src/components/ProjectGroupTable')

    const onToggle = vi.fn()
    const nativeItem: GanttRow = { ...row, status: 'completed', completion: 'native' }
    const localItem: GanttRow = { ...row, status: 'completed', completion: 'local' }

    // Render inside renderToStaticMarkup-free wrapper isn't possible when useId() is called directly,
    // so verify element handlers via a lightweight React render capturing props.
    const captured: Array<Record<string, unknown>> = []
    const Capture = ({ item }: { item: GanttRow }) => {
      const el = CompletionButton({ row: item, pendingCompletionId: null, onToggleCompletion: onToggle })
      captured.push(el.props as unknown as Record<string, unknown>)
      return el
    }

    renderToStaticMarkup(createElement(Capture, { item: nativeItem }))
    renderToStaticMarkup(createElement(Capture, { item: localItem }))

    const [nativeProps, localProps] = captured as Array<{
      'aria-label': string
      title: string
      'aria-describedby'?: string
      disabled?: boolean
      onClick: (e: { detail: number; stopPropagation: () => void }) => void
      onKeyDown: (e: { key: string; repeat: boolean; preventDefault: () => void }) => void
    }>

    expect(nativeProps.disabled).toBe(false)
    expect(nativeProps['aria-label']).toContain('请在原生客户端恢复后刷新')
    expect(nativeProps['aria-label']).not.toContain('点击重新打开')
    expect(nativeProps['aria-describedby']).toBeTruthy()

    expect(localProps.disabled).toBe(false)
    expect(localProps['aria-label']).toContain('在 CalCode 重新打开')
    expect(localProps['aria-describedby']).toBeTruthy()

    // Keyboard Enter/Space fires click with detail === 0
    const stopA = vi.fn()
    nativeProps.onClick({ detail: 0, stopPropagation: stopA })
    expect(stopA).toHaveBeenCalledTimes(1)
    expect(onToggle).toHaveBeenCalledWith(nativeItem)

    // Mouse single click fires click with detail === 1
    const stopB = vi.fn()
    localProps.onClick({ detail: 1, stopPropagation: stopB })
    expect(stopB).toHaveBeenCalledTimes(1)
    expect(onToggle).toHaveBeenCalledWith(localItem)

    // Double click (detail === 2) is ignored
    onToggle.mockClear()
    localProps.onClick({ detail: 2, stopPropagation: vi.fn() })
    expect(onToggle).not.toHaveBeenCalled()

    // Repeated Enter / Space keydown is prevented; single press is allowed through to native button click
    const preventRepeatEnter = vi.fn()
    localProps.onKeyDown({ key: 'Enter', repeat: true, preventDefault: preventRepeatEnter })
    expect(preventRepeatEnter).toHaveBeenCalledTimes(1)

    const preventRepeatSpace = vi.fn()
    nativeProps.onKeyDown({ key: ' ', repeat: true, preventDefault: preventRepeatSpace })
    expect(preventRepeatSpace).toHaveBeenCalledTimes(1)

    const preventSingleEnter = vi.fn()
    nativeProps.onKeyDown({ key: 'Enter', repeat: false, preventDefault: preventSingleEnter })
    expect(preventSingleEnter).not.toHaveBeenCalled()
  })

  it('strips Electron IPC invoke prefixes cleanly in formatIpcError', () => {
    expect(
      stripIpcErrorPrefix("Error invoking remote method 'task-chat:send': Error: Codex CLI 退出异常")
    ).toBe('Codex CLI 退出异常')
    expect(formatIpcError(new Error("Error invoking remote method 'foo:bar': 权限不足"))).toBe('权限不足')
    expect(formatIpcError('raw string', 'fallback message')).toBe('fallback message')
    expect(formatIpcError('raw string')).toBe('raw string')
  })
})
