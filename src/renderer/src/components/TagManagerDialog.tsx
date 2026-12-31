import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, FolderOpen, Pencil, Search, Tag, Trash2, X } from 'lucide-react'
import { t } from '../../../shared/i18n'
import type { DeleteTagResult, TagRecord } from '../../../shared/types'
import { normalizeTagName, sortTagsForSelect } from '../utils/task-filters'

const TAG_MANAGER_PAGE_SIZE = 20

export interface TagManagerDialogProps {
  tags: TagRecord[]
  selectedProjectId: string | null
  selectedTagId: string | null
  projectNamesById: Map<string, string>
  initialNewTagName?: string
  onCreateTag?: (input: {
    name: string
    projectId: string | null
  }) => Promise<TagRecord | null>
  onUpdateTag?: (input: {
    id: string
    name: string
    projectId: string | null
  }) => Promise<TagRecord | null>
  onDeleteTag?: (input: {
    tagId: string
    deleteTasks: boolean
  }) => Promise<DeleteTagResult>
  onTagCreated: (tag: TagRecord) => void
  onTagUpdated: (tag: TagRecord) => void
  onRequestDeleteTag: (tagId: string) => void
  onBusyChange?: (busy: boolean) => void
  onClose: (focusTitle?: boolean) => void
}

export function TagManagerDialog({
  tags,
  selectedProjectId,
  selectedTagId,
  projectNamesById,
  initialNewTagName = '',
  onCreateTag,
  onUpdateTag,
  onDeleteTag,
  onTagCreated,
  onTagUpdated,
  onRequestDeleteTag,
  onBusyChange,
  onClose
}: TagManagerDialogProps) {
  const [newTagName, setNewTagName] = useState(initialNewTagName)
  const [tagDialogError, setTagDialogError] = useState<string | null>(null)
  const [creatingTag, setCreatingTag] = useState(false)
  const [inlineEditRowId, setInlineEditRowId] = useState<string | null>(null)
  const [inlineEditName, setInlineEditName] = useState('')
  const [updatingRowId, setUpdatingRowId] = useState<string | null>(null)
  const [tagTableError, setTagTableError] = useState<string | null>(null)
  const [tableSearch, setTableSearch] = useState('')
  const [localVisibleCount, setLocalVisibleCount] = useState(TAG_MANAGER_PAGE_SIZE)
  const [refreshNonce, setRefreshNonce] = useState(0)
  const useRemoteQuery =
    typeof window !== 'undefined' && typeof window.api?.queryTags === 'function'
  const [remoteState, setRemoteState] = useState<{
    items: TagRecord[]
    total: number
    hasMore: boolean
    nextOffset: number
    loading: boolean
    loadingMore: boolean
  }>({
    items: [],
    total: tags.length,
    hasMore: false,
    nextOffset: 0,
    loading: false,
    loadingMore: false
  })
  const querySeqRef = useRef(0)

  useEffect(() => {
    if (!useRemoteQuery) {
      setLocalVisibleCount(TAG_MANAGER_PAGE_SIZE)
      return
    }
    const seq = ++querySeqRef.current
    const query = tableSearch.trim()
    const timer = setTimeout(() => {
      setRemoteState((prev) => ({ ...prev, loading: true, loadingMore: false }))
      void window.api
        .queryTags({
          query,
          projectId: selectedProjectId,
          limit: TAG_MANAGER_PAGE_SIZE,
          offset: 0
        })
        .then((res) => {
          if (seq !== querySeqRef.current) return
          setRemoteState({
            items: res.items,
            total: res.total,
            hasMore: res.hasMore,
            nextOffset: res.nextOffset,
            loading: false,
            loadingMore: false
          })
        })
        .catch(() => {
          if (seq !== querySeqRef.current) return
          setRemoteState((prev) => ({ ...prev, loading: false, loadingMore: false }))
        })
    }, query ? 120 : 0)
    return () => {
      clearTimeout(timer)
      querySeqRef.current++
    }
  }, [useRemoteQuery, tableSearch, selectedProjectId, refreshNonce, tags.length])

  const loadMoreTags = useCallback(async () => {
    if (!useRemoteQuery) {
      setLocalVisibleCount((prev) => prev + TAG_MANAGER_PAGE_SIZE)
      return
    }
    if (!remoteState.hasMore || remoteState.loading || remoteState.loadingMore) return
    const seq = querySeqRef.current
    setRemoteState((prev) => ({ ...prev, loadingMore: true }))
    try {
      const res = await window.api.queryTags({
        query: tableSearch.trim(),
        projectId: selectedProjectId,
        limit: TAG_MANAGER_PAGE_SIZE,
        offset: remoteState.nextOffset
      })
      if (seq !== querySeqRef.current) return
      setRemoteState((prev) => {
        const seen = new Set(prev.items.map((item) => item.id))
        const appended = res.items.filter((item) => !seen.has(item.id))
        return {
          items: [...prev.items, ...appended],
          total: res.total,
          hasMore: res.hasMore,
          nextOffset: res.nextOffset,
          loading: false,
          loadingMore: false
        }
      })
    } catch {
      if (seq === querySeqRef.current) {
        setRemoteState((prev) => ({ ...prev, loadingMore: false }))
      }
    }
  }, [
    useRemoteQuery,
    remoteState.hasMore,
    remoteState.loading,
    remoteState.loadingMore,
    remoteState.nextOffset,
    tableSearch,
    selectedProjectId
  ])

  const localFilteredTags = useMemo(() => {
    if (useRemoteQuery) return []
    const sorted = sortTagsForSelect(tags, selectedProjectId)
    const needle = tableSearch.trim().toLowerCase()
    if (!needle) return sorted
    return sorted.filter((tag) => {
      const projName = tag.projectId ? projectNamesById.get(tag.projectId) ?? tag.projectName : tag.projectName
      return (
        tag.name.toLowerCase().includes(needle) ||
        (projName ? projName.toLowerCase().includes(needle) : false)
      )
    })
  }, [useRemoteQuery, tags, selectedProjectId, tableSearch, projectNamesById])

  const manageableTags = useRemoteQuery
    ? remoteState.items
    : localFilteredTags.slice(0, localVisibleCount)
  const totalTagCount = useRemoteQuery ? remoteState.total : localFilteredTags.length
  const hasMoreTags = useRemoteQuery
    ? remoteState.hasMore
    : localVisibleCount < localFilteredTags.length

  const activeInlineEditRowId =
    inlineEditRowId && manageableTags.some((item) => item.id === inlineEditRowId)
      ? inlineEditRowId
      : null

  const duplicateTagMatch = useMemo(() => {
    const normalized = normalizeTagName(newTagName)
    if (!normalized) return null
    const pool = useRemoteQuery ? [...remoteState.items, ...tags] : tags
    return (
      pool.find(
        (tag) =>
          tag.projectId === selectedProjectId &&
          normalizeTagName(tag.name) === normalized
      ) ?? null
    )
  }, [newTagName, selectedProjectId, tags, useRemoteQuery, remoteState.items])

  const handleClose = (focusTitle = false) => {
    if (creatingTag) return
    onClose(focusTitle)
  }

  const handleSaveInlineTagRow = async (tag: TagRecord) => {
    if (!onUpdateTag || updatingRowId) return
    const clean = inlineEditName.trim()
    if (!clean) {
      setTagTableError(t('标签名称不能为空'))
      return
    }
    const normalized = normalizeTagName(clean)
    const conflict = tags.find(
      (item) =>
        item.id !== tag.id &&
        item.projectId === tag.projectId &&
        normalizeTagName(item.name) === normalized
    )
    if (conflict) {
      setTagTableError(
        tag.projectId
          ? t('该项目下已存在同名标签：「{0}」', conflict.name)
          : t('已存在同名标签：「{0}」', conflict.name)
      )
      return
    }
    setUpdatingRowId(tag.id)
    setTagTableError(null)
    try {
      const saved = await onUpdateTag({
        id: tag.id,
        name: clean,
        projectId: tag.projectId
      })
      if (saved) {
        onTagUpdated(saved)
        setRefreshNonce((n) => n + 1)
      }
      setInlineEditRowId(null)
    } catch (err) {
      setTagTableError(err instanceof Error ? err.message : String(err))
    } finally {
      setUpdatingRowId(null)
    }
  }

  const handleSaveTagDialog = async () => {
    const clean = newTagName.trim()
    if (!clean) {
      setTagDialogError(t('标签名称不能为空'))
      return
    }
    if (duplicateTagMatch) {
      setTagDialogError(
        selectedProjectId
          ? t('该项目下已存在同名标签：「{0}」', duplicateTagMatch.name)
          : t('已存在同名标签：「{0}」', duplicateTagMatch.name)
      )
      return
    }
    if (creatingTag || !onCreateTag) return
    setCreatingTag(true)
    onBusyChange?.(true)
    setTagDialogError(null)
    try {
      const saved = await onCreateTag({
        name: clean,
        projectId: selectedProjectId
      })
      if (saved) {
        onTagCreated(saved)
        setNewTagName('')
        setRefreshNonce((n) => n + 1)
      }
    } catch (err) {
      setTagDialogError(err instanceof Error ? err.message : String(err))
    } finally {
      setCreatingTag(false)
      onBusyChange?.(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/25 backdrop-blur-[1px] p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !creatingTag) {
          handleClose(false)
        }
      }}
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          if (activeInlineEditRowId) {
            setInlineEditRowId(null)
            setTagTableError(null)
          } else {
            handleClose(true)
          }
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('管理标签')}
        onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-[500px] rounded-xl bg-white border border-[#DEE0E3] shadow-2xl overflow-hidden text-xs"
      >
        <div className="px-4 py-3 border-b border-[#EBEDF0] flex items-center justify-between">
          <div className="flex items-center gap-1.5 font-semibold text-[13px] text-[#1F2329]">
            <Tag className="w-4 h-4 text-[#245BDB]" />
            <span>{t('管理标签')}</span>
            <span className="text-[11px] font-normal text-[#8F959E] tabular-nums">
              ({totalTagCount})
            </span>
          </div>
          <button
            type="button"
            disabled={creatingTag}
            onClick={() => handleClose(false)}
            aria-label={t('关闭')}
            className="w-6 h-6 rounded-md inline-flex items-center justify-center text-[#646A73] hover:bg-[#F5F6F7] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* Unified single-row quick-create bar */}
        {onCreateTag && (
          <div className="px-4 py-3 bg-[#FAFBFD] border-b border-[#EBEDF0] space-y-1.5">
            <div className="flex items-center gap-2">
              <input
                type="text"
                autoFocus={!activeInlineEditRowId}
                value={newTagName}
                onChange={(e) => {
                  setNewTagName(e.target.value)
                  if (tagDialogError) setTagDialogError(null)
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    e.stopPropagation()
                    void handleSaveTagDialog()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    handleClose(false)
                  }
                }}
                aria-label={t('标签名称')}
                placeholder={t('输入标签名称，如：#42 登录鉴权改造')}
                className="flex-1 min-w-0 h-8 px-2.5 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] text-xs"
              />
              <button
                type="button"
                disabled={creatingTag || !newTagName.trim() || Boolean(duplicateTagMatch)}
                onClick={() => void handleSaveTagDialog()}
                className="h-8 px-3 rounded-lg bg-[#245BDB] hover:bg-[#3370FF] text-white text-xs font-medium disabled:opacity-50 shrink-0 cursor-pointer"
              >
                {creatingTag ? t('添加中...') : t('+ 添加')}
              </button>
            </div>

            {tagDialogError && (
              <div role="alert" className="text-[11px] text-[#B42318]">
                {tagDialogError}
              </div>
            )}
            {duplicateTagMatch && !tagDialogError && (
              <p className="text-[11px] text-[#B45309]">
                {selectedProjectId
                  ? t('该项目下已存在同名标签：「{0}」', duplicateTagMatch.name)
                  : t('已存在同名标签：「{0}」', duplicateTagMatch.name)}
              </p>
            )}
          </div>
        )}

        {/* Tag management table */}
        {(onUpdateTag || onDeleteTag) && (
          <div>
            <div className="px-4 pt-2.5 pb-1.5 border-b border-[#F2F3F5]">
              <div className="relative">
                <Search className="size-3.5 text-[#8F959E] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={tableSearch}
                  onChange={(e) => setTableSearch(e.target.value)}
                  aria-label={t('搜索标签')}
                  placeholder={t('搜索标签…')}
                  className="w-full h-[30px] pl-8 pr-6 text-xs bg-[#F5F6F7] focus:bg-white border border-transparent focus:border-[#3370FF] rounded-lg outline-none"
                />
                {tableSearch && (
                  <button
                    type="button"
                    aria-label={t('清空搜索')}
                    onClick={() => setTableSearch('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 size-4 rounded inline-flex items-center justify-center text-[#8F959E] hover:text-[#1F2329] cursor-pointer"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </div>
            </div>

            {tagTableError && (
              <div role="alert" className="px-4 pt-2.5 text-[11px] text-[#B42318]">
                {tagTableError}
              </div>
            )}

            {remoteState.loading && manageableTags.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-[#8F959E]">
                {t('加载中…')}
              </div>
            ) : manageableTags.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-[#8F959E]">
                {tableSearch.trim() ? t('暂无匹配标签') : t('暂无手动标签')}
              </div>
            ) : (
              <div
                className="max-h-[268px] overflow-y-auto"
                onScroll={(e) => {
                  const el = e.currentTarget
                  if (el.scrollTop + el.clientHeight >= el.scrollHeight - 32) {
                    void loadMoreTags()
                  }
                }}
              >
                <table
                  data-tag-manager-table=""
                  className="w-full text-left border-collapse text-xs"
                >
                  <thead className="sticky top-0 z-10 bg-white text-[11px] font-medium text-[#8F959E] border-b border-[#EBEDF0]">
                    <tr>
                      <th className="px-4 py-2 font-medium">{t('标签名称')}</th>
                      <th className="px-4 py-2 font-medium w-[104px] text-right">{t('操作')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F2F3F5]">
                    {manageableTags.map((tag) => {
                      const isEditingRow = activeInlineEditRowId === tag.id
                      const isBusyRow = updatingRowId === tag.id
                      const isCurrentSelected = selectedTagId === tag.id
                      const projName =
                        tag.projectId && tag.projectId !== selectedProjectId
                          ? projectNamesById.get(tag.projectId) ?? tag.projectName
                          : null
                      return (
                        <tr
                          key={tag.id}
                          data-tag-manager-row={tag.id}
                          className={isCurrentSelected ? 'bg-[#F5F8FF]/70 hover:bg-[#F0F4FF]' : 'hover:bg-[#FAFBFD]'}
                        >
                          <td className="px-4 py-2 min-w-0 max-w-[360px]">
                            {isEditingRow ? (
                              <input
                                type="text"
                                autoFocus
                                value={inlineEditName}
                                disabled={isBusyRow}
                                onChange={(e) => {
                                  setInlineEditName(e.target.value)
                                  if (tagTableError) setTagTableError(null)
                                }}
                                onKeyDown={(e) => {
                                  if (e.nativeEvent.isComposing) return
                                  if (e.key === 'Enter') {
                                    e.preventDefault()
                                    e.stopPropagation()
                                    void handleSaveInlineTagRow(tag)
                                  } else if (e.key === 'Escape') {
                                    e.preventDefault()
                                    e.stopPropagation()
                                    setInlineEditRowId(null)
                                    setTagTableError(null)
                                  }
                                }}
                                className="w-full h-7 px-2 text-xs bg-white border border-[#3370FF] rounded-md outline-none"
                              />
                            ) : (
                              <div className="flex items-center gap-1.5 min-w-0">
                                {isCurrentSelected && (
                                  <span className="w-1.5 h-1.5 rounded-full bg-[#245BDB] shrink-0" />
                                )}
                                {projName && (
                                  <span className="text-[10.5px] text-[#8F959E] shrink-0">
                                    [{projName}]
                                  </span>
                                )}
                                <span className="truncate text-[#1F2329]" title={tag.name}>
                                  {tag.name}
                                </span>
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-2 whitespace-nowrap text-right">
                            <div className="inline-flex items-center justify-end gap-1">
                              {isEditingRow ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={isBusyRow || !inlineEditName.trim()}
                                    aria-label={t('保存标签')}
                                    title={t('保存标签')}
                                    onClick={() => void handleSaveInlineTagRow(tag)}
                                    className="size-6 rounded-md inline-flex items-center justify-center bg-[#245BDB] hover:bg-[#3370FF] text-white cursor-pointer disabled:opacity-50"
                                  >
                                    <Check className="size-3" />
                                  </button>
                                  <button
                                    type="button"
                                    disabled={isBusyRow}
                                    aria-label={t('取消编辑')}
                                    title={t('取消编辑')}
                                    onClick={() => {
                                      setInlineEditRowId(null)
                                      setTagTableError(null)
                                    }}
                                    className="size-6 rounded-md inline-flex items-center justify-center border border-[#DEE0E3] bg-white text-[#646A73] hover:bg-[#F5F6F7] cursor-pointer"
                                  >
                                    <X className="size-3" />
                                  </button>
                                </>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    disabled={Boolean(updatingRowId)}
                                    aria-label={t('打开共享目录')}
                                    title={t('打开共享目录')}
                                    onClick={async () => {
                                      if (!window.api?.openTagSharedDir) return
                                      setTagTableError(null)
                                      try {
                                        const res = await window.api.openTagSharedDir(tag.id)
                                        if (!res.ok) {
                                          setTagTableError(res.error || t('无法打开共享目录'))
                                        }
                                      } catch (err) {
                                        setTagTableError(
                                          err instanceof Error ? err.message : t('无法打开共享目录')
                                        )
                                      }
                                    }}
                                    className="size-6 rounded-md inline-flex items-center justify-center text-[#646A73] hover:text-[#245BDB] hover:bg-[#EEF3FF] cursor-pointer disabled:opacity-50"
                                  >
                                    <FolderOpen className="size-3" />
                                  </button>
                                  {onUpdateTag && (
                                    <button
                                      type="button"
                                      disabled={Boolean(updatingRowId)}
                                      aria-label={t('编辑标签名称')}
                                      title={t('编辑标签名称')}
                                      onClick={() => {
                                        setTagTableError(null)
                                        setInlineEditRowId(tag.id)
                                        setInlineEditName(tag.name)
                                      }}
                                      className="size-6 rounded-md inline-flex items-center justify-center text-[#646A73] hover:text-[#245BDB] hover:bg-[#EEF3FF] cursor-pointer disabled:opacity-50"
                                    >
                                      <Pencil className="size-3" />
                                    </button>
                                  )}
                                  {onDeleteTag && (
                                    <button
                                      type="button"
                                      disabled={Boolean(updatingRowId)}
                                      aria-label={t('删除标签')}
                                      title={t('删除标签')}
                                      onClick={() => onRequestDeleteTag(tag.id)}
                                      className="size-6 rounded-md inline-flex items-center justify-center text-[#646A73] hover:text-[#B42318] hover:bg-[#FEF3F2] cursor-pointer disabled:opacity-50"
                                    >
                                      <Trash2 className="size-3" />
                                    </button>
                                  )}
                                </>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                {hasMoreTags && (
                  <div className="p-2 border-t border-[#F2F3F5] text-center">
                    <button
                      type="button"
                      disabled={remoteState.loadingMore}
                      onClick={() => void loadMoreTags()}
                      className="text-[11px] text-[#245BDB] hover:underline font-medium cursor-pointer disabled:opacity-50"
                    >
                      {remoteState.loadingMore
                        ? t('加载中…')
                        : t('加载更多（还有 {0} 条）', Math.max(0, totalTagCount - manageableTags.length))}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
