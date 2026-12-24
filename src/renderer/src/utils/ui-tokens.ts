import { t } from '../../../shared/i18n'
import { TOOL_LABELS } from '../../../shared/agents'
import { SESSION_STATUS_LABELS } from '../../../shared/session-status'
import type { SessionStatus, TaskPriority, TaskSourceKind, ToolType } from '../../../shared/types'

export const BOARD_HEADER_HEIGHT = 44
export const GROUP_HEADER_HEIGHT = 40
export const TASK_ROW_HEIGHT = 40
export const CARD_GAP_PX = 12

export interface StatusMeta {
  label: string
  description: string
  bg: string
  text: string
  dot: string
  border: string
  dashed?: boolean
}

export const STATUS_META: Record<SessionStatus, StatusMeta> = {
  answering: {
    get label() { return t(SESSION_STATUS_LABELS.answering) },
    get description() { return t('智能体正在执行回复') },
    bg: '#EBF3FF',
    text: '#1D4ED8',
    dot: '#2563EB',
    border: '#BFDBFE'
  },
  questioning: {
    get label() { return t(SESSION_STATUS_LABELS.questioning) },
    get description() { return t('智能体正在反问，等待你的确认') },
    bg: '#FFF2E5',
    text: '#C2410C',
    dot: '#EA580C',
    border: '#FDBA74'
  },
  answered: {
    get label() { return t(SESSION_STATUS_LABELS.answered) },
    get description() { return t('智能体已回复，等待人工核对并验收完成') },
    bg: '#FFFBEB',
    text: '#B45309',
    dot: '#D97706',
    border: '#FCD34D'
  },
  completed: {
    get label() { return t(SESSION_STATUS_LABELS.completed) },
    get description() { return t('任务已验收完成') },
    bg: '#ECFDF3',
    text: '#15803D',
    dot: '#16A34A',
    border: '#A7F3D0'
  },
  cancelled: {
    get label() { return t(SESSION_STATUS_LABELS.cancelled) },
    get description() { return t('任务或会话已中止取消') },
    bg: '#FAF1F3',
    text: '#883B4A',
    dot: '#B05A6B',
    border: '#E8C5CD'
  },
  error: {
    get label() { return t(SESSION_STATUS_LABELS.error) },
    get description() { return t('执行过程中发生错误，需排查') },
    bg: '#FEECEC',
    text: '#C62828',
    dot: '#DC2626',
    border: '#FCA5A5'
  },
  unlinked: {
    get label() { return t(SESSION_STATUS_LABELS.unlinked) },
    get description() { return t('尚未关联本地智能体会话') },
    bg: '#F8FAFC',
    text: '#64748B',
    dot: '#94A3B8',
    border: '#CBD5E1',
    dashed: true
  }
}

export interface ToolMeta {
  label: string
  shortLabel: string
  bg: string
  text: string
  border: string
}

export const TOOL_META: Record<ToolType, ToolMeta> = {
  codex: {
    label: TOOL_LABELS.codex,
    shortLabel: 'Codex',
    bg: '#F0F1F5',
    text: '#1F2329',
    border: '#D5D8E0'
  },
  antigravity: {
    label: TOOL_LABELS.antigravity,
    shortLabel: 'AGY Client',
    bg: '#F2ECFF',
    text: '#5B34B2',
    border: '#DDD0FB'
  },
  agy: {
    label: TOOL_LABELS.agy,
    shortLabel: 'AGY CLI',
    bg: '#ECFEFF',
    text: '#0E7490',
    border: '#A5F3FC'
  },
  opencode: {
    label: TOOL_LABELS.opencode,
    shortLabel: 'OpenCode',
    bg: '#EBF5FF',
    text: '#1D4ED8',
    border: '#BFDBFE'
  },
  'claude-code': {
    label: TOOL_LABELS['claude-code'],
    shortLabel: 'Claude',
    bg: '#FFF2EB',
    text: '#B44B1A',
    border: '#FAD2BE'
  },
  'deepseek-harness': {
    label: TOOL_LABELS['deepseek-harness'],
    shortLabel: 'DSH',
    bg: '#EEF2FF',
    text: '#3730A3',
    border: '#C7D2FE'
  }
}

export interface TagFilterMeta {
  label: string
  shortLabel: string
  bg: string
  text: string
  dot: string
  border: string
}

export const PRIORITY_META: Record<TaskPriority, TagFilterMeta> = {
  P0: {
    label: 'P0',
    shortLabel: 'P0',
    bg: '#FEF2F2',
    text: '#B91C1C',
    dot: '#EF4444',
    border: '#FECACA'
  },
  P1: {
    label: 'P1',
    shortLabel: 'P1',
    bg: '#EEF2FF',
    text: '#3730A3',
    dot: '#4F46E5',
    border: '#C7D2FE'
  },
  P2: {
    label: 'P2',
    shortLabel: 'P2',
    bg: '#F5F5F4',
    text: '#57534E',
    dot: '#78716C',
    border: '#D6D3D1'
  }
}

export interface TaskSourceMeta {
  label: string
  shortLabel: string
  bg: string
  text: string
  dot: string
  border: string
}

export const TASK_SOURCE_META: Record<TaskSourceKind, TaskSourceMeta> = {
  github: {
    label: 'GitHub',
    shortLabel: 'GitHub',
    bg: '#F1F5F9',
    text: '#0F172A',
    dot: '#334155',
    border: '#CBD5E1'
  },
  gitlab: {
    label: 'GitLab',
    shortLabel: 'GitLab',
    bg: '#FFF7ED',
    text: '#C2410C',
    dot: '#EA580C',
    border: '#FDBA74'
  },
  manual: {
    get label() { return t('手动') },
    get shortLabel() { return t('手动') },
    bg: '#FFFFFF',
    text: '#475569',
    dot: '#64748B',
    border: '#CBD5E1'
  }
}

const LLM_CONFIG_ERROR_RE = /密钥|提供商|API Key|模型|provider|model|401|403/i

/** True when an LLM error message indicates missing/invalid provider credentials or model config. */
export function isLlmConfigError(message: string): boolean {
  return LLM_CONFIG_ERROR_RE.test(message)
}
