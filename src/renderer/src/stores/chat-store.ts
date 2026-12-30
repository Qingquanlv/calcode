import { createBoundStore } from './create-store'
import type {
  AttachedCalendarEventRef,
  CalendarEventItem,
  GanttRow
} from '../../../shared/types'
import { loadTaskViewState, saveTaskViewState } from '../utils/task-filters'
import type { ReconcileOpenTaskCardsResult } from '../utils/task-card-lifecycle'

export const MAX_CHAT_ATTACHMENTS = 6

export interface ChatDraftInjection {
  text: string
  nonce: number
  ephemeral?: boolean
}

export interface ChatUiState {
  isAssistantOpen: boolean
  openTaskTabIds: string[]
  activeTaskTabId: string
  /** Task tabs explicitly opened while already terminal for history inspection (session-only). */
  inspectedClosedTabIds: string[]
  attachedChatRows: GanttRow[]
  attachedChatEvents: AttachedCalendarEventRef[]
  chatDraftInjection: ChatDraftInjection | null
  setAssistantOpen: (open: boolean | ((prev: boolean) => boolean)) => void
  openTaskTab: (
    rowId: string,
    storage?: Storage | null,
    options?: { allowClosedInspection?: boolean }
  ) => void
  closeTaskTab: (rowId: string, storage?: Storage | null) => void
  closeTaskTabs: (rowIds: readonly string[], storage?: Storage | null) => void
  reconcileTaskTabs: (result: ReconcileOpenTaskCardsResult, storage?: Storage | null) => void
  setActiveTaskTabId: (tabId: string, storage?: Storage | null) => void
  setOpenTaskTabIds: (
    next: string[] | ((prev: string[]) => string[]),
    storage?: Storage | null
  ) => void
  attachRow: (
    row: GanttRow,
    options?: { openMainChat?: boolean; toggle?: boolean }
  ) => { capped: boolean }
  attachEvent: (
    ev: CalendarEventItem,
    options?: { openMainChat?: boolean; toggle?: boolean }
  ) => { capped: boolean }
  removeAttachedRow: (rowId: string) => void
  removeAttachedEvent: (eventId: string) => void
  clearChatAttachments: () => void
  restoreChatAttachments: (
    nextRows: GanttRow[],
    nextEvents: AttachedCalendarEventRef[]
  ) => void
  injectDraft: (
    text: string,
    opts?: { ephemeral?: boolean; openMainChat?: boolean }
  ) => void
  clearDraftInjection: () => void
  hydrateFromStorage: (storage?: Storage | null) => void
  resetForTest: () => void
}

let draftNonceSeq = 0

function nextDraftNonce(): number {
  const now = Date.now()
  draftNonceSeq = Math.max(draftNonceSeq + 1, now)
  return draftNonceSeq
}

function persistChatTabs(
  openTaskTabIds: string[],
  activeTaskTabId: string,
  storage?: Storage | null
): void {
  const existing = loadTaskViewState(storage)
  saveTaskViewState(
    {
      tools: existing.tools,
      statuses: existing.statuses,
      priorities: existing.priorities,
      sources: existing.sources,
      sortBy: existing.sortBy,
      openTaskTabIds,
      activeTaskTabId
    },
    storage
  )
}

function createInitialChatState(storage?: Storage | null) {
  const persisted = loadTaskViewState(storage)
  return {
    isAssistantOpen: true,
    openTaskTabIds: persisted.openTaskTabIds,
    activeTaskTabId: persisted.activeTaskTabId,
    inspectedClosedTabIds: [] as string[],
    attachedChatRows: [] as GanttRow[],
    attachedChatEvents: [] as AttachedCalendarEventRef[],
    chatDraftInjection: null as ChatDraftInjection | null
  }
}

