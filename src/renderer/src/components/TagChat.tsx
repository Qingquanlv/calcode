import { useCallback, useEffect, useRef, useState } from 'react'
import { ListTree, Settings2, Tag } from 'lucide-react'
import type { GanttRow, TagRecord } from '../../../shared/types'
import type { Breakdown, WorkProfile } from '../../../shared/workbench'
import { t } from '../../../shared/i18n'
import { ProviderBrandIcon, toolToBrandPreset } from './ProviderBrandIcon'
import { TaskChatPanel, type TaskChatPanelProps } from './TaskChatPanel'
import { TagSharedDirStrip } from './TagSharedDirStrip'
import { ChatStateBadge } from './ChatStateBadge'
import { clockTime, shortDate, type Workbench } from './Workbench'

const link = 'text-primary cursor-pointer hover:underline disabled:opacity-50'
const field = 'block w-full min-h-14 my-1 px-2 py-1 border border-[#DEE0E3] rounded-md resize-y bg-white'
interface TagChatProps extends TaskChatPanelProps {
  tag: TagRecord
  work: Workbench
}

export function TagChat({ tag, work, ...props }: TagChatProps) {
  const threadId = `tag:${tag.id}` as const
  const own = work.snapshot.profiles[threadId]
  const projectKey = tag.projectId ? (`project:${tag.projectId}` as const) : null
  const project = projectKey && work.snapshot.profiles[projectKey]
  const [editing, setEditing] = useState(false)
  const [plan, setPlan] = useState<Breakdown | null>(null)
  const [busy, setBusy] = useState(false)
  const [attachments, setAttachments] = useState<GanttRow[]>([])
  const [injection, setInjection] = useState<{ text: string; nonce: number } | null>(null)
  const load = useRef(0)
  const refreshPlan = useCallback(() => {
    const current = ++load.current
    void window.api
      .getTagPlan(tag.id)
      .then((value) => {
        if (current === load.current) setPlan(value)
      })
      .catch((err) => work.toast(String(err), 'error'))
  }, [tag.id, work.toast])
  useEffect(() => {
    if (props.visible) refreshPlan()
    return () => {
      load.current++
    }
  }, [refreshPlan, props.visible])
  const saveModel = useCallback(
    (model: WorkProfile['model']) => work.save(threadId, { model }),
    [work.save, threadId]
  )
  const confirm = async (action: 'schedule' | 'discard' | 'launch') => {
    if (!plan || busy) return
    setBusy(true)
    try {
      const ids = await window.api.confirmTagPlan({ tagId: tag.id, id: plan.id, action })
      setPlan(null)
      if (ids.length) {
        props.onCalendarMutated?.()
        work.toast(t('已排入 {0} 项任务', ids.length), 'success')
      }
    } catch (err) {
      work.toast(String(err), 'error')
      refreshPlan()
    } finally {
      setBusy(false)
    }
  }
  const error = (err: unknown) => work.toast(String(err), 'error')
  return (
    <div className={props.tabHidden ? 'hidden' : 'flex flex-col flex-1 min-h-0'}>
      <div className="bg-white border-b border-[#EBEDF0] text-xs max-h-[46%] overflow-y-auto shrink-0">
        <div className="@container flex items-center gap-2 px-3 py-2.5">
          <Tag className="text-primary shrink-0" size={15} />
          <strong className="flex-1 truncate" title={tag.name}>
            {tag.name}
          </strong>
          <ChatStateBadge thread={threadId} />
          <button
            className={`${link} shrink-0`}
            title={t('拆解任务')}
            onClick={() => setInjection({ text: `/拆解 ${own?.context || tag.name}`, nonce: Date.now() })}
          >
            <ListTree size={14} className="inline mr-1" />
            <span className="@max-[320px]:sr-only">{t('拆解任务')}</span>
          </button>
          <button className={`${link} shrink-0`} title={t('目标与模型')} onClick={() => setEditing(!editing)} aria-expanded={editing}>
            <Settings2 size={14} className="inline mr-1" />
            <span className="@max-[320px]:sr-only">{t('目标与模型')}</span>
          </button>
        </div>
        {editing && (
          <form
            key={tag.projectId}
            className="space-y-2 px-3 pb-3 text-text-secondary"
            onSubmit={async (e) => {
              e.preventDefault()
              const values = new FormData(e.currentTarget)
              setBusy(true)
              try {
                if (projectKey && values.get('shared') !== (project?.context ?? '')) {
                  await work.save(projectKey, { context: String(values.get('shared') || '') })
                }
                await work.save(threadId, {
                  context: String(values.get('goal') || ''),
                  criteria: String(values.get('criteria') || '')
                })
                setEditing(false)
              } catch (err) {
                error(err)
              } finally {
                setBusy(false)
              }
            }}
          >
            {projectKey && (
              <label className="block">
                {t('项目共享上下文 · {0}', tag.projectName || '')}
                <textarea className={field} name="shared" maxLength={2000} defaultValue={project?.context} />
              </label>
            )}
            <label className="block">
              {t('工作目标')}
              <textarea className={field} name="goal" maxLength={2000} defaultValue={own?.context} />
            </label>
            <label className="block">
              {t('验收标准')}
              <textarea className={field} name="criteria" maxLength={2000} defaultValue={own?.criteria} />
            </label>
            <p>
              {own?.model ? t('标签模型') : project?.model ? t('继承项目模型') : t('继承全局模型')} ·{' '}
              {own?.model?.name ?? project?.model?.name ?? t('默认')}
            </p>
            <div className="flex gap-2 flex-wrap">
              {own?.model && (
                <button type="button" className={link} onClick={() => void saveModel(null).catch(error)}>
                  {t('恢复继承')}
                </button>
              )}
              {own?.model && projectKey && (
                <button
                  type="button"
                  className={link}
                  onClick={() => void work.save(projectKey, { model: own.model }).catch(error)}
                >
                  {t('设为项目默认')}
                </button>
              )}
              {projectKey && project?.model && (
                <button
                  type="button"
                  className={link}
                  onClick={() => void work.save(projectKey, { model: null }).catch(error)}
                >
                  {t('清除项目默认模型')}
                </button>
              )}
              <button className={`ml-auto ${link}`} disabled={busy} type="submit">
                {t('保存')}
              </button>
            </div>
          </form>
        )}
        {!editing && own?.context && (
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="w-full px-3 pb-2 text-left text-[11px] text-text-secondary truncate hover:text-[#1F2329] cursor-pointer"
            title={own.context}
          >
            {t('目标：{0}', own.context)}
          </button>
        )}
        <TagSharedDirStrip tagId={tag.id} tagName={tag.name} compact />
        {plan && (
          <div className="p-3 bg-[#F6F8FC] space-y-2">
            <strong>{t('拆解草案 · {0} 项', plan.steps.length)}</strong>
            {plan.steps.map((step, i) => {
              const preset = toolToBrandPreset(step.agentTool ?? null)
              const isHumanGate = step.gate === 'human'
              return (
                <div className="bg-white rounded-md border border-[#E3E7EF] p-2" key={i}>
                  <div className="flex items-center justify-between gap-2">
                    <strong>
                      {i + 1}. {step.title}
                    </strong>
                    {preset && <ProviderBrandIcon presetId={preset} className="size-3.5 shrink-0 text-[#1F2329]" />}
                  </div>
                  <div className="text-primary mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span>
                      {shortDate(step.startAt)} {clockTime(step.startAt)} – {clockTime(step.endAt)} ·{' '}
                      {step.agentTool || t('手动')}
                      {step.after.length > 0 && ` · ${t('前置 {0}', step.after.join(', '))}`}
                    </span>
                    <span className={isHumanGate ? 'text-amber-700 font-medium' : 'text-[#245BDB]'}>
                      {isHumanGate ? t('关键节点·需人工确认') : t('托管串联·主会话自动放行')}
                    </span>
                  </div>
                  <p className="select-text mt-1 whitespace-pre-wrap break-words">{step.criteria}</p>
                </div>
              )
            })}
            {projectKey && plan.steps.some((s) => s.agentTool) && (
              <p className="text-text-secondary">{t('项目任务使用独立 Worktree，本地交付，不自动推送。')}</p>
            )}
            <div className="flex gap-3 flex-wrap">
              <button disabled={busy} className={link} onClick={() => void confirm('discard')}>
                {t('丢弃草案')}
              </button>
              <button disabled={busy} className={link} onClick={() => void confirm('schedule')}>
                {t('仅排入日历')}
              </button>
              {plan.steps.some((s) => s.agentTool) && (
                <button
                  disabled={busy}
                  className="cursor-pointer bg-primary rounded-md text-white px-2 py-1"
                  onClick={() => void confirm('launch')}
                >
                  {t('排期并定时启动')}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
      <TaskChatPanel
        {...props}
        threadId={threadId}
        scopedModel={own?.model ?? project?.model}
        onScopedModel={saveModel}
        onScopedContext={() => setEditing(true)}
        onScopedTurn={refreshPlan}
        draftInjection={injection}
        onDraftInjectionConsumed={() => setInjection(null)}
        attachedRows={attachments}
        onToggleAttachRow={(row) =>
          setAttachments((prev) =>
            prev.some((r) => r.rowId === row.rowId)
              ? prev.filter((r) => r.rowId !== row.rowId)
              : prev.length < (props.maxAttachments ?? 6)
                ? [...prev, row]
                : prev
          )
        }
        onClearChatAttachments={() => setAttachments([])}
        onRestoreChatAttachments={(rows) => setAttachments(rows)}
        onRemoveAttachedRow={(id) => setAttachments((prev) => prev.filter((r) => r.rowId !== id))}
      />
    </div>
  )
}
