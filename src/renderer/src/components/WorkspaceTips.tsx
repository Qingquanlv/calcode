import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, BarChart3, CalendarDays, GanttChartSquare, X, Zap } from 'lucide-react'
import { parseAgentProviderId } from '../../../shared/agents'
import { t } from '../../../shared/i18n'
import { exampleSchedule } from '../../../shared/onboarding'
import type { TaskChatComposerHandle } from './TaskChatComposer'
import { ConnectionTest } from './settings/ConnectionTest'

export interface ChatGuide {
  link: () => void
  dismiss: () => void
  browse: () => void
  onCreated: (ids: string[]) => void
}

interface TipProps {
  step: 1 | 2 | 3 | 4
  target: string
  fallback: string
  title: string
  description: string
  action: string
  onAction: () => void
  onBack?: () => void
  onDismiss: () => void
  detail?: ReactNode
  children?: ReactNode
}

function useTipAnchor(ref: RefObject<HTMLElement | null>, target: string, fallback: string) {
  useLayoutEffect(() => {
    const tip = ref.current
    if (!tip) return
    let last: HTMLElement | null = null
    let frame = 0
    const resize = new ResizeObserver(schedule)
    resize.observe(tip)
    const update = () => {
      frame = 0
      const el = document.querySelector<HTMLElement>(target) ?? document.querySelector<HTMLElement>(fallback)
      if (el !== last) {
        if (last) {
          resize.unobserve(last)
          last.removeAttribute('data-guide-focus')
        }
        last = el
        if (el) {
          resize.observe(el)
          el.setAttribute('data-guide-focus', '')
        }
      }
      const margin = 14
      const gap = 15
      const w = tip.offsetWidth
      const h = tip.offsetHeight
      const box = el?.getBoundingClientRect()
      const maxLeft = window.innerWidth - w - margin
      const maxTop = window.innerHeight - h - margin
      const clip = (v: number, bound: number) => Math.max(margin, Math.min(v, bound))
      let x = maxLeft
      let y = maxTop
      let side = ''
      let offset = 0
      if (box && box.width && box.height && box.left < window.innerWidth && box.top < window.innerHeight &&
          box.right > 0 && box.bottom > 0) {
        const midX = box.left + box.width / 2
        const midY = box.top + box.height / 2
        if (target.includes('automation') || (box.bottom + gap > maxTop && box.top - gap - h < margin)) {
          const right = box.right + gap <= maxLeft
          x = clip(right ? box.right + gap : box.left - gap - w, maxLeft)
          y = clip(midY - h / 2, maxTop)
          side = right ? 'left' : 'right'
          offset = Math.max(18, Math.min(midY - y, h - 18))
        } else {
          const above = box.bottom + gap > maxTop
          x = clip(midX - w / 2, maxLeft)
          y = clip(above ? box.top - h - gap : box.bottom + gap, maxTop)
          side = above ? 'bottom' : 'top'
          offset = Math.max(18, Math.min(midX - x, w - 18))
        }
      }
      tip.dataset.side = side
      tip.style.setProperty('--tip-offset', `${offset}px`)
      tip.style.left = `${x}px`
      tip.style.top = `${y}px`
    }
    function schedule() {
      if (!frame) frame = requestAnimationFrame(update)
    }
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, { childList: true, subtree: true })
    window.addEventListener('resize', schedule)
    document.addEventListener('scroll', schedule, true)
    document.addEventListener('transitionend', schedule, true)
    update()
    return () => {
      resize.disconnect()
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
      last?.removeAttribute('data-guide-focus')
      window.removeEventListener('resize', schedule)
      document.removeEventListener('scroll', schedule, true)
      document.removeEventListener('transitionend', schedule, true)
    }
  }, [ref, target, fallback])
}

const stepIcons = { 1: CalendarDays, 2: GanttChartSquare, 3: BarChart3, 4: Zap }

