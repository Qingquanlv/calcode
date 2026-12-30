// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLElement as HappyHtmlElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLanguagePreference } from '../src/shared/i18n'
import { isMacPlatform } from '../src/shared/platform'
import type { AgentEffortLevel, AgentLaunchOption, LlmProviderConfig } from '../src/shared/types'

declare const window: Window
const { document, KeyboardEvent, MouseEvent } = window

const SAMPLE_PROVIDERS: LlmProviderConfig[] = [
  {
    id: 'prov-ds',
    name: 'DeepSeek',
    presetId: 'deepseek',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    enabled: true,
    hasApiKey: true,
    authMode: 'api-key'
  }
]

const SAMPLE_AGENTS: AgentLaunchOption[] = [
  {
    tool: 'codex',
    label: 'Codex',
    enabled: true,
    detected: true,
    models: ['gpt-6.3-astra', 'gpt-6.2-astra'],
    defaultModel: 'gpt-6.3-astra',
    supportsEffort: true,
    effortLevels: ['default', 'low', 'medium', 'high', 'xhigh']
  },
  {
    tool: 'claude-code',
    label: 'Claude Code',
    enabled: true,
    detected: true,
    models: ['sonnet', 'opus'],
    defaultModel: 'sonnet',
    supportsEffort: true,
    effortLevels: ['default', 'low', 'medium', 'high', 'xhigh', 'max']
  },
  {
    tool: 'agy',
    label: 'AGY CLI',
    enabled: true,
    detected: true,
    models: ['gemini-4-neon', 'gemini-4-carbon'],
    defaultModel: 'gemini-4-neon',
    supportsEffort: true,
    effortLevels: ['default', 'low', 'medium', 'high', 'xhigh'],
    modelEffortLevels: {
      'gemini-4-neon': ['default', 'low', 'medium', 'high', 'xhigh'],
      'gemini-4-carbon': ['default', 'low', 'medium', 'high']
    }
  },
  {
    tool: 'opencode',
    label: 'OpenCode',
    enabled: true,
    detected: true,
    models: ['opencode/big-pickle'],
    defaultModel: 'opencode/big-pickle',
    supportsEffort: false,
    effortLevels: []
  },
  {
    tool: 'deepseek-harness',
    label: 'DeepSeek Harness',
    enabled: true,
    detected: true,
    models: [],
    defaultModel: '',
    supportsEffort: false,
    effortLevels: []
  }
]

async function loadComponent(name: string): Promise<ComponentType<Record<string, unknown>>> {
  const mod = await vi.importActual<Record<string, ComponentType<Record<string, unknown>>>>(
    `../src/renderer/src/components/${name}`
  )
  return mod[name]
}

