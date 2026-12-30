import { Calendar, Loader2, Wallet } from 'lucide-react'
import { t } from '../../../../shared/i18n'
import { isMacPlatform, isWindowsPlatform } from '../../../../shared/platform'
import type { CalendarMeta } from '../../../../shared/types'

const DAILY_BUDGET_PRESETS = [15, 50, 100, 200, 500] as const

interface GeneralAndCalendarSettingsSectionProps {
  section: 'budget' | 'notification' | 'calendar'
  notifyOnReplyComplete: boolean
  onChangeNotifyOnReplyComplete: (checked: boolean) => void
  closeToTrayOnClose: boolean
  onChangeCloseToTrayOnClose: (checked: boolean) => void
  dailyBudgetLimited: boolean
  dailyBudgetInput: string
  onChangeDailyBudgetLimited: (limited: boolean) => void
  onChangeDailyBudgetInput: (value: string) => void
  calendars: CalendarMeta[]
  calendarsLoaded: boolean
  includedCalendars: string[]
  initialIncludedCalendars: string[]
  defaultWriteCalendar: string
  onChangeDefaultWriteCalendar: (value: string) => void
  onChangeIncludedCalendars: (calendars: string[]) => void
  onToggleCalendar: (name: string) => void
  onRetryLoadCalendars: () => void
}

