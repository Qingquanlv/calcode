import { describe, expect, it } from 'vitest'
import { parseAntigravityUsageJson } from '../src/main/adapters/antigravity-quota'
import { parseDeepSeekBalance, parseOpenCodeGoUsage } from '../src/main/services/api-quota-reader'
import { currentQuota } from '../src/shared/quota'
import type { QuotaItem } from '../src/shared/types'

const now = Date.parse('2026-12-29T09:00:00Z')

describe('Antigravity CLI usage parser', () => {
  it('parses grouped 5h and weekly remaining fractions into used percentages and reset times', () => {
    const sample = JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Claude and GPT models',
              buckets: [
                { id: '3p-weekly', window: 'weekly', remaining_fraction: 1 },
                { id: '3p-5h', window: '5h', remaining_fraction: 1 }
              ]
            },
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-weekly',
                  window: 'weekly',
                  remaining_fraction: 0.982,
                  reset_time: '2026-12-30T03:07:41Z'
                },
                {
                  id: 'gemini-5h',
                  window: '5h',
                  remaining_fraction: 0.969,
                  reset_time: '2026-12-29T10:50:37Z'
                }
              ]
            }
          ]
        }
      }
    })
    const parsed = parseAntigravityUsageJson(sample, now)
    expect(parsed).toEqual({
      groups: [
        {
          id: 'gemini',
          label: 'Gemini',
          window5h: { usedPct: 3.1, resetAt: Date.parse('2026-12-29T10:50:37Z') },
          windowWeek: { usedPct: 1.8, resetAt: Date.parse('2026-12-30T03:07:41Z') }
        },
        {
          id: 'claude-gpt',
          label: 'Claude/GPT',
          window5h: { usedPct: 0, resetAt: null },
          windowWeek: { usedPct: 0, resetAt: null }
        }
      ],
      window5h: { usedPct: 3.1, resetAt: Date.parse('2026-12-29T10:50:37Z') },
      windowWeek: { usedPct: 1.8, resetAt: Date.parse('2026-12-30T03:07:41Z') },
      usedPct: 3.1,
      resetAt: Date.parse('2026-12-29T10:50:37Z')
    })
  })

  it('drops expired windows and rejects non-SUCCESS payloads', () => {
    expect(parseAntigravityUsageJson(JSON.stringify({ status: 'ERROR' }), now)).toBeNull()
    const expired = JSON.stringify({
      status: 'SUCCESS',
      command: {
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                {
                  id: 'gemini-5h',
                  window: '5h',
                  remaining_fraction: 0.5,
                  reset_time: '2026-12-29T08:00:00Z'
                }
              ]
            }
          ]
        }
      }
    })
    expect(parseAntigravityUsageJson(expired, now)).toBeNull()
  })
})

describe('API quota readers', () => {
  it('parses DeepSeek balance entries ordered CNY before USD', () => {
    const parsed = parseDeepSeekBalance({
      is_available: true,
      balance_infos: [
        { currency: 'USD', total_balance: '4.50', granted_balance: '0.00', topped_up_balance: '4.50' },
        { currency: 'CNY', total_balance: '18.25', granted_balance: '2.00', topped_up_balance: '16.25' }
      ]
    })
    expect(parsed).toEqual({
      available: true,
      entries: [
        { currency: 'CNY', total: 18.25, granted: 2, toppedUp: 16.25 },
        { currency: 'USD', total: 4.5, granted: 0, toppedUp: 4.5 }
      ]
    })
    expect(parseDeepSeekBalance({ is_available: true, balance_infos: [] })).toBeNull()
  })

  it('parses OpenCode Go fiveHour and week meters', () => {
    const parsed = parseOpenCodeGoUsage(
      {
        access: {
          meters: {
            fiveHour: { usedPercent: 12.34, resetsAt: '2026-12-29T12:00:00Z' },
            week: { usedPercent: 45.6, resetsAt: '2027-01-03T00:00:00Z' }
          }
        }
      },
      now
    )
    expect(parsed).toEqual({
      window5h: { usedPct: 12.3, resetAt: Date.parse('2026-12-29T12:00:00Z') },
      windowWeek: { usedPct: 45.6, resetAt: Date.parse('2027-01-03T00:00:00Z') },
      usedPct: 45.6,
      resetAt: Date.parse('2027-01-03T00:00:00Z')
    })
  })

  it('keeps Codex weekly quota non-stale while resetAt is still in the future even after 15m idle', () => {
    const twoHoursAgo = now - 2 * 3_600_000
    const sixDaysLater = now + 6 * 86_400_000
    const item: QuotaItem = {
      id: 'agent:codex',
      kind: 'agent',
      status: 'partial',
      unavailableReason: 'missing_window',
      usedPct: 33,
      resetAt: sixDaysLater,
      observedAt: twoHoursAgo,
      window5h: null,
      windowWeek: { usedPct: 33, resetAt: sixDaysLater },
      localUsage: null
    }
    const projected = currentQuota(item, now)
    expect(projected.status).toBe('partial')
    expect(projected.unavailableReason).toBe('missing_window')
    expect(projected.usedPct).toBe(33)
  })
})
