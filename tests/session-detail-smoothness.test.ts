import { Children, createElement, isValidElement, type ComponentType, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GanttRow, SessionChatStreamEvent, TaskChatImageAttachment, VoiceInputEvent } from '../src/shared/types'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.doUnmock('react')
  vi.unstubAllGlobals()
  vi.resetModules()
})

type Control = ReactElement<{
  children?: ReactNode
  value?: string
  disabled?: boolean
  placeholder?: string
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
  compare?: ((prev: Record<string, unknown>, next: Record<string, unknown>) => boolean) | null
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

function shallowEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  return keysA.every((k) => Object.prototype.hasOwnProperty.call(b, k) && Object.is(a[k], b[k]))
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

function makeRow(overrides: Partial<GanttRow> = {}): GanttRow {
  return {
    rowId: 'row-codex-1',
    taskTitle: '回归测试',
    projectName: 'calcode',
    projectKey: 'calcode',
    tagId: 'tag-1',
    tagName: '核心',
    tool: 'codex',
    sessionId: 'sess-codex-1',
    sessionTitle: '回归测试会话',
    sessionMode: 'cli',
    desktopAppInstalled: true,
    status: 'answered',
    startedAt: 1_000,
    endedAt: null,
    lastMessageTs: 3_000,
    bindingSource: 'manual',
    plannedBlocks: [{ eventId: 'ev-1', calendarName: 'Work', startAt: 1_000, endAt: 5_000 }],
    turns: [
      {
        turnIndex: 0,
        userSentAt: 1_000,
        assistantReplyAt: 2_000,
        blueEndAt: 2_500,
        userText: '第一轮问题',
        userPreview: '第一轮问题',
        assistantText: '第一轮回答'.repeat(300),
        assistantPreview: '第一轮回答',
        isQuestioningBack: false
      },
      {
        turnIndex: 1,
        userSentAt: 2_500,
        assistantReplyAt: 3_000,
        blueEndAt: 3_500,
        userText: '结论是只有两个p3 问题?',
        userPreview: '结论是只有两个p3 问题?',
        assistantText: '不是。目前只发现并确认了 2 个 P3 问题。',
        assistantPreview: '不是。目前只发现并确认了 2 个 P3 问题。',
        isQuestioningBack: false
      }
    ],
    ...overrides
  } as GanttRow
}

async function mountSessionDetailHarness(options: {
  row?: GanttRow
  drafts?: Map<string, string>
  nowMs?: number
  visible?: boolean
  compact?: boolean
  windowApi?: Record<string, unknown>
  skipEffects?: boolean
} = {}) {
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
          const initial = typeof init === 'function' ? (init as () => unknown)() : init
          const setter = (next: unknown) => {
            const box = fiber.slots[i] as { value: unknown; setter: (v: unknown) => void }
            const prev = box.value
            const resolved = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next
            if (Object.is(prev, resolved)) return
            box.value = resolved
            fiber.dirty = true
            dirtyFibers.add(fiber)
          }
          fiber.slots[i] = { value: initial, setter }
        }
        const box = fiber.slots[i] as { value: unknown; setter: (v: unknown) => void }
        return [box.value, box.setter]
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
      useEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const fiber = activeFiber!
        const index = fiber.effectCursor++
        const prev = fiber.effectSlots[index]
        if (!prev || !sameDeps(prev.deps, deps)) {
          fiber.pendingEffects.push({ index, fn, deps })
        }
      },
      useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) => {
        const fiber = activeFiber!
        const index = fiber.effectCursor++
        const prev = fiber.effectSlots[index]
        if (!prev || !sameDeps(prev.deps, deps)) {
          fiber.pendingEffects.push({ index, fn, deps })
        }
      }
    }
  })

  let streamListener: ((ev: SessionChatStreamEvent) => void) | null = null
  let voiceListener: ((ev: VoiceInputEvent) => void) | null = null
  const defaultApi = {
    getSessionDetail: vi.fn(async () => ({ state: null, summary: null, isSending: false })),
    onSessionChatStream: vi.fn((cb: (ev: SessionChatStreamEvent) => void) => {
      streamListener = cb
      return () => {
        if (streamListener === cb) streamListener = null
      }
    }),
    sendSessionMessage: vi.fn(async () => ({ ok: true })),
    cancelSessionMessage: vi.fn(async () => ({ ok: true })),
    pickTaskChatImages: vi.fn(async () => ({ images: [] as TaskChatImageAttachment[], errors: [] as string[] })),
    ingestTaskChatImages: vi.fn(async () => ({ images: [] as TaskChatImageAttachment[], errors: [] as string[] })),
    readClipboardTaskChatImages: vi.fn(async () => ({
      images: [] as TaskChatImageAttachment[],
      errors: [] as string[],
      hadNonImageFiles: false
    })),
    deleteTaskChatDraftImage: vi.fn(async () => ({ deleted: true })),
    getTaskChatImageDataUrl: vi.fn(async () => null),
    startVoiceInput: vi.fn(async () => ({ ok: true })),
    stopVoiceInput: vi.fn(async () => ({ ok: true })),
    onVoiceInputEvent: vi.fn((cb: (ev: VoiceInputEvent) => void) => {
      voiceListener = cb
      return () => {
        if (voiceListener === cb) voiceListener = null
      }
    }),
    inspectSubtaskDelivery: vi.fn(async () => null),
    onCalendarAutomationUpdated: vi.fn(() => () => {}),
    onAutomationUpdated: vi.fn(() => () => {}),
    listTagSharedFiles: vi.fn(async () => ({ dirPath: '/tmp/shared', files: [] })),
    getSettings: vi.fn(async () => ({ agentModes: {} }))
  }

  vi.stubGlobal('window', {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    api: { ...defaultApi, ...(options.windowApi ?? {}) }
  })

  const drawerMod = await vi.importActual<{
    SessionDetailDrawer: MemoComponent
    SessionBindingSplitButton: unknown
    TurnTimelineItem?: unknown
    LiveThinkingDuration?: unknown
  }>('../src/renderer/src/components/SessionDetailDrawer')

  const composerMod = await vi
    .importActual<{ SessionDetailComposer?: unknown }>('../src/renderer/src/components/SessionDetailComposer')
    .catch(() => ({ SessionDetailComposer: undefined }))

  const markdownMod = await vi.importActual<{ MarkdownContent: unknown }>(
    '../src/renderer/src/components/MarkdownRenderer'
  )
  const deliveryMod = await vi.importActual<{ SubtaskDeliveryBar: unknown }>(
    '../src/renderer/src/components/SubtaskDeliveryBar'
  )
  const sharedDirMod = await vi.importActual<{ TagSharedDirStrip: unknown }>(
    '../src/renderer/src/components/TagSharedDirStrip'
  )
  const extOpenMod = await vi.importActual<{ ExternalOpenSplitButton: unknown }>(
    '../src/renderer/src/components/ExternalOpenSplitButton'
  )
  const msgListMod = await vi.importActual<{ TaskChatQueueStrip: unknown }>(
    '../src/renderer/src/components/TaskChatMessageList'
  )

  const drafts = options.drafts ?? new Map<string, string>()
  let currentProps: Record<string, unknown> = {
    row: options.row ?? makeRow(),
    drafts,
    nowMs: options.nowMs ?? 10_000,
    visible: options.visible ?? true,
    compact: options.compact ?? false,
    onOpenNative: vi.fn(),
    onOpenBindModal: vi.fn(),
    onUnbind: vi.fn(async () => {}),
    onOpenSettings: vi.fn(),
    onSummaryUpdated: vi.fn()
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

  const renderComponent = (
    key: string,
    component: unknown,
    props: Record<string, unknown>,
    force = false
  ): ReactNode => {
    const isMemo = isMemoComponent(component)
    const fn = isMemo ? component.type : (component as (p: Record<string, unknown>) => ReactNode)
    const memoWrapper: MemoComponent = isMemo
      ? component
      : { $$typeof: Symbol.for('react.memo'), type: fn }
    const fiber = getFiber(key, memoWrapper)
    if (!force && !fiber.dirty && fiber.lastProps) {
      const same = isMemo
        ? (component.compare ? component.compare(fiber.lastProps, props) : shallowEqual(fiber.lastProps, props))
        : false
      if (same) return fiber.lastTree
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
      tree = fn(props)
    } finally {
      activeFiber = prevActive
    }
    fiber.lastTree = tree
    runEffects(fiber)
    return tree
  }

  const trackedSingletons = new Map<unknown, string>([
    [deliveryMod.SubtaskDeliveryBar, 'delivery-bar'],
    [sharedDirMod.TagSharedDirStrip, 'shared-dir'],
    [extOpenMod.ExternalOpenSplitButton, 'ext-open'],
    [drawerMod.SessionBindingSplitButton, 'binding-btn'],
    [msgListMod.TaskChatQueueStrip, 'queue-strip']
  ])
  if (composerMod.SessionDetailComposer) {
    trackedSingletons.set(composerMod.SessionDetailComposer, 'composer')
  }

  let clockSeq = 0
  const expandTree = (node: ReactNode): Control[] => {
    const collected: Control[] = []
    for (const child of Children.toArray(node)) {
      if (!isValidElement<Control['props']>(child)) continue
      collected.push(child)
      if (drawerMod.TurnTimelineItem && (child.type as unknown) === drawerMod.TurnTimelineItem) {
        const turnIdx = String((child.props as { turn?: { turnIndex?: number } }).turn?.turnIndex ?? 'x')
        const itemTree = renderComponent(`turn:${turnIdx}`, child.type, child.props as Record<string, unknown>)
        collected.push(...expandTree(itemTree))
        continue
      }
      if (drawerMod.LiveThinkingDuration && (child.type as unknown) === drawerMod.LiveThinkingDuration) {
        const key = `clock:${clockSeq++}`
        const clockTree = renderComponent(key, child.type, child.props as Record<string, unknown>)
        collected.push(...expandTree(clockTree))
        continue
      }
      const singletonKey = trackedSingletons.get(child.type)
      if (singletonKey) {
        const subTree = renderComponent(singletonKey, child.type, child.props as Record<string, unknown>)
        collected.push(...expandTree(subTree))
        continue
      }
      collected.push(...expandTree(child.props.children))
    }
    return collected
  }

  const drawerFiber = getFiber('drawer', drawerMod.SessionDetailDrawer)

  const mount = (): Control[] => {
    clockSeq = 0
    const tree = renderComponent('drawer', drawerMod.SessionDetailDrawer, currentProps, true)
    return expandTree(tree)
  }

  const flush = (): Control[] => {
    let guard = 0
    while (dirtyFibers.size > 0 && guard++ < 12) {
      if (drawerFiber.dirty) {
        clockSeq = 0
        const tree = renderComponent('drawer', drawerMod.SessionDetailDrawer, currentProps)
        expandTree(tree)
        continue
      }
      for (const fiber of Array.from(dirtyFibers)) {
        if (!fiber.component || !fiber.lastProps) {
          dirtyFibers.delete(fiber)
          continue
        }
        const entry = Array.from(fibers.entries()).find(([, f]) => f === fiber)
        if (!entry) {
          dirtyFibers.delete(fiber)
          continue
        }
        const [key] = entry
        const tree = renderComponent(key, fiber.component, fiber.lastProps)
        expandTree(tree)
      }
    }
    clockSeq = 0
    return expandTree(drawerFiber.lastTree)
  }

  const updateProps = (patch: Record<string, unknown>): Control[] => {
    currentProps = { ...currentProps, ...patch }
    clockSeq = 0
    const tree = renderComponent('drawer', drawerMod.SessionDetailDrawer, currentProps)
    return expandTree(tree)
  }

  const unmount = () => {
    for (const fiber of fibers.values()) {
      for (const slot of fiber.effectSlots) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
      }
      fiber.effectSlots.length = 0
    }
  }

  return {
    drawerMod,
    composerMod,
    markdownMod,
    deliveryMod,
    sharedDirMod,
    extOpenMod,
    drafts,
    api: defaultApi,
    emitStream: (ev: SessionChatStreamEvent) => streamListener?.(ev),
    emitVoice: (ev: VoiceInputEvent) => voiceListener?.(ev),
    mount,
    flush,
    updateProps,
    unmount,
    getRenderCount: (key: string) => fibers.get(key)?.renderCount ?? 0
  }
}

