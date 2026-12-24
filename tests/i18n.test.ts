import { buildCalendarSession } from '../src/main/services/agent-launcher-service'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { STATUS_META } from '../src/renderer/src/utils/ui-tokens'
import { displayTriggerRule } from '../src/shared/github'
import {
  getLanguagePreference, getLocale, initializeLanguage, setLanguagePreference, subscribeLanguage, t
} from '../src/shared/i18n'
import common from '../src/shared/locales/en/common'
import planning from '../src/shared/locales/en/planning'
import work from '../src/shared/locales/en/work'
import assistant from '../src/shared/locales/en/assistant'
import sessions from '../src/shared/locales/en/sessions'

afterEach(() => initializeLanguage('system', 'zh-CN'))

describe('language preferences', () => {
  it('uses the system on first launch and recovers from invalid saved preferences', () => {
    initializeLanguage(null, 'zh-Hant-TW')
    expect(getLocale()).toBe('zh-CN')
    initializeLanguage('unknown', 'fr-FR')
    expect(getLocale()).toBe('en')
    initializeLanguage('zh-CN', 'en-US')
    expect(getLocale()).toBe('zh-CN')
    setLanguagePreference('system')
    expect(getLocale()).toBe('en')
  })

  it('notifies when the preference changes even if the resolved locale is unchanged', () => {
    const changed = vi.fn()
    const unsubscribe = subscribeLanguage(changed)
    setLanguagePreference('zh-CN')
    setLanguagePreference('zh-CN')
    expect(getLanguagePreference()).toBe('zh-CN')
    unsubscribe()
    setLanguagePreference('system')
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('switches navigation and status labels in place without interpreting user text', async () => {
    const { AppSidebar } = await vi.importActual<{ AppSidebar: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/AppSidebar'
    )
    const render = (collapsed = false) => renderToStaticMarkup(createElement(AppSidebar, {
      activeSection: 'calendar', collapsed, needsHumanCount: 12, automationActionCount: 2,
      onSelectSection: vi.fn(), onToggleCollapse: vi.fn(), onOpenSettings: vi.fn()
    }))
    const zh = render()
    expect(zh).toContain('主导航')
    expect(render(true)).toContain('aria-description="共 12 条"')
    setLanguagePreference('en')
    expect(render()).toContain('Main navigation')
    expect(render(true)).toContain('aria-description="Total 2"')
    expect(STATUS_META.completed.label).toBe('Completed')
    const title = '已完成 $& {1} {0}'
    expect(t('已定位至 {0} · {1}', title, 'Demo')).toBe('Jumped to ' + title + ' · Demo')
    setLanguagePreference('zh-CN')
    expect(render()).toBe(zh)
    expect(STATUS_META.completed.label).toBe('已完成')
  })

  it('translates cached board warnings without a new scan', async () => {
    const { TopToolbar } = await vi.importActual<{ TopToolbar: ComponentType<Record<string, unknown>> }>(
      '../src/renderer/src/components/TopToolbar'
    )
    const props = {
      toolFilter: [], statusFilter: [], toolCounts: { codex: 3 }, statusCounts: {},
      warnings: [{ tool: 'opencode', reason: 'missing' }]
    }
    const render = () => renderToStaticMarkup(createElement(TopToolbar, props))
    expect(render()).toContain('未找到 OpenCode 的本地会话数据')
    expect(render()).toContain('aria-description="共 3 条"')
    setLanguagePreference('en')
    expect(render()).toContain('No local OpenCode session data found.')
    expect(render()).toContain('aria-description="Total 3"')
    expect(render()).toContain('Only No linked tool')
  })

  it('localizes scheduled agent instructions while preserving names and notes', () => {
    const input = { eventId: 'event', title: '用户标题 {0}', projectName: '项目', notes: '保留 $&', startAt: 1, endAt: 60001 }
    const options = { tool: 'opencode', worktreeBranch: 'feature/example', baseBranch: 'main' } as const
    const original = buildCalendarSession(input, options)
    setLanguagePreference('en')
    const english = buildCalendarSession(input, options)
    expect(english.title).toBe(original.title)
    expect(english.prompt).toContain('Task title: 用户标题 {0}')
    expect(english.prompt).toContain('Project: 项目')
    expect(english.prompt).toContain('Notes and requirements:\n保留 $&')
    expect(english.prompt).toContain('new worktree based on main')
  })

  it('keeps English keys unique and preserves each interpolation slot', () => {
    const seen = new Set<string>()
    const slots = (text: string) => (text.match(/\{\d+\}/g) ?? []).sort()
    setLanguagePreference('en')
    for (const dictionary of [common, planning, work, assistant, sessions]) {
      for (const [key, value] of Object.entries(dictionary)) {
        expect(seen.has(key), key).toBe(false)
        seen.add(key)
        expect(value.trim(), key).not.toBe('')
        expect(slots(value), key).toEqual(slots(key))
        expect(t(key as Parameters<typeof t>[0]), key).toBe(value)
      }
    }
  })

  it('never turns a placeholder into a calendar destination or translates real names', () => {
    const db = new AppCacheDb(':memory:')
    try {
      const input = { title: '设置', startAt: 123, endAt: 123456 }
      const first = db.createLocalCalendarEvent(input)
      expect(first.calendarName).toBe('')
      expect(db.listAllTasks()).toHaveLength(0)
      db.upsertCalendarAutomation(first.eventId, {
        projectId: null, agentTool: 'codex', autoCreateSession: false, createWorktree: false
      })
      expect(db.listAllTasks().map(task => task.projectName)).toEqual([''])
      setLanguagePreference('en')
      db.createLocalCalendarEvent({ ...input, calendarName: '默认日历' })
      const pending = db.getLocalCalendarCache().pendingOps
      expect(pending.map(op => op.kind === 'create' && op.input.calendarName))
        .toEqual([undefined, '默认日历'])
      expect(db.getEffectiveCalendarEvents().map(item => item.title)).toEqual(['设置', '设置'])
    } finally {
      db.close()
    }
  })

  it('translates built-in rule previews without changing dispatch instructions or custom rules', () => {
    const db = new AppCacheDb(':memory:')
    try {
      const { rules } = db.getGithubAutomationConfig()
      setLanguagePreference('en')
      expect(displayTriggerRule(rules[0]).instruction).not.toBe(rules[0].instruction)
      const custom = { ...rules[0], name: '删除', instruction: '日历' }
      expect(displayTriggerRule(custom)).toEqual(custom)
      db.saveGithubAutomationConfig({ dispatchPaused: true })
      expect(db.getGithubAutomationConfig().rules).toEqual(rules)
    } finally {
      db.close()
    }
  })
})
