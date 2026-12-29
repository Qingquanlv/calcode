// @vitest-environment happy-dom
import type { Window, HTMLButtonElement } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { initializeLanguage } from '../src/shared/i18n'

declare const window: Window & { api?: Record<string, unknown> }

it('opens details, restores focus, hides expired values and refreshes only once at reset', async () => {
  const { QuotaBar } = await vi.importActual<{ QuotaBar: ComponentType }>('../src/renderer/src/components/QuotaBar')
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
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(trigger.textContent).toContain('99.9%')
    expect(trigger.textContent).not.toContain('100%')
    await act(async () => trigger.click())
    expect(host.querySelector('progress')).toBeTruthy()
    await act(async () => {
      window.document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    })
    expect(window.document.activeElement).toBe(trigger)
    await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
    expect(trigger.textContent).not.toContain('99.9%')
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
