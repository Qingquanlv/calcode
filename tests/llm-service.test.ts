import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { generateReviewReport, generateSessionSummary } from '../src/main/services/llm-service'
import { SettingsStore, type SafeStorageAdapter } from '../src/main/services/settings-store'
import type { CachedSummary, SessionRuntimeState, SessionTurn } from '../src/shared/types'

function createMockSafeStorage(available = true): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const decoded = buf.toString('utf8')
      if (!decoded.startsWith('enc:')) {
        throw new Error('Invalid encrypted payload')
      }
      return decoded.slice(4)
    }
  }
}

function makeTurn(
  turnIndex: number,
  userSentAt: number,
  assistantReplyAt: number | null,
  userText: string,
  assistantText: string
): SessionTurn {
  return {
    turnIndex,
    userSentAt,
    assistantReplyAt,
    blueEndAt: assistantReplyAt,
    userPreview: userText.slice(0, 60),
    assistantPreview: assistantText.slice(0, 60),
    userText,
    assistantText,
    isQuestioningBack: false
  }
}

function makeSessionState(
  overrides: Partial<SessionRuntimeState> & Pick<SessionRuntimeState, 'tool' | 'sessionId'>
): SessionRuntimeState {
  return {
    title: 'Default Session',
    status: 'answered',
    startedAt: 1_000,
    endedAt: 2_000,
    lastMessageTs: 2_000,
    turns: [makeTurn(0, 1_000, 2_000, 'Please implement feature X', 'Done implementing feature X.')],
    ...overrides
  }
}

function makeChatCompletionResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }]
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    }
  )
}

