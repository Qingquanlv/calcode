import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import {
  attachModalFocusTrap,
  getAppModalState,
  getFocusableElements,
  resolveReturnFocusTarget,
  trapDialogTabKey
} from '../src/renderer/src/utils/dialog-focus'

type Listener = (event: FakeEvent) => void

class FakeEvent {
  type: string
  key: string
  shiftKey: boolean
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  isComposing: boolean
  defaultPrevented = false
  propagationStopped = false
  target: FakeElement | null

  constructor(
    type: string,
    init: {
      key?: string
      shiftKey?: boolean
      metaKey?: boolean
      ctrlKey?: boolean
      altKey?: boolean
      isComposing?: boolean
      target?: FakeElement | null
    } = {}
  ) {
    this.type = type
    this.key = init.key ?? ''
    this.shiftKey = Boolean(init.shiftKey)
    this.metaKey = Boolean(init.metaKey)
    this.ctrlKey = Boolean(init.ctrlKey)
    this.altKey = Boolean(init.altKey)
    this.isComposing = Boolean(init.isComposing)
    this.target = init.target ?? null
  }

  preventDefault() {
    this.defaultPrevented = true
  }

  stopPropagation() {
    this.propagationStopped = true
  }
}

class FakeElement {
  tagName: string
  ownerDocument: FakeDocument
  parentElement: FakeElement | null = null
  children: FakeElement[] = []
  attributes = new Map<string, string>()
  disabled = false
  hidden = false
  tabIndex: number
  isConnected = true
  private _inert = false
  private listeners = new Map<string, Set<Listener>>()
  onClick?: () => void

  constructor(tagName: string, doc: FakeDocument, attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase()
    this.ownerDocument = doc
    this.tabIndex = this.tagName === 'BUTTON' ? 0 : -1
    for (const [k, v] of Object.entries(attrs)) {
      this.setAttribute(k, v)
    }
  }

  get inert(): boolean {
    return this._inert
  }

  set inert(value: boolean) {
    this._inert = Boolean(value)
    if (this._inert) {
      this.attributes.set('inert', '')
      // Match Chromium focus fixup: making an ancestor inert clears focus inside it.
      if (this.ownerDocument.activeElement && this.contains(this.ownerDocument.activeElement)) {
        this.ownerDocument.activeElement = this.ownerDocument.body
      }
    } else {
      this.attributes.delete('inert')
    }
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value)
    if (name === 'tabindex') this.tabIndex = Number(value)
    if (name === 'inert') this.inert = true
  }

  removeAttribute(name: string) {
    this.attributes.delete(name)
    if (name === 'inert') this.inert = false
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name)
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this
    child.isConnected = this.isConnected
    this.children.push(child)
    return child
  }

  contains(node: FakeElement | null): boolean {
    let cur: FakeElement | null = node
    while (cur) {
      if (cur === this) return true
      cur = cur.parentElement
    }
    return false
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this
    while (cur) {
      if (cur.matches(selector)) return cur
      cur = cur.parentElement
    }
    return null
  }

  matches(selector: string): boolean {
    if (selector === '[inert]') return this._inert || this.attributes.has('inert')
    if (selector === '[aria-hidden="true"]') return this.attributes.get('aria-hidden') === 'true'
    return false
  }

  checkVisibility(): boolean {
    let cur: FakeElement | null = this
    while (cur) {
      if (cur.hidden) return false
      cur = cur.parentElement
    }
    return true
  }

  querySelectorAll(_selector: string): FakeElement[] {
    const result: FakeElement[] = []
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        const isButton = child.tagName === 'BUTTON' && !child.disabled
        const hasFocusableTabIndex =
          child.hasAttribute('tabindex') && Number(child.getAttribute('tabindex')) >= 0
        if (isButton || hasFocusableTabIndex) {
          result.push(child)
        }
        walk(child)
      }
    }
    walk(this)
    return result
  }

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener)
  }

  focus(_options?: { preventScroll?: boolean }): void {
    if (!this.isConnected || this.disabled || this.hidden || this.closest('[inert]')) return
    const isFocusable = this.tagName === 'BUTTON' || this.hasAttribute('tabindex')
    if (!isFocusable) return
    this.ownerDocument.activeElement = this
    this.ownerDocument.dispatchEvent(new FakeEvent('focusin', { target: this }))
  }

  click(): void {
    if (this.disabled || this.closest('[inert]')) return
    this.onClick?.()
  }
}

class FakeDocument {
  documentElement: FakeElement
  body: FakeElement
  activeElement: FakeElement | null
  private listeners = new Map<string, Set<Listener>>()

