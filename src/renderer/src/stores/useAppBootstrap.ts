import { useEffect, useRef } from 'react'
import type { BoardSnapshot, ElectronAPI, SessionRuntimeState } from '../../../shared/types'
import { useAutomationStore } from './automation-store'
import { useBoardStore } from './board-store'
import { useCalendarStore } from './calendar-store'
import { resolveWindowApi } from './create-store'
import { useSettingsStore } from './settings-store'

export interface AppBootstrapOptions {
  api?: Partial<ElectronAPI>
  getTimeWindow?: () => { rangeStart: number; rangeEnd: number } | undefined
  onBoardSnapshot?: (snapshot: BoardSnapshot) => void
}

const resolveApi = (override?: Partial<ElectronAPI>): Partial<ElectronAPI> | undefined =>
  resolveWindowApi(override)

export function mountAppBootstrap(options: AppBootstrapOptions = {}): () => void {
  const api = resolveApi(options.api)
  if (!api) return () => {}

  const unsubscribers: Array<() => void> = []

  // Initial settings hydrate (best effort)
  void useSettingsStore.getState().loadSettings(api).catch(() => {
    /* Individual views can still load or retry settings. */
  })

  // Board push subscription
  const unsubBoard = api.onBoardUpdated?.((snapshot) => {
    const currentWindow = options.getTimeWindow?.()
    if (
      currentWindow &&
      (snapshot.window.start !== currentWindow.rangeStart ||
        snapshot.window.end !== currentWindow.rangeEnd)
    ) {
      return
    }
    if (options.onBoardSnapshot) {
      options.onBoardSnapshot(snapshot)
    } else {
      useBoardStore.getState().applySnapshot(snapshot)
    }
  })
  if (unsubBoard) unsubscribers.push(unsubBoard)

  // Real-time SessionWatcher updates
  const unsubSession = api.onSessionUpdated?.((state: SessionRuntimeState) => {
    const board = useBoardStore.getState()
    const archived = state.archived || state.status === 'completed'
    if (
      board.rows.some(
        (row) =>
          row.tool === state.tool &&
          row.sessionId === state.sessionId &&
          row.completion !== 'local' &&
          (row.completion === 'native') !== archived
      )
    ) {
      board.invalidateBoard()
      return
    }
    board.setRows((prevRows) => {
      let changed = false
      const nextRows = prevRows.map((row) => {
        if (row.tool !== state.tool || row.sessionId !== state.sessionId) {
          return row
        }
        if (row.completion === 'local') return row
        changed = true
        const summaryStillValid =
          row.summary && row.summary.lastMessageTs === state.lastMessageTs
            ? row.summary
            : null
        return {
          ...row,
          lastMessageTs: state.lastMessageTs,
          status: state.status,
          turns: state.turns,
          startedAt: state.startedAt,
          endedAt: state.endedAt,
          sessionTitle: state.title || row.sessionTitle,
          summary: summaryStillValid
        }
      })
      return changed ? nextRows : prevRows
    })
  })
  if (unsubSession) unsubscribers.push(unsubSession)

  // Menu / shortcut open settings
  const unsubOpenSettings = api.onOpenSettings?.(() => {
    useSettingsStore.getState().openSettings()
  })
  if (unsubOpenSettings) unsubscribers.push(unsubOpenSettings)

  // Automation action badge + updates
  const refreshAutomationActionCount = () => {
    void api.getAutomationActionCount
      ?.()
      .then((count) => {
        useAutomationStore.getState().setAutomationActionCount(count)
      })
      .catch(() => {
        /* The badge is optional. */
      })
  }
  refreshAutomationActionCount()

  const unsubAutomation = api.onAutomationUpdated?.(() => {
    refreshAutomationActionCount()
    useAutomationStore.getState().bumpAutomationRevision()
    useCalendarStore.getState().bumpCalendarRefresh()
  })
  if (unsubAutomation) unsubscribers.push(unsubAutomation)

  // Main chat updates invalidate board
  const unsubChat = api.onTaskChatUpdated?.(() => {
    useBoardStore.getState().invalidateBoard()
  })
  if (unsubChat) unsubscribers.push(unsubChat)

  // Calendar automation runtime updates
  const unsubExecution = api.onCalendarAutomationUpdated?.((automation) => {
    useAutomationStore.getState().bumpAutomationRevision()
    useCalendarStore.getState().bumpCalendarRefresh()
    if (automation.status === 'created') {
      useBoardStore.getState().invalidateBoard()
    }
  })
  if (unsubExecution) unsubscribers.push(unsubExecution)

  return () => {
    for (const unsub of unsubscribers) {
      unsub()
    }
  }
}

export function useAppBootstrap(options: Omit<AppBootstrapOptions, 'api'> = {}): void {
  const optionsRef = useRef(options)
  optionsRef.current = options

  useEffect(() => {
    return mountAppBootstrap({
      getTimeWindow: () => optionsRef.current.getTimeWindow?.(),
      onBoardSnapshot: (snap) => {
        if (optionsRef.current.onBoardSnapshot) {
          optionsRef.current.onBoardSnapshot(snap)
        } else {
          useBoardStore.getState().applySnapshot(snap)
        }
      }
    })
  }, [])
}
