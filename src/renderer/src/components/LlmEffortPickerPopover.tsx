import { t } from '../../../shared/i18n'
import { isMacPlatform } from '../../../shared/platform'
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check } from 'lucide-react'
import { parseAgentProviderId } from '../../../shared/agents'
import type { AgentEffortLevel, AgentLaunchOption } from '../../../shared/types'
import { resolveOptionEffortLevels } from './AgentLauncherPicker'

export interface LlmEffortPickerPopoverProps {
  agentOptions?: AgentLaunchOption[]
  selectedProviderId: string
  selectedModel: string
  selectedEffort: AgentEffortLevel
  shortcutEnabled?: boolean
  onSelect: (effort: AgentEffortLevel) => void
}

function formatEffortOption(level: AgentEffortLevel): string {
  return level === 'default' ? t('默认') : level
}

function computeEffortPopoverPos(trigger: HTMLElement | null): { left: number; bottom: number } {
  const vw = window.innerWidth || 1024
  const vh = window.innerHeight || 768
  const width = 196
  const margin = 12
  if (!trigger) return { left: margin, bottom: margin }
  const rect = trigger.getBoundingClientRect()
  return {
    left: Math.max(margin, Math.min(rect.left, vw - width - margin)),
    bottom: Math.max(margin, vh - rect.top + 8)
  }
}

/**
 * OpenChamber-style reasoning effort selector shown inline beside the model picker
 * (`/ 默认`, `/ low`, `/ medium`, `/ high`, `/ xhigh`, `/ max`) with `⌘ + ⇧ + T` cycling.
 */
