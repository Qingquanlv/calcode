import { pad2 } from '../../../shared/format'

export function toDateTimeLocalValue(ms: number): string {
  const d = new Date(ms)
  return `${toDateValue(ms)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

export function toDateValue(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function parseDateTimeLocal(value: string, previous?: number): number | null {
  // A minute field loses seconds and cannot distinguish the two sides of a DST fold.
  if (previous !== undefined && toDateTimeLocalValue(previous) === value) return previous
  const ms = Date.parse(value)
  return Number.isFinite(ms) && toDateTimeLocalValue(ms) === value.slice(0, 16) ? ms : null
}
