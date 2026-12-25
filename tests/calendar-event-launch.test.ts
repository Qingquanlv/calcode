import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CalendarEventAutomation } from '../src/shared/types'

afterEach(() => vi.unstubAllGlobals())

type Control = ReactElement<{
  children?: ReactNode
  disabled?: boolean
  value?: unknown
  onClick?: () => void | Promise<void>
  onChange?: (value: unknown) => void
  'aria-label'?: string
}>

function controls(node: ReactNode): Control[] {
  return Children.toArray(node).flatMap(child => {
    if (!isValidElement<Control['props']>(child)) return []
    return [child, ...controls(child.props.children)]
  })
}

type Edit = (fields: Control[], picker: Control) => void
const codex = { agentTool: 'codex', agentModel: null, agentEffort: null }
const clearAgent: Edit = (_, picker) =>
  picker.props.onChange!({ agentTool: null, agentModel: null, agentEffort: null })
const clearNotes: Edit = fields =>
  fields.find(el => el.type === 'textarea')!.props.onChange!({ target: { value: '' } })

function button(fields: Control[], text: string) {
  return fields.find(el => el.type === 'button' &&
    controls(el.props.children).some(child => child.props.children === text))!
}

async function renderEditor(edits: Edit[] = [], automation: Partial<CalendarEventAutomation> = {}) {
  const { CalendarEventModal, requestCalendarSessionStart } = await vi.importActual<{
    CalendarEventModal: (props: Record<string, unknown>) => ReactNode
    requestCalendarSessionStart: (automation: CalendarEventAutomation, title: string, project: string) => unknown
  }>('../src/renderer/src/components/CalendarEventModal')
  const { AgentLauncherPicker } = await vi.importActual<{
    AgentLauncherPicker: Control['type']
  }>('../src/renderer/src/components/AgentLauncherPicker')
  const project = { id: 'demo', name: 'Demo', rootPath: '/tmp/demo', isGitRepo: true }
  const confirm = vi.fn(() => true)
  const triggerCalendarAutomationNow = vi.fn(async () => ({ ok: true }))
  vi.stubGlobal('window', { confirm, api: { triggerCalendarAutomationNow } })
  const onTriggerAutomationNow = vi.fn(requestCalendarSessionStart)
  let start!: Control
  let step = 0
  function Capture() {
    const editor = CalendarEventModal({
      isOpen: true, mode: 'edit',
      initialEvent: { eventId: 'event', title: 'Check calendar', notes: 'Saved notes' },
      initialAutomation: {
        eventId: 'event', ...codex, status: 'pending', autoCreateSession: false,
        projectId: project.id, projectName: 'Old name', createWorktree: false, ...automation
      },
      calendars: [], projects: [project], tags: [{ id: 'task', name: 'Demo task', projectId: project.id, projectName: project.name, createdAt: 0, updatedAt: 0 }],
      agentLaunchOptions: [{ tool: 'codex', label: 'Codex', models: [] }],
      onTriggerAutomationNow
    })
    const fields = controls(editor)
    const picker = fields.find(el => el.type === AgentLauncherPicker)!
    // Each edit schedules another render of the same form with its updated state.
    const edit = edits[step++]
    if (edit) edit(fields, picker)
    else start = button(fields, automation.status === 'interrupted' ? '核查后重试' :
      automation.status === 'failed' ? '重试启动' : '立即启动')
    return editor
  }
  const html = renderToStaticMarkup(createElement(Capture))
  return { html, start, onTriggerAutomationNow, confirm, triggerCalendarAutomationNow }
}

