import { Children, createElement, isValidElement, useState, type ComponentProps, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import type { CalendarEventAutomation } from '../src/shared/types'

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof import('react')>()
  return { ...react, useState: vi.fn(react.useState) }
})

const { AgentLauncherPicker } = await vi.importActual<{
  AgentLauncherPicker: (props: Record<string, unknown>) => ReactNode
}>('../src/renderer/src/components/AgentLauncherPicker')

function findInput(node: ReactNode): ComponentProps<'input'> | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<ComponentProps<'input'>>(child)) continue
    if (child.type === 'input') return child.props
    const input = findInput(child.props.children)
    if (input) return input
  }
}

type Selection = Pick<CalendarEventAutomation, 'agentTool' | 'agentModel' | 'agentEffort'>
const none: Selection = { agentTool: null, agentModel: null, agentEffort: null }
const selected: Selection = { agentTool: 'codex', agentModel: 'beta', agentEffort: 'high' }

function openSearch(query: string, value = none) {
  const onChange = vi.fn()
  const setOpen = vi.fn()
  // Server rendering has no layout effects. Start with the popover open and positioned.
  vi.mocked(useState)
    .mockReturnValueOnce([true, setOpen])
    .mockReturnValueOnce([query, vi.fn()])
    .mockReturnValueOnce(['codex', vi.fn()])
    .mockReturnValueOnce([false, vi.fn()])
    .mockReturnValueOnce([{ top: 0, left: 0, width: 430 }, vi.fn()])

  let input: ComponentProps<'input'> | undefined
  function Capture() {
    const picker = AgentLauncherPicker({
      options: [{
        tool: 'codex', label: 'Codex', enabled: true, detected: true, models: ['alpha', 'beta'],
        defaultModel: 'alpha', supportsEffort: true, effortLevels: ['default', 'high']
      }],
      value,
      onChange
    })
    input = findInput(picker)
    return picker
  }
  const html = renderToStaticMarkup(createElement(Capture))
  function pressKey(overrides = {}) {
    if (!input) throw new Error('Agent search input missing')
    const event = Object.assign(new Event('keydown', { cancelable: true }), {
      key: 'Enter', nativeEvent: {}, stopPropagation: vi.fn(), ...overrides
    })
    input.onKeyDown?.(event as unknown as React.KeyboardEvent<HTMLInputElement>)
    return event
  }
  return { html, setOpen, onChange, pressKey }
}

