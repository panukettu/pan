# pan

**claude** / **codex** / **antigravity** entrypoint.
View, group and steer sessions, with cross-agent handoffs and usage, from a TUI, desktop app, VS Code or SSH.

## Install

```sh
curl -fsSL https://2p.gs/pan.sh | bash                     # pan (core + TUI) → ~/.pan/bin
curl -fsSL https://2p.gs/pan.sh | bash -s -- --desktop     # pan + desktop app
pan update [core|desktop]                                  # refresh installed Pan components or select one
pan update agents                                          # update agent CLIs on PATH
```

`pan update agents` runs `codex update`, `agy update` and `claude update` locally. It skips missing CLIs and shows before and after versions when available. If an update fails, Pan finishes the others and exits with status 1.

Needs [Bun](https://bun.sh) and signed-in `claude`, `codex`, `agy`. pan drives ToS-compliant vendor interfaces:

| agent        | interface     |
| ------------ | ------------- |
| claude-code  | `stream-json` |
| openai-codex | `app-server`  |
| antigravity  | `acp`         |

The agent CLIs handle their own sign-ins. Pan stores tokens for [MCP servers you connect with OAuth](docs/api.md#oauth-for-http-mcp-servers).

Docs: [docs/api.md](docs/api.md) · config: [docs/api.md#config](docs/api.md#config-panconfigjson-pan_home-to-move-it) · [docs/architecture.md](docs/architecture.md)

## First 60 seconds

```sh
pan                                                   # TUI
pan new -p claude,codex,agy -w "review src/parser.ts" # group + watch, 1 line per agent
pan send g:1a2b3c4d "now write the tests"             # follow-up to the whole group
pan show 6fac96 -f                                    # output + live follow
pan handoff 6fac96 agy "execute this plan"            # continue on another agent
pan usage                                             # check usages
```

## CLI

| command                                          | does                                                                        |
| ------------------------------------------------ | --------------------------------------------------------------------------- |
| `pan` / `pan --desktop`                          | TUI / desktop app (installs on first use)                                   |
| `pan serve`                                      | foreground daemon (port 7433)                                               |
| `pan --host ALIAS`                               | TUI here, host + agents on SSH alias                                        |
| `pan ls`                                         | list sessions, latest first, short id; `--archived` for archived ones       |
| `pan search "TEXT"`                              | messages containing TEXT (`-p`, `-C`, `-n`)                                 |
| `pan new -p P1,P2 [-w] "TEXT"`                   | start group; agent `profile[/model][@effort]`; `--worktree`, `--read-only`  |
| `pan send ID\|g:GROUP "TEXT"`                    | follow-up to one session or a group                                         |
| `pan show ID -f`                                 | output + live follow                                                        |
| `pan pending` / `pan answer ID p1 allow`         | list / answer permits, prompts, options                                     |
| `pan model\|effort\|perm ID VALUE`               | model, effort or permission mode from next turn                             |
| `pan rename` / `archive` / `curate`              | name, hide (`unarchive` restores), auto-name via handyman                   |
| `pan run ID compact`                             | session's own command / skill as a turn                                     |
| `pan handoff [--workers MODE] ID PROFILE "TEXT"` | continue task on another agent (`MODE`: `same-profile`, `all`, `none`)      |
| `pan consult ID P1,P2 "Q"`                       | ask peers, answers return to session                                        |
| `pan chestrator "PROMPT"`                        | orchestrator coordinating workers (`-p`, `-m`, `--max-agents`, `--no-wait`) |
| `pan ask -p P1,P2 "Q"` / `pan img PROMPT`        | one-shot answers / image → `~/.pan/img`                                     |
| `pan open ID`                                    | native CLI                                                                  |
| `pan prune [--dry-run]`                          | remove (or only list) merged, unused worktrees and their branches           |
| `pan bootstrap [--revoke]`                       | review or revoke [worktree setup](docs/api.md#worktree-bootstrap)           |
| `pan config [--write\|--edit]`                   | config with defaults                                                        |
| `pan usage` / `version` / `kill`                 | usages / pan + host version / stop host and sessions                        |
| `pan vscode [setup\|remove\|status]`             | register pan as VS Code remote agent host                                   |

Scripts: `--json` on `ls`, `search`, `pending`, `profiles`, `groups`, `usage`. Per-command help: `pan ls --help`.

## Steering and follow-ups

In the desktop and TUI, Enter sends immediately to an idle session. While a turn runs or waits for approval, Enter queues the message for a new turn. Use **Steer** on desktop or `/steer TEXT` in either composer to redirect an active Claude or Codex turn. Antigravity queues the message instead.

Desktop shows edit, move and remove controls above the composer. In the TUI, `/queue` lists the selected session's messages. Use `/queue edit 2 NEW TEXT`, `/queue up 2`, `/queue down 1` or `/queue remove 2`. Editing the text keeps attached images. On desktop, `enter` saves an edit, `⇧enter` adds a line and `esc` cancels. If the message leaves the queue first, your changed text moves to the composer, or stays above it with a **restore** button when the composer holds other text.

Interrupting a turn or encountering an error pauses pending messages. Choose **Resume** or type `/queue resume` to continue. The queue lives on the host while the session is attached. Releasing the session clears it. If the agent's process dies, the transcript shows the unsent messages so you can copy them.

## TUI

`⌥` means Option (Alt), `⇧` means Shift, and `⌃` means Control. In `keybindings.json`, write `opt+`, `shift+`, and `ctrl+`. For example, `⌥⇧e` is `opt+shift+e`.

| key / command                              | does                                                |
| ------------------------------------------ | --------------------------------------------------- |
| `→` / `enter`, `←` / `esc`                 | write to row, back to list                          |
| `?`                                        | show keys                                           |
| `F2`                                       | rename session or category in place                 |
| `/keybindings`                             | edit local shortcuts and reload on editor exit      |
| `/new P1,P2 TEXT`                          | start group (`profile/model@effort` per agent)      |
| `⌥p` / `/chestrator PROMPT`                | panchestrator mode / launch                         |
| `/handoff [--workers MODE] PROFILE [TEXT]` | continue selected session on another profile        |
| `/consult P1,P2 [Q]`                       | peers review, answers sent back                     |
| `/ask [P1,P2] Q`                           | inline answers above composer                       |
| `/model`, `/effort`, `/perm`               | per-session model, effort, `ask`/`auto`/`full`      |
| `⇧tab`                                     | cycle permission mode                               |
| `⌃f` / `/filter`                           | filter: profile, age (`2d`), `"text"`, count        |
| `/cd`, `/editor`, `/settings [mcp]`        | launch folder, open editor, settings panel          |
| `⌃x` / `/files`                            | files, Git changes, branch commits; `tab` switches  |
| `S` / `⌥s` / `/search`                     | search all sessions' messages, `enter` opens match  |
| `!COMMAND`                                 | shell command on host, streamed panel               |
| `w` / `⌃g`                                 | next waiting prompt (`/1`, `/2`… or `/answer TEXT`) |
| `space` / `⌥space`, `G`, `g`               | mark session, group view, mark group                |
| `⌥d`, `A`                                  | archive, archived view                              |
| `c`, `/category`, `/curate`                | categorized view, file, auto-name                   |
| `⌥t` / `⌃o`, `⌃t`                          | timeline, find in transcript                        |
| `fn+←` / `fn+→`                            | jump to the start / latest output from the list     |
| `fn+↑` / `fn+↓`                            | scroll up / down from the list                      |
| `⌥c` in the timeline                       | copy the full selected step                         |
| `y` / `/copy`                              | copy latest reply as Markdown (OSC 52)              |
| `⌃v`                                       | attach clipboard image                              |
| `⌥j/k`, `⌥h/l`                             | next / prev session, back / forward                 |
| `⌥u`                                       | cycle usage views                                   |
| `o` / `O`                                  | native CLI / Rex pane                               |
| `q`                                        | quit                                                |

On a MacBook, press `esc` to leave the composer, then `fn+←` to see the first prompt or `fn+→` to follow the latest output. The `fn` key may have a globe on it.

In the timeline, `fn+←` and `fn+→` select the first and last steps. Use `fn+↑` and `fn+↓` to page through a long step. `⌥c` copies the original Markdown even when the step is collapsed. On a group of tool calls it copies every call and its output. Press `enter` to select an individual call.

In `/settings`, the top row marks the active tab with brackets and stays visible while you scroll. Press `tab` to cycle through General, MCP and Providers, or `esc` to close settings. Providers lists each CLI's version and models on the connected host. `↑`/`↓` select a CLI, `u` or `enter` updates it on that host, and `r` refreshes.

Use `/keybindings` to open `~/.pan/tui/keybindings.json` in `$VISUAL` or `$EDITOR`, including over SSH. The file stays on the laptop. Each action accepts one shortcut, a list of shortcuts, or `""` to disable it. Omitted actions keep their [defaults](src/tui/default-keybindings.json). Plain letters are case-sensitive and stay available for typing in the composer. `?` or `/help` shows active keys and reports invalid or conflicting bindings.

## Desktop

`pan --desktop` installs and launches `~/Applications/pan.app` (checksum-verified, not notarized). Best with Erisevka Term.

| shortcut                        | action                               |
| ------------------------------- | ------------------------------------ |
| `Cmd+P` / `Cmd+Shift+P`         | switch sessions / search actions     |
| `Cmd+N` / `Cmd+B` / `Cmd+R`     | new session, toggle sidebar, refresh |
| `Cmd+K` / `Opt+P`               | workflows / panchestrator            |
| `Cmd+Shift+J` / `Cmd+.`         | shell command / interrupt session    |
| `Ctrl+G` / `Ctrl+Y` / `Ctrl+N`  | next waiting request, accept, deny   |
| `Opt+J` / `Opt+K` / `Opt+-`     | next / prev session, fold category   |
| `Opt+Space` / `Opt+D` / `Opt+0` | mark, archive or restore, curate     |
| `F2` / `/rename`                | rename session or category in place  |
| `Cmd+F` / `Opt+T` / `Cmd+E`     | find, timeline, expand steps         |
| `Opt+Cmd+F` / `/search`         | search all sessions' messages        |
| `Cmd+Shift+C`                   | copy last reply                      |
| `Opt+C` in the timeline         | copy the full selected step          |
| `Cmd+,`                         | settings, host, providers, keys      |

From the composer or the transcript, `Fn+↑` and `Fn+↓` scroll a page, `Fn+←` jumps to the start and `Fn+→` follows new output. In the timeline, `Fn+←` and `Fn+→` select the first and last steps, and `Fn+↑` and `Fn+↓` page through an expanded step.

The files panel stays open while you write and refreshes after each turn. `Esc` closes it.

`Ctrl+Y`, `Ctrl+N`, `/1` and the palette answer a request only when all of it is in view. Otherwise use the buttons.

`Cmd+[` / `Cmd+]`, `Hyper+A` / `Hyper+D` and mouse buttons 4 / 5 go back / forward. `Hyper` = `Ctrl+Opt+Cmd+Shift`.

Remap in `~/.pan/desktop/keybindings.json` ([defaults](desktop/default-keybindings.json)).

**Settings → Providers** shows each agent CLI's installed version on the connected host, local or SSH, and the models each profile last reported. **Update** runs that CLI's own updater on that host, one at a time, and reports a version change only when the version it reads afterwards differs.

## MCP tools

| tool                                                          | does                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------ |
| `start_sessions`                                              | spawn workers; `agents: [{profile, model?, effort?}]`              |
| `list_sessions` / `read_session`                              | list unarchived sessions, read one                                 |
| `search_transcripts`                                          | find text in all sessions' messages (`read_session` `around`)      |
| `send_to_sessions` / `wait_sessions`                          | steer and await workers                                            |
| `configure_session` / `interrupt_session` / `release_session` | adjust, stop, release                                              |
| `ask_agents` / `handoff`                                      | quick opinion / transfer task                                      |
| `classify`                                                    | Jev typed questions → answers + probabilities (`TYPESAFE_API_KEY`) |
| `web_search` / `web_reader`                                   | via `exa` / `zai-*`, `web.provider` primary, auto fallback         |
| `<server>__<tool>`                                            | relayed from configured `mcpServers`                               |

### Connect an OAuth server

Open `/settings mcp` and press `o` for an OAuth template, or open **Settings → MCP** on desktop. Enter the server and OAuth client details. Select the server and press `l` to sign in through your browser. Press `x` to cancel or sign out.

Connected tools are available to **all sessions using this host's MCP bridge**. Start with the narrowest scopes you need. See [OAuth setup and a read-only Gmail example](docs/api.md#oauth-for-http-mcp-servers).

## Integrations

| target        | how                                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| VS Code       | `pan vscode` then `pan serve`: AHP 1.0.0 on `/ahp`, profiles + Panchestrator as agents, sessions as chats |
| SSH (TUI)     | `pan --host ALIAS`; remote runs `pan serve`, sessions survive disconnect                                  |
| SSH (desktop) | `PAN_DESKTOP_HOST=ALIAS pan --desktop`                                                                    |

## Dev

```sh
bun run lint && bun run fmt
bun test test/core.e2e.test.ts               # offline, fake providers
PAN_LIVE=1 bun test test/live.e2e.test.ts    # real CLIs, tiny prompts
bun run desktop                              # desktop from source (daemon: bun run serve)
```
