# Core API

Two ways to get a `PanClient` (same interface, `src/types.ts`):

```ts
import { connect, ensureHost, loadConfig, Pan } from "pan";

const remote = await ensureHost(await loadConfig()); // starts `pan serve` in the background if needed
const inproc = new Pan({ config: await loadConfig() }); // embed the core directly (no MCP bridge unless you pass one)
const off = remote.subscribe((event) => console.log(event));
```

A browser or Electrobun view imports `pan/client` only (no Node/Bun APIs; it re-exports every domain type) and
connects with the daemon's token, e.g. handed over by the app's main process from `daemon.json` (pass a lookup,
`token: async () => …`, to keep reconnecting across host restarts):

```ts
import { connect, type PanEvent } from "pan/client";

const client = await connect("ws://127.0.0.1:7433/ws", { token, events: [sessionId] }); // events: "all" | "none" | ids
```

| method                                                                                              | does                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions({limit, provider, cwd, search})`                                                          | all providers' sessions, newest activity first                                                                                                                                                                                                                                         |
| `detail(id)`                                                                                        | `{session, items, prompts, commands, models}`; live timeline or native history; `commands` (`{name, description, hint}`) and `models` (`{name, label, id, efforts}`) while pan runs the session, else empty                                                                            |
| `start({profiles, cwd, text, images, permissions, model, title, parentId})`                         | one session per profile; >1 makes a group; `errors` lists failures; `parentId` (a session id or `bridge:<token>`) is recorded, and without `permissions` the sessions take its mode; under an orchestrator root, enforces `allowedProfiles`, `maxAgents`, and `panchestrator.worktree` |
| `orchestrate({cwd, text, images, profile, model, effort, permissions, maxAgents, allowedProfiles})` | start a panchestrator session (requires `bridge: true`), names it from `text`, sends orchestrator instructions, enforces spawn policy, and cascades `interrupt`/`release` to attached descendants                                                                                      |
| `wait({ids, mode, timeoutSec, callerId})`                                                           | wait until `"all"` (default) or `"any"` target sessions settle (turn ended, waiting on a new user prompt, exited/errored) or `timeoutSec` (default 300, max 600); `callerId` aborts when that session's turn ends or is interrupted                                                    |
| `send({ids, text, images})`                                                                         | follow-up to each id (resumes non-live ones in their stored mode)                                                                                                                                                                                                                      |
| `interrupt(id)` / `release(id)`                                                                     | stop the turn (times out after 5 s if the CLI is wedged) / stop pan's process for the session                                                                                                                                                                                          |
| `configure({id, model, effort, permissions})`                                                       | the session's model, reasoning effort and/or permission mode from its next turn (resumes a non-live one; the mode is stored for later resumes); rejects what the provider doesn't offer                                                                                                |
| `rename({id, name})`                                                                                | pan's name for the session (`SessionInfo.name`), which lists show instead of its text; empty clears it                                                                                                                                                                                 |
| `runCommand({id, name, args})`                                                                      | run one of the session's commands as a turn (resumes a non-live one)                                                                                                                                                                                                                   |
| `answer({sessionId, promptId, optionId, text})`                                                     | answer a permission request or question; `optionId: "text"` + text                                                                                                                                                                                                                     |
| `handoff({from, to, instruction, permissions})`                                                     | continue the task in another profile with the transcript                                                                                                                                                                                                                               |
| `consult({id, profiles, question, context, deliver, withTurn})`                                     | read-only peer opinions, with the source's conversation unless `context: false`; optionally posted back; `withTurn`: cancelled when the source's running turn ends or it detaches (`{ok: false, text: "cancelled with the asking turn"}`)                                              |
| `ask({profile, cwd, text, files, images, keep})`                                                    | one-shot read-only answer; `profile` defaults to `askProfile`; `keep`: its session is saved, unlisted, and the result carries its `id`                                                                                                                                                 |
| `keep(id)` / `discard(id)`                                                                          | list / delete a kept ask's session (only such a session; agy can't delete, so it stays unlisted)                                                                                                                                                                                       |
| `img({prompt, provider, models, dir, aspectRatio})`                                                 | images via OpenRouter or an ephemeral `agy` session (`img.provider`), saved to `img.dir`                                                                                                                                                                                               |
| `usage(refresh)`                                                                                    | per-source windows `{label, usedPercent, resetsAt}`; cached 60 s (failed refreshes keep previous windows with `error` and retry on the next request); concurrent reads of a source, refreshes included, share one fetch                                                                |
| `profiles()` · `groups()` · `pending()` · `terminal(id)` · `amphetamine(active?)` · `version()`     | config profiles · groups · waiting prompts · native resume command · macOS keep-awake (`caffeinate` + optional `pmset` lid-closed lock) · host version                                                                                                                                 |

`start` is open + first message: a profile whose session fails to open or to take the first message (that session is
released) is left out of `sessions` and the group and listed in `errors`.

`terminal(id)` releases pan's process for the session first, so only the native CLI drives it, and returns
`{argv, cwd, env, clearPrefixes}`: spawn it with your own env minus names starting with a `clearPrefixes` entry (an
isolated Z.ai/OpenRouter profile's account vars), then `env` on top. `release(id)` keeps the session listed until its
process has closed; a `send` meanwhile waits for the close and then resumes it. A session's permission mode is stored
when pan starts it and reused when it is resumed. A live session is leased to one pan process (pid, in the
shared db), which refreshes the lease every 10 s; resuming one another process holds fails, a lease whose holder is
dead or hasn't refreshed it for 30 s is taken over. `answer` takes only one of the prompt's own option ids, or
`"text"` with non-empty text for a question; anything else throws and the prompt stays pending.

A `SessionInfo` carries `permissions` (the mode pan runs it in; null for sessions pan never ran), `model`, `effort` (the reasoning effort, as the provider names it) and `context`
(`{usedTokens, windowTokens}`: the latest request's prompt tokens and the model's window, `windowTokens` null when
unknown); each is null when neither the provider nor what pan last saw of the session (or, for the window, of its
model) tells, and a live session emits `session` when one changes. `lastMessage` is the latest user or agent message
in one line (empty while unknown); `status` is the live one-line activity while the session is working (`running` or `waiting`, e.g. `Editing app.ts`, `waiting: Bash`; empty when idle or detached); `orchestrator` marks a panchestrator session; `transcriptOnly` marks a Claude sub-agent's transcript, listed with the session
it ran in as `parentId`: `detail` reads it, `send` and `terminal` to it throw.

A `ToolItem` carries `action` (`read`, `search`, `edit`, `run`, `web`, `delegate` or `other`) and `targets` (what
the call is about: files, patterns, a command, a URL; an `other` call's tool name) besides `name` and `summary`.

Events (`PanEvent`): `session`, `item`, `delta`, `prompt`, `prompt_resolved`, `turn`, `usage`, `group`, `amphetamine`, `commands`, `models`
(the full list a running session offers now, replacing the last one). Ephemeral sessions (asks/consults) emit only
`prompt`, `prompt_resolved` and `usage`.

`connect(url, {token, events})` filters events on the server: `"all"` (default), `"none"`, or session ids (plus the
global `usage`, `group`, and `amphetamine` events). `token` is a string or a `() => Promise<string>` lookup run before every dial; a
lookup that throws fails that dial (`connect` rejects, a redial backs off and retries). The remote client adds a
local `{type: "connection", state, resync?}` event: `reconnecting` when the socket drops or misses three heartbeats
(in-flight calls reject; calls fail fast until reconnected), `open` once it is back (backoff 0.2 s → 5 s; listeners
stay subscribed), `closed` after `close()`. On `open`, `resync: false` means the missed events were replayed before
any new ones; `resync: true` means they are gone (the host restarted, or more than 4096 events passed) and a UI must
refetch its state.

## Wire format

- Daemon: `pan serve` writes `<home>/daemon.json` = `{port, pid, token, home}` (mode 0600, atomic rename) and
  removes it on shutdown. The token is random per start. `ensureHost` reads it, checks `/health` answers with the
  same pid, otherwise starts the daemon under a SQLite `BEGIN IMMEDIATE` lock on `<home>/launch.db`, and checks
  `client.version()` against the CLI's version (failing on a mismatch so callers run `pan kill`; `pan version` skips
  the check to print both). Concurrent launchers start one daemon; a daemon that exits while starting fails the
  launcher at once with the tail of `<home>/daemon.log`. SIGINT/SIGTERM/SIGHUP (`pan kill` sends SIGTERM and waits for
  the exit) shut down once (a repeated signal changes nothing): under the same lock the daemon stops serving, releases
  its sessions, then removes `daemon.json`, so a launcher arriving meanwhile waits and starts a fresh daemon. Its
  client re-reads the token before every redial, so it reconnects to a restarted daemon (with `resync: true`).
- Auth: everything but `GET /health` (→ `{ok, pid}`) needs `Authorization: Bearer <token>`; a WebSocket may instead
  offer the subprotocols `["pan", "pan.bearer.<token>"]` (browsers can't set headers) and gets `pan` back.
  Missing or wrong token → 401. A `Host` other than `127.0.0.1`, `localhost` or `[::1]` (any port) → 403.
- WebSocket `ws://127.0.0.1:<port>/ws?events=all|none|<id>,<id>…[&epoch=E&since=N]`: the first frame is
  `{hello: {epoch, seq, resync, heartbeatMs}}`; then send `{id, method, params: [...args]}`, receive `{id, result}` or
  `{id, error}`, events as `{event, seq}` and `{heartbeat: seq}` every `heartbeatMs` (10 s). `epoch` and `seq` number
  the core's events; reconnecting with the last `epoch` and `since=<seq>` replays the missed events right after the
  hello, or answers `resync: true`. Frames that aren't JSON objects are ignored on both sides.
