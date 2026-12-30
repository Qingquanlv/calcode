import { t } from '../../shared/i18n'
import { agentDefaults, parseAgentProviderId, supportsCli, toAgentProviderId, TOOL_ORDER } from '../../shared/agents'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { AppCacheDb } from '../db/app-cache'
import { inferPresetFromBaseUrl, providerEndpoint } from '../../shared/llm-provider-presets'
import type {
  AgentEffortLevel,
  AgentInteractionMode,
  AppSettings,
  DashboardRange,
  DashboardTargetOverrides,
  DashboardTargetsByRange,
  SettingsPatch,
  DiscoverLlmModelsResult,
  LlmProviderAuthMode,
  LlmProviderConfig,
  SaveLlmProviderInput,
  ToolType
} from '../../shared/types'
import type { ConnectionResult, ModelProbe, OnboardingAction } from '../../shared/onboarding'
import { buildOpenAiHeaders, callChatCompletion, extractChoiceText, fetchModelJson } from './openai-client'
import { DEFAULT_DAILY_BUDGET_USD } from './tag-budget-guard'

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(buf: Buffer): string
}

const DEFAULT_BASE_URL = 'https://api.openai.com/v1'
const DEFAULT_MODEL = 'gpt-4o-mini'
const DEFAULT_CUSTOM_PROMPT = ''

const KEY_BASE_URL = 'settings_base_url'
const KEY_MODEL = 'settings_model'
const KEY_CUSTOM_PROMPT = 'settings_custom_prompt'
const KEY_INCLUDED_CALENDARS = 'settings_included_calendars'
const KEY_DEFAULT_WRITE_CALENDAR = 'settings_default_write_calendar'
const KEY_API_KEY_ENCRYPTED = 'api_key_encrypted'
const KEY_NOTIFY_ON_REPLY = 'settings_notify_on_reply'
const KEY_CLOSE_TO_TRAY = 'settings_close_to_tray'
const KEY_DAILY_DISPATCH_BUDGET_USD = 'settings_daily_dispatch_budget_usd'
const DAILY_DISPATCH_BUDGET_BOUNDS = { min: 1, max: 100_000 }
const KEY_ENABLED_AGENTS = 'settings_enabled_agents'
const KEY_ONBOARDING = 'onboarding_v2'
const KEY_AGENT_COMMANDS = 'settings_agent_commands'
const KEY_AGENT_MODES = 'settings_agent_modes'
const KEY_LLM_PROVIDERS = 'settings_llm_providers_v1'
const KEY_ACTIVE_LLM_PROVIDER_ID = 'settings_active_llm_provider_id'
const KEY_ACTIVE_LLM_MODEL = 'settings_active_llm_model'
const KEY_ACTIVE_LLM_EFFORT = 'settings_active_llm_effort'
const VALID_LLM_EFFORTS = new Set<AgentEffortLevel>(['default', 'low', 'medium', 'high', 'xhigh', 'max'])

function parseSavedEffort(raw: string | null | undefined): AgentEffortLevel | undefined {
  const clean = raw?.trim() as AgentEffortLevel | undefined
  return clean && VALID_LLM_EFFORTS.has(clean) ? clean : undefined
}
const KEY_LLM_PROVIDER_KEY_PREFIX = 'llm_provider_key_'
export const KEY_DASHBOARD_TARGETS = 'settings_dashboard_targets_v1'

const DASHBOARD_RANGES: ReadonlyArray<DashboardRange> = ['today', 'week', 'month', 'custom']
const DASHBOARD_TARGET_BOUNDS: Record<keyof DashboardTargetOverrides, { min: number; max: number }> = {
  taskDelivery: { min: 1, max: 1000 },
  taskOnTimePct: { min: 1, max: 100 },
  taskMedianCycleHours: { min: 0.1, max: 24 * 90 },
  subtaskDelivery: { min: 1, max: 5000 },
  subtaskAvgMin: { min: 1, max: 24 * 60 },
  subtaskConcurrencyMin: { min: 0.1, max: 50 },
  subtaskConcurrencyMax: { min: 0.1, max: 50 },
  costBudgetUsd: { min: 1, max: 100_000 }
}

function sanitizeTargetValue(
  key: keyof DashboardTargetOverrides,
  raw: unknown
): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined
  const { min, max } = DASHBOARD_TARGET_BOUNDS[key]
  if (raw < min || raw > max) return undefined
  return Number(raw.toFixed(2))
}

export function parseDashboardTargetsByRange(raw: string | null): DashboardTargetsByRange {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: DashboardTargetsByRange = {}
    const rec = parsed as Record<string, unknown>
    for (const range of DASHBOARD_RANGES) {
      const entry = rec[range]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      const cleaned: DashboardTargetOverrides = {}
      const entryRec = entry as Record<string, unknown>
      for (const key of Object.keys(DASHBOARD_TARGET_BOUNDS) as Array<keyof DashboardTargetOverrides>) {
        const val = sanitizeTargetValue(key, entryRec[key])
        if (val !== undefined) cleaned[key] = val
      }
      if (Object.keys(cleaned).length > 0) {
        out[range] = cleaned
      }
    }
    return out
  } catch {
    return {}
  }
}

