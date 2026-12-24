import { t } from '../../../shared/i18n'
import { TOOL_ORDER } from '../../../shared/agents'
import { useEffect, useRef, useState } from 'react'
import { Check, Folder, Link2, Search, X } from 'lucide-react'
import type { GanttRow, SessionIndexItem, ToolType } from '../../../shared/types'
import { formatDateTimeShort, getProjectPillStyle } from '../utils/gantt-math'
import { TOOL_META } from '../utils/ui-tokens'

export type BindModalMode = 'add' | 'replace'

export interface BindSessionModalProps {
  targetRow: GanttRow | null
  mode: BindModalMode
  existingSessionKeys?: ReadonlySet<string>
  onClose: () => void
  onBindSuccess: (message: string) => Promise<void>
}

const TOOL_TABS: ReadonlyArray<{ value: 'all' | ToolType; label: string }> = [
  { value: 'all', get label() { return t('全部工具') } },
  ...TOOL_ORDER.map(value => ({
    value, label: value === 'deepseek-harness' ? TOOL_META[value].shortLabel : TOOL_META[value].label
  }))
]

export function BindSessionModal({
  targetRow,
  mode,
  existingSessionKeys,
  onClose,
  onBindSuccess
}: BindSessionModalProps) {
  const [query, setQuery] = useState('')
  const [toolFilter, setToolFilter] = useState<'all' | ToolType>('all')
  const [results, setResults] = useState<SessionIndexItem[]>([])
  const [loading, setLoading] = useState(false)
  const [bindingId, setBindingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const confirming = mode === 'add' && targetRow?.needsRebind && targetRow.tool && targetRow.sessionId
    ? targetRow : null

  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!targetRow) return
    setQuery('')
    setToolFilter('all')
    setResults([])
    setError(null)
  }, [targetRow?.rowId, mode])

  useEffect(() => {
    if (!targetRow) return
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current()
    }
    window.addEventListener('keydown', handleEsc)
    return () => window.removeEventListener('keydown', handleEsc)
  }, [targetRow])

  useEffect(() => {
    if (!targetRow) return
    let cancelled = false
    setLoading(true)
    setResults([])
    setError(null)

    const timer = setTimeout(() => {
      void window.api
        .searchSessions(confirming?.sessionId ?? query, confirming?.tool ?? (toolFilter === 'all' ? undefined : toolFilter))
        .then((items) => {
          if (!cancelled) {
            // A fuzzy search may also find the target ID in another session's title or path.
            const exact = confirming
              ? items.filter(item => item.tool === confirming.tool && item.sessionId === confirming.sessionId)
              : items
            setResults(confirming && exact.length !== 1 ? [] : exact)
          }
        })
        .catch((err) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : String(err))
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false)
        })
    }, confirming ? 0 : 160)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [targetRow, confirming, query, toolFilter])

  if (!targetRow) return null

  const isReplace = mode === 'replace' && targetRow.tool !== null && targetRow.sessionId !== null
  const modalTitle = isReplace
    ? t('更换本地会话')
    : targetRow.needsRebind ? t('确认绑定本地会话')
    : targetRow.tool !== null
      ? t('追加绑定本地会话')
      : t('绑定本地会话')
  const pillStyle = getProjectPillStyle(targetRow.projectName)

  const handleSelectSession = async (item: SessionIndexItem) => {
    const key = `${item.tool}:${item.sessionId}`
    setBindingId(key)
    setError(null)
    try {
      if (isReplace) {
        await window.api.replaceBinding({
          taskKey: targetRow.taskKey,
          oldTool: targetRow.tool,
          oldSessionId: targetRow.sessionId,
          newTool: item.tool,
          newSessionId: item.sessionId
        })
        await onBindSuccess(t('已更换为 {0} 会话：{1}', TOOL_META[item.tool].label, item.title))
      } else {
        await window.api.bindSession({
          taskKey: targetRow.taskKey,
          tool: item.tool,
          sessionId: item.sessionId
        })
        await onBindSuccess(t('已绑定 {0} 会话：{1}', TOOL_META[item.tool].label, item.title))
      }
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBindingId(null)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div
        onClick={onClose}
        className="fixed inset-0 bg-[#1F2329]/30 backdrop-blur-[1px]"
      />

      <div className="relative z-10 w-full max-w-[680px] max-h-[82vh] bg-white border border-[#DEE0E3] rounded-xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 border-b border-[#DEE0E3] flex items-start justify-between gap-3">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2">
              <Link2 className="w-4 h-4 text-[#245BDB] shrink-0" />
              <h3 className="text-[15px] font-semibold text-[#1F2329]">
                {modalTitle}
              </h3>
            </div>
            <div className="flex items-center gap-1.5 text-xs text-[#646A73] min-w-0">
              <span>{t('目标任务：')}</span>
              <span
                style={{
                  backgroundColor: pillStyle.bg,
                  color: pillStyle.text,
                  borderColor: pillStyle.border
                }}
                className="px-2 py-0.5 rounded-full text-[11px] font-medium border shrink-0"
              >
                {targetRow.projectName || t('未关联项目')}
              </span>
              <span className="truncate font-medium text-[#1F2329]">
                {targetRow.taskTitle}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label={t('关闭绑定弹框')}
            className="p-1 rounded-md text-[#646A73] hover:text-[#1F2329] hover:bg-[#F5F6F7] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Search & Tool Tabs */}
        {confirming ? (
          <div className="px-5 py-3 text-xs text-[#646A73] bg-[#FAFBFD] border-b border-[#EBEDF0]">
            <span className="font-mono break-all">{confirming.sessionId}</span>
            <p className="mt-1">{t('请核对会话 ID 和项目目录。若要选择其他会话，请使用「更换会话」。')}</p>
          </div>
        ) : (
          <div className="px-5 py-3 bg-[#FAFBFD] border-b border-[#EBEDF0] space-y-2.5">
            <div className="relative">
              <Search className="w-4 h-4 text-[#8F959E] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('按会话标题、项目目录或 Session ID 搜索历史会话...')}
                aria-label={t('按会话标题、项目目录或 Session ID 搜索历史会话...')}
                className="w-full h-[36px] pl-9 pr-3 text-xs bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF]"
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <div className="inline-flex flex-wrap items-center bg-[#F2F3F5] p-0.5 rounded-md">
                {TOOL_TABS.map((tab) => (
                  <button
                    key={tab.value}
                    type="button"
                    onClick={() => setToolFilter(tab.value)}
                    className={`px-2 py-1 text-xs rounded-[5px] whitespace-nowrap transition-colors cursor-pointer ${
                      toolFilter === tab.value
                        ? 'bg-white text-[#245BDB] font-medium shadow-2xs'
                        : 'text-[#646A73] hover:text-[#1F2329]'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <span className="text-[11px] text-[#8F959E] tabular-nums">
                {loading ? t('搜索中...') : t('共 {0} 条会话', results.length)}
              </span>
            </div>
          </div>
        )}

        {/* Results */}
        <div className="flex-1 overflow-y-auto divide-y divide-[#F0F1F4]">
          {error && (
            <div className="m-4 p-2.5 rounded bg-[#FEF3F2] border border-[#FECDCA] text-xs text-[#B42318]">
              {error}
            </div>
          )}

          {loading ? null : results.length === 0 ? (
            <div className="py-12 text-center text-xs text-[#8F959E]">
              {confirming ? t('无法唯一确认该会话，请关闭后刷新会话列表') : t('未找到匹配的本地会话，请尝试修改关键词或切换工具筛选')}
            </div>
          ) : (
            results.map((item) => {
              const toolMeta = TOOL_META[item.tool]
              const itemKey = `${item.tool}:${item.sessionId}`
              const isCurrent = existingSessionKeys
                ? existingSessionKeys.has(itemKey)
                : !targetRow.needsRebind && targetRow.tool === item.tool && targetRow.sessionId === item.sessionId
              const isSubmitting = bindingId === itemKey

              return (
                <div
                  key={itemKey}
                  className="px-5 py-3 flex items-center justify-between gap-3 hover:bg-[#F7F9FC] transition-colors"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span
                        style={{
                          backgroundColor: toolMeta.bg,
                          color: toolMeta.text,
                          borderColor: toolMeta.border
                        }}
                        className="shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium border"
                      >
                        {toolMeta.label}
                      </span>
                      {item.sessionMode && (
                        <span
                          className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-medium border ${
                            item.sessionMode === 'cli'
                              ? 'bg-[#1F2329] text-white border-[#1F2329]'
                              : 'bg-[#F5F6F7] text-[#4E5969] border-[#DEE0E3]'
                          }`}
                        >
                          {item.sessionMode === 'cli' ? t('终端') : t('桌面端')}
                        </span>
                      )}
                      <span className="text-[13px] font-medium text-[#1F2329] truncate">
                        {item.title || item.sessionId}
                      </span>
                    </div>

                    <div className="flex items-center flex-wrap gap-3 text-[11px] text-[#646A73]">
                      <span className="tabular-nums">
                        {t('更新于 {0}', formatDateTimeShort(item.updatedAt))}
                      </span>
                      {item.cwd && (
                        <span className="inline-flex items-center gap-1 truncate max-w-[340px]">
                          <Folder className="w-3 h-3 text-[#8F959E] shrink-0" />
                          <span className="truncate">{item.cwd}</span>
                        </span>
                      )}
                      <span title={item.sessionId} className="text-[#8F959E] font-mono text-[10px]">
                        {item.sessionId.length > 15 ? item.sessionId.slice(0, 6) + '…' + item.sessionId.slice(-8) : item.sessionId}
                      </span>
                    </div>
                  </div>

                  {isCurrent ? (
                    <span className="shrink-0 px-2.5 py-1 rounded-md bg-[#E6F4EA] text-[#16794C] text-xs font-medium inline-flex items-center gap-1">
                      <Check className="w-3.5 h-3.5" />
                      {t('当前已绑定')}
                    </span>
                  ) : (
                    <button
                      type="button"
                      disabled={bindingId !== null}
                      onClick={() => handleSelectSession(item)}
                      className="shrink-0 h-[28px] px-3 text-xs font-medium text-[#245BDB] bg-[#F0F4FF] hover:bg-[#E2EBFF] border border-[#C9DCFF] rounded-md transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {isSubmitting ? t('绑定中...') : isReplace ? t('替换为该会话') : t('绑定')}
                    </button>
                  )}
                </div>
              )
            })
          )}
        </div>
      </div>
    </div>
  )
}
