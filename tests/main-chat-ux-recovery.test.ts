import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskChatMessage, TriageQueueItem } from '../src/shared/types'
import {
  computePrependedScrollTop,
  findOldestPersistedMessageId,
  mergeRefreshedChatHistory
} from '../src/renderer/src/utils/chat-history'

afterEach(() => {
  vi.doUnmock('react')
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function msg(id: string, createdAt: number, role: 'user' | 'assistant' = 'user', content = id): TaskChatMessage {
  return { id, role, content, createdAt }
}

describe('Main Chat history merge, pagination cursor, and scroll anchor math', () => {
  it('preserves already-loaded older pages when background refreshHistory delivers overlapping tail', () => {
    const older = [msg('m1', 100), msg('m2', 200)]
    const shared = [msg('m3', 300), msg('m4', 400)]
    const previous = [...older, ...shared]
    const latest = [...shared, msg('m5', 500, 'assistant')]

    const merged = mergeRefreshedChatHistory(previous, latest)
    expect(merged.preservedOlder).toBe(true)
    expect(merged.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5'])
  })

  it('keeps an in-flight optimistic temp message while preserving older loaded history', () => {
    const previous = [msg('m1', 100), msg('m2', 200), msg('temp-1', 350, 'user', '正在发送')]
    const latest = [msg('m2', 200), msg('m3', 300, 'assistant', '后台回执')]

    const merged = mergeRefreshedChatHistory(previous, latest)
    expect(merged.preservedOlder).toBe(true)
    expect(merged.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'temp-1'])
  })

  it('clears history cleanly when latest is empty and drops matched temp messages', () => {
    const previous = [msg('m1', 100), msg('temp-1', 200, 'user', '你好')]
    expect(mergeRefreshedChatHistory(previous, [])).toEqual({
      messages: [previous[1]],
      preservedOlder: false
    })

    const committed = [msg('m1', 100), msg('m2', 200, 'user', '你好')]
    expect(mergeRefreshedChatHistory(previous, committed)).toEqual({
      messages: committed,
      preservedOlder: false
    })
  })

  it('skips optimistic temp IDs when picking the oldest persisted pagination cursor', () => {
    expect(findOldestPersistedMessageId([msg('temp-1', 100)])).toBeNull()
    expect(findOldestPersistedMessageId([msg('temp-1', 100), msg('m-real', 200)])).toBe('m-real')
  })

  it('computes scrollTop delta to anchor reading position when older messages are prepended', () => {
    expect(computePrependedScrollTop(12, 800, 2000)).toBe(1212)
    expect(computePrependedScrollTop(0, 1000, 1000)).toBe(0)
    expect(computePrependedScrollTop(0, 1200, 900)).toBe(0)
  })
})

type AnyElement = ReactElement<{
  children?: ReactNode
  value?: string
  onClick?: () => void
  onChange?: (event: { target: { value: string } }) => void
  onDeepDiveInMainChat?: (prefillText: string) => void
}>

function collectElements(node: ReactNode): AnyElement[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<AnyElement['props']>(child)) return []
    return [child, ...collectElements(child.props.children)]
  })
}

