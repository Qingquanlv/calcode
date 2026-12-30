import {
  CircleAlert,
  CircleCheck,
  CircleMinus,
  CircleQuestionMark,
  ClipboardCheck,
  Clock3,
  FileX,
  LoaderCircle,
  Unlink2,
  type LucideIcon
} from 'lucide-react'
import { t } from '../../../shared/i18n'
import { UNAVAILABLE_SESSION_LABEL } from '../../../shared/session-status'
import {
  resolveTaskSourceKind,
  type SessionStatus,
  type TaskPriority,
  type TaskSourceKind
} from '../../../shared/types'
import { PRIORITY_META, STATUS_META, TASK_SOURCE_META } from '../utils/ui-tokens'

export interface TaskSourceBadgeProps {
  /** Task source kind ('github' | 'gitlab' | 'manual'); missing or unknown values fall back to 'manual'. */
  sourceKind?: TaskSourceKind | string | null
  /** Optional explicit source label override (e.g. GitHub, GitLab). */
  sourceLabel?: string | null
  /** Compact size for dense calendar event blocks; default 'sm' for Gantt & Detail views. */
  size?: 'xs' | 'sm'
  /** High-contrast translucent white badge when rendered inside a selected dark card. */
  inverted?: boolean
  className?: string
}

export function TaskSourceBadge({
  sourceKind,
  sourceLabel = null,
  size = 'sm',
  inverted = false,
  className = ''
}: TaskSourceBadgeProps) {
  const trimmedOverride = sourceLabel?.trim() || null
  const resolvedSource = resolveTaskSourceKind(sourceKind)
  const sourceMeta = TASK_SOURCE_META[resolvedSource]
  const displayLabel = trimmedOverride ?? sourceMeta.shortLabel
  const tooltipLabel = trimmedOverride ?? sourceMeta.label

  const sizeClass =
    size === 'xs'
      ? 'px-1 py-0 text-[9.5px] leading-[14px] rounded-[3px]'
      : 'px-1.5 py-[1px] text-[10px] leading-[15px] rounded-[4px]'

  const invertedClass = 'bg-white/20 text-white border-white/35'

  return (
    <span
      data-task-source={trimmedOverride ? undefined : resolvedSource}
      title={t('任务来源：{0}', tooltipLabel)}
      style={
        inverted || trimmedOverride
          ? undefined
          : {
              backgroundColor: sourceMeta.bg,
              color: sourceMeta.text,
              borderColor: sourceMeta.border
            }
      }
      className={`inline-flex items-center font-medium border whitespace-nowrap ${sizeClass} ${
        inverted
          ? invertedClass
          : trimmedOverride
            ? 'bg-[#F2F3F5] text-[#4E5969] border-[#E5E7EB]'
            : ''
      } ${className}`}
    >
      {displayLabel}
    </span>
  )
}

export interface TaskMetaBadgesProps {
  priority?: TaskPriority | null
  /** Task source kind ('github' | 'gitlab' | 'manual'); falls back to 'manual' when missing. */
  sourceKind?: TaskSourceKind | string | null
  /** Optional explicit source label override (e.g. GitHub, GitLab) displayed beside priority. */
  sourceLabel?: string | null
  /** Whether to render the task source pill beside priority (defaults to true). */
  showSource?: boolean
  /** Compact size for dense calendar event blocks; default 'sm' for Gantt & Automation lists. */
  size?: 'xs' | 'sm'
  /** High-contrast translucent white badges when rendered inside a selected dark calendar card. */
  inverted?: boolean
  className?: string
}

