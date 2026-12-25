import { describe, expect, it } from 'vitest'
import {
  analyzeSessionTurns,
  computeActiveMsInWindow,
  detectQuestioningBack,
  type RawMessageEvent
} from '../src/main/services/turn-analyzer'
import type { SessionTurn } from '../src/shared/types'

const MIN = 60_000
const HOUR = 60 * MIN

describe('turn-analyzer', () => {
  describe('analyzeSessionTurns', () => {
    it('extends Turn 1 blueEndAt to Turn 2 userSentAt when gap <= 60 min, and caps last turn at +30 min', () => {
      const t0 = Date.UTC(2026, 11, 17, 10, 0, 0)
      const turn1Reply = t0 + 2 * MIN
      const turn2User = turn1Reply + 20 * MIN
      const turn2Reply = turn2User + 3 * MIN
      const now = turn2Reply + 2 * HOUR

      const events: RawMessageEvent[] = [
        { kind: 'user', timestamp: t0, text: 'Refactor payment service' },
        { kind: 'thinking', timestamp: t0 + 10_000 },
        { kind: 'assistant', timestamp: turn1Reply, text: 'Done refactoring step 1.' },
        { kind: 'user', timestamp: turn2User, text: 'Now add unit tests' },
        { kind: 'assistant', timestamp: turn2Reply, text: 'Added unit tests and all pass.' }
      ]

      const result = analyzeSessionTurns(events, { now })

      expect(result.status).toBe('answered')
      expect(result.startedAt).toBe(t0)
      expect(result.endedAt).toBe(turn2Reply)
      expect(result.lastMessageTs).toBe(turn2Reply)
      expect(result.turns).toHaveLength(2)

      expect(result.turns[0].turnIndex).toBe(0)
      expect(result.turns[0].userSentAt).toBe(t0)
      expect(result.turns[0].assistantReplyAt).toBe(turn1Reply)
      expect(result.turns[0].blueEndAt).toBe(turn2User)

      expect(result.turns[1].turnIndex).toBe(1)
      expect(result.turns[1].userSentAt).toBe(turn2User)
      expect(result.turns[1].assistantReplyAt).toBe(turn2Reply)
      expect(result.turns[1].blueEndAt).toBe(turn2Reply + 30 * MIN)
    })

    it('caps Turn 1 blueEndAt at +30 min when gap to Turn 2 > 60 min', () => {
      const t0 = Date.UTC(2026, 11, 17, 9, 0, 0)
      const turn1Reply = t0 + 5 * MIN
      const turn2User = turn1Reply + 90 * MIN
      const turn2Reply = turn2User + 2 * MIN
      const now = turn2Reply + 10 * MIN

      const events: RawMessageEvent[] = [
        { kind: 'user', timestamp: t0, text: 'First question' },
        { kind: 'assistant', timestamp: turn1Reply, text: 'First answer.' },
        { kind: 'user', timestamp: turn2User, text: 'Follow-up after lunch' },
        { kind: 'assistant', timestamp: turn2Reply, text: 'Second answer.' }
      ]

      const result = analyzeSessionTurns(events, { now })

      expect(result.turns).toHaveLength(2)
      expect(result.turns[0].blueEndAt).toBe(turn1Reply + 30 * MIN)
      expect(result.turns[1].blueEndAt).toBe(now)
    })

    it('classifies trailing user, tool_call/thinking, or isRunningHint as answering with null assistantReplyAt', () => {
      const t0 = Date.UTC(2026, 11, 17, 11, 0, 0)
      const now = t0 + 2 * MIN

      const trailingUser = analyzeSessionTurns(
        [{ kind: 'user', timestamp: t0, text: 'Check logs' }],
        { now }
      )
      expect(trailingUser.status).toBe('answering')
      expect(trailingUser.turns[0].assistantReplyAt).toBeNull()
      expect(trailingUser.turns[0].blueEndAt).toBeNull()
      expect(trailingUser.endedAt).toBeNull()

      const trailingToolCall = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: t0, text: 'Run build' },
          { kind: 'assistant', timestamp: t0 + 10_000, text: 'Running build now.' },
          { kind: 'tool_call', timestamp: t0 + 20_000 }
        ],
        { now }
      )
      expect(trailingToolCall.status).toBe('answering')
      expect(trailingToolCall.turns[0].assistantReplyAt).toBeNull()
      expect(trailingToolCall.turns[0].blueEndAt).toBeNull()

      const trailingThinking = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: t0, text: 'Analyze bug' },
          { kind: 'thinking', timestamp: t0 + 30_000 }
        ],
        { now }
      )
      expect(trailingThinking.status).toBe('answering')
      expect(trailingThinking.turns[0].assistantReplyAt).toBeNull()

      const runningHint = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: t0, text: 'Analyze bug' },
          { kind: 'assistant', timestamp: t0 + 30_000, text: 'Intermediate message' }
        ],
        { now, isRunningHint: true }
      )
      expect(runningHint.status).toBe('answering')
      expect(runningHint.turns[0].assistantReplyAt).toBeNull()
      expect(runningHint.turns[0].blueEndAt).toBeNull()
    })

    it('keeps answered status even when fileMtimeMs is within 15s if closing assistant reply exists', () => {
      const t0 = Date.UTC(2026, 11, 17, 11, 0, 0)
      const replyTs = t0 + 30_000
      const now = replyTs + 5_000

      const withClosingReply = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: t0, text: 'Hello' },
          { kind: 'assistant', timestamp: replyTs, text: 'All done.' }
        ],
        { now, fileMtimeMs: replyTs + 1_000 }
      )
      expect(withClosingReply.status).toBe('answered')
      expect(withClosingReply.turns[0].assistantReplyAt).toBe(replyTs)

      const withoutClosingReply = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: t0, text: 'Hello' },
          { kind: 'tool_result', timestamp: replyTs }
        ],
        { now, fileMtimeMs: replyTs + 1_000 }
      )
      expect(withoutClosingReply.status).toBe('answering')
      expect(withoutClosingReply.turns[0].assistantReplyAt).toBeNull()
    })

    it('classifies trailing waiting_approval or questioning assistant reply as questioning, ignoring ? inside fenced code blocks', () => {
      const t0 = Date.UTC(2026, 11, 17, 12, 0, 0)
      const replyTs = t0 + MIN
      const now = replyTs + 5 * MIN

      const waitingApproval = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: t0, text: 'Deploy to staging' },
          { kind: 'tool_call', timestamp: t0 + 20_000 },
          { kind: 'waiting_approval', timestamp: replyTs, text: 'Approve command?' }
        ],
        { now }
      )
      expect(waitingApproval.status).toBe('questioning')
      expect(waitingApproval.turns[0].isQuestioningBack).toBe(true)

      const zhQuestion = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: t0, text: '设计缓存结构' },
          {
            kind: 'assistant',
            timestamp: replyTs,
            text: '我整理了方案 A 和方案 B。\n\n你更倾向哪种方案？'
          }
        ],
        { now }
      )
      expect(zhQuestion.status).toBe('questioning')
      expect(zhQuestion.turns[0].isQuestioningBack).toBe(true)

      const questionInCodeOnly = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: t0, text: 'Add ternary helper' },
          {
            kind: 'assistant',
            timestamp: replyTs,
            text: '已添加类型判断逻辑：\n\n```ts\nconst flag = ready ? "yes" : "no"\n```\n\n全部测试已通过。'
          }
        ],
        { now }
      )
      expect(questionInCodeOnly.status).toBe('answered')
      expect(questionInCodeOnly.turns[0].isQuestioningBack).toBe(false)

      const questionInUrlQueryOnly = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: t0, text: '排查页面打不开' },
          {
            kind: 'assistant',
            timestamp: replyTs,
            text: '正在右侧浏览器里排查 http://localhost:5180/?session=ses_example 打不开的具体原因，稍等结果。'
          }
        ],
        { now }
      )
      expect(questionInUrlQueryOnly.status).toBe('answered')
      expect(questionInUrlQueryOnly.turns[0].isQuestioningBack).toBe(false)
    })

    it('handles empty events array cleanly', () => {
      const result = analyzeSessionTurns([], { now: Date.UTC(2026, 11, 17, 12, 0, 0) })
      expect(result).toEqual({
        turns: [],
        status: 'answered',
        startedAt: null,
        endedAt: null,
        lastMessageTs: 0
      })
    })

    it('resolves assistantReplyAt for non-last turns even if a trailing tool event follows assistant text', () => {
      const t0 = Date.UTC(2026, 11, 18, 10, 0, 0)
      const result = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: t0, text: 'First question' },
          { kind: 'assistant', timestamp: t0 + 1 * MIN, text: 'First answer' },
          { kind: 'tool_result', timestamp: t0 + 2 * MIN },
          { kind: 'user', timestamp: t0 + 10 * MIN, text: 'Second question' },
          { kind: 'assistant', timestamp: t0 + 11 * MIN, text: 'Second answer' }
        ],
        { now: t0 + 60 * MIN }
      )

      expect(result.status).toBe('answered')
      expect(result.turns).toHaveLength(2)
      expect(result.turns[0].assistantReplyAt).toBe(t0 + 1 * MIN)
      expect(result.turns[1].assistantReplyAt).toBe(t0 + 11 * MIN)
    })
  })

  describe('detectQuestioningBack', () => {
    it('ignores question marks inside fenced and inline code, and detects Chinese/English prompt patterns in last 2 paragraphs', () => {
      expect(detectQuestioningBack('Updated `foo?.bar` and `a ? b : c`.')).toBe(false)
      expect(detectQuestioningBack('你更倾向哪种方案？')).toBe(true)
      expect(detectQuestioningBack('请确认是否继续执行迁移。')).toBe(true)
      expect(detectQuestioningBack('Would you like me to proceed with option B.')).toBe(true)
      expect(detectQuestioningBack('Wait?\n\nParagraph 1\n\nParagraph 2\n\nAll done.')).toBe(false)
    })

    it('treats polite optional next-step offers at the end of completed reports as answered, not questioning', () => {
      expect(
        detectQuestioningBack(
          'PR #38 改动了 22 个文件，审查结论已完成。\n\n当前分支工作区干净，需要我立即执行 `git merge --ff-only origin/main` 并增量复核吗？'
        )
      ).toBe(false)
      expect(
        detectQuestioningBack(
          '本次共发现 3 个 P1 和 2 个 P2 问题，清单如下。\n\n是否需要在当前 `review/eval-retro` 分支上直接开始修复这些 P1 问题并补齐回归测试？'
        )
      ).toBe(false)
      expect(
        detectQuestioningBack(
          '已完成 Obligation 全链路审查。\n\n如果你希望，我可以直接基于这份清单出实施计划，或者先落地 P0 和 P1。'
        )
      ).toBe(false)
      // Genuine blocking choice / info request still triggers questioning
      expect(
        detectQuestioningBack('已完成初步评估。\n\n你更倾向方案 A 还是方案 B？请确认后我再动手。')
      ).toBe(true)
    })

    it('detects trailing human-confirmation decision sections even when followed by a closing verification note', () => {
      const reportWithConfirmationAndClosingNote = [
        '### 一、已完成改动',
        '',
        '已完成本地 Traefik 配置与校验脚本编写，所有单测已通过。',
        '',
        '### 四、需人工确认的关键决策（线上切换与实机验收前置）',
        '',
        '当前处于本地离线隔离 Worktree，无法访问公网 DNS 或目标生产服务器；请确认以下 5 项后再进行线上部署与实机验收：',
        '',
        '1. 域名用途是否冲突：`example.com` 是否专用于当前应用？',
        '2. DNS 托管商与 API 凭据：权威 DNS 托管商是哪家？是否具备 TXT 记录权限？',
        '3. DNS A 记录与端口：是否已放行 TCP 80 / 443？',
        '4. ACME 邮箱与 Staging 演练：请确认 ACME_EMAIL 及演练顺序。',
        '5. 生产密钥：请替换默认密钥并更新 OIDC 回调地址。',
        '',
        '上线后可在服务器或本机执行 `./scripts/verify-https.sh --domain example.com` 自动完成主域、Studio、Preview 三类 HTTPS 及 Cookie 属性实机验收并记录结果。'
      ].join('\n')
      expect(detectQuestioningBack(reportWithConfirmationAndClosingNote)).toBe(true)

      // Earlier confirmation heading superseded by a later completed conclusion section stays answered
      const supersededByConclusion = [
        '### 二、待人工确认项',
        '',
        '请确认是否继续。',
        '',
        '### 三、最终结论',
        '',
        '以上问题均已确认并落地，全部测试已通过，任务已完成。'
      ].join('\n')
      expect(detectQuestioningBack(supersededByConclusion)).toBe(false)
    })
  })

  describe('computeActiveMsInWindow', () => {
    it('clamps a cross-midnight turn [23:50 -> 00:15] to exactly 15 min on the next day window', () => {
      const day1Start = Date.UTC(2026, 11, 17, 23, 50, 0)
      const day2End = Date.UTC(2026, 11, 18, 0, 15, 0)
      const nextDayWindowStart = Date.UTC(2026, 11, 18, 0, 0, 0)
      const nextDayWindowEnd = Date.UTC(2026, 11, 18, 23, 59, 0)

      const turns: SessionTurn[] = [
        {
          turnIndex: 0,
          userSentAt: day1Start,
          assistantReplyAt: day2End,
          blueEndAt: day2End + 30 * MIN,
          userPreview: 'Start late',
          assistantPreview: 'Finished after midnight',
          userText: 'Start late',
          assistantText: 'Finished after midnight',
          isQuestioningBack: false
        }
      ]

      const activeMs = computeActiveMsInWindow(
        turns,
        nextDayWindowStart,
        nextDayWindowEnd,
        day2End + 60 * MIN
      )

      expect(activeMs).toBe(15 * MIN)
    })

    it('uses now as the end timestamp for an in-progress turn with null assistantReplyAt', () => {
      const windowStart = Date.UTC(2026, 11, 18, 0, 0, 0)
      const windowEnd = Date.UTC(2026, 11, 18, 23, 59, 59)
      const userSentAt = Date.UTC(2026, 11, 18, 9, 0, 0)
      const now = Date.UTC(2026, 11, 18, 9, 12, 0)

      const turns: SessionTurn[] = [
        {
          turnIndex: 0,
          userSentAt,
          assistantReplyAt: null,
          blueEndAt: null,
          userPreview: 'Working',
          assistantPreview: '',
          userText: 'Working',
          assistantText: '',
          isQuestioningBack: false
        }
      ]

      expect(computeActiveMsInWindow(turns, windowStart, windowEnd, now)).toBe(12 * MIN)
    })

    it('bounds an interrupted non-last turn to next turn userSentAt instead of inflating to now', () => {
      const day1User0 = Date.UTC(2026, 11, 17, 10, 0, 0)
      const day1Tool0 = day1User0 + 3 * MIN
      const day1User1 = day1User0 + 10 * MIN
      const day1Reply1 = day1User1 + 5 * MIN
      const day2WindowStart = Date.UTC(2026, 11, 18, 0, 0, 0)
      const day2WindowEnd = Date.UTC(2026, 11, 18, 23, 59, 59)
      const now = Date.UTC(2026, 11, 18, 12, 0, 0)

      const analyzed = analyzeSessionTurns(
        [
          { kind: 'user', timestamp: day1User0, text: 'First attempt' },
          { kind: 'tool_call', timestamp: day1Tool0 },
          { kind: 'user', timestamp: day1User1, text: 'Interrupt and redo' },
          { kind: 'assistant', timestamp: day1Reply1, text: 'Completed redo.' }
        ],
        { now }
      )

      expect(analyzed.turns[0].assistantReplyAt).toBeNull()
      expect(analyzed.turns[1].assistantReplyAt).toBe(day1Reply1)

      const day1WindowStart = Date.UTC(2026, 11, 17, 0, 0, 0)
      const day1WindowEnd = Date.UTC(2026, 11, 17, 23, 59, 59)

      expect(computeActiveMsInWindow(analyzed.turns, day1WindowStart, day1WindowEnd, now)).toBe(
        15 * MIN
      )
      expect(computeActiveMsInWindow(analyzed.turns, day2WindowStart, day2WindowEnd, now)).toBe(0)
    })
  })
})
