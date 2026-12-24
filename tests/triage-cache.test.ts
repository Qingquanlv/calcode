import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import type { TaskPriority, TriageAnalysisResult } from '../src/shared/types'

const config = { projectId: null, agentTool: 'codex' as const, createWorktree: false, autoCreateSession: false }
const analysis: TriageAnalysisResult = {
  blockerSummary: 'Waiting', riskLevel: 'medium', riskReason: 'Review needed',
  recommendedReply: 'Continue', quickOptions: [{ label: 'Yes', reply: 'Continue' }],
  analyzedAt: 300, model: 'test'
}

describe('Triage priorities and session state', () => {
  let db: AppCacheDb
  beforeEach(() => { db = new AppCacheDb(':memory:') })
  afterEach(() => db.close())

  it('persists task priority directly on calendar_event_automation independently of tag edits and deletion', () => {
    const low = db.upsertTag({ name: 'Low' })
    const high = db.upsertTag({ name: 'High' })
    expect(db.upsertCalendarAutomation('event', { ...config, tagId: low.id, priority: 'P2' }).priority).toBe('P2')
    const linked = { ...config, tagId: high.id }
    // Omitting priority preserves existing task priority when rebinding to another tag
    expect(db.upsertCalendarAutomation('event', linked).priority).toBe('P2')
    db.updateCalendarAutomationPriority('event', 'P0')
    expect(db.listCalendarAutomationsForTag(high.id)).toMatchObject([{ priority: 'P0' }])
    db.upsertCalendarAutomation('event', { ...linked, agentModel: 'new' })
    db.upsertTag({ id: high.id, name: 'Edited' })
    expect(db.listCalendarAutomations()).toMatchObject([{ priority: 'P0', tagName: 'Edited' }])
    db.deleteTag(high.id)
    expect(db.getCalendarAutomation('event')).toMatchObject({ tagId: null, tagName: null, priority: 'P0' })
  })

  it('defaults priority to P1 and resets explicit priority back to P1 on null', () => {
    const tag = db.upsertTag({ name: 'Tag' })
    const linked = { ...config, tagId: tag.id }
    expect(db.upsertCalendarAutomation('event', linked).priority).toBe('P1')
    expect(db.upsertCalendarAutomation('event', { ...linked, priority: 'P0' }).priority).toBe('P0')
    expect(db.upsertCalendarAutomation('event', linked).priority).toBe('P0')
    expect(db.upsertCalendarAutomation('event', { ...linked, priority: null }).priority).toBe('P1')
    db.updateCalendarAutomationPriority('event', 'P2')
    expect(db.getCalendarAutomation('event')?.priority).toBe('P2')
    db.updateCalendarAutomationPriority('event', null)
    expect(db.getCalendarAutomation('event')?.priority).toBe('P1')
  })

  it('rejects invalid priorities without modifying persisted values', () => {
    const bad = 'P9' as TaskPriority
    const tag = db.upsertTag({ name: 'Tag' })
    db.upsertCalendarAutomation('event', { ...config, tagId: tag.id, priority: 'P2' })
    expect(() => db.updateCalendarAutomationPriority('event', bad)).toThrow(/优先级/)
    expect(() => db.upsertCalendarAutomation('event', { ...config, priority: bad })).toThrow(/优先级/)
    expect(() => db.upsertTriageItemState('codex', 's', { priorityOverride: bad })).toThrow(/优先级/)
    expect(db.getTag(tag.id)).toEqual(tag)
    expect(db.getCalendarAutomation('event')?.priority).toBe('P2')
    expect(db.getTriageItemState('codex', 's')).toBeNull()
  })

  it('retains the latest analysis per tool and session, regardless of completion order', () => {
    db.saveTriageAnalysis('codex', 's', 1, analysis)
    db.saveTriageAnalysis('opencode', 's', 1, analysis)
    db.saveTriageAnalysis('codex', 'other', 1, analysis)
    const latest = { ...analysis, blockerSummary: 'Updated', analyzedAt: 400 }
    db.saveTriageAnalysis('codex', 's', 2, latest)
    db.saveTriageAnalysis('codex', 's', 2, analysis)
    db.saveTriageAnalysis('codex', 's', 1, { ...analysis, analyzedAt: 500 })
    expect(db.getTriageAnalysis('codex', 's', 2)).toEqual(latest)
    expect(db.getTriageAnalysis('codex', 's', 1)).toBeNull()
    expect(db.getTriageAnalysis('opencode', 's', 1)).toEqual(analysis)
    expect(db.getTriageAnalysis('codex', 'other', 1)).toEqual(analysis)
  })

  it('ignores stale replies and dismissals, preserves unrelated fields and allows explicit resets', () => {
    const state = db.upsertTriageItemState('codex', 's', {
      priorityOverride: 'P0', dismissedMessageTs: 100, lastRepliedMessageTs: 200, lastRepliedAt: 300
    })
    expect(db.upsertTriageItemState('codex', 's', {
      lastRepliedMessageTs: 100, lastRepliedAt: 400, lastReplyError: 'late'
    })).toEqual(state)
    expect(db.upsertTriageItemState('codex', 's', {
      lastRepliedMessageTs: 200, lastRepliedAt: 250, lastReplyError: 'late'
    })).toEqual(state)
    expect(db.upsertTriageItemState('codex', 's', { dismissedMessageTs: 50 })).toEqual(state)
    db.upsertTriageItemState('codex', 's', { snoozedUntil: 500, priorityOverride: null })
    expect(db.listTriageItemStates()).toMatchObject([{
      priorityOverride: null, snoozedUntil: 500, lastRepliedMessageTs: 200, dismissedMessageTs: 100
    }])
    expect(db.getTriageItemState('opencode', 's')).toBeNull()
  })

  it('persists snooze, dismissal, and priority override for session-less event triage state', () => {
    const saved = db.upsertTriageItemState('event', 'ev-failed-1', {
      priorityOverride: 'P0',
      snoozedUntil: 5000,
      dismissedMessageTs: 1200
    })
    expect(saved).toMatchObject({
      tool: 'event',
      sessionId: 'ev-failed-1',
      priorityOverride: 'P0',
      snoozedUntil: 5000,
      dismissedMessageTs: 1200
    })
    expect(db.getTriageItemState('event', 'ev-failed-1')).toEqual(saved)
    expect(db.listTriageItemStates()).toContainEqual(saved)

    // Stale dismissal does not overwrite newer timestamp
    expect(db.upsertTriageItemState('event', 'ev-failed-1', { dismissedMessageTs: 800 })).toEqual(saved)
    // Newer stop-state dismissal advances timestamp
    expect(db.upsertTriageItemState('event', 'ev-failed-1', { dismissedMessageTs: 2400 }).dismissedMessageTs).toBe(2400)
  })
})

