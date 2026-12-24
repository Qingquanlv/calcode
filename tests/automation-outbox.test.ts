import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import {
  AutomationOutboxService,
  buildOutboxId,
  formatOutboxMarker
} from '../src/main/services/automation-outbox-service'
import { executeCalCodeTool, type ToolExecutionContext } from '../src/main/services/calcode-tools'
import { postGithubOutboxComment, type GhExecFn } from '../src/main/services/github-trigger-source'
import { postGitlabOutboxComment } from '../src/main/services/gitlab-trigger-source'
import { SettingsStore } from '../src/main/services/settings-store'
import { TaskDeliveryVerifier } from '../src/main/services/task-delivery-verifier'
import { WorkTaskService } from '../src/main/services/work-task-service'

describe('AutomationOutboxService: trustMode gating, strict ordering, idempotency & draft workflow', () => {
  it('backfills legacy ticket keys without changing markers, review state or FIFO order', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'calcode-outbox-'))
    const path = join(dir, 'legacy.sqlite')
    try {
      const legacy = new DatabaseSync(path)
      legacy.exec(`
        CREATE TABLE automation_outbox (
          id TEXT PRIMARY KEY, work_task_id TEXT, calendar_event_id TEXT, trigger_event_id TEXT,
          provider TEXT, host TEXT, repo TEXT, target_kind TEXT, target_number INTEGER,
          target_comment_id TEXT, purpose TEXT, body TEXT, status TEXT, attempts INTEGER,
          next_retry_at INTEGER, last_error TEXT, sent_url TEXT, created_at INTEGER, updated_at INTEGER
        );
        INSERT INTO automation_outbox
          (id, provider, host, repo, target_kind, target_number, purpose, body, status, attempts, created_at, updated_at)
        VALUES
          ('draft', 'gitlab', NULL, 'Org/App', 'issue_comment', 11, 'result', 'Review', 'draft', 0, 1, 1),
          ('local', 'gitlab', 'gitlab.com', 'org/app', 'issue_comment', 11, 'result', 'Later', 'pending', 0, 1, 1),
          ('other', 'gitlab', 'HTTPS://Lab.Test/', 'org/app', 'issue_comment', 11, 'result', 'Review', 'pending', 1, 1, 1),
          ('bad', 'gitlab', 'bad/host', 'org/app', 'issue_comment', 11, 'result', 'Check', 'pending', 0, 1, 1),
          ('old', 'github', NULL, 'Org/App', 'issue_comment', 11, 'result', 'Sent', 'sent', 1, 1, 1);
      `)
      legacy.close()
      const db = new AppCacheDb(path)
      const postGitlabComment = vi.fn(async () => ({ ok: true }))
      const outbox = new AutomationOutboxService({ cache: db, postGitlabComment })
      try {
        expect(db.getOutboxItem('draft')).toMatchObject({
          ticketKey: 'gitlab:gitlab.com/org/app#11', host: 'gitlab.com', status: 'draft', body: 'Review'
        })
        expect(db.getOutboxItem('old')).toMatchObject({ ticketKey: 'org/app#11', status: 'sent' })
        expect(await outbox.flushDue()).toMatchObject({ sent: 1, skippedOrder: 1 })
        expect(postGitlabComment).toHaveBeenCalledWith(expect.objectContaining({
          host: 'lab.test', marker: formatOutboxMarker('other')
        }))
        expect(db.getOutboxItem('other')).toMatchObject({ status: 'sent', attempts: 2 })
        expect(db.getOutboxItem('local')).toMatchObject({ status: 'pending', attempts: 0 })
        expect(await outbox.approveAndSend('bad')).toMatchObject({
          ok: false, errorCode: 'POLICY_BLOCKED', item: { status: 'draft', attempts: 0, host: 'bad/host' }
        })
      } finally {
        outbox.stop()
        db.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('scopes a reused automation reply ID to the target ticket without losing idempotency', () => {
    const db = new AppCacheDb(':memory:')
    const outbox = new AutomationOutboxService({ cache: db })
    const draft = (host: string, targetKind: 'issue_comment' | 'pr_comment' = 'issue_comment') =>
      outbox.enqueueReply({
        binding: db.upsertGithubBinding({
          provider: 'gitlab', host, repo: 'Team/App', trustMode: 'auto', replyMode: 'draft'
        }),
        id: 'result:shared-event',
        targetKind,
        targetNumber: 11,
        purpose: 'result',
        body: 'Done'
      })!
    try {
      const first = draft('lab.example.test')
      const second = draft('lab.example.test:8443')
      const mr = draft('lab.example.test:8443', 'pr_comment')
      expect(second.ticketKey).toBe('gitlab:lab.example.test:8443/team/app#11')
      expect(mr.ticketKey).toBe('gitlab:lab.example.test:8443/team/app!11')
      expect(new Set([first.id, second.id, mr.id]).size).toBe(3)
      expect(draft('https://LAB.example.test:8443/')).toEqual(second)
      expect(db.listOutboxItems()).toHaveLength(3)
    } finally {
      outbox.stop()
      db.close()
    }
  })

  it('sends identical GitLab replies independently across instances while preserving each ticket’s FIFO', async () => {
    const db = new AppCacheDb(':memory:')
    const posted: string[] = []
    const outbox = new AutomationOutboxService({
      cache: db,
      now: () => 1_766_400_000_000,
      postGitlabComment: async ({ host, targetNumber }) => {
        posted.push(`${host}#${targetNumber}`)
        return { ok: true }
      }
    })
    const draft = (host: string, id: string, targetNumber = 11) => outbox.enqueueReply({
      binding: db.upsertGithubBinding({
        provider: 'gitlab', host, repo: 'test/simulation', trustMode: 'auto', replyMode: 'draft'
      }),
      id,
      targetKind: 'issue_comment',
      targetNumber,
      purpose: 'result',
      body: 'Ready for review'
    })!
    try {
      const first = draft('one.example.test', 'first')
      const second = draft('two.example.test', 'second')
      expect(await outbox.approveAndSend(second.id)).toMatchObject({
        ok: true, item: { status: 'sent', attempts: 1 }
      })
      expect(first.ticketKey).toBe('gitlab:one.example.test/test/simulation#11')
      expect(second.ticketKey).toBe('gitlab:two.example.test/test/simulation#11')
      expect(db.getOutboxItem(first.id)).toEqual(first)

      const later = draft('https://ONE.example.test/', 'later')
      expect(later.ticketKey).toBe(first.ticketKey)
      expect((await outbox.approveAndSend(later.id)).item).toMatchObject({ status: 'pending', attempts: 0 })
      expect((await outbox.approveAndSend(draft('one.example.test', 'other', 12).id)).ok).toBe(true)
      expect(posted).toEqual(['two.example.test#11', 'one.example.test#12'])
      expect((await outbox.approveAndSend(first.id)).ok).toBe(true)
      expect(db.getOutboxItem(later.id)?.status).toBe('sent')
      expect(posted).toEqual(['two.example.test#11', 'one.example.test#12', 'one.example.test#11', 'one.example.test#11'])
    } finally {
      outbox.stop()
      db.close()
    }
  })

  it('can approve another instance while a send is in flight without posting either reply twice', async () => {
    const db = new AppCacheDb(':memory:')
    let release!: () => void
    const waiting = new Promise<void>((resolve) => { release = resolve })
    const posted: string[] = []
    const outbox = new AutomationOutboxService({
      cache: db,
      now: () => 1000,
      postGitlabComment: async ({ host }) => {
        posted.push(host!)
        if (host === 'one.example.test') await waiting
        return { ok: true }
      }
    })
    const draft = (host: string) => outbox.enqueueManualReply({
      provider: 'gitlab', host, repo: 'test/simulation', targetKind: 'issue_comment',
      targetNumber: 11, body: 'Ready', asDraft: true
    })
    const first = draft('one.example.test')
    const second = draft('two.example.test')
    const sending = outbox.approveAndSend(first.id)
    try {
      expect(await outbox.approveAndSend(second.id)).toMatchObject({
        ok: true, item: { status: 'sent', attempts: 1 }
      })
      await outbox.flushDue()
      expect(posted).toEqual(['one.example.test', 'two.example.test'])
    } finally {
      release()
      await sending
      outbox.stop()
      db.close()
    }
  })

  it('rechecks the next instance’s policy after an awaited send', async () => {
    const db = new AppCacheDb(':memory:')
    const bind = (host: string) => db.upsertGithubBinding({
      provider: 'gitlab', host, repo: 'org/app', trustMode: 'auto', replyMode: 'auto'
    })
    const first = bind('one.example.test')
    const second = bind('two.example.test')
    const outbox = new AutomationOutboxService({
      cache: db,
      postGitlabComment: async () => {
        db.upsertGithubBinding({ ...second, trustMode: 'observe' })
        return { ok: true }
      }
    })
    try {
      for (const binding of [first, second]) {
        outbox.enqueueReply({
          binding, id: binding.id, targetKind: 'issue_comment', targetNumber: 11, purpose: 'result', body: 'Ready'
        })
      }
      expect(await outbox.flushDue()).toMatchObject({ sent: 1 })
      expect(db.getOutboxItem(second.id)).toMatchObject({ status: 'draft', attempts: 0 })
    } finally {
      outbox.stop()
      db.close()
    }
  })

  it('keeps an approved reply visible and withdrawable while an earlier draft blocks the same ticket', async () => {
    const db = new AppCacheDb(':memory:')
    const binding = db.upsertGithubBinding({ repo: 'org/repo', trustMode: 'auto', replyMode: 'draft' })
    const postGithubComment = vi.fn(async () => ({ ok: true }))
    const outbox = new AutomationOutboxService({ cache: db, postGithubComment, now: () => 1000 })
    const draft = (body: string) => outbox.enqueueReply({
      binding, id: body, targetKind: 'issue_comment', targetNumber: 27, purpose: 'result', body
    })!
    try {
      const first = draft('first')
      const later = draft('later')
      expect(await outbox.approveAndSend(later.id, 'Edited reply')).toMatchObject({
        ok: false, errorCode: 'ORDER_BLOCKED', item: { id: later.id, status: 'pending', attempts: 0 }
      })
      expect(postGithubComment).not.toHaveBeenCalled()
      expect(db.listOutboxReviewItems()).toMatchObject([
        { id: first.id, status: 'draft', blockedPendingCount: 1 },
        { id: later.id, status: 'pending', body: 'Edited reply', blockedByDraftId: first.id }
      ])

      expect(outbox.withdraw(later.id)).toMatchObject({ ok: true, item: { status: 'withdrawn' } })
      expect(db.listOutboxReviewItems()).toEqual([first])
      expect((await outbox.approveAndSend(first.id)).item?.status).toBe('sent')
      expect(postGithubComment).toHaveBeenCalledTimes(1)
      expect(postGithubComment).toHaveBeenCalledWith(expect.objectContaining({ body: first.body }))
      expect(db.getOutboxItem(later.id)).toMatchObject({ status: 'withdrawn', attempts: 0 })
    } finally {
      outbox.stop()
      db.close()
    }
  })

  it.each([49, 50, 101])('sends another ticket past %i blocked replies in order', async (count) => {
    const db = new AppCacheDb(':memory:')
    const binding = db.upsertGithubBinding({
      repo: 'org/repo',
      trustMode: 'auto',
      replyMode: 'draft'
    })
    const posted: string[] = []
    const outbox = new AutomationOutboxService({
      cache: db,
      now: () => 1_766_400_000_000,
      postGithubComment: async ({ body }) => {
        posted.push(body)
        return { ok: true }
      }
    })
    const draft = (targetNumber: number, body: string) =>
      outbox.enqueueReply({
        binding,
        id: body,
        targetKind: 'issue_comment',
        targetNumber,
        purpose: 'result',
        body
      })!.id
    try {
      const first = draft(1, 'first')
      const replies = Array.from({ length: count }, (_, index) => `reply-${index}`)
      for (const body of replies) {
        expect((await outbox.approveAndSend(draft(1, body))).item?.status).toBe('pending')
      }
      const other = await outbox.approveAndSend(draft(2, 'other'))
      for (let round = 0; round < 3; round++) {
        expect(await outbox.flushDue()).toMatchObject({ sent: 0, skippedOrder: count })
      }
      expect(posted).toEqual(['other'])
      expect(other.ok).toBe(true)

      expect(outbox.withdraw(first).ok).toBe(true)
      for (let offset = 0; offset < count; offset += 50) {
        expect((await outbox.flushDue()).sent).toBe(Math.min(50, count - offset))
      }
      expect((await outbox.flushDue()).sent).toBe(0)
      expect(posted).toEqual(['other', ...replies])
    } finally {
      outbox.stop()
      db.close()
    }
  })

  it('enforces zero external writes for observe/off repos and enforces strict per-ticket ordering + backoff/gone states', async () => {
    const db = new AppCacheDb(':memory:')
    let nowMs = 1_766_400_000_000

    const observeBinding = db.upsertGithubBinding({
      repo: 'org/observe-repo',
      trustMode: 'observe',
      replyMode: 'auto'
    })
    const autoBinding = db.upsertGithubBinding({
      repo: 'org/auto-repo',
      trustMode: 'auto',
      replyMode: 'auto'
    })

    let failFirstAck = true
    const postedIds: string[] = []
    const postGithubComment = vi.fn(async (input: { marker: string; body: string }) => {
      if (input.marker.includes('ack:ev-1') && failFirstAck) {
        failFirstAck = false
        return { ok: false, permanentGone: false, error: 'HTTP 502 Bad Gateway' }
      }
      if (input.marker.includes('locked-post')) {
        return { ok: false, permanentGone: true, error: 'HTTP 410 Gone (locked)' }
      }
      postedIds.push(input.marker)
      return { ok: true, url: 'https://github.com/org/auto-repo/issues/10#issuecomment-1' }
    })

    const outbox = new AutomationOutboxService({
      cache: db,
      postGithubComment,
      now: () => nowMs
    })

    // 1. observe repo NEVER enqueues anything externally
    expect(
      outbox.enqueueReply({
        binding: observeBinding,
        id: 'ack:obs-1',
        targetKind: 'issue_comment',
        targetNumber: 1,
        purpose: 'acknowledgement',
        body: 'Should never be sent'
      })
    ).toBeNull()
    expect(db.listOutboxItems()).toHaveLength(0)

    // 2. auto repo enqueues acknowledgement (t=0) then result (t+1s) on same ticket #10
    const ack = outbox.enqueueReply({
      binding: autoBinding,
      id: buildOutboxId('acknowledgement', ['ev-1']),
      targetKind: 'issue_comment',
      targetNumber: 10,
      purpose: 'acknowledgement',
      body: '已接单'
    })
    nowMs += 1_000
    const result = outbox.enqueueReply({
      binding: autoBinding,
      id: buildOutboxId('result', ['ev-1', 'pr-5']),
      targetKind: 'issue_comment',
      targetNumber: 10,
      purpose: 'result',
      body: 'PR #5 已创建'
    })
    expect(ack?.status).toBe('pending')
    expect(result?.status).toBe('pending')

    // First flush: ack hits transient 502 -> backs off 5s; result MUST be skipped to preserve strict order!
    const f1 = await outbox.flushDue()
    expect(f1).toMatchObject({ sent: 0, failed: 1, skippedOrder: 1 })
    expect(postedIds).toEqual([])
    expect(db.getOutboxItem(ack!.id)?.nextRetryAt).toBe(nowMs + 5_000)

    // Advance 6s -> ack succeeds, then result immediately succeeds in order!
    nowMs += 6_000
    const f2 = await outbox.flushDue()
    expect(f2).toMatchObject({ sent: 2, failed: 0, skippedOrder: 0 })
    expect(postedIds).toEqual([formatOutboxMarker(ack!.id), formatOutboxMarker(result!.id)])
    expect(db.getOutboxItem(ack!.id)?.status).toBe('sent')
    expect(db.getOutboxItem(result!.id)?.status).toBe('sent')

    // 3. Permanent 410 / locked thread -> transitions straight to 'gone'
    const locked = outbox.enqueueReply({
      binding: autoBinding,
      id: 'result:locked-post',
      targetKind: 'issue_comment',
      targetNumber: 99,
      purpose: 'result',
      body: 'Done'
    })
    const f3 = await outbox.flushDue()
    expect(f3.gone).toBe(1)
    expect(db.getOutboxItem(locked!.id)?.status).toBe('gone')
    outbox.stop()
    db.close()
  })

  it('does not send via a glab login configured for a different instance port', async () => {
    const execFn = vi.fn<GhExecFn>(async () => ({ stdout: 'lab.example.test:9443', stderr: '' }))
    const result = await postGitlabOutboxComment({
      host: 'lab.example.test:8443', repo: 'team/app', targetKind: 'issue_comment', targetNumber: 11,
      marker: formatOutboxMarker('ack:11'), body: 'Review', glabCliPath: process.execPath, execFn
    })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('lab.example.test:8443')
    expect(execFn.mock.calls.map(([, args]) => args[0])).toEqual(['config'])
  })

  it('prevents duplicate GitHub/GitLab posts via pre-POST HTML marker check and falls back inline review replies on 404/422', async () => {
    // GitHub: marker already present -> skips POST completely
    const marker = formatOutboxMarker('ack:dup-1')
    const ghExecDup = vi.fn<GhExecFn>(async (_bin, args) => {
      if (args.includes('GET')) {
        return {
          stdout: JSON.stringify([{ body: `已接单\n\n${marker}`, html_url: 'https://github.com/o/r/issues/7#issuecomment-99' }]),
          stderr: ''
        }
      }
      throw new Error('POST must not be called when marker exists!')
    })
    const dupRes = await postGithubOutboxComment({
      repo: 'o/r',
      targetKind: 'issue_comment',
      targetNumber: 7,
      marker,
      body: '已接单',
      ghCliPath: process.execPath,
      execFn: ghExecDup
    })
    expect(dupRes).toMatchObject({ ok: true, alreadyExists: true, url: 'https://github.com/o/r/issues/7#issuecomment-99' })

    // GitHub: review_reply returns 422 -> automatically falls back to top-level PR comment
    const calls: string[] = []
    const ghExecFallback = vi.fn<GhExecFn>(async (_bin, args) => {
      const method = args[2]
      const ep = args[3]
      calls.push(`${method} ${ep}`)
      if (method === 'GET') return { stdout: '[]', stderr: '' }
      if (ep.includes('/replies')) throw new Error('HTTP 422 Unprocessable Entity')
      return { stdout: JSON.stringify({ html_url: 'https://github.com/o/r/pull/8#issuecomment-55' }), stderr: '' }
    })
    const fbRes = await postGithubOutboxComment({
      repo: 'o/r',
      targetKind: 'review_reply',
      targetNumber: 8,
      targetCommentId: '12345',
      marker: formatOutboxMarker('ack:rev-1'),
      body: '收到评审意见',
      ghCliPath: process.execPath,
      execFn: ghExecFallback
    })
    expect(fbRes).toMatchObject({ ok: true, url: 'https://github.com/o/r/pull/8#issuecomment-55' })
    expect(calls).toContain('POST repos/o/r/pulls/8/comments/12345/replies')
    expect(calls).toContain('POST repos/o/r/issues/8/comments')

    // GitLab: marker already present -> skips POST
    const labMarker = formatOutboxMarker('result:lab-1')
    const glabExec = vi.fn<GhExecFn>(async (_bin, args) => {
      if (args[0] === 'config') return { stdout: 'gitlab.example.com', stderr: '' }
      if (args.includes('GET')) {
        return { stdout: JSON.stringify([{ id: 77, body: `完成\n\n${labMarker}` }]), stderr: '' }
      }
      throw new Error('POST must not run when GitLab marker exists!')
    })
    const labRes = await postGitlabOutboxComment({
      host: 'gitlab.example.com',
      repo: 'team/app',
      targetKind: 'pr_comment',
      targetNumber: 12,
      marker: labMarker,
      body: '完成',
      glabCliPath: process.execPath,
      execFn: glabExec
    })
    expect(labRes).toMatchObject({ ok: true, alreadyExists: true })
    expect(labRes.url).toContain('merge_requests/12#note_77')
  })

  it('supports draft mode editing/approval via Main Chat publish_automation_task and wires verifier result replies', async () => {
    const db = new AppCacheDb(':memory:')
    const project = db.upsertProjectByPath('/tmp/demo-outbox', 'demo-outbox')
    db.updateProjectWorkflow(project.id, { deliveryMode: 'create_pr' })
    db.upsertGithubBinding({
      repo: 'org/demo-outbox',
      projectId: project.id,
      trustMode: 'auto',
      replyMode: 'draft'
    })

    const sentBodies: string[] = []
    const outbox = new AutomationOutboxService({
      cache: db,
      postGithubComment: async ({ body }) => {
        sentBodies.push(body)
        return { ok: true, url: 'https://github.com/org/demo-outbox/issues/33#issuecomment-1' }
      }
    })
    const workTaskService = new WorkTaskService({ cache: db })
    const created = workTaskService.createScheduledTask({
      title: '修复导出接口',
      projectId: project.id,
      sourceKind: 'github',
      sourceRef: 'org/demo-outbox#33',
      agentTool: 'codex'
    })
    db.updateCalendarAutomationRuntime(created.event.eventId, {
      status: 'created',
      runState: 'running',
      createdSessionId: 'codex-outbox-1',
      worktreePath: '/tmp/wt/export-fix',
      worktreeBranch: 'calcode/export-fix'
    })

    const verifier = new TaskDeliveryVerifier({
      cache: db,
      workTaskService,
      outboxService: outbox,
      getWorktreeSummary: async () => ({
        exists: true,
        branch: 'calcode/export-fix',
        headSha: 'abc123',
        dirtyFiles: 0,
        aheadCount: 1,
        behindCount: 0
      }),
      commitAndPush: async () => ({ ok: true, branch: 'calcode/export-fix', committed: false, pushed: true }),
      createPr: async () => ({
        ok: true,
        number: 44,
        url: 'https://github.com/org/demo-outbox/pull/44'
      })
    })

    // Verifier Hook 4 creates PR #44 -> enqueues draft result reply (NOT sent automatically in draft mode!)
    await verifier.verifySubtaskAfterTurn(
      created.event.eventId,
      { exitCode: 0, signal: null, stdoutTail: '', stderrTail: '', isTransientError: false },
      { origin: 'automation' }
    )
    const drafts = db.listOutboxItems({ status: 'draft' })
    expect(drafts).toHaveLength(1)
    expect(sentBodies).toHaveLength(0)

    // Approve & edit draft via Main Chat publish_automation_task tool
    const settingsStore = new SettingsStore(db)
    const ctx: ToolExecutionContext = {
      cache: db,
      settingsStore,
      workTaskService,
      taskDeliveryVerifier: verifier,
      outboxService: outbox,
      defaultWindowStart: Date.now() - 3600_000,
      defaultWindowEnd: Date.now() + 3600_000,
      nowMs: Date.now(),
      getBoard: vi.fn(),
      getSessionDetail: vi.fn(),
      searchSessions: vi.fn(),
      seenRows: new Map(),
      calendarActions: [],
      undoEntries: [],
      loadedSkill: null
    }

    const approved = await executeCalCodeTool(
      'publish_automation_task',
      {
        action: 'approve_outbox',
        outboxId: drafts[0].id,
        body: 'PR #44 已准备好，已通过全部单测！'
      },
      ctx
    )
    expect(approved.ok).toBe(true)
    expect(sentBodies).toEqual(['PR #44 已准备好，已通过全部单测！'])
    expect(db.getOutboxItem(drafts[0].id)?.status).toBe('sent')

    // Withdraw a second draft cleanly
    const manual = await executeCalCodeTool(
      'publish_automation_task',
      {
        action: 'send_reply',
        eventId: created.event.eventId,
        body: '临时补充草稿',
        asDraft: true
      },
      ctx
    )
    expect(manual.ok).toBe(true)
    const manualId = (manual.result as { item: { id: string } }).item.id
    expect(outbox.withdraw(manualId).ok).toBe(true)
    expect(db.getOutboxItem(manualId)?.status).toBe('withdrawn')
    outbox.stop()
    db.close()
  })

  it('blocks approveAndSend before sending when policy disallows external replies, preserves draft without auto-withdrawing, and recovers after switching back', async () => {
    const db = new AppCacheDb(':memory:')
    const binding = db.upsertGithubBinding({
      repo: 'org/policy-guard',
      trustMode: 'auto',
      replyMode: 'draft'
    })
    const postGithubComment = vi.fn(async ({ body }: { body: string }) => ({
      ok: true,
      url: `https://github.com/org/policy-guard/issues/47#issuecomment-${body.length}`
    }))
    const outbox = new AutomationOutboxService({
      cache: db,
      postGithubComment,
      now: () => 1_766_400_000_000
    })

    try {
      const draft = outbox.enqueueReply({
        binding,
        id: 'result:policy-47',
        targetKind: 'issue_comment',
        targetNumber: 47,
        purpose: 'result',
        body: '初始草稿内容'
      })
      expect(draft?.status).toBe('draft')

      // Switch repository to observe mode
      db.upsertGithubBinding({ ...binding, trustMode: 'observe' })
      const observeRes = await outbox.approveAndSend(draft!.id, '尝试在仅观察模式发送')
      expect(observeRes.ok).toBe(false)
      expect(observeRes.errorCode).toBe('POLICY_BLOCKED')
      expect(observeRes.error).toContain('仅观察')
      expect(observeRes.item?.status).toBe('draft')
      expect(observeRes.item?.body).toBe('初始草稿内容')
      expect(db.getOutboxItem(draft!.id)?.status).toBe('draft')
      expect(postGithubComment).not.toHaveBeenCalled()

      // flushDue must not auto-withdraw the draft either
      await outbox.flushDue()
      expect(db.getOutboxItem(draft!.id)?.status).toBe('draft')

      // Check other blocking policies: replyMode=off, trustMode=off, enabled=false
      for (const patch of [
        { trustMode: 'auto' as const, replyMode: 'off' as const, enabled: true },
        { trustMode: 'off' as const, replyMode: 'draft' as const, enabled: true },
        { trustMode: 'auto' as const, replyMode: 'draft' as const, enabled: false }
      ]) {
        db.upsertGithubBinding({ ...binding, ...patch })
        const blocked = await outbox.approveAndSend(draft!.id)
        expect(blocked.ok).toBe(false)
        expect(blocked.errorCode).toBe('POLICY_BLOCKED')
        expect(blocked.error).toBeTruthy()
        expect(db.getOutboxItem(draft!.id)?.status).toBe('draft')
      }
      expect(postGithubComment).not.toHaveBeenCalled()

      // Switch back to auto + draft: draft is still present, editable, and sendable
      db.upsertGithubBinding({ ...binding, trustMode: 'auto', replyMode: 'draft', enabled: true })
      const remainingDrafts = db.listOutboxItems({ status: 'draft' })
      expect(remainingDrafts.map((item) => item.id)).toEqual([draft!.id])

      const sent = await outbox.approveAndSend(draft!.id, '切回原模式后编辑并发送')
      expect(sent.ok).toBe(true)
      expect(sent.item?.status).toBe('sent')
      expect(sent.item?.body).toBe('切回原模式后编辑并发送')
      expect(postGithubComment).toHaveBeenCalledTimes(1)
    } finally {
      outbox.stop()
      db.close()
    }
  })

  it('keeps draft editable in pending-review state on validation failure or external send failure, and only withdraws on explicit withdraw()', async () => {
    const db = new AppCacheDb(':memory:')
    const binding = db.upsertGithubBinding({
      repo: 'org/send-fail',
      trustMode: 'auto',
      replyMode: 'draft'
    })
    let mode: 'fail_result' | 'throw_error' | 'succeed' = 'fail_result'
    const postGithubComment = vi.fn(async () => {
      if (mode === 'fail_result') {
        return { ok: false, permanentGone: false, error: 'HTTP 502 Bad Gateway' }
      }
      if (mode === 'throw_error') {
        throw new Error('network timeout')
      }
      return { ok: true, url: 'https://github.com/org/send-fail/issues/9#issuecomment-1' }
    })
    const outbox = new AutomationOutboxService({
      cache: db,
      postGithubComment,
      now: () => 1_766_400_000_000
    })

    try {
      const draft = outbox.enqueueReply({
        binding,
        id: 'result:fail-stay-draft',
        targetKind: 'issue_comment',
        targetNumber: 9,
        purpose: 'result',
        body: '原始草稿'
      })!

      // Empty body validation failure -> stays draft with original body
      const invalidRes = await outbox.approveAndSend(draft.id, '   ')
      expect(invalidRes.ok).toBe(false)
      expect(invalidRes.errorCode).toBe('VALIDATION_FAILED')
      expect(db.getOutboxItem(draft.id)).toMatchObject({ status: 'draft', body: '原始草稿' })

      // External send returns error -> stays draft, preserves edited body, records lastError, does not auto-retry
      const failRes = await outbox.approveAndSend(draft.id, '第一次编辑后发送')
      expect(failRes.ok).toBe(false)
      expect(failRes.errorCode).toBe('SEND_FAILED')
      expect(failRes.error).toContain('HTTP 502')
      expect(failRes.item).toMatchObject({
        status: 'draft',
        body: '第一次编辑后发送',
        nextRetryAt: null,
        lastError: 'HTTP 502 Bad Gateway'
      })
      expect(db.getOutboxItem(draft.id)?.status).toBe('draft')

      // External send throws exception -> still stays draft and editable
      mode = 'throw_error'
      const throwRes = await outbox.approveAndSend(draft.id, '第二次编辑后发送')
      expect(throwRes.ok).toBe(false)
      expect(throwRes.errorCode).toBe('SEND_FAILED')
      expect(throwRes.error).toContain('network timeout')
      expect(db.getOutboxItem(draft.id)).toMatchObject({
        status: 'draft',
        body: '第二次编辑后发送',
        nextRetryAt: null
      })

      // Retry succeeds once upstream recovers
      mode = 'succeed'
      const okRes = await outbox.approveAndSend(draft.id, '最终成功正文')
      expect(okRes.ok).toBe(true)
      expect(okRes.item?.status).toBe('sent')

      // Explicit withdraw path still transitions draft to withdrawn and blocks future sends
      const draft2 = outbox.enqueueReply({
        binding,
        id: 'result:explicit-withdraw',
        targetKind: 'issue_comment',
        targetNumber: 10,
        purpose: 'result',
        body: '准备手动撤回的草稿'
      })!
      const withdrawn = outbox.withdraw(draft2.id)
      expect(withdrawn.ok).toBe(true)
      expect(withdrawn.item?.status).toBe('withdrawn')
      expect(db.listOutboxItems({ status: 'draft' }).some((i) => i.id === draft2.id)).toBe(false)

      const sendAfterWithdraw = await outbox.approveAndSend(draft2.id)
      expect(sendAfterWithdraw.ok).toBe(false)
      expect(sendAfterWithdraw.errorCode).toBe('VALIDATION_FAILED')
    } finally {
      outbox.stop()
      db.close()
    }
  })

  it('demotes pending replies to draft instead of auto-withdrawing when binding downgrades to observe', async () => {
    const db = new AppCacheDb(':memory:')
    const binding = db.upsertGithubBinding({
      repo: 'org/downgrade-recover',
      trustMode: 'auto',
      replyMode: 'auto'
    })
    const postGithubComment = vi.fn(async () => ({ ok: true, url: 'https://github.com/org/downgrade-recover/issues/1#issuecomment-1' }))
    const outbox = new AutomationOutboxService({
      cache: db,
      postGithubComment,
      now: () => 1_766_400_000_000
    })

    try {
      const pending = outbox.enqueueReply({
        binding,
        id: 'result:downgrade-1',
        targetKind: 'issue_comment',
        targetNumber: 1,
        purpose: 'result',
        body: '自动回评内容'
      })!
      expect(pending.status).toBe('pending')

      db.upsertGithubBinding({ ...binding, trustMode: 'observe' })
      await outbox.flushDue()
      expect(postGithubComment).not.toHaveBeenCalled()
      expect(db.getOutboxItem(pending.id)?.status).toBe('draft')

      // Switch back to auto + draft: draft is preserved and can be approved & sent
      db.upsertGithubBinding({ ...binding, trustMode: 'auto', replyMode: 'draft' })
      const sent = await outbox.approveAndSend(pending.id, '恢复后人工审核发送')
      expect(sent.ok).toBe(true)
      expect(sent.item?.status).toBe('sent')
      expect(postGithubComment).toHaveBeenCalledTimes(1)
    } finally {
      outbox.stop()
      db.close()
    }
  })
})
