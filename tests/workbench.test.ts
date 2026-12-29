import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppCacheDb } from '../src/main/db/app-cache'
import { pushCalendarChanges } from '../src/main/services/calendar-sync'
import { ensureTagSharedDir } from '../src/main/services/tag-shared-dir'
import { confirmPlan, getPlan, proposePlan } from '../src/main/services/tag-plan'
import { saveProfile, tagContext, workSnapshot } from '../src/main/services/workbench'
import {
  buildTriageHandoffOptions,
  resolveTriageDecisionQuestion
} from '../src/shared/triage-handoff-options'
import { t } from '../src/shared/i18n'
import { buildReviewAgenda, indexAttention, type WorkSnapshot } from '../src/shared/workbench'
import type { GanttRow, TagRecord, TaskChatState, TriageQueueItem } from '../src/shared/types'
import { connectChatStates } from '../src/renderer/src/stores/chat-state'

const now = Date.UTC(2026, 0, 1, 2)
const time = (minutes: number) => now + minutes * 60_000
const slot = { title: '集中验收', startAt: time(60), endAt: time(120), reviewScope: 'all' }
const steps = [
  {
    title: 'Audit',
    criteria: 'Write a report',
    startAt: time(1),
    endAt: time(20),
    agentTool: 'Antigravity Client'
  },
  { title: 'Build', criteria: 'Verify', startAt: time(20), endAt: time(50), after: [1], agentTool: 'AGY CLI' }
]
describe('persistent workbench', () => {
  let db: AppCacheDb
  let tagId: string
  beforeEach(() => {
    db = new AppCacheDb(':memory:')
    tagId = db.upsertTag({ name: 'First', projectId: null }).id
  })
  afterEach(() => db.close())

  it('keeps a live tag update ahead of a late startup snapshot in both the badge and the selector', async () => {
    const { ChatStateBadge, TagChatOption } = await vi.importActual<{
      ChatStateBadge: ComponentType<{ thread?: string }>
      TagChatOption: ComponentType<{ tag: TagRecord }>
    }>('../src/renderer/src/components/ChatStateBadge')
    const thread = `tag:${tagId}`
    let update!: (thread: string, state: TaskChatState) => void
    const unsubscribe = vi.fn()
    const detach = connectChatStates({
      getTaskChatStates: async () => ({ main: 'thinking', [thread]: 'idle' }),
      onTaskChatState: callback => { update = callback; return unsubscribe }
    })
    try {
      update(thread, 'plan')
      await Promise.resolve()
      const badge = (thread?: string) => renderToStaticMarkup(createElement(ChatStateBadge, { thread }))
      expect(badge()).toContain(t('思考中'))
      expect(badge(thread)).toContain(t('待确认'))
      const tag = db.getTag(tagId)!
      expect(renderToStaticMarkup(createElement(TagChatOption, { tag }))).toContain(t('待确认'))
      update('main', 'error')
      expect(badge()).toContain(t('已报错'))
      expect(badge(thread)).toContain(t('待确认'))
    } finally {
      detach()
    }
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('keeps local review scope across edits, EventKit ID migration, pull and explicit removal', async () => {
    const event = db.createLocalCalendarEvent(slot)
    db.updateLocalCalendarEvent({ ...event, projectName: undefined, title: 'Review', reviewScope: undefined })
    expect(workSnapshot(db).events[0].reviewScope).toBe('all')
    const remote = { ...event, eventId: 'saved', baseEventId: 'saved', reviewScope: undefined }
    await pushCalendarChanges(db, db.getLocalCalendarCache().pendingOps, async () => remote)
    db.mergeCalendarEventsCache(now, time(200), [remote])
    expect(workSnapshot(db).events).toMatchObject([{ eventId: 'saved', reviewScope: 'all' }])
    db.updateLocalCalendarEvent({ ...remote, projectName: undefined, reviewScope: null })
    expect(buildReviewAgenda(workSnapshot(db), [], now).windows).toHaveLength(0)
    await pushCalendarChanges(db, db.getLocalCalendarCache().pendingOps, async () => remote)
    expect(workSnapshot(db).events[0].reviewScope).toBeFalsy()
  })

  it('retains goals and shared directory on rename without uploading file contents', () => {
    const root = mkdtempSync(join(tmpdir(), 'workbench-test-'))
    try {
      const project = db.upsertProjectByPath(root, 'Repo')
      const tag = db.upsertTag({ projectId: project.id, name: 'Launch' })
      saveProfile(db, `project:${project.id}`, {
        context: 'shared policy',
        model: { provider: 'demo', name: 'tiny' }
      })
      saveProfile(db, `tag:${tag.id}`, { context: 'deliver report', criteria: 'four sources' })
      writeFileSync(join(ensureTagSharedDir(tag.id, root), 'handoff.md'), 'private body')
      db.upsertTag({ id: tag.id, name: 'Renamed', projectId: project.id })
      const context = tagContext(db, tag.id, now, root)
      for (const expected of ['Renamed', 'deliver report', 'four sources', 'shared policy', 'handoff.md'])
        expect(context).toContain(expected)
      expect(context).not.toContain('private body')
      expect(tagContext(db, tagId, now, root)).not.toContain('deliver report')
      expect(() => saveProfile(db, 'tag:missing', { context: 'wrong' })).toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects future or overlapping prerequisites and applies a reviewed draft only once', () => {
    expect(() => proposePlan(db, tagId, [{ ...steps[0], after: [1] }], now)).toThrow()
    expect(() => proposePlan(db, tagId, [steps[0], { ...steps[1], startAt: time(10) }], now)).toThrow()
    const {
      result: { draft: id }
    } = proposePlan(db, tagId, steps, now)
    expect(db.getEffectiveCalendarEvents()).toHaveLength(0)
    const apply = () => confirmPlan(db, { tagId, id, action: 'launch' }, 'Work', now)
    const [a, b] = apply()
    expect(db.getCalendarAutomation(a)).toMatchObject({
      tagId,
      autoCreateSession: true,
      agentTool: 'antigravity'
    })
    expect(db.getCalendarAutomation(b)).toMatchObject({ tagId, dependsOnEventIds: [a], agentTool: 'agy' })
    expect(apply).toThrow()
    expect(db.getLocalCalendarCache().pendingOps).toHaveLength(2)
    expect(getPlan(db, tagId)).toBeNull()
  })

  it('rolls back the whole batch and retains its preview when a later step fails', () => {
    const old = proposePlan(db, tagId, steps, now).result.draft
    const id = proposePlan(db, tagId, steps, now).result.draft
    expect(() => confirmPlan(db, { tagId, id: old, action: 'schedule' }, '', now)).toThrow()
    const original = db.upsertCalendarAutomation.bind(db)
    const spy = vi
      .spyOn(db, 'upsertCalendarAutomation')
      .mockImplementationOnce(original)
      .mockImplementationOnce(() => {
        throw new Error('failed')
      })
    expect(() => confirmPlan(db, { tagId, id, action: 'schedule' }, '', now)).toThrow('failed')
    expect(db.getEffectiveCalendarEvents()).toHaveLength(0)
    expect(db.listCalendarAutomations()).toHaveLength(0)
    expect(getPlan(db, tagId)?.id).toBe(id)
    spy.mockRestore()
    const ids = confirmPlan(db, { tagId, id, action: 'schedule' }, '', now)
    expect(db.getCalendarAutomation(ids[0])?.autoCreateSession).toBe(false)
    const duplicate = proposePlan(db, tagId, steps, now).result.draft
    expect(() => confirmPlan(db, { tagId, id: duplicate, action: 'schedule' }, '', now)).toThrow()
    expect(db.listCalendarAutomations()).toHaveLength(2)
  })
})

function item(
  id: string,
  category: TriageQueueItem['category'],
  tagId: string | null = null
): TriageQueueItem {
  return {
    eventId: id,
    tagId,
    category,
    priority: 'P1',
    score: 1,
    lastMessageTs: 1,
    taskTitle: id
  } as TriageQueueItem
}
const snapshot: WorkSnapshot = { events: [{ ...slot, eventId: 'all' }], profiles: {}, tags: [], tasks: [] }
describe('human review capacity', () => {
  const tags = ['a', 'b'].map(id => ({
    id, name: 'Tag ' + id, projectId: 'project-' + id, projectName: 'Demo', createdAt: now, updatedAt: now
  }))

  it('shares a calendar window between global chat, tag chats and child tasks without counting forecasts', () => {
    const data: WorkSnapshot = {
      ...snapshot, tags,
      tasks: [{
        eventId: 'running', title: 'Running', tagId: 'a', projectId: 'project-a',
        autoCreateSession: true, status: 'running', endAt: time(70), dependsOnEventIds: ['blocker']
      }]
    }
    const reviews = [
      { ...item('blocker', 'questioning', 'a'), rowId: 'old-row', lastMessageTs: 2 },
      item('blocker', 'error', 'a'), item('review', 'ready_review', 'b')
    ]
    const chats = {
      main: 'question', 'tag:a': 'plan', 'tag:b': 'error', 'tag:removed': 'plan', 'ephemeral:temp': 'error'
    } as const
    const agenda = buildReviewAgenda(data, reviews, now, chats)
    expect(agenda.windows[0]).toMatchObject({ used: 45, capacity: 60, bufferMinutes: 12 })
    expect(agenda.windows[0].entries[0]).toMatchObject({ key: 'blocker', minutes: 5 })
    expect(agenda.windows[0].entries.at(-1)?.key).toBe('review')
    const longer = buildReviewAgenda({
      ...data, events: [{ ...data.events[0], endAt: time(130) }]
    }, reviews, now, chats)
    expect(longer.windows[0]).toMatchObject({ used: 55, capacity: 70, bufferMinutes: 14 })
    expect(longer.windows[0].entries.at(-1)?.key).toBe('running')
    expect(longer.attention.map(e => e.key)).toEqual(agenda.attention.map(e => e.key))
    expect(agenda.attention.map(e => e.key)).toEqual(['blocker', 'chat:main', 'chat:tag:a', 'chat:tag:b', 'review'])
    const index = indexAttention(agenda.attention, [
      { rowId: 'new-row', tagId: 'a', status: 'questioning', plannedBlocks: [{ eventId: 'blocker' }] } as GanttRow,
      { rowId: 'running', tagId: 'a', status: 'answering', plannedBlocks: [{ eventId: 'running' }] } as GanttRow,
      { rowId: 'done', tagId: 'a', status: 'completed', plannedBlocks: [] } as unknown as GanttRow
    ])
    expect([...index.byRow.keys()]).toEqual(['new-row'])
    expect(index.tagProgress.get('a')).toEqual({ total: 3, completed: 1, running: 1 })
    expect(index.byTag.get('a')?.map(e => e.key)).toEqual(['blocker', 'chat:tag:a'])
    expect(index.byProject.get('project-b')?.map(e => e.key)).toEqual(['chat:tag:b', 'review'])
    expect(index.standalone.map(e => e.key)).toEqual(['chat:main', 'chat:tag:a', 'chat:tag:b', 'review'])
    const next = buildReviewAgenda(data, [], now, { main: 'answered', 'tag:a': 'stopped', 'tag:b': 'streaming' })
    expect(next.attention).toEqual([])
    expect(next.windows[0].used).toBe(10)
  })

  it('keeps unscheduled chat requests visible and respects project/tag restrictions and overlapping windows', () => {
    const events = [
      { ...slot, reviewScope: 'tag:a', eventId: 'a', endAt: time(70) },
      { ...slot, reviewScope: 'project:project-b', eventId: 'b', endAt: time(80) }
    ]
    const chats = { main: 'question', 'tag:a': 'plan', 'tag:b': 'error' } as const
    const agenda = buildReviewAgenda({ ...snapshot, tags, events }, [], now, chats)
    expect(agenda.windows.map(w => w.entries.map(e => [e.chat?.thread, e.at]))).toEqual([
      [['tag:a', time(60)]], [['tag:b', time(70)]]
    ])
    expect(agenda.pending.map(e => e.key)).toEqual(['chat:main'])
    expect(agenda.attention).toHaveLength(3)
    const expired = buildReviewAgenda({ ...snapshot, tags, events }, [], time(81), chats)
    expect(expired.pending).toHaveLength(3)
    expect(new Set(expired.attention.map(e => e.key)).size).toBe(3)
  })

  it('shows waiting task names and the tag chat when the task group is collapsed', async () => {
    const { GanttTimeline } = await vi.importActual<{
      GanttTimeline: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/GanttTimeline')
    const rows = [{ rowId: 'row', tagId: 'a', plannedBlocks: [], status: 'questioning' }] as unknown as GanttRow[]
    const agenda = buildReviewAgenda({ ...snapshot, tags }, [
      { ...item('question', 'questioning', 'a'), rowId: 'row', taskTitle: '确认旧名保留范围' }
    ], now, { 'tag:a': 'plan' })
    const index = indexAttention(agenda.attention, rows)
    const html = renderToStaticMarkup(createElement(GanttTimeline, {
      groups: [{ groupKey: 'task:a', groupKind: 'tag', hasHeader: true, rows }],
      collapsedProjects: new Set(['task:a']), listCollapsed: false, columns: [], totalWidthPx: 800,
      viewportWidth: 720, scrollLeft: 0, rangeStart: now, rangeEnd: time(120), nowMs: now,
      workbench: { agenda, index, byRow: index.byRow }
    }))
    expect(html).toContain('确认旧名保留范围')
    expect(html).toContain(t('待答复'))
    expect(html).toContain(t('待确认'))
    expect(html).toContain(t('需要我'))
  })

  it('schedules blockers, reviews, then forecasts across tags, with no double booking', () => {
    const {
      windows: [w],
      pending
    } = buildReviewAgenda(
      {
        ...snapshot,
        tasks: [
          {
            eventId: 'running',
            title: 'forecast',
            endAt: time(83),
            projectId: null,
            autoCreateSession: true,
            status: 'running',
            dependsOnEventIds: ['question']
          },
          {
            eventId: 'done',
            title: 'closed',
            endAt: time(75),
            projectId: null,
            autoCreateSession: true,
            status: 'created',
            runState: 'completed'
          }
        ]
      },
      [
        item('done', 'error'),
        item('one', 'ready_review', 'a'),
        item('two', 'ready_review', 'b'),
        item('question', 'questioning', 'c'),
        item('question', 'error', 'c')
      ],
      now
    )
    expect(pending).toHaveLength(0)
    expect([w.capacity, w.used]).toEqual([60, 45])
    expect(w.entries.map((e) => [e.key, e.at])).toEqual([
      ['question', time(60)],
      ['one', time(65)],
      ['two', time(80)],
      ['running', time(95)]
    ])
    expect(w.entries[0].impact).toEqual(1)
  })
  it('respects tag scope and spills excess to pending across overlapping windows', () => {
    const { windows, pending } = buildReviewAgenda(
      {
        ...snapshot,
        events: [
          { ...slot, eventId: 'first', reviewScope: 'tag:b', endAt: time(75) },
          { ...slot, eventId: 'second', endAt: time(80) }
        ]
      },
      [item('a', 'ready_review', 'a'), item('b', 'questioning', 'b'), item('c', 'ready_review')],
      now
    )
    expect(windows[0].entries[0].key).toBe('b')
    expect(windows[1].entries[0].at).toBe(time(65))
    expect(windows[0].available).toBe(0)
    expect(windows[1].available).toBe(0)
    expect(pending.map((e) => e.key)).toEqual(['c'])
  })
})

it('keeps review scope restrictive for deleted tags and project-only windows', () => {
  const events = [{ ...slot, eventId: 'window', reviewScope: 'project:repo' }]
  const tasks = [
    {
      eventId: 'a',
      projectId: 'repo',
      title: 'one',
      autoCreateSession: false,
      status: 'created' as const,
      endAt: now
    }
  ]
  const items = [item('a', 'answered'), item('b', 'questioning')]
  const result = buildReviewAgenda({ ...snapshot, tasks, events }, items, now)
  expect(result.windows[0].entries.map((e) => e.key)).toEqual(['a'])
  expect(result.pending.map((e) => e.key)).toEqual(['b'])
  expect(
    buildReviewAgenda(
      { ...snapshot, tasks, events: [{ ...events[0], reviewScope: 'tag:deleted' }] },
      items,
      now
    ).pending
  ).toHaveLength(2)
  expect(buildReviewAgenda({ ...snapshot, tasks, events }, items, time(111)).pending).toHaveLength(2)
})

it('asks to verify non-code deliverables before prescribing a fix', () => {
  const review = {
    ...item('a', 'waiting_human'),
    hasSession: true,
    tool: 'codex',
    taskTitle: 'Research',
    automation: {
      eventId: 'a',
      lastError: t('智能体已正常退出，但 Worktree 无新提交或文件改动，请人工核查会话输出')
    }
  } as TriageQueueItem
  expect(resolveTriageDecisionQuestion(review)).toContain('交付物')
  const choices = buildTriageHandoffOptions(review)
  expect(choices[0].action).toBe('reply')
  expect(choices[0].replyText).toContain('不要修改文件')
  expect(choices.some((option) => option.action === 'send_error')).toBe(false)
})

it('never recommends cleanup from a generic completion status alone', () => {
  const review = {
    ...item('a', 'ready_review'),
    hasSession: true,
    tool: 'codex',
    automation: {
      eventId: 'a',
      worktreePath: 'worktree',
      pendingCommentCount: 0
    }
  } as TriageQueueItem
  const choices = buildTriageHandoffOptions(review)
  expect(choices.find((o) => o.recommended)?.action).toBe('complete_keep_worktree')
  expect(choices.some((o) => o.action === 'reply')).toBe(false)
  expect(choices.some((o) => o.action === 'complete')).toBe(true)
  review.automation!.workerSummary = 'Tests passed'
  expect(buildTriageHandoffOptions(review).find((o) => o.recommended)?.action).toBe('complete_keep_worktree')
  review.automation!.prState = 'merged'
  expect(buildTriageHandoffOptions(review).find((o) => o.recommended)?.action).toBe('complete')
})
