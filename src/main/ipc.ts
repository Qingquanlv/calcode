import { ipcMain } from 'electron'
import { t } from '../shared/i18n'
import { IPC_REQUESTS } from '../shared/ipc'
import type { ElectronAPI } from '../shared/types'
import { registerAutomationAndTriageIpc } from './ipc/automation-and-triage'
import { registerBoardAndSettingsIpc } from './ipc/board-and-settings'
import { registerCalendarAndProjectsIpc } from './ipc/calendar-and-projects'
import { registerChatIpc } from './ipc/chat'
import type { IpcHandleFn, RegisterIpcDeps } from './ipc/context'

export type { IpcHandleFn, IpcRegistrar, IpcRegistrarContext, RegisterIpcDeps } from './ipc/context'

/**
 * Registers ipcMain handlers for every method in ElectronAPI and returns a cleanup callback.
 */
export function registerIpcHandlers(deps: RegisterIpcDeps): () => void {
  const registeredChannels: string[] = []

  const handle: IpcHandleFn = (method, handler) => {
    const channel = IPC_REQUESTS[method]
    ipcMain.handle(channel, (event, ...args) => {
      if (deps.isTrustedSender(event) !== true) throw new Error(t('拒绝来自非应用窗口的请求'))
      return handler(...(args as Parameters<ElectronAPI[typeof method]>))
    })
    registeredChannels.push(channel)
  }

  const ctx = { deps, handle }
  registerBoardAndSettingsIpc(ctx)
  registerCalendarAndProjectsIpc(ctx)
  registerAutomationAndTriageIpc(ctx)
  registerChatIpc(ctx)

  return () => {
    for (const channel of registeredChannels) ipcMain.removeHandler(channel)
  }
}
