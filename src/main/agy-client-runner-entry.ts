import type { AgentEffortLevel } from '../shared/types'
import { runAntigravityClientSession } from './services/antigravity-client-bridge'

function readStdinUtf8(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'))
    })
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

function extractPromptFromStdin(rawStdin: string): string {
  const trimmed = rawStdin.trim()
  if (!trimmed) return ''
  for (const line of trimmed.split(/\r?\n/)) {
    try {
      const parsed = JSON.parse(line) as {
        event?: string
        message?: { content?: unknown }
      }
      if (parsed?.event === 'user' && typeof parsed.message?.content === 'string') {
        return parsed.message.content
      }
    } catch {
      // Fall back to raw text
    }
  }
  return trimmed
}

function parseCliArgs(argv: readonly string[]) {
  const purpose: 'launch' | 'resume' = argv[0] === 'resume' ? 'resume' : 'launch'
  let conversationId = ''
  let title = ''
  let projectName = ''
  let model = ''
  let effort: AgentEffortLevel | null = null
  const extraWritableDirs: string[] = []

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--conversation' && typeof next === 'string') {
      conversationId = next
      i += 1
    } else if (arg === '--title' && typeof next === 'string') {
      title = next
      i += 1
    } else if (arg === '--project-name' && typeof next === 'string') {
      projectName = next
      i += 1
    } else if (arg === '--model' && typeof next === 'string') {
      model = next
      i += 1
    } else if (arg === '--effort' && typeof next === 'string') {
      effort = next as AgentEffortLevel
      i += 1
    } else if (arg === '--add-dir' && typeof next === 'string') {
      if (next.trim()) extraWritableDirs.push(next.trim())
      i += 1
    }
  }

  return {
    purpose,
    conversationId,
    title,
    projectName,
    model,
    effort,
    extraWritableDirs
  }
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2))
  const abortController = new AbortController()
  const onSignal = () => abortController.abort()
  process.on('SIGTERM', onSignal)
  process.on('SIGINT', onSignal)

  const stdinText = await readStdinUtf8()
  const prompt = extractPromptFromStdin(stdinText)
  if (!prompt.trim()) {
    process.stderr.write('Missing prompt payload on stdin\n')
    process.exit(1)
  }

  const outcome = await runAntigravityClientSession({
    purpose: parsed.purpose,
    conversationId: parsed.conversationId || undefined,
    title: parsed.title || undefined,
    projectName: parsed.projectName || undefined,
    prompt,
    cwd: process.cwd(),
    model: parsed.model || null,
    effort: parsed.effort,
    extraWritableDirs: parsed.extraWritableDirs,
    homeDir: process.env.CALCODE_AGY_BRIDGE_HOME || undefined,
    sidecarsBaseDir: process.env.CALCODE_AGY_SIDECARS_DIR || undefined,
    bridgeSocketDir: process.env.CALCODE_AGY_SOCKET_DIR || undefined,
    antigravityAppDataDir: process.env.CALCODE_AGY_APPDATA_DIR || undefined,
    waitReadyTimeoutMs: process.env.CALCODE_AGY_WAIT_READY_MS
      ? Number(process.env.CALCODE_AGY_WAIT_READY_MS)
      : undefined,
    pollTurnIntervalMs: process.env.CALCODE_AGY_POLL_TURN_MS
      ? Number(process.env.CALCODE_AGY_POLL_TURN_MS)
      : undefined,
    fallbackSettleMs: process.env.CALCODE_AGY_SETTLE_MS
      ? Number(process.env.CALCODE_AGY_SETTLE_MS)
      : undefined,
    signal: abortController.signal,
    onStdoutLine: (line) => {
      process.stdout.write(`${line}\n`)
    }
  })

  process.exit(outcome.ok ? 0 : 1)
}

void main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err)
  process.stderr.write(`${msg}\n`)
  process.exit(1)
})
