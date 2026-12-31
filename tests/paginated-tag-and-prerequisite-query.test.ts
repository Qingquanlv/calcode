// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLDivElement, HTMLInputElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { registerCalendarAndProjectsIpc } from '../src/main/ipc/calendar-and-projects'
import type { BoardOrchestrator } from '../src/main/services/board-orchestrator'
import { SettingsStore } from '../src/main/services/settings-store'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import type {
  CalendarEventItem,
  ProjectRecord,
  QueryPrerequisiteCandidatesInput,
  QueryPrerequisiteCandidatesResult,
  QueryTagsInput,
  QueryTagsResult,
  TagRecord
} from '../src/shared/types'

declare const window: Window
const { document } = window

const BASE_TS = new Date(2026, 11, 31, 9, 0, 0).getTime()

function makeEvent(eventId: string, title: string, offsetHours: number, projectName = 'calcode'): CalendarEventItem {
  const startAt = BASE_TS + offsetHours * 3600_000
  return {
    eventId,
    baseEventId: eventId,
    occurrenceAt: startAt,
    isRecurring: false,
    title,
    startAt,
    endAt: startAt + 3600_000,
    calendarName: 'Work',
    calendarType: 'local',
    isReadOnly: false,
    allDay: false,
    projectName,
    notes: ''
  }
}

