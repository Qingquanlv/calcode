import { memo, useCallback, useEffect, useState } from 'react'
import { Brain, Check, Loader2, Minimize2, RotateCw, Save, Trash2, X } from 'lucide-react'
import { t } from '../../../shared/i18n'
import { isMacPlatform } from '../../../shared/platform'
import type { MemoryEntryMeta, TaskChatMemoryFiles, TaskChatMemoryStatus } from '../../../shared/types'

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
  const [memoryTab, setMemoryTab] = useState<'memory' | 'user' | 'daily' | 'governance'>('memory')
  const [memoryEdits, setMemoryEdits] = useState<Partial<Record<keyof typeof memoryKeys, string>>>({})
  const [memorySaving, setMemorySaving] = useState(false)
  const [memoryBusyAction, setMemoryBusyAction] = useState<'compact' | 'rotate' | null>(null)
  const [memoryFeedback, setMemoryFeedback] = useState<string | null>(null)
  const [metaEntries, setMetaEntries] = useState<MemoryEntryMeta[]>([])
  const [metaBusyId, setMetaBusyId] = useState<string | null>(null)

  const fileTab = memoryTab === 'governance' ? 'memory' : memoryTab
  const memoryDraft = memoryEdits[fileTab] ?? memoryFiles?.[memoryKeys[fileTab]] ?? ''
  const memoryDirty = Object.keys(memoryEdits).length > 0
  const pendingMetaCount = metaEntries.filter((e) => e.status === 'pending_review' || e.status === 'conflict').length

  const refreshMetaEntries = useCallback(async () => {
    try {
      const list = await window.api.listMemoryEntriesMeta?.()
      if (Array.isArray(list)) setMetaEntries(list)
    } catch {
      // Optional metadata store
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    void window.api.getTaskChatMemoryFiles().then(files => {
      if (cancelled) return
      setMemoryFiles(files)
      onMemoryStatusChange(files.status)
    }).catch(err => {
      if (!cancelled) setMemoryFeedback(err instanceof Error ? err.message : String(err))
    })
    void refreshMetaEntries()
    return () => { cancelled = true }
  }, [onMemoryStatusChange, refreshMetaEntries])

  const closeMemoryModal = () => {
    if (memorySaving || (memoryDirty && !window.confirm(t('仍有记忆文件未保存，放弃修改并关闭？')))) return
    onClose()
  }

  const editMemory = (text: string) => {
    if (memoryTab === 'governance') return
    setMemoryFeedback(null)
    const edits = { ...memoryEdits }
    if (text === memoryFiles?.[memoryKeys[memoryTab]]) delete edits[memoryTab]
    else edits[memoryTab] = text
    setMemoryEdits(edits)
  }

  const handleSaveMemoryDraft = async () => {
    if (memoryTab === 'governance') return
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

  const reloadMemoryAndMeta = async (message: string) => {
    const files = await window.api.getTaskChatMemoryFiles()
    setMemoryFiles(files)
    onMemoryStatusChange(files.status)
    await refreshMetaEntries()
    setMemoryFeedback(message)
  }

  const handleApproveMeta = async (id: string) => {
    setMetaBusyId(id)
    try {
      const res = await window.api.approveCandidateMemory?.(id)
      if (!res?.ok) {
        await refreshMetaEntries()
        setMemoryFeedback(res?.error || t('更新记忆状态失败'))
        return
      }
      await reloadMemoryAndMeta(t('已批准写入长期记忆'))
    } finally {
      setMetaBusyId(null)
    }
  }

  const handleResolveMetaConflict = async (id: string, choice: 'keep_new' | 'keep_old') => {
    setMetaBusyId(id)
    try {
      const res = await window.api.resolveMemoryConflict?.({ entryId: id, resolution: choice })
      if (!res?.ok) {
        await refreshMetaEntries()
        setMemoryFeedback(res?.error || t('更新记忆状态失败'))
        return
      }
      await reloadMemoryAndMeta(choice === 'keep_new' ? t('已采纳新记忆并替换冲突项') : t('已保留原记忆并关闭冲突'))
    } finally {
      setMetaBusyId(null)
    }
  }

  const handleDeleteMeta = async (id: string) => {
    setMetaBusyId(id)
    try {
      await window.api.deleteMemoryEntryMeta?.(id)
      await refreshMetaEntries()
      setMemoryFeedback(t('已删除该条记忆元数据'))
    } finally {
      setMetaBusyId(null)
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
                },
                {
                  id: 'governance' as const,
                  label: t('候选与冲突'),
                  count: pendingMetaCount > 0 ? String(pendingMetaCount) : String(metaEntries.length)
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
                <span>{tab.label}{tab.id !== 'governance' && memoryEdits[tab.id] !== undefined ? ' *' : ''}</span>
                {tab.count && (
                  <span className="text-[10px] font-mono text-[#8F959E]">{tab.count}</span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Markdown Editor or Provenance Governance List */}
        <div className="p-4 flex-1 min-h-0 flex flex-col gap-2.5">
          {memoryTab === 'governance' ? (
            <div className="flex-1 min-h-[200px] overflow-y-auto space-y-2 pr-0.5">
              {metaEntries.length === 0 ? (
                <div className="py-10 text-center text-xs text-[#8F959E]">
                  {t('暂无待审候选或冲突记忆，模型推测不会自动写入长期记忆。')}
                </div>
              ) : (
                metaEntries.map((entry) => {
                  const busy = metaBusyId === entry.id
                  const bucketLabel = entry.targetBucket === 'user' ? 'USER.md' : 'MEMORY.md'
                  return (
                    <div key={entry.id} className="rounded-xl border border-[#E3E7EF] bg-[#FAFBFD] p-3 text-xs space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className={`px-1.5 py-0.5 rounded text-[10.5px] font-medium ${
                            entry.status === 'conflict'
                              ? 'bg-red-50 text-red-700'
                              : entry.status === 'pending_review'
                                ? 'bg-amber-50 text-amber-800'
                                : 'bg-emerald-50 text-emerald-700'
                          }`}>
                            {entry.status === 'conflict'
                              ? t('存在冲突')
                              : entry.status === 'pending_review'
                                ? t('待审候选')
                                : t('已生效')}
                          </span>
                          <span className="font-mono text-[10.5px] text-[#646A73]">{bucketLabel}</span>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDeleteMeta(entry.id)}
                          aria-label={t('删除')}
                          className="p-1 rounded text-[#8F959E] hover:text-red-600 hover:bg-red-50 cursor-pointer disabled:opacity-50"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <p className="text-[#1F2329] whitespace-pre-wrap break-words">{entry.content || entry.title}</p>
                      {entry.userQuote && (
                        <p className="text-[11px] text-[#646A73] border-l-2 border-[#C9DCFF] pl-2">
                          {t('来源原话：{0}', entry.userQuote)}
                        </p>
                      )}
                      {entry.status === 'pending_review' && (
                        <div className="flex items-center gap-2 pt-1">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleApproveMeta(entry.id)}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[11px] font-medium bg-[#245BDB] text-white hover:bg-[#1E4EC2] cursor-pointer disabled:opacity-50"
                          >
                            <Check className="w-3 h-3" />
                            <span>{t('批准入库')}</span>
                          </button>
                        </div>
                      )}
                      {entry.status === 'conflict' && (
                        <div className="flex items-center gap-2 pt-1">
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleResolveMetaConflict(entry.id, 'keep_new')}
                            className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-[#245BDB] text-white hover:bg-[#1E4EC2] cursor-pointer disabled:opacity-50"
                          >
                            {t('采纳新项')}
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleResolveMetaConflict(entry.id, 'keep_old')}
                            className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-white border border-[#DEE0E3] text-[#1F2329] hover:bg-[#F2F3F5] cursor-pointer disabled:opacity-50"
                          >
                            {t('保留旧项')}
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })
              )}
            </div>
          ) : (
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
          )}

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
              {memoryTab !== 'governance' && (
                <button
                  type="button"
                  disabled={memorySaving || !!memoryBusyAction || memoryEdits[memoryTab] === undefined}
                  title={isMacPlatform() ? t('保存当前记忆文件 (⌘S)') : t('保存当前记忆文件 (Ctrl+S)')}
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
              )}
            </div>
          </div>
        </div>
      </div>
    </dialog>
  )
})