describe('agent search inside the calendar form', () => {
  it.each([none, selected])('prevents implicit submission on no match with selection %j', (value) => {
    const search = openSearch('zzz-no-match', value)
    expect(search.html).toContain('未找到匹配的智能体或模型')
    const event = search.pressKey()
    expect(event.defaultPrevented).toBe(true)
    expect(event.stopPropagation).toHaveBeenCalledOnce()
    expect(search.onChange).not.toHaveBeenCalled()
    expect(search.setOpen).not.toHaveBeenCalled()
  })

  it.each([
    { query: '', repeat: false },
    { query: 'codex', repeat: false },
    { query: 'beta', repeat: true }
  ])('ignores empty or ambiguous searches and repeated Enter (%j)', ({ query, repeat }) => {
    const search = openSearch(query)
    expect(search.pressKey({ repeat }).defaultPrevented).toBe(true)
    expect(search.onChange).not.toHaveBeenCalled()
    expect(search.setOpen).not.toHaveBeenCalled()
  })

  it('selects a single matching model without submitting the calendar form', () => {
    const search = openSearch('beta')
    expect(search.pressKey().defaultPrevented).toBe(true)
    expect(search.onChange).toHaveBeenCalledExactlyOnceWith({
      agentTool: 'codex', agentModel: 'beta', agentEffort: 'default'
    })
    expect(search.setOpen).toHaveBeenCalledWith(false)
  })

  it('confirms the checked result among multiple matches and keeps its effort', () => {
    const search = openSearch('codex', selected)
    expect(search.pressKey().defaultPrevented).toBe(true)
    expect(search.onChange).toHaveBeenCalledExactlyOnceWith(selected)
    expect(search.setOpen).toHaveBeenCalledWith(false)
  })

  it.each([
    { metaKey: true }, { ctrlKey: true }, { key: 'Tab' },
    { nativeEvent: { isComposing: true } }, { nativeEvent: { keyCode: 229 } }
  ])('leaves explicit save shortcuts, navigation and IME input alone (%j)', (overrides) => {
    const search = openSearch('beta')
    const event = search.pressKey(overrides)
    expect(event.defaultPrevented).toBe(false)
    expect(event.stopPropagation).not.toHaveBeenCalled()
    expect(search.onChange).not.toHaveBeenCalled()
    expect(search.setOpen).not.toHaveBeenCalled()
  })

  it('filters effort options per model and resets incompatible effort on model selection', () => {
    const onChange = vi.fn()
    const setOpen = vi.fn()
    vi.mocked(useState)
      .mockReturnValueOnce([true, setOpen])
      .mockReturnValueOnce(['', vi.fn()])
      .mockReturnValueOnce(['agy', vi.fn()])
      .mockReturnValueOnce([false, vi.fn()])
      .mockReturnValueOnce([{ top: 0, left: 0, width: 430 }, vi.fn()])

    const agyOption = {
      tool: 'agy',
      label: 'AGY',
      enabled: true,
      detected: true,
      models: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator-neon'],
      defaultModel: 'gemini-4-neon',
      supportsEffort: true,
      effortLevels: ['default', 'low', 'medium', 'high', 'xhigh'],
      modelEffortLevels: {
        'gemini-4-neon': ['default', 'low', 'medium', 'high', 'xhigh'],
        'gemini-4-carbon': ['default', 'low', 'medium', 'high'],
        'gemini-pro-orchestrator-neon': ['default']
      }
    }

    const buttons: Array<{ text: string; onClick?: () => void }> = []
    function collectButtons(node: ReactNode): void {
      for (const child of Children.toArray(node)) {
        if (!isValidElement<ComponentProps<'button'>>(child)) continue
        if (child.type === 'button') {
          const text = renderToStaticMarkup(child)
          buttons.push({ text, onClick: child.props.onClick as (() => void) | undefined })
        }
        collectButtons(child.props.children)
      }
    }

    function Capture() {
      const picker = AgentLauncherPicker({
        options: [agyOption],
        value: { agentTool: 'agy', agentModel: 'gemini-4-carbon', agentEffort: 'xhigh' },
        onChange
      })
      collectButtons(picker)
      return picker
    }

    const html = renderToStaticMarkup(createElement(Capture))
    // gemini-4-carbon does not support xhigh
    expect(html).toContain('>高<')
    expect(html).not.toContain('>极高<')

    // Selecting gemini-pro-orchestrator-neon resets incompatible effort to default and closes popover
    const orchBtn = buttons.find((b) => b.text.includes('gemini-pro-orchestrator-neon'))
    expect(orchBtn).toBeDefined()
    orchBtn?.onClick?.()
    expect(onChange).toHaveBeenCalledWith({
      agentTool: 'agy',
      agentModel: 'gemini-pro-orchestrator-neon',
      agentEffort: 'default'
    })
    expect(setOpen).toHaveBeenCalledWith(false)

    // Verify orchestrator hint localizes cleanly in both zh-CN and en
    try {
      for (const [lang, expected] of [
        ['zh-CN', '该模型不支持调整推理强度'],
        ['en', 'This model does not support custom reasoning effort']
      ] as const) {
        setLanguagePreference(lang)
        vi.mocked(useState)
          .mockReturnValueOnce([true, vi.fn()])
          .mockReturnValueOnce(['', vi.fn()])
          .mockReturnValueOnce(['agy', vi.fn()])
          .mockReturnValueOnce([false, vi.fn()])
          .mockReturnValueOnce([{ top: 0, left: 0, width: 430 }, vi.fn()])
        const orchHtml = renderToStaticMarkup(
          createElement(AgentLauncherPicker as unknown as (p: Record<string, unknown>) => ReactNode, {
            options: [agyOption],
            value: { agentTool: 'agy', agentModel: 'gemini-pro-orchestrator-neon', agentEffort: 'default' },
            onChange: vi.fn()
          })
        )
        expect(orchHtml).toContain(expected)
        if (lang === 'en') {
          expect(orchHtml).not.toMatch(/\p{Script=Han}/u)
        }
      }
    } finally {
      setLanguagePreference('system')
    }
  })
})
