<p align="center">
  <img src="build/icon.png" width="92" alt="CalCode">
</p>

# CalCode

**English** · [简体中文](README.zh-CN.md) · [Changelog](CHANGELOG.md) · [Roadmap](ROADMAP.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

CalCode is a macOS desktop app for scheduling coding agents and following their work. Plan a task on a calendar, link the exact session, and compare the scheduled time with the agent’s actual activity on a Gantt chart.

![Planned work grouped by tag, session progress on the Gantt chart, and the right-hand Main Chat using sample data](.github/assets/workspace-tasks-after.png)

## Try it from source

Use an **Apple Silicon Mac running macOS 14 or later**, Node.js 24 with npm, and Xcode Command Line Tools. Run `xcode-select --install` if `swiftc --version` fails. The first run may download Electron.

```sh
git clone https://github.com/Qingquanlv/calcode.git
cd calcode
npm ci
npm run build:helper
npm run dev
```

Development and packaged builds use the **same local profile**. Quit any other instance first. If you have configured automation before, check your schedules before starting a development build. For a separate test profile, use another macOS account.

1. Open **Settings** with ⌘, and choose System, English, or 简体中文. Changes apply immediately. System uses Simplified Chinese for Chinese locales and English otherwise.
2. Open **Calendar**. You can skip the initial Apple Calendar import. Create a test event with a title and a project. Leave automatic session creation off for a first run. Local drafts appear on the board before you push changes to Calendar.
3. In **Tasks**, refresh and link a session. Inspect the planned block, activity, and replies. Completing a row marks it completed locally in CalCode without modifying native client archives.
4. Use **Insights** for activity and waiting time. To try **Automation**, connect a repository in observe mode first. Review incoming events before enabling dispatch or worktree creation.

In **Tasks**, **By tag** groups tasks that share a lightweight tag and collects untagged tasks under **Untagged**. **By project** lets you collapse entire projects. When you hide the task list, use the [group names on the timeline](.github/assets/gantt-folded-after.png) to expand or collapse each group. Click the month in Calendar or the date above the Gantt chart to select a [time range](.github/assets/calendar-range-en.png). Both dates are included. Choose **Set exact times** to specify minutes. The arrows move by the selected span and **Today** returns to the current day.

After choosing a range or paging in **Calendar**, open **Tasks** in the sidebar to see that same period on the Gantt chart. Changing the chart’s dates leaves Calendar unchanged. Simply switching tabs keeps your latest Gantt selection. Clicking a task time within the range scrolls to it without shifting the dates. If the chart is empty, you can open that same range in Calendar.

**Calendar** and **Tasks** share a mini calendar. In the sidebar, clicking a date opens that full day view, sets the range start, and previews up to three items below; dragging or Shift-clicking another date applies the range right away. In smaller windows, with the sidebar collapsed, or in Calendar’s Month view, click the date heading to open the mini calendar: clicking a date previews it and sets the range start (choose **View day** to open that day), and dragging or Shift-clicking updates the draft until you click **Apply**. Any exact start and end times you set are kept across sidebar re-anchoring + Shift-click, Shift-extending from the current start, and the top mini calendar. Browsing months leaves the current range unchanged.

In Calendar, dots reflect your event search. In Tasks, dots and previews count local task plans across all tools and statuses. Click a plan to highlight its matching Gantt rows, switching to that day if it falls outside the current range. This keeps your filters and leaves sessions closed.

In **Tasks**, combine the **Tag**, **Source**, **Priority**, **Tool**, and inline **Status** filters. Each count reflects the other filters. Hover over or focus an option and choose **Only** to isolate it. **Tasks** has no built-in review or export entry; reviews live in **Insights**. **Insights** supports **Today**, **This week**, **This month**, **Last 3 / 7 / 14 / 30 days**, or custom ranges of up to 31 days ending today or earlier, plus tag and agent filters. In **Automation**, combine the last 24 hours with repository and status filters.

In **Insights**, the top **Review report** bar shows a local summary (**Tasks / subtasks**, **Planned / AI active**, **Blocked / review**, and **Tokens / cost**) scoped to the Insights page’s selected period, task, and agent filters, including unlinked subtasks. It is computed locally with no model key or API request. Click **View review** to expand the AI review tabs (**AI yesterday report** for the full previous local day, **AI today so far** from local midnight to now, and **AI 7-day** for today and the six preceding local days). AI reviews ignore board and Insights filters and include all linked tasks across enabled agents that have scheduled work or AI activity in that window. Opening the panel or switching tabs makes no model request; a single request sending linked task metadata plus cached summaries or conversation excerpts to your configured model runs only when you click **Generate AI review** (or **Regenerate**). Neither the local overview nor the AI review provides one-click Markdown export or copy; after generating an AI report (or immediately from the local snapshot), you can inspect **Report sources**, select and copy the rendered text manually, or click **Send recommendations to main chat** to drop only the distilled recommendations straight into the main Assistant thread for upcoming calendar scheduling (drafts are not sent until you submit them).

For ranges longer than 1,460 days, Calendar shows local events first. Choose **Pull from Mac** to fetch the entire range in batches. If a batch fails, the existing cache stays intact.

## Integrations

| Tool | Browse sessions | Start and reply via CLI | Completion |
| --- | --- | --- | --- |
| Codex | Yes | `codex` | Local completion |
| OpenCode | Yes | `opencode` | Local completion |
| Claude Code | Yes | `claude` | Local completion |
| AGY Client | Yes | Desktop only | Local completion |
| AGY CLI | Yes | `agy` | Local completion |
| DeepSeek Harness | Yes | `dsh` | Local completion |

Install and sign in to the tools you use. Set an absolute CLI path in Settings if the app cannot find a command. Session support depends on the client’s local data format. CalCode reads local agent sessions strictly read-only and never modifies native client archives.

- **Apple Calendar** uses a Swift EventKit helper. Allow Calendar access when you want to import or push changes. Pushing to a shared calendar can affect other people.
- **Assistant & Inbox** support both OpenAI-compatible model providers and local CLI agents (`codex`, `claude`, `opencode`, `agy`, `dsh`) with live streaming replies, isolated side threads for deep diagnosis without polluting main chat context, `04:00` cross-day warm context handover, live Markdown memory (`MEMORY.md` / `USER.md`), and an **Inbox** triage queue for blocked or review-ready subtasks. Summaries, reviews and automated assessments may send selected session or repository content to the configured model and incur charges; local scheduling and the task board need no model key.
- **Voice input** uses a macOS Swift Speech helper (`speech-helper`) when you click the microphone button in Assistant. It prefers on-device recognition when supported and falls back to Apple speech services otherwise.
- **Repository automation** uses authenticated `gh` or `glab`. Run `gh auth login` or `glab auth login --hostname gitlab.com` in Terminal. For self-hosted GitLab, use the same host in CalCode and the CLI. Incoming issues, comments, reviews and CI failures flow through `DeterministicTriggerDispatcher` into flat scheduled tasks (`calendar_event_automation`) and lightweight grouping tags (`tags`); scheduled agents can run in isolated worktrees, verify delivery, open PRs/MRs, self-heal failing CI (bounded), and queue external replies via the Outbox according to each repository's trust and reply mode. After an interrupted launch, check the original client before retrying.

## Development

```sh
npm run check       # TypeScript, tests, production bundles and notices
npm run build:mac   # Local arm64 app and DMG under dist/
```

The macOS build uses ad hoc signing and is not notarized for public binary distribution yet. [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Community guidelines](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE) © 2026 CalCode contributors. See [third-party notices](THIRD_PARTY_NOTICES.md) and [trademark policy](TRADEMARK.md) for bundled software and provider marks.
