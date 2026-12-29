import { describe, expect, it } from 'vitest'
import { parseCodexQuota } from '../src/main/adapters/codex-quota'

const now = 1_800_000_000_000
const weekly = { window_minutes: 10080, used_percent: 62.5, resets_at: now / 1000 + 3600 }
const short = { window_minutes: 300, used_percent: 0, resets_at: now / 1000 + 60 }
const parse = (primary: unknown, secondary: unknown = null) =>
  parseCodexQuota({ limit_id: 'codex', primary, secondary, extra: 'omit' }, now)

describe('Codex quota projection', () => {
  it('supports weekly-only primary and returns only allowlisted fields', () => {
    expect(parse(weekly)).toStrictEqual({
      usedPct: 62.5, resetAt: now + 3600000, window5h: null,
      windowWeek: { usedPct: 62.5, resetAt: now + 3600000 }
    })
  })

  it('keeps real zero and pairs the highest percentage with its own reset', () => {
    expect(parse(weekly, short)).toMatchObject({
      usedPct: 62.5, resetAt: now + 3600000, window5h: { usedPct: 0 }
    })
    expect(parse({ ...short, used_percent: 62.5 }, weekly)?.resetAt).toBe(now + 60000)
    expect(parse({ ...short, used_percent: 100, resets_at: null }, weekly)?.resetAt).toBeNull()
  })

  it('drops expired, ambiguous, unknown and unrelated limits', () => {
    expect(parse(weekly, { ...short, resets_at: now / 1000 })).toEqual(parse(weekly))
    expect(parse(weekly, weekly)).toBeNull()
    expect(parse({ ...short, window_minutes: 60 })).toBeNull()
    expect(parse({ ...short, resets_at: now })).toBeNull()
    expect(parseCodexQuota({ limit_id: 'other', primary: weekly }, now)).toBeNull()
    expect(parseCodexQuota(null, now)).toBeNull()
  })

  it.each([-1, 101, NaN, Infinity, '0', null])('rejects invalid percent %s', value => {
    expect(parse({ ...weekly, used_percent: value })).toBeNull()
  })
})
