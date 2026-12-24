import { TOOL_LABELS } from '../../../shared/agents'
import { singlePlannedBlock } from '../../../shared/calendar-events'
import { t } from '../../../shared/i18n'
import type { GanttCompletionInput, GanttRow } from '../../../shared/types'
import { formatDateTimeShort, rowProjectName } from './gantt-math'
import { TOOL_META } from './ui-tokens'

export type RowCompletionMode =
  | 'unavailable'
  | 'answering'
  | 'native_archived'
  | 'local_completed'
  | 'open'

export interface RowCompletionControl {
  mode: RowCompletionMode
  completed: boolean
  canReopenLocally: boolean
  canCompleteLocally: boolean
  disabled: boolean
  actionLabel: string
  tooltipText: string
  ariaLabel: string
  blockedToastMessage: string | null
}

/**
 * Resolves completion button capabilities, copy, and accessibility attributes
 * strictly from the row's underlying state (`bindingSource`, `status`, `completion`)
 * so hover tooltip, aria-describedby, aria-label, title, and click outcome stay aligned.
 */
export function resolveRowCompletionControl(row: GanttRow): RowCompletionControl {
  const unavailable = row.bindingSource === 'unavailable'
  const completed = Boolean(row.completion)

  let mode: RowCompletionMode
  let actionLabel: string
  let tooltipText: string
  let blockedToastMessage: string | null = null

  if (unavailable) {
    mode = 'unavailable'
    actionLabel = t('已绑定的会话暂不可用，请启用对应智能体或刷新会话')
    tooltipText = t('会话不可用')
    blockedToastMessage = actionLabel
  } else if (row.status === 'answering') {
    mode = 'answering'
    actionLabel = t('请等待回答结束后再标记完成')
    tooltipText = t('回答中，暂不可完成')
    blockedToastMessage = t('会话还在回答中，请等待结束后再标记完成')
  } else if (row.completion === 'native') {
    mode = 'native_archived'
    actionLabel = t('请在原生客户端恢复后刷新')
    tooltipText = t('请在原生客户端恢复后刷新')
    blockedToastMessage = t('请在原生客户端恢复该会话后刷新')
  } else if (row.completion === 'local') {
    mode = 'local_completed'
    actionLabel = t('在 CalCode 重新打开')
    tooltipText = t('点击重新打开')
  } else {
    mode = 'open'
    actionLabel = t('在 CalCode 标记完成')
    tooltipText = t('点击标记完成')
  }

  const ariaLabel = [
    t('{0}「{1}」', actionLabel, row.taskTitle),
    row.tool && TOOL_META[row.tool].label,
    row.sessionTitle,
    row.sessionId
  ].filter(Boolean).join(' · ')

  return {
    mode,
    completed,
    canReopenLocally: mode === 'local_completed',
    canCompleteLocally: mode === 'open',
    disabled: mode === 'unavailable',
    actionLabel,
    tooltipText,
    ariaLabel,
    blockedToastMessage
  }
}

export interface ExecuteRowCompletionDeps {
  setGanttCompletion: (input: GanttCompletionInput) => Promise<{ synced: boolean; message: string }>
  confirmQuestioning: (message: string) => boolean
  updateRows: (updater: (items: GanttRow[]) => GanttRow[]) => void
  showToast: (message: string, type?: 'info' | 'success' | 'error') => void
  invalidateBoard: () => void
  setPendingCompletionId: (rowId: string | null) => void
}

export type RowCompletionOutcome =
  | { kind: 'blocked'; mode: RowCompletionMode; message: string }
  | { kind: 'cancelled' }
  | { kind: 'completed'; message: string }
  | { kind: 'reopened'; message: string }
  | { kind: 'error'; message: string }

export async function executeRowCompletionToggle(
  row: GanttRow,
  deps: ExecuteRowCompletionDeps
): Promise<RowCompletionOutcome> {
  const control = resolveRowCompletionControl(row)
  if (control.blockedToastMessage !== null) {
    deps.showToast(control.blockedToastMessage, 'info')
    return { kind: 'blocked', mode: control.mode, message: control.blockedToastMessage }
  }

  const completing = control.canCompleteLocally
  const block = singlePlannedBlock(row)
  const needsConfirm = completing && row.status === 'questioning'
  if (needsConfirm && row.tool) {
    const message = [
      t('将这条任务标记为完成？'),
      `${TOOL_LABELS[row.tool]} · ${row.sessionId}`,
      [rowProjectName(row), block && formatDateTimeShort(block.startAt)].filter(Boolean).join(' · '),
      `「${row.taskTitle.replace(/\s+/g, ' ').slice(0, 90)}」`,
      row.sessionTitle?.replace(/\s+/g, ' ').slice(0, 120),
      t('智能体正在等待你的答复。')
    ].filter(Boolean).join('\n')
    if (!deps.confirmQuestioning(message)) return { kind: 'cancelled' }
  }

  deps.setPendingCompletionId(row.rowId)
  try {
    const result = await deps.setGanttCompletion({
      taskKey: row.taskKey,
      tool: row.tool,
      sessionId: row.sessionId,
      bindingSource: row.bindingSource,
      lastMessageTs: row.lastMessageTs ?? null,
      eventId: block?.eventId ?? null,
      previous: row.completion ?? null,
      confirmed: needsConfirm
    })
    deps.updateRows(items =>
      items.map(item => {
        if (
          item.rowId !== row.rowId ||
          item.sessionId !== row.sessionId ||
          item.tool !== row.tool ||
          item.taskKey !== row.taskKey
        ) {
          return item
        }
        if (completing) {
          return { ...item, completion: 'local', status: 'completed' }
        }
        return {
          ...item,
          completion: undefined,
          status: item.tool === null && item.sessionId === null ? 'unlinked' : 'answered'
        }
      })
    )
    deps.showToast(result.message, 'success')
    return { kind: completing ? 'completed' : 'reopened', message: result.message }
  } catch (err) {
    const raw = err instanceof Error ? err.message : t('任务状态更新失败')
    const message = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim() || raw
    deps.showToast(message, 'error')
    return { kind: 'error', message }
  } finally {
    deps.invalidateBoard()
    deps.setPendingCompletionId(null)
  }
}
