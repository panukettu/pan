# Core API

Two ways to get a `PanClient` (same interface, `src/types.ts`):

```ts
import { connect, ensureHost, loadConfig, Pan } from "pan";

const remote = await ensureHost(await loadConfig()); // starts `pan serve` in the background if needed
const inproc = new Pan({ config: await loadConfig() }); // embed the core directly (no MCP bridge unless you pass one)
const off = remote.subscribe((event) => console.log(event));
```

A browser or Electrobun view imports `pan/client`, which also exports the domain types and connection errors. The app’s main process can supply the daemon endpoint from `daemon.json`.

```ts
import { connect } from "pan/client";

const client = await connect({ url: "ws://127.0.0.1:7433/ws", token }, { events: [sessionId] });
```

| method                                                                                                                                    | does                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hostInfo()`                                                                                                                              | host home directory, username, permissions, panchestrator defaults, worktree mode and cleanup policy                                                                                                                                                                                                                                                                                                                                                                   |
| `resolveDir({path, base?})`                                                                                                               | absolute path of an existing host directory, expanding `~` and resolving relative paths from `base` or the host home directory                                                                                                                                                                                                                                                                                                                                         |
| `gitStatus(cwd)`                                                                                                                          | host Git branch, dirty flag, upstream, ahead and behind counts, or `null` outside a repository or when Git is unavailable                                                                                                                                                                                                                                                                                                                                              |
| `sessions({limit, provider, cwd, search})`                                                                                                | all providers' sessions, newest activity first                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `detail(id)`                                                                                                                              | `{session, items, prompts, commands, models}`; live timeline or native history; `commands` (`{name, description, hint}`) while pan runs the session, else empty; `models` (`{name, label, id, efforts}`) from the running session or cached per profile in `~/.pan/model-catalog.json`                                                                                                                                                                                 |
| `start({agents, cwd, text, images, permissions, title, parentId, worktree, readOnly})`                                                    | one session per agent `{profile, model?, effort?}` (>1 creates a group); `errors` lists failures; records `parentId` (a session id or `bridge:<token>`) and inherits its permission mode when `permissions` is omitted; `worktree` overrides the worktree mode (`readOnly: true` defaults `worktree` to `"none"`, omits the MCP bridge, and persists across resume); under an orchestrator root, enforces `allowedProfiles`, `maxAgents`, and `panchestrator.worktree` |
| `orchestrate({cwd, text, images, profile, model, effort, permissions, maxAgents, allowedProfiles})`                                       | start a panchestrator session (requires `bridge: true`), name it from `text`, send orchestrator instructions, enforce spawn policy, push batched worker updates on settle, and cascade `release` (or `interrupt(id, {cascade: true})`) to attached descendants                                                                                                                                                                                                         |
| `wait({ids, mode, timeoutSec, callerId})`                                                                                                 | wait until `"all"` (default) or `"any"` target sessions settle (turn ended, waiting on a new user prompt, or exited/errored) or `timeoutSec` elapses (default 300, max 600); `callerId` aborts when that session's turn ends or is interrupted, and returns early (`interrupted: true`) when `send` delivers a new message to it                                                                                                                                       |
| `send({ids, text, images})`                                                                                                               | send a follow-up to each id (resumes non-live sessions in their stored mode; wakes any in-flight `wait` on that session)                                                                                                                                                                                                                                                                                                                                               |
| `interrupt(id, {cascade}?)` / `release(id)`                                                                                               | stop the turn (times out after 5 s if the CLI is wedged; `cascade: true` also interrupts an orchestrator's running/waiting descendants) / stop pan's process for the session                                                                                                                                                                                                                                                                                           |
| `configure({id, model, effort, permissions})`                                                                                             | set model, reasoning effort, and/or permission mode from the next turn (resumes non-live sessions; stores the mode for later resumes); rejects options the provider doesn't offer                                                                                                                                                                                                                                                                                      |
| `rename({id, name})`                                                                                                                      | set pan's name for the session (`SessionInfo.name`), shown in lists instead of its text; empty clears it                                                                                                                                                                                                                                                                                                                                                               |
| `archive({ids, archived})`                                                                                                                | archive or unarchive sessions and all of their descendants (`SessionInfo.archived`); returns the affected session IDs                                                                                                                                                                                                                                                                                                                                                  |
| `curate({filter, ids?, categories?})`                                                                                                     | run the `handyman` model ephemerally over non-archived sessions matching `filter` (`all` for every unarchived session) (or the sessions `ids` names) to generate and apply short names, following `instructions.curator`; with `categories`, each session's reply also picks one of them or proposes a new one (`category: NAME` line); returns `{entries: [{id, name, category, error}]}`                                                                             |
| `enhance({draft, cwd})`                                                                                                                   | rewrite a drafted prompt into a clearer coding-agent prompt using the `handyman` model ephemerally in `cwd`                                                                                                                                                                                                                                                                                                                                                            |
| `runCommand({id, name, args})`                                                                                                            | run one of the session's commands as a turn (resumes non-live sessions)                                                                                                                                                                                                                                                                                                                                                                                                |
| `answer({sessionId, promptId, optionId, text})`                                                                                           | answer a permission request or question; pass `optionId: "text"` with `text` for free-text answers                                                                                                                                                                                                                                                                                                                                                                     |
| `handoff({from, to, instruction, permissions})`                                                                                           | continue the task in another profile with the transcript                                                                                                                                                                                                                                                                                                                                                                                                               |
| `consult({id, profiles, question, context, deliver, withTurn})`                                                                           | read-only peer opinions, with the source's conversation unless `context: false`; optionally post back (`deliver`); `withTurn` cancels when the source's running turn ends or it detaches (`{ok: false, text: "cancelled with the asking turn"}`)                                                                                                                                                                                                                       |
| `ask({profile, cwd, text, files, images, keep})`                                                                                          | one-shot read-only answer; `profile` defaults to `askProfile`; with `keep`, the session is saved unlisted and the result carries its `id`                                                                                                                                                                                                                                                                                                                              |
| `keep(id)` / `discard(id)`                                                                                                                | list / delete a kept ask's session (only valid for kept asks; agy can't delete, so it stays unlisted)                                                                                                                                                                                                                                                                                                                                                                  |
| `img({prompt, provider, models, dir, aspectRatio})`                                                                                       | generate images via OpenRouter or an ephemeral `agy` session (`img.provider`), saved to `img.dir`                                                                                                                                                                                                                                                                                                                                                                      |
| `usage(refresh)`                                                                                                                          | per-source windows `{label, usedPercent, resetsAt}`; cached 60 s (failed refreshes keep previous windows with `error` and retry on the next request); concurrent reads of a source, refreshes included, share one fetch                                                                                                                                                                                                                                                |
| `profiles()` · `groups()` · `pending()` · `terminal(id)` · `amphetamine(active?)` · `version()` · `settings(patch?)` · `pruneWorktrees()` | config profiles (env literals masked) · groups · waiting prompts · native resume command · macOS keep-awake (`caffeinate` + optional `pmset` lid-closed lock) · host version · the host's `{worktree, worktreeCleanup}`, `patch` applied first for this run (the config file is the caller's to save) · remove clean, unused `pan/` worktrees and branches already merged into their local base (`{removed, kept}`)                                                    |

- `start`: opens each session, switches it to its agent's `model` and `effort` when given, and sends its first message. Any agent whose session fails a step is released, omitted from `sessions` and the group, and listed in `errors`; a model or effort the profile doesn't offer fails before the message is sent, naming the ones it offers (`codex: codex has no model astra-6.2 (has: gpt-6.2-astra, …)`). `all` stands for the three agents, each with the model and effort given.
- `terminal(id)`: releases pan's process for the session first so only the native CLI drives it, and returns `{argv, cwd, env, clearPrefixes}`. Spawn it with your env minus variables starting with a `clearPrefixes` entry (an isolated Z.ai/OpenRouter profile's account vars), with `env` on top.
- `release(id)` and leases: `release(id)` keeps the session listed until its process closes; a `send` meanwhile waits for close and then resumes it. A session's permission mode is stored when pan starts it and reused on resume. Each live session is leased to one pan process (by PID in the shared DB), refreshed every 10 s; resuming a session held by another process fails, while a lease whose holder is dead or hasn't refreshed for 30 s is taken over.
- `answer`: accepts only one of the prompt's own option IDs, or `"text"` with non-empty text for a question; anything else throws and leaves the prompt pending.
- `SessionInfo` fields:
  - `permissions` (the mode pan runs it in; `null` for sessions pan never ran), `model`, `effort` (reasoning effort as the provider names it), and `context` (`{usedTokens, windowTokens}`: latest request's prompt tokens and the model's window, `windowTokens` `null` when unknown). Each is `null` when neither the provider nor what pan last saw of the session (or, for the window, of its model) provides it; a live session emits `session` when any changes.
  - `lastMessage`: latest user or agent message on one line (empty while unknown).
  - `status`: live one-line activity while working (`running` or `waiting`, e.g. `Editing app.ts`, `waiting: Bash`; empty when idle or detached).
  - `orchestrator`: marks a panchestrator session.
  - `archived`: whether the session is archived (persisted in `pan.db`).
  - `transcriptOnly`: marks a Claude sub-agent's transcript, listed with the session it ran in as `parentId`; `detail` reads it, while `send` and `terminal` throw.
- `ToolItem`: carries `action` (`read`, `search`, `edit`, `run`, `web`, `delegate`, or `other`) and `targets` (files, patterns, a command, a URL, or the tool name for `other`) alongside `name` and `summary`.
- Events (`PanEvent`): `session`, `item`, `delta`, `prompt`, `prompt_resolved`, `turn`, `usage`, `group`, `amphetamine`, `commands`, `models` (`commands` and `models` send the full current list, replacing the previous one). Ephemeral sessions (asks/consults) emit only `prompt`, `prompt_resolved`, and `usage`.
- `connect(target, {events, verify})` accepts an endpoint `{url, token, close?}` or an async resolver that returns a fresh endpoint before each dial. The client calls the endpoint’s optional `close()` on failure, drop, or shutdown.
- `events` selects all events (`"all"`, the default), no events (`"none"`), or session IDs plus global `usage`, `group`, and `amphetamine` events.
- `verify(api)` runs after each hello. The socket answers verification RPCs while the client buffers events and heartbeats. Initial connection failures reject `connect`.
- The WebSocket client emits local `{type: "connection", state, resync?, reason?}` events.
  - `reconnecting` follows a dropped socket or three missed heartbeats. Transient failures retry with backoff from 200 ms to 5 s.
  - `open` follows a successful reconnect. Subscribers receive buffered events in order after this event. With `resync: true`, the host restarted or the replay buffer overflowed and the UI must refetch its state.
  - `disconnected` reports the `reason` when resolution or verification throws `PermanentConnectError` on a retry. Automatic retries stop until `client.reconnect?.()`.
  - `closed` ends the connection when the caller invokes `client.close()`.
- A call that could not be sent rejects with `NotSentError`. A call sent before the connection closed without a reply rejects with `DeliveryUnknownError`. The client never resends calls automatically.

## Wire format

- Daemon:
  - `pan serve` writes `<home>/daemon.json` = `{port, pid, token, home}` (mode 0600, atomic rename) with a per-start random token and removes it on shutdown.
  - `ensureHost` reads it and checks `/health` for the same PID; otherwise it starts the daemon under a SQLite `BEGIN IMMEDIATE` lock on `<home>/launch.db`, and checks `client.version()` against the CLI's version (failing on mismatch so callers run `pan kill`; `pan version` skips the check to print both). Concurrent launchers start one daemon; a daemon that exits during startup fails the launcher immediately with the tail of `<home>/daemon.log`.
  - `SIGINT`/`SIGTERM`/`SIGHUP` (`pan kill` sends `SIGTERM` and waits for exit) shut down once (repeated signals do nothing): under the same lock, the daemon stops serving, releases its sessions, and removes `daemon.json`, so an arriving launcher waits and starts a fresh daemon. `ensureHost` clients re-read the port and token before each redial and reconnect with `resync: true`.
- Auth: everything except `GET /health` (→ `{ok, pid}`) requires `Authorization: Bearer <token>`. WebSockets may instead offer subprotocols `["pan", "pan.bearer.<token>"]` (since browsers can't set headers) and receive `pan` back. Missing or wrong token → 401. Any `Host` other than `127.0.0.1`, `localhost`, or `[::1]` (any port) → 403.
- WebSocket (`ws://127.0.0.1:<port>/ws?events=all|none|<id>,<id>…[&epoch=E&since=N]`): the first frame is `{hello: {epoch, seq, resync, heartbeatMs}}`. Send `{id, method, params: [...args]}`, receive `{id, result}` or `{id, error}`, events as `{event, seq}`, and `{heartbeat: seq}` every `heartbeatMs` (10 s). `epoch` and `seq` number the core's events; reconnecting with the last `epoch` and `since=<seq>` replays missed events right after `hello`, or responds with `resync: true`. Non-object JSON frames are ignored on both sides.
- HTTP: `POST /rpc/<method>` with `content-type: application/json` and a JSON array of args → `{result}` / `{error}` (other methods → 405, other content types → 415). `POST /mcp` (with `x-pan-session` header) serves Streamable HTTP MCP (`text/event-stream` or `application/json`, `202` for notifications, `DELETE` → 204, `GET` → 405).
- Origins: requests without `Origin` (CLI, MCP bridge), loopback web origins (`http(s)://localhost`, `127.0.0.1`, `[::1]`, any port), and entries in `allowedOrigins` (exact match, or a bare `scheme://` such as `views://` for any origin of that scheme) are served; everything else gets 403, WebSocket upgrades included. Allowed origins receive `Access-Control-Allow-Origin` (exposing `mcp-session-id`) and `OPTIONS` preflight responses (allowing `GET`, `POST`, `DELETE`, `OPTIONS`, and `authorization`, `content-type`, `x-pan-session`, `mcp-session-id`, `mcp-protocol-version`).

