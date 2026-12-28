import { CHAT_SKILLS } from '../../shared/chat-commands'
import { t } from '../../shared/i18n'
import type { TaskChatActiveSkill } from '../../shared/types'

export type BuiltinSkillId = Exclude<TaskChatActiveSkill, 'general'>

export interface CalCodeSkillDefinition {
  id: BuiltinSkillId
  slash: string
  aliases: readonly string[]
  label: (typeof CHAT_SKILLS)[BuiltinSkillId]['label']
  description: string
  instructions: string
}

export interface ParsedSlashSkill {
  skill: BuiltinSkillId
  label: string
  cleanedText: string
}

/**
 * Core multi-agent parallel workflow semantics ALWAYS injected into "主会话".
 * Prevents mechanical calendar-vs-reply arithmetic and enforces evidence-first reasoning.
 */
export const CORE_MULTI_AGENT_DOMAIN_RULES = [
  '【多 Agent 并行工作流核心常识】',
  '优先排查「反问中」和「已报错」。「回答中」表示正在执行，「已回答」表示仍需人工验收。只有「已完成」才算闭环，「已取消」表示已终止。',
  '计划时段可并行。严禁机械做减法，用最后回复与计划结束的时间差断言提前完成。结合实际产出、waitingForHumanMinutes 和逾期情况判断。',
  '判断项目进展或阻塞前用 get_session_turns 查原话。排期或改动日程前用 list_calendar_events 查目标时段。',
  '使用 Markdown，结论在前。引用任务时保留原标题，便于定位。'
].join('\n')

const CALCODE_SKILL_CATALOG: ReadonlyArray<CalCodeSkillDefinition> = [
  {
    ...CHAT_SKILLS.summary,
    instructions: [
      '【Skill：参谋长总结与复盘（Retro Improvement · gstack × Matt Pocock 融合版）】',
      '目标：用硬数据刺穿体感、将卡顿与返工归因到工作流系统缺陷（Harness），输出可落地的提效改进实验；严禁写机械流水账、空洞套话，或把普通业务待办清单当成提效建议。',
      '',
      '调研步骤（必须先取证）：',
      '1. 调用 `get_dashboard_metrics`（按用户关注时段传 `yesterday` / `today` / `week`）获取与效能看板一致的流效率、人工等待、反问阻塞、高轮次返工、未启动计数与最近复盘记录，并配合 `list_tasks` 获取明细；若涉及排期与空档对照，补充调用 `list_calendar_events`。',
      '2. 对所有 `questioning`（反问中）、`error`（已报错），以及高轮返工或关键 `answered` / `answering` 任务，**主动调用 `get_session_turns`** 读取真实对话，拿到实质卡点与环境/边界摩擦证据后再下结论。',
      '',
      '强制输出结构（硬数据先行、聚焦改机制）：',
      '1. **⚡ 效率诊断（一句话硬结论）**：直接点明吞吐（已完成 vs 待验收 vs 未启动，不统计已取消任务）、流效率、峰值并行与唯一核心瓶颈，附 1–2 条值得固化的 **Keep** 做法。',
      '2. **🚨 当前优先介入（Action Required）**：仅列出当下立刻能解堵或闭环的高杠杆动作——反问中/报错（卡在何处 + 建议决策）与已回答待验收（已等时长）。',
      '3. **🔥 摩擦成本账本**：按系统缺陷维度聚合（如「并发超载与撞车」「开工无边界/无验收清单」「环境认证或会话归属未预检」），用紧凑表格写出「摩擦类型 | 量化损耗 | 典型触发点 | 对应改造层」。',
      '4. **🧪 提效改进实验（最多 3 条 · 仅改机制，不列业务 Todo）**：每条标明杠杆层（`[节拍]` / `[拆解]` / `[环境]`）并给出 **怎么改 / 落到哪 / 下期量化验证靶点**；结尾主动询问是否按这些机制重整接下来日历（拆小超长块、限并行、插集中 Review 窗、补前置依赖）及将长期规矩通过 `memory_write` 写入长期记忆。'
    ].join('\n')
  },
  {
    ...CHAT_SKILLS.planning,
    instructions: [
      '【Skill：任务规划与时间盒排期（Time Blocking & Capacity Guard）】',
      '目标：基于真实日历空档与人类注意力带宽，制定现实、不过载、高杠杆的执行排期。',
      '',
      '执行步骤：',
      '1. 双源盘点（必须先调工具）：',
      '   - 调用 `list_tasks` 盘点当前未闭环任务（重点看 `questioning`、`error`、`answered` 已回答、以及超期/未开始项）。',
      '   - 调用 `list_calendar_events` 读取目标日期（如今天/明天/本周）的已有固定日程与真实空档。',
      '2. 优先级排序（Top 3 铁律，按杠杆率排）：',
      '   - **P0 解堵（最高杠杆）**：先处理 `反问中` / `已报错`，花 5–15 分钟给 AI 拍板，让后台算力立刻恢复运转。',
      '   - **P1 集中 Review 块**：将多个「已回答」任务合并进 30–60 分钟的「集中验收块」，避免碎片化切换上下文。',
      '   - **P2 深度攻坚 / 启动新 AI 任务**：把高认知任务安排在整块空档，并预留 15 分钟缓冲（Buffer）。',
      '3. 反过载与 Cut List（强制要求）：',
      '   - 明确指出当前日历中不合理的超长块（如 5–7 小时粗块）、过期残留块或人类时段冲突。',
      '   - 必须给出 **✂️ 刻意延后清单（Cut List）**：明确列出今天/明天先不排的低优项及理由，绝不硬塞。',
      '4. 落盘规则：',
      '   - 若用户已明确要求修改/写入日历（如“帮我排进明天上午”“改期”“删除”），先查空档后直接调用 `create/update/delete_calendar_event` 执行并汇报结果（支持一键撤销）。',
      '   - 若用户只是询问“怎么安排 / 给个建议”，先给出具体时间段方案 + Cut List，最后询问是否按此写入日历。'
    ].join('\n')
  },
  {
    ...CHAT_SKILLS.breakdown,
    instructions: [
      '【Skill：工作拆分（WBS · 面向多 Agent 并行协作）】',
      '目标：将模糊的大需求拆解为「单次会话可闭环、可独立验证」的原子任务（可归入同一标签），最大化 AI 并行效率并保护人类决策带宽。',
      '',
      '执行步骤：',
      '1. 先查现状：若涉及已有项目或相关任务，先调用 `list_tasks` 或 `search_sessions` 了解已有进展与上下文，避免重复拆解。',
      '2. 严格按以下规范拆分任务：',
      '   - 标题用动词写清交付物。创建日程时单独填写 projectName，有已确认的项目 ID 时传入 projectId。',
      '   - 每个任务标明执行模式：`🤖 AI 并行`（适合丢给 Codex / Claude / AGY CLI 后台执行）或 `👤 人类决策/验收`（需你亲自拍板、Review 或联调）。',
      '   - 每个任务给出合理时间盒（30–90 分钟；超过 2 小时的块必须继续拆细）、体量（XS / S / M / L）、前置依赖，以及一句可验证的完成标准（DoD）。',
      '3. 编排执行顺序：清晰划分 **关键路径（必须串行）** 与 **可并行批次（Batch 1 / Batch 2）**，指出哪些可以现在立刻同时开跑。',
      '标签主会话优先规则：核对目标、历史任务与共享文件交接，按集中验收时间倒排，调用 propose_tag_plan 一次提交整组草案；等待卡片确认，不得另行创建。仅在全局会话执行第 4 步。',
      '4. 落地收尾：如果用户明确要求写入日历，先查空档再直接创建；否则在结尾给出一句具体的下一步提议（例如是否将 Batch 1 写入日历）。'
    ].join('\n')
  }
]

