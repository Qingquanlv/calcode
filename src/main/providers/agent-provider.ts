import type { RuntimePlatform } from '../../shared/platform'
import type {
  AgentEffortLevel,
  AgentLauncherTool,
  OpenNativeAppRequest,
  TaskChatImageMimeType,
  ToolType
} from '../../shared/types'
import type { AgentAdapter } from '../adapters/types'

export interface DesktopAppSpec {
  appNames: string[]
  bundleIds: string[]
  urlSchemes?: string[]
  aliasAppNames?: string[]
}

export interface AgentLaunchCommandInput {
  tool: AgentLauncherTool
  title: string
  prompt: string
  systemPrompt?: string | null
  cwd?: string | null
  model?: string | null
  effort?: AgentEffortLevel | null
  predefinedUuid?: string
  extraWritableDirs?: string[]
}

export interface AgentLaunchCommandSpec {
  args: string[]
  stdinPayload: string
}

export interface AgentResumeCommandInput {
  sessionId: string
  text: string
  cwd: string
  extraWritableDirs?: string[]
  images?: ReadonlyArray<AgentChatImageInput>
}

export interface AgentChatImageInput {
  path: string
  name: string
  mimeType: TaskChatImageMimeType
  base64?: string
}

export interface AgentChatCommandInput {
  model?: string
  effort?: AgentEffortLevel | null
  prompt: string
  images?: ReadonlyArray<AgentChatImageInput>
}

export interface AgentChatCommandSpec {
  args: string[]
  stdinPayload: string
}

export interface AgentStdoutParseResult {
  text: string
  promptTokens?: number
  errorText?: string
}

export type AgentLaunchPlan =
  | {
      kind: 'url'
      url: string
      fallbackApp?: string
      copyTitle: boolean
      toastMessage?: string
    }
  | {
      kind: 'iterm'
      command: string
      copyTitle: false
      toastMessage?: string
    }
  | {
      kind: 'terminal'
      command: string
      copyTitle: false
      toastMessage?: string
    }
  | {
      kind: 'app'
      appName: string
      copyTitle: boolean
      toastMessage?: string
    }

export interface AgentProvider {
  readonly tool: ToolType
  readonly label: string
  readonly defaultCliCommand: string
  readonly supportsCliLaunch: boolean
  /** True when CalCode can launch & resume task sessions (CLI or official desktop Sidecar bridge). Defaults to `supportsCliLaunch`. */
  readonly supportsTaskLaunch?: boolean
  readonly supportsDesktopApp: boolean
  readonly desktopAppSpec?: DesktopAppSpec
  /** Read-only local session scanner (reuses existing src/main/adapters/*). */
  createAdapter: () => AgentAdapter
  /** CLI launch/resume/chat command builders (undefined for desktop-only providers like `antigravity`). */
  buildLaunchCommand?: (input: AgentLaunchCommandInput) => AgentLaunchCommandSpec
  buildResumeCommand?: (input: AgentResumeCommandInput) => AgentLaunchCommandSpec
  /** Preserves #130 multimodal image attachments for Codex (`-i`), Claude Code (`stream-json` base64), and OpenCode (`-f`). */
  buildChatCommand?: (input: AgentChatCommandInput) => AgentChatCommandSpec
  parseSessionIdFromLine?: (line: string) => string | null
  parseStdout?: (stdout: string, options?: { claudeStreamJson?: boolean }) => AgentStdoutParseResult
  extractStreamDelta?: (rawLine: string) => string
  /** Preserves #127 pre-resolved Claude Desktop fork redirect via `req`. */
  buildNativeLaunchPlan: (
    req: OpenNativeAppRequest,
    customCommand?: string,
    platformOverride?: RuntimePlatform
  ) => AgentLaunchPlan
}
