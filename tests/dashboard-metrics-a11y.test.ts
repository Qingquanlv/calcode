import { Children, createElement, isValidElement, type ComponentType, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { AnalyticsService } from '../src/main/services/analytics-service'
import { setLanguagePreference } from '../src/shared/i18n'
import type { DashboardKpiItem, DashboardSnapshot } from '../src/shared/types'

interface MetricCardProps {
  card: DashboardKpiItem
  title: string
  note: string
  accent: string
  isSelected: boolean
  hasData: boolean
  estimated?: boolean
  unit?: string
  onSelect: () => void
  onOpenDetail: () => void
  onAsk?: () => void
}

afterEach(() => setLanguagePreference('zh-CN'))

async function createSnapshot(): Promise<DashboardSnapshot> {
  const cache = new AppCacheDb(':memory:')
  try {
    const service = new AnalyticsService({
      cache,
      getBoard: async () => ({ rows: [], warnings: [], lastSyncedAt: 0 }),
      getSessionRuntimeState: async () => null
    })
    return await service.getDashboardSnapshot({ range: 'week' })
  } finally {
    cache.close()
  }
}

interface ParsedTag {
  name: string
  attrs: string
  closing: boolean
  selfClosing: boolean
}

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source',
  'track', 'wbr', 'path', 'circle', 'line', 'rect', 'polygon', 'polyline'
])

function parseHtmlTags(html: string): ParsedTag[] {
  const tags: ParsedTag[] = []
  const re = /<(\/?)([a-zA-Z0-9-]+)([^>]*?)(\/?)>/g
  let match: RegExpExecArray | null
  while ((match = re.exec(html)) !== null) {
    const closing = match[1] === '/'
    const name = match[2].toLowerCase()
    const attrs = match[3] ?? ''
    const selfClosing = match[4] === '/' || (!closing && VOID_TAGS.has(name))
    tags.push({ name, attrs, closing, selfClosing })
  }
  return tags
}

function isInteractiveTag(tag: ParsedTag): boolean {
  if (tag.name === 'button' || tag.name === 'a' || tag.name === 'input' || tag.name === 'select' || tag.name === 'textarea') {
    return true
  }
  if (/\brole="button"/i.test(tag.attrs)) return true
  if (/\btabindex="0"/i.test(tag.attrs)) return true
  return false
}

function findNestedInteractiveViolations(html: string): string[] {
  const stack: Array<{ name: string; interactive: boolean; attrs: string }> = []
  const violations: string[] = []
  for (const tag of parseHtmlTags(html)) {
    if (tag.closing) {
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].name === tag.name) {
          stack.splice(i)
          break
        }
      }
      continue
    }
    const interactive = isInteractiveTag(tag)
    if (interactive) {
      const ancestor = [...stack].reverse().find(item => item.interactive)
      if (ancestor) {
        violations.push(`<${tag.name}${tag.attrs}> nested inside <${ancestor.name}${ancestor.attrs}>`)
      }
    }
    if (!tag.selfClosing) {
      stack.push({ name: tag.name, interactive, attrs: tag.attrs })
    }
  }
  return violations
}

interface ElementNode {
  element: ReactElement<Record<string, unknown>>
  parent: ElementNode | null
  children: ElementNode[]
}

function buildElementTree(node: ReactNode, parent: ElementNode | null = null): ElementNode[] {
  const result: ElementNode[] = []
  Children.forEach(node, child => {
    if (!isValidElement<Record<string, unknown>>(child)) return
    const wrapped: ElementNode = { element: child, parent, children: [] }
    wrapped.children = buildElementTree(child.props.children as ReactNode, wrapped)
    result.push(wrapped)
  })
  return result
}

function flattenNodes(roots: ElementNode[]): ElementNode[] {
  const all: ElementNode[] = []
  const visit = (nodes: ElementNode[]) => {
    for (const node of nodes) {
      all.push(node)
      visit(node.children)
    }
  }
  visit(roots)
  return all
}

function isFocusableElement(node: ElementNode): boolean {
  const { type, props } = node.element
  if (type === 'button' && !props.disabled) return true
  if (typeof props.tabIndex === 'number' && props.tabIndex >= 0) return true
  return false
}

function dispatchClick(target: ElementNode): void {
  let stopped = false
  let current: ElementNode | null = target
  while (current && !stopped) {
    const onClick = current.element.props.onClick as ((event: unknown) => void) | undefined
    if (onClick) {
      onClick({
        target,
        currentTarget: current,
        defaultPrevented: false,
        preventDefault() {},
        stopPropagation() { stopped = true }
      })
    }
    current = current.parent
  }
}

