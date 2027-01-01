import {
  ArrowUpRight,
  CalendarClock,
  ChevronRight,
  ChevronUp,
  FileText,
  LoaderCircle,
  Sparkles
} from 'lucide-react'
import { t } from '../../../../shared/i18n'
import type {
  DashboardSnapshot,
  GanttRow,
  ReviewFactsSnapshot,
  ReviewReport
} from '../../../../shared/types'
import { useExecutionReport } from '../../hooks/useExecutionReport'
import { formatDateTimeShort, formatDurationChinese as duration } from '../../utils/gantt-math'
import { TOOL_META } from '../../utils/ui-tokens'
import { MarkdownContent } from '../MarkdownRenderer'

function MobileExecutionHealthStrip({ facts }: { facts: ReviewFactsSnapshot }) {
  const flowLabel = facts.flowEfficiencyPct !== null ? `${facts.flowEfficiencyPct}%` : '—'
  return (
    <div className="md-review-facts">
      <strong style={{ color: 'var(--ink)' }}>
        {t('完成 {0}/{1}', facts.completedCount, facts.totalTasks)}
      </strong>
      <span>{t('待审 {0}', facts.reviewPendingCount)}</span>
      <span style={facts.blockerCount > 0 ? { color: 'var(--m-danger)', fontWeight: 600 } : undefined}>
        {t('阻塞 {0}', facts.blockerCount)}
      </span>
      <span>{t('未启动 {0}', facts.unstartedCount)}</span>
      {facts.dependencyBlockedCount > 0 && (
        <span style={{ color: 'var(--m-warn)' }}>{t('前置阻塞 {0}', facts.dependencyBlockedCount)}</span>
      )}
      <span>{t('流效率 {0}', flowLabel)}</span>
      {facts.highTurnReworkCount > 0 && (
        <span style={{ color: 'var(--m-warn)' }}>{t('高轮返工 {0}', facts.highTurnReworkCount)}</span>
      )}
    </div>
  )
}

function MobileReviewSources({
  report,
  rows,
  onSelectRow
}: {
  report: ReviewReport
  rows: GanttRow[]
  onSelectRow: (row: GanttRow) => void
}) {
  const identity = ({ taskKey, tool, sessionId }: Pick<GanttRow, 'taskKey' | 'tool' | 'sessionId'>) =>
    JSON.stringify([taskKey, tool, sessionId])
  const targets = new Map(rows.map((row) => [identity(row), row]))
  return (
    <details className="md-review-sources">
      <summary>
        {t('报告来源')} · {report.items.length}
      </summary>
      <div className="md-review-source-list">
        {report.items.map((item) => {
          const row = targets.get(identity(item))
          return (
            <button
              type="button"
              key={identity(item)}
              disabled={!row}
              onClick={() => row && onSelectRow(row)}
              title={row ? t('打开任务详情') : t('该会话不在当前筛选结果中')}
              className="md-review-source-item"
            >
              <span className="min-w-0 flex-1">
                <span className="block break-words font-medium" style={{ color: 'var(--ink)' }}>
                  {item.projectName || t('未关联项目')} · {item.taskTitle}
                </span>
                <span className="block truncate text-[11px]" style={{ color: 'var(--sub)' }}>
                  {TOOL_META[item.tool].label} ·{' '}
                  {item.source === 'cached_summary' ? t('已用缓存摘要') : t('使用问答摘录')}
                  {row?.sessionTitle ? ` · ${row.sessionTitle}` : ''}
                </span>
              </span>
              <span className="tabular-nums shrink-0 text-[11px]" style={{ color: 'var(--sub)' }}>
                {duration(item.activeMs)}
              </span>
              {row && <ArrowUpRight size={14} style={{ color: 'var(--brand)' }} />}
            </button>
          )
        })}
      </div>
    </details>
  )
}

export interface MobileDashboardReviewProps {
  snapshot: DashboardSnapshot
  now: number
  boardRows?: GanttRow[]
  isReadOnly?: boolean
  onSelectRow?: (row: GanttRow) => void
  onOpenMainChat?: (draftText?: string) => void
}

