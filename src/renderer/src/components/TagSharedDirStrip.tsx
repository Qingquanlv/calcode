import { memo, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronRight, FileText, FolderOpen, Loader2, RefreshCw, X } from 'lucide-react'
import { getLanguagePreference, subscribeLanguage, t } from '../../../shared/i18n'
import type { TagSharedFileEntry } from '../../../shared/types'
import { MarkdownContent } from './MarkdownRenderer'

export interface TagSharedDirStripProps {
  tagId: string | null | undefined
  tagName?: string | null
  compact?: boolean
}

export const TagSharedDirStrip = memo(function TagSharedDirStrip({ tagId, tagName, compact = false }: TagSharedDirStripProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const [files, setFiles] = useState<TagSharedFileEntry[]>([])
  const [dirPath, setDirPath] = useState('')
  const [loading, setLoading] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [selection, setSelection] = useState<{ tagId: string; name: string } | null>(null)
  const activeFileName = selection && selection.tagId === tagId ? selection.name : null
  const activeFile = files.find(file => file.name === activeFileName)
  const [previewContent, setPreviewContent] = useState<string | null>(null)
  const [previewTruncated, setPreviewTruncated] = useState(false)
  const [previewError, setPreviewError] = useState<string | null>(null)
  const [loadingPreview, setLoadingPreview] = useState(false)
  const [openError, setOpenError] = useState<string | null>(null)

  const mountedRef = useRef(true)
  const listReqIdRef = useRef(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshFiles = useCallback(async () => {
    if (!tagId || typeof window === 'undefined' || !window.api?.listTagSharedFiles) return
    const reqId = ++listReqIdRef.current
    setLoading(true)
    try {
      const res = await window.api.listTagSharedFiles(tagId)
      if (!mountedRef.current || listReqIdRef.current !== reqId) return
      setDirPath(res.dirPath || '')
      setFiles(res.files || [])
    } catch {
      if (!mountedRef.current || listReqIdRef.current !== reqId) return
      setFiles([])
    } finally {
      if (mountedRef.current && listReqIdRef.current === reqId) {
        setLoading(false)
      }
    }
  }, [tagId])

  useEffect(() => {
    listReqIdRef.current += 1
    setExpanded(false)
    setFiles([])
    setDirPath('')
    setSelection(null)
    setPreviewContent(null)
    setPreviewError(null)
    setLoadingPreview(false)
    setOpenError(null)
    if (!tagId) {
      setLoading(false)
      return
    }
    void refreshFiles()
    const unsubscribe = window.api?.onCalendarAutomationUpdated?.(task => {
      if (task.tagId === tagId) void refreshFiles()
    })
    window.addEventListener('focus', refreshFiles)
    return () => {
      unsubscribe?.()
      window.removeEventListener('focus', refreshFiles)
    }
  }, [tagId, refreshFiles])

  useEffect(() => {
    setPreviewContent(null)
    setPreviewError(null)
    if (!tagId || !selection || !activeFileName || !activeFile) {
      setLoadingPreview(false)
      if (selection) setSelection(null)
      return
    }
    let cancelled = false
    setLoadingPreview(true)
    void window.api.readTagSharedFile({ tagId, fileName: activeFileName }).then(res => {
      if (cancelled) return
      if (res.ok) {
        setPreviewContent(res.content ?? '')
        setPreviewTruncated(Boolean(res.truncated))
      } else {
        setPreviewError(res.error || t('共享文件不存在或无法读取'))
      }
    }).catch(err => {
      if (!cancelled) setPreviewError(err instanceof Error ? err.message : t('共享文件不存在或无法读取'))
    }).finally(() => {
      if (!cancelled) setLoadingPreview(false)
    })
    return () => { cancelled = true }
  }, [tagId, selection, activeFileName, activeFile?.updatedAt, activeFile?.sizeBytes])

  if (!tagId) return null

  const handleOpenDir = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (!window.api?.openTagSharedDir) return
    setOpenError(null)
    try {
      const res = await window.api.openTagSharedDir(tagId)
      if (!mountedRef.current) return
      if (res.ok) {
        if (res.path) setDirPath(res.path)
      } else {
        setOpenError(res.error || t('无法打开共享目录'))
      }
    } catch (err) {
      if (!mountedRef.current) return
      setOpenError(err instanceof Error ? err.message : t('无法打开共享目录'))
    }
  }

  const handleSelectFile = (name: string) => {
    setSelection(activeFileName === name && !previewError ? null : { tagId, name })
  }

  const shortDir = dirPath ? dirPath.replace(/^\/Users\/[^/]+/, '~') : `~/.calcode/shared/${tagId}`

  return (
    <div
      data-tag-shared-dir-strip={tagId}
      className={`rounded-lg border border-[#E5E7EB] bg-[#FAFBFD] text-xs ${compact ? 'px-2.5 py-1.5' : 'px-3 py-2'}`}
    >
      <div className="flex items-center justify-between gap-2 min-w-0">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          className="inline-flex items-center gap-1.5 min-w-0 text-left text-[#1F2329] hover:text-[#245BDB] cursor-pointer"
          title={shortDir}
        >
          {expanded ? (
            <ChevronDown className="w-3.5 h-3.5 shrink-0 text-[#8F959E]" />
          ) : (
            <ChevronRight className="w-3.5 h-3.5 shrink-0 text-[#8F959E]" />
          )}
          <FolderOpen className="w-3.5 h-3.5 shrink-0 text-[#245BDB]" />
          <span className="font-medium truncate">
            {tagName ? t('共享目录 · {0}', tagName) : t('标签共享目录')}
          </span>
          <span className="shrink-0 px-1.5 py-0.5 rounded bg-[#EEF3FF] text-[#245BDB] text-[10px] font-medium tabular-nums">
            {files.length > 0 ? t('{0} 个文件', files.length) : t('空')}
          </span>
        </button>

        <div className="inline-flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void refreshFiles()}
            disabled={loading}
            title={t('刷新共享目录')}
            aria-label={t('刷新共享目录')}
            className="size-6 rounded-md inline-flex items-center justify-center text-[#646A73] hover:text-[#1F2329] hover:bg-[#EBEDF0] cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={(e) => void handleOpenDir(e)}
            className="h-6 px-2 rounded-md border border-[#DEE0E3] bg-white hover:bg-[#F5F6F7] text-[11px] text-[#1F2329] font-medium inline-flex items-center gap-1 cursor-pointer"
          >
            <FolderOpen className="w-3 h-3 text-[#646A73]" />
            <span>{t('打开目录')}</span>
          </button>
        </div>
      </div>

      {openError && (
        <div className="mt-1.5 text-[11px] text-[#B42318]" role="alert">
          {openError}
        </div>
      )}

      {expanded && (
        <div className="mt-2 pt-2 border-t border-[#EBEDF0] space-y-2">
          <div className="text-[11px] font-mono text-[#8F959E] truncate" title={dirPath || shortDir}>
            {shortDir}
          </div>

          {files.length === 0 ? (
            <div className="text-[11px] text-[#8F959E]">
              {t('目录暂无文件。前置设计任务可将方案直接写入此目录供同标签任务共享。')}
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {files.map((file) => {
                const isSelected = activeFileName === file.name
                return (
                  <button
                    key={file.name}
                    type="button"
                    onClick={() => void handleSelectFile(file.name)}
                    className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] cursor-pointer transition-colors ${
                      isSelected
                        ? 'border-[#245BDB] bg-[#EEF3FF] text-[#245BDB] font-medium'
                        : 'border-[#DEE0E3] bg-white text-[#1F2329] hover:bg-[#F5F6F7]'
                    }`}
                  >
                    <FileText className="w-3 h-3 shrink-0" />
                    <span className="max-w-[180px] truncate">{file.name}</span>
                  </button>
                )
              })}
            </div>
          )}

          {activeFileName && (
            <div className="rounded-lg border border-[#E5E7EB] bg-white p-2.5 space-y-1.5">
              <div className="flex items-center justify-between gap-2 pb-1 border-b border-[#F2F3F5]">
                <span className="text-[11px] font-medium text-[#1F2329] truncate">{activeFileName}</span>
                <button
                  type="button"
                  onClick={() => setSelection(null)}
                  aria-label={t('关闭预览')}
                  className="size-5 rounded inline-flex items-center justify-center text-[#8F959E] hover:text-[#1F2329] hover:bg-[#F5F6F7] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
              {loadingPreview ? (
                <div
                  role="status"
                  className="inline-flex items-center gap-1.5 text-[11px] text-[#8F959E]"
                >
                  <Loader2 className="w-3 h-3 animate-spin shrink-0" />
                  <span>{t('正在读取共享文件...')}</span>
                </div>
              ) : previewError ? (
                <div className="text-[11px] text-[#B42318]">{previewError}</div>
              ) : previewContent !== null ? (
                <div className="max-h-[240px] overflow-y-auto text-[12px] leading-relaxed">
                  {activeFileName.toLowerCase().endsWith('.md') ||
                  activeFileName.toLowerCase().endsWith('.markdown') ? (
                    <MarkdownContent>{previewContent}</MarkdownContent>
                  ) : (
                    <pre className="whitespace-pre-wrap break-words font-mono text-[11px] text-[#1F2329]">
                      {previewContent}
                    </pre>
                  )}
                  {previewTruncated && (
                    <div className="mt-1.5 text-[10.5px] text-[#92400E]">
                      {t('文件内容较长，仅预览前 64 KB，可点击「打开目录」查看完整文件。')}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          )}
        </div>
      )}
    </div>
  )
})
