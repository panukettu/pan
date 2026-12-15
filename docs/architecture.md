# Architecture

```
desk ─┐
 TUI ─┤                                                             ┌─ claude -p --input/output-format stream-json  (one process per session)
 CLI ─┼─ WS /ws · POST /rpc/<method> · POST /mcp ─ host (Pan core) ─┼─ codex app-server  (JSON-RPC, one process, many threads)
 MCP ─┘               127.0.0.1:7433                      │         └─ agy acp           (Agent Client Protocol, one process)
 (agents)                                                 └─ ~/.pan/pan.db (profiles, groups, parent links, names, archived, last seen)
```

- `src/types.ts`: every shared type. `PanApi` is the full UI surface. `PanClient` adds `subscribe`, `close`, and optional `disconnect` and `reconnect`.
- `src/core/`: the service (`Pan`), live-session state (`LiveSession`), shell execution, streaming and cancellation (`shell.ts`), orchestrator policy and wait (`orchestrate.ts`), worker settlement notifications (`notify.ts`), usage board, prompts for handoff/consult/orchestrate/curate/enhance, image generation, and store. Imports nothing from `server/`, `mcp/`, `cli/`, or `tui/` (lint-enforced).
- `src/providers/<name>/`: one `Driver` per provider: list native sessions, read native history, open/resume a live session (`Handle`: send, interrupt, answer, close), read usage, build native resume command, and delete a saved session (`null` for agy, which can't).
- `src/shared/`: pure helpers shared across layers: formatting plus the glyph, color, and usage-level tables used by both terminal UIs (`format.ts`), markdown parsing and layout into styled segments (`markdown.ts`), ANSI rendering with 24-bit or xterm-256 colors and OSC-8 links (`ansi.ts`), session list filter parsing and matching (`filter.ts`), provider image types (`images.ts`), transcript text, Git status parsing, connection errors, RPC method list, and `wire`.
- `src/server/`: WebSocket + HTTP transport over a `Pan`: bearer token, loopback `Host`/`Origin` checks, a numbered event stream per core (4096-event replay buffer, per-start epoch), per-socket event filters, and heartbeats.
- `src/client/`: the typed remote client (`connect`), exported as `pan/client`; the only way UIs reach the core. Browser-safe: an `EndpointResolver` supplies the URL and token before every dial, `verify` gates each socket, and `PermanentConnectError`, `NotSentError` and `DeliveryUnknownError` (`src/shared/errors.ts`) tell stop-retrying, never-sent and sent-without-reply apart.
- `src/native/` contains the Bun SSH connector shared by the CLI and desktop and the local config writer. Neither runs in the browser. The connector uses the same `PanClient` contract as a local connection.
- `desktop/` is the optional Electrobun 2 client. It has its own dependencies and SDK so CLI builds run without Hutch.
  - `main.ts` reads the local port and token from `daemon.json` on each dial or connects through `PAN_DESKTOP_HOST`. Credentials stay in the Bun process. The host resolves folders, reads Git status and runs shell commands. Local file selection, attachments, clipboard writes, alerts, opening the editor or CLI and shortcut files are native desktop operations.
  - The WebKit view uses typed RPC for actions and Pan events. `desk.ts` tracks sessions, marks, pending requests, navigation and the selected transcript. Reconnection reloads host settings, profiles, the session list, pending requests, groups and selection. The app keeps unsent drafts and prompt history in memory. Appearance, categories and filters use WebKit storage. Categories and filters are scoped to a host. Only local worktree settings write to Pan’s config.
  - The command palette, native menus and shortcuts use the same command IDs. `$PAN_HOME/desktop/keybindings.json` overrides the bundled defaults. The browser tests connect to a temporary host with fake providers.
- `src/mcp/`: Streamable HTTP MCP handler mounted at `/mcp` on `pan serve`, allowing agents to ask or hand off to each other without per-session subprocesses.
- `src/cli/`: composition root and `pan` commands:
  - Daemon startup (`ensureHost`): reads `<home>/daemon.json` (port + token, re-read before every redial) and checks `client.version()` on every connection; serializes launchers with a SQLite lock also held by shutdown until sessions release; fails immediately if the daemon dies while booting. One-shot commands run the core in-process when no host is running.
  - Watches and exit codes: `new` exits 1 if any profile failed; a bounded `-w` watch exits 1 if a reconnect lost events or the host stays unreachable for 30 s. Both `-w` and `show -f` exit 1 on a permanent disconnect. Watches stream reply text (not reasoning); multi-session watches print whole lines prefixed `profile · <id prefix> │`. `show -f` subscribes before fetching the transcript.
  - Output and validation: human-readable output (`output.ts`: tables sized in terminal cells, transcripts) is stripped of raw terminal escapes and ANSI-styled (`src/shared/ansi.ts`) on a terminal; `--json` prints API data for scripts. Unknown options and missing IDs or prompts exit 1 with the command's usage line before any host starts.
- `src/tui/`: OpenTUI terminal UI over a `PanClient`:
  - `state.ts`: pure state and event reducer. `composerCwd` (the selected session's folder, else `cwd`) is where the composer's `folder@branch`, `/editor` and `!command` point; `git` holds the branch of `cwd`, `sessionGit` that of `composerCwd` when it differs. `shell` holds the last `!command`: live `shell` events append to its output (capped at 256 KiB) until the `shell` RPC's result settles it.
  - `theme.ts`: color palette, model pill, and meters.
  - `view.ts`: styled list, transcript, and usage text.
  - `timeline.ts` renders a compact view of the selected session's loaded items. It folds long runs of calls, tracks the selected step by item ID during live updates, and pages through one expanded step. The transcript keeps its own scroll position. Switching sessions with the keyboard starts a fresh timeline at the new session's latest step.
  - `search.ts` searches the rendered transcript or the TUI's in-memory input history. The search field has its own focus and leaves the composer draft in place. Transcript search reuses matches in an unchanged prefix and pauses automatic scrolling while a match is selected. `/copy` reads the original assistant text from the selected timeline.
  - `bars.ts`: prompt bar (enhanced-prompt review, the selected session's prompt, the `!command` panel, `/ask` answers) and terminal title.
  - `lines.ts` renders the list's top border (title, and `folder@branch` of `state.cwd`) and the info line in the composer’s top border, and selects status line key hints by focus and list view. Its segment groups (target, state, `folder@branch` of `composerCwd`, alerts, hints) and its border and plain line renderers serve `frame.ts` too.
  - `frame.ts`: the non-classic `composerStyle` layouts. Each `FrameSpec` says where the mascot sits (beside or docked inside the frame) and what the header, top border, rows under the draft, bottom border and status line show. `footGeometry` gives the footer's cells and its `FootShape`.
  - `slash.ts`: slash command table and completion.
  - `settings.ts`: the `/settings` panel: its rows (the TUI's own, then the host's), value stepping and text. A style or side change rebuilds the composer area in place (`relayout`, the mascot re-docked), a `listRefreshMs` one restarts the list poll; host rows go to the host's `settings` (the core swaps them into its live `config`, nested ones beside their siblings) and update the TUI's `permissions` / `panchestrator`. The panchestrator's model and effort rows cycle the host's `catalog()` for the chosen profile. On a remote host only the TUI's rows change; the host's `settings()` values show read-only.
  - `attach.ts`: clipboard images (`osascript`) and dropped paths.
  - `md.ts`: markdown layout as rows.
  - `commands.ts`: composer commands and help.
  - `layout.ts` computes column widths and pane heights. A `FootShape` describes the footer's rows: those around the draft, the rows the draft's area keeps, and the mascot's floor (beside it, or docked in the frame), so a draft grows into rows the mascot already holds.
  - `mascot-art.ts` defines three animated truecolor variants for each of eight moods.
  - `mascot.ts` mounts a standalone listener that inserts its widget before the composer, or inside the frame in a docked style. `mountMascot` returns the function that sizes the left slot. The listener caches `StyledText` frames, drives animation, and derives the mood and its next deadline together.
  - `rex.ts`: program status (OSC 7501) and Rex panes.
  - `app.ts` owns the widgets, keys, and mouse. Its `subscribe` and `emit` methods deliver `TuiEvent` notifications for core events, interaction, draft changes, submission, drawing, animation ticks, suspension and shutdown. The `draft` event marks typing and paste with `typed: true` and programmatic replacements with `typed: false`.
  - `TuiApp.suspendFor` hands the terminal to a native CLI or `/editor` until the process exits. The TUI and `pan config --edit` share editor selection and argument handling in `src/shared/env.ts`. Interactive spawns keep Rex's `REX_*` vars; headless ones (daemon, agent processes, host shell commands) drop them via `headlessEnv`.

To remove the mascot, delete the `mountMascot` import and call in `app.ts`, then remove the two mascot modules and their tests. The unassigned `sideSlot` defaults to zero width and height, so the composer takes the full row.

## Remote Pan (`pan --host ALIAS`)

```
 laptop                                                         ALIAS (system ssh)
 pan --host ALIAS ── ssh -T … ALIAS "sh -c 'PATH=… exec pan discover'" ──▶ {port, version, token} of the running daemon
 TUI ─ PanClient ─ ws://127.0.0.1:<free>/ws ═ ssh -N -L 127.0.0.1:<free>:127.0.0.1:<port> ═▶ pan serve (127.0.0.1)
```

- `src/cli/commands.ts` branches on `--host` before `ensureHost()`: no local daemon, `daemon.json` or process control. The TUI gets `remote: {alias, homeDir, username}` and the host's `permissions` and `panchestrator` from `hostInfo()`; `saveConfig` keeps only `composerStyle`, `panLocation`, `listRefreshMs` and `filter`, and `tui.json` is neither read nor written.
- `src/native/remote.ts` (`connectRemote`) passes `connect` an `EndpointResolver` that runs on every dial:
  - Discovery runs `ssh -T -o BatchMode=yes -o ConnectTimeout=10 -o ControlMaster=no -o ControlPath=none -o ControlPersist=no -- ALIAS "sh -c 'PATH=… exec pan discover'"` with a 15 s timeout. The reported version must match the local one.
  - The client owns an `ssh -N` forward with the same private-connection options plus `ExitOnForwardFailure=yes` and `ServerAliveInterval=10`. It listens on a free loopback port and is ready once `/health` answers through it. Closing the endpoint sends `SIGTERM`, then `SIGKILL` after 300 ms if needed. Process exit, `SIGTERM` and `SIGHUP` kill all active forwards immediately.
  - `verify`: `version()` over the new socket must match before any call, on the first connection and after every reconnect.
  - Failures: SSH host-key or auth rejection, missing remote pan or `discover`, and a version mismatch throw `PermanentConnectError` (the client goes `disconnected`); a stopped daemon and network errors retry. Only known causes are reported, prefixed with the alias; SSH output, the token and `pan kill` never reach messages. The alias is validated before ssh runs; the token stays out of arguments, environment and saved files.
- `src/tui/` remote mode resolves `/cd` (`resolveDir`), `folder@branch` (`gitStatus`) and `!command` (`shell`, `cancelShell`) on the host, blocks host-changing actions unless `hostReady` (open and synced), checks the host version before reloading after a reconnect, and refuses file drops, clipboard images, native CLI, Rex panes and `/editor`.

## ToS boundary

pan never handles credentials and never runs its own agent loop. Each provider runs as its own unmodified, signed-in CLI, driven through the programmatic interface the vendor ships:

| provider         | interface                                                                                           | notes                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Claude Code      | `claude -p --input-format stream-json --output-format stream-json`                                  | headless mode; permissions via `--permission-prompt-tool stdio` |
| Codex            | `codex app-server` (JSON-RPC; types generated by `codex app-server generate-ts`, idle-reaped)       | the interface the Codex IDE extension uses                      |
| Antigravity      | `agy acp` (Agent Client Protocol, official `@agentclientprotocol/sdk`, lazy-loaded and idle-reaped) | documented headless/ACP use                                     |
| Z.ai, OpenRouter | the `claude` binary with `ANTHROPIC_BASE_URL`/`ANTHROPIC_AUTH_TOKEN` as each vendor documents       | API-key billing, not a subscription                             |

Usage comes from the vendors' own commands and endpoints: `claude -p /usage` (plus live `rate_limit_event`s, counted per Claude config dir / account; skipped for profiles with `ANTHROPIC_BASE_URL`), codex `account/rateLimits/read` (reusing its last report during idle background polls while `codex app-server` is stopped; refreshed while active or forced), `agy usage`, Z.ai quota API, and OpenRouter `/api/v1/key`. None spend model tokens. Reports are cached 60 s per source (failed refreshes preserve previous windows with `error` and retry on the next read), and concurrent reads (refreshes included) share the in-flight fetch.

## Sessions

- ID: `<provider>:<nativeId>`. Transcripts stay in each CLI's own store; pan reads them (claude JSONL, codex `thread/read`, agy `session/load` replay) and stores only profile, group, and parent links, plus last-seen metadata (latest message, context use, model, effort) and each model's context window for listings that omit them (codex and agy list no messages; Claude transcripts record no context window).
- Sub-agents list under their host session as `transcriptOnly` (history reads succeed, while `send` and `terminal` fail): Claude reads `<session>/subagents/agent-<id>.jsonl` (`agent-<id>.meta.json` description), and agy reads `conversation_summaries.db` rows with `parent_conversation_id`.
- Listing merges every provider's native list with live state, newest activity first (single-provider queries and lookups only list that provider; codex reads `state_*.sqlite` directly and falls back to `thread/list` when unavailable; agy reads `conversation_summaries.db` directly and falls back to ACP when unavailable). Sessions open in another interactive or background `claude` CLI or `agy` process are flagged `busyElsewhere`.
- Model, effort, and context use (`SessionInfo.model`, `effort`, `context`):
  - Live `meta` events: claude uses `system/init` (`model`, `effort` when sent), main-thread reply prompt tokens (input + cache writes + cache reads), and `result.modelUsage[model].contextWindow`; codex uses the thread start/resume response and `thread/tokenUsage/updated` (`last.inputTokens`, `modelContextWindow`); agy uses config options of category `model` and `thought_level`, plus `usage_update`.
  - Listings: claude reads model, effort, and context use (no window) from the transcript's last main-thread reply; codex reads model and effort from `state_*.sqlite` or `thread/list`; agy provides none (falling back to last-seen model and effort). A resumed session starts with what its listing showed.
- `configure`: switches a session's model, effort, and permission mode for upcoming turns (resuming the session if pan isn't running it); permission mode changes are stored so later resumes keep them. A refused model or effort names the ones offered (`<provider> has no model X (has: …)`, `<model|provider> has no effort Y (has: …)`). `start` applies an agent's model and effort the same way before its first message.
  - claude: sends control requests `set_model` (refused by pan unless the `initialize` reply's models list it by name or id, skipped for isolated `ANTHROPIC_BASE_URL` profiles), `apply_flag_settings {effortLevel}` (validated against the selected/current model's `supportedEffortLevels` when non-empty, else the global list), and `set_permission_mode` (`default`/`auto`/`bypassPermissions`; every claude session pan launches includes `--allow-dangerously-skip-permissions`, which the CLI requires to switch to `bypassPermissions` later).
  - codex: checks model and effort against `model/list`; passes them along with `approvalPolicy` + `sandboxPolicy` on every `turn/start`. A running turn keeps the policy it started with, so in `full` mode pan approves its requests, including ones already waiting.
  - agy: calls `session/set_config_option` for categories `model` and `thought_level` (refusing values the option doesn't list), and `session/set_mode` (in `full` mode, pan approves anything agy still asks).
- Commands (`SessionCommand`: `name`, `description`, `hint`) come from the running session and replace the last list (`commands` event, `detail().commands`): claude uses the `initialize` reply's `commands` and `system/commands_changed`; codex uses `/compact` plus enabled skills from `skills/list` (refreshed on `skills/changed`); agy uses `available_commands_update`. `runCommand` runs one as a turn: claude and agy send `/name args` as text (expanded by their CLIs); codex sends a skill as `$name args` plus a `skill` input item, and runs `compact` via `thread/compact/start`.
- Models (`SessionModel`: `name` for `configure`, `label`, the `id` the session reports, and `efforts`) replace the last list the same way (`models` event, `detail().models`): claude uses the `initialize` reply's `models`; codex uses `model/list` excluding hidden models; agy uses the `model` option's values, each paired with every `thought_level` value. Each profile's last non-empty list is saved in `<home>/model-catalog.json` (rewritten only on change) so `detail()` and TUI `/model` / `/effort` autocomplete work on detached sessions too.
- Messaging a session pan isn't running resumes it (`--resume`, `thread/resume`, `session/resume`) with its history.
- Streaming: `item` (upsert by ID) + `delta` (append text); `prompt` / `prompt_resolved` for permission requests and questions (multi-question requests split into one prompt per question, `<requestId>#<i>`, asked sequentially and replied to together after the last); `turn` started/ended; `session` on any state change; `usage` on live rate-limit updates.

## Permission modes

| mode | claude                                     | codex                                 | agy                                     |
| ---- | ------------------------------------------ | ------------------------------------- | --------------------------------------- |
| ask  | `--permission-mode manual` + stdio prompts | `untrusted` + workspace-write sandbox | `default` mode, ACP permission requests |
| auto | `--permission-mode auto`                   | `on-request` + workspace-write        | `auto` mode                             |
| full | `--dangerously-skip-permissions`           | `never` + danger-full-access          | `auto` + pan approves every request     |

Asks and consults run with full permissions; only `instructions.ask`, appended to their prompt, tells them not to change anything. They are ephemeral: hidden from listings, and only their prompts and usage reach the event stream.

Consults and CLI asks aren't saved by the provider (claude `--no-session-persistence`, codex ephemeral threads; agy saves every conversation). The TUI's `/ask` passes `keep`, so the provider saves the session (still unlisted) until `keep(id)` lists it or `discard(id)` deletes it; a session open in its CLI isn't deleted.

## Multi-agent

- `start` with several profiles creates a group; `send` takes any set of IDs (CLI: `g:<group>` expands). With `worktree: "worktree"`, each started session gets its own git worktree (see [api.md](api.md#config-panconfigjson-pan_home-to-move-it)).
- `handoff(from, to, instruction)`: starts a new session on `to` in the same folder, with first message = transcript (budget `handoffChars`) + bounded `git status --short --branch` + instruction; `parentId` links them.
- `consult(id, profiles, question, deliver)`: asks with the source transcript; `deliver` posts the answers back into the source session. An agent's `ask_agents` runs `withTurn`: when the calling session's turn ends (e.g. interrupted) or its process exits, the asks are released and return `"cancelled with the asking turn"`. CLI and TUI consults run to completion.
- MCP bridge (Streamable HTTP at `/mcp` on `pan serve`, injected when `bridge: true`):
  - Transport and auth: `POST /mcp` negotiates protocol `2025-06-18` and streams SSE replies (flushing headers immediately with a keepalive comment, then emitting MCP `notifications/progress` frames every 15 s when `_meta.progressToken` is present, else keepalive comments) when `Accept` includes `text/event-stream`, returning JSON otherwise; notifications return 202, `DELETE` returns 204, and `GET` returns 405. The calling session is identified by `x-pan-session` alongside the daemon's bearer token. Claude receives its `--mcp-config` as a `0600` file under `<home>/mcp/` (removed on exit) plus a default `MCP_TOOL_TIMEOUT=3600000` so long waits don't time out.
  - Tools: `ask_agents`, `handoff`, `start_sessions`, `list_sessions`, `read_session`, `send_to_sessions`, `configure_session` (model and effort only, preventing agents from changing permission mode; defaults to the caller's session when no ID is given), `wait_sessions`, `interrupt_session`, and `release_session` (the last two forbid self-targeting).
  - Spawning and images: `start_sessions` takes `agents: [{profile, model?, effort?}]`; each worker is switched to its model and effort before its first prompt, and one its profile doesn't offer fails without starting (cleaning up any worktree it created), naming the ones offered. `start_sessions` and `send_to_sessions` accept `images` (paths relative to the caller's folder). `start_sessions` also accepts `worktree` (`"none"` / `"worktree"`) and `read_only` (defaults `worktree` to `"none"`, omits the MCP bridge, and persists across resume), returns each worker's ID and `cwd`, records the caller as `parentId`, and inherits its permission mode; for ordinary sessions this is lineage only (cancelling or releasing the parent leaves children running).
- Panchestrator (`orchestrate`): runs as a normal provider session with `orchestrator: true`, named from the user's task, and governed by `config.panchestrator` (`profile`, `model`, `effort`, `permissions`, `maxAgents`, `allowedProfiles`, `worktree`). Spawns under an orchestrator ancestor enforce `allowedProfiles` and `maxAgents` (with synchronous slot reservation across concurrent `start_sessions` calls) and isolate workers per `panchestrator.worktree` (default `"worktree"`, overridable per `start_sessions` via `worktree` / `read_only`). When a worker settles (`turn` ended, `waiting` prompt, error, or unexpected exit) without being watched by an active `wait_sessions`, `WorkerNotifier` batches updates and delivers `[pan] worker update:` to the orchestrator once it is settled (`idle` or `error`, not in-flight); releasing a worker clears its queued notice. Sending a new message to a session wakes any in-flight `wait_sessions` after delivery (`interrupted: true`). `interrupt` stops only the target session by default (cancelling in-flight `wait_sessions` first; pass `{cascade: true}` / `pan stop --cascade` / MCP `cascade: true` to also interrupt running/waiting descendants); `release` closes the orchestrator first, then releases attached descendants, and removes clean worktrees of released orchestrator workers even under `worktreeCleanup: "keep"` (`terminal` closes only pan's process without removing the worktree or killing workers).

## Layer boundaries (lint-enforced)

`oxlint.config.mts` forbids imports from sibling layers per folder:

| layer                                               | may not import                                        |
| --------------------------------------------------- | ----------------------------------------------------- |
| `shared`, `types.ts`                                | anything but `shared` and `types.ts`                  |
| `core`, `providers`                                 | `server`, `client`, `mcp`, `cli`, `native`, UIs       |
| `server`                                            | `client`, `mcp`, `cli`, `native`, UIs                 |
| `client`                                            | `core`, `providers`, `server`, `cli`, `native`, UIs   |
| `native`, `mcp`, `tui`, `web`, `desktop/*.{ts,tsx}` | `core`, `providers`, `server`, `cli`, other UI layers |
| `native/preferences.ts`                             | additionally `client` and other `native` modules      |

`cli` and `src/index.ts` are the only places that wire the core, server, and UIs together. Layers may not import `src/index.ts` or the package's own name (`pan`, `pan/…`), which re-export every layer. `shared`, `types.ts`, and `client` also run in browsers (no `node:*` or `bun:*` imports). `test/isolation.test.ts` lints a probe import per rule and bundles `src/client` for the browser.
