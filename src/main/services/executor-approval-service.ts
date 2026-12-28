import { t } from '../../shared/i18n'
import type { TriageQueueItem } from '../../shared/types'
import {
  checkReviewVersionToken,
  type ReviewSubmitResult,
  type ReviewVersionToken
} from '../../shared/workbench'

export interface ExecutorApprovalCapability {
  supported: boolean
  requestId?: string
  command?: string
  cwd?: string
  expiresAt?: number
}

/**
 * Probes whether the underlying agent runtime genuinely exposes a live single-run
 * permission request protocol (`requestId` + `command` + `cwd` + `expiresAt`).
 * Current non-interactive CLI & Sidecar bridges do not expose mid-turn shell approval RPCs,
 * so this honestly returns `{ supported: false }` and degrades UI to "Open in native client".
 */
export async function probeApprovalCapability(
  _item: TriageQueueItem
): Promise<ExecutorApprovalCapability> {
  return { supported: false }
}

export interface SingleRunApprovalCoordinatorDeps {
  probe?: (item: TriageQueueItem) => Promise<ExecutorApprovalCapability>
  getCurrentVersion: (item: TriageQueueItem) => { lastMessageTs: number; runVersion: number } | null
  dispatchApproval: (input: {
    item: TriageQueueItem
    requestId: string
    decision: 'allow_once' | 'reject'
  }) => Promise<ReviewSubmitResult>
  now?: () => number
}

export class SingleRunApprovalCoordinator {
  private readonly processed = new Map<string, ReviewSubmitResult>()

  constructor(private readonly deps: SingleRunApprovalCoordinatorDeps) {}

  async submitSingleRunApproval(input: {
    item: TriageQueueItem
    requestId: string
    expectedVersion: ReviewVersionToken
    decision: 'allow_once' | 'reject'
    idempotencyKey: string
  }): Promise<ReviewSubmitResult> {
    if (this.processed.has(input.idempotencyKey)) {
      return { ...this.processed.get(input.idempotencyKey)!, code: 'DUPLICATE' }
    }

    const probe = this.deps.probe ?? probeApprovalCapability
    const capability = await probe(input.item)
    if (!capability.supported || capability.requestId !== input.requestId) {
      return {
        ok: false,
        code: 'CAPABILITY_UNSUPPORTED',
        error: t('当前执行客户端不支持远程单次授权，请前往原会话处理')
      }
    }

    const nowMs = this.deps.now ? this.deps.now() : Date.now()
    if (capability.expiresAt !== undefined && capability.expiresAt <= nowMs) {
      return {
        ok: false,
        code: 'STALE_VERSION',
        error: t('该授权请求已过期，请刷新后核对')
      }
    }

    const currentVersion = this.deps.getCurrentVersion(input.item)
    if (!currentVersion) {
      return {
        ok: false,
        code: 'STALE_VERSION',
        error: t('该待决策项已更新，请刷新后核对再提交')
      }
    }
    const versionCheck = checkReviewVersionToken(input.expectedVersion, currentVersion)
    if (!versionCheck.ok) {
      return versionCheck
    }

    const res = await this.deps.dispatchApproval({
      item: input.item,
      requestId: input.requestId,
      decision: input.decision
    })
    if (res.ok) {
      if (this.processed.size >= 200) {
        const oldest = this.processed.keys().next().value
        if (oldest) this.processed.delete(oldest)
      }
      this.processed.set(input.idempotencyKey, res)
    }
    return res
  }
}
