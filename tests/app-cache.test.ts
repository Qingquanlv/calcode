import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { mapRawEventToCalendarItem } from '../src/shared/calendar-events'
import type { CachedSummary, CalendarTask } from '../src/shared/types'

describe('AppCacheDb', () => {
  const tempDirs: string[] = []
  const openDbs: AppCacheDb[] = []

  function createDb(): AppCacheDb {
    const dir = mkdtempSync(join(tmpdir(), 'app-cache-test-'))
    tempDirs.push(dir)
    const db = new AppCacheDb(join(dir, 'app-cache.sqlite'))
    openDbs.push(db)
    return db
  }

  function trigger(externalId: string, threadId: string, eventAt = 1) {
    return {
      bindingId: 'binding', repo: threadId.split(/[:#]/)[0], externalId, threadId, eventAt,
      kind: 'comment' as const, senderLogin: 'alice', senderType: 'human' as const,
      addressed: true, title: 'Review', body: '', url: '', labels: [], status: 'observing' as const
    }
  }

  afterEach(() => {
    while (openDbs.length > 0) {
      openDbs.pop()?.close()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  })

  it('persists tasks, merges plannedBlocks without duplicating eventId, and retains historical tasks', () => {
    const db = createDb()

    const week1Task: CalendarTask = {
      taskKey: 'pay::refund',
      projectName: 'Pay',
      taskTitle: 'Refund',
      updatedAt: 1000,
      plannedBlocks: [
        {
          eventId: 'evt-1',
          calendarName: 'Work',
          startAt: 1000,
          endAt: 2000
        }
      ]
    }
    const week1OnlyTask: CalendarTask = {
      taskKey: 'auth::oauth',
      projectName: 'Auth',
      taskTitle: 'OAuth',
      updatedAt: 1500,
      plannedBlocks: [
        {
          eventId: 'evt-2',
          calendarName: 'Work',
          startAt: 1200,
          endAt: 1800
        }
      ]
    }

    db.upsertCalendarTasks([week1Task, week1OnlyTask])

    // Subsequent week refresh updates evt-1, adds evt-3 to pay::refund, and omits auth::oauth
    const week2Refresh: CalendarTask = {
      taskKey: 'pay::refund',
      projectName: 'Pay',
      taskTitle: 'Refund',
      updatedAt: 5000,
      plannedBlocks: [
        {
          eventId: 'evt-1',
          calendarName: 'Work',
          startAt: 1000,
          endAt: 2500
        },
        {
          eventId: 'evt-3',
          calendarName: 'Work',
          startAt: 5000,
          endAt: 6000
        }
      ]
    }

    db.upsertCalendarTasks([week2Refresh])

    const allTasks = db.listAllTasks()
    expect(allTasks).toHaveLength(2)

    const payTask = allTasks.find((t) => t.taskKey === 'pay::refund')
    expect(payTask).toBeDefined()
    expect(payTask?.updatedAt).toBe(5000)
    expect(payTask?.plannedBlocks).toEqual([
      { eventId: 'evt-1', calendarName: 'Work', startAt: 1000, endAt: 2500 },
      { eventId: 'evt-3', calendarName: 'Work', startAt: 5000, endAt: 6000 }
    ])

    const authTask = allTasks.find((t) => t.taskKey === 'auth::oauth')
    expect(authTask).toEqual(week1OnlyTask)

    // Window query returns only tasks overlapping the window or updated in window
    const week1Window = db.listTasksInWindow(900, 3000)
    expect(week1Window.map((t) => t.taskKey).sort()).toEqual(['auth::oauth', 'pay::refund'])

    const week2Window = db.listTasksInWindow(4500, 7000)
    expect(week2Window).toEqual([payTask])
  })

  it('retains updated tasks without blocks and point events on the window boundary', () => {
    const db = createDb()
    const empty = { taskKey: 'p::a', projectName: 'P', taskTitle: 'A', updatedAt: 20, plannedBlocks: [] }
    const point = {
      ...empty, taskKey: 'p::b', taskTitle: 'B', updatedAt: 5,
      plannedBlocks: ['a', 'b'].map(eventId => ({ eventId, calendarName: 'Work', startAt: 20, endAt: 20 }))
    }
    db.upsertCalendarTasks([{ ...point, plannedBlocks: [...point.plannedBlocks].reverse() }, empty])
    expect(db.listTasksInWindow(10, 20)).toEqual([empty, point])
    expect(db.listTasksInWindow(21, 30)).toEqual([])
  })

  it('preserves legacy calendar chat data and upgrades older main chat records in place', () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-upgrade-'))
    tempDirs.push(dir)
    const path = join(dir, 'app-cache.sqlite')
    const old = new DatabaseSync(path)
    old.exec(`
      CREATE TABLE calendar_chat_messages (id TEXT PRIMARY KEY, content TEXT, created_at INTEGER);
      INSERT INTO calendar_chat_messages VALUES ('legacy', 'old message', 1);
      CREATE TABLE task_chat_messages (
        id TEXT PRIMARY KEY, role TEXT, content TEXT, provider TEXT, account_id TEXT, model TEXT,
        attached_rows_json TEXT, referenced_rows_json TEXT, created_at INTEGER
      );
      INSERT INTO task_chat_messages (id, role, content, created_at) VALUES ('main', 'assistant', 'reply', 2);
    `)
    old.close()
    const upgraded = new AppCacheDb(path)
    openDbs.push(upgraded)
    expect(upgraded.getTaskChatMessage('main')).toMatchObject({ content: 'reply', undone: false })
    upgraded.clearTaskChatMessages()
    const reader = new DatabaseSync(path, { readOnly: true })
    try {
      expect(reader.prepare('SELECT content FROM calendar_chat_messages').get()?.content).toBe('old message')
    } finally {
      reader.close()
    }
  })

  it('rolls back the draft and board deletion if removing its automation fails', () => {
    const db = createDb()
    const draft = db.createLocalCalendarEvent({ projectName: 'P', title: 'Task', startAt: 1, endAt: 2 })
    vi.spyOn(db, 'deleteCalendarAutomation').mockImplementationOnce(() => { throw new Error('failed') })
    expect(() => db.deleteLocalCalendarEvent({ eventId: draft.eventId })).toThrow('failed')
    expect(db.getEffectiveCalendarEvents()).toMatchObject([{ eventId: draft.eventId }])
    expect(db.listAllTasks()).toMatchObject([{ taskTitle: 'Task', projectName: 'P', plannedBlocks: [{ eventId: draft.eventId }] }])
  })

  it('leaves the pending queue unchanged when a stale calendar edit or delete fails', () => {
    const db = createDb()
    const input = { eventId: 'gone', projectName: 'Test', title: 'Renamed', startAt: 1, endAt: 2 }
    expect(db.updateLocalCalendarEvent(input)).toBeNull()
    expect(db.deleteLocalCalendarEvent({ eventId: input.eventId })).toBe(false)
    expect(db.getLocalCalendarCache()).toMatchObject({ pendingOps: [] })
    db.mergeCalendarEventsCache(0, 10, [
      mapRawEventToCalendarItem({ ...input, calendarName: 'Work', calendarType: 'local' })
    ])
    db.deleteLocalCalendarEvent({ eventId: input.eventId })
    expect(db.updateLocalCalendarEvent(input)).toBeNull()
    expect(db.getLocalCalendarCache().pendingOps).toMatchObject([{ kind: 'delete', eventId: 'gone' }])
  })

  it('keeps a custom project name on reopen and deduplicates task project suggestions', () => {
    const db = createDb()
    const initial = db.upsertProjectByPath(tempDirs[0], 'Example')
    const reopened = db.upsertProjectByPath(initial.rootPath)
    expect(reopened).toMatchObject({ id: initial.id, name: initial.name, createdAt: initial.createdAt })
    expect(db.listProjects()).toEqual([db.getProjectById(initial.id)])
    db.createLocalCalendarEvent({ projectName: 'Example', title: 'Task', startAt: 1, endAt: 2 })
    expect(db.listKnownProjectNames()).toEqual(['Example'])
  })

  it('distinguishes unchanged chat state from explicit null and zero values', () => {
    const db = createDb()
    const { sessionId } = db.createChatSession({ dayBucket: '2026-12-19', frozenMemorySnapshot: null })
    db.updateChatSessionState(sessionId, {
      compactionSummary: 'Summary', memoryFlushedAt: 12, incrementCompactionCount: true, lastPromptTokens: 9
    })
    db.updateChatSessionState(sessionId, { compactedThroughSeq: 3, incrementCompactionCount: true })
    expect(db.getActiveChatSession()).toMatchObject({
      compactionSummary: 'Summary', memoryFlushedAt: 12, compactionCount: 2, lastPromptTokens: 9
    })
    db.updateChatSessionState(sessionId, { compactionSummary: null, memoryFlushedAt: null, lastPromptTokens: 0 })
    expect(db.getActiveChatSession()).toMatchObject({
      compactionSummary: null, memoryFlushedAt: null, lastPromptTokens: 0, compactionCount: 2, compactedThroughSeq: 3
    })
  })

  it('upgrades historical GitHub events without discarding case variants or replaying their receipts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'github-upgrade-'))
    tempDirs.push(dir)
    const path = join(dir, 'app-cache.sqlite')
    const old = new DatabaseSync(path)
    old.exec(`
      CREATE TABLE github_trigger_events (
        id TEXT PRIMARY KEY, binding_id TEXT, repo TEXT, external_id TEXT UNIQUE, thread_id TEXT,
        kind TEXT, sender_login TEXT, sender_type TEXT, addressed INTEGER, title TEXT,
        body TEXT, url TEXT, labels_json TEXT DEFAULT '[]', status TEXT, decision_outcome TEXT,
        decision_reason TEXT, rule_assessments_json TEXT DEFAULT '[]', work_task_id TEXT,
        calendar_event_ids_json TEXT DEFAULT '[]', chat_message_id TEXT, event_at INTEGER,
        created_at INTEGER, updated_at INTEGER
      );
      INSERT INTO github_trigger_events
        (id, external_id, thread_id, status, work_task_id, calendar_event_ids_json, event_at)
      VALUES
        ('original', 'Org/Repo:issue:4', 'Org/Repo#4', 'scheduled', 'task', '["scheduled"]', 1),
        ('duplicate', 'org/repo:issue:4', 'org/repo#4', 'ignored', NULL, '[]', 2);
    `)
    old.close()
    const db = new AppCacheDb(path)
    openDbs.push(db)
    const replay = db.insertGithubTriggerEventIfNew(trigger('ORG/REPO:issue:4', 'ORG/REPO#4'))
    expect(replay).toMatchObject({
      inserted: false,
      event: {
        id: 'original', provider: 'github', repo: 'Org/Repo', mergedIntoEventId: null,
        calendarEventIds: ['scheduled']
      }
    })
    expect(db.listGithubThreadEvents('org/repo#4').map(e => e.id)).toEqual(['duplicate', 'original'])
  })

  it('keeps merged messages ordered and separate from primary receipts across recovery and history limits', () => {
    const db = createDb()
    const primary = db.insertGithubTriggerEventIfNew(trigger('Org/Repo:issue:7', 'Org/Repo#7')).event
    const replies = [3, 2, 2].map((time, i) => db.insertGithubTriggerEventIfNew(
      trigger(`org/repo:comment:${i}`, 'org/repo#7', time)
    ).event.id)
    for (const id of replies) {
      db.updateGithubTriggerEvent(id, { status: 'merged', mergedIntoEventId: primary.id })
    }
    db.updateGithubTriggerEvent(primary.id, { status: 'evaluating', calendarEventIds: ['event'] })
    db.recoverInterruptedAutomations()
    expect(db.getGithubTriggerEvent(primary.id)).toMatchObject({ status: 'scheduled', calendarEventIds: ['event'] })
    expect(db.listGithubTriggerEvents(1)).toHaveLength(4)
    db.runInTransaction(() => {
      for (let i = 0; i < 201; i++) {
        db.insertGithubTriggerEventIfNew({ ...trigger(`org/repo:other:${i}`, 'org/repo#9', 10), status: 'ignored' })
      }
    })
    expect(db.listGithubTriggerEvents().some(e => e.id === primary.id)).toBe(false)
    expect(db.listGithubThreadEvents('ORG/REPO#7').map(e => e.id))
      .toEqual([replies[0], replies[2], replies[1], primary.id])
    const merged = db.listMergedGithubEvents(primary.id)
    expect(merged.map(e => e.id)).toEqual([replies[1], replies[2], replies[0]])
    expect(merged.every(e => e.status === 'merged' && !e.calendarEventIds.length && !e.chatMessageId)).toBe(true)
    expect(db.updateGithubTriggerEvent(replies[0], {
      status: 'scheduled', calendarEventIds: ['wrong'], decisionOutcome: 'accept', chatMessageId: 'wrong'
    })).toMatchObject({
      status: 'merged', mergedIntoEventId: primary.id, calendarEventIds: [], decisionOutcome: null, chatMessageId: null
    })
    expect(() => db.updateGithubTriggerEvent(primary.id, { mergedIntoEventId: replies[0] })).toThrow()
    expect(db.updateGithubTriggerEvent(replies[0], { status: 'observing', mergedIntoEventId: null }))
      .toMatchObject({ status: 'observing', mergedIntoEventId: null })
    expect(db.listMergedGithubEvents(primary.id).map(e => e.id)).toEqual([replies[1], replies[2]])
  })

  it('deduplicates GitHub events across connections and keeps CI branch names and revisions case sensitive', () => {
    const db = createDb()
    const other = new AppCacheDb(join(tempDirs[0], 'app-cache.sqlite'))
    openDbs.push(other)
    const ci = (repo: string, branch: string, version: string) => ({
      ...trigger(`${repo}:ci:${branch}:${version}`, `${repo}:ci:${branch}`), kind: 'ci' as const
    })
    const first = db.insertGithubTriggerEventIfNew(ci('Org/Demo', 'Release', 'A')).event
    expect(other.insertGithubTriggerEventIfNew(ci('org/demo', 'Release', 'A')))
      .toMatchObject({ inserted: false, event: { id: first.id } })
    const second = other.insertGithubTriggerEventIfNew(ci('org/demo', 'Release', 'a')).event
    const third = db.insertGithubTriggerEventIfNew(ci('org/demo', 'release', 'A')).event
    expect(other.listGithubThreadEvents('ORG/demo:ci:Release').map(e => e.id)).toEqual([second.id, first.id])
    expect(db.listGithubThreadEvents('org/demo:ci:release').map(e => e.id)).toEqual([third.id])
    const tasks = [first, second, third].map((event, idx) =>
      db.upsertCalendarAutomation(`ci-evt-${idx}`, {
        projectId: null,
        agentTool: 'codex',
        autoCreateSession: false,
        createWorktree: false,
        sourceKind: 'github',
        sourceRef: event.externalId
      })
    )
    expect(new Set(tasks.map(t => t.eventId)).size).toBe(3)
    expect(db.findOpenTaskBySourceRef('ORG/DEMO:ci:Release:A', null)?.eventId).toBe(tasks[0].eventId)
    expect(db.findOpenTaskBySourceRef('org/demo:ci:Release', null)).toBeNull()
  })

  it('persists GitLab nested groups and isolates ticket receipts across instances, issues, and merge requests', () => {
    const db = createDb()
    const source = { provider: 'gitlab' as const, host: 'git.example.test:8443', repo: 'Org/Sub/App' }
    const first = db.upsertGithubBinding(source)
    const second = db.upsertGithubBinding({ ...source, host: 'git.example.test' })
    const prefix = 'gitlab:git.example.test:8443/Org/Sub/App'
    const issue = {
      ...trigger(prefix + ':issue:7', prefix + '#7'), ...source, bindingId: first.id, kind: 'issue' as const
    }
    const mr = { ...issue, externalId: prefix + ':mr:7', threadId: prefix + '!7', kind: 'pull_request' as const }
    const event = db.insertGithubTriggerEventIfNew(issue).event
    const mergeRequest = db.insertGithubTriggerEventIfNew(mr).event
    const other = db.insertGithubTriggerEventIfNew({
      ...issue, host: second.host, bindingId: second.id,
      externalId: 'gitlab:git.example.test/Org/Sub/App:issue:7', threadId: 'gitlab:git.example.test/Org/Sub/App#7'
    }).event
    expect(new Set([event.id, mergeRequest.id, other.id]).size).toBe(3)
    expect(() => db.updateGithubTriggerEvent(mergeRequest.id, { mergedIntoEventId: event.id })).toThrow()
    expect(() => db.insertGithubTriggerEventIfNew({ ...issue, threadId: other.threadId })).toThrow()
    expect(() => db.insertGithubTriggerEventIfNew({ ...issue, externalId: other.externalId })).toThrow()
    db.updateGithubTriggerEvent(event.id, { status: 'evaluating', calendarEventIds: ['saved'] })
    const triggerSource = { kind: 'gitlab' as const, eventId: event.id, label: 'GitLab', repo: source.repo }
    db.saveTaskChatMessage({ id: 'chat', role: 'user', content: 'Fix', createdAt: 1, triggerSource })

    const reopened = new AppCacheDb(join(tempDirs[0], 'app-cache.sqlite'))
    openDbs.push(reopened)
    reopened.recoverInterruptedAutomations()
    expect(reopened.getGithubBinding(first.id)).toMatchObject(source)
    expect(reopened.getTaskChatMessage('chat')?.triggerSource).toEqual(triggerSource)
    expect(reopened.insertGithubTriggerEventIfNew({
      ...issue, repo: 'org/sub/app', externalId: issue.externalId.toLowerCase(), threadId: issue.threadId.toLowerCase()
    })).toMatchObject({
      inserted: false, event: { ...source, id: event.id, status: 'scheduled', calendarEventIds: ['saved'] }
    })
    expect(reopened.listGithubThreadEvents(issue.threadId.toLowerCase())).toMatchObject([
      { id: event.id, status: 'scheduled' }
    ])
    expect(reopened.listGithubThreadEvents(mr.threadId).map(e => e.id)).toEqual([mergeRequest.id])
    expect(reopened.listGithubThreadEvents(other.threadId).map(e => e.id)).toEqual([other.id])
  })

  it('never matches GitLab tasks across providers, projects, instances or case-sensitive branch names', () => {
    const db = createDb()
    const sourceRef = 'gitlab:git.example.test:8443/G/Sub/App:ci:Release:ABC:2'
    const base = {
      projectId: 'local',
      agentTool: 'codex' as const,
      autoCreateSession: false,
      createWorktree: false,
      sourceKind: 'gitlab' as const,
      sourceRef
    }
    const task = db.upsertCalendarAutomation('gl-ci-1', base)
    const ref = sourceRef.replace('G/Sub/App', 'g/sub/app')
    expect(db.findOpenTaskBySourceRef(ref, 'local', 'gitlab')).toEqual(task)
    expect(db.findOpenTaskBySourceRef(ref, 'local')).toBeNull()
    expect(db.findOpenTaskBySourceRef(ref, null, 'gitlab')).toBeNull()
    for (const [i, variant] of [
      ref.replace('8443', '8444'),
      ref.replace('Release', 'release'),
      ref.replace('ABC', 'abc')
    ].entries()) {
      const other = db.upsertCalendarAutomation(`gl-ci-other-${i}`, { ...base, sourceRef: variant })
      expect(db.findOpenTaskBySourceRef(variant, 'local', 'gitlab')?.eventId).toBe(other.eventId)
      expect(db.findOpenTaskBySourceRef(ref, 'local', 'gitlab')?.eventId).toBe(task.eventId)
    }
    db.updateCalendarAutomationRuntime(task.eventId, { runState: 'completed', closedAt: 100 })
    expect(db.findOpenTaskBySourceRef(ref, 'local', 'gitlab')).toBeNull()
  })

  it('matches only open GitHub tasks for the same project and keeps tag renames in sync', () => {
    const db = createDb()
    const ref = 'Org/Demo#42'
    const base = {
      projectId: 'project',
      agentTool: 'codex' as const,
      autoCreateSession: false,
      createWorktree: false,
      sourceKind: 'github' as const,
      sourceRef: ref
    }
    db.upsertCalendarAutomation('manual', { ...base, sourceKind: 'manual' })
    db.upsertCalendarAutomation('completed', base)
    db.updateCalendarAutomationRuntime('completed', { runState: 'completed', closedAt: 10 })
    db.upsertCalendarAutomation('cancelled', base)
    db.updateCalendarAutomationRuntime('cancelled', { runState: 'cancelled', closedAt: 10 })
    db.upsertCalendarAutomation('merged', base)
    db.updateCalendarAutomationRuntime('merged', { prState: 'merged' })
    db.upsertCalendarAutomation('other', { ...base, projectId: 'other' })
    const noProject = db.upsertCalendarAutomation('no-project', { ...base, projectId: null })
    expect(db.findOpenTaskBySourceRef(ref, 'project')).toBeNull()

    const tag = db.upsertTag({ name: 'Issue #42', projectId: 'project' })
    const otherTag = db.upsertTag({ name: 'Other', projectId: 'other' })
    const open = db.upsertCalendarAutomation('linked', { ...base, tagId: tag.id })
    expect(db.findOpenTaskBySourceRef('ORG/demo#42', 'project')?.eventId).toBe(open.eventId)
    expect(db.findOpenTasksBySourceRef('ORG/demo#42', 'project').map(t => t.eventId)).toEqual(['linked'])
    expect(db.findOpenTaskBySourceRef(ref, null)).toEqual(noProject)

    const renamed = db.upsertTag({ id: tag.id, name: 'Edit', projectId: 'project' })
    expect(renamed.id).toBe(tag.id)
    expect(db.listCalendarAutomationsForTag(tag.id)).toMatchObject([{ eventId: 'linked', tagName: 'Edit' }])
    expect(db.listCalendarAutomationsForTag(otherTag.id)).toEqual([])
    expect(() => db.upsertTag({ name: 'edit', projectId: 'project' })).toThrow()
    expect(() => db.upsertTag({ id: 'missing-tag', name: 'Nope' })).toThrow()
    expect(db.listTags()).toHaveLength(2)
  })

  it('migrates legacy work_tasks into tags and calendar_event_automation once and drops work_tasks', () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-work-tasks-'))
    tempDirs.push(dir)
    const path = join(dir, 'app-cache.sqlite')
    const legacy = new DatabaseSync(path)
    legacy.exec(`
      CREATE TABLE work_tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT,
        project_name TEXT,
        title TEXT NOT NULL,
        description TEXT,
        source_kind TEXT NOT NULL DEFAULT 'manual',
        source_ref TEXT,
        source_url TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        priority TEXT NOT NULL DEFAULT 'P1',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX idx_work_tasks_source_ref ON work_tasks(source_ref);
      CREATE INDEX idx_work_tasks_updated ON work_tasks(updated_at);
      CREATE TABLE calendar_event_automation (
        event_id TEXT PRIMARY KEY,
        project_id TEXT,
        project_name TEXT,
        project_path TEXT,
        task_id TEXT,
        task_title TEXT,
        priority_override TEXT,
        agent_tool TEXT,
        agent_model TEXT,
        agent_effort TEXT,
        auto_create_session INTEGER NOT NULL DEFAULT 0,
        create_worktree INTEGER NOT NULL DEFAULT 0,
        base_branch TEXT,
        worktree_path TEXT,
        worktree_branch TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        created_session_id TEXT,
        last_error TEXT,
        triggered_at INTEGER,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO work_tasks
        (id, project_id, project_name, title, description, source_kind, source_ref, source_url, status, priority, created_at, updated_at)
      VALUES
        ('wt-1', 'proj-1', 'Demo', 'Legacy Feature', 'Fix edge case', 'github', 'org/demo#7', 'https://github.com/org/demo/issues/7', 'open', 'P0', 100, 200),
        ('wt-empty', NULL, NULL, '   ', NULL, 'manual', NULL, NULL, 'open', 'P1', 100, 200);
      INSERT INTO calendar_event_automation
        (event_id, project_id, project_name, task_id, task_title, priority_override, agent_tool, auto_create_session, create_worktree, status, created_session_id, updated_at)
      VALUES
        ('ev-linked', 'proj-1', 'Demo', 'wt-1', 'Old Title', 'P0', 'codex', 1, 0, 'created', 'sess-legacy', 250),
        ('ev-standalone', NULL, NULL, NULL, NULL, 'P2', 'opencode', 0, 0, 'pending', NULL, 260);
    `)
    legacy.close()

    const migrated = new AppCacheDb(path)
    openDbs.push(migrated)

    expect(migrated.listTags()).toMatchObject([
      {
        id: 'wt-1',
        name: 'Legacy Feature',
        projectId: 'proj-1',
        projectName: 'Demo',
        handoffMode: 'managed',
        orchestrationState: 'idle',
        createdAt: 100,
        updatedAt: 200
      }
    ])
    expect(migrated.getCalendarAutomation('ev-linked')).toMatchObject({
      eventId: 'ev-linked',
      tagId: 'wt-1',
      tagName: 'Legacy Feature',
      sourceKind: 'github',
      sourceRef: 'org/demo#7',
      sourceUrl: 'https://github.com/org/demo/issues/7',
      description: 'Fix edge case',
      priority: 'P0',
      status: 'created',
      createdSessionId: 'sess-legacy'
    })
    expect(migrated.getCalendarAutomation('ev-standalone')).toMatchObject({
      eventId: 'ev-standalone',
      tagId: null,
      tagName: null,
      sourceKind: 'manual',
      priority: 'P2'
    })

    const inspector = new DatabaseSync(path, { readOnly: true })
    try {
      const legacyTable = inspector
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'work_tasks'`)
        .get()
      expect(legacyTable).toBeUndefined()
    } finally {
      inspector.close()
    }

    // Reopening after migration is idempotent
    const reopened = new AppCacheDb(path)
    openDbs.push(reopened)
    expect(reopened.getTag('wt-1')?.name).toBe('Legacy Feature')
    expect(reopened.getCalendarAutomation('ev-linked')?.sourceRef).toBe('org/demo#7')
  })

  it('reports an EventKit ID change only after the outer transaction commits', () => {
    const db = createDb()
    const draft = db.createLocalCalendarEvent({ title: 'Task', startAt: 1, endAt: 2 })
    const saved = { ...draft, eventId: 'mac', baseEventId: 'mac' }
    const listener = vi.fn()
    db.onCalendarEventIdChanged(listener)
    const push = () => db.saveLocalCalendarCache(
      { ...db.getLocalCalendarCache(), events: [saved], pendingOps: [] },
      { from: draft.eventId, to: saved.eventId }
    )
    expect(() => db.runInTransaction(() => {
      push()
      throw new Error('rollback')
    })).toThrow('rollback')
    expect(listener).not.toHaveBeenCalled()
    expect(db.getEffectiveCalendarEvents()).toMatchObject([{ eventId: draft.eventId }])
    db.runInTransaction(() => {
      push()
      expect(listener).not.toHaveBeenCalled()
    })
    expect(listener).toHaveBeenCalledExactlyOnceWith(draft.eventId, saved)
  })

  it('requires a new confirmation after changing project or tag, but not after a display rename', () => {
    const db = createDb()
    const event = db.createLocalCalendarEvent({ title: 'Plan', projectName: 'Demo', startAt: 1, endAt: 2 })
    const { eventId } = event
    const key = db.getTaskKeyForEvent(eventId)!
    const tag = db.upsertTag({ name: 'First' })
    const next = db.upsertTag({ name: 'Second' })
    const config = {
      projectId: 'one', projectName: 'Demo', tagId: tag.id, agentTool: 'codex' as const,
      autoCreateSession: true, createWorktree: false
    }
    db.upsertCalendarAutomation(eventId, config)
    db.updateCalendarAutomationRuntime(eventId, { status: 'created', createdSessionId: 'receipt' })
    const confirm = () => db.addManualBinding(key, 'codex', 'receipt')
    confirm()
    db.upsertCalendarAutomation(eventId, { ...config, projectName: 'New label' })
    db.updateLocalCalendarEvent({ ...event, projectName: 'New label', title: 'Edited' })
    expect(db.getBindingsForTask(key)[0].needsRebind).toBeUndefined()
    const other = { ...config, projectId: 'two', projectName: 'New label' }
    db.upsertCalendarAutomation(eventId, other)
    expect(db.getBindingsForTask(key)[0].needsRebind).toBe(true)
    confirm()
    expect(db.getBindingsForTask(key)[0].needsRebind).toBeUndefined()
    db.upsertCalendarAutomation(eventId, { ...other, tagId: next.id })
    expect(db.getBindingsForTask(key)[0].needsRebind).toBe(true)
    confirm()
    db.deleteTag(next.id)
    expect(db.getBindingsForTask(key)[0].needsRebind).toBe(true)
    expect(db.getCalendarAutomation(eventId)?.createdSessionId).toBe('receipt')
  })

  it('supports 1:N manual bindings, exclusion tombstones on removeBinding, and tombstone clearing on re-add', () => {
    const db = createDb()
    const taskKey = 'growth::tracking'

    // 1:N across tools and within the same tool
    db.addManualBinding(taskKey, 'codex', 'codex-1')
    db.addManualBinding(taskKey, 'codex', 'codex-2')
    db.addManualBinding(taskKey, 'opencode', 'opencode-1')
    // Duplicate add should be idempotent
    db.addManualBinding(taskKey, 'codex', 'codex-1')

    expect(db.getBindingsForTask(taskKey)).toEqual([
      { tool: 'codex', sessionId: 'codex-1' },
      { tool: 'codex', sessionId: 'codex-2' },
      { tool: 'opencode', sessionId: 'opencode-1' }
    ])
    expect(db.getExclusionsForTask(taskKey)).toEqual([])

    // Removing a manual binding removes it and adds an exclusion tombstone
    db.removeBinding(taskKey, 'codex', 'codex-1')
    expect(db.getBindingsForTask(taskKey)).toEqual([
      { tool: 'codex', sessionId: 'codex-2' },
      { tool: 'opencode', sessionId: 'opencode-1' }
    ])
    expect(db.getExclusionsForTask(taskKey)).toEqual([{ tool: 'codex', sessionId: 'codex-1' }])

    // Removing an auto-matched session (not manually bound) still creates a tombstone
    db.removeBinding(taskKey, 'antigravity', 'ag-auto-1')
    expect(db.getExclusionsForTask(taskKey)).toEqual([
      { tool: 'antigravity', sessionId: 'ag-auto-1' },
      { tool: 'codex', sessionId: 'codex-1' }
    ])

    // Re-adding a previously removed binding clears its tombstone
    db.addManualBinding(taskKey, 'codex', 'codex-1')
    expect(db.getBindingsForTask(taskKey)).toHaveLength(3)
    expect(db.getExclusionsForTask(taskKey)).toEqual([
      { tool: 'antigravity', sessionId: 'ag-auto-1' }
    ])

    // Replacing an auto-matched or existing session adds exclusion for old and binds new
    db.replaceManualBinding(taskKey, 'opencode', 'opencode-1', 'opencode', 'opencode-2')
    expect(db.getBindingsForTask(taskKey)).toEqual([
      { tool: 'codex', sessionId: 'codex-2' },
      { tool: 'codex', sessionId: 'codex-1' },
      { tool: 'opencode', sessionId: 'opencode-2' }
    ])
    expect(db.getExclusionsForTask(taskKey)).toEqual([
      { tool: 'antigravity', sessionId: 'ag-auto-1' },
      { tool: 'opencode', sessionId: 'opencode-1' }
    ])
    db.removeBinding('other', 'opencode', 'auto')
    const links = db.listSessionLinks()
    expect(links.get(taskKey)).toEqual({
      bindings: db.getBindingsForTask(taskKey),
      exclusions: db.getExclusionsForTask(taskKey)
    })
    expect(links.get('other')).toEqual({
      bindings: [],
      exclusions: [{ tool: 'opencode', sessionId: 'auto' }]
    })
    expect(links.size).toBe(2)
  })

  it('returns cached summary only when lastMessageTs matches and returns null when it advances', () => {
    const db = createDb()

    const summary: CachedSummary = {
      tool: 'codex',
      sessionId: 'sess-123',
      lastMessageTs: 10000,
      goal: 'Implement SQLite cache',
      progress: 'Schema and tests added',
      pendingOrQuestion: 'None',
      statusHint: 'answered',
      generatedAt: 10500
    }

    expect(db.getCachedSummary('codex', 'sess-123', 10000)).toBeNull()

    db.saveCachedSummary(summary)

    expect(db.getCachedSummary('codex', 'sess-123', 10000)).toEqual(summary)
    expect(db.getCachedSummary('codex', 'sess-123', 10001)).toBeNull()
    expect(db.getCachedSummary('opencode', 'sess-123', 10000)).toBeNull()
  })

  it('persists and retrieves app settings', () => {
    const db = createDb()

    expect(db.getSetting('model')).toBeNull()
    db.setSetting('model', 'gpt-4o-mini')
    expect(db.getSetting('model')).toBe('gpt-4o-mini')

    db.setSetting('model', 'gpt-5-mini')
    expect(db.getSetting('model')).toBe('gpt-5-mini')
  })

  it('keeps same-title plans distinct through overnight edits, deletion and undo', () => {
    const db = createDb()
    const input = { projectName: 'Demo', title: 'Review', calendarName: 'Work', startAt: 0, endAt: 86400000 }
    const events = ['a', 'b'].map(eventId => mapRawEventToCalendarItem({
      ...input, eventId, allDay: true, calendarType: 'local'
    }))
    db.mergeCalendarEventsCache(0, input.endAt, events)
    const plans = ['a', 'b'].map(eventId => ({ ...input, eventId, allDay: true, agentTool: null }))
    expect(db.listGanttPlans()).toEqual(plans)
    const overnight = { ...input, eventId: 'a', startAt: 23 * 3600000, endAt: 25 * 3600000, allDay: false }
    db.updateLocalCalendarEvent(overnight)
    const expected = [plans[1], { ...overnight, agentTool: null }]
    expect(db.listGanttPlans()).toEqual(expected)
    db.deleteLocalCalendarEvent({ eventId: 'a' })
    expect(db.listGanttPlans()).toEqual([plans[1]])
    db.restoreDeletedLocalCalendarEvent('a')
    expect(db.listGanttPlans()).toEqual(expected)
  })

  it('keeps the board in step with local calendar edits, push IDs, deletion and undo', () => {
    const db = createDb()
    const input = { projectName: 'Test', title: 'Plan', startAt: 100, endAt: 200 }
    const draft = db.createLocalCalendarEvent(input)
    db.createLocalCalendarEvent({ title: 'Lunch', startAt: 100, endAt: 200 })
    const key = db.getTaskKeyForEvent(draft.eventId)!
    expect(db.listAllTasks()).toMatchObject([{ taskKey: key, taskTitle: 'Plan', projectName: 'Test' }])
    db.addManualBinding(key, 'codex', 's')
    db.removeBinding(key, 'opencode', 'old')
    db.setTaskLocalCompletion(key, true, 150)
    const edited = db.updateLocalCalendarEvent({
      ...input, eventId: draft.eventId, title: 'Review', startAt: 120
    })!
    expect(db.listAllTasks()).toMatchObject([{
      taskKey: key, taskTitle: 'Review', plannedBlocks: [{ eventId: draft.eventId, startAt: 120 }]
    }])
    db.saveLocalCalendarCache({
      ...db.getLocalCalendarCache(),
      events: [{ ...edited, eventId: 'mac', baseEventId: 'mac' }],
      pendingOps: []
    }, { from: draft.eventId, to: 'mac' })
    expect(db.getTaskKeyForEvent('mac')).toBe(key)
    expect(db.listGanttPlans()).toMatchObject([{ eventId: 'mac', title: 'Review' }])
    db.deleteLocalCalendarEvent({ eventId: 'mac' })
    expect(db.listGanttPlans()).toEqual([])
    expect(db.getCalendarTask(key)?.plannedBlocks).toEqual([])
    db.restoreDeletedLocalCalendarEvent('mac')
    expect(db.getTaskKeyForEvent('mac')).toBe(key)
    expect(db.getCalendarTask(key)?.plannedBlocks).toMatchObject([{ eventId: 'mac' }])
    expect(db.getBindingsForTask(key)).toEqual([{ tool: 'codex', sessionId: 's' }])
    expect(db.getExclusionsForTask(key)).toEqual([{ tool: 'opencode', sessionId: 'old' }])
    expect(db.getLocalCompletion(key, 'codex', 's')).toBe(150)
  })

  it('restores unsynced edits including their recurrence scope when undoing a chat deletion', () => {
    const db = createDb()
    const event = mapRawEventToCalendarItem({
      eventId: 'series::100', isRecurring: true, occurrenceAt: 100,
      startAt: 100, endAt: 200, projectName: 'P', title: 'Work', calendarName: 'Work', calendarType: 'local'
    })
    db.mergeCalendarEventsCache(0, 500, [event])
    const target = { eventId: event.eventId, baseEventId: 'series', occurrenceAt: 100 }
    db.updateLocalCalendarEvent({
      ...target, projectName: 'P', title: 'Edited', startAt: 120, endAt: 200,
      notes: 'Only in SQLite', span: 'futureEvents'
    })
    const before = db.getLocalCalendarCache().pendingOps
    db.deleteLocalCalendarEvent({ ...target, span: 'thisEvent' })
    db.restoreDeletedLocalCalendarEvent(event.eventId)
    expect(db.getLocalCalendarCache().pendingOps).toEqual(before)
    expect(db.getEffectiveCalendarEvents()).toMatchObject([{ projectName: 'P', title: 'Edited', notes: 'Only in SQLite' }])
    expect(db.listAllTasks()).toMatchObject([{ taskTitle: 'Edited', projectName: 'P' }])
  })

  it('keeps a restored local draft addressable by earlier chat actions without duplicating it', () => {
    const db = createDb()
    const input = { title: 'Draft', startAt: 100, endAt: 200 }
    const { eventId } = db.createLocalCalendarEvent(input)
    db.deleteLocalCalendarEvent({ eventId })
    db.restoreDeletedLocalCalendarEvent(eventId, input)
    expect(db.updateLocalCalendarEvent({ ...input, eventId, title: 'Earlier' })).toMatchObject({ eventId })
    expect(() => db.restoreDeletedLocalCalendarEvent(eventId, input)).toThrow()
    expect(db.getEffectiveCalendarEvents()).toMatchObject([{ eventId, title: 'Earlier' }])
  })

  it('changes only affected calendar blocks and preserves other occurrences and non-cache history', () => {
    const db = createDb()
    const event = (eventId: string, startAt: number) => mapRawEventToCalendarItem({
      eventId, projectName: 'P', title: 'Work', calendarName: 'Work', calendarType: 'local',
      startAt, endAt: startAt + 10
    })
    db.upsertCalendarTasks([{
      taskKey: 'p::work', taskTitle: 'Work', projectName: 'P', updatedAt: 1,
      plannedBlocks: [{ eventId: 'legacy', calendarName: 'Work', startAt: 5, endAt: 15 }]
    }])
    db.mergeCalendarEventsCache(0, 500, [event('a', 100), event('b', 200)])
    db.addManualBinding('p::work', 'opencode', 'original')
    db.updateLocalCalendarEvent({
      eventId: 'a', title: 'Renamed', projectName: 'P', startAt: 300, endAt: 330
    })
    const tasks = db.listAllTasks()
    expect(tasks.find((t) => t.taskKey === 'p::work')?.plannedBlocks.map((b) => b.eventId))
      .toEqual(['legacy'])
    expect(db.getBindingsForTask('p::work')).toEqual([{ tool: 'opencode', sessionId: 'original' }])
    expect(tasks.find((t) => t.taskTitle === 'Renamed')?.plannedBlocks)
      .toMatchObject([{ eventId: 'a', startAt: 300 }])
    db.mergeCalendarEventsCache(0, 500, [])
    expect(db.listAllTasks().flatMap((t) => t.plannedBlocks.map((b) => b.eventId)).sort())
      .toEqual(['a', 'legacy'])
  })

  it('keeps independent identities and completion across simultaneous renames', () => {
    const db = createDb()
    const block = (eventId: string, name: string) => mapRawEventToCalendarItem({
      eventId, projectName: 'P', title: name, startAt: 20, endAt: 40, calendarName: 'Work', calendarType: 'local'
    })
    db.mergeCalendarEventsCache(0, 100, [block('a', 'Before'), block('b', 'Before')])
    const a = db.getTaskKeyForEvent('a')!
    const b = db.getTaskKeyForEvent('b')!
    expect(a).not.toEqual(b)
    db.addManualBinding(a, 'codex', 'original')
    db.setLocalCompletion(a, 'codex', 'original', 55)
    db.mergeCalendarEventsCache(0, 100, [block('a', 'Renamed'), block('b', 'Renamed')])
    db.mergeCalendarEventsCache(0, 100, [block('a', 'SplitA'), block('b', 'SplitB')])
    expect(db.getTaskKeyForEvent('a')).toBe(a)
    expect(db.getTaskKeyForEvent('b')).toBe(b)
    expect(db.getBindingsForTask(a)).toEqual([{ tool: 'codex', sessionId: 'original' }])
    expect(db.getLocalCompletions()(a, 'codex', 'original')).toBe(55)
    expect(db.getBindingsForTask(b)).toEqual([])
    expect(db.getLocalCompletions()(b, 'codex', 'original')).toBeUndefined()
  })

  it('preserves the launched task and session on push, even if the event has no project prefix', () => {
    const db = createDb()
    const draft = db.createLocalCalendarEvent({ title: 'Work', startAt: 100, endAt: 200 })
    db.upsertCalendarAutomation(draft.eventId, {
      projectId: null, projectName: 'Project', agentTool: 'codex', autoCreateSession: true, createWorktree: false
    })
    db.updateCalendarAutomationRuntime(draft.eventId, { status: 'created', createdSessionId: 'session' })
    const key = db.getTaskKeyForEvent(draft.eventId)!
    db.addManualBinding(key, 'codex', 'session')
    db.saveLocalCalendarCache({
      ...db.getLocalCalendarCache(),
      events: [{ ...draft, eventId: 'new', baseEventId: 'new' }],
      pendingOps: []
    }, { from: draft.eventId, to: 'new' })
    expect(db.getCalendarAutomation('new')?.createdSessionId).toBe('session')
    expect(db.listAllTasks()).toMatchObject([{
      taskKey: key, projectName: 'Project', plannedBlocks: [{ eventId: 'new' }]
    }])
    expect(db.getBindingsForTask(key)).toEqual([{ tool: 'codex', sessionId: 'session' }])
    db.upsertCalendarAutomation('collision', {
      projectId: null, projectName: 'Other', agentTool: 'codex', autoCreateSession: true, createWorktree: false
    })
    db.migrateCalendarAutomationEventId('collision', 'new')
    expect(db.getCalendarAutomation('new')?.createdSessionId).toBe('session')
    expect(db.getCalendarAutomation('collision')?.projectName).toBe('Other')
  })

  it('merges pulls into the board without losing historical blocks or pending edits', () => {
    const db = createDb()
    const event = (eventId: string, projectName: string, title: string, startAt: number, endAt: number) =>
      mapRawEventToCalendarItem({ eventId, projectName, title, startAt, endAt, calendarName: 'Work', calendarType: 'local' })
    db.mergeCalendarEventsCache(0, 50_000, [
      event('past', 'Alpha', 'Past', 2_000, 4_000),
      event('history', 'Beta', 'Recurring', 6_000, 8_000),
      event('keep', 'Beta', 'Recurring', 15_000, 18_000),
      event('removed', 'Beta', 'Recurring', 25_000, 28_000),
      event('gone', 'Gamma', 'Gone', 30_000, 32_000),
      event('editing', 'Delta', 'Draft', 33_000, 34_000)
    ])
    db.updateLocalCalendarEvent({
      eventId: 'editing', projectName: 'Delta', title: 'Edited', startAt: 33_000, endAt: 35_000
    })
    db.mergeCalendarEventsCache(10_000, 50_000, [event('keep', 'Beta', 'Recurring', 15_000, 19_000)])
    const tasks = db.listAllTasks()
    expect(tasks.map(t => t.taskTitle).sort()).toEqual(['Edited', 'Past', 'Recurring', 'Recurring'])
    expect(tasks.filter(t => t.projectName === 'Beta').flatMap(t => t.plannedBlocks).sort((a, b) => a.startAt - b.startAt)).toEqual([
      { eventId: 'history', calendarName: 'Work', startAt: 6_000, endAt: 8_000 },
      { eventId: 'keep', calendarName: 'Work', startAt: 15_000, endAt: 19_000 }
    ])
    db.mergeCalendarEventsCache(10_000, 50_000, [])
    const remaining = db.listAllTasks().flatMap(t => t.plannedBlocks.map(block => block.eventId))
    expect(remaining.sort()).toEqual(['editing', 'history', 'past'])
  })
})
