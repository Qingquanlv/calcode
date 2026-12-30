import { randomUUID } from 'node:crypto'
import { basename, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { t } from '../../shared/i18n'
import {
  isProjectDeliveryMode,
  type ProjectDeliveryMode,
  type ProjectRecord,
  type TagRecord,
  type UpsertTagInput
} from '../../shared/types'
import type { RunInTransaction } from './schema'

const PROJECT_COLUMNS =
  "id, name, root_path AS rootPath, pre_run_prompt AS preRunPrompt, execution_skill AS executionSkill, COALESCE(delivery_mode, 'local_only') AS deliveryMode, created_at AS createdAt, updated_at AS updatedAt"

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
      preRunPrompt: row.preRunPrompt?.trim() || null,
      executionSkill: row.executionSkill?.trim() || null,
      deliveryMode: isProjectDeliveryMode(row.deliveryMode) ? row.deliveryMode : 'local_only'
    }
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db
      .prepare(`
      SELECT ${PROJECT_COLUMNS} FROM projects ORDER BY updated_at DESC, name
    `)
      .all() as unknown as ProjectRecord[]
    return rows.map((row) => this.mapProjectRow(row))
  }

  getProjectById(id: string): ProjectRecord | null {
    const row = this.db
      .prepare(`SELECT ${PROJECT_COLUMNS} FROM projects WHERE id = ?`)
      .get(id) as unknown as ProjectRecord | undefined
    return row ? this.mapProjectRow(row) : null
  }

  /** Reopening a project preserves its ID, creation date and previously chosen name. */
  upsertProjectByPath(rawPath: string, customName?: string): ProjectRecord {
    const rootPath = resolve(rawPath.trim())
    const now = Date.now()
    const name = customName?.trim() || null
    const row = this.db
      .prepare(`
      INSERT INTO projects (id, name, root_path, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(root_path) DO UPDATE SET
        name = COALESCE(?, projects.name),
        updated_at = excluded.updated_at
      RETURNING ${PROJECT_COLUMNS}
    `)
      .get(
        `proj-${randomUUID().slice(0, 12)}`,
        name || basename(rootPath) || rootPath,
        rootPath,
        now,
        now,
        name
      ) as unknown as ProjectRecord
    return this.mapProjectRow(row)
  }

  updateProjectWorkflow(
    projectId: string,
    patch: {
      name?: string
      rootPath?: string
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
    const nextName =
      patch.name !== undefined ? patch.name.trim() || existing.name : existing.name
    const nextRootPath =
      patch.rootPath !== undefined && patch.rootPath.trim()
        ? resolve(patch.rootPath.trim())
        : existing.rootPath
    const nextDeliveryMode: ProjectDeliveryMode =
      patch.deliveryMode !== undefined
        ? isProjectDeliveryMode(patch.deliveryMode)
          ? patch.deliveryMode
          : 'local_only'
        : existing.deliveryMode ?? 'local_only'
    const now = Date.now()
    return this.deps.runInTransaction(() => {
      if (nextRootPath !== existing.rootPath) {
        const conflict = this.db
          .prepare(`SELECT id FROM projects WHERE root_path = ? AND id != ?`)
          .get(nextRootPath, projectId) as { id: string } | undefined
        if (conflict) {
          throw new Error(t('该本地代码目录已被其他项目绑定'))
        }
      }
      this.db
        .prepare(`
        UPDATE projects
        SET name = ?, root_path = ?, pre_run_prompt = ?, execution_skill = ?, delivery_mode = ?, updated_at = ?
        WHERE id = ?
      `)
        .run(
          nextName,
          nextRootPath,
          normalizeText(patch.preRunPrompt, existing.preRunPrompt),
          normalizeText(patch.executionSkill, existing.executionSkill),
          nextDeliveryMode,
          now,
          projectId
        )
      if (nextName !== existing.name || nextRootPath !== existing.rootPath) {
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
          SET project_name = ?, project_path = ?, updated_at = ?
          WHERE project_id = ?
        `)
          .run(nextName, nextRootPath, now, projectId)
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
