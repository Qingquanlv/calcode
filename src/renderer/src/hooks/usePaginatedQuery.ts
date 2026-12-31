import { useCallback, useEffect, useRef, useState } from 'react'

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
  page: number
  totalPages: number
  canPrev: boolean
  canNext: boolean
  loading: boolean
  extra: Extra | undefined
  prevPage: () => void
  nextPage: () => void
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

  const trimmedQuery = query.trim()
  const scopeKey = `${enabled ? 1 : 0}\0${remote ? 1 : 0}\0${trimmedQuery}\0${depsKey}\0${pageSize}`
  const [pageState, setPageState] = useState<{ scope: string; page: number }>({
    scope: scopeKey,
    page: 1
  })
  const currentPage = pageState.scope === scopeKey ? pageState.page : 1

  const [remoteState, setRemoteState] = useState<{
    items: T[]
    total: number
    hasMore: boolean
    extra: Extra | undefined
    loading: boolean
  }>({
    items: [],
    total: 0,
    hasMore: false,
    extra: undefined,
    loading: false
  })
  const seqRef = useRef(0)
  const prevQueryRef = useRef(trimmedQuery)

  useEffect(() => {
    const queryChanged = prevQueryRef.current !== trimmedQuery
    prevQueryRef.current = trimmedQuery
    if (!enabled || !remote) return

    const seq = ++seqRef.current
    const offset = (currentPage - 1) * pageSize
    const delay = queryChanged && trimmedQuery ? debounceMs : 0
    const timer = setTimeout(() => {
      setRemoteState((prev) => ({ ...prev, loading: true }))
      void fetchPageRef
        .current({ query: trimmedQuery, limit: pageSize, offset })
        .then((res) => {
          if (seq !== seqRef.current) return
          setRemoteState({
            items: res.items,
            total: res.total,
            hasMore: res.hasMore,
            extra: res.extra,
            loading: false
          })
        })
        .catch(() => {
          if (seq !== seqRef.current) return
          setRemoteState((prev) => ({ ...prev, loading: false }))
        })
    }, delay)
    return () => {
      clearTimeout(timer)
      seqRef.current++
    }
  }, [enabled, remote, trimmedQuery, depsKey, pageSize, currentPage, debounceMs])

  const total = remote ? remoteState.total : localItems.length
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const safePage = Math.min(currentPage, totalPages)
  const loading = remote ? remoteState.loading : false
  const canPrev = safePage > 1 && !loading
  const canNext = (remote ? remoteState.hasMore : safePage < totalPages) && !loading

  const prevPage = useCallback(() => {
    if (!canPrev) return
    setPageState({ scope: scopeKey, page: safePage - 1 })
  }, [canPrev, scopeKey, safePage])

  const nextPage = useCallback(() => {
    if (!canNext) return
    setPageState({ scope: scopeKey, page: safePage + 1 })
  }, [canNext, scopeKey, safePage])

  const removeItem = useCallback((id: string) => {
    setRemoteState((prev) => ({
      ...prev,
      items: prev.items.filter((item) => getIdRef.current(item) !== id),
      total: Math.max(0, prev.total - 1)
    }))
  }, [])

  const localStart = (safePage - 1) * pageSize
  return {
    items: remote ? remoteState.items : localItems.slice(localStart, localStart + pageSize),
    total,
    page: safePage,
    totalPages,
    canPrev,
    canNext,
    loading,
    extra: remote ? remoteState.extra : undefined,
    prevPage,
    nextPage,
    removeItem
  }
}
