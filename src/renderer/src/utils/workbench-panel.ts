import { t } from '../../../shared/i18n'

export type PanelTab = 'chat' | 'inbox' | 'source' | 'side'

export type PanelThreadId = 'main' | `tag:${string}` | `task:${string}`

export interface PanelRoute {
  tab: PanelTab
  threadId: PanelThreadId
  reviewKey: string | null
  windowId: string | null
  sourceRowId?: string | null
  scrollTop?: number
}

export interface PanelState {
  open: boolean
  widthPx: number
  current: PanelRoute
  backStack: PanelRoute[]
  staleSelectionNotice: string | null
}

export type PanelAction =
  | { type: 'toggle_open' }
  | { type: 'set_open'; open: boolean }
  | { type: 'set_width'; widthPx: number; viewportWidth?: number }
  | { type: 'reset_width' }
  | { type: 'open_inbox'; windowId?: string | null }
  | { type: 'open_chat'; threadId: PanelThreadId }
  | { type: 'open_review'; threadId: PanelThreadId; reviewKey: string; windowId?: string | null }
  | { type: 'push_source'; sourceRowId: string; scrollTop?: number }
  | { type: 'push_side'; scrollTop?: number }
  | { type: 'pop_detail' }
  | { type: 'reconcile_available'; validReviewKeys: ReadonlySet<string>; validThreadIds: ReadonlySet<string> }
  | { type: 'clear_stale_notice' }

export const DEFAULT_PANEL_WIDTH = 380
export const MIN_PANEL_WIDTH = 312
export const MIN_MAIN_WORKSPACE_WIDTH = 520

export function clampPanelWidth(requestedPx: number, viewportWidth = 1280): number {
  const safeViewport = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280
  const maxByRatio = Math.floor(safeViewport * 0.44)
  const maxByWorkspace = Math.max(MIN_PANEL_WIDTH, safeViewport - MIN_MAIN_WORKSPACE_WIDTH)
  const maxWidth = Math.max(MIN_PANEL_WIDTH, Math.min(maxByRatio, maxByWorkspace))
  const numeric = Number.isFinite(requestedPx) ? Math.round(requestedPx) : DEFAULT_PANEL_WIDTH
  return Math.max(MIN_PANEL_WIDTH, Math.min(maxWidth, numeric))
}

export function createInitialPanelState(opts?: {
  open?: boolean
  widthPx?: number
  viewportWidth?: number
}): PanelState {
  return {
    open: opts?.open ?? true,
    widthPx: clampPanelWidth(opts?.widthPx ?? DEFAULT_PANEL_WIDTH, opts?.viewportWidth),
    current: {
      tab: 'chat',
      threadId: 'main',
      reviewKey: null,
      windowId: null,
      sourceRowId: null,
      scrollTop: 0
    },
    backStack: [],
    staleSelectionNotice: null
  }
}

export function reducePanel(state: PanelState, action: PanelAction): PanelState {
  switch (action.type) {
    case 'toggle_open':
      return { ...state, open: !state.open }
    case 'set_open':
      return { ...state, open: action.open }
    case 'set_width':
      return { ...state, widthPx: clampPanelWidth(action.widthPx, action.viewportWidth) }
    case 'reset_width':
      return { ...state, widthPx: DEFAULT_PANEL_WIDTH }
    case 'open_inbox':
      return {
        ...state,
        open: true,
        backStack: [],
        staleSelectionNotice: null,
        current: {
          ...state.current,
          tab: 'inbox',
          windowId: action.windowId ?? state.current.windowId
        }
      }
    case 'open_chat':
      return {
        ...state,
        open: true,
        backStack: [],
        staleSelectionNotice: null,
        current: {
          tab: 'chat',
          threadId: action.threadId,
          reviewKey: null,
          windowId: state.current.windowId,
          sourceRowId: null,
          scrollTop: 0
        }
      }
    case 'open_review':
      return {
        ...state,
        open: true,
        backStack: [],
        staleSelectionNotice: null,
        current: {
          tab: 'chat',
          threadId: action.threadId,
          reviewKey: action.reviewKey,
          windowId: action.windowId ?? state.current.windowId,
          sourceRowId: null,
          scrollTop: 0
        }
      }
    case 'push_source': {
      const savedCurrent: PanelRoute = {
        ...state.current,
        scrollTop: action.scrollTop ?? state.current.scrollTop ?? 0
      }
      return {
        ...state,
        open: true,
        backStack: [...state.backStack, savedCurrent],
        current: {
          ...state.current,
          tab: 'source',
          sourceRowId: action.sourceRowId,
          scrollTop: 0
        }
      }
    }
    case 'push_side': {
      const savedCurrent: PanelRoute = {
        ...state.current,
        scrollTop: action.scrollTop ?? state.current.scrollTop ?? 0
      }
      return {
        ...state,
        open: true,
        backStack: [...state.backStack, savedCurrent],
        current: {
          ...state.current,
          tab: 'side',
          scrollTop: 0
        }
      }
    }
    case 'pop_detail': {
      if (state.backStack.length === 0) {
        if (state.current.tab === 'source' || state.current.tab === 'side') {
          return {
            ...state,
            current: { ...state.current, tab: 'chat', sourceRowId: null }
          }
        }
        return state
      }
      const nextStack = state.backStack.slice(0, -1)
      const previous = state.backStack[state.backStack.length - 1]
      return {
        ...state,
        backStack: nextStack,
        current: previous
      }
    }
    case 'reconcile_available': {
      const reviewMissing =
        state.current.reviewKey !== null && !action.validReviewKeys.has(state.current.reviewKey)
      const threadMissing = !action.validThreadIds.has(state.current.threadId)
      if (!reviewMissing && !threadMissing) {
        return state.staleSelectionNotice ? { ...state, staleSelectionNotice: null } : state
      }
      return {
        ...state,
        staleSelectionNotice: t('当前选中项已不在最新列表中，已为你保留现场，可自行切换')
      }
    }
    case 'clear_stale_notice':
      return { ...state, staleSelectionNotice: null }
    default:
      return state
  }
}
