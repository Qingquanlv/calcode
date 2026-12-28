import { useRef, useState } from 'react'
import { CalendarClock, Loader2 } from 'lucide-react'
import { t } from '../../../../shared/i18n'
import type { GanttRow } from '../../../../shared/types'
import { MobileBottomSheet } from './MobileBottomSheet'
import { localDay, projectLabel, toLocalInput } from './mobile-tasks'

interface Props {
  row: GanttRow
  day: number
  nowMs: number
  onClose: () => void
  onSave: (startAt: number, endAt: number) => Promise<void>
}

const minute = 60_000

export function MobileScheduleSheet({ row, day, nowMs, onClose, onSave }: Props) {
  const today = localDay(nowMs)
  const nextQuarter = (Math.floor(nowMs / (15 * minute)) + 1) * 15 * minute
  // Keep the Today shortcut on the selected day during its last 15 minutes.
  const todayStart = localDay(nextQuarter) === today ? nextQuarter : nowMs
  const initial = day === today ? todayStart : new Date(day).setHours(9, 0, 0, 0)
  const [start, setStart] = useState(() => toLocalInput(initial))
  const [end, setEnd] = useState(() => toLocalInput(initial + 60 * minute))
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const submitting = useRef(false)
  const startAt = Date.parse(start)
  const endAt = Date.parse(end)
  const duration = (endAt - startAt) / minute
  const validStart = Number.isFinite(startAt) && toLocalInput(startAt) === start
  const invalid =
    !validStart || !Number.isFinite(endAt) || toLocalInput(endAt) !== end
      ? t('请选择有效的开始和结束时间')
      : duration <= 0
        ? t('结束时间必须晚于开始时间')
        : ''

  const changeStart = (value: string) => {
    setStart(value)
    setError('')
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) setEnd(toLocalInput(ms + (duration > 0 ? duration : 60) * minute))
  }

  const submit = async () => {
    if (invalid || submitting.current) return
    submitting.current = true
    setSaving(true)
    setError('')
    try {
      await onSave(startAt, endAt)
    } catch (err) {
      setError(err instanceof Error ? err.message : t('更新排期失败'))
    } finally {
      submitting.current = false
      setSaving(false)
    }
  }

  return (
    <MobileBottomSheet
      isOpen
      title={t('安排时间')}
      onClose={() => {
        if (!submitting.current) onClose()
      }}
      footer={
        <button
          type="button"
          disabled={!!invalid || saving}
          onClick={() => void submit()}
          className="w-full min-h-12 inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--m-solid)] text-white font-semibold disabled:opacity-50"
        >
          {saving ? <Loader2 size={18} className="animate-spin" /> : <CalendarClock size={18} />}
          {t('保存排期')}
        </button>
      }
    >
      <div className="mw space-y-3">
        <div className="rounded-2xl bg-[var(--m-soft)] px-3.5 py-3">
          <div className="sub mb-1">{projectLabel(row)}</div>
          <div className="text-base font-semibold [overflow-wrap:anywhere]">{row.taskTitle}</div>
        </div>
        <div className="flex gap-2">
          {([t('今天'), t('明天')] as const).map((label, i) => (
            <button
              type="button"
              key={label}
              disabled={saving}
              aria-pressed={validStart && localDay(startAt) === localDay(today, i)}
              className="time-choice"
              onClick={() =>
                changeStart(
                  toLocalInput(i === 0 ? todayStart : new Date(localDay(today, 1)).setHours(9, 0, 0, 0))
                )
              }
            >
              {label}
            </button>
          ))}
        </div>
        <label className="time-field">
          {t('开始时间')}
          <input
            type="datetime-local"
            value={start}
            disabled={saving}
            onChange={(e) => changeStart(e.target.value)}
          />
        </label>
        <label className="time-field">
          {t('结束时间')}
          <input
            type="datetime-local"
            value={end}
            disabled={saving}
            onChange={(e) => {
              setError('')
              setEnd(e.target.value)
            }}
          />
        </label>
        <div className="grid grid-cols-4 gap-2">
          {[30, 60, 90, 120].map((n) => (
            <button
              type="button"
              key={n}
              className="time-choice"
              disabled={saving || !validStart}
              aria-pressed={duration === n}
              onClick={() => {
                setError('')
                setEnd(toLocalInput(startAt + n * minute))
              }}
            >
              {t('{0} 分钟', n)}
            </button>
          ))}
        </div>
        {invalid || error ? (
          <p role="alert" className="text-sm text-[var(--m-danger)]">
            {invalid || error}
          </p>
        ) : (
          <p className="sub">{t('仅安排时间，不会自动启动智能体。')}</p>
        )}
      </div>
    </MobileBottomSheet>
  )
}
