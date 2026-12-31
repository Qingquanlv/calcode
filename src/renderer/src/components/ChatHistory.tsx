import { t } from '../../../shared/i18n'
import { memo, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown, X } from 'lucide-react'
import { appendChatDraft } from '../utils/chat-draft'
import { computePrependedScrollTop } from '../utils/chat-history'
import { isRemoteRendererMode } from './useTaskChatImages'

const DRAWER_SCROLL_STORAGE_KEY = 'calcode:detail-drawer-scroll'
const MAX_SCROLL_ENTRIES = 100

interface SavedScrollPosition {
  scrollTop: number
  atBottom: boolean
  firstTurn?: number
}

function loadScrollMap(): Record<string, SavedScrollPosition> {
  try {
    const raw = window.localStorage.getItem(DRAWER_SCROLL_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, SavedScrollPosition>
    }
    return {}
  } catch {
    return {}
  }
}

function saveRowScrollPosition(rowId: string, pos: SavedScrollPosition): void {
  try {
    const map = loadScrollMap()
    delete map[rowId]
    map[rowId] = pos
    const keys = Object.keys(map)
    if (keys.length > MAX_SCROLL_ENTRIES) {
      for (const k of keys.slice(0, keys.length - MAX_SCROLL_ENTRIES)) {
        delete map[k]
      }
    }
    window.localStorage.setItem(DRAWER_SCROLL_STORAGE_KEY, JSON.stringify(map))
  } catch {
    // ignore storage quota errors
  }
}

function getRowScrollPosition(rowId: string): SavedScrollPosition | null {
  const map = loadScrollMap()
  const entry = map[rowId]
  if (!entry || typeof entry.scrollTop !== 'number' || typeof entry.atBottom !== 'boolean') {
    return null
  }
  return entry
}

// Pixel offsets are relative to the first rendered turn. Legacy saved
// positions predate paging and therefore refer to the entire conversation.
export function savedFirstTurn(rowId: string): number | null {
  const saved = getRowScrollPosition(rowId)
  if (!saved || saved.atBottom) return null
  const start = saved.firstTurn ?? 0
  return Number.isSafeInteger(start) && start >= 0 ? start : 0
}

