import { t } from '../../shared/i18n'
import type { IpcRegistrar } from './context'

export const registerRemoteWorkersIpc: IpcRegistrar = ({ deps, handle }) => {
  handle('listRemoteWorkers', () => {
    if (!deps.sshWorkerManager) return []
    return deps.sshWorkerManager.listWorkers()
  })

  handle('saveRemoteWorker', (input) => {
    if (!deps.sshWorkerManager) throw new Error(t('远程工作机服务未初始化'))
    return deps.sshWorkerManager.saveWorker(input)
  })

  handle('deleteRemoteWorker', (workerId) => {
    if (!deps.sshWorkerManager) return { ok: false }
    const res = deps.sshWorkerManager.deleteWorker(workerId)
    if (res.ok) deps.onBoardChanged?.()
    return res
  })

  handle('testRemoteWorkerConnection', (input) => {
    if (!deps.sshWorkerManager) {
      return { ok: false, errorCode: 'SSH_FAILED' as const, error: t('远程工作机服务未初始化') }
    }
    return deps.sshWorkerManager.testConnection(input)
  })

  handle('connectRemoteWorker', (workerId) => {
    if (!deps.sshWorkerManager) throw new Error(t('远程工作机服务未初始化'))
    return deps.sshWorkerManager.connect(workerId)
  })

  handle('disconnectRemoteWorker', (workerId) => {
    if (!deps.sshWorkerManager) throw new Error(t('远程工作机服务未初始化'))
    return deps.sshWorkerManager.disconnect(workerId)
  })

  handle('listSshConfigHosts', () => {
    if (!deps.sshWorkerManager) return []
    return deps.sshWorkerManager.listSshConfigHosts()
  })

  handle('listRemoteWorkerDirectory', (input) => {
    if (!deps.sshWorkerManager) {
      return {
        ok: false,
        currentPath: input?.dirPath?.trim() || '',
        parentPath: null,
        entries: [],
        error: t('远程工作机服务未初始化')
      }
    }
    return deps.sshWorkerManager.listDirectory(input.workerId, input.dirPath)
  })
}