## Config (`~/.pan/config.json`, `PAN_HOME` to move it)

- `pan config` prints the file with every default filled in (path on stderr); `pan config --write` saves it while keeping existing values; `pan config --edit` opens it in `$VISUAL` / `$EDITOR` (fallback `vi`, seeding defaults when missing or with `--write`, validating on exit 0). The printed profile `env` is masked (see below); the written file keeps the real values.
- `$schema` points to [`schemas/config.schema.json`](../schemas/config.schema.json), published at `https://raw.githubusercontent.com/panukettu/pan/main/schemas/config.schema.json` for editors.
- Built-in profiles stay out of `config.json` (`pan profiles` lists them). pan records its defaults in `~/.pan/defaults.json`; when defaults change, `config.json` gets every changed default (overwriting its value) and any missing keys, keeping the rest.
- `worktree`: `"none"` runs new sessions (`start`: `/new`, `pan new`, groups, `start_sessions`) in the starting folder. `"worktree"` creates a branch `pan/<base>/<profile>/<dd-mm>/<hh-mm>` (`-2`… on a clash) off the current commit, checks it out under `~/.pan/worktrees/<repo>/`, and runs in the same subfolder there. Outside a git repo (or in one without commits), the session runs in place. Uncommitted changes aren't carried over. On start, pan runs a best-effort non-interactive fetch of `<base>`'s upstream (cached 30 s) and emits UI-only notices when `<base>` lags its upstream or newer/tagged sibling `pan/<base>/*` worktrees. The worktree, branch, and base (branch and commit) are recorded in `pan.db`; a handoff works in its source's worktree.
- `composerStyle`: the TUI composer's layout: `"classic"`, `"docked"`, `"docked-chips"`, `"docked-tinted"`, `"docked-borders"`, `"chips-border"`, `"chips-toolbar"` or `"chips-soft"` (see the README's TUI section). Another value fails config loading.
- `panLocation`: `"left"` (default) or `"right"`, the side of the composer the TUI's pan mascot sits on (the end of the panel in the docked styles). Another value fails config loading.
- `worktreeCleanup`: on `release`, `"delete"` removes the worktree unless it has uncommitted changes, untracked files, or another live session working in it, and deletes its `pan/` branch when it has no commits beyond the base or is provably merged into local `refs/heads/<base>` (via ancestry or `git cherry`; unpulled or multi-commit squash merges stay kept); `"keep"` leaves both (clean worktrees of released panchestrator workers are still removed). `pan prune` / `/prune` runs the same merged cleanup across already-released worktrees. Resuming a session whose worktree was removed checks its branch out again, or recreates a deleted branch off current `<base>` (updating `baseCommit` on every session sharing that branch). Another `worktree` or `worktreeCleanup` value fails config loading.

