import { useEffect, useState } from 'react'
import type { ExecutionSkillSummary } from '../../../shared/types'

export interface ExecutionSkillsState {
  skills: ExecutionSkillSummary[]
  loading: boolean
}

const GLOBAL_SKILLS_KEY = '__global__'

export function useExecutionSkills(
  projectId: string | null | undefined,
  enabled = true
): ExecutionSkillsState {
  const normalizedProjectId = projectId?.trim() || null
  const requestKey = normalizedProjectId ?? GLOBAL_SKILLS_KEY
  const [loaded, setLoaded] = useState<{ key: string | null; skills: ExecutionSkillSummary[] }>({
    key: null,
    skills: []
  })

  useEffect(() => {
    if (!enabled) return
    const listSkills = window.api?.listExecutionSkills
    if (!listSkills) {
      setLoaded({ key: requestKey, skills: [] })
      return
    }
    let active = true
    void listSkills(normalizedProjectId)
      .then((skills) => {
        if (active) setLoaded({ key: requestKey, skills })
      })
      .catch(() => {
        if (active) setLoaded({ key: requestKey, skills: [] })
      })
    return () => {
      active = false
    }
  }, [normalizedProjectId, requestKey, enabled])

  const hasApi = typeof window !== 'undefined' && Boolean(window.api?.listExecutionSkills)
  const ready = loaded.key === requestKey
  return {
    skills: ready ? loaded.skills : [],
    loading: Boolean(enabled && hasApi && !ready)
  }
}