describe('calendar editor manual launch (#20)', () => {
  it('blocks the saved Codex launch after clearing the agent without saving', async () => {
    const { html, start, onTriggerAutomationNow } = await renderEditor([clearAgent])
    expect(html).toContain('无（不关联智能体）')
    expect(html).not.toContain('已关联智能体（未开启定时触发）')
    expect(html).toContain('已清空智能体，保存后解除关联。')
    expect(start.props.disabled).toBe(true)
    await start.props.onClick!()
    expect(onTriggerAutomationNow).not.toHaveBeenCalled()
  })

  it.each<[string, Edit[]]>([
    ['project', [
      fields => button(fields, 'Demo').props.onClick!(),
      fields => button(fields, '无（不关联项目）').props.onClick!()
    ]],
    ['agent', [(_, picker) => picker.props.onChange!({ ...codex, agentTool: 'claude-code' })]],
    ['model', [(_, picker) => picker.props.onChange!({ ...codex, agentModel: 'other' })]],
    ['effort', [(_, picker) => picker.props.onChange!({ ...codex, agentEffort: 'high' })]],
    ['title', [fields =>
      fields.find(el => el.props['aria-label'] === '日程标题')!.props.onChange!({ target: { value: 'Changed' } })
    ]],
    ['notes', [clearNotes]],
    ['parent task', [
      fields => fields.find(el => el.props['aria-label'] === '选择标签')!.props.onClick!(),
      fields => button(fields, 'Demo task').props.onClick!()
    ]]
  ])('requires saving changes to the %s before launching', async (_, edits) => {
    const { html, start, onTriggerAutomationNow } = await renderEditor(edits)
    expect(start.props.disabled).toBe(true)
    expect(html).toContain('请先保存日程')
    await start.props.onClick!()
    expect(onTriggerAutomationNow).not.toHaveBeenCalled()
  })

  it('detects clearing a text-only project even though the project ID stays null', async () => {
    const { start } = await renderEditor([
      fields => button(fields, 'Old name').props.onClick!(),
      fields => button(fields, '无（不关联项目）').props.onClick!()
    ], { projectId: null })
    expect(start.props.disabled).toBe(true)
  })

  it('requires saving a changed worktree base branch', async () => {
    const { start } = await renderEditor([fields =>
      fields.find(el => el.type === 'select' && el.props.value === 'main')!
        .props.onChange!({ target: { value: 'develop' } })
    ], { createWorktree: true, baseBranch: 'main' })
    expect(start.props.disabled).toBe(true)
  })

  it.each([
    ['interrupted', '中断待核查'],
    ['failed', '创建失败'],
    ['queued', '排队中，等待自动启动']
  ] as const)('keeps the %s status visible alongside the save reminder', async (status, message) => {
    const { html, start, onTriggerAutomationNow } = await renderEditor([clearNotes], { status })
    expect(html).toContain(message)
    expect(html).toContain('请先保存日程')
    expect(start.props.disabled).toBe(true)
    await start.props.onClick!()
    expect(onTriggerAutomationNow).not.toHaveBeenCalled()
  })

  it('allows manual start again after restoring the saved selection with scheduling off', async () => {
    const { start, triggerCalendarAutomationNow } = await renderEditor([
      clearAgent, (_, picker) => picker.props.onChange!({ ...codex, agentEffort: 'default' })
    ])
    expect(start.props.disabled).toBe(false)
    await start.props.onClick!()
    expect(triggerCalendarAutomationNow).toHaveBeenCalledExactlyOnceWith('event')
  })

  it('shows the project and agent before launch and sends no request on cancel', async () => {
    const { start, confirm, triggerCalendarAutomationNow } = await renderEditor()
    confirm.mockReturnValue(false)
    await start.props.onClick!()
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Demo'))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('/tmp/demo'))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Codex'))
    expect(triggerCalendarAutomationNow).not.toHaveBeenCalled()
  })

  it('identifies an event without a linked project before starting', async () => {
    const { start, confirm } = await renderEditor([], { projectId: null, projectName: null })
    await start.props.onClick!()
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('未关联项目'))
  })

  it('keeps the interrupted-session warning and target in one confirmation', async () => {
    const { start, confirm, triggerCalendarAutomationNow } = await renderEditor([], { status: 'interrupted' })
    await start.props.onClick!()
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('请先检查已有会话和工作目录'))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Demo'))
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('Codex'))
    expect(triggerCalendarAutomationNow).toHaveBeenCalledExactlyOnceWith('event', true)
  })

  it('auto-fills the project from the selected parent task when no project is selected yet', async () => {
    const { html } = await renderEditor([
      fields => fields.find(el => el.props['aria-label'] === '选择标签')!.props.onClick!(),
      fields => button(fields, 'Demo task').props.onClick!()
    ], { projectId: null, projectName: null })
    expect(html).toContain('Demo')
    expect(html).not.toContain('选择所属项目（可选）')
  })

  it('renders deleted prerequisite chip even when automation row persists, and marks manually completed prerequisites done', async () => {
    const { CalendarEventModal } = await vi.importActual<{
      CalendarEventModal: (props: Record<string, unknown>) => ReactNode
    }>('../src/renderer/src/components/CalendarEventModal')
    vi.stubGlobal('window', { confirm: vi.fn(() => true), api: {} })
    const html = renderToStaticMarkup(
      createElement(CalendarEventModal, {
        isOpen: true,
        mode: 'edit',
        initialEvent: { eventId: 'child', title: 'Child task', notes: '' },
        initialAutomation: {
          eventId: 'child',
          ...codex,
          status: 'pending',
          autoCreateSession: true,
          dependsOnEventIds: ['ev-deleted-with-auto', 'ev-manual-done'],
          projectId: null,
          projectName: null,
          createWorktree: false
        },
        calendars: [],
        projects: [],
        tags: [],
        allEvents: [
          {
            eventId: 'ev-manual-done',
            baseEventId: 'ev-manual-done',
            occurrenceAt: 1000,
            isRecurring: false,
            title: 'Manual Design Done',
            startAt: 1000,
            endAt: 2000,
            calendarName: 'Work',
            calendarType: 'local',
            isReadOnly: false,
            allDay: false,
            projectName: null,
            notes: ''
          }
        ],
        automationsByEventId: {
          'ev-deleted-with-auto': {
            eventId: 'ev-deleted-with-auto',
            ...codex,
            status: 'pending',
            runState: 'queued',
            autoCreateSession: true,
            projectId: null,
            projectName: null,
            projectPath: null,
            createWorktree: false,
            baseBranch: null,
            updatedAt: 0
          }
        },
        completedManualEventIds: ['ev-manual-done'],
        agentLaunchOptions: [{ tool: 'codex', label: 'Codex', models: [] }]
      })
    )
    expect(html).toContain('已删除：ev-deleted-with-auto')
    expect(html).toContain('data-prerequisite-chip="ev-manual-done"')
    expect(html).toMatch(/data-prerequisite-chip="ev-manual-done"[^>]*bg-\[#F0FDF4\]/)
  })

  it('omits post-run deliveryMode picker from CalendarEventModal and defaults manual tasks to local_only while preserving saved flow deliveryMode', async () => {
    const { CalendarEventModal } = await vi.importActual<{
      CalendarEventModal: (props: Record<string, unknown>) => ReactNode
    }>('../src/renderer/src/components/CalendarEventModal')
    vi.stubGlobal('window', { confirm: vi.fn(() => true), api: {} })

    const projectWithPr = {
      id: 'proj-pr',
      name: 'CalCode',
      rootPath: '/tmp/calcode',
      isGitRepo: true,
      deliveryMode: 'create_pr'
    }

    const manualHtml = renderToStaticMarkup(
      createElement(CalendarEventModal, {
        isOpen: true,
        mode: 'edit',
        initialEvent: { eventId: 'ev-new', title: '开源评估', notes: '' },
        initialAutomation: {
          eventId: 'ev-new',
          ...codex,
          status: 'pending',
          autoCreateSession: true,
          projectId: projectWithPr.id,
          projectName: projectWithPr.name,
          createWorktree: false
        },
        calendars: [],
        projects: [projectWithPr],
        tags: [],
        agentLaunchOptions: [{ tool: 'codex', label: 'Codex', models: [] }]
      })
    )
    // Post-run git delivery picker must not be rendered in CalendarEventModal
    expect(manualHtml).not.toContain('执行后补充动作')
    expect(manualHtml).not.toContain('自动推送并创建 PR/MR')
    expect(manualHtml).not.toContain('自动 Commit &amp; Push')
    // Worktree option stays available and is NOT locked by project.deliveryMode
    expect(manualHtml).toContain('新增 Worktree')
    expect(manualHtml).not.toContain('已由执行后补充动作锁定')

    const explicitPushHtml = renderToStaticMarkup(
      createElement(CalendarEventModal, {
        isOpen: true,
        mode: 'edit',
        initialEvent: { eventId: 'ev-push', title: 'Explicit Push', notes: '' },
        initialAutomation: {
          eventId: 'ev-push',
          ...codex,
          status: 'pending',
          autoCreateSession: true,
          projectId: projectWithPr.id,
          projectName: projectWithPr.name,
          createWorktree: true,
          deliveryMode: 'push'
        },
        calendars: [],
        projects: [projectWithPr],
        tags: [],
        agentLaunchOptions: [{ tool: 'codex', label: 'Codex', models: [] }]
      })
    )
    expect(explicitPushHtml).not.toContain('>执行后补充动作<')
    expect(explicitPushHtml).not.toContain('自动 Commit &amp; Push')
    expect(explicitPushHtml).not.toContain('自动推送并创建 PR/MR')
    expect(explicitPushHtml).toContain('已由执行后补充动作锁定')
  })

  it('disables native spellcheck on notes textarea and avoids full-screen backdrop-blur to prevent editing lag', async () => {
    const { CalendarEventModal } = await vi.importActual<{
      CalendarEventModal: (props: Record<string, unknown>) => ReactNode
    }>('../src/renderer/src/components/CalendarEventModal')

    let notesSpellCheck: unknown
    function Inspect() {
      const editor = CalendarEventModal({
        isOpen: true,
        mode: 'edit',
        initialEvent: { eventId: 'ev-notes', title: 'Long Notes', notes: '长备注测试内容'.repeat(200) },
        initialAutomation: null,
        calendars: [],
        projects: [],
        tags: [],
        agentLaunchOptions: []
      })
      const textarea = controls(editor).find(el => el.type === 'textarea') as
        | ReactElement<{ spellCheck?: boolean }>
        | undefined
      notesSpellCheck = textarea?.props.spellCheck
      return editor
    }
    const html = renderToStaticMarkup(createElement(Inspect))
    expect(notesSpellCheck).toBe(false)
    expect(html).not.toContain('backdrop-blur')
  })
})
