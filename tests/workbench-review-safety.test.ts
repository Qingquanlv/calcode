import { describe, expect, it } from 'vitest'
import {
  checkReviewVersionToken,
  computeNextReviewKey,
  estimateHumanReviewRange,
  type ReviewEntry,
  type ReviewVersionToken
} from '../src/shared/workbench'

function makeEntry(key: string, overrides: Partial<ReviewEntry> = {}): ReviewEntry {
  return {
    key,
    title: `Task ${key}`,
    minutes: 5,
    readyAt: 1_000,
    impact: 0,
    ...overrides
  }
}

describe('Task 2: review version verification, safe queue advance, and ETR range calibration', () => {
  it('advances to nextReviewKey only on confirmed ok receipt when autoNext is true and action is not reject', () => {
    const e1 = makeEntry('ev-1')
    const e2 = makeEntry('ev-2')
    const e3 = makeEntry('ev-3')

    // Stale version: never advance
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2, e3],
        queueAfter: [e1, e2, e3],
        resolvedKey: e1.key,
        autoNext: true,
        result: { ok: false, code: 'STALE_VERSION', latestVersion: 5 },
        action: 'decide',
        sameWindowAndSelection: true
      })
    ).toBeNull()

    // Timeout: never advance
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2],
        queueAfter: [e1, e2],
        resolvedKey: e1.key,
        autoNext: true,
        result: { ok: false, code: 'TIMEOUT' },
        action: 'decide',
        sameWindowAndSelection: true
      })
    ).toBeNull()

    // Reject action: stay on receipt, never auto-advance
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2],
        queueAfter: [e2],
        resolvedKey: e1.key,
        autoNext: true,
        result: { ok: true, receiptId: 'rcpt-1' },
        action: 'reject',
        sameWindowAndSelection: true
      })
    ).toBeNull()

    // User already switched away from selection: never hijack selection
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2],
        queueAfter: [e2],
        resolvedKey: e1.key,
        autoNext: true,
        result: { ok: true, receiptId: 'rcpt-2' },
        action: 'decide',
        sameWindowAndSelection: false
      })
    ).toBeNull()

    // Happy path: confirmed ok receipt advances to e2
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2, e3],
        queueAfter: [e2, e3],
        resolvedKey: e1.key,
        autoNext: true,
        result: { ok: true, receiptId: 'rcpt-3' },
        action: 'decide',
        sameWindowAndSelection: true
      })
    ).toBe('ev-2')

    // Wrap around when resolving last item in queue
    expect(
      computeNextReviewKey({
        queueBefore: [e1, e2, e3],
        queueAfter: [e1, e2],
        resolvedKey: e3.key,
        autoNext: true,
        result: { ok: true, receiptId: 'rcpt-4' },
        action: 'decide',
        sameWindowAndSelection: true
      })
    ).toBe('ev-1')
  })

  it('rejects mismatched lastMessageTs or runVersion via checkReviewVersionToken', () => {
    const expected: ReviewVersionToken = {
      itemId: 'item-1',
      eventId: 'ev-1',
      rowId: 'row-1',
      lastMessageTs: 1_000,
      runVersion: 2
    }
    expect(checkReviewVersionToken(expected, { lastMessageTs: 1_000, runVersion: 2 })).toEqual({ ok: true })
    expect(checkReviewVersionToken(expected, { lastMessageTs: 2_000, runVersion: 3 })).toMatchObject({
      ok: false,
      code: 'STALE_VERSION',
      latestVersion: 3
    })
  })

  it('estimates honest ETR ranges from artifact metrics, flags >400 LOC diffs, and applies personal history calibration', () => {
    const permit = estimateHumanReviewRange({ kind: 'permit' })
    expect(permit.minMinutes).toBeGreaterThanOrEqual(2)
    expect(permit.maxMinutes).toBeLessThanOrEqual(5)

    const smallGreenDiff = estimateHumanReviewRange({
      kind: 'code_review',
      diffLines: 60,
      changedFiles: 3,
      testsPassed: true
    })
    const largeNoTestsDiff = estimateHumanReviewRange({
      kind: 'code_review',
      diffLines: 480,
      changedFiles: 12,
      testsPassed: false
    })
    expect(smallGreenDiff.minMinutes).toBeLessThan(smallGreenDiff.maxMinutes)
    expect(largeNoTestsDiff.maxMinutes).toBeGreaterThan(smallGreenDiff.maxMinutes)
    expect(largeNoTestsDiff.splitSuggested).toBe(true)

    const calibrated = estimateHumanReviewRange(
      { kind: 'code_review', diffLines: 60, changedFiles: 3, testsPassed: true },
      { p50Ratio: 1.25, p75Ratio: 1.5, sampleCount: 10 }
    )
    expect(calibrated.maxMinutes).toBeGreaterThanOrEqual(smallGreenDiff.maxMinutes)

    const planDraft = estimateHumanReviewRange({ kind: 'plan_draft', stepCount: 3 })
    expect(planDraft.minMinutes).toBeGreaterThanOrEqual(5)
    expect(planDraft.maxMinutes).toBeGreaterThanOrEqual(8)
  })
})
