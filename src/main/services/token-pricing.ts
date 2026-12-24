import type { SessionRuntimeState, SessionTokenSample, SessionTokenUsage, SessionTurn, ToolType } from '../../shared/types'
import { estimateTextTokens } from './context-pruner'

/**
 * Blended per-1M-token USD pricing estimates by agent tool for local cost approximation.
 * Actual billing varies by model/plan; cached input tokens are billed at ~10% of base input.
 */
const TOOL_PRICING_PER_1M: Record<
  ToolType,
  { inputUsd: number; outputUsd: number; cachedInputUsd: number }
> = {
  codex: { inputUsd: 2.5, outputUsd: 10.0, cachedInputUsd: 0.25 },
  'claude-code': { inputUsd: 3.0, outputUsd: 15.0, cachedInputUsd: 0.3 },
  antigravity: { inputUsd: 1.5, outputUsd: 6.0, cachedInputUsd: 0.15 },
  agy: { inputUsd: 1.5, outputUsd: 6.0, cachedInputUsd: 0.15 },
  opencode: { inputUsd: 1.2, outputUsd: 4.8, cachedInputUsd: 0.12 },
  'deepseek-harness': { inputUsd: 0.28, outputUsd: 0.42, cachedInputUsd: 0.03 }
}

/** Calculates estimated USD cost and cache savings for given token counts. */
export function calculateTokenCostUsd(
  tool: ToolType,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number
): { costUsd: number; cacheSavedUsd: number } {
  const rate = TOOL_PRICING_PER_1M[tool] ?? TOOL_PRICING_PER_1M.codex
  const safeCached = Math.max(0, Math.min(cachedTokens, inputTokens))
  const uncachedInput = Math.max(0, inputTokens - safeCached)
  const costUsd =
    (uncachedInput * rate.inputUsd +
      safeCached * rate.cachedInputUsd +
      Math.max(0, outputTokens) * rate.outputUsd) /
    1_000_000
  const cacheSavedUsd = (safeCached * (rate.inputUsd - rate.cachedInputUsd)) / 1_000_000
  return {
    costUsd: Number(costUsd.toFixed(4)),
    cacheSavedUsd: Number(cacheSavedUsd.toFixed(4))
  }
}

export function normalizeModelName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.trim()
  if (!clean || clean === '<synthetic>' || clean.toLowerCase() === 'unknown') return undefined
  return clean
}

/** Builds a normalized SessionTokenUsage object from raw adapter counters. */
export function buildTokenUsage(
  tool: ToolType,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  options?: { totalTokens?: number; explicitCostUsd?: number; isEstimated?: boolean; model?: string }
): SessionTokenUsage {
  const cleanIn = Math.max(0, Math.round(inputTokens))
  const cleanOut = Math.max(0, Math.round(outputTokens))
  const cleanCached = Math.max(0, Math.min(cleanIn, Math.round(cachedTokens)))
  const totalTokens = Math.max(
    cleanIn + cleanOut,
    Math.round(options?.totalTokens ?? cleanIn + cleanOut)
  )
  const { costUsd } = calculateTokenCostUsd(tool, cleanIn, cleanOut, cleanCached)
  const explicitCost =
    typeof options?.explicitCostUsd === 'number' &&
    Number.isFinite(options.explicitCostUsd) &&
    options.explicitCostUsd > 0
      ? options.explicitCostUsd
      : null
  const model = normalizeModelName(options?.model)

  return {
    inputTokens: cleanIn,
    outputTokens: cleanOut,
    cachedTokens: cleanCached,
    totalTokens,
    estimatedCostUsd: Number((explicitCost ?? costUsd).toFixed(4)),
    isEstimated: Boolean(options?.isEstimated),
    ...(model ? { model } : {})
  }
}

/**
 * Fallback heuristic token estimator for tools whose local logs do not store exact token counts
 * (e.g., transcripts without token metadata). Uses CJK-aware char weighting and multi-turn context growth.
 */
function estimateTokenUsageFromTurns(
  tool: ToolType,
  turns: SessionTurn[]
): SessionTokenUsage {
  if (turns.length === 0) {
    return buildTokenUsage(tool, 0, 0, 0, { isEstimated: true })
  }

  let cumulativeContext = 2_400 // system prompt + tools baseline
  let totalInput = 0
  let totalOutput = 0
  let totalCached = 0

  for (const turn of turns) {
    const userTok = Math.max(40, estimateTextTokens(turn.userText || turn.userPreview))
    const asstTok = Math.max(80, estimateTextTokens(turn.assistantText || turn.assistantPreview))
    // Account for typical agentic tool calls within a turn (~2.5x visible assistant reply)
    const turnInput = cumulativeContext + userTok
    const turnCached = Math.round(cumulativeContext * 0.65)
    totalInput += turnInput
    totalCached += turnCached
    totalOutput += asstTok
    cumulativeContext = Math.min(120_000, cumulativeContext + userTok + Math.round(asstTok * 2.2))
  }

  return buildTokenUsage(tool, totalInput, totalOutput, totalCached, { isEstimated: true })
}

