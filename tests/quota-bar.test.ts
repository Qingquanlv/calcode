// @vitest-environment happy-dom
import type { Window, HTMLButtonElement } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { initializeLanguage } from '../src/shared/i18n'

declare const window: Window & { api?: Record<string, unknown> }

it('opens details, displays remaining quota percentage, restores focus, hides expired values and refreshes only once at reset', async () => {
  const { QuotaBar } = await vi.importActual<{ QuotaBar: ComponentType }>('../src/renderer/src/components/QuotaBar')
  const { formatQuotaPct, quotaRemainingPct } = await vi.importActual<{
    formatQuotaPct: (usedPct: number) => string
    quotaRemainingPct: (usedPct: number) => number
  }>('../src/renderer/src/utils/quota-format')

  expect(quotaRemainingPct(0)).toBe(100)
  expect(quotaRemainingPct(35)).toBe(65)
  expect(quotaRemainingPct(8.7)).toBe(91.3)
  expect(quotaRemainingPct(0.01)).toBe(99.9)
  expect(quotaRemainingPct(99.99)).toBe(0.1)
  expect(quotaRemainingPct(100)).toBe(0)
  expect(formatQuotaPct(35)).toBe('65%')
  expect(formatQuotaPct(8.7)).toBe('91.3%')
  expect(formatQuotaPct(99.99)).toBe('0.1%')
  expect(formatQuotaPct(100)).toBe('0%')

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.useFakeTimers()
  initializeLanguage('en', 'en')
  const now = Date.now()
  const data = { checkedAt: now, items: [{ id: 'agent:codex', kind: 'agent', observedAt: now,
    window5h: { usedPct: 99.99, resetAt: now + 2000 }, windowWeek: null }] }
  const refreshQuota = vi.fn(async () => data)
  window.api = { getQuotaSnapshot: async () => data, refreshQuota }
  const host = window.document.createElement('div')
  window.document.body.appendChild(host)
  const root = createRoot(host as unknown as Element)
  try {
    await act(async () => root.render(createElement(QuotaBar)))
    expect(host.textContent).toContain('Left')
    expect(host.textContent).not.toContain('Used')
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(trigger.textContent).toContain('0.1%')
    expect(trigger.textContent).not.toContain('0%')
    await act(async () => trigger.click())
    const progress = host.querySelector('progress')
    expect(progress).toBeTruthy()
    expect(progress?.getAttribute('value')).toBe('0.1')
    await act(async () => {
      window.document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(window.document.activeElement).toBe(trigger)
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(trigger.textContent).not.toContain('0.1%')
    expect(refreshQuota).toHaveBeenCalledTimes(1)
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Refresh quotas"]')!.click())
    expect(refreshQuota).toHaveBeenCalledTimes(2)
  } finally {
    await act(async () => root.unmount())
    host.remove()
    delete window.api
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})

it('uses non-conflicting tall height classes on the collapsed AppSidebar Settings button so its label is not clipped', async () => {
  const { AppSidebar } = await vi.importActual<{ AppSidebar: ComponentType<Record<string, unknown>> }>(
    '../src/renderer/src/components/AppSidebar'
  )
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  initializeLanguage('zh-CN', 'zh-CN')
  const host = window.document.createElement('div')
  window.document.body.appendChild(host)
  const root = createRoot(host as unknown as Element)
  try {
    await act(async () =>
      root.render(
        createElement(AppSidebar, {
          activeSection: 'calendar',
          onSelectSection: vi.fn(),
          collapsed: true,
          onToggleCollapse: vi.fn(),
          needsHumanCount: 0,
          onOpenSettings: vi.fn()
        })
      )
    )
    const settingsBtn = host.querySelector<HTMLButtonElement>('button[title="应用设置"]')
    expect(settingsBtn).toBeTruthy()
    const classes = settingsBtn!.className.split(/\s+/)
    expect(classes).toContain('h-[48px]')
    expect(classes).not.toContain('h-[34px]')
    expect(classes).toContain('gap-1')
    expect(classes).not.toContain('gap-2.5')
  } finally {
    await act(async () => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})
