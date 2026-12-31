import {
  AlertTriangle,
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
import type { UnifiedTaskStatus, UnifiedTaskStatusKind } from '../utils/calendar-task-status'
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

const STATUS_ICONS: Record<UnifiedTaskStatusKind, LucideIcon> = {
  answering: LoaderCircle,
  questioning: CircleQuestionMark,
  answered: Clock3,
  ready_review: ClipboardCheck,
  completed: CircleCheck,
  cancelled: CircleMinus,
  error: CircleAlert,
  unlinked: Unlink2,
  unavailable: FileX,
  stopping: LoaderCircle,
  pending_start: Clock3,
  queued: Clock3,
  preparing: LoaderCircle,
  launching: LoaderCircle,
  interrupted: AlertTriangle,
  missed: AlertTriangle,
  launch_failed: CircleAlert
}

const READY_REVIEW_STYLE = {
  bg: '#ECFDF5',
  text: '#047857',
  dot: '#047857',
  border: '#6EE7B7',
  dashed: false
}

const SPINNING_STATUS_KINDS = new Set<UnifiedTaskStatusKind>([
  'answering',
  'preparing',
  'launching',
  'stopping'
])

export function resolveStatusBadgeStyle(kind: UnifiedTaskStatusKind) {
  switch (kind) {
    case 'ready_review':
      return READY_REVIEW_STYLE
    case 'answering':
    case 'preparing':
    case 'launching':
      return STATUS_META.answering
    case 'questioning':
    case 'interrupted':
    case 'missed':
      return STATUS_META.questioning
    case 'answered':
    case 'pending_start':
    case 'queued':
    case 'stopping':
      return STATUS_META.answered
    case 'completed':
      return STATUS_META.completed
    case 'cancelled':
      return STATUS_META.cancelled
    case 'error':
    case 'launch_failed':
      return STATUS_META.error
    case 'unavailable':
      return { ...STATUS_META.unlinked, dashed: false }
    case 'unlinked':
    default:
      return STATUS_META.unlinked
  }
}

export interface TaskStatusBadgeProps {
  status?: SessionStatus
  /** True when a previously bound session is no longer readable on disk. */
  unavailable?: boolean
  /** True when the row has an active triage item awaiting human review. */
  readyReview?: boolean
  /** Canonical status from `resolveUnifiedTaskStatus`; drives kind, label, icon, and tooltip directly. */
  unified?: UnifiedTaskStatus
  /** Primitive alternative to `unified` for memoized calendar cards. */
  kind?: UnifiedTaskStatusKind
  /** Optional explicit label text (defaults to unified.label or derived status label). */
  labelOverride?: string
  /** Optional explicit tooltip text (defaults to unified.title or derived status title). */
  titleOverride?: string
  /** High-contrast translucent white badge when rendered inside a selected dark card. */
  inverted?: boolean
  /** Hide label text on very narrow calendar event cards while keeping the icon visible. */
  hideLabelOnNarrow?: boolean
  /** Adds `data-calendar-status-pill` for Calendar layout assertions. */
  calendarPillAttr?: boolean
  size?: 'xs' | 'sm'
  className?: string
}

export function TaskStatusBadge({
  status = 'unlinked',
  unavailable = false,
  readyReview = false,
  unified,
  kind,
  labelOverride,
  titleOverride,
  inverted = false,
  hideLabelOnNarrow = false,
  calendarPillAttr = false,
  size = 'xs',
  className = ''
}: TaskStatusBadgeProps) {
  const displayKind: UnifiedTaskStatusKind = kind ?? (
    unified
      ? unified.kind
      : unavailable
        ? 'unavailable'
        : readyReview
          ? 'ready_review'
          : status
  )
  const Icon = STATUS_ICONS[displayKind]
  const showError = displayKind === 'error' || displayKind === 'launch_failed'
  const meta = resolveStatusBadgeStyle(displayKind)
  const label =
    labelOverride ??
    (unified
      ? unified.label
      : unavailable
        ? t(UNAVAILABLE_SESSION_LABEL)
        : displayKind === 'ready_review'
          ? t('待验收')
          : STATUS_META[status].label)
  const title =
    titleOverride ??
    (unified
      ? unified.title
      : t(
          '状态：{0} · {1}',
          label,
          unavailable
            ? t('已绑定的会话暂时无法读取，可重新绑定或刷新')
            : displayKind === 'ready_review'
              ? STATUS_META.answered.description
              : STATUS_META[status].description
        ))
  const sizeClass =
    size === 'sm'
      ? 'gap-1 px-1.5 text-[11.5px] h-[17px] leading-[14px]'
      : 'gap-0.5 px-1 text-[10px] h-[16px] leading-none'
  const isSpinning = SPINNING_STATUS_KINDS.has(displayKind)

  return (
    <span
      data-task-status={displayKind}
      data-status-style={showError ? 'alert' : 'badge'}
      {...(calendarPillAttr ? { 'data-calendar-status-pill': displayKind } : {})}
      title={title}
      style={
        inverted
          ? {
              backgroundColor: 'rgba(255, 255, 255, 0.2)',
              borderColor: 'rgba(255, 255, 255, 0.28)',
              color: '#fff'
            }
          : {
              backgroundColor: showError ? meta.text : meta.bg,
              borderColor: showError ? meta.text : meta.border,
              color: showError ? '#fff' : meta.text
            }
      }
      className={`shrink-0 inline-flex items-center rounded border whitespace-nowrap ${sizeClass} ${
        showError ? 'font-semibold' : 'font-medium'
      } ${!inverted && meta.dashed ? 'border-dashed' : ''} ${
        hideLabelOnNarrow ? '@max-[120px]/event:px-0.5' : ''
      } ${className}`}
    >
      <Icon
        aria-hidden="true"
        className={`${size === 'sm' ? 'size-3' : 'size-2.5'} shrink-0 ${
          isSpinning ? 'motion-safe:animate-spin' : ''
        }`}
        strokeWidth={2.25}
      />
      <span className={hideLabelOnNarrow ? '@max-[130px]/event:hidden' : undefined}>{label}</span>
    </span>
  )
}
