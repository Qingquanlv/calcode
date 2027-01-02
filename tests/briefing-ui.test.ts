// @vitest-environment happy-dom
import type { Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeterministicBriefing } from '../src/shared/types'

declare const window: Window
const { document } = window
const { useChiefOfStaffNudges, useReminderPreference } = await vi.importActual<{
  useChiefOfStaffNudges: (minute: number, toast: (message: string) => void) => void
  useReminderPreference: {
    getState: () => { setProactivity: (value: 'briefings_only' | 'balanced' | 'proactive') => void }
  }
}>('../src/renderer/src/hooks/useChiefOfStaff')
const { TaskChatEmptyState } = await vi.importActual<{
  TaskChatEmptyState: ComponentType<{ sending: boolean; onSelectStarter: (text: string) => void }>
}>('../src/renderer/src/components/TaskChatHeader')
const { TaskChatPanel } = await vi.importActual<{
  TaskChatPanel: ComponentType<Record<string, unknown>>
}>('../src/renderer/src/components/TaskChatPanel')

describe('Chief of Staff briefing removal and opt-in reminders', () => {
  let root: Root
  const toast = vi.fn()
  const sample = (kind: DeterministicBriefing['kind']) => ({
    kind,
    headline: 'Brief ' + kind,
    metrics: { flowEfficiencyPct: 70, waitingCount: 1, activeConcurrency: 0, pendingMemories: 0 },
    topActions: [{ title: 'Test action', reason: 'Test reason', targetKey: 'a' }]
  })
  const read = vi.fn(async ({ kind }) => sample(kind))
  const evaluate = vi.fn(async () => ({ action: 'DELIVER', briefing: sample('nudge') }))

  function Desktop({ minute }: { minute: number }) {
    useChiefOfStaffNudges(minute, toast)
    return null
  }
  const mount = (minute = 0) => act(async () => { root.render(createElement(Desktop, { minute })) })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    vi.clearAllMocks()
    useReminderPreference.getState().setProactivity('briefings_only')
    Object.assign(window, {
      api: {
        getChiefOfStaffBriefing: read,
        evaluateChiefOfStaffTick: evaluate
      }
    })
    root = createRoot(document.body.appendChild(document.createElement('div')))
  })

  afterEach(() => {
    act(() => root.unmount())
    document.body.replaceChildren()
    Reflect.deleteProperty(window, 'api')
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('omits Chief of Staff briefing cards from Main Chat empty state and active chat history', async () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(TaskChatEmptyState, { sending: false, onSelectStarter: () => {} })
    )
    expect(emptyHtml).not.toContain('幕僚长今日简报')
    expect(emptyHtml).not.toContain('幕僚长周报')

    Object.assign(window, {
      api: {
        getChiefOfStaffBriefing: read,
        getSettings: vi.fn(async () => ({
          baseUrl: '',
          model: 'mock',
          hasApiKey: true,
          customPrompt: '',
          includedCalendars: [],
          llmProviders: [],
          activeLlmProviderId: '',
          activeLlmModel: 'mock'
        })),
        getAgentLaunchOptions: vi.fn(async () => []),
        getTaskChatHistory: vi.fn(async () => [
          { id: 'm1', role: 'user', content: 'hello', createdAt: 1000 },
          { id: 'm2', role: 'assistant', content: 'hi there', createdAt: 2000 }
        ]),
        getTaskChatMemoryStatus: vi.fn(async () => null),
        onTaskChatProgress: vi.fn(() => () => {}),
        onTaskChatUpdated: vi.fn(() => () => {})
      }
    })

    await act(async () => {
      root.render(
        createElement(TaskChatPanel, {
          visible: true,
          activeSection: 'tasks',
          rows: [],
          attachedRows: [],
          attachedEvents: [],
          windowStart: 0,
          windowEnd: Date.now(),
          onSelectRowById: () => {},
          onOpenSettings: () => {}
        })
      )
      await Promise.resolve()
    })

    expect(document.body.textContent).not.toContain('幕僚长今日简报')
    expect(document.body.textContent).not.toContain('幕僚长周报')
    expect(read).not.toHaveBeenCalled()
  })

  it('does not evaluate by default, delivers a local nudge only after opt-in and stops when disabled', async () => {
    await mount()
    await vi.advanceTimersByTimeAsync(10)
    expect(evaluate).not.toHaveBeenCalled()
    await act(async () => {
      useReminderPreference.getState().setProactivity('balanced')
    })
    await act(async () => { await vi.advanceTimersByTimeAsync(10) })
    expect(evaluate).toHaveBeenCalledWith({ proactivity: 'balanced' })
    expect(toast).toHaveBeenCalledWith(expect.stringContaining('Test action'))
    await act(async () => {
      useReminderPreference.getState().setProactivity('briefings_only')
    })
    await mount(60_000)
    await vi.advanceTimersByTimeAsync(10)
    expect(evaluate).toHaveBeenCalledTimes(1)
  })
})
