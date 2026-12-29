import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chatDraftReducer } from '../src/renderer/src/utils/chat-draft'

afterEach(() => {
  vi.doUnmock('react')
  vi.unstubAllGlobals()
})

type Control = ReactElement<{
  children?: ReactNode
  value?: string
  disabled?: boolean
  placeholder?: string
  ref?: { current: unknown } | ((value: unknown) => void)
  'aria-label'?: string
  onClick?: () => void
  onChange?: (event: { target: { value: string } }) => void
  onPaste?: (event: {
    preventDefault: () => void
    currentTarget: { selectionStart: number; selectionEnd: number }
    clipboardData: {
      types: string[]
      items: Array<{ kind: string; type: string; getAsFile: () => File | null }>
      files: File[]
      getData: (type: string) => string
    }
  }) => void
  onKeyDown?: (event: {
    key: string
    shiftKey?: boolean
    altKey?: boolean
    metaKey?: boolean
    ctrlKey?: boolean
    repeat?: boolean
    nativeEvent: { isComposing?: boolean; keyCode?: number }
    preventDefault: () => void
  }) => void
}>

interface MemoComponent {
  $$typeof: symbol
  type: (props: Record<string, unknown>) => ReactNode
}

function isMemoComponent(value: unknown): value is MemoComponent {
  return Boolean(
    value &&
    typeof value === 'object' &&
    '$$typeof' in value &&
    'type' in value &&
    value.$$typeof === Symbol.for('react.memo') &&
    typeof value.type === 'function'
  )
}

function controls(node: ReactNode): Control[] {
  return Children.toArray(node).flatMap(child => {
    if (!isValidElement<Control['props']>(child)) return []
    return [child, ...controls(child.props.children)]
  })
}

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  return keysA.every(k => Object.prototype.hasOwnProperty.call(b, k) && Object.is(a[k], b[k]))
}

interface Fiber {
  slots: unknown[]
  effectSlots: Array<{ deps?: unknown[]; cleanup?: void | (() => void) }>
  pendingEffects: Array<{ index: number; fn: () => void | (() => void); deps?: unknown[] }>
  cursor: number
  effectCursor: number
  renderCount: number
  dirty: boolean
  component?: MemoComponent
  lastProps?: Record<string, unknown>
  lastTree?: ReactNode
}

function createFiber(): Fiber {
  return {
    slots: [],
    effectSlots: [],
    pendingEffects: [],
    cursor: 0,
    effectCursor: 0,
    renderCount: 0,
    dirty: true
  }
}

