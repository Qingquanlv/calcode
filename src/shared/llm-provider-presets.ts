import { t } from './i18n'
import type { LlmProviderAuthMode } from './types'

// The client appends /models or /chat/completions. Credentials belong in the key field.
export function providerEndpoint(baseUrl: string): URL | null {
  const url = URL.parse(baseUrl)
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
      /[?#]/.test(baseUrl)) return null
  return url
}

export interface LlmProviderPreset {
  id: string
  name: string
  shortLabel: string
  authMode: LlmProviderAuthMode
  baseUrl: string
  defaultModels: string[]
  description: string
}

export const LLM_PROVIDER_PRESETS: ReadonlyArray<LlmProviderPreset> = [
  // Coding Plan / Subscription tiers
  {
    id: 'opencode-go',
    name: 'OpenCode Go',
    shortLabel: 'Go',
    authMode: 'coding-plan',
    baseUrl: 'https://opencode.ai/zen/go/v1',
    defaultModels: ['glm-5', 'kimi-k2.5', 'minimax-m2.7', 'deepseek-v4.1-flash'],
    get description() { return t('OpenCode Go 订阅计划（自动附带会话路由头）') }
  },
  {
    id: 'zhipu-coding',
    get name() { return t('智谱 Coding') },
    shortLabel: 'GLM',
    authMode: 'coding-plan',
    baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
    defaultModels: ['glm-4.7', 'glm-4.6', 'glm-4.5'],
    get description() { return t('智谱 BigModel GLM Coding Plan 专属端点') }
  },
  {
    id: 'kimi-coding',
    name: 'Kimi Coding',
    shortLabel: 'Kimi',
    authMode: 'coding-plan',
    baseUrl: 'https://api.kimi.com/coding/v1',
    defaultModels: ['kimi-for-coding', 'kimi-k2.5'],
    get description() { return t('Moonshot Kimi Coding Plan 订阅端点') }
  },
  {
    id: 'minimax-coding',
    name: 'MiniMax Coding',
    shortLabel: 'MiniMax',
    authMode: 'coding-plan',
    baseUrl: 'https://api.minimaxi.com/v1',
    defaultModels: ['MiniMax-M2.5', 'MiniMax-M2.1'],
    get description() { return t('MiniMax Coding Plan OpenAI 兼容端点') }
  },
  {
    id: 'bailian-coding',
    get name() { return t('百炼 Coding') },
    get shortLabel() { return t('百炼') },
    authMode: 'coding-plan',
    baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
    defaultModels: ['qwen3-coder-plus', 'qwen3.5-plus', 'glm-5', 'kimi-k2.5'],
    get description() { return t('阿里云百炼 Coding Plan 统一端点') }
  },
  {
    id: 'ark-coding',
    get name() { return t('方舟 Coding') },
    get shortLabel() { return t('方舟') },
    authMode: 'coding-plan',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
    defaultModels: ['doubao-seed-code', 'deepseek-v3.2'],
    get description() { return t('火山引擎方舟 Coding Plan 端点') }
  },

  // Standard API Key providers
  {
    id: 'openai',
    name: 'OpenAI',
    shortLabel: 'OpenAI',
    authMode: 'api-key',
    baseUrl: 'https://api.openai.com/v1',
    defaultModels: ['gpt-4.1', 'gpt-4o', 'gpt-4o-mini', 'o3-mini'],
    get description() { return t('OpenAI 官方 API Key 接口') }
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    shortLabel: 'DS',
    authMode: 'api-key',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModels: ['deepseek-chat', 'deepseek-reasoner'],
    get description() { return t('DeepSeek 官方 API Key 接口') }
  },
  {
    id: 'opencode-zen',
    name: 'OpenCode Zen',
    shortLabel: 'Zen',
    authMode: 'api-key',
    baseUrl: 'https://opencode.ai/zen/v1',
    defaultModels: ['deepseek-v4.1-flash', 'glm-5', 'kimi-k2.5'],
    get description() { return t('OpenCode Zen 按量 API 接口') }
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    shortLabel: 'OR',
    authMode: 'api-key',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModels: ['anthropic/claude-sonnet-4', 'openai/gpt-4.1', 'google/gemini-2.5-pro'],
    get description() { return t('OpenRouter 聚合 API Key 网关') }
  },
  {
    id: 'custom',
    get name() { return t('自定义提供商') },
    get shortLabel() { return t('自定义') },
    authMode: 'api-key',
    baseUrl: '',
    defaultModels: [],
    get description() { return t('任意 OpenAI 兼容 API Key 或自建/第三方 Coding Plan 端点') }
  }
]

export function findLlmPresetById(presetId?: string): LlmProviderPreset | undefined {
  if (!presetId) return undefined
  return LLM_PROVIDER_PRESETS.find((p) => p.id === presetId)
}

export function inferPresetFromBaseUrl(baseUrl: string): LlmProviderPreset {
  const lower = baseUrl.trim().toLowerCase()
  if (lower.includes('opencode.ai/zen/go') || lower.includes('opencode.ai/inference/go')) {
    return LLM_PROVIDER_PRESETS.find((p) => p.id === 'opencode-go')!
  }
  if (lower.includes('opencode.ai')) {
    return LLM_PROVIDER_PRESETS.find((p) => p.id === 'opencode-zen')!
  }
  if (lower.includes('bigmodel.cn')) {
    return LLM_PROVIDER_PRESETS.find((p) => p.id === 'zhipu-coding')!
  }
  if (lower.includes('api.kimi.com') || lower.includes('moonshot.cn')) {
    return LLM_PROVIDER_PRESETS.find((p) => p.id === 'kimi-coding')!
  }
  if (lower.includes('minimaxi.com') || lower.includes('minimax.chat')) {
    return LLM_PROVIDER_PRESETS.find((p) => p.id === 'minimax-coding')!
  }
  if (lower.includes('dashscope.aliyuncs.com')) {
    return LLM_PROVIDER_PRESETS.find((p) => p.id === 'bailian-coding')!
  }
  if (lower.includes('volces.com')) {
    return LLM_PROVIDER_PRESETS.find((p) => p.id === 'ark-coding')!
  }
  if (lower.includes('deepseek.com')) {
    return LLM_PROVIDER_PRESETS.find((p) => p.id === 'deepseek')!
  }
  if (lower.includes('openrouter.ai')) {
    return LLM_PROVIDER_PRESETS.find((p) => p.id === 'openrouter')!
  }
  if (lower.includes('api.openai.com')) {
    return LLM_PROVIDER_PRESETS.find((p) => p.id === 'openai')!
  }
  return LLM_PROVIDER_PRESETS.find((p) => p.id === 'custom')!
}
