import { t } from '../../shared/i18n'
import type { IpcRegistrar } from './context'

export const registerAutomationAndTriageIpc: IpcRegistrar = ({ deps, handle }) => {
  const {
    cache,
    githubAutomationService: github,
    outboxService,
    triageQueueService,
    speechService
  } = deps

  handle('getOutboxReviewBody', id => outboxService?.getReviewBody(id) ?? null)
  handle('approveOutboxItem', async input => {
    if (!outboxService) {
      return { ok: false, item: null, errorCode: 'SERVICE_UNAVAILABLE', error: t('外发回评服务未初始化') }
    }
    const res = await outboxService.approveAndSend(input.id, input.body, input.reviewedBody)
    triageQueueService?.notifyBoardUpdated()
    return res
  })
  handle('withdrawOutboxItem', id => {
    if (!outboxService) {
      return { ok: false, item: null, errorCode: 'SERVICE_UNAVAILABLE', error: t('外发回评服务未初始化') }
    }
    const res = outboxService.withdraw(id)
    triageQueueService?.notifyBoardUpdated()
    return res
  })

  handle('getAutomationActionCount', () =>
    cache.listOutboxReviewItems().filter(item => item.status === 'draft' || item.status === 'failed').length
  )
  handle('getAutomationObservingCount', () => cache.countObservingGithubEvents())
  handle('getAutomationSnapshot', () => github.getSnapshot())
  handle('checkGithubAuth', ghCliPath => github.checkAuth(ghCliPath, true))
  handle('listGithubRepos', ghCliPath => github.listRepos(ghCliPath))
  handle('checkGitlabAuth', host => github.checkGitlabAuth(host))
  handle('listGitlabRepos', host => github.listGitlabRepos(host))
  handle('saveAutomationConfig', patch => github.saveConfig(patch))
  handle('saveGithubBinding', input => github.saveBinding(input))
  handle('deleteGithubBinding', bindingId => {
    github.deleteBinding(bindingId)
    return { ok: true }
  })
  handle('pollGithubNow', bindingId => github.pollNow(bindingId, false))
  handle('dispatchGithubEventToChat', async (eventId, confirmed) => {
    const res = await github.dispatchEventToChat(eventId, confirmed === true)
    triageQueueService?.notifyBoardUpdated()
    return res
  })
  handle('ignoreGithubEvent', (eventId, reason) => {
    const res = github.ignoreEvent(eventId, reason)
    triageQueueService?.notifyBoardUpdated()
    return res
  })

  handle('listTriageQueue', () => triageQueueService?.listQueue() ?? [])
  handle('analyzeTriageItem', input =>
    triageQueueService
      ? triageQueueService.analyzeItem(input)
      : Promise.resolve({ ok: false, error: t('待决策服务未初始化') })
  )
  handle('replyTriageItem', input =>
    triageQueueService
      ? triageQueueService.replyItem(input)
      : Promise.resolve({ ok: false, error: t('待决策服务未初始化') })
  )
  handle('probeApprovalCapability', item =>
    triageQueueService
      ? triageQueueService.probeApprovalCapability(item)
      : Promise.resolve({ supported: false })
  )
  handle('submitSingleRunApproval', input =>
    triageQueueService
      ? triageQueueService.submitSingleRunApproval(input)
      : Promise.resolve({ ok: false, code: 'CAPABILITY_UNSUPPORTED' as const, error: t('待决策服务未初始化') })
  )
  handle('snoozeTriageItem', input =>
    triageQueueService ? triageQueueService.snoozeItem(input) : { ok: false }
  )
  handle('dismissTriageItem', input =>
    triageQueueService ? triageQueueService.dismissItem(input) : { ok: false }
  )
  handle('recordHandoffReceipt', input =>
    triageQueueService ? triageQueueService.recordHandoffReceipt(input) : { ok: false }
  )
  handle('setTriagePriority', input =>
    triageQueueService ? triageQueueService.setPriority(input) : { ok: false }
  )
  handle('startVoiceInput', locale =>
    speechService
      ? speechService.start(locale)
      : Promise.resolve({ ok: false, error: t('语音输入服务未初始化') })
  )
  handle('stopVoiceInput', () =>
    speechService ? speechService.stop() : { ok: true }
  )
}
