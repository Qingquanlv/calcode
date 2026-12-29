// @vitest-environment happy-dom
import type { Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import { CHAT_SKILLS, displaySlash } from '../src/shared/chat-commands'
import { setLanguagePreference } from '../src/shared/i18n'
import { getPlan, confirmPlan } from '../src/main/services/tag-plan'
import { workSnapshot } from '../src/main/services/workbench'
import { now, step, useFixture } from './orchestration-fixture'

// Keep actual TagChat, its checkboxes, action handlers and the main-process plan services.
// Replace unrelated panels, OS-facing children and the Electron transport.
declare const window: Window
const { document } = window
vi.mock('../src/renderer/src/components/TaskChatPanel', () => ({
  TaskChatPanel: ({ draftInjection }: { draftInjection?: { text: string } }) =>
    createElement('output', {}, draftInjection?.text ?? '')
}))
vi.mock('../src/renderer/src/components/TagSharedDirStrip', () => ({ TagSharedDirStrip: () => null }))
vi.mock('../src/renderer/src/components/ChatStateBadge', () => ({ ChatStateBadge: () => null }))
vi.mock('../src/renderer/src/components/Workbench', () => ({
  shortDate: () => '12/29', clockTime: () => '10:00'
}))
const { TagChat } = await vi.importActual<{ TagChat: ComponentType<Record<string, unknown>> }>(
  '../src/renderer/src/components/TagChat'
)

const { MobileChatView } = await vi.importActual<{ MobileChatView: ComponentType<Record<string, unknown>> }>(
  '../src/renderer/src/components/mobile/MobileChatView'
)

describe('Desktop and mobile tag review actions', () => {
  const f = useFixture()
  let root: Root
  const toast = vi.fn()
  const onCalendarMutated = vi.fn()
  const click = async (label: string) => {
    const button = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === label)
    if (!button) throw new Error('Missing button ' + label)
    await act(async () => { button.click() })
  }
  const boxes = () => Array.from(document.querySelectorAll('input')).filter(i => i.type === 'checkbox')
  const checks = () => boxes().map(i => i.checked)

  beforeEach(() => {
    toast.mockClear()
    onCalendarMutated.mockClear()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    root = createRoot(document.body.appendChild(document.createElement('div')))
  })
  afterEach(() => {
    act(() => root.unmount())
    document.body.replaceChildren()
    Reflect.deleteProperty(window, 'api')
    vi.unstubAllGlobals()
  })

  it('lists only this goal’s exact budget scope and submits its reviewed key, never a manual start', async () => {
    await f.delegate()
    const [tag] = f.db.listTags()
    const approveDailyBudgetOnce = vi.fn(async () => true)
    Object.assign(window, { api: {
      getTaskChatHistory: async () => [], getTagPlan: async () => null, approveDailyBudgetOnce
    } })
    const dailyBudgetReviews = [
      { tagId: 'different', key: 'other', titles: ['Unrelated'], reason: 'Other reason' },
      { tagId: tag.id, key: 'shown', titles: ['Implement', 'Review'], reason: 'Daily limit reached' }
    ]
    const work = { snapshot: { profiles: {}, dailyBudgetReviews }, index: { byTag: new Map() }, toast, save: vi.fn() }
    await act(async () => root.render(createElement(TagChat, { tag, work, visible: true, onCalendarMutated })))
    expect(document.body.textContent).toContain('Daily limit reached')
    expect(document.body.textContent).toContain('Implement')
    expect(document.body.textContent).toContain('Review')
    expect(document.body.textContent).not.toContain('Unrelated')
    expect(approveDailyBudgetOnce).not.toHaveBeenCalled()
    await click('仅放行这 2 项一次')
    expect(approveDailyBudgetOnce).toHaveBeenCalledWith({ tagId: tag.id, key: 'shown' })
    expect(onCalendarMutated).toHaveBeenCalledTimes(1)
  })

  async function mount(mobile = false) {
    const res = await f.delegate({ autoLaunch: false, handoffMode: 'step_review',
      steps: [step, { ...step, title: 'Optional follow-up' }] })
    expect(res.ok).toBe(true)
    const [tag] = f.db.listTags()
    const confirm = vi.fn(async (input: Parameters<typeof confirmPlan>[1]) =>
      confirmPlan(f.db, input, 'Work', now, 'main'))
    const getTagPlan = vi.fn(async (id: string) => getPlan(f.db, id))
    let changed!: (thread?: string) => void
    Object.assign(window, { api: {
      getTaskChatHistory: async () => [],
      onTaskChatUpdated: (callback: typeof changed) => { changed = callback; return () => {} },
      getTagPlan,
      confirmTagPlan: confirm,
      previewCloseTagGoal: async () => f.work.previewCloseTagGoal(tag.id),
      closeTagGoal: async () => f.work.closeTagGoal({ tagId: tag.id, cleanCleanWorktrees: false })
    } })
    const work = { snapshot: { profiles: {} }, index: { byTag: new Map() }, toast, save: vi.fn() }
    await act(async () => root.render(mobile ? createElement(MobileChatView, {
      tags: [tag], activeTagId: tag.id, rows: [], triageItems: [], attachedEvents: [], attachedRows: [],
      nowMs: now, windowStart: now, windowEnd: now + 60_000, onCalendarMutated, onBoardChanged: vi.fn(), onToast: toast
    }) : createElement(TagChat, { tag, work, visible: true, onCalendarMutated })))
    expect(checks()).toEqual([true, true])
    return { confirm, tag, getTagPlan, changed }
  }

  it('refreshes a visible draft only for its own tag and keeps the selection on the same revision', async () => {
    const { tag, getTagPlan, changed } = await mount()
    await act(async () => { boxes()[1].click() })
    getTagPlan.mockClear()
    await act(async () => changed('tag:other'))
    expect(getTagPlan).not.toHaveBeenCalled()
    await act(async () => changed(`tag:${tag.id}`))
    expect(getTagPlan).toHaveBeenCalledExactlyOnceWith(tag.id)
    expect(checks()).toEqual([true, false])
    getTagPlan.mockResolvedValueOnce(null)
    await act(async () => changed(`tag:${tag.id}`))
    expect(checks()).toEqual([])
  })

  it('selecting a single step then scheduling in the desktop panel persists just one passive task', async () => {
    const { confirm } = await mount()
    await act(async () => { boxes()[1].click() })
    expect(checks()).toEqual([true, false])
    await click('仅排入日历')
    expect(confirm.mock.calls[0][0]).toMatchObject({ action: 'schedule', selectedStepIndices: [0] })
    expect(f.db.getEffectiveCalendarEvents().map(e => e.title)).toEqual([step.title])
    expect(f.db.listCalendarAutomations()[0].autoCreateSession).toBe(false)
    expect(onCalendarMutated).toHaveBeenCalledTimes(1)
  })

  it('retrying after a failed confirmation must preserve unchecked steps on the same revision', async () => {
    const { confirm } = await mount()
    await act(async () => { boxes()[1].click() })
    expect(checks()).toEqual([true, false])
    confirm.mockRejectedValueOnce(new Error('synthetic failure'))
    await click('仅排入日历')
    expect(f.db.getEffectiveCalendarEvents()).toHaveLength(0)
    await click('仅排入日历')
    expect(confirm.mock.calls.map(c => c[0].selectedStepIndices)).toEqual([[0], [0]])
  })

  it('refreshes an open close check after final acceptance, ignores stale replies and reflects closure', async () => {
    await f.delegate()
    const [tag] = f.db.listTags()
    const [task] = f.db.listCalendarAutomations()
    const preview = vi.fn(() => f.work.previewCloseTagGoal(tag.id))
    const close = vi.fn(() => f.work.closeTagGoal({ tagId: tag.id, cleanCleanWorktrees: false }))
    Object.assign(window, { api: {
      getTagPlan: async () => null, previewCloseTagGoal: preview, closeTagGoal: close
    } })
    const render = async (tabHidden = false) => {
      const work = { snapshot: workSnapshot(f.db), index: { byTag: new Map() }, toast, save: vi.fn() }
      await act(async () => root.render(createElement(TagChat, {
        tag: f.db.getTag(tag.id), work, visible: !tabHidden, tabHidden, onCalendarMutated
      })))
    }
    const confirmButton = () => Array.from(document.querySelectorAll('button')).find(
      button => button.textContent === '确认收口目标'
    )
    await render()
    await click('收口')
    expect(confirmButton()?.disabled).toBe(true)
    await render()
    expect(preview).toHaveBeenCalledTimes(1)
    const old = await f.work.previewCloseTagGoal(tag.id)
    let late!: (result: typeof old) => void
    preview.mockImplementationOnce(() => new Promise(resolve => { late = resolve }))
    f.db.updateCalendarAutomationRuntime(task.eventId, { runState: 'ready' })
    await render()
    expect(preview).toHaveBeenCalledTimes(2)
    f.db.updateCalendarAutomationRuntime(task.eventId, { runState: 'completed', closedAt: now })
    await render()
    expect(document.body.textContent).toContain('剩余 0 项未完成')
    expect(confirmButton()?.disabled).toBe(false)
    await act(async () => late(old))
    expect(confirmButton()?.disabled).toBe(false)
    expect(close).not.toHaveBeenCalled()
    await render(true)
    await render()
    expect(preview).toHaveBeenCalledTimes(4)
    await click('确认收口目标')
    await render()
    expect(close).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('已收口')
    expect(confirmButton()).toBeUndefined()
    expect(document.querySelector('button[title="检查并收口目标"]')).toBeNull()
  })

  it('closing the goal removes the option to schedule its old draft', async () => {
    const { tag } = await mount()
    await click('收口')
    await click('确认收口目标')
    expect(f.db.getTag(tag.id)?.orchestrationState).toBe('closed')
    expect(document.body.textContent?.includes('排期并定时启动')).toBe(false)
  })

  it('requires review instead of reusing consent when a failed submission reloads a new revision', async () => {
    const { confirm, tag, getTagPlan } = await mount()
    const previous = getPlan(f.db, tag.id)!
    getTagPlan.mockResolvedValueOnce({ ...previous, id: 'replacement' })
    confirm.mockRejectedValueOnce(new Error('stale'))
    await click('仅排入日历')
    expect(checks()).toEqual([false, false])
    expect(document.body.textContent).toContain('草案已更新')
    await click('仅排入日历')
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('keeps the mobile selection through a failed retry and clears it after closing the goal', async () => {
    const { confirm, tag } = await mount(true)
    await act(async () => { boxes()[1].click() })
    confirm.mockRejectedValueOnce(new Error('offline'))
    await click('仅排入日历')
    expect(confirm.mock.calls[0][0].selectedStepIndices).toEqual([0])
    expect(checks()).toEqual([true, false])
    await act(async () => { Array.from(document.querySelectorAll('button')).find(button => button.title === '收口')!.click() })
    await click('确认收口目标')
    expect(f.db.getTag(tag.id)?.orchestrationState).toBe('closed')
    expect(checks()).toEqual([])
    expect(document.body.textContent).not.toContain('排期并定时启动')
  })

  it('English tag shortcut inserts the same localized command as the English composer', async () => {
    setLanguagePreference('en')
    await mount()
    const button = document.querySelector('button')!
    await act(async () => { button.click() })
    const injected = document.querySelector('output')?.textContent.split(' ')[0]
    expect(injected).toBe(displaySlash(CHAT_SKILLS.breakdown))
  })
})
