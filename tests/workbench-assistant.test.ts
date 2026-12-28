import { describe, expect, it, vi } from 'vitest'
import {
  buildDraftKey,
  resolveComposerScope,
  ScopedDraftStore
} from '../src/renderer/src/utils/composer-scope'
import { appendChatDraft } from '../src/renderer/src/utils/chat-draft'
import { executeReadOnlySideChat } from '../src/main/services/side-chat-service'

describe('Task 7: Composer v2 scope banner, composite draft isolation & read-only side chat', () => {
  it('isolates draft text, @ refs, and images strictly by composite draftKey across decisions, tags, and side chat', () => {
    const store = new ScopedDraftStore()
    const keyA = buildDraftKey({ threadId: 'tag:t1', reviewKey: 'ev-1', reviewVersion: 2 })
    const keyB = buildDraftKey({ threadId: 'tag:t1', reviewKey: 'ev-2', reviewVersion: 1 })
    const keySide = buildDraftKey({ threadId: 'tag:t1', reviewKey: 'ev-1', reviewVersion: 2, isSideChat: true })

    expect(keyA).not.toBe(keyB)
    expect(keyA).not.toBe(keySide)

    store.setText(keyA, '保留历史原文')
    store.addRef(keyA, { type: 'file', label: '品牌替换范围评审-v1.md' })
    store.addImage(keyA, 'shot-1.png')

    store.setText(keyB, '另一项草稿')
    store.setText(keySide, '侧聊追问风险')

    expect(store.get(keyA)).toEqual({
      text: '保留历史原文',
      refs: [{ type: 'file', label: '品牌替换范围评审-v1.md' }],
      images: ['shot-1.png']
    })
    expect(store.get(keyB)).toEqual({ text: '另一项草稿', refs: [], images: [] })
    expect(store.get(keySide)).toEqual({ text: '侧聊追问风险', refs: [], images: [] })
  })

  it('resolves Scope Banner metadata and flags approval isolation whenever a decision card is pending', () => {
    const withPending = resolveComposerScope({
      threadId: 'tag:t1',
      title: '品牌重命名',
      hasPendingDecision: true,
      sharedFileCount: 2
    })
    expect(withPending.cautionApprovalIsolated).toBe(true)
    expect(withPending.targetLabel).toContain('品牌重命名')

    const normal = resolveComposerScope({
      threadId: 'main',
      title: '全局幕僚长',
      hasPendingDecision: false
    })
    expect(normal.cautionApprovalIsolated).toBe(false)
  })

  it('executes read-only side chat with zero write tools, discards stale responses on context switch, and brings takeaway back to draft non-destructively', async () => {
    const writeSpy = vi.fn()
    let activeKey = 'tag:t1:r:ev-1:v2'

    const okRes = await executeReadOnlySideChat({
      parentThreadId: 'tag:t1',
      reviewKey: 'ev-1',
      reviewVersion: 2,
      text: '保留历史原文会影响搜索吗？',
      selectedContext: '品牌替换范围扫描识别 34 处历史索引',
      isStillActive: () => activeKey === 'tag:t1:r:ev-1:v2',
      invokeModel: async ({ allowedTools }) => {
        expect(allowedTools).toEqual([])
        return '不会影响搜索，建议增加新旧名称别名检索。'
      }
    })
    expect(okRes).toEqual({
      ok: true,
      content: '不会影响搜索，建议增加新旧名称别名检索。',
      discarded: false
    })
    expect(writeSpy).toHaveBeenCalledTimes(0)

    // Bringing takeaway back to parent draft preserves existing draft text
    const merged = appendChatDraft('我的原草稿', okRes.content)
    expect(merged).toContain('我的原草稿')
    expect(merged).toContain('不会影响搜索')

    // Late response after user switches away is discarded cleanly
    const staleRes = await executeReadOnlySideChat({
      parentThreadId: 'tag:t1',
      reviewKey: 'ev-1',
      reviewVersion: 2,
      text: '还有其他风险吗？',
      selectedContext: '...',
      isStillActive: () => activeKey === 'tag:t1:r:ev-1:v2',
      invokeModel: async () => {
        activeKey = 'tag:t2:r:ev-9:v1'
        return '迟到的回答'
      }
    })
    expect(staleRes).toMatchObject({ ok: true, discarded: true, content: '' })
  })
})
