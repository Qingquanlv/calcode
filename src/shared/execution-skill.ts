import type { AgentLauncherTool, ExecutionSkillSummary } from './types'

/**
 * Resolves the effective execution skill across CalCode's 3-layer hierarchy:
 * 1. Task-level override (`undefined` = inherit; `null` or `''` = explicitly disabled)
 * 2. Repository listener override (`undefined` or `null` = inherit project; `''` = explicitly disabled)
 * 3. Project default (`null` or `''` = none)
 */
export function resolveEffectiveExecutionSkill(input: {
  taskSkill?: string | null
  bindingSkill?: string | null
  projectSkill?: string | null
}): string | null {
  if (input.taskSkill !== undefined) {
    return input.taskSkill?.trim() || null
  }
  if (input.bindingSkill !== undefined && input.bindingSkill !== null) {
    return input.bindingSkill.trim() || null
  }
  return input.projectSkill?.trim() || null
}

/** Splits discovered skills into native-engine vs cross-engine fallback groups. */
export function splitExecutionSkillsByEngine(
  skills: readonly ExecutionSkillSummary[],
  agentTool?: AgentLauncherTool | null
): {
  nativeSkills: ExecutionSkillSummary[]
  fallbackSkills: ExecutionSkillSummary[]
} {
  if (!agentTool) {
    return { nativeSkills: [...skills], fallbackSkills: [] }
  }
  const nativeSkills: ExecutionSkillSummary[] = []
  const fallbackSkills: ExecutionSkillSummary[] = []
  for (const skill of skills) {
    if (skill.nativeTools.includes(agentTool)) nativeSkills.push(skill)
    else fallbackSkills.push(skill)
  }
  return { nativeSkills, fallbackSkills }
}