interface StoredLlmProviderMeta {
  id: string
  presetId: string
  name: string
  authMode: LlmProviderAuthMode
  baseUrl: string
  models: string[]
  enabled: boolean
}

/** A saved key belongs to the origin the user configured, including its scheme and port. */
function validateProviderEndpoint(baseUrl: string, reuseFrom?: StoredLlmProviderMeta): void {
  const url = providerEndpoint(baseUrl)
  if (!url) {
    throw new Error(t('请使用不含账号、密码、查询参数或片段的 HTTP 或 HTTPS 接口地址'))
  }
  if (reuseFrom && providerEndpoint(reuseFrom.baseUrl)?.origin !== url.origin) {
    throw new Error(t('接口地址的协议、域名或端口已变更，请重新填写密钥'))
  }
}

export interface ResolvedLlmCredentials {
  providerId: string | null
  providerName: string
  baseUrl: string
  model: string
  apiKey: string
}

function readAgentRecord(raw: string | null): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function cleanAgentCommands(record: Record<string, unknown>): Partial<Record<ToolType, string>> {
  const result: Partial<Record<ToolType, string>> = {}
  for (const tool of TOOL_ORDER) {
    if (!supportsCli(tool)) continue
    const value = record[tool]
    if (typeof value === 'string' && value.trim()) result[tool] = value.trim()
  }
  // Legacy settings stored custom `agy` binary path under `antigravity` before the AGY Client / AGY CLI split.
  if (!result.agy && typeof record.antigravity === 'string' && record.antigravity.trim()) {
    result.agy = record.antigravity.trim()
  }
  return result
}

function parseAgentModes(raw: string | null): Record<ToolType, AgentInteractionMode> {
  const saved = readAgentRecord(raw)
  const modes = agentDefaults<AgentInteractionMode>('chat')
  for (const tool of TOOL_ORDER) {
    if (saved[tool] === 'cli') modes[tool] = 'cli'
  }
  // Fixed-surface tools: AGY Client is Desktop-only, AGY CLI is CLI-only.
  modes.antigravity = 'chat'
  modes.agy = 'cli'
  return modes
}

function loadElectronSafeStorage(): SafeStorageAdapter | null {
  if (!process.versions?.electron) return null
  try {
    if (typeof require === 'function') {
      const mod = require('electron') as { safeStorage?: SafeStorageAdapter } | string
      if (mod && typeof mod === 'object' && mod.safeStorage) {
        return mod.safeStorage
      }
    }
  } catch {
    // Ignore when CommonJS require('electron') is unavailable
  }

  return null
}

const LOCAL_CIPHER_MAGIC = Buffer.from('ASG2', 'ascii')

/**
 * Local 0600-protected AES-256-GCM storage adapter for Electron desktop builds.
 * Keeps API keys encrypted at rest in SQLite without ever invoking macOS Keychain / Electron safeStorage.
 */
export function createLocalKeySafeStorage(keyFilePath: string): SafeStorageAdapter {
  let cachedKey: Buffer | null = null

  const getOrCreateKey = (): Buffer => {
    if (cachedKey) return cachedKey
    const existing = lstatSync(keyFilePath, { throwIfNoEntry: false })
    if (!existing) {
      mkdirSync(dirname(keyFilePath), { recursive: true, mode: 0o700 })
      const key = randomBytes(32)
      writeFileSync(keyFilePath, key.toString('hex'), { mode: 0o600, flag: 'wx' })
      cachedKey = key
      return key
    }
    if (existing.isSymbolicLink()) throw new Error('Invalid local key file')
    const openFlags =
      process.platform === 'win32'
        ? constants.O_RDONLY
        : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    const fd = openSync(keyFilePath, openFlags)
    try {
      const stat = fstatSync(fd)
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128) throw new Error('Invalid local key file')
      if (process.platform !== 'win32' && (stat.mode & 0o077)) fchmodSync(fd, 0o600)
      const raw = readFileSync(fd)
      if (raw.length === 32) cachedKey = raw
      else {
        const hex = raw.toString('utf8').trim()
        if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error('Invalid local key')
        cachedKey = Buffer.from(hex, 'hex')
      }
      return cachedKey
    } finally {
      closeSync(fd)
    }
  }

  return {
    isEncryptionAvailable(): boolean {
      try {
        getOrCreateKey()
        return true
      } catch {
        return false
      }
    },
    encryptString(plain: string): Buffer {
      const key = getOrCreateKey()
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      return Buffer.concat([LOCAL_CIPHER_MAGIC, iv, tag, encrypted])
    },
    decryptString(buf: Buffer): string {
      if (buf.length > 4 + 12 + 16 && buf.subarray(0, 4).equals(LOCAL_CIPHER_MAGIC)) {
        const key = getOrCreateKey()
        const iv = buf.subarray(4, 16)
        const tag = buf.subarray(16, 32)
        const ciphertext = buf.subarray(32)
        const decipher = createDecipheriv('aes-256-gcm', key, iv)
        decipher.setAuthTag(tag)
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
      }
      throw new Error(t('无法解密旧版密钥，请重新填写并保存 API Key'))
    }
  }
}

