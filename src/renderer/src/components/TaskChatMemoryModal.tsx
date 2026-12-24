import { memo, useEffect, useState } from 'react'
import { Brain, Loader2, Minimize2, RotateCw, Save, X } from 'lucide-react'
import { t } from '../../../shared/i18n'
import type { TaskChatMemoryFiles, TaskChatMemoryStatus } from '../../../shared/types'

const memoryKeys = { memory: 'memoryMd', user: 'userMd', daily: 'todayDailyMd' } as const

export interface TaskChatMemoryModalProps {
  memoryStatus: TaskChatMemoryStatus | null
  locale: string
  selectedProviderId: string
  apiModel: string
  sending: boolean
  onMemoryStatusChange: (status: TaskChatMemoryStatus) => void
  onClose: () => void
}

export const TaskChatMemoryModal = memo(function TaskChatMemoryModal({
  memoryStatus,
  locale,
  selectedProviderId,
  apiModel,
  sending,
  onMemoryStatusChange,
  onClose
}: TaskChatMemoryModalProps) {
  const [memoryFiles, setMemoryFiles] = useState<TaskChatMemoryFiles | null>(null)
  const [memoryTab, setMemoryTab] = useState<'memory' | 'user' | 'daily'>('memory')
  const [memoryEdits, setMemoryEdits] = useState<Partial<Record<keyof typeof memoryKeys, string>>>({})
  const [memorySaving, setMemorySaving] = useState(false)
  const [memoryBusyAction, setMemoryBusyAction] = useState<'compact' | 'rotate' | null>(null)
  const [memoryFeedback, setMemoryFeedback] = useState<string | null>(null)

  const memoryDraft = memoryEdits[memoryTab] ?? memoryFiles?.[memoryKeys[memoryTab]] ?? ''
  const memoryDirty = Object.keys(memoryEdits).length > 0

  useEffect(() => {
    let cancelled = false
    void window.api.getTaskChatMemoryFiles().then(files => {
      if (cancelled) return
      setMemoryFiles(files)
      onMemoryStatusChange(files.status)
    }).catch(err => {
      if (!cancelled) setMemoryFeedback(err instanceof Error ? err.message : String(err))
    })
    return () => { cancelled = true }
  }, [onMemoryStatusChange])

  const closeMemoryModal = () => {
    if (memorySaving || (memoryDirty && !window.confirm(t('仍有记忆文件未保存，放弃修改并关闭？')))) return
    onClose()
  }

  const editMemory = (text: string) => {
    setMemoryFeedback(null)
    const edits = { ...memoryEdits }
    if (text === memoryFiles?.[memoryKeys[memoryTab]]) delete edits[memoryTab]
    else edits[memoryTab] = text
    setMemoryEdits(edits)
  }

  const handleSaveMemoryDraft = async () => {
    if (memorySaving || memoryBusyAction || !memoryFiles || memoryEdits[memoryTab] === undefined) return
    setMemorySaving(true)
    setMemoryFeedback(null)
    try {
      const updated = await window.api.saveTaskChatMemoryFile({
        target: memoryTab,
        content: memoryDraft,
        dateStr: memoryTab === 'daily' ? memoryFiles?.todayDailyDate : undefined
      })
      setMemoryFiles(updated)
      const edits = { ...memoryEdits }
      delete edits[memoryTab]
      setMemoryEdits(edits)
      onMemoryStatusChange(updated.status)
      setMemoryFeedback(t('已保存到本地 Markdown 记忆，下一轮对话即刻生效'))
    } catch (err) {
      setMemoryFeedback(err instanceof Error ? err.message : String(err))
    } finally {
      setMemorySaving(false)
    }
  }

  const handleCompactFromModal = async () => {
    setMemoryBusyAction('compact')
    setMemoryFeedback(null)
    try {
      const res = await window.api.compactTaskChatNow({
        providerId: selectedProviderId || undefined,
        model: apiModel || undefined
      })
      onMemoryStatusChange(res.status)
      const files = await window.api.getTaskChatMemoryFiles()
      setMemoryFiles(files)
      setMemoryFeedback(res.message)
    } catch (err) {
      setMemoryFeedback(err instanceof Error ? err.message : String(err))
    } finally {
      setMemoryBusyAction(null)
    }
  }

  const handleRotateFromModal = async () => {
    setMemoryBusyAction('rotate')
    setMemoryFeedback(null)
    try {
      const res = await window.api.rotateTaskChatSession()
      onMemoryStatusChange(res.status)
      setMemoryFeedback(t('已开启新段并加载最新记忆，历史记录已保留。'))
    } catch (err) {
      setMemoryFeedback(err instanceof Error ? err.message : String(err))
    } finally {
      setMemoryBusyAction(null)
    }
  }

  return (
    <dialog
      ref={node => { if (node && !node.open) node.showModal() }}
      aria-label={t('主会话长期记忆与上下文管理')}
      className="fixed inset-0 w-full h-full max-w-none max-h-none m-0 border-0 backdrop:bg-transparent bg-black/25 backdrop-blur-[1px] flex items-center justify-center p-4 select-text"
      onCancel={e => { e.preventDefault(); closeMemoryModal() }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing) return
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
          e.preventDefault()
          if (!e.repeat) void handleSaveMemoryDraft()
        }
      }}
      onClick={closeMemoryModal}
    >
      <div
        className="w-full max-w-[600px] bg-white rounded-2xl border border-[#E5E7EB] shadow-2xl overflow-hidden flex flex-col max-h-[82vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-4 py-3 border-b border-[#EBEDF0] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-[#EBF2FF] text-[#245BDB] flex items-center justify-center shrink-0">
              <Brain className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-[#1F2329]">
                {t('主会话长期记忆与上下文管理')}
              </div>
              <div className="text-[11px] text-[#8F959E] truncate">
                {t('每日 04:00 换段，历史可检索。输入 /context 查看本地用量估算。')}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={closeMemoryModal}
            aria-label={t('关闭记忆窗口')}
            className="p-1 rounded-lg text-[#8F959E] hover:text-[#1F2329] hover:bg-[#F2F3F5] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Context Status Summary Bar */}
        {memoryStatus && (
          <div className="px-4 py-2.5 bg-[#FAFBFD] border-b border-[#EBEDF0] space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
              <div className="flex items-center gap-3 text-[#4E5969]">
                <span>
                  {t('当前段：')}<strong className="font-mono text-[#1F2329]">{memoryStatus.dayBucket}</strong>
                </span>
                <span>
                  {t('上下文水位：')}
                  <strong className="font-mono text-[#1F2329]">
                    {memoryStatus.usagePct}%
                  </strong>{' '}
                  <span className="text-[#8F959E]">
                    ({memoryStatus.estimatedTokens.toLocaleString(locale)} /{' '}
                    {memoryStatus.contextBudgetTokens.toLocaleString(locale)} tok)
                  </span>
                </span>
                <span>
                  {t('已压缩：')}<strong className="text-[#1F2329]">{memoryStatus.compactionCount}</strong> {t('次')}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={!!memoryBusyAction || !memoryFiles || memorySaving || memoryDirty || sending}
                  title={memoryDirty ? t('请先保存已修改的记忆文件') : undefined}
                  onClick={() => void handleCompactFromModal()}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-white border border-[#DEE0E3] text-[#1F2329] hover:bg-[#EBF2FF] hover:text-[#245BDB] hover:border-[#C9DCFF] cursor-pointer disabled:opacity-50"
                >
                  {memoryBusyAction === 'compact' ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Minimize2 className="w-3 h-3" />
                  )}
                  <span>{t('整理并压缩')}</span>
                </button>
                <button
                  type="button"
                  disabled={!!memoryBusyAction || !memoryFiles || memorySaving || memoryDirty || sending}
                  title={memoryDirty ? t('请先保存已修改的记忆文件') : undefined}
                  onClick={() => void handleRotateFromModal()}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium bg-white border border-[#DEE0E3] text-[#1F2329] hover:bg-[#EBF2FF] hover:text-[#245BDB] hover:border-[#C9DCFF] cursor-pointer disabled:opacity-50"
                >
                  {memoryBusyAction === 'rotate' ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <RotateCw className="w-3 h-3" />
                  )}
                  <span>{t('开启新段')}</span>
                </button>
              </div>
            </div>
            <div className="h-1.5 w-full rounded-full bg-[#E5E7EB] overflow-hidden">
              <div
                className={`h-full rounded-full transition-all ${
                  memoryStatus.usagePct >= 80
                    ? 'bg-[#E53935]'
                    : memoryStatus.usagePct >= 65
                      ? 'bg-[#F59E0B]'
                      : 'bg-[#245BDB]'
                }`}
                style={{ width: `${Math.max(2, Math.min(100, memoryStatus.usagePct))}%` }}
              />
            </div>
          </div>
        )}

        {/* File Tabs */}
        <div className="px-4 pt-2.5 flex items-center justify-between gap-2 border-b border-[#EBEDF0]">
          <div className="flex items-center gap-1">
            {(
              [
                {
                  id: 'memory' as const,
                  label: t('MEMORY.md（项目与决策）'),
                  count: memoryStatus ? `${memoryStatus.memoryChars}/${memoryStatus.memoryMaxChars}` : ''
                },
                {
                  id: 'user' as const,
                  label: t('USER.md（偏好习惯）'),
                  count: memoryStatus ? `${memoryStatus.userChars}/${memoryStatus.userMaxChars}` : ''
                },
                {
                  id: 'daily' as const,
                  label: t('今日日志 ({0})', memoryFiles?.todayDailyDate ?? t('今日')),
                  count: memoryStatus ? t('{0} 天', memoryStatus.dailyFileCount) : ''
                }
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                disabled={memorySaving}
                onClick={() => {
                  setMemoryTab(tab.id)
                  setMemoryFeedback(null)
                }}
                className={`px-2.5 py-1.5 text-[11.5px] border-b-2 transition-colors cursor-pointer flex items-center gap-1.5 ${
                  memoryTab === tab.id
                    ? 'border-[#245BDB] text-[#245BDB] font-medium'
                    : 'border-transparent text-[#646A73] hover:text-[#1F2329]'
                }`}
              >
                <span>{tab.label}{memoryEdits[tab.id] !== undefined ? ' *' : ''}</span>
                {tab.count && (
                  <span className="text-[10px] font-mono text-[#8F959E]">{tab.count}</span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Markdown Editor */}
        <div className="p-4 flex-1 min-h-0 flex flex-col gap-2.5">
          <textarea
            value={memoryDraft}
            aria-label={t('记忆文件内容')}
            disabled={!memoryFiles || memorySaving || !!memoryBusyAction}
            onChange={e => editMemory(e.target.value)}
            rows={11}
            placeholder={
              memoryTab === 'memory'
                ? t('记录跨天有效的项目背景、已拍板架构决策、关键约定（建议精简在 2200 字以内）...')
                : memoryTab === 'user'
                  ? t('记录你的长期偏好、作息习惯、汇报风格要求（建议精简在 1400 字以内）...')
                  : t('今日工作日志与阶段性交付记录...')
            }
            className="w-full flex-1 min-h-[200px] rounded-xl border border-[#DEE0E3] focus:border-[#3370FF] bg-[#FAFBFD] focus:bg-white p-3 text-[12px] font-mono text-[#1F2329] leading-relaxed outline-none resize-none"
          />

          {memoryFeedback && (
            <div className="px-3 py-1.5 rounded-lg bg-[#EBF2FF] border border-[#C9DCFF] text-[11px] text-[#245BDB]">
              {memoryFeedback}
            </div>
          )}

          <div className="flex items-center justify-between gap-2">
            <span className="text-[10.5px] text-[#8F959E] truncate font-mono">
              {memoryFiles?.memoryDir ?? ''}
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={closeMemoryModal}
                className="px-3 py-1.5 rounded-lg text-xs text-[#646A73] hover:bg-[#F2F3F5] cursor-pointer"
              >
                {t('关闭')}
              </button>
              <button
                type="button"
                disabled={memorySaving || !!memoryBusyAction || memoryEdits[memoryTab] === undefined}
                title={t('保存当前记忆文件 (⌘S)')}
                onClick={() => void handleSaveMemoryDraft()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-[#245BDB] hover:bg-[#1E4EC2] text-white cursor-pointer disabled:opacity-50"
              >
                {memorySaving ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Save className="w-3.5 h-3.5" />
                )}
                <span>{t('保存记忆')}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </dialog>
  )
})
