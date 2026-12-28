/// <reference types="vite/client" />
import type { RuntimeMode } from '../../shared/platform'
import type { ElectronAPI } from '../../shared/types'
import type { AndroidNativeShellBridge, RemoteClientController } from './platform/remote-client'

declare global {
  interface Window {
    api: ElectronAPI
    AndroidCalCodeBridge?: AndroidNativeShellBridge
    __calcodeBridgeMode?: RuntimeMode
    __calcodeRemoteController?: RemoteClientController
    __calcodeDispatchNativeEvent?: (channel: string, payloadJson: string) => void
    __calcodeHandleAndroidBack?: () => boolean
    __calcodePendingPairingLink?: string
  }
}