function createDefaultSafeStorageAdapter(): SafeStorageAdapter {
  let resolved: SafeStorageAdapter | null | undefined

  const getAdapter = (): SafeStorageAdapter | null => {
    if (resolved === undefined) {
      resolved = loadElectronSafeStorage()
    }
    return resolved
  }

  return {
    isEncryptionAvailable(): boolean {
      return getAdapter()?.isEncryptionAvailable() ?? false
    },
    encryptString(plain: string): Buffer {
      const adapter = getAdapter()
      if (!adapter) {
        throw new Error('Electron safeStorage is unavailable')
      }
      return adapter.encryptString(plain)
    },
    decryptString(buf: Buffer): string {
      const adapter = getAdapter()
      if (!adapter) {
        throw new Error('Electron safeStorage is unavailable')
      }
      return adapter.decryptString(buf)
    }
  }
}

function parseIncludedCalendars(raw: string | null): string[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

/**
 * Manages preferences and API keys using the storage adapter supplied at startup.
 */
export class SettingsStore {
  private readonly cache: AppCacheDb
  private readonly safeStorage: SafeStorageAdapter

  constructor(cache: AppCacheDb, safeStorageAdapter?: SafeStorageAdapter) {
    this.cache = cache
    this.safeStorage = safeStorageAdapter ?? createDefaultSafeStorageAdapter()
  }

  initializeOnboarding(newProfile: boolean): void {
    if (!newProfile) return
    // The board starts before the first renderer. Opt out every source before discovery.
    this.cache.runInTransaction(() => {
      this.cache.setSetting(KEY_ENABLED_AGENTS, JSON.stringify(agentDefaults(false)))
      this.cache.setSetting(KEY_ONBOARDING, 'pending')
    })
  }

  onboarding(action: OnboardingAction): boolean {
    if (action === 'claim') {
      if (this.cache.getSetting(KEY_ONBOARDING) !== 'pending') return false
      this.cache.setSetting(KEY_ONBOARDING, 'seen')
      return true
    }
    if (action !== 'completed' && action !== 'skipped') throw new TypeError('Invalid onboarding action')
    this.cache.setSetting(KEY_ONBOARDING, action)
    return false
  }

  private parseStoredProviders(raw: string | null): StoredLlmProviderMeta[] {
    if (!raw) return []
    try {
      const parsed: unknown = JSON.parse(raw)
      if (!Array.isArray(parsed)) return []
      const out: StoredLlmProviderMeta[] = []
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue
        const rec = item as Record<string, unknown>
        const id = typeof rec.id === 'string' ? rec.id.trim() : ''
        const name = typeof rec.name === 'string' ? rec.name.trim() : ''
        const baseUrl = typeof rec.baseUrl === 'string' ? rec.baseUrl.trim() : ''
        if (!id || !name || !baseUrl) continue
        const presetId = typeof rec.presetId === 'string' && rec.presetId.trim() ? rec.presetId.trim() : 'custom'
        const authMode: LlmProviderAuthMode =
          rec.authMode === 'coding-plan' ? 'coding-plan' : 'api-key'
        const models = Array.isArray(rec.models)
          ? Array.from(
              new Set(
                rec.models
                  .filter((m): m is string => typeof m === 'string')
                  .map((m) => m.trim())
                  .filter(Boolean)
              )
            )
          : []
        out.push({
          id,
          presetId,
          name,
          authMode,
          baseUrl,
          models,
          enabled: rec.enabled !== false
        })
      }
      return out
    } catch {
      return []
    }
  }

  /**
   * Transparently migrates a legacy single-API-key configuration into the new
   * multi-provider list on first read so existing users keep their setup intact.
   */
  private loadOrMigrateStoredProviders(): StoredLlmProviderMeta[] {
    const raw = this.cache.getSetting(KEY_LLM_PROVIDERS)
    if (raw !== null) {
      return this.parseStoredProviders(raw)
    }
    return this.migrateLegacyProvider()
  }

  private migrateLegacyProvider(): StoredLlmProviderMeta[] {
    const legacyEncrypted = this.cache.getSetting(KEY_API_KEY_ENCRYPTED)
    if (!legacyEncrypted) {
      return []
    }

    const legacyBaseUrl = this.cache.getSetting(KEY_BASE_URL)?.trim() || DEFAULT_BASE_URL
    const legacyModel = this.cache.getSetting(KEY_MODEL)?.trim() || DEFAULT_MODEL
    const inferred = inferPresetFromBaseUrl(legacyBaseUrl)
    const migratedId = inferred.id === 'custom' ? `custom-${randomUUID().slice(0, 8)}` : inferred.id
    const models = Array.from(
      new Set([legacyModel, ...inferred.defaultModels].filter(Boolean))
    )

    const migrated: StoredLlmProviderMeta = {
      id: migratedId,
      presetId: inferred.id,
      name: inferred.id === 'custom' ? t('已迁移提供商') : inferred.name,
      authMode: inferred.authMode,
      baseUrl: legacyBaseUrl,
      models,
      enabled: true
    }

    this.cache.runInTransaction(() => {
      this.cache.setSetting(`${KEY_LLM_PROVIDER_KEY_PREFIX}${migratedId}`, legacyEncrypted)
      this.cache.setSetting(KEY_LLM_PROVIDERS, JSON.stringify([migrated]))
      this.cache.setSetting(KEY_ACTIVE_LLM_PROVIDER_ID, migratedId)
      this.cache.setSetting(KEY_ACTIVE_LLM_MODEL, legacyModel)
    })
    return [migrated]
  }

  private decryptStoredKey(settingKey: string): string | null {
    const encoded = this.cache.getSetting(settingKey)
    if (!encoded) return null
    if (!this.safeStorage.isEncryptionAvailable()) return null
    try {
      const encryptedBuf = Buffer.from(encoded, 'base64')
      const decrypted = this.safeStorage.decryptString(encryptedBuf).trim()
      return decrypted || null
    } catch {
      return null
    }
  }

  private encryptAndStoreKey(settingKey: string, plainKey: string): void {
    const trimmed = plainKey.trim()
    if (!trimmed) {
      this.cache.setSetting(settingKey, '')
      return
    }
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error(t('系统安全存储不可用，无法加密保存 API Key'))
    }
    const encrypted = this.safeStorage.encryptString(trimmed)
    this.cache.setSetting(settingKey, encrypted.toString('base64'))
  }

  // Updated by the normal settings lifecycle. Polling never migrates or decrypts keys.
  private quotaProviders: { id: string; missingKey: boolean }[] = []
  private quotaProviderMeta = new Map<string, { name: string; presetId: string }>()

  getQuotaSources() {
    return { enabledAgents: this.getAgentSettings().enabledAgents, providers: this.quotaProviders }
  }

  getQuotaProviderMeta(providerId: string): { name: string; presetId: string } | null {
    return this.quotaProviderMeta.get(providerId) ?? null
  }

  /** Returns public metadata for all configured LLM providers (never exposes raw API keys). */
  getLlmProviders(): LlmProviderConfig[] {
    const stored = this.loadOrMigrateStoredProviders()
    const providers = stored.map((p) => providerEndpoint(p.baseUrl)
      ? { ...p, hasApiKey: this.getLlmProviderApiKey(p.id) !== null }
      : { ...p, baseUrl: '', hasApiKey: false })
    this.quotaProviderMeta.clear()
    this.quotaProviders = providers.filter(p => p.enabled && !p.id.startsWith('agent:'))
      .map(({ id, name, presetId, hasApiKey }) => {
        this.quotaProviderMeta.set(id, { name, presetId })
        return {
          id, missingKey: !hasApiKey && !this.cache.getSetting(KEY_LLM_PROVIDER_KEY_PREFIX + id)
        }
      })
    return providers
  }

  /** Decrypts a specific provider's stored API key. */
  getLlmProviderApiKey(providerId: string): string | null {
    return this.decryptStoredKey(`${KEY_LLM_PROVIDER_KEY_PREFIX}${providerId}`)
  }

  /** An explicit request must never be silently routed to a different provider. */
  resolveLlmCredentials(
    preferredProviderId?: string,
    preferredModel?: string
  ): ResolvedLlmCredentials | null {
    const settings = this.getSettings()
    const explicitId = preferredProviderId?.trim()
    const activeIsCli = !explicitId && Boolean(parseAgentProviderId(settings.activeLlmProviderId))
    const chosen = activeIsCli
      ? settings.llmProviders?.find((p) => p.enabled && p.hasApiKey)
      : settings.llmProviders?.find(
          (p) => p.id === (explicitId || settings.activeLlmProviderId) && p.enabled && p.hasApiKey
        )
    if (!chosen) return null
    const apiKey = this.getLlmProviderApiKey(chosen.id)
    if (!apiKey) return null
    const activeModel =
      !activeIsCli && chosen.id === settings.activeLlmProviderId ? settings.activeLlmModel : undefined
    return {
      providerId: chosen.id,
      providerName: chosen.name,
      baseUrl: chosen.baseUrl.replace(/\/+$/, ''),
      model: preferredModel?.trim() || activeModel || chosen.models[0] || DEFAULT_MODEL,
      apiKey
    }
  }

  /** Creates or updates an LLM provider configuration (API Key or Coding Plan). */
  saveLlmProvider(input: SaveLlmProviderInput): AppSettings {
    const name = input.name.trim()
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '')
    if (!name) throw new Error(t('请填写提供商名称'))
    if (!baseUrl) throw new Error(t('请填写 Base URL'))

    const models = Array.from(
      new Set(input.models.map((m) => m.trim()).filter(Boolean))
    )

    const existing = this.loadOrMigrateStoredProviders()
    const id =
      input.id?.trim() ||
      (input.presetId && input.presetId !== 'custom' && !existing.some((p) => p.id === input.presetId)
        ? input.presetId
        : `${input.presetId || 'custom'}-${randomUUID().slice(0, 8)}`)

    const idx = existing.findIndex((p) => p.id === id)
    validateProviderEndpoint(baseUrl, input.apiKey === undefined ? existing[idx] : undefined)
    const nextEntry: StoredLlmProviderMeta = {
      id,
      presetId: input.presetId?.trim() || 'custom',
      name,
      authMode: input.authMode === 'coding-plan' ? 'coding-plan' : 'api-key',
      baseUrl,
      models,
      enabled: input.enabled !== false
    }

    this.cache.runInTransaction(() => {
      if (input.apiKey !== undefined || idx < 0) {
        this.encryptAndStoreKey(`${KEY_LLM_PROVIDER_KEY_PREFIX}${id}`, input.apiKey ?? '')
      }

      const nextList =
        idx >= 0
          ? existing.map((p, i) => (i === idx ? nextEntry : p))
          : [...existing, nextEntry]
      this.cache.setSetting(KEY_LLM_PROVIDERS, JSON.stringify(nextList))
      // The provider list is authoritative once the user edits it.
      this.cache.setSetting(KEY_API_KEY_ENCRYPTED, '')

      // Auto-select if no active provider yet or if updating the active provider
      const activeId = this.cache.getSetting(KEY_ACTIVE_LLM_PROVIDER_ID)?.trim() || ''
      const hasKeyNow = Boolean(this.cache.getSetting(`${KEY_LLM_PROVIDER_KEY_PREFIX}${id}`))
      if (nextEntry.enabled && hasKeyNow && (!activeId || !nextList.some((p) => p.id === activeId))) {
        this.cache.setSetting(KEY_ACTIVE_LLM_PROVIDER_ID, id)
        if (models.length > 0) {
          this.cache.setSetting(KEY_ACTIVE_LLM_MODEL, models[0])
        }
      } else if (activeId === id) {
        const currentActiveModel = this.cache.getSetting(KEY_ACTIVE_LLM_MODEL)?.trim() || ''
        if (models.length > 0 && (!currentActiveModel || !models.includes(currentActiveModel))) {
          this.cache.setSetting(KEY_ACTIVE_LLM_MODEL, models[0])
        }
      }
    })
    return this.getSettings()
  }

  /** Deletes a configured LLM provider and its stored encrypted key. */
  deleteLlmProvider(providerId: string): AppSettings {
    const existing = this.loadOrMigrateStoredProviders()
    this.cache.runInTransaction(() => {
      const nextList = existing.filter((p) => p.id !== providerId)
      this.cache.setSetting(KEY_LLM_PROVIDERS, JSON.stringify(nextList))
      this.cache.setSetting(`${KEY_LLM_PROVIDER_KEY_PREFIX}${providerId}`, '')
      this.cache.setSetting(KEY_API_KEY_ENCRYPTED, '')

      const activeId = this.cache.getSetting(KEY_ACTIVE_LLM_PROVIDER_ID)?.trim() || ''
      if (activeId === providerId) {
        const fallback = nextList.find(
          (p) => p.enabled && Boolean(this.cache.getSetting(`${KEY_LLM_PROVIDER_KEY_PREFIX}${p.id}`))
        )
        this.cache.setSetting(KEY_ACTIVE_LLM_PROVIDER_ID, fallback?.id ?? '')
        this.cache.setSetting(KEY_ACTIVE_LLM_MODEL, fallback?.models[0] ?? '')
      }
    })
    return this.getSettings()
  }

  async testModel(input: ModelProbe, fetchFn = globalThis.fetch): Promise<ConnectionResult> {
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '')
    const model = input.model.trim()
    if (!model) return { ok: false, error: t('请至少添加一个模型 ID（可手动输入或点击「自动拉取模型」）') }
    const supplied = input.apiKey?.trim()
    const saved = !supplied && input.providerId
      ? this.loadOrMigrateStoredProviders().find(p => p.id === input.providerId) : undefined
    try {
      validateProviderEndpoint(baseUrl, saved)
    } catch {
      return { ok: false, error: t('请检查接口地址，地址变更后需重新输入密钥') }
    }
    const apiKey = supplied || (saved && this.getLlmProviderApiKey(saved.id))
    if (!apiKey) return { ok: false, error: t('请填写 API Key / Coding Plan 密钥') }
    try {
      const result = await callChatCompletion({
        baseUrl, model, apiKey, fetchFn, timeoutMs: 15_000,
        messages: [{ role: 'user', content: 'Reply with OK.' }]
      })
      if (extractChoiceText(result).trim()) return { ok: true }
      return { ok: false, error: t('模型没有返回文本，请检查模型名称或切换模型') }
    } catch (err) {
      // Keep service responses and transport diagnostics out of IPC.
      if (err instanceof Error && /^HTTP \d{3} · /.test(err.message)) return { ok: false, error: err.message }
      return { ok: false, error: t('连接超时或服务不可用，请检查地址与网络后重试') }
    }
  }

  /** Discovers available model IDs from an OpenAI-compatible GET /models endpoint. */
  async discoverLlmModels(
    input: { providerId?: string; baseUrl: string; apiKey?: string },
    fetchFn: typeof fetch = globalThis.fetch
  ): Promise<DiscoverLlmModelsResult> {
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '')
    if (!baseUrl) {
      return { ok: false, models: [], error: t('请先填写 Base URL') }
    }
    try {
      const suppliedKey = input.apiKey?.trim()
      const saved = !suppliedKey && input.providerId
        ? this.loadOrMigrateStoredProviders().find((p) => p.id === input.providerId)
        : undefined
      validateProviderEndpoint(baseUrl, saved)
      const apiKey = suppliedKey || (saved && this.getLlmProviderApiKey(saved.id))
      if (!apiKey) {
        return { ok: false, models: [], error: t('请先填写或保存 API Key 再拉取模型列表') }
      }
      const payload = await fetchModelJson<{
        data?: Array<{ id?: string }>
        models?: Array<{ id?: string } | string>
      }>(fetchFn, `${baseUrl}/models`, {
        method: 'GET',
        headers: buildOpenAiHeaders({
          baseUrl,
          apiKey,
          sessionId: 'calcode-model-discovery'
        }),
        signal: AbortSignal.timeout(15_000)
      })
      const rawIds: string[] = []
      if (Array.isArray(payload.data)) {
        for (const item of payload.data) {
          if (typeof item?.id === 'string' && item.id.trim()) {
            rawIds.push(item.id.trim())
          }
        }
      } else if (Array.isArray(payload.models)) {
        for (const item of payload.models) {
          if (typeof item === 'string' && item.trim()) {
            rawIds.push(item.trim())
          } else if (item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim()) {
            rawIds.push(item.id.trim())
          }
        }
      }

      const unique = Array.from(new Set(rawIds)).sort((a, b) => a.localeCompare(b))
      if (unique.length === 0) {
        return { ok: false, models: [], error: t('接口返回成功但未包含模型列表，可手动输入模型名') }
      }
      return { ok: true, models: unique }
    } catch (err) {
      return {
        ok: false,
        models: [],
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  replyNotificationsEnabled(): boolean {
    return this.cache.getSetting(KEY_NOTIFY_ON_REPLY) !== 'false'
  }

  closeToTrayEnabled(): boolean {
    return this.cache.getSetting(KEY_CLOSE_TO_TRAY) !== 'false'
  }

  getAgentSettings() {
    const enabledAgents = agentDefaults(true)
    const saved = readAgentRecord(this.cache.getSetting(KEY_ENABLED_AGENTS))
    for (const tool of TOOL_ORDER) enabledAgents[tool] = saved[tool] !== false
    // Before the split, the AGY Client switch also controlled AGY CLI sessions.
    if (saved.agy === undefined) enabledAgents.agy = enabledAgents.antigravity
    return {
      enabledAgents,
      agentCommands: cleanAgentCommands(readAgentRecord(this.cache.getSetting(KEY_AGENT_COMMANDS))),
      agentModes: parseAgentModes(this.cache.getSetting(KEY_AGENT_MODES))
    }
  }

  getDefaultWriteCalendar(): string {
    return this.cache.getSetting(KEY_DEFAULT_WRITE_CALENDAR) ?? ''
  }

  getDailyDispatchBudgetUsd(): number | null {
    const raw = this.cache.getSetting(KEY_DAILY_DISPATCH_BUDGET_USD)
    if (raw === null) return DEFAULT_DAILY_BUDGET_USD
    const trimmed = raw.trim().toLowerCase()
    if (!trimmed || trimmed === 'unlimited' || trimmed === 'null') return null
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed) || parsed < DAILY_DISPATCH_BUDGET_BOUNDS.min) {
      return DEFAULT_DAILY_BUDGET_USD
    }
    return Number(Math.min(DAILY_DISPATCH_BUDGET_BOUNDS.max, parsed).toFixed(2))
  }

  /** Returns public application settings without exposing the raw API key. */
  getSettings(): AppSettings {
    const llmProviders = this.getLlmProviders()
    const enabledConfigured = llmProviders.filter((p) => p.enabled && p.hasApiKey)
    const agentSettings = this.getAgentSettings()
    let activeLlmProviderId = this.cache.getSetting(KEY_ACTIVE_LLM_PROVIDER_ID)?.trim() || ''
    const activeAgentTool = parseAgentProviderId(activeLlmProviderId)
    if (activeAgentTool) {
      activeLlmProviderId = toAgentProviderId(activeAgentTool)
    }
    const isEnabledAgentProvider = Boolean(
      activeAgentTool && agentSettings.enabledAgents[activeAgentTool] !== false
    )
    // Keep a damaged endpoint inactive until repaired. Never send its work to another provider.
    const invalidEndpoint = llmProviders.some(p => p.id === activeLlmProviderId && !p.baseUrl)
    if (!isEnabledAgentProvider && !invalidEndpoint && !enabledConfigured.some((p) => p.id === activeLlmProviderId)) {
      activeLlmProviderId = enabledConfigured[0]?.id || ''
    }
    const activeProvider = enabledConfigured.find((p) => p.id === activeLlmProviderId)
    const savedModel = this.cache.getSetting(KEY_ACTIVE_LLM_MODEL)?.trim() || ''
    const activeLlmModel = isEnabledAgentProvider
      ? savedModel || undefined
      : activeProvider?.models.includes(savedModel)
        ? savedModel
        : activeProvider?.models[0]

    const legacyUrl = this.cache.getSetting(KEY_BASE_URL)?.trim() || ''
    const baseUrl = activeProvider?.baseUrl || (providerEndpoint(legacyUrl) ? legacyUrl : DEFAULT_BASE_URL)
    const model =
      activeLlmModel || this.cache.getSetting(KEY_MODEL)?.trim() || DEFAULT_MODEL
    const customPrompt = this.cache.getSetting(KEY_CUSTOM_PROMPT) ?? DEFAULT_CUSTOM_PROMPT
    const includedCalendars = parseIncludedCalendars(
      this.cache.getSetting(KEY_INCLUDED_CALENDARS)
    )
    const hasApiKey = Boolean(activeProvider)

    const activeLlmEffort = parseSavedEffort(this.cache.getSetting(KEY_ACTIVE_LLM_EFFORT))

    return {
      baseUrl,
      model,
      hasApiKey,
      customPrompt,
      includedCalendars,
      defaultWriteCalendar: this.getDefaultWriteCalendar(),
      notifyOnReplyComplete: this.replyNotificationsEnabled(),
      closeToTrayOnClose: this.closeToTrayEnabled(),
      dailyDispatchBudgetUsd: this.getDailyDispatchBudgetUsd(),
      ...agentSettings,
      llmProviders,
      activeLlmProviderId: activeLlmProviderId || undefined,
      activeLlmModel: activeLlmModel || undefined,
      ...(activeLlmEffort ? { activeLlmEffort } : {}),
      dashboardTargets: parseDashboardTargetsByRange(this.cache.getSetting(KEY_DASHBOARD_TARGETS))
    }
  }

  /**
   * Persists partial settings updates. Non-empty apiKey values are encrypted via
   * safeStorage and stored as base64; passing apiKey: '' clears the stored key.
   */
  saveSettings(patch: SettingsPatch): AppSettings {
    this.cache.runInTransaction(() => this.applySettings(patch))
    return this.getSettings()
  }

  private applySettings(patch: SettingsPatch): void {
    if (patch.baseUrl !== undefined || patch.model !== undefined || patch.apiKey !== undefined) {
      // Resolve any old key against its original endpoint before changing the URL.
      const providers = this.loadOrMigrateStoredProviders()
      const only = providers.length === 1 ? providers[0] : undefined
      const baseUrl = patch.baseUrl === undefined ? undefined : patch.baseUrl.trim() || DEFAULT_BASE_URL
      const model = patch.model === undefined ? undefined : patch.model.trim() || DEFAULT_MODEL
      if (baseUrl) validateProviderEndpoint(baseUrl, patch.apiKey === undefined ? only : undefined)
      if (patch.apiKey !== undefined) this.encryptAndStoreKey(KEY_API_KEY_ENCRYPTED, patch.apiKey)
      if (baseUrl) this.cache.setSetting(KEY_BASE_URL, baseUrl)
      if (model) this.cache.setSetting(KEY_MODEL, model)

      if (!providers.length && patch.apiKey?.trim()) {
        this.migrateLegacyProvider()
      } else if (only && patch.activeLlmProviderId === undefined) {
        if (patch.apiKey !== undefined) {
          this.cache.setSetting(
            `${KEY_LLM_PROVIDER_KEY_PREFIX}${only.id}`,
            this.cache.getSetting(KEY_API_KEY_ENCRYPTED) ?? ''
          )
        }
        if (baseUrl) only.baseUrl = baseUrl
        if (model) {
          only.models = Array.from(new Set([model, ...only.models]))
          this.cache.setSetting(KEY_ACTIVE_LLM_MODEL, model)
        }
        this.cache.setSetting(KEY_LLM_PROVIDERS, JSON.stringify(providers))
      }
    }

    if (patch.customPrompt !== undefined) {
      this.cache.setSetting(KEY_CUSTOM_PROMPT, patch.customPrompt)
    }

    if (patch.includedCalendars !== undefined) {
      const normalized = patch.includedCalendars.filter(
        (item): item is string => typeof item === 'string'
      )
      this.cache.setSetting(KEY_INCLUDED_CALENDARS, JSON.stringify(normalized))
    }

    if (patch.defaultWriteCalendar !== undefined) {
      this.cache.setSetting(KEY_DEFAULT_WRITE_CALENDAR, patch.defaultWriteCalendar)
    }

    if (patch.notifyOnReplyComplete !== undefined) {
      this.cache.setSetting(KEY_NOTIFY_ON_REPLY, patch.notifyOnReplyComplete ? 'true' : 'false')
    }

    if (patch.closeToTrayOnClose !== undefined) {
      this.cache.setSetting(KEY_CLOSE_TO_TRAY, patch.closeToTrayOnClose ? 'true' : 'false')
    }

    if (patch.dailyDispatchBudgetUsd !== undefined) {
      if (patch.dailyDispatchBudgetUsd === null) {
        this.cache.setSetting(KEY_DAILY_DISPATCH_BUDGET_USD, 'unlimited')
      } else if (
        typeof patch.dailyDispatchBudgetUsd === 'number' &&
        Number.isFinite(patch.dailyDispatchBudgetUsd)
      ) {
        const clamped = Number(
          Math.max(
            DAILY_DISPATCH_BUDGET_BOUNDS.min,
            Math.min(DAILY_DISPATCH_BUDGET_BOUNDS.max, patch.dailyDispatchBudgetUsd)
          ).toFixed(2)
        )
        this.cache.setSetting(KEY_DAILY_DISPATCH_BUDGET_USD, String(clamped))
      }
    }

    if (patch.enabledAgents !== undefined) {
      const merged = { ...agentDefaults(true), ...patch.enabledAgents }
      this.cache.setSetting(KEY_ENABLED_AGENTS, JSON.stringify(merged))
    }

    if (patch.agentCommands !== undefined) {
      const cleaned = cleanAgentCommands(patch.agentCommands)
      this.cache.setSetting(KEY_AGENT_COMMANDS, JSON.stringify(cleaned))
    }

    if (patch.agentModes !== undefined) {
      const merged = parseAgentModes(this.cache.getSetting(KEY_AGENT_MODES))
      for (const tool of TOOL_ORDER) {
        const mode = patch.agentModes[tool]
        if (mode === 'chat' || mode === 'cli') {
          merged[tool] = mode
        }
      }
      this.cache.setSetting(KEY_AGENT_MODES, JSON.stringify(merged))
    }

    if (patch.activeLlmProviderId !== undefined) {
      this.cache.setSetting(KEY_ACTIVE_LLM_PROVIDER_ID, patch.activeLlmProviderId.trim())
    }

    if (patch.activeLlmModel !== undefined) {
      this.cache.setSetting(KEY_ACTIVE_LLM_MODEL, patch.activeLlmModel.trim())
    }

    if (patch.activeLlmEffort !== undefined) {
      const normalizedEffort = parseSavedEffort(patch.activeLlmEffort) ?? 'default'
      this.cache.setSetting(KEY_ACTIVE_LLM_EFFORT, normalizedEffort)
    }

    if (patch.dashboardTargets !== undefined) {
      const current = parseDashboardTargetsByRange(this.cache.getSetting(KEY_DASHBOARD_TARGETS))
      for (const range of DASHBOARD_RANGES) {
        if (!(range in patch.dashboardTargets)) continue
        const rangePatch = patch.dashboardTargets[range]
        if (rangePatch === null) {
          delete current[range]
          continue
        }
        if (!rangePatch || typeof rangePatch !== 'object') continue
        const next: DashboardTargetOverrides = { ...(current[range] ?? {}) }
        for (const key of Object.keys(DASHBOARD_TARGET_BOUNDS) as Array<keyof DashboardTargetOverrides>) {
          if (!(key in rangePatch)) continue
          const rawVal = rangePatch[key]
          if (rawVal === null) {
            delete next[key]
          } else {
            const valid = sanitizeTargetValue(key, rawVal)
            if (valid !== undefined) next[key] = valid
          }
        }
        if (
          next.subtaskConcurrencyMin !== undefined &&
          next.subtaskConcurrencyMax !== undefined &&
          next.subtaskConcurrencyMin > next.subtaskConcurrencyMax
        ) {
          const tmp = next.subtaskConcurrencyMin
          next.subtaskConcurrencyMin = next.subtaskConcurrencyMax
          next.subtaskConcurrencyMax = tmp
        }
        if (Object.keys(next).length > 0) {
          current[range] = next
        } else {
          delete current[range]
        }
      }
      this.cache.setSetting(KEY_DASHBOARD_TARGETS, JSON.stringify(current))
    }
  }
}
