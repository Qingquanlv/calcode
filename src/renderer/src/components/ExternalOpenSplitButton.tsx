import { getLanguagePreference, subscribeLanguage, t } from '../../../shared/i18n'
import { memo, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ExternalLink, Terminal } from 'lucide-react'
import { isAgentLauncherTool, supportsDesktopApp } from '../../../shared/agents'
import type { GanttRow } from '../../../shared/types'
import { TOOL_META } from '../utils/ui-tokens'

export type ExternalOpenMode = 'default' | 'desktop' | 'terminal'

export interface ExternalOpenSplitButtonProps {
  row: GanttRow
  onOpenNative: (row: GanttRow, mode?: ExternalOpenMode) => void
  /** Compact height (24px) for Gantt rows; medium height (30px) for SessionDetailDrawer header. */
  size?: 'sm' | 'md'
  /** Hide label visually when Gantt table width is narrow. */
  hideLabel?: boolean
  /** Render the dropdown menu open initially (primarily for deterministic UI tests). */
  initialOpen?: boolean
}

function resolveExternalOpenState(
  row: Pick<GanttRow, 'tool' | 'sessionMode' | 'desktopAppInstalled'>,
  toolLabel: string
) {
  const isDesktopOnly = Boolean(row.tool && !isAgentLauncherTool(row.tool))
  const isCliOnly = Boolean(row.tool && !supportsDesktopApp(row.tool))
  const isAgyCli = isCliOnly || (row.tool === 'antigravity' && row.sessionMode === 'cli')
  const desktopMissing = row.desktopAppInstalled === false
  const desktopDisabled = desktopMissing || isAgyCli
  const desktopDisabledHint = isAgyCli
    ? t('AGY CLI 会话独立存储，请使用终端或本页继续对话')
    : t('桌面端未安装，请先安装 {0} 应用', toolLabel)
  const desktopDisabledBadge = isAgyCli ? t('不支持') : t('未安装')
  const defaultToDesktop = isDesktopOnly ? !desktopMissing : !desktopDisabled && row.sessionMode !== 'cli'
  return {
    isDesktopOnly,
    isCliOnly,
    isAgyCli,
    desktopMissing,
    desktopDisabled,
    desktopDisabledHint,
    desktopDisabledBadge,
    defaultToDesktop
  }
}

