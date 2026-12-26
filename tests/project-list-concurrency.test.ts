import { expect, it, vi } from 'vitest'
import { registerCalendarAndProjectsIpc } from '../src/main/ipc/calendar-and-projects'
import { isGitRepository, resolveProjectRemoteSource } from '../src/main/services/project-git-service'
import type { ProjectRecord } from '../src/shared/types'

vi.mock('../src/main/services/project-git-service', () => ({
  isGitRepository: vi.fn(), resolveProjectRemoteSource: vi.fn(), listGitBranches: vi.fn()
}))

it('bounds project probes, shares overlapping Git reads and refreshes subsequent requests', async () => {
  const projects = Array.from({ length: 20 }, (_, i) => ({ rootPath: 'project-' + i, name: 'initial' }))
  const cache = { listProjects: () => projects.map(p => ({ ...p })) }
  let read!: () => Promise<ProjectRecord[]>
  registerCalendarAndProjectsIpc({
    deps: { cache },
    handle(name: string, fn: typeof read) {
      if (name === 'listProjects') read = fn
    }
  } as unknown as Parameters<typeof registerCalendarAndProjectsIpc>[0])
  let active = 0
  let peak = 0
  vi.mocked(isGitRepository).mockImplementation(async () => {
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
    return true
  })
  vi.mocked(resolveProjectRemoteSource).mockResolvedValue(null)
  const first = read()
  projects[0].name = 'renamed'
  const [a, b, c] = await Promise.all([first, read(), read()])
  expect(a[0].name).toBe('initial')
  expect(b[0].name).toBe('renamed')
  expect(c.map(p => p.rootPath)).toEqual(projects.map(p => p.rootPath))
  expect.soft(peak).toBeLessThanOrEqual(4)
  expect.soft(isGitRepository).toHaveBeenCalledTimes(20)
  expect.soft(resolveProjectRemoteSource).toHaveBeenCalledTimes(20)
  vi.mocked(isGitRepository).mockResolvedValue(false)
  expect((await read()).every(p => !p.isGitRepo && !p.remoteSource)).toBe(true)
})

it('skips remote lookups for the calendar without suppressing full project checks', async () => {
  const cache = { listProjects: () => [{ rootPath: 'local' }] }
  let read!: (options?: { includeRemote?: boolean; metadataOnly?: boolean }) => Promise<ProjectRecord[]>
  registerCalendarAndProjectsIpc({
    deps: { cache },
    handle(name: string, fn: typeof read) {
      if (name === 'listProjects') read = fn
    }
  } as unknown as Parameters<typeof registerCalendarAndProjectsIpc>[0])
  vi.mocked(isGitRepository).mockClear().mockResolvedValue(true)
  vi.mocked(resolveProjectRemoteSource).mockClear().mockResolvedValue(null)
  expect(await read({ metadataOnly: true })).toEqual(cache.listProjects())
  expect(isGitRepository).not.toHaveBeenCalled()
  expect(resolveProjectRemoteSource).not.toHaveBeenCalled()
  expect(await read({ includeRemote: false })).toMatchObject([{ isGitRepo: true }])
  expect(resolveProjectRemoteSource).not.toHaveBeenCalled()
  await Promise.all([read({ includeRemote: false }), read()])
  expect(resolveProjectRemoteSource).toHaveBeenCalledOnce()
})
