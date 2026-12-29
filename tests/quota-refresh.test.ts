import { describe, it, expect, vi } from 'vitest'
import { agentDefaults, type ToolType } from '../src/shared/agents'
import type { AgentAdapter } from '../src/main/adapters/types'
import { ProviderQuotaService } from '../src/main/services/provider-quota-service'
import { currentQuota } from '../src/shared/quota'
import { at, now, useFixture } from './orchestration-fixture'

describe('Quota refresh failure and recovery', () => {
  const f = useFixture()
  function makeService() {
    vi.spyOn(Date, 'now').mockReturnValue(now)
    let attempts = 0
    const service = new ProviderQuotaService(
      { getQuotaSources: () => ({ enabledAgents: agentDefaults(false), providers: [{ id: 'p', missingKey: false }] }) },
      {} as Record<ToolType, AgentAdapter>, f.root, {
        readApiQuota: async (_id, _signal, ts) => {
          if (++attempts === 2) throw new Error('mock offline')
          return { kind: 'balance', observedAt: ts, prepaidBalance: {
            available: true, entries: [{ currency: 'CNY', total: 10, granted: 0, toppedUp: 10 }]
          } }
        }
      }
    )
    return { service, attempts: () => attempts }
  }

  it('prepaid balance expires after 15 minutes', async () => {
    const { service } = makeService()
    const [row] = (await service.snapshot()).items
    expect(row.status).toBe('ok')
    expect(currentQuota(row, at(15))).toMatchObject({ status: 'stale', unavailableReason: 'outdated' })
  })

  it('failed API refresh must flag a reused prepaid balance even within 15 minutes', async () => {
    const { service, attempts } = makeService()
    const [row] = (await service.snapshot()).items
    expect(row.status).toBe('ok')
    const [retry] = (await service.snapshot(true)).items
    expect(attempts()).toBe(2)
    expect(retry.prepaidBalance).toEqual(row.prepaidBalance)
    expect({ status: retry.status, reason: retry.unavailableReason }).toEqual({ status: 'stale', reason: 'read_failed' })
    expect(currentQuota(retry, at(1))).toMatchObject({ status: 'stale', unavailableReason: 'read_failed' })
    expect((await service.snapshot(true)).items[0].status).toBe('stale')
    expect(attempts()).toBe(2) // manual refresh cooldown
    vi.mocked(Date.now).mockReturnValue(at(1))
    const [recovered] = (await service.snapshot(true)).items
    expect(attempts()).toBe(3)
    expect(recovered).toMatchObject({ status: 'ok', unavailableReason: null })
  })
})
