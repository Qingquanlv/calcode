import { t } from '../../../shared/i18n'
import { CHAT_SKILLS } from '../../../shared/chat-commands'
import { getSkillDefinition } from '../calcode-skills'
import type { MemoryStore } from '../memory-store'
import type { OpenAiToolDefinition } from '../openai-client'
import { clipText, type ToolExecutionContext } from './tool-context'

export const MEMORY_AND_SKILL_TOOL_DEFINITIONS: OpenAiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'load_skill',
      description:
        '按目录中的 ID 加载技能步骤与输出规范。',
      parameters: {
        type: 'object',
        properties: {
          skill: {
            type: 'string',
            enum: Object.keys(CHAT_SKILLS),
            description: '目录中的技能 ID，例如 planning'
          }
        },
        required: ['skill']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_search',
      description:
        '检索 MEMORY.md、USER.md 与最近 30 份日志。用 memory_get 读取命中行或指定更早日期。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '检索关键词（支持中文短词、项目名、决策主题；留空返回非空记忆概览）'
          },
          limit: {
            type: 'number',
            description: '最大返回条数，默认 10'
          }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_get',
      description: '读取指定本地记忆文件内容（MEMORY.md、USER.md 或 daily/YYYY-MM-DD.md）。',
      parameters: {
        type: 'object',
        properties: {
          path: {
            type: 'string',
            description: '相对路径，例如 MEMORY.md、USER.md 或 daily/2026-12-19.md'
          }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'memory_write',
      description:
        '将值得跨天/跨会话长期记住的高价值事实写入本地 Markdown 记忆：user=用户偏好习惯(USER.md)、memory=项目事实与决策(MEMORY.md)、daily=当日日志(daily/YYYY-MM-DD.md)。严禁写入密钥或临时查询流水账。',
      parameters: {
        type: 'object',
        properties: {
          target: {
            type: 'string',
            enum: ['memory', 'user', 'daily'],
            description: '目标记忆文件'
          },
          content: {
            type: 'string',
            description: '精炼的 Markdown 内容'
          },
          mode: {
            type: 'string',
            enum: ['append', 'replace'],
            description: '默认 append（追加去重）。replace 会覆盖全文，须先读完整原文。'
          },
          dateStr: {
            type: 'string',
            description: '仅 target=daily 时可选，格式 YYYY-MM-DD，默认今天'
          }
        },
        required: ['target', 'content']
      }
    }
  }
]

function readSkillId(args: Record<string, unknown>): string {
  const id = args.skill ?? args.skillId ?? args.skill_id ?? args.name ?? args.id
  return typeof id === 'string' ? id.trim().toLowerCase() : ''
}

export function formatMemoryAndSkillToolLabel(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case 'load_skill': {
      const def = getSkillDefinition(readSkillId(args))
      return def ? t('加载 Skill「{0}」', t(def.label)) : t('加载专业 Skill')
    }
    case 'memory_search':
      return args.query ? t('检索长期记忆「{0}」', clipText(String(args.query), 16)) : t('浏览长期记忆')
    case 'memory_get':
      return t('读取记忆文件 {0}', clipText(String(args.path ?? 'MEMORY.md'), 22))
    case 'memory_write': {
      const targetMap: Record<string, string> = {
        memory: 'MEMORY.md',
        user: 'USER.md',
        daily: t('每日记忆')
      }
      return t('写入长期记忆 ({0})', targetMap[String(args.target ?? 'daily')] ?? t('记忆'))
    }
    default:
      return t('调用 {0}', name)
  }
}

function executeMemoryTool(
  name: string,
  args: Record<string, unknown>,
  store: MemoryStore,
  nowMs: number
): { ok: boolean; result: unknown } {
  const fail = (error: string) => ({ ok: false, result: { error } })
  if (name === 'memory_search') {
    const query = String(args.query ?? '')
    const hits = store.searchMemory(query, Number(args.limit) || 10)
    return { ok: true, result: { query, total: hits.length, hits } }
  }

  if (name === 'memory_get') {
    if (typeof args.path !== 'string') return fail('请指定要读取的记忆文件')
    const result = store.readMemoryFile(args.path)
    return { ok: result.ok, result }
  }

  if (name !== 'memory_write') return fail('不支持此记忆工具')
  const { target, content, mode, dateStr, title, explicitUserCommand, userQuote } = args
  if (target !== 'memory' && target !== 'user' && target !== 'daily') {
    return fail('target 必须为 memory、user 或 daily 之一')
  }
  if (typeof content !== 'string' || !content.trim()) return fail('记忆内容不能为空')
  if (mode !== undefined && mode !== 'append' && mode !== 'replace') return fail('mode 必须为 append 或 replace')
  if (dateStr !== undefined && (typeof dateStr !== 'string' || target !== 'daily')) {
    return fail('仅 daily 可指定 YYYY-MM-DD 格式的日期')
  }
  if (store.hasMetadataCache() && (target === 'memory' || target === 'user')) {
    try {
      const tracked = store.proposeOrWriteTrackedMemory({
        target,
        title: typeof title === 'string' && title.trim() ? title.trim() : content.trim().slice(0, 24),
        content: content.trim(),
        provenance: explicitUserCommand === true ? 'user_confirmed' : 'agent_candidate',
        explicitUserCommand: explicitUserCommand === true,
        userQuote: typeof userQuote === 'string' ? userQuote : null,
        nowMs
      })
      return { ok: tracked.ok, result: tracked }
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err))
    }
  }
  const result = store.writeMemory({ target, content, mode, dateStr, nowMs })
  return { ok: result.ok, result }
}

export function executeMemoryAndSkillTool(
  name: string,
  rawArgs: Record<string, unknown>,
  ctx: ToolExecutionContext
): { ok: boolean; result: unknown } {
  if (name === 'load_skill') {
    const skillId = readSkillId(rawArgs)
    const def = getSkillDefinition(skillId)
    if (!def) {
      return {
        ok: false,
        result: {
          error: `未知 Skill「${skillId}」，请传入 {"skill":"planning"}，支持：${Object.keys(CHAT_SKILLS).join("、")}`
        }
      }
    }
    ctx.loadedSkill = def.id
    ctx.onSkillLoaded?.(def.id)
    return {
      ok: true,
      result: {
        skill: def.id,
        label: def.label,
        slash: def.slash,
        instructions: def.instructions
      }
    }
  }

  if (name === 'memory_search' || name === 'memory_get' || name === 'memory_write') {
    if (!ctx.memoryStore) return { ok: false, result: { error: '当前未启用本地长期记忆存储' } }
    return executeMemoryTool(name, rawArgs, ctx.memoryStore, ctx.nowMs)
  }

  return { ok: false, result: { error: `未知记忆/技能工具: ${name}` } }
}