describe('Backend paginated queryTags & queryPrerequisiteCandidates (max 20 per page)', () => {
  it('paginates and searches tags directly in SQLite, capping every page to 20 items', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const projA = cache.upsertProjectByPath('/workspace/alpha', 'alpha')
      const projB = cache.upsertProjectByPath('/workspace/beta', 'beta')

      // Insert 45 tags across both projects + a wildcard-containing tag
      for (let i = 0; i < 25; i++) {
        cache.upsertTag({
          name: `alpha-tag-${String(i).padStart(2, '0')}`,
          projectId: projA.id,
          projectName: projA.name
        })
      }
      for (let i = 0; i < 19; i++) {
        cache.upsertTag({
          name: `beta-tag-${String(i).padStart(2, '0')}`,
          projectId: projB.id,
          projectName: projB.name
        })
      }
      cache.upsertTag({
        name: 'rate_100%_special',
        projectId: projA.id,
        projectName: projA.name
      })

      // Even if a caller asks for limit=100, backend strictly caps at 20
      const page1 = cache.queryTags({ projectId: projA.id, limit: 100, offset: 0 })
      expect(page1.items).toHaveLength(20)
      expect(page1.total).toBe(45)
      expect(page1.hasMore).toBe(true)
      expect(page1.nextOffset).toBe(20)
      // Current project (projA) tags are prioritized first
      expect(page1.items.every((tag) => tag.projectId === projA.id)).toBe(true)

      const page2 = cache.queryTags({ projectId: projA.id, limit: 20, offset: page1.nextOffset })
      expect(page2.items).toHaveLength(20)
      expect(page2.hasMore).toBe(true)
      expect(page2.nextOffset).toBe(40)

      const page3 = cache.queryTags({ projectId: projA.id, limit: 20, offset: page2.nextOffset })
      expect(page3.items).toHaveLength(5)
      expect(page3.hasMore).toBe(false)
      expect(page3.nextOffset).toBe(45)

      const allIds = new Set([...page1.items, ...page2.items, ...page3.items].map((t) => t.id))
      expect(allIds.size).toBe(45)

      // Search filters in SQLite and escapes LIKE wildcards (% and _)
      const wildcardSearch = cache.queryTags({ query: '100%', projectId: projA.id, limit: 20, offset: 0 })
      expect(wildcardSearch.items.map((t) => t.name)).toEqual(['rate_100%_special'])
      expect(wildcardSearch.total).toBe(1)

      const exactSearch = cache.queryTags({ query: 'ALPHA-TAG-05', projectId: projA.id, limit: 20, offset: 0 })
      expect(exactSearch.items.map((t) => t.name)).toEqual(['alpha-tag-05'])
      expect(exactSearch.exactMatch?.name).toBe('alpha-tag-05')

      // Exact match works even when >20 tags share the same leading token
      const target = cache.upsertTag({ name: 'sprint  review', projectId: projA.id, projectName: projA.name })
      for (let i = 0; i < 25; i++) {
        cache.upsertTag({ name: `sprint item ${i}`, projectId: projA.id, projectName: projA.name })
      }
      const multiTokenExact = cache.queryTags({ query: 'sprint review', projectId: projA.id, limit: 20, offset: 0 })
      expect(multiTokenExact.exactMatch?.id).toBe(target.id)
    } finally {
      cache.close()
    }
  })

  it('paginates and searches prerequisite candidates in main process, capping at 20 and excluding cycles', () => {
    const cache = new AppCacheDb(':memory:')
    try {
      const proj = cache.upsertProjectByPath('/workspace/calcode', 'calcode')
      const tag = cache.upsertTag({ name: 'release', projectId: proj.id, projectName: proj.name })

      const events: CalendarEventItem[] = [
        makeEvent('ev-self', 'Current Target Task', 50),
        makeEvent('ev-child', 'Child Depending On Self', 51),
        makeEvent('ev-grandchild', 'Grandchild Depending On Child', 52),
        makeEvent('ev-already-picked', 'Already Selected Prereq', 49)
      ]
      for (let i = 0; i < 42; i++) {
        events.push(
          makeEvent(
            `ev-cand-${String(i).padStart(2, '0')}`,
            i === 7 ? 'Special Auth Migration' : `Candidate Task ${String(i).padStart(2, '0')}`,
            i
          )
        )
      }
      cache.saveLocalCalendarCache({
        events,
        calendars: [{ name: 'Work', type: 'local', allowsModifications: true }],
        defaultCalendarName: 'Work',
        pendingOps: [],
        updatedAt: BASE_TS
      })

      // Build cycle chain: ev-grandchild -> ev-child -> ev-self
      cache.upsertCalendarAutomation('ev-child', {
        projectId: proj.id,
        projectName: proj.name,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false,
        dependsOnEventIds: ['ev-self']
      })
      cache.upsertCalendarAutomation('ev-grandchild', {
        projectId: proj.id,
        projectName: proj.name,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false,
        dependsOnEventIds: ['ev-child']
      })
      // Put ev-cand-02 in the same tag so it ranks first
      cache.upsertCalendarAutomation('ev-cand-02', {
        projectId: proj.id,
        projectName: proj.name,
        tagId: tag.id,
        tagName: tag.name,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false
      })

      // Register IPC handlers and test through IPC boundary
      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      registerCalendarAndProjectsIpc({
        deps: {
          systemLanguage: 'zh-CN',
          isTrustedSender: () => true,
          orchestrator: {} as BoardOrchestrator,
          helperPath: '',
          cache,
          settingsStore: new SettingsStore(cache),
          taskChatService: {} as never,
          sessionChatService: {} as never,
          calendarSessionScheduler: {} as never,
          quotaService: {} as never,
          analyticsService: {} as never,
          githubAutomationService: {} as never,
          pickProjectFolder: async () => null
        },
        handle: (name, fn) => {
          handlers.set(name, fn as (...args: unknown[]) => unknown)
        }
      })

      const queryPrereqs = handlers.get('queryPrerequisiteCandidates') as (
        input: QueryPrerequisiteCandidatesInput
      ) => QueryPrerequisiteCandidatesResult

      const p1 = queryPrereqs({
        currentEventId: 'ev-self',
        selectedDepIds: ['ev-already-picked'],
        selectedTagId: tag.id,
        selectedProjectId: proj.id,
        limit: 99,
        offset: 0
      })
      expect(p1.items).toHaveLength(20)
      expect(p1.total).toBe(42)
      expect(p1.hasMore).toBe(true)
      expect(p1.nextOffset).toBe(20)
      // Same-tag candidate ranks #1
      expect(p1.items[0].eventId).toBe('ev-cand-02')

      const p2 = queryPrereqs({
        currentEventId: 'ev-self',
        selectedDepIds: ['ev-already-picked'],
        selectedTagId: tag.id,
        selectedProjectId: proj.id,
        limit: 20,
        offset: p1.nextOffset
      })
      const p3 = queryPrereqs({
        currentEventId: 'ev-self',
        selectedDepIds: ['ev-already-picked'],
        selectedTagId: tag.id,
        selectedProjectId: proj.id,
        limit: 20,
        offset: p2.nextOffset
      })
      expect(p2.items).toHaveLength(20)
      expect(p3.items).toHaveLength(2)
      expect(p3.hasMore).toBe(false)

      const allReturnedIds = new Set([...p1.items, ...p2.items, ...p3.items].map((item) => item.eventId))
      expect(allReturnedIds.size).toBe(42)
      // Self, already-selected, and cycle-creating descendants must never appear
      expect(allReturnedIds.has('ev-self')).toBe(false)
      expect(allReturnedIds.has('ev-child')).toBe(false)
      expect(allReturnedIds.has('ev-grandchild')).toBe(false)
      expect(allReturnedIds.has('ev-already-picked')).toBe(false)

      // Search filters by title
      const searched = queryPrereqs({
        currentEventId: 'ev-self',
        query: 'auth migration',
        limit: 20,
        offset: 0
      })
      expect(searched.items.map((item) => item.eventId)).toEqual(['ev-cand-07'])
      expect(searched.total).toBe(1)
      expect(searched.hasMore).toBe(false)
    } finally {
      cache.close()
    }
  })
})

