import { useCallback, useEffect, useRef, useState } from 'react'
import type { Breakdown } from '../../../shared/workbench'

interface PlanSelection {
  plan: Breakdown
  indices: number[]
  revisionChanged: boolean
}

/** A selection belongs to a single immutable revision, including across retries. */
export function useTagPlan(tagId: string | undefined, visible: boolean, toast: (message: string, kind: 'error') => void) {
  const [selection, setSelection] = useState<PlanSelection | null>(null)
  const request = useRef(0)
  const currentTag = useRef(tagId)
  const onError = useRef(toast)
  useEffect(() => { onError.current = toast }, [toast])

  const refreshPlan = useCallback(async () => {
    if (!tagId || currentTag.current !== tagId) return
    const token = ++request.current
    try {
      const plan = await window.api?.getTagPlan?.(tagId)
      if (token !== request.current) return
      setSelection(previous => {
        if (!plan || plan.tagId !== tagId) return null
        if (previous?.plan.tagId === tagId && previous.plan.id === plan.id) return previous
        const revisionChanged = previous?.plan.tagId === tagId
        return { plan, revisionChanged, indices: revisionChanged ? [] : plan.steps.map((_, index) => index) }
      })
    } catch (err) {
      if (token === request.current) onError.current(String(err), 'error')
    }
  }, [tagId])

  useEffect(() => {
    currentTag.current = tagId
    setSelection(previous => previous?.plan.tagId === tagId ? previous : null)
    if (visible) void refreshPlan()
    const unsubscribe = visible && tagId ? window.api?.onTaskChatUpdated?.(thread => {
      if (thread === `tag:${tagId}`) void refreshPlan()
    }) : undefined
    return () => {
      unsubscribe?.()
      currentTag.current = undefined
      request.current++
    }
  }, [refreshPlan, tagId, visible])

  const clearPlan = (revision?: string) => {
    if (currentTag.current !== tagId) return
    request.current++
    setSelection(previous => revision && previous?.plan.id !== revision ? previous : null)
  }
  const togglePlanStep = (index: number) => {
    setSelection(previous => {
      if (!previous || previous.plan.tagId !== tagId) return previous
      const { indices } = previous
      return {
        ...previous,
        revisionChanged: false,
        indices: indices.includes(index)
          ? indices.filter(item => item !== index)
          : [...indices, index].sort((a, b) => a - b)
      }
    })
  }
  const active = selection?.plan.tagId === tagId ? selection : null
  return {
    plan: active?.plan ?? null, selectedStepIndices: active?.indices ?? [],
    revisionChanged: active?.revisionChanged ?? false,
    refreshPlan, clearPlan, togglePlanStep
  }
}