export function GeneralAndCalendarSettingsSection({
  section,
  notifyOnReplyComplete,
  onChangeNotifyOnReplyComplete,
  closeToTrayOnClose,
  onChangeCloseToTrayOnClose,
  dailyBudgetLimited,
  dailyBudgetInput,
  onChangeDailyBudgetLimited,
  onChangeDailyBudgetInput,
  calendars,
  calendarsLoaded,
  includedCalendars,
  initialIncludedCalendars,
  defaultWriteCalendar,
  onChangeDefaultWriteCalendar,
  onChangeIncludedCalendars,
  onToggleCalendar,
  onRetryLoadCalendars
}: GeneralAndCalendarSettingsSectionProps) {
  const isMac = isMacPlatform()
  const isWindows = isWindowsPlatform()
  if (section === 'budget') {
    const parsedPreset = Number(dailyBudgetInput.trim())
    return (
      <section className="space-y-4">
        <div className="space-y-1">
          <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[#1F2329]">
            <Wallet className="w-4 h-4 text-[#245BDB]" />
            <h3>{t('每日自动派发预算上限')}</h3>
          </div>
          <p className="text-xs leading-relaxed text-text-secondary">
            {t('控制每天自动派发新任务时的累计费用上限（按本地 Token 用量估算）。达到上限后新任务将暂停派发，可在标签页单次放行或随时在此调高。')}
          </p>
        </div>

        <label className="flex items-center gap-2.5 cursor-pointer">
          <input
            type="checkbox"
            checked={dailyBudgetLimited}
            onChange={(e) => onChangeDailyBudgetLimited(e.target.checked)}
            className="rounded border-[#DEE0E3] text-[#245BDB] focus:ring-[#3370FF]"
          />
          <span className="font-medium text-[#1F2329]">{t('启用每日总预算上限')}</span>
        </label>

        {dailyBudgetLimited ? (
          <div className="space-y-3 p-3.5 rounded-lg bg-[#FAFBFD] border border-[#EBEDF0]">
            <label className="block space-y-1.5">
              <span className="block font-medium text-[#1F2329]">{t('每日上限（USD）')}</span>
              <div className="relative flex items-center max-w-[220px]">
                <span className="absolute left-3 text-[#646A73] select-none">$</span>
                <input
                  type="number"
                  min={1}
                  max={100000}
                  step="any"
                  inputMode="decimal"
                  aria-label={t('每日上限（USD）')}
                  value={dailyBudgetInput}
                  onChange={(e) => onChangeDailyBudgetInput(e.target.value)}
                  className="w-full h-[34px] pl-7 pr-12 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] text-[#1F2329] tabular-nums"
                />
                <span className="absolute right-3 text-[11px] text-[#8F959E] select-none">USD</span>
              </div>
            </label>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-[#8F959E] mr-1">{t('快速选择')}</span>
              {DAILY_BUDGET_PRESETS.map((amount) => {
                const active = Number.isFinite(parsedPreset) && parsedPreset === amount
                return (
                  <button
                    key={amount}
                    type="button"
                    onClick={() => onChangeDailyBudgetInput(String(amount))}
                    className={`h-6 px-2 rounded-md text-[11px] tabular-nums border transition-colors cursor-pointer ${
                      active
                        ? 'bg-[#EBF2FF] border-[#93B8FF] text-[#245BDB] font-medium'
                        : 'bg-white border-[#DEE0E3] text-[#4E5969] hover:border-[#B8C4D4] hover:text-[#1F2329]'
                    }`}
                  >
                    ${amount}
                  </button>
                )
              })}
            </div>
          </div>
        ) : (
          <div className="p-3 rounded-lg bg-[#F5F6F7] text-[#646A73] leading-relaxed">
            {t('当前不限制每日自动派发总预算（各标签单独设置的预算仍生效）。')}
          </div>
        )}
      </section>
    )
  }

  if (section === 'notification') {
    return (
      <section className="space-y-4">
        <h3 className="text-[13px] font-semibold">{t('系统通知')}</h3>
        <label className="flex items-start gap-2.5 cursor-pointer">
          <input
            type="checkbox"
            checked={notifyOnReplyComplete}
            onChange={(e) => onChangeNotifyOnReplyComplete(e.target.checked)}
            className="mt-0.5 rounded border-[#DEE0E3] text-[#245BDB] focus:ring-[#3370FF]"
          />
          <div className="space-y-1">
            <span className="block font-medium text-[#1F2329]">
              {isMac ? t('回答结束时发送 macOS 系统通知') : t('回答结束时发送系统通知')}
            </span>
            <span className="block text-xs leading-relaxed text-text-secondary">
              {t('智能体回复、反问、取消或报错时通知我。点击通知可返回 CalCode。')}
            </span>
          </div>
        </label>
        {isWindows && (
          <label className="flex items-start gap-2.5 cursor-pointer pt-2 border-t border-[#EBEDF0]">
            <input
              type="checkbox"
              checked={closeToTrayOnClose}
              onChange={(e) => onChangeCloseToTrayOnClose(e.target.checked)}
              className="mt-0.5 rounded border-[#DEE0E3] text-[#245BDB] focus:ring-[#3370FF]"
            />
            <div className="space-y-1">
              <span className="block font-medium text-[#1F2329]">
                {t('关闭窗口时最小化到系统托盘')}
              </span>
              <span className="block text-xs leading-relaxed text-text-secondary">
                {t('保持 CalCode 在后台运行，确保定时日程排期和回复通知正常工作。可在托盘图标右键菜单中彻底退出。')}
              </span>
            </div>
          </label>
        )}
      </section>
    )
  }

  if (!isMac) {
    return (
      <section className="space-y-4">
        <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[#1F2329]">
          <Calendar className="w-4 h-4 text-[#245BDB]" />
          <span>{t('本地日历与排期')}</span>
        </div>
        <div className="p-4 rounded-lg bg-[#F5F6F7] border border-[#EBEDF0] text-xs leading-relaxed text-[#4E5969] space-y-2">
          <p>{t('当前平台默认使用 CalCode 本地 SQLite 日历存储，所有日程排期、定时触发和智能体任务均可独立运行，无需依赖外部日历服务。')}</p>
          <p className="text-[#8F959E]">{t('Apple EventKit 双向同步仅适用于 macOS。Windows 端 Outlook / ICS 日历同步已列入后续演进计划。')}</p>
        </div>
      </section>
    )
  }

  const calendarNames = calendars.map(c => c.name)
  const readOnlyCalendars = new Set(calendars.filter(c => !c.allowsModifications).map(c => c.name))
  const availableCalendars = [...new Set(calendarNames)]
  const ambiguousCalendars = new Set(calendarNames.filter((name, i) => calendarNames.indexOf(name) !== i))
  // Missing names still restrict sync. Keep their controls until Save so they can be rechecked.
  const syncCalendars = [...new Set([...availableCalendars, ...initialIncludedCalendars])]

  return (
    <section className="space-y-4">
      <div className="space-y-1.5">
        <label className="block font-semibold text-[13px] text-[#1F2329]">
          {t('默认写入日历')}
        </label>
        <p className="text-[11px] text-[#8F959E]">
          {t('在日历视图新建日程或通过 AI 聊天创建日程时，默认写入的 macOS 日历。')}
        </p>
        <select
          aria-label={t('默认写入日历')}
          value={defaultWriteCalendar}
          onChange={(e) => onChangeDefaultWriteCalendar(e.target.value)}
          className="w-full h-[34px] px-2.5 bg-white border border-[#DEE0E3] rounded-lg outline-none focus:border-[#3370FF] text-[#1F2329]"
        >
          <option value="">{t('跟随 macOS 系统默认日历')}</option>
          {defaultWriteCalendar && !availableCalendars.includes(defaultWriteCalendar) && (
            <option disabled value={defaultWriteCalendar}>
              {calendarsLoaded ? t('{0}（不可用）', defaultWriteCalendar) : defaultWriteCalendar}
            </option>
          )}
          {availableCalendars.map(calName => (
            <option key={calName} value={calName} disabled={ambiguousCalendars.has(calName) || readOnlyCalendars.has(calName)}>
              {ambiguousCalendars.has(calName) ? t('{0}（重名，请先在系统日历中改名）', calName)
                : readOnlyCalendars.has(calName) ? t('{0}（只读）', calName) : calName}
            </option>
          ))}
        </select>
      </div>

      <div className="border-t border-[#EBEDF0]" />

      <div className="space-y-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="space-y-0.5">
            <div className="flex items-center gap-1.5 text-[13px] font-semibold text-[#1F2329]">
              <Calendar className="w-4 h-4 text-[#245BDB]" />
              <span>{t('纳入同步的 macOS 日历')}</span>
            </div>
            <p className="text-[11px] text-[#8F959E]">
              {t('不勾选任何特定日历时，默认读取全部常规日历（自动排除节假日与生日订阅）。')}
            </p>
          </div>
          {includedCalendars.length > 0 && (
            <button
              type="button"
              onClick={() => onChangeIncludedCalendars([])}
              className="shrink-0 text-[11px] text-[#245BDB] hover:underline cursor-pointer"
            >
              {t('恢复默认')}
            </button>
          )}
        </div>

        {!calendarsLoaded ? (
          <div className="p-4 rounded-lg bg-[#F5F6F7] text-[#8F959E] flex items-center gap-2">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>{t('正在读取 macOS 日历列表...')}</span>
          </div>
        ) : availableCalendars.length === 0 ? (
          <div className="p-4 rounded-lg bg-[#F5F6F7] text-[#8F959E]">
            {t('未检测到可用日历，请检查系统授权后')}
            <button type="button" className="text-[#245BDB] cursor-pointer" onClick={onRetryLoadCalendars}>{t('重新检测')}</button>
          </div>
        ) : null}
        {calendarsLoaded && syncCalendars.length > 0 && (
          <div className="grid grid-cols-2 gap-2 max-h-[220px] overflow-y-auto p-3 bg-[#FAFBFD] border border-[#EBEDF0] rounded-lg">
            {syncCalendars.map((calName) => {
              const checked = includedCalendars.includes(calName)
              const label = !availableCalendars.includes(calName) ? t('{0}（不可用）', calName)
                : ambiguousCalendars.has(calName) ? t('{0}（同步全部同名日历）', calName) : calName
              return (
                <label
                  key={calName}
                  className="flex items-center gap-2 px-2.5 py-2 rounded-md hover:bg-white cursor-pointer"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => onToggleCalendar(calName)}
                    className="rounded border-[#DEE0E3] text-[#245BDB] focus:ring-[#3370FF]"
                  />
                  <span className="truncate text-[#1F2329]" title={label}>{label}</span>
                </label>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}
