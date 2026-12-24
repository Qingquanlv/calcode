import { describe, expect, it } from 'vitest'
import {
  IMAGE_PART_ESTIMATED_TOKENS,
  estimateMessagesTokens,
  pruneToolResultsInMemory,
  sanitizeToolPairs,
  stripInternalMessageFields,
  type OpenAiChatMessage
} from '../src/main/services/context-pruner'

const call = (id: string, name = 'list_tasks') => ({
  id, type: 'function' as const, function: { name, arguments: '{}' }
})

function pair(id: string, content: string, name?: string): OpenAiChatMessage[] {
  return [
    { role: 'assistant', content: null, tool_calls: [call(id, name)] },
    { role: 'tool', tool_call_id: id, content }
  ]
}

describe('outbound tool context', () => {
  it('pairs once in call order, drops stray results and never borrows from a later turn', () => {
    const raw: OpenAiChatMessage[] = [
      { role: 'assistant', tool_calls: [call('a'), call('b'), call('a'), call(''), call('c')] },
      { role: 'tool', tool_call_id: 'b', content: 'B' },
      { role: 'tool', tool_call_id: 'a', content: 'A' },
      { role: 'tool', tool_call_id: 'a', content: 'duplicate' },
      { role: 'user', content: 'next' },
      { role: 'tool', tool_call_id: 'c', content: 'late' },
      ...pair('a', 'new turn')
    ]
    const clean = sanitizeToolPairs(raw)
    expect(clean[0].tool_calls?.map(c => c.id)).toEqual(['a', 'b', 'c'])
    expect(clean.slice(1, 3).map(m => m.content)).toEqual(['A', 'B'])
    expect(clean[3]).toMatchObject({ role: 'tool', tool_call_id: 'c' })
    expect(clean[3].content).not.toBe('late')
    expect(clean.slice(4)).toEqual([raw[4], ...pair('a', 'new turn')])
    expect(sanitizeToolPairs(clean)).toEqual(clean)
    expect(raw[0].tool_calls).toHaveLength(5)
  })

  it('masks credentials before trimming tool outputs without editing the original', () => {
    const token = 'github_pat_' + 'a'.repeat(60)
    const raw: OpenAiChatMessage[] = [
      { role: 'user', content: 'turn 1' },
      ...pair('sensitive', 'x'.repeat(430) + token + ' ' + 'y'.repeat(3000)),
      { role: 'user', content: 'turn 2' },
      { role: 'user', content: 'turn 3' },
      { role: 'user', content: 'turn 4' }
    ]
    const { messages } = pruneToolResultsInMemory(raw, { contextBudgetTokens: 800 })
    expect(messages[2].content).toContain('[已隐藏密钥]')
    expect(messages[2].content).not.toContain('github_pat_')
    expect(raw[2].content).toContain(token)
  })

  it('discards oversized orphans before measuring budget pressure', () => {
    const intact: OpenAiChatMessage[] = [
      ...pair('a', 'x'.repeat(1500)), { role: 'user', content: 'keep' }
    ]
    const result = pruneToolResultsInMemory([
      { role: 'tool', tool_call_id: 'orphan', content: 'x'.repeat(100_000) }, ...intact
    ], { contextBudgetTokens: 2000 })
    expect(result.messages).toEqual(intact)
    expect(result.softTrimmedCount).toBe(0)
  })

  it('soft-trims older turns first and stops as soon as enough room is free', () => {
    const raw: OpenAiChatMessage[] = [
      { role: 'user', content: 'old' },
      ...pair('a', 'x'.repeat(1500) + 'TAIL'),
      ...pair('b', 'y'.repeat(1500)),
      { role: 'user', content: 'u2' },
      { role: 'user', content: 'u3' },
      { role: 'user', content: 'u4' }
    ]
    const result = pruneToolResultsInMemory(raw, { contextBudgetTokens: 1400 })
    expect(result.softTrimmedCount).toBe(1)
    expect(result.messages[2].content).toContain('TAIL')
    expect(result.messages[4]).toEqual(raw[4])
  })

  it('clears only as many old reads as necessary and retains memory write receipts', () => {
    const raw: OpenAiChatMessage[] = [
      { role: 'user', content: 'old' },
      ...pair('r', 's'.repeat(300), 'memory_write'),
      ...pair('a', 'x'.repeat(800)),
      ...pair('b', 'y'.repeat(800)),
      { role: 'user', content: 'u2' },
      { role: 'user', content: 'u3' },
      { role: 'user', content: 'latest' }
    ]
    const result = pruneToolResultsInMemory(raw, { contextBudgetTokens: 1000 })
    expect(result.hardClearedCount).toBe(1)
    expect(result.messages[2]).toEqual(raw[2])
    expect(result.messages[4].content).not.toBe(raw[4].content)
    expect(result.messages.slice(5)).toEqual(raw.slice(5))
  })

  it('bounds an oversized current result while keeping the question, small receipt and original transcript', () => {
    const large = 'START' + '项目进度'.repeat(15_000) + 'END'
    const raw: OpenAiChatMessage[] = [
      { role: 'system', content: 'rules' },
      { role: 'user', content: '完整保留我的输入' },
      ...pair('receipt', '{"ok":true}', 'memory_write'),
      ...pair('huge', large)
    ]
    const projection = pruneToolResultsInMemory(raw, { contextBudgetTokens: 500 })
    expect(estimateMessagesTokens(projection.messages)).toBeLessThanOrEqual(500)
    expect(projection.messages.slice(0, -1)).toEqual(raw.slice(0, -1))
    expect(projection.messages.at(-1)?.content).toMatch(/^START.*裁剪.*END$/s)
    expect(raw.at(-1)?.content).toBe(large)
    expect(stripInternalMessageFields(projection.messages).at(-1)).toMatchObject({ tool_call_id: 'huge' })
  })

  it('leaves a user prompt unchanged even when it cannot fit alone', () => {
    const raw: OpenAiChatMessage[] = [{ role: 'user', content: '重要'.repeat(300) }]
    expect(pruneToolResultsInMemory(raw, { contextBudgetTokens: 50 }).messages).toEqual(raw)
  })

  it('retains most of a current ASCII result when only slightly over budget', () => {
    const raw: OpenAiChatMessage[] = [
      { role: 'user', content: 'inspect' },
      ...pair('read', 'a'.repeat(4000))
    ]
    const { messages } = pruneToolResultsInMemory(raw, { contextBudgetTokens: 1000 })
    expect(estimateMessagesTokens(messages)).toBeLessThanOrEqual(1000)
    expect(messages.at(-1)?.content?.length).toBeGreaterThan(3500)
  })

  it('checks the actual size of mixed-language excerpts and preserves the smaller result', () => {
    const raw: OpenAiChatMessage[] = [
      { role: 'user', content: 'inspect' },
      ...pair('small', 'a'.repeat(1000)),
      ...pair('mixed', '进度'.repeat(500) + 'x'.repeat(12000) + '交付'.repeat(500))
    ]
    const { messages } = pruneToolResultsInMemory(raw, { contextBudgetTokens: 750 })
    expect(estimateMessagesTokens(messages)).toBeLessThanOrEqual(750)
    expect(messages[2]).toEqual(raw[2])
    expect(messages[4].content).toMatch(/^进度.*裁剪.*交付$/s)
  })

  it('estimates image_url parts as fixed tokens instead of base64 text length and keeps multimodal user messages intact', () => {
    expect(IMAGE_PART_ESTIMATED_TOKENS).toBe(1000)
    const bigBase64 = 'A'.repeat(500_000)
    const multimodalUser: OpenAiChatMessage = {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${bigBase64}` } },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${bigBase64}` } }
      ]
    }
    const raw: OpenAiChatMessage[] = [
      multimodalUser,
      ...pair('read', 'z'.repeat(4000)),
      { role: 'user', content: 'u2' },
      { role: 'user', content: 'u3' },
      { role: 'user', content: 'u4' }
    ]

    const tokens = estimateMessagesTokens([multimodalUser])
    expect(tokens).toBeGreaterThanOrEqual(2000)
    expect(tokens).toBeLessThan(2100)

    const pruned = pruneToolResultsInMemory(raw, { contextBudgetTokens: 1500 })
    expect(pruned.messages[0]).toEqual(multimodalUser)
    expect(pruned.messages[2].content).not.toBe(raw[2].content)
  })

  it('handles multimodal assistant content in sanitizeToolPairs without crashing', () => {
    const withParts: OpenAiChatMessage = {
      role: 'assistant',
      content: [{ type: 'text', text: 'kept' }],
      tool_calls: []
    }
    const emptyParts: OpenAiChatMessage = {
      role: 'assistant',
      content: [],
      tool_calls: []
    }
    expect(sanitizeToolPairs([withParts, emptyParts])).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'kept' }] }
    ])
  })
})