// Follow replies only while the reader is at the bottom. Persist on tab changes,
// not on every scroll event or every token in a streaming response.
export const ChatHistory = memo(function ChatHistory({
  active,
  sending,
  rowId,
  firstTurn,
  onReachStart,
  scrollContextKey,
  prependAnchorKey,
  tailAnchorKey,
  className,
  children
}: {
  active: boolean
  sending: boolean
  rowId?: string
  firstTurn?: number
  onReachStart?: () => void
  scrollContextKey?: string
  prependAnchorKey?: string
  tailAnchorKey?: string
  className: string
  children: ReactNode
}) {
  const firstTurnRef = useRef(firstTurn)
  firstTurnRef.current = firstTurn
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const position = useRef<SavedScrollPosition>({ atBottom: true, scrollTop: 0 })
  const contextScrollMap = useRef<Map<string, SavedScrollPosition>>(new Map())
  const lastMetrics = useRef<{
    contextKey?: string
    prependAnchorKey?: string
    tailAnchorKey?: string
    scrollHeight: number
    scrollTop: number
  }>({ scrollHeight: 0, scrollTop: 0 })
  const [showJump, setShowJump] = useState(false)
  const wasSending = useRef(sending)

  const jumpToLatest = () => {
    const el = viewport.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    position.current = { atBottom: true, scrollTop: el.scrollTop }
    lastMetrics.current.scrollHeight = el.scrollHeight
    lastMetrics.current.scrollTop = el.scrollTop
    setShowJump(false)
  }

  useLayoutEffect(() => {
    const el = viewport.current
    const body = content.current
    if (!active || !el || !body) return
    const saved = rowId
      ? getRowScrollPosition(rowId)
      : scrollContextKey
        ? contextScrollMap.current.get(scrollContextKey)
        : position.current
    if (saved && !saved.atBottom) {
      el.scrollTop = saved.scrollTop
      position.current = saved
      setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight > 24)
    } else {
      jumpToLatest()
    }
    lastMetrics.current = {
      contextKey: scrollContextKey,
      prependAnchorKey,
      tailAnchorKey,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop
    }
    const observer = new ResizeObserver(() => {
      if (!el.clientHeight) return
      if (position.current.atBottom) el.scrollTop = el.scrollHeight
      lastMetrics.current.scrollHeight = el.scrollHeight
      lastMetrics.current.scrollTop = el.scrollTop
      setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight > 24)
    })
    observer.observe(el)
    observer.observe(body)
    return () => {
      observer.disconnect()
      if (rowId) {
        saveRowScrollPosition(rowId, { ...position.current, firstTurn: firstTurnRef.current })
      } else if (scrollContextKey) {
        contextScrollMap.current.delete(scrollContextKey)
        contextScrollMap.current.set(scrollContextKey, position.current)
        if (contextScrollMap.current.size > 20) {
          const oldestKey = contextScrollMap.current.keys().next().value
          if (oldestKey !== undefined) contextScrollMap.current.delete(oldestKey)
        }
      }
    }
  }, [active, rowId, scrollContextKey])

  // Keep the reader anchored on the same message when older history is prepended above the viewport.
  useLayoutEffect(() => {
    const el = viewport.current
    if (!active || !el) return
    const prev = lastMetrics.current
    const isPrepend =
      prev.contextKey === scrollContextKey &&
      Boolean(prev.prependAnchorKey) &&
      Boolean(prependAnchorKey) &&
      prev.prependAnchorKey !== prependAnchorKey &&
      prev.tailAnchorKey === tailAnchorKey
    if (isPrepend && el.scrollHeight > prev.scrollHeight) {
      const nextTop = computePrependedScrollTop(prev.scrollTop, prev.scrollHeight, el.scrollHeight)
      el.scrollTop = nextTop
      const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
      position.current = { atBottom, scrollTop: el.scrollTop }
      setShowJump(!atBottom)
    }
    lastMetrics.current = {
      contextKey: scrollContextKey,
      prependAnchorKey,
      tailAnchorKey,
      scrollHeight: el.scrollHeight,
      scrollTop: el.scrollTop
    }
  }, [active, scrollContextKey, prependAnchorKey, tailAnchorKey])

  useLayoutEffect(() => {
    if (sending && !wasSending.current) jumpToLatest()
    wasSending.current = sending
  }, [sending])

  return (
    <div className="relative flex-1 min-h-0">
      <div
        ref={viewport}
        className="chat-viewport h-full overflow-y-auto overscroll-contain select-text"
        onScroll={e => {
          const el = e.currentTarget
          if (!active || !el.clientHeight) return
          const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 24
          if (!atBottom && el.scrollTop <= 80 && el.scrollTop < position.current.scrollTop) onReachStart?.()
          position.current = { atBottom, scrollTop: el.scrollTop }
          lastMetrics.current.scrollHeight = el.scrollHeight
          lastMetrics.current.scrollTop = el.scrollTop
          setShowJump(!atBottom)
        }}
      >
        <div ref={content} className={className}>{children}</div>
      </div>
      {active && showJump && (
        <button
          type="button"
          className={`absolute bottom-3 rounded-full border border-[#DEE0E3] shadow-sm bg-white text-[#646A73] hover:text-[#245BDB] p-1.5 cursor-pointer ${
            isRemoteRendererMode() ? 'right-3' : 'left-1/2 -translate-x-1/2'
          }`}
          title={t('回到最新消息')}
          aria-label={t('回到最新消息')}
          onClick={jumpToLatest}
        >
          <ArrowDown className="w-4 h-4" />
        </button>
      )}
    </div>
  )
})

// Failed requests must never replace or silently merge into a newer draft.
export function useDraftRecovery(inputText: string | (() => string), editDraft: (text: string) => void) {
  const [failedDrafts, setFailedDrafts] = useState<string[]>([])
  const clearFailedDrafts = useCallback(() => setFailedDrafts([]), [])
  const recoverDraft = (text: string, current: string | undefined) => {
    if (current === '') editDraft(text)
    else setFailedDrafts(prev => prev.includes(text) ? prev : [...prev, text])
  }
  const getCurrentText = () => (typeof inputText === 'function' ? inputText() : inputText)
  const unsentMessages = failedDrafts.map((draft, index) => {
    const currentText = getCurrentText()
    return (
      <div key={index} className="flex items-center gap-2 rounded-lg border border-[#DEE0E3] px-2.5 py-2 text-[11px]">
        <span title={draft} className="flex-1 truncate text-[#646A73]">{t('未发送 · {0}', draft)}</span>
        <button
          type="button"
          className="text-[#245BDB] hover:underline cursor-pointer"
          onClick={() => {
            const liveText = getCurrentText()
            editDraft(appendChatDraft(liveText, draft))
            setFailedDrafts(prev => prev.filter(item => item !== draft))
          }}
        >
          {currentText.trim() ? t('追加到草稿') : t('重新编辑')}
        </button>
        <button type="button" aria-label={t('丢弃未发送内容')} className="cursor-pointer text-[#8F959E]"
          onClick={() => setFailedDrafts(prev => prev.filter(item => item !== draft))}>
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    )
  })
  return { recoverDraft, unsentMessages, clearFailedDrafts }
}
