import { useId, useState } from 'react'
import {
  AlertTriangle,
  ArrowUpRight,
  Calendar,
  ChevronDown,
  ChevronRight,
  CircleDot,
  CircleX,
  GitPullRequest,
  Loader2,
  MessageSquare,
  MessageSquareCode,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  Trash2,
  type LucideIcon
} from 'lucide-react'
import { TOOL_LABELS } from '../../../shared/agents'
import { providerName, repositoryLabel } from '../../../shared/github'
import { t } from '../../../shared/i18n'
import type {
  GithubAutomationExecutionItem,
  GithubEventKind,
  GithubEventStatus,
  GithubTriggerBinding,
  GithubTriggerEvent,
  ProjectRecord
} from '../../../shared/types'
import { evaluationReason, formatAutomationTime, isSameLocalDay, triggerCalendarTime } from '../utils/automation-events'
import { deliveryModeLabel, workflowDisplayName, workflowEventBadges } from '../utils/project-workflow'

type WorkflowDetailsProps = {
  runs: GithubAutomationExecutionItem[]
  onSelectProject: (project: ProjectRecord) => void
  onEdit: () => void
  onJumpToCalendar?: (targetMs?: number) => void
} & (
  | { project: ProjectRecord; binding?: never; upcoming: GithubAutomationExecutionItem[] }
  | {
      project: ProjectRecord | null
      binding: GithubTriggerBinding
      qualifier: string
      events: GithubTriggerEvent[]
      enabled: boolean
      nowMs: number
      polling: boolean
      pendingActions: Set<string>
      onPollNow: (binding: GithubTriggerBinding) => void
      onDeleteBinding?: (binding: GithubTriggerBinding) => void
      onToggleAutoCalendar?: (binding: GithubTriggerBinding, enabled: boolean) => void
    }
)

function formatRelative(ts: number | null | undefined, nowMs: number): string {
  if (!ts || !Number.isFinite(ts)) return t('尚未拉取')
  const minutes = Math.floor((nowMs - ts) / 60_000)
  if (minutes < 1) return t('刚刚')
  if (minutes < 60) return t('{0} 分钟前', minutes)
  if (minutes < 1440) return t('{0} 小时前', Math.floor(minutes / 60))
  return formatAutomationTime(ts)
}

const kinds: Record<GithubEventKind, { icon: LucideIcon; label: string }> = {
  issue: { icon: CircleDot, label: 'Issue' },
  pull_request: { icon: GitPullRequest, label: 'PR' },
  comment: { icon: MessageSquare, get label() { return t('评论') } },
  review_comment: { icon: MessageSquareCode, get label() { return t('Review 评论') } },
  ci: { icon: CircleX, get label() { return t('CI 失败') } }
}

const statuses = {
  new: { get label() { return t('新事件') }, color: 'text-primary' },
  observing: { get label() { return t('观察中') }, color: 'text-[#9A3412]' },
  merged: { get label() { return t('已合并') }, color: 'text-text-secondary' },
  evaluating: { get label() { return t('评估中') }, color: 'text-primary' },
  interrupted: { get label() { return t('中断待核查') }, color: 'text-[#92400E]' },
  scheduled: { get label() { return t('已排入日历') }, color: 'text-[#4E5969]' },
  ignored: { get label() { return t('已忽略') }, color: 'text-text-secondary' },
  failed: { get label() { return t('处理失败') }, color: 'text-[#B91C1C]' }
} satisfies Record<GithubEventStatus, { label: string; color: string }>

const DEFAULT_VISIBLE_MANUAL_ROWS = 10

function runStatus(run: GithubAutomationExecutionItem) {
  const { automation } = run
  const state = automation.runState ?? automation.status
  if (automation.closedAt != null || state === 'completed' || automation.prState === 'merged') {
    return { label: t('已完成'), color: 'text-[#15803D]' }
  }
  if (state === 'stopping') return { label: t('停止中'), color: 'text-[#C2410C]' }
  if (state === 'running' || state === 'preparing') return { label: t('执行中'), color: 'text-primary' }
  if (state === 'waiting_human') return { label: t('待人工介入'), color: 'text-[#C2410C]' }
  if (state === 'ready' || state === 'in_review') return { label: t('待验收'), color: 'text-[#15803D]' }
  if (state === 'blocked') return { label: t('等待前置'), color: 'text-[#92400E]' }
  if (state === 'queued') return { label: t('排队中'), color: 'text-primary' }
  if (state === 'failed' || state === 'interrupted') return statuses.failed
  if (state === 'missed') return { label: t('已错过'), color: 'text-[#92400E]' }
  if (state === 'cancelled') return { label: t('已停止'), color: 'text-text-secondary' }
  if (state === 'dropped') return statuses.ignored
  if (state === 'created' || automation.createdSessionId) {
    return { label: t('已创建会话'), color: 'text-primary' }
  }
  return statuses.scheduled
}

