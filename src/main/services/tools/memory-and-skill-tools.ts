import { t } from '../../../shared/i18n'
import { CHAT_SKILLS } from '../../../shared/chat-commands'
import { getSkillDefinition } from '../calcode-skills'
import { discoverExecutionSkills, stripExecutionSkillPaths } from '../execution-skill-discovery'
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
      name: 'list_execution_skills',
      description:
        '查询本机与指定项目已安装的执行技能（如 pstack:poteto-mode、superpowers:*、tdd）。仅在用户明确提到要使用特定技能/Playbook 或询问可用技能时调用；用户未提技能名时，建单请省略 executionSkill 以继承项目默认。',
      parameters: {
        type: 'object',
        properties: {
          projectId: {
            type: 'string',
            description: '可选，本地项目 ID（用于一并扫描该项目目录下的 .agents/skills 与 .claude/skills）'
          },
          query: {
            type: 'string',
            description: '可选，按技能 ID/名称/描述关键词过滤'
          }
        }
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
          title: { type: 'string', description: '可选的单行记忆标题' },
          content: {
            type: 'string',
            description: '精炼的 Markdown 内容。长期记忆先交用户审批，明确要求记住的原文可直接保存。'
          },
          mode: {
            type: 'string',
            enum: ['append', 'replace'],
            description: '默认 append（追加去重）。仅 daily 支持 replace，须先读完整原文。'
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
    case 'list_execution_skills':
      return args.query
        ? t('查询执行技能「{0}」', clipText(String(args.query), 16))
        : t('查询可用执行技能')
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

// A tool call cannot supply its own evidence of consent. Only an unambiguous,
// verbatim command in this turn may bypass review, including the proposed title.
function confirmedMemoryText(message: string | undefined, title: string, content: string): boolean {
  if (!message) return false
  const command = message.trim().match(/^(?:请?(?:记住|记下|保存到长期记忆)|(?:please\s+)?remember\b)\s*[:：]?\s*(.+)$/iu)
  if (!command) return false
  const literal = command[1].trim().replace(/[。.]$/, '')
  if (/[?？]/.test(literal)) return false
  const value = content.replace(/[。.]$/, '')
  return literal === value || (title !== '' && (literal === `${title}: ${value}` || literal === `${title}：${value}`))
}

function executeMemoryTool(
  name: string,
  args: Record<string, unknown>,
  store: MemoryStore,
  nowMs: number,
  message: ToolExecutionContext['userMessage']
): { ok: boolean; result: unknown } {
  const fail = (error: string) => ({ ok: false, result: { error } })
  if (name === 'memory_search') {
    const query = String(args.query ?? '')
    const hits = store.searchMemory(query, Number(args.limit) || 10, nowMs)
    return { ok: true, result: { query, total: hits.length, hits } }
  }

  if (name === 'memory_get') {
    if (typeof args.path !== 'string') return fail('请指定要读取的记忆文件')
    const result = store.readMemoryFile(args.path, nowMs)
    return { ok: result.ok, result }
  }

  if (name !== 'memory_write') return fail('不支持此记忆工具')
  const { target, content, mode, dateStr } = args
  if (target !== 'memory' && target !== 'user' && target !== 'daily') {
    return fail('target 必须为 memory、user 或 daily 之一')
  }
  if (typeof content !== 'string' || !content.trim()) return fail('记忆内容不能为空')
  if (mode !== undefined && mode !== 'append' && mode !== 'replace') return fail('mode 必须为 append 或 replace')
  if (dateStr !== undefined && (typeof dateStr !== 'string' || target !== 'daily')) {
    return fail('仅 daily 可指定 YYYY-MM-DD 格式的日期')
  }
  if (target === 'memory' || target === 'user') {
    if (mode === 'replace') return fail(t('请在记忆编辑器中确认全文替换'))
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    const confirmed = confirmedMemoryText(message?.content, title, content.trim())
    if (!store.hasMetadataCache()) {
      if (!confirmed) return fail(t('未初始化记忆元数据存储'))
      const result = store.writeMemory({ target, content, mode, nowMs })
      return { ok: result.ok, result }
    }
    try {
      const tracked = store.proposeOrWriteTrackedMemory({
        target,
        title: title && (!confirmed || message?.content.includes(title)) ? title : content.trim().split('\n')[0].slice(0, 24),
        content: content.trim(),
        provenance: confirmed ? 'user_confirmed' : 'agent_candidate',
        explicitUserCommand: confirmed,
        userQuote: confirmed ? message?.content : null,
        sourceMessageId: message?.id,
        sourceThreadId: message?.threadId,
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

  if (name === 'list_execution_skills') {
    const projectId = typeof rawArgs.projectId === 'string' && rawArgs.projectId.trim()
      ? rawArgs.projectId.trim()
      : null
    const project = projectId ? ctx.cache.getProjectById(projectId) : null
    const query = typeof rawArgs.query === 'string' ? rawArgs.query.trim().toLowerCase() : ''
    const all = discoverExecutionSkills({ projectRootPath: project?.rootPath ?? null }).map(
      stripExecutionSkillPaths
    )
    const filtered = query
      ? all.filter((s) =>
          `${s.id} ${s.name} ${s.description}`.toLowerCase().includes(query)
        )
      : all
    return {
      ok: true,
      result: {
        projectId,
        projectDefaultSkill: project?.executionSkill ?? null,
        total: filtered.length,
        skills: filtered.slice(0, 60)
      }
    }
  }

  if (name === 'memory_search' || name === 'memory_get' || name === 'memory_write') {
    if (!ctx.memoryStore) return { ok: false, result: { error: '当前未启用本地长期记忆存储' } }
    return executeMemoryTool(name, rawArgs, ctx.memoryStore, ctx.nowMs, ctx.userMessage)
  }

  return { ok: false, result: { error: `未知记忆/技能工具: ${name}` } }
}