describe('Main Chat composer draft preservation on Triage deep-dive', () => {
  async function importChatComponents() {
    vi.resetModules()
    vi.doMock('react', async (importOriginal) => {
      const actual = await importOriginal<typeof import('react')>()
      return {
        ...actual,
        useImperativeHandle: (ref: unknown, create: () => unknown) => {
          if (ref && typeof ref === 'object' && 'current' in ref) {
            ;(ref as { current: unknown }).current = create()
          }
        }
      }
    })
    const { TaskChatPanel } = await vi.importActual<{
      TaskChatPanel: { type: (props: Record<string, unknown>) => ReactNode }
    }>('../src/renderer/src/components/TaskChatPanel')
    const { TaskChatComposer } = await vi.importActual<{
      TaskChatComposer: { type: (props: Record<string, unknown>) => ReactNode }
    }>('../src/renderer/src/components/TaskChatComposer')
    return { TaskChatPanel, TaskChatComposer }
  }

  it('appends Triage deep-dive prefill to an existing unsent draft instead of overwriting it', async () => {
    const { TaskChatPanel, TaskChatComposer } = await importChatComponents()
    vi.stubGlobal('window', { api: {} })

    const triageItem: TriageQueueItem = {
      itemId: 'codex:sess-1',
      rowId: 'row-1',
      taskKey: 'calcode::auth',
      eventId: null,
      tagId: null,
      tagName: null,
      tool: 'codex',
      sessionId: 'sess-1',
      hasSession: true,
      category: 'questioning',
      taskTitle: '登录模块重构',
      projectName: 'calcode',
      status: 'questioning',
      priority: 'P1',
      score: 100,
      reasons: [],
      waitingSinceAt: 1000,
      lastMessageTs: 1000,
      startAt: null,
      plannedEndAt: null,
      latestPromptSnippet: '是否保留旧接口？',
      lastReplyError: null,
      canDirectReply: true,
      analyzing: false,
      analysis: null
    }

    const drafts: string[] = []
    let step = 0
    function Capture() {
      const tree = TaskChatPanel.type({
        visible: true,
        rows: [],
        windowStart: 0,
        windowEnd: 1,
        triageItems: [triageItem],
        onRefreshTriage: vi.fn(),
        onOpenNativeByRowId: vi.fn(),
        onBoardChanged: vi.fn(),
        onToast: vi.fn(),
        onSelectRowById: vi.fn(),
        onOpenSettings: vi.fn()
      })
      const panelElements = collectElements(tree)
      const composerEl = panelElements.find((el) => el.type === (TaskChatComposer as unknown))
      const composerElements = composerEl
        ? collectElements(TaskChatComposer.type(composerEl.props as Record<string, unknown>))
        : []
      const elements = [...panelElements, ...composerElements]
      const textarea = elements.find((el) => el.type === 'textarea')!
      drafts.push(textarea.props.value!)
      if (step === 0) {
        step = 1
        textarea.props.onChange!({ target: { value: '我写了一半的草稿' } })
      } else if (step === 1) {
        step = 2
        const triage = elements.find((el) => typeof el.props.onDeepDiveInMainChat === 'function')!
        triage.props.onDeepDiveInMainChat!('请帮我分析登录模块重构')
      }
      return null
    }

    renderToStaticMarkup(createElement(Capture))
    expect(drafts).toEqual([
      '',
      '我写了一半的草稿',
      '我写了一半的草稿\n\n请帮我分析登录模块重构'
    ])
  })

  it('refreshes memoryStatus after switching model so context budget updates immediately', async () => {
    const { TaskChatPanel, TaskChatComposer } = await importChatComponents()
    const saveSettings = vi.fn().mockResolvedValue({})
    const getTaskChatMemoryStatus = vi.fn().mockResolvedValue({
      sessionId: 's1',
      dayBucket: '2026-12-22',
      estimatedTokens: 4000,
      systemTokens: 500,
      toolTokens: 3500,
      reservedTokens: 5400,
      contextBudgetTokens: 36000,
      usagePct: 11,
      compactionCount: 0,
      hasCompactionSummary: false,
      entryCount: 0,
      memoryChars: 0,
      memoryMaxChars: 2200,
      userChars: 0,
      userMaxChars: 1400,
      dailyFileCount: 0,
      lastFlushedAt: null
    })
    vi.stubGlobal('window', {
      api: { saveSettings, getTaskChatMemoryStatus }
    })

    let selectModel: ((providerId: string, model: string) => void) | undefined
    function Capture() {
      const tree = TaskChatPanel.type({
        visible: true,
        rows: [],
        windowStart: 0,
        windowEnd: 1,
        onSelectRowById: vi.fn(),
        onOpenSettings: vi.fn()
      })
      const panelElements = collectElements(tree)
      const composerEl = panelElements.find((el) => el.type === (TaskChatComposer as unknown))
      const composerElements = composerEl
        ? collectElements(TaskChatComposer.type(composerEl.props as Record<string, unknown>))
        : []
      const elements = [...panelElements, ...composerElements]
      const picker = elements.find(
        (el) => typeof (el.props as { onSelect?: unknown }).onSelect === 'function'
      )
      selectModel = (picker?.props as { onSelect?: (p: string, m: string) => void })?.onSelect
      return null
    }

    renderToStaticMarkup(createElement(Capture))
    expect(selectModel).toBeTypeOf('function')
    selectModel!('agent:agy', 'gemini-4-neon')
    await new Promise((r) => setTimeout(r, 0))
    expect(saveSettings).toHaveBeenCalledWith({
      activeLlmProviderId: 'agent:agy',
      activeLlmModel: 'gemini-4-neon'
    })
    expect(getTaskChatMemoryStatus).toHaveBeenCalledTimes(1)
  })
})
