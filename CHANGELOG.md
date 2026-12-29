# Changelog / 更新日志

[English README](README.md) · [中文首页](README.zh-CN.md) · [Roadmap](ROADMAP.md)

All notable changes to CalCode are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/).

## [Unreleased]

- Updated the [CalCode icon](build/icon.png) on macOS and Android and refreshed the screenshots and demo videos in both READMEs.
- Added bilingual [CHANGELOG.md](CHANGELOG.md) and [ROADMAP.md](ROADMAP.md).
- Refreshed the English README hero screenshot to the current **By tag** workspace layout, relocated active README screenshots to `.github/assets/`, removed `docs/` from version control, and added `docs/` to `.gitignore`.

## [1.0.0] - 2026-12-24

Initial open-source release of CalCode (source distribution for macOS 14+ Apple Silicon).

### Added

- **Calendar & Apple EventKit sync**: Local-first calendar drafts with explicit `pendingOps` review before pushing to Apple Calendar via Swift `calendar-helper`, undo/redo history, multi-select batch shortcuts, exact-time range picker, and batched pulls for ranges over 1,460 days.
- **Task Gantt board (flat Task + Tag model)**: Compare planned blocks against actual AI active and waiting-for-human spans across enabled tools. Supports **By tag** (with **Untagged** group) and **By project** grouping, combinable Tag / Source / Priority / Tool / Status filters with **Only** isolation, shared mini calendar, and strictly local task completion.
- **Read-only multi-agent integration**: Strictly read-only native session adapters for **Codex**, **OpenCode**, **Claude Code**, **AGY Client**, **AGY CLI**, and **DeepSeek Harness**, plus detached CLI launch/reply execution (`DetachedCliRunner`) that survives app restarts.
- **Insights dashboard & AI reviews**: Task-first delivery metrics, tag spend distribution, local **Review report** summary bar (zero API calls), and on-demand AI reviews (**AI yesterday report**, **AI today so far**, **AI 7-day**) with inspectable sources and isolated side-thread handoff.
- **Repository automation & HITL triage**: 0-token deterministic trigger dispatching (`DeterministicTriggerDispatcher`) for GitHub (`gh`) and GitLab (`glab`), project-scoped 4-hook workflows (`prepareCommand`, `preRunPrompt`, `defaultVerifyCommand`, `deliveryMode`), isolated Git worktrees, `TaskDeliveryVerifier`, Cursor-style A/B/C decision cards in the **Inbox** triage queue, and idempotent external replies via the **Outbox**.
- **Main Chat assistant & voice input**: Streaming OpenAI-compatible HTTP providers and local CLI agents, isolated side threads, `04:00` cross-day warm handover, live editable Markdown memory (`MEMORY.md` / `USER.md`), screenshot/image attachments, follow-up queue, and native macOS on-device-first voice input (`speech-helper`).
- **Localization & privacy baseline**: Full English and Simplified Chinese UI (`System` / `English` / `简体中文`) with `en` / `zh_CN` / `zh_TW` macOS permission strings, Electron `contextIsolation` + `sandbox` + strict CSP, `0o600` AES-256-GCM local secret storage, outgoing secret redaction, MIT license, `TRADEMARK.md`, `THIRD_PARTY_NOTICES.md`, and `npm run check` verification gate.

### Known Limitations

- Requires **Apple Silicon macOS 14 or later** and source build (`npm ci && npm run build:helper && npm run dev`).
- Local `npm run build:mac` builds use `com.local.calcode` with ad hoc signing and are not notarized for public DMG distribution yet.

---

# 更新日志

本文件记录 CalCode 的重要版本变更，遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与[语义化版本](https://semver.org/lang/zh-CN/)规范。

## [未发布]

- 更新 macOS 和 Android 的 [CalCode 图标](build/icon.png)，同步更新中英文 README 的工作台截图、日历截图和演示视频。
- 新增中英双语 [CHANGELOG.md](CHANGELOG.md) 与 [ROADMAP.md](ROADMAP.md)。
- 将英文首页主图更新为新版「按标签（By tag）」任务界面，将 README 使用的截图迁移至 `.github/assets/`，并将 `docs/` 整体移出版本控制且加入 `.gitignore`。

## [1.0.0] - 2026-12-24

CalCode 首个开源版本（面向 macOS 14+ Apple 芯片的源码发布版）。

### 新增功能

- **日历排期与 Apple Calendar 同步**：本地优先的日程草稿与 `pendingOps` 待推送队列，经 Swift `calendar-helper` 显式同步至 macOS 系统日历；支持撤销/重做、多选批量快捷键、精确到分钟的范围选择及超 1,460 天分批拉取。
- **甘特图任务看板（扁平任务 + 标签模型）**：在同一时间轴对照计划时段、AI 活跃时长与等待人工时段；支持「按标签」（含「无标签」分组）与「按项目」视图、标签/来源/优先级/工具/状态组合筛选及「仅选」隔离、共用迷你月历，以及严格本地化的任务完成标记。
- **只读多智能体接入**：严格只读解析 **Codex**、**OpenCode**、**Claude Code**、**AGY Client**、**AGY CLI** 与 **DeepSeek Harness** 六类本地会话；支持基于 `DetachedCliRunner` 的独立进程启动与续聊（应用重启后自动重连）。
- **效能看板与 AI 复盘**：以任务交付为核心的效能指标、标签消耗分布、零模型调用的本地「复盘报告」概览栏，以及按需生成的 **AI 昨日日报 / AI 今日当前时段汇总 / AI 近 7 天周报**（支持展开「报告来源」与载入独立临时支线）。
- **仓库自动化与人工待决策收件箱**：面向 GitHub（`gh`）与 GitLab（`glab`）的 0-Token 确定性派发器（`DeterministicTriggerDispatcher`）、项目级 4 段式工作流 Hook、隔离 Git Worktree、交付核验（`TaskDeliveryVerifier`）、支持 A/B/C 决策卡的**待决策**收件箱，以及幂等外发回评队列（**Outbox**）。
- **主会话助手与语音输入**：同时支持 OpenAI 兼容 HTTP 流式接口与本机 CLI 智能体；支持独立临时支线、`04:00` 跨天热衔接、实时生效的本地 Markdown 记忆（`MEMORY.md` / `USER.md`）、截图/图片附件、排队续发，以及优先本地离线识别的 macOS 语音输入（`speech-helper`）。
- **双语与隐私安全基线**：完整简体中文 / English 界面与三语系统权限文案（`en` / `zh_CN` / `zh_TW`）；Electron 启用 `contextIsolation`、`sandbox` 与严格 CSP；本地密钥采用 `0o600` 文件 + AES-256-GCM 加密，外发文本与通知自动脱敏；提供 MIT 许可证、`TRADEMARK.md`、`THIRD_PARTY_NOTICES.md` 与 `npm run check` 一键校验门禁。

### 已知限制

- 当前仅支持 **macOS 14 或更高版本的 Apple 芯片 Mac**，推荐通过源码运行（`npm ci && npm run build:helper && npm run dev`）。
- `npm run build:mac` 产出的本地 DMG 仍使用 `com.local.calcode` 与临时签名（ad hoc），尚未完成 Apple 开发者签名与公证，暂不用于对外分发安装包。
