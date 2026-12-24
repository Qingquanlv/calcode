import type { SessionTurn } from '../../../shared/types'

function normalizePromptText(value: string): string {
  return value.trim().replace(/\s+/g, ' ')
}

function matchesPersistedPrompt(turn: SessionTurn, livePrompt: string): boolean {
  const normalizedLive = normalizePromptText(livePrompt)
  if (!normalizedLive) return false

  const candidates = [turn.userText, turn.userPreview]
    .map(normalizePromptText)
    .filter(Boolean)

  for (const candidate of candidates) {
    if (candidate === normalizedLive) return true
    const withoutEllipsis = candidate.replace(/\.{3}$|…$/, '').trim()
    if (
      withoutEllipsis.length >= 4 &&
      (normalizedLive.startsWith(withoutEllipsis) || withoutEllipsis.startsWith(normalizedLive))
    ) {
      return true
    }
  }
  return false
}

/**
 * Chooses the fresher turn list between the board row snapshot and the on-demand session detail snapshot.
 * When both have the same turn count, prefers the one whose latest turn has completed or accumulated more reply text.
 */
export function selectFreshestTurns(
  rowTurns: SessionTurn[],
  detailTurns?: SessionTurn[] | null
): SessionTurn[] {
  if (!detailTurns || detailTurns.length === 0) return rowTurns
  if (rowTurns.length === 0) return detailTurns
  if (detailTurns.length !== rowTurns.length) {
    return detailTurns.length > rowTurns.length ? detailTurns : rowTurns
  }

  const dLast = detailTurns[detailTurns.length - 1]
  const rLast = rowTurns[rowTurns.length - 1]
  if (dLast.assistantReplyAt !== null && rLast.assistantReplyAt === null) return detailTurns
  if (rLast.assistantReplyAt !== null && dLast.assistantReplyAt === null) return rowTurns
  if ((dLast.assistantReplyAt ?? 0) !== (rLast.assistantReplyAt ?? 0)) {
    return (dLast.assistantReplyAt ?? 0) > (rLast.assistantReplyAt ?? 0) ? detailTurns : rowTurns
  }

  const dLen = dLast.assistantText.trim().length
  const rLen = rLast.assistantText.trim().length
  if (dLen !== rLen) {
    return dLen > rLen ? detailTurns : rowTurns
  }
  return rowTurns
}

export interface ResolveSessionTimelineInput {
  turns: SessionTurn[]
  liveUserPrompt: string
  liveReplyText: string
  liveSending: boolean
  liveBaseTurnCount: number
  liveStartedAt: number | null
}

export interface ResolvedSessionTimeline {
  persistedTurns: SessionTurn[]
  matchedPersistedTurn: SessionTurn | null
  liveTurnNumber: number | null
  liveStartedAt: number | null
  liveReplyDisplay: string
  displayTurnCount: number
}

/**
 * Deduplicates an optimistic/streaming live CLI turn against persisted adapter turns so a prompt
 * that the CLI writes to disk immediately (e.g. `agy`) never renders twice as Turn N and Turn N+1.
 */
export function resolveSessionTimelineTurns(
  input: ResolveSessionTimelineInput
): ResolvedSessionTimeline {
  const { turns, liveUserPrompt, liveReplyText, liveSending, liveBaseTurnCount, liveStartedAt } =
    input

  if (!liveUserPrompt) {
    return {
      persistedTurns: turns,
      matchedPersistedTurn: null,
      liveTurnNumber: null,
      liveStartedAt: null,
      liveReplyDisplay: '',
      displayTurnCount: turns.length
    }
  }

  let matchedIndex = -1
  if (turns.length > liveBaseTurnCount) {
    for (let idx = turns.length - 1; idx >= liveBaseTurnCount; idx--) {
      const candidate = turns[idx]
      const emptyPlaceholderMatch =
        idx === turns.length - 1 &&
        turns.length === liveBaseTurnCount + 1 &&
        !candidate.userText.trim() &&
        !candidate.userPreview.trim() &&
        liveStartedAt !== null &&
        candidate.userSentAt >= liveStartedAt - 10_000

      if (matchesPersistedPrompt(candidate, liveUserPrompt) || emptyPlaceholderMatch) {
        matchedIndex = idx
        break
      }
    }
  }

  const matchedPersistedTurn = matchedIndex >= 0 ? turns[matchedIndex] : null
  const persistedTurns =
    matchedIndex >= 0 ? [...turns.slice(0, matchedIndex), ...turns.slice(matchedIndex + 1)] : turns

  const persistedReply = matchedPersistedTurn?.assistantText.trim() ?? ''
  const liveTrimmed = liveReplyText.trim()
  const liveReplyDisplay = liveTrimmed
    ? !liveSending && persistedReply.length > liveTrimmed.length
      ? matchedPersistedTurn!.assistantText
      : liveReplyText
    : persistedReply
      ? matchedPersistedTurn!.assistantText
      : ''

  return {
    persistedTurns,
    matchedPersistedTurn,
    liveTurnNumber: matchedPersistedTurn
      ? matchedPersistedTurn.turnIndex + 1
      : persistedTurns.length + 1,
    liveStartedAt: matchedPersistedTurn?.userSentAt ?? liveStartedAt,
    liveReplyDisplay,
    displayTurnCount: persistedTurns.length + 1
  }
}
