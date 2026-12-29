import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AgentAdapter } from '../src/main/adapters/types'
import { ProviderQuotaService } from '../src/main/services/provider-quota-service'
import { agentDefaults, TOOL_ORDER, type ToolType } from '../src/shared/agents'
import { AppCacheDb } from '../src/main/db/app-cache'
import { SettingsStore } from '../src/main/services/settings-store'

const now = 1_800_000_000_000
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'quota-'))
  vi.useFakeTimers({ now })
})
afterEach(() => {
  vi.useRealTimers()
  rmSync(root, { recursive: true, force: true })
})

function setup(tools: readonly ToolType[]) {
  const enabledAgents = agentDefaults(false)
  for (const tool of tools) enabledAgents[tool] = true
  const providers = [{ id: 'a', missingKey: false }, { id: 'b', missingKey: true }]
  const adapters = Object.fromEntries(TOOL_ORDER.map(tool => [tool, {
    tool, listSessions: vi.fn(async () => ({ items: [] })), loadSessionState: vi.fn()
  }])) as unknown as Record<ToolType, AgentAdapter>
  const service = new ProviderQuotaService({ getQuotaSources: () => ({ enabledAgents, providers }) }, adapters, root)
  return { service, adapters, enabledAgents }
}

function event(minutes: number, age: number, reset: number | null = 10) {
  return JSON.stringify({ type: 'event_msg', timestamp: new Date(now - age).toISOString(),
    payload: { type: 'token_count', rate_limits: { limit_id: 'codex', account: 'omit-me',
      primary: { window_minutes: minutes, used_percent: 23, resets_at: reset && now / 1000 + reset } } } })
}

it('projects only the newest complete event and expires it even inside the cache TTL', async () => {
  const { service } = setup(['codex'])
  const file = join(root, 'first.jsonl')
  writeFileSync(file, event(10080, 100) + '\n' + event(300, 0))
  writeFileSync(join(root, 'second.jsonl'), event(300, 200) + '\n{bad}\n')
  const first = await service.snapshot()
  expect(first.items[0]).toMatchObject({ window5h: null, windowWeek: { usedPct: 23 }, status: 'partial' })
  expect(JSON.stringify(first)).not.toContain('omit-me')
  appendFileSync(file, '\n')
  expect((await service.snapshot(true)).items[0]).toMatchObject({ windowWeek: null, window5h: { usedPct: 23 } })
  vi.advanceTimersByTime(10_000)
  expect((await service.snapshot()).items[0]).toMatchObject({ usedPct: null, unavailableReason: 'expired' })
  writeFileSync(file, event(300, 0, null) + '\n')
  expect((await service.snapshot(true)).items[0].unavailableReason).toBe('invalid_data')
  vi.advanceTimersByTime(900_000)
  expect((await service.snapshot()).items[0].usedPct).toBeNull()
})

it('switches the cached summary to the weekly window at the exact 5h reset', async () => {
  const { service } = setup(['codex'])
  const sample = JSON.parse(event(300, 0, 10))
  sample.payload.rate_limits.secondary = {
    window_minutes: 10080, used_percent: 0, resets_at: now / 1000 + 50
  }
  writeFileSync(join(root, 'windows.jsonl'), JSON.stringify(sample) + '\n')
  expect((await service.snapshot()).items[0]).toMatchObject({
    status: 'ok', usedPct: 23, resetAt: now + 10000
  })
  vi.advanceTimersByTime(10000)
  expect((await service.snapshot()).items[0]).toMatchObject({
    status: 'partial', window5h: null, usedPct: 0, resetAt: now + 50000,
    windowWeek: { usedPct: 0, resetAt: now + 50000 }
  })
  vi.advanceTimersByTime(40000)
  expect((await service.snapshot()).items[0]).toMatchObject({
    usedPct: null, resetAt: null, windowWeek: null, unavailableReason: 'expired'
  })
})

