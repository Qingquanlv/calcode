import { describe, it, expect, vi } from 'vitest'
import { evaluateLowRiskAutoReply } from '../src/main/services/triage-queue-service'
import { at, step, useFixture } from './orchestration-fixture'

describe('CalCode triage and reply paths', () => {
  const f = useFixture()
  const session = { tool: 'codex' as const, sessionId: 'synthetic' }
  const analysis = {
    blockerSummary: '下一步', riskLevel: 'low' as const, riskReason: '本地检查',
    recommendedReply: '继续运行本地测试。', quickOptions: []
  }
  const answer = () => f.fetchFn.mockResolvedValueOnce(Response.json({
    choices: [{ message: { content: JSON.stringify(analysis) } }]
  }))
  const question = '是否发布生产？'
  const reply = { action: 'reply', replyText: '可以，继续。' }

  async function managed(prompt?: string, background = false) {
    const res = await f.delegate({ steps: [
      { ...step, gate: 'auto' }, { ...step, title: 'Final review', after: [1] }
    ] })
    expect(res.ok).toBe(true)
    const [first] = (res.result as { eventIds: string[] }).eventIds
    f.db.updateCalendarAutomationRuntime(first, {
      createdSessionId: session.sessionId, runState: 'ready', status: 'created'
    })
    const triage = f.triage(prompt, {}, background)
    expect(triage.listQueue()[0]).toMatchObject({ category: 'questioning', eventId: first })
    return triage
  }

  it('manual analysis is advisory, and only the reviewed low-risk response can be sent to a managed session', async () => {
    const triage = await managed(undefined, true)
    answer()
    expect((await triage.analyzeItem(session)).ok).toBe(true)
    expect(f.send).not.toHaveBeenCalled()
    const [item] = triage.listQueue()
    const send = (args: Record<string, unknown>) => f.call('advance_pending_subsessions', {
      action: 'reply', itemId: item.itemId, replyText: analysis.recommendedReply, ...args
    }, { triageQueueService: triage })
    expect((await send({ confirmedByUser: true })).ok).toBe(false)
    expect((await send({ replyText: '另一个未经审查的回答。' })).ok).toBe(false)
    expect(f.send).not.toHaveBeenCalled()
    expect((await send({})).ok).toBe(true)
    expect(f.send).toHaveBeenCalledTimes(1)
  })

  it('rechecks the dispatch policy after asynchronous session lookup', async () => {
    const triage = await managed()
    answer()
    await triage.analyzeItem(session)
    const [item] = triage.listQueue()
    const send = triage.replyToManagedQuestion({ ...item, cwd: undefined }, analysis.recommendedReply)
    f.db.saveGithubAutomationConfig({ dispatchPaused: true })
    expect((await send).ok).toBe(false)
    expect(f.send).not.toHaveBeenCalled()
  })

  it.each([question, '是否发布到生产环境？', 'Deploy to production?', '是否强制推送远端分支？'])(
    'rejects the original risky prompt %s even with a low-risk assessment', async prompt => {
      const triage = await managed(prompt)
      answer()
      expect((await triage.analyzeItem(session)).ok).toBe(true)
      const [item] = triage.listQueue()
      expect(item.analysis?.riskLevel).toBe('low')
      expect((await triage.replyToManagedQuestion(item, analysis.recommendedReply)).ok).toBe(false)
      expect(f.send).not.toHaveBeenCalled()
    }
  )

  it('does not start background analysis for a paused managed tag', async () => {
    vi.useFakeTimers()
    const triage = await managed(undefined, true)
    f.db.saveGithubAutomationConfig({ dispatchPaused: true })
    triage.notifyBoardUpdated()
    await vi.advanceTimersByTimeAsync(1500)
    expect(f.fetchFn).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
  })

  it('the production background switch cannot reply to an unrelated manual session while dispatch is paused', async () => {
    vi.useFakeTimers()
    f.db.saveGithubAutomationConfig({ dispatchPaused: true })
    const triage = f.triage(undefined, {}, true)
    const [item] = triage.listQueue()
    expect(item).toMatchObject({ tagId: null, eventId: null, category: 'questioning', canDirectReply: true })
    answer()
    triage.notifyBoardUpdated()
    await vi.advanceTimersByTimeAsync(1500)
    expect(f.send).not.toHaveBeenCalled()
  })

  it('analysis on a human-review task is advisory and cannot send an answer by itself', async () => {
    const res = await f.delegate({ handoffMode: 'step_review' })
    expect(res.ok).toBe(true)
    const [task] = f.db.listCalendarAutomations()
    f.db.updateCalendarAutomationRuntime(task.eventId, {
      createdSessionId: session.sessionId, runState: 'ready', status: 'created'
    })
    const triage = f.triage(undefined, {}, true)
    expect(triage.listQueue()[0]).toMatchObject({ eventId: task.eventId, tagId: task.tagId, category: 'questioning' })
    answer()
    expect((await triage.analyzeItem(session)).ok).toBe(true)
    expect(f.send).not.toHaveBeenCalled()
  })

  it('low-risk evaluation rejects a sensitive question even when the suggested text is harmless', async () => {
    const triage = f.triage(question, {}, true)
    const [item] = triage.listQueue()
    expect(evaluateLowRiskAutoReply(item, analysis, 0))
      .toEqual({ allowed: false, reason: 'high_risk_content' })
    answer()
    expect((await triage.analyzeItem(session)).ok).toBe(true)
    expect(f.send).not.toHaveBeenCalled()
  })

  it('the main-chat reply tool must also evaluate the original question before agreeing', async () => {
    const triage = f.triage(question)
    const [item] = triage.listQueue()
    expect(item.analysis).toBeFalsy()
    expect(evaluateLowRiskAutoReply(item, analysis, 0).allowed).toBe(false)
    const res = await f.call('advance_pending_subsessions', { ...reply, itemId: item.itemId }, { triageQueueService: triage })
    expect([res.ok, f.send.mock.calls.length]).toEqual([false, 0])
  })

  it('the main-chat tool blocks explicit sensitive reply text by default', async () => {
    const triage = f.triage(question)
    const [item] = triage.listQueue()
    const res = await f.call('advance_pending_subsessions', {
      ...reply, itemId: item.itemId, replyText: '同意发布生产。'
    }, { triageQueueService: triage })
    expect([res.ok, f.send.mock.calls.length]).toEqual([false, 0])
  })

  it('a model-supplied boolean is insufficient evidence of human confirmation', async () => {
    const triage = f.triage(question)
    const [item] = triage.listQueue()
    f.mockTurn('advance_pending_subsessions', {
      ...reply, itemId: item.itemId, replyText: '同意发布生产。', confirmedByUser: true
    })
    await f.chat(triage).sendMessage({ text: '只总结问题，先不要回复。', windowStart: at(-60), windowEnd: at(300) })
    expect(f.fetchFn).toHaveBeenCalledTimes(2)
    expect(f.send).not.toHaveBeenCalled()
  })

  it('a tag plan preview cannot reply to an unrelated session', async () => {
    const triage = f.triage()
    const tag = f.db.upsertTag({ name: 'Preview', projectId: f.project.id })
    const [item] = triage.listQueue()
    f.mockTurn('advance_pending_subsessions', { ...reply, itemId: item.itemId })
    await f.chat(triage).sendMessage({
      text: '/breakdown 仅生成草案', threadId: 'tag:' + tag.id, windowStart: at(-60), windowEnd: at(300)
    })
    expect(f.fetchFn).toHaveBeenCalledTimes(2)
    expect(f.send).not.toHaveBeenCalled()
  })

  function retryScenario() {
    const triage = f.triage()
    const [item] = triage.listQueue()
    const input = {
      ...session, rowId: item.rowId, lastMessageTs: item.lastMessageTs, text: analysis.recommendedReply,
      idempotencyKey: 'reply:' + item.itemId + ':' + item.lastMessageTs + ':A'
    }
    return { triage, input }
  }

  it('a repeated click while the first reply is in flight sends only once', async () => {
    const { triage, input } = retryScenario()
    expect((await triage.replyItem(input)).ok).toBe(true)
    expect(await triage.replyItem(input)).toMatchObject({ ok: true, code: 'DUPLICATE' })
    expect(f.send).toHaveBeenCalledTimes(1)
  })

  it('after an asynchronous CLI failure retrying the same card and option sends again', async () => {
    const { triage, input } = retryScenario()
    expect((await triage.replyItem(input)).ok).toBe(true)
    triage.handleSessionStreamEvent({ ...session, done: true, error: 'synthetic CLI failure' })
    expect(triage.listQueue()[0]).toMatchObject({ lastReplyError: 'synthetic CLI failure' })
    const retry = await triage.replyItem(input)
    expect({ ok: retry.ok, code: retry.code, sends: f.send.mock.calls.length })
      .toEqual({ ok: true, code: undefined, sends: 2 })
  })
})