export const ExternalOpenSplitButton = memo(function ExternalOpenSplitButton({
  row,
  onOpenNative,
  size = 'sm',
  hideLabel = false,
  initialOpen = false
}: ExternalOpenSplitButtonProps) {
  useSyncExternalStore(subscribeLanguage, getLanguagePreference, getLanguagePreference)
  const [open, setOpen] = useState(initialOpen)
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; openUp: boolean } | null>(() =>
    initialOpen ? { top: 0, left: 0, openUp: false } : null
  )
  const groupRef = useRef<HTMLDivElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  const toolMeta = row.tool ? TOOL_META[row.tool] : null
  const toolLabel = toolMeta?.label ?? t('原生客户端')
  const {
    isDesktopOnly,
    isCliOnly,
    desktopDisabled,
    desktopDisabledHint,
    desktopDisabledBadge,
    defaultToDesktop
  } = resolveExternalOpenState(row, toolLabel)

  useEffect(() => {
    if (!open) return
    const close = () => setOpen(false)
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (groupRef.current?.contains(target) || menuRef.current?.contains(target)) return
      close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
      }
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [open])

  const toggleMenu = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (open) {
      setOpen(false)
      return
    }
    const rect = groupRef.current?.getBoundingClientRect()
    if (rect) {
      const menuWidth = 176
      const menuHeight = 84
      const openUp = rect.bottom + menuHeight + 8 > window.innerHeight
      const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8))
      const top = openUp ? rect.top - 4 : rect.bottom + 4
      setMenuPos({ top, left, openUp })
    }
    setOpen(true)
  }

  // Completed rows (or desktop-only tools like AGY Client) render a single Desktop button with no CLI dropdown.
  if (row.completion || isDesktopOnly) {
    const disabled = desktopDisabled
    const title = disabled ? desktopDisabledHint : t('在 {0} 中打开', toolLabel)
    return (
      <span
        title={title}
        className={`shrink-0 inline-flex ${disabled ? 'cursor-not-allowed' : ''}`}
      >
        <button
          type="button"
          disabled={disabled}
          aria-label={title}
          onClick={(e) => {
            e.stopPropagation()
            if (disabled) return
            onOpenNative(row, 'desktop')
          }}
          className={
            size === 'md'
              ? `h-[30px] px-3 inline-flex items-center gap-1.5 text-xs font-medium rounded-md transition-colors ${
                  disabled
                    ? 'text-[#A0A5AE] bg-[#F2F3F5] border border-[#E5E7EB] pointer-events-none'
                    : 'text-white bg-[#245BDB] hover:bg-[#3370FF] cursor-pointer'
                }`
              : `h-[24px] ${hideLabel ? 'w-[24px] justify-center' : 'px-1.5 gap-1'} inline-flex items-center text-[11px] font-medium border rounded transition-colors ${
                  disabled
                    ? 'text-[#A0A5AE] bg-[#F5F6F7] border-[#E5E7EB] pointer-events-none'
                    : 'text-[#4E5969] bg-white hover:text-[#245BDB] hover:bg-[#F5F8FF] hover:border-[#3370FF] border-[#DEE0E3] cursor-pointer'
                }`
          }
        >
          <ExternalLink className={size === 'md' ? 'w-3.5 h-3.5' : 'w-3 h-3'} />
          <span className={hideLabel ? 'sr-only' : undefined}>{t('打开桌面端')}</span>
        </button>
      </span>
    )
  }

  // CLI-only tools (AGY CLI) render a single Terminal button with no misleading Desktop option.
  if (isCliOnly) {
    const title = t('在终端 CLI 中打开 {0}', toolLabel)
    return (
      <button
        type="button"
        title={title}
        aria-label={title}
        onClick={(e) => {
          e.stopPropagation()
          onOpenNative(row, 'terminal')
        }}
        className={
          size === 'md'
            ? 'shrink-0 h-[30px] px-3 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-[#245BDB] hover:bg-[#3370FF] rounded-md transition-colors cursor-pointer'
            : `shrink-0 h-[24px] ${hideLabel ? 'w-[24px] justify-center' : 'px-1.5 gap-1'} inline-flex items-center text-[11px] font-medium text-[#4E5969] bg-white hover:text-[#245BDB] hover:bg-[#F5F8FF] hover:border-[#3370FF] border border-[#DEE0E3] rounded transition-colors cursor-pointer`
        }
      >
        <Terminal className={size === 'md' ? 'w-3.5 h-3.5' : 'w-3 h-3'} />
        <span className={hideLabel ? 'sr-only' : undefined}>{t('打开终端')}</span>
      </button>
    )
  }

  const isMd = size === 'md'
  // Use `'default'` when desktop app is available so BoardOrchestrator respects per-agent `agentModes[tool] === 'cli'`.
  const primaryMode: ExternalOpenMode = defaultToDesktop ? 'default' : 'terminal'
  const primaryTitle = defaultToDesktop ? t('在 {0} 中打开', toolLabel) : t('在终端 CLI 中打开 {0}', toolLabel)
  const primaryLabel = defaultToDesktop ? t('打开桌面端') : t('打开终端')

  return (
    <div
      ref={groupRef}
      className={`shrink-0 inline-flex items-stretch ${isMd ? 'h-[30px]' : 'h-[24px]'}`}
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          setOpen(false)
          onOpenNative(row, primaryMode)
        }}
        title={primaryTitle}
        aria-label={primaryTitle}
        className={
          isMd
            ? 'px-2.5 inline-flex items-center gap-1.5 text-xs font-medium text-white bg-[#245BDB] hover:bg-[#3370FF] rounded-l-md border-r border-white/25 transition-colors cursor-pointer'
            : `${hideLabel ? 'w-[24px] justify-center' : 'px-1.5 gap-1'} inline-flex items-center text-[11px] font-medium text-[#4E5969] bg-white hover:text-[#245BDB] hover:bg-[#F5F8FF] border border-[#DEE0E3] rounded-l transition-colors cursor-pointer`
        }
      >
        {defaultToDesktop ? (
          <ExternalLink className={isMd ? 'w-3.5 h-3.5' : 'w-3 h-3'} />
        ) : (
          <Terminal className={isMd ? 'w-3.5 h-3.5' : 'w-3 h-3'} />
        )}
        <span className={hideLabel ? 'sr-only' : undefined}>{primaryLabel}</span>
      </button>

      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('选择打开方式')}
        title={t('选择打开方式')}
        onClick={toggleMenu}
        className={
          isMd
            ? 'w-[24px] inline-flex items-center justify-center text-white bg-[#245BDB] hover:bg-[#3370FF] rounded-r-md transition-colors cursor-pointer'
            : `${hideLabel ? 'w-[16px]' : 'w-[18px]'} inline-flex items-center justify-center text-[#646A73] bg-white hover:text-[#245BDB] hover:bg-[#F5F8FF] border border-l-0 border-[#DEE0E3] rounded-r transition-colors cursor-pointer`
        }
      >
        <ChevronDown className={`${hideLabel && !isMd ? 'w-2.5 h-2.5' : 'w-3 h-3'} transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && menuPos && (
        <div
          ref={menuRef}
          role="menu"
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'fixed',
            top: menuPos.top,
            left: menuPos.left,
            transform: menuPos.openUp ? 'translateY(-100%)' : undefined
          }}
          className="z-[80] w-[176px] rounded-lg bg-white border border-[#DEE0E3] shadow-lg p-1 text-xs"
        >
          {defaultToDesktop ? (
            <>
              <button
                type="button"
                role="menuitem"
                title={t('在 {0} 中打开', toolLabel)}
                onClick={() => {
                  setOpen(false)
                  onOpenNative(row, 'desktop')
                }}
                className="w-full px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-left text-[#1F2329] hover:bg-[#F2F4F7] cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <ExternalLink className="w-3.5 h-3.5 text-[#4E5969]" />
                  <span>{t('打开桌面端')}</span>
                </span>
                <span className="text-[10px] text-[#8F959E]">{t('默认')}</span>
              </button>

              <button
                type="button"
                role="menuitem"
                title={t('在终端 CLI 中打开 {0}', toolLabel)}
                onClick={() => {
                  setOpen(false)
                  onOpenNative(row, 'terminal')
                }}
                className="w-full px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-left text-[#1F2329] hover:bg-[#F2F4F7] cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Terminal className="w-3.5 h-3.5 text-[#4E5969]" />
                  <span>{t('打开终端')}</span>
                </span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                title={t('在终端 CLI 中打开 {0}', toolLabel)}
                onClick={() => {
                  setOpen(false)
                  onOpenNative(row, 'terminal')
                }}
                className="w-full px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-left text-[#1F2329] hover:bg-[#F2F4F7] cursor-pointer"
              >
                <span className="inline-flex items-center gap-1.5 font-medium">
                  <Terminal className="w-3.5 h-3.5 text-[#4E5969]" />
                  <span>{t('打开终端')}</span>
                </span>
                <span className="text-[10px] text-[#8F959E]">{t('默认')}</span>
              </button>

              {desktopDisabled ? (
                <div title={desktopDisabledHint} className="cursor-not-allowed">
                  <button
                    type="button"
                    role="menuitem"
                    disabled
                    aria-label={desktopDisabledHint}
                    className="w-full px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-left text-[#A0A5AE] pointer-events-none"
                  >
                    <span className="inline-flex items-center gap-1.5 font-medium">
                      <ExternalLink className="w-3.5 h-3.5" />
                      <span>{t('打开桌面端')}</span>
                    </span>
                    <span className="text-[10px] text-[#A0A5AE] shrink-0">{desktopDisabledBadge}</span>
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  title={t('在 {0} 中打开', toolLabel)}
                  onClick={() => {
                    setOpen(false)
                    onOpenNative(row, 'desktop')
                  }}
                  className="w-full px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-left text-[#1F2329] hover:bg-[#F2F4F7] cursor-pointer"
                >
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <ExternalLink className="w-3.5 h-3.5 text-[#4E5969]" />
                    <span>{t('打开桌面端')}</span>
                  </span>
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )
})
