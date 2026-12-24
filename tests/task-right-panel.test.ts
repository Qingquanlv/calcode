import { Children, createElement, isValidElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'

const { App } = await vi.importActual<{ App: () => ReactNode }>('../src/renderer/src/App')
const { TaskRightPanel } = await vi.importActual<{
  TaskRightPanel: { type: (props: Record<string, unknown>) => ReactNode }
}>('../src/renderer/src/components/TaskRightPanel')

beforeEach(() => {
  vi.stubGlobal('window', { innerWidth: 1440 })
  vi.stubGlobal('localStorage', { getItem: () => null })
})

afterEach(() => {
  vi.unstubAllGlobals()
  setLanguagePreference('system')
})

type Control = {
  children?: ReactNode
  'aria-expanded'?: boolean
  'data-task-tab'?: string
  'data-tab-context-menu'?: string
  role?: string
  onClick?: () => void
  onDoubleClick?: () => void
  onContextMenu?: (e: { preventDefault: () => void; clientX: number; clientY: number }) => void
}

function findControl(node: ReactNode, matches: (props: Control) => boolean): Control | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<Control>(child)) continue
    if (matches(child.props)) return child.props
    const control = findControl(child.props.children, matches)
    if (control) return control
  }
}

function renderApp(clicks = 0) {
  function Capture() {
    const app = App()
    if (clicks-- > 0) findControl(app, props => props['aria-expanded'] !== undefined)!.onClick!()
    return app
  }
  return renderToStaticMarkup(createElement(Capture))
}

