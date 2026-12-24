# Roadmap / 发展路线图

[English README](README.md) · [中文首页](README.zh-CN.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

This roadmap shares CalCode’s planned direction and design boundaries after the initial `v1.0.0` open-source release. Priorities may shift based on community feedback.

## Current baseline (`v1.0.0`)

CalCode is a **macOS-first, local-first** desktop workspace for scheduling coding agents on a calendar, tracking real AI activity on a Gantt chart, reviewing delivery metrics, and orchestrating GitHub/GitLab follow-ups with human-in-the-loop controls.

## Near-term priorities (`v1.x`)

### 1. Signed and notarized macOS DMG distribution
- Adopt a permanent reverse-DNS bundle identifier (replacing `com.local.calcode`) with a safe profile migration path.
- Configure Apple Developer ID signing, Hardened Runtime, required entitlements (including `com.apple.security.device.audio-input` for `speech-helper`), and Apple notarization/stapling in a protected release pipeline.
- Verify Gatekeeper, Calendar, Microphone, and Speech Recognition permission flows on clean macOS machines.
- Evaluate Homebrew Cask and opt-in auto-update (`electron-updater`) once signed releases are live.

### 2. Built-in Git diff review and inline feedback
- Add an inline worktree diff viewer inside the delivery bar and triage inbox so reviewers can inspect file changes without switching windows.
- Support line-level review annotations that feed structured follow-up instructions directly back to the linked coding agent before pushing or opening a PR/MR.

### 3. Unified per-task permission modes and embedded terminal exploration
- Expose a clear, consistent permission preset per scheduled task or chat session (for example: supervised / auto-accept edits / full access) mapped to each CLI agent’s native safety flags.
- Evaluate an optional embedded terminal pane alongside the structured chat view for hands-on debugging, test runs, and conflict resolution inside task worktrees.

### 4. Open agent protocols (ACP) and standalone CLI
- Evaluate **Agent Client Protocol (ACP)** support so additional coding agents can integrate without custom per-tool parsers and launchers.
- Explore a lightweight `calcode` CLI for inspecting schedules, triggering local verification, and scripting workflows externally.

## Longer-term / community-driven

### Cross-platform support (Windows, Linux, and Intel macOS)
- CalCode is intentionally **macOS 14+ Apple Silicon first** today because native Apple Calendar sync (`EventKit`) and on-device speech recognition (`SFSpeechRecognizer`) depend on macOS system frameworks.
- Supporting Windows, Linux, or Intel macOS requires decoupling calendar sync (such as local-only or CalDAV backends) and making native speech helpers optional per platform. We welcome architectural proposals and platform maintainers once `v1.x` macOS distribution is solid.

## Non-goals and permanent invariants

- **Read-only native session stores**: CalCode will continue reading third-party agent archives strictly read-only; completion state stays local to CalCode.
- **Local-first privacy**: No telemetry, no hosted proxy, and no token reselling. Users bring their own local CLIs and model API keys, with explicit opt-in before external requests or repository writes.
- **Human-in-the-loop accountability**: Deterministic scheduling, explicit local verification, and reviewable external replies remain core principles—CalCode will not introduce opaque background retries or silent auto-merges.

---

# 发展路线图

本路线图说明 CalCode 在 `v1.0.0` 开源之后的演进方向与边界，具体优先级会结合社区反馈动态调整。

## 当前基线（`v1.0.0`）

CalCode 当前定位为 **macOS 优先、本地优先** 的编程智能体排期与交付工作台：围绕日历时间盒、跨工具只读甘特图、效能复盘，以及 GitHub/GitLab 确定性自动化与人工待决策闭环构建。

## 近期规划（`v1.x`）

### 1. 正式签名与公证的 macOS DMG 分发
- 确定长期稳定的正式 Bundle ID（替换 `com.local.calcode`）并提供存量用户资料迁移方案。
- 配置 Apple Developer ID 签名、Hardened Runtime、必需权限声明（含 `speech-helper` 的 `com.apple.security.device.audio-input`）以及 Apple 公证（Notarization / Staple）。
- 在干净的 macOS 设备上完整验收 Gatekeeper、日历、麦克风与语音识别授权流程。
- 在签名发布跑通后，评估接入 Homebrew Cask 与可选的应用内自动更新。

### 2. 内置 Git Diff 审阅与行级批注
- 在交付状态栏与待决策收件箱中补齐内置 Worktree Diff 视图，无需切换编辑器即可快速审查改动。
- 支持行级审阅批注，并将修改意见直接回传给对应智能体会话继续修复，再推送或创建 PR/MR。

### 3. 统一的任务级权限档位与内置终端探索
- 为排期任务与会话提供统一、透明的权限模式选择（如人工审批 / 自动接受编辑 / 完全自主），映射到各 CLI 工具自身的原生安全参数。
- 评估在结构化对话旁提供可选的内置终端面板，方便在隔离 Worktree 内快速调试、跑测试或处理合并冲突。

### 4. 开放协议（ACP）与独立对外 CLI
- 评估接入 **Agent Client Protocol（ACP）** 通用协议，降低接入更多编程智能体的适配成本。
- 探索提供轻量级 `calcode` 命令行工具，便于脚本或外部工作流查询排期与触发本地核验。

## 中长期 / 社区共建方向

### 跨平台支持（Windows、Linux 与 Intel Mac）
- 由于系统日历同步（`EventKit`）与原生离线语音识别（`SFSpeechRecognizer`）强依赖 macOS 系统框架，当前版本明确以 **macOS 14+ Apple 芯片** 为主。
- 支持 Windows、Linux 或 Intel Mac 需要将日历同步解耦（例如纯本地日历或 CalDAV 后端）并将语音辅助程序设为按平台可选。在 macOS 正式分发稳定后，欢迎社区共同推进跨平台适配。

## 长期坚持的原则与非目标

- **原客户端数据严格只读**：始终只读解析第三方智能体的本地会话存储，完成状态仅记录在 CalCode 本地。
- **本地优先与隐私透明**：不内置遥测统计，不做云端代理或 Token 转售；用户直接使用自有 CLI 与模型密钥，外发模型请求与仓库写入均保持可预期、可控。
- **人工在环（HITL）与可审计性**：坚持确定性规则派发、显式交付核验与可审核的外发回评，不引入隐蔽重试或静默自动合并。
