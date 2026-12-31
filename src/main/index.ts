import { initializeLanguage, subscribeLanguage, t } from '../shared/i18n'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  screen,
  shell,
  systemPreferences,
  Tray,
  type MenuItemConstructorOptions
} from 'electron'
import { createAgyAdapter, createAntigravityAdapter } from './adapters/antigravity-adapter'
import { provisionProjectAntigravitySidecars } from './services/antigravity-client-bridge'
import { isDesktopAppInstalled } from './services/cli-runtime'
import { createClaudeCodeAdapter } from './adapters/claude-code-adapter'
import { createCodexAdapter } from './adapters/codex-adapter'
import { createDeepSeekHarnessAdapter } from './adapters/deepseek-harness-adapter'
import { createOpenCodeAdapter } from './adapters/opencode-adapter'
import { AppCacheDb } from './db/app-cache'
import { isSubtaskClosed } from '../shared/calendar-events'
import { IPC_EVENTS, type IpcEventArgs } from '../shared/ipc'
import { isRemoteSessionId } from '../shared/remote-worker-session'
import type { CalendarEventAutomation, ToolType } from '../shared/types'
import { registerIpcHandlers } from './ipc'
import { AgentLauncherService, type FirstTurnOutcome } from './services/agent-launcher-service'
import { createDesktopQuotaService } from './services/provider-quota-service'
import { AnalyticsService } from './services/analytics-service'
import { AutomationOutboxService } from './services/automation-outbox-service'
import { BoardOrchestrator } from './services/board-orchestrator'
import { createDispatchBudgetReader } from './services/tag-budget-guard'
import { CalendarSessionScheduler } from './services/calendar-session-scheduler'
import { createChatStreamSender } from './services/chat-stream-sender'
import { ChatAttachmentStore } from './services/chat-attachment-store'
import { briefingFlowEfficiency, ChiefOfStaffService } from './services/chief-of-staff-service'
import { createDeterministicTriggerDispatcher } from './services/deterministic-trigger-dispatcher'
import { DetachedCliRunner } from './services/detached-cli-runner'
import { GithubAutomationService } from './services/github-automation-service'
import { redactSecrets } from './services/secret-redaction'
import { MemoryStore } from './services/memory-store'
import { buildMainChatNotification, ReplyNotifier } from './services/notification-service'
import {
  commitAndPushWorktree,
  createGitWorktree,
  getWorktreeSummary,
  removeGitWorktree,
  resolveProjectRemoteSource
} from './services/project-git-service'
import { RemoteAccessService } from './services/remote-access-service'
import { SessionChatService } from './services/session-chat-service'
import { SpeechService } from './services/speech-service'
import { SshWorkerManager } from './services/ssh-worker-service'
import { TaskChatService } from './services/task-chat-service'
import { TaskDeliveryVerifier } from './services/task-delivery-verifier'
import { TriageQueueService } from './services/triage-queue-service'
import { SessionWatcher } from './services/session-watcher'
import { createLocalKeySafeStorage, SettingsStore } from './services/settings-store'
import { migrateLegacyUserData, MigrationConflict } from './services/user-data-migration'
import { parsePersistedWindowState, resolveRestoredWindowBounds } from './services/window-bounds'
import { WorkTaskService } from './services/work-task-service'

const KEY_WINDOW_BOUNDS = 'settings_window_bounds_v1'

function resolveAppIconPath(): string {
  const isWin = process.platform === 'win32'
  const candidates = app.isPackaged
    ? isWin
      ? [
          join(process.resourcesPath, 'icon.ico'),
          join(app.getAppPath(), 'build', 'icon.ico'),
          join(process.resourcesPath, 'icon.png'),
          join(app.getAppPath(), 'build', 'icon.png')
        ]
      : [
          join(process.resourcesPath, 'icon.png'),
          join(app.getAppPath(), 'build', 'icon.png')
        ]
    : isWin
      ? [
          join(app.getAppPath(), 'build', 'icon.ico'),
          join(app.getAppPath(), 'build', 'icon.png')
        ]
      : [join(app.getAppPath(), 'build', 'icon.png')]
  return candidates.find((p) => existsSync(p)) ?? candidates[0]
}

function resolveCalendarHelperPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'calendar-helper')
    : join(app.getAppPath(), 'resources/calendar-helper')
}

function resolveSpeechHelperPath(): string {
  return app.isPackaged
    ? join(process.resourcesPath, 'speech-helper')
    : join(app.getAppPath(), 'resources/speech-helper')
}

function isAllowedRendererNavigation(url: string): boolean {
  const devUrl = process.env.ELECTRON_RENDERER_URL
  if (devUrl) {
    try {
      return new URL(url).origin === new URL(devUrl).origin
    } catch {
      return false
    }
  }

  const rendererUrl = pathToFileURL(join(__dirname, '../renderer/index.html')).href
  return (
    url === rendererUrl ||
    url.startsWith(`${rendererUrl}#`) ||
    url.startsWith(`${rendererUrl}?`)
  )
}