function eventTitle(event: GithubTriggerEvent) {
  // Both providers append the author to generated comment titles. Show it once below the title.
  const suffix = ` (${event.senderLogin})`
  return (event.kind === 'comment' || event.kind === 'review_comment') && event.title.endsWith(suffix)
    ? event.title.slice(0, -suffix.length)
    : event.title
}

const actionClass = 'inline-flex h-7 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium text-[#4E5969] hover:bg-canvas hover:text-text-primary cursor-pointer disabled:opacity-50 disabled:cursor-default'

type ExternalWorkflowProps = Extract<WorkflowDetailsProps, { binding: GithubTriggerBinding }>

function WorkflowConfiguration({ project, binding, onEdit, onDeleteBinding, pendingActions, panelId, open }: Pick<
  ExternalWorkflowProps, 'project' | 'binding' | 'onEdit' | 'onDeleteBinding' | 'pendingActions'
> & {
  panelId: string
  open: boolean
}) {
  const deleting = pendingActions.has(`delete:${binding.id}`)
  const source = [providerName(binding), workflowEventBadges(binding).join(' / ')].filter(Boolean).join(' · ')
  const skillSummary =
    binding.executionSkill === ''
      ? t('不使用技能（标准直跑）')
      : binding.executionSkill?.trim() ||
        (project?.executionSkill?.trim()
          ? t('跟随项目默认（{0}）', project.executionSkill.trim())
          : t('未设置'))
  return (
    <div id={panelId} hidden={!open} className="mt-3 border-t border-[#EBEDF0] pt-3 text-xs">
      <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-5 gap-y-2 leading-5 [overflow-wrap:anywhere]">
        <dt className="text-text-secondary">{t('仓库')}</dt>
        <dd>{repositoryLabel(binding)}</dd>
        <dt className="text-text-secondary">{t('触发来源')}</dt>
        <dd>
          {source}
          {binding.labels.length > 0 && (
            <span className="ml-3">{t('过滤标签：{0}', binding.labels.join(', '))}</span>
          )}
        </dd>
        {binding.agentTool && (
          <>
            <dt className="text-text-secondary">{t('默认执行智能体')}</dt>
            <dd>{TOOL_LABELS[binding.agentTool] ?? binding.agentTool}</dd>
          </>
        )}
        <dt className="text-text-secondary">{t('交付')}</dt>
        <dd>{deliveryModeLabel(binding.deliveryMode)}</dd>
        <dt className="text-text-secondary">{t('执行技能')}</dt>
        <dd className="font-mono">{skillSummary}</dd>
        <dt className="text-text-secondary">{t('执行前提示词')}</dt>
        <dd className="max-w-[90ch] whitespace-pre-wrap">{binding.preRunPrompt?.trim() || t('未设置')}</dd>
      </dl>
      <div className="mt-2 flex items-center justify-end gap-2">
        <button type="button" className={actionClass} disabled={deleting} onClick={onEdit}>
          <Pencil className="size-3.5" />
          {t('编辑工作流')}
        </button>
        {onDeleteBinding && (
          <button
            type="button"
            className="h-7 inline-flex items-center gap-1.5 px-2 rounded-md text-[#B91C1C] hover:bg-[#FEF2F2] cursor-pointer disabled:opacity-50"
            disabled={deleting}
            onClick={() => onDeleteBinding(binding)}
          >
            {deleting ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
            {t('删除工作流')}
          </button>
        )}
      </div>
    </div>
  )
}

function WorkflowHeader(props: WorkflowDetailsProps) {
  const { project, binding, onEdit, onSelectProject } = props
  const [showConfig, setShowConfig] = useState(false)
  const panelId = useId()
  const title = binding ? workflowDisplayName(binding) : t('手动任务')
  return (
    <div className="border-b border-[#EBEDF0] py-3.5">
      <div className="flex items-center justify-between gap-x-3 gap-y-1 @max-[580px]:flex-wrap">
        <div className="flex min-w-0 max-w-full items-center gap-2">
          {project && (
            <>
              <button
                type="button"
                title={project.name}
                onClick={() => onSelectProject(project)}
                className="max-w-40 @max-[580px]:max-w-24 truncate text-text-secondary hover:text-primary cursor-pointer"
              >
                {project.name}
              </button>
              <ChevronRight className="size-3.5 shrink-0 text-text-muted" />
            </>
          )}
          <h2 className="min-w-0 flex flex-wrap items-baseline gap-x-2 text-[16px] font-semibold tracking-tight" title={title}>
            <span className="truncate">{title}</span>
            {binding && props.qualifier && (
              <span className="text-xs font-normal text-text-secondary [overflow-wrap:anywhere]">{props.qualifier}</span>
            )}
          </h2>
          {binding && (
            <span className={`ml-1 shrink-0 text-xs ${props.enabled ? 'text-[#18734E]' : 'text-text-secondary'}`}>
              {props.enabled ? t('运行中') : t('已暂停')}
            </span>
          )}
        </div>
        {binding ? (
          <div className="-mr-2 flex shrink-0 items-center gap-1 @max-[580px]:-ml-2">
            {props.onToggleAutoCalendar && (
              <button
                type="button"
                className={actionClass}
                disabled={props.pendingActions.has(`delete:${binding.id}`) || props.pendingActions.has(`toggle:${binding.id}`)}
                onClick={() => props.onToggleAutoCalendar?.(binding, !props.enabled)}
              >
                {props.enabled ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                {props.enabled ? t('暂停') : t('启用')}
              </button>
            )}
            <button
              type="button"
              aria-controls={panelId}
              aria-expanded={showConfig}
              className={`${actionClass} aria-expanded:bg-canvas`}
              onClick={() => setShowConfig(!showConfig)}
            >
              {t('工作流配置')}
              <ChevronDown className={`size-3.5 ${showConfig ? 'rotate-180' : ''}`} />
            </button>
          </div>
        ) : (
          <button type="button" className={`${actionClass} -mr-2 shrink-0`} onClick={onEdit}>
            <Pencil className="size-3.5" />
            {t('任务设置')}
          </button>
        )}
      </div>
      {binding?.lastError && (
        <div role="alert" className="flex items-start gap-2 mt-2 text-xs text-[#B91C1C] [overflow-wrap:anywhere]">
          <AlertTriangle className="size-4 shrink-0" />
          {t('上次拉取异常：{0}', binding.lastError)}
        </div>
      )}
      {!binding && project?.executionSkill?.trim() && (
        <p className="mt-1.5 text-xs text-text-secondary">
          {t('默认执行技能：{0}', project.executionSkill.trim())}
        </p>
      )}
      {binding && <WorkflowConfiguration {...props} open={showConfig} panelId={panelId} />}
    </div>
  )
}

function TriggerSummary({ event, binding, showTime }: {
  event: GithubTriggerEvent
  binding: GithubTriggerBinding
  showTime: boolean
}) {
  const { icon: Icon, label } = kinds[event.kind]
  const kind = event.kind === 'pull_request' && binding.provider === 'gitlab' ? 'MR' : label
  const reason = evaluationReason(event)
  return (
    <div className="flex min-w-0 items-start gap-2.5">
      <span className="mt-0.5 shrink-0 text-text-secondary" title={kind}>
        <Icon className="size-4" />
        <span className="sr-only">{kind}</span>
      </span>
      <div className="min-w-0 leading-5 [overflow-wrap:anywhere]">
        <a
          href={event.url}
          target="_blank"
          rel="noreferrer"
          title={t('打开 {0} 原文', providerName(binding))}
          className="inline-flex max-w-full items-center gap-1 align-top font-medium hover:text-primary focus-visible:text-primary"
        >
          <span>{eventTitle(event)}</span>
          <ArrowUpRight className="size-3.5 shrink-0 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100" />
        </a>
        <p className="text-xs leading-[18px] text-text-secondary">
          @{event.senderLogin}
          {showTime && <span className="ml-2">{t('触发于 {0}', formatAutomationTime(event.eventAt))}</span>}
          {reason && <><span className="mx-1.5 text-text-muted">·</span>{reason}</>}
        </p>
      </div>
    </div>
  )
}

export function WorkflowDetails(props: WorkflowDetailsProps) {
  const { binding, runs, onJumpToCalendar } = props
  const [showAllRecent, setShowAllRecent] = useState(false)
  const [showAllUpcoming, setShowAllUpcoming] = useState(false)
  const items = binding ? props.events : runs
  const upcoming = binding ? [] : props.upcoming
  const visibleItems = !binding && !showAllRecent
    ? items.slice(0, DEFAULT_VISIBLE_MANUAL_ROWS)
    : items
  const visibleUpcoming = !binding && !showAllUpcoming
    ? upcoming.slice(0, DEFAULT_VISIBLE_MANUAL_ROWS)
    : upcoming
  const list = (rows: GithubTriggerEvent[] | GithubAutomationExecutionItem[]) => (
    <ul className="divide-y divide-[#EBEDF0]">
      {rows.map((item) => {
        const { id, event, status, at } = 'kind' in item
          ? { id: item.id, event: item, status: statuses[item.status], at: item.eventAt }
          : { id: item.eventId, event: null, status: runStatus(item), at: item.startAt }
        const linked = !event || event.calendarEventIds.length > 0
        const target = event && linked && onJumpToCalendar ? triggerCalendarTime(event, runs) : at
        const crossDay = !isSameLocalDay(at, target)
        return (
          <li
            key={id}
            className="group grid grid-cols-[minmax(0,1fr)_auto] @max-[480px]:grid-cols-1 items-center gap-x-5 gap-y-1 py-2.5 hover:bg-[#FAFBFC] focus-within:bg-[#FAFBFC]"
          >
            {event && binding ? (
              <TriggerSummary event={event} binding={binding} showTime={crossDay} />
            ) : (
              <span className="leading-5 [overflow-wrap:anywhere]">{item.title}</span>
            )}
            <div className="flex items-center justify-between gap-4 text-xs">
              <span className={status.color}>{status.label}</span>
              <div className="min-w-[112px] text-right tabular-nums text-text-secondary">
                {linked && onJumpToCalendar ? (
                  <button
                    type="button"
                    className="inline-flex h-7 items-center gap-1.5 hover:text-primary hover:underline cursor-pointer"
                    onClick={() => onJumpToCalendar(target)}
                    title={t('查看日历')}
                  >
                    <Calendar className="size-3.5" />
                    <span className="sr-only">{t('查看日历')}</span>
                    {formatAutomationTime(crossDay ? target : at)}
                  </button>
                ) : formatAutomationTime(at)}
              </div>
            </div>
          </li>
        )
      })}
    </ul>
  )
  return (
    <div className="flex-1 min-h-0 overflow-y-auto px-6 @max-[620px]:px-4 pb-4 text-[13px]">
      <WorkflowHeader {...props} />
      {(items.length > 0 || upcoming.length === 0) && (
        <section>
          <div className="flex flex-wrap items-center justify-between gap-2 pt-4 pb-1">
            <h3 className="text-xs font-medium text-text-secondary">{binding ? t('最近触发记录') : t('最近运行')}</h3>
            {binding && (
              <div className="flex items-center gap-1 text-xs text-text-secondary">
                <span>{t('上次拉取：{0}', formatRelative(binding.lastPollAt, props.nowMs))}</span>
                <button
                  type="button"
                  className={`${actionClass} -mr-2`}
                  disabled={props.polling || !props.enabled || props.pendingActions.has(`delete:${binding.id}`)}
                  aria-label={t('拉取此工作流')}
                  title={props.enabled ? t('拉取此工作流') : t('开启自动建日程后才可拉取')}
                  onClick={() => props.onPollNow(binding)}
                >
                  <RefreshCw className={`size-3.5 ${props.polling ? 'animate-spin' : ''}`} />
                </button>
              </div>
            )}
          </div>

          {visibleItems.length ? (
            <>
              {list(visibleItems)}
              {!binding && items.length > DEFAULT_VISIBLE_MANUAL_ROWS && (
                <div className="pt-2">
                  <button
                    type="button"
                    onClick={() => setShowAllRecent((prev) => !prev)}
                    className="text-xs font-medium text-primary hover:underline cursor-pointer"
                  >
                    {showAllRecent ? t('收起') : t('显示全部（共 {0} 条）', items.length)}
                  </button>
                </div>
              )}
            </>
          ) : (
            <p className="py-10 text-center text-xs text-text-secondary">
              {!binding
                ? t('在该项目下手动新建或排期任务后，执行记录将在这里展示。')
                : props.enabled
                  ? t('拉取工作流或等待下次自动检查。')
                  : t('启用工作流后开始监听事件。')}
            </p>
          )}
        </section>
      )}
      {visibleUpcoming.length > 0 && (
        <section>
          <h3 className="pt-4 pb-1 text-xs font-medium text-text-secondary">{t('后续排期')}</h3>
          {list(visibleUpcoming)}
          {!binding && upcoming.length > DEFAULT_VISIBLE_MANUAL_ROWS && (
            <div className="pt-2">
              <button
                type="button"
                onClick={() => setShowAllUpcoming((prev) => !prev)}
                className="text-xs font-medium text-primary hover:underline cursor-pointer"
              >
                {showAllUpcoming ? t('收起') : t('显示全部（共 {0} 条）', upcoming.length)}
              </button>
            </div>
          )}
        </section>
      )}
    </div>
  )
}