async function mountChatHarness(options: {
  windowMock: Record<string, unknown>
  initialProps?: Record<string, unknown>
  skipEffects?: boolean
}) {
  const fibers = new Map<string, Fiber>()
  let activeFiber: Fiber | null = null
  const dirtyFibers = new Set<Fiber>()

  const sameDeps = (a?: unknown[], b?: unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])))

  const getFiber = (key: string, component?: MemoComponent): Fiber => {
    let fiber = fibers.get(key)
    if (!fiber) {
      fiber = createFiber()
      fiber.component = component
      fibers.set(key, fiber)
    } else if (component) {
      fiber.component = component
    }
    return fiber
  }

  vi.resetModules()
  vi.doMock('react', async (importOriginal) => {
    const actual = await importOriginal<typeof import('react')>()
    return {
      ...actual,
      useState: (init: unknown) => {
        const fiber = activeFiber!
        const i = fiber.cursor++
        if (!(i in fiber.slots)) {
          fiber.slots[i] = typeof init === 'function' ? (init as () => unknown)() : init
        }
        const setter = (next: unknown) => {
          const prev = fiber.slots[i]
          const resolved = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next
          if (Object.is(prev, resolved)) return
          fiber.slots[i] = resolved
          fiber.dirty = true
          dirtyFibers.add(fiber)
        }
        return [fiber.slots[i], setter]
      },
      useReducer: (reducer: (s: unknown, a: unknown) => unknown, init: unknown) => {
        const fiber = activeFiber!
        const i = fiber.cursor++
        if (!(i in fiber.slots)) fiber.slots[i] = init
        const dispatch = (action: unknown) => {
          const prev = fiber.slots[i]
          const next = reducer(prev, action)
          if (Object.is(prev, next)) return
          fiber.slots[i] = next
          fiber.dirty = true
          dirtyFibers.add(fiber)
        }
        return [fiber.slots[i], dispatch]
      },
      useRef: (init: unknown) => {
        const fiber = activeFiber!
        const i = fiber.cursor++
        if (!(i in fiber.slots)) fiber.slots[i] = { current: init }
        return fiber.slots[i]
      },
      useCallback: (fn: unknown, deps?: unknown[]) => {
        const fiber = activeFiber!
        const i = fiber.cursor++
        const prev = fiber.slots[i] as { fn: unknown; deps?: unknown[] } | undefined
        if (prev && sameDeps(prev.deps, deps)) return prev.fn
        fiber.slots[i] = { fn, deps }
        return fn
      },
      useMemo: (fn: () => unknown, deps?: unknown[]) => {
        const fiber = activeFiber!
        const i = fiber.cursor++
        const prev = fiber.slots[i] as { value: unknown; deps?: unknown[] } | undefined
        if (prev && sameDeps(prev.deps, deps)) return prev.value
        const value = fn()
        fiber.slots[i] = { value, deps }
        return value
      },
      useImperativeHandle: (
        ref: { current: unknown } | ((v: unknown) => void) | null | undefined,
        create: () => unknown,
        deps?: unknown[]
      ) => {
        const fiber = activeFiber!
        const i = fiber.cursor++
        const prev = fiber.slots[i] as { value: unknown; deps?: unknown[] } | undefined
        const value = prev && deps && sameDeps(prev.deps, deps) ? prev.value : create()
        fiber.slots[i] = { value, deps }
        if (typeof ref === 'function') ref(value)
        else if (ref) ref.current = value
      },
      useSyncExternalStore: (_sub: unknown, getSnap: () => unknown) => getSnap(),
      useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const fiber = activeFiber!
        const index = fiber.effectCursor++
        const prev = fiber.effectSlots[index]
        if (!prev || !sameDeps(prev.deps, deps)) {
          fiber.pendingEffects.push({ index, fn, deps })
        }
      },
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const fiber = activeFiber!
        const index = fiber.effectCursor++
        const prev = fiber.effectSlots[index]
        if (!prev || !sameDeps(prev.deps, deps)) {
          fiber.pendingEffects.push({ index, fn, deps })
        }
      }
    }
  })

  vi.stubGlobal('window', options.windowMock)

  const panelMod = await vi.importActual<{
    TaskChatPanel: MemoComponent
    TaskChatQueueStrip: MemoComponent
    TaskChatMessageItem: MemoComponent
  }>('../src/renderer/src/components/TaskChatPanel')
  const composerMod = await vi.importActual<{
    TaskChatComposer: MemoComponent
  }>('../src/renderer/src/components/TaskChatComposer')
  const pickerMod = await vi.importActual<{
    LlmModelPickerPopover: MemoComponent
  }>('../src/renderer/src/components/LlmModelPickerPopover')
  const historyMod = await vi.importActual<{
    ChatHistory: MemoComponent
  }>('../src/renderer/src/components/ChatHistory')

  const trackedMemoComponents = new Map<unknown, string>([
    [composerMod.TaskChatComposer, 'composer'],
    [pickerMod.LlmModelPickerPopover, 'model-picker']
  ])

  let currentProps: Record<string, unknown> = options.initialProps ?? {
    visible: true,
    rows: [],
    windowStart: 0,
    windowEnd: 1,
    onSelectRowById: vi.fn(),
    onOpenSettings: vi.fn()
  }

  const runEffects = (fiber: Fiber) => {
    if (options.skipEffects) {
      fiber.pendingEffects = []
      return
    }
    const queue = fiber.pendingEffects
    fiber.pendingEffects = []
    for (const eff of queue) {
      const prevCleanup = fiber.effectSlots[eff.index]?.cleanup
      if (typeof prevCleanup === 'function') prevCleanup()
      const cleanup = eff.fn()
      fiber.effectSlots[eff.index] = {
        deps: eff.deps,
        cleanup: typeof cleanup === 'function' ? cleanup : undefined
      }
    }
  }

  const expandTree = (node: ReactNode): Control[] => {
    const collected: Control[] = []
    for (const child of Children.toArray(node)) {
      if (!isValidElement<Control['props']>(child)) continue
      collected.push(child)
      if ((child.type as unknown) === panelMod.TaskChatMessageItem) {
        const msgId = String((child.props as { msg?: { id?: string } }).msg?.id ?? 'unknown')
        const itemFiber = getFiber(`message:${msgId}`, panelMod.TaskChatMessageItem)
        const itemTree = renderFiber(itemFiber, panelMod.TaskChatMessageItem, child.props as Record<string, unknown>)
        collected.push(...expandTree(itemTree))
        continue
      }
      const trackedKey = trackedMemoComponents.get(child.type)
      if (trackedKey) {
        const comp = child.type as unknown as MemoComponent
        const childFiber = getFiber(trackedKey, comp)
        const childTree = renderFiber(childFiber, comp, child.props as Record<string, unknown>)
        collected.push(...expandTree(childTree))
        continue
      }
      collected.push(...expandTree(child.props.children))
    }
    return collected
  }

  const renderFiber = (
    fiber: Fiber,
    component: MemoComponent,
    props: Record<string, unknown>,
    force = false
  ): ReactNode => {
    if (!force && !fiber.dirty && fiber.lastProps && shallowEqual(fiber.lastProps, props)) {
      return fiber.lastTree
    }
    const prevActive = activeFiber
    activeFiber = fiber
    fiber.cursor = 0
    fiber.effectCursor = 0
    fiber.pendingEffects = []
    fiber.dirty = false
    dirtyFibers.delete(fiber)
    fiber.lastProps = props
    fiber.renderCount += 1
    let tree: ReactNode
    try {
      tree = component.type(props)
    } finally {
      activeFiber = prevActive
    }
    fiber.lastTree = tree
    runEffects(fiber)
    return tree
  }

  const panelFiber = getFiber('panel', panelMod.TaskChatPanel)

  const mount = (): Control[] => {
    const tree = renderFiber(panelFiber, panelMod.TaskChatPanel, currentProps, true)
    return expandTree(tree)
  }

  // Re-render only dirty fibers (mirroring React's local state update bailout).
  const flush = (): Control[] => {
    let guard = 0
    while (dirtyFibers.size > 0 && guard++ < 10) {
      if (panelFiber.dirty) {
        renderFiber(panelFiber, panelMod.TaskChatPanel, currentProps)
        expandTree(panelFiber.lastTree)
        continue
      }
      for (const fiber of Array.from(dirtyFibers)) {
        if (!fiber.component || !fiber.lastProps) {
          dirtyFibers.delete(fiber)
          continue
        }
        const tree = renderFiber(fiber, fiber.component, fiber.lastProps)
        expandTree(tree)
      }
    }
    return expandTree(panelFiber.lastTree)
  }

  const updateProps = (nextProps: Record<string, unknown>): Control[] => {
    currentProps = nextProps
    panelFiber.dirty = true
    dirtyFibers.add(panelFiber)
    return flush()
  }

  const unmount = () => {
    for (const fiber of fibers.values()) {
      for (const slot of fiber.effectSlots) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      fiber.effectSlots.length = 0
    }
    vi.doUnmock('react')
    vi.resetModules()
  }

  const getRenderCount = (key: string) => fibers.get(key)?.renderCount ?? 0

  return {
    panelMod,
    composerMod,
    pickerMod,
    historyMod,
    mount,
    flush,
    updateProps,
    unmount,
    getRenderCount,
    getFields: () => expandTree(panelFiber.lastTree)
  }
}