it('upgrades pre-priority databases without changing existing launch receipts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'calcode-priority-'))
  const path = join(dir, 'test.sqlite')
  try {
    const old = new AppCacheDb(path)
    const tag = old.upsertTag({ name: 'Existing' })
    old.upsertCalendarAutomation('event', { ...config, tagId: tag.id })
    old.updateCalendarAutomationRuntime('event', { status: 'created', createdSessionId: 'existing-id' })
    old.close()
    const raw = new DatabaseSync(path)
    raw.exec(`
      ALTER TABLE calendar_event_automation DROP COLUMN priority;
      DROP TABLE triage_item_state;
      DROP TABLE triage_analysis_cache;
    `)
    raw.close()
    const upgraded = new AppCacheDb(path)
    expect(upgraded.getCalendarAutomation('event')?.priority).toBe('P1')
    upgraded.updateCalendarAutomationPriority('event', 'P0')
    upgraded.upsertTriageItemState('codex', 's', { priorityOverride: 'P2' })
    upgraded.saveTriageAnalysis('codex', 's', 10, analysis)
    upgraded.close()
    const reopened = new AppCacheDb(path)
    expect(reopened.getCalendarAutomation('event')).toMatchObject({
      tagId: tag.id, priority: 'P0', status: 'created', createdSessionId: 'existing-id'
    })
    expect(reopened.getTriageItemState('codex', 's')?.priorityOverride).toBe('P2')
    expect(reopened.getTriageAnalysis('codex', 's', 10)).toEqual(analysis)
    reopened.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
