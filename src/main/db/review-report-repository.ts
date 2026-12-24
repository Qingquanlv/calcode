import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { pad2 } from '../../shared/format'
import type {
  ListReviewReportsInput,
  ReviewFactsSnapshot,
  ReviewRange,
  ReviewReport,
  ReviewReportItem
} from '../../shared/types'
import type { RunInTransaction } from './schema'

interface ReviewReportRow {
  id: string
  range: ReviewRange
  day_key: string
  start_at: number
  end_at: number
  generated_at: number
  markdown: string
  items_json: string
  facts_json: string | null
}

export function formatLocalDayKey(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/**
 * Anchors a persisted review report to a stable local YYYY-MM-DD key:
 * - `yesterday` anchors to the covered date (`startAt`)
 * - `today` / `week` anchor to the end date (`endAt`)
 */
export function formatReviewAnchorDayKey(
  range: ReviewRange,
  startAt: number,
  endAt: number
): string {
  return formatLocalDayKey(range === 'yesterday' ? startAt : endAt)
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function mapRow(row: ReviewReportRow): ReviewReport {
  const items = parseJsonSafe<ReviewReportItem[]>(row.items_json, [])
  const facts = parseJsonSafe<ReviewFactsSnapshot | undefined>(row.facts_json, undefined)
  return {
    id: row.id,
    range: row.range,
    dayKey: row.day_key,
    startAt: row.start_at,
    endAt: row.end_at,
    generatedAt: row.generated_at,
    markdown: row.markdown,
    items: Array.isArray(items) ? items : [],
    ...(facts ? { facts } : {})
  }
}

export class ReviewReportRepository {
  private readonly db: DatabaseSync
  private readonly runInTransaction: RunInTransaction

  constructor(db: DatabaseSync, runInTransaction: RunInTransaction) {
    this.db = db
    this.runInTransaction = runInTransaction
  }

  saveReviewReport(report: ReviewReport): ReviewReport {
    const dayKey =
      report.dayKey?.trim() || formatReviewAnchorDayKey(report.range, report.startAt, report.endAt)
    const generatedAt = report.generatedAt ?? Date.now()
    const candidateId = report.id?.trim() || randomUUID()
    const itemsJson = JSON.stringify(report.items ?? [])
    const factsJson = report.facts ? JSON.stringify(report.facts) : null

    return this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO review_reports (
             id, range, day_key, start_at, end_at, generated_at, markdown, items_json, facts_json
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(range, day_key) DO UPDATE SET
             start_at = excluded.start_at,
             end_at = excluded.end_at,
             generated_at = excluded.generated_at,
             markdown = excluded.markdown,
             items_json = excluded.items_json,
             facts_json = excluded.facts_json`
        )
        .run(
          candidateId,
          report.range,
          dayKey,
          report.startAt,
          report.endAt,
          generatedAt,
          report.markdown,
          itemsJson,
          factsJson
        )

      const saved = this.db
        .prepare(`SELECT * FROM review_reports WHERE range = ? AND day_key = ?`)
        .get(report.range, dayKey) as unknown as ReviewReportRow
      return mapRow(saved)
    })
  }

  getReviewReportById(id: string): ReviewReport | null {
    const row = this.db
      .prepare(`SELECT * FROM review_reports WHERE id = ?`)
      .get(id) as unknown as ReviewReportRow | undefined
    return row ? mapRow(row) : null
  }

  getLatestReviewReport(range: ReviewRange, dayKey?: string): ReviewReport | null {
    const row = dayKey?.trim()
      ? (this.db
          .prepare(`SELECT * FROM review_reports WHERE range = ? AND day_key = ? LIMIT 1`)
          .get(range, dayKey.trim()) as unknown as ReviewReportRow | undefined)
      : (this.db
          .prepare(
            `SELECT * FROM review_reports
             WHERE range = ?
             ORDER BY day_key DESC, generated_at DESC
             LIMIT 1`
          )
          .get(range) as unknown as ReviewReportRow | undefined)
    return row ? mapRow(row) : null
  }

  listReviewReports(input?: ListReviewReportsInput): ReviewReport[] {
    const rawLimit = input?.limit ?? 7
    const limit = Math.max(1, Math.min(50, Math.floor(rawLimit)))
    const rows = input?.range
      ? (this.db
          .prepare(
            `SELECT * FROM review_reports
             WHERE range = ?
             ORDER BY day_key DESC, generated_at DESC
             LIMIT ?`
          )
          .all(input.range, limit) as unknown as ReviewReportRow[])
      : (this.db
          .prepare(
            `SELECT * FROM review_reports
             ORDER BY day_key DESC, generated_at DESC
             LIMIT ?`
          )
          .all(limit) as unknown as ReviewReportRow[])
    return rows.map(mapRow)
  }
}