describe('SessionDetailDrawer input smoothness and render isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
  })

  it('memoizes drawer siblings and triggers 0 re-renders of SessionDetailDrawer, turns, or bars while typing', async () => {
    const harness = await mountSessionDetailHarness()
    try {
      expect(isMemoComponent(harness.composerMod.SessionDetailComposer)).toBe(true)
      expect(isMemoComponent(harness.markdownMod.MarkdownContent)).toBe(true)
      expect(isMemoComponent(harness.deliveryMod.SubtaskDeliveryBar)).toBe(true)
      expect(isMemoComponent(harness.sharedDirMod.TagSharedDirStrip)).toBe(true)
      expect(isMemoComponent(harness.extOpenMod.ExternalOpenSplitButton)).toBe(true)
      expect(isMemoComponent(harness.drawerMod.SessionBindingSplitButton)).toBe(true)

      let fields = harness.mount()
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()

      const drawerBefore = harness.getRenderCount('drawer')
      const composerBefore = harness.getRenderCount('composer')
      const turn0Before = harness.getRenderCount('turn:0')
      const turn1Before = harness.getRenderCount('turn:1')
      const deliveryBefore = harness.getRenderCount('delivery-bar')
      const sharedBefore = harness.getRenderCount('shared-dir')
      const extOpenBefore = harness.getRenderCount('ext-open')
      const bindingBefore = harness.getRenderCount('binding-btn')

      expect(composerBefore).toBeGreaterThanOrEqual(1)
      expect(turn0Before).toBeGreaterThanOrEqual(1)
      expect(turn1Before).toBeGreaterThanOrEqual(1)

      const typedSequence = ['测', '测试', '测试输', '测试输入', '测试输入流畅']
      for (const value of typedSequence) {
        fields.find((el) => el.type === 'textarea')!.props.onChange!({ target: { value } })
        fields = harness.flush()
      }

      expect(fields.find((el) => el.type === 'textarea')!.props.value).toBe('测试输入流畅')
      const draftKey = JSON.stringify(['codex', 'sess-codex-1'])
      expect(harness.drafts.get(draftKey)).toBe('测试输入流畅')

      expect(harness.getRenderCount('composer') - composerBefore).toBe(typedSequence.length)
      expect(harness.getRenderCount('drawer') - drawerBefore).toBe(0)
      expect(harness.getRenderCount('turn:0') - turn0Before).toBe(0)
      expect(harness.getRenderCount('turn:1') - turn1Before).toBe(0)
      expect(harness.getRenderCount('delivery-bar') - deliveryBefore).toBe(0)
      expect(harness.getRenderCount('shared-dir') - sharedBefore).toBe(0)
      expect(harness.getRenderCount('ext-open') - extOpenBefore).toBe(0)
      expect(harness.getRenderCount('binding-btn') - bindingBefore).toBe(0)
    } finally {
      harness.unmount()
    }
  })

  it('batches rapid CLI stream chunks via rAF and flushes trailing chunks cleanly on done/error', async () => {
    const frames = new Map<number, () => void>()
    let nextFrameId = 1
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      const id = nextFrameId++
      frames.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id)
    })

    const harness = await mountSessionDetailHarness()
    try {
      harness.mount()
      await Promise.resolve()
      await Promise.resolve()
      harness.flush()

      // First chunk triggers remoteSending=true; flush that state transition before measuring chunk coalescing.
      harness.emitStream({ tool: 'codex', sessionId: 'sess-codex-1', started: true })
      harness.flush()

      const drawerBeforeChunks = harness.getRenderCount('drawer')
      const composerBeforeChunks = harness.getRenderCount('composer')
      for (const ch of ['a', 'b', 'c', 'd', 'e', 'f']) {
        harness.emitStream({ tool: 'codex', sessionId: 'sess-codex-1', chunk: ch })
      }
      // Chunks stay buffered until the scheduled animation frame fires.
      harness.flush()
      expect(harness.getRenderCount('drawer') - drawerBeforeChunks).toBe(0)
      expect(frames.size).toBe(1)

      // Fire the single scheduled frame -> coalesced into one drawer render and 0 composer re-renders.
      vi.advanceTimersByTime(40)
      const pending = Array.from(frames.values())
      frames.clear()
      for (const cb of pending) cb()
      harness.flush()
      expect(harness.getRenderCount('drawer') - drawerBeforeChunks).toBe(1)
      expect(harness.getRenderCount('composer') - composerBeforeChunks).toBe(0)

      // Trailing chunk followed immediately by done+error flushes synchronously and cancels pending frame.
      harness.emitStream({ tool: 'codex', sessionId: 'sess-codex-1', chunk: '!' })
      harness.emitStream({ tool: 'codex', sessionId: 'sess-codex-1', done: true, error: 'aborted' })
      expect(frames.size).toBe(0)
      harness.flush()
    } finally {
      harness.unmount()
    }
  })

  it('keeps 1-second thinking ticks isolated so SessionDetailDrawer and completed turns do not re-render', async () => {
    const answeringRow = makeRow({
      status: 'answering',
      turns: [
        {
          turnIndex: 0,
          userSentAt: 1_000,
          assistantReplyAt: 2_000,
          blueEndAt: 2_500,
          userText: '已完成轮次',
          userPreview: '已完成轮次',
          assistantText: '已完成回答',
          assistantPreview: '已完成回答',
          isQuestioningBack: false
        },
        {
          turnIndex: 1,
          userSentAt: 8_000,
          assistantReplyAt: null,
          blueEndAt: null,
          userText: '正在思考的问题',
          userPreview: '正在思考的问题',
          assistantText: '',
          assistantPreview: '',
          isQuestioningBack: false
        }
      ]
    })

    const harness = await mountSessionDetailHarness({ row: answeringRow, nowMs: 10_000 })
    try {
      harness.mount()
      await Promise.resolve()
      await Promise.resolve()
      harness.flush()

      const drawerBefore = harness.getRenderCount('drawer')
      const turn0Before = harness.getRenderCount('turn:0')
      const composerBefore = harness.getRenderCount('composer')

      vi.advanceTimersByTime(3_000)
      harness.flush()

      expect(harness.getRenderCount('drawer') - drawerBefore).toBe(0)
      expect(harness.getRenderCount('turn:0') - turn0Before).toBe(0)
      expect(harness.getRenderCount('composer') - composerBefore).toBe(0)
    } finally {
      harness.unmount()
    }
  })

  it('supports ArrowUp prompt recall, send + failure draft recovery, and compact prop updates', async () => {
    const pendingRejects: Array<(err: Error) => void> = []
    const sendSessionMessage = vi.fn(
      () =>
        new Promise<{ ok: boolean; error?: string }>((_resolve, reject) => {
          pendingRejects.push(reject)
        })
    )
    const harness = await mountSessionDetailHarness({
      windowApi: { sendSessionMessage }
    })
    try {
      let fields = harness.mount()
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()

      // ArrowUp on empty textarea recalls the latest user prompt
      const preventDefault = vi.fn()
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'ArrowUp',
        nativeEvent: {},
        preventDefault
      })
      fields = harness.flush()
      expect(preventDefault).toHaveBeenCalledTimes(1)
      expect(fields.find((el) => el.type === 'textarea')!.props.value).toBe('结论是只有两个p3 问题?')

      // Enter sends and synchronously clears the draft
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'Enter',
        nativeEvent: {},
        preventDefault
      })
      fields = harness.flush()
      expect(sendSessionMessage).toHaveBeenCalledTimes(1)
      expect(fields.find((el) => el.type === 'textarea')!.props.value).toBe('')

      // When send rejects while draft is still empty, the failed message is recovered back into the composer
      pendingRejects.shift()?.(new Error('CLI failed'))
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()
      expect(fields.find((el) => el.type === 'textarea')!.props.value).toBe('结论是只有两个p3 问题?')

      // When user starts typing a new draft before a failed send rejects, keep the new draft intact
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'Enter',
        nativeEvent: {},
        preventDefault
      })
      fields = harness.flush()
      fields.find((el) => el.type === 'textarea')!.props.onChange!({ target: { value: '新的草稿' } })
      fields = harness.flush()
      pendingRejects.shift()?.(new Error('CLI failed again'))
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()
      expect(fields.find((el) => el.type === 'textarea')!.props.value).toBe('新的草稿')

      // Completing a row while a draft exists still surfaces the preserved draft notice
      const completedFields = harness.updateProps({
        row: makeRow({ completion: 'local' })
      })
      const completionNotice = completedFields.find(
        (el) => el.type === 'p' && JSON.stringify(el.props.children).includes('草稿已保留。')
      )
      expect(completionNotice).toBeDefined()

      // Changing compact prop must re-render SessionDetailDrawer
      const drawerBeforeCompact = harness.getRenderCount('drawer')
      harness.updateProps({ compact: true })
      expect(harness.getRenderCount('drawer') - drawerBeforeCompact).toBe(1)
    } finally {
      harness.unmount()
    }
  })

  it('renders the latest assistant reply fully expanded without expand/collapse button while keeping earlier replies collapsible', async () => {
    const { SessionDetailDrawer } = await vi.importActual<{
      SessionDetailDrawer: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/SessionDetailDrawer')

    const olderTail = 'OLDER_REPLY_TAIL_MARKER'
    const latestTail = 'LATEST_REPLY_TAIL_MARKER'
    const row = makeRow({
      turns: [
        {
          turnIndex: 0,
          userSentAt: 1_000,
          assistantReplyAt: 2_000,
          blueEndAt: 2_500,
          userText: '第一轮提问',
          userPreview: '第一轮提问',
          assistantText: `${'较早回复正文内容。'.repeat(120)}${olderTail}`,
          assistantPreview: '较早回复正文内容',
          isQuestioningBack: false
        },
        {
          turnIndex: 1,
          userSentAt: 3_000,
          assistantReplyAt: 4_000,
          blueEndAt: 4_500,
          userText: '第二轮提问',
          userPreview: '第二轮提问',
          assistantText: `${'最新回复正文内容。'.repeat(120)}${latestTail}`,
          assistantPreview: '最新回复正文内容',
          isQuestioningBack: false
        }
      ]
    })

    const html = renderToStaticMarkup(
      createElement(SessionDetailDrawer, {
        row,
        drafts: new Map<string, string>(),
        nowMs: 10_000,
        visible: true,
        onOpenNative: vi.fn(),
        onOpenBindModal: vi.fn(),
        onUnbind: vi.fn(async () => {}),
        onOpenSettings: vi.fn(),
        onSummaryUpdated: vi.fn()
      })
    )

    // Older reply stays collapsed with expand button
    expect(html).not.toContain(olderTail)
    expect(html.match(/展开全文/g)).toHaveLength(1)

    // Latest reply renders in full with no expand/collapse toggle
    expect(html).toContain(latestTail)
    expect(html).not.toContain('收起内容')
  })

  it('supports image picker, Finder clipboard paste, AGY path-only hint, and image-only send in subtask sessions', async () => {
    const sampleImg: TaskChatImageAttachment = {
      id: 'img-1',
      name: 'bug-shot.png',
      mimeType: 'image/png',
      sizeBytes: 2048,
      width: 640,
      height: 480,
      storageName: 'shot-1.png',
      previewDataUrl: 'data:image/png;base64,iVBORw0KGgo='
    }
    const pickTaskChatImages = vi.fn(async () => ({ images: [sampleImg], errors: [] }))
    const readClipboardTaskChatImages = vi.fn(async () => ({
      images: [] as TaskChatImageAttachment[],
      errors: [] as string[],
      hadNonImageFiles: false
    }))
    const sendSessionMessage = vi.fn(async () => ({ ok: true }))
    const harness = await mountSessionDetailHarness({
      row: makeRow({ tool: 'agy', sessionId: 'conv-agy-img' }),
      windowApi: { pickTaskChatImages, readClipboardTaskChatImages, sendSessionMessage }
    })
    try {
      let fields = harness.mount()
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()

      // Click Add Image button -> stages thumbnail and shows AGY path-only hint
      const pickBtn = fields.find((el) => el.type === 'button' && el.props['aria-label'] === '添加图片')
      expect(pickBtn).toBeDefined()
      pickBtn!.props.onClick!()
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()
      expect(pickTaskChatImages).toHaveBeenCalledTimes(1)
      expect(
        fields.some(
          (el) =>
            typeof el.props.children === 'string' &&
            el.props.children.includes('当前本地 CLI 不支持原生图片输入')
        )
      ).toBe(true)

      // Finder Files paste invokes readClipboardTaskChatImages; plain text paste stays native
      const textarea = fields.find((el) => el.type === 'textarea')!
      expect(textarea.props.onPaste).toBeTypeOf('function')
      const plainPrevent = vi.fn()
      textarea.props.onPaste!({
        preventDefault: plainPrevent,
        currentTarget: { selectionStart: 0, selectionEnd: 0 },
        clipboardData: { types: ['text/plain'], items: [], files: [], getData: () => 'hello' }
      })
      expect(plainPrevent).not.toHaveBeenCalled()
      expect(readClipboardTaskChatImages).not.toHaveBeenCalled()

      const finderPrevent = vi.fn()
      textarea.props.onPaste!({
        preventDefault: finderPrevent,
        currentTarget: { selectionStart: 0, selectionEnd: 0 },
        clipboardData: { types: ['Files'], items: [], files: [], getData: () => '' }
      })
      expect(finderPrevent).toHaveBeenCalledTimes(1)
      await Promise.resolve()
      expect(readClipboardTaskChatImages).toHaveBeenCalledTimes(1)

      // Image-only send (empty text + staged image) dispatches attachedImages cleanly
      const sendBtn = fields.find((el) => el.type === 'button' && el.props['aria-label'] === '发送消息')
      expect(sendBtn).toBeDefined()
      expect(sendBtn!.props.disabled).toBe(false)
      sendBtn!.props.onClick!()
      await Promise.resolve()
      fields = harness.flush()
      expect(sendSessionMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          tool: 'agy',
          sessionId: 'conv-agy-img',
          text: '',
          attachedImages: [expect.objectContaining({ storageName: 'shot-1.png' })]
        })
      )
    } finally {
      harness.unmount()
    }
  })

  it('queues follow-ups while answering (guarding rapid double-enqueue & voice bleed), auto-dispatches on completion, and auto-pauses on error/stop', async () => {
    const sendSessionMessage = vi.fn(async () => ({ ok: true }))
    const startVoiceInput = vi.fn(async () => ({ ok: true }))
    const stopVoiceInput = vi.fn(async () => ({ ok: true }))
    const harness = await mountSessionDetailHarness({
      windowApi: { sendSessionMessage, startVoiceInput, stopVoiceInput }
    })
    try {
      let fields = harness.mount()
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()

      // Start voice dictation -> partial transcript fills composer with 0 drawer re-renders
      const drawerBeforeVoice = harness.getRenderCount('drawer')
      const micBtn = fields.find((el) => el.type === 'button' && el.props['aria-label'] === '语音输入')
      expect(micBtn).toBeDefined()
      micBtn!.props.onClick!()
      await Promise.resolve()
      harness.emitVoice({ type: 'ready' })
      harness.emitVoice({ type: 'partial', text: '第一条任务消息' })
      fields = harness.flush()
      expect(fields.find((el) => el.type === 'textarea')!.props.value).toBe('第一条任务消息')
      expect(harness.getRenderCount('drawer') - drawerBeforeVoice).toBe(0)

      // Send first turn -> enters sending state
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'Enter',
        nativeEvent: {},
        preventDefault: vi.fn()
      })
      await Promise.resolve()
      fields = harness.flush()
      expect(sendSessionMessage).toHaveBeenCalledTimes(1)

      // Type follow-up while answering, start voice, and double-trigger Enter + Queue button synchronously
      fields.find((el) => el.type === 'textarea')!.props.onChange!({ target: { value: '排队追问一' } })
      fields = harness.flush()
      const queueBtn = fields.find(
        (el) => el.type === 'button' && el.props['aria-label'] === '加入排队'
      )
      expect(queueBtn).toBeDefined()

      // Synchronous double enqueue before React re-renders -> must enqueue only ONCE
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'Enter',
        nativeEvent: {},
        preventDefault: vi.fn()
      })
      queueBtn!.props.onClick!()
      // Trailing voice event after enqueue must NOT bleed back into composer
      harness.emitVoice({ type: 'final', text: '不应该回填' })
      fields = harness.flush()

      expect(fields.find((el) => el.type === 'textarea')!.props.value).toBe('')
      expect(
        fields.some((el) => typeof el.props.children === 'string' && el.props.children === '排队中 (1)')
      ).toBe(true)

      // Enqueue a second follow-up too
      fields.find((el) => el.type === 'textarea')!.props.onChange!({ target: { value: '排队追问二' } })
      fields = harness.flush()
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'Enter',
        nativeEvent: {},
        preventDefault: vi.fn()
      })
      fields = harness.flush()
      expect(
        fields.some((el) => typeof el.props.children === 'string' && el.props.children === '排队中 (2)')
      ).toBe(true)

      // Turn 1 completes normally -> auto-dispatches '排队追问一', leaving 1 item in queue
      harness.emitStream({ tool: 'codex', sessionId: 'sess-codex-1', done: true })
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()
      expect(sendSessionMessage).toHaveBeenCalledTimes(2)
      expect(sendSessionMessage).toHaveBeenLastCalledWith(
        expect.objectContaining({ text: '排队追问一' })
      )

      // Turn 2 ends with error -> queue auto-pauses instead of dispatching '排队追问二'
      harness.emitStream({ tool: 'codex', sessionId: 'sess-codex-1', done: true, error: 'interrupted' })
      await Promise.resolve()
      fields = harness.flush()
      expect(sendSessionMessage).toHaveBeenCalledTimes(2)
      expect(
        fields.some((el) => typeof el.props.children === 'string' && el.props.children === '排队已暂停 (1)')
      ).toBe(true)
    } finally {
      harness.unmount()
    }
  })

  it('auto-dispatches queued follow-ups when an externally answering session finishes', async () => {
    const sendSessionMessage = vi.fn(async () => ({ ok: true }))
    const harness = await mountSessionDetailHarness({
      row: makeRow({ status: 'answering' }),
      windowApi: { sendSessionMessage }
    })
    try {
      let fields = harness.mount()
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()

      fields.find((el) => el.type === 'textarea')!.props.onChange!({ target: { value: '等外部回答完再发' } })
      fields = harness.flush()
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'Enter',
        nativeEvent: {},
        preventDefault: vi.fn()
      })
      fields = harness.flush()
      expect(sendSessionMessage).not.toHaveBeenCalled()
      expect(
        fields.some((el) => typeof el.props.children === 'string' && el.props.children === '排队中 (1)')
      ).toBe(true)

      // External client finishes answering -> board row transitions to answered -> auto-dispatches!
      harness.updateProps({ row: makeRow({ status: 'answered' }) })
      await Promise.resolve()
      await Promise.resolve()
      harness.flush()
      expect(sendSessionMessage).toHaveBeenCalledTimes(1)
      expect(sendSessionMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: '等外部回答完再发' })
      )
    } finally {
      harness.unmount()
    }
  })

  it('supports queue reorder/edit/remove/resume/clear with image cleanup, pauses on new_session_same_worktree, and swaps state on draftKey change', async () => {
    const imgA: TaskChatImageAttachment = {
      id: 'img-a',
      name: 'a.png',
      mimeType: 'image/png',
      sizeBytes: 512,
      width: 200,
      height: 150,
      storageName: 'queue-a.png',
      previewDataUrl: 'data:image/png;base64,iVBORw0KGgo='
    }
    const imgB: TaskChatImageAttachment = {
      id: 'img-b',
      name: 'b.png',
      mimeType: 'image/png',
      sizeBytes: 512,
      width: 200,
      height: 150,
      storageName: 'queue-b.png',
      previewDataUrl: 'data:image/png;base64,iVBORw0KGgo='
    }
    const pickTaskChatImages = vi
      .fn()
      .mockResolvedValueOnce({ images: [imgA], errors: [] })
      .mockResolvedValueOnce({ images: [imgB], errors: [] })
    const deleteTaskChatDraftImage = vi.fn(async () => ({ deleted: true }))
    const sendSessionMessage = vi.fn(async () => ({ ok: true }))
    const attachSubtaskFollowup = vi.fn(async () => ({
      ok: true as const,
      mode: 'new_session_same_worktree' as const,
      tool: 'codex' as const,
      sessionId: 'sess-new-worktree-99'
    }))

    const rowWithPlan = makeRow({
      status: 'answering',
      plannedBlocks: [
        {
          eventId: 'ev-sub-1',
          startAt: 1_000,
          endAt: 2_000,
          calendarName: 'Work'
        }
      ]
    })
    const harness = await mountSessionDetailHarness({
      row: rowWithPlan,
      windowApi: {
        pickTaskChatImages,
        deleteTaskChatDraftImage,
        sendSessionMessage,
        attachSubtaskFollowup
      }
    })
    try {
      let fields = harness.mount()
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()

      // Enqueue item 1 with imgA
      fields.find((el) => el.type === 'button' && el.props['aria-label'] === '添加图片')!.props.onClick!()
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()
      fields.find((el) => el.type === 'textarea')!.props.onChange!({ target: { value: '排队项一' } })
      fields = harness.flush()
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'Enter',
        nativeEvent: {},
        preventDefault: vi.fn()
      })
      fields = harness.flush()

      // Enqueue item 2 with imgB
      fields.find((el) => el.type === 'button' && el.props['aria-label'] === '添加图片')!.props.onClick!()
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()
      fields.find((el) => el.type === 'textarea')!.props.onChange!({ target: { value: '排队项二' } })
      fields = harness.flush()
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'Enter',
        nativeEvent: {},
        preventDefault: vi.fn()
      })
      fields = harness.flush()

      // Enqueue item 3 (text only)
      fields.find((el) => el.type === 'textarea')!.props.onChange!({ target: { value: '排队项三' } })
      fields = harness.flush()
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'Enter',
        nativeEvent: {},
        preventDefault: vi.fn()
      })
      fields = harness.flush()

      // Move item 2 up -> order becomes [排队项二, 排队项一, 排队项三]
      const moveUpButtons = fields.filter((el) => el.type === 'button' && el.props['aria-label'] === '上移')
      expect(moveUpButtons).toHaveLength(3)
      moveUpButtons[1].props.onClick!()
      fields = harness.flush()

      // Edit first item (排队项二) -> restores text + imgB into composer
      const editButtons = fields.filter((el) => el.type === 'button' && el.props.children === '编辑')
      editButtons[0].props.onClick!()
      fields = harness.flush()
      expect(fields.find((el) => el.type === 'textarea')!.props.value).toBe('排队项二')
      expect(
        fields.some((el) => el.type === 'button' && el.props['aria-label'] === '移除 b.png')
      ).toBe(true)

      // Remove queued item 1 (排队项一 with imgA) -> deletes unreferenced queue-a.png
      const removeButtons = fields.filter((el) => el.type === 'button' && el.props['aria-label'] === '移除')
      removeButtons[0].props.onClick!()
      fields = harness.flush()
      expect(deleteTaskChatDraftImage).toHaveBeenCalledWith('queue-a.png')

      // Re-enqueue edited composer item so queue has [排队项三, 排队项二(imgB)]
      fields.find((el) => el.type === 'textarea')!.props.onKeyDown!({
        key: 'Enter',
        nativeEvent: {},
        preventDefault: vi.fn()
      })
      fields = harness.flush()

      // External session finishes -> dispatches '排队项三' via attachSubtaskFollowup -> returns new_session_same_worktree
      // Queue MUST auto-pause instead of dispatching '排队项二' to the old session!
      harness.updateProps({ row: { ...rowWithPlan, status: 'answered' as const } })
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      fields = harness.flush()
      expect(attachSubtaskFollowup).toHaveBeenCalledTimes(1)
      expect(
        fields.some((el) => typeof el.props.children === 'string' && el.props.children === '排队已暂停 (1)')
      ).toBe(true)

      // Rebinding to another sessionId swaps queue cleanly to the new session's empty state
      fields = harness.updateProps({
        row: { ...rowWithPlan, status: 'answered' as const, sessionId: 'sess-rebound-2' }
      })
      fields = harness.flush()
      expect(
        fields.some((el) => typeof el.props.children === 'string' && el.props.children.includes('排队'))
      ).toBe(false)

      // Switching back restores the paused queue (1 item)
      fields = harness.updateProps({ row: { ...rowWithPlan, status: 'answered' as const } })
      fields = harness.flush()
      expect(
        fields.some((el) => typeof el.props.children === 'string' && el.props.children === '排队已暂停 (1)')
      ).toBe(true)

      // Clear remaining paused queue -> deletes unreferenced queue-b.png
      const clearBtn = fields.find((el) => el.type === 'button' && el.props.children === '清空')
      expect(clearBtn).toBeDefined()
      clearBtn!.props.onClick!()
      fields = harness.flush()
      expect(deleteTaskChatDraftImage).toHaveBeenCalledWith('queue-b.png')
      expect(
        fields.some((el) => typeof el.props.children === 'string' && el.props.children.includes('排队'))
      ).toBe(false)
    } finally {
      harness.unmount()
    }
  })
})
