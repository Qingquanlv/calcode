import { afterEach, describe, expect, it } from 'vitest'
import { formatCliToolLabel, TOOL_LABELS } from '../src/shared/agents'
import { initializeLanguage, setLanguagePreference } from '../src/shared/i18n'
import { TOOL_META } from '../src/renderer/src/utils/ui-tokens'
import { buildLaunchAction } from '../src/main/services/native-launcher'
import { agyChatError } from '../src/main/services/cli-chat-transport'

afterEach(() => initializeLanguage('system', 'zh-CN'))

describe('AGY Client / AGY CLI unified naming', () => {
  it('exposes AGY Client and AGY CLI across TOOL_LABELS and TOOL_META', () => {
    expect(TOOL_LABELS.antigravity).toBe('AGY Client')
    expect(TOOL_LABELS.agy).toBe('AGY CLI')
    expect(TOOL_META.antigravity.label).toBe('AGY Client')
    expect(TOOL_META.antigravity.shortLabel).toBe('AGY Client')
    expect(TOOL_META.agy.label).toBe('AGY CLI')
    expect(TOOL_META.agy.shortLabel).toBe('AGY CLI')
  })

  it('formats CLI-facing tool labels without duplicating a trailing CLI suffix', () => {
    expect(formatCliToolLabel('agy')).toBe('AGY CLI')
    expect(formatCliToolLabel('codex')).toBe('Codex CLI')
    expect(formatCliToolLabel('claude-code')).toBe('Claude Code CLI')
    expect(formatCliToolLabel('opencode')).toBe('OpenCode CLI')
    expect(formatCliToolLabel('deepseek-harness')).toBe('DeepSeek Harness CLI')
  })

  it('uses AGY Client and AGY CLI consistently in launcher toasts and error messages across locales', () => {
    const zhLaunch = buildLaunchAction({
      tool: 'antigravity',
      sessionId: 'conv-1',
      sessionTitle: 'Demo'
    })
    expect(zhLaunch.kind).toBe('url')
    if (zhLaunch.kind === 'url') {
      expect(zhLaunch.toastMessage).toContain('AGY Client')
      expect(zhLaunch.toastMessage).not.toContain('Antigravity')
      // Native macOS app and URL scheme remain unchanged
      expect(zhLaunch.url).toBe('antigravity://conversation/conv-1')
      expect(zhLaunch.fallbackApp).toBe('Antigravity')
    }
    expect(agyChatError(1, false)).toContain('AGY CLI')
    expect(agyChatError(2, false, 'Error: bad flag')).toBe('AGY CLI 回复已中断（exit 2）：Error: bad flag')

    setLanguagePreference('en')
    const enLaunch = buildLaunchAction({
      tool: 'antigravity',
      sessionId: 'conv-1',
      sessionTitle: 'Demo'
    })
    expect(enLaunch.kind).toBe('url')
    if (enLaunch.kind === 'url') {
      expect(enLaunch.toastMessage).toContain('AGY Client')
      expect(enLaunch.toastMessage).not.toContain('Antigravity')
    }
    expect(agyChatError(1, false)).toContain('AGY CLI')
    expect(agyChatError(2, false, 'Error: bad flag')).toBe('AGY CLI reply interrupted (exit 2): Error: bad flag')
  })
})
