import type { DatabaseSync } from 'node:sqlite'
import type { AgentEffortLevel, CalendarEventAutomation } from '../../shared/types'
import type { RunInTransaction } from './schema'

export type TagPlanRevisionStatus = 'draft' | 'confirmed' | 'discarded' | 'superseded'

export interface TagPlanStep {
  title: string
  criteria: string
  startAt: number
  endAt: number
  after: number[]
  agentTool: CalendarEventAutomation['agentTool']
  agentModel?: string | null
  agentEffort?: AgentEffortLevel | null
  gate?: 'auto' | 'human'
  priority?: CalendarEventAutomation['priority']
  relativeTime?: boolean
}

export interface TagPlanRevision {
  id: string
  tagId: string
  projectId: string | null
  revision: number
  status: TagPlanRevisionStatus
  summary: string | null
  steps: TagPlanStep[]
  createdEventIds: string[]
  sourceMessageId: string | null
  createdAt: number
  decidedAt: number | null
}

interface TagPlanRevisionRow {
  id: string
  tag_id: string
  project_id: string | null
  revision: number
  status: TagPlanRevisionStatus
  summary: string | null
  steps_json: string
  created_event_ids_json: string
  source_message_id: string | null
  created_at: number
  decided_at: number | null
}

export class TagPlanRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly runInTransaction: RunInTransaction
  ) {}

  private mapRow(row: TagPlanRevisionRow): TagPlanRevision {
    let steps: TagPlanStep[] = []
    let createdEventIds: string[] = []
    try {
      steps = JSON.parse(row.steps_json) as TagPlanStep[]
    } catch {
      steps = []
    }
    try {
      createdEventIds = JSON.parse(row.created_event_ids_json) as string[]
    } catch {
      createdEventIds = []
    }
    return {
      id: row.id,
      tagId: row.tag_id,
      projectId: row.project_id,
      revision: row.revision,
      status: row.status,
      summary: row.summary,
      steps,
      createdEventIds,
      sourceMessageId: row.source_message_id,
      createdAt: row.created_at,
      decidedAt: row.decided_at
    }
  }

  countRevisions(tagId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM tag_plan_revisions WHERE tag_id = ?`)
      .get(tagId) as { cnt: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  getRevision(id: string): TagPlanRevision | null {
    const row = this.db
      .prepare(`SELECT * FROM tag_plan_revisions WHERE id = ?`)
      .get(id) as unknown as TagPlanRevisionRow | undefined
    return row ? this.mapRow(row) : null
  }

  getLatestDraft(tagId: string): TagPlanRevision | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tag_plan_revisions WHERE tag_id = ? AND status = 'draft' ORDER BY revision DESC, created_at DESC LIMIT 1`
      )
      .get(tagId) as unknown as TagPlanRevisionRow | undefined
    return row ? this.mapRow(row) : null
  }

  listRevisions(tagId: string): TagPlanRevision[] {
    const rows = this.db
      .prepare(`SELECT * FROM tag_plan_revisions WHERE tag_id = ? ORDER BY revision DESC, created_at DESC`)
      .all(tagId) as unknown as TagPlanRevisionRow[]
    return rows.map((r) => this.mapRow(r))
  }

  createDraftRevision(input: {
    id: string
    tagId: string
    projectId: string | null
    revision: number
    summary: string | null
    steps: TagPlanStep[]
    sourceMessageId?: string | null
    createdAt: number
  }): TagPlanRevision {
    return this.runInTransaction(() => {
      this.db
        .prepare(
          `UPDATE tag_plan_revisions SET status = 'superseded', decided_at = ? WHERE tag_id = ? AND status = 'draft'`
        )
        .run(input.createdAt, input.tagId)
      this.db
        .prepare(
          `INSERT INTO tag_plan_revisions (id, tag_id, project_id, revision, status, summary, steps_json, created_event_ids_json, source_message_id, created_at, decided_at)
           VALUES (?, ?, ?, ?, 'draft', ?, ?, '[]', ?, ?, NULL)`
        )
        .run(
          input.id,
          input.tagId,
          input.projectId,
          input.revision,
          input.summary,
          JSON.stringify(input.steps),
          input.sourceMessageId ?? null,
          input.createdAt
        )
      return this.getRevision(input.id)!
    })
  }

  markRevisionDecided(
    id: string,
    status: 'confirmed' | 'discarded',
    decidedAt: number,
    createdEventIds: readonly string[] = []
  ): TagPlanRevision | null {
    this.db
      .prepare(
        `UPDATE tag_plan_revisions SET status = ?, created_event_ids_json = ?, decided_at = ? WHERE id = ?`
      )
      .run(status, JSON.stringify(createdEventIds), decidedAt, id)
    return this.getRevision(id)
  }
}
