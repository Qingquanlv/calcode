import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { t } from '../../shared/i18n'
import type { RemoteWorkerInput, RemoteWorkerRecord } from '../../shared/types'
import type { RunInTransaction } from './schema'

interface WorkerRow {
  id: string
  name: string
  note: string | null
  ssh_host: string
  ssh_port: number | null
  ssh_user: string | null
  identity_file: string | null
  enabled: number
  last_platform: string | null
  last_hostname: string | null
  last_node_version: string | null
  last_worker_version: string | null
  last_connected_at: number | null
  created_at: number
  updated_at: number
}

function sanitizeOptionalText(value: string | null | undefined, maxLen = 256): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().slice(0, maxLen)
  return trimmed.length > 0 ? trimmed : null
}

function sanitizePort(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null
  const port = Math.trunc(raw)
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    throw new Error(t('SSH 端口必须在 1 到 65535 之间'))
  }
  return port
}

export class RemoteWorkerRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly runInTransaction: RunInTransaction
  ) {}

  private mapRow(row: WorkerRow): RemoteWorkerRecord {
    return {
      id: row.id,
      name: row.name,
      note: row.note,
      sshHost: row.ssh_host,
      sshPort: row.ssh_port,
      sshUser: row.ssh_user,
      identityFile: row.identity_file,
      enabled: row.enabled !== 0,
      lastPlatform: row.last_platform,
      lastHostName: row.last_hostname,
      lastNodeVersion: row.last_node_version,
      lastWorkerVersion: row.last_worker_version,
      lastConnectedAt: row.last_connected_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  listWorkers(): RemoteWorkerRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM remote_workers ORDER BY updated_at DESC, name ASC`)
      .all() as unknown as WorkerRow[]
    return rows.map((row) => this.mapRow(row))
  }

  getWorkerById(workerId: string): RemoteWorkerRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM remote_workers WHERE id = ?`)
      .get(workerId) as unknown as WorkerRow | undefined
    return row ? this.mapRow(row) : null
  }

  upsertWorker(input: RemoteWorkerInput): RemoteWorkerRecord {
    const sshHost = (input.sshHost ?? '').trim()
    if (!sshHost) {
      throw new Error(t('请输入 SSH 主机地址或别名'))
    }
    if (/[\r\n\0\s]/.test(sshHost) || sshHost.startsWith('-')) {
      throw new Error(t('无效的 SSH 主机格式'))
    }
    const sshUser = sanitizeOptionalText(input.sshUser, 128)
    if (sshUser && (/[\r\n\0\s]/.test(sshUser) || sshUser.startsWith('-'))) {
      throw new Error(t('无效的 SSH 用户名'))
    }
    const identityFile = sanitizeOptionalText(input.identityFile, 512)
    if (identityFile && /[\r\n\0]/.test(identityFile)) {
      throw new Error(t('无效的 SSH 密钥路径'))
    }
    const sshPort = sanitizePort(input.sshPort)
    const name = (input.name ?? '').trim().slice(0, 80) || sshHost
    const note = sanitizeOptionalText(input.note, 200)
    const now = Date.now()

    return this.runInTransaction(() => {
      const existing = input.id ? this.getWorkerById(input.id) : null
      const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing ? (existing.enabled ? 1 : 0) : 1
      const id = existing?.id ?? input.id?.trim() ?? `worker-${randomUUID().slice(0, 10)}`

      if (existing) {
        this.db
          .prepare(
            `
            UPDATE remote_workers
            SET name = ?, note = ?, ssh_host = ?, ssh_port = ?, ssh_user = ?, identity_file = ?, enabled = ?, updated_at = ?
            WHERE id = ?
            `
          )
          .run(name, note, sshHost, sshPort, sshUser, identityFile, enabled, now, id)
      } else {
        this.db
          .prepare(
            `
            INSERT INTO remote_workers (
              id, name, note, ssh_host, ssh_port, ssh_user, identity_file, enabled, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `
          )
          .run(id, name, note, sshHost, sshPort, sshUser, identityFile, enabled, now, now)
      }
      return this.getWorkerById(id)!
    })
  }

  updateWorkerMetadata(
    workerId: string,
    patch: {
      lastPlatform?: string | null
      lastHostName?: string | null
      lastNodeVersion?: string | null
      lastWorkerVersion?: string | null
      lastConnectedAt?: number | null
    }
  ): RemoteWorkerRecord | null {
    const existing = this.getWorkerById(workerId)
    if (!existing) return null
    this.db
      .prepare(
        `
        UPDATE remote_workers
        SET last_platform = ?, last_hostname = ?, last_node_version = ?, last_worker_version = ?, last_connected_at = ?
        WHERE id = ?
        `
      )
      .run(
        patch.lastPlatform !== undefined ? patch.lastPlatform : existing.lastPlatform ?? null,
        patch.lastHostName !== undefined ? patch.lastHostName : existing.lastHostName ?? null,
        patch.lastNodeVersion !== undefined ? patch.lastNodeVersion : existing.lastNodeVersion ?? null,
        patch.lastWorkerVersion !== undefined ? patch.lastWorkerVersion : existing.lastWorkerVersion ?? null,
        patch.lastConnectedAt !== undefined ? patch.lastConnectedAt : existing.lastConnectedAt ?? null,
        workerId
      )
    return this.getWorkerById(workerId)
  }

  deleteWorker(workerId: string): boolean {
    return this.runInTransaction(() => {
      const now = Date.now()
      const ownedProjects = this.db
        .prepare(`SELECT id, root_path FROM projects WHERE worker_id = ?`)
        .all(workerId) as Array<{ id: string; root_path: string }>
      for (const proj of ownedProjects) {
        const localCollision = this.db
          .prepare(`SELECT id FROM projects WHERE worker_id IS NULL AND root_path = ?`)
          .get(proj.root_path) as { id: string } | undefined
        if (localCollision) {
          this.db
            .prepare(`UPDATE github_trigger_bindings SET project_id = NULL, updated_at = ? WHERE project_id = ?`)
            .run(now, proj.id)
          this.db
            .prepare(`UPDATE tags SET project_id = NULL, updated_at = ? WHERE project_id = ?`)
            .run(now, proj.id)
          this.db
            .prepare(`UPDATE calendar_event_automation SET project_id = NULL, updated_at = ? WHERE project_id = ?`)
            .run(now, proj.id)
          this.db.prepare(`DELETE FROM projects WHERE id = ?`).run(proj.id)
        } else {
          this.db
            .prepare(`UPDATE projects SET worker_id = NULL, updated_at = ? WHERE id = ?`)
            .run(now, proj.id)
        }
      }
      this.db
        .prepare(`UPDATE calendar_event_automation SET worker_id = NULL, updated_at = ? WHERE worker_id = ?`)
        .run(now, workerId)
      const res = this.db.prepare(`DELETE FROM remote_workers WHERE id = ?`).run(workerId)
      return res.changes > 0
    })
  }
}