/**
 * Simulates browser keyboard activation on a focused DOM element:
 * 1. `keydown` bubbles from `target` through all ancestors.
 * 2. If `target` is a native `<button>` and `keydown` was not prevented,
 *    Enter and Space synthesize a native `click` on `target`.
 */
function dispatchKeyPress(target: ElementNode, key: string): { defaultPrevented: boolean } {
  let stopped = false
  let defaultPrevented = false
  let current: ElementNode | null = target
  while (current && !stopped) {
    const onKeyDown = current.element.props.onKeyDown as ((event: unknown) => void) | undefined
    if (onKeyDown) {
      onKeyDown({
        key,
        target,
        currentTarget: current,
        get defaultPrevented() { return defaultPrevented },
        preventDefault() { defaultPrevented = true },
        stopPropagation() { stopped = true }
      })
    }
    current = current.parent
  }

  if (
    target.element.type === 'button' &&
    !target.element.props.disabled &&
    (key === 'Enter' || key === ' ') &&
    !defaultPrevented
  ) {
    dispatchClick(target)
  }

  return { defaultPrevented }
}

const sampleCard: DashboardKpiItem = {
  id: 'task_ontime',
  title: '② 任务按时率',
  bigVal: '85%',
  deltaText: '+5%',
  sub: '目标 ≥85% · 按期 17 / 20',
  passed: true,
  deltaGood: true
}

