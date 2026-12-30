import { describe, expect, it } from 'vitest'
import { deriveTagRollupStatus } from '../src/shared/workbench'

const NOW = Date.UTC(2026, 11, 28, 2, 40)

describe('Tag lightweight rollup status', () => {
  it('derives lightweight rollup status solely from child task runtime states without Tag plan/close states', () => {
    expect(deriveTagRollupStatus([], [])).toBe('idle')
    expect(
      deriveTagRollupStatus(
        [
          { status: 'running', runState: 'waiting_human', closedAt: null },
          { status: 'running', runState: 'running', closedAt: null }
        ],
        []
      )
    ).toBe('waiting_reply')
    expect(
      deriveTagRollupStatus(
        [{ status: 'failed', runState: 'failed', closedAt: null }],
        []
      )
    ).toBe('error')
    expect(
      deriveTagRollupStatus(
        [{ status: 'created', runState: 'ready', closedAt: null }],
        []
      )
    ).toBe('waiting_review')
    expect(
      deriveTagRollupStatus(
        [{ status: 'running', runState: 'running', closedAt: null }],
        []
      )
    ).toBe('running')
    // Completed child tasks roll up to idle (no ready_to_close / closed Tag orchestration state)
    expect(
      deriveTagRollupStatus(
        [
          { status: 'created', runState: 'completed', closedAt: NOW },
          { status: 'created', runState: 'completed', closedAt: NOW }
        ],
        []
      )
    ).toBe('idle')
  })
})