describe('main chat drafts (#100)', () => {
  it('reloads the matching tag audit after automatic handoff without clearing the composer', async () => {
    let changed!: (thread?: string) => void
    const unsubscribe = vi.fn()
    const history = vi.fn(async () => [])
    const harness = await mountChatHarness({
      initialProps: { visible: true, rows: [], threadId: 'tag:one', windowStart: 0, windowEnd: 10,
        onSelectRowById: vi.fn(), onOpenSettings: vi.fn() },
      windowMock: {
        addEventListener: vi.fn(), removeEventListener: vi.fn(),
        api: {
          getTaskChatHistory: history, getTaskChatMemoryStatus: async () => null,
          getSettings: async () => ({ llmProviders: [] }), getAgentLaunchOptions: async () => [],
          onTaskChatUpdated: (callback: typeof changed) => { changed = callback; return unsubscribe },
          onTaskChatProgress: () => () => {}, onVoiceInputEvent: () => () => {}
        }
      }
    })
    try {
      const input = harness.mount().find(el => el.type === 'textarea')!
      input.props.onChange!({ target: { value: 'unsent notes' } })
      harness.flush()
      history.mockClear()
      changed()
      changed('tag:other')
      expect(history).not.toHaveBeenCalled()
      changed('tag:one')
      expect(history).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: 'tag:one' }))
      expect(harness.flush().find(el => el.type === 'textarea')!.props.value).toBe('unsent notes')
    } finally { harness.unmount() }
    expect(unsubscribe).toHaveBeenCalled()
  })

  it('removes side-thread controls from main chat and appends injected drafts directly into the main composer', async () => {
    const baseProps = {
      visible: true,
      rows: [],
      windowStart: 0,
      windowEnd: 1,
      onSelectRowById: vi.fn(),
      onOpenSettings: vi.fn()
    }
    const harness = await mountChatHarness({
      initialProps: baseProps,
      windowMock: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        api: {
          getSettings: vi.fn(async () => ({
            activeLlmProviderId: 'agent:codex',
            activeLlmModel: 'gpt-5.4',
            llmProviders: [],
            enabledAgents: { codex: true }
          })),
          getAgentLaunchOptions: vi.fn(async () => []),
          getTaskChatHistory: vi.fn(async () => []),
          getTaskChatMemoryStatus: vi.fn(async () => null),
          onTaskChatProgress: vi.fn(() => () => {}),
          onTaskChatUpdated: vi.fn(() => () => {}),
          onVoiceInputEvent: vi.fn(() => () => {})
        }
      }
    })
    try {
      let fields = harness.mount()
      const hasBranchButton = fields.some(el => el.type === 'button' && (
        el.props.children === '支线' ||
        el.props.children === '结束支线' ||
        controls(el.props.children).some(child => child.props.children === '支线' || child.props.children === '结束支线')
      ))
      expect(hasBranchButton).toBe(false)

      const input = fields.find(el => el.type === 'textarea')!
      input.props.onChange!({ target: { value: '主会话原稿' } })
      fields = harness.flush()
      expect(fields.find(el => el.type === 'textarea')!.props.value).toBe('主会话原稿')

      // Even a legacy ephemeral: true draft injection appends directly to the main draft
      harness.updateProps({
        ...baseProps,
        draftInjection: { text: '来自看板的补充问题', nonce: 1, ephemeral: true }
      })
      fields = harness.flush()
      expect(fields.find(el => el.type === 'textarea')!.props.value).toBe('主会话原稿\n\n来自看板的补充问题')
    } finally {
      harness.unmount()
    }
  })

  it('starts each dashboard thread with only its own prompt, even when replacing another thread', () => {
    const main = '请先核对周五上线清单'
    const first = chatDraftReducer({ main, thread: null }, {
      type: 'start', threadId: 'ephemeral:first', text: '分析任务按时率'
    })
    expect(first.thread?.text).toBe('分析任务按时率')
    const edited = chatDraftReducer(first, { type: 'edit', text: '只限第一条支线的笔记' })
    const second = chatDraftReducer(edited, {
      type: 'start', threadId: 'ephemeral:second', text: '分析阻塞原因'
    })
    expect(second.thread?.text).toBe('分析阻塞原因')
    expect(chatDraftReducer(second, { type: 'end' })).toEqual({ main, thread: null })
  })

  it('appends only the requested takeaway to the main draft as a new paragraph', () => {
    const drafts = {
      main: '  主线原稿\n',
      thread: { id: 'ephemeral:analysis', text: '未发送的排查笔记' }
    }
    expect(chatDraftReducer(drafts, { type: 'end', takeaway: '支线结论' })).toEqual({
      main: '  主线原稿\n\n支线结论', thread: null
    })
  })

  it('keeps ordinary draft additions scoped to the current composer', () => {
    const main = chatDraftReducer({ main: '原稿', thread: null }, { type: 'append', text: '补充' })
    const branch = chatDraftReducer(main, { type: 'start', threadId: 'ephemeral:notes' })
    const updated = chatDraftReducer(branch, { type: 'append', text: '支线内容' })
    expect(updated.thread?.text).toBe('支线内容')
    expect(chatDraftReducer(updated, { type: 'end' }).main).toBe('原稿\n\n补充')
  })

  it('stops consuming voice events after final/stopped so main chat does not steal sub-session dictation', async () => {
    const voiceListeners: Array<(ev: { type: string; text?: string; error?: string }) => void> = []
    const emitVoice = (ev: { type: string; text?: string; error?: string }) => {
      for (const listener of voiceListeners) listener(ev)
    }
    const startVoiceInput = vi.fn(async () => ({ ok: true }))
    const stopVoiceInput = vi.fn(async () => ({ ok: true }))
    const harness = await mountChatHarness({
      windowMock: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        api: {
          getSettings: vi.fn(async () => ({
            activeLlmProviderId: 'agent:codex',
            activeLlmModel: 'gpt-5.4',
            llmProviders: [],
            enabledAgents: { codex: true }
          })),
          getAgentLaunchOptions: vi.fn(async () => []),
          getTaskChatHistory: vi.fn(async () => []),
          getTaskChatMemoryStatus: vi.fn(async () => null),
          onTaskChatProgress: vi.fn(() => () => {}),
          onTaskChatUpdated: vi.fn(() => () => {}),
          onVoiceInputEvent: vi.fn((cb: (ev: { type: string; text?: string; error?: string }) => void) => {
            voiceListeners.push(cb)
            return () => {
              const idx = voiceListeners.indexOf(cb)
              if (idx >= 0) voiceListeners.splice(idx, 1)
            }
          }),
          startVoiceInput,
          stopVoiceInput
        }
      }
    })
    try {
      let fields = harness.mount()
      const micBtn = fields.find(el => el.type === 'button' && el.props['aria-label'] === '语音输入')!
      await micBtn.props.onClick!()
      fields = harness.flush()

      emitVoice({ type: 'ready' })
      emitVoice({ type: 'partial', text: '主会话语音' })
      emitVoice({ type: 'final', text: '主会话语音完成' })
      fields = harness.flush()
      expect(fields.find(el => el.type === 'textarea')!.props.value).toBe('主会话语音完成')

      await micBtn.props.onClick!()
      emitVoice({ type: 'partial', text: '第二' })
      fields = harness.flush()
      await fields.find(el => el.props['aria-label'] === '停止语音输入')!.props.onClick!()
      emitVoice({ type: 'final', text: '第二句话' })
      fields = harness.flush()
      expect(fields.find(el => el.type === 'textarea')!.props.value).toBe('主会话语音完成 第二句话')
      fields.find(el => el.type === 'textarea')!.props.onChange!({ target: { value: '主会话语音完成' } })
      await micBtn.props.onClick!()
      emitVoice({ type: 'partial', text: '临时' })
      fields = harness.flush()
      fields.find(el => el.type === 'textarea')!.props.onChange!({ target: { value: '主会话语音完成' } })
      emitVoice({ type: 'final', text: '不应覆盖手改' })

      // Subsequent voice events (e.g., started from a sub-session composer) must be ignored by main chat
      emitVoice({ type: 'partial', text: '子会话语音内容' })
      emitVoice({ type: 'final', text: '子会话语音内容' })
      fields = harness.flush()
      expect(fields.find(el => el.type === 'textarea')!.props.value).toBe('主会话语音完成')
    } finally {
      harness.unmount()
    }
  })
})

