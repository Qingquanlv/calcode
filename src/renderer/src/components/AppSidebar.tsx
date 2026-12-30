import { memo, useSyncExternalStore } from 'react'
import { moveMenuFocus } from '../utils/menu-keyboard'
import { getLanguagePreference, subscribeLanguage, t } from '../../../shared/i18n'
import {
  BarChart3,
  CalendarDays,
  GanttChartSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  Zap
} from 'lucide-react'
import type { AppSection } from '../../../shared/types'

export type { AppSection }

export interface AppSidebarProps {
  workspaceSection?: 'tasks' | 'calendar'
  activeSection: AppSection
  onSelectSection: (section: AppSection) => void
  collapsed: boolean
  calendarSlot?: (element: HTMLDivElement | null) => void
  onToggleCollapse: () => void
  needsHumanCount: number
  automationActionCount?: number
  onOpenSettings: () => void
}

export const AppSidebar = memo(function AppSidebar({
  workspaceSection,
  activeSection,
  onSelectSection,
  collapsed,
  calendarSlot,
  onToggleCollapse,
  needsHumanCount,
  automationActionCount = 0,
  onOpenSettings
}: AppSidebarProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const navItems: ReadonlyArray<{
    id: AppSection
    label: string
    icon: typeof CalendarDays
    badge?: number
  }> = [
    { id: workspaceSection ?? (activeSection === 'calendar' ? 'calendar' : 'tasks'), label: t('工作台'), icon: GanttChartSquare, badge: needsHumanCount },
    { id: 'dashboard', label: t('效能'), icon: BarChart3 },
    { id: 'automation', label: t('自动化'), icon: Zap, badge: automationActionCount }
  ]

  const wide = !!calendarSlot && !collapsed
  return (
    <aside
      className={`shrink-0 h-full bg-[#F5F6F7] flex flex-col select-none overflow-hidden ${
        collapsed ? 'w-[68px]' : wide ? 'w-[240px]' : 'w-[144px]'
      }`}
    >
      {/* Navigation Tree */}
      <nav aria-label={t('主导航')} onKeyDown={event => moveMenuFocus(event, 'vertical')}
        className={`pt-1.5 pb-2 ${wide ? 'shrink-0 space-y-0.5 px-2.5' : 'flex-1 space-y-0.5 px-2'}`}>
        {navItems.map((item) => {
          const Icon = item.icon
          const active = activeSection === item.id
          return (
            <button
              key={item.id}
              type="button"
              data-nav-section={item.id}
              aria-label={item.label}
              aria-current={active ? 'page' : undefined}
              onClick={() => onSelectSection(item.id)}
              title={item.badge ? `${item.label} · ${item.badge}` : item.label}
              aria-description={item.badge ? t('共 {0} 条', item.badge) : undefined}
              className={`w-full rounded-lg flex items-center text-[13px] transition-colors cursor-pointer relative ${
                active
                  ? 'bg-[#E6EAF2] text-[#245BDB] font-semibold'
                  : 'text-[#4E5969] hover:bg-[#EAECEF] hover:text-[#1F2329] font-medium'
              } ${collapsed ? 'justify-center flex-col h-[56px] gap-1' : 'h-[36px] px-2.5 gap-2.5'}`}
            >
              <Icon
                className={`w-4 h-4 shrink-0 ${
                  active ? 'text-[#245BDB]' : 'text-[#646A73]'
                }`}
              />
              <span className={collapsed?'text-[11px] truncate max-w-full':'truncate flex-1 text-left'}>{item.label}</span>
              {item.badge !== undefined && item.badge > 0 && (
                <span
                  className={
                    collapsed
                      ? 'absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[#3370FF]'
                      : 'px-1.5 py-0.2 rounded-full text-[10px] font-semibold bg-[#3370FF] text-white tabular-nums'
                  }
                >
                  {collapsed ? '' : item.badge}
                </span>
              )}
            </button>
          )
        })}
      </nav>

      {wide && (
        <div ref={calendarSlot} className="mx-3.5 flex min-h-0 flex-1 flex-col border-t border-[#E1E4EA]" />
      )}

      {/* Bottom Actions: Settings & Collapse Toggle */}
      <div className={`pb-2.5 pt-1.5 space-y-1 shrink-0 ${wide ? 'mx-2.5 border-t border-[#E1E4EA]' : 'px-2'}`}>
        <button
          type="button"
          onClick={onOpenSettings}
          title={collapsed ? t('应用设置') : undefined}
          className={`w-full rounded-lg flex items-center text-xs font-medium text-[#4E5969] hover:bg-[#EBEDF0] hover:text-[#1F2329] transition-colors cursor-pointer ${
            collapsed ? 'justify-center flex-col gap-1 h-[48px] px-0' : 'h-[34px] px-2.5 gap-2.5'
          }`}
        >
          <Settings className="w-4 h-4 shrink-0 text-[#646A73]" />
          <span className="truncate text-[11px] leading-tight">{t('设置')}</span>
        </button>

        <button
          type="button"
          onClick={onToggleCollapse}
          aria-expanded={!collapsed}
          title={collapsed ? t('展开侧边栏') : t('收起侧边栏')}
          className={`w-full h-[30px] rounded-lg flex items-center text-xs text-text-secondary hover:bg-[#EBEDF0] hover:text-[#1F2329] transition-colors cursor-pointer ${
            collapsed ? 'justify-center px-0' : 'px-2.5 gap-2'
          }`}
        >
          {collapsed ? (
            <PanelLeftOpen className="w-3.5 h-3.5 shrink-0" />
          ) : (
            <>
              <PanelLeftClose className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">{t('收起导航')}</span>
            </>
          )}
        </button>
      </div>
    </aside>
  )
})
