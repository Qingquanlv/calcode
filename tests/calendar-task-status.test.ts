import { afterEach, describe, expect, it } from 'vitest'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import {
  calendarTaskStatusLabel,
  resolveCalendarTaskStatus,
  resolveUnifiedTaskStatus
} from '../src/renderer/src/utils/calendar-task-status'
import type { CalendarEventAutomation, GanttRow } from '../src/shared/types'

afterEach(() => initializeLanguage('system', 'zh-CN'))

function makeAuto(
  eventId: string,
  overrides: Partial<CalendarEventAutomation> = {}
): CalendarEventAutomation {
  return {
    eventId,
    projectId: 'proj-1',
    projectName: 'calcode',
    projectPath: '/workspace/calcode',
    agentTool: 'codex',
    agentModel: null,
    agentEffort: null,
    autoCreateSession: true,
    createWorktree: false,
    baseBranch: null,
    status: 'pending',
    runState: null,
    updatedAt: 1_700_000_000_000,
    ...overrides
  }
}

function makeRow(eventId: string, overrides: Partial<GanttRow> = {}): GanttRow {
  return {
    rowId: `tk-${eventId}::codex::sess-1`,
    taskKey: `tk-${eventId}`,
    projectName: 'calcode',
    taskTitle: 'Unified status task',
    tool: 'codex',
    sessionId: 'sess-1',
    sessionTitle: 'Session 1',
    bindingSource: 'manual',
    status: 'answered',
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_060_000,
    plannedBlocks: [
      { eventId, startAt: 1_700_000_000_000, endAt: 1_700_003_600_000, calendarName: 'Work' }
    ],
    turns: [],
    ...overrides
  }
}

