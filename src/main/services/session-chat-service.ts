import { t } from '../../shared/i18n'
import {
  DEFAULT_CLI_BY_TOOL,
  formatCliToolLabel,
  formatCodexActiveWriterError,
  isAgentLauncherTool,
  isCodexActiveWriterConflict,
  TOOL_LABELS,
  sessionKey
} from '../../shared/agents'
import { parseRemoteSessionId } from '../../shared/remote-worker-session'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { SessionChatStreamEvent, TaskChatImageAttachment, ToolType } from '../../shared/types'
import type { AppCacheDb } from '../db/app-cache'
import type { AgentChatImageInput } from '../providers/agent-provider'
import {
  getDefaultAgentRegistry,
  type AgentProviderRegistry
} from '../providers/agent-registry'
import { isTransientCliError, type FirstTurnOutcome } from './agent-launcher-service'
import {
  MAX_CHAT_IMAGES_PER_MESSAGE,
  type ChatAttachmentStore
} from './chat-attachment-store'
import { agyChatError } from './cli-chat-transport'
import {
  buildCliEnv,
  buildSpawnInvocation,
  isDesktopAppInstalled,
  resolveExecutable,
  sendSignalToChild
} from './cli-runtime'
import { buildAgyClientRunnerInvocation } from './antigravity-client-bridge'
import type { DetachedCliRunner, DetachedRunHandle } from './detached-cli-runner'
import { redactSecrets } from './secret-redaction'
import type { SettingsStore } from './settings-store'
import { ensureTagSharedDir } from './tag-shared-dir'

const DEFAULT_RESUME_IDLE_TIMEOUT_MS = 10 * 60_000
const MAX_STDERR_BYTES = 2048
const IMAGE_ONLY_FALLBACK_PROMPT = '请查看我附上的图片并回复。'
const CLAUDE_STREAM_EVENT_TYPES = new Set([
  'system',
  'assistant',
  'content_block_delta',
  'result',
  'user'
])

function formatGenericCliExitError(
  tool: ToolType,
  exitCode: number | null | undefined,
  stderrText: string
): string {
  if (tool === 'codex' && isCodexActiveWriterConflict(stderrText)) {
    return formatCodexActiveWriterError()
  }
  const authExpired =
    tool === 'claude-code' &&
    /authentication_failed|oauth.*expired|failed to authenticate|\b401\b/i.test(stderrText)
  if (authExpired) {
    return t('Claude Code 登录态已过期，请在终端执行 claude auth login 重新登录后重试')
  }
  return t('{0} 执行失败 (exit {1})，请检查原客户端', TOOL_LABELS[tool], exitCode ?? '—')
}

function createClaudeStreamLineHandler(
  emitChunk: (text: string) => void,
  hasEmittedOutput: () => boolean
) {
  let sawDelta = false
  let resultFailed = false
  let resultError = ''

  const handleLine = (rawLine: string): boolean => {
    const trimmed = rawLine.trim()
    if (!trimmed.startsWith('{')) return false
    let obj: Record<string, unknown>
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
      obj = parsed as Record<string, unknown>
    } catch {
      return false
    }
    if (typeof obj.type !== 'string' || !CLAUDE_STREAM_EVENT_TYPES.has(obj.type)) {
      return false
    }
    if (obj.type === 'content_block_delta') {
      const delta = obj.delta as Record<string, unknown> | undefined
      if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        sawDelta = true
        emitChunk(delta.text)
      }
      return true
    }
    if (obj.type === 'assistant') {
      if (!sawDelta) {
        const message = obj.message as Record<string, unknown> | undefined
        if (Array.isArray(message?.content)) {
          const text = message.content
            .map((block) => {
              if (!block || typeof block !== 'object') return ''
              const rec = block as Record<string, unknown>
              return rec.type === 'text' && typeof rec.text === 'string' ? rec.text : ''
            })
            .join('')
          if (text) emitChunk(text)
        }
      }
      sawDelta = false
      return true
    }
    if (obj.type === 'result') {
      if (obj.is_error === true) {
        resultFailed = true
        const msg =
          typeof obj.result === 'string' && obj.result.trim()
            ? obj.result.trim()
            : typeof obj.error === 'string' && obj.error.trim()
              ? obj.error.trim()
              : ''
        if (msg) resultError = msg
        return true
      }
      if (!hasEmittedOutput() && typeof obj.result === 'string' && obj.result) {
        emitChunk(obj.result)
      }
      return true
    }
    return true
  }

  return {
    handleLine,
    isFailed: () => resultFailed,
    getError: () => resultError
  }
}

