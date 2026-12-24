# Repository Guidelines for Coding Agents

These conventions apply to contributors and automated coding agents working in this repository.

## Build & Verification Gate

Run the full check suite before finishing work or opening a pull request:

```sh
npm run check
```

`npm run check` executes TypeScript checks (`tsconfig.node.json` and `tsconfig.web.json`), Vitest (`npm test`), production bundles (`npm run build`), third-party license collection (`npm run notices`), and the public snapshot scanner (`npm run check:public`).

- If you change `native/calendar-helper` or `native/speech-helper`, rebuild both native binaries via `npm run build:helper`.
- Never commit private home paths, real session IDs, tokens, or `.sqlite` / `.log` files. `scripts/check-public-files.mjs` scans all staged files and fails if sensitive patterns appear.

## Pull Request & Commit Conventions

- **Write all Pull Request titles, descriptions, and commit messages in English.**
- Follow [`.github/pull_request_template.md`](.github/pull_request_template.md) (`Motivation`, `Changes`, `Verification`).
- Keep diffs focused, add deterministic unit/integration tests under `tests/` (using `:memory:` or temporary SQLite databases and mocked network/CLI boundaries), and link resolved issues with `Closes #<number>` when applicable.

## Architecture & Localization Invariants

- **IPC boundary**: Renderer talks to main strictly through `window.api` (`src/shared/types.ts` -> `src/shared/ipc.ts` -> `src/preload/index.ts` -> `src/main/ipc.ts`). Keep filesystem, SQLite (`src/main/db/app-cache.ts`), Keychain/encryption, and child CLI processes in the main process.
- **Read-only session adapters**: Native session readers under `src/main/adapters/` (`codex`, `claude`, `opencode`, `antigravity`, `dsh`) must remain strictly read-only. Task completion state is tracked locally in CalCode.
- **Calendar & task mutations**: Local calendar edits enter `pendingOps` before explicit EventKit sync (`src/main/services/calendar-sync.ts`). Flat scheduled tasks (`calendar_event_automation`, which own task-level `priority`, source metadata, and runtime state) and lightweight grouping tags (`tags`) are coordinated via `WorkTaskService`, `DeterministicTriggerDispatcher`, and `TaskDeliveryVerifier`.
- **i18n**: Use full Simplified Chinese strings as keys in `t('...')` and add matching English entries once under `src/shared/locales/en/{common,planning,work,assistant,sessions}.ts` with identical `{0}` interpolation slots (`tests/i18n.test.ts`).
