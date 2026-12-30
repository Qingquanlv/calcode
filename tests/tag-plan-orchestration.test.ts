import { describe, expect, it } from 'vitest'
import { detectDependencyCycle } from '../src/shared/task-dependencies'
import { deriveTagRollupStatus } from '../src/shared/workbench'

const NOW = Date.UTC(2026, 11, 28, 2, 40)

describe('Tag lightweight rollup & task dependency DAG detection', () => {
  it('detects dependency cycles and computes DAG depth accurately', () => {
    expect(detectDependencyCycle([{ after: [2] }, { after: [1] }]).hasCycle).toBe(true)
    expect(detectDependencyCycle([{ after: [1] }]).hasCycle).toBe(true)

    const chain5 = detectDependencyCycle([
      { after: [] },
      { after: [1] },
      { after: [2] },
      { after: [3] },
      { after: [4] }
    ])
    expect(chain5.hasCycle).toBe(false)
    expect(chain5.maxDepth).toBe(5)

    const diamond = detectDependencyCycle([
      { after: [] },
      { after: [1] },
      { after: [1] },
      { after: [2, 3] }
    ])
    expect(diamond).toEqual({ hasCycle: false, maxDepth: 3 })
  })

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
