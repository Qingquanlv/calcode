// @vitest-environment happy-dom
import type { HTMLButtonElement, HTMLDivElement, Window } from 'happy-dom'
import { act, createElement, type ComponentType } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TagSharedFileEntry } from '../src/shared/types'

declare const window: Window & { api?: Record<string, unknown> }
const { document } = window

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('TagSharedDirStrip async safety and error feedback', () => {
  let host: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host as unknown as Element)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    delete window.api
    vi.unstubAllGlobals()
  })

  it('ignores stale listTagSharedFiles and readTagSharedFile responses and displays openTagSharedDir errors', async () => {
    const { TagSharedDirStrip } = await vi.importActual<{
      TagSharedDirStrip: ComponentType<Record<string, unknown>>
    }>('../src/renderer/src/components/TagSharedDirStrip')

    const listA = deferred<{ dirPath: string; files: TagSharedFileEntry[] }>()
    const listB = deferred<{ dirPath: string; files: TagSharedFileEntry[] }>()
    const readSlow = deferred<{ ok: boolean; content?: string; truncated?: boolean; error?: string }>()

    const listTagSharedFiles = vi.fn((tagId: string) =>
      tagId === 'tag-a' ? listA.promise : listB.promise
    )
    const readTagSharedFile = vi.fn(() => readSlow.promise)
    const openTagSharedDir = vi.fn(async () => ({ ok: false, error: '无法打开共享目录：权限不足' }))

    window.api = {
      listTagSharedFiles,
      readTagSharedFile,
      openTagSharedDir
    }

    await act(async () => {
      root.render(createElement(TagSharedDirStrip, { tagId: 'tag-a', tagName: 'Tag A' }))
    })

    // Switch immediately to tag-b before tag-a resolves
    await act(async () => {
      root.render(createElement(TagSharedDirStrip, { tagId: 'tag-b', tagName: 'Tag B' }))
    })

    // Resolve tag-b first, then stale tag-a later
    await act(async () => {
      listB.resolve({
        dirPath: '/tmp/shared/tag-b',
        files: [{ name: 'b-plan.md', sizeBytes: 12, updatedAt: 200, isMarkdown: true }]
      })
      await Promise.resolve()
    })
    await act(async () => {
      listA.resolve({
        dirPath: '/tmp/shared/tag-a',
        files: [{ name: 'stale-a.md', sizeBytes: 12, updatedAt: 100, isMarkdown: true }]
      })
      await Promise.resolve()
    })

    // Expand strip and confirm tag-b file is rendered, NOT stale-a.md
    const toggleBtn = host.querySelector('button') as HTMLButtonElement
    await act(async () => {
      toggleBtn.click()
    })
    expect(host.textContent).toContain('b-plan.md')
    expect(host.textContent).not.toContain('stale-a.md')

    // Click b-plan.md to start slow preview read, then close preview before it resolves
    const fileBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b as unknown as HTMLButtonElement).textContent?.includes('b-plan.md')
    ) as unknown as HTMLButtonElement
    await act(async () => {
      fileBtn.click()
    })
    const closeBtn = host.querySelector('button[aria-label="关闭预览"]') as HTMLButtonElement
    expect(closeBtn).toBeTruthy()
    await act(async () => {
      closeBtn.click()
    })
    await act(async () => {
      readSlow.resolve({ ok: true, content: 'STALE PREVIEW CONTENT', truncated: false })
      await Promise.resolve()
    })
    expect(host.textContent).not.toContain('STALE PREVIEW CONTENT')

    // Click "打开目录" and verify failure error is shown inline
    const openBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b as unknown as HTMLButtonElement).textContent?.includes('打开目录')
    ) as unknown as HTMLButtonElement
    await act(async () => {
      openBtn.click()
      await Promise.resolve()
    })
    expect(host.textContent).toContain('无法打开共享目录：权限不足')
  })
})
