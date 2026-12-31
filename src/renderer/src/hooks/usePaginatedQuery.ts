import { useCallback, useEffect, useRef, useState, type UIEvent } from 'react'

export interface PaginatedQueryPage<T, Extra = undefined> {
  items: T[]
  total: number
  hasMore: boolean
  nextOffset: number
  extra?: Extra
}

export interface UsePaginatedQueryOptions<T, Extra = undefined> {
  enabled: boolean
  remote: boolean
  query: string
  pageSize?: number
  debounceMs?: number
  /** String key representing all query inputs besides `query` (e.g. projectId, refreshNonce). */
  depsKey: string
  /** Filtered local array used when `remote` is false (e.g. SSR/unit tests without paginated IPC). */
  localItems: readonly T[]
  getId: (item: T) => string
  fetchPage: (params: {
    query: string
    limit: number
    offset: number
  }) => Promise<PaginatedQueryPage<T, Extra>>
}

export interface UsePaginatedQueryResult<T, Extra = undefined> {
  items: readonly T[]
  total: number
  hasMore: boolean
  loading: boolean
  loadingMore: boolean
  extra: Extra | undefined
  loadMore: () => Promise<void>
  onScroll: (e: UIEvent<HTMLElement>) => void
  removeItem: (id: string) => void
}

const DEFAULT_PAGE_SIZE = 20
const DEFAULT_DEBOUNCE_MS = 120

export function usePaginatedQuery<T, Extra = undefined>(
  options: UsePaginatedQueryOptions<T, Extra>
): UsePaginatedQueryResult<T, Extra> {
  const {
    enabled,
    remote,
    query,
    pageSize = DEFAULT_PAGE_SIZE,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    depsKey,
    localItems,
    getId,
    fetchPage
  } = options

  const fetchPageRef = useRef(fetchPage)
  fetchPageRef.current = fetchPage
  const getIdRef = useRef(getId)
  getIdRef.current = getId

  const [localVisibleCount, setLocalVisibleCount] = useState(pageSize)
  const [remoteState, setRemoteState] = useState<{
    items: T[]
    total: number
    hasMore: boolean
    nextOffset: number
    extra: Extra | undefined
    loading: boolean
    loadingMore: boolean
  }>({
    items: [],
    total: 0,
    hasMore: false,
    nextOffset: 0,
    extra: undefined,
    loading: false,
    loadingMore: false
  })
  const seqRef = useRef(0)

  useEffect(() => {
    if (!enabled) return
    if (!remote) {
      setLocalVisibleCount(pageSize)
      return
    }
    const seq = ++seqRef.current
    const trimmed = query.trim()
    const timer = setTimeout(() => {
      setRemoteState((prev) => ({ ...prev, loading: true, loadingMore: false }))
      void fetchPageRef
        .current({ query: trimmed, limit: pageSize, offset: 0 })
        .then((res) => {
          if (seq !== seqRef.current) return
          setRemoteState({
            items: res.items,
            total: res.total,
            hasMore: res.hasMore,
            nextOffset: res.nextOffset,
            extra: res.extra,
            loading: false,
            loadingMore: false
          })
        })
        .catch(() => {
          if (seq !== seqRef.current) return
          setRemoteState((prev) => ({ ...prev, loading: false, loadingMore: false }))
        })
    }, trimmed ? debounceMs : 0)
    return () => {
      clearTimeout(timer)
      seqRef.current++
    }
  }, [enabled, remote, query, depsKey, pageSize, debounceMs])

  const loadMore = useCallback(async () => {
    if (!remote) {
      setLocalVisibleCount((prev) => prev + pageSize)
      return
    }
    if (!remoteState.hasMore || remoteState.loading || remoteState.loadingMore) return
    const seq = seqRef.current
    setRemoteState((prev) => ({ ...prev, loadingMore: true }))
    try {
      const res = await fetchPageRef.current({
        query: query.trim(),
        limit: pageSize,
        offset: remoteState.nextOffset
      })
      if (seq !== seqRef.current) return
      setRemoteState((prev) => {
        const seen = new Set(prev.items.map((item) => getIdRef.current(item)))
        const appended = res.items.filter((item) => !seen.has(getIdRef.current(item)))
        return {
          items: [...prev.items, ...appended],
          total: res.total,
          hasMore: res.hasMore,
          nextOffset: res.nextOffset,
          extra: prev.extra ?? res.extra,
          loading: false,
          loadingMore: false
        }
      })
    } catch {
      if (seq === seqRef.current) {
        setRemoteState((prev) => ({ ...prev, loadingMore: false }))
      }
    }
  }, [remote, remoteState.hasMore, remoteState.loading, remoteState.loadingMore, remoteState.nextOffset, query, pageSize])

  const onScroll = useCallback(
    (e: UIEvent<HTMLElement>) => {
      const el = e.currentTarget
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 28) {
        void loadMore()
      }
    },
    [loadMore]
  )

  const removeItem = useCallback((id: string) => {
    setRemoteState((prev) => ({
      ...prev,
      items: prev.items.filter((item) => getIdRef.current(item) !== id),
      total: Math.max(0, prev.total - 1)
    }))
  }, [])

  return {
    items: remote ? remoteState.items : localItems.slice(0, localVisibleCount),
    total: remote ? remoteState.total : localItems.length,
    hasMore: remote ? remoteState.hasMore : localVisibleCount < localItems.length,
    loading: remote ? remoteState.loading : false,
    loadingMore: remote ? remoteState.loadingMore : false,
    extra: remote ? remoteState.extra : undefined,
    loadMore,
    onScroll,
    removeItem
  }
}