```json
{
  "$schema": "https://raw.githubusercontent.com/panukettu/pan/main/schemas/config.schema.json",
  "port": 7433,
  "permissions": "ask",
  "bridge": true,
  "askProfile": "codex",
  "listRefreshMs": 10000,
  "handoffChars": 48000,
  "worktree": "none",
  "worktreeCleanup": "keep",
  "composerStyle": "classic",
  "panLocation": "left",
  "allowedOrigins": ["views://"],
  "filter": "codex 2d",
  "img": {
    "provider": "openrouter",
    "model": "google/gemini-3.1-flash-image",
    "dir": "~/.pan/img",
    "aspectRatio": "16:9"
  },
  "panchestrator": {
    "profile": "claude",
    "maxAgents": 4,
    "worktree": "worktree"
  },
  "handyman": {
    "profile": "claude",
    "model": "haiku"
  },
  "instructions": {
    "curator": "Name this coding session in at most 6 words, plain text, no quotes or punctuation. Reply with ONLY the short name."
  },
  "profiles": [
    { "id": "claude-pk", "provider": "claude", "config": "~/.claude-pk" },
    {
      "id": "glm",
      "provider": "claude",
      "model": "glm-5.4",
      "env": {
        "ANTHROPIC_BASE_URL": "https://api.z.ai/api/anthropic",
        "ANTHROPIC_AUTH_TOKEN": "$ZAI_API_KEY",
        "ANTHROPIC_API_KEY": ""
      }
    }
  ]
}
```