describe('DashboardMetrics keyboard accessibility', () => {
  it.each(['zh-CN', 'en'] as const)(
    'renders metric cards with sibling native buttons and zero nested interactive elements in %s',
    async language => {
      setLanguagePreference(language)
      const snapshot = await createSnapshot()
      const { DashboardMetrics } = await vi.importActual<{
        DashboardMetrics: ComponentType<{ snapshot: DashboardSnapshot; onAsk?: (card: DashboardKpiItem) => void }>
      }>('../src/renderer/src/components/DashboardMetrics')

      const html = renderToStaticMarkup(createElement(DashboardMetrics, { snapshot, onAsk: vi.fn() }))

      expect(findNestedInteractiveViolations(html)).toEqual([])
      expect(html.match(/class="dashboard-metric"/g)).toHaveLength(7)
      expect(html.match(/<button type="button" class="metric-card-trigger"/g)).toHaveLength(7)
      expect(html.match(/<button type="button" class="metric-card-trigger" aria-pressed="true"/g)).toHaveLength(1)
      expect(html.match(/<button type="button" class="metric-card-trigger" aria-pressed="false"/g)).toHaveLength(6)
      expect(html.match(/aria-haspopup="dialog"/g)).toHaveLength(7)
      expect(html).not.toContain('role="button"')

      const detailLabel = language === 'en' ? 'Task on-time rate · Details' : '任务按时率 · 详细'
      const askLabel = language === 'en' ? 'Task on-time rate · Ask main chat' : '任务按时率 · 带入主会话'
      expect(html).toContain(`aria-label="${detailLabel}"`)
      expect(html).toContain(`aria-label="${askLabel}"`)
    }
  )

  it('activates inner Details and Ask buttons via Enter and Space without selecting the outer card', async () => {
    const { MetricCard } = await vi.importActual<{
      MetricCard: (props: MetricCardProps) => ReactElement
    }>('../src/renderer/src/components/DashboardMetrics')

    const onSelect = vi.fn()
    const onOpenDetail = vi.fn()
    const onAsk = vi.fn()

    const tree = buildElementTree(
      MetricCard({
        card: sampleCard,
        title: '任务按时率',
        note: '目标 ≥85% · 按期 17 / 20',
        accent: '#15803D',
        isSelected: false,
        hasData: true,
        onSelect,
        onOpenDetail,
        onAsk
      })
    )
    const nodes = flattenNodes(tree)
    const focusables = nodes.filter(isFocusableElement)

    // Tab focus order: card trigger -> Details -> Ask main chat
    expect(focusables).toHaveLength(3)
    const [cardTrigger, detailBtn, askBtn] = focusables
    expect(cardTrigger.element.type).toBe('button')
    expect(cardTrigger.element.props.className).toBe('metric-card-trigger')
    expect(cardTrigger.element.props['aria-pressed']).toBe(false)
    expect(detailBtn.element.props['aria-label']).toBe('任务按时率 · 详细')
    expect(detailBtn.element.props['aria-haspopup']).toBe('dialog')
    expect(askBtn.element.props['aria-label']).toBe('任务按时率 · 带入主会话')

    // Inner "详细" button: Enter & Space activate only onOpenDetail
    expect(dispatchKeyPress(detailBtn, 'Enter').defaultPrevented).toBe(false)
    expect(dispatchKeyPress(detailBtn, ' ').defaultPrevented).toBe(false)
    expect(onOpenDetail).toHaveBeenCalledTimes(2)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onAsk).not.toHaveBeenCalled()

    // Inner "带入主会话" button: Enter & Space activate only onAsk
    expect(dispatchKeyPress(askBtn, 'Enter').defaultPrevented).toBe(false)
    expect(dispatchKeyPress(askBtn, ' ').defaultPrevented).toBe(false)
    expect(onAsk).toHaveBeenCalledTimes(2)
    expect(onSelect).not.toHaveBeenCalled()
    expect(onOpenDetail).toHaveBeenCalledTimes(2)

    // Card trigger itself: Enter & Space select the metric card without triggering inner actions
    expect(dispatchKeyPress(cardTrigger, 'Enter').defaultPrevented).toBe(false)
    expect(dispatchKeyPress(cardTrigger, ' ').defaultPrevented).toBe(false)
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(onOpenDetail).toHaveBeenCalledTimes(2)
    expect(onAsk).toHaveBeenCalledTimes(2)

    // Non-activation keys do not trigger any callback
    dispatchKeyPress(cardTrigger, 'Tab')
    dispatchKeyPress(detailBtn, 'Escape')
    dispatchKeyPress(askBtn, 'ArrowRight')
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(onOpenDetail).toHaveBeenCalledTimes(2)
    expect(onAsk).toHaveBeenCalledTimes(2)
  })

  it('preserves mouse click behavior, selected state attributes, and optional Ask button rendering', async () => {
    const { MetricCard } = await vi.importActual<{
      MetricCard: (props: MetricCardProps) => ReactElement
    }>('../src/renderer/src/components/DashboardMetrics')

    const onSelect = vi.fn()
    const onOpenDetail = vi.fn()
    const onAsk = vi.fn()

    const withAskTree = buildElementTree(
      MetricCard({
        card: sampleCard,
        title: '任务按时率',
        note: '目标 ≥85% · 按期 17 / 20',
        accent: '#15803D',
        isSelected: true,
        hasData: true,
        onSelect,
        onOpenDetail,
        onAsk
      })
    )
    expect(withAskTree[0].element.props['data-active']).toBe('true')
    const [cardTrigger, detailBtn, askBtn] = flattenNodes(withAskTree).filter(isFocusableElement)
    expect(cardTrigger.element.props['aria-pressed']).toBe(true)

    dispatchClick(cardTrigger)
    expect(onSelect).toHaveBeenCalledTimes(1)
    expect(onOpenDetail).not.toHaveBeenCalled()
    expect(onAsk).not.toHaveBeenCalled()

    dispatchClick(detailBtn)
    expect(onOpenDetail).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledTimes(1)

    dispatchClick(askBtn)
    expect(onAsk).toHaveBeenCalledTimes(1)
    expect(onSelect).toHaveBeenCalledTimes(1)

    // Without onAsk prop, only card trigger and Details button are focusable
    const withoutAskTree = buildElementTree(
      MetricCard({
        card: sampleCard,
        title: '任务按时率',
        note: '目标 ≥85% · 按期 17 / 20',
        accent: '#15803D',
        isSelected: false,
        hasData: true,
        onSelect,
        onOpenDetail
      })
    )
    expect(withoutAskTree[0].element.props['data-active']).toBeUndefined()
    const focusablesWithoutAsk = flattenNodes(withoutAskTree).filter(isFocusableElement)
    expect(focusablesWithoutAsk).toHaveLength(2)
    expect(focusablesWithoutAsk[1].element.props['aria-label']).toBe('任务按时率 · 详细')
  })

  it('displays subtask peak concurrency from summary instead of session peak and omits the tool/model breakdown table in KPI detail modals', async () => {
    const snapshot = await createSnapshot()
    const calibrated: DashboardSnapshot = {
      ...snapshot,
      summary: {
        ...snapshot.summary,
        subConcurrencyPeak: 1
      },
      flow: {
        ...snapshot.flow,
        peakAgentConcurrency: 4
      }
    }
    const { DashboardMetrics } = await vi.importActual<{
      DashboardMetrics: ComponentType<{ snapshot: DashboardSnapshot }>
    }>('../src/renderer/src/components/DashboardMetrics')

    const html = renderToStaticMarkup(createElement(DashboardMetrics, { snapshot: calibrated }))
    expect(html).toContain('峰值 1×')
    expect(html).not.toContain('峰值 4×')

    const { Window } = await import('happy-dom')
    const { act } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const win = new Window()
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', win.document)
    vi.stubGlobal('HTMLElement', win.HTMLElement)
    vi.stubGlobal('Node', win.Node)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    const proto = win.HTMLDialogElement?.prototype as { showModal?: () => void; close?: () => void } | undefined
    if (proto && !proto.showModal) {
      proto.showModal = function (this: { open?: boolean }) { this.open = true }
    }
    if (proto && !proto.close) {
      proto.close = function (this: { open?: boolean }) { this.open = false }
    }

    const container = win.document.createElement('div')
    win.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)
    try {
      await act(async () => {
        root.render(createElement(DashboardMetrics, { snapshot: calibrated }))
      })
      for (const title of ['总 Token', '预估花费', '单任务平均 Token']) {
        const trigger = container.querySelector(`button[aria-label="${title} · 详细"]`) as { click: () => void } | null
        expect(trigger, `missing detail trigger for ${title}`).not.toBeNull()
        await act(async () => {
          trigger!.click()
        })
        const dialog = container.querySelector('dialog')
        expect(dialog?.textContent).toContain('指标口径')
        expect(dialog?.textContent).not.toContain('工具与模型明细')
      }
    } finally {
      await act(async () => {
        root.unmount()
      })
      vi.unstubAllGlobals()
    }
  })

  it('allows entering arbitrary valid target values (e.g. 200 min, 85%, 1.5x, 200 items) without HTML5 stepMismatch', async () => {
    const { Window } = await import('happy-dom')
    const { act } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const win = new Window()
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', win.document)
    vi.stubGlobal('HTMLElement', win.HTMLElement)
    vi.stubGlobal('Node', win.Node)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)

    // Polyfill dialog.showModal/close in happy-dom
    const proto = win.HTMLDialogElement?.prototype as { showModal?: () => void; close?: () => void } | undefined
    if (proto && !proto.showModal) {
      proto.showModal = function (this: { open?: boolean }) { this.open = true }
    }
    if (proto && !proto.close) {
      proto.close = function (this: { open?: boolean }) { this.open = false }
    }

    const hasHtml5StepMismatch = (value: number, min: number, step: number): boolean => {
      // WHATWG HTML5 number input step base is `min` when present:
      // valid iff `(value - min) / step` is an integer (within decimal precision).
      const scale = Math.round(1 / Math.min(step, 1))
      const diffScaled = Math.round((value - min) * scale)
      const stepScaled = Math.round(step * scale)
      return diffScaled % stepScaled !== 0
    }

    const snapshot = await createSnapshot()
    const { DashboardMetrics } = await vi.importActual<{
      DashboardMetrics: ComponentType<{ snapshot: DashboardSnapshot }>
    }>('../src/renderer/src/components/DashboardMetrics')

    const container = win.document.createElement('div')
    win.document.body.appendChild(container)
    const root = createRoot(container as unknown as Element)

    try {
      await act(async () => {
        root.render(createElement(DashboardMetrics, { snapshot }))
      })

      const cases: Array<{ label: string; validValues: number[] }> = [
        { label: '任务交付 · 详细', validValues: [1, 10, 200, 5000] },
        { label: '任务按时率 · 详细', validValues: [1, 80, 85, 90, 95, 100] },
        { label: '任务平均耗时 · 详细', validValues: [1, 55, 60, 120, 180, 200, 1440] },
        { label: '平均并行度 · 详细', validValues: [0.1, 1, 1.5, 2, 3.5, 4.5, 50] }
      ]

      for (const { label, validValues } of cases) {
        const openBtn = container.querySelector(`button[aria-label="${label}"]`)
        expect(openBtn, `missing button ${label}`).not.toBeNull()
        await act(async () => {
          ;(openBtn as unknown as { click: () => void }).click()
        })

        const inputs = Array.from(container.querySelectorAll('dialog input[type="number"]'))
        expect(inputs.length, `expected number inputs for ${label}`).toBeGreaterThan(0)

        for (const input of inputs) {
          const min = Number(input.getAttribute('min'))
          const max = Number(input.getAttribute('max'))
          const step = Number(input.getAttribute('step'))
          expect(Number.isFinite(min) && Number.isFinite(max) && Number.isFinite(step)).toBe(true)
          for (const val of validValues) {
            expect(val).toBeGreaterThanOrEqual(min)
            expect(val).toBeLessThanOrEqual(max)
            expect(
              hasHtml5StepMismatch(val, min, step),
              `${label}: value ${val} triggers HTML5 stepMismatch with min=${min}, step=${step}`
            ).toBe(false)
          }
        }

        const closeBtn = container.querySelector('dialog button[aria-label="关闭"]')
        await act(async () => {
          ;(closeBtn as unknown as { click: () => void } | null)?.click()
        })
      }
    } finally {
      await act(async () => {
        root.unmount()
      })
      vi.unstubAllGlobals()
    }
  })
})