  constructor() {
    this.documentElement = new FakeElement('html', this)
    this.body = new FakeElement('body', this)
    this.documentElement.appendChild(this.body)
    this.activeElement = this.body
  }

  addEventListener(type: string, listener: Listener) {
    let set = this.listeners.get(type)
    if (!set) {
      set = new Set()
      this.listeners.set(type, set)
    }
    set.add(listener)
  }

  removeEventListener(type: string, listener: Listener) {
    this.listeners.get(type)?.delete(listener)
  }

  dispatchEvent(event: FakeEvent) {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) {
      listener(event)
    }
  }

  pressKey(key: string, init: { shiftKey?: boolean } = {}) {
    const target = this.activeElement ?? this.body
    const event = new FakeEvent('keydown', { key, shiftKey: init.shiftKey, target })
    this.dispatchEvent(event)
    if (!event.defaultPrevented && key === 'Enter' && target.tagName === 'BUTTON') {
      target.click()
    }
    return event
  }
}

function buildAppFixture() {
  const doc = new FakeDocument()
  const titlebar = new FakeElement('div', doc)
  const assistantToggle = new FakeElement('button', doc, { 'aria-label': '展开右侧助手栏' })
  titlebar.appendChild(assistantToggle)

  const workspace = new FakeElement('div', doc)
  const nav = new FakeElement('nav', doc, { 'aria-label': '主导航' })
  const calendarNavBtn = new FakeElement('button', doc, {
    'aria-label': '日历',
    'aria-current': 'page',
    'data-nav-section': 'calendar'
  })
  const tasksNavBtn = new FakeElement('button', doc, {
    'aria-label': '任务',
    'data-nav-section': 'tasks'
  })
  nav.appendChild(calendarNavBtn)
  nav.appendChild(tasksNavBtn)
  workspace.appendChild(nav)

  const dialog = new FakeElement('div', doc, {
    role: 'dialog',
    'aria-modal': 'true',
    tabindex: '-1'
  })
  const skipBtn = new FakeElement('button', doc, { 'data-calendar-pull-action': 'skip' })
  const confirmBtn = new FakeElement('button', doc, { 'data-calendar-pull-action': 'confirm' })
  dialog.appendChild(skipBtn)
  dialog.appendChild(confirmBtn)

  doc.body.appendChild(titlebar)
  doc.body.appendChild(workspace)
  doc.body.appendChild(dialog)

  return {
    doc,
    titlebar,
    assistantToggle,
    workspace,
    calendarNavBtn,
    tasksNavBtn,
    dialog,
    skipBtn,
    confirmBtn
  }
}

afterEach(() => setLanguagePreference('zh-CN'))

