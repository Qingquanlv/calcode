import { Clock } from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { t } from '../../../shared/i18n'
import type { DashboardMetricBucket, DashboardMetricId, DashboardSnapshot } from '../../../shared/types'
import { formatTokens } from '../utils/dashboard-format'
import { CostEstimateTip } from './CostEstimateTip'

export interface DashboardMetricChartProps {
  snapshot: DashboardSnapshot
  metricId: DashboardMetricId
  title: string
  bigVal: string
  deltaText: string
  accentColor: string
}

type Granularity = 'hourly' | 'daily'

function niceMax(rawMax: number): number {
  if (rawMax <= 0) return 1
  const exp = Math.floor(Math.log10(rawMax))
  const mag = 10 ** exp
  const norm = rawMax / mag
  if (norm <= 1) return mag
  if (norm <= 1.5) return 1.5 * mag
  if (norm <= 2) return 2 * mag
  if (norm <= 3) return 3 * mag
  if (norm <= 5) return 5 * mag
  if (norm <= 8) return 8 * mag
  return 10 * mag
}

function formatAxisValue(metricId: DashboardMetricId, val: number, cycleInDays: boolean): string {
  switch (metricId) {
    case 'task_delivery':
    case 'subtask_delivery':
      return `${Math.round(val)}`
    case 'task_ontime':
      return `${Math.round(val)}%`
    case 'task_cycle':
      return `${Number(val.toFixed(1))}${cycleInDays ? t('天') : t('小时')}`
    case 'subtask_avg_duration':
      return `${Math.round(val)}m`
    case 'subtask_concurrency':
      return `${Number(val.toFixed(1))}×`
    case 'total_tokens':
    case 'avg_tokens_per_task':
      return val === 0 ? '0' : formatTokens(val)
    case 'est_cost':
      return `$${val >= 10 ? Math.round(val) : Number(val.toFixed(2))}`
  }
}

function formatTooltipValue(metricId: DashboardMetricId, val: number, cycleInDays: boolean): string {
  switch (metricId) {
    case 'task_delivery':
    case 'subtask_delivery':
      return t('{0} 项', Math.round(val))
    case 'task_ontime':
      return `${val.toFixed(1)}%`
    case 'task_cycle':
      return `${val.toFixed(1)} ${cycleInDays ? t('天') : t('小时')}`
    case 'subtask_avg_duration':
      return t('{0} 分钟', Math.round(val))
    case 'subtask_concurrency':
      return `${val.toFixed(1)}×`
    case 'total_tokens':
    case 'avg_tokens_per_task':
      return formatTokens(Math.round(val))
    case 'est_cost':
      return `$${val.toFixed(2)}`
  }
}

function formatRangeCaption(startAt: number, endAt: number): string {
  const fmt = (ms: number) => {
    const d = new Date(ms)
    return `${d.getMonth() + 1}/${d.getDate()}`
  }
  const a = fmt(startAt)
  const b = fmt(endAt)
  return a === b ? a : `${a} – ${b}`
}