function hasAntigravitySessionInRoot(rootDir: string, sessionId: string): boolean {
  return (
    existsSync(join(rootDir, 'conversations', `${sessionId}.db`)) ||
    existsSync(join(rootDir, 'brain', sessionId))
  )
}

/**
 * AGY Client (~/.gemini/antigravity) and AGY CLI (~/.gemini/antigravity-cli)
 * maintain separate local conversation stores. Conversations created in AGY Client
 * cannot be resumed directly via `agy --conversation <id>` unless imported into CLI storage.
 */
export function isAntigravityDesktopOnlySession(
  sessionId: string,
  roots?: { appDir?: string; cliDir?: string }
): boolean {
  if (!sessionId || sessionId.includes('/') || sessionId.includes('\\') || sessionId.includes('..')) {
    return false
  }
  const home = homedir()
  const appDir = roots?.appDir ?? join(home, '.gemini', 'antigravity')
  const cliDir = roots?.cliDir ?? join(home, '.gemini', 'antigravity-cli')
  return hasAntigravitySessionInRoot(appDir, sessionId) && !hasAntigravitySessionInRoot(cliDir, sessionId)
}

export type SessionChatTurnOrigin = 'automation' | 'manual_chat'

export interface RemoteWorkerChatTransport {
  sendMessage: (input: {
    workerId: string
    tool: ToolType
    nativeSessionId: string
    encodedSessionId: string
    text: string
    cwd: string
    origin?: SessionChatTurnOrigin
  }) => { ok: boolean; error?: string }
  cancelMessage: (tool: ToolType, encodedSessionId: string) => { ok: boolean }
  isSending: (tool: ToolType, encodedSessionId: string) => boolean
  waitForSendDone: (tool: ToolType, encodedSessionId: string, timeoutMs?: number) => Promise<boolean>
}

export interface SessionChatServiceDeps {
  cache?: AppCacheDb
  settingsStore: SettingsStore
  attachmentStore?: ChatAttachmentStore
  detachedRunner?: DetachedCliRunner
  agentRegistry?: AgentProviderRegistry
  remoteWorkerChat?: RemoteWorkerChatTransport
  tagSharedBaseDir?: string
  /** Idle watchdog window (reset on any stdout/stderr output). No hard total-duration cap. */
  idleTimeoutMs?: number
  onStream: (event: SessionChatStreamEvent) => void
  onTurnCompleted?: (
    tool: ToolType,
    sessionId: string,
    outcome: FirstTurnOutcome,
    origin: SessionChatTurnOrigin
  ) => void
  onTurnCancelled?: (tool: ToolType, sessionId: string) => void
}

/**
 * Safely resumes an existing Codex / Claude Code / OpenCode session by spawning
 * the official local CLI binary (same BYOS approach as Orca, zero token extraction).
 */
export class SessionChatService {
  private readonly deps: SessionChatServiceDeps
  private readonly agentRegistry: AgentProviderRegistry
  private readonly activeProcesses = new Map<string, ChildProcess>()
  private readonly activeDetachedRuns = new Map<string, { handle: DetachedRunHandle; disconnect: () => void }>()
  private readonly activeDonePromises = new Map<string, { promise: Promise<void>; resolve: () => void }>()
  private readonly cancelledProcesses = new WeakSet<ChildProcess>()
  private readonly cancelledRunIds = new Set<string>()

  constructor(deps: SessionChatServiceDeps) {
    this.deps = deps
    this.agentRegistry = deps.agentRegistry ?? getDefaultAgentRegistry()
  }

  private resolveBoundAutomation(tool: ToolType, sessionId: string) {
    if (!this.deps.cache) return null
    return this.deps.cache.listCalendarAutomationsForSession(tool, sessionId)[0] ?? null
  }

  private resolveBoundTagSharedDirs(tool: ToolType, sessionId: string): string[] {
    if (!this.deps.cache) return []
    const matched = this.deps.cache
      .listCalendarAutomationsForSession(tool, sessionId)
      .find((a) => Boolean(a.tagId))
    const tagId = matched?.tagId
    if (!tagId) return []
    try {
      return [ensureTagSharedDir(tagId, this.deps.tagSharedBaseDir)]
    } catch {
      return []
    }
  }

  isSending(tool: ToolType, sessionId: string): boolean {
    if (parseRemoteSessionId(sessionId) && this.deps.remoteWorkerChat) {
      return this.deps.remoteWorkerChat.isSending(tool, sessionId)
    }
    const key = sessionKey(tool, sessionId)
    return this.activeProcesses.has(key) || this.activeDetachedRuns.has(key)
  }

