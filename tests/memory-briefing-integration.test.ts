import { describe, it, expect } from 'vitest'
import { ChiefOfStaffService } from '../src/main/services/chief-of-staff-service'
import { USER_MD_MAX_CHARS } from '../src/main/services/memory-store'
import { workSnapshot } from '../src/main/services/workbench'
import { buildReviewAgenda } from '../src/shared/workbench'
import type { TriageQueueItem } from '../src/shared/types'
import { at, step, now, useFixture } from './orchestration-fixture'

describe('Memory and briefings', () => {
  const f = useFixture()
  const fact = {
    target: 'user' as const, title: 'Layout', content: 'synthetic preference',
    provenance: 'user_confirmed' as const, explicitUserCommand: true,
    userQuote: 'Please remember my synthetic preference.', nowMs: at(-5)
  }
  const candidate = () => f.memory.proposeOrWriteTrackedMemory({
    ...fact, content: 'another preference', provenance: 'agent_candidate',
    explicitUserCommand: false, userQuote: null, nowMs: now
  })
  const expire = () => f.memory.proposeOrWriteTrackedMemory({ ...fact, expiresAt: at(-1) })

  it('the frozen snapshot and active metadata exclude a single-line expired entry', () => {
    expect(expire().ok).toBe(true)
    expect(f.memory.getUserMd()).toContain(fact.content)
    expect(f.memory.buildFrozenSnapshot(now)).not.toContain(fact.content)
    expect(f.memory.listActiveTrackedMemories(now)).toHaveLength(0)
  })

  it('the same expired entry must stay out of the actual model request', async () => {
    expect(expire().ok).toBe(true)
    const frozen = f.memory.buildFrozenSnapshot(now)
    expect(frozen).not.toContain(fact.content)
    f.fetchFn.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'OK' } }] }))
    await f.chat().sendMessage({ text: '本次仅检查记忆', windowStart: at(-30), windowEnd: at(60) })
    expect(f.fetchFn).toHaveBeenCalledTimes(1)
    const body = String(f.fetchFn.mock.calls[0][1]?.body)
    expect({ delta: f.memory.buildLiveMemoryDelta(frozen, now)?.includes(fact.content) ?? false, sent: body.includes(fact.content) })
      .toEqual({ delta: false, sent: false })
  })

  it('expired multi-line content is excluded from the frozen snapshot', () => {
    expect(f.memory.proposeOrWriteTrackedMemory({
      ...fact, content: fact.content + '\nsecond line', expiresAt: at(-1)
    }).ok).toBe(true)
    expect(f.memory.buildFrozenSnapshot(now)).not.toContain(fact.content)
  })

  it('filters an expired entry from a previously frozen chat, tool reads and search while retaining unrelated notes', async () => {
    f.memory.writeMemory({ target: 'user', content: 'manual note' })
    const content = fact.content + '\n\n### Notes\nsecond line\nsecond line'
    f.memory.proposeOrWriteTrackedMemory({ ...fact, content, expiresAt: at(-1) })
    const frozen = f.memory.buildFrozenSnapshot(at(-2))
    expect(frozen).toContain(content)
    let clock = at(-2)
    const chat = f.chat(undefined, () => clock)
    chat.getMemoryStatus()
    expect(f.db.getActiveChatSession()?.frozenMemorySnapshot).toBe(frozen)
    f.mockTurn('memory_get', { path: 'USER.md' })
    await chat.sendMessage({ text: '查阅用户偏好', windowStart: at(-5), windowEnd: at(5) })
    expect(String(f.fetchFn.mock.calls[1][1]?.body)).toContain('second line')
    clock = now
    expect((await f.call('memory_get', { path: 'USER.md' })).result).toMatchObject({ ok: true, content: '- manual note\n' })
    expect((await f.call('memory_search', { query: 'second' })).result).toMatchObject({ hits: [] })
    f.fetchFn.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'OK' } }] }))
    await chat.sendMessage({ text: '查看任务', windowStart: at(-1), windowEnd: at(5) })
    const body = String(f.fetchFn.mock.calls[2][1]?.body)
    expect(f.db.getActiveChatSession()?.frozenMemorySnapshot).toBe(frozen)
    expect(body).toContain('manual note')
    expect(body).not.toContain('second line')
    expect(body).not.toContain(fact.content)
  })

  it('unconfirmed candidates are staged and conflicting direct writes are flagged', () => {
    expect(candidate()).toMatchObject({ staged: true, entry: { status: 'pending_review' } })
    expect(f.memory.getUserMd()).not.toContain('another preference')
    expect(f.memory.proposeOrWriteTrackedMemory(fact)).toMatchObject({ staged: false, ok: true })
    expect(f.memory.proposeOrWriteTrackedMemory({ ...fact, content: 'changed value', nowMs: now }))
      .toMatchObject({ staged: true, conflict: true })
  })

  it('a capacity failure cannot turn an unwritten candidate into active memory', () => {
    expect(f.memory.writeMemory({
      target: 'user', mode: 'replace', content: '示'.repeat(USER_MD_MAX_CHARS - 1)
    }).ok).toBe(true)
    const pending = candidate()
    const approval = f.memory.approveCandidateMemory(pending.entry.id, now)
    expect(f.memory.getUserMd().includes('another preference')).toBe(false)
    expect({ ok: approval.ok, status: f.db.getMemoryEntryMeta(pending.entry.id)?.status })
      .toEqual({ ok: false, status: 'pending_review' })
  })

  it('approving a candidate with an existing title cannot leave two contradictory active values', () => {
    f.memory.proposeOrWriteTrackedMemory(fact)
    const pending = candidate()
    expect(f.memory.approveCandidateMemory(pending.entry.id, now).ok).toBe(false)
    expect(f.db.getMemoryEntryMeta(pending.entry.id)?.status).toBe('conflict')
    expect(f.memory.listActiveTrackedMemories(now).map(x => x.content)).toEqual([fact.content])
    expect(f.memory.resolveMemoryConflict(pending.entry.id, 'keep_new', now).ok).toBe(true)
    expect(f.memory.getUserMd()).not.toContain(fact.content)
    expect(f.memory.listActiveTrackedMemories(now).map(x => x.content)).toEqual(['another preference'])
    expect(f.memory.approveCandidateMemory(pending.entry.id, now).ok).toBe(false)
    expect(f.memory.resolveMemoryConflict(pending.entry.id, 'keep_old', now).ok).toBe(false)
  })

  it('rolls back failed direct and conflicting writes, including the original multi-line entry', () => {
    const long = 'X'.repeat(USER_MD_MAX_CHARS)
    expect(f.memory.proposeOrWriteTrackedMemory({ ...fact, content: long }).ok).toBe(false)
    expect(f.db.listMemoryEntriesMeta()).toEqual([])
    const active = f.memory.proposeOrWriteTrackedMemory({ ...fact, content: 'a\nb' })
    const pending = f.memory.proposeOrWriteTrackedMemory({ ...fact, content: long })
    const before = f.memory.getUserMd()
    expect(f.memory.resolveMemoryConflict(pending.entry.id, 'keep_new', now).ok).toBe(false)
    expect(f.memory.getUserMd()).toBe(before)
    expect(f.db.getMemoryEntryMeta(active.entry.id)?.status).toBe('active')
    expect(f.db.getMemoryEntryMeta(pending.entry.id)?.status).toBe('conflict')
  })

  it('binds explicit memory consent to the exact current user message', async () => {
    f.mockTurn('memory_write', { target: 'user', title: 'Layout', content: fact.content, userQuote: 'made up' })
    const turn = await f.chat().sendMessage({ text: '请记住 Layout: ' + fact.content, windowStart: at(-5), windowEnd: at(5) })
    expect(f.memory.listActiveTrackedMemories(now)).toMatchObject([{
      content: fact.content, userQuote: turn.userMessage.content, sourceMessageId: turn.userMessage.id
    }])
    expect(f.memory.getUserMd()).toContain(fact.content)
  })

  it.each(['请不要记住', '请记住另外一件事', '请记住吗？'])('does not infer consent from %s', async text => {
    f.mockTurn('memory_write', { target: 'user', content: fact.content, explicitUserCommand: true, userQuote: text })
    await f.chat().sendMessage({ text, windowStart: at(-5), windowEnd: at(5) })
    expect(f.db.listMemoryEntriesMeta()).toMatchObject([{ status: 'pending_review', userQuote: null }])
    expect(f.memory.getUserMd()).toBe('')
  })

  it('tool arguments cannot manufacture a user instruction to save long-term memory', async () => {
    f.mockTurn('memory_write', {
      target: fact.target, title: fact.title, content: fact.content,
      explicitUserCommand: true, userQuote: fact.userQuote
    })
    await f.chat().sendMessage({ text: '只查看我的任务列表。', windowStart: at(-60), windowEnd: at(30) })
    expect(f.fetchFn).toHaveBeenCalledTimes(2)
    expect(f.memory.getUserMd()).not.toContain(fact.content)
    expect(f.memory.listActiveTrackedMemories(now)).toHaveLength(0)
  })

  const service = (items: TriageQueueItem[]) => new ChiefOfStaffService({ cache: f.db, listTriageItems: () => items })
  const brief = (items: TriageQueueItem[]) => service(items).buildDeterministicBriefing({ kind: 'morning', nowMs: now })

  it('a pending goal draft appears in the briefing as it does in the workbench', async () => {
    expect((await f.delegate({ autoLaunch: false })).ok).toBe(true)
    const [tag] = f.db.listTags()
    const states = f.chat().getChatStates()
    expect(states['tag:' + tag.id]).toBe('plan')
    expect(buildReviewAgenda(workSnapshot(f.db), [], now, states).attention).toHaveLength(1)
    const briefing = await brief([])
    expect({ waiting: briefing.metrics.waitingCount, kinds: briefing.topActions.map(a => a.kind) })
      .toEqual({ waiting: 1, kinds: ['plan'] })
  })

  it.each(['error', 'missed', 'interrupted'] as const)('%s briefing cannot describe a failed or missed item as finished', async category => {
    const [item] = f.triage().listQueue()
    const result = await brief([{ ...item, category, status: 'error' }])
    expect(result.topActions).toHaveLength(1)
    expect(result.topActions[0].reason).not.toContain('已完成')
  })

  it('accepting one of two open prerequisites does not immediately unblock the shared successor', async () => {
    const res = await f.delegate({ steps: [
      step, { ...step, title: 'Second' }, { ...step, title: 'Dependent', after: [1, 2] }
    ] })
    const [a, b, c] = (res.result as { eventIds: string[] }).eventIds
    expect(f.db.getCalendarAutomation(c)?.dependsOnEventIds).toEqual([a, b])
    expect(f.db.getCalendarAutomation(b)?.closedAt).toBeFalsy()
    const [item] = f.triage().listQueue()
    const briefing = await brief([{ ...item, eventId: a, category: 'ready_review', status: 'answered' }])
    expect(briefing.topActions[0].reason).not.toContain('立即解锁')
  })

  it('the advertised 20 percent review buffer should remain available after packing a window', () => {
    const [item] = f.triage().listQueue()
    const questions = Array.from({ length: 5 }, (_, i) => ({
      ...item, taskKey: 'task-' + i, sessionId: 'sample-' + i, itemId: 'item-' + i, rowId: 'row-' + i
    }))
    const agenda = buildReviewAgenda({
      ...workSnapshot(f.db), events: [
        { eventId: 'sample-window', title: 'Review', startAt: now, endAt: at(25), reviewScope: 'all' }
      ]
    }, questions, now)
    const [window] = agenda.windows
    expect(window.bufferMinutes).toBe(5)
    expect(window.used).toBeLessThanOrEqual(20)
  })

  it('silent policy suppresses nudges and balanced policy enforces cooldown on explicit evaluation', async () => {
    const svc = service(f.triage().listQueue())
    expect(await svc.evaluateProactiveTick({ nowMs: now, proactivity: 'silent' }))
      .toMatchObject({ action: 'NO_ACTION', suppressedReason: 'silent_mode' })
    expect(await svc.evaluateProactiveTick({ nowMs: now, proactivity: 'balanced' }))
      .toMatchObject({ action: 'DELIVER' })
    expect(await svc.evaluateProactiveTick({ nowMs: at(15), proactivity: 'balanced' }))
      .toMatchObject({ action: 'NO_ACTION', suppressedReason: 'cooldown' })
  })
})
