import { getLanguagePreference, isLanguagePreference, setLanguagePreference } from '../../shared/i18n'
import { getAgentStatuses } from '../services/cli-runtime'
import { scanAgents, verifyAgent } from '../services/onboarding'
import type { IpcRegistrar } from './context'

export const registerBoardAndSettingsIpc: IpcRegistrar = ({ deps, handle }) => {
  const {
    orchestrator,
    cache,
    settingsStore,
    sessionChatService,
    calendarSessionScheduler,
    triageQueueService
  } = deps

  handle('listGanttPlans', () => cache.listGanttPlans())
  handle('getBoard', async (start, end, options) => {
    // A paired phone must not replace the desktop's foreground watch window.
    const snap = options?.background
      ? await orchestrator.getBackgroundBoard(start, end)
      : await orchestrator.getBoard(start, end)
    triageQueueService?.notifyBoardUpdated()
    void orchestrator.ensureRecentTriageRows?.().then((seeded) => {
      if (seeded) triageQueueService?.notifyBoardUpdated()
    })
    return snap
  })
  handle('refreshSessions', async (start, end) => {
    const snap = await orchestrator.refreshSessions(start, end)
    triageQueueService?.notifyBoardUpdated()
    void orchestrator.ensureRecentTriageRows?.().then((seeded) => {
      if (seeded) triageQueueService?.notifyBoardUpdated()
    })
    return snap
  })
  handle('setGanttCompletion', async input => {
    const res = await orchestrator.setGanttCompletion(input)
    calendarSessionScheduler?.requestTick?.()
    deps.onAutomationMutated?.()
    triageQueueService?.notifyBoardUpdated()
    return res
  })
  handle('getSessionDetail', async (tool, sessionId) => {
    const detail = await orchestrator.getSessionDetail(tool, sessionId)
    return {
      ...detail,
      isSending: Boolean(
        sessionChatService?.isSending(tool, sessionId) ||
          calendarSessionScheduler?.isStartingSession(tool, sessionId)
      )
    }
  })
  handle('searchSessions', (query, tool) => orchestrator.searchSessions(query, tool))
  handle('bindSession', async input => {
    await orchestrator.bindSession(input)
    triageQueueService?.notifyBoardUpdated()
  })
  handle('replaceBinding', async input => {
    await orchestrator.replaceBinding(input)
    triageQueueService?.notifyBoardUpdated()
  })
  handle('unbindSession', async input => {
    await orchestrator.unbindSession(input)
    triageQueueService?.notifyBoardUpdated()
  })
  handle('openNativeApp', req => orchestrator.openNativeApp(req))
  handle('generateSummary', input => orchestrator.generateSummary(input))
  handle('generateReview', input => orchestrator.generateReview(input))
  handle('listReviewReports', input => orchestrator.listReviewReports(input))
  handle('language', preference => {
    if (preference !== undefined) {
      if (!isLanguagePreference(preference)) throw new TypeError('Invalid language preference')
      cache.setSetting('language', preference)
      setLanguagePreference(preference)
    }
    return { preference: getLanguagePreference(), system: deps.systemLanguage }
  })
  handle('getSettings', () => orchestrator.getSettings())
  handle('guideState', action => settingsStore.onboarding(action))
  handle('scanAgents', () => scanAgents(settingsStore))
  handle('verifyAgent', tool => verifyAgent(settingsStore, tool))
  handle('testModel', input => settingsStore.testModel(input))
  handle('saveSettings', async patch => {
    const saved = await orchestrator.saveSettings(patch)
    if (patch.enabledAgents !== undefined) triageQueueService?.notifyBoardUpdated()
    if (patch.dailyDispatchBudgetUsd !== undefined) {
      calendarSessionScheduler?.requestTick?.()
      deps.onAutomationMutated?.()
    }
    return saved
  })
  handle('saveLlmProvider', input => settingsStore.saveLlmProvider(input))
  handle('deleteLlmProvider', providerId => settingsStore.deleteLlmProvider(providerId))
  handle('discoverLlmModels', input => settingsStore.discoverLlmModels(input))
  handle('getAgentStatuses', commands => getAgentStatuses(settingsStore, commands))
}
