<p align="center">
  <img src="build/icon.png" width="92" alt="CalCode">
</p>

# CalCode

**English** · [简体中文](README.zh-CN.md) · [Website](https://qingquanlv.github.io/calcode/) · [Releases](https://github.com/Qingquanlv/calcode/releases) · [Changelog](CHANGELOG.md) · [Roadmap](ROADMAP.md) · [Architecture](docs/architecture.md) · [Remote Access](android/REMOTE_ACCESS.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

**Break goals into plans, orchestrate coding agents, and drive work to completion—across macOS, Windows, and Android.**

https://github.com/user-attachments/assets/bf7fe727-40e1-4eec-a17f-98a5f17c75c4

CalCode is a local-first **multi-agent orchestration and planning workspace** that helps you turn goals into concrete plans and have coding agents drive them to completion on schedule:

- **Break goals into executable plans.** Describe an objective in **Main chat** or a goal-scoped **Tag chat**—split it into parallel batches, prerequisites, and acceptance criteria with `/breakdown`, then map it onto time-boxed **Calendar** slots and review windows with `/plan`.
- **Orchestrate multiple agents in parallel.** Coordinate Codex, Claude Code, OpenCode, AGY CLI, AGY Client, and DeepSeek Harness across isolated Git worktrees and shared tag folders, with dependency chains, managed step chaining, concurrency limits, and daily/tag budget guardrails.
- **Let agents move goals forward while you steer.** Scheduled sessions launch automatically, continue across background turns, and surface only blockers, questions, and finished deliveries in the **Inbox**—with **Insights** to sharpen tomorrow’s plan.

Run the local desktop host on **macOS** or **Windows**, and pair the **Android** companion app over your own private HTTPS tunnel to check plans, steer Main chat, and approve agent deliveries from anywhere.

> Break this week’s release goal into parallel agent tasks with clear prerequisites and acceptance criteria, schedule them on my calendar, and block 10:45–11:00 tomorrow for questions and reviews. Show me the plan before changing my calendar.

## Platforms: macOS, Windows, and Android

| Platform | Role | What works today |
| --- | --- | --- |
| **macOS** (`arm64`, macOS 14+) | Full local desktop host | Prebuilt `.dmg` installer, local SQLite calendar & Gantt board, native Apple Calendar (`EventKit`) sync, local/Apple voice input, multi-agent CLI & AGY Client Sidecar orchestration, and built-in remote access host. |
| **Windows** | Local desktop host (run from source) | Local SQLite calendar & time-boxed scheduling, Gantt tracking, Main chat, multi-agent workflows, GitHub/GitLab automation, and built-in remote access host for Android pairing. *(Apple Calendar sync and macOS speech helpers are macOS-only; native Windows installers are planned.)* |
| **Android** | Lightweight remote companion | Connects privately to your macOS or Windows desktop host over your own HTTPS reverse proxy or tunnel (Nginx, Caddy, Cloudflare Tunnel, Tailscale Serve, FRP) with 6-digit pairing codes, per-device encrypted tokens, Main chat, Gantt/Calendar views, Triage Inbox, and Insights—no cloud account or relay server required. See [Remote Access Guide](android/REMOTE_ACCESS.md). |

## Install and get started

### macOS (`arm64` DMG)

Requires an **Apple Silicon Mac running macOS 14 or later**.

1. Download the latest `arm64` `.dmg` from [**GitHub Releases**](https://github.com/Qingquanlv/calcode/releases) and drag **CalCode.app** into `/Applications`.
2. Preview builds use ad hoc signing and are not Apple-notarized yet. Clear the macOS quarantine attribute once in Terminal before first launch:

```sh
xattr -cr /Applications/CalCode.app
```

3. Open **CalCode** from `/Applications`.

### Run from source (macOS & Windows)

Install Node.js 24+ with npm. On macOS, also install Xcode Command Line Tools (`xcode-select --install` if `swiftc --version` fails) to compile the EventKit calendar and speech helpers. The first install may download Electron.

Development and packaged builds **share a local profile**. Quit the other instance and check any existing automation schedules before starting.

```sh
git clone https://github.com/Qingquanlv/calcode.git
cd calcode
npm ci
# On macOS, build the native EventKit calendar and speech helpers first:
npm run build:helper
npm run dev
```

On Windows, skip `npm run build:helper` and run `npm run dev` directly—local planning, scheduling, Gantt tracking, Main chat, and remote access work with the local SQLite store without macOS system helpers.

### Android companion app

1. On your macOS or Windows host, open **Settings → Remote Access**, enable the local service (`127.0.0.1:18420`), expose it through your own HTTPS proxy or tunnel, and generate a 6-digit pairing code.
2. Build the Android WebView bundle and APK from `android/` (requires JDK 17 and Gradle / Android SDK), or grab the CI Debug APK artifact:

```sh
npm run build:android:web
cd android && ./gradlew assembleDebug
```

3. Enter your HTTPS address and 6-digit pairing code (or paste a `calcode://pair` link) on your phone, then approve the device on desktop. Full proxy/tunnel examples are in [android/REMOTE_ACCESS.md](android/REMOTE_ACCESS.md).

## Turn your first goal into a schedule

CalCode looks for agents on your machine. In the [first-launch dialog](.github/assets/link-en.png), choose which agents’ sessions CalCode may read and click **Link selected**, or choose **Maybe later**. Scanning makes no model request. Linking sends no messages and starts no tasks. If no agents are detected, choose **Look around** or **Use an API key** to set up chat.

1. **Draft a plan.** With a model available and the Main chat input empty, click **Try an example**. Check the date and time, then send the draft yourself. The unchanged example can only add one local event, “Review plans for the week.” It starts on the next hour or half hour and lasts 30 minutes. It cannot launch an agent or sync to Apple Calendar. Edited examples are handled as regular messages.
2. **Check the schedule.** When you see “Added to your calendar,” choose **View Gantt**. A dashed bar shows the planned time for that event. Once a linked session starts, the row shows actual activity and time spent waiting for you.
3. **Check progress.** Choose **View execution dashboard** to open **Insights**. If you’ve only scheduled work, there may be no activity or usage to report yet.
4. **Connect a project when ready.** Choose **Next**, then **Set up** to open **Automation**. Choose **Got it** to finish the tour without configuring anything.

Without a model, create an event manually in Calendar or choose **Skip to Gantt**. Press ⌘, (or Ctrl+,) to open Settings, where you can change the language, configure agents, set up Android remote access, or **Replay the tour**.

## Orchestrate agents to break down and complete goals

Go to **Automation → New project → Choose folder**, select a local code folder and save. Every project includes a **Manual tasks** workflow. Group related work under a goal-bearing **Tag** (with goal, acceptance criteria, constraints, and optional budget cap) so Main chat and your coding agents can break the plan down, execute in parallel, and push the goal all the way to delivery.

| Goal | How to do it |
| --- | --- |
| Break a goal into a plan | In Main chat or a Tag chat, use `/breakdown` to produce a reviewable multi-step plan with parallel batches, prerequisites, and definitions of done, then use `/plan` to schedule it onto your calendar around dedicated review windows. |
| Orchestrate agent handoffs | Set prerequisites between tasks and configure managed tag chaining so low-risk intermediate steps advance automatically to unlock downstream agents, while key gates and final goal acceptance always stay with you. |
| Launch agents manually or on schedule | Create a calendar task, choose the project and agent, and click **Start now**—or enable **Start an agent session at the scheduled time** so CalCode starts agents automatically within concurrency and budget limits. |
| Accelerate dependent steps | Every prerequisite must complete before downstream agents start. Enable **Allow early start** so a queued step starts early as soon as its prerequisites finish and a slot opens up. |
| Keep parallel agents aligned | Give each agent its own isolated Git worktree so parallel edits never collide, while sharing specs and handoff notes through the **Tag shared folder**. |
| Steer blockers and accept deliveries | Open the **Inbox** (on desktop or Android) to answer agent questions, inspect errors, and approve finished work or PRs in priority order. Marking work complete in CalCode leaves the original client’s archive unchanged. |

Open a temporary side thread to investigate a separate issue without cluttering Main chat. To attach an existing session to a scheduled task, open **Gantt**, click **Refresh**, then **Link**.

![Work across projects grouped by tag, with session activity and Main chat on the right (sample data)](.github/assets/workspace-en.png)

### Bring in work from GitHub or GitLab

Sign in with `gh auth login` or `glab auth login --hostname gitlab.com`. For self-hosted GitLab, use the same host in the CLI and CalCode. Open the project, choose **New workflow**, then select the repository, event types, labels and permitted authors. Workflows can watch issues, pull or merge requests, comments and inline reviews, and CI failures on the default branch.

Check two independent settings before saving. A preset may have selected some options for you.

- **Auto-create calendar events** enables background polling and scheduling for that source. Turning it off stops polling.
- **Start an agent session at the scheduled time** controls execution. To collect tickets and decide when to start each one yourself, enable only the first option.

Check the prompt, verification command, post-run action and external reply policy. For a first run, you can keep changes local and disable external replies. Automatic pushes and PR/MR creation require isolated Git worktrees. If a launch is interrupted, check the original client before retrying.

## Review today to sharpen tomorrow’s plan

In **Insights**, filter by date range, tag and agent to inspect deliveries, concurrency, waiting time and estimated cost. The **Tasks completed** and **Blocked / review** counts in the **Execution report** bar use those filters and are calculated locally. Opening **View review** or browsing history makes no model request.

**Start with local data.** If there are tasks in the selected period, choose **Send recommendations to main chat** to draft a message with open items and blockers. If you have an AI review, the draft includes its recommendations. Read it and send it yourself. It asks for a calendar preview before changes and separate confirmation before saving lasting rules to memory.

**Investigate a bottleneck.** Choose a period and click **Generate AI review** or **Regenerate**. These reports use fixed windows in local time, independent of dashboard filters. Session evidence comes from linked tasks across enabled agents. The diagnosis also distinguishes scheduled work that hasn’t started, unmet prerequisites and results waiting for approval.

| Report | Time covered |
| --- | --- |
| AI yesterday report | The entire previous day |
| AI today so far | Local midnight to generation time |
| AI 7-day | The six preceding calendar days plus today so far |

The review identifies the main bottleneck, groups waiting and rework by cause, and proposes two or three experiments with measurable targets. For example, if agents spent 15 minutes waiting for clarification, agree on acceptance criteria before starting work. In the next review, see whether that wait fell to five minutes or less.

![Review with sample data showing causes of delays, improvement targets and the handoff to Main chat](.github/assets/review-en.png)

Reports are saved locally by period and date. Expand **Report sources** when session evidence is available. The next report of the same type can check how the previous experiments went. You can also use `/review` in Main chat to query the same underlying metrics.

<details>
<summary>Calendar navigation, task filters and metric definitions</summary>

- Click the month in Calendar or the date above the Gantt chart to [choose a date range](.github/assets/calendar-range-en.png). Both dates are included by default. Choose **Set exact times** for minute precision. Drag or Shift-click dates in the sidebar to apply a range immediately. In the popover, choose **Apply**.
- Open **Gantt** after changing dates in Calendar to see the same period. Changing the Gantt range leaves Calendar unchanged. Calendar dots reflect event searches. Task dots count all local plans. Selecting a plan keeps your filters.
- Group tasks **By tag** or **By project**. With the list hidden, click [group names on the timeline](.github/assets/gantt-folded-after.png) to expand or collapse them. Combine tag, source, priority, tool and status filters. Choose **Only** to isolate an option.
- Insights covers today, this week, this month, the last 3, 7, 14 or 30 days, or a custom 1–31 day period ending today or earlier. Deliveries are counted by completion date, so the total may differ from the number currently complete. Reviews exclude cancelled tasks, but token usage includes tokens they consumed. Missing usage may be estimated from conversations. Check your provider’s bill for actual costs.

</details>

## Agents, data and permissions

CalCode reads linked tools’ local session records without modifying them. Install and sign in to the tools you use. If a command is missing, set its absolute path in **Settings → Task agents**.

| Browse local sessions from | Start or continue a conversation with |
| --- | --- |
| Codex | `codex` |
| OpenCode | `opencode` |
| Claude Code | `claude` |
| AGY CLI | `agy` |
| DeepSeek Harness | `dsh` |
| AGY Client | Official Sidecar bridge for CalCode-scheduled tasks; view other sessions and continue in the desktop client. |

- **Calendar sync.** Local planning works on both macOS and Windows using SQLite without Calendar permission. On macOS, **Pull from Mac** and **Sync to Mac** use EventKit to read and write Apple Calendar. Pushing changes to a shared calendar can affect other people. For ranges over 1,460 days, Calendar shows local events first and lets you pull updates in batches.
- **Model requests.** Main chat and AI reviews support OpenAI-compatible providers and local CLIs. Testing a connection, sending messages, generating reports and opening some Inbox cards for automatic analysis may incur charges. Task details, session summaries or excerpts, errors and relevant memory may reach the configured model. A local CLI follows its own provider settings.
- **Voice input.** On macOS, clicking the microphone in Main chat prefers on-device recognition when supported and may otherwise use Apple speech services. On Android, voice input uses Android’s native `SpeechRecognizer`.
- **Private remote access.** Disabled by default and bound to `127.0.0.1:18420` when turned on. Public endpoints require HTTPS, device tokens are stored encrypted, and remote actions are constrained by an explicit business API allowlist.

## Development

```sh
npm run check              # Types, tests, production builds, notices and public file scan
npm run build:mac          # Local macOS arm64 app and DMG under dist/
npm run build:android:web  # Stage downleveled renderer assets for Android WebView
```

The macOS build uses ad hoc signing and is not yet notarized for public binary distribution. [Architecture](docs/architecture.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Community guidelines](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE) © 2026 CalCode contributors. See [third-party notices](THIRD_PARTY_NOTICES.md) and [trademark policy](TRADEMARK.md) for bundled software and provider marks.