- HTTP: `POST /rpc/<method>` with `content-type: application/json` and a JSON array of args → `{result}` /
  `{error}`. Other methods → 405, other content types → 415. `POST /mcp` (with `x-pan-session` header) serves
  Streamable HTTP MCP (`text/event-stream` or `application/json`, `202` for notifications, `DELETE` → 204, `GET` → 405).
- Origins: requests without `Origin` (CLI, MCP bridge) and from loopback web origins (`http(s)://localhost`,
  `127.0.0.1`, `[::1]`, any port) are served, plus `allowedOrigins` from the config (exact, or a bare `scheme://`
  such as `views://` for any origin of that scheme). Anything else gets 403, WebSocket upgrades included. Allowed
  origins get `Access-Control-Allow-Origin` (exposing `mcp-session-id`) and `OPTIONS` preflights (allowing `GET`,
  `POST`, `DELETE`, `OPTIONS` and `authorization`, `content-type`, `x-pan-session`, `mcp-session-id`,
  `mcp-protocol-version`) are answered.

## Config (`~/.pan/config.json`, `PAN_HOME` to move it)

`pan config` prints the file with every default filled in (its path on stderr); `pan config --write` saves that to it,
keeping the values already there. Its `$schema` is
[`schemas/config.schema.json`](../schemas/config.schema.json), published at
`https://raw.githubusercontent.com/panukettu/pan/main/schemas/config.schema.json` for editors. Built-in profiles stay out of it (`pan profiles` lists them). pan records its
defaults in `~/.pan/defaults.json`; when they change, `config.json` gets every changed default (overwriting its value)
and every missing one, and keeps the rest.