const TOKEN_SAMPLE_BUCKET_MS = 5 * 60_000

/** Accumulates an incremental token delta into a 5-minute timestamp (+ model) bucket map. */
export function appendTokenSample(
  buckets: Map<string, SessionTokenSample>,
  timestamp: number,
  inputTokens: number,
  outputTokens: number,
  cachedTokens: number,
  totalTokens?: number,
  model?: string,
  costUsd?: number
): void {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return
  const cleanIn = Math.max(0, Math.round(inputTokens))
  const cleanOut = Math.max(0, Math.round(outputTokens))
  const cleanCached = Math.max(0, Math.min(cleanIn, Math.round(cachedTokens)))
  const cleanTotal = Math.max(cleanIn + cleanOut, Math.round(totalTokens ?? cleanIn + cleanOut))
  const cleanCost =
    typeof costUsd === 'number' && Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0
  if (cleanIn === 0 && cleanOut === 0 && cleanTotal === 0 && cleanCost === 0) return

  const bucketTs = Math.floor(timestamp / TOKEN_SAMPLE_BUCKET_MS) * TOKEN_SAMPLE_BUCKET_MS
  const cleanModel = normalizeModelName(model)
  const key = `${bucketTs}|${cleanModel ?? ''}`
  const existing = buckets.get(key)
  if (existing) {
    existing.inputTokens += cleanIn
    existing.outputTokens += cleanOut
    existing.cachedTokens += cleanCached
    existing.totalTokens = (existing.totalTokens ?? 0) + cleanTotal
    if (cleanCost > 0) {
      existing.costUsd = (existing.costUsd ?? 0) + cleanCost
    }
  } else {
    buckets.set(key, {
      timestamp: bucketTs,
      inputTokens: cleanIn,
      outputTokens: cleanOut,
      cachedTokens: cleanCached,
      totalTokens: cleanTotal,
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(cleanCost > 0 ? { costUsd: cleanCost } : {})
    })
  }
}

export function finalizeTokenSamples(buckets: Map<string, SessionTokenSample>): SessionTokenSample[] | undefined {
  if (buckets.size === 0) return undefined
  return Array.from(buckets.values()).sort((a, b) => a.timestamp - b.timestamp)
}

/**
 * Computes per-model token usage strictly attributed to `[startAt, endAt]` for a session.
 * When a session switched models during the period, returns one entry per model.
 */
export function computeTokenUsageByModelInWindow(
  tool: ToolType,
  runtime: Pick<SessionRuntimeState, 'tokenUsage' | 'tokenSamples' | 'turns'> | null | undefined,
  fallbackTurns: SessionTurn[],
  startAt: number,
  endAt: number
): SessionTokenUsage[] {
  const samples = runtime?.tokenSamples
  if (samples && samples.length > 0) {
    const fallbackModel = normalizeModelName(runtime?.tokenUsage?.model)
    const byModel = new Map<
      string,
      {
        inTok: number
        outTok: number
        cachedTok: number
        totTok: number
        mixedCostUsd: number
        hasExplicitCost: boolean
      }
    >()
    for (const s of samples) {
      if (s.timestamp >= startAt && s.timestamp <= endAt) {
        const modelKey = normalizeModelName(s.model) ?? fallbackModel ?? ''
        const cur = byModel.get(modelKey) ?? {
          inTok: 0,
          outTok: 0,
          cachedTok: 0,
          totTok: 0,
          mixedCostUsd: 0,
          hasExplicitCost: false
        }
        cur.inTok += s.inputTokens
        cur.outTok += s.outputTokens
        cur.cachedTok += s.cachedTokens
        cur.totTok += s.totalTokens ?? (s.inputTokens + s.outputTokens)
        if (typeof s.costUsd === 'number' && Number.isFinite(s.costUsd) && s.costUsd > 0) {
          cur.hasExplicitCost = true
          cur.mixedCostUsd += s.costUsd
        } else {
          cur.mixedCostUsd += calculateTokenCostUsd(
            tool,
            s.inputTokens,
            s.outputTokens,
            s.cachedTokens
          ).costUsd
        }
        byModel.set(modelKey, cur)
      }
    }
    const entries: SessionTokenUsage[] = []
    for (const [modelKey, acc] of byModel.entries()) {
      entries.push(
        buildTokenUsage(tool, acc.inTok, acc.outTok, acc.cachedTok, {
          totalTokens: acc.totTok,
          explicitCostUsd: acc.hasExplicitCost ? acc.mixedCostUsd : undefined,
          isEstimated: false,
          model: modelKey || undefined
        })
      )
    }
    return entries
  }

  const single = computeTokenUsageInWindow(tool, runtime, fallbackTurns, startAt, endAt)
  return single.totalTokens > 0 ? [single] : []
}