export function DashboardMetricChart({
  snapshot,
  metricId,
  title,
  bigVal,
  deltaText,
  accentColor
}: DashboardMetricChartProps) {
  const spanDays = Math.max(1, Math.round((snapshot.endAt - snapshot.startAt + 1) / (24 * 3600_000)))
  const defaultGranularity: Granularity = spanDays <= 2 ? 'hourly' : 'daily'
  const [granularity, setGranularity] = useState<Granularity>(defaultGranularity)
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [chartWidth, setChartWidth] = useState(820)
  const gradientId = useId().replace(/:/g, '')

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const next = Math.round(el.clientWidth)
      if (next > 0) setChartWidth(next)
    }
    update()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    setGranularity(spanDays <= 2 ? 'hourly' : 'daily')
    setHoverIdx(null)
  }, [snapshot.range, snapshot.startAt, snapshot.endAt, spanDays])

  const buckets: DashboardMetricBucket[] = useMemo(() => {
    const series = snapshot.metricSeries
    if (!series) return []
    return granularity === 'hourly' ? series.hourly : series.daily
  }, [snapshot.metricSeries, granularity])

  const cycleInDays = snapshot.summary.targets.cycleInDays
  const values = useMemo(() => buckets.map((b) => b.values[metricId] ?? 0), [buckets, metricId])
  const maxRaw = useMemo(() => values.reduce((m, v) => Math.max(m, v), 0), [values])
  const isIntegerMetric = metricId === 'task_delivery' || metricId === 'subtask_delivery'
  const { yMax, yTickValues } = useMemo(() => {
    if (metricId === 'task_ontime') {
      return { yMax: 100, yTickValues: [0, 25, 50, 75, 100] }
    }
    if (isIntegerMetric) {
      if (maxRaw <= 2) return { yMax: 2, yTickValues: [0, 1, 2] }
      if (maxRaw <= 3) return { yMax: 3, yTickValues: [0, 1, 2, 3] }
      const top = Math.max(4, Math.ceil(niceMax(maxRaw) / 4) * 4)
      return { yMax: top, yTickValues: [0, top * 0.25, top * 0.5, top * 0.75, top] }
    }
    const top = niceMax(maxRaw)
    return { yMax: top, yTickValues: [0, top / 3, (top * 2) / 3, top] }
  }, [isIntegerMetric, maxRaw, metricId])

  const width = Math.max(320, chartWidth)
  const height = 196
  const padLeft = 48
  const padRight = 16
  const padTop = 16
  const padBottom = 28
  const plotW = width - padLeft - padRight
  const plotH = height - padTop - padBottom

  const coords = useMemo(() => {
    const n = buckets.length
    if (n === 0) return []
    return values.map((val, idx) => {
      const x = n === 1 ? padLeft + plotW / 2 : padLeft + (idx / (n - 1)) * plotW
      const y = padTop + plotH - (Math.max(0, val) / yMax) * plotH
      return { x, y, val, bucket: buckets[idx] }
    })
  }, [buckets, values, yMax, plotW, plotH])

  const linePath = useMemo(() => {
    if (coords.length === 0) return ''
    return coords.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  }, [coords])

  const areaPath = useMemo(() => {
    if (coords.length < 2) return ''
    const baseY = (padTop + plotH).toFixed(1)
    return `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${baseY} L${coords[0].x.toFixed(1)},${baseY} Z`
  }, [coords, linePath, plotH])

  const yTicks = yTickValues.map((val) => ({
    val,
    y: padTop + plotH - (val / yMax) * plotH
  }))

  const xTickIndices = useMemo(() => {
    const n = coords.length
    if (n === 0) return []
    const maxTicks = width >= 960 ? 8 : width >= 640 ? 6 : 4
    if (n <= maxTicks) return coords.map((_, i) => i)
    const set = new Set<number>()
    for (let i = 0; i < maxTicks; i += 1) {
      set.add(Math.round((i * (n - 1)) / (maxTicks - 1)))
    }
    return Array.from(set).sort((a, b) => a - b)
  }, [coords, width])

  const hovered = hoverIdx !== null && coords[hoverIdx] ? coords[hoverIdx] : null
  const lastPoint = coords.length > 0 ? coords[coords.length - 1] : null

  return (
    <div className="rounded-xl border border-[#E5E7EB] bg-white px-4 py-3.5 space-y-2.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2 text-xs text-[#646A73]">
            <span
              className="size-2 rounded-full shrink-0"
              style={{ backgroundColor: accentColor }}
            />
            <span className="font-medium text-[#1F2329]">{title}</span>
            <span className="text-[#8F959E] tabular-nums">
              {formatRangeCaption(snapshot.startAt, snapshot.endAt)}
            </span>
          </div>
          <div className="flex items-baseline gap-2 tabular-nums">
            <span className="inline-flex items-center gap-1.5">
              <span className="text-[20px] font-bold tracking-tight text-[#1F2329]">{bigVal}</span>
              {metricId === 'est_cost' && bigVal !== '—' && (
                <CostEstimateTip placement="bottom-start" />
              )}
            </span>
            {bigVal !== '—' && (
              <span className="text-xs text-[#646A73]">
                {snapshot.prevLabel} {deltaText}
              </span>
            )}
          </div>
        </div>

        <div className="inline-flex items-center gap-1 rounded-lg border border-[#E5E7EB] bg-[#F5F6F7] p-0.5 text-[11px]">
          <Clock className="size-3 text-[#646A73] ml-1.5 mr-0.5 shrink-0" />
          <button
            type="button"
            aria-pressed={granularity === 'hourly'}
            onClick={() => {
              setGranularity('hourly')
              setHoverIdx(null)
            }}
            className={`h-[22px] px-2 rounded-md transition-colors cursor-pointer ${
              granularity === 'hourly'
                ? 'bg-white text-[#1F2329] font-semibold shadow-2xs'
                : 'text-[#646A73] hover:text-[#1F2329]'
            }`}
          >
            {t('按小时')}
          </button>
          <button
            type="button"
            aria-pressed={granularity === 'daily'}
            onClick={() => {
              setGranularity('daily')
              setHoverIdx(null)
            }}
            className={`h-[22px] px-2 rounded-md transition-colors cursor-pointer ${
              granularity === 'daily'
                ? 'bg-white text-[#1F2329] font-semibold shadow-2xs'
                : 'text-[#646A73] hover:text-[#1F2329]'
            }`}
          >
            {t('按天')}
          </button>
        </div>
      </div>

      {coords.length === 0 ? (
        <div className="h-[160px] flex items-center justify-center text-xs text-[#8F959E]">
          {t('暂无趋势数据')}
        </div>
      ) : (
        <div ref={containerRef} className="relative w-full select-none">
          <svg
            viewBox={`0 0 ${width} ${height}`}
            height={height}
            className="w-full block overflow-visible"
            role="img"
            aria-label={`${title} ${granularity === 'hourly' ? t('按小时') : t('按天')}`}
            onMouseLeave={() => setHoverIdx(null)}
            onMouseMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect()
              if (rect.width <= 0) return
              const relX = ((e.clientX - rect.left) / rect.width) * width
              if (coords.length === 1) {
                setHoverIdx(0)
                return
              }
              const ratio = Math.max(0, Math.min(1, (relX - padLeft) / plotW))
              setHoverIdx(Math.round(ratio * (coords.length - 1)))
            }}
          >
            <defs>
              <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={accentColor} stopOpacity="0.16" />
                <stop offset="100%" stopColor={accentColor} stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {yTicks.map((tick, idx) => (
              <g key={idx}>
                <line
                  x1={padLeft}
                  y1={tick.y}
                  x2={width - padRight}
                  y2={tick.y}
                  stroke={idx === 0 ? '#E5E7EB' : '#F2F3F5'}
                  strokeDasharray={idx === 0 ? undefined : '3 3'}
                  strokeWidth="1"
                />
                <text
                  x={padLeft - 8}
                  y={tick.y + 3.5}
                  textAnchor="end"
                  fill="#8F959E"
                  fontSize="10.5"
                >
                  {formatAxisValue(metricId, tick.val, cycleInDays)}
                </text>
              </g>
            ))}

            {areaPath && <path d={areaPath} fill={`url(#${gradientId})`} />}

            {linePath && (
              <path
                d={linePath}
                fill="none"
                stroke={accentColor}
                strokeWidth="2"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}

            {coords.length <= 32 &&
              coords.map((p, idx) => (
                <circle
                  key={idx}
                  cx={p.x}
                  cy={p.y}
                  r={hoverIdx === idx ? 4 : 2.2}
                  fill={hoverIdx === idx ? '#FFFFFF' : accentColor}
                  stroke={accentColor}
                  strokeWidth={hoverIdx === idx ? 2 : 0}
                />
              ))}

            {lastPoint && hoverIdx === null && (
              <circle
                cx={lastPoint.x}
                cy={lastPoint.y}
                r="3.5"
                fill="#FFFFFF"
                stroke={accentColor}
                strokeWidth="2"
              />
            )}

            {hovered && (
              <g>
                <line
                  x1={hovered.x}
                  y1={padTop}
                  x2={hovered.x}
                  y2={padTop + plotH}
                  stroke="#D0D5DD"
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />
                <circle
                  cx={hovered.x}
                  cy={hovered.y}
                  r="4.5"
                  fill="#FFFFFF"
                  stroke={accentColor}
                  strokeWidth="2.2"
                />
              </g>
            )}

            {xTickIndices.map((idx) => {
              const p = coords[idx]
              return (
                <text
                  key={idx}
                  x={p.x}
                  y={height - 6}
                  textAnchor={
                    idx === 0 ? 'start' : idx === coords.length - 1 ? 'end' : 'middle'
                  }
                  fill="#8F959E"
                  fontSize="10.5"
                >
                  {p.bucket.label}
                </text>
              )
            })}
          </svg>

          {hovered && (
            <div
              className="pointer-events-none absolute top-1 z-10 rounded-lg border border-[#E5E7EB] bg-white/95 px-2.5 py-1.5 shadow-md text-[11px] tabular-nums"
              style={{
                left: `${Math.min(78, Math.max(8, (hovered.x / width) * 100))}%`,
                transform: 'translateX(-50%)'
              }}
            >
              <div className="text-[#8F959E]">{hovered.bucket.label}</div>
              <div className="font-semibold text-[#1F2329]">
                {formatTooltipValue(metricId, hovered.val, cycleInDays)}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
