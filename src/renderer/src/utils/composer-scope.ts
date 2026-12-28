import { t } from '../../../shared/i18n'

export interface DraftRefItem {
  type: 'task' | 'session' | 'event' | 'file'
  label: string
}

export interface ScopedDraftValue {
  text: string
  refs: DraftRefItem[]
  images: string[]
}

export interface ComposerScopeMeta {
  targetLabel: string
  contextSummary: string
  cautionApprovalIsolated: boolean
}

export function buildDraftKey(input: {
  threadId: string
  reviewKey?: string | null
  reviewVersion?: number | null
  isSideChat?: boolean
}): string {
  const parts = [input.threadId]
  if (input.reviewKey) {
    parts.push(`r:${input.reviewKey}`)
    if (input.reviewVersion !== undefined && input.reviewVersion !== null) {
      parts.push(`v:${input.reviewVersion}`)
    }
  }
  if (input.isSideChat) parts.push('side')
  return parts.join('|')
}

export function resolveComposerScope(input: {
  threadId: string
  title: string
  hasPendingDecision: boolean
  sharedFileCount?: number
}): ComposerScopeMeta {
  const cleanTitle = input.title.trim() || t('全局主会话')
  const isTag = input.threadId.startsWith('tag:')
  const isTask = input.threadId.startsWith('task:')
  const targetLabel = input.hasPendingDecision
    ? t('发往：{0} · 仅讨论或追问，聊天不会触发上方审批', cleanTitle)
    : isTag
      ? t('发往：{0}（标签主会话）', cleanTitle)
      : isTask
        ? t('发往：{0}（执行子会话）', cleanTitle)
        : t('发往：{0}（全局幕僚长）', cleanTitle)

  const contextSummary =
    isTag && (input.sharedFileCount ?? 0) > 0
      ? t('已挂载标签目标与 {0} 个共享文件', input.sharedFileCount!)
      : isTag
        ? t('已挂载标签目标与子会话状态')
        : t('跨项目只读上下文')

  return {
    targetLabel,
    contextSummary,
    cautionApprovalIsolated: input.hasPendingDecision
  }
}

export class ScopedDraftStore {
  private readonly map = new Map<string, ScopedDraftValue>()

  private ensure(key: string): ScopedDraftValue {
    let existing = this.map.get(key)
    if (!existing) {
      existing = { text: '', refs: [], images: [] }
      this.map.set(key, existing)
    }
    return existing
  }

  get(key: string): ScopedDraftValue {
    const existing = this.map.get(key)
    if (!existing) return { text: '', refs: [], images: [] }
    return {
      text: existing.text,
      refs: existing.refs.map((r) => ({ ...r })),
      images: [...existing.images]
    }
  }

  setText(key: string, text: string): void {
    this.ensure(key).text = text
  }

  addRef(key: string, ref: DraftRefItem): void {
    const entry = this.ensure(key)
    if (!entry.refs.some((r) => r.type === ref.type && r.label === ref.label)) {
      entry.refs.push({ ...ref })
    }
  }

  removeRef(key: string, index: number): void {
    const entry = this.map.get(key)
    if (entry && index >= 0 && index < entry.refs.length) {
      entry.refs.splice(index, 1)
    }
  }

  addImage(key: string, imageName: string): void {
    this.ensure(key).images.push(imageName)
  }

  clear(key: string): void {
    this.map.delete(key)
  }
}