/**
 * Computes token usage strictly attributed to `[startAt, endAt]` for a session:
 * - Prefers exact timestamped `tokenSamples` when present (prevents multi-day lifetime bleed).
 * - Falls back to proportional scaling of exact `tokenUsage` when turns span beyond the window.
 * - For estimated tools, estimates only from turns overlapping `[startAt, endAt]`.
 */
export function computeTokenUsageInWindow(
  tool: ToolType,
  runtime: Pick<SessionRuntimeState, 'tokenUsage' | 'tokenSamples' | 'turns'> | null | undefined,
  fallbackTurns: SessionTurn[],
  startAt: number,
  endAt: number
): SessionTokenUsage {
  const samples = runtime?.tokenSamples
  if (samples && samples.length > 0) {
    let inTok = 0
    let outTok = 0
    let cachedTok = 0
    let totTok = 0
    let mixedCostUsd = 0
    let hasExplicitCost = false
    const modelTotals = new Map<string, number>()
    for (const s of samples) {
      if (s.timestamp >= startAt && s.timestamp <= endAt) {
        inTok += s.inputTokens
        outTok += s.outputTokens
        cachedTok += s.cachedTokens
        const sampleTot = s.totalTokens ?? (s.inputTokens + s.outputTokens)
        totTok += sampleTot
        if (typeof s.costUsd === 'number' && Number.isFinite(s.costUsd) && s.costUsd > 0) {
          hasExplicitCost = true
          mixedCostUsd += s.costUsd
        } else {
          mixedCostUsd += calculateTokenCostUsd(
            tool,
            s.inputTokens,
            s.outputTokens,
            s.cachedTokens
          ).costUsd
        }
        const m = normalizeModelName(s.model)
        if (m) modelTotals.set(m, (modelTotals.get(m) ?? 0) + sampleTot)
      }
    }
    let dominantModel = normalizeModelName(runtime?.tokenUsage?.model)
    let bestModelTok = -1
    for (const [m, tok] of modelTotals.entries()) {
      if (tok > bestModelTok) {
        bestModelTok = tok
        dominantModel = m
      }
    }
    return buildTokenUsage(tool, inTok, outTok, cachedTok, {
      totalTokens: totTok,
      explicitCostUsd: hasExplicitCost ? mixedCostUsd : undefined,
      isEstimated: false,
      model: dominantModel
    })
  }

  const turns = runtime?.turns ?? fallbackTurns
  const windowTurns = turns.filter((turn) => {
    const turnEnd = turn.assistantReplyAt ?? turn.userSentAt
    return turn.userSentAt <= endAt && turnEnd >= startAt
  })

  if (runtime?.tokenUsage && runtime.tokenUsage.totalTokens > 0) {
    if (turns.length === 0 || windowTurns.length === turns.length) {
      return runtime.tokenUsage
    }
    if (windowTurns.length === 0) {
      return buildTokenUsage(tool, 0, 0, 0, {
        isEstimated: runtime.tokenUsage.isEstimated,
        model: runtime.tokenUsage.model
      })
    }
    const ratio = windowTurns.length / turns.length
    const scaledExplicitCost =
      runtime.tokenUsage.estimatedCostUsd > 0
        ? runtime.tokenUsage.estimatedCostUsd * ratio
        : undefined
    return buildTokenUsage(
      tool,
      runtime.tokenUsage.inputTokens * ratio,
      runtime.tokenUsage.outputTokens * ratio,
      runtime.tokenUsage.cachedTokens * ratio,
      {
        totalTokens: runtime.tokenUsage.totalTokens * ratio,
        explicitCostUsd: scaledExplicitCost,
        isEstimated: runtime.tokenUsage.isEstimated,
        model: runtime.tokenUsage.model
      }
    )
  }

  return estimateTokenUsageFromTurns(tool, windowTurns)
}