describe('SettingsStore & LLM Service', () => {
  const tempDirs: string[] = []
  const openDbs: AppCacheDb[] = []

  function createCache(): AppCacheDb {
    const dir = mkdtempSync(join(tmpdir(), 'llm-service-test-'))
    tempDirs.push(dir)
    const db = new AppCacheDb(join(dir, 'app-cache.sqlite'))
    openDbs.push(db)
    return db
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  describe('SettingsStore', () => {
    it('returns default settings and encrypts/clears API keys without storing plaintext', () => {
      const cache = createCache()
      const store = new SettingsStore(cache, createMockSafeStorage(true))

      expect(store.getSettings()).toMatchObject({
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        hasApiKey: false,
        customPrompt: '',
        includedCalendars: [],
        notifyOnReplyComplete: true
      })
      expect(store.resolveLlmCredentials()).toBeNull()

      const saved = store.saveSettings({
        baseUrl: 'https://example.openai.com/v1/',
        model: 'gpt-4.1-mini',
        customPrompt: '请使用中文总结',
        includedCalendars: ['Work', 'AI'],
        apiKey: 'sk-secret-12345'
      })

      expect(saved).toMatchObject({
        baseUrl: 'https://example.openai.com/v1/',
        model: 'gpt-4.1-mini',
        hasApiKey: true,
        customPrompt: '请使用中文总结',
        includedCalendars: ['Work', 'AI'],
        notifyOnReplyComplete: true
      })
      expect(store.resolveLlmCredentials()?.apiKey).toBe('sk-secret-12345')

      // Verify raw SQLite storage never contains plaintext API key
      const rawEncrypted = cache.getSetting('api_key_encrypted')
      expect(rawEncrypted).toBeTruthy()
      expect(rawEncrypted).not.toContain('sk-secret-12345')
      expect(rawEncrypted).toBe(Buffer.from('enc:sk-secret-12345', 'utf8').toString('base64'))

      // Updating non-secret settings without passing apiKey preserves the stored key
      const afterPartialSave = store.saveSettings({ model: 'gpt-4o' })
      expect(afterPartialSave.hasApiKey).toBe(true)
      expect(store.resolveLlmCredentials()?.apiKey).toBe('sk-secret-12345')

      // Explicitly passing apiKey: '' clears the stored key
      const afterClear = store.saveSettings({ apiKey: '' })
      expect(afterClear.hasApiKey).toBe(false)
      expect(store.resolveLlmCredentials()).toBeNull()
    })

    it('falls back safely when constructed without an explicit safeStorageAdapter outside Electron', () => {
      const cache = createCache()
      const store = new SettingsStore(cache)
      expect(store.getSettings().hasApiKey).toBe(false)
      expect(store.resolveLlmCredentials()).toBeNull()
    })

    it('refuses to persist plaintext API key when safeStorage encryption is unavailable', () => {
      const cache = createCache()
      const store = new SettingsStore(cache, createMockSafeStorage(false))

      expect(() => store.saveSettings({ apiKey: 'sk-plain' })).toThrow()
      expect(cache.getSetting('api_key_encrypted')).toBeNull()
      expect(store.resolveLlmCredentials()).toBeNull()
    })
  })

  describe('generateSessionSummary', () => {
    it('sends summaries without paths, redirects or token fragments at the transcript limit', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage())
      settings.saveSettings({ apiKey: 'test' })
      const token = 'ghp_' + 'X'.repeat(36)
      const state = makeSessionState({
        tool: 'codex', sessionId: 'redaction', cwd: '/private/workspace/fixture',
        title: 'Task ' + token,
        turns: [makeTurn(0, 1, 2, 'a'.repeat(17960) + token, 'done')]
      })
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
        makeChatCompletionResponse(JSON.stringify({ goal: 'Draft', progress: 'Ready' }))
      )
      await generateSessionSummary(state, { settings, cache, fetchFn })
      const options = fetchFn.mock.calls[0][1]!
      expect(options.redirect).toBe('error')
      expect(options.body).not.toContain(state.cwd)
      expect(options.body).not.toContain('ghp_')
      expect(options.body).toContain('[已隐藏密钥]')
      expect(state.turns[0].userText.endsWith(token)).toBe(true)
    })

    it('never lets model output or a legacy cached hint mark a session completed', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage())
      settings.saveSettings({ apiKey: 'test' })
      const state = makeSessionState({ tool: 'codex', sessionId: 'still-open' })
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
        makeChatCompletionResponse(JSON.stringify({ goal: 'Draft', progress: 'Ready', statusHint: 'completed' }))
      )
      const summary = await generateSessionSummary(state, { settings, cache, fetchFn })
      expect(summary.statusHint).toBeUndefined()
      cache.saveCachedSummary({ ...summary, statusHint: 'completed' })
      expect(await generateSessionSummary(state, { settings, cache, fetchFn })).toEqual(summary)
      expect(fetchFn).toHaveBeenCalledOnce()
    })

    it('throws a clear error when API Key is missing', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage(true))
      const state = makeSessionState({ tool: 'codex', sessionId: 'sess-no-key' })
      const fetchFn = vi.fn<typeof fetch>()

      await expect(
        generateSessionSummary(state, { settings, cache, fetchFn })
      ).rejects.toThrow(/API Key 未配置/)
      expect(fetchFn).not.toHaveBeenCalled()
    })

    it('uses cache when lastMessageTs is unchanged, and refreshes on force or timestamp advance', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage(true))
      settings.saveSettings({
        baseUrl: 'https://api.example.com/v1/',
        model: 'gpt-4o-mini',
        apiKey: 'sk-test-key'
      })

      const stateV1 = makeSessionState({
        tool: 'codex',
        sessionId: 'sess-1',
        lastMessageTs: 2_000
      })

      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          makeChatCompletionResponse(
            '```json\n{"goal":"实现登录","progress":"已完成接口","pendingOrQuestion":"待补充测试","statusHint":"answered"}\n```'
          )
        )
        .mockResolvedValueOnce(
          makeChatCompletionResponse(
            JSON.stringify({
              goal: '实现登录',
              progress: '已强制刷新',
              pendingOrQuestion: '无',
              statusHint: 'answered'
            })
          )
        )
        .mockResolvedValueOnce(
          makeChatCompletionResponse(
            JSON.stringify({
              goal: '实现登录与鉴权',
              progress: '新增了 token 校验',
              pendingOrQuestion: '请确认过期时间',
              statusHint: 'questioning'
            })
          )
        )

      // 1. Initial call hits LLM and populates cache
      const first = await generateSessionSummary(stateV1, { settings, cache, fetchFn })
      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(fetchFn.mock.calls[0][0]).toBe('https://api.example.com/v1/chat/completions')
      expect(first).toMatchObject({
        tool: 'codex',
        sessionId: 'sess-1',
        lastMessageTs: 2_000,
        goal: '实现登录',
        progress: '已完成接口',
        pendingOrQuestion: '待补充测试',
        statusHint: 'answered'
      })

      // 2. Same lastMessageTs and force=false returns cached summary without calling fetchFn
      const second = await generateSessionSummary(stateV1, {
        force: false,
        settings,
        cache,
        fetchFn
      })
      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(second).toEqual(first)

      // 3. force=true bypasses cache and updates it
      const forced = await generateSessionSummary(stateV1, {
        force: true,
        settings,
        cache,
        fetchFn
      })
      expect(fetchFn).toHaveBeenCalledTimes(2)
      expect(forced.progress).toBe('已强制刷新')

      // 4. Advancing lastMessageTs invalidates cache and calls fetchFn
      const stateV2 = makeSessionState({
        tool: 'codex',
        sessionId: 'sess-1',
        lastMessageTs: 5_000,
        turns: [
          ...stateV1.turns,
          makeTurn(1, 3_000, 5_000, 'Add token validation', 'Added token validation. Confirm TTL?')
        ]
      })
      const third = await generateSessionSummary(stateV2, { settings, cache, fetchFn })
      expect(fetchFn).toHaveBeenCalledTimes(3)
      expect(third.lastMessageTs).toBe(5_000)
      expect(third.statusHint).toBe('questioning')
    })

    it('truncates long transcripts to <= 18,000 chars while keeping first turn and most recent turns', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage(true))
      settings.saveSettings({ apiKey: 'sk-test-key' })

      const turns: SessionTurn[] = [
        makeTurn(0, 1_000, 2_000, 'FIRST_TURN_MARKER', 'FIRST_REPLY_MARKER'),
        ...Array.from({ length: 12 }, (_, idx) =>
          makeTurn(
            idx + 1,
            (idx + 2) * 1_000,
            (idx + 2) * 1_000 + 500,
            `MIDDLE_${idx}_${'u'.repeat(2_000)}`,
            `MIDDLE_REPLY_${idx}_${'a'.repeat(2_000)}`
          )
        ),
        makeTurn(13, 20_000, 21_000, 'LATEST_TURN_MARKER', 'LATEST_REPLY_MARKER')
      ]

      const state = makeSessionState({
        tool: 'opencode',
        sessionId: 'sess-long',
        lastMessageTs: 21_000,
        turns
      })

      const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
        makeChatCompletionResponse(
          JSON.stringify({
            goal: 'Long session goal',
            progress: 'Long session progress',
            pendingOrQuestion: 'None'
          })
        )
      )

      await generateSessionSummary(state, { settings, cache, fetchFn })
      expect(fetchFn).toHaveBeenCalledTimes(1)

      const requestInit = fetchFn.mock.calls[0][1]
      const body = JSON.parse(String(requestInit?.body)) as {
        messages: Array<{ role: string; content: string }>
      }
      const userPrompt = body.messages.find((m) => m.role === 'user')?.content ?? ''
      const transcriptPart = userPrompt.split('对话记录:\n')[1] ?? ''
      expect(transcriptPart.length).toBeLessThanOrEqual(18_000)
      expect(userPrompt).toContain('FIRST_TURN_MARKER')
      expect(userPrompt).toContain('LATEST_TURN_MARKER')
      expect(userPrompt).not.toContain('MIDDLE_0_')
    })

    it('surfaces HTTP errors and forwards customPrompt to Chat Completions', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage(true))
      settings.saveSettings({
        apiKey: 'sk-err-key',
        customPrompt: '请突出风险点'
      })

      const state = makeSessionState({ tool: 'codex', sessionId: 'sess-http-err' })
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
        new Response('sk-err-key', { status: 401, statusText: 'private-status' })
      )

      await expect(
        generateSessionSummary(state, { settings, cache, fetchFn })
      ).rejects.toThrow(/^HTTP 401 · 请检查 API Key 和模型访问权限$/)

      const requestInit = fetchFn.mock.calls[0][1]
      const body = JSON.parse(String(requestInit?.body)) as {
        messages: Array<{ role: string; content: string }>
      }
      expect(body.messages[0].content).toContain('请突出风险点')
      expect(requestInit?.signal).toBeInstanceOf(AbortSignal)
    })

    it('maps TimeoutError / AbortError to a clear Chinese timeout error', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage(true))
      settings.saveSettings({ apiKey: 'sk-timeout-key' })

      const state = makeSessionState({ tool: 'codex', sessionId: 'sess-timeout' })
      const timeoutErr = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      const fetchFn = vi.fn<typeof fetch>().mockRejectedValueOnce(timeoutErr)

      await expect(
        generateSessionSummary(state, { settings, cache, fetchFn })
      ).rejects.toThrow('LLM 请求超时，请检查接口地址或网络状态')
    })
  })

  describe('generateReviewReport', () => {
    it('throws API Key error when missing', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage(true))
      const fetchFn = vi.fn<typeof fetch>()

      await expect(
        generateReviewReport({
          range: 'today',
          now: new Date(2026, 11, 17, 15, 0, 0).getTime(),
          rows: [],
          settings,
          cache,
          fetchFn
        })
      ).rejects.toThrow(/API Key 未配置/)
      expect(fetchFn).not.toHaveBeenCalled()
    })

    it('excludes earlier and future messages, stale titles and whole-session summaries from a daily report', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage())
      settings.saveSettings({ apiKey: 'test' })
      const start = new Date(2026, 11, 17).getTime()
      const now = start + 60_000
      const state = makeSessionState({
        tool: 'codex', sessionId: 'multi-day', title: 'private-title', startedAt: start - 1000,
        lastMessageTs: now,
        turns: [
          makeTurn(0, start - 1000, start - 500, 'private-earlier', 'private-previous'),
          makeTurn(1, start - 200, start, 'private-question', 'today-reply'),
          makeTurn(2, now, now + 1000, 'today-question', 'private-future')
        ]
      })
      cache.saveCachedSummary({
        tool: state.tool, sessionId: state.sessionId, lastMessageTs: now, generatedAt: now,
        goal: 'private-summary', progress: 'private-progress', pendingOrQuestion: ''
      })
      const fetchFn = vi.fn<typeof fetch>().mockResolvedValue(makeChatCompletionResponse('Daily'))
      const rows = [state, { ...state, turns: [] }].map((session, index) => ({
        taskKey: 'project::task' + index, projectName: 'Project', taskTitle: 'Task', state: session
      }))
      await generateReviewReport({ range: 'today', now, rows, settings, cache, fetchFn })
      const body = fetchFn.mock.calls[0][1]?.body
      expect(body).toContain('去重统计: 2 项任务，1 个会话')
      expect(body).not.toContain('multi-day')
      expect(body).toContain('today-reply')
      expect(body).toContain('today-question')
      expect(body).not.toContain('private-')
      expect(state.turns[1].userText).toBe('private-question')
    })

    it('makes exactly 1 fetchFn call for mixed cached and unsummarized tasks and labels item sources', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage(true))
      settings.saveSettings({ apiKey: 'sk-review-key', model: 'gpt-4o-mini' })

      const now = new Date(2026, 11, 17, 18, 0, 0, 0).getTime()
      const dayStart = new Date(2026, 11, 17, 0, 0, 0, 0).getTime()
      const weekStart = new Date(2026, 11, 11, 0, 0, 0, 0).getTime()

      const cachedSummary1: CachedSummary = {
        tool: 'codex',
        sessionId: 'c-1',
        lastMessageTs: dayStart + 3_600_000,
        goal: '优化支付回调',
        progress: '已完成幂等校验',
        pendingOrQuestion: '无',
        statusHint: 'answered',
        generatedAt: now - 10_000
      }
      const cachedSummary2: CachedSummary = {
        tool: 'opencode',
        sessionId: 'c-2',
        lastMessageTs: dayStart + 7_200_000,
        goal: '重构订单列表',
        progress: '完成虚拟滚动',
        pendingOrQuestion: '待联调分页',
        statusHint: 'questioning',
        generatedAt: now - 5_000
      }
      cache.saveCachedSummary(cachedSummary1)
      cache.saveCachedSummary(cachedSummary2)

      const rows = [
        {
          taskKey: 'pay::callback',
          projectName: 'Pay',
          taskTitle: 'Callback Idempotency',
          state: makeSessionState({
            tool: 'codex',
            sessionId: 'c-1',
            startedAt: dayStart,
            lastMessageTs: cachedSummary1.lastMessageTs,
            turns: [makeTurn(0, dayStart + 1_000_000, dayStart + 1_600_000, 'Fix callback', 'Fixed')]
          })
        },
        {
          taskKey: 'order::list',
          projectName: 'Order',
          taskTitle: 'Virtual List',
          state: makeSessionState({
            tool: 'opencode',
            sessionId: 'c-2',
            startedAt: dayStart,
            lastMessageTs: cachedSummary2.lastMessageTs,
            turns: [makeTurn(0, dayStart + 5_000_000, dayStart + 6_200_000, 'Refactor list', 'Done')]
          })
        },
        {
          taskKey: 'pay::refund',
          projectName: 'Pay',
          taskTitle: 'Refund Flow',
          state: makeSessionState({
            tool: 'antigravity',
            sessionId: 'raw-1',
            lastMessageTs: dayStart + 9_000_000,
            turns: [
              makeTurn(
                0,
                dayStart + 8_000_000,
                dayStart + 8_900_000,
                'RAW_EXCERPT_REFUND_USER',
                'RAW_EXCERPT_REFUND_ASSISTANT'
              )
            ]
          })
        },
        {
          taskKey: 'auth::oauth',
          projectName: 'Auth',
          taskTitle: 'OAuth Refresh',
          state: makeSessionState({
            tool: 'codex',
            sessionId: 'raw-2',
            lastMessageTs: weekStart + 5_000_000,
            turns: [
              makeTurn(
                0,
                weekStart + 4_000_000,
                weekStart + 4_300_000,
                'RAW_EXCERPT_OAUTH_USER',
                'RAW_EXCERPT_OAUTH_ASSISTANT'
              )
            ]
          })
        }
      ]

      const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(
        makeChatCompletionResponse('# 周报总结\n\n## Pay\n- 完成支付回调与退款流程')
      )

      const report = await generateReviewReport({
        range: 'week',
        now,
        rows,
        settings,
        cache,
        fetchFn
      })

      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(report.range).toBe('week')
      expect(report.startAt).toBe(weekStart)
      expect(report.endAt).toBe(now)
      expect(report.markdown).toContain('# 周报总结')
      expect(report.items).toEqual([
        {
          taskKey: 'pay::callback',
          sessionId: 'c-1',
          projectName: 'Pay',
          taskTitle: 'Callback Idempotency',
          tool: 'codex',
          activeMs: 600_000,
          source: 'cached_summary'
        },
        {
          taskKey: 'order::list',
          sessionId: 'c-2',
          projectName: 'Order',
          taskTitle: 'Virtual List',
          tool: 'opencode',
          activeMs: 1_200_000,
          source: 'cached_summary'
        },
        {
          taskKey: 'pay::refund',
          sessionId: 'raw-1',
          projectName: 'Pay',
          taskTitle: 'Refund Flow',
          tool: 'antigravity',
          activeMs: 900_000,
          source: 'raw_excerpt'
        },
        {
          taskKey: 'auth::oauth',
          sessionId: 'raw-2',
          projectName: 'Auth',
          taskTitle: 'OAuth Refresh',
          tool: 'codex',
          activeMs: 300_000,
          source: 'raw_excerpt'
        }
      ])

      const requestInit = fetchFn.mock.calls[0][1]
      const body = JSON.parse(String(requestInit?.body)) as {
        messages: Array<{ role: string; content: string }>
      }
      const promptContent = body.messages.map((m) => m.content).join('\n')
      expect(promptContent).toContain('优化支付回调')
      expect(promptContent).toContain('重构订单列表')
      expect(promptContent).toContain('RAW_EXCERPT_REFUND_USER')
      expect(promptContent).toContain('RAW_EXCERPT_OAUTH_USER')
    })

    it('computes local day start window for today range', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage(true))
      settings.saveSettings({ apiKey: 'sk-today-key' })

      const now = new Date(2026, 11, 17, 14, 30, 0, 0).getTime()
      const expectedStart = new Date(2026, 11, 17, 0, 0, 0, 0).getTime()
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(makeChatCompletionResponse('# 日报\n- 正常推进'))

      const report = await generateReviewReport({
        range: 'today',
        now,
        rows: [],
        settings,
        cache,
        fetchFn
      })

      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(report.range).toBe('today')
      expect(report.startAt).toBe(expectedStart)
      expect(report.endAt).toBe(now)
      expect(report.items).toEqual([])
    })

    it('computes full previous local calendar day window for yesterday range', async () => {
      const cache = createCache()
      const settings = new SettingsStore(cache, createMockSafeStorage(true))
      settings.saveSettings({ apiKey: 'sk-yesterday-key' })

      const now = new Date(2026, 11, 21, 14, 30, 0, 0).getTime()
      const expectedStart = new Date(2026, 11, 20, 0, 0, 0, 0).getTime()
      const expectedEnd = new Date(2026, 11, 20, 23, 59, 59, 999).getTime()
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(makeChatCompletionResponse('# 昨日日报\n- 完成联调'))

      const report = await generateReviewReport({
        range: 'yesterday',
        now,
        rows: [],
        settings,
        cache,
        fetchFn
      })

      expect(fetchFn).toHaveBeenCalledTimes(1)
      expect(report.range).toBe('yesterday')
      expect(report.startAt).toBe(expectedStart)
      expect(report.endAt).toBe(expectedEnd)
    })
  })
})
