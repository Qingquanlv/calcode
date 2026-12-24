import { describe, expect, it } from 'vitest'
import type { SessionTurn } from '../src/shared/types'
import {
  resolveSessionTimelineTurns,
  selectFreshestTurns
} from '../src/renderer/src/utils/session-turns'

function makeTurn(
  turnIndex: number,
  userText: string,
  opts: Partial<SessionTurn> = {}
): SessionTurn {
  return {
    turnIndex,
    userSentAt: 1_000 + turnIndex * 60_000,
    assistantReplyAt: 1_000 + turnIndex * 60_000 + 10_000,
    blueEndAt: 1_000 + turnIndex * 60_000 + 10_000,
    userPreview: userText,
    userText,
    assistantPreview: 'Done',
    assistantText: 'Done',
    isQuestioningBack: false,
    ...opts
  }
}

describe('selectFreshestTurns', () => {
  it('prefers whichever source has more turns', () => {
    const t1 = makeTurn(0, 'first')
    const t2 = makeTurn(1, 'second')
    expect(selectFreshestTurns([t1], [t1, t2])).toEqual([t1, t2])
    expect(selectFreshestTurns([t1, t2], [t1])).toEqual([t1, t2])
  })

  it('prefers the completed reply when row and detail have the same turn count', () => {
    const t1 = makeTurn(0, 'first')
    const staleRowTurn = makeTurn(1, '提交mr', {
      assistantReplyAt: null,
      assistantPreview: '',
      assistantText: ''
    })
    const completedDetailTurn = makeTurn(1, '提交mr', {
      assistantReplyAt: 90_000,
      assistantPreview: 'PR #123 created',
      assistantText: 'PR #123 created'
    })

    // Fresh getSessionDetail reply beats stale answering row turn of equal length
    expect(selectFreshestTurns([t1, staleRowTurn], [t1, completedDetailTurn])).toEqual([
      t1,
      completedDetailTurn
    ])
    // Conversely, a newer board refresh beats an older detail snapshot
    expect(selectFreshestTurns([t1, completedDetailTurn], [t1, staleRowTurn])).toEqual([
      t1,
      completedDetailTurn
    ])
  })

  it('prefers longer assistantText when both turns are still in progress at equal length', () => {
    const t1 = makeTurn(0, 'first')
    const shorter = makeTurn(1, '提交mr', { assistantReplyAt: null, assistantText: 'Working' })
    const longer = makeTurn(1, '提交mr', {
      assistantReplyAt: null,
      assistantText: 'Working on git push and gh pr create...'
    })
    expect(selectFreshestTurns([t1, shorter], [t1, longer])).toEqual([t1, longer])
  })
})

describe('resolveSessionTimelineTurns', () => {
  it('deduplicates an in-flight AGY turn once the adapter persists it to disk', () => {
    const t1 = makeTurn(0, '实现任务来源展示')
    const t2 = makeTurn(1, '补充单测')
    const persistedTurn3 = makeTurn(2, '提交mr', {
      userSentAt: 180_000,
      assistantReplyAt: null,
      assistantPreview: '',
      assistantText: ''
    })

    const resolved = resolveSessionTimelineTurns({
      turns: [t1, t2, persistedTurn3],
      liveUserPrompt: '提交mr',
      liveReplyText: '',
      liveSending: true,
      liveBaseTurnCount: 2,
      liveStartedAt: 179_500
    })

    expect(resolved.persistedTurns).toEqual([t1, t2])
    expect(resolved.matchedPersistedTurn).toEqual(persistedTurn3)
    expect(resolved.liveTurnNumber).toBe(3)
    expect(resolved.displayTurnCount).toBe(3)
    expect(resolved.liveStartedAt).toBe(180_000)
  })

  it('keeps live card at N+1 before disk persists and never falsely merges identical previous turn text', () => {
    const t1 = makeTurn(0, '第一步')
    const t2 = makeTurn(1, '继续')

    // User sends "继续" again for Turn 3 while disk still only has 2 turns
    const beforeDiskSync = resolveSessionTimelineTurns({
      turns: [t1, t2],
      liveUserPrompt: '继续',
      liveReplyText: '好的',
      liveSending: true,
      liveBaseTurnCount: 2,
      liveStartedAt: 200_000
    })

    expect(beforeDiskSync.persistedTurns).toEqual([t1, t2])
    expect(beforeDiskSync.matchedPersistedTurn).toBeNull()
    expect(beforeDiskSync.liveTurnNumber).toBe(3)
    expect(beforeDiskSync.displayTurnCount).toBe(3)
    expect(beforeDiskSync.liveReplyDisplay).toBe('好的')
  })

  it('stays deduplicated if the turn is interrupted after disk persisted the user prompt', () => {
    const t1 = makeTurn(0, '实现任务来源展示')
    const persistedTurn2 = makeTurn(1, '提交mr', {
      userSentAt: 120_000,
      assistantReplyAt: null,
      assistantPreview: '',
      assistantText: ''
    })

    const interrupted = resolveSessionTimelineTurns({
      turns: [t1, persistedTurn2],
      liveUserPrompt: '提交mr',
      liveReplyText: '部分输出',
      liveSending: false,
      liveBaseTurnCount: 1,
      liveStartedAt: 119_000
    })

    expect(interrupted.persistedTurns).toEqual([t1])
    expect(interrupted.matchedPersistedTurn).toEqual(persistedTurn2)
    expect(interrupted.liveTurnNumber).toBe(2)
    expect(interrupted.displayTurnCount).toBe(2)
    expect(interrupted.liveReplyDisplay).toBe('部分输出')
  })

  it('matches normalized whitespace or truncated userPreview from disk and falls back to persisted assistantText', () => {
    const longPrompt = '请把这次改动整理后提交一个英文 PR，并确保 npm run check 全量通过'
    const persistedTurn = makeTurn(1, '', {
      userPreview: '请把这次改动整理后提交一个英文 PR…',
      userText: '',
      userSentAt: 130_000,
      assistantReplyAt: 150_000,
      assistantText: '已创建 PR #125'
    })

    const resolved = resolveSessionTimelineTurns({
      turns: [makeTurn(0, 'init'), persistedTurn],
      liveUserPrompt: `  ${longPrompt}\n`,
      liveReplyText: '',
      liveSending: false,
      liveBaseTurnCount: 1,
      liveStartedAt: 129_000
    })

    expect(resolved.persistedTurns).toHaveLength(1)
    expect(resolved.matchedPersistedTurn).toEqual(persistedTurn)
    expect(resolved.liveTurnNumber).toBe(2)
    expect(resolved.liveReplyDisplay).toBe('已创建 PR #125')
  })

  it('returns plain persisted turns unchanged when no live prompt is active', () => {
    const turns = [makeTurn(0, 'a'), makeTurn(1, 'b')]
    const resolved = resolveSessionTimelineTurns({
      turns,
      liveUserPrompt: '',
      liveReplyText: '',
      liveSending: false,
      liveBaseTurnCount: 2,
      liveStartedAt: null
    })

    expect(resolved.persistedTurns).toEqual(turns)
    expect(resolved.matchedPersistedTurn).toBeNull()
    expect(resolved.liveTurnNumber).toBeNull()
    expect(resolved.displayTurnCount).toBe(2)
  })
})
