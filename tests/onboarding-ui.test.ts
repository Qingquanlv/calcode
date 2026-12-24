// @vitest-environment happy-dom
import { act, createElement, StrictMode, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { Window, HTMLDivElement, HTMLInputElement } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentDefaults } from '../src/shared/agents'
import { initializeLanguage } from '../src/shared/i18n'
import type { AppSection, CalendarEventItem, LocalCalendarCache } from '../src/shared/types'
import { useSettingsStore } from '../src/renderer/src/stores/settings-store'
import { useCalendarStore } from '../src/renderer/src/stores/calendar-store'

declare const window: Window & { api?: Record<string, unknown> }
const { document } = window

describe('onboarding in the workspace', () => {
  let root: Root
  let mount: HTMLDivElement
  const enabledAgents = agentDefaults(false)
  const saveSettings = vi.fn(async () => ({ enabledAgents }))
  const guideState = vi.fn(async (action: string) => action === 'claim')
  const getSettings = vi.fn(async () => ({ enabledAgents }))
  const scanAgents = vi.fn(async () => [
    { tool: 'codex', login: 'signed-in', enabled: false },
    { tool: 'claude-code', login: 'signed-out', enabled: false },
    { tool: 'opencode', login: 'unknown', enabled: false }
  ])
  const getCalendarCache = vi.fn<() => Promise<LocalCalendarCache>>()
  const jumpToGantt = vi.fn()
  const toast = vi.fn()

  interface Tour {
    chat: { browse: () => void; dismiss: () => void; onCreated: (ids: string[]) => void } | null
    element: ReturnType<typeof createElement> | null
    restart: () => void
  }
  let guide: Tour
  let useWorkspaceGuide: (options: {
    section: AppSection
    select: (section: AppSection) => void
    mainChatVisible: boolean
    blocked: boolean
    jumpToGantt: (target?: CalendarEventItem) => void
    newProject: () => void
    toast: () => void
  }) => Tour
  function Harness() {
    const [section, select] = useState<AppSection>('tasks')
    guide = useWorkspaceGuide({
      section, mainChatVisible: true, blocked: false, select,
      jumpToGantt: ev => { jumpToGantt(ev); select('tasks') },
      newProject: vi.fn(), toast
    })
    return guide.element
  }

  async function boot() {
    const module = await vi.importActual<{ useWorkspaceGuide: typeof useWorkspaceGuide }>(
      '../src/renderer/src/components/useWorkspaceGuide'
    )
    useWorkspaceGuide = module.useWorkspaceGuide
    await act(async () => root.render(createElement(StrictMode, null, createElement(Harness))))
  }

  async function click(label: string) {
    const button = Array.from(document.querySelectorAll('button')).find(el =>
      el.textContent.trim() === label || el.getAttribute('aria-label') === label)
    if (!button) throw new Error(`Button missing: ${label}`)
    await act(async () => { button.click() })
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.clearAllMocks()
    initializeLanguage('zh-CN', 'zh-CN')
    mount = document.createElement('div')
    document.body.appendChild(mount)
    root = createRoot(mount as unknown as Element)
    window.api = { guideState, scanAgents, getSettings, saveSettings, getCalendarCache }
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    mount.remove()
    useSettingsStore.getState().resetForTest()
    useCalendarStore.getState().resetForTest()
    delete window.api
    vi.unstubAllGlobals()
  })

  it('asks once under Strict Mode and saves only opted-in sources after the user clicks', async () => {
    await boot()
    expect(guideState.mock.calls).toEqual([['claim']])
    expect(scanAgents).toHaveBeenCalledTimes(1)
    const boxes = document.querySelectorAll('input[type=checkbox]')
    expect(Array.from(boxes, box => (box as HTMLInputElement).checked)).toEqual([true, false, false])
    expect(saveSettings).not.toHaveBeenCalled()
    await click('关联所选 (1)')
    expect(saveSettings).toHaveBeenCalledWith({
      enabledAgents: { ...enabledAgents, codex: true }, activeLlmProviderId: 'agent:codex', activeLlmModel: ''
    })
    expect(guide.chat).toBeTruthy()
    expect(useCalendarStore.getState().calendarPullDecision).toBe('skipped')
  })

  it('offers a newly signed-in agent after rescan while respecting a manual deselection', async () => {
    await boot()
    const first = document.querySelector('input[type=checkbox]') as HTMLInputElement
    await act(async () => { first.click() })
    scanAgents.mockResolvedValueOnce([
      { tool: 'codex', login: 'signed-in', enabled: false },
      { tool: 'claude-code', login: 'signed-in', enabled: false }
    ])
    await click('重新扫描')
    const boxes = document.querySelectorAll('input[type=checkbox]')
    expect(Array.from(boxes, box => (box as HTMLInputElement).checked)).toEqual([false, true])
    await click('关联所选 (1)')
    expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ activeLlmProviderId: 'agent:claude-code' }))
  })

  it('lets a user without a CLI or provider browse, go back, then dismiss without a settings write', async () => {
    scanAgents.mockResolvedValueOnce([])
    await boot()
    await click('先看看')
    await act(async () => guide.chat?.browse())
    expect(jumpToGantt).toHaveBeenCalledWith(undefined)
    await click('上一步')
    await act(async () => guide.chat?.dismiss())
    expect(guideState).toHaveBeenLastCalledWith('skipped')
    expect(guide.chat).toBeNull()
    expect(saveSettings).not.toHaveBeenCalled()
  })

  it('clears the highlighted target and floating card when the close button is clicked', async () => {
    await boot()
    await click('暂不关联')
    const board = document.createElement('main')
    board.setAttribute('data-guide-board', '')
    mount.appendChild(board)
    await act(async () => guide.chat?.browse())
    expect(board.hasAttribute('data-guide-focus')).toBe(true)
    await click('关闭引导')
    expect(document.querySelector('.workspace-tip')).toBeNull()
    expect(board.hasAttribute('data-guide-focus')).toBe(false)
    expect(guideState).toHaveBeenLastCalledWith('skipped')
  })

  it('dismisses on Escape even when inactive menu layers are mounted', async () => {
    await boot()
    await click('暂不关联')
    await act(async () => guide.chat?.browse())
    const closed = document.createElement('div')
    closed.setAttribute('role', 'menu')
    closed.hidden = true
    closed.style.display = 'none'
    mount.appendChild(closed)
    await act(async () => { window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })) })
    expect(guideState).toHaveBeenLastCalledWith('skipped')
    expect(document.querySelector('.workspace-tip')).toBeNull()
  })

  it('leaves the current page alone when a send finishes after skipping', async () => {
    await boot()
    await click('暂不关联')
    let reply!: (data: LocalCalendarCache) => void
    getCalendarCache.mockImplementationOnce(() => new Promise(resolve => { reply = resolve }))
    const chat = guide.chat!
    await act(async () => { chat.onCreated(['new']); chat.browse() })
    await act(async () => {
      reply({ events: [], pendingOps: [{
        kind: 'create', tempId: 'new', input: { title: 'Late', startAt: 1000, endAt: 2000 }
      }], calendars: [], defaultCalendarName: '', updatedAt: 2 })
    })
    expect(document.body.textContent).toContain('2 / 4')
    expect(guide.chat).toBeNull()
    await click('查看执行看板')
    await click('下一步')
    await click('知道了')
    expect(guideState).toHaveBeenLastCalledWith('completed')
    expect(document.querySelector('.workspace-tip')).toBeNull()
  })

  it('keeps an existing profile quiet until replay, with a recoverable scan failure', async () => {
    guideState.mockResolvedValueOnce(false)
    scanAgents.mockRejectedValueOnce(new Error('probe failed'))
    await boot()
    expect(scanAgents).not.toHaveBeenCalled()
    expect(guide.element).toBeNull()
    await act(async () => guide.restart())
    expect(document.querySelector('[role=alert]')).toBeTruthy()
    await click('重新扫描')
    expect(document.querySelectorAll('input[type=checkbox]')).toHaveLength(3)
    await click('跳过新手引导')
    expect(saveSettings).not.toHaveBeenCalled()
  })
})
