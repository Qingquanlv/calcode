<p align="center">
  <img src="build/icon.png" width="92" alt="CalCode">
</p>

# CalCode

**English** · [简体中文](README.zh-CN.md) · [Releases](https://github.com/Qingquanlv/calcode/releases) · [Changelog](CHANGELOG.md) · [Roadmap](ROADMAP.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

**Move more projects forward in the same workday.**

https://github.com/user-attachments/assets/36aeac77-fd25-4c17-b67f-a7ecf4159f71

CalCode is a macOS app for coordinating coding agents across projects. Schedule work in **Main chat** on the right and check the calendar on the left. Reserve time to focus, then open the **Inbox** to answer questions and review results in one sitting. **Insights** shows where agents spent time waiting and what to change tomorrow.

> Block 10:00–10:45 tomorrow for coding and 10:45–11:00 for questions and reviews. Check for conflicts and show me the plan before changing my calendar.

## Install on macOS

Requires an **Apple Silicon Mac running macOS 14 or later**.

1. Download the latest `arm64` `.dmg` from [**GitHub Releases**](https://github.com/Qingquanlv/calcode/releases) and drag **CalCode.app** into `/Applications`.
2. Preview builds use ad hoc signing and are not Apple-notarized yet. Clear the macOS quarantine attribute once in Terminal before first launch:

```sh
xattr -cr /Applications/CalCode.app
```

3. Open **CalCode** from `/Applications`.

### Run from source

Install Node.js 24 with npm and Xcode Command Line Tools. Run `xcode-select --install` if `swiftc --version` fails. The first install may download Electron.

Development and packaged builds **share a local profile**. Quit the other instance and check any existing automation schedules before starting. Use a separate macOS account if you need an isolated test profile.

```sh
git clone https://github.com/Qingquanlv/calcode.git
cd calcode
npm ci
npm run build:helper
npm run dev
```

## Schedule your first event

CalCode looks for agents on your Mac. In the [first-launch dialog](.github/assets/link-en.png), choose which agents’ sessions CalCode may read and click **Link selected**, or choose **Maybe later**. Scanning makes no model request. Linking sends no messages and starts no tasks. If no agents are detected, choose **Look around** or **Use an API key** to set up chat.

1. **Draft a plan.** With a model available and the Main chat input empty, click **Try an example**. Check the date and time, then send the draft yourself. The unchanged example can only add one local event, “Review plans for the week.” It starts on the next hour or half hour and lasts 30 minutes. It cannot launch an agent or sync to Apple Calendar. Edited examples are handled as regular messages.
2. **Check the schedule.** When you see “Added to your calendar,” choose **View Gantt**. The same event appears in **Tasks** as a dashed bar. Once a linked session starts, the row shows actual activity and time spent waiting for you.
3. **Check progress.** Choose **View execution dashboard** to open **Insights**. If you’ve only scheduled work, there may be no activity or usage to report yet.
4. **Connect a project when ready.** Choose **Next**, then **Set up** to open **Automation**. Choose **Got it** to finish the tour without configuring anything.

Without a model, create an event manually in Calendar or choose **Skip to Gantt**. Press ⌘, to open Settings, where you can change the language, configure agents, or **Replay the tour**.

## Run projects in parallel

Go to **Automation → New project → Choose folder**, select a local code folder and save. Every project includes a **Manual tasks** workflow. Try it with a small task first.

| Goal | How to do it |
| --- | --- |
| Start work yourself | Create an event in **Calendar**, select the project and agent, check the working directory and choose **Start now**. |
| Start at a set time | On a timed event, select an agent and enable **Start a session when the event begins**. Put the scope and acceptance criteria in the notes and keep CalCode running. |
| Run tests after development | Add development as a prerequisite for testing. Every prerequisite must be marked complete. Work awaiting review still needs approval. **Allow early start** lets a scheduled session start early when prerequisites are complete and a slot is free. |
| Share plans across agents | Group related tasks with a tag. Put designs or handoff notes in the **Tag shared folder** while agents work in separate Git worktrees. |
| Answer questions and review work | Open the **Inbox** to see questions, errors and work awaiting review in priority order. Marking work complete in CalCode leaves the original client’s archive unchanged. |

In Main chat, use `/breakdown` to find steps that can run in parallel and `/plan` to fit them around your commitments. Open a temporary side thread to investigate a separate issue. To attach an existing session to a scheduled task, open **Tasks**, click **Refresh**, then **Link**.

![Work across projects grouped by tag, with session activity and Main chat on the right (sample data)](.github/assets/workspace-tasks-after.png)

### Bring in work from GitHub or GitLab

Sign in with `gh auth login` or `glab auth login --hostname gitlab.com`. For self-hosted GitLab, use the same host in the CLI and CalCode. Open the project, choose **New workflow**, then select the repository, event types, labels and permitted authors. Workflows can watch issues, pull or merge requests, comments and inline reviews, and CI failures on the default branch.

Check two independent settings before saving. A preset may have selected some options for you.

- **Auto-create calendar events** enables background polling and scheduling for that source. Turning it off stops polling.
- **Start an agent session at the scheduled time** controls execution. To collect tickets and decide when to start each one yourself, enable only the first option.

Check the prompt, verification command, post-run action and external reply policy. For a first run, you can keep changes local and disable external replies. Automatic pushes and PR/MR creation require isolated Git worktrees. If a launch is interrupted, check the original client before retrying.

## Use today’s review to plan tomorrow

In **Insights**, filter by date range, tag and agent to inspect deliveries, concurrency, waiting time and estimated cost. The **Tasks completed** and **Blocked / review** counts in the **Review report** bar use those filters and are calculated locally. Opening **View review** or browsing history makes no model request.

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
- Open Tasks after changing dates in Calendar to see the same period. Changing the Gantt range leaves Calendar unchanged. Calendar dots reflect event searches. Task dots count all local plans. Selecting a plan keeps your filters.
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
| AGY Client | View sessions only. Continue in the desktop client. |

- **Apple Calendar.** Local planning requires no Calendar permission. **Pull from Mac** and **Sync to Mac** use EventKit to read and write calendar data. Pushing changes to a shared calendar can affect other people. For ranges over 1,460 days, Calendar shows local events first and lets you pull updates in batches.
- **Model requests.** Main chat and AI reviews support OpenAI-compatible providers and local CLIs. Testing a connection, sending messages, generating reports and opening some Inbox cards for automatic analysis may incur charges. Task details, session summaries or excerpts, errors and relevant memory may reach the configured model. A local CLI follows its own provider settings.
- **Voice input.** When you click the microphone in Main chat, CalCode prefers on-device recognition when supported and may otherwise use Apple speech services.

## Development

```sh
npm run check       # Types, tests, production builds, notices and public file scan
npm run build:mac   # Local arm64 app and DMG under dist/
```

The macOS build uses ad hoc signing and is not yet notarized for public binary distribution. [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Community guidelines](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE) © 2026 CalCode contributors. See [third-party notices](THIRD_PARTY_NOTICES.md) and [trademark policy](TRADEMARK.md) for bundled software and provider marks.
