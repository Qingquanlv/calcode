import { createBoundStore, resolveWindowApi } from './create-store'
import type { AppSettings, ElectronAPI, SettingsPatch } from '../../../shared/types'
import { useBoardStore } from './board-store'

export type SettingsSection = 'agents' | 'providers' | 'budget' | 'notification' | 'calendar' | 'workers' | 'remote'

type SettingsApiLike = Partial<Pick<ElectronAPI, 'getSettings' | 'saveSettings'>>

const resolveApi = (override?: SettingsApiLike): SettingsApiLike | undefined => resolveWindowApi(override)

export interface SettingsUiState {
  settings: AppSettings | null
  settingsRevision: number
  loading: boolean
  isSettingsOpen: boolean
  initialSection: SettingsSection
  loadSettings: (api?: SettingsApiLike) => Promise<AppSettings | null>
  saveSettings: (patch: SettingsPatch, api?: SettingsApiLike) => Promise<AppSettings>
  applySettingsUpdate: (
    next: AppSettings,
    options?: { bumpRevision?: boolean; invalidateBoard?: boolean }
  ) => void
  bumpSettingsRevision: () => void
  openSettings: (section?: SettingsSection) => void
  closeSettings: () => void
  resetForTest: () => void
}

function createInitialSettingsState() {
  return {
    settings: null as AppSettings | null,
    settingsRevision: 0,
    loading: false,
    isSettingsOpen: false,
    initialSection: 'agents' as SettingsSection
  }
}

export const useSettingsStore = createBoundStore<SettingsUiState>((set) => ({
  ...createInitialSettingsState(),

  loadSettings: async (apiOverride) => {
    const api = resolveApi(apiOverride)
    if (!api?.getSettings) return null
    set({ loading: true })
    try {
      const settings = await api.getSettings()
      set({ settings, loading: false })
      return settings
    } catch (err) {
      set({ loading: false })
      throw err
    }
  },

  saveSettings: async (patch, apiOverride) => {
    const api = resolveApi(apiOverride)
    if (!api?.saveSettings) {
      throw new Error('Settings API is not available')
    }
    const saved = await api.saveSettings(patch)
    set((state) => ({
      settings: saved,
      settingsRevision: state.settingsRevision + 1
    }))
    if (patch.agentModes !== undefined) {
      useBoardStore.getState().invalidateBoard()
    }
    return saved
  },

  applySettingsUpdate: (next, options) => {
    const bumpRevision = options?.bumpRevision ?? true
    set((state) => ({
      settings: next,
      settingsRevision: bumpRevision ? state.settingsRevision + 1 : state.settingsRevision
    }))
    if (options?.invalidateBoard) {
      useBoardStore.getState().invalidateBoard()
    }
  },

  bumpSettingsRevision: () =>
    set((state) => ({
      settingsRevision: state.settingsRevision + 1
    })),

  openSettings: (section = 'agents') =>
    set({
      initialSection: section,
      isSettingsOpen: true
    }),

  closeSettings: () =>
    set({
      isSettingsOpen: false
    }),

  resetForTest: () => set(createInitialSettingsState())
}))