- Built-in profiles: `claude`, `codex`, `agy`, plus `zai` and `openrouter` when `ZAI_API_KEY` / `OPENROUTER_API_KEY` are set. A profile with a built-in ID replaces it. `"$NAME"` values read from the environment.
- Profile `env` output (`profiles()`, `pan profiles --json`, `pan config`): literal values show as `"***"`; `"$NAME"` references and `""` show as written. Spawned agents get the real values.
- `listRefreshMs`: how often the TUI re-reads the session list so sessions started outside pan (a CLI, sub-agents) show up; `0` turns it off.
- `filter`: initial TUI list filter, in `/filter` syntax; `/filter --set-default` writes it, `--clear-default` and `--clear` remove it.
- `handyman`: utility model defaults (`profile`, optional `model`, optional `effort`; default `{ "profile": "claude", "model": "haiku" }`) used ephemerally by `curate` and `enhance`.
- `instructions.curator`: the naming instructions `curate` sends before the session's context; change it to change the name's format. The reply's first line becomes the name; a `category: NAME` line (asked for by the TUI) picks the category.
- Claude `config`: sets a Claude profile's Claude Code config directory (login, settings, sessions), passed as `CLAUDE_CONFIG_DIR` unless it matches the default (`$CLAUDE_CONFIG_DIR` or `~/.claude`). Without it, a profile with `ANTHROPIC_BASE_URL` gets `~/.pan/profiles/<id>`, and any other uses the default. pan lists sessions from every Claude profile's dir under the first profile using that dir; each dir is an account with its own usage row (the default dir's row is `claude`).