function installApplicationMenu(openSettingsInWindow: () => void): void {
  const appName = 'CalCode'
  const isMac = process.platform === 'darwin'
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: appName,
            submenu: [
              { role: 'about' as const, label: t('关于 {0}', appName) },
              { type: 'separator' as const },
              {
                label: t('设置...'),
                accelerator: 'CommandOrControl+,',
                click: openSettingsInWindow
              },
              { type: 'separator' as const },
              { role: 'services' as const, label: t('服务') },
              { type: 'separator' as const },
              { role: 'hide' as const, label: t('隐藏 {0}', appName) },
              { role: 'hideOthers' as const, label: t('隐藏其他') },
              { role: 'unhide' as const, label: t('全部显示') },
              { type: 'separator' as const },
              { role: 'quit' as const, label: t('退出 {0}', appName) }
            ]
          }
        ]
      : []),
    ...(isMac
      ? [{ role: 'fileMenu' as const, label: t('文件') }]
      : [
          {
            label: t('文件'),
            submenu: [
              {
                label: t('设置...'),
                accelerator: 'CommandOrControl+,',
                click: openSettingsInWindow
              },
              { type: 'separator' as const },
              { role: 'quit' as const, label: t('退出 {0}', appName) }
            ]
          }
        ]),
    {
      label: t('编辑'),
      submenu: [
        {
          label: t('撤销'),
          accelerator: 'CommandOrControl+Z',
          click: (_item, focusedWindow) => {
            if (!(focusedWindow instanceof BrowserWindow)) return
            void focusedWindow.webContents.executeJavaScript(
              `(function(){
                const el = document.activeElement;
                const isEditable = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
                if (isEditable) { document.execCommand('undo'); }
                else { window.dispatchEvent(new CustomEvent('calcode:undo')); }
              })()`
            )
          }
        },
        {
          label: t('重做'),
          accelerator: isMac ? 'Shift+CommandOrControl+Z' : 'Control+Y',
          click: (_item, focusedWindow) => {
            if (!(focusedWindow instanceof BrowserWindow)) return
            void focusedWindow.webContents.executeJavaScript(
              `(function(){
                const el = document.activeElement;
                const isEditable = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
                if (isEditable) { document.execCommand('redo'); }
                else { window.dispatchEvent(new CustomEvent('calcode:redo')); }
              })()`
            )
          }
        },
        { type: 'separator' },
        { role: 'cut', label: t('剪切') },
        { role: 'copy', label: t('复制') },
        { role: 'paste', label: t('粘贴') },
        { role: 'delete', label: t('删除') },
        { role: 'selectAll', label: t('全选') }
      ]
    },
    {
      label: t('显示'),
      submenu: [
        {
          role: 'forceReload',
          label: t('强制重新加载'),
          accelerator: 'Shift+CommandOrControl+R'
        },
        { role: 'toggleDevTools', label: t('开发者工具') },
        { type: 'separator' },
        { role: 'resetZoom', label: t('实际大小') },
        { role: 'zoomIn', label: t('放大') },
        { role: 'zoomOut', label: t('缩小') },
        { type: 'separator' },
        { role: 'togglefullscreen', label: t('切换全屏') }
      ]
    },
    { role: 'windowMenu', label: t('窗口') }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function createMainWindow(
  watcher: SessionWatcher,
  notificationsEnabled: () => boolean,
  cache: AppCacheDb,
  shouldHideToTrayOnClose: () => boolean
): BrowserWindow {
  const isMac = process.platform === 'darwin'
  const isWin = process.platform === 'win32'
  const savedBounds = parsePersistedWindowState(cache.getSetting(KEY_WINDOW_BOUNDS))
  const displays = screen.getAllDisplays().map((d) => d.workArea)
  const primaryWorkArea = screen.getPrimaryDisplay()?.workArea
  const restored = resolveRestoredWindowBounds(savedBounds, displays, primaryWorkArea)
  const iconPath = resolveAppIconPath()

  const win = new BrowserWindow({
    ...(restored.x !== undefined && restored.y !== undefined ? { x: restored.x, y: restored.y } : {}),
    width: restored.width,
    height: restored.height,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#F5F6F7',
    ...(isWin && existsSync(iconPath) ? { icon: iconPath } : {}),
    ...(isMac
      ? {
          titleBarStyle: 'hiddenInset' as const,
          // Expose the space occupied by the macOS window buttons to CSS.
          titleBarOverlay: true,
          trafficLightPosition: { x: 14, y: 13 }
        }
      : isWin
        ? {
            titleBarStyle: 'hidden' as const,
            autoHideMenuBar: true,
            titleBarOverlay: {
              color: '#F5F7FA',
              symbolColor: '#1F2329',
              height: 51
            }
          }
        : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  if (restored.isMaximized) {
    win.maximize()
  }

  let saveBoundsTimer: ReturnType<typeof setTimeout> | null = null
  const persistWindowBounds = () => {
    if (win.isDestroyed()) return
    try {
      const bounds = win.isMaximized() ? win.getNormalBounds() : win.getBounds()
      cache.setSetting(
        KEY_WINDOW_BOUNDS,
        JSON.stringify({
          x: bounds.x,
          y: bounds.y,
          width: bounds.width,
          height: bounds.height,
          isMaximized: win.isMaximized()
        })
      )
    } catch {
      // Ignore transient persistence errors during shutdown
    }
  }
  const schedulePersistBounds = () => {
    if (saveBoundsTimer) clearTimeout(saveBoundsTimer)
    saveBoundsTimer = setTimeout(persistWindowBounds, 300)
    saveBoundsTimer.unref?.()
  }
  win.on('move', schedulePersistBounds)
  win.on('resize', schedulePersistBounds)
  win.on('maximize', schedulePersistBounds)
  win.on('unmaximize', schedulePersistBounds)
  win.on('close', (event) => {
    if (saveBoundsTimer) {
      clearTimeout(saveBoundsTimer)
      saveBoundsTimer = null
    }
    persistWindowBounds()
    if (shouldHideToTrayOnClose()) {
      event.preventDefault()
      win.hide()
    }
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url)
    }
    return { action: 'deny' }
  })

  win.webContents.on('will-navigate', (event, url) => {
    if (isAllowedRendererNavigation(url)) {
      return
    }
    event.preventDefault()
    if (/^https?:\/\//i.test(url)) {
      void shell.openExternal(url)
    }
  })

  const show = () => watcher.setWindowVisible(true)
  const hide = () => {
    if (!notificationsEnabled()) watcher.setWindowVisible(false)
  }
  win.on('show', show)
  win.on('focus', show)
  win.on('hide', hide)
  win.on('minimize', hide)
  win.on('closed', () => {
    // On macOS, closing the window leaves CalCode running in the Dock; keep watching while notifications are on.
    if (process.platform !== 'darwin' || !notificationsEnabled()) {
      watcher.setWindowVisible(false)
    }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

const calcodeUserDataDir = join(app.getPath('appData'), 'calcode')
const legacyUserDataDir = join(app.getPath('appData'), 'ai-session-gantt')
app.setPath('userData', calcodeUserDataDir)
app.setName('CalCode')
if (process.platform === 'win32') {
  app.setAppUserModelId('com.local.calcode')
}
// Recovery assumes the previous scheduler is gone. Lock before migration or any database access.
const isPrimaryInstance = app.requestSingleInstanceLock()
if (!isPrimaryInstance) app.quit()

app.whenReady().then(async () => {
  if (!isPrimaryInstance) return
  if (process.platform === 'win32') {
    nativeTheme.themeSource = 'light'
  }
  const systemLanguage = app.getPreferredSystemLanguages()[0] || app.getLocale()
  initializeLanguage('system', systemLanguage)
  if (!app.isPackaged) app.dock?.setIcon(join(app.getAppPath(), 'build/icon.png'))

  try {
    await migrateLegacyUserData(legacyUserDataDir, calcodeUserDataDir)
  } catch (err) {
    const reason = err instanceof MigrationConflict ? err.message : t('请检查应用数据目录的访问权限和磁盘空间。')
    dialog.showErrorBox(t('CalCode 旧数据迁移失败'), t('{0}\n\n旧数据已保留，请排除问题后重新启动。', reason))
    app.quit()
    return
  }

  const helperPath = resolveCalendarHelperPath()
  const dbPath = join(app.getPath('userData'), 'app-cache.sqlite')

  const newProfile = !existsSync(dbPath)
  const cache = new AppCacheDb(dbPath)
  initializeLanguage(cache.getSetting('language'), systemLanguage)
  const detachedRunner = new DetachedCliRunner({
    runsDir: join(app.getPath('userData'), 'cli-runs')
  })
  try {
    detachedRunner.pruneOldRuns()
  } catch {
    // Best-effort cleanup of stale detached CLI run directories.
  }
  const keepEventIds = new Set(
    cache
      .listCalendarAutomations({ includeOpen: 'runs' })
      .filter((a) => {
        if (!a.activeRunId || !a.agentTool || a.runState === 'stopping' || isSubtaskClosed(a)) return false
        const meta = detachedRunner.readMeta(a.activeRunId)
        return Boolean(meta && (detachedRunner.isAlive(meta) || meta.finishedAt !== null))
      })
      .map((a) => a.eventId)
  )
  const { recoveredRunningSessions } = cache.recoverInterruptedAutomations({ keepEventIds })
  const secretKeyPath = join(app.getPath('userData'), '.local-secret.key')
  const localSafeStorage = createLocalKeySafeStorage(secretKeyPath)
  const settingsStore = new SettingsStore(cache, localSafeStorage)
  settingsStore.initializeOnboarding(newProfile)
  let mainWindow: BrowserWindow | null = null
  let tray: Tray | null = null
  let quitting = false
  const notificationsEnabled = () => !quitting && settingsStore.replyNotificationsEnabled()

  const shouldHideToTrayOnClose = () =>
    process.platform === 'win32' &&
    !quitting &&
    Boolean(tray) &&
    settingsStore.closeToTrayEnabled()

  function focusMainWindow() {
    if (!mainWindow || mainWindow.isDestroyed()) {
      mainWindow = createMainWindow(watcher, notificationsEnabled, cache, shouldHideToTrayOnClose)
      mainWindow.on('show', checkExternalChanges)
      mainWindow.on('focus', checkExternalChanges)
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
    return mainWindow
  }

  const activeNotifications = new Set<Notification>()

  function sendNotification(payload: { title: string; body: string }) {
    if (!notificationsEnabled() || !Notification.isSupported()) return
    const notification = new Notification({
      title: redactSecrets(payload.title),
      body: redactSecrets(payload.body)
    })
    activeNotifications.add(notification)
    const release = () => activeNotifications.delete(notification)
    notification.on('click', () => {
      release()
      if (!quitting) focusMainWindow()
    })
    notification.on('close', release)
    notification.on('failed', (_event, error) => {
      release()
      console.warn(`[calcode] Native notification failed: ${error}`)
      if (process.platform === 'darwin' && (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isFocused())) {
        app.dock?.bounce('informational')
      }
    })
    notification.show()
  }

  let remoteAccessServiceRef: RemoteAccessService | undefined

  function send<K extends keyof typeof IPC_EVENTS>(
    name: K,
    ...args: IpcEventArgs<K>
  ) {
    if (quitting) return
    remoteAccessServiceRef?.broadcastEvent(name, args)
    if (!mainWindow || mainWindow.isDestroyed()) return
    const target = mainWindow.webContents
    if (isAllowedRendererNavigation(target.getURL())) target.send(IPC_EVENTS[name], ...args)
  }

  const notifier = new ReplyNotifier({ isEnabled: notificationsEnabled, sendNotification })

  const adapters = {
    codex: createCodexAdapter(),
    antigravity: createAntigravityAdapter(),
    agy: createAgyAdapter(),
    opencode: createOpenCodeAdapter(),
    'claude-code': createClaudeCodeAdapter(),
    'deepseek-harness': createDeepSeekHarnessAdapter()
  }

  let triageQueueService: TriageQueueService | null = null
  let workTaskServiceRef: WorkTaskService | undefined
  let calendarSessionSchedulerRef: CalendarSessionScheduler | undefined
  let taskDeliveryVerifierRef: TaskDeliveryVerifier | undefined
  let outboxServiceRef: AutomationOutboxService | undefined
  let orchestratorRef: BoardOrchestrator | undefined

  const streams = createChatStreamSender(
    event => send('onTaskChatProgress', event),
    event => send('onSessionChatStream', event)
  )

  const handleTurnCancelled = (tool: ToolType, sessionId: string) => {
    const matched = cache
      .listCalendarAutomationsForSession(tool, sessionId)
      .find((a) => !isSubtaskClosed(a) && (a.runState === 'running' || a.runState === 'stopping'))
    if (matched) {
      const isStopping = matched.runState === 'stopping'
      const settled = cache.updateCalendarAutomationRuntime(
        matched.eventId,
        isStopping
          ? {
              ...(matched.status === 'running' || matched.status === 'preparing' || matched.status === 'queued'
                ? { status: matched.createdSessionId ? 'created' : 'pending' }
                : {}),
              runState: 'cancelled',
              autoCreateSession: false,
              activeRunId: null,
              closedReason: matched.closedReason ?? 'stopped',
              closedAt: matched.closedAt ?? Date.now(),
              lastError: null
            }
          : {
              runState: matched.prNumber ? 'in_review' : 'ready',
              activeRunId: null,
              lastError: null
            }
      )
      if (settled) {
        triageQueueService?.notifyBoardUpdated()
        send('onCalendarAutomationUpdated', settled)
        send('onAutomationUpdated')
      }
    }
  }

  const sshWorkerManager = new SshWorkerManager({
    cache,
    workerBundlePath: join(app.getAppPath(), 'out', 'worker', 'calcode-worker.mjs'),
    onWorkersUpdated: (workers) => {
      send('onRemoteWorkersUpdated', workers)
    },
    onSessionStream: (event) => {
      if (event.started) {
        notifier.markAnswering(event.tool, event.sessionId)
      }
      triageQueueService?.handleSessionStreamEvent(event)
      streams.session(event)
    },
    onRemoteTurnCompleted: (tool, sessionId, outcome, origin) => {
      void syncTurnFinishedNotification(tool, sessionId, outcome)
      const matched = cache
        .listCalendarAutomationsForSession(tool, sessionId)
        .find((a) => !isSubtaskClosed(a))
      if (matched && taskDeliveryVerifierRef) {
        void taskDeliveryVerifierRef.verifySubtaskAfterTurn(matched.eventId, outcome, { origin })
      }
    },
    onRemoteTurnCancelled: handleTurnCancelled,
    onRemoteSessionsChanged: () => {
      if (quitting || !orchestratorRef) return
      orchestratorRef.invalidateSessionIndex()
      void orchestratorRef
        .refreshActiveWindow()
        .then((snapshot) => {
          if (snapshot) send('onBoardUpdated', snapshot)
        })
        .catch(() => undefined)
    }
  })

  const externalChanges = cache.trackExternalChanges()
  function checkExternalChanges() {
    if (quitting) return
    try {
      if (!externalChanges()) return
      // Another CalCode connection can create tasks and bindings without
      // going through this process's IPC mutation handlers.
      orchestrator.invalidateSessionIndex()
      calendarMutated()
    } catch {
      console.warn('[calcode] Could not check for external calendar changes.')
    }
  }

  async function syncUnlinkedTasks() {
    if (quitting) return
    checkExternalChanges()
    try {
      const snapshot = await orchestrator.syncUnlinkedTasks()
      if (snapshot) {
        send('onBoardUpdated', snapshot)
        triageQueueService?.notifyBoardUpdated()
      }
    } catch {
      if (!quitting) console.warn('[calcode] Session discovery failed.')
    }
  }

  // Callbacks are installed before any of the services are started.
  const watcher = new SessionWatcher({
    adapters,
    onSessionUpdated: (state) => {
      const enriched = orchestrator.enrichRuntimeState(state)
      const boardChanged = orchestrator.applyLiveSessionState(enriched)
      notifier.handleSessionUpdate(enriched)
      send('onSessionUpdated', enriched)
      if (boardChanged) triageQueueService?.notifyBoardUpdated()
    },
    onFallbackTick: syncUnlinkedTasks
  })

  const orchestrator = new BoardOrchestrator({
    cache, settingsStore, adapters, watcher, notifier,
    remoteWorkerSessions: {
      listAllRemoteSessions: (opts) => sshWorkerManager.listAllRemoteSessions(opts),
      loadRemoteSessionState: (workerId, tool, nativeSessionId) =>
        sshWorkerManager.loadRemoteSessionState(workerId, tool, nativeSessionId),
      getWorkerName: (workerId) => sshWorkerManager.getWorkerName(workerId)
    },
    isSessionBusy: (tool, id) =>
      sessionChatService.isSending(tool, id) ||
      calendarSessionScheduler.isStartingSession(tool, id) ||
      sshWorkerManager.isSessionBusy(tool, id),
    isSubtaskDelivering: (eventId) => Boolean(taskDeliveryVerifierRef?.isDelivering(eventId)),
    onAutomationUpdated: automation => {
      send('onCalendarAutomationUpdated', automation)
    }
  })
  orchestratorRef = orchestrator

  function markAutomationSessionAnswering(automation: CalendarEventAutomation) {
    if (
      automation.status !== 'created' ||
      automation.runState !== 'running' ||
      isSubtaskClosed(automation) ||
      !automation.agentTool ||
      !automation.createdSessionId
    ) {
      return
    }
    const ev = cache.getEffectiveCalendarEvent(automation.eventId)
    const taskTitle = ev?.title?.trim() || automation.createdSessionId
    const projectName = ev?.projectName || automation.projectName || ''
    const label = projectName ? `[${projectName}] ${taskTitle}` : taskTitle
    notifier.markAnswering(automation.agentTool, automation.createdSessionId, label)
  }

  async function syncTurnFinishedNotification(
    tool: ToolType,
    sessionId: string,
    outcome?: FirstTurnOutcome,
    attempt = 0
  ): Promise<void> {
    if (quitting || !notifier.isTrackingAnswering(tool, sessionId)) return
    try {
      const { state } = await orchestrator.refreshSessionDetail(tool, sessionId)
      if (quitting || !notifier.isTrackingAnswering(tool, sessionId)) return
      if (state && state.status !== 'answering') {
        const boardChanged = orchestrator.applyLiveSessionState(state)
        notifier.handleSessionUpdate(state)
        send('onSessionUpdated', state)
        if (boardChanged) triageQueueService?.notifyBoardUpdated()
        return
      }
      // CLI process exited, but disk transcript flush may lag slightly behind process exit.
      if (attempt === 0) {
        const retryTimer = setTimeout(() => {
          void syncTurnFinishedNotification(tool, sessionId, outcome, 1)
        }, 800)
        retryTimer.unref?.()
        return
      }
      const failedExit = Boolean(
        outcome &&
          (outcome.resultError ||
            outcome.timeoutReason ||
            (outcome.exitCode !== null && outcome.exitCode !== undefined && outcome.exitCode !== 0) ||
            outcome.signal)
      )
      if (failedExit) {
        const nowTs = Date.now()
        const errText = outcome?.resultError || outcome?.stderrTail?.trim() || ''
        notifier.handleSessionUpdate({
          tool,
          sessionId,
          title: state?.title ?? sessionId,
          status: 'error',
          startedAt: state?.startedAt ?? null,
          endedAt: nowTs,
          lastMessageTs: nowTs,
          turns: errText
            ? [
                {
                  turnIndex: state?.turns.length ?? 0,
                  userSentAt: nowTs,
                  assistantReplyAt: nowTs,
                  blueEndAt: nowTs,
                  userPreview: '',
                  assistantPreview: errText.slice(0, 120),
                  userText: '',
                  assistantText: errText,
                  isQuestioningBack: false
                }
              ]
            : state?.turns ?? []
        })
      }
    } catch {
      // Non-fatal: SessionWatcher fallback poll will pick up subsequent state changes.
    }
  }
  const getBoard = orchestrator.queryBoard.bind(orchestrator)
  const analyticsService = new AnalyticsService({
    cache,
    getBoard,
    getSessionRuntimeState: (tool, sessionId) => orchestrator.getSessionRuntimeState(tool, sessionId)
  })
  orchestrator.setAnalyticsService(analyticsService)

  const sharedMemoryStore = new MemoryStore(join(app.getPath('userData'), 'memory'), cache)
  cache.cleanupOrphanEphemeralThreads()
  const chatAttachmentStore = new ChatAttachmentStore(join(app.getPath('userData'), 'chat-attachments'))
  try {
    chatAttachmentStore.sweepOrphans((storageName) => cache.isChatAttachmentReferenced(storageName))
  } catch {
    // Best-effort startup cleanup of orphaned draft/ephemeral attachment files.
  }

  const taskChatService = new TaskChatService({
    cache,
    settingsStore,
    attachmentStore: chatAttachmentStore,
    memoryStore: sharedMemoryStore,
    getWorkTaskService: () => workTaskServiceRef,
    getCalendarSessionScheduler: () => calendarSessionSchedulerRef,
    getTaskDeliveryVerifier: () => taskDeliveryVerifierRef,
    getOutboxService: () => outboxServiceRef,
    getTriageQueueService: () => triageQueueService ?? undefined,
    getBoard,
    getSessionDetail: (tool, sessionId) => orchestrator.getSessionDetail(tool, sessionId),
    searchSessions: (query, tool) => orchestrator.searchSessions(query, tool),
    getDashboardSnapshot: (input) => analyticsService.getDashboardSnapshot(input),
    listTriageQueue: () => triageQueueService?.listQueue() ?? [],
    onProgress: streams.progress,
    onState: (thread, state) => send('onTaskChatState', thread, state),
    onChatUpdated: threadId => send('onTaskChatUpdated', threadId),
    onAutomationSaved: calendarMutated,
    onReplyCompleted: payload => {
      const isFocused = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused())
      if (!isFocused) {
        sendNotification(buildMainChatNotification(payload))
      }
    }
  })

  const sessionChatService = new SessionChatService({
    cache,
    settingsStore,
    attachmentStore: chatAttachmentStore,
    detachedRunner,
    remoteWorkerChat: {
      sendMessage: (input) => sshWorkerManager.sendSessionMessage(input),
      cancelMessage: (tool, sessionId) => sshWorkerManager.cancelSession(tool, sessionId),
      isSending: (tool, sessionId) => sshWorkerManager.isSessionBusy(tool, sessionId),
      waitForSendDone: (tool, sessionId, timeoutMs) =>
        sshWorkerManager.waitForSessionIdle(tool, sessionId, timeoutMs)
    },
    onStream: event => {
      if (event.started) {
        notifier.markAnswering(event.tool, event.sessionId)
      }
      triageQueueService?.handleSessionStreamEvent(event)
      streams.session(event)
    },
    onTurnCompleted: (tool, sessionId, outcome, origin) => {
      void syncTurnFinishedNotification(tool, sessionId, outcome)
      const matched = cache
        .listCalendarAutomationsForSession(tool, sessionId)
        .find((a) => !isSubtaskClosed(a))
      if (matched && taskDeliveryVerifierRef) {
        void taskDeliveryVerifierRef.verifySubtaskAfterTurn(matched.eventId, outcome, { origin })
      }
    },
    onTurnCancelled: handleTurnCancelled
  })

  triageQueueService = new TriageQueueService({
    cache,
    settingsStore,
    memoryStore: sharedMemoryStore,
    getBoardRows: () => orchestrator.getTriageRows(),
    getSessionDetail: (tool, sessionId) => orchestrator.getSessionDetail(tool, sessionId),
    sendSessionMessage: input => orchestrator.isCompleting(input.tool, input.sessionId)
      ? { ok: false, error: t('正在更新会话完成状态，请稍后再发') }
      : sessionChatService.sendMessage({ ...input, origin: 'manual_chat' }),
    onUpdated: () => send('onTriageUpdated'),
    onAutomationUpdated: automation => {
      send('onCalendarAutomationUpdated', automation)
    },
    onAutomationMutated: calendarMutated,
    sendNotification,
    recordMainChatReceipt: receipt => taskChatService.recordHandoffReceipt(receipt),
    updateMainChatReceiptStatus: (messageId, patch) =>
      taskChatService.updateHandoffReceiptStatus(messageId, patch),
    onBoardChanged: () => {
      void orchestrator
        .refreshActiveWindow()
        .then(snapshot => {
          if (snapshot) send('onBoardUpdated', snapshot)
        })
        .catch(() => undefined)
    }
  })

  const agentLauncher = new AgentLauncherService({ settingsStore, detachedRunner })
  const launchRoutedSession = (input: Parameters<AgentLauncherService['launchSession']>[0]) =>
    input.workerId
      ? sshWorkerManager.launchAgentSession(input.workerId, input)
      : agentLauncher.launchSession(input)
  const cancelRoutedLaunchSession = (input: { tool: ToolType; sessionId: string }) =>
    isRemoteSessionId(input.sessionId)
      ? sshWorkerManager.cancelSession(input.tool, input.sessionId)
      : agentLauncher.cancelSession(input.tool, input.sessionId)
  const inspectRoutedWorktreeSummary = (
    worktreePath: string,
    baseBranch?: string | null,
    workerId?: string | null
  ) =>
    workerId
      ? sshWorkerManager.getWorktreeSummary(workerId, worktreePath, baseBranch)
      : getWorktreeSummary(worktreePath, baseBranch)

  const workTaskService = new WorkTaskService({
    cache,
    sendSessionMessage: input => sessionChatService.sendMessage(input),
    cancelSessionMessage: input => sessionChatService.cancelMessage(input.tool, input.sessionId),
    cancelLaunchSession: cancelRoutedLaunchSession,
    cancelPendingLaunch: input =>
      calendarSessionSchedulerRef?.cancelPendingLaunch(input.eventId, input.reason) ?? {
        ok: false,
        cancelRequested: false,
        confirmed: true
      },
    isSessionBusy: (tool, id) =>
      sessionChatService.isSending(tool, id) ||
      Boolean(calendarSessionSchedulerRef?.isStartingSession(tool, id)) ||
      sshWorkerManager.isSessionBusy(tool, id),
    isSubtaskDelivering: (eventId) => Boolean(taskDeliveryVerifierRef?.isDelivering(eventId)),
    waitForSessionIdle: async (tool, id, timeoutMs) => {
      const [chatIdle, launchIdle] = await Promise.all([
        sessionChatService.waitForSendDone(tool, id, timeoutMs),
        calendarSessionSchedulerRef
          ? calendarSessionSchedulerRef.waitForStartingSession(tool, id, timeoutMs)
          : Promise.resolve(true)
      ])
      return chatIdle && launchIdle
    },
    getSessionRuntimeState: (tool, id) => orchestrator.getSessionRuntimeState(tool, id),
    launchSession: launchRoutedSession,
    getWorktreeSummary: inspectRoutedWorktreeSummary,
    removeGitWorktree: input =>
      input.workerId
        ? sshWorkerManager.removeGitWorktree(input.workerId, input)
        : removeGitWorktree(input),
    onTurnCompleted: (eventId, outcome, origin) => {
      const auto = cache.getCalendarAutomation(eventId)
      if (auto?.agentTool && auto.createdSessionId) {
        void syncTurnFinishedNotification(auto.agentTool, auto.createdSessionId, outcome)
      }
      if (taskDeliveryVerifierRef) {
        void taskDeliveryVerifierRef.verifySubtaskAfterTurn(eventId, outcome, { origin })
      }
    },
    getDefaultWriteCalendar: () => settingsStore.getDefaultWriteCalendar(),
    onAutomationMutated: calendarMutated,
    onAutomationUpdated: automation => {
      markAutomationSessionAnswering(automation)
      triageQueueService?.notifyBoardUpdated()
      send('onCalendarAutomationUpdated', automation)
    },
    onBoardChanged: () => {
      void orchestrator
        .refreshActiveWindow()
        .then(snapshot => {
          if (snapshot) send('onBoardUpdated', snapshot)
        })
        .catch(() => undefined)
    }
  })
  workTaskServiceRef = workTaskService

  const outboxService = new AutomationOutboxService({
    cache,
    onUpdated: () => {
      triageQueueService?.notifyBoardUpdated()
      send('onAutomationUpdated')
    }
  })
  outboxServiceRef = outboxService

  const taskDeliveryVerifier = new TaskDeliveryVerifier({
    cache,
    workTaskService,
    outboxService,
    getWorktreeSummary: inspectRoutedWorktreeSummary,
    resolveRemoteSource: (dirPath, workerId) =>
      workerId
        ? sshWorkerManager.inspectGit(workerId, dirPath, true).then((r) => r.remoteSource)
        : resolveProjectRemoteSource(dirPath),
    commitAndPush: input =>
      input.workerId
        ? sshWorkerManager.commitAndPushWorktree(input.workerId, input)
        : commitAndPushWorktree(input),
    onAutomationUpdated: automation => {
      triageQueueService?.notifyBoardUpdated()
      send('onCalendarAutomationUpdated', automation)
      send('onAutomationUpdated')
    },
    sendNotification
  })
  taskDeliveryVerifierRef = taskDeliveryVerifier

  const calendarSessionScheduler = new CalendarSessionScheduler({
    cache,
    getBudgetSpent: createDispatchBudgetReader(
      cache,
      (tool, id) => orchestrator.getSessionRuntimeState(tool, id),
      () => settingsStore.getDailyDispatchBudgetUsd()
    ),
    detachedRunner,
    launchSession: launchRoutedSession,
    attachRun: input => agentLauncher.attachRun(input),
    cancelPendingLaunch: input => {
      const remote = sshWorkerManager.cancelPendingLaunch(input.launchKey)
      return remote.ok ? remote : agentLauncher.cancelPendingLaunch(input.launchKey)
    },
    cancelLaunchSession: cancelRoutedLaunchSession,
    cancelSessionMessage: input => sessionChatService.cancelMessage(input.tool, input.sessionId),
    createWorktree: input =>
      input.workerId
        ? sshWorkerManager.createGitWorktree(input.workerId, input)
        : createGitWorktree(input),
    onAutomationUpdated: automation => {
      // The renderer already reloads on creation. Invalidate first, so it sees
      // the new binding even when the board had no unlinked rows.
      if (automation.status === 'created') {
        markAutomationSessionAnswering(automation)
        orchestrator.invalidateSessionIndex()
      }
      triageQueueService?.notifyBoardUpdated()
      send('onCalendarAutomationUpdated', automation)
    },
    onFirstTurnCompleted: (automation, outcome) => {
      if (automation.agentTool && automation.createdSessionId) {
        send('onSessionChatStream', {
          tool: automation.agentTool,
          sessionId: automation.createdSessionId,
          done: true
        })
        void syncTurnFinishedNotification(automation.agentTool, automation.createdSessionId, outcome)
      }
      void taskDeliveryVerifier.verifySubtaskAfterTurn(automation.eventId, outcome)
    },
    sendNotification
  })
  calendarSessionSchedulerRef = calendarSessionScheduler

  function calendarMutated() {
    calendarSessionScheduler.requestTick()
    triageQueueService?.notifyBoardUpdated()
    send('onAutomationUpdated')
  }

  const dispatchTriggerBatch = createDeterministicTriggerDispatcher({
    cache,
    workTaskService,
    outboxService
  })

  const githubAutomationService = new GithubAutomationService({
    cache,
    getBackgroundRunningCount: () => calendarSessionScheduler.backgroundRunningCount,
    dispatchTriggerBatch,
    onUpdated: () => {
      triageQueueService?.notifyBoardUpdated()
      send('onAutomationUpdated')
    },
    onCalendarMutated: calendarMutated,
    onDispatchResumed: () => calendarSessionScheduler.requestTick(200)
  })

  const speechService = new SpeechService({
    helperPath: resolveSpeechHelperPath(),
    onEvent: event => send('onVoiceInputEvent', event),
    requestMicrophoneAccess:
      process.platform === 'darwin'
        ? () => systemPreferences.askForMediaAccess('microphone')
        : undefined
  })

  const chiefOfStaffService = new ChiefOfStaffService({
    cache,
    getChatStates: () => taskChatService.getChatStates(),
    getFlowEfficiencyPct: (now, kind) => briefingFlowEfficiency(orchestrator.getTriageRows(), now, kind),
    listTriageItems: () => triageQueueService?.listQueue() ?? []
  })

  if (isDesktopAppInstalled('antigravity')) {
    provisionProjectAntigravitySidecars(cache.listProjects().filter((p) => !p.workerId))
  }
  const registeredIpcHandlers = new Map<string, (...args: unknown[]) => unknown>()
  const remoteAccessService = new RemoteAccessService({
    cache,
    safeStorage: localSafeStorage,
    appVersion: app.getVersion(),
    invokeChannel: async (channel, args) => {
      const handler = registeredIpcHandlers.get(channel)
      if (!handler) throw new Error(`Channel not registered: ${channel}`)
      return handler(...args)
    },
    onStatusChanged: (status) => {
      if (quitting || !mainWindow || mainWindow.isDestroyed()) return
      const target = mainWindow.webContents
      if (isAllowedRendererNavigation(target.getURL())) {
        target.send(IPC_EVENTS.onRemoteAccessUpdated, status)
      }
    },
    onPairingRequested: (request) => {
      sendNotification({
        title: t('收到新的远程配对请求'),
        body: t('{0} ({1}) 请求连接当前电脑，请在“设置 → 远程访问”中确认。', request.deviceName, request.remoteIp)
      })
    }
  })
  remoteAccessServiceRef = remoteAccessService

  const unregisterIpc = registerIpcHandlers({
    systemLanguage,
    isTrustedSender: ({ sender, senderFrame }) =>
      !!mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents &&
      !!senderFrame && senderFrame === sender.mainFrame && isAllowedRendererNavigation(senderFrame.url),
    orchestrator,
    helperPath,
    cache,
    settingsStore,
    taskChatService,
    sessionChatService,
    calendarSessionScheduler,
    quotaService: createDesktopQuotaService(settingsStore, adapters),
    analyticsService,
    githubAutomationService,
    workTaskService,
    taskDeliveryVerifier,
    outboxService,
    triageQueueService,
    chiefOfStaffService,
    speechService,
    attachmentStore: chatAttachmentStore,
    remoteAccessService,
    sshWorkerManager,
    onHandlerRegistered: (channel, handler) => {
      registeredIpcHandlers.set(channel, handler)
    },
    onBoardChanged: () => {
      void orchestrator
        .refreshActiveWindow()
        .then(snapshot => {
          if (snapshot) send('onBoardUpdated', snapshot)
        })
        .catch(() => undefined)
    },
    onAutomationUpdated: automation => {
      send('onCalendarAutomationUpdated', automation)
    },
    onAutomationMutated: calendarMutated,
    pickProjectFolder: async () => {
      const targetWin =
        mainWindow && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getFocusedWindow()
      const dialogOpts: Electron.OpenDialogOptions = {
        title: t('选择本地项目文件夹'),
        properties: ['openDirectory']
      }
      const res = targetWin
        ? await dialog.showOpenDialog(targetWin, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts)
      if (res.canceled || res.filePaths.length === 0) return null
      return res.filePaths[0]
    },
    pickTaskChatImagePaths: async () => {
      const targetWin =
        mainWindow && !mainWindow.isDestroyed() ? mainWindow : BrowserWindow.getFocusedWindow()
      const dialogOpts: Electron.OpenDialogOptions = {
        title: t('选择图片'),
        properties: ['openFile', 'multiSelections'],
        filters: [{ name: t('图片文件'), extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] }]
      }
      const res = targetWin
        ? await dialog.showOpenDialog(targetWin, dialogOpts)
        : await dialog.showOpenDialog(dialogOpts)
      if (res.canceled || res.filePaths.length === 0) return null
      return res.filePaths
    },
    openDirectoryPath: async (dirPath: string) => shell.openPath(dirPath)
  })
  app.once('before-quit', () => {
    quitting = true
    if (tray) {
      try {
        tray.destroy()
      } catch {
        // Ignore tray destroy errors
      }
      tray = null
    }
    unregisterIpc()
    void remoteAccessService.stop()
    sshWorkerManager.stop()
    streams.stop()
    watcher.stop()
    calendarSessionScheduler.stop()
    taskDeliveryVerifier.stop()
    outboxService.stop()
    githubAutomationService.stop()
    taskChatService.stop()
    sessionChatService.disconnectAll()
    speechService.stopAll()
    agentLauncher.disconnectAll()
    cache.close()
  })

  watcher.start()
  void remoteAccessService.startIfEnabled()
  void sshWorkerManager.startEnabledWorkers()
  calendarSessionScheduler.reattachActiveRuns()
  sessionChatService.reattachActiveRuns()
  calendarSessionScheduler.start()
  outboxService.start()
  githubAutomationService.start()
  if (recoveredRunningSessions.length > 0) {
    const recoveryTimer = setTimeout(() => {
      if (!quitting) void workTaskService.recoverRunningSessions(recoveredRunningSessions)
    }, 3_000)
    recoveryTimer.unref?.()
  }
  const openSettingsFromShell = () => {
    const win = focusMainWindow()
    const openSettings = () => send('onOpenSettings')
    if (win.webContents.isLoadingMainFrame()) win.webContents.once('did-finish-load', openSettings)
    else openSettings()
  }

  const refreshWindowsTray = () => {
    if (process.platform !== 'win32' || quitting) return
    if (!tray) {
      const iconPath = resolveAppIconPath()
      if (!existsSync(iconPath)) return
      try {
        const icon = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 })
        tray = new Tray(icon)
        tray.setToolTip('CalCode')
        tray.on('click', () => {
          if (!quitting) focusMainWindow()
        })
      } catch {
        return
      }
    }
    const loginSettings = app.getLoginItemSettings()
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: t('显示 CalCode'), click: () => focusMainWindow() },
        { label: t('设置...'), click: openSettingsFromShell },
        { type: 'separator' },
        {
          label: t('开机自动启动'),
          type: 'checkbox',
          checked: Boolean(loginSettings.openAtLogin),
          click: (item) => {
            try {
              app.setLoginItemSettings({ openAtLogin: item.checked })
            } catch {
              // Ignore login item errors in unpackaged/restricted environments
            }
          }
        },
        { type: 'separator' },
        { label: t('退出 {0}', 'CalCode'), click: () => app.quit() }
      ])
    )
  }

  const refreshMenu = () => {
    installApplicationMenu(openSettingsFromShell)
    refreshWindowsTray()
  }
  refreshMenu()
  const unsubscribeMenu = subscribeLanguage(refreshMenu)
  app.once('before-quit', unsubscribeMenu)
  focusMainWindow()
  app.on('activate', focusMainWindow)
  app.on('second-instance', focusMainWindow)
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
