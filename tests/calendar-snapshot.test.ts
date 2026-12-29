import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { AppCacheDb } from '../src/main/db/app-cache'
import { readCalendarCache, readCalendarAutomations, readGanttPlans } from '../src/renderer/src/utils/calendar-snapshot'
import type { ElectronAPI } from '../src/shared/types'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

it('detects committed external calendar edits once, ignoring its own writes and rollbacks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'calcode-change-'))
  const file = join(dir, 'tasks.sqlite')
  const desktop = new AppCacheDb(file)
  const writer = new AppCacheDb(file)
  try {
    const changed = desktop.trackExternalChanges()
    const event = { title: 'Nightly check', startAt: 1000, endAt: 2000 }
    expect(changed()).toBe(false)
    desktop.createLocalCalendarEvent(event)
    expect(changed()).toBe(false)
    expect(() => writer.runInTransaction(() => {
      writer.createLocalCalendarEvent(event)
      expect(changed()).toBe(false)
      throw new Error('cancel')
    })).toThrow('cancel')
    expect(changed()).toBe(false)
    const saved = writer.createLocalCalendarEvent({ ...event, title: 'External task' })
    expect(changed()).toBe(true)
    expect(changed()).toBe(false)
    expect(desktop.getEffectiveCalendarEvent(saved.eventId)?.title).toBe('External task')
    writer.deleteLocalCalendarEvent({ eventId: saved.eventId })
    expect(changed()).toBe(true)
    expect(desktop.getEffectiveCalendarEvent(saved.eventId)).toBeUndefined()
  } finally {
    writer.close()
    desktop.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('reuses unchanged calendar reads but invalidates on local and external commits and time zone changes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubEnv('TZ', 'Asia/Shanghai')
  const dir = mkdtempSync(join(tmpdir(), 'calendar-revision-'))
  const path = join(dir, 'test.sqlite')
  const db = new AppCacheDb(path)
  const other = new AppCacheDb(path)
  try {
    const getCalendarCache = vi.fn(async () => db.getLocalCalendarCache())
    const listGanttPlans = vi.fn(async () => db.listGanttPlans())
    const listCalendarAutomations = vi.fn(async () => db.listCalendarAutomations())
    const api = {
      getCalendarRevision: async () => db.getCalendarRevision(),
      getCalendarCache, listGanttPlans, listCalendarAutomations
    } as unknown as ElectronAPI
    const read = () => Promise.all([
      readCalendarCache(api), readGanttPlans(api), readCalendarAutomations(api)
    ])
    await Promise.all([read(), read()])
    await read()
    for (const fetch of [getCalendarCache, listGanttPlans, listCalendarAutomations]) {
      expect(fetch).toHaveBeenCalledOnce()
    }
    db.createLocalCalendarEvent({ title: 'Local', projectName: 'Demo', startAt: 1000, endAt: 2000 })
    expect((await read())[1].map(p => p.title)).toEqual(['Local'])
    other.createLocalCalendarEvent({ title: 'External', projectName: 'Demo', startAt: 3000, endAt: 4000 })
    const [calendar, plans] = await read()
    expect(calendar.pendingOps).toHaveLength(2)
    expect(plans.map(p => p.title)).toEqual(['Local', 'External'])
    expect(listCalendarAutomations).toHaveBeenCalledTimes(3)
    vi.stubEnv('TZ', 'America/New_York')
    await read()
    expect(getCalendarCache).toHaveBeenCalledTimes(4)
    vi.advanceTimersByTime(60_000)
    expect(vi.getTimerCount()).toBe(0)
    await read()
    expect(getCalendarCache).toHaveBeenCalledTimes(5)
  } finally {
    db.close()
    other.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('evicts a failed request and never lets a late reply replace a newer revision', async () => {
  vi.useFakeTimers()
  let revision = '1'
  let release!: (value: string[]) => void
  const listGanttPlans = vi.fn()
    .mockRejectedValueOnce(new Error('retry'))
    .mockImplementationOnce(() => new Promise<string[]>(resolve => { release = resolve }))
    .mockResolvedValueOnce(['new'])
  const api = { getCalendarRevision: async () => revision, listGanttPlans } as unknown as ElectronAPI
  await expect(readGanttPlans(api)).rejects.toThrow('retry')
  const old = readGanttPlans(api)
  await Promise.resolve()
  revision = '2'
  expect(await readGanttPlans(api)).toEqual(['new'])
  release(['old'])
  expect(await old).toEqual(['old'])
  expect(await readGanttPlans(api)).toEqual(['new'])
  expect(listGanttPlans).toHaveBeenCalledTimes(3)
})