export const LlmEffortPickerPopover = memo(function LlmEffortPickerPopover({
  agentOptions = [],
  selectedProviderId,
  selectedModel,
  selectedEffort,
  shortcutEnabled = false,
  onSelect
}: LlmEffortPickerPopoverProps) {
  const [open, setOpen] = useState(false)
  const [cursorIndex, setCursorIndex] = useState(0)

  const rootRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [popoverPos, setPopoverPos] = useState<{ left: number; bottom: number }>(() =>
    computeEffortPopoverPos(null)
  )

  const effortLevels = useMemo(() => {
    const tool = parseAgentProviderId(selectedProviderId)
    if (!tool) return [] as AgentEffortLevel[]
    const matched = agentOptions.find((a) => a.tool === tool && a.enabled && a.detected)
    return resolveOptionEffortLevels(matched, selectedModel)
  }, [agentOptions, selectedModel, selectedProviderId])

  const effectiveEffort: AgentEffortLevel = effortLevels.includes(selectedEffort)
    ? selectedEffort
    : 'default'

  useEffect(() => {
    if (effortLevels.length <= 1) {
      setOpen(false)
    }
  }, [effortLevels.length])

  useEffect(() => {
    if (!open) return
    const currentIdx = Math.max(0, effortLevels.indexOf(effectiveEffort))
    setCursorIndex(currentIdx)
    const raf = requestAnimationFrame(() => menuRef.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(raf)
  }, [open, effortLevels, effectiveEffort])

  useLayoutEffect(() => {
    if (!open) return
    const updatePosition = () => setPopoverPos(computeEffortPopoverPos(triggerRef.current))
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node
      if (rootRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return
      }
      setOpen(false)
    }
    document.addEventListener('mousedown', onOutsideClick)
    return () => document.removeEventListener('mousedown', onOutsideClick)
  }, [open])

  // Global `⌘ + ⇧ + T` (or Ctrl + Shift + T) shortcut to cycle effort levels like OpenChamber.
  useEffect(() => {
    if (!shortcutEnabled || effortLevels.length <= 1) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.repeat) return
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey) return
      if (e.key.toLowerCase() !== 't') return
      e.preventDefault()
      const idx = effortLevels.indexOf(effectiveEffort)
      const next = effortLevels[(idx + 1 + effortLevels.length) % effortLevels.length]
      if (next) onSelect(next)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [shortcutEnabled, effortLevels, effectiveEffort, onSelect])

  if (effortLevels.length <= 1) {
    return null
  }

  const handleChoose = (level: AgentEffortLevel) => {
    onSelect(level)
    setOpen(false)
  }

  const handleMenuKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
    if (e.key === 'Escape') {
      e.preventDefault()
      setOpen(false)
      triggerRef.current?.focus({ preventScroll: true })
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      setCursorIndex((prev) => (prev + (e.key === 'ArrowDown' ? 1 : -1) + effortLevels.length) % effortLevels.length)
      return
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      const picked = effortLevels[cursorIndex]
      if (picked) handleChoose(picked)
    }
  }

  return (
    <div ref={rootRef} className="relative inline-flex items-center gap-0.5 shrink-0">
      <span aria-hidden="true" className="text-[#C2C6CE] text-[12px] select-none px-0.5">
        /
      </span>
      <button
        type="button"
        ref={triggerRef}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={isMacPlatform() ? t('思考强度（⌘ + ⇧ + T 切换）') : t('思考强度（Ctrl + Shift + T 切换）')}
        title={isMacPlatform() ? t('思考强度（⌘ + ⇧ + T 切换）') : t('思考强度（Ctrl + Shift + T 切换）')}
        onClick={() => setOpen((prev) => !prev)}
        className={`h-7 px-2 rounded-lg text-[12px] font-medium inline-flex items-center transition-colors cursor-pointer whitespace-nowrap ${
          open
            ? 'bg-[#EBF2FF] text-[#245BDB]'
            : effectiveEffort !== 'default'
              ? 'bg-[#EBF2FF]/70 hover:bg-[#EBF2FF] text-[#245BDB]'
              : 'text-[#4E5969] hover:text-[#1F2329] hover:bg-[#E6EAF2]'
        }`}
      >
        <span>{formatEffortOption(effectiveEffort)}</span>
      </button>

      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={menuRef}
            tabIndex={-1}
            role="listbox"
            aria-label={t('思考')}
            onKeyDown={handleMenuKeyDown}
            style={{
              position: 'fixed',
              left: popoverPos.left,
              bottom: popoverPos.bottom
            }}
            className="w-[196px] rounded-xl bg-white border border-[#DEE0E3] shadow-[0_14px_38px_-10px_rgba(31,35,41,0.2)] overflow-hidden z-[80] outline-none"
          >
            <div className="px-3 pt-2.5 pb-1.5 text-[11.5px] font-medium text-[#646A73] select-none">
              {t('思考')}
            </div>

            <div className="px-1.5 pb-1.5 space-y-0.5">
              {effortLevels.map((level, idx) => {
                const isSelected = level === effectiveEffort
                const isCursor = idx === cursorIndex
                return (
                  <button
                    key={level}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setCursorIndex(idx)}
                    onClick={() => handleChoose(level)}
                    className={`w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-[12.5px] text-left cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-[#EBF2FF] text-[#245BDB] font-medium'
                        : isCursor
                          ? 'bg-[#F2F4F7] text-[#1F2329]'
                          : 'text-[#1F2329] hover:bg-[#F5F6F7]'
                    }`}
                  >
                    <span>{formatEffortOption(level)}</span>
                    {isSelected && <Check className="w-3.5 h-3.5 shrink-0 text-[#245BDB]" />}
                  </button>
                )
              })}
            </div>

            <div className="h-[30px] px-3 border-t border-[#EBEDF0] bg-[#FAFBFD] flex items-center justify-between gap-2 text-[10.5px] text-[#8F959E] select-none whitespace-nowrap">
              <span>{t('↑↓ 导航')}</span>
              <span>{isMacPlatform() ? t('⌘ + ⇧ + T 切换') : t('Ctrl + Shift + T 切换')}</span>
            </div>
          </div>,
          document.body
        )}
    </div>
  )
})