  /** Waits until an active follow-up CLI send finishes and removes itself from active tracking. */
  async waitForSendDone(tool: ToolType, sessionId: string, timeoutMs = 5_000): Promise<boolean> {
    if (parseRemoteSessionId(sessionId) && this.deps.remoteWorkerChat) {
      return this.deps.remoteWorkerChat.waitForSendDone(tool, sessionId, timeoutMs)
    }
    const key = sessionKey(tool, sessionId)
    const entry = this.activeDonePromises.get(key)
    if (!entry) return !this.activeProcesses.has(key) && !this.activeDetachedRuns.has(key)
    let timer: NodeJS.Timeout | null = null
    try {
      await Promise.race([
        entry.promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
    return !this.activeProcesses.has(key) && !this.activeDetachedRuns.has(key)
  }

  sendMessage(input: {
    tool: ToolType
    sessionId: string
    text: string
    cwd?: string
    attachedImages?: TaskChatImageAttachment[]
    origin?: SessionChatTurnOrigin
  }): { ok: boolean; error?: string } {
    const turnOrigin: SessionChatTurnOrigin = input.origin ?? 'manual_chat'
    const rawImages = Array.isArray(input.attachedImages) ? input.attachedImages : []
    if (rawImages.length > MAX_CHAT_IMAGES_PER_MESSAGE) {
      return { ok: false, error: t('单条消息最多附带 {0} 张图片', MAX_CHAT_IMAGES_PER_MESSAGE) }
    }
    const cleanText = input.text.trim()
    if (!cleanText && rawImages.length === 0) {
      return { ok: false, error: t('请输入要发送的消息') }
    }
    const effectiveText = cleanText || IMAGE_ONLY_FALLBACK_PROMPT

    if (!isAgentLauncherTool(input.tool)) {
      return {
        ok: false,
        error:
          input.tool === 'antigravity'
            ? t('该会话由 AGY Client 创建，无法通过 CLI 直接续写；请点击顶部「打开桌面端」继续对话')
            : t('{0} 保持只读展示以保证安全，请点击顶部「打开原生客户端」继续对话', TOOL_LABELS[input.tool] ?? String(input.tool))
      }
    }

    const parsedRemote = parseRemoteSessionId(input.sessionId)
    if (parsedRemote) {
      if (!this.deps.remoteWorkerChat) {
        return { ok: false, error: t('远程工作机服务未初始化') }
      }
      if (rawImages.length > 0) {
        return { ok: false, error: t('远程工作机会话暂不支持附带本地图片') }
      }
      const boundAuto = this.resolveBoundAutomation(input.tool, input.sessionId)
      const boundProject =
        boundAuto?.projectId && this.deps.cache
          ? (this.deps.cache.getProjectById(boundAuto.projectId) ?? null)
          : null
      const remoteCwd =
        input.cwd?.trim() ||
        boundAuto?.worktreePath?.trim() ||
        boundProject?.rootPath?.trim() ||
        boundAuto?.projectPath?.trim() ||
        '.'
      return this.deps.remoteWorkerChat.sendMessage({
        workerId: parsedRemote.workerId,
        tool: input.tool,
        nativeSessionId: parsedRemote.nativeSessionId,
        encodedSessionId: input.sessionId,
        text: effectiveText,
        cwd: remoteCwd,
        origin: turnOrigin
      })
    }

    const key = sessionKey(input.tool, input.sessionId)
    if (this.activeProcesses.has(key) || this.activeDetachedRuns.has(key)) {
      return { ok: false, error: t('当前会话已有消息正在发送中，请等待完成或先停止') }
    }

    const resolvedImages: AgentChatImageInput[] = []
    if (rawImages.length > 0) {
      if (!this.deps.attachmentStore) {
        return { ok: false, error: t('图片附件服务未初始化') }
      }
      for (const img of rawImages) {
        const absPath = this.deps.attachmentStore.resolveImagePath(img.storageName)
        if (!absPath) {
          return { ok: false, error: t('附带的图片文件已丢失或无效，请移除后重试') }
        }
        resolvedImages.push({
          path: absPath,
          name: redactSecrets(img.name || img.storageName),
          mimeType: img.mimeType
        })
      }
    }

    const settings = this.deps.settingsStore.getAgentSettings()
    const boundAuto = this.resolveBoundAutomation(input.tool, input.sessionId)
    const customAgyClientCmd =
      input.tool === 'antigravity' ? settings.agentCommands?.antigravity?.trim() : undefined

    if (input.tool === 'antigravity' && !boundAuto && !customAgyClientCmd) {
      return {
        ok: false,
        error: t('该会话由 AGY Client 创建，无法通过 CLI 直接续写；请点击顶部「打开桌面端」继续对话')
      }
    }

    const boundProject =
      boundAuto?.projectId && this.deps.cache
        ? (this.deps.cache.getProjectById(boundAuto.projectId) ?? null)
        : null
    const workingDir =
      input.cwd && existsSync(input.cwd)
        ? input.cwd
        : boundAuto?.worktreePath && existsSync(boundAuto.worktreePath)
          ? boundAuto.worktreePath
          : boundProject?.rootPath && existsSync(boundProject.rootPath)
            ? boundProject.rootPath
            : homedir()

    const provider = this.agentRegistry.require(input.tool)
    if (!provider.buildResumeCommand) {
      return {
        ok: false,
        error: t('{0} 保持只读展示以保证安全，请点击顶部「打开原生客户端」继续对话', TOOL_LABELS[input.tool] ?? String(input.tool))
      }
    }
    const extraWritableDirs = this.resolveBoundTagSharedDirs(input.tool, input.sessionId)
    if (resolvedImages.length > 0) {
      for (const img of resolvedImages) {
        const dir = dirname(img.path)
        if (!extraWritableDirs.includes(dir)) {
          extraWritableDirs.push(dir)
        }
      }
    }
    let commandSpec: { args: string[]; stdinPayload: string }
    try {
      commandSpec = provider.buildResumeCommand({
        sessionId: input.sessionId,
        text: effectiveText,
        cwd: workingDir,
        ...(extraWritableDirs.length > 0 ? { extraWritableDirs } : {}),
        ...(resolvedImages.length > 0 ? { images: resolvedImages } : {})
      })
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : t('发送失败') }
    }
    let executable: string
    let { args } = commandSpec
    const { stdinPayload } = commandSpec
    let extraEnv: NodeJS.ProcessEnv | undefined

    if (input.tool === 'antigravity') {
      if (boundProject?.name?.trim()) {
        args = [...args, '--project-name', boundProject.name.trim()]
      }
      if (customAgyClientCmd) {
        const resolved = resolveExecutable(customAgyClientCmd)
        if (!resolved) {
          return {
            ok: false,
            error: t('未检测到 {0}，请在「设置 → 智能体」检查路径配置', formatCliToolLabel(input.tool))
          }
        }
        executable = resolved
      } else {
        if (!isDesktopAppInstalled('antigravity')) {
          return {
            ok: false,
            error: t('未检测到 AGY Client 桌面应用，请先安装 Antigravity.app')
          }
        }
        const inv = buildAgyClientRunnerInvocation(args)
        executable = inv.executable
        args = inv.args
        extraEnv = inv.env
      }
    } else {
      const cmdName = settings.agentCommands?.[input.tool] || DEFAULT_CLI_BY_TOOL[input.tool]
      const resolved = resolveExecutable(cmdName)
      if (!resolved) {
        return {
          ok: false,
          error: t('未检测到 {0}，请在「设置 → 智能体」检查路径配置', formatCliToolLabel(input.tool))
        }
      }
      executable = resolved
    }

    if (rawImages.length > 0) {
      this.deps.cache?.recordSessionChatAttachments(
        input.tool,
        input.sessionId,
        rawImages.map((img) => img.storageName)
      )
    }

    if (this.deps.detachedRunner) {
      const handle = this.deps.detachedRunner.startRun({
        purpose: 'resume',
        tool: input.tool,
        origin: turnOrigin,
        executable,
        args,
        stdinPayload,
        cwd: workingDir,
        env: buildCliEnv(extraEnv),
        sessionId: input.sessionId
      })
      this.wireDetachedHandle({
        tool: input.tool,
        sessionId: input.sessionId,
        handle,
        turnOrigin
      })
      return { ok: true }
    }

    const invocation = buildSpawnInvocation(executable, args)
    const child = spawn(invocation.command, invocation.args, {
      cwd: workingDir,
      detached: process.platform !== 'win32',
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      env: buildCliEnv(extraEnv),
      stdio: ['pipe', 'pipe', 'pipe']
    })

    this.activeProcesses.set(key, child)
    let resolveDone!: () => void
    const doneEntry = {
      promise: new Promise<void>((resolve) => {
        resolveDone = resolve
      }),
      resolve: () => {}
    }
    doneEntry.resolve = resolveDone
    this.activeDonePromises.set(key, doneEntry)
    this.deps.onStream({
      tool: input.tool,
      sessionId: input.sessionId,
      started: true
    })
    let stdoutLen = 0
    let stdoutTail = ''
    let finished = false
    let agyLineBuf = ''
    let claudeLineBuf = ''
    const isClaudeStreamJson = input.tool === 'claude-code' && args.includes('stream-json')
    let agyResultFailed = false
    let agyResultError = ''
    let stderrText = ''

    const emitChunk = (text: string) => {
      if (!text) return
      stdoutLen += text.length
      const nextTail = stdoutTail + text
      stdoutTail = nextTail.length > 32_768 ? nextTail.slice(nextTail.length - 32_768) : nextTail
      this.deps.onStream({
        tool: input.tool,
        sessionId: input.sessionId,
        chunk: text
      })
    }

    const claudeStream = createClaudeStreamLineHandler(emitChunk, () => stdoutLen > 0)

    const handleAgyJsonLine = (rawLine: string) => {
      const trimmed = rawLine.trim()
      if (!trimmed.startsWith('{')) return
      try {
        const obj = JSON.parse(trimmed) as {
          event?: unknown
          step_update?: { step_type?: unknown; text_delta?: unknown }
          result?: { status?: unknown; response?: unknown; error?: unknown }
        }
        if (
          obj.event === 'step_update' &&
          obj.step_update?.step_type === 'agent_response' &&
          typeof obj.step_update.text_delta === 'string'
        ) {
          emitChunk(obj.step_update.text_delta)
          return
        }
        if (obj.event === 'result' && obj.result) {
          if (obj.result.status === 'ERROR' || (typeof obj.result.error === 'string' && obj.result.error.trim())) {
            agyResultFailed = true
            if (typeof obj.result.error === 'string' && obj.result.error.trim()) {
              agyResultError = obj.result.error.trim()
            }
            return
          }
          if (stdoutLen === 0 && typeof obj.result.response === 'string' && obj.result.response.length > 0) {
            emitChunk(obj.result.response)
          }
        }
      } catch {
        // Ignore malformed NDJSON line
      }
    }

    const idleTimeoutMs = this.deps.idleTimeoutMs ?? DEFAULT_RESUME_IDLE_TIMEOUT_MS
    let idleTimer: NodeJS.Timeout | null = null
    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
    }

    const finish = (error?: string) => {
      if (finished) return
      finished = true
      clearIdleTimer()
      this.activeProcesses.delete(key)
      if (this.activeDonePromises.get(key) === doneEntry) {
        this.activeDonePromises.delete(key)
      }
      doneEntry.resolve()
      this.deps.onStream({
        tool: input.tool,
        sessionId: input.sessionId,
        done: true,
        ...(error ? { error } : {})
      })
    }

    const killChild = () => {
      sendSignalToChild(child, 'SIGTERM')
      const forceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          sendSignalToChild(child, 'SIGKILL')
        }
      }, 2_000)
      forceTimer.unref?.()
    }

    const armIdleTimer = () => {
      clearIdleTimer()
      idleTimer = setTimeout(() => {
        if (finished) return
        killChild()
        finish(t('响应超时（10分钟），已自动终止'))
        this.deps.onTurnCompleted?.(
          input.tool,
          input.sessionId,
          {
            exitCode: null,
            signal: 'SIGTERM',
            stdoutTail,
            stderrTail: stderrText,
            isTransientError: false,
            timeoutReason: 'idle'
          },
          turnOrigin
        )
      }, idleTimeoutMs)
      idleTimer.unref?.()
    }
    armIdleTimer()

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (text: string) => {
      if (!text) return
      armIdleTimer()
      if (input.tool === 'agy' || input.tool === 'antigravity') {
        agyLineBuf += text
        let newlineIdx = agyLineBuf.indexOf('\n')
        while (newlineIdx !== -1) {
          const line = agyLineBuf.slice(0, newlineIdx)
          agyLineBuf = agyLineBuf.slice(newlineIdx + 1)
          handleAgyJsonLine(line)
          newlineIdx = agyLineBuf.indexOf('\n')
        }
        return
      }
      if (isClaudeStreamJson) {
        claudeLineBuf += text
        let newlineIdx = claudeLineBuf.indexOf('\n')
        while (newlineIdx !== -1) {
          const line = claudeLineBuf.slice(0, newlineIdx)
          claudeLineBuf = claudeLineBuf.slice(newlineIdx + 1)
          if (!claudeStream.handleLine(line) && line.trim()) {
            emitChunk(`${line}\n`)
          }
          newlineIdx = claudeLineBuf.indexOf('\n')
        }
        return
      }
      emitChunk(text)
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (chunk) armIdleTimer()
      if (stderrText.length >= MAX_STDERR_BYTES) return
      stderrText += chunk.slice(0, MAX_STDERR_BYTES - stderrText.length)
    })
    child.on('error', () => {
      finish(t('无法启动 {0}，请检查 CLI 路径和执行权限', TOOL_LABELS[input.tool]))
    })

    child.on('close', (code, signal) => {
      if ((input.tool === 'agy' || input.tool === 'antigravity') && agyLineBuf.trim()) {
        handleAgyJsonLine(agyLineBuf)
        agyLineBuf = ''
      }
      if (isClaudeStreamJson && claudeLineBuf.trim()) {
        if (!claudeStream.handleLine(claudeLineBuf)) {
          emitChunk(claudeLineBuf)
        }
        claudeLineBuf = ''
      }
      const outcome: FirstTurnOutcome = {
        exitCode: code,
        signal,
        stdoutTail,
        stderrTail: stderrText,
        isTransientError: isTransientCliError(code, stderrText, stdoutTail)
      }
      if (
        this.cancelledProcesses.has(child) ||
        ((signal === 'SIGTERM' || signal === 'SIGKILL') &&
          ((input.tool !== 'agy' && input.tool !== 'antigravity') || child.killed))
      ) {
        finish(t('已手动停止本轮发送'))
        this.deps.onTurnCancelled?.(input.tool, input.sessionId)
        return
      }
      let error: string | undefined
      if (input.tool === 'antigravity') {
        if (agyResultFailed || (code !== 0 && stdoutLen === 0)) {
          error =
            agyResultError ||
            stderrText.trim() ||
            t('{0} 执行失败 (exit {1})，请检查原客户端', TOOL_LABELS[input.tool], code ?? '—')
          outcome.resultError = error
        }
      } else if (input.tool === 'agy') {
        error = agyChatError(code, agyResultFailed, agyResultError || stderrText)
        if (error && /conversation .* not found/i.test(agyResultError || stderrText)) {
          error = t('未在 AGY CLI 中找到该会话（可能由 AGY Client 创建），请打开原客户端继续对话')
        }
        if (agyResultFailed) outcome.resultError = error
      } else if (isClaudeStreamJson && claudeStream.isFailed()) {
        error = claudeStream.getError() || t('{0} 执行失败 (exit {1})，请检查原客户端', TOOL_LABELS[input.tool], code ?? '—')
        outcome.resultError = error
      } else if (input.tool === 'codex' && code !== 0 && isCodexActiveWriterConflict(stderrText)) {
        error = formatCodexActiveWriterError()
        outcome.resultError = error
      } else if (code !== 0 && stdoutLen === 0) {
        error = formatGenericCliExitError(input.tool, code, stderrText)
      }
      finish(error)
      this.deps.onTurnCompleted?.(input.tool, input.sessionId, outcome, turnOrigin)
    })

    child.stdin.on('error', () => {
      // Ignore EPIPE if child exits before stdin finishes flushing
    })
    child.stdin.end(stdinPayload)

    return { ok: true }
  }

  private wireDetachedHandle(params: {
    tool: ToolType
    sessionId: string
    handle: DetachedRunHandle
    turnOrigin: SessionChatTurnOrigin
  }): void {
    const { tool, sessionId, handle, turnOrigin } = params
    const key = sessionKey(tool, sessionId)

    let resolveDone!: () => void
    const doneEntry = {
      promise: new Promise<void>((resolve) => {
        resolveDone = resolve
      }),
      resolve: () => {}
    }
    doneEntry.resolve = resolveDone
    this.activeDonePromises.set(key, doneEntry)

    let stdoutLen = 0
    let stdoutTail = ''
    let finished = false
    let agyResultFailed = false
    let agyResultError = ''
    let stderrText = ''

    const emitChunk = (text: string) => {
      if (!text) return
      stdoutLen += text.length
      const nextTail = stdoutTail + text
      stdoutTail = nextTail.length > 32_768 ? nextTail.slice(nextTail.length - 32_768) : nextTail
      this.deps.onStream({ tool, sessionId, chunk: text })
    }

    const claudeStream = createClaudeStreamLineHandler(emitChunk, () => stdoutLen > 0)

    const handleAgyJsonLine = (rawLine: string) => {
      const trimmed = rawLine.trim()
      if (!trimmed.startsWith('{')) return
      try {
        const obj = JSON.parse(trimmed) as {
          event?: unknown
          step_update?: { step_type?: unknown; text_delta?: unknown }
          result?: { status?: unknown; response?: unknown; error?: unknown }
        }
        if (
          obj.event === 'step_update' &&
          obj.step_update?.step_type === 'agent_response' &&
          typeof obj.step_update.text_delta === 'string'
        ) {
          emitChunk(obj.step_update.text_delta)
          return
        }
        if (obj.event === 'result' && obj.result) {
          if (obj.result.status === 'ERROR' || (typeof obj.result.error === 'string' && obj.result.error.trim())) {
            agyResultFailed = true
            if (typeof obj.result.error === 'string' && obj.result.error.trim()) {
              agyResultError = obj.result.error.trim()
            }
            return
          }
          if (stdoutLen === 0 && typeof obj.result.response === 'string' && obj.result.response.length > 0) {
            emitChunk(obj.result.response)
          }
        }
      } catch {
        // Ignore malformed NDJSON line
      }
    }

    const idleTimeoutMs = this.deps.idleTimeoutMs ?? DEFAULT_RESUME_IDLE_TIMEOUT_MS
    let idleTimer: NodeJS.Timeout | null = null
    const clearIdleTimer = () => {
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
    }

    const cleanupLocal = () => {
      clearIdleTimer()
      this.activeDetachedRuns.delete(key)
      if (this.activeDonePromises.get(key) === doneEntry) {
        this.activeDonePromises.delete(key)
      }
      doneEntry.resolve()
    }

    const finish = (error?: string) => {
      if (finished) return
      finished = true
      cleanupLocal()
      this.deps.onStream({
        tool,
        sessionId,
        done: true,
        ...(error ? { error } : {})
      })
    }

    const armIdleTimer = (delayMs = idleTimeoutMs) => {
      clearIdleTimer()
      idleTimer = setTimeout(() => {
        if (finished) return
        this.cancelledRunIds.add(handle.runId)
        handle.stop()
        finish(t('响应超时（10分钟），已自动终止'))
        this.cancelledRunIds.delete(handle.runId)
        this.deps.onTurnCompleted?.(
          tool,
          sessionId,
          {
            exitCode: null,
            signal: 'SIGTERM',
            stdoutTail,
            stderrTail: stderrText,
            isTransientError: false,
            timeoutReason: 'idle'
          },
          turnOrigin
        )
      }, delayMs)
      idleTimer.unref?.()
    }
    const initialElapsed = Math.max(0, Date.now() - handle.meta.startedAt)
    armIdleTimer(Math.max(1_000, idleTimeoutMs - initialElapsed))

    const disconnect = () => {
      if (finished) return
      finished = true
      cleanupLocal()
      handle.disconnect()
    }

    this.activeDetachedRuns.set(key, { handle, disconnect })
    this.deps.onStream({ tool, sessionId, started: true })

    handle.onStdoutLine((line) => {
      if (finished) return
      armIdleTimer()
      if (tool === 'agy' || tool === 'antigravity') {
        handleAgyJsonLine(line)
      } else if (tool === 'claude-code') {
        if (!claudeStream.handleLine(line)) {
          emitChunk(`${line}\n`)
        }
      } else {
        emitChunk(`${line}\n`)
      }
    })
    handle.onStderrChunk((chunk) => {
      if (finished) return
      if (chunk) armIdleTimer()
      if (stderrText.length >= MAX_STDERR_BYTES) return
      stderrText += chunk.slice(0, MAX_STDERR_BYTES - stderrText.length)
    })

    void handle.done.then((finalMeta) => {
      if (finished) return
      const wasCancelled = this.cancelledRunIds.delete(handle.runId)
      if (finalMeta.spawnError) {
        finish(t('无法启动 {0}，请检查 CLI 路径和执行权限', TOOL_LABELS[tool]))
        return
      }
      const outcome: FirstTurnOutcome = {
        exitCode: finalMeta.exitCode,
        signal: finalMeta.signal,
        stdoutTail,
        stderrTail: stderrText,
        isTransientError: isTransientCliError(finalMeta.exitCode, stderrText, stdoutTail)
      }
      if (
        wasCancelled ||
        ((finalMeta.signal === 'SIGTERM' || finalMeta.signal === 'SIGKILL') &&
          tool !== 'agy' &&
          tool !== 'antigravity')
      ) {
        finish(t('已手动停止本轮发送'))
        this.deps.onTurnCancelled?.(tool, sessionId)
        return
      }
      let error: string | undefined
      if (tool === 'antigravity') {
        if (agyResultFailed || (finalMeta.exitCode !== 0 && stdoutLen === 0)) {
          error =
            agyResultError ||
            stderrText.trim() ||
            t('{0} 执行失败 (exit {1})，请检查原客户端', TOOL_LABELS[tool], finalMeta.exitCode ?? '—')
          outcome.resultError = error
        }
      } else if (tool === 'agy') {
        error = agyChatError(finalMeta.exitCode, agyResultFailed, agyResultError || stderrText)
        if (error && /conversation .* not found/i.test(agyResultError || stderrText)) {
          error = t('未在 AGY CLI 中找到该会话（可能由 AGY Client 创建），请打开原客户端继续对话')
        }
        if (agyResultFailed) outcome.resultError = error
      } else if (tool === 'claude-code' && claudeStream.isFailed()) {
        error = claudeStream.getError() || t('{0} 执行失败 (exit {1})，请检查原客户端', TOOL_LABELS[tool], finalMeta.exitCode ?? '—')
        outcome.resultError = error
      } else if (tool === 'codex' && finalMeta.exitCode !== 0 && isCodexActiveWriterConflict(stderrText)) {
        error = formatCodexActiveWriterError()
        outcome.resultError = error
      } else if (finalMeta.exitCode !== 0 && stdoutLen === 0) {
        error = formatGenericCliExitError(tool, finalMeta.exitCode, stderrText)
      }
      finish(error)
      this.deps.onTurnCompleted?.(tool, sessionId, outcome, turnOrigin)
    })
  }

  /** Reattaches live detached follow-up runs that survived a CalCode restart. */
  reattachActiveRuns(): number {
    const runner = this.deps.detachedRunner
    if (!runner) return 0
    let reattached = 0
    for (const meta of runner.listRuns()) {
      if (meta.purpose !== 'resume' || !meta.sessionId || !runner.isAlive(meta)) continue
      const key = sessionKey(meta.tool, meta.sessionId)
      if (this.activeProcesses.has(key) || this.activeDetachedRuns.has(key)) continue
      const handle = runner.attachRun(meta.runId, { fromStart: true })
      if (!handle) continue
      this.wireDetachedHandle({
        tool: meta.tool,
        sessionId: meta.sessionId,
        handle,
        turnOrigin: meta.origin ?? 'manual_chat'
      })
      reattached += 1
    }
    return reattached
  }

  cancelMessage(tool: ToolType, sessionId: string): { ok: boolean } {
    if (parseRemoteSessionId(sessionId) && this.deps.remoteWorkerChat) {
      return this.deps.remoteWorkerChat.cancelMessage(tool, sessionId)
    }
    const key = sessionKey(tool, sessionId)
    const detached = this.activeDetachedRuns.get(key)
    if (detached) {
      this.cancelledRunIds.add(detached.handle.runId)
      return detached.handle.stop()
    }
    const child = this.activeProcesses.get(key)
    if (!child) return { ok: false }
    this.cancelledProcesses.add(child)
    sendSignalToChild(child, 'SIGTERM')
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        sendSignalToChild(child, 'SIGKILL')
      }
    }, 2_000)
    forceTimer.unref?.()
    return { ok: true }
  }

  /** Detaches from live detached follow-up runs without signaling them (used on graceful CalCode quit). */
  disconnectAll(): void {
    for (const entry of [...this.activeDetachedRuns.values()]) {
      entry.disconnect()
    }
    this.activeDetachedRuns.clear()
    for (const child of this.activeProcesses.values()) {
      sendSignalToChild(child, 'SIGTERM')
    }
    this.activeProcesses.clear()
    for (const entry of this.activeDonePromises.values()) {
      entry.resolve()
    }
    this.activeDonePromises.clear()
  }

  stopAll(): void {
    for (const entry of [...this.activeDetachedRuns.values()]) {
      this.cancelledRunIds.add(entry.handle.runId)
      entry.handle.stop()
      entry.disconnect()
    }
    this.activeDetachedRuns.clear()
    for (const child of this.activeProcesses.values()) {
      sendSignalToChild(child, 'SIGTERM')
    }
    this.activeProcesses.clear()
    for (const entry of this.activeDonePromises.values()) {
      entry.resolve()
    }
    this.activeDonePromises.clear()
  }
}
