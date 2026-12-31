import { taskStyles } from './mobile-tasks'
import { formatCliToolLabel } from '../../../../shared/agents'
import type { GanttRow } from '../../../../shared/types'
// Compact previews show link labels and readable text. Keep the original message untouched.
export function mobilePreviewText(text: string): string {
  return (
    text
      .replace(/!?\[([^\[\]\n]+)\]\((?:<[^>\n]+>|[^()\n]+)\)/g, '$1')
      // A length-limited snippet may end before the closing link delimiter.
      .replace(/!?\[([^\[\]\n]+)\]\(<?(?:\/|https?:\/\/)[^)\n]*…$/, '$1…')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim()
  )
}

export function MobileTaskSummary({ row }: { row: GanttRow }) {
  const { tone, icon: Icon, label } = taskStyles[row.status]
  const metadata = [
    row.projectName,
    row.workerName,
    row.priority ?? 'P1',
    row.tool && formatCliToolLabel(row.tool),
    row.tagName && !row.taskTitle.includes(row.tagName) && '#' + row.tagName
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <span className="flex gap-2.5 min-w-0" data-tone={tone}>
      <Icon size={17} className="mt-0.5 shrink-0 text-[var(--tone)]" />
      <span className="lines">
        <b>{row.taskTitle}</b>
        <small>
          <em>{label()}</em>
          {metadata}
        </small>
      </span>
    </span>
  )
}