describe('main chat composer render isolation', () => {
  it('memoizes chat siblings and triggers 0 re-renders of TaskChatPanel or TaskChatMessageItem while typing', async () => {
    const harness = await mountChatHarness({
      windowMock: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        api: {
          getSettings: vi.fn(async () => ({
            activeLlmProviderId: 'agent:codex',
            activeLlmModel: 'gpt-5.4',
            llmProviders: [],
            enabledAgents: { codex: true }
          })),
          getAgentLaunchOptions: vi.fn(async () => ([
            { tool: 'codex', enabled: true, detected: true, defaultModel: 'gpt-5.4', models: ['gpt-5.4'] }
          ])),
          getTaskChatHistory: vi.fn(async () => ([
            { id: 'm1', role: 'user', content: 'Earlier question', createdAt: 100 },
            { id: 'm2', role: 'assistant', content: 'Earlier answer', createdAt: 200 }
          ])),
          getTaskChatMemoryStatus: vi.fn(async () => null),
          onTaskChatProgress: vi.fn(() => () => {}),
          onTaskChatUpdated: vi.fn(() => () => {}),
          onVoiceInputEvent: vi.fn(() => () => {})
        }
      }
    })
    try {
      expect(isMemoComponent(harness.historyMod.ChatHistory)).toBe(true)
      expect(isMemoComponent(harness.pickerMod.LlmModelPickerPopover)).toBe(true)
      expect(isMemoComponent(harness.composerMod.TaskChatComposer)).toBe(true)
      expect(isMemoComponent(harness.panelMod.TaskChatMessageItem)).toBe(true)

      harness.mount()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      let fields = harness.flush()

      const panelBefore = harness.getRenderCount('panel')
      const composerBefore = harness.getRenderCount('composer')
      const msg1Before = harness.getRenderCount('message:m1')
      const msg2Before = harness.getRenderCount('message:m2')
      const pickerBefore = harness.getRenderCount('model-picker')
      expect(msg1Before).toBeGreaterThanOrEqual(1)
      expect(msg2Before).toBeGreaterThanOrEqual(1)

      const typedSequence = ['H', 'He', 'Hel', 'Hell', 'Hello']
      for (const value of typedSequence) {
        fields.find(el => el.type === 'textarea')!.props.onChange!({ target: { value } })
        fields = harness.flush()
      }

      expect(fields.find(el => el.type === 'textarea')!.props.value).toBe('Hello')
      expect(harness.getRenderCount('composer') - composerBefore).toBe(typedSequence.length)
      expect(harness.getRenderCount('panel') - panelBefore).toBe(0)
      expect(harness.getRenderCount('message:m1') - msg1Before).toBe(0)
      expect(harness.getRenderCount('message:m2') - msg2Before).toBe(0)
      expect(harness.getRenderCount('model-picker') - pickerBefore).toBe(0)
    } finally {
      harness.unmount()
    }
  })
})

