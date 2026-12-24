import { describe, expect, it, vi } from 'vitest'
import type { GanttRow, SessionRuntimeState } from '../src/shared/types'
import { buildMainChatNotification, ReplyNotifier } from '../src/main/services/notification-service'

function makeState(overrides: Partial<SessionRuntimeState>): SessionRuntimeState {
  return {
    tool: 'codex',
    sessionId: 'sess-1',
    title: '开发甘特图看板',
    status: 'answered',
    startedAt: 1000,
    endedAt: 2000,
    lastMessageTs: 2000,
    turns: [
      {
        turnIndex: 0,
        userSentAt: 1000,
        assistantReplyAt: 2000,
        blueEndAt: 3000,
        userPreview: '帮我加通知',
        assistantPreview: '已经实现完成',
        userText: '帮我加通知',
        assistantText: '已经实现完成',
        isQuestioningBack: false
      }
    ],
    ...overrides
  }
}

function makeRow(overrides: Partial<GanttRow>): GanttRow {
  return {
    rowId: 'proj::task::codex::sess-1',
    taskKey: 'proj::task',
    projectName: '甘特图',
    taskTitle: '增加通知功能',
    plannedBlocks: [],
    tool: 'codex',
    sessionId: 'sess-1',
    sessionTitle: '增加通知功能',
    bindingSource: 'auto',
    status: 'answering',
    startedAt: 1000,
    endedAt: null,
    turns: [],
    ...overrides
  }
}

describe('ReplyNotifier', () => {
  it('notifies when transitioning from answering to answered, questioning, cancelled, or error', () => {
    const send = vi.fn()
    const notifier = new ReplyNotifier({ isEnabled: () => true, sendNotification: send })

    notifier.seedFromRows([makeRow({ status: 'answering' })])
    expect(send).not.toHaveBeenCalled()

    const fired = notifier.handleSessionUpdate(makeState({ status: 'answered', lastMessageTs: 2000 }))
    expect(fired).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].title).toContain('[甘特图] 增加通知功能')
    expect(send.mock.calls[0][0].title).toContain('已回答')
    expect(send.mock.calls[0][0].body).toContain('已经实现完成')

    // Duplicate poll with same lastMessageTs does not re-notify
    expect(
      notifier.handleSessionUpdate(makeState({ status: 'answered', lastMessageTs: 2000 }))
    ).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)

    // New turn starts answering -> finishes in questioning
    notifier.handleSessionUpdate(makeState({ status: 'answering', lastMessageTs: 3000 }))
    notifier.handleSessionUpdate(makeState({ status: 'questioning', lastMessageTs: 4000 }))
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][0].title).toContain('正在反问')

    // New turn starts answering -> cancelled
    notifier.handleSessionUpdate(makeState({ status: 'answering', lastMessageTs: 5000 }))
    notifier.handleSessionUpdate(makeState({ status: 'cancelled', lastMessageTs: 6000 }))
    expect(send).toHaveBeenCalledTimes(3)
    expect(send.mock.calls[2][0].title).toContain('已取消')
  })

  it('masks access tokens before clipping a notification preview', () => {
    const send = vi.fn()
    const notifier = new ReplyNotifier({ isEnabled: () => true, sendNotification: send })
    notifier.seedFromRows([makeRow({ status: 'answering' })])
    const state = makeState({})
    const turn = state.turns[0]
    turn.assistantText = 'x'.repeat(70) + ' glpat-' + 'A'.repeat(30)
    turn.assistantPreview = turn.assistantText.slice(0, 88)
    notifier.handleSessionUpdate(state)
    expect(send.mock.calls[0][0].body).not.toContain('glpat-')
    expect(send.mock.calls[0][0].body).toContain('[已隐藏密钥]')
  })

  it('does not notify for already-answered sessions seeded at startup or when disabled', () => {
    const send = vi.fn()
    let enabled = true
    const notifier = new ReplyNotifier({ isEnabled: () => enabled, sendNotification: send })

    notifier.seedFromRows([makeRow({ status: 'answered' })])
    expect(
      notifier.handleSessionUpdate(makeState({ status: 'answered', lastMessageTs: 2000 }))
    ).toBe(false)
    expect(send).not.toHaveBeenCalled()

    enabled = false
    notifier.handleSessionUpdate(makeState({ status: 'answering', lastMessageTs: 3000 }))
    expect(
      notifier.handleSessionUpdate(makeState({ status: 'answered', lastMessageTs: 4000 }))
    ).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('notifies fast follow-up turns via markAnswering and suppresses stale replay if cancelled before disk write', () => {
    const send = vi.fn()
    const notifier = new ReplyNotifier({ isEnabled: () => true, sendNotification: send })

    // Startup seed records the already-completed turn's lastMessageTs without notifying
    notifier.seedFromRows([makeRow({ status: 'answered', lastMessageTs: 2000 })])
    expect(send).not.toHaveBeenCalled()

    // In-app follow-up starts -> markAnswering records active turn
    notifier.markAnswering('codex', 'sess-1')
    expect(notifier.isTrackingAnswering('codex', 'sess-1')).toBe(true)

    // If cancelled before disk writes anything new, the stale lastMessageTs (2000) must not re-notify
    expect(
      notifier.handleSessionUpdate(makeState({ status: 'answered', lastMessageTs: 2000 }))
    ).toBe(false)
    expect(send).not.toHaveBeenCalled()

    // Real fast follow-up completes directly into questioning without watcher ever seeing disk `answering`
    notifier.markAnswering('codex', 'sess-1')
    expect(
      notifier.handleSessionUpdate(makeState({ status: 'questioning', lastMessageTs: 5000 }))
    ).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].title).toContain('正在反问')
    expect(notifier.isTrackingAnswering('codex', 'sess-1')).toBe(false)
  })

  it('builds localized and secret-redacted Main Chat notifications for answered and questioning replies', () => {
    const answered = buildMainChatNotification({
      content: '已完成排查，密钥 glpat-' + 'Z'.repeat(28) + ' 已移除。',
      isQuestioning: false
    })
    expect(answered.title).toContain('主会话')
    expect(answered.title).toContain('已回答')
    expect(answered.body).not.toContain('glpat-')
    expect(answered.body).toContain('[已隐藏密钥]')

    const questioning = buildMainChatNotification({
      content: '请选择方案 A 还是方案 B？',
      isQuestioning: true
    })
    expect(questioning.title).toContain('主会话')
    expect(questioning.title).toContain('正在反问')
    expect(questioning.body).toContain('请选择方案 A 还是方案 B？')
  })
})