export function WorkspaceTip({ step, target, fallback, title, description, action, onAction, onBack, onDismiss, detail, children }: TipProps) {
  const StepIcon = stepIcons[step]
  const ref = useRef<HTMLElement>(null)
  useTipAnchor(ref, target, fallback)
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
      const layers = document.querySelectorAll<HTMLElement>('[role="dialog"],[role="menu"],:popover-open')
      if (Array.from(layers).some(el => el.checkVisibility())) return
      onDismiss()
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [onDismiss])
  return createPortal(
    <aside ref={ref} aria-label={t('新手引导')} aria-live="polite"
      className="workspace-tip fixed z-[43] w-[308px] max-w-[calc(100vw-28px)] rounded-xl border border-border bg-surface p-3.5 text-xs text-text-secondary shadow-[0_14px_38px_-10px_rgba(31,35,41,0.2)]">
      <div className="flex items-start gap-2">
        <StepIcon size={16} aria-hidden className="mt-0.5 shrink-0 text-primary" />
        <h3 className="flex-1 text-sm font-semibold leading-5 text-text-primary">{title}</h3>
        <span className="tabular-nums text-[11px] leading-5">{step} / 4</span>
        <button className="p-1 -mr-1 -mt-0.5 rounded-md hover:bg-canvas hover:text-text-primary" onClick={onDismiss}
          aria-label={t('关闭引导')} title={t('关闭引导')}><X size={15} /></button>
      </div>
      <p className="mt-1.5 text-[13px] leading-5">{description}</p>
      {detail}
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        {onBack && <button className="mr-auto py-1.5 hover:underline" onClick={onBack}>{t('上一步')}</button>}
        {children}
        <button className="inline-flex items-center gap-1 rounded-md bg-primary px-3 py-1.5 font-medium text-white hover:bg-primary-bright"
          onClick={onAction}>{action}{step !== 4 && <ArrowRight size={13} />}</button>
      </div>
    </aside>, document.body)
}

export function useChatGuide({
  tour, visible, provider, composer, sending, activeThread, onOpenModel
}: {
  tour?: ChatGuide | null
  visible: boolean
  provider: string
  composer: RefObject<TaskChatComposerHandle | null>
  sending: boolean
  activeThread: string | null
  onOpenModel: () => void
}) {
  const example = useRef<ReturnType<typeof exampleSchedule> | null>(null)
  const [filled, setFilled] = useState(false)
  const [noEvent, setNoEvent] = useState(false)
  const active = visible && !activeThread && tour
  const tool = parseAgentProviderId(provider)
  const showing = Boolean(active)
  useEffect(() => {
    if (!showing) {
      setFilled(false)
      setNoEvent(false)
    }
  }, [showing])

  const fill = () => {
    const input = composer.current
    if (!input || sending) return
    if (input.getDraftText().trim()) {
      input.focusEnd()
    } else {
      example.current = exampleSchedule(new Date())
      input.editDraft(example.current.text)
    }
    setFilled(true)
    setNoEvent(false)
  }

  function beginTurn(text: string) {
    const marker = example.current
    const onboardingExample = marker && marker.text === text ? marker.startAt : undefined
    const current = active
    return {
      onboardingExample,
      received: (ids: string[]) => {
        if (!current) return
        if (ids.length) current.onCreated(ids)
        else setNoEvent(true)
      }
    }
  }

  const tip = active && (
    <WorkspaceTip step={1} target="[data-guide-composer]" fallback="[data-assistant]"
      title={provider ? t('用一句话排日程') : t('从主会话安排日程')}
      description={!provider ? t('关联本机智能体，或用 API Key 配置模型，就能在右侧聊天框创建日程。')
        : sending ? t('正在等主会话回复，日程创建后会显示在左侧日历。')
          : noEvent ? t('本轮没有新增日程。请查看回复，调整后再发送，或继续浏览。')
            : filled ? t('确认草稿里的时间和内容，点击输入框右下角的发送按钮。')
              : t('告诉我做什么、什么时候做，我会把它排进左边的日历。')}
      action={provider ? sending ? t('查看甘特图') : filled ? t('继续编辑') : t('填入示例') : t('关联智能体')}
      detail={tool && !sending && !filled && <ConnectionTest key={tool} tool={tool} inTip />}
      onAction={!provider ? active.link : sending ? active.browse : fill}
      onDismiss={active.dismiss}>
      {(!provider || !sending) && <button className="mr-auto py-1.5 hover:underline" onClick={active.browse}>{t('直接看甘特图')}</button>}
      {!provider && <button className="py-1.5 hover:underline" onClick={onOpenModel}>{t('配置模型')}</button>}
    </WorkspaceTip>
  )
  return { tip, beginTurn }
}
