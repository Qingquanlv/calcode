import { useEffect, useState } from 'react'
import type { ExecutionSkillSummary } from '../../../shared/types'

export interface ExecutionSkillsState {
  skills: ExecutionSkillSummary[]
  loading: boolean
}

export function useExecutionSkills(
  projectId: string | null | undefined,
  enabled = true
): ExecutionSkillsState {
  const [state, setState] = useState<ExecutionSkillsState>({ skills: [], loading: false })
  const normalizedProjectId = projectId?.trim() || null

  useEffect(() => {
    if (!enabled) return
    const listSkills = window.api?.listExecutionSkills
    if (!listSkills) {
      setState({ skills: [], loading: false })
      return
    }
    let active = true
    setState((prev) => ({ ...prev, loading: true }))
    void listSkills(normalizedProjectId)
      .then((skills) => {
        if (active) setState({ skills, loading: false })
      })
      .catch(() => {
        if (active) setState({ skills: [], loading: false })
      })
    return () => {
      active = false
    }
  }, [normalizedProjectId, enabled])

  return state
}