export const useChatStore = createBoundStore<ChatUiState>((set, get) => ({
  ...createInitialChatState(),

  setAssistantOpen: (open) =>
    set((state) => ({
      isAssistantOpen: typeof open === 'function' ? open(state.isAssistantOpen) : open
    })),

  openTaskTab: (rowId, storage, options) => {
    const prev = get().openTaskTabIds
    const nextTabs = prev.includes(rowId) ? prev : [...prev, rowId]
    const prevInspected = get().inspectedClosedTabIds
    const nextInspected = options?.allowClosedInspection
      ? prevInspected.includes(rowId)
        ? prevInspected
        : [...prevInspected, rowId]
      : prevInspected.filter((id) => id !== rowId)
    set({
      openTaskTabIds: nextTabs,
      activeTaskTabId: rowId,
      inspectedClosedTabIds: nextInspected,
      isAssistantOpen: true
    })
    persistChatTabs(nextTabs, rowId, storage)
  },

  closeTaskTab: (rowId, storage) => {
    get().closeTaskTabs([rowId], storage)
  },

  closeTaskTabs: (rowIds, storage) => {
    if (rowIds.length === 0) return
    const removeSet = new Set(rowIds)
    const prev = get().openTaskTabIds
    const nextTabs = prev.filter((id) => !removeSet.has(id))
    if (nextTabs.length === prev.length) return
    let nextActive = get().activeTaskTabId
    if (nextActive !== 'main' && removeSet.has(nextActive)) {
      const idx = prev.indexOf(nextActive)
      const surviving = new Set(nextTabs)
      let fallback: string | null = null
      if (idx >= 0) {
        for (let i = idx + 1; i < prev.length; i++) {
          if (surviving.has(prev[i])) {
            fallback = prev[i]
            break
          }
        }
        if (!fallback) {
          for (let i = idx - 1; i >= 0; i--) {
            if (surviving.has(prev[i])) {
              fallback = prev[i]
              break
            }
          }
        }
      }
      nextActive = fallback ?? nextTabs[0] ?? 'main'
    }
    const nextInspected = get().inspectedClosedTabIds.filter((id) => !removeSet.has(id))
    set({
      openTaskTabIds: nextTabs,
      activeTaskTabId: nextActive,
      inspectedClosedTabIds: nextInspected
    })
    persistChatTabs(nextTabs, nextActive, storage)
  },

  reconcileTaskTabs: (result, storage) => {
    if (!result.changed) return
    const prev = get()
    const nextInspected = Array.from(result.nextInspectedClosedTabIds)
    const tabsChanged =
      result.nextOpenTaskTabIds.length !== prev.openTaskTabIds.length ||
      result.nextOpenTaskTabIds.some((id, i) => prev.openTaskTabIds[i] !== id)
    const activeChanged = result.nextActiveTaskTabId !== prev.activeTaskTabId
    set({
      openTaskTabIds: result.nextOpenTaskTabIds,
      activeTaskTabId: result.nextActiveTaskTabId,
      inspectedClosedTabIds: nextInspected
    })
    if (tabsChanged || activeChanged) {
      persistChatTabs(result.nextOpenTaskTabIds, result.nextActiveTaskTabId, storage)
    }
  },

  setActiveTaskTabId: (activeTaskTabId, storage) => {
    set({ activeTaskTabId })
    persistChatTabs(get().openTaskTabIds, activeTaskTabId, storage)
  },

  setOpenTaskTabIds: (next, storage) => {
    const nextTabs = typeof next === 'function' ? next(get().openTaskTabIds) : next
    const valid = new Set(nextTabs)
    const nextInspected = get().inspectedClosedTabIds.filter((id) => valid.has(id))
    set({ openTaskTabIds: nextTabs, inspectedClosedTabIds: nextInspected })
    persistChatTabs(nextTabs, get().activeTaskTabId, storage)
  },

  attachRow: (row, options) => {
    const state = get()
    const exists = state.attachedChatRows.some((r) => r.rowId === row.rowId)
    if (exists) {
      const nextRows = options?.toggle
        ? state.attachedChatRows.filter((r) => r.rowId !== row.rowId)
        : state.attachedChatRows.map((r) => (r.rowId === row.rowId ? row : r))
      set({
        attachedChatRows: nextRows,
        ...(options?.openMainChat ? { activeTaskTabId: 'main', isAssistantOpen: true } : {})
      })
      if (options?.openMainChat) persistChatTabs(state.openTaskTabIds, 'main')
      return { capped: false }
    }
    if (state.attachedChatRows.length + state.attachedChatEvents.length >= MAX_CHAT_ATTACHMENTS) {
      return { capped: true }
    }
    set({
      attachedChatRows: [...state.attachedChatRows, row],
      ...(options?.openMainChat ? { activeTaskTabId: 'main', isAssistantOpen: true } : {})
    })
    if (options?.openMainChat) persistChatTabs(state.openTaskTabIds, 'main')
    return { capped: false }
  },

  attachEvent: (ev, options) => {
    const ref: AttachedCalendarEventRef = {
      eventId: ev.eventId,
      title: ev.title,
      projectName: ev.projectName ?? undefined,
      startAt: ev.startAt,
      endAt: ev.endAt,
      allDay: ev.allDay,
      calendarName: ev.calendarName,
      notes: ev.notes
    }
    const state = get()
    const exists = state.attachedChatEvents.some((e) => e.eventId === ev.eventId)
    if (exists) {
      const nextEvents = options?.toggle
        ? state.attachedChatEvents.filter((e) => e.eventId !== ev.eventId)
        : state.attachedChatEvents.map((e) => (e.eventId === ev.eventId ? ref : e))
      set({
        attachedChatEvents: nextEvents,
        ...(options?.openMainChat ? { activeTaskTabId: 'main', isAssistantOpen: true } : {})
      })
      if (options?.openMainChat) persistChatTabs(state.openTaskTabIds, 'main')
      return { capped: false }
    }
    if (state.attachedChatRows.length + state.attachedChatEvents.length >= MAX_CHAT_ATTACHMENTS) {
      return { capped: true }
    }
    set({
      attachedChatEvents: [...state.attachedChatEvents, ref],
      ...(options?.openMainChat ? { activeTaskTabId: 'main', isAssistantOpen: true } : {})
    })
    if (options?.openMainChat) persistChatTabs(state.openTaskTabIds, 'main')
    return { capped: false }
  },

  removeAttachedRow: (rowId) =>
    set((state) => ({
      attachedChatRows: state.attachedChatRows.filter((r) => r.rowId !== rowId)
    })),

  removeAttachedEvent: (eventId) =>
    set((state) => ({
      attachedChatEvents: state.attachedChatEvents.filter((e) => e.eventId !== eventId)
    })),

  clearChatAttachments: () =>
    set({
      attachedChatRows: [],
      attachedChatEvents: []
    }),

  restoreChatAttachments: (nextRows, nextEvents) => {
    const uniqueRows = Array.from(new Map(nextRows.map((r) => [r.rowId, r])).values())
    const uniqueEvents = Array.from(new Map(nextEvents.map((e) => [e.eventId, e])).values())
    const cappedRows = uniqueRows.slice(0, MAX_CHAT_ATTACHMENTS)
    const remaining = Math.max(0, MAX_CHAT_ATTACHMENTS - cappedRows.length)
    set({
      attachedChatRows: cappedRows,
      attachedChatEvents: uniqueEvents.slice(0, remaining)
    })
  },

  injectDraft: (text, opts) => {
    set({
      chatDraftInjection: {
        text,
        nonce: nextDraftNonce(),
        ephemeral: opts?.ephemeral
      },
      ...(opts?.openMainChat ? { activeTaskTabId: 'main', isAssistantOpen: true } : {})
    })
    if (opts?.openMainChat) persistChatTabs(get().openTaskTabIds, 'main')
  },

  clearDraftInjection: () => set({ chatDraftInjection: null }),

  hydrateFromStorage: (storage) => {
    const persisted = loadTaskViewState(storage)
    set({
      openTaskTabIds: persisted.openTaskTabIds,
      activeTaskTabId: persisted.activeTaskTabId
    })
  },

  resetForTest: () => set(createInitialChatState(null))
}))
