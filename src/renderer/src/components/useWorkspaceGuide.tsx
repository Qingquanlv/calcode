import { useEffect, useRef, useState } from 'react'
import { t } from '../../../shared/i18n'
import { findCreatedEvent } from '../../../shared/onboarding'
import type { AppSection, CalendarEventItem } from '../../../shared/types'
import { useCalendarStore } from '../stores/calendar-store'
import { useChatStore } from '../stores/chat-store'
import { useSettingsStore } from '../stores/settings-store'
import { AgentLinkDialog } from './AgentLinkDialog'
import { WorkspaceTip, type ChatGuide } from './WorkspaceTips'

type Stage = 'checking' | 'link' | 'chat' | 'gantt' | 'dashboard' | 'automation' | 'off'

interface GuideOptions {
  section: AppSection
  mainChatVisible: boolean
  blocked: boolean
  select: (section: AppSection) => void
  jumpToGantt: (event?: CalendarEventItem) => void
  newProject: () => void
  toast: (message: string, type: 'info' | 'error') => void
}

export function useWorkspaceGuide({ section, mainChatVisible, blocked, select, jumpToGantt, newProject, toast }: GuideOptions) {
  const [stage, setStage] = useState<Stage>('checking')
  const [event, setEvent] = useState<CalendarEventItem>()
  const replay = useRef(false)
  const claim = useRef<Promise<boolean> | undefined>(undefined)
  const revision = useRef(0)
  const { openSettings, closeSettings } = useSettingsStore.getState()
  const { setActiveTaskTabId, setAssistantOpen } = useChatStore.getState()
  const { navigateCalendar, setFocusTarget, setCalendarPullDecision } = useCalendarStore.getState()

  const showCalendar = (target?: CalendarEventItem) => {
    navigateCalendar(target?.startAt ?? Date.now(), 'day', undefined, { persist: false })
    if (target) setFocusTarget({ eventId: target.eventId, startAt: target.startAt, nonce: Date.now() })
    setActiveTaskTabId('main')
    setAssistantOpen(true)
    select('calendar')
  }

  const start = (manual: boolean) => {
    revision.current++
    replay.current = manual
    setEvent(undefined)
    closeSettings()
    if (useCalendarStore.getState().calendarPullDecision !== 'confirmed') setCalendarPullDecision('skipped')
    showCalendar()
    setStage('link')
  }
  const launch = useRef(start)
  launch.current = start
  useEffect(() => {
    if (!window.api.guideState) {
      setStage('off')
      return
    }
    let cancelled = false
    // React can mount effects twice. Both subscriptions must see the same single-use claim.
    claim.current ??= window.api.guideState('claim')
    void claim.current.then(fresh => {
      if (cancelled) return
      if (fresh) launch.current(false)
      else setStage('off')
    }).catch(() => {
      if (!cancelled) setStage('off')
    })
    return () => { cancelled = true }
  }, [])

  const finish = (completed = false) => {
    revision.current++
    setStage('off')
    void window.api.guideState(completed ? 'completed' : 'skipped')
      .catch(() => toast(t('引导进度保存失败，可从设置重新查看'), 'info'))
  }
  const dismiss = () => finish(false)
  const beginChat = () => {
    revision.current++
    setStage('chat')
    showCalendar()
  }
  const openLink = () => {
    revision.current++
    replay.current = true
    setStage('link')
  }
  const gantt = () => {
    revision.current++
    setStage('gantt')
    jumpToGantt(event)
  }
  const dashboard = () => {
    revision.current++
    setStage('dashboard')
    select('dashboard')
  }
  const calendar = () => {
    revision.current++
    setStage('chat')
    showCalendar(event)
  }
  const configure = () => {
    finish(true)
    void window.api.listProjects().then(projects => {
      if (projects.length) select('automation')
      else newProject()
    }).catch(() => select('automation'))
  }

  // Invalidate a pending calendar lookup even when the user returns to this page later.
  const ticket = revision.current
  const show = !blocked && stage !== 'off' && stage !== 'checking'
  const chat: ChatGuide | null = show && stage === 'chat' && section === 'calendar' && !event && mainChatVisible
    ? {
        link: openLink, dismiss, browse: gantt,
        onCreated: ids => {
          void window.api.getCalendarCache().then(cache => {
            if (revision.current !== ticket) return
            const item = findCreatedEvent(cache, ids)
            if (!item) {
              toast(t('请在日历里确认创建结果，避免重复发送'), 'info')
              return
            }
            setEvent(item)
            showCalendar(item)
          }).catch(() => {
            if (revision.current === ticket) toast(t('请在日历里确认创建结果，避免重复发送'), 'info')
          })
        }
      } : null

  const expected = stage === 'chat' ? 'calendar' : stage === 'gantt' ? 'tasks' : 'dashboard'
  const presented = stage !== 'checking' && stage !== 'off' && stage !== 'link'
  useEffect(() => {
    if (!presented || blocked) return
    if (section === expected && (stage !== 'chat' || event || mainChatVisible)) return
    if (section === 'tasks') setStage('gantt')
    else if (section === 'dashboard') setStage('dashboard')
    else if (section === 'calendar' && mainChatVisible) setStage('chat')
    else dismiss()
  }, [presented, blocked, section, expected, stage, event, mainChatVisible])

  useEffect(() => {
    revision.current++
  }, [section, blocked, mainChatVisible])

  const common = { onDismiss: dismiss }
  function content() {
    if (!show) return null
    if (stage === 'link') return (
      <AgentLinkDialog replay={replay.current} onSkip={dismiss} onContinue={beginChat}
        onOpenSettings={section => {
          setStage('chat')
          openSettings(section)
        }} />
    )
    if (section !== expected) return null
    const eventKey = event ? CSS.escape(event.eventId) : ''
    if (stage === 'chat' && event) return (
      <WorkspaceTip {...common} step={1} target={`[data-calendar-event="${eventKey}"]`} fallback='[data-nav-section="calendar"]'
        title={t('已排进日历')} description={t('这段时间已经留好了。去甘特图对照计划和实际进度。')}
        action={t('查看甘特图')} onAction={gantt} />
    )
    if (stage === 'gantt') return (
      <WorkspaceTip {...common} step={2} target={event ? `[data-guide-plan="${eventKey}"]` : '[data-guide-board]'}
        fallback='[data-nav-section="tasks"]' title={t('在甘特图看进度')}
        description={t('虚线表示日历计划。任务启动后，可以在同一行查看执行时段，以及智能体等你回复的时间。')}
        onBack={calendar} action={t('查看执行看板')} onAction={dashboard} />
    )
    if (stage === 'dashboard') return (
      <WorkspaceTip {...common} step={3} target=".dashboard-metrics-shell" fallback="[data-guide-dashboard]"
        title={t('哪些任务需要你跟进？')} description={t('在「效能」看板查看交付和等待情况。切换时间范围，看看哪些任务需要你做决定。')}
        onBack={gantt} action={t('下一步')} onAction={() => setStage('automation')} />
    )
    if (stage === 'automation') return (
      <WorkspaceTip {...common} step={4} target='[data-nav-section="automation"]' fallback="nav"
        title={t('想让任务自动开始？')} description={t('在「自动化」关联项目，配置定时任务或仓库触发规则。也可以在日历里选择项目和智能体，手动启动任务。')}
        onBack={dashboard} action={t('知道了')} onAction={() => finish(true)}>
        <button className="py-1.5 hover:underline" onClick={configure}>{t('去配置')}</button>
      </WorkspaceTip>
    )
    return null
  }

  return {
    chat, element: content(), restart: () => start(true),
    linking: stage === 'link' && !blocked,
    deferPull: stage !== 'off'
  }
}
