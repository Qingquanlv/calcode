import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Search, X } from 'lucide-react'
import { t } from '../../../shared/i18n'
import type { PrerequisiteCandidate } from '../utils/prerequisite-candidates'
import { usePaginatedQuery } from '../hooks/usePaginatedQuery'

const PICKER_PAGE_SIZE = 20

export interface PrerequisitePickerProps {
  currentEventId: string | null
  selectedDepIds: readonly string[]
  selectedTagId: string | null
  selectedProjectId: string | null
  localCandidates: PrerequisiteCandidate[]
  useRemoteQuery: boolean
  onSelect: (candidate: { eventId: string; title: string; completed: boolean }) => void
  locale: string
}

export const PrerequisitePicker = memo(function PrerequisitePicker({
  currentEventId,
  selectedDepIds,
  selectedTagId,
  selectedProjectId,
  localCandidates,
  useRemoteQuery,
  onSelect
}: PrerequisitePickerProps) {
  const [open, setOpen] = useState(false)
  const [search, setSearch] = useState('')
  const containerRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const selectedDepKey = selectedDepIds.join(',')

  useEffect(() => {
    if (!open) return
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [open])

  const filteredLocal = useMemo(() => {
    if (useRemoteQuery || !open) return []
    const needle = search.trim().toLowerCase()
    if (!needle) return localCandidates
    return localCandidates.filter(
      (cand) =>
        cand.title.toLowerCase().includes(needle) ||
        (cand.projectName ? cand.projectName.toLowerCase().includes(needle) : false)
    )
  }, [useRemoteQuery, open, localCandidates, search])

  const page = usePaginatedQuery({
    enabled: open,
    remote: useRemoteQuery,
    query: search,
    pageSize: PICKER_PAGE_SIZE,
    depsKey: `${currentEventId ?? ''}\0${selectedDepKey}\0${selectedTagId ?? ''}\0${selectedProjectId ?? ''}`,
    localItems: filteredLocal,
    getId: (cand) => cand.eventId,
    fetchPage: ({ query, limit, offset }) =>
      window.api.queryPrerequisiteCandidates({
        currentEventId,
        selectedDepIds,
        selectedTagId,
        selectedProjectId,
        query,
        limit,
        offset
      })
  })

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        data-prerequisite-combobox-trigger=""
        aria-label={t('添加前置依赖')}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => {
          setOpen((prev) => {
            const next = !prev
            if (next && typeof requestAnimationFrame === 'function') {
              requestAnimationFrame(() => searchInputRef.current?.focus())
            }
            return next
          })
        }}
        className={`w-full h-[30px] pl-2.5 pr-8 rounded-lg border text-[11.5px] flex items-center justify-between gap-2 text-left transition-colors cursor-pointer ${
          open
            ? 'border-[#3370FF] ring-2 ring-[#3370FF]/15 bg-white text-[#1F2329]'
            : 'border-[#DEE0E3] bg-white hover:border-[#C2C6CE] text-[#646A73]'
        }`}
      >
        <span className="truncate">{t('+ 添加前置任务...')}</span>
        <ChevronDown
          aria-hidden="true"
          className={`w-3.5 h-3.5 text-[#8F959E] pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && (
        <div
          data-prerequisite-combobox-menu=""
          role="listbox"
          aria-label={t('前置任务列表')}
          className="absolute left-0 right-0 top-[34px] z-30 bg-white border border-[#DEE0E3] rounded-xl shadow-xl p-1.5 space-y-1"
        >
          <div className="relative">
            <Search className="size-3.5 text-[#8F959E] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              ref={searchInputRef}
              type="text"
              data-prerequisite-search=""
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setOpen(false)
                }
              }}
              aria-label={t('搜索前置任务')}
              placeholder={t('搜索前置任务…')}
              className="w-full h-[30px] pl-8 pr-6 text-xs bg-[#F5F6F7] focus:bg-white border border-transparent focus:border-[#3370FF] rounded-lg outline-none"
            />
            {search && (
              <button
                type="button"
                aria-label={t('清空搜索')}
                onClick={() => {
                  setSearch('')
                  searchInputRef.current?.focus()
                }}
                className="absolute right-1.5 top-1/2 -translate-y-1/2 size-4 rounded inline-flex items-center justify-center text-[#8F959E] hover:text-[#1F2329] cursor-pointer"
              >
                <X className="size-3" />
              </button>
            )}
          </div>

          <div className="max-h-[208px] overflow-y-auto space-y-0.5" onScroll={page.onScroll}>
            {page.loading && page.items.length === 0 ? (
              <div className="px-2.5 py-3 text-center text-[11px] text-[#8F959E]">
                {t('加载中…')}
              </div>
            ) : page.items.length === 0 ? (
              <div className="px-2.5 py-3 text-center text-[11px] text-[#8F959E]">
                {t('暂无匹配的前置任务')}
              </div>
            ) : (
              page.items.map((cand) => (
                <button
                  key={cand.eventId}
                  type="button"
                  role="option"
                  data-prerequisite-option={cand.eventId}
                  aria-selected={false}
                  onClick={() => {
                    onSelect(cand)
                    if (useRemoteQuery) page.removeItem(cand.eventId)
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 text-left text-xs text-[#1F2329] hover:bg-[#F5F6F7] cursor-pointer"
                >
                  {cand.completed ? (
                    <Check className="size-3.5 text-[#15803D] shrink-0" />
                  ) : (
                    <span className="size-1.5 mx-1 rounded-full bg-[#94A3B8] shrink-0" />
                  )}
                  {cand.projectName && (
                    <span className="text-[10.5px] text-[#646A73] shrink-0">
                      [{cand.projectName}]
                    </span>
                  )}
                  <span className="truncate" title={cand.title}>
                    {cand.title}
                  </span>
                </button>
              ))
            )}

            {page.hasMore && (
              <div className="pt-1 text-center">
                <button
                  type="button"
                  data-prerequisite-load-more=""
                  disabled={page.loadingMore}
                  onClick={() => void page.loadMore()}
                  className="w-full px-2.5 py-1.5 rounded-lg text-[11px] text-[#245BDB] hover:bg-[#EEF3FF] font-medium cursor-pointer disabled:opacity-50"
                >
                  {page.loadingMore
                    ? t('加载中…')
                    : t('加载更多（还有 {0} 条）', Math.max(0, page.total - page.items.length))}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
})
