export function appendChatDraft(draft: string, text: string): string {
  if (!draft.trim()) return text
  const separator = draft.endsWith('\n\n') ? '' : draft.endsWith('\n') ? '\n' : '\n\n'
  return draft + separator + text
}

interface ChatDrafts {
  main: string
  thread: { id: string; text: string } | null
}

type DraftAction =
  | { type: 'start'; threadId: string; text?: string }
  | { type: 'end'; takeaway?: string }
  | { type: 'edit' | 'append'; text: string }

export function chatDraftReducer(state: ChatDrafts, action: DraftAction): ChatDrafts {
  switch (action.type) {
    case 'start':
      return { main: state.main, thread: { id: action.threadId, text: action.text ?? '' } }
    case 'end':
      return {
        main: action.takeaway ? appendChatDraft(state.main, action.takeaway) : state.main,
        thread: null
      }
    case 'edit':
    case 'append': {
      const text = action.type === 'append'
        ? appendChatDraft(state.thread?.text ?? state.main, action.text)
        : action.text
      return state.thread
        ? { main: state.main, thread: { ...state.thread, text } }
        : { main: text, thread: null }
    }
  }
}
