import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { SettingsStore } from '../src/main/services/settings-store'
import { TaskChatService } from '../src/main/services/task-chat-service'
import { agentDefaults } from '../src/shared/agents'
import { detectLogin, verifyAgent } from '../src/main/services/onboarding'
import * as cliTransport from '../src/main/services/cli-chat-transport'
import { exampleSchedule, findCreatedEvent, linkPatch } from '../src/shared/onboarding'

describe('first launch and workspace tips', () => {
  let cache: AppCacheDb
  let settings: SettingsStore
  beforeEach(() => {
    cache = new AppCacheDb(':memory:')
    settings = new SettingsStore(cache, {
      isEncryptionAvailable: () => true,
      encryptString: plain => Buffer.from(plain),
      decryptString: encrypted => encrypted.toString()
    })
  })
  afterEach(() => cache.close())

  it('disables every source before the board can scan a fresh profile, and claims the tour once', () => {
    settings.initializeOnboarding(true)
    expect(settings.getAgentSettings().enabledAgents).toEqual(agentDefaults(false))
    expect(settings.onboarding('claim')).toBe(true)
    expect(settings.onboarding('claim')).toBe(false)
    settings.onboarding('skipped')
    settings.initializeOnboarding(false)
    expect(settings.onboarding('claim')).toBe(false)
    expect(settings.getSettings().activeLlmProviderId).toBeUndefined()
  })

  it('only reads selected session sources after linking', async () => {
    settings.initializeOnboarding(true)
    const agent = (tool: 'codex' | 'claude-code') => ({
      tool, listSessions: vi.fn(async () => ({ items: [] })),
      loadSessionState: async () => null, getWatchTarget: () => null
    })
    const codex = agent('codex')
    const claude = agent('claude-code')
    const board = new BoardOrchestrator({
      cache, settingsStore: settings, adapters: { codex, 'claude-code': claude }
    })
    await board.searchSessions('')
    expect(codex.listSessions).not.toHaveBeenCalled()
    expect(claude.listSessions).not.toHaveBeenCalled()
    await board.saveSettings(linkPatch(settings.getSettings(), ['codex'], 'codex'))
    await board.searchSessions('')
    expect(codex.listSessions).toHaveBeenCalledTimes(1)
    expect(claude.listSessions).not.toHaveBeenCalled()
  })

  it('keeps prior preferences on upgrade, replay and relaunch', () => {
    settings.saveSettings({ enabledAgents: { ...agentDefaults(false), codex: true }, activeLlmProviderId: 'agent:codex' })
    settings.initializeOnboarding(false)
    expect(settings.onboarding('claim')).toBe(false)
    settings.onboarding('completed')
    expect(settings.onboarding('claim')).toBe(false)
    expect(settings.getSettings().activeLlmProviderId).toBe('agent:codex')
    expect(settings.getAgentSettings().enabledAgents['claude-code']).toBe(false)
  })

  it('links only the selected tools and preserves an existing provider on replay', () => {
    settings.initializeOnboarding(true)
    const linked = settings.saveSettings(linkPatch(settings.getSettings(), ['claude-code', 'antigravity'], 'claude-code'))
    expect(linked.enabledAgents).toEqual({ ...agentDefaults(false), 'claude-code': true, antigravity: true })
    expect(linked.activeLlmProviderId).toBe('agent:claude-code')
    const replay = settings.saveSettings(linkPatch(linked, ['codex'], 'codex'))
    expect(replay.activeLlmProviderId).toBe('agent:claude-code')
    expect(replay.enabledAgents?.codex).toBe(true)
    const revised = settings.saveSettings(linkPatch(replay, ['codex'], 'codex', ['codex', 'claude-code']))
    expect(revised.enabledAgents).toEqual({ ...agentDefaults(false), codex: true, antigravity: true })
    expect(revised.activeLlmProviderId).toBe('agent:codex')
  })

  it('does not turn a failed login probe or a missing CLI into a successful login', async () => {
    expect(await detectLogin('codex', null)).toBe('missing')
    expect(await detectLogin('opencode', 'opencode')).toBe('unknown')
    expect(await detectLogin('codex', 'codex', async () => ({ code: 0, output: 'Logged in using ChatGPT' }))).toBe('signed-in')
    expect(await detectLogin('codex', 'codex', async () => ({ code: 1, output: 'Not logged in' }))).toBe('signed-out')
    expect(await detectLogin('claude-code', 'claude', async () => ({ code: 0, output: '{"loggedIn":false}' }))).toBe('signed-out')
    expect(await detectLogin('claude-code', 'claude', async () => { throw new Error('timeout') })).toBe('unknown')
  })

  it('requires opt-in for a CLI test and returns only a short status even if the CLI outputs private details', async () => {
    settings.initializeOnboarding(true)
    const probe = vi.spyOn(cliTransport, 'callCliChatCompletion')
      .mockRejectedValueOnce(new Error('private-diagnostic'))
      .mockResolvedValueOnce({ choices: [{ message: { content: 'OK' } }] })
    try {
      expect((await verifyAgent(settings, 'codex')).ok).toBe(false)
      expect(probe).not.toHaveBeenCalled()
      settings.saveSettings({ enabledAgents: { ...agentDefaults(false), codex: true } })
      const failed = await verifyAgent(settings, 'codex')
      expect(failed.ok).toBe(false)
      expect(failed.error).not.toContain('private-diagnostic')
      expect(await verifyAgent(settings, 'codex')).toEqual({ ok: true })
      expect(probe).toHaveBeenCalledWith(expect.objectContaining({ tools: [], toolChoice: 'none' }))
    } finally {
      probe.mockRestore()
    }
  })

  it('reports a missing key or failed model probe without storing inputs or reflecting provider content', async () => {
    const probe = { baseUrl: 'https://example.test/v1', model: 'm' }
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(new Response('secret-in-error', { status: 401 }))
    expect((await settings.testModel(probe, fetchFn)).ok).toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()
    const result = await settings.testModel({ ...probe, apiKey: 'secret-in-error' }, fetchFn)
    expect(result.ok).toBe(false)
    expect(result.error).toMatch(/401/)
    expect(JSON.stringify(result)).not.toContain('secret-in-error')
    expect(settings.getSettings().hasApiKey).toBe(false)
  })

  it('refuses to save a provider when encrypted storage is unavailable', () => {
    const locked = new SettingsStore(cache, {
      isEncryptionAvailable: () => false, encryptString: vi.fn(), decryptString: vi.fn()
    })
    expect(() => locked.saveLlmProvider({
      name: 'QA', presetId: 'custom', authMode: 'api-key', enabled: true,
      baseUrl: 'https://model.test/v1', models: ['default'], apiKey: 'test-only-value'
    })).toThrow()
    expect(locked.getSettings().hasApiKey).toBe(false)
    expect(locked.getLlmProviders()).toEqual([])
  })

  it('tests the draft model without replacing the saved provider or forwarding its key to a new origin', async () => {
    const configured = settings.saveLlmProvider({
      name: 'QA', presetId: 'custom', authMode: 'api-key', enabled: true,
      baseUrl: 'https://model.test/api', models: ['default'], apiKey: 'saved'
    })
    const provider = configured.llmProviders![0]
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
      choices: [{ message: { content: 'OK' } }]
    }))
    const input = { providerId: provider.id, model: 'candidate', baseUrl: 'https://another.test/v1' }
    expect((await settings.testModel(input, fetchFn)).ok).toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()
    expect(await settings.testModel({ ...input, baseUrl: provider.baseUrl }, fetchFn)).toEqual({ ok: true })
    const [, init] = fetchFn.mock.calls[0]
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'candidate' })
    expect(JSON.stringify(init?.body)).not.toContain('saved')
    expect(settings.getSettings().activeLlmModel).toBe('default')
    expect(JSON.stringify(settings.getSettings())).not.toContain('saved')
  })

  it.each([400, 403, 404, 429, 503])('keeps provider diagnostics out of model probe responses for HTTP %s', async status => {
    const result = await settings.testModel({
      model: 'draft', apiKey: 'dummy', baseUrl: 'https://example.test/v1'
    }, vi.fn<typeof fetch>().mockResolvedValue(new Response('dummy', { status })))
    expect(result.ok).toBe(false)
    expect(result.error).toContain(String(status))
    expect(result.error).not.toContain('dummy')
  })

  it('keeps the example in the future even at midnight and matches only the returned calendar id', () => {
    const now = new Date(2026, 8, 27, 23, 55)
    const sample = exampleSchedule(now)
    expect(sample.startAt).toBeGreaterThan(now.getTime())
    expect(new Date(sample.startAt).getDate()).toBe(28)
    expect(sample.endAt - sample.startAt).toBe(30 * 60_000)
    const original = cache.createLocalCalendarEvent({ title: 'Same', startAt: 10000, endAt: 20000 })
    const next = cache.createLocalCalendarEvent({ title: 'Same', startAt: 30000, endAt: 40000 })
    const local = cache.getLocalCalendarCache()
    expect(findCreatedEvent(local, ['other'])).toBeUndefined()
    expect(findCreatedEvent(local, [next.eventId])?.startAt).toBe(30000)
    expect(findCreatedEvent(local, [original.eventId])?.eventId).toBe(original.eventId)
  })

  it('limits the example to a single local plan despite extra tool calls and automation arguments', async () => {
    settings.saveSettings({ apiKey: 'test' })
    const sample = exampleSchedule(new Date())
    const create = (id: string) => ({
      id, type: 'function', function: { name: 'create_calendar_event', arguments: JSON.stringify({
        title: 'Plan', startAt: sample.startAt, endAt: sample.endAt, agentTool: 'codex',
        autoCreateSession: true, createWorktree: true, launchMode: 'immediate'
      }) }
    })
    const fetchFn = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { role: 'assistant', tool_calls: [
        create('a'), create('b'),
        { id: 'c', type: 'function', function: { name: 'delete_calendar_event', arguments: '{}' } }
      ] } }] }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'OK' } }] }))
    const service = new TaskChatService({
      cache, settingsStore: settings, getBoard: vi.fn(), getSessionDetail: vi.fn(), searchSessions: vi.fn(), fetchFn
    })
    const result = await service.sendMessage({
      text: sample.text, onboardingExample: sample.startAt, windowStart: 0, windowEnd: sample.endAt
    })
    expect(result.createdCalendarEventIds).toHaveLength(1)
    const plan = cache.listAllTasks()
    expect(plan).toHaveLength(1)
    expect(plan[0].plannedBlocks[0].eventId).toBe(result.createdCalendarEventIds?.[0])
    expect(cache.listProjects()).toHaveLength(0)
    expect(cache.listCalendarAutomations()).toEqual([])
    expect(cache.getLocalCalendarCache().pendingOps).toHaveLength(1)
    expect(result.assistantMessage.toolTrace?.map(step => step.ok)).toEqual([true, false, false])
  })
})