describe('LlmModelPickerPopover & LlmEffortPickerPopover', () => {
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLanguagePreference('zh-CN')
    window.localStorage.clear()
    root = createRoot(document.body.appendChild(document.createElement('div')))
  })

  afterEach(() => {
    act(() => root.unmount())
    document.body.replaceChildren()
    window.localStorage.clear()
    setLanguagePreference('system')
    vi.unstubAllGlobals()
  })

  it('renders real brand SVG mask icons (not generic Terminal icons) for local CLI agents across trigger, rail, and headers', async () => {
    const LlmModelPickerPopover = await loadComponent('LlmModelPickerPopover')
    await act(async () => {
      root.render(
        createElement(LlmModelPickerPopover, {
          providers: SAMPLE_PROVIDERS,
          agentOptions: SAMPLE_AGENTS,
          selectedProviderId: 'agent:codex',
          selectedModel: 'gpt-6.3-astra',
          onSelect: vi.fn(),
          onAddProvider: vi.fn()
        })
      )
    })

    const trigger = document.querySelector('button[aria-expanded]') as HTMLButtonElement
    expect(trigger).toBeTruthy()
    // Trigger uses ProviderBrandIcon mask span for Codex instead of a boxed text badge
    const triggerBrandIcon = trigger.querySelector('span[aria-hidden="true"]') as HappyHtmlElement | null
    expect(triggerBrandIcon).toBeTruthy()
    expect(triggerBrandIcon?.getAttribute('style') ?? '').toContain('url(')

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    // None of the left rail buttons should render lucide's Terminal icon
    expect(document.querySelector('svg.lucide-terminal')).toBeNull()

    // Every local CLI rail button should render its real brand mask icon (Codex, Claude, AGY CLI, OpenCode, DSH)
    for (const label of ['Codex', 'Claude Code', 'AGY CLI', 'OpenCode', 'DeepSeek Harness']) {
      const railBtn = document.querySelector(`button[title="${label} · 本地 CLI"]`)
      expect(railBtn, `rail button for ${label}`).toBeTruthy()
      const iconSpan = railBtn?.querySelector('span[aria-hidden="true"]') as HappyHtmlElement | null
      expect(iconSpan, `brand icon span for ${label}`).toBeTruthy()
      expect(iconSpan?.getAttribute('style') ?? '').toContain('url(')
    }
  })

  it('renders OpenChamber-style effort selector, respects per-model effort levels, and cycles on Cmd+Shift+T', async () => {
    const LlmEffortPickerPopover = await loadComponent('LlmEffortPickerPopover')
    const onSelect = vi.fn<(effort: AgentEffortLevel) => void>()

    // 1. Codex shows `/ 默认` and opens `思考` popover with low/medium/high/xhigh
    await act(async () => {
      root.render(
        createElement(LlmEffortPickerPopover, {
          agentOptions: SAMPLE_AGENTS,
          selectedProviderId: 'agent:codex',
          selectedModel: 'gpt-6.3-astra',
          selectedEffort: 'default',
          shortcutEnabled: true,
          onSelect
        })
      )
    })

    const trigger = document.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement
    expect(trigger).toBeTruthy()
    expect(trigger.textContent?.trim()).toBe('默认')

    await act(async () => {
      trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })

    const listbox = document.querySelector('[role="listbox"]')
    expect(listbox).toBeTruthy()
    expect(listbox?.textContent).toContain('思考')
    expect(listbox?.textContent).toContain(isMacPlatform() ? '⌘ + ⇧ + T 切换' : 'Ctrl + Shift + T 切换')
    const optionTexts = [...document.querySelectorAll('[role="option"]')].map((el) => el.textContent?.trim())
    expect(optionTexts).toEqual(['默认', 'low', 'medium', 'high', 'xhigh'])

    // Clicking `high` notifies parent and closes popover
    const highOpt = [...document.querySelectorAll('[role="option"]')].find(
      (el) => el.textContent?.trim() === 'high'
    ) as HTMLButtonElement
    await act(async () => {
      highOpt.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onSelect).toHaveBeenCalledWith('high')
    expect(document.querySelector('[role="listbox"]')).toBeNull()

    // 2. Global Cmd+Shift+T cycles from current effort (`default` -> `low`)
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 't', metaKey: true, shiftKey: true, bubbles: true })
      )
    })
    expect(onSelect).toHaveBeenLastCalledWith('low')

    // 3. Per-model effort levels: AGY gemini-4-carbon omits `xhigh`
    await act(async () => {
      root.render(
        createElement(LlmEffortPickerPopover, {
          agentOptions: SAMPLE_AGENTS,
          selectedProviderId: 'agent:agy',
          selectedModel: 'gemini-4-carbon',
          selectedEffort: 'high',
          shortcutEnabled: false,
          onSelect
        })
      )
    })
    const agyTrigger = document.querySelector('button[aria-haspopup="listbox"]') as HTMLButtonElement
    expect(agyTrigger.textContent?.trim()).toBe('high')
    await act(async () => {
      agyTrigger.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    const agyOptions = [...document.querySelectorAll('[role="option"]')].map((el) => el.textContent?.trim())
    expect(agyOptions).toEqual(['默认', 'low', 'medium', 'high'])

    // 4. Unsupported agents (OpenCode) and HTTP API providers render nothing
    await act(async () => {
      root.render(
        createElement(LlmEffortPickerPopover, {
          agentOptions: SAMPLE_AGENTS,
          selectedProviderId: 'agent:opencode',
          selectedModel: 'opencode/big-pickle',
          selectedEffort: 'default',
          shortcutEnabled: true,
          onSelect
        })
      )
    })
    expect(document.querySelector('button[aria-haspopup="listbox"]')).toBeNull()

    await act(async () => {
      root.render(
        createElement(LlmEffortPickerPopover, {
          agentOptions: SAMPLE_AGENTS,
          selectedProviderId: 'prov-ds',
          selectedModel: 'deepseek-chat',
          selectedEffort: 'default',
          shortcutEnabled: true,
          onSelect
        })
      )
    })
    expect(document.querySelector('button[aria-haspopup="listbox"]')).toBeNull()
  })

  it('portals model picker with fixed positioning and scrolls list directly without calling scrollIntoView on ancestors', async () => {
    const LlmModelPickerPopover = await loadComponent('LlmModelPickerPopover')
    const scrollIntoViewSpy = vi.fn()
    const origScrollIntoView = window.HTMLElement.prototype.scrollIntoView
    window.HTMLElement.prototype.scrollIntoView = scrollIntoViewSpy

    try {
      const host = document.createElement('div')
      document.body.appendChild(host)
      const localRoot = createRoot(host)
      const onSelect = vi.fn()

      await act(async () => {
        localRoot.render(
          createElement(LlmModelPickerPopover, {
            providers: SAMPLE_PROVIDERS,
            agentOptions: SAMPLE_AGENTS,
            selectedProviderId: 'prov-ds',
            selectedModel: 'deepseek-chat',
            onSelect,
            onAddProvider: vi.fn()
          })
        )
      })

      const trigger = host.querySelector('button[aria-expanded]') as HTMLButtonElement
      await act(async () => {
        trigger.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })

      // Popover must be portaled into document.body (outside host) with position: fixed
      expect(host.querySelector('[data-model-picker-popover]')).toBeNull()
      const popover = document.body.querySelector('[data-model-picker-popover]') as HappyHtmlElement | null
      expect(popover).toBeTruthy()
      expect(popover?.style.position).toBe('fixed')

      // Clicking a rail section jumps without calling Element.scrollIntoView()
      const agyRailBtn = popover?.querySelector('button[title="AGY CLI · 本地 CLI"]') as HTMLButtonElement
      expect(agyRailBtn).toBeTruthy()
      await act(async () => {
        agyRailBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      expect(scrollIntoViewSpy).not.toHaveBeenCalled()

      // Selecting a model closes the popover and notifies parent
      const row = [...(popover?.querySelectorAll('[data-model-index]') ?? [])].find((el) =>
        el.textContent?.includes('gemini-4-neon')
      ) as HappyHtmlElement
      expect(row).toBeTruthy()
      await act(async () => {
        row.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      expect(onSelect).toHaveBeenCalledWith('agent:agy', 'gemini-4-neon')
      expect(document.body.querySelector('[data-model-picker-popover]')).toBeNull()

      act(() => localRoot.unmount())
      host.remove()
    } finally {
      window.HTMLElement.prototype.scrollIntoView = origScrollIntoView
    }
  })
})