describe('main chat images and follow-up queue UI', () => {
  it('renders the image attach button and triggers pickTaskChatImages on click', async () => {
    const pickTaskChatImages = vi.fn(async () => ({ images: [], errors: [] }))
    const harness = await mountChatHarness({
      windowMock: { api: { pickTaskChatImages } },
      skipEffects: true
    })
    try {
      const capturedFields = harness.mount()
      const attachButton = capturedFields.find(el => el.type === 'button' && (
        el.props['aria-label'] === '添加图片' ||
        controls(el.props.children).some(child => child.props.children === '添加图片')
      ))
      expect(attachButton).toBeDefined()
      attachButton!.props.onClick!()
      expect(pickTaskChatImages).toHaveBeenCalledTimes(1)
    } finally {
      harness.unmount()
    }
  })

  it('intercepts Finder Files paste via readClipboardTaskChatImages while keeping plain text paste native', async () => {
    const readClipboardTaskChatImages = vi.fn(async () => ({ images: [], errors: [], hadNonImageFiles: false }))
    const harness = await mountChatHarness({
      windowMock: { api: { readClipboardTaskChatImages } },
      skipEffects: true
    })
    try {
      const fields = harness.mount()
      const textarea = fields.find(el => el.type === 'textarea')
      expect(textarea?.props.onPaste).toBeTypeOf('function')

      const plainPrevent = vi.fn()
      textarea!.props.onPaste!({
        preventDefault: plainPrevent,
        currentTarget: { selectionStart: 0, selectionEnd: 0 },
        clipboardData: {
          types: ['text/plain'],
          items: [],
          files: [],
          getData: () => 'hello'
        }
      })
      expect(plainPrevent).not.toHaveBeenCalled()
      expect(readClipboardTaskChatImages).not.toHaveBeenCalled()

      const finderPrevent = vi.fn()
      textarea!.props.onPaste!({
        preventDefault: finderPrevent,
        currentTarget: { selectionStart: 0, selectionEnd: 0 },
        clipboardData: {
          types: ['Files', 'text/plain'],
          items: [],
          files: [],
          getData: () => 'screenshot.png'
        }
      })
      expect(finderPrevent).toHaveBeenCalledTimes(1)
      expect(readClipboardTaskChatImages).toHaveBeenCalledTimes(1)
      await Promise.resolve()
      await Promise.resolve()
    } finally {
      harness.unmount()
    }
  })

  it('renders queued items, paused controls, and image-only message fallbacks cleanly', async () => {
    const mod = await vi.importActual<{
      TaskChatQueueStrip: { type: (props: Record<string, unknown>) => ReactNode }
      TaskChatMessageItem: { type: (props: Record<string, unknown>) => ReactNode }
    }>('../src/renderer/src/components/TaskChatPanel')

    const img = {
      id: 'img-1',
      name: 'shot.png',
      mimeType: 'image/png' as const,
      sizeBytes: 1200,
      storageName: 'abc.png'
    }
    const queueHtml = renderToStaticMarkup(createElement(mod.TaskChatQueueStrip.type as never, {
      queue: {
        paused: true,
        items: [
          {
            id: 'q1',
            text: '',
            attachedRows: [],
            attachedEvents: [],
            attachedImages: [img],
            createdAt: 1
          },
          {
            id: 'q2',
            text: '再顺便核对日志',
            attachedRows: [{ rowId: 'r1' }],
            attachedEvents: [],
            attachedImages: [],
            createdAt: 2
          }
        ]
      },
      sending: false,
      onResume: vi.fn(),
      onClear: vi.fn(),
      onMoveUp: vi.fn(),
      onEdit: vi.fn(),
      onSendNow: vi.fn(),
      onRemove: vi.fn()
    }))
    expect(queueHtml).toContain('排队已暂停 (2)')
    expect(queueHtml).toContain('继续排队')
    expect(queueHtml).toContain('立即发送')
    expect(queueHtml).toContain('（图片消息 · 1 张）')
    expect(queueHtml).toContain('再顺便核对日志')

    const msgHtml = renderToStaticMarkup(createElement(mod.TaskChatMessageItem.type as never, {
      msg: {
        id: 'm1',
        role: 'user',
        content: '',
        attachedImages: [img],
        createdAt: 1
      },
      isCopied: false,
      isUndoing: false,
      rowById: new Map(),
      repeatedTitles: new Set(),
      locale: 'zh-CN',
      onCopy: vi.fn(),
      onUndo: vi.fn(),
      onSelectRowById: vi.fn()
    }))
    expect(msgHtml).toContain('图片文件不可用')
    expect(msgHtml).not.toContain('bg-[#F2F3F5]')
  })

  it('prevents rapid double-enqueue before re-render and blocks trailing voice transcripts after queueing', async () => {
    let voiceListener: ((ev: { type: string; text?: string }) => void) | undefined
    const stopVoiceInput = vi.fn(async () => ({ ok: true }))
    const startVoiceInput = vi.fn(async () => ({ ok: true }))
    const sendTaskChatMessage = vi.fn(() => new Promise(() => {}))
    const onClearChatAttachments = vi.fn()

    const attachedRow = {
      rowId: 'r1',
      taskKey: 't1',
      projectName: 'CalCode',
      taskTitle: 'Queue target',
      plannedBlocks: [],
      tool: 'codex',
      sessionId: 's1',
      sessionTitle: 'Queue target',
      bindingSource: 'manual',
      status: 'answering',
      startedAt: 1,
      endedAt: null,
      turns: []
    }
    const attachedEvent = {
      eventId: 'ev1',
      title: 'Standup',
      startAt: 1000,
      endAt: 2000,
      allDay: false,
      calendarName: 'Work'
    }

    const baseProps: Record<string, unknown> = {
      visible: true,
      rows: [attachedRow],
      attachedRows: [],
      attachedEvents: [],
      windowStart: 0,
      windowEnd: 1,
      onClearChatAttachments,
      onSelectRowById: vi.fn(),
      onOpenSettings: vi.fn()
    }

    const harness = await mountChatHarness({
      initialProps: baseProps,
      windowMock: {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        api: {
          getSettings: vi.fn(async () => ({
            activeLlmProviderId: 'agent:codex',
            activeLlmModel: 'gpt-5.4',
            llmProviders: [],
            enabledAgents: { codex: true }
          })),
          getAgentLaunchOptions: vi.fn(async () => ([
            { tool: 'codex', enabled: true, detected: true, defaultModel: 'gpt-5.4', models: ['gpt-5.4'] }
          ])),
          getTaskChatHistory: vi.fn(async () => []),
          getTaskChatMemoryStatus: vi.fn(async () => null),
          onTaskChatProgress: vi.fn(() => () => {}),
          onTaskChatUpdated: vi.fn(() => () => {}),
          onVoiceInputEvent: vi.fn((cb: (ev: { type: string; text?: string }) => void) => {
            voiceListener = cb
            return () => {}
          }),
          startVoiceInput,
          stopVoiceInput,
          sendTaskChatMessage
        }
      }
    })

    try {
      // Mount and hydrate settings / listeners.
      harness.mount()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      let fields = harness.flush()

      // Start an in-flight turn so sending === true.
      fields.find(el => el.type === 'textarea')!.props.onChange!({ target: { value: 'first turn' } })
      fields = harness.flush()
      const sendBtn = fields.find(el => el.type === 'button' && el.props['aria-label'] === '发送消息')!
      sendBtn.props.onClick!()
      expect(sendTaskChatMessage).toHaveBeenCalledTimes(1)

      // Stage a draft + attachments and start voice dictation while generating.
      fields = harness.updateProps({
        ...baseProps,
        attachedRows: [attachedRow],
        attachedEvents: [attachedEvent]
      })
      fields.find(el => el.type === 'textarea')!.props.onChange!({ target: { value: 'queued draft' } })
      fields = harness.flush()
      const micBtn = fields.find(el => el.type === 'button' && el.props['aria-label'] === '语音输入')!
      await micBtn.props.onClick!()
      expect(startVoiceInput).toHaveBeenCalledTimes(1)

      // Double-trigger Enter AND click 加入排队 synchronously before React re-renders.
      const enterEvent = {
        key: 'Enter',
        shiftKey: false,
        altKey: false,
        repeat: false,
        nativeEvent: { isComposing: false, keyCode: 13 },
        preventDefault: vi.fn()
      }
      const textarea = fields.find(el => el.type === 'textarea')!
      const enqueueBtn = fields.find(el => el.type === 'button' && el.props['aria-label'] === '加入排队')!
      textarea.props.onKeyDown!(enterEvent)
      textarea.props.onKeyDown!(enterEvent)
      enqueueBtn.props.onClick!()

      // Deliver a stale final transcript after queueing stopped dictation.
      expect(voiceListener).toBeTypeOf('function')
      voiceListener!({ type: 'final', text: 'stale trailing dictation' })

      const finalFields = harness.flush()
      const queueStrip = finalFields.find(el => el.type === (harness.panelMod.TaskChatQueueStrip as unknown))
      const queueState = (queueStrip?.props as { queue?: { items: Array<{ text: string; attachedRows: unknown[]; attachedEvents: unknown[] }> } })?.queue
      expect(queueState?.items).toHaveLength(1)
      expect(queueState?.items[0].text).toBe('queued draft')
      expect(queueState?.items[0].attachedRows).toEqual([attachedRow])
      expect(queueState?.items[0].attachedEvents).toEqual([attachedEvent])
      expect(onClearChatAttachments).toHaveBeenCalledTimes(1)
      expect(stopVoiceInput).toHaveBeenCalledTimes(1)
      expect(finalFields.find(el => el.type === 'textarea')!.props.value).toBe('')
    } finally {
      harness.unmount()
    }
  })

  it('renders streaming incomplete links as plain text and blocks blob URLs and external images', async () => {
    const { Streamdown } = await import('streamdown')
    const {
      STREAMDOWN_LINK_SAFETY,
      STREAMDOWN_REHYPE_PLUGINS,
      STREAMDOWN_REMEND_OPTIONS
    } = await vi.importActual<{
      STREAMDOWN_LINK_SAFETY: { enabled: boolean }
      STREAMDOWN_REHYPE_PLUGINS: NonNullable<React.ComponentProps<typeof Streamdown>['rehypePlugins']>
      STREAMDOWN_REMEND_OPTIONS: NonNullable<React.ComponentProps<typeof Streamdown>['remend']>
    }>('../src/renderer/src/components/TaskChatPanel')

    const html = renderToStaticMarkup(createElement(Streamdown, {
      mode: 'streaming',
      isAnimating: true,
      controls: false,
      rehypePlugins: STREAMDOWN_REHYPE_PLUGINS,
      remend: STREAMDOWN_REMEND_OPTIONS,
      linkSafety: STREAMDOWN_LINK_SAFETY,
      children: [
        '[ok](https://example.com)',
        '[b](blob:https://example.com/123)',
        '![bi](blob:https://example.com/img)',
        '![ext](https://evil.example/x.png)',
        'Check [CalCode docs](https://example.com/gu'
      ].join('\n\n')
    }))

    expect(html).toContain('href="https://example.com/"')
    expect(html).toContain('Check CalCode docs')
    expect(html).not.toContain('streamdown:incomplete-link')
    expect(html).not.toContain('CalCode docs [blocked]')
    expect(html).not.toContain('href="blob:')
    expect(html).not.toContain('src="blob:')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('evil.example')
  })

  it('renders completed assistant GFM tables with Streamdown table wrapper and styled cells', async () => {
    const { TaskChatMessageItem } = await vi.importActual<{
      TaskChatMessageItem: React.ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/TaskChatPanel')

    const html = renderToStaticMarkup(createElement(TaskChatMessageItem, {
      msg: {
        id: 'msg-table-1',
        role: 'assistant',
        content: '| 项 | 内容 |\n| --- | --- |\n| 时段 | 19:00–23:00 |\n| 项目 | calcode |',
        createdAt: Date.now()
      },
      isCopied: false,
      isUndoing: false,
      rowById: new Map(),
      repeatedTitles: new Set(),
      locale: 'zh-CN',
      onCopy: vi.fn(),
      onUndo: vi.fn(),
      onSelectRowById: vi.fn()
    }))

    expect(html).toContain('data-streamdown="table-wrapper"')
    expect(html).toContain('data-streamdown="table"')
    expect(html).toContain('data-streamdown="table-header"')
    expect(html).toContain('data-streamdown="table-cell"')
    expect(html).toContain('19:00–23:00')
  })
})
