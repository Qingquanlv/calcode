import { describe, expect, it, vi } from 'vitest'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  buildTriageHandoffOptions,
  resolveTriageDecisionQuestion
} from '../src/shared/triage-handoff-options'
import { t } from '../src/shared/i18n'
import { buildReviewAgenda, indexAttention, type WorkSnapshot } from '../src/shared/workbench'
import type { GanttRow, TaskChatState, TriageQueueItem } from '../src/shared/types'
import { connectChatStates } from '../src/renderer/src/stores/chat-state'

const now = Date.UTC(2026, 0, 1, 2)
const time = (minutes: number) => now + minutes * 60_000

describe('persistent workbench', () => {
  it('keeps a live main chat update ahead of a late startup snapshot in ChatStateBadge', async () => {
    const { ChatStateBadge } = await vi.importActual<{
      ChatStateBadge: ComponentType<{ thread?: string }>
    }>('../src/renderer/src/components/ChatStateBadge')
    let update!: (thread: string, state: TaskChatState) => void
    const unsubscribe = vi.fn()
    const detach = connectChatStates({
      getTaskChatStates: async () => ({ main: 'thinking' }),
      onTaskChatState: callback => { update = callback; return unsubscribe }
    })
    try {
      update('main', 'question')
      await Promise.resolve()
      const badge = (thread?: string) => renderToStaticMarkup(createElement(ChatStateBadge, { thread }))
      expect(badge()).toContain(t('待答复'))
      update('main', 'error')
      expect(badge()).toContain(t('已报错'))
    } finally {
      detach()
    }
    expect(unsubscribe).toHaveBeenCalledOnce()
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
const snapshot: WorkSnapshot = { tags: [], tasks: [] }

describe('attention agenda and triage indexing', () => {
  const tags = ['a', 'b'].map(id => ({
    id, name: 'Tag ' + id, projectId: 'project-' + id, projectName: 'Demo', createdAt: now, updatedAt: now
  }))

  it('orders blockers, main chat, and reviews while indexing rows, tags, and projects', () => {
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
      main: 'question', 'ephemeral:temp': 'error'
    } as const
    const agenda = buildReviewAgenda(data, reviews, now, chats)
    expect(agenda.attention.map(e => e.key)).toEqual(['blocker', 'chat:main', 'review'])
    expect(agenda.attention[0]).toMatchObject({ key: 'blocker', minutes: 5, impact: 1 })
    const index = indexAttention(agenda.attention, [
      { rowId: 'new-row', tagId: 'a', status: 'questioning', plannedBlocks: [{ eventId: 'blocker' }] } as GanttRow,
      { rowId: 'running', tagId: 'a', status: 'answering', plannedBlocks: [{ eventId: 'running' }] } as GanttRow,
      { rowId: 'done', tagId: 'a', status: 'completed', plannedBlocks: [] } as unknown as GanttRow
    ])
    expect([...index.byRow.keys()]).toEqual(['new-row'])
    expect(index.tagProgress.get('a')).toEqual({ total: 3, completed: 1, running: 1 })
    expect(index.byTag.get('a')?.map(e => e.key)).toEqual(['blocker'])
    expect(index.byProject.get('project-b')?.map(e => e.key)).toEqual(['review'])
    expect(index.standalone.map(e => e.key)).toEqual(['chat:main', 'review'])
    const next = buildReviewAgenda(data, [], now, { main: 'answered' })
    expect(next.attention).toEqual([])
  })

  it('excludes completed tasks and deduplicates repeated triage items by newest timestamp', () => {
    const agenda = buildReviewAgenda(
      {
        ...snapshot,
        tasks: [
          {
            eventId: 'running',
            title: 'dependent',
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
    expect(agenda.attention.map((e) => e.key)).toEqual(['question', 'one', 'two'])
    expect(agenda.attention[0].impact).toEqual(1)
  })

  it('shows waiting task names when the task group is collapsed', async () => {
    const { GanttTimeline } = await vi.importActual<{
      GanttTimeline: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/GanttTimeline')
    const rows = [{ rowId: 'row', tagId: 'a', plannedBlocks: [], status: 'questioning' }] as unknown as GanttRow[]
    const agenda = buildReviewAgenda({ ...snapshot, tags }, [
      { ...item('question', 'questioning', 'a'), rowId: 'row', taskTitle: '确认旧名保留范围' }
    ], now, {})
    const index = indexAttention(agenda.attention, rows)
    const html = renderToStaticMarkup(createElement(GanttTimeline, {
      groups: [{ groupKey: 'task:a', groupKind: 'tag', hasHeader: true, rows }],
      collapsedProjects: new Set(['task:a']), listCollapsed: false, columns: [], totalWidthPx: 800,
      viewportWidth: 720, scrollLeft: 0, rangeStart: now, rangeEnd: time(120), nowMs: now,
      workbench: { agenda, index, byRow: index.byRow }
    }))
    expect(html).toContain('确认旧名保留范围')
    expect(html).toContain(t('待答复'))
    expect(html).toContain(t('需要我'))
  })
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