export function MobileDashboardReview({
  snapshot,
  now,
  boardRows = [],
  isReadOnly = false,
  onSelectRow,
  onOpenMainChat
}: MobileDashboardReviewProps) {
  const {
    local,
    scope,
    setScope,
    expanded,
    setExpanded,
    tabs,
    history,
    activePeriodReport,
    report,
    showHistorySelector,
    selectValue,
    selectDayKey,
    generating,
    busy,
    error,
    activeMarkdown,
    aiTotals,
    showEmptyAiPrompt,
    canGenerate,
    canHandoff,
    emptyPromptTitle,
    emptyPromptWindowLabel,
    generate,
    sendRecommendationsToMainChat
  } = useExecutionReport({
    snapshot,
    now,
    isReadOnly,
    onHandoff: onOpenMainChat
  })

  return (
    <section
      aria-label={t('执行报告')}
      data-mobile-dashboard-review=""
      className="md-review-card"
    >
      <button
        type="button"
        data-mobile-review-toggle=""
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className={`md-review-toggle ${expanded ? 'is-expanded' : ''}`}
      >
        <span className="md-review-toggle-title">
          <FileText size={16} style={{ color: 'var(--brand)' }} />
          <strong>{t('执行报告')}</strong>
        </span>
        <span className="md-review-toggle-stats">
          <span>
            {t('任务完成')}{' '}
            <b>
              {local.completedSubtaskCount} / {local.subtaskCount}
            </b>
            {local.subtaskCount > 0
              ? ` (${Math.round((local.completedSubtaskCount / local.subtaskCount) * 100)}%)`
              : ''}
          </span>
          <span>
            {t('阻塞 / 待审')}{' '}
            <b>
              {local.blockerCount} / {local.reviewPendingCount}
            </b>
          </span>
        </span>
        <span className="md-review-toggle-cta">
          {generating && <LoaderCircle size={13} className="animate-spin" />}
          <span>{expanded ? t('收起') : t('查看复盘')}</span>
          {expanded ? <ChevronUp size={15} /> : <ChevronRight size={15} />}
        </span>
      </button>

      {expanded && (
        <div className="md-review-body">
          <div className="md-review-tabs" role="group" aria-label={t('执行报告')}>
            {tabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                data-mobile-review-scope={tab.id}
                aria-pressed={scope === tab.id}
                disabled={!!generating && tab.id !== generating}
                onClick={() => setScope(tab.id)}
              >
                <span>{tab.label}</span>
                {tab.id === generating && <LoaderCircle size={12} className="animate-spin" />}
              </button>
            ))}
          </div>

          {(showHistorySelector || (!showEmptyAiPrompt && canGenerate)) && (
            <div className="md-review-toolbar">
              {showHistorySelector && (
                <select
                  aria-label={t('查看历史复盘')}
                  value={selectValue}
                  onChange={(e) => selectDayKey(e.target.value)}
                  className="md-review-history"
                >
                  {!activePeriodReport && <option value="">{t('当前周期（未生成）')}</option>}
                  {history.map((item) => (
                    <option key={item.id ?? item.dayKey} value={item.dayKey ?? ''}>
                      {item.dayKey}
                    </option>
                  ))}
                </select>
              )}
              {!showEmptyAiPrompt && canGenerate && (
                <button
                  type="button"
                  data-mobile-review-generate=""
                  disabled={!!generating}
                  onClick={() => void generate(scope)}
                  className="md-review-gen-btn"
                >
                  {busy ? <LoaderCircle size={14} className="animate-spin" /> : <Sparkles size={14} />}
                  <span>
                    {busy
                      ? t('正在合成复盘...')
                      : activePeriodReport
                        ? t('重新生成')
                        : t('生成 AI 复盘')}
                  </span>
                </button>
              )}
            </div>
          )}

          <p className="md-review-hint">
            {t('日报和周报包含该时段内所有已关联任务，不受看板筛选影响。')}{' '}
            {t('点击生成后，会将任务摘要或对话摘录发送给当前模型。')}
          </p>

          {error?.range === scope && (
            <div role="alert" className="md-error">
              <span className="flex-1 min-w-0 break-words">{error.message}</span>
            </div>
          )}

          {showEmptyAiPrompt && (
            <div className="md-review-empty">
              <div className="min-w-0 flex-1 space-y-1">
                <div className="text-[13.5px] font-semibold" style={{ color: 'var(--ink)' }}>
                  {emptyPromptTitle}
                </div>
                <p className="text-[12px] leading-relaxed" style={{ color: 'var(--sub)' }}>
                  {t(
                    '将自动统计{0}内有计划或有 AI 问答活跃的已关联任务，汇总活跃耗时与关键产出。',
                    emptyPromptWindowLabel
                  )}
                </p>
              </div>
              {canGenerate && (
                <button
                  type="button"
                  data-mobile-review-generate=""
                  disabled={!!generating}
                  onClick={() => void generate(scope)}
                  className="md-review-gen-btn"
                >
                  <Sparkles size={14} />
                  <span>{t('生成 AI 复盘')}</span>
                </button>
              )}
            </div>
          )}

          {busy && !report && (
            <div className="md-review-loading" role="status">
              <LoaderCircle size={16} className="animate-spin" style={{ color: 'var(--brand)' }} />
              <span>{t('正在汇总会话记录并合成 AI 复盘报告...')}</span>
            </div>
          )}

          {report && aiTotals && (
            <div className="space-y-2.5">
              <div className="md-review-meta">
                <span>
                  {t('统计周期')} · {formatDateTimeShort(report.startAt)} –{' '}
                  {formatDateTimeShort(report.endAt)}
                </span>
                <span className="tabular-nums">
                  {t('纳入任务')} {aiTotals.taskCount} · {t('会话数')} {aiTotals.sessionCount} ·{' '}
                  {t('AI 活跃耗时')} {duration(aiTotals.activeMs)}
                </span>
              </div>

              {report.facts && <MobileExecutionHealthStrip facts={report.facts} />}

              <div className="md-review-markdown markdown-body">
                <MarkdownContent>{report.markdown}</MarkdownContent>
              </div>

              {report.items.length > 0 && onSelectRow && (
                <MobileReviewSources report={report} rows={boardRows} onSelectRow={onSelectRow} />
              )}
            </div>
          )}

          {canHandoff && (
            <div className="md-review-handoff">
              <div className="md-review-handoff-meta">
                <span className="text-[11.5px] font-medium" style={{ color: 'var(--sub)' }}>
                  {t('承上启下 · 联动主会话')}
                </span>
                <span className="md-review-badge">
                  {activeMarkdown ? t('基于当前 AI 复盘') : t('基于本地快照（零等待）')}
                </span>
              </div>
              <button
                type="button"
                data-mobile-review-handoff=""
                onClick={sendRecommendationsToMainChat}
                className="md-review-handoff-btn"
              >
                <CalendarClock size={14} />
                <span>{t('将参考建议带入主会话')}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
