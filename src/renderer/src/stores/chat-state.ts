import type { ElectronAPI, TaskChatState } from '../../../shared/types'
import { createBoundStore } from './create-store'

type States = Record<string, TaskChatState>
const states = createBoundStore<{ all: States; attention: States }>(() => ({ all: {}, attention: {} }))

function requiresInput(state: TaskChatState) {
  return state === 'question' || state === 'error'
}

export function isChatStateBusy(state: TaskChatState): boolean {
  return (
    state === 'queued' ||
    state === 'thinking' ||
    state === 'compacting' ||
    state === 'tool' ||
    state === 'streaming'
  )
}

// Streaming and intermediate tool phases must not rebuild every calendar window.
export function useChatAttention() {
  return states(snapshot => snapshot.attention)
}

export function useChatState(thread = 'main') {
  return states(snapshot => snapshot.all[thread] ?? 'idle')
}

export function connectChatStates(api: Pick<ElectronAPI, 'getTaskChatStates' | 'onTaskChatState'>) {
  let mounted = true
  let pending: Record<string, TaskChatState> | null = {}
  const unsubscribe = api.onTaskChatState?.((thread, state) => {
    if (pending) pending[thread] = state
    states.setState(prev => {
      if (prev.all[thread] === state) return prev
      let attention = prev.attention
      if (requiresInput(state)) attention = { ...attention, [thread]: state }
      else if (attention[thread]) {
        attention = { ...attention }
        delete attention[thread]
      }
      return { all: { ...prev.all, [thread]: state }, attention }
    })
  })
  void api.getTaskChatStates?.().then(snapshot => {
    // A turn may have started or finished while the initial snapshot crossed IPC.
    if (mounted) {
      const all = { ...snapshot, ...pending }
      const attention = Object.fromEntries(Object.entries(all).filter(([, state]) => requiresInput(state)))
      states.setState({ all, attention })
    }
  }).catch(() => {
    // Live notifications remain authoritative even if startup was interrupted.
  }).finally(() => { pending = null })
  return () => {
    mounted = false
    unsubscribe?.()
  }
}