const SKILL_BY_ID = new Map<BuiltinSkillId, CalCodeSkillDefinition>(
  CALCODE_SKILL_CATALOG.map((s) => [s.id, s])
)

const SLASH_RULES: Array<{ pattern: RegExp; skill: BuiltinSkillId }> = CALCODE_SKILL_CATALOG.map(
  (s) => {
    const tokens = [s.slash, ...s.aliases]
      .map((t) => t.replace(/^\/+/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|')
    return {
      skill: s.id,
      pattern: new RegExp(`^/(?:${tokens})(?:\\s+|$)`, 'i')
    }
  }
)

/**
 * Parses an explicit leading slash command (e.g. "/总结 今天进展").
 * Returns null for normal natural-language prompts so the model decides autonomously
 * whether to call the `load_skill` tool (progressive disclosure).
 */
export function parseExplicitSlashSkill(rawText: string): ParsedSlashSkill | null {
  const trimmed = rawText.trim()
  for (const rule of SLASH_RULES) {
    if (rule.pattern.test(trimmed)) {
      const stripped = trimmed.replace(rule.pattern, '').trim()
      const label = t(SKILL_BY_ID.get(rule.skill)!.label)
      return {
        skill: rule.skill,
        label,
        cleanedText: stripped || t('请执行「{0}」', label)
      }
    }
  }
  return null
}

/**
 * Compact progressive-disclosure index injected into the system prompt so the model
 * knows what Skills exist and calls `load_skill` on demand without bloating context.
 */
export function buildAvailableSkillsCatalogPrompt(): string {
  return [
    '【可用专业 Skill（按需调用 load_skill 工具读取，参数示例 {"skill":"planning"}）】',
    '当用户请求符合以下某项专业工作流时，请**先调用 `load_skill` 工具加载对应 Skill 的完整规范**，再按其步骤与结构执行（简单问答或单项直接修改日历无需加载）：',
    ...CALCODE_SKILL_CATALOG.map((s) => `- \`${s.id}\` (${s.slash} · ${s.label})：${s.description}`)
  ].join('\n')
}

export function getSkillDefinition(skillId: string): CalCodeSkillDefinition | null {
  return SKILL_BY_ID.get(skillId as BuiltinSkillId) ?? null
}

export function getSkillInstructionBlock(skill: TaskChatActiveSkill): string {
  if (skill === 'general') return ''
  return SKILL_BY_ID.get(skill)?.instructions ?? ''
}
