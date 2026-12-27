import { createHash } from 'node:crypto'
import { t } from '../../shared/i18n'
import { evaluateOutboxSendPolicy, outboxTarget } from '../../shared/outbox-policy'
import type {
  AutomationOutboxActionResult,
  AutomationOutboxPurpose,
  AutomationOutboxRecord,
  AutomationOutboxTargetKind,
  GithubTriggerBinding,
  RepositoryProvider
} from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import {
  postGithubOutboxComment,
  type GhExecFn,
  type OutboxPostResult
} from './github-trigger-source'
import { postGitlabOutboxComment } from './gitlab-trigger-source'
import { redactSecrets } from './secret-redaction'

const DEFAULT_FLUSH_INTERVAL_MS = 10_000
const BACKOFF_SCHEDULE_MS = [5_000, 15_000, 45_000, 135_000, 300_000]
const MAX_OUTBOX_ATTEMPTS = 6

export function formatOutboxMarker(id: string): string {
  return `<!-- calcode:outbox:${id} -->`
}

export function buildOutboxId(purpose: AutomationOutboxPurpose, parts: Array<string | number>): string {
  const prefix =
    purpose === 'acknowledgement' ? 'ack' : purpose === 'attention' ? 'attention' : 'result'
  const clean = parts.map((p) => String(p).trim()).filter(Boolean).join(':')
  if (clean.length <= 64 && /^[a-zA-Z0-9:_.-]+$/.test(clean)) {
    return `${prefix}:${clean}`
  }
  const digest = createHash('sha256').update(clean).digest('hex').slice(0, 16)
  return `${prefix}:${digest}`
}

export interface AutomationOutboxServiceDeps {
  cache: AppCacheDb
  postGithubComment?: typeof postGithubOutboxComment
  postGitlabComment?: typeof postGitlabOutboxComment
  ghExecFn?: GhExecFn
  glabExecFn?: GhExecFn
  onUpdated?: () => void
  flushIntervalMs?: number
  now?: () => number
}

export interface EnqueueOutboxReplyInput {
  binding: GithubTriggerBinding
  id: string
  calendarEventId?: string | null
  triggerEventId?: string | null
  targetKind: AutomationOutboxTargetKind
  targetNumber: number
  targetCommentId?: string | null
  purpose: AutomationOutboxPurpose
  body: string
}

/**
 * Durable, idempotent, per-ticket ordered external reply Outbox:
 * - Strictly linked to `binding.trustMode`: `observe` & `off` NEVER enqueue or write externally
 * - Respects per-repo `replyMode` (`auto` | `draft` | `off`) and per-node switches
 * - Enforces strict chronological order per ticket/thread (acknowledgement before result)
 * - Uses `<!-- calcode:outbox:<id> -->` HTML marker checked before POSTing for 100% idempotency
 */
export class AutomationOutboxService {
  private readonly deps: AutomationOutboxServiceDeps
  private timer: NodeJS.Timeout | null = null
  private wakeTimer: NodeJS.Timeout | null = null
  private flushingBackground = false
  private readonly sendingTickets = new Map<string, string>()
  private stopped = false

