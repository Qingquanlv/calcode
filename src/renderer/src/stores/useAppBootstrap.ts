import { useEffect, useRef } from 'react'
import type { BoardSnapshot, ElectronAPI, SessionRuntimeState } from '../../../shared/types'
import { applySessionUpdate } from '../utils/session-update'
import { findOpenTaskTabIdsClosedByAutomation } from '../utils/task-card-lifecycle'
import { useAutomationStore } from './automation-store'
import { useBoardStore } from './board-store'
import { useCalendarStore } from './calendar-store'
import { useChatStore } from './chat-store'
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
    board.setRows((rows) => applySessionUpdate(rows, state))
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
    useBoardStore.getState().invalidateBoard()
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
    useBoardStore.getState().invalidateBoard()
    const chat = useChatStore.getState()
    if (chat.openTaskTabIds.length > 0) {
      const openSet = new Set(chat.openTaskTabIds)
      const openRows = useBoardStore.getState().rows.filter((row) => openSet.has(row.rowId))
      const closedIds = findOpenTaskTabIdsClosedByAutomation(
        openRows,
        automation,
        new Set(chat.inspectedClosedTabIds)
      )
      if (closedIds.length > 0) {
        chat.closeTaskTabs(closedIds)
      }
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
