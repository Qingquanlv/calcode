import { t } from '../../shared/i18n'
import { defaultRemoteAccessConfig } from '../services/remote-access-service'
import { REMOTE_PROTOCOL_VERSION, type RemoteAccessStatus } from '../../shared/types/remote'
import type { IpcRegistrar } from './context'

function unavailableStatus(): RemoteAccessStatus {
  return {
    config: defaultRemoteAccessConfig(),
    running: false,
    listeningHost: null,
    listeningPort: null,
    localUrl: null,
    publicUrl: '',
    hostName: '',
    platform: process.platform,
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    connectedSseClients: 0,
    activePairingCode: null,
    pendingPairings: [],
    devices: [],
    recentAudit: [],
    lastError: t('远程访问服务未初始化')
  }
}

export const registerRemoteAccessIpc: IpcRegistrar = ({ deps, handle }) => {
  const service = deps.remoteAccessService

  handle('getRemoteAccessStatus', () => (service ? service.getStatus() : unavailableStatus()))
  handle('saveRemoteAccessConfig', async (patch) => {
    if (!service) return unavailableStatus()
    return service.updateConfig(patch)
  })
  handle('testRemoteAccessConnection', async (targetUrl) => {
    if (!service) {
      return {
        ok: false,
        targetUrl: targetUrl ?? '',
        error: t('远程访问服务未初始化')
      }
    }
    return service.testConnection(targetUrl)
  })
  handle('generateRemotePairingCode', (input) => {
    if (!service) throw new Error(t('远程访问服务未初始化'))
    return service.generatePairingCode(input)
  })
  handle('revokeRemotePairingCode', () => (service ? service.revokePairingCode() : unavailableStatus()))
  handle('approveRemotePairing', (input) =>
    service
      ? service.approvePairingRequest(input.requestId, input.scope)
      : { ok: false, error: t('远程访问服务未初始化') }
  )
  handle('rejectRemotePairing', (requestId) =>
    service ? service.rejectPairingRequest(requestId) : { ok: false }
  )
  handle('updateRemoteDeviceScope', (input) =>
    service
      ? service.updateDeviceScope(input.deviceId, input.scope)
      : { ok: false, error: t('远程访问服务未初始化') }
  )
  handle('revokeRemoteDevice', (deviceId) =>
    service ? service.revokeDevice(deviceId) : { ok: false }
  )
  handle('revokeAllRemoteDevices', () =>
    service ? service.revokeAllDevices() : { ok: false, revokedCount: 0 }
  )
}