describe('CalendarEventModal paginated backend Tag & Prerequisite pickers', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    setLanguagePreference('zh-CN')
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    initializeLanguage('system', 'zh-CN')
    vi.unstubAllGlobals()
  })

  it('loads 20 items per page from backend queryTags and queryPrerequisiteCandidates with explicit prev/next pagination and search', async () => {
    const allTags: TagRecord[] = Array.from({ length: 30 }, (_, i) => ({
      id: `tag-${i}`,
      name: i === 25 ? 'Target Special Tag' : `Tag ${String(i).padStart(2, '0')}`,
      projectId: 'proj-1',
      projectName: 'calcode',
      createdAt: BASE_TS - i * 1000,
      updatedAt: BASE_TS - i * 1000
    }))
    const allPrereqs = Array.from({ length: 28 }, (_, i) => ({
      eventId: `dep-${i}`,
      title: i === 24 ? 'Target Special Prereq' : `Prereq Task ${String(i).padStart(2, '0')}`,
      startAt: BASE_TS - i * 3600_000,
      tagId: null,
      projectId: 'proj-1',
      projectName: 'calcode',
      completed: i % 2 === 0
    }))

    const queryTags = vi.fn(async (input?: QueryTagsInput): Promise<QueryTagsResult> => {
      const q = (input?.query ?? '').trim().toLowerCase()
      const filtered = q ? allTags.filter((t) => t.name.toLowerCase().includes(q)) : allTags
      const limit = Math.min(20, input?.limit ?? 20)
      const offset = input?.offset ?? 0
      const items = filtered.slice(offset, offset + limit)
      return {
        items,
        total: filtered.length,
        hasMore: offset + items.length < filtered.length,
        nextOffset: offset + items.length,
        exactMatch: q ? filtered.find((t) => t.name.toLowerCase() === q) ?? null : null
      }
    })

    const queryPrerequisiteCandidates = vi.fn(
      async (input: QueryPrerequisiteCandidatesInput): Promise<QueryPrerequisiteCandidatesResult> => {
        const q = (input.query ?? '').trim().toLowerCase()
        const excluded = new Set(input.selectedDepIds ?? [])
        const filtered = allPrereqs.filter(
          (item) => !excluded.has(item.eventId) && (!q || item.title.toLowerCase().includes(q))
        )
        const limit = Math.min(20, input.limit ?? 20)
        const offset = input.offset ?? 0
        const items = filtered.slice(offset, offset + limit)
        return {
          items,
          total: filtered.length,
          hasMore: offset + items.length < filtered.length,
          nextOffset: offset + items.length
        }
      }
    )

    vi.stubGlobal('api', {
      queryTags,
      queryPrerequisiteCandidates,
      listProjectGitBranches: vi.fn(async () => ({ isGitRepo: true, defaultBranch: 'main', branches: ['main'] })),
      listRemoteWorkers: vi.fn(async () => []),
      listExecutionSkills: vi.fn(async () => [])
    })

    const project: ProjectRecord = {
      id: 'proj-1',
      name: 'calcode',
      rootPath: '/workspace/calcode',
      isGitRepo: true,
      createdAt: 1,
      updatedAt: 1
    }
    const { CalendarEventModal } = await vi.importActual<{
      CalendarEventModal: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarEventModal')

    await act(async () => {
      root.render(
        createElement(CalendarEventModal, {
          isOpen: true,
          mode: 'create',
          initialStartAt: BASE_TS,
          initialEndAt: BASE_TS + 3600_000,
          calendars: [{ name: 'Work', type: 'local', allowsModifications: true, isDefault: true }],
          projects: [project],
          tags: [],
          allEvents: [],
          automationsByEventId: {},
          agentLaunchOptions: [{ tool: 'codex', label: 'Codex', detected: true, models: [] }],
          onClose: vi.fn(),
          onCreate: vi.fn(),
          onUpdate: vi.fn(),
          onDelete: vi.fn()
        })
      )
    })

    // 1. Open Tag combobox -> fetches page 1 (20 items), fixed bottom bar shows 1 / 2 and prev/next buttons
    const tagTrigger = host.querySelector('[data-tag-combobox-trigger]') as HTMLButtonElement
    await act(async () => {
      tagTrigger.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(queryTags).toHaveBeenCalledWith(expect.objectContaining({ limit: 20, offset: 0 }))
    // 1 "无标签" option + 20 tag options on page 1
    expect(host.querySelectorAll('[data-tag-combobox-menu] [data-tag-option]').length).toBe(21)
    expect(host.querySelector('[data-pagination-bar="tag"]')?.textContent).toContain('共 30 条')
    expect(host.querySelector('[data-pagination-status="tag"]')?.textContent).toBe('1 / 2')
    const prevTagsBtn = host.querySelector('[data-pagination-prev="tag"]') as HTMLButtonElement
    const nextTagsBtn = host.querySelector('[data-pagination-next="tag"]') as HTMLButtonElement
    expect(prevTagsBtn.disabled).toBe(true)
    expect(nextTagsBtn.disabled).toBe(false)

    // Turn to page 2 -> fetches offset 20 (10 items)
    await act(async () => {
      nextTagsBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(queryTags).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 20, offset: 20 }))
    expect(host.querySelectorAll('[data-tag-combobox-menu] [data-tag-option]').length).toBe(10)
    expect(host.querySelector('[data-pagination-status="tag"]')?.textContent).toBe('2 / 2')
    expect((host.querySelector('[data-pagination-prev="tag"]') as HTMLButtonElement).disabled).toBe(false)
    expect((host.querySelector('[data-pagination-next="tag"]') as HTMLButtonElement).disabled).toBe(true)

    // Turn back to page 1
    await act(async () => {
      ;(host.querySelector('[data-pagination-prev="tag"]') as HTMLButtonElement).click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(queryTags).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 20, offset: 0 }))
    expect(host.querySelector('[data-pagination-status="tag"]')?.textContent).toBe('1 / 2')

    // Search tag -> backend query filters to Target Special Tag (resets to 1 / 1)
    const tagSearchInput = host.querySelector('[data-tag-combobox-menu] input') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(
        tagSearchInput,
        'Special Tag'
      )
      tagSearchInput.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 160))
    })
    expect(queryTags).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: 'Special Tag', limit: 20, offset: 0 })
    )
    expect(host.querySelector('[data-tag-option="tag-25"]')).not.toBeNull()
    expect(host.querySelector('[data-pagination-status="tag"]')?.textContent).toBe('1 / 1')

    // 2. Open Prerequisite combobox -> fetches page 1 (20 items), next page fetches page 2 (8 items), search & select
    const prereqTrigger = host.querySelector('[data-prerequisite-combobox-trigger]') as HTMLButtonElement
    await act(async () => {
      prereqTrigger.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    expect(queryPrerequisiteCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 20, offset: 0 })
    )
    expect(host.querySelectorAll('[data-prerequisite-option]').length).toBe(20)
    expect(host.querySelector('[data-pagination-bar="prerequisite"]')?.textContent).toContain('共 28 条')
    expect(host.querySelector('[data-pagination-status="prerequisite"]')?.textContent).toBe('1 / 2')

    const nextPrereqsBtn = host.querySelector('[data-pagination-next="prerequisite"]') as HTMLButtonElement
    expect(nextPrereqsBtn.disabled).toBe(false)
    await act(async () => {
      nextPrereqsBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(queryPrerequisiteCandidates).toHaveBeenLastCalledWith(
      expect.objectContaining({ limit: 20, offset: 20 })
    )
    expect(host.querySelectorAll('[data-prerequisite-option]').length).toBe(8)
    expect(host.querySelector('[data-pagination-status="prerequisite"]')?.textContent).toBe('2 / 2')

    // Search prerequisite -> resets to page 1 and filters to dep-24 -> click to attach chip with title
    const prereqSearchInput = host.querySelector('[data-prerequisite-search]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(
        prereqSearchInput,
        'Special Prereq'
      )
      prereqSearchInput.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 160))
    })
    const dep24Btn = host.querySelector('[data-prerequisite-option="dep-24"]') as HTMLButtonElement
    expect(dep24Btn).not.toBeNull()
    await act(async () => {
      dep24Btn.click()
    })
    const chip = host.querySelector('[data-prerequisite-chip="dep-24"]')
    expect(chip).not.toBeNull()
    expect(chip?.textContent).toContain('Target Special Prereq')
  })

  it('opens delete confirmation and refreshes TagManagerDialog when deleting a tag beyond page 1', async () => {
    const { CalendarEventModal } = await vi.importActual<{
      CalendarEventModal: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/CalendarEventModal')

    const project: ProjectRecord = {
      id: 'proj-1',
      name: 'calcode',
      rootPath: '/workspace/calcode',
      isGitRepo: true,
      createdAt: BASE_TS,
      updatedAt: BASE_TS
    }

    let remoteTags: TagRecord[] = Array.from({ length: 26 }, (_, i) => ({
      id: `tag-${i + 1}`,
      name: i === 24 ? 'Beyond Page One Tag' : `Tag ${String(i + 1).padStart(2, '0')}`,
      projectId: project.id,
      projectName: project.name,
      createdAt: BASE_TS + i,
      updatedAt: BASE_TS + i
    }))

    const queryTags = vi.fn(async (input?: QueryTagsInput): Promise<QueryTagsResult> => {
      const limit = Math.min(20, input?.limit ?? 20)
      const offset = input?.offset ?? 0
      const needle = (input?.query ?? '').trim().toLowerCase()
      const filtered = needle
        ? remoteTags.filter((t) => t.name.toLowerCase().includes(needle))
        : remoteTags
      const items = filtered.slice(offset, offset + limit)
      return {
        items,
        total: filtered.length,
        hasMore: offset + items.length < filtered.length,
        nextOffset: offset + items.length,
        exactMatch: filtered.find((t) => t.name.toLowerCase() === needle) ?? null
      }
    })
    const onDeleteTag = vi.fn(async ({ tagId }: { tagId: string; deleteTasks: boolean }) => {
      remoteTags = remoteTags.filter((t) => t.id !== tagId)
      return { ok: true, deletedTagId: tagId, deletedEventIds: [], unlinkedEventIds: [] }
    })

    ;(window as unknown as { api: Record<string, unknown> }).api = {
      queryTags,
      listProjectGitBranches: vi.fn(async () => ({
        isGitRepo: true,
        defaultBranch: 'main',
        branches: ['main']
      })),
      listExecutionSkills: vi.fn(async () => []),
      listRemoteWorkers: vi.fn(async () => [])
    }

    await act(async () => {
      root.render(
        createElement(CalendarEventModal, {
          isOpen: true,
          mode: 'create',
          initialStartAt: BASE_TS,
          initialEndAt: BASE_TS + 3600_000,
          calendars: [{ name: 'Work', type: 'local', allowsModifications: true, isDefault: true }],
          projects: [project],
          // Parent only preloads first 20 tags, so tag-25 is NOT in the `tags` prop
          tags: remoteTags.slice(0, 20),
          allEvents: [],
          automationsByEventId: {},
          agentLaunchOptions: [{ tool: 'codex', label: 'Codex', detected: true, models: [] }],
          onDeleteTag,
          onClose: vi.fn(),
          onCreate: vi.fn(),
          onUpdate: vi.fn(),
          onDelete: vi.fn()
        })
      )
    })

    // Open TagManagerDialog via "标签管理" button
    const manageBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('标签管理')
    ) as HTMLButtonElement
    await act(async () => {
      manageBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    // Search for tag-25 (outside the initial 20 tags prop)
    const searchInput = host.querySelector('[aria-label="搜索标签"]') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(
        searchInput,
        'Beyond Page One'
      )
      searchInput.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 160))
    })

    const row = host.querySelector('[data-tag-manager-row="tag-25"]')
    expect(row).not.toBeNull()
    const deleteRowBtn = row!.querySelector('[aria-label="删除标签"]') as HTMLButtonElement
    await act(async () => {
      deleteRowBtn.click()
    })

    // TagDeleteConfirmDialog MUST open even though tag-25 was not in the 20-item `tags` prop
    const confirmDialog = host.querySelector('[role="dialog"][aria-label="删除标签"]')
    expect(confirmDialog).not.toBeNull()
    expect(confirmDialog?.textContent).toContain('Beyond Page One Tag')

    // Confirm deletion -> TagManagerDialog immediately refreshes and removes tag-25
    const confirmDeleteBtn = Array.from(confirmDialog!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认删除')
    ) as HTMLButtonElement
    await act(async () => {
      confirmDeleteBtn.click()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 160))
    })

    expect(onDeleteTag).toHaveBeenCalledWith({ tagId: 'tag-25', deleteTasks: false })
    expect(host.querySelector('[data-tag-manager-row="tag-25"]')).toBeNull()
  })
})