  constructor(deps: AutomationOutboxServiceDeps) {
    this.deps = deps
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  start(): void {
    if (this.timer) return
    this.stopped = false
    const interval = this.deps.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS
    this.timer = setInterval(() => {
      void this.flushDue()
    }, interval)
    this.timer.unref?.()
    // Auto-resume any durable `pending` items left over from before restart (Decision #11)
    this.requestFlush(1_000)
  }

  stop(): void {
    this.stopped = true
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = null
    }
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  requestFlush(delayMs = 100): void {
    if (this.stopped) return
    if (this.wakeTimer) clearTimeout(this.wakeTimer)
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null
      void this.flushDue()
    }, delayMs)
    this.wakeTimer.unref?.()
  }

  /**
   * Enqueues an automatic external reply according to the repository's `trustMode` & `replyMode`.
   * Returns `null` when replies are suppressed (e.g. `trustMode !== 'auto'` or `replyMode === 'off'`).
   */
  enqueueReply(input: EnqueueOutboxReplyInput): AutomationOutboxRecord | null {
    const { binding } = input
    // Hard safety boundary: `observe` and `off` repositories NEVER post externally.
    if (binding.trustMode !== 'auto') return null
    const replyMode = binding.replyMode ?? 'draft'
    if (replyMode === 'off') return null

    if (input.purpose === 'acknowledgement' && binding.replyOnAccept === false) return null
    if (input.purpose === 'attention' && binding.replyOnAttention === false) return null
    if (input.purpose === 'result' && binding.replyOnReady === false) return null

    const cleanBody = redactSecrets(input.body).trim()
    if (!cleanBody || !Number.isSafeInteger(input.targetNumber) || input.targetNumber <= 0) {
      return null
    }

    const status = replyMode === 'draft' ? 'draft' : 'pending'
    const { inserted, item } = this.deps.cache.enqueueOutboxItemIfNew({
      id: input.id,
      calendarEventId: input.calendarEventId ?? null,
      triggerEventId: input.triggerEventId ?? null,
      provider: binding.provider ?? 'github',
      host: binding.host ?? null,
      repo: binding.repo,
      targetKind: input.targetKind,
      targetNumber: input.targetNumber,
      targetCommentId: input.targetCommentId ?? null,
      purpose: input.purpose,
      body: cleanBody,
      status,
      nowMs: this.now()
    })

    if (inserted) {
      this.deps.onUpdated?.()
      if (status === 'pending') this.requestFlush(50)
    }
    return item
  }

  /** Enqueues a manual user-requested reply (e.g. from Main Chat `publish_automation_task`). */
  enqueueManualReply(input: {
    provider: RepositoryProvider
    host?: string | null
    repo: string
    targetKind: AutomationOutboxTargetKind
    targetNumber: number
    targetCommentId?: string | null
    calendarEventId?: string | null
    body: string
    asDraft?: boolean
  }): AutomationOutboxRecord {
    const nowMs = this.now()
    const cleanBody = redactSecrets(input.body).trim()
    if (!cleanBody) throw new Error(t('回复内容不能为空'))
    const { ticketKey } = outboxTarget(input, input.targetNumber, input.targetKind)
    const id = buildOutboxId('result', ['manual', ticketKey, nowMs])
    const { item } = this.deps.cache.enqueueOutboxItemIfNew({
      id,
      calendarEventId: input.calendarEventId ?? null,
      provider: input.provider,
      host: input.host ?? null,
      repo: input.repo,
      targetKind: input.targetKind,
      targetNumber: input.targetNumber,
      targetCommentId: input.targetCommentId ?? null,
      purpose: 'result',
      body: cleanBody,
      status: input.asDraft ? 'draft' : 'pending',
      nowMs
    })
    this.deps.onUpdated?.()
    if (!input.asDraft) this.requestFlush(50)
    return item
  }

  getReviewBody(id: string): string | null {
    const item = this.deps.cache.getOutboxItem(id)
    if (!item || (item.status !== 'draft' && item.status !== 'failed')) return null
    return redactSecrets(item.body).trim()
  }

  /** A read-only review must still match the stored reply, unlike an explicit edit. */
  async approveAndSend(
    id: string,
    editedBody?: string,
    reviewedBody?: string
  ): Promise<AutomationOutboxActionResult> {
    const existing = this.deps.cache.getOutboxItem(id)
    if (!existing) {
      return { ok: false, item: null, errorCode: 'NOT_FOUND', error: t('未找到该外发回评记录') }
    }
    if (existing.status === 'sent') {
      return { ok: true, item: existing }
    }
    if (existing.status === 'withdrawn') {
      return {
        ok: false,
        item: existing,
        errorCode: 'VALIDATION_FAILED',
        error: t('该回评已撤回，无法发送')
      }
    }
    if (existing.status === 'gone') {
      return {
        ok: false,
        item: existing,
        errorCode: 'SEND_FAILED',
        error: existing.lastError ?? t('目标帖子已锁定或不存在')
      }
    }

    const nextBody = redactSecrets(editedBody !== undefined ? editedBody : existing.body).trim()
    if (reviewedBody !== undefined && (
      editedBody !== undefined || existing.status === 'pending' || reviewedBody !== nextBody
    )) {
      return {
        ok: false,
        item: null,
        errorCode: 'VALIDATION_FAILED',
        error: t('回评已变更，请重新核对后再发送')
      }
    }
    if (!nextBody) {
      return {
        ok: false,
        item: existing,
        errorCode: 'VALIDATION_FAILED',
        error: t('回复内容不能为空')
      }
    }

    // Pre-send policy gate: reject before mutating status or attempting any external write.
    const policy = evaluateOutboxSendPolicy(existing, this.deps.cache.listGithubBindings())
    if (!policy.allowed) {
      return {
        ok: false,
        item: existing,
        errorCode: 'POLICY_BLOCKED',
        error: policy.reason
      }
    }

    const previousStatus = existing.status
    const attemptsBefore = existing.attempts

    this.deps.cache.updateOutboxItem(id, {
      body: nextBody,
      status: 'pending',
      nextRetryAt: null,
      lastError: null,
      nowMs: this.now()
    })
    this.deps.onUpdated?.()
    await this.flushDue(existing.ticketKey)
    const latest = this.deps.cache.getOutboxItem(id)
    if (latest?.status === 'sent') {
      return { ok: true, item: latest }
    }
    if (latest?.status === 'gone') {
      return {
        ok: false,
        item: latest,
        errorCode: 'SEND_FAILED',
        error: latest.lastError ?? t('发送外部回评失败')
      }
    }

    // Re-check policy in case binding changed concurrently while flushing.
    const postPolicy = evaluateOutboxSendPolicy(latest ?? existing, this.deps.cache.listGithubBindings())
    if (!postPolicy.allowed) {
      const held =
        latest && latest.status !== 'draft'
          ? this.deps.cache.updateOutboxItem(id, {
              status: 'draft',
              nextRetryAt: null,
              lastError: null,
              nowMs: this.now()
            })
          : latest
      if (held && held.status !== latest?.status) this.deps.onUpdated?.()
      return {
        ok: false,
        item: held,
        errorCode: 'POLICY_BLOCKED',
        error: postPolicy.reason
      }
    }

    if (
      latest?.status === 'pending' &&
      latest.attempts === attemptsBefore &&
      this.deps.cache.hasEarlierUnsentOutbox(latest)
    ) {
      return {
        ok: false,
        item: latest,
        errorCode: 'ORDER_BLOCKED',
        error: t('回评已排队，正在等待前序回评处理完成')
      }
    }

    // When an external send attempt actually failed for a reviewed draft/failed item,
    // keep it in its reviewable status (`draft` / `failed`) instead of hiding it in `pending` or auto-withdrawing.
    if (
      latest &&
      latest.attempts > attemptsBefore &&
      (previousStatus === 'draft' || previousStatus === 'failed')
    ) {
      const errorMsg = latest.lastError ?? t('发送外部回评失败')
      const restored = this.deps.cache.updateOutboxItem(id, {
        status: previousStatus,
        nextRetryAt: null,
        lastError: errorMsg,
        nowMs: this.now()
      })
      this.deps.onUpdated?.()
      return {
        ok: false,
        item: restored,
        errorCode: 'SEND_FAILED',
        error: errorMsg
      }
    }

    return {
      ok: false,
      item: latest,
      errorCode: 'SEND_FAILED',
      error:
        latest?.lastError ??
        (latest?.status === 'pending'
          ? t('发送失败，等待退避重试')
          : t('发送外部回评失败'))
    }
  }

  /** Withdraws a `draft`, `pending`, or `failed` Outbox item so it will never be sent. */
  withdraw(id: string): AutomationOutboxActionResult {
    const existing = this.deps.cache.getOutboxItem(id)
    if (!existing) {
      return { ok: false, item: null, errorCode: 'NOT_FOUND', error: t('未找到该外发回评记录') }
    }
    if (existing.status === 'sent') {
      return {
        ok: false,
        item: existing,
        errorCode: 'ALREADY_SENT',
        error: t('该回评已发送，无法撤回')
      }
    }
    // A stale review card can outlive its blocker. Only the reply already being posted is locked.
    if (this.sendingTickets.get(existing.ticketKey) === id) {
      return {
        ok: false,
        item: existing,
        errorCode: 'VALIDATION_FAILED',
        error: t('该回评正在发送，无法撤回')
      }
    }
    const updated = this.deps.cache.updateOutboxItem(id, {
      status: 'withdrawn',
      nextRetryAt: null,
      nowMs: this.now()
    })
    this.deps.onUpdated?.()
    if (existing.status === 'draft' || existing.status === 'pending') {
      this.requestFlush(50)
    }
    return { ok: true, item: updated }
  }

  private *dueItems(nowMs: number, pageSize: number, ticketKey?: string) {
    let afterId: string | undefined
    while (!this.stopped) {
      const page = this.deps.cache.listDueOutboxItems(nowMs, pageSize, afterId, ticketKey)
      yield* page
      if (page.length < pageSize) return
      afterId = page[page.length - 1].id
    }
  }

  /** Interactive approvals flush just their ticket, independently of the background scan. */
  async flushDue(ticketKey?: string): Promise<{ sent: number; failed: number; gone: number; skippedOrder: number }> {
    if (this.stopped || (!ticketKey && this.flushingBackground)) {
      return { sent: 0, failed: 0, gone: 0, skippedOrder: 0 }
    }
    if (!ticketKey) this.flushingBackground = true
    let sent = 0
    let failed = 0
    let gone = 0
    let held = 0
    let skippedOrder = 0

    try {
      const config = this.deps.cache.getGithubAutomationConfig()
      let bindings: GithubTriggerBinding[] | undefined
      const nowMs = this.now()
      const batchSize = 50
      for (const due of this.dueItems(nowMs, batchSize, ticketKey)) {
        if (this.stopped) break
        if (this.sendingTickets.has(due.ticketKey)) continue
        // An approval may have processed or edited another item on the page during an awaited POST.
        const item = this.deps.cache.getOutboxItem(due.id)
        if (item?.status !== 'pending' || (item.nextRetryAt ?? 0) > nowMs) continue
        // Re-verify repository trustMode & replyMode right before posting externally.
        // Hold unsent items back as `draft` rather than auto-withdrawing them, so switching back never loses drafts.
        bindings ??= this.deps.cache.listGithubBindings()
        const policy = evaluateOutboxSendPolicy(item, bindings)
        if (!policy.allowed) {
          this.deps.cache.updateOutboxItem(item.id, {
            status: 'draft',
            nextRetryAt: null,
            lastError: null,
            nowMs: this.now()
          })
          held += 1
          continue
        }
        // Re-check strict per-ticket ordering right before sending
        if (this.deps.cache.hasEarlierUnsentOutbox(item)) {
          skippedOrder += 1
          continue
        }

        const safeBody = redactSecrets(item.body).trim()
        const marker = formatOutboxMarker(item.id)
        let res: OutboxPostResult
        this.sendingTickets.set(item.ticketKey, item.id)
        try {
          if (item.provider === 'gitlab') {
            const postLab = this.deps.postGitlabComment ?? postGitlabOutboxComment
            res = await postLab({
              host: item.host ?? undefined,
              repo: item.repo,
              targetKind: item.targetKind,
              targetNumber: item.targetNumber,
              marker,
              body: safeBody,
              glabCliPath: config.glabCliPath,
              execFn: this.deps.glabExecFn
            })
          } else {
            const postGh = this.deps.postGithubComment ?? postGithubOutboxComment
            res = await postGh({
              repo: item.repo,
              targetKind: item.targetKind,
              targetNumber: item.targetNumber,
              targetCommentId: item.targetCommentId,
              marker,
              body: safeBody,
              ghCliPath: config.ghCliPath,
              execFn: this.deps.ghExecFn
            })
          }
        } catch (err) {
          res = { ok: false, error: redactSecrets(err instanceof Error ? err.message : String(err)) }
        } finally {
          this.sendingTickets.delete(item.ticketKey)
          // Policy may have changed while the external CLI was running.
          bindings = undefined
        }

        const attemptNo = item.attempts + 1
        if (res.ok) {
          this.deps.cache.updateOutboxItem(item.id, {
            status: 'sent',
            attempts: attemptNo,
            nextRetryAt: null,
            lastError: null,
            sentUrl: res.url ?? null,
            nowMs: this.now()
          })
          sent += 1
        } else if (res.permanentGone) {
          this.deps.cache.updateOutboxItem(item.id, {
            status: 'gone',
            attempts: attemptNo,
            nextRetryAt: null,
            lastError: res.error ?? t('目标帖子已锁定或不存在'),
            nowMs: this.now()
          })
          gone += 1
        } else if (attemptNo >= MAX_OUTBOX_ATTEMPTS) {
          this.deps.cache.updateOutboxItem(item.id, {
            status: 'failed',
            attempts: attemptNo,
            nextRetryAt: null,
            lastError: res.error ?? t('外发回评重试次数耗尽'),
            nowMs: this.now()
          })
          failed += 1
        } else {
          const backoffMs =
            BACKOFF_SCHEDULE_MS[Math.min(attemptNo - 1, BACKOFF_SCHEDULE_MS.length - 1)]
          this.deps.cache.updateOutboxItem(item.id, {
            status: 'pending',
            attempts: attemptNo,
            nextRetryAt: this.now() + backoffMs,
            lastError: res.error ?? t('发送失败，等待退避重试'),
            nowMs: this.now()
          })
          failed += 1
        }
        if (sent + failed + gone >= batchSize) break
      }

      if (sent > 0 || failed > 0 || gone > 0 || held > 0) {
        this.deps.onUpdated?.()
      }
      return { sent, failed, gone, skippedOrder }
    } finally {
      if (!ticketKey) this.flushingBackground = false
    }
  }
}
