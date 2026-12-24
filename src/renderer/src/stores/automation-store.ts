import { createBoundStore } from './create-store'
import type { TriageQueueItem } from '../../../shared/types'

export interface AutomationUiState {
  triageItems: TriageQueueItem[]
  automationActionCount: number
  snapshotRevision: number
  setTriageItems: (items: TriageQueueItem[]) => void
  setAutomationActionCount: (count: number) => void
  bumpAutomationRevision: () => void
  resetForTest: () => void
}

function createInitialAutomationState() {
  return {
    triageItems: [] as TriageQueueItem[],
    automationActionCount: 0,
    snapshotRevision: 0
  }
}

export const useAutomationStore = createBoundStore<AutomationUiState>((set) => ({
  ...createInitialAutomationState(),

  setTriageItems: (triageItems) => set({ triageItems }),

  setAutomationActionCount: (automationActionCount) => set({ automationActionCount }),

  bumpAutomationRevision: () =>
    set((state) => ({
      snapshotRevision: state.snapshotRevision + 1
    })),

  resetForTest: () => set(createInitialAutomationState())
}))