export function TaskMetaBadges({
  priority = 'P1',
  sourceKind,
  sourceLabel = null,
  showSource = true,
  size = 'sm',
  inverted = false,
  className = ''
}: TaskMetaBadgesProps) {
  const resolvedPriority: TaskPriority =
    priority === 'P0' || priority === 'P2' ? priority : 'P1'
  const prioMeta = PRIORITY_META[resolvedPriority]

  const sizeClass =
    size === 'xs'
      ? 'px-1 py-0 text-[9.5px] leading-[14px] rounded-[3px]'
      : 'px-1.5 py-[1px] text-[10px] leading-[15px] rounded-[4px]'

  const invertedClass = 'bg-white/20 text-white border-white/35'

  return (
    <span className={`inline-flex items-center gap-1 shrink-0 align-middle ${className}`}>
      {showSource && (
        <TaskSourceBadge
          sourceKind={sourceKind}
          sourceLabel={sourceLabel}
          size={size}
          inverted={inverted}
        />
      )}
      <span
        data-task-priority={resolvedPriority}
        title={t('优先级：{0}', prioMeta.label)}
        style={
          inverted
            ? undefined
            : {
                backgroundColor: prioMeta.bg,
                color: prioMeta.text,
                borderColor: prioMeta.border
              }
        }
        className={`inline-flex items-center font-semibold border tabular-nums whitespace-nowrap ${sizeClass} ${
          inverted ? invertedClass : ''
        }`}
      >
        {prioMeta.shortLabel}
      </span>
    </span>
  )
}

const STATUS_ICONS: Record<SessionStatus | 'unavailable' | 'ready_review', LucideIcon> = {
  answering: LoaderCircle,
  questioning: CircleQuestionMark,
  answered: Clock3,
  ready_review: ClipboardCheck,
  completed: CircleCheck,
  cancelled: CircleMinus,
  error: CircleAlert,
  unlinked: Unlink2,
  unavailable: FileX
}

const READY_REVIEW_STYLE = {
  bg: '#ECFDF5',
  text: '#047857',
  border: '#6EE7B7',
  dashed: false
}

export interface TaskStatusBadgeProps {
  status: SessionStatus
  /** True when a previously bound session is no longer readable on disk. */
  unavailable?: boolean
  /** True when the row has an active triage item awaiting human review. */
  readyReview?: boolean
  size?: 'xs' | 'sm'
  className?: string
}

export function TaskStatusBadge({
  status,
  unavailable = false,
  readyReview = false,
  size = 'xs',
  className = ''
}: TaskStatusBadgeProps) {
  const displayStatus = unavailable ? 'unavailable' : readyReview ? 'ready_review' : status
  const Icon = STATUS_ICONS[displayStatus]
  const showError = displayStatus === 'error'
  const isReadyReview = displayStatus === 'ready_review'
  const statusMeta = STATUS_META[unavailable ? 'unlinked' : status]
  const meta = isReadyReview ? READY_REVIEW_STYLE : statusMeta
  const label = unavailable ? t(UNAVAILABLE_SESSION_LABEL) : isReadyReview ? t('待验收') : statusMeta.label
  const description = unavailable
    ? t('已绑定的会话暂时无法读取，可重新绑定或刷新')
    : isReadyReview
      ? STATUS_META.answered.description
      : statusMeta.description
  const sizeClass = size === 'sm' ? 'gap-1 px-1.5 text-[11.5px]' : 'gap-0.5 px-1 text-[10.5px]'

  return (
    <span
      data-task-status={displayStatus}
      data-status-style={showError ? 'alert' : 'badge'}
      title={t('状态：{0} · {1}', label, description)}
      style={{
        backgroundColor: showError ? meta.text : meta.bg,
        borderColor: showError ? meta.text : meta.border,
        color: showError ? '#fff' : meta.text
      }}
      className={`shrink-0 inline-flex items-center h-[17px] rounded border leading-[14px] whitespace-nowrap ${sizeClass} ${
        showError ? 'font-semibold' : 'font-medium'
      } ${
        !unavailable && meta.dashed ? 'border-dashed' : ''
      } ${className}`}
    >
      <Icon
        aria-hidden="true"
        className={`size-3 ${displayStatus === 'answering' ? 'motion-safe:animate-spin' : ''}`}
        strokeWidth={2.25}
      />
      <span>{label}</span>
    </span>
  )
}