describe('calendar pull confirmation modal focus trap & accessibility', () => {
  it('moves initial focus into the dialog on "暂不拉取", traps Tab/Shift+Tab between the two options, and blocks background interaction', () => {
    const fixture = buildAppFixture()
    const onSelectSection = vi.fn()
    const onDecision = vi.fn()
    fixture.tasksNavBtn.onClick = () => onSelectSection('tasks')
    fixture.skipBtn.onClick = () => onDecision('skipped')
    fixture.confirmBtn.onClick = () => onDecision('confirmed')

    // User activates the "日历" navigation item before the modal opens.
    fixture.calendarNavBtn.focus()
    expect(fixture.doc.activeElement).toBe(fixture.calendarNavBtn)

    // Opening the modal marks titlebar and workspace (including sidebar) inert & aria-hidden.
    fixture.titlebar.inert = true
    fixture.titlebar.setAttribute('aria-hidden', 'true')
    fixture.workspace.inert = true
    fixture.workspace.setAttribute('aria-hidden', 'true')

    const detach = attachModalFocusTrap({
      dialog: fixture.dialog,
      initialFocus: fixture.skipBtn,
      fallbackReturnFocus: () => fixture.calendarNavBtn,
      onEscape: () => onDecision('skipped'),
      doc: fixture.doc
    })

    // 1. Focus moves into the dialog onto "暂不拉取" immediately.
    expect(fixture.doc.activeElement).toBe(fixture.skipBtn)

    // 2. Background controls (sidebar nav & titlebar toggle) cannot receive focus while open.
    fixture.tasksNavBtn.focus()
    expect(fixture.doc.activeElement).toBe(fixture.skipBtn)
    fixture.assistantToggle.focus()
    expect(fixture.doc.activeElement).toBe(fixture.skipBtn)

    // 3. Tab cycles strictly between "暂不拉取" <-> "确认拉取".
    const tab1 = fixture.doc.pressKey('Tab')
    expect(tab1.defaultPrevented).toBe(true)
    expect(fixture.doc.activeElement).toBe(fixture.confirmBtn)

    const tab2 = fixture.doc.pressKey('Tab')
    expect(tab2.defaultPrevented).toBe(true)
    expect(fixture.doc.activeElement).toBe(fixture.skipBtn)

    // 4. Shift+Tab cycles backward cleanly.
    const shiftTab1 = fixture.doc.pressKey('Tab', { shiftKey: true })
    expect(shiftTab1.defaultPrevented).toBe(true)
    expect(fixture.doc.activeElement).toBe(fixture.confirmBtn)

    const shiftTab2 = fixture.doc.pressKey('Tab', { shiftKey: true })
    expect(shiftTab2.defaultPrevented).toBe(true)
    expect(fixture.doc.activeElement).toBe(fixture.skipBtn)

    // 5. Pressing Enter activates the focused modal option, never switching pages via sidebar.
    fixture.doc.pressKey('Enter')
    expect(onDecision).toHaveBeenCalledWith('skipped')
    expect(onSelectSection).not.toHaveBeenCalled()

    // 6. Closing the modal restores background interactivity and returns focus to the Calendar nav item.
    fixture.titlebar.inert = false
    fixture.titlebar.removeAttribute('aria-hidden')
    fixture.workspace.inert = false
    fixture.workspace.removeAttribute('aria-hidden')
    detach()
    expect(fixture.doc.activeElement).toBe(fixture.calendarNavBtn)
  })

  it('closes on Escape and returns focus to the Calendar nav trigger', () => {
    const fixture = buildAppFixture()
    const onDecision = vi.fn()
    fixture.calendarNavBtn.focus()

    fixture.workspace.inert = true
    const detach = attachModalFocusTrap({
      dialog: fixture.dialog,
      initialFocus: fixture.skipBtn,
      fallbackReturnFocus: () => fixture.calendarNavBtn,
      onEscape: () => {
        onDecision('skipped')
        fixture.workspace.inert = false
        detach()
      },
      doc: fixture.doc
    })

    expect(fixture.doc.activeElement).toBe(fixture.skipBtn)
    const esc = fixture.doc.pressKey('Escape')
    expect(esc.defaultPrevented).toBe(true)
    expect(onDecision).toHaveBeenCalledWith('skipped')
    expect(fixture.doc.activeElement).toBe(fixture.calendarNavBtn)
  })

  it('restores focus to the Calendar nav trigger after selecting "确认拉取" even when previousFocus was lost', () => {
    const fixture = buildAppFixture()
    const onDecision = vi.fn()
    fixture.confirmBtn.onClick = () => {
      onDecision('confirmed')
      fixture.workspace.inert = false
      detach()
    }

    // Simulate direct Calendar load or unmounted trigger where activeElement starts on body.
    fixture.doc.activeElement = fixture.doc.body
    fixture.workspace.inert = true
    const detach = attachModalFocusTrap({
      dialog: fixture.dialog,
      initialFocus: fixture.skipBtn,
      fallbackReturnFocus: () => fixture.calendarNavBtn,
      onEscape: () => onDecision('skipped'),
      doc: fixture.doc
    })

    fixture.doc.pressKey('Tab')
    expect(fixture.doc.activeElement).toBe(fixture.confirmBtn)
    fixture.doc.pressKey('Enter')

    expect(onDecision).toHaveBeenCalledWith('confirmed')
    expect(fixture.doc.activeElement).toBe(fixture.calendarNavBtn)
  })

  it('pulls stray focusin events outside the dialog back into the dialog while open', () => {
    const fixture = buildAppFixture()
    const strayButton = new FakeElement('button', fixture.doc)
    fixture.doc.body.appendChild(strayButton)

    const detach = attachModalFocusTrap({
      dialog: fixture.dialog,
      initialFocus: fixture.skipBtn,
      fallbackReturnFocus: () => fixture.calendarNavBtn,
      onEscape: vi.fn(),
      doc: fixture.doc
    })

    expect(fixture.doc.activeElement).toBe(fixture.skipBtn)
    // Simulate a stray focus attempt outside the inert region.
    strayButton.focus()
    expect(fixture.doc.activeElement).toBe(fixture.skipBtn)

    detach()
  })

  it('excludes disabled or inert controls from focusable elements and resolves return target safely', () => {
    const fixture = buildAppFixture()
    fixture.confirmBtn.disabled = true
    expect(getFocusableElements(fixture.dialog)).toEqual([fixture.skipBtn])

    const tabEvent = new FakeEvent('keydown', { key: 'Tab', target: fixture.skipBtn })
    expect(trapDialogTabKey(tabEvent, fixture.dialog, fixture.skipBtn)).toBe(fixture.skipBtn)

    const detached = new FakeElement('button', fixture.doc)
    detached.isConnected = false
    expect(resolveReturnFocusTarget(detached, fixture.calendarNavBtn, fixture.dialog)).toBe(
      fixture.calendarNavBtn
    )
  })

  it('restores direct previousFocus without fallback and recovers Tab/Shift+Tab from dialog container', async () => {
    const fixture = buildAppFixture()
    fixture.calendarNavBtn.focus()
    expect(fixture.doc.activeElement).toBe(fixture.calendarNavBtn)

    // Attach before inert clears activeElement so previousFocus is captured directly.
    const detach = attachModalFocusTrap({
      dialog: fixture.dialog,
      initialFocus: fixture.skipBtn,
      onEscape: vi.fn(),
      doc: fixture.doc
    })
    expect(fixture.doc.activeElement).toBe(fixture.skipBtn)

    // If focus lands on the dialog container itself, Tab enters first option and Shift+Tab enters last.
    fixture.dialog.focus()
    expect(fixture.doc.activeElement).toBe(fixture.dialog)
    fixture.doc.pressKey('Tab')
    expect(fixture.doc.activeElement).toBe(fixture.skipBtn)

    fixture.dialog.focus()
    fixture.doc.pressKey('Tab', { shiftKey: true })
    expect(fixture.doc.activeElement).toBe(fixture.confirmBtn)

    // Even if background is still inert at the exact moment detach runs, microtask restores focus once un-inerted.
    fixture.workspace.inert = true
    detach()
    fixture.workspace.inert = false
    await Promise.resolve()
    expect(fixture.doc.activeElement).toBe(fixture.calendarNavBtn)
  })

  it('computes app-level modal blocking state so background stays inert when calendar pull confirmation is pending', () => {
    expect(
      getAppModalState({
        activeSection: 'calendar',
        calendarPullDecision: 'pending',
        isSettingsOpen: false,
        hasBindModal: false
      })
    ).toEqual({
      isCalendarPullConfirmOpen: true,
      isAppModalOpen: true
    })

    expect(
      getAppModalState({
        activeSection: 'tasks',
        calendarPullDecision: 'pending',
        isSettingsOpen: false,
        hasBindModal: false
      })
    ).toEqual({
      isCalendarPullConfirmOpen: false,
      isAppModalOpen: false
    })

    expect(
      getAppModalState({
        activeSection: 'calendar',
        calendarPullDecision: 'skipped',
        isSettingsOpen: false,
        hasBindModal: false
      })
    ).toEqual({
      isCalendarPullConfirmOpen: false,
      isAppModalOpen: false
    })
  })

  it('renders accessible dialog semantics in Chinese and English and exposes Calendar nav target', async () => {
    const { CalendarPullConfirmModal } = await vi.importActual<{
      CalendarPullConfirmModal: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarPullConfirmModal')
    const { AppSidebar } = await vi.importActual<{
      AppSidebar: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/AppSidebar')

    const zh = renderToStaticMarkup(
      createElement(CalendarPullConfirmModal, {
        isOpen: true,
        onDecision: vi.fn()
      })
    )
    expect(zh).toContain('role="dialog"')
    expect(zh).toContain('aria-modal="true"')
    expect(zh).toContain('aria-labelledby=')
    expect(zh).toContain('aria-describedby=')
    expect(zh).toContain('是否拉取 macOS 日历？')
    expect(zh).toContain('暂不拉取')
    expect(zh).toContain('确认拉取')

    setLanguagePreference('en')
    const en = renderToStaticMarkup(
      createElement(CalendarPullConfirmModal, {
        isOpen: true,
        onDecision: vi.fn()
      })
    )
    expect(en).toContain('Load events from Mac Calendar?')
    expect(en).toContain('Not now')
    expect(en).toContain('Load events')

    const closed = renderToStaticMarkup(
      createElement(CalendarPullConfirmModal, {
        isOpen: false,
        onDecision: vi.fn()
      })
    )
    expect(closed).toBe('')

    const sidebar = renderToStaticMarkup(
      createElement(AppSidebar, {
        activeSection: 'calendar',
        collapsed: false,
        needsHumanCount: 0,
        onSelectSection: vi.fn(),
        onToggleCollapse: vi.fn(),
        onOpenSettings: vi.fn()
      })
    )
    expect(sidebar).toContain('data-nav-section="calendar"')
  })
})
