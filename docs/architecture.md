# CalCode 整体架构与核心框架文档

> 本文档严格依据当前 `main` 分支源码编写，所有模块路径、类名、数据表、IPC 通道与运行时边界均可在仓库中直接定位。

[English README](../README.md) · [简体中文首页](../README.zh-CN.md) · [参与贡献](../CONTRIBUTING.md) · [路线图](../ROADMAP.md) · [远程访问指南](../android/REMOTE_ACCESS.md)

---

## 目录

- [1. 总体分层与目录结构](#1-总体分层与目录结构)
  - [1.1 总体架构图](#11-总体架构图)
  - [1.2 目录结构与职责边界](#12-目录结构与职责边界)
  - [1.3 Electron IPC 边界与安全模型](#13-electron-ipc-边界与安全模型)
  - [1.4 渲染进程视图与状态管理](#14-渲染进程视图与状态管理)
  - [1.5 共享层与主要依赖关系](#15-共享层与主要依赖关系)
- [2. 核心子系统与数据流](#2-核心子系统与数据流)
  - [2.1 本地 SQLite 持久化与日历同步队列](#21-本地-sqlite-持久化与日历同步队列)
  - [2.2 仓库触发、准入网关与确定性调度队列](#22-仓库触发准入网关与确定性调度队列)
  - [2.3 Git Worktree 隔离与标签共享工作区](#23-git-worktree-隔离与标签共享工作区)
  - [2.4 多智能体只读接入、Detached Runner 与 AGY Client Bridge](#24-多智能体只读接入detached-runner-与-agy-client-bridge)
  - [2.5 幕僚长主会话、工具循环与本地记忆体系](#25-幕僚长主会话工具循环与本地记忆体系)
  - [2.6 甘特图、待决策任务卡与审批 Outbox 闭环](#26-甘特图待决策任务卡与审批-outbox-闭环)
- [3. 跨平台架构边界](#3-跨平台架构边界)
  - [3.1 macOS 完整本地工作主机](#31-macos-完整本地工作主机)
  - [3.2 Windows 本地主机现状与边界](#32-windows-本地主机现状与边界)
  - [3.3 Android 远程轻客户端的连接、认证与协议模型](#33-android-远程轻客户端的连接认证与协议模型)
- [4. 关键代码入口索引](#4-关键代码入口索引)

---

## 1. 总体分层与目录结构

CalCode 是一个基于 **Electron + React + TypeScript + Node 内置 SQLite (`node:sqlite`)** 的本地优先桌面工作台，辅以 **macOS Swift 原生 Helper** 与 **Android WebView 轻客户端**。其核心设计原则是：

1. **严格的前后端边界**：渲染进程仅通过受控的 `window.api` 与主进程通信，不直接接触文件系统、SQLite、密钥存储或子进程。
2. **第三方智能体存储严格只读**：原生会话读取器不修改 Codex、Claude Code、OpenCode、AGY CLI、AGY Client、DeepSeek Harness 的本地记录；任务完成态、依赖关系与审批队列全部保存在 CalCode 本地 SQLite。
3. **确定性编排 + 人工在环（HITL）**：仓库事件准入、并发与预算守卫、交付后处理与外发回评均走确定性规则与持久化队列，外部写操作显式可控。

### 1.1 总体架构图

```mermaid
flowchart TB
    subgraph Renderer["渲染进程 (React 19 + Zustand 5 + Tailwind v4)"]
        Entry["main.tsx (桌面/移动路由分发)"]
        DesktopUI["App.tsx (日历 / 甘特图 / 效能 / 自动化 / 主会话 / 待决策)"]
        MobileUI["MobileAppShell.tsx (Android 轻客户端工作台)"]
        Stores["Zustand Stores (board / calendar / automation / chat / settings)"]
        Bootstrap["useAppBootstrap.ts (全局事件订阅)"]
        Entry --> DesktopUI
        Entry --> MobileUI
        DesktopUI --> Stores
        MobileUI --> Stores
        Bootstrap --> Stores
    end

    subgraph Bridge["安全通信边界"]
        Preload["src/preload/index.ts (contextBridge -> window.api)"]
        RemoteClient["src/renderer/src/platform/remote-client.ts (HTTPS RPC + SSE)"]
        AndroidBridge["AndroidCalCodeBridge (Keystore + SpeechRecognizer)"]
    end

    subgraph Main["Electron 主进程 (src/main/index.ts)"]
        IPC["src/main/ipc.ts (5 组 IPC 注册器 + isTrustedSender)"]
        RemoteSrv["RemoteAccessService (127.0.0.1:18420 /api/*)"]
        Orchestrator["BoardOrchestrator + SessionWatcher + SessionMatcher"]
        Scheduler["CalendarSessionScheduler + WorkTaskService"]
        GithubAuto["GithubAutomationService + DeterministicTriggerDispatcher"]
        Delivery["TaskDeliveryVerifier + AutomationOutboxService"]
        Triage["TriageQueueService + SingleRunApprovalCoordinator"]
        Chat["TaskChatService + ChiefOfStaffService + MemoryStore"]
        Launcher["AgentLauncherService + SessionChatService + DetachedCliRunner"]
        DB["AppCacheDb (SQLite WAL + FTS5)"]
    end

    subgraph NativeAndExt["原生辅助程序与外部生态"]
        SwiftCal["resources/calendar-helper (macOS EventKit)"]
        SwiftSpeech["resources/speech-helper (macOS SFSpeechRecognizer)"]
        CliAgents["CLI 智能体 (codex / claude / agy / opencode / dsh)"]
        AgySidecar["AGY Client Sidecar (bridge.mjs + agentapi)"]
        Adapters["只读会话目录 (~/.codex, ~/.claude, ~/.local/share/opencode, ~/.gemini, ~/.dsh)"]
        Git["Git CLI & Worktrees (~/.calcode/worktrees, ~/.calcode/shared)"]
        RepoCli["gh / glab CLI (GitHub / GitLab)"]
    end

    DesktopUI -->|IPC| Preload --> IPC
    MobileUI -->|window.api 兼容层| RemoteClient -->|HTTPS / SSE| RemoteSrv --> IPC
    MobileUI --> AndroidBridge

    IPC --> Orchestrator & Scheduler & GithubAuto & Delivery & Triage & Chat & Launcher
    Orchestrator & Scheduler & GithubAuto & Delivery & Triage & Chat --> DB
    Orchestrator --> Adapters
    Scheduler --> Git
    Launcher --> CliAgents & AgySidecar
    GithubAuto & Delivery --> RepoCli
    IPC -->|macOS| SwiftCal & SwiftSpeech
```

### 1.2 目录结构与职责边界

| 目录 / 文件 | 层级 | 核心职责 |
| --- | --- | --- |
| `src/main/index.ts` | 主进程入口 | 单实例锁、旧数据迁移、初始化 `AppCacheDb` / `DetachedCliRunner` / 各核心 Service、注册 IPC、窗口生命周期与退出清理 |
| `src/main/cli-runner-entry.ts` | 独立 Runner 入口 | 由 `DetachedCliRunner` 以 `ELECTRON_RUN_AS_NODE=1` 拉起的后台进程，托管 CLI 子进程并将 stdout/stderr 与状态持久化到磁盘 |
| `src/main/agy-client-runner-entry.ts` | AGY Client Runner 入口 | 由 `DetachedCliRunner` 拉起，通过 `antigravity-client-bridge.ts` 与 AGY Client 官方 Sidecar Unix Socket 通信 |
| `src/main/ipc/` | IPC 注册层 | 将 `ElectronAPI` 划分为 5 个域模块：`board-and-settings.ts`、`calendar-and-projects.ts`、`automation-and-triage.ts`、`chat.ts`、`remote-access.ts` |
| `src/main/db/` | 持久化层 | `app-cache.ts` 门面 + `schema.ts` + 9 个领域 Repository，封装 SQLite WAL 事务、后置回调与迁移 |
| `src/main/adapters/` | 只读适配器层 | 6 套智能体本地会话只读解析器与通用 `jsonl-stream-reader.ts`、Codex/Antigravity 配额读取器 |
| `src/main/providers/` | 提供方抽象层 | `AgentProvider` 与 `AgentProviderRegistry`（统一启动/续跑/对话/原生打开计划）、`WorkItemSource` 与 `SourceRegistry` |
| `src/main/services/` | 核心业务服务层 | 调度器、Git Worktree、自动化轮询/派发/Outbox、待决策队列、幕僚长对话/工具/记忆、效能分析、语音、远程访问服务 |
| `src/preload/index.ts` | Preload 桥接 | 使用 `contextBridge.exposeInMainWorld('api', ...)` 静态绑定所有允许的 `IPC_REQUESTS` 与 `IPC_EVENTS` |
| `src/shared/` | 跨进程共享层 | `ElectronAPI` 与领域类型 (`types/`), IPC 通道常量 (`ipc.ts`), 智能体注册元数据 (`agents.ts`), 中英文 i18n (`i18n.ts`, `locales/en/`), 远程白名单与 URL 校验, 依赖求值与 Outbox 策略 |
| `src/renderer/src/` | 渲染进程 | `App.tsx` 桌面工作台、`components/mobile/` 移动轻客户端、`platform/remote-client.ts`、`stores/` Zustand 状态、`utils/` 纯计算工具 |
| `native/` | macOS 原生辅助 | Swift 源码 `calendar-helper/main.swift` (EventKit) 与 `speech-helper/main.swift` (SFSpeechRecognizer) 及本地化 `InfoPlist.strings` |
| `android/` | Android 轻客户端壳 | Gradle Kotlin 项目：`MainActivity.kt` (WebView + Edge-to-Edge + HTTPS 守卫)、`CalCodeBridge.kt` (`EncryptedSharedPreferences` + 语音识别) |
| `scripts/` | 构建与校验脚本 | `build-calendar-helper.sh`、`build-android.mjs`、`check-public-files.mjs`、`third-party-notices.mjs`、`align-macos-version.mjs` |
| `tests/` | 自动化测试 | Vitest 单元测试与集成测试（内存/临时 SQLite、Stub 外部网络与 CLI） |

### 1.3 Electron IPC 边界与安全模型

- **契约唯一真源**：所有通道在 [`src/shared/types.ts`](../src/shared/types.ts) 的 `ElectronAPI` 接口中定义类型，并在 [`src/shared/ipc.ts`](../src/shared/ipc.ts) 中映射为 `IPC_REQUESTS`（132 个请求-响应通道）与 `IPC_EVENTS`（12 个主进程推送事件通道）。
- **Preload 最小暴露**：[`src/preload/index.ts`](../src/preload/index.ts) 开启 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，预绑定每个具名方法，渲染进程无法传入任意 IPC 通道名，也不暴露 `IpcRendererEvent` 对象。
- **主进程发送者校验**：[`src/main/ipc.ts`](../src/main/ipc.ts) 在每个 `ipcMain.handle` 入口调用 `deps.isTrustedSender(event)`，校验 `sender === mainWindow.webContents`、`senderFrame === sender.mainFrame` 且 URL 属于受允许的本地渲染地址（`ELECTRON_RENDERER_URL` 或本地 `out/renderer/index.html`）。
- **导航与外链隔离**：`createMainWindow` 拦截 `will-navigate` 与 `setWindowOpenHandler`，非渲染页导航统一交由 `shell.openExternal`（仅允许 `http(s)://`）并拒绝新建 Electron 子窗口。
- **本地敏感信息存储**：[`src/main/services/settings-store.ts`](../src/main/services/settings-store.ts) 通过 `createLocalKeySafeStorage` 在 `<userData>/.local-secret.key` 生成 32 字节密钥（`0600` 权限，防符号链接追踪），使用 AES-256-GCM（前缀 `ASG2`）加密存储 API Key 与远程配对设备信息到 SQLite，不直接触发 macOS Keychain 弹窗。

### 1.4 渲染进程视图与状态管理

渲染进程在 [`src/renderer/src/main.tsx`](../src/renderer/src/main.tsx) 根据运行环境懒加载两套壳：
- **桌面壳 (`App.tsx`)**：包含四大主区域（`tasks` 甘特图、`calendar` 日历时间盒、`dashboard` 效能复盘、`automation` 项目与仓库自动化）、右侧可折叠的 `TaskRightPanel`（聚合 **幕僚长主会话 / 标签主会话 (`TaskChatPanel`)**、**待决策收件箱 (`TriageInboxPanel`)**、**任务子会话卡片**）以及共享左侧 `AppSidebar`（带 `MiniCalendar` 与 `QuotaBar`）。
- **移动壳 (`MobileAppShell.tsx`)**：当 `installRemoteClientBridgeIfNeeded()` 检测到非 Electron 运行时环境（如 Android WebView 或浏览器），自动注入基于远程 HTTPS JSON-RPC + SSE 的 `window.api` 实现并渲染移动端专属视图。

全局前端状态采用 **Zustand 5**（[`src/renderer/src/stores/`](../src/renderer/src/stores/)）：
- `useBoardStore`：甘特图任务行 `rows`、筛选/排序状态、刷新状态与看板修订号 `boardRevision`。
- `useCalendarStore`：日历/甘特图时间锚点、周期缩放、`calendarPullDecision` 与跳转焦点 `focusTarget`。
- `useAutomationStore`：自动化角标计数 `automationActionCount` 与配置版本号 `automationRevision`。
- `useChatStore`：右侧助手抽屉开关、已打开的任务卡 Tab (`openTaskTabIds`)、待引用附着任务/日程、草稿注入。
- `useSettingsStore`：应用设置快照与设置弹窗开关。
- `useAppBootstrap.ts`：统一挂载 `window.api.onBoardUpdated`、`onSessionUpdated`、`onAutomationUpdated`、`onCalendarAutomationUpdated`、`onTaskChatUpdated`、`onTaskChatState`、`onTaskChatProgress` 等推送事件并驱动对应 Store 局部刷新或失效重拉。

### 1.5 共享层与主要依赖关系

`electron.vite.config.ts` 配置了三个打包目标：`main`（打包 `index`、`cli-runner`、`agy-client-runner` 三个入口）、`preload`、`renderer`。
- **运行时核心依赖**：`react`、`react-dom`、`zustand`、`lucide-react`、`streamdown`（AI 流式 Markdown 渲染）。
- **主进程核心依赖**：直接使用 Node.js 24+ 内置能力（`node:sqlite` 的 `DatabaseSync`、SQLite FTS5 `trigram`、`node:zlib` 的 `zstdDecompressSync`、`node:crypto`、`node:child_process`），核心业务不依赖第三方 ORM 或外部原生 C++ Addon。
- **构建与测试依赖**：`electron`、`electron-builder`、`electron-vite`、`tailwindcss` v4、`typescript`、`vitest`、`happy-dom`。

---

## 2. 核心子系统与数据流

### 2.1 本地 SQLite 持久化与日历同步队列

CalCode 主数据库位于 `<userData>/app-cache.sqlite`（由 `ai-session-gantt` 历史目录平滑迁移而来），以 `WAL` 模式运行并开启外键约束。[`AppCacheDb`](../src/main/db/app-cache.ts) 作为聚合门面，将事务与领域逻辑委托给 9 个 Repository：

| Repository | 负责表 / 数据 | 职责说明 |
| --- | --- | --- |
| `CalendarCacheRepository` | `tasks`, `task_planned_blocks`, `calendar_events_cache`, `calendar_event_automation`, `app_settings (local_calendar_cache_v1)` | 本地日程缓存、`pendingOps` 叠加视图、自动化任务配置与运行时状态、外部写入冲突检测 |
| `SessionLinkRepository` | `task_session_bindings`, `task_session_exclusions`, `gantt_completions`, `session_summaries`, `app_settings` | 任务与多智能体会话 1:N 手动绑定、自动匹配排除墓碑、本地完成态、AI 摘要缓存 |
| `ProjectTagRepository` | `projects`, `tags` | 本地代码项目与工作流模式、带目标/验收标准/预算的轻量分组标签 (`tags`) |
| `TagPlanRepository` | `tag_plan_revisions` | 标签主会话生成的 WBS 拆解草案版本 (`draft` / `confirmed` / `discarded`) |
| `ChatRepository` | `task_chat_messages`, `chat_sessions`, `chat_transcript_entries`, `chat_transcript_fts`, `session_chat_attachments` | 展示消息流、长对话 Transcript、FTS5 trigram 全文索引、压缩游标与图片附件引用 |
| `MemoryMetaRepository` | `memory_entries_meta`, `cos_briefing_runs` | 记忆条目的来源溯源/候选/冲突元数据、幕僚长主动简报去重指纹记录 |
| `AutomationRepository` | `github_trigger_bindings`, `github_trigger_events` | GitHub / GitLab 监听绑定、轮询游标与事件状态机 |
| `TriageOutboxRepository` | `triage_analysis_cache`, `triage_item_state`, `automation_outbox` | 待决策项 AI 分析缓存、优先级/延后/忽略状态、外发回评持久队列 |
| `ReviewReportRepository` | `review_reports` | 本地效能 AI 复盘报告缓存（按 `range` + `day_key` 唯一索引） |

#### 日历双层模型与 EventKit 同步流

```mermaid
flowchart LR
    LocalEdit["UI / 主会话工具修改日程"] -->|"saveCalendarDrafts / rescheduleCalendarEventAtomic"| PendingOps["SQLite pendingOps 队列 (create/update/delete)"]
    PullMac["从 Mac 拉取 (listCalendarEvents)"] -->|"Swift calendar-helper --start/--end"| BaseCache["calendar_events_cache (系统基线快照)"]
    PendingOps --> Effective["getEffectiveCalendarEvents() (基线 + pendingOps 叠加视图)"]
    BaseCache --> Effective
    PushMac["显式同步到 Mac (pushCalendarChanges)"] -->|"逐条乐观锁比对 + Swift --create/--update/--delete"| EventKit["macOS Apple Calendar (EventKit)"]
    EventKit -->|"返回真实 eventId"| Migrate["replaceEventId 迁移绑定与自动化引用"]
```

- **本地优先**：新建、改期或删除日程先在事务内更新 `pendingOps`，不强求立即获得系统日历权限。`saveCalendarDrafts` 对比 `previous` 与当前队列，防止主会话工具与用户并发编辑互相覆盖。
- **逐条确认迁移**：[`calendar-sync.ts`](../src/main/services/calendar-sync.ts) 的 `pushCalendarChanges` 逐条调用 Swift Helper 写入 EventKit；当临时 ID (`local-...`) 被系统分配真实 `eventId` 时，在事务内同步迁移 `task_planned_blocks`、`task_session_bindings`、`calendar_event_automation` 与未发出的 `pendingOps`。若期间本地又产生新编辑，仅重定基线继续保留在本地队列，绝不隐式重放第二次外部写入。

### 2.2 仓库触发、准入网关与确定性调度队列

自动化仓库工单与定时任务采用 **“0-Token 准入网关 → 0-Token 确定性路由 → 调度队列优先级 admission”** 的分层流水线：

1. **只读轮询 (`GithubAutomationService`)**：每 30 秒检查各绑定（受各自 `pollIntervalSec` 与指数退避控制），通过 `gh` / `glab` CLI 拉取 Issue、PR/MR、评论、行内 Review Comment 及默认分支 CI 状态。
2. **硬门禁 (`evaluateHardAdmission` in `trigger-calendar-scheduler.ts`)**：0-Token 过滤：
   - 校验 `enabled` 与 `trustMode`（`off` / `observe` 模式跳过自动派发）；
   - **防回声守卫**：跳过包含 `<!-- calcode:outbox:... -->` 标记的自身回评；
   - 检查事件类型开关、必需标签、人类/Bot 发送者白名单；
   - 个人账号防劫持：本人普通评论默认不触发，除非包含 `/calcode` / `@calcode` 或命中已跟踪的活跃 PR/MR。
3. **确定性路由 (`createDeterministicTriggerDispatcher`)**：
   - `issue` / `pull_request`：按标准化 `sourceRef` 关联已有未关闭任务，否则直接创建 `P1` `immediate` 任务与日历块；
   - `comment` / `review_comment`：按时间顺序合并同批评论；若子任务空闲则通过 `WorkTaskService.attachSubtaskFollowup` 直接续跑，若子任务正在运行则暂存为 `observing`（忙时泊车），待当前回合结束后交接处理；
   - `ci`：为默认分支 CI 失败创建 `P0` `immediate` 任务，且绝不自动写入外部评论。
4. **本地调度队列 (`CalendarSessionScheduler`)**：每 15 秒扫描一次（或由 `calendarMutated()` 触发即时 `tick`）：
   - **依赖求值**：通过 `evaluateTaskDependencies` 检查前置任务 `dependsOnEventIds` 是否全部完成；未就绪或因 `launchMode === 'scheduled'` 未到点则置为 `queued` 或 `pending`；超时未启动且超过 15 分钟宽限期 (`MISSED_GRACE_WINDOW_MS`) 标记为 `missed`；启用 `allowEarlyStart` 时只要依赖已满足即可提前抢占空位。
   - **排序**：按优先级 `P0 > P1 > P2` 排序，同优先级按计划开始时间 `startAt` 与 `updatedAt` FIFO 调度。
   - **三重并发与预算守卫**：
     1. **全局并发上限**：`maxGlobalRunning`（默认 3，可配置 `dispatchPaused` 全局暂停）；
     2. **同目录互斥 (`workDirKeyOf`)**：同一项目目录同时只允许一个任务执行，开启独立 `createWorktree` 的子任务互不阻塞；
     3. **日预算 & 标签预算 (`tag-budget-guard.ts` + `daily-budget-approvals.ts`)**：当当日全局估算支出或单标签累计支出超限时阻塞自动派发，并在工作台生成一次性 `DailyBudgetReview` 人工放行卡片。

### 2.3 Git Worktree 隔离与标签共享工作区

为使多个编码智能体在同一仓库并行开发而不发生工作区冲突，[`project-git-service.ts`](../src/main/services/project-git-service.ts) 与 [`tag-shared-dir.ts`](../src/main/services/tag-shared-dir.ts) 提供双重目录机制：

- **仓库级互斥锁 (`withRepoGitLock`)**：对同一父仓库的 `git fetch`、`git worktree add/remove`、`git branch -D` 串行化，防止并行子任务触发 `.git/index.lock` 竞争。
- **隔离路径与分支命名**：默认在 `~/.calcode/worktrees/<projectSlug>/<taskSlug>-<YYYYMMDD-HHmm>-<rand4>` 创建工作树与同名分支（默认基于项目配置的 `baseBranch`）。
- **幂等复用校验 (`verifyWorktree`)**：任务重跑或恢复时校验 `.git` 公共目录指向、`HEAD` 分支与 `git worktree list --porcelain` 一致性，防止误操作到主仓库或其他分支。
- **标签共享目录 (`~/.calcode/shared/<tagId>`)**：同标签下多个独立 Worktree 的智能体通过启动参数 `--add-dir`（及系统提示词指引）获得对标签共享目录的读写权限，用于放置方案设计、接口契约与交接说明，避免共享信息污染代码提交历史。
- **安全清理**：支持在完成单个子任务或关闭标签目标 (`closeTagGoal`) 时预览并清理干净的 Worktree，任何包含未提交改动或未合并内容的脏 Worktree 会被自动保留。

### 2.4 多智能体只读接入、Detached Runner 与 AGY Client Bridge

#### 6 大智能体的只读数据源与控制能力矩阵

| 工具 (`ToolType`) | 显示名 | 本地只读数据源（绝对不修改） | 活跃检测与控制方式 |
| --- | --- | --- | --- |
| `codex` | Codex | `~/.codex`（SQLite 状态库 + rollout `.jsonl`） | `codex` CLI (`exec --json` / `exec resume`)；支持读取配额与打开 Codex/ChatGPT.app |
| `claude-code` | Claude Code | `~/.claude/projects/**/*.jsonl` | `claude` CLI (`--output-format stream-json`)；支持打开 Claude Desktop（含 `claude-code-sessions` fork 跳转解析） |
| `opencode` | OpenCode | `~/.local/share/opencode/opencode.db` (SQLite WAL) | `opencode` CLI (`run --format json` / `--session`)；支持打开 OpenCode.app |
| `agy` | AGY CLI | `~/.gemini/antigravity-cli`（`conversations/*.db` + `brain/<id>` + `.pbtxt`） | `agy` CLI（仅 CLI，无独立桌面端） |
| `antigravity` | AGY Client | `~/.gemini/antigravity`（`conversations/*.db` + `brain/<id>` + `.pbtxt`） | 通过官方 **Sidecar Bridge** 创建与续跑自动化会话；非 Sidecar 原生会话仅只读浏览并跳转桌面端继续 |
| `deepseek-harness` | DeepSeek Harness | `~/.dsh`（ZSTD 多帧压缩 rollout 日志 `.jsonl.zstd`） | `dsh` CLI（如配置）；支持打开 DeepSeek Harness.app |

> **实时监听机制 (`SessionWatcher`)**：对 JSONL/ZSTD 会话使用按文件 `fs.watch`（500ms 防抖），对 OpenCode SQLite WAL 使用目录级监听过滤 `.db/.db-wal`（1500ms 节流），配合窗口可见时 10 秒兜底轮询与指纹去重；主窗口隐藏且关闭通知时自动暂停监听以节省资源。

#### DetachedCliRunner 与重启热恢复

```mermaid
sequenceDiagram
    participant Main as 主进程 (AgentLauncher / SessionChat)
    participant Runner as DetachedCliRunner
    participant Entry as cli-runner-entry.ts (独立 Node 进程)
    participant Child as CLI 工具 / agy-client-runner

    Main->>Runner: startRun(executable, args, stdinPayload, cwd)
    Runner->>Runner: 写入 spec.json / meta.json / runner.lock (0600)
    Runner->>Entry: spawn(ELECTRON_RUN_AS_NODE=1, detached: true)
    Entry->>Entry: 读取并立即 unlink(spec.json) 防令牌落盘残留
    Entry->>Child: spawn(executable, args) 并重定向 stdout.log / stderr.log
    Runner-->>Main: 增量 tail stdout.log/stderr.log，提取 sessionId
    Note over Main,Entry: 若 CalCode 主进程重启
    Main->>Runner: 启动时 reattachActiveRuns()
    Runner->>Runner: 校验 meta.json 与 runner.lock nonce (防 PID 复用伪造)
    Runner-->>Main: 重新挂载日志流与结束回调，继续完成后续交付核验
```

- **凭据安全**：`cli-runner-entry.ts` 读取 `spec.json` 后立即 `unlinkSync`，避免提示词或环境变量长期落盘。
- **防 PID 复用**：通过 `lockToken`（写入 `runner.lock` 与 `meta.json` 的随机 nonce）确认后台进程仍属于本次任务。

#### AGY Client 官方 Sidecar Bridge 机制

[`antigravity-client-bridge.ts`](../src/main/services/antigravity-client-bridge.ts) 为 AGY Client 提供受控的本地桥接：
- 按项目主仓库（解决 Git Worktree 到主仓库路径的归一化）在 `~/.gemini/config/sidecars/calcode-<slug>-<hash8>/` 生成 `sidecar.json`、`run-bridge.sh` 与 `bridge.mjs`，预先声明 `workspace_uris`（含主仓库、`~/.calcode/worktrees`、`~/.calcode/shared`）与受限 `access_grants`（仅只读/常规 `git` 命令）。
- `bridge.mjs` 监听受 `0700` 保护的 Unix Domain Socket，内部调用 AGY Client 宿主注入环境的 `agentapi`（`new-conversation` / `send-message --as-user` / `list-background-tasks`）并轮询本地 Language Server 状态与 `transcript.jsonl` / `conversations/<id>.db`，通过 `agy-client-runner-entry.ts` 接入同一套 `DetachedCliRunner` 生命周期。

### 2.5 幕僚长主会话、工具循环与本地记忆体系

[`TaskChatService`](../src/main/services/task-chat-service.ts) 驱动右侧全局 **主会话 (`threadId = 'main'`)** 与 **标签主会话 (`threadId = 'tag:<tagId>'`)**：

- **双传输通道与技能路由**：支持任意 OpenAI 兼容 Provider（[`openai-client.ts`](../src/main/services/openai-client.ts)）以及直接复用本地 CLI 智能体（[`cli-chat-transport.ts`](../src/main/services/cli-chat-transport.ts)，通过 `agent:<tool>` Provider ID）。内置三个渐进式披露技能（`/总结`、`/规划`、`/拆解`），定义于 [`calcode-skills.ts`](../src/main/services/calcode-skills.ts)，模型也可主动通过 `load_skill` 按需加载。
- **全局主会话内置工具 (`MANUAL_CHAT_TOOLS` in `calcode-tools.ts`)**：聚合 5 组模块化工具定义（`tools/memory-and-skill-tools.ts` 记忆与技能、`tools/board-and-session-tools.ts` 看板与会话取证、`tools/calendar-tools.ts` 日历排期、`tools/automation-control-tools.ts` 自动化状态与任务派发/控制、`tools/chief-of-staff-tools.ts` 幕僚长编排与推进）。
- **只读问题调查支线 (`side-chat-service.ts`)**：从已定稿复盘消息发起临时支线（`threadId` 独立且带 `ephemeral` 清理机制），不暴露任何写入工具，避免污染主会话上下文。
- **长对话上下文裁剪与压缩 (`context-pruner.ts` + `context-compactor.ts`)**：
  - 提示词前缀采用 **冻结记忆快照（Frozen Snapshot）**，保证会话段内系统提示字节级稳定以命中服务端 Prompt Cache；
  - 单轮内先对旧工具返回结果做内存中裁剪，当接近上下文预算上限时触发 `compactSessionTranscript` 生成摘要并校验关键标识符（Task ID、Session ID、PR 号等）不丢失。
- **本地 Markdown 记忆 + SQLite 元数据审批 (`MemoryStore`)**：
  - 物理文件位于 `<userData>/memory/`：`USER.md`（用户画像，上限 1400 字符）、`MEMORY.md`（长期项目与决策记忆，上限 2200 字符）以及 `daily/YYYY-MM-DD.md`（以本地时间 **04:00 AM** 作为逻辑日边界）。
  - 所有写入先经过密钥模式与 Prompt 注入拦截校验（`validateMemoryContent`）。高影响偏好/规则先进入 `memory_entries_meta` 表的 `candidate` 或 `conflict` 状态，由用户在 UI 显式点击批准或裁决冲突后再同步原子落盘到对应 Markdown 文件。
  - 全量对话明细同步写入 SQLite FTS5 `chat_transcript_fts`（`trigram` 分词），支持中英文子串级 `search_chat_history`。
- **确定性幕僚长简报 (`ChiefOfStaffService`)**：本地零模型成本聚合高杠杆阻塞项、流效率、超预算审批与集中验收窗口；主动提醒严格遵循模式（静默/平衡/主动）、冷却时间（45 分钟 / 15 分钟）、个人专注日程（非自动化日历块内抑制打扰）与指纹去重（`cos_briefing_runs`）。

### 2.6 甘特图、待决策任务卡与审批 Outbox 闭环

```mermaid
stateDiagram-v2
    [*] --> pending: 创建自动化日程
    pending --> queued: 未到时间 / 依赖未满足 / 并发或预算受限
    queued --> preparing: 调度槽位就绪，创建 Git Worktree
    preparing --> running: DetachedCliRunner 启动 Turn 1
    running --> waiting_human: 智能体反问 / 需要人工介入
    running --> failed: 非零退出 / 超时 / 无产出改动
    running --> ready: Turn 1 正常完成 (local_only / push)
    running --> in_review: 已自动提交并创建 PR/MR (create_pr)
    ready --> completed: 人工确认完成并关闭子任务
    in_review --> completed: 人工验收并关闭子任务
    waiting_human --> running: 用户在待决策收件箱回复 / 续跑
    failed --> running: 人工重试 / 追加跟进
    completed --> [*]
```

- **看板装配 (`BoardOrchestrator` + `SessionMatcher`)**：
  1. 从 SQLite 读取日历时间窗内的任务、自动化配置与 1:N 手动绑定；
  2. 通过 `SessionMatcher` 对唯一同名且未认领的会话给出只读自动建议（`auto` 建议绝不授予归档原会话的权限）；
  3. 并发调用各 `AgentAdapter.loadSessionState` 获取对话轮次、状态（`answering` / `questioning` / `answered` / `error` / `completed`）、活跃耗时与等待时长，合成 `BoardSnapshot` 推送到 `GanttBoard` 与 `AnalyticsService`。
- **工作台与集中验收 (`workbench.ts`)**：识别用户日历上的集中验收窗（`reviewScope`），将等待人工处理的任务、待确认标签草案与超预算审批映射为可操作议程 (`buildReviewAgenda`)。
- **待决策收件箱与防陈旧锁 (`TriageQueueService` + `SingleRunApprovalCoordinator`)**：
  - 按优先级基础分（`P0: 10000 / P1: 5000 / P2: 1000`）+ 类别分（报错/中断/等待人工 > 反问 > 错过 > 待验收）+ 等待时长聚合排序；
  - 对非交互式客户端暂不支持的单次运行权限放行（`probeApprovalCapability` 返回 `{ supported: false }`），诚实降级引导至原桌面端；支持使用 `ReviewVersionToken` 乐观并发锁与 `idempotencyKey` 防止手机/桌面双端重复提交决策。
- **确定性交付后处理 (`TaskDeliveryVerifier`)**：
  - 仅对自动化触发的回合执行交付检查（手动对话回合 `origin === 'manual_chat'` 绝不自动 push 或开 PR）；
  - 根据 `deliveryMode`（`local_only` / `push` / `create_pr`）校验 Worktree 改动、提交推送或创建 PR/MR，**明确止步于创建 PR/MR，不做隐蔽重试或静默自动合并**，最终验收与关闭始终留给人类。
- **外发回评 Outbox 闭环 (`AutomationOutboxService`)**：
  - 仅 `trustMode === 'auto'` 的绑定可按 `replyMode`（`auto` / `draft` / `off`）入队；
  - 按工单串行保证发送顺序（如 `acknowledgement` 先于 `result`），发送前先在远端查询并校验幂等标记 `<!-- calcode:outbox:<id> -->` 确保 100% 幂等、绝不重复刷屏；所有外发文本自动经过 `redactSecrets` 脱敏。

---

## 3. 跨平台架构边界

### 3.1 macOS 完整本地工作主机

当前 `main` 分支明确以 **macOS 14+ Apple Silicon (`arm64`)** 为首选完整桌面工作主机（见 `electron-builder.yml` 与 `ROADMAP.md`）：

- **系统日历集成**：通过 `scripts/build-calendar-helper.sh` 编译 `native/calendar-helper/main.swift` 为 `resources/calendar-helper`（`arm64-apple-macosx14.0`），基于 macOS `EventKit` 实现系统日历列表、跨日历窗口拉取、事件创建/修改/删除及重复日程跨度 (`thisEvent` / `futureEvents`) 同步。
- **原生语音输入**：编译 `native/speech-helper/main.swift` 为 `resources/speech-helper`，基于 `AVFoundation` + `Speech` (`SFSpeechRecognizer`) 向主进程输出 NDJSON 实时转写流，并结合 `VoiceTranscriptAccumulator` 防止停顿后重置已识别前缀。
- **桌面生态拉起与桥接**：`native-launcher.ts` 通过 `open -b` / URL Scheme / AppleScript（支持 iTerm2 与 Terminal.app）一键跳转各智能体原生客户端；`antigravity-client-bridge.ts` 自动向 `~/.gemini/config/sidecars/` 注入 AGY Client Sidecar 并通过 `open [-g] -a Antigravity` 唤醒桌面端。
- **窗口与后台保活**：无边框 `hiddenInset` 标题栏；关闭主窗口时若开启回复通知，macOS 端保留 Dock 常驻与后台调度/监听不退出。

### 3.2 Windows 本地主机现状与边界

依据当前 `main` 分支代码现状，Windows 处于**共享核心兼容、原生宿主机能力未完备**状态：

- **已兼容共享层**：
  - Electron 主进程核心服务（`AppCacheDb`、`BoardOrchestrator`、`TaskChatService`、`CalendarSessionScheduler`、`GithubAutomationService`、`RemoteAccessService`）全部基于跨平台 Node.js API；
  - `RemoteAccessService` 在 `/api/health` 与认证身份中原生识别 `win32 -> 'windows'`；
  - `cli-runner-entry.ts`、`agent-launcher-service.ts`、`session-chat-service.ts`、`cli-runtime.ts` 在子进程派生与终止处已显式使用 `process.platform !== 'win32'` 区分 POSIX 进程组 (`detached: true` / `process.kill(-pid)`) 与 Windows 直接子进程终止。
- **当前未落地 / 仅限 macOS 的边界**：
  - `electron-builder.yml` 目前仅配置 `mac`（`dir` 与 `dmg`，`arm64`）打包目标，尚未配置 Windows 安装包目标；
  - `native/calendar-helper`（EventKit）与 `native/speech-helper`（SFSpeechRecognizer）为 macOS Swift 二进制，尚无 Windows 系统日历（如 CalDAV/本地专用后端）与 Windows 原生语音 Helper；Windows 若调用系统日历拉取/推送或语音输入会直接失败并回退为纯本地 SQLite 日历排期；
  - `cli-runtime.ts`（扫描 `/Applications` `.app`、按 `:` 分割 `PATH`）、`native-launcher.ts`（AppleScript 与 `~/Library/Application Support`）及 `antigravity-client-bridge.ts`（`/bin/sh` 脚本与 Unix Socket）目前按 macOS/POSIX 约定实现。

### 3.3 Android 远程轻客户端的连接、认证与协议模型

CalCode Android 客户端定位为**纯远程轻量工作台**：不在手机端运行任何 CLI 智能体、Git 仓库或业务 SQLite，所有业务数据与操作均实时代理到用户自己的 macOS / Windows 桌面宿主主机。

```mermaid
sequenceDiagram
    participant Phone as Android 客户端 (WebView + remote-client.ts)
    participant Native as Android 原生层 (MainActivity.kt + CalCodeBridge.kt)
    participant Proxy as 用户自托管 HTTPS 反代/隧道 (Nginx/Caddy/Tailscale/CF)
    participant Host as 桌面端 RemoteAccessService (127.0.0.1:18420)

    Note over Phone,Native: 1. 安全传输校验
    Phone->>Phone: validateRemoteUrl() 拒绝公网 HTTP
    Native->>Native: shouldInterceptRequest() 拦截非私有网段 HTTP/WS (403)

    Note over Phone,Host: 2. 一次性配对与人工批准
    Host-->>Host: 设置页生成 6 位短期配对码 (TTL 60~900s, 最多试错 5 次)
    Phone->>Proxy: POST /api/pair/request { code, deviceName, pollSecret }
    Proxy->>Host: 转发配对请求
    Host-->>Host: 桌面端通知并等待人工批准 (approveRemotePairing)
    Phone->>Proxy: POST /api/pair/poll { requestId, pollSecret }
    Host-->>Phone: 一次性下发 Bearer Token (ccr_...)
    Phone->>Native: setSecureItem() 写入 EncryptedSharedPreferences (AES256_GCM)

    Note over Phone,Host: 3. 业务 RPC 与实时事件流
    Phone->>Host: POST /api/events/ticket (Bearer) -> 获取 30s 单次 SSE Ticket
    Phone->>Host: GET /api/events?ticket=...&lastEventId=... (SSE 长连接 + 20s 心跳)
    Phone->>Host: POST /api/rpc/<channel> (Bearer + X-CalCode-Protocol + X-Idempotency-Key)
```

1. **纯私有自托管与 HTTPS 强制策略**：
   - 桌面端 `RemoteAccessService` 默认关闭，开启后默认仅监听 `127.0.0.1:18420`，且仅提供 `/api/*` 纯接口，不托管网页静态资源。
   - **双端传输拦截**：共享模块 [`src/shared/remote-url.ts`](../src/shared/remote-url.ts) 与 Android 原生 [`MainActivity.kt`](../android/app/src/main/java/com/calcode/android/MainActivity.kt) 均强制公网域名与公网 IP 必须使用 `https://`；仅回环地址（`localhost` / `127.0.0.1` / `::1` / `10.0.2.2`）、RFC1918 私网段与 Tailscale CGNAT（`100.64.0.0/10`）允许 HTTP 直连。
2. **每设备独立凭证与分级权限**：
   - 桌面端不存明文 Token，仅保存 `tokenSalt + SHA-256(salt:token)`，设备记录使用 `safeStorage` 加密后落盘 `app_settings`。
   - 支持设备级权限作用域 `read`（仅只读查询，不能触发/回复/停止/删改）与 `operate`（完整业务操作），支持桌面端单设备撤销或一键撤销全部设备（立即断开 SSE 并返回 `401 DEVICE_REVOKED`）。
3. **业务白名单与协议防线 (`src/shared/remote-whitelist.ts`)**：
   - **严禁远程暴露能力**：不暴露任意 IPC、本地目录选择器、文件读取器、API Key/LLM Provider 管理及远程配置管理端点。
   - **敏感操作二次确认**：标注 `sensitive: true` 的通道（如 `completeSubtask`、`stopSubtask`、`approveOutboxItem`、`submitSingleRunApproval`、`closeTagGoal` 等）必须携带请求头 `X-CalCode-Confirm: confirmed`。
   - **幂等去重与限流**：支持 `X-Idempotency-Key`（5 分钟缓存窗口）与按 IP/设备的滑动窗口限流；协议版本头 `X-CalCode-Protocol` 不兼容时返回 `426 PROTOCOL_MISMATCH`。
4. **断线重连与旧 WebView 兼容构建**：
   - 服务端维护最近 500 条事件环形缓冲（`SSE_REPLAY_LIMIT`）及 20 秒心跳；移动客户端断线重连后携带 `Last-Event-ID` 自动补发错过的增量事件。
   - [`scripts/build-android.mjs`](../scripts/build-android.mjs) 将 `out/renderer` 拷贝至 `android/app/src/main/assets/www`（由 Android `WebViewAssetLoader` 在 `https://appassets.androidplatform.net/assets/...` 托管），注入移动端 CSP 与安全区 meta，并使用 `postcss` + `lightningcss`（目标 Chrome 88）展开 Tailwind v4 `@layer`、替换 `dvh/svh/lvh` 与独立 `translate/rotate/scale`，兼容 Android 10–12 系统自带旧版 WebView。

---

## 4. 关键代码入口索引

| 关注领域 | 关键文件 | 核心导出 / 符号 |
| --- | --- | --- |
| 应用启动与服务装配 | [`src/main/index.ts`](../src/main/index.ts) | `app.whenReady`, `createMainWindow`, `calendarMutated`, `before-quit` |
| Preload & IPC 契约 | [`src/shared/types.ts`](../src/shared/types.ts), [`src/shared/ipc.ts`](../src/shared/ipc.ts), [`src/preload/index.ts`](../src/preload/index.ts), [`src/main/ipc.ts`](../src/main/ipc.ts) | `ElectronAPI`, `IPC_REQUESTS`, `IPC_EVENTS`, `registerIpcHandlers` |
| SQLite Schema 与仓储 | [`src/main/db/schema.ts`](../src/main/db/schema.ts), [`src/main/db/app-cache.ts`](../src/main/db/app-cache.ts), [`src/main/db/calendar-cache-repository.ts`](../src/main/db/calendar-cache-repository.ts) | `initSchema`, `AppCacheDb`, `OPEN_AUTOMATION_SQL` |
| 日历同步与 EventKit | [`src/main/services/calendar-sync.ts`](../src/main/services/calendar-sync.ts), [`src/main/services/calendar-service.ts`](../src/main/services/calendar-service.ts), [`native/calendar-helper/main.swift`](../native/calendar-helper/main.swift) | `saveCalendarDrafts`, `rescheduleCalendarEventAtomic`, `pushCalendarChanges`, `fetchCalendarEventsWindow` |
| 定时调度与预算依赖 | [`src/main/services/calendar-session-scheduler.ts`](../src/main/services/calendar-session-scheduler.ts), [`src/shared/task-dependencies.ts`](../src/shared/task-dependencies.ts), [`src/main/services/tag-budget-guard.ts`](../src/main/services/tag-budget-guard.ts) | `CalendarSessionScheduler`, `evaluateTaskDependencies`, `evaluateTagAndDailyBudget` |
| 仓库监听与确定性派发 | [`src/main/services/github-automation-service.ts`](../src/main/services/github-automation-service.ts), [`src/main/services/trigger-calendar-scheduler.ts`](../src/main/services/trigger-calendar-scheduler.ts), [`src/main/services/deterministic-trigger-dispatcher.ts`](../src/main/services/deterministic-trigger-dispatcher.ts) | `GithubAutomationService`, `evaluateHardAdmission`, `createDeterministicTriggerDispatcher` |
| Worktree 与标签共享目录 | [`src/main/services/project-git-service.ts`](../src/main/services/project-git-service.ts), [`src/main/services/tag-shared-dir.ts`](../src/main/services/tag-shared-dir.ts) | `createGitWorktree`, `removeGitWorktree`, `withRepoGitLock`, `ensureTagSharedDir` |
| 任务生命周期与工作台 | [`src/main/services/work-task-service.ts`](../src/main/services/work-task-service.ts), [`src/main/services/workbench.ts`](../src/main/services/workbench.ts), [`src/main/services/tag-budget-guard.ts`](../src/main/services/tag-budget-guard.ts) | `WorkTaskService`, `workSnapshot`, `TagBudgetGuard` |
| 交付核验与 Outbox | [`src/main/services/task-delivery-verifier.ts`](../src/main/services/task-delivery-verifier.ts), [`src/main/services/automation-outbox-service.ts`](../src/main/services/automation-outbox-service.ts) | `TaskDeliveryVerifier`, `AutomationOutboxService` |
| 多智能体适配与看板 | [`src/main/providers/agent-registry.ts`](../src/main/providers/agent-registry.ts), [`src/main/adapters/types.ts`](../src/main/adapters/types.ts), [`src/main/services/board-orchestrator.ts`](../src/main/services/board-orchestrator.ts), [`src/main/services/session-watcher.ts`](../src/main/services/session-watcher.ts), [`src/main/services/session-matcher.ts`](../src/main/services/session-matcher.ts) | `getDefaultAgentRegistry`, `AgentAdapter`, `BoardOrchestrator`, `SessionWatcher`, `matchTasksToSessions` |
| Detached Runner 与 AGY Bridge | [`src/main/services/detached-cli-runner.ts`](../src/main/services/detached-cli-runner.ts), [`src/main/cli-runner-entry.ts`](../src/main/cli-runner-entry.ts), [`src/main/agy-client-runner-entry.ts`](../src/main/agy-client-runner-entry.ts), [`src/main/services/antigravity-client-bridge.ts`](../src/main/services/antigravity-client-bridge.ts), [`src/main/services/agent-launcher-service.ts`](../src/main/services/agent-launcher-service.ts) | `DetachedCliRunner`, `runAntigravityClientSession`, `ensureAntigravityClientSidecar`, `AgentLauncherService` |
| 幕僚长对话、工具与记忆 | [`src/main/services/task-chat-service.ts`](../src/main/services/task-chat-service.ts), [`src/main/services/calcode-tools.ts`](../src/main/services/calcode-tools.ts), [`src/main/services/calcode-skills.ts`](../src/main/services/calcode-skills.ts), [`src/main/services/memory-store.ts`](../src/main/services/memory-store.ts), [`src/main/services/chief-of-staff-service.ts`](../src/main/services/chief-of-staff-service.ts), [`src/main/services/context-compactor.ts`](../src/main/services/context-compactor.ts) | `TaskChatService`, `MANUAL_CHAT_TOOLS`, `executeCalCodeTool`, `MemoryStore`, `ChiefOfStaffService`, `compactSessionTranscript` |
| 待决策与审批 | [`src/main/services/triage-queue-service.ts`](../src/main/services/triage-queue-service.ts), [`src/main/services/executor-approval-service.ts`](../src/main/services/executor-approval-service.ts) | `TriageQueueService`, `SingleRunApprovalCoordinator`, `probeApprovalCapability` |
| 效能分析与语音 | [`src/main/services/analytics-service.ts`](../src/main/services/analytics-service.ts), [`src/main/services/speech-service.ts`](../src/main/services/speech-service.ts), [`native/speech-helper/main.swift`](../native/speech-helper/main.swift) | `AnalyticsService`, `SpeechService`, `VoiceTranscriptAccumulator` |
| 远程访问与 Android 端 | [`src/main/services/remote-access-service.ts`](../src/main/services/remote-access-service.ts), [`src/shared/remote-whitelist.ts`](../src/shared/remote-whitelist.ts), [`src/shared/remote-url.ts`](../src/shared/remote-url.ts), [`src/renderer/src/platform/remote-client.ts`](../src/renderer/src/platform/remote-client.ts), [`android/app/src/main/java/com/calcode/android/MainActivity.kt`](../android/app/src/main/java/com/calcode/android/MainActivity.kt), [`android/app/src/main/java/com/calcode/android/CalCodeBridge.kt`](../android/app/src/main/java/com/calcode/android/CalCodeBridge.kt), [`scripts/build-android.mjs`](../scripts/build-android.mjs) | `RemoteAccessService`, `getRemoteChannelPolicy`, `validateRemoteUrl`, `installRemoteClientBridgeIfNeeded`, `CalCodeBridge`, `downlevelAndroidCss` |
| 渲染进程主视图与 Stores | [`src/renderer/src/main.tsx`](../src/renderer/src/main.tsx), [`src/renderer/src/App.tsx`](../src/renderer/src/App.tsx), [`src/renderer/src/components/mobile/MobileAppShell.tsx`](../src/renderer/src/components/mobile/MobileAppShell.tsx), [`src/renderer/src/stores/useAppBootstrap.ts`](../src/renderer/src/stores/useAppBootstrap.ts) | `App`, `MobileAppShell`, `mountAppBootstrap` |
