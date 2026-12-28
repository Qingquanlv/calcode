import { Cpu } from 'lucide-react'
import type { ToolType } from '../../../shared/types'
import anthropicLogo from '../assets/provider-logos/anthropic.svg'
import antigravityLogo from '../assets/provider-logos/antigravity.svg'
import bailianLogo from '../assets/provider-logos/bailian-coding-plan.svg'
import deepseekLogo from '../assets/provider-logos/deepseek.svg'
import kimiLogo from '../assets/provider-logos/kimi-for-coding.svg'
import minimaxLogo from '../assets/provider-logos/minimax-coding-plan.svg'
import openaiLogo from '../assets/provider-logos/openai.svg'
import opencodeLogo from '../assets/provider-logos/opencode.svg'
import openrouterLogo from '../assets/provider-logos/openrouter.svg'
import volcengineLogo from '../assets/provider-logos/volcengine.svg'
import zhipuLogo from '../assets/provider-logos/zhipuai-coding-plan.svg'

const PROVIDER_LOGO_SRC_MAP: Record<string, string> = {
  openai: openaiLogo,
  anthropic: anthropicLogo,
  antigravity: antigravityLogo,
  agy: antigravityLogo,
  deepseek: deepseekLogo,
  'opencode-go': opencodeLogo,
  'opencode-zen': opencodeLogo,
  opencode: opencodeLogo,
  openrouter: openrouterLogo,
  'zhipu-coding': zhipuLogo,
  'kimi-coding': kimiLogo,
  'minimax-coding': minimaxLogo,
  'bailian-coding': bailianLogo,
  'ark-coding': volcengineLogo
}

const TOOL_BRAND_PRESET_MAP: Record<ToolType, string> = {
  codex: 'openai',
  'claude-code': 'anthropic',
  antigravity: 'antigravity',
  agy: 'antigravity',
  opencode: 'opencode',
  'deepseek-harness': 'deepseek'
}

export function toolToBrandPreset(tool: ToolType | null | undefined): string | null {
  if (!tool) return null
  return TOOL_BRAND_PRESET_MAP[tool] ?? null
}

export function ProviderBrandIcon({
  presetId,
  className = 'w-3.5 h-3.5'
}: {
  presetId: string
  className?: string
}) {
  const src = PROVIDER_LOGO_SRC_MAP[presetId]
  if (!src) return <Cpu aria-hidden="true" data-provider-brand={presetId} className={className} />

  // Vite inlines small SVGs as data URLs containing single-quoted attributes.
  const mask = `url("${src}") center / contain no-repeat`
  return (
    <span
      aria-hidden="true"
      data-provider-brand={presetId}
      className={`inline-block shrink-0 bg-current ${className}`}
      style={{ mask, WebkitMask: mask }}
    />
  )
}