describe('unified task status state machine (shared by Gantt and Calendar)', () => {
  it('resolves pre-session dispatch, session lifecycle, and terminal states identically without loaded rows', () => {
    setLanguagePreference('zh-CN')
    const manualDone = new Set(['manual-done'])

    // Unlinked manual events
    expect(resolveCalendarTaskStatus('manual-open', undefined, manualDone)).toMatchObject({
      kind: 'unlinked',
      label: '未关联',
      isTerminal: false
    })
    expect(resolveCalendarTaskStatus('manual-done', undefined, manualDone)).toMatchObject({
      kind: 'completed',
      label: '已完成',
      isCompleted: true,
      isTerminal: true
    })

    // Pre-session auto-start dispatch states (identical to Gantt dispatch states)
    expect(resolveCalendarTaskStatus('a-pending', makeAuto('a-pending', { status: 'pending' }), manualDone)).toMatchObject({
      kind: 'pending_start',
      label: '待启动'
    })
    expect(
      resolveCalendarTaskStatus(
        'a-queued',
        { ...makeAuto('a-queued', { status: 'queued', runState: 'queued' }), queueReason: 'Concurrency limit' },
        manualDone
      )
    ).toMatchObject({
      kind: 'queued',
      label: '排队中'
    })
    expect(resolveCalendarTaskStatus('a-missed', makeAuto('a-missed', { status: 'missed' }), manualDone)).toMatchObject({
      kind: 'missed',
      label: '已错过'
    })
    expect(resolveCalendarTaskStatus('a-prep', makeAuto('a-prep', { status: 'preparing' }), manualDone)).toMatchObject({
      kind: 'preparing',
      label: '准备工作目录',
      isRunning: true
    })
    expect(resolveCalendarTaskStatus('a-launch', makeAuto('a-launch', { status: 'running' }), manualDone)).toMatchObject({
      kind: 'launching',
      label: '启动中',
      isRunning: true
    })
    expect(resolveCalendarTaskStatus('a-interrupted', makeAuto('a-interrupted', { status: 'interrupted' }), manualDone)).toMatchObject({
      kind: 'interrupted',
      label: '启动中断'
    })
    expect(resolveCalendarTaskStatus('a-fail-launch', makeAuto('a-fail-launch', { status: 'failed', runState: 'failed' }), manualDone)).toMatchObject({
      kind: 'launch_failed',
      label: '启动失败'
    })

    // Post-session fallback states (off-window calendar events)
    expect(resolveCalendarTaskStatus('a-run', makeAuto('a-run', { status: 'created', createdSessionId: 's1', runState: 'running' }), manualDone)).toMatchObject({
      kind: 'answering',
      label: '回答中',
      isRunning: true
    })
    expect(resolveCalendarTaskStatus('a-ready', makeAuto('a-ready', { status: 'created', createdSessionId: 's1', runState: 'ready' }), manualDone)).toMatchObject({
      kind: 'ready_review',
      label: '待验收',
      readyReview: true
    })
    expect(resolveCalendarTaskStatus('a-wait', makeAuto('a-wait', { status: 'created', createdSessionId: 's1', runState: 'waiting_human' }), manualDone)).toMatchObject({
      kind: 'questioning',
      label: '反问中',
      isQuestioning: true
    })
    expect(resolveCalendarTaskStatus('a-blocked', makeAuto('a-blocked', { status: 'created', createdSessionId: 's1', runState: 'blocked' }), manualDone)).toMatchObject({
      kind: 'error',
      label: '已报错'
    })
    expect(resolveCalendarTaskStatus('a-stopping', makeAuto('a-stopping', { status: 'created', createdSessionId: 's1', runState: 'stopping' }), manualDone)).toMatchObject({
      kind: 'stopping',
      label: '停止中',
      isRunning: true
    })

    // Completed & cancelled / dropped terminal states
    expect(resolveCalendarTaskStatus('a-done', makeAuto('a-done', { status: 'created', runState: 'completed' }), manualDone)).toMatchObject({
      kind: 'completed',
      label: '已完成',
      isCompleted: true,
      isTerminal: true
    })
    expect(resolveCalendarTaskStatus('a-cancel', makeAuto('a-cancel', { status: 'created', runState: 'cancelled' }), manualDone)).toMatchObject({
      kind: 'cancelled',
      label: '已取消',
      isCancelled: true,
      isTerminal: true
    })
    expect(resolveCalendarTaskStatus('a-drop', makeAuto('a-drop', { status: 'pending', runState: 'dropped' }), manualDone)).toMatchObject({
      kind: 'cancelled',
      label: '已放弃',
      isCancelled: true,
      isTerminal: true
    })
  })

  it('keeps Gantt and Calendar identical even when stale automation.runState disagrees with live session rows', () => {
    setLanguagePreference('zh-CN')

    // Case 1: Live row is answered (not ready_review), stale automation had failed -> both show 已回答
    const answeredRow = makeRow('ev-answered', { status: 'answered' })
    const staleFailedAuto = makeAuto('ev-answered', {
      status: 'created',
      createdSessionId: 'sess-1',
      runState: 'failed'
    })
    const ganttAnswered = resolveUnifiedTaskStatus({
      eventId: 'ev-answered',
      rows: [answeredRow],
      automation: staleFailedAuto,
      triageCategory: null
    })
    const calAnswered = resolveCalendarTaskStatus(
      'ev-answered',
      staleFailedAuto,
      undefined,
      'answered',
      [answeredRow],
      null
    )
    expect(ganttAnswered).toEqual(calAnswered)
    expect(calAnswered.kind).toBe('answered')
    expect(calendarTaskStatusLabel(calAnswered)).toBe('已回答')

    // Case 2: Live row is answered + triage ready_review -> both show 待验收
    const ganttReview = resolveUnifiedTaskStatus({
      eventId: 'ev-review',
      rows: [makeRow('ev-review', { status: 'answered' })],
      automation: makeAuto('ev-review', { status: 'created', createdSessionId: 'sess-1', runState: 'ready' }),
      triageCategory: 'ready_review'
    })
    const calReview = resolveCalendarTaskStatus(
      'ev-review',
      makeAuto('ev-review', { status: 'created', createdSessionId: 'sess-1', runState: 'ready' }),
      undefined,
      'answered',
      [makeRow('ev-review', { status: 'answered' })],
      'ready_review'
    )
    expect(ganttReview).toEqual(calReview)
    expect(calReview.kind).toBe('ready_review')
    expect(calReview.label).toBe('待验收')

    // Case 3: Live row resumed answering while stale automation.runState is still ready -> both show 回答中
    const answeringRow = makeRow('ev-answering', { status: 'answering' })
    const staleReadyAuto = makeAuto('ev-answering', {
      status: 'created',
      createdSessionId: 'sess-1',
      runState: 'ready'
    })
    const ganttAnswering = resolveUnifiedTaskStatus({
      eventId: 'ev-answering',
      rows: [answeringRow],
      automation: staleReadyAuto,
      triageCategory: 'ready_review'
    })
    const calAnswering = resolveCalendarTaskStatus(
      'ev-answering',
      staleReadyAuto,
      undefined,
      'answering',
      [answeringRow],
      'ready_review'
    )
    expect(ganttAnswering).toEqual(calAnswering)
    expect(calAnswering.kind).toBe('answering')
    expect(calAnswering.label).toBe('回答中')
  })

  it('aggregates multi-session rows by highest-priority active status and marks completed only when all rows are terminal', () => {
    setLanguagePreference('zh-CN')
    const answering = makeRow('ev-multi', { rowId: 'r1', sessionId: 's1', status: 'answering' })
    const done = makeRow('ev-multi', { rowId: 'r2', sessionId: 's2', status: 'completed', completion: 'local' })
    expect(
      resolveUnifiedTaskStatus({ eventId: 'ev-multi', rows: [done, answering] }).kind
    ).toBe('answering')

    const doneA = makeRow('ev-multi', { rowId: 'r1', sessionId: 's1', status: 'completed', completion: 'local' })
    expect(
      resolveUnifiedTaskStatus({ eventId: 'ev-multi', rows: [doneA, done] }).kind
    ).toBe('completed')
  })
})
