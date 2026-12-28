import type { GanttRow, SessionRuntimeState } from '../../../shared/types'

export function applySessionUpdate(rows: GanttRow[], state: SessionRuntimeState): GanttRow[] {
  let changed = false
  const nextRows = rows.map((row) => {
    if (row.tool !== state.tool || row.sessionId !== state.sessionId) {
      return row
    }
    if (row.completion === 'local') return row
    changed = true
    return {
      ...row,
      lastMessageTs: state.lastMessageTs,
      status: state.status,
      turns: state.turns,
      startedAt: state.startedAt,
      endedAt: state.endedAt,
      sessionTitle: state.title || row.sessionTitle,
      summary: row.summary?.lastMessageTs === state.lastMessageTs ? row.summary ?? null : null
    }
  })
  return changed ? nextRows : rows
}
