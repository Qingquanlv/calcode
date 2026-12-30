import { sessionKey } from '../../shared/agents'
import { existsSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { SessionIndexItem, SessionRuntimeState, ToolType } from '../../shared/types'
import type { AgentAdapter } from '../adapters/types'

export interface SessionWatcherOptions {
  adapters: Record<ToolType, AgentAdapter>
  onSessionUpdated: (state: SessionRuntimeState) => void
  onFallbackTick?: () => Promise<void> | void
  fileDebounceMs?: number
  walThrottleMs?: number
  fallbackIntervalMs?: number
  watchFn?: typeof watch
}

interface WalDbWatchGroup {
  dbPathKey: string
  targetDir: string
  expectedDbName: string
  expectedWalName: string
  keys: Set<string>
  watcher: FSWatcher | null
  throttleTimer: ReturnType<typeof setTimeout> | null
}

const DEFAULT_FILE_DEBOUNCE_MS = 500
const DEFAULT_WAL_THROTTLE_MS = 1500
const DEFAULT_FALLBACK_INTERVAL_MS = 10_000

function isWalDbTarget(target: string): boolean {
  const base = basename(target).toLowerCase()
  return (
    base.endsWith('.db') ||
    base.endsWith('.db-wal') ||
    base.endsWith('.sqlite') ||
    base.endsWith('.sqlite-wal')
  )
}

function sessionStateFingerprint(state: SessionRuntimeState): string {
  const lastTurn = state.turns[state.turns.length - 1]
  return [
    state.status,
    state.lastMessageTs,
    state.startedAt ?? '',
    state.endedAt ?? '',
    state.archived ? '1' : '0',
    state.title,
    state.turns.length,
    lastTurn?.assistantReplyAt ?? '',
    lastTurn?.isQuestioningBack ? '1' : '0',
    lastTurn?.assistantText.length ?? 0,
    lastTurn?.userText.length ?? 0,
    state.tokenUsage?.totalTokens ?? ''
  ].join('|')
}

/**
 * Watches currently displayed/bound sessions for real-time updates:
 * - JSONL / ZSTD file targets (Codex, AGY Client / AGY CLI, Claude Code, DeepSeek Harness):
 *   per-session `fs.watch` with 500ms debounce.
 * - SQLite WAL targets (OpenCode `opencode.db`):
 *   single `fs.watch` per DB directory filtering `<db>` / `<db>-wal` with 1500ms throttle,
 *   refreshing only watched sessions backed by that database.
 * - Foreground 10s fallback interval; pauses all watchers/timers while window is hidden.
 */
export class SessionWatcher {
  private readonly adapters: Record<ToolType, AgentAdapter>
  private readonly onSessionUpdated: (state: SessionRuntimeState) => void
  private readonly onFallbackTick?: () => Promise<void> | void
  private readonly fileDebounceMs: number
  private readonly walThrottleMs: number
  private readonly fallbackIntervalMs: number
  private readonly watchFn: typeof watch

  private watchedByKey = new Map<string, SessionIndexItem>()
  private fileWatchers = new Map<string, FSWatcher>()
  private fileWatcherTargets = new Map<string, string>()
  private fileDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>()

  private walGroupsByDb = new Map<string, WalDbWatchGroup>()
  private walLastRunAtByDb = new Map<string, number>()

  private fallbackTimer: ReturnType<typeof setInterval> | null = null
  private running = false
  private windowVisible = true
  private syncAllInFlight: symbol | null = null
  private readonly latestReads = new Map<string, symbol>()
  private readonly lastEmittedFingerprintByKey = new Map<string, string>()

  constructor(options: SessionWatcherOptions) {
    this.adapters = options.adapters
    this.onSessionUpdated = options.onSessionUpdated
    this.onFallbackTick = options.onFallbackTick
    this.fileDebounceMs = options.fileDebounceMs ?? DEFAULT_FILE_DEBOUNCE_MS
    this.walThrottleMs = options.walThrottleMs ?? DEFAULT_WAL_THROTTLE_MS
    this.fallbackIntervalMs = options.fallbackIntervalMs ?? DEFAULT_FALLBACK_INTERVAL_MS
    this.watchFn = options.watchFn ?? watch
  }

  setWatchedSessions(items: SessionIndexItem[]): void {
    const next = new Map<string, SessionIndexItem>()
    for (const item of items) {
      next.set(sessionKey(item.tool, item.sessionId), item)
    }
    // A cached board read can reuse every session. Keep file handles and
    // pending debounce timers in that case, even if the rows were reordered.
    if (next.size === this.watchedByKey.size &&
        items.every(item => this.watchedByKey.get(sessionKey(item.tool, item.sessionId)) === item)) return
    this.watchedByKey = next
    for (const key of this.lastEmittedFingerprintByKey.keys()) {
      if (!next.has(key)) this.lastEmittedFingerprintByKey.delete(key)
    }

    if (this.isActive()) {
      this.rebuildWatchers()
    }
  }

  setWindowVisible(visible: boolean): void {
    if (this.windowVisible === visible) {
      return
    }
    this.windowVisible = visible

    if (!this.running) {
      return
    }

    if (visible) {
      this.activate()
      void this.syncAllWatched()
    } else {
      this.lastEmittedFingerprintByKey.clear()
      this.teardownWatchersAndTimers()
    }
  }

  start(): void {
    if (this.running) {
      return
    }
    this.running = true
    if (this.windowVisible) {
      this.activate()
    }
  }

  stop(): void {
    this.running = false
    this.lastEmittedFingerprintByKey.clear()
    this.teardownWatchersAndTimers()
  }

  private isActive(): boolean {
    return this.running && this.windowVisible
  }

  private activate(): void {
    this.rebuildWatchers()
    if (!this.fallbackTimer) {
      this.fallbackTimer = setInterval(() => {
        void this.syncAllWatched()
      }, this.fallbackIntervalMs)
    }
  }

  private closeAllWatchersOnly(): void {
    // Pending reads may resolve after the window is shown again or its sessions change.
    this.syncAllInFlight = null
    this.latestReads.clear()
    for (const watcher of this.fileWatchers.values()) {
      try {
        watcher.close()
      } catch {
        // ignore close errors
      }
    }
    this.fileWatchers.clear()
    this.fileWatcherTargets.clear()

    for (const timer of this.fileDebounceTimers.values()) {
      clearTimeout(timer)
    }
    this.fileDebounceTimers.clear()

    for (const group of this.walGroupsByDb.values()) {
      if (group.watcher) {
        try {
          group.watcher.close()
        } catch {
          // ignore close errors
        }
        group.watcher = null
      }
      if (group.throttleTimer) {
        clearTimeout(group.throttleTimer)
        group.throttleTimer = null
      }
    }
    this.walGroupsByDb.clear()
    this.walLastRunAtByDb.clear()
  }

  private teardownWatchersAndTimers(): void {
    this.closeAllWatchersOnly()

    if (this.fallbackTimer) {
      clearInterval(this.fallbackTimer)
      this.fallbackTimer = null
    }
  }

  private closeFileWatcher(key: string): void {
    const watcher = this.fileWatchers.get(key)
    if (watcher) {
      try {
        watcher.close()
      } catch {
        // ignore close errors
      }
      this.fileWatchers.delete(key)
    }
    this.fileWatcherTargets.delete(key)
    const timer = this.fileDebounceTimers.get(key)
    if (timer) {
      clearTimeout(timer)
      this.fileDebounceTimers.delete(key)
    }
  }

  private ensureFileWatcher(key: string, target: string): void {
    if (this.fileWatchers.has(key) && this.fileWatcherTargets.get(key) === target) {
      return
    }
    this.closeFileWatcher(key)
    if (!existsSync(target)) {
      return
    }
    try {
      const watcher = this.watchFn(target, () => {
        this.scheduleFileRefresh(key)
      })
      watcher.on('error', () => {
        // Tolerate deleted/rotated files cleanly
      })
      this.fileWatchers.set(key, watcher)
      this.fileWatcherTargets.set(key, target)
    } catch {
      // Tolerate missing or unwatchable files cleanly
    }
  }

  private rebuildWatchers(): void {
    // Reconcile incrementally so refreshing SessionIndexItem metadata does not tear down
    // active file handles or cancel pending debounce/WAL timers for unchanged targets.
    const desiredFileTargets = new Map<string, string>()
    const desiredWalGroups = new Map<
      string,
      { targetDir: string; expectedDbName: string; expectedWalName: string; keys: Set<string> }
    >()

    for (const [key, item] of this.watchedByKey.entries()) {
      const adapter = this.adapters[item.tool]
      const target = adapter?.getWatchTarget(item)
      if (!target) {
        continue
      }

      if (isWalDbTarget(target)) {
        const targetDir = dirname(target)
        const targetBase = basename(target)
        const expectedDbName = targetBase.endsWith('-wal') ? targetBase.slice(0, -4) : targetBase
        const expectedWalName = `${expectedDbName}-wal`
        const dbPathKey = join(targetDir, expectedDbName)

        let desired = desiredWalGroups.get(dbPathKey)
        if (!desired) {
          desired = {
            targetDir,
            expectedDbName,
            expectedWalName,
            keys: new Set<string>()
          }
          desiredWalGroups.set(dbPathKey, desired)
        }
        desired.keys.add(key)
        continue
      }

      desiredFileTargets.set(key, target)
    }

    // Drop in-flight reads for sessions removed from the watched set.
    let removedAny = false
    for (const key of Array.from(this.latestReads.keys())) {
      if (!this.watchedByKey.has(key)) {
        this.latestReads.delete(key)
        removedAny = true
      }
    }
    if (removedAny) {
      this.syncAllInFlight = null
    }

    for (const key of Array.from(this.fileWatchers.keys())) {
      const desiredTarget = desiredFileTargets.get(key)
      if (!desiredTarget || desiredTarget !== this.fileWatcherTargets.get(key)) {
        this.closeFileWatcher(key)
      }
    }

    for (const [key, target] of desiredFileTargets.entries()) {
      this.ensureFileWatcher(key, target)
    }

    for (const [dbPathKey, group] of Array.from(this.walGroupsByDb.entries())) {
      const desired = desiredWalGroups.get(dbPathKey)
      if (!desired) {
        if (group.watcher) {
          try {
            group.watcher.close()
          } catch {
            // ignore close errors
          }
          group.watcher = null
        }
        if (group.throttleTimer) {
          clearTimeout(group.throttleTimer)
          group.throttleTimer = null
        }
        this.walGroupsByDb.delete(dbPathKey)
        this.walLastRunAtByDb.delete(dbPathKey)
      } else {
        group.keys = desired.keys
      }
    }

    for (const [dbPathKey, desired] of desiredWalGroups.entries()) {
      const existing = this.walGroupsByDb.get(dbPathKey)
      if (existing) {
        if (existing.watcher || !existsSync(existing.targetDir)) {
          continue
        }
      }
      const group: WalDbWatchGroup = existing ?? {
        dbPathKey,
        targetDir: desired.targetDir,
        expectedDbName: desired.expectedDbName,
        expectedWalName: desired.expectedWalName,
        keys: desired.keys,
        watcher: null,
        throttleTimer: null
      }
      if (!existing) {
        this.walGroupsByDb.set(dbPathKey, group)
      }
      if (!existsSync(group.targetDir)) {
        continue
      }
      try {
        const watcher = this.watchFn(group.targetDir, (_eventType, filename) => {
          if (filename) {
            const name = String(filename)
            const matched =
              process.platform === 'win32'
                ? name.toLowerCase() === group.expectedDbName.toLowerCase() ||
                  name.toLowerCase() === group.expectedWalName.toLowerCase()
                : name === group.expectedDbName || name === group.expectedWalName
            if (!matched) {
              return
            }
          }
          this.scheduleWalRefresh(group.dbPathKey)
        })
        watcher.on('error', () => {
          // Tolerate watcher errors cleanly
        })
        group.watcher = watcher
      } catch {
        // Tolerate missing or unwatchable directory cleanly
      }
    }
  }

  private scheduleFileRefresh(key: string): void {
    const existing = this.fileDebounceTimers.get(key)
    if (existing) {
      clearTimeout(existing)
    }
    const timer = setTimeout(() => {
      this.fileDebounceTimers.delete(key)
      const item = this.watchedByKey.get(key)
      if (item && this.isActive()) {
        void this.refreshSession(item)
      }
    }, this.fileDebounceMs)
    this.fileDebounceTimers.set(key, timer)
  }

  private scheduleWalRefresh(dbPathKey: string): void {
    const group = this.walGroupsByDb.get(dbPathKey)
    if (!group) {
      return
    }

    const now = Date.now()
    const lastRunAt = this.walLastRunAtByDb.get(dbPathKey) ?? -Infinity
    const elapsed = now - lastRunAt

    if (elapsed >= this.walThrottleMs && !group.throttleTimer) {
      this.walLastRunAtByDb.set(dbPathKey, now)
      void this.refreshWalGroupSessions(group)
      return
    }

    if (!group.throttleTimer) {
      const delay = Math.max(0, this.walThrottleMs - elapsed)
      group.throttleTimer = setTimeout(() => {
        group.throttleTimer = null
        if (!this.isActive()) {
          return
        }
        this.walLastRunAtByDb.set(dbPathKey, Date.now())
        void this.refreshWalGroupSessions(group)
      }, delay)
    }
  }

  private async refreshWalGroupSessions(group: WalDbWatchGroup): Promise<void> {
    const items = Array.from(group.keys)
      .map((key) => this.watchedByKey.get(key))
      .filter((item): item is SessionIndexItem => Boolean(item))
    await Promise.all(items.map((item) => this.refreshSession(item)))
  }

  private async syncAllWatched(): Promise<void> {
    if (!this.isActive() || this.syncAllInFlight) {
      return
    }
    const sync = Symbol()
    this.syncAllInFlight = sync
    try {
      const items = Array.from(this.watchedByKey.values())
      await Promise.all(items.map((item) => this.refreshSession(item)))
      if (this.onFallbackTick && this.syncAllInFlight === sync && this.isActive()) {
        await this.onFallbackTick()
      }
    } catch {
      // Ignore transient fallback errors
    } finally {
      if (this.syncAllInFlight === sync) this.syncAllInFlight = null
    }
  }

  private async refreshSession(item: SessionIndexItem): Promise<void> {
    const adapter = this.adapters[item.tool]
    if (!adapter) {
      return
    }
    const key = sessionKey(item.tool, item.sessionId)
    const read = Symbol()
    this.latestReads.set(key, read)
    try {
      const state = await adapter.loadSessionState(item)
      if (state && this.isActive() && this.latestReads.get(key) === read) {
        // Attach a live file watcher once a newly created session file appears on disk.
        if (this.watchedByKey.has(key) && !this.fileWatchers.has(key)) {
          const target = adapter.getWatchTarget(item)
          if (target && !isWalDbTarget(target) && existsSync(target)) {
            this.ensureFileWatcher(key, target)
          }
        }
        const fingerprint = sessionStateFingerprint(state)
        if (this.lastEmittedFingerprintByKey.get(key) !== fingerprint) {
          this.lastEmittedFingerprintByKey.set(key, fingerprint)
          this.onSessionUpdated(state)
        }
      }
    } catch {
      // Ignore transient read errors (e.g. SQLite busy or partial JSONL write)
    } finally {
      if (this.latestReads.get(key) === read) this.latestReads.delete(key)
    }
  }
}
