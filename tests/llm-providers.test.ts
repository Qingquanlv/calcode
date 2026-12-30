import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  createLocalKeySafeStorage,
  SettingsStore,
  type SafeStorageAdapter
} from '../src/main/services/settings-store'
import { buildLaunchAction } from '../src/main/services/native-launcher'
import { resolveExecutable } from '../src/main/services/cli-runtime'
import { TaskChatService } from '../src/main/services/task-chat-service'

const mockSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string) => Buffer.from(plain, 'utf8'),
  decryptString: (buf: Buffer) => buf.toString('utf8')
}

describe('Unified AI Providers (API Key + Coding Plan)', () => {
  let dir: string
  let cache: AppCacheDb
  let settingsStore: SettingsStore

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'calcode-llm-providers-'))
    cache = new AppCacheDb(join(dir, 'cache.sqlite'))
    settingsStore = new SettingsStore(cache, mockSafeStorage)
  })

  afterEach(() => {
    cache.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it.skipIf(process.platform === 'win32')('checks a full CLI path with spaces and rejects directories or non-executable files', () => {
    const path = join(dir, 'Local Agent CLI')
    writeFileSync(path, '', { mode: 0o600 })
    expect(resolveExecutable(dir)).toBeNull()
    expect(resolveExecutable(path)).toBeNull()
    chmodSync(path, 0o700)
    expect(resolveExecutable(path)).toBe(path)
  })

  it('auto-migrates legacy single API key into matching preset provider', () => {
    settingsStore.saveSettings({
      baseUrl: 'https://opencode.ai/zen/go/v1',
      model: 'glm-5',
      apiKey: 'oc-legacy-key'
    })

    const settings = settingsStore.getSettings()
    expect(settings.llmProviders).toHaveLength(1)
    expect(settings.llmProviders?.[0]).toMatchObject({
      id: 'opencode-go',
      presetId: 'opencode-go',
      name: 'OpenCode Go',
      authMode: 'coding-plan',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      hasApiKey: true,
      enabled: true
    })
    expect(settings.activeLlmProviderId).toBe('opencode-go')
    expect(settings.activeLlmModel).toBe('glm-5')
    expect(settingsStore.resolveLlmCredentials()).toMatchObject({
      providerId: 'opencode-go',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      model: 'glm-5',
      apiKey: 'oc-legacy-key'
    })
  })

  it('never sends a saved key to a different origin, including through legacy settings', async () => {
    const { llmProviders } = settingsStore.saveSettings({
      baseUrl: 'https://a.example.test/v1',
      apiKey: 'key-a'
    })
    const provider = llmProviders![0]
    const mockFetch = vi.fn<typeof fetch>()
    for (const baseUrl of [
      'https://b.example.test/v1',
      'https://a.example.test:8443/v1',
      'http://a.example.test/v1'
    ]) {
      const result = await settingsStore.discoverLlmModels({ providerId: provider.id, baseUrl }, mockFetch)
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('重新填写') })
      expect(() => settingsStore.saveLlmProvider({ ...provider, baseUrl })).toThrow('重新填写')
      expect(() => settingsStore.saveSettings({ baseUrl })).toThrow('重新填写')
    }
    expect(mockFetch).not.toHaveBeenCalled()
    expect(settingsStore.resolveLlmCredentials()).toMatchObject({
      baseUrl: 'https://a.example.test/v1',
      apiKey: 'key-a'
    })
  })

  it('keeps the old key and endpoint together if saving a replacement fails halfway', () => {
    const { llmProviders } = settingsStore.saveSettings({
      baseUrl: 'https://original.example.test/v1', apiKey: 'original'
    })
    const provider = llmProviders![0]
    const set = cache.setSetting.bind(cache)
    const writes = vi.spyOn(cache, 'setSetting').mockImplementation((key, value) => {
      if (key === 'settings_llm_providers_v1') throw new Error('write failed')
      set(key, value)
    })
    expect(() => settingsStore.saveLlmProvider({
      ...provider, baseUrl: 'https://new.example.test/v1', apiKey: 'replacement'
    })).toThrow('write failed')
    writes.mockRestore()
    expect(settingsStore.resolveLlmCredentials()).toMatchObject({
      baseUrl: 'https://original.example.test/v1', apiKey: 'original'
    })
  })

  it('updates one agent interaction mode without overwriting another drawer’s changes', () => {
    settingsStore.saveSettings({ agentModes: { codex: 'cli' } })
    settingsStore.saveSettings({ agentModes: { opencode: 'cli' } })
    expect(settingsStore.getAgentSettings().agentModes).toMatchObject({ codex: 'cli', opencode: 'cli' })
  })

  it('rejects credentials and query strings before saving or contacting a provider', async () => {
    const fetchFn = vi.fn<typeof fetch>()
    for (const baseUrl of [
      'https://account:private@models.example.test/v1',
      'https://models.example.test/v1?key=private',
      'https://models.example.test/v1#private'
    ]) {
      const input = { baseUrl, apiKey: 'test-key' }
      expect(() => settingsStore.saveSettings(input)).toThrow()
      expect(() => settingsStore.saveLlmProvider({
        ...input, presetId: 'custom', authMode: 'api-key', name: 'Invalid', models: ['a']
      })).toThrow()
      const result = await settingsStore.discoverLlmModels(input, fetchFn)
      expect(result.ok).toBe(false)
      expect(result.error).not.toContain('private')
    }
    expect(fetchFn).not.toHaveBeenCalled()
    expect(settingsStore.getLlmProviders()).toEqual([])
  })

  it('keeps a damaged active URL out of the renderer and never reroutes requests', () => {
    for (const id of ['first', 'second']) {
      settingsStore.saveLlmProvider({
        id, name: id, presetId: 'custom', baseUrl: 'https://' + id + '.example.test/v1',
        authMode: 'api-key', models: ['a'], apiKey: 'test-key'
      })
    }
    const providers = JSON.parse(cache.getSetting('settings_llm_providers_v1')!)
    providers[0].baseUrl += '?key=private'
    cache.setSetting('settings_llm_providers_v1', JSON.stringify(providers))
    cache.setSetting('settings_base_url', providers[0].baseUrl)
    expect(JSON.stringify(settingsStore.getSettings())).not.toContain('private')
    expect(settingsStore.resolveLlmCredentials()).toBeNull()
    expect(settingsStore.resolveLlmCredentials('second')?.providerId).toBe('second')
  })

  it('allows a path change on the same origin and requires an explicit key on a new one', async () => {
    const { llmProviders } = settingsStore.saveSettings({
      baseUrl: 'https://a.example.test/v1',
      apiKey: 'key-a'
    })
    const provider = llmProviders![0]
    const mockFetch = vi.fn<typeof fetch>().mockImplementation(async () =>
      Response.json({ data: [{ id: 'test-model' }] })
    )
    const sameOrigin = 'https://A.example.test:443/v2/'
    settingsStore.saveLlmProvider({ ...provider, baseUrl: sameOrigin })
    await settingsStore.discoverLlmModels({ providerId: provider.id, baseUrl: sameOrigin }, mockFetch)
    expect(mockFetch.mock.calls[0][1]?.redirect).toBe('error')
    const baseUrl = 'http://localhost:1234/v1'
    const apiKey = 'key-b'
    await settingsStore.discoverLlmModels({ providerId: provider.id, baseUrl, apiKey }, mockFetch)
    expect(mockFetch.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization')))
      .toEqual(['Bearer key-a', 'Bearer key-b'])
    settingsStore.saveLlmProvider({ ...provider, baseUrl, apiKey })
    expect(settingsStore.resolveLlmCredentials()).toMatchObject({ baseUrl, apiKey })
  })

  it('migrates old settings before an edit and never revives disabled or deleted keys', () => {
    cache.setSetting('settings_base_url', 'https://a.example.test/v1')
    cache.setSetting('api_key_encrypted', Buffer.from('key-a').toString('base64'))
    expect(() => settingsStore.saveSettings({ baseUrl: 'https://b.example.test/v1' })).toThrow()
    const provider = settingsStore.getLlmProviders()[0]
    expect(provider.baseUrl).toBe('https://a.example.test/v1')
    expect(settingsStore.resolveLlmCredentials()?.apiKey).toBe('key-a')
    const disabled = settingsStore.saveLlmProvider({ ...provider, enabled: false })
    expect(disabled.hasApiKey).toBe(false)
    expect(settingsStore.resolveLlmCredentials()).toBeNull()
    settingsStore.saveLlmProvider(provider)
    expect(settingsStore.resolveLlmCredentials()?.apiKey).toBe('key-a')
    expect(settingsStore.deleteLlmProvider(provider.id).hasApiKey).toBe(false)
    expect(cache.getSetting('api_key_encrypted')).toBeFalsy()
    const reopened = new SettingsStore(cache, mockSafeStorage)
    expect(reopened.resolveLlmCredentials()).toBeNull()
    reopened.saveSettings({ baseUrl: 'https://b.example.test/v1', apiKey: 'key-b' })
    reopened.saveSettings({ model: 'new-model' })
    expect(reopened.resolveLlmCredentials()).toMatchObject({
      baseUrl: 'https://b.example.test/v1',
      apiKey: 'key-b',
      model: 'new-model'
    })
  })

  it('does not silently change providers for an explicit request', () => {
    const a = settingsStore.saveSettings({ apiKey: 'key-a' }).llmProviders![0]
    settingsStore.saveLlmProvider({
      presetId: 'deepseek',
      name: 'DeepSeek',
      authMode: 'api-key',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['deepseek-chat'],
      apiKey: 'key-b'
    })
    settingsStore.saveLlmProvider({ ...a, enabled: false })
    expect(settingsStore.resolveLlmCredentials(a.id)).toBeNull()
    expect(settingsStore.resolveLlmCredentials()).toMatchObject({
      providerId: 'deepseek', apiKey: 'key-b', model: 'deepseek-chat'
    })
    settingsStore.deleteLlmProvider(a.id)
    expect(settingsStore.resolveLlmCredentials(a.id)).toBeNull()
    expect(settingsStore.resolveLlmCredentials('unknown')).toBeNull()
  })

  it('supports saving multiple API Key and Coding Plan providers, routing by providerId, and deleting', async () => {
    settingsStore.saveLlmProvider({
      presetId: 'opencode-go',
      name: 'OpenCode Go',
      authMode: 'coding-plan',
      baseUrl: 'https://opencode.ai/zen/go/v1',
      models: ['glm-5', 'kimi-k2.5'],
      apiKey: 'oc-go-key'
    })

    settingsStore.saveLlmProvider({
      presetId: 'deepseek',
      name: 'DeepSeek',
      authMode: 'api-key',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['deepseek-chat', 'deepseek-reasoner'],
      apiKey: 'ds-api-key'
    })

    const settings = settingsStore.getSettings()
    expect(settings.llmProviders).toHaveLength(2)

    const captured: Array<{ url: string; auth: string; model: string }> = []
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      const body = JSON.parse(String(init?.body ?? '{}')) as { model?: string }
      captured.push({ url, auth: headers.Authorization ?? '', model: body.model ?? '' })
      return new Response(
        JSON.stringify({ choices: [{ message: { role: 'assistant', content: '好的' } }] }),
        { status: 200 }
      )
    })

    const chat = new TaskChatService({
      cache,
      settingsStore,
      getBoard: async () => ({
        rows: [],
        warnings: [],
        lastSyncedAt: 0
      }),
      getSessionDetail: async () => ({ state: null, summary: null }),
      searchSessions: async () => [],
      fetchFn: mockFetch as unknown as typeof fetch
    })

    await chat.sendMessage({
      text: '测试 DeepSeek',
      providerId: 'deepseek',
      model: 'deepseek-reasoner',
      windowStart: 0,
      windowEnd: 1
    })

    expect(captured[0]).toEqual({
      url: 'https://api.deepseek.com/v1/chat/completions',
      auth: 'Bearer ds-api-key',
      model: 'deepseek-reasoner'
    })

    const afterDelete = settingsStore.deleteLlmProvider('opencode-go')
    expect(afterDelete.llmProviders?.map((p) => p.id)).toEqual(['deepseek'])
    expect(afterDelete.activeLlmProviderId).toBe('deepseek')
  })

  it('discovers model IDs from OpenAI-compatible /models endpoint', async () => {
    const mockFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          data: [{ id: 'kimi-k2.5' }, { id: 'glm-5' }, { id: 'glm-5' }]
        }),
        { status: 200 }
      )
    })

    const res = await settingsStore.discoverLlmModels(
      {
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiKey: 'oc-key'
      },
      mockFetch as unknown as typeof fetch
    )
    expect(res).toEqual({
      ok: true,
      models: ['glm-5', 'kimi-k2.5']
    })
  })

  it('never echoes provider responses or transport details into model discovery errors', async () => {
    const input = { baseUrl: 'https://models.example.test/v1', apiKey: 'fixture-only-credential' }
    const privateText = 'private-fixture ' + input.apiKey
    for (const response of [
      async () => new Response(privateText, { status: 401, statusText: privateText }),
      async () => new Response(privateText, { status: 200 }),
      async () => { throw new Error(privateText) }
    ]) {
      const result = await settingsStore.discoverLlmModels(input, response)
      expect(result.ok).toBe(false)
      expect(result.error).toBeTruthy()
      expect(result.error).not.toMatch(/private-fixture|fixture-only-credential/)
    }
  })

  it('preserves invalid key files and refuses linked key material', () => {
    const path = join(dir, '.local-secret.key')
    writeFileSync(path, 'incomplete')
    expect(createLocalKeySafeStorage(path).isEncryptionAvailable()).toBe(false)
    expect(readFileSync(path, 'utf8')).toBe('incomplete')
    const outside = join(dir, 'other')
    writeFileSync(outside, 'a'.repeat(64))
    if (process.platform !== 'win32') {
      chmodSync(outside, 0o644)
      symlinkSync(outside, join(dir, 'linked'))
      expect(createLocalKeySafeStorage(join(dir, 'linked')).isEncryptionAvailable()).toBe(false)
    }
    linkSync(outside, join(dir, 'hardlink'))
    expect(createLocalKeySafeStorage(join(dir, 'hardlink')).isEncryptionAvailable()).toBe(false)
    if (process.platform !== 'win32') {
      expect(statSync(outside).mode & 0o777).toBe(0o644)
    }
  })

  it('encrypts and decrypts API keys with pure local 0600 AES-256-GCM storage without touching OS Keychain', () => {
    const keyPath = join(dir, '.local-secret.key')
    const localAdapter = createLocalKeySafeStorage(keyPath)
    const store = new SettingsStore(cache, localAdapter)

    store.saveLlmProvider({
      presetId: 'deepseek',
      name: 'DeepSeek',
      authMode: 'api-key',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['deepseek-chat'],
      apiKey: 'sk-local-secret-123'
    })

    // Re-open with a fresh adapter reading the same key file
    if (process.platform !== 'win32') {
      expect(statSync(keyPath).mode & 0o777).toBe(0o600)
      chmodSync(keyPath, 0o644)
    }
    const reopenedStore = new SettingsStore(cache, createLocalKeySafeStorage(keyPath))
    expect(reopenedStore.getSettings().hasApiKey).toBe(true)
    if (process.platform !== 'win32') {
      expect(statSync(keyPath).mode & 0o777).toBe(0o600)
    }
    expect(reopenedStore.getLlmProviderApiKey('deepseek')).toBe('sk-local-secret-123')
    expect(reopenedStore.resolveLlmCredentials('deepseek')?.apiKey).toBe('sk-local-secret-123')

    // A legacy Keychain ciphertext (v10...) must report hasApiKey=false cleanly without invoking OS Keychain
    cache.setSetting('llm_provider_key_deepseek', Buffer.from('v10legacy-keychain-blob').toString('base64'))
    const providersAfterLegacy = reopenedStore.getLlmProviders()
    expect(providersAfterLegacy.find((p) => p.id === 'deepseek')?.hasApiKey).toBe(false)
  })

  it('persists per-agent chat/cli interaction modes and plans macOS Terminal CLI launch commands', () => {
    const initial = settingsStore.getSettings()
    expect(initial.agentModes).toEqual({
      codex: 'chat',
      antigravity: 'chat',
      agy: 'cli',
      opencode: 'chat',
      'claude-code': 'chat',
      'deepseek-harness': 'chat'
    })

    const updated = settingsStore.saveSettings({
      agentModes: {
        ...initial.agentModes!,
        codex: 'cli',
        'deepseek-harness': 'cli'
      }
    })
    expect(updated.agentModes?.codex).toBe('cli')
    expect(updated.agentModes?.['deepseek-harness']).toBe('cli')
    expect(updated.agentModes?.['claude-code']).toBe('chat')

    const codexPlan = buildLaunchAction(
      {
        tool: 'codex',
        sessionId: 'sess-123',
        sessionTitle: 'test',
        cwd: '/tmp/my-repo',
        mode: 'terminal'
      },
      undefined,
      'darwin'
    )
    expect(codexPlan.kind).toBe('terminal')
    if (codexPlan.kind === 'terminal') {
      expect(codexPlan.command).toContain("cd '/tmp/my-repo'")
      expect(codexPlan.command).toContain("codex resume 'sess-123'")
    }
  })
})
