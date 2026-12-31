import { randomUUID } from 'node:crypto'
import { basename, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { t } from '../../shared/i18n'
import {
  isProjectDeliveryMode,
  type ProjectDeliveryMode,
  type ProjectRecord,
  type QueryTagsInput,
  type QueryTagsResult,
  type TagRecord,
  type UpsertTagInput
} from '../../shared/types'
import type { RunInTransaction } from './schema'

const PROJECT_SELECT = `
  p.id,
  p.name,
  p.root_path AS rootPath,
  p.worker_id AS workerId,
  rw.name AS workerName,
  p.pre_run_prompt AS preRunPrompt,
  p.execution_skill AS executionSkill,
  COALESCE(p.delivery_mode, 'local_only') AS deliveryMode,
  p.created_at AS createdAt,
  p.updated_at AS updatedAt
`

function normalizeProjectRootPath(rawPath: string, workerId: string | null): string {
  const trimmed = rawPath.trim()
  if (!workerId) {
    return resolve(trimmed)
  }
  // Keep remote POSIX or Windows paths intact without local OS path.resolve() corruption.
  if (trimmed === '/' || /^[a-zA-Z]:[\\/]?$/.test(trimmed)) return trimmed
  return trimmed.replace(/[\\/]+$/, '')
}

function projectPathBasename(rootPath: string, workerId: string | null): string {
  if (!workerId) return basename(rootPath) || rootPath
  const parts = rootPath.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || rootPath
}

export interface ProjectTagRepositoryDeps {
  runInTransaction: RunInTransaction
  requireCalendarRebind: (eventId: string) => void
  refreshCalendarTask: (eventId: string) => void
}

interface TagRow {
  id: string
  name: string
  project_id: string | null
  project_name: string | null
  budget_usd?: number | null
  created_at: number
  updated_at: number
}

export class ProjectTagRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly deps: ProjectTagRepositoryDeps
  ) {}

  /** Lists all unique project names seen in historical tasks and registered folders. */
  listKnownProjectNames(): string[] {
    const rows = this.db
      .prepare(`
      SELECT name FROM projects WHERE name <> ''
      UNION SELECT project_name FROM tasks WHERE project_name <> ''
    `)
      .all()
    return rows.map((row) => String(row.name)).sort((a, b) => a.localeCompare(b, 'zh-CN'))
  }

  private mapProjectRow(row: ProjectRecord): ProjectRecord {
    return {
      ...row,
      workerId: row.workerId?.trim() || null,
      workerName: row.workerName?.trim() || null,
      preRunPrompt: row.preRunPrompt?.trim() || null,
      executionSkill: row.executionSkill?.trim() || null,
      deliveryMode: isProjectDeliveryMode(row.deliveryMode) ? row.deliveryMode : 'local_only'
    }
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare(`
      SELECT ${PROJECT_SELECT}
      FROM projects p
      LEFT JOIN remote_workers rw ON rw.id = p.worker_id
      ORDER BY p.updated_at DESC, p.name
    `)
      .all() as unknown as ProjectRecord[]
    return rows.map((row) => this.mapProjectRow(row))
  }

  getProjectById(id: string): ProjectRecord | null {
    const row = this.db
      .prepare(`
      SELECT ${PROJECT_SELECT}
      FROM projects p
      LEFT JOIN remote_workers rw ON rw.id = p.worker_id
      WHERE p.id = ?
    `)
      .get(id) as unknown as ProjectRecord | undefined
    return row ? this.mapProjectRow(row) : null
  }

  /** Reopening a project preserves its ID, creation date and previously chosen name. */
  upsertProjectByPath(rawPath: string, customName?: string, workerId?: string | null): ProjectRecord {
    const cleanWorkerId = workerId?.trim() || null
    const rootPath = normalizeProjectRootPath(rawPath, cleanWorkerId)
    const now = Date.now()
    const name = customName?.trim() || null
    return this.deps.runInTransaction(() => {
      const existing = this.db
        .prepare(`SELECT id FROM projects WHERE COALESCE(worker_id, '') = ? AND root_path = ?`)
        .get(cleanWorkerId ?? '', rootPath) as { id: string } | undefined
      if (existing) {
        this.db
          .prepare(`UPDATE projects SET name = COALESCE(?, name), updated_at = ? WHERE id = ?`)
          .run(name, now, existing.id)
        return this.getProjectById(existing.id)!
      }
      const id = `proj-${randomUUID().slice(0, 12)}`
      this.db
        .prepare(`
        INSERT INTO projects (id, name, root_path, worker_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
        .run(
          id,
          name || projectPathBasename(rootPath, cleanWorkerId),
          rootPath,
          cleanWorkerId,
          now,
          now
        )
      return this.getProjectById(id)!
    })
  }

  updateProjectWorkflow(
    projectId: string,
    patch: {
      name?: string
      rootPath?: string
      workerId?: string | null
      preRunPrompt?: string | null
      executionSkill?: string | null
      deliveryMode?: ProjectDeliveryMode
    }
  ): ProjectRecord | null {
    const existing = this.getProjectById(projectId)
    if (!existing) return null
    const normalizeText = (
      val: string | null | undefined,
      fallback: string | null | undefined
    ): string | null => {
      if (val === undefined) return fallback ?? null
      const trimmed = (val ?? '').trim()
      return trimmed ? trimmed : null
    }
    const nextWorkerId =
      patch.workerId !== undefined ? patch.workerId?.trim() || null : (existing.workerId ?? null)
    const nextName =
      patch.name !== undefined ? patch.name.trim() || existing.name : existing.name
    const nextRootPath =
      patch.rootPath !== undefined && patch.rootPath.trim()
        ? normalizeProjectRootPath(patch.rootPath, nextWorkerId)
        : existing.rootPath
    const nextDeliveryMode: ProjectDeliveryMode =
      patch.deliveryMode !== undefined
        ? isProjectDeliveryMode(patch.deliveryMode)
          ? patch.deliveryMode
          : 'local_only'
        : existing.deliveryMode ?? 'local_only'
    const now = Date.now()
    return this.deps.runInTransaction(() => {
      if (nextRootPath !== existing.rootPath || nextWorkerId !== (existing.workerId ?? null)) {
        const conflict = this.db
          .prepare(`SELECT id FROM projects WHERE COALESCE(worker_id, '') = ? AND root_path = ? AND id != ?`)
          .get(nextWorkerId ?? '', nextRootPath, projectId) as { id: string } | undefined
        if (conflict) {
          throw new Error(t('该代码目录已在当前执行主机被其他项目绑定'))
        }
      }
      this.db
        .prepare(`
        UPDATE projects
        SET name = ?, root_path = ?, worker_id = ?, pre_run_prompt = ?, execution_skill = ?, delivery_mode = ?, updated_at = ?
        WHERE id = ?
      `)
        .run(
          nextName,
          nextRootPath,
          nextWorkerId,
          normalizeText(patch.preRunPrompt, existing.preRunPrompt),
          normalizeText(patch.executionSkill, existing.executionSkill),
          nextDeliveryMode,
          now,
          projectId
        )
      if (
        nextName !== existing.name ||
        nextRootPath !== existing.rootPath ||
        nextWorkerId !== (existing.workerId ?? null)
      ) {
        this.db
          .prepare(`
          UPDATE github_trigger_bindings
          SET project_name = ?, project_path = ?, updated_at = ?
          WHERE project_id = ?
        `)
          .run(nextName, nextRootPath, now, projectId)
        this.db
          .prepare(`
          UPDATE tags
          SET project_name = ?, updated_at = ?
          WHERE project_id = ?
        `)
          .run(nextName, now, projectId)
        const affectedEvents = this.db
          .prepare(`SELECT event_id FROM calendar_event_automation WHERE project_id = ?`)
          .all(projectId) as Array<{ event_id: string }>
        this.db
          .prepare(`
          UPDATE calendar_event_automation
          SET project_name = ?, project_path = ?, worker_id = ?, updated_at = ?
          WHERE project_id = ?
        `)
          .run(nextName, nextRootPath, nextWorkerId, now, projectId)
        for (const row of affectedEvents) {
          this.deps.refreshCalendarTask(row.event_id)
        }
      }
      return this.getProjectById(projectId)
    })
  }

  deleteProject(projectId: string): boolean {
    const existing = this.getProjectById(projectId)
    if (!existing) return false
    const now = Date.now()
    return this.deps.runInTransaction(() => {
      this.db
        .prepare(`UPDATE github_trigger_bindings SET project_id = NULL, updated_at = ? WHERE project_id = ?`)
        .run(now, projectId)
      this.db
        .prepare(`UPDATE tags SET project_id = NULL, updated_at = ? WHERE project_id = ?`)
        .run(now, projectId)
      const affectedEvents = this.db
        .prepare(`SELECT event_id FROM calendar_event_automation WHERE project_id = ?`)
        .all(projectId) as Array<{ event_id: string }>
      this.db
        .prepare(`UPDATE calendar_event_automation SET project_id = NULL, updated_at = ? WHERE project_id = ?`)
        .run(now, projectId)
      const res = this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId)
      for (const row of affectedEvents) {
        this.deps.refreshCalendarTask(row.event_id)
      }
      return res.changes > 0
    })
  }

  // ==================== Lightweight Tags ====================

  private mapTagRow(row: TagRow): TagRecord {
    return {
      id: row.id,
      name: row.name,
      projectId: row.project_id,
      projectName: row.project_name,
      budgetUsd: typeof row.budget_usd === 'number' ? row.budget_usd : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  listTags(): TagRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM tags ORDER BY updated_at DESC, created_at DESC')
      .all() as unknown as TagRow[]
    return rows.map((r) => this.mapTagRow(r))
  }

  /**
   * Paginated, searchable tag query backed directly by SQLite LIMIT/OFFSET.
   * Caps every page to at most 20 items so the backend never dumps all tags at once.
   */
  queryTags(input?: QueryTagsInput): QueryTagsResult {
    const limit = Math.max(1, Math.min(20, Math.floor(input?.limit ?? 20)))
    const offset = Math.max(0, Math.floor(input?.offset ?? 0))
    const projectId = input?.projectId?.trim() || null
    const trimmedQuery = (input?.query ?? '').trim()
    const escapeLike = (s: string) => s.replace(/[\\%_]/g, (ch) => `\\${ch}`)
    const normalizeName = (s: string) => s.trim().replace(/\s+/g, ' ').toLowerCase()
    const escapedLike = trimmedQuery ? `%${escapeLike(trimmedQuery.toLowerCase())}%` : null

    const whereClause = escapedLike
      ? `WHERE (LOWER(t.name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(p.name, t.project_name, '')) LIKE ? ESCAPE '\\')`
      : ''
    const whereParams = escapedLike ? [escapedLike, escapedLike] : []

    const countRow = this.db
      .prepare(
        `
        SELECT COUNT(*) AS cnt
        FROM tags t
        LEFT JOIN projects p ON p.id = t.project_id
        ${whereClause}
        `
      )
      .get(...whereParams) as unknown as { cnt: number }
    const total = Number(countRow?.cnt ?? 0)

    const rows = this.db
      .prepare(
        `
        SELECT t.*
        FROM tags t
        LEFT JOIN projects p ON p.id = t.project_id
        ${whereClause}
        ORDER BY
          CASE WHEN ? IS NOT NULL AND t.project_id = ? THEN 0 ELSE 1 END ASC,
          t.updated_at DESC,
          t.created_at DESC,
          t.rowid DESC
        LIMIT ? OFFSET ?
        `
      )
      .all(...whereParams, projectId, projectId, limit, offset) as unknown as TagRow[]

    const items = rows.map((r) => this.mapTagRow(r))

    let exactMatch: TagRecord | null = null
    if (trimmedQuery && offset === 0) {
      const normalized = normalizeName(trimmedQuery)
      exactMatch = items.find((item) => normalizeName(item.name) === normalized) ?? null
      if (!exactMatch) {
        const tokenLike = normalized.split(' ').map(escapeLike).join('%')
        const exactRows = this.db
          .prepare(
            `
            SELECT * FROM tags
            WHERE LOWER(TRIM(name)) LIKE ? ESCAPE '\\'
            ORDER BY
              CASE WHEN ? IS NOT NULL AND project_id = ? THEN 0 ELSE 1 END ASC,
              updated_at DESC,
              rowid DESC
            `
          )
          .all(tokenLike, projectId, projectId) as unknown as TagRow[]
        const found = exactRows.find((r) => normalizeName(r.name) === normalized)
        exactMatch = found ? this.mapTagRow(found) : null
      }
    }

    const nextOffset = offset + items.length
    return {
      items,
      total,
      hasMore: nextOffset < total,
      nextOffset,
      exactMatch
    }
  }

  getTag(id: string): TagRecord | null {
    const row = this.db
      .prepare('SELECT * FROM tags WHERE id = ?')
      .get(id) as unknown as TagRow | undefined
    return row ? this.mapTagRow(row) : null
  }

  findDuplicateTag(
    name: string,
    projectId: string | null,
    excludeId?: string | null
  ): TagRecord | null {
    const normalized = name.trim().replace(/\s+/g, ' ').toLowerCase()
    if (!normalized) return null
    const rows = this.db
      .prepare(
        `
        SELECT * FROM tags
        WHERE project_id IS ?
          AND (? IS NULL OR id != ?)
        ORDER BY updated_at DESC, rowid DESC
        `
      )
      .all(projectId, excludeId ?? null, excludeId ?? null) as unknown as TagRow[]
    const match = rows.find((r) => r.name.trim().replace(/\s+/g, ' ').toLowerCase() === normalized)
    return match ? this.mapTagRow(match) : null
  }

  upsertTag(input: UpsertTagInput): TagRecord {
    return this.deps.runInTransaction(() => this.saveTag(input))
  }

  private saveTag(input: UpsertTagInput): TagRecord {
    const now = Date.now()
    const name = input.name.trim()
    if (!name) {
      throw new Error(t('标签名称不能为空'))
    }

    const existing = input.id ? this.getTag(input.id) : null
    if (input.id && !existing) {
      throw new Error(t('未找到指定的标签'))
    }
    const id = existing?.id ?? input.id ?? `tag-${randomUUID().slice(0, 12)}`
    const project = input.projectId ? this.getProjectById(input.projectId) : null
    const projectId =
      input.projectId !== undefined
        ? (project?.id ?? input.projectId ?? null)
        : (existing?.projectId ?? null)
    const projectName =
      project?.name ??
      (input.projectName !== undefined
        ? input.projectName?.trim() || null
        : existing?.projectName ?? null)

    const duplicate = this.findDuplicateTag(name, projectId, existing?.id ?? null)
    if (duplicate) {
      throw new Error(
        projectId
          ? t('该项目下已存在同名标签：「{0}」', duplicate.name)
          : t('已存在同名标签：「{0}」', duplicate.name)
      )
    }

    const createdAt = existing?.createdAt ?? now
    const budgetUsd = input.budgetUsd !== undefined ? input.budgetUsd : (existing?.budgetUsd ?? null)

    this.db
      .prepare(
        `
        INSERT INTO tags (
          id, name, project_id, project_name, budget_usd, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          project_id = excluded.project_id,
          project_name = excluded.project_name,
          budget_usd = excluded.budget_usd,
          updated_at = excluded.updated_at
        `
      )
      .run(id, name, projectId, projectName, budgetUsd, createdAt, now)

    if (existing && existing.name !== name) {
      this.db
        .prepare('UPDATE calendar_event_automation SET tag_name = ? WHERE tag_id = ?')
        .run(name, id)
    }

    return this.getTag(id)!
  }

  deleteTag(tagId: string): { deleted: boolean; detachedEventIds: string[] } {
    return this.deps.runInTransaction(() => {
      const now = Date.now()
      const detached = this.db
        .prepare(
          `
          UPDATE calendar_event_automation
          SET tag_id = NULL, tag_name = NULL, updated_at = ?
          WHERE tag_id = ?
          RETURNING event_id
          `
        )
        .all(now, tagId)
      const detachedEventIds = detached.map((row) => String(row.event_id))
      for (const eventId of detachedEventIds) {
        this.deps.requireCalendarRebind(eventId)
        this.deps.refreshCalendarTask(eventId)
      }
      const info = this.db.prepare(`DELETE FROM tags WHERE id = ?`).run(tagId)
      return { deleted: Number(info.changes) > 0, detachedEventIds }
    })
  }
}