describe('right session panel', () => {
  it('opens the main session when the app starts', () => {
    const html = renderApp()
    expect(html).toMatch(/<button[^>]*aria-expanded="true"[^>]*title="收起右侧助手栏"/)
    expect(html).toMatch(/<section[^>]*data-assistant[^>]*display:flex/)
    expect(html).toContain('主会话')
  })

  it('keeps the session mounted while collapsed and reopens it with the text button', () => {
    const closed = renderApp(1)
    expect(closed).toMatch(/<section[^>]*data-assistant[^>]*display:none/)
    expect(closed).toMatch(/<button[^>]*aria-expanded="false"[^>]*>打开会话<\/button>/)
    expect(renderApp(2)).toMatch(/<section[^>]*data-assistant[^>]*display:flex/)

    setLanguagePreference('en')
    expect(renderApp(1)).toContain('>Open session</button>')
  })

  it.each([
    [1024, 256],
    [1280, 320],
    [1440, 360],
    [1920, 480]
  ])('uses a quarter of a %i px viewport by default', (innerWidth, expectedWidth) => {
    vi.stubGlobal('window', { innerWidth })
    const html = renderApp()
    const panel = html.match(/<section[^>]*data-assistant[^>]*>/)?.[0]
    expect(panel).toContain(`width:${expectedWidth}px`)
    expect(html).toContain(`aria-valuenow="${expectedWidth}"`)
  })

  it('honors a saved width until a double-click restores responsive sizing', () => {
    const storage = new Map([['calcode.task-right-panel-width', '444']])
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key)
    })
    expect(renderApp()).toContain('aria-valuenow="444"')

    let reset = false
    function ResetPanel() {
      const panel = TaskRightPanel.type({
        visible: true, activeTabId: 'main', rows: [], openTaskTabs: [], triageItems: []
      })
      if (!reset) {
        reset = true
        findControl(panel, props => props.role === 'separator')!.onDoubleClick!()
      }
      return panel
    }
    expect(renderToStaticMarkup(createElement(ResetPanel))).toContain('aria-valuenow="360"')
    vi.stubGlobal('window', { innerWidth: 1920 })
    expect(renderApp()).toContain('aria-valuenow="480"')
  })

  it.each(['zh-CN', 'en'] as const)('keeps session actions named and cross-day times unambiguous at the minimum width in %s', language => {
    setLanguagePreference(language)
    vi.stubGlobal('window', { innerWidth: 1024 })
    const en = language === 'en'
    const time = (day: number, hour: number) => new Date(2026, 11, day, hour, 30).getTime()
    const task = {
      rowId: 'review', taskTitle: 'Review', tool: 'codex', sessionId: 'local', status: 'answered', turns: [],
      plannedBlocks: [
        { eventId: 'same-day', calendarName: 'Work', startAt: time(24, 12), endAt: time(24, 13) },
        { eventId: 'overnight', calendarName: 'Work', startAt: time(24, 23), endAt: time(25, 1) }
      ]
    }
    const html = renderToStaticMarkup(createElement(TaskRightPanel.type, {
      rows: [task], openTaskTabs: [task], triageItems: [], activeTabId: task.rowId, visible: true
    }))
    expect(html).toContain(en ? '>Chat<' : '>对话<')
    expect(html).toContain(en ? 'aria-label="Chat (0)"' : 'aria-label="对话记录（0 轮）"')
    expect(html).toContain(en ? 'aria-label="Choose open method"' : 'aria-label="选择打开方式"')
    expect(html).toContain(en ? 'aria-label="More link actions"' : 'aria-label="更多绑定操作"')
    expect(html).toContain(en ? 'title="+ Link"' : 'title="+ 绑定会话"')
    expect(html).toContain(en ? 'placeholder="Continue this task session"' : 'placeholder="继续当前任务会话"')
    expect(html).toContain('Shift+Enter')
    expect(html).toContain('12/24 12:30')
    expect(html).toContain('>13:30<')
    expect(html).toContain('12/25 01:30')
  })

  it('opens a context menu on tab right-click to copy the full title and omits duplicate title lines in SessionDetailDrawer', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const onToast = vi.fn()
    const tabRow = {
      rowId: 'row-copy-1',
      projectName: 'calcode',
      taskTitle: 'calcode 开源评估：完整标题文本',
      sessionTitle: '[calcode] calcode 开源评估：会话副标题',
      tool: 'agy',
      sessionId: 'sess-copy-1',
      sessionMode: 'cli',
      status: 'answered',
      bindingSource: 'manual',
      turns: [],
      plannedBlocks: []
    }

    const preventDefault = vi.fn()
    let openedMenu = false
    let copyMenuItem: Control | undefined
    function InspectTabs() {
      const panel = TaskRightPanel.type({
        visible: true,
        activeTabId: tabRow.rowId,
        rows: [tabRow],
        openTaskTabs: [tabRow],
        triageItems: [],
        onToast
      })
      if (!openedMenu) {
        openedMenu = true
        const tab = findControl(panel, props => props['data-task-tab'] === tabRow.rowId)
        tab?.onContextMenu?.({ preventDefault, clientX: 240, clientY: 60 })
      } else {
        copyMenuItem = findControl(panel, props => props.role === 'menuitem')
      }
      return panel
    }

    const html = renderToStaticMarkup(createElement(InspectTabs))
    expect(html).toContain('data-detail-header-bar')
    expect(html).toContain('overflow-x-auto')
    expect(html).toContain('对话记录')
    expect(html).toContain('AI 总结')
    expect(html).toContain('+ 绑定会话')
    expect(html).toContain('aria-label="更多绑定操作"')
    expect(html).toContain('data-tab-context-menu')
    expect(html).toContain('复制标题文本')
    expect(html).not.toContain('data-task-source=')
    expect(html).not.toContain('data-detail-tag-badge')
    expect(html).not.toContain('会话标题：')
    expect(html).not.toContain('<h2')
    expect(html).not.toContain('复制命令')
    expect(html).not.toContain('agy --resume')

    expect(preventDefault).toHaveBeenCalledTimes(1)
    copyMenuItem?.onClick?.()
    await Promise.resolve()

    expect(writeText).toHaveBeenCalledWith(tabRow.taskTitle)
    expect(onToast).toHaveBeenCalledWith('已复制标题', 'success')

    const { SessionBindingSplitButton } = await vi.importActual<{
      SessionBindingSplitButton: React.ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/SessionDetailDrawer')
    const menuHtml = renderToStaticMarkup(createElement(SessionBindingSplitButton, {
      needsRebind: false,
      unbinding: false,
      onAddBind: vi.fn(),
      onReplaceBind: vi.fn(),
      onUnbind: vi.fn(),
      initialOpen: true
    }))
    expect(menuHtml).toContain('更换会话')
    expect(menuHtml).toContain('解绑')
  })
})
