# Contributing to CalCode / 参与贡献

[Setup](README.md#try-it-from-source) · [中文安装说明](README.zh-CN.md#从源码运行) · [Architecture](docs/architecture.md) · [Security](SECURITY.md) · [Community guidelines](CODE_OF_CONDUCT.md)

## Your first change

1. Check existing issues and branches for the same change. For a bug, include the affected view, OS, tool versions and minimal steps using synthetic data. For a large proposal, describe the workflow and who benefits.
2. Fork the project, create a branch from `main` and run `npm ci`. Build the Swift helper once with `npm run build:helper` before starting Electron. For renderer work use `npm run dev`. Development can access the same calendars, credentials and automation as the installed app. Use a separate test account for integration work.
3. Start with a focused failing test when fixing a bug. For example, `npm test -- tests/calendar-sync.test.ts` runs only the calendar sync tests. Use temporary repositories and in-memory SQLite. Stub remote providers, CLI calls and notifications.
4. Run `npm run check`. For native changes also rebuild the helper. For packaging changes run `npm run build:mac`. Include the commands you ran and any skipped checks in the PR.
5. Keep the diff focused, and **write all pull request titles and descriptions in English**. Explain the user impact, include before/after screenshots for UI changes, and mention data migrations or external side effects. Check both UI languages at a small window size. Include documentation changes in both READMEs where applicable.

Please do not submit private session IDs, credentials, real user paths, calendar exports, chat transcripts or generated bundles. If reporting a vulnerability, use [private reporting](SECURITY.md). Contributions should be yours to share under the [project license](LICENSE). Document the origin and terms of third-party assets.

## 首次贡献

1. 先查阅已有 Issue 和分支。报告问题时，使用模拟数据，提供页面、系统、工具版本和最小复现步骤。较大改动请先描述具体场景和受益用户。
2. Fork 后从 `main` 新建分支，执行 `npm ci`。首次运行 Electron 前，用 `npm run build:helper` 编译日历辅助程序，再执行 `npm run dev`。开发版可访问已安装版本的日历、凭据和自动化配置，集成测试建议使用独立测试账户。
3. 修复问题时先补回归测试。可执行 `npm test -- tests/calendar-sync.test.ts` 单独验证日历同步。请使用临时仓库、内存 SQLite 和模拟的外部服务、CLI 与通知。
4. 提交前执行 `npm run check`。修改原生代码后重新编译辅助程序，调整打包配置后运行 `npm run build:mac`。在 PR 中列出已验证和未验证的项目。
5. 保持单个 PR 聚焦，**PR 的标题与正文请统一使用英文编写**。说明对用户的实际影响，界面变更请附前后截图，并检查中英文和窄窗口。涉及数据迁移或外部写入请明确说明，必要时同步更新双语 README。

请勿提交真实会话 ID、凭据、个人路径、日历导出、聊天原文和构建产物。安全问题请[私下反馈](SECURITY.md)。请确保你有权按本项目的[许可证](LICENSE)提交贡献，第三方素材应注明来源和适用条款。