it('orders all tools and distinct API configurations and sums measured buckets once', async () => {
  const { service, adapters } = setup(TOOL_ORDER)
  const agent = adapters.agy
  const row = { tool: agent.tool, sessionId: 'one', updatedAt: now, createdAt: now, title: '' }
  vi.mocked(agent.listSessions).mockResolvedValue({ items: [row, row] })
  vi.mocked(agent.loadSessionState).mockResolvedValue({ ...row, tokenSamples:
    [0, 59, 60, 2015, 2016, NaN].map(n => ({ timestamp: now - n * 300000, totalTokens: 9, cachedTokens: 5 }))
  } as never)
  const result = await service.snapshot()
  expect(result.items.map(i => i.id)).toEqual([...TOOL_ORDER.map(tool => 'agent:' + tool), 'api:a', 'api:b'])
  expect(result.items.find(i => i.id === 'agent:agy')).toMatchObject({
    localUsage: { tokens5h: 18, tokens7d: 36, partial: false }, usedPct: null, unavailableReason: 'unsupported'
  })
  expect(result.items.at(-1)?.unavailableReason).toBe('missing_key')
  expect(agent.loadSessionState).toHaveBeenCalledTimes(1)
})

it('coalesces requests, throttles manual reads, sanitizes failures and drops disabled sources', async () => {
  const { service, adapters, enabledAgents } = setup(['opencode'])
  const list = vi.mocked(adapters.opencode.listSessions)
  list.mockRejectedValueOnce(Object.assign(new Error('omit-me'), { code: 'EACCES' }))
  const first = service.snapshot(true)
  expect(service.snapshot()).toBe(first)
  expect((await first).items[0]).toMatchObject({ status: 'error', unavailableReason: 'permission_denied' })
  expect(JSON.stringify(await service.snapshot(true))).not.toContain('omit-me')
  expect(list).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(5000)
  list.mockImplementation(() => new Promise(() => {}))
  const stalled = service.snapshot(true)
  await vi.advanceTimersByTimeAsync(3000)
  expect((await stalled).items[0].unavailableReason).toBe('timeout')
  vi.advanceTimersByTime(5000)
  const obsolete = service.snapshot(true)
  enabledAgents.opencode = false
  expect((await service.snapshot()).items[0].kind).toBe('api')
  await vi.advanceTimersByTimeAsync(3000)
  expect((await obsolete).items[0].kind).toBe('api')
})

it('does not migrate, read keys or decrypt while polling settings', () => {
  const db = new AppCacheDb(':memory:')
  try {
    const decryptString = vi.fn()
    const settings = new SettingsStore(db, { isEncryptionAvailable: () => true, decryptString, encryptString: vi.fn() })
    db.setSetting('settings_llm_providers_v1', JSON.stringify(['a', 'b', 'disabled', 'agent:codex'].map(id => ({
      id, presetId: 'custom', name: 'Same brand', baseUrl: 'https://example.invalid', enabled: id !== 'disabled'
    }))))
    settings.getLlmProviders()
    const read = vi.spyOn(db, 'getSetting')
    const write = vi.spyOn(db, 'setSetting')
    expect(settings.getQuotaSources().providers).toEqual([
      { id: 'a', missingKey: true }, { id: 'b', missingKey: true }
    ])
    expect(read.mock.calls.some(([key]) => /key|provider/.test(key))).toBe(false)
    expect(decryptString).not.toHaveBeenCalled()
    expect(write).not.toHaveBeenCalled()
  } finally { db.close() }
})

it('falls back only until the cached window resets when the source becomes unreadable', async () => {
  const { service } = setup(['codex'])
  writeFileSync(join(root, 'sample.jsonl'), event(300, 0) + '\n')
  await service.snapshot()
  const moved = root + '-moved'
  renameSync(root, moved)
  try {
    writeFileSync(root, '')
    expect((await service.snapshot(true)).items[0]).toMatchObject({
      status: 'stale', unavailableReason: 'read_failed', usedPct: 23, observedAt: now
    })
    vi.advanceTimersByTime(10000)
    expect((await service.snapshot()).items[0]).toMatchObject({ usedPct: null, resetAt: null })
  } finally {
    rmSync(root, { force: true })
    renameSync(moved, root)
  }
})
