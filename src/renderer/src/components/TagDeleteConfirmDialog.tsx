import { useState } from 'react'
import { Trash2, X } from 'lucide-react'
import { t } from '../../../shared/i18n'
import type { DeleteTagResult, TagRecord } from '../../../shared/types'

export interface TagDeleteConfirmDialogProps {
  tag: TagRecord
  linkedTaskCount: number
  onDeleteTag: (input: {
    tagId: string
    deleteTasks: boolean
  }) => Promise<DeleteTagResult>
  onDeleted: (tagId: string, result: DeleteTagResult) => void
  onBusyChange?: (busy: boolean) => void
  onClose: () => void
}

export function TagDeleteConfirmDialog({
  tag,
  linkedTaskCount,
  onDeleteTag,
  onDeleted,
  onBusyChange,
  onClose
}: TagDeleteConfirmDialogProps) {
  const [deleteTasksWithTag, setDeleteTasksWithTag] = useState(false)
  const [deleteTagError, setDeleteTagError] = useState<string | null>(null)
  const [deletingTag, setDeletingTag] = useState(false)

  const handleClose = () => {
    if (deletingTag) return
    onClose()
  }

  const handleConfirmDeleteTag = async () => {
    if (deletingTag) return
    setDeletingTag(true)
    onBusyChange?.(true)
    setDeleteTagError(null)
    try {
      const res = await onDeleteTag({
        tagId: tag.id,
        deleteTasks: deleteTasksWithTag
      })
      if (!res.ok) {
        setDeleteTagError(res.error || t('删除标签失败'))
        return
      }
      onDeleted(tag.id, res)
    } catch (err) {
      setDeleteTagError(err instanceof Error ? err.message : String(err))
    } finally {
      setDeletingTag(false)
      onBusyChange?.(false)
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/25 backdrop-blur-[1px] p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !deletingTag) handleClose()
      }}
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.nativeEvent.isComposing) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          handleClose()
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('删除标签')}
        onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-[400px] rounded-xl bg-white border border-[#DEE0E3] shadow-2xl overflow-hidden text-xs"
      >
        <div className="px-4 py-3 border-b border-[#EBEDF0] flex items-center justify-between">
          <div className="flex items-center gap-1.5 font-semibold text-[13px] text-[#1F2329]">
            <Trash2 className="w-4 h-4 text-[#646A73]" />
            <span>{t('删除标签')}</span>
          </div>
          <button
            type="button"
            disabled={deletingTag}
            onClick={handleClose}
            aria-label={t('关闭')}
            className="w-6 h-6 rounded-md inline-flex items-center justify-center text-[#646A73] hover:bg-[#F5F6F7] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="p-4 space-y-3">
          {deleteTagError && (
            <div role="alert" className="text-[11.5px] text-[#B42318]">
              {deleteTagError}
            </div>
          )}
          <p className="text-[#1F2329] font-medium leading-relaxed">
            {t('确定删除标签「{0}」？', tag.name)}
          </p>
          <p className="text-[11px] text-[#646A73] leading-relaxed">
            {linkedTaskCount > 0
              ? deleteTasksWithTag
                ? t('联动状态：删除 {0} 个关联本地日历块（进入待同步队列；只读日程保留并解除关联，运行中任务会阻止删除）', linkedTaskCount)
                : t('联动状态：解除 {0} 个关联任务的标签，保留日历块并移入甘特图「无标签」', linkedTaskCount)
              : t('当前没有关联任务日程块，删除后将从列表移除。')}
          </p>
          {linkedTaskCount > 0 && (
            <label className="flex items-start gap-2 p-2.5 rounded-lg bg-[#F8F9FA] border border-[#E5E7EB] cursor-pointer select-none">
              <input
                type="checkbox"
                disabled={deletingTag}
                checked={deleteTasksWithTag}
                onChange={(e) => setDeleteTasksWithTag(e.target.checked)}
                className="mt-0.5 rounded border-[#D0D5DD] text-[#245BDB]"
              />
              <span className="text-[11px] text-[#4E5969] leading-snug">
                {t('同时删除关联的本地日历块')}
              </span>
            </label>
          )}
          <div className="pt-1 flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={deletingTag}
              onClick={handleClose}
              className="h-8 px-3 rounded-lg border border-[#DEE0E3] bg-white text-xs text-[#4E5969] hover:bg-[#F5F6F7] cursor-pointer"
            >
              {t('取消')}
            </button>
            <button
              type="button"
              disabled={deletingTag}
              onClick={() => void handleConfirmDeleteTag()}
              className="h-8 px-3.5 rounded-lg bg-[#B42318] hover:bg-[#912018] text-white text-xs font-medium disabled:opacity-50 cursor-pointer"
            >
              {deletingTag ? t('删除中...') : t('确认删除')}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