`worktree`: `"none"` runs new sessions (`start`: `/new`, `pan new`, groups, `start_sessions`) in the folder they are
started in; `"worktree"` gives each one a branch `pan/<base>/<profile>/<dd-mm>/<hh-mm>` (`-2`… on a clash) off the
current commit, checked out under `~/.pan/worktrees/<repo>/`, and runs it in the same subfolder there. Outside a git
repo (or in one without commits) the session runs in place. Uncommitted changes of the folder aren't carried over. The
worktree, its branch and the base (branch and commit) are recorded in `pan.db`; a handoff works in its source's
worktree. `worktreeCleanup`: on `release`, `"delete"` removes the worktree unless it has uncommitted changes or
untracked files or a live session still works in it, and deletes its branch when that has no commits beyond the base;
`"keep"` leaves both. Resuming a session whose worktree was removed checks it out again at the same path.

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
  "profiles": [
    { "id": "claude-pk", "provider": "claude", "label": "claude-hobby", "config": "~/.claude-pk" },
    {
      "id": "glm",
      "provider": "claude",
      "label": "GLM",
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

Built-in profiles: `claude`, `codex`, `agy`; `zai` and `openrouter` appear when `ZAI_API_KEY` / `OPENROUTER_API_KEY`
are set; a profile with a built-in's id replaces it. `"$NAME"` values read the environment. `listRefreshMs`: how often
the TUI re-reads the session list, so sessions started outside pan (a CLI, sub-agents) show up; `0` turns it off.
`filter`: the TUI's list filter at start, as `/filter` takes it; `/filter --set-default` writes it, `--clear-default` and
`--clear` remove it.

A claude profile's `config` is its Claude Code config dir (login, settings, sessions), passed as `CLAUDE_CONFIG_DIR`
unless it is the default (`$CLAUDE_CONFIG_DIR` or `~/.claude`). Without it, a profile with `ANTHROPIC_BASE_URL` gets
`~/.pan/profiles/<id>`, any other the default. pan lists the sessions of every claude profile's dir, under the first
profile using that dir; each dir is an account with its own usage row (the default dir's is `claude`).
