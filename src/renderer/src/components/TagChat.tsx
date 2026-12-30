import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, ListTree, Settings2, Tag } from 'lucide-react'
import type { GanttRow, TagClosePreview, TagRecord } from '../../../shared/types'
import { CHAT_SKILLS, displaySlash } from '../../../shared/chat-commands'
import { useTagPlan } from '../hooks/useTagPlan'
import type { WorkProfile } from '../../../shared/workbench'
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
  const closed = tag.orchestrationState === 'closed' || tag.closedAt != null
  const [editing, setEditing] = useState(false)
  const { plan, selectedStepIndices, revisionChanged, refreshPlan, clearPlan, togglePlanStep } = useTagPlan(
    closed ? undefined : tag.id, Boolean(props.visible), work.toast
  )
  const [checkingTag, setCheckingTag] = useState<string | null>(null)
  const [check, setCheck] = useState<{ revision: string; result: TagClosePreview } | null>(null)
  // Inspect worktrees again after a handoff or a return from the decision panel,
  // without launching Git for unrelated updates to other goals.
  const revision = checkingTag === tag.id && !closed && !props.tabHidden
    ? JSON.stringify((work.snapshot.tasks ?? []).filter(task => task.tagId === tag.id)
        .map(task => [task.eventId, task.status, task.runState, task.closedAt]))
    : null
  const closePreview = check && check.revision === revision && check.result.tagId === tag.id ? check.result : null
  useEffect(() => {
    setCheck(null)
    if (!revision) return
    let cancelled = false
    void window.api.previewCloseTagGoal(tag.id).then(result => {
      if (!cancelled) setCheck({ revision, result })
    }).catch(err => {
      if (cancelled) return
      setCheckingTag(null)
      work.toast(String(err), 'error')
    })
    return () => { cancelled = true }
  }, [revision, tag.id, work.toast])
  const [busy, setBusy] = useState(false)
  const reviews = work.snapshot.dailyBudgetReviews?.filter(review => review.tagId === tag.id)
  const approveDaily = async (key: string) => {
    if (busy) return
    setBusy(true)
    try {
      const ok = await window.api.approveDailyBudgetOnce({ tagId: tag.id, key })
      props.onCalendarMutated?.()
      if (ok) work.toast(t('已单次放行，任务将按依赖顺序自动派发'), 'success')
      else work.toast(t('任务已变更或正在启动，请刷新后查看'), 'error')
    } catch (err) {
      work.toast(String(err), 'error')
    } finally {
      setBusy(false)
    }
  }
  const [attachments, setAttachments] = useState<GanttRow[]>([])
  const [injection, setInjection] = useState<{ text: string; nonce: number } | null>(null)
  useEffect(() => setCheckingTag(null), [tag.id, closed])
  const saveModel = useCallback(
    (model: WorkProfile['model']) => work.save(threadId, { model }),
    [work.save, threadId]
  )
  const confirm = async (action: 'schedule' | 'discard' | 'launch') => {
    if (!plan || busy) return
    setBusy(true)
    try {
      const ids = await window.api.confirmTagPlan({
        tagId: tag.id,
        id: plan.id,
        action,
        selectedStepIndices: action === 'discard' ? undefined : selectedStepIndices,
        idempotencyKey: `confirm:${tag.id}:${plan.id}:${action}:${selectedStepIndices.join(',')}`
      })
      clearPlan(plan.id)
      if (ids.length) {
        props.onCalendarMutated?.()
        work.toast(t('已排入 {0} 项任务', ids.length), 'success')
      }
    } catch (err) {
      work.toast(String(err), 'error')
      await refreshPlan()
    } finally {
      setBusy(false)
    }
  }
  const handleConfirmClose = async () => {
    if (busy || !closePreview || closePreview.unfinishedTaskIds.length) return
    setBusy(true)
    try {
      const res = await window.api.closeTagGoal?.({
        tagId: tag.id,
        cleanCleanWorktrees: true
      })
      if (!res?.ok) {
        work.toast(res?.error || t('关闭目标失败'), 'error')
        return
      }
      clearPlan()
      setCheckingTag(null)
      props.onBoardChanged?.()
      props.onCalendarMutated?.()
      work.toast(t('标签目标已收口'), 'success')
    } catch (err) {
      work.toast(String(err), 'error')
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
            disabled={closed}
            onClick={() => setInjection({ text: `${displaySlash(CHAT_SKILLS.breakdown)} ${own?.context || tag.name}`, nonce: Date.now() })}
          >
            <ListTree size={14} className="inline mr-1" />
            <span className="@max-[320px]:sr-only">{t('拆解任务')}</span>
          </button>
          <button className={`${link} shrink-0`} title={t('目标与模型')} onClick={() => setEditing(!editing)} aria-expanded={editing}>
            <Settings2 size={14} className="inline mr-1" />
            <span className="@max-[320px]:sr-only">{t('目标与模型')}</span>
          </button>
          {closed ? (
            <span className="shrink-0 text-emerald-700">
              <CheckCircle2 size={14} className="inline mr-1" />{t('已收口')}
            </span>
          ) : <button
            type="button"
            disabled={busy}
            className={`${link} shrink-0`}
            title={t('检查并收口目标')}
            aria-expanded={checkingTag === tag.id}
            onClick={() => setCheckingTag(current => current === tag.id ? null : tag.id)}
          >
            <CheckCircle2 size={14} className="inline mr-1" />
            <span className="@max-[320px]:sr-only">{t('收口')}</span>
          </button>}
        </div>
        {reviews?.map(review => (
          <section key={review.key} className="mx-3 mb-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 space-y-1 text-amber-900">
            <strong>{review.reason}</strong>
            <ol className="list-decimal pl-5 break-words">
              {review.titles.map((title, index) => <li key={index}>{title}</li>)}
            </ol>
            <p>{t('仅限今天本次应用运行期间的首次派发，保留任务依赖和标签预算，不更改全局限额。')}</p>
            <button type="button" className={link} disabled={busy} onClick={() => void approveDaily(review.key)}>
              {t('仅放行这 {0} 项一次', review.titles.length)}
            </button>
          </section>
        ))}
        {revision && !closePreview && <p role="status" className="mx-3 mb-2">{t('正在检查目标和工作目录…')}</p>}
        {closePreview && (
          <div className="mx-3 mb-2 rounded-lg border border-[#D8E1F0] bg-[#FAFBFD] p-2.5 space-y-1.5 text-[11.5px]">
            <div className="font-semibold text-[#1F2329]">
              {t('目标收口检查 · 剩余 {0} 项未完成 · 共享文件 {1} 个', closePreview.unfinishedTaskIds.length, closePreview.sharedFileCount)}
            </div>
            {closePreview.unfinishedTaskIds.length > 0 && (
              <p className="text-amber-700">
                {t('仍有 {0} 项未完成任务，请先验收闭环后再关闭目标', closePreview.unfinishedTaskIds.length)}
              </p>
            )}
            {closePreview.dirtyWorktrees.length > 0 && (
              <p className="text-amber-700">
                {t('以下未提交 Worktree 将自动保留，不会删除：{0}', closePreview.dirtyWorktrees.map((w) => w.path).join(', '))}
              </p>
            )}
            <div className="flex items-center gap-3 pt-1">
              <button type="button" className={link} onClick={() => setCheckingTag(null)}>
                {t('取消')}
              </button>
              <button
                type="button"
                disabled={busy || closePreview.unfinishedTaskIds.length > 0}
                onClick={() => void handleConfirmClose()}
                className="cursor-pointer bg-primary rounded-md text-white px-2.5 py-1 disabled:opacity-50"
              >
                {t('确认收口目标')}
              </button>
            </div>
          </div>
        )}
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
            {revisionChanged && <p role="status">{t('草案已更新，请重新核对并选择步骤')}</p>}
            {plan.steps.map((step, i) => {
              const preset = toolToBrandPreset(step.agentTool ?? null)
              const isHumanGate = step.gate !== 'auto'
              const checked = selectedStepIndices.includes(i)
              return (
                <div className={`bg-white rounded-md border p-2 ${checked ? 'border-[#E3E7EF]' : 'border-[#E5E7EB] opacity-60'}`} key={i}>
                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={() => togglePlanStep(i)}
                        className="rounded border-[#C9CDD4] accent-[#245BDB]"
                      />
                      <strong className="truncate">
                        {i + 1}. {step.title}
                      </strong>
                    </label>
                    {preset && <ProviderBrandIcon presetId={preset} className="size-3.5 shrink-0 text-[#1F2329]" />}
                  </div>
                  <div className="text-primary mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                    <span>
                      {shortDate(step.startAt)} {clockTime(step.startAt)} – {clockTime(step.endAt)} ·{' '}
                      {step.agentTool || t('手动')}
                      {step.agentTool && step.agentModel && ` · ${step.agentModel}`}
                      {step.agentTool && step.agentEffort && step.agentEffort !== 'default' && ` (${step.agentEffort})`}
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
              <button disabled={busy || !selectedStepIndices.length} className={link} onClick={() => void confirm('schedule')}>
                {t('仅排入日历')}
              </button>
              {selectedStepIndices.some(i => plan.steps[i].agentTool) && (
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
        threadTitle={tag.name}
        hasPendingDecision={Boolean(plan || (work.index.byTag.get(tag.id)?.length ?? 0) > 0)}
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
